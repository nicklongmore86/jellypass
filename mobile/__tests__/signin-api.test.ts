// The sign-in calls: what they send (by name only, the four client fields, the household address and nothing else),
// how the gateway's answers map to the app's fixed kinds, and that sign-out never fails. No network: a fake gateway.
import { parseHouseholdAddress } from '../src/api/address';
import { createSignInApi, SignInError, SIGN_OUT_TIMEOUT_MS, type SignInApi } from '../src/signin/signin-api';
import { REDIRECT_STATUSES, REDIRECT_TARGETS, redirectingNetwork } from './support/app-api';
import { IDENTITY, ORIGIN, PASSWORD, PROFILES, TOKEN, answer, fakeGateway, offline, signedInAnswer } from './support/household';

const ADDRESS = parseHouseholdAddress(ORIGIN)!;

function apiWith(routes: Parameters<typeof fakeGateway>[0], now = () => Date.parse('2026-10-26T12:00:00Z')) {
  const gateway = fakeGateway(routes);
  const api: SignInApi = createSignInApi({ address: ADDRESS, identity: async () => IDENTITY, fetch: gateway.fetch, now });
  return { api, gateway };
}

async function kindOf(promise: Promise<unknown>): Promise<{ kind: string; retryAfter: number | undefined; message: string }> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!(error instanceof SignInError)) throw new Error('expected a SignInError');
  return { kind: error.kind, retryAfter: error.retryAfterSeconds, message: error.message };
}

describe('profiles', () => {
  it('asks the household address for /Users/Public with Accept only, and keeps visible, well-formed members', async () => {
    const { api, gateway } = apiWith({
      'GET /Users/Public': () =>
        answer(200, [...PROFILES, { Id: '', Name: 'blank id' }, { Id: 'u-x', Name: 42 }, 'junk', { Id: 'u-long', Name: 'x'.repeat(257) }, { Id: 'u-c', Name: 'Cy' }]),
    });
    expect(await api.profiles()).toEqual([
      { id: 'u-ana', name: 'Ana Lima', hasPassword: false },
      { id: 'u-ben', name: 'ben', hasPassword: true },
      // No HasPassword at all: a password step, as Jellyfin web would.
      { id: 'u-c', name: 'Cy', hasPassword: true },
    ]);
    const [call] = gateway.calls;
    expect(call!.url).toBe(`${ORIGIN}/Users/Public`);
    expect(call!.init.headers).toEqual({ Accept: 'application/json' });
    expect(call!.init.credentials).toBe('omit');
  });

  it.each([
    [404, { error: 'household_not_found' }, 'not_found'],
    [404, { error: 'not_found' }, 'unavailable'],
    [429, { error: 'too_many_requests' }, 'rate_limited'],
    [502, { error: 'jellyfin_unavailable' }, 'unavailable'],
    [500, 'oops', 'unavailable'],
    [200, { not: 'a list' }, 'unavailable'],
    [200, 'not json', 'unavailable'],
  ])('maps %i %j to %s', async (status, body, kind) => {
    const { api } = apiWith({ 'GET /Users/Public': () => answer(status, body) });
    expect((await kindOf(api.profiles())).kind).toBe(kind);
  });

  it('is offline when there is no answer', async () => {
    const { api } = apiWith({ 'GET /Users/Public': offline });
    expect((await kindOf(api.profiles())).kind).toBe('offline');
  });

  it('reads nothing from an answer redirected off the household', async () => {
    const { api } = apiWith({ 'GET /Users/Public': () => answer(200, PROFILES, {}, 'https://elsewhere.example.test/Users/Public') });
    expect((await kindOf(api.profiles())).kind).toBe('unavailable');
  });
});

describe('sign-in', () => {
  it('signs in by name with the four client fields and the password only in the body', async () => {
    const { api, gateway } = apiWith({ 'POST /Users/AuthenticateByName': () => signedInAnswer('Ben', TOKEN) });
    expect(await api.signIn('ben', PASSWORD)).toEqual({ token: TOKEN, userId: 'u-ben', name: 'Ben' });
    expect(gateway.calls).toHaveLength(1);
    const [{ url, init }] = gateway.calls as [(typeof gateway.calls)[number]];
    expect(url).toBe(`${ORIGIN}/Users/AuthenticateByName`);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: 'MediaBrowser Client="JellyPass%20iOS", Device="Test%20Phone", DeviceId="synthetic-device-0001", Version="1.0.0"',
    });
    expect(JSON.parse(init.body!)).toEqual({ Username: 'ben', Pw: PASSWORD });
    expect(url).not.toContain(PASSWORD);
    expect(JSON.stringify(init.headers)).not.toContain(PASSWORD);
  });

  it('never signs in by user ID', async () => {
    const { api, gateway } = apiWith({ 'POST /Users/AuthenticateByName': () => signedInAnswer('Ana') });
    await api.signIn('Ana Lima', '');
    expect(gateway.routes()).toEqual(['POST /Users/AuthenticateByName']);
    expect(gateway.calls.some((call) => /\/Users\/[^/]+\/Authenticate/i.test(call.url))).toBe(false);
  });

  it.each([
    [400, 'unavailable'],
    [401, 'invalid'],
    [403, 'invalid'],
    [429, 'rate_limited'],
    [500, 'unavailable'],
    [502, 'unavailable'],
    [503, 'unavailable'],
  ])('maps a %i refusal to %s, and the error says nothing else', async (status, kind) => {
    const { api } = apiWith({ 'POST /Users/AuthenticateByName': () => answer(status, { error: 'invalid_credentials', detail: 'ben' }) });
    const failure = await kindOf(api.signIn('ben', PASSWORD));
    expect(failure).toEqual({ kind, retryAfter: undefined, message: kind });
  });

  it('reads Retry-After on a 429, in seconds or as a date', async () => {
    const seconds = apiWith({ 'POST /Users/AuthenticateByName': () => answer(429, { error: 'too_many_login_attempts' }, { 'Retry-After': '42' }) });
    expect((await kindOf(seconds.api.signIn('ben', PASSWORD))).retryAfter).toBe(42);
    const date = apiWith({
      'POST /Users/AuthenticateByName': () => answer(429, {}, { 'Retry-After': 'Mon, 26 Oct 2026 12:01:30 GMT' }),
    });
    expect((await kindOf(date.api.signIn('ben', PASSWORD))).retryAfter).toBe(90);
    const junk = apiWith({ 'POST /Users/AuthenticateByName': () => answer(429, {}, { 'Retry-After': 'soon' }) });
    expect((await kindOf(junk.api.signIn('ben', PASSWORD))).retryAfter).toBeUndefined();
  });

  it('is offline with no answer, and unavailable for a 200 without a token or user', async () => {
    expect((await kindOf(apiWith({ 'POST /Users/AuthenticateByName': offline }).api.signIn('ben', PASSWORD))).kind).toBe('offline');
    for (const body of [{}, { AccessToken: TOKEN }, { User: { Id: 'u' } }, { AccessToken: '', User: { Id: 'u' } }, 'nope']) {
      const { api } = apiWith({ 'POST /Users/AuthenticateByName': () => answer(200, body) });
      expect((await kindOf(api.signIn('ben', PASSWORD))).kind).toBe('unavailable');
    }
  });

  it('falls back to the typed name when the answer has none', async () => {
    const { api } = apiWith({ 'POST /Users/AuthenticateByName': () => answer(200, { AccessToken: TOKEN, User: { Id: 'u-ben' } }) });
    expect((await api.signIn('ben', PASSWORD)).name).toBe('ben');
  });

  it('is a storage failure, with no call, when the device ID cannot be had', async () => {
    const gateway = fakeGateway({});
    const api = createSignInApi({ address: ADDRESS, identity: () => Promise.reject(new Error('keychain locked')), fetch: gateway.fetch });
    expect((await kindOf(api.signIn('ben', PASSWORD))).kind).toBe('storage');
    expect(gateway.calls).toEqual([]);
  });
});

describe('sign-out', () => {
  it('POSTs /Sessions/Logout on the household with the token, so the gateway forgets the session', async () => {
    const { api, gateway } = apiWith({ 'POST /Sessions/Logout': () => answer(204) });
    await api.signOut(TOKEN);
    expect(gateway.calls.map(({ url, init }) => [url, init.method, init.headers])).toEqual([
      [`${ORIGIN}/Sessions/Logout`, 'POST', { Authorization: `MediaBrowser Token="${TOKEN}"` }],
    ]);
  });

  it('never throws: offline, refused or unavailable', async () => {
    for (const respond of [offline, () => answer(401), () => answer(502)]) {
      const { api } = apiWith({ 'POST /Sessions/Logout': respond });
      await expect(api.signOut(TOKEN)).resolves.toBeUndefined();
    }
  });

  it('gives up after five seconds', async () => {
    jest.useFakeTimers();
    try {
      let aborted = false;
      const api = createSignInApi({
        address: ADDRESS,
        identity: async () => IDENTITY,
        fetch: (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              aborted = true;
              reject(new Error('aborted'));
            });
          }),
      });
      const done = api.signOut(TOKEN);
      jest.advanceTimersByTime(SIGN_OUT_TIMEOUT_MS - 1);
      expect(aborted).toBe(false);
      jest.advanceTimersByTime(1);
      await expect(done).resolves.toBeUndefined();
      expect(aborted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('redirects', () => {
  // A redirect is never followed, to the household or anywhere else: the password, the token and the client fields go
  // in the one request to the household address and nowhere after it, and nothing in the 3xx is read.
  const calls: [string, (api: SignInApi) => Promise<unknown>, string | undefined][] = [
    ['GET /Users/Public', (api) => api.profiles(), 'unavailable'],
    ['POST /Users/AuthenticateByName', (api) => api.signIn('ben', PASSWORD), 'unavailable'],
    // Sign-out never throws.
    ['POST /Sessions/Logout', (api) => api.signOut(TOKEN), undefined],
  ];
  const cases = calls.flatMap(([name, call, kind]) =>
    REDIRECT_STATUSES.flatMap((status) => Object.entries(REDIRECT_TARGETS).map(([where, target]) => [name, status, where, call, kind, target] as const)),
  );

  it.each(cases)('%s: a %i (%s) makes no second request', async (name, status, _where, call, kind, target) => {
    let redirect: ReturnType<typeof answer> | undefined;
    const network = redirectingNetwork(
      (url) => (redirect = answer(status, name.includes('Authenticate') ? { AccessToken: TOKEN, User: { Id: 'u-ben' } } : PROFILES, { Location: target(url) })),
    );
    const api = createSignInApi({ address: ADDRESS, identity: async () => IDENTITY, fetch: network.fetch });
    if (kind) expect((await kindOf(call(api))).kind).toBe(kind);
    else await expect(call(api)).resolves.toBeUndefined();
    expect(network.requests).toHaveLength(1);
    const [request] = network.requests as [(typeof network.requests)[number]];
    expect(`${request.init.method} ${request.url}`).toBe(`${name.split(' ')[0]} ${ORIGIN}${name.split(' ')[1]}`);
    expect(request.init.redirect).toBe('manual');
    expect(redirect!.text).not.toHaveBeenCalled();
  });

  it('reads nothing from an answer the platform says it reached by a redirect, or from an opaque one', async () => {
    for (const response of [{ ...signedInAnswer('Ben', TOKEN), redirected: true }, answer(0, '')]) {
      const api = createSignInApi({ address: ADDRESS, identity: async () => IDENTITY, fetch: async () => response });
      expect((await kindOf(api.signIn('ben', PASSWORD))).kind).toBe('unavailable');
      expect(response.text).not.toHaveBeenCalled();
    }
  });
});

describe('household sign-in calls', () => {
  const SECRET = `jpd_${'A'.repeat(43)}`;
  const NEXT = `jpd_${'B'.repeat(43)}`;
  const HEADER = 'X-JellyPass-Device';

  function household(routes: Parameters<typeof fakeGateway>[0], secret: string | null = SECRET) {
    const gateway = fakeGateway(routes);
    const api = createSignInApi({ address: ADDRESS, identity: async () => IDENTITY, fetch: gateway.fetch, deviceSecret: () => secret ?? undefined });
    return { api, gateway };
  }

  it('reads the marker on the profile list, case-insensitively, and only asks for it when the answer has it', async () => {
    const marked = household({ 'GET /Users/Public': () => answer(200, PROFILES, { 'x-jellypass-household-sign-in': ' Required ' }) });
    expect((await marked.api.directory()).householdSignIn).toBe(true);
    for (const headers of [{} as Record<string, string>, { 'X-JellyPass-Household-Sign-In': 'off' }]) {
      const plain = household({ 'GET /Users/Public': () => answer(200, PROFILES, headers) });
      expect((await plain.api.directory()).householdSignIn).toBe(false);
    }
  });

  it('sends the secret on the profile list, status, profile sign-in and device sign-out, and not on a profile sign-out', async () => {
    const { api, gateway } = household({
      'GET /Users/Public': () => answer(200, PROFILES),
      'GET /jellypass/household/v1/status': () => answer(200, { required: true, available: true, unlocked: true, device: null }),
      'POST /Users/AuthenticateByName': () => signedInAnswer('Ben'),
      'POST /jellypass/household/v1/sign-out': () => answer(200, { status: 'signed_out' }),
      'POST /Sessions/Logout': () => answer(204),
    });
    await api.profiles();
    expect(await api.status()).toEqual({ required: true, unlocked: true });
    await api.signIn('ben', PASSWORD);
    await api.signOutDevice(SECRET);
    await api.signOut(TOKEN);
    const sent = Object.fromEntries(gateway.calls.map((call) => [call.route, call.init.headers[HEADER]]));
    expect(sent).toEqual({
      'GET /Users/Public': SECRET,
      'GET /jellypass/household/v1/status': SECRET,
      'POST /Users/AuthenticateByName': SECRET,
      'POST /jellypass/household/v1/sign-out': SECRET,
      'POST /Sessions/Logout': undefined,
    });
    // Never in a URL.
    for (const call of gateway.calls) expect(call.url).not.toContain('jpd_');
    // The sign-out names what it signs out of, the secret it was given, not whatever is kept.
    const other = household({ 'POST /jellypass/household/v1/sign-out': () => answer(200, {}) }, null);
    await other.api.signOutDevice(NEXT);
    expect(other.gateway.calls[0]!.init.headers[HEADER]).toBe(NEXT);
  });

  it('sends no device header and asks nothing more of a household with none kept', async () => {
    const { api, gateway } = household({ 'GET /Users/Public': () => answer(200, PROFILES) }, null);
    await api.directory();
    expect(gateway.calls.map((call) => Object.keys(call.init.headers))).toEqual([['Accept']]);
  });

  it('unlocks with the password and the device model, and hands back the secret', async () => {
    const { api, gateway } = household({ 'POST /jellypass/household/v1/devices': () => answer(201, { status: 'unlocked', deviceSecret: NEXT, device: {} }) }, null);
    expect(await api.unlock(PASSWORD)).toBe(NEXT);
    const [call] = gateway.calls;
    expect(call!.url).toBe(`${ORIGIN}/jellypass/household/v1/devices`);
    expect(JSON.parse(call!.init.body!)).toEqual({ password: PASSWORD, label: IDENTITY.device });
    expect(call!.init.headers['Content-Type']).toBe('application/json');
    expect(call!.init.headers[HEADER]).toBeUndefined();
    expect(call!.init.redirect).toBe('manual');
  });

  it('a repeat unlock carries the kept secret', async () => {
    const { api, gateway } = household({ 'POST /jellypass/household/v1/devices': () => answer(201, { deviceSecret: NEXT }) });
    await api.unlock(PASSWORD);
    expect(gateway.calls[0]!.init.headers[HEADER]).toBe(SECRET);
  });

  it.each([
    [401, { error: 'invalid_household_password' }, {}, 'household_password'],
    [401, { error: 'something_else' }, {}, 'unavailable'],
    [429, { error: 'too_many_unlock_attempts' }, { 'Retry-After': '90' }, 'rate_limited'],
    [503, { error: 'busy' }, { 'Retry-After': '1' }, 'busy'],
    [503, { error: 'not_saved', code: 'not_saved' }, {}, 'busy'],
    [503, 'unavailable', {}, 'busy'],
    [409, { error: 'household_sign_in_changed' }, {}, 'changed'],
    [409, { error: 'household_sign_in_not_set_up' }, {}, 'not_set_up'],
    [409, { error: 'other' }, {}, 'unavailable'],
    [400, { error: 'invalid_request' }, {}, 'unavailable'],
    [201, { deviceSecret: 'jpd_short' }, {}, 'unavailable'],
    [201, 'not json', {}, 'unavailable'],
  ])('maps an unlock answer %i %j to %s', async (status, body, headers, kind) => {
    const { api } = household({ 'POST /jellypass/household/v1/devices': () => answer(status, body, headers) });
    const failure = await kindOf(api.unlock(PASSWORD));
    expect(failure.kind).toBe(kind);
    if (kind === 'rate_limited') expect(failure.retryAfter).toBe(90);
    // No answer text, password or secret in the error.
    expect(failure.message).toBe(kind);
  });

  it('is offline when an unlock gets no answer', async () => {
    const { api } = household({ 'POST /jellypass/household/v1/devices': offline });
    expect((await kindOf(api.unlock(PASSWORD))).kind).toBe('offline');
  });

  it.each([
    [404, { error: 'household_not_found' }, 'not_found'],
    [429, {}, 'rate_limited'],
    [503, {}, 'unavailable'],
    [200, { required: 'yes', unlocked: true }, 'unavailable'],
    [200, 'junk', 'unavailable'],
  ])('maps a status answer %i %j to %s', async (status, body, kind) => {
    const { api } = household({ 'GET /jellypass/household/v1/status': () => answer(status, body) });
    expect((await kindOf(api.status())).kind).toBe(kind);
  });

  it('reads a profile sign-in refused for the household sign-in as locked', async () => {
    const { api } = household({ 'POST /Users/AuthenticateByName': () => answer(401, { error: 'household_sign_in_required' }) });
    expect((await kindOf(api.signIn('ben', PASSWORD))).kind).toBe('locked');
  });

  it('never throws from a device sign-out, and says whether the household confirmed it', async () => {
    const offlineApi = household({ 'POST /jellypass/household/v1/sign-out': offline }).api;
    await expect(offlineApi.signOutDevice(SECRET)).resolves.toBe(false);
    const cases: [number, unknown, boolean][] = [
      [200, { status: 'signed_out' }, true],
      // It no longer knows this device, or it is out and only the save is pending.
      [401, { error: 'household_sign_in_required' }, true],
      [503, { error: 'not_saved', code: 'not_saved' }, true],
      [503, { error: 'busy' }, false],
      [500, 'oops', false],
      [401, { error: 'other' }, false],
      [404, { error: 'not_found' }, false],
      // A 200 that is not the household's own answer says nothing.
      [200, '<html><body>Welcome</body></html>', false],
      [200, {}, false],
      [200, { status: 'ok' }, false],
      [204, undefined, false],
    ];
    for (const [status, body, confirmed] of cases) {
      const { api } = household({ 'POST /jellypass/household/v1/sign-out': () => answer(status, body) });
      expect([status, await api.signOutDevice(SECRET)]).toEqual([status, confirmed]);
    }
  });

  it('sends the profile sign-in the secret its own option gives, not the list and status secret', async () => {
    const gateway = fakeGateway({ 'POST /Users/AuthenticateByName': () => signedInAnswer('Ben') });
    const api = createSignInApi({ address: ADDRESS, identity: async () => IDENTITY, fetch: gateway.fetch, deviceSecret: () => SECRET, signInSecret: () => undefined });
    await api.signIn('ben', PASSWORD);
    expect(gateway.calls[0]!.init.headers[HEADER]).toBeUndefined();
  });

  it.each(
    REDIRECT_STATUSES.flatMap((status) => Object.entries(REDIRECT_TARGETS).map(([where, target]) => [status, where, target] as const)),
  )('a %i (%s) on an unlock, status or device sign-out makes no second request', async (status, _where, target) => {
    const calls: [string, (api: SignInApi) => Promise<unknown>][] = [
      ['GET /jellypass/household/v1/status', (api) => api.status().catch(() => undefined)],
      ['POST /jellypass/household/v1/devices', (api) => api.unlock(PASSWORD).catch(() => undefined)],
      ['POST /jellypass/household/v1/sign-out', (api) => api.signOutDevice(SECRET)],
    ];
    for (const [name, call] of calls) {
      let redirect: ReturnType<typeof answer> | undefined;
      const network = redirectingNetwork((url) => (redirect = answer(status, { deviceSecret: NEXT }, { Location: target(url) })));
      await call(createSignInApi({ address: ADDRESS, identity: async () => IDENTITY, fetch: network.fetch, deviceSecret: () => SECRET }));
      expect(network.requests).toHaveLength(1);
      expect(`${network.requests[0]!.init.method} ${network.requests[0]!.url}`).toBe(`${name.split(' ')[0]} ${ORIGIN}${name.split(' ')[1]}`);
      expect(network.requests[0]!.init.redirect).toBe('manual');
      expect(redirect!.text).not.toHaveBeenCalled();
    }
  });
});
