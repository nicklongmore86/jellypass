import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AccessService } from '../dist/access-service.js';
import { JellyfinClient } from '../dist/jellyfin.js';
import { GrantStore } from '../dist/store.js';
import { makeServers } from '../dist/server.js';
import { importPolicy, offSwitches, presets, survey, UNRATED_TYPES, validateRestrictions } from '../dist/kids-restrictions.js';
import { makeTempDir } from './support/temp-dir.mjs';

const ratings = [{ Name: 'G', Value: 7 }, { Name: 'PG', Value: 10 }, { Name: 'PG-13', Value: 13 }, { Name: 'R', Value: 17 }, { Name: 'NR', Value: 0 }];
const item = (Id, OfficialRating, Type = 'Movie', Genres = []) => ({ Id, Name: Id, Type, ...(OfficialRating === undefined ? {} : { OfficialRating }), Genres });
const libraries = [
  { id: 'films', name: 'Cinema', collectionType: 'movies', items: [item('a', 'G'), item('b', 'R'), item('c', 'NR'), item('d'), item('e', 'unknown')] },
  { id: 'shows', name: 'Stories', collectionType: 'tvshows', items: [item('s', 'PG', 'Series')] },
  { id: 'tv', name: 'Broadcast', collectionType: 'livetv', items: [item('t', 'G', 'LiveTvChannel')] },
  { id: 'audio', name: 'Audio', collectionType: 'music', items: [] },
  { id: 'sport', name: 'Matches', collectionType: 'movies', items: [item('sp', 'G', 'Movie', ['Sports'])] },
  { id: 'adult', name: 'Late cinema', collectionType: 'movies', items: [item('ad', 'R')] },
  { id: 'boxes', name: 'Collections', collectionType: 'boxsets', items: [item('bo', 'G')] },
  { id: 'home', name: 'Home', collectionType: 'homevideos', items: [item('ho', undefined, 'Video')] },
];
const snapshot = { libraries, ratings };
const draft = () => ({ libraries: { included: ['shows'], reviewed: { shows: { name: 'Stories', included: true, decidedAt: '2026-01-01T00:00:00.000Z' } } }, maxParentalRating: { score: 10, label: 'PG' }, blockUnratedItems: ['Movie', 'Series'], switches: offSwitches(), householdApp: { getThis: false, discover: false } });
const policy = { EnableAllFolders: false, EnabledFolders: ['shows'], MaxParentalRating: 10, MaxParentalSubRating: 2, BlockUnratedItems: ['Movie', 'Trailer'], ...offSwitches(), EnablePublicSharing: true, EnableLiveTvAccess: true };

async function fixture(t) {
  const file = path.join(await makeTempDir(t, 'kids-survey-'), 'grants.json');
  const store = new GrantStore(file); await store.load(); await store.upsertGroup({ id: 'house', name: 'House', userIds: [] });
  return { file, store };
}

describe('Kids survey and restrictions', () => {
  it('counts NR, absent and unscored ratings as unrated, without double counting hidden items', () => {
    const [row] = survey(snapshot, 10, ['Movie']);
    assert.deepEqual({ count: row.itemCount, histogram: row.ratingHistogram, unrated: row.unratedCount, share: row.unratedShare, above: row.aboveMax, rating: row.hiddenByRating, noRating: row.hiddenByUnrated, hidden: row.estimatedHidden }, { count: 5, histogram: { G: 1, R: 1, NR: 1, '(unrated)': 1, unknown: 1 }, unrated: 3, share: 0.6, above: 1, rating: 1, noRating: 3, hidden: 4 });
    assert.deepEqual(row.warnings, ['Block unrated hides 3 of 5 here']);
    assert.equal(survey(snapshot, null, [])[0].estimatedHidden, 0);
    assert.equal(survey(snapshot, 7, ['Series'])[1].estimatedHidden, 1);
    assert.equal(survey(snapshot, 17, ['Movie'])[0].estimatedHidden, 3);
    assert.equal(survey(snapshot, 0, [])[0].estimatedHidden, 2); // NR's score of zero is ignored.
    assert.equal(survey(snapshot, null, ['Other']).find(r => r.id === 'home').hiddenByUnrated, 1);
  });

  it('flags sensitive libraries and follows the preselection rule for every collection type', () => {
    const rows = new Map(survey(snapshot, 10, ['Movie']).map(r => [r.id, r]));
    for (const [id, flag] of [['tv', 'live_tv'], ['audio', 'music'], ['sport', 'sports_like'], ['adult', 'adult_like'], ['boxes', 'boxsets'], ['films', 'mostly_unrated']]) assert.ok(rows.get(id).flags.includes(flag));
    for (const id of ['tv', 'audio', 'sport', 'adult']) assert.equal(rows.get(id).suggested, false, id);
    for (const id of ['films', 'shows', 'boxes', 'home']) assert.equal(rows.get(id).suggested, true, id);
    assert.equal(survey({ ratings, libraries: [{ ...libraries[0], items: [item('r', 'R')] }] }, 10, [])[0].suggested, false);
    assert.ok(survey({ ratings, libraries: [{ ...libraries[0], name: 'Sports archive' }, { ...libraries[1], name: 'Adult archive' }] }, null, [])[0].flags.includes('sports_like'));
    assert.ok(survey({ ratings, libraries: [{ ...libraries[1], name: 'Adult archive' }] }, null, [])[0].flags.includes('adult_like'));
    assert.equal(survey({ ratings, libraries: [{ ...libraries[0], items: [item('n'), item('g', 'G')] }] }, null, [])[0].flags.includes('mostly_unrated'), false);
  });

  it('builds library-free presets and resolves scores to server labels with conservative ties', () => {
    const all = presets(ratings);
    assert.deepEqual(all.map(p => [p.name, p.maxParentalRating.score, p.maxParentalRating.label]), [['Little kids', 7, 'G'], ['Kids', 10, 'PG'], ['Tween', 13, 'PG-13']]);
    assert.deepEqual(all[0].blockUnratedItems, UNRATED_TYPES.filter(t => t !== 'Music' && t !== 'Book'));
    for (const preset of all) { assert.equal('libraries' in preset, false); assert.deepEqual(preset.switches, offSwitches()); assert.deepEqual(preset.householdApp, { getThis: false, discover: false }); }
    assert.equal(presets([{ Name: 'Lower', Value: 6 }, { Name: 'Higher', Value: 8 }])[0].maxParentalRating.label, 'Lower');
  });

  it('derives library identity and names only from the supplied server catalog', async () => {
    const renamed = { ratings, libraries: libraries.map((library, index) => ({ ...library, id: `made-up-library-${index}`, name: `Made up shelf ${index}` })) };
    const rows = survey(renamed, 10, ['Movie']);
    assert.deepEqual(rows.map(r => [r.id, r.name]), renamed.libraries.map(l => [l.id, l.name]));
    const imported = importPolicy('made-up-user', { EnableAllFolders: true }, renamed);
    assert.deepEqual(imported.libraries.included, renamed.libraries.map(l => l.id));
    for (const library of renamed.libraries) assert.equal(imported.libraries.reviewed[library.id].name, library.name);
    const source = await readFile(new URL('../src/kids-restrictions.ts', import.meta.url), 'utf8');
    for (const library of libraries) assert.equal(source.includes(`'${library.id}'`), false);
  });

  it('imports every managed setting exactly, marks all libraries reviewed and refuses administrators', () => {
    const value = importPolicy('restricted-user', policy, snapshot);
    assert.deepEqual(value.libraries.included, policy.EnabledFolders);
    assert.equal(Object.keys(value.libraries.reviewed).length, libraries.length);
    for (const library of libraries) assert.equal(value.libraries.reviewed[library.id].included, library.id === 'shows');
    assert.deepEqual(value.maxParentalRating, { score: 10, subScore: 2, label: 'PG' });
    assert.deepEqual(value.blockUnratedItems, policy.BlockUnratedItems);
    for (const key of Object.keys(offSwitches())) assert.equal(value.switches[key], policy[key]);
    assert.equal(value.basedOn.importedFromUserId, 'restricted-user');
    assert.deepEqual(importPolicy('all-user', { ...policy, EnableAllFolders: true }, snapshot).libraries.included, libraries.map(l => l.id));
    assert.equal(importPolicy('sub-user', { ...policy, MaxParentalSubRating: undefined, SubRating: 3 }, snapshot).maxParentalRating.subScore, 3);
    assert.equal(importPolicy('no-max', { ...policy, MaxParentalRating: null }, snapshot).maxParentalRating, null);
    assert.throws(() => importPolicy('admin', { IsAdministrator: true }, snapshot), /administrator/);
  });

  it('rejects malformed restriction inputs', () => {
    for (const change of [{ unexpected: true }, { libraries: { included: ['../bad'], reviewed: {} } }, { maxParentalRating: { score: -1, label: 'bad' } }, { blockUnratedItems: ['Episode'] }, { switches: {} }, { householdApp: { getThis: 'false', discover: false } }, { basedOn: { importedFromUserId: '../bad' } }]) assert.throws(() => validateRestrictions({ ...draft(), ...change }));
  });

  it('loads 4.6.0 state unchanged, preserves restrictions across group saves and reload, increments revisions and prunes deletion', async t => {
    const file = path.join(await makeTempDir(t, 'kids-old-'), 'grants.json');
    const old = { version: 9, grants: {}, groups: { house: { id: 'house', name: 'House', userIds: [], appEnabled: true, tvAddonEnabled: false } }, catalog: { items: {} }, passwordlessUserIds: [], handledRequestIds: [] };
    await writeFile(file, JSON.stringify(old));
    const store = new GrantStore(file); await store.load(); assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { ...old, version: 10 });
    assert.equal(store.getKidsRestrictions('house'), null);
    const first = await store.saveKidsRestrictions('house', draft()); assert.equal(first.revision, 1); assert.deepEqual(first.updatedBy, { kind: 'root' });
    await store.upsertGroup({ id: 'house', name: 'Renamed', userIds: [] });
    const reloaded = new GrantStore(file); await reloaded.load(); assert.deepEqual(reloaded.getKidsRestrictions('house'), first);
    const second = await reloaded.saveKidsRestrictions('house', first); assert.equal(second.revision, 2);
    first.libraries.included.push('mutated'); assert.deepEqual(reloaded.getKidsRestrictions('house').libraries.included, ['shows']);
    await reloaded.deleteGroup('house'); assert.equal(JSON.parse(await readFile(file, 'utf8')).kidsRestrictions, undefined);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 10);
  });

  it('shares catalog paging for type-specific surveys, requests ratings/genres and never counts Episodes', async t => {
    const requests = [];
    const upstream = createServer((req, res) => {
      const url = new URL(req.url, 'http://example.test'); requests.push(url);
      let body;
      if (url.pathname === '/Localization/ParentalRatings') body = ratings;
      else if (url.pathname === '/Library/VirtualFolders') body = libraries.map(l => ({ ItemId: l.id, Name: l.name, CollectionType: l.collectionType }));
      else if (url.pathname === '/Library/MediaFolders') body = { Items: [{ Id: 'films', Name: 'Cinema' }] };
      else {
        const lib = libraries.find(l => l.id === url.searchParams.get('ParentId'));
        const start = Number(url.searchParams.get('StartIndex'));
        body = { Items: lib.items.slice(start, start + 1), TotalRecordCount: lib.items.length };
      }
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body));
    });
    await new Promise(r => upstream.listen(0, '127.0.0.1', r)); t.after(() => new Promise(r => upstream.close(r)));
    const client = new JellyfinClient(`http://127.0.0.1:${upstream.address().port}`, 'synthetic-key');
    const result = await client.fetchKidsSurvey(); assert.deepEqual(result, { ...snapshot, usRatings: ratings });
    const pages = requests.filter(u => u.pathname === '/Items');
    assert.equal(pages.filter(u => u.searchParams.get('ParentId') === 'films').length, 5);
    for (const url of pages) { assert.equal(url.searchParams.get('Fields'), 'OfficialRating,Genres'); assert.equal(url.searchParams.get('IncludeItemTypes').includes('Episode'), false); }
    assert.equal(pages.find(u => u.searchParams.get('ParentId') === 'shows').searchParams.get('IncludeItemTypes'), 'Series');
    assert.equal(pages.find(u => u.searchParams.get('ParentId') === 'home').searchParams.get('IncludeItemTypes'), 'Movie,Series,Video');
    assert.equal((await client.fetchLibraryCatalog()).length, 5);
  });

  it('normalizes Jellyfin 12 RatingScore and unscored labels while retaining legacy values', async t => {
    const upstream = createServer((_req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify([{ Name: 'New', Value: 0, RatingScore: { score: 13, subScore: 2 } }, { Name: 'Legacy', Value: 10 }, { Name: 'Unrated' }])); });
    await new Promise(r => upstream.listen(0, '127.0.0.1', r)); t.after(() => new Promise(r => upstream.close(r)));
    const client = new JellyfinClient(`http://127.0.0.1:${upstream.address().port}`, 'synthetic-key');
    const normalized = await client.getParentalRatings();
    assert.deepEqual(normalized, [{ Name: 'New', Value: 13, SubScore: 2 }, { Name: 'Legacy', Value: 10 }, { Name: 'Unrated' }]);
    const data = { ratings: normalized, libraries: [{ ...libraries[0], items: [item('n', 'New'), item('l', 'Legacy'), item('u', 'Unrated')] }] };
    assert.equal(survey(data, 10, ['Movie'])[0].estimatedHidden, 2);
    assert.equal(presets(normalized)[2].maxParentalRating.label, 'New');
  });

  it('estimates hidden counts independently for each library and setting', () => {
    for (const max of [null, 7, 10, 13, 17]) for (const block of [[], ['Movie'], ['Movie', 'Series'], [...UNRATED_TYPES]]) {
      const rows = survey(snapshot, max, block);
      for (let index = 0; index < libraries.length; index++) {
        const library = libraries[index], row = rows[index];
        const scored = library.items.map(i => ({ i, score: i.OfficialRating === 'NR' ? undefined : ratings.find(r => r.Name === i.OfficialRating)?.Value }));
        const byRating = scored.filter(({ score }) => score !== undefined && max !== null && score > max).length;
        const byUnrated = scored.filter(({ i, score }) => score === undefined && block.includes(i.Type === 'Video' ? 'Other' : i.Type)).length;
        assert.deepEqual([row.hiddenByRating, row.hiddenByUnrated, row.estimatedHidden], [byRating, byUnrated, byRating + byUnrated], library.id);
      }
    }
  });

  it('serves only authorized admin routes, validates inputs, caches until catalog sync, and never writes Jellyfin policies', async t => {
    const { store } = await fixture(t);
    let reads = 0;
    const client = { fetchKidsSurvey: async () => { reads++; return snapshot; }, getUser: async id => ({ Id: id, Name: id, Policy: id === 'admin' ? { IsAdministrator: true } : id === 'all-user' ? { ...policy, EnableAllFolders: true } : policy }), fetchLibraryCatalog: async () => [] };
    const service = new AccessService(client, store);
    const servers = makeServers(service, { admin: 'admin-secret', webhook: 'webhook-secret' });
    const server = servers.admin;
    await new Promise(r => server.listen(0, '127.0.0.1', r)); t.after(() => new Promise(r => server.close(r)));
    const root = `http://127.0.0.1:${server.address().port}`;
    const call = async (url, method = 'GET', body, auth = true) => {
      const response = await fetch(root + url, { method, headers: { ...(auth ? { Authorization: 'Bearer admin-secret' } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: response.status, body: await response.json() };
    };
    const base = '/v1/groups/house/kids';
    assert.equal((await call('/v1/kids/presets', 'GET', undefined, false)).status, 401);
    assert.equal((await call('/v1/kids/presets')).body.presets.length, 3);
    assert.deepEqual((await call('/v1/kids/parental-ratings')).body.ratings, ratings.map(r => ({ ...r, unrated: ['NR'].includes(r.Name) })));
    assert.equal((await call(base + '/restrictions')).body.restrictions, null);
    assert.equal((await call(base + '/libraries/survey?maxScore=10&blockUnrated=Movie')).body.libraries[0].estimatedHidden, 4);
    assert.equal(reads, 1);
    await service.syncLibraryCatalog(); await call(base + '/libraries/survey'); assert.equal(reads, 2);
    for (const query of ['maxSubScore=2', 'maxScore=10&maxSubScore=bad', 'maxScore=10&maxSubScore=-1', 'maxScore=10&maxSubScore=', 'maxScore=bad', 'maxScore=-1', 'blockUnrated=Episode', 'other=1']) assert.equal((await call(base + '/libraries/survey?' + query)).status, 400);
    assert.equal((await call(base + '/restrictions', 'PUT', { ...draft(), switches: {} })).status, 400);
    const saved = await call(base + '/restrictions', 'PUT', draft()); assert.equal(saved.status, 200); assert.equal(saved.body.restrictions.revision, 1);
    assert.equal((await call(base + '/restrictions/import', 'POST', { userId: 'admin' })).status, 400);
    assert.equal((await call(base + '/restrictions/import', 'POST', { userId: 'restricted-user', extra: true })).status, 400);
    const imported = await call(base + '/restrictions/import', 'POST', { userId: 'restricted-user' }); assert.equal(imported.status, 200); assert.equal(imported.body.restrictions.revision, 2);
    assert.deepEqual(imported.body.restrictions.switches, { ...offSwitches(), EnablePublicSharing: true, EnableLiveTvAccess: true });
    assert.deepEqual(imported.body.warnings, []);
    const all = await call(base + '/restrictions/import', 'POST', { userId: 'all-user' });
    assert.deepEqual(all.body.warnings, ['all_libraries_converted']);
    assert.deepEqual(all.body.restrictions.libraries.included, libraries.map(l => l.id));
    for (const id of ['__proto__', 'constructor', 'prototype']) {
      assert.equal((await call(`/v1/groups/${id}/kids/restrictions`)).status, 400);
      assert.equal((await call(`/v1/groups/${id}/kids/libraries/survey`)).status, 400);
      assert.equal((await call(`/v1/groups/${id}/kids/restrictions`, 'PUT', draft())).status, 400);
      assert.equal((await call(`/v1/groups/${id}/kids/restrictions/import`, 'POST', { userId: 'restricted-user' })).status, 400);
      assert.equal((await call(base + '/restrictions/import', 'POST', { userId: id })).status, 400);
      assert.equal((await call(base + '/restrictions', 'PUT', { ...draft(), libraries: { included: [id], reviewed: {} } })).status, 400);
      assert.equal((await call(base + '/restrictions', 'PUT', { ...draft(), libraries: { included: [], reviewed: { [id]: { name: 'Synthetic', included: false, decidedAt: '2026-01-01T00:00:00Z' } } } })).status, 400);
    }
    assert.equal((await call('/v1/groups/missing/kids/restrictions')).status, 404);
  });
});

it('flags sports genres only for a majority of items and matches library names on word boundaries', () => {
  const items = Array.from({ length: 10 }, (_, n) => item(`movie-${n}`, 'G', 'Movie', n === 0 ? ['Sport', 'Wrestling', 'UFC'] : ['Drama']));
  const check = (name, items) => survey({ ratings, libraries: [{ ...libraries[0], name, items }] }, 10, ['Movie'])[0];
  for (const name of ['Cinema', 'Transport', 'Sportsmanship']) {
    assert.equal(check(name, items).flags.includes('sports_like'), false);
    assert.equal(check(name, items).suggested, true);
  }
  assert.equal(check('Sports archive', items).flags.includes('sports_like'), true);
  assert.equal(check('Cinema', [...items.slice(0, 1), item('second', 'G')]).flags.includes('sports_like'), false);
  assert.equal(check('Cinema', [...items.slice(0, 1), item('second', 'G', 'Movie', ['Sports']), item('third', 'G')]).flags.includes('sports_like'), true);
});

it('warns about the full potential unrated loss regardless of the selected blocked types', () => {
  for (const blocked of [[], ['Series'], ['Movie']]) {
    const row = survey(snapshot, 10, blocked)[0];
    assert.deepEqual(row.warnings, ['Block unrated hides 3 of 5 here']);
    assert.equal(row.hiddenByUnrated, blocked.includes('Movie') ? 3 : 0);
  }
});

it('normalizes country prefixes and unrated aliases, with server scores preceding optional US scores', () => {
  const data = {
    ratings: [{ Name: 'PG', Value: 9 }, { Name: 'PG-13', Value: 13 }, { Name: 'TV-PG', Value: 10 }, ...['NR', 'Unrated', 'Not Rated', 'N/A'].map(Name => ({ Name, Value: 20 }))],
    usRatings: [{ Name: 'PG', Value: 10 }, { Name: 'R', Value: 17 }],
    libraries: [{ ...libraries[0], items: ['us-pg', 'GB-PG-13', 'US-TV-PG', 'US-R', 'nr', 'UNRATED', 'not rated', 'n/a', 'GB-NR', 'unknown'].map((rating, i) => item(`rated-${i}`, rating)) }],
  };
  const row = survey(data, 9, ['Movie'])[0];
  assert.deepEqual([row.unratedCount, row.hiddenByRating, row.hiddenByUnrated, row.estimatedHidden], [6, 3, 6, 9]);
  assert.equal(survey({ ...data, usRatings: [] }, 9, [])[0].unratedCount, 7);
  assert.equal(survey({ ...data, ratings: [...data.ratings, { Name: 'R' }] }, 9, [])[0].unratedCount, 7); // a known unscored local label stays unrated
  const aliases = data.ratings.filter(r => r.Value === 20);
  assert.equal(presets([...aliases, { Name: 'Valid', Value: 18 }])[2].maxParentalRating.label, 'Valid');
});

it('fetches optional US fallback ratings and continues when that read is unavailable', async t => {
  let unavailable = false;
  const requests = [];
  const upstream = createServer((req, res) => {
    const url = new URL(req.url, 'http://example.test'); requests.push(url);
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/Library/VirtualFolders') return res.end('[]');
    if (url.searchParams.get('countryCode') === 'US') {
      if (unavailable) { res.statusCode = 404; return res.end('{}'); }
      return res.end(JSON.stringify([{ Name: 'R', Value: 17 }]));
    }
    res.end(JSON.stringify([{ Name: 'Local', Value: 12 }]));
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r)); t.after(() => new Promise(r => upstream.close(r)));
  const client = new JellyfinClient(`http://127.0.0.1:${upstream.address().port}`, 'synthetic-key');
  assert.deepEqual((await client.fetchKidsSurvey()).usRatings, [{ Name: 'R', Value: 17 }]);
  unavailable = true;
  const snapshot = await client.fetchKidsSurvey();
  assert.deepEqual(snapshot.usRatings, []);
  assert.deepEqual(snapshot.ratings, [{ Name: 'Local', Value: 12 }]);
  assert.equal(requests.filter(u => u.searchParams.get('countryCode') === 'US').length, 2);
});

it('a rejected old survey request cannot evict the newer cached promise after catalog sync', async t => {
  const { store } = await fixture(t);
  let reads = 0, rejectOld, resolveNew;
  const client = { fetchLibraryCatalog: async () => [], fetchKidsSurvey: () => {
    reads++;
    return reads === 1 ? new Promise((_resolve, reject) => { rejectOld = reject; }) : new Promise(resolve => { resolveNew = resolve; });
  } };
  const service = new AccessService(client, store);
  const old = service.kidsParentalRatings();
  const rejected = assert.rejects(old, /old survey failed/);
  await service.syncLibraryCatalog();
  const fresh = service.kidsParentalRatings();
  rejectOld(new Error('old survey failed'));
  await rejected;
  resolveNew(snapshot);
  assert.deepEqual(await fresh, ratings.map(r => ({ ...r, unrated: r.Name === 'NR' })));
  assert.deepEqual(await service.kidsParentalRatings(), ratings.map(r => ({ ...r, unrated: r.Name === 'NR' })));
  assert.equal(reads, 2);
});

it('survey applies sub-score boundaries at equal scores without changing unrated treatment', () => {
  const data = { ratings: [{ Name: 'Low', Value: 10, SubScore: 1 }, { Name: 'Equal', Value: 10, SubScore: 2 }, { Name: 'High', Value: 10, SubScore: 3 }, { Name: 'Older', Value: 11 }, { Name: 'Young', Value: 7, SubScore: 9 }, { Name: 'NR', Value: 0, SubScore: 99 }], libraries: [{ ...libraries[0], items: ['Low', 'Equal', 'High', 'Older', 'Young', 'NR'].map((r, i) => item(String(i), r)) }] };
  assert.equal(survey(data, 10, ['Movie'], 2)[0].hiddenByRating, 2);
  assert.equal(survey(data, 10, ['Movie'], 2)[0].hiddenByUnrated, 1);
  assert.equal(survey(data, 10, [], null)[0].hiddenByRating, 1);
  assert.equal(survey(data, null, [], 2)[0].hiddenByRating, 0);
});
it('parental ratings marks all normalized unrated aliases on the server', async t => {
  const { store } = await fixture(t);
  const labels = ['', 'NR', 'Unrated', 'Not Rated', 'n/a', 'US-NR', ' GB-Not Rated ', 'PG-13', 'TV-14', 'US-PG'];
  const service = new AccessService({ fetchKidsSurvey: async () => ({ libraries: [], ratings: [...labels.map(Name => ({ Name, Value: 0 })), { Name: 'Unscored label' }] }) }, store);
  assert.deepEqual((await service.kidsParentalRatings()).map(r => r.unrated), [true, true, true, true, true, true, true, false, false, false, true]);
});

it('admin survey accepts maxSubScore and uses it in the returned estimates', async t => {
  const { store } = await fixture(t);
  const data = { ratings: [{ Name: 'PG', Value: 10, SubScore: 3 }], libraries: [{ ...libraries[0], items: [item('one', 'PG')] }] };
  const service = new AccessService({ fetchKidsSurvey: async () => data }, store);
  const server = makeServers(service, { admin: 'admin-secret', webhook: 'webhook-secret' }).admin;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const root = `http://127.0.0.1:${server.address().port}/v1/groups/house/kids/libraries/survey?maxScore=10`;
  for (const [query, hidden] of [['', 0], ['&maxSubScore=2', 1], ['&maxSubScore=3', 0]]) {
    const response = await fetch(root + query, { headers: { Authorization: 'Bearer admin-secret' } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).libraries[0].hiddenByRating, hidden);
  }
});
