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

The recovered integration suite confirms that password authentication is still deliberately proxied through the household origin. The controls are hidden, but the corresponding API endpoints are not blocked. Household SSO is not implemented yet. [Household sign-in](#household-sign-in) can be turned on per household: one household password unlocks a browser, and members then choose their profile. It is off by default.

## Goal

Give every household its own JellyPass address, mapped to it in the admin API. The hostname can be any name the administrator controls, for example:

```text
https://media.example.com        → household-a
https://films.example.net:8443   → household-b
```

Jellyfin clients use the household address as their server address. JellyPass uses that address to present only the household's users instead of the server-wide public-user list. The final sign-in experience is passwordless and uses an identity provider assigned to that household.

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

### Household SSO

- Each household can be assigned an OIDC provider configuration or an isolated tenant/connection within a shared provider.
- Starting sign-in from a household hostname always selects that household's provider; users cannot choose another household in the browser.
- The callback is bound to the initiating household with signed, expiring state and an exact redirect URI allowlist.
- An identity is mapped to an explicitly allowed Jellyfin user. Matching only on an unverified display name or email is not sufficient.
- First-login user creation, if enabled later, is allowlisted per household, idempotent, and auditable. It never creates an administrator.
- Jellyfin accounts managed through SSO have unusable random local passwords and no user-facing reset path.
- Removing a user from a household revokes new household sign-ins. Session/token revocation policy will be specified before automatic provisioning ships.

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

Its addresses are persisted separately, in the state file's `householdAddresses` map keyed by group ID, and removed with the group; the legacy derived address is not persisted. A future household-to-identity-provider mapping may reference the group ID, but identity-provider secrets do not belong in the state JSON file; they must be resolved from secret-backed configuration.

## Delivery sequence

1. Review, test, and commit the deployed source so GitHub becomes the source of truth again.
2. Add a non-secret deployment runbook for the reverse proxy's per-household hosts, preserved `Host` header, TLS, and JellyPass household environment settings.
3. Add an external smoke test for the existing origin: expected household membership, Quick Connect disabled, login controls hidden, media byte ranges, and WebSocket upgrade behavior.
4. Define the native-client SSO handoff and the separate administrator recovery origin.
5. Add household-bound OIDC and explicit identity-to-Jellyfin-user mappings.
6. Only when SSO works for the supported clients, reject password-login and password-recovery routes on household origins and rotate managed accounts to unusable random local passwords.
7. Add optional controlled identity provisioning and session/token revocation.

The SSO step needs an explicit native-client design. The maintained Community SSO plugin supports non-web clients through Quick Connect, which conflicts with the requirement to disable Quick Connect globally. JellyPass must therefore provide and test its own client handoff, adopt a different supported mechanism, or formally limit the first passwordless release to compatible clients.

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

## Household sign-in

Household sign-in is off for every household, and an upgrade leaves it off. While it is off, the
household keeps signing in as before, on the same apps and TVs. A few request-handling changes in 4.11.0 apply to every
household address, on or off; see "Changed" in the [4.11.0 notes](../CHANGELOG.md#4110---2026-12-27).

Turned on, the household has one password. A browser that enters it on one of the household's addresses is signed in
to the household (a *device session*), and its members then choose their profile as before: one tap for a profile
without a password, the profile's own password otherwise. Signing out of a profile returns to the picker. Signing the
device out of the household is a separate action on the sign-in page, `/jellypass/household/`, which Jellyfin web's
login screen and the household app link to.

### Turning it on

In the admin site, open **Groups**, then **Household sign-in…** on the household. The dialog fills in a new five-word
passphrase (any 12 to 256 characters also work). Save it, give it to the household, then turn on **Require household
sign-in** and confirm.

Turning it on signs out every device of the household. The phone app signs in to it from the version that adds the
household password step, 1.7.0 (see the app's changelog, `mobile/CHANGELOG.md`). The Samsung TV app
[pairs with a code](#pairing-a-tv) shown on the TV, once its loader is from this release; this is not yet proven on a
real TV. Earlier app versions, LG TVs and third-party apps cannot sign in to that household yet. While it is on, any
later change of the household's members, its addresses or its password signs out all its devices.

The admin API is on the admin listener:

| Method and path | What it does |
| --- | --- |
| `GET /v1/groups/{id}/household-login` | `{required, passwordSet, passwordChangedAt, devices[]}` (never a password, hash or secret) |
| `PUT /v1/groups/{id}/household-login` | `{"required": true}` or `false`; turning it on needs a password; either way signs every device out |
| `PUT /v1/groups/{id}/household-login/password` | `{"password": "…"}`, 12 to 256 characters after NFC normalisation; signs every device out |
| `DELETE /v1/groups/{id}/household-login/password` | Clears the password; refused (`409`) while the switch is on |
| `DELETE /v1/groups/{id}/household-login/devices` | Signs every device out |
| `DELETE /v1/groups/{id}/household-login/devices/{deviceId}` | Signs one device out |

`GET /v1/groups` adds `householdLogin: {required, passwordSet, devices}` to each household while the household listener
is on. A change whose state file write fails is still in effect (the devices are signed out and their connections
closed); it answers `503` with `code: "not_saved"`, and JellyPass keeps retrying the write.

### On the household's address

A device unlocks with `POST /jellypass/household/v1/unlock` `{"password": "…"}` from the address's own page, and gets a
host-only, `Secure`, `HttpOnly` cookie, `__Host-jellypass_device`. A device without cookies can unlock with
`POST /jellypass/household/v1/devices` `{"password": "…", "label": "…"}`: its device secret comes back once (`201`) and
goes in the `X-JellyPass-Device` header from then on. A device secret never goes in a URL: a request or WebSocket
upgrade whose target holds something shaped like one (`jpd_` and 43 URL-safe base64 characters), as sent or
percent-decoded up to three times (a malformed escape elsewhere in it hides nothing), is refused (`400`) before anything
else, on every household. A secret encoded four or more times over is not found; neither Jellyfin nor a browser decodes
a target more than twice, and a secret in a URL never unlocks anything (only the cookie and the header do), so this check
only keeps secrets out of logs. A TV pairing handle (`jpp_` and 43 such characters) is refused in a URL the same way
(see [Pairing a TV](#pairing-a-tv)). `GET /jellypass/household/v1/status` says `{required, available, unlocked, device}`
(and `pairing` where TV pairing is available), and
`POST /jellypass/household/v1/sign-out` signs the device out and clears its cookie (from the address's own pages when it
carries the cookie). Every answer here is `no-store`, and neither the cookie nor the header is relayed to Jellyfin.

An unlock is decided against the household as it was when its request arrived, before its body was read: if the
password changed, the household's access ended or the device's own session (which it replaces) was signed out
meanwhile, it unlocks nothing (`401` for a password that does not match the one it began under, otherwise `409`). The
cookie or device secret is handed out only once the new session is saved, and all of that is checked again as it is.

On a household that requires it:

- A Jellyfin token works only if it was issued through this household's address to a signed-in device, and the device
  session is still live. It then works on its own (players and casting devices that are handed it).
- A request carries at most one token, read once and strictly: what the check reads is what Jellyfin is asked about and
  what is relayed, on requests and WebSockets alike (one value per header, a repeated token parameter sent once). Every
  place Jellyfin 10.11 or 12 reads one is accepted: `Token` in `Authorization` or `X-Emby-Authorization` (`MediaBrowser`
  or `Emby`), `Bearer`, `X-Emby-Token`, `X-MediaBrowser-Token`, and `api_key`, `ApiKey` or `access_token` in the query
  (media URLs). Identical copies are fine: the same token in several of them, a header repeated on identical lines, a
  token parameter repeated with the same value (in any case or encoding). Refused (`401`): one of those headers on lines
  that differ, another scheme, a `Bearer` that is not one token, unbalanced quotes, a field given twice, a lower-case
  `token` field, a token header holding more than a token, a `%` not followed by two hex digits in a token parameter,
  two different tokens, and two different device secrets (token parameters with different values are refused before
  that, as on main). Other query parameters are not looked at. jellyfin-web 12's `Token="null"` counts as no token.
  Copies are compared as sent, not as Jellyfin would read them, so two forms that carry one token are refused too: a
  whole query sent as one encoded key that holds the token parameter more than once, and an `Authorization` (or
  `X-Emby-Authorization`) header repeated on lines whose other fields (`Client`, `Device`, `Version`) differ.
- A profile sign-in needs a live device session. A sign-in that carries the device cookie must come from the address's
  own pages, whatever else it carries. The profile must still be a member, and on a device bound to Kids mode one of
  its kids profiles, as the token is recorded and again as it is handed out; otherwise the token is signed out. On a
  bound device that takes Jellyfin's administrators as they were last looked up, within 10 seconds (looked up again
  first if older); if Jellyfin cannot list them, the bound device admits no one, as when the sign-in begins.
- Signing a device or profile out stops new actions at once: from then on its household app requests are refused,
  their connections close, and no answer still being read reaches it. Hide, unhide, "Get this" and cancel are each
  accepted at one point, checked with nothing awaited between the check and the acceptance (and before the "Get this"
  limits count it); one not yet accepted when the device or profile is signed out changes nothing. A request or
  cancellation already accepted still finishes, exactly as it would without household sign-in: its Seerr request or
  delete is made, a join is applied to every item, and its records are written, whoever signs out meanwhile. A read
  still under way for a signed-out device may finish at Jellyfin, but its answer is not delivered. A device's sign-out
  leaves its tokens valid at Jellyfin, so a read shared with another device of the same profile (the library read is
  shared by profile) still answers that device. A profile's own sign-out revokes its token at Jellyfin, so such a shared
  read still using that token can fail once for the profile's other devices (`502`, not kept; the next try works), as
  on main. On a household with the switch off, turning the switch on does the same. Should a client or proxy pipeline
  requests of two devices on one HTTP/1.1 connection, an ended answer queued behind another is never delivered, but the
  connection closes only once the earlier answer has finished.
- Without a token, only this public allowlist is relayed: `GET` or `HEAD` of `/`, Jellyfin web's files under `/web/`,
  `/System/Info/Public`, `/Branding/Css`, `/Branding/Configuration` (with a link to the sign-in page), item images, the
  household app's files, the TV add-on's files where it is on, and the sign-in page. Quick Connect and password recovery
  keep their fixed refusals. A device session adds the profile list, profile pictures and profile sign-in. Without
  one, `/Users/Public` lists no one, and a browser asking for `/web/` is sent to the sign-in page. Every other request gets `401` with
  `{"error":"household_sign_in_required"}`.
- The profile list carries `X-JellyPass-Household-Sign-In: required`. The household app then checks the device's
  status, without holding up the profile list, and shows the household sign-in when the device is not signed in.

### When access ends

Ending access means deleting records. Each change below deletes the household's device sessions and recorded tokens
in the same step. Their connections (idle WebSockets and running streams included) close at once, before the state
file is written:

- a member added or removed, by any route: editing the group, forgetting a person, creating an account into it;
- an address or alias added, changed or removed;
- the password set, changed or cleared;
- the switch turned on or off;
- **Sign out every device**;
- the household deleted.

Renaming the household, reordering its members or spelling an address another way ends nothing. A device signs out
only itself (or one device in the admin site), and a profile's sign-out ends that profile's token before it is
relayed; if that cannot be saved, the token is still refused and signed out at Jellyfin, and the answer is `503` with
`code: "not_saved"`. A device session ends 90 days after its last use, and 400 days after it was created in any case. Expired
sessions end within a minute, and their connections close too. A household keeps at most 50 device sessions (the
least recently used ends first), and a device at most 16 profile tokens. Last use is saved at most hourly.

An unlock or profile sign-in in progress when its household's access ends is refused. A profile sign-in that is refused
after Jellyfin issued its token signs that token out at Jellyfin once, unless a record of that token (one still being
saved included) is kept for a device of any household, or a logout of it is under way already. While a token's logout
is under way (that one, or a profile's own sign-out, from the moment its record ends until Jellyfin answered, and for
at most 15 seconds, as Jellyfin may keep a relayed answer open; the 15 seconds start as the record ends, so a slow save
or request body uses some of them), no sign-in records that token, and one refused for
that is not signed out a second time. A logout that took longer than 15 seconds here may still reach Jellyfin later, and should the logout under way fail, the token a refused sign-in was
handed stays valid at Jellyfin's own address (it works on no household address, where it is not recorded).

What an unlock or sign-in replaces ends when it is recorded, before it is saved or handed out: the device's own session
an unlock replaces, the least recently used session beyond 50, and a device's oldest profile token beyond 16. So one
that fails after that (its write fails, or its recheck below does) leaves that device, or that profile, signed out too.

A new session or token is written marked as not yet decided, and is not usable while marked. Once that write has
succeeded, everything it was decided against (the password, the household's generation, the device session, the token
the sign-in came with, the profile's scope, the request still being open) is checked again, synchronously, as the answer
that hands it out is written: if all still holds, its mark is removed and the answer sent, and it is saved again without
the mark just after; otherwise it is deleted (as an ending) and the answer is the usual refusal (`409` for an unlock, a
signed-out token and `401` for a sign-in, or a closed connection when the ending covered the request's own). A file
holding a mark is loaded without that record, so a restart never brings back one that was not handed out. One handed
out is saved like an ending: if that save fails it is retried (after a second, backing off to a minute) until it
succeeds, with no other request needed, and an orderly stop writes it once more before exiting. Only a crash, or a
disk that fails until the process exits, before that save drops it: that device unlocks, or the profile signs in,
again.

At startup, JellyPass compares each household's members, the addresses that reach it (the address map and the
`HOUSEHOLD_DOMAIN` rule) and the Jellyfin it relays to with what its device sessions were made under. Where any of them
changed while it was stopped, or the household listener is off, it ends that household's sessions. The household then
answers `503` until that is saved. Sessions that expired while it was stopped end too, whatever else changed. A failed
write, including one that cannot create the state file's directory, is retried.

### Limits

Unlocks are limited to 10 attempts per 5 minutes per client network (an IPv4 address or an IPv6 /56, after the
`TRUSTED_PROXIES` handling of every other limit), and one attempt at a time per network. JellyPass checks two household
passwords at once, one per household. Up to 16 more unlocks wait, 8 per household, oldest first, for up to 5 seconds.
After that the answer is `503` with `Retry-After`. Changes to the password in the admin site do not wait in that queue.

Known limits of this step:

- A token can keep working at Jellyfin's own address until Jellyfin ends it, including tokens issued before the switch
  was turned on. That address still accepts blank passwords until managed passwords ship.
- A household with the switch off follows the earlier rules, including for a token signed out of another household.
  Turning the switch off returns its address to those rules too.
- Endings apply in the running process before they are saved. If JellyPass stops before a write completes, even an
  ordinary one, the last saved state can come back, sessions ended after it included. Power-loss durability is not
  guaranteed.
- Heavy distributed demand can make new unlocks get `503` retry answers. Signed-in devices do not use that queue.
- Text an administrator puts in Jellyfin's branding (the login disclaimer) is shown to everyone, signed in or not.
- Any member, address, password or switch change makes every device of that household enter the password again.

### Pairing a TV

A TV cannot easily type the household password, so a household that requires household sign-in can pair a TV with a
short code instead. The Samsung TV app shows the code (see
[Pairing on the Samsung app](tv-addon.md#pairing-on-the-samsung-app)); pairing was shown to start on a real 2020 set,
and the rest is tested in a headless browser only. LG TVs cannot pair: their add-on runs in Jellyfin web on the household's own
address, which has no place to show a code before sign-in, so the screen is never drawn there. This section describes
the server side.

Pairing exists only while the household requires household sign-in and its **TV add-on injection** switch is on (with
`TV_ADDON_ENABLED`), and only on the household's HTTPS addresses. Anywhere else its routes answer `404` and the status
has no `pairing` field, exactly as before. The one change on every household is that a URL holding a pairing handle is
refused, like one holding a device secret.

How it goes:

1. The TV asks for a code: `POST /jellypass/household/v1/pairings` with `{}`. The answer (`201`) is
   `{pairing, code, address, expiresIn: 600, interval: 5}`. `code` is eight letters, shown `XXXX-XXXX`, from
   `BCDFGHJKLMNPQRSTVWXZ` (no vowels, no digits). `address` is the exact address the TV used. `pairing` is the TV's own
   handle (`jpp_` and 43 characters): it goes only in request bodies, and the TV never shows it.
2. Someone in the household opens `<address>/jellypass/household/pair` on a phone or computer, or scans the QR code
   on the TV, which holds that link with the code. A link may carry the code
   after `#`, as in `/jellypass/household/pair#BCDF-GHJK`; that part of a link is never sent to the server. A browser
   that is not signed in to the household enters the household password on that page first, and the code stays on the
   page. The page shows the code and which TV asked (its label and when), and pairs only when **Approve this TV** is
   pressed, also when the code came from a link. It says: approve only a code you can see on your own TV right now.
   The code field is one text field that shows `XXXX-XXXX` while empty, turns letters into capitals, adds the hyphen as
   the fourth letter is typed, ignores typed hyphens and spaces and anything past eight letters, deletes the letter
   beside the hyphen with it, and keeps the caret where it was. It turns off autocorrect and spellcheck, asks for
   capitals and a text keyboard, and waits while a keyboard composes. Without its script the form still sends what was
   typed, which the server reads in any case, with or without the hyphen.
4. After **Approve this TV** the page says "Waiting for your TV…", not that it worked, and asks what came of that code
   every 3 seconds, one request at a time (at once when the phone wakes, and never once the page is closed):
   - "Your TV is paired. Choose your profile on the TV." once the TV holds its session;
   - "Your TV didn't connect, so it isn't paired. Show a new code on the TV and enter it here." when it didn't, with
     the code field ready at once (no household password again);
   - "This couldn't be confirmed. Look at the TV…" when the server has no answer for it (a restart, or a browser no
     longer signed in), never paired or failed. So does a wait that doesn't end: each request is given up after 10
     seconds (the next follows 3 seconds later), five lost or given up in a row end it, and two minutes after Approve
     it ends by its own timer, even with a request still out. A phone that slept past those two minutes shows it as
     soon as the page is shown again.
3. The TV asks again every 5 seconds: `POST /jellypass/household/v1/pairings/claim` with `{"pairing": "jpp_…"}`.
   Before approval the answer is `{"status": "waiting"}`. After it, once, the answer is
   `{"status": "paired", "deviceSecret": "jpd_…", "device": {label, createdAt, carrier}}`. From then on the TV sends the
   device secret in `X-JellyPass-Device`, like any device without cookies.

What the TV gets is an ordinary device session, labelled "Samsung TV" or "LG TV" when the server recognises the TV from
its User-Agent, and "TV" otherwise. Its members choose a profile as on any signed-in device, with the same membership
and Kids mode checks. It is listed in the admin site's **Household sign-in…** dialog, where it can be signed out.

The rules:

- The page's own calls are `POST /jellypass/household/v1/pairings/look` and `…/pairings/approve`, each with
  `{"code": "…"}` (upper or lower case, with or without the hyphen). They must come from the household's own page (same
  origin), from a browser signed in to the household on that address. Looking a code up decides nothing. Approving is
  the decision, made with nothing awaited between reading the request and approving: the browser's device session must
  be live, and the code still waiting on this address. The first approval wins. It stays approved if the approving
  browser signs out afterwards; only the end of the household's access undoes it.
- An approved code must be claimed within **30 seconds of its approval** (never past its own 10 minutes). After that it
  is ended as an expired one: the TV's next claim gets `410`, and nothing is paired. So a code approved after Back was
  pressed on the TV, or with the TV off, ends quickly and the page says so. The margin is narrow: the TV
  claims every 5 seconds and gives a request up after 15, so it claims in time unless two claims in a row are lost (see
  [Pairing on the Samsung app](tv-addon.md#pairing-on-the-samsung-app)).
- `POST /jellypass/household/v1/pairings/outcome` with `{"code": "…"}` is how the page learns what came of the code it
  approved: `200 {"outcome": "waiting" | "paired" | "failed"}`. It answers only the household's own page (same origin,
  else `403`), and only the one device session that approved that code, on that address; anyone and anything else
  (another browser of the household, another household, another address, no cookie, an unknown or unapproved code, a
  restart) gets the same `404` (`pairing_not_found`) as look and approve. `paired` is set in the same step as the
  claim's session is published, never before; a failed save, the TV leaving before publish, an ending of the
  household's access, the TV switch turned off, or the 30 seconds passing is `failed`. Once the TV switch is off,
  pairing is gone from the address, but the approving browser is still signed in (the switch ends no session), so it
  is still told its outcome: `failed`, or `paired` if the TV paired before. Everyone else then gets that address's
  ordinary answer for an unknown route (`404`, `not_found`), as on a household without pairing, which is what every
  household without a kept outcome answers too. Anything that ends household access (turning household sign-in off
  included) ends the approving browser's session, so it gets that `404` as well and the page says it couldn't confirm.
  It decides and changes nothing,
  and holds no secret. Outcomes are kept in memory only, for 15 minutes after approval, at most 1000 (the oldest
  forgotten first); a code is not given out again while its outcome is kept.
- Every code that cannot be approved gets the same `404` (`pairing_not_found`): unknown, expired, already used, another
  household's, or made on another address of this household. The page then tells the person which address it is on, so
  someone on the wrong address knows to open the address the TV shows.
- A claim less than 4 seconds after the TV's last one (or after the code was made) gets `429`, with `Retry-After` and
  `retryAfterSeconds` in the JSON; the code stays valid. Anything that cannot be claimed (an unknown, expired, already
  claimed or ended code, or another address's) gets `410` (`pairing_ended`), so a second claim after `paired` gets it
  too. A claim whose state file write fails gets `503` (`not_saved`) and also ends the code. Nothing is replayed: the
  TV asks for a new code.
- A claim records the session as an unlock does. The approved code leaves memory first, so it is claimed once whatever
  follows. The session is written marked as not yet decided, and everything is checked again as the answer is written:
  both switches, the household's access, the code's 10 minutes, the TV still connected. Only then is it handed out (see
  [When access ends](#when-access-ends)).
- Codes are kept in memory only, never in the state file, and last 10 minutes. A restart drops them. Anything that ends
  the household's access (see [When access ends](#when-access-ends)) drops them in the same step, and so does turning
  its TV switch off; turning it on again brings none back. A claim being saved at that moment is ended too. Until a
  household's startup write is saved, these routes answer `503` like the rest of the household.
- Creating a code, claiming it, and `GET /jellypass/household/v1/status` answer the Samsung app's origins (`file://`
  and `null`), for their own method only, error answers included. So do the preflights of Jellyfin's
  `GET /Users/Public` and `POST /Users/AuthenticateByName`, with `X-JellyPass-Device` allowed, so the paired app can
  list the household's profiles and sign one in: JellyPass answers those two preflights itself, only where pairing is
  available, and every other request and household is answered as before. The answers themselves are readable from the
  app (Jellyfin's own CORS headers, or JellyPass's on a refusal). They carry `Vary: Origin` and `no-store`, and never
  allow credentials. A request from another origin is answered on its `X-JellyPass-Device` header
  alone, never on a cookie. Looking a code up and approving it answer the household's own page only. Where pairing is
  available the status also says `pairing: true`, or `pairing: false` while the household waits for its startup write.
- A pairing handle never goes in a URL: a request or WebSocket upgrade whose target holds one is refused (`400`), as
  for a device secret, on every household address whatever its switches.
- Neither handles nor codes are logged, the outcome route included. A handle is kept only as a SHA-256 hash.

Limits, separate from the unlock limits and with the same client network (an IPv4 address or an IPv6 /56, after the
`TRUSTED_PROXIES` handling): a network makes at most 10 codes in 5 minutes and holds at most 5 live ones. A household
holds at most 20, and the server 200. Expired codes are dropped first, and a live one is never pushed out for a new one:
the answer is `429` with `Retry-After`. Looking codes up and approving them share one count per signed-in browser:
10 codes that did not work in 5 minutes, then `429` with `Retry-After`.

Known limits of TV pairing:

- The server cannot know the TV received its device secret. If the answer is lost on the way, the session stays,
  unused, until it expires or is signed out in the admin site, and the TV needs a new code.
- If JellyPass crashes just after a claim, before the write that removes the session's "not yet decided" mark, the
  session is gone after the restart and the TV needs a new code.
- A TV signed out in the admin site while its app is open notices within about a minute: while signed in, the
  Samsung app reads the status once a minute with its secret, and on `unlocked: false` deletes it and starts again at
  the login page, where it offers a new code (see
  [Pairing on the Samsung app](tv-addon.md#pairing-on-the-samsung-app)). Those status reads do not count as use: they
  do not renew the device session's 90 days.
- A household keeps at most 50 device sessions. Pairing a 51st device ends the least recently used one as the claim is
  recorded, even if the claim then fails.

### Rollback

The upgrade saves state schema 10. Before its first save it keeps the schema 9 file as `<state-file>.v9.bak`, as
earlier upgrades did; every household starts with household sign-in off. Earlier releases refuse a schema 10 file
without changing it. To roll back:

1. At the reverse proxy, stop serving the addresses of every household that requires household sign-in (or point them
   at a maintenance page). The earlier release would serve them again without a household password.
2. Stop JellyPass and back up the current state file.
3. Restore `<state-file>.v9.bak` to the state path, and start the earlier release. If you upgraded, rolled back and
   upgraded again, use the newest backup instead (the timestamped path the upgrade logged). Changes JellyPass saved after
   the upgrade are not in that backup, but what it already wrote to Jellyfin stays: a title restricted since stays
   restricted there, though the earlier release does not list it, until you set its access again in the admin site.
4. Open the addresses again once you accept that they work without a household password.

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
