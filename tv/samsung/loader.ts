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
 * It fails safe: any other server, an answer that isn't a script name, no network, a timeout or any surprise leaves
 * Jellyfin web exactly as it is. It sends no token and no cookie, logs nothing and stores nothing; the one thing it
 * reads from storage is jellyfin-apiclient's list of servers, for their ids and addresses. Built by
 * tv/samsung/build-loader.mjs to ES2017, as the add-on is, for the 2019 set's Chromium 63.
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
/** How long the script may take to download, in milliseconds. */
const DOWNLOAD_TIMEOUT_MS = 60000;
/** After a failure the same host is asked again after this long, doubling each time up to the most, in milliseconds. */
const FIRST_RETRY_MS = 30000;
const MOST_RETRY_MS = 30 * 60000;

interface Scope {
  ApiClient?: unknown;
  /** Jellyfin web's page address (its route is in the hash) and storage, for the login page's server. */
  location?: { hash: string };
  localStorage?: { getItem(key: string): string | null };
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
  let credentials: string | null = null;
  const hash = scope.location && typeof scope.location.hash === 'string' ? scope.location.hash : '';
  if (/^#!?\/login/i.test(hash)) {
    try {
      credentials = scope.localStorage ? scope.localStorage.getItem(CREDENTIALS_KEY) : null;
    } catch {
      credentials = null;
    }
    const address = loginServerAddress(hash, credentials);
    if (address !== undefined) return listedOrigin(address, patterns);
  }
  return householdOrigin(scope.ApiClient, patterns);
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
 */
export function startLoader(scope: Scope, document: Document, patterns: readonly string[]): void {
  if (scope.__jellypassTvLoader) return;
  scope.__jellypassTvLoader = true;
  let loaded = false;
  let asking = false;
  let host: string | undefined;
  let retryAt = 0;
  let wait = FIRST_RETRY_MS;
  const backOff = () => {
    retryAt = scope.performance.now() + wait;
    wait = Math.min(wait * 2, MOST_RETRY_MS);
  };
  const check = () => {
    if (loaded || asking) return;
    // A page that already has the add-on is never given another.
    if (document.querySelector(`script[${MARKER}]`)) {
      loaded = true;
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
        if (script && runInPage(document, script)) loaded = true;
        else backOff();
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
    if (!loaded) scope.setTimeout(tick, POLL_MS);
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
