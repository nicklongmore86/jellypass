#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const web = '/web/';
// The wrapper remembers this ID by address across process restarts.
const serverId = '6c672d73657373696f6e2d636865636b';
const maxVisits = 256;
const randomValue = /^[a-f0-9]{32}$/;
const cookieTests = [
  ['default', ''],
  ['lax', 'SameSite=Lax'],
  ['none', 'SameSite=None; Secure'],
  ['partitioned', 'SameSite=None; Secure; Partitioned'],
];
const makeSecret = () => randomBytes(16).toString('hex');
const storageKey = 'lg-session-check';

const page = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>LG session check</title>
<style>
body { background: #101217; color: #fff; font: 30px/1.35 sans-serif; margin: 2vh 4vw; }
h1 { font-size: 1.6em; margin: 0 0 .3em; }
p { margin: .25em 0; }
ul { margin: .25em 0; }
li { margin: .1em 0; }
#verdict { color: #ffdf78; font-weight: bold; }
#engine, #instructions { font-size: .8em; }
button { font: inherit; padding: .3em .8em; color: #101217; background: #fff; }
button:focus { outline: 4px solid #ffdf78; }
</style>
<h1>LG session check</h1>
<p id="verdict" role="status">Checking this device…</p>
<p id="run"></p>
<ul>
<li>Cookie without SameSite — <span id="default">Checking</span></li>
<li>Cookie SameSite=Lax — <span id="lax">Checking</span></li>
<li>Cookie SameSite=None Secure — <span id="none">Checking</span></li>
<li>Cookie SameSite=None Secure Partitioned — <span id="partitioned">Checking</span></li>
<li>localStorage — <span id="storage">Checking</span></li>
<li>In-page secret via custom header — <span id="header">Checking</span></li>
</ul>
<p id="engine"></p>
<p id="instructions">A repeat visit alone does not prove an app restart or TV power cycle.</p>
<button id="return" type="button">Return to server list</button>
<script>
(function () {
  'use strict';
  var cookieNames = ['default', 'lax', 'none', 'partitioned'];
  var unfinished = cookieNames.concat(['storage', 'header']);
  var returnButton = document.getElementById('return');
  returnButton.onclick = function () {
    window.top.postMessage({ type: 'selectServer' }, '*');
  };
  returnButton.focus();
  var visitId = '__VISIT_ID__';
  var secure = window.location.protocol === 'https:';
  var engine = navigator.userAgent.match(/(?:AppleWebKit|Chrome|Chromium|Firefox|Safari)\\/[\\d.]+/g);
  show('engine', 'Browser engine: ' + (engine ? engine.join(' · ') : navigator.userAgent));

  function show(id, value) {
    document.getElementById(id).textContent = value;
  }

  function request(path, header, callback, retry) {
    var xhr = new XMLHttpRequest();
    xhr.open('POST', path, true);
    xhr.timeout = 10000;
    xhr.setRequestHeader('X-LG-Session-Check', header);
    xhr.onload = function () {
      if (xhr.status !== 200) {
        failed(xhr.status === 429 && path.indexOf('session?') === 0
          ? 'Visit limit reached. Wait for the run to expire or restart the test server.'
          : null);
        return;
      }
      var data;
      try {
        data = JSON.parse(xhr.responseText);
      } catch (error) {
        failed();
        return;
      }
      callback(data);
    };
    xhr.onerror = xhr.ontimeout = function () {
      if (retry) {
        request(path, header, callback, false);
      } else {
        failed();
      }
    };
    xhr.send();
  }

  function failed(message) {
    var index;
    for (index = 0; index < unfinished.length; index += 1) {
      show(unfinished[index], 'Not tested');
    }
    show('verdict', message || 'Check did not finish. Reopen the test server and try again.');
    returnButton.focus();
  }

  function result(returned, saved) {
    if (returned) {
      return 'Came back';
    }
    return saved ? 'Saved now only' : 'Unavailable';
  }

  request('session?visit=' + visitId, 'start', function (visit) {
    var storageReturned = false;
    var storageSaved = false;
    try {
      storageReturned = visit.hasBaseline && window.localStorage.getItem('${storageKey}') === visit.storage;
      window.localStorage.setItem('${storageKey}', visit.storage);
      storageSaved = window.localStorage.getItem('${storageKey}') === visit.storage;
    } catch (error) {
      // Some iframe policies throw even when accessing the storage object.
    }

    var elapsed = visit.previousMs === null
      ? 'First visit'
      : (visit.previousMs / 1000).toFixed(1) + ' s since previous visit';
    show('run', 'Run ' + visit.run.slice(0, 8) + ' · Visit ' + visit.number + ' · ' + elapsed);
    show('storage', result(storageReturned, storageSaved));
    unfinished = cookieNames.concat(['header']);

    request('verify?run=' + visit.run + '&visit=' + visitId, visit.secret, function (verified) {
      var returnedCount = storageReturned ? 1 : 0;
      var index;
      var name;
      for (index = 0; index < cookieNames.length; index += 1) {
        name = cookieNames[index];
        if (!secure && (name === 'none' || name === 'partitioned')) {
          show(name, 'Invalid over plain HTTP');
        } else {
          var cookieReturned = visit.hasBaseline && visit.cookies[name];
          show(name, result(cookieReturned, verified.cookies[name]));
          if (cookieReturned) {
            returnedCount += 1;
          }
        }
      }
      show('header', verified.header ? 'Reached server on this page' : 'Secret was not verified');
      var verdict = 'First completed check. Close and reopen the app to check what comes back.';
      if (visit.hasBaseline) {
        if (returnedCount === cookieNames.length + 1) {
          verdict = 'All storage methods came back.';
        } else if (returnedCount > 0) {
          verdict = 'At least one method came back; see the list.';
        } else {
          verdict = 'No tested storage came back.';
        }
      }
      show('verdict', verdict + (secure ? '' : ' Secure cookie results require HTTPS.'));
      returnButton.focus();
    });
  }, true);

  window.addEventListener('pageshow', function (event) {
    if (event.persisted) {
      window.location.reload();
    }
  });
}());
</script>
</html>`;

export function createDiagnostic({ ttlMs = 30 * 60 * 1000, now = Date.now } = {}) {
  let run;

  function currentRun() {
    const time = now();
    if (!run || run.expires <= time) {
      run = {
        id: makeSecret(),
        secret: makeSecret(),
        storage: makeSecret(),
        cookies: Object.fromEntries(cookieTests.map(([name]) => [name, makeSecret()])),
        visits: new Map(),
        hasBaseline: false,
        lastVisitAt: null,
        expires: time + ttlMs,
      };
    }
    return run;
  }

  function readCookies(req, activeRun) {
    const parts = (req.headers.cookie ?? '').split(/;\s*/);
    return Object.fromEntries(cookieTests.map(([name]) => [
      name, parts.includes(`lg_check_${name}=${activeRun.cookies[name]}`),
    ]));
  }

  function setCookies(res, activeRun) {
    const maxAge = Math.ceil((activeRun.expires - now()) / 1000);
    res.setHeader('Set-Cookie', cookieTests.map(([name, attributes]) =>
      `lg_check_${name}=${activeRun.cookies[name]}; Path=/web/; HttpOnly; Max-Age=${maxAge}${attributes ? '; ' + attributes : ''}`));
  }

  return createServer((req, res) => {
    const send = (status, body, contentType = 'application/json; charset=utf-8') => {
      res.writeHead(status, {
        'Cache-Control': 'no-store',
        'Content-Type': contentType,
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };

    if (!/^\/(?!\/)/.test(req.url) || /[\\#]|%(?![a-f0-9]{2})/i.test(req.url)) {
      send(400, { error: 'Invalid request target' });
      return;
    }
    const url = new URL('http://localhost' + req.url);

    if (url.pathname.toLowerCase() === '/system/info/public' || url.pathname === '/web/manifest.json') {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      if (req.method === 'OPTIONS') {
        res.writeHead(204).end();
        return;
      }
      if (req.method === 'GET') {
        if (url.pathname === '/web/manifest.json') {
          send(200, { name: 'LG session check', start_url: './index.html' });
        } else {
          send(200, {
            Id: serverId, ServerName: 'LG session check', Version: '10.11.0',
            ProductName: 'Jellyfin Server', StartupWizardCompleted: true,
          });
        }
        return;
      }
    }
    if (req.method === 'GET' && (url.pathname === web || url.pathname === '/web/index.html')) {
      send(200, page.replace('__VISIT_ID__', makeSecret()), 'text/html; charset=utf-8');
      return;
    }
    const header = req.headers['x-lg-session-check'];
    if (req.method === 'POST' && url.pathname === '/web/session') {
      const visitId = url.searchParams.get('visit');
      if (header !== 'start' || !randomValue.test(visitId) || url.searchParams.size !== 1) {
        send(400, { error: 'Invalid visit request' });
        return;
      }
      const activeRun = currentRun();
      let visit = activeRun.visits.get(visitId);
      if (!visit) {
        if (activeRun.visits.size === maxVisits) {
          send(429, { error: 'Run visit limit reached' });
          return;
        }
        const time = now();
        visit = {
          number: activeRun.visits.size + 1,
          hasBaseline: activeRun.hasBaseline,
          previousMs: activeRun.lastVisitAt === null ? null : Math.max(0, time - activeRun.lastVisitAt),
          cookies: readCookies(req, activeRun),
        };
        activeRun.visits.set(visitId, visit);
        activeRun.lastVisitAt = time;
      }
      // A retry may carry cookies from the lost response. Use the original snapshot.
      setCookies(res, activeRun);
      send(200, { run: activeRun.id, storage: activeRun.storage, secret: activeRun.secret, ...visit });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/web/verify') {
      const visitId = url.searchParams.get('visit');
      if (!randomValue.test(header) || !randomValue.test(url.searchParams.get('run'))
          || !randomValue.test(visitId) || url.searchParams.size !== 2) {
        send(400, { error: 'Invalid verification request' });
        return;
      }
      if (!run || run.expires <= now() || url.searchParams.get('run') !== run.id) {
        send(409, { error: 'Run expired or changed' });
        return;
      }
      if (!run.visits.has(visitId)) {
        send(409, { error: 'Visit not found' });
        return;
      }
      const verified = header === run.secret;
      if (verified) run.hasBaseline = true;
      send(200, { cookies: readCookies(req, run), header: verified });
      return;
    }
    send(404, { error: 'Not found' });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      bind: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string', default: '8097' },
    },
  });
  const port = Number(values.port);
  if (!/^\d+$/.test(values.port) || port < 1 || port > 65535) {
    throw new Error('--port must be an integer from 1 to 65535');
  }
  createDiagnostic().listen(port, values.bind, () => {
    console.log(`LG session check listening on ${values.bind} port ${port}. Press Ctrl+C to stop.`);
    console.log('Use a private HTTPS reverse proxy. Plain HTTP cannot validate Secure cookies.');
  });
}
