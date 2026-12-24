import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { runInNewContext } from 'node:vm';
import { once } from 'node:events';
import test from 'node:test';
import { parse } from 'acorn';
import { createDiagnostic } from '../scripts/lg-session-check.mjs';

const emptyCookies = { default: false, lax: false, none: false, partitioned: false };
const allCookies = { default: true, lax: true, none: true, partitioned: true };

async function listen(t, options) {
  const server = createDiagnostic(options);
  server.listen(0, '127.0.0.1');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function visit(base, cookie, id = randomBytes(16).toString('hex')) {
  const response = await fetch(base + '/web/session?visit=' + id, {
    method: 'POST',
    headers: { 'X-LG-Session-Check': 'start', ...(cookie && { cookie }) },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  return {
    id,
    body: await response.json(),
    cookies: response.headers.getSetCookie(),
  };
}

function verify(base, id, run, secret, cookie) {
  return fetch(base + '/web/verify?run=' + run + '&visit=' + id, {
    method: 'POST',
    headers: { 'X-LG-Session-Check': secret, ...(cookie && { cookie }) },
  });
}

const cookieHeader = (cookies) => cookies.map((cookie) => cookie.split(';')[0]).join('; ');

test('wrapper can probe and resolve the frame URL and the page script parses as ES5', async (t) => {
  const base = await listen(t);
  const headers = { Origin: 'null' };
  const probe = await fetch(base + '/System/Info/Public', { headers });
  assert.equal(probe.status, 200);
  assert.equal(probe.headers.get('access-control-allow-origin'), '*');
  const info = await probe.json();
  assert.equal(info.ProductName, 'Jellyfin Server');
  assert.equal(info.ServerName, 'LG session check');
  assert.match(info.Version, /^\d+\.\d+\.\d+$/);
  assert.match(info.Id, /^[a-f\d]{32}$/);
  const manifest = await fetch(base + '/web/manifest.json', { headers });
  assert.equal(manifest.status, 200);
  assert.equal(manifest.headers.get('access-control-allow-origin'), '*');
  const { start_url: startUrl } = await manifest.json();
  const frame = await fetch(new URL(startUrl, base + '/web/'));
  assert.equal(frame.status, 200);
  assert.match(frame.headers.get('content-type'), /^text\/html/);
  assert.equal(frame.headers.get('cache-control'), 'no-store');
  assert.equal(frame.headers.has('x-frame-options'), false);
  const html = await frame.text();
  const inlineScripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(inlineScripts.length, 1);
  parse(inlineScripts[0][1], { ecmaVersion: 5 });
  assert.match(html, /Invalid over plain HTTP/);
  assert.equal((await fetch(base + '/Users/AuthenticateByName', { method: 'POST' })).status, 404);
});

test('first visit writes independent cookie values and verifies cookies and custom header', async (t) => {
  const base = await listen(t);
  const { id, body, cookies } = await visit(base);
  assert.equal(body.number, 1);
  assert.deepEqual(body.cookies, emptyCookies);
  assert.match(body.storage, /^[a-f\d]{32}$/);
  assert.match(body.secret, /^[a-f\d]{32}$/);
  assert.equal(cookies.length, 4);
  assert.match(cookies[0], /^lg_check_default=[a-f\d]{32}; Path=\/web\/; HttpOnly; Max-Age=\d+$/);
  assert.match(cookies[1], /^lg_check_lax=[a-f\d]{32}; Path=\/web\/; HttpOnly; Max-Age=\d+; SameSite=Lax$/);
  assert.match(cookies[2], /^lg_check_none=[a-f\d]{32}; Path=\/web\/; HttpOnly; Max-Age=\d+; SameSite=None; Secure$/);
  assert.match(cookies[3], /^lg_check_partitioned=[a-f\d]{32}; Path=\/web\/; HttpOnly; Max-Age=\d+; SameSite=None; Secure; Partitioned$/);
  assert.equal(new Set(cookies.map((cookie) => cookie.match(/=([^;]+)/)[1])).size, 4);
  const verified = await verify(base, id, body.run, body.secret, cookieHeader(cookies));
  assert.deepEqual(await verified.json(), { cookies: allCookies, header: true });
  const wrongSecret = await verify(base, id, body.run, '0'.repeat(32));
  assert.deepEqual(await wrongSecret.json(), { cookies: emptyCookies, header: false });
  const preflight = await fetch(base + '/web/session', {
    method: 'OPTIONS',
    headers: { Origin: 'null', 'Access-Control-Request-Method': 'POST' },
  });
  assert.equal(preflight.status, 404);
  assert.equal(preflight.headers.has('access-control-allow-origin'), false);
});

test('repeat visits measure incoming state and server restarts preserve the public ID', async (t) => {
  const base = await listen(t);
  const first = await visit(base);
  const returned = await visit(base, cookieHeader(first.cookies));
  assert.equal(returned.body.number, 2);
  assert.equal(returned.body.run, first.body.run);
  assert.equal(returned.body.storage, first.body.storage);
  assert.deepEqual(returned.body.cookies, allCookies);
  const clean = await visit(base);
  assert.equal(clean.body.number, 3);
  assert.deepEqual(clean.body.cookies, emptyCookies);

  const freshBase = await listen(t);
  const infoAt = async (url) => (await (await fetch(url + '/System/Info/Public')).json()).Id;
  assert.equal(await infoAt(freshBase), await infoAt(base));
  const fresh = await visit(freshBase, cookieHeader(first.cookies));
  assert.equal(fresh.body.number, 1);
  assert.notEqual(fresh.body.run, first.body.run);
  assert.notEqual(fresh.body.storage, first.body.storage);
  assert.deepEqual(fresh.body.cookies, emptyCookies);
});

test('the visit cache is bounded and the run expires without renewal', async (t) => {
  let time = 0;
  const base = await listen(t, { ttlMs: 3000, now: () => time });
  const first = await visit(base);
  for (let index = 1; index <= 10; index++) {
    time = index * 200;
    const next = await visit(base, `lg_check_lax=mock-${index}`);
    assert.equal(next.body.run, first.body.run);
    assert.equal(next.body.storage, first.body.storage);
    assert.deepEqual(next.body.cookies, emptyCookies);
  }
  const last = await visit(base);
  assert.match(last.cookies[1], /Max-Age=1;/);
  for (let index = 12; index < 256; index++) {
    await visit(base);
  }
  const overflow = await fetch(base + '/web/session?visit=' + 'f'.repeat(32), {
    method: 'POST', headers: { 'X-LG-Session-Check': 'start' },
  });
  assert.equal(overflow.status, 429);
  const limited = await executePage(base);
  assert.match(limited.nodes.verdict.textContent, /Wait for the run to expire or restart the test server/);
  time = 3000;
  assert.equal((await verify(base, first.id, first.body.run, first.body.secret)).status, 409);
  const fresh = await visit(base, cookieHeader(first.cookies));
  assert.equal(fresh.body.number, 1);
  assert.notEqual(fresh.body.run, first.body.run);
  assert.deepEqual(fresh.body.cookies, emptyCookies);
  assert.equal((await verify(base, first.id, first.body.run, first.body.secret)).status, 409);
});

test('malformed requests leave the first visit uncounted', async (t) => {
  const base = await listen(t);
  const id = 'a'.repeat(32);
  for (const [path, header] of [
    ['/web/session', 'start'],
    ['/web/session?visit=%zz', 'start'],
    ['/web/session?visit=' + id + '&visit=' + id, 'start'],
    ['/web/session?visit=' + id, 'wrong'],
    ['/web/verify?run=' + id, 'wrong'],
  ]) {
    const response = await fetch(base + path, {
      method: 'POST', headers: { 'X-LG-Session-Check': header },
    });
    assert.equal(response.status, 400, path);
  }
  const status = await new Promise((resolve, reject) => {
    request(base, { method: 'OPTIONS', path: '*' }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject).end();
  });
  assert.equal(status, 400);
  assert.equal((await visit(base)).body.number, 1);
});

test('CLI defaults to the loopback bind address', { timeout: 5000 }, async (t) => {
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await new Promise((resolve) => reservation.close(resolve));
  const child = spawn(process.execPath, [
    new URL('../scripts/lg-session-check.mjs', import.meta.url).pathname, '--port', String(port),
  ], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  t.after(async () => { child.kill(); await exited; });
  const output = await Promise.race([
    once(child.stdout, 'data').then(([chunk]) => String(chunk)),
    exited.then(([code]) => { throw new Error('CLI exited with code ' + code); }),
  ]);
  assert.match(output, /listening on 127\.0\.0\.1 port/);
  assert.equal((await fetch('http://127.0.0.1:' + port + '/System/Info/Public')).status, 200);
});

async function executePage(base, {
  protocol = 'https:', storage = new Map(), blocked = false, lostResponses = 0,
  failPhase, jar = { cookie: '' },
} = {}) {
  const html = await (await fetch(base + '/web/index.html')).text();
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const nodes = Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [
    id, { textContent: '', focusRequests: 0, focus() { this.focusRequests++; } },
  ]));
  const messages = [];
  const pending = [];
  const paths = [];
  class XHR {
    open(method, path) { assert.equal(method, 'POST'); this.path = path; }
    setRequestHeader(name, value) {
      assert.equal(name, 'X-LG-Session-Check');
      this.header = value;
    }
    send() {
      paths.push(this.path);
      pending.push(async () => {
        if (failPhase && this.path.startsWith(failPhase + '?')) {
          this.status = 503;
          this.onload();
          return;
        }
        const response = await fetch(base + '/web/' + this.path, {
          method: 'POST', headers: { 'X-LG-Session-Check': this.header, Cookie: jar.cookie },
        });
        const cookies = response.headers.getSetCookie();
        if (cookies.length) jar.cookie = cookieHeader(cookies);
        this.status = response.status;
        this.responseText = await response.text();
        if (paths.length <= lostResponses) this.ontimeout();
        else this.onload();
      });
    }
  }
  runInNewContext(script, {
    document: { getElementById: (id) => nodes[id] },
    navigator: { userAgent: 'AppleWebKit/537.36 Chrome/53.0' },
    XMLHttpRequest: XHR,
    window: {
      get localStorage() {
        if (blocked) throw new Error('Storage blocked');
        return { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) };
      },
      location: { protocol },
      top: { postMessage: (message, target) => messages.push([message.type, target]) },
      addEventListener() {},
    },
  });
  while (pending.length) await pending.shift()();
  return { nodes, paths, messages };
}

test('ES5 page shows first and repeat visits, elapsed time, and returns to the wrapper picker', async (t) => {
  let time = 0;
  const base = await listen(t, { now: () => time });
  const context = { jar: { cookie: '' }, storage: new Map() };
  const first = await executePage(base, context);
  assert.match(first.nodes.run.textContent, /Visit 1 · First visit/);
  assert.match(first.nodes.engine.textContent, /Chrome\/53\.0/);
  assert.equal(first.nodes.default.textContent, 'Saved now only');
  assert.equal(first.nodes.header.textContent, 'Reached server on this page');
  assert.equal(first.nodes.return.focusRequests, 2);
  first.nodes.return.onclick();
  assert.deepEqual(first.messages, [['selectServer', '*']]);
  time = 4200;
  const second = await executePage(base, context);
  assert.match(second.nodes.run.textContent, /Visit 2 · 4\.2 s since previous visit/);
  assert.equal(second.nodes.default.textContent, 'Came back');
  assert.equal(second.nodes.storage.textContent, 'Came back');
  assert.equal(second.nodes.verdict.textContent, 'All storage methods came back.');
});

test('ES5 page handles blocked storage, partial returns, and HTTP', async (t) => {
  const base = await listen(t);
  const context = { jar: { cookie: '' }, blocked: true, protocol: 'http:' };
  const first = await executePage(base, context);
  assert.equal(first.nodes.storage.textContent, 'Unavailable');
  assert.equal(first.nodes.none.textContent, 'Invalid over plain HTTP');
  assert.equal(first.nodes.partitioned.textContent, 'Invalid over plain HTTP');
  const second = await executePage(base, context);
  assert.match(second.nodes.verdict.textContent, /^At least one method came back; see the list/);
  assert.equal(second.nodes.default.textContent, 'Came back');
  const clean = await executePage(base);
  assert.equal(clean.nodes.storage.textContent, 'Saved now only');
  assert.equal(clean.nodes.verdict.textContent, 'No tested storage came back.');
});

test('ES5 page retries a lost first response without advancing the visit or taking a new cookie snapshot', async (t) => {
  const base = await listen(t);
  const jar = { cookie: '' };
  const retried = await executePage(base, { jar, lostResponses: 1 });
  assert.equal(retried.paths[0], retried.paths[1]);
  assert.match(retried.nodes.run.textContent, /Visit 1 · First visit/);
  assert.equal(retried.nodes.default.textContent, 'Saved now only');
  const next = await executePage(base, { jar });
  assert.match(next.nodes.run.textContent, /Visit 2/);
  assert.equal(next.nodes.default.textContent, 'Came back');
});

test('ES5 page marks only unfinished rows Not tested on failure', async (t) => {
  const base = await listen(t);
  for (const failPhase of ['session', 'verify']) {
    const { nodes } = await executePage(base, { failPhase });
    assert.match(nodes.verdict.textContent, /Check did not finish/);
    assert.equal(nodes.return.focusRequests, 2);
    for (const id of ['default', 'lax', 'none', 'partitioned', 'header']) {
      assert.equal(nodes[id].textContent, 'Not tested');
    }
    assert.equal(nodes.storage.textContent, failPhase === 'session' ? 'Not tested' : 'Saved now only');
  }
});

test('ES5 page starts its baseline only after verification and still counts lost visits', async (t) => {
  const base = await listen(t);
  const lost = await executePage(base, { lostResponses: 2 });
  assert.equal(lost.paths.length, 2);
  assert.equal(lost.paths[0], lost.paths[1]);
  assert.match(lost.nodes.verdict.textContent, /Check did not finish/);

  const context = { jar: { cookie: '' }, storage: new Map() };
  const incomplete = await executePage(base, { ...context, failPhase: 'verify' });
  assert.match(incomplete.nodes.run.textContent, /Visit 2/);
  assert.match(incomplete.nodes.verdict.textContent, /Check did not finish/);

  const baseline = await executePage(base, context);
  assert.match(baseline.nodes.run.textContent, /Visit 3/);
  assert.match(baseline.nodes.verdict.textContent, /^First completed check/);
  assert.equal(baseline.nodes.default.textContent, 'Saved now only');
  assert.equal(baseline.nodes.storage.textContent, 'Saved now only');

  const repeat = await executePage(base, context);
  assert.match(repeat.nodes.run.textContent, /Visit 4/);
  assert.equal(repeat.nodes.verdict.textContent, 'All storage methods came back.');
});
