import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { WebAuth } from '../dist/auth.js';
import { JellyfinError } from '../dist/jellyfin.js';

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
