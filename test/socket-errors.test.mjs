import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { connect as connectSocket, createServer as createNetServer, Socket } from 'node:net';
import { after, before, beforeEach, describe, it, mock } from 'node:test';
import { makeServers } from '../dist/server.js';

const HOUSEHOLD_HOST = 'jelly-grove.example.test';
const uncaughtErrors = [];
process.on('uncaughtException', (error) => uncaughtErrors.push(error));

describe('socket error handling', { timeout: 10_000 }, () => {
  let upstream;
  let gateway;
  let gatewayPort;
  const upstreamUpgradeSockets = new Set();
  const heldResponses = new Set();
  const heldBeforeHeaders = new Set();
  const upgradeSeen = [];
  let holdPublicUsers = false;
  const warnings = [];
  const debugLines = [];
  const upstreamWarnings = () => warnings.filter((entry) => / upstream /.test(entry.message));

  for (const method of ['CUSTOM', 'CONNECT']) {
    it(`releases the server socket for refused ${method} with a half-open client`, async (t) => {
      let serverSocket;
      const closed = new Promise((resolve) => gateway.once('connection', (socket) => {
        serverSocket = socket;
        socket.once('close', resolve);
      }));
      const client = connectSocket({ port: gatewayPort, host: '127.0.0.1', allowHalfOpen: true });
      t.after(() => { client.destroy(); serverSocket?.destroy(); });
      const ended = new Promise((resolve) => client.once('end', resolve));
      let reply = '';
      client.on('data', (chunk) => { reply += chunk; });
      client.on('error', () => {});
      client.once('connect', () => client.write(`${method} /Items HTTP/1.1\r\nHost: ${HOUSEHOLD_HOST}\r\n\r\n`));
      let timer;
      try {
        await Promise.race([Promise.all([closed, ended]), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('server socket still open after 1 second')), 1000);
        })]);
        // The client deliberately never sends FIN, including after receiving the reply.
        assert.equal(client.writableEnded, false);
        assert.equal(serverSocket.destroyed, true);
        assert.match(reply, /^HTTP\/1\.1 404 /);
      } finally { clearTimeout(timer); }
    });
  }

  for (const [code, status] of [['ERR_HTTP_REQUEST_TIMEOUT', 408], ['HPE_HEADER_OVERFLOW', 431], ['HPE_INVALID_CONSTANT', 400]]) {
    it(`retains Node's default response for ${code}`, async (t) => {
      gateway.once('connection', (socket) => {
        setImmediate(() => socket.emit('error', Object.assign(new Error(code), { code })));
      });
      const client = connectSocket({ port: gatewayPort, host: '127.0.0.1' });
      t.after(() => client.destroy());
      let reply = '';
      client.on('data', (chunk) => { reply += chunk; });
      await new Promise((resolve, reject) => { client.once('end', resolve); client.once('error', reject); });
      assert.match(reply, new RegExp(`^HTTP/1.1 ${status} `));
    });
  }

  for (const method of ['CUSTOM', 'GET / HTTP/9.9']) {
    it(`does not append a parser refusal after response headers for ${method}`, async (t) => {
      const client = connectSocket({ port: gatewayPort, host: '127.0.0.1' });
      t.after(() => client.destroy());
      let reply = '';
      let sent = false;
      client.once('connect', () => client.write(`GET /web/stream-hold HTTP/1.1\r\nHost: ${HOUSEHOLD_HOST}\r\n\r\n`));
      client.on('data', (chunk) => {
        reply += chunk;
        if (!sent) {
          sent = true;
          client.write(`${method} /Items HTTP/1.1\r\nHost: ${HOUSEHOLD_HOST}\r\n\r\n`);
        }
      });
      await new Promise((resolve, reject) => { client.once('end', resolve); client.once('error', reject); });
      assert.match(reply, /^HTTP\/1\.1 200 /);
      assert.equal((reply.match(/HTTP\/1\.1/g) ?? []).length, 1);
    });
  }

  beforeEach(() => {
    warnings.length = 0;
    debugLines.length = 0;
  });

  before(async () => {
    mock.method(console, 'warn', (line) => warnings.push(JSON.parse(line)));
    mock.method(console, 'debug', (line) => debugLines.push(JSON.parse(line)));
    upstream = createServer((request, response) => {
      if (request.url === '/System/Info/Public') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ ServerName: 'Test Jellyfin' }));
        return;
      }
      if (request.url === '/web/stream-reset') {
        response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        response.write(Buffer.alloc(1024));
        setTimeout(() => request.socket.resetAndDestroy(), 20);
        return;
      }
      if (request.url === '/web/hold-headers' || (request.url === '/Users/Public' && holdPublicUsers)) {
        heldBeforeHeaders.add(response);
        response.once('close', () => heldBeforeHeaders.delete(response));
        return;
      }
      if (request.url === '/web/stream-hold') {
        heldResponses.add(response);
        response.once('close', () => heldResponses.delete(response));
        response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        response.write(Buffer.alloc(1024));
        return;
      }
      response.writeHead(404);
      response.end();
    });
    upstream.on('upgrade', (request, socket) => {
      socket.on('error', () => {});
      // HTTP server sockets are half-open; finish our side when the gateway closes its end.
      socket.on('end', () => socket.end());
      upstreamUpgradeSockets.add(socket);
      socket.once('close', () => upstreamUpgradeSockets.delete(socket));
      upgradeSeen.push(request.url);
      if (request.url === '/socket?hold=1') return;
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      if (request.url === '/socket?reset=1') setTimeout(() => socket.resetAndDestroy(), 20);
      else socket.on('data', (chunk) => socket.write(chunk));
    });
    await listen(upstream);
    ({ member: gateway } = makeServers(stubService(), { webhook: 'webhook-secret', admin: 'admin-secret' }, undefined, {
      householdGateway: { jellyfinUrl: `http://127.0.0.1:${upstream.address().port}`, domain: 'example.test', hostPrefix: 'jelly-' },
    }));
    await listen(gateway);
    gatewayPort = gateway.address().port;
  });

  after(async () => {
    upstreamUpgradeSockets.forEach((socket) => socket.destroy());
    heldResponses.forEach((response) => response.destroy());
    heldBeforeHeaders.forEach((response) => response.destroy());
    gateway.closeAllConnections();
    upstream.closeAllConnections();
    await Promise.all([close(gateway), close(upstream)]);
    mock.restoreAll();
  });

  it('survives a client reset after a WebSocket upgrade', async () => {
    const { socket, response } = await upgrade(gatewayPort, '/socket');
    assert.match(response, /^HTTP\/1\.1 101/);
    socket.write(textFrame('"ping"'));
    await once(socket, 'data');
    const upstreamClosed = Promise.all([...upstreamUpgradeSockets].map((entry) => once(entry, 'close')));
    socket.resetAndDestroy();
    await upstreamClosed;
    await assertStillServing(gatewayPort);
    assert.deepEqual(warnings, []);
  });

  it('survives an upstream reset after a WebSocket upgrade, closes the client, and warns', async () => {
    const { socket, response } = await upgrade(gatewayPort, '/socket?reset=1');
    assert.match(response, /^HTTP\/1\.1 101/);
    socket.on('error', () => {});
    await once(socket, 'close');
    await assertStillServing(gatewayPort);
    assert.deepEqual(warnings.map(({ message, code }) => ({ message, code })), [
      { message: 'household gateway websocket upstream socket error', code: 'ECONNRESET' },
    ]);
  });

  it('survives a client reset while the upstream upgrade is still pending', async () => {
    const seen = upgradeSeen.length;
    const socket = await rawUpgradeRequest(gatewayPort, '/socket?hold=1');
    await waitFor(() => upgradeSeen.length > seen);
    const pending = [...upstreamUpgradeSockets];
    socket.resetAndDestroy();
    await Promise.all(pending.map((entry) => once(entry, 'close')));
    await assertStillServing(gatewayPort);
    assert.deepEqual(warnings, []);
  });

  it('aborts the pending upstream upgrade when the client half-closes', async () => {
    const seen = upgradeSeen.length;
    const socket = await rawUpgradeRequest(gatewayPort, '/socket?hold=1');
    await waitFor(() => upgradeSeen.length > seen);
    const pending = [...upstreamUpgradeSockets];
    const clientClosed = once(socket, 'close');
    socket.end();
    await Promise.all(pending.map((entry) => once(entry, 'close')));
    await clientClosed;
    await assertStillServing(gatewayPort);
    assert.deepEqual(warnings, []);
  });

  it('answers 502 when the upstream refuses the upgrade connection', async () => {
    const closedPort = await unusedPort();
    const { member: isolated } = makeServers(stubService(), { webhook: 'w', admin: 'a' }, undefined, {
      householdGateway: { jellyfinUrl: `http://127.0.0.1:${closedPort}`, domain: 'example.test', hostPrefix: 'jelly-' },
    });
    await listen(isolated);
    try {
      const socket = await rawUpgradeRequest(isolated.address().port, '/socket');
      let received = '';
      socket.on('data', (chunk) => { received += chunk.toString('utf8'); });
      await once(socket, 'close');
      assert.match(received, /^HTTP\/1\.1 502 Bad Gateway/);
      assert.deepEqual(warnings.map(({ code }) => code), ['ECONNREFUSED']);
    } finally {
      isolated.closeAllConnections();
      await close(isolated);
    }
  });

  it('survives an upstream reset in the middle of a proxied response and warns', async () => {
    await assert.rejects(get(gatewayPort, '/web/stream-reset'));
    await assertStillServing(gatewayPort);
    // The reset is reported once at warn; its follow-on "aborted" response error is only a debug detail.
    assert.deepEqual(upstreamWarnings().map(({ code }) => code), ['ECONNRESET']);
  });

  it('survives a client reset in the middle of a proxied response and releases the upstream', async () => {
    const socket = connectSocket(gatewayPort, '127.0.0.1');
    socket.on('error', () => {});
    await once(socket, 'connect');
    socket.write(`GET /web/stream-hold HTTP/1.1\r\nHost: ${HOUSEHOLD_HOST}\r\n\r\n`);
    await once(socket, 'data');
    assert.equal(heldResponses.size, 1);
    const upstreamClosed = once([...heldResponses][0], 'close');
    socket.resetAndDestroy();
    await upstreamClosed;
    await assertStillServing(gatewayPort);
    assert.deepEqual(warnings, []);
  });

  for (const [name, pathname] of [['a proxied GET', '/web/hold-headers'], ['a transformed JSON proxy', '/Users/Public']]) {
    it(`releases the upstream when the client disconnects before response headers on ${name}`, async () => {
      holdPublicUsers = true;
      try {
        const socket = connectSocket(gatewayPort, '127.0.0.1');
        socket.on('error', () => {});
        await once(socket, 'connect');
        socket.write(`GET ${pathname} HTTP/1.1\r\nHost: ${HOUSEHOLD_HOST}\r\n\r\n`);
        await waitFor(() => heldBeforeHeaders.size === 1);
        const upstreamClosed = once([...heldBeforeHeaders][0], 'close');
        socket.resetAndDestroy();
        await upstreamClosed;
        assert.equal(heldBeforeHeaders.size, 0);
      } finally {
        holdPublicUsers = false;
      }
      await assertStillServing(gatewayPort);
      assert.deepEqual(warnings, []);
    });
  }

  for (const code of ['ETIMEDOUT', 'EHOSTUNREACH']) {
    it(`treats a client-side ${code} as a routine disconnect but warns on a Jellyfin-side ${code}`, async () => {
      // TCP keepalive surfaces a vanished peer as ETIMEDOUT/EHOSTUNREACH on the gateway's own socket; inject that
      // error into the gateway-owned sockets, which are the ones it enables keepalive on.
      const setKeepAlive = mock.method(Socket.prototype, 'setKeepAlive');
      try {
        for (const side of ['client', 'upstream']) {
          setKeepAlive.mock.resetCalls();
          warnings.length = 0;
          const { socket } = await upgrade(gatewayPort, '/socket');
          socket.on('error', () => {});
          await waitFor(() => setKeepAlive.mock.calls.length >= 2);
          const owned = setKeepAlive.mock.calls.map((call) => call.this);
          const target = side === 'client'
            ? owned.find((entry) => entry.localPort === gatewayPort)
            : owned.find((entry) => entry.remotePort === upstream.address().port);
          assert.ok(target, `gateway ${side} socket`);
          const clientClosed = once(socket, 'close');
          target.destroy(Object.assign(new Error(`read ${code}`), { code }));
          await clientClosed;
          if (side === 'client') assert.deepEqual(warnings, []);
          else {
            assert.deepEqual(warnings.map(({ message, code: warned }) => ({ message, code: warned })), [
              { message: 'household gateway websocket upstream socket error', code },
            ]);
          }
        }
      } finally {
        setKeepAlive.mock.restore();
      }
      await assertStillServing(gatewayPort);
    });
  }

  it('logs routine client disconnects only when LOG_LEVEL is debug', async () => {
    const { member: debugGateway } = makeServers(stubService(), { webhook: 'w', admin: 'a' }, undefined, {
      householdGateway: {
        jellyfinUrl: `http://127.0.0.1:${upstream.address().port}`, domain: 'example.test', hostPrefix: 'jelly-', logLevel: 'debug',
      },
    });
    await listen(debugGateway);
    try {
      for (const [port, expectedDebugLines] of [[gatewayPort, 0], [debugGateway.address().port, 1]]) {
        debugLines.length = 0;
        const { socket } = await upgrade(port, '/socket');
        const upstreamSocket = [...upstreamUpgradeSockets].at(-1);
        const upstreamClosed = once(upstreamSocket, 'close');
        socket.resetAndDestroy();
        await upstreamClosed;
        await waitFor(() => debugLines.length >= expectedDebugLines);
        assert.equal(debugLines.length, expectedDebugLines);
        if (expectedDebugLines) {
          assert.equal(debugLines[0].message, 'household gateway websocket client socket error');
          assert.equal(debugLines[0].code, 'ECONNRESET');
        }
      }
      assert.deepEqual(warnings, []);
    } finally {
      debugGateway.closeAllConnections();
      await close(debugGateway);
    }
  });
});

/** A message as Jellyfin sends it, which the stand-in echoes: the gateway closes a connection that sends anything else. */
function textFrame(text) {
  return Buffer.concat([Buffer.from([0x81, Buffer.byteLength(text)]), Buffer.from(text)]);
}

function stubService() {
  return {
    getHouseholdAddresses: () => ({}),
    getHouseholdMemberIds: (householdId) => (householdId === 'grove' ? ['alice-id'] : undefined),
    isPasswordless: () => false,
    canJoinLibrary: () => false,
  };
}

async function assertStillServing(port) {
  assert.deepEqual(uncaughtErrors, []);
  const response = await get(port, '/System/Info/Public');
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).ServerName, 'Test Jellyfin');
  const { socket, response: upgradeResponse } = await upgrade(port, '/socket');
  assert.match(upgradeResponse, /^HTTP\/1\.1 101/);
  socket.write(textFrame('"echo"'));
  assert.deepEqual((await once(socket, 'data'))[0], textFrame('"echo"'));
  socket.destroy();
}

function get(port, pathname) {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port, path: pathname, headers: { host: HOUSEHOLD_HOST }, agent: false }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.once('end', () => resolve({ status: response.statusCode, body }));
      response.once('error', reject);
      response.once('aborted', () => reject(new Error('response aborted')));
    });
    request.once('error', reject);
    request.end();
  });
}

async function rawUpgradeRequest(port, pathname) {
  const socket = connectSocket(port, '127.0.0.1');
  socket.on('error', () => {});
  await once(socket, 'connect');
  socket.write(`GET ${pathname} HTTP/1.1\r\nHost: ${HOUSEHOLD_HOST}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGVzdA==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  return socket;
}

async function upgrade(port, pathname) {
  const socket = await rawUpgradeRequest(port, pathname);
  let response = '';
  while (!response.includes('\r\n\r\n')) {
    const [chunk] = await once(socket, 'data');
    response += chunk.toString('utf8');
  }
  return { socket, response };
}

function once(emitter, event) {
  return new Promise((resolve) => emitter.once(event, (...args) => resolve(args)));
}

async function waitFor(condition) {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(condition());
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

async function unusedPort() {
  const server = createNetServer();
  await listen(server);
  const { port } = server.address();
  await close(server);
  return port;
}
