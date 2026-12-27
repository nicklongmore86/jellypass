/**
 * Household sign-in (docs/household-access.md, "Household sign-in"): one household password, set by the administrator,
 * unlocks a device on a household address; the device is remembered as a device session, and its members then pick or
 * switch profiles as before. Off by default for every household.
 *
 * The guarantee: while a household requires sign-in, its address accepts a Jellyfin token only if the token's hash is
 * recorded under a live device session of that household. Ending access is deleting records, in the store's own
 * synchronous mutation (GrantStore, "household sign-in"); absence is refusal, so nothing is queued or reconciled later.
 * Any change of the household's members, addresses, password or switch, and "sign out every device", deletes all of its
 * records at once (one household-wide ending); signing out one device or one profile, and expiry, delete just those.
 * Connections close by key in the same step (Connections), before the state file write is awaited.
 *
 * Nothing secret is stored or logged: the password as a salted scrypt hash, a device secret and a token as SHA-256.
 */
import { createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { clientNetwork } from './client-ip.js';
import { normalizeOrigin, routedOrigins, type HouseholdAddressEntry, type LegacyAddressRule } from './household-addresses.js';
import { AttemptCounter } from './rate-limit.js';
import type { GrantStore } from './store.js';
import type { HouseholdDeviceSession, HouseholdLoginState, HouseholdPasswordHash } from './types.js';

/** The browser carrier: a host-only, Secure, HttpOnly cookie no other host can set or read. */
export const DEVICE_COOKIE = '__Host-jellypass_device';
/** The cookieless carrier: a device secret, asked for explicitly and sent in this header. Never in a URL. */
export const DEVICE_HEADER = 'x-jellypass-device';
/** Every device secret looks like this, so one that ends up in a URL is recognised and refused. */
export const DEVICE_SECRET_PATTERN = /jpd_[A-Za-z0-9_-]{43}/;
/** Every TV pairing handle (household-pairing.ts) looks like this, and is refused in a URL alike. */
export const PAIRING_HANDLE_PATTERN = /jpp_[A-Za-z0-9_-]{43}/;

/** A household password's length in code points after NFC normalisation, at setup and at unlock alike. */
export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 256;
/** The scrypt parameters a new password is hashed with (32 MiB). */
const DEFAULT_SCRYPT = { N: 2 ** 15, r: 8, p: 1, keyLength: 32 };
/** Most memory (128·N·r bytes) and work (N·r·p) one stored or configured scrypt derivation may take. */
const SCRYPT_MAX_MEMORY_BYTES = 128 * 1024 * 1024;
const SCRYPT_MAX_WORK = 2 ** 22;

/** A device session ends after this long unused, and this long after it was created in any case. */
export const SESSION_IDLE_MS = 90 * 24 * 60 * 60 * 1000;
export const MAX_SESSION_AGE_MS = 400 * 24 * 60 * 60 * 1000;
/** A session's last use is saved at most this often. */
export const LAST_SEEN_WRITE_MS = 60 * 60 * 1000;
export const MAX_SESSIONS_PER_HOUSEHOLD = 50;
export const MAX_TOKENS_PER_SESSION = 16;
const MAX_LABEL_LENGTH = 60;
/** How often sessions past their expiry are ended, so their idle connections close too. */
const EXPIRY_SWEEP_MS = 60 * 1000;

/** Unlock limits (docs/household-access.md, "Limits"). */
const UNLOCK_WINDOW_MS = 5 * 60 * 1000;
const MAX_UNLOCKS_PER_NETWORK = 10;
const MAX_UNLOCK_NETWORKS = 10_000;
const UNLOCK_SLOTS = 2;
const MAX_WAITING = 16;
const MAX_WAITING_PER_HOUSEHOLD = 8;
const QUEUE_DEADLINE_MS = 5_000;

export type LoginErrorCode = 'household_not_found' | 'password_invalid' | 'household_password_not_set' | 'household_sign_in_required_on' | 'device_not_found' | 'household_sign_in_changed';

/** A refusal of the administrator's household sign-in controls, with its HTTP status. */
export class HouseholdLoginError extends Error {
  public constructor(message: string, public readonly code: LoginErrorCode, public readonly status: number) {
    super(message);
    this.name = 'HouseholdLoginError';
  }
}

/**
 * A state file write that failed after it ended access: the ending is in effect in memory (refused, connections
 * closed), and the store retries the write until it is saved.
 */
export class StateNotSavedError extends Error {
  public constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'StateNotSavedError';
  }
}

/** What one store mutation ended, as the keys connections are closed by (see Connections). */
export interface LoginEnding {
  /** Households whose every device session ended: their protected connections close. */
  households: Set<string>;
  /** Of those, households whose switch was just turned on: every connection closes, those let in without it too. */
  switchedOn: Set<string>;
  sessions: Set<string>;
  tokens: Set<string>;
}

export function emptyEnding(): LoginEnding {
  return { households: new Set(), switchedOn: new Set(), sessions: new Set(), tokens: new Set() };
}

/** SHA-256 of a Jellyfin token, as recorded (hex). */
export function tokenHash(token: string): string {
  return createHash('sha256').update(`jellypass-token\n${token}`).digest('hex');
}

/** SHA-256 of a device secret, as recorded (hex). */
export function secretHash(secret: string): string {
  return createHash('sha256').update(`jellypass-device\n${secret}`).digest('hex');
}

/** When a session ends unless used again: idle expiry, capped by its absolute age. */
export function sessionExpiresAt(session: Readonly<HouseholdDeviceSession>): number {
  return Math.min(Date.parse(session.lastSeenAt) + SESSION_IDLE_MS, Date.parse(session.createdAt) + MAX_SESSION_AGE_MS);
}

/**
 * What a household's device sessions are valid under, versioned: its configured members, every origin that actually
 * routes to it (the address map and the legacy rule as the resolver reads them; none without the household listener)
 * and the Jellyfin it relays to. Canonical, so renames, reordering and equivalent spellings change nothing.
 */
export function loginFingerprint(input: { members: readonly string[]; entry?: HouseholdAddressEntry | undefined; householdId: string; legacy?: LegacyAddressRule | undefined; routes: boolean; backend: string }): string {
  const members = [...new Set(input.members.map((id) => id.trim().toLowerCase().replace(/[-{}]/g, '')))].sort();
  const origins = input.routes ? routedOrigins(input.householdId, input.entry, input.legacy) : [];
  let backend = input.backend;
  try {
    backend = new URL(input.backend).href;
  } catch {
    // Kept as given.
  }
  return createHash('sha256').update(JSON.stringify({ v: 1, members, origins, backend })).digest('hex');
}

/**
 * Why a household password is refused, or undefined: MIN_PASSWORD_LENGTH to MAX_PASSWORD_LENGTH code points after NFC
 * normalisation, no control characters. The same rule at setup and at unlock.
 */
export function passwordProblem(password: unknown): string | undefined {
  if (typeof password !== 'string' || password.length > MAX_PASSWORD_LENGTH * 4) return `password must be ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters`;
  const normalized = password.normalize('NFC');
  const length = [...normalized].length;
  if (length < MIN_PASSWORD_LENGTH || length > MAX_PASSWORD_LENGTH) return `password must be ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters`;
  if (/[\u0000-\u001f\u007f]/.test(normalized)) return 'password must not contain control characters';
  return undefined;
}

/** Whether stored scrypt parameters are a valid hash within the memory and work bounds. */
export function validPasswordHash(value: unknown): value is HouseholdPasswordHash {
  if (!value || typeof value !== 'object') return false;
  const hash = value as Record<string, unknown>;
  const { N, r, p, keyLength } = hash;
  return hash.algorithm === 'scrypt' && [N, r, p, keyLength].every((field) => Number.isSafeInteger(field) && (field as number) >= 1)
    && ((N as number) & ((N as number) - 1)) === 0 && 128 * (N as number) * (r as number) <= SCRYPT_MAX_MEMORY_BYTES
    && (N as number) * (r as number) * (p as number) <= SCRYPT_MAX_WORK && (keyLength as number) <= 64
    && typeof hash.salt === 'string' && /^[A-Za-z0-9+/]{16,}={0,2}$/.test(hash.salt)
    && typeof hash.hash === 'string' && /^[A-Za-z0-9+/]{16,}={0,2}$/.test(hash.hash);
}

export async function hashPassword(password: string, parameters = DEFAULT_SCRYPT): Promise<HouseholdPasswordHash> {
  const salt = randomBytes(16);
  const hash = await derive(password.normalize('NFC'), salt, parameters);
  return { algorithm: 'scrypt', ...parameters, salt: salt.toString('base64'), hash: hash.toString('base64') };
}

async function verifyPassword(password: string, stored: Readonly<HouseholdPasswordHash>): Promise<boolean> {
  const expected = Buffer.from(stored.hash, 'base64');
  const actual = await derive(password.normalize('NFC'), Buffer.from(stored.salt, 'base64'), stored);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function derive(password: string, salt: Buffer, parameters: { N: number; r: number; p: number; keyLength: number }): Promise<Buffer> {
  const options: ScryptOptions = { N: parameters.N, r: parameters.r, p: parameters.p, maxmem: SCRYPT_MAX_MEMORY_BYTES + 32 * 1024 * 1024 };
  return new Promise((resolve, reject) => {
    scrypt(password, salt, parameters.keyLength, options, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

/** The device cookie a browser is given at unlock: host-only, Secure, HttpOnly, Lax, for MAX_SESSION_AGE_MS at most. */
export function deviceCookie(secret: string): string {
  return `${DEVICE_COOKIE}=${secret}; Path=/; Max-Age=${Math.floor(MAX_SESSION_AGE_MS / 1000)}; Secure; HttpOnly; SameSite=Lax`;
}

export function expiredDeviceCookie(): string {
  return `${DEVICE_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`;
}

/** Every device secret a request carries: each device cookie (a browser may send several) and each header line. */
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
      if (at >= 0 && part.slice(0, at).trim() === DEVICE_COOKIE) cookies.push(part.slice(at + 1).trim());
    }
  }
  return { cookies: cookies.filter(Boolean), headers };
}

/**
 * Whether a request target holds something shaped like a device secret or a TV pairing handle, as sent or
 * percent-decoded, each escape on its own (so a malformed escape elsewhere hides nothing; a secret is ASCII, so only
 * ASCII escapes matter). A pairing handle is refused on every household address, whatever its switches (the one
 * exception to "a household with the switch off works as before").
 *
 * The bound: the target is checked as sent and after each of three decoding passes, so a secret encoded up to three
 * times over (`%25252541` for `A`) is found, and one encoded four or more times is not. Neither Jellyfin nor a browser
 * decodes a path or query more than twice (the request target once, UrlDecodeQueryFeature once more), so a secret
 * hidden deeper is never read as one; the check only keeps secrets out of Jellyfin's and proxies' logs, while the secret
 * in a URL authorizes nothing (only the cookie and the device header do).
 */
export function secretInTarget(target: string): boolean {
  let text = target;
  for (let round = 0; round <= 3; round += 1) {
    if (DEVICE_SECRET_PATTERN.test(text) || PAIRING_HANDLE_PATTERN.test(text)) return true;
    const decoded = text.replace(/%([0-7][0-9A-Fa-f])/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    if (decoded === text) return false;
    text = decoded;
  }
  return false;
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

/** The unlock limits' client network: an IPv4 address, or an IPv6 /56 (after main's proxy trust and NAT64 mapping). */
export function unlockNetwork(address: string): string {
  const network = clientNetwork(address);
  const v6 = /^([0-9a-f]+):([0-9a-f]+):([0-9a-f]+):([0-9a-f]+)::\/64$/i.exec(network);
  if (!v6) return network;
  const fourth = (Number.parseInt(v6[4] as string, 16) & 0xff00).toString(16);
  return `${v6[1]}:${v6[2]}:${v6[3]}:${fourth}::/56`;
}

/**
 * The strict check of GrantState.householdLogins, on load and before every write: anything malformed refuses the
 * file (JellyPass does not start) rather than turning a switch off. Returns why, or undefined when it is valid.
 */
export function loginStateProblem(value: unknown, groupIds: ReadonlySet<string>): string | undefined {
  const record = (entry: unknown): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry);
  const instant = (entry: unknown) => typeof entry === 'string' && Number.isFinite(Date.parse(entry));
  const hex = (entry: string, length: number) => new RegExp(`^[0-9a-f]{${length}}$`).test(entry);
  if (!record(value)) return 'householdLogins must be an object';
  const owners = new Set<string>();
  for (const [householdId, login] of Object.entries(value)) {
    if (!groupIds.has(householdId)) return `householdLogins names unknown household ${householdId}`;
    if (!record(login) || typeof login.required !== 'boolean' || !record(login.sessions)) return `householdLogins.${householdId} is malformed`;
    if (Object.keys(login).some((key) => !['required', 'password', 'passwordChangedAt', 'fingerprint', 'sessions'].includes(key))) return `householdLogins.${householdId} has unknown fields`;
    if (login.password !== undefined && !validPasswordHash(login.password)) return `householdLogins.${householdId}.password is malformed`;
    if (login.required && login.password === undefined) return `householdLogins.${householdId} requires sign-in without a password`;
    if (login.passwordChangedAt !== undefined && !instant(login.passwordChangedAt)) return `householdLogins.${householdId}.passwordChangedAt is malformed`;
    if (login.fingerprint !== undefined && (typeof login.fingerprint !== 'string' || !hex(login.fingerprint, 64))) return `householdLogins.${householdId}.fingerprint is malformed`;
    const sessions = Object.entries(login.sessions);
    if (sessions.length > MAX_SESSIONS_PER_HOUSEHOLD) return `householdLogins.${householdId} has too many sessions`;
    if (sessions.length > 0 && (!login.required || login.fingerprint === undefined)) return `householdLogins.${householdId} has sessions while it does not require sign-in`;
    for (const [sessionId, session] of sessions) {
      if (!hex(sessionId, 32) || !record(session) || typeof session.secretHash !== 'string' || !hex(session.secretHash, 64)
        || (session.carrier !== 'cookie' && session.carrier !== 'device') || typeof session.label !== 'string' || session.label.length > MAX_LABEL_LENGTH
        || typeof session.origin !== 'string' || !instant(session.createdAt) || !instant(session.lastSeenAt) || !record(session.tokens)
        || (session.pending !== undefined && (typeof session.pending !== 'string' || !hex(session.pending, 32)))) {
        return `householdLogins.${householdId}.sessions.${sessionId} is malformed`;
      }
      try {
        if (normalizeOrigin(session.origin) !== session.origin) throw new Error('not normalized');
      } catch {
        return `householdLogins.${householdId}.sessions.${sessionId}.origin is malformed`;
      }
      const tokens = Object.entries(session.tokens);
      if (tokens.length > MAX_TOKENS_PER_SESSION) return `householdLogins.${householdId}.sessions.${sessionId} has too many tokens`;
      for (const [hash, token] of tokens) {
        if (!hex(hash, 64) || !record(token) || typeof token.userId !== 'string' || !token.userId || !instant(token.at)
          || (token.pending !== undefined && (typeof token.pending !== 'string' || !hex(token.pending, 32)))) return `householdLogins.${householdId} has a malformed token`;
        if (owners.has(hash)) return 'householdLogins records one token twice';
        owners.add(hash);
      }
    }
  }
  return undefined;
}

/** A connection a household address let in, closed when what let it in ends (see Connections). */
export interface Admission {
  readonly householdId: string;
  /** Let in under the switch (a protected household); otherwise passively registered (switch off). */
  readonly protected: boolean;
  readonly sessionId?: string | undefined;
  readonly tokenHash?: string | undefined;
  /** Protected: the household's generation when it was let in (see GrantStore.loginAdmissionLive). */
  readonly generation?: string | undefined;
  /** Switch off: how many times the switch had been turned on when it was let in (see GrantStore.loginSwitchedOn). */
  readonly switchedOn?: number | undefined;
  /** Set once it was ended while its connection was open: its relay must not start an upstream request or answer. */
  ended: boolean;
}

/**
 * A device session or token recorded as pending and saved (GrantStore.addLoginSession, addLoginToken), not yet usable.
 * publish() rechecks, synchronously, everything the record was decided against, and `still()` (the caller's own checks:
 * its admission not ended, its answer still deliverable), then makes it usable and starts its save; false (the record
 * removed, as any ending) if anything changed. The caller publishes it right before it writes the answer that hands it
 * out, with nothing awaited in between, and abandons it (removed) when it will not answer. Either happens once.
 */
export interface LoginGrant {
  publish(still?: () => boolean): boolean;
  abandon(): void;
}

/**
 * Every open connection on a household address, by what let it in. close() never throws into the store: each
 * connection is destroyed on its own.
 */
export class Connections {
  readonly #open = new Map<Admission, () => void>();

  public add(admission: Admission, destroy: () => void): () => void {
    this.#open.set(admission, destroy);
    return () => this.#open.delete(admission);
  }

  public get size(): number {
    return this.#open.size;
  }

  /** Ends and destroys every connection an ending covers. Reads no membership or address data. */
  public close(ending: LoginEnding): void {
    for (const [admission, destroy] of [...this.#open]) {
      const covered = (ending.households.has(admission.householdId) && (admission.protected || ending.switchedOn.has(admission.householdId)))
        || (admission.sessionId !== undefined && ending.sessions.has(admission.sessionId))
        || (admission.tokenHash !== undefined && ending.tokens.has(admission.tokenHash));
      if (!covered) continue;
      admission.ended = true;
      this.#open.delete(admission);
      try {
        destroy();
      } catch {
        // One connection's failure never stops the others closing.
      }
    }
  }
}

/** Why an unlock could not run its password check. */
export type LimitRefusal = { status: 'limited'; retryAfterSeconds: number } | { status: 'busy' } | { status: 'left' };

interface Waiter {
  household: string;
  start: () => void;
}

/**
 * Bounds unlocks (docs/household-access.md, "Limits"): MAX_UNLOCKS_PER_NETWORK attempts per UNLOCK_WINDOW_MS per client
 * network; one active or queued attempt per network; UNLOCK_SLOTS password checks at once process-wide, one per
 * household; at most MAX_WAITING waiting, MAX_WAITING_PER_HOUSEHOLD per household, served oldest eligible first, never
 * evicted once admitted, removed when they leave, and answered busy after QUEUE_DEADLINE_MS. The administrator's password
 * changes use a slot of their own.
 */
export class UnlockLimiter {
  readonly #attempts: AttemptCounter;
  readonly #networks = new Set<string>();
  readonly #running = new Set<string>();
  readonly #waiting: Waiter[] = [];
  #admin: Promise<unknown> = Promise.resolve();

  public constructor(now?: () => number) {
    this.#attempts = new AttemptCounter({ windowMs: UNLOCK_WINDOW_MS, maxKeys: MAX_UNLOCK_NETWORKS, ...(now ? { now } : {}) });
  }

  public async run<T>(network: string, household: string, signal: AbortSignal | undefined, task: () => Promise<T>): Promise<{ value: T } | LimitRefusal> {
    if (this.#attempts.attempts(network) >= MAX_UNLOCKS_PER_NETWORK) {
      return { status: 'limited', retryAfterSeconds: Math.max(1, Math.ceil(this.#attempts.resetsIn(network) / 1000)) };
    }
    if (this.#networks.has(network)) return { status: 'busy' };
    this.#attempts.increment(network);
    this.#networks.add(network);
    try {
      if (!this.#mayStart(household)) {
        if (this.#waiting.length >= MAX_WAITING || this.#waiting.filter((waiter) => waiter.household === household).length >= MAX_WAITING_PER_HOUSEHOLD) return { status: 'busy' };
        const waited = await this.#wait(household, signal);
        if (waited) return waited;
      }
      this.#running.add(household);
      try {
        return { value: await task() };
      } finally {
        this.#running.delete(household);
        this.#next();
      }
    } finally {
      this.#networks.delete(network);
    }
  }

  /** The administrator's own slot, one derivation at a time. */
  public admin<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#admin.then(task, task);
    this.#admin = run.catch(() => undefined);
    return run;
  }

  #mayStart(household: string): boolean {
    return this.#running.size < UNLOCK_SLOTS && !this.#running.has(household) && !this.#waiting.some((waiter) => waiter.household === household);
  }

  #wait(household: string, signal: AbortSignal | undefined): Promise<LimitRefusal | undefined> {
    return new Promise((resolve) => {
      const leave = (refusal: LimitRefusal | undefined) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const at = this.#waiting.indexOf(waiter);
        if (at >= 0) this.#waiting.splice(at, 1);
        resolve(refusal);
      };
      const waiter: Waiter = { household, start: () => leave(undefined) };
      const onAbort = () => leave({ status: 'left' });
      // Not unref'd: a waiter is always someone's open request, and the deadline is its answer. (Unref'd, nothing else may
      // keep the event loop alive while the queue is all there is, and the answer is never given.)
      const timer = setTimeout(() => leave({ status: 'busy' }), QUEUE_DEADLINE_MS);
      if (signal?.aborted) return resolve({ status: 'left' });
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#waiting.push(waiter);
    });
  }

  /** Starts the oldest waiter whose household is not checking a password now, while a slot is free. */
  #next(): void {
    while (this.#running.size < UNLOCK_SLOTS) {
      const waiter = this.#waiting.find((candidate) => !this.#running.has(candidate.household));
      if (!waiter) return;
      // Held for it before it resumes, so no newcomer takes its slot meanwhile.
      this.#running.add(waiter.household);
      waiter.start();
    }
  }
}

/** What an unlock came to. */
export type UnlockResult =
  | { status: 'unlocked'; secret: string; device: DeviceView; grant: LoginGrant }
  | { status: 'invalid_password' | 'not_set_up' | 'changed' | 'not_saved' }
  | LimitRefusal;

/** A device session as the administrator and the device see it: never its secret or tokens. */
export interface DeviceView {
  id: string;
  label: string;
  carrier: 'cookie' | 'device';
  origin: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  profiles: number;
}

export interface HouseholdLoginView {
  required: boolean;
  passwordSet: boolean;
  passwordChangedAt: string | null;
  devices: DeviceView[];
}

export function deviceView(id: string, session: Readonly<HouseholdDeviceSession>): DeviceView {
  return {
    id,
    label: session.label,
    carrier: session.carrier,
    origin: session.origin,
    createdAt: session.createdAt,
    lastSeenAt: session.lastSeenAt,
    expiresAt: new Date(sessionExpiresAt(session)).toISOString(),
    profiles: Object.keys(session.tokens).length,
  };
}

export interface HouseholdLoginOptions {
  /** scrypt parameters for new passwords (tests use cheap ones). */
  scrypt?: { N: number; r: number; p: number; keyLength: number };
  /** How often expired sessions are swept (default EXPIRY_SWEEP_MS). */
  expirySweepMs?: number;
  /** TV pairing's clock (household-pairing.ts; tests move it on). */
  pairingClock?: () => number;
}

/**
 * Household sign-in's asynchronous work around the store's synchronous records: checking passwords within the unlock
 * limits, and the administrator's controls. Every decision to grant is the store's (addLoginSession, addLoginToken).
 */
/** What an unlock began under (see HouseholdLogin.begin). */
export interface UnlockStart {
  readonly householdId: string;
  readonly origin: string;
  readonly generation: string;
  readonly stored: HouseholdPasswordHash;
  readonly replaces: string | undefined;
}

export class HouseholdLogin {
  public readonly connections = new Connections();
  /** Settles once the endings found at startup were saved, or their first write failed (see GrantStore.configureLogin). */
  public ready: Promise<void> = Promise.resolve();
  public readonly store: GrantStore;
  readonly #limiter = new UnlockLimiter();
  readonly #scrypt: { N: number; r: number; p: number; keyLength: number };
  readonly #sweepMs: number;
  #timer: NodeJS.Timeout | undefined;

  public constructor(store: GrantStore, options: HouseholdLoginOptions = {}) {
    this.store = store;
    this.#scrypt = options.scrypt ?? DEFAULT_SCRYPT;
    this.#sweepMs = options.expirySweepMs ?? EXPIRY_SWEEP_MS;
  }

  /** Starts the expiry sweep. */
  public start(): void {
    this.#timer ??= setInterval(() => this.store.sweepLoginSessions(), this.#sweepMs);
    this.#timer.unref();
  }

  public close(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /**
   * What an unlock is decided against, captured when its request arrives, before its body is read: the household's
   * generation, the password it must match, and the device's live session it replaces (from `presented`, the device's
   * own secrets in the carrier it unlocks for). Undefined when the household has no sign-in to unlock.
   */
  public begin(householdId: string, origin: string, presented: readonly string[]): UnlockStart | undefined {
    const login = this.store.householdLogin(householdId);
    if (!login?.required || !login.password) return undefined;
    const replaces = presented.map((secret) => this.store.loginSession(householdId, origin, secretHash(secret))?.id).find(Boolean);
    return { householdId, origin, generation: this.store.loginGeneration(householdId), stored: login.password, replaces };
  }

  /**
   * Checks the password within the unlock limits, then asks the store to record a session (see addLoginSession), which
   * decides against what begin() captured: a change since (the password, an ending, the replaced session signed out)
   * commits nothing. An unlocked session is usable only once the caller publishes its `grant` as it answers.
   */
  public async unlock(start: UnlockStart, input: { password: unknown; carrier: 'cookie' | 'device'; label: string; network: string; signal?: AbortSignal }): Promise<UnlockResult> {
    const { householdId, origin, generation, stored, replaces } = start;
    const valid = passwordProblem(input.password) === undefined;
    const checked = await this.#limiter.run(input.network, householdId, input.signal, async () => valid && verifyPassword(input.password as string, stored));
    if (!('value' in checked)) return checked;
    if (!checked.value) return { status: 'invalid_password' };
    if (input.signal?.aborted) return { status: 'left' };
    const secret = `jpd_${randomBytes(32).toString('base64url')}`;
    const added = await this.store.addLoginSession({
      householdId,
      origin,
      generation,
      passwordHash: stored.hash,
      ...(replaces ? { replaces } : {}),
      carrier: input.carrier,
      label: input.label.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_LABEL_LENGTH) || (input.carrier === 'cookie' ? 'Web browser' : 'Device'),
      secretHash: secretHash(secret),
    });
    if (typeof added !== 'object') return { status: added };
    return { status: 'unlocked', secret, device: deviceView(added.id, added.session), grant: added };
  }

  public view(householdId: string): HouseholdLoginView {
    this.#requireHousehold(householdId);
    const login = this.store.householdLogin(householdId);
    return {
      required: login?.required ?? false,
      passwordSet: login?.password !== undefined,
      passwordChangedAt: login?.passwordChangedAt ?? null,
      devices: Object.entries(login?.sessions ?? {}).filter(([, session]) => session.pending === undefined).map(([id, session]) => deviceView(id, session))
        .sort((left, right) => right.lastSeenAt.localeCompare(left.lastSeenAt)),
    };
  }

  /** Sets or changes the password: every device of the household is signed out (S1). */
  public async setPassword(householdId: string, password: unknown): Promise<HouseholdLoginView> {
    this.#requireHousehold(householdId);
    const problem = passwordProblem(password);
    if (problem) throw new HouseholdLoginError(problem, 'password_invalid', 400);
    const generation = this.store.loginGeneration(householdId);
    const hash = await this.#limiter.admin(() => hashPassword(password as string, this.#scrypt));
    await this.store.setLoginPassword(householdId, hash, generation);
    return this.view(householdId);
  }

  public async clearPassword(householdId: string): Promise<HouseholdLoginView> {
    this.#requireHousehold(householdId);
    await this.store.clearLoginPassword(householdId);
    return this.view(householdId);
  }

  public async setRequired(householdId: string, required: boolean): Promise<HouseholdLoginView> {
    this.#requireHousehold(householdId);
    await this.store.setLoginRequired(householdId, required);
    return this.view(householdId);
  }

  /** Signs every device out (S1), or one (S2). */
  public async signOut(householdId: string, sessionId?: string): Promise<HouseholdLoginView> {
    this.#requireHousehold(householdId);
    if (sessionId === undefined) await this.store.endLoginHousehold(householdId);
    else if (!await this.store.endLoginSession(householdId, sessionId)) throw new HouseholdLoginError('device not found', 'device_not_found', 404);
    return this.view(householdId);
  }

  #requireHousehold(householdId: string): void {
    if (!this.store.getGroup(householdId)) throw new HouseholdLoginError('household not found', 'household_not_found', 404);
  }
}

export type { HouseholdLoginState };
