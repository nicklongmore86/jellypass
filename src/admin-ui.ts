import { DEFAULT_ALLOWED_ORIGIN_COUNTRIES, ISO_COUNTRY_CODES, MAX_ORIGIN_COUNTRIES } from './origin-filter.js';

export const ADMIN_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <title>JellyPass · Jellyfin library access</title>
  <meta name="description" content="JellyPass manages personalized library access for Jellyfin.">
  <link rel="icon" href="/admin/favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/admin/styles.css">
</head>
<body>
  <div class="ambient ambient-one"></div><div class="ambient ambient-two"></div>
  <main class="shell">
    <header class="topbar">
      <a class="brand" href="/admin/" aria-label="JellyPass home">
        <span class="brand-mark" aria-hidden="true"><svg viewBox="0 0 48 48"><defs><linearGradient id="jellypass-mark" x1="5" y1="7" x2="43" y2="41" gradientUnits="userSpaceOnUse"><stop stop-color="#AA5CC3"/><stop offset="1" stop-color="#00A4DC"/></linearGradient></defs><path fill="url(#jellypass-mark)" d="M8 6h32a5 5 0 0 1 5 5v7.1a6.5 6.5 0 0 0 0 11.8V37a5 5 0 0 1-5 5H8a5 5 0 0 1-5-5v-7.1a6.5 6.5 0 0 0 0-11.8V11a5 5 0 0 1 5-5Z"/><circle cx="15" cy="19" r="4" fill="#000B25" fill-opacity=".82"/><path d="M10 32c1.4-4 8.6-4 10 0M27 17h10M27 24h10M27 31h7" stroke="#000B25" stroke-opacity=".82" stroke-width="2.6" stroke-linecap="round"/></svg></span>
        <span><strong>JellyPass</strong><small>Library access for Jellyfin</small></span>
      </a>
      <div class="topbar-actions"><div id="connection" class="connection disconnected" role="status" data-short="Offline"><span></span><b>Disconnected</b></div><a id="setup-link" class="button quiet compact" href="/admin/setup/" hidden>Setup</a><button id="logout" class="button quiet compact" hidden>Sign out</button></div>
    </header>
    <div id="notice" class="notice" role="status" aria-live="polite" hidden></div>

    <section id="login-view" class="login-wrap">
      <div class="login-card panel">
        <div class="eyebrow">Administration</div>
        <h1>Sign in to JellyPass</h1>
        <p>Manage who can watch which titles in Jellyfin.</p>
        <form id="login-form">
          <div class="credentials"><label for="username">Username<input id="username" name="username" autocomplete="username" required autofocus></label><label for="password">Password<input id="password" name="password" type="password" autocomplete="current-password" required></label></div>
          <button class="button primary login-button" type="submit">Sign in with Jellyfin</button>
          <p class="hint">Use an enabled Jellyfin administrator account. JellyPass never stores your Jellyfin password.</p>
          <p id="login-error" class="form-error" role="alert"></p>
        </form>
      </div>
    </section>

    <section id="app-view" hidden>
      <div class="hero-row">
        <div><div id="hero-eyebrow" class="eyebrow">Jellyfin access</div><h1 id="hero-title">JellyPass dashboard</h1><p id="hero-subtitle" class="subtitle">Monitor library access, audiences, and synchronization health.</p></div>
      </div>

      <div id="jellyfin-version" class="version-alert" role="alert" hidden><div><strong id="jellyfin-version-title"></strong><p id="jellyfin-version-text"></p></div><button id="jellyfin-version-confirm" class="button primary compact" type="button" hidden></button></div>

      <nav class="tabs" aria-label="Admin sections"><button class="active" data-tab="dashboard">Dashboard</button><button data-tab="requests">Requests <span id="requests-count"></span></button><button data-tab="library">Library <span id="library-count"></span></button><button data-tab="grants">Grants <span id="grant-count"></span></button><button data-tab="groups">Groups <span id="group-count"></span></button><button data-tab="users">Users</button></nav>
      <section id="dashboard-panel" class="tab-panel">
        <div class="section-tools"><div><h2>Access overview</h2><p>A compact view of JellyPass activity and policy health.</p></div></div>
        <div class="stats" aria-label="Access summary">
          <article><span>Active grants</span><strong id="stat-grants">—</strong><small>protected titles</small></article>
          <article><span>Request owners</span><strong id="stat-owners">—</strong><small>unique Jellyfin users</small></article>
          <article><span>Access groups</span><strong id="stat-groups">—</strong><small>shared audiences</small></article>
        </div>
        <div class="recent-head"><div><div class="eyebrow">Activity</div><h2>Recent Seerr activity</h2></div><p>The latest Seerr requests for titles in your Jellyfin library, whatever their status.</p></div>
        <div id="recent-requests" class="recent-grid"></div>
        <section class="panel self-check" aria-labelledby="self-check-title">
          <h2 id="self-check-title">Deployment self-check</h2>
          <p>Check gateway bypass risks, Quick Connect, proxy headers, Seerr, Jellyfin support and TMDB. Inside probes cannot prove outside access is blocked.</p>
          <button id="run-self-check" class="button quiet" type="button">Run self-check</button>
          <div id="self-check-results" class="self-check-results" role="status" aria-live="polite"></div>
        </section>
      </section>
      <section id="requests-panel" class="tab-panel" hidden>
        <div class="section-tools"><div><h2>Household requests</h2><p>What households asked for in the app. Approve, decline or cancel a request for every household following it.</p></div><button id="refresh-requests" class="button quiet" type="button">Refresh</button></div>
        <div id="requests-toolbar" class="requests-toolbar"><label class="search"><span aria-hidden="true">⌕</span><input id="requests-search" type="search" placeholder="Search title or requester" aria-label="Search by title or requester"></label><select id="requests-household" aria-label="Filter by household"><option value="">All households</option></select><select id="requests-status" aria-label="Filter by status"><option value="">All statuses</option><option value="waiting">Waiting (pending or approved)</option><option value="pending">Pending in Seerr</option><option value="approved">Approved in Seerr</option><option value="ready">Ready</option><option value="failed">Declined or failed</option><option value="cancelled">Cancelled or deleted</option><option value="held">Held for no household</option></select><select id="requests-type" aria-label="Filter by type"><option value="">Films and series</option><option value="movie">Films</option><option value="tv">Series</option></select></div>
        <p id="requests-summary" class="requests-summary" role="status" aria-live="polite"></p>
        <div id="household-requests-list" class="request-rows"></div>
        <div id="held-head" class="recent-head"><div><div class="eyebrow">Cancelled, then arrived</div><h2>Held titles</h2></div><p>Titles nobody follows any more. They are hidden from every household until you release them.</p></div>
        <div id="held-list" class="request-rows"></div>
      </section>
      <section id="grants-panel" class="tab-panel" hidden>
        <div class="section-tools"><div><h2>Protected titles</h2><p>Seerr request grants, manual access and shared groups controlling who can watch each title.</p></div><div class="grant-tools"><label class="search"><span>⌕</span><input id="grant-search" type="search" placeholder="Search title, owner or ID" aria-label="Search by title, owner, item ID or request ID"></label><button id="reconcile-policies" class="button quiet">Reconcile policies</button></div></div>
        <div id="grants-list" class="grant-list"></div>
      </section>
      <section id="groups-panel" class="tab-panel" hidden>
        <div class="section-tools"><div><h2>Households and access groups</h2><p>Group users for shared media access and household-specific Jellyfin login screens.</p></div><div class="actions"><button id="new-user" class="button quiet">Create Jellyfin user</button><button id="kids-policy-status" class="button quiet">Kids policy status</button><button id="new-group" class="button primary">New group</button></div></div>
        <div id="groups-list" class="group-grid"></div>
        <section id="deleted-people" class="deleted-people" aria-labelledby="deleted-people-title" hidden><h3 id="deleted-people-title">Deleted Jellyfin accounts</h3><p>Accounts Jellyfin no longer has that JellyPass still keeps records of. Forgetting one removes those records.</p><div id="deleted-people-list" class="request-rows"></div></section>
      </section>
      <section id="users-panel" class="tab-panel" hidden>
        <div class="section-tools"><div><h2>Seerr request permissions</h2><p>Who may request in Seerr, and whose requests are approved at once without review. Changed in Seerr with JellyPass's Seerr API key.</p></div><button id="refresh-seerr-permissions" class="button quiet" type="button">Refresh</button></div>
        <p id="seerr-permissions-status" class="requests-summary" role="status" aria-live="polite"></p>
        <section id="seerr-defaults" class="panel seerr-defaults" aria-labelledby="seerr-defaults-title" hidden><div><h3 id="seerr-defaults-title">New Seerr users</h3><p>What Seerr gives the users it imports or creates from now on. Users already in Seerr keep their own.</p></div><div id="seerr-defaults-switches" class="seerr-switches"></div></section>
        <div id="seerr-users-list" class="request-rows"></div>
      </section>
      <section id="library-panel" class="tab-panel" hidden>
        <div class="section-tools"><div><h2>Synchronized library</h2><p id="library-sync-status">Not synchronized yet</p></div><button id="sync-library" class="button primary">Sync with Jellyfin</button></div>
        <div class="catalog-toolbar"><div class="catalog-search"><label class="search"><span>⌕</span><input id="library-filter" type="search" placeholder="Search title or year"></label><button id="clear-library-search" class="button quiet" type="button" disabled>Clear search</button></div><select id="library-name-filter" aria-label="Filter by Jellyfin library"><option value="">All Jellyfin libraries</option></select><select id="library-sort" aria-label="Sort library results"><option value="title-asc">Title A–Z</option><option value="title-desc">Title Z–A</option><option value="date-desc">Date added · newest</option><option value="date-asc">Date added · oldest</option><option value="year-desc">Release year · newest</option><option value="year-asc">Release year · oldest</option><option value="access-desc">Request/access · recent</option><option value="managed-first">Protected first</option><option value="unmanaged-first">Unmanaged first</option></select></div>
        <div class="selection-bar"><label><input id="select-visible" type="checkbox"> Select visible</label><span id="selection-count">0 selected</span><button id="clear-selection" class="button quiet" type="button">Clear selection</button><button id="bulk-access" class="button primary" type="button" disabled>Assign access</button></div>
        <div id="catalog-list" class="catalog-list"></div>
        <div class="catalog-footer"><label>Results per page <select id="library-page-size"><option value="25">25</option><option value="50">50</option><option value="100">100</option></select></label><span id="library-page-info">Page 1 of 1</span><div><button id="library-previous" class="button quiet" type="button">Previous</button><button id="library-next" class="button quiet" type="button">Next</button></div></div>
      </section>
    </section>
  </main>

  <dialog id="plan-dialog"><div class="dialog-head"><div><div class="eyebrow">Dry-run</div><h2 id="plan-title">Change plan</h2></div><button class="dialog-close icon button" aria-label="Close">×</button></div><div id="plan-content" class="plan-content"></div><form id="plan-form" class="plan-actions" hidden><p id="plan-question"></p><div class="dialog-actions"><button type="button" class="dialog-close button quiet">Cancel</button><button id="plan-apply" class="button primary" type="submit">Apply</button></div></form></dialog>
  <dialog id="group-dialog"><form id="group-form"><div class="dialog-head"><div><div class="eyebrow">Shared access</div><h2 id="group-title">New group</h2></div><button type="button" class="dialog-close icon button" aria-label="Close">×</button></div><label>Group ID<input id="group-id" required pattern="[a-zA-Z0-9_-]{1,128}" placeholder="household"></label><label>Display name<input id="group-name" required placeholder="Household"></label><fieldset><legend>Jellyfin users</legend><div id="user-options" class="check-list"></div></fieldset><fieldset><legend>One-tap sign-in</legend><p class="hint">Mark users whose Jellyfin account has no password, so their profile signs in with one tap. The mark only changes the profile picker. With or without it, anyone who can reach this household's address can sign in as any member with no password by typing their name. Hiding a profile does not protect it; give the account a password. If a marked user has a password, tapping their profile fails. The household and mobile apps then ask for it; on Jellyfin's own login page they must use Manual Login.</p><div id="passwordless-options" class="check-list"></div></fieldset><div class="dialog-actions"><button type="button" class="dialog-close button quiet">Cancel</button><button class="button primary" type="submit">Save group</button></div></form></dialog>
  <dialog id="address-dialog" aria-labelledby="address-title"><form id="address-form" class="address-form"><div class="dialog-head"><div><div class="eyebrow">Household address</div><h2 id="address-title">Addresses</h2></div><button type="button" class="dialog-close icon button" aria-label="Close">×</button></div><p id="address-gateway-off" class="hint" hidden>Household addresses are off: they are saved, and served once household addresses are turned on.</p><label>Address<input id="address-origin" type="url" placeholder="https://media.example.com" autocomplete="off" spellcheck="false" aria-describedby="address-warning"></label><label>Other addresses for the same household · one per line<textarea id="address-aliases" aria-describedby="address-warning" placeholder="https://films.example.net:8443" spellcheck="false"></textarea></label><p id="address-legacy" class="legacy" hidden></p><p class="hint">Any HTTPS hostname works, with an optional port: no path, query or user name. Each address belongs to one household only. Your reverse proxy must send these addresses to JellyPass's member listener with their original Host.</p><p id="address-warning" class="address-warning" role="status"></p><p id="address-error" class="form-error" role="alert"></p><div class="dialog-actions"><button id="address-remove" type="button" class="button danger">Remove addresses</button><button type="button" class="dialog-close button quiet">Cancel</button><button class="button primary" type="submit">Save addresses</button></div></form></dialog>
  <dialog id="origin-dialog" aria-labelledby="origin-title"><form id="origin-form" class="origin-form"><div class="dialog-head"><div><div class="eyebrow">Country filter</div><h2 id="origin-title">Country filter</h2></div><button type="button" class="dialog-close icon button" aria-label="Close">×</button></div><p class="hint">Every Discover row (popular, new, upcoming, trending, top rated, network and studio) lists only titles made in one of these countries (a title made in several counts if any of them is here; one whose country is unknown is kept). Search, title pages, collections and Get this are never filtered.</p><fieldset><legend>Allowed countries</legend><div id="origin-countries" class="pill-row origin-countries" aria-live="polite"></div></fieldset><div class="origin-add"><label>Add a country<input id="origin-add-input" list="origin-country-list" placeholder="Country name or code, e.g. FR" autocomplete="off" spellcheck="false"></label><button id="origin-add" type="button" class="button quiet">Add</button><button id="origin-default" type="button" class="button quiet">Use the default list</button></div><datalist id="origin-country-list"></datalist><p id="origin-error" class="form-error" role="alert"></p><div class="dialog-actions"><button id="origin-off" type="button" class="button danger">Turn filter off</button><button type="button" class="dialog-close button quiet">Cancel</button><button id="origin-save" class="button primary" type="submit">Save</button></div></form></dialog>
  <dialog id="kids-dialog" aria-labelledby="kids-title"><div class="dialog-head"><div><div class="eyebrow">Kids mode</div><h2 id="kids-title">Kids</h2></div><button type="button" class="dialog-close icon button" aria-label="Close">×</button></div><div class="kids-tabs" role="tablist" aria-label="Kids mode"><button type="button" role="tab" id="kids-tab-profiles" data-kids-tab="profiles" aria-controls="kids-profiles-form" aria-selected="true" class="active">Profiles</button><button type="button" role="tab" id="kids-tab-status" data-kids-tab="status" aria-controls="kids-status-panel" aria-selected="false">Status</button><button type="button" role="tab" id="kids-tab-devices" data-kids-tab="devices" aria-controls="kids-devices-panel" aria-selected="false">Devices</button></div><p id="kids-state" class="hint"></p><form id="kids-profiles-form" role="tabpanel" aria-labelledby="kids-tab-profiles"><p class="hint">On a device bound to Kids mode, while it is on, only these profiles are listed and can sign in. A kids profile is a member of this household, is never a Jellyfin administrator, and is a kids profile of one household only. Kids profiles get no Get this, search or Discover in the app.</p><fieldset><legend>Kids profiles</legend><div id="kids-profile-options" class="check-list"></div></fieldset><p id="kids-error" class="form-error" role="alert"></p><div class="dialog-actions"><button type="button" class="dialog-close button quiet">Close</button><button class="button primary" type="submit">Save profiles</button></div></form><section id="kids-devices-panel" role="tabpanel" aria-labelledby="kids-tab-devices" hidden><h3 class="kids-heading">Bound devices</h3><div id="kids-bound-list" class="kids-list"></div><h3 class="kids-heading">Recently used devices</h3><p class="hint">Devices a member of this household used recently. Binding one signs out a grown-up's session on it.</p><div id="kids-recent-list" class="kids-list"></div><p id="kids-device-error" class="form-error" role="alert"></p><div class="dialog-actions"><button type="button" class="dialog-close button quiet">Close</button><button id="kids-recent-refresh" type="button" class="button quiet">Refresh devices</button></div></section><section id="kids-status-panel" role="tabpanel" aria-labelledby="kids-tab-status" hidden></section></dialog>
  <dialog id="login-dialog" aria-labelledby="login-title"><div class="dialog-head"><div><div class="eyebrow">Household sign-in</div><h2 id="login-title">Household sign-in</h2></div><button type="button" class="dialog-close icon button" aria-label="Close">×</button></div><p class="hint">One household password unlocks a browser on this household's address; its members then choose their profile with one tap, and switch without it. Off until you set a password and turn it on. Jellyfin's own address is not affected.</p><p id="login-state" class="hint" role="status"></p><form id="login-password-form"><label>Household password<input id="login-password" type="text" minlength="12" maxlength="256" autocomplete="off" spellcheck="false" aria-describedby="login-password-hint household-login-error"></label><p id="login-password-hint" class="hint">A new five-word passphrase is filled in: note it for the household before you save it, or type your own (12 to 256 characters). Setting or changing it signs out every device of this household.</p><div class="dialog-actions"><button id="login-clear" type="button" class="button danger">Clear password</button><button id="login-generate" type="button" class="button quiet">New passphrase</button><button id="login-password-save" class="button primary" type="submit">Set password</button></div></form><label class="check"><input id="login-required" type="checkbox" role="switch" aria-describedby="login-required-warning"><span><strong>Require household sign-in</strong><small id="login-required-warning">Turning this on signs out every device of this household. The current phone app, TVs and third-party apps cannot sign in to this household yet. While it is on, any later change of its members, addresses or password signs out all its devices.</small></span></label><div id="login-confirm" class="login-confirm" hidden><p><strong>Turn on household sign-in?</strong> Turning this on signs out every device of this household. The current phone app, TVs and third-party apps cannot sign in to this household yet. While it is on, any later change of its members, addresses or password signs out all its devices.</p><div class="dialog-actions"><button id="login-confirm-cancel" type="button" class="button quiet">Cancel</button><button id="login-confirm-on" type="button" class="button danger">Turn on and sign out devices</button></div></div><p id="household-login-error" class="form-error" role="alert"></p><h3 class="kids-heading">Signed-in devices</h3><div id="login-devices" class="kids-list"></div><div class="dialog-actions"><button type="button" class="dialog-close button quiet">Close</button><button id="login-sign-out-all" type="button" class="button danger">Sign out every device</button></div></dialog>
  <dialog id="user-dialog"><form id="user-form"><div class="dialog-head"><div><div class="eyebrow">Household member</div><h2>Create Jellyfin user</h2></div><button type="button" class="dialog-close icon button" aria-label="Close">×</button></div><label>Username<input id="new-username" name="new-username" maxlength="128" autocomplete="off" required></label><label>Password · optional<input id="new-password" name="new-password" type="password" maxlength="256" autocomplete="new-password"></label><label>Confirm password<input id="confirm-password" name="confirm-password" type="password" maxlength="256" autocomplete="new-password"></label><p class="hint">Leave both password fields blank to create a passwordless Jellyfin account. Anyone who can reach Jellyfin and knows the username can sign in to it. It is also automatically marked, so anyone who can reach this group's household address can pick its profile, with no username.</p><label>Household or access group<select id="new-user-group" required></select></label><label class="check"><input id="import-to-seerr" type="checkbox"><span><strong>Import into Seerr</strong><small id="seerr-import-help">Link this Jellyfin identity so the user can own requests.</small></span></label><p class="hint">This creates a real non-administrator Jellyfin account and adds it to the selected group. <span id="seerr-defaults-hint">Seerr gives imported users its defaults for new users.</span> <button id="seerr-defaults-link" type="button" class="link-button">Change Seerr defaults</button></p><div class="dialog-actions"><button type="button" class="dialog-close button quiet">Cancel</button><button class="button primary" type="submit">Create user</button></div></form></dialog>
  <dialog id="access-dialog"><form id="access-form"><div class="dialog-head"><div><div class="eyebrow">Grant access</div><h2>Shared groups</h2></div><button type="button" class="dialog-close icon button" aria-label="Close">×</button></div><p id="access-item" class="dialog-item"></p><p id="access-kept" class="hint" hidden></p><fieldset><legend>Groups with access</legend><div id="group-options" class="check-list"></div></fieldset><input id="access-item-id" type="hidden"><div class="dialog-actions"><button type="button" class="dialog-close button quiet">Cancel</button><button class="button primary" type="submit">Preview changes</button></div></form></dialog>
  <dialog id="requests-dialog" aria-labelledby="requests-dialog-title"><div class="dialog-head"><div><div class="eyebrow">Direct access</div><h2 id="requests-dialog-title">Request grants</h2></div><button class="dialog-close icon button" aria-label="Close">×</button></div><p class="hint">Seerr requests that give their requester access to this title. Revoking one takes that access away; other requests, manual users and groups keep theirs.</p><p id="requests-item" class="dialog-item"></p><div id="requests-list" class="request-list"></div></dialog>
  <dialog id="bulk-dialog"><form id="bulk-form"><div class="dialog-head"><div><div class="eyebrow">Bulk access</div><h2>Assign selected media</h2></div><button type="button" class="dialog-close icon button" aria-label="Close">×</button></div><p id="bulk-summary" class="hint"></p><fieldset><legend>Individual Jellyfin users</legend><div id="bulk-user-options" class="check-list"></div></fieldset><fieldset><legend>Access groups</legend><div id="bulk-group-options" class="check-list"></div></fieldset><p class="hint">This replaces existing manual users and groups for every selected title. Seerr request owners are preserved.</p><div class="dialog-actions"><button type="button" class="dialog-close button quiet">Cancel</button><button class="button primary" type="submit">Preview bulk changes</button></div></form></dialog>
  <dialog id="request-action-dialog" aria-labelledby="request-action-title"><form id="request-action-form"><div class="dialog-head"><div><div class="eyebrow">Household request</div><h2 id="request-action-title">Confirm</h2></div><button type="button" class="dialog-close icon button" aria-label="Close">×</button></div><p id="request-action-text"></p><p id="request-action-warning" class="hint" hidden></p><label id="request-radarr-option" class="check" hidden><input id="request-radarr" type="checkbox"><span><strong>Also remove from Radarr</strong><small>Radarr stops downloading this movie and deletes any files it has for it.</small></span></label><div class="dialog-actions"><button type="button" class="dialog-close button quiet">Keep it</button><button id="request-action-confirm" class="button primary" type="submit">Confirm</button></div></form></dialog>
  <dialog id="release-dialog" aria-labelledby="release-title"><form id="release-form"><div class="dialog-head"><div><div class="eyebrow">Held title</div><h2 id="release-title">Release</h2></div><button type="button" class="dialog-close icon button" aria-label="Close">×</button></div><p id="release-text" class="hint"></p><fieldset><legend>Households to give it to</legend><div id="release-options" class="check-list"></div></fieldset><p id="release-error" class="form-error" role="alert"></p><div class="dialog-actions"><button type="button" class="dialog-close button quiet">Cancel</button><button class="button primary" type="submit">Release</button></div></form></dialog>
  <dialog id="confirm-dialog" aria-labelledby="confirm-title"><form id="confirm-form"><div class="dialog-head"><div><div id="confirm-eyebrow" class="eyebrow">Confirm</div><h2 id="confirm-title">Are you sure?</h2></div><button type="button" class="dialog-close icon button" aria-label="Close">×</button></div><p id="confirm-text"></p><p id="confirm-detail" class="hint" hidden></p><div class="dialog-actions"><button type="button" class="dialog-close button quiet">Cancel</button><button id="confirm-accept" class="button danger" type="submit">Confirm</button></div></form></dialog>
  <dialog id="group-titles-dialog" aria-labelledby="group-titles-title"><form id="group-titles-form"><div class="dialog-head"><div><div id="group-titles-eyebrow" class="eyebrow">Access group</div><h2 id="group-titles-title">Titles would become public</h2></div><button type="button" class="dialog-close icon button" aria-label="Close">×</button></div><p id="group-titles-text"></p><ul id="group-titles-list" class="group-titles-list"></ul><fieldset><legend>What happens to them</legend><div class="check-list"><label class="check"><input id="group-titles-keep" type="radio" name="group-titles-choice" value="keep" checked><span><strong>Keep them restricted</strong><small>Only Jellyfin administrators can watch them until you change their access in Grants.</small></span></label><label class="check"><input id="group-titles-release" type="radio" name="group-titles-choice" value="release"><span><strong>Release them to everyone</strong><small>JellyPass stops restricting them, so every Jellyfin user in every household can see them.</small></span></label></div></fieldset><div class="dialog-actions"><button type="button" class="dialog-close button quiet">Cancel</button><button id="group-titles-accept" class="button danger" type="submit">Delete group</button></div></form></dialog>
  <dialog id="move-dialog" aria-labelledby="move-title"><form id="move-form"><div class="dialog-head"><div><div class="eyebrow">Maintenance</div><h2 id="move-title">Move grant</h2></div><button type="button" class="dialog-close icon button" aria-label="Close">×</button></div><p id="move-source" class="mono"></p><p class="hint">For a title Jellyfin re-imported under a new item ID. Only a grant whose item was deleted can be moved; its audience is merged with any grant already on the new item. You see the plan before anything changes.</p><label class="search move-search"><span aria-hidden="true">⌕</span><input id="move-search" type="search" placeholder="Search Jellyfin for the new item" autocomplete="off" aria-label="Search Jellyfin for the new item"></label><p id="move-status" class="hint" role="status" aria-live="polite"></p><fieldset><legend>Move to</legend><div id="move-results" class="move-results"></div></fieldset><p id="move-error" class="form-error" role="alert"></p><div class="dialog-actions"><button type="button" class="dialog-close button quiet">Cancel</button><button id="move-preview" class="button primary" type="submit" disabled>Preview move</button></div></form></dialog>
  <div id="toast" class="toast" role="status" aria-live="polite"></div>
  <script src="/admin/app.js" defer></script>
</body>
</html>`;

export const ADMIN_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><defs><linearGradient id="g" x1="5" y1="7" x2="43" y2="41" gradientUnits="userSpaceOnUse"><stop stop-color="#AA5CC3"/><stop offset="1" stop-color="#00A4DC"/></linearGradient></defs><rect width="48" height="48" rx="12" fill="#000B25"/><path fill="url(#g)" d="M9 7h30a5 5 0 0 1 5 5v6.4a6.2 6.2 0 0 0 0 11.2V36a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5v-6.4a6.2 6.2 0 0 0 0-11.2V12a5 5 0 0 1 5-5Z"/><circle cx="15" cy="19" r="3.7" fill="#000B25" fill-opacity=".84"/><path d="M10.5 31.5c1.2-3.8 7.8-3.8 9 0M27 17h10M27 24h10M27 31h7" stroke="#000B25" stroke-opacity=".84" stroke-width="2.5" stroke-linecap="round"/></svg>`;

export const ADMIN_STYLES = `
:root{--bg:#000b25;--panel:#09152d;--panel-2:#101d38;--line:#283858;--text:#f8f9ff;--muted:#9ba9c6;--cyan:#00a4dc;--blue:#aa5cc3;--amber:#f6b94d;--red:#ff6d76;--green:#45d69a;--brand-purple:#aa5cc3;--brand-blue:#00a4dc;--shadow:0 24px 80px rgba(0,0,0,.42)}
[hidden]{display:none!important}
*{box-sizing:border-box}html{min-height:100%;background:var(--bg)}body{margin:0;min-height:100vh;color:var(--text);font:15px/1.5 Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:radial-gradient(circle at 16% 8%,#10283a 0,transparent 30%),linear-gradient(145deg,#080d15 0%,#0a111b 100%);overflow-x:hidden}button,input{font:inherit}.ambient{position:fixed;border-radius:50%;filter:blur(90px);opacity:.13;pointer-events:none}.ambient-one{width:420px;height:420px;background:var(--cyan);right:-160px;top:10%}.ambient-two{width:360px;height:360px;background:var(--blue);left:-180px;bottom:0}.shell{position:relative;width:min(1180px,calc(100% - 40px));margin:auto;padding:0 0 64px}.topbar{height:92px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid rgba(145,161,180,.18)}.brand{display:flex;align-items:center;gap:13px;color:inherit;text-decoration:none}.brand strong,.brand small{display:block}.brand strong{font-size:15px;letter-spacing:.02em}.brand small{font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:.12em;margin-top:1px}.brand-mark{position:relative;width:36px;height:36px;border:1px solid rgba(37,211,200,.55);border-radius:10px;transform:rotate(45deg);display:grid;place-items:center;box-shadow:inset 0 0 18px rgba(37,211,200,.15)}.connection{display:flex;align-items:center;gap:8px;color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.09em}.connection span{width:7px;height:7px;background:#5b6878;border-radius:50%;box-shadow:0 0 0 4px rgba(91,104,120,.1)}.panel{background:linear-gradient(145deg,rgba(19,30,44,.96),rgba(13,21,32,.96));border:1px solid var(--line);border-radius:20px;box-shadow:var(--shadow)}.login-wrap{min-height:calc(100vh - 150px);display:grid;grid-template-columns:minmax(0,650px) 260px;gap:80px;align-items:center;justify-content:center}.login-card{padding:54px}.eyebrow{color:var(--cyan);font-size:11px;font-weight:750;text-transform:uppercase;letter-spacing:.18em;margin-bottom:10px}.login-card h1,.hero-row h1{font-size:clamp(40px,6vw,68px);line-height:1.02;letter-spacing:-.045em;margin:0}.login-card>p{color:var(--muted);font-size:17px;max-width:540px;margin:24px 0 34px}.login-card label,.dialog-head+label,form>label{display:grid;gap:8px;color:#c6d1dd;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.08em}input{width:100%;color:var(--text);background:#080e17;border:1px solid var(--line);border-radius:10px;padding:12px 14px;outline:none;transition:.2s border,.2s box-shadow}input:focus{border-color:var(--cyan);box-shadow:0 0 0 3px rgba(37,211,200,.1)}.hint,.form-error{font-size:12px!important;margin:10px 0 0!important}.form-error{color:var(--red)!important;min-height:18px}.button{border:1px solid var(--line);border-radius:10px;padding:10px 15px;background:#111b28;color:var(--text);cursor:pointer;font-weight:700;white-space:nowrap;transition:.18s transform,.18s background,.18s border}.button:hover{transform:translateY(-1px);border-color:#49617e}.button:disabled{opacity:.45;cursor:wait;transform:none}.button.primary{border-color:transparent;color:#041413;background:linear-gradient(135deg,var(--cyan),#5fe4b0)}.button.quiet{background:rgba(17,27,40,.65)}.button.danger{color:#ffc7cb;border-color:rgba(255,109,118,.35);background:rgba(255,109,118,.08)}.button.icon{width:41px;height:41px;padding:0;display:grid;place-items:center}.hero-row{display:flex;justify-content:space-between;align-items:flex-end;padding:62px 0 38px}.hero-row h1{font-size:48px}.subtitle,.section-tools p{color:var(--muted);margin:8px 0 0}.actions{display:flex;gap:9px;flex-wrap:wrap;justify-content:flex-end}.stats{display:grid;gap:12px;margin-bottom:44px}.stats article{position:relative;overflow:hidden;padding:22px 24px;background:linear-gradient(145deg,rgba(19,30,44,.9),rgba(13,21,32,.8));border:1px solid var(--line);border-radius:14px}.stats article:after{content:"";position:absolute;width:60px;height:2px;left:24px;bottom:0;background:var(--cyan)}.stats span,.stats small{display:block;color:var(--muted)}.stats span{font-size:11px;text-transform:uppercase;letter-spacing:.12em}.stats strong{display:block;font-size:34px;line-height:1;margin:15px 0 10px}.stats small{font-size:12px}.stats article.error:after{background:var(--red)}.stats article.error strong{color:var(--red)}.tabs{display:flex;gap:28px;border-bottom:1px solid var(--line)}.tabs button{position:relative;border:0;background:transparent;color:var(--muted);padding:0 1px 15px;font-weight:750;cursor:pointer}.tabs button.active{color:var(--text)}.tabs button.active:after{content:"";position:absolute;height:2px;left:0;right:0;bottom:-1px;background:var(--cyan)}.tabs span{font-size:11px;color:var(--muted);margin-left:5px}.section-tools{display:flex;align-items:flex-end;justify-content:space-between;padding:32px 0 20px;gap:20px}.section-tools h2{margin:0;font-size:22px}.section-tools p{font-size:13px}.search{position:relative}.search span{position:absolute;left:13px;top:10px;color:var(--muted)}.search input{width:285px;padding-left:36px}.grant-list{display:grid;gap:10px}.grant-card{background:rgba(14,23,34,.86);border:1px solid var(--line);border-radius:13px;padding:12px 14px;display:grid;grid-template-columns:56px minmax(220px,1.3fr) minmax(180px,.8fr) minmax(170px,.8fr) auto;gap:18px;align-items:center}.grant-card:hover{border-color:#354a63}.grant-poster{width:56px;aspect-ratio:2/3;overflow:hidden;border-radius:8px;background:linear-gradient(145deg,rgba(170,92,195,.48),rgba(0,164,220,.35));box-shadow:0 8px 22px rgba(0,0,0,.25)}.grant-poster img{width:100%;height:100%;object-fit:cover;display:block}.grant-poster-fallback{width:100%;height:100%;display:grid;place-items:center;color:rgba(255,255,255,.78);font-size:18px;font-weight:800}.grant-main{min-width:0}.grant-title{display:flex;align-items:center;gap:9px}.grant-title h3{font-size:15px;line-height:1.3;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin:0}.type{font-size:10px;padding:3px 7px;border:1px solid #38526e;border-radius:99px;color:#a9bfd6;text-transform:uppercase}.meta,.grant-section small{color:var(--muted);font-size:11px}.grant-section strong{display:block;font-size:13px;margin-bottom:4px}.pill-row{display:flex;gap:5px;flex-wrap:wrap}.pill{font-size:10px;border-radius:99px;background:#1a2b3e;color:#bad0e3;padding:3px 7px}.pill.sync-synced{color:#a9f0d0;background:rgba(69,214,154,.1)}.pill.sync-error{color:#ffc0c5;background:rgba(255,109,118,.1)}.pill.sync-pending{color:#ffe0a7;background:rgba(246,185,77,.1)}.pill.sync-orphaned{color:#ffc0c5;background:rgba(255,109,118,.1)}.card-actions{display:flex;gap:7px;justify-content:flex-end}.card-actions .button{font-size:12px;padding:8px 10px}.empty{border:1px dashed var(--line);border-radius:13px;padding:52px;text-align:center;color:var(--muted)}.empty strong{display:block;color:var(--text);font-size:18px;margin-bottom:6px}.group-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}.group-card{background:rgba(14,23,34,.86);border:1px solid var(--line);border-radius:14px;padding:22px}.group-card h3{font-size:17px;margin:0 0 4px}.group-card .mono{color:var(--cyan)}.group-card>p{color:var(--muted);min-height:45px}.group-card footer{display:flex;justify-content:space-between;align-items:center;margin-top:22px}.group-card footer span{color:var(--muted);font-size:12px}.mono{font-family:ui-monospace,SFMono-Regular,monospace;font-size:12px;overflow-wrap:anywhere}dialog{width:min(680px,calc(100% - 30px));max-height:85vh;overflow:auto;color:var(--text);background:#101924;border:1px solid #31445b;border-radius:18px;padding:26px;box-shadow:var(--shadow)}dialog::backdrop{background:rgba(1,5,10,.78);backdrop-filter:blur(5px)}.dialog-head{display:flex;align-items:flex-start;justify-content:space-between;margin-bottom:24px}.dialog-head h2{margin:0;font-size:25px}.dialog-close{font-size:20px}.dialog-actions{display:flex;justify-content:flex-end;gap:9px;margin-top:26px}dialog form{display:grid;gap:18px}fieldset{margin:0;padding:0;border:0}legend{font-size:12px;color:#c6d1dd;font-weight:700;text-transform:uppercase;letter-spacing:.08em;margin-bottom:10px}.check-list{display:grid;grid-template-columns:repeat(2,1fr);gap:7px;max-height:260px;overflow:auto}.check{display:flex;gap:9px;align-items:center;background:#0a111b;border:1px solid var(--line);border-radius:9px;padding:10px 11px;cursor:pointer}.check input{width:auto;accent-color:var(--cyan)}.check span{min-width:0}.check strong,.check small{display:block;overflow:hidden;text-overflow:ellipsis}.check strong{font-size:13px}.check small{font:10px ui-monospace,monospace;color:var(--muted)}.plan-summary{display:grid;grid-template-columns:repeat(3,1fr);gap:9px;margin-bottom:20px}.plan-summary article{background:#0a111b;border:1px solid var(--line);padding:13px;border-radius:10px}.plan-summary span,.plan-summary strong{display:block}.plan-summary span{font-size:10px;color:var(--muted);text-transform:uppercase}.plan-summary strong{margin-top:5px}.plan-item{border-top:1px solid var(--line);padding:15px 0}.plan-item strong,.plan-item span{display:block}.plan-item span{color:var(--muted);font-size:12px}.plan-item .change{color:var(--cyan)}.toast{position:fixed;right:22px;bottom:22px;max-width:380px;padding:13px 17px;border-radius:10px;background:#172434;border:1px solid #38506a;box-shadow:var(--shadow);opacity:0;transform:translateY(12px);pointer-events:none;transition:.2s}.toast.show{opacity:1;transform:none}.toast.error{border-color:rgba(255,109,118,.6);color:#ffc7cb}
.request-list{display:grid;gap:8px}.request-row{display:flex;align-items:center;justify-content:space-between;gap:16px;background:#0a111b;border:1px solid var(--line);border-radius:10px;padding:12px}.request-row strong,.request-row small{display:block}.request-row small{color:var(--muted);font:10px ui-monospace,monospace;margin-top:3px}.credentials{display:grid;grid-template-columns:1fr 1fr;gap:12px}.login-button{width:100%;margin-top:12px;padding:12px}
.grant-tools{display:flex;align-items:center;gap:10px}
dialog select{width:100%;color:var(--text);background:#080e17;border:1px solid var(--line);border-radius:10px;padding:12px 14px;outline:none;font:inherit}dialog select:focus{border-color:var(--brand-blue);box-shadow:0 0 0 3px rgba(0,164,220,.13)}
.catalog-toolbar{display:grid;grid-template-columns:minmax(320px,1fr) repeat(2,minmax(190px,auto));gap:10px;margin-bottom:12px}.catalog-search{display:flex;gap:8px}.catalog-search .search{flex:1}.catalog-toolbar .search input{width:100%}.catalog-toolbar select,.catalog-footer select{color:var(--text);background:#080e17;border:1px solid var(--line);border-radius:10px;padding:11px 13px;outline:none}.selection-bar{display:flex;align-items:center;gap:12px;padding:12px 14px;margin-bottom:12px;background:rgba(16,29,56,.8);border:1px solid var(--line);border-radius:11px}.selection-bar label{display:flex;align-items:center;gap:8px}.selection-bar input,.catalog-check{width:auto;accent-color:var(--brand-blue)}.selection-bar #selection-count{color:var(--muted);margin-right:auto}.catalog-list{display:grid;gap:7px}.catalog-row{display:grid;grid-template-columns:auto 44px minmax(220px,1.4fr) minmax(140px,.7fr) minmax(100px,.5fr);gap:14px;align-items:center;padding:12px 15px;background:linear-gradient(145deg,rgba(16,29,56,.82),rgba(6,14,33,.86));border:1px solid var(--line);border-radius:11px}.catalog-row.selected{border-color:rgba(0,164,220,.65);background:linear-gradient(145deg,rgba(22,47,83,.9),rgba(8,22,47,.92))}.media-glyph{width:40px;height:48px;display:grid;place-items:center;border-radius:7px;color:#d9e9ff;font-weight:800;background:linear-gradient(145deg,var(--brand-purple),var(--brand-blue))}.catalog-title strong,.catalog-title small{display:block}.catalog-title small,.catalog-library,.catalog-year{color:var(--muted);font-size:12px}.catalog-status{justify-self:end}.catalog-footer{display:flex;align-items:center;gap:16px;margin-top:14px;color:var(--muted)}.catalog-footer label{display:flex;align-items:center;gap:9px}.catalog-footer>span{margin-left:auto}.catalog-footer>div{display:flex;gap:8px}
body{background:radial-gradient(circle at 14% 4%,rgba(170,92,195,.2) 0,transparent 30%),radial-gradient(circle at 86% 18%,rgba(0,164,220,.16) 0,transparent 28%),linear-gradient(145deg,#000b25 0%,#050a18 72%)}.ambient-one{background:var(--brand-purple);opacity:.16}.ambient-two{background:var(--brand-blue);opacity:.14}.topbar{border-color:rgba(170,92,195,.22)}.brand-mark{width:42px;height:42px;border:0;border-radius:0;transform:none;display:grid;place-items:center;box-shadow:none}.brand-mark svg{width:42px;height:42px;filter:drop-shadow(0 8px 18px rgba(0,164,220,.22))}.brand strong{font-size:17px;letter-spacing:-.01em}.panel{background:linear-gradient(145deg,rgba(16,29,56,.97),rgba(5,12,31,.98));border-color:rgba(170,92,195,.34)}.login-card{position:relative;overflow:hidden}.login-card:before{content:"";position:absolute;inset:0 0 auto;height:3px;background:linear-gradient(90deg,var(--brand-purple),var(--brand-blue))}.eyebrow{color:#6fdcff}.button.primary{color:#000b25;background:linear-gradient(120deg,var(--brand-purple),var(--brand-blue));box-shadow:0 8px 24px rgba(78,112,219,.2)}.button.primary:hover{border-color:transparent;box-shadow:0 10px 30px rgba(78,112,219,.32)}button:focus-visible,a:focus-visible,input:focus-visible{outline:2px solid var(--brand-blue);outline-offset:3px}input:focus{border-color:var(--brand-blue);box-shadow:0 0 0 3px rgba(0,164,220,.13)}.stats article,.grant-card,.group-card{background:linear-gradient(145deg,rgba(16,29,56,.88),rgba(6,14,33,.9))}.stats article:after,.tabs button.active:after{background:linear-gradient(90deg,var(--brand-purple),var(--brand-blue))}.pill{background:rgba(64,88,137,.24)}dialog{background:linear-gradient(145deg,#101d38,#060e21);border-color:rgba(170,92,195,.38)}
.topbar{height:76px}.topbar-actions{display:flex;align-items:center;gap:16px}.button.compact{padding:7px 11px;font-size:12px}.connection span{width:8px;height:8px}.connection.healthy span{background:var(--green);box-shadow:0 0 0 4px rgba(69,214,154,.12)}.connection.healthy b{color:#bdebd8}.connection.warning span{background:var(--amber);box-shadow:0 0 0 4px rgba(246,185,77,.12)}.connection.warning b{color:#ffe0a7}.connection.disconnected span{background:var(--red);box-shadow:0 0 0 4px rgba(255,109,118,.12)}.connection.disconnected b{color:#ffc7cb}.hero-row{padding:34px 0 24px}.hero-row h1{font-size:36px}.stats{margin-bottom:0}
.stats{grid-template-columns:repeat(3,1fr)}
.recent-head{display:flex;align-items:flex-end;justify-content:space-between;gap:24px;margin:36px 0 16px}.recent-head h2{font-size:22px;margin:0}.recent-head .eyebrow{margin-bottom:5px}.recent-head p{color:var(--muted);font-size:13px;margin:0}.recent-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px}.request-card{min-width:0;overflow:hidden;background:linear-gradient(145deg,rgba(16,29,56,.9),rgba(6,14,33,.94));border:1px solid var(--line);border-radius:14px;transition:transform .2s ease,border-color .2s ease,box-shadow .2s ease}.request-card:hover{transform:translateY(-4px);border-color:rgba(0,164,220,.55);box-shadow:0 18px 40px rgba(0,0,0,.3)}.request-poster{position:relative;aspect-ratio:2/3;overflow:hidden;background:linear-gradient(145deg,rgba(170,92,195,.45),rgba(0,164,220,.32))}.request-poster:after{content:"";position:absolute;inset:45% 0 0;background:linear-gradient(transparent,rgba(4,10,25,.92))}.request-poster img{width:100%;height:100%;object-fit:cover;transition:transform .35s ease}.request-card:hover .request-poster img{transform:scale(1.035)}.request-fallback{height:100%;display:grid;place-items:center;color:rgba(255,255,255,.72);font-size:42px;font-weight:800}.request-badges{position:absolute;z-index:1;inset:10px 10px auto;display:flex;align-items:flex-start;justify-content:space-between;gap:8px}.request-badge{padding:4px 7px;border-radius:99px;background:rgba(0,11,37,.84);backdrop-filter:blur(7px);color:#dce8ff;font-size:9px;font-weight:800;letter-spacing:.07em;text-transform:uppercase}.request-badge.status-available,.request-badge.status-completed{color:#b9f3d9;background:rgba(15,74,60,.88)}.request-badge.status-partially_available,.request-badge.status-pending{color:#ffe0a7;background:rgba(91,61,10,.9)}.request-badge.status-declined,.request-badge.status-failed{color:#ffc7cb;background:rgba(91,25,34,.9)}.request-body{padding:13px 14px 15px}.request-body h3{font-size:14px;line-height:1.3;margin:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.request-meta{display:flex;gap:7px;color:var(--muted);font-size:11px;margin-top:5px}.request-by{display:flex;align-items:center;gap:8px;margin-top:12px;color:#c8d5ea;font-size:11px}.request-avatar{width:24px;height:24px;display:grid;place-items:center;border-radius:50%;background:linear-gradient(135deg,var(--brand-purple),var(--brand-blue));color:white;font-size:10px;font-weight:800}.recent-grid>.empty{grid-column:1/-1}
@media(max-width:900px){.login-wrap{grid-template-columns:1fr}.stats{grid-template-columns:repeat(2,1fr)}.grant-card{grid-template-columns:1fr 1fr}.card-actions{justify-content:flex-start}.group-grid{grid-template-columns:repeat(2,1fr)}.hero-row{align-items:flex-start;gap:24px;flex-direction:column}.actions{justify-content:flex-start}.catalog-toolbar{grid-template-columns:1fr 1fr}.catalog-row{grid-template-columns:auto 40px 1fr auto}.catalog-library{display:none}}
@media(max-width:620px){.shell{width:min(100% - 24px,1180px)}.credentials,.catalog-toolbar{grid-template-columns:1fr}.topbar{height:76px}.login-wrap{min-height:calc(100vh - 90px)}.login-card{padding:28px 22px}.login-card h1{font-size:42px}.hero-row{padding-top:38px}.hero-row h1{font-size:38px}.stats{grid-template-columns:1fr 1fr}.stats article{padding:17px}.stats strong{font-size:28px}.section-tools{align-items:stretch;flex-direction:column}.search input{width:100%}.grant-tools{align-items:stretch;flex-direction:column}.grant-card{grid-template-columns:1fr}.group-grid{grid-template-columns:1fr}.check-list{grid-template-columns:1fr}.plan-summary{grid-template-columns:1fr}.actions .button{flex:1}.actions .icon{flex:0 0 41px}.selection-bar,.catalog-footer{flex-wrap:wrap}.selection-bar #selection-count{width:calc(100% - 30px);margin:0}.catalog-footer>span{order:-1;width:100%;margin:0}.catalog-row{grid-template-columns:auto 36px 1fr}.catalog-year,.catalog-status{display:none}.media-glyph{width:34px;height:42px}}
@media(max-width:620px){.topbar{height:68px}.topbar-actions{gap:9px}.connection b{display:none}.hero-row{padding-top:26px}.hero-row h1{font-size:32px}}
@media(max-width:900px){.stats{grid-template-columns:repeat(3,1fr)}}
@media(max-width:620px){.stats{grid-template-columns:1fr}}
@media(max-width:900px){.recent-grid{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media(max-width:620px){.recent-head{align-items:flex-start;flex-direction:column;gap:4px}.recent-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.request-body{padding:11px}.request-badges{inset:7px 7px auto}.request-badge{font-size:8px}}
.request-card.linked{cursor:pointer}.request-card.linked:focus-visible{border-color:rgba(0,164,220,.7);box-shadow:0 18px 40px rgba(0,0,0,.3);outline:none}.request-card.unlinked{opacity:.72}.request-card.unlinked:hover{transform:none;border-color:var(--line);box-shadow:none}.request-card.unlinked:hover .request-poster img{transform:none}.request-action{display:block;margin-top:11px;color:#70dfff;font-size:10px;font-weight:800;letter-spacing:.06em;text-transform:uppercase}.request-card.unlinked .request-action{color:var(--muted)}
.household-route{margin-top:16px;padding:11px 12px;border:1px solid rgba(0,164,220,.25);border-radius:9px;background:rgba(0,164,220,.07)}.household-route small{display:block;color:var(--muted);font-size:9px;font-weight:800;letter-spacing:.1em;text-transform:uppercase}.household-route a{display:block;margin-top:4px;color:#70dfff;font:11px ui-monospace,SFMono-Regular,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.household-route.unavailable{border-color:var(--line);background:rgba(16,29,56,.45)}
@media(max-width:1100px){.grant-card{grid-template-columns:56px minmax(0,1fr) minmax(0,1fr)}.grant-card>.grant-poster{grid-column:1;grid-row:1}.grant-card>.grant-main{grid-column:2/-1}.grant-card>.grant-owners{grid-column:2}.grant-card>.grant-access{grid-column:3}.grant-card>.card-actions{grid-column:2/-1;justify-content:flex-start}}
@media(max-width:620px){.grant-card{grid-template-columns:48px minmax(0,1fr)}.grant-card>.grant-poster{width:48px}.grant-card>.grant-main{grid-column:2}.grant-card>.grant-owners,.grant-card>.grant-access,.grant-card>.card-actions{grid-column:1/-1}}
.requests-toolbar{display:grid;grid-template-columns:minmax(240px,1fr) repeat(3,minmax(150px,auto));gap:10px;margin-bottom:10px}.requests-toolbar .search input{width:100%}.requests-toolbar select{color:var(--text);background:#080e17;border:1px solid var(--line);border-radius:10px;padding:11px 13px;outline:none}.requests-summary{color:var(--muted);font-size:12px;margin:0 0 10px}.request-rows{display:grid;gap:8px}.request-row{display:grid;grid-template-columns:minmax(220px,1.4fr) minmax(170px,1fr) minmax(150px,.8fr) auto;gap:16px;align-items:center;padding:13px 15px;background:linear-gradient(145deg,rgba(16,29,56,.86),rgba(6,14,33,.9));border:1px solid var(--line);border-radius:12px}.request-row h3{font-size:15px;margin:0 0 3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.request-row .meta{display:block}.request-row .pill.status-requested,.request-row .pill.seerr-pending,.request-row .pill.seerr-approved{color:#ffe0a7;background:rgba(246,185,77,.1)}.request-row .pill.status-ready,.request-row .pill.seerr-completed{color:#a9f0d0;background:rgba(69,214,154,.1)}.request-row .pill.status-failed,.request-row .pill.status-declined,.request-row .pill.seerr-declined,.request-row .pill.seerr-failed,.request-row .pill.held{color:#ffc0c5;background:rgba(255,109,118,.1)}.request-row .card-actions{flex-wrap:wrap}.request-rows>.empty{padding:32px}
@media(max-width:900px){.requests-toolbar{grid-template-columns:1fr 1fr}.request-row{grid-template-columns:1fr 1fr}.request-row .card-actions{grid-column:1/-1;justify-content:flex-start}}
@media(max-width:620px){.requests-toolbar,.request-row{grid-template-columns:1fr}}
/* Layout fixes: nothing wider than the viewport at phone, tablet and desktop widths. */
.tabs{overflow-x:auto;overflow-y:hidden;scrollbar-width:none;-webkit-overflow-scrolling:touch}.tabs::-webkit-scrollbar{display:none}.tabs button{flex:0 0 auto;white-space:nowrap}.tabs button.active:after{bottom:0}
.grant-card .card-actions,.group-card .card-actions{flex-wrap:wrap}.grant-tools .search input{width:320px}
.group-grid{grid-template-columns:repeat(auto-fill,minmax(min(100%,340px),1fr))}.group-card{min-width:0}.group-card footer{flex-wrap:wrap;gap:10px}.group-card footer>span{white-space:nowrap}.group-card .check-list{grid-template-columns:1fr;margin-top:12px}.group-card .check small{font:12px/1.4 Inter,ui-sans-serif,system-ui,sans-serif;white-space:normal;margin-top:2px}
.dialog-head{gap:14px}.dialog-head>div{min-width:0}.dialog-head h2{overflow-wrap:anywhere}.dialog-item{margin:0}.dialog-item strong,.dialog-item span{display:block}.dialog-item span{color:var(--muted)}
.dialog-actions{flex-wrap:wrap;position:sticky;bottom:-26px;z-index:1;margin:26px -26px -26px;padding:14px 26px 26px;background:#09132b;border-top:1px solid rgba(40,56,88,.6)}.dialog-actions .button{white-space:normal}.dialog-actions .dialog-close{font-size:inherit}
.request-list>.request-row{display:flex;padding:12px;background:#0a111b;border-radius:10px}.request-list .request-row>div{min-width:0}.request-list .request-row small{overflow-wrap:anywhere}
.request-rows .request-row small{font-family:inherit;font-size:12px;line-height:1.45;margin-top:2px}
@media(min-width:901px){.request-rows>.request-row{grid-template-columns:minmax(0,1.5fr) minmax(0,1fr) minmax(0,.9fr) 300px}}
@media(max-width:900px){.request-rows>.request-row{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}.request-rows>.request-row>.grant-main{grid-column:1/-1}}
@media(max-width:620px){.request-rows>.request-row{grid-template-columns:minmax(0,1fr)}.tabs{gap:20px}.grant-tools .search input{width:100%}dialog{width:calc(100% - 20px);padding:18px}.dialog-actions{bottom:-18px;margin:22px -18px -18px;padding:12px 18px 18px}.dialog-actions .button{flex:1 1 auto}.connection b{display:block;position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}.connection:after{content:attr(data-short)}.brand small{display:none}.topbar{gap:10px}.topbar-actions{min-width:0}}
@media(max-width:420px){.brand>span:last-child{display:none}}
.version-alert{display:flex;align-items:center;justify-content:space-between;gap:16px;margin:0 0 18px;padding:13px 16px;border:1px solid rgba(255,109,118,.5);border-radius:11px;background:rgba(255,109,118,.09);color:#ffc7cb;font-size:13px}.version-alert strong{display:block;color:#ffdfe1;margin-bottom:3px}.version-alert p{margin:0}.version-alert.confirmed{border-color:rgba(246,185,77,.45);background:rgba(246,185,77,.09);color:#ffe0a7}.version-alert.confirmed strong{color:#ffe9c2}
.notice{margin:0 0 18px;padding:11px 15px;border:1px solid rgba(246,185,77,.45);border-radius:10px;background:rgba(246,185,77,.09);color:#ffe0a7;font-size:13px}
.setup-shell{max-width:820px}.setup-card{padding:30px;margin:24px 0}.setup-card h1{font-size:40px;line-height:1.05;margin:0 0 12px}.setup-card h2{margin:0 0 8px;font-size:22px}.setup-card p{color:var(--muted)}.setup-card code{font:12px ui-monospace,SFMono-Regular,monospace;color:#c6d1dd;overflow-wrap:anywhere}.setup-form{display:grid;gap:14px;max-width:560px}.setup-form label{display:grid;gap:8px;color:#c6d1dd;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.08em}.setup-form label.check{display:flex;text-transform:none;letter-spacing:0}.setup-state{font-size:13px}.setup-state.done{color:var(--green)!important}.setup-summary{margin:28px 0 0;color:var(--muted)}
.address-warning{color:var(--amber);font-size:13px}.household-route .address-warning{color:var(--amber);font-size:11px;text-transform:none}.address-form textarea{width:100%;min-height:96px;color:var(--text);background:#080e17;border:1px solid var(--line);border-radius:10px;padding:12px 14px;font:13px ui-monospace,SFMono-Regular,monospace;resize:vertical}.address-form .legacy{color:var(--muted);font-size:12px}.origin-countries{min-height:28px}.origin-countries .pill{display:inline-flex;align-items:center;gap:4px;font-size:12px;padding:4px 4px 4px 9px}.origin-countries .pill button{border:0;background:transparent;color:inherit;cursor:pointer;padding:0 5px;font-size:14px;line-height:1}.origin-add{display:flex;gap:9px;align-items:flex-end;flex-wrap:wrap}.origin-add label{flex:1 1 220px;display:grid;gap:8px;color:#c6d1dd;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.08em}
@media(max-width:620px){.setup-card{padding:22px 18px}.setup-card h1{font-size:32px}}
.login-wrap{grid-template-columns:minmax(0,600px)}.login-card h1{font-size:clamp(34px,5vw,48px)}
.self-check{padding:24px;margin-top:36px}.self-check h2{margin:0 0 8px;font-size:22px}.self-check>p{color:var(--muted);font-size:13px;margin:0 0 16px}.self-check-results p{margin:12px 0 0;font-size:13px}.self-check-results .self-check-error{color:#ffc7cb}.self-check-detail,.toast-detail{display:block;margin-top:4px;color:var(--muted);font:11px ui-monospace,SFMono-Regular,monospace;overflow-wrap:anywhere}.toast-text{display:block}
.plan-actions{display:block;border-top:1px solid var(--line);margin-top:8px;padding-top:16px}.plan-actions p{margin:0;color:#c6d1dd}.plan-actions .dialog-actions{margin-top:16px}
.card-more{position:relative}.card-more>summary{list-style:none;font-size:12px;padding:8px 10px}.card-more>summary::-webkit-details-marker{display:none}.card-more-menu{position:absolute;right:0;top:calc(100% + 6px);z-index:5;min-width:200px;padding:6px;background:#101d38;border:1px solid var(--line);border-radius:10px;box-shadow:var(--shadow)}.card-more-menu .button{width:100%;text-align:left}
.move-search input{width:100%}.move-results{display:grid;gap:7px;max-height:300px;overflow:auto}.move-results:empty{display:none}
.requests-off{padding:40px 32px}.requests-off span{display:block;max-width:620px;margin:0 auto}
.seerr-defaults{display:flex;align-items:center;justify-content:space-between;gap:20px;flex-wrap:wrap;padding:20px 24px;margin:0 0 18px}.seerr-defaults h3{margin:0 0 4px;font-size:18px}.seerr-defaults p{margin:0;color:var(--muted);font-size:13px;max-width:560px}
.seerr-switches{display:flex;flex-wrap:wrap;gap:10px 22px}.seerr-switches .check{min-width:0}.seerr-switches .check small{font:12px/1.4 Inter,ui-sans-serif,system-ui,sans-serif;white-space:normal;margin-top:2px}.seerr-switches .check.read-only{opacity:.8}
.request-rows>.request-row.seerr-user{grid-template-columns:minmax(0,1fr) auto}.seerr-user .not-in-seerr{justify-self:end}
.deleted-people{margin-top:26px}.deleted-people h3{margin:0 0 4px;font-size:18px}.deleted-people .request-row{grid-template-columns:minmax(0,1fr) auto}.deleted-people strong{overflow-wrap:anywhere}.deleted-people p{color:var(--muted);font-size:13px;margin:0 0 12px}
.group-titles-list{max-height:220px;overflow:auto;margin:0 0 14px;padding-left:20px;overflow-wrap:anywhere}
.link-button{background:none;border:0;padding:0;color:#70dfff;font:inherit;text-decoration:underline;cursor:pointer}
.kids-tabs{display:flex;gap:22px;border-bottom:1px solid var(--line);margin-bottom:6px}.kids-tabs button{position:relative;border:0;background:transparent;color:var(--muted);padding:0 1px 12px;font-weight:750;cursor:pointer}.kids-tabs button.active{color:var(--text)}.kids-tabs button.active:after{content:"";position:absolute;height:2px;left:0;right:0;bottom:-1px;background:var(--cyan)}
.login-confirm{background:#1b1110;border:1px solid var(--line);border-radius:9px;padding:10px 12px;margin:10px 0}
.kids-heading{font-size:14px;margin:18px 0 8px}.kids-list{display:grid;gap:8px}.kids-device{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px;align-items:center;background:#0a111b;border:1px solid var(--line);border-radius:9px;padding:10px 11px}.kids-device strong,.kids-device small{display:block;overflow:hidden;text-overflow:ellipsis}.kids-device small{color:var(--muted);font-size:11px}.kids-device .card-actions{flex-wrap:wrap}.kids-device input{width:180px;padding:8px 10px}
@media(max-width:620px){.request-rows>.request-row.seerr-user{grid-template-columns:minmax(0,1fr)}.seerr-user .not-in-seerr{justify-self:start}}
`;

export const ADMIN_APP_JS = `
(() => {
  'use strict';
  const state = { lastRemovedFormAt: null, deletedPeople: [], jellyfinVersion: null, grants: [], groups: [], users: [], seerrImportAvailable: false, catalog: [], catalogSyncedAt: null, recentRequests: [], recentRequestsUnavailable: false, selectedItems: new Set(), catalogPage: 1, catalogPageSize: 25, activeTab: 'dashboard', appRequests: [], heldTitles: [], requestsLoaded: false, requestsUnavailable: '', requestsOff: false, pendingAction: null, pendingRelease: null, addressGroup: null, originGroup: null, originCountries: [], kidsGroup: null, kids: null, seerrPermissions: null, seerrPermissionsError: '', seerrPermissionsOff: false };
  const byId = (id) => document.getElementById(id);
  // The country filter's picker starts with these when it is turned on (src/origin-filter.ts), and offers these codes.
  const DEFAULT_ORIGIN_COUNTRIES = ${JSON.stringify([...DEFAULT_ALLOWED_ORIGIN_COUNTRIES])};
  const ORIGIN_COUNTRY_CODES = ${JSON.stringify([...ISO_COUNTRY_CODES])};
  // The most countries a household's list may hold, as the server enforces it (MAX_ORIGIN_COUNTRIES).
  const MAX_ORIGIN_COUNTRIES = ${JSON.stringify(MAX_ORIGIN_COUNTRIES)};
  const loginView = byId('login-view');
  const appView = byId('app-view');
  const toastNode = byId('toast');
  const noticeNode = byId('notice');
  // Text for the error codes JellyPass answers with; other errors already carry a sentence.
  const errorText = {
    session_check_unavailable: 'Jellyfin is temporarily unavailable — retrying…',
    jellyfin_unavailable: 'Jellyfin is temporarily unavailable. Try again in a moment.',
    shutting_down: 'JellyPass is restarting. Try again in a moment.',
    unauthorized: 'Your session has ended. Sign in again.',
    invalid_credentials: 'That username or password was not accepted.',
    too_many_login_attempts: 'Too many attempts. Try again later.',
    too_many_requests: 'Too many requests. Try again in a moment.',
    cross_origin_request_refused: 'This request was refused because it did not come from the admin page. Reload the page and try again.',
    unsupported_media_type: 'This request was refused. Reload the page and try again.',
    request_too_large: 'That request is too large.',
    invalid_request: 'That request was not valid.',
    not_found: 'That was not found.',
    item_not_found: 'That item was not found in Jellyfin.',
    requests_not_configured: 'Requests need the household app and Seerr.',
    request_declined: 'That request was declined in Seerr.',
    request_not_pending: 'Only a pending request can be declined.',
    request_not_cancellable: 'Only a pending, approved or failed request can be cancelled.',
    request_granted: 'That title has arrived. Change its access in Grants instead.',
    request_gone: 'Seerr no longer has that request.',
    radarr_removal_not_offered: 'Removing from Radarr is not available for this title.',
    title_not_held: 'That title is no longer held. Change its access in Grants.',
    jellyfin_version_changed: 'Jellyfin now reports another version. Check it again before allowing it.',
    jellyfin_version_unknown: 'JellyPass cannot read the Jellyfin version yet. Try again in a moment.',
    jellyfin_version_supported: 'This Jellyfin version is supported and needs no confirmation.',
    jellyfin_version_not_checked: 'This JellyPass does not check the Jellyfin version.',
    self_check_not_configured: 'The deployment self-check is not available on this JellyPass.',
    setup_required: 'Finish setting up JellyPass first.',
    jellyfin_refused: 'Jellyfin refused this.',
    seerr_not_configured: 'Seerr is not configured in JellyPass.',
    not_in_seerr: 'This user is not in Seerr.',
    seerr_unavailable: 'Seerr could not be reached. Try again in a moment.',
    seerr_refused: 'Seerr refused this. Check that JellyPass has the current Seerr API key.',
    seerr_failed: 'Seerr could not do that right now. Try again in a moment.',
    seerr_unexpected_answer: 'Seerr answered something unexpected. Refresh to see what it has.',
  };
  // An error that is a code (lower case words joined by underscores) rather than a sentence.
  const ERROR_CODE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;
  // An upstream failure passed on as it is, such as "Jellyfin GET /Users/<id>/Items/<id> returned 404: {}".
  const UPSTREAM_ERROR = /^(Jellyfin|Seerr|TMDB)\\b.*\\breturned (\\d{3})/;

  // The sentence shown for an error answer, and the raw code or upstream message as its secondary detail.
  function describeError(status, body) {
    const raw = typeof body.error === 'string' ? body.error : '';
    const known = Object.prototype.hasOwnProperty.call(errorText, raw);
    if (known) return { message: errorText[raw], detail: raw, code: raw };
    if (ERROR_CODE.test(raw)) {
      return { message: status >= 500 ? 'JellyPass could not do that right now. Try again in a moment.' : status === 404 ? 'That is not available on this JellyPass.' : 'JellyPass refused that request.', detail: raw, code: raw };
    }
    const upstream = UPSTREAM_ERROR.exec(raw);
    if (upstream) {
      const service = upstream[1];
      const message = upstream[2] === '404' ? service + ' no longer has what JellyPass asked it for. Sync the library, then try again.' : service + ' could not do that (it answered ' + upstream[2] + '). Try again in a moment.';
      return { message, detail: raw };
    }
    return { message: raw || 'Request failed (' + status + ')' };
  }
  // While Jellyfin cannot answer the server's session check, the server keeps the session and allows another check
  // 30 seconds later: the UI keeps its view and asks again, backing off to two minutes, never while the tab is hidden.
  // Time spent hidden does not count towards the wait: remaining holds what was left of it when the tab was hidden.
  const SESSION_RETRY_FIRST_MS = 30 * 1000;
  const SESSION_RETRY_MAX_MS = 2 * 60 * 1000;
  const sessionRetry = { delay: 0, dueAt: 0, remaining: null, timer: null };
  // Changes when a session ends (sign-out, 401) or starts (sign-in): an answer to a request made before then has no effect.
  let sessionEpoch = 0;
  // The Users tab's Seerr reads and saves are coordinated, so a read never undoes a save on screen. Each read takes a
  // generation and only the latest is shown. A save takes a new one for the listing and for the create-user dialog's
  // defaults hint, so a read sent before the save is dropped. While a save runs, Refresh and every switch are disabled,
  // and a listing or hint read asked for meanwhile waits until it ends. A session change resets all of it.
  const seerrSync = { read: 0, loading: false, saving: false, refreshQueued: false, hint: 0 };
  const heroCopy = {
    dashboard: ['Jellyfin access', 'JellyPass dashboard', 'Monitor library access, audiences, and synchronization health.'],
    library: ['Jellyfin library', 'Your media library', 'Browse synchronized movies and series, then assign access in bulk.'],
    grants: ['Access policies', 'Access grants', 'Review protected titles, request owners, and applied Jellyfin policies.'],
    groups: ['Shared audiences', 'Access groups', 'Organize Jellyfin users into reusable library-access audiences.'],
    requests: ['Household app', 'Requests', 'Approve, decline or cancel what households asked for, and release held titles.'],
    users: ['Seerr permissions', 'Users', 'Choose who may request in Seerr and whose requests are approved at once.'],
  };

  function scrollToTop() {
    window.scrollTo(0, 0);
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
  }
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  window.addEventListener('pageshow', scrollToTop);
  window.addEventListener('load', scrollToTop);

  function node(tag, options, children) {
    const element = document.createElement(tag);
    if (options) Object.entries(options).forEach(([key, value]) => {
      if (key === 'class') element.className = value;
      else if (key === 'text') element.textContent = value;
      else if (key.startsWith('data-') || key.startsWith('aria-')) element.setAttribute(key, value);
      else element[key] = value;
    });
    (children || []).forEach((child) => element.append(child));
    return element;
  }

  async function api(path, options) {
    const config = options || {};
    const headers = new Headers(config.headers || {});
    if (config.body) headers.set('Content-Type', 'application/json');
    const epoch = sessionEpoch;
    let response;
    let text;
    try {
      response = await fetch(path, Object.assign({}, config, { headers }));
      text = await response.text();
    } catch (error) {
      // A request that failed after its session ended is as stale as one that was answered.
      assertSession(epoch);
      throw error;
    }
    assertSession(epoch);
    let body = {};
    try { body = text ? JSON.parse(text) : {}; } catch { body = { error: text }; }
    if (!response.ok) {
      // A session that ended at the server (signed out elsewhere, or the administrator was demoted or disabled).
      if (response.status === 401 && path.indexOf('/auth/') !== 0) setConnected(false);
      if (response.status === 503 && body.error === 'session_check_unavailable') sessionUnavailable();
      const described = describeError(response.status, body);
      const error = new Error(described.message);
      error.code = body.code || described.code;
      error.detail = described.detail;
      error.status = response.status;
      error.body = body;
      throw error;
    }
    // A successful answer means the session passed its check again.
    if (!noticeNode.hidden) sessionAvailable();
    return body;
  }

  // Thrown for an answer that arrived after its session ended or another began: callers show nothing for it.
  function staleAnswer() {
    const error = new Error('The session changed while this request was answered');
    error.stale = true;
    return error;
  }

  // Throws a stale answer when the session ended or another began since epoch was read: every view or state change that
  // follows an await checks this first, so only the session that asked is changed by the answer.
  function assertSession(epoch) {
    if (epoch !== sessionEpoch) throw staleAnswer();
  }

  async function load() {
    const epoch = sessionEpoch;
    // Recent requests are optional: a failure to load them shows an empty widget, but an ended session is not one.
    const recent = api('/v1/requests/recent').catch((error) => {
      if (error.stale || error.status === 401) throw error;
      return { requests: [], unavailable: true };
    });
    // The version check is optional too: a JellyPass without it answers 404, and the readout stays hidden.
    const version = api('/v1/jellyfin/version').catch((error) => {
      if (error.stale || error.status === 401) throw error;
      return null;
    });
    // Nor does the list of deleted accounts hold up the page: without an answer it is not shown.
    const people = api('/v1/people').catch((error) => {
      if (error.stale || error.status === 401) throw error;
      return { people: [] };
    });
    const results = await Promise.all([api('/v1/grants'), api('/v1/groups'), api('/v1/users'), api('/v1/library'), recent, version, api('/v1/webhooks/status'), people]);
    assertSession(epoch);
    state.jellyfinVersion = results[5];
    state.lastRemovedFormAt = results[6].lastRemovedFormAt;
    state.deletedPeople = results[7].people;
    state.grants = results[0].grants;
    state.groups = results[1].groups;
    state.users = results[2].users;
    state.seerrImportAvailable = results[2].jellyseerrImportAvailable === true;
    state.catalog = results[3].items;
    state.catalogSyncedAt = results[3].lastSyncedAt || null;
    state.recentRequests = results[4].requests || [];
    state.recentRequestsUnavailable = results[4].unavailable === true;
    const catalogIds = new Set(state.catalog.map((item) => item.id.toLowerCase()));
    state.selectedItems.forEach((id) => { if (!catalogIds.has(id.toLowerCase())) state.selectedItems.delete(id); });
    render();
    scrollToTop();
  }

  function render() {
    const active = state.grants.filter((grant) => grant.active);
    const owners = new Set(active.flatMap((grant) => grant.owners));
    const attention = active.filter((grant) => grant.sync.state !== 'synced').length;
    byId('stat-grants').textContent = String(active.length);
    byId('stat-owners').textContent = String(owners.size);
    byId('stat-groups').textContent = String(state.groups.length);
    updateHealth(attention);
    byId('grant-count').textContent = String(state.grants.length);
    byId('group-count').textContent = String(state.groups.length);
    byId('library-count').textContent = String(state.catalog.length);
    renderGrants();
    renderGroups();
    renderDeletedPeople();
    renderCatalog();
    renderRecentRequests();
    renderJellyfinVersion();
  }

  // Shown only for a version outside the supported releases, or one that cannot be read: supported versions show nothing.
  function renderJellyfinVersion() {
    const status = state.jellyfinVersion;
    const panel = byId('jellyfin-version');
    const button = byId('jellyfin-version-confirm');
    const releases = status ? status.supportedReleases.map((release) => release + '.x').join(' and ') : '';
    panel.hidden = true;
    button.hidden = true;
    panel.classList.remove('confirmed');
    if (!status || status.supported === true) return;
    panel.hidden = false;
    // Household hosts refuse (503) a version that is neither supported nor allowed: JellyPass 4 always enforces it.
    if (status.version === null) {
      byId('jellyfin-version-title').textContent = 'Household hosts are paused: the Jellyfin version cannot be read';
      byId('jellyfin-version-text').textContent = 'JellyPass checks the Jellyfin version before household hosts serve, and keeps trying. ' + (status.error ? 'Last error: ' + status.error : '');
      return;
    }
    if (status.confirmation === 'confirmed') {
      panel.classList.add('confirmed');
      byId('jellyfin-version-title').textContent = 'Jellyfin ' + status.version + ' is not a tested version';
      byId('jellyfin-version-text').textContent = 'Household hosts serve on it because ' + (status.confirmedVersion === status.version ? 'an administrator allowed it' : 'JELLYFIN_UNTESTED_VERSION_OK names it') + '. JellyPass is tested with Jellyfin ' + releases + '.';
      if (status.confirmedVersion === status.version) {
        button.textContent = 'Withdraw';
        button.dataset.action = 'withdraw';
        button.hidden = false;
      }
      return;
    }
    byId('jellyfin-version-title').textContent = 'Household hosts are paused: Jellyfin ' + status.version + ' is not a tested version';
    byId('jellyfin-version-text').textContent = 'JellyPass is tested with Jellyfin ' + releases + '. Household hosts answer 503 until you allow this exact version; the household privacy checks were not tested against it.';
    button.textContent = 'Allow Jellyfin ' + status.version;
    button.dataset.action = 'confirm';
    button.hidden = false;
  }

  function renderRecentRequests() {
    const container = byId('recent-requests');
    if (!state.recentRequests.length) {
      container.replaceChildren(node('div', { class: 'empty' }, [
        node('strong', { text: state.recentRequestsUnavailable ? 'Activity unavailable' : 'No Seerr activity yet' }),
        node('span', { text: state.recentRequestsUnavailable ? 'JellyPass could not load recent Seerr activity right now.' : 'Seerr requests appear here once their title is in the synchronized Jellyfin library.' }),
      ]));
      return;
    }
    container.replaceChildren(...state.recentRequests.map((request) => {
      const poster = node('div', { class: 'request-poster' });
      if (request.posterPath) {
        const image = node('img', { alt: request.title + ' poster', loading: 'lazy', src: '/v1/requests/poster?path=' + encodeURIComponent(request.posterPath) });
        image.addEventListener('error', () => image.replaceWith(node('div', { class: 'request-fallback', text: request.mediaType === 'movie' ? 'M' : 'TV' })));
        poster.append(image);
      } else poster.append(node('div', { class: 'request-fallback', text: request.mediaType === 'movie' ? 'M' : 'TV' }));
      const status = request.mediaStatus === 'available' || request.mediaStatus === 'partially_available' || request.mediaStatus === 'processing'
        ? request.mediaStatus
        : request.requestStatus;
      const statusLabel = status.replaceAll('_', ' ');
      poster.append(node('div', { class: 'request-badges' }, [
        node('span', { class: 'request-badge', text: request.mediaType === 'movie' ? 'Movie' : 'Series' }),
        node('span', { class: 'request-badge status-' + status, text: statusLabel }),
      ]));
      const mediaMeta = [request.year ? String(request.year) : '', request.seasonCount ? request.seasonCount + ' season' + (request.seasonCount === 1 ? '' : 's') : ''].filter(Boolean);
      const requestedAt = new Date(request.createdAt);
      const catalogItem = request.jellyfinItemId && state.catalog.find((item) => item.id.toLowerCase() === request.jellyfinItemId.toLowerCase());
      const linked = Boolean(catalogItem);
      const card = node('article', { class: 'request-card ' + (linked ? 'linked' : 'unlinked') }, [poster, node('div', { class: 'request-body' }, [
        node('h3', { text: request.title, title: request.title }),
        node('div', { class: 'request-meta' }, [node('span', { text: mediaMeta.join(' · ') || (request.mediaType === 'movie' ? 'Movie' : 'Series') }), node('span', { text: '· ' + relativeTime(requestedAt) , title: requestedAt.toLocaleString() })]),
        node('div', { class: 'request-by' }, [node('span', { class: 'request-avatar', text: request.requestedBy.slice(0, 1).toUpperCase() }), node('span', { text: 'Requested by ' + request.requestedBy })]),
        node('span', { class: 'request-action', text: linked ? 'Edit library access →' : 'Waiting for Jellyfin' }),
      ])]);
      if (linked) {
        card.tabIndex = 0;
        card.setAttribute('role', 'button');
        card.setAttribute('aria-label', 'Edit library access for ' + request.title);
        card.addEventListener('click', () => editRecentRequest(request));
        card.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            editRecentRequest(request);
          }
        });
      } else {
        card.setAttribute('aria-disabled', 'true');
        card.setAttribute('title', 'This request is not linked to the synchronized Jellyfin library yet');
      }
      return card;
    }));
  }

  function editRecentRequest(request) {
    const item = request.jellyfinItemId && state.catalog.find((entry) => entry.id.toLowerCase() === request.jellyfinItemId.toLowerCase());
    if (!item) {
      toast('This request is not linked to a synchronized Jellyfin item yet', true);
      return;
    }
    activateTab('library');
    byId('library-filter').value = item.name;
    byId('library-name-filter').value = item.libraryId;
    byId('library-sort').value = 'title-asc';
    state.catalogPage = 1;
    state.selectedItems.clear();
    state.selectedItems.add(item.id);
    renderCatalog();
    openBulkAccess();
  }

  function relativeTime(date) {
    const seconds = Math.round((date.getTime() - Date.now()) / 1000);
    const formatter = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
    if (Math.abs(seconds) < 3600) return formatter.format(Math.round(seconds / 60), 'minute');
    if (Math.abs(seconds) < 86400) return formatter.format(Math.round(seconds / 3600), 'hour');
    if (Math.abs(seconds) < 2592000) return formatter.format(Math.round(seconds / 86400), 'day');
    return formatter.format(Math.round(seconds / 2592000), 'month');
  }

  function filteredCatalog() {
    const query = byId('library-filter').value.trim().toLowerCase();
    const libraryId = byId('library-name-filter').value;
    const sort = byId('library-sort').value;
    const items = state.catalog.filter((item) =>
      (!query || item.name.toLowerCase().includes(query) || String(item.productionYear || '').includes(query)) &&
      (!libraryId || item.libraryId === libraryId)
    );
    const titleOrder = (left, right) => left.name.localeCompare(right.name, undefined, { numeric: true });
    const time = (value) => value ? Date.parse(value) || 0 : 0;
    items.sort((left, right) => {
      if (sort === 'title-desc') return -titleOrder(left, right);
      if (sort === 'date-desc') return time(right.dateCreated) - time(left.dateCreated) || titleOrder(left, right);
      if (sort === 'date-asc') return (time(left.dateCreated) || Number.MAX_SAFE_INTEGER) - (time(right.dateCreated) || Number.MAX_SAFE_INTEGER) || titleOrder(left, right);
      if (sort === 'year-desc') return (right.productionYear || 0) - (left.productionYear || 0) || titleOrder(left, right);
      if (sort === 'year-asc') return (left.productionYear || 9999) - (right.productionYear || 9999) || titleOrder(left, right);
      if (sort === 'access-desc') return time(right.managedAt) - time(left.managedAt) || titleOrder(left, right);
      if (sort === 'managed-first') return Number(right.managed) - Number(left.managed) || titleOrder(left, right);
      if (sort === 'unmanaged-first') return Number(left.managed) - Number(right.managed) || titleOrder(left, right);
      return titleOrder(left, right);
    });
    return items;
  }

  function renderCatalog() {
    byId('library-sync-status').textContent = state.catalogSyncedAt
      ? state.catalog.length + ' movies and series · synced ' + new Date(state.catalogSyncedAt).toLocaleString()
      : 'Not synchronized yet';
    const librarySelect = byId('library-name-filter');
    const selectedLibrary = librarySelect.value;
    const libraries = [...new Map(state.catalog.map((item) => [item.libraryId, item.libraryName])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
    librarySelect.replaceChildren(node('option', { value: '', text: 'All Jellyfin libraries' }));
    libraries.forEach(([id, name]) => librarySelect.append(node('option', { value: id, text: name })));
    librarySelect.value = libraries.some(([id]) => id === selectedLibrary) ? selectedLibrary : '';
    const filtered = filteredCatalog();
    const pageCount = Math.max(1, Math.ceil(filtered.length / state.catalogPageSize));
    state.catalogPage = Math.min(Math.max(1, state.catalogPage), pageCount);
    const start = (state.catalogPage - 1) * state.catalogPageSize;
    const visible = filtered.slice(start, start + state.catalogPageSize);
    const list = byId('catalog-list');
    list.replaceChildren();
    if (!state.catalog.length) {
      list.append(node('div', { class: 'empty' }, [node('strong', { text: 'Library catalog is empty' }), node('span', { text: 'Sync with Jellyfin to browse and assign media in bulk.' })]));
    } else if (!filtered.length) {
      list.append(node('div', { class: 'empty' }, [node('strong', { text: 'No matching media' }), node('span', { text: 'Try another title or year.' })]));
    } else {
      const sortingByDateAdded = ['date-desc', 'date-asc'].includes(byId('library-sort').value);
      visible.forEach((item) => {
        const checked = state.selectedItems.has(item.id);
        const checkbox = node('input', { class: 'catalog-check', type: 'checkbox', checked, ariaLabel: 'Select ' + item.name });
        checkbox.addEventListener('change', () => {
          if (checkbox.checked) state.selectedItems.add(item.id); else state.selectedItems.delete(item.id);
          renderCatalog();
        });
        const row = node('article', { class: 'catalog-row' + (checked ? ' selected' : '') }, [
          checkbox,
          node('div', { class: 'media-glyph', text: item.mediaType === 'series' ? 'S' : 'M' }),
          node('div', { class: 'catalog-title' }, [node('strong', { text: item.name, title: item.id }), node('small', { text: item.mediaType + (sortingByDateAdded && item.dateCreated ? ' · Added ' + shortDate(item.dateCreated) : item.productionYear ? ' · ' + item.productionYear : '') })]),
          node('div', { class: 'catalog-library', text: item.libraryName }),
          node('div', { class: 'catalog-status' }, [node('span', { class: 'pill ' + (item.managed ? 'sync-synced' : ''), text: item.managed ? 'Protected' : 'Unmanaged' })]),
        ]);
        list.append(row);
      });
    }
    byId('select-visible').checked = visible.length > 0 && visible.every((item) => state.selectedItems.has(item.id));
    byId('select-visible').indeterminate = visible.some((item) => state.selectedItems.has(item.id)) && !byId('select-visible').checked;
    byId('selection-count').textContent = state.selectedItems.size + ' selected';
    byId('bulk-access').disabled = state.selectedItems.size === 0;
    byId('clear-library-search').disabled = !byId('library-filter').value && !byId('library-name-filter').value;
    byId('library-page-size').value = String(state.catalogPageSize);
    byId('library-page-info').textContent = 'Page ' + state.catalogPage + ' of ' + pageCount + ' · ' + filtered.length + ' result' + (filtered.length === 1 ? '' : 's');
    byId('library-previous').disabled = state.catalogPage <= 1;
    byId('library-next').disabled = state.catalogPage >= pageCount;
  }

  function shortDate(value) {
    if (!value) return '';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '' : new Intl.DateTimeFormat(undefined, { dateStyle: 'short' }).format(date);
  }

  function userName(id) {
    const user = state.users.find((entry) => entry.id.toLowerCase() === String(id).toLowerCase());
    return user ? user.name : id || 'Unknown requester';
  }

  function catalogItem(itemId) {
    return state.catalog.find((item) => item.id.toLowerCase() === String(itemId).toLowerCase());
  }

  function renderGrants() {
    const query = byId('grant-search').value.trim().toLowerCase();
    const list = byId('grants-list');
    const grants = state.grants.filter((grant) => {
      const item = catalogItem(grant.itemId);
      return JSON.stringify(grant).toLowerCase().includes(query)
        || (item && item.name.toLowerCase().includes(query))
        || grant.owners.some((id) => userName(id).toLowerCase().includes(query));
    });
    list.replaceChildren();
    if (!grants.length) {
      list.append(node('div', { class: 'empty' }, [node('strong', { text: query ? 'No matching grants' : 'No protected titles yet' }), node('span', { text: query ? 'Try a different search.' : 'New Seerr requests will appear here after their media becomes available.' })]));
      return;
    }
    // By title: a grant's stored updatedAt is rewritten whenever a group it names is saved (its owners are resolved
    // again), so it says little about the grant itself and is not shown.
    const titleOf = (grant) => { const item = catalogItem(grant.itemId); return item ? item.name : grant.itemId; };
    grants.sort((a, b) => titleOf(a).localeCompare(titleOf(b), undefined, { numeric: true }) || a.itemId.localeCompare(b.itemId)).forEach((grant) => {
      const item = catalogItem(grant.itemId);
      const displayTitle = titleOf(grant);
      const poster = node('div', { class: 'grant-poster' });
      if (item) {
        const image = node('img', { alt: displayTitle + ' poster', loading: 'lazy', src: '/v1/library/poster?itemId=' + encodeURIComponent(grant.itemId) });
        image.addEventListener('error', () => image.replaceWith(node('div', { class: 'grant-poster-fallback', text: grant.mediaType === 'tv' || grant.mediaType === 'series' ? 'TV' : 'M' })));
        poster.append(image);
      } else poster.append(node('div', { class: 'grant-poster-fallback', text: grant.mediaType === 'tv' || grant.mediaType === 'series' ? 'TV' : 'M' }));
      const ownerPills = grant.owners.slice(0, 3).map((id) => node('span', { class: 'pill', text: userName(id) }));
      if (grant.owners.length > 3) ownerPills.push(node('span', { class: 'pill', text: '+' + (grant.owners.length - 3) }));
      const groupNames = grant.groupIds.map((id) => (state.groups.find((group) => group.id === id) || { name: id }).name);
      const title = node('div', { class: 'grant-title' }, [node('h3', item ? { text: displayTitle, title: displayTitle } : { class: 'mono', text: displayTitle, title: displayTitle }), node('span', { class: 'type', text: grant.mediaType || (item && item.mediaType) || 'media' })]);
      const requestCount = Object.keys(grant.requests).length;
      const manualCount = (grant.manualUserIds || []).length;
      const sourceText = requestCount + ' request grant' + (requestCount === 1 ? '' : 's') + (manualCount ? ' · ' + manualCount + ' manual' : '');
      const main = node('div', { class: 'grant-main' }, [title].concat(item ? [node('div', { class: 'meta mono', text: grant.itemId })] : [], [node('div', { class: 'meta', text: sourceText })]));
      const ownerSection = node('div', { class: 'grant-section grant-owners' }, [node('strong', { text: 'Access owners' }), node('div', { class: 'pill-row' }, ownerPills.length ? ownerPills : [node('span', { class: 'meta', text: 'No direct owners' })])]);
      const accessSection = node('div', { class: 'grant-section grant-access' }, [node('strong', { text: groupNames.length ? groupNames.join(', ') : grant.keptRestricted && !requestCount ? 'Nobody but Jellyfin administrators' : 'Direct requests only' }), node('div', { class: 'pill-row' }, [node('span', { class: 'pill sync-' + grant.sync.state, text: grant.sync.state })].concat(grant.keptRestricted ? [node('span', { class: 'pill held', text: 'kept restricted', title: keptText(grant) })] : [], grant.remap && grant.remap.sourceReappeared ? [node('span', { class: 'pill sync-orphaned', text: 'source reappeared', title: 'This item exists again in Jellyfin after its grant was moved to ' + grant.remap.sourceReappeared.movedTo.join(', ') + '. Its restrictions were kept; revoke the grant explicitly if it is no longer needed.' })] : [], [node('span', { class: 'meta', text: groupNames.length + ' shared group' + (groupNames.length === 1 ? '' : 's') })]))].concat(missingOwnersNote(grant.missingOwners)));
      const planButton = node('button', { class: 'button quiet', text: 'Plan' });
      planButton.addEventListener('click', () => showGrantPlan(grant));
      const accessButton = node('button', { class: 'button quiet', text: 'Access' });
      accessButton.addEventListener('click', () => openAccess(grant));
      const requestsButton = node('button', { class: 'button quiet', text: 'Request grants', title: 'Seerr requests that give their requester access to this title' });
      requestsButton.addEventListener('click', () => openRequests(grant));
      // Maintenance, rarely needed: behind More.
      const more = node('details', { class: 'card-more' });
      const moveButton = node('button', { class: 'button quiet', type: 'button', text: 'Move to another item…', title: 'Move this grant to another Jellyfin item, for example after a title was re-imported under a new ID' });
      moveButton.addEventListener('click', () => { more.open = false; openMove(grant); });
      const summaryNode = node('summary', { class: 'button quiet', text: 'More' });
      summaryNode.setAttribute('aria-label', 'More actions for ' + displayTitle);
      more.append(summaryNode, node('div', { class: 'card-more-menu' }, [moveButton]));
      const actions = node('div', { class: 'card-actions' }, [planButton, requestsButton, accessButton, more]);
      list.append(node('article', { class: 'grant-card' }, [poster, main, ownerSection, accessSection, actions]));
    });
  }

  // The warning for owners whose Jellyfin account was deleted (missingOwners of a grant or plan): none for nobody.
  function missingOwnersNote(ids) {
    return (ids || []).length ? [node('p', { class: 'hint missing-owners', text: '⚠ No longer in Jellyfin: ' + ids.join(', ') + '. The title stays restricted to its remaining owners, or to nobody if none is left.' })] : [];
  }

  // A household's members Jellyfin no longer lists. An empty user list says nothing about them.
  function missingMembers(group) {
    const known = new Set(state.users.map((user) => user.id.toLowerCase()));
    return known.size ? group.userIds.filter((id) => !known.has(id.toLowerCase())) : [];
  }

  // The accounts Jellyfin no longer has that JellyPass keeps records of (GET /v1/people). It never kept their names.
  function renderDeletedPeople() {
    const counted = (count, what) => count + ' ' + what + (count === 1 ? '' : 's');
    byId('deleted-people').hidden = !state.deletedPeople.length;
    byId('deleted-people-list').replaceChildren(...state.deletedPeople.map((person) => {
      const forget = node('button', { class: 'button danger', type: 'button', text: 'Forget…' });
      forget.setAttribute('aria-label', 'Forget ' + person.userId);
      forget.addEventListener('click', () => forgetPerson(person));
      const names = person.groupIds.map((id) => (state.groups.find((group) => group.id === id) || { name: id }).name);
      return node('div', { class: 'request-row' }, [node('div', {}, [node('strong', { class: 'mono', text: person.userId }), node('small', { text: [names.join(', ') || 'In no group', counted(person.titles, 'title'), counted(person.requests, 'household request')].join(' · ') })]), forget]);
    }));
  }

  function renderGroups() {
    const list = byId('groups-list');
    list.replaceChildren();
    if (!state.groups.length) {
      list.append(node('div', { class: 'empty' }, [node('strong', { text: 'No access groups yet' }), node('span', { text: 'Create a household or shared audience to grant several users access together.' })]));
      return;
    }
    state.groups.forEach((group) => {
      const addUser = node('button', { class: 'button quiet', text: 'Add user' });
      addUser.addEventListener('click', () => openCreateUser(group.id));
      const edit = node('button', { class: 'button quiet', text: 'Edit' });
      edit.addEventListener('click', () => openGroup(group));
      const remove = node('button', { class: 'button danger', text: 'Delete' });
      remove.addEventListener('click', () => deleteGroup(group));
      const kidsRestrictions = node('button', { class: 'button quiet', text: 'Kids restrictions…' });
      kidsRestrictions.addEventListener('click', () => openKidsRestrictions(group));
      const editAddresses = node('button', { class: 'button quiet', text: 'Addresses' });
      editAddresses.addEventListener('click', () => openAddresses(group));
      // Kids mode (only from a JellyPass that has it, which lists each group's kids summary).
      const kidsButton = group.kids ? node('button', { class: 'button quiet', text: 'Kids mode…' }) : null;
      if (kidsButton) kidsButton.addEventListener('click', () => openKids(group));
      // Household sign-in (only from a JellyPass that has it, which lists each group's summary).
      const loginButton = group.householdLogin ? node('button', { class: 'button quiet', text: group.householdLogin.required ? 'Household sign-in · on' : 'Household sign-in…' }) : null;
      if (loginButton) loginButton.addEventListener('click', () => openLogin(group));
      // Every address the household is reached at, the canonical one first (GET /v1/groups householdAddresses).
      const addresses = group.householdAddresses && group.householdAddresses.length ? group.householdAddresses : group.householdUrl ? [group.householdUrl] : [];
      const route = addresses.length
        ? node('div', { class: 'household-route' }, [node('small', { text: addresses.length === 1 ? 'Household address' : 'Household addresses' })].concat(addresses.map((address) => node('div', {}, [node('a', { text: address, href: address, target: '_blank', rel: 'noreferrer' })].concat(isHttpAddress(address) ? [node('small', { class: 'address-warning', text: '⚠ HTTP · mobile app unavailable', title: 'The JellyPass mobile app only connects over HTTPS, so members cannot sign in to the app with this address.' })] : [])))))
        : node('div', { class: 'household-route unavailable' }, [node('small', { text: 'Household address' }), node('span', { class: 'meta', text: 'No address yet: add one with Addresses.' })]);
      const switches = node('div', { class: 'check-list' });
      [['appEnabled', 'Mobile app access'], ['tvAddonEnabled', 'TV add-on injection']].forEach(([key, label]) => {
        const input = node('input', { type: 'checkbox' });
        input.dataset.feature = key;
        input.setAttribute('role', 'switch');
        input.setAttribute('aria-label', label);
        input.checked = group[key] === true;
        // Set in the environment (the deprecated TV_ADDON_HOUSEHOLDS), which wins over the switch until it is removed.
        const lockedBy = key === 'tvAddonEnabled' && group.tvAddonLockedBy && group.tvAddonLockedBy.length ? group.tvAddonLockedBy : null;
        const lockedText = lockedBy ? 'Set in the environment (' + lockedBy.join(', ') + '), which wins over this switch.' : '';
        input.dataset.locked = lockedBy ? 'true' : '';
        input.disabled = Boolean(lockedBy);
        if (lockedBy) input.title = lockedText;
        input.addEventListener('change', async () => {
          switches.querySelectorAll('input').forEach((control) => { control.disabled = true; });
          try {
            const features = { [key]: input.checked };
            const result = await api('/v1/groups/' + encodeURIComponent(group.id) + '/features', { method: 'PUT', body: JSON.stringify(features) });
            Object.assign(group, result.group);
            switches.querySelectorAll('input').forEach((control) => { control.checked = group[control.dataset.feature] === true; });
          } catch (error) { input.checked = group[key] === true; if (!error.stale) toast(error.message, true, error.detail); }
          finally { switches.querySelectorAll('input').forEach((control) => { control.disabled = control.dataset.locked === 'true'; }); }
        });
        switches.append(node('label', lockedBy ? { class: 'check', title: lockedText } : { class: 'check' }, [input, node('span', {}, [node('strong', { text: label })].concat(lockedBy ? [node('small', { class: 'meta', text: lockedText })] : []))]));
      });
      const missing = missingMembers(group);
      if (group.kids) switches.append(kidsSwitch(group));
      if (Array.isArray(group.originCountries)) switches.append(originSwitch(group));
      list.append(node('article', { class: 'group-card' }, [node('div', { class: 'mono', text: group.id }), node('h3', { text: group.name }), node('p', { text: group.userIds.map(userName).join(', ') || 'No users in this group' })].concat(missing.length ? [node('p', { class: 'hint missing-owners', text: '⚠ No longer in Jellyfin: ' + missing.join(', ') + '. This group’s titles stay restricted to its other members. Edit and save the group to take the deleted account' + (missing.length === 1 ? '' : 's') + ' off it.' })] : [], [route, switches, node('footer', {}, [node('span', { text: group.userIds.length + ' member' + (group.userIds.length === 1 ? '' : 's') }), node('div', { class: 'card-actions' }, [addUser, editAddresses, kidsRestrictions].concat(kidsButton ? [kidsButton] : [], loginButton ? [loginButton] : [], [edit, remove]))])])));
    });
  }

  // The country filter for Discover rows: PUT /v1/groups/<id>/origin-filter with the allowed countries, or none for off.
  function countryName(code) {
    try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(code) || code; } catch { return code; }
  }

  function originSummary(countries) {
    return countries.length ? countries.join(', ') : 'Off · Discover rows show titles from every country';
  }

  function originSwitch(group) {
    const input = node('input', { type: 'checkbox' });
    input.setAttribute('role', 'switch');
    input.setAttribute('aria-label', 'Country filter');
    input.checked = group.originCountries.length > 0;
    const edit = node('button', { type: 'button', class: 'button quiet compact', text: 'Countries…' });
    edit.dataset.origin = 'edit';
    edit.hidden = !input.checked;
    edit.addEventListener('click', (event) => { event.preventDefault(); openOrigin(group); });
    input.addEventListener('change', async () => {
      if (input.checked) {
        // Turned on in the dialog, once countries are saved; until then the switch shows what is saved.
        input.checked = group.originCountries.length > 0;
        openOrigin(group);
        return;
      }
      input.disabled = true;
      try {
        await saveOriginCountries(group, []);
        toast('Country filter off');
      } catch (error) { input.checked = group.originCountries.length > 0; if (!error.stale) toast(error.message, true, error.detail); }
      finally { input.disabled = false; }
    });
    return node('label', { class: 'check' }, [input, node('span', {}, [node('strong', { text: 'Country filter' }), node('small', { class: 'meta', text: originSummary(group.originCountries) })]), edit]);
  }

  async function saveOriginCountries(group, countries) {
    const result = await api('/v1/groups/' + encodeURIComponent(group.id) + '/origin-filter', { method: 'PUT', body: JSON.stringify({ countries }) });
    group.originCountries = result.originCountries;
    renderGroups();
    return result;
  }

  function openOrigin(group) {
    state.originGroup = group.id;
    // Off: the picker starts with the default list, which the administrator can change before saving.
    state.originCountries = group.originCountries.length ? group.originCountries.slice() : DEFAULT_ORIGIN_COUNTRIES.slice();
    byId('origin-title').textContent = group.name + ' · Country filter';
    byId('origin-off').hidden = group.originCountries.length === 0;
    byId('origin-save').textContent = group.originCountries.length ? 'Save countries' : 'Turn filter on';
    byId('origin-add-input').value = '';
    byId('origin-error').textContent = '';
    const list = byId('origin-country-list');
    if (!list.children.length) list.replaceChildren(...ORIGIN_COUNTRY_CODES.map((code) => node('option', { value: countryName(code) + ' (' + code + ')' })));
    renderOriginCountries();
    byId('origin-dialog').showModal();
  }

  function renderOriginCountries() {
    const container = byId('origin-countries');
    container.replaceChildren();
    if (!state.originCountries.length) { container.append(node('span', { class: 'meta', text: 'No countries yet: add at least one.' })); return; }
    state.originCountries.forEach((code) => {
      const remove = node('button', { type: 'button', text: '×', 'aria-label': 'Remove ' + countryName(code) });
      remove.addEventListener('click', () => { state.originCountries = state.originCountries.filter((entry) => entry !== code); renderOriginCountries(); });
      const pill = node('span', { class: 'pill', title: countryName(code) }, [node('span', { text: code + ' · ' + countryName(code) }), remove]);
      pill.dataset.country = code;
      container.append(pill);
    });
  }

  // A code ("fr"), a picked entry ("France (FR)") or a country's English name ("france").
  function parseCountry(text) {
    const value = text.trim();
    const picked = /\\(([A-Za-z]{2})\\)$/.exec(value);
    const code = (picked ? picked[1] : value).toUpperCase();
    if (ORIGIN_COUNTRY_CODES.includes(code)) return code;
    return ORIGIN_COUNTRY_CODES.find((entry) => countryName(entry).toLowerCase() === value.toLowerCase()) || null;
  }

  function addOriginCountry() {
    const input = byId('origin-add-input');
    if (!input.value.trim()) return;
    const code = parseCountry(input.value);
    if (!code) { byId('origin-error').textContent = 'Not a country JellyPass knows: pick one from the list, or type its two-letter code.'; return; }
    if (!state.originCountries.includes(code) && state.originCountries.length >= MAX_ORIGIN_COUNTRIES) {
      byId('origin-error').textContent = 'A household can allow at most ' + MAX_ORIGIN_COUNTRIES + ' countries: remove one before adding another.';
      return;
    }
    byId('origin-error').textContent = '';
    if (!state.originCountries.includes(code)) state.originCountries.push(code);
    input.value = '';
    renderOriginCountries();
  }

  async function saveOrigin(event) {
    event.preventDefault();
    const group = state.groups.find((entry) => entry.id === state.originGroup);
    if (!group) return;
    if (!state.originCountries.length) { byId('origin-error').textContent = 'Add at least one country, or turn the filter off.'; return; }
    if (state.originCountries.length > MAX_ORIGIN_COUNTRIES) { byId('origin-error').textContent = 'A household can allow at most ' + MAX_ORIGIN_COUNTRIES + ' countries.'; return; }
    await busy(async (live) => {
      try {
        await saveOriginCountries(group, state.originCountries);
      } catch (error) {
        if (error.stale) throw error;
        byId('origin-error').textContent = error.message;
        return;
      }
      live();
      byId('origin-dialog').close();
      toast('Country filter on: ' + group.originCountries.join(', '));
    });
  }

  async function turnOriginOff() {
    const group = state.groups.find((entry) => entry.id === state.originGroup);
    if (!group) return;
    await busy(async (live) => {
      await saveOriginCountries(group, []);
      live();
      byId('origin-dialog').close();
      toast('Country filter off');
    });
  }

  // Kids mode: PUT /v1/groups/<id>/kids turns it on or off (bindings and profiles are kept either way).
  function kidsSwitch(group) {
    const input = node('input', { type: 'checkbox' });
    input.setAttribute('role', 'switch');
    input.setAttribute('aria-label', 'Kids mode');
    input.checked = group.kids.enabled === true;
    const detail = () => group.kids.profiles + ' kids profile' + (group.kids.profiles === 1 ? '' : 's') + ' · ' + group.kids.devices + ' bound device' + (group.kids.devices === 1 ? '' : 's');
    const small = node('small', { class: 'meta', text: detail() });
    input.addEventListener('change', async () => {
      input.disabled = true;
      try {
        const result = await api('/v1/groups/' + encodeURIComponent(group.id) + '/kids', { method: 'PUT', body: JSON.stringify({ enabled: input.checked }) });
        group.kids = { enabled: result.kids.enabled, profiles: result.kids.profileIds.length, devices: result.kids.devices.length };
        input.checked = group.kids.enabled;
        small.textContent = detail();
        toast(group.kids.enabled ? 'Kids mode on' : 'Kids mode off: bound devices see every profile again');
      } catch (error) { input.checked = group.kids.enabled === true; if (!error.stale) toast(error.message, true, error.detail); }
      finally { input.disabled = false; }
    });
    return node('label', { class: 'check' }, [input, node('span', {}, [node('strong', { text: 'Kids mode' }), small])]);
  }

  async function openKids(group) {
    await busy(async (live) => {
      const kids = await api('/v1/groups/' + encodeURIComponent(group.id) + '/kids');
      live();
      document.querySelectorAll('[data-kids-tab]').forEach(button => { button.hidden = false; });
      state.kidsGroup = group.id;
      state.kids = kids;
      byId('kids-title').textContent = group.name + ' · Kids';
      byId('kids-error').textContent = '';
      byId('kids-device-error').textContent = '';
      renderKids();
      showKidsTab('profiles');
      byId('kids-dialog').showModal();
    });
  }

  function showKidsTab(tab) {
    document.querySelectorAll('[data-kids-tab]').forEach((button) => {
      const active = button.dataset.kidsTab === tab;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    byId('kids-profiles-form').hidden = tab !== 'profiles';
    byId('kids-devices-panel').hidden = tab !== 'devices';
    const status = byId('kids-status-panel');
    status.hidden = tab !== 'status';
    if (tab === 'status') loadKidsStatus();
    if (tab === 'devices') loadRecentDevices();
  }

  async function loadKidsStatus() {
    const groupId = state.kidsGroup;
    const panel = byId('kids-status-panel');
    panel.replaceChildren(node('p', { text: 'Loading status…' }));
    const base = groupId ? '/v1/groups/' + encodeURIComponent(groupId) + '/kids' : '/v1/kids';
    try {
      const status = await api(base + '/status');
      if (groupId !== state.kidsGroup) return;
      const result = node('div');
      const action = (text, path, confirmation) => {
        const button = node('button', { type: 'button', class: 'button', text });
        button.addEventListener('click', async () => {
          if (confirmation && !await confirmAction({ eyebrow: 'Kids mode', title: text + ' restrictions?', text: confirmation, confirm: text })) return;
          button.disabled = true;
          try {
            const answer = await api(path, { method: 'POST', body: '{}' });
            if (text === 'Preview') {
              result.replaceChildren();
              answer.profiles.forEach(profile => {
                result.append(node('h4', { text: profile.name || profile.userId }));
                if (profile.ok === false) { result.append(node('p', { text: profile.error })); return; }
                if (!profile.diff.length) result.append(node('p', { text: 'No changes' }));
                profile.diff.forEach(diff => result.append(node('p', { text: diff.field + ': ' + JSON.stringify(diff.current) + ' → ' + JSON.stringify(diff.target) })));
                if (profile.expectedAllLibrariesConversion) result.append(node('p', { text: 'Expected: imported all-library access becomes an explicit library list.' }));
              });
            } else {
              await loadKidsStatus();
              if (answer.profiles) answer.profiles.forEach(profile => {
                if (profile.ok === false) byId('kids-status-panel').append(node('p', { text: profile.userId + ': ' + profile.error }));
                (profile.visibleCounts || []).filter(count => count.error).forEach(count => byId('kids-status-panel').append(node('p', { text: profile.userId + ': ' + count.error })));
              });
            }
          } catch (error) { result.textContent = error.message; } finally { button.disabled = false; }
        });
        return button;
      };
      panel.replaceChildren(node('p', { text: !groupId ? 'Retained Kids policies: release remains available after a profile or household is removed.' : status.enabled ? 'Kids policy status' : 'Kids mode is off. Policies are kept; sync and drift correction are paused.' }), result);
      if (groupId) panel.append(action('Preview', base + '/sync/preview'), action('Apply', base + '/sync/apply', 'Apply the current restrictions to every Kids profile?'));
      status.profiles.forEach(profile => {
        const name = (state.kids?.members || state.users || []).find(member => member.id === profile.userId)?.name || profile.userId;
        const text = profile.notInHousehold ? 'Not in a household / release available' : profile.removedFromKids ? 'Removed from Kids, release available' : profile.neverApplied ? 'Not applied' : profile.pendingChanges ? 'Pending changes' : 'Applied revision ' + profile.appliedRevision;
        const row = node('div', {}, [node('strong', { text: name }), node('p', { text })]);
        const profileBase = '/v1/kids/profiles/' + encodeURIComponent(profile.userId);
        if (profile.appliedRevision !== null && profile.appliedRevision !== undefined) row.append(action('Release', profileBase + '/release', 'Restore this profile’s original restrictions?'));
        if (profile.appliedRevision === 0 && !profile.removedFromKids) row.append(action('Retry apply', profileBase + '/drift/reapply', 'Apply the current restrictions to this Kids profile?'));
        if (profile.drift && !profile.removedFromKids) row.append(node('p', { text: 'Drift: ' + profile.drift.fields.join(', ') }), action('Re-apply', profileBase + '/drift/reapply'), action('Adopt', profileBase + '/drift/adopt'));
        panel.append(row);
      });
      status.libraryNotices.forEach(notice => {
        const review = node('button', { type: 'button', class: 'button', text: 'Review' });
        review.addEventListener('click', () => openKidsRestrictions(state.groups.find(group => group.id === groupId)));
        panel.append(node('div', {}, [node('p', { text: notice.name + ': excluded until reviewed' }), review, action('Dismiss', base + '/library-notices/' + encodeURIComponent(notice.id) + '/dismiss')]));
      });
    } catch (error) { panel.textContent = error.message; }
  }

  function renderKids() {
    const kids = state.kids;
    byId('kids-state').textContent = kids.enabled ? 'Kids mode is on for this household.' : 'Kids mode is off: bound devices see every profile. Profiles and devices are kept.';
    const options = byId('kids-profile-options');
    options.replaceChildren();
    if (!kids.members.length) options.append(node('p', { class: 'hint', text: 'This household has no members yet.' }));
    kids.members.forEach((member) => {
      const input = node('input', { type: 'checkbox', value: member.id });
      input.checked = member.kidsProfile === true;
      const reason = member.isAdministrator ? 'Jellyfin administrator: cannot be a kids profile' : member.kidsProfileElsewhere ? 'Already a kids profile of ' + member.kidsProfileElsewhere : '';
      input.disabled = Boolean(reason) && !input.checked;
      options.append(node('label', { class: 'check' }, [input, node('span', {}, [node('strong', { text: member.name || member.id })].concat(reason ? [node('small', { text: reason })] : []))]));
    });
    const bound = byId('kids-bound-list');
    bound.replaceChildren();
    if (!kids.devices.length) bound.append(node('p', { class: 'hint', text: 'No device is bound yet: bind one of the recently used devices below.' }));
    kids.devices.forEach((device) => {
      const unbind = node('button', { type: 'button', class: 'button quiet', text: 'Unbind' });
      unbind.addEventListener('click', () => unbindKidsDevice(device, false));
      const unbindSignOut = node('button', { type: 'button', class: 'button danger', text: 'Unbind and sign out' });
      unbindSignOut.addEventListener('click', () => unbindKidsDevice(device, true));
      bound.append(node('div', { class: 'kids-device', 'data-binding': device.id }, [node('div', {}, [node('strong', { text: device.label }), node('small', { text: [device.client, device.deviceName, device.appVersion].filter(Boolean).join(' · ') })]), node('div', { class: 'card-actions' }, [unbind, unbindSignOut])]));
    });
  }

  async function saveKidsProfiles(event) {
    event.preventDefault();
    const groupId = state.kidsGroup;
    const profileIds = Array.from(byId('kids-profile-options').querySelectorAll('input')).filter((input) => input.checked).map((input) => input.value);
    byId('kids-error').textContent = '';
    await busy(async (live) => {
      let result;
      try {
        result = await api('/v1/groups/' + encodeURIComponent(groupId) + '/kids', { method: 'PUT', body: JSON.stringify({ profileIds }) });
      } catch (error) {
        if (error.stale) throw error;
        byId('kids-error').textContent = error.message;
        return;
      }
      live();
      state.kids = result.kids;
      renderKids();
      updateKidsSummary(groupId);
      toast('Kids profiles saved');
    });
  }

  function updateKidsSummary(groupId) {
    const group = state.groups.find((entry) => entry.id === groupId);
    if (group && group.kids && state.kids) group.kids = { enabled: state.kids.enabled, profiles: state.kids.profileIds.length, devices: state.kids.devices.length };
    renderGroups();
  }

  async function loadRecentDevices() {
    const groupId = state.kidsGroup;
    const list = byId('kids-recent-list');
    list.replaceChildren(node('p', { class: 'hint', text: 'Loading devices…' }));
    let answer;
    try {
      answer = await api('/v1/groups/' + encodeURIComponent(groupId) + '/kids/recent-devices');
    } catch (error) {
      if (error.stale) return;
      list.replaceChildren(node('p', { class: 'form-error', text: error.message }));
      return;
    }
    if (groupId !== state.kidsGroup) return;
    list.replaceChildren();
    if (!answer.devices.length) list.append(node('p', { class: 'hint', text: 'No recently used device of a member of this household.' }));
    answer.devices.forEach((device) => {
      const label = node('input', { type: 'text', value: device.deviceName || device.client || 'Kids device', maxLength: 64 });
      label.setAttribute('aria-label', 'Label for ' + (device.deviceName || device.client || 'device'));
      const bind = node('button', { type: 'button', class: 'button primary', text: 'Bind' });
      bind.addEventListener('click', () => bindKidsDevice(device, label.value));
      const used = [device.client, device.appVersion, device.lastUserName ? 'last used by ' + device.lastUserName : ''].filter(Boolean).join(' · ');
      list.append(node('div', { class: 'kids-device', 'data-recent': device.key }, [node('div', {}, [node('strong', { text: device.deviceName || device.client || device.key }), node('small', { text: used })]), node('div', { class: 'card-actions' }, [label, bind])]));
    });
  }

  const KIDS_SIGN_OUT = { revoked: 'its grown-up session was signed out', not_needed: 'a kids profile was signed in on it', not_found: 'Jellyfin had no session for it', failed: 'Jellyfin could not sign it out: sign it out in Jellyfin', not_requested: 'its session was kept' };

  async function bindKidsDevice(device, label) {
    const groupId = state.kidsGroup;
    byId('kids-device-error').textContent = '';
    await busy(async (live) => {
      let result;
      try {
        result = await api('/v1/groups/' + encodeURIComponent(groupId) + '/kids/devices', { method: 'POST', body: JSON.stringify({ recentDevice: device.key, label }) });
      } catch (error) {
        if (error.stale) throw error;
        byId('kids-device-error').textContent = error.message;
        return;
      }
      live();
      state.kids = result.kids;
      renderKids();
      updateKidsSummary(groupId);
      toast('Device bound: ' + (KIDS_SIGN_OUT[result.signOut] || result.signOut), result.signOut === 'failed');
      await loadRecentDevices();
    });
  }

  async function unbindKidsDevice(device, signOut) {
    const groupId = state.kidsGroup;
    const epoch = sessionEpoch;
    const confirmed = await confirmAction({ eyebrow: 'Kids mode', title: signOut ? 'Unbind and sign out?' : 'Unbind device?', text: 'Unbind ' + device.label + '? It then lists every profile of the household again' + (signOut ? ', and its current session is signed out.' : '.'), confirm: signOut ? 'Unbind and sign out' : 'Unbind' });
    if (!confirmed || epoch !== sessionEpoch) return;
    await busy(async (live) => {
      const result = await api('/v1/groups/' + encodeURIComponent(groupId) + '/kids/devices/' + encodeURIComponent(device.id) + '?signOut=' + (signOut ? 'true' : 'false'), { method: 'DELETE' });
      live();
      state.kids = Object.assign({}, state.kids, { devices: state.kids.devices.filter((entry) => entry.id !== device.id) });
      renderKids();
      updateKidsSummary(groupId);
      toast('Device unbound: ' + (result.signOut === 'revoked' ? 'its session was signed out' : KIDS_SIGN_OUT[result.signOut] || result.signOut), result.signOut === 'failed');
    });
  }

  async function openKidsRestrictions(group) {
    await busy(async (live) => {
      const base = '/v1/groups/' + encodeURIComponent(group.id) + '/kids';
      const [presetReply, ratingReply, current] = await Promise.all([api('/v1/kids/presets'), api('/v1/kids/parental-ratings'), api(base + '/restrictions')]);
      live();
      const presets = presetReply.presets;
      const ratings = ratingReply.ratings.filter(r => typeof r.Value === 'number' && r.unrated === false).sort((a, b) => a.Value - b.Value);
      let draft = current.restrictions || Object.assign({}, JSON.parse(JSON.stringify(presets[0])), { basedOn: { presetId: presets[0].id }, libraries: { included: [], reviewed: {} } });
      let step = 0;
      let countRequest = 0;
      const epoch = sessionEpoch;
      const dialog = node('dialog', { id: 'kids-restrictions-dialog' });
      const content = node('div');
      const importWarning = node('p'); importWarning.setAttribute('role', 'status');
      const errorText = node('p'); errorText.setAttribute('role', 'alert');
      const back = node('button', { class: 'button quiet', text: 'Back' });
      const next = node('button', { class: 'button', text: 'Next' });
      const cancel = node('button', { class: 'button quiet', text: 'Cancel' });
      dialog.append(node('h2', { text: group.name + ' · Kids restrictions' }), content, importWarning, errorText, node('footer', {}, [cancel, back, next]));
      document.body.append(dialog);
      dialog.addEventListener('close', () => dialog.remove());
      cancel.addEventListener('click', () => dialog.close());
      function check(label, checked, change) {
        const input = node('input', { type: 'checkbox', 'aria-label': label }); input.checked = checked;
        input.addEventListener('change', () => change(input.checked));
        return node('label', { class: 'check' }, [input, node('span', { text: label })]);
      }
      async function libraries() {
        const query = new URLSearchParams({ blockUnrated: draft.blockUnratedItems.join(',') });
        if (draft.maxParentalRating) {
          query.set('maxScore', draft.maxParentalRating.score);
          if (draft.maxParentalRating.subScore != null) query.set('maxSubScore', draft.maxParentalRating.subScore);
        }
        return (await api(base + '/libraries/survey?' + query)).libraries;
      }
      async function render() {
        errorText.textContent = ''; content.replaceChildren(); back.disabled = step === 0; next.textContent = step === 5 ? 'Save restrictions' : 'Next';
        content.append(node('h3', { text: ['1. Preset', '2. Maximum rating', '3. Unrated items', '4. Review libraries', '5. Switches', '6. Save'][step] }));
        if (step === 0) {
          presets.forEach(preset => {
            const button = node('button', { class: 'button quiet', text: preset.name });
            button.addEventListener('click', () => {
              draft = Object.assign({}, draft, JSON.parse(JSON.stringify(preset)), { basedOn: { presetId: preset.id } });
              delete draft.id; delete draft.name;
              errorText.textContent = preset.name + ' selected';
            });
            content.append(button);
          });
          const user = node('select', { 'aria-label': 'Import from Jellyfin user' }, [node('option', { value: '', text: 'Import from Jellyfin user…' })].concat(state.users.filter(user => !user.Policy?.IsAdministrator && !user.isAdministrator).map(user => node('option', { value: user.id || user.Id, text: user.name || user.Name }))));
          const importButton = node('button', { class: 'button quiet', text: 'Import user restrictions' });
          importButton.addEventListener('click', async () => {
            if (!user.value) return;
            importButton.disabled = true;
            try {
              const imported = await api(base + '/restrictions/import', { method: 'POST', body: JSON.stringify({ userId: user.value }) });
              draft = imported.restrictions;
              importWarning.textContent = (imported.warnings || []).includes('all_libraries_converted') ? 'This user could see all libraries, including future ones. Kids mode uses an explicit list; new libraries will need review.' : '';
              errorText.textContent = 'Imported and saved. Continue to review.';
            }
            catch (error) { errorText.textContent = error.message; }
            finally { importButton.disabled = false; }
          });
          content.append(user, importButton);
        }
        if (step === 1) {
          const select = node('select', { 'aria-label': 'Maximum rating' }, [node('option', { value: '', text: 'No maximum' })].concat(ratings.map((r, i) => node('option', { value: String(i), text: r.Name + ' (' + r.Value + ')' }))));
          const selected = draft.maxParentalRating ? ratings.findIndex(r => r.Value === draft.maxParentalRating.score) : -1;
          select.value = selected < 0 ? '' : String(selected);
          const explanation = node('p');
          const describe = () => {
            const max = draft.maxParentalRating?.score;
            explanation.textContent = 'Allows: ' + ratings.filter(r => max == null || r.Value <= max).map(r => r.Name).join(', ') + ' / Blocks: ' + (ratings.filter(r => max != null && r.Value > max).map(r => r.Name).join(', ') || 'none');
          };
          select.addEventListener('change', () => { const r = ratings[Number(select.value)]; draft.maxParentalRating = select.value === '' ? null : Object.assign({ score: r.Value, label: r.Name }, r.SubScore === undefined ? {} : { subScore: r.SubScore }); describe(); });
          describe(); content.append(select, explanation);
        }
        if (step === 2 || step === 4) {
          const switchLabels = { EnableLiveTvManagement: 'Manage live TV', EnableLiveTvAccess: 'Watch live TV', EnablePublicSharing: 'Public sharing', EnableSharedDeviceControl: 'Control shared devices', EnableRemoteControlOfOtherUsers: 'Control other users’ playback', EnableContentDeletion: 'Delete content' };
          const keys = step === 2 ? ['Movie', 'Series', 'Trailer', 'Music', 'Book', 'LiveTvChannel', 'LiveTvProgram', 'ChannelContent', 'Other'] : Object.keys(draft.switches);
          keys.forEach(key => content.append(check(step === 2 ? 'Block unrated ' + key : switchLabels[key], step === 2 ? draft.blockUnratedItems.includes(key) : draft.switches[key], value => {
            if (step === 2) { draft.blockUnratedItems = draft.blockUnratedItems.filter(t => t !== key); if (value) draft.blockUnratedItems.push(key); refreshCounts().catch(error => { errorText.textContent = error.message; }); }
            else draft.switches[key] = value;
          })));
          if (step === 4) ['getThis', 'discover'].forEach(key => content.append(check(key === 'getThis' ? 'Get this' : 'Discover', draft.householdApp[key], value => { draft.householdApp[key] = value; })));
        }
        async function refreshCounts() {
          const request = ++countRequest;
          const rows = await libraries();
          if (!dialog.open || step !== 2 || request !== countRequest) return;
          const old = content.querySelector('[data-hidden-counts]'); if (old) old.remove();
          content.append(node('div', { 'data-hidden-counts': 'true' }, rows.map(row => node('p', { text: row.name + ': hides ' + row.hiddenByUnrated + ' of ' + row.itemCount + ' unrated; ' + row.hiddenByRating + ' by rating. ' + row.warnings.join(' ') }))));
        }
        if (step === 2) await refreshCounts();
        if (step === 3) {
          const rows = await libraries();
          const table = node('table', {}, [node('thead', {}, [node('tr', {}, ['Library', 'Suggestion / flags', 'Hidden'].map(text => node('th', { text })))])]);
          const body = node('tbody');
          rows.forEach(row => {
            const previous = draft.libraries.reviewed[row.id];
            const included = previous ? previous.included : row.suggested;
            function decide(value) {
              draft.libraries.included = draft.libraries.included.filter(id => id !== row.id); if (value) draft.libraries.included.push(row.id);
              draft.libraries.reviewed[row.id] = { name: row.name, included: value, decidedAt: new Date().toISOString() };
            }
            if (!previous) decide(included);
            body.append(node('tr', {}, [node('td', {}, [check(row.name, included, decide)]), node('td', { text: (row.suggested ? 'Suggested' : 'Review carefully') + ' · ' + row.flags.join(', ') + ' ' + row.warnings.join(' ') }), node('td', { text: row.estimatedHidden + ' of ' + row.itemCount + ' (' + row.hiddenByRating + ' rating, ' + row.hiddenByUnrated + ' unrated)' })]));
          });
          table.append(body); content.append(table);
        }
        if (step === 5) content.append(node('p', { text: 'Save ' + draft.libraries.included.length + ' included libraries. Maximum: ' + (draft.maxParentalRating?.label || 'none') + '. This saves the household configuration.' }));
      }
      back.addEventListener('click', async () => {
        next.disabled = true; back.disabled = true; step--;
        try { await render(); } catch (error) { errorText.textContent = error.message; }
        finally { next.disabled = false; back.disabled = step === 0; }
      });
      next.addEventListener('click', async () => {
        next.disabled = true; back.disabled = true;
        try {
          if (!dialog.open || epoch !== sessionEpoch) return;
          if (step === 5) {
            const payload = Object.assign({}, draft); delete payload.id; delete payload.name;
            await api(base + '/restrictions', { method: 'PUT', body: JSON.stringify(payload) });
            dialog.close(); toast('Kids restrictions saved');
          } else { step++; await render(); }
        } catch (error) { errorText.textContent = error.message; }
        finally { next.disabled = false; back.disabled = step === 0; }
      });
      dialog.showModal(); await render();
    });
  }

  // The address editor: GET/PUT/DELETE /v1/groups/<id>/addresses, which check each address and refuse one that another
  // household (or the legacy HOUSEHOLD_DOMAIN rule) already has; the server's sentence is shown as it is.
  function isHttpAddress(address) { return address.trim().toLowerCase().startsWith('http://'); }

  function updateAddressWarning() {
    const addresses = [byId('address-origin').value].concat(byId('address-aliases').value.split(/[\\s,]+/));
    byId('address-warning').textContent = addresses.some(isHttpAddress) ? 'This address uses http://. The JellyPass mobile app only connects over HTTPS, so members cannot sign in to the app with it.' : '';
  }

  async function openAddresses(group) {
    await busy(async (live) => {
      const current = await api('/v1/groups/' + encodeURIComponent(group.id) + '/addresses');
      live();
      state.addressGroup = group.id;
      byId('address-title').textContent = group.name + ' addresses';
      byId('address-origin').value = current.origin || '';
      byId('address-aliases').value = (current.aliases || []).join('\\n');
      byId('address-gateway-off').hidden = current.gateway !== false;
      byId('address-legacy').hidden = !current.legacy;
      byId('address-legacy').textContent = current.legacy ? 'Also reached at ' + current.legacy + ' (HOUSEHOLD_DOMAIN).' : '';
      byId('address-remove').hidden = !current.origin;
      byId('address-error').textContent = '';
      updateAddressWarning();
      byId('address-dialog').showModal();
    });
  }

  async function saveAddresses(event) {
    event.preventDefault();
    updateAddressWarning();
    const groupId = state.addressGroup;
    const origin = byId('address-origin').value.trim();
    const aliases = byId('address-aliases').value.split(/[\\s,]+/).map((entry) => entry.trim()).filter(Boolean);
    byId('address-error').textContent = '';
    if (!origin) { byId('address-error').textContent = aliases.length ? 'Enter the main address first.' : 'Enter an address, or use Remove addresses.'; return; }
    await busy(async (live) => {
      try {
        await api('/v1/groups/' + encodeURIComponent(groupId) + '/addresses', { method: 'PUT', body: JSON.stringify({ origin, aliases }) });
      } catch (error) {
        if (error.stale) throw error;
        byId('address-error').textContent = error.message;
        return;
      }
      live();
      byId('address-dialog').close();
      await load();
      live();
      toast('Addresses saved');
    });
  }

  async function removeAddresses() {
    const groupId = state.addressGroup;
    const epoch = sessionEpoch;
    const confirmed = await confirmAction({ eyebrow: 'Household address', title: 'Remove addresses?', text: 'Remove every mapped address of this household? Members using them can no longer reach it there.', confirm: 'Remove addresses' });
    if (!confirmed || epoch !== sessionEpoch) return;
    await busy(async (live) => {
      await api('/v1/groups/' + encodeURIComponent(groupId) + '/addresses', { method: 'DELETE' });
      live();
      byId('address-dialog').close();
      await load();
      live();
      toast('Addresses removed');
    });
  }

  // Shows a dry-run plan. With a confirmation ({question, confirm, danger}) the dialog also has an Apply step, and the
  // answer resolves true once the administrator applies it (false when cancelled or closed); without one it is false.
  function showPlan(title, plans, confirmation) {
    byId('plan-title').textContent = title;
    const content = byId('plan-content');
    content.replaceChildren();
    const list = Array.isArray(plans) ? plans : [plans];
    const changes = list.flatMap((plan) => plan.users).filter((entry) => entry.action !== 'none');
    const itemChanges = list.reduce((total, plan) => total + (plan.item.action !== 'none' ? 1 : 0) + (plan.relatedItems || []).filter((item) => item.action !== 'none').length, 0);
    content.append(node('div', { class: 'plan-summary' }, [summary('Titles checked', list.length), summary('Item changes', itemChanges), summary('User policy changes', changes.length)]));
    if (!itemChanges && !changes.length) content.append(node('div', { class: 'empty' }, [node('strong', { text: 'Everything is already in sync' }), node('span', { text: 'No Jellyfin tags or user policies need to change.' })]));
    list.forEach((plan) => {
      const affected = plan.users.filter((entry) => entry.action !== 'none');
      const related = (plan.relatedItems || []).filter((entry) => entry.action !== 'none');
      if (plan.item.action === 'none' && !related.length && !affected.length && list.length > 1) return;
      const relatedText = related.length ? ' · Related: ' + related.map((entry) => entry.action + ' ' + entry.itemName).join(', ') : '';
      content.append(node('div', { class: 'plan-item' }, [node('strong', { text: plan.itemName || plan.itemId })].concat(plan.itemName ? [node('span', { text: plan.itemId })] : [], [node('span', { class: 'change', text: 'Item: ' + plan.item.action + relatedText + ' · Policies: ' + (affected.map((entry) => entry.action + ' ' + entry.userName).join(', ') || 'none') })], missingOwnersNote(plan.missingOwners))));
    });
    byId('plan-form').hidden = !confirmation;
    if (!confirmation) {
      answer('plan-dialog', false);
      byId('plan-dialog').showModal();
      return Promise.resolve(false);
    }
    byId('plan-question').textContent = confirmation.question;
    byId('plan-apply').textContent = confirmation.confirm;
    byId('plan-apply').className = 'button ' + (confirmation.danger ? 'danger' : 'primary');
    return ask('plan-dialog');
  }

  // The in-page confirmations (the plan dialog's Apply step and confirm-dialog): ask resolves true when the dialog's form
  // is submitted, and false when it is cancelled or closed any other way (Cancel, ×, Escape).
  const answers = new Map();
  function ask(dialogId) {
    answer(dialogId, false);
    return new Promise((resolve) => {
      answers.set(dialogId, resolve);
      byId(dialogId).showModal();
    });
  }

  function answer(dialogId, value) {
    const resolve = answers.get(dialogId);
    answers.delete(dialogId);
    if (resolve) resolve(value);
  }

  // options: {eyebrow, title, text, detail, confirm, danger (default true)}.
  function confirmAction(options) {
    byId('confirm-eyebrow').textContent = options.eyebrow || 'Confirm';
    byId('confirm-title').textContent = options.title;
    byId('confirm-text').textContent = options.text;
    byId('confirm-detail').textContent = options.detail || '';
    byId('confirm-detail').hidden = !options.detail;
    byId('confirm-accept').textContent = options.confirm;
    byId('confirm-accept').className = 'button ' + (options.danger === false ? 'primary' : 'danger');
    return ask('confirm-dialog');
  }

  // Previews a change in one busy step, asks for it in the plan dialog outside busy (its own buttons must stay enabled),
  // then applies it in another. preview(live) answers {title, plans, confirmation} (no confirmation: the plan is only
  // shown), or nothing to stop; apply(live) makes the change. A session that ended meanwhile applies nothing.
  async function previewThenApply(preview, apply) {
    const epoch = sessionEpoch;
    const plan = await busy(preview);
    if (!plan || epoch !== sessionEpoch) return;
    const applied = await showPlan(plan.title, plan.plans, plan.confirmation);
    if (!applied || epoch !== sessionEpoch) return;
    await busy(apply);
  }

  // A preview answers for the form the administrator submitted. Each previewing dialog has a generation, bumped when it
  // opens, closes (Cancel, ×, Escape) or one of its inputs changes; previewFor(dialogId) captures it and answers a check
  // that is false once the dialog is closed or its generation moved on, so a late preview opens no plan.
  const generations = new Map();
  function invalidatePreview(dialogId) { generations.set(dialogId, (generations.get(dialogId) || 0) + 1); }
  function previewFor(dialogId) {
    const generation = generations.get(dialogId) || 0;
    return () => byId(dialogId).open && generations.get(dialogId) === generation;
  }

  function summary(label, value) { return node('article', {}, [node('span', { text: label }), node('strong', { text: String(value) })]); }

  async function showGrantPlan(grant) {
    await busy(async (live) => {
      const result = await api('/v1/grants/' + encodeURIComponent(grant.itemId) + '/plan');
      live();
      showPlan('Grant plan', result.plan);
    });
  }

  function openGroup(group) {
    const editing = Boolean(group);
    byId('group-title').textContent = editing ? 'Edit group' : 'New group';
    byId('group-id').value = editing ? group.id : '';
    byId('group-id').readOnly = editing;
    byId('group-name').value = editing ? group.name : '';
    const selected = new Set(editing ? group.userIds.map((id) => id.toLowerCase()) : []);
    const options = byId('user-options');
    options.replaceChildren();
    state.users.filter((user) => !user.isAdministrator).forEach((user) => options.append(checkOption('group-user', user.id, user.name, user.id, selected.has(user.id.toLowerCase()))));
    const missing = editing ? missingMembers(group) : [];
    if (missing.length) options.append(node('p', { class: 'hint missing-owners', text: '⚠ No longer in Jellyfin: ' + missing.join(', ') + '. Saving takes them off this group.' }));
    const passwordless = byId('passwordless-options');
    passwordless.replaceChildren();
    state.users.filter((user) => !user.isAdministrator).forEach((user) => passwordless.append(checkOption('passwordless-user', user.id, user.name, 'No password', Boolean(user.passwordless))));
    byId('group-dialog').showModal();
  }

  function openCreateUser(groupId) {
    if (!state.groups.length) {
      toast('Create a household or access group first', true);
      return;
    }
    byId('user-form').reset();
    const select = byId('new-user-group');
    select.replaceChildren(...state.groups.map((group) => node('option', { value: group.id, text: group.name + ' · ' + group.id })));
    if (groupId && state.groups.some((group) => group.id === groupId)) select.value = groupId;
    const importOption = byId('import-to-seerr');
    importOption.disabled = !state.seerrImportAvailable;
    importOption.checked = false;
    byId('seerr-import-help').textContent = state.seerrImportAvailable
      ? 'Link this Jellyfin identity so the user can own requests.'
      : 'Seerr is not configured in JellyPass.';
    showSeerrDefaultsHint();
    byId('user-dialog').showModal();
    byId('new-username').focus();
  }

  // A dialog's title line: the library title with its Jellyfin item ID muted beneath, or the ID alone when unknown.
  function itemHeading(element, itemId) {
    const item = catalogItem(itemId);
    element.replaceChildren(...(item ? [node('strong', { text: item.name }), node('span', { class: 'mono', text: itemId })] : [node('span', { class: 'mono', text: itemId })]));
  }

  // Why a title nobody is on stays restricted (GET /v1/grants keptRestricted).
  function keptText(grant) {
    if (!grant.keptRestricted.groupId) return 'Kept restricted when a person was forgotten on ' + grant.keptRestricted.at.slice(0, 10) + '.';
    return 'Kept restricted when the group ' + grant.keptRestricted.groupName + ' was deleted on ' + grant.keptRestricted.at.slice(0, 10) + '.';
  }

  function openAccess(grant) {
    byId('access-item-id').value = grant.itemId;
    itemHeading(byId('access-item'), grant.itemId);
    const selected = new Set(grant.groupIds);
    const options = byId('group-options');
    options.replaceChildren();
    state.groups.forEach((group) => options.append(checkOption('grant-group', group.id, group.name, group.userIds.length + ' members', selected.has(group.id))));
    if (!state.groups.length) options.append(node('p', { class: 'hint', text: 'Create a group first, then attach it to this title.' }));
    byId('access-kept').hidden = !grant.keptRestricted;
    byId('access-kept').textContent = grant.keptRestricted ? keptText(grant) + ' Choose the groups to give it to. With none chosen, and no request or manual user on it, it is released to everyone.' : '';
    invalidatePreview('access-dialog');
    byId('access-dialog').showModal();
  }

  function openRequests(grant) {
    itemHeading(byId('requests-item'), grant.itemId);
    const list = byId('requests-list');
    list.replaceChildren();
    const requests = Object.entries(grant.requests);
    if (!requests.length) list.append(node('div', { class: 'empty' }, [node('strong', { text: 'No direct requests' }), node('span', { text: 'This title is accessible only through shared groups.' })]));
    requests.forEach(([requestId, userId]) => {
      const revoke = node('button', { class: 'button danger', text: 'Revoke' });
      revoke.addEventListener('click', () => revokeRequest(grant, requestId, userId));
      list.append(node('div', { class: 'request-row' }, [node('div', {}, [node('strong', { text: userName(userId) }), node('small', { text: 'Request ' + requestId + (userId ? ' · ' + userId : '') })]), revoke]));
    });
    invalidatePreview('requests-dialog');
    byId('requests-dialog').showModal();
  }

  async function syncCatalog() {
    await busy(async (live) => {
      const result = await api('/v1/library/sync', { method: 'POST' });
      live();
      state.catalog = result.items;
      state.catalogSyncedAt = result.lastSyncedAt;
      render();
      toast('Synchronized ' + result.items.length + ' library titles');
    });
  }

  function selectVisible() {
    const filtered = filteredCatalog();
    const start = (state.catalogPage - 1) * state.catalogPageSize;
    const visible = filtered.slice(start, start + state.catalogPageSize);
    if (byId('select-visible').checked) visible.forEach((item) => state.selectedItems.add(item.id));
    else visible.forEach((item) => state.selectedItems.delete(item.id));
    renderCatalog();
  }

  function clearSelection() {
    state.selectedItems.clear();
    renderCatalog();
  }

  function clearLibrarySearch() {
    byId('library-filter').value = '';
    byId('library-name-filter').value = '';
    state.catalogPage = 1;
    renderCatalog();
    scrollToTop();
    byId('library-filter').focus();
  }

  function resetLibraryView() {
    byId('library-filter').value = '';
    byId('library-name-filter').value = '';
    state.catalogPage = 1;
    state.selectedItems.clear();
    renderCatalog();
  }

  function openBulkAccess() {
    const itemIds = [...state.selectedItems];
    if (!itemIds.length) return;
    byId('bulk-summary').textContent = itemIds.length + ' selected title' + (itemIds.length === 1 ? '' : 's') + '. The same audience will be assigned to all of them.';
    const grants = itemIds.map((id) => state.grants.find((grant) => grant.itemId.toLowerCase() === id.toLowerCase()));
    const allManaged = grants.every(Boolean);
    const commonUsers = allManaged && grants.length
      ? (grants[0].manualUserIds || []).filter((id) => grants.every((grant) => (grant.manualUserIds || []).includes(id)))
      : [];
    const commonGroups = allManaged && grants.length
      ? grants[0].groupIds.filter((id) => grants.every((grant) => grant.groupIds.includes(id)))
      : [];
    const selectedUsers = new Set(commonUsers.map((id) => id.toLowerCase()));
    const userOptions = byId('bulk-user-options');
    userOptions.replaceChildren();
    state.users.filter((user) => !user.isAdministrator).forEach((user) => userOptions.append(checkOption('bulk-user', user.id, user.name, user.id, selectedUsers.has(user.id.toLowerCase()))));
    const selectedGroups = new Set(commonGroups);
    const groupOptions = byId('bulk-group-options');
    groupOptions.replaceChildren();
    state.groups.forEach((group) => groupOptions.append(checkOption('bulk-group', group.id, group.name, group.userIds.length + ' members', selectedGroups.has(group.id))));
    if (!state.groups.length) groupOptions.append(node('p', { class: 'hint', text: 'No access groups exist yet.' }));
    invalidatePreview('bulk-dialog');
    byId('bulk-dialog').showModal();
  }

  async function previewBulkAccess(event) {
    event.preventDefault();
    const body = {
      itemIds: [...state.selectedItems],
      userIds: checkedValues('bulk-user'),
      groupIds: checkedValues('bulk-group'),
    };
    if (!body.userIds.length && !body.groupIds.length) {
      toast('Select at least one user or group', true);
      return;
    }
    const titles = body.itemIds.length + ' selected title' + (body.itemIds.length === 1 ? '' : 's');
    const current = previewFor('bulk-dialog');
    const sameSelection = () => state.selectedItems.size === body.itemIds.length && body.itemIds.every((id) => state.selectedItems.has(id));
    await previewThenApply(async (live) => {
      const preview = await api('/v1/library/access?dryRun=true', { method: 'PUT', body: JSON.stringify(body) });
      live();
      if (!current() || !sameSelection()) return undefined;
      byId('bulk-dialog').close();
      return { title: 'Bulk library access plan', plans: preview.result.plans, confirmation: { question: 'Apply this audience to ' + titles + '?', confirm: 'Apply to ' + titles } };
    }, async (live) => {
      await api('/v1/library/access', { method: 'PUT', body: JSON.stringify(body) });
      live();
      state.selectedItems.clear();
      await load();
      live();
      toast('Bulk library access updated');
    });
  }

  // Move (remap) a grant: the target is picked from a Jellyfin search (GET /v1/library/search) or pasted as an item ID,
  // previewed with POST /v1/grants/<id>/remap?dryRun=true, and applied from the plan dialog.
  const JELLYFIN_ITEM_ID = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
  const MOVE_SEARCH_DELAY_MS = 250;
  const move = { grant: null, target: null, timer: null, searches: 0 };

  function openMove(grant) {
    const item = catalogItem(grant.itemId);
    move.grant = grant;
    clearTimeout(move.timer);
    move.timer = null;
    move.searches += 1;
    byId('move-source').textContent = 'From ' + (item ? item.name + ' · ' : '') + grant.itemId;
    byId('move-search').value = '';
    byId('move-error').textContent = '';
    showMoveTargets([], 'Type at least 2 characters of the new item’s title, or paste its Jellyfin item ID.');
    invalidatePreview('move-dialog');
    byId('move-dialog').showModal();
    byId('move-search').focus();
  }

  function scheduleMoveSearch() {
    clearTimeout(move.timer);
    move.timer = setTimeout(searchMoveTargets, MOVE_SEARCH_DELAY_MS);
  }

  async function searchMoveTargets() {
    move.timer = null;
    const search = ++move.searches;
    const epoch = sessionEpoch;
    const query = byId('move-search').value.trim();
    byId('move-error').textContent = '';
    if (JELLYFIN_ITEM_ID.test(query)) {
      showMoveTargets([{ id: query, name: 'Jellyfin item ' + query, mediaType: 'item ID' }], 'Move to this item ID, or search by title instead.');
      return;
    }
    if (query.length < 2) {
      showMoveTargets([], 'Type at least 2 characters of the new item’s title, or paste its Jellyfin item ID.');
      return;
    }
    showMoveTargets([], 'Searching Jellyfin…');
    try {
      const body = await api('/v1/library/search?q=' + encodeURIComponent(query));
      if (search !== move.searches || epoch !== sessionEpoch) return;
      const source = move.grant ? move.grant.itemId.toLowerCase() : '';
      const items = (body.items || []).filter((item) => item.id.toLowerCase() !== source);
      showMoveTargets(items, items.length ? items.length + ' match' + (items.length === 1 ? '' : 'es') + ' in Jellyfin.' : 'Nothing else in Jellyfin matches “' + query + '”.');
    } catch (error) {
      if (error.stale || search !== move.searches || epoch !== sessionEpoch) return;
      showMoveTargets([], '');
      byId('move-error').textContent = error.message;
    }
  }

  function showMoveTargets(items, status) {
    move.target = null;
    invalidatePreview('move-dialog');
    byId('move-preview').disabled = true;
    byId('move-status').textContent = status;
    byId('move-results').replaceChildren(...items.map((item) => {
      const input = node('input', { type: 'radio', name: 'move-target', value: item.id });
      input.addEventListener('change', () => {
        if (!input.checked) return;
        move.target = item;
        byId('move-preview').disabled = false;
      });
      return node('label', { class: 'check' }, [input, node('span', {}, [
        node('strong', { text: item.name + (item.productionYear ? ' (' + item.productionYear + ')' : '') }),
        node('small', { text: item.mediaType + ' · ' + item.id }),
      ])]);
    }));
  }

  async function submitMove(event) {
    event.preventDefault();
    const grant = move.grant;
    const target = move.target;
    if (!grant || !target) {
      byId('move-error').textContent = 'Choose the item to move this grant to.';
      return;
    }
    const toItemId = target.id;
    const path = '/v1/grants/' + encodeURIComponent(grant.itemId) + '/remap';
    const body = JSON.stringify({ toItemId });
    const current = previewFor('move-dialog');
    // The sentence for a refused move; a source that reappeared was granted anyway, so the grants are read again.
    const refusal = async (error, live) => {
      if (error.stale) throw error;
      live();
      if (error.code === 'source_item_exists') return 'Not moved: ' + grant.itemId + ' still exists in Jellyfin, and moving its grant would make it visible to every household. Revoke its access explicitly first.';
      if (error.code === 'quality_mismatch') return 'Not moved: ' + error.message;
      if (error.code === 'source_reappeared') {
        await load();
        live();
        return grant.itemId + ' exists again in Jellyfin: ' + toItemId + ' was granted, but the original grant was kept with its restrictions. Revoke it explicitly if it is no longer needed.';
      }
      return error.message;
    };
    await previewThenApply(async (live) => {
      try {
        const preview = await api(path + '?dryRun=true', { method: 'POST', body });
        live();
        if (!current()) return undefined;
        byId('move-dialog').close();
        return {
          title: 'Move plan',
          plans: [preview.result.sourcePlan, preview.result.plan],
          confirmation: { question: 'Move this grant from ' + grant.itemId + ' to ' + target.name + ' (' + toItemId + ')?', confirm: 'Move grant', danger: true },
        };
      } catch (error) {
        if (error.stale) throw error;
        // A refusal for a form that was closed or changed meanwhile is not shown.
        if (!current()) return undefined;
        // Shown in the dialog, which stays open: another item can be chosen.
        byId('move-error').textContent = await refusal(error, live);
        return undefined;
      }
    }, async (live) => {
      try {
        await api(path, { method: 'POST', body });
        live();
        await load();
        live();
        toast('Grant moved');
      } catch (error) {
        const message = await refusal(error, live);
        throw Object.assign(new Error(message), { detail: error.detail });
      }
    });
  }

  async function revokeRequest(grant, requestId, userId) {
    const path = '/v1/grants/' + encodeURIComponent(grant.itemId) + '/requests/' + encodeURIComponent(requestId);
    const current = previewFor('requests-dialog');
    await previewThenApply(async (live) => {
      const preview = await api(path + '?dryRun=true', { method: 'DELETE' });
      live();
      if (!current()) return undefined;
      byId('requests-dialog').close();
      return { title: 'Revocation plan', plans: preview.result.plan, confirmation: { question: 'Revoke the grant from Seerr request ' + requestId + ' for ' + userName(userId) + '?', confirm: 'Revoke', danger: true } };
    }, async (live) => {
      await api(path, { method: 'DELETE' });
      live();
      await load();
      live();
      toast('Request grant revoked');
    });
  }

  function checkOption(name, value, label, detail, checked) {
    const input = node('input', { type: 'checkbox', name, value, checked });
    return node('label', { class: 'check' }, [input, node('span', {}, [node('strong', { text: label }), node('small', { text: detail })])]);
  }

  async function saveGroup(event) {
    event.preventDefault();
    const id = byId('group-id').value.trim();
    const body = { name: byId('group-name').value.trim(), userIds: checkedValues('group-user') };
    await busy(async (live) => {
      await api('/v1/groups/' + encodeURIComponent(id), { method: 'PUT', body: JSON.stringify(body) });
      live();
      const passwordless = new Set(checkedValues('passwordless-user').map((userId) => userId.toLowerCase()));
      const changed = state.users.filter((user) => !user.isAdministrator && Boolean(user.passwordless) !== passwordless.has(user.id.toLowerCase()));
      for (const user of changed) {
        await api('/v1/users/' + encodeURIComponent(user.id) + '/sign-in', { method: 'PUT', body: JSON.stringify({ passwordless: !user.passwordless }) });
        live();
      }
      byId('group-dialog').close();
      await load();
      live();
      toast('Group saved');
    });
  }

  async function createUser(event) {
    event.preventDefault();
    const username = byId('new-username').value.trim();
    const password = byId('new-password').value;
    const confirmation = byId('confirm-password').value;
    if (password !== confirmation) {
      toast('Passwords do not match', true);
      byId('confirm-password').focus();
      return;
    }
    if (password.length > 0 && password.length < 8) {
      toast('Use at least 8 characters or leave the password blank', true);
      byId('new-password').focus();
      return;
    }
    const groupId = byId('new-user-group').value;
    const importToSeerr = byId('import-to-seerr').checked && !byId('import-to-seerr').disabled;
    await busy(async (live) => {
      try {
        const result = await api('/v1/users', { method: 'POST', body: JSON.stringify({ username, password, groupId, importToJellyseerr: importToSeerr }) });
        live();
        byId('user-dialog').close();
        await load();
        live();
        const imported = result.jellyseerr.status === 'imported' ? ' and imported into Seerr' : result.jellyseerr.status === 'already_imported' ? '; Seerr was already linked' : '';
        toast(result.user.name + ' was created and added to ' + result.group.name + imported);
      } catch (error) {
        if (error.stale) throw error;
        live();
        if (error.code === 'user_created_jellyseerr_import_failed' || error.code === 'user_created_household_assignment_failed') {
          byId('user-dialog').close();
          await load();
          live();
        }
        throw error;
      } finally {
        byId('new-password').value = '';
        byId('confirm-password').value = '';
      }
    });
  }

  async function deleteGroup(group) {
    const epoch = sessionEpoch;
    const confirmed = await confirmAction({ eyebrow: 'Access group', title: 'Delete ' + group.name + '?', text: 'It is removed from every title it gives access to, and those titles’ Jellyfin policies are reconciled. Its household addresses go with it. If it is all that restricts a title, you choose next what happens to that title.', confirm: 'Delete group' });
    if (!confirmed || epoch !== sessionEpoch) return;
    await removeDeciding('/v1/groups/' + encodeURIComponent(group.id), 'Group deleted', { code: 'group_titles', eyebrow: 'Access group', title: 'Delete ' + group.name, only: 'Only ' + group.name + ' restricts', accept: 'Delete group' });
  }

  async function forgetPerson(person) {
    const epoch = sessionEpoch;
    const confirmed = await confirmAction({ eyebrow: 'Deleted Jellyfin account', title: 'Forget this person?', text: 'Everything JellyPass keeps about ' + person.userId + ' is removed: group membership, access and requests, hidden titles, Kids settings and sign-in marks. This cannot be undone. If they are all that restricts a title, you choose next what happens to that title.', detail: 'It does not reach copies elsewhere: backups of the state file, logs already written, and what Jellyfin and Seerr keep. Delete the person and their requests in Seerr there.', confirm: 'Forget person' });
    if (!confirmed || epoch !== sessionEpoch) return;
    await removeDeciding('/v1/people/' + encodeURIComponent(person.userId), 'Person forgotten', { code: 'person_titles', eyebrow: 'Deleted Jellyfin account', title: 'Forget this person', only: 'Only this person is on', accept: 'Forget person' });
  }

  // Sends a DELETE that is refused, changing nothing, while the titles it would make public are undecided, or are others
  // than decided on (words.code + '_unrestricted' or '_changed'): then asks what happens to them, and sends that.
  async function removeDeciding(path, done, words) {
    const epoch = sessionEpoch;
    let choice = '';
    for (;;) {
      const refused = await busy(async (live) => {
        try {
          await api(path + choice, { method: 'DELETE' });
        } catch (error) {
          if (error.stale || (error.code !== words.code + '_unrestricted' && error.code !== words.code + '_changed')) throw error;
          return error.body;
        }
        await load();
        live();
        toast(done);
        return undefined;
      });
      if (!refused || epoch !== sessionEpoch) return;
      const decided = await askTitles(words, refused);
      if (!decided || epoch !== sessionEpoch) return;
      choice = '?titles=' + (byId('group-titles-release').checked ? 'release' : 'keep') + '&confirmation=' + encodeURIComponent(refused.confirmation);
    }
  }

  // Lists the titles that would become public and asks what happens to them; keeping them restricted is preselected.
  function askTitles(words, refused) {
    const count = refused.titles.length;
    byId('group-titles-eyebrow').textContent = words.eyebrow;
    byId('group-titles-accept').textContent = words.accept;
    byId('group-titles-title').textContent = words.title + ': ' + count + ' title' + (count === 1 ? '' : 's') + ' would become public';
    byId('group-titles-text').textContent = (refused.code === words.code + '_changed' ? 'The list changed while you were deciding. ' : '') + words.only + ' ' + (count === 1 ? 'this title' : 'these titles') + '. Without ' + (words.code === 'person_titles' ? 'them' : 'it') + ', every Jellyfin user could see ' + (count === 1 ? 'it' : 'them') + '.';
    byId('group-titles-list').replaceChildren(...refused.titles.map((title) => node('li', title.name ? { text: title.name, title: title.itemId } : { class: 'mono', text: title.itemId })));
    byId('group-titles-release').checked = false;
    byId('group-titles-keep').checked = true;
    return ask('group-titles-dialog');
  }

  async function previewAccess(event) {
    event.preventDefault();
    const itemId = byId('access-item-id').value;
    const groupIds = checkedValues('grant-group');
    const current = previewFor('access-dialog');
    await previewThenApply(async (live) => {
      const preview = await api('/v1/grants/' + encodeURIComponent(itemId) + '/groups?dryRun=true', { method: 'PUT', body: JSON.stringify({ groupIds }) });
      live();
      if (!current()) return undefined;
      byId('access-dialog').close();
      return { title: 'Shared access plan', plans: preview.result.plan, confirmation: preview.result.plan.active === false
        ? { question: 'Nothing restricts this title after this change: every Jellyfin user can see it. Apply it now?', confirm: 'Release to everyone', danger: true }
        : { question: 'Apply this shared-access change now?', confirm: 'Apply changes' } };
    }, async (live) => {
      await api('/v1/grants/' + encodeURIComponent(itemId) + '/groups', { method: 'PUT', body: JSON.stringify({ groupIds }) });
      live();
      await load();
      live();
      toast('Shared access updated');
    });
  }

  function checkedValues(name) { return Array.from(document.querySelectorAll('input[name="' + name + '"]:checked')).map((input) => input.value); }

  async function reconcilePolicies() {
    await previewThenApply(async (live) => {
      const preview = await api('/v1/reconcile?dryRun=true', { method: 'POST' });
      live();
      const changes = preview.plans.reduce((total, plan) => total + (plan.item.action !== 'none' ? 1 : 0) + (plan.relatedItems || []).filter((item) => item.action !== 'none').length + plan.users.filter((user) => user.action !== 'none').length, 0);
      const count = changes + ' change' + (changes === 1 ? '' : 's');
      // Nothing to apply: the plan is only shown.
      return { title: 'Reconciliation plan', plans: preview.plans, confirmation: changes ? { question: 'Apply ' + changes + ' previewed reconciliation change' + (changes === 1 ? '' : 's') + '?', confirm: 'Apply ' + count } : undefined };
    }, async (live) => {
      await api('/v1/reconcile', { method: 'POST' });
      live();
      await load();
      live();
      toast('Policies reconciled');
    });
  }

  // Runs an action with the buttons disabled, answering what it answers (nothing when it failed). operation receives
  // live(), which throws a stale answer once the session that started the action has ended: the action calls it after
  // each await, before it changes the view.
  async function busy(operation) {
    const enabledButtons = Array.from(document.querySelectorAll('button:not(:disabled)'));
    enabledButtons.forEach((button) => { button.disabled = true; });
    const epoch = sessionEpoch;
    const live = () => assertSession(epoch);
    try { return await operation(live); } catch (error) { if (!error.stale) toast(error.message || String(error), true, error.detail); return undefined; }
    finally { enabledButtons.forEach((button) => { button.disabled = false; }); }
  }

  let toastTimer;
  // detail: the raw error code or upstream message, shown smaller under the sentence.
  function toast(message, isError, detail) {
    clearTimeout(toastTimer);
    toastNode.replaceChildren(node('span', { class: 'toast-text', text: message }), ...(detail ? [node('small', { class: 'toast-detail', text: detail })] : []));
    toastNode.className = 'toast show' + (isError ? ' error' : '');
    toastTimer = setTimeout(() => { toastNode.className = 'toast'; }, 4200);
  }

  function sessionUnavailable() {
    noticeNode.textContent = errorText.session_check_unavailable;
    noticeNode.hidden = false;
    // The session is kept at the server, so the sign-in form is not shown.
    if (appView.hidden) loginView.hidden = true;
    setHealth('warning', 'Jellyfin unavailable');
    if (sessionRetry.timer || sessionRetry.remaining !== null) return;
    sessionRetry.delay = sessionRetry.delay ? Math.min(sessionRetry.delay * 2, SESSION_RETRY_MAX_MS) : SESSION_RETRY_FIRST_MS;
    sessionRetry.remaining = sessionRetry.delay;
    armSessionRetry();
  }

  // Starts the wait that is left while the tab is shown, and pauses it, keeping what is left, while it is hidden.
  function armSessionRetry() {
    if (document.visibilityState === 'hidden') {
      if (!sessionRetry.timer) return;
      clearTimeout(sessionRetry.timer);
      sessionRetry.timer = null;
      sessionRetry.remaining = Math.max(0, sessionRetry.dueAt - Date.now());
      sessionRetry.dueAt = 0;
      return;
    }
    if (sessionRetry.timer || sessionRetry.remaining === null) return;
    sessionRetry.dueAt = Date.now() + sessionRetry.remaining;
    sessionRetry.remaining = null;
    sessionRetry.timer = setTimeout(retrySession, sessionRetry.dueAt - Date.now());
  }

  function clearSessionRetry() {
    clearTimeout(sessionRetry.timer);
    sessionRetry.timer = null;
    sessionRetry.dueAt = 0;
    sessionRetry.remaining = null;
    sessionRetry.delay = 0;
  }

  function sessionAvailable() {
    clearSessionRetry();
    noticeNode.hidden = true;
    noticeNode.textContent = '';
    if (!appView.hidden) updateHealth();
  }

  async function retrySession() {
    sessionRetry.timer = null;
    sessionRetry.dueAt = 0;
    const connected = !appView.hidden;
    const epoch = sessionEpoch;
    try {
      await api('/auth/session');
      assertSession(epoch);
      if (!connected) {
        await load();
        assertSession(epoch);
        setConnected(true);
      }
    } catch (error) {
      if (error.stale || epoch !== sessionEpoch) return;
      if (error.status === 401) setConnected(false);
      // Anything else (JellyPass unreachable, or a load that failed) is asked again later.
      else sessionUnavailable();
    }
  }

  document.addEventListener('visibilitychange', armSessionRetry);

  // A session that ends invalidates the answers still on their way, so none of them can show a view, notice or retry.
  function endSession() {
    sessionEpoch += 1;
    const kidsDialog = byId('kids-restrictions-dialog');
    if (kidsDialog) { kidsDialog.close(); kidsDialog.remove(); }
    resetSeerrSync();
    sessionAvailable();
  }

  // On a session change: a save or read still on its way belongs to the old session, which can no longer finish it, so
  // nothing stays pending or locked.
  function resetSeerrSync() {
    seerrSync.read += 1;
    seerrSync.hint += 1;
    seerrSync.loading = false;
    seerrSync.saving = false;
    seerrSync.refreshQueued = false;
    seerrPermissionsBusy(false);
  }

  function setConnected(connected) {
    if (!connected) endSession();
    loginView.hidden = connected;
    appView.hidden = !connected;
    byId('logout').hidden = !connected;
    byId('setup-link').hidden = !connected;
    if (connected) updateHealth();
    else setHealth('disconnected', 'Disconnected');
    scrollToTop();
  }

  function setHealth(level, label) {
    const connection = byId('connection');
    connection.classList.remove('healthy', 'warning', 'disconnected');
    connection.classList.add(level);
    connection.querySelector('b').textContent = label;
    // Phones show this short word in place of the full label (which stays readable to screen readers and as a tooltip).
    connection.dataset.short = { healthy: 'Healthy', warning: 'Attention', disconnected: 'Offline' }[level] || label;
    connection.title = label;
  }

  function updateHealth(attentionCount) {
    const attention = attentionCount === undefined
      ? state.grants.filter((grant) => grant.active && grant.sync.state !== 'synced').length
      : attentionCount;
    const syncedAt = state.catalogSyncedAt ? Date.parse(state.catalogSyncedAt) : 0;
    const syncOverdue = !syncedAt || Date.now() - syncedAt > 2 * 60 * 60 * 1000;
    const version = state.jellyfinVersion;
    const warnings = [];
    if (version && version.householdHosts !== 'serving') warnings.push('Household hosts paused');
    else if (version && version.confirmation === 'unconfirmed') warnings.push('Jellyfin version not confirmed');
    if (state.lastRemovedFormAt && Date.now() - state.lastRemovedFormAt < 24 * 60 * 60 * 1000) warnings.push('Upgrade needed: Seerr webhook refused, update its header and template');
    const missingIn = state.groups.filter((group) => missingMembers(group).length).map((group) => group.name);
    if (missingIn.length) warnings.push('Deleted Jellyfin accounts still in ' + missingIn.join(', '));
    if (attention) warnings.push(attention + ' polic' + (attention === 1 ? 'y' : 'ies') + ' need attention');
    if (syncOverdue) warnings.push(syncedAt ? 'Library sync overdue' : 'Library sync required');
    if (warnings.length) setHealth('warning', warnings.join(' · '));
    else setHealth('healthy', 'Sync healthy');
  }

  byId('jellyfin-version-confirm').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const status = state.jellyfinVersion;
    if (!status) return;
    const withdraw = button.dataset.action === 'withdraw';
    const epoch = sessionEpoch;
    if (!withdraw) {
      const allowed = await confirmAction({
        eyebrow: 'Jellyfin version',
        title: 'Allow Jellyfin ' + status.version + '?',
        text: 'Household hosts start serving on Jellyfin ' + status.version + '. JellyPass has not been tested with it, so neither have its household privacy checks.',
        detail: 'You can withdraw this later; household hosts are then paused again.',
        confirm: 'Allow Jellyfin ' + status.version,
      });
      if (!allowed || epoch !== sessionEpoch) return;
    }
    button.disabled = true;
    try {
      state.jellyfinVersion = withdraw
        ? await api('/v1/jellyfin/version/confirmation', { method: 'DELETE' })
        : await api('/v1/jellyfin/version/confirmation', { method: 'PUT', body: JSON.stringify({ version: status.version }) });
      renderJellyfinVersion();
      updateHealth();
      toast(withdraw
        ? (state.jellyfinVersion.householdHosts === 'serving' ? 'Jellyfin ' + status.version + ' is no longer allowed' : 'Household hosts are paused again for this version')
        : 'Jellyfin ' + status.version + ' is allowed');
    } catch (error) {
      if (error.stale) return;
      toast(error.message, true, error.detail);
    } finally {
      button.disabled = false;
    }
  });

  byId('login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    byId('login-error').textContent = '';
    let accepted = false;
    try {
      await api('/auth/login', { method: 'POST', body: JSON.stringify({ username: byId('username').value.trim(), password: byId('password').value }) });
      accepted = true;
      // A new session: answers to requests made before it have no effect.
      sessionEpoch += 1;
      resetSeerrSync();
      const epoch = sessionEpoch;
      clearSessionRetry();
      await load();
      assertSession(epoch);
      // The Users tab is read again for the new session (it is not part of load(): it reads Seerr).
      if (state.activeTab === 'users') loadSeerrPermissions();
      byId('password').value = '';
      setConnected(true);
    } catch (error) {
      if (error.stale) return;
      // Only the sign-in itself can reject the credentials: a 401 after it was accepted is a session that ended.
      const rejected = !accepted && ['invalid_credentials', 'unauthorized'].includes(error.code);
      byId('login-error').textContent = rejected ? errorText.invalid_credentials : accepted && error.status === 401 ? errorText.unauthorized : error.message;
    }
  });
  byId('logout').addEventListener('click', () => busy(async (live) => { await api('/auth/logout', { method: 'POST' }); live(); setConnected(false); }));
  byId('grant-search').addEventListener('input', renderGrants);
  byId('reconcile-policies').addEventListener('click', reconcilePolicies);
  byId('sync-library').addEventListener('click', syncCatalog);
  byId('library-filter').addEventListener('input', () => { state.catalogPage = 1; renderCatalog(); });
  byId('clear-library-search').addEventListener('click', clearLibrarySearch);
  byId('library-name-filter').addEventListener('change', () => { state.catalogPage = 1; renderCatalog(); scrollToTop(); });
  byId('library-sort').addEventListener('change', () => { state.catalogPage = 1; renderCatalog(); scrollToTop(); });
  byId('library-page-size').addEventListener('change', () => { state.catalogPageSize = Number(byId('library-page-size').value); state.catalogPage = 1; renderCatalog(); scrollToTop(); });
  byId('library-previous').addEventListener('click', () => { state.catalogPage -= 1; renderCatalog(); scrollToTop(); });
  byId('library-next').addEventListener('click', () => { state.catalogPage += 1; renderCatalog(); scrollToTop(); });
  byId('select-visible').addEventListener('change', selectVisible);
  byId('clear-selection').addEventListener('click', clearSelection);
  byId('bulk-access').addEventListener('click', openBulkAccess);
  byId('bulk-form').addEventListener('submit', previewBulkAccess);
  byId('new-user').addEventListener('click', () => openCreateUser());
  byId('kids-policy-status').addEventListener('click', () => {
    state.kidsGroup = null; state.kids = null;
    byId('kids-title').textContent = 'Kids policy status';
    byId('kids-state').textContent = '';
    document.querySelectorAll('[data-kids-tab]').forEach(button => { button.hidden = button.dataset.kidsTab !== 'status'; });
    showKidsTab('status'); byId('kids-dialog').showModal();
  });
  byId('new-group').addEventListener('click', () => openGroup(null));
  byId('group-form').addEventListener('submit', saveGroup);
  byId('address-origin').addEventListener('input', updateAddressWarning);
  byId('address-aliases').addEventListener('input', updateAddressWarning);
  byId('address-form').addEventListener('submit', saveAddresses);
  byId('address-remove').addEventListener('click', removeAddresses);
  byId('origin-form').addEventListener('submit', saveOrigin);
  byId('origin-add').addEventListener('click', addOriginCountry);
  byId('origin-add-input').addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); addOriginCountry(); } });
  byId('origin-default').addEventListener('click', () => { state.originCountries = DEFAULT_ORIGIN_COUNTRIES.slice(); byId('origin-error').textContent = ''; renderOriginCountries(); });
  byId('origin-off').addEventListener('click', turnOriginOff);

  // Household sign-in: /v1/groups/<id>/household-login (password, the switch and the devices signed in to it).
  // The passphrase words: 256 short, common English words written for JellyPass (same licence as JellyPass), so one
  // random byte picks each word without bias; five words are 40 bits, within household sign-in's unlock limits.
  const PASSPHRASE_WORDS = 'acorn actor adapt agent alarm album alert alley amber ample angle ankle apple apron arena armor arrow aspen atlas attic audio autumn award bacon badge bagel baker bamboo banjo barn basil basin beach beacon beard bench berry birch bison board boat bonus border bottle bounce branch brave bread breeze brick bridge brook brush bucket bugle bunny butter button cabin cable cactus camel candle canoe canvas canyon carbon cargo carpet carrot castle cedar cello chalk charm cherry chess cider circus citrus clay cliff clock cloud clover coast cobalt cocoa comet copper coral cotton cousin crane crayon cycle daisy dancer delta denim desert dinner dolphin donkey dragon drum eagle easel echo elbow ember engine falcon feather fern fiddle field fig flame flute forest fossil fox galaxy garden garlic gecko ginger glove goose granite grape gravel guitar hammer harbor harp hazel helmet heron honey hornet island ivory jacket jelly jigsaw juice kayak kettle kitten koala ladder lagoon lemon lily linen locket lotus magnet mango maple marble meadow melon mitten moose muffin napkin nectar needle nickel noodle novel nutmeg oasis ocean olive onion orange orbit orchid otter oven owl paddle palace panda paper parrot pasta peach pebble pencil pepper piano pickle pigeon pillow pine planet plum pocket pony poppy potato puzzle quail quartz quilt rabbit radar radish raven reef ribbon river robin rocket saddle salmon sandal satin scarf shell silver sketch sled snail socket spider spruce squash stone sugar summit sunset swan table teapot tiger timber toast tomato tulip tunnel turtle velvet violin waffle walnut walrus willow window yogurt zebra'.split(' ');
  function passphrase() {
    const bytes = crypto.getRandomValues(new Uint8Array(5));
    return Array.from(bytes, (byte) => PASSPHRASE_WORDS[byte]).join('-');
  }

  async function openLogin(group) {
    await busy(async (live) => {
      const view = await api('/v1/groups/' + encodeURIComponent(group.id) + '/household-login');
      live();
      state.loginGroup = group;
      byId('login-title').textContent = group.name + ' · Household sign-in';
      byId('login-password').value = passphrase();
      byId('household-login-error').textContent = '';
      byId('login-confirm').hidden = true;
      renderLogin(view);
      byId('login-dialog').showModal();
    });
  }

  function renderLogin(view) {
    const group = state.loginGroup;
    state.loginView = view;
    if (group) group.householdLogin = { required: view.required, passwordSet: view.passwordSet, devices: view.devices.length };
    byId('login-state').textContent = view.required
      ? 'On: this household’s address lists and signs in profiles only on devices signed in with the household password.'
      : view.passwordSet ? 'Off: a password is set; turn the switch on to require it.' : 'Off: no household password yet.';
    byId('login-password-save').textContent = view.passwordSet ? 'Change password' : 'Set password';
    byId('login-clear').disabled = !view.passwordSet || view.required;
    byId('login-clear').title = view.required ? 'Turn "Require household sign-in" off first.' : '';
    const required = byId('login-required');
    required.checked = view.required;
    required.disabled = !view.passwordSet && !view.required;
    const list = byId('login-devices');
    list.replaceChildren();
    if (!view.devices.length) list.append(node('p', { class: 'hint', text: 'No device is signed in to this household.' }));
    view.devices.forEach((device) => {
      const signOut = node('button', { type: 'button', class: 'button danger', text: 'Sign out' });
      signOut.setAttribute('aria-label', 'Sign out ' + device.label);
      signOut.addEventListener('click', () => loginAction('/devices/' + encodeURIComponent(device.id), { method: 'DELETE' }, device.label + ' signed out'));
      const detail = [device.carrier === 'cookie' ? 'Browser' : 'Device', device.origin, 'last used ' + new Date(device.lastSeenAt).toLocaleString(), device.profiles + ' profile' + (device.profiles === 1 ? '' : 's') + ' signed in'].join(' · ');
      list.append(node('div', { class: 'kids-device', 'data-device': device.id }, [node('div', {}, [node('strong', { text: device.label }), node('small', { text: detail })]), node('div', { class: 'card-actions' }, [signOut])]));
    });
    byId('login-sign-out-all').disabled = !view.devices.length;
  }

  async function loginAction(suffix, init, done) {
    const group = state.loginGroup;
    if (!group) return;
    byId('household-login-error').textContent = '';
    await busy(async (live) => {
      let result;
      try {
        result = await api('/v1/groups/' + encodeURIComponent(group.id) + '/household-login' + suffix, init);
      } catch (error) {
        if (error.stale) throw error;
        byId('household-login-error').textContent = error.message;
        if (state.loginView) renderLogin(state.loginView);
        return;
      }
      live();
      renderLogin(result);
      renderGroups();
      toast(done);
    });
  }

  byId('login-password-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const password = byId('login-password').value;
    void loginAction('/password', { method: 'PUT', body: JSON.stringify({ password }) }, 'Household password saved: every device of this household was signed out');
  });
  byId('login-generate').addEventListener('click', () => { byId('login-password').value = passphrase(); byId('login-password').focus(); });
  byId('login-clear').addEventListener('click', () => loginAction('/password', { method: 'DELETE' }, 'Household password cleared'));
  byId('login-required').addEventListener('change', () => {
    const input = byId('login-required');
    if (input.checked) {
      // Turning it on signs every device out: asked for in the dialog first.
      input.checked = false;
      byId('login-confirm').hidden = false;
      byId('login-confirm-on').focus();
      return;
    }
    void loginAction('', { method: 'PUT', body: JSON.stringify({ required: false }) }, 'Household sign-in off');
  });
  byId('login-confirm-cancel').addEventListener('click', () => { byId('login-confirm').hidden = true; byId('login-required').focus(); });
  byId('login-confirm-on').addEventListener('click', () => {
    byId('login-confirm').hidden = true;
    void loginAction('', { method: 'PUT', body: JSON.stringify({ required: true }) }, 'Household sign-in on: every device must sign in again');
  });
  byId('login-sign-out-all').addEventListener('click', () => loginAction('/devices', { method: 'DELETE' }, 'Every device of this household signed out'));
  byId('kids-profiles-form').addEventListener('submit', saveKidsProfiles);
  byId('kids-recent-refresh').addEventListener('click', loadRecentDevices);
  document.querySelectorAll('[data-kids-tab]').forEach((button) => button.addEventListener('click', () => showKidsTab(button.dataset.kidsTab)));
  byId('user-form').addEventListener('submit', createUser);
  byId('access-form').addEventListener('submit', previewAccess);
  byId('move-form').addEventListener('submit', submitMove);
  byId('move-search').addEventListener('input', scheduleMoveSearch);
  // A pending preview is dropped when its dialog closes (Cancel, ×, Escape) or its form changes (target, groups, users).
  ['access-dialog', 'bulk-dialog', 'move-dialog', 'requests-dialog'].forEach((id) => {
    const invalidate = () => invalidatePreview(id);
    ['cancel', 'close', 'input', 'change'].forEach((type) => byId(id).addEventListener(type, invalidate));
  });
  // The confirmations' Apply/confirm buttons submit their form; any other close (Cancel, ×, Escape) is a no.
  const accepted = (dialogId) => (event) => {
    event.preventDefault();
    answer(dialogId, true);
    byId(dialogId).close();
  };
  byId('plan-form').addEventListener('submit', accepted('plan-dialog'));
  byId('confirm-form').addEventListener('submit', accepted('confirm-dialog'));
  byId('group-titles-form').addEventListener('submit', accepted('group-titles-dialog'));
  // close is queued: by the time it fires the dialog may already be asking again, and that newer answer is not a no.
  ['plan-dialog', 'confirm-dialog', 'group-titles-dialog'].forEach((id) => byId(id).addEventListener('close', () => { if (!byId(id).open) answer(id, false); }));
  byId('request-action-form').addEventListener('submit', confirmRequestAction);
  byId('release-form').addEventListener('submit', confirmRelease);
  byId('refresh-requests').addEventListener('click', loadRequests);
  byId('refresh-seerr-permissions').addEventListener('click', () => loadSeerrPermissions());
  byId('seerr-defaults-link').addEventListener('click', () => { byId('user-dialog').close(); activateTab('users'); });
  ['requests-search', 'requests-household', 'requests-status', 'requests-type'].forEach((id) => byId(id).addEventListener(id === 'requests-search' ? 'input' : 'change', renderRequests));
  document.querySelectorAll('.dialog-close').forEach((button) => button.addEventListener('click', () => {
    const dialog = button.closest('dialog');
    dialog.close();
    answer(dialog.id, false);
  }));
  const ROW_STATUS = { requested: 'Requested', ready: 'Ready', failed: 'Failed', declined: 'Declined', deleted: 'Deleted', cancelled: 'Cancelled' };
  const SEERR_STATUS = { pending: 'Pending', approved: 'Approved', declined: 'Declined', failed: 'Failed', completed: 'Completed', gone: 'Gone from Seerr', unknown: 'Seerr unreadable' };

  // The Requests tab is loaded when it is opened (and refreshed), never with the rest: it reads Seerr.
  async function loadRequests() {
    const epoch = sessionEpoch;
    byId('requests-summary').textContent = 'Loading…';
    try {
      const body = await api('/v1/app/requests');
      assertSession(epoch);
      state.appRequests = body.requests || [];
      state.heldTitles = body.held || [];
      state.requestsUnavailable = '';
      state.requestsOff = false;
    } catch (error) {
      if (error.stale) return;
      state.appRequests = [];
      state.heldTitles = [];
      // 404 requests_not_configured: the household app (HOUSEHOLD_APP_ENABLED) is off, so there is nothing to list.
      state.requestsOff = error.code === 'requests_not_configured';
      state.requestsUnavailable = error.message;
      if (error.status === 401) return;
    }
    state.requestsLoaded = true;
    renderRequests();
  }

  function titleText(entry) {
    return (entry.title || (entry.mediaType === 'movie' ? 'Film' : 'Series') + ' · TMDB ' + entry.tmdbId) + (entry.year ? ' (' + entry.year + ')' : '');
  }

  function householdName(id) {
    const group = state.groups.find((entry) => entry.id === id);
    return group ? group.name : id;
  }

  function matchesStatus(row, status) {
    if (!status) return true;
    if (status === 'waiting') return row.seerrStatus === 'pending' || row.seerrStatus === 'approved';
    if (status === 'pending' || status === 'approved') return row.seerrStatus === status;
    if (status === 'failed') return row.status === 'failed' || row.status === 'declined';
    if (status === 'cancelled') return row.status === 'cancelled' || row.status === 'deleted';
    if (status === 'held') return row.held;
    return row.status === status;
  }

  function filteredRequests() {
    const query = byId('requests-search').value.trim().toLowerCase();
    const household = byId('requests-household').value;
    const status = byId('requests-status').value;
    const type = byId('requests-type').value;
    return state.appRequests.filter((row) => (!type || row.mediaType === type)
      && (!household || row.households.some((entry) => entry.id === household))
      && matchesStatus(row, status)
      && (!query || [titleText(row), row.requester.name].some((text) => text.toLowerCase().includes(query))));
  }

  function renderRequests() {
    const off = state.requestsOff;
    byId('requests-count').textContent = state.requestsLoaded ? (off ? 'off' : String(state.appRequests.length)) : '';
    ['requests-toolbar', 'refresh-requests', 'held-head', 'held-list'].forEach((id) => { byId(id).hidden = off; });
    if (off) {
      byId('requests-summary').textContent = '';
      byId('household-requests-list').replaceChildren(node('div', { class: 'empty requests-off' }, [
        node('strong', { text: 'Household app is turned off' }),
        node('span', { text: 'This tab lists what households ask for in the JellyPass app. Turn the household app on in Setup (HOUSEHOLD_APP_ENABLED) to see and act on their requests here. Seerr requests that give access to a title are under Grants → Request grants.' }),
      ]));
      return;
    }
    const select = byId('requests-household');
    const chosen = select.value;
    const households = new Map(state.groups.map((group) => [group.id, group.name]));
    state.appRequests.forEach((row) => row.households.forEach((entry) => { if (!households.has(entry.id)) households.set(entry.id, entry.name); }));
    select.replaceChildren(node('option', { value: '', text: 'All households' }), ...[...households].sort((left, right) => left[1].localeCompare(right[1]))
      .map(([id, name]) => node('option', { value: id, text: name })));
    select.value = households.has(chosen) ? chosen : '';
    const list = byId('household-requests-list');
    if (state.requestsUnavailable) {
      byId('requests-summary').textContent = '';
      list.replaceChildren(node('div', { class: 'empty' }, [node('strong', { text: 'Requests unavailable' }), node('span', { text: state.requestsUnavailable })]));
    } else {
      const rows = filteredRequests();
      byId('requests-summary').textContent = rows.length === state.appRequests.length
        ? state.appRequests.length + ' request' + (state.appRequests.length === 1 ? '' : 's')
        : rows.length + ' of ' + state.appRequests.length + ' requests shown';
      list.replaceChildren(...(rows.length ? rows.map(requestRow) : [node('div', { class: 'empty' }, [
        node('strong', { text: state.appRequests.length ? 'No requests match' : 'No household requests yet' }),
        node('span', { text: state.appRequests.length ? 'Change the filters to see more.' : 'Requests appear here when a household asks for a title in the app.' }),
      ])]));
    }
    const held = byId('held-list');
    held.replaceChildren(...(state.heldTitles.length ? state.heldTitles.map(heldRow) : [node('div', { class: 'empty' }, [
      node('strong', { text: 'Nothing held' }),
      node('span', { text: 'A cancelled title that arrives with nobody following it is listed here.' }),
    ])]));
  }

  function requestRow(row) {
    const title = titleText(row);
    const pills = [node('span', { class: 'pill status-' + row.status, text: ROW_STATUS[row.status] || row.status })];
    if (row.seerrStatus) pills.push(node('span', { class: 'pill seerr-' + row.seerrStatus, text: 'Seerr: ' + (SEERR_STATUS[row.seerrStatus] || row.seerrStatus) }));
    if (row.held) pills.push(node('span', { class: 'pill held', text: 'Held' }));
    else if (row.withdrawn) pills.push(node('span', { class: 'pill', text: 'Withdrawn' }));
    const actions = [];
    if (row.actions.approve) actions.push(actionButton('Approve', 'button primary', row, 'approve'));
    if (row.actions.decline) actions.push(actionButton('Decline', 'button quiet', row, 'decline'));
    if (row.actions.cancel) actions.push(actionButton('Cancel request', 'button danger', row, 'cancel'));
    const following = row.households.map((entry) => entry.name + (entry.status === 'requested' ? '' : ' (' + (ROW_STATUS[entry.status] || entry.status).toLowerCase() + ')'));
    return node('article', { class: 'request-row' }, [
      node('div', { class: 'grant-main' }, [
        node('div', { class: 'grant-title' }, [node('h3', { text: title, title }), node('span', { class: 'type', text: row.mediaType === 'movie' ? 'Film' : 'Series' })]),
        node('span', { class: 'meta', text: 'Requested ' + row.requestedOn + ' by ' + row.requester.name + ' · ' + row.householdName }),
        row.seasons.length ? node('span', { class: 'meta', text: 'Seasons ' + row.seasons.join(', ') }) : node('span'),
      ]),
      node('div', { class: 'grant-section' }, [node('strong', { text: 'Households' }), node('small', { text: following.join(', ') + (row.followers ? ' · ' + row.followers + ' following' : '') })]),
      node('div', { class: 'pill-row' }, pills),
      node('div', { class: 'card-actions' }, actions),
    ]);
  }

  function actionButton(label, className, row, action) {
    const button = node('button', { class: className, type: 'button', text: label });
    button.setAttribute('aria-label', label + ': ' + titleText(row));
    button.addEventListener('click', () => openRequestAction(row, action));
    return button;
  }

  function openRequestAction(row, action) {
    const title = titleText(row);
    const others = row.households.length;
    const copy = {
      approve: ['Approve request', 'Approve ' + title + ' in Seerr? It is sent to ' + (row.mediaType === 'movie' ? 'Radarr' : 'Sonarr') + ' to download.', ''],
      decline: ['Decline request', 'Decline ' + title + ' in Seerr? ' + (others === 1 ? 'The household that asked sees' : 'All ' + others + ' households following it see') + ' “Request failed”.', ''],
      cancel: ['Cancel request', 'Cancel ' + title + ' for every household? ' + (others === 1 ? 'The household that asked goes' : 'All ' + others + ' households go') + ' back to “Available to request”, and the request is deleted in Seerr.',
        (row.mediaType === 'movie' && row.actions.removeFromRadarr ? 'Without removing it from Radarr, it may still download. It is then held for no household until you release it'
          : 'It may still download. It is then held for no household until you release it') + '. A request that follows the join rules (a title or series Jellyfin already had) is the exception: a public title stays public.'],
    }[action];
    state.pendingAction = { row, action };
    byId('request-action-title').textContent = copy[0];
    byId('request-action-text').textContent = copy[1];
    byId('request-action-warning').textContent = copy[2];
    byId('request-action-warning').hidden = !copy[2];
    byId('request-radarr').checked = false;
    byId('request-radarr-option').hidden = !(action === 'cancel' && row.mediaType === 'movie' && row.actions.removeFromRadarr);
    byId('request-action-confirm').textContent = copy[0];
    byId('request-action-confirm').className = 'button ' + (action === 'approve' ? 'primary' : 'danger');
    byId('request-action-dialog').showModal();
  }

  async function confirmRequestAction(event) {
    event.preventDefault();
    const pending = state.pendingAction;
    if (!pending) return;
    const body = pending.action === 'cancel' && !byId('request-radarr-option').hidden && byId('request-radarr').checked ? { removeFromRadarr: true } : undefined;
    await busy(async (live) => {
      const result = await api('/v1/app/requests/' + encodeURIComponent(pending.row.requestId) + '/' + pending.action, Object.assign({ method: 'POST' }, body ? { body: JSON.stringify(body) } : {}));
      live();
      state.pendingAction = null;
      byId('request-action-dialog').close();
      const done = { approve: 'Approved', decline: 'Declined', cancel: 'Cancelled' }[pending.action];
      toast(result.changed === false ? 'Already ' + done.toLowerCase() + '.' : done + (result.removedFromRadarr ? ' and removed from Radarr.' : '.'));
    });
    // Also after a failure: a cancel Seerr could not finish has still sent the households back to Get this.
    if (state.activeTab === 'requests') await loadRequests();
  }

  function heldRow(entry) {
    const title = titleText(entry);
    const release = node('button', { class: 'button primary', type: 'button', text: 'Release' });
    release.setAttribute('aria-label', 'Release ' + title);
    release.addEventListener('click', () => openRelease(entry));
    return node('article', { class: 'request-row' }, [
      node('div', { class: 'grant-main' }, [
        node('div', { class: 'grant-title' }, [node('h3', { text: title, title }), node('span', { class: 'type', text: entry.mediaType === 'movie' ? 'Film' : 'Series' })]),
        node('span', { class: 'meta', text: 'Cancelled ' + entry.cancelledAt.slice(0, 10) + (entry.grantedAt ? ' · arrived ' + entry.grantedAt.slice(0, 10) : '') }),
      ]),
      node('div', { class: 'grant-section' }, [node('strong', { text: 'Who can watch' }), node('small', { text: 'Nobody but Jellyfin administrators' })]),
      node('div', { class: 'pill-row' }, [node('span', { class: 'pill held', text: 'Held' })]),
      node('div', { class: 'card-actions' }, [release]),
    ]);
  }

  function openRelease(entry) {
    state.pendingRelease = entry;
    byId('release-title').textContent = 'Release ' + titleText(entry);
    byId('release-text').textContent = 'The households you choose can watch it. Everyone else still cannot.';
    byId('release-error').textContent = '';
    byId('release-options').replaceChildren(...state.groups.map((group) => checkOption('release-household', group.id, group.name, group.id, false)));
    byId('release-dialog').showModal();
  }

  async function confirmRelease(event) {
    event.preventDefault();
    const entry = state.pendingRelease;
    if (!entry) return;
    const householdIds = checkedValues('release-household');
    if (!householdIds.length) {
      byId('release-error').textContent = 'Choose at least one household.';
      return;
    }
    await busy(async (live) => {
      await api('/v1/app/held/' + encodeURIComponent(entry.requestId) + '/release', { method: 'POST', body: JSON.stringify({ householdIds }) });
      live();
      state.pendingRelease = null;
      byId('release-dialog').close();
      toast('Released to ' + householdIds.map(householdName).join(', ') + '.');
    });
    if (state.activeTab === 'requests') await loadRequests();
  }

  // The Users tab: Seerr's request permissions (GET /v1/seerr/permissions), loaded when it is opened (and refreshed),
  // never with the rest: it reads Seerr. Nothing is shown that Seerr did not say: a failure lists nobody.
  const PARTIAL_TEXT = { partial_movie: 'Partial (movies only)', partial_tv: 'Partial (TV only)' };
  const IMPLICIT_TEXT = { admin: 'Auto-approves (admin)', manage_requests: 'Auto-approves (admin)' };

  function seerrPermissionsBusy(busy) {
    byId('refresh-seerr-permissions').disabled = busy;
    byId('users-panel').querySelectorAll('input[role="switch"]').forEach((control) => { control.disabled = busy || control.dataset.readOnly === 'true'; });
  }

  function permissionsSummary(permissions) {
    const auto = { on: 'on', off: 'off', partial_movie: 'for movies only', partial_tv: 'for TV only' }[permissions.autoApprove] || permissions.autoApprove;
    return 'Can request ' + (permissions.canRequest ? 'on' : 'off') + ', Auto-approve ' + auto;
  }

  async function showSeerrDefaultsHint() {
    const hint = byId('seerr-defaults-hint');
    byId('seerr-defaults-link').hidden = !state.seerrImportAvailable;
    hint.textContent = state.seerrImportAvailable ? 'Seerr gives imported users its defaults for new users.' : '';
    if (!state.seerrImportAvailable) return;
    // During a save the defaults may be changing: read them once it ends (it reads them again if the dialog is open).
    if (seerrSync.saving) return;
    const epoch = sessionEpoch;
    const generation = ++seerrSync.hint;
    try {
      const body = await api('/v1/seerr/permissions/defaults');
      assertSession(epoch);
      if (generation !== seerrSync.hint) return;
      hint.textContent = 'Seerr gives imported users its defaults for new users: ' + permissionsSummary(body.defaults) + '.';
    } catch (error) {
      if (error.stale || generation !== seerrSync.hint) return;
      hint.textContent = 'Seerr gives imported users its defaults for new users (they could not be read just now).';
    }
  }

  async function loadSeerrPermissions() {
    if (seerrSync.saving) { seerrSync.refreshQueued = true; return; }
    const epoch = sessionEpoch;
    const generation = ++seerrSync.read;
    seerrSync.loading = true;
    byId('seerr-permissions-status').textContent = 'Loading…';
    try {
      const body = await api('/v1/seerr/permissions');
      assertSession(epoch);
      if (generation !== seerrSync.read) return;
      seerrSync.loading = false;
      state.seerrPermissions = body;
      state.seerrPermissionsError = '';
      state.seerrPermissionsOff = false;
    } catch (error) {
      if (error.stale || generation !== seerrSync.read) return;
      seerrSync.loading = false;
      state.seerrPermissions = null;
      state.seerrPermissionsOff = error.code === 'seerr_not_configured';
      state.seerrPermissionsError = error.message;
      if (error.status === 401) return;
    }
    renderSeerrPermissions();
  }

  // One switch (a checkbox with role=switch). A partial state shows as mixed and reads as its text until it is flipped.
  function permissionSwitch(options) {
    const input = node('input', { type: 'checkbox' });
    input.setAttribute('role', 'switch');
    input.dataset.key = options.key;
    input.checked = options.checked;
    input.disabled = Boolean(options.readOnly);
    input.dataset.readOnly = String(Boolean(options.readOnly));
    if (options.partial) {
      input.indeterminate = true;
      input.setAttribute('aria-checked', 'mixed');
    }
    input.setAttribute('aria-label', options.label + ' for ' + options.who);
    if (options.onChange) input.addEventListener('change', () => options.onChange(input));
    return node('label', { class: 'check' + (options.readOnly ? ' read-only' : '') }, [input, node('span', {}, [node('strong', { text: options.label })].concat(options.note ? [node('small', { text: options.note })] : []))]);
  }

  function permissionSwitches(permissions, scope, who, path) {
    const typed = [permissions.requestMovie ? 'films' : '', permissions.requestTv ? 'series' : ''].filter(Boolean).join(' and ');
    const requestNote = permissions.implicit === 'admin' ? 'Seerr administrator' : permissions.implicit ? 'Manages requests in Seerr' : !permissions.canRequest && typed ? 'Seerr still allows ' + typed + ' (set in Seerr)' : '';
    const autoNote = permissions.implicit ? IMPLICIT_TEXT[permissions.implicit] : PARTIAL_TEXT[permissions.autoApprove] || '';
    const save = (field) => (input) => changePermission(input, path, field, who);
    return node('div', { class: 'seerr-switches' }, [
      permissionSwitch({ key: scope + ':canRequest', label: 'Can request', who, checked: permissions.canRequest, readOnly: !permissions.editable.canRequest, note: requestNote, onChange: save('canRequest') }),
      permissionSwitch({ key: scope + ':autoApprove', label: 'Auto-approve', who, checked: permissions.autoApprove === 'on', partial: !permissions.implicit && Boolean(PARTIAL_TEXT[permissions.autoApprove]), readOnly: !permissions.editable.autoApprove, note: autoNote, onChange: save('autoApprove') }),
    ]);
  }

  async function changePermission(input, path, field, who) {
    const value = input.checked;
    const key = input.dataset.key;
    const epoch = sessionEpoch;
    if (field === 'autoApprove' && value) {
      const confirmed = await confirmAction({ eyebrow: 'Seerr permissions', title: 'Turn on auto-approve?', text: (who === 'new Seerr users' ? 'Requests from users Seerr imports or creates from now on' : 'Requests from ' + who) + ' will go straight to Radarr or Sonarr, without waiting for an administrator.', confirm: 'Turn on', danger: false });
      if (epoch !== sessionEpoch) return;
      if (!confirmed) { renderSeerrPermissions(key); return; }
    }
    if (seerrSync.saving) { renderSeerrPermissions(key); return; }
    seerrSync.saving = true;
    // A read still in flight may have been answered before this save: drop it, and read again once the save ends.
    if (seerrSync.loading) seerrSync.refreshQueued = true;
    seerrSync.read += 1;
    seerrSync.hint += 1;
    seerrSync.loading = false;
    seerrPermissionsBusy(true);
    let reload = false;
    try {
      const result = await api(path, { method: 'PUT', body: JSON.stringify({ [field]: value }) });
      assertSession(epoch);
      if (state.seerrPermissions) {
        if (path === '/v1/seerr/permissions/defaults') state.seerrPermissions.defaults = result.permissions;
        else {
          const user = state.seerrPermissions.users.find((entry) => entry.seerr && entry.seerr.id === result.seerrUserId);
          if (user) user.seerr = Object.assign({ id: result.seerrUserId }, result.permissions);
        }
      }
      toast(result.changed ? 'Saved in Seerr for ' + who + '.' : 'Seerr already had that for ' + who + '.');
    } catch (error) {
      // An ended or new session has already reset the coordination and unlocked the controls (resetSeerrSync), and
      // may have a save of its own running: nothing of this one is touched.
      if (error.stale || epoch !== sessionEpoch) return;
      toast(error.message, true, error.detail);
      // Seerr may have changed meanwhile: show what it has now rather than what was asked.
      reload = true;
    }
    seerrSync.saving = false;
    seerrPermissionsBusy(false);
    const queued = seerrSync.refreshQueued;
    seerrSync.refreshQueued = false;
    // An open create-user dialog shows the defaults: a hint read during the save waited, or was dropped. Read again.
    if (byId('user-dialog').open) showSeerrDefaultsHint();
    if (reload || queued) await loadSeerrPermissions();
    renderSeerrPermissions(key);
  }

  function renderSeerrPermissions(focusKey) {
    const list = byId('seerr-users-list');
    const status = byId('seerr-permissions-status');
    const data = state.seerrPermissions;
    byId('seerr-defaults').hidden = !data;
    if (!data) {
      status.textContent = '';
      list.replaceChildren(node('div', { class: 'empty' }, [
        node('strong', { text: state.seerrPermissionsOff ? 'Seerr is not configured' : 'Seerr permissions are unavailable' }),
        node('span', { text: state.seerrPermissionsOff ? 'Set up Seerr in JellyPass to manage who may request and whose requests are approved at once.' : (state.seerrPermissionsError || 'Seerr could not be read.') + ' Nothing is shown until Seerr answers.' }),
      ]));
      seerrPermissionsBusy(seerrSync.saving);
      return;
    }
    const linked = data.users.filter((user) => user.seerr).length;
    status.textContent = data.users.length + ' Jellyfin user' + (data.users.length === 1 ? '' : 's') + ', ' + linked + ' in Seerr.';
    byId('seerr-defaults-switches').replaceChildren(permissionSwitches(data.defaults, 'defaults', 'new Seerr users', '/v1/seerr/permissions/defaults'));
    list.replaceChildren(...data.users.map((user) => {
      const meta = (user.seerr ? 'Seerr user ' + user.seerr.id : 'No Seerr user is linked to this Jellyfin user') + (user.isJellyfinAdministrator ? ' · Jellyfin administrator' : '');
      const controls = user.seerr
        ? permissionSwitches(user.seerr, 'user:' + user.jellyfinUserId, user.name, '/v1/seerr/permissions/users/' + encodeURIComponent(user.jellyfinUserId))
        : node('span', { class: 'meta not-in-seerr', text: 'Not in Seerr' });
      return node('article', { class: 'request-row seerr-user' }, [
        node('div', { class: 'grant-main' }, [node('div', { class: 'grant-title' }, [node('h3', { text: user.name, title: user.name })]), node('span', { class: 'meta', text: meta })]),
        controls,
      ]);
    }));
    seerrPermissionsBusy(seerrSync.saving);
    if (focusKey) {
      const target = Array.from(byId('users-panel').querySelectorAll('input[role="switch"]')).find((input) => input.dataset.key === focusKey);
      if (target && !target.disabled) target.focus();
    }
  }

  function activateTab(tab) {
    if (state.activeTab === 'library' && tab !== 'library') resetLibraryView();
    state.activeTab = tab;
    document.querySelectorAll('.tabs button').forEach((entry) => entry.classList.toggle('active', entry.dataset.tab === tab));
    const copy = heroCopy[tab];
    byId('hero-eyebrow').textContent = copy[0];
    byId('hero-title').textContent = copy[1];
    byId('hero-subtitle').textContent = copy[2];
    byId('dashboard-panel').hidden = tab !== 'dashboard';
    byId('grants-panel').hidden = tab !== 'grants';
    byId('library-panel').hidden = tab !== 'library';
    byId('groups-panel').hidden = tab !== 'groups';
    byId('requests-panel').hidden = tab !== 'requests';
    byId('users-panel').hidden = tab !== 'users';
    if (tab === 'requests') loadRequests();
    if (tab === 'users') loadSeerrPermissions();
    scrollToTop();
  }

  byId('run-self-check').addEventListener('click', async () => {
    const button = byId('run-self-check');
    const output = byId('self-check-results');
    button.disabled = true;
    output.textContent = 'Checking configured services…';
    try {
      const answer = await api('/v1/self-check', { method: 'POST' });
      output.replaceChildren(...answer.results.map((entry) => node('p', { text: entry.status.toUpperCase() + ' — ' + entry.check + ': ' + entry.explanation })));
    } catch (error) {
      if (error.stale) return;
      output.replaceChildren(node('p', { class: 'self-check-error', text: error.message }), ...(error.detail ? [node('small', { class: 'self-check-detail', text: error.detail })] : []));
    } finally { button.disabled = false; }
  });
  document.querySelectorAll('.tabs button').forEach((button) => button.addEventListener('click', () => activateTab(button.dataset.tab)));

  scrollToTop();
  const firstEpoch = sessionEpoch;
  api('/auth/session')
    .then(() => { assertSession(firstEpoch); return load(); })
    .then(() => { assertSession(firstEpoch); setConnected(true); })
    .catch((error) => {
      if (error.stale || firstEpoch !== sessionEpoch) return;
      // A session Jellyfin could not check is kept: the notice is shown and the check retried.
      if (error.status === 503 && error.code === 'session_check_unavailable') sessionUnavailable();
      else setConnected(false);
    });
})();
`;
