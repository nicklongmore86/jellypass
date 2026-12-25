// Everything the phone knows about being unlocked for a household, in one object that lives as long as the session
// provider: the device secret (in memory and in its credential item), whether the household's latest profile list
// carried the sign-in marker, the operation that is in flight, the last outcome, and a 429's hold. A screen only renders
// what this says and calls it; every result is applied here, so none depends on a screen still being on show. Nothing
// here is logged, and no answer's text is kept.
//
// - One household operation is in flight at a time: an unlock, a device sign-out, or (on a household whose list
//   carried the marker) a profile sign-in. Each checks and takes the one flag before its first await, so none starts
//   while another runs. The app holds a setup link while the flag is up and shows it once the operation settles (every
//   operation is time-bounded), so the screen never goes away in the middle of one.
// - Starting another operation, leaving the household, choosing another address or the provider going away supersedes
//   the one in flight: an unlock that still succeeds is never stored, its own new secret signs that device out.
// - Profile list checks are latest-wins: one that is no longer the newest writes nothing.
// - A status answer acts only on the exact secret that was sent with its request.
// - Signing the device out counts as done when the household confirmed it or the local delete succeeded; if neither
//   did, the secret stays and the outcome says so.
// - A failed start-up read of the secret is read again before it is first used, and before a device is ended or
//   overwritten; if it still cannot be read the app carries on.

import type { HouseholdAddress } from '../api/address';
import { SignInError, type Profile, type SignInApi, type SignInErrorKind } from '../signin/signin-api';
import { clearDeviceSecretIf, readDeviceSecret, writeDeviceSecret, type StoredDeviceSecret } from './store';

/** What a look at a household found. */
export type HouseholdCheck =
  /** No household sign-in (no marker, or the household says it is off): the profile list as it came. */
  | { kind: 'ordinary'; profiles: Profile[] }
  /** Unlocked: the profile list. */
  | { kind: 'picker'; profiles: Profile[] }
  /** Not unlocked: the household password step (`again`: this phone had a secret the household no longer knows). */
  | { kind: 'password'; again: boolean }
  /** A newer look has begun: this one wrote nothing and says nothing. */
  | { kind: 'stale' };

/** The last outcome of an unlock or a device sign-out, for the screen to show. */
export type HouseholdNotice = SignInErrorKind | 'sign_out_failed';

export interface HouseholdSnapshot {
  /** Changes whenever anything below does, so a screen can draw again (useSyncExternalStore). */
  version: number;
  /** An operation is in flight: setup links wait, and nothing else starts. */
  busy: boolean;
  /** The operation in flight is an unlock. */
  unlocking: boolean;
  notice: HouseholdNotice | undefined;
}

/** How many times a look at the household is repeated when the secret changed while it was under way. */
const MAX_CHECKS = 3;

export interface HouseholdDeviceOptions {
  /** A sign-in API for `address` whose calls take their device secret from `secrets`. */
  createApi: (address: HouseholdAddress, secrets: { device: () => string | undefined; signIn: () => string | undefined }) => SignInApi;
}

export interface HouseholdDevice {
  /** Gives it the sign-in API and clock to use (the provider does this whenever its props change). */
  configure: (options: HouseholdDeviceOptions) => void;
  subscribe: (listener: () => void) => () => void;
  snapshot: () => HouseholdSnapshot;
  /** Reads the credential item at start-up (writes nothing); the read is kept only while `live()` says so. */
  restore: (live: () => boolean) => Promise<void>;
  /** The kept secret and the one origin it is for, if any. */
  stored: () => StoredDeviceSecret | undefined;
  /** Whether a secret is kept or the start-up read of it failed (so there may be one). */
  mayHold: () => boolean;
  /** A sign-in API for `address`: the device secret goes on the calls that need it, the profile sign-in's only after a marker. */
  api: (address: HouseholdAddress) => SignInApi;
  /** Looks at the household: its profile list and, when that carries the marker, whether this phone is unlocked. */
  check: (address: HouseholdAddress, signal?: AbortSignal) => Promise<HouseholdCheck>;
  /**
   * Unlocks with the household password. `failed`: the outcome is in the notice; `busy`: another operation is in flight
   * and nothing was sent; `superseded`: something else became current first and nothing was kept.
   */
  unlock: (address: HouseholdAddress, password: string) => Promise<'unlocked' | 'failed' | 'busy' | 'superseded'>;
  /** Signs this phone out of `address`'s household. `failed`: the secret is still kept and the notice says so. */
  signOut: (address: HouseholdAddress) => Promise<'done' | 'failed' | 'busy'>;
  /**
   * Runs a profile sign-in. On a household whose list carried the marker it is an operation in flight (a SignInError
   * `busy` if another is); otherwise it is just run, as it always was.
   */
  profileSignIn: <T>(address: HouseholdAddress, task: () => Promise<T>) => Promise<T>;
  /**
   * Ends this phone's place in whichever household the kept secret belongs to, then deletes it, whatever came of that;
   * except the household at `keepOrigin`, which it leaves alone.
   */
  leave: (keepOrigin?: string) => Promise<void>;
  /** Makes whatever is in flight no longer current. */
  supersede: () => void;
  /** Holds the buttons that would try `origin` again for `seconds` after a 429 (in memory; it outlasts any screen). */
  hold: (origin: string, seconds: number) => void;
  isHeld: (origin: string) => boolean;
}

function aborted(): Error {
  const error = new Error('The look was cancelled');
  error.name = 'AbortError';
  return error;
}

export function createHouseholdDevice(initial?: HouseholdDeviceOptions): HouseholdDevice {
  let options: HouseholdDeviceOptions = initial ?? {
    createApi: () => {
      throw new Error('The household device has no sign-in API yet');
    },
  };
  let kept: StoredDeviceSecret | undefined;
  let restoreFailed = false;
  /** Bumped by every operation and every supersede: an operation is current while its number is. */
  let current = 0;
  let flying: number | undefined;
  let unlocking = false;
  let notice: HouseholdNotice | undefined;
  let newestCheck = 0;
  let version = 0;
  let view: HouseholdSnapshot = { version, busy: false, unlocking, notice };
  const markers = new Set<string>();
  const holds = new Map<string, ReturnType<typeof setTimeout>>();
  const listeners = new Set<() => void>();

  const publish = () => {
    version += 1;
    view = { version, busy: flying !== undefined, unlocking, notice };
    for (const listener of [...listeners]) listener();
  };
  const secretFor = (origin: string) => (kept?.address.origin === origin ? kept.secret : undefined);

  function apiFor(address: HouseholdAddress, secrets?: { device: () => string | undefined; signIn: () => string | undefined }): SignInApi {
    const { origin } = address;
    return options.createApi(address, secrets ?? { device: () => secretFor(origin), signIn: () => (markers.has(origin) ? secretFor(origin) : undefined) });
  }

  /** Takes the one in-flight flag, or says it is taken. Synchronous: nothing is awaited between the check and the take. */
  function begin(isUnlock: boolean): number | undefined {
    if (flying !== undefined) return undefined;
    current += 1;
    flying = current;
    unlocking = isUnlock;
    notice = undefined;
    publish();
    return current;
  }
  function end(mine: number) {
    if (flying !== mine) return;
    flying = undefined;
    unlocking = false;
    publish();
  }
  /** A 429's hold is the household's, whichever screen is on show. */
  function hold(origin: string, seconds: number) {
    clearTimeout(holds.get(origin));
    holds.set(
      origin,
      setTimeout(() => {
        holds.delete(origin);
        publish();
      }, seconds * 1000),
    );
    publish();
  }
  function holdFor(error: unknown, origin: string) {
    if (error instanceof SignInError && error.kind === 'rate_limited' && error.retryAfterSeconds) hold(origin, error.retryAfterSeconds);
  }
  /** The outcome the screen shows for an unlock or a device sign-out that did not work (while it is the one in flight). */
  function note(next: HouseholdNotice | undefined, mine?: number) {
    if (mine !== undefined && flying !== mine) return;
    if (notice === next) return;
    notice = next;
    publish();
  }
  function supersede() {
    current += 1;
    if (flying !== undefined || notice !== undefined) {
      flying = undefined;
      unlocking = false;
      notice = undefined;
      publish();
    }
  }

  /** A failed start-up read is tried again before the secret is used, ended or overwritten. If it still fails, carry on. */
  async function ensureRestored() {
    if (!restoreFailed) return;
    try {
      const read = await readDeviceSecret();
      restoreFailed = false;
      if (!kept) kept = read;
    } catch {
      // Still unreadable: carry on without it.
    }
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
    async restore(live) {
      let read: StoredDeviceSecret | undefined;
      let failedRead = false;
      try {
        read = await readDeviceSecret();
      } catch {
        failedRead = true;
      }
      if (!live()) return;
      restoreFailed = failedRead;
      kept = read;
      publish();
    },
    stored: () => kept,
    mayHold: () => kept !== undefined || restoreFailed,
    api: (address) => apiFor(address),

    async check(address, signal) {
      const { origin } = address;
      const mine = (newestCheck += 1);
      const stale = () => mine !== newestCheck;
      /** Nothing is begun for a look that was cancelled, and nothing is written for one that is no longer the newest. */
      const guard = () => {
        if (signal?.aborted) throw aborted();
      };
      try {
        guard();
        await ensureRestored();
        for (let attempt = 0; attempt < MAX_CHECKS; attempt += 1) {
          guard();
          if (stale()) return { kind: 'stale' };
          // Every call of this look sends the one secret it began with, and what the status says is about that secret.
          const sent = secretFor(origin);
          const api = apiFor(address, { device: () => sent, signIn: () => undefined });
          const directory = await api.directory(signal);
          if (stale()) return { kind: 'stale' };
          if (directory.householdSignIn) markers.add(origin);
          else markers.delete(origin);
          if (!directory.householdSignIn) {
            if (flying === undefined) note(undefined);
            return { kind: 'ordinary', profiles: directory.profiles };
          }
          guard();
          const status = await api.status(signal);
          if (stale()) return { kind: 'stale' };
          // Unlocked or ended while this was under way: what it found is about a secret no longer kept. Look again.
          if (secretFor(origin) !== sent) continue;
          if (!status.required) {
            // The household turned it off after saying so: one more look at its list decides, with no marker left.
            guard();
            const again = await api.directory(signal);
            if (stale()) return { kind: 'stale' };
            if (again.householdSignIn) throw new SignInError('unavailable');
            markers.delete(origin);
            if (flying === undefined) note(undefined);
            return { kind: 'ordinary', profiles: again.profiles };
          }
          if (status.unlocked) return { kind: 'picker', profiles: directory.profiles };
          // Not unlocked while the household requires it: the secret that was sent (if any) is no good.
          if (sent !== undefined && kept) await forget(kept);
          return { kind: 'password', again: sent !== undefined };
        }
        throw new SignInError('unavailable');
      } catch (error) {
        if ((error as { name?: unknown }).name === 'AbortError') throw error;
        // An older look's failure is nobody's.
        if (stale()) return { kind: 'stale' };
        holdFor(error, origin);
        throw error;
      }
    },

    async unlock(address, password) {
      const mine = begin(true);
      if (mine === undefined) return 'busy';
      const api = apiFor(address);
      try {
        await ensureRestored();
        if (current !== mine) return 'superseded';
        // A phone still unlocked for another household (found by the second read) leaves that one before it is overwritten.
        const other = kept && kept.address.origin !== address.origin ? kept : undefined;
        if (other) {
          await apiFor(other.address).signOutDevice(other.secret);
          await forget(other);
          if (current !== mine) return 'superseded';
        }
        let secret: string;
        try {
          secret = await api.unlock(password);
        } catch (error) {
          holdFor(error, address.origin);
          note(error instanceof SignInError ? error.kind : 'unavailable', mine);
          return 'failed';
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
          note('storage', mine);
          return 'failed';
        }
        if (current !== mine) {
          await clearDeviceSecretIf(made);
          await api.signOutDevice(secret);
          return 'superseded';
        }
        kept = made;
        return 'unlocked';
      } finally {
        end(mine);
      }
    },

    async signOut(address) {
      const mine = begin(false);
      if (mine === undefined) return 'busy';
      try {
        await ensureRestored();
        const target = kept?.address.origin === address.origin ? kept : undefined;
        if (!target) return 'done';
        const confirmed = await apiFor(address).signOutDevice(target.secret);
        const deleted = await clearDeviceSecretIf(target);
        const done = confirmed || deleted;
        if (done && kept === target) kept = undefined;
        if (!done) note('sign_out_failed', mine);
        return done ? 'done' : 'failed';
      } finally {
        end(mine);
      }
    },

    async profileSignIn(address, task) {
      const { origin } = address;
      if (!markers.has(origin)) return task();
      const mine = begin(false);
      if (mine === undefined) throw new SignInError('busy');
      try {
        return await task();
      } catch (error) {
        holdFor(error, origin);
        throw error;
      } finally {
        end(mine);
      }
    },

    async leave(keepOrigin) {
      supersede();
      await ensureRestored();
      const target = kept;
      if (!target || target.address.origin === keepOrigin) return;
      try {
        await apiFor(target.address).signOutDevice(target.secret);
      } finally {
        await forget(target);
      }
    },

    supersede,

    hold,
    isHeld: (origin) => holds.has(origin),
  };
}
