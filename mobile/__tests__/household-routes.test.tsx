// Household sign-in through the real router (src/app): a setup link opens the connect route, which offers its address
// and replaces itself with the index route, so a new Root and a new sign-in screen mount in the middle of whatever was
// going on. The screen on show must still show the true state when the operation settles (review 3 finding 1). The
// gateway is the fake household of support/household.ts; queries never print the component tree.
import { act } from '@testing-library/react-native';
import { router } from 'expo-router';
import { renderRouter } from 'expo-router/testing-library';

import type { FetchLike } from '../src/api/client';
import { DEVICE_SECRET_KEY } from '../src/session/store';
import { HOUSEHOLD_TEXT } from '../src/signin/wording';
import { IDENTITY, ORIGIN, PROFILES, answer, fakeGateway, isDisabled, press, settle, shows, store, type, type Call } from './support/household';

jest.setTimeout(30_000);

let mockFetch: FetchLike;
jest.mock('../src/api/transport', () => ({
  ...jest.requireActual('../src/api/transport'),
  householdFetch: (url: string, init: never) => mockFetch(url, init),
}));
jest.mock('../src/session/identity', () => ({ clientIdentity: async () => jest.requireActual('./support/household').IDENTITY }));
jest.mock('expo-constants', () => ({ __esModule: true, default: { expoConfig: jest.requireActual('../app.config').default } }));
jest.mock('react-native-safe-area-context', () => jest.requireActual('react-native-safe-area-context/jest/mock').default);

const SECRET = `jpd_${'A'.repeat(43)}`;
const DEVICE = 'X-JellyPass-Device';
const MARK = { 'X-JellyPass-Household-Sign-In': 'required' };
const HOUSEHOLD_PASSWORD = 'synthetic-household-password-do-not-log';

/** A response held until `release()`. */
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release: () => act(async () => release()) };
}

/** The merged server's behaviour for a household that requires sign-in; `known` are the secrets it knows. */
function household(known: Set<string>, held: { unlock?: Promise<void>; signOut?: Promise<void> }) {
  const secretOf = (call: Call) => call.init.headers[DEVICE] ?? '';
  return fakeGateway({
    'GET /Users/Public': (call) => answer(200, known.has(secretOf(call)) ? PROFILES : [], MARK),
    'GET /jellypass/household/v1/status': (call) => answer(200, { required: true, available: true, unlocked: known.has(secretOf(call)), device: null }),
    'POST /jellypass/household/v1/devices': async (call) => {
      await held.unlock;
      if ((JSON.parse(call.init.body!) as { password: string }).password !== HOUSEHOLD_PASSWORD) return answer(401, { error: 'invalid_household_password' });
      known.add(SECRET);
      return answer(201, { status: 'unlocked', deviceSecret: SECRET, device: { label: IDENTITY.device } });
    },
    'POST /jellypass/household/v1/sign-out': async (call) => {
      await held.signOut;
      known.delete(secretOf(call));
      return answer(200, { status: 'signed_out' });
    },
  });
}

async function toHousehold(gateway: ReturnType<typeof fakeGateway>) {
  mockFetch = gateway.fetch;
  await renderRouter({ appDir: 'src/app', overrides: {} }, { initialUrl: '/' });
  await settle();
  await type('Household address', 'media.example.com');
  await press('Continue');
  await settle();
}

/** Opens the household's own setup link through the connect route, which replaces itself with a new index screen. */
async function openSetupLink() {
  await act(async () => router.push(`/connect?address=${encodeURIComponent(ORIGIN)}`));
  await settle();
}

const lists = (gateway: ReturnType<typeof fakeGateway>) => gateway.routes().filter((route) => route === 'GET /Users/Public').length;

beforeEach(() => {
  store.__items.clear();
});

describe('a setup link opened in the middle of an operation (the real connect and index routes)', () => {
  it('during an unlock: the new screen shows the unlock in flight, then the picker once the secret is kept', async () => {
    const unlockGate = gate();
    const gateway = household(new Set(), { unlock: unlockGate.promise });
    await toHousehold(gateway);
    await type(HOUSEHOLD_TEXT.field, HOUSEHOLD_PASSWORD);
    await press(HOUSEHOLD_TEXT.submit);
    const before = lists(gateway);
    await openSetupLink();
    // The new screen shows the unlock in flight.
    expect(isDisabled(HOUSEHOLD_TEXT.submitting)).toBe(true);
    await unlockGate.release();
    await settle();
    expect(JSON.parse(store.__items.get(DEVICE_SECRET_KEY)!.value)).toEqual({ address: ORIGIN, secret: SECRET });
    expect(shows('Choose your profile to sign in.')).toBe(true);
    expect(shows(HOUSEHOLD_TEXT.title)).toBe(false);
    // The new screen asked nothing while the unlock was out: one more list, the one the unlock's success loads.
    expect(lists(gateway)).toBe(before + 1);
  });

  it('during a device sign-out: the new screen shows it in flight, then the household password step', async () => {
    const outGate = gate();
    store.__items.set(DEVICE_SECRET_KEY, { value: JSON.stringify({ address: ORIGIN, secret: SECRET }), options: undefined });
    const gateway = household(new Set([SECRET]), { signOut: outGate.promise });
    await toHousehold(gateway);
    expect(shows('Choose your profile to sign in.')).toBe(true);
    await press(HOUSEHOLD_TEXT.signOutDevice);
    const before = lists(gateway);
    await openSetupLink();
    expect(isDisabled(HOUSEHOLD_TEXT.signOutDevice)).toBe(true);
    await outGate.release();
    await settle();
    expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
    expect(shows(HOUSEHOLD_TEXT.title)).toBe(true);
    expect(shows('Choose your profile to sign in.')).toBe(false);
    expect(lists(gateway)).toBe(before + 1);
  });
});
