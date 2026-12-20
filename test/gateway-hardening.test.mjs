// What a household host does with input meant to make it act otherwise than it checked, or not at all: household names
// that are also properties every object has, errors while a WebSocket upgrade is handled.
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { makeServers } from '../dist/server.js';
import { GrantStore } from '../dist/store.js';
import { ALICE, HOST_A, get, startApp } from './support/household-app.mjs';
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
