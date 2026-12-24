import { createAsked, type Asked } from './asked.js';
import { createHiddenOverlay, type HiddenOverlay } from './hidden.js';
import { createTitleCache, type TitleCache, type TitleDetails } from './titles.js';
import type { Collection, DiscoverList, HiddenList, MediaType, Me, Movie, Page, RequestEntry, RequestList, Season, Series, SourceKind, Sources } from './types.js';

export const API_PREFIX = '/jellypass/app/v1';
/** The revision of the contract that has hiding titles ("Not interested"); a server before it has none of it. */
export const HIDING_API_VERSION = 3;
/** The revision of the contract that has collections (film series); a server before it shows no link to one. */
export const COLLECTIONS_API_VERSION = 6;

/** The only failures the app tells apart, each with a fixed message (see render.ts); upstream text is never shown. */
export type ApiErrorKind = 'app_access_disabled' | 'unauthorized' | 'rate_limited' | 'not_found' | 'unavailable' | 'offline' | 'hidden_limit_reached';

export class ApiError extends Error {
  /**
   * For a `429` that said how long to wait (the "Get this" budgets: its `Retry-After`, or `retryAfterSeconds` in the
   * body), in whole seconds; undefined when it did not, as from an older server.
   */
  public readonly retryAfterSeconds: number | undefined;

  public constructor(public readonly kind: ApiErrorKind, retryAfterSeconds?: number) {
    super(kind);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** The longest wait taken at its word, in seconds (a day: the server's longest limit); a longer one is capped. */
const MAX_RETRY_AFTER_SECONDS = 86_400;

/** A wait in whole seconds, from a `Retry-After` header (seconds) or the body's `retryAfterSeconds`; undefined if neither says one. */
export function retryAfterOf(header: string | null, body: unknown): number | undefined {
  const value = header?.trim();
  const fromHeader = value && /^[0-9]{1,9}$/.test(value) ? Number(value) : undefined;
  const field = body && typeof body === 'object' ? (body as { retryAfterSeconds?: unknown }).retryAfterSeconds : undefined;
  const seconds = fromHeader ?? (typeof field === 'number' && Number.isInteger(field) ? field : undefined);
  return seconds !== undefined && seconds > 0 ? Math.min(seconds, MAX_RETRY_AFTER_SECONDS) : undefined;
}

/**
 * A change (hide or unhide) whose answer came after the sign-in it was made in had ended: signed out, another member,
 * or a refused call. It changed nothing here, and is not the business of whoever is signed in now.
 */
export class SessionChangedError extends Error {
  public constructor() {
    super('session_changed');
  }
}

export interface ApiOptions {
  fetch: typeof fetch;
  /** The Jellyfin access token, read for each call. */
  token: () => string | undefined;
  /** The device IDs this browser has (session.ts), read for each call; without it a call names no device. */
  deviceIds?: () => string[];
  /** The titles this member asked for in this page's life; shown as requested while the server catches up. */
  asked?: Asked;
  /** The titles My requests has named in this sign-in; forgotten with the overlay. */
  titles?: TitleCache;
  /** The titles this member hid or unhid in this page's life; forgotten with the overlay. */
  hidden?: HiddenOverlay;
}

export interface Api {
  me(signal?: AbortSignal): Promise<Me>;
  search(query: string, page: number, signal?: AbortSignal): Promise<Page>;
  discover(list: DiscoverList, signal?: AbortSignal): Promise<Page>;
  /** The networks and studios the API lists (no TMDB call). */
  sources(signal?: AbortSignal): Promise<Sources>;
  /**
   * A network's popular series or a studio's popular movies, one page at a time; with `list`, a network's films
   * (`films`) or its films and series mixed (`all`).
   */
  source(kind: SourceKind, id: number, page: number, signal?: AbortSignal, list?: 'all' | 'films'): Promise<Page>;
  movie(tmdbId: number, signal?: AbortSignal): Promise<Movie>;
  /** A film series and its films, each with the household's state. Needs `apiVersion` 6 (see {@link COLLECTIONS_API_VERSION}). */
  collection(id: number, signal?: AbortSignal): Promise<Collection>;
  tv(tmdbId: number, signal?: AbortSignal): Promise<Series>;
  season(tmdbId: number, seasonNumber: number, signal?: AbortSignal): Promise<Season>;
  /** "Get this": resolves once the API accepted the call (it always answers the same), and says nothing about what follows. */
  getThis(mediaType: MediaType, tmdbId: number, seasons: readonly number[], signal?: AbortSignal): Promise<void>;
  requests(signal?: AbortSignal): Promise<RequestList>;
  /**
   * Cancels one of the caller's own requests (an entry of `requests()`): resolves once the API accepted the call, which
   * always answers the same and says nothing about what became of it. The title is then shown as available to get again.
   */
  cancelRequest(entry: Pick<RequestEntry, 'id' | 'mediaType' | 'tmdbId'>, signal?: AbortSignal): Promise<void>;
  /**
   * A title's name, year and poster for My requests: from the title's own answer (seen by the overlay), or, without a
   * call, from one read in the last ten minutes of this sign-in. Never its state.
   */
  requestTitle(mediaType: MediaType, tmdbId: number, signal?: AbortSignal): Promise<TitleDetails>;
  /**
   * "Not interested" (`hidden` true) or Unhide: resolves once the API has written it (it answers the same whether or
   * not the title already was hidden). Needs `apiVersion` 3 (see {@link HIDING_API_VERSION}); hiding past the member's
   * 2,000 is `hidden_limit_reached`. The change is shown at once on every list and card read afterwards.
   */
  setHidden(mediaType: MediaType, tmdbId: number, hidden: boolean, signal?: AbortSignal): Promise<void>;
  /** The member's own hidden titles, newest first, 50 a page (My requests' Hidden tab); IDs only. Needs `apiVersion` 3. */
  hiddenList(page: number, signal?: AbortSignal): Promise<HiddenList>;
  /** Forgets what this member just asked for (sign-out). */
  forgetAsked(): void;
  /**
   * This sign-in's number: a new one after every sign-out, change of member or refused call. Something begun under one
   * number and answered under another belongs to nobody now signed in.
   */
  session(): number;
}

function kindOf(status: number, hiding = false): ApiErrorKind {
  if (status === 401) return 'unauthorized';
  if (status === 409 && hiding) return 'hidden_limit_reached';
  if (status === 429) return 'rate_limited';
  if (status === 404) return 'not_found';
  return 'unavailable';
}

export function createApi(options: ApiOptions): Api {
  const asked = options.asked ?? createAsked();
  const titles = options.titles ?? createTitleCache();
  const hidden = options.hidden ?? createHiddenOverlay();
  // Bumped each time the overlay is forgotten: nothing begun before is kept for (or told to) whoever is signed in after.
  let epoch = 0;
  function forget(): void {
    asked.forget();
    titles.forget();
    hidden.forget();
    epoch += 1;
  }
  // The overlay belongs to whoever holds this token and this /me identity: any other (or none) starts it empty.
  let owner: string | undefined;
  let identity: string | undefined;
  function sync(token: string | undefined): void {
    if (token === owner) return;
    forget();
    owner = token;
    identity = undefined;
  }
  /** Applies the overlay to an answer, first making sure it still belongs to the member who is signed in now. */
  const seen = <T>(apply: (value: T) => T) => (value: T): T => {
    sync(options.token());
    return apply(value);
  };
  /** The session number now, after making sure the overlay still belongs to whoever holds the token. */
  const session = (): number => {
    sync(options.token());
    return epoch;
  };
  /** With `guarded`, an answer that comes after the session ended (success or failure) is {@link SessionChangedError}. */
  async function call(path: string, init: { body?: unknown; method?: 'DELETE'; hiding?: boolean; guarded?: boolean }, signal?: AbortSignal): Promise<Response> {
    const token = options.token();
    sync(token);
    const at = epoch;
    const ended = () => init.guarded === true && session() !== at;
    if (!token) throw new ApiError('unauthorized');
    const [device, otherDevice] = options.deviceIds?.() ?? [];
    let response: Response;
    try {
      response = await options.fetch(`${API_PREFIX}${path}`, {
        method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
        headers: {
          Accept: 'application/json',
          Authorization: `MediaBrowser Token="${encodeURIComponent(token).replace(/"/g, '%22')}"${device ? `, DeviceId="${encodeURIComponent(device)}"` : ''}`,
          ...otherDeviceHeader(otherDevice),
          ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        // The API is no-store; the app asks for the same, sends no cookies and keeps nothing.
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (ended()) throw new SessionChangedError();
      throw new ApiError('offline');
    }
    if (ended()) {
      await response.body?.cancel().catch(() => undefined);
      throw new SessionChangedError();
    }
    if (!response.ok) {
      let appDisabled = false;
      let retryAfter: number | undefined;
      if (response.status === 403) {
        try { appDisabled = (await response.json() as { error?: unknown } | null)?.error === 'app_access_disabled'; } catch { /* An unknown refusal uses generic wording. */ }
      } else if (response.status === 429) {
        // How long to wait, when the server said (the "Get this" budgets); a 429 without it keeps the fixed wording.
        let body: unknown;
        try { body = await response.json(); } catch { /* No body to read: the header alone. */ }
        retryAfter = retryAfterOf(response.headers.get('Retry-After'), body);
      } else await response.body?.cancel().catch(() => undefined);
      // The sign-in may have ended while the body was let go: then this answer is nobody's, whatever it says.
      if (ended()) throw new SessionChangedError();
      // A refused sign-in is nobody's: whatever was shown as requested for it is dropped. A late refusal of a token
      // no longer held says nothing about the one held now.
      if (response.status === 401 && options.token() === token) {
        forget();
        identity = undefined;
      }
      const kind = appDisabled ? 'app_access_disabled' : kindOf(response.status, init.hiding);
      throw new ApiError(kind, kind === 'rate_limited' ? retryAfter : undefined);
    }
    return response;
  }

  async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
    const response = await call(path, {}, signal);
    try {
      return (await response.json()) as T;
    } catch {
      throw new ApiError('unavailable');
    }
  }

  /** A read, as of when it began: what the member hid or unhid after that is told over its answer (see {@link HiddenOverlay}). */
  const read = async <T>(fetchIt: (began: number) => Promise<T>, apply: (value: T, began: number) => T): Promise<T> => {
    const began = hidden.begin();
    const value = await fetchIt(began);
    sync(options.token());
    return apply(value, began);
  };
  const movie = (tmdbId: number, signal?: AbortSignal) =>
    read(() => get<Movie>(`/movie/${tmdbId}`, signal), (value, began) => hidden.flagged(asked.movie(value), began));
  const tv = (tmdbId: number, signal?: AbortSignal) =>
    read(() => get<Series>(`/tv/${tmdbId}`, signal), (value, began) => hidden.flagged(asked.series(value), began));

  return {
    me: async (signal) => {
      const me = await get<Me>('/me', signal);
      sync(options.token());
      // Another member (or household) never sees this one's overlay; /me names the member and the household.
      const now = `${me.household}\n${me.name}`;
      if (identity !== undefined && identity !== now) forget();
      identity = now;
      return me;
    },
    search: (query, page, signal) =>
      read(() => get<Page>(`/search?q=${encodeURIComponent(query)}&page=${page}`, signal), (value, began) => hidden.flaggedPage(asked.page(value), began)),
    discover: (list, signal) => read(() => get<Page>(`/discover/${list}`, signal), (value, began) => hidden.list(asked.page(value), began)),
    sources: (signal) => get<Sources>('/discover/sources', signal),
    source: (kind, id, page, signal, list) =>
      read(() => get<Page>(`/discover/${kind}/${id}${list ? `/${list}` : ''}${page > 1 ? `?page=${page}` : ''}`, signal), (value, began) => hidden.list(asked.page(value), began)),
    movie,
    // Each film as a card: what this member just asked for or hid is told over the answer, as on any list.
    collection: (id, signal) => read(() => get<Collection>(`/collection/${id}`, signal), (value, began) => ({
      ...value,
      films: value.films.map((film) => {
        const shown = hidden.flagged(asked.card(film), began);
        return { ...film, state: shown.state, hidden: shown.hidden === true };
      }),
    })),
    tv,
    season: (tmdbId, seasonNumber, signal) => get<Season>(`/tv/${tmdbId}/season/${seasonNumber}`, signal).then(seen(asked.season)),
    getThis: async (mediaType, tmdbId, seasons, signal) => {
      const before = session();
      // A movie sends an empty object, a series the seasons asked for; the answer is the same fixed 202 either way.
      const response = await call(`/${mediaType}/${tmdbId}/get`, { body: mediaType === 'tv' ? { seasons } : {} }, signal);
      await response.body?.cancel().catch(() => undefined);
      // Only an accepted call (a 2xx; anything else threw above) is shown as requested while the server records it.
      // ... and only for the member who asked: not if the sign-in changed while the call was out.
      if (session() === before) asked.add(mediaType, tmdbId, seasons);
    },
    requests: (signal) => get<RequestList>('/requests', signal),
    cancelRequest: async (entry, signal) => {
      const before = session();
      const response = await call(`/requests/${encodeURIComponent(entry.id)}/cancel`, { body: {} }, signal);
      await response.body?.cancel().catch(() => undefined);
      // Only an accepted call, and only for the member who made it: not if the sign-in changed while the call was out.
      if (session() === before) asked.withdraw(entry.mediaType, entry.tmdbId);
    },
    setHidden: async (mediaType, tmdbId, value, signal) => {
      const before = session();
      const response = await call(`/hidden/${mediaType}/${tmdbId}`, value ? { body: {}, hiding: true, guarded: true } : { method: 'DELETE', guarded: true }, signal);
      await response.body?.cancel().catch(() => undefined);
      // Only an accepted call, and only in the session that made it: not if the sign-in changed (or another call was
      // refused) while the call was out.
      if (session() !== before) throw new SessionChangedError();
      hidden.set(mediaType, tmdbId, value);
    },
    hiddenList: (page, signal) => get<HiddenList>(`/hidden${page > 1 ? `?page=${page}` : ''}`, signal),
    requestTitle: async (mediaType, tmdbId, signal) => {
      sync(options.token());
      // A kept title is used as it is: its state is not handed to the overlay again.
      const kept = titles.get(mediaType, tmdbId);
      if (kept) return kept;
      const began = epoch;
      const found = mediaType === 'tv' ? await tv(tmdbId, signal) : await movie(tmdbId, signal);
      const details: TitleDetails = { title: found.title, year: found.year, mediaType, posterUrl: found.posterUrl };
      // Kept only for the sign-in that read it: not if it changed (or was forgotten) while the call was out.
      if (session() === began) titles.set({ ...details, tmdbId });
      return details;
    },
    forgetAsked: () => forget(),
    session,
  };
}

/** The only sign-in failures the app tells apart, each with a fixed message (see render.ts); upstream text is never shown. */
/** `household`: the household requires household sign-in and this device is not signed in to it (see householdStatus). */
export type SignInErrorKind = 'invalid' | 'rate_limited' | 'unavailable' | 'offline' | 'storage' | 'household';

export class SignInError extends Error {
  public constructor(public readonly kind: SignInErrorKind) {
    super(kind);
  }
}

/** A household member the gateway lists on this host, as Jellyfin's own profile picker would. */
export interface Profile {
  id: string;
  name: string;
  /** False for a member marked passwordless: one tap signs in, as in Jellyfin web. */
  hasPassword: boolean;
}

export interface SignInResult {
  token: string;
  userId: string;
  serverId: string;
}

export interface SignInApiOptions {
  fetch: typeof fetch;
  deviceId: () => string;
  /** The device IDs this browser has (session.ts): sent with the picker's list, and one besides `deviceId` with a sign-in too. */
  deviceIds?: () => string[];
  /** A short device name for Jellyfin's device list (letters and digits only). */
  deviceName: string;
}

export interface SignInApi {
  profiles(signal?: AbortSignal): Promise<Profile[]>;
  signIn(username: string, password: string, signal?: AbortSignal): Promise<SignInResult>;
  /** Revokes `token` at Jellyfin, as Jellyfin web's own sign-out does. Best effort: never throws. */
  signOut(token: string): Promise<void>;
  /**
   * Whether this household requires household sign-in and this device is signed in to it (GET
   * /jellypass/household/v1/status); undefined when that cannot be read.
   */
  householdStatus?(signal?: AbortSignal): Promise<{ required: boolean; unlocked: boolean } | undefined>;
  /** Whether the last profile list said this household requires household sign-in (its gateway's header). */
  householdRequired?(): boolean;
}

/** The client name and version Jellyfin lists with the session; the version is this sign-in client's, not the release's. */
const CLIENT_NAME = 'JellyPass';
const CLIENT_VERSION = '1.0';
const SIGN_OUT_TIMEOUT_MS = 5000;
const MAX_PROFILES = 200;
const MAX_NAME_LENGTH = 256;

/** Names the browser by a second device ID, beside the one in `Authorization`: the server looks at both. */
function otherDeviceHeader(deviceId: string | undefined): Record<string, string> {
  return deviceId ? { 'X-Emby-Device-Id': encodeURIComponent(deviceId) } : {};
}

function signInKind(status: number): SignInErrorKind {
  if (status === 401 || status === 403) return 'invalid';
  if (status === 429) return 'rate_limited';
  return 'unavailable';
}

/**
 * Sign-in through the household gateway on this origin, with the same calls Jellyfin web makes: GET /Users/Public and
 * POST /Users/AuthenticateByName. The gateway scopes the first to the household and rate-limits and scopes the second.
 */
export function createSignInApi(options: SignInApiOptions): SignInApi {
  const base = { cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' } as const;
  // The profile list, and the sign-in of a household that requires household sign-in, carry this device's household
  // sign-in cookie (the only cookie of this origin): such a household lists and signs in no one without it.
  const withDevice = { ...base, credentials: 'same-origin' } as const;
  let householdRequired = false;

  async function call(path: string, init: RequestInit, signal?: AbortSignal, device = false): Promise<Response> {
    try {
      return await options.fetch(path, { ...(device ? withDevice : base), ...init, ...(signal ? { signal } : {}) });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new SignInError('offline');
    }
  }

  return {
    async profiles(signal) {
      // The device's IDs, as every call sends them, so a device set up for kids is offered only the profiles it takes.
      const [device, otherDevice] = options.deviceIds?.() ?? [];
      const response = await call('/Users/Public', {
        headers: {
          Accept: 'application/json',
          ...(device ? { Authorization: `MediaBrowser DeviceId="${encodeURIComponent(device)}"` } : {}),
          ...otherDeviceHeader(otherDevice),
        },
      }, signal, true);
      householdRequired = response.headers.get('X-JellyPass-Household-Sign-In') === 'required';
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new SignInError(response.status === 429 ? 'rate_limited' : 'unavailable');
      }
      let list: unknown;
      try {
        list = await response.json();
      } catch {
        throw new SignInError('unavailable');
      }
      if (!Array.isArray(list)) throw new SignInError('unavailable');
      const profiles: Profile[] = [];
      for (const entry of list.slice(0, MAX_PROFILES)) {
        if (typeof entry !== 'object' || entry === null) continue;
        const { Id: id, Name: name, HasPassword: hasPassword } = entry as Record<string, unknown>;
        if (typeof id !== 'string' || !id || typeof name !== 'string' || !name || name.length > MAX_NAME_LENGTH) continue;
        profiles.push({ id, name, hasPassword: hasPassword !== false });
      }
      return profiles;
    },

    async signIn(username, password, signal) {
      const deviceId = options.deviceId();
      const header = [
        `Client="${CLIENT_NAME}"`,
        `Device="${options.deviceName}"`,
        `DeviceId="${deviceId}"`,
        `Version="${CLIENT_VERSION}"`,
      ].join(', ');
      const response = await call('/Users/AuthenticateByName', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `MediaBrowser ${header}`,
          // As on every call after it, so no one is signed in with a token those calls would then be refused.
          ...otherDeviceHeader(options.deviceIds?.().find((id) => id !== deviceId)),
        },
        body: JSON.stringify({ Username: username, Pw: password }),
      }, signal, householdRequired);
      if (!response.ok) {
        let refusal: unknown;
        try {
          refusal = response.status === 401 ? await response.json() : undefined;
        } catch {
          refusal = undefined;
        }
        await response.body?.cancel().catch(() => undefined);
        if ((refusal as { error?: unknown } | undefined)?.error === 'household_sign_in_required') throw new SignInError('household');
        throw new SignInError(signInKind(response.status));
      }
      let answer: unknown;
      try {
        answer = await response.json();
      } catch {
        throw new SignInError('unavailable');
      }
      const record = (typeof answer === 'object' && answer !== null ? answer : {}) as Record<string, unknown>;
      const user = (typeof record['User'] === 'object' && record['User'] !== null ? record['User'] : {}) as Record<string, unknown>;
      const token = record['AccessToken'];
      const userId = user['Id'];
      const serverId = record['ServerId'];
      if (typeof token !== 'string' || !token || typeof userId !== 'string' || !userId || typeof serverId !== 'string' || !serverId) {
        throw new SignInError('unavailable');
      }
      return { token, userId, serverId };
    },

    householdRequired: () => householdRequired,

    async householdStatus(signal) {
      let response: Response;
      try {
        response = await options.fetch('/jellypass/household/v1/status', { ...withDevice, headers: { Accept: 'application/json' }, ...(signal ? { signal } : {}) });
      } catch {
        return undefined;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return undefined;
      }
      try {
        const state = await response.json() as Record<string, unknown>;
        return { required: state['required'] === true, unlocked: state['unlocked'] === true };
      } catch {
        return undefined;
      }
    },

    async signOut(token) {
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), SIGN_OUT_TIMEOUT_MS);
      try {
        const response = await options.fetch('/Sessions/Logout', {
          ...base,
          method: 'POST',
          headers: { Authorization: `MediaBrowser Token="${encodeURIComponent(token).replace(/"/g, '%22')}"` },
          signal: abort.signal,
        });
        await response.body?.cancel().catch(() => undefined);
      } catch {
        // Offline or Jellyfin down: the sign-in is still removed from this browser.
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
