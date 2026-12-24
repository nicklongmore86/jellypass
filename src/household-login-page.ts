/**
 * The household sign-in page (docs/household-access.md, "Household sign-in"), served on every household address at
 * /jellypass/household/: one form for the household password, used by Jellyfin web and the household app alike, and,
 * on a device that is already signed in, a way back to its profiles and a separate action that signs the device out of
 * the household. It names no one and needs nothing from Jellyfin; everything it shows comes from
 * /jellypass/household/v1/status. Its own files only, under the household app's strict Content-Security-Policy.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { APP_PERMISSIONS_POLICY, NEVER_STORE } from './app-assets.js';
import { writeWhole } from './html-response.js';

export const LOGIN_PAGE_PATH = '/jellypass/household/';

const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const SECURITY_HEADERS = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': APP_PERMISSIONS_POLICY,
} as const;

const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Household sign-in</title>
<link rel="stylesheet" href="/jellypass/household/household.css">
<script defer src="/jellypass/household/household.js"></script>
</head>
<body>
<main class="card" aria-labelledby="title">
  <h1 id="title">Household sign-in</h1>
  <p id="status" class="status" role="status" aria-live="polite">Checking this device…</p>
  <form id="unlock" class="unlock" hidden novalidate>
    <p class="intro">Enter your household's password to use this device. You only need to do this once on each device.</p>
    <label for="password">Household password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required aria-describedby="error" spellcheck="false">
    <p id="error" class="error" role="alert" aria-live="assertive"></p>
    <button id="submit" type="submit">Sign in</button>
  </form>
  <section id="signed-in" class="signed-in" hidden aria-labelledby="signed-in-title">
    <h2 id="signed-in-title">This device is signed in</h2>
    <p id="device" class="device"></p>
    <a id="continue" class="button" href="/web/">Choose a profile</a>
    <button id="sign-out" type="button" class="secondary">Sign this device out of the household</button>
    <p class="hint">Signing this device out ends every profile on it. You will need the household password to use it again.</p>
  </section>
  <section id="not-set-up" hidden>
    <p>Household sign-in is not set up for this address.</p>
    <a id="continue-open" class="button" href="/web/">Continue</a>
  </section>
  <noscript><p class="error">This page needs JavaScript to sign in.</p></noscript>
</main>
</body>
</html>
`;

const STYLES = `:root {
  color-scheme: dark;
  --bg: #000b25;
  --surface: #0b1838;
  --surface-raised: #13224a;
  --hairline: rgb(150 175 225 / 0.22);
  --text: #eaf2ff;
  --muted: #a9bad8;
  --accent: #00a4dc;
  --accent-text: #35b8e8;
  --on-accent: #000b25;
  --error: #fecdd3;
  --error-bg: #4d1c24;
  --font: -apple-system, BlinkMacSystemFont, 'SF Pro Text', system-ui, 'Segoe UI', Roboto, sans-serif;
}
* { box-sizing: border-box; }
html, body { margin: 0; min-height: 100%; background: var(--bg); color: var(--text); font: 1rem/1.5 var(--font); }
body { display: grid; place-items: center; min-height: 100vh; padding: 1.5rem; }
.card { width: 100%; max-width: 26rem; background: var(--surface); border: 1px solid var(--hairline); border-radius: 20px; padding: 2rem 1.5rem; }
h1 { margin: 0 0 0.5rem; font-size: 1.6rem; font-weight: 700; }
h2 { margin: 0 0 0.5rem; font-size: 1.2rem; }
.status, .intro, .hint, .device { color: var(--muted); margin: 0 0 1rem; }
.signed-in .hint { margin: 0.75rem 0 0; font-size: 0.875rem; }
.status:empty { display: none; }
label { display: block; font-weight: 600; margin-bottom: 0.4rem; }
input { width: 100%; font: inherit; color: var(--text); background: var(--surface-raised); border: 1px solid var(--hairline); border-radius: 12px; padding: 0.8rem 0.9rem; min-height: 3rem; }
input:focus-visible, button:focus-visible, .button:focus-visible { outline: 3px solid var(--accent-text); outline-offset: 2px; }
.error { color: var(--error); background: var(--error-bg); border-radius: 12px; padding: 0.6rem 0.8rem; margin: 0.8rem 0 0; }
.error:empty { display: none; }
button, .button { display: block; width: 100%; margin-top: 1rem; min-height: 3rem; border-radius: 12px; border: 0; font: inherit; font-weight: 700; text-align: center; text-decoration: none; padding: 0.75rem 1rem; cursor: pointer; background: var(--accent); color: var(--on-accent); }
button:disabled { opacity: 0.6; cursor: progress; }
.secondary { background: transparent; color: var(--accent-text); border: 1px solid var(--hairline); }
[hidden] { display: none !important; }
`;

/** The page's script (exported for tests, which run it against a stand-in page). */
export const PAGE_SCRIPT = `'use strict';
(function () {
  var params = new URLSearchParams(location.search);
  // Only back into this address's own Jellyfin web or household app: never another site, never a scheme.
  var asked = params.get('next') || '';
  var next = /^\\/(web\\/|web$|jellypass\\/app\\/)/.test(asked) && asked.indexOf('//') < 0 && asked.indexOf('\\\\') < 0 ? asked : '/web/';
  var $ = function (id) { return document.getElementById(id); };
  var status = $('status');
  var form = $('unlock');
  var input = $('password');
  var error = $('error');
  var submit = $('submit');
  $('continue').href = next;
  $('continue-open').href = next;
  var call = function (path, body) {
    return fetch('/jellypass/household/v1/' + path, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: body === undefined ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  };
  var show = function (state, message) {
    form.hidden = state !== 'form';
    $('signed-in').hidden = state !== 'signed-in';
    $('not-set-up').hidden = state !== 'not-set-up';
    status.textContent = message || '';
  };
  var describe = function (device) {
    if (!device) return '';
    var since = new Date(device.createdAt);
    return device.label + (isNaN(since.getTime()) ? '' : ', signed in on ' + since.toLocaleDateString());
  };
  var load = function (message) {
    return call('status').then(function (response) { return response.ok ? response.json() : Promise.reject(response.status); }).then(function (state) {
      if (state.unlocked) {
        $('device').textContent = describe(state.device);
        show('signed-in', message);
      } else if (!state.available) {
        show('not-set-up', message);
      } else {
        show('form', message);
        input.focus();
      }
    }, function () {
      show('form', 'This address cannot be checked right now. Try again shortly.');
    });
  };
  form.addEventListener('submit', function (event) {
    event.preventDefault();
    error.textContent = '';
    if (!input.value) {
      error.textContent = 'Enter the household password.';
      input.setAttribute('aria-invalid', 'true');
      input.focus();
      return;
    }
    submit.disabled = true;
    submit.textContent = 'Signing in…';
    call('unlock', { password: input.value }).then(function (response) {
      if (response.ok) {
        input.value = '';
        status.textContent = 'Signed in. Opening your profiles…';
        location.replace(next);
        return;
      }
      var wait = Number(response.headers.get('Retry-After'));
      return response.json().catch(function () { return {}; }).then(function (body) {
        error.textContent = response.status === 401 ? 'That household password is not right. Check it and try again.'
          : response.status === 429 ? 'Too many tries. Wait ' + (wait > 0 ? wait + ' seconds' : 'a moment') + ' and try again.'
          : response.status === 409 && body && body.error === 'household_sign_in_changed' ? 'Household sign-in changed while this device was signing in. Try again.'
          : response.status === 409 ? 'Household sign-in is not set up for this address.'
          : response.status === 503 && body && body.code === 'not_saved' ? 'JellyPass could not save this sign-in. Tell the server\u2019s administrator.'
          : 'Signing in did not work just now. Try again shortly.';
        input.setAttribute('aria-invalid', 'true');
        input.focus();
        input.select();
      });
    }, function () {
      error.textContent = 'This address cannot be reached. Check the connection and try again.';
    }).then(function () {
      submit.disabled = false;
      submit.textContent = 'Sign in';
    });
  });
  input.addEventListener('input', function () { input.removeAttribute('aria-invalid'); });
  $('sign-out').addEventListener('click', function () {
    var button = $('sign-out');
    button.disabled = true;
    // Signed out only when the server says so: any other answer says it did not work, or was not saved.
    call('sign-out', {}).then(function (response) {
      if (response.ok) return load('This device is signed out of the household.');
      if (response.status === 401) return load('This device was not signed in to the household.');
      return response.json().catch(function () { return {}; }).then(function (body) {
        // Signed out (refused, connections closed), not saved yet: the page shows the device's state as it is now, with that said.
        if (body && body.code === 'not_saved') return load('This device is signed out for now, but JellyPass could not save that, and keeps trying. Tell the server\u2019s administrator if this goes on.');
        status.textContent = 'Signing out did not work just now. Try again shortly.';
      });
    }, function () {
      status.textContent = 'Signing out did not work just now. Try again shortly.';
    }).then(function () { button.disabled = false; });
  });
  load();
})();
`;

const FILES: Record<string, { body: Buffer; type: string }> = {
  [LOGIN_PAGE_PATH]: { body: Buffer.from(PAGE), type: 'text/html; charset=utf-8' },
  [`${LOGIN_PAGE_PATH}household.css`]: { body: Buffer.from(STYLES), type: 'text/css; charset=utf-8' },
  [`${LOGIN_PAGE_PATH}household.js`]: { body: Buffer.from(PAGE_SCRIPT), type: 'text/javascript; charset=utf-8' },
};

/**
 * Answers a GET or HEAD for the page or one of its files at its exact path (`/jellypass/household` redirects to the page)
 * and returns true; false for any other path. Never stored by a browser or CDN: the page reads the device's state live.
 */
export function serveLoginPage(request: IncomingMessage, response: ServerResponse, pathname: string): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  if (pathname === LOGIN_PAGE_PATH.slice(0, -1)) {
    response.writeHead(308, { Location: LOGIN_PAGE_PATH, ...NEVER_STORE, ...SECURITY_HEADERS });
    response.end();
    return true;
  }
  const file = FILES[pathname];
  if (!file) return false;
  writeWhole(request, response, 200, { 'Content-Type': file.type, ...NEVER_STORE, ...SECURITY_HEADERS }, file.body);
  return true;
}

/** Every file the page has, for tests. */
export function loginPagePaths(): string[] {
  return Object.keys(FILES);
}
