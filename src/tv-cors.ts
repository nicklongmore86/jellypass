import type { IncomingMessage, ServerResponse } from 'node:http';
import { NEVER_STORE } from './app-assets.js';

/**
 * Cross-origin access for the JellyPass build of Jellyfin's Samsung (Tizen) app (docs/tv-addon.md, "The Samsung app"):
 * on a household host the TV add-on is on for, the app API (`/jellypass/app/v1/...`) and the add-on's files
 * (`/jellypass/tv/...`) answer the app's origin, and only it.
 *
 * The app is a packaged web app, loaded from `file:///www/index.html` (measured with the inspector on both households'
 * sets). Chromium (M63 on Tizen 5.0, M69 on 5.5) sends a `file:` page's origin as `file://` when the runtime grants it
 * file access, as Tizen's does for a packaged app, and as `null` when it does not, so those two exact values are the
 * app's origin. No web page has either: a site's origin is always `https://<host>`. An opaque page (a sandboxed frame)
 * also sends `null`, and gains nothing a token it already holds doesn't give it: the API reads only the
 * `Authorization` header, sets and reads no cookie, and credentials are never allowed.
 */
export const TIZEN_APP_ORIGINS: ReadonlySet<string> = new Set(['file://', 'null']);

/**
 * The two families of paths that answer the app, with the methods and request headers each allows, and the response
 * headers beyond the CORS-safelisted ones the app may read: `Retry-After` on a `429` from "Get this" or cancel (its body
 * also says `retryAfterSeconds`, which the add-on falls back to when a runtime does not show it the header).
 */
const FAMILIES = {
  /** The app API: reads, "Get this" and hiding (a JSON `POST`), and unhiding (`DELETE`), with the token in `Authorization`. */
  api: { prefix: '/jellypass/app/v1/', methods: ['GET', 'POST', 'DELETE'], headers: ['authorization', 'content-type'], exposed: ['retry-after'] },
  /** The add-on's files and its manifest: plain reads. */
  tv: { prefix: '/jellypass/tv/', methods: ['GET', 'HEAD'], headers: [] as string[], exposed: [] as string[] },
} as const;
type Family = keyof typeof FAMILIES;

/** How long a browser may keep a preflight's answer, in seconds (Chromium caps it at 600). */
const PREFLIGHT_MAX_AGE = '600';

/**
 * Which family `pathname` (the request's path as sent, before its query) is in, or undefined. The caller has already
 * decided the request is the app's (`api`) or the add-on's (`tv`) on the route Jellyfin would take, and only asks this
 * for a household host the add-on is on for.
 */
export function corsFamily(pathname: string): Family | undefined {
  if (pathname.startsWith(FAMILIES.api.prefix)) return 'api';
  if (pathname.startsWith(FAMILIES.tv.prefix)) return 'tv';
  return undefined;
}

/**
 * Applies the rules to one request in `family`: a preflight from the app's origin for a method and headers the family
 * allows is answered `204` here (returns true, before any token is looked at); any other request from that origin gets
 * `Access-Control-Allow-Origin` with it (and `Access-Control-Expose-Headers` for the family's exposed headers) on whatever
 * answer follows (returns false). Anything else, from another origin or
 * with no `Origin`, or a preflight asking for more, is answered as it was (returns false), with only `Vary: Origin`.
 *
 * Every answer in a family says `Vary: Origin`, whatever `Origin` (or none) its request sent, the add-on's
 * fingerprinted files (kept for good by browsers and the CDN) included: whether an answer allows the app depends on it,
 * so a cache that honours `Vary` never gives a copy made for one origin to another. Nothing else depends on `Origin`:
 * the body never does, and the allowed origin is one of two fixed values, never one copied from a request. So even a
 * cache that ignores `Vary` can only give a copy that allows the app's origin to someone else (it lets no web page read
 * anything; the files are public and the same for everyone, and everything else here is never stored), or a copy
 * without the header to the app, which loads the files with `<script>` and `<link>` and needs no CORS for them.
 */
export function applyTvCors(request: IncomingMessage, response: ServerResponse, family: Family): boolean {
  response.setHeader('Vary', 'Origin');
  const origin = request.headers.origin;
  if (typeof origin !== 'string' || !TIZEN_APP_ORIGINS.has(origin)) return false;
  const rules = FAMILIES[family];
  if (request.method === 'OPTIONS') {
    const method = request.headers['access-control-request-method'];
    if (typeof method !== 'string' || !(rules.methods as readonly string[]).includes(method)) return false;
    const asked = (request.headers['access-control-request-headers'] ?? '')
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean);
    if (!asked.every((name) => (rules.headers as readonly string[]).includes(name))) return false;
    response.writeHead(204, {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': rules.methods.join(', '),
      ...(rules.headers.length ? { 'Access-Control-Allow-Headers': rules.headers.map(headerName).join(', ') } : {}),
      'Access-Control-Max-Age': PREFLIGHT_MAX_AGE,
      Vary: 'Origin',
      ...NEVER_STORE,
      'Content-Length': 0,
    });
    response.end();
    return true;
  }
  response.setHeader('Access-Control-Allow-Origin', origin);
  if (rules.exposed.length) response.setHeader('Access-Control-Expose-Headers', rules.exposed.map(headerName).join(', '));
  return false;
}

const headerName = (name: string) => name.replace(/(^|-)([a-z])/g, (_match, dash: string, letter: string) => `${dash}${letter.toUpperCase()}`);

/**
 * TV pairing's cross-origin routes (docs/household-access.md, "Pairing a TV"), by the route Jellyfin's reading gives
 * (lower case): creating a pairing and claiming it (JSON `POST`s), and the household sign-in status, which the TV reads
 * with its device secret in `X-JellyPass-Device`. Each answers the app's origins for exactly its own method. Looking a
 * code up and approving it are the household's own page's, and never answer another origin.
 *
 * Also Jellyfin's two sign-in routes, as a paired TV calls them: its login page's profile list and a profile's sign-in,
 * with Jellyfin web's own `Authorization` (its client and device, no token yet), the sign-in's JSON `Content-Type`, and
 * the device secret. Jellyfin answers every origin itself (`*`); here the household host answers those preflights, and
 * lets the app read its own refusals, only where pairing is available.
 */
const PAIRING_ROUTES: Readonly<Record<string, { method: string; headers: readonly string[]; exposed: readonly string[] }>> = {
  '/jellypass/household/v1/pairings': { method: 'POST', headers: ['content-type'], exposed: ['retry-after'] },
  '/jellypass/household/v1/pairings/claim': { method: 'POST', headers: ['content-type'], exposed: ['retry-after'] },
  '/jellypass/household/v1/status': { method: 'GET', headers: ['x-jellypass-device'], exposed: [] },
  '/users/public': { method: 'GET', headers: ['authorization', 'x-jellypass-device'], exposed: [] },
  '/users/authenticatebyname': { method: 'POST', headers: ['authorization', 'content-type', 'x-jellypass-device'], exposed: [] },
};

/** Whether `route` is one of TV pairing's cross-origin routes (Jellyfin's two sign-in routes included). */
export function isPairingCorsRoute(route: string): boolean {
  return Object.hasOwn(PAIRING_ROUTES, route);
}

/**
 * applyTvCors for one of TV pairing's routes, where pairing is available: called before anything else is decided, so
 * every answer that follows, a refusal included, carries it. Never with credentials (the routes read no cookie from
 * another origin, and no `Access-Control-Allow-Credentials` is ever sent). Returns true when it answered a preflight.
 */
export function applyPairingCors(request: IncomingMessage, response: ServerResponse, route: string): boolean {
  response.setHeader('Vary', 'Origin');
  const rules = PAIRING_ROUTES[route];
  const origin = request.headers.origin;
  if (!rules || typeof origin !== 'string' || !TIZEN_APP_ORIGINS.has(origin)) return false;
  if (request.method === 'OPTIONS') {
    if (request.headers['access-control-request-method'] !== rules.method) return false;
    const asked = (request.headers['access-control-request-headers'] ?? '')
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean);
    if (!asked.every((name) => rules.headers.includes(name))) return false;
    response.writeHead(204, {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': rules.method,
      'Access-Control-Allow-Headers': rules.headers.map(headerName).join(', '),
      'Access-Control-Max-Age': PREFLIGHT_MAX_AGE,
      Vary: 'Origin',
      ...NEVER_STORE,
      'Content-Length': 0,
    });
    response.end();
    return true;
  }
  if (request.method !== rules.method) return false;
  response.setHeader('Access-Control-Allow-Origin', origin);
  if (rules.exposed.length) response.setHeader('Access-Control-Expose-Headers', rules.exposed.map(headerName).join(', '));
  return false;
}
