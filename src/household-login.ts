/**
 * Household sign-in (docs/household-access.md, "Household sign-in"): one household password, set by the server's
 * administrator, unlocks a device; the device is then remembered as a device session bound to that household and the
 * household address it unlocked on, and its members pick their profiles as before. While a household requires household
 * sign-in, its addresses list, sign in and accept the Jellyfin tokens of no one without a live device session (the
 * household gateway enforces it; see HouseholdGateway), and every token a sign-in there issues is recorded against the
 * device session that asked for it, so ending the session ends its tokens too.
 *
 * Nothing secret is ever stored or logged: the password is kept as a salted scrypt hash, a device secret and a token
 * only as their SHA-256 hashes. A token's own value is kept in memory only, once it was seen, to revoke it at Jellyfin.
 */
import { createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { AttemptCounter, KnownNetworks, WaitingPlaces } from './rate-limit.js';
import type { HouseholdDeviceSession, HouseholdLoginState, HouseholdMintedToken, HouseholdPasswordHash, PendingTokenRevocation } from './types.js';

/** The browser carrier: a host-only, Secure, HttpOnly cookie no other host can set or read. */
export const DEVICE_COOKIE = '__Host-jellypass_device';
/** The cookieless carrier: a device secret, asked for explicitly, sent in this header. Never in a URL. */
export const DEVICE_HEADER = 'x-jellypass-device';
/** Every device secret looks like this, so one that ends up in a URL is recognised and refused. */
export const DEVICE_SECRET_PATTERN = /jpd_[A-Za-z0-9_-]{43}/;
const DEVICE_SECRET_EXACT = /^jpd_[A-Za-z0-9_-]{43}$/;

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 256;
/** The scrypt parameters a new password is hashed with (about 32 MiB and some 50-100 ms on a small server). */
const DEFAULT_SCRYPT = { N: 2 ** 15, r: 8, p: 1, keyLength: 32 };
/** Most scrypt derivations at once, and most waiting for one; past that an unlock is refused as busy. */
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
const MAX_WAITING_PER_HOUSEHOLD = 16;
const MAX_WAITING = 256;
const KNOWN_NETWORK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_KNOWN_NETWORKS = 64;
/** The least time a refused unlock takes, so its timing does not tell why. */
const DEFAULT_UNLOCK_FAILURE_DELAY_MS = 1000;

/** Revoking a token at Jellyfin: first retry after this, doubling up to the max, given up after GIVE_UP. */
const REVOKE_FIRST_RETRY_MS = 5_000;
const REVOKE_MAX_RETRY_MS = 30 * 60 * 1000;
const REVOKE_GIVE_UP_MS = 7 * 24 * 60 * 60 * 1000;
/** A profile's own sign-out is relayed to Jellyfin; JellyPass's own revocation of it waits this long, in case it was. */
const SIGN_OUT_REVOKE_DELAY_MS = 2_000;
const MAX_REVOCATIONS = 10_000;

export type LoginErrorCode = 'household_not_found' | 'password_invalid' | 'household_password_not_set' | 'household_sign_in_required_on' | 'device_not_found';

/** A refused admin change, with a stable code (see server.ts). */
export class HouseholdLoginError extends Error {
  public constructor(message: string, public readonly code: LoginErrorCode, public readonly status: number) {
    super(message);
  }
}

/** What revoking a token at Jellyfin needs: by its own value (POST /Sessions/Logout) or by its DeviceId (DELETE /Devices). */
export interface TokenRevoker {
  /** True when Jellyfin signed the token out, false when it did not know it; throws when Jellyfin could not say. */
  logout(token: string): Promise<boolean>;
  /** True when Jellyfin deleted the device, false when it had none; throws when Jellyfin could not say. */
  deleteDevice(deviceId: string): Promise<boolean>;
  /**
   * Whether Jellyfin still accepts the token (true), refuses it (false), or could not say (throws). When given, a token
   * Jellyfin said it signed out is checked once more, and one it still accepts is revoked again later.
   */
  tokenWorks?(token: string): Promise<boolean>;
}

/** What HouseholdLogin needs of the state store (GrantStore). */
export interface HouseholdLoginStore {
  getHouseholdLogins(): Readonly<Record<string, Readonly<HouseholdLoginState>>>;
  setHouseholdLogin(groupId: string, value: HouseholdLoginState | undefined, options?: { revoke?: PendingTokenRevocation[] }): Promise<void>;
  getLoginRevocations(): PendingTokenRevocation[];
  setLoginRevocations(list: PendingTokenRevocation[]): Promise<void>;
}

export interface HouseholdLoginOptions {
  store: HouseholdLoginStore;
  jellyfin: TokenRevoker;
  /** The household's members now, or undefined for a household that does not exist. */
  memberIds: (householdId: string) => readonly string[] | undefined;
  /** Every address (origin) of the household now. */
  addresses: (householdId: string) => readonly string[];
  now?: () => number;
  /** scrypt parameters for new passwords (tests use cheaper ones). */
  scrypt?: { N: number; r: number; p: number; keyLength: number };
  unlockFailureDelayMs?: number;
  unlockDelayStepMs?: number;
  unlockDelayMaxMs?: number;
  /** Revocation retry schedule, in milliseconds (tests shorten it). */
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

export interface HouseholdLoginView {
  required: boolean;
  passwordSet: boolean;
  passwordChangedAt: string | null;
  devices: DeviceView[];
}

/** Why device sessions ended, for the log (never with a name, secret or token). */
type EndReason = 'device_sign_out' | 'admin_sign_out' | 'admin_sign_out_all' | 'password_changed' | 'password_cleared' | 'evicted'
  | 'expired' | 'address_removed' | 'household_deleted';

export class HouseholdLogin {
  readonly #store: HouseholdLoginStore;
  readonly #jellyfin: TokenRevoker;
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
  /** Tokens' own values, by hash, once seen (in memory only): revoking by value is exact, by DeviceId is not. */
  readonly #plain = new Map<string, string>();
  /** What closes each recorded token's open WebSockets and streams (see track). */
  readonly #closers = new Map<string, Set<() => void>>();
  /** Each session's last use in memory (milliseconds), written to the store at most every LAST_SEEN_WRITE_MS. */
  readonly #lastSeen = new Map<string, number>();
  #lastSeenWrite: NodeJS.Timeout | undefined;
  #revokeTimer: NodeJS.Timeout | undefined;
  #revoking = false;
  #closed = false;
  readonly #hashing = new Slots(HASH_SLOTS, HASH_QUEUE);
  /** The administrator's own hashing, apart from unlocks: a flood of unlock attempts never blocks a password change. */
  readonly #adminHashing = new Slots(1, 4);
  readonly #unlocks = new AttemptCounter({ windowMs: UNLOCK_WINDOW_MS, maxKeys: MAX_UNLOCK_CLIENTS });
  readonly #householdFailures = new AttemptCounter({ windowMs: HOUSEHOLD_FAILURE_WINDOW_MS, maxKeys: MAX_UNLOCK_CLIENTS });
  readonly #householdNetworkFailures = new AttemptCounter({ windowMs: HOUSEHOLD_FAILURE_WINDOW_MS, maxKeys: MAX_UNLOCK_CLIENTS });
  readonly #waiting = new WaitingPlaces({ perKey: MAX_WAITING_PER_HOUSEHOLD, total: MAX_WAITING });
  readonly #knownNetworks: KnownNetworks;

  public constructor(options: HouseholdLoginOptions) {
    this.#store = options.store;
    this.#jellyfin = options.jellyfin;
    this.#memberIds = options.memberIds;
    this.#addresses = options.addresses;
    this.#now = options.now ?? Date.now;
    this.#scrypt = options.scrypt ?? DEFAULT_SCRYPT;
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

  /** Stops the timers and writes what is still only in memory. */
  public async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#revokeTimer);
    clearTimeout(this.#lastSeenWrite);
    await this.#serialized(() => this.#writeLastSeen()).catch(() => undefined);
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

  /** Keeps a recorded token's own value in memory, to revoke it exactly later. */
  public learnToken(hash: string, token: string): void {
    this.#index();
    if (this.#byToken.has(hash) && !this.#plain.has(hash)) this.#plain.set(hash, token);
  }

  /** Notes that a household's member used it from this network (its unlocks there never wait). */
  public seen(householdId: string, network: string): void {
    this.#knownNetworks.add(householdId, network);
  }

  /**
   * Records a token a household sign-in just issued to a device session. False when the session ended meanwhile, or the
   * household no longer requires household sign-in: the caller then revokes the token and refuses the sign-in.
   */
  public recordToken(householdId: string, sessionId: string, input: { token: string; userId: string; deviceId: string }): Promise<boolean> {
    const hash = tokenHash(input.token);
    return this.#serialized(async () => {
      const login = this.#login(householdId);
      const stored = login?.sessions[sessionId];
      if (!login?.required || !stored || !this.#alive(sessionId, stored)) return false;
      const tokens: Record<string, HouseholdMintedToken> = { ...stored.tokens, [hash]: { userId: input.userId, deviceId: clean(input.deviceId, 256), mintedAt: this.#iso() } };
      const revoke: PendingTokenRevocation[] = [];
      const ordered = Object.entries(tokens).sort(([, a], [, b]) => a.mintedAt.localeCompare(b.mintedAt));
      while (ordered.length > MAX_TOKENS_PER_SESSION) {
        const [oldHash, old] = ordered.shift() as [string, HouseholdMintedToken];
        delete tokens[oldHash];
        revoke.push(this.#revocation(oldHash, householdId, old.deviceId, 0));
      }
      const next = { ...login, sessions: { ...login.sessions, [sessionId]: { ...stored, tokens } } };
      this.#plain.set(hash, input.token);
      try {
        await this.#store.setHouseholdLogin(householdId, cloneLogin(next), { revoke });
      } catch (error) {
        this.#plain.delete(hash);
        throw error;
      }
      this.#closeTokens(revoke.map((entry) => entry.tokenHash));
      if (revoke.length) this.#scheduleRevocations(0);
      return true;
    });
  }

  /**
   * A profile signed out through the household's address (POST /Sessions/Logout with a recorded token): the token is
   * refused from now on, its connections closed, and it is revoked at Jellyfin too, shortly after the relayed sign-out.
   */
  public forgetToken(householdId: string, hash: string, token?: string): Promise<void> {
    this.#index();
    if (token && this.#byToken.has(hash)) this.#plain.set(hash, token);
    return this.#serialized(async () => {
      const entry = this.#byToken.get(hash);
      const login = this.#login(householdId);
      const stored = entry && entry.householdId === householdId ? login?.sessions[entry.sessionId] : undefined;
      const record = stored?.tokens[hash];
      if (!login || !entry || !stored || !record) return;
      const { [hash]: _, ...tokens } = stored.tokens;
      const next = { ...login, sessions: { ...login.sessions, [entry.sessionId]: { ...stored, tokens } } };
      await this.#store.setHouseholdLogin(householdId, cloneLogin(next), { revoke: [this.#revocation(hash, householdId, record.deviceId, this.#signOutDelayMs)] });
      this.#closeTokens([hash]);
      this.#scheduleRevocations(this.#signOutDelayMs);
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
   * `network` is the client's network (see clientNetwork), for the unlock limits; `left` aborts when the client leaves.
   */
  public async unlock(householdId: string, origin: string, input: { password: unknown; carrier: 'cookie' | 'device'; label: string; network: string; signal?: AbortSignal }): Promise<UnlockResult> {
    const started = performance.now();
    if (this.#unlocks.attempts(input.network) >= MAX_UNLOCKS_PER_NETWORK) {
      return { status: 'limited', retryAfterSeconds: Math.max(1, Math.ceil(this.#unlocks.resetsIn(input.network) / 1000)) };
    }
    this.#unlocks.increment(input.network);
    const householdKey = householdId;
    const networkKey = `${input.network}\u0000${householdId}`;
    const refuse = async (status: 'invalid_password' | 'not_set_up'): Promise<UnlockResult> => {
      if (status === 'invalid_password') {
        this.#householdFailures.increment(householdKey);
        this.#householdNetworkFailures.increment(networkKey);
      }
      await atLeastSince(started, waited + this.#unlockFailureDelayMs);
      return { status };
    };
    let waited = 0;
    const failures = this.#householdFailures.attempts(householdKey) - this.#householdNetworkFailures.attempts(networkKey);
    if (!this.#knownNetworks.has(householdId, input.network) && failures >= HOUSEHOLD_FAILURES_BEFORE_DELAY) {
      waited = Math.min(this.#unlockDelayMaxMs, this.#unlockDelayStepMs * 2 ** Math.min(failures - HOUSEHOLD_FAILURES_BEFORE_DELAY, 30));
      const leave = this.#waiting.take(householdKey);
      if (!leave) return { status: 'limited', retryAfterSeconds: Math.max(1, Math.ceil(waited / 1000)) };
      try {
        await delay(waited, undefined, input.signal ? { signal: input.signal } : {});
      } catch {
        return { status: 'busy' };
      } finally {
        leave();
      }
    }
    const login = this.#login(householdId);
    if (!login?.password) return refuse('not_set_up');
    if (typeof input.password !== 'string' || input.password.length === 0 || input.password.length > MAX_PASSWORD_LENGTH) return refuse('invalid_password');
    const stored = login.password;
    let matches: boolean;
    try {
      matches = await this.#hashing.run(() => verifyPassword(input.password as string, stored));
    } catch (error) {
      if (error instanceof SlotsFullError) return { status: 'busy' };
      throw error;
    }
    if (!matches) return refuse('invalid_password');
    if (input.signal?.aborted) return { status: 'busy' };
    this.#householdNetworkFailures.delete(networkKey);
    this.#knownNetworks.add(householdId, input.network);
    const secret = `jpd_${randomBytes(32).toString('base64url')}`;
    const session = await this.#serialized(async () => {
      const current = this.#login(householdId);
      // The password was changed while this one was checked: it no longer unlocks anything.
      if (!current?.password || current.password.hash !== stored.hash) return undefined;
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
      const sessions: Record<string, HouseholdDeviceSession> = { ...current.sessions, [id]: created };
      const revoke: PendingTokenRevocation[] = [];
      const ended: string[] = [];
      const byUse = Object.entries(sessions).filter(([key]) => key !== id).sort(([a, left], [b, right]) => this.#used(a, left) - this.#used(b, right));
      while (Object.keys(sessions).length > MAX_SESSIONS_PER_HOUSEHOLD) {
        const [oldId, old] = byUse.shift() as [string, HouseholdDeviceSession];
        delete sessions[oldId];
        ended.push(oldId);
        for (const [hash, token] of Object.entries(old.tokens)) revoke.push(this.#revocation(hash, householdId, token.deviceId, 0));
      }
      await this.#store.setHouseholdLogin(householdId, cloneLogin({ ...current, sessions }), { revoke });
      this.#lastSeen.set(id, now);
      this.#closeTokens(revoke.map((entry) => entry.tokenHash));
      if (ended.length) log('household device sessions ended', { householdId, reason: 'evicted', sessions: ended.length, tokens: revoke.length });
      if (revoke.length) this.#scheduleRevocations(0);
      log('household device unlocked', { householdId, carrier: input.carrier });
      return this.#view(id, created);
    });
    if (!session) return refuse('invalid_password');
    return { status: 'unlocked', secret, session };
  }

  /** The device session itself, as the device sees it (GET .../device): never its secret or tokens. */
  public device(householdId: string, sessionId: string): DeviceView | undefined {
    const stored = this.#stored(householdId, sessionId);
    return stored && this.#alive(sessionId, stored) ? this.#view(sessionId, stored) : undefined;
  }

  /** Ends one device session (the device's own sign-out, or the administrator's). */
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
    return { required: login?.required === true, passwordSet: login?.password !== undefined, passwordChangedAt: login?.passwordChangedAt ?? null, devices };
  }

  /** Sets or resets the household password: every device session of the household ends. */
  public async setPassword(householdId: string, password: unknown): Promise<HouseholdLoginView> {
    this.#requireHousehold(householdId);
    if (typeof password !== 'string') throw new HouseholdLoginError('password must be a string', 'password_invalid', 400);
    const normalized = password.normalize('NFC');
    if ([...normalized].length < MIN_PASSWORD_LENGTH || [...normalized].length > MAX_PASSWORD_LENGTH) {
      throw new HouseholdLoginError(`password must be ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters`, 'password_invalid', 400);
    }
    if (/[\u0000-\u001f\u007f]/.test(normalized)) throw new HouseholdLoginError('password must not contain control characters', 'password_invalid', 400);
    const hash = await this.#adminHashing.run(() => hashPassword(normalized, this.#scrypt)).catch((error: unknown) => {
      if (error instanceof SlotsFullError) throw new Error('too many household passwords are being checked; try again');
      throw error;
    });
    await this.#serialized(async () => {
      const current = this.#login(householdId) ?? { required: false, sessions: {} };
      const ended = Object.keys(current.sessions);
      const revoke = this.#revocationsFor(householdId, current, ended);
      await this.#store.setHouseholdLogin(householdId, cloneLogin({ required: current.required, password: hash, passwordChangedAt: this.#iso(), sessions: {} }), { revoke });
      this.#afterEnd(householdId, ended, revoke, 'password_changed');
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
      await this.#store.setHouseholdLogin(householdId, undefined, { revoke });
      this.#afterEnd(householdId, ended, revoke, 'password_cleared');
      log('household password cleared', { householdId });
    });
    return this.view(householdId);
  }

  /**
   * Turns "Require household sign-in" on (refused without a password) or off. Either way no token issued before is
   * recorded any more: turned on, every token issued before is refused (devices sign in to their profiles afresh);
   * turned off, the household's address works as without household sign-in, and those tokens with it.
   */
  public async setRequired(householdId: string, required: boolean): Promise<HouseholdLoginView> {
    this.#requireHousehold(householdId);
    await this.#serialized(async () => {
      const current = this.#login(householdId) ?? { required: false, sessions: {} };
      if (required && !current.password) throw new HouseholdLoginError('set a household password before requiring household sign-in', 'household_password_not_set', 409);
      if (current.required === required) return;
      const dropped = Object.values(current.sessions).flatMap((session) => Object.keys(session.tokens));
      const sessions = Object.fromEntries(Object.entries(current.sessions).map(([id, session]) => [id, { ...session, tokens: {} }]));
      await this.#store.setHouseholdLogin(householdId, cloneLogin({ ...current, required, sessions }));
      for (const hash of dropped) this.#plain.delete(hash);
      this.#closeTokens(dropped);
      log('household sign-in requirement changed', { householdId, required });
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
      await this.#endSessions(householdId, sessionId === undefined ? Object.keys(current.sessions) : [sessionId], sessionId === undefined ? 'admin_sign_out_all' : 'admin_sign_out');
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
            revoke.push(this.#revocation(hash, householdId, token.deviceId, 0));
            return false;
          }));
          return [id, { ...session, tokens }];
        }));
        if (!revoke.length) continue;
        await this.#store.setHouseholdLogin(householdId, cloneLogin({ ...after, sessions }), { revoke });
        this.#closeTokens(revoke.map((entry) => entry.tokenHash));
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
    for (const hash of this.#plain.keys()) if (!this.#byToken.has(hash) && !this.#pendingRevocation(hash)) this.#plain.delete(hash);
  }

  #pendingRevocation(hash: string): boolean {
    return this.#store.getLoginRevocations().some((entry) => entry.tokenHash === hash);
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
        log('household device last use could not be saved', { error: error instanceof Error ? error.message : String(error) }, 'warn');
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
        changed = true;
        const expires = Math.min(Date.parse(session.createdAt) + MAX_SESSION_AGE_MS, seen + SESSION_IDLE_MS);
        return [id, { ...session, lastSeenAt: new Date(seen).toISOString(), expiresAt: new Date(expires).toISOString() }];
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
    await this.#store.setHouseholdLogin(householdId, cloneLogin({ ...current, sessions }), { revoke });
    this.#afterEnd(householdId, ids, revoke, reason);
  }

  #revocationsFor(householdId: string, login: Readonly<HouseholdLoginState>, ids: readonly string[]): PendingTokenRevocation[] {
    return ids.flatMap((id) => Object.entries(login.sessions[id]?.tokens ?? {}).map(([hash, token]) => this.#revocation(hash, householdId, token.deviceId, 0)));
  }

  #afterEnd(householdId: string, ids: readonly string[], revoke: readonly PendingTokenRevocation[], reason: EndReason): void {
    for (const id of ids) this.#lastSeen.delete(id);
    this.#closeTokens(revoke.map((entry) => entry.tokenHash));
    if (ids.length) log('household device sessions ended', { householdId, reason, sessions: ids.length, tokens: revoke.length });
    if (revoke.length) this.#scheduleRevocations(0);
  }

  #revocation(hash: string, householdId: string, deviceId: string, afterMs: number): PendingTokenRevocation {
    const now = this.#now();
    return { tokenHash: hash, householdId, deviceId, since: new Date(now).toISOString(), attempts: 0, nextAt: new Date(now + afterMs).toISOString() };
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
   * Revokes every due token at Jellyfin: by its own value when it is known (exact), else by the DeviceId it signed in
   * with (DELETE /Devices), unless a token still recorded uses that DeviceId too (that would sign it out as well; the
   * token is refused on the household's address all the same). One Jellyfin could not answer is retried later.
   */
  async #revokeDue(): Promise<void> {
    if (this.#revoking || this.#closed) return;
    this.#revoking = true;
    try {
      this.#index();
      const now = this.#now();
      const due = this.#store.getLoginRevocations().filter((entry) => Date.parse(entry.nextAt) <= now);
      const outcomes = new Map<string, 'done' | 'retry' | 'gave_up'>();
      for (const entry of due) {
        if (this.#byToken.has(entry.tokenHash)) {
          // Recorded again (it cannot be, but if so it is live): nothing to revoke.
          outcomes.set(entry.tokenHash, 'done');
          continue;
        }
        const token = this.#plain.get(entry.tokenHash);
        try {
          if (token) {
            // Jellyfin has been seen to say it signed a token out and keep accepting it: check, and try again if so.
            if (await this.#jellyfin.logout(token) && await this.#jellyfin.tokenWorks?.(token)) throw new Error('Jellyfin still accepts the token it signed out');
          } else if (!this.#deviceInUse(entry.householdId, entry.deviceId)) await this.#jellyfin.deleteDevice(entry.deviceId);
          else log('household sign-in token left to Jellyfin', { householdId: entry.householdId, reason: 'device_in_use' }, 'warn');
          outcomes.set(entry.tokenHash, 'done');
        } catch (error) {
          const giveUp = now - Date.parse(entry.since) >= this.#revokeGiveUpMs;
          outcomes.set(entry.tokenHash, giveUp ? 'gave_up' : 'retry');
          log(giveUp ? 'household sign-in token revocation given up' : 'household sign-in token revocation failed; retrying', {
            householdId: entry.householdId,
            attempts: entry.attempts + 1,
            error: error instanceof Error ? error.message : String(error),
          }, 'warn');
        }
      }
      if (outcomes.size) {
        await this.#serialized(async () => {
          const later = this.#now();
          const next = this.#store.getLoginRevocations().flatMap((entry) => {
            const outcome = outcomes.get(entry.tokenHash);
            if (outcome === 'done' || outcome === 'gave_up') return [];
            if (outcome !== 'retry') return [entry];
            const wait = Math.min(this.#revokeMaxMs, this.#revokeFirstMs * 2 ** Math.min(entry.attempts, 20));
            return [{ ...entry, attempts: entry.attempts + 1, nextAt: new Date(later + wait).toISOString() }];
          }).slice(-MAX_REVOCATIONS);
          await this.#store.setLoginRevocations(next);
          for (const [hash, outcome] of outcomes) if (outcome !== 'retry') this.#plain.delete(hash);
        });
      }
    } catch (error) {
      log('household sign-in revocations could not be saved', { error: error instanceof Error ? error.message : String(error) }, 'warn');
    } finally {
      this.#revoking = false;
    }
    const pending = this.#store.getLoginRevocations();
    if (pending.length && !this.#closed) {
      const soonest = Math.min(...pending.map((entry) => Date.parse(entry.nextAt)));
      this.#scheduleRevocations(Math.max(50, soonest - this.#now()));
    }
  }

  /** Whether a token still recorded for the household signed in with this DeviceId. */
  #deviceInUse(householdId: string, deviceId: string): boolean {
    const login = this.#login(householdId);
    return Object.values(login?.sessions ?? {}).some((session) => Object.values(session.tokens).some((token) => token.deviceId === deviceId));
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

  #iso(): string {
    return new Date(this.#now()).toISOString();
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
  const options: ScryptOptions = { N: parameters.N, r: parameters.r, p: parameters.p, maxmem: 256 * parameters.N * parameters.r * parameters.p };
  return new Promise((resolve, reject) => {
    scrypt(password, salt, parameters.keyLength, options, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

class SlotsFullError extends Error {}

/** At most `size` tasks at once, and at most `queue` waiting; past that a task is refused (SlotsFullError). */
class Slots {
  #running = 0;
  readonly #waiting: Array<() => void> = [];

  public constructor(private readonly size: number, private readonly queue: number) {}

  public async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.#running >= this.size) {
      if (this.#waiting.length >= this.queue) throw new SlotsFullError('busy');
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    } else {
      this.#running += 1;
    }
    try {
      return await task();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#running -= 1;
    }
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

function log(message: string, fields: Record<string, unknown>, level: 'info' | 'warn' = 'info'): void {
  const line = JSON.stringify({ level, message, ...fields });
  if (level === 'warn') console.warn(line);
  else console.info(line);
}
