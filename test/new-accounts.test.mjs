// A Jellyfin account JellyPass creates, or meets for the first time, is blocked from every private title that is not its
// own before it is used: not only from the titles of the household it joins, and not only at the next reconciliation.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ALICE, ANN, BOB, CAROL, HOST_A, ITEMS, JELLYFIN_ADMIN, OUTSIDER, post, startApp, world } from './support/household-app.mjs';

const OWN = '55550000555500005555000055550000';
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

  it('is not signed in while it cannot be blocked: its token is ended', async (t) => {
    const { app, users } = await appWithGrants(t);
    users[LATE] = newAccount();
    await app.store.upsertGroup({ id: 'grove', name: 'Grove', userIds: [ALICE, ANN, LATE] });
    app.jellyfin.state.failPolicies = true;
    const answer = await signIn(app, 'Late', 'late-pass');
    assert.deepEqual([answer.status, answer.text], [502, '{"error":"jellyfin_unavailable"}']);
    assert.equal(app.jellyfin.logouts.length, 1);
    app.jellyfin.state.failPolicies = false;
    assert.equal((await signIn(app, 'Late', 'late-pass')).status, 200);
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
