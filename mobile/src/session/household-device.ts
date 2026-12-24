// Everything the phone knows about being unlocked for a household, in one object that lives as long as the session
// provider: the device secret (in memory and in its credential item), whether the household's latest profile list
// carried the sign-in marker, the unlock and device sign-out that may be under way, and a 429's hold. A screen only
// renders what this says and calls it, so a screen unmounting (a setup link opened and cancelled) neither loses nor
// repeats any of it. Nothing here is logged, and no answer's text is kept.
//
// - One household operation (an unlock or a device sign-out) is current. Starting another, leaving the household,
//   choosing another address or the provider unmounting supersedes it: an unlock that still succeeds afterwards is never
//   stored, its own new secret is used to sign that device out.
// - A status answer acts only on the exact secret that was sent with its request.
// - Signing the device out counts as done when the household confirmed it or the local delete succeeded; if neither did,
//   the secret stays and the caller says so.

import type { HouseholdAddress } from '../api/address';
import { SignInError, type Profile, type SignInApi } from '../signin/signin-api';
import { clearDeviceSecretIf, readDeviceSecret, writeDeviceSecret, type StoredDeviceSecret } from './store';

/** What a look at a household found. */
export type HouseholdCheck =
  /** No household sign-in (no marker, or the household says it is off): the profile list as it came. */
  | { kind: 'ordinary'; profiles: Profile[] }
  /** Unlocked: the profile list. */
  | { kind: 'picker'; profiles: Profile[] }
  /** Not unlocked: the household password step (`again`: this phone had a secret the household no longer knows). */
  | { kind: 'password'; again: boolean };

export interface HouseholdSnapshot {
  /** Changes whenever anything below does, so a screen can draw again (useSyncExternalStore). */
  version: number;
  unlocking: boolean;
  signingOut: boolean;
}

/** How many times a look at the household is repeated when the secret changed while it was under way. */
const MAX_CHECKS = 3;

export interface HouseholdDeviceOptions {
  /** A sign-in API for `address` whose calls take their device secret from `secrets`. */
  createApi: (address: HouseholdAddress, secrets: { device: () => string | undefined; signIn: () => string | undefined }) => SignInApi;
  /** The clock `hold` is on. */
  now: () => number;
}

export interface HouseholdDevice {
  /** Gives it the sign-in API and clock to use (the provider does this whenever its props change). */
  configure: (options: HouseholdDeviceOptions) => void;
  subscribe: (listener: () => void) => () => void;
  snapshot: () => HouseholdSnapshot;
  /** Reads the credential item at start-up (writes nothing). */
  restore: () => Promise<void>;
  /** The kept secret and the one origin it is for, if any. */
  stored: () => StoredDeviceSecret | undefined;
  /** A sign-in API for `address`: the device secret goes on the calls that need it, the profile sign-in's only after a marker. */
  api: (address: HouseholdAddress) => SignInApi;
  /** Looks at the household: its profile list and, when that carries the marker, whether this phone is unlocked. */
  check: (address: HouseholdAddress, signal?: AbortSignal) => Promise<HouseholdCheck>;
  /** Unlocks with the household password. Resolves `superseded` when something else became current first (nothing kept). */
  unlock: (address: HouseholdAddress, password: string) => Promise<'unlocked' | 'superseded'>;
  /** Signs this phone out of `address`'s household. Resolves whether it is done; if not, the secret is still kept. */
  signOut: (address: HouseholdAddress) => Promise<boolean>;
  /** Ends this phone's place in whichever household the kept secret belongs to, then deletes it, whatever came of that. */
  leave: () => Promise<void>;
  /** Makes whatever is under way no longer current. */
  supersede: () => void;
  /** A 429's hold on `origin`, in memory: not before this time (ms on the clock). */
  hold: (origin: string, seconds: number) => void;
  heldUntil: (origin: string) => number | undefined;
}

export function createHouseholdDevice(initial?: HouseholdDeviceOptions): HouseholdDevice {
  let options: HouseholdDeviceOptions = initial ?? {
    createApi: () => {
      throw new Error('The household device has no sign-in API yet');
    },
    now: Date.now,
  };
  let kept: StoredDeviceSecret | undefined;
  let current = 0;
  let unlocking = false;
  let signingOut = false;
  let version = 0;
  let view: HouseholdSnapshot = { version, unlocking, signingOut };
  const markers = new Set<string>();
  const holds = new Map<string, number>();
  const listeners = new Set<() => void>();

  const publish = () => {
    version += 1;
    view = { version, unlocking, signingOut };
    for (const listener of [...listeners]) listener();
  };
  const secretFor = (origin: string) => (kept?.address.origin === origin ? kept.secret : undefined);

  function apiFor(address: HouseholdAddress, secrets?: { device: () => string | undefined; signIn: () => string | undefined }): SignInApi {
    const { origin } = address;
    return options.createApi(address, secrets ?? { device: () => secretFor(origin), signIn: () => (markers.has(origin) ? secretFor(origin) : undefined) });
  }

  /** Deletes `target` from the store (if it is still what is kept there) and from memory. Resolves whether it is gone. */
  async function forget(target: StoredDeviceSecret): Promise<boolean> {
    const gone = await clearDeviceSecretIf(target);
    if (kept?.secret === target.secret && kept.address.origin === target.address.origin) kept = undefined;
    publish();
    return gone;
  }

  return {
    configure(next) {
      options = next;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    snapshot: () => view,
    async restore() {
      let read: StoredDeviceSecret | undefined;
      try {
        read = await readDeviceSecret();
      } catch {
        read = undefined;
      }
      kept = read;
      publish();
    },
    stored: () => kept,
    api: (address) => apiFor(address),

    async check(address, signal) {
      const { origin } = address;
      for (let attempt = 0; attempt < MAX_CHECKS; attempt += 1) {
        // Every call of this look sends the one secret it began with, and what the status says is about that secret.
        const sent = secretFor(origin);
        const api = apiFor(address, { device: () => sent, signIn: () => undefined });
        const directory = await api.directory(signal);
        if (directory.householdSignIn) markers.add(origin);
        else markers.delete(origin);
        if (!directory.householdSignIn) return { kind: 'ordinary', profiles: directory.profiles };
        const status = await api.status(signal);
        // Unlocked or ended while this was under way: what it found is about a secret no longer kept. Look again.
        if (secretFor(origin) !== sent) continue;
        if (!status.required) {
          // The household turned it off after saying so: one more look at its list decides, with no marker left.
          const again = await api.directory(signal);
          if (again.householdSignIn) throw new SignInError('unavailable');
          markers.delete(origin);
          return { kind: 'ordinary', profiles: again.profiles };
        }
        if (status.unlocked) return { kind: 'picker', profiles: directory.profiles };
        // Not unlocked while the household requires it: the secret that was sent (if any) is no good.
        if (sent !== undefined && kept) await forget(kept);
        return { kind: 'password', again: sent !== undefined };
      }
      throw new SignInError('unavailable');
    },

    async unlock(address, password) {
      const mine = ++current;
      unlocking = true;
      signingOut = false;
      publish();
      const api = apiFor(address);
      const finish = () => {
        if (current === mine) {
          unlocking = false;
          publish();
        }
      };
      let secret: string;
      try {
        secret = await api.unlock(password);
      } catch (error) {
        finish();
        throw error;
      }
      const made: StoredDeviceSecret = { address, secret };
      // Something else became current while this was out: it is not kept, and the household signs that device out.
      if (current !== mine) {
        await api.signOutDevice(secret);
        return 'superseded';
      }
      try {
        await writeDeviceSecret(made);
      } catch {
        // Not kept, so not used: the household signs that device out too.
        await api.signOutDevice(secret);
        await clearDeviceSecretIf(made);
        finish();
        throw new SignInError('storage');
      }
      if (current !== mine) {
        await clearDeviceSecretIf(made);
        await api.signOutDevice(secret);
        return 'superseded';
      }
      kept = made;
      unlocking = false;
      publish();
      return 'unlocked';
    },

    async signOut(address) {
      const target = kept?.address.origin === address.origin ? kept : undefined;
      if (!target) return true;
      const mine = ++current;
      signingOut = true;
      unlocking = false;
      publish();
      const confirmed = await apiFor(address).signOutDevice(target.secret);
      const deleted = await clearDeviceSecretIf(target);
      const done = confirmed || deleted;
      if (done && kept === target) kept = undefined;
      if (current === mine) signingOut = false;
      publish();
      return done;
    },

    async leave() {
      current += 1;
      unlocking = false;
      const target = kept;
      if (!target) {
        publish();
        return;
      }
      signingOut = true;
      publish();
      try {
        await apiFor(target.address).signOutDevice(target.secret);
      } finally {
        signingOut = false;
        await forget(target);
      }
    },

    supersede() {
      current += 1;
      if (unlocking || signingOut) {
        unlocking = false;
        signingOut = false;
        publish();
      }
    },

    hold(origin, seconds) {
      holds.set(origin, options.now() + seconds * 1000);
    },
    heldUntil: (origin) => holds.get(origin),
  };
}
