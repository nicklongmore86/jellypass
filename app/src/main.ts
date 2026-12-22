import { ApiError, COLLECTIONS_API_VERSION, createApi, createSignInApi, HIDING_API_VERSION, SessionChangedError, type Api, type ApiErrorKind, type SignInApi } from './api.js';
import {
  accountText,
  accountView,
  cardList,
  cardItem,
  addCardControls,
  collectionView,
  collectionPreview,
  type CollectionHandler,
  type CollectionOutcome,
  el,
  ERROR_TEXT,
  errorState,
  type GetThisHandler,
  type RateLimitedOutcome,
  type CardActions,
  hiddenItem,
  HIDE_TEXT,
  hideFailureText,
  type HideOutcome,
  HEADER_TITLE,
  heroCarousel,
  DISCOVER_FILTERS,
  DISCOVER_TEXT,
  type DiscoverFilter,
  discoverHref,
  discoverSwitch,
  homeView,
  NETWORK_ACCENTS,
  type RowAccent,
  matchesRequestFilter,
  NO_REQUEST_FILTER,
  REQUEST_FILTER_TEXT,
  requestFilterActive,
  requestFilterBar,
  requestFilterEmptyText,
  type RequestFilter,
  REQUESTS_TEXT,
  requestItem,
  requestViews,
  href as cardHref,
  CANCEL_TEXT,
  type CancelHandler,
  searchForm,
  searchStatusText,
  seasonView,
  setRequestTitle,
  skeletonDetail,
  skeletonHero,
  skeletonGrid,
  skeletonRequests,
  skeletonRow,
  justWatchNote,
  SOURCE_LISTS,
  SOURCE_TEXT,
  sourceHeading,
  sourceHref,
  sourceRow,
  sourceTabs,
  type SourceList,
  studioStrip,
  titleDetail,
  titleRow,
  type RowVariant,
  rowFocusShift,
} from './render.js';
import { HiddenPager } from './hidden.js';
import { icon } from './icons.js';
import { clearSignIn, deviceId, jellyfinToken, knownDeviceIds } from './session.js';
import { showSignIn } from './signin.js';
import type { Card, Collection, CollectionFilm, DiscoverList, HiddenEntry, HiddenList, MediaType, Me, Network, Page, RequestEntry, Source, SourceKind, Sources } from './types.js';

/** One of the Discover page's rows, fetched from a discover list; `eager` rows are asked for at once, the others as they near the screen. */
interface DiscoverRow {
  part: 'row';
  list: DiscoverList;
  heading: string;
  variant: RowVariant;
  eager: boolean;
  accent: RowAccent;
}
/** The Discover page is these in order: discover rows, and the places where the services' rows, the studios' strip and the JustWatch credit go. */
type DiscoverPart = DiscoverRow | { part: 'networks' } | { part: 'studios' } | { part: 'credit' };
const row = (list: DiscoverList, heading: string, variant: RowVariant, eager: boolean, accent: RowAccent = 'default'): DiscoverRow =>
  ({ part: 'row', list, heading, variant, eager, accent });
/**
 * What the Discover page shows under each filter. The first row is also the hero's source. Only the first four rows are eager (three
 * under TV, which has fewer): that is the page's whole TMDB cost on first load, and everything below waits to near the
 * screen. Movies and TV ask for their own lists (a mixed page is never filtered on the phone, which would leave rows
 * half empty): the per-kind trending lists, a service's films or its series.
 */
const DISCOVER_LAYOUT: Record<DiscoverFilter, readonly DiscoverPart[]> = {
  all: [
    row('trending', 'Trending', 'poster', true),
    row('popular-movies', 'Popular movies', 'backdrop', true),
    row('popular-tv', 'Popular series', 'backdrop', true),
    row('new-movies', 'New movie releases', 'backdrop', true),
    row('upcoming', 'Upcoming movies', 'poster', false),
    row('upcoming-tv', 'Upcoming series', 'poster', false),
    { part: 'networks' },
    { part: 'studios' },
    { part: 'credit' },
  ],
  movies: [
    row('trending-movies', 'Trending movies', 'poster', true),
    row('popular-movies', 'Popular movies', 'backdrop', true),
    row('new-movies', 'New movie releases', 'backdrop', true),
    row('upcoming', 'Upcoming movies', 'poster', true),
    { part: 'networks' },
    { part: 'studios' },
    { part: 'credit' },
  ],
  tv: [
    row('trending-tv', 'Trending series', 'poster', true),
    row('popular-tv', 'Popular series', 'backdrop', true),
    row('upcoming-tv', 'Upcoming series', 'poster', true),
    { part: 'networks' },
  ],
};
/** What a service's row lists under each filter: its films and series mixed, its films, or its series. */
const NETWORK_LIST: Record<DiscoverFilter, SourceList> = { all: 'all', movies: 'films', tv: 'series' };
/** How far below (or above) the screen a lazy row starts loading, so it is usually there by the time it scrolls in. */
const LAZY_MARGIN_PX = 400;
/** The Discover page's name, in the header and the window's title. */
const DISCOVER_HEADING = 'Discover';
const SEARCH_DEBOUNCE_MS = 300;
const MAX_QUERY_LENGTH = 100;
/** "My requests" names its titles from TMDB a few at a time, so a long list is never a burst of calls. */
const REQUESTS_PER_PAGE = 10;
const REQUEST_TITLE_CALLS = 4;

const doc = document;
const main = doc.getElementById('screen') as HTMLElement;
const status = doc.getElementById('status') as HTMLElement;
const backButton = doc.getElementById('back') as HTMLButtonElement;
/** The header: the Back button and the screen's title, nothing else. */
const appHeader = doc.querySelector('.app-header') as HTMLElement;
const headerTitle = doc.getElementById('header-title') as HTMLElement;
const TAB_ICONS = { home: 'home', search: 'search', requests: 'requests', account: 'account' } as const;

// The chrome's icons are drawn here, node by node, so the page itself carries no markup for them.
backButton.append(icon(doc, 'back'));
for (const link of doc.querySelectorAll<HTMLAnchorElement>('nav a[data-nav]')) {
  const name = TAB_ICONS[link.dataset['nav'] as keyof typeof TAB_ICONS];
  if (name) link.prepend(icon(doc, name));
}
const origin = location.origin;

const api: Api = createApi({
  // Through the window, so a test page can stand in for the network without replacing Node's own fetch.
  fetch: (input, init) => window.fetch(input, init),
  token: () => {
    try {
      return jellyfinToken(localStorage, origin);
    } catch {
      return undefined;
    }
  },
  deviceIds,
});

const signInApi: SignInApi = createSignInApi({
  fetch: (input, init) => window.fetch(input, init),
  deviceId: () => deviceId(localStorage),
  deviceIds,
  deviceName: deviceName(typeof navigator === 'object' ? navigator.userAgent ?? '' : ''),
});

function deviceIds(): string[] {
  try {
    return knownDeviceIds(localStorage);
  } catch {
    return [];
  }
}

/** A short name for Jellyfin's device list, from the browser's own description of the device. */
function deviceName(userAgent: string): string {
  if (/iPhone/.test(userAgent)) return 'iPhone';
  if (/iPad/.test(userAgent)) return 'iPad';
  if (/Android/.test(userAgent)) return 'Android';
  if (/Macintosh/.test(userAgent)) return 'Mac';
  if (/Windows/.test(userAgent)) return 'Windows';
  if (/Linux/.test(userAgent)) return 'Linux';
  return 'Browser';
}

/** Each navigation gets a new one; work for an earlier navigation checks it before touching the page. */
let navigation = 0;
let navigationAbort: AbortController | undefined;
let me: Me | undefined;
/** My requests' filters, kept while the app is open (like the other in-memory state), and reset with any change of member or a sign-out. */
let requestFilter: RequestFilter = { ...NO_REQUEST_FILTER };
/** The access token the app last saw; when it changes (or goes), what belonged to the old member goes with it. */
let seenToken = jellyfinToken(localStorage, origin);

function syncCredentials(): boolean {
  const token = jellyfinToken(localStorage, origin);
  if (token === seenToken) return false;
  seenToken = token;
  me = undefined;
  requestFilter = { ...NO_REQUEST_FILTER };
  api.forgetAsked();
  clearToast();
  return true;
}
let first = true;

function announce(message: string): void {
  status.textContent = message;
}

function setTitle(title?: string): void {
  doc.title = title ? `${title} – JellyPass` : 'JellyPass';
}

function kindOf(error: unknown): ApiErrorKind {
  return error instanceof ApiError ? error.kind : 'unavailable';
}

/** A failed Get this or Cancel's outcome: its kind, or, for a 429 that said how long to wait, the wait too. */
function refusalOf(error: unknown): ApiErrorKind | RateLimitedOutcome {
  if (error instanceof ApiError && error.kind === 'rate_limited' && error.retryAfterSeconds !== undefined) {
    return { kind: 'rate_limited', retryAfterSeconds: error.retryAfterSeconds };
  }
  return kindOf(error);
}

/** The fixed chrome's real heights go onto the root as custom properties through the CSSOM (no style attribute is written via markup or setAttribute; style-src 'self' allows CSSOM writes). At large text or zoom the header grows, the tab bar grows and the chips would wrap, so the scroll padding follows what is measured, not a one-row guess. The stylesheet's rem estimates stay as the fallback until then. */
const watchers = new Map<string, ResizeObserver>();

function measure(property: string, element: HTMLElement | null): void {
  watchers.get(property)?.disconnect();
  watchers.delete(property);
  const root = doc.documentElement;
  if (!element) {
    root.style.removeProperty(property);
    return;
  }
  const apply = (): void => {
    const height = element.getBoundingClientRect().height;
    if (height >= 0) root.style.setProperty(property, `${height}px`);
  };
  apply();
  if (typeof ResizeObserver === 'function') {
    const watcher = new ResizeObserver(apply);
    watcher.observe(element);
    watchers.set(property, watcher);
  }
}

measure('--header-box', doc.querySelector<HTMLElement>('.app-header'));
measure('--tabbar-box', doc.querySelector<HTMLElement>('.tabbar'));

/** `data-discover-switch` is on the body whenever the sticky All | Movies | TV switch is on the page, hero or no hero, so the scroll padding that clears it never depends on the hero. */
function markSwitch(): void {
  const band = main.querySelector<HTMLElement>('.discover-switch');
  if (band) doc.body.setAttribute('data-discover-switch', '');
  else doc.body.removeAttribute('data-discover-switch');
  measure('--switch-height', band);
}

/** The header shows the screen's title (the page's own heading marked `data-header-title`); with neither a Back button nor a title it shrinks to the status bar's safe area. */
function syncHeader(): void {
  const text = main.querySelector<HTMLElement>(`h1[${HEADER_TITLE}]`)?.textContent ?? '';
  headerTitle.textContent = text;
  if (backButton.hidden && !text) appHeader.setAttribute('data-bare', '');
  else appHeader.removeAttribute('data-bare');
}

function show(...nodes: Node[]): void {
  main.replaceChildren(...nodes);
  syncHeader();
  markSwitch();
  main.setAttribute('aria-busy', 'false');
}

function busy(...nodes: Node[]): void {
  main.replaceChildren(...nodes);
  syncHeader();
  markSwitch();
  main.setAttribute('aria-busy', 'true');
  announce('Loading…');
}

function focusHeading(): void {
  if (first) {
    first = false;
    return;
  }
  const heading = main.querySelector<HTMLElement>('h1');
  heading?.focus({ preventScroll: true });
  // Coming back, the page goes where it was unless the member has taken over; a new screen starts at the top.
  if (!restoring) appScrollTo(0);
  else if (restoreLive(restoring)) appScrollTo(restoring.y);
}

/**
 * The app moves the page here. A plain `scroll` event is never read as the member's: the browser clamps, re-anchors and
 * lays out on its own, and fires one each time. Only wheel, touch, pointer and key input (and typing in search) take
 * a pending restoration away.
 */
function appScrollTo(y: number): void {
  window.scrollTo(0, y);
  markScrolled();
}
/** The chosen Discover chip, ring included, sits fully inside the chip row's horizontal scroll. Runs after the browser's own focus scroll and after the tick has changed the chips' widths (a frame later, so the final bounds are measured), and jumps rather than glides under reduced motion. */
const CHIP_RING = 4; // the focus outline: 3px wide, 1px offset
function revealChip(chip: HTMLElement | null): void {
  const scroller = chip?.closest<HTMLElement>('.segmented-discover');
  if (!chip || !scroller) return;
  const settle = (): void => {
    const box = chip.getBoundingClientRect();
    const view = scroller.getBoundingClientRect();
    const over = box.right + CHIP_RING - (view.left + scroller.clientWidth);
    const under = view.left - (box.left - CHIP_RING);
    const by = under > 0 ? -under : over > 0 ? over : 0;
    if (!by) return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
    scroller.scrollTo({ left: scroller.scrollLeft + by, behavior: reduced ? 'auto' : 'smooth' });
  };
  // Without frames there is no layout to measure (a test page), so there is nothing to reveal.
  if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(() => window.requestAnimationFrame(settle));
}
function appScrollLeft(list: HTMLElement, left: number): void {
  list.scrollLeft = left;
}

/**
 * A card focused by Tab sits fully in its row: a row scrolls sideways, and the browser's own focus scroll can leave the
 * card almost off the edge. The card is centred (where its scroll snap would put it, so the row's re-snap leaves it there), or started at the row's edge if it is wider than the row, straight away
 * so reduced motion needs nothing special. This is the page's own scroll, not the member's: it neither cancels nor
 * fights a restoration (the keydown that moved focus already cancelled it).
 */
function showFocusedCard(event: FocusEvent): void {
  const link = event.target instanceof Element ? event.target.closest('.row-list .card-link, .logo-list .logo-link') : null;
  // After the browser's own focus scroll, which would otherwise settle last.
  if (link) requestAnimationFrame(() => bringCardIntoRow(link));
}
/** The browser's focus scroll can leave a tall card's foot behind the tab bar at large text; the root's bottom scroll padding is the measured tab bar plus the focus ring's room, so the page is nudged up to it. */
function clearTabBar(box: DOMRect): void {
  const padding = parseFloat(getComputedStyle(doc.documentElement).scrollPaddingBottom);
  const limit = (window.innerHeight || doc.documentElement.clientHeight) - (Number.isFinite(padding) ? padding : 0);
  if (box.bottom > limit && box.height > 0) window.scrollBy(0, box.bottom - limit);
}
function bringCardIntoRow(link: Element): void {
  const list = link.closest<HTMLElement>('.row-list, .logo-list');
  if (!list || document.activeElement !== link) return;
  const card = link.closest('.card, .logo-card') ?? link;
  const box = card.getBoundingClientRect();
  clearTabBar(box);
  const view = list.getBoundingClientRect();
  const right = Math.min(view.right, document.documentElement.clientWidth);
  if (box.left >= view.left && box.right <= right) return;
  // A card that fits is centred (where the row's snap settles); one wider than the snapport starts at its leading edge.
  list.scrollLeft += rowFocusShift(box, view, parseFloat(getComputedStyle(list).scrollPaddingRight));
}

/** The Discover page runs its sticky filter band the page's full width (`discover`); every other screen has the page's own gutters. */
function setChrome(kind?: 'discover'): void {
  if (kind) doc.body.setAttribute('data-chrome', kind);
  else doc.body.removeAttribute('data-chrome');
}
/** A plain `scroll` listener only styles the header; it is never read as the member taking over a restoration. */
let scrolledState = false;
let scrollFrame = 0;
function markScrolled(): void {
  const scrolled = (window.scrollY || 0) > 40;
  if (scrolled === scrolledState) return;
  scrolledState = scrolled;
  if (scrolled) doc.body.setAttribute('data-scrolled', '');
  else doc.body.removeAttribute('data-scrolled');
}
/** The scroll listener: at most one check per frame, and the body is written only when the offset crosses 40px. */
function onScroll(): void {
  if (scrollFrame) return;
  if (typeof window.requestAnimationFrame !== 'function') return markScrolled();
  scrollFrame = window.requestAnimationFrame(() => {
    scrollFrame = 0;
    markScrolled();
  });
}

/**
 * Where the member was on each screen they left, kept in memory only and keyed by the app's own history entry. It holds
 * scroll offsets and how much was loaded, never anything the API returned: the data itself is fetched again.
 */
interface Position {
  y: number;
  /** Each discover row's horizontal scroll, by the row list's `aria-labelledby`. */
  rows?: Record<string, number>;
  /** The Discover page's hero carousel's horizontal scroll. */
  hero?: number;
  /** Search, a network's or a studio's page: result pages loaded. My requests: entries shown. */
  loaded?: number;
  /** Discover: the lazy rows that had been fetched (by their slot's key), fetched again at once on coming back. */
  lazy?: string[];
}
const positions = new Map<number, Position>();
/** This history entry's place among the entries the app itself pushed; 0 is where the app was opened. */
let depth = 0;
let lastDepth = -1;
/** Set when Back replaces the entry with its parent, so the parent is entry 0 and the next Back leaves nothing behind. */
let replacingEntry = false;
let shownDepth: number | undefined;
let shownRoute: Route | undefined;
/** What the screen being drawn should come back to, when the member got here by going back (or forward). */
let restoring: Position | undefined;
/** Set by anything the member does after the screen was drawn: from then on the position is theirs and not put back. */
let restoreCancelled = false;
/** A restoration still owed: it belongs to the screen on show (stale completions never match) and nobody has taken over. */
function restoreLive(position: Position | undefined): position is Position {
  return position !== undefined && position === restoring && !restoreCancelled;
}
/** Most entries kept; the oldest are forgotten first. */
const MAX_POSITIONS = 50;
let searchPages = 1;
let requestsShown = 0;
let sourcePages = 1;

try {
  // The page puts the scroll back itself, once its screen is drawn; the browser's own guess would fight it.
  history.scrollRestoration = 'manual';
} catch {
  // Not every browser lets the page choose.
}

/** Reads the screen that is about to be replaced; run first, while its scroll offsets are still in the page. */
function capturePosition(): void {
  if (shownDepth === undefined || shownRoute === undefined) return;
  if (main.getAttribute('aria-busy') !== 'false') return;
  // A lazy row still waiting to come near the screen is a skeleton by design; any other skeleton is a screen still loading.
  if (Array.from(main.querySelectorAll('.skeleton')).some((node) => !node.closest('[data-lazy]'))) return;
  const position: Position = { y: Math.max(0, Math.round(window.scrollY || 0)) };
  const rows: Record<string, number> = {};
  for (const list of main.querySelectorAll<HTMLElement>('ul.row-list[aria-labelledby], ul.logo-list[aria-labelledby]')) {
    const id = list.getAttribute('aria-labelledby') ?? '';
    if (id) rows[id] = Math.max(0, Math.round(list.scrollLeft || 0));
  }
  if (Object.keys(rows).length) position.rows = rows;
  const hero = main.querySelector<HTMLElement>('.hero-track');
  if (hero) position.hero = Math.max(0, Math.round(hero.scrollLeft || 0));
  if (shownRoute.name === 'search') position.loaded = searchPages;
  if (shownRoute.name === 'requests') position.loaded = requestsShown;
  if (shownRoute.name === 'network' || shownRoute.name === 'studio') position.loaded = sourcePages;
  const lazy = Array.from(main.querySelectorAll<HTMLElement>('[data-lazy="loaded"], [data-lazy="loading"]')).map((slot) => slot.dataset['key'] ?? '');
  if (lazy.length) position.lazy = lazy;
  positions.delete(shownDepth);
  positions.set(shownDepth, position);
  while (positions.size > MAX_POSITIONS) positions.delete(positions.keys().next().value as number);
}

/** Numbers this history entry. An entry the app has not seen is a new one (or Back's replacement) and drops what lay ahead. */
function stampHistory(): void {
  const state: unknown = history.state;
  const stamped = state && typeof state === 'object' ? (state as { jp?: unknown }).jp : undefined;
  if (typeof stamped === 'number') {
    depth = stamped;
  } else {
    depth = replacingEntry ? 0 : lastDepth + 1;
    try {
      history.replaceState({ jp: depth }, '');
    } catch {
      // The number is still known in memory.
    }
    for (const key of [...positions.keys()]) if (key >= depth) positions.delete(key);
  }
  replacingEntry = false;
  lastDepth = depth;
}

/** Where Back goes when the app was opened on this screen and there is nothing in the app to go back to. */
function parentHash(route: Route): string {
  if (route.name === 'season') return `#/tv/${route.id}`;
  if (route.name === 'hidden') return '#/requests';
  // A service's or a studio's page is reached from Discover.
  if (route.name === 'network' || route.name === 'studio') return '#/discover';
  return '#/';
}

function goBack(): void {
  if (depth > 0) {
    history.back();
    return;
  }
  const route = shownRoute ?? parse(location.hash);
  replacingEntry = true;
  location.replace(parentHash(route));
}

async function loadMe(signal: AbortSignal): Promise<void> {
  if (me) return;
  me = await api.me(signal);
}

/** The sign-in screen, in place of whatever was showing; `expired` when a sign-in the app held was refused. */
function signIn(signal: AbortSignal, current: () => boolean, expired: boolean): void {
  me = undefined;
  requestFilter = { ...NO_REQUEST_FILTER };
  api.forgetAsked();
  clearToast();
  setChrome();
  void showSignIn({
    doc,
    api: signInApi,
    storage: localStorage,
    origin,
    show,
    announce,
    setTitle,
    focusHeading,
    signedIn: () => void render(),
    current,
    signal,
  }, expired);
}

/** Whether this server has collections (`apiVersion` 6); a server before it shows no link to one. */
function supportsCollections(): boolean {
  return (me?.apiVersion ?? 0) >= COLLECTIONS_API_VERSION;
}

/** Whether this server has hiding titles (`apiVersion` 3); a server before it shows none of it and is never asked. */
function supportsHiding(): boolean {
  return (me?.apiVersion ?? 0) >= HIDING_API_VERSION;
}

/**
 * Hides or unhides one title: the call, once, and how it ended. A refused sign-in takes over the screen; every other
 * failure is returned for the caller to say in fixed words. Never rejects, and is never given the screen's abort
 * signal: a change the member asked for is sent whether or not they leave the screen. An answer that comes after the
 * sign-in ended (signed out, another member, a refused call) is `stale`: the caller then does and says nothing.
 */
async function changeHidden(mediaType: MediaType, id: number, hidden: boolean): Promise<HideOutcome> {
  const session = api.session();
  try {
    await api.setHidden(mediaType, id, hidden);
    return api.session() === session ? 'accepted' : 'stale';
  } catch (error) {
    // An ApiError is this call's own answer, in the session it was sent in (the api says SessionChangedError for any
    // answer that came after): its own refusal ends that session, and it still takes the member to sign-in.
    if (error instanceof SessionChangedError || (!(error instanceof ApiError) && api.session() !== session)) return 'stale';
    const kind = kindOf(error);
    if (kind === 'unauthorized') {
      const mine = navigation;
      signIn((navigationAbort as AbortController).signal, () => mine === navigation, Boolean(jellyfinToken(localStorage, origin)));
    }
    return kind;
  }
}

/** The one line that follows a hide from a card: what happened, with Undo when it can be undone. Gone with the next screen. */
let toast: HTMLElement | undefined;
function clearToast(): void {
  toast?.remove();
  toast = undefined;
}
function showToast(text: string, undo?: { label: string; run: () => Promise<void> }, failed = false): void {
  clearToast();
  // Undo belongs to the sign-in it was offered in: pressed after that ended, it only goes away.
  const session = api.session();
  const note = el(doc, 'p', { class: 'toast-text', text });
  const box = el(doc, 'div', { class: 'toast', attrs: { role: failed ? 'alert' : 'status' } }, [note]);
  if (undo) {
    const button = el(doc, 'button', { class: 'button button-small button-secondary', text: HIDE_TEXT.undo, attrs: { type: 'button', 'aria-label': undo.label } });
    button.addEventListener('click', () => {
      if (button.disabled) return;
      if (api.session() !== session) return void (toast === box && clearToast());
      button.disabled = true;
      void undo.run().finally(() => { button.disabled = false; });
    });
    box.append(button);
  }
  const dismiss = el(doc, 'button', { class: 'button button-small button-secondary', text: HIDE_TEXT.dismiss, attrs: { type: 'button' } });
  dismiss.addEventListener('click', clearToast);
  box.append(dismiss);
  toast = box;
  doc.body.append(box);
}

/** What the screen put there for a card that left it: put back where it was by Undo. */
interface Removal {
  node: Element;
  parent: Element;
  before: Node | null;
  /** In place of the list when this was its last card. */
  placeholder?: Element;
}

/** Takes the title's cards off this screen at once (a row, See all, a service or studio page) and tells where each was. */
function removeCards(card: Pick<Card, 'mediaType' | 'tmdbId'>): Removal[] {
  const target = cardHref(card);
  const removals: Removal[] = [];
  for (const link of Array.from(main.querySelectorAll<HTMLAnchorElement>('li.card > a.card-link'))) {
    if (link.getAttribute('href') !== target) continue;
    const node = link.parentElement as Element;
    const parent = node.parentElement as Element;
    const removal: Removal = { node, parent, before: node.nextSibling };
    node.remove();
    if (parent.tagName === 'UL' && parent.children.length === 0) {
      removal.placeholder = el(doc, 'p', { class: 'muted', text: 'Nothing to show here right now.' });
      parent.replaceWith(removal.placeholder);
    }
    removals.push(removal);
  }
  return removals;
}

function restoreCards(removals: readonly Removal[]): Element | undefined {
  let first: Element | undefined;
  for (const { node, parent, before, placeholder } of removals) {
    if (placeholder?.isConnected) placeholder.replaceWith(parent);
    parent.insertBefore(node, before && before.parentNode === parent ? before : null);
    first ??= node.querySelector('a.card-link') ?? undefined;
  }
  return first;
}

/** After a card left, focus goes to its neighbour (the next card, else the previous), else the row's heading, else the screen's. */
function focusBeside(removal: Removal | undefined): void {
  const scope = removal?.placeholder ?? removal?.parent;
  const next = removal?.before?.nodeType === 1 ? (removal.before as Element) : removal?.parent.lastElementChild;
  const target = next?.querySelector<HTMLElement>('a.card-link')
    ?? scope?.closest('section')?.querySelector<HTMLElement>('h2')
    ?? main.querySelector<HTMLElement>('h1');
  if (target) {
    if (!target.hasAttribute('tabindex') && target.tagName !== 'A') target.setAttribute('tabindex', '-1');
    target.focus({ preventScroll: true });
  }
}

/**
 * The controls on a card: "Not interested" in a menu, and Unhide on a title that Search marks hidden. On Discover (a row,
 * See all, a service or studio page) a hidden title leaves the screen at once, with Undo in a line that stays until the
 * member goes on; in Search it stays, marked, and Unhide is on its card. Undefined for a server before `apiVersion` 3.
 */
function cardActionsFor(surface: 'discover' | 'search'): CardActions | undefined {
  if (!supportsHiding()) return undefined;
  const actions: CardActions = {
    async hide(card, item) {
      const outcome = await changeHidden(card.mediaType, card.tmdbId, true);
      if (outcome !== 'accepted') {
        if (outcome !== 'unauthorized' && outcome !== 'stale') showToast(hideFailureText(outcome), undefined, true);
        return;
      }
      announce(HIDE_TEXT.hidden(card.title));
      if (surface === 'search') {
        const marked = cardItem(doc, { ...card, hidden: true }, actions);
        item.replaceWith(marked);
        marked.querySelector<HTMLElement>('.card-unhide')?.focus({ preventScroll: true });
        const undoMark = {
          label: HIDE_TEXT.undoLabel(card.title),
          run: async (): Promise<void> => {
            const undone = await changeHidden(card.mediaType, card.tmdbId, false);
            if (undone !== 'accepted') return void (undone !== 'unauthorized' && undone !== 'stale' && showToast(hideFailureText(undone), undoMark, true));
            const back = cardItem(doc, { ...card, hidden: false }, actions);
            marked.replaceWith(back);
            back.querySelector<HTMLElement>('.card-more')?.focus({ preventScroll: true });
            clearToast();
            announce(HIDE_TEXT.unhidden(card.title));
          },
        };
        showToast(HIDE_TEXT.hidden(card.title), undoMark);
        return;
      }
      const removals = removeCards(card);
      focusBeside(removals.find((removal) => removal.node === item) ?? removals[0]);
      const undo = {
        label: HIDE_TEXT.undoLabel(card.title),
        run: async (): Promise<void> => {
          const undone = await changeHidden(card.mediaType, card.tmdbId, false);
          // A failed Undo says why and keeps Undo, so it can be tried again.
          if (undone !== 'accepted') return void (undone !== 'unauthorized' && undone !== 'stale' && showToast(hideFailureText(undone), undo, true));
          const first = restoreCards(removals);
          clearToast();
          announce(HIDE_TEXT.unhidden(card.title));
          (first as HTMLElement | undefined)?.focus({ preventScroll: true });
        },
      };
      showToast(HIDE_TEXT.hidden(card.title), undo);
    },
    async unhide(card, item) {
      const outcome = await changeHidden(card.mediaType, card.tmdbId, false);
      if (outcome === 'stale') return;
      if (outcome !== 'accepted') {
        const button = item.querySelector<HTMLButtonElement>('.card-unhide');
        if (button) {
          button.disabled = false;
          button.textContent = HIDE_TEXT.unhide;
        }
        if (outcome !== 'unauthorized') showToast(hideFailureText(outcome), undefined, true);
        return;
      }
      const shown = cardItem(doc, { ...card, hidden: false }, actions);
      item.replaceWith(shown);
      shown.querySelector<HTMLElement>('.card-more')?.focus({ preventScroll: true });
      announce(HIDE_TEXT.unhidden(card.title));
    },
  };
  return actions;
}

function failure(kind: ApiErrorKind, retry: () => void): void {
  if (kind === 'unauthorized') {
    // No sign-in, or one Jellyfin no longer accepts: the app's own sign-in takes over this screen.
    const mine = navigation;
    signIn((navigationAbort as AbortController).signal, () => mine === navigation, Boolean(jellyfinToken(localStorage, origin)));
    return;
  }
  setTitle('Error');
  setChrome();
  show(errorState(doc, kind, retry));
  announce('');
  focusHeading();
}

interface Route {
  name: 'home' | 'discover' | 'search' | 'requests' | 'hidden' | 'movie' | 'tv' | 'season' | 'collection' | 'account' | SourceKind;
  id?: number;
  season?: number;
  query?: string;
  /** A network's page: which of its lists (`?kind=series` or `films`; anything else is All). */
  list?: SourceList;
  /** Discover: which filter (`?kind=movies` or `tv`; anything else is All). */
  filter?: DiscoverFilter;
}

/** Only an empty hash or one that starts `#/` names a screen; anything else (the skip link's `#screen`) is not a route. */
function isRouteHash(hash: string): boolean {
  return hash === '' || hash === '#' || hash.startsWith('#/');
}

function parse(hash: string): Route {
  const [path = '', queryString = ''] = hash.replace(/^#/, '').split('?', 2);
  if (path === '/search') return { name: 'search', query: new URLSearchParams(queryString).get('q') ?? '' };
  // The old About address is the Account tab now.
  if (path === '/account' || path === '/about') return { name: 'account' };
  if (path === '/requests') return { name: 'requests' };
  if (path === '/requests/hidden') return { name: 'hidden' };
  const season = /^\/tv\/(\d{1,10})\/season\/(\d{1,4})$/.exec(path);
  if (season) return { name: 'season', id: Number(season[1]), season: Number(season[2]) };
  const source = /^\/(network|studio)\/(\d{1,10})$/.exec(path);
  if (source?.[1] === 'studio') return { name: 'studio', id: Number(source[2]) };
  if (source) {
    const list = new URLSearchParams(queryString).get('kind');
    return { name: 'network', id: Number(source[2]), list: list === 'series' || list === 'films' ? list : 'all' };
  }
  const collection = /^\/collection\/(\d{1,10})$/.exec(path);
  if (collection) return { name: 'collection', id: Number(collection[1]) };
  const title = /^\/(movie|tv)\/(\d{1,10})$/.exec(path);
  if (title) return { name: title[1] === 'tv' ? 'tv' : 'movie', id: Number(title[2]) };
  if (path === '/discover') {
    const filter = new URLSearchParams(queryString).get('kind');
    return { name: 'discover', filter: filter === 'movies' || filter === 'tv' ? filter : 'all' };
  }
  return { name: 'home' };
}

/**
 * Home's old addresses with a filter (`#/?kind=movies`, `#/?kind=tv`, from when Home was the Discover rows) are the Discover
 * page's now: the address it should be replaced with, or undefined. Only a `kind` query on Home's own path is moved.
 */
function legacyDiscover(hash: string): string | undefined {
  const [path = '', queryString] = hash.replace(/^#/, '').split('?', 2);
  if ((path !== '' && path !== '/') || queryString === undefined || !new URLSearchParams(queryString).has('kind')) return undefined;
  const filter = new URLSearchParams(queryString).get('kind');
  return discoverHref(filter === 'movies' || filter === 'tv' ? filter : 'all');
}

function markNav(route: Route): void {
  const current = route.name === 'hidden' ? 'requests' : route.name === 'search' || route.name === 'requests' || route.name === 'account' ? route.name : 'home';
  for (const link of doc.querySelectorAll<HTMLAnchorElement>('nav a[data-nav]')) {
    if (link.dataset['nav'] === current) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

async function render(): Promise<void> {
  navigationAbort?.abort();
  const abort = new AbortController();
  navigationAbort = abort;
  const mine = ++navigation;
  const current = () => mine === navigation;
  // An old About address is replaced in place by Account's, and an old Home filter by Discover's, so Back and a reload keep to the new one.
  const legacy = /^#\/about(\?.*)?$/.exec(location.hash);
  const moved = legacy ? `#/account${legacy[1] ?? ''}` : legacyDiscover(location.hash);
  if (moved) {
    try {
      history.replaceState(history.state, '', moved);
    } catch {
      // The About route is the same either way; an old Home filter then shows Home.
    }
  }
  syncCredentials();
  clearToast();
  const route = parse(location.hash);
  capturePosition();
  stampHistory();
  restoring = positions.get(depth);
  restoreCancelled = false;
  shownDepth = depth;
  shownRoute = route;
  setChrome(route.name === 'discover' ? 'discover' : undefined);
  backButton.hidden = route.name === 'home';
  markNav(route);
  const retry = () => void render();

  if (route.name === 'account') {
    setTitle('Account');
    const signedIn = Boolean(jellyfinToken(localStorage, origin));
    show(accountView(doc, signedIn ? { me, onSignOut: (button) => void signOut(button) } : undefined, !signedIn));
    announce('');
    focusHeading();
    // The name and household fill in when /me answers (it is asked once); the card is useful without them.
    if (signedIn && !me) {
      void loadMe(abort.signal).then(
        () => {
          const name = main.querySelector('.account-name');
          if (current() && name) name.textContent = accountText(me);
        },
        () => undefined,
      );
    }
    return;
  }
  if (!jellyfinToken(localStorage, origin)) return failure('unauthorized', retry);

  try {
    if (route.name === 'home') homeScreen();
    else if (route.name === 'discover') await discover(route.filter ?? 'all', abort.signal, current);
    else if (route.name === 'search') await search(route.query ?? '', abort.signal, current);
    else if (route.name === 'requests') await requestsScreen(abort.signal, current);
    else if (route.name === 'hidden') await hiddenScreen(abort.signal, current);
    else if (route.name === 'movie' || route.name === 'tv') await title(route, abort.signal, current);
    else if (route.name === 'collection') await collectionScreen(route, abort.signal, current);
    else if (route.name === 'network' || route.name === 'studio') await sourceScreen(route, abort.signal, current);
    else await season(route, abort.signal, current);
  } catch (error) {
    if (!current() || abort.signal.aborted) return;
    failure(kindOf(error), retry);
  }
}

/** Home: links to Discover, Search and My requests. It asks the API for nothing (the Discover rows are on their own page). */
function homeScreen(): void {
  setTitle();
  show(homeView(doc));
  announce('');
  focusHeading();
}

async function discover(filter: DiscoverFilter, signal: AbortSignal, current: () => boolean): Promise<void> {
  setTitle(DISCOVER_HEADING);
  const eagerRows = DISCOVER_LAYOUT[filter].filter((part): part is DiscoverRow => part.part === 'row' && part.eager);
  busy(el(doc, 'h1', { class: 'screen-title visually-hidden', text: DISCOVER_HEADING, attrs: { tabindex: '-1', [HEADER_TITLE]: '' } }), skeletonHero(doc), ...eagerRows.map((part) => skeletonRow(doc, part.variant)));
  await loadMe(signal);
  if (!current()) return;
  const heading = el(doc, 'h1', { class: 'screen-title visually-hidden', text: DISCOVER_HEADING, attrs: { tabindex: '-1', [HEADER_TITLE]: '' } });
  const heroSlot = el(doc, 'div', {}, [skeletonHero(doc)]);
  const panelId = 'discover-panel';
  const switcher = discoverSwitch(doc, filter, panelId);
  const panel = el(doc, 'div', { attrs: { id: panelId, role: 'group', 'aria-labelledby': `discover-filter-${filter}` } });
  show(heading, switcher, heroSlot, panel);
  revealChip(switcher.querySelector<HTMLElement>('[aria-checked="true"]'));

  /** The studios and networks the API lists (no TMDB call), asked for once however often the filter changes. */
  let found: Sources | undefined;
  /** Each drawing gets a new number and its own abort; a drawing switched away from stops touching the page. */
  let drawing = 0;
  let drawAbort: AbortController | undefined;
  signal.addEventListener('abort', () => drawAbort?.abort());

  /**
   * Draws the hero and the rows of one filter, once everything that is asked for at once has answered. `unauthorized` is
   * true when the API refused the member (the caller shows the sign-in); `start` lets the rows below the fold be asked
   * for as they near the screen, called once the page is in place and any position put back. Until the drawing is
   * replaced, that is.
   */
  const draw = async (shown: DiscoverFilter, restore: Position | undefined): Promise<{ unauthorized: boolean; start: () => void }> => {
    drawAbort?.abort();
    const controller = new AbortController();
    drawAbort = controller;
    const sig = controller.signal;
    const mine = ++drawing;
    const live = () => current() && mine === drawing && !sig.aborted;
    const layout = DISCOVER_LAYOUT[shown];
    heroSlot.hidden = false;
    heroSlot.replaceChildren(skeletonHero(doc));
    setChrome('discover');
    /** Without a hero (the first row failed or is empty) the header is its own bar again. */
    const noHero = () => {
      heroSlot.replaceChildren();
      heroSlot.hidden = true;
      setChrome();
    };
    let unauthorized = false;
    const lazy = lazyLoader(sig);
    /** Lazy rows fetched again at once because the member is coming back to where they were; awaited before the scroll is put back. */
    const again: Array<Promise<void>> = [];
    const watch = (slot: HTMLElement, load: () => Promise<Page>, drawRow: (page: Page) => HTMLElement, rowHeading: string) => {
      const run = () => lazyRow(slot, load, drawRow, rowHeading, sig, live, restore);
      if (restore?.lazy?.includes(slot.dataset['key'] ?? '') && restoreLive(restore)) again.push(run());
      else lazy.watch(slot, () => void run());
    };
    const networksSlot = el(doc, 'div');
    const studiosSlot = el(doc, 'div', { class: 'discover-row' });
    const creditSlot = el(doc, 'div');
    const slots: HTMLElement[] = [];
    const eager: Array<Promise<void>> = [];
    layout.forEach((part, index) => {
      if (part.part === 'networks') return void slots.push(networksSlot);
      if (part.part === 'studios') return void slots.push(studiosSlot);
      if (part.part === 'credit') return void slots.push(creditSlot);
      const id = `row-${part.list}`;
      if (!part.eager) {
        const slot = lazySlot(id);
        slots.push(slot);
        watch(slot, () => api.discover(part.list, sig), (page) => titleRow(doc, id, part.heading, page, part.variant, part.accent, cardActionsFor('discover')), part.heading);
        return;
      }
      const slot = el(doc, 'div', { class: 'discover-row' }, [skeletonRow(doc, part.variant)]);
      slots.push(slot);
      const isHero = index === 0;
      eager.push((async () => {
        try {
          const page = await api.discover(part.list, sig);
          if (!live()) return;
          slot.replaceChildren(titleRow(doc, id, part.heading, page, part.variant, part.accent, cardActionsFor('discover')));
          if (isHero) {
            // The hero is drawn from the first row's own answer: it asks for nothing more.
            const hero = heroCarousel(doc, page.results, shown);
            if (hero) {
              heroSlot.replaceChildren(hero);
              const track = hero.querySelector<HTMLElement>('.hero-track');
              if (track && restore?.hero && restoreLive(restore)) appScrollLeft(track, restore.hero);
            } else noHero();
          }
          const list = slot.querySelector<HTMLElement>('ul.row-list');
          const left = restore?.rows?.[`${id}-heading`];
          if (list && left && restoreLive(restore)) appScrollLeft(list, left);
        } catch (error) {
          if (!live()) return;
          const kind = kindOf(error);
          if (isHero) noHero();
          if (kind === 'unauthorized') unauthorized = true;
          else slot.replaceChildren(rowFailure(part.heading, kind, () => void render()));
        }
      })());
    });
    panel.replaceChildren(...slots);
    panel.setAttribute('aria-labelledby', `discover-filter-${shown}`);

    /** The studios' strip and the services' rows, once the API has said which there are (no TMDB call). */
    const sources = async (): Promise<void> => {
      let listing: Sources;
      try {
        listing = found ??= await api.sources(sig);
      } catch (error) {
        if (!live()) return;
        const kind = kindOf(error);
        if (kind === 'unauthorized') unauthorized = true;
        else (layout.some((part) => part.part === 'studios') ? studiosSlot : networksSlot).replaceChildren(rowFailure('Studios and networks', kind, () => void render()));
        return;
      }
      if (!live()) return;
      if (listing.studios.length) {
        const strip = studioStrip(doc, 'row-studios', listing.studios);
        studiosSlot.replaceChildren(strip);
        const list = strip.querySelector<HTMLElement>('ul.logo-list');
        const left = restore?.rows?.['row-studios-heading'];
        if (list && left && restoreLive(restore)) appScrollLeft(list, left);
      }
      // Each service's row: its series and films mixed (two TMDB calls), only its films or only its series (one), once it comes near the screen.
      const listed = listing.networks.filter((network) => shown !== 'movies' || network.hasFilms);
      for (const network of listed) {
        const slot = lazySlot(`row-network-${network.id}`);
        const list: SourceList = network.hasFilms ? NETWORK_LIST[shown] : 'series';
        const accent = NETWORK_ACCENTS[network.id];
        networksSlot.append(slot);
        watch(slot, () => api.source('network', network.id, 1, sig, list === 'all' || list === 'films' ? list : undefined),
          (page) => sourceRow(doc, slot.dataset['key'] as string, 'network', network, page, list, accent, cardActionsFor('discover')), SOURCE_TEXT.heading('network', network.name, list));
      }
      if (listed.some((network) => network.hasFilms) && shown !== 'tv') creditSlot.append(el(doc, 'div', { class: 'discover-row' }, [justWatchNote(doc)]));
      await Promise.all(again);
    };
    await Promise.all([sources(), ...eager, ...again]);
    return { unauthorized, start: () => (live() ? lazy.start() : undefined) };
  };

  const drawn = await draw(filter, restoring);
  if (!current()) return;
  if (drawn.unauthorized) throw new ApiError('unauthorized');
  announce('');
  focusHeading();
  drawn.start();

  // The control: choosing replaces the address (not pushes it), so Back still leaves Discover, and coming back is to this filter.
  let chosen = filter;
  const choose = (next: DiscoverFilter, focus: boolean): void => {
    const button = switcher.querySelector<HTMLElement>(`[data-filter="${next}"]`);
    if (focus) button?.focus();
    if (next === chosen) return revealChip(button);
    // (revealChip runs again below once the selection has changed the chips' widths.)
    chosen = next;
    history.replaceState(history.state, '', discoverHref(next));
    shownRoute = parse(location.hash);
    // What was being put back belonged to the other filter.
    restoreCancelled = true;
    for (const radio of switcher.querySelectorAll<HTMLElement>('[role="radio"]')) {
      const checked = radio.dataset['filter'] === next;
      radio.setAttribute('aria-checked', String(checked));
      radio.setAttribute('tabindex', checked ? '0' : '-1');
    }
    revealChip(button);
    // The sticky control stays where it is; a member far down the page starts the new filter at its first row.
    const edge = heroSlot.offsetHeight || 0;
    if ((window.scrollY || 0) > edge) appScrollTo(edge);
    announce('Loading…');
    void draw(next, undefined).then((result) => {
      if (!current() || chosen !== next) return;
      if (result.unauthorized) return failure('unauthorized', () => void render());
      announce(DISCOVER_TEXT.shown[next]);
      result.start();
    });
  };
  for (const radio of switcher.querySelectorAll<HTMLElement>('[role="radio"]')) {
    radio.addEventListener('click', () => choose(radio.dataset['filter'] as DiscoverFilter, false));
  }
  switcher.addEventListener('keydown', (event) => {
    const at = DISCOVER_FILTERS.indexOf(chosen);
    const key = (event as KeyboardEvent).key;
    const last = DISCOVER_FILTERS.length - 1;
    const next = key === 'ArrowRight' || key === 'ArrowDown' ? DISCOVER_FILTERS[at === last ? 0 : at + 1]
      : key === 'ArrowLeft' || key === 'ArrowUp' ? DISCOVER_FILTERS[at === 0 ? last : at - 1]
        : key === 'Home' ? DISCOVER_FILTERS[0] : key === 'End' ? DISCOVER_FILTERS[last] : undefined;
    if (!next) return;
    event.preventDefault();
    choose(next, true);
  });
}

/** A Discover row that is fetched only when it comes near the screen: a row-shaped skeleton until then, so nothing shifts. */
function lazySlot(key: string): HTMLElement {
  return el(doc, 'div', { class: 'discover-row', attrs: { 'data-lazy': 'waiting', 'data-key': key } }, [skeletonRow(doc)]);
}

/** Fetches and draws one lazy row into its slot; a failure shows the row's own error with a retry for that row alone. */
async function lazyRow(
  slot: HTMLElement,
  load: () => Promise<Page>,
  draw: (page: Page) => HTMLElement,
  heading: string,
  signal: AbortSignal,
  current: () => boolean,
  restore: Position | undefined,
): Promise<void> {
  slot.setAttribute('data-lazy', 'loading');
  try {
    const page = await load();
    if (!current()) return;
    slot.replaceChildren(draw(page));
    slot.setAttribute('data-lazy', 'loaded');
    const list = slot.querySelector<HTMLElement>('ul.row-list');
    const left = restore?.rows?.[`${slot.dataset['key']}-heading`];
    if (list && left && restoreLive(restore)) appScrollLeft(list, left);
  } catch (error) {
    if (!current() || signal.aborted) return;
    const kind = kindOf(error);
    if (kind === 'unauthorized') return failure(kind, () => void render());
    slot.setAttribute('data-lazy', 'failed');
    slot.replaceChildren(rowFailure(heading, kind, () => void lazyRow(slot, load, draw, heading, signal, current, restore)));
  }
}

/**
 * Runs each watched slot's `load` once, when the slot comes within {@link LAZY_MARGIN_PX} of the screen, so Discover never
 * asks for all of its rows at once. With IntersectionObserver the browser says when; without it, the slots are checked
 * on scroll (at most once a frame) and once when Discover is drawn. Nothing is watched before `start()` (Discover is drawn and
 * any position put back first), and nothing after the navigation is over.
 */
function lazyLoader(signal: AbortSignal): { watch(slot: HTMLElement, load: () => void): void; start(): void } {
  const pending = new Map<Element, () => void>();
  let started = false;
  const fire = (slot: Element) => {
    const load = pending.get(slot);
    pending.delete(slot);
    if (load && !signal.aborted) load();
  };
  if (typeof IntersectionObserver === 'function') {
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        fire(entry.target);
      }
    }, { rootMargin: `${LAZY_MARGIN_PX}px 0px` });
    signal.addEventListener('abort', () => observer.disconnect());
    return {
      watch(slot, load) {
        pending.set(slot, load);
        if (started) observer.observe(slot);
      },
      start() {
        started = true;
        for (const slot of pending.keys()) observer.observe(slot);
      },
    };
  }
  let frame = false;
  const near = (slot: Element) => {
    const height = window.innerHeight || doc.documentElement.clientHeight || 0;
    return slot.getBoundingClientRect().top < height + LAZY_MARGIN_PX;
  };
  const check = () => {
    frame = false;
    if (signal.aborted || !started) return;
    for (const slot of [...pending.keys()]) if (near(slot)) fire(slot);
  };
  const onScroll = () => {
    if (frame) return;
    frame = true;
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(check);
    else check();
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  signal.addEventListener('abort', () => window.removeEventListener?.('scroll', onScroll));
  return {
    watch(slot, load) {
      pending.set(slot, load);
      if (started && near(slot)) fire(slot);
    },
    start() {
      started = true;
      check();
    },
  };
}

function rowFailure(heading: string, kind: ApiErrorKind, retry: () => void): HTMLElement {
  const section = el(doc, 'section', { class: 'row' }, [el(doc, 'h2', { class: 'row-heading', text: heading })]);
  const box = errorState(doc, kind, retry);
  box.querySelector('h1')?.replaceWith(el(doc, 'h3', { class: 'notice-title', text: box.querySelector('h1')?.textContent ?? '' }));
  section.append(box);
  return section;
}

async function search(initial: string, signal: AbortSignal, current: () => boolean): Promise<void> {
  setTitle('Search');
  // All of the search's state and handlers exist before the form is on the page, so nothing the member does while
  // /me is still loading can reach a half-built screen: they search at once, and /me only fills in the header.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sequence = 0;
  let pending: AbortController | undefined;
  /** Coming back: this many pages are fetched again, then the screen is put back where it was. */
  const back = restoring;
  let wanted = back?.loaded ?? 1;
  let scrollBack = back;
  /** The cards on the page, so the hiding controls can be added to them once /me says the server has hiding (results never wait for /me). */
  const drawn: Array<{ card: Card; item: HTMLElement }> = [];
  /** True while the screen is still being put back and the member has not taken over. */
  const resuming = () => scrollBack !== undefined && restoreLive(scrollBack);
  searchPages = 1;
  signal.addEventListener('abort', () => {
    clearTimeout(timer);
    pending?.abort();
  });
  const input = el(doc, 'input', {
    attrs: { id: 'q', type: 'search', name: 'q', autocomplete: 'off', enterkeyhint: 'search', maxlength: String(MAX_QUERY_LENGTH), placeholder: 'Movies and series', value: initial },
  });
  const form = searchForm(doc, input);
  const results = el(doc, 'div', { class: 'search-results' });

  function run(raw: string, restoringRun = false): void {
    clearTimeout(timer);
    pending?.abort();
    const query = raw.trim().slice(0, MAX_QUERY_LENGTH);
    history.replaceState(history.state, '', query ? `#/search?q=${encodeURIComponent(query)}` : '#/search');
    const mine = ++sequence;
    searchPages = 1;
    // A different search is not the one that was left: it keeps nothing of that screen's pages or scroll.
    if (!restoringRun) {
      scrollBack = undefined;
      wanted = 1;
    }
    if (!query) {
      results.replaceChildren();
      announce('');
      return;
    }
    const controller = new AbortController();
    pending = controller;
    results.replaceChildren(skeletonGrid(doc));
    announce('Searching…');
    void fetchPage(query, 1, controller, mine, false);
  }

  function settled(): void {
    // Once, after the pages that were showing are back; later pages are the member's own.
    if (resuming() && scrollBack) appScrollTo(scrollBack.y);
    scrollBack = undefined;
    wanted = 1;
  }

  async function fetchPage(query: string, page: number, controller: AbortController, mine: number, append: boolean): Promise<void> {
    const wasResuming = resuming();
    try {
      const answer = await api.search(query, page, controller.signal);
      if (mine !== sequence || !current()) return;
      const fresh = cardList(doc, answer.results, 'grid', 'poster', cardActionsFor('search'));
      const firstNew = fresh.querySelector<HTMLElement>('a.card-link');
      if (!append) drawn.length = 0;
      answer.results.forEach((card, index) => drawn.push({ card, item: fresh.children[index] as HTMLElement }));
      results.querySelector('.load-more')?.remove();
      if (append) {
        results.querySelector('ul.grid')?.append(...Array.from(fresh.children));
      } else {
        const empty = searchStatusText(answer.results.length, query);
        results.replaceChildren(empty ? el(doc, 'p', { class: 'muted', text: empty }) : fresh);
      }
      searchPages = page;
      announce(append ? 'More results loaded.' : answer.results.length ? 'Results loaded.' : '');
      if (answer.nextPage && page < wanted && resuming()) {
        await fetchPage(query, answer.nextPage, controller, mine, true);
        return;
      }
      if (scrollBack && !answer.nextPage) settled();
      if (answer.nextPage) {
        const more = el(doc, 'button', { class: 'button button-secondary load-more', text: 'Load more', attrs: { type: 'button' } });
        more.addEventListener('click', () => {
          more.disabled = true;
          more.textContent = 'Loading…';
          void fetchPage(query, answer.nextPage as number, controller, mine, true);
        });
        results.append(more);
        if (scrollBack) settled();
      }
      if (append && !wasResuming) firstNew?.focus();
    } catch (error) {
      if (mine !== sequence || !current() || controller.signal.aborted) return;
      const kind = kindOf(error);
      if (kind === 'unauthorized') return failure(kind, () => void render());
      announce('');
      results.querySelector('.load-more')?.remove();
      results.append(errorState(doc, kind, () => run(query)));
    }
  }

  // Search is done by the page as you type; the form has nowhere to go.
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    run(input.value);
  });
  input.addEventListener('input', () => {
    restoreCancelled = true;
    clearTimeout(timer);
    timer = setTimeout(() => run(input.value), SEARCH_DEBOUNCE_MS);
  });

  show(el(doc, 'h1', { class: 'screen-title visually-hidden', text: 'Search', attrs: { tabindex: '-1', [HEADER_TITLE]: '' } }), form, results);
  announce('');
  focusHeading();
  if (initial.trim()) run(initial, true);
  await loadMe(signal);
  // Results that were drawn before /me answered get their controls now.
  const actions = current() ? cardActionsFor('search') : undefined;
  if (actions) for (const { card, item } of drawn) addCardControls(doc, item, card, actions);
}

/**
 * "Get this" for one screen. It asks the API, and says only whether the call was accepted: the answer to a call the API
 * accepted is the same whatever followed. On `accepted` the screen's own data is read again and the screen redrawn
 * with the one fixed confirmation. A 401 replaces the screen with the sign-in state.
 */
function getThisFor(
  mediaType: MediaType,
  id: number,
  signal: AbortSignal,
  current: () => boolean,
  redraw: (asked: ReadonlySet<number>) => Promise<void>,
): GetThisHandler {
  const asked = new Set<number>();
  return async (seasons, onAccepted) => {
    let kind: ApiErrorKind | RateLimitedOutcome | 'accepted' = 'accepted';
    try {
      await api.getThis(mediaType, id, seasons, signal);
    } catch (error) {
      if (signal.aborted) return 'unavailable';
      kind = refusalOf(error);
    }
    if (kind === 'unauthorized' && current()) failure(kind, () => void render());
    if (kind !== 'accepted') return kind;
    for (const season of seasons.length ? seasons : [0]) asked.add(season);
    onAccepted();
    // The screen is read again; if that fails the confirmation stays, with the one fixed refresh error and a retry.
    try {
      await redraw(asked);
    } catch (error) {
      if (signal.aborted || !current()) return 'accepted';
      if (kindOf(error) === 'unauthorized') {
        failure('unauthorized', () => void render());
        return 'unauthorized';
      }
      return 'refresh_failed';
    }
    return 'accepted';
  };
}

/** The seasons (0 for a movie) of a title the household asked for that did not work out. Best effort: never an error. */
async function failedSeasons(mediaType: MediaType, id: number, signal: AbortSignal): Promise<Set<number>> {
  try {
    const list = await api.requests(signal);
    const entry = list.results.find((candidate) => candidate.mediaType === mediaType && candidate.tmdbId === id);
    if (!entry) return new Set();
    return new Set(mediaType === 'movie'
      ? entry.status === 'failed' ? [0] : []
      : entry.seasons.filter((season) => season.status === 'failed').map((season) => season.seasonNumber));
  } catch (error) {
    if (kindOf(error) === 'unauthorized') throw error;
    return new Set();
  }
}

async function title(route: Route, signal: AbortSignal, current: () => boolean): Promise<void> {
  busy(skeletonDetail(doc));
  setTitle();
  await loadMe(signal);
  const id = route.id as number;
  const mediaType: MediaType = route.name === 'tv' ? 'tv' : 'movie';
  // My requests rejects only for a 401, which wins over a detail failure in either settle order.
  const load = async () => {
    const [found, listed] = await Promise.allSettled([mediaType === 'tv' ? api.tv(id, signal) : api.movie(id, signal), mediaType === 'movie' ? failedMovies(signal) : failedSeasons(mediaType, id, signal)]);
    if (listed.status === 'rejected') throw listed.reason;
    if (found.status === 'rejected') throw found.reason;
    return [found.value, listed.value] as const;
  };
  let [answer, failed] = await load();
  if (!current()) return;
  const draw = (asked: ReadonlySet<number>, confirmed: boolean) => {
    const hiding = supportsHiding() ? { hidden: answer.hidden === true, run: (hidden: boolean) => changeHidden(mediaType, id, hidden) } : undefined;
    show(titleDetail(doc, answer, origin, {
      onGet, asked, failed: mediaType === 'movie' ? new Set(failed.has(id) ? [0] : []) : failed, confirmed, onReload: () => void render(), collections: supportsCollections(), ...(hiding ? { hiding } : {}),
    }));
    if (confirmed) main.querySelector<HTMLElement>('.get-message')?.focus({ preventScroll: true });
    void preview();
  };
  let previewLoad = 0;
  const preview = async () => {
    const link = main.querySelector<HTMLElement>('.collection-link');
    if (!link || mediaType !== 'movie' || !('collection' in answer) || !answer.collection || !supportsCollections()) return;
    const load = ++previewLoad;
    const placeholder = skeletonRow(doc);
    link.after(placeholder);
    try {
      const found = await api.collection(answer.collection.id, signal);
      if (!current() || load !== previewLoad) return;
      const section = collectionPreview(doc, found, id, failed);
      const hadFocus = doc.activeElement !== null && link.contains(doc.activeElement);
      link.replaceWith(section);
      if (hadFocus) section.querySelector<HTMLElement>('a')?.focus();
    } catch (error) {
      if (current() && load === previewLoad && kindOf(error) === 'unauthorized') failure('unauthorized', () => void render());
    } finally {
      placeholder.remove();
    }
  };
  const onGet = getThisFor(mediaType, id, signal, current, async (asked) => {
    [answer, failed] = await load();
    if (current()) draw(asked, true);
  });
  setTitle(answer.title);
  draw(new Set(), false);
  announce('');
  focusHeading();
}

/**
 * A collection's page (a film series, from a film's "Part of" link; needs `apiVersion` 6, else Not found without a
 * call). Its button asks for the ticked films one "Get this" each, in the page's order, and stops at the first refusal:
 * the page is then read again and says which films were asked for and which were not (with the wait, for a 429).
 */
async function collectionScreen(route: Route, signal: AbortSignal, current: () => boolean): Promise<void> {
  busy(skeletonDetail(doc));
  setTitle();
  await loadMe(signal);
  if (!supportsCollections()) throw new ApiError('not_found');
  const id = route.id as number;
  // The household's failed requests come from My requests, as on a film's page: a failed film is not offered again.
  // Both reads settle before either failure is thrown: the requests read fails only for a refused sign-in (401), which
  // wins over the collection's own failure whichever answers first.
  const load = async (): Promise<[Collection, Set<number>]> => {
    const [found, listed] = await Promise.allSettled([api.collection(id, signal), failedMovies(signal)]);
    if (listed.status === 'rejected') throw listed.reason;
    if (found.status === 'rejected') throw found.reason;
    return [found.value, listed.value];
  };
  let [answer, failed] = await load();
  if (!current()) return;
  // Films accepted on this screen stay requested here whatever a read says (or fails to say) until the screen is left.
  const accepted = new Set<number>();
  const shown = () => ({
    ...answer,
    films: answer.films.map((film) => (film.state === 'get_this' && accepted.has(film.tmdbId) ? { ...film, state: 'requested' as const } : film)),
  });
  const draw = (outcome?: CollectionOutcome) => {
    show(collectionView(doc, shown(), origin, { onGet, failed, ...(outcome ? { outcome } : {}) }));
    if (outcome) main.querySelector<HTMLElement>('.collection-outcome')?.focus({ preventScroll: true });
  };
  const onGet: CollectionHandler = async (films, progress) => {
    const asked: CollectionFilm[] = [];
    let refusal: CollectionOutcome['failure'];
    for (const [index, film] of films.entries()) {
      progress(index + 1, films.length);
      try {
        await api.getThis('movie', film.tmdbId, [], signal);
        asked.push(film);
        accepted.add(film.tmdbId);
      } catch (error) {
        refusal = signal.aborted ? 'unavailable' : refusalOf(error);
        break;
      }
    }
    if (refusal === 'unauthorized') {
      if (current()) failure('unauthorized', () => void render());
      return 'unauthorized';
    }
    const outcome: CollectionOutcome = { asked, notAsked: films.slice(asked.length), ...(refusal ? { failure: refusal } : {}) };
    if (signal.aborted || !current()) return outcome;
    // The page is read again; if that fails, the films accepted are still shown as requested, and the summary says it all.
    try {
      [answer, failed] = await load();
    } catch (error) {
      if (kindOf(error) === 'unauthorized' && current()) {
        failure('unauthorized', () => void render());
        return 'unauthorized';
      }
    }
    if (current()) draw(outcome);
    return outcome;
  };
  setTitle(answer.name);
  draw();
  announce('');
  focusHeading();
}

/** The movies the household asked for that failed, by TMDB ID, from My requests. Best effort: never an error but a 401. */
async function failedMovies(signal: AbortSignal): Promise<Set<number>> {
  try {
    const list = await api.requests(signal);
    return new Set(list.results.filter((entry) => entry.mediaType === 'movie' && entry.status === 'failed').map((entry) => entry.tmdbId));
  } catch (error) {
    if (kindOf(error) === 'unauthorized') throw error;
    return new Set();
  }
}

async function season(route: Route, signal: AbortSignal, current: () => boolean): Promise<void> {
  busy(skeletonDetail(doc));
  setTitle();
  await loadMe(signal);
  const id = route.id as number;
  const number = route.season as number;
  // Wait for My requests too: its 401 must win even when the season detail fails first.
  const load = async () => {
    const [found, series, listed] = await Promise.allSettled([
      api.season(id, number, signal),
      api.tv(id, signal).then((value) => value, () => undefined),
      failedSeasons('tv', id, signal),
    ]);
    if (listed.status === 'rejected') throw listed.reason;
    if (found.status === 'rejected') throw found.reason;
    return [found.value, series.status === 'fulfilled' ? series.value : undefined, listed.value] as const;
  };
  let [answer, series, failed] = await load();
  if (!current()) return;
  const draw = (asked: ReadonlySet<number>, confirmed: boolean) => {
    show(seasonView(doc, answer, series?.title, { onGet, asked, failed, confirmed, backdropUrl: series?.backdropUrl, onReload: () => void render() }));
    if (confirmed) main.querySelector<HTMLElement>('.get-message')?.focus({ preventScroll: true });
  };
  const onGet = getThisFor('tv', id, signal, current, async (asked) => {
    [answer, series, failed] = await load();
    if (current()) draw(asked, true);
  });
  setTitle(`${series ? `${series.title}: ` : ''}${answer.name}`);
  draw(new Set(), false);
  announce('');
  focusHeading();
}

/**
 * A network's or a studio's page: a grid with **Load more** (the API's `nextPage`). A network whose films the API lists
 * has an All | Series | Films control (All, its series and films mixed, as on Discover); the list shown is in the address
 * (`?kind=`), replaced in place on switching, so Back and coming back are per list. Only the networks and studios the
 * API lists have a page; any other is "Not found" without asking for titles. Coming back, the pages that were showing
 * are fetched again and the scroll put back.
 */
async function sourceScreen(route: Route, signal: AbortSignal, current: () => boolean): Promise<void> {
  const kind = route.name as SourceKind;
  const id = route.id as number;
  setTitle();
  busy(el(doc, 'div', { class: 'skeleton skeleton-heading', attrs: { 'aria-hidden': 'true' } }), skeletonGrid(doc));
  await loadMe(signal);
  const sources = await api.sources(signal);
  const source: Source | undefined = (kind === 'network' ? sources.networks : sources.studios).find((candidate) => candidate.id === id);
  if (!source) throw new ApiError('not_found');
  const lists: readonly SourceList[] = kind === 'studio' ? ['all'] : (source as Network).hasFilms ? SOURCE_LISTS : ['series'];
  let list: SourceList = kind === 'studio' ? 'all' : route.list ?? 'all';
  // A network the API lists no films for has its series only, and no All or Films to link to.
  if (!lists.includes(list)) {
    if (list === 'films') throw new ApiError('not_found');
    list = 'series';
  }
  const fetchList = (shown: SourceList, page: number, listSignal: AbortSignal) => {
    if (kind === 'studio' || shown === 'series') return api.source(kind, id, page, listSignal);
    return api.source(kind, id, page, listSignal, shown);
  };
  const panelId = 'source-panel';
  const panel = el(doc, 'div', { class: 'source-panel', attrs: { id: panelId } });
  const tabs = lists.length > 1 ? sourceTabs(doc, 'source-tab', panelId, list) : undefined;
  if (tabs) {
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', `source-tab-${list}`);
  }
  const head = sourceHeading(doc, kind, source, list);
  /** Each list drawn gets a new one; a list switched away from stops touching the panel. */
  let shownList = 0;
  let listAbort: AbortController | undefined;
  signal.addEventListener('abort', () => listAbort?.abort());

  /** Draws one list into the panel, with the pages `back` had loaded fetched again first. Throws if its first page fails. */
  const load = async (shown: SourceList, back: Position | undefined): Promise<void> => {
    listAbort?.abort();
    const controller = new AbortController();
    listAbort = controller;
    const mine = ++shownList;
    const live = () => current() && mine === shownList && !controller.signal.aborted;
    sourcePages = 1;
    const wanted = back?.loaded ?? 1;
    let answer = await fetchList(shown, 1, controller.signal);
    if (!live()) return;
    const grid = cardList(doc, answer.results, 'grid', 'poster', cardActionsFor('discover'));
    const results = el(doc, 'div', { class: 'search-results' }, [
      answer.results.length ? grid : el(doc, 'p', { class: 'muted', text: 'Nothing to show here right now.' }),
    ]);
    const more = el(doc, 'button', { class: 'button button-secondary load-more', text: 'Load more', attrs: { type: 'button' } });
    // A service's films are TMDB's where-to-watch data, which is JustWatch's.
    panel.replaceChildren(results, ...(kind === 'network' && shown !== 'series' ? [justWatchNote(doc)] : []));
    const append = (page: Page) => {
      const fresh = cardList(doc, page.results, 'grid', 'poster', cardActionsFor('discover'));
      const firstNew = fresh.querySelector<HTMLElement>('a.card-link');
      grid.append(...Array.from(fresh.children));
      return firstNew;
    };
    // Coming back: the pages that were showing, one after another, before the scroll is put back.
    while (answer.nextPage && sourcePages < wanted && restoreLive(back)) {
      answer = await fetchList(shown, answer.nextPage, controller.signal);
      if (!live()) return;
      append(answer);
      sourcePages = answer.page;
    }
    const offerMore = () => {
      more.remove();
      if (!answer.nextPage) return;
      more.disabled = false;
      more.textContent = 'Load more';
      results.append(more);
    };
    more.addEventListener('click', () => {
      if (!answer.nextPage) return;
      more.disabled = true;
      more.textContent = 'Loading…';
      void fetchList(shown, answer.nextPage, controller.signal).then((page) => {
        if (!live()) return;
        answer = page;
        const firstNew = append(page);
        sourcePages = page.page;
        announce('More results loaded.');
        offerMore();
        firstNew?.focus();
      }, (error: unknown) => {
        if (!live()) return;
        const failed = kindOf(error);
        if (failed === 'unauthorized') return failure(failed, () => void render());
        announce('');
        more.remove();
        results.append(errorState(doc, failed, () => void render()));
      });
    });
    offerMore();
  };

  /** Shows another list: the address is replaced (not pushed), so Back still leaves the page, and coming back is to this list. */
  const select = (next: SourceList, focus: boolean): void => {
    if (!tabs) return;
    const tab = tabs.querySelector<HTMLElement>(`[data-list="${next}"]`);
    if (focus) tab?.focus();
    if (next !== list) showList(next);
  };
  const showList = (next: SourceList): void => {
    if (!tabs) return;
    list = next;
    history.replaceState(history.state, '', sourceHref(kind, source, next));
    shownRoute = parse(location.hash);
    // What was being put back belonged to the other list.
    restoreCancelled = true;
    for (const button of tabs.querySelectorAll<HTMLElement>('[role="tab"]')) {
      const selected = button.dataset['list'] === next;
      button.setAttribute('aria-selected', String(selected));
      button.setAttribute('tabindex', selected ? '0' : '-1');
    }
    panel.setAttribute('aria-labelledby', `source-tab-${next}`);
    const title = SOURCE_TEXT.heading(kind, source.name, next);
    setTitle(title);
    const h1 = head.querySelector('h1');
    if (h1) h1.textContent = title;
    panel.replaceChildren(skeletonGrid(doc));
    announce('Loading…');
    const mine = shownList + 1;
    load(next, undefined).then(() => {
      if (current() && mine === shownList) announce(`${SOURCE_TEXT.lists[next]} shown.`);
    }, (error: unknown) => {
      if (!current() || mine !== shownList || signal.aborted) return;
      const failed = kindOf(error);
      if (failed === 'unauthorized') return failure(failed, () => void render());
      announce('');
      panel.replaceChildren(errorState(doc, failed, () => showList(next)));
    });
  };
  if (tabs) {
    for (const button of tabs.querySelectorAll<HTMLElement>('[role="tab"]')) {
      button.addEventListener('click', () => select(button.dataset['list'] as SourceList, false));
    }
    tabs.addEventListener('keydown', (event) => {
      const at = lists.indexOf(list);
      const key = (event as KeyboardEvent).key;
      const next = key === 'ArrowRight' ? lists[(at + 1) % lists.length]
        : key === 'ArrowLeft' ? lists[(at + lists.length - 1) % lists.length]
          : key === 'Home' ? lists[0] : key === 'End' ? lists[lists.length - 1] : undefined;
      if (!next) return;
      event.preventDefault();
      select(next, true);
    });
  }

  await load(list, restoring);
  if (!current()) return;
  setTitle(SOURCE_TEXT.heading(kind, source.name, list));
  show(head, ...(tabs ? [tabs] : []), panel);
  announce('');
  focusHeading();
}

/** Counts the readings of the list; only the latest one is drawn. */
let listReads = 0;
/** Entries whose cancel was accepted, with the reading count at that moment: a list read issued before it may still list them. */
const cancelledAt = new Map<string, number>();

/**
 * The household's requests, read on every visit, with their titles read from TMDB (through the API) ten at a time. A
 * title already read in this sign-in (the last ten minutes) is reused, so coming back reads only the list.
 */
async function requestsScreen(signal: AbortSignal, current: () => boolean, again?: { notice: string; keep: number }): Promise<void> {
  setTitle(REQUESTS_TEXT.title);
  // After a cancel the screen stays as it is while the list is read again, and the one fixed confirmation is shown.
  if (!again) busy(el(doc, 'h1', { class: 'screen-title visually-hidden', text: REQUESTS_TEXT.title, attrs: { tabindex: '-1', [HEADER_TITLE]: '' } }), skeletonRequests(doc));
  await loadMe(signal);
  // A server with hiding has the Hidden view beside this one; an older one has only this.
  const views = supportsHiding() ? [requestViews(doc, 'requests')] : [];
  const read = ++listReads;
  let listed: RequestEntry[];
  try {
    listed = (await api.requests(signal)).results;
  } catch (error) {
    // An older reading failing after a newer one was issued is dropped too; only the latest may show the error.
    if (read !== listReads) return;
    throw error;
  }
  // An older reading answering after a newer one was issued is dropped; the newer one draws.
  if (!current() || read !== listReads) return;
  // A cancelled entry stays off a reading issued before its cancel was accepted; one issued after it is the server's word.
  for (const [id, at] of [...cancelledAt]) if (at < read) cancelledAt.delete(id);
  const entries: RequestEntry[] = listed.filter((entry) => !cancelledAt.has(entry.id));
  const heading = el(doc, 'h1', { class: 'screen-title visually-hidden', text: REQUESTS_TEXT.title, attrs: { tabindex: '-1', [HEADER_TITLE]: '' } });
  const notice = again ? el(doc, 'p', { class: 'get-message', text: again.notice, attrs: { role: 'status', tabindex: '-1' } }) : undefined;
  const settle = () => {
    announce('');
    if (notice) notice.focus({ preventScroll: true });
    else focusHeading();
  };
  if (entries.length === 0) {
    show(heading, ...views, ...(notice ? [notice] : []), el(doc, 'p', { class: 'muted', text: REQUESTS_TEXT.empty }));
    settle();
    return;
  }
  // Cancel is offered by a server that sends `cancellable` (apiVersion 2); an entry the caller may not cancel has none.
  const onCancel: CancelHandler = async (entry, onAccepted) => {
    try {
      await api.cancelRequest(entry, signal);
    } catch (error) {
      if (signal.aborted) return 'unavailable';
      const kind = refusalOf(error);
      if (kind === 'unauthorized' && current()) failure(kind, () => void render());
      return kind;
    }
    cancelledAt.set(entry.id, listReads);
    onAccepted();
    if (!current()) return 'accepted';
    // The list is read again (the entry is gone, the title is Get this again) with the one fixed confirmation.
    try {
      await requestsScreen(signal, current, { notice: CANCEL_TEXT.confirmation, keep: shown });
    } catch (error) {
      if (signal.aborted || !current()) return 'accepted';
      if (kindOf(error) === 'unauthorized') {
        failure('unauthorized', () => void render());
        return 'unauthorized';
      }
      const note = el(doc, 'p', { class: 'get-message', text: CANCEL_TEXT.confirmation, attrs: { role: 'status', tabindex: '-1' } });
      const retry = el(doc, 'button', { class: 'button', text: 'Try again', attrs: { type: 'button' } });
      retry.addEventListener('click', () => void render());
      show(heading, note, el(doc, 'p', { class: 'muted get-refresh', text: ERROR_TEXT.unavailable.body }), retry);
      note.focus({ preventScroll: true });
      return 'refresh_failed';
    }
    return 'accepted';
  };
  const back = restoring;
  const list = el(doc, 'ul', { class: 'request-list' });
  // The filters only hide or show entries already on the page: choosing one reads nothing, so no call is made and the
  // titles named so far stay named. Load more names the next ten of the list, which the filter then applies to.
  const rows: Array<{ entry: RequestEntry; item: HTMLElement }> = [];
  const bar = requestFilterBar(doc, requestFilter);
  const none = el(doc, 'div', { class: 'request-none', attrs: { hidden: '' } });
  const noneText = el(doc, 'p', { class: 'muted' });
  const showAll = el(doc, 'button', { class: 'button button-secondary', text: REQUEST_FILTER_TEXT.showAll, attrs: { type: 'button' } });
  none.append(noneText, showAll);
  const hint = el(doc, 'p', { class: 'muted request-more-hint', text: REQUEST_FILTER_TEXT.more, attrs: { hidden: '' } });
  const more = el(doc, 'button', { class: 'button button-secondary load-more', text: 'Load more', attrs: { type: 'button' } });
  let shown = 0;

  async function showMore(size = REQUESTS_PER_PAGE): Promise<void> {
    const batch = entries.slice(shown, shown + size);
    shown += batch.length;
    requestsShown = shown;
    const items = batch.map((entry) => requestItem(doc, entry, onCancel));
    list.append(...items);
    batch.forEach((entry, index) => rows.push({ entry, item: items[index] as HTMLElement }));
    applyFilter();
    if (size > REQUESTS_PER_PAGE && restoreLive(back)) appScrollTo(back.y);
    more.hidden = shown >= entries.length;
    more.disabled = false;
    more.textContent = 'Load more';
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < batch.length && current()) {
        const index = next++;
        const entry = batch[index] as RequestEntry;
        try {
          // A title named in the last ten minutes of this sign-in is not read again; the status is always the list's.
          const found = await api.requestTitle(entry.mediaType, entry.tmdbId, signal);
          if (current()) setRequestTitle(items[index] as HTMLElement, found);
        } catch (error) {
          if (!current() || signal.aborted) return;
          if (kindOf(error) === 'unauthorized') return failure('unauthorized', () => void render());
          // The status stays; only the name could not be read.
          setRequestTitle(items[index] as HTMLElement, undefined);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(REQUEST_TITLE_CALLS, batch.length) }, worker));
  }

  function applyFilter(): void {
    let any = false;
    for (const { entry, item } of rows) {
      const visible = matchesRequestFilter(entry, requestFilter);
      item.hidden = !visible;
      any ||= visible;
    }
    none.hidden = any;
    // With entries showing, the filter may still be missing some that are not on the page yet (with none showing, the empty text says it).
    hint.hidden = !any || !requestFilterActive(requestFilter) || shown >= entries.length;
    noneText.textContent = requestFilterEmptyText(requestFilter, shown < entries.length);
    showAll.hidden = !requestFilterActive(requestFilter);
    for (const button of bar.querySelectorAll<HTMLElement>('button[data-filter]')) {
      const group = button.dataset['filterGroup'];
      button.setAttribute('aria-pressed', String(group === 'byYou' ? requestFilter.byYou : requestFilter[group as 'status' | 'kind'] === button.dataset['filter']));
    }
  }
  bar.addEventListener('click', (event) => {
    const button = (event.target as Element).closest<HTMLElement>('button[data-filter]');
    if (!button) return;
    const group = button.dataset['filterGroup'];
    const value = button.dataset['filter'];
    if (group === 'byYou') requestFilter = { ...requestFilter, byYou: !requestFilter.byYou };
    else if (group === 'status') requestFilter = { ...requestFilter, status: value as RequestFilter['status'] };
    else if (group === 'kind') requestFilter = { ...requestFilter, kind: value as RequestFilter['kind'] };
    applyFilter();
    announce(`${rows.filter(({ item }) => !item.hidden).length} shown.`);
  });
  showAll.addEventListener('click', () => {
    requestFilter = { ...NO_REQUEST_FILTER };
    applyFilter();
    announce('All shown.');
    bar.querySelector<HTMLElement>('button[data-filter]')?.focus();
  });
  more.addEventListener('click', () => {
    more.disabled = true;
    more.textContent = 'Loading…';
    const first = shown;
    void showMore().then(() => rows.slice(first).find(({ item }) => !item.hidden)?.item.querySelector('a')?.focus());
  });
  show(heading, ...views, ...(notice ? [notice] : []), bar, list, hint, none, more);
  settle();
  // Coming back, the entries that were showing are drawn at once (their titles follow) and the scroll put back.
  const size = Math.max(REQUESTS_PER_PAGE, again?.keep ?? back?.loaded ?? 0);
  requestsShown = 0;
  await showMore(size);
  if (size === REQUESTS_PER_PAGE && !again && restoreLive(back)) appScrollTo(back.y);
}

/**
 * My requests' Hidden view: the member's own hidden titles, newest first, each with Unhide. The list carries only IDs
 * (50 a page); the titles are named ten at a time (four calls at once), like My requests, and **Load more** names the next
 * ten, reading the list's next page only once the ones already read are all shown. Unhide drops the title from the view
 * at once; as it moves every later title up a place, the page read next is the one the first title not yet listed is
 * on, which may be one read before (see {@link HiddenPager}). A server without hiding has no such view: the address is
 * My requests.
 */
async function hiddenScreen(signal: AbortSignal, current: () => boolean): Promise<void> {
  setTitle(HIDE_TEXT.hiddenTitle);
  const heading = el(doc, 'h1', { class: 'screen-title visually-hidden', text: REQUESTS_TEXT.title, attrs: { tabindex: '-1', [HEADER_TITLE]: '' } });
  busy(heading, skeletonRequests(doc));
  await loadMe(signal);
  if (!current()) return;
  if (!supportsHiding()) {
    history.replaceState(history.state, '', '#/requests');
    shownRoute = parse(location.hash);
    return requestsScreen(signal, current);
  }
  const pager = new HiddenPager();
  const entries = pager.entries;
  /** Reads pages until one lists a title not yet listed, or the list ends (a page read again may add nothing). */
  const readMore = async (): Promise<void> => {
    while (pager.next() !== null) {
      const read = pager.begin();
      let page: HiddenList;
      try {
        page = await api.hiddenList(read.page, signal);
      } catch (error) {
        pager.dropped(read);
        throw error;
      }
      if (!current()) return;
      if (pager.answered(read, page.results, page.nextPage) > 0) return;
    }
  };
  await readMore();
  if (!current()) return;
  const views = requestViews(doc, 'hidden');
  const list = el(doc, 'ul', { class: 'request-list' });
  const empty = el(doc, 'p', { class: 'muted', text: HIDE_TEXT.empty, attrs: { hidden: '' } });
  const more = el(doc, 'button', { class: 'button button-secondary load-more', text: 'Load more', attrs: { type: 'button' } });
  const rows: Array<{ entry: HiddenEntry; item: HTMLElement }> = [];
  let shown = 0;
  const sync = (): void => {
    empty.hidden = !(rows.length === 0 && entries.length === 0 && pager.next() === null);
    more.hidden = shown >= entries.length && pager.next() === null;
    more.disabled = false;
    more.textContent = 'Load more';
  };

  async function onUnhide(entry: HiddenEntry, item: HTMLElement): Promise<void> {
    const button = item.querySelector<HTMLButtonElement>('button.hidden-unhide');
    const name = item.querySelector('.card-title')?.textContent ?? '';
    const unhide = pager.unhiding();
    const outcome = await changeHidden(entry.mediaType, entry.tmdbId, false);
    unhide.done(outcome === 'accepted');
    if (!current() || outcome === 'stale') return;
    if (outcome !== 'accepted') {
      if (outcome === 'unauthorized') return;
      if (button) {
        button.disabled = false;
        button.textContent = HIDE_TEXT.unhide;
      }
      item.querySelector('.get-error')?.remove();
      item.append(el(doc, 'p', { class: 'get-message get-error', text: hideFailureText(outcome), attrs: { role: 'alert' } }));
      return;
    }
    const at = rows.findIndex((row) => row.item === item);
    const neighbour = rows[at + 1]?.item ?? rows[at - 1]?.item;
    if (at >= 0) {
      rows.splice(at, 1);
      const spot = entries.indexOf(entry);
      if (spot >= 0) entries.splice(spot, 1);
      shown -= 1;
    }
    item.remove();
    announce(name && name !== HIDE_TEXT.loading ? HIDE_TEXT.unhidden(name) : 'Unhid.');
    sync();
    if (!empty.hidden) empty.setAttribute('tabindex', '-1');
    (neighbour?.querySelector<HTMLElement>('button.hidden-unhide') ?? (rows.length === 0 ? more.hidden ? empty : more : heading)).focus({ preventScroll: true });
  }

  async function showMore(): Promise<void> {
    if (shown >= entries.length && pager.next() !== null) {
      await readMore();
      if (!current()) return;
    }
    const batch = entries.slice(shown, shown + REQUESTS_PER_PAGE);
    shown += batch.length;
    const items = batch.map((entry) => hiddenItem(doc, entry, (picked, item) => void onUnhide(picked, item)));
    list.append(...items);
    batch.forEach((entry, index) => rows.push({ entry, item: items[index] as HTMLElement }));
    sync();
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < batch.length && current()) {
        const index = next++;
        const entry = batch[index] as HiddenEntry;
        try {
          const found = await api.requestTitle(entry.mediaType, entry.tmdbId, signal);
          if (current()) setRequestTitle(items[index] as HTMLElement, found);
        } catch (error) {
          if (!current() || signal.aborted) return;
          if (kindOf(error) === 'unauthorized') return failure('unauthorized', () => void render());
          // Unhide still works: only the name could not be read.
          setRequestTitle(items[index] as HTMLElement, undefined);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(REQUEST_TITLE_CALLS, batch.length) }, worker));
  }

  more.addEventListener('click', () => {
    more.disabled = true;
    more.textContent = 'Loading…';
    const from = rows.length;
    void showMore().then(() => rows[from]?.item.querySelector<HTMLElement>('a')?.focus(), (error: unknown) => {
      if (!current() || signal.aborted) return;
      const kind = kindOf(error);
      if (kind === 'unauthorized') return failure(kind, () => void render());
      announce('');
      more.remove();
      main.append(errorState(doc, kind, () => void render()));
    });
  });
  show(heading, views, list, empty, more);
  sync();
  announce('');
  focusHeading();
  await showMore();
}

// Signing in or out on the same address (in another tab, or in Jellyfin web) is picked up without a reload.
function resumeIfChanged(): void {
  // Any change of token (member to member, to none, from none) redraws the screen from scratch: what it shows was
  // read for the previous member (badges, the Account name) and is not theirs to see.
  if (syncCredentials()) {
    void render();
    return;
  }
  const signedIn = Boolean(jellyfinToken(localStorage, origin));
  const showingSignIn = Boolean(main.querySelector('[data-screen="signin"]'));
  const onAccount = parse(location.hash).name === 'account';
  // Account shows its member card only while signed in, so a sign-in or sign-out elsewhere redraws it.
  if (onAccount ? signedIn !== Boolean(main.querySelector('.account')) : signedIn === showingSignIn) void render();
}

async function signOut(button: HTMLButtonElement): Promise<void> {
  const token = jellyfinToken(localStorage, origin);
  button.disabled = true;
  announce('Signing out…');
  // The token is revoked at Jellyfin first, so it is dead everywhere, Jellyfin web included; then it leaves this browser.
  if (token) await signInApi.signOut(token);
  const cleared = clearSignIn(localStorage, origin);
  button.disabled = false;
  me = undefined;
  requestFilter = { ...NO_REQUEST_FILTER };
  api.forgetAsked();
  clearToast();
  if (!cleared) {
    announce("Couldn't remove your sign-in from this browser.");
    return;
  }
  announce('Signed out.');
  // Straight to the sign-in screen, in place of Account's entry, so Back never lands on a signed-in-looking Account.
  replacingEntry = true;
  location.replace('#/');
}

backButton.addEventListener('click', goBack);
// Anything the member does with the page or a row ends a restoration still owed; scroll events alone do not.
for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown']) window.addEventListener(type, () => { restoreCancelled = true; }, { capture: true, passive: true });
window.addEventListener('scroll', onScroll, { passive: true });
document.addEventListener('focusin', showFocusedCard);
window.addEventListener('hashchange', () => {
  if (isRouteHash(location.hash)) void render();
});
// The skip link is an in-page anchor (`#screen`, for when scripts are off); with the router on it must not become a
// route, so it only moves focus.
doc.querySelector('a.skip-link')?.addEventListener('click', (event) => {
  event.preventDefault();
  main.focus();
});
window.addEventListener('storage', (event) => {
  if (event.key === 'jellyfin_credentials') resumeIfChanged();
});
window.addEventListener('pageshow', resumeIfChanged);
doc.addEventListener('visibilitychange', () => {
  if (!doc.hidden) resumeIfChanged();
});

if ('serviceWorker' in navigator) {
  // Only static app files are ever cached (see sw.js); a failure to register changes nothing else.
  navigator.serviceWorker.register('/jellypass/app/sw.js', { scope: '/jellypass/app/', updateViaCache: 'none' }).catch(() => undefined);
}

void render();
