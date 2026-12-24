// Household sign-in: how access ends (docs/household-access.md, "Household sign-in"). Every change listed in the design
// (members, addresses, the password, the switch, signing every device out, deleting the household) deletes all of the
// household's device sessions and tokens in the same synchronous step, and closes their connections before the state file
// write settles, whether that write is held, fails or succeeds. Every person, password and address here is synthetic.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { ALICE, ANN, CAROL, HOST_A, HOST_B } from './support/household-app.mjs';
import {
  PASSWORD, OTHER_PASSWORD, adminCall, appWorld, controlWrites, holdScrypt, holdSignIns, member, openSocket, refused, setPassword,
  savedPublished, setRequired, signIn, startApp, streaming, tokenHeader, turnOn, unlock, until,
} from './support/household-login.mjs';

const NEW_USER = 'da2a0000da2a0000da2a0000da2a0000';

/** Every change that ends a household's access, as the administrator makes it, on household grove. */
const CAUSES = {
  'a member removed': (app) => adminCall(app, 'PUT', '/v1/groups/grove', { name: 'Grove', userIds: [ALICE] }),
  'a member added': (app) => adminCall(app, 'PUT', '/v1/groups/grove', { name: 'Grove', userIds: [ALICE, ANN, CAROL] }),
  'a person forgotten': (app) => {
    delete app.jellyfin.state.jellyfinUsers[ANN];
    return adminCall(app, 'DELETE', `/v1/people/${ANN}`);
  },
  'an account provisioned into it': (app) => {
    app.jellyfin.state.createdUserId = NEW_USER;
    // With a password: a passwordless account is noted in its own write first.
    return adminCall(app, 'POST', '/v1/users', { username: 'Dana', password: 'dana-pass', groupId: 'grove' });
  },
  'an address added': (app) => adminCall(app, 'PUT', '/v1/groups/grove/addresses', { origin: 'https://films.example.net', aliases: [] }),
  'an alias added': (app) => adminCall(app, 'PUT', '/v1/groups/grove/addresses', { origin: 'https://grove.example.net', aliases: ['https://other.example.net'] }),
  'the password changed': (app) => adminCall(app, 'PUT', '/v1/groups/grove/household-login/password', { password: OTHER_PASSWORD }),
  'the switch turned off': (app) => adminCall(app, 'PUT', '/v1/groups/grove/household-login', { required: false }),
  'every device signed out': (app) => adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices'),
  'the household deleted': (app) => adminCall(app, 'DELETE', '/v1/groups/grove'),
};

/** A protected household grove with a browser unlocked, Alice signed in on it, and her idle WebSocket and active stream. */
async function protectedHousehold(t, extra = {}) {
  const state = appWorld();
  state.acceptWebSockets = true;
  const app = await startApp(t, state, { app: false, addresses: { grove: { origin: 'https://grove.example.net', aliases: [] } }, ...extra });
  await turnOn(app);
  const { cookie } = await unlock(app);
  const { token } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
  assert.ok(token, 'Alice signed in');
  const socket = await openSocket(app, '/socket', tokenHeader(token));
  assert.match(socket.answer, /^HTTP\/1\.1 101/);
  const stream = await streaming(app, tokenHeader(token));
  return { app, cookie, token, socket, stream };
}

describe('household sign-in: every household-wide change ends every device at once', { timeout: 120_000 }, () => {
  for (const [cause, change] of Object.entries(CAUSES)) {
    for (const mode of ['hold', 'fail', 'pass']) {
      it(`${cause}, its write ${mode === 'hold' ? 'held' : mode === 'fail' ? 'failing' : 'succeeding'}: refused and closed before the write settles`, async (t) => {
        const { app, cookie, token, socket, stream } = await protectedHousehold(t);
        // An unlock waiting for its password check, and a profile sign-in waiting for Jellyfin's answer.
        const scrypt = holdScrypt(t);
        const unlocking = unlock(app);
        await until(() => scrypt.started > 0, 'the unlock to hash');
        // Only that one is held: the administrator's own password hash (a password change) is not.
        scrypt.hold = false;
        const signIns = holdSignIns(app);
        const signingIn = signIn(app, 'Ann', '', { headers: { Cookie: cookie } }).then((outcome) => outcome.answer, (error) => error);
        await until(() => signIns.held > 0, 'the sign-in to reach Jellyfin');
        const writes = controlWrites(t, app.stateFile);
        writes.mode = mode;
        const changed = change(app);
        // Before the write settles (a held write never does, until released).
        await until(() => socket.isClosed && stream.isClosed, 'the WebSocket and the stream to close');
        // Turned off, the address follows main's rules again (a documented limit); deleted, it is no household's.
        if (cause !== 'the household deleted' && cause !== 'the switch turned off') refused(await member(app, 'GET', '/Users/Me', { headers: tokenHeader(token) }), 'the token');
        // (A deleted household's address is no household's at all: it answers 421.)
        const status = await member(app, 'GET', '/jellypass/household/v1/status', { headers: { Cookie: cookie } });
        assert.notEqual(status.json().unlocked, true, 'the device is signed out');
        scrypt.release();
        assert.equal((await unlocking).answer.status, 409, 'the unlock in flight is refused');
        signIns.release();
        const signedIn = await signingIn;
        assert.ok(signedIn instanceof Error || signedIn.status === 401, 'the sign-in in flight is refused');
        await until(() => app.jellyfin.logouts.some((logged) => logged.startsWith('signin-token-a220')), 'its token to be signed out at Jellyfin');
        if (mode === 'hold') {
          writes.mode = 'pass';
          writes.release();
        }
        const answer = await changed;
        if (mode === 'fail') {
          assert.equal(answer.status, 503, answer.text);
          assert.equal(answer.json().code, 'not_saved');
          // Saved later, by the store's own retry: the ending is never lost.
          writes.mode = 'pass';
        } else {
          assert.ok(answer.status === 200 || answer.status === 201, `${answer.status} ${answer.text}`);
        }
        await until(async () => {
          const saved = JSON.parse(await readFile(app.stateFile, 'utf8'));
          return Object.keys(saved.householdLogins?.grove?.sessions ?? {}).length === 0;
        }, 'the ending to be saved', 10_000);
      });
    }
  }
});

describe('household sign-in: switch-off households', { timeout: 60_000 }, () => {
  it('turning the switch on closes the connections it let in without it, before the write settles', async (t) => {
    const state = appWorld();
    state.acceptWebSockets = true;
    const app = await startApp(t, state, { app: false });
    await setPassword(app);
    const { token } = await signIn(app, 'Alice', 'alice-pass');
    const socket = await openSocket(app, '/socket', tokenHeader(token));
    assert.match(socket.answer, /^HTTP\/1\.1 101/);
    const stream = await streaming(app, tokenHeader(token));
    const writes = controlWrites(t, app.stateFile);
    writes.mode = 'hold';
    const turning = adminCall(app, 'PUT', '/v1/groups/grove/household-login', { required: true });
    await until(() => socket.isClosed && stream.isClosed, 'the legacy connections to close');
    refused(await member(app, 'GET', '/Users/Me', { headers: tokenHeader(token) }), 'a token issued before');
    writes.mode = 'pass';
    writes.release();
    assert.equal((await turning).status, 200);
  });

  it('other changes while the switch is off leave its connections to main\'s rules', async (t) => {
    const state = appWorld();
    state.acceptWebSockets = true;
    const app = await startApp(t, state, { app: false });
    const { token } = await signIn(app, 'Alice', 'alice-pass');
    const socket = await openSocket(app, '/socket', tokenHeader(token));
    const stream = await streaming(app, tokenHeader(token));
    await setPassword(app);
    await setPassword(app, OTHER_PASSWORD);
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove', { name: 'Grove', userIds: [ALICE] })).status, 200);
    await adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(socket.isClosed, false, 'the WebSocket stays open');
    assert.equal(stream.isClosed, false, 'the stream stays open');
    assert.equal((await member(app, 'GET', '/Users/Me', { headers: tokenHeader(token) })).status, 200, 'main\'s rules');
    socket.socket.destroy();
    stream.socket.destroy();
  });

  it('a request the switch-off household let in, still being checked when the switch turns on, never reaches Jellyfin', async (t) => {
    const state = appWorld();
    state.acceptWebSockets = true;
    const app = await startApp(t, state, { app: false });
    await setPassword(app);
    const { token } = await signIn(app, 'Alice', 'alice-pass');
    // Hold the gateway's own membership check (GET /Users/Me with the token) of the next requests.
    const held = [];
    state.holdOwn = (request) => (request.url.startsWith('/Users/Me') ? new Promise((resolve) => held.push(resolve)) : undefined);
    const relayedBefore = app.jellyfin.requests.filter((request) => request.headers['x-forwarded-host']).length;
    const pending = member(app, 'GET', '/Items?Recursive=true', { headers: { ...tokenHeader(token), 'X-Test': 'fresh' } }).catch((error) => error);
    const socketPending = openSocket(app, '/socket', { ...tokenHeader(token), 'X-Test': 'fresh-socket' }).catch((error) => error);
    // One check at Jellyfin for both (the gateway shares a token's lookup).
    await until(() => held.length >= 1, 'the check to be held');
    await new Promise((resolve) => setTimeout(resolve, 50));
    await setRequired(app, true);
    state.holdOwn = undefined;
    for (const resolve of held) resolve();
    const answer = await pending;
    assert.ok(answer instanceof Error || answer.status === 401, 'refused or cut off');
    const socket = await socketPending;
    assert.ok(socket instanceof Error || !/^HTTP\/1\.1 101/.test(socket.answer), 'the upgrade was not relayed');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const relayed = app.jellyfin.requests.filter((request) => request.headers['x-forwarded-host']);
    assert.equal(relayed.length, relayedBefore, 'nothing was relayed to Jellyfin');
    assert.equal(app.jellyfin.webSockets.length, 0);
  });

  it('a sign-in begun with the switch off and finished after it turned on is refused and its token signed out', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await setPassword(app);
    const signIns = holdSignIns(app);
    const signingIn = signIn(app, 'Alice', 'alice-pass').then((outcome) => outcome.answer, (error) => error);
    await until(() => signIns.held > 0, 'the sign-in to reach Jellyfin');
    await setRequired(app, true);
    signIns.release();
    const answer = await signingIn;
    assert.ok(answer instanceof Error || answer.status === 401, 'refused');
    await until(() => app.jellyfin.logouts.length === 1, 'its token signed out');
    const saved = JSON.parse(await readFile(app.stateFile, 'utf8'));
    assert.deepEqual(saved.householdLogins.grove.sessions, {});
  });
});

describe('household sign-in: nothing ended comes back', { timeout: 60_000 }, () => {
  for (const order of ['one after the other', 'at once']) {
    it(`removing then restoring a member, ${order}, with grant reconciliation held, revives nothing`, async (t) => {
      const state = appWorld({ grants: [{ manual: { itemId: '33330000333300003333000033330000', mediaType: 'movie', userIds: [], groupIds: ['grove'] } }] });
      const app = await startApp(t, state, { app: false });
      await turnOn(app);
      const { cookie } = await unlock(app);
      const { token: alice } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
      const { token: ann } = await signIn(app, 'Ann', '', { headers: { Cookie: cookie } });
      // Hold JellyPass's own calls to Jellyfin while the group changes (its reconciliation reads items and users).
      const held = [];
      state.holdOwn = (request) => (request.url.startsWith('/Items') || request.url.startsWith('/Users?') || request.method === 'POST'
        ? new Promise((resolve) => held.push(resolve)) : undefined);
      const removing = adminCall(app, 'PUT', '/v1/groups/grove', { name: 'Grove', userIds: [ALICE] });
      await until(async () => (await member(app, 'GET', '/Users/Me', { headers: tokenHeader(alice) })).status === 401, 'access to end');
      if (order === 'one after the other') {
        state.holdOwn = undefined;
        for (const resolve of held.splice(0)) resolve();
        assert.equal((await removing).status, 200);
      }
      const restoring = adminCall(app, 'PUT', '/v1/groups/grove', { name: 'Grove', userIds: [ALICE, ANN] });
      state.holdOwn = undefined;
      for (const resolve of held.splice(0)) resolve();
      await until(() => held.length === 0, 'held calls');
      assert.equal((await removing).status, 200);
      assert.equal((await restoring).status, 200);
      refused(await member(app, 'GET', '/Users/Me', { headers: tokenHeader(alice) }), 'Alice\'s token');
      refused(await member(app, 'GET', '/Users/Me', { headers: tokenHeader(ann) }), 'Ann\'s token');
      assert.equal((await member(app, 'GET', '/jellypass/household/v1/status', { headers: { Cookie: cookie } })).json().unlocked, false);
    });
  }

  it('removing then restoring an address revives nothing', async (t) => {
    const app = await startApp(t, appWorld(), { app: false, addresses: { grove: { origin: 'https://grove.example.net', aliases: [] } } });
    await turnOn(app);
    const { cookie } = await unlock(app);
    const { token } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    assert.equal((await adminCall(app, 'DELETE', '/v1/groups/grove/addresses')).status, 200);
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/addresses', { origin: 'https://grove.example.net', aliases: [] })).status, 200);
    refused(await member(app, 'GET', '/Users/Me', { headers: tokenHeader(token) }), 'the token');
  });

  it('an edit that leaves members and addresses as they were ends nothing (renames, order, spelling)', async (t) => {
    const app = await startApp(t, appWorld(), { app: false, addresses: { grove: { origin: 'https://grove.example.net', aliases: ['https://a.example.net', 'https://b.example.net'] } } });
    await turnOn(app);
    const { cookie } = await unlock(app);
    const { token } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove', { name: 'Grove renamed', userIds: [ANN.toUpperCase(), ALICE] })).status, 200);
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/addresses', { origin: 'https://GROVE.example.net:443/', aliases: ['https://b.example.net', 'https://a.example.net'] })).status, 200);
    assert.equal((await member(app, 'GET', '/Users/Me', { headers: tokenHeader(token) })).status, 200, 'still signed in');
    // Another household's change ends nothing here either.
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/mill', { name: 'Mill', userIds: [CAROL] })).status, 200);
    assert.equal((await member(app, 'GET', '/Users/Me', { headers: tokenHeader(token) })).status, 200, 'still signed in');
    assert.equal((await member(app, 'GET', '/Users/Me', { host: HOST_B, headers: tokenHeader(token) })).status, 401, 'never on another household');
  });
});

describe('household sign-in: narrow endings and saving', { timeout: 60_000 }, () => {
  it('a profile sign-out ends that token only, before it is relayed, and keeps the device signed in', async (t) => {
    const state = appWorld();
    state.acceptWebSockets = true;
    const app = await startApp(t, state, { app: false });
    await turnOn(app);
    const { cookie } = await unlock(app);
    const { token: alice } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    const { token: ann } = await signIn(app, 'Ann', '', { headers: { Cookie: cookie } });
    const socket = await openSocket(app, '/socket', tokenHeader(alice));
    let refusedWhileRelayed;
    state.holdLogout = async () => { refusedWhileRelayed = (await member(app, 'GET', '/Users/Me', { headers: tokenHeader(alice) })).status; };
    const answer = await member(app, 'POST', '/Sessions/Logout', { headers: tokenHeader(alice) });
    assert.equal(answer.status, 204, answer.text);
    assert.equal(refusedWhileRelayed, 401, 'ended before Jellyfin was asked');
    await socket.closed;
    assert.equal((await member(app, 'GET', '/Users/Me', { headers: tokenHeader(ann) })).status, 200, 'Ann stays signed in');
    assert.equal((await member(app, 'GET', '/jellypass/household/v1/status', { headers: { Cookie: cookie } })).json().unlocked, true);
  });

  it('a device sign-out ends its session and tokens and clears its cookie; another device stays', async (t) => {
    const state = appWorld();
    state.acceptWebSockets = true;
    const app = await startApp(t, state, { app: false });
    await turnOn(app);
    const first = await unlock(app);
    const second = await unlock(app);
    const { token } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: first.cookie } });
    const { token: other } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: second.cookie }, deviceId: 'browser-device-2' });
    const socket = await openSocket(app, '/socket', tokenHeader(token));
    const out = await member(app, 'POST', '/jellypass/household/v1/sign-out', { headers: { Cookie: first.cookie, 'Sec-Fetch-Site': 'same-origin' }, body: {} });
    assert.equal(out.status, 200, out.text);
    assert.match([out.headers['set-cookie']].flat()[0], /Max-Age=0/);
    await socket.closed;
    refused(await member(app, 'GET', '/Users/Me', { headers: tokenHeader(token) }), 'its token');
    assert.equal((await member(app, 'GET', '/Users/Me', { headers: tokenHeader(other, 'browser-device-2') })).status, 200);
  });

  it('an older write that succeeded says nothing about a later ending whose write failed', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    const { cookie } = await unlock(app);
    const { token } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    await savedPublished(app);
    const writes = controlWrites(t, app.stateFile);
    writes.mode = 'hold';
    // An ordinary change whose write is in flight (it holds), then an ending, whose own write fails.
    const ordinary = adminCall(app, 'PUT', '/v1/groups/mill', { name: 'Mill renamed', userIds: [] });
    await until(() => writes.waiting.length === 1, 'the first write to start');
    const ending = adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices');
    await until(async () => (await member(app, 'GET', '/Users/Me', { headers: tokenHeader(token) })).status === 401, 'the ending');
    writes.mode = 'fail';
    writes.release();
    assert.equal((await ordinary).status, 200, 'the first write held the rename only and succeeded');
    const ended = await ending;
    assert.equal(ended.status, 503, ended.text);
    assert.equal(ended.json().code, 'not_saved');
    refused(await member(app, 'GET', '/Users/Me', { headers: tokenHeader(token) }), 'still ended in memory');
    writes.mode = 'pass';
    await until(async () => Object.keys(JSON.parse(await readFile(app.stateFile, 'utf8')).householdLogins.grove.sessions).length === 0, 'the retry to save it', 10_000);
  });

  it('a failed unlock write keeps no session, even after a later write succeeds', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    const writes = controlWrites(t, app.stateFile);
    writes.mode = 'fail';
    const { answer, cookie } = await unlock(app);
    assert.equal(answer.status, 503, answer.text);
    assert.equal(cookie, '');
    writes.mode = 'pass';
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/mill', { name: 'Mill renamed', userIds: [] })).status, 200);
    assert.deepEqual(JSON.parse(await readFile(app.stateFile, 'utf8')).householdLogins.grove.sessions, {});
  });

  it('a sign-in whose token was its only proof is refused if that token is signed out while its record is saved', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    const { cookie } = await unlock(app);
    const { token: parent } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    const writes = controlWrites(t, app.stateFile);
    writes.mode = 'hold';
    // A child profile signed in by a device that holds the parent's token and no cookie.
    const child = signIn(app, 'Ann', '', { headers: tokenHeader(parent, 'tv-device') }).then((outcome) => outcome.answer, (error) => error);
    await until(() => writes.waiting.length === 1, 'the child\'s record to be written');
    const out = member(app, 'POST', '/Sessions/Logout', { headers: tokenHeader(parent) });
    await until(async () => (await member(app, 'GET', '/Users/Me', { headers: tokenHeader(parent) })).status === 401, 'the parent token to end');
    writes.mode = 'pass';
    writes.release();
    await out;
    const answer = await child;
    assert.ok(answer instanceof Error || answer.status === 401, `refused: ${answer.status} ${answer.text}`);
    await until(() => app.jellyfin.logouts.some((logged) => logged.startsWith('signin-token-a220')), 'the child token to be signed out');
  });

  it('two unlocks replacing the same device session: only one commits', async (t) => {
    const app = await startApp(t, appWorld(), { app: false, trustedProxies: ['127.0.0.1'] });
    await turnOn(app);
    const { cookie } = await unlock(app);
    // One password check per household at a time: the second waits for the first, then checks against what it began with.
    const scrypt = holdScrypt(t);
    const first = unlock(app, { headers: { Cookie: cookie } });
    await until(() => scrypt.started === 1, 'the first to hash');
    const second = unlock(app, { headers: { Cookie: cookie, 'X-Forwarded-For': '203.0.113.9' } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(scrypt.started, 1, 'the second waits');
    scrypt.release();
    await until(() => scrypt.started === 2, 'the second to hash');
    scrypt.release();
    const statuses = [(await first).answer.status, (await second).answer.status].sort();
    assert.deepEqual(statuses, [200, 409]);
    const view = (await adminCall(app, 'GET', '/v1/groups/grove/household-login')).json();
    assert.equal(view.devices.length, 1);
  });

  it('a bearer Jellyfin hands out again, already recorded for a session, is neither moved nor signed out', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    const first = await unlock(app);
    const second = await unlock(app);
    app.jellyfin.state.sameToken = 'signin-token-same';
    const { token } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: first.cookie } });
    assert.equal(token, 'signin-token-same');
    const again = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: second.cookie } });
    assert.equal(again.answer.status, 401);
    assert.deepEqual(app.jellyfin.logouts, []);
    assert.equal((await member(app, 'GET', '/Users/Me', { headers: { ...tokenHeader(token), Cookie: first.cookie } })).status, 200);
  });

  it('first unlock: only with the generation it began under and the password it checked', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    const scrypt = holdScrypt(t);
    const unlocking = unlock(app);
    await until(() => scrypt.started === 1, 'the unlock to hash');
    // The password changes while the old one is being checked.
    const changing = adminCall(app, 'PUT', '/v1/groups/grove/household-login/password', { password: OTHER_PASSWORD });
    await until(() => scrypt.started === 2, 'the new password to hash');
    scrypt.hold = false;
    // The change commits first; then the unlock's check of the old password finishes, too late.
    const [checkOld, hashNew] = scrypt.waiting.splice(0);
    hashNew();
    assert.equal((await changing).status, 200);
    checkOld();
    assert.equal((await unlocking).answer.status, 409);
    assert.equal((await unlock(app, { password: OTHER_PASSWORD })).answer.status, 200);
    assert.equal((await unlock(app, { password: PASSWORD })).answer.status, 401);
  });

  it('first unlock: one that commits before a password change is ended by it, with its connections', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    const scrypt = holdScrypt(t);
    const unlocking = unlock(app);
    await until(() => scrypt.started === 1, 'the unlock to hash');
    const changing = adminCall(app, 'PUT', '/v1/groups/grove/household-login/password', { password: OTHER_PASSWORD });
    await until(() => scrypt.started === 2, 'the new password to hash');
    scrypt.hold = false;
    const [checkOld, hashNew] = scrypt.waiting.splice(0);
    checkOld();
    const { answer, cookie } = await unlocking;
    assert.equal(answer.status, 200);
    hashNew();
    assert.equal((await changing).status, 200);
    const status = await member(app, 'GET', '/jellypass/household/v1/status', { headers: { Cookie: cookie } });
    assert.equal(status.json().unlocked, false);
  });
});

describe('household sign-in: restart', { timeout: 60_000 }, () => {
  async function twoProtected(t) {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    await turnOn(app, 'mill');
    await unlock(app);
    await unlock(app, { host: HOST_B });
    await savedPublished(app);
    await savedPublished(app, 'mill');
    return app;
  }

  async function devices(app, group) {
    return (await adminCall(app, 'GET', `/v1/groups/${group}/household-login`)).json().devices.length;
  }

  it('keeps sessions when nothing changed, and ends only the household whose members changed while stopped', async (t) => {
    const app = await twoProtected(t);
    const saved = JSON.parse(await readFile(app.stateFile, 'utf8'));
    // Against the same Jellyfin: the backend is part of what sessions are valid under.
    const same = await startApp(t, appWorld(), { app: false, stateFile: saved, households: [], jellyfin: app.jellyfin });
    assert.equal(await devices(same, 'grove'), 1);
    assert.equal(await devices(same, 'mill'), 1);
    saved.groups.grove.userIds = [ALICE];
    const changed = await startApp(t, appWorld(), { app: false, stateFile: saved, households: [], jellyfin: app.jellyfin });
    assert.equal(await devices(changed, 'grove'), 0);
    assert.equal(await devices(changed, 'mill'), 1);
    // Saved before the household served again.
    assert.deepEqual(JSON.parse(await readFile(changed.stateFile, 'utf8')).householdLogins.grove.sessions, {});
  });

  it('ends every household when the environment\'s addresses change, or when the household listener is gone', async (t) => {
    const app = await twoProtected(t);
    const saved = JSON.parse(await readFile(app.stateFile, 'utf8'));
    const renamed = await startApp(t, appWorld(), { app: false, stateFile: saved, households: [], hostPrefix: 'media-', jellyfin: app.jellyfin });
    assert.equal(await devices(renamed, 'grove'), 0);
    assert.equal(await devices(renamed, 'mill'), 0);
    const off = await startApp(t, appWorld(), { app: false, stateFile: saved, households: [], householdGateway: false, jellyfin: app.jellyfin });
    assert.equal(off.port, undefined, 'no household listener');
    assert.deepEqual(JSON.parse(await readFile(off.stateFile, 'utf8')).householdLogins.grove.sessions, {});
    // Another Jellyfin behind the same addresses ends them too.
    const moved = await startApp(t, appWorld(), { app: false, stateFile: saved, households: [] });
    assert.equal(await devices(moved, 'grove'), 0);
  });

  it('keeps a household unavailable while the ending found at startup cannot be saved', async (t) => {
    const app = await twoProtected(t);
    const saved = JSON.parse(await readFile(app.stateFile, 'utf8'));
    saved.groups.grove.userIds = [ALICE];
    const writes = controlWrites(t, /grants\.json\.[^/]+\.tmp$/);
    writes.mode = 'fail';
    const changed = await startApp(t, appWorld(), { app: false, stateFile: saved, households: [], jellyfin: app.jellyfin }).catch((error) => error);
    if (changed instanceof Error) throw changed;
    assert.equal((await member(changed, 'GET', '/Users/Public', { host: HOST_A })).status, 503);
    assert.notEqual((await member(changed, 'GET', '/Users/Public', { host: HOST_B })).status, 503, 'the other household serves');
    writes.mode = 'pass';
    await until(async () => (await member(changed, 'GET', '/Users/Public', { host: HOST_A })).status === 200, 'the retry', 10_000);
  });
});

