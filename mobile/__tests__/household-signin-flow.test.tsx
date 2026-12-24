// The household password in the phone app, through the real screens, session and credential store against a stateful
// fake gateway that behaves as the merged server does (docs/household-access.md, "Household sign-in"): the profile list
// carries X-JellyPass-Household-Sign-In: required and lists no one until the device is unlocked. Queries never print
// the component tree (support/household.ts).
import { act, render, screen } from '@testing-library/react-native';
import { useEffect } from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { AccountScreen } from '../src/screens/AccountScreen';
import { Root } from '../src/screens/Root';
import { SessionProvider, useSession } from '../src/session/SessionProvider';
import { DEVICE_SECRET_KEY } from '../src/session/store';
import { HOUSEHOLD_TEXT, SIGNIN_ERROR_TEXT } from '../src/signin/wording';
import {
  IDENTITY,
  METRICS,
  ORIGIN,
  OTHER_ORIGIN,
  PROFILES,
  TOKEN,
  answer,
  button,
  fakeGateway,
  fixture,
  isDisabled,
  keepSession,
  offline,
  press,
  settle,
  shows,
  signedInAnswer,
  store,
  storedSession,
  type,
  type Call,
} from './support/household';

const SECRET = `jpd_${'A'.repeat(43)}`;
const NEXT_SECRET = `jpd_${'B'.repeat(43)}`;
const DEVICE = 'X-JellyPass-Device';
const MARK = { 'X-JellyPass-Household-Sign-In': 'required' };
const ME = () => answer(200, fixture('me'));
const HOUSEHOLD_PASSWORD = 'synthetic-household-password-do-not-log';

type Routes = Parameters<typeof fakeGateway>[0];

/** The merged server's behaviour for one household that requires sign-in; `devices` are the secrets it knows. */
function server(devices: string[] = [], over: Routes = {}, issue = [SECRET, NEXT_SECRET]): Routes {
  const known = new Set(devices);
  const secretOf = (call: Call) => call.init.headers[DEVICE];
  return {
    'GET /Users/Public': (call) => answer(200, known.has(secretOf(call) ?? '') ? PROFILES : [], MARK),
    'GET /jellypass/household/v1/status': (call) =>
      answer(200, { required: true, available: true, unlocked: known.has(secretOf(call) ?? ''), device: null }),
    'POST /jellypass/household/v1/devices': (call) => {
      if ((JSON.parse(call.init.body!) as { password: string }).password !== HOUSEHOLD_PASSWORD) return answer(401, { error: 'invalid_household_password' });
      const secret = issue.shift()!;
      known.add(secret);
      return answer(201, { status: 'unlocked', deviceSecret: secret, device: { label: IDENTITY.device } });
    },
    'POST /jellypass/household/v1/sign-out': (call) => {
      known.delete(secretOf(call) ?? '');
      return answer(200, { status: 'signed_out' });
    },
    'POST /Users/AuthenticateByName': (call) =>
      known.has(secretOf(call) ?? '') ? signedInAnswer('Ben') : answer(401, { error: 'household_sign_in_required' }),
    'GET /jellypass/app/v1/me': ME,
    'POST /Sessions/Logout': () => answer(204),
    ...over,
  };
}

let offer: ((param: string | string[] | undefined) => void) | undefined;
function LinkProbe() {
  const { offerLink } = useSession();
  useEffect(() => {
    offer = offerLink;
  });
  return null;
}

async function start(routes: Routes) {
  const gateway = fakeGateway(routes);
  await render(
    <SafeAreaProvider initialMetrics={METRICS}>
      <SessionProvider deps={{ fetch: gateway.fetch, identity: async () => IDENTITY, now: () => Date.parse('2026-12-24T12:00:00Z') }}>
        <LinkProbe />
        <Root signedIn={(me) => <AccountScreen me={me} />} />
      </SessionProvider>
    </SafeAreaProvider>,
  );
  await settle();
  return gateway;
}

async function toHousehold(routes: Routes) {
  const gateway = await start(routes);
  await type('Household address', 'media.example.com');
  await press('Continue');
  await settle();
  return gateway;
}

const keepSecret = (secret = SECRET, origin = ORIGIN) =>
  store.__items.set(DEVICE_SECRET_KEY, { value: JSON.stringify({ address: origin, secret }), options: undefined });
const storedSecret = () => {
  const item = store.__items.get(DEVICE_SECRET_KEY);
  return item ? (JSON.parse(item.value) as { address: string; secret: string }) : undefined;
};
const withHeader = (calls: Call[]) => calls.filter((call) => call.init.headers[DEVICE] !== undefined).map((call) => call.route);
const unlock = async (password = HOUSEHOLD_PASSWORD) => {
  await type(HOUSEHOLD_TEXT.field, password);
  await press(HOUSEHOLD_TEXT.submit);
  await settle();
};

beforeEach(() => {
  store.__items.clear();
  jest.clearAllMocks();
  offer = undefined;
});

describe('a household that does not ask (switch off, or an older server)', () => {
  it('makes the same calls and keeps the same items as before, with no household call or header', async () => {
    const gateway = await toHousehold({
      'GET /Users/Public': () => answer(200, PROFILES),
      'POST /Users/AuthenticateByName': () => signedInAnswer('Ben'),
      'GET /jellypass/app/v1/me': ME,
    });
    expect(shows('Choose your profile to sign in.')).toBe(true);
    expect(shows(HOUSEHOLD_TEXT.signOutDevice)).toBe(false);
    await press('Ana Lima');
    await settle();
    expect(gateway.routes()).toEqual(['GET /Users/Public', 'POST /Users/AuthenticateByName', 'GET /jellypass/app/v1/me']);
    expect(withHeader(gateway.calls)).toEqual([]);
    expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
    expect(store.setItemAsync.mock.calls.map(([key]) => key)).not.toContain(DEVICE_SECRET_KEY);
  });
});

describe('the first unlock', () => {
  it('asks for the household password, keeps the secret for this origin, then shows the picker and signs in', async () => {
    const gateway = await toHousehold(server());
    expect(shows(HOUSEHOLD_TEXT.title)).toBe(true);
    expect(shows(HOUSEHOLD_TEXT.intro)).toBe(true);
    // The profile list came first, then the status; no secret to send yet.
    expect(gateway.routes()).toEqual(['GET /Users/Public', 'GET /jellypass/household/v1/status']);
    expect(withHeader(gateway.calls)).toEqual([]);
    await unlock();
    expect(shows('Choose your profile to sign in.')).toBe(true);
    expect(storedSecret()).toEqual({ address: ORIGIN, secret: SECRET });
    expect(store.__items.get(DEVICE_SECRET_KEY)!.options).toEqual(store.__items.get('jellypass.device-id')?.options ?? { keychainAccessible: 6 });
    const unlockCall = gateway.calls.find((call) => call.route === 'POST /jellypass/household/v1/devices')!;
    expect(JSON.parse(unlockCall.init.body!)).toEqual({ password: HOUSEHOLD_PASSWORD, label: IDENTITY.device });
    await press('Ana Lima');
    await settle();
    expect(shows('Synthetic Member · Synthetic Household')).toBe(true);
    expect(storedSession()).toMatchObject({ address: ORIGIN });
    // The secret goes on the profile list, status and profile sign-in, and on no app call.
    expect(withHeader(gateway.calls)).toEqual(['GET /Users/Public', 'GET /jellypass/household/v1/status', 'POST /Users/AuthenticateByName']);
    // Never in a URL, never kept next to the session, and the password is nowhere in storage.
    for (const call of gateway.calls) expect(call.url).not.toContain('jpd_');
    expect(JSON.stringify([...store.__items.values()])).not.toContain(HOUSEHOLD_PASSWORD);
    expect(shows(HOUSEHOLD_PASSWORD, { hidden: true })).toBe(false);
  });

  it('a restart keeps the unlock and the sign-in: only the check of the sign-in is asked', async () => {
    keepSession(TOKEN, ORIGIN);
    keepSecret();
    const gateway = await start(server([SECRET]));
    expect(shows('Synthetic Member · Synthetic Household')).toBe(true);
    expect(gateway.routes()).toEqual(['GET /jellypass/app/v1/me']);
    expect(withHeader(gateway.calls)).toEqual([]);
  });

  it('a profile sign-out keeps the secret, and the next profile needs no password', async () => {
    keepSession(TOKEN, ORIGIN);
    keepSecret();
    const gateway = await start(server([SECRET]));
    await press('Sign out');
    await settle();
    expect(shows('Choose your profile to sign in.')).toBe(true);
    expect(storedSession()).toBeUndefined();
    expect(storedSecret()).toEqual({ address: ORIGIN, secret: SECRET });
    const logout = gateway.calls.find((call) => call.route === 'POST /Sessions/Logout')!;
    expect(logout.init.headers[DEVICE]).toBeUndefined();
    await press('Ana Lima');
    await settle();
    expect(shows('Synthetic Member · Synthetic Household')).toBe(true);
    expect(gateway.routes().filter((route) => route.includes('/household/v1/devices'))).toEqual([]);
  });
});

describe('signing the device out', () => {
  it('from the picker, ends it at the household, deletes the secret and asks for the password again', async () => {
    keepSecret();
    const gateway = await start(server([SECRET]));
    await toHouseholdAddress();
    expect(shows('Choose your profile to sign in.')).toBe(true);
    await press(HOUSEHOLD_TEXT.signOutDevice);
    await settle();
    const call = gateway.calls.find((c) => c.route === 'POST /jellypass/household/v1/sign-out')!;
    expect(call.init.headers[DEVICE]).toBe(SECRET);
    expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
    expect(shows(HOUSEHOLD_TEXT.title)).toBe(true);
    expect(shows(HOUSEHOLD_TEXT.intro)).toBe(true);
  });

  it('is deleted from the phone even when the household cannot be reached', async () => {
    keepSecret();
    await start(server([SECRET], { 'POST /jellypass/household/v1/sign-out': offline }));
    await toHouseholdAddress();
    await press(HOUSEHOLD_TEXT.signOutDevice);
    await settle();
    expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
  });

  async function toHouseholdAddress() {
    await type('Household address', 'media.example.com');
    await press('Continue');
    await settle();
  }
});

describe('changing household', () => {
  it('signs the profile out, then the device, at the old address only, and deletes the secret', async () => {
    keepSession(TOKEN, ORIGIN);
    keepSecret();
    const gateway = await start(server([SECRET], { 'GET /Users/Public': () => answer(200, PROFILES) }));
    await act(async () => offer!(OTHER_ORIGIN));
    await settle();
    await press('Continue');
    await settle();
    expect(gateway.calls.map((call) => `${call.route.split(' ')[0]} ${call.url}`)).toEqual([
      `GET ${ORIGIN}/jellypass/app/v1/me`,
      `POST ${ORIGIN}/Sessions/Logout`,
      `POST ${ORIGIN}/jellypass/household/v1/sign-out`,
      `GET ${OTHER_ORIGIN}/Users/Public`,
    ]);
    expect(gateway.calls[2]!.init.headers[DEVICE]).toBe(SECRET);
    // Nothing for the other household carries the secret.
    expect(gateway.calls.filter((call) => call.url.startsWith(OTHER_ORIGIN)).every((call) => call.init.headers[DEVICE] === undefined)).toBe(true);
    expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
    expect(storedSession()).toBeUndefined();
  });

  it('from the account tab does the same and goes to the address step', async () => {
    keepSession(TOKEN, ORIGIN);
    keepSecret();
    const gateway = await start(server([SECRET]));
    await press('Change household');
    await settle();
    expect(shows('Connect to your household')).toBe(true);
    expect(gateway.routes()).toEqual(['GET /jellypass/app/v1/me', 'POST /Sessions/Logout', 'POST /jellypass/household/v1/sign-out']);
    expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
  });

  it('goes on even when the device sign-out gets no answer', async () => {
    keepSession(TOKEN, ORIGIN);
    keepSecret();
    await start(server([SECRET], { 'POST /jellypass/household/v1/sign-out': offline }));
    await press('Change household');
    await settle();
    expect(shows('Connect to your household')).toBe(true);
    expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
  });
});

describe('the household ends this phone', () => {
  it('a 401 on an app call goes to sign-in; the list says required and the password step replaces the secret', async () => {
    keepSession(TOKEN, ORIGIN);
    keepSecret();
    // The password changed: the household forgot every device.
    const gateway = await start(server([], { 'GET /jellypass/app/v1/me': () => answer(401, { error: 'unauthorized' }) }));
    expect(shows(HOUSEHOLD_TEXT.title)).toBe(true);
    expect(shows(HOUSEHOLD_TEXT.introAgain)).toBe(true);
    expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
    expect(storedSession()).toBeUndefined();
    // The stale secret is sent on the list and status (to learn it is dead), never on the app call.
    expect(withHeader(gateway.calls)).toEqual(['GET /Users/Public', 'GET /jellypass/household/v1/status']);
    await unlock();
    expect(shows('Your sign-in has expired. Choose your profile to sign in again.')).toBe(true);
    expect(storedSecret()).toEqual({ address: ORIGIN, secret: SECRET });
  });

  it('a profile sign-in the household refuses as needing sign-in asks it again which screen this is', async () => {
    keepSecret();
    const known = new Set([SECRET]);
    await start(
      server([], {
        'GET /Users/Public': (call) => answer(200, known.has(call.init.headers[DEVICE] ?? '') ? PROFILES : [], MARK),
        'GET /jellypass/household/v1/status': (call) => answer(200, { required: true, available: true, unlocked: known.has(call.init.headers[DEVICE] ?? '') }),
      }),
    );
    await type('Household address', 'media.example.com');
    await press('Continue');
    await settle();
    expect(shows('Choose your profile to sign in.')).toBe(true);
    known.clear();
    await press('Ana Lima');
    await settle();
    expect(shows(HOUSEHOLD_TEXT.title)).toBe(true);
    expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
  });
});

describe('what keeps the secret', () => {
  const failures: [string, Routes[string]][] = [
    ['offline', offline],
    ['429', () => answer(429, { error: 'too_many_requests' }, { 'Retry-After': '30' })],
    ['503', () => answer(503, { error: 'unavailable' })],
    ['a timeout-shaped 504', () => answer(504, '')],
    ['a malformed answer', () => answer(200, 'not json')],
  ];

  it.each(failures)('the status call failing (%s) keeps the secret and offers Try again', async (_name, fail) => {
    keepSecret();
    await start(server([SECRET], { 'GET /jellypass/household/v1/status': fail }));
    await type('Household address', 'media.example.com');
    await press('Continue');
    await settle();
    expect(button('Try again')).toBeTruthy();
    expect(storedSecret()).toEqual({ address: ORIGIN, secret: SECRET });
  });

  it.each(failures)('the profile list failing (%s) keeps the secret', async (_name, fail) => {
    keepSecret();
    keepSession(TOKEN, ORIGIN);
    await start(server([SECRET], { 'GET /jellypass/app/v1/me': () => answer(401, {}), 'GET /Users/Public': fail }));
    expect(button('Try again')).toBeTruthy();
    expect(storedSecret()).toEqual({ address: ORIGIN, secret: SECRET });
  });

  it('a profile 401 (wrong profile password) keeps it', async () => {
    keepSecret();
    await start(server([SECRET], { 'POST /Users/AuthenticateByName': () => answer(401, { error: 'unauthorized' }) }));
    await type('Household address', 'media.example.com');
    await press('Continue');
    await settle();
    await press('Ana Lima');
    await settle();
    expect(shows(SIGNIN_ERROR_TEXT.invalid)).toBe(true);
    expect(storedSecret()).toEqual({ address: ORIGIN, secret: SECRET });
  });

  it('status required: false keeps it and shows the picker as a household without the switch', async () => {
    keepSecret();
    await start(
      server([], {
        'GET /Users/Public': () => answer(200, PROFILES, MARK),
        'GET /jellypass/household/v1/status': () => answer(200, { required: false, available: false, unlocked: false, device: null }),
      }),
    );
    await type('Household address', 'media.example.com');
    await press('Continue');
    await settle();
    expect(shows('Choose your profile to sign in.')).toBe(true);
    expect(shows(HOUSEHOLD_TEXT.signOutDevice)).toBe(false);
    expect(storedSecret()).toEqual({ address: ORIGIN, secret: SECRET });
  });
});

describe('the household password step', () => {
  const answers: [string, Routes[string], string][] = [
    ['a wrong password (401)', () => answer(401, { error: 'invalid_household_password' }), SIGNIN_ERROR_TEXT.household_password],
    ['503 busy', () => answer(503, { error: 'busy' }, { 'Retry-After': '1' }), SIGNIN_ERROR_TEXT.busy],
    ['503 not saved', () => answer(503, { error: 'not_saved', code: 'not_saved' }), SIGNIN_ERROR_TEXT.busy],
    ['503 unavailable', () => answer(503, 'down'), SIGNIN_ERROR_TEXT.busy],
    ['409 changed', () => answer(409, { error: 'household_sign_in_changed' }), SIGNIN_ERROR_TEXT.changed],
    ['409 not set up', () => answer(409, { error: 'household_sign_in_not_set_up' }), SIGNIN_ERROR_TEXT.not_set_up],
    ['offline', offline, SIGNIN_ERROR_TEXT.offline],
  ];

  it.each(answers)('%s says so, keeps the screen, empties the field and stores nothing', async (_name, respond, text) => {
    await toHousehold(server([], { 'POST /jellypass/household/v1/devices': respond }));
    await unlock();
    expect(shows(text)).toBe(true);
    expect(shows(HOUSEHOLD_TEXT.title)).toBe(true);
    expect(isDisabled(HOUSEHOLD_TEXT.submit)).toBe(false);
    expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
  });

  it('a 429 holds the button until its Retry-After and does not try by itself', async () => {
    jest.useFakeTimers();
    try {
      const gateway = await toHousehold(
        server([], { 'POST /jellypass/household/v1/devices': () => answer(429, { error: 'too_many_unlock_attempts' }, { 'Retry-After': '90' }) }),
      );
      await unlock();
      expect(shows(SIGNIN_ERROR_TEXT.rate_limited)).toBe(true);
      expect(isDisabled(HOUSEHOLD_TEXT.submit)).toBe(true);
      await act(async () => {
        jest.advanceTimersByTime(89_000);
      });
      expect(isDisabled(HOUSEHOLD_TEXT.submit)).toBe(true);
      await act(async () => {
        jest.advanceTimersByTime(2000);
      });
      expect(isDisabled(HOUSEHOLD_TEXT.submit)).toBe(false);
      expect(gateway.routes().filter((route) => route.includes('/devices'))).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('an empty password is refused without a call', async () => {
    const gateway = await toHousehold(server());
    await press(HOUSEHOLD_TEXT.submit);
    expect(shows(SIGNIN_ERROR_TEXT.household_password)).toBe(true);
    expect(gateway.routes().filter((route) => route.includes('/devices'))).toEqual([]);
  });

  it('a double tap sends one unlock', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const base = server();
    const gateway = await toHousehold({
      ...base,
      'POST /jellypass/household/v1/devices': async (call) => {
        await gate;
        return base['POST /jellypass/household/v1/devices']!(call);
      },
    });
    await type(HOUSEHOLD_TEXT.field, HOUSEHOLD_PASSWORD);
    await press(HOUSEHOLD_TEXT.submit);
    await press(HOUSEHOLD_TEXT.submitting);
    await act(async () => release());
    await settle();
    expect(gateway.routes().filter((route) => route.includes('/devices'))).toHaveLength(1);
    expect(shows('Choose your profile to sign in.')).toBe(true);
  });

  it('its field autofills as a password and hides what is typed', async () => {
    await toHousehold(server());
    const field = screen.getByLabelText(HOUSEHOLD_TEXT.field);
    expect(field.props.secureTextEntry).toBe(true);
    expect(field.props.autoComplete).toBe('current-password');
    expect(field.props.textContentType).toBe('password');
  });
});

describe('late unlocks and storage', () => {
  it('an unlock that finishes after the app moved on is not kept, and its device is signed out where it came from', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const base = server();
    const gateway = await toHousehold({
      ...base,
      'POST /jellypass/household/v1/devices': async (call) => {
        await gate;
        return base['POST /jellypass/household/v1/devices']!(call);
      },
      'GET /Users/Public': (call) => (call.url.startsWith(OTHER_ORIGIN) ? answer(200, PROFILES) : base['GET /Users/Public']!(call)),
    });
    await type(HOUSEHOLD_TEXT.field, HOUSEHOLD_PASSWORD);
    await press(HOUSEHOLD_TEXT.submit);
    // A setup link to another household is accepted while the unlock is out.
    await act(async () => offer!(OTHER_ORIGIN));
    await settle();
    await press('Continue');
    await settle();
    await act(async () => release());
    await settle();
    expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
    const signOut = gateway.calls.filter((call) => call.route === 'POST /jellypass/household/v1/sign-out');
    expect(signOut).toHaveLength(1);
    expect(signOut[0]!.url).toBe(`${ORIGIN}/jellypass/household/v1/sign-out`);
    expect(signOut[0]!.init.headers[DEVICE]).toBe(SECRET);
    expect(shows('Choose your profile to sign in.')).toBe(true);
    expect(shows('films.example.net:8443')).toBe(true);
  });

  it('a secret that cannot be stored signs the device out, says so, and leaves the password step', async () => {
    const gateway = await toHousehold(server());
    store.setItemAsync.mockImplementation(async (key: string) => {
      if (key === DEVICE_SECRET_KEY) throw new Error('keychain locked');
    });
    await unlock();
    store.setItemAsync.mockImplementation(async () => undefined);
    expect(shows(SIGNIN_ERROR_TEXT.storage)).toBe(true);
    expect(shows(HOUSEHOLD_TEXT.title)).toBe(true);
    expect(shows('Choose your profile to sign in.')).toBe(false);
    const signOut = gateway.calls.filter((call) => call.route === 'POST /jellypass/household/v1/sign-out');
    expect(signOut).toHaveLength(1);
    expect(signOut[0]!.init.headers[DEVICE]).toBe(SECRET);
    expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
  });
});
