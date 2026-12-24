// Household sign-in (docs/household-access.md, "Household sign-in"): its parts on their own (password rule, fingerprint,
// unlock limits, the strict state check) and its credential rules on a household address. How access ends is in
// household-login-endings.test.mjs. Every person, password and address here is synthetic.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { HouseholdAddresses, routedOrigins } from '../dist/household-addresses.js';
import { loginFingerprint, passwordProblem, UnlockLimiter, unlockNetwork } from '../dist/household-login.js';
import { GrantStore } from '../dist/store.js';
import { ALICE, ANN, BOB, HOST_B } from './support/household-app.mjs';
import {
  PASSWORD, adminCall, appWorld, member, mediaBrowser, refused, setPassword, signIn, startApp, tokenHeader, turnOn,
  savedPublished, unlock, unlockDevice,
} from './support/household-login.mjs';
import { makeTempDir } from './support/temp-dir.mjs';

const SECRET_LIKE = `jpd_${'A'.repeat(43)}`;

describe('household sign-in: its parts', () => {
  it('takes passwords of 12 to 256 characters after NFC normalisation', () => {
    assert.ok(passwordProblem('a'.repeat(11)));
    assert.equal(passwordProblem('a'.repeat(12)), undefined);
    assert.equal(passwordProblem('a'.repeat(256)), undefined);
    assert.ok(passwordProblem('a'.repeat(257)));
    // Eleven letters, the last written as e plus a combining accent: eleven characters once normalised.
    assert.ok(passwordProblem(`${'a'.repeat(10)}e\u0301`));
    assert.ok(passwordProblem(`${'a'.repeat(12)}\u0000`));
    assert.ok(passwordProblem(12));
  });

  it('gives equivalent members, addresses and backends one fingerprint, and any real change another', () => {
    const legacy = { domain: 'example.test', prefix: 'jelly-' };
    const base = { householdId: 'grove', members: [ALICE, ANN], entry: { origin: 'https://grove.example.net', aliases: ['https://a.example.net', 'https://b.example.net'] }, legacy, routes: true, backend: 'http://jellyfin:8096' };
    const same = loginFingerprint(base);
    const spelled = `${ANN.slice(0, 8)}-${ANN.slice(8, 12)}-${ANN.slice(12, 16)}-${ANN.slice(16, 20)}-${ANN.slice(20)}`.toUpperCase();
    assert.equal(loginFingerprint({ ...base, members: [spelled, ALICE, ALICE] }), same, 'order, case, hyphens, duplicates');
    assert.equal(loginFingerprint({ ...base, entry: { origin: 'https://GROVE.example.net:443/', aliases: ['https://b.example.net', 'https://a.example.net'] } }), same, 'spelling and order of addresses');
    assert.equal(loginFingerprint({ ...base, backend: 'http://jellyfin:8096/' }), same, 'the same backend');
    for (const [what, changed] of [
      ['a member removed', { members: [ALICE] }],
      ['a member added', { members: [ALICE, ANN, BOB] }],
      ['an alias added', { entry: { ...base.entry, aliases: [...base.entry.aliases, 'https://c.example.net'] } }],
      ['the legacy prefix', { legacy: { ...legacy, prefix: 'media-' } }],
      ['no household listener', { routes: false }],
      ['another Jellyfin', { backend: 'http://other:8096' }],
    ]) assert.notEqual(loginFingerprint({ ...base, ...changed }), same, what);
  });

  it('counts a legacy address the resolver routes even where the address list does not show it', () => {
    const legacy = { domain: 'example.test', prefix: 'jelly-' };
    const book = new HouseholdAddresses({}, legacy);
    // An ID that is no DNS label of its own (it starts with a hyphen) still routes behind the prefix.
    assert.equal(book.addresses('-grove').legacy, undefined);
    assert.equal(book.resolve('jelly--grove.example.test')?.householdId, '-grove');
    assert.deepEqual(routedOrigins('-grove', undefined, legacy), ['https://jelly--grove.example.test']);
    assert.deepEqual(routedOrigins('grove', undefined, legacy), ['https://jelly-grove.example.test']);
    assert.deepEqual(routedOrigins('grove_2', undefined, legacy), [], 'no Host can name it');
  });

  it('limits unlocks by IPv4 address and IPv6 /56, after main\'s NAT64 mapping', () => {
    assert.equal(unlockNetwork('192.0.2.7'), '192.0.2.7');
    assert.equal(unlockNetwork('2001:db8:1:2a00::1'), unlockNetwork('2001:db8:1:2aff:ffff::9'), 'one /56');
    assert.notEqual(unlockNetwork('2001:db8:1:2a00::1'), unlockNetwork('2001:db8:1:2b00::1'));
    assert.equal(unlockNetwork('64:ff9b::c000:207'), '192.0.2.7');
  });

  it('allows ten attempts per network in five minutes, shared behind one address, and one at a time', async () => {
    let now = 0;
    const limiter = new UnlockLimiter(() => now);
    const task = async () => true;
    for (let attempt = 0; attempt < 10; attempt += 1) assert.deepEqual(await limiter.run('192.0.2.7', 'grove', undefined, task), { value: true });
    const limited = await limiter.run('192.0.2.7', 'mill', undefined, task);
    assert.equal(limited.status, 'limited');
    assert.ok(limited.retryAfterSeconds > 0 && limited.retryAfterSeconds <= 300);
    assert.deepEqual(await limiter.run('192.0.2.8', 'grove', undefined, task), { value: true }, 'another network');
    now += 5 * 60 * 1000 + 1;
    assert.deepEqual(await limiter.run('192.0.2.7', 'grove', undefined, task), { value: true }, 'after the window');
    let release;
    const running = limiter.run('192.0.2.9', 'grove', undefined, () => new Promise((resolve) => { release = resolve; }));
    assert.deepEqual(await limiter.run('192.0.2.9', 'mill', undefined, task), { status: 'busy' }, 'one active or queued attempt per network');
    release(true);
    await running;
  });

  it('checks two passwords at once, one per household, serves the oldest eligible waiter and drops one that left', async () => {
    const limiter = new UnlockLimiter();
    const order = [];
    const held = new Map();
    const hold = (name) => () => new Promise((resolve) => { order.push(name); held.set(name, resolve); });
    const grove1 = limiter.run('10.0.0.1', 'grove', undefined, hold('grove1'));
    const grove2 = limiter.run('10.0.0.2', 'grove', undefined, hold('grove2'));
    const mill1 = limiter.run('10.0.0.3', 'mill', undefined, hold('mill1'));
    const left = new AbortController();
    const heath1 = limiter.run('10.0.0.4', 'heath', left.signal, hold('heath1'));
    const heath2 = limiter.run('10.0.0.5', 'heath', undefined, hold('heath2'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(order, ['grove1', 'mill1'], 'one per household, two in all');
    left.abort();
    assert.deepEqual(await heath1, { status: 'left' });
    held.get('grove1')(true);
    await grove1;
    await new Promise((resolve) => setImmediate(resolve));
    // grove2 waited longest and its household is free again; the waiter that left is gone.
    assert.deepEqual(order, ['grove1', 'mill1', 'grove2']);
    held.get('mill1')(true);
    await mill1;
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(order, ['grove1', 'mill1', 'grove2', 'heath2']);
    held.get('grove2')(true);
    held.get('heath2')(true);
    await Promise.all([grove2, heath2]);
  });

  it('keeps at most eight waiting per household and sixteen in all, and never evicts one admitted', async () => {
    const limiter = new UnlockLimiter();
    const releases = [];
    const hold = () => new Promise((resolve) => releases.push(resolve));
    const runs = [limiter.run('10.1.0.1', 'grove', undefined, hold), limiter.run('10.1.0.2', 'mill', undefined, hold)];
    for (let index = 0; index < 8; index += 1) runs.push(limiter.run(`10.2.0.${index}`, 'grove', undefined, hold));
    assert.deepEqual(await limiter.run('10.2.1.1', 'grove', undefined, hold), { status: 'busy' }, 'a ninth for grove');
    for (let index = 0; index < 8; index += 1) runs.push(limiter.run(`10.3.0.${index}`, 'mill', undefined, hold));
    assert.deepEqual(await limiter.run('10.4.0.1', 'heath', undefined, hold), { status: 'busy' }, 'a seventeenth in all');
    let settled = false;
    const all = Promise.all(runs).finally(() => { settled = true; });
    while (!settled) {
      await new Promise((resolve) => setImmediate(resolve));
      for (const release of releases.splice(0)) release(true);
    }
    for (const outcome of await all) assert.deepEqual(outcome, { value: true }, 'every admitted waiter ran');
  });

  it('answers a waiter busy after five seconds', { timeout: 10_000 }, async () => {
    const limiter = new UnlockLimiter();
    let release;
    const running = limiter.run('10.5.0.1', 'grove', undefined, () => new Promise((resolve) => { release = resolve; }));
    const started = Date.now();
    assert.deepEqual(await limiter.run('10.5.0.2', 'grove', undefined, async () => true), { status: 'busy' });
    assert.ok(Date.now() - started >= 4_900);
    release(true);
    await running;
  });
});

describe('household sign-in: the state file', () => {
  async function savedState(t) {
    const app = await startApp(t, appWorld(), { app: false });
    await turnOn(app);
    const { cookie } = await unlock(app);
    await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    await savedPublished(app);
    return JSON.parse(await readFile(app.stateFile, 'utf8'));
  }

  it('reads back what it writes, unchanged', async (t) => {
    const saved = await savedState(t);
    assert.equal(saved.version, 10);
    const [session] = Object.values(saved.householdLogins.grove.sessions);
    assert.equal(Object.keys(session.tokens).length, 1);
    assert.doesNotMatch(JSON.stringify(saved), /correct horse|signin-token|jpd_/, 'no password, token or device secret');
    const file = path.join(await makeTempDir(t, 'login-state-'), 'grants.json');
    await writeFile(file, JSON.stringify(saved));
    const store = new GrantStore(file);
    await store.load();
    assert.deepEqual(store.householdLogin('grove'), saved.householdLogins.grove);
    assert.equal(await readFile(file, 'utf8'), JSON.stringify(saved), 'nothing to rewrite');
  });

  it('refuses a malformed household sign-in state and leaves the file untouched, never turning a switch off', async (t) => {
    const saved = await savedState(t);
    const [sessionId] = Object.keys(saved.householdLogins.grove.sessions);
    const variants = {
      'an unknown household': (state) => { state.householdLogins.nowhere = state.householdLogins.grove; },
      'required without a password': (state) => { delete state.householdLogins.grove.password; },
      'sessions while off': (state) => { state.householdLogins.grove.required = false; },
      'a malformed hash': (state) => { state.householdLogins.grove.sessions[sessionId].secretHash = 'nothex'; },
      'an unknown field': (state) => { state.householdLogins.grove.extra = true; },
      'one token twice': (state) => {
        const session = state.householdLogins.grove.sessions[sessionId];
        state.householdLogins.grove.sessions['f'.repeat(32)] = structuredClone(session);
      },
      'weak scrypt bounds exceeded': (state) => { state.householdLogins.grove.password.N = 2 ** 30; },
    };
    for (const [what, change] of Object.entries(variants)) {
      const state = structuredClone(saved);
      change(state);
      const file = path.join(await makeTempDir(t, 'login-bad-'), 'grants.json');
      const text = JSON.stringify(state);
      await writeFile(file, text);
      await assert.rejects(new GrantStore(file).load(), /household sign-in/, what);
      assert.equal(await readFile(file, 'utf8'), text, what);
    }
  });

  it('drops household sign-in from an older file it migrates: every switch off', async (t) => {
    const saved = await savedState(t);
    const file = path.join(await makeTempDir(t, 'login-v9-'), 'grants.json');
    await writeFile(file, JSON.stringify({ ...saved, version: 9 }));
    const store = new GrantStore(file);
    await store.load();
    assert.equal(store.householdLogin('grove'), undefined);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).householdLogins, undefined);
    assert.equal(JSON.parse(await readFile(`${file}.v9.bak`, 'utf8')).version, 9);
  });
});

describe('household sign-in: a household with the switch off', { timeout: 60_000 }, () => {
  it('makes the same calls to Jellyfin and gives the same answers as without household sign-in', async (t) => {
    const run = async (options) => {
      const state = appWorld();
      const app = await startApp(t, state, { app: false, ...options });
      const answers = [];
      answers.push(await member(app, 'GET', '/Users/Public'));
      const { answer, token } = await signIn(app, 'Alice', 'alice-pass');
      answers.push(answer);
      answers.push(await member(app, 'GET', '/Users/Me', { headers: tokenHeader(token) }));
      answers.push(await member(app, 'GET', '/Items?Recursive=true', { headers: tokenHeader(token) }));
      answers.push(await member(app, 'GET', '/web/index.html'));
      answers.push(await member(app, 'POST', '/Sessions/Logout', { headers: tokenHeader(token) }));
      return {
        calls: app.jellyfin.requests.map((request) => `${request.method} ${request.path}`),
        answers: answers.map((one) => [one.status, one.text, one.headers['x-jellypass-household-sign-in']]),
      };
    };
    const withLogin = await run({});
    const without = await run({ householdLogin: false });
    assert.deepEqual(withLogin, without);
  });

  it('refuses a device secret in any URL, whatever the switch', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    for (const target of [`/web/?x=${SECRET_LIKE}`, `/Users/Public?k=${encodeURIComponent(SECRET_LIKE)}`, `/jellypass/household/v1/status?s=${SECRET_LIKE}`]) {
      const answer = await member(app, 'GET', target);
      assert.equal(answer.status, 400, target);
      assert.deepEqual(answer.json(), { error: 'device_secret_in_url' });
    }
    assert.equal(app.jellyfin.requests.length, 0);
  });
});

describe('household sign-in: credentials on a household that requires it', { timeout: 60_000 }, () => {
  async function locked(t, extra = {}) {
    const app = await startApp(t, appWorld(), { app: false, ...extra });
    await turnOn(app);
    return app;
  }

  it('lists no one and signs no one in until a device unlocks, then works as before', async (t) => {
    const app = await locked(t);
    const empty = await member(app, 'GET', '/Users/Public');
    assert.deepEqual([empty.status, empty.json(), empty.headers['x-jellypass-household-sign-in']], [200, [], 'required']);
    assert.match(empty.headers['cache-control'], /no-store/);
    refused((await signIn(app, 'Alice', 'alice-pass')).answer, 'a sign-in without a device session');
    const wrong = await unlock(app, { password: 'not the household password' });
    assert.equal(wrong.answer.status, 401);
    const { cookie, setCookie } = await unlock(app);
    assert.match(setCookie, /^__Host-jellypass_device=jpd_[A-Za-z0-9_-]{43}; Path=\/; Max-Age=\d+; Secure; HttpOnly; SameSite=Lax$/);
    const listed = await member(app, 'GET', '/Users/Public', { headers: { Cookie: cookie } });
    assert.deepEqual(listed.json().map((user) => user.Name), ['Alice', 'Ann']);
    assert.equal(listed.headers['x-jellypass-household-sign-in'], 'required');
    const { token } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    // The token is enough on its own after that (players and casting devices that are handed it).
    assert.equal((await member(app, 'GET', '/Users/Me', { headers: tokenHeader(token) })).status, 200);
    const status = await member(app, 'GET', '/jellypass/household/v1/status', { headers: { Cookie: cookie } });
    assert.deepEqual({ ...status.json(), device: undefined }, { required: true, available: true, unlocked: true, device: undefined });
    assert.match(status.headers['cache-control'], /no-store/);
  });

  it('relays only the public allowlist without a token, and sends a browser asking for Jellyfin web to the sign-in page', async (t) => {
    const app = await locked(t);
    const entry = await member(app, 'GET', '/web/');
    assert.equal(entry.status, 302);
    assert.equal(entry.headers.location, '/jellypass/household/?next=%2Fweb%2F');
    for (const allowed of ['/web/index.html', '/System/Info/Public', '/Branding/Css']) {
      const before = app.jellyfin.requests.length;
      assert.notEqual((await member(app, 'GET', allowed)).text, '{"error":"household_sign_in_required"}', allowed);
      assert.equal(app.jellyfin.requests.length, before + 1, `${allowed} is relayed`);
    }
    for (const closed of ['/Users/Me', '/Items?Recursive=true', '/Sessions', '/jellypass/app/v1/me']) refused(await member(app, 'GET', closed), closed);
    const page = await member(app, 'GET', '/jellypass/household/');
    assert.equal(page.status, 200);
    assert.match(page.headers['content-security-policy'], /default-src 'none'/);
    assert.match(page.headers['cache-control'], /no-store/);
  });

  it('takes one token, in identical copies, and refuses two different ones or two device secrets', async (t) => {
    const app = await locked(t);
    const { cookie } = await unlock(app);
    const other = await unlock(app);
    const { token } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    const { token: ann } = await signIn(app, 'Ann', '', { headers: { Cookie: cookie } });
    assert.equal((await member(app, 'GET', '/Users/Me', { headers: { ...tokenHeader(token), 'X-Emby-Token': token } })).status, 200, 'identical copies');
    refused(await member(app, 'GET', '/Users/Me', { headers: { ...tokenHeader(token), 'X-Emby-Token': ann } }), 'two tokens');
    refused(await member(app, 'GET', `/Users/Me?api_key=${ann}`, { headers: tokenHeader(token) }), 'a token in the query too');
    refused(await member(app, 'GET', '/Users/Me', { headers: { ...tokenHeader(token), Cookie: other.cookie } }), 'another device\'s secret');
    refused(await member(app, 'GET', '/Users/Public', { headers: { Cookie: `${cookie}; ${other.cookie}` } }), 'two device secrets');
    // jellyfin-web 12's placeholder is no token: the device's profiles are listed.
    const placeholder = await member(app, 'GET', '/Users/Public', { headers: { Cookie: cookie, Authorization: mediaBrowser({ Client: 'Jellyfin Web', DeviceId: 'd', Token: 'null' }) } });
    assert.equal(placeholder.json().length, 2);
  });

  it('wants a cookie sign-in from the address\'s own pages, and a device secret in its header from anywhere', async (t) => {
    const app = await locked(t);
    const { cookie } = await unlock(app);
    const crossSite = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(crossSite.answer.status, 403);
    const { answer, secret } = await unlockDevice(app);
    assert.equal(answer.status, 201, answer.text);
    const tv = await signIn(app, 'Ann', '', { headers: { 'X-JellyPass-Device': secret, 'Sec-Fetch-Site': 'cross-site' }, deviceId: 'tv-1' });
    assert.equal(tv.answer.status, 200, tv.answer.text);
    // Neither carrier reaches Jellyfin; other cookies do.
    await member(app, 'GET', '/Users/Me', { headers: { ...tokenHeader(tv.token, 'tv-1'), 'X-JellyPass-Device': secret, Cookie: 'theme=dark' } });
    const relayed = app.jellyfin.requests.filter((request) => request.headers['x-forwarded-host']);
    assert.ok(relayed.length > 0);
    for (const request of relayed) {
      assert.equal(request.headers['x-jellypass-device'], undefined);
      assert.doesNotMatch(request.headers.cookie ?? '', /__Host-jellypass_device/);
    }
    assert.ok(relayed.some((request) => request.headers.cookie === 'theme=dark'));
  });

  it('never takes a token on another household\'s address, or one Jellyfin issued elsewhere', async (t) => {
    const app = await locked(t);
    await turnOn(app, 'mill');
    const { cookie } = await unlock(app);
    const { token } = await signIn(app, 'Alice', 'alice-pass', { headers: { Cookie: cookie } });
    refused(await member(app, 'GET', '/Users/Me', { host: HOST_B, headers: tokenHeader(token) }), 'on mill');
    refused(await member(app, 'GET', '/Users/Me', { headers: tokenHeader('token-alice') }), 'a token never recorded');
    // On mill, grove's cookie is no session: nobody is listed, and no sign-in is taken.
    assert.deepEqual((await member(app, 'GET', '/Users/Public', { host: HOST_B, headers: { Cookie: cookie } })).json(), []);
    refused((await signIn(app, 'Bob', 'bob-pass', { host: HOST_B, headers: { Cookie: cookie } })).answer, 'grove\'s cookie on mill');
  });

  it('limits unlocks: the eleventh in five minutes from one network is told when to try again', async (t) => {
    const app = await locked(t);
    for (let attempt = 0; attempt < 10; attempt += 1) assert.equal((await unlock(app, { password: 'wrong but long enough' })).answer.status, 401);
    const limited = (await unlock(app)).answer;
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers['retry-after']) > 0);
  });

  it('links the sign-in page from Jellyfin web\'s login screen, and says whether this device is signed in', async (t) => {
    const app = await locked(t);
    const signedOut = (await member(app, 'GET', '/Branding/Configuration')).json();
    assert.match(signedOut.LoginDisclaimer, /Sign in to this household/);
    const { cookie } = await unlock(app);
    const signedIn = (await member(app, 'GET', '/Branding/Configuration', { headers: { Cookie: cookie } })).json();
    assert.match(signedIn.LoginDisclaimer, /Sign this device out/);
  });

  it('has the administrator set a password of 12 or more characters before the switch, and keeps it while on', async (t) => {
    const app = await startApp(t, appWorld(), { app: false });
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/household-login', { required: true })).status, 409);
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/household-login/password', { password: 'short' })).status, 400);
    await setPassword(app);
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/household-login', { required: true })).status, 200);
    assert.equal((await adminCall(app, 'DELETE', '/v1/groups/grove/household-login/password')).status, 409);
    const view = (await adminCall(app, 'GET', '/v1/groups/grove/household-login')).json();
    assert.deepEqual([view.required, view.passwordSet, view.devices], [true, true, []]);
    assert.doesNotMatch(JSON.stringify(view), new RegExp(PASSWORD));
    const groups = (await adminCall(app, 'GET', '/v1/groups')).json().groups;
    assert.deepEqual(groups.find((group) => group.id === 'grove').householdLogin, { required: true, passwordSet: true, devices: 0 });
    assert.equal((await member(app, 'GET', '/jellypass/household/v1/status')).json().unlocked, false);
  });
});
