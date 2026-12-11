import assert from 'node:assert/strict';
import { it } from 'node:test';
import { readFile, writeFile, stat } from 'node:fs/promises';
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
    getServerVersion: async () => '12.4.0',
    getUsers: async () => Object.entries(users).map(([Id, Policy]) => ({ Id, Name: Id, Policy })),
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
for (const [field, value] of [['EnableAllFolders', true], ['EnabledFolders', ['abc-def', 'extra']], ['MaxParentalRating', 18], ['MaxParentalRating', null], ['MaxParentalRating', undefined], ['MaxParentalSubRating', null], ['BlockUnratedItems', []], ...SWITCHES.map(s => [s, true])]) {
  it(`automatically corrects looser ${field}=${JSON.stringify(value)} on tick`, async t => {
    const policy = original(); policy.MaxParentalSubRating = 5;
    const f = await fixture(t, policy); await f.service.applyKidsSync('house');
    const expected = structuredClone(f.users.kid[field]); if (value === undefined) delete f.users.kid[field]; else f.users.kid[field] = value;
    const kept = unmanaged(f.users.kid);
    const before = f.writes.length; await f.service.reconcileKidsPolicies();
    assert.deepEqual(unmanaged(f.users.kid), kept);
    assert.equal(f.writes.length, before + 1); assert.deepEqual(f.users.kid[field], expected); assert.equal(f.service.kidsStatus('house').profiles[0].drift, null);
  });
}
it('reports tighter drift without writing; reapply restores snapshot and adopt accepts only tighter values', async t => {
  const f = await fixture(t); await f.service.applyKidsSync('house'); const kept = unmanaged(f.users.kid); f.users.kid.MaxParentalRating = 7;
  const before = f.writes.length; await f.service.reconcileKidsPolicies(); assert.equal(f.writes.length, before);
  assert.deepEqual(f.service.kidsStatus('house').profiles[0].drift.fields, ['MaxParentalRating']); assert.ok(f.service.kidsWarnings().some(w => /drift/.test(w.explanation)));
  await f.service.kidsProfileAction('kid', 'reapply'); assert.deepEqual(unmanaged(f.users.kid), kept); assert.equal(f.users.kid.MaxParentalRating, 10);
  f.users.kid.MaxParentalRating = 7; await f.service.kidsProfileAction('kid', 'adopt');
  assert.deepEqual(unmanaged(f.users.kid), kept); assert.equal(f.store.getKidsPolicies().kid.applied.MaxParentalRating, 7); assert.ok(f.store.getKidsPolicies().kid.adopted);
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
  const r = f.service.getKidsRestrictions('house'); r.libraries.reviewed['NEWLIB'] = { name: 'New', included: false, decidedAt: new Date().toISOString() };
  await f.service.saveKidsRestrictions('house', r); assert.deepEqual(f.store.getKidsNotices('house'), {});
});
it('refuses administrators and disabled users and safely retries unreachable ticks', async t => {
  const f = await fixture(t); await f.service.applyKidsSync('house'); const before = f.writes.length;
  for (const field of ['IsAdministrator', 'IsDisabled']) { f.users.kid[field] = true; assert.match((await f.service.applyKidsSync('house')).profiles[0].error, /administrator/); await f.service.reconcileKidsPolicies(); f.users.kid[field] = false; }
  f.client.getUser = async () => { throw new Error('offline'); }; await f.service.reconcileKidsPolicies(); assert.equal(f.writes.length, before);
});
it('state survives group saves, retains removed Kids profiles for release, and retains detached baselines after member and group deletion', async t => {
  const f = await fixture(t); await f.service.applyKidsSync('house'); await f.store.updateKidsNotices([{ id: 'new', name: 'New' }]);
  await f.store.setHouseholdKids('house', { profileIds: [] }, { kind: 'root' }); assert.equal(f.service.kidsStatus('house').profiles[0].removedFromKids, true);
  await f.store.upsertGroup({ id: 'house', name: 'Renamed', userIds: ['kid'] }); assert.ok(f.store.getKidsPolicies().kid);
  const loaded = new GrantStore(f.file); await loaded.load(); t.after(() => loaded.close()); assert.deepEqual(loaded.getKidsPolicies(), f.store.getKidsPolicies());
  await f.store.upsertGroup({ id: 'house', name: 'Empty', userIds: [] }); assert.ok(f.store.getKidsPolicies().kid); assert.equal(f.service.kidsStatus().profiles[0].notInHousehold, true);
  await f.store.deleteGroup('house'); const raw = JSON.parse(await readFile(f.file, 'utf8')); assert.equal(raw.kidsLibraryNotices?.house, undefined);
});
it('validates new and existing maps and loads legacy schema 9 without adding maps', async t => {
  const f = await fixture(t); const raw = JSON.parse(await readFile(f.file, 'utf8'));
  for (const key of Object.keys(raw)) if (/^kids|^householdKids/.test(key)) delete raw[key];
  assert.equal(Object.keys(raw).some(key => /^kids|^householdKids/.test(key)), false);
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
  assert.match((await f.service.applyKidsSync('house')).profiles[0].error, /offline/);
  assert.equal(f.service.kidsStatus('house').profiles[0].neverApplied, true);
  assert.deepEqual(f.store.getKidsPolicies().kid.baseline, initial);
  f.client.updatePolicy = update; await f.service.applyKidsSync('house');
  const oldRevision = f.store.getKidsPolicies().kid.appliedRevision;
  const r = f.service.getKidsRestrictions('house'); r.maxParentalRating.score = 7; await f.service.saveKidsRestrictions('house', r);
  f.client.updatePolicy = async () => { throw new Error('offline'); }; assert.equal((await f.service.applyKidsSync('house')).profiles[0].ok, false);
  assert.equal(f.store.getKidsPolicies().kid.appliedRevision, oldRevision);
  f.client.updatePolicy = update; await f.service.kidsProfileAction('kid', 'release'); assert.deepEqual(snapshot(f.users.kid), initial);
});

it('omitted null ratings and reformatted folder IDs have an empty preview and zero idle writes; sub-score support comes from server', async t => {
  const f = await fixture(t); const get = f.client.getUser;
  f.client.getUser = async id => {
    const user = await get(id);
    for (const key of ['MaxParentalRating', 'MaxParentalSubRating']) if (user.Policy[key] == null) delete user.Policy[key];
    user.Policy.EnabledFolders = user.Policy.EnabledFolders.map(id => id.replace(/-/g, '').toUpperCase());
    return user;
  };
  for (const rating of [null, { score: 10, subScore: 4, label: 'Rating' }]) {
    const r = f.service.getKidsRestrictions('house'); r.maxParentalRating = rating;
    await f.service.saveKidsRestrictions('house', r);
    assert.equal((await f.service.applyKidsSync('house')).profiles[0].ok, true);
    if (rating) assert.equal(f.users.kid.MaxParentalSubRating, 4);
    assert.deepEqual((await f.service.previewKidsSync('house')).profiles[0].diff, []);
    const n = f.writes.length, file = await stat(f.file, { bigint: true });
    await f.service.reconcileKidsPolicies();
    assert.equal(f.writes.length, n); assert.equal(f.service.kidsStatus('house').profiles[0].drift, null);
    assert.equal((await stat(f.file, { bigint: true })).mtimeNs, file.mtimeNs);
  }
});
it('ON and ticks skip removed Kids profiles while their baseline remains releasable', async t => {
  const f = await fixture(t); await f.service.applyKidsSync('house');
  await f.store.setHouseholdKids('house', { profileIds: [] }, { kind: 'root' });
  f.users.kid.MaxParentalRating = 18; const n = f.writes.length;
  await f.service.reconcileKidsPolicies('house', true); await f.service.reconcileKidsPolicies();
  assert.equal(f.writes.length, n); assert.ok(f.store.getKidsPolicies().kid);
  await f.store.upsertGroup({ id: 'house', name: 'House', userIds: [] });
  assert.equal(f.service.kidsStatus().profiles[0].notInHousehold, true);
  await f.store.deleteGroup('house'); assert.ok(f.store.getKidsPolicies().kid);
  const reloaded = new GrantStore(f.file); await reloaded.load(); t.after(() => reloaded.close()); assert.ok(reloaded.getKidsPolicies().kid);
  await f.service.kidsProfileAction('kid', 'release'); assert.deepEqual(f.store.getKidsPolicies(), {});
});
it('prunes a genuinely deleted user only after two healthy list-confirmed ticks', async t => {
  const { JellyfinError } = await import('../dist/jellyfin.js');
  const f = await fixture(t); await f.service.applyKidsSync('house');
  await f.store.upsertGroup({ id: 'other', name: 'Other', userIds: ['second'] }); await f.store.deleteGroup('house');
  assert.ok(f.service.kidsWarnings().some(w => /no household/.test(w.explanation)));
  f.client.getUser = async () => { throw new Error('offline'); }; await f.service.reconcileKidsPolicies(); assert.ok(f.store.getKidsPolicies().kid);
  f.client.getUser = async () => { throw new JellyfinError('gone', 404); };
  f.client.getUsers = async () => [{ Id: 'SECOND', Name: 'Second', Policy: {} }];
  await f.service.reconcileKidsPolicies(); assert.ok(f.store.getKidsPolicies().kid);
  await assert.rejects(f.service.kidsProfileAction('kid', 'release'), /gone/); assert.ok(f.store.getKidsPolicies().kid);
  await f.service.reconcileKidsPolicies(undefined, true); assert.ok(f.store.getKidsPolicies().kid);
  await f.service.reconcileKidsPolicies(); assert.deepEqual(f.store.getKidsPolicies(), {});
});
it('unchanged tighter drift retains detectedAt and does not save grants.json', async t => {
  const f = await fixture(t); await f.service.applyKidsSync('house'); f.users.kid.MaxParentalRating = 7;
  await f.service.reconcileKidsPolicies(); const drift = f.store.getKidsPolicies().kid.drift; const file = await stat(f.file, { bigint: true });
  await f.service.reconcileKidsPolicies();
  assert.deepEqual(f.store.getKidsPolicies().kid.drift, drift); assert.equal((await stat(f.file, { bigint: true })).mtimeNs, file.mtimeNs);
  f.users.kid.EnablePublicSharing = false; f.users.kid.EnabledFolders = []; await f.service.reconcileKidsPolicies();
  assert.deepEqual(f.store.getKidsPolicies().kid.drift.fields, ['EnabledFolders', 'MaxParentalRating']);
});
it('preview/apply isolate refusals and failures; failed visible counts preserve successful application', async t => {
  const f = await fixture(t); await f.store.setHouseholdKids('house', { profileIds: ['kid', 'second'] }, { kind: 'root' });
  f.users.kid.IsAdministrator = true;
  let result = await f.service.previewKidsSync('house'); assert.equal(result.profiles[0].ok, false); assert.equal(result.profiles[0].status, 409); assert.equal(result.profiles[1].ok, true);
  f.client.kidsVisibleCount = async () => { throw new Error('offline counts'); };
  result = await f.service.applyKidsSync('house'); assert.equal(result.profiles[0].ok, false); assert.equal(result.profiles[1].ok, true);
  assert.match(result.profiles[1].visibleCounts[0].error, /unavailable/); assert.ok(f.store.getKidsPolicies().second);
  f.client.getUser = async id => { if (id === 'kid') throw new Error('offline'); return { Id: id, Name: id, Policy: f.users[id] }; };
  result = await f.service.applyKidsSync('house'); assert.equal(result.profiles[0].ok, false); assert.equal(result.profiles[1].ok, true);
});
it('rating lookup matches normalized names on both server and item while preserving exact NC-17', () => {
  const data = { libraries: [{ ...libraries[0], items: [{ Id: 'a', Type: 'Movie', OfficialRating: '12' }, { Id: 'b', Type: 'Movie', OfficialRating: 'NC-17' }] }], ratings: [{ Name: 'XX-12', Value: 12 }, { Name: 'NC-17', Value: 18 }, { Name: '17', Value: 7 }] };
  assert.equal(survey(data, 10, [])[0].aboveMax, 2);
});
it('catalog notices discard deleted libraries, avoid empty maps and skip identical saves', async t => {
  const f = await fixture(t); const before = await stat(f.file, { bigint: true });
  await f.store.updateKidsNotices(libraries); assert.equal((await stat(f.file, { bigint: true })).mtimeNs, before.mtimeNs);
  let raw = JSON.parse(await readFile(f.file)); assert.equal(raw.kidsLibraryNotices, undefined);
  await f.store.updateKidsNotices([{ id: 'new', name: 'New' }]); const changed = await stat(f.file, { bigint: true });
  await f.store.updateKidsNotices([{ id: 'new', name: 'New' }]); assert.equal((await stat(f.file, { bigint: true })).mtimeNs, changed.mtimeNs);
  await f.store.updateKidsNotices([]); raw = JSON.parse(await readFile(f.file)); assert.equal(raw.kidsLibraryNotices, undefined);
});
it('rejects invalid policies and notices before mutation or saving, including unknown Jellyfin unrated types', async t => {
  const f = await fixture(t); const raw = await readFile(f.file, 'utf8');
  f.users.kid.BlockUnratedItems = ['UnexpectedType'];
  const result = await f.service.applyKidsSync('house'); assert.equal(result.profiles[0].ok, false); assert.match(result.profiles[0].error, /invalid/);
  assert.equal(f.writes.length, 0); assert.equal(await readFile(f.file, 'utf8'), raw); assert.deepEqual(f.store.getKidsPolicies(), {});
  await assert.rejects(f.store.setKidsPolicy('kid', { baseline: { BlockedTags: [] } }), /invalid/);
  await assert.rejects(f.store.updateKidsNotices([{ id: 'new', name: 42 }]), /invalid/);
  assert.equal(await readFile(f.file, 'utf8'), raw); const reload = new GrantStore(f.file); await reload.load(); t.after(() => reload.close());
});
it('looser correction writes an explicit safe switch even when the applied snapshot omitted that key', async t => {
  const f = await fixture(t); await f.service.applyKidsSync('house'); const state = f.store.getKidsPolicies().kid;
  delete state.applied.EnablePublicSharing; await f.store.setKidsPolicy('kid', state); f.users.kid.EnablePublicSharing = true;
  await f.service.reconcileKidsPolicies(); assert.equal(Object.hasOwn(f.writes.at(-1), 'EnablePublicSharing'), true); assert.equal(f.writes.at(-1).EnablePublicSharing, false);
});
it('root refusals use 409 and per-profile conflicts preserve their status; detached policies are listed globally', async t => {
  const { makeServers } = await import('../dist/server.js');
  const f = await fixture(t); const server = makeServers(f.service, { admin: 'synthetic-admin-token', webhook: 'synthetic-webhook-token' }).admin;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => new Promise(resolve => server.close(resolve)));
  const call = async (path, method = 'POST') => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { Authorization: 'Bearer synthetic-admin-token', 'Content-Type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) });
    return { status: response.status, body: await response.json() };
  };
  await f.service.applyKidsSync('house');
  for (const field of ['IsAdministrator', 'IsDisabled']) {
    f.users.kid[field] = true;
    assert.equal((await call('/v1/kids/profiles/kid/drift/reapply')).status, 409);
    const result = await call('/v1/groups/house/kids/sync/apply'); assert.equal(result.status, 200); assert.equal(result.body.profiles[0].status, 409);
    f.users.kid[field] = false;
  }
  f.users.kid.MaxParentalRating = 18; assert.equal((await call('/v1/kids/profiles/kid/drift/adopt')).status, 409);
  await f.store.setHouseholdKids('house', { enabled: false }, { kind: 'root' });
  assert.equal((await call('/v1/groups/house/kids/sync/apply')).status, 409);
  assert.equal((await call('/v1/kids/profiles/kid/drift/reapply')).status, 409);
  await f.store.setHouseholdKids('house', { profileIds: [] }, { kind: 'root' });
  for (const action of ['reapply', 'adopt']) { const answer = await call('/v1/kids/profiles/kid/drift/' + action); assert.equal(answer.status, 409); assert.equal(answer.body.code, 'kids_profile_removed'); }
  await f.store.deleteGroup('house'); const global = await call('/v1/kids/status', 'GET'); assert.equal(global.status, 200); assert.equal(global.body.profiles[0].notInHousehold, true);
  assert.equal((await call('/v1/kids/profiles/kid/release')).status, 200);
});
it('Retry apply after revision zero applies the current template instead of the journal baseline', async t => {
  const f = await fixture(t); const update = f.client.updatePolicy;
  const r = f.service.getKidsRestrictions('house'); r.maxParentalRating.score = 7; await f.service.saveKidsRestrictions('house', r);
  f.client.updatePolicy = async () => { throw new Error('offline'); }; await f.service.applyKidsSync('house');
  assert.equal(f.store.getKidsPolicies().kid.appliedRevision, 0);
  f.client.updatePolicy = update; await f.service.kidsProfileAction('kid', 'reapply'); assert.equal(f.users.kid.MaxParentalRating, 7); assert.equal(f.store.getKidsPolicies().kid.appliedRevision, r.revision + 1);
});
it('invalid live unrated values cannot corrupt adopted or reconciled state', async t => {
  const f = await fixture(t); await f.service.applyKidsSync('house');
  const before = await readFile(f.file, 'utf8'), n = f.writes.length;
  f.users.kid.BlockUnratedItems.push('UnexpectedType');
  await assert.rejects(f.service.kidsProfileAction('kid', 'adopt'), /invalid/);
  await f.service.reconcileKidsPolicies();
  assert.equal(f.writes.length, n); assert.equal(await readFile(f.file, 'utf8'), before);
});

it('all-404 misconfiguration never prunes baselines without a healthy corroborating user list', async t => {
  const { JellyfinError } = await import('../dist/jellyfin.js');
  const f = await fixture(t); await f.store.setHouseholdKids('house', { profileIds: ['kid', 'second'] }, { kind: 'root' }); await f.service.applyKidsSync('house');
  const before = f.store.getKidsPolicies();
  f.client.getUser = async () => { throw new JellyfinError('misrouted', 404); };
  for (const getUsers of [async () => { throw new JellyfinError('wrong prefix', 404); }, async () => [], async () => [{ Id: 'stranger', Policy: {} }], async () => [{ Id: 'kid', Policy: {} }, { Id: 'second', Policy: {} }]]) {
    f.client.getUsers = getUsers;
    await f.service.reconcileKidsPolicies(); await f.service.reconcileKidsPolicies();
    assert.deepEqual(f.store.getKidsPolicies(), before);
    assert.ok(f.service.kidsWarnings().some(w => /independently confirmed/.test(w.explanation)));
  }
});
it('failed or contradictory deletion confirmation resets the two-tick evidence', async t => {
  const { JellyfinError } = await import('../dist/jellyfin.js');
  const f = await fixture(t); await f.service.applyKidsSync('house'); const getUser = f.client.getUser;
  f.client.getUser = async () => { throw new JellyfinError('gone', 404); };
  f.client.getUsers = async () => [{ Id: 'second', Policy: {} }];
  await f.service.reconcileKidsPolicies(); assert.ok(f.store.getKidsPolicies().kid);
  f.client.getUsers = async () => []; await f.service.reconcileKidsPolicies();
  f.client.getUsers = async () => [{ Id: 'second', Policy: {} }]; await f.service.reconcileKidsPolicies(); assert.ok(f.store.getKidsPolicies().kid);
  f.client.getUser = getUser; await f.service.reconcileKidsPolicies();
  f.client.getUser = async () => { throw new JellyfinError('gone', 404); }; await f.service.reconcileKidsPolicies(); assert.ok(f.store.getKidsPolicies().kid);
  await f.service.reconcileKidsPolicies(); assert.equal(f.store.getKidsPolicies().kid, undefined);
});
for (const version of ['10.11', '10.11.11', '12.4.0', '10.11.11-rc1', '12.4.0+build', '13.0.0', '10.10.99', 'future', '13.0-preview']) {
  it(`sub-score support is numeric or positively evidenced for ${version}`, async t => {
    const f = await fixture(t); f.client.getServerVersion = async () => version;
    f.client.getUsers = async () => [{ Id: 'second', Policy: {} }];
    const restrictions = f.service.getKidsRestrictions('house'); restrictions.maxParentalRating.subScore = 3;
    await f.service.saveKidsRestrictions('house', restrictions);
    const knownNumeric = ['10.11', '10.11.11', '12.4.0', '10.11.11-rc1', '12.4.0+build', '13.0.0', '13.0-preview'].includes(version);
    const preview = (await f.service.previewKidsSync('house')).profiles[0];
    const applied = (await f.service.applyKidsSync('house')).profiles[0];
    assert.equal(applied.ok, knownNumeric); assert.equal(preview.ok, knownNumeric);
    if (knownNumeric) assert.equal(f.users.kid.MaxParentalSubRating, 3);
    else { assert.equal(applied.status, 409); assert.match(applied.error, /sub-rating support is not confirmed/); assert.equal(f.writes.length, 0); assert.deepEqual(f.store.getKidsPolicies(), {}); }
  });
}
it('an unparseable version can confirm support through another user policy without unconditional writes', async t => {
  const f = await fixture(t); f.client.getServerVersion = async () => 'future';
  f.client.getUsers = async () => [{ Id: 'second', Policy: { MaxParentalSubRating: null } }];
  const r = f.service.getKidsRestrictions('house'); r.maxParentalRating.subScore = 3; await f.service.saveKidsRestrictions('house', r);
  assert.equal((await f.service.applyKidsSync('house')).profiles[0].ok, true); assert.equal(f.users.kid.MaxParentalSubRating, 3);
  f.client.getUsers = async () => [{ Id: 'second', Policy: {} }];
  r.maxParentalRating.subScore = null; await f.service.saveKidsRestrictions('house', r); await f.service.applyKidsSync('house');
  assert.equal(Object.hasOwn(f.writes.at(-1), 'MaxParentalSubRating'), false);
});
it('removed Kids profiles reject Re-apply and Adopt and clear drift on removal, membership changes, and reload', async t => {
  const f = await fixture(t); await f.service.applyKidsSync('house'); f.users.kid.MaxParentalRating = 7; await f.service.reconcileKidsPolicies();
  assert.ok(f.store.getKidsPolicies().kid.drift);
  await f.store.setHouseholdKids('house', { profileIds: [] }, { kind: 'root' }); assert.equal(f.store.getKidsPolicies().kid.drift, undefined);
  const n = f.writes.length;
  for (const action of ['reapply', 'adopt']) await assert.rejects(f.service.kidsProfileAction('kid', action), e => e.code === 'kids_profile_removed');
  assert.equal(f.writes.length, n);
  await f.store.setHouseholdKids('house', { profileIds: ['kid'] }, { kind: 'root' }); await f.service.reconcileKidsPolicies(); assert.ok(f.store.getKidsPolicies().kid.drift);
  await f.store.upsertGroup({ id: 'house', name: 'House', userIds: ['second'] }); assert.equal(f.store.getKidsPolicies().kid.drift, undefined);
  const raw = JSON.parse(await readFile(f.file, 'utf8')); raw.kidsProfilePolicies.kid.drift = { fields: ['MaxParentalRating'], looser: false, detectedAt: new Date().toISOString() }; await writeFile(f.file, JSON.stringify(raw));
  const reload = new GrantStore(f.file); await reload.load(); t.after(() => reload.close()); assert.equal(reload.getKidsPolicies().kid.drift, undefined);
});

it('app permissions fail closed on missing or malformed restriction state', async t => {
  const f = await fixture(t);
  for (const value of [null, {}, { householdApp: { getThis: true, discover: true } }, { ...f.service.getKidsRestrictions('house'), householdApp: { getThis: 'true', discover: true } }]) {
    const getRestrictions = f.store.getKidsRestrictions;
    f.store.getKidsRestrictions = () => value;
    const service = f.service;
    assert.equal(service.kidsAppAllowed('house', 'getThis'), false);
    assert.equal(service.kidsAppAllowed('house', 'discover'), false);
    f.store.getKidsRestrictions = getRestrictions;
  }
});
