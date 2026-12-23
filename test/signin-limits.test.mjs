// The limits on signing in: how a client's address is counted, and how repeated failures for one member's name are slowed.
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebAuth } from '../dist/auth.js';
import { clientNetwork, normaliseIp } from '../dist/client-ip.js';
import { KnownNetworks, WaitingPlaces } from '../dist/rate-limit.js';
import { makeServers } from '../dist/server.js';
import { ALICE, ANN, authorization, BOB, HOST_A, HOST_B, post, startApp, world } from './support/household-app.mjs';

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

describe('sign-ins waiting because a name failed often', { timeout: 60_000 }, () => {
  const PLACES = 16;
  const WAIT = 1500;
  const gateway = { loginNameDelayStepMs: WAIT, loginNameDelayMaxMs: WAIT };
  /** Outsiders' failures for Alice's name, enough for the next one to wait. */
  const slowDown = async (attempt, name = 'Alice') => { for (let index = 0; index < 5; index += 1) await attempt(`198.51.100.${index}`, name, 'wrong'); };
  /** A sign-in whose client can leave: `leave()`. */
  const opened = (app, client, Username = 'Alice', Pw = 'wrong') => {
    const request = httpRequest({
      host: '127.0.0.1', port: app.port, method: 'POST', path: '/Users/AuthenticateByName', agent: false,
      headers: { Host: HOST_A, 'Content-Type': 'application/json', Authorization: AUTHORIZATION, 'X-Forwarded-For': client },
    });
    request.on('error', () => {});
    request.end(JSON.stringify({ Username, Pw }));
    return { leave: () => request.destroy() };
  };
  const until = async (check) => { while (!check()) await delay(5); };

  it('are bounded for one name, without keeping the household out or asking Jellyfin meanwhile', async (t) => {
    const { app, attempt } = await signInApp(t, gateway);
    assert.equal((await attempt('203.0.113.60', 'Alice', 'alice-pass')).status, 200);
    // A TV of the household that signed in long ago: its requests say as much.
    const used = await app.get('/Users/Me', { Host: HOST_A, Authorization: authorization(ANN), 'X-Forwarded-For': '203.0.113.61' });
    assert.equal(used.status, 200);
    await slowDown(attempt);
    const asked = app.jellyfin.signInAttempts.length;
    const outsiders = Array.from({ length: PLACES + 10 }, (_, index) => attempt(`192.0.2.${index}`, 'Alice', 'wrong'));
    await delay(300);
    assert.equal(app.jellyfin.signInAttempts.length, asked);
    for (const [client, name, password] of [['203.0.113.60', 'Alice', 'alice-pass'], ['203.0.113.61', 'Alice', 'alice-pass'], ['203.0.113.60', 'Ann', 'ann-pass']]) {
      const member = await attempt(client, name, password);
      assert.equal(member.status, 200, client);
      assert.ok(member.ms < 500, `${client}: ${member.ms} ms`);
    }
    const answers = await Promise.all(outsiders);
    const refused = answers.filter((answer) => answer.status === 429);
    assert.equal(refused.length, 10);
    for (const { text, ms } of refused) {
      assert.equal(text, '{"error":"too_many_login_attempts"}');
      assert.ok(ms < 1000, `refused after ${ms} ms`);
    }
    assert.equal(answers.filter((answer) => answer.status === 401 && answer.ms >= WAIT - 5).length, PLACES);
    // Their places are free again.
    assert.equal((await attempt('192.0.2.200', 'Alice', 'wrong')).status, 401);
  });

  it('are refused alike whether or not the name is a member\'s', async (t) => {
    const { attempt } = await signInApp(t, gateway);
    for (const name of ['nobody', 'Bob']) {
      await slowDown(attempt, name);
      const answers = await Promise.all(Array.from({ length: PLACES + 2 }, (_, index) => attempt(`192.0.2.${index}`, name, 'wrong')));
      assert.deepEqual(answers.map((answer) => answer.status).sort(), [...Array(PLACES).fill(401), 429, 429], name);
    }
  });

  it('give up their place at once when their client leaves, and never reach Jellyfin', async (t) => {
    const { app, attempt } = await signInApp(t, gateway);
    await slowDown(attempt);
    const asked = app.jellyfin.signInAttempts.length;
    const waiting = Array.from({ length: PLACES }, (_, index) => opened(app, `192.0.2.${index}`));
    await delay(300);
    assert.equal((await attempt('192.0.2.100', 'Alice', 'wrong')).status, 429);
    for (const client of waiting) client.leave();
    await delay(100);
    const next = await attempt('192.0.2.101', 'Alice', 'alice-pass');
    assert.equal(next.status, 200);
    assert.ok(next.ms >= WAIT - 5);
    assert.equal(app.jellyfin.signInAttempts.length, asked + 1);
  });

  it('still count an attempt sent to Jellyfin whose client left', async (t) => {
    const { app, attempt } = await signInApp(t, { ...gateway, loginTimeoutMs: 200 });
    app.jellyfin.state.signInHangs = true;
    for (let index = 0; index < 5; index += 1) {
      const sent = app.jellyfin.signInAttempts.length;
      const client = opened(app, `198.51.100.${index}`);
      await until(() => app.jellyfin.signInAttempts.length > sent);
      client.leave();
    }
    await delay(500);
    app.jellyfin.state.signInHangs = false;
    assert.ok((await attempt('192.0.2.1', 'Alice', 'wrong')).ms >= WAIT - 5);
  });

  it('are bounded in all, too', () => {
    const places = new WaitingPlaces({ perKey: 2, total: 3 });
    const first = places.take('a');
    assert.ok(first && places.take('a'));
    assert.equal(places.take('a'), undefined);
    assert.ok(places.take('b'));
    assert.equal(places.take('c'), undefined);
    first();
    first();
    assert.equal(places.size, 2);
    assert.ok(places.take('c'));
    assert.equal(places.take('a'), undefined);
  });
});

describe('the networks a household is known on', () => {
  it('are remembered for a while, a bounded number for each household', () => {
    let now = 0;
    const networks = new KnownNetworks({ perHousehold: 2, ttlMs: 100, now: () => now });
    networks.add('grove', 'home');
    networks.add('mill', 'theirs');
    assert.deepEqual([networks.has('grove', 'home'), networks.has('grove', 'theirs'), networks.has('constructor', 'home')], [true, false, false]);
    networks.add('grove', 'away');
    networks.add('grove', 'home');
    // The one used longest ago goes first, and another household's never.
    networks.add('grove', 'phone');
    assert.deepEqual(['home', 'away', 'phone'].map((network) => networks.has('grove', network)), [true, false, true]);
    assert.equal(networks.has('mill', 'theirs'), true);
    now = 100;
    assert.equal(networks.has('grove', 'home'), false);
  });
});
