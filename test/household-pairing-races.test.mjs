// TV pairing (docs/household-access.md, "Pairing a TV"): races with a held request body and a held state file write,
// household endings and the TV switch at every step, failed and lost saves, and the 50-session cap. Every person,
// password and address here is synthetic.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { secretHash } from '../dist/household-login.js';
import { HOST_A } from './support/household-app.mjs';
import { PASSWORD, SAME_ORIGIN, adminCall, appWorld, controlWrites, member, savedPublished, startApp, unlock, until } from './support/household-login.mjs';
import {
  ENDED, NOT_FOUND, PAIRINGS, TV, approve, approved, claim, devices, heldPost, look, newPairing, outcome, pairTv, pairingApp, watchArrivals,
} from './support/household-pairing.mjs';

const ORIGIN_A = `https://${HOST_A}`;
const status = (app, headers) => member(app, 'GET', '/jellypass/household/v1/status', { headers: { ...SAME_ORIGIN, ...headers } });
const holdsPending = (contents) => contents.includes('"pending"');
const tvSwitch = (app, on) => adminCall(app, 'PUT', '/v1/groups/grove/features', { tvAddonEnabled: on });
const tvOn = (app) => app.store.getGroup('grove')?.tvAddonEnabled === true;

/** Turns grove's TV switch off and on again, without waiting for either write (a held write may be in the way). */
async function toggleTv(app) {
  const off = tvSwitch(app, false);
  await until(() => !tvOn(app), 'the TV switch off in memory');
  const on = tvSwitch(app, true);
  await until(() => tvOn(app), 'the TV switch on again in memory');
  return Promise.all([off, on]);
}

/** Signs every device of grove out, without waiting for its write; resolves once the ending is in effect. */
async function endHousehold(app) {
  const generation = app.householdLogin.store.loginGeneration('grove');
  const ended = adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices');
  await until(() => app.householdLogin.store.loginGeneration('grove') !== generation, 'the ending in memory');
  return ended;
}

/** A claim whose pending session's write is held: resolves once it is waiting on that write. */
async function heldClaim(t, app, pairing) {
  const writes = controlWrites(t, app.stateFile);
  // Only the first: a later write (an administrator's change) may still serialize the pending record.
  let held = false;
  writes.holdIf = (contents) => !held && holdsPending(contents) && (held = true);
  const answer = claim(app, pairing.pairing);
  await until(() => writes.waiting.length > 0, 'the pending session\'s write');
  return { writes, answer };
}

describe('TV pairing races: approvals and claims', { timeout: 60_000 }, () => {
  it('two approvals with held bodies: the first decided wins, the other is the one miss answer', async (t) => {
    const app = await pairingApp(t);
    const first = await unlock(app);
    const second = await unlock(app);
    const pairing = await newPairing(app);
    const arrivals = watchArrivals(t, app);
    const mark = arrivals.mark();
    const one = heldPost(app, `${PAIRINGS}/approve`, { headers: { ...SAME_ORIGIN, Cookie: first.cookie }, body: { code: pairing.code } });
    const two = heldPost(app, `${PAIRINGS}/approve`, { headers: { ...SAME_ORIGIN, Cookie: second.cookie }, body: { code: pairing.code } });
    await arrivals.since(mark + 1);
    two.end();
    const won = await two.answered;
    one.end();
    const lost = await one.answered;
    assert.deepEqual([won.status, won.json()], [200, { status: 'approved' }]);
    assert.deepEqual([lost.status, lost.json()], [404, NOT_FOUND]);
  });

  it('two claims while the first one\'s session is being saved: the second is ended at once, the first pairs', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    const pairing = await approved(app, cookie);
    const { writes, answer } = await heldClaim(t, app, pairing);
    app.clock.advance(5000);
    const second = await claim(app, pairing.pairing);
    assert.deepEqual([second.status, second.json()], [410, ENDED]);
    assert.deepEqual((await outcome(app, cookie, pairing.code)).json(), { outcome: 'waiting' }, 'while its session is saved: not paired yet');
    app.clock.advance(60_000);
    assert.deepEqual((await outcome(app, cookie, pairing.code)).json(), { outcome: 'waiting' }, 'claimed in time: no window ends it now');
    writes.release();
    const first = await answer;
    assert.equal(first.status, 200, first.text);
    assert.equal(first.json().status, 'paired');
    assert.deepEqual((await outcome(app, cookie, pairing.code)).json(), { outcome: 'paired' }, 'set with the publish');
    assert.equal((await status(app, { 'X-JellyPass-Device': first.json().deviceSecret })).json().unlocked, true);
  });

  it('the approver signing out after approving leaves the code claimable', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    const pairing = await approved(app, cookie);
    const signedOut = await member(app, 'POST', '/jellypass/household/v1/sign-out', { headers: { ...SAME_ORIGIN, Cookie: cookie }, body: {} });
    assert.equal(signedOut.status, 200, signedOut.text);
    const claimed = await claim(app, pairing.pairing);
    assert.equal(claimed.status, 200, claimed.text);
    assert.deepEqual((await devices(app)).map((device) => device.label), ['Samsung TV']);
    assert.deepEqual((await outcome(app, cookie, pairing.code)).json(), NOT_FOUND, 'a signed-out browser is told nothing');
  });
  it('an outcome asked with its body held across the claim answers as things are when its body arrives', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    const pairing = await approved(app, cookie);
    const arrivals = watchArrivals(t, app);
    const mark = arrivals.mark();
    const held = heldPost(app, `${PAIRINGS}/outcome`, { headers: { ...SAME_ORIGIN, Cookie: cookie }, body: { code: pairing.code } });
    await arrivals.since(mark);
    assert.equal((await claim(app, pairing.pairing)).json().status, 'paired');
    held.end();
    const answer = await held.answered;
    assert.deepEqual([answer.status, answer.json()], [200, { outcome: 'paired' }]);
  });
});

describe('TV pairing races: a household ending', { timeout: 60_000 }, () => {
  it('before approval, while the approval\'s body is held: refused, and the code is gone', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    const pairing = await newPairing(app);
    const arrivals = watchArrivals(t, app);
    const mark = arrivals.mark();
    const held = heldPost(app, `${PAIRINGS}/approve`, { headers: { ...SAME_ORIGIN, Cookie: cookie }, body: { code: pairing.code } });
    await arrivals.since(mark);
    assert.equal((await endHousehold(app)).status, 200);
    held.end();
    const answer = await held.answered;
    assert.equal(answer.status, 401, 'the approving browser was signed out with the household');
    const again = await unlock(app);
    assert.deepEqual((await look(app, again.cookie, pairing.code)).json(), NOT_FOUND);
    app.clock.advance(5000);
    assert.deepEqual((await claim(app, pairing.pairing)).json(), ENDED);
  });

  it('during the claim\'s save: the claim is ended, nothing is handed out, and no session is left', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    const pairing = await approved(app, cookie);
    const { writes, answer } = await heldClaim(t, app, pairing);
    const ended = endHousehold(app);
    await until(() => (app.householdLogin.store.householdLogin('grove').sessions ? Object.keys(app.householdLogin.store.householdLogin('grove').sessions).length === 0 : false), 'every session ended');
    writes.release();
    const claimed = await answer;
    assert.deepEqual([claimed.status, claimed.json()], [410, ENDED]);
    assert.equal((await ended).status, 200);
    assert.deepEqual(await devices(app), []);
    assert.deepEqual((await outcome(app, cookie, pairing.code)).json(), NOT_FOUND, 'the approving browser was signed out with the household');
    assert.deepEqual(JSON.parse(await readFile(app.stateFile, 'utf8')).householdLogins.grove.sessions, {});
  });

  it('while a create\'s body is held: it creates nothing', async (t) => {
    const app = await pairingApp(t);
    await unlock(app);
    const arrivals = watchArrivals(t, app);
    const mark = arrivals.mark();
    const held = heldPost(app, PAIRINGS, { headers: TV, body: {} });
    await arrivals.since(mark);
    assert.equal((await endHousehold(app)).status, 200);
    held.end();
    const answer = await held.answered;
    assert.deepEqual([answer.status, answer.json()], [409, { error: 'household_sign_in_changed' }]);
  });

  it('after publish: the paired TV is signed out with every other device', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    const { secret } = await pairTv(app, cookie);
    assert.equal((await endHousehold(app)).status, 200);
    assert.equal((await status(app, { 'X-JellyPass-Device': secret })).json().unlocked, false);
  });

  it('a member change and the sign-in switch drop pending codes too', async (t) => {
    const app = await pairingApp(t);
    let { cookie } = await unlock(app);
    const first = await newPairing(app);
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove', { name: 'Grove', userIds: [app.store.getGroup('grove').userIds[0]] })).status, 200);
    ({ cookie } = await unlock(app));
    assert.deepEqual((await look(app, cookie, first.code)).json(), NOT_FOUND);
    const second = await newPairing(app);
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/household-login', { required: false })).status, 200);
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/household-login', { required: true })).status, 200);
    ({ cookie } = await unlock(app));
    assert.deepEqual((await look(app, cookie, second.code)).json(), NOT_FOUND);
  });

  it('keeps nothing for households created, switched and deleted, and nothing for one deleted after pairing (P8)', async (t) => {
    const app = await pairingApp(t);
    const tokens = () => app.householdPairing.tokens;
    for (let index = 0; index < 5; index += 1) {
      const id = `passing${index}`;
      assert.equal((await adminCall(app, 'PUT', `/v1/groups/${id}`, { name: `Passing ${index}`, userIds: [] })).status, 200);
      assert.equal((await adminCall(app, 'PUT', `/v1/groups/${id}/household-login/password`, { password: `${PASSWORD} ${index}` })).status, 200);
      assert.equal((await adminCall(app, 'PUT', `/v1/groups/${id}/household-login`, { required: true })).status, 200);
      assert.equal((await adminCall(app, 'PUT', `/v1/groups/${id}/household-login`, { required: false })).status, 200);
      assert.equal((await adminCall(app, 'DELETE', `/v1/groups/${id}`)).status, 200);
    }
    // grove ended repeatedly before any pairing: its sign-in off and on, and its devices signed out.
    for (let index = 0; index < 3; index += 1) {
      assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/household-login', { required: false })).status, 200);
      assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/household-login', { required: true })).status, 200);
      assert.equal((await adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices')).status, 200);
    }
    assert.equal(tokens(), 0, 'endings without pairing leave nothing');
    await pairTv(app, (await unlock(app)).cookie);
    await newPairing(app);
    assert.equal(tokens(), 1);
    assert.equal((await adminCall(app, 'DELETE', '/v1/groups/grove')).status, 200);
    assert.deepEqual([tokens(), app.householdPairing.size], [0, 0], 'a deleted household leaves nothing');
  });
});

describe('TV pairing races: the TV switch off and on again', { timeout: 60_000 }, () => {
  it('before approval, while the approval\'s body is held: the code is gone and the browser stays signed in', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    const pairing = await newPairing(app);
    const arrivals = watchArrivals(t, app);
    const mark = arrivals.mark();
    const held = heldPost(app, `${PAIRINGS}/approve`, { headers: { ...SAME_ORIGIN, Cookie: cookie }, body: { code: pairing.code } });
    await arrivals.since(mark);
    await toggleTv(app);
    held.end();
    const answer = await held.answered;
    assert.deepEqual([answer.status, answer.json()], [404, NOT_FOUND]);
    assert.equal((await status(app, { Cookie: cookie })).json().unlocked, true);
    app.clock.advance(5000);
    assert.deepEqual((await claim(app, pairing.pairing)).json(), ENDED);
  });

  it('while a create\'s body is held: it creates nothing', async (t) => {
    const app = await pairingApp(t);
    const arrivals = watchArrivals(t, app);
    const mark = arrivals.mark();
    const held = heldPost(app, PAIRINGS, { headers: TV, body: {} });
    await arrivals.since(mark);
    await toggleTv(app);
    held.end();
    const answer = await held.answered;
    assert.deepEqual([answer.status, answer.json()], [409, { error: 'household_sign_in_changed' }]);
  });

  it('after approval, before the claim: the code is gone', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    const pairing = await approved(app, cookie);
    await toggleTv(app);
    assert.deepEqual((await outcome(app, cookie, pairing.code)).json(), { outcome: 'failed' }, 'the browser stays signed in and is told');
    assert.deepEqual((await claim(app, pairing.pairing)).json(), ENDED);
  });

  it('during the claim\'s save: the claim is ended and its session removed', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    const pairing = await approved(app, cookie);
    const { writes, answer } = await heldClaim(t, app, pairing);
    const toggled = toggleTv(app);
    await until(() => tvOn(app) && app.store.getGroup('grove').updatedAt !== undefined, 'the switch toggled');
    await new Promise((resolve) => setTimeout(resolve, 20));
    writes.release();
    const claimed = await answer;
    assert.deepEqual([claimed.status, claimed.json()], [410, ENDED]);
    await toggled;
    assert.deepEqual((await devices(app)).map((device) => device.label), ['Web browser']);
    assert.deepEqual((await outcome(app, cookie, pairing.code)).json(), { outcome: 'failed' });
  });

  it('after publish: the paired TV stays signed in (an ordinary device session)', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    const { secret } = await pairTv(app, cookie);
    await toggleTv(app);
    assert.equal((await status(app, { 'X-JellyPass-Device': secret })).json().unlocked, true);
  });
});

describe('TV pairing at startup', { timeout: 60_000 }, () => {
  it('answers the household\'s temporary 503 on every pairing route until the ending found at startup is saved, then pairs', async (t) => {
    const app = await pairingApp(t);
    await unlock(app);
    await savedPublished(app);
    const saved = JSON.parse(await readFile(app.stateFile, 'utf8'));
    saved.groups.grove.userIds = saved.groups.grove.userIds.slice(0, 1);
    const writes = controlWrites(t, /grants\.json\.[^/]+\.tmp$/);
    writes.mode = 'fail';
    const restarted = await pairingApp(t, { stateFile: saved, households: [], tvHouseholds: null, jellyfin: app.jellyfin, on: false });
    for (const [pathname, body] of [[PAIRINGS, {}], [`${PAIRINGS}/claim`, { pairing: `jpp_${'Q'.repeat(43)}` }]]) {
      const answer = await member(restarted, 'POST', pathname, { headers: TV, body });
      assert.deepEqual([answer.status, answer.json(), answer.headers['retry-after']], [503, { error: 'household_sign_in_unavailable' }, '5'], pathname);
      assert.equal(answer.headers['access-control-allow-origin'], 'file://');
    }
    assert.equal((await status(restarted, {})).json().pairing, false);
    writes.mode = 'pass';
    await until(async () => (await member(restarted, 'POST', PAIRINGS, { headers: TV, body: {} })).status === 201, 'the retry', 10_000);
    assert.equal((await status(restarted, {})).json().pairing, true);
  });
});

describe('TV pairing races: saves', { timeout: 60_000 }, () => {
  it('a failed first save answers not_saved and ends the code; no session is kept, and a new code works', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    const pairing = await approved(app, cookie);
    const writes = controlWrites(t, app.stateFile);
    writes.mode = 'fail';
    const failed = await claim(app, pairing.pairing);
    assert.deepEqual([failed.status, failed.json()], [503, { error: 'not_saved', code: 'not_saved' }]);
    assert.deepEqual((await outcome(app, cookie, pairing.code)).json(), { outcome: 'failed' });
    writes.mode = 'pass';
    app.clock.advance(5000);
    assert.deepEqual((await claim(app, pairing.pairing)).json(), ENDED, 'no replay');
    assert.deepEqual((await devices(app)).map((device) => device.label), ['Web browser']);
    const { secret } = await pairTv(app, cookie);
    assert.equal((await status(app, { 'X-JellyPass-Device': secret })).json().unlocked, true);
  });

  it('a TV that disconnects before publish gets nothing: its session is removed and the code ended', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    const pairing = await approved(app, cookie);
    const writes = controlWrites(t, app.stateFile);
    let holding = false;
    writes.holdIf = (contents) => !holding && holdsPending(contents) && (holding = true);
    let closed = false;
    app.server.prependOnceListener('request', (_request, response) => response.once('close', () => { closed = true; }));
    const held = heldPost(app, `${PAIRINGS}/claim`, { headers: TV, body: { pairing: pairing.pairing } });
    held.end();
    await until(() => writes.waiting.length > 0, 'the pending session\'s write');
    held.destroy();
    await until(() => closed, 'the server to see the TV gone');
    writes.release();
    await until(async () => (await devices(app)).length === 1, 'the abandoned session removed');
    assert.deepEqual((await devices(app)).map((device) => device.label), ['Web browser']);
    // The session may be removed just before the claim settles: waiting until then, then failed, never paired.
    await until(async () => (await outcome(app, cookie, pairing.code)).json().outcome === 'failed', 'the outcome failed (the TV never got it)');
    app.clock.advance(5000);
    assert.deepEqual((await claim(app, pairing.pairing)).json(), ENDED);
  });

  it('a file saved with the claim\'s session still pending is loaded without it (a crash before the second write)', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    const pairing = await approved(app, cookie);
    const writes = controlWrites(t, app.stateFile);
    // The first write (the pending record) goes through; the one that removes the mark after publish is held.
    writes.holdIf = (contents) => !holdsPending(contents) && contents.includes('Samsung TV');
    const claimed = await claim(app, pairing.pairing);
    assert.equal(claimed.status, 200, claimed.text);
    await until(() => writes.waiting.length > 0, 'the write after publish');
    const onDisk = JSON.parse(await readFile(app.stateFile, 'utf8'));
    assert.ok(Object.values(onDisk.householdLogins.grove.sessions).some((session) => session.label === 'Samsung TV' && session.pending), 'saved pending');
    const restarted = await startApp(t, Object.assign(appWorld(), { webPage: {} }), { stateFile: onDisk, households: [], tvAddon: true, tvHouseholds: null, jellyfin: app.jellyfin });
    assert.equal((await member(restarted, 'GET', '/jellypass/household/v1/status', { headers: { 'X-JellyPass-Device': claimed.json().deviceSecret } })).json().unlocked, false);
    assert.deepEqual((await devices(restarted)).map((device) => device.label), ['Web browser']);
    writes.release();
  });

  it('an answer lost after publish is not replayed; a new code pairs again, and the unused session stays until it expires or is signed out', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    const lost = await pairTv(app, cookie);
    app.clock.advance(5000);
    assert.deepEqual((await claim(app, lost.pairing.pairing)).json(), ENDED);
    const again = await pairTv(app, cookie);
    assert.notEqual(again.secret, lost.secret);
    assert.deepEqual((await devices(app)).map((device) => device.label).sort(), ['Samsung TV', 'Samsung TV', 'Web browser']);
  });

  it('the 51st device ends the least recently used one as it is recorded, even when the claim then fails', async (t) => {
    const app = await pairingApp(t);
    const store = app.householdLogin.store;
    for (let index = 0; index < 49; index += 1) {
      const grant = await store.addLoginSession({
        householdId: 'grove', origin: ORIGIN_A, generation: store.loginGeneration('grove'), passwordHash: store.householdLogin('grove').password.hash,
        carrier: 'device', label: `Seed ${String(index).padStart(2, '0')}`, secretHash: secretHash(`seed-secret-${index}`),
      });
      assert.equal(grant.publish(), true);
    }
    const { cookie } = await unlock(app);
    assert.equal((await devices(app)).length, 50);
    const pairing = await approved(app, cookie);
    const writes = controlWrites(t, app.stateFile);
    writes.mode = 'fail';
    assert.equal((await claim(app, pairing.pairing)).status, 503);
    writes.mode = 'pass';
    const labels = (await devices(app)).map((device) => device.label);
    assert.equal(labels.length, 49);
    assert.equal(labels.includes('Seed 00'), false, 'the least recently used ended at insertion');
    assert.equal(labels.includes('Web browser'), true);
    const { secret } = await pairTv(app, cookie);
    const after = (await devices(app)).map((device) => device.label);
    assert.equal(after.length, 50);
    assert.equal(after.includes('Samsung TV'), true);
    assert.equal(after.includes('Seed 01'), true, 'room was left by the failed claim');
    assert.equal((await status(app, { 'X-JellyPass-Device': secret })).json().unlocked, true);
    void approve;
  });
});
