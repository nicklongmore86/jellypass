// Household sign-in, review round 3: one granting step (#authorize), one path for every change that ends access
// (#endAccess), tokens queued for revocation refused in every mode, the token key's identifier and its explicit reset,
// expiry on an idle gateway, and the state invariants. Every person, token, password and address is synthetic.
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, it } from 'node:test';
import { HouseholdLogin, MAX_WAITING, tokenHash } from '../dist/household-login.js';
import { secretInTarget } from '../dist/household-gateway.js';
import { GrantStore, MAX_LOGIN_TOKENS } from '../dist/store.js';
import { TokenVault } from '../dist/token-vault.js';
import { ADMIN_HOST, ALICE, ANN, BOB, HOST_A, HOST_B, ITEMS, TOKENS, get, startApp, world } from './support/household-app.mjs';
import { makeTempDir } from './support/temp-dir.mjs';

const PASSWORD = 'correct horse battery';
const PASSWORDS = { [ALICE]: 'alice-pass', [ANN]: '', [BOB]: 'bob-pass' };
const ADMIN = { Host: ADMIN_HOST, Authorization: 'Bearer admin-secret' };
const SAME_ORIGIN = { 'Sec-Fetch-Site': 'same-origin' };
const REQUIRED = { error: 'household_sign_in_required' };
const ORIGIN = 'https://jelly-grove.example.test';
const ALIAS = 'watch.example.org';
const ADDRESSES = { grove: { origin: 'https://media.example.com', aliases: [`https://${ALIAS}`] } };
const DAY = 24 * 60 * 60 * 1000;
const appWorld = (extra = {}) => Object.assign(world({ passwords: PASSWORDS }), extra);

function adminCall(app, method, pathname, body) {
  return get(app.adminPort, pathname, {
    ...ADMIN,
    ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(JSON.stringify(body)) }),
  }, { method, body: body === undefined ? undefined : JSON.stringify(body) });
}

function member(app, method, pathname, { host = HOST_A, headers = {}, body } = {}) {
  const text = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  return get(app.port, pathname, {
    Host: host,
    ...(text === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) }),
    ...headers,
  }, { method, body: text });
}

async function unlock(app, { host = HOST_A, headers = {}, password = PASSWORD } = {}) {
  const answer = await member(app, 'POST', '/jellypass/household/v1/unlock', { host, headers: { ...SAME_ORIGIN, ...headers }, body: { password } });
  const setCookie = [answer.headers['set-cookie'] ?? []].flat()[0] ?? '';
  return { answer, cookie: setCookie.split(';', 1)[0] };
}

const mediaBrowser = (fields) => `MediaBrowser ${Object.entries(fields).map(([name, value]) => `${name}="${value}"`).join(', ')}`;
const tokenHeader = (token, deviceId = 'browser-device-1') => ({ Authorization: mediaBrowser({ Client: 'Jellyfin Web', Device: 'Firefox', DeviceId: deviceId, Version: '10.11.0', Token: token }) });

async function signIn(app, name, password, { host = HOST_A, headers = {}, deviceId = 'browser-device-1' } = {}) {
  const answer = await member(app, 'POST', '/Users/AuthenticateByName', {
    host,
    headers: { ...SAME_ORIGIN, Authorization: mediaBrowser({ Client: 'Jellyfin Web', Device: 'Firefox', DeviceId: deviceId, Version: '10.11.0' }), ...headers },
    body: { Username: name, Pw: password },
  });
  return { answer, token: answer.status === 200 ? answer.json().AccessToken : undefined };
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

/** Whether Jellyfin itself (the fake, asked directly) still accepts a token. */
async function worksAtJellyfin(app, token) {
  const answer = await fetch(`${app.jellyfin.url}/Users/Me`, { headers: { Authorization: `MediaBrowser Token="${token}"` } });
  return answer.status === 200;
}

/** Makes every write of the state file fail (EISDIR), and what undoes it. */
async function breakDisk(file) {
  await rename(file, `${file}.at-failure`);
  await mkdir(file);
  await writeFile(path.join(file, 'occupied'), '');
  return { recover: () => rm(file, { recursive: true, force: true }) };
}

/** The live token hashes of a state file. */
function liveTokens(state) {
  return Object.values(state.householdLogins ?? {}).flatMap((login) => Object.values(login.sessions).flatMap((session) => Object.keys(session.tokens)));
}

async function readState(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** A HouseholdLogin over a real state file and key file (see household-login-review.test.mjs). */
async function service(t, options = {}) {
  const dir = await makeTempDir(t, 'jfa-round3-');
  const file = path.join(dir, 'grants.json');
  const keyFile = path.join(dir, 'household-login.key');
  const calls = [];
  const jellyfin = {
    async logout(token) {
      calls.push(['logout', token]);
      return true;
    },
    async tokenWorks() {
      return false;
    },
  };
  const live = [];
  async function open(extra = {}) {
    const store = new GrantStore(file);
    await store.load();
    if (!store.getGroup('grove')) await store.upsertGroup({ id: 'grove', name: 'Grove', userIds: [ALICE, ANN] });
    if (!store.getGroup('mill')) await store.upsertGroup({ id: 'mill', name: 'Mill', userIds: [] });
    const vault = TokenVault.atFile(keyFile);
    const login = new HouseholdLogin({
      store,
      vault,
      jellyfin,
      memberIds: (id) => store.getGroup(id)?.userIds,
      addresses: () => (options.addresses ? options.addresses() : [ORIGIN]),
      scrypt: { N: 1024, r: 8, p: 1, keyLength: 32 },
      unlockFailureDelayMs: 0,
      revokeRetry: { firstMs: 20, maxMs: 40, signOutDelayMs: 0 },
      ...options.login,
      ...extra,
    });
    live.push({ store, login });
    return { store, login, vault };
  }
  t.after(async () => {
    for (const { store, login } of live) {
      await login.close().catch(() => undefined);
      await store.close().catch(() => undefined);
    }
  });
  const first = await open();
  await first.login.start();
  return {
    ...first,
    dir,
    file,
    keyFile,
    calls,
    async restart(context, extra) {
      await context.login.close().catch(() => undefined);
      await context.store.close().catch(() => undefined);
      const next = await open(extra);
      await next.login.start();
      return next;
    },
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

// ---------------------------------------------------------------------------------------------------------------------

describe('round 3, 1: the token key is never replaced unasked', { timeout: 60_000 }, () => {
  it('records the key identifier with the state; a missing, unreadable, damaged or different key file is kept as it is and reported, and the original key works again once back', async (t) => {
    for (const fault of ['missing', 'unreadable', 'malformed', 'mismatch']) {
      const context = await service(t);
      await turnOnService(context);
      const device = await unlockService(context);
      assert.equal(await context.login.recordToken('grove', device.session.id, { token: `key-${fault}-token`, userId: ALICE, deviceId: 'tv' }), true);
      const state = JSON.parse(await readFile(context.file, 'utf8'));
      assert.match(state.householdLoginKeyId, /^[0-9a-f]{32}$/, 'the key identifier is in the state');
      assert.ok(!JSON.stringify(state).includes((await readFile(context.keyFile, 'utf8')).trim()), 'never the key itself');
      const original = await readFile(context.keyFile);
      await context.login.close();
      if (fault === 'missing') await rm(context.keyFile);
      if (fault === 'unreadable') {
        await rm(context.keyFile);
        await mkdir(context.keyFile);
      }
      if (fault === 'malformed') await writeFile(context.keyFile, 'not a key\n', { mode: 0o600 });
      if (fault === 'mismatch') await writeFile(context.keyFile, `${randomBytes(32).toString('base64')}\n`, { mode: 0o600 });
      const before = fault === 'missing' ? undefined : await lstat(context.keyFile).then((info) => info.isFile() ? readFile(context.keyFile) : 'directory');
      const restarted = await context.restart(context);
      const status = await restarted.login.tokenKey();
      assert.deepEqual([status.available, status.fault, status.resettable], [false, fault, true], fault);
      assert.equal(restarted.login.view('grove').tokenKey.fault, fault, 'shown to the administrator');
      // Nothing created or replaced in its place, and the state untouched.
      if (fault === 'missing') await assert.rejects(stat(context.keyFile), /ENOENT/, 'no new key created');
      else assert.deepEqual(await lstat(context.keyFile).then((info) => info.isFile() ? readFile(context.keyFile) : 'directory'), before, `${fault}: the key file is left as it is`);
      assert.equal(JSON.parse(await readFile(context.file, 'utf8')).householdLoginKeyId, state.householdLoginKeyId, 'the recorded identifier is kept');
      // Refused before Jellyfin is asked, for the household that requires household sign-in only.
      assert.equal(await restarted.login.signInAvailable(restarted.login.begin('grove', ORIGIN)), false);
      assert.equal(await restarted.login.signInAvailable(restarted.login.begin('mill', ORIGIN)), true, 'a household with the switch off is unaffected');
      assert.equal((await restarted.login.unlock('grove', ORIGIN, { password: PASSWORD, carrier: 'device', label: 'x', network: '10.9.0.1' })).status, 'unavailable');
      // The original key comes back: it works at once, and what was queued meanwhile is sent.
      await restarted.login.endSession('grove', device.session.id, 'admin_sign_out').catch(() => undefined);
      await until(() => restarted.store.getLoginRevocations().some((entry) => entry.failed === 'key_unavailable'), 'kept, could not revoke');
      assert.equal(logouts(context.calls, `key-${fault}-token`), 0);
      await rm(context.keyFile, { recursive: true, force: true });
      await writeFile(context.keyFile, original, { mode: 0o600 });
      assert.equal((await restarted.login.tokenKey()).available, true, `${fault}: back`);
      await restarted.login.retryRevocations();
      await until(() => logouts(context.calls, `key-${fault}-token`) === 1, 'revoked once the key is back');
    }
  });

  it('refuses a sign-in before Jellyfin is asked while the key is missing, and leaves a household with the switch off alone', async (t) => {
    const first = await startApp(t, appWorld(), { app: false });
    await adminCall(first, 'PUT', '/v1/groups/grove/household-login/password', { password: PASSWORD });
    await adminCall(first, 'PUT', '/v1/groups/grove/household-login', { required: true });
    const { cookie } = await unlock(first);
    assert.ok((await signIn(first, 'Alice', 'alice-pass', { headers: { Cookie: cookie } })).token);
    const state = JSON.parse(await readFile(first.stateFile, 'utf8'));
    // The same state on another start, without its key file.
    const app = await startApp(t, appWorld(), { app: false, stateFile: state });
    const keyFile = path.join(path.dirname(app.stateFile), 'household-login.key');
    const summary = (await adminCall(app, 'GET', '/v1/household-login')).json();
    assert.deepEqual([summary.tokenKeyAvailable, summary.tokenKey.fault, summary.tokenKey.resettable], [false, 'missing', true]);
    await assert.rejects(stat(keyFile), /ENOENT/, 'no key created');
    const unlocked = await unlock(app);
    assert.deepEqual([unlocked.answer.status, unlocked.answer.json()], [503, { error: 'household_sign_in_unavailable' }]);
    const asked = app.jellyfin.requests.length;
    const refusedSignIn = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    assert.deepEqual([refusedSignIn.answer.status, refusedSignIn.answer.json()], [503, { error: 'household_sign_in_unavailable' }]);
    assert.equal(app.jellyfin.requests.slice(asked).some((request) => request.pathname.toLowerCase() === '/users/authenticatebyname'), false, 'Jellyfin never asked');
    const bob = await signIn(app, 'Bob', 'bob-pass', { host: HOST_B });
    assert.equal(bob.answer.status, 200, `another household, switch off: signed in as on main (${bob.answer.text})`);
    assert.equal((await member(app, 'GET', '/Users/Me', { host: HOST_B, headers: tokenHeader(bob.token) })).status, 200);
    const turnOnMill = await adminCall(app, 'PUT', '/v1/groups/mill/household-login/password', { password: PASSWORD });
    assert.equal(turnOnMill.status, 200);
    assert.deepEqual((await adminCall(app, 'PUT', '/v1/groups/mill/household-login', { required: true })).json().code, 'token_key_unavailable', 'no household turns it on without a key');
  });

  it('the administrator\'s reset ends every device session, lists the logins it could not revoke, and creates a new key; refused while the key works', async (t) => {
    const first = await startApp(t, appWorld(), { app: false });
    await adminCall(first, 'PUT', '/v1/groups/grove/household-login/password', { password: PASSWORD });
    await adminCall(first, 'PUT', '/v1/groups/grove/household-login', { required: true });
    assert.deepEqual((await adminCall(first, 'POST', '/v1/household-login/token-key/reset', { endAllDeviceSessions: true })).json().code, 'token_key_not_lost');
    const { cookie } = await unlock(first);
    const { token } = await signIn(first, 'Alice', 'alice-pass', { headers: { Cookie: cookie }, deviceId: 'living-room-browser' });
    const state = JSON.parse(await readFile(first.stateFile, 'utf8'));
    const app = await startApp(t, appWorld(), { app: false, stateFile: state });
    assert.equal((await adminCall(app, 'POST', '/v1/household-login/token-key/reset', {})).status, 400, 'only on purpose');
    const reset = await adminCall(app, 'POST', '/v1/household-login/token-key/reset', { endAllDeviceSessions: true });
    assert.equal(reset.status, 200, reset.text);
    assert.deepEqual(reset.json().notRevoked.map(({ householdId, userId, deviceId }) => ({ householdId, userId, deviceId })), [{ householdId: 'grove', userId: ALICE, deviceId: 'living-room-browser' }]);
    assert.ok(!reset.text.includes(token), 'never the token');
    assert.equal(reset.json().tokenKey.available, true);
    assert.equal((await adminCall(app, 'GET', '/v1/groups/grove/household-login')).json().devices.length, 0, 'every device session ended');
    const keyFile = path.join(path.dirname(app.stateFile), 'household-login.key');
    assert.equal((await stat(keyFile)).mode & 0o777, 0o600, 'a new key file, 0600');
    assert.equal(JSON.parse(await readFile(app.stateFile, 'utf8')).householdLoginKeyId.length, 32, 'its identifier recorded');
    // The token it could not revoke stays refused on the household address, switch on or off, until dismissed.
    assert.equal((await member(app, 'GET', '/Users/Me', { headers: tokenHeader(token) })).status, 401);
    await adminCall(app, 'PUT', '/v1/groups/grove/household-login', { required: false });
    assert.equal((await member(app, 'GET', '/Users/Me', { headers: tokenHeader(token) })).status, 401, 'refused with the switch off too');
    assert.deepEqual((await adminCall(app, 'GET', '/v1/household-login')).json().revocations, { pending: 1, failed: 1 });
  });

  it('publishes a new key atomically (0600, no temporary file left), narrows a wider key file to 0600, and refuses a link', async (t) => {
    const dir = await makeTempDir(t, 'jfa-round3-key-');
    const file = path.join(dir, 'household-login.key');
    const vault = TokenVault.atFile(file);
    assert.equal(await vault.load(undefined, undefined), 'created');
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(dir), ['household-login.key'], 'no temporary file left');
    const id = vault.id;
    await chmod(file, 0o644);
    const again = TokenVault.atFile(file);
    assert.equal(await again.load(id, undefined), 'loaded');
    assert.equal((await stat(file)).mode & 0o777, 0o600, 'narrowed to 0600');
    const linked = path.join(dir, 'linked.key');
    await symlink(file, linked);
    const viaLink = TokenVault.atFile(linked);
    assert.equal(await viaLink.load(id, undefined), 'faulted');
    assert.equal(viaLink.fault.kind, 'unreadable');
  });

  it('a sealed token moved to another entry (another token hash or household) cannot be unsealed, so it is never sent', async (t) => {
    const vault = TokenVault.ephemeral();
    const sealed = vault.seal('grove', tokenHash('moved-token-a'), 'moved-token-a');
    assert.equal(vault.unseal('grove', tokenHash('moved-token-a'), sealed), 'moved-token-a');
    assert.equal(vault.unseal('grove', tokenHash('moved-token-b'), sealed), undefined, 'another token hash');
    assert.equal(vault.unseal('mill', tokenHash('moved-token-a'), sealed), undefined, 'another household');
    // In the queue: two entries with their sealed copies swapped are kept, failed, and neither token is sent.
    const context = await service(t);
    await turnOnService(context);
    const device = await unlockService(context);
    await context.login.recordToken('grove', device.session.id, { token: 'moved-token-a', userId: ALICE, deviceId: 'a' });
    await context.login.recordToken('grove', device.session.id, { token: 'moved-token-b', userId: ANN, deviceId: 'b' });
    await context.login.close();
    const state = JSON.parse(await readFile(context.file, 'utf8'));
    const tokens = state.householdLogins.grove.sessions[device.session.id].tokens;
    const [a, b] = [tokens[tokenHash('moved-token-a')], tokens[tokenHash('moved-token-b')]];
    [a.sealed, b.sealed] = [b.sealed, a.sealed];
    await writeFile(context.file, JSON.stringify(state));
    const restarted = await context.restart(context);
    await restarted.login.endSession('grove', device.session.id, 'admin_sign_out');
    await until(() => restarted.store.getLoginRevocations().filter((entry) => entry.failed).length === 2, 'both kept, failed');
    assert.equal(context.calls.length, 0, 'nothing sent to Jellyfin');
  });
});

describe('round 3, 3: attempts across off and on, and across an address removed and given back', { timeout: 60_000 }, () => {
  it('refuses an unlock begun before an address was removed and given back, and before the switch went off and on', async (t) => {
    let addresses = [ORIGIN];
    const context = await service(t, { addresses: () => addresses });
    await turnOnService(context);
    const pending = context.login.unlock('grove', ORIGIN, { password: PASSWORD, carrier: 'device', label: 'TV', network: '10.1.0.1' });
    // The address change is told by the store, as the admin API makes it (GrantStore.setHouseholdAddresses).
    await context.login.accessChanged(async () => { addresses = []; await context.store.setHouseholdAddresses('grove', { origin: 'https://elsewhere.example.test', aliases: [] }); });
    await context.login.accessChanged(async () => { addresses = [ORIGIN]; await context.store.setHouseholdAddresses('grove', undefined); });
    assert.deepEqual(await pending, { status: 'changed' }, 'the address is back, the attempt is not');
    const second = context.login.unlock('grove', ORIGIN, { password: PASSWORD, carrier: 'device', label: 'TV', network: '10.1.0.2' });
    await context.login.setRequired('grove', false);
    await context.login.setRequired('grove', true);
    assert.deepEqual(await second, { status: 'changed' });
    assert.equal(context.login.view('grove').devices.length, 0);
  });

  it('refuses a profile sign-in begun before the switch went off and on again, revoking its token', async (t) => {
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    let arrived;
    const reached = new Promise((resolve) => { arrived = resolve; });
    const state = appWorld();
    const app = await startApp(t, state, { app: false });
    await adminCall(app, 'PUT', '/v1/groups/grove/household-login/password', { password: PASSWORD });
    await adminCall(app, 'PUT', '/v1/groups/grove/household-login', { required: true });
    const { cookie } = await unlock(app);
    let minted;
    state.holdSignIn = (token) => { minted = token; arrived(); return held; };
    const pending = signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    await reached;
    state.holdSignIn = undefined;
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/household-login', { required: false })).status, 200);
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/household-login', { required: true })).status, 200);
    release();
    const { answer } = await pending;
    assert.deepEqual([answer.status, answer.json()], [401, REQUIRED]);
    assert.ok(!answer.text.includes(minted), 'never handed out');
    await until(async () => !await worksAtJellyfin(app, minted), 'revoked at Jellyfin');
  });
});

describe('round 3, 4: switching modes', { timeout: 60_000 }, () => {
  it('on to off: a recorded token is refused on the household address until Jellyfin confirmed it signed it out', async (t) => {
    let releaseLogout;
    const logoutHeld = new Promise((resolve) => { releaseLogout = resolve; });
    const state = appWorld();
    const app = await startApp(t, state, { app: false, householdLoginOptions: { revokeRetry: { firstMs: 20, maxMs: 40, signOutDelayMs: 0 } } });
    await adminCall(app, 'PUT', '/v1/groups/grove/household-login/password', { password: PASSWORD });
    await adminCall(app, 'PUT', '/v1/groups/grove/household-login', { required: true });
    const { cookie } = await unlock(app);
    const { token } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    state.holdLogout = () => logoutHeld;
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/household-login', { required: false })).status, 200);
    await until(() => app.jellyfin.requests.some((request) => request.pathname.toLowerCase() === '/sessions/logout'), 'revocation sent (and held)');
    assert.equal(await worksAtJellyfin(app, token), true, 'Jellyfin still accepts it while it answers');
    const meanwhile = await member(app, 'GET', '/Users/Me', { headers: tokenHeader(token) });
    assert.equal(meanwhile.status, 401, 'the gateway refuses it itself, switch off');
    releaseLogout();
    await until(async () => (await adminCall(app, 'GET', '/v1/household-login')).json().revocations.pending === 0, 'confirmed');
    assert.equal(await worksAtJellyfin(app, token), false);
  });

  it('off to on: open WebSockets and HTTP streams let in without household sign-in are closed', async (t) => {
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
    await adminCall(app, 'PUT', '/v1/groups/grove/household-login/password', { password: PASSWORD });
    const socket = await openSocket(app, '/socket', tokenHeader(TOKENS[ALICE]));
    assert.match(socket.answer, /^HTTP\/1\.1 101 /);
    const stream = await new Promise((resolve, reject) => {
      const request = httpRequest({ hostname: '127.0.0.1', port: app.port, path: `/Videos/${ITEMS.ownMovie}/stream?static=true&api_key=${TOKENS[ALICE]}`, headers: { Host: HOST_A } }, (response) => {
        const closed = new Promise((done) => { response.once('close', done); response.once('error', done); request.once('error', done); });
        response.once('data', () => resolve({ status: response.statusCode, closed }));
      });
      request.once('error', reject);
      request.end();
    });
    assert.equal(stream.status, 200);
    const other = await openSocket(app, '/socket', { Authorization: `MediaBrowser Token="${TOKENS[BOB]}"` }, HOST_B);
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/household-login', { required: true })).status, 200);
    await Promise.race([Promise.all([socket.closed, stream.closed]), delay(3000).then(() => { throw new Error('connections still open'); })]);
    // Another household's connection, whose switch did not change, stays open.
    await delay(100);
    assert.equal(other.socket.destroyed, false, 'another household is unaffected');
    other.socket.destroy();
  });
});

describe('round 3, 5: expiry on an idle gateway', { timeout: 60_000 }, () => {
  it('ends an expired session with no request: its connections close and its tokens are revoked; a clock moved forward is noticed, and a restart does the same', async (t) => {
    let offset = 0;
    const now = () => Date.now() + offset;
    const context = await service(t, { login: { now, maintenanceMs: 50 } });
    await turnOnService(context);
    const device = await unlockService(context);
    await context.login.recordToken('grove', device.session.id, { token: 'expiring-token', userId: ALICE, deviceId: 'tv' });
    let closed = false;
    context.login.track({ householdId: 'grove', origin: ORIGIN, sessionId: device.session.id, tokens: [tokenHash('expiring-token')], required: true }, () => { closed = true; });
    await delay(150);
    assert.equal(closed, false, 'a session months from its expiry is not ended early (no timer overflow)');
    offset += 91 * DAY;
    await until(() => closed, 'its connection closed, no request made');
    await until(() => logouts(context.calls, 'expiring-token') === 1, 'its token revoked at Jellyfin');
    assert.equal(context.login.view('grove').devices.length, 0);
    // Across a restart: a session that expired while JellyPass was stopped ends at start.
    const second = await unlockService(context, '10.0.0.2');
    await context.login.recordToken('grove', second.session.id, { token: 'expired-while-stopped', userId: ALICE, deviceId: 'tv2' });
    offset += 91 * DAY;
    const restarted = await context.restart(context, { now, maintenanceMs: 50 });
    await until(() => logouts(context.calls, 'expired-while-stopped') === 1, 'revoked after the restart');
    assert.equal(restarted.login.view('grove').devices.length, 0);
  });
});

describe('round 3: known devices, state invariants, secrets in URLs, the waiting places, exact refusals', { timeout: 60_000 }, () => {
  it('a known device\'s head start is one shared limit counted when unlocks begin, and its removal is saved even after a failed write', async (t) => {
    const context = await service(t, { login: { unlockDelayStepMs: 1500, unlockDelayMaxMs: 1500 } });
    await turnOnService(context);
    const device = await unlockService(context, '10.1.1.0');
    await context.login.setPassword('grove', PASSWORD);
    for (let index = 0; index < 5; index += 1) await context.login.unlock('grove', ORIGIN, { password: 'wrong guess here', carrier: 'device', label: 'x', network: `198.51.${index}.0` });
    const file = context.file;
    const disk = await breakDisk(file);
    const started = performance.now();
    const times = await Promise.all(Array.from({ length: 6 }, (_, index) => context.login.unlock('grove', ORIGIN, { password: 'another wrong one', carrier: 'device', label: 'x', network: `10.9.${index}.0`, secrets: [device.secret] })
      .then(() => performance.now() - started)));
    assert.equal(times.filter((ms) => ms < 1000).length, 3, `at most three unlocks in flight at once skip the wait: ${times.map(Math.round)}`);
    await disk.recover();
    await until(async () => (await readState(file))?.householdLogins?.grove && (await readState(file)).householdLogins.grove.knownDevices === undefined, 'no longer known, on disk', 10_000);
  });

  it('the loader and the writer refuse the same invalid states: a last use after expiry, an expiry too far from the last use, more tokens than the limit', async (t) => {
    const dir = await makeTempDir(t, 'jfa-round3-state-');
    const sealed = `v1.${Buffer.alloc(12).toString('base64url')}.${Buffer.alloc(20, 3).toString('base64url')}.${Buffer.alloc(16, 4).toString('base64url')}`;
    const password = { algorithm: 'scrypt', N: 1024, r: 8, p: 1, keyLength: 32, salt: Buffer.alloc(16, 1).toString('base64'), hash: Buffer.alloc(32, 2).toString('base64') };
    const hex = (n, width = 64) => n.toString(16).padStart(width, '0');
    const session = (overrides = {}, tokens = {}) => ({ secretHash: hex(1), carrier: 'cookie', label: 'Browser', origin: ORIGIN, createdAt: '2026-12-01T00:00:00.000Z', lastSeenAt: '2026-12-01T00:00:00.000Z', expiresAt: '2027-03-01T00:00:00.000Z', tokens, ...overrides });
    const base = { version: 10, grants: {}, groups: { grove: { id: 'grove', name: 'Grove', userIds: [ALICE], appEnabled: true, tvAddonEnabled: false } }, catalog: { items: {} }, passwordlessUserIds: [], handledRequestIds: [] };
    const bad = {
      'last use after expiry': session({ lastSeenAt: '2027-03-02T00:00:00.000Z', expiresAt: '2027-03-01T00:00:00.000Z' }),
      'expiry more than the idle time after the last use': session({ expiresAt: '2027-12-01T00:00:00.000Z' }),
    };
    for (const [name, value] of Object.entries(bad)) {
      const file = path.join(dir, `${name.replaceAll(' ', '-')}.json`);
      await writeFile(file, JSON.stringify({ ...base, householdLogins: { grove: { required: false, password, sessions: { [hex(1, 32)]: value } } } }));
      await assert.rejects(new GrantStore(file).load(), /householdLogins/, `loader: ${name}`);
      const store = new GrantStore(path.join(dir, `${name.replaceAll(' ', '-')}-writer.json`));
      await store.load();
      await store.upsertGroup({ id: 'grove', name: 'Grove', userIds: [ALICE] });
      await assert.rejects(store.setHouseholdLogin('grove', { required: false, password, sessions: { [hex(1, 32)]: value } }), /invalid/, `writer: ${name}`);
      await store.close();
    }
    const queue = (count, from = 0) => Array.from({ length: count }, (_, index) => ({ tokenHash: hex(from + index + 10_000_000), householdId: 'grove', since: '2026-12-01T00:00:00.000Z', attempts: 0, nextAt: '2026-12-01T00:00:00.000Z', sealed }));
    const over = path.join(dir, 'over.json');
    await writeFile(over, JSON.stringify({ ...base, householdLoginRevocations: queue(MAX_LOGIN_TOKENS + 1) }));
    await assert.rejects(new GrantStore(over).load(), /householdLoginRevocations|householdLogins/, 'more tokens than the limit');
    // A household with its tokens deleted when the queue is nearly full: they always fit, and the file loads again.
    const sessions = Object.fromEntries(Array.from({ length: 50 }, (_, index) => [hex(index + 1, 32), session({ secretHash: hex(index + 1) }, Object.fromEntries(Array.from({ length: 16 }, (__, slot) => [hex(index * 16 + slot + 1), { userId: ALICE, deviceId: 'd', mintedAt: '2026-12-01T00:00:00.000Z', sealed }])))]));
    const full = path.join(dir, 'full.json');
    await writeFile(full, JSON.stringify({ ...base, householdLogins: { grove: { required: false, password, sessions } }, householdLoginRevocations: queue(MAX_LOGIN_TOKENS - 800) }));
    const store = new GrantStore(full);
    await store.load();
    await store.deleteGroup('grove', 'release');
    await store.close();
    const reloaded = new GrantStore(full);
    await reloaded.load();
    assert.equal(reloaded.getLoginRevocations().length, MAX_LOGIN_TOKENS);
    await reloaded.close();
  });

  it('refuses a device secret in the URL with the switch off, also around malformed or repeated percent escapes', async (t) => {
    const secret = `jpd_${'B'.repeat(43)}`;
    assert.equal(secretInTarget(`/Items?bad=%E0%A4%A&x=${secret}`), true, 'a malformed escape elsewhere');
    assert.equal(secretInTarget(`/Items?x=jpd%5F${'B'.repeat(43)}&bad=%ZZ`), true, 'an escaped underscore and a broken escape');
    assert.equal(secretInTarget(`/Items?x=jpd%255F${'B'.repeat(43)}`), true, 'escaped twice');
    assert.equal(secretInTarget('/Items?x=%E0%A4%A'), false);
    const app = await startApp(t, appWorld(), { app: false });
    for (const target of [`/Users/Me?bad=%E0%A4%A&x=${secret}`, `/web/index.html?x=jpd%5F${'B'.repeat(43)}`]) {
      const answer = await member(app, 'GET', target, { headers: tokenHeader(TOKENS[ALICE]) });
      assert.deepEqual([answer.status, answer.json()], [400, { error: 'device_secret_in_url' }], target);
    }
  });

  it('fills all 256 waiting places: a newcomer still gets one and the oldest waiter gives way', async (t) => {
    const context = await service(t, { login: { unlockDelayStepMs: 2000, unlockDelayMaxMs: 2000 } });
    await turnOnService(context);
    for (let index = 0; index < 5; index += 1) await context.login.unlock('grove', ORIGIN, { password: 'wrong guess here', carrier: 'device', label: 'x', network: `198.51.${index}.0` });
    assert.equal(MAX_WAITING, 256);
    const waiting = Array.from({ length: MAX_WAITING }, (_, index) => context.login.unlock('grove', ORIGIN, { password: 'wrong guess here', carrier: 'device', label: 'x', network: `203.${Math.floor(index / 250)}.${index % 250}.0` }));
    await delay(30);
    const started = performance.now();
    const newcomer = context.login.unlock('grove', ORIGIN, { password: PASSWORD, carrier: 'device', label: 'New phone', network: '192.0.2.0' });
    const oldest = await waiting[0];
    assert.equal(oldest.status, 'limited', 'the oldest waiter gave way');
    assert.ok(performance.now() - started < 500, 'at once');
    assert.equal((await newcomer).status, 'unlocked', 'the newcomer was checked');
    const outcomes = await Promise.all(waiting.slice(1));
    assert.equal(outcomes.filter((outcome) => outcome.status === 'limited').length, 0, 'only the oldest gave way');
  });

  it('answers two distinct tokens on a WebSocket with exactly 401 household_sign_in_required', async (t) => {
    const app = await startApp(t, appWorld({ acceptWebSockets: true }), { app: false });
    await adminCall(app, 'PUT', '/v1/groups/grove/household-login/password', { password: PASSWORD });
    await adminCall(app, 'PUT', '/v1/groups/grove/household-login', { required: true });
    const { cookie } = await unlock(app);
    const alice = (await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } })).token;
    const ann = (await signIn(app, 'Ann', '', { headers: { Cookie: cookie } })).token;
    const socket = await openSocket(app, `/socket?api_key=${alice}&ApiKey=${ann}`);
    await socket.closed;
    const [head, body] = socket.answer.split('\r\n\r\n');
    assert.equal(head.split('\r\n')[0], 'HTTP/1.1 401 Unauthorized');
    assert.deepEqual(JSON.parse(body), REQUIRED);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Every change that ends access, crossed with how its write goes (saved; failed, then recovered; saved, then a restart),
// each with an idle connection, a profile sign-in in flight and an unlock in flight: each is refused, closed and revoked
// at Jellyfin as the change requires.

const MUTATIONS = {
  device_sign_out: { endsDevice: true, unlock: 'unlocked', run: (app, probe) => member(app, 'POST', '/jellypass/household/v1/sign-out', { host: ALIAS, headers: { Cookie: probe.cookie, ...SAME_ORIGIN }, body: {} }), notSaved: 'sign_out_not_saved' },
  sign_out_all: { endsDevice: true, unlock: 'refused', run: (app) => adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices') },
  password_change: { endsDevice: true, unlock: 'refused', run: (app) => adminCall(app, 'PUT', '/v1/groups/grove/household-login/password', { password: 'a different household password' }) },
  switch_off: { endsDevice: false, unlock: 'refused', run: (app) => adminCall(app, 'PUT', '/v1/groups/grove/household-login', { required: false }) },
  switch_on: { endsDevice: false, unlock: 'refused', startsOff: true, run: (app) => adminCall(app, 'PUT', '/v1/groups/grove/household-login', { required: true }) },
  member_removed: { endsDevice: false, unlock: 'unlocked', run: (app) => adminCall(app, 'PUT', '/v1/groups/grove', { name: 'Grove', userIds: [] }) },
  group_deleted: { endsDevice: true, unlock: 'refused', run: (app) => adminCall(app, 'DELETE', '/v1/groups/grove?titles=release') },
  address_removed: { endsDevice: true, unlock: 'refused', run: (app) => adminCall(app, 'PUT', '/v1/groups/grove/addresses', { origin: ADDRESSES.grove.origin, aliases: [] }) },
  expired: { endsDevice: true, unlock: 'unlocked', run: async (app, probe) => { probe.clock.offset += 401 * DAY; return undefined; } },
};

async function crossCase(t, name, mode) {
  const mutation = MUTATIONS[name];
  const clock = { offset: 0 };
  const state = appWorld({ acceptWebSockets: true });
  const options = {
    app: false,
    trustedProxies: ['127.0.0.1'],
    addresses: ADDRESSES,
    householdLoginOptions: { unlockDelayStepMs: 600, unlockDelayMaxMs: 600, revokeRetry: { firstMs: 20, maxMs: 40, signOutDelayMs: 0 }, now: () => Date.now() + clock.offset, maintenanceMs: 50 },
  };
  const app = await startApp(t, state, options);
  const label = `${name} / ${mode}`;
  assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/household-login/password', { password: PASSWORD })).status, 200);
  if (!mutation.startsOff) assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/household-login', { required: true })).status, 200);
  // The device: unlocked on the alias, a profile signed in on it (switch on), its WebSocket open and idle.
  const device = await unlock(app, { host: ALIAS, headers: { 'X-Forwarded-For': '10.0.0.1' } });
  assert.equal(device.answer.status, 200, `${label}: unlock ${device.answer.text}`);
  const probe = { cookie: device.cookie, clock };
  const idleToken = mutation.startsOff ? TOKENS[ALICE] : (await signIn(app, 'Alice', 'alice-pass', { host: ALIAS, headers: { Cookie: device.cookie } })).token;
  assert.ok(idleToken, `${label}: signed in`);
  const socket = await openSocket(app, '/socket', tokenHeader(idleToken), ALIAS);
  assert.match(socket.answer, /^HTTP\/1\.1 101 /, `${label}: socket`);
  // Unlocks from unknown networks wait: five failures from other networks first.
  for (let index = 0; index < 5; index += 1) await unlock(app, { password: 'not the password', headers: { 'X-Forwarded-For': `198.51.100.${index + 1}` } });
  // A profile sign-in in flight (held at Jellyfin with its token already minted) and an unlock in flight (waiting).
  let releaseSignIn;
  const signInHeld = new Promise((resolve) => { releaseSignIn = resolve; });
  let reached;
  const signInReached = new Promise((resolve) => { reached = resolve; });
  let inflightToken;
  state.holdSignIn = (token) => { inflightToken = token; reached(); return signInHeld; };
  const signingIn = signIn(app, 'Ann', '', { host: ALIAS, headers: mutation.startsOff ? {} : { Cookie: device.cookie }, deviceId: 'browser-device-2' });
  await signInReached;
  state.holdSignIn = undefined;
  const unlocking = unlock(app, { headers: { 'X-Forwarded-For': '203.0.113.50' } });
  await delay(100);
  const disk = mode === 'save fails' ? await breakDisk(app.stateFile) : undefined;
  const answer = await mutation.run(app, probe);
  releaseSignIn();
  if (answer) {
    if (disk) {
      assert.equal(answer.status, 503, `${label}: ${answer.text}`);
      if (mutation.notSaved) assert.deepEqual(answer.json(), { error: mutation.notSaved }, label);
      else {
        const body = answer.json();
        assert.deepEqual([body.code, body.saved], ['not_saved', false], `${label}: ${answer.text}`);
        assert.equal(body.revokedAtJellyfin, body.tokens, `${label}: every token ended was signed out at Jellyfin before the answer`);
      }
    } else assert.equal(answer.status, 200, `${label}: ${answer.text}`);
  }
  // The idle connection closes, its token is refused on the household address and (if it was recorded) revoked.
  await Promise.race([socket.closed, delay(3000).then(() => { throw new Error(`${label}: idle socket still open`); })]);
  // Once the household or the alias is gone the address is not served at all (421); otherwise the token is refused (401).
  const goneStatus = name === 'group_deleted' || name === 'address_removed' ? 421 : 401;
  assert.equal((await member(app, 'GET', '/Users/Me', { host: ALIAS, headers: tokenHeader(idleToken) })).status, goneStatus, `${label}: idle token refused`);
  if (!mutation.startsOff) {
    await until(() => app.jellyfin.logouts.includes(idleToken), `${label}: idle token revoked at Jellyfin`);
    assert.equal(await worksAtJellyfin(app, idleToken), false, `${label}: Jellyfin refuses it`);
  }
  // The sign-in in flight is refused, its token never handed out and revoked at Jellyfin.
  const signedIn = await signingIn;
  assert.equal(signedIn.answer.status, 401, `${label}: in-flight sign-in ${signedIn.answer.status} ${signedIn.answer.text}`);
  assert.ok(!signedIn.answer.text.includes(inflightToken), `${label}: never handed out`);
  await until(async () => !await worksAtJellyfin(app, inflightToken), `${label}: in-flight token revoked at Jellyfin`);
  // The unlock in flight: refused after a change of the whole household or its address, let through otherwise.
  const unlocked = (await unlocking).answer;
  if (mutation.unlock === 'unlocked') assert.equal(unlocked.status, 200, `${label}: in-flight unlock ${unlocked.text}`);
  else assert.notEqual(unlocked.status, 200, `${label}: in-flight unlock ${unlocked.text}`);
  if (disk) {
    await disk.recover();
    await until(async () => {
      const saved = await readState(app.stateFile);
      return saved && !liveTokens(saved).includes(tokenHash(idleToken));
    }, `${label}: saved once the disk works`, 10_000);
  }
  if (mode === 'save ok') return;
  // Started again from what is on disk (and its key): nothing comes back.
  await until(async () => (await adminCall(app, 'GET', '/v1/household-login')).json().revocations.pending === 0, `${label}: revocations done`);
  await delay(50);
  const saved = JSON.parse(await readFile(app.stateFile, 'utf8'));
  assert.ok(!liveTokens(saved).includes(tokenHash(idleToken)) && !liveTokens(saved).includes(tokenHash(inflightToken)), `${label}: no ended token live on disk`);
  const tokenKey = await readFile(path.join(path.dirname(app.stateFile), 'household-login.key'), 'utf8');
  // The addresses come from the saved state alone (not the options), so a removed alias stays removed.
  const { addresses: _addresses, ...restartOptions } = options;
  const restarted = await startApp(t, appWorld({ acceptWebSockets: true }), { ...restartOptions, householdLoginOptions: { ...options.householdLoginOptions, now: Date.now }, stateFile: saved, tokenKey });
  assert.equal((await member(restarted, 'GET', '/Users/Me', { host: ALIAS, headers: tokenHeader(idleToken) })).status, goneStatus, `${label}: refused after the restart`);
  if (mutation.endsDevice) {
    const status = await member(restarted, 'GET', '/jellypass/household/v1/status', { host: ALIAS, headers: { Cookie: device.cookie } });
    if (goneStatus === 421) assert.equal(status.status, 421, `${label}: the address is not served at all`);
    else assert.equal(status.json().unlocked, false, `${label}: the device does not return`);
    assert.equal(Object.keys(restarted.store.getHouseholdLogins().grove?.sessions ?? {}).length, mutation.unlock === 'unlocked' ? 1 : 0, `${label}: only the session of the unlock let through is left`);
  }
}

describe('round 3: every change that ends access × how its write goes × idle connection, sign-in and unlock in flight', { timeout: 600_000 }, () => {
  for (const name of Object.keys(MUTATIONS)) {
    for (const mode of ['save ok', 'save fails', 'restart']) {
      it(`${name}: ${mode}`, (t) => crossCase(t, name, mode));
    }
  }
});
