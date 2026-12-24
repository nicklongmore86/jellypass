// Household sign-in (household-login.ts and its gate in household-gateway.ts): one household password unlocks a device,
// which is remembered; members then pick or switch profiles. Off by default per household. Every person, token,
// password and address here is synthetic.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { request as httpRequest } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, it } from 'node:test';
import { HouseholdLogin, tokenHash, MAX_SESSIONS_PER_HOUSEHOLD, MAX_TOKENS_PER_SESSION, SESSION_IDLE_MS } from '../dist/household-login.js';
import { GrantStore } from '../dist/store.js';
import { ADMIN_HOST, ALICE, ANN, BOB, HOST_A, HOST_B, ITEMS, TOKENS, get, startApp, world } from './support/household-app.mjs';
import { makeTempDir } from './support/temp-dir.mjs';

const PASSWORD = 'correct horse battery';
const OTHER_PASSWORD = 'another long secret';
const PASSWORDS = { [ALICE]: 'alice-pass', [ANN]: '', [BOB]: 'bob-pass' };
const ADMIN = { Host: ADMIN_HOST, Authorization: 'Bearer admin-secret' };
const SAME_ORIGIN = { 'Sec-Fetch-Site': 'same-origin' };
const REQUIRED = { error: 'household_sign_in_required' };
const SECRET_SHAPE = /jpd_[A-Za-z0-9_-]{43}/;

function adminCall(app, method, pathname, body) {
  return get(app.adminPort, pathname, {
    ...ADMIN,
    ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(JSON.stringify(body)) }),
  }, { method, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function setPassword(app, password = PASSWORD, group = 'grove') {
  const answer = await adminCall(app, 'PUT', `/v1/groups/${group}/household-login/password`, { password });
  assert.equal(answer.status, 200, answer.text);
  return answer;
}

async function require_(app, required = true, group = 'grove') {
  const answer = await adminCall(app, 'PUT', `/v1/groups/${group}/household-login`, { required });
  assert.equal(answer.status, 200, answer.text);
  return answer.json();
}

/** Turns household sign-in on for a household: a password, then the switch. */
async function turnOn(app, group = 'grove') {
  await setPassword(app, PASSWORD, group);
  await require_(app, true, group);
}

/** A raw request on the member listener. */
function member(app, method, pathname, { host = HOST_A, headers = {}, body } = {}) {
  const text = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  return get(app.port, pathname, {
    Host: host,
    ...(text === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) }),
    ...headers,
  }, { method, body: text });
}

/** A browser's unlock: its device cookie (as the Cookie header to send back) and the answer. */
async function unlock(app, { host = HOST_A, password = PASSWORD, headers = {} } = {}) {
  const answer = await member(app, 'POST', '/jellypass/household/v1/unlock', { host, headers: { ...SAME_ORIGIN, ...headers }, body: { password } });
  const setCookie = [answer.headers['set-cookie'] ?? []].flat()[0] ?? '';
  return { answer, cookie: setCookie.split(';', 1)[0], setCookie };
}

/** A cookieless device's unlock: its device secret, sent in X-JellyPass-Device from then on. */
async function unlockDevice(app, { host = HOST_A, password = PASSWORD, label = 'Living room TV', headers = {} } = {}) {
  const answer = await member(app, 'POST', '/jellypass/household/v1/devices', { host, headers, body: { password, label } });
  return { answer, secret: answer.status === 201 ? answer.json().deviceSecret : undefined };
}

function mediaBrowser(fields) {
  return `MediaBrowser ${Object.entries(fields).map(([name, value]) => `${name}="${value}"`).join(', ')}`;
}

/** Signs a profile in through the household address, as Jellyfin web does, with whatever carriers `headers` hold. */
async function signIn(app, name, password, { host = HOST_A, headers = {}, deviceId = 'browser-device-1' } = {}) {
  const answer = await member(app, 'POST', '/Users/AuthenticateByName', {
    host,
    headers: { ...SAME_ORIGIN, Authorization: mediaBrowser({ Client: 'Jellyfin Web', Device: 'Firefox', DeviceId: deviceId, Version: '10.11.0' }), ...headers },
    body: { Username: name, Pw: password },
  });
  return { answer, token: answer.status === 200 ? answer.json().AccessToken : undefined };
}

function tokenHeader(token, deviceId = 'browser-device-1') {
  return { Authorization: mediaBrowser({ Client: 'Jellyfin Web', Device: 'Firefox', DeviceId: deviceId, Version: '10.11.0', Token: token }) };
}

function refused(answer, message) {
  assert.equal(answer.status, 401, `${message}: ${answer.status} ${answer.text}`);
  assert.deepEqual(answer.json(), REQUIRED, message);
}

function notGated(answer, message) {
  assert.ok(!(answer.status === 401 && answer.text.includes('household_sign_in_required')) && answer.status !== 400, `${message}: ${answer.status} ${answer.text}`);
}

async function until(check, what, timeoutMs = 5000) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await delay(10);
  }
}

function names(answer) {
  return answer.json().map((user) => user.Name);
}

/** An open WebSocket through the household address: its socket and the first answer. */
function openSocket(app, pathname, headers = {}, host = HOST_A) {
  const lines = Object.entries(headers).flatMap(([name, value]) => [value].flat().map((line) => `${name}: ${line}\r\n`)).join('');
  return new Promise((resolve, reject) => {
    let answer = '';
    const socket = connect(app.port, '127.0.0.1');
    socket.once('connect', () => socket.write(`GET ${pathname} HTTP/1.1\r\nHost: ${host}\r\n${lines}Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGVzdA==\r\nSec-WebSocket-Version: 13\r\n\r\n`));
    const closed = new Promise((done) => socket.once('close', done));
    socket.on('data', (chunk) => {
      answer += chunk.toString('utf8');
      if (answer.includes('\r\n\r\n')) resolve({ answer, socket, closed });
    });
    socket.once('end', () => resolve({ answer, socket, closed }));
    socket.once('error', reject);
  });
}

const appWorld = (extra = {}) => Object.assign(world({ passwords: PASSWORDS }), extra);

describe('household sign-in: off by default', { timeout: 60_000 }, () => {
  it('changes nothing for a household that never turned it on', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    assert.deepEqual(names(await member(app, 'GET', '/Users/Public')), ['Alice', 'Ann']);
    const status = await member(app, 'GET', '/jellypass/household/v1/status');
    assert.deepEqual(status.json(), { required: false, available: false, unlocked: false, device: null });
    assert.match(status.headers['cache-control'], /^no-store\b/);
    const { answer, token } = await signIn(app, 'Alice', 'alice-pass');
    assert.equal(answer.status, 200, answer.text);
    assert.equal((await member(app, 'GET', '/Users/Me', { headers: tokenHeader(token) })).status, 200);
    assert.equal((await member(app, 'GET', '/Users/Me', { headers: { Authorization: `MediaBrowser Token="${TOKENS[ALICE]}"` } })).status, 200);
    assert.equal((await unlock(app)).answer.status, 409);
    assert.deepEqual((await unlock(app)).answer.json(), { error: 'household_sign_in_not_set_up' });
    // A password alone (the switch still off) changes nothing either.
    await setPassword(app);
    assert.deepEqual(names(await member(app, 'GET', '/Users/Public')), ['Alice', 'Ann']);
    assert.equal((await signIn(app, 'Alice', 'alice-pass')).answer.status, 200);
    assert.deepEqual(app.store.getHouseholdLogins().grove.sessions, {});
  });

  it('serves its sign-in page on every household address, with a strict policy', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    const page = await member(app, 'GET', '/jellypass/household/');
    assert.equal(page.status, 200);
    assert.match(page.headers['content-type'], /^text\/html/);
    assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.match(page.headers['content-security-policy'], /script-src 'self'/);
    assert.match(page.headers['cache-control'], /^no-store\b/);
    assert.match(page.text, /<label[^>]+for="password"/);
    assert.match(page.text, /autocomplete="current-password"/);
    assert.match(page.text, /role="alert"/);
    assert.equal((await member(app, 'GET', '/jellypass/household')).status, 308);
    assert.equal((await member(app, 'GET', '/jellypass/household/household.js')).status, 200);
    assert.equal((await member(app, 'GET', '/jellypass/household/household.css')).status, 200);
    assert.equal((await member(app, 'GET', '/jellypass/household/nothing')).status, 404);
    assert.equal((await member(app, 'GET', '/jellypass/household/', { host: HOST_B })).status, 200);
    // Never relayed to Jellyfin, under any spelling.
    for (const spelling of ['/jellypass/household/v1/status', '/JELLYPASS/household/v1/status', '/emby/jellypass/household/v1/status']) {
      await member(app, 'GET', spelling);
    }
    assert.ok(!app.jellyfin.requests.some((request) => /household/i.test(request.path)), 'nothing under /jellypass/household reached Jellyfin');
  });
});

describe('household sign-in: the administrator', { timeout: 60_000 }, () => {
  it('sets, resets and clears the password, never returning or logging it or its hash', async (t) => {
    const logs = [];
    for (const level of ['info', 'warn', 'error', 'log']) t.mock.method(console, level, (...args) => logs.push(args.join(' ')));
    const app = await startApp(t, appWorld(), { app: false });
    const refusedOn = await adminCall(app, 'PUT', '/v1/groups/grove/household-login', { required: true });
    assert.equal(refusedOn.status, 409);
    assert.equal(refusedOn.json().code, 'household_password_not_set');
    for (const bad of ['short', 'x'.repeat(257), 12345678, 'tab\there long enough', null]) {
      const answer = await adminCall(app, 'PUT', '/v1/groups/grove/household-login/password', { password: bad });
      assert.equal(answer.status, 400, JSON.stringify(bad));
      assert.equal(answer.json().code, 'password_invalid');
    }
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/household-login/password', { password: PASSWORD, extra: 1 })).status, 400);
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/nowhere/household-login/password', { password: PASSWORD })).status, 404);
    const saved = await setPassword(app);
    assert.deepEqual(Object.keys(saved.json()).sort(), ['devices', 'passwordChangedAt', 'passwordSet', 'required', 'status']);
    const view = (await adminCall(app, 'GET', '/v1/groups/grove/household-login')).json();
    assert.equal(view.passwordSet, true);
    assert.equal(view.required, false);
    const groups = (await adminCall(app, 'GET', '/v1/groups')).json();
    const grove = (groups.groups ?? groups).find((group) => group.id === 'grove');
    assert.deepEqual({ ...grove.householdLogin, passwordChangedAt: typeof grove.householdLogin.passwordChangedAt }, { required: false, passwordSet: true, passwordChangedAt: 'string', devices: 0 });
    const stored = JSON.parse(await readFile(app.stateFile, 'utf8')).householdLogins.grove.password;
    assert.equal(stored.algorithm, 'scrypt');
    assert.ok(stored.N >= 1024 && stored.r >= 1 && stored.p >= 1);
    assert.ok(Buffer.from(stored.salt, 'base64').length >= 16);
    assert.equal(Buffer.from(stored.hash, 'base64').length, stored.keyLength);
    await require_(app, true);
    const clear = await adminCall(app, 'DELETE', '/v1/groups/grove/household-login/password');
    assert.equal(clear.status, 409, 'not while required');
    assert.equal(clear.json().code, 'household_sign_in_required_on');
    await require_(app, false);
    assert.equal((await adminCall(app, 'DELETE', '/v1/groups/grove/household-login/password')).status, 200);
    assert.equal(app.store.getHouseholdLogins().grove, undefined);
    const everything = `${logs.join('\n')}\n${JSON.stringify(groups)}\n${saved.text}`;
    assert.ok(!everything.includes(PASSWORD), 'the password is never logged or returned');
    assert.ok(!everything.includes(stored.hash) && !everything.includes(stored.salt), 'nor its hash or salt');
    assert.ok(!(await readFile(app.stateFile, 'utf8')).includes(PASSWORD));
  });

  it('warns in the admin page that turning it on signs out devices and that apps and TVs cannot sign in yet', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    const page = await get(app.adminPort, '/admin/', { Host: ADMIN_HOST });
    assert.match(page.text, /Require household sign-in/);
    assert.match(page.text, /signs out every device/i);
    assert.match(page.text, /phone app, TVs and other apps cannot sign in/i);
  });
});

describe('household sign-in: required, without a device session', { timeout: 60_000 }, () => {
  it('lists nobody, refuses every sign-in route and spelling with one code, and leaks no profile name', async (t) => {
    const app = await startApp(t, appWorld({ webPage: {} }), { app: false });
    await turnOn(app);
    const spellings = ['/Users/Public', '/users/public', '/USERS/PUBLIC/', '/emby/Users/Public', '/mediabrowser/Users/Public', '/%55sers/Public', '/Users//Public'];
    for (const spelling of spellings) {
      const answer = await member(app, 'GET', spelling);
      if (answer.status === 200) assert.deepEqual(answer.json(), [], spelling);
      else assert.ok([400, 401, 404].includes(answer.status), `${spelling}: ${answer.status}`);
      assert.doesNotMatch(answer.text, /Alice|Ann|Bob/, spelling);
    }
    const signIns = [
      ['POST', '/Users/AuthenticateByName'], ['POST', '/users/authenticatebyname'], ['POST', '/emby/Users/AuthenticateByName'],
      ['POST', '/Users/AuthenticateByName/'], ['POST', '/%55sers/AuthenticateByName'], ['POST', `/Users/${ALICE}/Authenticate?pw=alice-pass`],
      ['POST', `/emby/Users/${ALICE}/Authenticate`],
    ];
    for (const [method, spelling] of signIns) {
      for (const password of ['alice-pass', '', 'wrong']) {
        const answer = await member(app, method, spelling, {
          headers: { ...SAME_ORIGIN, Authorization: mediaBrowser({ Client: 'c', Device: 'd', DeviceId: 'x', Version: '1' }) },
          body: { Username: 'Alice', Pw: password },
        });
        if (answer.status === 401) assert.deepEqual(answer.json(), REQUIRED, `${spelling} ${password}`);
        else assert.ok([400, 404].includes(answer.status), `${spelling}: ${answer.status} ${answer.text}`);
      }
    }
    assert.equal(app.jellyfin.signInAttempts.length, 0, 'no sign-in reached Jellyfin');
    // The household app's API needs a sign-in too.
    refused(await member(app, 'GET', '/jellypass/app/v1/me'), 'app API');
    // Routes that name people need a token, and tokens need a session.
    for (const pathname of ['/Users', `/Users/${ALICE}`, '/Sessions', `/Users/${ALICE}/Images/Primary`, '/Library/VirtualFolders']) {
      const answer = await member(app, 'GET', pathname);
      assert.doesNotMatch(answer.text, /Alice|Ann|Bob/, pathname);
      assert.ok(answer.status >= 400, `${pathname}: ${answer.status}`);
    }
    // What a client needs to start stays public.
    notGated(await member(app, 'GET', '/System/Info/Public'), 'public server information');
    assert.equal((await member(app, 'GET', '/web/index.html')).status, 200);
    const branding = await member(app, 'GET', '/Branding/Configuration');
    assert.equal(branding.status, 200);
    assert.match(branding.json().LoginDisclaimer, /href="\/jellypass\/household\/\?next=%2Fweb%2F"/);
    assert.doesNotMatch(branding.text, /Alice|Ann/);
    notGated(await member(app, 'GET', '/QuickConnect/Enabled'), 'Quick Connect');
    notGated(await member(app, 'GET', '/Items/0123456789abcdef0123456789abcdef/Images/Primary'), 'item images');
    // A browser asking for Jellyfin web's entry is sent to the sign-in page.
    for (const entry of ['/', '/web', '/web/']) {
      const answer = await member(app, 'GET', entry);
      assert.equal(answer.status, 302, entry);
      assert.equal(answer.headers.location, '/jellypass/household/?next=%2Fweb%2F');
    }
  });

  it('refuses every token issued before it was turned on, in every form, over HTTP and WebSocket', async (t) => {
    const app = await startApp(t, appWorld({ acceptWebSockets: true }), { app: false });
    const before = (await signIn(app, 'Alice', 'alice-pass')).token;
    assert.equal((await member(app, 'GET', '/Users/Me', { headers: tokenHeader(before) })).status, 200);
    await turnOn(app);
    for (const token of [before, TOKENS[ALICE]]) {
      const forms = [
        tokenHeader(token),
        { 'X-Emby-Authorization': mediaBrowser({ Client: 'c', Device: 'd', DeviceId: 'x', Version: '1', Token: token }) },
        { 'X-Emby-Token': token },
        { 'X-MediaBrowser-Token': token },
        { Authorization: `Bearer ${token}` },
        { Authorization: `MediaBrowser token="${token}"` },
        { Authorization: `Emby Token="${token}"` },
      ];
      for (const headers of forms) refused(await member(app, 'GET', '/Users/Me', { headers }), JSON.stringify(headers));
      for (const query of ['api_key', 'ApiKey', 'apikey', 'access_token', 'API_KEY']) refused(await member(app, 'GET', `/Users/Me?${query}=${token}`), query);
      refused(await member(app, 'GET', `/Videos/0123/stream?static=true&api_key=${token}`), 'stream');
      const socket = await openSocket(app, `/socket?api_key=${token}`);
      assert.match(socket.answer, /^HTTP\/1\.1 401 /);
      socket.socket.destroy();
    }
    assert.equal(app.jellyfin.webSockets.length, 0);
    // jellyfin-web 12's placeholder is no token: it opens nothing the tokenless rules would not.
    const placeholder = { Authorization: mediaBrowser({ Client: 'Jellyfin Web', Device: 'Firefox', DeviceId: 'x', Version: '12.4.0', Token: 'null' }) };
    assert.deepEqual((await member(app, 'GET', '/Users/Public', { headers: placeholder })).json(), []);
    assert.equal((await member(app, 'GET', '/Branding/Configuration', { headers: placeholder })).status, 200);
    refused(await member(app, 'GET', '/Users/Me', { headers: placeholder }), 'placeholder');
  });

  it('refuses a device secret in the request target, plain or encoded', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    const { cookie } = await unlock(app);
    const secret = cookie.split('=')[1];
    assert.match(secret, SECRET_SHAPE);
    for (const target of [`/Users/Public?device=${secret}`, `/Users/Public?x=${encodeURIComponent(secret).replace('_', '%5F')}`, `/jellypass/household/v1/status?s=${secret}`, `/web/${secret}`]) {
      const answer = await member(app, 'GET', target);
      assert.equal(answer.status, 400, target);
      assert.deepEqual(answer.json(), { error: 'device_secret_in_url' });
    }
    assert.ok(!app.jellyfin.requests.some((request) => request.path.includes(secret.slice(4, 20))), 'never relayed');
  });
});

describe('household sign-in: unlock, one tap, switching and signing out', { timeout: 60_000 }, () => {
  it('unlocks a browser with a __Host- cookie, then lists, signs in and switches profiles', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    const wrong = await unlock(app, { password: 'not the password' });
    assert.equal(wrong.answer.status, 401);
    assert.deepEqual(wrong.answer.json(), { error: 'invalid_household_password' });
    assert.equal(wrong.setCookie, '');
    const { answer, cookie, setCookie } = await unlock(app, { headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0' } });
    assert.equal(answer.status, 200, answer.text);
    assert.equal(answer.json().status, 'unlocked');
    assert.ok(!answer.text.includes(cookie.split('=')[1]), 'the browser secret is only in the cookie');
    assert.match(setCookie, /^__Host-jellypass_device=jpd_[A-Za-z0-9_-]{43}; /);
    for (const attribute of ['Path=/', 'Secure', 'HttpOnly', 'SameSite=Lax']) assert.ok(setCookie.split('; ').includes(attribute), attribute);
    assert.doesNotMatch(setCookie, /Domain=/i);
    const status = (await member(app, 'GET', '/jellypass/household/v1/status', { headers: { Cookie: cookie } })).json();
    assert.deepEqual([status.required, status.available, status.unlocked, status.device.label, status.device.carrier], [true, true, true, 'Firefox on Linux', 'cookie']);
    // The profile picker, then one tap for a passwordless member.
    assert.deepEqual(names(await member(app, 'GET', '/Users/Public', { headers: { Cookie: cookie } })), ['Alice', 'Ann']);
    const ann = await signIn(app, 'Ann', '', { headers: { Cookie: cookie } });
    assert.equal(ann.answer.status, 200, ann.answer.text);
    // The token alone is enough after that: no cookie, as a player or a cast device would send it.
    assert.equal((await member(app, 'GET', '/Users/Me', { headers: tokenHeader(ann.token) })).status, 200);
    assert.equal((await member(app, 'GET', `/Users/Me?api_key=${ann.token}`)).status, 200);
    assert.equal((await member(app, 'GET', '/Users/Me', { headers: { 'X-Emby-Token': ann.token } })).status, 200);
    // The device cookie never reaches Jellyfin.
    assert.ok(app.jellyfin.requests.every((request) => !String(request.headers.cookie ?? '').includes('jellypass_device')));
    // Switching: Ann signs out of her profile, the picker is there again, Alice signs in.
    assert.equal((await member(app, 'POST', '/Sessions/Logout', { headers: tokenHeader(ann.token) })).status, 204);
    refused(await member(app, 'GET', '/Users/Me', { headers: tokenHeader(ann.token) }), 'signed-out profile');
    assert.deepEqual(names(await member(app, 'GET', '/Users/Public', { headers: { Cookie: cookie } })), ['Alice', 'Ann']);
    const alice = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    assert.equal(alice.answer.status, 200);
    assert.equal((await member(app, 'GET', '/Users/Me', { headers: tokenHeader(alice.token) })).status, 200);
    // A cookie-authenticated sign-in must come from the address's own pages.
    for (const headers of [{ 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' }, { Origin: 'https://evil.example.net' }]) {
      const crossSite = await member(app, 'POST', '/Users/AuthenticateByName', {
        headers: { Cookie: cookie, ...headers, Authorization: mediaBrowser({ Client: 'c', Device: 'd', DeviceId: 'x', Version: '1' }) },
        body: { Username: 'Alice', Pw: 'alice-pass' },
      });
      assert.equal(crossSite.status, 403, JSON.stringify(headers));
      assert.deepEqual(crossSite.json(), { error: 'cross_origin_request_refused' });
    }
    // The device signs out of the household: its cookie is cleared and every profile token of it is refused at once.
    const crossSignOut = await member(app, 'POST', '/jellypass/household/v1/sign-out', { headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' }, body: {} });
    assert.equal(crossSignOut.status, 403);
    const signOut = await member(app, 'POST', '/jellypass/household/v1/sign-out', { headers: { Cookie: cookie, ...SAME_ORIGIN }, body: {} });
    assert.equal(signOut.status, 200);
    assert.match(String(signOut.headers['set-cookie']), /^__Host-jellypass_device=; .*Max-Age=0/);
    refused(await member(app, 'GET', '/Users/Me', { headers: tokenHeader(alice.token) }), 'after device sign-out');
    assert.deepEqual((await member(app, 'GET', '/Users/Public', { headers: { Cookie: cookie } })).json(), []);
    await until(() => app.jellyfin.logouts.includes(alice.token), 'the token revoked at Jellyfin');
  });

  it('refuses unlocks that are not JSON from this address, and form posts', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    for (const headers of [{}, { 'Sec-Fetch-Site': 'cross-site' }, { Origin: 'https://evil.example.net' }, { Origin: 'null' }]) {
      const answer = await member(app, 'POST', '/jellypass/household/v1/unlock', { headers, body: { password: PASSWORD } });
      assert.equal(answer.status, 403, JSON.stringify(headers));
    }
    const form = await get(app.port, '/jellypass/household/v1/unlock', { Host: HOST_A, ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' }, { method: 'POST', body: `password=${encodeURIComponent(PASSWORD)}` });
    assert.equal(form.status, 415);
    assert.equal((await member(app, 'POST', '/jellypass/household/v1/unlock', { headers: SAME_ORIGIN, body: '{"password":' })).status, 400);
    assert.equal((await member(app, 'POST', '/jellypass/household/v1/unlock', { headers: SAME_ORIGIN, body: { password: PASSWORD, extra: true } })).status, 400);
    assert.equal((await member(app, 'GET', '/jellypass/household/v1/unlock')).status, 404);
  });

  it('gives a cookieless device its secret once, sent in X-JellyPass-Device and never in the URL', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    const { answer, secret } = await unlockDevice(app);
    assert.equal(answer.status, 201, answer.text);
    assert.match(secret, SECRET_SHAPE);
    assert.equal(answer.headers['set-cookie'], undefined);
    assert.equal(answer.json().device.label, 'Living room TV');
    assert.equal(answer.json().device.carrier, 'device');
    const header = { 'X-JellyPass-Device': secret };
    assert.deepEqual(names(await member(app, 'GET', '/Users/Public', { headers: header })), ['Alice', 'Ann']);
    // No same-origin requirement: a header is never sent by another site's page.
    const alice = await member(app, 'POST', '/Users/AuthenticateByName', {
      headers: { ...header, Authorization: mediaBrowser({ Client: 'TV', Device: 'TV', DeviceId: 'tv-1', Version: '1' }) },
      body: { Username: 'Alice', Pw: 'alice-pass' },
    });
    assert.equal(alice.status, 200, alice.text);
    assert.ok(app.jellyfin.requests.every((request) => request.headers['x-jellypass-device'] === undefined), 'never relayed');
    // Not stored anywhere in plain text.
    const state = await readFile(app.stateFile, 'utf8');
    assert.ok(!state.includes(secret) && !state.includes(alice.json().AccessToken));
    // Two carriers naming different sessions are refused, not chosen between.
    const { cookie } = await unlock(app);
    refused(await member(app, 'GET', '/Users/Me', { headers: { ...header, Cookie: cookie, ...tokenHeader(alice.json().AccessToken) } }), 'conflict');
    refused(await member(app, 'POST', '/Users/AuthenticateByName', { headers: { ...header, Cookie: cookie }, body: { Username: 'Alice', Pw: 'alice-pass' } }), 'conflicting sign-in');
    // Its own sign-out, by header.
    assert.equal((await member(app, 'POST', '/jellypass/household/v1/sign-out', { headers: header, body: {} })).status, 200);
    assert.deepEqual((await member(app, 'GET', '/Users/Public', { headers: header })).json(), []);
  });

  it('accepts a recorded token only on its own household and address, and never mixed with another token', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    await turnOn(app, 'mill');
    const { cookie } = await unlock(app);
    const alice = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    refused(await member(app, 'GET', '/Users/Me', { host: HOST_B, headers: tokenHeader(alice.token) }), 'another household');
    refused(await member(app, 'GET', '/Users/Me', { headers: { ...tokenHeader(alice.token), 'X-Emby-Token': TOKENS[ALICE] } }), 'mixed with an unrecorded token');
    refused(await member(app, 'GET', `/Users/Me?api_key=${TOKENS[ALICE]}`, { headers: tokenHeader(alice.token) }), 'query and header');
    // Duplicate token parameters: refused (400 before the gate looks, as without household sign-in).
    assert.ok([400, 401].includes((await member(app, 'GET', `/Users/Me?api_key=${alice.token}&api_key=${TOKENS[ALICE]}`)).status), 'duplicate query parameters');
    const two = `MediaBrowser Token="${alice.token}", Token="${TOKENS[ALICE]}"`;
    refused(await member(app, 'GET', '/Users/Me', { headers: { Authorization: two } }), 'two Token fields');
    // Two lines of the same header (raw).
    const raw = await new Promise((resolve, reject) => {
      const request = httpRequest({ hostname: '127.0.0.1', port: app.port, path: '/Users/Me', method: 'GET', headers: [['Host', HOST_A], ['X-Emby-Token', alice.token], ['X-Emby-Token', TOKENS[ALICE]]] }, (response) => {
        response.resume();
        response.on('end', () => resolve(response.statusCode));
      });
      request.once('error', reject);
      request.end();
    });
    assert.equal(raw, 401);
    // A DeviceId is never proof: Alice's device ID with no recorded token is refused.
    refused(await member(app, 'GET', '/Users/Me', { headers: { Authorization: mediaBrowser({ Client: 'Jellyfin Web', Device: 'Firefox', DeviceId: 'browser-device-1', Version: '10.11.0' }), Cookie: cookie } }), 'device ID and cookie without a token');
    // The cookie with another session's token is refused.
    const second = await unlock(app);
    refused(await member(app, 'GET', '/Users/Me', { headers: { ...tokenHeader(alice.token), Cookie: second.cookie } }), 'another session\'s cookie');
    // And it still works with its own.
    assert.equal((await member(app, 'GET', '/Users/Me', { headers: { ...tokenHeader(alice.token), Cookie: cookie } })).status, 200);
  });

  it('records the token of a sign-in made with a recorded token and no cookie on that token\'s session', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    const { secret } = await unlockDevice(app);
    const alice = await member(app, 'POST', '/Users/AuthenticateByName', {
      headers: { 'X-JellyPass-Device': secret, Authorization: mediaBrowser({ Client: 'TV', Device: 'TV', DeviceId: 'tv-1', Version: '1' }) },
      body: { Username: 'Alice', Pw: 'alice-pass' },
    });
    const token = alice.json().AccessToken;
    const ann = await member(app, 'POST', '/Users/AuthenticateByName', {
      headers: { Authorization: mediaBrowser({ Client: 'TV', Device: 'TV', DeviceId: 'tv-1', Version: '1', Token: token }) },
      body: { Username: 'Ann', Pw: '' },
    });
    assert.equal(ann.status, 200, ann.text);
    const [device] = app.householdLogin.view('grove').devices;
    assert.equal(device.profiles, 2);
  });
});

describe('household sign-in: ending sessions', { timeout: 60_000 }, () => {
  it('signs one device or every device out from the admin API, refusing and revoking their tokens', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    const first = await unlock(app);
    const second = await unlock(app);
    const a = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: first.cookie } });
    const b = await signIn(app, 'Ann', '', { headers: { Cookie: second.cookie }, deviceId: 'browser-device-2' });
    const view = (await adminCall(app, 'GET', '/v1/groups/grove/household-login')).json();
    assert.equal(view.devices.length, 2);
    for (const device of view.devices) assert.deepEqual(Object.keys(device).sort(), ['carrier', 'createdAt', 'expiresAt', 'id', 'label', 'lastSeenAt', 'origin', 'profiles']);
    assert.ok(!JSON.stringify(view).includes(first.cookie.split('=')[1]) && !JSON.stringify(view).includes(a.token));
    const firstId = view.devices[0].id;
    // Whichever device that is, its token alone stops working.
    const ended = await adminCall(app, 'DELETE', `/v1/groups/grove/household-login/devices/${firstId}`);
    assert.equal(ended.status, 200);
    const aRefused = (await member(app, 'GET', '/Users/Me', { headers: tokenHeader(a.token) })).status === 401;
    const bRefused = (await member(app, 'GET', '/Users/Me', { headers: tokenHeader(b.token, 'browser-device-2') })).status === 401;
    assert.equal(aRefused !== bRefused, true, 'exactly one device signed out');
    assert.equal((await adminCall(app, 'DELETE', `/v1/groups/grove/household-login/devices/${firstId}`)).status, 404);
    assert.equal((await adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices/not-an-id')).status, 404);
    assert.equal((await adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices')).status, 200);
    refused(await member(app, 'GET', '/Users/Me', { headers: tokenHeader(a.token) }), 'a after all');
    refused(await member(app, 'GET', '/Users/Me', { headers: tokenHeader(b.token, 'browser-device-2') }), 'b after all');
    assert.deepEqual((await member(app, 'GET', '/Users/Public', { headers: { Cookie: first.cookie } })).json(), []);
    await until(() => app.jellyfin.logouts.includes(a.token) && app.jellyfin.logouts.includes(b.token), 'both tokens revoked');
    await until(() => app.store.getLoginRevocations().length === 0, 'the revocation queue empty');
  });

  it('ends every session when the password changes', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    const { cookie } = await unlock(app);
    const { token } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    await setPassword(app, OTHER_PASSWORD);
    refused(await member(app, 'GET', '/Users/Me', { headers: tokenHeader(token) }), 'after the password change');
    assert.deepEqual((await member(app, 'GET', '/Users/Public', { headers: { Cookie: cookie } })).json(), []);
    assert.equal((await unlock(app)).answer.status, 401, 'the old password unlocks nothing');
    assert.equal((await unlock(app, { password: OTHER_PASSWORD })).answer.status, 200);
    await until(() => app.jellyfin.logouts.includes(token), 'revoked at Jellyfin');
  });

  it('leaves no usable token of a removed member, a deleted household or an address no longer the household\'s', async (t) => {
    const addresses = { grove: { origin: 'https://media.example.com', aliases: ['https://watch.example.org'] } };
    const app = await startApp(t, appWorld(), { app: false, addresses });
    await turnOn(app);
    const { cookie } = await unlock(app);
    const alice = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    const ann = await signIn(app, 'Ann', '', { headers: { Cookie: cookie }, deviceId: 'browser-device-2' });
    // Ann leaves the household: her token is refused and revoked; Alice's is not.
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove', { name: 'Grove', userIds: [ALICE] })).status, 200);
    refused(await member(app, 'GET', '/Users/Me', { headers: tokenHeader(ann.token, 'browser-device-2') }), 'removed member');
    assert.equal((await member(app, 'GET', '/Users/Me', { headers: tokenHeader(alice.token) })).status, 200);
    await until(() => app.jellyfin.logouts.includes(ann.token), 'Ann revoked');
    // A session unlocked on an alias ends when the alias is removed.
    const onAlias = await unlock(app, { host: 'watch.example.org' });
    assert.equal(onAlias.answer.status, 200, onAlias.answer.text);
    const aliasToken = (await signIn(app, 'Alice', 'alice-pass', { host: 'watch.example.org', headers: { Cookie: onAlias.cookie }, deviceId: 'alias-device' })).token;
    assert.equal((await member(app, 'GET', '/Users/Me', { host: 'watch.example.org', headers: tokenHeader(aliasToken, 'alias-device') })).status, 200);
    // A token is accepted only on the address its session unlocked on.
    refused(await member(app, 'GET', '/Users/Me', { host: 'media.example.com', headers: tokenHeader(aliasToken, 'alias-device') }), 'another address');
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/addresses', { origin: 'https://media.example.com', aliases: [] })).status, 200);
    assert.equal(app.householdLogin.view('grove').devices.some((device) => device.origin === 'https://watch.example.org'), false);
    await until(() => app.jellyfin.logouts.includes(aliasToken), 'alias token revoked');
    // The household is deleted: nothing of it is left.
    const deleted = await adminCall(app, 'DELETE', '/v1/groups/grove?titles=release');
    assert.equal(deleted.status, 200, deleted.text);
    assert.equal(app.store.getHouseholdLogins().grove, undefined);
    await until(() => app.jellyfin.logouts.includes(alice.token), 'every token of the deleted household revoked');
  });

  it('closes open WebSockets and in-progress streams of a session the moment it ends', async (t) => {
    const held = [];
    const app = await startApp(t, appWorld({
      acceptWebSockets: true,
      relayedAnswer(request, response, route) {
        if (!route.startsWith('/videos/')) return false;
        response.writeHead(200, { 'Content-Type': 'video/mp4' });
        response.write(Buffer.alloc(1024));
        held.push(response);
        return true;
      },
    }), { app: false });
    t.after(() => { for (const response of held) response.destroy(); });
    await turnOn(app);
    const { cookie } = await unlock(app);
    const { token } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    const socket = await openSocket(app, `/socket?api_key=${token}&deviceId=browser-device-1`);
    assert.match(socket.answer, /^HTTP\/1\.1 101 /);
    const stream = await new Promise((resolve, reject) => {
      const request = httpRequest({ hostname: '127.0.0.1', port: app.port, path: `/Videos/${ITEMS.ownMovie}/stream?static=true&api_key=${token}`, headers: { Host: HOST_A } }, (response) => {
        const closed = new Promise((done) => { response.once('close', done); response.once('error', done); request.once('error', done); });
        response.once('data', () => resolve({ status: response.statusCode, closed }));
      });
      request.once('error', reject);
      request.end();
    });
    assert.equal(stream.status, 200);
    assert.equal((await adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices')).status, 200);
    await Promise.race([Promise.all([socket.closed, stream.closed]), delay(3000).then(() => { throw new Error('connections still open'); })]);
  });

  it('closes a profile\'s WebSocket when that profile signs out', async (t) => {
    const app = await startApp(t, appWorld({ acceptWebSockets: true }), { app: false });
    await turnOn(app);
    const { cookie } = await unlock(app);
    const { token } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    const socket = await openSocket(app, '/socket', tokenHeader(token));
    assert.match(socket.answer, /^HTTP\/1\.1 101 /);
    assert.equal((await member(app, 'POST', '/Sessions/Logout', { headers: tokenHeader(token) })).status, 204);
    await Promise.race([socket.closed, delay(3000).then(() => { throw new Error('socket still open'); })]);
  });

  it('revokes a session ended while its sign-in was in flight, and refuses that sign-in (deterministic)', async (t) => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let arrived;
    const reached = new Promise((resolve) => { arrived = resolve; });
    const app = await startApp(t, appWorld({
      relayedAnswer(request, response, route) {
        if (route !== '/users/authenticatebyname') return false;
        arrived();
        void gate.then(() => {
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ User: { Id: ALICE, Name: 'Alice', Policy: { IsAdministrator: false } }, AccessToken: 'raced-token-0001', ServerId: 'server' }));
        });
        return true;
      },
    }), { app: false });
    await turnOn(app);
    const { cookie } = await unlock(app);
    const pending = signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    await reached;
    // The device is signed out while Jellyfin is still answering its sign-in.
    assert.equal((await member(app, 'POST', '/jellypass/household/v1/sign-out', { headers: { Cookie: cookie, ...SAME_ORIGIN }, body: {} })).status, 200);
    release();
    const { answer } = await pending;
    refused(answer, 'the raced sign-in');
    assert.ok(!answer.text.includes('raced-token-0001'), 'the token never reaches the client');
    await until(() => app.jellyfin.requests.some((request) => request.pathname.toLowerCase() === '/sessions/logout' && String(request.headers.authorization).includes('raced-token-0001')), 'the raced token revoked');
    refused(await member(app, 'GET', '/Users/Me', { headers: tokenHeader('raced-token-0001') }), 'the raced token');
  });

  it('turning it off restores the unchanged behaviour, and turning it on again refuses tokens recorded before', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    const { cookie } = await unlock(app);
    const { token } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    await require_(app, false);
    assert.deepEqual(names(await member(app, 'GET', '/Users/Public')), ['Alice', 'Ann']);
    assert.equal((await member(app, 'GET', '/Users/Me', { headers: tokenHeader(TOKENS[ALICE]) })).status, 200);
    await require_(app, true);
    refused(await member(app, 'GET', '/Users/Me', { headers: tokenHeader(token) }), 'recorded before it was turned off');
    // The device itself stays unlocked: only its profiles sign in again.
    assert.deepEqual(names(await member(app, 'GET', '/Users/Public', { headers: { Cookie: cookie } })), ['Alice', 'Ann']);
  });
});

describe('household sign-in: limits', { timeout: 60_000 }, () => {
  it('limits unlocks per network without letting an outsider lock the household out', async (t) => {
    const app = await startApp(t, appWorld(), { app: false, trustedProxies: ['127.0.0.1'], householdLoginOptions: { unlockDelayStepMs: 400, unlockDelayMaxMs: 400 } });
    await turnOn(app);
    // A known network: the household's own, where it unlocked before.
    const home = { 'X-Forwarded-For': '198.51.100.20' };
    assert.equal((await unlock(app, { headers: home })).answer.status, 200);
    const outsider = { 'X-Forwarded-For': '203.0.113.9' };
    for (let attempt = 0; attempt < 10; attempt += 1) assert.equal((await unlock(app, { password: `guess ${attempt}`, headers: outsider })).answer.status, 401);
    const limited = (await unlock(app, { headers: outsider })).answer;
    assert.equal(limited.status, 429, 'even the right password, from that network');
    assert.deepEqual(limited.json(), { error: 'too_many_unlock_attempts' });
    assert.ok(Number(limited.headers['retry-after']) >= 1);
    // Failures from unknown networks slow unknown networks down, not the household's own.
    const started = performance.now();
    assert.equal((await unlock(app, { headers: home })).answer.status, 200);
    assert.ok(performance.now() - started < 350, 'the household\'s own network does not wait');
    const elsewhere = performance.now();
    assert.equal((await unlock(app, { headers: { 'X-Forwarded-For': '192.0.2.44' } })).answer.status, 200, 'a new network still unlocks with the password');
    assert.ok(performance.now() - elsewhere >= 350, 'after waiting');
    // The cookieless carrier shares the same limits.
    assert.equal((await unlockDevice(app, { headers: outsider })).answer.status, 429);
  });

  it('bounds sessions per household and tokens per session, revoking what it evicts', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    const login = app.householdLogin;
    await unlock(app);
    const { origin } = login.view('grove').devices[0];
    for (let index = 0; index < MAX_SESSIONS_PER_HOUSEHOLD + 3; index += 1) {
      const result = await login.unlock('grove', origin, { password: PASSWORD, carrier: 'device', label: `Device ${index}`, network: `10.0.${index}.1` });
      assert.equal(result.status, 'unlocked');
    }
    assert.equal(login.view('grove').devices.length, MAX_SESSIONS_PER_HOUSEHOLD);
    const sessionId = login.view('grove').devices[0].id;
    const tokens = [];
    for (let index = 0; index < MAX_TOKENS_PER_SESSION + 2; index += 1) {
      const token = `bounded-token-${index}`;
      tokens.push(token);
      assert.equal(await login.recordToken('grove', sessionId, { token, userId: ALICE, deviceId: `d-${index}` }), true);
    }
    assert.equal(login.view('grove').devices.find((device) => device.id === sessionId).profiles, MAX_TOKENS_PER_SESSION);
    assert.equal(login.token('grove', origin, tokenHash(tokens[0])), undefined, 'the oldest token evicted');
    assert.ok(login.token('grove', origin, tokenHash(tokens.at(-1))));
  });

  it('records concurrent sign-ins of one session without losing any, and keeps last use off the disk between writes', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    const { cookie } = await unlock(app);
    const signIns = await Promise.all(Array.from({ length: 8 }, (_, index) => signIn(app, index % 2 ? 'Ann' : 'Alice', index % 2 ? '' : 'alice-pass', { headers: { Cookie: cookie }, deviceId: `parallel-${index}` })));
    for (const { answer } of signIns) assert.equal(answer.status, 200);
    assert.equal(app.householdLogin.view('grove').devices[0].profiles, 8);
    for (const [index, { token }] of signIns.entries()) assert.equal((await member(app, 'GET', '/Users/Me', { headers: tokenHeader(token, `parallel-${index}`) })).status, 200);
    const before = await readFile(app.stateFile, 'utf8');
    for (let index = 0; index < 5; index += 1) await member(app, 'GET', '/Users/Public', { headers: { Cookie: cookie } });
    assert.equal(await readFile(app.stateFile, 'utf8'), before, 'using a device writes nothing to the state file at once');
  });
});

describe('household sign-in: the service', { timeout: 60_000 }, () => {
  async function service(t, options = {}) {
    const file = path.join(await makeTempDir(t, 'jfa-login-'), 'grants.json');
    const store = new GrantStore(file);
    await store.load();
    await store.upsertGroup({ id: 'grove', name: 'Grove', userIds: [ALICE, ANN] });
    const calls = [];
    const jellyfin = {
      failures: 0,
      async logout(token) {
        calls.push(['logout', token]);
        if (jellyfin.failures > 0) { jellyfin.failures -= 1; throw new Error('Jellyfin POST /Sessions/Logout returned 503'); }
        return true;
      },
      async deleteDevice(deviceId) {
        calls.push(['deleteDevice', deviceId]);
        if (jellyfin.failures > 0) { jellyfin.failures -= 1; throw new Error('Jellyfin DELETE /Devices returned 503'); }
      },
    };
    // Real time, which a test may move ahead (the retry schedule runs on timers).
    let offset = 0;
    const login = new HouseholdLogin({
      store,
      jellyfin,
      memberIds: (id) => store.getGroup(id)?.userIds,
      addresses: () => ['https://jelly-grove.example.test'],
      now: () => Date.now() + offset,
      scrypt: { N: 1024, r: 8, p: 1, keyLength: 32 },
      unlockFailureDelayMs: 0,
      revokeRetry: { firstMs: 20, maxMs: 40, signOutDelayMs: 0, ...options.revokeRetry },
    });
    t.after(() => login.close());
    await login.setPassword('grove', PASSWORD);
    await login.setRequired('grove', true);
    return { file, store, login, jellyfin, calls, advance: (ms) => { offset += ms; }, origin: 'https://jelly-grove.example.test' };
  }

  it('retries a revocation Jellyfin could not take, and keeps it queued across a restart', async (t) => {
    const { file, login, jellyfin, calls, origin } = await service(t);
    const unlocked = await login.unlock('grove', origin, { password: PASSWORD, carrier: 'device', label: 'TV', network: '10.0.0.1' });
    const sessionId = unlocked.session.id;
    await login.recordToken('grove', sessionId, { token: 'retry-token', userId: ALICE, deviceId: 'tv-1' });
    jellyfin.failures = 2;
    await login.endSession('grove', sessionId);
    assert.equal(login.token('grove', origin, tokenHash('retry-token')), undefined, 'refused at once');
    const queued = JSON.parse(await readFile(file, 'utf8')).householdLoginRevocations;
    assert.equal(queued.length, 1, 'queued in the same write that ended the session');
    assert.equal(queued[0].tokenHash, tokenHash('retry-token'));
    assert.ok(!JSON.stringify(queued).includes('retry-token'));
    await until(() => calls.filter(([kind]) => kind === 'logout').length >= 3, 'two failures then success');
    await until(async () => (JSON.parse(await readFile(file, 'utf8')).householdLoginRevocations ?? []).length === 0, 'the queue emptied');
  });

  it('signs a token out again while Jellyfin still accepts it after saying it signed it out', async (t) => {
    const { file, login, jellyfin, calls, origin } = await service(t);
    // Seen once against Jellyfin 10.11: POST /Sessions/Logout answered and logged the token out, and the token kept working.
    let stillWorks = 2;
    jellyfin.tokenWorks = async (token) => {
      calls.push(['tokenWorks', token]);
      if (stillWorks > 0) { stillWorks -= 1; return true; }
      return false;
    };
    const unlocked = await login.unlock('grove', origin, { password: PASSWORD, carrier: 'device', label: 'TV', network: '10.0.0.1' });
    await login.recordToken('grove', unlocked.session.id, { token: 'sticky-token', userId: ALICE, deviceId: 'tv-1' });
    await login.endSession('grove', unlocked.session.id);
    await until(async () => (JSON.parse(await readFile(file, 'utf8')).householdLoginRevocations ?? []).length === 0, 'the queue emptied');
    assert.deepEqual(calls, [
      ['logout', 'sticky-token'], ['tokenWorks', 'sticky-token'],
      ['logout', 'sticky-token'], ['tokenWorks', 'sticky-token'],
      ['logout', 'sticky-token'], ['tokenWorks', 'sticky-token'],
    ]);
    // A token Jellyfin did not know (logout false) is not checked: it is gone already.
    calls.length = 0;
    const again = await login.unlock('grove', origin, { password: PASSWORD, carrier: 'device', label: 'TV', network: '10.0.0.1' });
    await login.recordToken('grove', again.session.id, { token: 'gone-token', userId: ALICE, deviceId: 'tv-1' });
    jellyfin.logout = async (token) => { calls.push(['logout', token]); return false; };
    await login.endSession('grove', again.session.id);
    await until(async () => (JSON.parse(await readFile(file, 'utf8')).householdLoginRevocations ?? []).length === 0, 'the queue emptied');
    assert.deepEqual(calls, [['logout', 'gone-token']]);
  });

  it('revokes by DeviceId after a restart, when only the token\'s hash is known, unless another live token shares it', async (t) => {
    const { file, store, login, calls, origin } = await service(t);
    const first = await login.unlock('grove', origin, { password: PASSWORD, carrier: 'device', label: 'A', network: '10.0.0.1' });
    const second = await login.unlock('grove', origin, { password: PASSWORD, carrier: 'device', label: 'B', network: '10.0.0.2' });
    await login.recordToken('grove', first.session.id, { token: 'old-token-1', userId: ALICE, deviceId: 'shared-device' });
    await login.recordToken('grove', second.session.id, { token: 'old-token-2', userId: ANN, deviceId: 'shared-device' });
    await login.recordToken('grove', first.session.id, { token: 'old-token-3', userId: ANN, deviceId: 'own-device' });
    await login.close();
    // Restarted: nothing in memory.
    const reloaded = new GrantStore(file);
    await reloaded.load();
    const restarted = new HouseholdLogin({
      store: reloaded,
      jellyfin: { logout: async (token) => { calls.push(['logout', token]); return true; }, deleteDevice: async (id) => { calls.push(['deleteDevice', id]); } },
      memberIds: (id) => reloaded.getGroup(id)?.userIds,
      addresses: () => [origin],
      scrypt: { N: 1024, r: 8, p: 1, keyLength: 32 },
      revokeRetry: { firstMs: 20, maxMs: 40, signOutDelayMs: 0 },
    });
    t.after(() => restarted.close());
    calls.length = 0;
    await restarted.endSession('grove', first.session.id, 'admin_sign_out');
    await until(() => reloaded.getLoginRevocations().length === 0, 'revocations done');
    assert.deepEqual(calls, [['deleteDevice', 'own-device']], 'the shared DeviceId is left to Jellyfin while another live token uses it');
    assert.equal(restarted.token('grove', origin, tokenHash('old-token-1')), undefined, 'still refused');
    void store;
  });

  it('ends sessions that were idle too long, and refuses a session ended in the middle of recording', async (t) => {
    const { login, origin, advance } = await service(t);
    const unlocked = await login.unlock('grove', origin, { password: PASSWORD, carrier: 'cookie', label: 'Browser', network: '10.0.0.1' });
    assert.ok(login.session('grove', origin, [unlocked.secret]).session);
    advance(SESSION_IDLE_MS + 1000);
    assert.equal(login.session('grove', origin, [unlocked.secret]).session, undefined, 'expired');
    assert.equal(await login.recordToken('grove', unlocked.session.id, { token: 'late', userId: ALICE, deviceId: 'd' }), false);
    const fresh = await login.unlock('grove', origin, { password: PASSWORD, carrier: 'cookie', label: 'Browser', network: '10.0.0.1' });
    // The end and the recording race: whichever the chain takes first, a token is never left recorded on an ended session.
    const [, recorded] = await Promise.all([login.endSession('grove', fresh.session.id), login.recordToken('grove', fresh.session.id, { token: 'raced', userId: ALICE, deviceId: 'd' })]);
    assert.equal(recorded, false);
    assert.equal(login.token('grove', origin, tokenHash('raced')), undefined);
  });

  it('checks a password while it changes without unlocking with the old one, and bounds concurrent hashing', async (t) => {
    const { login, origin } = await service(t);
    const attempts = Array.from({ length: 40 }, (_, index) => login.unlock('grove', origin, { password: index % 2 ? PASSWORD : 'wrong password', carrier: 'device', label: '', network: `10.1.${index}.1` }));
    const change = login.setPassword('grove', OTHER_PASSWORD);
    const results = await Promise.all(attempts);
    await change;
    assert.ok(results.every((result) => ['unlocked', 'invalid_password', 'busy', 'limited'].includes(result.status)));
    assert.ok(results.some((result) => result.status === 'busy'), 'a full queue answers busy, it does not pile up');
    assert.equal(login.view('grove').devices.length, 0, 'every session from the old password ended with it');
  });
});

describe('household sign-in: state file (schema 10)', { timeout: 60_000 }, () => {
  async function file(t, contents) {
    const target = path.join(await makeTempDir(t, 'jfa-login-state-'), 'grants.json');
    await writeFile(target, typeof contents === 'string' ? contents : JSON.stringify(contents));
    return target;
  }
  const base = { version: 10, grants: {}, groups: { grove: { id: 'grove', name: 'Grove', userIds: [ALICE], appEnabled: true, tvAddonEnabled: false } }, catalog: { items: {} }, passwordlessUserIds: [], handledRequestIds: [] };
  const password = { algorithm: 'scrypt', N: 1024, r: 8, p: 1, keyLength: 32, salt: Buffer.alloc(16, 1).toString('base64'), hash: Buffer.alloc(32, 2).toString('base64') };
  const session = { secretHash: 'a'.repeat(64), carrier: 'cookie', label: 'Browser', origin: 'https://jelly-grove.example.test', createdAt: '2026-12-01T00:00:00.000Z', lastSeenAt: '2026-12-01T00:00:00.000Z', expiresAt: '2027-03-01T00:00:00.000Z', tokens: { ['b'.repeat(64)]: { userId: ALICE, deviceId: 'd', mintedAt: '2026-12-01T00:00:00.000Z' } } };

  it('loads a valid household sign-in entry and keeps it byte for byte', async (t) => {
    const text = JSON.stringify({ ...base, householdLogins: { grove: { required: true, password, passwordChangedAt: '2026-12-01T00:00:00.000Z', sessions: { ['c'.repeat(32)]: session } } } });
    const target = await file(t, text);
    const store = new GrantStore(target);
    await store.load();
    assert.equal(store.getHouseholdLogins().grove.required, true);
    assert.equal(await readFile(target, 'utf8'), text);
  });

  it('refuses a corrupted or impossible entry at load, leaving the file untouched (JellyPass does not start)', async (t) => {
    const invalid = [
      { grove: { required: true, sessions: {} } },
      { grove: { required: false, password: { ...password, N: 1000 }, sessions: {} } },
      { grove: { required: false, password: { ...password, hash: 'AAAA' }, sessions: {} } },
      { grove: { required: false, password, sessions: { 'not-an-id': session } } },
      { grove: { required: false, password, sessions: { ['c'.repeat(32)]: { ...session, secretHash: 'plain-secret' } } } },
      { grove: { required: false, password, sessions: { ['c'.repeat(32)]: { ...session, origin: 'https://x.example/path' } } } },
      { grove: { required: false, password, sessions: { ['c'.repeat(32)]: { ...session, extra: true } } } },
      { grove: { required: 'yes', password, sessions: {} } },
      { grove: { required: false, password, sessions: {}, extra: 1 } },
      ['grove'],
    ];
    for (const householdLogins of invalid) {
      const text = JSON.stringify({ ...base, householdLogins });
      const target = await file(t, text);
      await assert.rejects(new GrantStore(target).load(), /householdLogins/, JSON.stringify(householdLogins));
      assert.equal(await readFile(target, 'utf8'), text);
    }
    for (const revocations of [[{ tokenHash: 'x' }], 'nope', [{ tokenHash: 'b'.repeat(64), householdId: 'grove', deviceId: 'd', since: 'yesterday', attempts: 0, nextAt: '2026-12-01T00:00:00.000Z' }]]) {
      const text = JSON.stringify({ ...base, householdLoginRevocations: revocations });
      const target = await file(t, text);
      await assert.rejects(new GrantStore(target).load(), /householdLoginRevocations/);
      assert.equal(await readFile(target, 'utf8'), text);
    }
    // A v9 file cannot hold household sign-in state: one that does was not written by any release.
    const v9 = JSON.stringify({ ...base, version: 9, householdLogins: {} });
    const target = await file(t, v9);
    await assert.rejects(new GrantStore(target).load(), /household sign-in before schema 10/);
    assert.equal(await readFile(target, 'utf8'), v9);
  });

  it('drops the entry of a household deleted by an older build, queuing its tokens for revocation', async (t) => {
    const target = await file(t, { ...base, householdLogins: { gone: { required: true, password, sessions: { ['c'.repeat(32)]: session } } } });
    const store = new GrantStore(target);
    await store.load();
    assert.deepEqual(store.getHouseholdLogins(), {});
    assert.deepEqual(store.getLoginRevocations().map((entry) => [entry.tokenHash, entry.householdId]), [['b'.repeat(64), 'gone']]);
  });

  it('is refused by 4.7.0, so a rollback restores the v9 backup the upgrade kept', async (t) => {
    const v9 = JSON.stringify({ ...base, version: 9 });
    const target = await file(t, v9);
    await new GrantStore(target).load();
    assert.equal(JSON.parse(await readFile(target, 'utf8')).version, 10);
    const { GrantStore: GrantStore470 } = await import(new URL('./fixtures/store-v4.7.0/store.js', import.meta.url).href);
    const upgraded = await readFile(target, 'utf8');
    await assert.rejects(new GrantStore470(target).load(), /unsupported state schema version/);
    assert.equal(await readFile(target, 'utf8'), upgraded, 'refused without a change');
    await writeFile(target, await readFile(`${target}.v9.bak`, 'utf8'));
    const older = new GrantStore470(target);
    await older.load();
    assert.equal(older.getGroup('grove').name, 'Grove');
  });
});
