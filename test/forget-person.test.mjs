import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AccessService } from '../dist/access-service.js';
import { makeServers } from '../dist/server.js';
import { GrantStore } from '../dist/store.js';
import { makeTempDir } from './support/temp-dir.mjs';

const BEARER = { Authorization: 'Bearer admin-secret' };
/** The person who leaves, as Jellyfin gives their ID, and the same ID without dashes, as the household app keeps it. */
const ANN = '11111111-aaaa-4aaa-8aaa-111111111111';
const ANN_KEY = ANN.replaceAll('-', '');
const BEN = '22222222-bbbb-4bbb-8bbb-222222222222';
const CAL = '33333333-cccc-4ccc-8ccc-333333333333';
const ADMIN = '99999999-dddd-4ddd-8ddd-999999999999';
const TITLES = ['asked', 'given', 'both', 'house', 'cals', 'later', 'free'];
const NOBODY = [ADMIN];
const NOW = new Date().toISOString();

function fakeJellyfin() {
  const users = [
    ...[ANN, BEN, CAL].map((Id) => ({ Id, Name: Id, Policy: { BlockedTags: [] } })),
    { Id: ADMIN, Name: 'Admin', Policy: { IsAdministrator: true, BlockedTags: [] } },
  ];
  const items = new Map(TITLES.map((Id) => [Id, { Id, Name: `Title ${Id}`, Type: 'Movie', Tags: [] }]));
  return {
    list: undefined,
    deleteUser: (id) => users.splice(users.findIndex((user) => user.Id === id), 1),
    viewers: (id) => users.filter((user) => !items.get(id).Tags.some((tag) => user.Policy.BlockedTags.includes(tag))).map((user) => user.Id),
    async getUsers() { return this.list ?? structuredClone(users); },
    async getItem(id) {
      if (!items.has(id)) throw Object.assign(new Error('Jellyfin GET /Items returned 404'), { status: 404 });
      return structuredClone(items.get(id));
    },
    async getLocalTrailers() { return []; },
    async findItemsByTmdbId() { return []; },
    async fetchLibraryCatalog() {
      return [...items.values()].map(({ Id, Name }) => ({ id: Id, name: Name, mediaType: 'movie', libraryId: 'movies', libraryName: 'Movies' }));
    },
    async updateItem(item) { items.set(item.Id, structuredClone(item)); },
    async updatePolicy(id, policy) { users.find((user) => user.Id === id).Policy = structuredClone(policy); },
  };
}

/** A Seerr with these requests, as its API lists them; `down` makes every read fail. */
function fakeSeerr(requests) {
  return {
    requests,
    down: false,
    async listRequestsSince(since) {
      if (this.down) throw new Error('Seerr GET /api/v1/request returned 503');
      return structuredClone(this.requests.filter((request) => Date.parse(request.createdAt) >= since.getTime()));
    },
    async getRequest(id) { return structuredClone(this.requests.find((request) => String(request.id) === String(id))); },
    async titleRequests() { return undefined; },
  };
}

const seerrRequest = (id, tmdbId, change = {}) => ({
  id, status: 2, type: 'movie', is4k: false, createdAt: NOW, requestedBy: { jellyfinUserId: ANN_KEY },
  media: { mediaType: 'movie', tmdbId, status: 3 }, ...change,
});
const webhook = (id, itemId, user) => ({
  notificationType: 'MEDIA_AVAILABLE',
  media: { jellyfinMediaId: itemId, mediaType: 'movie' },
  request: { id: String(id), is4k: false, requestedBy: { jellyfinUserId: user } },
});

/**
 * Ann and Ben live in "grove", Cal in "mill". Ann alone is on "asked" (her request) and "given" (by hand); "both" is hers
 * and Cal's, "house" is grove's, "cals" is Cal's and "free" is public. Ann's Jellyfin account is gone unless `account`.
 */
async function world(t, { account = false, seerr } = {}) {
  const file = path.join(await makeTempDir(t, 'jfa-forget-person-'), 'grants.json');
  const store = new GrantStore(file);
  await store.load();
  const jellyfin = fakeJellyfin();
  const service = new AccessService(jellyfin, store, undefined, seerr);
  await service.syncLibraryCatalog();
  await service.processWebhook(webhook(17, 'asked', ANN));
  await service.setManualAccess({ itemId: 'given', userIds: [ANN], groupIds: [] });
  await service.setManualAccess({ itemId: 'both', userIds: [ANN, CAL], groupIds: [] });
  await service.setManualAccess({ itemId: 'cals', userIds: [CAL], groupIds: [] });
  await service.upsertGroup({ id: 'grove', name: 'Grove', userIds: [ANN, BEN] });
  await service.upsertGroup({ id: 'mill', name: 'Mill', userIds: [CAL] });
  await service.setManualAccess({ itemId: 'house', userIds: [], groupIds: ['grove'] });
  if (!account) jellyfin.deleteUser(ANN);
  return { file, store, jellyfin, service };
}

async function refusal(promise) {
  let refused;
  await assert.rejects(promise, (error) => { refused = error; return error.name === 'ConflictError'; });
  return refused;
}

async function forget(service, titles) {
  const { confirmation } = (await refusal(service.forgetPerson(ANN))).details;
  return service.forgetPerson(ANN, { titles, confirmation });
}

/** Whether the state file names Ann anywhere, whichever way her ID is written. */
const namesAnn = async (file) => (await readFile(file, 'utf8')).replaceAll('-', '').toLowerCase().includes(ANN_KEY);

describe('forgetting a person whose Jellyfin account is gone', () => {
  it('is refused, changing nothing, until it is said what happens to the titles only they are on', async (t) => {
    const { file, jellyfin, service } = await world(t);
    const before = await readFile(file, 'utf8');
    const refused = await refusal(service.forgetPerson(ANN));
    assert.equal(refused.code, 'person_titles_unrestricted');
    assert.deepEqual(refused.details.titles, [{ itemId: 'asked', name: 'Title asked' }, { itemId: 'given', name: 'Title given' }]);
    for (const choice of [{ titles: 'keep' }, { titles: 'release' }, { confirmation: refused.details.confirmation }]) {
      assert.equal((await refusal(service.forgetPerson(ANN, choice))).code, 'person_titles_unrestricted');
    }
    assert.equal((await refusal(service.forgetPerson(ANN, { titles: 'release', confirmation: 'other' }))).code, 'person_titles_changed');
    assert.deepEqual(await service.previewForgetPerson(ANN), refused.details);
    assert.equal(await readFile(file, 'utf8'), before);
    assert.deepEqual(jellyfin.viewers('asked'), NOBODY);
  });

  it('removes them and keeps every private title private, across reconciles and a restart', async (t) => {
    const { file, store, jellyfin, service } = await world(t);
    const result = await forget(service, 'keep');
    assert.deepEqual(result.keptRestricted, ['asked', 'given']);
    assert.deepEqual(result.released, []);
    assert.equal(await namesAnn(file), false);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 10);
    assert.deepEqual(store.getGroup('grove').userIds, [BEN]);

    const restarted = new GrantStore(file);
    await restarted.load();
    const again = new AccessService(jellyfin, restarted);
    await again.reconcileAll();
    // The request that made the grant, delivered again.
    await again.processWebhook(webhook(17, 'asked', ANN));
    assert.deepEqual(jellyfin.viewers('asked'), NOBODY);
    assert.deepEqual(jellyfin.viewers('given'), NOBODY);
    assert.deepEqual(jellyfin.viewers('both'), [CAL, ADMIN]);
    assert.deepEqual(jellyfin.viewers('house'), [BEN, ADMIN]);
    assert.deepEqual(jellyfin.viewers('cals'), [CAL, ADMIN]);
    assert.equal(await namesAnn(file), false);
    const listed = Object.fromEntries(again.listGrants().map((grant) => [grant.itemId, grant]));
    assert.deepEqual(listed.asked.owners, []);
    assert.equal(Object.hasOwn(listed.asked, 'missingOwners'), false);
    assert.ok(listed.given.keptRestricted);
    await assert.rejects(again.forgetPerson(ANN), /not found/);
  });

  it('releases the titles only they were on when that is chosen, and no other', async (t) => {
    const { file, store, jellyfin, service } = await world(t);
    const result = await forget(service, 'release');
    assert.deepEqual(result.released, ['asked', 'given']);
    assert.deepEqual(jellyfin.viewers('asked'), [BEN, CAL, ADMIN]);
    assert.deepEqual(jellyfin.viewers('given'), [BEN, CAL, ADMIN]);
    assert.deepEqual(jellyfin.viewers('both'), [CAL, ADMIN]);
    assert.deepEqual(jellyfin.viewers('house'), [BEN, ADMIN]);
    assert.equal(store.get('asked'), undefined);
    assert.equal(await namesAnn(file), false);
    await service.processWebhook(webhook(17, 'asked', ANN));
    assert.equal(store.get('asked'), undefined, 'its request is not granted again');
  });

  it('refuses a decision made on titles that have changed since', async (t) => {
    const { store, service } = await world(t);
    const { confirmation } = (await refusal(service.forgetPerson(ANN))).details;
    await service.setManualAccess({ itemId: 'given', userIds: [CAL], groupIds: [] });
    const changed = await refusal(service.forgetPerson(ANN, { titles: 'release', confirmation }));
    assert.equal(changed.code, 'person_titles_changed');
    assert.deepEqual(changed.details.titles.map((title) => title.itemId), ['asked']);
    assert.ok(store.getGroup('grove').userIds.includes(ANN));
  });

  it('is refused while Jellyfin still has the account, or cannot say', async (t) => {
    const { file, jellyfin, service } = await world(t, { account: true });
    const before = await readFile(file, 'utf8');
    assert.equal((await refusal(service.forgetPerson(ANN))).code, 'person_account_exists');
    assert.equal((await refusal(service.previewForgetPerson(ANN_KEY.toUpperCase()))).code, 'person_account_exists');
    assert.deepEqual(await service.listDeletedPeople(), []);
    jellyfin.deleteUser(ANN);
    jellyfin.list = [];
    await assert.rejects(service.forgetPerson(ANN), /unreadable user list/);
    await assert.rejects(service.listDeletedPeople(), /unreadable user list/);
    assert.equal(await readFile(file, 'utf8'), before);
  });

  it('lists the people who can be forgotten, with what JellyPass holds about them', async (t) => {
    const { service } = await world(t);
    assert.deepEqual(await service.listDeletedPeople(), [{ userId: ANN, groupIds: ['grove'], titles: 3, requests: 0 }]);
    await forget(service, 'keep');
    assert.deepEqual(await service.listDeletedPeople(), []);
  });
});

describe('forgetting a person everywhere the state names them', () => {
  /** A state file that names Ann in every place that can, next to the same records of Ben. */
  async function everywhere(t, seerr, change = () => {}) {
    const context = await world(t, { seerr });
    const state = JSON.parse(await readFile(context.file, 'utf8'));
    const at = NOW;
    const until = new Date(Date.now() + 86_400_000).toISOString();
    Object.assign(state, {
      passwordlessUserIds: [ANN, BEN],
      removedAccess: { cals: { userIds: [ANN, BEN] }, free: { userIds: [ANN], groupIds: ['mill'] } },
      appHiddenTitles: { grove: { [ANN_KEY]: { 'movie:1': at }, [BEN.replaceAll('-', '')]: { 'movie:2': at } } },
      householdKids: { grove: { enabled: true, profileIds: [ANN, BEN], unknownDevices: 'all_profiles', devices: {}, updatedAt: at, updatedBy: { kind: 'root' } } },
      appRequests: {
        waiting: { householdId: 'grove', jellyfinUserId: ANN_KEY, mediaType: 'movie', tmdbId: 500, seasons: [], createdAt: at, updatedAt: at, branch: 'request', status: 'pending', seerrRequestId: '50' },
        done: { householdId: 'grove', jellyfinUserId: ANN_KEY, mediaType: 'movie', tmdbId: 501, seasons: [], createdAt: at, updatedAt: at, branch: 'request', status: 'completed', seerrRequestId: '17' },
        bens: { householdId: 'grove', jellyfinUserId: BEN, mediaType: 'movie', tmdbId: 502, seasons: [], createdAt: at, updatedAt: at, branch: 'interest', status: 'pending' },
      },
      appSafetyTombstones: {
        lost: { mediaType: 'movie', tmdbId: 503, requestIds: [], jellyfinUserId: ANN_KEY, since: new Date(Date.now() - 60_000).toISOString(), createdAt: at, expiresAt: until },
        bens: { mediaType: 'movie', tmdbId: 504, requestIds: [], jellyfinUserId: BEN, since: at, createdAt: at, expiresAt: until },
      },
      appWithdrawals: { 60: { mediaType: 'movie', tmdbId: 505, householdIds: ['grove'], requester: true, requesterId: ANN_KEY, createdAt: at } },
      deferredWebhooks: [webhook(70, 'later', ANN_KEY)],
    });
    state.grants.cals.joins = [{ userId: ANN, groupIds: ['mill'], userAdded: false, joinedAt: at }, { userId: BEN, groupIds: ['mill'], userAdded: false, joinedAt: at }];
    state.grants.cals.sync.lastError = `Jellyfin POST /Users/${ANN_KEY}/Policy returned 500`;
    change(state);
    await writeFile(context.file, JSON.stringify(state));
    const store = new GrantStore(context.file);
    await store.load();
    return { ...context, store, service: new AccessService(context.jellyfin, store, undefined, seerr) };
  }

  it('leaves no trace of them and every other record as it was', async (t) => {
    const { file, store, service } = await everywhere(t, fakeSeerr([]));
    assert.equal((await service.listDeletedPeople())[0].requests, 5);
    await forget(service, 'keep');
    assert.equal(await namesAnn(file), false);
    const state = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(state.passwordlessUserIds, [BEN]);
    assert.deepEqual(state.removedAccess, { cals: { userIds: [BEN] }, free: { groupIds: ['mill'] } });
    assert.deepEqual(Object.keys(state.appHiddenTitles.grove), [BEN.replaceAll('-', '')]);
    assert.deepEqual(state.householdKids.grove.profileIds, [BEN]);
    assert.deepEqual(state.grants.cals.joins.map((join) => join.userId), [BEN]);
    assert.equal(state.appRequests.bens.jellyfinUserId, BEN);
    assert.equal(state.appRequests.waiting.status, 'pending', 'the household still follows the title');
    assert.equal(state.appSafetyTombstones.bens.jellyfinUserId, BEN);
    assert.equal(state.appWithdrawals[60].requester, true);
    assert.equal(state.appWithdrawals[60].titleHold, true, 'the cancelled title is still held should it arrive');
    assert.equal(state.deferredWebhooks.length, 1);
    assert.deepEqual(store.getHouseholdKids('grove').profileIds, [BEN]);
  });

  it('holds what they had asked for and has not arrived, never public and never recording them again', async (t) => {
    const seerr = fakeSeerr([
      seerrRequest(50, 500),
      // Asked for in Seerr itself, and one they declined; Ben's is none of theirs.
      seerrRequest(51, 510),
      seerrRequest(52, 511, { status: 3 }),
      seerrRequest(53, 512, { requestedBy: { jellyfinUserId: BEN } }),
    ]);
    const { file, store, jellyfin, service } = await everywhere(t, seerr);
    await forget(service, 'keep');
    assert.deepEqual(store.listAppWithdrawals().map(([id]) => id).sort(), ['50', '51', '60']);

    // Missed by the webhook: the backfill grants it to the household that followed it, not to them.
    seerr.requests[0] = seerrRequest(50, 500, { status: 5, media: { mediaType: 'movie', tmdbId: 500, status: 5, jellyfinMediaId: 'later' } });
    await service.backfillRequests(new Date(0));
    assert.deepEqual(jellyfin.viewers('later'), [BEN, ADMIN]);
    // Followed by no household: held, for an administrator to release.
    await service.processWebhook(webhook(51, 'free', ANN_KEY));
    assert.deepEqual(jellyfin.viewers('free'), NOBODY);
    assert.deepEqual(service.appHeld().titles.map((title) => title.itemId), ['free']);
    assert.equal(await namesAnn(file), false);
  });

  it('holds a title that arrived but was not granted yet, without recording them', async (t) => {
    const arrived = { mediaType: 'movie', tmdbId: 520, status: 5, jellyfinMediaId: 'free' };
    const { file, jellyfin, service } = await everywhere(t, fakeSeerr([seerrRequest(55, 520, { status: 5, media: arrived })]));
    await forget(service, 'keep');
    await service.backfillRequests(new Date(0));
    assert.deepEqual(jellyfin.viewers('free'), NOBODY);
    assert.equal(await namesAnn(file), false);
  });

  it('keeps a title public that is: a safety marker of theirs goes on naming it', async (t) => {
    const { store, jellyfin, service } = await everywhere(t, fakeSeerr([seerrRequest(54, 503)]));
    await forget(service, 'keep');
    assert.deepEqual(store.listAppSafetyTombstones().filter((entry) => entry.tmdbId === 503).map(({ requestIds, jellyfinUserId }) => [requestIds, jellyfinUserId]), [[['54'], undefined]]);
    await service.processWebhook(webhook(54, 'free', ANN_KEY));
    assert.deepEqual(jellyfin.viewers('free'), [BEN, CAL, ADMIN]);
  });

  it('changes nothing while Seerr cannot say what they asked for, or a request of theirs is being made', async (t) => {
    const seerr = fakeSeerr([]);
    const { file, service } = await everywhere(t, seerr);
    const { confirmation } = (await refusal(service.forgetPerson(ANN))).details;
    const before = await readFile(file, 'utf8');
    seerr.down = true;
    await assert.rejects(service.forgetPerson(ANN, { titles: 'keep', confirmation }), /Seerr/);
    assert.equal(await readFile(file, 'utf8'), before);

    const busy = await everywhere(t, fakeSeerr([]), (state) => {
      state.appRequestIntents = { one: { householdId: 'grove', jellyfinUserId: ANN_KEY, mediaType: 'movie', tmdbId: 9, seasons: [], observedAbsentAt: NOW, createdAt: NOW, status: 'submitting' } };
    });
    assert.equal((await refusal(busy.service.forgetPerson(ANN))).code, 'person_request_in_progress');
  });
});

describe('forgetting a person when JellyPass has no Seerr to ask', () => {
  const EARLIER = new Date(Date.now() - 86_400_000).toISOString();
  const arrived = (id, itemId, change = {}) => seerrRequest(id, 600 + id, { createdAt: EARLIER, status: 5, media: { mediaType: 'movie', tmdbId: 600 + id, status: 5, jellyfinMediaId: itemId }, ...change });
  /** JellyPass restarted with this Seerr configured. */
  async function withSeerr(context, seerr) {
    const store = new GrantStore(context.file);
    await store.load();
    return new AccessService(context.jellyfin, store, undefined, seerr);
  }

  it('works, and a later delivery of theirs is private and does not record them again', async (t) => {
    const { file, jellyfin, service } = await world(t);
    await forget(service, 'keep');
    await service.processWebhook(webhook(80, 'free', ANN_KEY));
    assert.deepEqual(jellyfin.viewers('free'), NOBODY);
    assert.equal(await namesAnn(file), false);
  });

  it('holds what a Seerr set up later says they asked for before', async (t) => {
    const context = await world(t);
    await forget(context.service, 'keep');
    const service = await withSeerr(context, fakeSeerr([arrived(81, 'free')]));
    const result = await service.backfillRequests(new Date(0));
    assert.deepEqual(result.granted, ['free']);
    assert.deepEqual(context.jellyfin.viewers('free'), NOBODY);
    assert.equal(await namesAnn(context.file), false);
  });

  it('leaves a deleted account\'s request alone otherwise, as before', async (t) => {
    // Asked for after anyone was forgotten; and nobody forgotten without Seerr at all.
    const after = await world(t);
    await forget(after.service, 'keep');
    const later = new Date(Date.now() + 60_000).toISOString();
    const first = await withSeerr(after, fakeSeerr([arrived(82, 'free', { createdAt: later })]));
    assert.equal((await first.backfillRequests(new Date(0))).skipped, 1);
    assert.deepEqual(after.jellyfin.viewers('free'), [BEN, CAL, ADMIN]);

    const other = await world(t, { seerr: fakeSeerr([]) });
    await forget(other.service, 'keep');
    const second = await withSeerr(other, fakeSeerr([arrived(83, 'free')]));
    assert.equal((await second.backfillRequests(new Date(0))).skipped, 1);
    assert.deepEqual(other.jellyfin.viewers('free'), [BEN, CAL, ADMIN]);
  });
});

describe('the admin API for people whose account is gone', () => {
  it('lists them, previews and follows the decision', async (t) => {
    const { file, jellyfin, service } = await world(t);
    const { admin } = makeServers(service, { webhook: 'webhook-secret', admin: 'admin-secret' });
    await new Promise((resolve) => { admin.listen(0, '127.0.0.1', resolve); });
    t.after(() => new Promise((resolve) => { admin.closeAllConnections(); admin.close(resolve); }));
    const call = async (method, target, headers = BEARER) => {
      const response = await fetch(`http://127.0.0.1:${admin.address().port}/v1/people${target}`, { method, headers });
      return { status: response.status, body: await response.json() };
    };
    assert.equal((await call('GET', '', {})).status, 401);
    assert.equal((await call('DELETE', `/${ANN}`, {})).status, 401);
    assert.deepEqual((await call('GET', '')).body, { people: [{ userId: ANN, groupIds: ['grove'], titles: 3, requests: 0 }] });
    const refused = await call('DELETE', `/${ANN}`);
    assert.deepEqual([refused.status, refused.body.code], [409, 'person_titles_unrestricted']);
    const planned = await call('DELETE', `/${ANN}?dryRun=true`);
    assert.deepEqual([planned.status, planned.body.status, planned.body.result.confirmation], [200, 'planned', refused.body.confirmation]);
    assert.equal((await call('DELETE', `/${ANN}?titles=drop`)).status, 400);
    assert.equal((await call('DELETE', `/${BEN}`)).body.code, 'person_account_exists');
    for (const unknown of ['constructor', '__proto__', 'nobody']) assert.equal((await call('DELETE', `/${unknown}`)).status, 404, unknown);
    assert.equal(await namesAnn(file), true);
    const done = await call('DELETE', `/${ANN}?titles=keep&confirmation=${refused.body.confirmation}`);
    assert.deepEqual([done.status, done.body.status, done.body.result.keptRestricted], [200, 'forgotten', ['asked', 'given']]);
    assert.equal(await namesAnn(file), false);
    assert.deepEqual(jellyfin.viewers('asked'), NOBODY);
  });
});
