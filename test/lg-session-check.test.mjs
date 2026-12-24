import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { parse } from 'acorn';
import { createDiagnostic } from '../scripts/lg-session-check.mjs';

const emptyCookies = { lax: false, none: false, partitioned: false };
const allCookies = { lax: true, none: true, partitioned: true };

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

async function visit(base, cookie) {
  const response = await fetch(base + '/web/session', {
    method: 'POST',
    headers: { 'X-LG-Session-Check': 'start', ...(cookie && { cookie }) },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  return {
    body: await response.json(),
    cookies: response.headers.getSetCookie(),
  };
}

function verify(base, run, secret, cookie) {
  return fetch(base + '/web/verify?run=' + run, {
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
  const { body, cookies } = await visit(base);
  assert.equal(body.repeat, false);
  assert.deepEqual(body.cookies, emptyCookies);
  assert.match(body.storage, /^[a-f\d]{32}$/);
  assert.match(body.secret, /^[a-f\d]{32}$/);
  assert.equal(cookies.length, 3);
  assert.match(cookies[0], /^lg_check_lax=[a-f\d]{32}; Path=\/web\/; HttpOnly; Max-Age=\d+; SameSite=Lax$/);
  assert.match(cookies[1], /^lg_check_none=[a-f\d]{32}; Path=\/web\/; HttpOnly; Max-Age=\d+; SameSite=None; Secure$/);
  assert.match(cookies[2], /^lg_check_partitioned=[a-f\d]{32}; Path=\/web\/; HttpOnly; Max-Age=\d+; SameSite=None; Secure; Partitioned$/);
  assert.equal(new Set(cookies.map((cookie) => cookie.match(/=([^;]+)/)[1])).size, 3);
  const verified = await verify(base, body.run, body.secret, cookieHeader(cookies));
  assert.deepEqual(await verified.json(), { cookies: allCookies, header: true });
  const wrongSecret = await verify(base, body.run, 'wrong');
  assert.deepEqual(await wrongSecret.json(), { cookies: emptyCookies, header: false });
  const preflight = await fetch(base + '/web/session', {
    method: 'OPTIONS',
    headers: { Origin: 'null', 'Access-Control-Request-Method': 'POST' },
  });
  assert.equal(preflight.status, 404);
  assert.equal(preflight.headers.has('access-control-allow-origin'), false);
});

test('repeat visits measure incoming state and a server restart starts a fresh run', async (t) => {
  const base = await listen(t);
  const first = await visit(base);
  const returned = await visit(base, cookieHeader(first.cookies));
  assert.equal(returned.body.repeat, true);
  assert.equal(returned.body.run, first.body.run);
  assert.equal(returned.body.storage, first.body.storage);
  assert.deepEqual(returned.body.cookies, allCookies);
  const clean = await visit(base);
  assert.equal(clean.body.repeat, true);
  assert.deepEqual(clean.body.cookies, emptyCookies);

  const freshBase = await listen(t);
  const fresh = await visit(freshBase, cookieHeader(first.cookies));
  assert.equal(fresh.body.repeat, false);
  assert.notEqual(fresh.body.run, first.body.run);
  assert.notEqual(fresh.body.storage, first.body.storage);
  assert.deepEqual(fresh.body.cookies, emptyCookies);
});

test('one fixed run is shared across visits and expires without renewal', async (t) => {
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
  assert.match(last.cookies[0], /Max-Age=1;/);
  time = 3000;
  assert.equal((await verify(base, first.body.run, first.body.secret)).status, 409);
  const fresh = await visit(base, cookieHeader(first.cookies));
  assert.equal(fresh.body.repeat, false);
  assert.notEqual(fresh.body.run, first.body.run);
  assert.deepEqual(fresh.body.cookies, emptyCookies);
  assert.equal((await verify(base, first.body.run, first.body.secret)).status, 409);
});
