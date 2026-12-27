import { ABOUT_PATH, renderAbout } from './about.js';
import { hidingKnown } from './api.js';
import { Asked } from './asked.js';
import { CollectionPage } from './collection.js';
import { COLLECTION_PATH } from './collection-model.js';
import { DiscoverData } from './discover-data.js';
import { DiscoverEntry } from './discover-entry.js';
import { DISCOVER_HASH, DISCOVER_PATH, LIST_PATH, SERVICE_PATH, STUDIO_PATH } from './discover-model.js';
import { HidePreference } from './discover-preference.js';
import { HIDDEN_PATH } from './hidden-model.js';
import { HiddenPage } from './hidden-page.js';
import { SourcePage } from './discover-source.js';
import { DiscoverPage } from './discover.js';
import { HistoryTrail } from './history-trail.js';
import { CREDENTIALS_KEY, currentSession, isSearchShown, loginServerAddress, reenterLogin, withDeviceId } from './jellyfin-web.js';
import { PageHost } from './page-host.js';
import { RequestsPage } from './requests.js';
import { REQUESTS_PATH } from './requests-model.js';
import { SearchRow } from './search.js';
import { installSearchCap } from './search-cap.js';
import { TitleCache } from './titles.js';
import { SessionWatch } from './session-watch.js';
import { TITLE_PATH, TitlePage, titleHash } from './title.js';
import { TvPairing, withDevice, type PairingStorage } from './tv-pairing.js';
import { TvPairingScreen } from './tv-pairing-screen.js';

/**
 * The JellyPass TV add-on's entry (docs/tv-addon.md): one classic script that the household gateway adds to Jellyfin
 * web's page, built by scripts/build-tv.mjs to ES2017 for the TVs' Chromium 63. It adds a JellyPass row to Jellyfin web's
 * Search page when something is searched for, and nothing to Home; a card opens the JellyPass title page, a page of
 * Jellyfin web's own (page-host.ts); a compass button in Jellyfin's header opens the Discover page, which links to My requests. It handles no key. It calls only the household app API, on the origin this script was loaded from. On a TV it also lowers the limits of Jellyfin web's own search requests (search-cap.ts).
 * In the Samsung app alone it also adds TV pairing's screen to Jellyfin web's login page, where the household requires it
 * (startPairing): the one place it handles keys, and the one thing it stores.
 */

/** The stylesheet's built (fingerprinted) name, next to this script; written in by scripts/build-tv.mjs. */
declare const __JELLYPASS_TV_CSS__: string;

const MARKER = 'data-jellypass-tv';
/** How long page changes are gathered before the pages and the Search row are checked again, in milliseconds. */
const SETTLE_MS = 50;

function start(): void {
  const scope = window as unknown as Window & { __jellypassTv?: boolean };
  // One add-on per page, whatever loaded it twice.
  if (scope.__jellypassTv) return;
  scope.__jellypassTv = true;
  // On a TV, Jellyfin web's own search asks for fewer items, people and studios (search-cap.ts), before anything else here can fail.
  safely(() => installSearchCap(window as unknown as Parameters<typeof installSearchCap>[0]));
  const script = (document.currentScript ?? document.querySelector(`script[${MARKER}]`)) as HTMLScriptElement | null;
  const source = script?.getAttribute('src');
  if (!source) return;
  let base: URL;
  try {
    base = new URL(source, location.href);
  } catch {
    return;
  }
  const stylesheet = document.createElement('link');
  stylesheet.setAttribute('rel', 'stylesheet');
  stylesheet.setAttribute('href', new URL(__JELLYPASS_TV_CSS__, base.href).href);
  stylesheet.setAttribute(MARKER, '');
  document.head.appendChild(stylesheet);
  // TV pairing, only in the Samsung app: its page is a packaged `file:` one, so the household is another origin. Never in
  // a browser or on LG, whose Jellyfin web is the household address's own page.
  const pairing = location.protocol === 'file:' && base.protocol === 'https:' ? startPairing(base.origin) : undefined;

  const api = { get ApiClient() { return (window as unknown as { ApiClient?: unknown }).ApiClient; }, fetch: (url: string, init: RequestInit) => window.fetch(url, withDeviceId(window as unknown as { ApiClient?: unknown }, init)) };
  // What the member just asked for: in memory only, shared by the pages and the Search row.
  const asked = new Asked(() => performance.now(), () => Date.now(), () => {
    safely(() => search.overlayChanged());
    safely(() => title.overlayExpired());
    safely(() => collection.overlayExpired());
    safely(() => discover.overlayChanged());
    safely(() => sources.overlayChanged());
  });
  const navigate = (hash: string) => {
    location.hash = hash;
  };
  // A member hiding or unhiding a title (from its page, or the Hidden view) changes what the Discover and service pages and the Search row hold, from what they hold: no call.
  const hiddenChanged = () => {
    safely(() => search.overlayChanged());
    safely(() => discover.overlayChanged());
    safely(() => sources.overlayChanged());
  };
  const title = new TitlePage(document, api, base.origin, asked, { changed: () => { safely(() => discover.overlayChanged()); safely(() => sources.overlayChanged()); }, hiddenChanged, navigate });
  // A film's collection, reached from its title page (a server with apiVersion 6 names it).
  const collection: CollectionPage = new CollectionPage(document, api, base.origin, asked, { changed: () => { safely(() => search.overlayChanged()); safely(() => discover.overlayChanged()); safely(() => sources.overlayChanged()); } });
  // A cancel in My requests puts the title back to Get this: the Discover and service pages and the Search row draw from the same overlay.
  // The names My requests and its Hidden view read from titles are kept for both (ten minutes, this sign-in).
  const names = new TitleCache(() => performance.now(), () => Date.now());
  const requests = new RequestsPage(document, api, base.origin, asked, { changed: () => { safely(() => search.overlayChanged()); safely(() => discover.overlayChanged()); safely(() => sources.overlayChanged()); }, navigate }, () => performance.now(), () => Date.now(), names);
  const hiddenPage = new HiddenPage(document, api, base.origin, asked, names, {
    hiddenChanged,
    changed: () => { safely(() => search.overlayChanged()); safely(() => discover.overlayChanged()); safely(() => sources.overlayChanged()); },
    navigate,
  });
  // The Discover page's answers (kept ten minutes, in memory) are timed on the monotonic clock, and the wall clock catches a long sleep.
  const discoverWatch = new SessionWatch(api, base.origin);
  const discoverData = new DiscoverData(api.fetch, base.origin, discoverWatch, () => performance.now(), () => Date.now());
  // "New only" is one choice for the Discover page and the service and studio pages.
  const hide = new HidePreference();
  const sources: SourcePage = new SourcePage(document, discoverWatch, discoverData, asked, { navigate }, hide);
  const discover = new DiscoverPage(document, discoverWatch, discoverData, asked, { navigate, openService: (id, list) => sources.prefer(id, list) }, hide);
  const discoverEntry = new DiscoverEntry(document, discoverWatch, () => navigate(DISCOVER_HASH));
  const search: SearchRow = new SearchRow(document, api, base.origin, asked, (card) => navigate(titleHash(card.mediaType, card.tmdbId)));
  // JellyPass pages at #/jellypass/..., in Jellyfin web's own "page not found" page (tv/src/page-host.ts).
  // Back on a JellyPass page (shown only where Jellyfin's header has none of its own): history when the member came from another page of Jellyfin web, else Home.
  // The trail is the session's: a sign-out, another member or a new token starts it again, so no one inherits Back destinations.
  const trail = new HistoryTrail(location.hash);
  let trailGeneration = discoverWatch.snapshot();
  const trailSession = () => {
    const now = discoverWatch.snapshot();
    if (now === trailGeneration) return;
    trailGeneration = now;
    trail.reset(location.hash);
  };
  const host = new PageHost(document, () => location.hash, () => {
    trailSession();
    if (trail.canGoBack && typeof window.history === 'object' && window.history && typeof window.history.back === 'function') window.history.back();
    else navigate('#/home');
  }, () => discoverWatch.snapshot());
  host.register(ABOUT_PATH, renderAbout);
  host.register(TITLE_PATH, (context) => title.render(context));
  host.register(COLLECTION_PATH, (context) => collection.render(context));
  host.register(REQUESTS_PATH, (context) => requests.render(context));
  // The Hidden view only once an answer has shown that the server has hiding (a card or title with its flag): before
  // that (an older server, or nothing read yet) its address is My requests, and /hidden is never asked.
  host.register(HIDDEN_PATH, (context) => (hidingKnown() ? hiddenPage.render(context) : requests.render(context)));
  host.register(DISCOVER_PATH, (context) => discover.render(context));
  host.register(SERVICE_PATH, (context) => sources.renderService(context));
  host.register(STUDIO_PATH, (context) => sources.renderStudio(context));
  host.register(LIST_PATH, (context) => sources.renderList(context));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settle = () => {
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      safely(trailSession);
      safely(() => host.update());
      safely(() => title.update());
      safely(() => collection.update());
      safely(() => requests.update());
      safely(() => hiddenPage.update());
      safely(() => discover.update());
      safely(() => sources.update());
      safely(() => discoverEntry.update());
      safely(() => search.update());
      if (pairing) safely(pairing);
    }, SETTLE_MS);
  };
  new MutationObserver(settle).observe(document.body ?? document.documentElement, { childList: true, subtree: true });
  // Every document listener is a capturing, passive one: it observes, and can neither stop nor prevent what Jellyfin web does.
  const listen = (type: string, run: (event: Event) => void) => document.addEventListener(type, run, { capture: true, passive: true });
  listen('viewshow', (event) => {
    if (isSearchShown(event)) safely(() => search.shown());
  });
  // The search field being typed in changes no element, so the page's changes alone would not show it.
  listen('input', () => safely(() => search.update()));
  listen('focusin', (event) => safely(() => host.focusIn(event)));
  for (const type of ['keydown', 'pointerdown', 'mousedown', 'touchstart']) {
    listen(type, () => {
      safely(() => host.userInput());
      safely(() => search.userInput());
    });
  }
  listen('pageshow', (event) => safely(() => host.pageShown(event)));
  // A hash change is seen at once, so Jellyfin web's "Page not found" is hidden before it is drawn.
  window.addEventListener('hashchange', () => {
    if (pairing) safely(pairing);
    safely(trailSession);
    safely(() => trail.changed(location.hash));
    safely(() => host.update());
  });
  safely(() => host.update());
  safely(() => discoverEntry.update());
  search.update();
}

/**
 * TV pairing on the Samsung app (tv-pairing.ts): its owner for `origin` (this add-on's household address), its screen,
 * and the page's `fetch` wrapped so Jellyfin web's profile list and sign-in carry the device secret. Returns what to run
 * whenever the page or its route changes: it tells the owner which server the login page is for, or which server
 * Jellyfin web is signed in to, and redraws.
 */
function startPairing(origin: string): () => void {
  const scope = window as unknown as Window;
  const original = scope.fetch.bind(scope);
  let storage: PairingStorage | undefined;
  try {
    storage = scope.localStorage;
  } catch {
    storage = undefined;
  }
  const pairing: TvPairing = new TvPairing({
    origin,
    scope: { fetch: original, setTimeout: (run, ms) => scope.setTimeout(run, ms), clearTimeout: (handle) => scope.clearTimeout(handle as number), storage },
    changed: () => safely(() => screen.update()),
    reenter: () => safely(() => { reenterLogin(location); }),
    // Signed out in the admin site while in use: the packaged page loaded again from its start, without its route, as
    // when the app starts (Jellyfin web's own connection error page reloads the same way). Its token is refused, so it
    // shows the login page, where the code is offered.
    restart: () => safely(() => { location.replace(location.href.split('#')[0] as string); }),
  });
  const screen = new TvPairingScreen(document, pairing);
  scope.fetch = withDevice(original, pairing);
  // The screen's keys, on `window` before Jellyfin web's own listener there: Back and the arrows while it is up.
  scope.addEventListener('keydown', (event) => safely(() => screen.keyDown(event)), true);
  document.addEventListener('focusin', (event) => safely(() => screen.focusIn(event)), { capture: true, passive: true });
  const update = () => {
    safely(() => {
      const login = loginOrigin();
      const session = /^#!?\/login/i.test(location.hash) ? undefined : currentSession(window as unknown as { ApiClient?: unknown });
      pairing.where(login, session ? session.origin : undefined);
    });
    safely(() => screen.update());
  };
  update();
  return update;
}

/** The origin of the server Jellyfin web's login page is for, while it is shown and is an HTTPS address with no path. */
function loginOrigin(): string | undefined {
  let credentials: string | null = null;
  try {
    credentials = /^#!?\/login/i.test(location.hash) ? window.localStorage.getItem(CREDENTIALS_KEY) : null;
  } catch {
    credentials = null;
  }
  const address = loginServerAddress(location.hash, credentials);
  if (address === undefined) return undefined;
  try {
    const url = new URL(address);
    return url.protocol === 'https:' && (url.pathname === '/' || url.pathname === '') && !url.username && !url.password ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/** Never lets the add-on break Jellyfin web: on any surprise it simply is not there. */
function safely(run: () => void): void {
  try {
    run();
  } catch {
    // Nothing is logged: a message could carry what the page holds.
  }
}

safely(start);
