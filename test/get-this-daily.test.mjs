// A member's cap on "Get this" in any 24 hours (GET_THIS_DAILY_LIMIT_PER_USER), counted from the records it leaves.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { ALICE, ANN, BOB, ITEMS, OWN_MOVIE, REQUEST, SEERR_IDS, T_MOVIE, T_TV, seerrRequest, startApp, world } from './support/household-app.mjs';

const APP = '/jellypass/app/v1';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const FILMS = Array.from({ length: 40 }, (_, index) => 900040 + index);
/** Budgets out of the way: these tests are about the daily cap alone. */
const OPEN = { perUser: 1000, perClient: 1000, perHousehold: 1000 };
const filmWorld = (extra = {}) => world({ tmdbMovies: Object.fromEntries(FILMS.map((id) => [id, { title: `Synthetic Film ${id}`, release_date: '2010-01-01' }])), ...extra });
const clockAt = (value = Date.parse('2026-12-01T12:00:00Z')) => ({ value, now() { return this.value; } });

async function start(t, { state = filmWorld(), clock = clockAt(), ...options } = {}) {
  t.mock.method(console, 'warn', () => undefined);
  const app = await startApp(t, state, { getThisLimits: OPEN, now: () => clock.value, ...options });
  return {
    app,
    clock,
    send: (tmdbId, { user = ALICE } = {}) => app.post(`${APP}/movie/${tmdbId}/get`, undefined, { user }),
    /** Asks and waits for what follows. */
    ask: async (tmdbId, { user = ALICE } = {}) => {
      const answer = await app.post(`${APP}/movie/${tmdbId}/get`, undefined, { user });
      await app.background.settled();
      return answer.status;
    },
  };
}

describe('"Get this": a member\'s daily cap', { timeout: 60_000 }, () => {
  it('takes 30 titles in any 24 hours by default, then says when the next one can be asked for', async (t) => {
    const { app, clock, ask, send } = await start(t);
    const started = clock.value;
    for (const [index, tmdbId] of FILMS.slice(0, 30).entries()) {
      clock.value = started + index * 60_000;
      assert.equal(await ask(tmdbId), 202);
    }
    clock.value = started + HOUR;
    const refused = await send(FILMS[30]);
    assert.equal(refused.status, 429);
    assert.equal(refused.text, `{"error":"too_many_requests","retryAfterSeconds":${23 * 3600}}`);
    assert.equal(refused.headers['retry-after'], String(23 * 3600));
    assert.equal(app.seerr.posts.length, 30, 'nothing was asked of Seerr');
    // Another member of the household has their own.
    assert.equal(await ask(FILMS[30], { user: ANN }), 202);
    // Rolling: a day after the first, one more; not the whole 30 again.
    clock.value = started + DAY - 1000;
    assert.equal((await send(FILMS[31])).headers['retry-after'], '1');
    clock.value = started + DAY;
    assert.equal(await ask(FILMS[31]), 202);
    assert.equal((await send(FILMS[32])).headers['retry-after'], '60');
  });

  it('holds for calls sent at once, whatever they are still waiting for', async (t) => {
    const { app, send } = await start(t, { getThisDailyLimit: 5 });
    let release;
    app.seerr.state.holdQuota = new Promise((resolve) => { release = resolve; });
    const answers = await Promise.all(FILMS.slice(0, 20).map((tmdbId) => send(tmdbId)));
    release();
    await app.background.settled();
    assert.deepEqual([202, 429].map((status) => answers.filter((answer) => answer.status === status).length), [5, 15]);
    assert.equal(app.seerr.posts.length, 5);
  });

  it('holds across a restart', async (t) => {
    const clock = clockAt();
    const first = await start(t, { clock, getThisDailyLimit: 2 });
    for (const tmdbId of FILMS.slice(0, 2)) assert.equal(await first.ask(tmdbId), 202);
    const stateFile = JSON.parse(await readFile(first.app.stateFile, 'utf8'));
    assert.equal(stateFile.version, 10);
    const second = await start(t, { clock, stateFile, getThisDailyLimit: 2 });
    assert.equal((await second.send(FILMS[2])).status, 429);
    // A request whose outcome was still open at the restart counts too: its intent is in the state file.
    const intent = { householdId: 'grove', jellyfinUserId: ALICE, mediaType: 'movie', tmdbId: FILMS[5], seasons: [], observedAbsentAt: new Date(clock.value).toISOString(), createdAt: new Date(clock.value).toISOString(), status: 'submitting' };
    const third = await start(t, { clock, stateFile: { ...stateFile, appRequestIntents: { 'intent-1': intent } }, getThisDailyLimit: 3 });
    assert.equal((await third.send(FILMS[2])).status, 429);
  });

  it('gives back what came to nothing: not eligible, refused by Seerr, failed, declined, or already theirs', async (t) => {
    const nobody = await start(t, { getThisDailyLimit: 1, state: filmWorld({ seerrUsers: { [SEERR_IDS[ALICE]]: { jellyfinUserId: ALICE, permissions: 0 } } }) });
    for (const tmdbId of FILMS.slice(0, 3)) assert.equal(await nobody.ask(tmdbId), 202);
    const blocked = await start(t, { getThisDailyLimit: 1, state: filmWorld({ blocklist: [{ mediaType: 'movie', tmdbId: FILMS[0] }] }) });
    for (const tmdbId of [FILMS[0], OWN_MOVIE]) assert.equal(await blocked.ask(tmdbId), 202);
    // Seerr itself refuses the request (the member lost the permission meanwhile).
    const { app: seerrApp } = blocked;
    let release;
    seerrApp.seerr.state.holdRequests = new Promise((resolve) => { release = resolve; });
    assert.equal((await blocked.send(FILMS[3])).status, 202);
    while (seerrApp.seerr.posts.length < 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal((await blocked.send(FILMS[4])).status, 429, 'counted while it is still running');
    seerrApp.seerr.state.seerrUsers[SEERR_IDS[ALICE]].permissions = 0;
    release();
    await seerrApp.background.settled();
    seerrApp.seerr.state.seerrUsers[SEERR_IDS[ALICE]].permissions = REQUEST;
    assert.deepEqual(seerrApp.store.listAppRequests(), []);
    assert.equal(await blocked.ask(FILMS[1]), 202);
    // Asked for already: nothing new, so nothing counted, but the cap is reached for anything.
    assert.equal((await blocked.send(FILMS[2])).status, 429);
    for (const status of ['declined', 'failed']) {
      const { app, ask, send } = await start(t, { getThisDailyLimit: 1 });
      assert.equal(await ask(FILMS[0]), 202);
      assert.equal((await send(FILMS[1])).status, 429, status);
      const [[id]] = app.store.listAppRequests();
      await app.store.writeAppRequests({ update: [{ id, status }] });
      assert.equal(await ask(FILMS[1]), 202, status);
    }
  });

  it('still counts a request that was cancelled, so asking and cancelling in turn does not get round it', async (t) => {
    const { app, clock, ask, send } = await start(t, { getThisDailyLimit: 3 });
    for (let round = 0; round < 3; round += 1) {
      assert.equal(await ask(FILMS[0]), 202);
      const [entry] = (await app.get(`${APP}/requests`)).json().results;
      assert.equal((await app.post(`${APP}/requests/${entry.id}/cancel`)).status, 202);
      await app.background.settled();
      assert.deepEqual((await app.get(`${APP}/requests`)).json().results, []);
      clock.value += 1000;
    }
    assert.equal((await send(FILMS[0])).status, 429);
    assert.equal(app.seerr.posts.length, 3);
    // Cancelling itself is never refused by the cap.
    assert.equal((await app.post(`${APP}/requests/${'A'.repeat(22)}/cancel`)).status, 202);
  });

  it('counts one call as one, however many seasons it asks for and however they are got', async (t) => {
    // Season 1 is followed (Ann asked for it in Seerr), season 2 is requested: two records of one call.
    const theirs = { ...seerrRequest({ type: 'tv', tmdbId: T_TV, status: 1, seasons: [1] }), id: 7300700 };
    theirs.requestedBy = { ...theirs.requestedBy, id: SEERR_IDS[ANN] };
    const { app, send, ask } = await start(t, { getThisDailyLimit: 2, state: filmWorld({ requests: { [SEERR_IDS[ANN]]: [theirs] } }) });
    assert.equal((await app.post(`${APP}/tv/${T_TV}/get`, { seasons: [1, 2] })).status, 202);
    await app.background.settled();
    assert.equal(app.store.listAppRequests().length, 2);
    assert.equal(await ask(FILMS[0]), 202);
    assert.equal((await send(FILMS[1])).status, 429);
  });

  it('counts the same whether the title is requested, followed or already in Jellyfin', async (t) => {
    // Bob's household holds T through his request, which Alice cannot see; Ann's request for another film is still open in Seerr.
    const item = { Id: ITEMS.tMovie, Name: 'Synthetic Movie One', Type: 'Movie', ProviderIds: { Tmdb: String(T_MOVIE) }, Tags: [], library: 'shared' };
    const bobs = { ...seerrRequest({ type: 'movie', tmdbId: T_MOVIE, status: 5 }), id: 7300501 };
    bobs.requestedBy = { ...bobs.requestedBy, id: SEERR_IDS[BOB] };
    const theirs = { ...seerrRequest({ type: 'movie', tmdbId: FILMS[0], status: 1 }), id: 7300701 };
    theirs.requestedBy = { ...theirs.requestedBy, id: SEERR_IDS[ANN] };
    for (const [branch, tmdbId, state] of [
      ['request', FILMS[1], {}],
      ['interest', FILMS[0], { requests: { [SEERR_IDS[ANN]]: [theirs] } }],
      ['join', T_MOVIE, {
        items: [item],
        requests: { [SEERR_IDS[BOB]]: [bobs] },
        grants: [{ request: { itemId: ITEMS.tMovie, mediaType: 'movie', requestId: '7300501', userId: BOB, groupIds: ['mill'] } }],
      }],
    ]) {
      const { app, ask, send } = await start(t, { getThisDailyLimit: 1, reconcile: true, state: filmWorld(state) });
      assert.equal(await ask(tmdbId), 202);
      assert.deepEqual(app.store.listAppRequests().map(([, record]) => record.branch), [branch]);
      assert.equal((await send(FILMS[2])).status, 429, branch);
    }
  });

  it('counts a request Seerr may have made without saying so', async (t) => {
    t.mock.method(console, 'error', () => undefined);
    const { app, ask, send } = await start(t, { getThisDailyLimit: 1 });
    app.seerr.state.failCreated = true;
    assert.equal(await ask(FILMS[0]), 202);
    assert.deepEqual([app.store.listAppRequests().length, app.store.listAppRequestIntents().length], [0, 1]);
    assert.equal((await send(FILMS[1])).status, 429);
  });

  it('keeps the living member’s history when a person is forgotten, including older ID spellings', async (t) => {
    const { app, clock, ask, send } = await start(t, { getThisDailyLimit: 1 });
    await app.store.writeAppRequests({ add: [{
      householdId: 'grove', jellyfinUserId: ALICE.toUpperCase().replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5'),
      mediaType: 'movie', tmdbId: FILMS[0], seasons: [], branch: 'join', status: 'completed',
      createdAt: new Date(clock.value).toISOString(), updatedAt: new Date(clock.value).toISOString(),
    }] });
    assert.equal(await ask(FILMS[1], { user: ANN }), 202);
    delete app.jellyfin.state.jellyfinUsers[ANN];
    await app.service.forgetPerson(ANN);
    assert.ok(app.store.listAppRequests().every(([, record]) => record.jellyfinUserId !== ANN));
    const stateFile = JSON.parse(await readFile(app.stateFile, 'utf8'));
    const restarted = await start(t, { clock, stateFile, getThisDailyLimit: 1 });
    assert.equal((await send(FILMS[2])).status, 429);
    assert.equal((await restarted.send(FILMS[2])).status, 429);
  });

  it('waits for a member’s accepted request to settle before forgetting them', async (t) => {
    const { app, send } = await start(t, { getThisDailyLimit: 1 });
    let release;
    app.seerr.state.holdQuota = new Promise((resolve) => { release = resolve; });
    assert.equal((await send(FILMS[0], { user: ANN })).status, 202);
    delete app.jellyfin.state.jellyfinUsers[ANN];
    try {
      await assert.rejects(app.service.forgetPerson(ANN), { code: 'person_request_in_progress' });
    } finally {
      release();
      await app.background.settled();
    }
    await app.service.forgetPerson(ANN);
    assert.ok(app.store.listAppRequests().every(([, record]) => record.jellyfinUserId !== ANN));
  });

  it('records a membership change and refuses submissions after shutdown', async (t) => {
    const { app } = await start(t);
    const input = {
      callerId: BOB, householdId: 'grove', mediaType: 'movie', tmdbId: FILMS[0], seasons: [],
      ownView: async () => assert.fail('no title read was expected'),
    };
    const before = app.service.renderMetrics();
    await app.requests.submit(input);
    const eligibleMetric = /jfa_app_get_this_total\{result="ineligible"\} 1/;
    assert.doesNotMatch(before, eligibleMetric);
    assert.match(app.service.renderMetrics(), eligibleMetric);
    await app.background.stop();
    await assert.rejects(app.requests.submit(input), { name: 'GetThisRefusedError' });
    assert.match(app.service.renderMetrics(), eligibleMetric);
  });

  it('logs the refusal without the caller or the title', async (t) => {
    const { ask, send } = await start(t, { getThisDailyLimit: 1 });
    await ask(FILMS[0]);
    console.warn.mock.resetCalls();
    await send(FILMS[1]);
    assert.deepEqual(console.warn.mock.calls.map((call) => JSON.parse(call.arguments[0])), [
      { level: 'warn', message: 'household app get this limit reached', endpoint: 'get', limiter: 'daily', limit: 1, retryAfterSeconds: 86400 },
    ]);
  });
});
