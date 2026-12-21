// The limits on signing in: how a client's address is counted, and how repeated failures for one member's name are slowed.
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { WebAuth } from '../dist/auth.js';
import { clientNetwork, normaliseIp } from '../dist/client-ip.js';
import { makeServers } from '../dist/server.js';
import { ALICE, ANN, BOB, HOST_A, HOST_B, post, startApp, world } from './support/household-app.mjs';

const AUTHORIZATION = 'MediaBrowser Client="Jellyfin Web", Device="TV", DeviceId="signin-limits", Version="10.11.3"';
const passwords = { [ALICE]: 'alice-pass', [ANN]: 'ann-pass', [BOB]: 'bob-pass' };

/** An app behind a trusted proxy, and `attempt(client, name, password, host)`: a sign-in's status and how long it took. */
async function signInApp(t, gateway = {}) {
  const app = await startApp(t, world({ passwords }), { trustedProxies: ['127.0.0.1'], gateway });
  const attempt = async (client, Username, Pw, host = HOST_A) => {
    const started = performance.now();
    const answer = await post(app.port, '/Users/AuthenticateByName', { Host: host, Authorization: AUTHORIZATION, 'X-Forwarded-For': client }, { Username, Pw });
    return { status: answer.status, text: answer.text, ms: performance.now() - started };
  };
  return { app, attempt };
}

describe('the address a sign-in is counted under', { timeout: 60_000 }, () => {
  it('is an IPv6 address\'s /64, and an IPv4 address itself however it is written', () => {
    const key = (address) => clientNetwork(normaliseIp(address));
    for (const address of ['2001:db8:1:2::1', '2001:DB8:1:2:ffff:ffff:ffff:ffff', '[2001:db8:1:2:a:b:c:d]:443', '2001:db8:1:2::']) {
      assert.equal(key(address), '2001:db8:1:2::/64', address);
    }
    assert.notEqual(key('2001:db8:1:3::1'), key('2001:db8:1:2::1'));
    assert.equal(key('2001:db8::1'), '2001:db8:0:0::/64');
    assert.equal(key('::1'), '0:0:0:0::/64');
    for (const address of ['203.0.113.7', '::ffff:203.0.113.7', '::ffff:cb00:7107', '0:0:0:0:0:FFFF:203.0.113.7', '203.0.113.7:9000']) {
      assert.equal(key(address), '203.0.113.7', address);
    }
    // NAT64's well-known prefix holds the whole IPv4 Internet in one /64: each is still its own client.
    assert.equal(key('64:ff9b::203.0.113.7'), '203.0.113.7');
    assert.equal(key('64:ff9b:0:0:1::1'), '64:ff9b:0:0::/64');
    assert.equal(clientNetwork('unknown'), 'unknown');
  });

  it('gives one IPv6 network one allowance on a household host, and the next network its own', async (t) => {
    const { app, attempt } = await signInApp(t);
    for (let index = 1; index <= 20; index += 1) assert.equal((await attempt(`2001:db8:1:2::${index.toString(16)}`, 'nobody', 'x')).status, 401);
    const asked = app.jellyfin.signInAttempts.length;
    const limited = await attempt('2001:db8:1:2:abcd::1', 'Alice', 'alice-pass');
    assert.deepEqual([limited.status, limited.text], [429, '{"error":"too_many_login_attempts"}']);
    assert.equal(app.jellyfin.signInAttempts.length, asked);
    assert.equal((await attempt('2001:db8:1:3::1', 'Alice', 'alice-pass')).status, 200);
  });

  it('lets a dozen TVs of one household, on one address or one network, sign in at once', async (t) => {
    const { attempt } = await signInApp(t);
    for (const address of [() => '203.0.113.40', (index) => `2001:db8:5:6::${index + 1}`]) {
      const answers = await Promise.all(Array.from({ length: 12 }, (_, index) => attempt(address(index), index % 2 ? 'Alice' : 'Ann', index % 2 ? 'alice-pass' : 'ann-pass')));
      assert.deepEqual(answers.map((answer) => answer.status), Array(12).fill(200));
    }
  });

  it('is an IPv6 network for the administrator sign-in too', async (t) => {
    const webAuth = new WebAuth({ authenticateAdministrator: async () => null }, { loginFailureDelayMs: 0, nameDelayMaxMs: 0 });
    const { admin } = makeServers({ getHouseholdAddresses: () => ({}) }, { webhook: 'webhook-secret', admin: 'admin-secret' }, webAuth, { trustedProxies: ['127.0.0.1'] });
    await new Promise((resolve) => admin.listen(0, '127.0.0.1', resolve));
    t.after(() => { admin.closeAllConnections(); return new Promise((resolve) => admin.close(resolve)); });
    const login = (client, name) => new Promise((resolve, reject) => {
      const request = httpRequest({
        host: '127.0.0.1', port: admin.address().port, method: 'POST', path: '/auth/login',
        headers: { Host: 'admin.example.test', 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', 'X-Forwarded-For': client },
      }, (response) => { response.resume(); response.once('end', () => resolve(response.statusCode)); });
      request.on('error', reject);
      request.end(JSON.stringify({ username: name, password: 'wrong' }));
    });
    for (let index = 1; index <= 8; index += 1) assert.equal(await login(`2001:db8:1:2::${index}`, `name-${index}`), 401);
    assert.equal(await login('2001:db8:1:2::99', 'name-9'), 429);
    assert.equal(await login('2001:db8:1:3::1', 'name-9'), 401);
  });
});

describe('repeated failures for one member\'s name', { timeout: 60_000 }, () => {
  const gateway = { loginNameDelayStepMs: 300, loginNameDelayMaxMs: 1200 };

  it('slow its sign-ins down once they come from many addresses, up to a cap, and never refuse it', async (t) => {
    const { attempt } = await signInApp(t, gateway);
    for (let index = 0; index < 5; index += 1) assert.ok((await attempt(`198.51.100.${index}`, index % 2 ? 'Alice' : 'ALICE', 'wrong')).ms < 280, `failure ${index}`);
    for (const [index, wait] of [300, 600, 1200, 1200].entries()) {
      const { status, ms } = await attempt(`198.51.100.${50 + index}`, 'alice', 'wrong');
      assert.equal(status, 401);
      assert.ok(ms >= wait - 5 && ms < wait + 280, `after ${5 + index} failures: ${ms} ms`);
    }
    // Another name, and the same name in another household, are not slowed.
    assert.ok((await attempt('198.51.100.90', 'Ann', 'wrong')).ms < 280);
    assert.ok((await attempt('198.51.100.91', 'Alice', 'wrong', HOST_B)).ms < 280);
    // Their right password still works, after the wait, and ends it.
    const owner = await attempt('203.0.113.50', 'Alice', 'alice-pass');
    assert.equal(owner.status, 200);
    assert.ok(owner.ms >= 1195, `${owner.ms} ms`);
    assert.ok((await attempt('203.0.113.50', 'Alice', 'alice-pass')).ms < 280);
  });

  it('do not slow a household down for its own mistyped passwords', async (t) => {
    const { attempt } = await signInApp(t, gateway);
    for (let index = 0; index < 12; index += 1) {
      const { status, ms } = await attempt(`2001:db8:1:2::${index + 1}`, 'Alice', 'wrong');
      assert.equal(status, 401);
      assert.ok(ms < 280, `mistype ${index}: ${ms} ms`);
    }
    assert.ok((await attempt('2001:db8:1:2::77', 'Alice', 'alice-pass')).ms < 280);
  });

  it('are slowed alike whether or not the name is a member\'s, so the wait tells nothing', async (t) => {
    const { attempt } = await signInApp(t, { ...gateway, loginFailureDelayMs: 150 });
    const took = async (name) => {
      for (let index = 0; index < 7; index += 1) await attempt(`192.0.2.${index}`, name, 'wrong');
      const { status, ms } = await attempt('192.0.2.200', name, 'wrong');
      assert.equal(status, 401);
      return ms;
    };
    for (const name of ['Alice', 'nobody', 'Bob']) {
      const ms = await took(name);
      // The least time of a refusal is added to the wait, not hidden by it: it still covers what Jellyfin was asked.
      assert.ok(ms >= 1345 && ms < 1650, `${name}: ${ms} ms`);
    }
  });
});
