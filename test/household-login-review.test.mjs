// Household sign-in: the defects review of PR #219 found, each a test that failed before its fix (docs/household-access.md,
// "Household sign-in"). Every person, password and address here is synthetic.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';
import { HouseholdApp } from '../dist/app-api.js';
import { connect } from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import { hashPassword, loginFingerprint, tokenHash } from '../dist/household-login.js';
import { GrantStore } from '../dist/store.js';
import { ALICE, ANN, BOB, HOST_A, HOST_B, ITEMS, JELLYFIN_ADMIN, SEERR_IDS, T_MOVIE, T_TV, seerrRequest, world } from './support/household-app.mjs';
import {
  OTHER_PASSWORD, PASSWORD, PASSWORDS, SAME_ORIGIN, adminCall, appWorld, controlWrites, holdSignIns, member, mediaBrowser, openSocket,
  refused, savedPublished, setPassword, signIn, startApp, streaming, tokenHeader, turnOn, unlock, unlockDevice, until,
} from './support/household-login.mjs';
import { makeTempDir } from './support/temp-dir.mjs';

const CHEAP = { N: 1024, r: 8, p: 1, keyLength: 32 };
const APP = '/jellypass/app/v1';
const SECRET_LIKE = `jpd_${'B'.repeat(43)}`;

/** One raw HTTP request, so a header can be sent twice or a target as written: resolves with the status and body. */
function raw(app, method, target, lines = [], host = HOST_A, body = '') {
  return new Promise((resolve, reject) => {
    const socket = connect(app.port, '127.0.0.1');
    let text = '';
    socket.once('connect', () => socket.write(`${method} ${target} HTTP/1.1\r\nHost: ${host}\r\n${lines.map((line) => `${line}\r\n`).join('')}Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`));
    socket.on('data', (chunk) => { text += chunk.toString('utf8'); });
    socket.once('close', () => resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0), body: text.split('\r\n\r\n').slice(1).join('\r\n\r\n') }));
    socket.once('error', reject);
  });
}

/** A protected grove with Alice signed in on an unlocked browser. */
async function signedIn(t, { state = appWorld(), ...options } = {}) {
  const app = await startApp(t, state, { app: false, ...options });
  await turnOn(app);
  const { cookie } = await unlock(app);
  const { token } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
  assert.ok(token);
  return { app, cookie, token };
}

describe('review: a failed directory creation is a failed write (item 1)', { timeout: 60_000 }, () => {
  it('an ending whose write cannot create the directory answers not_saved and is saved by the retry, with no other request', async (t) => {
    const { app, token } = await signedIn(t);
    const writes = controlWrites(t, app.stateFile, { stage: 'mkdir' });
    writes.mode = 'fail';
    const ended = await adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices');
    assert.equal(ended.status, 503, ended.text);
    assert.equal(ended.json().code, 'not_saved');
    refused(await member(app, 'GET', '/Users/Me', { headers: tokenHeader(token) }), 'ended in memory');
    writes.mode = 'pass';
    await until(async () => Object.keys(JSON.parse(await readFile(app.stateFile, 'utf8')).householdLogins.grove.sessions).length === 0, 'the retry', 10_000);
  });

  it('an unlock whose write cannot create the directory keeps no session, even after a later write succeeds', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    const writes = controlWrites(t, app.stateFile, { stage: 'mkdir' });
    writes.mode = 'fail';
    const { answer } = await unlock(app);
    assert.equal(answer.status, 503, answer.text);
    writes.mode = 'pass';
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/mill', { name: 'Mill renamed', userIds: [BOB] })).status, 200);
    assert.deepEqual(JSON.parse(await readFile(app.stateFile, 'utf8')).householdLogins.grove.sessions, {});
  });

  it('a startup ending whose directory cannot be created keeps the household unavailable, then serves once the retry saves it', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    await unlock(app);
    await savedPublished(app);
    const saved = JSON.parse(await readFile(app.stateFile, 'utf8'));
    saved.groups.grove.userIds = [ALICE];
    const writes = controlWrites(t, /grants\.json\.[^/]+\.tmp$/, { stage: 'mkdir' });
    writes.mode = 'fail';
    const changed = await startApp(t, appWorld(), { app: false, stateFile: saved, households: [], jellyfin: app.jellyfin });
    assert.equal((await member(changed, 'GET', '/Users/Public')).status, 503);
    writes.mode = 'pass';
    await until(async () => (await member(changed, 'GET', '/Users/Public')).status === 200, 'the retry', 10_000);
  });
});

describe('review: what a grant began under (item 2)', { timeout: 60_000 }, () => {
  it('an unlock is decided against the state when its request began, not when its body arrived', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    const store = app.householdLogin.store;
    const original = store.loginGeneration.bind(store);
    let asked = 0;
    store.loginGeneration = (householdId) => { asked += 1; return original(householdId); };
    t.after(() => { store.loginGeneration = original; });
    const body = JSON.stringify({ password: OTHER_PASSWORD });
    const request = httpRequest({ port: app.port, method: 'POST', path: '/jellypass/household/v1/unlock', headers: { Host: HOST_A, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...SAME_ORIGIN } });
    const answered = new Promise((resolve, reject) => {
      request.once('response', (response) => { response.resume(); response.once('end', () => resolve(response.statusCode)); });
      request.once('error', reject);
    });
    request.flushHeaders();
    await until(() => asked > 0, 'the unlock to capture what it began under, before its body');
    // The password changes before the body arrives with the new one: checked against the password it began under.
    assert.equal((await setPassword(app, OTHER_PASSWORD)).status, 200);
    request.end(body);
    assert.equal(await answered, 401);
    assert.deepEqual((await adminCall(app, 'GET', '/v1/groups/grove/household-login')).json().devices, []);
  });

  it('an unlock with the password it began under, changed while its body arrived, commits nothing', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    const store = app.householdLogin.store;
    const original = store.loginGeneration.bind(store);
    let asked = 0;
    store.loginGeneration = (householdId) => { asked += 1; return original(householdId); };
    t.after(() => { store.loginGeneration = original; });
    const body = JSON.stringify({ password: PASSWORD });
    const request = httpRequest({ port: app.port, method: 'POST', path: '/jellypass/household/v1/unlock', headers: { Host: HOST_A, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...SAME_ORIGIN } });
    const answered = new Promise((resolve, reject) => {
      request.once('response', (response) => { response.resume(); response.once('end', () => resolve(response.statusCode)); });
      request.once('error', reject);
    });
    request.flushHeaders();
    await until(() => asked > 0, 'the unlock to begin');
    assert.equal((await setPassword(app, OTHER_PASSWORD)).status, 200);
    request.end(body);
    assert.equal(await answered, 409);
    assert.deepEqual((await adminCall(app, 'GET', '/v1/groups/grove/household-login')).json().devices, []);
  });

  it('an unlock replacing the device\'s session captures that session before its body: signed out meanwhile, it commits nothing', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    const { cookie } = await unlock(app);
    const store = app.householdLogin.store;
    const original = store.loginGeneration.bind(store);
    let asked = 0;
    store.loginGeneration = (householdId) => { asked += 1; return original(householdId); };
    t.after(() => { store.loginGeneration = original; });
    const body = JSON.stringify({ password: PASSWORD });
    const request = httpRequest({ port: app.port, method: 'POST', path: '/jellypass/household/v1/unlock', headers: { Host: HOST_A, Cookie: cookie, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...SAME_ORIGIN } });
    const answered = new Promise((resolve, reject) => {
      request.once('response', (response) => { response.resume(); response.once('end', () => resolve(response.statusCode)); });
      request.once('error', reject);
    });
    request.flushHeaders();
    await until(() => asked > 0, 'the unlock to begin');
    const [device] = (await adminCall(app, 'GET', '/v1/groups/grove/household-login')).json().devices;
    assert.equal((await adminCall(app, 'DELETE', `/v1/groups/grove/household-login/devices/${device.id}`)).status, 200);
    request.end(body);
    assert.equal(await answered, 409);
  });
});

describe('review: Kids scope at a protected sign-in\'s commit (item 2a)', { timeout: 60_000 }, () => {
  const KIDS_TV = 'kids-tv-0000-example';
  const tvHeader = (token) => mediaBrowser({ Client: 'Jellyfin Tizen', Device: 'Living room TV', DeviceId: KIDS_TV, Version: '10.11.0', ...(token ? { Token: token } : {}) });

  /** grove with Ann its kids profile, the kids TV bound and Kids mode on, household sign-in on and the TV unlocked. */
  async function kidsTv(t) {
    const state = appWorld();
    state.devices = [{ Id: KIDS_TV, Name: 'Living room TV', AppName: 'Jellyfin Tizen', AppVersion: '10.11.0', LastUserId: ALICE, LastUserName: 'Alice', DateLastActivity: '2026-12-10T19:00:00.0000000Z' }];
    const app = await startApp(t, state, { app: false, kids: true });
    const seen = await member(app, 'POST', '/Users/AuthenticateByName', { headers: { Authorization: tvHeader() }, body: { Username: 'Alice', Pw: 'alice-pass' } });
    assert.equal(seen.status, 200, seen.text);
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/kids', { profileIds: [ANN] })).status, 200);
    const tv = (await adminCall(app, 'GET', '/v1/groups/grove/kids/recent-devices')).json().devices.find((device) => device.deviceName === 'Living room TV');
    assert.equal((await adminCall(app, 'POST', '/v1/groups/grove/kids/devices', { recentDevice: tv.key, label: 'Kids TV' })).status, 200);
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/kids', { enabled: true })).status, 200);
    await turnOn(app);
    const { secret } = await unlockDevice(app);
    return { app, device: { 'X-JellyPass-Device': secret } };
  }
  const annSignIn = (app, device) => member(app, 'POST', '/Users/AuthenticateByName', { headers: { ...device, Authorization: tvHeader() }, body: { Username: 'Ann', Pw: '' } });

  it('a kids profile taken out of Kids mode while Jellyfin signs it in on the bound TV is refused, and its token signed out', async (t) => {
    const { app, device } = await kidsTv(t);
    const held = holdSignIns(app);
    const signing = annSignIn(app, device);
    await until(() => held.held > 0, 'Jellyfin to be asked');
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/kids', { profileIds: [] })).status, 200);
    held.release();
    const answer = await signing;
    assert.equal(answer.status, 401, answer.text);
    await until(() => app.jellyfin.logouts.length > 0, 'its token to be signed out');
  });

  it('one taken out while its token is being saved is refused before the token is handed out', async (t) => {
    const { app, device } = await kidsTv(t);
    const writes = controlWrites(t, app.stateFile);
    writes.mode = 'hold';
    const signing = annSignIn(app, device);
    await until(() => writes.waiting.length > 0, 'the token record to be written');
    writes.mode = 'pass';
    const changed = adminCall(app, 'PUT', '/v1/groups/grove/kids', { profileIds: [] });
    // The Kids change is saved after the token's write: it must not wait for it to be applied in memory.
    await until(() => app.store.getHouseholdKids('grove')?.profileIds.length === 0, 'the Kids change');
    writes.release();
    assert.equal((await changed).status, 200);
    const answer = await signing;
    assert.equal(answer.status, 401, answer.text);
    assert.deepEqual(Object.values(app.store.householdLogin('grove').sessions).flatMap((session) => Object.keys(session.tokens)), []);
  });
});

/** A store with grove and a protected mill, and the input of an unlock of mill's browser with `secretHash`. */
async function protectedStore(t) {
  const file = path.join(await makeTempDir(t, 'login-attempts-'), 'grants.json');
  const store = new GrantStore(file);
  await store.load();
  t.after(() => store.close());
  await store.upsertGroup({ id: 'grove', name: 'Grove', userIds: [ALICE, ANN] });
  await store.upsertGroup({ id: 'mill', name: 'Mill', userIds: [BOB] });
  await store.configureLogin({ routes: true, backend: 'http://jellyfin.example.test', onEnded: () => undefined });
  const password = await hashPassword(PASSWORD, CHEAP);
  await store.setLoginPassword('mill', password, store.loginGeneration('mill'));
  await store.setLoginRequired('mill', true);
  const session = (secretHash) => ({ householdId: 'mill', origin: 'https://jelly-mill.example.test', generation: store.loginGeneration('mill'), passwordHash: password.hash, carrier: 'cookie', label: 'Browser', secretHash });
  return { file, store, session };
}

describe('review: each pending record is its own attempt (item 3 and pending records on disk)', { timeout: 60_000 }, () => {
  it('forgetting a person in another household, which rebuilds the state, keeps a pending unlock', async (t) => {
    const { file, store, session } = await protectedStore(t);
    const writes = controlWrites(t, file);
    writes.mode = 'hold';
    const adding = store.addLoginSession(session('a'.repeat(64)));
    await until(() => writes.waiting.length > 0, 'the unlock to be written');
    const forgetting = store.forgetPerson(ALICE, { unrestricted: 'keep', withdraw: [], covered: [] });
    writes.mode = 'pass';
    writes.release();
    await forgetting;
    const added = await adding;
    assert.equal(typeof added, 'object', `the unlock was saved (${added})`);
    assert.equal(added.publish(), true);
    assert.ok(store.loginSession('mill', 'https://jelly-mill.example.test', 'a'.repeat(64)));
  });

  it('a forget-person that fails is rolled back whole: nothing ends, a pending unlock still commits', async (t) => {
    const { file, store, session } = await protectedStore(t);
    const live = await store.addLoginSession(session('c'.repeat(64)));
    assert.equal(live.publish(), true);
    const generation = store.loginGeneration('mill');
    const writes = controlWrites(t, file);
    writes.mode = 'hold';
    const adding = store.addLoginSession(session('d'.repeat(64)));
    await until(() => writes.waiting.length > 0, 'the unlock to be written');
    const failing = { unrestricted: 'keep', covered: [], get withdraw() { throw new Error('forget failed (test)'); } };
    await assert.rejects(store.forgetPerson(BOB, failing), /forget failed/);
    assert.deepEqual(store.getGroup('mill').userIds, [BOB], 'rolled back');
    assert.equal(store.loginGeneration('mill'), generation, 'nothing ended');
    writes.mode = 'pass';
    writes.release();
    assert.equal((await adding).publish(), true);
    assert.ok(store.loginSession('mill', 'https://jelly-mill.example.test', 'c'.repeat(64)), 'the live session is untouched');
  });

  it('a record whose write fails is removed: nothing is handed out, and nothing is live in memory', async (t) => {
    const { file, store, session } = await protectedStore(t);
    const writes = controlWrites(t, file);
    writes.mode = 'hold';
    const adding = store.addLoginSession(session('8'.repeat(64)));
    await until(() => writes.waiting.length > 0, 'the record to be written');
    writes.mode = 'pass';
    writes.failHeld = true;
    writes.release();
    assert.equal(await adding, 'not_saved');
    assert.equal(store.loginSession('mill', 'https://jelly-mill.example.test', '8'.repeat(64)), undefined);
    assert.deepEqual(store.householdLogin('mill').sessions, {});
    // Nothing ended, so nothing needs a retry; a later write does not keep it either.
    await store.upsertGroup({ id: 'mill', name: 'Mill renamed', userIds: [BOB] });
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).householdLogins.mill.sessions, {});
  });

  it('a token signed out and recorded again while the first record is saved: only the later attempt commits', async (t) => {
    const { file, store, session } = await protectedStore(t);
    const added = await store.addLoginSession(session('e'.repeat(64)));
    assert.equal(added.publish(), true);
    const generation = store.loginGeneration('mill');
    const token = { householdId: 'mill', generation, sessionId: added.id, hash: 'f'.repeat(64), userId: BOB, allowed: () => true };
    const writes = controlWrites(t, file);
    writes.mode = 'hold';
    const first = store.addLoginToken(token);
    await until(() => writes.waiting.length > 0, 'the first record to be written');
    const ending = store.endLoginToken('mill', token.hash);
    const second = store.addLoginToken(token);
    writes.mode = 'pass';
    writes.release();
    await ending;
    assert.equal(await first, 'changed');
    assert.equal((await second).publish(), true);
    assert.ok(store.loginToken('mill', 'https://jelly-mill.example.test', token.hash), 'the later record is live');
  });

  it('a record is marked pending on disk until it is published, and a restart never loads it as live', async (t) => {
    const { file, store, session } = await protectedStore(t);
    const writes = controlWrites(t, file);
    writes.mode = 'hold';
    const adding = store.addLoginSession(session('9'.repeat(64)));
    await until(() => writes.waiting.length > 0, 'the unlock to be written');
    writes.mode = 'pass';
    writes.release();
    const added = await adding;
    assert.equal(writes.contents.length, 1, 'one write before it can be handed out');
    assert.equal(store.loginSession('mill', 'https://jelly-mill.example.test', '9'.repeat(64)), undefined, 'unusable until published');
    assert.equal(added.publish(), true);
    await until(() => writes.contents.length === 2, 'the published record to be saved');
    // What the first write held, as a restart before it was published (or before its save) would find it.
    const written = JSON.parse(writes.contents[0]);
    const [record] = Object.values(written.householdLogins.mill.sessions);
    assert.equal(typeof record.pending, 'string', 'marked pending on disk');
    const restarted = path.join(path.dirname(file), 'restarted.json');
    await writeFile(restarted, writes.contents[0]);
    const reloaded = new GrantStore(restarted);
    await reloaded.load();
    t.after(() => reloaded.close());
    assert.deepEqual(reloaded.householdLogin('mill').sessions, {}, 'dropped at load');
    assert.deepEqual(Object.values(JSON.parse(await readFile(file, 'utf8')).householdLogins.mill.sessions).map((entry) => entry.pending), [undefined]);
  });
});

describe('review: a protected app request whose device was signed out while it waited (item 4)', { timeout: 60_000 }, () => {
  async function waitingAppCall(t, method, pathname, body) {
    const { app, token } = await signedIn(t, { app: true });
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    let holding = 0;
    app.jellyfin.state.holdOwn = (request) => (request.url.startsWith('/Users/Me') ? (holding += 1, held) : undefined);
    const call = member(app, method, pathname, { headers: tokenHeader(token), body }).catch((error) => error);
    await until(() => holding > 0, 'the app to ask Jellyfin who it is');
    assert.equal((await adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices')).status, 200);
    const before = app.jellyfin.requests.length;
    release();
    const result = await call;
    await new Promise((resolve) => setTimeout(resolve, 200));
    return { app, result, after: app.jellyfin.requests.slice(before) };
  }

  it('hides nothing', async (t) => {
    const { app } = await waitingAppCall(t, 'POST', `${APP}/hidden/movie/${T_MOVIE}`, {});
    assert.deepEqual(app.store.listHiddenTitles('grove', ALICE), []);
  });

  it('asks for nothing', async (t) => {
    const { app } = await waitingAppCall(t, 'POST', `${APP}/movie/${T_MOVIE}/get`, {});
    assert.deepEqual(app.store.listAppRequests(), []);
    assert.deepEqual(app.seerr.calls.filter((call) => call.method === 'POST').map((call) => call.path), []);
  });

  it('the app accepts no change once the request\'s admission ended, checked as it accepts (hide, unhide, Get this, cancel)', async () => {
    const changes = [];
    const app = new HouseholdApp({
      enabled: () => true, catalogue: {}, blocklist: {}, members: { member: () => undefined }, householdName: () => 'Grove', householdTotal: () => 1,
      hidden: { hide: async (input) => { changes.push(['hide', input.tmdbId]); return 'ok'; }, unhide: async (input) => { changes.push(['unhide', input.tmdbId]); return 'ok'; } },
      requests: { submit: async (input) => { changes.push(['get', input.tmdbId]); }, cancel: async (input) => { changes.push(['cancel', input.id]); } },
    });
    for (const [method, pathname] of [['POST', `${APP}/hidden/movie/${T_MOVIE}`], ['DELETE', `${APP}/hidden/movie/${T_MOVIE}`], ['POST', `${APP}/movie/${T_MOVIE}/get`], ['POST', `${APP}/requests/${'a'.repeat(22)}/cancel`]]) {
      let ended = false;
      // The body arrives, then the admission ends before the change is accepted.
      const request = Object.assign(Readable.from([Buffer.from('{}')]), { method, url: pathname, headers: { 'content-type': 'application/json' } });
      request.once('end', () => { ended = true; });
      let status;
      const response = { writeHead(code) { status = code; }, end() {}, setHeader() {} };
      await app.handle(request, response, {
        householdId: 'grove', memberIds: [ALICE], origin: 'https://grove.example.test', clientId: `client-${method}-${pathname}`, credentialKey: 'key', tokenKeys: ['key'],
        async currentUser() { return { id: ALICE, name: 'Alice', disabled: false }; },
        async getAsCaller() { throw new Error('no Jellyfin call expected'); },
        alive: () => !ended,
      });
      assert.equal(status, 401, `${method} ${pathname}`);
    }
    assert.deepEqual(changes, []);
  });

  it('a read under way may finish upstream, but its answer never reaches the signed-out device', async (t) => {
    const { result } = await waitingAppCall(t, 'GET', `${APP}/movie/${T_MOVIE}`);
    // The ending closed its connection: no answer at all.
    assert.ok(result instanceof Error, `no answer, not ${result?.status} ${result?.text}`);
  });
});

describe('review: one strict reading of credentials with the switch on (item 5)', { timeout: 60_000 }, () => {
  it('refuses malformed and oddly encoded token carriers, and takes each carrier Jellyfin reads, media URLs included (identical copies: see round 2)', async (t) => {
    const { app, token } = await signedIn(t);
    const web = (extra = '') => `Authorization: ${mediaBrowser({ Client: 'Jellyfin Web', Device: 'Firefox', DeviceId: 'browser-device-1', Version: '10.11.0', Token: token })}${extra}`;
    const cases = {
      'an unbalanced quote': ['GET', '/Users/Me', [`Authorization: MediaBrowser Client="Jellyfin Web, DeviceId="d", Token="${token}"`]],
      'Token and token': ['GET', '/Users/Me', [`Authorization: MediaBrowser Client="c", DeviceId="d", Token="${token}", token="${token}"`]],
      'only a lower-case token': ['GET', '/Users/Me', [`Authorization: MediaBrowser Client="c", DeviceId="d", token="${token}"`]],
      'another scheme': ['GET', '/Users/Me', [`Authorization: Basic ${Buffer.from(`x:${token}`).toString('base64')}`]],
      'a Bearer with more after it': ['GET', '/Users/Me', [`Authorization: Bearer ${token} extra`]],
    };
    for (const [what, [method, target, lines]] of Object.entries(cases)) {
      const answer = await raw(app, method, target, lines);
      assert.deepEqual([answer.status, answer.body], [401, '{"error":"household_sign_in_required"}'], what);
    }
    for (const [what, target, lines] of [
      ['Authorization', '/Users/Me', [web()]],
      ['X-Emby-Token', '/Users/Me', [`X-Emby-Token: ${token}`]],
      ['an encoded key alone', `/Users/Me?api%5Fkey=${token}`, []],
      ['ApiKey in a media URL', `/Items/${T_MOVIE}/Images/Primary?ApiKey=${token}`, []],
      ['the same token in a header and the query', `/Users/Me?api_key=${token}`, [web()]],
    ]) {
      const answer = await raw(app, 'GET', target, lines);
      assert.notEqual(answer.body, '{"error":"household_sign_in_required"}', what);
    }
  });

  it('a switch-off household reads credentials as main does: a repeated line is Jellyfin\'s to judge', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    const { token } = await signIn(app, 'Alice', 'alice-pass');
    const line = `Authorization: ${tokenHeader(token).Authorization}`;
    assert.notEqual((await raw(app, 'GET', '/Users/Me', [line, line])).body, '{"error":"household_sign_in_required"}');
  });
});

describe('review: saving and proof (item 6, same-origin, bearer clean-up)', { timeout: 60_000 }, () => {
  it('a profile sign-out whose save fails is refused here, signed out at Jellyfin, and answers not_saved', async (t) => {
    const { app, token } = await signedIn(t);
    const writes = controlWrites(t, app.stateFile);
    writes.mode = 'fail';
    const answer = await member(app, 'POST', '/Sessions/Logout', { headers: tokenHeader(token) });
    assert.equal(answer.status, 503, answer.text);
    assert.equal(answer.json().code, 'not_saved');
    refused(await member(app, 'GET', '/Users/Me', { headers: tokenHeader(token) }), 'refused here');
    assert.ok(app.jellyfin.logouts.includes(token), 'signed out at Jellyfin');
  });

  it('a sign-in whose authority is the cookie comes from the address\'s own pages, whatever else it carries', async (t) => {
    const { app, cookie, token } = await signedIn(t);
    const secret = cookie.split('=')[1];
    const crossSite = { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' };
    assert.equal((await signIn(app, 'Ann', '', { headers: { ...crossSite, 'X-JellyPass-Device': secret } })).answer.status, 403, 'with the same secret in the header');
    assert.equal((await signIn(app, 'Ann', '', { headers: { ...crossSite, Authorization: tokenHeader(token).Authorization } })).answer.status, 403, 'with a bearer');
    const out = await member(app, 'POST', '/jellypass/household/v1/sign-out', { headers: { ...crossSite, 'X-JellyPass-Device': secret }, body: {} });
    assert.equal(out.status, 403, out.text);
  });

  it('never signs out at Jellyfin a token another household\'s live record holds', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    app.jellyfin.state.sameToken = 'shared-token-0001';
    await turnOn(app, 'mill');
    const { cookie } = await unlock(app, { host: HOST_B });
    assert.equal((await signIn(app, 'Bob', 'bob-pass', { host: HOST_B, headers: { Cookie: cookie } })).token, 'shared-token-0001');
    // A switch-off grove sign-in that Jellyfin answers with that token after grove's switch was turned on.
    const held = holdSignIns(app);
    const signing = signIn(app, 'Alice', 'alice-pass').catch((error) => error);
    await until(() => held.held > 0, 'Jellyfin to be asked');
    await turnOn(app);
    held.release();
    // Turning the switch on closed the sign-in's connection; its token is still cleaned up behind it.
    const signed = await signing;
    assert.ok(signed instanceof Error || signed.answer.status === 401, 'refused');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(app.jellyfin.logouts, [], 'mill\'s token is left alone');
    assert.equal((await member(app, 'GET', '/Users/Me', { host: HOST_B, headers: tokenHeader('shared-token-0001') })).status, 200);
  });
});

describe('review: expiry (S9)', { timeout: 60_000 }, () => {
  it('the sweep closes an idle connection of an expired session, with no request', async (t) => {
    const state = appWorld();
    state.acceptWebSockets = true;
    const app = await startApp(t, state, { app: false, householdLogin: { expirySweepMs: 50 } });
    await turnOn(app);
    const { cookie } = await unlock(app);
    const { token } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    const socket = await openSocket(app, '/socket', tokenHeader(token));
    assert.match(socket.answer, /^HTTP\/1\.1 101/);
    const stream = await streaming(app, tokenHeader(token));
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(socket.isClosed, false, 'not expired yet');
    t.mock.timers.tick(91 * 24 * 60 * 60 * 1000);
    await until(() => socket.isClosed && stream.isClosed, 'the sweep to close them');
    t.mock.timers.reset();
  });

  it('a session that expired while stopped ends at startup without the household listener, apart from any mismatch', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    await turnOn(app, 'mill');
    await unlock(app);
    await unlock(app, { host: HOST_B });
    await savedPublished(app);
    await savedPublished(app, 'mill');
    const saved = JSON.parse(await readFile(app.stateFile, 'utf8'));
    // Both fingerprints as they read with no household listener, so only expiry can end anything; grove's session is old.
    for (const householdId of ['grove', 'mill']) {
      saved.householdLogins[householdId].fingerprint = loginFingerprint({ householdId, members: saved.groups[householdId].userIds, entry: saved.householdAddresses?.[householdId], routes: false, backend: '' });
    }
    const [grove] = Object.values(saved.householdLogins.grove.sessions);
    grove.createdAt = grove.lastSeenAt = '2020-01-01T00:00:00.000Z';
    const off = await startApp(t, appWorld(), { app: false, stateFile: saved, households: [], householdGateway: false, jellyfin: app.jellyfin });
    const reread = JSON.parse(await readFile(off.stateFile, 'utf8'));
    assert.deepEqual(reread.householdLogins.grove.sessions, {}, 'the expired session ended');
    assert.equal(Object.keys(reread.householdLogins.mill.sessions).length, 1, 'the other, unexpired and unchanged, stays');
  });
});

describe('review: the listener\'s waits, and device secrets in URLs', { timeout: 60_000 }, () => {
  /** A version check held until release(), as one still under way when a request arrives. */
  function heldVersion() {
    let release;
    const gate = { waiting: 0, release: () => release() };
    const ready = new Promise((resolve) => { release = () => resolve('serve'); });
    gate.version = {
      decision: () => 'waiting',
      householdDecision: () => { gate.waiting += 1; return ready; },
      status: () => ({}), confirm: async () => undefined, clearConfirmation: async () => undefined, renderMetrics: () => '',
    };
    return gate;
  }

  it('a request and a WebSocket waiting on the version check when the switch turns on are judged with it on', async (t) => {
    const version = heldVersion();
    const state = appWorld();
    state.acceptWebSockets = true;
    const app = await startApp(t, state, { app: false, jellyfinVersion: version.version });
    version.release();
    const { token } = await signIn(app, 'Alice', 'alice-pass');
    const later = heldVersion();
    const held = await startApp(t, state, { app: false, jellyfinVersion: later.version, stateFile: JSON.parse(await readFile(app.stateFile, 'utf8')), households: [], jellyfin: app.jellyfin });
    const http = member(held, 'GET', '/Users/Me', { headers: tokenHeader(token) });
    const socket = openSocket(held, '/socket', tokenHeader(token));
    await until(() => later.waiting >= 2, 'both to wait');
    await turnOn(held);
    later.release();
    refused(await http, 'the request');
    assert.match((await socket).answer, /^HTTP\/1\.1 401 /);
  });

  it('a request and a WebSocket whose address moved to another household while they waited get 421 and nothing', async (t) => {
    const version = heldVersion();
    const app = await startApp(t, appWorld(), { app: false, jellyfinVersion: version.version, addresses: { grove: { origin: 'https://grove.example.net', aliases: [] } } });
    const http = member(app, 'GET', '/System/Info/Public', { host: 'grove.example.net' });
    const socket = openSocket(app, '/socket', {}, 'grove.example.net');
    await until(() => version.waiting >= 2, 'both to wait');
    assert.equal((await adminCall(app, 'DELETE', '/v1/groups/grove/addresses')).status, 200);
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/mill/addresses', { origin: 'https://grove.example.net', aliases: [] })).status, 200);
    version.release();
    assert.equal((await http).status, 421);
    const upgraded = await socket;
    assert.doesNotMatch(upgraded.answer, /^HTTP\/1\.1 101/);
  });

  it('refuses a device secret in a URL next to a malformed escape, and in any upgrade\'s target', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    for (const target of [`/web/?q=%zz&s=${SECRET_LIKE}`, `/Users/Public?q=%E0%A4%A&k=${encodeURIComponent(SECRET_LIKE)}`, `/%zz/${SECRET_LIKE}`]) {
      const answer = await raw(app, 'GET', target);
      assert.deepEqual([answer.status, answer.body], [400, '{"error":"device_secret_in_url"}'], target);
    }
    for (const target of [`/socket?x=${SECRET_LIKE}`, `/elsewhere?x=${SECRET_LIKE}`]) {
      const socket = await openSocket(app, target);
      assert.match(socket.answer, /^HTTP\/1\.1 400 /, target);
    }
  });
});

// Review round 2 (of bbf8915): each test failed before its fix.

/** Every record (pending or not) of `hash` in the household's sessions, as the store holds them in memory. */
function tokenRecords(store, hash, householdId = 'grove') {
  return Object.values(store.householdLogin(householdId)?.sessions ?? {}).map((session) => session.tokens[hash]).filter(Boolean);
}

/**
 * Waits until the call answered or the write `writes.holdIf` picks is held, whichever comes first: 'answered' or 'held'.
 * Never rejects for the one that did not come.
 */
/** A store loaded from a copy of `file` as it is now: what a restart would find. */
async function reloadedFrom(t, file) {
  const copy = `${file}.restart-${process.hrtime.bigint()}.json`;
  await writeFile(copy, await readFile(file, 'utf8'));
  const store = new GrantStore(copy);
  await store.load();
  t.after(() => store.close());
  return store;
}

/** The household sign-in records `file` holds now, pending ones included, read as a store's householdLogin answers them. */
async function onDisk(file) {
  const logins = JSON.parse(await readFile(file, 'utf8')).householdLogins ?? {};
  return { householdLogin: (householdId) => logins[householdId] };
}

const within = (promise, ms) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve('timed out'), ms))]);

async function answeredOrHeld(call, writes, what) {
  let answered = false;
  void call.then(() => { answered = true; }, () => { answered = true; });
  const started = Date.now();
  for (;;) {
    if (writes.waiting.length > 0) return 'held';
    if (answered) return 'answered';
    if (Date.now() - started > 15_000) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('review 2: a sign-in record is unusable until saved, and rechecked as it is handed out (finding 1)', { timeout: 120_000 }, () => {
  const NEW = 'fixed-token-review-two';
  const newHash = tokenHash(NEW);

  for (const index of [1, 2]) {
    for (const ending of ['device', 'parent bearer', 'write failure']) {
      it(`a profile sign-in whose write ${index} is held, then ${ending}: refused while held, and nothing kept`, async (t) => {
        const { app, cookie, token } = await signedIn(t);
        // Alice's own record saved, so no write is in flight that Ann's record could join without that sign-in awaiting it.
        await savedPublished(app);
        const store = app.householdLogin.store;
        app.jellyfin.state.sameToken = NEW;
        const writes = controlWrites(t, app.stateFile);
        let seen = 0;
        writes.holdIf = (contents) => contents.includes(newHash) && (seen += 1) === index;
        // Ann signs in on the unlocked browser, by its cookie, or by Alice's token (switching profile) when that is what ends.
        const proof = ending === 'parent bearer' ? tokenHeader(token) : { Cookie: cookie };
        const signing = signIn(app, 'Ann', '', { headers: proof }).then(({ answer }) => ({ answer }), (error) => ({ error }));
        const first = await answeredOrHeld(signing, writes, `write ${index} of the sign-in's record`);
        if (first === 'answered' || tokenRecords(store, newHash)[0]?.pending === undefined) {
          // A write of a published record: it was published as it was handed out, so the answer comes while the write is
          // held (only the record's save after the answer is a second write).
          assert.equal(index, 2);
          const result = await within(signing, 10_000);
          assert.equal(result.answer?.status, 200, `answered while the write is held: ${result.answer?.text ?? result}`);
          // Write 2 is the published record's own save, still held: the ending, or the failure, comes now, behind it.
          if (ending === 'device') {
            const ended = adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices');
            await until(() => Object.keys(store.householdLogin('grove').sessions).length === 0, 'the devices to end in memory');
            writes.holdIf = undefined;
            writes.release();
            assert.equal((await ended).status, 200);
            assert.deepEqual((await reloadedFrom(t, app.stateFile)).householdLogin('grove').sessions, {}, 'no device after a restart');
          } else if (ending === 'parent bearer') {
            const out = member(app, 'POST', '/Sessions/Logout', { headers: tokenHeader(token) });
            await until(() => tokenRecords(store, tokenHash(token)).length === 0, 'Alice\'s token to end in memory');
            writes.holdIf = undefined;
            writes.release();
            await out;
            await until(async () => !(await readFile(app.stateFile, 'utf8')).includes(tokenHash(token)), 'Alice\'s token to leave the state file', 10_000);
            // Ann's token was handed out on its proof before Alice signed out, so it stays; Alice's does not.
            const reloaded = await reloadedFrom(t, app.stateFile);
            assert.deepEqual(tokenRecords(reloaded, newHash).map((record) => record.pending), [undefined], 'Ann\'s token after a restart');
            assert.deepEqual(tokenRecords(reloaded, tokenHash(token)), [], 'Alice\'s token after a restart');
          } else {
            // Its only save fails, and nothing else is asked of the server: the retry saves it, so a restart keeps it.
            writes.failHeld = true;
            writes.holdIf = undefined;
            writes.release();
            await until(async () => tokenRecords(await onDisk(app.stateFile), newHash).some((record) => record.pending === undefined), 'the retry to save the published token', 10_000);
            assert.deepEqual(tokenRecords(await reloadedFrom(t, app.stateFile), newHash).map((record) => record.pending), [undefined], 'Ann\'s token after a restart');
          }
          return;
        }
        // Held: the token Jellyfin issued is not let in, by any carrier.
        refused(await member(app, 'GET', '/Users/Me', { headers: tokenHeader(NEW) }), `while write ${index} is held`);
        let after;
        if (ending === 'device') {
          after = adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices');
          await until(() => Object.keys(store.householdLogin('grove').sessions).length === 0, 'the devices to end in memory');
        } else if (ending === 'parent bearer') {
          after = member(app, 'POST', '/Sessions/Logout', { headers: tokenHeader(token) }).catch(() => undefined);
          await until(() => tokenRecords(store, tokenHash(token)).length === 0, 'Alice\'s token to end in memory');
        } else {
          writes.failHeld = true;
        }
        writes.holdIf = undefined;
        writes.release();
        const result = await signing;
        if (ending === 'write failure') {
          assert.deepEqual([result.answer?.status, result.answer?.json()], [503, { error: 'not_saved' }]);
        } else {
          // The ending covers the sign-in's own connection: it is closed, with no answer.
          assert.ok(result.error, `closed with no answer, not ${result.answer?.status} ${result.answer?.text}`);
        }
        await after;
        assert.deepEqual(tokenRecords(store, newHash), [], 'nothing in memory');
        refused(await member(app, 'GET', '/Users/Me', { headers: tokenHeader(NEW) }), 'after');
        await until(async () => !(await readFile(app.stateFile, 'utf8')).includes(newHash), 'the final state file to hold no record', 10_000);
      });
    }
  }

  for (const index of [1, 2]) {
    for (const ending of ['device', 'write failure']) {
      it(`an unlock whose write ${index} is held, then ${ending}: its session is let in nowhere, and nothing kept`, async (t) => {
        const app = await startApp(t, appWorld(), { app: false });
        await turnOn(app);
        const store = app.householdLogin.store;
        const writes = controlWrites(t, app.stateFile);
        let seen = 0;
        writes.holdIf = (contents) => Object.keys(JSON.parse(contents).householdLogins?.grove?.sessions ?? {}).length > 0 && (seen += 1) === index;
        const unlocking = unlockDevice(app).then(({ answer }) => ({ answer }), (error) => ({ error }));
        const first = await answeredOrHeld(unlocking, writes, `write ${index} of the unlock's session`);
        const [record] = Object.values(store.householdLogin('grove').sessions);
        if (first === 'answered' || (record && record.pending === undefined)) {
          assert.equal(index, 2);
          const result = await within(unlocking, 10_000);
          assert.equal(result.answer?.status, 201, `answered while the write is held: ${result.answer?.text ?? result}`);
          if (ending === 'device') {
            const ended = adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices');
            await until(() => Object.keys(store.householdLogin('grove').sessions).length === 0, 'the devices to end in memory');
            writes.holdIf = undefined;
            writes.release();
            assert.equal((await ended).status, 200);
            assert.deepEqual((await reloadedFrom(t, app.stateFile)).householdLogin('grove').sessions, {}, 'no device after a restart');
          } else {
            writes.failHeld = true;
            writes.holdIf = undefined;
            writes.release();
            const published = async () => Object.values((await onDisk(app.stateFile)).householdLogin('grove').sessions);
            await until(async () => (await published()).some((session) => session.pending === undefined), 'the retry to save the published session', 10_000);
            assert.deepEqual(Object.values((await reloadedFrom(t, app.stateFile)).householdLogin('grove').sessions).map((session) => session.secretHash), [record.secretHash], 'the device after a restart');
          }
          return;
        }
        assert.ok(record, 'the session is recorded');
        assert.equal(store.loginSession('grove', record.origin, record.secretHash), undefined, `not let in while write ${index} is held`);
        let after;
        if (ending === 'device') {
          after = adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices');
          await until(() => Object.keys(store.householdLogin('grove').sessions).length === 0, 'the devices to end in memory');
        } else {
          writes.failHeld = true;
        }
        writes.holdIf = undefined;
        writes.release();
        const result = await unlocking;
        if (ending === 'write failure') assert.deepEqual([result.answer?.status, result.answer?.json()], [503, { error: 'not_saved', code: 'not_saved' }]);
        else assert.ok(result.error || result.answer?.status === 409, `closed or changed, not ${result.answer?.status} ${result.answer?.text}`);
        await after;
        assert.deepEqual(store.householdLogin('grove').sessions, {}, 'nothing in memory');
        await until(async () => Object.keys(JSON.parse(await readFile(app.stateFile, 'utf8')).householdLogins.grove.sessions).length === 0, 'the final state file to hold no session', 10_000);
      });
    }
  }

  it('an older attempt\'s failed write never removes a newer attempt for the same token', async (t) => {
    const file = path.join(await makeTempDir(t, 'login-same-hash-'), 'grants.json');
    const store = new GrantStore(file);
    await store.load();
    t.after(() => store.close());
    await store.upsertGroup({ id: 'mill', name: 'Mill', userIds: [BOB] });
    await store.configureLogin({ routes: true, backend: 'http://jellyfin.example.test', onEnded: () => undefined });
    const password = await hashPassword(PASSWORD, CHEAP);
    await store.setLoginPassword('mill', password, store.loginGeneration('mill'));
    await store.setLoginRequired('mill', true);
    const session = await store.addLoginSession({ householdId: 'mill', origin: 'https://jelly-mill.example.test', generation: store.loginGeneration('mill'), passwordHash: password.hash, carrier: 'cookie', label: 'Browser', secretHash: 'a'.repeat(64) });
    if (typeof session.publish === 'function') assert.equal(session.publish(), true);
    const hash = 'b'.repeat(64);
    const candidate = { householdId: 'mill', generation: store.loginGeneration('mill'), sessionId: session.id, hash, userId: BOB, allowed: () => true };
    const writes = controlWrites(t, file);
    let seen = 0;
    writes.holdIf = (contents) => contents.includes(hash) && (seen += 1) === 2;
    const first = store.addLoginToken(candidate);
    const firstOutcome = await answeredOrHeld(first, writes, 'the first attempt to be saved');
    if (firstOutcome === 'answered') {
      const outcome = await first;
      assert.equal(outcome.publish(), true);
      await until(() => writes.waiting.length > 0, 'the published record to be written again');
    }
    // The token is signed out and recorded again by a newer attempt while that write is held, and the write fails.
    const ending = store.endLoginToken('mill', hash).catch(() => undefined);
    const second = store.addLoginToken(candidate);
    writes.holdIf = undefined;
    writes.failHeld = true;
    writes.release();
    await ending;
    const outcome = await second;
    const status = typeof outcome === 'object' ? (outcome.publish() ? 'recorded' : 'changed') : outcome;
    assert.equal(status, 'recorded');
    assert.ok(store.loginToken('mill', 'https://jelly-mill.example.test', hash), 'the newer record is live');
    await first.catch(() => undefined);
  });
});

describe('review 2: Kids scope at commit fails closed without Jellyfin\'s administrators (finding 2)', { timeout: 60_000 }, () => {
  const KIDS_TV = 'kids-tv-1111-example';
  const tvHeader = () => mediaBrowser({ Client: 'Jellyfin Tizen', Device: 'Living room TV', DeviceId: KIDS_TV, Version: '10.11.0' });
  const USERS = [
    { Id: ALICE, Name: 'Alice', Policy: {} },
    { Id: ANN, Name: 'Ann', Policy: {} },
    { Id: JELLYFIN_ADMIN, Name: 'Administrator', Policy: { IsAdministrator: true } },
  ];
  const binding = () => ({
    id: 'c'.repeat(32), deviceId: KIDS_TV, scope: 'kids', label: 'Kids TV', client: 'Jellyfin Tizen', deviceName: 'Living room TV', appVersion: '10.11.0',
    method: 'recent_device', boundAt: new Date().toISOString(), boundBy: { kind: 'root' },
  });

  /** grove with Ann its kids profile and Kids mode on (the TV bound unless `bound` is false), set in the store, unlocked. */
  async function kidsApp(t, kidsJellyfin, { bound = true, now } = {}) {
    const app = await startApp(t, appWorld(), { app: false, kids: { jellyfin: kidsJellyfin, ...(now ? { now } : {}) } });
    await app.store.setHouseholdKids('grove', { profileIds: [ANN] }, { kind: 'root' });
    if (bound) await app.store.addKidsDevice('grove', binding());
    await app.store.setHouseholdKids('grove', { enabled: true }, { kind: 'root' });
    await turnOn(app);
    const { secret } = await unlockDevice(app);
    return { app, device: { 'X-JellyPass-Device': secret } };
  }
  const annSignIn = (app, device) => member(app, 'POST', '/Users/AuthenticateByName', { headers: { ...device, Authorization: tvHeader() }, body: { Username: 'Ann', Pw: '' } });

  it('the administrators\' lookup fails between the sign-in\'s start and its commit: refused, and its token signed out', async (t) => {
    let clock = Date.now();
    let failing = false;
    const kidsJellyfin = { getUsers: async () => { if (failing) throw new Error('Jellyfin down (test)'); return USERS; } };
    const { app, device } = await kidsApp(t, kidsJellyfin, { now: () => new Date(clock) });
    const held = holdSignIns(app);
    const signing = annSignIn(app, device);
    await until(() => held.held > 0, 'Jellyfin to be asked, the administrators known');
    // The administrators' result goes stale, and the next lookup (another request from the TV) fails.
    failing = true;
    clock += 24 * 60 * 60 * 1000;
    await member(app, 'GET', '/Users/Public', { headers: { ...device, Authorization: tvHeader() } });
    held.release();
    const answer = await signing;
    assert.equal(answer.status, 401, answer.text);
    await until(() => app.jellyfin.logouts.length > 0, 'its token to be signed out');
    assert.deepEqual(Object.values(app.householdLogin.store.householdLogin('grove').sessions).flatMap((session) => Object.keys(session.tokens)), []);
  });

  it('a device bound while its sign-in waits, the administrators never looked up successfully: refused', async (t) => {
    const kidsJellyfin = { getUsers: async () => { throw new Error('Jellyfin down (test)'); } };
    const { app, device } = await kidsApp(t, kidsJellyfin, { bound: false });
    const held = holdSignIns(app);
    const signing = annSignIn(app, device);
    await until(() => held.held > 0, 'Jellyfin to be asked');
    await app.store.addKidsDevice('grove', binding());
    held.release();
    const answer = await signing;
    assert.equal(answer.status, 401, answer.text);
    assert.deepEqual(Object.values(app.householdLogin.store.householdLogin('grove').sessions).flatMap((session) => Object.keys(session.tokens)), []);
  });
});

describe('review 2, as amended by v3: app work accepted before an ending runs to completion', { timeout: 60_000 }, () => {
  const GET = `${APP}/movie/${T_MOVIE}/get`;
  const quotaRead = (app) => app.seerr.calls.some((call) => /\/quota$/.test(call.pathname));

  it('a Get this accepted with the switch off, the switch turned on while Seerr reads its eligibility: it completes as on main', async (t) => {
    const app = await startApp(t, appWorld(), { app: true });
    const { token } = await signIn(app, 'Alice', 'alice-pass');
    let release;
    app.seerr.state.holdQuota = new Promise((resolve) => { release = resolve; });
    const accepted = await member(app, 'POST', GET, { headers: tokenHeader(token), body: {} });
    assert.equal(accepted.status, 202, accepted.text);
    await until(() => quotaRead(app), 'the eligibility read');
    await turnOn(app);
    app.seerr.state.holdQuota = undefined;
    release();
    await app.background.settled();
    assert.equal(app.seerr.posts.length, 1, 'its Seerr request is made');
    assert.deepEqual(app.store.listAppRequests().map(([, record]) => [record.branch, record.status]), [['request', 'pending']]);
    assert.deepEqual(app.store.listAppRequestIntents(), []);
  });

  it('a Get this accepted with the switch off and left off goes on as on main', async (t) => {
    const app = await startApp(t, appWorld(), { app: true });
    const { token } = await signIn(app, 'Alice', 'alice-pass');
    assert.equal((await member(app, 'POST', GET, { headers: tokenHeader(token), body: {} })).status, 202);
    await app.background.settled();
    assert.deepEqual(app.store.listAppRequests().map(([, record]) => record.branch), ['request']);
  });

  it('a protected Get this whose device ends while Seerr reads its eligibility completes as on main', async (t) => {
    const { app, token } = await signedIn(t, { app: true });
    let release;
    app.seerr.state.holdQuota = new Promise((resolve) => { release = resolve; });
    const accepted = await member(app, 'POST', GET, { headers: tokenHeader(token), body: {} });
    assert.equal(accepted.status, 202, accepted.text);
    await until(() => quotaRead(app), 'the eligibility read');
    assert.equal((await adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices')).status, 200);
    app.seerr.state.holdQuota = undefined;
    release();
    await app.background.settled();
    assert.equal(app.seerr.posts.length, 1, 'its Seerr request is made');
    assert.deepEqual(app.store.listAppRequests().map(([, record]) => [record.branch, record.status]), [['request', 'pending']]);
    assert.deepEqual(app.store.listAppRequestIntents(), []);
  });

  it('a Seerr request already sent when the device ends still settles: its record is written and its intent resolved', async (t) => {
    const { app, token } = await signedIn(t, { app: true });
    let release;
    app.seerr.state.holdCreated = new Promise((resolve) => { release = resolve; });
    assert.equal((await member(app, 'POST', GET, { headers: tokenHeader(token), body: {} })).status, 202);
    await until(() => Object.values(app.seerr.state.requests).flat().length === 1, 'Seerr to make the request');
    assert.equal((await adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices')).status, 200);
    app.seerr.state.holdCreated = undefined;
    release();
    await app.background.settled();
    const records = app.store.listAppRequests().map(([, record]) => record);
    assert.deepEqual(records.map((record) => [record.branch, record.status]), [['request', 'pending']]);
    assert.ok(records[0].seerrRequestId);
    assert.deepEqual(app.store.listAppRequestIntents(), []);
  });
});

describe('review 2: credentials, identical copies and unrelated parameters (finding 4)', { timeout: 60_000 }, () => {
  it('identical copies pass and Jellyfin is sent one; differing copies are refused; unrelated parameters are ignored', async (t) => {
    const state = appWorld();
    state.acceptWebSockets = true;
    const { app, token } = await signedIn(t, { state });
    const web = `Authorization: ${mediaBrowser({ Client: 'Jellyfin Web', Device: 'Firefox', DeviceId: 'browser-device-1', Version: '10.11.0', Token: token })}`;
    const relayed = async (what, target, lines) => {
      const before = app.jellyfin.requests.length;
      const answer = await raw(app, 'GET', target, lines);
      assert.equal(answer.status, 200, `${what}: ${answer.status} ${answer.body}`);
      return app.jellyfin.requests.slice(before).find((request) => request.pathname === '/Users/Me');
    };
    const sent = await relayed('X-Emby-Token twice', '/Users/Me', [`X-Emby-Token: ${token}`, `X-Emby-Token: ${token}`]);
    assert.equal(sent.headers['x-emby-token'], token);
    assert.ok(await relayed('the same Authorization line twice', '/Users/Me', [web, web]));
    const query = await relayed('api_key twice', `/Users/Me?api_key=${token}&api_key=${token}`, []);
    assert.equal(new URL(query.path, 'http://x').searchParams.getAll('api_key').length, 1);
    await relayed('api_key and API_KEY', `/Users/Me?api_key=${token}&API_KEY=${token}`, []);
    await relayed('an encoded key and its plain twin', `/Users/Me?api%5Fkey=${token}&api_key=${token}`, []);
    await relayed('a malformed escape in an unrelated parameter', `/Users/Me?api_key=${token}&q=%zz`, []);
    assert.notEqual((await raw(app, 'GET', '/System/Info/Public?q=%zz')).body, '{"error":"household_sign_in_required"}', 'a malformed escape with no token at all');
    for (const [what, target, lines] of [
      ['two X-Emby-Token values', '/Users/Me', [`X-Emby-Token: ${token}`, 'X-Emby-Token: token-bob']],
      ['two Authorization lines that differ', '/Users/Me', [web, `${web.replace('Firefox', 'Chrome')}`]],
      ['two api_key values', `/Users/Me?api_key=${token}&api_key=token-bob`, []],
      ['an empty api_key next to the token', `/Users/Me?api_key=&api_key=${token}`, []],
      ['a malformed escape in the token\'s own parameter', `/Users/Me?api_key=${token}%zz`, []],
    ]) {
      const answer = await raw(app, 'GET', target, lines);
      // Distinct token values in the query were already refused before any credential is read (as on main).
      const expected = what === 'two api_key values' || what === 'an empty api_key next to the token' ? [400, '{"error":"invalid_request"}'] : [401, '{"error":"household_sign_in_required"}'];
      assert.deepEqual([answer.status, answer.body], expected, what);
    }
    const twice = await openSocket(app, '/socket', { Authorization: [tokenHeader(token).Authorization, tokenHeader(token).Authorization] });
    assert.match(twice.answer, /^HTTP\/1\.1 101 /, 'the upgrade is relayed');
    twice.socket.destroy();
  });
});

describe('review 2: a token\'s logout spares a pending sign-in, and none is recorded while it is under way', { timeout: 60_000 }, () => {
  it('a pending record holds its token: a cleanup does not sign it out', async (t) => {
    const { app, cookie } = await signedIn(t);
    const store = app.householdLogin.store;
    app.jellyfin.state.sameToken = 'fixed-token-pending-owner';
    const writes = controlWrites(t, app.stateFile);
    writes.holdIf = (contents) => contents.includes(tokenHash('fixed-token-pending-owner'));
    const signing = signIn(app, 'Ann', '', { headers: { Cookie: cookie } }).catch(() => undefined);
    await until(() => writes.waiting.length > 0, 'the record to be written');
    assert.equal(store.loginTokenHeld(tokenHash('fixed-token-pending-owner')), true);
    writes.holdIf = undefined;
    writes.release();
    await signing;
  });

  it('a sign-in whose token is being signed out at Jellyfin is refused, not recorded', async (t) => {
    const { app, cookie } = await signedIn(t);
    const store = app.householdLogin.store;
    const SAME = 'fixed-token-logout-race';
    app.jellyfin.state.sameToken = SAME;
    // A first sign-in is refused after Jellyfin issued the token (its device signed out meanwhile): it is signed out.
    let releaseLogout;
    let loggingOut = 0;
    app.jellyfin.state.holdLogout = () => { loggingOut += 1; return new Promise((resolve) => { releaseLogout = resolve; }); };
    const held = holdSignIns(app);
    const first = signIn(app, 'Ann', '', { headers: { Cookie: cookie } }).catch(() => undefined);
    await until(() => held.held > 0, 'Jellyfin to be asked');
    assert.equal((await adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices')).status, 200);
    app.jellyfin.state.holdSignIn = undefined;
    held.release();
    await first;
    await until(() => loggingOut > 0, 'its logout to reach Jellyfin');
    // Jellyfin hands the same token to a second sign-in while that logout is under way.
    const { cookie: again } = await unlock(app);
    const { answer } = await signIn(app, 'Ann', '', { headers: { Cookie: again } });
    assert.equal(answer.status, 401, answer.text);
    assert.deepEqual(tokenRecords(store, tokenHash(SAME)), []);
    releaseLogout();
  });
});

// Review round 3 (of 2342aae): each test failed before its fix, unless it says it guards a fix's shape.

describe('review 3: a published grant whose save failed is saved by the retry, or at shutdown (finding 1)', { timeout: 60_000 }, () => {
  const ORIGIN = 'https://jelly-mill.example.test';

  it('the follow-up save fails once and nothing else is asked: the retry saves it, and a restart keeps it', async (t) => {
    const { file, store, session } = await protectedStore(t);
    const added = await store.addLoginSession(session('7'.repeat(64)));
    const writes = controlWrites(t, file);
    writes.mode = 'fail';
    assert.equal(added.publish(), true);
    await until(() => writes.writes === 1, 'the follow-up save to fail');
    writes.mode = 'pass';
    await until(async () => Object.values((await onDisk(file)).householdLogin('mill').sessions).some((entry) => entry.pending === undefined), 'the retry', 10_000);
    assert.ok((await reloadedFrom(t, file)).householdLogin('mill').sessions[added.id], 'kept after a restart');
    assert.ok(store.loginSession('mill', ORIGIN, '7'.repeat(64)));
  });

  it('an orderly shutdown before that retry saves it', async (t) => {
    const { file, store, session } = await protectedStore(t);
    const added = await store.addLoginSession(session('6'.repeat(64)));
    const writes = controlWrites(t, file);
    writes.mode = 'fail';
    assert.equal(added.publish(), true);
    await until(() => writes.writes === 1, 'the follow-up save to fail');
    writes.mode = 'pass';
    await store.close();
    assert.equal(writes.writes, 2, 'one more write, at close');
    assert.ok((await reloadedFrom(t, file)).householdLogin('mill').sessions[added.id], 'kept after a restart');
  });
});

describe('v3: a change is accepted at one point; accepted work runs to completion, and shared reads survive an ending', { timeout: 60_000 }, () => {
  const GET_MOVIE = `${APP}/movie/${T_MOVIE}/get`;
  const GET_TV = `${APP}/tv/${T_TV}/get`;
  // Held by mill only: grove's members cannot see them.
  const movieItem = { Id: ITEMS.tMovie, Name: 'Synthetic Movie One', Type: 'Movie', ProviderIds: { Tmdb: String(T_MOVIE) }, Tags: ['jellypass-held-elsewhere'], library: 'shared' };
  const seriesItem = { Id: ITEMS.tSeries, Name: 'Synthetic Series Two', Type: 'Series', ProviderIds: { Tmdb: String(T_TV) }, Tags: ['jellypass-held-elsewhere'], library: 'shared' };
  const episode = (season) => ({ Id: `4444000044440000444400004444000${season}`, SeriesId: ITEMS.tSeries, ParentIndexNumber: season });
  const bobs = (id, type, status, seasons) => Object.assign(seerrRequest({ type, tmdbId: type === 'movie' ? T_MOVIE : T_TV, status, seasons }), {
    id, createdAt: new Date().toISOString(), requestedBy: { id: SEERR_IDS[BOB] },
  });
  const grant = (itemId, mediaType, requestId) => ({ request: { itemId, mediaType, requestId, userId: BOB, groupIds: ['mill'] } });
  const worldWith = (options) => world({ passwords: PASSWORDS, ...options });
  const endDevices = async (app) => assert.equal((await adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices')).status, 200);

  /** A protected grove in `state` with Alice signed in on an unlocked browser, and the household app on. */
  async function signedInWith(t, state) {
    const app = await startApp(t, state, { app: true });
    await turnOn(app);
    const { cookie } = await unlock(app);
    const { token } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    assert.ok(token);
    return { app, token };
  }

  /** Alice asks for the movie: a pending Seerr request of hers, which she may cancel. Resolves with its entry's ID. */
  async function requested(app, token) {
    assert.equal((await member(app, 'POST', GET_MOVIE, { headers: tokenHeader(token), body: {} })).status, 202);
    await app.background.settled();
    const listed = await member(app, 'GET', `${APP}/requests`, { headers: tokenHeader(token) });
    const [entry] = listed.json().results;
    assert.equal(entry?.cancellable, true, listed.text);
    return entry.id;
  }

  /** A gate to hold something on, and its release. */
  function gate() {
    let release;
    const promise = new Promise((resolve) => { release = resolve; });
    return { promise, release };
  }

  it('a cancel accepted, its device signed out while it waits in the grant queue: withdrawn and deleted as on main', async (t) => {
    const { app, token } = await signedInWith(t, worldWith({}));
    const id = await requested(app, token);
    const serialized = app.service.serialized.bind(app.service);
    const queue = gate();
    const occupied = serialized(() => queue.promise);
    let queued = 0;
    app.service.serialized = (work) => { queued += 1; return serialized(work); };
    assert.equal((await member(app, 'POST', `${APP}/requests/${id}/cancel`, { headers: tokenHeader(token), body: {} })).status, 202);
    await until(() => queued === 1, 'the cancel to wait in the grant queue');
    await endDevices(app);
    queue.release();
    await occupied;
    await app.background.settled();
    assert.deepEqual(app.store.listAppRequests().map(([, record]) => [record.status, record.withdrawn ?? false]), [['deleted', true]]);
    assert.deepEqual(app.seerr.deletes.map((entry) => entry.status), [204], 'its Seerr request is deleted');
  });

  it('a cancel accepted, its device signed out while Seerr confirms the account: the DELETE is still sent', async (t) => {
    const { app, token } = await signedInWith(t, worldWith({}));
    const id = await requested(app, token);
    const confirming = gate();
    let stateRead = false;
    let held = 0;
    app.seerr.state.holdWhen = (method, url, server) => {
      if (server !== 'seerr' || method !== 'GET') return undefined;
      if (/^\/api\/v1\/request\/[0-9]+$/.test(url.pathname)) stateRead = true;
      else if (stateRead && held === 0 && /^\/api\/v1\/user\/[0-9]+$/.test(url.pathname)) {
        held += 1;
        return confirming.promise;
      }
      return undefined;
    };
    assert.equal((await member(app, 'POST', `${APP}/requests/${id}/cancel`, { headers: tokenHeader(token), body: {} })).status, 202);
    await until(() => held === 1, 'the account confirmation before the DELETE');
    await endDevices(app);
    app.seerr.state.holdWhen = undefined;
    confirming.release();
    await app.background.settled();
    assert.deepEqual(app.seerr.deletes.map((entry) => entry.status), [204]);
    assert.equal(Object.values(app.seerr.state.requests).flat().length, 0);
  });

  it('a Get this accepted, its device signed out while it waits for the grant queue: joined as on main', async (t) => {
    const { app, token } = await signedInWith(t, worldWith({ items: [movieItem], grants: [grant(ITEMS.tMovie, 'movie', '7300501')], requests: { [SEERR_IDS[BOB]]: [bobs(7300501, 'movie', 5)] } }));
    const serialized = app.service.serialized.bind(app.service);
    const queue = gate();
    const occupied = serialized(() => queue.promise);
    const joinHousehold = app.service.joinHousehold.bind(app.service);
    let joining = 0;
    app.service.joinHousehold = (...args) => { joining += 1; return joinHousehold(...args); };
    assert.equal((await member(app, 'POST', GET_MOVIE, { headers: tokenHeader(token), body: {} })).status, 202);
    await until(() => joining === 1, 'the join to wait in the grant queue');
    await endDevices(app);
    queue.release();
    await occupied;
    await app.background.settled();
    assert.deepEqual(app.store.get(ITEMS.tMovie).groupIds, ['grove', 'mill']);
    assert.deepEqual(app.store.listAppRequests().map(([, record]) => [record.branch, record.status]), [['join', 'completed']]);
  });

  it('a two-item series join, its device signed out between the two items, joins both and records both', async (t) => {
    const second = '33330000333300003333000033330000';
    const { app, token } = await signedInWith(t, worldWith({
      items: [seriesItem, { ...seriesItem, Id: second, library: 'shared' }],
      episodes: [episode(1), { Id: '55550000555500005555000055550001', SeriesId: second, ParentIndexNumber: 1 }],
      grants: [grant(ITEMS.tSeries, 'tv', '7300502'), grant(second, 'tv', '7300503')],
    }));
    // The first item's join is held as it is saved; the device signs out then.
    const writes = controlWrites(t, app.stateFile);
    let held = 0;
    writes.holdIf = (contents) => {
      const grants = JSON.parse(contents).grants ?? {};
      const joined = (itemId) => grants[itemId]?.groupIds?.includes('grove') === true;
      return held === 0 && joined(ITEMS.tSeries) !== joined(second) && (held += 1) === 1;
    };
    assert.equal((await member(app, 'POST', GET_TV, { headers: tokenHeader(token), body: { seasons: [1] } })).status, 202);
    await until(() => writes.waiting.length > 0, 'the first item\'s join to be saved');
    const ended = endDevices(app);
    await until(() => Object.keys(app.householdLogin.store.householdLogin('grove').sessions).length === 0, 'the device to end in memory');
    writes.holdIf = undefined;
    writes.release();
    await ended;
    await app.background.settled();
    assert.deepEqual(app.store.get(ITEMS.tSeries).groupIds, ['grove', 'mill']);
    assert.deepEqual(app.store.get(second).groupIds, ['grove', 'mill']);
    const records = app.store.listAppRequests().map(([, record]) => record);
    assert.deepEqual(records.map((record) => [record.branch, record.status, [...record.itemIds].sort(), record.readySeasons]), [['join', 'completed', [ITEMS.tSeries, second].sort(), [1]]]);
  });

  it('an interest found after its device signed out is recorded as on main', async (t) => {
    const { app, token } = await signedInWith(t, worldWith({ requests: { [SEERR_IDS[BOB]]: [bobs(7300601, 'movie', 2)] } }));
    const items = gate();
    let held = 0;
    app.jellyfin.state.holdWhen = (method, url, server) => {
      if (server !== 'jellyfin' || url.pathname !== '/Items' || url.searchParams.get('HasTmdbId') !== 'true' || held > 0) return undefined;
      held += 1;
      return items.promise;
    };
    assert.equal((await member(app, 'POST', GET_MOVIE, { headers: tokenHeader(token), body: {} })).status, 202);
    await until(() => held === 1, 'the items read');
    await endDevices(app);
    items.release();
    await app.background.settled();
    assert.deepEqual(app.store.listAppRequests().map(([, record]) => [record.branch, record.status]), [['interest', 'pending']]);
  });

  it('a change not yet accepted when the switch is turned on makes none (hide, Get this)', async (t) => {
    for (const [pathname, made] of [
      [`${APP}/hidden/movie/${T_MOVIE}`, (app) => app.store.listHiddenTitles('grove', ALICE).length],
      [GET_MOVIE, (app) => app.store.listAppRequests().length + app.seerr.posts.length],
    ]) {
      const app = await startApp(t, worldWith({}), { app: true });
      const { token } = await signIn(app, 'Alice', 'alice-pass');
      const asking = gate();
      let holding = 0;
      app.jellyfin.state.holdOwn = (request) => (request.url.startsWith('/Users/Me') ? (holding += 1, asking.promise) : undefined);
      const call = member(app, 'POST', pathname, { headers: tokenHeader(token), body: {} }).catch((error) => error);
      await until(() => holding > 0, 'the app to ask Jellyfin who it is');
      await turnOn(app);
      asking.release();
      const result = await call;
      await app.background.settled();
      assert.ok(result instanceof Error || result.status === 401, `${pathname}: not accepted, not ${result?.status}`);
      assert.equal(made(app), 0, `${pathname}: no change`);
    }
  });

  it('two devices of one profile share a paged library read; one signs out, and the other still gets its answer', async (t) => {
    // Two pages of the caller's library: 1000 titles, then the rest.
    const many = Array.from({ length: 1001 }, (_, index) => ({
      Id: (0x10000000 + index).toString(16).padStart(32, '7'), Name: `Synthetic Title ${index}`, Type: 'Movie',
      ProviderIds: { Tmdb: String(800000 + index) }, Tags: [], library: 'shared',
    }));
    const app = await startApp(t, worldWith({ items: many }), { app: true });
    await turnOn(app);
    const first = await unlock(app);
    const second = await unlock(app);
    const a = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: first.cookie }, deviceId: 'browser-device-1' });
    const b = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: second.cookie }, deviceId: 'browser-device-2' });
    assert.ok(a.token && b.token && a.token !== b.token);
    // The library's first page is held: the read started for device 1 waits on it.
    const page = gate();
    let held = 0;
    app.jellyfin.state.holdWhen = (method, url, server) => {
      if (server !== 'jellyfin' || url.pathname !== '/Items' || !url.searchParams.has('userId') || url.searchParams.get('startIndex') !== '0' || held > 0) return undefined;
      held += 1;
      return page.promise;
    };
    const quotaReads = () => app.seerr.calls.filter((call) => /\/quota$/.test(call.pathname)).length;
    const one = member(app, 'GET', `${APP}/movie/${T_MOVIE}`, { headers: tokenHeader(a.token, 'browser-device-1') }).catch((error) => error);
    await until(() => held === 1, 'device 1\'s library read');
    const two = member(app, 'GET', `${APP}/movie/${T_MOVIE}`, { headers: tokenHeader(b.token, 'browser-device-2') });
    // Device 2's answer reads the same library: it joins the read under way.
    await until(() => quotaReads() >= 2, 'device 2 to wait on the same read');
    const out = await member(app, 'POST', '/jellypass/household/v1/sign-out', { headers: { Cookie: first.cookie, ...SAME_ORIGIN }, body: {} });
    assert.equal(out.status, 200, out.text);
    app.jellyfin.state.holdWhen = undefined;
    page.release();
    const answered = await two;
    assert.equal(answered.status, 200, answered.text);
    assert.ok((await one) instanceof Error, 'device 1 gets no answer');
    const libraryPages = app.jellyfin.requests.filter((request) => request.pathname === '/Items' && request.path.includes('userId=')).length;
    assert.equal(libraryPages, 2, 'one read of two pages, shared');
  });

  it('shutdown beginning after a join still records the call\'s interests, as on main', async (t) => {
    const app = await startApp(t, worldWith({
      items: [seriesItem],
      episodes: [episode(1)],
      grants: [grant(ITEMS.tSeries, 'tv', '7300502')],
      requests: { [SEERR_IDS[BOB]]: [bobs(7300602, 'tv', 2, [2])] },
    }), { app: true });
    const { token } = await signIn(app, 'Alice', 'alice-pass');
    const joinHousehold = app.service.joinHousehold.bind(app.service);
    app.service.joinHousehold = async (...args) => {
      const joined = await joinHousehold(...args);
      void app.background.stop();
      return joined;
    };
    assert.equal((await member(app, 'POST', GET_TV, { headers: tokenHeader(token), body: { seasons: [1, 2] } })).status, 202);
    await until(() => app.store.listAppRequests().length > 0, 'the call\'s records');
    await app.background.stop();
    assert.deepEqual(app.store.listAppRequests().map(([, record]) => [record.branch, record.seasons]).sort(), [['interest', [2]], ['join', [1]]]);
  });
});

describe('review 3: an explicit sign-out holds its token\'s logout reservation', { timeout: 60_000 }, () => {
  it('a sign-in Jellyfin hands the token being signed out is refused, and that token is signed out once', async (t) => {
    const { app, cookie, token } = await signedIn(t);
    const store = app.householdLogin.store;
    let release;
    let logouts = 0;
    app.jellyfin.state.holdLogout = () => { logouts += 1; return new Promise((resolve) => { release = resolve; }); };
    const out = member(app, 'POST', '/Sessions/Logout', { headers: tokenHeader(token) });
    await until(() => logouts === 1, 'the sign-out to reach Jellyfin');
    // Jellyfin hands Ann the same token while it signs it out.
    app.jellyfin.state.sameToken = token;
    const { answer } = await signIn(app, 'Ann', '', { headers: { Cookie: cookie } });
    assert.equal(answer.status, 401, answer.text);
    assert.deepEqual(tokenRecords(store, tokenHash(token)), []);
    app.jellyfin.state.holdLogout = undefined;
    release();
    await out;
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(logouts, 1, 'no second logout of that token');
  });

  it('the reservation lasts at most the sign-out limit, even while Jellyfin keeps the relayed answer open', async (t) => {
    // The household app is off server-wide: the sign-out is relayed as a stream, which Jellyfin holds open here.
    const { app, cookie, token } = await signedIn(t, { signOutTimeoutMs: 300 });
    const store = app.householdLogin.store;
    let release;
    let logouts = 0;
    app.jellyfin.state.holdLogout = () => { logouts += 1; return new Promise((resolve) => { release = resolve; }); };
    t.after(() => release?.());
    const out = member(app, 'POST', '/Sessions/Logout', { headers: tokenHeader(token) }).catch((error) => error);
    await until(() => logouts === 1, 'the sign-out to reach Jellyfin');
    app.jellyfin.state.sameToken = token;
    // Within the limit, a sign-in handed that token is refused.
    assert.equal((await signIn(app, 'Ann', '', { headers: { Cookie: cookie } })).answer.status, 401);
    await new Promise((resolve) => setTimeout(resolve, 450));
    // Past it the reservation is gone, though Jellyfin has not answered yet.
    const { answer } = await signIn(app, 'Ann', '', { headers: { Cookie: cookie } });
    assert.equal(answer.status, 200, answer.text);
    assert.equal(tokenRecords(store, tokenHash(token)).length, 1);
    app.jellyfin.state.holdLogout = undefined;
    release();
    await out;
  });
});
