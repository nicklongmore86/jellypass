import { createHash } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { HouseholdKids } from './types.js';

/**
 * Kids mode's one decision for a request to a household's address (no I/O): who the request may act as. On a device
 * bound to the household's Kids mode, while it is on, that is the kids profiles alone; otherwise every member. The
 * household gateway uses `effectiveMemberIds` wherever it checks membership (the profile picker, sign-in, tokens, the
 * app API, the WebSocket), and `householdMemberIds` only for sign-out, which ends a session whoever it is.
 */
export interface KidsScope {
  /** Every member of the household. */
  householdMemberIds: readonly string[];
  /** Who the request may act as: the kids profiles on a bound device while Kids mode is on, else every member. */
  effectiveMemberIds: readonly string[];
  /** Kids mode is on and a DeviceId the request carries is bound to it. */
  deviceBound: boolean;
  /** The household's kids profiles that are members, while Kids mode is on; empty while it is off. */
  kidsProfileIds: readonly string[];
}

/**
 * The scope of a request that carries `deviceIds` (see {@link requestDeviceIds}) to a household with these members and
 * this Kids mode. Fails closed: if ANY of the request's DeviceIds is bound, the request is bound. DeviceIds are compared
 * trimmed and case-insensitively, so a client cannot step out of a binding by changing their case. A request with no
 * DeviceId is never bound: its token alone is judged, against every member.
 */
export function kidsScope(memberIds: readonly string[], kids: Readonly<HouseholdKids> | undefined, deviceIds: readonly string[]): KidsScope {
  if (!kids?.enabled) return { householdMemberIds: memberIds, effectiveMemberIds: memberIds, deviceBound: false, kidsProfileIds: [] };
  const profiles = new Set(kids.profileIds.map(userKey));
  const kidsProfileIds = memberIds.filter((id) => profiles.has(userKey(id)));
  const bound = new Set(Object.values(kids.devices).map((binding) => deviceKey(binding.deviceId)));
  const deviceBound = deviceIds.some((id) => bound.has(deviceKey(id)));
  return { householdMemberIds: memberIds, effectiveMemberIds: deviceBound ? kidsProfileIds : memberIds, deviceBound, kidsProfileIds };
}

/** Whether `userId` is one of `profileIds`, compared as Jellyfin reads user IDs. */
export function isKidsProfile(profileIds: readonly string[], userId: string): boolean {
  const key = userKey(userId);
  return key !== '' && profileIds.some((id) => userKey(id) === key);
}

/**
 * Every DeviceId a request carries, however it gives one: `DeviceId` in its `Authorization` and `X-Emby-Authorization`
 * headers (every value of each, the MediaBrowser or Emby scheme, percent-decoded as Jellyfin decodes them) and every
 * `deviceId` query parameter in any letter case. Empty values are left out; duplicates are kept once.
 */
export function requestDeviceIds(headers: IncomingHttpHeaders, query: Iterable<[string, string]>): string[] {
  const ids = new Set<string>();
  for (const value of [headers.authorization, headers['x-emby-authorization']].flat()) {
    if (typeof value !== 'string') continue;
    const raw = authorizationFields(value)?.get('deviceid');
    const id = raw === undefined ? '' : urlDecode(raw).trim();
    if (id) ids.add(id);
  }
  for (const [name, value] of query) {
    if (name.toLowerCase() === 'deviceid' && value.trim()) ids.add(value.trim());
  }
  return [...ids];
}

/**
 * The fields of a `MediaBrowser` (or `Emby`) authorization header, by lower-case name, each value unquoted and trimmed
 * but still percent-encoded (see {@link urlDecode}); undefined for another scheme.
 */
export function authorizationFields(value: string): Map<string, string> | undefined {
  const match = /^\s*(mediabrowser|emby)\s+(.*)$/is.exec(value);
  if (!match) return undefined;
  const fields = new Map<string, string>();
  for (const part of (match[2] as string).split(',')) {
    const field = /^\s*([a-z]+)\s*=\s*"?([^"]*)"?\s*$/i.exec(part);
    if (field) fields.set((field[1] as string).toLowerCase(), (field[2] as string).trim());
  }
  return fields;
}

/**
 * `value` URL-decoded as .NET's WebUtility.UrlDecode does: `+` is a space, `%XX` a byte (the bytes read as UTF-8), and
 * anything else, a `%` not followed by two hex digits included, as it is.
 */
export function urlDecode(value: string): string {
  let decoded = '';
  let bytes: number[] = [];
  const flush = () => {
    if (bytes.length) decoded += Buffer.from(bytes).toString('utf8');
    bytes = [];
  };
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index] as string;
    if (character === '%' && /^[0-9a-f]{2}$/i.test(value.slice(index + 1, index + 3))) {
      bytes.push(Number.parseInt(value.slice(index + 1, index + 3), 16));
      index += 2;
      continue;
    }
    const code = character.charCodeAt(0);
    if (character === '+') bytes.push(0x20);
    else if (code < 0x80) bytes.push(code);
    else {
      flush();
      decoded += character;
    }
  }
  flush();
  return decoded;
}

/** A DeviceId as bindings compare it: trimmed, in lower case. */
export function deviceKey(deviceId: string): string {
  return deviceId.trim().toLowerCase();
}

/**
 * What logs and the admin API show for a DeviceId instead of the DeviceId itself: the first 16 hex digits of the SHA-256
 * of its {@link deviceKey}. DeviceIds are not secret, but they are stable per install, so none is ever logged raw.
 */
export function deviceHash(deviceId: string): string {
  return createHash('sha256').update(deviceKey(deviceId)).digest('hex').slice(0, 16);
}

function userKey(value: string): string {
  return value.replace(/[{}()-]/g, '').toLowerCase();
}
