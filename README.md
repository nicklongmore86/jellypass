# JellyPass

[![CI](https://github.com/nicklongmore86/jellypass/actions/workflows/ci.yaml/badge.svg)](https://github.com/nicklongmore86/jellypass/actions/workflows/ci.yaml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Container](https://img.shields.io/badge/container-ghcr.io-2496ED?logo=docker&logoColor=white)](https://github.com/nicklongmore86/jellypass/pkgs/container/jellypass)

**Private households on one shared Jellyfin server.**

JellyPass runs next to [Jellyfin](https://jellyfin.org/) and
[Seerr](https://github.com/seerr-team/seerr). When a requested title becomes
available, it makes the title visible to the requester's household and blocks
it for every other non-administrator user, using Jellyfin's own tag-based
policies. Each household gets its own address with its own sign-in list, and
members can browse and ask for titles from phone, web and TV apps without any
other household learning what they asked for.

**Documentation: [jellypass.app/docs](https://jellypass.app/docs/)**

JellyPass is independent, community-maintained software. It is not affiliated
with or endorsed by Jellyfin, Seerr, or Jellyseerr.

> [!CAUTION]
> JellyPass changes Jellyfin item tags and complete user-policy documents. Test
> with non-critical users and media first, keep a backup of the state file, and
> retain a separate Jellyfin administrator recovery path.

## Features

- **Private requests.** Seerr's `MEDIA_AVAILABLE` webhook (or the optional
  request backfill) becomes a durable grant: the title is private to the
  requester and every household they belong to. Movies, complete series and
  their local trailers are covered; unrelated tags and blocked tags are kept.
- **Households.** Reusable groups of Jellyfin users. Each gets its own address,
  any HTTPS hostname such as `https://media.example.com`, whose sign-in list
  shows only its members, with one-tap sign-in for members without a password.
  One-tap sign-in uses an empty Jellyfin password: anyone who can reach that
  address can pick a visible passwordless member and act as them. Knowing or
  guessing a hidden member's name is enough to sign in as them the same way, so
  hiding a profile is no protection for a passwordless account. The mark only changes the profile picker: any member with no Jellyfin password can be signed in this way, marked or not, and only a Jellyfin password protects them. One-tap sign-in
  does not establish household membership through an identity provider. Media,
  byte ranges, HLS and WebSockets are proxied; Quick Connect and cross-user
  requests are refused.
- **Apps for members.** An app for iPhone, iPad and Android (invitation-only for
  now), an installable web app on every household address, and an optional TV add-on for Jellyfin web:
  browse, **Get this** (a Seerr request made as the member), **Get all missing
  seasons** of a series, a film's whole collection (one request per film), and
  **My requests**. See [Request](docs/household-hosts.md#get-this).
- **Administrator UI.** Signed in with a Jellyfin administrator account:
  households, grants, bulk access for existing titles (up to 500 at a time),
  request approval, and a searchable catalogue of your library.
- **Self-healing.** Tags and policies are reconciled after failures and when
  users change. Health and Prometheus metrics endpoints are included.

JellyPass does **not** replace Jellyfin authentication, acquire media, or
decide whether a Seerr request should be approved. Seerr remains the request
and acquisition authority; Jellyfin remains the playback authorization
authority. See [how access enforcement works](docs/server-reference.md#how-access-enforcement-works).

## Requirements

- Jellyfin **12.x or 10.11.x**, and a Jellyfin administrator API key. On any
  other version, household addresses answer `503` until an administrator
  confirms that exact version (3.x only warned)
  ([supported versions](docs/server-reference.md#supported-jellyfin-versions)).
- Seerr (or Jellyseerr) with users imported from or linked to Jellyfin.
- Docker with Docker Compose 2.24 or newer (images for `linux/amd64` and
  `linux/arm64`), or Node.js 22+ and pnpm.
- For household addresses: a domain, DNS and a TLS reverse proxy that passes the
  original `Host`. For the apps: a [TMDB](https://www.themoviedb.org/) API key.
- A persistent, private location for the state file, `grants.json`.

## Quick start

```sh
mkdir jellypass && cd jellypass
curl -LO https://raw.githubusercontent.com/nicklongmore86/jellypass/main/compose.yaml
mkdir -m 700 data
sudo chown 1000:1000 data   # the container runs as UID 1000
docker compose up -d
sudo cat data/admin-token   # the setup token
```

Open `http://127.0.0.1:8788/admin/`, enter the setup token, and follow the
[setup wizard](docs/server-reference.md#setup-wizard): it signs in to Jellyfin
once to create JellyPass's own API key, checks Seerr's key and points Seerr's
webhook at JellyPass with a token it generates, checks your TMDB key, and sets
the request backfill to the install date. Nothing to write by hand. Without
`ADMIN_TOKEN`, the setup token stays the admin token after setup: keep it
private (to rotate it, see [Setup wizard](docs/server-reference.md#setup-wizard)).

Then sign in to the admin site with a Jellyfin administrator account, run
**Sync library**,
[create households](https://jellypass.app/docs/households/), give each its
address (Groups → **Addresses**, for example `https://media.example.com`) and
[put household addresses behind your reverse proxy](https://jellypass.app/docs/reverse-proxy/).

Pin a release from the
[releases page](https://github.com/nicklongmore86/jellypass/releases) rather
than `latest`, which follows `main`, in a `.env` next to `compose.yaml`:

```dotenv
JELLYPASS_IMAGE=ghcr.io/nicklongmore86/jellypass:X.Y.Z
```

Prefer environment variables? Every setting can still be set in `.env`
(`curl -Lo .env https://raw.githubusercontent.com/nicklongmore86/jellypass/main/.env.example`):
set `JELLYFIN_URL`, `JELLYFIN_API_KEY`, `SEERR_URL`, `SEERR_API_KEY`, and two
different long random secrets for `WEBHOOK_TOKEN` and `ADMIN_TOKEN`
(`openssl rand -hex 32`). A variable set there always wins over the wizard,
which shows it as locked; with all the required ones set the wizard is never
shown.

JellyPass has two listeners (see
[Listeners](docs/server-reference.md#listeners)): the **admin listener** on
port `8788` (admin site and API, metrics, the Seerr webhook and health) and the
**member listener** on port `8787` (household addresses only; any other host
name gets a fixed `421`). The default Compose file publishes both only on
`127.0.0.1`. Route household names from the internet to `8787` only, and
publish the admin port only on a private address, never routing a public
hostname to it ([security](https://jellypass.app/docs/security/)).
Ready-made Caddy, Cloudflare Tunnel, Nginx Proxy Manager and Traefik setups are
in [docs/reverse-proxy.md](docs/reverse-proxy.md). Seerr's
webhook goes to the admin listener, for example
`http://jellypass:8788/webhooks/seerr`, with the
`Authorization: Bearer <WEBHOOK_TOKEN>` header (4.0 takes no `?token=`).

Upgrading to 4.0 from 3.9.x or later 3.x changes the admin port, the health
check, the Seerr webhook URL and the state file (schema 8, which 3.x cannot
read): follow the [4.0.0 upgrade steps](CHANGELOG.md#400---2026-10-31) before
pulling it. 4.1.0 migrates the state file to schema 9 for [household app and TV switches](docs/household-access.md#household-app-and-tv-switches)
(4.0.0 cannot read it): back up state first. `TV_ADDON_HOUSEHOLDS` keeps
working while set but is deprecated: remove it to manage TV access per
household in the admin site; see the [4.1.0 notes](CHANGELOG.md#410---2026-11-02).
4.2.0 changes no setting and keeps state schema 9, so 4.1.0 can run on its
state file; its setup wizard asks you to review an existing Seerr webhook before
replacing it (see the [4.2.0 notes](CHANGELOG.md#420---2026-11-02)).
4.2.1 changes no setting and keeps state schema 9, so 4.2.0 can run on its
state file (see the [4.2.1 notes](CHANGELOG.md#421---2026-11-06)).
4.3.0 adds the `GET_THIS_*` settings (with higher defaults) and keeps state
schema 9, so 4.2.1 can run on its state file (see the
[4.3.0 notes](CHANGELOG.md#430---2026-11-09)).
4.4.0 changes no setting and keeps state schema 9, so 4.3.0 can run on its
state file (see the [4.4.0 notes](CHANGELOG.md#440---2026-11-10)).
4.5.0 changes no setting and keeps state schema 9, so 4.4.0 can run on its
state file (see the [4.5.0 notes](CHANGELOG.md#450---2026-11-12)).
4.6.0 changes no setting and keeps state schema 9, so 4.5.0 can run on its
state file (see the [4.6.0 notes](CHANGELOG.md#460---2026-11-24)).

To build from source instead, run these inside a clone of this repository
(the container runs as UID 1000, so it needs a data directory it can write):

```sh
git clone https://github.com/nicklongmore86/jellypass.git && cd jellypass
mkdir -m 700 data
sudo chown 1000:1000 data
cp .env.example .env   # then edit it
docker compose -f compose.example.yaml up --build -d
```

## Configuration

The [setup wizard](docs/server-reference.md#setup-wizard) stores what it
configures in `data/settings.json`; environment variables override it. A
minimal `.env` for households and the apps without the wizard (plus
`JELLYPASS_IMAGE`). Replace every key and secret with your own, and set
`TRUSTED_PROXIES` to your own reverse proxy's address. The example does not run
as written: JellyPass validates `TMDB_API_KEY` and exits at startup with this
placeholder, and it refuses the example tokens too.

```dotenv
JELLYFIN_URL=http://jellyfin:8096
JELLYFIN_API_KEY=jellyfin-admin-api-key
SEERR_URL=http://seerr:5055
SEERR_API_KEY=seerr-api-key
WEBHOOK_TOKEN=long-random-secret
ADMIN_TOKEN=different-long-random-secret
HOUSEHOLD_GATEWAY_ENABLED=true
HOUSEHOLD_APP_ENABLED=true
TMDB_API_KEY=tmdb-key
TRUSTED_PROXIES=192.0.2.10
```

Every setting, with its default and validation, is in the
[settings reference](https://jellypass.app/docs/configuration/) and, in full
detail, in the [server reference](docs/server-reference.md#configuration).
[`.env.example`](.env.example) lists them with comments. How many **Get this**
requests (and cancels) the apps take is set with `GET_THIS_LIMIT_PER_USER`
(default 30), `GET_THIS_LIMIT_PER_IP` (60) and `GET_THIS_LIMIT_PER_HOUSEHOLD`
(60) in each `GET_THIS_WINDOW_SECONDS` (600), and how many titles a member may
ask for in any 24 hours with `GET_THIS_DAILY_LIMIT_PER_USER` (30).

## Apps

All the apps need `HOUSEHOLD_APP_ENABLED=true` (with the household gateway, Seerr
and `TMDB_API_KEY`). They send sign-ins, searches and requests only to the
member's household address; artwork (posters, backdrops, logos) loads straight
from TMDB's image server, `image.tmdb.org`, as the
[privacy policy](https://jellypass.app/privacy/) explains. See
[Phone, web and TV apps](https://jellypass.app/docs/apps/).

- **iPhone, iPad and Android** ([`mobile/`](mobile/README.md)): invitation-only for
  now, iOS through TestFlight and Android as a sideloaded APK, with no public
  App Store or Google Play release yet. Needs JellyPass 3.2.0 or
  later; Cancel request needs 3.5.0 or later.
- **TV add-on, experimental** (`TV_ADDON_ENABLED`, per-household admin switches):
  a Discover page (from a compass button in Jellyfin's header, with a link to
  My requests), a Discover row on Jellyfin's Search page, title pages and My
  requests inside Jellyfin web, and nothing on Jellyfin's Home, on the listed
  households' addresses ([design](docs/tv-addon.md)). A Samsung (Tizen) build is
  in `tv/samsung/` for advanced users.

> [!WARNING]
> The TV add-on and the Samsung build are experimental. The
> [checks for a real TV](docs/tv-addon.md#what-must-be-checked-on-a-real-tv)
> have not been run on a TV yet, so test on your own TV before you rely on them.

| TV | Status | What is known |
| --- | --- | --- |
| Samsung, Tizen 5.0 | Runs, with a known memory problem | A 2019 low-memory TV has had memory crashes. The 4.1.0 search cap mitigates them in search, but is not yet verified on the TV. |
| Samsung, Tizen 5.5 | Installed | Installed in place over a developer-signed Jellyfin app, keeping its sign-ins. |
| Samsung, Tizen 6.0 | Installed, not yet verified working | Nothing beyond the install is confirmed. |
| LG (webOS) | Unverified | Only an operator acceptance checklist exists, with no results yet. Jellyfin's LG app loads Jellyfin web from the server in an iframe, so the add-on is expected to load there. Before you switch it on for a household, run checks 1 and 2 on a real LG TV with one household listed. |

### Household app (PWA)

Each household address serves an installable web app at `/jellypass/app/`. How
it signs in, installs, caches and is secured:
[Household app (PWA)](docs/household-hosts.md#household-app-pwa).

### Household app API

The JSON API the apps use, under `/jellypass/app/v1/` on household addresses:
[Household app API](docs/household-hosts.md#household-app-api), with the
OpenAPI contract in [`docs/app-api/v1.openapi.json`](docs/app-api/v1.openapi.json).

This product uses TMDB and the TMDB APIs but is not endorsed, certified, or
otherwise approved by [TMDB](https://www.themoviedb.org/). Titles, overviews
and images come from TMDB; streaming availability comes from JustWatch.

## Operations

Upgrade by backing up the state file, reading the [changelog](CHANGELOG.md),
setting `JELLYPASS_IMAGE` to the new version, then running `docker compose pull`
and `docker compose up -d`. Every version-to-version note, rollback, and the
drain before rolling back the household app are in
[Upgrade](docs/server-reference.md#upgrade).

4.7.0 adds opt-in Kids mode; nothing changes until an admin turns it on.
See the [4.7.0 notes](CHANGELOG.md#470---2026-12-15) for policy and rollback details.

4.8.0 adds the household country filter, off for every household until an admin
turns on **Country filter** on its household card in the admin page. The picker
is pre-filled with US, GB, CA, AU, IE, NZ and can be edited. State stays schema 9
with an optional `householdOriginFilters` map; rollback to 4.7.0 is safe and
keeps the setting (verified by the v4.7.0 store round-trip test). Filtered
trending and top rated rows can be short or empty on a cold country cache and
fill in over later loads. No mobile or TV add-on update is needed (`apiVersion` 7).
See the [4.8.0 notes](CHANGELOG.md#480---2026-12-16) for details.

4.9.0 tightens what household hostnames relay and how titles stay restricted when
groups or Jellyfin accounts are deleted. Before upgrading, check scripts that
delete groups (they must handle a `409`), whether you want Jellyfin Enhanced's
activity feed and active streams on household hostnames (they now need
`HOUSEHOLD_PLUGIN_ROUTES`), and custom clients that use household hostnames. No
environment setting has to change. State stays schema 9 with an optional
`keptRestricted` map. Before rolling back to 4.8.0, give titles marked **kept
restricted** in **Grants** a group or user. No mobile or TV add-on update is
needed (`apiVersion` 7). See the [4.9.0 notes](CHANGELOG.md#490---2026-12-21) for details.

4.10.0 refuses upstream redirects. Check the final Jellyfin and Seerr URLs
and the admin and webhook tokens before upgrading. State stays schema 9.
Review the rollback guidance if you use **Forget a person** and plan to
return to 4.9.0. The server serves the updated web app and TV add-on.
The phone and Samsung app changes require separate app releases. See the
[4.10.0 notes](CHANGELOG.md#4100---2026-12-22).

4.11.0 adds [household sign-in](docs/household-access.md#household-sign-in),
off for every household. One that leaves it off keeps signing in as before, on
the same apps and TVs, and no setting has to change. A few request-handling
changes apply to every household address; the notes list them under "Changed".
TVs, third-party apps and phone app versions before 1.7.0 cannot sign in to a
household that turns it on. The state file moves to schema 10, which
4.10.0 cannot read: back it up first. The upgrade also keeps the old file as
`<state-file>.v9.bak`, which a rollback restores, losing changes made since. See
the [4.11.0 notes](CHANGELOG.md#4110---2026-12-27).

### Kids restrictions setup

In **Kids mode…**, choose the household's kids profiles and bind a recent
device. While Kids mode is on, requests identifying that bound device list and
sign in only kids profiles; grown-up tokens are refused on HTTP and WebSocket.

**Known limitation:** the official Jellyfin Tizen app is expected to request
`/Users/Public` without a DeviceId, so a bound TV's picker may still list
grown-ups while their sign-in and tokens are refused on requests identifying
the bound device. This has not yet been verified on a real TV.

On a group card, **Kids restrictions…** opens a root-admin wizard: choose a
preset, a maximum rating and unrated types, review the library suggestions and
hidden-item estimates, then review the switches and save. **Import user
restrictions** saves an existing non-admin Jellyfin user's settings as the
starting configuration. Every current library is marked reviewed during import.
Importing a user with all-library access returns `warnings: ['all_libraries_converted']`
and displays a notice: Kids uses an explicit list, so future libraries need review.

This stores configuration only; applying policies to Jellyfin is a separate
step. The Get this and Discover switches (off by default) allow these app
features for Kids profiles only when explicitly enabled; search follows Discover.
With Discover off, a Kids profile opens only the titles it can see in Jellyfin
(any other answers "not found"); with it on, every title. A Kids profile never
sees what others in the household asked for, only its own requests.
Missing or invalid restrictions keep both blocked. Turning Kids mode off pauses
these app restrictions. The schema remains 9 and existing
households need no migration.

The authenticated admin listener exposes `GET /v1/kids/presets`,
`GET /v1/kids/parental-ratings` (each label includes `unrated`), and the following
group routes under
`/v1/groups/{id}/kids`:

- `GET /libraries/survey?maxScore=10&blockUnrated=Movie,Series` returns per-library
  rating histograms, unrated shares, hidden counts, flags and suggestions.
  The optional `maxSubScore` refines the maximum at the same rating score and
  requires `maxScore`. All parameters are optional; omit them for no maximum or
  unrated block.
  Survey data is cached until the next catalog sync. Series count once.
- `GET /restrictions` returns the saved restrictions, or `null` inside the
  `restrictions` response field before the first save.
- `PUT /restrictions` saves the complete configuration, increments its revision
  and stamps the root actor and update time.
- `POST /restrictions/import` accepts `{ "userId": "synthetic-user" }`.

Open **Kids mode… → Status** to preview the current template against each profile,
then explicitly **Apply** it. Saving the wizard never writes Jellyfin policies.
Kids mode writes Jellyfin policies only on Apply/Release (including Re-apply),
turning Kids mode on, and looser-drift correction.
Preview and apply report success or error for each profile independently. A failed
visible-count check is reported without undoing a successful apply. Direct state
conflicts return HTTP 409; per-profile refusals carry status 409 in their result.
Apply preserves all unmanaged policy fields, records the original managed values
once, and returns visible Movie/Series counts per library. **Release** restores
those original values, including for a profile removed from Kids. Baselines also
survive household membership removal and group deletion. Open **Kids policy
status** above the group list to release retained policies for detached profiles.
State is removed only after successful release or deletion confirmed on two
consecutive ordinary reconcile intervals with independent corroboration.
A per-user 404 alone never removes a baseline:
each confirmation also needs a successful, non-empty user list that lacks the
profile and still includes another known JellyPass member. Unconfirmed missing
users and detached baselines produce self-check warnings.
A failed first apply offers **Retry apply**, which asks for confirmation before retrying the current template.

While Kids mode is on, reconciliation automatically corrects looser restrictions.
Tighter changes are reported for **Re-apply** or **Adopt**; these actions are
refused once the profile leaves Kids, and its saved drift is cleared. Adoption accepts only
tighter values. Mixed drift corrects the looser values and keeps the tighter ones.
Turning Kids off retains policies and pauses correction. Turning it back on
restores the last applied snapshots. New libraries remain excluded until reviewed;
the Status tab offers Review and Dismiss for their notices.

Additional root admin routes (POST bodies are empty JSON objects):

- `POST /sync/preview`, `POST /sync/apply`, and `GET /status` under the group prefix above.
- `POST /library-notices/{libraryId}/dismiss` under that group prefix.
- `GET /v1/kids/status` lists retained policy state across households, including detached profiles.
- `POST /v1/kids/profiles/{userId}/release`.
- `POST /v1/kids/profiles/{userId}/drift/reapply` and `POST /v1/kids/profiles/{userId}/drift/adopt`.

Presets contain no library IDs. Suggestions exclude live TV, sports-like and
adult-like libraries; review the estimates before saving. NR and unscored
ratings count as unrated even when Jellyfin supplies a numeric value for NR.

### Backup and restore

Every install must keep the state file, `data/grants.json`. It holds private
data (Jellyfin user IDs and media names), so protect it. An install set up with
the setup wizard must also keep `data/settings.json` and `data/admin-token`
(both are in the directory of `SETTINGS_FILE` when that is set). These two hold
credentials: `settings.json` has the Jellyfin API key, the Seerr and TMDB keys
and the webhook token, and `admin-token` has the admin token. Credentials set as
environment variables are in your `.env` instead. Keep every copy secret.

Stop JellyPass, copy these files with `cp -p`, and start it again; back up
Jellyfin separately. See
[Backup and restore](docs/server-reference.md#backup-and-restore).

## Documentation

| Topic | Where |
| --- | --- |
| Guide: installation, reverse proxy, Seerr, households, apps, upgrading, troubleshooting, security | [jellypass.app/docs](https://jellypass.app/docs/) |
| Server reference: every setting, Seerr payloads, admin UI, operations (including the deployment self-check and household plugin routes), troubleshooting, admin API, limitations | [docs/server-reference.md](docs/server-reference.md) |
| Household hostnames, household app API and PWA | [docs/household-hosts.md](docs/household-hosts.md) |
| Reverse proxy recipes: Caddy (DNS-01), Cloudflare Tunnel, Nginx Proxy Manager, Traefik, and how to check them | [docs/reverse-proxy.md](docs/reverse-proxy.md), [examples/proxy/](examples/proxy/) |
| Design notes | [household access](docs/household-access.md), [household app](docs/app-design.md), [TV add-on](docs/tv-addon.md) |
| Release notes | [CHANGELOG.md](CHANGELOG.md), [mobile/CHANGELOG.md](mobile/CHANGELOG.md) |

## Development

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm build
```

The runtime uses only Node.js standard-library modules. CI also runs
integration tests against each supported Jellyfin release (`pnpm test:real`)
and against Seerr (`pnpm test:seerr`); see
[Development](docs/server-reference.md#development). Read
[CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## Security

Report vulnerabilities privately through
[GitHub private vulnerability reporting](https://github.com/nicklongmore86/jellypass/security/advisories/new);
see [SECURITY.md](SECURITY.md). The admin site is on its own listener, private by
default (`127.0.0.1:8788`); it is not otherwise gated, so keep it on the LAN or
behind an access gate.

## Moved sections

The reference that used to be in this README moved to
[docs/server-reference.md](docs/server-reference.md) and
[docs/household-hosts.md](docs/household-hosts.md). Links to its old sections
land here:

- <a name="what-it-does"></a>[What it does](docs/server-reference.md#what-it-does)
- <a name="how-access-enforcement-works"></a>[How access enforcement works](docs/server-reference.md#how-access-enforcement-works)
- <a name="catalog-items-are-not-grants"></a>[Catalog items are not grants](docs/server-reference.md#catalog-items-are-not-grants)
- <a name="household-scoped-request-grants"></a>[Household-scoped request grants](docs/server-reference.md#household-scoped-request-grants)
- <a name="supported-jellyfin-versions"></a>[Supported Jellyfin versions](docs/server-reference.md#supported-jellyfin-versions)
- <a name="quick-start-with-docker-compose"></a>[Quick start with Docker Compose](docs/server-reference.md#quick-start-with-docker-compose)
- <a name="build-locally-instead"></a>[Build locally instead](docs/server-reference.md#build-locally-instead)
- <a name="request-backfill"></a>[Request backfill](docs/server-reference.md#request-backfill)
- <a name="network-addresses"></a>[Network addresses](docs/server-reference.md#network-addresses)
- <a name="running-behind-a-reverse-proxy"></a>[Running behind a reverse proxy](docs/server-reference.md#running-behind-a-reverse-proxy)
- <a name="chains-of-proxies-and-cdns"></a>[Chains of proxies and CDNs](docs/server-reference.md#chains-of-proxies-and-cdns)
- <a name="cdns-and-html-pages"></a>[CDNs and HTML pages](docs/server-reference.md#cdns-and-html-pages)
- <a name="login-lockouts-are-best-effort"></a>[Login lockouts are best-effort](docs/server-reference.md#login-lockouts-are-best-effort)
- <a name="forwarding-to-jellyfin"></a>[Forwarding to Jellyfin](docs/server-reference.md#forwarding-to-jellyfin)
- <a name="configure-seerr"></a>[Configure Seerr](docs/server-reference.md#configure-seerr)
- <a name="administrator-ui"></a>[Administrator UI](docs/server-reference.md#administrator-ui)
- <a name="household-jellyfin-urls"></a>[Household Jellyfin URLs](docs/household-hosts.md#household-addresses)
- <a name="add-to-my-library"></a>Add to my library: removed in 4.0; use **Get this**. See [Upgrade](docs/server-reference.md#upgrade)
- <a name="get-this"></a>[Get this](docs/household-hosts.md#get-this)
- <a name="health-and-logs"></a>[Health and logs](docs/server-reference.md#health-and-logs)
- <a name="administrative-api-examples"></a>[Administrative API examples](docs/server-reference.md#administrative-api-examples)
- <a name="upgrade"></a>[Upgrade](docs/server-reference.md#upgrade)
- <a name="troubleshooting"></a>[Troubleshooting](docs/server-reference.md#troubleshooting)
- <a name="a-new-download-appears-in-library-but-not-grants"></a>[A new title appears in Library but not Grants](docs/server-reference.md#a-new-download-appears-in-library-but-not-grants)
- <a name="webhooks-never-arrive"></a>[Webhooks never arrive](docs/server-reference.md#webhooks-never-arrive)
- <a name="webhook-returns-401"></a>[Webhook returns `401`](docs/server-reference.md#webhook-returns-401)
- <a name="webhook-reports-missing-jellyfin-ids"></a>[Webhook reports missing Jellyfin IDs](docs/server-reference.md#webhook-reports-missing-jellyfin-ids)
- <a name="library-is-empty-or-stale"></a>[Library is empty or stale](docs/server-reference.md#library-is-empty-or-stale)
- <a name="a-household-hostname-returns-404"></a>[A household hostname returns `404`](docs/server-reference.md#a-household-address-returns-421-or-404)
- <a name="a-re-imported-title-is-public-or-a-grant-is-orphaned"></a>[A re-imported title is public or a grant is orphaned](docs/server-reference.md#a-re-imported-title-is-public-or-a-grant-is-orphaned)
- <a name="changes-do-not-reach-every-user"></a>[Changes do not reach every user](docs/server-reference.md#changes-do-not-reach-every-user)
- <a name="api-reference"></a>[API reference](docs/server-reference.md#api-reference)
- <a name="security-and-privacy"></a>[Security and privacy](docs/server-reference.md#security-and-privacy)
- <a name="limitations"></a>[Limitations](docs/server-reference.md#limitations)
- <a name="releases-and-free-distribution"></a>[Releases and free distribution](docs/server-reference.md#releases-and-free-distribution)

## License

[MIT](LICENSE) © 2026 JellyPass contributors.
