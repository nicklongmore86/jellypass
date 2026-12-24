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
 * Three rules hold every path, each enforced in one place:
 *
 * - Granting (#authorize): every unlock and every profile sign-in is decided in the same serialized step that records
 *   it, against the state then: the household exists, the address is still one of its own, nothing household-wide
 *   changed since the attempt began (its generation, see begin), the switch is as it was, the device session is live,
 *   the profile is still a member and within the device's Kids scope, and the token key is usable. An attempt that
 *   waited (for hashing, for Jellyfin) and finds anything changed grants nothing.
 * - Ending (#endAccess, then #report): every change that ends access (a device's or every device's sign-out, a password
 *   change, the switch either way, a member removed, a household deleted, an address removed, a session expired, a
 *   profile's sign-out, a token evicted) is applied in memory first, so it is refused at once; then every connection no
 *   longer authorized is closed (#sweep), its tokens are queued for revocation in the same write and the revocation
 *   worker is started. When the write fails the change stays in effect, the tokens are signed out at Jellyfin at once,
 *   the write is retried until it succeeds, and the caller is told what was and was not done (`not_saved`).
 * - Queued means refused (revoking): a token queued for revocation is refused by the household gateway on every request,
 *   whatever the household's switch, until Jellyfin confirmed it signed it out.
 */
import { createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { AttemptCounter, KnownNetworks } from './rate-limit.js';
import { StateNotSavedError } from './state-not-saved.js';
import { TokenVault, type SealedSample } from './token-vault.js';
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
/**
 * The longest the expiry timer waits before it looks again (see #scheduleMaintenance): well under setTimeout's 24.8-day
 * limit, and short enough that a clock moved forward or back is noticed within the hour.
 */
const MAINTENANCE_MS = 60 * 60 * 1000;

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
export const MAX_WAITING = 256;
const KNOWN_NETWORK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_KNOWN_NETWORKS = 64;
/** A device signed out by a change of the whole household is known this long (see HouseholdLoginState.knownDevices). */
const KNOWN_DEVICE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Unlocks a known device's secret may start (in flight or finished, until one succeeds) before it is no longer known. */
const KNOWN_DEVICE_ATTEMPTS = 3;
/** The least time a refused unlock takes, so its timing does not tell why. */
const DEFAULT_UNLOCK_FAILURE_DELAY_MS = 1000;

/** Revoking a token at Jellyfin: first retry after this, doubling up to the max; marked failed (still retried) after GIVE_UP. */
const REVOKE_FIRST_RETRY_MS = 5_000;
const REVOKE_MAX_RETRY_MS = 30 * 60 * 1000;
const REVOKE_GIVE_UP_MS = 7 * 24 * 60 * 60 * 1000;
/** A profile's own sign-out is relayed to Jellyfin; JellyPass's own revocation of it waits this long, in case it was. */
const SIGN_OUT_REVOKE_DELAY_MS = 2_000;
/**
 * Tokens kept in all, live and queued (store.ts MAX_LOGIN_TOKENS): no new one is issued within ISSUE_RESERVE of it, so a
 * sign-in Jellyfin already answered can always be queued for revocation when it is refused.
 */
const MAX_LOGIN_TOKENS = 10_000;
const ISSUE_RESERVE = 100;
/** A failed write is retried after this at most. */
const MAX_FLUSH_RETRY_MS = 60_000;
/** A faulted token key is looked for again at most this often on demand (and at every maintenance). */
const KEY_RECHECK_MS = 5_000;
/** Most revocations sent to Jellyfin at once. */
const REVOKE_CONCURRENCY = 8;
/** How long an answer to a change that could not be saved waits for Jellyfin to confirm its sign-outs (see #report). */
const REPORT_DEADLINE_MS = 10_000;

export type LoginErrorCode = 'household_not_found' | 'password_invalid' | 'household_password_not_set' | 'household_sign_in_required_on' | 'device_not_found'
  | 'not_saved' | 'sign_in_unavailable' | 'token_key_unavailable' | 'token_key_not_lost';

/** What a change that could not be saved did all the same (see HouseholdLogin #report). */
export interface NotSavedDetails {
  saved: false;
  /** Tokens the change ended. */
  tokens: number;
  /** Of them, those Jellyfin confirmed it signed out before the answer. */
  revokedAtJellyfin: number;
}

/** A refused admin change, with a stable code (see server.ts). */
export class HouseholdLoginError extends Error {
  public constructor(message: string, public readonly code: LoginErrorCode, public readonly status: number, public readonly details?: NotSavedDetails) {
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
  /**
   * Applies the change in memory, then writes it. A write that fails rejects with StateNotSavedError and leaves the
   * change applied (see flush); any other rejection means nothing changed.
   */
  setHouseholdLogin(groupId: string, value: HouseholdLoginState | undefined, options?: { revoke?: PendingTokenRevocation[] }): Promise<void>;
  /** Several households' sign-in, the queue and the key identifier as one change in one write (`write: false`: in memory only). */
  setHouseholdLogins(changes: Readonly<Record<string, HouseholdLoginState | undefined>>, options?: { revoke?: PendingTokenRevocation[]; queue?: PendingTokenRevocation[]; keyId?: string; write?: boolean }): Promise<void>;
  /** Tells the listener of every change that may end access (members, households, addresses) when it is applied in memory. */
  onAccessChange?(listener: (change: { households: readonly string[]; ended: readonly string[] }) => void): void;
  getLoginRevocations(): PendingTokenRevocation[];
  setLoginRevocations(list: PendingTokenRevocation[]): Promise<void>;
  /** The hashes of the queued tokens, the same set until the queue changes. */
  queuedTokenHashes(): ReadonlySet<string>;
  /** Tokens kept now, live and queued. */
  loginTokenCount(): number;
  getLoginKeyId(): string | undefined;
  setLoginKeyId(id: string): Promise<void>;
  /** Writes what is in memory (after a failed write). */
  flush(): Promise<void>;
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
  /** The longest the expiry timer waits before it looks again (tests shorten it); MAINTENANCE_MS by default. */
  maintenanceMs?: number;
  /** How long a change that could not be saved waits for Jellyfin's sign-outs before it answers; REPORT_DEADLINE_MS by default. */
  reportDeadlineMs?: number;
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

/**
 * What an unlock or a profile sign-in began under (see begin): checked again, unchanged, before anything is granted
 * (#authorize). In memory only: nothing in flight survives a restart.
 */
export interface Attempt {
  readonly householdId: string;
  readonly origin: string;
  /** The household's own generation (raised by every change of the whole household and of its addresses). */
  readonly generation: number;
  readonly required: boolean;
}

/** How a profile sign-in's commit ended (see commitSignIn). */
export type SignInOutcome =
  /** Recorded against the device session: hand the token out. */
  | 'recorded'
  /** The switch was off when it began and is off now: hand the token out, nothing recorded. */
  | 'pass'
  /** The profile is not a member now, or is outside the device's Kids scope: refuse (and revoke the token). */
  | 'not_member'
  /** The household, its address, its switch or the device session changed meanwhile: refuse (and revoke the token). */
  | 'changed'
  /** No token can be recorded now (token key unusable, or too many tokens kept): refuse (and revoke the token). */
  | 'unavailable';

/** A connection the household gateway serves, as it was authorized (see track). */
export interface TrackedConnection {
  householdId: string;
  /** The household address it came in on. */
  origin: string;
  /** The device session it was let in on, if any. */
  sessionId?: string;
  /**
   * The tokens (hashes) it carries: under the switch, the recorded ones that let it in; with the switch off, every one it
   * presents, watched only (any of them queued for revocation closes it; its authorization is main's, unchanged).
   */
  tokens: readonly string[];
  /** Whether the household required household sign-in when it was let in. */
  required: boolean;
}

export type UnlockResult =
  | { status: 'unlocked'; secret: string; session: DeviceView }
  | { status: 'invalid_password' | 'not_set_up' }
  /** The household changed while the password was checked (every device signed out, the password changed, the switch, an address): try again. */
  | { status: 'changed' }
  /** The household requires household sign-in and its token key is unusable: nothing could sign in after it. */
  | { status: 'unavailable' }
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

/** The token key as the administrator sees it (GET /v1/household-login). */
export interface TokenKeyStatus {
  available: boolean;
  /** Why it is unusable: the key file is missing, unreadable, damaged, or holds another key. */
  fault?: 'missing' | 'unreadable' | 'malformed' | 'mismatch';
  detail?: string;
  /** Whether the administrator may reset it (POST /v1/household-login/token-key/reset): only a faulted key file. */
  resettable: boolean;
}

/** A token the administrator must sign out at Jellyfin another way (its key was lost): never the token itself. */
export interface UnrevokableToken {
  householdId: string;
  userId?: string;
  deviceId?: string;
  since: string;
}

export interface HouseholdLoginView {
  required: boolean;
  passwordSet: boolean;
  passwordChangedAt: string | null;
  devices: DeviceView[];
  revocations: RevocationSummary;
  /** Whether the token key is usable, and why not (shared by every household; see tokenKey). */
  tokenKey: { available: boolean; fault?: TokenKeyStatus['fault'] };
}

/** Why device sessions ended, for the log (never with a name, secret or token). */
type EndReason = 'device_sign_out' | 'admin_sign_out' | 'admin_sign_out_all' | 'password_changed' | 'password_cleared' | 'evicted'
  | 'expired' | 'address_removed' | 'replaced' | 'member_removed' | 'profile_sign_out' | 'switch_on' | 'switch_off' | 'key_reset';

/** One change that ends access, for #endAccess. */
interface AccessEnd {
  householdId: string;
  /** The household's sign-in after it. */
  next: HouseholdLoginState | undefined;
  /** The tokens it ends, queued for revocation in the same write. */
  revoke: PendingTokenRevocation[];
  /** The sessions it ends (for the log, and to forget their last use). */
  sessions?: readonly string[];
  reason: EndReason;
  /** A change of the whole household: attempts begun before it grant nothing (see begin). */
  householdWide?: boolean;
}

/** What #endAccess did: the tokens it ended, and the write's failure when it could not be saved. */
interface AccessEnded {
  hashes: readonly string[];
  unsaved?: unknown;
}

/** What the device secrets an unlock carries say about it (see #presentedDevices). */
interface PresentedDevices {
  /** The hashes of the well-formed device secrets it carries. */
  hashes: string[];
  /** The secret hash it is known by (a live session's, or a recently signed-out device's), when it is known. */
  known: string | undefined;
}

type RevokeOutcome = { kind: 'done' } | { kind: 'retry'; failed?: PendingTokenRevocation['failed'] };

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
  readonly #maintenanceMs: number;
  readonly #reportDeadlineMs: number;
  /** accessChanged calls in progress (see #onAccessChange). */
  #changing = 0;
  /** Every change to the stored state, one at a time, so none reads a state another is about to replace. */
  #chain: Promise<unknown> = Promise.resolve();
  /** The index below was built from this snapshot of the store; rebuilt whenever the store hands out another. */
  #indexed: Readonly<Record<string, Readonly<HouseholdLoginState>>> | undefined;
  readonly #bySecret = new Map<string, { householdId: string; sessionId: string }>();
  readonly #byToken = new Map<string, { householdId: string; sessionId: string }>();
  /** Every connection the household gateway serves on a household address, with what closes it (see track and #sweep). */
  readonly #connections = new Map<TrackedConnection, () => void>();
  /** Each session's last use in memory (milliseconds), written to the store at most every LAST_SEEN_WRITE_MS. */
  readonly #lastSeen = new Map<string, number>();
  /** Each household's generation (in memory): raised by every change of the whole household (see begin). */
  readonly #generations = new Map<string, number>();
  #lastSeenWrite: NodeJS.Timeout | undefined;
  #revokeTimer: NodeJS.Timeout | undefined;
  #flushTimer: NodeJS.Timeout | undefined;
  #maintenanceTimer: NodeJS.Timeout | undefined;
  #maintenanceAt = 0;
  #flushWait = 0;
  #revoking = false;
  #closed = false;
  /** The token key's load (see #ready), and when a faulted key was last looked for. */
  #keyLoad: Promise<void> | undefined;
  #keyCheckedAt = 0;
  readonly #hashing = new FairSlots(HASH_SLOTS, HASH_QUEUE);
  /** The administrator's own hashing, apart from unlocks: a flood of unlock attempts never blocks a password change. */
  readonly #adminHashing = new FairSlots(1, 4);
  readonly #unlocks = new AttemptCounter({ windowMs: UNLOCK_WINDOW_MS, maxKeys: MAX_UNLOCK_CLIENTS });
  readonly #householdFailures = new AttemptCounter({ windowMs: HOUSEHOLD_FAILURE_WINDOW_MS, maxKeys: MAX_UNLOCK_CLIENTS });
  readonly #householdNetworkFailures = new AttemptCounter({ windowMs: HOUSEHOLD_FAILURE_WINDOW_MS, maxKeys: MAX_UNLOCK_CLIENTS });
  /** Unlocks begun with each known device secret (hash), in flight or finished, until one succeeds: one shared limit. */
  readonly #deviceAttempts = new AttemptCounter({ windowMs: KNOWN_DEVICE_TTL_MS, maxKeys: MAX_UNLOCK_CLIENTS });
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
    this.#maintenanceMs = Math.min(options.maintenanceMs ?? MAINTENANCE_MS, MAINTENANCE_MS);
    this.#reportDeadlineMs = options.reportDeadlineMs ?? REPORT_DEADLINE_MS;
    this.#knownNetworks = new KnownNetworks({ perHousehold: MAX_KNOWN_NETWORKS, ttlMs: KNOWN_NETWORK_TTL_MS, now: this.#now });
    // R4: the store tells of a member removed, a household deleted or an address changed the moment it is applied.
    options.store.onAccessChange?.((change) => this.#onAccessChange(change));
  }

  /**
   * Loads the token key, ends what changed while JellyPass was stopped (expired sessions, removed members or addresses),
   * starts revoking what is due, and starts the expiry timer.
   */
  public async start(): Promise<void> {
    // The key is read at start only when the state needs it; otherwise it is created when household sign-in first does.
    if (this.#keyNeeded()) await this.#ready();
    await this.reconcile().catch((error: unknown) => log('household sign-in could not be reconciled at start', { error: errorText(error) }, 'warn'));
    this.#scheduleRevocations(0);
    this.#scheduleMaintenance();
  }

  /** Stops the timers and writes what is still only in memory (a last try, when a write failed before). */
  public async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#revokeTimer);
    clearTimeout(this.#lastSeenWrite);
    clearTimeout(this.#maintenanceTimer);
    // A key load still running finishes first (it may record the key identifier), so nothing is written after close.
    await this.#keyLoad?.catch(() => undefined);
    const unsaved = this.#flushTimer !== undefined;
    clearTimeout(this.#flushTimer);
    this.#flushTimer = undefined;
    await this.#serialized(async () => {
      // One write: the last uses (which saves everything in memory), or what an earlier write failed to save.
      if (!await this.#writeLastSeen() && unsaved) await this.#store.flush();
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
   * Whether a token (its hash, see tokenHash) is queued for revocation: the household gateway refuses it on every
   * request, whatever the household's switch, until Jellyfin confirmed it signed it out.
   */
  public revoking(hash: string): boolean {
    return this.#store.queuedTokenHashes().has(hash);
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
   * Registers a connection the household gateway serves on a household address, as it was let in, with what closes it.
   * It is closed the moment it is no longer authorized (see #sweep): one of its tokens or its session ends, its household
   * is deleted, or the switch is turned on after it was let in without it. Returns what unregisters it.
   */
  public track(connection: TrackedConnection, close: () => void): () => void {
    const entry: TrackedConnection = { ...connection, tokens: [...connection.tokens] };
    this.#connections.set(entry, close);
    return () => {
      this.#connections.delete(entry);
    };
  }

  /** What a profile sign-in or an unlock begins under, taken before it waits for anything (see #authorize). */
  public begin(householdId: string, origin: string): Attempt {
    return {
      householdId,
      origin,
      generation: this.#generations.get(householdId) ?? 0,
      required: this.#login(householdId)?.required === true,
    };
  }

  /**
   * Whether a profile sign-in under this attempt could be recorded at all, asked before Jellyfin is: always for a
   * household that does not require household sign-in; otherwise only while the token key is usable and fewer tokens
   * than the limit are kept.
   */
  public async signInAvailable(attempt: Attempt): Promise<boolean> {
    if (!attempt.required) return true;
    await this.#ready();
    if (!this.#vault.available) await this.#recheckKey();
    return this.#vault.available && this.#store.loginTokenCount() < MAX_LOGIN_TOKENS - ISSUE_RESERVE;
  }

  /**
   * Decides a profile sign-in Jellyfin answered (see #authorize), in the same step that records its token: sealed and
   * recorded against the device session before the client has it, so it works from its first use. Every outcome but
   * `recorded` and `pass` means the caller refuses the sign-in and revokes the token (revokeIssued). `allowed` is the
   * caller's own check of what may have changed meanwhile (the device's Kids scope); `viaToken` is the recorded token
   * (hash) that let the sign-in in when no device secret did, checked again here. A household that did not require
   * household sign-in when it began passes at once, without the queue (R1: its sign-in is main's).
   */
  public async commitSignIn(attempt: Attempt, input: { sessionId?: string | undefined; viaToken?: string | undefined; token: string; userId: string; deviceId: string; allowed?: (() => boolean) | undefined }): Promise<SignInOutcome> {
    if (!attempt.required) return 'pass';
    await this.#ready();
    const hash = tokenHash(input.token);
    // Sealed before the queue (a little CPU): nothing slow runs while it is held.
    const sealed = this.#vault.available ? this.#vault.seal(attempt.householdId, hash, input.token) : undefined;
    let unsaved = false;
    const outcome = await this.#serialized(async (): Promise<SignInOutcome> => {
      const verdict = this.#authorize(attempt, { sessionId: input.sessionId, viaToken: input.viaToken, userId: input.userId, allowed: input.allowed });
      if (verdict !== 'grant') return verdict;
      if (!sealed || this.#byToken.has(hash) || this.revoking(hash)) return sealed ? 'changed' : 'unavailable';
      const householdId = attempt.householdId;
      const login = this.#login(householdId) as Readonly<HouseholdLoginState>;
      const sessionId = input.sessionId as string;
      const stored = login.sessions[sessionId] as Readonly<HouseholdDeviceSession>;
      const minted: HouseholdMintedToken = { userId: input.userId, deviceId: clean(input.deviceId, 256), mintedAt: new Date(Math.max(this.#now(), Date.parse(stored.createdAt))).toISOString(), sealed };
      const tokens: Record<string, HouseholdMintedToken> = { ...stored.tokens, [hash]: minted };
      const revoke: PendingTokenRevocation[] = [];
      const ordered = Object.entries(tokens).sort(([, a], [, b]) => a.mintedAt.localeCompare(b.mintedAt));
      while (ordered.length > MAX_TOKENS_PER_SESSION) {
        const [oldHash, old] = ordered.shift() as [string, HouseholdMintedToken];
        delete tokens[oldHash];
        revoke.push(this.#revocation(oldHash, householdId, 0, old));
      }
      const ended = await this.#endAccess({ householdId, next: cloneLogin({ ...login, sessions: { ...login.sessions, [sessionId]: { ...stored, tokens } } }), revoke, reason: 'evicted' });
      if (ended.unsaved === undefined) return 'recorded';
      // Recorded in memory only: it is not handed out after all (it would be refused after a restart). In memory, with no
      // second write, it moves to the revocation queue (the retried write saves that); the caller revokes it now.
      unsaved = true;
      const current = this.#login(householdId);
      const session = current?.sessions[sessionId];
      if (current && session?.tokens[hash]) {
        const { [hash]: recorded, ...rest } = session.tokens;
        await this.#store.setHouseholdLogins({ [householdId]: cloneLogin({ ...current, sessions: { ...current.sessions, [sessionId]: { ...session, tokens: rest } } }) }, {
          revoke: [this.#revocation(hash, householdId, 0, recorded as HouseholdMintedToken)], write: false,
        });
        this.#index(true);
      }
      return 'changed';
    });
    if (unsaved) this.#scheduleFlush();
    return outcome;
  }

  /**
   * Records a token for a live device session now (an attempt begun at once): true when recorded, false when it may not
   * be handed out (see commitSignIn); throws `sign_in_unavailable` when nothing can be recorded now.
   */
  public async recordToken(householdId: string, sessionId: string, input: { token: string; userId: string; deviceId: string; allowed?: () => boolean }): Promise<boolean> {
    const origin = this.#stored(householdId, sessionId)?.origin;
    if (origin === undefined) return false;
    const outcome = await this.commitSignIn(this.begin(householdId, origin), { ...input, sessionId });
    if (outcome === 'unavailable') throw new HouseholdLoginError('no household sign-in token can be recorded now', 'sign_in_unavailable', 503);
    return outcome === 'recorded';
  }

  /**
   * Signs out a token a household host issued but did not hand out (a sign-in refused after Jellyfin answered): queued
   * for revocation at Jellyfin, sealed, in the state file first, so it is signed out even if JellyPass stops before
   * Jellyfin answers; then signed out at once, with the token in hand, and dropped from the queue when Jellyfin confirms
   * it (otherwise the queue retries it). Throws when it cannot be sealed (no token key) or queued; `not_saved` when it is
   * queued in memory (and being revoked) but could not be saved.
   */
  public async revokeIssued(householdId: string, token: string): Promise<void> {
    await this.#ready();
    const hash = tokenHash(token);
    if (!this.#vault.available) throw new HouseholdLoginError('the household sign-in token key is unavailable', 'sign_in_unavailable', 503);
    const sealed = this.#vault.seal(householdId, hash, token);
    let unsaved: unknown;
    let queued = false;
    await this.#serialized(async () => {
      this.#index();
      if (this.#byToken.has(hash)) return;
      // Due only after the first retry wait: the attempt below is the first.
      const entry = this.#revocation(hash, householdId, this.#revokeFirstMs, { sealed });
      const list = [...this.#store.getLoginRevocations().filter((other) => other.tokenHash !== hash), entry];
      try {
        await this.#store.setLoginRevocations(list);
      } catch (error) {
        if (!(error instanceof StateNotSavedError)) throw error;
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
    if (confirmed) await this.#serialized(() => this.#settle(new Map([[hash, { kind: 'done' }]])));
    this.#scheduleRevocations(confirmed ? 0 : this.#revokeFirstMs);
    if (unsaved !== undefined) {
      this.#scheduleFlush();
      throw new HouseholdLoginError('queued for revocation, but JellyPass could not save it; it keeps trying', 'not_saved', 503, { saved: false, tokens: 1, revokedAtJellyfin: confirmed ? 1 : 0 });
    }
  }

  /**
   * A profile signed out through the household's address (POST /Sessions/Logout with a recorded token): the token is
   * refused from now on, its connections closed, and it is revoked at Jellyfin too, shortly after the relayed sign-out.
   */
  public async forgetToken(householdId: string, hash: string): Promise<void> {
    const outcomes = await this.#serialized(async (): Promise<AccessEnded[]> => {
      this.#index();
      const entry = this.#byToken.get(hash);
      const login = this.#login(householdId);
      const stored = entry && entry.householdId === householdId ? login?.sessions[entry.sessionId] : undefined;
      const record = stored?.tokens[hash];
      if (!login || !entry || !stored || !record) return [];
      const { [hash]: _, ...tokens } = stored.tokens;
      const next = cloneLogin({ ...login, sessions: { ...login.sessions, [entry.sessionId]: { ...stored, tokens } } });
      return [await this.#endAccess({ householdId, next, revoke: [this.#revocation(hash, householdId, this.#signOutDelayMs, record)], reason: 'profile_sign_out' })];
    });
    await this.#report(outcomes);
  }

  /**
   * Unlocks a device with the household password: a new device session on this address, its secret returned once.
   * `network` is the client's network (see clientNetwork), for the unlock limits; `signal` aborts when the client leaves.
   * `secrets` are the device secrets the request carries in the carrier it unlocks for: a live session of this household
   * and address among them is replaced by the new one (in the same write, so one live session results), and an unlock
   * that carries one (or the secret of a device a change of the whole household signed out lately) is known: it skips
   * the wait other clients' failures cause and goes first for hashing, for KNOWN_DEVICE_ATTEMPTS unlocks at most.
   */
  public async unlock(householdId: string, origin: string, input: { password: unknown; carrier: 'cookie' | 'device'; label: string; network: string; signal?: AbortSignal; secrets?: readonly string[] }): Promise<UnlockResult> {
    const started = performance.now();
    // Taken before anything waits: anything household-wide that changes meanwhile refuses this unlock (see #authorize).
    const attempt = this.begin(householdId, origin);
    const presented = this.#presentedDevices(householdId, origin, input.secrets ?? []);
    if (this.#unlocks.attempts(input.network) >= MAX_UNLOCKS_PER_NETWORK) {
      return { status: 'limited', retryAfterSeconds: Math.max(1, Math.ceil(this.#unlocks.resetsIn(input.network) / 1000)) };
    }
    this.#unlocks.increment(input.network);
    if (attempt.required) {
      await this.#ready();
      if (!this.#vault.available) await this.#recheckKey();
      if (!this.#vault.available) return { status: 'unavailable' };
    }
    const householdKey = householdId;
    const networkKey = `${input.network}\u0000${householdId}`;
    // A known secret's head start is counted when an unlock begins, so unlocks in flight at once share one limit.
    let known = false;
    if (presented.known !== undefined) {
      known = this.#deviceAttempts.attempts(presented.known) < KNOWN_DEVICE_ATTEMPTS;
      if (this.#deviceAttempts.increment(presented.known) >= KNOWN_DEVICE_ATTEMPTS) await this.#forgetKnownDevice(householdId, presented.known);
    }
    let waited = 0;
    const refuse = async (status: 'invalid_password' | 'not_set_up'): Promise<UnlockResult> => {
      if (status === 'invalid_password') {
        this.#householdFailures.increment(householdKey);
        this.#householdNetworkFailures.increment(networkKey);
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
    if (presented.known) this.#deviceAttempts.delete(presented.known);
    this.#knownNetworks.add(householdId, input.network);
    const secret = `jpd_${randomBytes(32).toString('base64url')}`;
    let outcome: AccessEnded | undefined;
    const result = await this.#serialized(async (): Promise<UnlockResult> => {
      const verdict = this.#authorize(attempt, {});
      if (verdict === 'unavailable') return { status: 'unavailable' };
      const current = this.#login(householdId);
      if (verdict !== 'grant' || !current?.password || current.password.hash !== stored.hash) return { status: 'changed' };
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
      const sessions: Record<string, HouseholdDeviceSession> = Object.fromEntries(Object.entries(current.sessions).filter(([key]) => !replaced.includes(key)));
      sessions[id] = created;
      const ended = [...replaced];
      const byUse = Object.entries(sessions).filter(([key]) => key !== id).sort(([a, left], [b, right]) => this.#used(a, left) - this.#used(b, right));
      while (Object.keys(sessions).length > MAX_SESSIONS_PER_HOUSEHOLD) {
        const [oldId] = byUse.shift() as [string, HouseholdDeviceSession];
        delete sessions[oldId];
        ended.push(oldId);
      }
      const knownDevices = { ...(current.knownDevices ?? {}) };
      if (presented.known) delete knownDevices[presented.known];
      const next = cloneLogin({ ...withKnownDevices(current, knownDevices, now), sessions });
      this.#lastSeen.set(id, now);
      outcome = await this.#endAccess({ householdId, next, revoke: this.#revocationsFor(householdId, current, ended), sessions: ended, reason: replaced.length ? 'replaced' : 'evicted' });
      for (const key of replaced) this.#remember((current.sessions[key] as HouseholdDeviceSession).secretHash, created.secretHash);
      for (const hash of presented.hashes) this.#remember(hash, created.secretHash);
      log('household device unlocked', { householdId, carrier: input.carrier });
      return { status: 'unlocked', secret, session: this.#view(id, created) };
    });
    // An unlock that is in effect but not saved is still an unlock: after a restart the device is asked again. The sessions
    // it replaced are revoked all the same (after the queue).
    if (outcome) {
      await this.#report([outcome]).catch((error: unknown) => {
        if (!(error instanceof HouseholdLoginError) || error.code !== 'not_saved') throw error;
      });
    }
    return result;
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
  public async endSession(householdId: string, sessionId: string, reason: 'device_sign_out' | 'admin_sign_out' = 'device_sign_out'): Promise<boolean> {
    const outcomes = await this.#serialized(async () => (this.#login(householdId)?.sessions[sessionId] ? [await this.#endSessions(householdId, [sessionId], reason)] : undefined));
    if (!outcomes) return false;
    await this.#report(outcomes);
    return true;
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
      tokenKey: { available: this.#vault.available, ...(this.#vault.fault ? { fault: this.#vault.fault.kind } : {}) },
    };
  }

  /** How many tokens are still to be signed out at Jellyfin (of one household, or all), and how many could not be so far. */
  public revocations(householdId?: string): RevocationSummary {
    const entries = this.#store.getLoginRevocations().filter((entry) => householdId === undefined || entry.householdId === householdId);
    return { pending: entries.length, failed: entries.filter((entry) => entry.failed !== undefined).length };
  }

  /** Whether the token key is usable (without it no household that requires household sign-in issues a token). */
  public get tokenKeyAvailable(): boolean {
    return this.#vault.available;
  }

  /** The token key as the administrator sees it, after looking for a faulted key again (one put back is picked up). */
  public async tokenKey(): Promise<TokenKeyStatus> {
    await this.#ready();
    if (!this.#vault.available) await this.#recheckKey(true);
    const fault = this.#vault.fault;
    return { available: this.#vault.available, ...(fault ? { fault: fault.kind, detail: fault.detail } : {}), resettable: fault !== undefined && this.#vault.persistent };
  }

  /** Retries every queued revocation now (after the key was restored, or Jellyfin is back). */
  public async retryRevocations(): Promise<RevocationSummary> {
    await this.#ready();
    if (!this.#vault.available) await this.#recheckKey(true);
    return this.#serialized(async () => {
      const now = new Date(this.#now()).toISOString();
      const list = this.#store.getLoginRevocations().map((entry) => ({ ...entry, nextAt: now }));
      if (list.length) await this.#saveQueue(list);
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
        await this.#saveQueue(kept);
        log('household sign-in revocations dismissed by the administrator', { tokens: all.length - kept.length }, 'warn');
      }
      return this.revocations();
    });
  }

  /**
   * The administrator's reset of a token key that is truly lost (docs/household-access.md, "The token key"): every device
   * session of every household ends; every queued token, sealed under the lost key, is kept refused as `key_lost` and
   * listed (whose and which Jellyfin device, never the token) for the administrator to sign out at Jellyfin; and a new key
   * is created (the old file, if any, is moved aside, never deleted). Refused while the key is usable.
   */
  public async resetTokenKey(): Promise<{ notRevoked: UnrevokableToken[] }> {
    await this.#ready();
    if (!this.#vault.available) await this.#recheckKey(true);
    if (!this.#vault.fault || !this.#vault.persistent) throw new HouseholdLoginError('the household sign-in token key is not lost', 'token_key_not_lost', 409);
    // The new key is published first, outside the queue (file I/O); a reset that fails after it is simply made again.
    try {
      await this.#vault.reset();
    } catch {
      throw new HouseholdLoginError('the household sign-in token key is not lost', 'token_key_not_lost', 409);
    }
    const keyId = this.#vault.id as string;
    let unsaved: unknown;
    await this.#serialized(async () => {
      const changes: Record<string, HouseholdLoginState> = {};
      const revoke: PendingTokenRevocation[] = [];
      for (const [householdId, login] of Object.entries(this.#store.getHouseholdLogins())) {
        const ended = Object.keys(login.sessions);
        if (!ended.length) continue;
        changes[householdId] = cloneLogin({ ...login, sessions: {} });
        revoke.push(...this.#revocationsFor(householdId, login, ended));
        for (const id of ended) this.#lastSeen.delete(id);
        this.#bump(householdId);
      }
      const ending = new Set(revoke.map((entry) => entry.tokenHash));
      // Every queued token the new key cannot unseal (sealed under the lost one) is kept refused as `key_lost`, without its
      // sealed copy, for the administrator to sign out at Jellyfin (see notRevoked).
      const queue = [...this.#store.getLoginRevocations().filter((entry) => !ending.has(entry.tokenHash)), ...revoke].map((entry): PendingTokenRevocation => {
        if (entry.failed === 'key_lost') return entry;
        if (entry.sealed !== undefined && this.#vault.unseal(entry.householdId, entry.tokenHash, entry.sealed) !== undefined) return entry;
        const { sealed: _, failed: __, ...rest } = entry;
        return { ...rest, failed: 'key_lost' };
      });
      try {
        await this.#store.setHouseholdLogins(changes, { queue, keyId });
      } catch (error) {
        if (!(error instanceof StateNotSavedError)) throw error;
        unsaved = error;
      }
      this.#index(true);
    });
    const notRevoked = this.notRevoked();
    log('household sign-in token key reset: every device session ended', { tokensNotRevoked: notRevoked.length }, 'warn');
    this.#scheduleRevocations(0);
    await this.#report(unsaved === undefined ? [] : [{ hashes: [], unsaved }]);
    return { notRevoked };
  }

  /**
   * The logins whose token could not be revoked because its key was lost (`key_lost`), for the administrator to sign out
   * at Jellyfin another way: whose and which Jellyfin device, never the token. Listed until dismissed.
   */
  public notRevoked(): UnrevokableToken[] {
    return this.#store.getLoginRevocations().filter((entry) => entry.failed === 'key_lost').map((entry) => ({
      householdId: entry.householdId, ...(entry.userId ? { userId: entry.userId } : {}), ...(entry.deviceId ? { deviceId: entry.deviceId } : {}), since: entry.since,
    }));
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
    await this.#report(await this.#serialized(async () => {
      const current = this.#login(householdId) ?? { required: false, sessions: {} };
      const ended = Object.keys(current.sessions);
      const now = this.#now();
      const knownDevices = { ...(current.knownDevices ?? {}) };
      for (const id of ended) knownDevices[(current.sessions[id] as HouseholdDeviceSession).secretHash] = new Date(now + KNOWN_DEVICE_TTL_MS).toISOString();
      const next = withKnownDevices({ required: current.required, password: hash, passwordChangedAt: new Date(now).toISOString(), sessions: {} }, knownDevices, now);
      log('household password set', { householdId });
      return [await this.#endAccess({ householdId, next: cloneLogin(next), revoke: this.#revocationsFor(householdId, current, ended), sessions: ended, reason: 'password_changed', householdWide: true })];
    }));
    return this.view(householdId);
  }

  /** Clears the household password (refused while household sign-in is required): every device session ends. */
  public async clearPassword(householdId: string): Promise<HouseholdLoginView> {
    this.#requireHousehold(householdId);
    await this.#report(await this.#serialized(async (): Promise<AccessEnded[]> => {
      const current = this.#login(householdId);
      if (!current) return [];
      if (current.required) throw new HouseholdLoginError('turn "Require household sign-in" off before clearing the household password', 'household_sign_in_required_on', 409);
      const ended = Object.keys(current.sessions);
      log('household password cleared', { householdId });
      return [await this.#endAccess({ householdId, next: undefined, revoke: this.#revocationsFor(householdId, current, ended), sessions: ended, reason: 'password_cleared', householdWide: true })];
    }));
    return this.view(householdId);
  }

  /**
   * Turns "Require household sign-in" on (refused without a password, or while the token key is unusable) or off.
   * Turned on, every connection let in while it was off is closed (none carries what it now needs). Turned off, every
   * token household sign-in recorded is queued for revocation, so it is refused at once and signed out at Jellyfin:
   * nothing issued while it was on keeps working once it is off. The device sessions stay, for when it is turned on again.
   */
  public async setRequired(householdId: string, required: boolean): Promise<HouseholdLoginView> {
    this.#requireHousehold(householdId);
    if (required) await this.#ready();
    await this.#report(await this.#serialized(async (): Promise<AccessEnded[]> => {
      const current = this.#login(householdId) ?? { required: false, sessions: {} };
      if (required && !current.password) throw new HouseholdLoginError('set a household password before requiring household sign-in', 'household_password_not_set', 409);
      if (current.required === required) return [];
      if (required && !this.#vault.available) throw new HouseholdLoginError('the household sign-in token key is unavailable: restore it, or reset it, first', 'token_key_unavailable', 409);
      const revoke = this.#revocationsFor(householdId, current, Object.keys(current.sessions));
      const sessions = Object.fromEntries(Object.entries(current.sessions).map(([id, session]) => [id, { ...session, tokens: {} }]));
      log('household sign-in requirement changed', { householdId, required, tokens: revoke.length });
      return [await this.#endAccess({ householdId, next: cloneLogin({ ...current, required, sessions }), revoke, reason: required ? 'switch_on' : 'switch_off', householdWide: true })];
    }));
    return this.view(householdId);
  }

  /** Signs out one device session (by its public ID), or every one of the household's (no ID). */
  public async signOutDevices(householdId: string, sessionId?: string): Promise<HouseholdLoginView> {
    this.#requireHousehold(householdId);
    await this.#report(await this.#serialized(async (): Promise<AccessEnded[]> => {
      const current = this.#login(householdId);
      if (sessionId !== undefined && !current?.sessions[sessionId]) throw new HouseholdLoginError('device not found', 'device_not_found', 404);
      if (!current) return [];
      if (sessionId !== undefined) return [await this.#endSessions(householdId, [sessionId], 'admin_sign_out')];
      const ended = Object.keys(current.sessions);
      const now = this.#now();
      const knownDevices = { ...(current.knownDevices ?? {}) };
      for (const id of ended) knownDevices[(current.sessions[id] as HouseholdDeviceSession).secretHash] = new Date(now + KNOWN_DEVICE_TTL_MS).toISOString();
      const next = withKnownDevices({ ...current, sessions: {} }, knownDevices, now);
      return [await this.#endAccess({ householdId, next: cloneLogin(next), revoke: this.#revocationsFor(householdId, current, ended), sessions: ended, reason: 'admin_sign_out_all', householdWide: true })];
    }));
    return this.view(householdId);
  }

  /**
   * A change made outside household sign-in that may end access (a member removed, a person forgotten, a household
   * deleted, an address changed), made by `mutate` outside household sign-in's queue (R2: its Seerr reads and grant
   * reconciliation never hold it). Access ends the moment the store applies the change (see #onAccessChange, R4); after
   * it, what no longer belongs is queued for revocation in one write (reconcile). When a write failed, the change is in
   * effect all the same, the tokens it ended are signed out at Jellyfin before the answer (see #report), and
   * `not_saved` says what was done.
   */
  public async accessChanged<T>(mutate: () => Promise<T>): Promise<T> {
    const before = new Set(this.#store.queuedTokenHashes());
    let result: T | undefined;
    let failure: unknown;
    // While it runs, the store's notices end access at once but leave the follow-up (reconcile) to it, below.
    this.#changing += 1;
    try {
      result = await mutate();
    } catch (error) {
      if (!(error instanceof StateNotSavedError)) throw error;
      failure = error;
    } finally {
      this.#changing -= 1;
    }
    const outcomes = await this.#serialized(() => this.#reconcileLocked());
    const ended = [...this.#store.queuedTokenHashes()].filter((hash) => !before.has(hash) && !outcomes.some((outcome) => outcome.hashes.includes(hash)));
    outcomes.push({ hashes: ended, ...(failure === undefined ? {} : { unsaved: failure }) });
    await this.#report(outcomes);
    return result as T;
  }

  /**
   * Ends what no longer belongs: sessions that expired or whose address is no longer one of the household's, and tokens
   * of anyone who is no longer a member, in one write. Called at start, by the expiry timer, after every access change,
   * and when a request finds such a token.
   */
  public async reconcile(): Promise<void> {
    await this.#report(await this.#serialized(() => this.#reconcileLocked()));
  }

  // ---------------------------------------------------------------------------------------------------------------

  /** The store applied a change that may end access (R4): refused and closed now, queued for revocation just after. */
  #onAccessChange(change: { households: readonly string[]; ended: readonly string[] }): void {
    // Only the households whose existence or addresses changed: no other household's attempts are touched (R3).
    for (const householdId of change.ended) this.#bump(householdId);
    this.#index(true);
    // A change made through accessChanged is reconciled (and reported) by it; any other, here.
    if (!this.#closed && this.#changing === 0) void this.reconcile().catch((error: unknown) => log('household sign-in could not end access after a change', { error: errorText(error) }, 'warn'));
  }

  /** What no longer belongs, ended in one write (in the queue; see reconcile). */
  async #reconcileLocked(): Promise<AccessEnded[]> {
    const changes: AccessEnd[] = [];
    for (const [householdId, login] of Object.entries(this.#store.getHouseholdLogins())) {
      const members = this.#memberIds(householdId);
      if (!members) continue;
      const addresses = new Set(this.#addresses(householdId));
      const endedByAddress = Object.entries(login.sessions).filter(([, session]) => !addresses.has(session.origin)).map(([id]) => id);
      const endedByTime = Object.entries(login.sessions).filter(([id, session]) => !endedByAddress.includes(id) && !this.#alive(id, session)).map(([id]) => id);
      const ended = [...endedByAddress, ...endedByTime];
      const revoke = this.#revocationsFor(householdId, login, ended);
      const sessions = Object.fromEntries(Object.entries(login.sessions).filter(([id]) => !ended.includes(id)).map(([id, session]) => {
        const tokens = Object.fromEntries(Object.entries(session.tokens).filter(([hash, token]) => {
          if (members.some((memberId) => sameUser(memberId, token.userId))) return true;
          revoke.push(this.#revocation(hash, householdId, 0, token));
          return false;
        }));
        return [id, { ...session, tokens }];
      }));
      if (!ended.length && !revoke.length) continue;
      const reason: EndReason = endedByAddress.length ? 'address_removed' : endedByTime.length ? 'expired' : 'member_removed';
      changes.push({ householdId, next: cloneLogin({ ...login, sessions }), revoke, sessions: ended, reason });
    }
    this.#index(true);
    this.#scheduleRevocations(0);
    return changes.length ? [await this.#endAccess(changes)] : [];
  }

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

  #bump(householdId: string): void {
    this.#generations.set(householdId, (this.#generations.get(householdId) ?? 0) + 1);
  }

  /**
   * The one decision every unlock and profile sign-in passes before anything is granted, in the serialized step that
   * records it: `grant` (record it), `pass` (a sign-in on a household that did not and does not require household
   * sign-in: nothing to record), or why not. Checked against the state now: the household exists, the address is still
   * one of its own, no change of the whole household or of its addresses since the attempt began (its own generation:
   * another household's changes never touch it), the switch as it was, the device session live on this address, the
   * credential that let the sign-in in still valid (`viaToken`: a recorded token not since signed out), the profile a
   * member and allowed (Kids scope), the token key usable and room for a token.
   */
  #authorize(attempt: Attempt, check: { sessionId?: string | undefined; viaToken?: string | undefined; userId?: string | undefined; allowed?: (() => boolean) | undefined }): 'grant' | Exclude<SignInOutcome, 'recorded'> {
    const { householdId, origin } = attempt;
    const members = this.#memberIds(householdId);
    if (!members || !this.#addresses(householdId).includes(origin)) return 'changed';
    if ((this.#generations.get(householdId) ?? 0) !== attempt.generation) return 'changed';
    const required = this.#login(householdId)?.required === true;
    if (required !== attempt.required) return 'changed';
    if (check.userId !== undefined) {
      if (!members.some((id) => sameUser(id, check.userId as string))) return 'not_member';
      if (check.allowed && !check.allowed()) return 'not_member';
      if (!required) return 'pass';
      const stored = check.sessionId === undefined ? undefined : this.#stored(householdId, check.sessionId);
      if (!stored || stored.origin !== origin || !this.#alive(check.sessionId as string, stored)) return 'changed';
      if (check.viaToken !== undefined) {
        this.#index();
        const entry = this.#byToken.get(check.viaToken);
        if (!entry || entry.householdId !== householdId || entry.sessionId !== check.sessionId || this.revoking(check.viaToken)) return 'changed';
      }
      if (this.#store.loginTokenCount() >= MAX_LOGIN_TOKENS - ISSUE_RESERVE) return 'unavailable';
    }
    if (required && !this.#vault.available) return 'unavailable';
    return 'grant';
  }

  /**
   * The secret and token indexes, rebuilt from the store's snapshot whenever it changed; then every connection no longer
   * authorized is closed (#sweep), also when `sweep` asks for it after a change the snapshot does not show.
   */
  #index(sweep = false): void {
    const logins = this.#store.getHouseholdLogins();
    if (logins !== this.#indexed) {
      this.#indexed = logins;
      this.#bySecret.clear();
      this.#byToken.clear();
      for (const [householdId, login] of Object.entries(logins)) {
        for (const [sessionId, session] of Object.entries(login.sessions)) {
          this.#bySecret.set(session.secretHash, { householdId, sessionId });
          for (const hash of Object.keys(session.tokens)) this.#byToken.set(hash, { householdId, sessionId });
        }
      }
      sweep = true;
      this.#scheduleMaintenance();
    }
    if (sweep) this.#sweep();
  }

  /**
   * Closes every connection no longer authorized: its household deleted; one of its tokens queued for revocation (any
   * household's, the switch on or off); let in while the switch was off and the switch is on now; let in under the switch
   * on an address no longer the household's, with a token no longer recorded for a live session of its household or no
   * longer a member's, or on a session no longer live. A connection let in with the switch off is otherwise main's, and
   * left alone.
   */
  #sweep(): void {
    const queued = this.#store.queuedTokenHashes();
    for (const [connection, close] of [...this.#connections]) {
      if (this.#authorized(connection, queued)) continue;
      this.#connections.delete(connection);
      try {
        close();
      } catch {
        // A connection that is already gone.
      }
    }
  }

  #authorized(connection: TrackedConnection, queued: ReadonlySet<string>): boolean {
    const { householdId } = connection;
    if (!this.#memberIds(householdId)) return false;
    if (connection.tokens.some((hash) => queued.has(hash))) return false;
    const required = this.#login(householdId)?.required === true;
    if (!connection.required) return !required;
    if (!required) return true;
    if (!this.#addresses(householdId).includes(connection.origin)) return false;
    const members = this.#memberIds(householdId) ?? [];
    for (const hash of connection.tokens) {
      const entry = this.#byToken.get(hash);
      const stored = entry && entry.householdId === householdId ? this.#stored(householdId, entry.sessionId) : undefined;
      const token = stored?.tokens[hash];
      if (!entry || !stored || !token || !this.#alive(entry.sessionId, stored)) return false;
      if (!members.some((id) => sameUser(id, token.userId))) return false;
    }
    if (connection.sessionId !== undefined) {
      const stored = this.#stored(householdId, connection.sessionId);
      if (!stored || !this.#alive(connection.sessionId, stored)) return false;
    }
    return true;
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

  /**
   * A known device used up its unlocks: it is known no more (a stolen one cannot keep guessing first), on disk too. A
   * failed write leaves it removed in memory and is retried (see #scheduleFlush).
   */
  async #forgetKnownDevice(householdId: string, hash: string): Promise<void> {
    await this.#serialized(async () => {
      const current = this.#login(householdId);
      if (!current?.knownDevices?.[hash]) return;
      const { [hash]: _, ...rest } = current.knownDevices;
      await this.#store.setHouseholdLogin(householdId, cloneLogin(withKnownDevices(current, rest, this.#now()))).catch((error: unknown) => this.#unsavedQuietly(error));
    }).catch((error: unknown) => log('household known device could not be forgotten', { error: errorText(error) }, 'warn'));
  }

  /** When the session was last used, in memory or as stored. */
  #used(sessionId: string, session: Readonly<HouseholdDeviceSession>): number {
    return Math.max(this.#lastSeen.get(sessionId) ?? 0, Date.parse(session.lastSeenAt));
  }

  /** When the session ends unless it is used again (never past MAX_SESSION_AGE_MS from its creation). */
  #expiresAt(sessionId: string, session: Readonly<HouseholdDeviceSession>): number {
    return Math.min(Date.parse(session.createdAt) + MAX_SESSION_AGE_MS, Math.max(Date.parse(session.expiresAt), this.#used(sessionId, session) + SESSION_IDLE_MS));
  }

  #alive(sessionId: string, session: Readonly<HouseholdDeviceSession>): boolean {
    return this.#now() < this.#expiresAt(sessionId, session);
  }

  #touch(sessionId: string): void {
    const now = this.#now();
    this.#lastSeen.set(sessionId, now);
    if (this.#lastSeenWrite || this.#closed) return;
    this.#lastSeenWrite = setTimeout(() => {
      this.#lastSeenWrite = undefined;
      void this.#serialized(() => this.#writeLastSeen()).catch((error: unknown) => {
        if (error instanceof StateNotSavedError) this.#scheduleFlush();
        log('household device last use could not be saved', { error: errorText(error) }, 'warn');
      });
    }, 60_000);
    this.#lastSeenWrite.unref();
  }

  /**
   * Writes every live session's last use that moved on by LAST_SEEN_WRITE_MS since it was stored (never past its expiry),
   * every household's in one write. True when it wrote.
   */
  async #writeLastSeen(): Promise<boolean> {
    const changes: Record<string, HouseholdLoginState> = {};
    for (const [householdId, login] of Object.entries(this.#store.getHouseholdLogins())) {
      let changed = false;
      const sessions = Object.fromEntries(Object.entries(login.sessions).map(([id, session]) => {
        const seen = this.#lastSeen.get(id);
        // An expired session is ended (see #scheduleMaintenance), never revived by a last use written late.
        if (seen === undefined || seen - Date.parse(session.lastSeenAt) < LAST_SEEN_WRITE_MS || seen >= Date.parse(session.expiresAt)) return [id, session];
        const expires = Math.min(Date.parse(session.createdAt) + MAX_SESSION_AGE_MS, seen + SESSION_IDLE_MS);
        if (seen > expires) return [id, session];
        changed = true;
        return [id, { ...session, lastSeenAt: new Date(seen).toISOString(), expiresAt: new Date(expires).toISOString() }];
      }));
      if (changed) changes[householdId] = cloneLogin({ ...login, sessions });
    }
    if (!Object.keys(changes).length) return false;
    await this.#store.setHouseholdLogins(changes);
    return true;
  }

  /** Ends sessions of one household (in the chain) through #endAccess. */
  async #endSessions(householdId: string, ids: readonly string[], reason: EndReason): Promise<AccessEnded> {
    const current = this.#login(householdId);
    if (!current || !ids.length) return { hashes: [] };
    const sessions = Object.fromEntries(Object.entries(current.sessions).filter(([id]) => !ids.includes(id)));
    return this.#endAccess({ householdId, next: cloneLogin({ ...current, sessions }), revoke: this.#revocationsFor(householdId, current, ids), sessions: ids, reason });
  }

  /**
   * The one path every change that ends access takes (in the queue): attempts begun before a change of the whole household
   * grant nothing (its generation); the new state of every household it touches and the tokens it ends, queued for
   * revocation, are written together in one write (GrantStore applies them in memory first, so they are refused at once
   * even when the write fails); every connection no longer authorized is closed; the revocation worker is started. A
   * write refused outright (invalid) throws and changes nothing; a write that failed is returned as `unsaved`, for #report
   * to deal with once the queue is released.
   */
  async #endAccess(change: AccessEnd | readonly AccessEnd[]): Promise<AccessEnded> {
    const changes = Array.isArray(change) ? change : [change as AccessEnd];
    const revoke = changes.flatMap((entry) => entry.revoke);
    let unsaved: unknown;
    try {
      await this.#store.setHouseholdLogins(Object.fromEntries(changes.map((entry) => [entry.householdId, entry.next])), { revoke });
    } catch (error) {
      if (!(error instanceof StateNotSavedError)) throw error;
      unsaved = error;
    }
    for (const entry of changes) {
      if (entry.householdWide) this.#bump(entry.householdId);
      for (const id of entry.sessions ?? []) this.#lastSeen.delete(id);
    }
    this.#index(true);
    for (const entry of changes) {
      if (entry.sessions?.length || entry.revoke.length) log('household device sessions ended', { householdId: entry.householdId, reason: entry.reason, sessions: entry.sessions?.length ?? 0, tokens: entry.revoke.length });
    }
    if (revoke.length) this.#scheduleRevocations(0);
    return { hashes: revoke.map((entry) => entry.tokenHash), ...(unsaved === undefined ? {} : { unsaved }) };
  }

  /**
   * Tells the caller what changes that end access did when one of them could not be saved, after the queue is released
   * (R2): the write is retried until it succeeds; the tokens they ended are signed out at Jellyfin now, several at once,
   * for at most #reportDeadlineMs (those still unanswered are left to the revocation worker); what Jellyfin confirmed is
   * saved (one write, in the queue); and `not_saved` is thrown with how many were, so nothing is reported done that was
   * neither saved nor confirmed. Returns quietly when every write was saved.
   */
  async #report(outcomes: readonly AccessEnded[]): Promise<void> {
    const failure = outcomes.find((outcome) => outcome.unsaved !== undefined)?.unsaved;
    if (failure === undefined) return;
    log('household sign-in change is in effect but could not be saved; retrying', { error: errorText(failure) }, 'warn');
    this.#scheduleFlush();
    const hashes = new Set(outcomes.flatMap((outcome) => outcome.hashes));
    const entries = this.#store.getLoginRevocations().filter((entry) => hashes.has(entry.tokenHash));
    const results = await this.#attempt(entries, this.#reportDeadlineMs);
    await this.#serialized(() => this.#settle(results)).catch(() => undefined);
    const revoked = [...results.values()].filter((result) => result.kind === 'done').length;
    throw new HouseholdLoginError(`the change is in effect, but JellyPass could not save it; ${revoked} of ${hashes.size} tokens were signed out at Jellyfin; it keeps trying`, 'not_saved', 503, { saved: false, tokens: hashes.size, revokedAtJellyfin: revoked });
  }

  /** A write that failed for a change that needs no report: retried; any other failure is thrown. */
  #unsavedQuietly(error: unknown): void {
    if (!(error instanceof StateNotSavedError)) throw error;
    this.#scheduleFlush();
  }

  /** Replaces the revocation queue (in the chain): a failed write leaves it in memory and is retried. */
  async #saveQueue(list: PendingTokenRevocation[]): Promise<void> {
    await this.#store.setLoginRevocations(list).catch((error: unknown) => this.#unsavedQuietly(error));
  }

  #scheduleFlush(): void {
    if (this.#flushTimer || this.#closed) return;
    this.#flushWait = this.#flushWait ? Math.min(MAX_FLUSH_RETRY_MS, this.#revokeMaxMs, this.#flushWait * 2) : this.#revokeFirstMs;
    this.#flushTimer = setTimeout(() => {
      void this.#serialized(async () => this.#store.flush()).then(() => {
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
    return ids.flatMap((id) => Object.entries(login.sessions[id]?.tokens ?? {}).map(([hash, token]) => this.#revocation(hash, householdId, 0, token)));
  }

  #revocation(hash: string, householdId: string, afterMs: number, token: { sealed?: string; userId?: string; deviceId?: string }): PendingTokenRevocation {
    const now = this.#now();
    return {
      tokenHash: hash,
      householdId,
      since: new Date(now).toISOString(),
      attempts: 0,
      nextAt: new Date(now + afterMs).toISOString(),
      ...(token.sealed ? { sealed: token.sealed } : {}),
      ...(token.userId ? { userId: token.userId } : {}),
      ...(token.deviceId ? { deviceId: token.deviceId } : {}),
    };
  }

  /**
   * Expiry and upkeep: a timer set for the next session's expiry (at most #maintenanceMs ahead, so setTimeout's limit
   * and a clock moved either way are covered), which ends expired sessions through reconcile (closing their connections
   * and queuing their tokens on an idle gateway too) and looks for a faulted token key again. A restart reconciles at
   * start the same way.
   */
  #scheduleMaintenance(): void {
    if (this.#closed) return;
    const now = this.#now();
    let soonest = Number.POSITIVE_INFINITY;
    for (const login of Object.values(this.#store.getHouseholdLogins())) {
      for (const [id, session] of Object.entries(login.sessions)) soonest = Math.min(soonest, this.#expiresAt(id, session));
    }
    // Nothing to expire and no faulted key to look for again: no timer.
    if (soonest === Number.POSITIVE_INFINITY && this.#vault.fault === undefined) return;
    const wait = Math.max(50, Math.min(this.#maintenanceMs, soonest - now + 50));
    if (this.#maintenanceTimer && this.#maintenanceAt <= Date.now() + wait) return;
    clearTimeout(this.#maintenanceTimer);
    this.#maintenanceAt = Date.now() + wait;
    this.#maintenanceTimer = setTimeout(() => {
      this.#maintenanceTimer = undefined;
      void (async () => {
        if (this.#vault.fault !== undefined) await this.#recheckKey(true);
        await this.reconcile().catch((error: unknown) => log('household sign-in expiry could not be saved', { error: errorText(error) }, 'warn'));
        this.#scheduleMaintenance();
      })();
    }, wait);
    this.#maintenanceTimer.unref();
  }

  /**
   * The token key, loaded once against what the state records (see TokenVault.load): its identifier is recorded once a
   * key is in use. Every path that seals, unseals or needs the key waits for it.
   */
  #ready(): Promise<void> {
    this.#keyLoad ??= this.#loadKey();
    return this.#keyLoad;
  }

  async #loadKey(): Promise<void> {
    this.#keyCheckedAt = Date.now();
    const expected = this.#store.getLoginKeyId();
    await this.#vault.load(expected, expected === undefined ? this.#sealedSample() : undefined).catch((error: unknown) => {
      log('household sign-in token key could not be loaded', { error: errorText(error) }, 'warn');
    });
    const id = this.#vault.id;
    if (id !== undefined && id !== expected && this.#vault.persistent) {
      await this.#serialized(() => this.#store.setLoginKeyId(id)).catch((error: unknown) => {
        if (error instanceof StateNotSavedError) this.#scheduleFlush();
        else log('household sign-in token key identifier could not be recorded', { error: errorText(error) }, 'warn');
      });
    }
    if (this.#vault.available && expected !== undefined) this.#scheduleRevocations(0);
  }

  /** Whether the state needs the token key now: it records one, holds a sealed token, or a household requires sign-in. */
  #keyNeeded(): boolean {
    return this.#store.getLoginKeyId() !== undefined || this.#sealedSample() !== undefined
      || Object.values(this.#store.getHouseholdLogins()).some((login) => login.required);
  }

  /** Looks for a faulted token key again (one put back works at once); throttled unless `now`. */
  async #recheckKey(now = false): Promise<void> {
    await this.#ready();
    if (this.#vault.available || !this.#vault.persistent) return;
    if (!now && Date.now() - this.#keyCheckedAt < KEY_RECHECK_MS) return;
    this.#keyLoad = this.#loadKey();
    await this.#keyLoad;
  }

  /** A sealed value from the state (a live token's, or a queued one's), to check a key against before any is recorded. */
  #sealedSample(): SealedSample | undefined {
    for (const [householdId, login] of Object.entries(this.#store.getHouseholdLogins())) {
      for (const session of Object.values(login.sessions)) {
        for (const [hash, token] of Object.entries(session.tokens)) return { householdId, hash, sealed: token.sealed };
      }
    }
    const queued = this.#store.getLoginRevocations().find((entry) => entry.sealed !== undefined);
    return queued ? { householdId: queued.householdId, hash: queued.tokenHash, sealed: queued.sealed as string } : undefined;
  }

  #scheduleRevocations(afterMs: number): void {
    if (this.#closed) return;
    clearTimeout(this.#revokeTimer);
    this.#revokeTimer = setTimeout(() => { void this.#revokeDue(); }, Math.max(0, afterMs));
    this.#revokeTimer.unref();
  }

  /** The revocation worker: every due token signed out at Jellyfin (see #attempt), the outcomes then saved (#settle). */
  async #revokeDue(): Promise<void> {
    if (this.#revoking || this.#closed) return;
    if (!this.#store.getLoginRevocations().length) return;
    this.#revoking = true;
    try {
      await this.#ready();
      if (!this.#vault.available) await this.#recheckKey();
      const now = this.#now();
      const outcomes = await this.#attempt(this.#store.getLoginRevocations().filter((entry) => Date.parse(entry.nextAt) <= now));
      if (outcomes.size) await this.#serialized(() => this.#settle(outcomes));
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

  /**
   * Signs these queued tokens out at Jellyfin, each exactly by its own value, unsealed for that call only. Done only when
   * Jellyfin confirms it (signed out, or did not know it) and, when it can be asked, no longer accepts it. One that
   * cannot be unsealed (no key, another key, a value moved from another entry) or sent is kept, marked failed for the
   * administrator, and retried; nothing is ever deleted at Jellyfin by DeviceId, which other sessions may share.
   */
  async #attempt(entries: readonly PendingTokenRevocation[], deadlineMs?: number): Promise<Map<string, RevokeOutcome>> {
    const now = this.#now();
    const outcomes = new Map<string, RevokeOutcome>();
    const one = async (entry: PendingTokenRevocation): Promise<void> => {
      const giveUp = now - Date.parse(entry.since) >= this.#revokeGiveUpMs;
      const token = entry.sealed ? this.#vault.unseal(entry.householdId, entry.tokenHash, entry.sealed) : undefined;
      if (token === undefined) {
        const failed = entry.failed === 'key_lost' ? 'key_lost' : entry.sealed ? 'key_unavailable' : 'no_token';
        if (entry.failed !== failed) log('household sign-in token could not be revoked at Jellyfin', { householdId: entry.householdId, reason: failed }, 'warn');
        outcomes.set(entry.tokenHash, { kind: 'retry', failed });
        return;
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
    };
    // Several at once (REVOKE_CONCURRENCY), so one slow sign-out does not hold the others up.
    let next = 0;
    const workers = Array.from({ length: Math.min(REVOKE_CONCURRENCY, entries.length) }, async () => {
      while (next < entries.length) await one(entries[next++] as PendingTokenRevocation);
    });
    const all = Promise.all(workers);
    if (deadlineMs === undefined) {
      await all;
      return outcomes;
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([all, new Promise<void>((resolve) => { timer = setTimeout(resolve, deadlineMs); })]);
    clearTimeout(timer);
    // What Jellyfin answered by the deadline; the rest stay queued for the revocation worker.
    return new Map(outcomes);
  }

  /** Saves revocation outcomes (in the chain): confirmed ones leave the queue (and so stop being refused), others wait longer. */
  async #settle(outcomes: ReadonlyMap<string, RevokeOutcome>): Promise<void> {
    if (!outcomes.size) return;
    const later = this.#now();
    const all = this.#store.getLoginRevocations();
    if (!all.some((entry) => outcomes.has(entry.tokenHash))) return;
    const next = all.flatMap((entry): PendingTokenRevocation[] => {
      const outcome = outcomes.get(entry.tokenHash);
      if (!outcome) return [entry];
      if (outcome.kind === 'done') return [];
      const wait = Math.min(this.#revokeMaxMs, this.#revokeFirstMs * 2 ** Math.min(entry.attempts, 20));
      const { failed: _, ...rest } = entry;
      return [{ ...rest, attempts: entry.attempts + 1, nextAt: new Date(later + wait).toISOString(), ...(outcome.failed ? { failed: outcome.failed } : {}) }];
    });
    await this.#saveQueue(next);
  }

  #view(id: string, session: Readonly<HouseholdDeviceSession>): DeviceView {
    return {
      id,
      label: session.label,
      carrier: session.carrier,
      origin: session.origin,
      createdAt: session.createdAt,
      lastSeenAt: new Date(this.#used(id, session)).toISOString(),
      expiresAt: new Date(this.#expiresAt(id, session)).toISOString(),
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
