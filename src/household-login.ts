/**
 * Household sign-in (docs/household-access.md, "Household sign-in"): one household password, set by the server's
 * administrator, unlocks a device; the device is then remembered as a device session bound to that household and the
 * household address it unlocked on, and its members pick their profiles as before. While a household requires household
 * sign-in, its addresses list, sign in and accept the Jellyfin tokens of no one without a live device session (the
 * household gateway enforces it; see HouseholdGateway), and every token a sign-in there issues is recorded against the
 * device session that asked for it, so ending the session ends its tokens too.
 *
 * Nothing secret is ever stored in the clear or logged: the password is kept as a salted scrypt hash, a device secret as
 * its SHA-256 hash, and a token as its SHA-256 hash plus a sealed copy (AES-256-GCM under the token key, see
 * token-vault.ts) that is unsealed only to sign that exact token out at Jellyfin, and removed once Jellyfin confirmed it.
 * No token is kept in memory past the request that carries it or the revocation that sends it.
 *
 * Every change is applied in memory before it is written: when the write fails, the change (a sign-out, say) is in
 * effect at once (connections closed, tokens refused and queued for revocation), the caller is told it was not saved
 * (`not_saved`), and the write is retried until it succeeds (see #commit and #scheduleFlush).
 */
import { createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { AttemptCounter, KnownNetworks } from './rate-limit.js';
import { TokenVault } from './token-vault.js';
import type { HouseholdDeviceSession, HouseholdLoginState, HouseholdMintedToken, HouseholdPasswordHash, PendingTokenRevocation } from './types.js';

/** The browser carrier: a host-only, Secure, HttpOnly cookie no other host can set or read. */
export const DEVICE_COOKIE = '__Host-jellypass_device';
/** The cookieless carrier: a device secret, asked for explicitly, sent in this header. Never in a URL. */
export const DEVICE_HEADER = 'x-jellypass-device';
/** Every device secret looks like this, so one that ends up in a URL is recognised and refused. */
export const DEVICE_SECRET_PATTERN = /jpd_[A-Za-z0-9_-]{43}/;
const DEVICE_SECRET_EXACT = /^jpd_[A-Za-z0-9_-]{43}$/;

/** A household password's length, in code points after NFC normalisation, at setup and at unlock alike. */
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 256;
/** The scrypt parameters a new password is hashed with (about 32 MiB and some 50-100 ms on a small server). */
const DEFAULT_SCRYPT = { N: 2 ** 15, r: 8, p: 1, keyLength: 32 };
/** Most memory one scrypt derivation may take (128·N·r bytes), and most work (N·r·p), stored or configured. */
export const SCRYPT_MAX_MEMORY_BYTES = 128 * 1024 * 1024;
export const SCRYPT_MAX_WORK = 2 ** 22;
/** Most scrypt derivations at once, and most waiting for one; past that the oldest waiting unknown client gives way. */
const HASH_SLOTS = 2;
const HASH_QUEUE = 32;

/** A device session ends after this long unused, and after MAX_SESSION_AGE_MS in any case. */
export const SESSION_IDLE_MS = 90 * 24 * 60 * 60 * 1000;
export const MAX_SESSION_AGE_MS = 400 * 24 * 60 * 60 * 1000;
/** A session's last use is written to the state file at most this often (it is kept in memory at once). */
const LAST_SEEN_WRITE_MS = 60 * 60 * 1000;
/** Most device sessions per household: a new one past it ends the one used longest ago. */
export const MAX_SESSIONS_PER_HOUSEHOLD = 50;
/** Most tokens recorded per device session: a new one past it ends the oldest. */
export const MAX_TOKENS_PER_SESSION = 16;
const MAX_LABEL_LENGTH = 60;

/** Unlock attempts per client network, in any outcome. */
const UNLOCK_WINDOW_MS = 5 * 60 * 1000;
const MAX_UNLOCKS_PER_NETWORK = 10;
const MAX_UNLOCK_CLIENTS = 10_000;
/** Failed unlocks per household, from networks it was not seen on, before an unlock from one starts to wait. */
const HOUSEHOLD_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const HOUSEHOLD_FAILURES_BEFORE_DELAY = 5;
const DEFAULT_UNLOCK_DELAY_STEP_MS = 250;
const DEFAULT_UNLOCK_DELAY_MAX_MS = 5000;
/** Most unlocks waiting at once (one per client network); a new one past it ends the wait of the oldest. */
const MAX_WAITING = 256;
const KNOWN_NETWORK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_KNOWN_NETWORKS = 64;
/** A device signed out by a change of the whole household is known this long (see HouseholdLoginState.knownDevices). */
const KNOWN_DEVICE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Failed unlocks a known device may make before it is no longer known. */
const KNOWN_DEVICE_FAILURES = 3;
/** The least time a refused unlock takes, so its timing does not tell why. */
const DEFAULT_UNLOCK_FAILURE_DELAY_MS = 1000;

/** Revoking a token at Jellyfin: first retry after this, doubling up to the max; marked failed (still retried) after GIVE_UP. */
const REVOKE_FIRST_RETRY_MS = 5_000;
const REVOKE_MAX_RETRY_MS = 30 * 60 * 1000;
const REVOKE_GIVE_UP_MS = 7 * 24 * 60 * 60 * 1000;
/** A profile's own sign-out is relayed to Jellyfin; JellyPass's own revocation of it waits this long, in case it was. */
const SIGN_OUT_REVOKE_DELAY_MS = 2_000;
/** Past this many queued revocations no new token is issued (see store.ts MAX_LOGIN_REVOCATIONS). */
const MAX_REVOCATIONS = 10_000;
/** A failed write is retried after this at most. */
const MAX_FLUSH_RETRY_MS = 60_000;

export type LoginErrorCode = 'household_not_found' | 'password_invalid' | 'household_password_not_set' | 'household_sign_in_required_on' | 'device_not_found'
  | 'not_saved' | 'sign_in_unavailable';

/** A refused admin change, with a stable code (see server.ts). */
export class HouseholdLoginError extends Error {
  public constructor(message: string, public readonly code: LoginErrorCode, public readonly status: number) {
    super(message);
  }
}

/** What revoking a token at Jellyfin needs: its own value (POST /Sessions/Logout). Never a device deletion. */
export interface TokenRevoker {
  /** True when Jellyfin signed the token out, false when it did not know it; throws when Jellyfin could not say. */
  logout(token: string): Promise<boolean>;
  /**
   * Whether Jellyfin still accepts the token (true), refuses it (false), or could not say (throws). When given, a token
   * Jellyfin said it signed out is checked once more, and one it still accepts is revoked again later.
   */
  tokenWorks?(token: string): Promise<boolean>;
}

/** What HouseholdLogin needs of the state store (GrantStore). */
export interface HouseholdLoginStore {
  getHouseholdLogins(): Readonly<Record<string, Readonly<HouseholdLoginState>>>;
  /** Applies the change in memory, then writes it; when the write fails the change stays applied (see flush). */
  setHouseholdLogin(groupId: string, value: HouseholdLoginState | undefined, options?: { revoke?: PendingTokenRevocation[] }): Promise<void>;
  getLoginRevocations(): PendingTokenRevocation[];
  setLoginRevocations(list: PendingTokenRevocation[]): Promise<void>;
  /** Writes what is in memory (after a failed write). */
  flush?(): Promise<void>;
}

export interface HouseholdLoginOptions {
  store: HouseholdLoginStore;
  jellyfin: TokenRevoker;
  /** The token key (see token-vault.ts); a key in memory only when not given (lost at every restart). */
  vault?: TokenVault;
  /** The household's members now, or undefined for a household that does not exist. */
  memberIds: (householdId: string) => readonly string[] | undefined;
  /** Every address (origin) of the household now. */
  addresses: (householdId: string) => readonly string[];
  now?: () => number;
  /** scrypt parameters for new passwords (tests use cheaper ones); refused past the bounds above. */
  scrypt?: { N: number; r: number; p: number; keyLength: number };
  unlockFailureDelayMs?: number;
  unlockDelayStepMs?: number;
  unlockDelayMaxMs?: number;
  /** Revocation (and failed-write) retry schedule, in milliseconds (tests shorten it). */
  revokeRetry?: { firstMs?: number; maxMs?: number; giveUpMs?: number; signOutDelayMs?: number };
}

/** What a household host needs to know about its household's sign-in on every request. */
export interface HouseholdLoginSettings {
  required: boolean;
  passwordSet: boolean;
}

/** A live device session, as the household gateway sees it. */
export interface LiveSession {
  id: string;
  householdId: string;
  carrier: 'cookie' | 'device';
}

/** A recorded token of a live session of the household. */
export interface LiveToken {
  sessionId: string;
  userId: string;
}

export type UnlockResult =
  | { status: 'unlocked'; secret: string; session: DeviceView }
  | { status: 'invalid_password' | 'not_set_up' }
  /** The household changed while the password was checked (every device signed out, the password changed, the switch): try again. */
  | { status: 'changed' }
  | { status: 'busy' }
  | { status: 'limited'; retryAfterSeconds: number };

/** A device session as the admin API and the device itself see it: never its secret or tokens. */
export interface DeviceView {
  id: string;
  label: string;
  carrier: 'cookie' | 'device';
  origin: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  /** How many profiles are signed in on it through the household's address now. */
  profiles: number;
}

/** Tokens still to be signed out at Jellyfin; `failed` of them could not be so far (no key, or Jellyfin kept failing). */
export interface RevocationSummary {
  pending: number;
  failed: number;
}

export interface HouseholdLoginView {
  required: boolean;
  passwordSet: boolean;
  passwordChangedAt: string | null;
  devices: DeviceView[];
  revocations: RevocationSummary;
}

/** Why device sessions ended, for the log (never with a name, secret or token). */
type EndReason = 'device_sign_out' | 'admin_sign_out' | 'admin_sign_out_all' | 'password_changed' | 'password_cleared' | 'evicted'
  | 'expired' | 'address_removed' | 'household_deleted' | 'replaced';

/** What the device secrets an unlock carries say about it (see #presentedDevices). */
interface PresentedDevices {
  /** The hashes of the well-formed device secrets it carries. */
  hashes: string[];
  /** The secret hash it is known by (a live session's, or a recently signed-out device's), when it is known. */
  known: string | undefined;
}

/** Most replaced device secrets remembered (in memory), to follow a device's old cookie to its current session. */
const MAX_REPLACED = 4096;

export class HouseholdLogin {
  readonly #store: HouseholdLoginStore;
  readonly #jellyfin: TokenRevoker;
  readonly #vault: TokenVault;
  readonly #memberIds: HouseholdLoginOptions['memberIds'];
  readonly #addresses: HouseholdLoginOptions['addresses'];
  readonly #now: () => number;
  readonly #scrypt: { N: number; r: number; p: number; keyLength: number };
  readonly #unlockFailureDelayMs: number;
  readonly #unlockDelayStepMs: number;
  readonly #unlockDelayMaxMs: number;
  readonly #revokeFirstMs: number;
  readonly #revokeMaxMs: number;
  readonly #revokeGiveUpMs: number;
  readonly #signOutDelayMs: number;
  /** Every change to the stored state, one at a time, so none reads a state another is about to replace. */
  #chain: Promise<unknown> = Promise.resolve();
  /** The index below was built from this snapshot of the store; rebuilt whenever the store hands out another. */
  #indexed: Readonly<Record<string, Readonly<HouseholdLoginState>>> | undefined;
  readonly #bySecret = new Map<string, { householdId: string; sessionId: string }>();
  readonly #byToken = new Map<string, { householdId: string; sessionId: string }>();
  /** What closes each recorded token's open WebSockets and streams (see track). */
  readonly #closers = new Map<string, Set<() => void>>();
  /** Each session's last use in memory (milliseconds), written to the store at most every LAST_SEEN_WRITE_MS. */
  readonly #lastSeen = new Map<string, number>();
  #lastSeenWrite: NodeJS.Timeout | undefined;
  #revokeTimer: NodeJS.Timeout | undefined;
  #flushTimer: NodeJS.Timeout | undefined;
  #flushWait = 0;
  #revoking = false;
  #closed = false;
  readonly #hashing = new FairSlots(HASH_SLOTS, HASH_QUEUE);
  /** The administrator's own hashing, apart from unlocks: a flood of unlock attempts never blocks a password change. */
  readonly #adminHashing = new FairSlots(1, 4);
  readonly #unlocks = new AttemptCounter({ windowMs: UNLOCK_WINDOW_MS, maxKeys: MAX_UNLOCK_CLIENTS });
  readonly #householdFailures = new AttemptCounter({ windowMs: HOUSEHOLD_FAILURE_WINDOW_MS, maxKeys: MAX_UNLOCK_CLIENTS });
  readonly #householdNetworkFailures = new AttemptCounter({ windowMs: HOUSEHOLD_FAILURE_WINDOW_MS, maxKeys: MAX_UNLOCK_CLIENTS });
  readonly #deviceFailures = new AttemptCounter({ windowMs: KNOWN_DEVICE_TTL_MS, maxKeys: MAX_UNLOCK_CLIENTS });
  readonly #waiting = new FairWaiting(MAX_WAITING);
  readonly #knownNetworks: KnownNetworks;
  /** Device secrets (hashes) whose session an unlock replaced, and the secret (hash) that replaced it, latest last. */
  readonly #replacedBy = new Map<string, string>();

  public constructor(options: HouseholdLoginOptions) {
    this.#store = options.store;
    this.#jellyfin = options.jellyfin;
    this.#vault = options.vault ?? TokenVault.ephemeral();
    this.#memberIds = options.memberIds;
    this.#addresses = options.addresses;
    this.#now = options.now ?? Date.now;
    this.#scrypt = options.scrypt ?? DEFAULT_SCRYPT;
    if (!scryptWithinBounds(this.#scrypt)) throw new Error('household sign-in scrypt parameters exceed the memory or work bound');
    this.#unlockFailureDelayMs = options.unlockFailureDelayMs ?? DEFAULT_UNLOCK_FAILURE_DELAY_MS;
    this.#unlockDelayStepMs = options.unlockDelayStepMs ?? DEFAULT_UNLOCK_DELAY_STEP_MS;
    this.#unlockDelayMaxMs = options.unlockDelayMaxMs ?? DEFAULT_UNLOCK_DELAY_MAX_MS;
    this.#revokeFirstMs = options.revokeRetry?.firstMs ?? REVOKE_FIRST_RETRY_MS;
    this.#revokeMaxMs = options.revokeRetry?.maxMs ?? REVOKE_MAX_RETRY_MS;
    this.#revokeGiveUpMs = options.revokeRetry?.giveUpMs ?? REVOKE_GIVE_UP_MS;
    this.#signOutDelayMs = options.revokeRetry?.signOutDelayMs ?? SIGN_OUT_REVOKE_DELAY_MS;
    this.#knownNetworks = new KnownNetworks({ perHousehold: MAX_KNOWN_NETWORKS, ttlMs: KNOWN_NETWORK_TTL_MS, now: this.#now });
  }

  /** Starts revoking what is still due at Jellyfin and ends what changed while JellyPass was stopped. */
  public async start(): Promise<void> {
    await this.reconcile();
    this.#scheduleRevocations(0);
  }

  /** Stops the timers and writes what is still only in memory (a last try, when a write failed before). */
  public async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#revokeTimer);
    clearTimeout(this.#lastSeenWrite);
    const unsaved = this.#flushTimer !== undefined;
    clearTimeout(this.#flushTimer);
    this.#flushTimer = undefined;
    await this.#serialized(async () => {
      await this.#writeLastSeen();
      if (unsaved) await this.#store.flush?.();
    }).catch((error: unknown) => {
      log('household sign-in state could not be saved at shutdown', { error: errorText(error) }, 'warn');
    });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // What the household gateway asks on every request.

  /** Whether the household requires household sign-in, and whether it has a password. */
  public settings(householdId: string): HouseholdLoginSettings {
    const login = this.#login(householdId);
    return { required: login?.required === true, passwordSet: login?.password !== undefined };
  }

  /**
   * The live device session a request's carriers name on this household address, if any: `conflict` when they name
   * more than one, or one of another household or address (each is refused rather than one chosen). Counts as a use.
   */
  public session(householdId: string, origin: string, secrets: readonly string[]): { session?: LiveSession; conflict: boolean } {
    this.#index();
    let found: LiveSession | undefined;
    for (const secret of secrets) {
      if (!DEVICE_SECRET_EXACT.test(secret)) return { conflict: true };
      const entry = this.#bySecret.get(secretHash(secret));
      if (!entry) continue;
      const stored = this.#stored(entry.householdId, entry.sessionId);
      if (!stored) continue;
      if (entry.householdId !== householdId || stored.origin !== origin) return { conflict: true };
      if (!this.#alive(entry.sessionId, stored)) continue;
      if (found && found.id !== entry.sessionId) return { conflict: true };
      found = { id: entry.sessionId, householdId, carrier: stored.carrier };
    }
    if (found) this.#touch(found.id);
    return found ? { session: found, conflict: false } : { conflict: false };
  }

  /**
   * The live session a token (its SHA-256 hash, see tokenHash) was recorded for, if it is one of this household's on
   * this address and its user is still a member; undefined otherwise. Counts as a use of the session.
   */
  public token(householdId: string, origin: string, hash: string): LiveToken | undefined {
    this.#index();
    const entry = this.#byToken.get(hash);
    if (!entry || entry.householdId !== householdId) return undefined;
    const stored = this.#stored(householdId, entry.sessionId);
    const token = stored?.tokens[hash];
    if (!stored || !token || stored.origin !== origin || !this.#alive(entry.sessionId, stored)) return undefined;
    if (!this.#memberIds(householdId)?.some((id) => sameUser(id, token.userId))) {
      void this.reconcile().catch(() => undefined);
      return undefined;
    }
    this.#touch(entry.sessionId);
    return { sessionId: entry.sessionId, userId: token.userId };
  }

  /** A live session of the household by its ID (the one a recorded token belongs to). */
  public liveSession(householdId: string, sessionId: string): LiveSession | undefined {
    const stored = this.#stored(householdId, sessionId);
    return stored && this.#alive(sessionId, stored) ? { id: sessionId, householdId, carrier: stored.carrier } : undefined;
  }

  /** Notes that a household's member used it from this network (its unlocks there never wait). */
  public seen(householdId: string, network: string): void {
    this.#knownNetworks.add(householdId, network);
  }

  /**
   * Records a token a household sign-in just issued to a device session, sealed (see token-vault.ts), before the client
   * has it. False when it may not be handed out after all, decided now, in the chain: the session ended meanwhile, the
   * household no longer requires household sign-in, the user is no longer a member, or `allowed` (the caller's own check
   * of what may have changed, such as the device's Kids scope) says no. The caller then refuses the sign-in and revokes
   * the token (see revokeIssued). Throws `sign_in_unavailable` when no token can be recorded now (no token key, or too
   * many revocations still queued): the caller refuses and revokes it too.
   */
  public recordToken(householdId: string, sessionId: string, input: { token: string; userId: string; deviceId: string; allowed?: () => boolean }): Promise<boolean> {
    const hash = tokenHash(input.token);
    if (!this.#vault.available) return Promise.reject(new HouseholdLoginError('the household sign-in token key is unavailable', 'sign_in_unavailable', 503));
    const sealed = this.#vault.seal(householdId, hash, input.token);
    return this.#serialized(async () => {
      const login = this.#login(householdId);
      const stored = login?.sessions[sessionId];
      if (!login?.required || !stored || !this.#alive(sessionId, stored)) return false;
      if (!this.#memberIds(householdId)?.some((id) => sameUser(id, input.userId))) return false;
      if (input.allowed && !input.allowed()) return false;
      const queued = this.#store.getLoginRevocations();
      if (queued.some((entry) => entry.tokenHash === hash)) return false;
      if (queued.length >= MAX_REVOCATIONS) throw new HouseholdLoginError('too many household sign-in tokens are still to be revoked at Jellyfin', 'sign_in_unavailable', 503);
      const minted: HouseholdMintedToken = { userId: input.userId, deviceId: clean(input.deviceId, 256), mintedAt: new Date(Math.max(this.#now(), Date.parse(stored.createdAt))).toISOString(), sealed };
      const tokens: Record<string, HouseholdMintedToken> = { ...stored.tokens, [hash]: minted };
      const revoke: PendingTokenRevocation[] = [];
      const ordered = Object.entries(tokens).sort(([, a], [, b]) => a.mintedAt.localeCompare(b.mintedAt));
      while (ordered.length > MAX_TOKENS_PER_SESSION) {
        const [oldHash, old] = ordered.shift() as [string, HouseholdMintedToken];
        delete tokens[oldHash];
        revoke.push(this.#revocation(oldHash, householdId, 0, old.sealed));
      }
      const next = cloneLogin({ ...login, sessions: { ...login.sessions, [sessionId]: { ...stored, tokens } } });
      try {
        await this.#commit(householdId, next, revoke, () => this.#afterEnd(householdId, [], revoke, 'evicted'));
      } catch (error) {
        if (!(error instanceof HouseholdLoginError) || error.code !== 'not_saved') throw error;
        // Recorded in memory only: it is not handed out after all (it would be refused after a restart). It comes out of
        // memory again, and the caller revokes it.
        const current = this.#login(householdId);
        const session = current?.sessions[sessionId];
        if (current && session?.tokens[hash]) {
          const { [hash]: _, ...rest } = session.tokens;
          await this.#store.setHouseholdLogin(householdId, cloneLogin({ ...current, sessions: { ...current.sessions, [sessionId]: { ...session, tokens: rest } } })).catch(() => undefined);
        }
        return false;
      }
      return true;
    });
  }

  /**
   * Signs out a token a household host issued but did not hand out (a sign-in refused after Jellyfin answered): queued
   * for revocation at Jellyfin, sealed, in the state file first, so it is signed out even if JellyPass stops before
   * Jellyfin answers; then signed out at once, with the token in hand, and dropped from the queue when Jellyfin confirms
   * it (otherwise the queue retries it). Throws when it cannot be sealed (no token key) or queued; `not_saved` when it is
   * queued in memory (and being revoked) but could not be saved.
   */
  public async revokeIssued(householdId: string, token: string): Promise<void> {
    const hash = tokenHash(token);
    if (!this.#vault.available) throw new HouseholdLoginError('the household sign-in token key is unavailable', 'sign_in_unavailable', 503);
    const sealed = this.#vault.seal(householdId, hash, token);
    let unsaved: unknown;
    let queued = false;
    await this.#serialized(async () => {
      this.#index();
      if (this.#byToken.has(hash)) return;
      // Due only after the first retry wait: the attempt below is the first.
      const entry = this.#revocation(hash, householdId, this.#revokeFirstMs, sealed);
      const list = [...this.#store.getLoginRevocations().filter((other) => other.tokenHash !== hash), entry];
      try {
        await this.#store.setLoginRevocations(list);
      } catch (error) {
        if (!this.#store.getLoginRevocations().some((other) => other.tokenHash === hash)) throw error;
        unsaved = error;
      }
      queued = true;
    });
    if (!queued) return;
    let confirmed = false;
    try {
      confirmed = !(await this.#jellyfin.logout(token) && await this.#jellyfin.tokenWorks?.(token));
    } catch (error) {
      log('household sign-in token revocation failed; retrying', { householdId, attempts: 1, error: errorText(error) }, 'warn');
    }
    if (confirmed) {
      await this.#serialized(async () => {
        const all = this.#store.getLoginRevocations();
        if (!all.some((entry) => entry.tokenHash === hash)) return;
        await this.#store.setLoginRevocations(all.filter((entry) => entry.tokenHash !== hash)).catch((error: unknown) => {
          this.#scheduleFlush();
          log('household sign-in revocations could not be saved', { error: errorText(error) }, 'warn');
        });
      });
    }
    this.#scheduleRevocations(confirmed ? 0 : this.#revokeFirstMs);
    if (unsaved !== undefined) this.#notSaved(unsaved);
  }

  /**
   * A profile signed out through the household's address (POST /Sessions/Logout with a recorded token): the token is
   * refused from now on, its connections closed, and it is revoked at Jellyfin too, shortly after the relayed sign-out.
   */
  public forgetToken(householdId: string, hash: string): Promise<void> {
    return this.#serialized(async () => {
      this.#index();
      const entry = this.#byToken.get(hash);
      const login = this.#login(householdId);
      const stored = entry && entry.householdId === householdId ? login?.sessions[entry.sessionId] : undefined;
      const record = stored?.tokens[hash];
      if (!login || !entry || !stored || !record) return;
      const { [hash]: _, ...tokens } = stored.tokens;
      const next = cloneLogin({ ...login, sessions: { ...login.sessions, [entry.sessionId]: { ...stored, tokens } } });
      const revoke = [this.#revocation(hash, householdId, this.#signOutDelayMs, record.sealed)];
      await this.#commit(householdId, next, revoke, () => {
        this.#closeTokens([hash]);
        this.#scheduleRevocations(this.#signOutDelayMs);
      });
    });
  }

  /**
   * Registers what closes an open WebSocket or stream authorized by a recorded token; it is called when the token's
   * session ends or the token is signed out. Returns what unregisters it (call it when the connection closes).
   */
  public track(hash: string, close: () => void): () => void {
    let set = this.#closers.get(hash);
    if (!set) this.#closers.set(hash, set = new Set());
    set.add(close);
    return () => {
      set?.delete(close);
      if (set?.size === 0 && this.#closers.get(hash) === set) this.#closers.delete(hash);
    };
  }

  /**
   * Unlocks a device with the household password: a new device session on this address, its secret returned once.
   * `network` is the client's network (see clientNetwork), for the unlock limits; `signal` aborts when the client leaves.
   * `secrets` are the device secrets the request carries in the carrier it unlocks for: a live session of this household
   * and address among them is replaced by the new one (in the same write, so one live session results), and an unlock
   * that carries one (or the secret of a device a change of the whole household signed out lately) is known: it skips
   * the wait other clients' failures cause and goes first for hashing.
   */
  public async unlock(householdId: string, origin: string, input: { password: unknown; carrier: 'cookie' | 'device'; label: string; network: string; signal?: AbortSignal; secrets?: readonly string[] }): Promise<UnlockResult> {
    const started = performance.now();
    // Taken before anything waits: a change of the whole household meanwhile refuses this unlock.
    const epoch = this.#login(householdId)?.epoch ?? 0;
    const presented = this.#presentedDevices(householdId, origin, input.secrets ?? []);
    if (this.#unlocks.attempts(input.network) >= MAX_UNLOCKS_PER_NETWORK) {
      return { status: 'limited', retryAfterSeconds: Math.max(1, Math.ceil(this.#unlocks.resetsIn(input.network) / 1000)) };
    }
    this.#unlocks.increment(input.network);
    const householdKey = householdId;
    const networkKey = `${input.network}\u0000${householdId}`;
    const known = presented.known !== undefined && this.#deviceFailures.attempts(presented.known) < KNOWN_DEVICE_FAILURES;
    let waited = 0;
    const refuse = async (status: 'invalid_password' | 'not_set_up'): Promise<UnlockResult> => {
      if (status === 'invalid_password') {
        this.#householdFailures.increment(householdKey);
        this.#householdNetworkFailures.increment(networkKey);
        if (presented.known) await this.#knownDeviceFailed(householdId, presented.known);
      }
      await atLeastSince(started, waited + this.#unlockFailureDelayMs);
      return { status };
    };
    const failures = this.#householdFailures.attempts(householdKey) - this.#householdNetworkFailures.attempts(networkKey);
    if (!known && !this.#knownNetworks.has(householdId, input.network) && failures >= HOUSEHOLD_FAILURES_BEFORE_DELAY) {
      waited = Math.min(this.#unlockDelayMaxMs, this.#unlockDelayStepMs * 2 ** Math.min(failures - HOUSEHOLD_FAILURES_BEFORE_DELAY, 30));
      const place = this.#waiting.take(input.network);
      if (!place) return { status: 'limited', retryAfterSeconds: Math.max(1, Math.ceil(waited / 1000)) };
      try {
        await delay(waited, undefined, { signal: input.signal ? AbortSignal.any([input.signal, place.signal]) : place.signal });
      } catch {
        return place.signal.aborted ? { status: 'limited', retryAfterSeconds: Math.max(1, Math.ceil(waited / 1000)) } : { status: 'busy' };
      } finally {
        place.leave();
      }
    }
    const login = this.#login(householdId);
    if (!login?.password) return refuse('not_set_up');
    const password = acceptablePassword(input.password);
    if (password === undefined) return refuse('invalid_password');
    const stored = login.password;
    let matches: boolean;
    try {
      matches = await this.#hashing.run(input.network, () => verifyPassword(password, stored), known);
    } catch (error) {
      if (error instanceof SlotsFullError) return { status: 'busy' };
      throw error;
    }
    if (!matches) return refuse('invalid_password');
    if (input.signal?.aborted) return { status: 'busy' };
    this.#householdNetworkFailures.delete(networkKey);
    if (presented.known) this.#deviceFailures.delete(presented.known);
    this.#knownNetworks.add(householdId, input.network);
    const secret = `jpd_${randomBytes(32).toString('base64url')}`;
    return this.#serialized(async (): Promise<UnlockResult> => {
      const current = this.#login(householdId);
      // The password was changed, or every device signed out, while this one was checked: it unlocks nothing.
      if (!current?.password || current.password.hash !== stored.hash || (current.epoch ?? 0) !== epoch) return { status: 'changed' };
      const now = this.#now();
      const id = randomBytes(16).toString('hex');
      const created: HouseholdDeviceSession = {
        secretHash: secretHash(secret),
        carrier: input.carrier,
        label: clean(input.label, MAX_LABEL_LENGTH) || (input.carrier === 'cookie' ? 'Web browser' : 'Device'),
        origin,
        createdAt: new Date(now).toISOString(),
        lastSeenAt: new Date(now).toISOString(),
        expiresAt: new Date(now + SESSION_IDLE_MS).toISOString(),
        tokens: {},
      };
      // Decided now, in the chain: the device's live session on this address, or the one that replaced it meanwhile (another
      // unlock with the same old cookie), is replaced in this write, so one live session results however they race.
      const replaced = this.#replaces(origin, current, presented.hashes);
      const revoke = this.#revocationsFor(householdId, current, replaced);
      const sessions: Record<string, HouseholdDeviceSession> = Object.fromEntries(Object.entries(current.sessions).filter(([key]) => !replaced.includes(key)));
      sessions[id] = created;
      const evicted: string[] = [];
      const byUse = Object.entries(sessions).filter(([key]) => key !== id).sort(([a, left], [b, right]) => this.#used(a, left) - this.#used(b, right));
      while (Object.keys(sessions).length > MAX_SESSIONS_PER_HOUSEHOLD) {
        const [oldId, old] = byUse.shift() as [string, HouseholdDeviceSession];
        delete sessions[oldId];
        evicted.push(oldId);
        for (const [hash, token] of Object.entries(old.tokens)) revoke.push(this.#revocation(hash, householdId, 0, token.sealed));
      }
      const knownDevices = { ...(current.knownDevices ?? {}) };
      if (presented.known) delete knownDevices[presented.known];
      const next = cloneLogin({ ...withKnownDevices(current, knownDevices, now), sessions });
      try {
        await this.#commit(householdId, next, revoke, () => {
          this.#lastSeen.set(id, now);
          if (replaced.length) this.#afterEnd(householdId, replaced, revoke.filter((entry) => replaced.some((key) => current.sessions[key]?.tokens[entry.tokenHash])), 'replaced');
          if (evicted.length) this.#afterEnd(householdId, evicted, revoke.filter((entry) => evicted.some((key) => current.sessions[key]?.tokens[entry.tokenHash])), 'evicted');
        });
      } catch (error) {
        // An unlock that is in effect but not saved is still an unlock: after a restart the device is asked again.
        if (!(error instanceof HouseholdLoginError) || error.code !== 'not_saved') throw error;
      }
      for (const key of replaced) this.#remember((current.sessions[key] as HouseholdDeviceSession).secretHash, created.secretHash);
      for (const hash of presented.hashes) this.#remember(hash, created.secretHash);
      log('household device unlocked', { householdId, carrier: input.carrier });
      return { status: 'unlocked', secret, session: this.#view(id, created) };
    });
  }

  /** The device session itself, as the device sees it (GET .../device): never its secret or tokens. */
  public device(householdId: string, sessionId: string): DeviceView | undefined {
    const stored = this.#stored(householdId, sessionId);
    return stored && this.#alive(sessionId, stored) ? this.#view(sessionId, stored) : undefined;
  }

  /**
   * Ends one device session (the device's own sign-out, or the administrator's). Throws `not_saved` when it is in effect
   * (refused, connections closed, tokens being revoked) but could not be saved yet.
   */
  public endSession(householdId: string, sessionId: string, reason: 'device_sign_out' | 'admin_sign_out' = 'device_sign_out'): Promise<boolean> {
    return this.#serialized(async () => {
      if (!this.#login(householdId)?.sessions[sessionId]) return false;
      await this.#endSessions(householdId, [sessionId], reason);
      return true;
    });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // The administrator's controls (admin API).

  public view(householdId: string): HouseholdLoginView {
    const login = this.#login(householdId);
    const devices = Object.entries(login?.sessions ?? {})
      .filter(([id, session]) => this.#alive(id, session))
      .map(([id, session]) => this.#view(id, session))
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt) || a.id.localeCompare(b.id));
    return {
      required: login?.required === true,
      passwordSet: login?.password !== undefined,
      passwordChangedAt: login?.passwordChangedAt ?? null,
      devices,
      revocations: this.revocations(householdId),
    };
  }

  /** How many tokens are still to be signed out at Jellyfin (of one household, or all), and how many could not be so far. */
  public revocations(householdId?: string): RevocationSummary {
    const entries = this.#store.getLoginRevocations().filter((entry) => householdId === undefined || entry.householdId === householdId);
    return { pending: entries.length, failed: entries.filter((entry) => entry.failed !== undefined).length };
  }

  /** Whether the token key is there (without it no household sign-in issues a token, and nothing queued can be sent). */
  public get tokenKeyAvailable(): boolean {
    return this.#vault.available;
  }

  /** Retries every queued revocation now (after the key was restored, or Jellyfin is back). */
  public retryRevocations(): Promise<RevocationSummary> {
    return this.#serialized(async () => {
      const now = new Date(this.#now()).toISOString();
      const list = this.#store.getLoginRevocations().map((entry) => ({ ...entry, nextAt: now }));
      if (list.length) await this.#store.setLoginRevocations(list).catch((error: unknown) => this.#notSaved(error));
      this.#scheduleRevocations(0);
      return this.revocations();
    });
  }

  /**
   * Drops the revocations that could not be sent (`failed`): the administrator signed those tokens out at Jellyfin
   * another way (Jellyfin's dashboard, Devices) and confirms it. Never needed while the key and Jellyfin work.
   */
  public dismissFailedRevocations(): Promise<RevocationSummary> {
    return this.#serialized(async () => {
      const all = this.#store.getLoginRevocations();
      const kept = all.filter((entry) => entry.failed === undefined);
      if (kept.length !== all.length) {
        await this.#store.setLoginRevocations(kept).catch((error: unknown) => this.#notSaved(error));
        log('household sign-in revocations dismissed by the administrator', { tokens: all.length - kept.length }, 'warn');
      }
      return this.revocations();
    });
  }

  /** Sets or resets the household password: every device session of the household ends. */
  public async setPassword(householdId: string, password: unknown): Promise<HouseholdLoginView> {
    this.#requireHousehold(householdId);
    if (typeof password !== 'string') throw new HouseholdLoginError('password must be a string', 'password_invalid', 400);
    const problem = passwordProblem(password);
    if (problem) throw new HouseholdLoginError(problem, 'password_invalid', 400);
    const normalized = password.normalize('NFC');
    const hash = await this.#adminHashing.run('admin', () => hashPassword(normalized, this.#scrypt)).catch((error: unknown) => {
      if (error instanceof SlotsFullError) throw new Error('too many household passwords are being checked; try again');
      throw error;
    });
    await this.#serialized(async () => {
      const current = this.#login(householdId) ?? { required: false, sessions: {} };
      const ended = Object.keys(current.sessions);
      const revoke = this.#revocationsFor(householdId, current, ended);
      const now = this.#now();
      const knownDevices = { ...(current.knownDevices ?? {}) };
      for (const id of ended) knownDevices[(current.sessions[id] as HouseholdDeviceSession).secretHash] = new Date(now + KNOWN_DEVICE_TTL_MS).toISOString();
      const next = withKnownDevices({ required: current.required, password: hash, passwordChangedAt: new Date(now).toISOString(), sessions: {}, epoch: (current.epoch ?? 0) + 1 }, knownDevices, now);
      await this.#commit(householdId, cloneLogin(next), revoke, () => this.#afterEnd(householdId, ended, revoke, 'password_changed'));
      log('household password set', { householdId });
    });
    return this.view(householdId);
  }

  /** Clears the household password (refused while household sign-in is required): every device session ends. */
  public async clearPassword(householdId: string): Promise<HouseholdLoginView> {
    this.#requireHousehold(householdId);
    await this.#serialized(async () => {
      const current = this.#login(householdId);
      if (!current) return;
      if (current.required) throw new HouseholdLoginError('turn "Require household sign-in" off before clearing the household password', 'household_sign_in_required_on', 409);
      const ended = Object.keys(current.sessions);
      const revoke = this.#revocationsFor(householdId, current, ended);
      await this.#commit(householdId, undefined, revoke, () => this.#afterEnd(householdId, ended, revoke, 'password_cleared'));
      log('household password cleared', { householdId });
    });
    return this.view(householdId);
  }

  /**
   * Turns "Require household sign-in" on (refused without a password) or off. Turned off, every token household sign-in
   * recorded is signed out at Jellyfin (queued for revocation, see revocations): nothing issued while it was on keeps
   * working once it is off. The device sessions stay, for when it is turned on again.
   */
  public async setRequired(householdId: string, required: boolean): Promise<HouseholdLoginView> {
    this.#requireHousehold(householdId);
    await this.#serialized(async () => {
      const current = this.#login(householdId) ?? { required: false, sessions: {} };
      if (required && !current.password) throw new HouseholdLoginError('set a household password before requiring household sign-in', 'household_password_not_set', 409);
      if (current.required === required) return;
      const revoke = this.#revocationsFor(householdId, current, Object.keys(current.sessions));
      const sessions = Object.fromEntries(Object.entries(current.sessions).map(([id, session]) => [id, { ...session, tokens: {} }]));
      await this.#commit(householdId, cloneLogin({ ...current, required, sessions, epoch: (current.epoch ?? 0) + 1 }), revoke, () => {
        this.#closeTokens(revoke.map((entry) => entry.tokenHash));
        if (revoke.length) this.#scheduleRevocations(0);
      });
      log('household sign-in requirement changed', { householdId, required, tokens: revoke.length });
    });
    return this.view(householdId);
  }

  /** Signs out one device session (by its public ID), or every one of the household's (no ID). */
  public async signOutDevices(householdId: string, sessionId?: string): Promise<HouseholdLoginView> {
    this.#requireHousehold(householdId);
    await this.#serialized(async () => {
      const current = this.#login(householdId);
      if (sessionId !== undefined && !current?.sessions[sessionId]) throw new HouseholdLoginError('device not found', 'device_not_found', 404);
      if (!current) return;
      if (sessionId !== undefined) {
        await this.#endSessions(householdId, [sessionId], 'admin_sign_out');
        return;
      }
      // Every device: a new generation too, so an unlock checked before it does not sign a device in after it.
      const ended = Object.keys(current.sessions);
      const revoke = this.#revocationsFor(householdId, current, ended);
      const now = this.#now();
      const knownDevices = { ...(current.knownDevices ?? {}) };
      for (const id of ended) knownDevices[(current.sessions[id] as HouseholdDeviceSession).secretHash] = new Date(now + KNOWN_DEVICE_TTL_MS).toISOString();
      const next = withKnownDevices({ ...current, sessions: {}, epoch: (current.epoch ?? 0) + 1 }, knownDevices, now);
      await this.#commit(householdId, cloneLogin(next), revoke, () => this.#afterEnd(householdId, ended, revoke, 'admin_sign_out_all'));
    });
    return this.view(householdId);
  }

  /**
   * Ends what no longer belongs: sessions that expired or whose address is no longer one of the household's, and tokens
   * of anyone who is no longer a member. Called after the administrator changes members or addresses, at start, and when
   * a request finds such a token. A deleted household's entry is removed with it (GrantStore.deleteGroup), which queues
   * its tokens for revocation itself; this only starts that.
   */
  public reconcile(): Promise<void> {
    return this.#serialized(async () => {
      for (const [householdId, login] of Object.entries(this.#store.getHouseholdLogins())) {
        const members = this.#memberIds(householdId);
        if (!members) continue;
        const addresses = new Set(this.#addresses(householdId));
        const endedByAddress = Object.entries(login.sessions).filter(([, session]) => !addresses.has(session.origin)).map(([id]) => id);
        const endedByTime = Object.entries(login.sessions).filter(([id, session]) => !endedByAddress.includes(id) && !this.#alive(id, session)).map(([id]) => id);
        if (endedByAddress.length) await this.#endSessions(householdId, endedByAddress, 'address_removed');
        if (endedByTime.length) await this.#endSessions(householdId, endedByTime, 'expired');
        const after = this.#login(householdId);
        if (!after) continue;
        const revoke: PendingTokenRevocation[] = [];
        const sessions = Object.fromEntries(Object.entries(after.sessions).map(([id, session]) => {
          const tokens = Object.fromEntries(Object.entries(session.tokens).filter(([hash, token]) => {
            if (members.some((memberId) => sameUser(memberId, token.userId))) return true;
            revoke.push(this.#revocation(hash, householdId, 0, token.sealed));
            return false;
          }));
          return [id, { ...session, tokens }];
        }));
        if (!revoke.length) continue;
        await this.#commit(householdId, cloneLogin({ ...after, sessions }), revoke, () => {
          this.#closeTokens(revoke.map((entry) => entry.tokenHash));
          this.#scheduleRevocations(0);
        });
        log('household sign-in tokens ended', { householdId, reason: 'member_removed', tokens: revoke.length });
      }
      this.#index();
      this.#scheduleRevocations(0);
    });
  }

  /** A household was deleted: its tokens were queued for revocation with it (GrantStore.deleteGroup); closes and starts them. */
  public householdDeleted(householdId: string): void {
    const hashes = [...this.#byToken].filter(([, entry]) => entry.householdId === householdId).map(([hash]) => hash);
    this.#index();
    if (hashes.length) log('household device sessions ended', { householdId, reason: 'household_deleted', tokens: hashes.length });
    this.#scheduleRevocations(0);
  }

  // ---------------------------------------------------------------------------------------------------------------

  #login(householdId: string): Readonly<HouseholdLoginState> | undefined {
    const logins = this.#store.getHouseholdLogins();
    return Object.hasOwn(logins, householdId) ? logins[householdId] : undefined;
  }

  #stored(householdId: string, sessionId: string): Readonly<HouseholdDeviceSession> | undefined {
    const login = this.#login(householdId);
    return login && Object.hasOwn(login.sessions, sessionId) ? login.sessions[sessionId] : undefined;
  }

  #requireHousehold(householdId: string): void {
    if (!this.#memberIds(householdId)) throw new HouseholdLoginError('group not found', 'household_not_found', 404);
  }

  /** The secret and token indexes, rebuilt from the store's snapshot whenever it changed. */
  #index(): void {
    const logins = this.#store.getHouseholdLogins();
    if (logins === this.#indexed) return;
    this.#indexed = logins;
    const before = [...this.#byToken.keys()];
    this.#bySecret.clear();
    this.#byToken.clear();
    for (const [householdId, login] of Object.entries(logins)) {
      for (const [sessionId, session] of Object.entries(login.sessions)) {
        this.#bySecret.set(session.secretHash, { householdId, sessionId });
        for (const hash of Object.keys(session.tokens)) this.#byToken.set(hash, { householdId, sessionId });
      }
    }
    // A token no longer recorded, whatever ended it (a session's end, a member's removal, the household's deletion), has
    // its connections closed at once.
    this.#closeTokens(before.filter((hash) => !this.#byToken.has(hash)));
  }

  /** What an unlock's device secrets say about it: the live sessions it replaces, and whether it is a known device. */
  #presentedDevices(householdId: string, origin: string, secrets: readonly string[]): PresentedDevices {
    this.#index();
    const login = this.#login(householdId);
    const now = this.#now();
    const hashes: string[] = [];
    let known: string | undefined;
    for (const secret of secrets) {
      if (!DEVICE_SECRET_EXACT.test(secret)) continue;
      const hash = secretHash(secret);
      hashes.push(hash);
      const entry = this.#bySecret.get(hash);
      const stored = entry && entry.householdId === householdId ? this.#stored(householdId, entry.sessionId) : undefined;
      if (entry && stored && stored.origin === origin && this.#alive(entry.sessionId, stored)) {
        known ??= hash;
        continue;
      }
      const until = login?.knownDevices?.[hash];
      if (until !== undefined && Date.parse(until) > now) known ??= hash;
    }
    return { hashes, known };
  }

  /**
   * The live sessions of this household and address an unlock carrying these device secrets replaces: each one's own
   * session, or, for a secret an earlier unlock replaced, the session that replaced it (followed a few steps at most).
   */
  #replaces(origin: string, login: Readonly<HouseholdLoginState>, hashes: readonly string[]): string[] {
    const bySecret = new Map(Object.entries(login.sessions).map(([id, session]) => [session.secretHash, id]));
    const replaced = new Set<string>();
    for (const start of hashes) {
      let hash: string | undefined = start;
      for (let step = 0; hash !== undefined && step < 8; step += 1) {
        const id = bySecret.get(hash);
        const session = id === undefined ? undefined : login.sessions[id];
        if (id !== undefined && session && session.origin === origin && this.#alive(id, session)) {
          replaced.add(id);
          break;
        }
        hash = this.#replacedBy.get(hash);
      }
    }
    return [...replaced];
  }

  #remember(oldHash: string, newHash: string): void {
    if (oldHash === newHash) return;
    this.#replacedBy.delete(oldHash);
    this.#replacedBy.set(oldHash, newHash);
    while (this.#replacedBy.size > MAX_REPLACED) this.#replacedBy.delete(this.#replacedBy.keys().next().value as string);
  }

  /** A known device failed to unlock: after KNOWN_DEVICE_FAILURES it is known no more (a stolen one cannot keep guessing first). */
  async #knownDeviceFailed(householdId: string, hash: string): Promise<void> {
    this.#deviceFailures.increment(hash);
    if (this.#deviceFailures.attempts(hash) < KNOWN_DEVICE_FAILURES) return;
    await this.#serialized(async () => {
      const current = this.#login(householdId);
      if (!current?.knownDevices?.[hash]) return;
      const { [hash]: _, ...rest } = current.knownDevices;
      await this.#store.setHouseholdLogin(householdId, cloneLogin(withKnownDevices(current, rest, this.#now()))).catch(() => undefined);
    }).catch(() => undefined);
  }

  /** When the session was last used, in memory or as stored. */
  #used(sessionId: string, session: Readonly<HouseholdDeviceSession>): number {
    return Math.max(this.#lastSeen.get(sessionId) ?? 0, Date.parse(session.lastSeenAt));
  }

  #alive(sessionId: string, session: Readonly<HouseholdDeviceSession>): boolean {
    const now = this.#now();
    const created = Date.parse(session.createdAt);
    if (now >= created + MAX_SESSION_AGE_MS) return false;
    return now < Math.max(Date.parse(session.expiresAt), this.#used(sessionId, session) + SESSION_IDLE_MS);
  }

  #touch(sessionId: string): void {
    const now = this.#now();
    this.#lastSeen.set(sessionId, now);
    if (this.#lastSeenWrite || this.#closed) return;
    this.#lastSeenWrite = setTimeout(() => {
      this.#lastSeenWrite = undefined;
      void this.#serialized(() => this.#writeLastSeen()).catch((error: unknown) => {
        log('household device last use could not be saved', { error: errorText(error) }, 'warn');
      });
    }, 60_000);
    this.#lastSeenWrite.unref();
  }

  /** Writes every session's last use that moved on by LAST_SEEN_WRITE_MS since it was stored. */
  async #writeLastSeen(): Promise<void> {
    for (const [householdId, login] of Object.entries(this.#store.getHouseholdLogins())) {
      let changed = false;
      const sessions = Object.fromEntries(Object.entries(login.sessions).map(([id, session]) => {
        const seen = this.#lastSeen.get(id);
        if (seen === undefined || seen - Date.parse(session.lastSeenAt) < LAST_SEEN_WRITE_MS) return [id, session];
        const expires = Math.min(Date.parse(session.createdAt) + MAX_SESSION_AGE_MS, seen + SESSION_IDLE_MS);
        // Never past its expiry (a session used after its last possible day is no longer alive anyway).
        const last = Math.min(seen, expires);
        if (last <= Date.parse(session.lastSeenAt)) return [id, session];
        changed = true;
        return [id, { ...session, lastSeenAt: new Date(last).toISOString(), expiresAt: new Date(expires).toISOString() }];
      }));
      if (changed) await this.#store.setHouseholdLogin(householdId, cloneLogin({ ...login, sessions }));
    }
  }

  /** Ends sessions of one household (in the chain): stored without them, their tokens queued for revocation. */
  async #endSessions(householdId: string, ids: readonly string[], reason: EndReason): Promise<void> {
    const current = this.#login(householdId);
    if (!current || !ids.length) return;
    const revoke = this.#revocationsFor(householdId, current, ids);
    const sessions = Object.fromEntries(Object.entries(current.sessions).filter(([id]) => !ids.includes(id)));
    await this.#commit(householdId, cloneLogin({ ...current, sessions }), revoke, () => this.#afterEnd(householdId, ids, revoke, reason));
  }

  /**
   * Stores a household's new sign-in state with the revocations it queues, then does what follows it (`after`: closes
   * connections, starts revocations). When the write fails but the change is in effect in memory (GrantStore applies it
   * first), what follows is done all the same, the write is retried until it succeeds, and `not_saved` is thrown so the
   * caller is told. A change that is not in effect (refused outright) throws its own error and does nothing.
   */
  async #commit(householdId: string, value: HouseholdLoginState | undefined, revoke: readonly PendingTokenRevocation[], after?: () => void): Promise<void> {
    let failure: unknown;
    let failed = false;
    try {
      await this.#store.setHouseholdLogin(householdId, value, { revoke: [...revoke] });
    } catch (error) {
      failure = error;
      failed = true;
    }
    if (failed && !this.#inEffect(householdId, value, revoke)) throw failure;
    this.#index();
    after?.();
    if (failed) this.#notSaved(failure);
  }

  #inEffect(householdId: string, value: HouseholdLoginState | undefined, revoke: readonly PendingTokenRevocation[]): boolean {
    if (JSON.stringify(this.#login(householdId) ?? null) !== JSON.stringify(value ?? null)) return false;
    const queued = new Set(this.#store.getLoginRevocations().map((entry) => entry.tokenHash));
    return revoke.every((entry) => queued.has(entry.tokenHash));
  }

  /** A change in effect that could not be saved: retried until a write succeeds; the caller is told (throws `not_saved`). */
  #notSaved(error: unknown): never {
    log('household sign-in change is in effect but could not be saved; retrying', { error: errorText(error) }, 'warn');
    this.#scheduleFlush();
    throw new HouseholdLoginError('the change is in effect, but JellyPass could not save it; it keeps trying', 'not_saved', 503);
  }

  #scheduleFlush(): void {
    if (this.#flushTimer || this.#closed || !this.#store.flush) return;
    this.#flushWait = this.#flushWait ? Math.min(MAX_FLUSH_RETRY_MS, this.#revokeMaxMs, this.#flushWait * 2) : this.#revokeFirstMs;
    this.#flushTimer = setTimeout(() => {
      void this.#serialized(async () => this.#store.flush?.()).then(() => {
        this.#flushTimer = undefined;
        this.#flushWait = 0;
        log('household sign-in state saved after an earlier failure', {});
      }, (error: unknown) => {
        this.#flushTimer = undefined;
        log('household sign-in state still could not be saved; retrying', { error: errorText(error) }, 'warn');
        this.#scheduleFlush();
      });
    }, this.#flushWait);
    this.#flushTimer.unref();
  }

  #revocationsFor(householdId: string, login: Readonly<HouseholdLoginState>, ids: readonly string[]): PendingTokenRevocation[] {
    return ids.flatMap((id) => Object.entries(login.sessions[id]?.tokens ?? {}).map(([hash, token]) => this.#revocation(hash, householdId, 0, token.sealed)));
  }

  #afterEnd(householdId: string, ids: readonly string[], revoke: readonly PendingTokenRevocation[], reason: EndReason): void {
    for (const id of ids) this.#lastSeen.delete(id);
    this.#closeTokens(revoke.map((entry) => entry.tokenHash));
    if (ids.length) log('household device sessions ended', { householdId, reason, sessions: ids.length, tokens: revoke.length });
    if (revoke.length) this.#scheduleRevocations(0);
  }

  #revocation(hash: string, householdId: string, afterMs: number, sealed: string | undefined): PendingTokenRevocation {
    const now = this.#now();
    return { tokenHash: hash, householdId, since: new Date(now).toISOString(), attempts: 0, nextAt: new Date(now + afterMs).toISOString(), ...(sealed ? { sealed } : {}) };
  }

  /** Closes every open WebSocket and stream of these tokens. */
  #closeTokens(hashes: readonly string[]): void {
    for (const hash of hashes) {
      const closers = this.#closers.get(hash);
      this.#closers.delete(hash);
      for (const close of closers ?? []) {
        try {
          close();
        } catch {
          // A connection that is already gone.
        }
      }
    }
  }

  #scheduleRevocations(afterMs: number): void {
    if (this.#closed) return;
    clearTimeout(this.#revokeTimer);
    this.#revokeTimer = setTimeout(() => { void this.#revokeDue(); }, Math.max(0, afterMs));
    this.#revokeTimer.unref();
  }

  /**
   * Signs every due token out at Jellyfin, exactly by its own value, unsealed for that call only. Done only when
   * Jellyfin confirms it (signed out, or did not know it) and, when it can be asked, no longer accepts it. One that
   * cannot be unsealed (no key, another key) or sent is kept, marked failed for the administrator, and retried; nothing
   * is ever deleted at Jellyfin by DeviceId, which other sessions may share.
   */
  async #revokeDue(): Promise<void> {
    if (this.#revoking || this.#closed) return;
    this.#revoking = true;
    try {
      const now = this.#now();
      const due = this.#store.getLoginRevocations().filter((entry) => Date.parse(entry.nextAt) <= now);
      const outcomes = new Map<string, { kind: 'done' } | { kind: 'retry'; failed?: PendingTokenRevocation['failed'] }>();
      for (const entry of due) {
        const giveUp = now - Date.parse(entry.since) >= this.#revokeGiveUpMs;
        const token = entry.sealed ? this.#vault.unseal(entry.householdId, entry.tokenHash, entry.sealed) : undefined;
        if (token === undefined) {
          const failed = entry.sealed ? 'key_unavailable' : 'no_token';
          if (entry.failed !== failed) log('household sign-in token could not be revoked at Jellyfin', { householdId: entry.householdId, reason: failed }, 'warn');
          outcomes.set(entry.tokenHash, { kind: 'retry', failed });
          continue;
        }
        try {
          // Jellyfin has been seen to say it signed a token out and keep accepting it: check, and try again if so.
          if (await this.#jellyfin.logout(token) && await this.#jellyfin.tokenWorks?.(token)) throw new Error('Jellyfin still accepts the token it signed out');
          outcomes.set(entry.tokenHash, { kind: 'done' });
        } catch (error) {
          outcomes.set(entry.tokenHash, { kind: 'retry', ...(giveUp ? { failed: 'gave_up' as const } : {}) });
          log(giveUp ? 'household sign-in token revocation keeps failing' : 'household sign-in token revocation failed; retrying', {
            householdId: entry.householdId,
            attempts: entry.attempts + 1,
            error: errorText(error),
          }, 'warn');
        }
      }
      if (outcomes.size) {
        await this.#serialized(async () => {
          const later = this.#now();
          const next = this.#store.getLoginRevocations().flatMap((entry): PendingTokenRevocation[] => {
            const outcome = outcomes.get(entry.tokenHash);
            if (!outcome) return [entry];
            if (outcome.kind === 'done') return [];
            const wait = Math.min(this.#revokeMaxMs, this.#revokeFirstMs * 2 ** Math.min(entry.attempts, 20));
            const { failed: _, ...rest } = entry;
            return [{ ...rest, attempts: entry.attempts + 1, nextAt: new Date(later + wait).toISOString(), ...(outcome.failed ? { failed: outcome.failed } : {}) }];
          });
          try {
            await this.#store.setLoginRevocations(next);
          } catch (error) {
            this.#scheduleFlush();
            throw error;
          }
        });
      }
    } catch (error) {
      log('household sign-in revocations could not be saved', { error: errorText(error) }, 'warn');
    } finally {
      this.#revoking = false;
    }
    const pending = this.#store.getLoginRevocations();
    if (pending.length && !this.#closed) {
      const soonest = Math.min(...pending.map((entry) => Date.parse(entry.nextAt)));
      this.#scheduleRevocations(Math.max(50, soonest - this.#now()));
    }
  }

  #view(id: string, session: Readonly<HouseholdDeviceSession>): DeviceView {
    const used = this.#used(id, session);
    const expires = Math.min(Date.parse(session.createdAt) + MAX_SESSION_AGE_MS, Math.max(Date.parse(session.expiresAt), used + SESSION_IDLE_MS));
    return {
      id,
      label: session.label,
      carrier: session.carrier,
      origin: session.origin,
      createdAt: session.createdAt,
      lastSeenAt: new Date(used).toISOString(),
      expiresAt: new Date(expires).toISOString(),
      profiles: Object.keys(session.tokens).length,
    };
  }

  #serialized<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#chain.then(work, work);
    this.#chain = next.catch(() => undefined);
    return next;
  }
}

/** SHA-256 of a Jellyfin token, as recorded (hex). */
export function tokenHash(token: string): string {
  return createHash('sha256').update(`jellypass-token\n${token}`).digest('hex');
}

function secretHash(secret: string): string {
  return createHash('sha256').update(`jellypass-device\n${secret}`).digest('hex');
}

/** Whether scrypt parameters stay within SCRYPT_MAX_MEMORY_BYTES and SCRYPT_MAX_WORK. */
export function scryptWithinBounds(parameters: { N: number; r: number; p: number }): boolean {
  const { N, r, p } = parameters;
  return [N, r, p].every((value) => Number.isSafeInteger(value) && value >= 1) && 128 * N * r <= SCRYPT_MAX_MEMORY_BYTES && N * r * p <= SCRYPT_MAX_WORK;
}

/**
 * Why a household password is refused, or undefined when it is acceptable: its length in code points after NFC
 * normalisation (MIN_PASSWORD_LENGTH to MAX_PASSWORD_LENGTH), without control characters. The same rule at setup and at
 * unlock, so every password that can be set can be typed to unlock.
 */
export function passwordProblem(password: string): string | undefined {
  const normalized = password.normalize('NFC');
  const length = [...normalized].length;
  if (length < MIN_PASSWORD_LENGTH || length > MAX_PASSWORD_LENGTH) return `password must be ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters`;
  if (/[\u0000-\u001f\u007f]/.test(normalized)) return 'password must not contain control characters';
  return undefined;
}

/** An unlock's password, normalised, when it could be a household password at all (see passwordProblem). */
function acceptablePassword(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > MAX_PASSWORD_LENGTH * 4 || passwordProblem(value)) return undefined;
  return value.normalize('NFC');
}

/** The device cookie a browser is given at unlock: host-only, Secure, HttpOnly, Lax, for MAX_SESSION_AGE_MS at most. */
export function deviceCookie(secret: string): string {
  return `${DEVICE_COOKIE}=${secret}; Path=/; Max-Age=${Math.floor(MAX_SESSION_AGE_MS / 1000)}; Secure; HttpOnly; SameSite=Lax`;
}

/** What clears the device cookie. */
export function expiredDeviceCookie(): string {
  return `${DEVICE_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`;
}

/**
 * Every device secret a request carries: each `__Host-jellypass_device` cookie (a browser may send more than one) and
 * each X-JellyPass-Device header line, from the raw headers.
 */
export function deviceSecrets(request: IncomingMessage): { cookies: string[]; headers: string[] } {
  const cookies: string[] = [];
  const headers: string[] = [];
  for (let index = 0; index + 1 < request.rawHeaders.length; index += 2) {
    const name = (request.rawHeaders[index] as string).toLowerCase();
    const value = request.rawHeaders[index + 1] as string;
    if (name === DEVICE_HEADER) headers.push(value.trim());
    if (name !== 'cookie') continue;
    for (const part of value.split(';')) {
      const at = part.indexOf('=');
      if (at < 0) continue;
      if (part.slice(0, at).trim() === DEVICE_COOKIE) cookies.push(part.slice(at + 1).trim());
    }
  }
  return { cookies: cookies.filter(Boolean), headers };
}

/** A short label for a browser from its User-Agent ("Firefox on Windows"), naming nobody. */
export function browserLabel(userAgent: string | undefined): string {
  const agent = userAgent ?? '';
  const browser = /Edg\//.test(agent) ? 'Edge' : /OPR\//.test(agent) ? 'Opera' : /Firefox\//.test(agent) ? 'Firefox'
    : /Chrome\//.test(agent) ? 'Chrome' : /Safari\//.test(agent) ? 'Safari' : 'Web browser';
  const system = /iPhone|iPad|iPod/.test(agent) ? 'iOS' : /Android/.test(agent) ? 'Android' : /Windows/.test(agent) ? 'Windows'
    : /Mac OS X|Macintosh/.test(agent) ? 'macOS' : /CrOS/.test(agent) ? 'ChromeOS' : /Linux/.test(agent) ? 'Linux' : '';
  return system ? `${browser} on ${system}` : browser;
}

async function hashPassword(password: string, parameters: { N: number; r: number; p: number; keyLength: number }): Promise<HouseholdPasswordHash> {
  const salt = randomBytes(16);
  const hash = await derive(password, salt, parameters);
  return { algorithm: 'scrypt', N: parameters.N, r: parameters.r, p: parameters.p, keyLength: parameters.keyLength, salt: salt.toString('base64'), hash: hash.toString('base64') };
}

async function verifyPassword(password: string, stored: Readonly<HouseholdPasswordHash>): Promise<boolean> {
  const expected = Buffer.from(stored.hash, 'base64');
  const actual = await derive(password.normalize('NFC'), Buffer.from(stored.salt, 'base64'), stored);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function derive(password: string, salt: Buffer, parameters: { N: number; r: number; p: number; keyLength: number }): Promise<Buffer> {
  if (!scryptWithinBounds(parameters)) return Promise.reject(new Error('scrypt parameters exceed the memory or work bound'));
  const options: ScryptOptions = { N: parameters.N, r: parameters.r, p: parameters.p, maxmem: SCRYPT_MAX_MEMORY_BYTES + 32 * 1024 * 1024 };
  return new Promise((resolve, reject) => {
    scrypt(password, salt, parameters.keyLength, options, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

/** Known devices still known at `now`, at most MAX_SESSIONS_PER_HOUSEHOLD (the latest), on a copy of the state. */
function withKnownDevices(login: Readonly<HouseholdLoginState>, knownDevices: Record<string, string>, now: number): HouseholdLoginState {
  const kept = Object.entries(knownDevices).filter(([, until]) => Date.parse(until) > now).sort(([, a], [, b]) => b.localeCompare(a)).slice(0, MAX_SESSIONS_PER_HOUSEHOLD);
  const { knownDevices: _, ...rest } = login;
  return { ...(rest as HouseholdLoginState), ...(kept.length ? { knownDevices: Object.fromEntries(kept) } : {}) };
}

class SlotsFullError extends Error {}

/**
 * At most `size` tasks at once, and at most `queue` waiting, one per key (a client network) at most. When the queue is
 * full, a newcomer is still taken: the oldest waiting task that is not a priority one gives way (refused with
 * SlotsFullError), so rotating clients cannot keep a new one from ever being checked. Priority tasks (known devices)
 * wait ahead of the others and never give way to them.
 */
export class FairSlots {
  #running = 0;
  readonly #waiting: Array<{ key: string; priority: boolean; resolve: () => void; reject: (error: Error) => void }> = [];

  public constructor(private readonly size: number, private readonly queue: number) {}

  public async run<T>(key: string, task: () => Promise<T>, priority = false): Promise<T> {
    if (this.#running >= this.size) {
      if (this.#waiting.some((entry) => entry.key === key)) throw new SlotsFullError('busy');
      if (this.#waiting.length >= this.queue) {
        const victim = this.#waiting.findIndex((entry) => !entry.priority);
        if (victim < 0) throw new SlotsFullError('busy');
        const [evicted] = this.#waiting.splice(victim, 1);
        evicted?.reject(new SlotsFullError('busy'));
      }
      await new Promise<void>((resolve, reject) => {
        const entry = { key, priority, resolve, reject };
        if (priority) {
          const firstOther = this.#waiting.findIndex((waiting) => !waiting.priority);
          this.#waiting.splice(firstOther < 0 ? this.#waiting.length : firstOther, 0, entry);
        } else {
          this.#waiting.push(entry);
        }
      });
    } else {
      this.#running += 1;
    }
    try {
      return await task();
    } finally {
      const next = this.#waiting.shift();
      if (next) next.resolve();
      else this.#running -= 1;
    }
  }
}

/**
 * Places to wait in (an unlock's household delay): one per key (a client network) at most, `total` in all. When all
 * are taken a newcomer still gets one: the oldest waiter's wait is ended (its signal aborts), so rotating networks cannot
 * keep a new one waiting for ever.
 */
class FairWaiting {
  readonly #holders = new Map<string, AbortController>();

  public constructor(private readonly total: number) {}

  public take(key: string): { signal: AbortSignal; leave: () => void } | undefined {
    if (this.#holders.has(key)) return undefined;
    if (this.#holders.size >= this.total) {
      const [oldestKey, oldest] = this.#holders.entries().next().value as [string, AbortController];
      this.#holders.delete(oldestKey);
      oldest.abort();
    }
    const controller = new AbortController();
    this.#holders.set(key, controller);
    return {
      signal: controller.signal,
      leave: () => {
        if (this.#holders.get(key) === controller) this.#holders.delete(key);
      },
    };
  }
}

function sameUser(left: string, right: string): boolean {
  const key = (value: string) => value.toLowerCase().replace(/[{}-]/g, '');
  return key(left) === key(right);
}

/** Printable text, trimmed and at most `max` characters. */
function clean(value: string, max: number): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}

function cloneLogin(login: Readonly<HouseholdLoginState>): HouseholdLoginState {
  return structuredClone(login) as HouseholdLoginState;
}

async function atLeastSince(started: number, ms: number): Promise<void> {
  for (let left = ms - (performance.now() - started); left > 0; left = ms - (performance.now() - started)) {
    await delay(Math.max(1, Math.ceil(left)));
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function log(message: string, fields: Record<string, unknown>, level: 'info' | 'warn' = 'info'): void {
  const line = JSON.stringify({ level, message, ...fields });
  if (level === 'warn') console.warn(line);
  else console.info(line);
}
