// What JellyPass's logs, and the errors that end up in them, say: what failed, not who asked for what, and what an
// upstream answered only as one short line without anything that names a person or a title.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { describe, it } from 'node:test';
import { WebAuth } from '../dist/auth.js';
import { JellyfinClient } from '../dist/jellyfin.js';
import { SeerrClient } from '../dist/seerr.js';
import { ALICE, BOB, CAROL, ITEMS, startApp, world } from './support/household-app.mjs';

const TRACE = '00-8f14e45fceea167a5a36dedd4bea2543-b7ad6b7169203331-01';

async function upstream(t, status, body) {
  const server = createServer((request, response) => { request.resume(); response.writeHead(status).end(body); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
}

function captureLogs(t) {
  const lines = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, level, (...values) => lines.push(values.join(' ')));
  return lines;
}
const messageOf = (call) => call.then(() => assert.fail('it must fail'), (error) => error.message);

describe('an error about an upstream call', { timeout: 60_000 }, () => {
  it('says what the upstream did in one short line, without what may name anyone or anything', async (t) => {
    for (const [body, detail] of [
      ['Error processing request.', ': Error processing request.'],
      ['', ''],
      ['{}', ''],
      [JSON.stringify({ type: 'https://tools.ietf.org/html/rfc9110', title: 'One or more validation errors occurred.', status: 400, traceId: TRACE }), ': One or more validation errors occurred.'],
      [JSON.stringify({ message: 'Media not found', requestedBy: { email: 'ann@example.test' } }), ': Media not found'],
      ['{"message":"cut off by a pro', ''],
      ['<html><head><title>502 Bad Gateway</title><style>b{}</style></head>\r\n<body><h1>nginx</h1></body></html>', ': 502 Bad Gateway nginx'],
      [`first\n{"level":"error"}\r\nsecond\u001b[31m\u2028third`, ': first {[…]:[…]} second [31m third'],
      [`Access denied for ann@example.test (${ALICE}, ${TRACE}) at https://media.example.test/x?api_key=abc`, ': Access denied for [address] ([id], [removed]) at [address]'],
      ["Could not find file '/media/Movies/Private Title (2020)/a.mkv'.", ': Could not find file […].'],
      ['Could not open /media/Movies/Private.mkv or C:\\Media\\Private.mkv', ': Could not open [path] or [path]'],
      ['x '.repeat(4000), `: ${'x '.repeat(100)}…`],
    ]) {
      const client = new JellyfinClient(await upstream(t, 500, body), 'jellyfin-key');
      assert.equal(await messageOf(client.getUsers()), `Jellyfin GET /Users returned 500${detail}`);
    }
  });

  it('reads no more of the answer than it needs', async (t) => {
    let sent = 0;
    const server = createServer((request, response) => {
      response.writeHead(500);
      const chunk = 'y '.repeat(8192);
      const write = () => { while (!response.destroyed && sent < 256 * 1024 * 1024) { sent += chunk.length; if (!response.write(chunk)) return response.once('drain', write); } response.end(); };
      write();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
    assert.match(await messageOf(new JellyfinClient(`http://127.0.0.1:${server.address().port}`, 'key').getUsers()), /^Jellyfin GET \/Users returned 500: y y .*…$/);
    assert.ok(sent < 64 * 1024 * 1024, `${sent} bytes were sent`);
  });

  it('names no user and no query, but the same user alike', async (t) => {
    const client = new JellyfinClient(await upstream(t, 500, ''), 'jellyfin-key');
    const policy = await messageOf(client.updatePolicy(ALICE, {}));
    assert.match(policy, /^Jellyfin POST \/Users\/user:[0-9a-f]{16}\/Policy returned 500$/);
    assert.equal(await messageOf(client.updatePolicy(ALICE.toUpperCase(), {})), policy);
    assert.notEqual(await messageOf(client.updatePolicy(BOB, {})), policy);
    assert.equal(await messageOf(client.getLocalTrailers(ITEMS.ownMovie, ALICE)), `Jellyfin GET /Items/${ITEMS.ownMovie}/LocalTrailers returned 500`);
    assert.equal(await messageOf(client.createUser('New name', '')), 'Jellyfin POST /Users/New returned 500');
    const seerr = new SeerrClient(await upstream(t, 500, JSON.stringify({ message: 'no "Ann" here' })), 'seerr-key');
    assert.equal(await messageOf(seerr.getRequest('5')), 'Seerr GET /api/v1/request/5 returned 500: no […] here');
    assert.equal(await messageOf(seerr.importJellyfinUser(ALICE)), 'Seerr POST /api/v1/user/import-from-jellyfin returned 500: no […] here');
  });
});

describe('JellyPass\'s log', { timeout: 60_000 }, () => {
  const item = (Id, Name) => ({ Id, Name, Type: 'Movie', ProviderIds: {}, Tags: [], library: 'shared' });
  const people = new RegExp([ALICE, BOB, CAROL, 'Alice', 'Bob', 'Carol'].join('|'), 'i');

  it('has no user ID, and no title beside a request or a household, for joins and granted requests', async (t) => {
    const app = await startApp(t, world({
      items: [item(ITEMS.tMovie, 'Theirs')],
      grants: [{ request: { itemId: ITEMS.tMovie, mediaType: 'movie', requestId: '7300501', userId: BOB, groupIds: ['mill'] } }],
    }), { reconcile: true });
    const logs = captureLogs(t);
    assert.equal(await app.service.joinHousehold({ itemIds: [ITEMS.tMovie], userId: ALICE, householdId: 'grove' }), 'joined');
    assert.deepEqual(app.store.get(ITEMS.tMovie).joins.map((join) => [join.userId, join.groupIds]), [[ALICE, ['grove']]], 'who joined is on the grant');
    assert.ok(logs.some((line) => line.includes('household app join')));
    assert.doesNotMatch(logs.join('\n'), people);
    assert.doesNotMatch(logs.join('\n'), new RegExp(`${ITEMS.tMovie}|grove|mill`));
  });

  it('logs request failures and administrator checks without private error text', async (t) => {
    const app = await startApp(t, world({}), {});
    const logs = captureLogs(t);
    const privateText = 'Synthetic Member at https://private.example.test/media/My-film';
    t.mock.method(app.store, 'writeAppRequests', async () => { throw Object.assign(new TypeError(privateText), { code: 'ECONNRESET' }); });
    assert.equal((await app.post('/jellypass/app/v1/movie/900001/get')).status, 202);
    await app.background.settled();
    let now = 0;
    const auth = new WebAuth({
      authenticateAdministrator: async () => ({ Id: 'admin-id', Name: 'Synthetic Admin' }),
      getUser: async () => { throw Object.assign(new TypeError(privateText), { code: 'ECONNRESET' }); },
    }, { now: () => now, recheckIntervalMs: 1 });
    const signIn = await auth.login('admin', 'password', '192.0.2.40');
    now = 2;
    assert.deepEqual(await auth.session({ headers: { cookie: `jellypass_session=${signIn.token}` } }), { status: 'unavailable' });
    const entries = logs.map((line) => JSON.parse(line));
    assert.deepEqual(entries.find((entry) => entry.message === 'household app get this could not be recorded'), {
      level: 'error', message: 'household app get this could not be recorded', name: 'TypeError', code: 'ECONNRESET',
    });
    assert.deepEqual(entries.find((entry) => entry.message === 'administrator sign-in'), {
      level: 'info', message: 'administrator sign-in', outcome: 'signed_in', client: '192.0.2.40',
    });
    assert.deepEqual(entries.find((entry) => entry.message === 'could not check an administrator session at Jellyfin'), {
      level: 'warn', message: 'could not check an administrator session at Jellyfin', name: 'TypeError', code: 'ECONNRESET',
    });
    assert.ok(!logs.join('\n').includes(privateText));
  });

  it('counts the accounts an administrator named that Jellyfin does not have, whom only the answer lists', async (t) => {
    const app = await startApp(t, world({}), {});
    const logs = captureLogs(t);
    const saved = await fetch(`http://127.0.0.1:${app.adminPort}/v1/groups/grove`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer admin-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Grove', userIds: ['f'.repeat(32), 'e'.repeat(32)] }),
    });
    assert.equal(saved.status, 404);
    assert.match((await saved.json()).error, /f{32}, e{32}/);
    assert.match(logs.join('\n'), /Jellyfin user not found: 2 account\(s\)/);
    assert.doesNotMatch(logs.join('\n'), /f{32}|e{32}/);
  });

  it('says why an account JellyPass created could not join its household, not whose it is', async (t) => {
    const app = await startApp(t, world({}), {});
    app.jellyfin.state.createdUserId = CAROL;
    app.jellyfin.state.failPolicies = true;
    delete app.jellyfin.state.jellyfinUsers[CAROL];
    const logs = captureLogs(t);
    const created = await fetch(`http://127.0.0.1:${app.adminPort}/v1/users`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'Carol', password: 'a-password', groupId: 'grove' }),
    });
    assert.equal(created.status, 502);
    assert.equal((await created.json()).user.id, CAROL, 'the administrator is told');
    const line = logs.find((entry) => entry.includes('household assignment did not finish'));
    assert.match(line, /"stage":"household","detail":"Jellyfin POST \/Users\/user:[0-9a-f]{16}\/Policy returned 500/);
    assert.doesNotMatch(logs.join('\n'), people);
  });
});
