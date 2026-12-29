import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import http, { type IncomingHttpHeaders, type IncomingMessage, type RequestOptions, type ServerResponse } from 'node:http';
import https from 'node:https';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { householdRouteAllowed, parseAdditionalPluginRoutes, historicallyRefusedPluginRoute } from './gateway-route-policy.js';
import { JellyfinMessages, withoutManagedTags } from './managed-tags.js';
import type { HouseholdAppHandler, JellyfinCaller } from './app-api.js';
import { NEVER_STORE, type AppAssets } from './app-assets.js';
import { ClientIpResolver, clientNetwork, normaliseIp } from './client-ip.js';
import { DEFAULT_WS_IDLE_TIMEOUT_MS, DEFAULT_WS_UPSTREAM_IDLE_TIMEOUT_MS, type LogLevel } from './config.js';
import { JellyfinError } from './jellyfin.js';
import { strongIfNoneMatch, writeStreamedHead, writeWhole } from './html-response.js';
import type { KidsRefusalPath, SeenDevice } from './kids-admin.js';
import { authorizationFieldList, authorizationFields, deviceKey, kidsScope, requestDeviceIds, urlDecode, type KidsScope } from './kids-scope.js';
import { isSameOriginRequest } from './auth.js';
import {
  browserLabel, deviceCookie, deviceSecrets, DEVICE_COOKIE, DEVICE_HEADER, expiredDeviceCookie, secretHash, secretInTarget, StateNotSavedError,
  tokenHash, unlockNetwork, type Admission, type HouseholdLogin, type LoginGrant,
} from './household-login.js';
import { LOGIN_PAGE_PATH, serveLoginPage, servePairPage } from './household-login-page.js';
import type { HouseholdPairing } from './household-pairing.js';
import { AttemptCounter, KnownNetworks, WaitingPlaces } from './rate-limit.js';
import type { TvAssets } from './tv-assets.js';
import { applyPairingCors, applyTvCors, corsFamily, isPairingCorsRoute } from './tv-cors.js';
import type { JellyfinSession } from './types.js';
import { errorMetadata } from './upstream-error.js';
import { redirectRefusal } from './upstream-redirect.js';

const PUBLIC_USERS_PATH = '/users/public';
const BRANDING_CONFIGURATION_PATH = '/branding/configuration';
const QUICK_CONNECT_ENABLED_PATH = '/quickconnect/enabled';
/** Quick Connect: every route under it, and the sign-in it ends in, which Jellyfin does not scope to a household. */
const QUICK_CONNECT_PATH = '/quickconnect';
const AUTHENTICATE_WITH_QUICK_CONNECT_PATH = '/users/authenticatewithquickconnect';
const AUTHENTICATE_BY_NAME_PATH = '/users/authenticatebyname';
/** Jellyfin's obsolete sign-in by user ID and password, still routed in 10.11 and, like AuthenticateByName, not scoped to a household. */
const AUTHENTICATE_BY_ID_ROUTE = /^\/users\/([^/]+)\/authenticate$/;
const LOGOUT_PATH = '/sessions/logout';
const FORGOT_PASSWORD_PATHS = new Set(['/users/forgotpassword', '/users/forgotpassword/pin']);
const MAX_TRANSFORMED_JSON_BYTES = 2 * 1024 * 1024;
/**
 * The {@link jellyfinRoute}s Jellyfin answers with the tags in use in a library. 10.11 lists those of titles the caller is
 * blocked from too (`/Items/Filters`); 12 does not, but lists JellyPass's own tags for the titles they may see. Anywhere
 * else a tag comes only with its own item, which the caller can already see.
 */
const TAG_LIST_ROUTES = new Set(['/items/filters', '/items/filters2']);
/** What the Jellyfin Enhanced plugin's script loads first (a {@link jellyfinRoute}). */
const ENHANCED_BOOTSTRAP_ROUTE = '/jellyfinenhanced/bootstrap';
/**
 * What the profile picker is told of a user, who need not be signed in to ask: enough to show the profile, its picture
 * and whether to ask for a password (the three HasPassword fields are required of 10.11's user object).
 */
const PUBLIC_USER_FIELDS = new Set([
  'Id', 'Name', 'ServerId', 'ServerName', 'PrimaryImageTag', 'PrimaryImageAspectRatio',
  'HasPassword', 'HasConfiguredPassword', 'HasConfiguredEasyPassword',
]);
const MAX_LOGIN_BODY_BYTES = 8 * 1024;
const LOGIN_ATTEMPT_WINDOW_MS = 5 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 20;
const MAX_LOGIN_CLIENTS = 10_000;
/** Failed sign-ins for one name are counted for this long, by name and by name and client (at most this many of each). */
const LOGIN_NAME_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_NAMES = 10_000;
/** Failures for one name from other clients before a sign-in for it starts to wait (as for the administrator sign-in). */
const LOGIN_NAME_FAILURES_BEFORE_DELAY = 5;
const DEFAULT_LOGIN_NAME_DELAY_STEP_MS = 250;
const DEFAULT_LOGIN_NAME_DELAY_MAX_MS = 5000;
/** Most sign-ins waiting at once because their name failed often: for one name of a household, and in all. */
const MAX_WAITING_LOGINS_PER_NAME = 16;
const MAX_WAITING_LOGINS = 256;
/** For how long, and how many of, the networks a household's members were seen on are known: sign-ins there never wait. */
const KNOWN_NETWORK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_KNOWN_NETWORKS = 64;
/** Most characters of a name kept to count it by. */
const MAX_LOGIN_NAME_KEY = 256;
/** Largest answer to a household sign-in read from Jellyfin, in bytes. */
const MAX_LOGIN_RESPONSE_BYTES = 1024 * 1024;
/** How long Jellyfin's user list, which household sign-in checks names against, is reused. */
const LOGIN_USERS_TTL_MS = 10_000;
/** How long the Jellyfin user a request's credentials belong to (or that Jellyfin rejects them) is reused. */
const TOKEN_OWNER_TTL_MS = 60_000;
/** Most credentials whose Jellyfin user is kept at once; the oldest go first. */
const MAX_TOKEN_OWNERS = 10_000;
/** The fixed answer to a request whose token is not a member's of the household, whether or not Jellyfin knows it. */
const NOT_A_MEMBER = { error: 'unauthorized' };
/** The least time a refused household sign-in takes, so its timing does not tell why it was refused. */
const DEFAULT_LOGIN_FAILURE_DELAY_MS = 1000;
/** How long a household sign-in waits for Jellyfin's answer before it counts as no answer. */
const DEFAULT_LOGIN_TIMEOUT_MS = 15_000;
/** How long a sign-out (POST /Sessions/Logout) may take at Jellyfin in all, whether or not its client is still there. */
const DEFAULT_SIGN_OUT_TIMEOUT_MS = 15_000;
/** The client metadata Jellyfin requires of every sign-in: without any of it Jellyfin refuses with a 400. */
const LOGIN_CLIENT_FIELDS = ['client', 'device', 'deviceid', 'version'];
const APP_PATH = '/jellypass/app';
/** Household sign-in's page and API (see household-login.ts); never relayed to Jellyfin. */
const HOUSEHOLD_LOGIN_PATH = '/jellypass/household';
/** The one answer to every request household sign-in refuses. */
const SIGN_IN_REQUIRED = { error: 'household_sign_in_required' };
/** On a household that requires household sign-in, the profile list says so (for the household app). */
const SIGN_IN_HEADER = 'X-JellyPass-Household-Sign-In';
/** What jellyfin-web 12 sends as its token before anyone signs in: no token at all. */
const TOKEN_PLACEHOLDERS = new Set(['null', 'undefined']);
/** Largest household sign-in request body, in bytes. */
const MAX_UNLOCK_BODY_BYTES = 4 * 1024;
/** TV pairing's routes (see #pairingRoute), and their largest request body, in bytes. */
const PAIRINGS_PATH = `${HOUSEHOLD_LOGIN_PATH}/v1/pairings`;
const MAX_PAIRING_BODY_BYTES = 1024;
const MAX_CODE_INPUT = 64;
/** The TV add-on's files, on a household host it is on for (see docs/tv-addon.md). */
const TV_PATH = '/jellypass/tv';
/** The routes Jellyfin answers with Jellyfin web's page: `/web/` (the trailing slash is not part of a route) and `/web/index.html`. */
const WEB_PAGE_ROUTES = new Set(['/web', '/web/index.html']);
/** Largest Jellyfin web page the TV add-on is added to, in bytes; a larger one is relayed as it is. */
const MAX_WEB_PAGE_BYTES = 1024 * 1024;
/**
 * Request headers not sent to Jellyfin for an answer that is changed before it is relayed (its web page when the TV
 * add-on is added to it, or JSON): it must come back whole (no range), unencoded and fresh (a 304 would leave the client
 * on a copy that was never changed).
 */
const CHANGED_ANSWER_DROPPED_REQUEST_HEADERS = ['accept-encoding', 'range', 'if-range', 'if-none-match', 'if-modified-since', 'if-match', 'if-unmodified-since'];
/** Jellyfin's answer headers that no longer describe the page once the tag is added to it. */
const WEB_PAGE_DROPPED_RESPONSE_HEADERS = ['content-length', 'transfer-encoding', 'etag', 'last-modified', 'content-md5', 'digest', 'accept-ranges', 'cache-control', 'expires', 'pragma', 'age'];
/** Largest Jellyfin answer read for the household app with the caller's own credentials, in bytes. */
const MAX_CALLER_JSON_BYTES = 16 * 1024 * 1024;
const TCP_KEEPALIVE_INITIAL_DELAY_MS = 60_000;
/** How long a WebSocket peer gets to answer our FIN during shutdown before its socket is destroyed. */
const WS_SHUTDOWN_GRACE_MS = 250;
// Manual login stays: it is how a hidden member (left off the picker, as Jellyfin's "hidden" asks) signs in by name.
const HOUSEHOLD_LOGIN_CSS = `
/* JellyPass household profile picker */
#loginPage .btnQuick,
#loginPage .btnForgotPassword,
#loginPage .btnSelectServer,
#loginPage .loginDisclaimerContainer {
  display: none !important;
}
#loginPage .visualLoginForm {
  margin-inline: auto;
  max-width: 72rem;
}
#loginPage .visualLoginForm > h1 {
  color: #ffffff;
  font-weight: 600;
}
`;

export interface HouseholdGatewayOptions {
  jellyfinUrl: string;
  additionalPluginRoutes?: string[];
  memberIds: (householdId: string) => string[] | undefined;
  isPasswordless?: (userId: string) => boolean;
  /**
   * Every Jellyfin user as Jellyfin's admin API lists them, hidden ones included: household sign-in finds the member a
   * name belongs to in it. Without it every household sign-in is refused.
   */
  users?: () => Promise<Array<{ Id: string; Name: string }>>;
  /**
   * Makes sure a member (one of `users`) is blocked from other households' titles, before a sign-in gives them their
   * token; one it rejects for is not signed in.
   */
  protectMember?: (user: { Id: string; Name: string }) => Promise<void>;
  /**
   * Every session Jellyfin has now, whoever's: remote control finds the session it is for in it. Without it every
   * remote-control request is refused.
   */
  sessions?: () => Promise<JellyfinSession[]>;
  /** The least time a refused household sign-in takes, in milliseconds (default DEFAULT_LOGIN_FAILURE_DELAY_MS). */
  loginFailureDelayMs?: number;
  /**
   * The first added wait, in milliseconds, before a sign-in for a name that has failed often from other clients (default
   * DEFAULT_LOGIN_NAME_DELAY_STEP_MS); it doubles with each further failure, up to {@link loginNameDelayMaxMs}.
   */
  loginNameDelayStepMs?: number;
  /** The longest such wait, in milliseconds (default DEFAULT_LOGIN_NAME_DELAY_MAX_MS). */
  loginNameDelayMaxMs?: number;
  /** How long a household sign-in waits for Jellyfin, in milliseconds (default DEFAULT_LOGIN_TIMEOUT_MS). */
  loginTimeoutMs?: number;
  /** How long a sign-out may take at Jellyfin in all, in milliseconds (default DEFAULT_SIGN_OUT_TIMEOUT_MS). */
  signOutTimeoutMs?: number;
  /** Close an upgraded connection after this long with no bytes in either direction; 0 disables. */
  webSocketIdleTimeoutMs?: number;
  /** Close an upgraded connection after this long with no bytes from Jellyfin, even if the client keeps talking; 0 disables. */
  webSocketUpstreamIdleTimeoutMs?: number;
  logLevel?: LogLevel;
  /** Reverse proxies trusted to report the client address in X-Forwarded-For; empty uses the TCP peer. */
  trustedProxies?: string[];
  /**
   * The household app API at /jellypass/app/v1/*. Without it every /jellypass/app path answers a fixed 404 and is never
   * proxied to Jellyfin.
   */
  app?: HouseholdAppHandler;
  /** The app's own files at /jellypass/app/ (the page, script, styles, manifest, service worker). Only served with `app`. */
  appAssets?: AppAssets;
  /**
   * The TV add-on (docs/tv-addon.md), on the household hosts `enabled` says: their Jellyfin web page (`/web/`,
   * `/web/index.html`) gets one `<script>` for it, and /jellypass/tv/* serves its files. Every other household host,
   * and every other path, is answered exactly as without it.
   */
  tvAddon?: { enabled: (householdId: string) => boolean; assets: TvAssets };
  /**
   * Kids mode (see kids-scope.ts and kids-admin.ts): the scope of each request from the DeviceIds it carries, where every
   * membership check but sign-out's uses the scope's members; the devices each household's address sees; and the
   * refusals Kids mode makes. Without it every request is scoped to every member, as before Kids mode existed.
   */
  kids?: {
    scope(householdId: string, memberIds: readonly string[], deviceIds: readonly string[]): Promise<KidsScope>;
    /** The scope as it is now, without waiting (see KidsAdmin.scopeNow). */
    scopeNow(householdId: string, memberIds: readonly string[], deviceIds: readonly string[]): KidsScope;
    seen(householdId: string, device: SeenDevice): void;
    refused(path: KidsRefusalPath): void;
  };
  /**
   * Household sign-in (household-login.ts): its page and API at /jellypass/household on every household address and,
   * for a household that requires it, the check in front of everything else (see HouseholdGateway.#admit). Without it
   * /jellypass/household answers 404 and nothing is checked.
   */
  householdLogin?: HouseholdLogin;
  /**
   * TV pairing (household-pairing.ts), with household sign-in and the TV add-on: its routes under
   * /jellypass/household/v1/pairings and its page at /jellypass/household/pair, where pairing is available. Everywhere
   * else (and without it) they answer exactly as before pairing existed.
   */
  householdPairing?: HouseholdPairing;
}

/** What household sign-in let a request in on (see HouseholdGateway.#admit). */
interface Gate {
  /** The household requires household sign-in. */
  required: boolean;
  /** The live device session the request's device secret, or its recorded token, names. */
  sessionId?: string | undefined;
  /** The recorded token that alone named the session (no device secret did): checked again when a sign-in commits. */
  viaToken?: string | undefined;
  /** The registered connection (see Connections), if household sign-in is configured. */
  admission?: Admission | undefined;
  /** A profile sign-out's token, ended here before it is relayed: resolves false when that ending could not be saved. */
  signedOut?: Promise<boolean> | undefined;
}

/** Jellyfin's whole answer, as read by {@link HouseholdGateway.#sendWhole}. */
interface WholeAnswer {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/** A Jellyfin user listing a household host narrows to the household's own members; see HouseholdGateway.#proxyUserList. */
type UserList = 'users' | 'sessions' | 'syncPlayGroups' | 'syncPlayGroup';

interface CurrentUser {
  Id: string;
  Name?: string;
  Policy?: { IsAdministrator?: boolean; IsDisabled?: boolean };
}

/** The Jellyfin credentials a request carries: its authorization headers and token query parameters, nothing else. */
interface JellyfinCredentials {
  headers: Headers;
  query: URLSearchParams;
}

export class HouseholdGateway {
  readonly #additionalPluginRoutes: string[];
  readonly #target: URL;
  readonly #memberIds: HouseholdGatewayOptions['memberIds'];
  readonly #isPasswordless: NonNullable<HouseholdGatewayOptions['isPasswordless']>;
  readonly #users: HouseholdGatewayOptions['users'];
  readonly #sessions: HouseholdGatewayOptions['sessions'];
  readonly #protectMember: HouseholdGatewayOptions['protectMember'];
  readonly #loginFailureDelayMs: number;
  readonly #loginNameDelayStepMs: number;
  readonly #loginNameDelayMaxMs: number;
  readonly #loginTimeoutMs: number;
  readonly #signOutTimeoutMs: number;
  #loginUsers: { list: Promise<Array<{ Id: string; Name: string }>>; expires: number } | undefined;
  /** The Jellyfin user each request's credentials belong to, undefined where Jellyfin rejects them, by credentialKey. */
  readonly #tokenOwners = new Map<string, { owner: Promise<string | undefined>; tokenKeys: string[]; expires: number }>();
  /** The app's verifications at Jellyfin now, with the tokens (hashes) each holds: a sign-out with one of them spoils it. */
  readonly #ownerLookups = new Set<{ tokenKeys: readonly string[]; spoiled: boolean }>();
  readonly #loginAttempts = new AttemptCounter({ windowMs: LOGIN_ATTEMPT_WINDOW_MS, maxKeys: MAX_LOGIN_CLIENTS });
  /** Failed sign-ins by household and name, and by those and the client: what one has of the other's are its own mistypes. */
  readonly #loginNameFailures = new AttemptCounter({ windowMs: LOGIN_NAME_WINDOW_MS, maxKeys: MAX_LOGIN_NAMES });
  readonly #loginNameClientFailures = new AttemptCounter({ windowMs: LOGIN_NAME_WINDOW_MS, maxKeys: MAX_LOGIN_NAMES });
  readonly #waitingLogins = new WaitingPlaces({ perKey: MAX_WAITING_LOGINS_PER_NAME, total: MAX_WAITING_LOGINS });
  /** Where each household's members signed in or used a token on its address. Not kept over a restart: use refills it. */
  readonly #knownNetworks = new KnownNetworks({ perHousehold: MAX_KNOWN_NETWORKS, ttlMs: KNOWN_NETWORK_TTL_MS });
  readonly #app: HouseholdGatewayOptions['app'];
  readonly #appAssets: HouseholdGatewayOptions['appAssets'];
  readonly #tvAddon: HouseholdGatewayOptions['tvAddon'];
  readonly #kids: HouseholdGatewayOptions['kids'];
  readonly #login: HouseholdLogin | undefined;
  readonly #pairing: HouseholdPairing | undefined;
  /** What each request was let in on, so an ended one starts no upstream request (see #requestOptions). */
  readonly #admissions = new WeakMap<IncomingMessage, Admission>();
  /** What strictToken read of each request to a household that requires sign-in: identity and relay read it alone. */
  readonly #presented = new WeakMap<IncomingMessage, Presented>();
  /** Tokens whose logout at Jellyfin is under way (see #revoke and #admit), by hash: how many logouts of each. */
  readonly #loggingOut = new Map<string, number>();
  /** A profile sign-out's release of its token's logout reservation, until handle() is done with it (or its limit). */
  readonly #signingOut = new WeakMap<IncomingMessage, () => void>();
  readonly #webSocketIdleTimeoutMs: number;
  readonly #webSocketUpstreamIdleTimeoutMs: number;
  readonly #debug: boolean;
  readonly #clientIp: ClientIpResolver;
  /** Every upgrade in progress or established, keyed by its client socket, with the function that closes it. */
  readonly #webSockets = new Map<Duplex, () => void>();
  #closing = false;

  public constructor(options: HouseholdGatewayOptions) {
    this.#additionalPluginRoutes = parseAdditionalPluginRoutes(options.additionalPluginRoutes?.join(','));
    this.#target = new URL(options.jellyfinUrl);
    if (this.#target.protocol !== 'http:' && this.#target.protocol !== 'https:') {
      throw new Error('household gateway requires an HTTP(S) Jellyfin URL');
    }
    this.#memberIds = options.memberIds;
    this.#isPasswordless = options.isPasswordless ?? (() => false);
    this.#users = options.users;
    this.#sessions = options.sessions;
    this.#protectMember = options.protectMember;
    this.#loginFailureDelayMs = options.loginFailureDelayMs ?? DEFAULT_LOGIN_FAILURE_DELAY_MS;
    this.#loginNameDelayStepMs = options.loginNameDelayStepMs ?? DEFAULT_LOGIN_NAME_DELAY_STEP_MS;
    this.#loginNameDelayMaxMs = options.loginNameDelayMaxMs ?? DEFAULT_LOGIN_NAME_DELAY_MAX_MS;
    this.#loginTimeoutMs = options.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
    this.#signOutTimeoutMs = options.signOutTimeoutMs ?? DEFAULT_SIGN_OUT_TIMEOUT_MS;
    this.#webSocketIdleTimeoutMs = options.webSocketIdleTimeoutMs ?? DEFAULT_WS_IDLE_TIMEOUT_MS;
    this.#webSocketUpstreamIdleTimeoutMs = options.webSocketUpstreamIdleTimeoutMs ?? DEFAULT_WS_UPSTREAM_IDLE_TIMEOUT_MS;
    this.#debug = options.logLevel === 'debug';
    this.#clientIp = new ClientIpResolver(options.trustedProxies);
    this.#app = options.app;
    this.#appAssets = options.app ? options.appAssets : undefined;
    this.#tvAddon = options.tvAddon;
    this.#kids = options.kids;
    this.#login = options.householdLogin;
    this.#pairing = options.householdLogin ? options.householdPairing : undefined;
  }

  /**
   * Answers a request to a household's address. `origin` is the address it came in on, as the address map has it
   * (HouseholdAddresses.resolve): the household app's links stay on it.
   */
  public async handle(request: IncomingMessage, response: ServerResponse, householdId: string, origin: string): Promise<void> {
    try {
      await this.#handle(request, response, householdId, origin);
    } finally {
      // A profile sign-out's logout reservation (see #admit), held until it was relayed and answered.
      this.#signingOut.get(request)?.();
      this.#signingOut.delete(request);
    }
  }

  async #handle(request: IncomingMessage, response: ServerResponse, householdId: string, origin: string): Promise<void> {
    // Before anything else, on every household: a device secret never goes in a URL (see secretInTarget).
    if (secretInTarget(request.url ?? '/')) {
      writeJson(response, 400, { error: 'device_secret_in_url' }, NEVER_STORE);
      return;
    }
    if (hasEmptyPathSegment(request.url ?? '/')) {
      writeJson(response, 404, { error: 'not_found' }, NEVER_STORE);
      return;
    }
    const requestUrl = new URL(request.url ?? '/', 'http://localhost');
    // Every decision below is made on the route Jellyfin takes the path to, never on the path as spelled.
    const route = jellyfinRoute(request.url ?? '/');
    const appPath = route !== undefined && isAppRoute(route);
    const householdMemberIds = this.#memberIds(householdId);
    if (!householdMemberIds) {
      // No CDN may keep any answer under /jellypass/app, this one included (see NEVER_STORE).
      writeJson(response, 404, { error: 'household_not_found' }, appPath ? NEVER_STORE : {});
      return;
    }
    const tv = this.#tvAssetsFor(householdId);
    const decision = route === undefined ? undefined : this.#decide(request.method, route, requestUrl.searchParams, tv !== undefined);
    if (decision === undefined) {
      // Jellyfin might route it otherwise than the gateway reads it, so no check here can be trusted to apply.
      writeJson(response, 400, { error: 'invalid_request' }, NEVER_STORE);
      return;
    }
    if (decision.kind === 'householdLogin') {
      await this.#householdLoginRoute(request, response, route as string, householdId, origin);
      return;
    }
    // A paired Samsung TV lists the household's profiles and signs one in from its app's origin, with its device secret
    // in X-JellyPass-Device: where pairing is available, those two routes answer that origin (see tv-cors.ts), the
    // preflight here and every answer that follows, before anything is decided. Elsewhere they are as they were.
    if ((route === PUBLIC_USERS_PATH || route === AUTHENTICATE_BY_NAME_PATH) && this.#pairing?.available(householdId, origin)
      && applyPairingCors(request, response, route)) return;
    // Household sign-in decides before anything is awaited: on a household that requires it, nothing is listed, signed
    // in or relayed without a live device session or a recorded token. Every connection is registered as it is let in.
    const gate = this.#admit(request, requestUrl, route as string, decision, householdId, origin, false, (status, body, headers) => {
      if (status === 302) {
        response.writeHead(302, { Location: body as string, ...NEVER_STORE, 'Content-Length': '0' });
        response.end();
      } else writeJson(response, status, body, { ...NEVER_STORE, ...headers });
    });
    if (!gate) return;
    if (gate.admission) response.once('close', this.#login?.connections.add(gate.admission, () => response.destroy()) as () => void);
    // Every membership check below but sign-out's uses the request's scope: on a device bound to the household's Kids
    // mode, the kids profiles alone (see kids-scope.ts). Sign-out uses every member, so it never waits for the scope.
    const scope = decision.kind === 'signOut'
      ? kidsScope(householdMemberIds, undefined, [], [])
      : await this.#scopeOf(request, requestUrl, householdId, householdMemberIds, true);
    const memberIds = [...scope.effectiveMemberIds];
    // The Samsung app (another origin) reads the app API and the add-on's files on a household host the add-on is on for;
    // its preflight is answered here, before any token is looked at (see tv-cors.ts).
    if (tv && (decision.kind === 'app' || decision.kind === 'tvAsset')) {
      const family = corsFamily((request.url ?? '/').split('?', 1)[0] as string);
      if (family === (decision.kind === 'app' ? 'api' : 'tv') && applyTvCors(request, response, family)) return;
    }
    if (TOKEN_CHECKED_KINDS.has(decision.kind)) {
      // A token works on a household host only for that household's members: anyone else's, and one Jellyfin does not
      // know, get the same fixed answer, so it tells nothing about the token.
      const credentials = this.#credentials(request, requestUrl);
      let member: boolean;
      try {
        member = await this.#tokenIsMember(credentials, memberIds);
      } catch {
        writeJson(response, 502, { error: 'jellyfin_unavailable' });
        return;
      }
      if (!member) {
        if (scope.deviceBound) await this.#countKidsRefusal(credentials, householdMemberIds, 'token');
        writeJson(response, 401, NOT_A_MEMBER);
        return;
      }
      if (carriesToken(credentials)) this.#knownNetworks.add(householdId, clientNetwork(this.#clientAddress(request)));
    }
    switch (decision.kind) {
      case 'app':
        // The app's own files carry nothing user-specific and need no credentials; the API under /v1 always does.
        // Files only at their exact (lower-case) paths: another spelling is an unknown app path, like any other.
        if (this.#appAssets?.serve(request, response, (request.url ?? '/').split('?', 1)[0] as string)) return;
        // Every other answer here, whatever writes it (an unknown file, the API, its errors), is never stored by a CDN.
        for (const [name, value] of Object.entries(NEVER_STORE)) response.setHeader(name, value);
        await this.#householdApp(request, response, requestUrl, householdId, memberIds, origin, scope);
        return;
      case 'tvAsset':
        if ((tv as TvAssets).serve(request, response, (request.url ?? '/').split('?', 1)[0] as string)) return;
        writeJson(response, 404, { error: 'not_found' });
        return;
      case 'webPage':
        await this.#proxyWebPage(request, response, tv as TvAssets);
        return;
      case 'publicUsers':
        // Tells the household app this household requires household sign-in (a switch-off household's list has no such header).
        if (gate.required) response.setHeader(SIGN_IN_HEADER, 'required');
        await this.#proxyPublicUsers(request, response, memberIds);
        return;
      case 'branding':
        await this.#proxyBrandingConfiguration(request, response, gate.required ? gate.sessionId !== undefined : undefined);
        return;
      // Quick Connect signs in whoever authorizes the code, member or not, so no household host offers it: whether it
      // is enabled is always false, and every other Quick Connect call is refused alike, without asking Jellyfin.
      case 'quickConnectEnabled':
        writeJson(response, 200, false);
        return;
      case 'quickConnect':
        writeJson(response, 403, { error: 'household_quick_connect_disabled' });
        return;
      case 'unknownRoute':
        writeJson(response, 404, { error: 'not_found' });
        return;
      case 'forgotPassword':
        writeJson(response, 403, { error: 'household_password_recovery_disabled' });
        return;
      case 'signOut':
        // A sign-out ends a session whoever it is, a grown-up's on a bound device included: every member's token may.
        await this.#proxySignOut(request, response, requestUrl, householdId, [...householdMemberIds], this.#app as HouseholdAppHandler, gate.signedOut);
        return;
      case 'signIn':
        await this.#proxyHouseholdLogin(request, response, householdId, memberIds, scope, gate);
        return;
      case 'signInById':
        await this.#refuseSignInById(request, response);
        return;
      case 'notFound':
        writeJson(response, 404, { error: 'item_not_found' });
        return;
      case 'userList':
      case 'syncPlayJoin':
      case 'remoteControl':
      case 'caller':
        // Which sessions there are is only told to a member: a request without any token is refused as a non-member's.
        if (decision.kind === 'remoteControl' && !carriesToken(this.#credentials(request, requestUrl))) {
          writeJson(response, 401, NOT_A_MEMBER);
          return;
        }
        try {
          const checked = decision.kind === 'caller' || decision.userIds.length > 0;
          if (checked && !await this.#callerMay(request, requestUrl, memberIds, decision.userIds, decision.kind === 'caller' ? decision.itemIds : [])) {
            writeJson(response, 404, { error: 'item_not_found' });
            return;
          }
          if (decision.kind === 'remoteControl' && !await this.#householdSessions(decision.sessionIds, memberIds)) {
            writeJson(response, 404, { error: 'item_not_found' });
            return;
          }
        } catch {
          writeJson(response, 502, { error: 'jellyfin_unavailable' });
          return;
        }
        if (decision.kind === 'userList') {
          await this.#proxyUserList(request, response, decision.list, memberIds);
          return;
        }
        if (decision.kind === 'syncPlayJoin') {
          await this.#proxySyncPlayJoin(request, response, requestUrl, memberIds);
          return;
        }
        break;
      // A user's picture, which Jellyfin serves to anyone and clients load without credentials (the profile picker):
      // only the household's own members' pictures, refused otherwise with the same answer as any other check.
      case 'userImage':
        if (!decision.userIds.every((userId) => isMemberId(memberIds, userId))) {
          writeJson(response, 404, { error: 'item_not_found' });
          return;
        }
        break;
      case 'proxy':
        break;
    }
    if (request.method === 'GET' && isUserRoute(route as string)) {
      await this.#proxyJson(request, response, 'invalid_jellyfin_user', (value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('a user must be an object');
        return withoutManagedTags(value);
      }, { failClosed: true });
      return;
    }
    if (request.method === 'GET' && TAG_LIST_ROUTES.has(route as string)) {
      await this.#proxyJson(request, response, 'invalid_jellyfin_response', withoutManagedTags, { failClosed: true });
      return;
    }
    if (request.method === 'GET' && route === ENHANCED_BOOTSTRAP_ROUTE) {
      await this.#proxyJson(request, response, 'invalid_jellyfin_response', withoutActiveStreams, { failClosed: true });
      return;
    }
    if (gate.signedOut && !await gate.signedOut) {
      // A profile sign-out with the household app off: refused here at once and sent to Jellyfin all the same, but not
      // saved yet (the store keeps trying), so not_saved is the answer (see #proxySignOut for the app's).
      const body = await readLimitedBody(request, MAX_LOGIN_BODY_BYTES).catch(() => Buffer.alloc(0));
      await this.#sendWhole(request, { ...request.headers, 'content-length': String(body.length) }, body, { totalTimeoutMs: this.#signOutTimeoutMs, context: 'household sign-out' });
      if (!response.destroyed) writeJson(response, 503, { error: 'not_saved', code: 'not_saved' });
      return;
    }
    await this.#proxy(request, response);
  }

  /**
   * What a household host does with a request, decided on its method, its {@link jellyfinRoute} and its query alone;
   * undefined when Jellyfin might route it otherwise. A route still percent-encoded once decoded (a name such as
   * `100%25 Real`) is decided as Jellyfin reads it, decoded once, unless decoding it further would change the decision:
   * then it is undefined, as some other reader on the way (a proxy, a CDN) might decode it again. So it is for a query
   * Jellyfin might read otherwise than the checks (see {@link ambiguousQuery}): the query relayed is the query checked.
   */
  #decide(method: string | undefined, route: string, query: URLSearchParams, tv: boolean): RouteDecision | undefined {
    if (ambiguousQuery(query)) return undefined;
    const decision = this.#decideRoute(method, route, query, tv);
    if (!/%[0-9a-f]{2}/i.test(route)) return decision;
    // Unknown routes with another encoded interpretation are never forwarded or accepted as plugin overrides.
    if (decision.kind === 'unknownRoute') {
      const further = furtherDecodedRoute(route);
      if (further === undefined && route.startsWith('/users/')) return undefined;
      // Preserve existing 400s for ambiguous app/sign-in/Quick Connect paths. Unknown relay paths stay fixed 404s.
      if (further && historicallyRefusedPluginRoute(further)) return undefined;
      if (further && ['app', 'householdLogin', 'signIn', 'signInById', 'publicUsers', 'quickConnect', 'quickConnectEnabled'].includes(this.#decideRoute(method, further, query, tv).kind)) return undefined;
      return decision;
    }
    const further = furtherDecodedRoute(route);
    if (further === undefined) return undefined;
    return JSON.stringify(this.#decideRoute(method, further, query, tv)) === JSON.stringify(decision) ? decision : undefined;
  }

  /** `tv`: the TV add-on is on for the household; without it, no route is decided otherwise than before it existed. */
  #decideRoute(method: string | undefined, route: string, query: URLSearchParams, tv: boolean): RouteDecision {
    if (!['GET', 'HEAD', 'POST', 'DELETE', 'OPTIONS'].includes(method ?? 'GET')) return { kind: 'unknownRoute' };
    if (isAppRoute(route)) return { kind: 'app' };
    if (route === HOUSEHOLD_LOGIN_PATH || route.startsWith(`${HOUSEHOLD_LOGIN_PATH}/`)) return { kind: 'householdLogin' };
    if (tv && (route === TV_PATH || route.startsWith(`${TV_PATH}/`))) return { kind: 'tvAsset' };
    if (tv && (method === 'GET' || method === 'HEAD') && WEB_PAGE_ROUTES.has(route)) return { kind: 'webPage' };
    if (method === 'GET' && route === PUBLIC_USERS_PATH) return { kind: 'publicUsers' };
    if (method === 'GET' && route === BRANDING_CONFIGURATION_PATH) return { kind: 'branding' };
    if (method === 'GET' && route === QUICK_CONNECT_ENABLED_PATH) return { kind: 'quickConnectEnabled' };
    if (isQuickConnectRoute(route)) return { kind: 'quickConnect' };
    if (method === 'POST' && FORGOT_PASSWORD_PATHS.has(route)) return { kind: 'forgotPassword' };
    if (this.#app && method === 'POST' && route === LOGOUT_PATH) return { kind: 'signOut' };
    if (method === 'POST' && route === AUTHENTICATE_BY_NAME_PATH) return { kind: 'signIn' };
    if (method === 'POST' && AUTHENTICATE_BY_ID_ROUTE.test(route)) return { kind: 'signInById' };

    if (isServerInternalStreamRoute(route)) return { kind: 'notFound' };
    if (!householdRouteAllowed(route, this.#additionalPluginRoutes, method ?? 'GET')) return { kind: 'unknownRoute' };
    // Two users named in one parameter: one of them is not the caller.
    if (conflictingValues(jellyfinQueryPairs(query), USER_ID_PARAMETERS, userIdKey)) return { kind: 'notFound' };
    const userIds = userScopedIds(route, query);
    if (userIds.length && (method === 'GET' || method === 'HEAD') && isUserImageRoute(route)) return { kind: 'userImage', userIds };
    const list = method === 'GET' ? userListOf(route) : undefined;
    if (list) return { kind: 'userList', list, userIds };
    if (method === 'POST' && route === SYNCPLAY_JOIN_ROUTE) return { kind: 'syncPlayJoin', userIds };
    // A browser's preflight carries no credentials and acts on nothing.
    const sessionIds = method === 'OPTIONS' ? [] : remoteSessionIds(route, query);
    if (sessionIds.length) return { kind: 'remoteControl', userIds, sessionIds };
    const itemIds = itemScopedIds(method, route, query);
    if (itemIds.length > MAX_LOOKED_UP_ITEMS) return { kind: 'notFound' };
    return userIds.length || itemIds.length ? { kind: 'caller', userIds, itemIds } : { kind: 'proxy' };
  }

  /** Answers or relays a WebSocket upgrade. Throws, or rejects, only on an error of its own: the caller then closes `socket`. */
  public handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, householdId: string, origin = ''): void | Promise<void> {
    const exchange = this.#exchange();
    // Node's HTTP server detaches its own socket error listener before emitting 'upgrade', so a client
    // reset (ECONNRESET/EPIPE) on an unguarded upgrade socket is an unhandled 'error' event that kills the process.
    socket.on('error', (error) => {
      exchange.error('client', 'websocket client socket', error);
      socket.destroy();
    });
    // Before anything else, on every household: a device secret never goes in a URL (see secretInTarget).
    if (secretInTarget(request.url ?? '/')) {
      const body = JSON.stringify({ error: 'device_secret_in_url' });
      socket.end(`HTTP/1.1 400 Bad Request\r\n${neverStoreHeaders()}Content-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
      return;
    }
    if (hasEmptyPathSegment(request.url ?? '/')) {
      const body = JSON.stringify({ error: 'not_found' });
      // A peer may keep its writable half open forever. Flush the answer, then close both halves;
      // the timer also closes a socket whose peer never drains the write.
      const timer = setTimeout(() => socket.destroy(), 1_000);
      timer.unref();
      socket.once('close', () => clearTimeout(timer));
      socket.write(`HTTP/1.1 404 Not Found\r\n${neverStoreHeaders()}Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`, () => socket.destroy());
      return;
    }
    if (this.#closing) {
      socket.end(`HTTP/1.1 503 Service Unavailable\r\n${neverStoreHeaders()}Connection: close\r\n\r\n`);
      return;
    }
    const route = jellyfinRoute(request.url ?? '/');
    const decision = route === undefined
      ? undefined
      : this.#decide(request.method, route, new URL(request.url ?? '/', 'http://localhost').searchParams, this.#tvAssetsFor(householdId) !== undefined);
    if (route === undefined || decision === undefined) {
      socket.end(`HTTP/1.1 400 Bad Request\r\n${neverStoreHeaders()}Connection: close\r\n\r\n`);
      return;
    }
    // Jellyfin's only WebSocket is an ordinary route: anything a household host checks or answers itself (the app API,
    // which has none, Quick Connect, a route that names an item or a user) is never proxied as an upgrade.
    const householdMemberIds = this.#memberIds(householdId);
    if (!householdMemberIds || decision.kind !== 'proxy' || route !== '/socket') {
      const body = JSON.stringify({ error: 'not_found' });
      socket.end(`HTTP/1.1 404 Not Found\r\n${neverStoreHeaders()}Content-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
      return;
    }
    const requestUrl = new URL(request.url ?? '/', 'http://localhost');
    const gate = this.#admit(request, requestUrl, route, decision, householdId, origin, true, (status, body) => {
      const text = JSON.stringify(body);
      socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? ''}\r\n${neverStoreHeaders()}Content-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`);
    });
    if (!gate) return;
    if (gate.admission) socket.once('close', this.#login?.connections.add(gate.admission, () => socket.destroy()) as () => void);
    const credentials = this.#credentials(request, requestUrl);
    if (!carriesToken(credentials)) {
      this.#relayUpgrade(request, socket, head, exchange);
      return;
    }
    // As for any other request (see #handle), a token that is not a member's gets one fixed answer, with the same scope
    // (on a bound device, the kids profiles' tokens alone). Shutdown closes an upgrade still being checked like any other.
    this.#webSockets.set(socket, () => socket.destroy());
    socket.once('close', () => this.#webSockets.delete(socket));
    return this.#scopeOf(request, requestUrl, householdId, householdMemberIds, false).then(async (scope) => ({
      scope,
      member: await this.#tokenIsMember(credentials, [...scope.effectiveMemberIds]),
    })).then(({ scope, member }) => {
      if (socket.destroyed || gate.admission?.ended) return;
      if (this.#closing) socket.end(`HTTP/1.1 503 Service Unavailable\r\n${neverStoreHeaders()}Connection: close\r\n\r\n`);
      else if (!member) {
        if (scope.deviceBound) void this.#countKidsRefusal(credentials, householdMemberIds, 'websocket');
        socket.end(`HTTP/1.1 401 Unauthorized\r\n${neverStoreHeaders()}Connection: close\r\n\r\n`);
      }
      else this.#relayUpgrade(request, socket, head, exchange);
    }, () => {
      if (!socket.destroyed) socket.end(`HTTP/1.1 502 Bad Gateway\r\n${neverStoreHeaders()}Connection: close\r\n\r\n`);
    });
  }

  /**
   * Relays a WebSocket upgrade the household host has checked to Jellyfin, then the client's bytes as they are and
   * Jellyfin's messages without the tags JellyPass manages (see {@link JellyfinMessages}).
   */
  #relayUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, exchange: Exchange): void {
    // No extension is offered: Jellyfin uses none, and its messages could not be read if something before it compressed them.
    const headers: IncomingHttpHeaders = { ...request.headers };
    delete headers['sec-websocket-extensions'];
    const upstream = this.#transport().request(this.#requestOptions(request, headers));
    let upgraded = false;
    this.#webSockets.set(socket, () => {
      exchange.clientGone();
      upstream.destroy();
      socket.destroy();
    });
    socket.once('close', () => this.#webSockets.delete(socket));
    // HTTP server sockets allow half-open connections, so a client that sends FIN while the upstream upgrade is
    // pending emits 'end' but never 'close'; abort on either so the upstream request is not left dangling.
    const abortPending = () => {
      if (upgraded) return;
      exchange.clientGone();
      upstream.destroy();
      socket.destroy();
    };
    socket.once('end', abortPending);
    socket.once('close', abortPending);
    upstream.on('upgrade', (upstreamResponse, upstreamSocket, upstreamHead) => {
      upgraded = true;
      upstreamSocket.on('error', (error) => {
        exchange.error('upstream', 'websocket upstream socket', error);
        upstreamSocket.destroy();
      });
      if (socket.destroyed || this.#closing) {
        upstreamSocket.destroy();
        socket.destroy();
        return;
      }
      if (upstreamResponse.headers['sec-websocket-extensions'] !== undefined) {
        console.warn(JSON.stringify({ level: 'warn', message: 'household gateway websocket extension not offered' }));
        upstreamSocket.destroy();
        socket.end(`HTTP/1.1 502 Bad Gateway\r\n${neverStoreHeaders()}Connection: close\r\n\r\n`, () => socket.destroy());
        return;
      }
      const messages = new JellyfinMessages();
      messages.on('error', (error) => {
        console.warn(JSON.stringify({ level: 'warn', message: 'household gateway websocket message cannot be read', error: error.message }));
        socket.destroy();
        upstreamSocket.destroy();
      });
      const status = upstreamResponse.statusCode ?? 101;
      socket.write(`HTTP/1.1 ${status} ${upstreamResponse.statusMessage ?? 'Switching Protocols'}\r\n`);
      for (let index = 0; index < upstreamResponse.rawHeaders.length; index += 2) {
        socket.write(`${upstreamResponse.rawHeaders[index]}: ${upstreamResponse.rawHeaders[index + 1]}\r\n`);
      }
      socket.write('\r\n');
      if (upstreamHead.length) messages.write(upstreamHead);
      if (head.length) upstreamSocket.write(head);
      // A peer that vanishes without FIN/RST (sleeping TV, dropped NAT mapping) never surfaces as an error on its own:
      // TCP keepalive lets the kernel notice a dead peer, and the idle timers close connections with no traffic at all
      // or whose Jellyfin side has gone quiet while the client keeps sending KeepAlives into the void.
      enableTcpKeepAlive(socket);
      enableTcpKeepAlive(upstreamSocket);
      const closeBoth = (message: string, timeoutMs: number) => {
        this.#logDebug(message, { timeoutMs });
        socket.destroy();
        upstreamSocket.destroy();
      };
      const idleTimer = unrefTimer(this.#webSocketIdleTimeoutMs, () =>
        closeBoth('household gateway websocket idle timeout', this.#webSocketIdleTimeoutMs));
      const upstreamIdleTimer = unrefTimer(this.#webSocketUpstreamIdleTimeoutMs, () =>
        closeBoth('household gateway websocket upstream idle timeout', this.#webSocketUpstreamIdleTimeoutMs));
      socket.on('data', () => idleTimer?.refresh());
      upstreamSocket.on('data', () => {
        idleTimer?.refresh();
        upstreamIdleTimer?.refresh();
      });
      const clearTimers = () => {
        clearTimeout(idleTimer);
        clearTimeout(upstreamIdleTimer);
      };
      // The client's frames are never parsed, so a WebSocket close frame sent to Jellyfin could land in the middle of one.
      // Shutdown instead sends FIN both ways and destroys whatever lingers.
      this.#webSockets.set(socket, () => {
        clearTimers();
        upstreamSocket.unpipe(messages);
        messages.unpipe(socket);
        socket.unpipe(upstreamSocket);
        socket.end();
        upstreamSocket.end();
        unrefTimer(WS_SHUTDOWN_GRACE_MS, () => {
          socket.destroy();
          upstreamSocket.destroy();
        });
      });
      socket.once('close', () => {
        clearTimers();
        messages.destroy();
        upstreamSocket.destroy();
      });
      upstreamSocket.once('close', () => {
        const finish = () => {
          clearTimers();
          socket.destroy();
        };
        // Jellyfin's last messages may still be waiting for a slow client, which the idle timer keeps bounding.
        if (upstreamSocket.readableEnded && !messages.readableEnded && !messages.destroyed) messages.once('end', finish);
        else finish();
      });
      upstreamSocket.pipe(messages).pipe(socket).pipe(upstreamSocket);
    });
    upstream.on('response', (upstreamResponse) => {
      upstreamResponse.resume();
      if (!socket.destroyed) {
        socket.end(`HTTP/1.1 ${upstreamResponse.statusCode ?? 502} ${upstreamResponse.statusMessage ?? 'Bad Gateway'}\r\nConnection: close\r\n\r\n`);
      }
    });
    upstream.on('error', (error) => {
      exchange.error('upstream', 'websocket upstream request', error);
      if (!socket.destroyed) socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    });
    upstream.end();
  }

  /**
   * Stops accepting upgrades and closes every proxied WebSocket, pending or established, on both sides. Returns how many
   * were open and resolves once all their client sockets have closed.
   */
  public async closeWebSockets(): Promise<number> {
    this.#closing = true;
    const sockets = [...this.#webSockets.entries()];
    await Promise.all(sockets.map(([socket, close]) => {
      const closed = socket.destroyed ? Promise.resolve() : new Promise<void>((resolve) => socket.once('close', () => resolve()));
      close();
      return closed;
    }));
    return sockets.length;
  }

  /**
   * Household sign-in's decision on a request, made synchronously before anything is awaited, with the connection
   * registered as it is let in (see Connections); undefined once `refuse` answered it.
   *
   * (A device secret in the request target was refused before, see handle.) A household with the switch off is main's: its connection is registered by household only, so that only turning the switch on closes it.
   * On a household that requires sign-in:
   * - Its credentials are read once, strictly (see strictToken): identical copies of one token pass; anything that could
   *   be read more than one way, or two distinct device secrets, are refused. `Token="null"` is no token.
   * - A token passes only if it is recorded under a live session of this household on this address, the same session
   *   as the device secret it comes with, if any. A token is enough on its own after that (players, casting).
   * - Without a token, only the public allowlist (see tokenlessAllowed and docs/household-access.md) is relayed; with a
   *   live session it may also list the household's profiles and sign in. A sign-in presented with a device cookie must
   *   come from the address's own pages, whatever else it carries. Without one the profile list is `[]` and a browser asking for Jellyfin web is sent to the page.
   * - A profile's sign-out ends its token here first (S2), even with the household app off, before it is relayed.
   */
  #admit(
    request: IncomingMessage, requestUrl: URL, route: string, decision: RouteDecision, householdId: string, origin: string, upgrade: boolean,
    refuse: (status: number, body: unknown, headers?: Record<string, string>) => void,
  ): Gate | undefined {
    const login = this.#login;
    if (!login) return { required: false };
    const store = login.store;
    if (!store.loginRequired(householdId)) {
      const admission: Admission = { householdId, protected: false, switchedOn: store.loginSwitchedOn(householdId), ended: false };
      this.#admissions.set(request, admission);
      return { required: false, admission };
    }
    const denied = () => {
      refuse(401, SIGN_IN_REQUIRED);
      return undefined;
    };
    if (store.loginUnavailable(householdId)) {
      refuse(503, { error: 'household_sign_in_unavailable' }, { 'Retry-After': '5' });
      return undefined;
    }
    const presented = strictToken(request, requestUrl);
    const secrets = deviceSecrets(request);
    const distinct = new Set([...secrets.cookies, ...secrets.headers]);
    if (presented === 'malformed' || distinct.size > 1) return denied();
    this.#presented.set(request, presented);
    const secret = [...distinct][0];
    const session = secret === undefined ? undefined : store.loginSession(householdId, origin, secretHash(secret));
    let sessionId = session?.id;
    let hash: string | undefined;
    const method = request.method ?? 'GET';
    // A cookie goes with requests other sites make: a sign-in it is presented with, whatever else it carries, must come
    // from this address's own pages.
    if (decision.kind === 'signIn' && secrets.cookies.length > 0 && !isSameOriginRequest(request)) {
      refuse(403, { error: 'cross_origin_request_refused' });
      return undefined;
    }
    if (presented.token !== undefined) {
      hash = tokenHash(presented.token);
      const recorded = store.loginToken(householdId, origin, hash);
      if (!recorded || (session && session.id !== recorded.sessionId)) return denied();
      sessionId = recorded.sessionId;
    } else if (upgrade) {
      return denied();
    } else if (method !== 'OPTIONS') {
      switch (decision.kind) {
        case 'publicUsers':
          if (!session) {
            refuse(200, [], { [SIGN_IN_HEADER]: 'required' });
            return undefined;
          }
          break;
        case 'signIn':
        case 'quickConnect':
        case 'userImage':
          if (!session) return denied();
          break;
        case 'quickConnectEnabled':
        case 'forgotPassword':
        case 'branding':
        case 'webPage':
        case 'tvAsset':
        case 'unknownRoute':
        case 'notFound':
          break;
        case 'app':
          if (isAppApiRoute(route)) return denied();
          break;
        case 'proxy':
          if (!session && (method === 'GET' || method === 'HEAD') && (route === '/' || route === '/web') && !/^\/web\/index\.html$/i.test(requestUrl.pathname)) {
            refuse(302, `${LOGIN_PAGE_PATH}?next=${encodeURIComponent('/web/')}`);
            return undefined;
          }
          if (!tokenlessAllowed(method, route)) return denied();
          break;
        default:
          return denied();
      }
    }
    if (sessionId !== undefined) store.touchLoginSession(householdId, sessionId);
    const signingOut = hash !== undefined && method === 'POST' && route === LOGOUT_PATH;
    // Ended in memory now, its connections closed; its write is the store's (retried if it fails), and a failed one is
    // answered not_saved once Jellyfin was asked to sign the token out too.
    const signedOut = signingOut ? store.endLoginToken(householdId, hash as string).then(() => true, () => false) : undefined;
    // From the moment its record ends until Jellyfin answered the sign-out (see handle), no sign-in records that token;
    // for at most the sign-out limit, as Jellyfin may keep a relayed answer open. The limit starts here, as the record
    // ends, so a slow save or request body uses some of it before Jellyfin is even asked.
    if (signingOut) {
      const release = this.#reserveLogout([hash as string]);
      const limit = setTimeout(release, this.#signOutTimeoutMs);
      limit.unref();
      this.#signingOut.set(request, () => {
        clearTimeout(limit);
        release();
      });
    }
    const admission: Admission = { householdId, protected: true, sessionId, tokenHash: signingOut ? undefined : hash, generation: store.loginGeneration(householdId), ended: false };
    this.#admissions.set(request, admission);
    return { required: true, sessionId, viaToken: session ? undefined : hash, admission, signedOut };
  }

  /**
   * Household sign-in's own page and API at /jellypass/household, on every household address (see
   * docs/household-access.md, "Household sign-in"). Every answer is `no-store`.
   *
   * - `GET /jellypass/household/` and its two files: the sign-in page.
   * - `GET /jellypass/household/v1/status`: `{ required, available, unlocked, device }` for this device.
   * - `POST /jellypass/household/v1/unlock` `{password}`: a browser's unlock; sets the device cookie.
   * - `POST /jellypass/household/v1/devices` `{password, label?}`: a cookieless device's unlock; its device secret comes
   *   back once in the body (201) and is sent in the X-JellyPass-Device header from then on.
   * - `POST /jellypass/household/v1/sign-out`: signs this device out of the household and clears its cookie.
   *
   * Every POST must declare a JSON body; one whose authority is the cookie must come from the address's own pages.
   *
   * Where TV pairing is available (see #pairingRoute), its routes and page come first, and the status says `pairing`.
   */
  async #householdLoginRoute(request: IncomingMessage, response: ServerResponse, route: string, householdId: string, origin: string): Promise<void> {
    for (const [name, value] of Object.entries(NEVER_STORE)) response.setHeader(name, value);
    const login = this.#login;
    if (!login) return writeJson(response, 404, { error: 'not_found' });
    const pathname = (request.url ?? '/').split('?', 1)[0] as string;
    // TV pairing only where it is available; everywhere else its routes and page answer as before it existed. Its
    // cross-origin rules apply before anything is decided, so every answer that follows carries them.
    const pairing = this.#pairing?.available(householdId, origin) ? this.#pairing : undefined;
    if (pairing) {
      if (isPairingCorsRoute(route) && applyPairingCors(request, response, route)) return;
      if (servePairPage(request, response, pathname)) return;
      if (route === PAIRINGS_PATH || route.startsWith(`${PAIRINGS_PATH}/`)) {
        await this.#pairingRoute(request, response, route, pairing, householdId, origin);
        return;
      }
    }
    if (serveLoginPage(request, response, pathname)) return;
    const store = login.store;
    const secrets = deviceSecrets(request);
    const status = route === `${HOUSEHOLD_LOGIN_PATH}/v1/status` && (request.method === 'GET' || request.method === 'HEAD');
    // Where pairing is available a TV reads the status from another origin: a request from another origin is answered on
    // its device header alone, never on a cookie.
    const crossOrigin = pairing !== undefined && status && (request.headers.origin !== undefined || request.headers['sec-fetch-site'] !== undefined) && !isSameOriginRequest(request);
    const distinct = [...new Set([...(crossOrigin ? [] : secrets.cookies), ...secrets.headers])];
    const found = distinct.length === 1 ? store.loginSession(householdId, origin, secretHash(distinct[0] as string)) : undefined;
    if (status) {
      const state = store.householdLogin(householdId);
      writeJson(response, 200, {
        required: state?.required ?? false,
        available: state?.required === true && state.password !== undefined,
        unlocked: found !== undefined,
        device: found ? { label: found.session.label, createdAt: found.session.createdAt, carrier: found.session.carrier } : null,
        // Only where pairing is available, so every other household's status is as it was.
        ...(pairing ? { pairing: !store.loginUnavailable(householdId) } : {}),
      });
      return;
    }
    if (request.method !== 'POST') return writeJson(response, 404, { error: 'not_found' });
    if (!/^application\/json\s*(?:;|$)/i.test(request.headers['content-type'] ?? '')) return writeJson(response, 415, { error: 'unsupported_media_type' });
    if (route === `${PAIRINGS_PATH}/outcome` && this.#pairing && isSameOriginRequest(request) && this.#pairing.keepsOutcome(householdId, origin)) {
      // Pairing is no longer available here (its TV switch turned off), but a code approved here earlier still has its
      // outcome: the browser that approved it, still signed in, is told it (failed, or paired). Everyone else gets this
      // household's ordinary 404 below, exactly as before.
      if (await this.#lateOutcome(request, response, this.#pairing, householdId, origin)) return;
      if (response.destroyed) return;
    }
    if (route === `${HOUSEHOLD_LOGIN_PATH}/v1/sign-out`) {
      await readLimitedBody(request, MAX_UNLOCK_BODY_BYTES).catch(() => undefined);
      if (secrets.cookies.length > 0 && !isSameOriginRequest(request)) return writeJson(response, 403, { error: 'cross_origin_request_refused' });
      const clear = secrets.cookies.length > 0 ? { 'Set-Cookie': expiredDeviceCookie() } : {};
      if (!found) return writeJson(response, 401, SIGN_IN_REQUIRED, clear);
      try {
        await store.endLoginSession(householdId, found.id);
      } catch (error) {
        if (!(error instanceof StateNotSavedError)) throw error;
        // Signed out now (refused, connections closed), only not saved yet: the store keeps trying.
        return writeJson(response, 503, { error: 'not_saved', code: 'not_saved' }, clear);
      }
      return writeJson(response, 200, { status: 'signed_out' }, clear);
    }
    const carrier = route === `${HOUSEHOLD_LOGIN_PATH}/v1/unlock` ? 'cookie' : route === `${HOUSEHOLD_LOGIN_PATH}/v1/devices` ? 'device' : undefined;
    if (!carrier) return writeJson(response, 404, { error: 'not_found' });
    if (carrier === 'cookie' && !isSameOriginRequest(request)) return writeJson(response, 403, { error: 'cross_origin_request_refused' });
    // What the unlock is decided against, captured before its body is read (a change while it arrives commits nothing).
    const start = login.begin(householdId, origin, carrier === 'cookie' ? secrets.cookies : secrets.headers);
    if (!start) return writeJson(response, 409, { error: 'household_sign_in_not_set_up' });
    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse((await readLimitedBody(request, MAX_UNLOCK_BODY_BYTES)).toString('utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      body = parsed as Record<string, unknown>;
    } catch {
      if (!response.destroyed) writeJson(response, 400, { error: 'invalid_request' });
      return;
    }
    if (Object.keys(body).some((key) => key !== 'password' && !(carrier === 'device' && key === 'label')) || typeof body.password !== 'string'
      || (body.label !== undefined && typeof body.label !== 'string')) {
      return writeJson(response, 400, { error: 'invalid_request' });
    }
    const gone = new AbortController();
    const onClose = () => { if (!response.writableFinished) gone.abort(); };
    response.once('close', onClose);
    let result: Awaited<ReturnType<HouseholdLogin['unlock']>>;
    try {
      result = await login.unlock(start, {
        password: body.password,
        carrier,
        label: carrier === 'cookie' ? browserLabel(request.headers['user-agent']) : (body.label as string | undefined) ?? '',
        network: unlockNetwork(this.#clientAddress(request)),
        signal: gone.signal,
      });
    } finally {
      response.off('close', onClose);
    }
    if (response.destroyed) {
      if (result.status === 'unlocked') result.grant.abandon();
      return;
    }
    switch (result.status) {
      case 'unlocked': {
        // Usable from here, rechecked now with nothing awaited before the answer; ended meanwhile, it is refused as changed.
        if (!result.grant.publish(() => !response.destroyed)) return writeJson(response, 409, { error: 'household_sign_in_changed' });
        const device = { label: result.device.label, createdAt: result.device.createdAt, carrier: result.device.carrier };
        if (carrier === 'cookie') writeJson(response, 200, { status: 'unlocked', device }, { 'Set-Cookie': deviceCookie(result.secret) });
        else writeJson(response, 201, { status: 'unlocked', deviceSecret: result.secret, device });
        return;
      }
      case 'invalid_password':
        return writeJson(response, 401, { error: 'invalid_household_password' });
      case 'not_set_up':
        return writeJson(response, 409, { error: 'household_sign_in_not_set_up' });
      case 'changed':
        return writeJson(response, 409, { error: 'household_sign_in_changed' });
      case 'not_saved':
        return writeJson(response, 503, { error: 'not_saved', code: 'not_saved' });
      case 'limited':
        return writeJson(response, 429, { error: 'too_many_unlock_attempts' }, { 'Retry-After': String(result.retryAfterSeconds) });
      case 'busy':
        return writeJson(response, 503, { error: 'busy' }, { 'Retry-After': '1' });
      case 'left':
        return;
    }
  }

  /**
   * TV pairing (household-pairing.ts; docs/household-access.md, "Pairing a TV"), where it is available. Every answer is
   * `no-store`; create and claim carry the Samsung app's CORS headers (see applyPairingCors), and read no cookie.
   *
   * - `POST /jellypass/household/v1/pairings` `{}`: a TV's new pairing, `201 {pairing, code, address, expiresIn, interval}`.
   * - `POST /jellypass/household/v1/pairings/claim` `{pairing}`: `{status: 'waiting'}`, or once approved
   *   `{status: 'paired', deviceSecret, device}`, once; `410 pairing_ended` for anything else.
   * - `POST /jellypass/household/v1/pairings/look` and `/approve` `{code}`: the household's own page, from a browser
   *   signed in to the household on this address; `404 pairing_not_found` for every code that cannot be approved.
   * - `POST /jellypass/household/v1/pairings/outcome` `{code}`: the same page asking what came of the code it approved,
   *   `{outcome: 'waiting' | 'paired' | 'failed'}`, for the device session that approved it only; `404
   *   pairing_not_found` for everyone and everything else. It decides and changes nothing.
   */
  /**
   * The outcome route where pairing is no longer available: answers (and returns true) only for the approving browser of
   * a kept outcome; anything else (another browser, a malformed body, no such outcome) returns false and is answered as
   * before.
   */
  async #lateOutcome(request: IncomingMessage, response: ServerResponse, pairing: HouseholdPairing, householdId: string, origin: string): Promise<boolean> {
    let code: unknown;
    try {
      const parsed = JSON.parse((await readLimitedBody(request, MAX_PAIRING_BODY_BYTES)).toString('utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).some((key) => key !== 'code')) return false;
      code = (parsed as Record<string, unknown>).code;
    } catch {
      return false;
    }
    if (response.destroyed || typeof code !== 'string' || code.length > MAX_CODE_INPUT) return false;
    const result = pairing.outcome({ householdId, origin, cookies: deviceSecrets(request).cookies, code });
    if (result.status !== 'outcome') return false;
    writeJson(response, 200, { outcome: result.outcome });
    return true;
  }

  async #pairingRoute(request: IncomingMessage, response: ServerResponse, route: string, pairing: HouseholdPairing, householdId: string, origin: string): Promise<void> {
    const action = route === PAIRINGS_PATH ? 'create' : route.slice(PAIRINGS_PATH.length + 1);
    if (request.method !== 'POST' || !['create', 'claim', 'look', 'approve', 'outcome'].includes(action)) return writeJson(response, 404, { error: 'not_found' });
    const store = (this.#login as HouseholdLogin).store;
    // Until an ending found at startup is saved, as every other request of the household.
    if (store.loginUnavailable(householdId)) return writeJson(response, 503, { error: 'household_sign_in_unavailable' }, { 'Retry-After': '5' });
    if (!/^application\/json\s*(?:;|$)/i.test(request.headers['content-type'] ?? '')) return writeJson(response, 415, { error: 'unsupported_media_type' });
    // Looking a code up, approving it and asking its outcome act on the browser's cookie: the address's own pages only.
    if ((action === 'look' || action === 'approve' || action === 'outcome') && !isSameOriginRequest(request)) return writeJson(response, 403, { error: 'cross_origin_request_refused' });
    // What a new pairing is bound to, captured before its body is read and checked again before it is inserted.
    const start = action === 'create' ? pairing.begin(householdId, origin) : undefined;
    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse((await readLimitedBody(request, MAX_PAIRING_BODY_BYTES)).toString('utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      body = parsed as Record<string, unknown>;
    } catch {
      if (!response.destroyed) writeJson(response, 400, { error: 'invalid_request' });
      return;
    }
    if (response.destroyed) return;
    const field = action === 'create' ? undefined : action === 'claim' ? 'pairing' : 'code';
    const value = field === undefined ? undefined : body[field];
    if (Object.keys(body).some((key) => key !== field) || (field !== undefined && (typeof value !== 'string' || value.length > MAX_CODE_INPUT))) {
      return writeJson(response, 400, { error: 'invalid_request' });
    }
    const limited = (error: string, retryAfterSeconds: number) => writeJson(response, 429, { error, retryAfterSeconds }, { 'Retry-After': String(retryAfterSeconds) });
    const NOT_FOUND = { error: 'not_found' };
    switch (action) {
      case 'create': {
        const created = start ? pairing.create(start, { network: unlockNetwork(this.#clientAddress(request)), userAgent: request.headers['user-agent'] }) : { status: 'changed' as const };
        if (created.status === 'limited') return limited('too_many_pairings', created.retryAfterSeconds);
        if (created.status === 'changed') return pairing.available(householdId, origin) ? writeJson(response, 409, { error: 'household_sign_in_changed' }) : writeJson(response, 404, NOT_FOUND);
        const { status: _, ...answer } = created;
        return writeJson(response, 201, answer);
      }
      case 'look':
      case 'approve': {
        // The decision (P5) is approve's, made here with nothing awaited since the body: the browser's session as it is now.
        const input = { householdId, origin, cookies: deviceSecrets(request).cookies, code: value as string };
        const result = action === 'look' ? pairing.look(input) : pairing.approve(input);
        switch (result.status) {
          case 'found':
            return writeJson(response, 200, { label: result.label, createdAt: result.createdAt });
          case 'approved':
            return writeJson(response, 200, { status: 'approved' });
          case 'missing':
            return writeJson(response, 404, { error: 'pairing_not_found' });
          case 'signed_out':
            return writeJson(response, 401, SIGN_IN_REQUIRED);
          case 'limited':
            return limited('too_many_tries', result.retryAfterSeconds);
          case 'unavailable':
            return writeJson(response, 404, NOT_FOUND);
        }
        return;
      }
      case 'outcome': {
        const result = pairing.outcome({ householdId, origin, cookies: deviceSecrets(request).cookies, code: value as string });
        if (result.status === 'outcome') return writeJson(response, 200, { outcome: result.outcome });
        return writeJson(response, 404, { error: 'pairing_not_found' });
      }
      default: {
        const claimed = pairing.claim({ householdId, origin, handle: value as string });
        if (claimed.status === 'waiting') return writeJson(response, 200, { status: 'waiting' });
        if (claimed.status === 'too_fast') return limited('too_fast', claimed.retryAfterSeconds);
        if (claimed.status === 'ended') return writeJson(response, 410, { error: 'pairing_ended' });
        // Out of both indexes now, so it is claimed once whatever follows. Its session is recorded pending, saved once,
        // then checked again and published synchronously as the answer is written (see LoginGrant).
        // Its outcome (for the approving browser) is paired only in the same synchronous step as the publish, and failed
        // on every other way out.
        const { ticket } = claimed;
        let paired: Awaited<ReturnType<HouseholdPairing['pair']>>;
        try {
          paired = await pairing.pair(ticket);
        } catch (error) {
          pairing.settle(ticket, false);
          throw error;
        }
        if (response.destroyed) {
          if (paired.status === 'paired') paired.grant.abandon();
          pairing.settle(ticket, false);
          return;
        }
        if (paired.status !== 'paired') {
          pairing.settle(ticket, false);
          return paired.status === 'not_saved' ? writeJson(response, 503, { error: 'not_saved', code: 'not_saved' }) : writeJson(response, 410, { error: 'pairing_ended' });
        }
        if (!paired.grant.publish(() => !response.destroyed && pairing.ticketLive(ticket))) {
          pairing.settle(ticket, false);
          return writeJson(response, 410, { error: 'pairing_ended' });
        }
        pairing.settle(ticket, true);
        const device = { label: paired.device.label, createdAt: paired.device.createdAt, carrier: paired.device.carrier };
        return writeJson(response, 200, { status: 'paired', deviceSecret: paired.secret, device });
      }
    }
  }

  /**
   * The request's Kids scope (see kids-scope.ts), from every DeviceId it carries; every member when Kids mode is not
   * configured. With `remember`, the household's address is noted as having seen the request's device.
   */
  async #scopeOf(request: IncomingMessage, requestUrl: URL, householdId: string, memberIds: readonly string[], remember: boolean): Promise<KidsScope> {
    if (!this.#kids) return kidsScope(memberIds, undefined, [], []);
    // Every line of every header a DeviceId can come in, from the raw headers: request.headers keeps only the first
    // Authorization line and joins the others' repeats.
    const deviceIds = requestDeviceIds(request.rawHeaders, jellyfinQueryPairs(requestUrl.searchParams));
    if (remember && deviceIds.length) {
      const carriers = this.#carrierHeaders(request);
      const fields = [carriers.authorization, carriers['x-emby-authorization']].flat()
        .map((value) => (typeof value === 'string' ? authorizationFields(value) : undefined))
        .find((candidate) => Boolean(candidate?.get('deviceid')));
      const field = (name: string) => urlDecode(fields?.get(name) ?? '').trim().slice(0, 200);
      this.#kids.seen(householdId, { deviceId: fields ? field('deviceid') : deviceIds[0] as string, client: field('client'), deviceName: field('device'), appVersion: field('version') });
    }
    return this.#kids.scope(householdId, memberIds, deviceIds);
  }

  /**
   * Counts a refusal Kids mode made: the request's token, refused on a bound device, is a member's of the household (one
   * Kids mode scoped out). Whose it is was just looked up, so this asks Jellyfin nothing new; a failure counts nothing.
   */
  async #countKidsRefusal(credentials: JellyfinCredentials, householdMemberIds: readonly string[], path: KidsRefusalPath): Promise<void> {
    try {
      if (carriesToken(credentials) && await this.#tokenIsMember(credentials, [...householdMemberIds])) this.#kids?.refused(path);
    } catch {
      // Only a count.
    }
  }

  /** The TV add-on's files if it is on for this household, else undefined. */
  #tvAssetsFor(householdId: string): TvAssets | undefined {
    return this.#tvAddon?.enabled(householdId) ? this.#tvAddon.assets : undefined;
  }

  #exchange(): Exchange {
    return new Exchange((level, message, fields) => {
      if (level === 'debug') this.#logDebug(message, fields);
      else console.warn(JSON.stringify({ level, message, ...fields }));
    });
  }

  #logDebug(message: string, fields: Record<string, unknown>): void {
    if (this.#debug) console.debug(JSON.stringify({ level: 'debug', message, ...fields }));
  }

  #allowLoginAttempt(clientId: string): boolean {
    if (this.#loginAttempts.attempts(clientId) >= MAX_LOGIN_ATTEMPTS) return false;
    this.#loginAttempts.increment(clientId);
    return true;
  }

  /**
   * How long a sign-in for a name waits before it is looked up: nothing until the name has failed often from other
   * clients, then twice as long with each further failure, up to #loginNameDelayMaxMs. A client's own failures (a
   * household's mistypes, which its own allowance bounds) never slow it down. Nor does anything where a member of the
   * household was seen lately (#knownNetworks), so guessing a member's password from many addresses, which can take every
   * place to wait (#waitingLogins), neither slows them down at home nor locks them out there.
   */
  #loginNameDelayMs(nameKey: string, nameClientKey: string): number {
    const failures = this.#loginNameFailures.attempts(nameKey) - this.#loginNameClientFailures.attempts(nameClientKey);
    if (failures < LOGIN_NAME_FAILURES_BEFORE_DELAY) return 0;
    return Math.min(this.#loginNameDelayMaxMs, this.#loginNameDelayStepMs * 2 ** Math.min(failures - LOGIN_NAME_FAILURES_BEFORE_DELAY, 30));
  }

  /**
   * Waits `ms` in one of the name's places (see #waitingLogins), given back when the wait ends or the client leaves:
   * `waited`, `full` when there was no place, or `left`. Nothing is asked of Jellyfin meanwhile.
   */
  async #waitToSignIn(response: ServerResponse, nameKey: string, ms: number): Promise<'waited' | 'full' | 'left'> {
    if (response.destroyed) return 'left';
    const leave = this.#waitingLogins.take(nameKey);
    if (!leave) return 'full';
    const gone = new AbortController();
    const onClose = () => gone.abort();
    response.once('close', onClose);
    try {
      await delay(ms, undefined, { signal: gone.signal });
      return 'waited';
    } catch {
      return 'left';
    } finally {
      response.off('close', onClose);
      leave();
    }
  }

  /**
   * The household app API. Identity comes only from Jellyfin, through the same GET /Users/Me check as "Add to my
   * library" and protected media; Jellyfin reads made for the app use the caller's own credentials, so Jellyfin applies
   * the caller's own access. The app decides everything else.
   */
  async #householdApp(
    request: IncomingMessage,
    response: ServerResponse,
    requestUrl: URL,
    householdId: string,
    memberIds: string[],
    origin: string,
    scope: KidsScope,
  ): Promise<void> {
    if (!this.#app) {
      writeJson(response, 404, { error: 'not_found' });
      return;
    }
    const credentials = this.#credentials(request, requestUrl);
    // No change is accepted for the request once what let it in ended (see HouseholdAppRequest.alive). With the switch
    // off that is only the switch being turned on. Reads under way are not stopped (one may be shared with another
    // device's request): an ending closes the request's connection, so their answer never reaches it.
    const admission = this.#admissions.get(request);
    const store = this.#login?.store;
    const alive = admission && store ? () => store.loginAdmissionLive(admission) : undefined;
    await this.#app.handle(request, response, {
      householdId,
      memberIds,
      origin,
      clientId: this.#clientAddress(request),
      credentialKey: credentialKey(credentials),
      tokenKeys: tokenKeys(credentials),
      currentUser: async () => {
        const lookup = { tokenKeys: tokenKeys(credentials), spoiled: false };
        this.#ownerLookups.add(lookup);
        let user: CurrentUser | undefined;
        try {
          user = (await this.#userFor(credentials, { serverErrorsThrow: true }))?.user;
        } finally {
          this.#ownerLookups.delete(lookup);
        }
        // Whose the token is holds for the household host's own check too (see #tokenIsMember), a sign-out's included,
        // unless one of its tokens was signed out while Jellyfin was asked: Jellyfin may have answered before revoking it.
        if (carriesToken(credentials) && !lookup.spoiled) this.#rememberTokenOwner(credentials, Promise.resolve(user?.Id));
        return user ? callerOf(user) : undefined;
      },
      getAsCaller: (pathname, query) => this.#callerJson(credentials, pathname, query),
      ...(alive ? { alive } : {}),
      ...(this.#kids ? { kids: { profileIds: scope.kidsProfileIds, deviceBound: scope.deviceBound, refused: (path: KidsRefusalPath) => this.#kids?.refused(path) } } : {}),
    });
  }

  /**
   * Household sign-in. Jellyfin's own AuthenticateByName is not scoped to a household; without this the household
   * hostname would be a generic login proxy for every Jellyfin user, administrators included. The name must belong to a
   * member of this household: it is looked up in Jellyfin's full user list, so a hidden member (left off the picker)
   * signs in by typing their name, matched case-insensitively as Jellyfin matches names. Jellyfin is then asked to sign
   * in that member by their own name, and the user it signs in must be that member, or the new session is revoked and
   * the sign-in refused.
   *
   * Only a sign-in that works is answered by Jellyfin. Every other attempt gets one of three fixed answers, no sooner
   * than #loginFailureDelayMs after it arrived, and none of them depends on whether the name is a member's:
   * - invalid_request, for a request Jellyfin would refuse whoever it named (no client metadata, or a body that is not
   *   a name and a password), decided before any name is looked up;
   * - jellyfin_unavailable, when Jellyfin's user list cannot be read, which is tried for a member and a non-member alike
   *   (a member's sign-in that Jellyfin fails to answer reads the list afresh, as a name not found in a reused one does);
   * - invalid_credentials, for everything else: a name that is no member's, and any answer Jellyfin gives a member but
   *   success, whatever its status.
   *
   * A name that has failed often from other clients waits first (see #loginNameDelayMs), a member's or not, on top of
   * that least time, so the wait tells nothing either. When too many wait already, it is refused at once, uncounted for
   * the name (429, again a member's or not); a client that leaves while it waits is not signed in at all.
   */
  async #proxyHouseholdLogin(request: IncomingMessage, response: ServerResponse, householdId: string, memberIds: string[], scope: KidsScope, gate: Gate): Promise<void> {
    const client = clientNetwork(this.#clientAddress(request));
    if (!this.#allowLoginAttempt(client)) {
      writeJson(response, 429, { error: 'too_many_login_attempts' });
      return;
    }
    // Household sign-in: what this sign-in began under, captured before anything is awaited and checked again before
    // its token is handed out (see #commitSignIn). Nothing of it is waited on for a household with the switch off.
    const generation = gate.required ? this.#login?.store.loginGeneration(householdId) : undefined;
    const started = performance.now();
    let nameDelay = 0;
    const fail = async (status: number, error: string) => {
      await atLeastSince(started, nameDelay + this.#loginFailureDelayMs);
      writeJson(response, status, { error });
    };
    const unavailable = () => fail(502, 'jellyfin_unavailable');
    let credentials: { Username: string; Pw: string } | undefined;
    try {
      credentials = loginCredentials(JSON.parse((await readLimitedBody(request, MAX_LOGIN_BODY_BYTES)).toString('utf8')) as unknown);
    } catch {
      credentials = undefined;
    }
    if (!credentials || !hasLoginClient(this.#carrierHeaders(request))) return fail(400, 'invalid_request');
    const nameKey = `${householdId}\u0000${credentials.Username.toLowerCase().slice(0, MAX_LOGIN_NAME_KEY)}`;
    const nameClientKey = `${client}\u0000${nameKey}`;
    const refuse = () => {
      this.#loginNameFailures.increment(nameKey);
      this.#loginNameClientFailures.increment(nameClientKey);
      return fail(401, 'invalid_credentials');
    };
    nameDelay = this.#knownNetworks.has(householdId, client) ? 0 : this.#loginNameDelayMs(nameKey, nameClientKey);
    if (nameDelay > 0) {
      const outcome = await this.#waitToSignIn(response, nameKey, nameDelay);
      if (outcome === 'left') return;
      if (outcome === 'full') {
        writeJson(response, 429, { error: 'too_many_login_attempts' }, { 'Retry-After': String(Math.ceil(nameDelay / 1000)) });
        return;
      }
    }
    let member: { Id: string; Name: string } | undefined;
    try {
      member = await this.#householdMember(memberIds, credentials.Username);
    } catch {
      return unavailable();
    }
    if (!member) {
      // On a device bound to Kids mode, a grown-up's name is refused exactly as a name that is no member's (same answer,
      // same least delay); only the count tells them apart.
      if (scope.deviceBound && await this.#householdMember([...scope.householdMemberIds], credentials.Username).catch(() => undefined)) this.#kids?.refused('sign_in');
      return refuse();
    }
    // An ended sign-in asks Jellyfin for nothing.
    if (gate.admission?.ended) return;
    const answer = await this.#authenticate(request, Buffer.from(JSON.stringify({ Username: member.Name, Pw: credentials.Pw })));
    if (answer?.status === 200) {
      let body: unknown;
      try {
        body = JSON.parse(decodedBody(answer.headers, answer.body, MAX_LOGIN_RESPONSE_BYTES).toString('utf8'));
      } catch {
        body = undefined;
      }
      const signedIn = signedInUser(body);
      if (signedIn?.userId.toLowerCase() === member.Id.toLowerCase()) {
        this.#loginNameFailures.delete(nameKey);
        this.#loginNameClientFailures.delete(nameClientKey);
        this.#knownNetworks.add(householdId, client);
        // After the password was right, so nobody else can cause it or learn from how long it takes.
        if (!await this.#isProtected(member)) {
          await this.#revoke(signedIn.token);
          return unavailable();
        }
        // On a bound device (bound since the sign-in began included), Jellyfin's administrators are looked up again if
        // the last result went stale meanwhile, so the synchronous rechecks of the scope (as the token is recorded and
        // published) have a current one; if Jellyfin cannot say, they fail closed (see KidsAdmin.scopeNow).
        if (gate.required) await this.#scopeOf(request, new URL(request.url ?? '/', 'http://localhost'), householdId, [...scope.householdMemberIds], false);
        // Set when it is a logout of this very token under way that refuses it: that logout signs it out, not this.
        const refusal = { loggingOut: false };
        let committed = await this.#commitSignIn(householdId, gate, generation, signedIn, (userId) => this.#inScopeNow(request, householdId, userId), refusal);
        const encoded = Buffer.from(JSON.stringify(withoutManagedTags(body)));
        // A recorded token is usable from here, rechecked now with nothing awaited before the answer that hands it out.
        if (typeof committed === 'object') committed = committed.publish(() => !response.destroyed && !gate.admission?.ended) ? 'pass' : 'revoke';
        if (committed !== 'pass') {
          if (committed === 'revoke' && !refusal.loggingOut) await this.#revoke(signedIn.token);
          return response.destroyed ? undefined : fail(committed === 'not_saved' ? 503 : 401, committed === 'not_saved' ? 'not_saved' : SIGN_IN_REQUIRED.error);
        }
        response.writeHead(200, sanitizedHeaders(answer.headers, encoded.length));
        response.end(encoded);
        return;
      }
      if (signedIn) await this.#revoke(signedIn.token);
      return refuse();
    }
    if (answer && answer.status < 500) return refuse();
    // Jellyfin did not answer, or failed: whether it is unavailable is decided as for a name that is no member's.
    try {
      await this.#jellyfinUsers(true);
    } catch {
      return unavailable();
    }
    return refuse();
  }

  /**
   * Jellyfin's obsolete sign-in by user ID (`POST /Users/{id}/Authenticate?pw=`), which no household host offers: it
   * is not scoped to a household, and no Jellyfin client in use signs in with it (they all use AuthenticateByName or
   * Quick Connect). Every call, a member's or not, right password or not, is counted against the same per-address
   * budget as a sign-in by name and gets the answer a refused sign-in by name gets, no sooner than #loginFailureDelayMs
   * after it arrived, without asking Jellyfin; so the answer tells nothing about the ID.
   */
  async #refuseSignInById(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.#allowLoginAttempt(clientNetwork(this.#clientAddress(request)))) {
      writeJson(response, 429, { error: 'too_many_login_attempts' });
      return;
    }
    const started = performance.now();
    // Read (and drop) the body as a sign-in by name does, so the two take the same course.
    await readLimitedBody(request, MAX_LOGIN_BODY_BYTES).catch(() => undefined);
    await atLeastSince(started, this.#loginFailureDelayMs);
    writeJson(response, 401, { error: 'invalid_credentials' });
  }

  /**
   * The member of the household whose name `username` is, as Jellyfin matches names, if any. A name not found in a
   * reused list is looked for again in a fresh one, so a member just added or renamed can sign in at once. Throws if
   * Jellyfin cannot list its users.
   */
  async #householdMember(memberIds: string[], username: string): Promise<{ Id: string; Name: string } | undefined> {
    const allowed = new Set(memberIds.map((id) => id.toLowerCase()));
    const target = username.toLowerCase();
    const find = (users: Array<{ Id: string; Name: string }>) =>
      users.find((user) => allowed.has(user.Id.toLowerCase()) && user.Name.toLowerCase() === target);
    const reused = this.#loginUsers !== undefined && Date.now() < this.#loginUsers.expires;
    const member = find(await this.#jellyfinUsers(false));
    return member || !reused ? member : find(await this.#jellyfinUsers(true));
  }

  /** Jellyfin's users, reused for LOGIN_USERS_TTL_MS unless `fresh`; a failed listing is not reused. */
  #jellyfinUsers(fresh: boolean): Promise<Array<{ Id: string; Name: string }>> {
    const now = Date.now();
    if (!fresh && this.#loginUsers && now < this.#loginUsers.expires) return this.#loginUsers.list;
    const list = (this.#users?.() ?? Promise.resolve([])).then((users) => {
      if (!Array.isArray(users)) throw new Error('Jellyfin users must be an array');
      return users.filter((user) => user && typeof user.Id === 'string' && typeof user.Name === 'string');
    });
    const entry = { list, expires: now + LOGIN_USERS_TTL_MS };
    this.#loginUsers = entry;
    list.catch(() => {
      if (this.#loginUsers === entry) this.#loginUsers = undefined;
    });
    return list;
  }

  /**
   * A sign-out through the household host, sent to Jellyfin as the client sent it, but only with a member's token:
   * Jellyfin ends the session of the token it reads first, which is the one GET /Users/Me answers for, so that token
   * must be a member's of the household (see #tokenIsMember). Any other, valid at Jellyfin or not, and a sign-out with no
   * token at all, gets the same fixed 401 as any other route, is never sent to Jellyfin and so revokes nothing, and
   * nothing is forgotten for it. The app forgets the sessions of a member's sign-out's tokens and keeps them back until
   * Jellyfin's request is over (see {@link HouseholdAppHandler.signingOut}): that is when Jellyfin answers, fails or
   * takes longer than #signOutTimeoutMs, never when the client leaves, as Jellyfin may still revoke the token after. So
   * it is not sent on when its client leaves, and is read whole before it is sent. Refused (503) when the app has too
   * many sign-outs at Jellyfin already. When Jellyfin cannot say whose the token is, it is forgotten all the same, as
   * for a sign-out Jellyfin did not answer, and not sent (502).
   */
  async #proxySignOut(
    request: IncomingMessage,
    response: ServerResponse,
    requestUrl: URL,
    householdId: string,
    memberIds: string[],
    app: HouseholdAppHandler,
    signedOut?: Promise<boolean>,
  ): Promise<void> {
    let body: Buffer;
    try {
      body = await readLimitedBody(request, MAX_LOGIN_BODY_BYTES);
    } catch {
      if (!response.destroyed) writeJson(response, 413, { error: 'request_too_large' });
      return;
    }
    const credentials = this.#credentials(request, requestUrl);
    let member: boolean | undefined;
    try {
      member = carriesToken(credentials) && await this.#tokenIsMember(credentials, memberIds);
    } catch {
      member = undefined;
    }
    if (member === false) {
      if (!response.destroyed) writeJson(response, 401, NOT_A_MEMBER);
      return;
    }
    const keys = tokenKeys(credentials);
    this.#forgetTokenOwners(keys);
    const done = app.signingOut(keys, { clientId: this.#clientAddress(request), householdId });
    if (!done) {
      if (!response.destroyed) writeJson(response, 503, { error: 'too_many_sign_outs' }, { 'Retry-After': '1' });
      return;
    }
    const headers: IncomingHttpHeaders = { ...request.headers, 'content-length': String(body.length) };
    let answer: WholeAnswer | undefined;
    try {
      if (member) answer = await this.#sendWhole(request, headers, body, { totalTimeoutMs: this.#signOutTimeoutMs, context: 'household sign-out' });
    } finally {
      done(answer !== undefined);
      this.#forgetTokenOwners(keys);
    }
    if (response.destroyed) return;
    // Refused here at once and sent to Jellyfin all the same, but not saved yet (the store keeps trying).
    if (signedOut && !await signedOut) writeJson(response, 503, { error: 'not_saved', code: 'not_saved' });
    else if (!answer) writeJson(response, 502, { error: 'jellyfin_unavailable' });
    else writeWhole(request, response, answer.status, answer.headers, answer.body);
  }

  /**
   * Sends a sign-in to Jellyfin with the client's own headers and reads the whole answer, or undefined if Jellyfin could
   * not be reached, did not answer within #loginTimeoutMs or its answer was too large.
   */
  async #authenticate(request: IncomingMessage, body: Buffer): Promise<WholeAnswer | undefined> {
    const headers: IncomingHttpHeaders = {
      ...request.headers,
      'content-type': 'application/json',
      'content-length': String(body.length),
      accept: 'application/json',
      'accept-encoding': 'identity',
    };
    delete headers['content-encoding'];
    return this.#sendWhole(request, headers, body, { idleTimeoutMs: this.#loginTimeoutMs, context: 'household login' });
  }

  /**
   * Sends `request` to Jellyfin with these headers and body, and reads the whole answer, or undefined if Jellyfin could
   * not be reached, went quiet for `idleTimeoutMs` or took `totalTimeoutMs` in all, or its answer was too large. Its
   * client leaving changes nothing.
   */
  async #sendWhole(
    request: IncomingMessage,
    headersInput: IncomingHttpHeaders,
    body: Buffer,
    options: { idleTimeoutMs?: number; totalTimeoutMs?: number; context: string },
  ): Promise<WholeAnswer | undefined> {
    const exchange = this.#exchange();
    const { context } = options;
    return new Promise((settle) => {
      let timer: NodeJS.Timeout | undefined;
      const resolve = (answer: WholeAnswer | undefined) => {
        clearTimeout(timer);
        settle(answer);
      };
      const headers = { ...headersInput };
      delete headers['transfer-encoding'];
      delete headers.expect;
      const upstream = this.#transport().request(this.#requestOptions(request, headers), (upstreamResponse) => {
        const chunks: Buffer[] = [];
        let size = 0;
        upstreamResponse.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_LOGIN_RESPONSE_BYTES) upstreamResponse.destroy(new Error(`${context} response is too large`));
          else chunks.push(chunk);
        });
        upstreamResponse.on('error', (error) => {
          exchange.error('upstream', `${context} response`, error);
          resolve(undefined);
        });
        // An upstream reset mid-body ends the answer without 'end' (or an error): it is no answer at all.
        upstreamResponse.once('close', () => {
          if (!upstreamResponse.complete) resolve(undefined);
        });
        upstreamResponse.once('end', () => {
          const answer = Buffer.concat(chunks);
          const relayed: IncomingHttpHeaders = { ...upstreamResponse.headers, 'content-length': String(answer.length) };
          delete relayed['transfer-encoding'];
          resolve({ status: upstreamResponse.statusCode ?? 502, headers: relayed, body: answer });
        });
      });
      if (options.idleTimeoutMs !== undefined) upstream.setTimeout(options.idleTimeoutMs, () => upstream.destroy(new Error(`${context} timed out`)));
      if (options.totalTimeoutMs !== undefined) timer = setTimeout(() => upstream.destroy(new Error(`${context} timed out`)), options.totalTimeoutMs);
      upstream.on('error', (error) => {
        exchange.error('upstream', `${context} request`, error);
        resolve(undefined);
      });
      upstream.end(body);
    });
  }

  /** Whether a member is blocked from other households' titles, now if not before (see protectMember), in #loginTimeoutMs. */
  async #isProtected(member: { Id: string; Name: string }): Promise<boolean> {
    if (!this.#protectMember) return true;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.#protectMember(member),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out; it goes on, so signing in again may work')), this.#loginTimeoutMs); }),
      ]);
      return true;
    } catch (error) {
      console.warn(JSON.stringify({
        level: 'warn',
        message: 'household sign-in refused: the member could not be blocked from other households\' titles',
        ...(error instanceof JellyfinError ? { status: error.status } : errorMetadata(error)),
      }));
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Whether a sign-in's token may be handed out. With the switch off (as on main) it passes unless the switch was
   * turned on since it began (its connection was then ended), so it is signed out instead. On a household that requires
   * sign-in the token is recorded under the session it began on (GrantStore.addLoginToken), and saved: its LoginGrant,
   * which the caller publishes as it answers (failing that, it is signed out); `pass` when it is already this session's
   * for this user; a token already recorded elsewhere (pending included) is refused and left alone (`refuse`); anything
   * else is signed out once (`revoke`), or refused as not saved (`not_saved`, also signed out). `inScope` (the
   * household's members, on a bound device its Kids scope, as they are now) is checked as the token is recorded and as
   * it is published, and so is that no logout of this token is under way (see #revoke; `refusal.loggingOut` is set when that
   * is what refuses it, so the caller does not sign it out a second time).
   */
  async #commitSignIn(
    householdId: string, gate: Gate, generation: string | undefined, signedIn: { token: string; userId: string }, inScope: (userId: string) => boolean,
    refusal: { loggingOut: boolean },
  ): Promise<LoginGrant | 'pass' | 'refuse' | 'revoke' | 'not_saved'> {
    const store = this.#login?.store;
    if (!store) return 'pass';
    if (!gate.required || generation === undefined || gate.sessionId === undefined) {
      return gate.admission?.ended || store.loginRequired(householdId) ? 'revoke' : 'pass';
    }
    const outcome = await store.addLoginToken({
      householdId,
      generation,
      sessionId: gate.sessionId,
      viaToken: gate.viaToken,
      hash: tokenHash(signedIn.token),
      userId: signedIn.userId,
      allowed: () => {
        if (!inScope(signedIn.userId)) return false;
        if (!this.#loggingOut.has(tokenHash(signedIn.token))) return true;
        refusal.loggingOut = true;
        return false;
      },
    }).catch((error: unknown) => {
      console.warn(JSON.stringify({ level: 'warn', message: 'household sign-in token could not be recorded', error: error instanceof Error ? error.message : String(error) }));
      return 'changed' as const;
    });
    if (typeof outcome === 'object') return outcome;
    if (outcome === 'owned') {
      if (gate.admission?.ended) return 'refuse';
      if (inScope(signedIn.userId)) return 'pass';
      await store.endLoginToken(householdId, tokenHash(signedIn.token)).catch(() => undefined);
      return 'revoke';
    }
    if (outcome === 'conflict') return 'refuse';
    if (outcome === 'not_saved') {
      void this.#revoke(signedIn.token);
      return 'not_saved';
    }
    return 'revoke';
  }

  /** Whether `userId` is in the request's scope as it is now: a member, and on a bound device a kids profile. */
  #inScopeNow(request: IncomingMessage, householdId: string, userId: string): boolean {
    const members = this.#memberIds(householdId) ?? [];
    if (!this.#kids) return isMemberId([...members], userId);
    const deviceIds = requestDeviceIds(request.rawHeaders, jellyfinQueryPairs(new URL(request.url ?? '/', 'http://localhost').searchParams));
    return isMemberId([...this.#kids.scopeNow(householdId, members, deviceIds).effectiveMemberIds], userId);
  }

  /**
   * Signs a session out at Jellyfin. Best effort: a failure is only logged. Never a token a record of household sign-in
   * holds, published or pending (Jellyfin may hand one token out twice): a cleanup must not end a sign-in that was let
   * in or may yet be. Nor one whose logout is under way already (a cleanup's, or a client's own sign-out): that one
   * signs it out. While the logout is under way no sign-in records that token (see #commitSignIn), so none is let in
   * that Jellyfin is about to sign out. The limits: a logout that timed out here may still reach Jellyfin later, and a
   * sign-in refused because a logout was under way is not signed out again should that logout fail.
   */
  async #revoke(token: string): Promise<void> {
    const hash = tokenHash(token);
    if (this.#login?.store.loginTokenHeld(hash) || this.#loggingOut.has(hash)) return;
    const release = this.#reserveLogout([hash]);
    try {
      await this.#logout(token);
    } finally {
      release();
    }
  }

  /** Reserves the logout of each of `hashes` (token hashes, see #revoke); the function it returns releases them, once. */
  #reserveLogout(hashes: string[]): () => void {
    for (const hash of hashes) this.#loggingOut.set(hash, (this.#loggingOut.get(hash) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const hash of hashes) {
        const left = (this.#loggingOut.get(hash) ?? 1) - 1;
        if (left > 0) this.#loggingOut.set(hash, left);
        else this.#loggingOut.delete(hash);
      }
    };
  }

  async #logout(token: string): Promise<void> {
    const authorization = `MediaBrowser Client="JellyPass", Device="JellyPass", DeviceId="jellypass-household-gateway", Version="1.0", Token="${encodeURIComponent(token)}"`;
    try {
      const response = await this.#fetch(this.#targetUrl('/Sessions/Logout'), {
        method: 'POST',
        headers: { Authorization: authorization },
        signal: AbortSignal.timeout(15_000),
      });
      await response.body?.cancel();
    } catch (error) {
      console.warn(JSON.stringify({ level: 'warn', message: 'household login revoke failed', error: error instanceof Error ? error.message : String(error) }));
    }
  }

  async #proxy(request: IncomingMessage, response: ServerResponse): Promise<void> {
    await new Promise<void>((resolve) => {
      const exchange = this.#exchange();
      const upstream = this.#transport().request(this.#requestOptions(request), (upstreamResponse) => {
        relayResponse(request, upstreamResponse, response, exchange, resolve);
      });
      guardUpstream(upstream, response, exchange, resolve);
      request.on('error', (error) => {
        exchange.error('client', 'proxy client request', error);
        upstream.destroy();
      });
      request.once('aborted', () => {
        exchange.clientGone();
        upstream.destroy();
      });
      request.pipe(upstream);
    });
  }

  /**
   * Jellyfin web's page with the TV add-on's `<script>` added (see {@link TvAssets.inject}). It is asked for whole,
   * unencoded and unconditionally; a 200 `text/html` answer gets the tag, and is sent with its other headers (Jellyfin's
   * own security headers among them) as Jellyfin sent them, but `no-store` and without validators, which no longer
   * describe it. Anything else (another status, another type, an encoded or oversized body, a page with no `</head>`)
   * is relayed exactly as Jellyfin sent it. A HEAD is asked as a GET, so its headers are the GET's.
   */
  async #proxyWebPage(request: IncomingMessage, response: ServerResponse, tv: TvAssets): Promise<void> {
    const headers: IncomingHttpHeaders = { ...request.headers };
    for (const name of CHANGED_ANSWER_DROPPED_REQUEST_HEADERS) delete headers[name];
    headers['accept-encoding'] = 'identity';
    const head = request.method === 'HEAD';
    await new Promise<void>((resolve) => {
      const exchange = this.#exchange();
      const upstream = this.#transport().request({ ...this.#requestOptions(request, headers), method: 'GET' }, (upstreamResponse) => {
        const encoding = upstreamResponse.headers['content-encoding'];
        const declared = Number(upstreamResponse.headers['content-length']);
        const html = upstreamResponse.statusCode === 200
          && /^text\/html\s*(?:;|$)/i.test(upstreamResponse.headers['content-type'] ?? '')
          && (encoding === undefined || encoding.trim().toLowerCase() === 'identity')
          && !(declared > MAX_WEB_PAGE_BYTES);
        const relay = (prefix: Buffer[]) => {
          if (head) {
            writeStreamedHead(request, response, upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
            upstreamResponse.destroy();
            if (!response.writableEnded) response.end();
            return resolve();
          }
          relayResponse(request, upstreamResponse, response, exchange, resolve, prefix);
        };
        if (!html) return relay([]);
        const chunks: Buffer[] = [];
        let size = 0;
        const onData = (chunk: Buffer) => {
          size += chunk.length;
          chunks.push(chunk);
          if (size <= MAX_WEB_PAGE_BYTES) return;
          upstreamResponse.off('data', onData);
          upstreamResponse.off('end', onEnd);
          upstreamResponse.pause();
          relay(chunks);
        };
        const onEnd = () => {
          if (response.headersSent) return resolve();
          const page = Buffer.concat(chunks);
          const injected = tv.inject(page);
          if (!injected) {
            writeWhole(request, response, 200, upstreamResponse.headers, page);
            return resolve();
          }
          const answer: IncomingHttpHeaders = { ...upstreamResponse.headers };
          for (const name of WEB_PAGE_DROPPED_RESPONSE_HEADERS) delete answer[name];
          writeWhole(request, response, 200, { ...answer, ...NEVER_STORE, 'content-length': String(injected.length) }, injected);
          resolve();
        };
        upstreamResponse.on('data', onData);
        upstreamResponse.once('end', onEnd);
        upstreamResponse.on('error', (error) => {
          exchange.error('upstream', 'web page response', error);
          if (!response.headersSent) writeJson(response, 502, { error: 'jellyfin_unavailable' });
          else response.destroy();
          resolve();
        });
        upstreamResponse.once('close', () => {
          if (upstreamResponse.complete || response.headersSent) return;
          writeJson(response, 502, { error: 'jellyfin_unavailable' });
          resolve();
        });
      });
      guardUpstream(upstream, response, exchange, resolve);
      upstream.end();
    });
  }

  /**
   * The household's profile picker: Jellyfin's own public list, narrowed to the household's members. Jellyfin leaves
   * hidden (and disabled) users off it, and so does the picker; a hidden member signs in by name instead. Jellyfin gives
   * each user's whole object, policy included; only {@link PUBLIC_USER_FIELDS} are relayed.
   */
  async #proxyPublicUsers(request: IncomingMessage, response: ServerResponse, memberIds: string[]): Promise<void> {
    const allowed = new Set(memberIds.map((id) => id.toLowerCase()));
    await this.#proxyJson(request, response, 'invalid_jellyfin_public_users', (value) => {
      if (!Array.isArray(value)) throw new Error('public users must be an array');
      return value.filter((user): user is Record<string, unknown> =>
        Boolean(user) && typeof user === 'object' && !Array.isArray(user) &&
        typeof (user as Record<string, unknown>).Id === 'string' &&
        allowed.has(((user as Record<string, unknown>).Id as string).toLowerCase())
      ).map((user) => Object.fromEntries(Object.entries(user).filter(([name]) => PUBLIC_USER_FIELDS.has(name)))).map((user) =>
        // Jellyfin reports HasPassword=true even for empty passwords, which makes its web client
        // prompt for a password. Members marked passwordless in JellyPass sign in with one tap.
        this.#isPasswordless(user.Id as string) ? { ...user, HasPassword: false, HasConfiguredPassword: false } : user
      );
    }, { failClosed: true });
  }

  /**
   * A Jellyfin user listing narrowed to the household's members, in Jellyfin's own order and schema: Jellyfin lists every
   * user to any signed-in caller (`GET /Users`), every remote-controllable session to one allowed to control others'
   * (`GET /Sessions`), and every SyncPlay group with its participants' names to anyone (`GET /SyncPlay/List`,
   * `GET /SyncPlay/{id}`). Only members' users, sessions all of whose users are members, and groups all of whose
   * participants are members are kept; a single group that is not gets the fixed 404. Fails closed (see #proxyJson):
   * only Jellyfin's 200 is relayed, narrowed.
   */
  async #proxyUserList(request: IncomingMessage, response: ServerResponse, list: UserList, memberIds: string[]): Promise<void> {
    const member = (id: unknown) => typeof id === 'string' && isMemberId(memberIds, id);
    if (list === 'users') {
      await this.#proxyJson(request, response, 'invalid_jellyfin_users', (value) => withoutManagedTags(jsonObjects(value).filter((user) => member(user.Id))), { failClosed: true });
      return;
    }
    if (list === 'sessions') {
      await this.#proxyJson(request, response, 'invalid_jellyfin_sessions', (value) => withoutManagedTags(jsonObjects(value).filter((session) =>
        isHouseholdSession(session, memberIds))), { failClosed: true });
      return;
    }
    let ours: (group: unknown) => boolean;
    try {
      ours = await this.#householdSyncPlayGroup(memberIds);
    } catch {
      writeJson(response, 502, { error: 'jellyfin_unavailable' });
      return;
    }
    if (list === 'syncPlayGroups') {
      await this.#proxyJson(request, response, 'invalid_jellyfin_syncplay_groups', (value) => jsonObjects(value).filter(ours), { failClosed: true });
      return;
    }
    await this.#proxyJson(request, response, 'invalid_jellyfin_syncplay_group', (value) => ours(value) ? value : REFUSED, { failClosed: true });
  }

  /**
   * Whether every session a request acts on (see {@link remoteSessionIds}) is the household's own, by the rule its
   * listing goes by. Jellyfin lets a user control anyone's session with a policy that allows it, and checks nobody on
   * some of these routes. Read from Jellyfin each time, as a session's ID stays the same when another user signs in on
   * its device. Throws if Jellyfin's sessions cannot be read.
   */
  async #householdSessions(sessionIds: readonly string[], memberIds: readonly string[]): Promise<boolean> {
    if (!this.#sessions) throw new Error('Jellyfin sessions are not available');
    const sessions = await this.#sessions();
    return sessionIds.every((sessionId) => {
      const named = sessions.filter((session) => typeof session?.Id === 'string' && session.Id.toLowerCase() === sessionId.toLowerCase());
      return named.length > 0 && named.every((session) => isHouseholdSession(session, memberIds));
    });
  }

  /**
   * Whether a SyncPlay group as Jellyfin describes it (`GroupInfoDto`) is the household's own: it has at least one
   * participant, and all of them are members. SyncPlay names participants only by name, so they are matched to the
   * members' names (Jellyfin's are unique in any case). Throws if Jellyfin's user list cannot be read.
   */
  async #householdSyncPlayGroup(memberIds: string[]): Promise<(group: unknown) => boolean> {
    const allowed = new Set(memberIds.map(userIdKey));
    const names = new Set((await this.#jellyfinUsers(false)).filter((user) => allowed.has(userIdKey(user.Id))).map((user) => user.Name.toLowerCase()));
    return (group) => {
      const participants = group && typeof group === 'object' && !Array.isArray(group) ? (group as Record<string, unknown>).Participants : undefined;
      return Array.isArray(participants) && participants.length > 0
        && participants.every((name) => typeof name === 'string' && names.has(name.toLowerCase()));
    };
  }

  /**
   * Joining a SyncPlay group (`POST /SyncPlay/Join`, `{"GroupId": ...}`): Jellyfin 10.11 lets anyone join any group by
   * its ID (SyncPlayManager.JoinGroup checks only the caller's SyncPlay access and the group's existence), and then sends
   * the joiner the group's participants' names over the WebSocket (`GroupJoined`, `UserJoined`). On a household host
   * only a group that is the household's own (see #householdSyncPlayGroup), as Jellyfin's GET /SyncPlay/{id} describes
   * it to the caller, may be joined; any other group, and one Jellyfin does not have, gets the fixed 404 without the
   * join reaching Jellyfin. Jellyfin is sent the checked group ID alone, so it joins no other. Every other SyncPlay
   * route acts on the group the caller's session is already in, so needs no check of its own.
   */
  async #proxySyncPlayJoin(request: IncomingMessage, response: ServerResponse, requestUrl: URL, memberIds: string[]): Promise<void> {
    let groupId: string | undefined;
    try {
      groupId = syncPlayJoinGroupId(await readLimitedBody(request, MAX_LOGIN_BODY_BYTES));
    } catch {
      if (!response.destroyed) writeJson(response, 413, { error: 'request_too_large' });
      return;
    }
    if (groupId === undefined) {
      writeJson(response, 400, { error: 'invalid_request' });
      return;
    }
    try {
      const credentials = this.#credentials(request, requestUrl);
      const url = this.#targetUrl(`/SyncPlay/${groupId}`);
      for (const [name, value] of credentials.query) url.searchParams.append(name, value);
      const groupResponse = await this.#fetch(url, { headers: credentials.headers, signal: AbortSignal.timeout(15_000) });
      if (groupResponse.status >= 500) {
        await groupResponse.body?.cancel().catch(() => undefined);
        throw new Error(`Jellyfin GET /SyncPlay/{id} returned ${groupResponse.status}`);
      }
      const group = groupResponse.status === 200 ? await groupResponse.json().catch(() => undefined) as unknown : undefined;
      if (groupResponse.status !== 200) await groupResponse.body?.cancel().catch(() => undefined);
      if (!(await this.#householdSyncPlayGroup(memberIds))(group)) {
        writeJson(response, 404, { error: 'item_not_found' });
        return;
      }
    } catch {
      writeJson(response, 502, { error: 'jellyfin_unavailable' });
      return;
    }
    const body = Buffer.from(JSON.stringify({ GroupId: groupId }));
    const headers: IncomingHttpHeaders = { ...request.headers, 'content-type': 'application/json', 'content-length': String(body.length) };
    delete headers['content-encoding'];
    const answer = await this.#sendWhole(request, headers, body, { totalTimeoutMs: 15_000, context: 'household SyncPlay join' });
    if (response.destroyed) return;
    if (!answer) writeJson(response, 502, { error: 'jellyfin_unavailable' });
    else writeWhole(request, response, answer.status, answer.headers, answer.body);
  }

  /** `unlocked`: on a household that requires household sign-in, whether this device is signed in to it. */
  async #proxyBrandingConfiguration(request: IncomingMessage, response: ServerResponse, unlocked?: boolean): Promise<void> {
    await this.#proxyJson(request, response, 'invalid_jellyfin_branding_configuration', (value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('branding configuration must be an object');
      }
      const branding = value as Record<string, unknown>;
      const existingCss = typeof branding.CustomCss === 'string' ? branding.CustomCss.trim() : '';
      const existingDisclaimer = typeof branding.LoginDisclaimer === 'string' ? branding.LoginDisclaimer.trim() : '';
      const styleElement = `<style id="jellypass-household-profile-picker">${HOUSEHOLD_LOGIN_CSS}</style>`;
      // A household that requires household sign-in links its page from Jellyfin web's login screen.
      const notice = unlocked === undefined ? '' : unlocked
        ? `<p id="jellypass-household-sign-in">This device is signed in to the household. <a href="${LOGIN_PAGE_PATH}?next=%2Fweb%2F">Sign this device out</a></p>`
        : `<p id="jellypass-household-sign-in"><a href="${LOGIN_PAGE_PATH}?next=%2Fweb%2F">Sign in to this household</a> to see its profiles.</p>`;
      return {
        ...branding,
        CustomCss: existingCss ? `${existingCss}\n${HOUSEHOLD_LOGIN_CSS}` : HOUSEHOLD_LOGIN_CSS,
        LoginDisclaimer: [existingDisclaimer, notice, styleElement].filter(Boolean).join('\n'),
      };
    });
  }

  /**
   * Whether the request's own credentials belong to a Jellyfin user who is every one of `userIds` (see
   * {@link userScopedIds}), is a member of the household and may see every one of `itemIds` (see {@link itemScopedIds}).
   * Jellyfin administrators are not exempt: on a household host no one acts as another user. Throws if Jellyfin cannot
   * be reached.
   */
  async #callerMay(request: IncomingMessage, requestUrl: URL, memberIds: string[], userIds: string[], itemIds: string[]): Promise<boolean> {
    const current = await this.#currentUser(request, requestUrl);
    if (!current || !isMemberId(memberIds, current.user.Id)) return false;
    if (userIds.some((userId) => userIdKey(userId) !== userIdKey(current.user.Id))) return false;
    for (const itemId of itemIds) {
      const itemResponse = await this.#fetch(this.#targetUrl(
        `/Users/${encodeURIComponent(current.user.Id)}/Items/${encodeURIComponent(itemId)}${current.suffix}`,
      ), {
        headers: current.headers,
        signal: AbortSignal.timeout(15_000),
      });
      await itemResponse.body?.cancel();
      if (!itemResponse.ok) return false;
    }
    return true;
  }

  /**
   * The Jellyfin user the request's own credentials (authorization headers or token query parameters) belong to, as
   * Jellyfin's GET /Users/Me reports it, or undefined if Jellyfin rejects them. Throws if Jellyfin cannot be reached.
   */
  async #currentUser(request: IncomingMessage, requestUrl: URL): Promise<{ user: CurrentUser; headers: Headers; suffix: string } | undefined> {
    return this.#userFor(this.#credentials(request, requestUrl));
  }

  /**
   * The request's own credentials, exactly as the client gave them, legacy forms included (X-Emby-Token,
   * X-Emby-Authorization, X-MediaBrowser-Token, the Emby scheme, api_key). They are never rewritten into another form:
   * Jellyfin 12 disabled the legacy ones, and translating them would turn them back on. So Jellyfin itself decides, on
   * every version, whether they are valid and which one it reads first, for the check as for the relayed request; on
   * Jellyfin 12 a legacy-only request is refused (fixed 401), as Jellyfin refuses it.
   */
  #credentials(request: IncomingMessage, requestUrl: URL): JellyfinCredentials {
    const headers = new Headers({ Accept: 'application/json' });
    const query = new URLSearchParams();
    // On a household that requires sign-in, what strictToken read (as the relayed request carries it too).
    const presented = this.#presented.get(request);
    for (const name of TOKEN_HEADERS) {
      const value = presented ? presented.headers.get(name) : request.headers[name];
      if (typeof value === 'string') headers.set(name, value);
    }
    for (const [name, value] of presented ? presented.query : jellyfinQueryPairs(requestUrl.searchParams)) {
      if (TOKEN_PARAMETERS.has(name.toLowerCase()) && value) {
        query.append(name, value);
      }
    }
    return { headers, query };
  }

  /** `headers` (the request's, by default) with its token headers as strictToken read them, if it did. */
  #carrierHeaders(request: IncomingMessage, headersInput: IncomingHttpHeaders = request.headers): IncomingHttpHeaders {
    const headers = { ...headersInput };
    const presented = this.#presented.get(request);
    if (presented) for (const name of TOKEN_HEADERS) headers[name] = presented.headers.get(name);
    for (const name of TOKEN_HEADERS) if (headers[name] === undefined) delete headers[name];
    return headers;
  }

  /**
   * Whether credentials that carry a Jellyfin token (see {@link carriesToken}) belong to a member of the household, as
   * Jellyfin's GET /Users/Me reports it; true for credentials without one, which Jellyfin answers as anyone's. Who a
   * token belongs to never changes, so it is reused for TOKEN_OWNER_TTL_MS, as is Jellyfin's rejecting it (a sign-out
   * through a household host forgets its tokens at once); membership is checked afresh every time. Throws if Jellyfin
   * cannot be reached or fails.
   */
  async #tokenIsMember(credentials: JellyfinCredentials, memberIds: string[]): Promise<boolean> {
    if (!carriesToken(credentials)) return true;
    const key = credentialKey(credentials) as string;
    const now = Date.now();
    const entry = this.#tokenOwners.get(key);
    const owner = await (entry && entry.expires > now
      ? entry.owner
      : this.#rememberTokenOwner(credentials, this.#userFor(credentials, { serverErrorsThrow: true }).then((current) => current?.user.Id)));
    return owner !== undefined && isMemberId(memberIds, owner);
  }

  /**
   * Keeps whom credentials that carry a token belong to (see #tokenIsMember) for TOKEN_OWNER_TTL_MS; a failure is not
   * kept. Kept while Jellyfin is still being asked too, so a sign-out of one of its tokens meanwhile forgets it (see
   * #forgetTokenOwners) and an answer from before Jellyfin revoked the token is never kept.
   */
  #rememberTokenOwner(credentials: JellyfinCredentials, owner: Promise<string | undefined>): Promise<string | undefined> {
    const key = credentialKey(credentials) as string;
    const created = { owner, tokenKeys: tokenKeys(credentials), expires: Date.now() + TOKEN_OWNER_TTL_MS };
    this.#tokenOwners.delete(key);
    this.#tokenOwners.set(key, created);
    while (this.#tokenOwners.size > MAX_TOKEN_OWNERS) this.#tokenOwners.delete(this.#tokenOwners.keys().next().value as string);
    owner.catch(() => {
      if (this.#tokenOwners.get(key) === created) this.#tokenOwners.delete(key);
    });
    return owner;
  }

  /**
   * Forgets whom credentials holding any of these tokens (hashes, as {@link tokenKeys}) belong to, those still being
   * asked included, and spoils the app's verifications of them now at Jellyfin so their answers are not kept.
   */
  #forgetTokenOwners(keys: readonly string[]): void {
    if (!keys.length) return;
    const forgotten = new Set(keys);
    for (const [key, entry] of this.#tokenOwners) {
      if (entry.tokenKeys.some((tokenKey) => forgotten.has(tokenKey))) this.#tokenOwners.delete(key);
    }
    for (const lookup of this.#ownerLookups) {
      if (lookup.tokenKeys.some((tokenKey) => forgotten.has(tokenKey))) lookup.spoiled = true;
    }
  }

  /**
   * See {@link #currentUser}. With `serverErrorsThrow`, a 5xx from Jellyfin throws like an unreachable Jellyfin instead
   * of counting as rejected credentials.
   */
  async #userFor(
    credentials: JellyfinCredentials,
    options: { serverErrorsThrow?: boolean } = {},
  ): Promise<{ user: CurrentUser; headers: Headers; suffix: string } | undefined> {
    const { headers } = credentials;
    const suffix = credentials.query.size ? `?${credentials.query}` : '';
    const currentUserResponse = await this.#fetch(this.#targetUrl(`/Users/Me${suffix}`), {
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (!currentUserResponse.ok) {
      await currentUserResponse.body?.cancel();
      if (options.serverErrorsThrow && currentUserResponse.status >= 500) {
        throw new Error(`Jellyfin GET /Users/Me returned ${currentUserResponse.status}`);
      }
      return undefined;
    }
    const currentUser = await currentUserResponse.json() as { Id?: unknown; Name?: unknown; Policy?: unknown };
    if (typeof currentUser.Id !== 'string' || !currentUser.Id) return undefined;
    const policy = currentUser.Policy && typeof currentUser.Policy === 'object' ? currentUser.Policy as CurrentUser['Policy'] : undefined;
    return {
      user: {
        Id: currentUser.Id,
        ...(typeof currentUser.Name === 'string' ? { Name: currentUser.Name } : {}),
        ...(policy ? { Policy: policy } : {}),
      },
      headers,
      suffix,
    };
  }

  /**
   * A Jellyfin GET made with the caller's own credentials, so Jellyfin answers with what that caller may see. Never
   * follows a redirect; reads at most MAX_CALLER_JSON_BYTES. Errors name only the path and status.
   */
  async #callerJson(credentials: JellyfinCredentials, pathname: string, query: URLSearchParams): Promise<unknown> {
    const url = this.#targetUrl(pathname);
    for (const [name, value] of query) url.searchParams.append(name, value);
    for (const [name, value] of credentials.query) url.searchParams.append(name, value);
    const response = await this.#fetch(url, {
      headers: credentials.headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Jellyfin GET ${pathname} returned ${response.status}`);
    }
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_CALLER_JSON_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Jellyfin GET ${pathname} response is too large`);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > MAX_CALLER_JSON_BYTES) throw new Error(`Jellyfin GET ${pathname} response is too large`);
        chunks.push(chunk);
      }
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    } catch {
      throw new Error(`Jellyfin GET ${pathname} returned invalid JSON`);
    }
  }

  /**
   * Relays a Jellyfin JSON answer through `transform`. With `failClosed`, for answers that reveal users, only a 200 is
   * relayed (transformed): a 401 or 404 gets the fixed answer of that status, any other 4xx a fixed
   * `{"error":"jellyfin_refused"}`, a 5xx `502 jellyfin_unavailable`, and any other status `502` with
   * `invalidResponseCode`, so no other answer's body (a 201 that lists someone, say) is ever relayed. Without it, any
   * answer but a 200 is relayed as it is.
   */
  async #proxyJson(
    request: IncomingMessage,
    response: ServerResponse,
    invalidResponseCode: string,
    transform: (value: unknown) => unknown | typeof REFUSED,
    options: { failClosed?: boolean } = {},
  ): Promise<void> {
    await new Promise<void>((resolve) => {
      const headers: IncomingHttpHeaders = { ...request.headers };
      // Asked without the client's body, if it sent one, so without its length either.
      for (const name of [...CHANGED_ANSWER_DROPPED_REQUEST_HEADERS, 'content-length', 'transfer-encoding', 'expect']) delete headers[name];
      headers['accept-encoding'] = 'identity';
      const exchange = this.#exchange();
      const upstream = this.#transport().request(this.#requestOptions(request, headers), (upstreamResponse) => {
        const chunks: Buffer[] = [];
        let size = 0;
        upstreamResponse.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_TRANSFORMED_JSON_BYTES) upstreamResponse.destroy(new Error('JSON response is too large'));
          else chunks.push(chunk);
        });
        upstreamResponse.on('error', (error) => {
          exchange.error('upstream', 'proxy upstream response', error);
          if (!response.headersSent) writeJson(response, 502, { error: 'jellyfin_unavailable' });
          resolve();
        });
        upstreamResponse.once('close', () => {
          if (upstreamResponse.complete) return;
          if (!response.headersSent) writeJson(response, 502, { error: 'jellyfin_unavailable' });
          resolve();
        });
        upstreamResponse.once('end', () => {
          if (response.headersSent) return resolve();
          if (upstreamResponse.statusCode !== 200 && options.failClosed) {
            const status = upstreamResponse.statusCode ?? 502;
            if (status === 401) writeJson(response, 401, NOT_A_MEMBER);
            else if (status === 404) writeJson(response, 404, { error: 'item_not_found' });
            else if (status >= 400 && status < 500) writeJson(response, status, { error: 'jellyfin_refused' });
            else if (status >= 500) writeJson(response, 502, { error: 'jellyfin_unavailable' });
            else writeJson(response, 502, { error: invalidResponseCode });
            return resolve();
          }
          let body: Buffer;
          try {
            body = decodedBody(upstreamResponse.headers, Buffer.concat(chunks), MAX_TRANSFORMED_JSON_BYTES);
          } catch {
            writeJson(response, 502, { error: invalidResponseCode });
            return resolve();
          }
          if (upstreamResponse.statusCode !== 200) {
            response.writeHead(upstreamResponse.statusCode ?? 502, sanitizedHeaders(upstreamResponse.headers, body.length));
            response.end(body);
            return resolve();
          }
          try {
            const transformed = transform(JSON.parse(body.toString('utf8')) as unknown);
            if (transformed === REFUSED) {
              writeJson(response, 404, { error: 'item_not_found' });
              return resolve();
            }
            const encoded = Buffer.from(JSON.stringify(transformed));
            response.writeHead(200, sanitizedHeaders(upstreamResponse.headers, encoded.length));
            response.end(encoded);
          } catch {
            writeJson(response, 502, { error: invalidResponseCode });
          }
          resolve();
        });
      });
      guardUpstream(upstream, response, exchange, resolve);
      upstream.end();
    });
  }

  #requestOptions(request: IncomingMessage, headersInput?: IncomingHttpHeaders): RequestOptions {
    // Jellyfin gets the credentials identity was checked with: one value per token header, no repeated token parameter.
    const headers = this.#carrierHeaders(request, headersInput);
    // A device secret never reaches Jellyfin (or its logs): neither its header nor its cookie.
    delete headers[DEVICE_HEADER];
    if (headers.cookie !== undefined) {
      const kept = joinedHeader(headers.cookie).split(';').filter((part) => part.split('=', 1)[0]?.trim() !== DEVICE_COOKIE).join(';').trim();
      if (kept) headers.cookie = kept;
      else delete headers.cookie;
    }
    headers.host = this.#target.host;
    if (request.headers.host) headers['x-forwarded-host'] = request.headers.host;
    // Jellyfin (with JellyPass in KnownProxies) and its logs see the household client rather than this gateway only if
    // each hop appends its own peer. Existing entries are kept: Jellyfin decides which of them it trusts.
    const peer = normaliseIp(request.socket.remoteAddress);
    if (peer) {
      const forwardedFor = joinedHeader(headers['x-forwarded-for']);
      headers['x-forwarded-for'] = forwardedFor ? `${forwardedFor}, ${peer}` : peer;
    }
    headers['x-forwarded-proto'] ??= 'encrypted' in request.socket && request.socket.encrypted ? 'https' : 'http';
    headers['x-real-ip'] ??= this.#clientAddress(request);
    // A page JellyPass encoded carries a weak tag (see html-response.ts), which Jellyfin would never match as it is.
    if (headers['if-none-match'] !== undefined) headers['if-none-match'] = strongIfNoneMatch(headers['if-none-match']);
    return {
      protocol: this.#target.protocol,
      hostname: this.#target.hostname,
      port: this.#target.port || (this.#target.protocol === 'https:' ? 443 : 80),
      method: request.method,
      path: targetPath(this.#target, this.#presented.get(request)?.target ?? request.url ?? '/'),
      headers,
      // A connection household sign-in ended (see Connections) starts no upstream request: it fails before connecting.
      ...(this.#admissions.get(request)?.ended ? { signal: AbortSignal.abort() } : {}),
    };
  }

  #clientAddress(request: IncomingMessage): string {
    return this.#clientIp.resolve(request.socket.remoteAddress, request.headers['x-forwarded-for']);
  }

  #transport(): typeof http | typeof https {
    return this.#target.protocol === 'https:' ? https : http;
  }

  /**
   * Every call the gateway itself makes to Jellyfin: each carries a caller's token, so none follows a redirect (see
   * redirectRefusal). It throws at one, so the caller is told Jellyfin is unavailable, not that their token is wrong.
   */
  async #fetch(url: URL, init: RequestInit): Promise<Response> {
    const response = await fetch(url, { ...init, redirect: 'manual' });
    const refusal = redirectRefusal('Jellyfin', response, url);
    if (refusal) throw new Error(refusal);
    return response;
  }

  #targetUrl(pathname: string): URL {
    const url = new URL(this.#target.origin);
    const [path, query = ''] = targetPath(this.#target, pathname).split('?', 2);
    url.pathname = path as string;
    url.search = query;
    return url;
  }
}

const DISCONNECT_CODES = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED', 'ERR_STREAM_PREMATURE_CLOSE', 'ERR_STREAM_DESTROYED']);
// TCP keepalive reports a client that vanished (sleeping TV, roaming phone) as ETIMEDOUT/EHOSTUNREACH. On the
// Jellyfin side the same codes mean the server or its network is unreachable, which is worth a warning.
const CLIENT_DISCONNECT_CODES = new Set([...DISCONNECT_CODES, 'ETIMEDOUT', 'EHOSTUNREACH']);

type ExchangeLog = (level: 'debug' | 'warn', message: string, fields: Record<string, unknown>) => void;

/**
 * Classifies stream errors for one proxied request or WebSocket. Client disconnects are routine (media seeks/skips,
 * closed tabs, sleeping TVs) and only logged with LOG_LEVEL=debug. Jellyfin-side errors log as warnings unless they are
 * the consequence of a failure already seen: our own abort after the client left ("socket hang up"/"aborted") or a
 * follow-on error from the same upstream reset.
 */
class Exchange {
  #firstFailure: 'client' | 'upstream' | undefined;

  public constructor(private readonly log: ExchangeLog) {}

  public clientGone(): void {
    this.#firstFailure ??= 'client';
  }

  public error(side: 'client' | 'upstream', context: string, error: unknown): void {
    const code = typeof error === 'object' && error && 'code' in error ? String((error as { code: unknown }).code) : undefined;
    const disconnect = code !== undefined && (side === 'client' ? CLIENT_DISCONNECT_CODES : DISCONNECT_CODES).has(code);
    const expected = disconnect && (side === 'client' || this.#firstFailure !== undefined);
    this.#firstFailure ??= side;
    this.log(expected ? 'debug' : 'warn', `household gateway ${context} error`, {
      code,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function unrefTimer(timeoutMs: number, callback: () => void): NodeJS.Timeout | undefined {
  if (timeoutMs <= 0) return undefined;
  const timer = setTimeout(callback, timeoutMs);
  timer.unref();
  return timer;
}

function enableTcpKeepAlive(socket: Duplex): void {
  if ('setKeepAlive' in socket && typeof socket.setKeepAlive === 'function') {
    (socket as Socket).setKeepAlive(true, TCP_KEEPALIVE_INITIAL_DELAY_MS);
  }
}

function guardUpstream(upstream: http.ClientRequest, response: ServerResponse, exchange: Exchange, resolve: () => void): void {
  upstream.on('error', (error) => {
    exchange.error('upstream', 'proxy upstream request', error);
    if (!response.headersSent) writeJson(response, 502, { error: 'jellyfin_unavailable' });
    else response.destroy();
    resolve();
  });
  response.on('error', (error) => {
    exchange.error('client', 'proxy client response', error);
    upstream.destroy();
  });
  response.once('close', () => {
    if (!response.writableFinished) {
      exchange.clientGone();
      upstream.destroy();
    }
    resolve();
  });
}

/** Relays Jellyfin's answer as it streams in, after `prefix` (what was already read of it); HTML as writeStreamedHead says. */
function relayResponse(
  request: IncomingMessage,
  upstreamResponse: IncomingMessage,
  response: ServerResponse,
  exchange: Exchange,
  resolve: () => void,
  prefix: Buffer[] = [],
): void {
  upstreamResponse.on('error', (error) => {
    exchange.error('upstream', 'proxy upstream response', error);
    response.destroy();
  });
  // An upstream reset mid-body aborts the response without 'end'; tear down the client side instead of hanging.
  upstreamResponse.once('close', () => {
    if (!upstreamResponse.complete) response.destroy();
  });
  const body = writeStreamedHead(request, response, upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
  if (!body) {
    // Answered with a 406: the rest of the page is read and dropped.
    upstreamResponse.resume();
    upstreamResponse.once('end', resolve);
    return;
  }
  for (const chunk of prefix) body.write(chunk);
  upstreamResponse.pipe(body);
  upstreamResponse.once('end', resolve);
}

async function readLimitedBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > limit) throw new Error('request body too large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * Route roots under which Jellyfin 10.11 reads the next segment as an item's ID (`/Videos/{itemId}/...`), each with the
 * fixed names it routes there instead (`/Videos/MergeVersions`): lists and searches, which Jellyfin scopes to the caller
 * itself. Under these roots every other second segment is taken for an item's ID, whatever follows it, so a route this
 * list does not know of is checked rather than let through.
 */
const ITEM_ROUTE_ROOTS = new Map<string, readonly string[]>([
  ['videos', ['activeencodings', 'mergeversions']],
  ['audio', []],
  ['items', ['counts', 'filters', 'filters2', 'latest', 'remotesearch', 'root', 'suggestions']],
  ['useritems', ['resume']],
  ['userplayeditems', []],
  ['userfavoriteitems', []],
  ['playingitems', []],
  ['mediasegments', []],
  ['shows', ['nextup', 'upcoming']],
]);
/** The legacy `/Users/{userId}/<collection>/{itemId}` routes, each with the fixed names it routes in the item's place. */
const USER_ITEM_COLLECTIONS = new Map<string, readonly string[]>([
  ['items', ['latest', 'resume', 'root']],
  ['playeditems', []],
  ['playingitems', []],
  ['favoriteitems', []],
]);
/** Routes named `/<root>/{itemId}/<action>` whose root also takes names elsewhere (`/Artists/{name}`). */
const ITEM_ACTION_ROOTS = new Set(['albums', 'artists', 'movies', 'songs', 'trailers']);
const ITEM_ACTIONS = new Set(['instantmix', 'similar']);

/**
 * The items a request on a household host reads or acts on, from its {@link jellyfinRoute}, each of which the caller
 * must be able to see before it is proxied: the item ID in the route, and every `itemId` query parameter (in any case,
 * however Jellyfin reads the query: see {@link jellyfinQueryPairs}), which some of Jellyfin's routes (subtitles) take
 * over the route's. Empty for a route that names no item.
 *
 * Every route that takes an item ID in its path is covered, whether or not Jellyfin checks the caller's access to the
 * item itself, with one exception: an item's images (`GET`/`HEAD /Items/{itemId}/Images/{type}[/...]`), which Jellyfin
 * serves to anyone, signed in or not, and which clients load without credentials (an `<img>`), so no check could be
 * made. Jellyfin still refuses them to a signed-in caller who may not see the item.
 */
function itemScopedIds(method: string | undefined, route: string, query: URLSearchParams): string[] {
  const segments = route.split('/').slice(1);
  const [root = '', second, third = '', fourth] = segments;
  const fixed = ITEM_ROUTE_ROOTS.get(root);
  const userFixed = root === 'users' ? USER_ITEM_COLLECTIONS.get(third) : undefined;
  let itemId: string | undefined;
  if (fixed && second !== undefined && !fixed.includes(second)) {
    const image = root === 'items' && third === 'images' && segments.length >= 4 && (method === 'GET' || method === 'HEAD');
    if (!image) itemId = second;
  } else if (userFixed && fourth !== undefined && !userFixed.includes(fourth)) {
    itemId = fourth;
  } else if (ITEM_ACTION_ROOTS.has(root) && second !== undefined && segments.length === 3 && ITEM_ACTIONS.has(third)) {
    itemId = second;
  }
  if (itemId === undefined) return [];
  const ids = [itemId];
  for (const [name, value] of jellyfinQueryPairs(query)) if (name.toLowerCase() === 'itemid') ids.push(value);
  return [...new Set(ids.map(itemIdKey))];
}

/**
 * Most items one request has Jellyfin look up: the route's and the query's. No route of Jellyfin's API (10.11 and 12.4)
 * takes more than one of each, Jellyfin web sends the same one in both, and lists of IDs (`ids`), however long, are not
 * looked up here: Jellyfin answers those with what the caller may see.
 */
const MAX_LOOKED_UP_ITEMS = 2;

/** An item ID as Jellyfin reads each spelling of a GUID (with or without dashes, braces or parentheses, in any case); any other value as it is. */
function itemIdKey(value: string): string {
  const match = /^(?:([0-9a-f]{32})|([({]?)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})([)}]?))$/i.exec(value);
  if (!match || !['', '()', '{}'].includes(`${match[2] ?? ''}${match[4] ?? ''}`)) return value;
  return (match[1] ?? (match[3] as string).replaceAll('-', '')).toLowerCase();
}

/**
 * The routes Jellyfin 10.11 has under `/Users` with a fixed name in a user ID's place (`/Users/Me`, `/Users/Public`).
 * Only these exact routes: Jellyfin routes anything longer (`/Users/Me/Views`) to a route that takes a user ID.
 */
const USER_FIXED_ROUTES = new Set([
  '/users/authenticatebyname', '/users/authenticatewithquickconnect', '/users/configuration', '/users/forgotpassword',
  '/users/forgotpassword/pin', '/users/me', '/users/new', '/users/password', '/users/public',
]);
/** The query parameters Jellyfin 10.11 reads a user ID from (in any case). */
const USER_ID_PARAMETERS = new Set(['userid', 'controllablebyuserid', 'controllinguserid']);
/** The query parameters a token can come in (in any case). */
const TOKEN_PARAMETERS = new Set(['apikey', 'api_key', 'access_token']);
/** The headers a Jellyfin token comes in (see strictToken). */
const TOKEN_HEADERS = new Set(['authorization', 'x-emby-authorization', 'x-emby-token', 'x-mediabrowser-token']);
/** A token as JellyPass takes one: no whitespace, quote or comma (Jellyfin's are hex). */
const SINGLE_TOKEN = /^[^\s",]+$/;
const ITEM_ID_PARAMETERS = new Set(['itemid']);
const DEVICE_ID_PARAMETERS = new Set(['deviceid']);

/**
 * Every user ID a request on a household host names, from its {@link jellyfinRoute} and query, each of which must be
 * the caller's own before it is proxied: Jellyfin 10.11 takes some of them for the caller without checking
 * (`GET /Playlists/{id}/Items?userId=`, `GET /Users/{userId}`, `POST /Sessions/{id}/User/{userId}`), so a member could
 * otherwise act as anyone, another household's members included. They are
 *
 * - the second segment of every route under `/Users` but Jellyfin's fixed ones there (USER_FIXED_ROUTES), whatever
 *   follows it and by any method, so a route Jellyfin adds later is checked too;
 * - the user in `/Sessions/{sessionId}/User/{userId}`;
 * - every non-empty `userId`, `controllableByUserId` and `controllingUserId` query parameter, in any case, each of
 *   them where one is given more than once, and however Jellyfin reads the query (see {@link jellyfinQueryPairs}).
 *
 * An empty parameter is no user ID: Jellyfin binds it as none given. Empty for a request that names no user.
 *
 * The user in `/Playlists/{playlistId}/Users/{userId}` (`GET`, `POST`, `DELETE`) is not one of them: it is who the
 * playlist is shared with, not who acts, and Jellyfin checks the caller's own rights there (the playlist must be the
 * caller's to see; reading another user's share takes the caller's `CanEdit`, changing it ownership, removing it
 * ownership or `CanEdit`), so a member shares their playlist with anyone by path as by `POST /Playlists/{id}`.
 */
function userScopedIds(route: string, query: URLSearchParams): string[] {
  const [root = '', second, third, fourth] = route.split('/').slice(1);
  const ids: string[] = [];
  if (root === 'users' && second !== undefined && !USER_FIXED_ROUTES.has(route)) ids.push(second);
  if (root === 'sessions' && third === 'user' && fourth !== undefined) ids.push(fourth);
  // /JellyfinEnhanced/item-stats/{userId}/{itemId}, which the plugin answers an administrator for any user. The order is
  // the plugin's in every release with the route, from 12.10.0.0 (89a3d972) to 12.19.0.0 (d069c382), where it is
  // Controllers/JellyfinEnhancedController.cs:11290; were it ever the other way round, the item's ID would not be the
  // caller's, so the request would be refused.
  if (root === 'jellyfinenhanced' && second === 'item-stats' && third !== undefined) ids.push(third);
  for (const [name, value] of jellyfinQueryPairs(query)) if (value && USER_ID_PARAMETERS.has(name.toLowerCase())) ids.push(value);
  return [...new Set(ids)];
}

/** The routes under `/Sessions` with a fixed name in a session ID's place: a client's reports on its own session. */
const OWN_SESSION_NAMES = new Set(['capabilities', 'logout', 'playing', 'viewing']);
/** The fixed routes under `/Sessions` that act on the session a query parameter names, if any, in place of the caller's own. */
const SESSION_ID_PARAMETERS = new Map([['/sessions/capabilities', 'id'], ['/sessions/capabilities/full', 'id'], ['/sessions/viewing', 'sessionid']]);

/**
 * Every session a request on a household host acts on by its ID, from its {@link jellyfinRoute} and query, each of which
 * must be the household's own before it is proxied: the second segment of every longer route under `/Sessions` but the
 * fixed ones there, whatever follows it, so a route Jellyfin adds later is checked too; and the session a fixed route
 * takes in its query, however Jellyfin reads the query. Empty for a request about the caller's own session alone.
 */
function remoteSessionIds(route: string, query: URLSearchParams): string[] {
  const [root, second, third] = route.split('/').slice(1);
  if (root !== 'sessions' || second === undefined) return [];
  const parameter = SESSION_ID_PARAMETERS.get(route);
  if (parameter) return [...new Set([...query, ...encodedPairs([...query])].filter(([name, value]) => value.trim() && name.toLowerCase() === parameter).map(([, value]) => value))];
  return third === undefined || OWN_SESSION_NAMES.has(second) ? [] : [second];
}

/** Whether a Jellyfin session is the household's own: everyone signed in on it is a member. */
function isHouseholdSession(session: JellyfinSession, memberIds: readonly string[]): boolean {
  const member = (id: unknown) => typeof id === 'string' && isMemberId(memberIds, id);
  const others = session.AdditionalUsers;
  return member(session.UserId) && (others === undefined || others === null
    || (Array.isArray(others) && others.every((user) => Boolean(user) && typeof user === 'object' && member((user as Record<string, unknown>).UserId))));
}

/**
 * Whether a `GET` {@link jellyfinRoute} is answered with one user object: `/Users/Me` or `/Users/{userId}`. With the
 * listings (see {@link userListOf}), the profile picker and sign-in, these are all the routes a household host relays
 * that Jellyfin's API (10.11 and 12.4) answers with a user object or policy.
 */
function isUserRoute(route: string): boolean {
  return route === '/users/me' || (/^\/users\/[^/]+$/.test(route) && !USER_FIXED_ROUTES.has(route));
}

/** Whether a {@link jellyfinRoute} is one of a user's pictures: `/Users/{userId}/Images/...` or `/UserImage`. */
function isUserImageRoute(route: string): boolean {
  return route === '/userimage' || /^\/users\/[^/]+\/images(?:\/|$)/.test(route);
}

/**
 * A user ID in the one form Jellyfin's GUID binding reads each of its spellings as (`a11ce000-...`, `{A11CE000-...}`,
 * `(a11ce000...)`, `a11ce000...`), to compare two of them: without braces, parentheses or dashes, in lower case. A value
 * Jellyfin does not read as a GUID at all never matches a user's own.
 */
function userIdKey(value: string): string {
  return value.replace(/[{}()-]/g, '').toLowerCase();
}

/** Whether `userId` is one of `memberIds`, compared as Jellyfin reads user IDs (see {@link userIdKey}). */
function isMemberId(memberIds: readonly string[], userId: string): boolean {
  const key = userIdKey(userId);
  return key !== '' && memberIds.some((memberId) => userIdKey(memberId) === key);
}

/** The {@link UserList} a `GET` {@link jellyfinRoute} is, if any. */
function userListOf(route: string): UserList | undefined {
  if (route === '/users') return 'users';
  if (route === '/sessions') return 'sessions';
  if (route === '/syncplay/list') return 'syncPlayGroups';
  return /^\/syncplay\/[^/]+$/.test(route) ? 'syncPlayGroup' : undefined;
}

/** A JSON array's objects, for a listing to be narrowed; throws if it is not an array. */
function jsonObjects(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) throw new Error('a Jellyfin listing must be an array');
  return value.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry));
}

/**
 * Every query parameter Jellyfin 10.11 might read: the query's own, and, for a query that is a single key with no
 * value and an `=` in it (`?itemId%3D...`), the `&`-separated pairs in that key, which Jellyfin's UrlDecodeQueryFeature
 * reads as the query instead.
 */
function jellyfinQueryPairs(query: URLSearchParams): Array<[string, string]> {
  const pairs = [...query];
  return pairs.length === 1 ? [...pairs, ...encodedPairs(pairs)] : pairs;
}

/** The pairs encoded whole in keys that have no value (`itemId%3D...`), as Jellyfin splits one. */
function encodedPairs(pairs: ReadonlyArray<[string, string]>): Array<[string, string]> {
  return pairs.flatMap(([name, value]) => (value || !name.includes('=') ? [] : name.split('&').map((pair): [string, string] => {
    const equals = pair.indexOf('=');
    return equals < 0 ? [pair, ''] : [pair.slice(0, equals), pair.slice(equals + 1)];
  })));
}

/**
 * Whether one of `names` is given values that differ once read as `normalise` reads them, its key compared decoded and
 * in any case, as Jellyfin compares it.
 */
function conflictingValues(pairs: ReadonlyArray<[string, string]>, names: ReadonlySet<string>, normalise: (value: string) => string): boolean {
  const values = new Map<string, string>();
  for (const [key, value] of pairs) {
    const name = key.toLowerCase();
    if (!names.has(name)) continue;
    const normalised = normalise(value);
    if ((values.get(name) ?? normalised) !== normalised) return true;
    values.set(name, normalised);
  }
  return false;
}

/**
 * Whether Jellyfin might read a query otherwise than the checks here: an item, token or device parameter given two
 * different values (a user parameter's are refused in HouseholdGateway.#decideRoute), or a parameter the checks read
 * encoded whole in a key that is not the query's only pair, which Jellyfin decodes or not by how many distinct keys it
 * counts. In Jellyfin's API (10.11 and 12.4) none of these takes a list, so no client repeats one to mean two
 * values; every other key (`fields`, `includeItemTypes`, `ids`, ...) may be repeated, as Jellyfin web repeats them.
 */
function ambiguousQuery(query: URLSearchParams): boolean {
  const pairs = [...query];
  const checked = (name: string) => [USER_ID_PARAMETERS, TOKEN_PARAMETERS, ITEM_ID_PARAMETERS, DEVICE_ID_PARAMETERS].some((names) => names.has(name.toLowerCase()));
  if (pairs.length > 1 && encodedPairs(pairs).some(([name]) => checked(name))) return true;
  const read = jellyfinQueryPairs(query);
  return conflictingValues(read, ITEM_ID_PARAMETERS, userIdKey)
    || conflictingValues(read, TOKEN_PARAMETERS, (value) => value)
    || conflictingValues(read, DEVICE_ID_PARAMETERS, deviceKey);
}

/**
 * Jellyfin's anonymous live TV stream routes (`/LiveTv/LiveRecordings/{id}/stream`, `/LiveTv/LiveStreamFiles/{id}/...`),
 * which Jellyfin's own transcoder reads at Jellyfin's local address and no client is sent to. They check no one, and
 * their IDs are a recording's timer and a tuner stream, not items, so no household host serves them.
 */
function isServerInternalStreamRoute(route: string): boolean {
  return /^\/livetv\/(?:liverecordings|livestreamfiles)(?:\/|$)/.test(route);
}

/** What a household host does with a request; see HouseholdGateway.#decide. */
type RouteDecision =
  | { kind: 'app' | 'householdLogin' | 'publicUsers' | 'branding' | 'quickConnectEnabled' | 'quickConnect' | 'forgotPassword' }
  | { kind: 'signOut' | 'signIn' | 'signInById' | 'unknownRoute' | 'notFound' | 'proxy' | 'tvAsset' | 'webPage' }
  | { kind: 'userImage'; userIds: string[] }
  | { kind: 'userList'; list: UserList; userIds: string[] }
  | { kind: 'syncPlayJoin'; userIds: string[] }
  | { kind: 'remoteControl'; userIds: string[]; sessionIds: string[] }
  | { kind: 'caller'; userIds: string[]; itemIds: string[] };

/**
 * The decisions whose requests reach Jellyfin with the caller's own token, which must then be a member's (see
 * HouseholdGateway.#tokenIsMember). Not among them: what a household host answers itself; sign-in and what comes before
 * it (the profile picker and branding), which Jellyfin answers alike whoever asks; the household app and "Add to my
 * library", which have their own checks (the app's membership, and the caller's own grants); routes that name an item
 * or a user, whose own check refuses a non-member with its fixed 404; and sign-out, which checks its token itself (see
 * HouseholdGateway.#proxySignOut) so that a sign-out Jellyfin cannot be asked about is still forgotten.
 */
const TOKEN_CHECKED_KINDS = new Set<RouteDecision['kind']>(['proxy', 'userImage', 'webPage', 'userList', 'syncPlayJoin', 'remoteControl']);

/** Jellyfin's route for joining a SyncPlay group; see HouseholdGateway.#proxySyncPlayJoin. */
const SYNCPLAY_JOIN_ROUTE = '/syncplay/join';

/**
 * The group a `POST /SyncPlay/Join` body names, as 32 lower-case hex digits, or undefined unless it is a JSON object
 * with exactly one `GroupId` property (any case, as Jellyfin reads it) that is a GUID in a form Jellyfin parses.
 */
function syncPlayJoinGroupId(body: Buffer): string | undefined {
  let value: unknown;
  try {
    value = JSON.parse(body.toString('utf8'));
  } catch {
    return undefined;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const ids = Object.entries(value).filter(([name]) => name.toLowerCase() === 'groupid').map(([, id]) => id);
  if (ids.length !== 1 || typeof ids[0] !== 'string') return undefined;
  const match = /^(?:([0-9a-f]{32})|\{?([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})\}?)$/i.exec(ids[0]);
  if (!match || (ids[0].startsWith('{') !== ids[0].endsWith('}'))) return undefined;
  return (match[1] ?? match.slice(2).join('')).toLowerCase();
}

/** What a JSON transform returns for an answer the caller may not have: the fixed 404 is sent instead. */
const REFUSED = Symbol('refused');

/**
 * A hash of the credentials a request carries, to key the app's short-lived cache of who they belong to, or undefined
 * when it carries none.
 */
function credentialKey(credentials: JellyfinCredentials): string | undefined {
  const parts = [...credentials.headers].filter(([name]) => name !== 'accept').sort(([a], [b]) => a.localeCompare(b));
  const query = [...credentials.query].sort(([a], [b]) => a.localeCompare(b));
  if (!parts.length && !query.length) return undefined;
  return createHash('sha256').update(JSON.stringify([parts, query])).digest('hex');
}

/**
 * A hash of each Jellyfin token the credentials carry, however each is given: `Token` in an `Authorization` or
 * `X-Emby-Authorization` header (as Jellyfin reads it, see {@link authorizationToken}), `X-Emby-Token`,
 * `X-MediaBrowser-Token`, or the first value of each token query parameter (in any case; any more values of one are not
 * taken). So at most seven, however many a request sends.
 */
function tokenKeys(credentials: JellyfinCredentials): string[] {
  const tokens = new Set<string>();
  for (const name of ['authorization', 'x-emby-authorization']) {
    const value = credentials.headers.get(name);
    const token = value ? authorizationToken(value) : undefined;
    if (token) tokens.add(token);
  }
  for (const name of ['x-emby-token', 'x-mediabrowser-token']) {
    const token = credentials.headers.get(name);
    if (token) tokens.add(token);
  }
  const names = new Set<string>();
  for (const [name, value] of credentials.query) {
    if (names.has(name.toLowerCase())) continue;
    names.add(name.toLowerCase());
    tokens.add(value);
  }
  return [...tokens].map((token) => createHash('sha256').update(`token\n${token}`).digest('hex'));
}

/**
 * Whether credentials carry a Jellyfin token: any {@link tokenKeys} reads, or an `Authorization` or
 * `X-Emby-Authorization` header naming a token in any spelling, so a header Jellyfin might read otherwise is still
 * checked. Jellyfin web's sign-in calls carry none.
 */
function carriesToken(credentials: JellyfinCredentials): boolean {
  if (tokenKeys(credentials).length) return true;
  return ['authorization', 'x-emby-authorization'].some((name) => /token/i.test(credentials.headers.get(name) ?? ''));
}

const LEGACY_PREFIXES = new Set(['emby', 'mediabrowser']);

function hasEmptyPathSegment(target: string): boolean {
  const path = target.split('?', 1)[0] as string;
  // Only %2F can introduce a slash in one percent-decode. Checking it directly also
  // catches empty segments alongside malformed escapes, which routing refuses separately.
  // The URL parser reads a backslash as a slash (`/\` is `//`, which it cannot parse), so a
  // backslash, raw or encoded once, counts as one here too.
  return path.replace(/%2f|%5c|\\/gi, '/').includes('//');
}

/**
 * The route Jellyfin 10.11 takes a request target to, which every decision a household host makes about a path is made
 * on: each segment percent-decoded once and in lower case, without empty segments (so runs of slashes count as one and
 * a trailing slash as none) and without the legacy `/emby` or `/mediabrowser` prefix Jellyfin strips before routing. It
 * may match a path Jellyfin itself does not route (`//Users//Public`, say), never the other way round.
 *
 * Undefined for a target Jellyfin might read otherwise than this, which is refused rather than proxied: one that is not
 * a path (`*`, an absolute URL); one with a `#` anywhere, its query included (it ends the query for a URL parser, but not
 * for Jellyfin); one whose path has a backslash or a character outside printable ASCII; invalid percent-encoding; an
 * encoded slash or backslash, which Jellyfin keeps inside its segment; a `.` or `..` segment,
 * encoded or not, which Jellyfin resolves; a control character; and a legacy prefix after another. What is still
 * percent-encoded once decoded (`%2541` is `%41`) is kept as Jellyfin keeps it: whether decoding it again would change
 * what the gateway does is HouseholdGateway.#decide's to ask (see {@link furtherDecodedRoute}).
 */
function jellyfinRoute(target: string): string | undefined {
  if (!target.startsWith('/') || target.includes('#')) return undefined;
  const queryAt = target.indexOf('?');
  const path = queryAt < 0 ? target : target.slice(0, queryAt);
  if (/[^\x21-\x7e]|\\/.test(path)) return undefined;
  const segments: string[] = [];
  for (const raw of path.split('/')) {
    if (!raw) continue;
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return undefined;
    }
    if (segment === '.' || segment === '..' || /[/\\\u0000-\u001f\u007f]/.test(segment)) return undefined;
    segments.push(segment.toLowerCase());
  }
  return withoutLegacyPrefix(segments);
}

/** Decodings tried by {@link furtherDecodedRoute} before a route counts as ambiguous. */
const MAX_FURTHER_DECODINGS = 4;

/**
 * A {@link jellyfinRoute} as it reads with each segment percent-decoded again until nothing more decodes, normalised
 * as jellyfinRoute normalises (a decoded `/` now splits its segment); undefined if that reading has a dot segment, a
 * backslash, a control character or a repeated legacy prefix, or still decodes after MAX_FURTHER_DECODINGS rounds.
 */
function furtherDecodedRoute(route: string): string | undefined {
  const segments: string[] = [];
  for (let segment of route.split('/')) {
    for (let round = 0; /%[0-9a-f]{2}/i.test(segment); round += 1) {
      if (round === MAX_FURTHER_DECODINGS) return undefined;
      try {
        segment = decodeURIComponent(segment);
      } catch {
        break;
      }
    }
    segments.push(...segment.split('/'));
  }
  const kept = segments.filter(Boolean);
  if (kept.some((segment) => segment === '.' || segment === '..' || /[\\\u0000-\u001f\u007f]/.test(segment))) return undefined;
  return withoutLegacyPrefix(kept.map((segment) => segment.toLowerCase()));
}

/** `/`-joined route segments without one legacy prefix, as Jellyfin strips it; undefined if another follows it. */
function withoutLegacyPrefix(segments: string[]): string | undefined {
  const routed = LEGACY_PREFIXES.has(segments[0] ?? '') ? segments.slice(1) : segments;
  return LEGACY_PREFIXES.has(routed[0] ?? '') ? undefined : `/${routed.join('/')}`;
}

/** Whether a {@link jellyfinRoute} is the household app's: never proxied to Jellyfin. */
function isAppRoute(route: string): boolean {
  return route === APP_PATH || route.startsWith(`${APP_PATH}/`);
}

function isQuickConnectRoute(route: string): boolean {
  return route === QUICK_CONNECT_PATH || route.startsWith(`${QUICK_CONNECT_PATH}/`) || route === AUTHENTICATE_WITH_QUICK_CONNECT_PATH;
}

/**
 * The `Token` Jellyfin takes from a `MediaBrowser key="value", ...` (or `Emby ...`) header, or undefined if it has none,
 * parsed exactly as Jellyfin 10.11's AuthorizationContext.GetParts does: a comma inside quotes is part of the value, a
 * key is matched in its case, a key given twice has its last value, and each value is URL-decoded as
 * WebUtility.UrlDecode does (`+` is a space).
 */
function authorizationToken(header: string): string | undefined {
  const firstSpace = header.indexOf(' ');
  if (firstSpace < 0) return undefined;
  const scheme = header.slice(0, firstSpace).toLowerCase();
  if (scheme !== 'mediabrowser' && scheme !== 'emby') return undefined;
  const parameters = header.slice(firstSpace + 1);
  let token: string | undefined;
  let escaped = false;
  let start = 0;
  let key = '';
  const take = (end: number) => {
    if (key === 'Token') token = urlDecode(parameters.slice(start, end).replace(/^"+|"+$/g, ''));
  };
  for (let index = 0; index < parameters.length; index += 1) {
    const character = parameters[index];
    if (character === '"' || character === ',') {
      // A quote opens or closes a value; a comma outside one ends it.
      escaped = !escaped === (character === '"');
      if (character === ',' && !escaped) {
        if (start < index) {
          take(index);
          key = '';
        }
        start = index + 1;
      }
    } else if (!escaped && character === '=') {
      key = parameters.slice(start, index).trim();
      start = index + 1;
    }
  }
  if (start < parameters.length) take(parameters.length);
  return token || undefined;
}

/** A sign-in body Jellyfin takes: a name and a password, both strings. Anything else in it is dropped. */
function loginCredentials(value: unknown): { Username: string; Pw: string } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { Username, Pw } = value as Record<string, unknown>;
  return typeof Username === 'string' && typeof Pw === 'string' ? { Username, Pw } : undefined;
}

/**
 * Whether a sign-in names its client as Jellyfin requires: every Authorization or X-Emby-Authorization header given
 * (at least one) uses the MediaBrowser (or Emby) scheme and has a non-empty Client, Device, DeviceId and Version.
 */
function hasLoginClient(headers: IncomingHttpHeaders): boolean {
  const given = [headers.authorization, headers['x-emby-authorization']].flat().filter((value) => value !== undefined);
  return given.length > 0 && given.every((value) => {
    const fields = authorizationFields(value);
    return fields !== undefined && LOGIN_CLIENT_FIELDS.every((name) => Boolean(fields.get(name)));
  });
}

/**
 * Waits until at least `ms` milliseconds have passed since `started` (a performance.now() reading). A timer may fire a
 * fraction of a millisecond early on the monotonic clock, so it is waited on again until the time has truly passed.
 */
async function atLeastSince(started: number, ms: number): Promise<void> {
  for (let left = ms - (performance.now() - started); left > 0; left = ms - (performance.now() - started)) {
    await delay(Math.max(1, Math.ceil(left)));
  }
}

function neverStoreHeaders(): string {
  return Object.entries(NEVER_STORE).map(([name, value]) => `${name}: ${value}\r\n`).join('');
}

/** The user and token in a successful AuthenticateByName answer, or undefined if it has none. */
function signedInUser(answer: unknown): { userId: string; token: string } | undefined {
  if (!answer || typeof answer !== 'object') return undefined;
  const { User: user, AccessToken: token } = answer as Record<string, unknown>;
  const userId = user && typeof user === 'object' ? (user as Record<string, unknown>).Id : undefined;
  return typeof userId === 'string' && typeof token === 'string' && token ? { userId, token } : undefined;
}

function callerOf(user: CurrentUser): JellyfinCaller {
  return { id: user.Id, name: user.Name ?? '', disabled: user.Policy?.IsDisabled === true };
}

function joinedHeader(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value.join(', ') : value ?? '').trim();
}

function targetPath(target: URL, requestUrl: string): string {
  const base = target.pathname === '/' ? '' : target.pathname.replace(/\/$/, '');
  return `${base}${requestUrl.startsWith('/') ? requestUrl : `/${requestUrl}`}`;
}

/** Jellyfin's answer headers that describe the bytes it sent, not the JSON sent in their place. */
const REWRITTEN_JSON_DROPPED_HEADERS = ['content-encoding', 'transfer-encoding', 'trailer', 'etag', 'last-modified', 'accept-ranges', 'content-range', 'content-md5', 'digest'];

/**
 * A body as it was before Jellyfin, or a proxy in front of it, encoded it (asked not to, it may still). Throws when it is
 * not in the coding its headers name, when that is one JellyPass does not know, or past `limit` bytes.
 */
function decodedBody(headers: IncomingHttpHeaders, body: Buffer, limit: number): Buffer {
  const coding = (headers['content-encoding'] ?? '').trim().toLowerCase();
  if (body.length === 0 || coding === '' || coding === 'identity') return body;
  if (coding === 'gzip' || coding === 'x-gzip') return gunzipSync(body, { maxOutputLength: limit });
  if (coding === 'br') return brotliDecompressSync(body, { maxOutputLength: limit });
  if (coding === 'deflate') return inflateSync(body, { maxOutputLength: limit });
  throw new Error('unknown content coding');
}

/**
 * Jellyfin Enhanced's startup answer without its copy of the plugin's active streams, which lists what every user is
 * playing when a setting of the plugin's lets everyone see it. The plugin itself sends null there when the caller may
 * not, and its script then asks the active streams route, which household hosts do not relay.
 */
function withoutActiveStreams(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('the startup answer must be an object');
  return Object.fromEntries(Object.entries(value).map(([name, part]) => [name, name.toLowerCase() === 'prefetched' && part && typeof part === 'object'
    ? Object.fromEntries(Object.entries(part).map(([key, entry]) => [key, key.toLowerCase() === 'activestreamsessions' ? null : entry]))
    : part]));
}

function sanitizedHeaders(headers: IncomingHttpHeaders, contentLength: number): IncomingHttpHeaders {
  const result = { ...headers };
  for (const name of REWRITTEN_JSON_DROPPED_HEADERS) delete result[name];
  result['content-type'] = 'application/json; charset=utf-8';
  result['content-length'] = String(contentLength);
  result['cache-control'] = 'no-store';
  result['x-content-type-options'] = 'nosniff';
  return result;
}

/** Whether a {@link jellyfinRoute} is the household app's API (under /jellypass/app/v1), which needs a token. */
function isAppApiRoute(route: string): boolean {
  return route === `${APP_PATH}/v1` || route.startsWith(`${APP_PATH}/v1/`);
}

/**
 * The public allowlist: what a household that requires household sign-in relays without a token, a live session or
 * not (docs/household-access.md lists it). What Jellyfin web and the household app need to start, naming no one: the
 * entry redirect, Jellyfin web's files, public server information, the branding stylesheet and item images.
 */
function tokenlessAllowed(method: string, route: string): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  return route === '/' || route === '/web' || route.startsWith('/web/') || route === '/system/info/public'
    || route === '/branding/css' || route === '/branding/css.css' || /^\/items\/[^/]+\/images(?:\/|$)/.test(route);
}

/** A request's Jellyfin credentials as strictToken read them: identity and the relayed request use these alone. */
interface Presented {
  /** The one token they carry, if any. */
  token: string | undefined;
  /** Each token header given (in lower case), with its one value: identical repeated lines are one. */
  headers: ReadonlyMap<string, string>;
  /** The token query parameters, each distinct name (in any case) and value once. */
  query: ReadonlyArray<[string, string]>;
  /** The request target with the repeated copies of a token query parameter left out, when it had any. */
  target?: string;
}

/**
 * The Jellyfin credentials a request to a household that requires sign-in carries, read strictly, or `malformed` when
 * the request could be read more than one way (see docs/household-access.md, "Household sign-in"). Every form Jellyfin
 * 10.11 or 12 reads a token in is taken: `Token` in an `Authorization` or `X-Emby-Authorization` line
 * (`MediaBrowser`/`Emby`), a `Bearer` credential, `X-Emby-Token` and `X-MediaBrowser-Token`, and an `api_key`, `ApiKey`
 * or `access_token` query value (media URLs). Identical copies pass: a header repeated on identical lines, a token
 * parameter repeated with the same value (in any case or encoding), one token in several carriers. Refused as
 * malformed: one of those headers on lines that differ, another scheme, a `Bearer` that is not one token, unbalanced
 * quotes, a field named twice, a `token` field Jellyfin would not read as `Token`, a token header holding more than a
 * token, token parameters with different values (an empty one included), a `%` not followed by two hex digits in a
 * token parameter, a token parameter given more than once inside a query Jellyfin decodes whole (`?api_key%3D...`), and
 * two distinct tokens. Other query parameters are not looked at. jellyfin-web 12's placeholders (`Token="null"`) are no
 * token.
 */
function strictToken(request: IncomingMessage, requestUrl: URL): Presented | 'malformed' {
  const tokens = new Set<string>();
  const headers = new Map<string, string>();
  const take = (token: string) => {
    if (token !== '' && !TOKEN_PLACEHOLDERS.has(token.toLowerCase())) tokens.add(token);
  };
  for (let index = 0; index + 1 < request.rawHeaders.length; index += 2) {
    const name = (request.rawHeaders[index] as string).toLowerCase();
    if (!TOKEN_HEADERS.has(name)) continue;
    const value = (request.rawHeaders[index + 1] as string).trim();
    const before = headers.get(name);
    if (before !== undefined) {
      if (before !== value) return 'malformed';
      continue;
    }
    headers.set(name, value);
    if (name === 'x-emby-token' || name === 'x-mediabrowser-token') {
      if (!SINGLE_TOKEN.test(value)) return 'malformed';
      take(value);
      continue;
    }
    if (/^bearer(?:\s|$)/i.test(value)) {
      const bearer = /^bearer +(\S+)$/i.exec(value);
      if (!bearer || !SINGLE_TOKEN.test(bearer[1] as string)) return 'malformed';
      take(bearer[1] as string);
      continue;
    }
    if (!/^(mediabrowser|emby) /i.test(value) || (value.match(/"/g)?.length ?? 0) % 2 !== 0) return 'malformed';
    const fields = authorizationFieldList(value);
    if (new Set(fields.map(([field]) => field)).size !== fields.length) return 'malformed';
    const field = fields.find(([fieldName]) => fieldName === 'token');
    const exact = authorizationToken(value);
    if ((field === undefined ? undefined : urlDecode(field[1]) || undefined) !== exact) return 'malformed';
    if (exact !== undefined) take(exact);
  }
  const isToken = ([name]: [string, string]) => TOKEN_PARAMETERS.has(name.toLowerCase());
  const own = [...requestUrl.searchParams];
  if (own.length === 1 && encodedPairs(own).filter(isToken).length > 1) return 'malformed';
  const values = new Set<string>();
  const query: Array<[string, string]> = [];
  for (const [name, value] of jellyfinQueryPairs(requestUrl.searchParams).filter(isToken)) {
    if (value !== '' && !SINGLE_TOKEN.test(value)) return 'malformed';
    values.add(value);
    if (!query.some(([given, was]) => given.toLowerCase() === name.toLowerCase() && was === value)) query.push([name, value]);
  }
  if (values.size > 1) return 'malformed';
  for (const value of values) take(value);
  if (tokens.size > 1) return 'malformed';
  // The target as relayed: each `&`-separated part as given, a token parameter's repeats left out. A malformed escape
  // only matters in a part that holds a token parameter (as written, or inside a key Jellyfin decodes whole).
  const url = request.url ?? '/';
  const at = url.indexOf('?');
  let target: string | undefined;
  if (at >= 0) {
    const seen = new Set<string>();
    const kept: string[] = [];
    for (const part of url.slice(at + 1).split('&')) {
      const pairs = part === '' ? [] : jellyfinQueryPairs(new URLSearchParams(part));
      if (!pairs.some(isToken)) {
        kept.push(part);
        continue;
      }
      if (/%(?![0-9a-f]{2})/i.test(part)) return 'malformed';
      const [name, value] = pairs[0] as [string, string];
      const key = `${name.toLowerCase()}\n${value}`;
      if (pairs.length === 1 && seen.has(key)) continue;
      seen.add(key);
      kept.push(part);
    }
    const relayed = kept.join('&');
    if (relayed !== url.slice(at + 1)) target = `${url.slice(0, at)}?${relayed}`;
  }
  return { token: [...tokens][0], headers, query, ...(target === undefined ? {} : { target }) };
}

function writeJson(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const encoded = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': encoded.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  response.end(encoded);
}
