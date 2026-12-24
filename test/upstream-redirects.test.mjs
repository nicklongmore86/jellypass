// No call that carries a key, a token or a password follows a redirect: what it carries never reaches where it points.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, describe, it } from 'node:test';
import { HouseholdGateway } from '../dist/household-gateway.js';
import { JellyfinClient } from '../dist/jellyfin.js';
import { SeerrClient } from '../dist/seerr.js';

const ALICE = 'a11ce000a11ce000a11ce000a11ce000';
const ITEM = '11110000111100001111000011110000';

async function listen(t, handler, destinations) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); };
  if (destinations) destinations.push(close);
  else t.after(close);
  return `http://127.0.0.1:${server.address().port}`;
}

/** An upstream whose `redirects(path)` paths redirect elsewhere, to a server that records all that reaches it. */
async function redirecting(t, destinations, status, { redirects = () => true, answer = () => ({}) } = {}) {
  const leaked = [];
  // Keep destination ports reserved through the suite so the warning cache cannot see a reused origin.
  const elsewhere = await listen(t, (request, response) => {
    leaked.push(`${request.method} ${request.url} ${JSON.stringify(request.headers)}`);
    response.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
  }, destinations);
  const asked = [];
  const url = await listen(t, (request, response) => {
    asked.push(request.url);
    if (redirects(request.url)) {
      response.writeHead(status, { Location: `${elsewhere.replace('//', '//canary-user:canary-pass@')}/canary-path?canary=query` }).end('canary body');
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer(request.url)));
  });
  return { url, elsewhere, leaked, asked };
}

function captureLogs(t) {
  const lines = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, level, (...values) => lines.push(values.join(' ')));
  return lines;
}

const clear = (service, setting, elsewhere) => `${service} answered with a redirect to ${elsewhere}, which JellyPass does not follow; set ${setting} to the address ${service} itself answers on`;

describe('a redirect, to a call that carries credentials', { timeout: 60_000 }, () => {
  const destinations = [];
  after(() => Promise.all(destinations.map((close) => close())));
  for (const status of [301, 302, 307, 308]) {
    it(`is not followed by JellyPass's calls to Jellyfin, and the error says what to set (${status})`, async (t) => {
      const logs = captureLogs(t);
      const { url, elsewhere, leaked, asked } = await redirecting(t, destinations, status);
      const jellyfin = new JellyfinClient(url, 'jellyfin-key');
      for (const [name, call] of Object.entries({
        getUsers: () => jellyfin.getUsers(),
        createUser: () => jellyfin.createUser('New', 'canary-password'),
        authenticateAdministrator: () => jellyfin.authenticateAdministrator('admin', 'canary-password'),
        getItemPoster: () => jellyfin.getItemPoster(ITEM),
        updatePolicy: () => jellyfin.updatePolicy(ALICE, {}),
        getServerVersion: () => jellyfin.getServerVersion(),
      })) {
        const error = await call().then(() => assert.fail(name), (caught) => caught);
        assert.equal(error.message, clear('Jellyfin', 'JELLYFIN_URL', elsewhere), name);
        assert.equal(error.status, status, name);
      }
      assert.equal(asked.length, 6);
      assert.deepEqual(leaked, []);
      assert.equal(logs.length, 1, 'logged once, not for every call');
      assert.doesNotMatch(logs.join('\n'), /canary/);
    });

    it(`is not followed by the administrator sign-in's sign-out (${status})`, async (t) => {
      captureLogs(t);
      const { url, leaked } = await redirecting(t, destinations, status, { redirects: (path) => path === '/Sessions/Logout', answer: () => ({ User: { Id: ALICE }, AccessToken: 'canary-token' }) });
      await assert.rejects(new JellyfinClient(url, 'jellyfin-key').authenticateAdministrator('admin', 'pass'), /^Error: Jellyfin answered with a redirect to /);
      assert.deepEqual(leaked, []);
    });

    it(`is not followed by the admin-key calls to Seerr (${status})`, async (t) => {
      const logs = captureLogs(t);
      const { url, elsewhere, leaked } = await redirecting(t, destinations, status);
      const seerr = new SeerrClient(url, 'seerr-key');
      for (const call of [() => seerr.getRequest('5'), () => seerr.importJellyfinUser(ALICE), () => seerr.listRequestsSince(new Date(0)), () => seerr.getRecentRequests()]) {
        await assert.rejects(call(), { message: clear('Seerr', 'SEERR_URL', elsewhere), status });
      }
      assert.deepEqual(leaked, []);
      assert.equal(logs.length, 1);
      assert.doesNotMatch(logs[0], /canary/);
    });

    it(`is not followed by the household gateway's own calls, which answer that Jellyfin is unavailable (${status})`, async (t) => {
      const logs = captureLogs(t);
      let redirects;
      const upstream = await redirecting(t, destinations, status, { redirects: (path) => redirects(path), answer: () => ({ Id: ALICE, Name: 'Alice' }) });
      const gateway = new HouseholdGateway({ jellyfinUrl: upstream.url, memberIds: () => [ALICE] });
      const front = await listen(t, (request, response) => void gateway.handle(request, response, 'grove', 'http://grove.example.test'));
      // Whose the token is (GET /Users/Me), then whether they may see the item. Tokens of their own, as answers are reused.
      for (const [stage, path] of [['/Users/Me', '/System/Info'], ['/Users/Me', `/Items/${ITEM}`], [`/Users/${ALICE}/Items/`, `/Items/${ITEM}`]]) {
        redirects = (asked) => asked.startsWith(stage);
        const answer = await fetch(`${front}${path}`, { redirect: 'manual', headers: { 'X-Emby-Token': `canary-token-${stage}-${path}` } });
        assert.deepEqual([answer.status, await answer.text()], [502, '{"error":"jellyfin_unavailable"}'], `${stage} for ${path}`);
      }
      assert.deepEqual(upstream.leaked, []);
      assert.match(logs.join('\n'), /set JELLYFIN_URL to the address Jellyfin itself answers on/);
      assert.doesNotMatch(logs.join('\n'), /canary/);
    });
  }

  it('is told apart when it stays on the same address: the path in the setting is wrong', async (t) => {
    captureLogs(t);
    const url = await listen(t, (request, response) => response.writeHead(302, { Location: '/jellyfin/canary' }).end());
    await assert.rejects(new JellyfinClient(url, 'key').getUsers(), {
      message: 'Jellyfin answered with a redirect to another path on the same address, which JellyPass does not follow; check the path in JELLYFIN_URL',
    });
  });

  it('still reaches a browser when Jellyfin answers a member\'s own request with one (its web client\'s address)', async (t) => {
    captureLogs(t);
    const url = await listen(t, (request, response) => response.writeHead(302, { Location: 'web/' }).end());
    const gateway = new HouseholdGateway({ jellyfinUrl: url, memberIds: () => [ALICE] });
    const front = await listen(t, (request, response) => void gateway.handle(request, response, 'grove', 'http://grove.example.test'));
    const answer = await fetch(`${front}/`, { redirect: 'manual' });
    assert.deepEqual([answer.status, answer.headers.get('location')], [302, 'web/']);
  });
});
