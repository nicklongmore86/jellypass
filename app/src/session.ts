/**
 * The app's sign-in is Jellyfin web's own: the `jellyfin_credentials` it keeps in localStorage on this origin (the
 * household host serves both the app and /web/). The app reads the access token from it, and signing in from the app
 * writes the same entry in the same format, so the app and Jellyfin web recognise one session and neither asks again.
 * Nothing else is stored but a random device ID (see {@link deviceId}); the token is never put in a URL, a log or a cache.
 */
const CREDENTIALS_KEY = 'jellyfin_credentials';
const DEVICE_ID_KEY = 'jellypass_device_id';
/** Where Jellyfin web keeps its own device ID for this browser; only ever read here. */
const JELLYFIN_WEB_DEVICE = '_deviceId2';
/** The longest device ID passed on: Jellyfin web's is the browser's description and a time, in base64. */
const MAX_DEVICE_ID_LENGTH = 1024;
/** Jellyfin web's ConnectionMode.Manual: the server is reached at the address that was typed or, here, the page's own. */
const CONNECTION_MODE_MANUAL = 2;
const OWN_DEVICE_ID = /^[A-Za-z0-9-]{16,80}$/;
const ADDRESS_KEYS = ['ManualAddress', 'LocalAddress', 'RemoteAddress'] as const;

/** A sign-in as Jellyfin's AuthenticateByName reports it. */
export interface StoredSignIn {
  serverId: string;
  serverName?: string;
  userId: string;
  token: string;
}

/**
 * The token of the sign-in saved for `origin`, if there is one. Another server's (Jellyfin web can hold several) is never
 * used, not even when it is the only one: it would send that server's token to this household.
 */
export function jellyfinToken(storage: Pick<Storage, 'getItem'>, origin: string): string | undefined {
  return savedSignIn(storage, origin)?.['AccessToken'] as string | undefined;
}

/** Whose sign-in {@link jellyfinToken} is: the member's Jellyfin user ID. */
export function signedInUser(storage: Pick<Storage, 'getItem'>, origin: string): string | undefined {
  const userId = savedSignIn(storage, origin)?.['UserId'];
  return typeof userId === 'string' ? userId : undefined;
}

function savedSignIn(storage: Pick<Storage, 'getItem'>, origin: string): Record<string, unknown> | undefined {
  try {
    return readServers(storage).find(
      (server) => typeof server['AccessToken'] === 'string' && server['AccessToken'] !== '' && Boolean(server['UserId']) && matchesOrigin(server, origin),
    );
  } catch {
    return undefined;
  }
}

/**
 * Records a sign-in the way Jellyfin web does: this server's entry in `Servers` gets the user and token (with the server's
 * ID, the page's own address as its manual address and the time), and anything else in the entry or the file is kept.
 * Another entry for the same address (a server that has since been replaced) is dropped, so the app and Jellyfin web
 * cannot pick different sessions. Returns whether the sign-in can be read back; false when storage is unavailable.
 */
export function storeSignIn(storage: Pick<Storage, 'getItem' | 'setItem'>, origin: string, signIn: StoredSignIn, now = Date.now()): boolean {
  try {
    const file = readFile(storage);
    const servers = recordsOf(file['Servers']);
    const same = servers.filter((server) => server['Id'] === signIn.serverId);
    const kept = servers.filter((server) => server['Id'] !== signIn.serverId && !matchesOrigin(server, origin));
    const entry: Record<string, unknown> = {
      ...(signIn.serverName ? { Name: signIn.serverName } : {}),
      ...(same[0] ?? {}),
      Id: signIn.serverId,
      ManualAddress: origin,
      LastConnectionMode: CONNECTION_MODE_MANUAL,
      DateLastAccessed: now,
      UserId: signIn.userId,
      AccessToken: signIn.token,
    };
    storage.setItem(CREDENTIALS_KEY, JSON.stringify({ ...file, Servers: [entry, ...kept] }));
    return jellyfinToken(storage, origin) === signIn.token;
  } catch {
    return false;
  }
}

/**
 * Signs out of the server at `origin` the way Jellyfin web does: the user and token are taken out of its entry, which
 * stays. Jellyfin web reads this same entry, so it is signed out too. Returns whether no sign-in is left.
 *
 * Another server's entry keeps its sign-in: Jellyfin web's own sign-out empties them all because it signs out of them all,
 * and this one revokes only this server's token. An entry is this server's if any of its addresses is `origin` (Jellyfin web
 * opens it here by any of them, so its token would be back in use), or if it has the server ID or the token of one that is.
 */
export function clearSignIn(storage: Pick<Storage, 'getItem' | 'setItem'>, origin: string): boolean {
  try {
    const file = readFile(storage);
    const saved = recordsOf(file['Servers']);
    const here = saved.filter((server) => ADDRESS_KEYS.some((key) => isAddressOf(server[key], origin)));
    const shares = (server: Record<string, unknown>, key: 'Id' | 'AccessToken') => Boolean(server[key]) && here.some((other) => other[key] === server[key]);
    const servers = saved.map((server) => {
      if (!here.includes(server) && !shares(server, 'Id') && !shares(server, 'AccessToken')) return server;
      const { AccessToken: _token, UserId: _user, ...rest } = server;
      return rest;
    });
    storage.setItem(CREDENTIALS_KEY, JSON.stringify({ ...file, Servers: servers }));
    return jellyfinToken(storage, origin) === undefined;
  } catch {
    return false;
  }
}

/**
 * This browser's device ID for Jellyfin: random, made on first use and kept, and its own (Jellyfin web keeps another),
 * so signing in here never replaces the session Jellyfin web holds for its own device ID.
 */
export function deviceId(storage: Pick<Storage, 'getItem' | 'setItem'>, random: () => string = randomId): string {
  try {
    const stored = storage.getItem(DEVICE_ID_KEY);
    if (stored && OWN_DEVICE_ID.test(stored)) return stored;
  } catch {
    // Unreadable storage: a fresh ID for this page is still a valid one.
  }
  const fresh = `jellypass-${random()}`;
  try {
    storage.setItem(DEVICE_ID_KEY, fresh);
  } catch {
    // Not kept: the next page makes another, which Jellyfin simply sees as another device.
  }
  return fresh;
}

/**
 * The device IDs this browser has, for the server to know the device by: the app's own first, once a sign-in has made
 * it, then Jellyfin web's. The token may be from either's sign-in, and a household can have bound either to Kids mode.
 * Nothing is made or stored here, so a browser with neither sends none.
 */
export function knownDeviceIds(storage: Pick<Storage, 'getItem'>): string[] {
  try {
    const own = storage.getItem(DEVICE_ID_KEY);
    const web = storage.getItem(JELLYFIN_WEB_DEVICE);
    return [...(own && OWN_DEVICE_ID.test(own) ? [own] : []), ...(web && web.length <= MAX_DEVICE_ID_LENGTH ? [web] : [])];
  } catch {
    return [];
  }
}

function randomId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function readFile(storage: Pick<Storage, 'getItem'>): Record<string, unknown> {
  try {
    const stored: unknown = JSON.parse(storage.getItem(CREDENTIALS_KEY) ?? '{}');
    return isRecord(stored) ? stored : {};
  } catch {
    return {};
  }
}

function readServers(storage: Pick<Storage, 'getItem'>): Array<Record<string, unknown>> {
  return recordsOf(readFile(storage)['Servers']);
}

function recordsOf(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

/**
 * Whether `server` is the one at `origin`, by the address it is reached at: the first it has, in the order Jellyfin web
 * uses them (its getServerAddress). Jellyfin web sets `ManualAddress` to the page's own address every time it opens, so
 * a sign-in made here always has it. The other two are what the server says of itself, so where there is a manual
 * address they decide nothing: another home's server can give the same private one.
 */
function matchesOrigin(server: Record<string, unknown>, origin: string): boolean {
  return isAddressOf(ADDRESS_KEYS.map((key) => server[key]).find((value) => typeof value === 'string' && value !== ''), origin);
}

function isAddressOf(address: unknown, origin: string): boolean {
  try {
    // Parsed, so that letter case, a trailing slash or a default port is no difference; anything more is.
    return new URL(address as string).href === new URL(origin).href;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
