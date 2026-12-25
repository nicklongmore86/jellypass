// The sign-in controller: everything the sign-in screens show for the household address being signed in to, in one
// object that the session provider owns for as long as it lives. A SignInScreen is only a view of it: it keeps what is
// typed in its fields, and every result lands here, so any screen on show, however new, shows the true state. Nothing
// here is logged, and no answer's text is kept.
//
// - The step (loading, failed, picker, a profile's password, name, household password), the profiles, the household's
//   marker, the operation in flight, the last notice, a 429's hold (per origin) and the device secret all live here.
// - A screen mounting calls `enter`: the profile list is loaded as on main, unless an operation of a household that
//   asks for its password is in flight or a 429's hold is running; then the screen just shows the current state.
// - One operation at a time: an unlock, a device sign-out or a profile sign-in. Each checks and takes `op`
//   synchronously, and gives it back in `finally`. A profile sign-in on a household without the marker is as on main:
//   a screen mounting meanwhile loads the list afresh, and that sign-in's failure then shows nowhere (its success is
//   still kept, through the provider's epoch, exactly as on main).
// - An operation's result shows only while it is still `op`. `stop` (moving household) and `dispose` (the provider
//   going) clear `op` and cancel the list check: an unlock that still succeeds is never stored, its own new secret
//   signs that device out. A profile sign-in's token is kept by the provider only if it has not moved (or gone) since.
// - List checks are latest-wins: a cancelled or superseded one writes nothing.
// - A status answer acts only on the exact secret sent with it. Device sign-out is done when the household confirmed it
//   or the local delete worked; otherwise the secret stays and the notice says so.

import type { HouseholdAddress } from '../api/address';
import { SignInError, type Profile, type SignInApi, type SignInErrorKind, type SignInResult } from '../signin/signin-api';
import { clearDeviceSecretIf, clearSessionIf, readDeviceSecret, readSession, writeDeviceSecret, type StoredDeviceSecret } from './store';

export type SignInStep =
  | { kind: 'loading' }
  | { kind: 'failed'; problem: SignInErrorKind }
  | { kind: 'picker' }
  /** The household asks for its password and this phone is not unlocked (`again`: it had a secret the household no longer knows). */
  | { kind: 'household'; again: boolean }
  | { kind: 'password'; profile: Profile }
  | { kind: 'name' };

/** What the screen says under its fields: a failure, a device sign-out that did not work, or a name left empty. */
export type SignInNotice = SignInErrorKind | 'sign_out_failed' | 'name_missing';

export interface SignInView {
  /** The address this state is for (undefined until a screen enters one). */
  address: HouseholdAddress | undefined;
  step: SignInStep;
  profiles: Profile[];
  /** The current profile list carried the household sign-in marker. */
  marked: boolean;
  operation: 'unlock' | 'signOut' | 'signIn' | undefined;
  notice: SignInNotice | undefined;
  /** A 429's Retry-After for this address is still running: the buttons that would try again wait. */
  held: boolean;
}

export interface SignInControllerOptions {
  /** A sign-in API for `address` whose calls take their device secret from `secrets`. */
  createApi: (address: HouseholdAddress, secrets: { device: () => string | undefined; signIn: () => string | undefined }) => SignInApi;
  /** The provider's epoch, read as a profile sign-in goes out. */
  epoch: () => number;
  /** Hands a profile sign-in to the provider, which keeps it only if it is still at `epoch` (SessionProvider.completeSignIn). */
  complete: (address: HouseholdAddress, result: SignInResult, epoch: number) => Promise<void>;
}

export interface SignInController {
  /** Gives it the provider's latest sign-in API, epoch and completion (the provider does this after every render). */
  configure: (options: SignInControllerOptions) => void;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => SignInView;
  /**
   * Reads the secret's credential item at start-up (writes nothing); the read is kept only while `live()` says so.
   * `sessionUnknown`: the provider's start-up read of the profile session failed (unknown, not none).
   */
  restore: (live: () => boolean, sessionUnknown: boolean) => Promise<void>;
  /** A sign-in screen for `address` mounted. */
  enter: (address: HouseholdAddress) => Promise<void>;
  /** Try again, after the profile list failed. */
  retry: () => Promise<void>;
  /** A profile tapped on the picker: one tap signs a passwordless member in, the others get their password step. */
  choose: (profile: Profile) => Promise<void>;
  /**
   * The submissions return false when refused (wrong step, in flight, on hold, or a form drawn for another profile or
   * address): nothing was sent, so the screen keeps what was typed. A password goes only with the profile and address
   * its form was drawn for.
   */
  submitPassword: (address: HouseholdAddress, profile: Profile, password: string) => Promise<void> | false;
  submitName: (name: string, password: string) => Promise<void> | false;
  showName: () => void;
  showPicker: () => void;
  unlock: (password: string) => Promise<void> | false;
  signOutDevice: () => Promise<void>;
  /** Whether an operation is in flight (the screen's other actions, Change household included, wait). */
  busy: () => boolean;
  /**
   * Whether moving to (or storing something for) `destination` (an origin; undefined for none) may have something of
   * another household to end first: a start-up read that failed, or a kept secret of another origin.
   */
  mustEnd: (destination: string | undefined) => boolean;
  /** Moving household, first step: stops accepting results of this household's work, and forgets what was shown. */
  stop: () => void;
  /**
   * Moving household (after the profile sign-out), and again just before anything is stored for the new household:
   * reads again whichever start-up read failed; a profile session found that way (never the one in use) is signed out
   * and deleted, and the kept secret, if it belongs to an origin other than `destination`, ends that device there
   * (bounded, best effort) and is deleted. Once both items have been read it reads nothing; if they still cannot be
   * read it carries on.
   */
  endOthers: (destination: string | undefined) => Promise<void>;
  /** The provider is going: everything outstanding is invalidated and every timer cleared. */
  dispose: () => void;
}

interface Operation {
  kind: 'unlock' | 'signOut' | 'signIn';
  /** Taken by a household that asks for its password: a screen mounting meanwhile shows it rather than starting afresh. */
  exclusive: boolean;
}

interface Shown {
  address: HouseholdAddress | undefined;
  step: SignInStep;
  profiles: Profile[];
  marked: boolean;
  notice: SignInNotice | undefined;
}

const FRESH: Shown = { address: undefined, step: { kind: 'loading' }, profiles: [], marked: false, notice: undefined };

function kindOf(error: unknown): SignInErrorKind {
  return error instanceof SignInError ? error.kind : 'unavailable';
}

export function createSignInController(): SignInController {
  let options: SignInControllerOptions | undefined;
  const configured = () => {
    if (!options) throw new Error('The sign-in controller is not configured yet');
    return options;
  };
  let shown: Shown = FRESH;
  let op: Operation | undefined;
  /** The newest list check; a check writes only while it is this one and not aborted. */
  let check: AbortController | undefined;
  let kept: StoredDeviceSecret | undefined;
  /** The start-up read of the secret failed, and no read has worked since. */
  let unread = false;
  /** The provider's start-up read of the profile session failed, and no read has worked since. */
  let sessionUnknown = false;
  let reading: Promise<void> | undefined;
  const holds = new Map<string, ReturnType<typeof setTimeout>>();
  /** The provider has gone: no hold (and so no timer) is started any more. */
  let disposed = false;
  const listeners = new Set<() => void>();
  let view: SignInView = { ...shown, operation: undefined, held: false };

  function publish() {
    const origin = shown.address?.origin;
    view = { ...shown, operation: op?.kind, held: origin !== undefined && holds.has(origin) };
    for (const listener of [...listeners]) listener();
  }
  function show(changes: Partial<Shown>) {
    shown = { ...shown, ...changes };
    publish();
  }
  const isHeld = () => shown.address !== undefined && holds.has(shown.address.origin);
  const secretFor = (origin: string) => (kept?.address.origin === origin ? kept.secret : undefined);
  const apiFor = (address: HouseholdAddress, signIn?: string) =>
    configured().createApi(address, { device: () => secretFor(address.origin), signIn: () => signIn });

  /** Holds `origin`'s buttons for a 429's Retry-After (in memory; it outlasts any screen). */
  function hold(error: unknown, origin: string) {
    const seconds = error instanceof SignInError && error.kind === 'rate_limited' ? error.retryAfterSeconds : undefined;
    if (!seconds || disposed) return;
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

  /** Takes the one operation slot. Synchronous: nothing is awaited between a caller's check and this. */
  function begin(kind: Operation['kind'], exclusive: boolean): Operation {
    op = { kind, exclusive };
    shown = { ...shown, notice: undefined };
    publish();
    return op;
  }
  /** Gives the slot back; says whether the operation was still the current one (its result shows). */
  function end(mine: Operation): boolean {
    if (op !== mine) return false;
    op = undefined;
    publish();
    return true;
  }

  /** A start-up read that failed is tried again (once at a time). If it still fails, carry on without it. */
  function ensureRead(): Promise<void> {
    if (!unread) return Promise.resolve();
    reading ??= readDeviceSecret()
      .then(
        (read) => {
          unread = false;
          kept ??= read;
        },
        () => undefined,
      )
      .finally(() => {
        reading = undefined;
      });
    return reading;
  }

  /** Loads the profile list and, when it carries the marker, whether this phone is unlocked. */
  async function load(): Promise<void> {
    const address = shown.address;
    if (!address) return;
    const { origin } = address;
    check?.abort();
    const mine = new AbortController();
    check = mine;
    const live = () => check === mine && !mine.signal.aborted;
    const settle = (changes: Partial<Shown>) => {
      check = undefined;
      show(changes);
    };
    const list = (profiles: Profile[], marked: boolean) =>
      settle({ profiles, marked, step: profiles.length ? { kind: 'picker' } : { kind: 'name' }, ...(marked ? {} : { notice: undefined }) });
    show({ step: { kind: 'loading' } });
    try {
      await ensureRead();
      if (!live()) return;
      // Every call of this check sends the one secret it began with, and what the status says is about that secret.
      const sent = secretFor(origin);
      const api = configured().createApi(address, { device: () => sent, signIn: () => undefined });
      const directory = await api.directory(mine.signal);
      if (!live()) return;
      if (!directory.householdSignIn) return list(directory.profiles, false);
      const status = await api.status(mine.signal);
      if (!live()) return;
      if (!status.required) {
        // The household turned it off after its list said otherwise: one more look at the list decides, with no loop.
        const again = await api.directory(mine.signal);
        if (!live()) return;
        if (again.householdSignIn) throw new SignInError('unavailable');
        return list(again.profiles, false);
      }
      if (status.unlocked) return list(directory.profiles, true);
      // Not unlocked while the household requires it: the secret that was sent (if any) is no good.
      if (sent !== undefined && kept?.secret === sent) {
        const dead = kept;
        await clearDeviceSecretIf(dead);
        if (kept === dead) kept = undefined;
        if (!live()) return;
      }
      settle({ profiles: [], marked: true, step: { kind: 'household', again: sent !== undefined } });
    } catch (error) {
      if (!live()) return;
      hold(error, origin);
      settle({ profiles: [], marked: false, step: { kind: 'failed', problem: kindOf(error) }, notice: undefined });
    }
  }

  /** A profile sign-in; `from` is the passwordless profile tapped on the picker. */
  async function signIn(address: HouseholdAddress, username: string, password: string, from?: Profile): Promise<void> {
    const exclusive = shown.marked;
    // The secret goes with a profile sign-in only when the current profile list carried the marker.
    const secret = exclusive ? secretFor(address.origin) : undefined;
    const sentAt = configured().epoch();
    const mine = begin('signIn', exclusive);
    let reload = false;
    try {
      const result = await apiFor(address, secret).signIn(username, password);
      await configured().complete(address, result, sentAt);
    } catch (error) {
      // The hold is the origin's that answered, whichever screen is on show; the rest only for the current attempt.
      hold(error, address.origin);
      if (op !== mine) return;
      const failure = kindOf(error);
      // The household no longer has this phone unlocked: the list decides which step this is.
      if (failure === 'locked') reload = true;
      // A member who was passwordless and no longer is gets the password step rather than a dead end.
      else if (from && failure === 'invalid') show({ step: { kind: 'password', profile: from }, notice: failure });
      else show({ notice: failure });
    } finally {
      if (!end(mine)) reload = false;
    }
    if (reload) await load();
  }

  const mustEnd = (destination: string | undefined) => unread || sessionUnknown || (kept !== undefined && kept.address.origin !== destination);

  async function endOthers(destination: string | undefined): Promise<void> {
    let found: Awaited<ReturnType<typeof readSession>>;
    if (sessionUnknown) {
      try {
        found = await readSession();
        sessionUnknown = false;
      } catch {
        // Still unreadable: carry on without it.
      }
    }
    await ensureRead();
    const device = kept && kept.address.origin !== destination ? kept : undefined;
    // The normal ending: profile sign-out, device sign-out (both bounded, best effort), then exactly those items deleted.
    try {
      if (found) await configured().createApi(found.address, { device: () => undefined, signIn: () => undefined }).signOut(found.token);
      if (device) await apiFor(device.address).signOutDevice(device.secret);
    } catch {
      // Best effort: the items are deleted whatever came of it.
    }
    if (found) await clearSessionIf(found);
    if (device) {
      await clearDeviceSecretIf(device);
      if (kept === device) kept = undefined;
    }
  }

  /** The unlock itself; resolves whether the list should be loaded again (unlocked, or a 409 "not set up"). */
  async function unlockAs(address: HouseholdAddress, password: string, mine: Operation): Promise<boolean> {
    const api = apiFor(address);
    let secret: string;
    try {
      secret = await api.unlock(password);
    } catch (error) {
      if (op !== mine) return false;
      hold(error, address.origin);
      show({ notice: kindOf(error) });
      // A 409 "not set up": the list decides once more (ordinary sign-in if the marker is gone).
      return kindOf(error) === 'not_set_up';
    }
    const made: StoredDeviceSecret = { address, secret };
    // Moved on (or gone) while this was out: not kept, and the household signs that device out.
    if (op !== mine) {
      await api.signOutDevice(secret);
      return false;
    }
    // Another household's place on this phone (or one a failed start-up read may hide) is ended before this is stored.
    if (mustEnd(address.origin)) {
      await endOthers(address.origin);
      if (op !== mine) {
        await api.signOutDevice(secret);
        return false;
      }
    }
    try {
      await writeDeviceSecret(made);
    } catch {
      // Not kept, so not used: the household signs that device out too.
      await api.signOutDevice(secret);
      await clearDeviceSecretIf(made);
      if (op === mine) show({ notice: 'storage' });
      return false;
    }
    if (op !== mine) {
      await clearDeviceSecretIf(made);
      await api.signOutDevice(secret);
      return false;
    }
    kept = made;
    return true;
  }

  /** An accepted unlock: takes the slot, unlocks, and loads the list again when that is what comes next. */
  async function unlockNow(address: HouseholdAddress, password: string): Promise<void> {
    const mine = begin('unlock', true);
    let reload = false;
    try {
      reload = await unlockAs(address, password, mine);
    } catch {
      if (op === mine) show({ notice: 'unavailable' });
    } finally {
      if (!end(mine)) reload = false;
    }
    if (reload) await load();
  }

  const can = (step: SignInStep['kind']) => shown.address !== undefined && shown.step.kind === step && !op;

  /** Clears what was shown and cancels the check: nothing of the work under way shows or is kept from now on. */
  function stop() {
    check?.abort();
    check = undefined;
    op = undefined;
    shown = FRESH;
    publish();
  }

  return {
    configure(next) {
      options = next;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    getSnapshot: () => view,

    async restore(live, sessionFailed) {
      let read: StoredDeviceSecret | undefined;
      let failed = false;
      try {
        read = await readDeviceSecret();
      } catch {
        failed = true;
      }
      if (!live()) return;
      unread = failed;
      sessionUnknown = sessionFailed;
      kept = read;
    },

    enter(address) {
      if (shown.address?.origin !== address.origin) {
        stop();
        shown = { ...FRESH, address };
        // An origin on hold is not asked: its held failure shows, and Try again waits for the hold to end.
        if (isHeld()) {
          show({ step: { kind: 'failed', problem: 'rate_limited' } });
          return Promise.resolve();
        }
        return load();
      }
      // An operation of a household that asks for its password, or a hold: this screen shows it, and asks nothing.
      if (op?.exclusive || isHeld()) return Promise.resolve();
      // As on main, a new screen starts afresh; a sign-in still out on a household without the marker shows nowhere.
      op = undefined;
      return load();
    },

    retry: () => (can('failed') && !isHeld() ? load() : Promise.resolve()),

    async choose(profile) {
      if (!can('picker') || isHeld()) return;
      if (profile.hasPassword) return show({ step: { kind: 'password', profile }, notice: undefined });
      await signIn(shown.address!, profile.name, '', profile);
    },

    submitPassword(address, profile, password) {
      const { step } = shown;
      if (step.kind !== 'password' || step.profile.id !== profile.id || shown.address?.origin !== address.origin || !can('password') || isHeld()) return false;
      if (!password) {
        show({ notice: 'invalid' });
        return Promise.resolve();
      }
      return signIn(address, step.profile.name, password);
    },

    submitName(name, password) {
      if (!can('name') || isHeld()) return false;
      const username = name.trim();
      if (!username) {
        show({ notice: 'name_missing' });
        return Promise.resolve();
      }
      return signIn(shown.address!, username, password);
    },

    showName() {
      if (can('picker')) show({ step: { kind: 'name' }, notice: undefined });
    },

    showPicker() {
      if ((can('password') || can('name')) && shown.profiles.length) show({ step: { kind: 'picker' }, notice: undefined });
    },

    unlock(password) {
      const address = shown.address;
      if (!can('household') || isHeld() || !address) return false;
      if (!password) {
        show({ notice: 'household_password' });
        return Promise.resolve();
      }
      return unlockNow(address, password);
    },

    async signOutDevice() {
      const address = shown.address;
      if (!address || !shown.marked || !(can('picker') || can('name'))) return;
      const mine = begin('signOut', true);
      let done = false;
      try {
        const target = kept?.address.origin === address.origin ? kept : undefined;
        if (target) {
          const confirmed = await apiFor(address).signOutDevice(target.secret);
          const deleted = await clearDeviceSecretIf(target);
          done = confirmed || deleted;
          if (done && kept === target) kept = undefined;
        } else done = true;
      } catch {
        // Not done: the secret stays, and the notice says so.
      } finally {
        if (!end(mine)) done = false;
        else if (!done) show({ notice: 'sign_out_failed' });
      }
      if (done) await load();
    },

    busy: () => op !== undefined,
    mustEnd,
    stop,

    endOthers,

    dispose() {
      disposed = true;
      for (const timer of holds.values()) clearTimeout(timer);
      holds.clear();
      stop();
    },
  };
}
