import assert from 'node:assert/strict';
import { it } from 'node:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { GrantStore } from '../dist/store.js';
import { AccessService } from '../dist/access-service.js';
import { offSwitches, SWITCHES, survey } from '../dist/kids-restrictions.js';
import { snapshot, MANAGED_KEYS } from '../dist/kids-policy.js';
import { makeTempDir } from './support/temp-dir.mjs';

const libraries = [{ id: 'abc-def', name: '<b>Films</b>', items: [], collectionType: 'movies' }];
const original = () => ({ ...offSwitches(), EnableAllFolders: false, EnabledFolders: ['abc-def'], MaxParentalRating: 10, MaxParentalSubRating: null, BlockUnratedItems: ['Movie', 'Series'], BlockedTags: ['keep'], AllowedTags: ['allowed'], IsHidden: true, IsDisabled: false, IsAdministrator: false, EnabledDevices: ['device'], FutureField: { exact: ['bytes', 123] } });
async function fixture(t, policy = original()) {
  const file = path.join(await makeTempDir(t, 'kids-sync-'), 'grants.json');
  const store = new GrantStore(file); await store.load(); t.after(() => store.close());
  await store.upsertGroup({ id: 'house', name: 'House', userIds: ['kid', 'second'] });
  await store.setHouseholdKids('house', { enabled: true, profileIds: ['kid'] }, { kind: 'root' });
  const writes = []; const counts = [];
  const users = { kid: structuredClone(policy), second: original() };
  const client = {
    getUser: async id => ({ Id: id, Name: '<img src=x>', Policy: structuredClone(users[id]) }),
    fetchKidsSurvey: async () => ({ libraries, ratings: [{ Name: 'PG', Value: 10 }] }),
    getVirtualFolders: async () => libraries.map(l => ({ ItemId: l.id, Name: l.name })),
    updatePolicy: async (id, value) => { writes.push(structuredClone(value)); users[id] = structuredClone(value); },
    kidsVisibleCount: async (userId, libraryId) => { counts.push([userId, libraryId]); return 3; },
  };
  const service = new AccessService(client, store);
  await service.importKidsRestrictions('house', 'kid');
  return { store, file, service, client, writes, counts, users };
}
const unmanaged = policy => Object.fromEntries(Object.entries(policy).filter(([key]) => !MANAGED_KEYS.includes(key)));
it('import then preview is empty; all-libraries conversion has only its expected diff; IDs compare normalized', async t => {
  const f = await fixture(t);
  f.users.kid.EnabledFolders = ['ABCDEF'];
  assert.deepEqual((await f.service.previewKidsSync('house')).profiles[0].diff, []);
  f.users.kid.EnableAllFolders = true;
  f.users.kid.EnabledFolders = []; // Jellyfin ignores this list for all-library users.
  await f.service.importKidsRestrictions('house', 'kid');
  const preview = (await f.service.previewKidsSync('house')).profiles[0];
  assert.deepEqual(preview.diff.map(d => d.field), ['EnableAllFolders']);
  assert.equal(preview.expectedAllLibrariesConversion, true);
});
it('preserves every unmanaged field, records baseline once and restores it exactly on release', async t => {
  const f = await fixture(t); const baseline = snapshot(f.users.kid); const before = unmanaged(f.users.kid);
  const r = f.service.getKidsRestrictions('house'); r.maxParentalRating.score = 7; r.libraries.included = []; r.libraries.reviewed['abc-def'].included = false;
  await f.service.saveKidsRestrictions('house', r); assert.equal(f.writes.length, 0);
  assert.equal(f.service.kidsStatus('house').profiles[0].neverApplied, true);
  const result = await f.service.applyKidsSync('house');
  assert.deepEqual(result.profiles[0].visibleCounts, [{ libraryId: 'abc-def', count: 3 }]);
  assert.deepEqual(f.counts, [['kid', 'abc-def']]);
  assert.deepEqual(unmanaged(f.users.kid), before); assert.equal(f.users.kid.MaxParentalRating, 7);
  await f.service.applyKidsSync('house'); assert.deepEqual(f.store.getKidsPolicies().kid.baseline, baseline);
  const next = f.service.getKidsRestrictions('house'); next.maxParentalRating.score = 8;
  const n = f.writes.length; await f.service.saveKidsRestrictions('house', next);
  assert.equal(f.writes.length, n); assert.equal(f.service.kidsStatus('house').profiles[0].pendingChanges, true);
  await f.service.kidsProfileAction('kid', 'release');
  assert.deepEqual(snapshot(f.users.kid), baseline); assert.deepEqual(unmanaged(f.users.kid), before); assert.deepEqual(f.store.getKidsPolicies(), {});
});
for (const [field, value] of [['EnableAllFolders', true], ['EnabledFolders', ['abc-def', 'extra']], ['MaxParentalRating', 18], ['MaxParentalRating', null], ['MaxParentalSubRating', null], ['BlockUnratedItems', []], ...SWITCHES.map(s => [s, true])]) {
  it(`automatically corrects looser ${field}=${JSON.stringify(value)} on tick`, async t => {
    const policy = original(); policy.MaxParentalSubRating = 5;
    const f = await fixture(t, policy); await f.service.applyKidsSync('house');
    const expected = structuredClone(f.users.kid[field]); f.users.kid[field] = value;
    const before = f.writes.length; await f.service.reconcileKidsPolicies();
    assert.equal(f.writes.length, before + 1); assert.deepEqual(f.users.kid[field], expected); assert.equal(f.service.kidsStatus('house').profiles[0].drift, null);
  });
}
it('reports tighter drift without writing; reapply restores snapshot and adopt accepts only tighter values', async t => {
  const f = await fixture(t); await f.service.applyKidsSync('house'); f.users.kid.MaxParentalRating = 7;
  const before = f.writes.length; await f.service.reconcileKidsPolicies(); assert.equal(f.writes.length, before);
  assert.deepEqual(f.service.kidsStatus('house').profiles[0].drift.fields, ['MaxParentalRating']); assert.ok(f.service.kidsWarnings().some(w => /drift/.test(w.explanation)));
  await f.service.kidsProfileAction('kid', 'reapply'); assert.equal(f.users.kid.MaxParentalRating, 10);
  f.users.kid.MaxParentalRating = 7; await f.service.kidsProfileAction('kid', 'adopt');
  assert.equal(f.store.getKidsPolicies().kid.applied.MaxParentalRating, 7); assert.ok(f.store.getKidsPolicies().kid.adopted);
  await f.service.reconcileKidsPolicies(); assert.equal(f.service.kidsStatus('house').profiles[0].drift, null);
  f.users.kid.MaxParentalRating = 18; await assert.rejects(f.service.kidsProfileAction('kid', 'adopt'), /looser/);
});
it('mixed drift fixes only looser values, preserving tighter changes even within the same list', async t => {
  const f = await fixture(t); await f.service.applyKidsSync('house');
  f.users.kid.EnabledFolders = ['extra']; f.users.kid.BlockUnratedItems = ['Movie', 'Other']; f.users.kid.MaxParentalRating = 7; f.users.kid.EnablePublicSharing = true;
  await f.service.reconcileKidsPolicies();
  assert.deepEqual(f.users.kid.EnabledFolders, []); assert.deepEqual(f.users.kid.BlockUnratedItems.sort(), ['Movie', 'Other', 'Series']);
  assert.equal(f.users.kid.MaxParentalRating, 7); assert.equal(f.users.kid.EnablePublicSharing, false);
  assert.deepEqual(f.service.kidsStatus('house').profiles[0].drift.fields, ['EnabledFolders', 'MaxParentalRating', 'BlockUnratedItems']);
});
it('OFF writes nothing and pauses drift; ON restores snapshots; newly added profiles remain unapplied', async t => {
  const f = await fixture(t); await f.service.applyKidsSync('house'); const before = f.writes.length;
  await f.store.setHouseholdKids('house', { enabled: false }, { kind: 'root' }); f.users.kid.MaxParentalRating = 18;
  await f.service.reconcileKidsPolicies(); assert.equal(f.writes.length, before); await assert.rejects(f.service.applyKidsSync('house'), /off/);
  await f.store.setHouseholdKids('house', { enabled: true, profileIds: ['kid', 'second'] }, { kind: 'root' });
  await f.service.reconcileKidsPolicies('house', true); assert.equal(f.users.kid.MaxParentalRating, 10);
  assert.equal(f.service.kidsStatus('house').profiles.find(p => p.userId === 'second').neverApplied, true);
});
it('notices exclude new libraries, dismiss hides and review clears them', async t => {
  const f = await fixture(t); f.client.getVirtualFolders = async () => [{ ItemId: 'new-lib', Name: '<script>literal</script>' }];
  await f.service.syncKidsLibraryNotices(); assert.equal(f.service.kidsStatus('house').libraryNotices.length, 1);
  assert.ok(f.service.kidsWarnings().some(w => /libraries/.test(w.explanation)));
  await f.service.applyKidsSync('house'); assert.deepEqual(f.users.kid.EnabledFolders, ['abc-def']);
  await f.service.dismissKidsNotice('house', 'NEWLIB'); assert.equal(f.service.kidsStatus('house').libraryNotices.length, 0);
  const r = f.service.getKidsRestrictions('house'); r.libraries.reviewed['new-lib'] = { name: 'New', included: false, decidedAt: new Date().toISOString() };
  await f.service.saveKidsRestrictions('house', r); assert.deepEqual(f.store.getKidsNotices('house'), {});
});
it('refuses administrators and disabled users and safely retries unreachable ticks', async t => {
  const f = await fixture(t); await f.service.applyKidsSync('house'); const before = f.writes.length;
  for (const field of ['IsAdministrator', 'IsDisabled']) { f.users.kid[field] = true; await assert.rejects(f.service.applyKidsSync('house'), /administrator/); await f.service.reconcileKidsPolicies(); f.users.kid[field] = false; }
  f.client.getUser = async () => { throw new Error('offline'); }; await f.service.reconcileKidsPolicies(); assert.equal(f.writes.length, before);
});
it('state survives group saves, retains removed Kids profiles for release, and prunes members and deleted groups', async t => {
  const f = await fixture(t); await f.service.applyKidsSync('house'); await f.store.updateKidsNotices([{ id: 'new', name: 'New' }]);
  await f.store.setHouseholdKids('house', { profileIds: [] }, { kind: 'root' }); assert.equal(f.service.kidsStatus('house').profiles[0].removedFromKids, true);
  await f.store.upsertGroup({ id: 'house', name: 'Renamed', userIds: ['kid'] }); assert.ok(f.store.getKidsPolicies().kid);
  const loaded = new GrantStore(f.file); await loaded.load(); t.after(() => loaded.close()); assert.deepEqual(loaded.getKidsPolicies(), f.store.getKidsPolicies());
  await f.store.upsertGroup({ id: 'house', name: 'Empty', userIds: [] }); assert.deepEqual(f.store.getKidsPolicies(), {});
  await f.store.deleteGroup('house'); const raw = JSON.parse(await readFile(f.file, 'utf8')); assert.equal(raw.kidsLibraryNotices?.house, undefined);
});
it('validates new and existing maps and loads legacy schema 9 without adding maps', async t => {
  const f = await fixture(t); const raw = JSON.parse(await readFile(f.file, 'utf8'));
  delete raw.kidsRestrictions; delete raw.householdKids;
  for (const [key, value] of [['kidsRestrictions', []], ['kidsProfilePolicies', { kid: { applied: { BlockedTags: [] } } }], ['kidsLibraryNotices', { house: { lib: { name: 'x', firstSeenAt: 3 } } }]]) {
    await writeFile(f.file, JSON.stringify({ ...raw, [key]: value })); const invalid = new GrantStore(f.file); await assert.rejects(invalid.load(), /invalid|restrictions/);
  }
  await writeFile(f.file, JSON.stringify(raw)); const legacy = new GrantStore(f.file); await legacy.load(); t.after(() => legacy.close()); assert.deepEqual(JSON.parse(await readFile(f.file, 'utf8')), raw);
});
it('rating lookup prefers exact NC-17 before stripping country prefixes', () => {
  const result = survey({ libraries: [{ ...libraries[0], items: [{ Id: 'x', Type: 'Movie', OfficialRating: 'NC-17' }] }], ratings: [{ Name: 'NC-17', Value: 18 }, { Name: '17', Value: 7 }] }, 10, []);
  assert.equal(result[0].aboveMax, 1);
});

it('root API routes validate input, expose status and delegate explicit actions', async t => {
  const { makeServers } = await import('../dist/server.js');
  const f = await fixture(t);
  const server = makeServers(f.service, { admin: 'synthetic-admin-token', webhook: 'synthetic-webhook-token' }).admin;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => new Promise(resolve => server.close(resolve)));
  const call = async (path, method = 'POST', body = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { Authorization: 'Bearer synthetic-admin-token', 'Content-Type': 'application/json' }, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await call('/v1/groups/house/kids/sync/preview')).status, 200);
  assert.equal((await call('/v1/groups/HOUSE/kids/sync/apply')).status, 200);
  assert.equal((await call('/v1/groups/HOUSE/kids/status', 'GET')).body.profiles[0].appliedRevision, 1);
  for (const action of ['drift/reapply', 'drift/adopt', 'release']) assert.equal((await call('/v1/kids/profiles/KID/' + action)).status, 200);
  for (const path of ['/v1/groups/constructor/kids/sync/apply', '/v1/kids/profiles/__proto__/release', '/v1/groups/house/kids/library-notices/prototype/dismiss']) assert.equal((await call(path)).status, 400);
  assert.equal((await call('/v1/groups/house/kids/sync/apply', 'POST', { surprise: true })).status, 400);
});
it('toggle ON invokes snapshot reapply, OFF never invokes it; view lookups abort on close', async t => {
  const { KidsAdmin } = await import('../dist/kids-admin.js');
  const f = await fixture(t); await f.service.applyKidsSync('house');
  const users = () => Promise.resolve([{ Id: 'kid', Name: 'Kid', Policy: f.users.kid }]);
  const admin = new KidsAdmin({ store: f.store, jellyfin: { getUsers: users }, onEnabled: id => f.service.reconcileKidsPolicies(id, true) }); t.after(() => admin.close());
  const count = f.writes.length; await admin.update('house', { enabled: false }); assert.equal(f.writes.length, count);
  f.users.kid.MaxParentalRating = 18; await admin.update('house', { enabled: true }); assert.equal(f.users.kid.MaxParentalRating, 10);
  let signal;
  const slow = new KidsAdmin({ store: f.store, jellyfin: { getUsers: s => { signal = s; return new Promise(resolve => s.addEventListener('abort', () => resolve([]), { once: true })); } } });
  const pending = slow.update('house', { enabled: false });
  while (!signal) await new Promise(resolve => setImmediate(resolve));
  slow.close(); await pending; assert.equal(signal.aborted, true);
});
it('aborts the best-effort users view at its deadline', async t => {
  const { KidsAdmin } = await import('../dist/kids-admin.js');
  const f = await fixture(t); let signal;
  const admin = new KidsAdmin({ store: f.store, jellyfin: { getUsers: s => { signal = s; return new Promise(resolve => s.addEventListener('abort', () => resolve([]), { once: true })); } } }); t.after(() => admin.close());
  await admin.update('house', { enabled: false }); assert.equal(signal.aborted, true);
});
it('release removes managed keys absent from the first baseline and preserves fresh unmanaged edits', async t => {
  const p = original(); delete p.MaxParentalSubRating; delete p.MaxParentalRating;
  const f = await fixture(t, p); await f.service.applyKidsSync('house'); f.users.kid.BlockedTags.push('new-tag');
  await f.service.kidsProfileAction('kid', 'release'); assert.equal(Object.hasOwn(f.users.kid, 'MaxParentalRating'), false); assert.equal(Object.hasOwn(f.users.kid, 'MaxParentalSubRating'), false);
  assert.deepEqual(f.users.kid.BlockedTags, ['keep', 'new-tag']);
});
it('failed applies retain the original baseline without advancing applied revision and can be retried or released', async t => {
  const f = await fixture(t); const initial = snapshot(f.users.kid); const update = f.client.updatePolicy;
  f.client.updatePolicy = async () => { throw new Error('offline'); };
  await assert.rejects(f.service.applyKidsSync('house'), /offline/);
  assert.equal(f.service.kidsStatus('house').profiles[0].neverApplied, true);
  assert.deepEqual(f.store.getKidsPolicies().kid.baseline, initial);
  f.client.updatePolicy = update; await f.service.applyKidsSync('house');
  const oldRevision = f.store.getKidsPolicies().kid.appliedRevision;
  const r = f.service.getKidsRestrictions('house'); r.maxParentalRating.score = 7; await f.service.saveKidsRestrictions('house', r);
  f.client.updatePolicy = async () => { throw new Error('offline'); }; await assert.rejects(f.service.applyKidsSync('house'));
  assert.equal(f.store.getKidsPolicies().kid.appliedRevision, oldRevision);
  f.client.updatePolicy = update; await f.service.kidsProfileAction('kid', 'release'); assert.deepEqual(snapshot(f.users.kid), initial);
});
