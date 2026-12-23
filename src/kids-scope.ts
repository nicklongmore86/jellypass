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
 * DeviceId is never bound: its token alone is judged, against every member. Released JellyPass apps that send none rely
 * on that. A DeviceId is only what the client says of itself, so a binding holds for apps that name their device
 * honestly; it is no control over someone who can choose what a client sends.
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
 *   its scheme, quoted values that hold commas included (see {@link authorizationDeviceIdValues});
 * - every `X-Emby-Device-Id` line;
 * - every `deviceId` query parameter, in any letter case.
 * `rawHeaders` are Node's `request.rawHeaders` (name, value, name, value…): unlike `request.headers`, they keep every line
 * of a repeated header, which Node otherwise drops (`Authorization`) or joins. Each value found is kept in every form a
 * reader might give it (see {@link deviceIdForms}), Jellyfin's own included, so no reading of it can step out of a
 * binding. Empty values are left out; duplicates are kept once.
 */
export function requestDeviceIds(rawHeaders: readonly string[], query: Iterable<[string, string]>): string[] {
  const ids = new Set<string>();
  const add = (value: string) => {
    // A DeviceId is compared trimmed (see deviceKey), so each form is kept trimmed.
    for (const id of deviceIdForms(value)) ids.add(id);
  };
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = (rawHeaders[index] as string).toLowerCase();
    const value = rawHeaders[index + 1] as string;
    if (!DEVICE_ID_HEADERS.has(name)) continue;
    if (name === 'x-emby-device-id') add(value);
    else for (const raw of authorizationDeviceIdValues(value)) add(raw);
  }
  for (const [name, value] of query) {
    if (name.toLowerCase() === 'deviceid') add(value);
  }
  return [...ids];
}

/**
 * Every `DeviceId` value an authorization header value holds, as given (quotes and percent-encoding left in), from real
 * fields only, read two ways:
 * - exactly as Jellyfin's AuthorizationContext.GetParts reads the header (a quote opens or closes a value, a comma
 *   outside one ends a field, an `=` outside one starts its value);
 * - as {@link authorizationFieldList} reads it (a field's name is the text before its first `=`).
 * A field is a DeviceId if its name is `DeviceId` in any letter case, alone or after the scheme (`MediaBrowser`, `Emby`,
 * as where two header lines were joined): never `XDeviceId`, `My DeviceId`, or text inside another field's value. A
 * header neither reading finds a DeviceId field in gives none, like a request without one.
 */
export function authorizationDeviceIdValues(value: string): string[] {
  const values: string[] = [];
  for (const [key, raw] of jellyfinParts(value)) if (fieldName(key) === 'deviceid') values.push(raw);
  for (const [name, raw] of rawAuthorizationFields(value)) if (name === 'deviceid') values.push(raw);
  return values;
}

/**
 * Every form of a DeviceId field's value as given that a reader may take it as, trimmed: as given or percent-decoded,
 * with backslash-escaped quotes unescaped or not, with one enclosing quote or every quote taken off each end (Jellyfin
 * takes every one off, then percent-decodes), each percent-decoded too. Empty forms are left out.
 */
export function deviceIdForms(value: string): string[] {
  const forms = new Set<string>();
  for (const decoded of [value, urlDecode(value)]) {
    for (const given of [decoded, decoded.replace(/\\"/g, '"')]) {
      const trimmed = given.trim();
      for (const form of [given.replace(/^"+|"+$/g, ''), trimmed.replace(/^"+|"+$/g, ''), trimmed.replace(/^"/, '').replace(/"$/, '')]) {
        for (const candidate of [form.trim(), urlDecode(form).trim()]) if (candidate) forms.add(candidate);
      }
    }
  }
  return [...forms];
}

/**
 * The fields of authorization parameters exactly as Jellyfin 10.11's AuthorizationContext.GetParts splits them, every one
 * kept (Jellyfin keeps the last of a repeated key), each value as given: a quote opens or closes a value, a comma outside
 * one ends a field, and an `=` outside one ends its key.
 */
function jellyfinParts(parameters: string): Array<[string, string]> {
  const parts: Array<[string, string]> = [];
  let escaped = false;
  let start = 0;
  let key = '';
  for (let index = 0; index < parameters.length; index += 1) {
    const character = parameters[index];
    if (character === '"' || character === ',') {
      escaped = !escaped === (character === '"');
      if (character === ',' && !escaped) {
        if (start < index) {
          parts.push([key, parameters.slice(start, index)]);
          key = '';
        }
        start = index + 1;
      }
    } else if (!escaped && character === '=') {
      key = parameters.slice(start, index).trim();
      start = index + 1;
    }
  }
  if (start < parameters.length) parts.push([key, parameters.slice(start)]);
  return parts;
}

/**
 * A field's name, in lower case, without the scheme where one leads it (the first field of a header, or of a second
 * header line joined to it); empty if it is not a name (letters, `_` and `-` only).
 */
function fieldName(text: string): string {
  const name = text.trim().replace(/^(?:mediabrowser|emby)\s+/i, '').toLowerCase();
  return /^[a-z_-]+$/.test(name) ? name : '';
}

/** {@link authorizationFieldList}'s fields with each value as given: quotes and surrounding spaces left in. */
function rawAuthorizationFields(value: string): Array<[string, string]> {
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
    const name = fieldName(entry.slice(0, equals));
    if (name) fields.push([name, entry.slice(equals + 1)]);
  }
  return fields;
}

/**
 * Every field of an authorization header value, in order and repeated ones included, as `[lower-case name, value]`: the
 * value unquoted and trimmed but still percent-encoded (see {@link urlDecode}). Fields are split on commas outside double
 * quotes, as Jellyfin splits them, so a quoted value may hold commas. A scheme (`MediaBrowser `, `Emby `), or anything
 * else before a field's name (such as a second scheme where two header lines were joined), is not part of the name.
 */
export function authorizationFieldList(value: string): Array<[string, string]> {
  return rawAuthorizationFields(value).map(([name, raw]) => {
    let fieldValue = raw.trim();
    if (fieldValue.startsWith('"')) fieldValue = fieldValue.slice(1, fieldValue.endsWith('"') && fieldValue.length > 1 ? -1 : undefined);
    return [name, fieldValue.trim()];
  });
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
