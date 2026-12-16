import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MAX_ORIGIN_REFILL_PAGES } from '../dist/app-api.js';
import {
  MAX_ORIGIN_LOOKUPS_PER_REQUEST, ORIGIN_COUNTRY_TTL_MS, ORIGIN_LOOKUPS_PER_HOUSEHOLD, TaskLimit, detailsOriginCountries, isForeign, listedOriginCountries,
} from '../dist/origin-lookup.js';
import { ANN, BOB, HOST_B, T_MOVIE, T_TV, startApp, world } from './support/household-app.mjs';

// Step 2 of the household country filter: trending and top rated rows (docs/app-design.md, "Country filter").

const APP = '/jellypass/app/v1';
const NOW = Date.parse('2026-12-16T12:00:00.000Z');
const TRENDING_MOVIES = '/3/trending/movie/day';

/** A TMDB call as `pathname?query` without the key. */
const sent = (call) => `${call.pathname}?${[...call.query].filter(([name]) => name !== 'api_key').map(([name, value]) => `${name}=${value}`).join('&')}`;
const tmdbCalls = (app) => app.tmdb.calls.filter((call) => call.pathname !== '/3/authentication').map(sent);
const detailCalls = (app) => tmdbCalls(app).filter((call) => /^\/3\/(movie|tv)\/[0-9]+\?/.test(call)).sort();
const listCalls = (app, pathname = TRENDING_MOVIES) => tmdbCalls(app).filter((call) => call.startsWith(`${pathname}?`)).map((call) => Number(new URLSearchParams(call.split('?')[1]).get('page')));

/** Everything a household could see of an answer: status, every header and the body, as sent. */
function serialized(answer) {
  const headers = answer.rawHeaders.filter((_, index) => index % 2 === 0)
    .map((name, index) => `${name}: ${answer.rawHeaders[index * 2 + 1]}`)
    .filter((line) => !/^(date|connection|keep-alive):/i.test(line));
  return `${answer.status}\n${headers.join('\n')}\n\n${answer.text}`;
}

const film = (id, extra = {}) => ({ id, media_type: 'movie', title: `Film ${id}`, release_date: '2020-01-01', overview: '', vote_average: 7, ...extra });
const series = (id, originCountry) => ({ id, media_type: 'tv', name: `Series ${id}`, first_air_date: '2020-01-01', overview: '', origin_country: originCountry });

/**
 * A catalogue whose trending movies are `pages` (page number → entries; a missing page is empty) and whose titles have
 * `countries` (id → countries of origin as TMDB's details name them); `failing` titles' details answer 500.
 */
function catalogue({ pages, countries = new Map(), failing = new Set(), lists = [TRENDING_MOVIES], totalPages }) {
  return {
    tmdbLists: (pathname, page) => {
      if (!lists.includes(pathname)) return undefined;
      // TMDB's per-kind lists hold that kind only; top rated entries carry no media_type.
      const kind = /\/(movie|tv)\//.exec(pathname)?.[1];
      const entries = (pages[page] ?? []).filter((entry) => !kind || entry.media_type === kind);
      const results = pathname.includes('top_rated') ? entries.map(withoutMediaType) : entries;
      // With `totalPages`, TMDB's own count of pages comes with each page (otherwise the fake's canary count).
      return totalPages === undefined ? results : { results, total_pages: totalPages };
    },
    tmdbDetails: (_mediaType, id) => {
      if (failing.has(id)) return 500;
      return countries.has(id) ? { origin_country: countries.get(id), production_countries: [] } : undefined;
    },
  };
}
const withoutMediaType = ({ media_type: _, ...entry }) => entry;

/** Page `page` of 20 films numbered from `page * 100`, those at the listed positions from `country`, the rest from the US. */
function filmPage(page, foreign = [], country = 'FR') {
  const entries = Array.from({ length: 20 }, (_, index) => film(page * 100 + index));
  const countries = new Map(entries.map((entry, index) => [entry.id, foreign.includes(index) ? [country] : ['US']]));
  return { entries, countries };
}

function pagesOf(...specs) {
  const pages = {};
  const countries = new Map();
  specs.forEach((spec, index) => {
    if (!spec) return;
    const built = filmPage(index + 1, spec.foreign, spec.country);
    pages[index + 1] = spec.length === undefined ? built.entries : built.entries.slice(0, spec.length);
    for (const [id, value] of built.countries) countries.set(id, value);
  });
  return { pages, countries };
}

const range = (from, to) => Array.from({ length: to - from }, (_, index) => from + index);
const ids = (answer) => answer.json().results.map((card) => card.tmdbId);

async function filteredApp(t, worldOptions, { countries = ['US', 'GB'], ...options } = {}) {
  const app = await startApp(t, world(worldOptions), { now: () => NOW, ...options });
  await app.store.setHouseholdOriginCountries('grove', countries);
  return app;
}

describe('country filter on trending and top rated: a title\'s countries of origin', () => {
  it('reads TMDB\'s origin_country, else its production countries, else none', () => {
    assert.deepEqual(detailsOriginCountries({ origin_country: ['GB', 'US'], production_countries: [{ iso_3166_1: 'FR' }] }), ['GB', 'US']);
    assert.deepEqual(detailsOriginCountries({ origin_country: [], production_countries: [{ iso_3166_1: 'FR' }, { iso_3166_1: 'DE' }] }), ['FR', 'DE']);
    assert.deepEqual(detailsOriginCountries({ production_countries: [{ iso_3166_1: 'KR' }] }), ['KR']);
    for (const details of [{}, null, 'x', [], { origin_country: 'US' }, { origin_country: ['us', 'USA', 1, null] }, { production_countries: [{}, { iso_3166_1: 'xx' }] }]) {
      assert.deepEqual(detailsOriginCountries(details), [], JSON.stringify(details));
    }
    assert.deepEqual(detailsOriginCountries({ origin_country: ['US', 'US', 'GB'] }), ['US', 'GB']);
  });

  it('takes a list entry\'s own origin_country only when it names one', () => {
    assert.deepEqual(listedOriginCountries({ origin_country: ['KR'] }), ['KR']);
    for (const entry of [{}, { origin_country: [] }, { origin_country: ['kr'] }, { origin_country: 'KR' }, null]) {
      assert.equal(listedOriginCountries(entry), undefined, JSON.stringify(entry));
    }
  });

  it('calls a title foreign only when it names countries and none is allowed: a co-production or unknown origin stays', () => {
    const allowed = new Set(['US', 'GB']);
    assert.equal(isForeign(['FR'], allowed), true);
    assert.equal(isForeign(['FR', 'DE'], allowed), true);
    assert.equal(isForeign(['FR', 'GB'], allowed), false);
    assert.equal(isForeign(['US'], allowed), false);
    assert.equal(isForeign([], allowed), false);
    assert.equal(isForeign(undefined, allowed), false);
  });

  it('runs at most its limit of tasks at once, the rest in turn, and skips those it is told to', async () => {
    const limit = new TaskLimit(2);
    let running = 0;
    let most = 0;
    const order = [];
    const task = (name) => async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      order.push(name);
      return name;
    };
    const answers = await Promise.all([
      limit.run(task('a')), limit.run(task('b')), limit.run(task('c'), () => true), limit.run(task('d')), limit.run(task('e')),
    ]);
    assert.deepEqual(answers, ['a', 'b', undefined, 'd', 'e']);
    assert.equal(most, 2);
    assert.deepEqual(order.sort(), ['a', 'b', 'd', 'e']);
    assert.equal(limit.idle, true);
  });

  it('frees a place when a task fails, so the next one runs', async () => {
    const limit = new TaskLimit(1);
    const failed = limit.run(async () => {
      throw new Error('canary');
    });
    const next = limit.run(async () => 'ran');
    await assert.rejects(failed, /canary/);
    assert.equal(await next, 'ran');
    assert.equal(limit.idle, true);
  });

  it('has bounded defaults: a week\'s reuse, a few lookups at once per household, a cap per request, two refill pages', () => {
    assert.equal(ORIGIN_COUNTRY_TTL_MS, 7 * 24 * 60 * 60 * 1000);
    assert.equal(ORIGIN_LOOKUPS_PER_HOUSEHOLD, 4);
    assert.equal(MAX_ORIGIN_LOOKUPS_PER_REQUEST, 40);
    assert.equal(MAX_ORIGIN_REFILL_PAGES, 2);
  });
});

describe('country filter on trending and top rated: household app', { timeout: 60_000 }, () => {
  it('leaves foreign titles out of every trending and top rated row of a filtered household, keeping co-productions and unknowns', async (t) => {
    const entries = [
      film(1), film(2), film(3), film(4), film(5), film(6), film(7), film(8), film(9), film(10),
      film(11), film(12), series(13, ['KR']), series(14, ['GB']), series(15, ['KR', 'US']), film(16), film(17), film(18), film(19), film(20),
    ];
    const countries = new Map([
      [1, ['US']], [2, ['FR']], [3, ['FR', 'GB']], [4, ['JP']], [5, []], [6, ['GB']], [7, ['DE']], [8, ['US']], [9, ['IN']], [10, ['US']],
      [11, ['US']], [16, ['CA']], [17, ['US']], [18, ['US']], [19, ['US']], [20, ['US']],
    ]);
    const lists = ['/3/trending/all/day', TRENDING_MOVIES, '/3/trending/tv/day', '/3/movie/top_rated', '/3/tv/top_rated'];
    const app = await filteredApp(t, catalogue({ pages: { 1: entries }, countries, failing: new Set([12]), lists }));
    const trending = await app.get(`${APP}/discover/trending`);
    assert.equal(trending.status, 200);
    // FR, JP, DE, IN and CA films and the KR series are left out (the household allows US and GB only); the FR/GB and KR/US co-productions, the film with no
    // countries and the one whose lookup failed (12) stay.
    assert.deepEqual(ids(trending), [1, 3, 5, 6, 8, 10, 11, 12, 14, 15, 17, 18, 19, 20]);
    assert.equal(trending.json().nextPage, 2);
    // Series name their countries in the list: never looked up. Each film once (the failed one is not remembered).
    assert.deepEqual(detailCalls(app), [...countries.keys(), 12].sort((a, b) => a - b).map((id) => `/3/movie/${id}?language=en-US`).sort());
    // The same titles in the other rows: remembered, so no more lookups but the failed one's.
    for (const row of ['trending-movies', 'top-movies']) {
      const answer = await app.get(`${APP}/discover/${row}`);
      assert.deepEqual(ids(answer), [1, 3, 5, 6, 8, 10, 11, 12, 17, 18, 19, 20], row);
    }
    for (const row of ['trending-tv', 'top-tv']) assert.deepEqual(ids(await app.get(`${APP}/discover/${row}`)), [14, 15], row);
    assert.equal(detailCalls(app).length, countries.size + 3, 'only the failed lookup again, once per film row');
    // The lists themselves are asked for exactly as without the filter.
    for (const pathname of lists) assert.deepEqual(listCalls(app, pathname), [1], pathname);
    assert.equal(tmdbCalls(app).some((call) => call.includes('with_origin_country')), false);
  });

  it('shares looked-up countries between households for a week, and applies each household\'s own filter to them', async (t) => {
    let clock = NOW;
    const { pages, countries } = pagesOf({ foreign: [0, 1, 2] });
    const app = await startApp(t, world(catalogue({ pages, countries })), { now: () => clock });
    await app.store.setHouseholdOriginCountries('grove', ['US']);
    await app.store.setHouseholdOriginCountries('mill', ['FR']);
    assert.deepEqual(ids(await app.get(`${APP}/discover/trending-movies`)), range(103, 120));
    assert.equal(detailCalls(app).length, 20);
    // Household B's own filter, on the countries household A's request looked up: no lookups of its own.
    assert.deepEqual(ids(await app.get(`${APP}/discover/trending-movies`, { host: HOST_B, user: BOB })), [100, 101, 102]);
    assert.equal(detailCalls(app).length, 20);
    // B's list pages come from TMDB for B: households never share a page. B keeps only 3, so asks for page 2 too (empty).
    assert.deepEqual(listCalls(app), [1, 1, 2]);
    // Just under a week later (pages long since expired), still remembered; after it, looked up again.
    clock = NOW + ORIGIN_COUNTRY_TTL_MS - 1;
    await app.get(`${APP}/discover/trending-movies`);
    assert.equal(detailCalls(app).length, 20);
    clock = NOW + ORIGIN_COUNTRY_TTL_MS + 1;
    await app.get(`${APP}/discover/trending-movies`, { user: ANN });
    assert.equal(detailCalls(app).length, 40);
  });

  it('fills a sparse page from the next TMDB pages, at most two, never past 20 titles, and pages on without repeating a title', async (t) => {
    const { pages, countries } = pagesOf(
      { foreign: range(0, 15) }, // 5 left: too few, so page 2 is added
      { foreign: range(0, 8) }, // 12 left: 17 in all, which fits
      { foreign: [] },
      { foreign: range(0, 20) },
      { foreign: range(0, 20) },
      { foreign: range(0, 20) },
      { foreign: range(0, 18) },
      { foreign: [0], length: 7 }, // the last page: short
    );
    // A title TMDB lists on two pages is answered once.
    pages[2][19] = film(115);
    const app = await filteredApp(t, catalogue({ pages, countries }), { originLookupLimits: { perRequest: 60 } });
    const first = (await app.get(`${APP}/discover/trending-movies`)).json();
    assert.deepEqual(first.results.map((card) => card.tmdbId), [...range(115, 120), ...range(208, 219)]);
    assert.equal(first.page, 1);
    assert.equal(first.nextPage, 3);
    // Page 3 keeps all 20: no refill.
    const third = (await app.get(`${APP}/discover/trending-movies?page=3`)).json();
    assert.deepEqual(third.results.map((card) => card.tmdbId), range(300, 320));
    assert.equal(third.nextPage, 4);
    // Pages 4 to 6 hold nothing allowed: two refills at most, then an empty answer that pages on.
    const fourth = (await app.get(`${APP}/discover/trending-movies?page=4`)).json();
    assert.deepEqual(fourth, { page: 4, nextPage: 7, results: [] });
    // Page 7 leaves 2; page 8, the last, adds 6 and ends the list.
    const seventh = (await app.get(`${APP}/discover/trending-movies?page=7`)).json();
    assert.deepEqual(seventh.results.map((card) => card.tmdbId), [718, 719, ...range(801, 807)]);
    assert.equal(seventh.nextPage, null);
    assert.deepEqual(listCalls(app), [1, 2, 3, 4, 5, 6, 7, 8]);
    // Across the answers, no title twice.
    const all = [first, third, fourth, seventh].flatMap((answer) => answer.results.map((card) => card.tmdbId));
    assert.equal(new Set(all).size, all.length);
  });

  it('leaves a refill page that would not fit for the next answer, read from the household\'s cache', async (t) => {
    const { pages, countries } = pagesOf({ foreign: range(0, 15) }, { foreign: [0] }, { foreign: [] });
    const app = await filteredApp(t, catalogue({ pages, countries }));
    const first = (await app.get(`${APP}/discover/trending-movies`)).json();
    assert.deepEqual(first.results.map((card) => card.tmdbId), range(115, 120));
    assert.equal(first.nextPage, 2, 'page 2 keeps 19, which would make 24');
    const second = (await app.get(`${APP}/discover/trending-movies?page=2`)).json();
    assert.deepEqual(second.results.map((card) => card.tmdbId), range(201, 220));
    assert.equal(second.nextPage, 3);
    assert.deepEqual(listCalls(app), [1, 2], 'page 2 was read once');
    assert.equal(detailCalls(app).length, 40, 'and its titles looked up once');
  });

  it('ends an answer at a refill page TMDB fails, and goes on from it next time; an empty page ends the list', async (t) => {
    const { pages, countries } = pagesOf({ foreign: range(0, 15) }, { foreign: [] });
    const options = catalogue({ pages, countries });
    const state = world({ ...options, tmdbLists: (pathname, page) => (page === 2 ? 500 : options.tmdbLists(pathname, page)) });
    const app = await startApp(t, state, { now: () => NOW });
    await app.store.setHouseholdOriginCountries('grove', ['US']);
    const failed = await app.get(`${APP}/discover/trending-movies`);
    assert.equal(failed.status, 200);
    assert.deepEqual({ page: failed.json().page, nextPage: failed.json().nextPage }, { page: 1, nextPage: 2 });
    assert.deepEqual(ids(failed), range(115, 120));
    state.tmdbLists = options.tmdbLists;
    assert.deepEqual(ids(await app.get(`${APP}/discover/trending-movies?page=2`)), range(200, 220));
    // An empty page after a full one is TMDB's end of the list (household B, its own pages).
    await app.store.setHouseholdOriginCountries('mill', ['US']);
    state.tmdbLists = (pathname, page) => (page === 2 ? [] : options.tmdbLists(pathname, page));
    const ended = (await app.get(`${APP}/discover/trending-movies`, { host: HOST_B, user: BOB })).json();
    assert.deepEqual({ nextPage: ended.nextPage, results: ended.results.map((card) => card.tmdbId) }, { nextPage: null, results: range(115, 120) });
  });

  it('looks up at most its share per request, and keeps the titles past it', async (t) => {
    const { pages, countries } = pagesOf({ foreign: range(0, 20) }, { foreign: range(0, 20) });
    const app = await filteredApp(t, catalogue({ pages, countries }), { originLookupLimits: { perRequest: 5 } });
    const answer = (await app.get(`${APP}/discover/trending-movies`)).json();
    // The first five are judged and left out; the 15 past the share are kept, so no refill.
    assert.deepEqual(answer.results.map((card) => card.tmdbId), range(105, 120));
    assert.equal(answer.nextPage, 2);
    assert.equal(detailCalls(app).length, 5);
    // The next request judges five more.
    assert.deepEqual(ids(await app.get(`${APP}/discover/trending-movies`)), range(110, 120));
    assert.equal(detailCalls(app).length, 10);
  });

  it('has at most its limit of a household\'s lookups at TMDB at once, however many rows it opens', async (t) => {
    const { pages, countries } = pagesOf({ foreign: [0] });
    const state = world(catalogue({ pages, countries, lists: [TRENDING_MOVIES, '/3/movie/top_rated'] }));
    state.tmdbDetailsDelayMs = 20;
    const app = await startApp(t, state, { now: () => NOW, originLookupLimits: { perHousehold: 3 } });
    await app.store.setHouseholdOriginCountries('grove', ['US']);
    const answers = await Promise.all([
      app.get(`${APP}/discover/trending-movies`), app.get(`${APP}/discover/top-movies`), app.get(`${APP}/discover/trending-movies`, { user: ANN }),
    ]);
    for (const answer of answers) assert.deepEqual(ids(answer), range(101, 120));
    assert.equal(state.detailsOpen.most, 3);
    // Shared and concurrent: each title looked up once.
    assert.equal(detailCalls(app).length, 20);
  });

  it('answers in time with what it knows when lookups are slow, and uses them once they are in', async (t) => {
    const { pages, countries } = pagesOf({ foreign: [0, 1] });
    const state = world(catalogue({ pages, countries }));
    state.tmdbDetailsDelayMs = 1000;
    const app = await startApp(t, state, { now: () => NOW, originLookupLimits: { deadlineMs: 30, perHousehold: 20 } });
    await app.store.setHouseholdOriginCountries('grove', ['US']);
    const started = performance.now();
    const late = await app.get(`${APP}/discover/trending-movies`);
    assert.ok(performance.now() - started < 800, 'not held for the lookups');
    assert.deepEqual(ids(late), range(100, 120), 'unknown yet, so kept');
    while (state.detailsOpen.now > 0) await new Promise((resolve) => setTimeout(resolve, 20));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(ids(await app.get(`${APP}/discover/trending-movies`)), range(102, 120));
    assert.equal(detailCalls(app).length, 20);
  });

  it('keeps every title when TMDB fails every lookup, and tries them again next time', async (t) => {
    const { pages, countries } = pagesOf({ foreign: range(0, 10) });
    const app = await filteredApp(t, catalogue({ pages, countries, failing: new Set(countries.keys()) }));
    assert.deepEqual(ids(await app.get(`${APP}/discover/trending-movies`)), range(100, 120));
    assert.deepEqual(ids(await app.get(`${APP}/discover/trending-movies`)), range(100, 120));
    assert.equal(detailCalls(app).length, 40, 'a failure is never remembered');
  });
});

describe('country filter on trending and top rated: everything else as before', { timeout: 60_000 }, () => {
  const UNCHANGED = [
    `${APP}/search?q=synthetic`,
    `${APP}/movie/${T_MOVIE}`,
    `${APP}/tv/${T_TV}`,
    `${APP}/tv/${T_TV}/season/1`,
    `${APP}/collection/900100`,
  ];
  // The fixture's film T_MOVIE is French here: search and its own page still show it, and "Get this" asks for it.
  const foreignFixture = { tmdbDetails: (mediaType, id) => (mediaType === 'movie' && id === T_MOVIE ? { origin_country: ['FR'], production_countries: [] } : undefined) };

  it('leaves search, title pages, collections and "Get this" of a filtered household exactly as without the filter', async (t) => {
    const app = await filteredApp(t, foreignFixture, { countries: ['US'] });
    const plain = await startApp(t, world(foreignFixture), { now: () => NOW });
    for (const pathname of UNCHANGED) {
      const answer = await app.get(pathname);
      assert.equal(answer.status, 200, pathname);
      assert.equal(serialized(answer), serialized(await plain.get(pathname)), pathname);
    }
    assert.ok(ids(await app.get(`${APP}/search?q=synthetic`)).includes(T_MOVIE));
    const filtered = await app.post(`${APP}/movie/${T_MOVIE}/get`);
    const unfiltered = await plain.post(`${APP}/movie/${T_MOVIE}/get`);
    assert.equal(filtered.status, 202);
    assert.equal(serialized(filtered), serialized(unfiltered));
    await app.background.settled();
    await plain.background.settled();
    const requests = (instance) => instance.seerr.calls.filter((call) => call.method === 'POST' && call.pathname === '/api/v1/request').length;
    assert.equal(requests(app), 1, 'the request reaches Seerr');
    assert.deepEqual(tmdbCalls(app).sort(), tmdbCalls(plain).sort(), 'and nothing else is asked of TMDB');
  });

  it('keeps an unfiltered household byte for byte as before, its calls and its cache too, while another is filtered', async (t) => {
    const app = await filteredApp(t, foreignFixture, { countries: ['US'] });
    const plain = await startApp(t, world(foreignFixture), { now: () => NOW });
    const rows = ['trending', 'trending-movies', 'trending-tv', 'top-movies', 'top-tv'].flatMap((row) => [`${APP}/discover/${row}`, `${APP}/discover/${row}?page=2`]);
    // The filtered household goes first, filling the shared countries.
    for (const pathname of rows) assert.equal((await app.get(pathname)).status, 200, pathname);
    assert.equal(ids(await app.get(`${APP}/discover/trending-movies`)).includes(T_MOVIE), false);
    const before = tmdbCalls(app).length;
    for (const pathname of rows) {
      const answer = await app.get(pathname, { host: HOST_B, user: BOB });
      assert.equal(serialized(answer), serialized(await plain.get(pathname, { host: HOST_B, user: BOB })), pathname);
    }
    assert.ok(ids(await app.get(`${APP}/discover/trending-movies`, { host: HOST_B, user: BOB })).includes(T_MOVIE), 'B still sees the French film');
    // B asked TMDB for exactly what B asks of a server where no household is filtered: no lookups, same pages.
    assert.deepEqual(tmdbCalls(app).slice(before).sort(), tmdbCalls(plain).sort());
    assert.equal(tmdbCalls(plain).some((call) => /^\/3\/(movie|tv)\/[0-9]+\?/.test(call)), false);
  });

  it('applies a change of filter at once, and off again answers as before', async (t) => {
    const app = await filteredApp(t, foreignFixture, { countries: ['US'] });
    const plain = await startApp(t, world(foreignFixture), { now: () => NOW });
    assert.equal(ids(await app.get(`${APP}/discover/trending-movies`)).includes(T_MOVIE), false);
    await app.store.setHouseholdOriginCountries('grove', ['FR']);
    assert.deepEqual(ids(await app.get(`${APP}/discover/trending-movies`)), [T_MOVIE]);
    await app.store.setHouseholdOriginCountries('grove', []);
    const pathname = `${APP}/discover/trending-movies`;
    assert.equal(serialized(await app.get(pathname)), serialized(await plain.get(pathname)));
  });
});

describe('country filter on trending and top rated: paging, duplicates and lookup budgets', { timeout: 60_000 }, () => {
  /** Every answer from page 1 on, following `nextPage` to the end. */
  async function crawl(app, row = 'trending-movies') {
    const answers = [];
    for (let page = 1; page !== null;) {
      const answer = (await app.get(`${APP}/discover/${row}${page === 1 ? '' : `?page=${page}`}`)).json();
      assert.ok(answers.length < 50, 'the list ends');
      if (answers.length) assert.ok(answer.page > answers.at(-1).page, 'nextPage only goes up');
      answers.push(answer);
      page = answer.nextPage;
    }
    return answers;
  }

  it('answers a title TMDB lists twice on one page once', async (t) => {
    const { pages, countries } = pagesOf({ foreign: [3] });
    pages[1][10] = film(105);
    pages[1][11] = film(105);
    const app = await filteredApp(t, catalogue({ pages, countries }));
    const answer = ids(await app.get(`${APP}/discover/trending-movies`));
    assert.deepEqual(answer, [100, 101, 102, 104, 105, 106, 107, 108, 109, 112, 113, 114, 115, 116, 117, 118, 119]);
    assert.equal(new Set(answer).size, answer.length);
  });

  it('answers a title once when a refill page repeats one, on its own page too', async (t) => {
    const { pages, countries } = pagesOf({ foreign: range(0, 16) }, { foreign: range(0, 12) });
    // Page 2 repeats page 1's 117, and holds 215 twice.
    pages[2][12] = film(117);
    pages[2][13] = film(215);
    const app = await filteredApp(t, catalogue({ pages, countries }));
    const answer = (await app.get(`${APP}/discover/trending-movies`)).json();
    assert.deepEqual(answer.results.map((card) => card.tmdbId), [116, 117, 118, 119, 215, 214, 216, 217, 218, 219]);
    assert.equal(answer.nextPage, 3);
  });

  it('never reads again a page an earlier answer took, and loses no allowed title, following nextPage to the end', async (t) => {
    // Eight pages, each with its own share of foreign titles; page 8 is TMDB's last, and full.
    const shares = [15, 3, 20, 20, 9, 14, 0, 18];
    const { pages, countries } = pagesOf(...shares.map((count) => ({ foreign: range(0, count) })));
    const app = await filteredApp(t, catalogue({ pages, countries, totalPages: 8 }));
    const answers = await crawl(app);
    const shown = answers.flatMap((answer) => answer.results.map((card) => card.tmdbId));
    const allowed = Object.values(pages).flat().map((entry) => entry.id).filter((id) => countries.get(id)[0] === 'US');
    assert.deepEqual(shown, allowed, 'every allowed title, in TMDB\'s order, each once');
    assert.equal(answers.at(-1).nextPage, null);
    for (const answer of answers) assert.ok(answer.results.length <= 20);
    // Each TMDB page read once (a page left for the next answer comes from the household's cache), never past the last.
    assert.deepEqual(listCalls(app), [1, 2, 3, 4, 5, 6, 7, 8]);
    // The answers, worked out by hand from the shares (kept: 5, 17, 0, 0, 11, 6, 20, 2): page 1 keeps 5 and leaves
    // page 2 (17 more would make 22); page 3 keeps nothing, refills page 4 (nothing), and then has used its 40 lookups;
    // page 6 keeps 6 and leaves page 7 (20 more); page 8 is TMDB's last.
    assert.deepEqual(answers.map((answer) => answer.page), [1, 2, 3, 5, 6, 7, 8]);
    assert.deepEqual(answers.map((answer) => answer.nextPage), [2, 3, 5, 6, 7, 8, null]);
    assert.deepEqual(answers.map((answer) => answer.results.length), [5, 17, 0, 11, 6, 20, 2]);
  });

  it('ends the list at TMDB\'s last page even when it is full, and never refills past it', async (t) => {
    const { pages, countries } = pagesOf({ foreign: [] }, { foreign: range(0, 15) });
    const app = await filteredApp(t, catalogue({ pages, countries, totalPages: 2 }));
    const last = (await app.get(`${APP}/discover/trending-movies?page=2`)).json();
    assert.deepEqual({ nextPage: last.nextPage, results: last.results.map((card) => card.tmdbId) }, { nextPage: null, results: range(215, 220) });
    assert.deepEqual(listCalls(app), [2], 'only 5 left, but page 2 is the last: no page 3');
    // A refill that reaches the last page ends the list there.
    const { pages: refillPages, countries: refillCountries } = pagesOf({ foreign: range(0, 15) }, { foreign: range(0, 10) });
    const refilled = await filteredApp(t, catalogue({ pages: refillPages, countries: refillCountries, totalPages: 2 }));
    const answer = (await refilled.get(`${APP}/discover/trending-movies`)).json();
    assert.deepEqual({ nextPage: answer.nextPage, results: answer.results.map((card) => card.tmdbId) }, { nextPage: null, results: [...range(115, 120), ...range(210, 220)] });
    assert.deepEqual(listCalls(refilled), [1, 2]);
  });

  it('with the default share, stops refilling once a cold cache has used it, adding no unchecked titles', async (t) => {
    // Nothing cached and every film foreign: the first two pages use the request's 40 lookups.
    const { pages, countries } = pagesOf({ foreign: range(0, 20) }, { foreign: range(0, 20) }, { foreign: range(0, 20) }, { foreign: [] });
    const app = await filteredApp(t, catalogue({ pages, countries }));
    const first = (await app.get(`${APP}/discover/trending-movies`)).json();
    assert.deepEqual(first, { page: 1, nextPage: 3, results: [] }, 'a short page with a nextPage, not page 3 unchecked');
    assert.deepEqual(listCalls(app), [1, 2]);
    assert.equal(detailCalls(app).length, MAX_ORIGIN_LOOKUPS_PER_REQUEST);
    // The next answer judges page 3 with a share of its own, and fills from page 4.
    const third = (await app.get(`${APP}/discover/trending-movies?page=3`)).json();
    assert.deepEqual({ nextPage: third.nextPage, results: third.results.map((card) => card.tmdbId) }, { nextPage: 5, results: range(400, 420) });
  });

  it('leaves a refill page it cannot judge in full for the next answer', async (t) => {
    const { pages, countries } = pagesOf({ foreign: range(0, 15) }, { foreign: range(0, 5) });
    const app = await filteredApp(t, catalogue({ pages, countries }), { originLookupLimits: { perRequest: 25 } });
    const first = (await app.get(`${APP}/discover/trending-movies`)).json();
    // Page 2 had 5 lookups left for its 20 films: not taken, so not answered unchecked.
    assert.deepEqual({ nextPage: first.nextPage, results: first.results.map((card) => card.tmdbId) }, { nextPage: 2, results: range(115, 120) });
    const second = (await app.get(`${APP}/discover/trending-movies?page=2`)).json();
    assert.deepEqual(second.results.map((card) => card.tmdbId), range(205, 220));
    assert.deepEqual(listCalls(app), [1, 2], 'page 2 read once');
    assert.equal(detailCalls(app).length, 40, 'each film looked up once');
  });

  it('remembers at most its capacity of titles, the least recently used forgotten first', async (t) => {
    const { pages, countries } = pagesOf({ foreign: [0] }, { foreign: [0] });
    const app = await filteredApp(t, catalogue({ pages, countries }), { originLookupLimits: { maxEntries: 30 } });
    await app.get(`${APP}/discover/trending-movies`);
    await app.get(`${APP}/discover/trending-movies?page=2`);
    assert.equal(detailCalls(app).length, 40);
    // Room for 30: page 2's 20 titles are still known; of page 1's, the 10 used longest ago are gone.
    assert.deepEqual(ids(await app.get(`${APP}/discover/trending-movies?page=2`, { user: ANN })), range(201, 220));
    assert.equal(detailCalls(app).length, 40);
    assert.deepEqual(ids(await app.get(`${APP}/discover/trending-movies`, { user: ANN })), range(101, 120));
    // Page 1 in order: each title looked up again pushes out the least recently used, page 1's own last 10 among them.
    assert.equal(detailCalls(app).length, 60);
  });

  it('frees a household\'s lookup places when TMDB times out, and looks up again next time', async (t) => {
    const { pages, countries } = pagesOf({ foreign: [0, 1] });
    const state = world(catalogue({ pages, countries }));
    state.tmdbDetailsDelayMs = 1000;
    const app = await startApp(t, state, {
      now: () => NOW,
      catalogueLimits: { perSecond: 1000, burst: 1000, callTimeoutMs: 40 },
      originLookupLimits: { perHousehold: 1, perRequest: 3, deadlineMs: 2000 },
    });
    await app.store.setHouseholdOriginCountries('grove', ['US']);
    // One place, three lookups, each timed out in turn: all kept.
    assert.deepEqual(ids(await app.get(`${APP}/discover/trending-movies`)), range(100, 120));
    state.tmdbDetailsDelayMs = 0;
    // The place is free again: the next request's lookups go through and are judged.
    assert.deepEqual(ids(await app.get(`${APP}/discover/trending-movies`)), range(102, 120));
  });
});

describe('country filter on trending and top rated: deadline and the last page', { timeout: 60_000 }, () => {
  it('still judges a title by its cached countries after the request\'s wait is over', async (t) => {
    const { pages, countries } = pagesOf({ foreign: [0, 1] });
    const state = world(catalogue({ pages, countries }));
    const app = await startApp(t, state, { now: () => NOW, originLookupLimits: { deadlineMs: 150 } });
    await app.store.setHouseholdOriginCountries('grove', ['US']);
    await app.store.setHouseholdOriginCountries('mill', ['US']);
    // Household B fills the shared cache. One request cannot: with lookups taking 100 ms and 4 places, its 150 ms wait
    // ends with titles still waiting for a place, and those are skipped. So B asks again, after its lookups at TMDB
    // have answered, until a request starts no lookup (each starts one for every title not yet known), at most 10 times.
    state.tmdbDetailsDelayMs = 100;
    const settle = async () => {
      for (let wait = 0; wait < 100 && (state.detailsOpen?.now ?? 0) > 0; wait += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(state.detailsOpen?.now ?? 0, 0, 'every lookup at TMDB has answered');
      // The answers reach the cache.
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    let warmed = false;
    let rounds = 0;
    for (; rounds < 10 && !warmed; rounds += 1) {
      const before = detailCalls(app).length;
      await app.get(`${APP}/discover/trending-movies`, { host: HOST_B, user: BOB });
      await settle();
      warmed = detailCalls(app).length === before && before > 0;
    }
    assert.ok(warmed, 'the shared cache is warm');
    assert.ok(rounds > 2, 'the first request alone did not fill it');
    state.tmdbDetailsDelayMs = 0;
    // Full: each of the 20 films looked up exactly once (only an answer is kept, and a kept one is never asked again).
    const looked = detailCalls(app);
    assert.equal(looked.length, 20);
    assert.equal(new Set(looked).size, 20);
    assert.deepEqual(ids(await app.get(`${APP}/discover/trending-movies`, { host: HOST_B, user: BOB })), range(102, 120));
    // Household A's own page comes from TMDB after A's 150 ms wait is over: the cached countries still count.
    state.tmdbListDelayMs = 500;
    assert.deepEqual(ids(await app.get(`${APP}/discover/trending-movies`)), range(102, 120));
    assert.equal(detailCalls(app).length, 20, 'no lookups: all known');
  });

  it('never pages or refills past page 500, even when TMDB counts more pages', async (t) => {
    const pages = {};
    const countries = new Map();
    for (const page of [499, 500]) {
      const built = filmPage(page, range(0, 15));
      pages[page] = built.entries;
      for (const [id, value] of built.countries) countries.set(id, value);
    }
    const app = await filteredApp(t, catalogue({ pages, countries, totalPages: 1000 }));
    // Page 500 keeps 5, but there is no page 501 to fill from, and no next page.
    const last = (await app.get(`${APP}/discover/trending-movies?page=500`)).json();
    assert.deepEqual({ nextPage: last.nextPage, results: last.results.map((card) => card.tmdbId) }, { nextPage: null, results: range(50015, 50020) });
    assert.deepEqual(listCalls(app), [500]);
    // Page 499 keeps 5 and fills from page 500, then stops.
    const before = (await app.get(`${APP}/discover/trending-movies?page=499`, { host: HOST_B, user: BOB })).json();
    assert.deepEqual(before.nextPage, 500, 'household B is unfiltered: its own path, unchanged');
    await app.store.setHouseholdOriginCountries('mill', ['US']);
    const refilled = (await app.get(`${APP}/discover/trending-movies?page=499`, { host: HOST_B, user: BOB })).json();
    assert.deepEqual({ nextPage: refilled.nextPage, results: refilled.results.map((card) => card.tmdbId) },
      { nextPage: null, results: [...range(49915, 49920), ...range(50015, 50020)] });
    assert.equal(listCalls(app).some((page) => page > 500), false);
  });
});
