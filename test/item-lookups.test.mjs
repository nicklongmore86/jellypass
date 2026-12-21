// How many items one request on a household host has Jellyfin look up, whatever it names.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { ALICE, HOST_A, ITEMS, get, startApp, world } from './support/household-app.mjs';

const alice = { Host: HOST_A, Authorization: 'MediaBrowser Client="Jellyfin Web", Device="Firefox", DeviceId="item-lookups", Version="10.11.3", Token="token-alice"' };
const ITEM = ITEMS.ownMovie;
const dashed = (id) => id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
const subtitles = (id) => `/Videos/${id}/${id}/Subtitles/2/0/Stream.vtt`;
const lookups = (app) => app.jellyfin.requests.filter((request) => /^\/Users\/[^/]+\/Items\/[^/]+$/.test(request.pathname));
const relayed = (app) => app.jellyfin.requests.filter((request) => !/^\/Users\//.test(request.pathname));
/** `id` with dashes put in `count` different places: one ID to a reader that drops them, `count` to one that does not. */
const scattered = (id, count) => Array.from({ length: count }, (_, index) => {
  const mask = index + 1;
  return [...id].map((digit, position) => (mask >> position) & 1 ? `${digit}-` : digit).join('');
});

describe('the items a request has Jellyfin look up', { timeout: 60_000 }, () => {
  it('are one for one item, however many times and ways a request spells its ID', async (t) => {
    const app = await startApp(t, world());
    const hex = '3a3a0000333300003333000033330000';
    app.jellyfin.state.items.push({ Id: hex, Name: 'Letters', Type: 'Movie', Tags: [], library: 'shared' });
    for (const id of [ITEM, hex]) {
      const forms = [id, dashed(id), `{${dashed(id)}}`, `(${dashed(id)})`].flatMap((form) => [form, form.toUpperCase()]);
      const query = Array.from({ length: 200 }, (_, index) => `itemId=${encodeURIComponent(forms[index % forms.length])}`).join('&');
      const before = lookups(app).length;
      await get(app.port, `${subtitles(dashed(id))}?${query}`, alice);
      assert.deepEqual(lookups(app).slice(before).map((request) => request.pathname), [`/Users/${ALICE}/Items/${id}`]);
      assert.equal(relayed(app).at(-1).path, `${subtitles(dashed(id))}?${query}`, 'relayed as it was sent');
    }
  });

  it('are at most two: a request that names more is refused before Jellyfin is asked', async (t) => {
    const app = await startApp(t, world());
    const query = scattered(ITEM, 250).map((id) => `itemId=${id}`).join('&');
    const answer = await get(app.port, `${subtitles(ITEM)}?${query}`, alice);
    assert.deepEqual([answer.status, answer.text], [404, '{"error":"item_not_found"}']);
    assert.deepEqual(app.jellyfin.requests, []);
    // An item and another in the query, both looked up: the one the caller may not see decides.
    const two = await get(app.port, `${subtitles(ITEM)}?itemId=${ITEMS.tMovie}`, alice);
    assert.equal(two.status, 404);
    assert.equal(lookups(app).length, 2);
    assert.deepEqual(relayed(app), []);
  });

  it('are none for a list of IDs, which Jellyfin answers with what the caller may see, however long', async (t) => {
    const app = await startApp(t, world());
    const ids = Array.from({ length: 400 }, (_, index) => index.toString(16).padStart(32, '0'));
    for (const path of [`/Items?userId=${ALICE}&ids=${ids.join(',')}`, `/Items?${ids.slice(0, 300).map((id) => `ids=${id}`).join('&')}`, `/Users/${ALICE}/Items?Ids=${ids.join(',')}`]) {
      await get(app.port, path, alice);
      assert.equal(relayed(app).concat(app.jellyfin.requests.filter((request) => request.path === path)).at(-1).path, path);
    }
    assert.equal(lookups(app).length, 0);
  });

  it('are never more than the two for any route Jellyfin web was seen to use', async (t) => {
    const app = await startApp(t, world());
    const routes = Object.values(JSON.parse(await readFile(new URL('fixtures/jellyfin-web-member-routes.json', import.meta.url), 'utf8')))
      .flatMap((value) => (Array.isArray(value) ? value : [])).filter((route) => typeof route === 'string' && route.startsWith('/'));
    assert.ok(routes.length > 80);
    for (const route of routes) {
      const before = lookups(app).length;
      await get(app.port, `${route.replaceAll('abc123', ITEM).replace(`/users/${ITEM}`, `/users/${ALICE}`)}?itemId=${ITEM}`, alice);
      assert.ok(lookups(app).length - before <= 1, route);
    }
  });
});
