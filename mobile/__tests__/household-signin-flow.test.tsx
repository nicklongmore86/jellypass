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
import type { SignInController } from '../src/session/signin-controller';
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
let signin: SignInController | undefined;
let changeHousehold: (() => Promise<void>) | undefined;
function LinkProbe() {
  const session = useSession();
  useEffect(() => {
    offer = session.offerLink;
    signin = session.signin;
    changeHousehold = session.changeHousehold;
  });
  return null;
}

/** A promise held until `release()`: a response that is "still on its way". */
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return {
    promise,
    release: () => act(async () => release()),
    // For a screen that is gone: nothing to draw, so no act.
    releaseUnmounted: async () => {
      release();
      for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

async function start(routes: Routes) {
  const gateway = fakeGateway(routes);
  mounted = await render(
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

let mounted: Awaited<ReturnType<typeof render>> | undefined;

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

// A test that makes the store fail puts it right for the next.
const storeCalls = { get: store.getItemAsync.getMockImplementation()!, set: store.setItemAsync.getMockImplementation()!, delete: store.deleteItemAsync.getMockImplementation()! };

afterEach(() => {
  jest.useRealTimers();
});

beforeEach(() => {
  store.__items.clear();
  jest.clearAllMocks();
  store.getItemAsync.mockImplementation(storeCalls.get);
  store.setItemAsync.mockImplementation(storeCalls.set);
  store.deleteItemAsync.mockImplementation(storeCalls.delete);
  offer = undefined;
  signin = undefined;
  changeHousehold = undefined;
  mounted = undefined;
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

  it('status required: false keeps it and reaches the picker through one more look at the list', async () => {
    keepSecret();
    let lists = 0;
    const gateway = await start(
      server([], {
        // The first list is marked (and empty); the household has switched it off since, so the next has no marker.
        'GET /Users/Public': () => answer(200, ++lists === 1 ? [] : PROFILES, lists === 1 ? MARK : {}),
        'GET /jellypass/household/v1/status': () => answer(200, { required: false, available: false, unlocked: false, device: null }),
      }),
    );
    await type('Household address', 'media.example.com');
    await press('Continue');
    await settle();
    expect(shows('Choose your profile to sign in.')).toBe(true);
    expect(shows(HOUSEHOLD_TEXT.signOutDevice)).toBe(false);
    expect(storedSecret()).toEqual({ address: ORIGIN, secret: SECRET });
    expect(gateway.routes()).toEqual(['GET /Users/Public', 'GET /jellypass/household/v1/status', 'GET /Users/Public']);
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

describe('review round 1', () => {
  const typed = (label: string) => screen.getByLabelText(label);
  const unlockCalls = (gateway: { routes: () => string[] }) => gateway.routes().filter((route) => route.includes('/household/v1/devices'));

  describe('the household password has its own state (finding 1, rule H)', () => {
    it('is empty after it is sent, not editable while the unlock is out, and never reaches the hidden-member form', async () => {
      const unlockGate = gate();
      const base = server();
      let body: { Username: string; Pw: string } | undefined;
      await toHousehold({
        ...base,
        'POST /jellypass/household/v1/devices': async (call) => {
          await unlockGate.promise;
          return base['POST /jellypass/household/v1/devices']!(call);
        },
        'POST /Users/AuthenticateByName': (call) => {
          body = JSON.parse(call.init.body!) as { Username: string; Pw: string };
          return signedInAnswer('Ben');
        },
      });
      await type(HOUSEHOLD_TEXT.field, HOUSEHOLD_PASSWORD);
      await press(HOUSEHOLD_TEXT.submit);
      expect(typed(HOUSEHOLD_TEXT.field).props.value).toBe('');
      expect(typed(HOUSEHOLD_TEXT.field).props.editable).toBe(false);
      // Autofill or a second entry while the unlock is out lands in the household field only.
      await act(async () => typed(HOUSEHOLD_TEXT.field).props.onChangeText('autofilled-while-pending'));
      await unlockGate.release();
      await settle();
      expect(shows('Choose your profile to sign in.')).toBe(true);
      await press('Sign in with a different name');
      expect(typed('Password').props.value).toBe('');
      await type('Name', 'hidden member');
      await press('Sign in');
      await settle();
      expect(body).toEqual({ Username: 'hidden member', Pw: '' });
    });
  });

  describe('one owner for the household state (findings 2 and 3, rules A to C)', () => {
    it('an older unlock that finishes after the household was left and entered again never overwrites the newer one, and its own device is signed out', async () => {
      const first = gate();
      const issue = [SECRET, NEXT_SECRET];
      const base = server([], {}, issue);
      let started = 0;
      const gateway = await toHousehold({
        ...base,
        'POST /jellypass/household/v1/devices': async (call) => {
          started += 1;
          // The first unlock is slow; the second answers at once.
          if (started === 1) await first.promise;
          return base['POST /jellypass/household/v1/devices']!(call);
        },
      });
      await type(HOUSEHOLD_TEXT.field, HOUSEHOLD_PASSWORD);
      await press(HOUSEHOLD_TEXT.submit);
      // While one is in flight none starts: a second is refused, and sends nothing.
      await act(async () => signin!.unlock(HOUSEHOLD_PASSWORD));
      expect(started).toBe(1);
      // Another household is chosen through a link (the one in flight is no longer current), then this one again.
      await act(async () => offer!(OTHER_ORIGIN));
      await press('Continue');
      await settle();
      await act(async () => offer!(ORIGIN));
      await press('Continue');
      await settle();
      expect(shows(HOUSEHOLD_TEXT.title)).toBe(true);
      await unlock();
      expect(shows('Choose your profile to sign in.')).toBe(true);
      await first.release();
      await settle();
      // The older one's device is signed out with its own secret; the one kept is the newer unlock's.
      const signedOut = gateway.calls.filter((call) => call.route === 'POST /jellypass/household/v1/sign-out').map((call) => call.init.headers[DEVICE]);
      expect(started).toBe(2);
      expect(signedOut).toHaveLength(1);
      expect(signedOut[0]).not.toBe(storedSecret()!.secret);
      expect(shows('Choose your profile to sign in.')).toBe(true);
    });

    it('an unlock still out when the provider unmounts is never kept, and its device is signed out', async () => {
      const unlockGate = gate();
      const base = server();
      const gateway = await toHousehold({
        ...base,
        'POST /jellypass/household/v1/devices': async (call) => {
          await unlockGate.promise;
          return base['POST /jellypass/household/v1/devices']!(call);
        },
      });
      await type(HOUSEHOLD_TEXT.field, HOUSEHOLD_PASSWORD);
      await press(HOUSEHOLD_TEXT.submit);
      await mounted!.unmount();
      await unlockGate.releaseUnmounted();
      expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
      expect(gateway.calls.filter((call) => call.route === 'POST /jellypass/household/v1/sign-out').map((call) => call.init.headers[DEVICE])).toEqual([SECRET]);
    });

    it('a double tap before the button is drawn disabled sends one unlock', async () => {
      const unlockGate = gate();
      const base = server();
      const gateway = await toHousehold({
        ...base,
        'POST /jellypass/household/v1/devices': async (call) => {
          await unlockGate.promise;
          return base['POST /jellypass/household/v1/devices']!(call);
        },
      });
      await type(HOUSEHOLD_TEXT.field, HOUSEHOLD_PASSWORD);
      // The submit handler as drawn before the first tap (it still holds the typed password), called again once the
      // first unlock is out: what a second tap before the next render does.
      const stale = typed(HOUSEHOLD_TEXT.field).props.onSubmitEditing as () => void;
      await press(HOUSEHOLD_TEXT.submit);
      await act(async () => stale());
      await unlockGate.release();
      await settle();
      expect(unlockCalls(gateway)).toHaveLength(1);
    });
  });

  describe('signing out of the household (finding 4, rule D)', () => {
    const toPicker = async (routes: Routes) => {
      const gateway = await start(routes);
      await type('Household address', 'media.example.com');
      await press('Continue');
      await settle();
      return gateway;
    };

    it('with the household unreachable and the delete failing says it did not work, keeps the secret, and a restart still has it', async () => {
      keepSecret();
      const routes = server([SECRET], { 'POST /jellypass/household/v1/sign-out': offline });
      await toPicker(routes);
      store.deleteItemAsync.mockImplementation(async (key: string) => {
        if (key === DEVICE_SECRET_KEY) throw new Error('keychain locked');
        store.__items.delete(key);
      });
      await press(HOUSEHOLD_TEXT.signOutDevice);
      await settle();
      expect(shows(HOUSEHOLD_TEXT.signOutFailed)).toBe(true);
      expect(shows('Choose your profile to sign in.')).toBe(true);
      expect(storedSecret()).toEqual({ address: ORIGIN, secret: SECRET });
      // Restart: the restored secret is the live one, and it is what the next list request carries.
      await mounted!.unmount();
      store.deleteItemAsync.mockImplementation(async (key: string) => void store.__items.delete(key));
      const again = await toPicker(server([SECRET]));
      expect(shows('Choose your profile to sign in.')).toBe(true);
      expect(again.calls.find((call) => call.route === 'GET /Users/Public')!.init.headers[DEVICE]).toBe(SECRET);
    });

    it('counts as done when only the local delete worked, and when only the household confirmed it', async () => {
      keepSecret();
      await toPicker(server([SECRET], { 'POST /jellypass/household/v1/sign-out': offline }));
      await press(HOUSEHOLD_TEXT.signOutDevice);
      await settle();
      expect(shows(HOUSEHOLD_TEXT.title)).toBe(true);
      expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
      await mounted!.unmount();
      store.__items.clear();
      keepSecret();
      await toPicker(server([SECRET]));
      store.deleteItemAsync.mockImplementation(async (key: string) => {
        if (key === DEVICE_SECRET_KEY) throw new Error('keychain locked');
      });
      await press(HOUSEHOLD_TEXT.signOutDevice);
      await settle();
      expect(shows(HOUSEHOLD_TEXT.title)).toBe(true);
      expect(shows(HOUSEHOLD_TEXT.signOutFailed)).toBe(false);
    });

    it('is also offered on a household with the marker whose list is genuinely empty', async () => {
      keepSecret();
      await toPicker(server([SECRET], { 'GET /Users/Public': () => answer(200, [], MARK) }));
      expect(shows('Sign in')).toBe(true);
      expect(button(HOUSEHOLD_TEXT.signOutDevice)).toBeTruthy();
    });
  });

  describe('leaving a household from anywhere (finding 5, rule E)', () => {
    it('typing another address at the start-up address step signs the old device out at its own origin first', async () => {
      keepSecret();
      const gateway = await start(server([SECRET], { 'GET /Users/Public': () => answer(200, PROFILES) }));
      expect(shows('Connect to your household')).toBe(true);
      await type('Household address', 'films.example.net:8443');
      await press('Continue');
      await settle();
      expect(gateway.calls.map((call) => `${call.route.split(' ')[0]} ${call.url}`)).toEqual([
        `POST ${ORIGIN}/jellypass/household/v1/sign-out`,
        `GET ${OTHER_ORIGIN}/Users/Public`,
      ]);
      expect(gateway.calls[0]!.init.headers[DEVICE]).toBe(SECRET);
      expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
      expect(gateway.calls[1]!.init.headers[DEVICE]).toBeUndefined();
    });

    it('typing the same address keeps the secret and asks nothing of the household', async () => {
      keepSecret();
      const gateway = await start(server([SECRET]));
      await type('Household address', 'media.example.com');
      await press('Continue');
      await settle();
      expect(shows('Choose your profile to sign in.')).toBe(true);
      expect(gateway.routes()).not.toContain('POST /jellypass/household/v1/sign-out');
      expect(storedSecret()).toEqual({ address: ORIGIN, secret: SECRET });
    });

    it('accepting a setup link at the start-up address step does the same', async () => {
      keepSecret();
      const gateway = await start(server([SECRET], { 'GET /Users/Public': () => answer(200, PROFILES) }));
      await act(async () => offer!(OTHER_ORIGIN));
      await settle();
      await press('Continue');
      await settle();
      expect(gateway.calls.map((call) => `${call.route.split(' ')[0]} ${call.url}`)).toEqual([
        `POST ${ORIGIN}/jellypass/household/v1/sign-out`,
        `GET ${OTHER_ORIGIN}/Users/Public`,
      ]);
      expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
    });
  });

  describe('the requirement turned off meanwhile (finding 6, rule F)', () => {
    it('a 409 not set up reloads the list once and shows ordinary sign-in when the marker is gone', async () => {
      let on = true;
      const base = server();
      const gateway = await toHousehold({
        ...base,
        'GET /Users/Public': (call) => (on ? base['GET /Users/Public']!(call) : answer(200, PROFILES)),
        'POST /jellypass/household/v1/devices': () => answer(409, { error: 'household_sign_in_not_set_up' }),
      });
      expect(shows(HOUSEHOLD_TEXT.title)).toBe(true);
      on = false;
      await unlock();
      expect(shows('Choose your profile to sign in.')).toBe(true);
      expect(shows(SIGNIN_ERROR_TEXT.not_set_up)).toBe(false);
      expect(gateway.routes().filter((route) => route === 'GET /Users/Public')).toHaveLength(2);
    });

    it('while the marker is still there it stays on the step with the message, and does not loop', async () => {
      const gateway = await toHousehold(server([], { 'POST /jellypass/household/v1/devices': () => answer(409, { error: 'household_sign_in_not_set_up' }) }));
      await unlock();
      expect(shows(HOUSEHOLD_TEXT.title)).toBe(true);
      expect(shows(SIGNIN_ERROR_TEXT.not_set_up)).toBe(true);
      expect(gateway.routes().filter((route) => route === 'GET /Users/Public')).toHaveLength(2);
    });
  });

  describe('input and holds (findings 7 and 8, rules I and J)', () => {
    it('does not limit the household password in the app: 300 code points are sent whole', async () => {
      const long = '😀'.repeat(300);
      let sent: string | undefined;
      await toHousehold(
        server([], {
          'POST /jellypass/household/v1/devices': (call) => {
            sent = (JSON.parse(call.init.body!) as { password: string }).password;
            return answer(401, { error: 'invalid_household_password' });
          },
        }),
      );
      expect(typed(HOUSEHOLD_TEXT.field).props.maxLength).toBeUndefined();
      await unlock(long);
      expect(sent).toBe(long);
    });

    it('a 429 hold survives a setup link opened and cancelled, and ends at its time', async () => {
      jest.useFakeTimers();
      try {
        await toHousehold(
          server([], { 'POST /jellypass/household/v1/devices': () => answer(429, { error: 'too_many_unlock_attempts' }, { 'Retry-After': '60' }) }),
        );
        await unlock();
        expect(isDisabled(HOUSEHOLD_TEXT.submit)).toBe(true);
        await act(async () => offer!(OTHER_ORIGIN));
        await settle();
        await press('Cancel');
        await settle();
        expect(isDisabled(HOUSEHOLD_TEXT.submit)).toBe(true);
        await act(async () => {
          jest.advanceTimersByTime(61_000);
        });
        expect(isDisabled(HOUSEHOLD_TEXT.submit)).toBe(false);
      } finally {
        jest.useRealTimers();
      }
    });

    it('a call that really times out says offline and keeps the secret', async () => {
      jest.useFakeTimers();
      try {
        keepSecret();
        await start(
          server([SECRET], {
            // Never answers; ends only when the app's own timeout aborts it.
            'GET /jellypass/household/v1/status': (call) =>
              new Promise((_resolve, reject) => call.init.signal.addEventListener('abort', () => reject(new TypeError('aborted')))),
          }),
        );
        await type('Household address', 'media.example.com');
        await press('Continue');
        await act(async () => {
          jest.advanceTimersByTime(25_000);
        });
        await settle();
        expect(shows(SIGNIN_ERROR_TEXT.offline)).toBe(true);
        expect(storedSecret()).toEqual({ address: ORIGIN, secret: SECRET });
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('the secret goes with a profile sign-in only after a marker (finding 9, rule G)', () => {
    it('a household whose list has no marker gets none, though a secret is kept', async () => {
      keepSecret();
      const gateway = await start({
        'GET /Users/Public': () => answer(200, PROFILES),
        'POST /Users/AuthenticateByName': () => signedInAnswer('Ben'),
        'GET /jellypass/app/v1/me': ME,
      });
      await type('Household address', 'media.example.com');
      await press('Continue');
      await settle();
      await press('Ana Lima');
      await settle();
      expect(gateway.calls.find((call) => call.route === 'POST /Users/AuthenticateByName')!.init.headers[DEVICE]).toBeUndefined();
      // The list itself still carried it (that is how a marked household's list is read), and nothing else did.
      expect(withHeader(gateway.calls)).toEqual(['GET /Users/Public']);
      expect(storedSecret()).toEqual({ address: ORIGIN, secret: SECRET });
    });
  });

  it('reading the credential item at start-up writes nothing on an install that never used a household password', async () => {
    await start({ 'GET /Users/Public': () => answer(200, PROFILES) });
    expect(store.setItemAsync).not.toHaveBeenCalled();
    expect(store.__items.size).toBe(0);
  });
});

describe('review round 2', () => {
  const prompt = () => shows('Connect to this household?');
  const signOuts = (gateway: { calls: Call[] }) => gateway.calls.filter((call) => call.route === 'POST /jellypass/household/v1/sign-out');
  const atAddress = async (routes: Routes) => {
    const gateway = await start(routes);
    await type('Household address', 'media.example.com');
    await press('Continue');
    await settle();
    return gateway;
  };
  const openLink = async (origin = OTHER_ORIGIN) => {
    await act(async () => offer!(origin));
    await settle();
  };

  // Contract v2 rule 5 replaced rule K: a link is no longer held back while an operation runs. It is shown at once, as
  // on main, and the operation's result lands in the sign-in controller, whichever screen is on show.
  describe('a setup link during an operation is shown at once, and the result still lands (v2 rules 2 and 5)', () => {
    it('during an unlock: the result lands while the prompt is open, and Cancel shows it', async () => {
      const unlockGate = gate();
      const base = server();
      await toHousehold({
        ...base,
        'POST /jellypass/household/v1/devices': async (call) => {
          await unlockGate.promise;
          return base['POST /jellypass/household/v1/devices']!(call);
        },
      });
      await type(HOUSEHOLD_TEXT.field, HOUSEHOLD_PASSWORD);
      await press(HOUSEHOLD_TEXT.submit);
      await openLink();
      expect(prompt()).toBe(true);
      await unlockGate.release();
      await settle();
      expect(prompt()).toBe(true);
      expect(storedSecret()).toEqual({ address: ORIGIN, secret: SECRET });
      // Cancelled, the sign-in screen is back and shows the picker, not a password step for an unlocked phone.
      await press('Cancel');
      await settle();
      expect(shows('Choose your profile to sign in.')).toBe(true);
      expect(storedSecret()).toEqual({ address: ORIGIN, secret: SECRET });
    });

    it('accepted after the unlock, the link ends the device it made, at its own household', async () => {
      const unlockGate = gate();
      const base = server();
      const gateway = await toHousehold({
        ...base,
        'POST /jellypass/household/v1/devices': async (call) => {
          await unlockGate.promise;
          return base['POST /jellypass/household/v1/devices']!(call);
        },
        'GET /Users/Public': (call) => (call.url.startsWith(OTHER_ORIGIN) ? answer(200, PROFILES) : base['GET /Users/Public']!(call)),
      });
      await type(HOUSEHOLD_TEXT.field, HOUSEHOLD_PASSWORD);
      await press(HOUSEHOLD_TEXT.submit);
      await openLink();
      expect(prompt()).toBe(true);
      await unlockGate.release();
      await settle();
      await press('Continue');
      await settle();
      expect(signOuts(gateway).map((call) => [call.url, call.init.headers[DEVICE]])).toEqual([[`${ORIGIN}/jellypass/household/v1/sign-out`, SECRET]]);
      expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
      expect(shows('films.example.net:8443')).toBe(true);
    });

    it('during an unlock that never answers: the link is shown at once, and the timeout says so after Cancel', async () => {
      jest.useFakeTimers();
      await toHousehold(
        server([], {
          'POST /jellypass/household/v1/devices': (call) => new Promise((_resolve, reject) => call.init.signal.addEventListener('abort', () => reject(new TypeError('aborted')))),
        }),
      );
      await type(HOUSEHOLD_TEXT.field, HOUSEHOLD_PASSWORD);
      await press(HOUSEHOLD_TEXT.submit);
      await openLink();
      expect(prompt()).toBe(true);
      await act(async () => {
        jest.advanceTimersByTime(21_000);
      });
      await settle();
      expect(prompt()).toBe(true);
      await press('Cancel');
      await settle();
      expect(shows(SIGNIN_ERROR_TEXT.offline)).toBe(true);
      expect(shows(HOUSEHOLD_TEXT.title)).toBe(true);
    });

    it('during a device sign-out: Cancel shows it still in flight without asking again, then its result', async () => {
      keepSecret();
      const outGate = gate();
      const gateway = await atAddress(
        server([SECRET], {
          'POST /jellypass/household/v1/sign-out': async () => {
            await outGate.promise;
            return answer(200, { status: 'signed_out' });
          },
        }),
      );
      await press(HOUSEHOLD_TEXT.signOutDevice);
      await openLink();
      expect(prompt()).toBe(true);
      const lists = gateway.routes().filter((route) => route === 'GET /Users/Public').length;
      await press('Cancel');
      await settle();
      // The new screen shows the operation in flight (v2 rule 3): nothing is asked again, and nothing else can start.
      expect(shows('Choose your profile to sign in.')).toBe(true);
      expect(isDisabled(HOUSEHOLD_TEXT.signOutDevice)).toBe(true);
      expect(isDisabled('Change household')).toBe(true);
      expect(gateway.routes().filter((route) => route === 'GET /Users/Public')).toHaveLength(lists);
      await outGate.release();
      await settle();
      // Signed out: the household password step, with no secret and nothing left of the picker.
      expect(shows(HOUSEHOLD_TEXT.title)).toBe(true);
      expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
      expect(signOuts(gateway)).toHaveLength(1);
    });

    it('a device sign-out that failed says so after the link was opened and cancelled, and keeps the secret', async () => {
      keepSecret();
      const outGate = gate();
      await atAddress(
        server([SECRET], {
          'POST /jellypass/household/v1/sign-out': async () => {
            await outGate.promise;
            throw new TypeError('Network request failed');
          },
        }),
      );
      store.deleteItemAsync.mockImplementation(async (key: string) => {
        if (key === DEVICE_SECRET_KEY) throw new Error('keychain locked');
      });
      await press(HOUSEHOLD_TEXT.signOutDevice);
      await openLink();
      await outGate.release();
      await settle();
      expect(prompt()).toBe(true);
      await press('Cancel');
      await settle();
      expect(shows('Choose your profile to sign in.')).toBe(true);
      expect(shows(HOUSEHOLD_TEXT.signOutFailed)).toBe(true);
      expect(storedSecret()).toEqual({ address: ORIGIN, secret: SECRET });
    });

    it('during a profile sign-in on a marked household: the link is shown at once, and no device sign-out can overlap it', async () => {
      keepSecret();
      const signInGate = gate();
      const gateway = await atAddress(
        server([SECRET], {
          'POST /Users/AuthenticateByName': async () => {
            await signInGate.promise;
            return signedInAnswer('Ben');
          },
        }),
      );
      await press('Ana Lima');
      await openLink();
      expect(prompt()).toBe(true);
      await press('Cancel');
      await settle();
      // The other operations refuse to start (nothing is sent), and their buttons are disabled too.
      expect(isDisabled(HOUSEHOLD_TEXT.signOutDevice)).toBe(true);
      expect(isDisabled('Change household')).toBe(true);
      await act(async () => signin!.signOutDevice());
      expect(signOuts(gateway)).toEqual([]);
      await signInGate.release();
      await settle();
      expect(storedSecret()).toEqual({ address: ORIGIN, secret: SECRET });
      expect(signOuts(gateway)).toEqual([]);
    });

    it('a household without the marker keeps today\'s behaviour: a link opened during a sign-in is shown at once', async () => {
      const signInGate = gate();
      await atAddress({
        'GET /Users/Public': () => answer(200, PROFILES),
        'POST /Users/AuthenticateByName': async () => {
          await signInGate.promise;
          return signedInAnswer('Ben');
        },
        'GET /jellypass/app/v1/me': ME,
      });
      await press('Ana Lima');
      await openLink();
      expect(prompt()).toBe(true);
      await signInGate.release();
      await settle();
    });
  });

  describe('results are applied by the household, not by a screen (rule M)', () => {
    it('a 429 that arrives while the link prompt is open still holds the buttons', async () => {
      const listGate = gate();
      let lists = 0;
      const base = server();
      await atAddressWith({
        ...base,
        'GET /Users/Public': async (call) => {
          lists += 1;
          if (lists === 1) {
            await listGate.promise;
            return answer(429, { error: 'too_many_requests' }, { 'Retry-After': '60' });
          }
          return base['GET /Users/Public']!(call);
        },
      });
      await openLink();
      expect(prompt()).toBe(true);
      await listGate.release();
      await settle();
      expect(signin!.getSnapshot().held).toBe(true);
      await press('Cancel');
      await settle();
      // The screen shown after Cancel shows the hold and asks nothing (review 3 finding 5): one list request in all.
      expect(shows(SIGNIN_ERROR_TEXT.rate_limited)).toBe(true);
      expect(isDisabled('Try again')).toBe(true);
      expect(lists).toBe(1);
    });

    async function atAddressWith(routes: Routes) {
      await start(routes);
      await type('Household address', 'media.example.com');
      await press('Continue');
    }
  });

  describe('profile list checks are latest-wins (rule N, finding 6)', () => {
    it('an older answer arriving last restores neither the marker nor anything else', async () => {
      keepSecret();
      const olderGate = gate();
      let lists = 0;
      const gateway = await start(
        server([SECRET], {
          'GET /Users/Public': async () => {
            lists += 1;
            if (lists === 1) {
              await olderGate.promise;
              return answer(200, PROFILES, MARK);
            }
            return answer(200, PROFILES);
          },
          'POST /Users/AuthenticateByName': () => signedInAnswer('Ben'),
        }),
      );
      await type('Household address', 'media.example.com');
      await press('Continue');
      // The first list waits; a setup link opened and cancelled puts a new screen there, which loads the list again.
      await openLink();
      await press('Cancel');
      await settle();
      expect(shows('Choose your profile to sign in.')).toBe(true);
      await olderGate.release();
      await settle();
      expect(shows(HOUSEHOLD_TEXT.signOutDevice)).toBe(false);
      expect(gateway.routes()).not.toContain('GET /jellypass/household/v1/status');
      await press('Ana Lima');
      await settle();
      expect(gateway.calls.find((call) => call.route === 'POST /Users/AuthenticateByName')!.init.headers[DEVICE]).toBeUndefined();
    });

    it('a check cancelled by moving household asks nothing more and writes nothing (review 3: cancelled check and marker)', async () => {
      keepSecret();
      const listGate = gate();
      const gateway = await start(
        server([SECRET], {
          'GET /Users/Public': async (call) => {
            if (call.url.startsWith(OTHER_ORIGIN)) return answer(200, PROFILES);
            await listGate.promise;
            return answer(200, PROFILES, MARK);
          },
        }),
      );
      await type('Household address', 'media.example.com');
      await press('Continue');
      await openLink();
      await press('Continue');
      await settle();
      expect(shows('films.example.net:8443')).toBe(true);
      await listGate.release();
      await settle();
      expect(gateway.calls.filter((call) => call.url.startsWith(ORIGIN)).map((call) => call.route)).toEqual(['GET /Users/Public', 'POST /jellypass/household/v1/sign-out']);
      // The other household's picker stays ordinary: the cancelled check's marker went nowhere.
      expect(shows('Choose your profile to sign in.')).toBe(true);
      expect(shows(HOUSEHOLD_TEXT.signOutDevice)).toBe(false);
    });

    it('an unlock cannot start while a check is out, so a status answer is always about the secret it was sent with', async () => {
      const statusGate = gate();
      const base = server();
      const gateway = await start({
        ...base,
        'GET /jellypass/household/v1/status': async (call) => {
          const decided = base['GET /jellypass/household/v1/status']!(call);
          await statusGate.promise;
          return decided;
        },
      });
      await type('Household address', 'media.example.com');
      await press('Continue');
      await settle();
      await act(async () => signin!.unlock(HOUSEHOLD_PASSWORD));
      await statusGate.release();
      await settle();
      expect(shows(HOUSEHOLD_TEXT.title)).toBe(true);
      expect(gateway.routes().filter((route) => route.includes('/household/v1/devices'))).toEqual([]);
      expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
    });
  });

  describe('the secret\'s own origin (rule O, finding 4)', () => {
    it('after a restart, accepting a setup link to the same household does not end its device', async () => {
      keepSecret();
      const gateway = await start(server([SECRET]));
      expect(shows('Connect to your household')).toBe(true);
      await openLink(ORIGIN);
      expect(prompt()).toBe(true);
      await press('Continue');
      await settle();
      expect(signOuts(gateway)).toEqual([]);
      expect(storedSecret()).toEqual({ address: ORIGIN, secret: SECRET });
      expect(shows('Choose your profile to sign in.')).toBe(true);
    });
  });

  describe('a start-up read of the secret that failed (rule P, finding 5)', () => {
    it('is read again before the secret is first used, and before another household overwrites it', async () => {
      keepSecret();
      let first = true;
      store.getItemAsync.mockImplementation(async (key: string, options?: unknown) => {
        if (key === DEVICE_SECRET_KEY && first) {
          first = false;
          throw new Error('keychain locked');
        }
        return storeCalls.get(key, options);
      });
      const gateway = await start(server([SECRET], {}, [NEXT_SECRET]));
      await type('Household address', 'films.example.net:8443');
      await press('Continue');
      await settle();
      // The second read found the live device at the first household; it was not mistaken for "none", and was ended
      // there before anything was asked of the other household.
      expect(shows(HOUSEHOLD_TEXT.title)).toBe(true);
      expect(gateway.calls.slice(0, 2).map((call) => `${call.route.split(' ')[0]} ${call.url}`)).toEqual([
        `POST ${ORIGIN}/jellypass/household/v1/sign-out`,
        `GET ${OTHER_ORIGIN}/Users/Public`,
      ]);
      await unlock();
      expect(signOuts(gateway).map((call) => [call.url, call.init.headers[DEVICE]])).toEqual([[`${ORIGIN}/jellypass/household/v1/sign-out`, SECRET]]);
      expect(storedSecret()).toEqual({ address: OTHER_ORIGIN, secret: NEXT_SECRET });
    });

    it('carries on when it still cannot be read', async () => {
      keepSecret();
      store.getItemAsync.mockImplementation(async (key: string, options?: unknown) => {
        if (key === DEVICE_SECRET_KEY) throw new Error('keychain locked');
        return storeCalls.get(key, options);
      });
      const gateway = await start(server([], { 'GET /Users/Public': () => answer(200, PROFILES) }));
      await type('Household address', 'media.example.com');
      await press('Continue');
      await settle();
      expect(shows('Choose your profile to sign in.')).toBe(true);
      expect(gateway.routes()).toEqual(['GET /Users/Public']);
    });

    it('a start-up read that finishes after the provider is gone assigns nothing', async () => {
      const readGate = gate();
      store.getItemAsync.mockImplementation(async (key: string, options?: unknown) => {
        if (key === DEVICE_SECRET_KEY) await readGate.promise;
        return storeCalls.get(key, options);
      });
      keepSecret();
      await start(server());
      const controller = signin!;
      await mounted!.unmount();
      await readGate.releaseUnmounted();
      // Nothing kept: moving to another household would have no device to end.
      expect(controller.mustEnd(OTHER_ORIGIN)).toBe(false);
    });
  });
});

describe('review round 3 (contract v2)', () => {
  const prompt = () => shows('Connect to this household?');
  const signOuts = (gateway: { calls: Call[] }) => gateway.calls.filter((call) => call.route === 'POST /jellypass/household/v1/sign-out');
  const at = (gateway: { calls: Call[] }) => gateway.calls.map((call) => `${call.route.split(' ')[0]} ${call.url}`);
  const openLink = async (origin = OTHER_ORIGIN) => {
    await act(async () => offer!(origin));
    await settle();
  };
  /** The household, with the unlock held until `release()`, and an ordinary household at the other origin. */
  async function unlocking() {
    const unlockGate = gate();
    const base = server();
    const gateway = await toHousehold({
      ...base,
      'GET /Users/Public': (call) => (call.url.startsWith(OTHER_ORIGIN) ? answer(200, PROFILES) : base['GET /Users/Public']!(call)),
      'POST /jellypass/household/v1/devices': async (call) => {
        await unlockGate.promise;
        return base['POST /jellypass/household/v1/devices']!(call);
      },
    });
    await type(HOUSEHOLD_TEXT.field, HOUSEHOLD_PASSWORD);
    await press(HOUSEHOLD_TEXT.submit);
    return { gateway, release: unlockGate.release };
  }

  describe('finding 2: no link is held unseen, and Change household waits for the operation', () => {
    it('a link opened during an unlock is shown at once; Change household is refused until the unlock settles', async () => {
      const { gateway, release } = await unlocking();
      expect(isDisabled('Change household')).toBe(true);
      await act(async () => changeHousehold!());
      expect(shows('Connect to your household')).toBe(false);
      expect(shows(HOUSEHOLD_TEXT.title)).toBe(true);
      await openLink();
      expect(prompt()).toBe(true);
      await release();
      await settle();
      expect(prompt()).toBe(true);
      expect(storedSecret()).toEqual({ address: ORIGIN, secret: SECRET });
      await press('Continue');
      await settle();
      expect(signOuts(gateway).map((call) => [call.url, call.init.headers[DEVICE]])).toEqual([[`${ORIGIN}/jellypass/household/v1/sign-out`, SECRET]]);
      expect(shows('films.example.net:8443')).toBe(true);
      expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
    });

    it('a device sign-out cannot overlap Change household: the button waits, and a call is refused', async () => {
      keepSecret();
      const outGate = gate();
      const gateway = await start(
        server([SECRET], {
          'POST /jellypass/household/v1/sign-out': async (call) => {
            await outGate.promise;
            return server([SECRET])['POST /jellypass/household/v1/sign-out']!(call);
          },
        }),
      );
      await type('Household address', 'media.example.com');
      await press('Continue');
      await settle();
      await press(HOUSEHOLD_TEXT.signOutDevice);
      expect(isDisabled('Change household')).toBe(true);
      await act(async () => changeHousehold!());
      expect(shows('Signing out…')).toBe(false);
      await outGate.release();
      await settle();
      expect(shows(HOUSEHOLD_TEXT.title)).toBe(true);
      expect(signOuts(gateway)).toHaveLength(1);
      expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
    });
  });

  describe('rule 6: accepting a link during an unlock', () => {
    it('moves at once; the unlock answering afterwards signs its own device out and is never stored', async () => {
      const { gateway, release } = await unlocking();
      await openLink();
      await press('Continue');
      await settle();
      expect(shows('films.example.net:8443')).toBe(true);
      await release();
      await settle();
      expect(signOuts(gateway).map((call) => [call.url, call.init.headers[DEVICE]])).toEqual([[`${ORIGIN}/jellypass/household/v1/sign-out`, SECRET]]);
      expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
      expect(gateway.calls.filter((call) => call.url.startsWith(OTHER_ORIGIN)).every((call) => call.init.headers[DEVICE] === undefined)).toBe(true);
      expect(shows('Choose your profile to sign in.')).toBe(true);
      expect(shows(HOUSEHOLD_TEXT.title)).toBe(false);
    });
  });

  describe('finding 3: a profile sign-in answered after the provider unmounts (main kept it too)', () => {
    it.each([
      ['a household without the marker', () => ({ 'GET /Users/Public': () => answer(200, PROFILES), 'POST /Sessions/Logout': () => answer(204) }) as Routes, false],
      ['a household that asks for its password', () => server([SECRET]), true],
    ])('on %s: not kept, no /me, and the token is revoked', async (_name, routes, marked) => {
      if (marked) keepSecret();
      const signInGate = gate();
      const gateway = await toHousehold({
        ...routes(),
        'POST /Users/AuthenticateByName': async () => {
          await signInGate.promise;
          return signedInAnswer('Ben');
        },
        'GET /jellypass/app/v1/me': ME,
      });
      await press('Ana Lima');
      await mounted!.unmount();
      await signInGate.releaseUnmounted();
      expect(storedSession()).toBeUndefined();
      expect(gateway.routes()).not.toContain('GET /jellypass/app/v1/me');
      expect(gateway.routes().filter((route) => route === 'POST /Sessions/Logout')).toHaveLength(1);
      if (marked) expect(storedSecret()).toEqual({ address: ORIGIN, secret: SECRET });
    });
  });

  describe('finding 4: a start-up read of the secret that failed once', () => {
    const failFirstRead = () => {
      let first = true;
      store.getItemAsync.mockImplementation(async (key: string, options?: unknown) => {
        if (key === DEVICE_SECRET_KEY && first) {
          first = false;
          throw new Error('keychain locked');
        }
        return storeCalls.get(key, options);
      });
    };

    it('typing an ordinary household\'s address ends the old device at its own origin first', async () => {
      keepSecret();
      failFirstRead();
      const gateway = await start({ ...server([SECRET]), 'GET /Users/Public': () => answer(200, PROFILES) });
      await type('Household address', 'films.example.net:8443');
      await press('Continue');
      await settle();
      expect(at(gateway)).toEqual([`POST ${ORIGIN}/jellypass/household/v1/sign-out`, `GET ${OTHER_ORIGIN}/Users/Public`]);
      expect(gateway.calls[0]!.init.headers[DEVICE]).toBe(SECRET);
      expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
      expect(shows('Choose your profile to sign in.')).toBe(true);
    });

    it('Change household from the account tab ends the old device too', async () => {
      keepSession(TOKEN, ORIGIN);
      keepSecret();
      failFirstRead();
      const gateway = await start(server([SECRET]));
      await press('Change household');
      await settle();
      expect(shows('Connect to your household')).toBe(true);
      expect(gateway.routes()).toEqual(['GET /jellypass/app/v1/me', 'POST /Sessions/Logout', 'POST /jellypass/household/v1/sign-out']);
      expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
    });
  });

  describe('finding 5: a screen mounting during a 429 hold asks nothing', () => {
    it.each([
      ['the profile list', 'GET /Users/Public'],
      ['the status', 'GET /jellypass/household/v1/status'],
    ])('on %s: the new screen shows the hold, with Try again waiting', async (_name, route) => {
      keepSecret();
      const gateway = await start(server([SECRET], { [route]: () => answer(429, { error: 'too_many_requests' }, { 'Retry-After': '60' }) }));
      await type('Household address', 'media.example.com');
      await press('Continue');
      await settle();
      expect(isDisabled('Try again')).toBe(true);
      const asked = gateway.routes().length;
      await openLink();
      await press('Cancel');
      await settle();
      expect(shows(SIGNIN_ERROR_TEXT.rate_limited)).toBe(true);
      expect(isDisabled('Try again')).toBe(true);
      expect(gateway.routes()).toHaveLength(asked);
    });
  });

  describe('holds (also from review 3)', () => {
    it('a marked profile sign-in\'s 429 is recorded once', async () => {
      keepSecret();
      await start(server([SECRET], { 'POST /Users/AuthenticateByName': () => answer(429, { error: 'too_many_login_attempts' }, { 'Retry-After': '60' }) }));
      await type('Household address', 'media.example.com');
      await press('Continue');
      await settle();
      const timers = jest.spyOn(global, 'setTimeout');
      try {
        await press('Ana Lima');
        await settle();
        expect(shows(SIGNIN_ERROR_TEXT.rate_limited)).toBe(true);
        expect(timers.mock.calls.filter(([, ms]) => ms === 60_000)).toHaveLength(1);
      } finally {
        timers.mockRestore();
      }
    });

    it('a hold\'s timer does not outlive the provider', async () => {
      await toHousehold(server([], { 'POST /jellypass/household/v1/devices': () => answer(429, { error: 'too_many_unlock_attempts' }, { 'Retry-After': '60' }) }));
      const set = jest.spyOn(global, 'setTimeout');
      const clear = jest.spyOn(global, 'clearTimeout');
      try {
        await unlock();
        expect(isDisabled(HOUSEHOLD_TEXT.submit)).toBe(true);
        const holdTimers = set.mock.results.filter((_result, i) => set.mock.calls[i]![1] === 60_000).map((result) => result.value as unknown);
        expect(holdTimers).toHaveLength(1);
        await mounted!.unmount();
        expect(clear.mock.calls.some(([id]) => id === holdTimers[0])).toBe(true);
      } finally {
        set.mockRestore();
        clear.mockRestore();
      }
    });
  });
});

describe('review round 4', () => {
  const field = (label: string) => screen.getByLabelText(label);
  const lists = (gateway: { routes: () => string[] }) => gateway.routes().filter((route) => route === 'GET /Users/Public').length;
  const later = async (ms: number) =>
    act(async () => {
      jest.advanceTimersByTime(ms);
    });

  it('item 1: entering the same address again during a hold asks nothing, shows the hold, and Try again works once it ends', async () => {
    jest.useFakeTimers();
    let limited = true;
    const gateway = await toHousehold({
      'GET /Users/Public': () => (limited ? answer(429, { error: 'too_many_requests' }, { 'Retry-After': '60' }) : answer(200, PROFILES)),
    });
    expect(isDisabled('Try again')).toBe(true);
    await press('Change household');
    await settle();
    await type('Household address', 'media.example.com');
    await press('Continue');
    await settle();
    expect(lists(gateway)).toBe(1);
    expect(shows(SIGNIN_ERROR_TEXT.rate_limited)).toBe(true);
    expect(isDisabled('Try again')).toBe(true);
    limited = false;
    await later(61_000);
    expect(isDisabled('Try again')).toBe(false);
    await press('Try again');
    await settle();
    expect(lists(gateway)).toBe(2);
    expect(shows('Choose your profile to sign in.')).toBe(true);
  });

  it('item 2: an ordinary household\'s 429 on a sign-in answered after a link was opened and cancelled still holds the profiles', async () => {
    const signInGate = gate();
    await toHousehold({
      'GET /Users/Public': () => answer(200, PROFILES),
      'POST /Users/AuthenticateByName': async () => {
        await signInGate.promise;
        return answer(429, { error: 'too_many_login_attempts' }, { 'Retry-After': '60' });
      },
    });
    await press('Ana Lima');
    await act(async () => offer!(OTHER_ORIGIN));
    await settle();
    await press('Cancel');
    await settle();
    expect(isDisabled('Ana Lima')).toBe(false);
    await signInGate.release();
    await settle();
    expect(isDisabled('Ana Lima')).toBe(true);
  });

  describe('item 3: Go on the keyboard during a hold keeps what was typed, and sends nothing', () => {
    const limited = () => answer(429, { error: 'too_many_requests' }, { 'Retry-After': '60' });

    it('the household password', async () => {
      const gateway = await toHousehold(server([], { 'POST /jellypass/household/v1/devices': limited }));
      await unlock();
      await type(HOUSEHOLD_TEXT.field, 'typed-during-hold');
      await act(async () => field(HOUSEHOLD_TEXT.field).props.onSubmitEditing());
      expect(field(HOUSEHOLD_TEXT.field).props.value).toBe('typed-during-hold');
      expect(gateway.routes().filter((route) => route.includes('/household/v1/devices'))).toHaveLength(1);
    });

    it('a profile\'s password', async () => {
      const gateway = await toHousehold({ 'GET /Users/Public': () => answer(200, PROFILES), 'POST /Users/AuthenticateByName': limited });
      await press('ben');
      await type('Password', 'first');
      await press('Sign in');
      await settle();
      await type('Password', 'typed-during-hold');
      await act(async () => field('Password').props.onSubmitEditing());
      expect(field('Password').props.value).toBe('typed-during-hold');
      expect(gateway.routes().filter((route) => route === 'POST /Users/AuthenticateByName')).toHaveLength(1);
    });

    it('the name form', async () => {
      const gateway = await toHousehold({ 'GET /Users/Public': () => answer(200, PROFILES), 'POST /Users/AuthenticateByName': limited });
      await press('Sign in with a different name');
      await type('Name', 'hidden member');
      await press('Sign in');
      await settle();
      await type('Password', 'typed-during-hold');
      await act(async () => field('Password').props.onSubmitEditing());
      expect(field('Password').props.value).toBe('typed-during-hold');
      expect(gateway.routes().filter((route) => route === 'POST /Users/AuthenticateByName')).toHaveLength(1);
    });
  });

  it('item 4: a password typed on one profile\'s form is never sent for another profile', async () => {
    const gateway = await toHousehold({
      'GET /Users/Public': () => answer(200, [...PROFILES, { Id: 'u-cara', Name: 'Cara Diaz', HasPassword: true }]),
      'POST /Users/AuthenticateByName': () => answer(401, { error: 'unauthorized' }),
    });
    await press('ben');
    await type('Password', 'bens-password');
    // The form as drawn for ben (it still holds the typed password), called once another profile's form is up.
    const stale = field('Password').props.onSubmitEditing as () => void;
    await press('Choose another profile');
    await press('Cara Diaz');
    expect(shows('Sign in as Cara Diaz')).toBe(true);
    await act(async () => stale());
    await settle();
    expect(gateway.routes()).not.toContain('POST /Users/AuthenticateByName');
  });
});

describe('review round 5: start-up reads that failed are unknown, not none', () => {
  const SESSION = 'jellypass.session';
  let failing = false;
  /** While `failing`, every read of `keys` (the session and the device secret) fails (a locked Keychain). */
  const lockReads = (keys = [SESSION, DEVICE_SECRET_KEY]) => {
    failing = true;
    store.getItemAsync.mockImplementation(async (key: string, options?: unknown) => {
      if (failing && keys.includes(key)) throw new Error('keychain locked');
      return storeCalls.get(key, options);
    });
  };
  const at = (gateway: { calls: Call[] }) => gateway.calls.map((call) => `${call.route.split(' ')[0]} ${call.url}`);
  const endedAtA = [`POST ${ORIGIN}/Sessions/Logout`, `POST ${ORIGIN}/jellypass/household/v1/sign-out`];
  /** Household A, where the phone has a profile session and a device secret, and household B at the other origin. */
  function households(bMarked: boolean) {
    const a = server([SECRET]);
    const b = server([], {}, [NEXT_SECRET]);
    const routes: Routes = {};
    for (const route of new Set([...Object.keys(a), ...Object.keys(b)])) {
      routes[route] = (call) => {
        if (!call.url.startsWith(OTHER_ORIGIN)) return a[route]!(call);
        if (!bMarked && route === 'GET /Users/Public') return answer(200, PROFILES);
        if (!bMarked && route === 'POST /Users/AuthenticateByName') return signedInAnswer('Ben', 'synthetic-b-token-0001');
        return b[route]!(call);
      };
    }
    return routes;
  }
  async function restart(routes: Routes) {
    await mounted!.unmount();
    return start(routes);
  }
  async function toB() {
    await type('Household address', 'films.example.net:8443');
    await press('Continue');
    await settle();
  }

  beforeEach(() => {
    failing = false;
    keepSession(TOKEN, ORIGIN);
    keepSecret();
  });

  it('Codex\'s sequence, B asks for its password: storage recovers before the unlock, which ends A first', async () => {
    lockReads();
    const routes = households(true);
    const gateway = await start(routes);
    expect(shows('Connect to your household')).toBe(true);
    await toB();
    expect(shows(HOUSEHOLD_TEXT.title)).toBe(true);
    expect(at(gateway).filter((call) => call.includes(ORIGIN))).toEqual([]);
    failing = false;
    await unlock();
    expect(shows('Choose your profile to sign in.')).toBe(true);
    expect(at(gateway).filter((call) => call.includes(ORIGIN))).toEqual(endedAtA);
    expect(gateway.calls.find((call) => call.route === 'POST /Sessions/Logout')!.init.headers.Authorization).toContain(TOKEN);
    expect(gateway.calls.find((call) => call.url === `${ORIGIN}/jellypass/household/v1/sign-out`)!.init.headers[DEVICE]).toBe(SECRET);
    expect(storedSession()).toBeUndefined();
    expect(storedSecret()).toEqual({ address: OTHER_ORIGIN, secret: NEXT_SECRET });
    const again = await restart(routes);
    expect(shows('Connect to your household')).toBe(true);
    expect(again.routes()).not.toContain('GET /jellypass/app/v1/me');
  });

  it('B ordinary: storage recovers before a profile sign-in there, which ends A before B\'s session is kept', async () => {
    lockReads();
    const routes = households(false);
    const gateway = await start(routes);
    await toB();
    failing = false;
    await press('Ana Lima');
    await settle();
    expect(shows('Synthetic Member · Synthetic Household')).toBe(true);
    expect(at(gateway).filter((call) => call.includes(ORIGIN))).toEqual(endedAtA);
    expect(storedSession()).toMatchObject({ address: OTHER_ORIGIN, token: 'synthetic-b-token-0001' });
    expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
    const again = await restart(routes);
    expect(shows('Synthetic Member · Synthetic Household')).toBe(true);
    expect(again.calls.map((call) => call.url)).toEqual([`${OTHER_ORIGIN}/jellypass/app/v1/me`]);
  });

  it('storage recovering during the move: A is ended there, before anything is asked of B', async () => {
    lockReads();
    const routes = households(true);
    const gateway = await start(routes);
    failing = false;
    await toB();
    expect(at(gateway).slice(0, 3)).toEqual([...endedAtA, `GET ${OTHER_ORIGIN}/Users/Public`]);
    expect(storedSession()).toBeUndefined();
    expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
    const again = await restart(routes);
    expect(shows('Connect to your household')).toBe(true);
    expect(again.routes()).not.toContain('GET /jellypass/app/v1/me');
  });

  it('storage never recovering: the app carries on as before, at B only', async () => {
    lockReads();
    const gateway = await start(households(true));
    await toB();
    await unlock();
    expect(shows('Choose your profile to sign in.')).toBe(true);
    expect(gateway.calls.every((call) => call.url.startsWith(OTHER_ORIGIN))).toBe(true);
    failing = false;
    expect(storedSecret()).toEqual({ address: OTHER_ORIGIN, secret: NEXT_SECRET });
  });

  it('a normal start-up reads each item once, and the rest of the way in reads nothing more', async () => {
    store.__items.clear();
    keepSecret();
    const gateway = await start(households(true));
    await type('Household address', 'media.example.com');
    await press('Continue');
    await settle();
    await press('Ana Lima');
    await settle();
    expect(shows('Synthetic Member · Synthetic Household')).toBe(true);
    const reads = store.getItemAsync.mock.calls.map(([key]) => key as string).filter((key) => key === SESSION || key === DEVICE_SECRET_KEY);
    expect(reads).toEqual([SESSION, DEVICE_SECRET_KEY]);
    expect(gateway.routes()).toEqual(['GET /Users/Public', 'GET /jellypass/household/v1/status', 'POST /Users/AuthenticateByName', 'GET /jellypass/app/v1/me']);
  });

  describe('review round 6', () => {
    it('only the session unreadable: the move ends A\'s device, and A\'s session is ended before B\'s is kept', async () => {
      lockReads([SESSION]);
      const routes = households(false);
      const gateway = await start(routes);
      await toB();
      expect(at(gateway).filter((call) => call.includes(ORIGIN))).toEqual([`POST ${ORIGIN}/jellypass/household/v1/sign-out`]);
      failing = false;
      await press('Ana Lima');
      await settle();
      expect(shows('Synthetic Member · Synthetic Household')).toBe(true);
      expect(at(gateway).filter((call) => call.includes(ORIGIN))).toEqual([`POST ${ORIGIN}/jellypass/household/v1/sign-out`, `POST ${ORIGIN}/Sessions/Logout`]);
      expect(storedSession()).toMatchObject({ address: OTHER_ORIGIN, token: 'synthetic-b-token-0001' });
      expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
    });

    it('only the secret unreadable: the unlock at B ends A\'s device before B\'s secret is stored', async () => {
      store.__items.delete(SESSION);
      lockReads([DEVICE_SECRET_KEY]);
      const gateway = await start(households(true));
      await toB();
      expect(at(gateway).filter((call) => call.includes(ORIGIN))).toEqual([]);
      failing = false;
      await unlock();
      expect(shows('Choose your profile to sign in.')).toBe(true);
      expect(at(gateway).filter((call) => call.includes(ORIGIN))).toEqual([`POST ${ORIGIN}/jellypass/household/v1/sign-out`]);
      expect(gateway.calls.find((call) => call.url === `${ORIGIN}/jellypass/household/v1/sign-out`)!.init.headers[DEVICE]).toBe(SECRET);
      expect(storedSecret()).toEqual({ address: OTHER_ORIGIN, secret: NEXT_SECRET });
    });

    it('item 1: a sign-in at B that waited on A\'s slow logout is not kept once the app has moved back to A and signed in there', async () => {
      store.__items.delete(DEVICE_SECRET_KEY);
      lockReads([SESSION]);
      const logoutGate = gate();
      const base = households(false);
      const gateway = await start({
        ...base,
        'POST /Sessions/Logout': async (call) => {
          if (call.url.startsWith(ORIGIN) && call.init.headers.Authorization?.includes(TOKEN)) await logoutGate.promise;
          return answer(204);
        },
        'GET /Users/Public': () => answer(200, PROFILES),
        'POST /Users/AuthenticateByName': (call) =>
          signedInAnswer('Ben', call.url.startsWith(OTHER_ORIGIN) ? 'synthetic-b-token-0001' : 'synthetic-a-token-0002'),
      });
      await toB();
      failing = false;
      // B's sign-in is answered, then waits on the logout of A's old session found by the read that works again.
      await press('Ana Lima');
      await settle();
      await act(async () => offer!(ORIGIN));
      await press('Continue');
      await settle();
      await press('Ana Lima');
      await settle();
      expect(shows('Synthetic Member · Synthetic Household')).toBe(true);
      expect(storedSession()).toMatchObject({ address: ORIGIN, token: 'synthetic-a-token-0002' });
      await logoutGate.release();
      await settle();
      expect(storedSession()).toMatchObject({ address: ORIGIN, token: 'synthetic-a-token-0002' });
      const bLogout = gateway.calls.filter((call) => call.url === `${OTHER_ORIGIN}/Sessions/Logout`);
      expect(bLogout.map((call) => call.init.headers.Authorization?.includes('synthetic-b-token-0001'))).toEqual([true]);
    });

    it('item 2: an unlock at B superseded by moving back to A never ends A\'s live device', async () => {
      store.__items.delete(SESSION);
      lockReads([DEVICE_SECRET_KEY]);
      const unlockGate = gate();
      const base = households(true);
      const gateway = await start({
        ...base,
        'POST /jellypass/household/v1/devices': async (call) => {
          await unlockGate.promise;
          return base['POST /jellypass/household/v1/devices']!(call);
        },
      });
      await toB();
      await type(HOUSEHOLD_TEXT.field, HOUSEHOLD_PASSWORD);
      await press(HOUSEHOLD_TEXT.submit);
      await act(async () => offer!(ORIGIN));
      await press('Continue');
      await settle();
      failing = false;
      await unlockGate.release();
      await settle();
      const signOuts = gateway.calls.filter((call) => call.route === 'POST /jellypass/household/v1/sign-out');
      expect(signOuts.map((call) => [call.url, call.init.headers[DEVICE]])).toEqual([[`${OTHER_ORIGIN}/jellypass/household/v1/sign-out`, NEXT_SECRET]]);
      expect(storedSecret()).toEqual({ address: ORIGIN, secret: SECRET });
    });

    describe('item 4: only the secret unreadable, recovering after the move and before B\'s list check', () => {
      /** The first two reads of the device secret fail (start-up and the move); the list check's read works. */
      const failTwoSecretReads = () => {
        let reads = 0;
        store.getItemAsync.mockImplementation(async (key: string, options?: unknown) => {
          if (key === DEVICE_SECRET_KEY && ++reads <= 2) throw new Error('keychain locked');
          return storeCalls.get(key, options);
        });
      };
      const signOutsAt = (gateway: { calls: Call[] }) =>
        gateway.calls.filter((call) => call.route === 'POST /jellypass/household/v1/sign-out').map((call) => [call.url, call.init.headers[DEVICE]]);
      const aGated = (routes: Routes, held: Promise<void>): Routes => ({
        ...routes,
        'POST /jellypass/household/v1/sign-out': async (call) => {
          if (call.url.startsWith(ORIGIN)) await held;
          return routes['POST /jellypass/household/v1/sign-out']!(call);
        },
      });
      beforeEach(() => {
        store.__items.delete(SESSION);
        failTwoSecretReads();
      });

      it('a marked B: the unlock ends A\'s device before B\'s secret is stored', async () => {
        const gateway = await start(households(true));
        await toB();
        expect(shows(HOUSEHOLD_TEXT.title)).toBe(true);
        await unlock();
        expect(shows('Choose your profile to sign in.')).toBe(true);
        expect(signOutsAt(gateway)).toEqual([[`${ORIGIN}/jellypass/household/v1/sign-out`, SECRET]]);
        expect(storedSecret()).toEqual({ address: OTHER_ORIGIN, secret: NEXT_SECRET });
      });

      it('an ordinary B: the profile sign-in ends A\'s device before B\'s session is kept', async () => {
        const gateway = await start(households(false));
        await toB();
        await press('Ana Lima');
        await settle();
        expect(shows('Synthetic Member · Synthetic Household')).toBe(true);
        expect(signOutsAt(gateway)).toEqual([[`${ORIGIN}/jellypass/household/v1/sign-out`, SECRET]]);
        expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
        expect(storedSession()).toMatchObject({ address: OTHER_ORIGIN });
      });

      it('a link to another household accepted while the sign-in at B waits on that ending: B\'s sign-in is not kept', async () => {
        const outGate = gate();
        const gateway = await start(aGated(households(false), outGate.promise));
        await toB();
        await press('Ana Lima');
        await settle();
        await act(async () => offer!(ORIGIN));
        await press('Continue');
        await settle();
        await outGate.release();
        await settle();
        expect(storedSession()).toBeUndefined();
        expect(gateway.calls.filter((call) => call.url === `${OTHER_ORIGIN}/Sessions/Logout`)).toHaveLength(1);
        expect(gateway.routes()).not.toContain('GET /jellypass/app/v1/me');
      });

      it('a link accepted and the provider gone while the unlock at B waits on that ending: B\'s secret is never stored', async () => {
        const outGate = gate();
        const gateway = await start(aGated(households(true), outGate.promise));
        await toB();
        await type(HOUSEHOLD_TEXT.field, HOUSEHOLD_PASSWORD);
        await press(HOUSEHOLD_TEXT.submit);
        await settle();
        await act(async () => offer!(ORIGIN));
        await press('Continue');
        await settle();
        await mounted!.unmount();
        await outGate.releaseUnmounted();
        expect(storedSecret()?.secret).not.toBe(NEXT_SECRET);
        expect(signOutsAt(gateway)).toContainEqual([`${OTHER_ORIGIN}/jellypass/household/v1/sign-out`, NEXT_SECRET]);
      });
    });
  });
});
