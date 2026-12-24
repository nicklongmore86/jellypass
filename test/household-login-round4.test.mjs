// Household sign-in, review round 4: a household with the switch off never waits on or is refused by household sign-in
// (R1); nothing slow runs while household sign-in's queue is held (R2); generations are per household (R3); access ends
// the moment membership, an address or a session changes (R4). Every person, token, password and address is synthetic.
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, it } from 'node:test';
import { tokenHash } from '../dist/household-login.js';
import { StateNotSavedError } from '../dist/state-not-saved.js';
import { GrantStore } from '../dist/store.js';
import { ADMIN_HOST, ALICE, ANN, BOB, CAROL, HOST_A, HOST_B, ITEMS, OUTSIDER, TOKENS, get, startApp, world } from './support/household-app.mjs';
import { makeTempDir } from './support/temp-dir.mjs';

const require = createRequire(import.meta.url);
const PASSWORD = 'correct horse battery';
const PASSWORDS = { [ALICE]: 'alice-pass', [ANN]: '', [BOB]: 'bob-pass', [CAROL]: 'carol-pass' };
const ADMIN = { Host: ADMIN_HOST, Authorization: 'Bearer admin-secret' };
const SAME_ORIGIN = { 'Sec-Fetch-Site': 'same-origin' };
const HOST_C = 'jelly-heath.example.test';
const THREE = [
  { id: 'grove', name: 'Grove', userIds: [ALICE, ANN] },
  { id: 'mill', name: 'Mill', userIds: [BOB] },
  { id: 'heath', name: 'Heath', userIds: [CAROL, OUTSIDER] },
];
const DAY = 24 * 60 * 60 * 1000;
const appWorld = (extra = {}) => Object.assign(world({ passwords: PASSWORDS }), extra);

function adminCall(app, method, pathname, body) {
  return get(app.adminPort, pathname, {
    ...ADMIN,
    ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(JSON.stringify(body)) }),
  }, { method, body: body === undefined ? undefined : JSON.stringify(body) });
}

function member(app, method, pathname, { host = HOST_A, headers = {}, body } = {}) {
  const text = body === undefined ? undefined : JSON.stringify(body);
  return get(app.port, pathname, { Host: host, ...(text === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) }), ...headers }, { method, body: text });
}

async function unlock(app, { host = HOST_A, headers = {}, password = PASSWORD } = {}) {
  const answer = await member(app, 'POST', '/jellypass/household/v1/unlock', { host, headers: { ...SAME_ORIGIN, ...headers }, body: { password } });
  return { answer, cookie: ([answer.headers['set-cookie'] ?? []].flat()[0] ?? '').split(';', 1)[0] };
}

const mediaBrowser = (fields) => `MediaBrowser ${Object.entries(fields).map(([name, value]) => `${name}="${value}"`).join(', ')}`;
const tokenHeader = (token, deviceId = 'browser-device-1') => ({ Authorization: mediaBrowser({ Client: 'Jellyfin Web', Device: 'Firefox', DeviceId: deviceId, Version: '10.11.0', Token: token }) });

async function signIn(app, name, password, { host = HOST_A, headers = {}, deviceId = 'browser-device-1', token } = {}) {
  const answer = await member(app, 'POST', '/Users/AuthenticateByName', {
    host,
    headers: { ...SAME_ORIGIN, Authorization: mediaBrowser({ Client: 'Jellyfin Web', Device: 'Firefox', DeviceId: deviceId, Version: '10.11.0', ...(token ? { Token: token } : {}) }), ...headers },
    body: { Username: name, Pw: password },
  });
  return { answer, token: answer.status === 200 ? answer.json().AccessToken : undefined };
}

async function turnOn(app, group = 'grove') {
  assert.equal((await adminCall(app, 'PUT', `/v1/groups/${group}/household-login/password`, { password: PASSWORD })).status, 200);
  assert.equal((await adminCall(app, 'PUT', `/v1/groups/${group}/household-login`, { required: true })).status, 200);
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

/** The promise's value, or a failure naming `what` when it takes longer than `ms`. */
function within(promise, ms, what) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: no answer within ${ms} ms`)), ms); })]).finally(() => clearTimeout(timer));
}

/** A hold: `hold()` (as the fakes' hooks take) waits until `release()`; `reached` resolves when the first call arrives. */
function holdable() {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let arrived;
  const reached = new Promise((resolve) => { arrived = resolve; });
  let calls = 0;
  return { hold: () => { calls += 1; arrived(); return gate; }, reached, release: () => release(), get calls() { return calls; } };
}

/** Holds the next `count` scrypt derivations in this process until released (node:crypto, as household sign-in calls it). */
function holdScrypt(t, count = 1) {
  const crypto = require('node:crypto');
  const original = crypto.scrypt;
  const held = holdable();
  let left = count;
  crypto.scrypt = (...args) => {
    if (left <= 0) return original(...args);
    left -= 1;
    void held.hold().then(() => original(...args));
    return undefined;
  };
  syncBuiltinESMExports();
  const restore = () => {
    crypto.scrypt = original;
    syncBuiltinESMExports();
  };
  t.after(() => { held.release(); restore(); });
  return { ...held, restore };
}

/** Holds every write of the state file under `dir` (node:fs/promises writeFile, as GrantStore writes) until released. */
function holdStateWrites(t, dir) {
  const fsp = require('node:fs/promises');
  const original = fsp.writeFile;
  const held = holdable();
  fsp.writeFile = (file, ...rest) => (String(file).startsWith(path.join(dir, 'grants.json')) ? held.hold().then(() => original(file, ...rest)) : original(file, ...rest));
  syncBuiltinESMExports();
  const restore = () => {
    fsp.writeFile = original;
    syncBuiltinESMExports();
  };
  t.after(() => { held.release(); restore(); });
  return { ...held, restore };
}

function openSocket(app, pathname, headers = {}, host = HOST_A) {
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join('');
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

/** An in-progress stream through the household address (the fake holds it open), and when it closes. */
function openStream(app, token, host = HOST_A) {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ hostname: '127.0.0.1', port: app.port, path: `/Videos/${ITEMS.ownMovie}/stream?static=true&api_key=${token}`, headers: { Host: host } }, (response) => {
      const closed = new Promise((done) => { response.once('close', done); response.once('error', done); request.once('error', done); });
      response.once('data', () => resolve({ status: response.statusCode, closed }));
    });
    request.once('error', reject);
    request.end();
  });
}

/** A world whose fake holds open every stream it is asked for (closed at the end of the test). */
function streamingWorld(t, extra = {}) {
  const held = [];
  t.after(() => { for (const response of held) response.destroy(); });
  return appWorld({
    acceptWebSockets: true,
    relayedAnswer(request, response, route) {
      if (!route.startsWith('/videos/')) return false;
      response.writeHead(200, { 'Content-Type': 'video/mp4' });
      response.write(Buffer.alloc(1024));
      held.push(response);
      return true;
    },
    ...extra,
  });
}

const closedWithin = (closed, ms, what) => within(closed, ms, what);

// ---------------------------------------------------------------------------------------------------------------------

describe('round 4, R1/R2: nothing slow holds another household up', { timeout: 60_000 }, () => {
  it('a switch-off household signs in at once while forget-person waits on Seerr, a revocation waits on Jellyfin and an unlock is hashing; another switch-on household too', async (t) => {
    const state = appWorld();
    const app = await startApp(t, state, { app: false, households: THREE });
    await turnOn(app, 'grove');
    await turnOn(app, 'heath');
    const grove = await unlock(app);
    const heath = await unlock(app, { host: HOST_C });
    assert.equal(heath.answer.status, 200, heath.answer.text);
    const alice = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: grove.cookie } });
    assert.ok(alice.token);
    // 1. Forget-person waits on Seerr's request list (a person whose Jellyfin account is gone).
    delete state.jellyfinUsers[OUTSIDER];
    const seerr = holdable();
    state.holdRequestList = seerr.hold;
    const forgetting = adminCall(app, 'DELETE', `/v1/people/${OUTSIDER}`);
    await within(seerr.reached, 3000, 'forget-person reached Seerr');
    // 2. A revocation waits on Jellyfin: grove signs every device out, and Jellyfin holds the sign-out.
    const logout = holdable();
    state.holdLogout = logout.hold;
    assert.equal((await within(adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices'), 3000, 'sign-out-all')).status, 200);
    await within(logout.reached, 3000, 'the revocation reached Jellyfin');
    // 3. An unlock is hashing (its scrypt held).
    const scrypt = holdScrypt(t, 1);
    const hashing = unlock(app, { headers: { 'X-Forwarded-For': '10.4.4.4' } });
    await within(scrypt.reached, 3000, 'the unlock reached scrypt');
    // The switch-off household: as on main, at once.
    const bob = await within(signIn(app, 'Bob', 'bob-pass', { host: HOST_B }), 2000, 'switch-off sign-in');
    assert.equal(bob.answer.status, 200, bob.answer.text);
    assert.equal((await within(member(app, 'GET', '/Users/Me', { host: HOST_B, headers: tokenHeader(bob.token) }), 2000, 'switch-off request')).status, 200);
    // Another household that requires household sign-in: its profile sign-in is recorded at once too.
    const carol = await within(signIn(app, 'Carol', 'carol-pass', { host: HOST_C, headers: { Cookie: heath.cookie } }), 2000, 'switch-on sign-in');
    assert.equal(carol.answer.status, 200, carol.answer.text);
    assert.equal((await member(app, 'GET', '/Users/Me', { host: HOST_C, headers: tokenHeader(carol.token) })).status, 200);
    seerr.release();
    logout.release();
    scrypt.release();
    assert.equal((await forgetting).status, 200);
    assert.equal((await hashing).answer.status, 200);
  });

  it('while a state write is held, a switch-off household signs in and is served as on main', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app, 'grove');
    const writes = holdStateWrites(t, path.dirname(app.stateFile));
    // A write in flight: grove signs every device out (its answer waits for the write).
    const signingOut = adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices');
    await within(writes.reached, 3000, 'the write is held');
    const bob = await within(signIn(app, 'Bob', 'bob-pass', { host: HOST_B }), 2000, 'switch-off sign-in');
    assert.equal(bob.answer.status, 200, bob.answer.text);
    assert.equal((await within(member(app, 'GET', '/Users/Me', { host: HOST_B, headers: tokenHeader(bob.token) }), 2000, 'switch-off request')).status, 200);
    assert.equal((await within(member(app, 'GET', '/Users/Public', { host: HOST_B }), 2000, 'switch-off profile list')).status, 200);
    writes.release();
    assert.equal((await signingOut).status, 200);
  });

  it('a failed save is answered within the deadline, revoking in parallel without holding the queue', async (t) => {
    const state = appWorld();
    const app = await startApp(t, state, { app: false, households: THREE, householdLoginOptions: { reportDeadlineMs: 400 } });
    await turnOn(app, 'grove');
    await turnOn(app, 'heath');
    const grove = await unlock(app);
    assert.equal((await unlock(app, { host: HOST_C })).answer.status, 200);
    const tokens = [];
    for (const [name, password, deviceId] of [['Alice', 'alice-pass', 'a'], ['Ann', '', 'b']]) tokens.push((await signIn(app, name, password, { headers: { Cookie: grove.cookie }, deviceId })).token);
    const logout = holdable();
    state.holdLogout = logout.hold;
    const file = app.stateFile;
    await rename(file, `${file}.at-failure`);
    await mkdir(file);
    await writeFile(path.join(file, 'occupied'), '');
    t.after(() => rm(file, { recursive: true, force: true }));
    const started = Date.now();
    const answer = await within(adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices'), 3000, 'the failed save');
    assert.equal(answer.status, 503, answer.text);
    assert.deepEqual([answer.json().code, answer.json().saved, answer.json().tokens, answer.json().revokedAtJellyfin], ['not_saved', false, 2, 0]);
    assert.ok(Date.now() - started < 2000, 'answered at the deadline, not when Jellyfin answers');
    assert.ok(logout.calls >= 2, 'both sign-outs sent at once (in parallel)');
    // The queue is free: another household's unlock commits through it meanwhile (in effect, though its write fails too).
    const other = await within(unlock(app, { host: HOST_C, headers: { 'X-Forwarded-For': '10.9.9.9' } }), 2000, 'another household');
    assert.equal(other.answer.status, 200, other.answer.text);
    assert.equal(logout.calls >= 2, true);
    logout.release();
    await rm(file, { recursive: true, force: true });
  });
});

describe('round 4, R3: generations are per household', { timeout: 60_000 }, () => {
  for (const mode of ['on', 'off']) {
    it(`an address edit in one household leaves another's sign-in and unlock in flight alone (switch ${mode})`, async (t) => {
      const state = appWorld();
      const addresses = { grove: { origin: 'https://media.example.com', aliases: ['https://watch.example.org'] }, mill: { origin: 'https://mill.example.com', aliases: [] } };
      const app = await startApp(t, state, { app: false, addresses, trustedProxies: ['127.0.0.1'], householdLoginOptions: { unlockDelayStepMs: 500, unlockDelayMaxMs: 500 } });
      assert.equal((await adminCall(app, 'PUT', '/v1/groups/mill/household-login/password', { password: PASSWORD })).status, 200);
      if (mode === 'on') assert.equal((await adminCall(app, 'PUT', '/v1/groups/mill/household-login', { required: true })).status, 200);
      const device = await unlock(app, { host: 'mill.example.com', headers: { 'X-Forwarded-For': '10.0.0.1' } });
      assert.equal(device.answer.status, 200, device.answer.text);
      // An unlock in flight in mill: waiting after failures from other networks.
      for (let index = 0; index < 5; index += 1) await unlock(app, { host: 'mill.example.com', password: 'not the password', headers: { 'X-Forwarded-For': `198.51.100.${index + 1}` } });
      const unlocking = unlock(app, { host: 'mill.example.com', headers: { 'X-Forwarded-For': '203.0.113.7' } });
      // A sign-in in flight in mill: held at Jellyfin with its token minted.
      const held = holdable();
      state.holdSignIn = held.hold;
      const signingIn = signIn(app, 'Bob', 'bob-pass', { host: 'mill.example.com', headers: mode === 'on' ? { Cookie: device.cookie } : {} });
      await within(held.reached, 3000, 'the sign-in reached Jellyfin');
      state.holdSignIn = undefined;
      // Grove's alias is removed, then given back.
      assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/addresses', { origin: 'https://media.example.com', aliases: [] })).status, 200);
      assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/addresses', addresses.grove)).status, 200);
      held.release();
      const signedIn = await signingIn;
      assert.equal(signedIn.answer.status, 200, `mill's sign-in: ${signedIn.answer.text}`);
      assert.equal((await member(app, 'GET', '/Users/Me', { host: 'mill.example.com', headers: tokenHeader(signedIn.token) })).status, 200);
      const unlocked = (await unlocking).answer;
      assert.equal(unlocked.status, 200, `mill's unlock: ${unlocked.text}`);
    });
  }
});

describe('round 4, R4: access ends when membership or the household changes, before slow follow-up work', { timeout: 60_000 }, () => {
  for (const change of ['member removed', 'household deleted']) {
    it(`${change}: an open stream and WebSocket close while grant reconciliation is still held`, async (t) => {
      const grantWorld = {
        items: [...appWorld().items, { Id: ITEMS.tMovie, Name: 'Synthetic Movie One', Type: 'Movie', ProviderIds: { Tmdb: '603' }, Tags: [], library: 'shared' }],
        grants: [{ request: { itemId: ITEMS.tMovie, mediaType: 'movie', requestId: '7300601', userId: ALICE, groupIds: ['grove'] } }],
      };
      const state = streamingWorld(t, grantWorld);
      const app = await startApp(t, state, { app: false, reconcile: true });
      await turnOn(app, 'grove');
      const device = await unlock(app);
      const { token } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: device.cookie } });
      const socket = await openSocket(app, '/socket', tokenHeader(token));
      assert.match(socket.answer, /^HTTP\/1\.1 101 /);
      const stream = await openStream(app, token);
      assert.equal(stream.status, 200);
      // Grant reconciliation's first call to Jellyfin (reading the title) is held.
      const policies = holdable();
      state.holdOwn = (request) => (request.method === 'GET' && /\/items/i.test(request.url) && request.url.includes(ITEMS.tMovie) ? policies.hold() : undefined);
      const changing = change === 'member removed'
        ? adminCall(app, 'PUT', '/v1/groups/grove', { name: 'Grove', userIds: [ANN] })
        : adminCall(app, 'DELETE', '/v1/groups/grove?titles=release');
      await within(policies.reached, 3000, 'grant reconciliation reached Jellyfin (held)');
      await closedWithin(Promise.all([socket.closed, stream.closed]), 2000, 'the stream and WebSocket closed while reconciliation is held');
      assert.notEqual((await member(app, 'GET', '/Users/Me', { headers: tokenHeader(token) })).status, 200, 'the token refused at once');
      state.holdOwn = undefined;
      policies.release();
      assert.equal((await changing).status, 200);
      await until(() => app.jellyfin.logouts.includes(token), 'revoked at Jellyfin');
    });
  }
});

describe('round 4: tracked tokens, the authorizing credential, the gateway disabled, failed writes, the reset list', { timeout: 60_000 }, () => {
  it('a token recorded by one household and used on a switch-off household\'s address closes there when it is signed out', async (t) => {
    const households = [{ id: 'grove', name: 'Grove', userIds: [ALICE, ANN] }, { id: 'mill', name: 'Mill', userIds: [BOB, ALICE] }];
    const app = await startApp(t, streamingWorld(t), { app: false, households });
    await turnOn(app, 'grove');
    const device = await unlock(app);
    const { token } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: device.cookie } });
    // Mill (switch off) lets a member's token in, as on main: this one, recorded by grove, too.
    const socket = await openSocket(app, '/socket', tokenHeader(token), HOST_B);
    assert.match(socket.answer, /^HTTP\/1\.1 101 /);
    const stream = await openStream(app, token, HOST_B);
    assert.equal(stream.status, 200);
    // Grove's device signs out: the token is queued for revocation, and its connections on mill close too.
    assert.equal((await member(app, 'POST', '/jellypass/household/v1/sign-out', { headers: { Cookie: device.cookie, ...SAME_ORIGIN }, body: {} })).status, 200);
    await closedWithin(Promise.all([socket.closed, stream.closed]), 2000, 'its connections on the switch-off household closed');
    // Another member's connection on mill, with a token household sign-in never recorded, stays open.
    const other = await openSocket(app, '/socket', tokenHeader(TOKENS[BOB]), HOST_B);
    assert.match(other.answer, /^HTTP\/1\.1 101 /);
    await adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices');
    await delay(100);
    assert.equal(other.socket.destroyed, false);
    other.socket.destroy();
  });

  it('a sign-in let in by a recorded token alone is refused when that token is signed out meanwhile; one let in by the cookie still works', async (t) => {
    const state = appWorld();
    const app = await startApp(t, state, { app: false });
    await turnOn(app, 'grove');
    const device = await unlock(app);
    const alice = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: device.cookie } });
    // By the token alone (no cookie), held at Jellyfin; meanwhile the token's profile signs out.
    let held = holdable();
    state.holdSignIn = held.hold;
    const byToken = signIn(app, 'Ann', '', { token: alice.token, deviceId: 'browser-device-1', headers: { 'Sec-Fetch-Site': 'none' } });
    await within(held.reached, 3000, 'the token sign-in reached Jellyfin');
    state.holdSignIn = undefined;
    assert.equal((await member(app, 'POST', '/Sessions/Logout', { headers: tokenHeader(alice.token) })).status, 204);
    held.release();
    const refused = await byToken;
    assert.equal(refused.answer.status, 401, refused.answer.text);
    // By the cookie: Ann signs in, then switches to Alice while Ann's token is signed out meanwhile: it still works.
    const ann = await signIn(app, 'Ann', '', { headers: { Cookie: device.cookie }, deviceId: 'browser-device-2' });
    held = holdable();
    state.holdSignIn = held.hold;
    const byCookie = signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: device.cookie } });
    await within(held.reached, 3000, 'the cookie sign-in reached Jellyfin');
    state.holdSignIn = undefined;
    assert.equal((await member(app, 'POST', '/Sessions/Logout', { headers: tokenHeader(ann.token, 'browser-device-2') })).status, 204);
    held.release();
    const switched = await byCookie;
    assert.equal(switched.answer.status, 200, switched.answer.text);
    assert.equal((await member(app, 'GET', '/Users/Me', { headers: tokenHeader(switched.token) })).status, 200);
  });

  it('with the household gateway disabled, a restart still revokes what is queued and ends expired sessions, and the admin sees it', async (t) => {
    const state = appWorld();
    const first = await startApp(t, state, { app: false });
    await turnOn(first, 'grove');
    const device = await unlock(first);
    const alice = await signIn(first, 'Alice', 'alice-pass', { headers: { Cookie: device.cookie } });
    const ann = await signIn(first, 'Ann', '', { headers: { Cookie: device.cookie }, deviceId: 'browser-device-2' });
    // Ann's token is queued (her profile signed out) while Jellyfin holds sign-outs; Alice's stays recorded.
    // (The profile's own sign-out, relayed, is not held; JellyPass's revocation of the token is.)
    const logout = holdable();
    state.holdLogout = (request) => (request.headers['x-forwarded-host'] ? Promise.resolve() : logout.hold());
    assert.equal((await member(first, 'POST', '/Sessions/Logout', { headers: tokenHeader(ann.token, 'browser-device-2') })).status, 204);
    await until(async () => JSON.parse(await readFile(first.stateFile, 'utf8')).householdLoginRevocations?.length === 1, 'queued on disk');
    const saved = JSON.parse(await readFile(first.stateFile, 'utf8'));
    const tokenKey = await readFile(path.join(path.dirname(first.stateFile), 'household-login.key'), 'utf8');
    logout.release();
    // Started again from those files without the household gateway, months later.
    const app = await startApp(t, appWorld(), { app: false, householdGateway: false, stateFile: saved, tokenKey, householdLoginOptions: { now: () => Date.now() + 120 * DAY, revokeRetry: { firstMs: 20, maxMs: 40, signOutDelayMs: 0 } } });
    const sent = (token) => app.jellyfin.requests.filter((request) => request.pathname.toLowerCase() === '/sessions/logout' && String(request.headers.authorization).includes(token)).length;
    await until(() => sent(ann.token) >= 1 && sent(alice.token) >= 1, 'the queued token and the expired session\'s token signed out at Jellyfin');
    await until(async () => (await adminCall(app, 'GET', '/v1/household-login')).json().revocations?.pending === 0, 'nothing pending');
    const summary = (await adminCall(app, 'GET', '/v1/household-login')).json();
    assert.equal(summary.tokenKeyAvailable, true);
    assert.equal(Object.keys(app.store.getHouseholdLogins().grove.sessions).length, 0, 'the expired session ended');
  });

  it('a state directory that cannot be created takes the not-saved path', async (t) => {
    const dir = await makeTempDir(t, 'jfa-round4-mkdir-');
    const file = path.join(dir, 'state', 'grants.json');
    const store = new GrantStore(file);
    await store.load();
    await store.upsertGroup({ id: 'grove', name: 'Grove', userIds: [ALICE] });
    await rm(path.join(dir, 'state'), { recursive: true, force: true });
    await writeFile(path.join(dir, 'state'), 'not a directory');
    await assert.rejects(store.setLoginKeyId('0123456789abcdef0123456789abcdef'), (error) => error instanceof StateNotSavedError);
    await assert.rejects(store.upsertGroup({ id: 'grove', name: 'Grove', userIds: [] }), (error) => error instanceof StateNotSavedError);
    await store.close().catch(() => undefined);
  });

  it('the logins a key reset could not revoke can be read again until they are dismissed', async (t) => {
    const first = await startApp(t, appWorld(), { app: false });
    await turnOn(first, 'grove');
    const device = await unlock(first);
    await signIn(first, 'Alice', 'alice-pass', { headers: { Cookie: device.cookie }, deviceId: 'living-room-browser' });
    const app = await startApp(t, appWorld(), { app: false, stateFile: JSON.parse(await readFile(first.stateFile, 'utf8')) });
    const reset = await adminCall(app, 'POST', '/v1/household-login/token-key/reset', { endAllDeviceSessions: true });
    assert.equal(reset.status, 200, reset.text);
    // The answer is lost: the list is there to read again.
    const listed = (await adminCall(app, 'GET', '/v1/household-login')).json();
    assert.deepEqual(listed.notRevoked.map(({ householdId, userId, deviceId }) => ({ householdId, userId, deviceId })), [{ householdId: 'grove', userId: ALICE, deviceId: 'living-room-browser' }]);
    assert.ok(listed.notRevoked[0].since);
    assert.equal((await adminCall(app, 'DELETE', '/v1/household-login/revocations/failed')).status, 200);
    assert.deepEqual((await adminCall(app, 'GET', '/v1/household-login')).json().notRevoked, []);
  });

  it('a switch-off household is not refused while the token key is missing', async (t) => {
    const first = await startApp(t, appWorld(), { app: false });
    await turnOn(first, 'grove');
    const device = await unlock(first);
    await signIn(first, 'Alice', 'alice-pass', { headers: { Cookie: device.cookie } });
    const app = await startApp(t, appWorld(), { app: false, stateFile: JSON.parse(await readFile(first.stateFile, 'utf8')) });
    assert.equal((await adminCall(app, 'GET', '/v1/household-login')).json().tokenKey.fault, 'missing');
    const bob = await signIn(app, 'Bob', 'bob-pass', { host: HOST_B });
    assert.equal(bob.answer.status, 200, bob.answer.text);
    assert.equal((await member(app, 'GET', '/Users/Me', { host: HOST_B, headers: tokenHeader(bob.token) })).status, 200);
    assert.ok(!app.store.getLoginRevocations().some((entry) => entry.tokenHash === tokenHash(bob.token)), 'nothing recorded or queued for it');
  });
});
