/**
 * TV pairing on the Samsung app (docs/tv-addon.md, "Pairing on the Samsung app"; docs/household-access.md, "Pairing a
 * TV"): the one owner of its state. The screen (tv-pairing-screen.ts) only draws `view` and passes on OK and Back; the
 * fetch wrapper (`withDevice`) only asks `secretFor`.
 *
 * - **Where.** Only for the add-on's own household address (its exact origin), and only while Jellyfin web's login page
 *   is for that address (`loginShown`). Each time that page is reached, the household's status is read, as JSON, with
 *   the stored device secret if there is one. A household that does not require household sign-in, or where pairing is
 *   not available, sees nothing.
 * - **Pairing.** OK asks for a code; the code, the address to open and what to do are shown, and the claim is asked
 *   for, one request at a time, every `interval` seconds, until it is approved, ends or expires. A `429` waits as long
 *   as it says and keeps the code. A new code only on OK, never by itself.
 * - **Every run is numbered.** Back, a server change, leaving the login page and a new code each start a new run, and an
 *   answer or timer of an earlier run does nothing.
 * - **The secret.** Kept in `localStorage` under the exact origin, or in memory for this run if storage fails. A failed
 *   read or an unclear answer is unknown: only a status answer that says, for this address and the very secret it was
 *   sent, that the device is not unlocked deletes it. The secret goes only to its own origin, in the
 *   `X-JellyPass-Device` header of the status read and the two calls of `withDevice`, never in a URL, a log or a text.
 * - **After a claim, or a status that says unlocked,** Jellyfin web's login view is entered again (`reenter`), so it
 *   lists the household's profiles, unless its profile list was already asked for with this secret.
 * - **Signed out while in use.** While a secret is kept and Jellyfin web is signed in to this address (not on its login
 *   page), the status is read about once a minute with that secret, one read at a time. Only the definite answer above
 *   acts: the secret is deleted and Jellyfin web is started again (`restart`), which leads to the login page and a new
 *   code. If storage refuses the deletion, or can't confirm it, nothing is restarted (the next start could read the
 *   secret again): the app stays as it is until it is restarted. Any other answer changes nothing. Without a secret
 *   nothing is read there.
 */

/** Where the secret is kept: this prefix and the exact origin. */
export const SECRET_KEY_PREFIX = 'jellypass-device:';
export const SECRET_PATTERN = /^jpd_[A-Za-z0-9_-]{43}$/;
const HANDLE_PATTERN = /^jpp_[A-Za-z0-9_-]{43}$/;
const CODE_PATTERN = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/;
const STATUS_PATH = '/jellypass/household/v1/status';
const PAIRINGS_PATH = '/jellypass/household/v1/pairings';
/** Where the code is approved, on the household's address. */
export const PAIR_PAGE_PATH = '/jellypass/household/pair';
/** How long a request may take, in milliseconds; a later answer is ignored (and counted as no answer). */
const REQUEST_TIMEOUT_MS = 15000;
/** After a status read that could not be understood, it is read again after this long, doubling up to the most. */
const FIRST_RETRY_MS = 15000;
const MOST_RETRY_MS = 120000;
/**
 * The least time before anything is asked again, in milliseconds, whatever an answer said: a 429 of 0 or less, a wait
 * that cannot be read, a clock that jumps. No path asks sooner than this, so the set never spins or floods the server.
 */
export const MIN_DELAY_MS = 1000;
/** While signed in to this address with a secret, the status is read this often, in milliseconds. */
export const WATCH_MS = 60000;
/** The longest wait a 429 is believed for, in seconds (the server's are minutes at most). */
const MOST_WAIT_SECONDS = 600;

/** What the screen draws. */
export type PairingView =
  /** Nothing: not this address's login page, not needed, not known yet, or put away with Back. */
  | { kind: 'hidden' }
  /** This household asks each TV to be paired: OK for a code. */
  | { kind: 'offer' }
  | { kind: 'creating' }
  /** The code to approve, and where; `trouble` while the last claim got no clear answer (it is asked again). */
  | { kind: 'code'; code: string; address: string; minutes: number; trouble: boolean }
  /** The code expired, ended or failed: OK for a new one. */
  | { kind: 'ended'; reason: 'expired' | 'ended' | 'failed' }
  /** Too many codes were asked for: try again after about `minutes`. */
  | { kind: 'limited'; minutes: number }
  /** No code could be had (no answer, or one that could not be read): OK to try again. */
  | { kind: 'failed' };

export interface PairingStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface PairingScope {
  /** The page's own fetch, before any wrapper. */
  fetch(url: string, init: RequestInit): Promise<Response>;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** May be undefined, or throw: then the secret is kept in memory for this run. */
  storage: PairingStorage | undefined;
}

export interface TvPairingOptions {
  /** The add-on's own household address, `https://<host>`. */
  origin: string;
  scope: PairingScope;
  /** Called whenever `view` changes. */
  changed(): void;
  /** Has Jellyfin web enter its login view again (jellyfin-web.ts, reenterLogin). */
  reenter(): void;
  /** Starts Jellyfin web again (the packaged page reloaded), after the secret was deleted while signed in. */
  restart(): void;
}

/** Where Jellyfin web is, for this address: its login page, signed in to it, or neither. */
type Place = 'login' | 'watch' | 'idle';

type Answer = { status: number; json: unknown; retryAfter: string | null } | undefined;

export class TvPairing {
  readonly #origin: string;
  readonly #scope: PairingScope;
  readonly #changed: () => void;
  readonly #reenter: () => void;
  readonly #restart: () => void;
  #place: Place = 'idle';
  #view: PairingView = { kind: 'hidden' };
  /** The run every answer and timer is checked against; bumped by everything that makes earlier ones moot. */
  #run = 0;
  /** Whether the login page for this origin is shown now. */
  #shown = false;
  /** The secret: undefined until read from storage, null when there is none. */
  #secret: string | null | undefined;
  /** The secret the profile list was last asked for with, or entered again for. */
  #listedWith: string | undefined;
  #timer: unknown;
  /** The shown code's expiry timer. */
  #ends: unknown;
  #retryMs = FIRST_RETRY_MS;

  public constructor(options: TvPairingOptions) {
    this.#origin = options.origin;
    this.#scope = options.scope;
    this.#changed = options.changed;
    this.#reenter = options.reenter;
    this.#restart = options.restart;
  }

  public get view(): PairingView {
    return this.#view;
  }

  /** The secret for `origin`, only if it is this address's. */
  public secretFor(origin: string): string | undefined {
    return origin === this.#origin ? this.#currentSecret() : undefined;
  }

  /** The profile list was asked for with `secret` (withDevice says so). */
  public listed(secret: string): void {
    this.#listedWith = secret;
  }

  /**
   * Where Jellyfin web's login page is now: the origin of the server it is for, or undefined when it is not shown. On
   * reaching this address's login page the status is read; on leaving it (another server, another page) everything
   * stops and nothing is drawn.
   */
  public loginShown(origin: string | undefined): void {
    this.where(origin, undefined);
  }

  /**
   * Where Jellyfin web is now: `login`, the origin of the server its login page is for (undefined when that page is not
   * shown); `connected`, the origin of the server it is signed in to (undefined when it is not, or on a login page).
   * Each change of place (this address's login page, signed in to this address, or neither) is a new run.
   */
  public where(login: string | undefined, connected: string | undefined): void {
    const place: Place = login === this.#origin ? 'login' : login === undefined && connected === this.#origin ? 'watch' : 'idle';
    if (place === this.#place) return;
    this.#place = place;
    this.#shown = place === 'login';
    const run = this.#newRun();
    this.#retryMs = FIRST_RETRY_MS;
    this.#show({ kind: 'hidden' });
    if (place === 'login') void this.#check();
    if (place === 'watch') this.#watch(run);
  }

  /** OK on the screen's button: a code (again). */
  public press(): void {
    const kind = this.#view.kind;
    if (this.#shown && (kind === 'offer' || kind === 'ended' || kind === 'limited' || kind === 'failed')) void this.#create();
  }

  /**
   * Back while the screen is up: a code being shown or asked for is dropped (back to the offer); otherwise the screen is
   * put away until the login page is reached again, showing Jellyfin's own (where another server can be chosen).
   * Returns whether it was the screen's.
   */
  public back(): boolean {
    const kind = this.#view.kind;
    if (kind === 'hidden') return false;
    this.#newRun();
    this.#show(kind === 'code' || kind === 'creating' ? { kind: 'offer' } : { kind: 'hidden' });
    return true;
  }

  async #check(): Promise<void> {
    const run = this.#run;
    const secret = this.#currentSecret();
    const answer = await this.#ask('GET', STATUS_PATH, undefined, secret);
    if (run !== this.#run) return;
    const status = answer && answer.status === 200 ? readStatus(answer.json) : undefined;
    if (!status) {
      // No answer, or one that says nothing clear: unknown. A server without household sign-in (404) is not asked again.
      if (answer && answer.status === 404) return;
      this.#later(run, this.#retryMs, () => this.#check());
      this.#retryMs = Math.min(this.#retryMs * 2, MOST_RETRY_MS);
      return;
    }
    this.#retryMs = FIRST_RETRY_MS;
    if (!status.unlocked && secret !== undefined) this.#forget(secret);
    if (status.unlocked) {
      if (secret !== undefined) this.#listedAgain(secret);
      return;
    }
    if (!status.required || status.pairing === undefined) return;
    // The household is waiting for its startup write: asked again later.
    if (!status.pairing) {
      this.#later(run, FIRST_RETRY_MS, () => this.#check());
      return;
    }
    this.#show({ kind: 'offer' });
  }

  /** While signed in to this address: the next status read in about a minute, if a secret is kept. */
  #watch(run: number): void {
    if (this.#currentSecret() === undefined) return;
    this.#later(run, WATCH_MS, () => void this.#watchOnce(run));
  }

  async #watchOnce(run: number): Promise<void> {
    const secret = this.#currentSecret();
    if (secret === undefined) return;
    const answer = await this.#ask('GET', STATUS_PATH, undefined, secret);
    // Held across a server change, the login page or a new pairing: nothing.
    if (run !== this.#run) return;
    const status = answer && answer.status === 200 ? readStatus(answer.json) : undefined;
    // Only the definite answer, for the very secret that was sent and is still kept: signed out.
    if (status && !status.unlocked && this.#currentSecret() === secret) {
      this.#newRun();
      if (this.#forget(secret)) this.#restart();
      return;
    }
    this.#watch(run);
  }

  async #create(): Promise<void> {
    const run = this.#newRun();
    this.#show({ kind: 'creating' });
    const answer = await this.#ask('POST', PAIRINGS_PATH, {}, undefined);
    if (run !== this.#run) return;
    if (answer && answer.status === 429) {
      this.#show({ kind: 'limited', minutes: Math.max(1, Math.ceil(waitSeconds(answer) / 60)) });
      return;
    }
    if (answer && answer.status === 404) {
      // Pairing is no longer available here: as when the page was reached.
      this.#show({ kind: 'hidden' });
      void this.#check();
      return;
    }
    const created = answer && answer.status === 201 ? readCreated(answer.json, this.#origin) : undefined;
    if (!created) {
      this.#show({ kind: 'failed' });
      return;
    }
    this.#show({ kind: 'code', code: created.code, address: `${this.#origin}${PAIR_PAGE_PATH}`, minutes: Math.ceil(created.expiresIn / 60), trouble: false });
    // The code's own end, here: from then on nothing of it is asked for.
    this.#ends = this.#scope.setTimeout(() => {
      if (run === this.#run) this.#end('expired');
    }, Math.max(MIN_DELAY_MS, created.expiresIn * 1000));
    this.#later(run, created.interval * 1000, () => this.#claim(run, created.pairing, created.interval));
  }

  async #claim(run: number, pairing: string, interval: number): Promise<void> {
    const answer = await this.#ask('POST', `${PAIRINGS_PATH}/claim`, { pairing }, undefined);
    if (run !== this.#run) return;
    const next = (ms: number, trouble: boolean) => {
      const view = this.#view;
      if (view.kind === 'code' && view.trouble !== trouble) this.#show({ kind: 'code', code: view.code, address: view.address, minutes: view.minutes, trouble });
      this.#later(run, ms, () => this.#claim(run, pairing, interval));
    };
    if (!answer) return next(interval * 1000, true);
    if (answer.status === 429) return next(waitSeconds(answer) * 1000, false);
    if (answer.status === 410) return this.#end('ended');
    if (answer.status === 503 && errorOf(answer.json) === 'not_saved') return this.#end('failed');
    if (answer.status === 404) {
      this.#newRun();
      this.#show({ kind: 'hidden' });
      void this.#check();
      return;
    }
    const body = answer.status === 200 && answer.json && typeof answer.json === 'object' ? answer.json as { status?: unknown; deviceSecret?: unknown } : undefined;
    if (body && body.status === 'waiting') return next(interval * 1000, false);
    if (body && body.status === 'paired') {
      // The code is used up whatever follows: a secret that can't be read leaves only a new code.
      if (typeof body.deviceSecret !== 'string' || !SECRET_PATTERN.test(body.deviceSecret)) return this.#end('failed');
      this.#newRun();
      this.#save(body.deviceSecret);
      this.#show({ kind: 'hidden' });
      this.#listedAgain(body.deviceSecret);
      return;
    }
    next(interval * 1000, true);
  }

  #end(reason: 'expired' | 'ended' | 'failed'): void {
    this.#newRun();
    this.#show({ kind: 'ended', reason });
  }

  /** Has the login view list the profiles with `secret`, unless it already did. */
  #listedAgain(secret: string): void {
    if (this.#listedWith === secret) return;
    this.#listedWith = secret;
    this.#reenter();
  }

  /** One request to this origin: no cookie, no redirect, no referrer; the secret only in its header. Undefined on no answer. */
  async #ask(method: 'GET' | 'POST', path: string, body: object | undefined, secret: string | undefined): Promise<Answer> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (secret !== undefined) headers['X-JellyPass-Device'] = secret;
    const init: RequestInit = { method, headers, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store' };
    if (body !== undefined) init.body = JSON.stringify(body);
    return new Promise<Answer>((resolve) => {
      let done = false;
      const finish = (value: Answer) => {
        if (done) return;
        done = true;
        this.#scope.clearTimeout(timer);
        resolve(value);
      };
      const timer = this.#scope.setTimeout(() => finish(undefined), REQUEST_TIMEOUT_MS);
      try {
        this.#scope.fetch(`${this.#origin}${path}`, init).then((response) => {
          const retryAfter = readHeader(response, 'Retry-After');
          return response.json().then((json: unknown) => finish({ status: response.status, json, retryAfter }), () => finish({ status: response.status, json: undefined, retryAfter }));
        }).catch(() => finish(undefined));
      } catch {
        finish(undefined);
      }
    });
  }

  #currentSecret(): string | undefined {
    if (this.#secret === undefined) {
      let stored: string | null = null;
      try {
        stored = this.#scope.storage ? this.#scope.storage.getItem(SECRET_KEY_PREFIX + this.#origin) : null;
      } catch {
        stored = null;
      }
      this.#secret = stored !== null && SECRET_PATTERN.test(stored) ? stored : null;
    }
    return this.#secret === null ? undefined : this.#secret;
  }

  #save(secret: string): void {
    this.#secret = secret;
    try {
      if (this.#scope.storage) this.#scope.storage.setItem(SECRET_KEY_PREFIX + this.#origin, secret);
    } catch {
      // Kept in memory for this run.
    }
  }

  /**
   * Deletes the secret, only if it is still `secret` (the one the answer was for). Returns whether it is gone for good:
   * there is no storage, or storage was read back and no longer holds it, so the next start won't read it again. A read
   * back that throws confirms nothing (storage may read again after a start), so that is false: memory drops it all the
   * same.
   */
  #forget(secret: string): boolean {
    if (this.#currentSecret() !== secret) return false;
    this.#secret = null;
    const storage = this.#scope.storage;
    if (!storage) return true;
    const key = SECRET_KEY_PREFIX + this.#origin;
    try {
      storage.removeItem(key);
    } catch {
      // Gone from memory; storage that refuses is read again only at the next start.
    }
    try {
      return storage.getItem(key) !== secret;
    } catch {
      return false;
    }
  }

  #newRun(): number {
    this.#run += 1;
    for (const handle of [this.#timer, this.#ends]) if (handle !== undefined) this.#scope.clearTimeout(handle);
    this.#timer = undefined;
    this.#ends = undefined;
    return this.#run;
  }

  /** Runs `work` after `ms` (never less than {@link MIN_DELAY_MS}), if `run` is still the run then. */
  #later(run: number, ms: number, work: () => void): void {
    this.#timer = this.#scope.setTimeout(() => {
      if (run === this.#run) work();
    }, ms >= MIN_DELAY_MS ? ms : MIN_DELAY_MS);
  }

  #show(view: PairingView): void {
    const before = this.#view;
    this.#view = view;
    if (JSON.stringify(before) !== JSON.stringify(view)) this.#changed();
  }
}

/** A status answer's fields, if it is one: `{required, unlocked, pairing?}` with booleans. */
function readStatus(json: unknown): { required: boolean; unlocked: boolean; pairing: boolean | undefined } | undefined {
  if (!json || typeof json !== 'object') return undefined;
  const body = json as { required?: unknown; unlocked?: unknown; pairing?: unknown };
  if (typeof body.required !== 'boolean' || typeof body.unlocked !== 'boolean') return undefined;
  if (body.pairing !== undefined && typeof body.pairing !== 'boolean') return undefined;
  return { required: body.required, unlocked: body.unlocked, pairing: body.pairing as boolean | undefined };
}

/** A new pairing's answer, if it is one for this very address. */
function readCreated(json: unknown, origin: string): { pairing: string; code: string; expiresIn: number; interval: number } | undefined {
  if (!json || typeof json !== 'object') return undefined;
  const body = json as { pairing?: unknown; code?: unknown; address?: unknown; expiresIn?: unknown; interval?: unknown };
  if (typeof body.pairing !== 'string' || !HANDLE_PATTERN.test(body.pairing) || typeof body.code !== 'string' || !CODE_PATTERN.test(body.code)) return undefined;
  if (body.address !== origin || !seconds(body.expiresIn, 3600) || !seconds(body.interval, 60)) return undefined;
  return { pairing: body.pairing, code: body.code, expiresIn: body.expiresIn as number, interval: body.interval as number };
}

function seconds(value: unknown, most: number): boolean {
  return typeof value === 'number' && value >= 1 && value <= most && Math.floor(value) === value;
}

function errorOf(json: unknown): unknown {
  return json && typeof json === 'object' ? (json as { error?: unknown }).error : undefined;
}

/** How long a 429 says to wait, in seconds: its body's `retryAfterSeconds`, else `Retry-After`, else 5. */
function waitSeconds(answer: { json: unknown; retryAfter: string | null }): number {
  const body = answer.json && typeof answer.json === 'object' ? (answer.json as { retryAfterSeconds?: unknown }).retryAfterSeconds : undefined;
  const header = answer.retryAfter !== null && /^\d+$/.test(answer.retryAfter) ? Number(answer.retryAfter) : undefined;
  const value = typeof body === 'number' && Math.floor(body) === body ? body : header;
  return value === undefined ? 5 : Math.min(MOST_WAIT_SECONDS, Math.max(1, value));
}

function readHeader(response: Response, name: string): string | null {
  try {
    return response.headers && typeof response.headers.get === 'function' ? response.headers.get(name) : null;
  } catch {
    return null;
  }
}

/**
 * The page's `fetch`, with the device secret added to exactly two of Jellyfin web's calls to the secret's own origin:
 * `GET /Users/Public` (the login page's profile list) and `POST /Users/AuthenticateByName` (a profile's sign-in), as
 * Jellyfin routes them (any letter case, no query). There it adds `X-JellyPass-Device`, sends no cookie
 * (`credentials: 'omit'`) and follows no redirect; everything else in the request is kept. Every other call, and a
 * call given as a `Request`, goes through untouched.
 */
export function withDevice(
  fetchImpl: (input: RequestInfo, init?: RequestInit) => Promise<Response>,
  pairing: { secretFor(origin: string): string | undefined; listed(secret: string): void },
): (input: RequestInfo, init?: RequestInit) => Promise<Response> {
  return (input: RequestInfo, init?: RequestInit) => {
    let sent = init;
    try {
      if (typeof input === 'string') {
        const url = new URL(input);
        const method = (init && typeof init.method === 'string' ? init.method : 'GET').toUpperCase();
        const route = url.pathname.toLowerCase();
        const list = method === 'GET' && route === '/users/public';
        const signIn = method === 'POST' && route === '/users/authenticatebyname';
        const secret = (list || signIn) && url.search === '' && url.username === '' && url.password === '' ? pairing.secretFor(url.origin) : undefined;
        if (secret !== undefined) {
          const headers = new Headers(init && init.headers ? init.headers : undefined);
          headers.set('X-JellyPass-Device', secret);
          sent = Object.assign({}, init, { headers, credentials: 'omit' as RequestCredentials, redirect: 'error' as RequestRedirect });
          if (list) pairing.listed(secret);
        }
      }
    } catch {
      sent = init;
    }
    return fetchImpl(input, sent);
  };
}
