import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AccessService, accessTag } from '../dist/access-service.js';
import { GrantStore } from '../dist/store.js';
import { makeTempDir } from './support/temp-dir.mjs';

const TAG = accessTag('item-1');

/**
 * A Jellyfin with one movie and the users Ann and Ben (the household "grove"), Cal (no household) and an administrator.
 * `remove` deletes an account; `answerUsers` replaces what GET /Users answers; `writes` lists every write in order.
 */
function fakeJellyfin() {
  let users = [
    ...['ann-id', 'ben-id', 'cal-id'].map((Id) => ({ Id, Name: Id, Policy: { BlockedTags: [] } })),
    { Id: 'admin-id', Name: 'Admin', Policy: { IsAdministrator: true, BlockedTags: [] } },
  ];
  const items = new Map(['item-1', 'item-2'].map((Id) => [Id, { Id, Name: `Title ${Id}`, Type: 'Movie', Tags: [] }]));
  let answer;
  const writes = [];
  return {
    writes,
    remove(id) { users = users.filter((user) => user.Id !== id); },
    answerUsers(next) { answer = next; },
    deleteItem(id) { items.delete(id); },
    tags: (id = 'item-1') => items.get(id).Tags,
    blocked: (tag = TAG) => users.filter((user) => user.Policy.BlockedTags.includes(tag)).map((user) => user.Id),
    async getUsers() { return answer ? answer() : structuredClone(users); },
    async getItem(id) {
      if (!items.has(id)) throw Object.assign(new Error(`Jellyfin GET /Items/${id} returned 404`), { status: 404 });
      return structuredClone(items.get(id));
    },
    async getItems(ids) { return Promise.all(ids.map((id) => this.getItem(id))); },
    async getLocalTrailers() { return []; },
    async fetchLibraryCatalog() {
      return [...items.values()].map(({ Id, Name }) => ({ id: Id, name: Name, mediaType: 'movie', libraryId: 'movies', libraryName: 'Movies' }));
    },
    async updateItem(item) { writes.push(`item ${item.Id}`); items.set(item.Id, structuredClone(item)); },
    async updatePolicy(id, policy) { writes.push(`policy ${id}`); users.find((user) => user.Id === id).Policy = structuredClone(policy); },
  };
}

async function world(t, seerr) {
  const file = path.join(await makeTempDir(t, 'jfa-missing-owners-'), 'grants.json');
  const store = new GrantStore(file);
  await store.load();
  const jellyfin = fakeJellyfin();
  const service = new AccessService(jellyfin, store, undefined, seerr);
  await store.upsertGroup({ id: 'grove', name: 'Grove', userIds: ['ann-id', 'ben-id'] });
  return { file, store, jellyfin, service };
}

const webhook = (userId = 'ben-id', id = '17') => ({
  notificationType: 'MEDIA_AVAILABLE',
  media: { jellyfinMediaId: 'item-1', mediaType: 'movie' },
  request: { id, is4k: false, requestedBy: { jellyfinUserId: userId } },
});

/** The JSON lines written with console.error or console.warn while `run` ran, and what it answered or threw. */
async function logged(t, run) {
  const lines = [];
  const mocks = ['error', 'warn'].map((method) => t.mock.method(console, method, (line) => { lines.push(String(line)); }));
  try {
    return { result: await run(), lines };
  } catch (error) {
    return { error, lines };
  } finally {
    mocks.forEach((mock) => mock.mock.restore());
  }
}
const warnings = (lines) => lines.map((line) => JSON.parse(line)).filter((line) => /no longer has/.test(line.message));

describe('a grant owner whose Jellyfin account was deleted', () => {
  for (const [who, requester] of [['another member', 'ben-id'], ['the deleted member', 'ann-id']]) {
    it(`protects a new title ${who} requested for the household that still lists them`, async (t) => {
      const { store, jellyfin, service } = await world(t);
      jellyfin.remove('ann-id');
      const { error, lines } = await logged(t, () => service.processWebhook(webhook(requester)));
      assert.equal(error, undefined);
      assert.deepEqual(jellyfin.tags(), [TAG]);
      assert.deepEqual(jellyfin.blocked(), ['cal-id'], 'the remaining member keeps access, everyone else is blocked');
      assert.equal(store.get('item-1').sync.state, 'synced');
      assert.deepEqual(store.getGroup('grove').userIds, ['ann-id', 'ben-id'], 'the stored membership is left as it is');

      const [warning, ...others] = warnings(lines);
      assert.equal(others.length, 0);
      assert.equal(warning.level, 'warn');
      assert.equal(warning.itemId, 'item-1');
      assert.deepEqual(warning.groupIds, ['grove']);
      assert.equal(warning.missingOwners, 1);
      assert.equal(lines.join('\n').includes('ann-id'), false, 'the log names the household and grant, not the person');
      assert.deepEqual(service.listGrants()[0].missingOwners, ['ann-id']);
    });
  }

  it('blocks every listed non-administrator when no owner exists any more, and never releases the title', async (t) => {
    const { store, jellyfin, service } = await world(t);
    await service.processWebhook(webhook());
    assert.deepEqual(jellyfin.blocked(), ['cal-id']);
    jellyfin.remove('ann-id');
    jellyfin.remove('ben-id');
    await store.upsertGroup({ id: 'mill', name: 'Mill', userIds: ['cal-id'] });
    await service.processWebhook({ ...webhook('ben-id', '18'), media: { jellyfinMediaId: 'item-2', mediaType: 'movie' } });
    assert.deepEqual(jellyfin.tags('item-2'), [accessTag('item-2')]);
    assert.deepEqual(jellyfin.blocked(accessTag('item-2')), ['cal-id']);
    await service.reconcileAll();
    assert.deepEqual(jellyfin.tags(), [TAG]);
    assert.deepEqual(jellyfin.blocked(), ['cal-id']);
    assert.equal(store.get('item-1').active, true);
  });

  it('repairs a title on the scheduled reconcile and on a replay of its webhook', async (t) => {
    for (const repair of [(service) => service.reconcileAll({ dueOnly: true }), (service) => service.processWebhook(webhook())]) {
      const { store, jellyfin, service } = await world(t);
      await store.grant({ itemId: 'item-1', requestId: '17', userId: 'ben-id', groupIds: ['grove'] });
      jellyfin.remove('ann-id');
      const { error } = await logged(t, () => repair(service));
      assert.equal(error, undefined);
      assert.deepEqual(jellyfin.tags(), [TAG]);
      assert.deepEqual(jellyfin.blocked(), ['cal-id']);
    }
  });

  it('logs the warning once, not on every reconcile, and withdraws it once the member is taken off the household', async (t) => {
    const { jellyfin, service } = await world(t);
    jellyfin.remove('ann-id');
    const first = await logged(t, () => service.processWebhook(webhook()));
    assert.equal(warnings(first.lines).length, 1);
    const again = await logged(t, () => service.reconcileAll());
    assert.equal(again.error, undefined);
    assert.deepEqual(warnings(again.lines), []);
    await service.upsertGroup({ id: 'grove', name: 'Grove', userIds: ['ben-id'] });
    assert.equal(Object.hasOwn(service.listGrants()[0], 'missingOwners'), false);
  });

  it('plans manual grants, bulk grants, group changes and dry runs with the owners that exist, naming the missing ones', async (t) => {
    const { store, jellyfin, service } = await world(t);
    await service.syncLibraryCatalog();
    jellyfin.remove('ann-id');
    const { error } = await logged(t, async () => {
      const manual = { itemId: 'item-1', userIds: [], groupIds: ['grove'] };
      const { plan } = await service.setManualAccess(manual, true);
      assert.deepEqual(plan.owners, ['ben-id']);
      assert.deepEqual(plan.missingOwners, ['ann-id']);
      assert.deepEqual(jellyfin.writes, [], 'a dry run writes nothing');
      assert.deepEqual(store.list(), []);
      await service.setManualAccess(manual);
      assert.deepEqual(jellyfin.blocked(), ['cal-id']);
      await service.setBulkManualAccess({ itemIds: ['item-2'], userIds: [], groupIds: ['grove'] });
      assert.deepEqual(jellyfin.blocked(accessTag('item-2')), ['cal-id']);
      assert.deepEqual(service.listGrants().map((grant) => grant.missingOwners), [['ann-id'], ['ann-id']]);
      assert.deepEqual((await service.planGrant('item-1')).missingOwners, ['ann-id']);
      assert.deepEqual((await service.reconcileAll({ dryRun: true })).map((entry) => entry.missingOwners), [['ann-id'], ['ann-id']]);
    });
    assert.equal(error, undefined);
  });

  it('still refuses an unknown user or household an administrator enters', async (t) => {
    const { jellyfin, store, service } = await world(t);
    await service.syncLibraryCatalog();
    jellyfin.remove('ann-id');
    await assert.rejects(service.upsertGroup({ id: 'grove', name: 'Grove', userIds: ['ann-id', 'ben-id'] }), /user not found/);
    await assert.rejects(service.setManualAccess({ itemId: 'item-1', userIds: ['ann-id'], groupIds: [] }), /user not found/);
    await assert.rejects(service.setBulkManualAccess({ itemIds: ['item-1'], userIds: ['ann-id'], groupIds: [] }), /user not found/);
    await assert.rejects(service.setManualAccess({ itemId: 'item-1', userIds: [], groupIds: ['nowhere'] }), /group not found/);
    assert.deepEqual(store.list(), []);
    assert.deepEqual(jellyfin.writes, []);
  });

  it('backfills a request whose requester was deleted but is still listed in a household', async (t) => {
    const request = {
      id: 17, status: 2, type: 'movie', createdAt: '2026-01-02T00:00:00.000Z',
      requestedBy: { jellyfinUserId: 'ann-id' },
      media: { mediaType: 'movie', tmdbId: 1, status: 5, jellyfinMediaId: 'item-1' },
    };
    const { jellyfin, service } = await world(t, { listRequestsSince: async () => [request], getRequest: async () => request, titleRequests: async () => ({ requests: [] }) });
    jellyfin.remove('ann-id');
    const { result, error } = await logged(t, () => service.backfillRequests(new Date(0)));
    assert.equal(error, undefined);
    assert.deepEqual(result, { scanned: 1, granted: ['item-1'], skipped: 0, failed: 0 });
    assert.deepEqual(jellyfin.blocked(), ['cal-id']);
  });
});

describe('a Jellyfin user list that cannot be trusted', () => {
  const answers = {
    'a failed read': async () => { throw Object.assign(new Error('Jellyfin GET /Users returned 503'), { status: 503 }); },
    'an empty list': async () => [],
    'no body': async () => undefined,
    'an entry without an ID': async () => [{ Id: 'admin-id', Name: 'Admin', Policy: { IsAdministrator: true } }, { Name: 'x', Policy: {} }],
  };
  for (const [name, answer] of Object.entries(answers)) {
    it(`writes nothing, keeps the grant and retries: ${name}`, async (t) => {
      const { store, jellyfin, service } = await world(t);
      jellyfin.answerUsers(answer);
      const { error } = await logged(t, () => service.processWebhook(webhook()));
      assert.ok(error);
      assert.deepEqual(jellyfin.writes, []);
      assert.equal(store.get('item-1').active, true);
      assert.equal(store.get('item-1').sync.state, 'error');
      assert.ok(store.get('item-1').sync.nextRetryAt);
      assert.equal(Object.hasOwn(service.listGrants()[0], 'missingOwners'), false);

      jellyfin.answerUsers(undefined);
      await service.reconcileAll();
      assert.deepEqual(jellyfin.tags(), [TAG]);
      assert.deepEqual(jellyfin.blocked(), ['cal-id']);
    });
  }

  it('does not retire a grant whose item is gone on an empty list', async (t) => {
    const { file, store, jellyfin, service } = await world(t);
    await service.processWebhook(webhook());
    await service.setGrantGroups('item-1', []);
    jellyfin.deleteItem('item-1');
    jellyfin.answerUsers(async () => []);
    const { error } = await logged(t, () => service.revokeRequest('item-1', '17'));
    assert.ok(error);
    assert.equal(store.get('item-1').sync.state, 'error', 'kept until its tag can be cleared from the user policies');
    assert.ok(JSON.parse(await readFile(file, 'utf8')).grants['item-1']);
  });
});
