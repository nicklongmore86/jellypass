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

/**
 * TV pairing's approval page (docs/household-access.md, "Pairing a TV"), at /jellypass/household/pair on a household
 * address where pairing is available: a browser signed in to the household approves a code its TV shows. A browser not
 * signed in enters the household password first, on this page, and the code stays where it was. A code can come in
 * the link's fragment (`#BCDF-GHJK`), which no request carries; it is always shown, and approved only by a press.
 * After Approve the page waits for the TV and says what came of it: paired, failed (with the code field ready for a
 * new code), or could not be confirmed. It asks every few seconds, and at once when the page is shown again.
 */
export const PAIR_PAGE_PATH = '/jellypass/household/pair';

/** The approval page's HTML (exported for tests). */
export const PAIR_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Pair a TV</title>
<link rel="stylesheet" href="/jellypass/household/pair.css">
<script defer src="/jellypass/household/pair.js"></script>
</head>
<body>
<main class="card" aria-labelledby="title">
  <h1 id="title">Pair a TV</h1>
  <p id="status" class="status" role="status" aria-live="polite">Checking this device…</p>
  <form id="unlock" class="unlock" hidden novalidate>
    <p class="intro">First, enter your household's password to sign this browser in. Then you can approve your TV.</p>
    <label for="password">Household password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" aria-describedby="unlock-error" spellcheck="false">
    <p id="unlock-error" class="error" role="alert" aria-live="assertive"></p>
    <button id="unlock-submit" type="submit">Sign in</button>
  </form>
  <form id="enter" hidden novalidate>
    <p id="enter-note" class="note" role="alert"></p>
    <p class="intro warning">Approve only a code you can see on your own TV right now.</p>
    <label for="code">Code on your TV</label>
    <input id="code" name="code" type="text" inputmode="text" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" maxlength="32" placeholder="XXXX-XXXX" enterkeyhint="go" aria-describedby="code-hint code-error">
    <p id="code-hint" class="hint">Eight letters, as your TV shows them. This page is at <strong id="here"></strong>; your TV shows the address to open.</p>
    <p id="code-error" class="error" role="alert" aria-live="assertive"></p>
    <button id="check" type="submit">Continue</button>
  </form>
  <section id="confirm" hidden aria-labelledby="confirm-title">
    <h2 id="confirm-title" tabindex="-1">Is this code on your TV right now?</h2>
    <p id="shown-code" class="code" aria-label=""></p>
    <p id="pairing-info" class="device"></p>
    <p class="warning">Approve only a code you can see on your own TV right now.</p>
    <p id="approve-error" class="error" role="alert" aria-live="assertive"></p>
    <button id="approve" type="button">Approve this TV</button>
    <button id="cancel" type="button" class="secondary">Not this code</button>
  </section>
  <section id="waiting" hidden aria-labelledby="waiting-title">
    <h2 id="waiting-title" tabindex="-1">Waiting for your TV…</h2>
    <p class="intro">You approved the code. Your TV connects on its own within a few seconds: keep this page open to see that it worked.</p>
  </section>
  <section id="done" hidden aria-labelledby="done-title">
    <h2 id="done-title" tabindex="-1">Your TV is paired</h2>
    <p class="intro">Choose your profile on the TV. You can close this page.</p>
  </section>
  <section id="unknown" hidden aria-labelledby="unknown-title">
    <h2 id="unknown-title" tabindex="-1">This couldn’t be confirmed</h2>
    <p class="intro">This page couldn’t find out whether your TV is paired. Look at the TV: if it lists your profiles, it is paired. If it shows a new code, enter that code here.</p>
    <button id="again" type="button">Enter a code</button>
  </section>
  <section id="unavailable" hidden>
    <p id="unavailable-text">Pairing a TV is not available on this address.</p>
  </section>
  <noscript><p class="error">This page needs JavaScript to pair a TV.</p></noscript>
</main>
</body>
</html>
`;

const PAIR_STYLES = `${STYLES}.warning { color: var(--text); font-weight: 600; }
.note { color: var(--text); font-weight: 600; margin: 0 0 1rem; }
.note:empty { display: none; }
.code { font: 700 2rem/1.2 ui-monospace, 'SF Mono', Menlo, Consolas, monospace; letter-spacing: 0.12em; text-align: center; margin: 0.5rem 0 1rem; padding: 0.75rem; border-radius: 12px; background: var(--surface-raised); border: 1px solid var(--hairline); }
#code { font: 700 1.4rem/1.2 ui-monospace, 'SF Mono', Menlo, Consolas, monospace; letter-spacing: 0.1em; text-transform: uppercase; }
#code::placeholder { color: var(--muted); opacity: 1; letter-spacing: 0.1em; }
h2:focus { outline: none; }
`;

/** The approval page's script (exported for tests). */
export const PAIR_SCRIPT = `'use strict';
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var LETTERS = /^[BCDFGHJKLMNPQRSTVWXZ]{8}$/;
  var clean = function (value) { return String(value || '').replace(/[\\s-]/g, '').toUpperCase(); };
  var format = function (value) { var code = clean(value); return code.length > 4 ? code.slice(0, 4) + '-' + code.slice(4) : code; };
  // A code in the link's fragment (#BCDF-GHJK or #code=BCDF-GHJK): no request carries it.
  var linked = (function () {
    var text = location.hash.replace(/^#/, '').replace(/^code=/i, '');
    try { text = decodeURIComponent(text); } catch (error) { text = ''; }
    return clean(text).slice(0, 12);
  })();
  var here = location.host;
  var status = $('status');
  var codeInput = $('code');
  var password = $('password');
  var current = '';
  $('here').textContent = here;
  var call = function (path, body, signal) {
    return fetch('/jellypass/household/v1/' + path, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: body === undefined ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal
    });
  };
  var show = function (state, message) {
    if (state !== 'waiting') stopWatching();
    ['unlock', 'enter', 'confirm', 'waiting', 'done', 'unknown', 'unavailable'].forEach(function (id) { $(id).hidden = id !== state; });
    status.textContent = message || '';
  };
  // After Approve: what came of the code, asked every POLL_MS, one request at a time, and at once when the page is shown
  // again (a phone that slept). A request not answered within ASK_TIMEOUT_MS counts as a failure and is no longer waited
  // for (its late answer is dropped); MOST_FAILURES in a row, or WAIT_MOST_MS after Approve, is "couldn't confirm", by a
  // deadline timer of its own (checked again before every request and when the page is shown, as a sleeping phone
  // delays timers). Anything the server can't answer for (no such outcome, signed out, a restart) is "couldn't confirm".
  var POLL_MS = 3000;
  var ASK_TIMEOUT_MS = 10000;
  var WAIT_MOST_MS = 120000;
  var MOST_FAILURES = 5;
  var watching = null;
  var stopWatching = function () {
    var run = watching;
    watching = null;
    if (!run) return;
    clearTimeout(run.timer);
    clearTimeout(run.limit);
    clearTimeout(run.deadline);
    if (run.abort) run.abort();
  };
  var watch = function (code) {
    stopWatching();
    var run = { timer: 0, limit: 0, deadline: 0, started: Date.now(), failures: 0, request: null, abort: null };
    watching = run;
    run.late = function () { return Date.now() - run.started >= WAIT_MOST_MS; };
    var next = function () {
      if (watching !== run) return;
      if (run.late()) return finish('unknown');
      run.timer = setTimeout(run.ask, POLL_MS);
    };
    var failure = function () {
      run.failures += 1;
      if (run.failures >= MOST_FAILURES) return finish('unknown');
      next();
    };
    // Whether this request is the one asked now, still before its time limit; if so it is over.
    var settled = function (request) {
      if (watching !== run || run.request !== request) return false;
      clearTimeout(run.limit);
      run.request = null;
      run.abort = null;
      return true;
    };
    run.ask = function () {
      if (watching !== run || run.request) return;
      if (run.late()) return finish('unknown');
      clearTimeout(run.timer);
      var request = {};
      var controller = typeof AbortController === 'function' ? new AbortController() : null;
      run.request = request;
      run.abort = controller ? function () { try { controller.abort(); } catch (error) { /* already over */ } } : null;
      run.limit = setTimeout(function () {
        var abort = run.abort;
        if (!settled(request)) return;
        if (abort) abort();
        failure();
      }, ASK_TIMEOUT_MS);
      call('pairings/outcome', { code: code }, controller ? controller.signal : undefined).then(function (response) {
        return response.json().catch(function () { return {}; }).then(function (body) {
          if (!settled(request)) return;
          var outcome = response.ok && body ? body.outcome : undefined;
          if (outcome === 'paired' || outcome === 'failed') return finish(outcome);
          if (outcome === 'waiting') { run.failures = 0; return next(); }
          if (response.status === 404 || response.status === 401 || response.status === 403) return finish('unknown');
          failure();
        });
      }).catch(function () {
        if (settled(request)) failure();
      });
    };
    run.deadline = setTimeout(function () { if (watching === run) finish('unknown'); }, WAIT_MOST_MS);
    run.timer = setTimeout(run.ask, POLL_MS);
  };
  var finish = function (outcome) {
    stopWatching();
    if (outcome === 'paired') {
      show('done');
      $('done-title').focus();
    } else if (outcome === 'failed') {
      current = '';
      enter('', '', 'Your TV didn\u2019t connect, so it isn\u2019t paired. Show a new code on the TV and enter it here.');
    } else {
      show('unknown');
      $('unknown-title').focus();
    }
  };
  // Shown again (a phone that woke): past the deadline that is "couldn't confirm" at once, else ask now.
  document.addEventListener('visibilitychange', function () {
    if (document.hidden || !watching) return;
    if (watching.late()) finish('unknown');
    else watching.ask();
  });
  window.addEventListener('pagehide', function () { stopWatching(); });
  var unavailable = function (later) {
    $('unavailable-text').textContent = later ? 'Pairing a TV is not available on this address right now. Try again shortly.' : 'Pairing a TV is not available on this address.';
    show('unavailable');
  };
  var minutes = function (response, body) {
    var seconds = Number(response.headers.get('Retry-After')) || (body && Number(body.retryAfterSeconds)) || 0;
    return seconds > 90 ? Math.ceil(seconds / 60) + ' minutes' : seconds > 0 ? seconds + ' seconds' : 'a few minutes';
  };
  // What every refusal of a code says. Returns true when it was shown as an error on the code; otherwise the page moved on.
  var refusal = function (response, body, target) {
    if (response.status === 401) { load('This browser is no longer signed in to the household. Enter the household password, then approve the code.'); return false; }
    if (response.status === 503 || (response.status === 404 && !(body && body.error === 'pairing_not_found'))) { unavailable(response.status === 503); return false; }
    target.textContent = response.status === 404
      ? 'That code is not waiting to be approved here. Check it against the code on your TV right now: a code lasts 10 minutes and works once, and your TV can show a new one. If your TV shows an address other than ' + here + ', open that address instead.'
      : response.status === 429 ? 'Too many codes that did not work. Wait ' + minutes(response, body) + ', then try again.'
      : 'That did not work just now. Try again shortly.';
    return true;
  };
  var enter = function (message, error, note) {
    show('enter', message);
    codeInput.value = format(current);
    lastValue = codeInput.value;
    $('enter-note').textContent = note || '';
    $('code-error').textContent = error || '';
    if (error) codeInput.setAttribute('aria-invalid', 'true');
    codeInput.focus();
  };
  var look = function () {
    var button = $('check');
    button.disabled = true;
    $('code-error').textContent = '';
    return call('pairings/look', { code: current }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (body) {
        if (response.ok) {
          show('confirm');
          $('shown-code').textContent = format(current);
          $('shown-code').setAttribute('aria-label', 'Code ' + current.split('').join(' '));
          var since = new Date(body.createdAt);
          $('pairing-info').textContent = (body.label || 'TV') + (isNaN(since.getTime()) ? '' : ', showing this code since ' + since.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
          $('approve-error').textContent = '';
          $('confirm-title').focus();
          return;
        }
        if (refusal(response, body, $('code-error'))) enter('', $('code-error').textContent);
      });
    }, function () {
      enter('', 'This address cannot be reached. Check the connection and try again.');
    }).then(function () { button.disabled = false; });
  };
  var load = function (message) {
    return call('status').then(function (response) { return response.ok ? response.json() : Promise.reject(response.status); }).then(function (state) {
      if (state.pairing !== true) return unavailable(state.pairing === false);
      if (!state.unlocked) {
        show('unlock', message);
        password.focus();
        return;
      }
      if (LETTERS.test(current)) {
        codeInput.value = format(current);
        lastValue = codeInput.value;
        status.textContent = message || '';
        return look();
      }
      enter(message);
    }, function () {
      unavailable(true);
    });
  };
  $('unlock').addEventListener('submit', function (event) {
    event.preventDefault();
    var error = $('unlock-error');
    var submit = $('unlock-submit');
    error.textContent = '';
    if (!password.value) {
      error.textContent = 'Enter the household password.';
      password.setAttribute('aria-invalid', 'true');
      password.focus();
      return;
    }
    submit.disabled = true;
    call('unlock', { password: password.value }).then(function (response) {
      if (response.ok) {
        password.value = '';
        return load('This browser is signed in to the household.');
      }
      var wait = Number(response.headers.get('Retry-After'));
      error.textContent = response.status === 401 ? 'That household password is not right. Check it and try again.'
        : response.status === 429 ? 'Too many tries. Wait ' + (wait > 0 ? wait + ' seconds' : 'a moment') + ' and try again.'
        : 'Signing in did not work just now. Try again shortly.';
      password.setAttribute('aria-invalid', 'true');
      password.focus();
    }, function () {
      error.textContent = 'This address cannot be reached. Check the connection and try again.';
    }).then(function () { submit.disabled = false; });
  });
  password.addEventListener('input', function () { password.removeAttribute('aria-invalid'); });
  // The code field as the TV shows the code: capitals, with the hyphen after the fourth letter added as it is typed (the
  // empty field shows it in its placeholder). Spaces, hyphens and other marks typed or pasted are dropped, and so is
  // anything past eight letters; the caret stays where it was among the letters. Deleting the hyphen deletes the letter
  // beside it. Nothing is changed while a keyboard is composing a word (predictive input), only once it is done. The
  // field stays one plain text field: if this does not run, what was typed is read by clean() as before.
  var KEPT = /[A-Z0-9]/;
  var lastValue = '';
  var keep = function (text) {
    var kept = '';
    var upper = String(text).toUpperCase();
    for (var i = 0; i < upper.length && kept.length < 8; i += 1) if (KEPT.test(upper.charAt(i))) kept += upper.charAt(i);
    return kept;
  };
  var reformat = function (inputType) {
    try {
      var raw = codeInput.value;
      var caret = typeof codeInput.selectionStart === 'number' ? codeInput.selectionStart : raw.length;
      var letters = keep(raw);
      var at = keep(raw.slice(0, caret)).length;
      var deleting = /^delete/.test(inputType || '');
      // Only the hyphen went: the letter on that side goes with it.
      if (deleting && letters === keep(lastValue) && raw.length < lastValue.length) {
        if (/Backward/.test(inputType) && at > 0) { letters = letters.slice(0, at - 1) + letters.slice(at); at -= 1; }
        else if (/Forward/.test(inputType)) letters = letters.slice(0, at) + letters.slice(at + 1);
      }
      var value = letters.length > 4 ? letters.slice(0, 4) + '-' + letters.slice(4) : letters.length === 4 && !deleting && at === 4 ? letters + '-' : letters;
      var place = at > 4 || (at === 4 && value.length === 5) ? at + 1 : at;
      lastValue = value;
      if (value === raw && place === caret) return;
      codeInput.value = value;
      if (document.activeElement === codeInput && codeInput.setSelectionRange) codeInput.setSelectionRange(place, place);
    } catch (error) {
      lastValue = codeInput.value;
    }
  };
  codeInput.addEventListener('input', function (event) {
    codeInput.removeAttribute('aria-invalid');
    if (event.isComposing) return;
    reformat(event.inputType);
  });
  codeInput.addEventListener('compositionend', function () { reformat('insertCompositionText'); });
  $('enter').addEventListener('submit', function (event) {
    event.preventDefault();
    current = clean(codeInput.value);
    if (!LETTERS.test(current)) return enter('', 'Enter the eight letters your TV shows, such as BCDF-GHJK.');
    look();
  });
  $('cancel').addEventListener('click', function () { current = ''; enter(); });
  $('again').addEventListener('click', function () { current = ''; enter(); });
  $('approve').addEventListener('click', function () {
    var button = $('approve');
    button.disabled = true;
    $('approve-error').textContent = '';
    call('pairings/approve', { code: current }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (body) {
        if (response.ok) {
          // The code is used: a reload must not look it up again. Approved is not paired: the TV has to connect.
          if (history.replaceState) history.replaceState(null, '', location.pathname);
          show('waiting');
          $('waiting-title').focus();
          watch(current);
          return;
        }
        if (refusal(response, body, $('approve-error'))) enter('', $('approve-error').textContent);
      });
    }, function () {
      $('approve-error').textContent = 'This address cannot be reached. Check the connection and try again.';
    }).then(function () { button.disabled = false; });
  });
  current = linked;
  load();
})();
`;

const PAIR_FILES: Record<string, { body: Buffer; type: string }> = {
  [PAIR_PAGE_PATH]: { body: Buffer.from(PAIR_PAGE), type: 'text/html; charset=utf-8' },
  [`${LOGIN_PAGE_PATH}pair.css`]: { body: Buffer.from(PAIR_STYLES), type: 'text/css; charset=utf-8' },
  [`${LOGIN_PAGE_PATH}pair.js`]: { body: Buffer.from(PAIR_SCRIPT), type: 'text/javascript; charset=utf-8' },
};

/**
 * Answers a GET or HEAD for the approval page or one of its files at its exact path and returns true; false for any
 * other path. The caller serves it only where pairing is available. The household sign-in page's headers.
 */
export function servePairPage(request: IncomingMessage, response: ServerResponse, pathname: string): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  const file = PAIR_FILES[pathname];
  if (!file) return false;
  writeWhole(request, response, 200, { 'Content-Type': file.type, ...NEVER_STORE, ...SECURITY_HEADERS }, file.body);
  return true;
}

/** Every file the approval page has, for tests. */
export function pairPagePaths(): string[] {
  return Object.keys(PAIR_FILES);
}
