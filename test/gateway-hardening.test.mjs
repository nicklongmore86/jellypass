// What a household host does with input meant to make it act otherwise than it checked, or not at all: household names
// that are also properties every object has, errors while a WebSocket upgrade is handled, queries read two ways.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { makeServers } from '../dist/server.js';
import { GrantStore } from '../dist/store.js';
import { ALICE, ANN, BOB, HOST_A, ITEMS, get, startApp, world } from './support/household-app.mjs';
import { makeTempDir } from './support/temp-dir.mjs';

/** What would have ended a JellyPass process: nothing here may ever be in it. */
const fatal = [];
process.on('uncaughtException', (error) => fatal.push(error));
process.on('unhandledRejection', (error) => fatal.push(error));
afterEach(() => assert.deepEqual(fatal.splice(0), [], 'an error that ends the process'));

/** Writes `text` to a raw socket and resolves with what the server sent once it has closed the connection. */
const raw = (t, port, text) => new Promise((resolve, reject) => {
  const socket = connect({ port, host: '127.0.0.1' });
  t.after(() => socket.destroy());
  const timer = setTimeout(() => { socket.destroy(); reject(new Error(`the connection was left open: ${text.split('\r\n', 1)[0]}`)); }, 3_000);
  let answer = '';
  socket.on('data', (chunk) => { answer += chunk.toString('latin1'); });
  socket.on('error', () => {});
  socket.once('close', () => { clearTimeout(timer); resolve(answer); });
  socket.once('connect', () => socket.write(text, 'latin1'));
});
const upgradeRequest = (target, host, headers = '') => `GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGVzdA==\r\nSec-WebSocket-Version: 13\r\n${headers}\r\n`;
const listen = (t, server) => new Promise((resolve) => {
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});

// The legacy rule makes any label a household's name, so a client picks it.
describe('a household named like a property every object has', () => {
  const HOST = 'jelly-constructor.example.test';

  it('is no household, over HTTP and for a WebSocket upgrade, and leaves JellyPass running', async (t) => {
    const app = await startApp(t);
    const before = app.jellyfin.requests.length;
    for (const path of ['/', '/socket', '/Users/Public', '/jellypass/app/v1/me']) {
      const answer = await get(app.port, path, { Host: HOST });
      assert.deepEqual([answer.status, answer.text], [404, '{"error":"household_not_found"}'], path);
    }
    assert.match(await raw(t, app.port, upgradeRequest('/socket', HOST)), /^HTTP\/1\.1 404 /);
    assert.equal(app.jellyfin.requests.length, before);
    assert.equal((await get(app.port, '/Users/Public', { Host: HOST_A })).status, 200);
  });

  it('is found in the store only once it is one', async (t) => {
    const store = new GrantStore(path.join(await makeTempDir(t, 'jfa-hardening-'), 'grants.json'));
    await store.load();
    assert.equal(store.getGroup('constructor'), undefined);
    assert.equal(store.get('constructor'), undefined);
    assert.equal(store.getAppRequest('constructor'), undefined);
    assert.equal(store.isRequestRevoked('constructor', 'item'), false);
    assert.equal(store.getHouseholdKids('constructor'), undefined);
    assert.equal(store.householdEpoch('constructor'), undefined);
    assert.throws(() => store.getKidsRestrictions('constructor'), /group not found/);
    await assert.rejects(store.setHouseholdFeatures('constructor', { appEnabled: true }), /group not found/);
    await assert.rejects(store.setHouseholdOriginCountries('constructor', ['US']), /group not found/);
    await assert.rejects(store.setHouseholdKids('constructor', { enabled: false }, 'admin'), /group not found/);
    await assert.rejects(store.setHouseholdAddresses('constructor', undefined), /group not found/);
    assert.throws(() => store.previewGrantGroups('constructor', []), /grant not found/);
    const group = await store.upsertGroup({ id: 'constructor', name: 'Constructor', userIds: [ALICE] });
    assert.deepEqual([group.appEnabled, group.tvAddonEnabled, Number.isNaN(Date.parse(group.createdAt))], [true, false, false]);
    assert.deepEqual(store.getGroup('constructor'), group);
    assert.equal(store.getHouseholdKids('constructor'), undefined);
    assert.equal(store.householdEpoch('constructor'), 1);
  });
});

describe('an error while a request is handled', () => {
  const service = (overrides = {}) => ({
    getHouseholdAddresses: () => service.addresses,
    getHouseholdMemberIds: () => [ALICE],
    getHouseholdFeatures: () => ({ appEnabled: false, tvAddonEnabled: false }),
    ...overrides,
  });
  service.addresses = {};
  const servers = (overrides, options = {}) => makeServers(service(overrides), { webhook: 'w', admin: 'a' }, undefined, {
    householdGateway: { jellyfinUrl: 'http://127.0.0.1:9', domain: 'example.test', hostPrefix: 'jelly-' },
    ...options,
  });

  it('closes an upgrade\'s socket on the member listener, whether it is thrown or a promise\'s', async (t) => {
    t.mock.method(console, 'error', () => {});
    const boom = () => { throw new Error('boom'); };
    const rejecting = { decision: () => 'unknown', householdDecision: () => Promise.reject(new Error('boom')) };
    const late = { decision: () => 'unknown', householdDecision: async () => 'serve' };
    for (const [name, { member }] of Object.entries({
      'thrown by the gateway': servers({ getHouseholdMemberIds: boom }),
      'thrown while the address is looked up': (() => {
        let calls = 0;
        return servers({ getHouseholdAddresses: () => (calls++ ? boom() : service.addresses) });
      })(),
      'a rejected version check': servers({}, { jellyfinVersion: rejecting }),
      'thrown by the gateway once the version is known': servers({ getHouseholdMemberIds: boom }, { jellyfinVersion: late }),
      'a synchronously failing version check': servers({}, { jellyfinVersion: { decision: boom, householdDecision: boom } }),
    })) {
      const port = await listen(t, member);
      const answer = await raw(t, port, upgradeRequest('/socket', HOST_A));
      assert.doesNotMatch(answer, /boom| 101 /, name);
    }
  });

  it('closes an upgrade\'s socket on the admin listener', async (t) => {
    t.mock.method(console, 'error', () => {});
    const { admin } = servers();
    const port = await listen(t, admin);
    // The admin listener upgrades nothing, so only a request it cannot even read fails there.
    admin.prependListener('upgrade', (request) => Object.defineProperty(request, 'rawHeaders', { get() { throw new Error('boom'); } }));
    assert.equal(await raw(t, port, upgradeRequest('/', 'jellypass.example.test')), '');
  });

  it('closes an ordinary answer that has already begun, instead of beginning another', async (t) => {
    t.mock.method(console, 'error', () => {});
    const selfCheck = { handleProxyRequest(request, response) { response.writeHead(200, { 'Content-Length': 10 }); response.write('half'); throw new Error('boom'); } };
    const port = await listen(t, servers({}, { selfCheck }).member);
    assert.doesNotMatch(await raw(t, port, `GET / HTTP/1.1\r\nHost: ${HOST_A}\r\n\r\n`), /boom/);
  });
});

// Jellyfin must read a query exactly as the household host's checks read it: whom it names, which title, whose token.
describe('a query Jellyfin might read otherwise than the checks', { timeout: 60_000 }, () => {
  const HIDDEN = '44440000444400004444000044440000';
  const alice = `Authorization: MediaBrowser Client="Test", Device="Test", DeviceId="hardening", Version="1.0", Token="token-alice"\r\n`;
  const subtitles = `/Videos/${ITEMS.ownMovie}/d00d0000d00d0000d00d0000d00d0000/Subtitles/2/Stream.vtt`;
  const start = (t) => startApp(t, world({ items: [{ Id: HIDDEN, Name: 'Not For Alice', Type: 'Movie', Tags: [], library: 'private' }] }));
  /** The status and body of `target` over HTTP, as written, and the status of the same target as an upgrade. */
  const http = async (t, app, target, headers = alice) => {
    const answer = await raw(t, app.port, `GET ${target} HTTP/1.1\r\nHost: ${HOST_A}\r\nConnection: close\r\n${headers}\r\n`);
    return [Number(answer.split(' ', 2)[1]), answer.split('\r\n\r\n')[1]];
  };
  const upgradeStatus = async (t, app, target, headers = '') => Number((await raw(t, app.port, upgradeRequest(target, HOST_A, headers))).split(' ', 2)[1]);
  const relayed = (app) => app.jellyfin.requests.filter((request) => request.pathname !== '/Users/Me' && !/^\/Users\/[0-9a-f]{32}\/Items\//.test(request.pathname)).map((request) => request.path);
  const INVALID = [400, '{"error":"invalid_request"}'];

  it('is refused when it has a raw #, over HTTP and for an upgrade', async (t) => {
    const app = await start(t);
    for (const target of [
      `/UserItems/${ITEMS.ownMovie}/UserData?x=1#&userId=${BOB}`, `/Items?userId=${ALICE}#&userId=${BOB}`, `${subtitles}?x=1#&itemId=${HIDDEN}`,
      '/System/Info?x=1#&api_key=token-bob', '/System/Info?#', '/System/Info#', '/Users/Public?#x', '/web/index.html?#', '/jellypass/app/v1/me?x#y',
    ]) {
      assert.deepEqual(await http(t, app, target), INVALID, target);
      assert.deepEqual(await http(t, app, target, ''), INVALID, `${target} with no credentials`);
    }
    for (const target of ['/socket?x=1#&api_key=token-bob', `/socket?api_key=token-alice#&userId=${BOB}`, '/socket#']) assert.equal(await upgradeStatus(t, app, target), 400, target);
    assert.deepEqual(relayed(app), []);
    // An encoded one is part of a value like any other.
    await http(t, app, `/Items?userId=${ALICE}&searchTerm=%23one`);
    assert.deepEqual(relayed(app), [`/Items?userId=${ALICE}&searchTerm=%23one`]);
  });

  it('is refused when it gives a key the checks read two values, in any case or encoding', async (t) => {
    const app = await start(t);
    const twice = (name, one, other) => [
      `${name}=${one}&${name}=${other}`, `${name}=${one}&${name.toUpperCase()}=${other}`, `${name}=${one}&%${name.charCodeAt(0).toString(16)}${name.slice(1)}=${other}`,
      `${name}=&${name}=${other}`, `${name}=${one}&x=1&${name}=`, `${name}%3D${one}%26${name}%3D${other}`,
    ];
    for (const query of [...twice('itemId', ITEMS.ownMovie, HIDDEN), ...twice('itemId', ITEMS.ownMovie, 'cccc0000cccc0000cccc0000cccc0000')]) {
      assert.deepEqual(await http(t, app, `${subtitles}?${query}`), INVALID, query);
    }
    for (const name of ['api_key', 'ApiKey', 'access_token']) {
      for (const query of [...twice(name, 'token-alice', 'token-bob'), ...twice(name, 'token-alice', 'token-ann')]) {
        assert.deepEqual(await http(t, app, `/System/Info?${query}`, ''), INVALID, query);
        assert.equal(await upgradeStatus(t, app, `/socket?${query}`), 400, query);
      }
    }
    for (const query of twice('deviceId', 'one', 'two')) {
      assert.deepEqual(await http(t, app, `/System/Info?${query}`), INVALID, query);
      assert.equal(await upgradeStatus(t, app, `/socket?api_key=token-alice&${query.replace('%26', '&')}`), 400, query);
    }
    // Naming two users names one who is not the caller: the same answer as for naming only that one, pictures included.
    for (const query of [...twice('userId', ALICE, BOB), ...twice('userId', ALICE, ANN), ...twice('controllableByUserId', ALICE, BOB)]) {
      for (const path of ['/Items', '/UserImage']) assert.deepEqual(await http(t, app, `${path}?${query}`), [404, '{"error":"item_not_found"}'], `${path}?${query}`);
      assert.equal(await upgradeStatus(t, app, `/socket?${query}`), 404, query);
    }
    assert.deepEqual(relayed(app), []);
  });

  it('is refused when a key the checks read is encoded whole with its value, and repeated', async (t) => {
    const app = await start(t);
    // Jellyfin decodes a query that has one key and no value, and counts a repeated key once.
    for (const pair of [`userId%3D${BOB}`, `itemId%3D${HIDDEN}`, 'api_key%3Dtoken-bob', 'deviceId%3Dx']) {
      for (const query of [`${pair}&${pair}`, `${pair}&${pair}=`, `${pair}&${pair.toUpperCase().replace('%3D', '%3d')}`, `x%3D1%26${pair}&x%3D1%26${pair}`]) {
        assert.deepEqual(await http(t, app, `${subtitles}?${query}`), INVALID, query);
        assert.equal(await upgradeStatus(t, app, `/socket?${query}`), 400, query);
      }
    }
    assert.deepEqual(relayed(app), []);
  });

  it('is relayed as sent when Jellyfin\'s lists repeat a key, or a key the checks read is repeated with the same value', async (t) => {
    const app = await start(t);
    const captured = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures', 'jellyfin-web-search-requests.json'), 'utf8')).xhrOpen;
    const queries = Object.values(captured).map(([, address]) => new URL(address.replace('userId=u1', `userId=${ALICE}`)));
    const targets = [
      ...queries.map((url) => `${url.pathname}${url.search}`),
      `/Items?userId=${ALICE}&ids=${ITEMS.ownMovie}&ids=${HIDDEN}&Fields=Overview&fields=Path&sortBy=Name&sortBy=DateCreated&years=2001&years=2002&genres=A%26B&genres=C%3D`,
      `/Items?userId=${ALICE}&UserId=${ALICE.toUpperCase()}`,
      `${subtitles}?itemId=${ITEMS.ownMovie}&ItemId=${ITEMS.ownMovie}&deviceId=tv&DeviceId=TV`,
      '/web/main.jellyfin.bundle.js?2a5c7a9e8f0b7b8d1b6e', '/Items/Filters?x==&y%3D&z%3D1', '/System/Info?ApiKey=token-alice&api_key=token-alice',
    ];
    for (const target of targets) await http(t, app, target);
    assert.deepEqual(relayed(app), targets);
  });
});
