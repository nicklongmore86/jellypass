import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { JellyfinError, type JellyfinClient } from './jellyfin.js';
import { AttemptCounter, KnownNetworks, WaitingPlaces } from './rate-limit.js';

const SESSION_SECONDS = 12 * 60 * 60;
const FAILURE_WINDOW_MS = 5 * 60 * 1000;
const MAX_FAILURES = 8;
const MAX_FAILURE_CLIENTS = 10_000;
const NAME_FAILURE_WINDOW_MS = 15 * 60 * 1000;
/** Failures for one name from one client address before that pair is refused outright. */
const MAX_NAME_CLIENT_FAILURES = 10;
const MAX_FAILURE_NAME_CLIENTS = 10_000;
/** Failures for one name, from any address, before its sign-ins start to be slowed down. */
const NAME_FAILURES_BEFORE_DELAY = 5;
const MAX_FAILURE_NAMES = 10_000;
const MAX_WAITING_PER_NAME = 16;
const MAX_WAITING = 256;
const MAX_KNOWN_NETWORKS = 64;
const KNOWN_NETWORK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Sign-in log lines (see SignInLog): per outcome for one address in FAILURE_WINDOW_MS, and for all in each minute. */
const SIGN_IN_LOG_PER_CLIENT = { signed_in: 20, refused: MAX_FAILURES, limited: 1, unavailable: 3 } as const;
const SIGN_IN_LOG_WINDOW_MS = 60 * 1000;
const SIGN_IN_LOG_LINES = 60;
const MAX_USERNAME_LENGTH = 256;
const MAX_PASSWORD_LENGTH = 4096;
const DEFAULT_LOGIN_FAILURE_DELAY_MS = 1000;
const DEFAULT_NAME_DELAY_STEP_MS = 250;
const DEFAULT_NAME_DELAY_MAX_MS = 5000;
const DEFAULT_RECHECK_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_RECHECK_RETRY_MS = 30 * 1000;

/** Plain-HTTP (LAN) session cookie. Over HTTPS the `__Host-` name is used instead; see {@link sessionCookieName}. */
const SESSION_COOKIE = 'jellypass_session';
const HOST_SESSION_COOKIE = `__Host-${SESSION_COOKIE}`;

export interface WebAuthOptions {
  /** The least time a refused administrator sign-in takes, in milliseconds (default one second). */
  loginFailureDelayMs?: number;
  /**
   * The first added wait, in milliseconds, before a sign-in for a name that has failed often (default 250); it doubles
   * with each further failure, up to {@link nameDelayMaxMs}.
   */
  nameDelayStepMs?: number;
  /** The longest added wait before a sign-in for a name that has failed often, in milliseconds (default five seconds). */
  nameDelayMaxMs?: number;
  /** How often each session's administrator is checked again at Jellyfin, in milliseconds (default five minutes). */
  recheckIntervalMs?: number;
  /** How long a session waits before retrying a check Jellyfin failed to answer, in milliseconds (default 30 seconds). */
  recheckRetryMs?: number;
  now?: () => number;
}

/** What the admin sign-in needs from Jellyfin: the sign-in itself, and a user read with JellyPass's API key. */
export type AdministratorDirectory = Pick<JellyfinClient, 'authenticateAdministrator' | 'getUser'>;

export type SessionState =
  | { status: 'active'; username: string }
  | { status: 'none' }
  /** The session's administrator is due a check that Jellyfin did not answer; the session is kept but not honoured. */
  | { status: 'unavailable' };

interface Session {
  userId: string;
  username: string;
  expiresAt: number;
  checkedAt: number;
  retryAt: number;
  check?: Promise<void>;
}

export class WebAuth {
  readonly #jellyfin: AdministratorDirectory;
  readonly #sessions = new Map<string, Session>();
  readonly #now: () => number;
  readonly #failures: AttemptCounter;
  readonly #nameClientFailures: AttemptCounter;
  readonly #nameFailures: AttemptCounter;
  /** Attempts under way, by the same keys as the failures: each holds a place in its limits until it is decided. */
  readonly #clientAttempts = new Map<string, number>();
  readonly #nameClientAttempts = new Map<string, number>();
  readonly #nameAttempts = new Map<string, number>();
  readonly #waiting = new WaitingPlaces({ perKey: MAX_WAITING_PER_NAME, total: MAX_WAITING });
  readonly #knownNetworks: KnownNetworks;
  readonly #log: SignInLog;
  readonly #loginFailureDelayMs: number;
  readonly #nameDelayStepMs: number;
  readonly #nameDelayMaxMs: number;
  readonly #recheckIntervalMs: number;
  readonly #recheckRetryMs: number;

  public constructor(jellyfin: AdministratorDirectory, options: WebAuthOptions = {}) {
    this.#jellyfin = jellyfin;
    this.#now = options.now ?? Date.now;
    this.#failures = new AttemptCounter({ windowMs: FAILURE_WINDOW_MS, maxKeys: MAX_FAILURE_CLIENTS, now: this.#now });
    this.#nameClientFailures = new AttemptCounter({
      windowMs: NAME_FAILURE_WINDOW_MS,
      maxKeys: MAX_FAILURE_NAME_CLIENTS,
      now: this.#now,
    });
    this.#nameFailures = new AttemptCounter({ windowMs: NAME_FAILURE_WINDOW_MS, maxKeys: MAX_FAILURE_NAMES, now: this.#now });
    this.#knownNetworks = new KnownNetworks({ perHousehold: MAX_KNOWN_NETWORKS, ttlMs: KNOWN_NETWORK_TTL_MS, now: this.#now });
    this.#log = new SignInLog(this.#now);
    this.#loginFailureDelayMs = options.loginFailureDelayMs ?? DEFAULT_LOGIN_FAILURE_DELAY_MS;
    this.#nameDelayStepMs = options.nameDelayStepMs ?? DEFAULT_NAME_DELAY_STEP_MS;
    this.#nameDelayMaxMs = options.nameDelayMaxMs ?? DEFAULT_NAME_DELAY_MAX_MS;
    this.#recheckIntervalMs = options.recheckIntervalMs ?? DEFAULT_RECHECK_INTERVAL_MS;
    this.#recheckRetryMs = options.recheckRetryMs ?? DEFAULT_RECHECK_RETRY_MS;
  }

  /**
   * Administrator sign-in. Only a sign-in that works is answered at once. Every other attempt, whatever went wrong (a
   * malformed body, an unknown name, a wrong password, a user who is not an enabled administrator, or Jellyfin failing to
   * answer), resolves null no sooner than #loginFailureDelayMs after it started, and Jellyfin's own text never leaves
   * this method.
   *
   * Failures are counted per client address, per (normalised name, client address) and per normalised name, each
   * whether or not Jellyfin has such a user, so no limit says anything about which accounts exist. The first two refuse
   * outright: either reached rejects with `too_many_login_attempts`, also no sooner than the delay, without asking
   * Jellyfin. The per-name count can add a bounded wait before Jellyfin is asked. The waiting room is bounded per name
   * and overall. Networks with a recent administrator sign-in skip this wait and still have their own attempt limits.
   *
   * An attempt takes its place in all three before Jellyfin is asked and holds it until Jellyfin has answered, so
   * attempts sent at once are limited like attempts one after another. Then a refused attempt becomes a failure, one that
   * worked gives its place back, and so does one Jellyfin failed to decide (see {@link undecided}): an outage refuses
   * nobody, though it still counts towards the name's wait. A disconnected client gives back an unsent attempt.
   */
  public async login(username: unknown, password: unknown, clientId: string, signal?: AbortSignal): Promise<{ token: string; username: string } | null> {
    if (signal?.aborted) return null;
    const started = performance.now();
    const floor = () => delay(Math.max(0, this.#loginFailureDelayMs - (performance.now() - started)), undefined, { signal })
      .catch((error: unknown) => { if (!signal?.aborted) throw error; });
    const limited = async () => {
      this.#log.write('limited', clientId);
      await floor();
      throw new Error('too_many_login_attempts');
    };
    const name = typeof username === 'string' ? username.trim() : '';
    const nameKey = usernameKey(name);
    const nameClientKey = `${clientId}\u0000${nameKey}`;
    if (this.#failures.attempts(clientId) + (this.#clientAttempts.get(clientId) ?? 0) >= MAX_FAILURES
      || this.#nameClientFailures.attempts(nameClientKey) + (this.#nameClientAttempts.get(nameClientKey) ?? 0) >= MAX_NAME_CLIENT_FAILURES) {
      return limited();
    }
    const nameDelay = this.#knownNetworks.has('admin', clientId)
      ? 0
      : this.#nameDelayMs(this.#nameFailures.attempts(nameKey) + (this.#nameAttempts.get(nameKey) ?? 0));
    const leave = nameDelay > 0 ? this.#waiting.take(nameKey) : undefined;
    if (nameDelay > 0 && !leave) return limited();
    // Nothing is awaited between the check above and these.
    const attempts: Array<[Map<string, number>, string]> = [
      [this.#clientAttempts, clientId], [this.#nameClientAttempts, nameClientKey], [this.#nameAttempts, nameKey],
    ];
    for (const [counts, key] of attempts) adjust(counts, key, 1);
    let user: Awaited<ReturnType<AdministratorDirectory['authenticateAdministrator']>> = null;
    let decided = true;
    let failure: unknown;
    try {
      if (leave) {
        try {
          await delay(nameDelay, undefined, { signal });
        } catch (error) {
          if (!signal?.aborted) throw error;
        } finally {
          leave();
        }
      }
      if (signal?.aborted) return null;
      if (name && name.length <= MAX_USERNAME_LENGTH && typeof password === 'string' && password && password.length <= MAX_PASSWORD_LENGTH) {
        user = await this.#jellyfin.authenticateAdministrator(name, password);
      }
    } catch (error) {
      decided = !undecided(error);
      failure = error;
    } finally {
      // Release unsent attempts on disconnect. Once sent, keep the reservation through Jellyfin's answer, then
      // release it in the same turn as recording the outcome.
      for (const [counts, key] of attempts) adjust(counts, key, -1);
    }
    if (!user) {
      if (decided) {
        this.#failures.increment(clientId);
        this.#nameClientFailures.increment(nameClientKey);
      }
      this.#nameFailures.increment(nameKey);
      this.#log.write(decided ? 'refused' : 'unavailable', clientId, failure instanceof JellyfinError ? { status: failure.status } : {});
      await floor();
      return null;
    }
    this.#failures.delete(clientId);
    this.#nameClientFailures.delete(nameClientKey);
    this.#nameFailures.delete(nameKey);
    this.#knownNetworks.add('admin', clientId);
    this.#log.write('signed_in', clientId, { username: user.Name });
    if (signal?.aborted) return null;
    this.#purgeExpired();
    const now = this.#now();
    const token = randomBytes(32).toString('base64url');
    this.#sessions.set(sessionKey(token), {
      userId: user.Id,
      username: user.Name,
      expiresAt: now + SESSION_SECONDS * 1000,
      checkedAt: now,
      retryAt: 0,
    });
    return { token, username: user.Name };
  }

  /**
   * The session the request's cookie names. Every #recheckIntervalMs a session's administrator is read again with
   * JellyPass's API key (one read per session at a time, however many requests wait on it): a user Jellyfin no longer
   * has, or one who is no longer an enabled administrator, ends the session. A check Jellyfin fails to answer keeps the
   * session but does not honour it, and is not retried for #recheckRetryMs.
   */
  public async session(request: IncomingMessage): Promise<SessionState> {
    this.#purgeExpired();
    const token = cookieValue(request, sessionCookieName(isSecureRequest(request)));
    if (!token) return { status: 'none' };
    const key = sessionKey(token);
    const session = this.#sessions.get(key);
    if (!session) return { status: 'none' };
    if (this.#now() - session.checkedAt >= this.#recheckIntervalMs) {
      if (!session.check && this.#now() >= session.retryAt) {
        session.check = this.#recheck(key, session).finally(() => { delete session.check; });
      }
      if (session.check) await session.check;
      if (this.#sessions.get(key) !== session) return { status: 'none' };
      if (this.#now() - session.checkedAt >= this.#recheckIntervalMs) return { status: 'unavailable' };
    }
    return { status: 'active', username: session.username };
  }

  public logout(request: IncomingMessage): void {
    const token = cookieValue(request, sessionCookieName(isSecureRequest(request)));
    if (token) this.#sessions.delete(sessionKey(token));
  }

  #nameDelayMs(failures: number): number {
    if (failures < NAME_FAILURES_BEFORE_DELAY) return 0;
    const exponent = Math.min(failures - NAME_FAILURES_BEFORE_DELAY, 30);
    return Math.min(this.#nameDelayMaxMs, this.#nameDelayStepMs * 2 ** exponent);
  }

  async #recheck(key: string, session: Session): Promise<void> {
    let user: Awaited<ReturnType<AdministratorDirectory['getUser']>> | undefined;
    try {
      user = await this.#jellyfin.getUser(session.userId);
    } catch (error) {
      if (error instanceof JellyfinError && error.status === 404) {
        user = undefined;
      } else {
        session.retryAt = this.#now() + this.#recheckRetryMs;
        console.warn(JSON.stringify({
          level: 'warn',
          message: 'could not check an administrator session at Jellyfin',
          detail: error instanceof Error ? error.message : String(error),
        }));
        return;
      }
    }
    if (!user || user.Id !== session.userId || user.Policy?.IsAdministrator !== true || user.Policy?.IsDisabled === true) {
      this.#sessions.delete(key);
      return;
    }
    session.username = user.Name;
    session.checkedAt = this.#now();
    session.retryAt = 0;
  }

  #purgeExpired(): void {
    const now = this.#now();
    for (const [key, session] of this.#sessions) {
      if (session.expiresAt <= now) this.#sessions.delete(key);
    }
  }
}

/**
 * The session cookie's name. Over HTTPS it carries the `__Host-` prefix, so the browser only accepts it if it is Secure,
 * has Path=/ and no Domain: no sibling host under the same site (a household host, Seerr) can set or overwrite it. Plain
 * HTTP (a LAN address) cannot use the prefix and keeps the plain name. Each scheme reads only its own name, so a plain
 * cookie left over from an HTTPS sign-in before the prefix is ignored, and is cleared at the next sign-in or sign-out.
 */
export function sessionCookieName(secure: boolean): string {
  return secure ? HOST_SESSION_COOKIE : SESSION_COOKIE;
}

export function sessionCookie(token: string, secure: boolean): string[] {
  return [
    `${sessionCookieName(secure)}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_SECONDS}${secure ? '; Secure' : ''}`,
    ...(secure ? [expiredCookie(SESSION_COOKIE, true)] : []),
  ];
}

export function expiredSessionCookie(secure: boolean): string[] {
  return secure ? [expiredCookie(HOST_SESSION_COOKIE, true), expiredCookie(SESSION_COOKIE, true)] : [expiredCookie(SESSION_COOKIE, false)];
}

export function isSecureRequest(request: IncomingMessage): boolean {
  const forwarded = request.headers['x-forwarded-proto'];
  const protocol = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  return protocol?.split(',')[0]?.trim().toLowerCase() === 'https';
}

/**
 * Whether a state-changing request was sent by a page on the admin origin itself. Browsers send Sec-Fetch-Site with
 * every request, and page script cannot change it; when it is present it must be `same-origin` (`same-site`, from a
 * sibling host such as a household host or Seerr, is refused). Without it, Origin must name the admin origin: the host
 * the request was sent to, from Host only, with the scheme it arrived over. X-Forwarded-Host is never read, even from a
 * trusted proxy: a proxy that keeps Host (as Nginx Proxy Manager does) may still pass on a client's own X-Forwarded-Host,
 * which would let a page on a sibling host name its own origin as the admin one. When a proxy reports HTTPS only an https
 * Origin matches; otherwise either scheme does, since a proxy that terminates TLS may still report the plain hop it
 * forwarded over. A request with neither header (or `Origin: null`) is refused.
 */
export function isSameOriginRequest(request: IncomingMessage): boolean {
  const fetchSite = singleHeader(request.headers['sec-fetch-site']);
  if (fetchSite !== undefined) return fetchSite.trim().toLowerCase() === 'same-origin';
  const origin = singleHeader(request.headers.origin)?.trim();
  if (!origin || origin === 'null') return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.origin !== origin || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) return false;
  if (isSecureRequest(request) && parsed.protocol !== 'https:') return false;
  const host = request.headers.host;
  return host !== undefined && sameHost(parsed, host.trim());
}

/** Whether the request carries a session cookie under the name for its scheme (valid or not). */
export function hasSessionCookie(request: IncomingMessage): boolean {
  return cookieValue(request, sessionCookieName(isSecureRequest(request))) !== undefined;
}

function sameHost(origin: URL, host: string): boolean {
  if (!/^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/.test(host)) return false;
  try {
    return new URL(`${origin.protocol}//${host}`).host === origin.host;
  } catch {
    return false;
  }
}

function singleHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function expiredCookie(name: string, secure: boolean): string {
  return `${name}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;
}

type SignInOutcome = 'signed_in' | 'refused' | 'limited' | 'unavailable';

/**
 * One line for each administrator sign-in: its outcome and the client's address, and for one that worked the name
 * Jellyfin gives the administrator. A name that did not sign in is never written, as people type passwords into that
 * field, and neither is Jellyfin's own text, which may repeat it.
 *
 * Bounded, as anyone who reaches the admin listener can fail a sign-in: each address writes each outcome at most
 * {@link SIGN_IN_LOG_PER_CLIENT} times in {@link FAILURE_WINDOW_MS}, and all addresses together at most
 * {@link SIGN_IN_LOG_LINES} lines a minute. Sign-ins that worked have a share of their own, so failures never crowd one
 * out. What was left out is counted, and written with the first line of a later minute.
 */
class SignInLog {
  readonly #byClient: AttemptCounter;
  readonly #byKind: AttemptCounter;
  readonly #now: () => number;
  #leftOut = 0;
  #leftOutUntil = 0;

  public constructor(now: () => number) {
    this.#now = now;
    this.#byClient = new AttemptCounter({ windowMs: FAILURE_WINDOW_MS, maxKeys: MAX_FAILURE_CLIENTS, now });
    this.#byKind = new AttemptCounter({ windowMs: SIGN_IN_LOG_WINDOW_MS, maxKeys: 2, now });
  }

  public write(outcome: SignInOutcome, client: string, fields: { username?: string; status?: number } = {}): void {
    if (this.#leftOut > 0 && this.#now() >= this.#leftOutUntil) {
      console.warn(JSON.stringify({ level: 'warn', message: 'administrator sign-in lines left out of the log', notLogged: this.#leftOut }));
      this.#leftOut = 0;
    }
    if (this.#byClient.increment(`${outcome}\u0000${client}`) > SIGN_IN_LOG_PER_CLIENT[outcome]
      || this.#byKind.increment(outcome === 'signed_in' ? 'signed_in' : 'failed') > SIGN_IN_LOG_LINES) {
      if (this.#leftOut === 0) this.#leftOutUntil = this.#now() + SIGN_IN_LOG_WINDOW_MS;
      this.#leftOut += 1;
      return;
    }
    const level = outcome === 'signed_in' ? 'info' : outcome === 'unavailable' ? 'error' : 'warn';
    const line = JSON.stringify({ level, message: 'administrator sign-in', outcome, client, ...fields });
    if (level === 'info') console.log(line);
    else if (level === 'warn') console.warn(line);
    else console.error(line);
  }
}

/** Adds `by` to the count under `key`, dropping it at zero. */
function adjust(counts: Map<string, number>, key: string, by: number): void {
  const count = (counts.get(key) ?? 0) + by;
  if (count > 0) counts.set(key, count);
  else counts.delete(key);
}

/**
 * Whether a sign-in failed without Jellyfin deciding it: no answer, or a 5xx. Any other answer (Jellyfin refuses a
 * disabled user with a 403) decides it, as a wrong password does.
 */
function undecided(error: unknown): boolean {
  return !(error instanceof JellyfinError) || error.status >= 500;
}

/** Jellyfin matches names case-insensitively, so a name's failures are counted under one key however it is spelled. */
function usernameKey(username: string): string {
  return username.normalize('NFKC').toLowerCase().slice(0, MAX_USERNAME_LENGTH);
}

function sessionKey(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function cookieValue(request: IncomingMessage, name: string): string | undefined {
  for (const pair of request.headers.cookie?.split(';') ?? []) {
    const separator = pair.indexOf('=');
    if (separator < 0 || pair.slice(0, separator).trim() !== name) continue;
    return pair.slice(separator + 1).trim();
  }
  return undefined;
}
