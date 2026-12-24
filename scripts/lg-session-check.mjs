#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const web = '/web/';
const cookieTests = [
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
body { background: #101217; color: #fff; font: 30px/1.35 sans-serif; margin: 4vh 5vw; }
h1 { font-size: 1.6em; margin: 0 0 .3em; }
p { margin: .5em 0; }
li { margin: .25em 0; }
#verdict { color: #ffdf78; font-weight: bold; }
#engine, #instructions { font-size: .8em; }
</style>
<h1>LG session check</h1>
<p id="verdict" role="status">Checking this device…</p>
<p id="run"></p>
<ul>
<li>Cookie SameSite=Lax — <span id="lax">Checking</span></li>
<li>Cookie SameSite=None Secure — <span id="none">Checking</span></li>
<li>Cookie SameSite=None Secure Partitioned — <span id="partitioned">Checking</span></li>
<li>localStorage — <span id="storage">Checking</span></li>
<li>In-page secret via custom header — <span id="header">Checking</span></li>
</ul>
<p id="engine"></p>
<p id="instructions">Photograph each visit. Keep this server running between visits.</p>
<script>
(function () {
  'use strict';
  var secure = window.location.protocol === 'https:';
  var engine = navigator.userAgent.match(/(?:AppleWebKit|Chrome|Chromium|Firefox|Safari)\\/[\\d.]+/g);
  show('engine', 'Browser engine: ' + (engine ? engine.join(' · ') : navigator.userAgent));

  function show(id, value) {
    document.getElementById(id).textContent = value;
  }

  function request(path, header, callback) {
    var xhr = new XMLHttpRequest();
    xhr.open('POST', path, true);
    xhr.timeout = 10000;
    xhr.setRequestHeader('X-LG-Session-Check', header);
    xhr.onload = function () {
      if (xhr.status !== 200) {
        failed();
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
    xhr.onerror = xhr.ontimeout = failed;
    xhr.send();
  }

  function failed() {
    show('verdict', 'Check did not finish. Reopen the test server and try again.');
  }

  function result(returned, saved) {
    if (returned) {
      return 'Came back';
    }
    return saved ? 'Saved now only' : 'Unavailable';
  }

  request('session', 'start', function (visit) {
    var storageReturned = false;
    var storageSaved = false;
    try {
      storageReturned = window.localStorage.getItem('${storageKey}') === visit.storage;
      window.localStorage.setItem('${storageKey}', visit.storage);
      storageSaved = window.localStorage.getItem('${storageKey}') === visit.storage;
    } catch (error) {
      // Some iframe policies throw even when accessing the storage object.
    }

    show('run', 'Run ' + visit.run.slice(0, 8) + ' · ' + (visit.repeat ? 'Repeat visit' : 'First visit'));
    show('storage', result(storageReturned, storageSaved));

    request('verify?run=' + visit.run, visit.secret, function (verified) {
      var names = ['lax', 'none', 'partitioned'];
      var anyReturned = storageReturned;
      var index;
      var name;
      for (index = 0; index < names.length; index += 1) {
        name = names[index];
        if (!secure && name !== 'lax') {
          show(name, 'Invalid over plain HTTP');
        } else {
          show(name, result(visit.cookies[name], verified.cookies[name]));
          anyReturned = anyReturned || visit.cookies[name];
        }
      }
      show('header', verified.header ? 'Reached server on this page' : 'Secret was not verified');
      var verdict = visit.repeat
        ? (anyReturned ? 'Stored state came back.' : 'No tested storage came back.')
        : 'First visit. Close and reopen the app to check what comes back.';
      show('verdict', verdict + (secure ? '' : ' Secure cookie results require HTTPS.'));
    });
  });

  window.addEventListener('pageshow', function (event) {
    if (event.persisted) {
      window.location.reload();
    }
  });
}());
</script>
</html>`;

export function createDiagnostic({ ttlMs = 30 * 60 * 1000, now = Date.now } = {}) {
  const serverId = makeSecret();
  let run;

  function currentRun() {
    const time = now();
    if (!run || run.expires <= time) {
      run = {
        id: makeSecret(),
        secret: makeSecret(),
        storage: makeSecret(),
        cookies: Object.fromEntries(cookieTests.map(([name]) => [name, makeSecret()])),
        visited: false,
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
      `lg_check_${name}=${activeRun.cookies[name]}; Path=/web/; HttpOnly; Max-Age=${maxAge}; ${attributes}`));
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

    if (!req.url.startsWith('/')) {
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
      send(200, page, 'text/html; charset=utf-8');
      return;
    }
    const header = req.headers['x-lg-session-check'];
    if (req.method === 'POST' && url.pathname === '/web/session' && header === 'start') {
      const activeRun = currentRun();
      const repeat = activeRun.visited;
      activeRun.visited = true;
      setCookies(res, activeRun);
      send(200, {
        run: activeRun.id, repeat, storage: activeRun.storage, secret: activeRun.secret,
        cookies: readCookies(req, activeRun),
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/web/verify' && header) {
      if (!run || run.expires <= now() || url.searchParams.get('run') !== run.id) {
        send(409, { error: 'Run expired or changed' });
        return;
      }
      send(200, { cookies: readCookies(req, run), header: header === run.secret });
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
