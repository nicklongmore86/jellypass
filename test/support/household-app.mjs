// A household app under test: a fake TMDB, a fake Seerr and a fake Jellyfin (all real HTTP servers), and a JellyPass
// server whose household gateway serves the app API from them. TMDB answers are the canary-laden TMDB fixtures; Seerr
// answers are built from the canary-laden Seerr 3.5.1 fixtures.
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { request as httpRequest, createServer } from 'node:http';
import { connect } from 'node:net';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { AccessService } from '../../dist/access-service.js';
import { AdminRequests } from '../../dist/admin-requests.js';
import { JellyfinClient } from '../../dist/jellyfin.js';
import { KidsAdmin } from '../../dist/kids-admin.js';
import { SeerrClient } from '../../dist/seerr.js';
import { SeerrPermissions } from '../../dist/seerr-permissions.js';
import { HouseholdRequests } from '../../dist/household-requests.js';
import { SeerrUserMap } from '../../dist/seerr-users.js';
import { makeServers } from '../../dist/server.js';
import { BackgroundTasks } from '../../dist/shutdown.js';
import { GrantStore } from '../../dist/store.js';
import { TmdbClient } from '../../dist/tmdb.js';
import { seerrFixture } from './seerr-fixtures.mjs';
import { tmdbFixture } from './tmdb-fixtures.mjs';
import { makeTempDir } from './temp-dir.mjs';

// Jellyfin users (32 hex digits, none a canary). Alice and Ann are household A ("grove"); Bob is household B
// ("mill"); Carol is in no household unless a test puts her in some (see SHARED_HOUSEHOLDS); the outsider is in none.
export const ALICE = 'a11ce000a11ce000a11ce000a11ce000';
export const ANN = 'a2200000a2200000a2200000a2200000';
export const BOB = 'b0b00000b0b00000b0b00000b0b00000';
export const CAROL = 'ca201000ca201000ca201000ca201000';
export const OUTSIDER = 'e0e00000e0e00000e0e00000e0e00000';
/** A Jellyfin administrator, who signs in to nothing here: reconciliation needs one to read items. */
export const JELLYFIN_ADMIN = 'ad000000ad000000ad000000ad000000';
export const TOKENS = { [ALICE]: 'token-alice', [ANN]: 'token-ann', [BOB]: 'token-bob', [CAROL]: 'token-carol', [OUTSIDER]: 'token-outsider' };
export const HOST_A = 'jelly-grove.example.test';
export const HOST_B = 'jelly-mill.example.test';
/** The admin site's host in these tests: requests to it go to the admin listener (see startApp's `get`). */
export const ADMIN_HOST = 'jellypass.example.test';
/** The default households, and the same with Carol in both. */
export const HOUSEHOLDS = [
  { id: 'grove', name: 'Grove', userIds: [ALICE, ANN] },
  { id: 'mill', name: 'Mill', userIds: [BOB] },
];
export const SHARED_HOUSEHOLDS = [
  { id: 'grove', name: 'Grove', userIds: [ALICE, ANN, CAROL] },
  { id: 'mill', name: 'Mill', userIds: [BOB, CAROL] },
];
// Seerr users, one per Jellyfin user.
export const SEERR_IDS = { [ALICE]: 11, [ANN]: 12, [BOB]: 21, [CAROL]: 41, [OUTSIDER]: 31 };
export const ADMIN = 2;
export const MANAGE_REQUESTS = 16;
export const REQUEST = 32;
export const REQUEST_MOVIE = 262_144;
export const REQUEST_TV = 524_288;
export const AUTO_APPROVE = 128;
export const AUTO_APPROVE_MOVIE = 256;
export const AUTO_APPROVE_TV = 512;
// Titles. 900001 (a movie) and 900002 (a series) are T, the titles another household may hold; 900003 is in household
// A's own library.
export const T_MOVIE = 900001;
export const T_TV = 900002;
export const OWN_MOVIE = 900003;
// Jellyfin items (non-canary IDs).
export const ITEMS = {
  tMovie: '11110000111100001111000011110000',
  tSeries: '22220000222200002222000022220000',
  ownMovie: '33330000333300003333000033330000',
};

/** JellyPass's TMDB v3 API key in these tests (not a canary). */
export const TMDB_KEY = 'f00dfeedf00dfeedf00dfeedf00dfeed';

/** A household's member, by Jellyfin ID, as `Authorization` for the app. */
export function authorization(userId) {
  return `MediaBrowser Client="JellyPass app test", Device="Test", DeviceId="app-test", Version="1.0.0", Token="${TOKENS[userId]}"`;
}

/**
 * The baseline world, in which nobody but household A holds or asks for anything. `options` change it:
 * - `media`: tmdbId → Seerr's `mediaInfo` for that title (undefined: Seerr has no record). The app never reads it:
 *   the fake Seerr counts any title read as a violation;
 * - `requests`: Seerr user → that user's own requests (Seerr request objects);
 * - `blocklist`: the titles on Seerr's blocklist, as `{ mediaType, tmdbId }`;
 * - `items`, `episodes`: extra Jellyfin items and episodes;
 * - `seerrUsers`: Seerr user → changes to its record (permissions, jellyfinUserId);
 * - `failCatalogue`: a status TMDB answers every title call with (a `429` says `Retry-After: 0`);
 * - `tmdbQuota`: `{ calls, windowMs }`, TMDB's own rate limit: a title call beyond `calls` in the last `windowMs` is
 *   answered `429` with `Retry-After: 1`;
 * - `tmdbRateLimited`: how many title calls TMDB answers `429` first, with `Retry-After: <tmdbRetryAfter>`;
 * - `tmdbMovies`: more movies TMDB knows, by TMDB ID, as `{ title, release_date }` (and `belongs_to_collection`, which
 *   otherwise is the fixture's); search lists them too;
 * - `tmdbCollections`: more collections TMDB knows, by ID, as changes to the collection fixture (`{ name, parts }`);
 * - `tmdbHang`: TMDB never answers a title call; it only notices when JellyPass gives up on it;
 * - `tmdbLists(pathname, page)`: a trending or top rated page's results in place of the fixture's (undefined: the fixture's;
 *   a number: the status TMDB answers; `{ results, total_pages }`: a page with TMDB's own count of pages);
 * - `tmdbDetails(mediaType, tmdbId)`: a movie's or series' details, merged over the fixture's, or the status TMDB answers.
 */
export function world(options = {}) {
  return {
    media: { ...options.media },
    requests: { ...options.requests },
    blocklist: [...(options.blocklist ?? [])],
    items: [
      { Id: ITEMS.ownMovie, Name: 'Synthetic Movie Three', Type: 'Movie', ProviderIds: { Tmdb: String(OWN_MOVIE) }, Tags: [], library: 'shared' },
      ...(options.items ?? []),
    ],
    episodes: [...(options.episodes ?? [])],
    // Private playlists by ID: `{ owner, items, shares: [{ UserId, CanEdit }] }`.
    playlists: structuredClone(options.playlists ?? {}),
    // Jellyfin's sessions and SyncPlay groups, as its GET /Sessions and GET /SyncPlay/List answer them.
    sessions: structuredClone(options.sessions ?? []),
    syncPlayGroups: structuredClone(options.syncPlayGroups ?? []),
    // Every SyncPlay group a POST /SyncPlay/Join joined someone to: `{ userId, groupId }`.
    syncPlayJoins: [],
    // When set (`{ status, body }`), Jellyfin's answer to every user listing above, whatever it is asked.
    listingAnswer: options.listingAnswer,
    jellyfinUsers: {
      [ALICE]: { Name: 'Alice', Policy: { BlockedTags: ['jellypass-held-elsewhere'], EnabledFolders: ['shared'] } },
      [ANN]: { Name: 'Ann', Policy: { BlockedTags: ['jellypass-held-elsewhere'], EnabledFolders: ['shared'] } },
      [BOB]: { Name: 'Bob', Policy: { BlockedTags: [], EnableAllFolders: true } },
      [CAROL]: { Name: 'Carol', Policy: { BlockedTags: [], EnableAllFolders: true } },
      [OUTSIDER]: { Name: 'Outsider', Policy: { BlockedTags: [], EnableAllFolders: true } },
      [JELLYFIN_ADMIN]: { Name: 'Administrator', Policy: { IsAdministrator: true, BlockedTags: [], EnableAllFolders: true } },
      ...options.jellyfinUsers,
    },
    seerrUsers: {
      [SEERR_IDS[ALICE]]: { jellyfinUserId: ALICE, permissions: REQUEST },
      [SEERR_IDS[ANN]]: { jellyfinUserId: ANN, permissions: REQUEST },
      [SEERR_IDS[BOB]]: { jellyfinUserId: BOB, permissions: REQUEST },
      [SEERR_IDS[CAROL]]: { jellyfinUserId: CAROL, permissions: REQUEST },
      [SEERR_IDS[OUTSIDER]]: { jellyfinUserId: OUTSIDER, permissions: REQUEST },
      ...options.seerrUsers,
    },
    tokens: { ...TOKENS, ...options.tokens },
    passwords: { ...options.passwords },
    signInDown: options.signInDown ?? false,
    grants: [...(options.grants ?? [])],
    failCatalogue: options.failCatalogue,
    tmdbQuota: options.tmdbQuota,
    tmdbRateLimited: options.tmdbRateLimited ?? 0,
    tmdbRetryAfter: options.tmdbRetryAfter,
    tmdbMovies: { ...options.tmdbMovies },
    tmdbCollections: { ...options.tmdbCollections },
    tmdbHang: options.tmdbHang ?? false,
    extraResults: options.extraResults ?? 0,
    // TMDB's discover lists page by page, if set: `(type, page)` gives that page's results ('movie' or 'tv'), or
    // undefined for the usual fixture (the same results on every page).
    tmdbDiscover: options.tmdbDiscover,
    tmdbLists: options.tmdbLists,
    tmdbDetails: options.tmdbDetails,
    // Seerr's quotas, by Seerr user: `{ movie: { limit, days }, tv: { limit, days } }` (none: no limit).
    quotas: { ...options.quotas },
    // New requests are approved at once (Seerr's auto-approve), or left pending.
    autoApprove: options.autoApprove ?? false,
    // A promise each POST /api/v1/request waits for before Seerr answers, if set.
    holdRequests: undefined,
    // A promise each POST /api/v1/request waits for after making the request and before answering, if set.
    holdCreated: undefined,
    // A promise each member quota read (GET /api/v1/user/:id/quota) waits for before Seerr answers, if set.
    holdQuota: undefined,
    // A promise each admin title read (GET /api/v1/movie|tv/:id) waits for before Seerr answers, if set.
    holdTitles: undefined,
    // A promise each admin request read (GET /api/v1/request/:id) waits for before Seerr answers, if set: the request is
    // read as it was when the call arrived.
    holdRequestStates: undefined,
    // Seerr's main settings (GET/POST /api/v1/settings/main): its API key a canary; defaultPermissions REQUEST unless set.
    mainSettings: {
      apiKey: 'canary-main-api-key',
      applicationTitle: 'canary title',
      defaultPermissions: options.defaultPermissions ?? REQUEST,
      defaultQuotas: { movie: { quotaLimit: 7, quotaDays: 3 }, tv: { quotaLimit: 5, quotaDays: 2 } },
    },
    // Seerr's Radarr servers (GET /api/v1/settings/radarr): one HD server, its secrets canaries.
    radarrServers: options.radarrServers ?? [{ id: 0, name: 'canary radarr', hostname: 'radarr.canary.invalid', apiKey: 'canary-radarr-key', is4k: false, isDefault: true }],
  };
}

/** A Seerr request object for `user` (Seerr ID), shaped like the fixtures' and full of their canaries. */
export function seerrRequest({ type, tmdbId, status = 1, is4k = false, seasons }) {
  const template = structuredClone(seerrFixture('requests').results[type === 'tv' ? 0 : 1]);
  template.type = type;
  template.status = status;
  template.is4k = is4k;
  template.media.tmdbId = tmdbId;
  template.media.mediaType = type;
  if (seasons) template.seasons = seasons.map((seasonNumber) => ({ ...template.seasons[0], seasonNumber }));
  return template;
}

/** Seerr's `mediaInfo` for a title, as the fixtures record it for one held by another household, with `status`. */
export function mediaInfo(tmdbId, status, { requests } = {}) {
  const source = tmdbId === T_TV ? seerrFixture('tv').mediaInfo : seerrFixture('movie').mediaInfo;
  return { ...source, tmdbId, status, requests: requests ?? source.requests };
}

/**
 * Seerr's `mediaInfo` for T as a busy server would hold it: thousands of other households' requests, about `megabytes`
 * of JSON in all, each full of canaries.
 */
export function largeMediaInfo(tmdbId, megabytes) {
  const request = seerrFixture('movie').mediaInfo.requests[0];
  const size = Buffer.byteLength(JSON.stringify(request));
  const requests = Array.from({ length: Math.ceil((megabytes * 1024 * 1024) / size) }, () => request);
  return mediaInfo(tmdbId, 5, { requests });
}

/** The worlds that differ from the baseline only in whether household B holds or asked for T. */
export function otherHouseholdWorlds() {
  const blockedForA = (id, name, type, tmdbId, extra = {}) =>
    ({ Id: id, Name: name, Type: type, ProviderIds: { Tmdb: String(tmdbId) }, Tags: ['jellypass-held-elsewhere'], library: 'shared', ...extra });
  const tItems = (extra) => [
    blockedForA(ITEMS.tMovie, 'Synthetic Movie One', 'Movie', T_MOVIE, extra),
    blockedForA(ITEMS.tSeries, 'Synthetic Series Two', 'Series', T_TV, extra),
  ];
  const tEpisodes = [1, 2].map((season) => ({ Id: `4444000044440000444400004444000${season}`, SeriesId: ITEMS.tSeries, ParentIndexNumber: season }));
  return {
    'a private grant': world({
      media: { [T_MOVIE]: mediaInfo(T_MOVIE, 5), [T_TV]: mediaInfo(T_TV, 5) },
      requests: { [SEERR_IDS[BOB]]: [seerrRequest({ type: 'movie', tmdbId: T_MOVIE, status: 5 }), seerrRequest({ type: 'tv', tmdbId: T_TV, status: 5, seasons: [1, 2] })] },
      items: tItems(),
      episodes: tEpisodes,
      grants: [
        { request: { itemId: ITEMS.tMovie, mediaType: 'movie', requestId: '7300501', userId: BOB, groupIds: ['mill'] } },
        { request: { itemId: ITEMS.tSeries, mediaType: 'tv', requestId: '7300502', userId: BOB, groupIds: ['mill'] } },
      ],
    }),
    'a pending request': world({
      media: { [T_MOVIE]: mediaInfo(T_MOVIE, 2), [T_TV]: mediaInfo(T_TV, 3) },
      requests: { [SEERR_IDS[BOB]]: [seerrRequest({ type: 'movie', tmdbId: T_MOVIE, status: 1 }), seerrRequest({ type: 'tv', tmdbId: T_TV, status: 2, seasons: [2] })] },
    }),
    'a manual grant': world({
      media: { [T_MOVIE]: mediaInfo(T_MOVIE, 5, { requests: [] }), [T_TV]: mediaInfo(T_TV, 4, { requests: [] }) },
      items: tItems(),
      episodes: tEpisodes,
      grants: [
        { manual: { itemId: ITEMS.tMovie, mediaType: 'movie', userIds: [], groupIds: ['mill'] } },
        { manual: { itemId: ITEMS.tSeries, mediaType: 'tv', userIds: [BOB], groupIds: [] } },
      ],
    }),
    'a public title outside household A\'s libraries': world({
      media: { [T_MOVIE]: mediaInfo(T_MOVIE, 5, { requests: [] }), [T_TV]: mediaInfo(T_TV, 5, { requests: [] }) },
      items: tItems({ Tags: [], library: 'mill-only' }),
      episodes: tEpisodes,
    }),
    // Codex's measurement: +1 MB of Seerr records slowed A's answers, +4.3 MB made them fail. Seerr is not on the
    // catalogue path, so neither can matter now; Bob's own request history is long too.
    'large Seerr records of other households\' requests': world({
      media: { [T_MOVIE]: largeMediaInfo(T_MOVIE, 5), [T_TV]: largeMediaInfo(T_TV, 5) },
      requests: {
        [SEERR_IDS[BOB]]: [
          seerrRequest({ type: 'movie', tmdbId: T_MOVIE, status: 1 }),
          ...Array.from({ length: 2000 }, (_, index) => seerrRequest({ type: 'movie', tmdbId: 800000 + index, status: 2 })),
        ],
      },
    }),
  };
}

/**
 * Starts a fake Seerr serving `state` (see {@link world}); `calls` records every call, `violations` misuse. Set
 * `onRequest` to check each POST /api/v1/request as it arrives: what it returns, if anything, is a violation.
 */
export async function createFakeSeerr(state) {
  const calls = [];
  const violations = [];
  // Every POST /api/v1/request that reached Seerr, with its acting user and body.
  const posts = [];
  // Every DELETE /api/v1/request/:id that reached Seerr, with its acting user, the request and Seerr's answer.
  const deletes = [];
  // The admin key's writes (see adminWrite), and the Seerr media IDs removed from Radarr.
  const adminWrites = [];
  const radarrRemovals = [];
  // The bodies of the admin key's permission and main-settings writes.
  const adminBodies = [];
  let onRequest;
  let nextRequestId = 7350001;
  // `state.holdWhen(method, url)`: a promise the call waits for before it is served (and recorded), if it returns one.
  const server = createServer((request, response) => {
    const held = state.holdWhen?.(request.method, new URL(request.url, 'http://localhost'), 'seerr');
    if (held) return void held.then(() => serve(request, response));
    return serve(request, response);
  });
  function serve(request, response) {
    const url = new URL(request.url, 'http://localhost');
    const actingUser = request.headers['x-api-user'];
    calls.push({ method: request.method, path: `${url.pathname}${url.search}`, pathname: url.pathname, actingUser });
    if (request.headers['x-api-key'] !== 'seerr-key') return send(response, 401, { message: 'canary unauthorized' });
    if (actingUser === undefined) return request.method === 'GET' ? admin(url, response) : adminWrite(request.method, url, response, request);
    const acting = Number(actingUser);
    const user = state.seerrUsers[acting];
    if (!/^[1-9][0-9]*$/.test(actingUser) || !user) return send(response, 403, { message: 'canary forbidden' });
    if (request.method === 'POST' && url.pathname === '/api/v1/request') return createRequest(request, response, acting, user);
    const deleting = /^\/api\/v1\/request\/([0-9]+)$/.exec(url.pathname);
    if (request.method === 'DELETE' && deleting) return deleteRequest(response, acting, user, Number(deleting[1]));
    if (request.method !== 'GET') {
      violations.push(`${request.method} ${url.pathname}`);
      return send(response, 405, { message: 'canary' });
    }
    const quota = /^\/api\/v1\/user\/([0-9]+)\/quota$/.exec(url.pathname);
    if (quota) {
      if (Number(quota[1]) !== acting) {
        violations.push(`${acting} read ${url.pathname}`);
        return send(response, 403, { message: 'canary' });
      }
      if (state.quotaFails) return send(response, 500, { message: 'canary failure' });
      if (state.holdQuota) return state.holdQuota.then(() => send(response, 200, { movie: quotaOf(acting, 'movie'), tv: quotaOf(acting, 'tv') }));
      return send(response, 200, { movie: quotaOf(acting, 'movie'), tv: quotaOf(acting, 'tv') });
    }
    if (url.pathname === '/api/v1/auth/me') {
      return send(response, 200, { ...seerrFixture('requests').results[0].requestedBy, id: acting, permissions: user.permissions, jellyfinUserId: user.jellyfinUserId });
    }
    const own = /^\/api\/v1\/user\/([0-9]+)\/requests$/.exec(url.pathname);
    if (own) {
      if (Number(own[1]) !== acting) {
        violations.push(`${acting} read ${url.pathname}`);
        return send(response, 403, { message: 'canary' });
      }
      const take = Number(url.searchParams.get('take'));
      const skip = Number(url.searchParams.get('skip'));
      const mine = state.requests[acting] ?? [];
      return send(response, 200, { pageInfo: { pages: 7300901, pageSize: take, results: 7300902, page: 7300903 }, results: mine.slice(skip, skip + take) });
    }
    // Titles never come from Seerr: its title answers carry every household's media records and requests.
    violations.push(`${acting} read ${url.pathname}`);
    return send(response, 403, { message: 'canary' });
  }

  /** Every request Seerr holds, with its requester's Jellyfin ID. */
  function allRequests() {
    return Object.entries(state.requests).flatMap(([seerrId, requests]) => requests.map((entry) => ({
      ...entry,
      requestedBy: { ...entry.requestedBy, id: Number(seerrId), jellyfinUserId: state.seerrUsers[seerrId]?.jellyfinUserId ?? entry.requestedBy?.jellyfinUserId },
    })));
  }

  /** Seerr's media record for a title: the world's `media` entry, with every request Seerr holds for it. */
  function mediaRecord(mediaType, tmdbId) {
    const info = state.media[tmdbId] && (state.media[tmdbId].mediaType ?? mediaType) === mediaType ? state.media[tmdbId] : undefined;
    const requests = allRequests().filter((entry) => entry.type === mediaType && entry.media?.tmdbId === tmdbId);
    if (!info && requests.length === 0) return undefined;
    return { ...(info ?? { id: 7360000 + (tmdbId % 10000), mediaType, tmdbId, status: 2 }), requests: [...(info?.requests ?? []), ...requests] };
  }

  /**
   * Seerr 3.5.1's quota for a user: requests not declined, made within the window (every request ever made when `days`
   * is 0 or unset); one unit per movie or season.
   */
  function quotaOf(acting, mediaType) {
    const limits = state.quotas[acting]?.[mediaType];
    if (!limits?.limit) return { days: limits?.days ?? 0, limit: 0, used: 0, restricted: false };
    const since = limits.days ? Date.now() - limits.days * 24 * 60 * 60 * 1000 : -Infinity;
    const used = (state.requests[acting] ?? []).filter((entry) => entry.type === mediaType && entry.status !== 3 && Date.parse(entry.createdAt) > since)
      .reduce((sum, entry) => sum + (mediaType === 'movie' ? 1 : entry.seasons.length), 0);
    return { days: limits.days, limit: limits.limit, used, remaining: Math.max(0, limits.limit - used), restricted: limits.limit - used <= 0 };
  }

  /** POST /api/v1/request as `acting`, refused and charged as Seerr 3.5.1 does. */
  async function createRequest(request, response, acting, user) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    posts.push({ actingUser: acting, body });
    const violation = onRequest?.(body);
    if (violation) violations.push(violation);
    if (Object.keys(body).some((key) => !['mediaType', 'mediaId', 'seasons', 'is4k'].includes(key)) || body.is4k !== false) {
      violations.push(`request with ${JSON.stringify(body)}`);
    }
    if (state.holdRequests) await state.holdRequests;
    const { mediaType, mediaId: tmdbId } = body;
    const permitted = (user.permissions & (ADMIN | REQUEST)) || (user.permissions & (mediaType === 'movie' ? REQUEST_MOVIE : REQUEST_TV));
    if (!permitted) return send(response, 403, { message: 'canary permission' });
    if (state.blocklist.some((entry) => entry.mediaType === mediaType && entry.tmdbId === tmdbId)) return send(response, 403, { message: 'canary blocklisted' });
    const existing = (mediaRecord(mediaType, tmdbId)?.requests ?? []).filter((entry) => !entry.is4k && entry.status !== 3);
    let seasons = [];
    if (mediaType === 'movie') {
      if (existing.length > 0) return send(response, 409, { message: 'canary duplicate' });
    } else {
      const taken = new Set(existing.flatMap((entry) => entry.seasons.map((season) => season.seasonNumber)));
      seasons = body.seasons.filter((season) => !taken.has(season));
      if (seasons.length === 0) return send(response, 202, { message: 'canary no seasons' });
    }
    const quota = quotaOf(acting, mediaType);
    if (quota.limit && quota.used + (mediaType === 'movie' ? 1 : seasons.length) > quota.limit) return send(response, 403, { message: 'canary quota' });
    const media = mediaRecord(mediaType, tmdbId);
    // Seerr 3.5.1 approves at once for ADMIN, MANAGE_REQUESTS, AUTO_APPROVE or the kind's own auto-approve bit.
    const autoApproves = (user.permissions & (ADMIN | MANAGE_REQUESTS | AUTO_APPROVE | (mediaType === 'movie' ? AUTO_APPROVE_MOVIE : AUTO_APPROVE_TV))) !== 0;
    const created = {
      id: nextRequestId++,
      status: state.autoApprove || autoApproves ? 2 : 1,
      type: mediaType,
      is4k: false,
      createdAt: new Date().toISOString(),
      media: { id: media?.id ?? 7360000 + (tmdbId % 10000), mediaType, tmdbId, status: 2 },
      seasons: seasons.map((seasonNumber) => ({ id: 7370000 + seasonNumber, seasonNumber, status: 1 })),
      requestedBy: { id: acting, jellyfinUserId: user.jellyfinUserId, email: 'canary-new@example.invalid' },
    };
    state.requests[acting] = [...(state.requests[acting] ?? []), created];
    // Made, and counted by the quota from now on, before the answer leaves.
    if (state.holdCreated) await state.holdCreated;
    // Seerr made it, but its answer fails.
    if (state.failCreated) return send(response, 500, { message: 'canary failure' });
    return send(response, 201, created);
  }

  /**
   * DELETE /api/v1/request/:id as `acting`, as Seerr 3.5.1 allows it: to a user who manages requests, or to the
   * request's own requester while it is pending (1); anyone else gets 401, an unknown request 404.
   */
  function deleteRequest(response, acting, user, id) {
    const owner = Object.keys(state.requests).find((seerrId) => state.requests[seerrId].some((entry) => entry.id === id));
    const found = owner === undefined ? undefined : state.requests[owner].find((entry) => entry.id === id);
    const manages = (user.permissions & (ADMIN | MANAGE_REQUESTS)) !== 0;
    const status = !found ? 404 : manages || (Number(owner) === acting && found.status === 1) ? 204 : 401;
    deletes.push({ actingUser: acting, id, status });
    if (status !== 204) return send(response, status, { message: 'canary refused' });
    state.requests[owner] = state.requests[owner].filter((entry) => entry.id !== id);
    response.writeHead(204);
    response.end();
  }

  /**
   * The administrators' Requests tab's writes with the admin key, as Seerr 3.5.1 answers them: approve and decline only
   * a pending request (`409` otherwise), delete any request, and remove a movie from Radarr (`409` without an HD Radarr
   * server). Each is recorded in `adminWrites` and shown to `state.onAdminWrite(method, pathname)` as it arrives;
   * `state.failAdminWrites` (a path prefix) makes those answer `500`.
   */
  async function adminWrite(method, url, response, request) {
    adminWrites.push(`${method} ${url.pathname}`);
    state.onAdminWrite?.(method, url.pathname);
    if (state.failAdminWrites && url.pathname.startsWith(state.failAdminWrites)) return send(response, state.failAdminWritesStatus ?? 500, { message: 'canary failure' });
    // Seerr 3.5.1's permission write replaces the whole mask; the owner's (user 1) is refused.
    const permissions = /^\/api\/v1\/user\/([0-9]+)\/settings\/permissions$/.exec(url.pathname);
    if (method === 'POST' && permissions) {
      const body = await readJson(request);
      adminBodies.push({ path: url.pathname, body });
      const id = Number(permissions[1]);
      const user = state.seerrUsers[id];
      if (!user) return send(response, 404, { message: 'User not found.' });
      if (id === 1) return send(response, 403, { message: 'You do not have permission to modify this user' });
      user.permissions = body.permissions;
      return send(response, 200, { permissions: user.permissions });
    }
    // Seerr 3.5.1 deep-merges the body into its main settings (lodash merge) and answers all of them.
    if (method === 'POST' && url.pathname === '/api/v1/settings/main') {
      const body = await readJson(request);
      adminBodies.push({ path: url.pathname, body });
      state.mainSettings = deepMerge(state.mainSettings, body);
      return send(response, 200, state.mainSettings);
    }
    const owner = (id) => Object.keys(state.requests).find((seerrId) => state.requests[seerrId].some((entry) => entry.id === id));
    const decide = /^\/api\/v1\/request\/([0-9]+)\/(approve|decline)$/.exec(url.pathname);
    if (method === 'POST' && decide) {
      const id = Number(decide[1]);
      const found = owner(id) === undefined ? undefined : state.requests[owner(id)].find((entry) => entry.id === id);
      if (!found) return send(response, 404, { message: 'canary' });
      if (found.status !== 1) return send(response, 409, { message: 'Only pending requests can be approved or declined.' });
      found.status = decide[2] === 'approve' ? 2 : 3;
      return send(response, 200, found);
    }
    const deleting = /^\/api\/v1\/request\/([0-9]+)$/.exec(url.pathname);
    if (method === 'DELETE' && deleting) {
      const id = Number(deleting[1]);
      const seerrId = owner(id);
      if (seerrId === undefined) return send(response, 404, { message: 'canary' });
      state.requests[seerrId] = state.requests[seerrId].filter((entry) => entry.id !== id);
      return send(response, 204);
    }
    const file = /^\/api\/v1\/media\/([0-9]+)\/file$/.exec(url.pathname);
    if (method === 'DELETE' && file) {
      if (!(state.radarrServers ?? []).some((server) => !server.is4k)) return send(response, 409, { message: 'No Radarr server configured to delete media files' });
      radarrRemovals.push(Number(file[1]));
      return send(response, 204);
    }
    violations.push(`admin ${method} ${url.pathname}`);
    return send(response, 405, { message: 'canary' });
  }

  function admin(url, response) {
    const title = /^\/api\/v1\/(movie|tv)\/([0-9]+)$/.exec(url.pathname);
    if (title) {
      if (state.titlesFail) return send(response, 500, { message: 'canary failure' });
      const answer = () => send(response, 200, { ...seerrFixture(title[1]), id: Number(title[2]), mediaInfo: mediaRecord(title[1], Number(title[2])) });
      return state.holdTitles ? state.holdTitles.then(answer) : answer();
    }
    // The request backfill's list: every request, newest first.
    if (url.pathname === '/api/v1/request') {
      const results = allRequests().sort((left, right) => right.id - left.id);
      return send(response, 200, { pageInfo: { results: results.length }, results });
    }
    const byRequest = /^\/api\/v1\/request\/([0-9]+)$/.exec(url.pathname);
    if (byRequest) {
      // Read as it is now, answered once `holdRequestStates` (if set when it arrived) resolves.
      const found = [...allRequests(), ...Object.values(state.media).flatMap((info) => info?.requests ?? [])].find((entry) => entry.id === Number(byRequest[1]));
      const answer = () => found ? send(response, 200, found) : send(response, 404, { message: 'canary' });
      return state.holdRequestStates ? state.holdRequestStates.then(answer) : answer();
    }
    const byJellyfin = /^\/api\/v1\/user\/jellyfin\/([0-9a-f]{32})$/.exec(url.pathname);
    if (byJellyfin) {
      if (state.failAdminReads) return send(response, state.failAdminReads, { message: 'canary failure' });
      const found = Object.entries(state.seerrUsers).find(([, user]) => user.jellyfinUserId === byJellyfin[1]);
      return found ? send(response, 200, { id: Number(found[0]), jellyfinUserId: found[1].jellyfinUserId, permissions: found[1].permissions, email: 'canary@example.invalid' })
        : send(response, 404, { message: 'canary' });
    }
    const byId = /^\/api\/v1\/user\/([0-9]+)$/.exec(url.pathname);
    if (byId) {
      const user = state.seerrUsers[Number(byId[1])];
      return user ? send(response, 200, { id: Number(byId[1]), permissions: user.permissions, jellyfinUserId: user.jellyfinUserId, email: 'canary@example.invalid' })
        : send(response, 404, { message: 'canary' });
    }
    const permissionsOf = /^\/api\/v1\/user\/([0-9]+)\/settings\/permissions$/.exec(url.pathname);
    if (permissionsOf) {
      if (state.failAdminReads) return send(response, state.failAdminReads, { message: 'canary failure' });
      const user = state.seerrUsers[Number(permissionsOf[1])];
      return user ? send(response, 200, { permissions: user.permissions }) : send(response, 404, { message: 'User not found.' });
    }
    if (url.pathname === '/api/v1/settings/main') {
      if (state.failAdminReads) return send(response, state.failAdminReads, { message: 'canary failure' });
      return send(response, 200, state.mainSettings);
    }
    if (url.pathname === '/api/v1/settings/radarr') return send(response, 200, state.radarrServers ?? []);
    if (url.pathname === '/api/v1/blocklist') {
      const take = Number(url.searchParams.get('take'));
      const skip = Number(url.searchParams.get('skip'));
      const entries = state.blocklist.map(({ mediaType, tmdbId }, index) => ({
        id: 7300800 + index,
        mediaType,
        title: 'canary blocklisted title',
        tmdbId,
        blocklistedTags: null,
        createdAt: '2001-01-01T00:00:00.000Z',
        user: seerrFixture('requests').results.find((request) => request.modifiedBy).modifiedBy,
      }));
      return send(response, 200, { pageInfo: { pages: 7300901, pageSize: take, results: 7300902, page: 7300903 }, results: entries.slice(skip, skip + take) });
    }
    violations.push(`admin GET ${url.pathname}`);
    return send(response, 404, { message: 'canary' });
  }

  await listen(server);
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    calls,
    violations,
    posts,
    deletes,
    adminWrites,
    adminBodies,
    radarrRemovals,
    state,
    set onRequest(check) { onRequest = check; },
    close: () => close(server),
  };
}

/** The violation the fake Seerr records for a request sent before an intent for its title was in the state file. */
export const UNSAVED_INTENT = 'request sent before its intent was in the state file';

/**
 * The invariant every app test runs under (see startApp): when a request reaches Seerr, the state file on disk already
 * holds a "Get this" intent for its title, so the decision that protects its grant survives a crash.
 */
function intentOnDisk(stateFile) {
  return (body) => {
    let intents;
    try {
      intents = Object.values(JSON.parse(readFileSync(stateFile, 'utf8')).appRequestIntents ?? {});
    } catch {
      intents = [];
    }
    return intents.some((intent) => intent.mediaType === body.mediaType && intent.tmdbId === body.mediaId) ? undefined : UNSAVED_INTENT;
  };
}

/**
 * Starts a fake TMDB serving the TMDB fixtures. It refuses any call without JellyPass's key (as `api_key`) and records
 * every call in `calls` (with the time it arrived, `at`, from `performance.now()`), and every `429` it answers in
 * `limited`. `state.failCatalogue`, `state.tmdbQuota` and `state.tmdbRateLimited` make title calls fail; with
 * `state.tmdbHang`, title calls are held open and `hung` counts those open now, the most open at once, and those
 * JellyPass closed.
 */
export async function createFakeTmdb(state) {
  const calls = [];
  const limited = [];
  const hung = { open: 0, maxOpen: 0, closed: 0 };
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const at = performance.now();
    calls.push({ method: request.method, path: `${url.pathname}${url.search}`, pathname: url.pathname, query: url.searchParams, headers: request.headers, at });
    if (url.searchParams.get('api_key') !== TMDB_KEY) return send(response, 401, { status_code: 7, status_message: 'canary invalid key' });
    if (url.pathname === '/3/authentication') return send(response, 200, { success: true, status_code: 1, status_message: 'Success.' });
    const tooMany = (retryAfter) => {
      limited.push({ path: `${url.pathname}${url.search}`, at });
      return send(response, 429, { status_code: 25, status_message: 'canary rate limited' }, { 'Retry-After': String(retryAfter) });
    };
    if (state.tmdbRateLimited > 0) {
      state.tmdbRateLimited -= 1;
      return tooMany(state.tmdbRetryAfter ?? 1);
    }
    if (state.tmdbQuota) {
      const recent = calls.filter((call) => call.pathname !== '/3/authentication' && call.at > at - state.tmdbQuota.windowMs);
      if (recent.length > state.tmdbQuota.calls) return tooMany(1);
    }
    if (state.tmdbHang) {
      hung.open += 1;
      hung.maxOpen = Math.max(hung.maxOpen, hung.open);
      response.on('close', () => {
        hung.open -= 1;
        hung.closed += 1;
      });
      return undefined;
    }
    if (state.failCatalogue === 429) return tooMany(0);
    if (state.failCatalogue) return send(response, state.failCatalogue, { status_code: 7300999, status_message: 'canary upstream failure' });
    const page = Number(url.searchParams.get('page'));
    const list = (results) => send(response, 200, { page, results, total_pages: 7300911, total_results: 7300912 });
    // `tmdbLists(pathname, page)`: a trending or top rated page's results in place of the fixture's (undefined: the fixture's).
    const listed = /^\/3\/(trending\/(all|movie|tv)\/day|(movie|tv)\/top_rated)$/.test(url.pathname) ? state.tmdbLists?.(url.pathname, page) : undefined;
    if (typeof listed === 'number') return send(response, listed, { status_code: 7300997, status_message: 'canary list failure' });
    // `tmdbListDelayMs`: such pages are answered this late.
    if (listed && state.tmdbListDelayMs) {
      setTimeout(() => (Array.isArray(listed) ? list(listed) : send(response, 200, { page, results: listed.results, total_pages: listed.total_pages, total_results: 7300912 })), state.tmdbListDelayMs);
      return undefined;
    }
    // `{ results, total_pages }`: a page with TMDB's own count of pages.
    if (listed && !Array.isArray(listed)) return send(response, 200, { page, results: listed.results, total_pages: listed.total_pages, total_results: 7300912 });
    if (listed) return list(listed);
    if (url.pathname === '/3/search/multi' || url.pathname === '/3/trending/all/day') return list(searchResults());
    if (url.pathname === '/3/discover/movie' || url.pathname === '/3/discover/tv') {
      const type = url.pathname.endsWith('movie') ? 'movie' : 'tv';
      const paged = state.tmdbDiscover?.(type, page);
      if (paged) return list(paged);
      // TMDB's discover results carry no media_type.
      return list(searchResults().filter((entry) => entry.media_type === type).map(({ media_type: _, ...entry }) => entry));
    }
    // `tmdbDetails(mediaType, tmdbId)`: a title's details, merged over the fixture's, or a status TMDB answers with.
    const details = /^\/3\/(movie|tv)\/([0-9]+)$/.exec(url.pathname);
    const detailed = details ? state.tmdbDetails?.(details[1], Number(details[2])) : undefined;
    if (detailed !== undefined) {
      const reply = () => typeof detailed === 'number'
        ? send(response, detailed, { status_code: 7300998, status_message: 'canary details failure' })
        : send(response, 200, { ...tmdbFixture(details[1]), id: Number(details[2]), ...detailed });
      // `tmdbDetailsDelayMs`: such details are answered this late; `detailsOpen` counts those open now, and the most at once.
      if (!state.tmdbDetailsDelayMs) return reply();
      state.detailsOpen = { now: (state.detailsOpen?.now ?? 0) + 1, most: Math.max(state.detailsOpen?.most ?? 0, (state.detailsOpen?.now ?? 0) + 1) };
      setTimeout(() => {
        state.detailsOpen.now -= 1;
        reply();
      }, state.tmdbDetailsDelayMs);
      return undefined;
    }
    const trendingOne = /^\/3\/trending\/(movie|tv)\/day$/.exec(url.pathname);
    // TMDB's per-kind trending lists carry media_type, as the mixed one does.
    if (trendingOne) return list(searchResults().filter((entry) => entry.media_type === trendingOne[1]));
    const topRated = /^\/3\/(movie|tv)\/top_rated$/.exec(url.pathname);
    if (topRated) return list(searchResults().filter((entry) => entry.media_type === topRated[1]).map(({ media_type: _, ...entry }) => entry));
    const movie = /^\/3\/movie\/([0-9]+)$/.exec(url.pathname);
    if (movie) {
      const tmdbId = Number(movie[1]);
      const listed = searchResults().find((entry) => entry.id === tmdbId && entry.media_type === 'movie');
      if (!listed) return send(response, 404, { status_code: 34, status_message: 'canary not found' });
      const collection = Object.hasOwn(listed, 'belongs_to_collection') ? { belongs_to_collection: listed.belongs_to_collection } : {};
      return send(response, 200, { ...tmdbFixture('movie'), id: tmdbId, title: listed.title, release_date: listed.release_date, poster_path: listed.poster_path, ...collection });
    }
    const collection = /^\/3\/collection\/([0-9]+)$/.exec(url.pathname);
    if (collection) {
      const collectionId = Number(collection[1]);
      const extra = state.tmdbCollections?.[collectionId];
      if (extra) return send(response, 200, { ...tmdbFixture('collection'), id: collectionId, ...extra });
      if (collectionId !== tmdbFixture('collection').id) return send(response, 404, { status_code: 34, status_message: 'canary not found' });
      return send(response, 200, tmdbFixture('collection'));
    }
    const tv = /^\/3\/tv\/([0-9]+)$/.exec(url.pathname);
    if (tv) {
      if (Number(tv[1]) !== T_TV) return send(response, 404, { status_code: 34, status_message: 'canary not found' });
      return send(response, 200, tmdbFixture('tv'));
    }
    const season = /^\/3\/tv\/([0-9]+)\/season\/([0-9]+)$/.exec(url.pathname);
    if (season) {
      const seasonNumber = Number(season[2]);
      if (Number(season[1]) !== T_TV || ![1, 2].includes(seasonNumber)) return send(response, 404, { status_code: 34, status_message: 'canary not found' });
      return send(response, 200, { ...tmdbFixture('season'), season_number: seasonNumber, name: `Season ${seasonNumber}` });
    }
    return send(response, 404, { status_code: 34, status_message: 'canary unknown route' });
  });

  function searchResults() {
    const fixture = tmdbFixture('search').results;
    const extra = Array.from({ length: state.extraResults ?? 0 }, (_, index) =>
      ({ ...fixture[2], id: 910000 + index, title: `Synthetic Extra ${index}`, poster_path: `/synthetic-poster-${910000 + index}.jpg` }));
    const movies = Object.entries(state.tmdbMovies ?? {}).map(([id, movie]) =>
      ({ ...fixture[2], id: Number(id), poster_path: `/synthetic-poster-${id}.jpg`, ...movie }));
    return [...fixture, ...extra, ...movies];
  }

  await listen(server);
  return { url: `http://127.0.0.1:${server.address().port}`, calls, limited, hung, state, close: () => close(server) };
}

/**
 * Starts a fake Jellyfin serving `state`'s users and items. It answers GET /Users/Me for a user token, and item queries
 * only with what that user may see: an item is hidden by a blocked tag, a library the user is not given, or a parental
 * rating above the user's limit, as Jellyfin does. `requests` records every call.
 */
export async function createFakeJellyfinForApp(state) {
  const requests = [];
  const minted_ = [];
  const attempts_ = [];
  const logouts = [];
  let down = false;
  // `state.holdWhen(method, url)`: a promise the call waits for before it is served (and recorded), if it returns one.
  const server = createServer((request, response) => {
    const held = state.holdWhen?.(request.method, new URL(request.url, 'http://localhost'), 'jellyfin');
    if (held) return void held.then(() => serve(request, response));
    return serve(request, response);
  });
  function serve(request, response) {
    const url = new URL(request.url, 'http://localhost');
    requests.push({ method: request.method, path: `${url.pathname}${url.search}`, pathname: url.pathname, headers: request.headers });
    if (down) return send(response, 503, { message: 'down' });
    const route = routePath(url.pathname);
    // `state.relayedAnswer`, when set, answers a request a household host relayed (JellyPass's own reads are not) if it
    // returns true.
    if (request.headers['x-forwarded-host'] && state.relayedAnswer?.(request, response, route)) return undefined;
    // Jellyfin web's files, only in a world that serves them (`state.webPage`, even `{}`); otherwise they are answered like any other path.
    if (state.webPage && (route === '/web' || route === '/web/index.html') && (request.method === 'GET' || request.method === 'HEAD')) return webPage(request, response);
    const webFile = state.webPage ? WEB_FILES[route] : undefined;
    if (webFile && request.method === 'GET') return response.writeHead(200, { 'Content-Type': webFile.type, 'Content-Length': Buffer.byteLength(webFile.body) }).end(webFile.body);
    if (route === '/users/public' && request.method === 'GET') {
      // Like Jellyfin, every user but hidden and disabled ones: the household gateway is what narrows this to a household.
      return send(response, 200, Object.entries(state.jellyfinUsers).filter(([, user]) => !user.Policy.IsHidden && !user.Policy.IsDisabled).map(([Id, user]) => ({
        // Jellyfin says so even for an empty password: JellyPass's passwordless marking is what turns it off.
        Id, Name: user.Name, HasPassword: true, HasConfiguredPassword: true,
        // The whole user object, policy included, as it gives a signed-in caller.
        ServerId: 'server', LastLoginDate: '2026-01-02T03:04:05Z', Configuration: { PlayDefaultAudioTrack: true }, Policy: user.Policy,
      })));
    }
    if (route === '/branding/configuration' && request.method === 'GET') return send(response, 200, { LoginDisclaimer: '', CustomCss: '', SplashscreenEnabled: false });
    if (route === '/users/authenticatebyname' && request.method === 'POST') {
      return readJson(request).then((body) => {
        const header = request.headers.authorization ?? '';
        // Jellyfin 10.11 refuses a sign-in whose Authorization names no client, device, device ID and version.
        if (!/^MediaBrowser /.test(header) || !['Client', 'Device', 'DeviceId', 'Version'].every((name) => new RegExp(`${name}="[^"]+"`).test(header))) {
          return send(response, 400, { error: 'request.App is required' });
        }
        attempts_.push({ username: body.Username, password: body.Pw, header });
        const entry = Object.entries(state.jellyfinUsers).find(([, user]) => user.Name.toLowerCase() === String(body.Username).toLowerCase());
        if (state.signInDown) return send(response, 503, { message: 'upstream detail that must never be shown' });
        // Any other answer Jellyfin might give a member's sign-in, or none at all.
        if (state.signInStatus) return send(response, state.signInStatus, { message: 'upstream detail that must never be shown' });
        if (state.signInHangs) return undefined;
        if (!entry || entry[1].Policy.IsDisabled || (state.passwords?.[entry[0]] ?? '') !== body.Pw) return send(response, 401, { message: 'upstream detail that must never be shown' });
        // `state.sameToken`, when set, is the token every sign-in gets (as Jellyfin could hand out one it issued before).
        const minted = state.sameToken ?? `signin-token-${entry[0].slice(0, 4)}-${minted_.length + 1}`;
        minted_.push({ token: minted, userId: entry[0], header });
        const answer = () => send(response, 200, { User: { Id: entry[0], Name: entry[1].Name, Policy: entry[1].Policy }, AccessToken: minted, ServerId: 'server' });
        // `state.holdSignIn`, when set, holds a granted sign-in's answer (its token already valid here) until the promise
        // it returns settles, so a test can change things while the sign-in is in flight.
        return state.holdSignIn ? state.holdSignIn(minted, entry[0]).then(answer) : answer();
      });
    }
    // Jellyfin 10.11 still signs anyone in by ID and password here (obsolete, but routed), never asking about households.
    const byId = /^\/users\/([0-9a-f]{32})\/authenticate$/.exec(route);
    if (byId && request.method === 'POST') {
      const entry = state.jellyfinUsers[byId[1]];
      attempts_.push({ userId: byId[1], password: url.searchParams.get('pw'), header: request.headers.authorization ?? '' });
      if (!entry || entry.Policy.IsDisabled || (state.passwords?.[byId[1]] ?? '') !== (url.searchParams.get('pw') ?? '')) return send(response, 401, {});
      const minted = `signin-token-${byId[1].slice(0, 4)}-${minted_.length + 1}`;
      minted_.push({ token: minted, userId: byId[1], header: request.headers.authorization ?? '' });
      return send(response, 200, { User: { Id: byId[1], Name: entry.Name }, AccessToken: minted, ServerId: 'server' });
    }
    if (route === '/sessions/logout' && request.method === 'POST') {
      // Jellyfin signs out the first of the request's tokens it knows. `state.holdLogout`, when set, holds it (before
      // it is revoked) until the promise it returns settles, and is passed the request so a test can break it.
      // `state.revokeLate`, when set, answers first and revokes only once the promise it returns settles.
      const signOut = async () => {
        const session = tokensOf(request, url).map((token) => minted_.find((entry) => entry.token === token && !entry.revoked)).find(Boolean);
        if (!session) return send(response, 401, {});
        const revoke = () => {
          session.revoked = true;
          logouts.push(session.token);
        };
        if (!state.revokeLate) {
          revoke();
          return send(response, 204, undefined);
        }
        const late = state.revokeLate();
        send(response, 204, undefined);
        await late;
        revoke();
      };
      return state.holdLogout ? state.holdLogout(request, response).then(signOut) : signOut();
    }
    const token = authorizationToken(request.headers.authorization ?? '') ?? request.headers['x-emby-token'] ?? url.searchParams.get('api_key') ?? tokensOf(request, url)[0];
    // JellyPass's own API key: users and every item, as an administrator sees them, and the updates reconciliation makes.
    if (token === 'jellyfin-key') return administer(request, response, url);
    const userId = minted_.find((entry) => entry.token === token && !entry.revoked)?.userId
      ?? (state.revokedTokens?.includes(token) ? undefined : Object.entries(state.tokens ?? TOKENS).find(([, value]) => value === token)?.[0]);
    const user = userId && state.jellyfinUsers[userId];
    if (!user) return send(response, 401, {});
    if (route === '/users/me') {
      const me = { Id: userId, Name: user.Name, Policy: user.Policy, ServerId: 'server' };
      // `state.holdMe`, when set, holds the answer (decided now) until the promise it returns settles.
      return state.holdMe ? state.holdMe().then(() => send(response, 200, me)) : send(response, 200, me);
    }
    // An item as its user sees it, which is how the household gateway checks a stream or download before proxying it.
    const ownItem = /^\/users\/([0-9a-f]{32})\/items\/([0-9a-f]{32})$/.exec(route);
    if (request.method === 'GET' && ownItem) {
      const found = state.items.find((entry) => entry.Id === ownItem[2]);
      return ownItem[1] === userId && found && sees(user, found) ? send(response, 200, { Id: found.Id, Name: found.Name, Type: found.Type }) : send(response, 404, {});
    }
    // Jellyfin 10.11 lists every user to any signed-in caller; every session (`state.sessions`) to one allowed to control
    // other users' sessions, as every caller is here; and every SyncPlay group (`state.syncPlayGroups`) with its
    // participants' names to anyone. The household gateway is what narrows these to a household.
    if (state.listingAnswer && request.method === 'GET' && (['/users', '/sessions', '/syncplay/list'].includes(route) || /^\/syncplay\/[^/]+$/.test(route))) {
      return send(response, state.listingAnswer.status, state.listingAnswer.body, state.listingAnswer.headers);
    }
    if (request.method === 'GET' && route === '/users') {
      return send(response, 200, Object.entries(state.jellyfinUsers).map(([Id, entry]) => ({ Name: entry.Name, ServerId: 'server', Id, Policy: entry.Policy })));
    }
    const one = /^\/users\/([0-9a-f]{32})$/.exec(route);
    if (request.method === 'GET' && one && state.jellyfinUsers[one[1]]) return send(response, 200, { Name: state.jellyfinUsers[one[1]].Name, ServerId: 'server', Id: one[1], Policy: state.jellyfinUsers[one[1]].Policy });
    if (request.method === 'GET' && route === '/sessions') return send(response, 200, state.sessions);
    if (request.method === 'GET' && route === '/syncplay/list') return send(response, 200, state.syncPlayGroups);
    // Like Jellyfin 10.11, anyone may join any group that exists, by its ID in any form Jellyfin parses.
    const groupKey = (id) => String(id).replace(/[{}-]/g, '').toLowerCase();
    if (request.method === 'POST' && route === '/syncplay/join') {
      return readJson(request).then((body) => {
        const found = state.syncPlayGroups.find((entry) => groupKey(entry.GroupId) === groupKey(body.GroupId));
        if (found) state.syncPlayJoins.push({ userId, groupId: found.GroupId });
        return send(response, 204, undefined);
      });
    }
    const group = /^\/syncplay\/([^/]+)$/.exec(route);
    if (request.method === 'GET' && group) {
      const found = state.syncPlayGroups.find((entry) => groupKey(entry.GroupId) === groupKey(group[1]));
      return found ? send(response, 200, found) : send(response, 404, {});
    }
    const playlist = /^\/playlists\/([0-9a-f]{32})(?:\/(items|users)(?:\/([0-9a-f]{32}))?)?$/.exec(route);
    if (playlist && state.playlists[playlist[1]]) return answerPlaylist(request, response, userId, playlist[1], playlist[2], playlist[3]);
    // Like Jellyfin's streams, playlists, segments, subtitles and downloads, every route of an item here asks only for a
    // signed-in user, not whether they may see the item: the household gateway is what checks that.
    const media = /^\/(?:videos|audio|items|useritems|mediasegments)\/([0-9a-f]{32})\/./.exec(route);
    if (['GET', 'HEAD', 'POST'].includes(request.method) && media) return send(response, 200, { stream: media[1] });
    const parameter = (name) => [...url.searchParams].find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
    if (parameter('userId') !== userId) return send(response, 403, {});
    if (url.pathname === '/Items') {
      const types = (parameter('includeItemTypes') ?? '').split(',');
      const visible = state.items.filter((item) => types.includes(item.Type) && sees(user, item) && (parameter('hasTmdbId') !== 'true' || item.ProviderIds?.Tmdb));
      const start = Number(parameter('startIndex') ?? 0);
      const limit = Number(parameter('limit') ?? 100);
      return send(response, 200, {
        Items: visible.slice(start, start + limit).map((item) => ({ Id: item.Id, Name: item.Name, Type: item.Type, ProviderIds: item.ProviderIds })),
        TotalRecordCount: visible.length,
      });
    }
    const episodes = /^\/Shows\/([0-9a-f]{32})\/Episodes$/.exec(url.pathname);
    if (episodes) {
      const series = state.items.find((item) => item.Id === episodes[1]);
      if (!series || !sees(user, series)) return send(response, 404, {});
      return send(response, 200, {
        Items: state.episodes.filter((episode) => episode.SeriesId === series.Id && sees(user, episode))
          .map((episode) => ({ Id: episode.Id, Type: 'Episode', ParentIndexNumber: episode.ParentIndexNumber })),
      });
    }
    return send(response, 404, {});
  }
  /**
   * Jellyfin 10.11's PlaylistsController on a private playlist, for `callerId`: its items, its update by the body, and
   * reading, changing and removing a share by path. The playlist must be the caller's to see (its owner's or a user's it
   * is shared with); reading another user's share takes the caller's CanEdit, changing a share ownership, removing one
   * ownership or CanEdit. Changing the share of a user who cannot see the playlist yet fails, as in Jellyfin (500).
   */
  async function answerPlaylist(request, response, callerId, id, collection, userId) {
    const entry = state.playlists[id];
    const visible = (who) => entry.owner === who || entry.shares.some((share) => share.UserId === who);
    const editor = (who) => entry.owner === who || entry.shares.some((share) => share.UserId === who && share.CanEdit);
    if (!visible(callerId)) return send(response, 404, 'Playlist not found');
    const action = `${request.method} ${collection ?? ''}${userId ? '/user' : ''}`;
    if (action === 'GET items') return send(response, 200, { Items: entry.items.map((Id) => ({ Id })), TotalRecordCount: entry.items.length });
    if (action === 'POST ') {
      if (!editor(callerId)) return send(response, 403, {});
      const body = await readJson(request);
      if (body.Users) entry.shares = body.Users.map((share) => ({ UserId: share.UserId, CanEdit: share.CanEdit }));
      return send(response, 204, undefined);
    }
    if (action === 'GET users/user') {
      if (entry.owner === callerId) return send(response, 200, { UserId: callerId, CanEdit: true });
      if (!editor(callerId) && userId !== callerId) return send(response, 403, {});
      const share = entry.shares.find((candidate) => candidate.UserId === userId);
      return share ? send(response, 200, share) : send(response, 404, 'User permissions not found');
    }
    if (action === 'POST users/user') {
      if (entry.owner !== callerId) return send(response, 403, {});
      const { CanEdit = false } = await readJson(request);
      if (!visible(userId)) return send(response, 500, 'Error processing request.');
      entry.shares = [...entry.shares.filter((share) => share.UserId !== userId), { UserId: userId, CanEdit }];
      return send(response, 204, undefined);
    }
    if (action === 'DELETE users/user') {
      if (!editor(callerId)) return send(response, 403, {});
      if (!entry.shares.some((share) => share.UserId === userId)) return send(response, 404, 'User permissions not found');
      entry.shares = entry.shares.filter((share) => share.UserId !== userId);
      return send(response, 204, undefined);
    }
    return send(response, 404, {});
  }
  async function administer(request, response, url) {
    const parameter = (name) => [...url.searchParams].find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
    const itemOf = (item) => ({ Id: item.Id, Name: item.Name, Type: item.Type, ProviderIds: item.ProviderIds, ProductionYear: item.ProductionYear, Tags: item.Tags ?? [] });
    if (request.method === 'GET' && url.pathname === '/Users') {
      // `state.adminUsersCalls` counts these; `state.adminUsersGate` (a promise) holds every answer until it settles.
      state.adminUsersCalls = (state.adminUsersCalls ?? 0) + 1;
      state.onAdminUsers?.();
      if (state.adminUsersGate) await state.adminUsersGate;
      if (state.failAdminUsers) return send(response, 500, { message: 'canary failure' });
      return send(response, 200, Object.entries(state.jellyfinUsers).map(([Id, user]) => ({ Id, Name: user.Name, Policy: user.Policy })));
    }
    // `state.adminSessionsAnswer` (`{ status, body }`): Jellyfin's answer to JellyPass's own GET /Sessions, if set.
    if (request.method === 'GET' && url.pathname === '/Sessions') return send(response, state.adminSessionsAnswer?.status ?? 200, state.adminSessionsAnswer?.body ?? state.sessions);
    const listed = /^\/Users\/([0-9a-f]{32})$/.exec(url.pathname);
    if (request.method === 'GET' && listed && state.jellyfinUsers[listed[1]]) return send(response, 200, { Id: listed[1], ...state.jellyfinUsers[listed[1]] });
    if (request.method === 'GET' && url.pathname === '/Items' && !parameter('userId')) {
      const types = (parameter('includeItemTypes') ?? '').split(',');
      const ids = parameter('ids')?.split(',');
      const term = parameter('searchTerm')?.toLowerCase();
      const all = state.items.filter((item) => types.includes(item.Type) && (!ids || ids.includes(item.Id))
        && (parameter('hasTmdbId') !== 'true' || item.ProviderIds?.Tmdb) && (!term || item.Name.toLowerCase().includes(term)));
      state.onAdminRead?.(url.pathname, url);
      const start = Number(parameter('startIndex') ?? 0);
      return send(response, 200, { Items: all.slice(start, start + Number(parameter('limit') ?? 100)).map(itemOf) });
    }
    const episodes = /^\/Shows\/([0-9a-f]{32})\/Episodes$/.exec(url.pathname);
    if (request.method === 'GET' && episodes) {
      const answer = state.episodes.filter((episode) => episode.SeriesId === episodes[1]);
      state.onAdminRead?.(url.pathname);
      return send(response, 200, { Items: answer.map((episode) => ({ Id: episode.Id, Type: 'Episode', ParentIndexNumber: episode.ParentIndexNumber })) });
    }
    const item = /^\/Users\/[0-9a-f]{32}\/Items\/([0-9a-f]{32})$/.exec(url.pathname);
    if (request.method === 'GET' && item) {
      const found = state.items.find((entry) => entry.Id === item[1]);
      return found ? send(response, 200, itemOf(found)) : send(response, 404, {});
    }
    if (request.method === 'GET' && /^\/Items\/[0-9a-f]{32}\/LocalTrailers$/.test(url.pathname)) return send(response, 200, []);
    // Jellyfin's devices (`state.devices`, as its admin GET /Devices lists them), and deleting one (DELETE /Devices?id=),
    // which signs out every session of that DeviceId: tokens it minted for it, and `state.tokenDevices` (token → DeviceId).
    if (request.method === 'GET' && url.pathname === '/Devices') return send(response, 200, { Items: state.devices ?? [], TotalRecordCount: (state.devices ?? []).length });
    if (request.method === 'DELETE' && url.pathname === '/Devices') {
      const id = url.searchParams.get('id') ?? '';
      (state.deviceDeletes ??= []).push(id);
      if (state.failDeviceDeletes) return send(response, 500, { message: 'canary failure' });
      const known = (state.devices ?? []).some((device) => device.Id === id);
      let revoked = 0;
      for (const entry of minted_) {
        if (!entry.revoked && entry.header.includes(`DeviceId="${id}"`)) {
          entry.revoked = true;
          revoked += 1;
        }
      }
      for (const [token, deviceId] of Object.entries(state.tokenDevices ?? {})) {
        if (deviceId === id) {
          (state.revokedTokens ??= []).push(token);
          revoked += 1;
        }
      }
      if (!known && !revoked) return send(response, 404, {});
      state.devices = (state.devices ?? []).filter((device) => device.Id !== id);
      return send(response, 204);
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const update = /^\/Items\/([0-9a-f]{32})$/.exec(url.pathname);
    if (request.method === 'POST' && update) {
      const found = state.items.find((entry) => entry.Id === update[1]);
      if (!found) return send(response, 404, {});
      found.Tags = body.Tags;
      return send(response, 204);
    }
    const policy = /^\/Users\/([0-9a-f]{32})\/Policy$/.exec(url.pathname);
    if (request.method === 'POST' && url.pathname === '/Users/New') {
      // A new account, as Jellyfin makes one (hidden from its sign-in screen), under the ID the test gives it.
      state.jellyfinUsers[state.createdUserId] = { Name: body.Name, Policy: { BlockedTags: [], IsHidden: true, EnableAllFolders: true } };
      return send(response, 200, { Id: state.createdUserId, ...state.jellyfinUsers[state.createdUserId] });
    }
    // `state.failPolicies`: Jellyfin refuses every policy change.
    if (request.method === 'POST' && policy && state.failPolicies) return send(response, 500, { message: 'canary failure' });
    if (request.method === 'POST' && policy && state.jellyfinUsers[policy[1]]) {
      state.jellyfinUsers[policy[1]].Policy = body;
      return send(response, 204);
    }
    return send(response, 404, {});
  }

  /**
   * Jellyfin web's page, as Jellyfin 10.11 serves it: with validators (and a 304 to a matching If-None-Match), a range
   * when asked for one, gzip when the client accepts it, and the headers in `state.webPage.headers`. `state.webPage`
   * changes it: `body`, `status`, `type`, `headers`, and `gzipAlways` (gzip whatever the client accepts).
   */
  function webPage(request, response) {
    const page = { body: JELLYFIN_WEB_PAGE, status: 200, type: 'text/html; charset=utf-8', ...state.webPage };
    const headers = { 'Content-Type': page.type, ETag: '"jellyfin-web-etag"', 'Last-Modified': 'Tue, 21 Oct 2025 10:00:00 GMT', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache', ...page.headers };
    if (page.status !== 200) return response.writeHead(page.status, headers).end(page.body);
    if (request.headers['if-none-match'] === '"jellyfin-web-etag"') return response.writeHead(304, headers).end();
    let body = Buffer.from(page.body);
    if (request.headers.range) return response.writeHead(206, { ...headers, 'Content-Range': `bytes 0-9/${body.length}`, 'Content-Length': 10 }).end(request.method === 'HEAD' ? undefined : body.subarray(0, 10));
    if (page.gzipAlways || /\bgzip\b/.test(request.headers['accept-encoding'] ?? '')) {
      body = gzipSync(body);
      headers['Content-Encoding'] = 'gzip';
    }
    response.writeHead(200, { ...headers, 'Content-Length': body.length });
    response.end(request.method === 'HEAD' ? undefined : body);
  }

  await listen(server);
  // `state.holdOwn(request)`, when set, may return a promise that holds one of JellyPass's own calls (not a relayed one)
  // until it settles.
  const answerRequest = server.listeners('request')[0];
  server.removeAllListeners('request');
  server.on('request', (request, response) => {
    const held = request.headers['x-forwarded-host'] ? undefined : state.holdOwn?.(request);
    if (held) void held.then(() => answerRequest(request, response));
    else answerRequest(request, response);
  });
  // `state.acceptWebSockets` (set before it starts): an upgrade is answered 101 and kept open (in `webSockets`) until the
  // test or JellyPass ends it. Without it an upgrade is answered as before.
  const webSockets = [];
  if (state.acceptWebSockets) server.on('upgrade', (request, socket) => {
    webSockets.push({ url: request.url, headers: request.headers, socket });
    socket.on('error', () => undefined);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: test\r\n\r\n');
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    /** The WebSockets it accepted (with `state.acceptWebSockets`). */
    webSockets,
    /** Every sign-in this Jellyfin granted: token, user and the Authorization header it came with. */
    signIns: minted_,
    /** Every sign-in Jellyfin was asked for, granted or not: the name and password it was sent, and the Authorization header. */
    signInAttempts: attempts_,
    /** The tokens signed out at Jellyfin. */
    logouts,
    state,
    set down(value) { down = value; },
    close: () => {
      for (const { socket } of webSockets) socket.destroy();
      return close(server);
    },
  };
}

/**
 * The `Token` of a `MediaBrowser ...` header as Jellyfin 10.11 reads it (AuthorizationContext.GetParts): commas inside
 * quotes are part of a value, the last `Token` given wins, and its value is URL-decoded with `+` as a space.
 */
function authorizationToken(header) {
  const match = /^(?:mediabrowser|emby) (.*)$/is.exec(header);
  if (!match) return undefined;
  const fields = [...match[1].matchAll(/\s*([^=,"]*?)\s*=\s*("[^"]*"|[^,]*)\s*(?:,|$)/g)];
  const value = fields.filter(([, key]) => key === 'Token').at(-1)?.[2].replace(/^"|"$/g, '');
  return value ? decodeURIComponent(value.replace(/\+/g, ' ')) : undefined;
}

/**
 * The route Jellyfin 10.11 takes a path to: percent-decoded but for `%2F`, in any case, without trailing slashes and
 * without the legacy `/emby` or `/mediabrowser` prefix it strips before routing.
 */
/** Jellyfin web 10.11's page, shortened: what matters is its `</head>`, its own scripts and stylesheet. */
export const JELLYFIN_WEB_PAGE = '<!DOCTYPE html><html class="preload"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Jellyfin</title><link href="main.jellyfin.f725276386e5b19afe0c.css" rel="stylesheet"></head><body dir="ltr"><div class="backdropContainer"></div><div class="mainAnimatedPages skinBody"></div><script defer="defer" src="main.jellyfin.bundle.js?2a5c7a9e8f0b7b8d1b6e"></script></body></html>';
/** Other files of Jellyfin web's, which are never changed. */
const WEB_FILES = {
  '/web/main.jellyfin.bundle.js': { type: 'application/javascript', body: 'window.jellyfinWeb = true;</head>' },
  '/web/other.html': { type: 'text/html; charset=utf-8', body: '<html><head></head><body>other</body></html>' },
};

function routePath(pathname) {
  return decodeURIComponent(pathname.replace(/%2f/gi, '%252F')).toLowerCase().replace(/\/+$/, '').replace(/^\/(?:emby|mediabrowser)(?=\/)/, '');
}

/** Every token a request carries, as Jellyfin reads them: `Token` in either authorization header, `X-Emby-Token`, `X-MediaBrowser-Token`, and the token query parameters in any case. */
function tokensOf(request, url) {
  const tokens = [];
  for (const name of ['authorization', 'x-emby-authorization']) {
    const token = authorizationToken(request.headers[name] ?? '');
    if (token) tokens.push(token);
  }
  for (const name of ['x-emby-token', 'x-mediabrowser-token']) if (request.headers[name]) tokens.push(request.headers[name]);
  for (const [key, value] of url.searchParams) if (['api_key', 'apikey', 'access_token'].includes(key.toLowerCase())) tokens.push(value);
  return tokens;
}

function sees(user, item) {
  const blocked = (item.Tags ?? []).some((tag) => user.Policy.BlockedTags?.some((blockedTag) => blockedTag.toLowerCase() === tag.toLowerCase()));
  const library = !item.library || user.Policy.EnableAllFolders || user.Policy.EnabledFolders?.includes(item.library);
  const rating = user.Policy.MaxParentalRating === undefined || (item.ParentalRating ?? 0) <= user.Policy.MaxParentalRating;
  return !blocked && library && rating;
}

/**
 * Starts the whole app for `state`: fake TMDB, Seerr and Jellyfin and a JellyPass server with households A (Alice, Ann)
 * and B (Bob). Pass `app: false` to start JellyPass without the app API (and so without the household limit),
 * `seerr: { url, apiKey }` to use a real Seerr instead of the fake, `households` to replace the two households,
 * `stateFile` to start the store from that state, `trustedProxies` to trust `X-Forwarded-For` from them, `now`,
 * `libraryTtlMs`, `titleTtlMs` or `blocklistTtlMs` to set the app's clock and cache lifetimes, `catalogueLimits` to
 * set its share of TMDB calls (by default high enough that tests not about it never wait for one), `reconcile` to apply
 * the world's grants to Jellyfin first, `recordDelayMs` to delay "Get this" records (none by default),
 * `requests: false` to serve no "Get this", `loginFailureDelayMs` for the least time a refused household sign-in
 * takes (default 0, so tests not about it never wait), `loginTimeoutMs` for how long a sign-in waits for Jellyfin,
 * `addresses` for the address map (household → `{ origin, aliases }`), `kids` for Kids mode, and `memberWebhook` for
 * LEGACY_WEBHOOK_ON_MEMBER_PORT, `tvEnvHouseholds` for TV_ADDON_HOUSEHOLDS, `getThisLimits` for the "Get this" budgets, `getThisDailyLimit` for a
 * member's cap in 24 hours. The member listener is at `port`, the admin listener at `adminPort`.
 */
export async function startApp(t, state = world(), options = {}) {
  const seerr = options.seerr ? { ...options.seerr, close: async () => undefined } : await createFakeSeerr(state);
  const tmdb = await createFakeTmdb(state);
  // `jellyfin`: another app's fake Jellyfin, to restart against the same Jellyfin (it stays that app's to close).
  const jellyfin = options.jellyfin ?? await createFakeJellyfinForApp(state);
  let server;
  let adminServer;
  // Registered before the state file's directory is made, so it runs before that directory is removed (t.after hooks
  // run in the order they were registered; see makeTempDir): a branch still in flight when the test ends can reach the
  // fake Seerr until it is closed, and its request must find the state file there to be checked against.
  t.after(async () => {
    server?.closeAllConnections();
    adminServer?.closeAllConnections();
    await Promise.all([server && close(server), adminServer && close(adminServer), seerr.close(), tmdb.close(), options.jellyfin ? undefined : jellyfin.close()]);
    // Checked for every test: a request sent before its intent was on disk fails it (see intentOnDisk).
    if (seerr.violations?.includes(UNSAVED_INTENT)) throw new Error(UNSAVED_INTENT);
  });
  const stateFile = path.join(await makeTempDir(t, 'jfa-app-'), 'grants.json');
  if (options.stateFile) await writeFile(stateFile, JSON.stringify(options.stateFile));
  if (!options.seerr) seerr.onRequest = intentOnDisk(stateFile);
  const store = new GrantStore(stateFile, { limitHouseholds: options.app !== false, ...(options.tvEnvHouseholds ? { tvAddonHouseholds: options.tvEnvHouseholds } : {}) });
  await store.load();
  for (const household of options.households ?? HOUSEHOLDS) await store.upsertGroup(household);
  // The address map, by household: `{ origin, aliases }` (the legacy jelly-<household>.example.test addresses stay on).
  // `tvEnvHouseholds` (the deprecated TV_ADDON_HOUSEHOLDS, `all` for `*`) decides the TV switches instead of `tvHouseholds`; `tvHouseholds: null` keeps the stored switches.
  if (options.tvAddon && !options.tvEnvHouseholds && options.tvHouseholds !== null) {
    const selected = new Set(options.tvHouseholds ?? ['grove']);
    for (const group of store.listGroups()) await store.setHouseholdFeatures(group.id, { appEnabled: true, tvAddonEnabled: selected.has(group.id) });
  }
  for (const [householdId, entry] of Object.entries(options.addresses ?? {})) await store.setHouseholdAddresses(householdId, entry);
  for (const grant of state.grants ?? []) {
    if (grant.request) await store.grant(grant.request);
    if (grant.manual) await store.setManualAccess(grant.manual);
  }
  const admin = new SeerrClient(seerr.url, seerr.apiKey ?? 'seerr-key');
  const jellyfinClient = new JellyfinClient(jellyfin.url, 'jellyfin-key');
  const service = new AccessService(jellyfinClient, store, undefined, admin);
  // Grants applied to Jellyfin (tags and blocked tags), as a running JellyPass would have them.
  if (options.reconcile) await service.reconcileAll();
  // Background work, tracked so a test can wait for it to settle.
  const tasks = new BackgroundTasks();
  const running = new Set();
  const background = {
    get signal() { return tasks.signal; },
    run(task) {
      const started = tasks.run(task);
      if (started) {
        running.add(started);
        started.finally(() => running.delete(started));
      }
      return started;
    },
    stop: () => tasks.stop(),
    async settled() {
      while (running.size > 0) await Promise.all([...running]);
    },
  };
  const members = new SeerrUserMap(admin);
  const requests = new HouseholdRequests({
    store,
    jellyfin: jellyfinClient,
    seerr: admin,
    members,
    joins: service,
    background,
    record: (result) => service.recordGetThis(result),
    recordBranch: (branch) => service.recordGetThisBranch(branch),
    ...(options.now ? { now: options.now } : {}),
    recordDelayMs: options.recordDelayMs ?? 0,
    ...(options.getThisDailyLimit !== undefined ? { dailyLimitPerUser: options.getThisDailyLimit } : {}),
  });
  // Kids mode (`kids: true`), managed through the admin listener's /v1/groups/{id}/kids.
  // `kids` may also be KidsAdmin's options (such as `administratorsTtlMs`).
  const kids = options.kids ? new KidsAdmin({ store, jellyfin: jellyfinClient, ...(typeof options.kids === 'object' ? options.kids : {}) }) : undefined;
  const servers = makeServers(service, { webhook: 'webhook-secret', admin: 'admin-secret' }, undefined, {
    background,
    // Household sign-in is off for every household unless a test turns it on; cheap scrypt here. `householdLogin: false`
    // leaves it out, as main had it.
    ...(options.householdLogin === false ? {} : { householdLogin: { store, scrypt: { N: 1024, r: 8, p: 1, keyLength: 32 }, ...options.householdLogin } }),
    ...(kids ? { kids } : {}),
    ...(options.trustedProxies ? { trustedProxies: options.trustedProxies } : {}),
    ...(options.memberWebhook ? { memberWebhook: true } : {}),
    ...(options.jellyfinVersion ? { jellyfinVersion: options.jellyfinVersion } : {}),
    // `householdGateway: false`: HOUSEHOLD_GATEWAY_ENABLED=false, the admin listener alone.
    ...(options.householdGateway === false ? {} : { householdGateway: { jellyfinUrl: jellyfin.url, domain: 'example.test', hostPrefix: options.hostPrefix ?? 'jelly-', loginFailureDelayMs: options.loginFailureDelayMs ?? 0, ...options.gateway, ...(options.pluginRoutes ? { additionalPluginRoutes: options.pluginRoutes } : {}), ...(options.loginTimeoutMs ? { loginTimeoutMs: options.loginTimeoutMs } : {}), ...(options.signOutTimeoutMs ? { signOutTimeoutMs: options.signOutTimeoutMs } : {}), ...(options.tvAddon ? { tvAddon: options.tvAddon } : {}) } }),
    ...(options.seerrPermissions === false ? {} : { seerrPermissions: new SeerrPermissions({ seerr: admin, users: () => service.listUsers() }) }),
    ...(options.requests === false ? {} : {
      titleHolds: requests,
      adminRequests: new AdminRequests({ store, seerr: admin, jellyfin: jellyfinClient, service, requests, ...(options.now ? { now: options.now } : {}) }),
    }),
    ...(options.app === false ? {} : {
      householdApp: {
        catalogue: new TmdbClient(TMDB_KEY, { baseUrl: tmdb.url, ...(options.now ? { now: options.now } : {}) }),
        blocklist: admin,
        members,
        ...(options.requests === false ? {} : { requests }),
        ...(options.now ? { now: options.now } : {}),
        ...(options.libraryTtlMs !== undefined ? { libraryTtlMs: options.libraryTtlMs } : {}),
        ...(options.titleTtlMs !== undefined ? { titleTtlMs: options.titleTtlMs } : {}),
        ...(options.blocklistTtlMs !== undefined ? { blocklistTtlMs: options.blocklistTtlMs } : {}),
        catalogueLimits: options.catalogueLimits ?? { perSecond: 1000, burst: 1000 },
        ...(options.signOutLimits ? { signOutLimits: options.signOutLimits } : {}),
        ...(options.getThisLimits ? { getThisLimits: options.getThisLimits } : {}),
        ...(options.originLookupLimits ? { originLookupLimits: options.originLookupLimits } : {}),
      },
    }),
  });
  server = servers.member;
  adminServer = servers.admin;
  t.after(() => servers.householdLogin?.close());
  await servers.householdLogin?.ready;
  await Promise.all([server && listen(server), listen(adminServer)]);
  const port = server?.address().port;
  const adminPort = adminServer.address().port;
  // The admin host's requests reach the admin listener, every other host's the member listener, as behind a proxy that
  // routes the admin site's own name to the admin port.
  const portFor = (host) => (host === ADMIN_HOST ? adminPort : port);
  return {
    /** The member listener's port. */
    port,
    /** The admin listener's port. */
    adminPort,
    /** The member and admin listeners themselves, to watch their own end of a connection. */
    server,
    adminServer,
    /** The port a request for `host` reaches: the admin listener for ADMIN_HOST, the member listener for any other. */
    portFor,
    seerr,
    tmdb,
    jellyfin,
    store,
    /** The state file the store writes, to start another app from. */
    stateFile,
    members,
    service,
    requests,
    background,
    /** Kids mode, with `kids: true`. */
    kids,
    /** Household sign-in. */
    householdLogin: servers.householdLogin,
    /** TV pairing, with household sign-in and `tvAddon`. */
    householdPairing: servers.householdPairing,
    /** GET `pathname` on `host` as `user` (a Jellyfin ID, or null for no credentials, or a header object). */
    get: (pathname, { host = HOST_A, user = ALICE, headers } = {}) => get(portFor(host), pathname, {
      Host: host,
      ...(user ? { Authorization: authorization(user) } : {}),
      ...headers,
    }),
    /** HEAD `pathname`, like {@link get}. */
    head: (pathname, { host = HOST_A, user = ALICE, headers } = {}) => get(portFor(host), pathname, {
      Host: host,
      ...(user ? { Authorization: authorization(user) } : {}),
      ...headers,
    }, { method: 'HEAD' }),
    /**
     * POST `body` (a string or an object sent as JSON; undefined for none) to `pathname`, like {@link get}; `method` sends
     * it with another method (DELETE).
     */
    post: (pathname, body, { host = HOST_A, user = ALICE, headers, method = 'POST' } = {}) => get(portFor(host), pathname, {
      Host: host,
      ...(user ? { Authorization: authorization(user) } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      // Node sends a DELETE's body neither chunked nor with a length unless told its length.
      ...(body !== undefined && method !== 'POST' ? { 'Content-Length': Buffer.byteLength(typeof body === 'string' ? body : JSON.stringify(body)) } : {}),
      ...headers,
    }, { method, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) }),
    /** A Seerr MEDIA_AVAILABLE webhook for an HD request whose item Jellyfin now has. */
    webhook: (payload) => get(adminPort, '/webhooks/seerr', {
      Host: ADMIN_HOST,
      Authorization: 'Bearer webhook-secret',
      'Content-Type': 'application/json',
    }, { method: 'POST', body: JSON.stringify(payload) }),
  };
}

/** The raw answer: status, headers and body bytes. */
export function get(port, pathname, headers, { method = 'GET', body } = {}) {
  return call(port, pathname, { method, headers, body });
}

/** POST a JSON body. */
export function post(port, pathname, headers, body) {
  return call(port, pathname, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
}

function call(port, pathname, { method = 'GET', headers, body }) {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ hostname: '127.0.0.1', port, path: pathname, method, headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const body = Buffer.concat(chunks);
        resolve({
          status: response.statusCode,
          headers: response.headers,
          rawHeaders: response.rawHeaders,
          body,
          text: body.toString('utf8'),
          json: () => JSON.parse(body.toString('utf8')),
        });
      });
    });
    request.once('error', reject);
    request.end(body);
  });
}

function readJson(request) {
  return new Promise((resolve) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolve({});
      }
    });
  });
}

/** lodash's merge, as Seerr's settings use it: plain objects merged key by key, anything else replaced. */
function deepMerge(target, source) {
  const merged = { ...target };
  for (const [key, value] of Object.entries(source ?? {})) {
    const plain = (entry) => entry && typeof entry === 'object' && !Array.isArray(entry);
    merged[key] = plain(value) && plain(target?.[key]) ? deepMerge(target[key], value) : value;
  }
  return merged;
}

function send(response, status, value, headers = {}) {
  if (status === 204) return response.writeHead(204, headers).end();
  const encoded = value === undefined ? '' : JSON.stringify(value);
  response.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(encoded), ...headers });
  response.end(encoded);
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}

function close(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

/**
 * `request` written to `server` by a client that keeps its own end open after the server's answer (allowHalfOpen), and
 * whether the server then closed its socket for the connection within a second.
 */
export function halfOpen(server, request) {
  return new Promise((resolve, reject) => {
    const serverClosed = new Promise((settle) => {
      server.once('connection', (serverSocket) => {
        const timer = setTimeout(() => settle(false), 1_000);
        serverSocket.once('close', () => { clearTimeout(timer); settle(true); });
      });
    });
    const client = connect({ port: server.address().port, host: '127.0.0.1', allowHalfOpen: true });
    let answer = '';
    client.once('connect', () => client.write(request));
    client.on('data', (chunk) => { answer += chunk.toString('utf8'); });
    client.once('error', (error) => (error.code === 'ECONNRESET' ? undefined : reject(error)));
    // The answer is whole once the server has ended its side (or reset it); the client's side stays open until the verdict.
    const ended = new Promise((settle) => { client.once('end', settle); client.once('close', settle); });
    void Promise.all([serverClosed, ended]).then(([closed]) => {
      client.destroy();
      resolve({ answer, closed });
    });
  });
}
