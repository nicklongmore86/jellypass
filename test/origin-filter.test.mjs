import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  DEFAULT_ALLOWED_ORIGIN_COUNTRIES, ISO_COUNTRY_CODES, MAX_ORIGIN_COUNTRIES, normalizeOriginCountries, validOriginFilters,
} from '../dist/origin-filter.js';
import { GrantStore } from '../dist/store.js';
import { TMDB_DISCOVER_LISTS, TMDB_ORIGIN_FILTERED_LISTS, TmdbClient } from '../dist/tmdb.js';
import { ADMIN_HOST, ALICE, ANN, BOB, HOST_B, T_MOVIE, T_TV, get, startApp, world } from './support/household-app.mjs';
import { asV9For } from './support/state-rollback.mjs';
import { makeTempDir } from './support/temp-dir.mjs';

const APP = '/jellypass/app/v1';
const BEARER = { Authorization: 'Bearer admin-secret' };
const V3_KEY = 'f00dfeedf00dfeedf00dfeedf00dfeed';
const NOW = Date.parse('2026-10-24T23:30:00.000Z');
const V9 = {
  version: 9,
  grants: {},
  groups: {
    grove: { id: 'grove', name: 'Grove', userIds: [ALICE, ANN], appEnabled: true, tvAddonEnabled: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
    mill: { id: 'mill', name: 'Mill', userIds: [BOB], appEnabled: true, tvAddonEnabled: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
  },
  catalog: { items: {} },
  passwordlessUserIds: [],
  handledRequestIds: [],
};

/** test/fixtures/store-v4.7.0, as compiled from 1e698ba (see its README). */
const STORE_470_SHA256 = {
  'store.js': 'f3c7c4c57c815491c308083e88a909dcbde0f3cc33a3b10c7fe3b07c8dae6f70',
  'kids-policy.js': 'a7731960c5c77693febce3f9b347d5fc98791f028d45de4655651e132b9b3755',
  'kids-restrictions.js': '19544a7d8ad722bb03fd1ffa751f0613109402c1210f9de4439a5e2d4723aa40',
};

/** A TMDB call as `pathname?query` without the key. */
const sent = (call) => `${call.pathname}?${[...call.query].filter(([name]) => name !== 'api_key').map(([name, value]) => `${name}=${value}`).join('&')}`;
const tmdbCalls = (app) => app.tmdb.calls.filter((call) => call.pathname !== '/3/authentication').map(sent);

/** Everything a household could see of an answer: status, every header and the body, as sent. */
function serialized(answer) {
  const headers = answer.rawHeaders.filter((_, index) => index % 2 === 0)
    .map((name, index) => `${name}: ${answer.rawHeaders[index * 2 + 1]}`)
    .filter((line) => !/^(date|connection|keep-alive):/i.test(line));
  return `${answer.status}\n${headers.join('\n')}\n\n${answer.text}`;
}

const putFilter = (app, groupId, body, { headers = BEARER, port = app.adminPort, host = ADMIN_HOST } = {}) => get(port, `/v1/groups/${groupId}/origin-filter`, {
  Host: host, 'Content-Type': 'application/json', ...headers,
}, { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body) });

describe('country filter: the allowed-country list', () => {
  it('has the owner\'s default list, frozen, of known codes', () => {
    assert.deepEqual([...DEFAULT_ALLOWED_ORIGIN_COUNTRIES], ['US', 'GB', 'CA', 'AU', 'IE', 'NZ']);
    assert.ok(Object.isFrozen(DEFAULT_ALLOWED_ORIGIN_COUNTRIES));
    for (const code of DEFAULT_ALLOWED_ORIGIN_COUNTRIES) assert.ok(ISO_COUNTRY_CODES.has(code), code);
    assert.deepEqual(normalizeOriginCountries([...DEFAULT_ALLOWED_ORIGIN_COUNTRIES]), [...DEFAULT_ALLOWED_ORIGIN_COUNTRIES]);
    assert.equal(ISO_COUNTRY_CODES.size, 249);
  });

  it('stores codes trimmed, upper case and deduplicated in the order given, and an empty list as off', () => {
    assert.deepEqual(normalizeOriginCountries([' gb', 'US', 'us', 'Gb', 'ie ']), ['GB', 'US', 'IE']);
    assert.deepEqual(normalizeOriginCountries([]), []);
    assert.equal(normalizeOriginCountries([...ISO_COUNTRY_CODES].slice(0, MAX_ORIGIN_COUNTRIES)).length, MAX_ORIGIN_COUNTRIES);
  });

  it('refuses anything but a list of at most 100 ISO 3166-1 alpha-2 codes', () => {
    for (const value of [undefined, null, 'US', { US: true }, 42]) {
      assert.throws(() => normalizeOriginCountries(value), /countries must be an array/, String(value));
    }
    for (const value of [['UK'], ['XX'], ['USA'], ['U'], [''], [' '], [1], [null], [['US']], ['us|gb'], ['US', 'EU'], ['__proto__']]) {
      assert.throws(() => normalizeOriginCountries(value), /countries must contain only ISO 3166-1 alpha-2 country codes/, JSON.stringify(value));
    }
    assert.throws(() => normalizeOriginCountries([...ISO_COUNTRY_CODES].slice(0, MAX_ORIGIN_COUNTRIES + 1)), /at most 100/);
  });

  it('accepts only a stored map in a state file: non-empty, upper case, known, no duplicates', () => {
    assert.equal(validOriginFilters({}), true);
    assert.equal(validOriginFilters({ grove: { countries: ['US', 'GB'] } }), true);
    // A later build's extra field is left alone.
    assert.equal(validOriginFilters({ grove: { countries: ['US'], updatedAt: '2026-12-16T00:00:00.000Z' } }), true);
    for (const value of [null, [], 'x', { grove: null }, { grove: [] }, { grove: {} }, { grove: { countries: [] } }, { grove: { countries: ['us'] } },
      { grove: { countries: ['US', 'US'] } }, { grove: { countries: ['ZZ'] } }, { grove: { countries: 'US' } }, { grove: { countries: [' US'] } }]) {
      assert.equal(validOriginFilters(value), false, JSON.stringify(value));
    }
  });
});

describe('country filter: TMDB calls', () => {
  let calls;
  let originalFetch;
  beforeEach(() => {
    calls = [];
    originalFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const url = new URL(String(input));
      calls.push({ pathname: url.pathname, query: url.searchParams });
      return Response.json({});
    };
  });
  afterEach(() => { globalThis.fetch = originalFetch; });
  const client = () => new TmdbClient(V3_KEY, { now: () => NOW });

  it('filters only the discover/* lists, by with_origin_country (OR), and adds nothing else', async () => {
    assert.deepEqual([...TMDB_ORIGIN_FILTERED_LISTS].sort(), ['new-movies', 'popular-movies', 'popular-tv', 'upcoming', 'upcoming-tv']);
    const originCountries = ['AU', 'GB', 'US'];
    for (const list of TMDB_ORIGIN_FILTERED_LISTS) await client().discover(list, 2, { originCountries });
    await client().network(3186, 2, { originCountries });
    await client().networkFilms(213, 2, { originCountries });
    await client().studio(41077, 2, { originCountries });
    for (const list of TMDB_ORIGIN_FILTERED_LISTS) await client().discover(list, 2);
    await client().network(3186, 2);
    await client().networkFilms(213, 2);
    await client().studio(41077, 2);
    const filtered = calls.slice(0, 8);
    const plain = calls.slice(8);
    for (const [index, call] of filtered.entries()) {
      assert.match(call.pathname, /^\/3\/discover\/(movie|tv)$/);
      assert.equal(call.query.get('with_origin_country'), 'AU|GB|US');
      // The same call as without the filter, with_origin_country added and nothing else changed.
      const without = new URLSearchParams(call.query);
      without.delete('with_origin_country');
      assert.equal(`${call.pathname}?${without}`, `${plain[index].pathname}?${plain[index].query}`);
      assert.equal(plain[index].query.has('with_origin_country'), false);
    }
  });

  it('is exactly the unfiltered call with no countries or an empty list', async () => {
    await client().discover('popular-movies', 1);
    await client().discover('popular-movies', 1, { originCountries: [] });
    await client().network(213, 1, { originCountries: [] });
    await client().network(213, 1);
    assert.equal(`${calls[0].query}`, `${calls[1].query}`);
    assert.equal(`${calls[2].query}`, `${calls[3].query}`);
  });

  it('refuses a country filter on trending and top rated, and invalid codes, before calling TMDB', async () => {
    for (const list of TMDB_DISCOVER_LISTS.filter((entry) => !TMDB_ORIGIN_FILTERED_LISTS.has(entry))) {
      assert.throws(() => client().discover(list, 1, { originCountries: ['US'] }), /takes no country filter/, list);
    }
    for (const originCountries of [['us'], ['USA'], [''], [1], ['US|GB']]) {
      assert.throws(() => client().discover('popular-movies', 1, { originCountries }), /origin countries are invalid/);
      assert.throws(() => client().studio(41077, 1, { originCountries }), /origin countries are invalid/);
    }
    assert.equal(calls.length, 0);
  });
});

describe('country filter: stored per household', () => {
  async function storeWith(t, state = V9) {
    const file = path.join(await makeTempDir(t, 'jfa-origin-'), 'grants.json');
    await writeFile(file, `${JSON.stringify(state, null, 2)}\n`);
    const store = new GrantStore(file);
    await store.load();
    return { file, store };
  }

  it('adds nothing to a state file without it but the v10 schema version, and every household is unfiltered', async (t) => {
    const { file, store } = await storeWith(t);
    assert.deepEqual(store.getHouseholdOriginCountries('grove'), []);
    assert.deepEqual(store.getHouseholdOriginCountries('nowhere'), []);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { ...V9, version: 10 });
  });

  it('saves, normalizes and reloads a household\'s list, apart from its group, and an empty list removes it', async (t) => {
    const { file, store } = await storeWith(t);
    assert.deepEqual(await store.setHouseholdOriginCountries('GROVE', ['gb', 'US', 'gb']), ['GB', 'US']);
    assert.deepEqual(store.getHouseholdOriginCountries('grove'), ['GB', 'US']);
    assert.ok(Object.isFrozen(store.getHouseholdOriginCountries('grove')));
    assert.deepEqual(store.getHouseholdOriginCountries('mill'), []);
    assert.equal(Object.hasOwn(store.getGroup('grove'), 'originCountries'), false);
    // A group save keeps it.
    await store.upsertGroup({ id: 'grove', name: 'Grove renamed', userIds: [ALICE] });
    const raw = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(raw.version, 10, 'no schema bump of its own');
    assert.deepEqual(raw.householdOriginFilters, { grove: { countries: ['GB', 'US'] } });
    const reloaded = new GrantStore(file);
    await reloaded.load();
    assert.deepEqual(reloaded.getHouseholdOriginCountries('grove'), ['GB', 'US']);
    assert.deepEqual(await reloaded.setHouseholdOriginCountries('grove', []), []);
    assert.deepEqual(reloaded.getHouseholdOriginCountries('grove'), []);
    assert.equal(Object.hasOwn(JSON.parse(await readFile(file, 'utf8')), 'householdOriginFilters'), false);
  });

  it('refuses an unknown household or an invalid list without writing', async (t) => {
    const { file, store } = await storeWith(t);
    const before = await readFile(file, 'utf8');
    await assert.rejects(store.setHouseholdOriginCountries('nowhere', ['US']), /group not found/);
    await assert.rejects(store.setHouseholdOriginCountries('grove', ['UK']), /ISO 3166-1/);
    await assert.rejects(store.setHouseholdOriginCountries('grove', 'US'), /must be an array/);
    assert.equal(await readFile(file, 'utf8'), before);
    assert.deepEqual(store.getHouseholdOriginCountries('grove'), []);
  });

  it('drops a household\'s list with the household, so one created again under its ID starts unfiltered', async (t) => {
    const { file, store } = await storeWith(t);
    await store.setHouseholdOriginCountries('grove', ['US']);
    await store.setHouseholdOriginCountries('mill', ['GB']);
    await store.deleteGroup('grove');
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).householdOriginFilters, { mill: { countries: ['GB'] } });
    await store.upsertGroup({ id: 'grove', name: 'Grove again', userIds: [] });
    assert.deepEqual(store.getHouseholdOriginCountries('grove'), []);
    await store.deleteGroup('mill');
    assert.equal(Object.hasOwn(JSON.parse(await readFile(file, 'utf8')), 'householdOriginFilters'), false);
  });

  it('survives the 4.7.0 store, which does not know it: loaded and saved there, then read back here unchanged', async (t) => {
    // The real store of 4.7.0, the release before the filter (see test/fixtures/store-v4.7.0), checked byte for byte.
    const fixture = new URL('./fixtures/store-v4.7.0/', import.meta.url);
    for (const [name, sha256] of Object.entries(STORE_470_SHA256)) {
      assert.equal(createHash('sha256').update(await readFile(new URL(name, fixture))).digest('hex'), sha256, name);
    }
    assert.doesNotMatch(await readFile(new URL('store.js', fixture), 'utf8'), /householdOriginFilters|origin-filter/, 'unaware of the filter');
    const { GrantStore: GrantStore470 } = await import(new URL('store.js', fixture).href);

    // Written by this build.
    const { file, store } = await storeWith(t);
    await store.setHouseholdOriginCountries('grove', ['us', 'GB', 'au']);
    await store.setHouseholdOriginCountries('mill', ['NZ']);
    const written = JSON.parse(await readFile(file, 'utf8')).householdOriginFilters;
    assert.deepEqual(written, { grove: { countries: ['US', 'GB', 'AU'] }, mill: { countries: ['NZ'] } });

    // Loaded by 4.7.0 (as v9: it refuses v10) and saved by it through writes of its own that touch everything but the map.
    await asV9For(GrantStore470, file);
    const older = new GrantStore470(file);
    await older.load();
    await older.upsertGroup({ id: 'grove', name: 'Grove renamed', userIds: [ALICE, ANN] });
    await older.setHouseholdFeatures('mill', { appEnabled: false });
    await older.setHouseholdAddresses('grove', { origin: 'https://grove.example.test' });
    await older.setHouseholdKids('grove', { enabled: true, profileIds: [ANN] }, { kind: 'root' });
    await older.upsertGroup({ id: 'heath', name: 'Heath', userIds: [] });
    await older.deleteGroup('heath');
    const raw = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(raw.groups.grove.name, 'Grove renamed', '4.7.0 did save');
    assert.equal(raw.groups.mill.appEnabled, false);
    assert.equal(Object.hasOwn(raw.groups, 'heath'), false);
    assert.equal(raw.version, 9);
    assert.deepEqual(raw.householdOriginFilters, written, '4.7.0 kept the map');
    assert.equal(JSON.stringify(raw.householdOriginFilters), JSON.stringify(written), 'same keys, same order');

    // Read back by this build: the same lists, and nothing to prune or rewrite but the schema version.
    const before = JSON.parse(await readFile(file, 'utf8'));
    const reloaded = new GrantStore(file);
    await reloaded.load();
    assert.deepEqual(reloaded.getHouseholdOriginCountries('grove'), ['US', 'GB', 'AU']);
    assert.deepEqual(reloaded.getHouseholdOriginCountries('mill'), ['NZ']);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { ...before, version: 10 });
  });

  it('prunes, at load, the list of a household an older build removed, and refuses an invalid map', async (t) => {
    const { file, store } = await storeWith(t, { ...V9, householdOriginFilters: { grove: { countries: ['US', 'GB'] }, gone: { countries: ['FR'] } } });
    assert.deepEqual(store.getHouseholdOriginCountries('grove'), ['US', 'GB']);
    assert.deepEqual(store.getHouseholdOriginCountries('gone'), []);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).householdOriginFilters, { grove: { countries: ['US', 'GB'] } });
    for (const invalid of [{ grove: { countries: ['us'] } }, { grove: { countries: [] } }, { grove: ['US'] }, ['US'], { __proto__: null, 'grove/x': { countries: ['US'] } }]) {
      await writeFile(file, JSON.stringify({ ...V9, householdOriginFilters: invalid }));
      await assert.rejects(new GrantStore(file).load(), /invalid householdOriginFilters/, JSON.stringify(invalid));
    }
  });
});

describe('country filter: admin endpoint', { timeout: 30_000 }, () => {
  it('needs the admin credential on the admin listener, validates the body and lists each household\'s filter', async (t) => {
    const app = await startApp(t);
    assert.equal((await putFilter(app, 'grove', { countries: ['US'] }, { headers: {} })).status, 401);
    assert.equal((await putFilter(app, 'grove', { countries: ['US'] }, { headers: { Authorization: 'Bearer invalid' } })).status, 401);
    // A cross-site form post with a session cookie is refused before anything is read.
    assert.equal((await putFilter(app, 'grove', { countries: ['US'] }, { headers: { Cookie: 'jellypass_session=x', Origin: 'https://evil.example' } })).status, 403);
    // Never on a household's address.
    assert.equal((await putFilter(app, 'grove', { countries: ['US'] }, { port: app.port, host: HOST_B })).status, 404);
    // JSON only.
    assert.equal((await get(app.adminPort, '/v1/groups/grove/origin-filter', { Host: ADMIN_HOST, 'Content-Type': 'text/plain', ...BEARER }, { method: 'PUT', body: '{"countries":["US"]}' })).status, 415);
    for (const body of ['{}', '[]', '{"countries":"US"}', '{"countries":["UK"]}', '{"countries":["US"],"enabled":true}', '{"other":[]}', 'not json']) {
      const answer = await putFilter(app, 'grove', body);
      assert.equal(answer.status, 400, body);
    }
    assert.equal((await putFilter(app, 'nowhere', { countries: ['US'] })).status, 404);
    assert.deepEqual(app.store.getHouseholdOriginCountries('grove'), []);
    const groups = async () => Object.fromEntries(JSON.parse((await get(app.adminPort, '/v1/groups', { Host: ADMIN_HOST, ...BEARER })).body).groups.map((group) => [group.id, group.originCountries]));
    assert.deepEqual(await groups(), { grove: [], mill: [] });
    const saved = await putFilter(app, 'grove', { countries: ['us', 'gb', 'US'] });
    assert.equal(saved.status, 200);
    assert.deepEqual(JSON.parse(saved.body), { status: 'saved', originCountries: ['US', 'GB'] });
    assert.deepEqual(await groups(), { grove: ['US', 'GB'], mill: [] });
    assert.deepEqual(JSON.parse((await putFilter(app, 'grove', { countries: [] })).body), { status: 'saved', originCountries: [] });
    assert.deepEqual(await groups(), { grove: [], mill: [] });
  });
});

describe('country filter: household app', { timeout: 60_000 }, () => {
  const FILTERED = [
    `${APP}/discover/popular-movies`,
    `${APP}/discover/popular-tv`,
    `${APP}/discover/upcoming?page=2`,
    `${APP}/discover/upcoming-tv`,
    `${APP}/discover/new-movies`,
    `${APP}/discover/network/3186`,
    `${APP}/discover/network/213/films`,
    `${APP}/discover/network/453/all`,
    `${APP}/discover/studio/41077`,
  ];
  const UNFILTERED = [
    `${APP}/search?q=synthetic`,
    `${APP}/discover/trending`,
    `${APP}/discover/trending-movies`,
    `${APP}/discover/trending-tv`,
    `${APP}/discover/top-movies`,
    `${APP}/discover/top-tv`,
    `${APP}/movie/${T_MOVIE}`,
    `${APP}/tv/${T_TV}`,
    `${APP}/tv/${T_TV}/season/1`,
    `${APP}/collection/900100`,
  ];

  it('asks TMDB for a filtered household\'s discover/* rows from its countries only, and for nothing else differently', async (t) => {
    // One fixed clock for both, so upcoming and new-movies ask for the same dates even when a run crosses UTC midnight.
    const app = await startApp(t, world(), { now: () => NOW });
    const plain = await startApp(t, world(), { now: () => NOW });
    await app.store.setHouseholdOriginCountries('grove', ['US', 'GB', 'AU']);
    for (const pathname of [...FILTERED, ...UNFILTERED]) {
      assert.equal((await app.get(pathname)).status, 200, pathname);
      assert.equal((await plain.get(pathname)).status, 200, pathname);
    }
    // Compared as sorted lists: a network's mixed row asks for its series and films at once, in either order.
    const filtered = tmdbCalls(app).sort();
    const unfiltered = tmdbCalls(plain).sort();
    for (const call of filtered) {
      if (call.startsWith('/3/discover/')) {
        // Sorted, so the same list in another order is the same call and the same cache entry.
        assert.match(call, /&with_origin_country=AU\|GB\|US&language=en-US$/, call);
      } else {
        assert.doesNotMatch(call, /with_origin_country/, 'search, trending, top rated, titles and collections are never filtered');
      }
    }
    // Otherwise exactly the calls an unfiltered household makes, but for the one country lookup of each film in the
    // trending and top rated rows (step 2, see test/origin-filter-trending.test.mjs).
    const lookups = ['/3/movie/900001?language=en-US', '/3/movie/900003?language=en-US'];
    assert.deepEqual(filtered.map((call) => call.replace('&with_origin_country=AU|GB|US', '')).sort(), [...unfiltered, ...lookups].sort());
    assert.equal(filtered.filter((call) => call.includes('with_origin_country')).length, 10, 'nine rows, the mixed one twice');
    // Search, trending, top rated, title pages and collections answer exactly as for an unfiltered household.
    for (const pathname of UNFILTERED) assert.equal(serialized(await app.get(pathname)), serialized(await plain.get(pathname)), pathname);
  });

  it('keeps an unfiltered household byte for byte as before, its calls and its cache too', async (t) => {
    const app = await startApp(t);
    const plain = await startApp(t);
    await app.store.setHouseholdOriginCountries('grove', ['US']);
    for (const pathname of [...FILTERED, ...UNFILTERED]) {
      assert.equal(serialized(await app.get(pathname, { host: HOST_B, user: BOB })), serialized(await plain.get(pathname, { host: HOST_B, user: BOB })), pathname);
    }
    // Sorted: a network's mixed row asks for its series and films at once, in either order.
    assert.deepEqual(tmdbCalls(app).sort(), tmdbCalls(plain).sort());
    assert.equal(tmdbCalls(app).some((call) => call.includes('with_origin_country')), false);
  });

  it('never answers a filtered page from an unfiltered cache entry or another list\'s, and applies a change at once', async (t) => {
    const app = await startApp(t);
    const popular = () => tmdbCalls(app).filter((call) => call.startsWith('/3/discover/movie?page=1&sort_by=popularity.desc&include_adult=false&'));
    const network = () => tmdbCalls(app).filter((call) => call.startsWith('/3/discover/tv?page=1&sort_by=popularity.desc&include_null_first_air_dates=false&with_networks=213'));
    await app.get(`${APP}/discover/popular-movies`);
    await app.get(`${APP}/discover/network/213`);
    assert.equal(popular().length, 1);
    await app.store.setHouseholdOriginCountries('grove', ['GB', 'US']);
    await app.get(`${APP}/discover/popular-movies`);
    await app.get(`${APP}/discover/network/213`);
    await app.get(`${APP}/discover/popular-movies`, { user: ANN });
    assert.deepEqual(popular().map((call) => new URLSearchParams(call.split('?')[1]).get('with_origin_country')), [null, 'GB|US']);
    assert.deepEqual(network().map((call) => new URLSearchParams(call.split('?')[1]).get('with_origin_country')), [null, 'GB|US']);
    // The same countries in another order are the same entry; other countries are another.
    await app.store.setHouseholdOriginCountries('grove', ['US', 'GB']);
    await app.get(`${APP}/discover/popular-movies`);
    assert.equal(popular().length, 2);
    await app.store.setHouseholdOriginCountries('grove', ['US']);
    await app.get(`${APP}/discover/popular-movies`);
    assert.equal(popular().at(-1).endsWith('&with_origin_country=US&language=en-US'), true);
    // Off again: the unfiltered entry, still cached, answers.
    await app.store.setHouseholdOriginCountries('grove', []);
    await app.get(`${APP}/discover/popular-movies`);
    assert.equal(popular().length, 3);
    // Household B never shares A's entries, filtered or not.
    await app.store.setHouseholdOriginCountries('mill', ['US']);
    await app.get(`${APP}/discover/popular-movies`, { host: HOST_B, user: BOB });
    assert.equal(popular().length, 4);
  });

  it('lets "Get this" through for a title from any country, exactly as without the filter', async (t) => {
    const app = await startApp(t);
    const plain = await startApp(t);
    await app.store.setHouseholdOriginCountries('grove', ['NZ']);
    const filtered = await app.post(`${APP}/movie/${T_MOVIE}/get`);
    const unfiltered = await plain.post(`${APP}/movie/${T_MOVIE}/get`);
    assert.equal(filtered.status, 202);
    assert.equal(serialized(filtered), serialized(unfiltered));
    await app.background.settled();
    await plain.background.settled();
    const requests = (instance) => instance.seerr.calls.filter((call) => call.method === 'POST' && call.pathname === '/api/v1/request').length;
    assert.equal(requests(app), 1, "the request reaches Seerr");
    assert.equal(requests(app), requests(plain));
    assert.equal(tmdbCalls(app).some((call) => call.includes('with_origin_country')), false);
  });
});
