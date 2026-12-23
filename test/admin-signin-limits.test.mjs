import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { WebAuth } from '../dist/auth.js';
import { JellyfinError } from '../dist/jellyfin.js';
import { makeServers } from '../dist/server.js';

const MINUTE = 60 * 1000;
const ADMIN = { Id: 'admin-id', Name: 'Admin', Policy: { IsAdministrator: true } };
const LIMITED = /too_many_login_attempts/;

/** A Jellyfin that answers a sign-in only when `release` is called, so attempts overlap for certain. */
function heldJellyfin(answer = (username, password) => (password === 'right' ? ADMIN : null)) {
  const waiting = [];
  let calls = 0;
  return {
    get calls() { return calls; },
    release() { for (const go of waiting.splice(0)) go(); },
    authenticateAdministrator: async (username, password) => {
      calls += 1;
      await new Promise((resolve) => waiting.push(resolve));
      return answer(username, password);
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** Collects console output while `run` runs, as parsed JSON lines. */
async function logged(t, run) {
  const lines = [];
  for (const method of ['log', 'info', 'warn', 'error']) t.mock.method(console, method, (line) => lines.push(line));
  try {
    await run();
  } finally {
    t.mock.restoreAll();
  }
  return { text: lines.join('\n'), entries: lines.map((line) => JSON.parse(line)).filter((entry) => /administrator sign-in/.test(entry.message)) };
}

describe('administrator sign-in limit with attempts at once', { timeout: 20_000 }, () => {
  it('asks Jellyfin at most eight times for one address, however many attempts arrive together', async () => {
    const jellyfin = heldJellyfin();
    const webAuth = new WebAuth(jellyfin, { loginFailureDelayMs: 0, nameDelayMaxMs: 0, now: () => 0 });
    const attempts = Array.from({ length: 50 }, (_, index) => webAuth.login(`user-${index}`, 'wrong', '203.0.113.9').then((value) => value, (error) => error.message));
    await settle();
    assert.equal(jellyfin.calls, 8);
    jellyfin.release();
    const results = await Promise.all(attempts);
    assert.deepEqual([results.filter((result) => result === null).length, results.filter((result) => LIMITED.test(result)).length], [8, 42]);
    await assert.rejects(webAuth.login('admin', 'right', '203.0.113.9'), LIMITED);
  });

  it('holds the limit for one name from one address the same way', async () => {
    const clock = { now: 0 };
    const jellyfin = heldJellyfin();
    const webAuth = new WebAuth(jellyfin, { loginFailureDelayMs: 0, nameDelayMaxMs: 0, now: () => clock.now });
    const burst = async (count) => {
      const attempts = Array.from({ length: count }, () => webAuth.login('admin', 'wrong', '203.0.113.9').catch(() => 'limited'));
      await settle();
      jellyfin.release();
      await Promise.all(attempts);
    };
    await burst(8);
    clock.now += 5 * MINUTE;
    await burst(8);
    assert.equal(jellyfin.calls, 10);
  });

  it('gives a place back when a sign-in works, and never counts the ones that worked', async () => {
    const jellyfin = heldJellyfin();
    const webAuth = new WebAuth(jellyfin, { loginFailureDelayMs: 0, nameDelayMaxMs: 0, now: () => 0 });
    for (let round = 0; round < 3; round += 1) {
      const attempts = Array.from({ length: 8 }, () => webAuth.login('admin', 'right', '203.0.113.9'));
      await settle();
      jellyfin.release();
      for (const result of await Promise.all(attempts)) assert.equal(result.username, 'Admin');
    }
  });

  it('a sign-in that works does not free the places of guesses still at Jellyfin', async () => {
    const jellyfin = heldJellyfin();
    let releaseRight;
    const webAuth = new WebAuth({
      authenticateAdministrator: (username, password) => (password === 'right'
        ? new Promise((resolve) => { releaseRight = () => resolve(ADMIN); })
        : jellyfin.authenticateAdministrator(username, password)),
    }, { loginFailureDelayMs: 0, nameDelayMaxMs: 0, now: () => 0 });
    const guesses = Array.from({ length: 7 }, () => webAuth.login('admin', 'wrong', '203.0.113.9'));
    const signIn = webAuth.login('admin', 'right', '203.0.113.9');
    await settle();
    releaseRight();
    assert.equal((await signIn).username, 'Admin');
    const more = Array.from({ length: 5 }, () => webAuth.login('admin', 'wrong', '203.0.113.9').catch(() => 'limited'));
    await settle();
    assert.equal(jellyfin.calls, 8, 'one place was free');
    jellyfin.release();
    await Promise.all([...guesses, ...more]);
  });

  it('does not lock an administrator out for Jellyfin being down, but still counts what Jellyfin refused', async (t) => {
    let answer = () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); };
    const webAuth = new WebAuth({ authenticateAdministrator: async () => answer() }, { loginFailureDelayMs: 0, nameDelayMaxMs: 0, now: () => 0 });
    await logged(t, async () => {
      for (let index = 0; index < 20; index += 1) assert.equal(await webAuth.login('admin', 'right', '203.0.113.9'), null);
      answer = () => { throw new JellyfinError('Jellyfin POST /Users/AuthenticateByName returned 503', 503); };
      for (let index = 0; index < 20; index += 1) assert.equal(await webAuth.login('admin', 'right', '203.0.113.9'), null);
      answer = () => ADMIN;
      assert.equal((await webAuth.login('admin', 'right', '203.0.113.9')).username, 'Admin');
      // A definite refusal (a disabled user is a 403) is a failure like a wrong password.
      answer = () => { throw new JellyfinError('Jellyfin POST /Users/AuthenticateByName returned 403', 403); };
      for (let index = 0; index < 8; index += 1) assert.equal(await webAuth.login('admin', 'x', '203.0.113.9'), null);
      await assert.rejects(webAuth.login('admin', 'x', '203.0.113.9'), LIMITED);
    });
  });

  it('never locks a name out: another address signs in while one is flooding the name', async () => {
    const jellyfin = heldJellyfin();
    const webAuth = new WebAuth(jellyfin, { loginFailureDelayMs: 0, nameDelayMaxMs: 0, now: () => 0 });
    const flood = Array.from({ length: 40 }, () => webAuth.login('admin', 'wrong', '203.0.113.9').catch(() => 'limited'));
    const owner = webAuth.login('admin', 'right', '198.51.100.1');
    await settle();
    jellyfin.release();
    assert.equal((await owner).username, 'Admin');
    await Promise.all(flood);
  });
});

describe('administrator sign-in log', { timeout: 20_000 }, () => {
  const jellyfin = { authenticateAdministrator: async (username, password) => (password === 'right-password' ? ADMIN : null) };

  it('says when sign-in succeeds or is refused and from where, without names or secrets', async (t) => {
    const webAuth = new WebAuth(jellyfin, { loginFailureDelayMs: 0, nameDelayMaxMs: 0 });
    let token;
    const { text, entries } = await logged(t, async () => {
      ({ token } = await webAuth.login('admin', 'right-password', '203.0.113.9'));
      await webAuth.login('hunter2-typed-as-a-name', 'wrong-password', '203.0.113.10');
    });
    assert.deepEqual(entries, [
      { level: 'info', message: 'administrator sign-in', outcome: 'signed_in', client: '203.0.113.9' },
      { level: 'warn', message: 'administrator sign-in', outcome: 'refused', client: '203.0.113.10' },
    ]);
    for (const secret of [token, 'right-password', 'wrong-password', 'hunter2']) assert.ok(!text.includes(secret), secret);
  });

  it('says once that an address is limited, and names a failure at Jellyfin without its text', async (t) => {
    let fail = false;
    const webAuth = new WebAuth({
      authenticateAdministrator: async () => {
        if (fail) throw new JellyfinError('Jellyfin POST /Users/AuthenticateByName returned 500: typed-name echoed back', 500);
        return null;
      },
    }, { loginFailureDelayMs: 0, nameDelayMaxMs: 0, now: () => 0 });
    const { text, entries } = await logged(t, async () => {
      for (let index = 0; index < 8; index += 1) await webAuth.login('admin', 'wrong', '203.0.113.9');
      for (let index = 0; index < 30; index += 1) await webAuth.login('admin', 'wrong', '203.0.113.9').catch(() => {});
      fail = true;
      for (let index = 0; index < 30; index += 1) await webAuth.login('typed-name', 'x', '203.0.113.10');
    });
    const count = (outcome) => entries.filter((entry) => entry.outcome === outcome).length;
    assert.deepEqual([count('refused'), count('limited')], [8, 1]);
    assert.ok(count('unavailable') >= 1 && count('unavailable') <= 3, String(count('unavailable')));
    assert.deepEqual(entries.find((entry) => entry.outcome === 'unavailable'), { level: 'error', message: 'administrator sign-in', outcome: 'unavailable', client: '203.0.113.10', status: 500 });
    assert.ok(!text.includes('typed-name'));
  });

  it('writes a bounded number of lines whatever the number of addresses, and later says how many it left out', async (t) => {
    const clock = { now: 0 };
    const webAuth = new WebAuth(jellyfin, { loginFailureDelayMs: 0, nameDelayMaxMs: 0, now: () => clock.now });
    const { entries } = await logged(t, async () => {
      for (let index = 0; index < 500; index += 1) await webAuth.login('admin', 'wrong', `2001:db8::${index.toString(16)}`);
      // A sign-in that worked is still logged in the middle of a flood.
      await webAuth.login('admin', 'right-password', '203.0.113.9');
      clock.now += MINUTE;
      await webAuth.login('admin', 'wrong', '203.0.113.10');
    });
    assert.ok(entries.length <= 65, String(entries.length));
    assert.equal(entries.filter((entry) => entry.outcome === 'signed_in').length, 1);
    const left = entries.find((entry) => entry.notLogged !== undefined);
    assert.equal(left.notLogged + entries.filter((entry) => entry.outcome === 'refused').length, 501);
  });
});

describe('administrator sign-in waiting places', { timeout: 5000 }, () => {
  it('releases a cancelled wait without asking Jellyfin or counting a refusal', async () => {
    let calls = 0;
    const auth = new WebAuth({ authenticateAdministrator: async () => { calls += 1; return null; } },
      { loginFailureDelayMs: 0, nameDelayStepMs: 25, nameDelayMaxMs: 25 });
    for (let index = 0; index < 5; index += 1) await auth.login('Admin', 'wrong', '203.0.113.9');
    for (let index = 0; index < 9; index += 1) {
      const gone = new AbortController();
      const attempt = auth.login('Admin', 'right', '198.51.100.1', gone.signal);
      gone.abort();
      assert.equal(await attempt, null);
    }
    assert.equal(calls, 5);
  });

  it('sends a returning administrator directly to Jellyfin from a recently successful network', async () => {
    let calls = 0;
    const auth = new WebAuth({
      authenticateAdministrator: async (_name, password) => {
        calls += 1;
        return password === 'right' ? ADMIN : null;
      },
    }, { loginFailureDelayMs: 0, nameDelayStepMs: 25, nameDelayMaxMs: 25 });
    await auth.login('Admin', 'right', '198.51.100.1');
    for (let index = 0; index < 5; index += 1) await auth.login('Admin', 'wrong', '203.0.113.9');
    const returning = auth.login('Admin', 'right', '198.51.100.1');
    const immediateCalls = calls;
    assert.equal((await returning).username, 'Admin');
    assert.equal(immediateCalls, 7);
  });

  it('bounds the wait for one name while a recently successful network can still sign in', async () => {
    const auth = new WebAuth({ authenticateAdministrator: async (_name, password) => password === 'right' ? ADMIN : null },
      { loginFailureDelayMs: 0, nameDelayStepMs: 250, nameDelayMaxMs: 250 });
    await auth.login('Other Admin', 'right', '192.0.2.20');
    for (let index = 0; index < 5; index += 1) await auth.login('Admin', 'wrong', '203.0.113.9');
    const waiting = Array.from({ length: 16 }, (_, index) => {
      const gone = new AbortController();
      const attempt = auth.login('Admin', 'password', `198.51.100.${index + 1}`, gone.signal);
      return { gone, attempt };
    });
    try {
      const limited = assert.rejects(auth.login('Admin', 'password', '192.0.2.10'), LIMITED);
      const returning = auth.login('Admin', 'right', '192.0.2.20');
      await limited;
      assert.equal((await returning).username, 'Admin');
      waiting[0].gone.abort();
      assert.equal(await waiting[0].attempt, null);
      const gone = new AbortController();
      const attempt = auth.login('Admin', 'password', '192.0.2.10', gone.signal);
      gone.abort();
      assert.equal(await attempt, null);
    } finally {
      for (const { gone } of waiting) gone.abort();
      await Promise.all(waiting.map(({ attempt }) => attempt));
    }
  });

  it('returns 429 after eight failures on a recently successful network', async (t) => {
    let calls = 0;
    const auth = new WebAuth({ authenticateAdministrator: async (_name, password) => {
      calls += 1;
      return password === 'right' ? ADMIN : null;
    } }, { loginFailureDelayMs: 0 });
    const service = { getHouseholdAddresses: () => ({}) };
    const server = makeServers(service, { admin: 'synthetic-admin-token', webhook: 'synthetic-webhook-token' }, auth).admin;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const signIn = async (password) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
        body: JSON.stringify({ username: 'Admin', password }),
      });
      return [response.status, await response.json()];
    };
    assert.equal((await signIn('right'))[0], 200);
    for (let index = 0; index < 8; index += 1) assert.equal((await signIn('wrong'))[0], 401);
    assert.deepEqual(await signIn('right'), [429, { error: 'too_many_login_attempts' }]);
    assert.equal(calls, 9);
  });

  it('bounds waits across all names and makes room again after a cancellation', async () => {
    const auth = new WebAuth({ authenticateAdministrator: async () => null },
      { loginFailureDelayMs: 0, nameDelayStepMs: 500, nameDelayMaxMs: 500 });
    const names = Array.from({ length: 17 }, (_, index) => `Admin ${index + 1}`);
    await Promise.all(names.flatMap((name, index) => Array.from({ length: 5 }, (_, attempt) =>
      auth.login(name, 'wrong', `203.0.113.${index * 5 + attempt + 1}`))));
    const waiting = names.slice(0, 16).flatMap((name, index) => Array.from({ length: 16 }, (_, place) => {
      const gone = new AbortController();
      const attempt = auth.login(name, 'password', `2001:db8:${index}:${place}::`, gone.signal);
      return { gone, attempt };
    }));
    try {
      await assert.rejects(auth.login(names[16], 'password', '192.0.2.10'), LIMITED);
      waiting[0].gone.abort();
      assert.equal(await waiting[0].attempt, null);
      const gone = new AbortController();
      const attempt = auth.login(names[16], 'password', '192.0.2.10', gone.signal);
      gone.abort();
      assert.equal(await attempt, null);
    } finally {
      for (const { gone } of waiting) gone.abort();
      await Promise.all(waiting.map(({ attempt }) => attempt));
    }
  });

  it('does not log a success or remember a network after its client leaves', async (t) => {
    const jellyfin = heldJellyfin();
    const auth = new WebAuth(jellyfin, { loginFailureDelayMs: 0, nameDelayStepMs: 100, nameDelayMaxMs: 100 });
    const network = '192.0.2.20';
    const gone = new AbortController();
    const { entries } = await logged(t, async () => {
      const abandoned = auth.login('Admin', 'right', network, gone.signal);
      gone.abort();
      jellyfin.release();
      assert.equal(await abandoned, null);
      for (let index = 0; index < 5; index += 1) {
        const refusal = auth.login('Other Admin', 'wrong', '203.0.113.9');
        jellyfin.release();
        await refusal;
      }
      const other = new AbortController();
      const next = auth.login('Other Admin', 'right', network, other.signal);
      const callsAtStart = jellyfin.calls;
      other.abort();
      jellyfin.release();
      assert.equal(await next, null);
      assert.equal(callsAtStart, 6);
    });
    assert.ok(entries.every(({ outcome }) => outcome !== 'signed_in'));
  });

  it('retains an in-flight reservation when a client leaves', async () => {
    const jellyfin = heldJellyfin();
    const auth = new WebAuth(jellyfin, { loginFailureDelayMs: 0, nameDelayMaxMs: 0 });
    const gone = new AbortController();
    const attempts = Array.from({ length: 8 }, () => auth.login('Admin', 'right', '198.51.100.1', gone.signal));
    gone.abort();
    assert.equal(jellyfin.calls, 8);
    try {
      await assert.rejects(auth.login('Admin', 'right', '198.51.100.1'), LIMITED);
    } finally {
      jellyfin.release();
      await Promise.all(attempts);
    }
  });
});
