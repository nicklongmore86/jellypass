# Household access and passwordless sign-in

## Status

A household address is served by a TLS-terminating reverse proxy that forwards the original `Host` header to JellyPass's member listener, which then proxies Jellyfin. Since 4.0.0 a household's addresses are whatever HTTPS origins the administrator maps to it (any hostname, an optional port); the admin site is on a separate, private admin listener and never on the member listener.

Read-only verification of a deployed household origin on 2026-09-01 confirmed:

- the household origin returns four public Jellyfin profiles, exactly matching the four user IDs in that household's access group;
- Quick Connect is globally disabled;
- Jellyfin branding includes a `JellyPass household profile picker` rule;
- the direct Manual Login action and secondary login controls are hidden,
  removing arbitrary username entry, Forgot Password, and Quick Connect while
  preserving the password prompt after an allowed profile is selected.

The recovered integration suite confirms that password authentication is still deliberately proxied through the household origin. The controls are hidden, but the corresponding API endpoints are not blocked. [Household sign-in](#household-sign-in), step 1 of the sign-in plan, can be turned on per household: one household password unlocks a device, and members then choose their profile. It is off by default.

## Goal

Give every household its own JellyPass address, mapped to it in the admin API. The hostname can be any name the administrator controls, for example:

```text
https://media.example.com        → household-a
https://films.example.net:8443   → household-b
```

Jellyfin clients use the household address as their server address. JellyPass uses that address to present only the household's users instead of the server-wide public-user list. Sign-in works like a streaming service's profile screen. A household password unlocks a device once, and the device is remembered. Members then choose their profile with one tap and switch profiles without the password. All of this is built into JellyPass, with no identity provider. It replaces the earlier plan of mapping each person to an identity-provider account.

The administrator retains a separate recovery path that is not exposed through household addresses.

## Required behavior

### Household-scoped discovery

- An access group's stable ID is also its household ID; its Jellyfin user IDs are the visible household members.
- A household's addresses come from the address map in the state file: a canonical origin and aliases per household (the admin site's Groups → Addresses, or `PUT /v1/groups/{id}/addresses`). The `Host` header is matched exactly against them, case-insensitively and with default ports normalised; no naming rule applies. Installs from before 4.0.0 keep the legacy derived address `HOUSEHOLD_HOST_PREFIX + group ID + "." + HOUSEHOLD_DOMAIN` (prefix `jelly-` by default) as an extra address of every household; an address both would give is a configuration error.
- Requests with an unknown hostname fail closed with a fixed `421` on the member listener. They must not fall back to the complete Jellyfin user list, nor to the admin site.
- A request that does not name exactly one host (two `Host` headers, a `Host` that is not a plain `host[:port]` or whose port is outside 1–65535, an absolute-form target whose authority is not the `Host`) fails closed with a fixed `400 invalid_host` on both listeners, HTTP and WebSocket alike, before a household is chosen, so a proxy and JellyPass can never read different hosts. HTTP/1.0 may leave `Host` out; such a request (with an origin-form target) names no household, as before.
- `GET /Users/Public` is intercepted on a household address and filtered to that household's user IDs.
- The response preserves Jellyfin's schema and the upstream ordering of the remaining users.
- Household hosts refuse request paths containing `//`, including after one percent-decode and with a backslash (`\` or `%5C`) read as a slash (`/\`, `/\evil.example`), with the fixed JSON `404 {"error":"not_found"}` before interception or relay. WebSocket upgrades receive the same refusal and close cleanly. A single trailing slash remains allowed; query values are unaffected. Clients must not send `//` in paths. Tests show that real Jellyfin returns `404` for repeated-slash discovery paths and stock jellyfin-web's `config.json` has `servers: []`. This is precautionary hardening, not a confirmed data disclosure.
- All other supported Jellyfin traffic is proxied without buffering large media bodies and with range requests, streaming, and WebSocket upgrades preserved.
- JellyPass reads the household from the HTTP `Host` authority only, never from `X-Forwarded-Host`. It cannot tell whether a request came through the reverse proxy, so the member listener must be reachable only by that proxy, which must pass the browser's `Host` on unchanged. `TRUSTED_PROXIES` (required with the gateway on) governs which peers' `X-Forwarded-For` is believed for rate limits; it does not gate `Host`. TLS and DNS ownership remain outside the application.

Filtering public discovery is a usability and privacy boundary. It is not authorization: authenticated Jellyfin policy remains the authority for media access.

### Remove legacy login paths

- Quick Connect is disabled globally in Jellyfin (`QuickConnectAvailable=false`).
- Household origins independently return a non-cacheable `false` from `GET /QuickConnect/Enabled` so stale or accidental global configuration cannot advertise Quick Connect there.
- Household origins also refuse every other Quick Connect call themselves, so enabling Quick Connect in Jellyfin never opens a sign-in that skips the membership check below: `/QuickConnect/Initiate`, `/QuickConnect/Connect`, `/QuickConnect/Authorize`, `/Users/AuthenticateWithQuickConnect`, any other path under `/QuickConnect`, and `/QuickConnect/Enabled` by any method but `GET` get a fixed, non-cacheable `403 {"error":"household_quick_connect_disabled"}`, the same for every caller, and never reach Jellyfin. A WebSocket upgrade to any of them is answered `404` and never reaches Jellyfin either.
- Household relay paths are denied by default. The single auditable table in `src/gateway-route-policy.ts` lists a member-only subset of Jellyfin 10.11.11 and 12.4.0 OpenAPI paths, plus explicit legacy client routes, web assets, the session socket and vetted plugin compatibility routes. Every entry has a purpose comment. A route outside that table gets fixed, non-cacheable `404 {"error":"not_found"}` before authentication or relay, including a WebSocket upgrade. Unknown plugin namespaces and lookalike namespaces are refused automatically. Only `/socket` may upgrade.
- The Jellyfin Enhanced compatibility entries retain its loader, bundle, JavaScript, locales, version, public-config, bootstrap, tag styles, specific TMDB movie/search/genre/validate calls, watch providers, AniList reviews, items, item statistics and translations. `public-config` is relayed byte-identically, without stripping fields or reserialising JSON. These are the previously allowed plugin routes covered by the regression suite, not a blanket promise about every future plugin release. Streamyfin and Enhanced's Seerr/arr/proxy, local reviews and by-provider item lookup remain refused. No new plugin route is implicitly trusted. Enhanced's activity feed (`/JellyfinEnhanced/activity`) and active streams (`/JellyfinEnhanced/active-streams/sessions`) are refused by default with the same fixed `404`: whether they list other users, of any household, is up to plugin settings JellyPass cannot check. `bootstrap`, the plugin's startup answer, has a copy of the active streams, which JellyPass replaces with `null`, as the plugin does when the caller may not see them; the rest of it is kept, and one that cannot be read gets a `502`, after which the plugin's script loads its parts one by one. Item statistics (`/JellyfinEnhanced/item-stats/{userId}/{itemId}`) are relayed only for the caller's own user ID. With one of these features on in the plugin, a household address shows it as failed to load; turn it off in the plugin to remove it. An administrator who accepts what the two refused routes show can add them with [`HOUSEHOLD_PLUGIN_ROUTES`](server-reference.md), which is empty by default.
- The PWA (`app/src/api.ts`) and mobile (`mobile/src/api`) use the intercepted public picker, authentication, logout and `/jellypass/app/v1` API; the TV add-on (`tv/src/api.ts`) uses the same app API and `/web/#/details` links. Jellyfin-web additionally needs `/web/*` (its page, JavaScript chunks, CSS, locale and client configuration assets), `/System/Info/Public`, `/Branding/Configuration`, `/Branding/Css[.css]`, `/DisplayPreferences/{id}`, `/UserViews`, `/Users/Me`, `/Items`, `/Items/{id}/Images/...`, `/Items/{id}/PlaybackInfo`, `/Shows/NextUp`, session capabilities/progress/logout and `/socket`. The table also retains HLS, subtitle and attachment templates. Existing item/user/token/SyncPlay checks still apply to every permitted route; the table never grants access to a protected item.
- An administrator may explicitly add exact lowercase paths through `HOUSEHOLD_PLUGIN_ROUTES` (see [the server reference](server-reference.md#deployment-self-check-and-plugin-routes)). There are no namespace wildcards. Existing explicit security refusals cannot be overridden this way. New plugin routes should receive a privacy review before they are exposed to members.
- Every path decision on a household origin (these, and the sign-in, public-users, branding, password-recovery, sign-out, protected-media and `/jellypass/...` ones below) is made on the route Jellyfin takes the path to: each segment percent-decoded once, in any case, with empty segments (trailing or repeated slashes) dropped, and with Jellyfin's legacy `/emby` or `/mediabrowser` prefix removed. An unknown route still containing percent-encoding after one decoding is refused (`400`); on an allowed route, another decoding is refused if it would change which check applies. This may match a path Jellyfin does not route (repeated slashes), never the other way round. An allowed request is sent to Jellyfin as the client spelled it; an unknown canonical route is refused.
- A path Jellyfin might read otherwise than the gateway is refused with a fixed, non-cacheable `400 {"error":"invalid_request"}` and never reaches Jellyfin (a WebSocket upgrade gets `400` too): a target that is not a path, a raw backslash, `#` or character outside printable ASCII, invalid percent-encoding, an encoded slash or backslash (Jellyfin keeps it inside its segment), a `.` or `..` segment, encoded or not (Jellyfin resolves it), a control character, anything still percent-encoded after one decoding, or a legacy prefix after another.
- The query relayed is the query checked. A raw `#` anywhere in the target (a URL parser ends the query there, Jellyfin does not), two different values of `itemId`, `deviceId`, `api_key`, `ApiKey` or `access_token`, or one of these or a user parameter encoded whole in a key (`itemId%3D...`) that is not the query's only pair, gets the same fixed `400`, for a WebSocket upgrade too. Keys are compared percent-decoded and in any case, as Jellyfin compares them, and values as Jellyfin reads them (GUID spellings, DeviceIds trimmed and in any case). Two different users in one user parameter get the fixed `404` below. Jellyfin 10.11.11's and 12.4.0's OpenAPI documents declare none of these as a list, so no client repeats one to mean several values; the keys they do declare as lists (`fields`, `includeItemTypes`, `ids` and others, which Jellyfin web repeats) and every other key are relayed as sent.
- Jellyfin's obsolete `POST /Users/{id}/Authenticate` signs anyone in by ID and password, and no Jellyfin client uses it, so a household origin offers it to no one: every call, a member's or not, counts against the same per-address sign-in limit as `AuthenticateByName` and gets the same `401 {"error":"invalid_credentials"}` a refused sign-in by name gets, after the same minimum delay, without asking Jellyfin.
- Every route that names an item (anything under `/Videos/{id}`, `/Audio/{id}` and `/Items/{id}`, HLS playlists and segments, subtitles and attachments included; the user-data, played, favourite and playing routes; `/MediaSegments/{id}`; `/Shows/{id}/...`; the `InstantMix` and `Similar` routes of an item) and every `itemId` query parameter on them is checked against the caller's own Jellyfin view of the item, with the caller's own credentials, before it is proxied. Jellyfin 10.11 does not check most of these itself. An item the caller may not see gets a fixed `404 {"error":"item_not_found"}`. Item images (`GET`/`HEAD /Items/{id}/Images/...`) are the exception: Jellyfin serves them to anyone, and clients load them without credentials. Jellyfin's anonymous live TV routes for its own transcoder (`/LiveTv/LiveRecordings/...`, `/LiveTv/LiveStreamFiles/...`) get `404`. The full route table is in PR #66.
- Every user ID a request names must be the caller's own, as Jellyfin reports it for the request's own credentials: the second segment of every route under `/Users` but Jellyfin's fixed ones (`/Users/Me`, `/Users/Public`, `/Users/AuthenticateByName` and the like), the user in `/Sessions/{id}/User/{userId}`, and every non-empty `userId`, `controllableByUserId` and `controllingUserId` query parameter (any case, every copy of a repeated one). Jellyfin 10.11 trusts some of these for the caller (`GET /Playlists/{id}/Items?userId=` lists another user's private playlist). IDs are compared as Jellyfin reads them (dashes, braces, case); anything else gets the same fixed `404 {"error":"item_not_found"}` before Jellyfin is asked. Jellyfin administrators are not exempt. A user's picture (`GET`/`HEAD /Users/{id}/Images/...`, `/UserImage?userId=`) is the exception: the profile picker loads it without credentials, so it is served for the household's own members and refused for anyone else. The user in `/Playlists/{id}/Users/{userId}` (`GET`, `POST`, `DELETE`) is not checked: it is who the playlist is shared with, not who acts, and Jellyfin checks the caller's own rights there (the caller must see the playlist; reading another user's share takes the caller's `CanEdit`, changing a share ownership), so these routes are relayed unchanged (Jellyfin 10.11.3 itself fails a first share by path with `500` and answers `204` to a removal by path while keeping the share; sharing by `Users[].UserId` in the playlist body works); a `userId` query parameter there must still be the caller's own. The audit of every Jellyfin route that takes a user ID is in PR #66.
- A household origin does not list another household's members (the one exception, SyncPlay's WebSocket messages, is below). Jellyfin 10.11 lists every user (name, ID and policy) to any signed-in user at `GET /Users`, every SyncPlay group with its participants' names to anyone at `GET /SyncPlay/List` and `GET /SyncPlay/{id}`, and every remote-controllable session with its users' names, at `GET /Sessions`, to a user allowed to control other users' sessions. On a household origin these are narrowed to the household's members, in Jellyfin's own order and schema: `GET /Users` keeps only members (Jellyfin's `isHidden` and `isDisabled` filters still apply), `GET /Sessions` only sessions all of whose users (`UserId` and every `AdditionalUsers` entry) are members, and `GET /SyncPlay/List` only groups with at least one participant, all of them members (SyncPlay names participants only by name, which is matched to the members' Jellyfin names). `GET /SyncPlay/{id}` for any other group, and for one Jellyfin does not have, gets the fixed `404 {"error":"item_not_found"}`. These listings, and the sign-in screen's `GET /Users/Public`, fail closed: only Jellyfin's `200` is relayed, narrowed, and never any other answer's body. A `200` that is not the expected JSON, and any other `2xx` or `3xx`, gets `502` with a fixed error; a `401` gets the fixed `401 {"error":"unauthorized"}`, a `404` the fixed `404 {"error":"item_not_found"}`, any other `4xx` its own status with `{"error":"jellyfin_refused"}`, and a `5xx` `502 {"error":"jellyfin_unavailable"}`. Jellyfin 10.11 also lets anyone join any SyncPlay group by its ID (`POST /SyncPlay/Join`, `{"GroupId": ...}`; SyncPlayManager.JoinGroup checks only the caller's SyncPlay access and that the group exists), and then sends the joiner the group's participants' names over the WebSocket (`GroupJoined`, `UserJoined`). On a household origin a join is relayed only for a group that, as Jellyfin's `GET /SyncPlay/{id}` describes it to the caller, has at least one participant, all of them members; any other group, and one Jellyfin does not have, gets the same fixed `404 {"error":"item_not_found"}` without the join reaching Jellyfin. A body that is not a JSON object with one `GroupId` (any case) that is a GUID gets `400 {"error":"invalid_request"}`, and Jellyfin is sent the checked group ID alone. Every other SyncPlay route acts on the group the caller's session is already in. WebSocket messages are relayed unfiltered, so a member who joined a household group still learns the names of anyone who joins it later through the main Jellyfin site, or in the moment between the check and the join; another household's members cannot join it through their own household origins. A `userId` or `controllableByUserId` in their query must still be the caller's own. Jellyfin's other routes that reveal users (`/Devices`, `/System/ActivityLog/Entries`, `/Auth/Keys`, `/Startup/User`) are refused with fixed `404 {"error":"not_found"}` before authentication or relay; `GET /Users/{id}` and every route under it is checked as above. The audit of every such route is in the pull request that added this.
- A household origin never tells a member which private titles they may not see through a user object. JellyPass keeps a `jfa:private:<itemId>` tag in `Policy.BlockedTags` for each, and Jellyfin gives a user's policy to the user, to every signed-in user (`GET /Users`) and to anyone not signed in (`GET /Users/Public`). JellyPass's own tags (that prefix, in any case) are left out of the user in the answer to `POST /Users/AuthenticateByName`, of `GET /Users/Me`, `GET /Users/{id}` and `GET /Users`, and of `GET /Sessions`; every other policy field, an administrator's own blocked tags included, is kept. These are all the answers Jellyfin 10.11.11's and 12.4.0's OpenAPI documents give a user object or policy in, but for Quick Connect's and `POST /Users/New`, which a household origin refuses. `GET /Users/Public` is cut down to what a profile picker needs: `Id`, `Name`, `ServerId`, `ServerName`, `PrimaryImageTag`, `PrimaryImageAspectRatio`, `HasPassword`, `HasConfiguredPassword` and `HasConfiguredEasyPassword`. Jellyfin is asked for each of these answers whole and unencoded (no range, no validators); one encoded all the same (`gzip`, `br`, `deflate`) is decoded, and the answer is sent with its own length and without the headers that described Jellyfin's bytes. One that cannot be read is never relayed: it gets a fixed `502` (`401 invalid_credentials` for a sign-in), and only a `200` is relayed at all, as for the listings above. The lists of tags in use (`GET /Items/Filters` and `GET /Items/Filters2`) leave those tags out in the same way; an item's own `Tags` are relayed as they are, as only a caller who may see the item gets it.
- The same tags are left out of what Jellyfin sends over the WebSocket (`/socket`): its `UserUpdated` message has the user object, and Jellyfin 12.1 and later send it at every change of the user's policy. Each message Jellyfin sends is read whole, up to 8 MiB, and relayed as the bytes it came in, unless it has such a tag, in which case it is sent again without it. Ping, pong and close frames are relayed at once. The client's own messages are never read. JellyPass offers Jellyfin no WebSocket extension, so nothing is compressed there (Jellyfin does not compress its messages anyway), and answers the upgrade `502` if one is accepted all the same. A message that is not JSON, is larger, or breaks the WebSocket protocol closes the connection, with a warning in the log, and is never relayed; clients connect again.
- On a household origin a Jellyfin token works only if it is a household member's. Every request relayed to Jellyfin that carries a token, in any form Jellyfin reads (`Token` in an `Authorization` or `X-Emby-Authorization` header, `X-Emby-Token`, `X-MediaBrowser-Token`, or an `api_key`, `ApiKey` or `access_token` query parameter, in any case, also as a single encoded query key), is checked with Jellyfin's `GET /Users/Me` for those same credentials before it is relayed. A token that is not a member's, valid at Jellyfin or not, gets the same fixed, non-cacheable `401 {"error":"unauthorized"}`, and a WebSocket upgrade with one gets `401`; neither reaches Jellyfin, so the answer tells nothing about the token. Routes that name an item or a user (above) give the same token their fixed `404 {"error":"item_not_found"}`. A token issued on another household's origin, or on the main Jellyfin site, is therefore refused; clients that use the main Jellyfin site directly are unaffected. Whom a token belongs to (or that Jellyfin rejects it) is remembered for a minute, and forgotten at once by a sign-out through the household origin; membership itself is checked on every request. An allowed request that carries no token is relayed as before (Jellyfin's own files, public server information, item images), and the sign-in screen's own calls (`GET /Users/Public`, `GET /Branding/Configuration`, `POST /Users/AuthenticateByName`) are answered whatever token they carry, as Jellyfin answers them. The household app keeps its own membership checks. `POST /Sessions/Logout` is relayed only with a member's token: Jellyfin ends the session of the token it reads first, the one `GET /Users/Me` answers for, so a sign-out with any other token, valid at Jellyfin or not, or with none, gets the same `401 {"error":"unauthorized"}`, is never sent to Jellyfin and revokes nothing. A member's sign-out forgets its tokens and revokes the session as before; if Jellyfin cannot say whose the token is, the tokens are forgotten all the same and the sign-out gets `502 {"error":"jellyfin_unavailable"}` without reaching Jellyfin.
- Household login pages do not expose Forgot Password, Quick Connect or server selection. Manual Login stays: Jellyfin leaves hidden users off its public list (and so off the household's picker), and a hidden member signs in by typing their name. This is implemented by augmenting Jellyfin's branding response for household hosts.
- `POST /Users/AuthenticateByName` on a household host signs in only that household's members. The name is looked up in Jellyfin's full user list (hidden users included, matched case-insensitively), Jellyfin is asked to sign in that member by their own name, and a session for anyone else is revoked at once. Only a sign-in that works is answered by Jellyfin; every other attempt gets one of three fixed answers, with the same headers, no sooner than one second after it arrived, none of them depending on whether the name is a member's:
  - `400 {"error":"invalid_request"}` for a request Jellyfin would refuse whoever it named: no `Authorization` (or `X-Emby-Authorization`) header with the `MediaBrowser` (or `Emby`) scheme and a non-empty `Client`, `Device`, `DeviceId` and `Version`, or a body that is not `{"Username": string, "Pw": string}`. This is decided before the name is looked up.
  - `502 {"error":"jellyfin_unavailable"}` when Jellyfin's user list cannot be read. It is read for a member and for any other name alike: a member's sign-in that Jellyfin fails or never answers (15 seconds) reads the list afresh, as a name not found in a reused list does.
  - `401 {"error":"invalid_credentials"}` (never Jellyfin's own text) for everything else: a name that is no member's, a wrong password, and any other answer Jellyfin gives a member but success.

  Every attempt counts toward the same per-client limit (20 in 5 minutes).
- Members marked passwordless in JellyPass sign in with one tap. Jellyfin reports `HasPassword: true` for every public user, including accounts with an empty password, so its web client always shows the password form. On household hosts, JellyPass rewrites `HasPassword` and `HasConfiguredPassword` to `false` for marked members, and the web client then authenticates them with an empty password as soon as the profile is selected. Users created without a password are marked automatically; existing users are marked in the group dialog's "One-tap sign-in" list or with `PUT /v1/users/{userId}/sign-in`. Administrators cannot be marked. One-tap sign-in uses an empty Jellyfin password, so anyone who can reach that household address can pick a visible passwordless member and act as them. Knowing or guessing a hidden member's name is enough to sign in as them the same way, so hiding a profile is no protection for a passwordless account. The mark only changes the profile picker: any member with no Jellyfin password can be signed in this way, marked or not, and only a Jellyfin password protects them. One-tap sign-in does not establish household membership through an identity provider. If that is not acceptable for a member, give them a password and remove the mark. A marked member who has a password can still sign in with it, but tapping their profile fails first. This is an interim step until household SSO replaces local login.
- Hiding controls is not sufficient enforcement. When SSO replaces local login, household entry points must also reject unauthenticated password-login and password-recovery routes, including `POST /Users/AuthenticateByName`, `POST /Users/ForgotPassword`, and `POST /Users/ForgotPassword/Pin`.
- Existing authenticated Jellyfin API traffic must continue to work; changing a password from an authenticated account is a separate policy decision.
- An administrator-only recovery origin remains available for emergencies and must not share a household hostname.

### Household sign-in

Household sign-in works at the level of the household, not the person. A household that turns it on has one household password. A device that enters it on the household's address is signed in to the household (a *device session*). On that device, the household's profile picker works as before, with one tap for profiles that have no password (on Jellyfin 12, for members marked passwordless, as described above). Signing out of a profile returns to the picker. Signing the device out of the household is a separate action, on the sign-in page. Nothing ties a profile to a person; a profile that needs protecting within the household keeps its own Jellyfin password.

**Off by default, per household.** The administrator sets a password (8 to 256 characters) and turns on **Require household sign-in** in the household's dialog in the admin site (Groups, then **Household sign-in…**). The admin API does the same with `PUT /v1/groups/{id}/household-login/password` and `PUT /v1/groups/{id}/household-login` (`{"required": true}`). The switch cannot be turned on without a password (`409 household_password_not_set`). The password cannot be cleared while the switch is on (`409 household_sign_in_required_on`). While the switch is off, the household's address behaves exactly as without household sign-in, even with a password set.

**Turning it on** signs out every device of the household: tokens issued before are refused there from then on. Each device enters the household password once, then signs in to its profile again. The current phone app, TVs (the Samsung app and Jellyfin's own TV apps) and third-party apps cannot sign in to a household that requires it yet. The admin site says so next to the switch and asks before turning it on. Turning it off again signs out, at Jellyfin, every token recorded for the household (they are queued for revocation, as when a session ends): nothing signed in while it was on keeps working once it is off, so each profile signs in again. The device sessions are kept for when it is turned on again.

**The password** is hashed with scrypt from `node:crypto` (N = 2^15, r = 8, p = 1, a 32-byte key and a random 16-byte salt). The parameters are stored with the hash, so they can be raised later. It is compared in constant time, and at most two hashes are computed at once, with up to 32 waiting (see "Limits"); a busy server answers `503 busy`. A password is 8 to 256 characters (code points after NFC normalisation) without control characters, at setup and at unlock alike. Scrypt parameters, stored or configured, are refused past 128 MiB of memory (128·N·r) or N·r·p = 2^22 of work. Neither the password nor its hash or salt is logged or returned by any API. Setting or changing it signs out every device of the household.

#### The sign-in page and its API

Every household address serves these, whether the household requires household sign-in or not. They are never relayed to Jellyfin, under any spelling:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/jellypass/household/` | The sign-in page (`/jellypass/household` redirects to it). An optional `next` of `/web/` or `/jellypass/app/` says where to go afterwards. Its own `household.js` and `household.css` sit beside it. |
| `GET` | `/jellypass/household/v1/status` | `{"required", "available", "unlocked", "device"}` for this device: whether the household requires household sign-in, whether it has a password, and this device's session (`label`, `createdAt`, `expiresAt`, `carrier`) or `null`. |
| `POST` | `/jellypass/household/v1/unlock` | A browser's unlock: `{"password": "..."}`. It must come from the address's own pages (`Sec-Fetch-Site: same-origin`, else a matching `Origin`) or it gets `403 cross_origin_request_refused`. Success answers `200 {"status": "unlocked", "device": {...}}` and sets the device cookie. |
| `POST` | `/jellypass/household/v1/devices` | A cookieless device's unlock: `{"password": "...", "label": "Living room TV"}`. Success answers `201 {"status": "unlocked", "deviceSecret": "jpd_...", "device": {...}}`. The secret is given only this once, and the device sends it in the `X-JellyPass-Device` header from then on. This is for the Samsung and phone apps; neither uses it yet. |
| `POST` | `/jellypass/household/v1/sign-out` | Signs this device out of the household and clears its cookie. With the cookie, the request must come from the address's own pages. `503 sign_out_not_saved` means the device is signed out now but the state file could not be written (see "When the state file cannot be written"); the page says so rather than "signed out". |

Every POST must declare `Content-Type: application/json` (`415` otherwise), and has a 4 KiB body limit. A wrong password gets `401 invalid_household_password`, no sooner than one second after the request. A household without a password gets `409 household_sign_in_not_set_up`. An unlock checked while the household changed (every device signed out, the password changed, the switch turned on or off) gets `409 household_sign_in_changed`: try again. A limited unlock gets `429 too_many_unlock_attempts` with `Retry-After`. Every answer is `Cache-Control: no-store`. The page has a strict content security policy (`script-src 'self'`, `frame-ancestors 'none'`).

**Two carriers.** A browser's device secret is a `__Host-jellypass_device` cookie (`Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`, no `Domain`, 400 days). A cookieless device's secret goes in the `X-JellyPass-Device` header. A secret is 32 random bytes (`jpd_` and 43 base64url characters), and only its SHA-256 is stored. A request target that holds anything shaped like a secret, as sent or percent-decoded, gets `400 device_secret_in_url`, so a secret is never accepted in a URL. Neither carrier is ever relayed to Jellyfin. A request whose carriers name more than one session, or a session of another household or another address, is refused. An unlock from a device that already has a live session on this address (its cookie, or its header for a cookieless unlock) replaces that session in the same state-file write. Which session it replaces is decided in that write, and an old secret an earlier unlock already replaced leads to the session that replaced it, so two unlocks with the same old cookie, however they race, leave one live session.

**Cross-site requests.** A request authenticated by the cookie alone can change something only if it comes from the address's own pages: unlock, sign-out, and a profile sign-in. Otherwise it gets `403 cross_origin_request_refused`. A request that carries the header needs no such check, because another site's page cannot send it.

#### While a household requires it

Without a live device session for this household and address, and without a token recorded for one:

- `GET /Users/Public`, in every spelling, answers `200 []`, so the profile list is empty.
- Every sign-in route is refused with `401 {"error":"household_sign_in_required"}`, whatever the password, empty or not. That covers `POST /Users/AuthenticateByName` and `POST /Users/{id}/Authenticate` in every spelling Jellyfin routes (case, a trailing slash, percent-encoding and the `/emby` and `/mediabrowser` prefixes), and the household app API (`/jellypass/app/v1/...`).
- No route names a profile: routes that list or name users need a token, and a token needs a session.
- A browser that asks for `/`, `/web` or `/web/` is redirected (`302`) to `/jellypass/household/?next=%2Fweb%2F`. Jellyfin web's login screen (its branding disclaimer) links to the sign-in page, as does the web app's sign-in screen.

These stay public, because clients need them to start, and none of them names anyone:

- the sign-in page and its API (above);
- Jellyfin web's files: `GET /web/...` (`/web/index.html` is served rather than redirected) and `GET /`;
- `GET /System/Info/Public`, `GET /Branding/Configuration` and `GET /Branding/Css[.css]`;
- the household app's files (`/jellypass/app/...` except its API) and the TV add-on's files;
- `GET /QuickConnect/Enabled` (`false`) and the household host's fixed refusal of password recovery. Every other Quick Connect route (`/QuickConnect/Initiate`, `/Connect`, `/Authorize`, `/Users/AuthenticateWithQuickConnect`) answers a locked device `401 household_sign_in_required`, and a signed-in one the usual `403 household_quick_connect_disabled`;
- `GET` and `HEAD` of item images (`/Items/{id}/Images/...`). Jellyfin serves these to anyone, and an item ID names no person;
- `OPTIONS` preflights;
- routes the household host refuses anyway (unknown routes get their usual `404`).

User images (`/Users/{id}/Images/...`) need a device session.

`GET /Branding/Configuration` is public on every Jellyfin server, and so on a household address that requires household sign-in too: whatever the administrator writes in Jellyfin's login disclaimer and custom CSS is shown, verbatim, to anyone who reaches the address. Put nothing private there.

With a device session (the cookie or the header) but no token, the profile list and sign-in work as before. Kids mode and every household check still apply.

#### Tokens

A profile's sign-in through the household's address, made with a live device session, gets a Jellyfin token as before. Before the client receives it, JellyPass checks again, after Jellyfin answered, what may have changed meanwhile: the profile is still a member, the device's Kids scope still allows it, the household still requires household sign-in (or still does not), and the device session is still live. Then it records the token's SHA-256 against that device session, with the profile, the DeviceId it signed in with and a sealed copy of the token (see "Revoking tokens at Jellyfin"); the last checks are made in the same step as the record. A token that may not be handed out after all is queued for revocation (sealed, in the state file) before anything is sent to Jellyfin, so it is signed out even if JellyPass stops first, and the sign-in gets `401` (`household_sign_in_required`, or `invalid_credentials` for a profile no longer allowed). Without the token key, or with 10,000 revocations still queued, no token is recorded: the sign-in gets `503 household_sign_in_unavailable` and the token is revoked. A device session keeps at most 16 tokens; the oldest is revoked to make room.

On a household that requires household sign-in, a token works only if it was recorded for a live device session of this household, on the address that session unlocked on, and its profile is still a member. That holds in every form Jellyfin reads a token, or might read one. It covers `Token` in every `Authorization` and `X-Emby-Authorization` line (in any case and spelling of the field), a `Bearer` credential, `X-Emby-Token`, `X-MediaBrowser-Token`, and `api_key`, `ApiKey` and `access_token` query parameters (in any case, every copy), over HTTP and the WebSocket alike. A request may carry one token, in as many of these forms as it likes: two distinct values, even two recorded for the same session, are refused, over HTTP and the WebSocket alike, because one could be checked and another used. That token must belong to the session its cookie or header names, if it has one. It is the token checked for membership and Kids mode and the one relayed to Jellyfin. Anything else gets `401 {"error":"household_sign_in_required"}`. After that, the token is enough on its own: media players, Chromecast and external players that are given a URL with it keep working. A DeviceId is never proof of anything. jellyfin-web 12.4's `Token="null"` placeholder counts as no token, and opens nothing a request without a token could not reach.

A literal `Authorization: Bearer <token>` is not honoured by Jellyfin 10.11.11 or 12.4 (checked live: `401` over HTTP, `403` on `/socket`, alone or next to an `X-Emby-Authorization` header with client fields; `test:real` checks it on both versions). With household sign-in off, as before this change, a household host relays it as no token at all, so it gets nobody past a membership or Kids check. With household sign-in on, it counts as a token like the others and is refused unless recorded.

#### Ending sessions

A device session ends when:

- the device signs itself out (sign-in page, or `POST /jellypass/household/v1/sign-out`);
- the administrator signs it out, or every device of the household, from the admin site or with `DELETE /v1/groups/{id}/household-login/devices/{deviceId}` or `DELETE /v1/groups/{id}/household-login/devices`;
- the household password is set, changed or cleared;
- the household is deleted;
- the address it unlocked on is no longer the household's;
- it has not been used for 90 days, or 400 days have passed since it unlocked;
- the household reaches 50 sessions and it is the one used least recently.

When a session ends, its tokens are refused at once. Their open WebSockets and streams are closed. Each token is queued for revocation at Jellyfin in the same state-file write that ends the session, so a crash cannot lose it. Removing a member revokes only that member's tokens. A profile's own sign-out through the household's address (`POST /Sessions/Logout`) is refused from then on and its other connections close. Jellyfin signs it out as before, and JellyPass revokes it again shortly after, in case that sign-out was lost.

#### Revoking tokens at Jellyfin

Revocation is exact: `POST /Sessions/Logout` with the token itself, never a device deletion (a DeviceId may be shared by other sessions, which deleting the device would sign out too). JellyPass then checks that Jellyfin refuses the token (`GET /Users/Me` with it). One test run against Jellyfin 10.11 saw Jellyfin log a token out and keep accepting it, so a token that still works is signed out again on the retry schedule below. A revocation is done only when Jellyfin confirms it: signed out, or a token it does not know. One Jellyfin cannot take is retried, starting after 5 seconds and backing off to every 30 minutes, for as long as it takes; after 7 days it is shown as failed, and still retried.

To revoke after a restart, JellyPass keeps each recorded token sealed: AES-256-GCM, with a random 96-bit nonce per token, bound to its household and the token's hash (so a sealed copy cannot be moved to another entry), under a 256-bit key of its own. The sealed copy sits in the state file next to the token's hash; the key does not. When a revocation is confirmed, the sealed copy is removed with it. A token is unsealed only for the call that signs it out; JellyPass keeps no token in memory beyond the request that carries it or that call.

**The token key** is `household-login.key`, in the same directory as the state file (`/app/data/household-login.key` in the container, with the default `STATE_FILE`). JellyPass creates it the first time it starts with household addresses on (mode `0600`, never overwritten once it exists) and only ever reads it after that. It is never logged, never returned by an API and never written to the state file.

- **Back it up with the state file**, and restore both together. A state file restored without its key, or with another key, cannot unseal its queued revocations.
- **Without the key** (missing, unreadable, malformed or another key) JellyPass still starts. New household sign-ins are refused (`503 household_sign_in_unavailable`), every household host still refuses whatever household sign-in refuses, and each queued revocation that cannot be unsealed stays queued as **could not revoke at Jellyfin** (`failed: "key_unavailable"`): shown in the admin site and in `GET /v1/household-login`, retried, never marked done. A key file that went missing is replaced by a new key, which cannot unseal the old entries either. Restore the right key and restart JellyPass, or sign those tokens out at Jellyfin another way (Jellyfin's dashboard, Devices) and then clear them with `DELETE /v1/household-login/revocations/failed`.
- **Threat model.** Someone who can read both the state file and the key file (the whole data directory, or a backup of it) can unseal the tokens of the devices that are signed in through household sign-in now, until each is revoked, and use them at Jellyfin. The key adds no protection against them; it keeps tokens out of a state file that is copied, backed up, attached or shared on its own. Keep the data directory and its backups as private as Jellyfin's own data directory, which holds every token Jellyfin has issued in the clear.

#### When the state file cannot be written

A change that ends sessions or tokens (a device's sign-out, the administrator's, a password change, turning the switch off) takes effect in memory before the state file is written: the tokens are refused and their connections closed at once, and their revocations at Jellyfin go ahead from memory. If the write fails, the caller is told (the admin API answers `503` with `code: "not_saved"`; the sign-in page's sign-out answers `503 sign_out_not_saved` and says so), and JellyPass retries the write, from 5 seconds backing off to every minute, until it succeeds, and once more at shutdown. If the disk never recovers and JellyPass stops, the change is lost: after a restart the device session (and the household's last saved state) comes back. Its tokens were revoked at Jellyfin regardless, so they no longer work there; the device can still use the household's address with its cookie until it is signed out again, and its profiles must sign in again. An unlock whose write fails still unlocks, because losing it is safe: after a restart the device is asked for the password again.

A device's last use is kept in memory and written to the state file at most once an hour per session.

#### Limits

- Unlocks count per client network (an IPv4 address, or an IPv6 /64): 10 in 5 minutes, after which even the right password gets `429` with `Retry-After`.
- Failed unlocks also count per household, over 15 minutes. After 5 failures from networks that have not unlocked or used the household before, each unlock from such a network waits, from 250 ms doubling to 5 seconds. Each network holds at most one waiting place, and there are 256 in all; when they are all taken, a new network still gets one and the network that has waited longest gives way (`429`). A network that unlocked the household, or used one of its recorded tokens, in the last 30 days (since JellyPass last started; this is kept in memory) never waits.
- **Known devices** never wait for other clients' failures, and go first for hashing, across restarts: a device that carries the secret of one of the household's live sessions, or of a session a change of the whole household ended in the last 30 days (a password change, "sign out every device"; their secrets' hashes are kept in the state file as `knownDevices`, at most 50). A known device that gets the password wrong 3 times is known no more, so a stolen device whose session the administrator ended cannot keep guessing first; it is still limited per network like any other.
- Password checks: at most two at once, and 32 waiting, one per network. When the queue is full, a new network still gets a place and the oldest waiting unknown client gives way (`503 busy`); known devices are never pushed out by unknown ones.
- **What a large botnet can still do.** Each network is limited to 10 unlocks in 5 minutes, so to keep the waiting places or the hashing queue full for long, an attacker needs on the order of a thousand or more distinct networks (IPv4 addresses or IPv6 /64s). With that, new devices on new networks may wait, or be told to try again, for as long as the attack lasts. Devices already signed in are not affected (they need no unlock), known devices are still checked first, and no number of networks makes a wrong password unlock anything.
- The limits are the per-network and per-household counters (`AttemptCounter`, `KnownNetworks`) and the fair queues in household-login.ts. `TRUSTED_PROXIES` decides whose `X-Forwarded-For` is believed, as for every other limit.

Kids mode is unchanged and applies after household sign-in. Its restrictions are as strict as before: DeviceIds are relayed unchanged, so a device bound to Kids mode still lists and signs in only its kids profiles.

#### Not covered yet, and what comes next

- **Jellyfin's own address still accepts blank passwords.** Household sign-in protects the household's JellyPass address only. Anyone who can reach Jellyfin directly can still sign in to a profile with no password there. Managed profile passwords, the next step, will close that.
- The phone app, TVs (the Samsung app and Jellyfin's own TV apps) and third-party apps cannot sign in to a household that requires household sign-in. The cookieless carrier is there for them, but they do not use it yet.

Remaining steps, in order:

1. Managed profile passwords: JellyPass sets random Jellyfin passwords for household profiles, so Jellyfin's own address no longer accepts blank ones.
2. Pairing codes for TVs and the phone app (a short code shown on the device, confirmed from a signed-in one), using the cookieless carrier.
3. Gateway Quick Connect for third-party apps, bound to a device session.
4. Passkeys for the household unlock, then optional OIDC and PINs, and household managers who can sign devices out without the server administrator.

#### State and rollback

Household sign-in is stored in state schema 10. `householdLogins` holds, by household ID: `required`, the password hash with its parameters, `passwordChangedAt`, the household's sign-in generation (`epoch`), recently signed-out known devices (`knownDevices`: secret hashes and until when), and the device sessions. Each session has its secret's SHA-256, its carrier, label, address, times, and its tokens: SHA-256 hash, profile, DeviceId, time and sealed copy. `householdLoginRevocations` holds the queue of tokens still to be revoked at Jellyfin, each with its sealed copy and, when it could not be sent so far, why (`failed`). No password, secret or token is in either in the clear. A state file that has them before schema 10, or has any of them invalid, stops JellyPass at startup and is left unchanged. Invalid means: an unknown field; a switch on without a password; scrypt parameters out of range or past the memory or work bound; a malformed hash, ID, address, time or sealed copy; more than 50 sessions in a household or 16 tokens in a session; a device secret or token owned twice (in two sessions or two households), a token both recorded and queued, or one queued twice; or times out of order (last use before creation, an expiry more than 400 days after creation, a token minted before its session).

The upgrade from schema 9 writes the earlier file as `<state-file>.v9.bak` (from schema 8 or 7, `.v8.bak` or `.v7.bak`, as each upgrade has; if one already exists with other content, a timestamped `<state-file>.v9.<time>.<id>.bak` is written and its path logged), in the same way as the v9 migration below. Every household starts with household sign-in off. 4.10.0 and older refuse a schema 10 file without changing it.

**To roll back:**

1. Turn household sign-in off for every household that has it on. That queues every token it recorded for revocation at Jellyfin.
2. Wait until nothing is pending: the admin site shows each household's pending revocations, and `GET /v1/household-login` must answer `"revocations": {"pending": 0, "failed": 0}`. Entries marked "could not revoke at Jellyfin" need the token key (or must be signed out at Jellyfin another way and then cleared, see "The token key").
3. Stop JellyPass and restore the backup that upgrade wrote: the latest `.v9.bak` (or `.v8.bak`/`.v7.bak` if you upgraded from that schema, or the timestamped file the upgrade logged). Changes made since the upgrade are lost.

The older version has no household sign-in at all: **it reopens every household address without a household password**, as before this change. Tokens household sign-in issued and did not revoke stay valid at Jellyfin. The key file is not read by older versions; keep it if you may upgrade again with a state file that has sealed tokens.

### No scripts added on the way

A household hostname is often reached through a CDN. Every HTML page JellyPass serves or relays on it (the household app, Jellyfin web's page with or without the TV add-on, and any other HTML from Jellyfin) carries `Cache-Control: no-transform`, added to Jellyfin's or JellyPass's own directives, so a CDN that honours it (Cloudflare Web Analytics' automatic setup is one) adds no script to it. JellyPass compresses those pages itself (br or gzip, as the client accepts, unless Jellyfin already encoded them), because such a CDN no longer does; every other answer is left to the CDN. See "CDNs and HTML pages" in [the server reference](server-reference.md#cdns-and-html-pages).

## Boundary model

An access group currently serves both purposes:

- it grants its Jellyfin users access to private media records;
- when the household gateway is configured, the addresses mapped to its ID (and its legacy derived one) show its members as that address's visible profiles.

Current persisted shape:

```json
{
  "id": "household-a",
  "name": "Household A",
  "userIds": ["jellyfin-user-id"],
  "createdAt": "2026-08-31T00:00:00.000Z",
  "updatedAt": "2026-09-01T00:00:00.000Z"
}
```

Its addresses are persisted separately, in the state file's `householdAddresses` map keyed by group ID, and removed with the group; the legacy derived address is not persisted. So is its household sign-in (`householdLogins`, schema 10), removed with the group as well. Should an identity provider be added later, its secrets do not belong in the state JSON file; they must be resolved from secret-backed configuration.

## Delivery sequence

1. Review, test, and commit the deployed source so GitHub becomes the source of truth again.
2. Add a non-secret deployment runbook for the reverse proxy's per-household hosts, preserved `Host` header, TLS, and JellyPass household environment settings.
3. Add an external smoke test for the existing origin: expected household membership, Quick Connect disabled, login controls hidden, media byte ranges, and WebSocket upgrade behavior.
4. Household sign-in (done, off by default): a household password unlocks a device; device sessions with recorded, revocable tokens. See [Household sign-in](#household-sign-in).
5. Managed profile passwords, so Jellyfin's own address no longer accepts blank ones.
6. Pairing codes for TVs and the phone app, using the cookieless carrier, and gateway Quick Connect for third-party apps.
7. Passkeys, then optional OIDC, PINs and household managers.

The household-level model replaces the earlier plan of per-person identity-provider accounts mapped to Jellyfin users. The maintained Community SSO plugin supports non-web clients through Quick Connect, which conflicts with the requirement to disable Quick Connect globally. JellyPass therefore provides its own device handoff: the cookieless device secret now, and pairing codes next.

## Acceptance criteria for the repeatable address milestone

- Two configured household addresses return disjoint public-user lists from the same Jellyfin server.
- Unknown hosts never reveal users.
- A user belonging to multiple households appears only on those households' addresses.
- Duplicate normalized addresses are rejected at configuration time.
- Host matching is case-insensitive, treats `:443` and `:80` as no port, matches any other port exactly, and rejects malformed authorities.
- Filtering failures fail closed rather than returning the unfiltered upstream response.
- Authenticated media requests, byte ranges, and WebSocket upgrades survive the proxy, unchanged but for the WebSocket messages and extensions described above.
- Logs and metrics identify households by stable ID and do not expose usernames, tokens, passwords, or identity claims.

## Relevant upstream behavior

- Jellyfin supplies its login picker from unauthenticated `GET /Users/Public`.
- Jellyfin Web renders Manual Login and Forgot Password independently of whether public users exist; Quick Connect visibility comes from `GET /QuickConnect/Enabled`.
- Jellyfin exposes the global `QuickConnectAvailable` server setting. A fresh Jellyfin 10.11 or 12 has it on.
- Jellyfin 10.11 routes `/emby/...` and `/mediabrowser/...` (in any case, percent-encoded or not) as the same path without that prefix. It percent-decodes every segment but keeps `%2F` inside its segment, resolves `.` and `..` segments (encoded or not), matches route literals case-insensitively in ASCII only, accepts one trailing slash but not repeated ones, and still routes `POST /Users/{id}/Authenticate?pw=`.
- Jellyfin 12 routes paths as 10.11 does, except that it no longer routes the `/emby` and `/mediabrowser` prefixes (they answer 404). The household host still reads a path without them, so it refuses or narrows what a prefixed path names on both. Jellyfin 12 also reads a token only from `Authorization: MediaBrowser Token="..."` and the `ApiKey` query parameter (in any case), no longer from `X-Emby-Token`, `X-Emby-Authorization`, `X-MediaBrowser-Token`, an `Emby` scheme or `api_key`. The household host still checks every one of those, so a credential only 10.11 reads is checked as well. To check a client's token it relays that client's own credentials to `GET /Users/Me` exactly as given, legacy forms included, and never rewrites them into `Authorization` (that would turn back on the legacy authorization Jellyfin 12 disabled). So on Jellyfin 12 a client that gives its token only in a legacy form gets the household host's fixed `401 {"error":"unauthorized"}`, as Jellyfin itself would refuse it, and on 10.11 it works as before. JellyPass's own calls (its API key) use only `Authorization: MediaBrowser ...`.
- Jellyfin 12.4 adds one route to 10.11's API, `GET /Items/{itemId}/Collections` (item-scoped, with a `userId` query parameter). The household host checks both, as it does under every `/Items/{itemId}` route. It no longer lists the HLS routes (`/Videos/{itemId}/master.m3u8` and the rest) in its OpenAPI document but still serves them; the household host checks them as before. Jellyfin 12 refuses another user's playlist by `GET /Playlists/{id}/Items?userId=` itself (403), which 10.11 lists. The household host refuses it on both.
- Presentation changes in Jellyfin Web do not disable the corresponding server authentication endpoints.

Upstream references:

- [Jellyfin user controller](https://github.com/jellyfin/jellyfin/blob/master/Jellyfin.Api/Controllers/UserController.cs)
- [Jellyfin server configuration](https://github.com/jellyfin/jellyfin/blob/master/MediaBrowser.Model/Configuration/ServerConfiguration.cs)
- [Jellyfin Web login controller](https://github.com/jellyfin/jellyfin-web/blob/master/src/apps/legacy/controllers/session/login/index.js)
- [Community SSO for Jellyfin](https://github.com/Flowfin/jellyfin-plugin-sso)

Household hosts are for non-admin members. Manage Jellyfin through its own separate administrator address. Elevated and startup APIs are refused, so the Jellyfin dashboard will not work on household hosts.

## Admin deployment self-check

Sign in to `/admin/` and select **Run self-check**. `POST /v1/self-check` uses the same administrator authentication and same-origin cookie/CSRF checks as other admin actions; bearer `ADMIN_TOKEN` callers may also use it. Runs are globally limited to once a minute (429 with Retry-After), probes time out after four seconds and response bodies are capped at 64 KiB. Redirects are never followed. Results contain plain explanations, not upstream response bodies, credentials or probe URLs.

Configure `JELLYFIN_PUBLIC_URLS` with comma-separated public Jellyfin origins (including an upstream base path if configured), and `SEERR_PUBLIC_URL` with Seerr's public URL. Public probes send no Jellyfin/Seerr keys, browser cookies or member tokens. The self-request uses each household's configured/generated HTTPS origin, a short-lived random challenge, and requires Host preservation, syntactically valid X-Forwarded-For, matching X-Forwarded-Proto and a TCP peer in TRUSTED_PROXIES. It does not prove the proxy strips forged headers on every external path.

The six results cover direct-origin bypass, Jellyfin's real Quick Connect setting, proxy headers, direct Seerr reachability, Jellyfin version-gate support, and TMDB key validity. A reachable direct Jellyfin origin fails; a reachable public Seerr URL warns because Seerr must be admin-only. An unsuccessful inside probe is inconclusive, not proof of outside isolation. Test from a member network too, including LAN IPs, alternate names, split DNS and firewall rules. TMDB's credential is sent only to `api.themoviedb.org`. The direct-origin and Seerr checks have no pass result, because a probe from inside cannot prove what members can reach. So `origin` warns at best, and `seerr` always warns: with no public Seerr URL, with a URL that does not respond, and with a URL that responds, including with a redirect. Other missing configuration and inconclusive probes also produce warnings.

## Household app and TV switches

On the private admin listener (default port 8788), open Groups and use each household's **Mobile app access** and
**TV add-on injection** switches. New households have app access on and TV injection off. These are independent;
the TV row uses the app API, so keep app access on for a working TV row. Global `HOUSEHOLD_APP_ENABLED` and
`TV_ADDON_ENABLED` still gate those services. Turning TV injection off restores the ordinary Jellyfin page.
Turning app access off refuses authenticated household members' API requests with HTTP 403 and the fixed body
`{"error":"app_access_disabled"}`; other households are unaffected. Invalid tokens and non-members still get 401.
This does not disable ordinary Jellyfin playback or revoke an in-flight request.

Admin automation can `PUT /v1/groups/{id}/features` with one or both boolean fields `appEnabled` and `tvAddonEnabled` (send only the changed flag).
`GET /v1/groups` includes both fields, and `tvAddonLockedBy: ["TV_ADDON_HOUSEHOLDS"]` while that variable decides TV access (a change to `tvAddonEnabled` is then refused with `409` and `code: tv_addon_environment`). These routes require admin authentication on the admin listener;
household hosts refuse them. Membership edits preserve both switches.

State schema v9 stores the switches. On upgrade from v8 or v7, app access starts on and TV injection is seeded from
`TV_ADDON_HOUSEHOLDS` if present (`*` or comma-separated household IDs), otherwise off.
While that deprecated variable stays set (with `TV_ADDON_ENABLED=true`) it keeps its 4.0.0 meaning: it is read at
every start, `*` covers households created later, a list edit applies at the next restart, and it wins over the TV
switches, which follow it (stored, so nothing changes when it goes) and are shown locked, the way an environment
setting wins over the setup wizard. Remove it and restart to manage TV access with the switches. A set variable
produces one warning per process. Back up state before upgrading; older builds cannot read schema v9.

Before its first v9 save, migration writes and fsyncs a private temporary copy, then publishes it atomically as
`<state-file>.v8.bak` (or `.v7.bak`) without replacing an existing file. An identical backup is reused. If an existing
backup is partial or has different content (for example after running 4.0.0 again following a rollback), migration
creates a new `<state-file>.v8.<UTC timestamp YYYYMMDDTHHMMSSZ>.<unique ID>.bak` (or `.v7.…`) and logs its full path. A backup failure
stops migration before v9 is saved. To roll back to 4.0.0, stop JellyPass and restore the **latest backup for the
upgrade being rolled back** (the logged timestamped file, if created) to the state path. Earlier backups may be stale;
changes made after the selected backup are not included. `*` no longer covers households created later: new households default TV off.
