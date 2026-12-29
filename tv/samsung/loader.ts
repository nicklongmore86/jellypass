/**
 * The JellyPass loader in the Samsung (Tizen) app (docs/tv-addon.md, "The Samsung app"): the one addition the JellyPass
 * build makes to the Jellyfin web it bundles. That Jellyfin web is the app's own copy, so the household gateway can't
 * add the TV add-on to it; this loader does instead, from the household host the member chose. It waits for Jellyfin
 * web to name a server: the one its login page is for while that page is shown (before anyone signs in there is no
 * `ApiClient`, see loginServerAddress), else its `ApiClient`'s. If that server is an HTTPS household host the build
 * lists, it asks it for the add-on's current script name (`/jellypass/tv/manifest.json`, never stored), reads that
 * script, checks that it came from that host itself, and runs exactly the text it read.
 * So a JellyPass release reaches the TV with no resideload.
 *
 * The add-on is the household's it was read from, and a page runs one. So once it has run, the loader keeps looking
 * (with no call) for one case: Jellyfin web's login page for another listed household host. If that host's household
 * requires household sign-in (its status says so, readable only where TV pairing is available), the loader loads the
 * packaged page again, once, with its route, so the login page comes back with that household's add-on and its
 * pairing screen (see `reloadFor`, which also bounds how often).
 *
 * It fails safe: any other server, an answer that isn't a script name, no network, a timeout or any surprise leaves
 * Jellyfin web exactly as it is. It sends no token and no cookie and logs nothing. From storage it reads
 * jellyfin-apiclient's list of servers (for their ids and addresses), and it keeps one note of its own, of the last
 * reloads (`RELOAD_KEY`). Built by tv/samsung/build-loader.mjs to ES2017, as the add-on is, for the 2019 set's
 * Chromium 63.
 */

import { CREDENTIALS_KEY, loginServerAddress } from '../src/jellyfin-web.js';

/** The hosts the build trusts (exact names, or one `*` in the first label), written in by tv/samsung/build-loader.mjs. */
declare const __JELLYPASS_TV_HOSTS__: string[];

const MANIFEST_PATH = '/jellypass/tv/manifest.json';
const SCRIPT_PATH = '/jellypass/tv/';
/** The add-on's script, as scripts/build-tv.mjs names it; any other name in the manifest is not loaded. */
const SCRIPT_NAME = /^jellypass-tv\.[0-9a-f]{12}\.js$/;
/** The add-on's own marker: it finds its script by it, and a page that has one is never given another. */
const MARKER = 'data-jellypass-tv';
/** How often Jellyfin web's server is looked at, in milliseconds (no call is made unless it is a listed host). */
const POLL_MS = 1000;
/** How long the manifest may take, in milliseconds; a later answer is ignored. */
const TIMEOUT_MS = 10000;
/** Where a household's status is read, to know whether it requires household sign-in (and so the add-on's pairing). */
const STATUS_PATH = '/jellypass/household/v1/status';
/** The loader's one note in storage: the reloads it made lately (see reloadFor). */
export const RELOAD_KEY = 'jellypass-loader-reload';
/** The most reloads in {@link RELOAD_WINDOW_MS}, however they come about. */
export const MOST_RELOADS = 3;
export const RELOAD_WINDOW_MS = 10 * 60000;
/** How long the script may take to download, in milliseconds. */
const DOWNLOAD_TIMEOUT_MS = 60000;
/** After a failure the same host is asked again after this long, doubling each time up to the most, in milliseconds. */
const FIRST_RETRY_MS = 30000;
const MOST_RETRY_MS = 30 * 60000;

interface Scope {
  ApiClient?: unknown;
  /** Jellyfin web's page address (its route is in the hash) and storage, for the login page's server. */
  location?: { hash: string; reload?: () => void };
  localStorage?: { getItem(key: string): string | null; setItem?: (key: string, value: string) => void; removeItem?: (key: string) => void };
  Date: { now: () => number };
  __jellypassTvLoader?: boolean;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  setTimeout: (run: () => void, ms: number) => unknown;
  performance: { now: () => number };
}

/** Whether `hostname` (lower case) is one of `patterns`: an exact name, or a name with one `*` standing for letters, digits and hyphens in its first label. */
export function hostListed(hostname: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => {
    const star = pattern.indexOf('*');
    if (star < 0) return hostname === pattern;
    const before = pattern.slice(0, star);
    const after = pattern.slice(star + 1);
    if (hostname.length <= before.length + after.length) return false;
    if (hostname.slice(0, before.length) !== before || hostname.slice(hostname.length - after.length) !== after) return false;
    return /^[a-z0-9-]+$/.test(hostname.slice(before.length, hostname.length - after.length));
  });
}

/**
 * The origin of the server Jellyfin web is connected to, from `ApiClient.serverAddress()`, if it is a listed host over
 * HTTPS on its default port with no credentials in it; otherwise undefined.
 */
export function householdOrigin(client: unknown, patterns: readonly string[]): string | undefined {
  const api = client as { serverAddress?: unknown } | undefined;
  if (!api || typeof api.serverAddress !== 'function') return undefined;
  return listedOrigin(api.serverAddress(), patterns);
}

/**
 * The origin of the server Jellyfin web names now, by householdOrigin's rules: while its login page is shown, the
 * server that page is for (even when `ApiClient` names another, or none); otherwise `ApiClient`'s.
 */
export function serverOrigin(scope: Scope, patterns: readonly string[]): string | undefined {
  const address = loginAddress(scope);
  if (address !== undefined) return listedOrigin(address, patterns);
  return householdOrigin(scope.ApiClient, patterns);
}

/**
 * While Jellyfin web's login page is shown, the origin of the server it is for, by householdOrigin's rules (undefined
 * for one that isn't listed, or can't be read); on any other page undefined. Never `ApiClient`'s.
 */
export function loginOrigin(scope: Scope, patterns: readonly string[]): string | undefined {
  const address = loginAddress(scope);
  return address === undefined ? undefined : listedOrigin(address, patterns);
}

/** The address of the server Jellyfin web's login page is for, while it is shown and it can be read (loginServerAddress). */
function loginAddress(scope: Scope): string | undefined {
  const hash = scope.location && typeof scope.location.hash === 'string' ? scope.location.hash : '';
  if (!/^#!?\/login/i.test(hash)) return undefined;
  let credentials: string | null = null;
  try {
    credentials = scope.localStorage ? scope.localStorage.getItem(CREDENTIALS_KEY) : null;
  } catch {
    credentials = null;
  }
  return loginServerAddress(hash, credentials);
}

/** `address`'s origin if it is a listed host over HTTPS on its default port with no credentials in it; otherwise undefined. */
export function listedOrigin(address: unknown, patterns: readonly string[]): string | undefined {
  if (typeof address !== 'string' || !address) return undefined;
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '') return undefined;
  return hostListed(url.hostname.toLowerCase(), patterns) ? url.origin : undefined;
}

/** What `work` resolves with, or undefined if it fails or takes longer than `ms`. */
function within<T>(scope: Scope, ms: number, work: () => Promise<T | undefined>): Promise<T | undefined> {
  return new Promise((resolve) => {
    scope.setTimeout(() => resolve(undefined), ms);
    try {
      work().then(resolve, () => resolve(undefined));
    } catch {
      resolve(undefined);
    }
  });
}

/** A `GET` with no credentials, no token and no referrer; a redirect is a failure, not followed. */
function read(scope: Scope, url: string, headers: Record<string, string>): Promise<Response> {
  return scope.fetch(url, { method: 'GET', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', headers });
}

/** The add-on's current script name from `origin`'s manifest, or undefined on any failure or after {@link TIMEOUT_MS}. */
function manifestScript(scope: Scope, origin: string): Promise<string | undefined> {
  return within(scope, TIMEOUT_MS, () => read(scope, `${origin}${MANIFEST_PATH}`, { Accept: 'application/json' })
    .then((response) => (response.ok ? response.json() : undefined))
    .then((body: unknown) => {
      const script = body && typeof body === 'object' ? (body as { script?: unknown }).script : undefined;
      return typeof script === 'string' && SCRIPT_NAME.test(script) ? script : undefined;
    }));
}

/**
 * Whether `origin`'s household requires household sign-in, from its status (`required: true`), read as the add-on's
 * pairing reads it: no cookie, no secret, no redirect. A household answers it readably from the app only where TV
 * pairing is available; anything else (not readable, no network, a timeout, another answer) is false.
 */
function requiresSignIn(scope: Scope, origin: string): Promise<boolean> {
  return within(scope, TIMEOUT_MS, () => scope.fetch(`${origin}${STATUS_PATH}`, { method: 'GET', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store', headers: { Accept: 'application/json' } })
    .then((response) => (response.ok ? response.json() : undefined))
    .then((body: unknown) => Boolean(body && typeof body === 'object' && (body as { required?: unknown }).required === true)))
    .then((required) => required === true);
}

/**
 * Whether the page may be loaded again, noting it if so. The note (`RELOAD_KEY` in `localStorage`, which a reload
 * keeps) holds how many reloads were made and when the first of them was. A reload is allowed only if storage takes the
 * note and reads it back as written, and the note (if it is from the last {@link RELOAD_WINDOW_MS}) counts fewer than
 * {@link MOST_RELOADS}. So there are never more than {@link MOST_RELOADS} in that time, and storage that refuses means no
 * reload at all. A note that can't be read is removed, and that time there is no reload.
 *
 * That bound is a backstop: a reload cannot lead to another by itself, because after it the add-on is the one of the
 * login page's own household, and the loader acts only on another household's login page; reaching one again takes a
 * person choosing another server. Nor can storage that keeps the note only until the reload loop it: the server list
 * the login page comes from lives in the same storage.
 */
export function reloadFor(scope: Scope): boolean {
  const storage = scope.localStorage;
  if (!storage || typeof storage.setItem !== 'function' || typeof storage.removeItem !== 'function') return false;
  try {
    const now = scope.Date.now();
    const text = storage.getItem(RELOAD_KEY);
    let count = 0;
    let since = now;
    if (text !== null) {
      const note = parseNote(text);
      if (!note) {
        storage.removeItem(RELOAD_KEY);
        return false;
      }
      // A note from the last window counts; an older one (or one from a clock set back further than that) does not.
      if (now - note.since < RELOAD_WINDOW_MS && now - note.since > -RELOAD_WINDOW_MS) {
        count = note.count;
        since = note.since;
      }
    }
    if (count >= MOST_RELOADS) return false;
    const written = JSON.stringify({ count: count + 1, since });
    storage.setItem(RELOAD_KEY, written);
    return storage.getItem(RELOAD_KEY) === written;
  } catch {
    return false;
  }
}

function parseNote(text: string): { count: number; since: number } | undefined {
  try {
    const note = JSON.parse(text) as { count?: unknown; since?: unknown } | null;
    if (!note || typeof note !== 'object' || typeof note.count !== 'number' || typeof note.since !== 'number') return undefined;
    if (!(note.count >= 1 && note.count <= MOST_RELOADS && Math.floor(note.count) === note.count) || !isFinite(note.since)) return undefined;
    return { count: note.count, since: note.since };
  } catch {
    return undefined;
  }
}

/** A script the household host was seen to serve itself: the address it was read from, and its text. */
interface OwnScript {
  url: string;
  text: string;
}

/**
 * Reads the script called `name` from `origin`, or undefined on any failure. A redirect is a failure: `redirect: 'error'`
 * refuses it, and an answer that says it came from any other address, or doesn't say, is not used either.
 *
 * The address carries a query of its own each time. The browser lets the page read the file only if the answer allows
 * the app's origin, and a CDN that ignores `Vary` could hold a copy, made for a TV that asked with no `Origin`, that
 * doesn't. The household host ignores the query.
 */
function ownScript(scope: Scope, origin: string, name: string): Promise<OwnScript | undefined> {
  const url = `${origin}${SCRIPT_PATH}${name}?app=${Math.random().toString(36).slice(2)}`;
  return within(scope, DOWNLOAD_TIMEOUT_MS, () => read(scope, url, {}).then((response) => {
    if (!response.ok || response.redirected || response.url !== url) return undefined;
    return response.text().then((text) => (text ? { url, text } : undefined));
  }));
}

/**
 * Runs `script` in the page, as an inline `<script>` of the very text that was read, and says whether it ran. A
 * `<script src>` would ask for the file again and follow a redirect to any host, and holding it to what was read would
 * rest on the TV's browser having `integrity` (one without it ignores it) and a hash to give it. This asks for nothing.
 * The app's page allows inline scripts (jellyfin-tizen's Content-Security-Policy, which does not allow `blob:` ones);
 * where a page doesn't, or the text is no script, nothing runs and nothing is left.
 *
 * The add-on finds its host by its own script's `src`, so the one statement added sets that, first thing after the
 * directive. The browser has started the script by then, and loads no `src` given to one that has.
 */
function runInPage(document: Document, { url, text }: OwnScript): boolean {
  const directive = /^"use strict";/.exec(text);
  const start = directive ? directive[0] : '';
  const script = document.createElement('script');
  script.setAttribute(MARKER, '');
  script.textContent = `${start}document.currentScript.setAttribute("src",${JSON.stringify(url)});${text.slice(start.length)}`;
  const parent = document.head || document.documentElement;
  parent.appendChild(script);
  if (script.hasAttribute('src')) return true;
  parent.removeChild(script);
  return false;
}

/**
 * Starts the loader in `scope` (the page's window) for `document`. Runs once per page, however often it is started.
 *
 * The add-on counts as loaded only once its script has run. If it can't be read (a release deployed between the manifest
 * and the script, so the name is gone; no network) or doesn't run, no tag is left, so neither the loader nor the add-on
 * takes it for a loaded one, and the host is asked for the manifest again later, as after a failed manifest.
 *
 * Once it has run, the loader looks once a second (no call) whether Jellyfin web's login page is for another listed
 * household host than the add-on's. On reaching one, it reads that household's status once; if the household requires
 * household sign-in, the page is still that login page, and reloadFor allows it, the packaged page is loaded again as it
 * is (`location.reload()`, its route kept), which brings the same login page back with that household's add-on. Never on
 * any other page (playback included), never for the add-on's own host or an unlisted one, and never twice for one
 * visit to the login page.
 */
export function startLoader(scope: Scope, document: Document, patterns: readonly string[]): void {
  if (scope.__jellypassTvLoader) return;
  scope.__jellypassTvLoader = true;
  let loaded = false;
  let asking = false;
  let host: string | undefined;
  let retryAt = 0;
  let wait = FIRST_RETRY_MS;
  /** The household host the add-on on this page came from, once it has run (undefined if that isn't known). */
  let loadedFor: string | undefined;
  /** The other household's login page whose status was read on this visit to it. */
  let visited: string | undefined;
  let reloading = false;
  const backOff = () => {
    retryAt = scope.performance.now() + wait;
    wait = Math.min(wait * 2, MOST_RETRY_MS);
  };
  const watch = () => {
    const login = loadedFor === undefined ? undefined : loginOrigin(scope, patterns);
    if (login === undefined || login === loadedFor) {
      visited = undefined;
      return;
    }
    if (login === visited) return;
    visited = login;
    void requiresSignIn(scope, login).then((required) => {
      try {
        if (!required || reloading || loginOrigin(scope, patterns) !== login || !scope.location || typeof scope.location.reload !== 'function') return;
        if (!reloadFor(scope)) return;
        reloading = true;
        scope.location.reload();
      } catch {
        // Fails safe: no reload, the page stays as it is.
      }
    });
  };
  const check = () => {
    if (reloading) return;
    if (loaded) {
      watch();
      return;
    }
    if (asking) return;
    // A page that already has the add-on is never given another.
    const tag = document.querySelector(`script[${MARKER}]`);
    if (tag) {
      loaded = true;
      loadedFor = listedOrigin(tag.getAttribute('src'), patterns);
      return;
    }
    const origin = serverOrigin(scope, patterns);
    if (!origin) return;
    if (origin !== host) {
      host = origin;
      retryAt = 0;
      wait = FIRST_RETRY_MS;
    }
    if (scope.performance.now() < retryAt) return;
    asking = true;
    void manifestScript(scope, origin).then((name) => (name ? ownScript(scope, origin, name) : undefined)).then((script) => {
      asking = false;
      try {
        // Only for the server Jellyfin web is still connected to: one it left while this was asked is not used.
        if (script && (serverOrigin(scope, patterns) !== origin || document.querySelector(`script[${MARKER}]`))) return;
        if (script && runInPage(document, script)) {
          loaded = true;
          loadedFor = origin;
        } else backOff();
      } catch {
        // Fails safe: Jellyfin web is left as it is, and the host is asked again later.
        backOff();
      }
    });
  };
  const tick = () => {
    try {
      check();
    } catch {
      // Fails safe: a surprise (an ApiClient that throws, say) is looked at again on the next tick.
    }
    if (!reloading) scope.setTimeout(tick, POLL_MS);
  };
  tick();
}

if (typeof __JELLYPASS_TV_HOSTS__ !== 'undefined') {
  try {
    startLoader(window as unknown as Scope, document, __JELLYPASS_TV_HOSTS__);
  } catch {
    // Never breaks the app: without the loader it is plain Jellyfin.
  }
}
