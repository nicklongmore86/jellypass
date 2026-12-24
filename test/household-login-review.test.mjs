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
import { hashPassword, loginFingerprint } from '../dist/household-login.js';
import { GrantStore } from '../dist/store.js';
import { ALICE, ANN, BOB, HOST_A, HOST_B, T_MOVIE } from './support/household-app.mjs';
import {
  OTHER_PASSWORD, PASSWORD, SAME_ORIGIN, adminCall, appWorld, controlWrites, holdSignIns, member, mediaBrowser, openSocket,
  refused, setPassword, signIn, startApp, streaming, tokenHeader, turnOn, unlock, unlockDevice, until,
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
async function signedIn(t, options = {}) {
  const app = await startApp(t, appWorld(), { app: false, ...options });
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

describe('review: each pending record is its own attempt (item 3 and pending records on disk)', { timeout: 60_000 }, () => {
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
    assert.equal(typeof added, 'object', `the unlock committed (${added})`);
    assert.ok(store.loginSession('mill', 'https://jelly-mill.example.test', 'a'.repeat(64)));
  });

  it('a forget-person that fails is rolled back whole: nothing ends, a pending unlock still commits', async (t) => {
    const { file, store, session } = await protectedStore(t);
    const live = await store.addLoginSession(session('c'.repeat(64)));
    assert.equal(typeof live, 'object');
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
    assert.equal(typeof await adding, 'object');
    assert.ok(store.loginSession('mill', 'https://jelly-mill.example.test', 'c'.repeat(64)), 'the live session is untouched');
  });

  it('an activation whose write fails ends the record: nothing is handed out, and nothing is live in memory', async (t) => {
    const { file, store, session } = await protectedStore(t);
    const writes = controlWrites(t, file);
    writes.mode = 'hold';
    const adding = store.addLoginSession(session('8'.repeat(64)));
    await until(() => writes.waiting.length > 0, 'the record to be written');
    // The first write (the pending record), held past its check, succeeds; the activation's fails.
    writes.mode = 'fail';
    writes.release();
    assert.equal(await adding, 'not_saved');
    assert.equal(store.loginSession('mill', 'https://jelly-mill.example.test', '8'.repeat(64)), undefined);
    assert.deepEqual(store.householdLogin('mill').sessions, {});
    // Its ending is saved by the store's retry, so the file never keeps it either.
    writes.mode = 'pass';
    await until(async () => Object.keys(JSON.parse(await readFile(file, 'utf8')).householdLogins.mill.sessions).length === 0, 'the retry', 10_000);
  });

  it('a token signed out and recorded again while the first record is saved: only the later attempt commits', async (t) => {
    const { file, store, session } = await protectedStore(t);
    const added = await store.addLoginSession(session('e'.repeat(64)));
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
    assert.equal(await second, 'recorded');
    assert.ok(store.loginToken('mill', 'https://jelly-mill.example.test', token.hash), 'the later record is live');
  });

  it('a record written before its final check is marked pending on disk, and a restart never loads it as live', async (t) => {
    const { file, store, session } = await protectedStore(t);
    const writes = controlWrites(t, file);
    writes.mode = 'hold';
    const adding = store.addLoginSession(session('9'.repeat(64)));
    await until(() => writes.waiting.length > 0, 'the unlock to be written');
    writes.mode = 'pass';
    writes.release();
    await adding;
    // What the first write held, as a restart before the final check would find it; the second saved it activated.
    assert.equal(writes.contents.length, 2);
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
    await call;
    await new Promise((resolve) => setTimeout(resolve, 200));
    return { app, after: app.jellyfin.requests.slice(before) };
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

  it('starts no later Jellyfin call', async (t) => {
    const { after } = await waitingAppCall(t, 'GET', `${APP}/movie/${T_MOVIE}`);
    assert.deepEqual(after.filter((request) => !request.path.startsWith('/Users/Me')).map((request) => request.path), []);
  });
});

describe('review: one strict reading of credentials with the switch on (item 5)', { timeout: 60_000 }, () => {
  it('refuses repeated, malformed and oddly encoded token carriers, and takes each carrier Jellyfin reads, media URLs included', async (t) => {
    const { app, token } = await signedIn(t);
    const web = (extra = '') => `Authorization: ${mediaBrowser({ Client: 'Jellyfin Web', Device: 'Firefox', DeviceId: 'browser-device-1', Version: '10.11.0', Token: token })}${extra}`;
    const cases = {
      'the same Authorization line twice': ['GET', '/Users/Me', [web(), web()]],
      'X-Emby-Token twice': ['GET', '/Users/Me', [`X-Emby-Token: ${token}`, `X-Emby-Token: ${token}`]],
      'an unbalanced quote': ['GET', '/Users/Me', [`Authorization: MediaBrowser Client="Jellyfin Web, DeviceId="d", Token="${token}"`]],
      'Token and token': ['GET', '/Users/Me', [`Authorization: MediaBrowser Client="c", DeviceId="d", Token="${token}", token="${token}"`]],
      'only a lower-case token': ['GET', '/Users/Me', [`Authorization: MediaBrowser Client="c", DeviceId="d", token="${token}"`]],
      'another scheme': ['GET', '/Users/Me', [`Authorization: Basic ${Buffer.from(`x:${token}`).toString('base64')}`]],
      'a Bearer with more after it': ['GET', '/Users/Me', [`Authorization: Bearer ${token} extra`]],
      'api_key twice': ['GET', `/Users/Me?api_key=${token}&api_key=${token}`, []],
      'api_key and API_KEY': ['GET', `/Users/Me?api_key=${token}&API_KEY=${token}`, []],
      'an encoded key and its plain twin': ['GET', `/Users/Me?api%5Fkey=${token}&api_key=${token}`, []],
      'a malformed escape next to a token': ['GET', `/Users/Me?api_key=${token}&q=%zz`, []],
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
    const twice = await openSocket(app, '/socket', { Authorization: [tokenHeader(token).Authorization, tokenHeader(token).Authorization] });
    assert.match(twice.answer, /^HTTP\/1\.1 401 /);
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
