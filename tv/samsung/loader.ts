/**
 * The JellyPass loader in the Samsung (Tizen) app (docs/tv-addon.md, "The Samsung app"): the one addition the JellyPass
 * build makes to the Jellyfin web it bundles. That Jellyfin web is the app's own copy, so the household gateway can't
 * add the TV add-on to it; this loader does instead, from the household host the member signed in to. It waits for
 * Jellyfin web's `ApiClient` to name a server, and if that server is an HTTPS household host the build lists, asks it
 * for the add-on's current script name (`/jellypass/tv/manifest.json`, never stored), checks that the script comes from
 * that host itself, and adds it to the page.
 * So a JellyPass release reaches the TV with no resideload.
 *
 * It fails safe: any other server, an answer that isn't a script name, no network, a timeout or any surprise leaves
 * Jellyfin web exactly as it is. It sends no token and no cookie, logs nothing and stores nothing. Built by
 * tv/samsung/build-loader.mjs to ES2017, as the add-on is, for the 2019 set's Chromium 63.
 */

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
  __jellypassTvLoader?: boolean;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  setTimeout: (run: () => void, ms: number) => unknown;
  performance: { now: () => number };
  /** `subtle` is there only where the browser takes the page for a secure one, as Chromium does `file:`. */
  crypto?: { subtle?: { digest: (algorithm: string, data: ArrayBuffer) => Promise<ArrayBuffer> } };
  btoa: (data: string) => string;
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
  const address: unknown = api.serverAddress();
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

/** A script the household host was seen to serve itself. */
interface Checked {
  url: string;
  /** Its Subresource Integrity value; undefined where the browser has no `crypto.subtle`. */
  integrity: string | undefined;
}

/**
 * Downloads the script called `name` from `origin` to check it, or undefined on any failure. A `<script>` follows a
 * redirect to any host and can't say that it did, so the file is read first, where a redirect is refused, and the tag
 * then takes only the very bytes read here (`integrity`). The tag normally gets them from the browser's cache.
 *
 * The address carries a query of its own each time. The browser lets the page read the file only if the answer allows
 * the app's origin, and a CDN that ignores `Vary` could hold a copy, made for a TV that asked with no `Origin`, that
 * doesn't. The household host ignores the query.
 */
function checkedScript(scope: Scope, origin: string, name: string): Promise<Checked | undefined> {
  const url = `${origin}${SCRIPT_PATH}${name}?app=${Math.random().toString(36).slice(2)}`;
  return within(scope, DOWNLOAD_TIMEOUT_MS, () => read(scope, url, {}).then((response) => {
    if (!response.ok || response.url !== url) return undefined;
    return response.arrayBuffer().then((body): Checked | Promise<Checked> => {
      const subtle = scope.crypto && scope.crypto.subtle;
      if (!subtle) return { url, integrity: undefined };
      return subtle.digest('SHA-256', body)
        .then((hash) => ({ url, integrity: `sha256-${scope.btoa(String.fromCharCode(...new Uint8Array(hash)))}` }));
    });
  }));
}

/**
 * Starts the loader in `scope` (the page's window) for `document`. Runs once per page, however often it is started.
 *
 * The add-on counts as loaded only once its script's `load` fires. If the script fails to load (a release deployed
 * between the manifest and the script, so the name is gone; no network), its tag is removed, so neither the loader nor
 * the add-on takes it for a loaded one, and the host is asked for the manifest again later, as after a failed manifest.
 */
export function startLoader(scope: Scope, document: Document, patterns: readonly string[]): void {
  if (scope.__jellypassTvLoader) return;
  scope.__jellypassTvLoader = true;
  let loaded = false;
  let asking = false;
  /** The add-on's tag this loader added, while the browser loads it. */
  let adding: HTMLScriptElement | undefined;
  let host: string | undefined;
  let retryAt = 0;
  let wait = FIRST_RETRY_MS;
  const backOff = () => {
    retryAt = scope.performance.now() + wait;
    wait = Math.min(wait * 2, MOST_RETRY_MS);
  };
  const add = (checked: Checked) => {
    const script = document.createElement('script');
    script.addEventListener('load', () => {
      if (adding !== script) return;
      adding = undefined;
      loaded = true;
    });
    script.addEventListener('error', () => {
      if (adding !== script) return;
      adding = undefined;
      try {
        if (script.parentNode) script.parentNode.removeChild(script);
      } catch {
        // Fails safe: the tag is left, and is taken for the add-on's on the next look.
      }
      backOff();
    });
    // Asked for as it was when it was checked (with `Origin`, no credentials), which `integrity` needs too.
    script.setAttribute('crossorigin', 'anonymous');
    if (checked.integrity) script.setAttribute('integrity', checked.integrity);
    script.setAttribute('src', checked.url);
    script.setAttribute(MARKER, '');
    adding = script;
    (document.head || document.documentElement).appendChild(script);
  };
  const check = () => {
    if (loaded || asking || adding) return;
    // A page that already has the add-on (not from this loader: its own tag is `adding` until it loads) is never given another.
    if (document.querySelector(`script[${MARKER}]`)) {
      loaded = true;
      return;
    }
    const origin = householdOrigin(scope.ApiClient, patterns);
    if (!origin) return;
    if (origin !== host) {
      host = origin;
      retryAt = 0;
      wait = FIRST_RETRY_MS;
    }
    if (scope.performance.now() < retryAt) return;
    asking = true;
    void manifestScript(scope, origin).then((name) => (name ? checkedScript(scope, origin, name) : undefined)).then((checked) => {
      asking = false;
      try {
        if (loaded) return;
        // Only for the server Jellyfin web is still connected to: one it left while this was asked is not used.
        if (checked && householdOrigin(scope.ApiClient, patterns) === origin && !document.querySelector(`script[${MARKER}]`)) {
          add(checked);
          return;
        }
        if (!checked) backOff();
      } catch {
        // Fails safe: Jellyfin web is left as it is, and the host is asked again later.
        adding = undefined;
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
