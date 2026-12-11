import { createHash } from 'node:crypto';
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
 *
 * `administratorIds` are Jellyfin's administrators now, or undefined when Jellyfin could not say. An administrator is
 * never a kids profile, whatever the stored profiles say (one promoted after they were chosen included). Not knowing who
 * the administrators are also fails closed: a bound device then accepts no one, and the kids profiles stay as stored
 * (so the app's kids refusals still apply to every one of them).
 */
export function kidsScope(
  memberIds: readonly string[],
  kids: Readonly<HouseholdKids> | undefined,
  deviceIds: readonly string[],
  administratorIds: readonly string[] | undefined,
): KidsScope {
  if (!kids?.enabled) return { householdMemberIds: memberIds, effectiveMemberIds: memberIds, deviceBound: false, kidsProfileIds: [] };
  const profiles = new Set(kids.profileIds.map(userKey));
  const administrators = new Set((administratorIds ?? []).map(userKey));
  const kidsProfileIds = memberIds.filter((id) => profiles.has(userKey(id)) && !administrators.has(userKey(id)));
  const bound = new Set(Object.values(kids.devices).map((binding) => deviceKey(binding.deviceId)));
  const deviceBound = deviceIds.some((id) => bound.has(deviceKey(id)));
  const effectiveMemberIds = !deviceBound ? memberIds : administratorIds === undefined ? [] : kidsProfileIds;
  return { householdMemberIds: memberIds, effectiveMemberIds, deviceBound, kidsProfileIds };
}

/** Whether `userId` is one of `profileIds`, compared as Jellyfin reads user IDs. */
export function isKidsProfile(profileIds: readonly string[], userId: string): boolean {
  const key = userKey(userId);
  return key !== '' && profileIds.some((id) => userKey(id) === key);
}

/** The request headers a DeviceId can come in, in lower case: the two authorization headers and X-Emby-Device-Id. */
const DEVICE_ID_HEADERS = new Set(['authorization', 'x-emby-authorization', 'x-emby-device-id']);

/**
 * Every DeviceId a request carries, however it gives one, so that a request is bound if any of them is (see
 * {@link kidsScope}):
 * - every `DeviceId` field (repeated ones included) of every `Authorization` and `X-Emby-Authorization` line, whatever
 *   its scheme, quoted values that hold commas included (see {@link authorizationFieldList});
 * - every `X-Emby-Device-Id` line;
 * - every `deviceId` query parameter, in any letter case.
 * `rawHeaders` are Node's `request.rawHeaders` (name, value, name, value…): unlike `request.headers`, they keep every line
 * of a repeated header, which Node otherwise drops (`Authorization`) or joins. A header value is taken both as given and
 * percent-decoded, as Jellyfin decodes it. Empty values are left out; duplicates are kept once.
 */
export function requestDeviceIds(rawHeaders: readonly string[], query: Iterable<[string, string]>): string[] {
  const ids = new Set<string>();
  const add = (value: string) => {
    for (const id of [value.trim(), urlDecode(value).trim()]) if (id) ids.add(id);
  };
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = (rawHeaders[index] as string).toLowerCase();
    const value = rawHeaders[index + 1] as string;
    if (!DEVICE_ID_HEADERS.has(name)) continue;
    if (name === 'x-emby-device-id') add(value);
    else for (const [field, fieldValue] of authorizationFieldList(value)) if (field === 'deviceid') add(fieldValue);
  }
  for (const [name, value] of query) {
    if (name.toLowerCase() === 'deviceid' && value.trim()) ids.add(value.trim());
  }
  return [...ids];
}

/**
 * Every field of an authorization header value, in order and repeated ones included, as `[lower-case name, value]`: the
 * value unquoted and trimmed but still percent-encoded (see {@link urlDecode}). Fields are split on commas outside double
 * quotes, as Jellyfin splits them, so a quoted value may hold commas. A scheme (`MediaBrowser `, `Emby `), or anything
 * else before a field's name (such as a second scheme where two header lines were joined), is not part of the name.
 */
export function authorizationFieldList(value: string): Array<[string, string]> {
  const parts: string[] = [];
  let part = '';
  let quoted = false;
  for (const character of value) {
    if (character === '"') quoted = !quoted;
    if (character === ',' && !quoted) {
      parts.push(part);
      part = '';
    } else part += character;
  }
  parts.push(part);
  const fields: Array<[string, string]> = [];
  for (const entry of parts) {
    const equals = entry.indexOf('=');
    if (equals < 0) continue;
    const name = entry.slice(0, equals).trim().split(/\s+/).at(-1)?.toLowerCase() ?? '';
    let fieldValue = entry.slice(equals + 1).trim();
    if (fieldValue.startsWith('"')) fieldValue = fieldValue.slice(1, fieldValue.endsWith('"') && fieldValue.length > 1 ? -1 : undefined);
    if (/^[a-z_-]+$/i.test(name)) fields.push([name, fieldValue.trim()]);
  }
  return fields;
}

/**
 * The fields of a `MediaBrowser` (or `Emby`) authorization header, by lower-case name (the last of a repeated one), each
 * value unquoted and trimmed but still percent-encoded (see {@link urlDecode}); undefined for another scheme.
 */
export function authorizationFields(value: string): Map<string, string> | undefined {
  if (!/^\s*(mediabrowser|emby)\s+/i.test(value)) return undefined;
  return new Map(authorizationFieldList(value));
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
