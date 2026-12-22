// What a kids profile may open in the household app: only titles they are allowed to see, and only their own requests.
// Household "grove": Alice (a grown-up) and Ann (a kids profile, limited to rating 10). T_MOVIE is rated 18; T_TV and
// OWN_MOVIE are fine for Ann.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ADMIN_HOST, ALICE, ANN, ITEMS, OWN_MOVIE, T_MOVIE, T_TV, startApp, world } from './support/household-app.mjs';

const APP = '/jellypass/app/v1';
const UNKNOWN = 900999;
const NOT_FOUND = '{"error":"not_found"}';
const ADULT_ONLY = 900031;
const SWITCHES = ['EnableLiveTvManagement', 'EnableLiveTvAccess', 'EnablePublicSharing', 'EnableSharedDeviceControl', 'EnableRemoteControlOfOtherUsers', 'EnableContentDeletion'];
const parts = (ids) => ids.map((id) => ({ id, title: `Synthetic Film ${id}`, release_date: '2010-01-01' }));

const kidsWorld = (options = {}) => world({
  items: [
    { Id: ITEMS.tMovie, Name: 'Synthetic Movie One', Type: 'Movie', ProviderIds: { Tmdb: String(T_MOVIE) }, Tags: [], library: 'shared', ParentalRating: 18 },
    { Id: ITEMS.tSeries, Name: 'Synthetic Series', Type: 'Series', ProviderIds: { Tmdb: String(T_TV) }, Tags: [], library: 'shared' },
  ],
  episodes: [{ SeriesId: ITEMS.tSeries, ParentIndexNumber: 1, IndexNumber: 1 }],
  jellyfinUsers: { [ANN]: { Name: 'Ann', Policy: { BlockedTags: ['jellypass-held-elsewhere'], EnabledFolders: ['shared'], MaxParentalRating: 10 } } },
  tmdbMovies: { [ADULT_ONLY]: { title: 'Synthetic Film 900031', release_date: '2010-01-01' } },
  tmdbCollections: {
    900170: { name: 'Synthetic Mixed', parts: parts([OWN_MOVIE, T_MOVIE, ADULT_ONLY]) },
    900171: { name: 'Synthetic Grown-up', parts: parts([T_MOVIE, ADULT_ONLY]) },
  },
  ...options,
});

/** Grove with Ann as its kids profile and Kids mode on, with the household's Get this and Discover switches as given. */
async function start(t, state = kidsWorld(), { getThis = false, discover = false, enabled = true } = {}) {
  const app = await startApp(t, state, { kids: true });
  const admin = (pathname, body) => app.post(pathname, body, { host: ADMIN_HOST, user: null, headers: { Authorization: 'Bearer admin-secret' }, method: 'PUT' });
  assert.equal((await admin('/v1/groups/grove/kids', { profileIds: [ANN] })).status, 200);
  const restrictions = { maxParentalRating: null, blockUnratedItems: [], switches: Object.fromEntries(SWITCHES.map((key) => [key, false])), libraries: { included: [], reviewed: {} }, householdApp: { getThis, discover } };
  assert.equal((await admin('/v1/groups/grove/kids/restrictions', restrictions)).status, 200);
  if (enabled) assert.equal((await admin('/v1/groups/grove/kids', { enabled: true })).status, 200);
  app.tmdb.calls.length = 0;
  return app;
}
const titleCalls = (app) => app.tmdb.calls.filter((call) => /^\/3\/(movie|tv)\//.test(call.pathname));

describe('kids profiles in the household app', { timeout: 60_000 }, () => {
  it('open no page of a title they may not see, answered as one that does not exist, before TMDB is asked', async (t) => {
    const app = await start(t);
    const unknown = await app.get(`${APP}/movie/${UNKNOWN}`, { user: ANN });
    assert.deepEqual([unknown.status, unknown.text], [404, NOT_FOUND]);
    const { date: _date, ...headers } = unknown.headers;
    for (const pathname of [`/movie/${T_MOVIE}`, `/movie/${ADULT_ONLY}`, `/tv/${UNKNOWN}`, `/tv/${UNKNOWN}/season/1`]) {
      const answer = await app.get(`${APP}${pathname}`, { user: ANN });
      const { date: _other, ...otherHeaders } = answer.headers;
      assert.deepEqual([answer.status, answer.text, otherHeaders], [404, NOT_FOUND, headers], pathname);
    }
    assert.deepEqual(titleCalls(app), []);
    // The grown-up in the same household opens them as before.
    assert.equal((await app.get(`${APP}/movie/${T_MOVIE}`)).json().state, 'in_library');
    assert.equal((await app.get(`${APP}/movie/${ADULT_ONLY}`)).status, 200);
  });

  it('applies title limits to a kids profile on a device identified by the app', async (t) => {
    const app = await start(t);
    const deviceId = 'kids-browser-device';
    await app.store.addKidsDevice('grove', {
      id: 'kids-browser-binding', deviceId, scope: 'kids', label: 'Kids browser',
      client: 'JellyPass', deviceName: 'Browser', appVersion: '1.0', method: 'recent_device',
      boundAt: new Date().toISOString(), boundBy: { kind: 'root' },
    });
    const onDevice = (path, user) => app.get(`${APP}${path}`, { user, headers: { 'X-Emby-Device-Id': deviceId } });
    assert.deepEqual((await onDevice('/me', ANN)).json().kids, { profile: true, device: true });
    assert.equal((await onDevice(`/movie/${OWN_MOVIE}`, ANN)).status, 200);
    const restricted = await onDevice(`/movie/${T_MOVIE}`, ANN);
    assert.deepEqual([restricted.status, restricted.text], [404, NOT_FOUND]);
    assert.equal((await onDevice(`/movie/${OWN_MOVIE}`, ALICE)).status, 401);
  });

  it('open the titles they may see: a film, a series and its seasons', async (t) => {
    const app = await start(t);
    assert.equal((await app.get(`${APP}/movie/${OWN_MOVIE}`, { user: ANN })).json().state, 'in_library');
    const series = await app.get(`${APP}/tv/${T_TV}`, { user: ANN });
    assert.deepEqual([series.status, series.json().state], [200, 'in_library']);
    assert.equal((await app.get(`${APP}/tv/${T_TV}/season/1`, { user: ANN })).status, 200);
    assert.equal((await app.get(`${APP}/tv/${T_TV}/season/2`, { user: ANN })).status, 200);
  });

  it('see only the films of a collection they may see, and no collection that has none', async (t) => {
    const app = await start(t);
    const mixed = await app.get(`${APP}/collection/900170`, { user: ANN });
    assert.deepEqual(mixed.json().films.map((film) => film.tmdbId), [OWN_MOVIE]);
    const [blocked, unknown] = [await app.get(`${APP}/collection/900171`, { user: ANN }), await app.get(`${APP}/collection/900998`, { user: ANN })];
    assert.deepEqual([blocked.status, blocked.text], [404, NOT_FOUND]);
    assert.deepEqual([unknown.status, unknown.text], [404, NOT_FOUND]);
    assert.equal((await app.get(`${APP}/collection/900170`)).json().films.length, 3, 'a grown-up sees them all');
  });

  it('open any title again with the household\'s Discover switch on, or Kids mode off', async (t) => {
    for (const options of [{ discover: true }, { enabled: false }]) {
      const app = await start(t, kidsWorld(), options);
      assert.equal((await app.get(`${APP}/movie/${T_MOVIE}`, { user: ANN })).status, 200, JSON.stringify(options));
      assert.equal((await app.get(`${APP}/collection/900171`, { user: ANN })).json().films.length, 2);
    }
  });

  it('see their own requests only: in the list, and in the state of every card, title and season', async (t) => {
    const state = kidsWorld({ tmdbMovies: { [ADULT_ONLY]: { title: 'Synthetic Film 900031', release_date: '2010-01-01' }, 900032: { title: 'Synthetic Film 900032', release_date: '2010-01-01' } } });
    const app = await start(t, state, { getThis: true, discover: true });
    assert.equal((await app.post(`${APP}/movie/${ADULT_ONLY}/get`)).status, 202);
    assert.equal((await app.post(`${APP}/tv/${T_TV}/get`, { seasons: [2] })).status, 202);
    assert.equal((await app.post(`${APP}/movie/900032/get`, undefined, { user: ANN })).status, 202);
    await app.background.settled();
    const list = async (user) => (await app.get(`${APP}/requests`, { user })).json().results.map((entry) => [entry.tmdbId, entry.byYou]).sort();
    assert.deepEqual(await list(ALICE), [[T_TV, true], [ADULT_ONLY, true], [900032, false]].sort());
    assert.deepEqual(await list(ANN), [[900032, true]]);
    const states = async (user) => {
      const title = (await app.get(`${APP}/movie/${ADULT_ONLY}`, { user })).json().state;
      const season = (await app.get(`${APP}/tv/${T_TV}/season/2`, { user })).json().state;
      const series = (await app.get(`${APP}/tv/${T_TV}`, { user })).json().seasons.find((entry) => entry.seasonNumber === 2).state;
      const cards = (await app.get(`${APP}/search?q=synthetic`, { user })).json().results;
      const own = (await app.get(`${APP}/movie/900032`, { user })).json().state;
      return [title, season, series, cards.find((card) => card.tmdbId === ADULT_ONLY).state, own];
    };
    assert.deepEqual(await states(ALICE), ['requested', 'requested', 'requested', 'requested', 'requested']);
    assert.deepEqual(await states(ANN), ['get_this', 'get_this', 'get_this', 'get_this', 'requested']);
  });

  it('see no one else\'s requests with every switch off either, nor a title of theirs that is ready', async (t) => {
    const app = await start(t);
    assert.equal((await app.post(`${APP}/movie/${ADULT_ONLY}/get`)).status, 202);
    await app.background.settled();
    assert.equal((await app.get(`${APP}/requests`)).json().results.length, 1);
    assert.deepEqual((await app.get(`${APP}/requests`, { user: ANN })).json(), { results: [] });
  });
});
