import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AccessService } from '../dist/access-service.js';
import { makeServers } from '../dist/server.js';
import { GrantStore } from '../dist/store.js';
import { asV9For } from './support/state-rollback.mjs';
import { makeTempDir } from './support/temp-dir.mjs';

const BEARER = { Authorization: 'Bearer admin-secret' };

/** A Jellyfin with Ann and Ben (the household "grove"), Cal ("mill"), an administrator and five movies. */
function fakeJellyfin() {
  const users = [
    ...['ann-id', 'ben-id', 'cal-id'].map((Id) => ({ Id, Name: Id, Policy: { BlockedTags: [] } })),
    { Id: 'admin-id', Name: 'Admin', Policy: { IsAdministrator: true, BlockedTags: [] } },
  ];
  const items = new Map(['only', 'shared', 'requested', 'manual', 'moved'].map((Id) => [Id, { Id, Name: `Title ${Id}`, Type: 'Movie', Tags: [] }]));
  return {
    deleteItem: (id) => items.delete(id),
    /** The users who can see a title: everyone its tag does not block. */
    viewers: (id) => users.filter((user) => !items.get(id).Tags.some((tag) => user.Policy.BlockedTags.includes(tag))).map((user) => user.Id),
    async getUsers() { return structuredClone(users); },
    async getItem(id) {
      if (!items.has(id)) throw Object.assign(new Error(`Jellyfin GET /Items/${id} returned 404`), { status: 404 });
      return structuredClone(items.get(id));
    },
    async getLocalTrailers() { return []; },
    async fetchLibraryCatalog() {
      return [...items.values()].map(({ Id, Name }) => ({ id: Id, name: Name, mediaType: 'movie', libraryId: 'movies', libraryName: 'Movies' }));
    },
    async updateItem(item) { items.set(item.Id, structuredClone(item)); },
    async updatePolicy(id, policy) { users.find((user) => user.Id === id).Policy = structuredClone(policy); },
  };
}

const NOBODY = ['admin-id'];
const EVERYONE = ['ann-id', 'ben-id', 'cal-id', 'admin-id'];

/** Grants: "only" is restricted by grove alone; the others also by mill, by a request or by a manual user. */
async function world(t) {
  const file = path.join(await makeTempDir(t, 'jfa-group-deletion-'), 'grants.json');
  const store = new GrantStore(file);
  await store.load();
  const jellyfin = fakeJellyfin();
  const service = new AccessService(jellyfin, store);
  await service.syncLibraryCatalog();
  await service.upsertGroup({ id: 'grove', name: 'Grove', userIds: ['ann-id', 'ben-id'] });
  await service.upsertGroup({ id: 'mill', name: 'Mill', userIds: ['cal-id'] });
  await service.setManualAccess({ itemId: 'only', userIds: [], groupIds: ['grove'] });
  await service.setManualAccess({ itemId: 'shared', userIds: [], groupIds: ['grove', 'mill'] });
  await service.setManualAccess({ itemId: 'manual', userIds: ['cal-id'], groupIds: ['grove'] });
  await service.processWebhook({
    notificationType: 'MEDIA_AVAILABLE',
    media: { jellyfinMediaId: 'requested', mediaType: 'movie' },
    request: { id: '17', is4k: false, requestedBy: { jellyfinUserId: 'ann-id' } },
  });
  return { file, store, jellyfin, service };
}

/** The refusal of a deletion without a (current) decision. */
async function refusal(service, choice) {
  let refused;
  await assert.rejects(service.deleteGroup('grove', choice), (error) => { refused = error; return error.name === 'ConflictError'; });
  return refused;
}

async function keepOnly(t) {
  const context = await world(t);
  const { confirmation } = (await refusal(context.service)).details;
  const result = await context.service.deleteGroup('grove', { titles: 'keep', confirmation });
  return { ...context, result };
}

describe('deleting a group that is all that restricts a title', () => {
  it('is refused without a decision, listing exactly those titles and changing nothing', async (t) => {
    const { file, store, jellyfin, service } = await world(t);
    const before = await readFile(file, 'utf8');
    const refused = await refusal(service);
    assert.equal(refused.code, 'group_titles_unrestricted');
    assert.deepEqual(refused.details.titles, [{ itemId: 'only', name: 'Title only' }]);
    for (const choice of [{ titles: 'keep' }, { titles: 'release' }, { confirmation: refused.details.confirmation }]) {
      assert.equal((await refusal(service, choice)).code, 'group_titles_unrestricted', JSON.stringify(choice));
    }
    assert.deepEqual(await service.previewDeleteGroup('grove'), { groupId: 'grove', ...refused.details });
    assert.equal(await readFile(file, 'utf8'), before);
    assert.ok(store.getGroup('grove'));
    assert.deepEqual(jellyfin.viewers('only'), ['ann-id', 'ben-id', 'admin-id']);
  });

  it('keeps them restricted for nobody, across reconciles and a restart, and shows it', async (t) => {
    const { file, store, jellyfin, service, result } = await keepOnly(t);
    assert.deepEqual(result.keptRestricted, ['only']);
    assert.deepEqual(result.released, []);
    assert.deepEqual([...result.affectedItems].sort(), ['manual', 'only', 'requested', 'shared']);
    assert.equal(store.getGroup('grove'), undefined);
    assert.deepEqual(jellyfin.viewers('only'), NOBODY);
    assert.deepEqual(jellyfin.viewers('shared'), ['cal-id', 'admin-id']);
    assert.deepEqual(jellyfin.viewers('manual'), ['cal-id', 'admin-id']);
    assert.deepEqual(jellyfin.viewers('requested'), ['ann-id', 'admin-id']);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 10);

    await service.reconcileAll();
    const restarted = new GrantStore(file);
    await restarted.load();
    const again = new AccessService(jellyfin, restarted);
    await again.reconcileAll();
    await again.reconcileAll({ dueOnly: true });
    assert.deepEqual(jellyfin.viewers('only'), NOBODY);
    const listed = Object.fromEntries(again.listGrants().map((grant) => [grant.itemId, grant]));
    assert.equal(listed.only.active, true);
    const { at, ...kept } = listed.only.keptRestricted;
    assert.deepEqual(kept, { groupId: 'grove', groupName: 'Grove' });
    assert.ok(Number.isFinite(Date.parse(at)));
    assert.equal(Object.hasOwn(listed.shared, 'keptRestricted'), false);
  });

  it('releases them when asked to', async (t) => {
    const { file, store, jellyfin, service } = await world(t);
    const { confirmation } = (await refusal(service)).details;
    const result = await service.deleteGroup('grove', { titles: 'release', confirmation });
    assert.deepEqual(result.released, ['only']);
    assert.deepEqual(result.keptRestricted, []);
    assert.deepEqual(jellyfin.viewers('only'), EVERYONE);
    assert.equal(store.get('only'), undefined);
    assert.equal(Object.hasOwn(JSON.parse(await readFile(file, 'utf8')), 'keptRestricted'), false);
  });

  it('refuses a decision made on titles that have changed since', async (t) => {
    for (const titles of ['keep', 'release']) {
      const { store, service } = await world(t);
      const { confirmation } = (await refusal(service)).details;
      await service.setManualAccess({ itemId: 'moved', userIds: [], groupIds: ['grove'] });
      const changed = await refusal(service, { titles, confirmation });
      assert.equal(changed.code, 'group_titles_changed');
      assert.deepEqual(changed.details.titles.map((title) => title.itemId), ['moved', 'only']);
      assert.ok(store.getGroup('grove'));
      await service.deleteGroup('grove', { titles, confirmation: changed.details.confirmation });
      assert.equal(store.getGroup('grove'), undefined);
    }
  });

  it('refuses a decision made on an earlier group with the same ID', async (t) => {
    const { service } = await keepOnly(t);
    const stale = createStale(service);
    await service.upsertGroup({ id: 'grove', name: 'Grove again', userIds: ['ann-id'] });
    await service.setManualAccess({ itemId: 'only', userIds: [], groupIds: ['grove'] });
    assert.equal((await refusal(service, { titles: 'release', confirmation: await stale })).code, 'group_titles_changed');
  });

  it('deletes a group with no such titles at once, as before', async (t) => {
    const { store, jellyfin, service } = await world(t);
    await service.setGrantGroups('only', ['grove', 'mill']);
    const result = await service.deleteGroup('grove');
    assert.deepEqual(result.keptRestricted, []);
    assert.equal(store.getGroup('grove'), undefined);
    assert.deepEqual(jellyfin.viewers('only'), ['cal-id', 'admin-id']);
    assert.deepEqual((await service.deleteGroup('grove')).affectedItems, [], 'a group that is gone already');
  });
});

// An ID can be the name of a property every object has (see `own` in store.ts).
describe('a group or title with the ID of a property every object has', () => {
  it('is no group to delete until it is one', async (t) => {
    const file = path.join(await makeTempDir(t, 'jfa-group-deletion-'), 'grants.json');
    const store = new GrantStore(file);
    await store.load();
    await rm(file);
    assert.deepEqual(await store.deleteGroup('constructor'), []);
    await assert.rejects(readFile(file), { code: 'ENOENT' }, 'deleting no group writes nothing');
    const { store: populated, jellyfin, service } = await world(t);
    await service.upsertGroup({ id: 'constructor', name: 'Constructor', userIds: ['cal-id'] });
    await service.setGrantGroups('only', ['constructor']);
    const { confirmation } = await service.previewDeleteGroup('constructor');
    await service.deleteGroup('constructor', { titles: 'keep', confirmation });
    assert.equal(populated.getGroup('constructor'), undefined);
    assert.equal(populated.getKeptRestricted('only').groupName, 'Constructor');
    assert.deepEqual(jellyfin.viewers('only'), NOBODY);
  });

  it('is not kept restricted because another title is', async (t) => {
    const { store } = await keepOnly(t);
    assert.equal(store.getKeptRestricted('constructor'), undefined);
    await store.setManualAccess({ itemId: 'constructor', userIds: [], groupIds: ['mill'] });
    assert.equal(store.getKeptRestricted('constructor'), undefined);
    const [current] = await store.mergeGrants('constructor', [{ itemId: 'moved', requests: {}, manualUserIds: [], groupIds: ['mill'] }]);
    assert.equal(current.itemId, 'moved');
    assert.equal(store.getKeptRestricted('moved'), undefined);
    assert.equal(store.getKeptRestricted('only').groupName, 'Grove');
  });
});

const createStale = async (service) => (await service.previewDeleteGroup('grove')).confirmation;

describe('a title kept restricted', () => {
  it('is released, or given to a group, by setting its groups', async (t) => {
    const { file, store, jellyfin, service } = await keepOnly(t);
    const planned = await service.setGrantGroups('only', [], true);
    assert.equal(planned.plan.active, false);
    assert.ok(store.getKeptRestricted('only'), 'a dry run changes nothing');
    await service.setGrantGroups('only', ['mill']);
    assert.deepEqual(jellyfin.viewers('only'), ['cal-id', 'admin-id']);
    assert.equal(store.getKeptRestricted('only'), undefined);
    await service.setGrantGroups('only', []);
    assert.deepEqual(jellyfin.viewers('only'), EVERYONE);

    const other = await keepOnly(t);
    await other.service.setGrantGroups('only', []);
    assert.deepEqual(other.jellyfin.viewers('only'), EVERYONE);
    assert.equal(other.store.get('only'), undefined);
    assert.equal(Object.hasOwn(JSON.parse(await readFile(file, 'utf8')), 'keptRestricted'), false);
  });

  it('stays restricted when a later request is granted and revoked', async (t) => {
    const { jellyfin, service } = await keepOnly(t);
    await service.processWebhook({
      notificationType: 'MEDIA_AVAILABLE',
      media: { jellyfinMediaId: 'only', mediaType: 'movie' },
      request: { id: '18', is4k: false, requestedBy: { jellyfinUserId: 'ben-id' } },
    });
    assert.deepEqual(jellyfin.viewers('only'), ['ben-id', 'admin-id']);
    await service.revokeRequest('only', '18');
    assert.deepEqual(jellyfin.viewers('only'), NOBODY);
  });

  it('stays restricted when an administrator moves its grant to a re-imported item', async (t) => {
    const { store, jellyfin, service } = await keepOnly(t);
    jellyfin.deleteItem('only');
    assert.equal((await service.remapGrant('only', 'moved', true)).plan.active, true);
    await service.remapGrant('only', 'moved');
    assert.deepEqual(jellyfin.viewers('moved'), NOBODY);
    assert.equal(store.getKeptRestricted('only'), undefined);
    assert.equal(store.getKeptRestricted('moved').groupName, 'Grove');
  });

  it('survives the 4.7.0 store, which does not know it', async (t) => {
    const { file, jellyfin } = await keepOnly(t);
    const { GrantStore: GrantStore470 } = await import(new URL('./fixtures/store-v4.7.0/store.js', import.meta.url).href);
    await asV9For(GrantStore470, file);
    const older = new GrantStore470(file);
    await older.load();
    await older.upsertGroup({ id: 'mill', name: 'Mill renamed', userIds: ['cal-id'] });
    await older.markSyncSuccess('only');
    assert.equal(older.get('only').active, true);
    const reloaded = new GrantStore(file);
    await reloaded.load();
    await new AccessService(jellyfin, reloaded).reconcileAll();
    assert.equal(reloaded.getKeptRestricted('only').groupName, 'Grove');
    assert.deepEqual(jellyfin.viewers('only'), NOBODY);
  });

  it('is forgotten at load once its grant is gone, and a malformed map is refused', async (t) => {
    const { file } = await keepOnly(t);
    const state = JSON.parse(await readFile(file, 'utf8'));
    const { only, ...grants } = state.grants;
    assert.ok(only);
    await writeFile(file, JSON.stringify({ ...state, grants }));
    await new GrantStore(file).load();
    assert.equal(Object.hasOwn(JSON.parse(await readFile(file, 'utf8')), 'keptRestricted'), false);
    for (const keptRestricted of [[], null, { only: true }, { only: { groupId: 'grove', groupName: 'Grove', at: 'never' } }]) {
      await writeFile(file, JSON.stringify({ ...state, keptRestricted }));
      await assert.rejects(new GrantStore(file).load(), /invalid keptRestricted/);
    }
  });
});

describe('DELETE /v1/groups/{groupId}', () => {
  it('answers 409 with the titles, then follows the decision', async (t) => {
    const { store, jellyfin, service } = await world(t);
    const { admin } = makeServers(service, { webhook: 'webhook-secret', admin: 'admin-secret' });
    await new Promise((resolve) => { admin.listen(0, '127.0.0.1', resolve); });
    t.after(() => new Promise((resolve) => { admin.closeAllConnections(); admin.close(resolve); }));
    const remove = async (query = '') => {
      const response = await fetch(`http://127.0.0.1:${admin.address().port}/v1/groups/grove${query}`, { method: 'DELETE', headers: BEARER });
      return { status: response.status, body: await response.json() };
    };
    const refused = await remove();
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'group_titles_unrestricted');
    assert.deepEqual(refused.body.titles, [{ itemId: 'only', name: 'Title only' }]);
    const planned = await remove('?dryRun=true');
    assert.deepEqual([planned.status, planned.body.status, planned.body.result.confirmation], [200, 'planned', refused.body.confirmation]);
    assert.equal((await remove('?titles=drop')).status, 400);
    const stale = await remove('?titles=release&confirmation=stale');
    assert.deepEqual([stale.status, stale.body.code], [409, 'group_titles_changed']);
    assert.ok(store.getGroup('grove'));
    const deleted = await remove(`?titles=keep&confirmation=${refused.body.confirmation}`);
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body.result.keptRestricted, ['only']);
    assert.deepEqual(jellyfin.viewers('only'), NOBODY);
  });
});
