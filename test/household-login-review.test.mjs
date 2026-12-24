// Household sign-in, review round 1: exact revocation after a restart (sealed tokens), failed saves, sign-ins raced by
// membership and session changes, unlock generations, one token per request, unlock fairness, Quick Connect and URL
// secrets, turning the switch off, and state validation. Every person, token, password and address is synthetic.
import assert from 'node:assert/strict';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import vm from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, it } from 'node:test';
import * as login from '../dist/household-login.js';
import { GrantStore } from '../dist/store.js';
import { ADMIN_HOST, ALICE, ANN, HOST_A, get, startApp, world } from './support/household-app.mjs';
import { makeTempDir } from './support/temp-dir.mjs';

const { HouseholdLogin, tokenHash } = login;
// The token vault is new in this round: imported lazily so each test that needs it fails on its own before it exists.
const vaultModule = await import('../dist/token-vault.js').catch(() => undefined);

const PASSWORD = 'correct horse battery';
const PASSWORDS = { [ALICE]: 'alice-pass', [ANN]: '', };
const ADMIN = { Host: ADMIN_HOST, Authorization: 'Bearer admin-secret' };
const SAME_ORIGIN = { 'Sec-Fetch-Site': 'same-origin' };
const REQUIRED = { error: 'household_sign_in_required' };
const ORIGIN = 'https://jelly-grove.example.test';
const appWorld = (extra = {}) => Object.assign(world({ passwords: PASSWORDS }), extra);

function adminCall(app, method, pathname, body) {
  return get(app.adminPort, pathname, {
    ...ADMIN,
    ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(JSON.stringify(body)) }),
  }, { method, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function turnOn(app, group = 'grove') {
  assert.equal((await adminCall(app, 'PUT', `/v1/groups/${group}/household-login/password`, { password: PASSWORD })).status, 200);
  assert.equal((await adminCall(app, 'PUT', `/v1/groups/${group}/household-login`, { required: true })).status, 200);
}

function member(app, method, pathname, { host = HOST_A, headers = {}, body } = {}) {
  const text = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  return get(app.port, pathname, {
    Host: host,
    ...(text === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) }),
    ...headers,
  }, { method, body: text });
}

async function unlock(app, { headers = {} } = {}) {
  const answer = await member(app, 'POST', '/jellypass/household/v1/unlock', { headers: { ...SAME_ORIGIN, ...headers }, body: { password: PASSWORD } });
  const setCookie = [answer.headers['set-cookie'] ?? []].flat()[0] ?? '';
  return { answer, cookie: setCookie.split(';', 1)[0] };
}

const mediaBrowser = (fields) => `MediaBrowser ${Object.entries(fields).map(([name, value]) => `${name}="${value}"`).join(', ')}`;
const tokenHeader = (token, deviceId = 'browser-device-1') => ({ Authorization: mediaBrowser({ Client: 'Jellyfin Web', Device: 'Firefox', DeviceId: deviceId, Version: '10.11.0', Token: token }) });

async function signIn(app, name, password, { headers = {}, deviceId = 'browser-device-1' } = {}) {
  const answer = await member(app, 'POST', '/Users/AuthenticateByName', {
    headers: { ...SAME_ORIGIN, Authorization: mediaBrowser({ Client: 'Jellyfin Web', Device: 'Firefox', DeviceId: deviceId, Version: '10.11.0' }), ...headers },
    body: { Username: name, Pw: password },
  });
  return { answer, token: answer.status === 200 ? answer.json().AccessToken : undefined };
}

function refused(answer, message) {
  assert.equal(answer.status, 401, `${message}: ${answer.status} ${answer.text}`);
  assert.deepEqual(answer.json(), REQUIRED, message);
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

/** Collects every console line while `work` runs (to show nothing secret is logged). */
async function logged(work) {
  const lines = [];
  const saved = { info: console.info, warn: console.warn, error: console.error, log: console.log };
  for (const name of Object.keys(saved)) console[name] = (...parts) => lines.push(parts.join(' '));
  try {
    await work();
  } finally {
    Object.assign(console, saved);
  }
  return lines;
}

/**
 * A HouseholdLogin over a real state file and key file, which `restart()` stops and starts again from disk (a new
 * GrantStore, a new vault opened from the key file, a new HouseholdLogin), as a restart of JellyPass does.
 */
async function service(t, options = {}) {
  const dir = await makeTempDir(t, 'jfa-review-');
  const file = path.join(dir, 'grants.json');
  const keyFile = path.join(dir, 'household-login.key');
  const calls = [];
  const jellyfin = {
    working: new Set(),
    async logout(token) {
      calls.push(['logout', token]);
      if (jellyfin.failLogout) throw new Error('Jellyfin POST /Sessions/Logout returned 503');
      return true;
    },
    async tokenWorks(token) {
      calls.push(['tokenWorks', token]);
      return false;
    },
    async deleteDevice(deviceId) {
      calls.push(['deleteDevice', deviceId]);
      return true;
    },
  };
  const live = [];
  async function open() {
    const store = new GrantStore(file);
    await store.load();
    if (!store.getGroup('grove')) await store.upsertGroup({ id: 'grove', name: 'Grove', userIds: [ALICE, ANN] });
    const vault = vaultModule ? vaultModule.TokenVault.atFile(keyFile) : undefined;
    const instance = new HouseholdLogin({
      store,
      vault,
      jellyfin,
      memberIds: (id) => store.getGroup(id)?.userIds,
      addresses: () => [ORIGIN],
      scrypt: { N: 1024, r: 8, p: 1, keyLength: 32 },
      unlockFailureDelayMs: 0,
      revokeRetry: { firstMs: 20, maxMs: 40, signOutDelayMs: 0 },
      ...options,
    });
    live.push({ store, instance });
    return { store, login: instance, vault };
  }
  async function stop(context) {
    await context.login.close().catch(() => undefined);
    await context.store.close().catch(() => undefined);
  }
  t.after(async () => {
    for (const { store, instance } of live) {
      await instance.close().catch(() => undefined);
      await store.close().catch(() => undefined);
    }
  });
  const first = await open();
  return {
    ...first,
    file,
    keyFile,
    calls,
    jellyfin,
    async restart(context = first) {
      await stop(context);
      const next = await open();
      await next.login.start();
      return next;
    },
    stop,
  };
}

async function turnOnService(context) {
  await context.login.setPassword('grove', PASSWORD);
  await context.login.setRequired('grove', true);
}

async function unlockService(context, network = '10.0.0.1', extra = {}) {
  const result = await context.login.unlock('grove', ORIGIN, { password: PASSWORD, carrier: 'device', label: 'TV', network, ...extra });
  assert.equal(result.status, 'unlocked', JSON.stringify(result));
  return result;
}

const logouts = (calls, token) => calls.filter(([kind, value]) => kind === 'logout' && value === token).length;

/** Makes every write of the state file fail (EISDIR: a directory where the file goes), and what undoes it. */
async function breakDisk(file) {
  await rename(file, `${file}.at-failure`);
  await mkdir(file);
  await writeFile(path.join(file, 'occupied'), '');
  return {
    /** The disk works again: the next write lands. */
    recover: () => rm(file, { recursive: true, force: true }),
    /** JellyPass died with the disk still broken: what is on disk is the file as it was when the writes began to fail. */
    asAtFailure: async () => {
      await rm(file, { recursive: true, force: true });
      await rename(`${file}.at-failure`, file);
    },
  };
}

describe('review 1: exact revocation after a restart (sealed tokens)', { timeout: 60_000 }, () => {
  it('revokes exactly by the token after a restart, never deleting a device another session shares, and drops the sealed copy once done', async (t) => {
    assert.ok(vaultModule, 'src/token-vault.ts exists');
    const context = await service(t);
    await turnOnService(context);
    const a = await unlockService(context, '10.0.0.1');
    const b = await unlockService(context, '10.0.0.2');
    const lines = await logged(async () => {
      assert.equal(await context.login.recordToken('grove', a.session.id, { token: 'exact-token-aaaa', userId: ALICE, deviceId: 'shared-device' }), true);
      assert.equal(await context.login.recordToken('grove', b.session.id, { token: 'exact-token-bbbb', userId: ANN, deviceId: 'shared-device' }), true);
    });
    const text = await readFile(context.file, 'utf8');
    const key = await readFile(context.keyFile, 'utf8');
    assert.ok(!text.includes('exact-token-aaaa') && !text.includes('exact-token-bbbb'), 'no token in the state file');
    assert.ok(!text.includes(key.trim()), 'the key is not in the state file');
    const sealed = JSON.parse(text).householdLogins.grove.sessions[a.session.id].tokens[tokenHash('exact-token-aaaa')].sealed;
    assert.match(sealed, /^v1\./, 'the token is kept sealed');
    assert.equal((await stat(context.keyFile)).mode & 0o777, 0o600, 'the key file is 0600');
    assert.ok(lines.every((line) => !line.includes('exact-token') && !line.includes(key.trim())), 'nothing secret logged');

    const restarted = await context.restart();
    await restarted.login.endSession('grove', a.session.id, 'admin_sign_out');
    await until(() => logouts(context.calls, 'exact-token-aaaa') === 1, 'the exact sign-out of token a');
    await until(() => restarted.store.getLoginRevocations().length === 0, 'the queue emptied');
    assert.equal(context.calls.filter(([kind]) => kind === 'deleteDevice').length, 0, 'no device deleted');
    assert.equal(logouts(context.calls, 'exact-token-bbbb'), 0, 'b untouched');
    assert.ok(restarted.login.token('grove', ORIGIN, tokenHash('exact-token-bbbb')), 'b still works');
    await until(async () => JSON.parse(await readFile(context.file, 'utf8')).householdLoginRevocations === undefined, 'no sealed copy left on disk once revoked');
  });

  it('keeps a revocation it cannot unseal (wrong or missing key) as "could not revoke at Jellyfin", visible to the admin, never done', async (t) => {
    assert.ok(vaultModule, 'src/token-vault.ts exists');
    for (const keyChange of ['wrong', 'missing']) {
      const context = await service(t);
      await turnOnService(context);
      const a = await unlockService(context);
      await context.login.recordToken('grove', a.session.id, { token: `sealed-${keyChange}-token`, userId: ALICE, deviceId: 'tv-1' });
      await context.stop(context);
      if (keyChange === 'wrong') await writeFile(context.keyFile, `${randomBytes(32).toString('base64')}\n`, { mode: 0o600 });
      else await rm(context.keyFile);
      const restarted = await context.restart({ login: { close: async () => undefined }, store: { close: async () => undefined } });
      await restarted.login.endSession('grove', a.session.id, 'admin_sign_out');
      await until(() => restarted.store.getLoginRevocations().some((entry) => entry.failed === 'key_unavailable'), `${keyChange} key marked`);
      assert.equal(logouts(context.calls, `sealed-${keyChange}-token`), 0, 'nothing sent to Jellyfin without the token');
      assert.equal(restarted.login.token('grove', ORIGIN, tokenHash(`sealed-${keyChange}-token`)), undefined, 'still refused on the household address');
      assert.deepEqual(restarted.login.view('grove').revocations, { pending: 1, failed: 1 }, keyChange);
      await delay(100);
      assert.equal(restarted.store.getLoginRevocations().length, 1, 'never marked done');
    }
  });
});

describe('review 2: a save that fails while ending sessions', { timeout: 60_000 }, () => {
  it('refuses and closes at once, revokes at Jellyfin, tells the caller, retries the save, and the device does not return after a restart', async (t) => {
    const context = await service(t);
    await turnOnService(context);
    const a = await unlockService(context);
    await context.login.recordToken('grove', a.session.id, { token: 'unsaved-token-1', userId: ALICE, deviceId: 'tv-1' });
    let closed = 0;
    context.login.track({ householdId: 'grove', origin: ORIGIN, sessionId: a.session.id, tokens: [tokenHash('unsaved-token-1')], required: true }, () => { closed += 1; });
    const disk = await breakDisk(context.file);
    await assert.rejects(context.login.endSession('grove', a.session.id, 'admin_sign_out'), (error) => error.code === 'not_saved'
      && error.details?.saved === false && error.details?.tokens === 1 && error.details?.revokedAtJellyfin === 1);
    assert.equal(logouts(context.calls, 'unsaved-token-1'), 1, 'revoked at Jellyfin before the caller was answered');
    assert.equal(closed, 1, 'its connections closed at once');
    assert.equal(context.login.token('grove', ORIGIN, tokenHash('unsaved-token-1')), undefined, 'its token refused at once');
    assert.equal(context.login.session('grove', ORIGIN, [a.secret]).session, undefined, 'its device refused at once');
    await until(() => logouts(context.calls, 'unsaved-token-1') === 1, 'revoked at Jellyfin regardless');
    await disk.recover();
    await until(async () => {
      try {
        return !JSON.parse(await readFile(context.file, 'utf8')).householdLogins.grove.sessions[a.session.id];
      } catch {
        return false;
      }
    }, 'the retried save', 10_000);
    const restarted = await context.restart();
    assert.equal(restarted.login.session('grove', ORIGIN, [a.secret]).session, undefined, 'the device does not return');
  });

  it('when the disk never recovers and JellyPass dies, the token was revoked at Jellyfin anyway', async (t) => {
    const context = await service(t);
    await turnOnService(context);
    const a = await unlockService(context);
    await context.login.recordToken('grove', a.session.id, { token: 'lost-save-token', userId: ALICE, deviceId: 'tv-1' });
    const disk = await breakDisk(context.file);
    await assert.rejects(context.login.endSession('grove', a.session.id, 'admin_sign_out'), (error) => error.code === 'not_saved');
    await until(() => logouts(context.calls, 'lost-save-token') === 1, 'revoked at Jellyfin regardless');
    await context.stop(context);
    await disk.asAtFailure();
    // Documented limit: the device session is back (its state was never saved); its token no longer works at Jellyfin.
    const restarted = await context.restart({ login: { close: async () => undefined }, store: { close: async () => undefined } });
    assert.ok(restarted.login.session('grove', ORIGIN, [a.secret]).session, 'the unsaved sign-out is lost');
  });
});

describe('review 2: a save that fails, over HTTP', { timeout: 60_000 }, () => {
  it('tells the device (503 sign_out_not_saved, cookie cleared) and the admin (503 not_saved) while the sign-out is in effect, then saves it', async (t) => {
    const app = await startApp(t, appWorld(), { app: false, householdLoginOptions: { revokeRetry: { firstMs: 20, maxMs: 40, signOutDelayMs: 0 } } });
    await turnOn(app);
    const first = await unlock(app);
    const second = await unlock(app, { headers: { 'X-Forwarded-For': '192.0.2.77' } });
    const disk = await breakDisk(app.stateFile);
    const signOut = await member(app, 'POST', '/jellypass/household/v1/sign-out', { headers: { Cookie: first.cookie, ...SAME_ORIGIN }, body: {} });
    assert.deepEqual([signOut.status, signOut.json()], [503, { error: 'sign_out_not_saved' }]);
    assert.match(String(signOut.headers['set-cookie']), /Max-Age=0/, 'the cookie is cleared all the same');
    const status = await member(app, 'GET', '/jellypass/household/v1/status', { headers: { Cookie: first.cookie } });
    assert.equal(status.json().unlocked, false, 'signed out now');
    const all = await adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices');
    assert.deepEqual([all.status, all.json().code], [503, 'not_saved']);
    assert.equal((await adminCall(app, 'GET', '/v1/groups/grove/household-login')).json().devices.length, 0, 'every device signed out now');
    await disk.recover();
    await until(async () => {
      try {
        return Object.keys(JSON.parse(await readFile(app.stateFile, 'utf8')).householdLogins.grove.sessions).length === 0;
      } catch {
        return false;
      }
    }, 'saved once the disk works again', 10_000);
    void second;
  });
});

describe('review 3: a sign-in raced by a change', { timeout: 60_000 }, () => {
  it('refuses a sign-in whose member was removed while Jellyfin answered it, revoking its token durably', async (t) => {
    let release;
    const answered = new Promise((resolve) => { release = resolve; });
    let arrived;
    const reached = new Promise((resolve) => { arrived = resolve; });
    let releaseLogout;
    const logoutHeld = new Promise((resolve) => { releaseLogout = resolve; });
    const state = appWorld({
      relayedAnswer(request, response, route) {
        if (route !== '/users/authenticatebyname') return false;
        arrived();
        void answered.then(() => {
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ User: { Id: ALICE, Name: 'Alice', Policy: { IsAdministrator: false } }, AccessToken: 'removed-member-token', ServerId: 'server' }));
        });
        return true;
      },
    });
    const app = await startApp(t, state, { app: false });
    await turnOn(app);
    const { cookie } = await unlock(app);
    const pending = signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    await reached;
    const group = (await adminCall(app, 'GET', '/v1/groups')).json().groups.find((entry) => entry.id === 'grove');
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove', { name: group.name, userIds: group.userIds.filter((id) => id !== ALICE) })).status, 200);
    state.holdLogout = () => logoutHeld;
    release();
    // Durable: queued (sealed) in the state file before Jellyfin is asked to sign it out (held here).
    await until(async () => (JSON.parse(await readFile(app.stateFile, 'utf8')).householdLoginRevocations ?? [])
      .some((entry) => entry.tokenHash === tokenHash('removed-member-token') && /^v1\./.test(entry.sealed ?? '')), 'queued with its sealed copy');
    await until(() => app.jellyfin.requests.some((request) => request.pathname.toLowerCase() === '/sessions/logout'), 'Jellyfin asked');
    releaseLogout();
    const { answer } = await pending;
    assert.equal(answer.status, 401, answer.text);
    assert.ok(!answer.text.includes('removed-member-token'), 'the token never reaches the client');
    assert.ok(app.jellyfin.requests.some((request) => request.pathname.toLowerCase() === '/sessions/logout' && String(request.headers.authorization).includes('removed-member-token')), 'signed out at Jellyfin, by that very token, before the refusal was answered');
    await until(async () => (JSON.parse(await readFile(app.stateFile, 'utf8')).householdLoginRevocations ?? []).length === 0, 'confirmed and dropped');
  });

  it('refuses a sign-in whose session ended while the token was being recorded, never handing the token out', async (t) => {
    const context = await service(t);
    await turnOnService(context);
    const a = await unlockService(context);
    const recording = context.login.recordToken('grove', a.session.id, { token: 'raced-record-token', userId: ALICE, deviceId: 'tv-1', allowed: () => false });
    assert.equal(await recording, false, 'a member no longer allowed (removed, or out of the Kids scope) is refused at record time');
  });
});

describe('review 4: unlock generations', { timeout: 60_000 }, () => {
  it('an unlock checked before "sign out every device" does not sign the device in after it', async (t) => {
    const context = await service(t);
    await turnOnService(context);
    const pending = context.login.unlock('grove', ORIGIN, { password: PASSWORD, carrier: 'device', label: 'TV', network: '10.0.0.9' });
    await context.login.signOutDevices('grove');
    const result = await pending;
    assert.notEqual(result.status, 'unlocked', JSON.stringify(result));
    assert.equal(context.login.view('grove').devices.length, 0);
  });

  it('two unlocks replacing the same old cookie leave one live session', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    const first = await unlock(app);
    const answers = await Promise.all([unlock(app, { headers: { Cookie: first.cookie } }), unlock(app, { headers: { Cookie: first.cookie } })]);
    assert.equal(answers.filter((entry) => entry.answer.status === 200).length >= 1, true);
    const devices = (await adminCall(app, 'GET', '/v1/groups/grove/household-login')).json().devices;
    assert.equal(devices.length, 1, JSON.stringify(answers.map((entry) => entry.answer.status)));
  });
});

describe('review 5: one token per request', { timeout: 60_000 }, () => {
  it('refuses two distinct recorded tokens of one session, in any forms, over HTTP and WebSocket; one token in two forms passes', async (t) => {
    const app = await startApp(t, appWorld({ acceptWebSockets: true }), { app: false });
    await turnOn(app);
    const { cookie } = await unlock(app);
    const alice = (await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } })).token;
    const ann = (await signIn(app, 'Ann', '', { headers: { Cookie: cookie } })).token;
    assert.ok(alice && ann);
    refused(await member(app, 'GET', `/Users/Me?api_key=${ann}`, { headers: tokenHeader(alice) }), 'header and query differ');
    refused(await member(app, 'GET', '/Users/Me', { headers: { ...tokenHeader(alice), 'X-Emby-Token': ann } }), 'two headers differ');
    const socket = await member(app, 'GET', `/socket?api_key=${alice}&ApiKey=${ann}`, { headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': 'dGVzdA==', 'Sec-WebSocket-Version': '13' } });
    assert.notEqual(socket.status, 101);
    assert.equal((await member(app, 'GET', `/Users/Me?api_key=${alice}`, { headers: tokenHeader(alice) })).status, 200, 'one token, twice');
  });
});

describe('review 6: unlock fairness', { timeout: 60_000 }, () => {
  it('a new network is still checked while rotating outside networks fill the waiting places', async (t) => {
    const context = await service(t, { unlockDelayStepMs: 300, unlockDelayMaxMs: 300 });
    await turnOnService(context);
    for (let index = 0; index < 5; index += 1) {
      assert.equal((await context.login.unlock('grove', ORIGIN, { password: 'wrong guess here', carrier: 'device', label: 'x', network: `198.51.${index}.0` })).status, 'invalid_password');
    }
    const outside = Array.from({ length: 40 }, (_, index) => context.login.unlock('grove', ORIGIN, { password: 'wrong guess here', carrier: 'device', label: 'x', network: `203.0.${index}.0` }));
    await delay(20);
    const legitimate = await context.login.unlock('grove', ORIGIN, { password: PASSWORD, carrier: 'device', label: 'New phone', network: '192.0.2.0' });
    assert.equal(legitimate.status, 'unlocked', JSON.stringify(legitimate));
    await Promise.all(outside);
  });

  it('a device signed out by a password change is not slowed by outside failures, across a restart; others wait', async (t) => {
    const context = await service(t, { unlockDelayStepMs: 1500, unlockDelayMaxMs: 1500 });
    await turnOnService(context);
    const device = await unlockService(context, '10.1.1.0');
    // The administrator changes the password: every device is signed out, and remembered as known (in the state file).
    await context.login.setPassword('grove', PASSWORD);
    assert.equal(context.login.view('grove').devices.length, 0);
    const restarted = await context.restart();
    for (let index = 0; index < 5; index += 1) {
      assert.equal((await restarted.login.unlock('grove', ORIGIN, { password: 'wrong guess here', carrier: 'device', label: 'x', network: `198.51.${index}.0` })).status, 'invalid_password');
    }
    let started = performance.now();
    const again = await restarted.login.unlock('grove', ORIGIN, { password: PASSWORD, carrier: 'device', label: 'TV', network: '10.200.0.0', secrets: [device.secret] });
    assert.equal(again.status, 'unlocked', JSON.stringify(again));
    assert.ok(performance.now() - started < 1000, `the known device waited ${Math.round(performance.now() - started)} ms`);
    // A device nobody knows, from a network nobody knows, waits.
    started = performance.now();
    assert.equal((await restarted.login.unlock('grove', ORIGIN, { password: PASSWORD, carrier: 'device', label: 'Phone', network: '10.201.0.0' })).status, 'unlocked');
    assert.ok(performance.now() - started >= 1400, `the unknown device waited ${Math.round(performance.now() - started)} ms`);
    // A known device's secret works once: after that its session is live, and replaced by its next unlock.
    const replaced = await restarted.login.unlock('grove', ORIGIN, { password: PASSWORD, carrier: 'device', label: 'TV', network: '10.202.0.0', secrets: [again.secret] });
    assert.equal(replaced.status, 'unlocked');
    assert.equal(restarted.login.view('grove').devices.length, 2, 'the TV replaced its own session');
  });

  it('a stolen known device loses its head start after three wrong passwords', async (t) => {
    const context = await service(t, { unlockDelayStepMs: 1500, unlockDelayMaxMs: 1500 });
    await turnOnService(context);
    const device = await unlockService(context, '10.1.1.0');
    await context.login.setPassword('grove', PASSWORD);
    for (let index = 0; index < 5; index += 1) {
      await context.login.unlock('grove', ORIGIN, { password: 'wrong guess here', carrier: 'device', label: 'x', network: `198.51.${index}.0` });
    }
    for (let index = 0; index < 3; index += 1) {
      const started = performance.now();
      assert.equal((await context.login.unlock('grove', ORIGIN, { password: 'another wrong one', carrier: 'device', label: 'x', network: `10.9.${index}.0`, secrets: [device.secret] })).status, 'invalid_password');
      assert.ok(performance.now() - started < 1000, 'known: no wait');
    }
    assert.equal(JSON.parse(await readFile(context.file, 'utf8')).householdLogins.grove.knownDevices, undefined, 'no longer known, on disk too');
    const started = performance.now();
    await context.login.unlock('grove', ORIGIN, { password: PASSWORD, carrier: 'device', label: 'x', network: '10.9.9.0', secrets: [device.secret] });
    assert.ok(performance.now() - started >= 1400, 'now it waits like anyone');
  });

  it('hashing is shared fairly: a full queue admits a newcomer by evicting the oldest, one queued per network', async () => {
    assert.equal(typeof login.FairSlots, 'function', 'FairSlots is exported');
    const slots = new login.FairSlots(1, 2);
    let releaseFirst;
    const order = [];
    const first = slots.run('a', () => new Promise((resolve) => { releaseFirst = resolve; }).then(() => order.push('a')));
    const b = slots.run('b', async () => order.push('b'));
    const c = slots.run('c', async () => order.push('c'));
    await assert.rejects(slots.run('c', async () => order.push('c2')), /busy/, 'one queued per network');
    const d = slots.run('d', async () => order.push('d'));
    await assert.rejects(b, /busy/, 'the oldest queued is evicted for a newcomer');
    releaseFirst();
    await Promise.all([first, c, d]);
    assert.deepEqual(order, ['a', 'c', 'd']);
  });
});

describe('review 7: Quick Connect and secrets in URLs', { timeout: 60_000 }, () => {
  it('answers household_sign_in_required to Quick Connect sign-in routes on a locked device', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    for (const [method, pathname] of [['POST', '/QuickConnect/Initiate'], ['GET', '/QuickConnect/Connect?secret=abc'], ['POST', '/QuickConnect/Authorize?code=123456'], ['POST', '/Users/AuthenticateWithQuickConnect']]) {
      refused(await member(app, method, pathname, { body: method === 'POST' ? {} : undefined }), `${method} ${pathname}`);
    }
    const enabled = await member(app, 'GET', '/QuickConnect/Enabled');
    assert.deepEqual([enabled.status, enabled.json()], [200, false]);
  });

  it('refuses a device secret in the query before the sign-in page or any of its files', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    const secret = `jpd_${'A'.repeat(43)}`;
    for (const pathname of ['/jellypass/household/', '/jellypass/household/household.js', '/jellypass/household/household.css']) {
      const answer = await member(app, 'GET', `${pathname}?leak=${secret}`);
      assert.equal(answer.status, 400, pathname);
      assert.ok(!answer.text.includes('<html'), pathname);
    }
  });
});

describe('review 8: turning the switch off, and what the admin sees before a rollback', { timeout: 60_000 }, () => {
  it('turning it off revokes every recorded token at Jellyfin, and the admin sees the pending count reach zero', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    const { cookie } = await unlock(app);
    const { token } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    assert.ok(token);
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/household-login', { required: false })).status, 200);
    await until(() => app.jellyfin.requests.some((request) => request.pathname.toLowerCase() === '/sessions/logout' && String(request.headers.authorization).includes(token)), 'revoked at Jellyfin');
    await until(async () => {
      const summary = (await adminCall(app, 'GET', '/v1/household-login')).json();
      return summary.revocations?.pending === 0 && summary.revocations?.failed === 0;
    }, 'nothing pending');
  });
});

describe('review 9: state validation', { timeout: 60_000 }, () => {
  async function file(t, contents) {
    const target = path.join(await makeTempDir(t, 'jfa-review-state-'), 'grants.json');
    await writeFile(target, JSON.stringify(contents));
    return target;
  }
  const base = { version: 10, grants: {}, groups: { grove: { id: 'grove', name: 'Grove', userIds: [ALICE], appEnabled: true, tvAddonEnabled: false }, mill: { id: 'mill', name: 'Mill', userIds: [ANN], appEnabled: true, tvAddonEnabled: false } }, catalog: { items: {} }, passwordlessUserIds: [], handledRequestIds: [] };
  const password = { algorithm: 'scrypt', N: 1024, r: 8, p: 1, keyLength: 32, salt: Buffer.alloc(16, 1).toString('base64'), hash: Buffer.alloc(32, 2).toString('base64') };
  const sealed = `v1.${Buffer.alloc(12).toString('base64url')}.${Buffer.alloc(20, 3).toString('base64url')}.${Buffer.alloc(16, 4).toString('base64url')}`;
  const token = (minted = '2026-12-01T00:00:00.000Z') => ({ userId: ALICE, deviceId: 'd', mintedAt: minted, sealed });
  const session = (secret, tokens = {}) => ({ secretHash: secret, carrier: 'cookie', label: 'Browser', origin: ORIGIN, createdAt: '2026-12-01T00:00:00.000Z', lastSeenAt: '2026-12-01T00:00:00.000Z', expiresAt: '2027-03-01T00:00:00.000Z', tokens });
  const hex = (n, width = 64) => n.toString(16).padStart(width, '0');

  it('loads a well-formed entry', async (t) => {
    const target = await file(t, { ...base, householdLogins: { grove: { required: true, password, sessions: { [hex(1, 32)]: session(hex(1), { [hex(2)]: token() }) } } } });
    await new GrantStore(target).load();
  });

  it('refuses over-limit sessions or tokens, shared tokens or secrets, timestamps out of order and scrypt parameters over the bound', async (t) => {
    const many = (count, make) => Object.fromEntries(Array.from({ length: count }, (_, index) => make(index)));
    const cases = {
      'too many sessions': { grove: { required: false, password, sessions: many(51, (index) => [hex(index + 1, 32), session(hex(index + 1))]) } },
      'too many tokens': { grove: { required: false, password, sessions: { [hex(1, 32)]: session(hex(1), many(17, (index) => [hex(index + 100), token()])) } } },
      'one token in two sessions': { grove: { required: false, password, sessions: { [hex(1, 32)]: session(hex(1), { [hex(9)]: token() }), [hex(2, 32)]: session(hex(2), { [hex(9)]: token() }) } } },
      'one token in two households': {
        grove: { required: false, password, sessions: { [hex(1, 32)]: session(hex(1), { [hex(9)]: token() }) } },
        mill: { required: false, password, sessions: { [hex(2, 32)]: session(hex(2), { [hex(9)]: token() }) } },
      },
      'one secret for two sessions': { grove: { required: false, password, sessions: { [hex(1, 32)]: session(hex(5)), [hex(2, 32)]: session(hex(5)) } } },
      'last use before creation': { grove: { required: false, password, sessions: { [hex(1, 32)]: { ...session(hex(1)), lastSeenAt: '2026-11-01T00:00:00.000Z' } } } },
      'expiry past the most a session lives': { grove: { required: false, password, sessions: { [hex(1, 32)]: { ...session(hex(1)), expiresAt: '2028-12-01T00:00:00.000Z' } } } },
      'token minted before its session': { grove: { required: false, password, sessions: { [hex(1, 32)]: session(hex(1), { [hex(9)]: token('2026-11-01T00:00:00.000Z') }) } } },
      'token without its sealed copy': { grove: { required: false, password, sessions: { [hex(1, 32)]: session(hex(1), { [hex(9)]: { userId: ALICE, deviceId: 'd', mintedAt: '2026-12-01T00:00:00.000Z' } }) } } },
      'scrypt memory over the bound': { grove: { required: false, password: { ...password, N: 2 ** 20, r: 32, p: 1 }, sessions: {} } },
      'scrypt work over the bound': { grove: { required: false, password: { ...password, N: 2 ** 17, r: 8, p: 16 }, sessions: {} } },
    };
    for (const [name, householdLogins] of Object.entries(cases)) {
      const contents = { ...base, householdLogins };
      const target = await file(t, contents);
      await assert.rejects(new GrantStore(target).load(), /householdLogins/, name);
      assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), contents, `${name}: untouched`);
    }
    const duplicateRevocations = [hex(7), hex(7)].map((tokenHashValue) => ({ tokenHash: tokenHashValue, householdId: 'grove', deviceId: 'd', since: '2026-12-01T00:00:00.000Z', attempts: 0, nextAt: '2026-12-01T00:00:00.000Z', sealed }));
    const target = await file(t, { ...base, householdLoginRevocations: duplicateRevocations });
    await assert.rejects(new GrantStore(target).load(), /householdLoginRevocations/, 'one token queued twice');
  });
});

describe('review: the rest', { timeout: 60_000 }, () => {
  it('unlocks with a password as long as the one set, counted the same way (code points after NFC)', async (t) => {
    const context = await service(t);
    const long = '🔑'.repeat(200);
    await context.login.setPassword('grove', long);
    await context.login.setRequired('grove', true);
    const result = await context.login.unlock('grove', ORIGIN, { password: long, carrier: 'device', label: 'TV', network: '10.0.0.1' });
    assert.equal(result.status, 'unlocked', JSON.stringify(result));
    const decomposed = 'cafe\u0301 au lait';
    await context.login.setPassword('grove', decomposed.normalize('NFC'));
    assert.equal((await context.login.unlock('grove', ORIGIN, { password: decomposed, carrier: 'device', label: 'TV', network: '10.0.0.2' })).status, 'unlocked');
  });

  it('the sign-in page says a sign-out failed when the server did not sign the device out', async () => {
    const { PAGE_SCRIPT } = await import('../dist/household-login-page.js');
    assert.equal(typeof PAGE_SCRIPT, 'string', 'PAGE_SCRIPT is exported');
    for (const [status, expected] of [[500, /did not work/i], [503, /could not save|did not work/i], [200, /signed out/i]]) {
      const elements = new Map();
      const element = (id) => {
        if (!elements.has(id)) {
          const listeners = {};
          elements.set(id, { id, hidden: false, disabled: false, textContent: '', value: '', href: '', listeners, addEventListener: (type, listener) => { listeners[type] = listener; }, setAttribute() {}, removeAttribute() {}, focus() {}, select() {} });
        }
        return elements.get(id);
      };
      let statusCalls = 0;
      const fetch = async (url) => {
        if (url.endsWith('/status')) {
          statusCalls += 1;
          const unlocked = statusCalls === 1 || status !== 200;
          return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ required: true, available: true, unlocked, device: unlocked ? { label: 'Browser', createdAt: '2026-12-01T00:00:00.000Z' } : null }) };
        }
        return { ok: status === 200, status, headers: { get: () => null }, json: async () => (status === 200 ? { status: 'signed_out' } : { error: status === 503 ? 'sign_out_not_saved' : 'internal' }) };
      };
      const context = vm.createContext({ document: { getElementById: element }, location: { search: '', replace() {} }, fetch, URLSearchParams, Promise, Number, Date, isNaN, encodeURIComponent, decodeURIComponent });
      vm.runInContext(PAGE_SCRIPT, context);
      await delay(10);
      element('sign-out').listeners.click();
      await delay(20);
      assert.match(element('status').textContent, expected, `HTTP ${status}: "${element('status').textContent}"`);
    }
  });
});
