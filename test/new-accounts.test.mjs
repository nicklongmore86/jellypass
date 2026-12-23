// A Jellyfin account JellyPass creates, or meets for the first time, is blocked from every private title that is not its
// own before it is used: not only from the titles of the household it joins, and not only at the next reconciliation.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ALICE, ANN, BOB, CAROL, HOST_A, ITEMS, JELLYFIN_ADMIN, OUTSIDER, post, startApp, world } from './support/household-app.mjs';

const OWN = '55550000555500005555000055550000';
const NEW = '66660000666600006666000066660000';
const LATE = 'dada0000dada0000dada0000dada0000';
const tag = (itemId) => `jfa:private:${itemId}`;
const AUTHORIZATION = 'MediaBrowser Client="Jellyfin Web", Device="TV", DeviceId="new-accounts", Version="10.11.3"';
const item = (Id, Name) => ({ Id, Name, Type: 'Movie', ProviderIds: {}, Tags: [], library: 'shared' });

/** Bob's household holds two titles, Alice's one, all applied to Jellyfin. */
async function appWithGrants(t, options = {}) {
  const state = world({
    items: [item(ITEMS.tMovie, 'Theirs'), item(ITEMS.tSeries, 'Theirs too'), item(OWN, 'Ours')],
    passwords: { [LATE]: 'late-pass', [CAROL]: 'carol-pass', [ALICE]: 'alice-pass' },
    grants: [
      { manual: { itemId: ITEMS.tMovie, userIds: [], groupIds: ['mill'] } },
      { manual: { itemId: ITEMS.tSeries, userIds: [BOB], groupIds: [] } },
      { manual: { itemId: OWN, userIds: [], groupIds: ['grove'] } },
    ],
  });
  const app = await startApp(t, state, { reconcile: true, app: false, ...options });
  return { app, users: app.jellyfin.state.jellyfinUsers };
}
const blocked = (user) => (user.Policy.BlockedTags ?? []).filter((value) => value.startsWith('jfa:')).sort();
const THEIRS = [tag(ITEMS.tMovie), tag(ITEMS.tSeries)].sort();
const newAccount = () => ({ Name: 'Late', Policy: { BlockedTags: ['own-rule'], EnableAllFolders: true, MaxActiveSessions: 3 } });
const policyWrites = (app, userId) => app.jellyfin.requests.filter((request) => request.method === 'POST' && request.pathname === `/Users/${userId}/Policy`).length;
const signIn = (app, Username, Pw) => post(app.port, '/Users/AuthenticateByName', { Host: HOST_A, Authorization: AUTHORIZATION }, { Username, Pw });

describe('a new Jellyfin account', { timeout: 60_000 }, () => {
  it('added to a household is blocked from every other household\'s titles at once, in one change, keeping its own policy', async (t) => {
    const { app, users } = await appWithGrants(t);
    users[LATE] = newAccount();
    await app.service.upsertGroup({ id: 'grove', name: 'Grove', userIds: [ALICE, ANN, LATE] });
    assert.deepEqual(blocked(users[LATE]), THEIRS);
    assert.ok(users[LATE].Policy.BlockedTags.includes('own-rule'));
    assert.equal(users[LATE].Policy.MaxActiveSessions, 3);
    assert.equal(policyWrites(app, LATE), 1);
    // Saved again: nothing to do.
    await app.service.upsertGroup({ id: 'grove', name: 'Grove', userIds: [ALICE, ANN, LATE] });
    assert.equal(policyWrites(app, LATE), 1);
  });

  it('is not added while it cannot be blocked: nothing is stored', async (t) => {
    const { app, users } = await appWithGrants(t);
    users[LATE] = newAccount();
    app.jellyfin.state.failPolicies = true;
    await assert.rejects(app.service.upsertGroup({ id: 'grove', name: 'Grove', userIds: [ALICE, ANN, LATE] }));
    assert.deepEqual(app.store.getGroup('grove').userIds, [ALICE, ANN].sort());
  });

  it('created by JellyPass is blocked before it joins its household, with one policy change', async (t) => {
    const { app, users } = await appWithGrants(t);
    app.jellyfin.state.createdUserId = LATE;
    let atJoin;
    const upsertGroup = app.store.upsertGroup.bind(app.store);
    app.store.upsertGroup = (input) => { atJoin = blocked(users[LATE]); return upsertGroup(input); };
    await app.service.createUserInGroup({ username: 'Late', password: '', groupId: 'grove' });
    assert.deepEqual(atJoin, THEIRS);
    assert.deepEqual(blocked(users[LATE]), THEIRS);
    assert.equal(users[LATE].Policy.IsHidden, false);
    assert.equal(policyWrites(app, LATE), 1);
  });

  it('that a household address first sees at sign-in is blocked before it gets its token', async (t) => {
    const { app, users } = await appWithGrants(t);
    users[LATE] = newAccount();
    // In the household without JellyPass having blocked it: a policy reset in Jellyfin since, or state from a backup.
    await app.store.upsertGroup({ id: 'grove', name: 'Grove', userIds: [ALICE, ANN, LATE] });
    const wrong = await signIn(app, 'Late', 'wrong');
    assert.equal(wrong.status, 401);
    assert.equal(policyWrites(app, LATE), 0, 'nobody signed in');
    const answer = await signIn(app, 'Late', 'late-pass');
    assert.equal(answer.status, 200, answer.text);
    assert.deepEqual(blocked(users[LATE]), THEIRS);
    assert.doesNotMatch(answer.text, /jfa:private/);
    // Members already blocked are signed in without any more calls to Jellyfin.
    const before = app.jellyfin.requests.length;
    assert.equal((await signIn(app, 'Alice', 'alice-pass')).status, 200);
    assert.deepEqual(app.jellyfin.requests.slice(before).map((request) => request.pathname).filter((path) => path !== '/Users'), ['/Users/AuthenticateByName']);
  });

  it('restores applied Kids limits while protecting a member’s first household sign-in', async (t) => {
    const { app, users } = await appWithGrants(t, { kids: true, app: true });
    users[LATE] = newAccount();
    await app.store.upsertGroup({ id: 'grove', name: 'Grove', userIds: [ALICE, ANN, LATE] });
    await app.store.setHouseholdKids('grove', { profileIds: [LATE], enabled: true }, { kind: 'root' });
    await app.store.setKidsPolicy(LATE, {
      householdId: 'grove', appliedRevision: 1, appliedAt: new Date().toISOString(),
      applied: { MaxParentalRating: 10, EnableAllFolders: false, EnabledFolders: ['shared'], EnablePublicSharing: true },
      baseline: { EnableAllFolders: true },
    });
    users[LATE].Policy.EnablePublicSharing = false;
    users[LATE].Policy.EnabledFolders = ['shared'];
    const warn = t.mock.method(console, 'warn', () => {});
    assert.equal((await signIn(app, 'Late', 'late-pass')).status, 200);
    assert.deepEqual(blocked(users[LATE]), THEIRS);
    assert.equal(users[LATE].Policy.MaxParentalRating, 10);
    assert.equal(users[LATE].Policy.EnableAllFolders, false);
    assert.equal(users[LATE].Policy.EnablePublicSharing, false);
    assert.equal(users[LATE].Policy.MaxActiveSessions, 3);
    assert.deepEqual(app.store.getKidsPolicies()[LATE].drift.fields, ['EnablePublicSharing']);
    const correction = warn.mock.calls.map(({ arguments: [line] }) => JSON.parse(line))
      .find((line) => line.message === 'Kids looser policy drift corrected');
    assert.ok(correction.fields.includes('MaxParentalRating'));
    assert.ok(!Object.values(correction).includes(LATE));
    assert.equal(policyWrites(app, LATE), 1);
  });

  it('is not signed in while it cannot be blocked: its token is ended', async (t) => {
    const { app, users } = await appWithGrants(t);
    users[LATE] = newAccount();
    await app.store.upsertGroup({ id: 'grove', name: 'Grove', userIds: [ALICE, ANN, LATE] });
    app.jellyfin.state.failPolicies = true;
    const warn = t.mock.method(console, 'warn', () => {});
    const answer = await signIn(app, 'Late', 'late-pass');
    assert.deepEqual([answer.status, answer.text], [502, '{"error":"jellyfin_unavailable"}']);
    assert.equal(app.jellyfin.logouts.length, 1);
    const refusal = warn.mock.calls.map(({ arguments: [line] }) => JSON.parse(line))
      .find((line) => line.message.startsWith('household sign-in refused'));
    assert.deepEqual(refusal, {
      level: 'warn', message: "household sign-in refused: the member could not be blocked from other households' titles", status: 500,
    });
    app.jellyfin.state.failPolicies = false;
    assert.equal((await signIn(app, 'Late', 'late-pass')).status, 200);
  });

  it('logs the error name and code when household sign-in protection is unavailable', async (t) => {
    const { app } = await appWithGrants(t);
    t.mock.method(app.service, 'protectMember', async () => {
      throw Object.assign(new TypeError('synthetic transport failure'), { code: 'ECONNRESET' });
    });
    const warn = t.mock.method(console, 'warn', () => {});
    assert.equal((await signIn(app, 'Alice', 'alice-pass')).status, 502);
    const refusal = warn.mock.calls.map(({ arguments: [line] }) => JSON.parse(line))
      .find((line) => line.message.startsWith('household sign-in refused'));
    assert.deepEqual(refusal, {
      level: 'warn',
      message: "household sign-in refused: the member could not be blocked from other households' titles",
      name: 'TypeError',
      code: 'ECONNRESET',
    });
  });

  it('made in Jellyfin is blocked from every title in one step when the next reconciliation starts', async (t) => {
    const { app, users } = await appWithGrants(t);
    users[LATE] = newAccount();
    await app.service.reconcileAll();
    assert.deepEqual(blocked(users[LATE]), [...THEIRS, tag(OWN)].sort());
    assert.equal(policyWrites(app, LATE), 1);
    for (const id of [ALICE, ANN]) assert.deepEqual(blocked(users[id]), THEIRS);
    assert.deepEqual(blocked(users[OUTSIDER]), [...THEIRS, tag(OWN)].sort());
    assert.deepEqual(blocked(users[JELLYFIN_ADMIN]), []);
  });
});

describe('a returning member, while JellyPass is busy', { timeout: 60_000 }, () => {
  /** Holds JellyPass's write queue, as a long reconciliation does, until the test ends or `release()`. */
  function busy(t, app) {
    let release;
    const held = app.service.serialized(() => new Promise((resolve) => { release = resolve; }));
    t.after(async () => { release?.(); await held; });
    return { release: () => release() };
  }
  const gateway = { loginTimeoutMs: 1000 };
  const signedIn = async (app, name, password) => {
    const started = performance.now();
    const answer = await signIn(app, name, password);
    assert.equal(answer.status, 200, answer.text);
    assert.ok(performance.now() - started < 500, `${performance.now() - started} ms`);
  };

  it('signs in at once when nothing is new to them', async (t) => {
    const { app } = await appWithGrants(t, { gateway });
    busy(t, app);
    await delay(20);
    await signedIn(app, 'Alice', 'alice-pass');
  });

  it('signs in at once while a title is still being applied to everyone', async (t) => {
    const { app } = await appWithGrants(t, { gateway });
    app.jellyfin.state.items.push(item(NEW, 'New'));
    // As when JellyPass starts, and every few minutes.
    await app.service.reconcileAll();
    busy(t, app);
    await delay(20);
    // Stored, and waiting for its turn: another household's new title, and one of Alice's that is now theirs.
    await app.store.setManualAccess({ itemId: NEW, userIds: [], groupIds: ['mill'] });
    await app.store.setManualAccess({ itemId: OWN, userIds: [], groupIds: ['mill'] });
    await signedIn(app, 'Alice', 'alice-pass');
  });

  it('signs in at once when the user list read for the sign-in is from before a title was applied', async (t) => {
    const { app, users } = await appWithGrants(t, { gateway });
    app.jellyfin.state.items.push(item(NEW, 'New'));
    assert.equal((await signIn(app, 'Alice', 'wrong')).status, 401);
    await app.service.setManualAccess({ itemId: NEW, userIds: [], groupIds: ['mill'] });
    assert.ok(blocked(users[ALICE]).includes(tag(NEW)));
    busy(t, app);
    await delay(20);
    await signedIn(app, 'Alice', 'alice-pass');
  });

  it('is told apart from an account JellyPass has not blocked, which gets no token until it is', async (t) => {
    const { app, users } = await appWithGrants(t, { gateway });
    users[LATE] = newAccount();
    await app.store.upsertGroup({ id: 'grove', name: 'Grove', userIds: [ALICE, ANN, LATE] });
    // Alice's own policy was reset in Jellyfin.
    users[ALICE].Policy.BlockedTags = [];
    const queue = busy(t, app);
    await delay(20);
    for (const [name, password] of [['Late', 'late-pass'], ['Alice', 'alice-pass']]) assert.equal((await signIn(app, name, password)).status, 502, name);
    assert.equal(app.jellyfin.logouts.length, 2);
    queue.release();
    for (const [name, password] of [['Late', 'late-pass'], ['Alice', 'alice-pass']]) assert.equal((await signIn(app, name, password)).status, 200, name);
    for (const id of [LATE, ALICE]) assert.deepEqual(blocked(users[id]), THEIRS);
  });

  it('is told apart from a new account that only titles still being changed are missing from', async (t) => {
    const { app, users } = await appWithGrants(t, { gateway });
    users[LATE] = newAccount();
    await app.store.upsertGroup({ id: 'grove', name: 'Grove', userIds: [ALICE, ANN, LATE] });
    busy(t, app);
    await delay(20);
    for (const [itemId, userIds] of [[ITEMS.tMovie, [BOB]], [ITEMS.tSeries, [BOB, CAROL]]]) await app.store.setManualAccess({ itemId, userIds, groupIds: [] });
    assert.equal((await signIn(app, 'Late', 'late-pass')).status, 502);
  });
});
