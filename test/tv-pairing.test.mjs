// TV pairing on the Samsung app (tv/src/tv-pairing.ts, tv-pairing-screen.ts; docs/tv-addon.md, "Pairing on the Samsung
// app"): the owner run against a fake clock, held answers and fake storage; the fetch wrapper; the screen in a DOM; and
// the login page's server as the add-on and the loader read it. The sources are TypeScript, so they are bundled here
// (esbuild, ES2017 like the add-on) and imported. Every address and secret is synthetic.
//
// Assertion values are strings, numbers and booleans only, never a DOM node: a failed assertion on a linkedom node makes
// the test runner serialise its whole linked node graph, which once grew a run to tens of gigabytes. The fake clock also
// stops a run that keeps scheduling timers (see world().advance).
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import jsQR from 'jsqr';
import { parseHTML } from 'linkedom';
import { makeTempDir } from './support/temp-dir.mjs';

const ROOT = path.join(import.meta.dirname, '..');

/**
 * linkedom keeps no focus: the element focus() was last called on, per document, stands in for `activeElement` while it
 * is in the document, and focus() fires `focusin` as a browser does (as in tv-addon.test.mjs).
 */
const FOCUSED = new WeakMap();
{
  const { HTMLElement, Event } = parseHTML('<html><body></body></html>');
  HTMLElement.prototype.focus = function focus() {
    FOCUSED.set(this.ownerDocument, this);
    this.dispatchEvent(new Event('focusin', { bubbles: true }));
  };
  Object.defineProperty(Object.getPrototypeOf(parseHTML('<html><body></body></html>').document), 'activeElement', {
    configurable: true,
    get() { const el = FOCUSED.get(this); return el && this.documentElement.contains(el) ? el : this.body; },
  });
}
/** The most timers one advance() may run: far more than any test needs, so a loop fails fast instead of eating memory. */
const MOST_TIMER_RUNS = 5000;
const ORIGIN = 'https://media-grove.example.test';
const OTHER = 'https://media-mill.example.test';
const KEY = `jellypass-device:${ORIGIN}`;
const SECRET = `jpd_${'a'.repeat(43)}`;
const SECRET_2 = `jpd_${'b'.repeat(43)}`;
const HANDLE = `jpp_${'c'.repeat(43)}`;
const HANDLE_2 = `jpp_${'d'.repeat(43)}`;
const CREATED = { pairing: HANDLE, code: 'BCDF-GHJK', address: ORIGIN, expiresIn: 600, interval: 5 };
const LOCKED = { required: true, available: true, unlocked: false, device: null, pairing: true };
const UNLOCKED = { required: true, available: true, unlocked: true, device: { label: 'Samsung TV', createdAt: '2026-01-01T00:00:00.000Z', carrier: 'device' }, pairing: true };

let mod;
before(async () => {
  const dir = await makeTempDir(null, 'tv-pairing-');
  const entry = [
    `export * from ${JSON.stringify(path.join(ROOT, 'tv', 'src', 'tv-pairing.ts'))};`,
    `export * from ${JSON.stringify(path.join(ROOT, 'tv', 'src', 'tv-pairing-screen.ts'))};`,
    `export { encodeQr, QUIET_ZONE } from ${JSON.stringify(path.join(ROOT, 'tv', 'src', 'qr.ts'))};`,
    `export { loginServerAddress, reenterLogin } from ${JSON.stringify(path.join(ROOT, 'tv', 'src', 'jellyfin-web.ts'))};`,
    `export { serverOrigin, startLoader } from ${JSON.stringify(path.join(ROOT, 'tv', 'samsung', 'loader.ts'))};`,
  ].join('\n');
  const result = await build({ stdin: { contents: entry, resolveDir: ROOT, loader: 'ts' }, bundle: true, format: 'esm', target: 'es2017', platform: 'browser', write: false });
  const file = path.join(dir, 'tv-pairing.mjs');
  writeFileSync(file, result.outputFiles[0].text);
  mod = await import(pathToFileURL(file).href);
});

/** Lets answered promises run their callbacks. */
const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};

/** A response as fetch gives it: a status, headers and a JSON body (or one that does not parse). */
function response(status, json, headers = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  return {
    status,
    headers: { get: (name) => lower[name.toLowerCase()] ?? null },
    json: () => (json === undefined ? Promise.reject(new SyntaxError('no JSON')) : Promise.resolve(json)),
  };
}

/**
 * A world for one owner: a clock whose timers run only when advanced, a fetch whose every call waits until the test
 * answers it, and storage that can be made to fail.
 */
function world({ stored, storage: storageMode = 'ok' } = {}) {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const calls = [];
  /** Every delay the owner asked for, in milliseconds. */
  const delays = [];
  const items = new Map(stored === undefined ? [] : [[KEY, stored]]);
  let reads = 0;
  const storage = storageMode === 'missing' ? undefined : {
    getItem(key) {
      if (storageMode === 'throws' || (storageMode.startsWith('flaky-') && reads > 0)) throw new Error('storage refused');
      reads += 1;
      return items.has(key) ? items.get(key) : null;
    },
    setItem(key, value) { if (storageMode === 'throws' || storageMode === 'readonly') throw new Error('storage refused'); items.set(key, value); },
    // 'keeps': storage that takes the deletion without an error and keeps the item all the same. 'flaky-keeps' and
    // 'flaky-throws': the first read works, the deletion has no effect or throws, and every read after it throws.
    removeItem(key) { if (storageMode === 'throws' || storageMode === 'readonly' || storageMode === 'flaky-throws') throw new Error('storage refused'); if (storageMode !== 'keeps' && storageMode !== 'flaky-keeps') items.delete(key); },
  };
  const scope = {
    fetch(url, init) {
      return new Promise((resolve, reject) => calls.push({ url, init, resolve, reject, answered: false, sentAt: now }));
    },
    setTimeout(run, ms) { delays.push(ms); const id = nextId++; timers.set(id, { at: now + ms, run }); return id; },
    clearTimeout(id) { timers.delete(id); },
    storage,
  };
  const reentered = [];
  const restarted = [];
  let changes = 0;
  const pairing = new mod.TvPairing({ origin: ORIGIN, scope, changed: () => { changes += 1; }, reenter: () => reentered.push(now), restart: () => restarted.push(now) });
  const w = {
    pairing, calls, items, reentered, restarted, timers, delays,
    get changes() { return changes; },
    get now() { return now; },
    /** The calls the owner still waits for: not answered, and sent less than its 15 s request limit ago. */
    open: () => calls.filter((call) => !call.answered && now - call.sentAt < 15_000),
    /** Answers the only open call, which must be `method path`. */
    async answer(method, pathname, status, json, headers) {
      const open = w.open();
      assert.equal(open.length, 1, `one call open, not ${open.map((call) => call.url).join(', ')}`);
      const call = open[0];
      assert.equal(call.init.method, method);
      assert.equal(call.url, `${ORIGIN}${pathname}`);
      call.answered = true;
      call.resolve(response(status, json, headers));
      await flush();
      return call;
    },
    async fail() {
      const open = w.open();
      assert.equal(open.length, 1);
      open[0].answered = true;
      open[0].reject(new TypeError('Failed to fetch'));
      await flush();
      return open[0];
    },
    /** Moves the clock on, running each timer that falls due, in order. */
    async advance(ms) {
      const until = now + ms;
      for (let runs = 0; ; runs += 1) {
        if (runs >= MOST_TIMER_RUNS) throw new Error(`more than ${MOST_TIMER_RUNS} timers in one advance: a loop`);
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].run();
        await flush();
      }
      now = until;
      await flush();
    },
    view: () => pairing.view,
  };
  return w;
}

/** A world on the household's login page with a code shown (the first claim due in 5 s). */
async function showingCode(options) {
  const w = world(options);
  w.pairing.loginShown(ORIGIN);
  await w.answer('GET', '/jellypass/household/v1/status', 200, LOCKED);
  w.pairing.press();
  await w.answer('POST', '/jellypass/household/v1/pairings', 201, CREATED);
  return w;
}

const claimPath = '/jellypass/household/v1/pairings/claim';

describe('TV pairing on the Samsung app: the owner', () => {
  it('reads the status on reaching the household\'s login page, offers pairing, and shows a code only on OK', async () => {
    const w = world();
    assert.deepEqual(w.view(), { kind: 'hidden' });
    w.pairing.loginShown(ORIGIN);
    const status = await w.answer('GET', '/jellypass/household/v1/status', 200, LOCKED);
    // Read as JSON, without a secret (there is none), with no cookie and no redirect.
    assert.deepEqual(status.init.headers, { Accept: 'application/json' });
    assert.deepEqual([status.init.credentials, status.init.redirect, status.init.referrerPolicy], ['omit', 'error', 'no-referrer']);
    assert.deepEqual(w.view(), { kind: 'offer' });
    await w.advance(60_000);
    assert.equal(w.open().length, 0, 'no code is asked for without OK');
    w.pairing.press();
    assert.deepEqual(w.view(), { kind: 'creating' });
    const created = await w.answer('POST', '/jellypass/household/v1/pairings', 201, CREATED);
    assert.equal(created.init.body, '{}');
    assert.equal(created.init.headers['Content-Type'], 'application/json');
    assert.deepEqual(w.view(), { kind: 'code', code: 'BCDF-GHJK', address: `${ORIGIN}/jellypass/household/pair`, minutes: 10, trouble: false });
  });

  it('claims one request at a time, every interval, and on approval keeps the secret and has the login view list the profiles', async () => {
    const w = await showingCode();
    await w.advance(4999);
    assert.equal(w.open().length, 0, 'not before the interval');
    await w.advance(1);
    const first = await w.answer('POST', claimPath, 200, { status: 'waiting' });
    assert.equal(first.init.body, JSON.stringify({ pairing: HANDLE }));
    assert.equal(first.init.headers['X-JellyPass-Device'], undefined, 'a claim carries no secret');
    await w.advance(4000);
    assert.equal(w.open().length, 0);
    await w.advance(1000);
    // While a claim is open no other is sent, however long it takes.
    await w.advance(10_000);
    assert.equal(w.open().length, 1, 'one claim at a time');
    await w.answer('POST', claimPath, 200, { status: 'paired', deviceSecret: SECRET, device: { label: 'Samsung TV' } });
    assert.deepEqual(w.view(), { kind: 'hidden' });
    assert.equal(w.items.get(KEY), SECRET, 'kept under the exact origin');
    assert.equal(w.pairing.secretFor(ORIGIN), SECRET);
    assert.equal(w.pairing.secretFor(OTHER), undefined, 'never for another origin');
    assert.equal(w.pairing.secretFor(`${ORIGIN}:8443`), undefined);
    assert.equal(w.reentered.length, 1, 'the login view is entered again once');
    await w.advance(700_000);
    assert.equal(w.open().length, 0, 'nothing more is asked');
  });

  it('a code that expires stops being claimed, a late answer for it does nothing, and OK gets a new one', async () => {
    const w = await showingCode();
    for (let i = 0; i < 119; i += 1) {
      await w.advance(5000);
      await w.answer('POST', claimPath, 200, { status: 'waiting' });
    }
    // The last claim is open as the code expires: its answer, even "paired", is late and does nothing.
    await w.advance(5000);
    assert.equal(w.open().length, 0, 'the expiry comes first');
    assert.deepEqual(w.view(), { kind: 'ended', reason: 'expired' });
    const w2 = await showingCode();
    await w2.advance(595_000);
    const late = w2.open();
    assert.equal(late.length, 1);
    await w2.advance(5000);
    assert.deepEqual(w2.view(), { kind: 'ended', reason: 'expired' });
    late[0].answered = true;
    late[0].resolve(response(200, { status: 'paired', deviceSecret: SECRET }));
    await flush();
    assert.deepEqual(w2.view(), { kind: 'ended', reason: 'expired' });
    assert.equal(w2.items.has(KEY), false, 'a late secret is not kept');
    assert.equal(w2.reentered.length, 0);
    w2.pairing.press();
    await w2.answer('POST', '/jellypass/household/v1/pairings', 201, { ...CREATED, pairing: HANDLE_2, code: 'ZXWV-TSRQ' });
    assert.equal(w2.view().code, 'ZXWV-TSRQ');
  });

  it('a 429 on a claim waits as long as it says and keeps the code; a 429 on a new code says how long to wait', async () => {
    const w = await showingCode();
    await w.advance(5000);
    await w.answer('POST', claimPath, 429, { error: 'too_many_requests', retryAfterSeconds: 3 }, { 'Retry-After': '3' });
    assert.equal(w.view().kind, 'code');
    assert.equal(w.view().trouble, false);
    await w.advance(2999);
    assert.equal(w.open().length, 0);
    await w.advance(1);
    // Without the body's seconds, Retry-After.
    await w.answer('POST', claimPath, 429, undefined, { 'Retry-After': '7' });
    await w.advance(6999);
    assert.equal(w.open().length, 0);
    await w.advance(1);
    const again = await w.answer('POST', claimPath, 200, { status: 'waiting' });
    assert.equal(again.init.body, JSON.stringify({ pairing: HANDLE }), 'the same code');

    const limited = world();
    limited.pairing.loginShown(ORIGIN);
    await limited.answer('GET', '/jellypass/household/v1/status', 200, LOCKED);
    limited.pairing.press();
    await limited.answer('POST', '/jellypass/household/v1/pairings', 429, { error: 'too_many_pairings', retryAfterSeconds: 250 }, { 'Retry-After': '250' });
    assert.deepEqual(limited.view(), { kind: 'limited', minutes: 5 });
    await limited.advance(600_000);
    assert.equal(limited.open().length, 0, 'not asked again by itself');
    limited.pairing.press();
    assert.equal(limited.open().length, 1, 'OK asks again');
  });

  it('never asks again sooner than a second, whatever a 429 says: 0, negative, fractional, missing, unreadable or huge', async () => {
    const odd = [
      [{ retryAfterSeconds: 0 }, { 'Retry-After': '0' }, 1000],
      [{ retryAfterSeconds: -30 }, {}, 1000],
      [{ retryAfterSeconds: 0.2 }, {}, 5000],
      [{ retryAfterSeconds: Number.NaN }, { 'Retry-After': 'soon' }, 5000],
      [undefined, {}, 5000],
      [{ retryAfterSeconds: '3' }, { 'Retry-After': '-1' }, 5000],
      [{}, { 'Retry-After': '0' }, 1000],
    ];
    for (const [body, headers, expected] of odd) {
      const w = await showingCode();
      await w.advance(5000);
      await w.answer('POST', claimPath, 429, body, headers);
      assert.equal(w.view().kind, 'code', JSON.stringify(body));
      await w.advance(expected - 1);
      assert.equal(w.open().length, 0, `not before ${expected} ms: ${JSON.stringify(body)} ${JSON.stringify(headers)}`);
      await w.advance(1);
      assert.equal(w.open().length, 1, `then once: ${JSON.stringify(body)}`);
      assert.ok(Math.min(...w.delays) >= 1000, `every wait is at least a second (${Math.min(...w.delays)})`);
    }
    // A huge wait is believed for ten minutes at most (by then the code has expired).
    const huge = await showingCode();
    await huge.advance(5000);
    await huge.answer('POST', claimPath, 429, { retryAfterSeconds: 1e12 });
    assert.equal(huge.delays[huge.delays.length - 1], 600_000);
    // A code whose interval or life cannot be read is not used at all, so it is never polled.
    for (const bad of [{ interval: 0 }, { interval: -5 }, { interval: Number.NaN }, { expiresIn: 0 }, { interval: '5' }]) {
      const w = world();
      w.pairing.loginShown(ORIGIN);
      await w.answer('GET', '/jellypass/household/v1/status', 200, LOCKED);
      w.pairing.press();
      await w.answer('POST', '/jellypass/household/v1/pairings', 201, { ...CREATED, ...bad });
      assert.deepEqual(w.view(), { kind: 'failed' }, JSON.stringify(bad));
      await w.advance(60_000);
      assert.equal(w.open().length, 0, JSON.stringify(bad));
    }
  });

  it('a lost network keeps the code and asks again; a claim that gives no clear answer is no answer', async () => {
    const w = await showingCode();
    await w.advance(5000);
    await w.fail();
    assert.equal(w.view().trouble, true, 'says it cannot reach the server');
    assert.equal(w.view().code, 'BCDF-GHJK');
    await w.advance(5000);
    await w.answer('POST', claimPath, 502, { error: 'bad_gateway' });
    assert.equal(w.view().trouble, true);
    await w.advance(5000);
    await w.answer('POST', claimPath, 200, undefined);
    await w.advance(5000);
    // A request that never answers is given up after 15 s, and asked again.
    await w.advance(15_000);
    assert.equal(w.open().length, 0);
    await w.advance(5000);
    await w.answer('POST', claimPath, 200, { status: 'waiting' });
    assert.equal(w.view().trouble, false);
  });

  it('410 ends the code, a failed save fails it, and 404 (pairing gone) reads the status again', async () => {
    const ended = await showingCode();
    await ended.advance(5000);
    await ended.answer('POST', claimPath, 410, { error: 'pairing_ended' });
    assert.deepEqual(ended.view(), { kind: 'ended', reason: 'ended' });
    await ended.advance(60_000);
    assert.equal(ended.open().length, 0);
    const failed = await showingCode();
    await failed.advance(5000);
    await failed.answer('POST', claimPath, 503, { error: 'not_saved', code: 'not_saved' });
    assert.deepEqual(failed.view(), { kind: 'ended', reason: 'failed' });
    const unreadable = await showingCode();
    await unreadable.advance(5000);
    await unreadable.answer('POST', claimPath, 200, { status: 'paired', deviceSecret: 'jpd_short' });
    assert.deepEqual(unreadable.view(), { kind: 'ended', reason: 'failed' });
    assert.equal(unreadable.items.has(KEY), false);
    const gone = await showingCode();
    await gone.advance(5000);
    await gone.answer('POST', claimPath, 404, { error: 'not_found' });
    assert.deepEqual(gone.view(), { kind: 'hidden' });
    await gone.answer('GET', '/jellypass/household/v1/status', 200, { required: true, available: true, unlocked: false, device: null });
    assert.deepEqual(gone.view(), { kind: 'hidden' }, 'no pairing field: not available, nothing drawn');
  });

  it('Back during a poll stops it: the claim being answered, even "paired", does nothing, and none follows', async () => {
    const w = await showingCode();
    await w.advance(5000);
    const open = w.open();
    assert.equal(open.length, 1);
    assert.equal(w.pairing.back(), true);
    assert.deepEqual(w.view(), { kind: 'offer' });
    open[0].answered = true;
    open[0].resolve(response(200, { status: 'paired', deviceSecret: SECRET }));
    await flush();
    assert.deepEqual(w.view(), { kind: 'offer' });
    assert.equal(w.items.has(KEY), false);
    assert.equal(w.pairing.secretFor(ORIGIN), undefined);
    assert.equal(w.reentered.length, 0);
    await w.advance(700_000);
    assert.equal(w.open().length, 0, 'no claim after Back');
    // Back again puts the screen away, showing Jellyfin's own login page; Back with nothing drawn is not the screen's.
    assert.equal(w.pairing.back(), true);
    assert.deepEqual(w.view(), { kind: 'hidden' });
    assert.equal(w.pairing.back(), false);
  });

  it('Back while a code is asked for drops its late answer', async () => {
    const w = world();
    w.pairing.loginShown(ORIGIN);
    await w.answer('GET', '/jellypass/household/v1/status', 200, LOCKED);
    w.pairing.press();
    const open = w.open();
    w.pairing.back();
    open[0].answered = true;
    open[0].resolve(response(201, CREATED));
    await flush();
    assert.deepEqual(w.view(), { kind: 'offer' });
    await w.advance(60_000);
    assert.equal(w.open().length, 0, 'no claim of a code that was never shown');
  });

  it('a server change, or leaving the login page, stops everything; late answers of the earlier server do nothing', async () => {
    for (const leave of [OTHER, undefined]) {
      const w = await showingCode();
      await w.advance(5000);
      const open = w.open();
      w.pairing.loginShown(leave);
      assert.deepEqual(w.view(), { kind: 'hidden' });
      open[0].answered = true;
      open[0].resolve(response(200, { status: 'paired', deviceSecret: SECRET }));
      await flush();
      assert.deepEqual(w.view(), { kind: 'hidden' });
      assert.equal(w.items.has(KEY), false);
      assert.equal(w.reentered.length, 0);
      await w.advance(700_000);
      assert.equal(w.open().length, 0);
    }
    // A status read held across a server change and back: its answer belongs to the earlier visit and is dropped.
    const w = world({ stored: SECRET });
    w.pairing.loginShown(ORIGIN);
    const held = w.open()[0];
    w.pairing.loginShown(OTHER);
    w.pairing.loginShown(ORIGIN);
    held.answered = true;
    held.resolve(response(200, { ...LOCKED }));
    await flush();
    assert.equal(w.items.get(KEY), SECRET, 'a late "not unlocked" deletes nothing');
    assert.deepEqual(w.view(), { kind: 'hidden' });
    await w.answer('GET', '/jellypass/household/v1/status', 200, UNLOCKED);
    assert.equal(w.items.get(KEY), SECRET);
  });

  it('after a restart, the stored secret is sent to its own origin only, and an unlocked status has the login view list the profiles once', async () => {
    const w = world({ stored: SECRET });
    assert.equal(w.pairing.secretFor(ORIGIN), SECRET);
    w.pairing.loginShown(ORIGIN);
    const status = await w.answer('GET', '/jellypass/household/v1/status', 200, UNLOCKED);
    assert.equal(status.init.headers['X-JellyPass-Device'], SECRET);
    assert.equal(status.url.indexOf(SECRET), -1, 'never in a URL');
    assert.deepEqual(w.view(), { kind: 'hidden' });
    assert.deepEqual(w.reentered.length, 1);
    // A sign-out from a profile comes back to the login page: the profile list was asked for with the secret, so it is not entered again.
    w.pairing.loginShown(undefined);
    w.pairing.listed(SECRET);
    w.pairing.loginShown(ORIGIN);
    await w.answer('GET', '/jellypass/household/v1/status', 200, UNLOCKED);
    assert.equal(w.reentered.length, 1);
    for (const call of w.calls) assert.ok(call.url.startsWith(`${ORIGIN}/`), call.url);
  });

  it('deletes the secret only on a definite "not unlocked" for the secret it sent; anything unclear keeps it and asks again later', async () => {
    const unclear = [
      ['no network', (w) => w.fail()],
      ['a 500', (w) => w.answer('GET', '/jellypass/household/v1/status', 500, { error: 'x' })],
      ['a 503', (w) => w.answer('GET', '/jellypass/household/v1/status', 503, { error: 'household_sign_in_unavailable' }, { 'Retry-After': '5' })],
      ['a 401', (w) => w.answer('GET', '/jellypass/household/v1/status', 401, { error: 'x' })],
      ['not JSON', (w) => w.answer('GET', '/jellypass/household/v1/status', 200, undefined)],
      ['no unlocked field', (w) => w.answer('GET', '/jellypass/household/v1/status', 200, { required: true })],
      ['unlocked not a boolean', (w) => w.answer('GET', '/jellypass/household/v1/status', 200, { required: true, unlocked: 'false' })],
      ['an array', (w) => w.answer('GET', '/jellypass/household/v1/status', 200, [false])],
      ['a timeout', async (w) => { await w.advance(15_000); }],
    ];
    for (const [why, run] of unclear) {
      const w = world({ stored: SECRET });
      w.pairing.loginShown(ORIGIN);
      await run(w);
      assert.equal(w.items.get(KEY), SECRET, why);
      assert.equal(w.pairing.secretFor(ORIGIN), SECRET, why);
      assert.deepEqual(w.view(), { kind: 'hidden' }, why);
      // Asked again after 15 s, then 30 s.
      await w.advance(15_000);
      assert.equal(w.open().length, 1, `${why}: asked again`);
      await w.answer('GET', '/jellypass/household/v1/status', 200, LOCKED);
      assert.equal(w.items.has(KEY), false, `${why}: then a definite answer deletes it`);
      assert.deepEqual(w.view(), { kind: 'offer' }, why);
    }
    // A server without household sign-in (404) is not asked again, and keeps the secret.
    const old = world({ stored: SECRET });
    old.pairing.loginShown(ORIGIN);
    await old.answer('GET', '/jellypass/household/v1/status', 404, { error: 'not_found' });
    await old.advance(600_000);
    assert.equal(old.open().length, 0);
    assert.equal(old.items.get(KEY), SECRET);
  });

  it('a household with household sign-in off, or without pairing, sees nothing; one waiting for its startup write is asked again', async () => {
    for (const status of [
      { required: false, available: false, unlocked: false, device: null },
      { required: true, available: true, unlocked: false, device: null },
    ]) {
      const w = world();
      w.pairing.loginShown(ORIGIN);
      await w.answer('GET', '/jellypass/household/v1/status', 200, status);
      assert.deepEqual(w.view(), { kind: 'hidden' });
      assert.equal(w.changes, 0, 'nothing drawn at all');
      await w.advance(600_000);
      assert.equal(w.open().length, 0);
    }
    const waiting = world();
    waiting.pairing.loginShown(ORIGIN);
    await waiting.answer('GET', '/jellypass/household/v1/status', 200, { ...LOCKED, pairing: false });
    assert.deepEqual(waiting.view(), { kind: 'hidden' });
    await waiting.advance(15_000);
    await waiting.answer('GET', '/jellypass/household/v1/status', 200, LOCKED);
    assert.deepEqual(waiting.view(), { kind: 'offer' });
  });

  it('keeps the secret in memory for this run when storage fails, and reads none from storage that refuses', async () => {
    for (const mode of ['throws', 'readonly', 'missing']) {
      const w = await showingCode({ storage: mode });
      await w.advance(5000);
      await w.answer('POST', claimPath, 200, { status: 'paired', deviceSecret: SECRET_2 });
      assert.equal(w.pairing.secretFor(ORIGIN), SECRET_2, mode);
      assert.equal(w.items.has(KEY), false, mode);
      assert.equal(w.reentered.length, 1, mode);
    }
    // A stored value that is not a secret is none.
    const odd = world({ stored: 'jpd_not-a-secret' });
    assert.equal(odd.pairing.secretFor(ORIGIN), undefined);
  });

  it('refuses a new code for another address, or one that cannot be read', async () => {
    for (const [why, body] of [
      ['another address', { ...CREATED, address: OTHER }],
      ['the address with a path', { ...CREATED, address: `${ORIGIN}/` }],
      ['a short handle', { ...CREATED, pairing: 'jpp_x' }],
      ['a code with a vowel', { ...CREATED, code: 'BCDF-GHJA' }],
      ['no interval', { ...CREATED, interval: undefined }],
      ['a fractional interval', { ...CREATED, interval: 0.5 }],
    ]) {
      const w = world();
      w.pairing.loginShown(ORIGIN);
      await w.answer('GET', '/jellypass/household/v1/status', 200, LOCKED);
      w.pairing.press();
      await w.answer('POST', '/jellypass/household/v1/pairings', 201, body);
      assert.deepEqual(w.view(), { kind: 'failed' }, why);
      await w.advance(60_000);
      assert.equal(w.open().length, 0, why);
    }
  });
});

describe('TV pairing on the Samsung app: signed out in the admin site while in use', () => {
  const STATUS = '/jellypass/household/v1/status';
  /** A world signed in to the household (Home), with a secret kept unless `stored` says otherwise. */
  const signedIn = (options = {}) => {
    const w = world({ stored: SECRET, ...options });
    w.pairing.where(undefined, ORIGIN);
    return w;
  };
  /** Answers the open status read as the server would for the secret it carries: unlocked only for `live`. */
  const answerFor = (w, live) => {
    const open = w.open();
    assert.equal(open.length, 1);
    return w.answer('GET', STATUS, 200, open[0].init.headers['X-JellyPass-Device'] === live ? UNLOCKED : LOCKED);
  };

  it('reads the status about once a minute with the secret, one read at a time, and goes on while the TV is unlocked', async () => {
    const w = signedIn();
    await w.advance(59_999);
    assert.equal(w.calls.length, 0, 'nothing in the first minute');
    await w.advance(1);
    assert.equal(w.open().length, 1);
    const call = await answerFor(w, SECRET);
    assert.equal(call.init.headers['X-JellyPass-Device'], SECRET);
    assert.equal(call.init.credentials, 'omit');
    assert.equal(call.url.indexOf(SECRET), -1, 'never in a URL');
    // A read that takes long is never joined by another; one with no answer is dropped after 15 s, and the next is a minute on.
    await w.advance(60_000);
    assert.equal(w.open().length, 1);
    await w.advance(14_999);
    assert.equal(w.calls.length, 2, 'one read at a time');
    await w.advance(1 + 60_000);
    assert.equal(w.calls.length, 3);
    await answerFor(w, SECRET);
    for (let minute = 0; minute < 10; minute += 1) {
      await w.advance(60_000);
      await answerFor(w, SECRET);
    }
    assert.equal(w.calls.length, 13);
    const sent = w.calls.map((each) => each.sentAt);
    for (let i = 1; i < sent.length; i += 1) assert.ok(sent[i] - sent[i - 1] >= 60_000, `reads ${sent[i - 1]} and ${sent[i]}`);
    assert.ok(Math.min(...w.delays) >= 1000);
    assert.equal(w.items.get(KEY), SECRET);
    assert.equal(w.restarted.length, 0);
    assert.deepEqual(w.view(), { kind: 'hidden' });
  });

  it('on the definite answer for the secret it sent, deletes it and starts Jellyfin web again once; then nothing more is asked', async () => {
    const w = signedIn();
    await w.advance(60_000);
    await answerFor(w, SECRET_2);
    assert.equal(w.items.has(KEY), false, 'deleted');
    assert.equal(w.pairing.secretFor(ORIGIN), undefined);
    assert.deepEqual(w.restarted, [60_000]);
    await w.advance(30 * 60_000);
    assert.equal(w.calls.length, 1, 'no secret: nothing is read');
    // Still on Home (the restart has not happened yet, or did not work): no second restart.
    w.pairing.where(undefined, OTHER);
    w.pairing.where(undefined, ORIGIN);
    await w.advance(30 * 60_000);
    assert.equal(w.calls.length, 1);
    assert.equal(w.restarted.length, 1);
  });

  it('changes nothing on any unclear answer, and reads again a minute later', async () => {
    const unclear = [
      ['no network', (w) => w.fail()],
      ['a 500', (w) => w.answer('GET', STATUS, 500, { error: 'x' })],
      ['a 503', (w) => w.answer('GET', STATUS, 503, { error: 'household_sign_in_unavailable' }, { 'Retry-After': '5' })],
      ['a 429 saying 0', (w) => w.answer('GET', STATUS, 429, { error: 'too_many', retryAfterSeconds: 0 }, { 'Retry-After': '0' })],
      ['a 404', (w) => w.answer('GET', STATUS, 404, { error: 'not_found' })],
      ['a 401', (w) => w.answer('GET', STATUS, 401, { error: 'household_sign_in_required' })],
      ['not JSON', (w) => w.answer('GET', STATUS, 200, undefined)],
      ['no unlocked field', (w) => w.answer('GET', STATUS, 200, { required: true })],
      ['a string for unlocked', (w) => w.answer('GET', STATUS, 200, { required: true, unlocked: 'false' })],
      ['an array', (w) => w.answer('GET', STATUS, 200, [LOCKED])],
      ['a timeout', (w) => w.advance(15_000)],
    ];
    for (const [why, act] of unclear) {
      const w = signedIn();
      await w.advance(60_000);
      await act(w);
      assert.equal(w.items.get(KEY), SECRET, why);
      assert.equal(w.pairing.secretFor(ORIGIN), SECRET, why);
      assert.equal(w.restarted.length, 0, why);
      const reads = w.calls.length;
      await w.advance(60_000);
      assert.equal(w.calls.length, reads + 1, `${why}: read again a minute later`);
      assert.ok(Math.min(...w.delays) >= 1000, why);
    }
  });

  it('does nothing with an answer held across a server change, the login page or a new pairing', async () => {
    // A server change.
    const changed = signedIn();
    await changed.advance(60_000);
    changed.pairing.where(undefined, OTHER);
    await changed.answer('GET', STATUS, 200, LOCKED);
    assert.equal(changed.items.get(KEY), SECRET);
    assert.equal(changed.restarted.length, 0);
    await changed.advance(30 * 60_000);
    assert.equal(changed.calls.length, 1, 'on another server nothing is asked');
    // Back on this server: a new read a minute on, which may act.
    changed.pairing.where(undefined, ORIGIN);
    await changed.advance(60_000);
    await changed.answer('GET', STATUS, 200, LOCKED);
    assert.equal(changed.restarted.length, 1);

    // The login page: its own status read decides there; the held one does nothing.
    const login = signedIn();
    await login.advance(60_000);
    login.pairing.where(ORIGIN, undefined);
    const [held, own] = login.calls;
    held.answered = true;
    held.resolve(response(200, LOCKED));
    await flush();
    assert.equal(login.items.get(KEY), SECRET);
    assert.equal(login.restarted.length, 0);
    own.answered = true;
    own.resolve(response(200, LOCKED));
    await flush();
    assert.equal(login.items.has(KEY), false, 'the login page\'s own read deletes it');
    assert.deepEqual(login.view(), { kind: 'offer' });
    assert.equal(login.restarted.length, 0, 'never restarted from the login page');

    // A new pairing while the read is held: the old answer touches neither the new secret nor the page.
    const paired = signedIn();
    await paired.advance(60_000);
    const old = paired.calls[0];
    paired.pairing.where(ORIGIN, undefined);
    const loginRead = paired.calls[1];
    loginRead.answered = true;
    loginRead.resolve(response(200, LOCKED));
    await flush();
    // The old read is still held: mark it so the next calls are answered one by one.
    old.answered = true;
    paired.pairing.press();
    await paired.answer('POST', '/jellypass/household/v1/pairings', 201, CREATED);
    await paired.advance(5000);
    await paired.answer('POST', claimPath, 200, { status: 'paired', deviceSecret: SECRET_2, device: UNLOCKED.device });
    // Back on Home with the new secret: the old read's definite answer arrives now.
    paired.pairing.where(undefined, ORIGIN);
    old.resolve(response(200, LOCKED));
    await flush();
    assert.equal(paired.items.get(KEY), SECRET_2);
    assert.equal(paired.restarted.length, 0);
    await paired.advance(60_000);
    const next = await answerFor(paired, SECRET_2);
    assert.equal(next.init.headers['X-JellyPass-Device'], SECRET_2);
    assert.equal(paired.restarted.length, 0);
  });

  it('asks nothing without a secret, on another server, signed in nowhere, or when storage cannot be read', async () => {
    const cases = [
      ['no secret', world(), [undefined, ORIGIN]],
      ['another server', world({ stored: SECRET }), [undefined, OTHER]],
      ['signed in nowhere', world({ stored: SECRET }), [undefined, undefined]],
      ['another server\'s login page', world({ stored: SECRET }), [OTHER, ORIGIN]],
      ['storage that throws', world({ stored: SECRET, storage: 'throws' }), [undefined, ORIGIN]],
    ];
    for (const [why, w, [login, connected]] of cases) {
      w.pairing.where(login, connected);
      await w.advance(60 * 60_000);
      assert.equal(w.calls.length, 0, why);
      assert.equal(w.restarted.length, 0, why);
    }
  });

  it('never restarts when storage refuses the deletion (the next start would read the secret again), and asks nothing more', async () => {
    // ('flaky-…': the deletion is not confirmed because the read back throws; after a start storage may read again.)
    for (const mode of ['readonly', 'keeps', 'flaky-keeps', 'flaky-throws']) {
      const w = signedIn({ storage: mode });
      await w.advance(60_000);
      await w.answer('GET', STATUS, 200, LOCKED);
      assert.equal(w.pairing.secretFor(ORIGIN), undefined, `${mode}: gone from memory`);
      assert.equal(w.restarted.length, 0, mode);
      await w.advance(60 * 60_000);
      assert.equal(w.calls.length, 1, mode);
    }
    // A secret kept in memory only (no storage) is gone for good: restarted.
    const memory = world({ storage: 'missing' });
    memory.pairing.loginShown(ORIGIN);
    await memory.answer('GET', STATUS, 200, LOCKED);
    memory.pairing.press();
    await memory.answer('POST', '/jellypass/household/v1/pairings', 201, CREATED);
    await memory.advance(5000);
    await memory.answer('POST', claimPath, 200, { status: 'paired', deviceSecret: SECRET, device: UNLOCKED.device });
    memory.pairing.where(undefined, ORIGIN);
    await memory.advance(60_000);
    await memory.answer('GET', STATUS, 200, LOCKED);
    assert.equal(memory.restarted.length, 1);
  });
});

describe('TV pairing on the Samsung app: the fetch wrapper', () => {
  const wrapped = (secret) => {
    const seen = [];
    const listed = [];
    const fetch = mod.withDevice((input, init) => { seen.push({ input, init }); return Promise.resolve('answer'); }, {
      secretFor: (origin) => (origin === ORIGIN && secret !== null ? secret : undefined),
      listed: (value) => listed.push(value),
    });
    return { fetch, seen, listed };
  };

  it('adds the secret to exactly the profile list and a profile\'s sign-in on its own origin, with no cookie or redirect, keeping the rest', async () => {
    const { fetch, seen, listed } = wrapped(SECRET);
    const signIn = { method: 'POST', headers: { Authorization: 'MediaBrowser Client="Jellyfin for Tizen"', 'Content-Type': 'application/json', accept: 'application/json' }, body: '{"Username":"Ann","Pw":""}', credentials: 'same-origin' };
    assert.equal(await fetch(`${ORIGIN}/Users/AuthenticateByName`, signIn), 'answer');
    await fetch(`${ORIGIN}/users/public`, { method: 'GET', headers: { accept: 'application/json' }, credentials: 'same-origin' });
    await fetch(`${ORIGIN}/Users/Public`);
    const [a, b, c] = seen;
    assert.equal(a.init.headers.get('X-JellyPass-Device'), SECRET);
    assert.equal(a.init.headers.get('Authorization'), signIn.headers.Authorization);
    assert.equal(a.init.headers.get('Content-Type'), 'application/json');
    assert.deepEqual([a.init.method, a.init.body, a.init.credentials, a.init.redirect], ['POST', signIn.body, 'omit', 'error']);
    assert.equal(signIn.headers['X-JellyPass-Device'], undefined, 'the caller\'s headers are not changed');
    assert.equal(b.init.headers.get('X-JellyPass-Device'), SECRET);
    assert.equal(c.init.headers.get('X-JellyPass-Device'), SECRET);
    assert.equal(a.input, `${ORIGIN}/Users/AuthenticateByName`, 'the URL is as it was');
    assert.deepEqual(listed, [SECRET, SECRET], 'the profile list was asked for with it');
  });

  it('leaves every other call untouched: another origin, path, method, a query, a Request, and when there is no secret', async () => {
    const { fetch, seen, listed } = wrapped(SECRET);
    const init = { method: 'GET', headers: { accept: 'application/json' } };
    const cases = [
      [`${OTHER}/Users/Public`, init],
      [`http://media-grove.example.test/Users/Public`, init],
      [`${ORIGIN}:8443/Users/Public`, init],
      [`${ORIGIN}/Users/Public?IsHidden=false`, init],
      [`${ORIGIN}/Users/Public/x`, init],
      [`${ORIGIN}/Users/Me`, init],
      [`${ORIGIN}/Users/AuthenticateByName`, init],
      [`${ORIGIN}/Users/Public`, { method: 'POST' }],
      [`${ORIGIN}/jellypass/app/v1/me`, init],
      [`${ORIGIN}/web/Users/Public`, init],
      ['not a url', init],
    ];
    for (const [input, given] of cases) {
      await fetch(input, given);
      const last = seen[seen.length - 1];
      assert.equal(last.init, given, input);
      assert.equal(last.input, input);
    }
    const request = { url: `${ORIGIN}/Users/Public` };
    await fetch(request, undefined);
    assert.equal(seen[seen.length - 1].init, undefined);
    const none = wrapped(null);
    await none.fetch(`${ORIGIN}/Users/Public`, init);
    assert.equal(none.seen[0].init, init);
    assert.deepEqual([...listed, ...none.listed], []);
  });
});

/**
 * What jsQR (an independent decoder, a dev dependency) reads from `dark` (rows of booleans, quiet zone included or not:
 * `quiet` modules of white are added around it), drawn at `scale` pixels a module: its text and version, or null.
 */
function decode(dark, { quiet = 4, scale = 3 } = {}) {
  const n = dark.length + 2 * quiet;
  const side = n * scale;
  const data = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let y = 0; y < dark.length; y += 1) {
    for (let x = 0; x < dark.length; x += 1) {
      if (!dark[y][x]) continue;
      for (let dy = 0; dy < scale; dy += 1) {
        for (let dx = 0; dx < scale; dx += 1) {
          const at = (((y + quiet) * scale + dy) * side + (x + quiet) * scale + dx) * 4;
          data[at] = 0;
          data[at + 1] = 0;
          data[at + 2] = 0;
        }
      }
    }
  }
  const found = jsQR(data, side, side, { inversionAttempts: 'dontInvert' });
  return found ? { text: found.data, version: found.version } : null;
}

/**
 * The drawn QR code read back from the screen's SVG, as the numbers in its attributes (never a node in an assertion):
 * its size, viewBox, the white square's size, and the dark modules (from the path's runs) as rows including the quiet
 * zone; `outside` counts dark modules drawn in the quiet zone.
 */
function drawnQr(root) {
  const svg = root.querySelector('svg');
  if (!svg) return null;
  const modules = Number(/^0 0 (\d+) \1$/.exec(svg.getAttribute('viewBox'))?.[1]);
  const rect = svg.querySelector('rect');
  const dark = [];
  for (let y = 0; y < modules; y += 1) dark.push(new Array(modules).fill(false));
  let outside = 0;
  const d = svg.querySelector('path').getAttribute('d');
  const runs = d.match(/M\d+ \d+h\d+v1h-\d+z/g) ?? [];
  assert.equal(runs.join(''), d, 'the path is runs only');
  for (const run of runs) {
    const [, x, y, length] = /^M(\d+) (\d+)h(\d+)/.exec(run).map(Number);
    for (let i = 0; i < length; i += 1) {
      if (x + i < 4 || y < 4 || x + i >= modules - 4 || y >= modules - 4) outside += 1;
      dark[y][x + i] = true;
    }
  }
  return {
    width: svg.getAttribute('width'), height: svg.getAttribute('height'), modules, outside,
    white: [rect.getAttribute('width'), rect.getAttribute('height'), rect.getAttribute('fill')].join(' '),
    dark: svg.querySelector('path').getAttribute('fill'), crisp: svg.getAttribute('shape-rendering'),
    role: svg.getAttribute('role'), label: svg.getAttribute('aria-label'),
    rows: dark,
  };
}

describe('TV pairing on the Samsung app: the QR encoder', () => {
  it('makes what an independent decoder reads back exactly, in every version and with every mask, at level M', () => {
    let checked = 0;
    const versions = new Set();
    for (let length = 1; length <= 2331; length += length < 400 ? 3 : 97) {
      const text = `https://${'h'.repeat(Math.max(1, length - 45))}/jellypass/household/pair#BCDF-GHJK`.slice(0, Math.max(length, 1));
      for (const mask of [undefined, 0, 1, 2, 3, 4, 5, 6, 7]) {
        if (mask !== undefined && length > 400 && mask % 3) continue;
        const symbol = mod.encodeQr(text, mask);
        const read = decode(symbol.dark, { scale: symbol.size > 100 ? 2 : 3 });
        assert.equal(read?.text, text, `length ${text.length}, mask ${mask}`);
        assert.equal(read.version, symbol.version);
        assert.equal(symbol.size, symbol.version * 4 + 17);
        if (mask !== undefined) assert.equal(symbol.mask, mask);
        versions.add(symbol.version);
        checked += 1;
      }
    }
    assert.ok(versions.size >= 30, `versions ${[...versions].join(',')}`);
    assert.ok(checked > 1000);
    // The capacity at level M: 14 bytes in version 1, 2331 in version 40, nothing beyond.
    assert.equal(mod.encodeQr('x'.repeat(14)).version, 1);
    assert.equal(mod.encodeQr('x'.repeat(15)).version, 2);
    assert.equal(mod.encodeQr('x'.repeat(2331)).version, 40);
    assert.equal(mod.encodeQr('x'.repeat(2332)), undefined);
  });

  it('encodes text as UTF-8, and chooses the same mask for the same text', () => {
    for (const text of ['https://example.test/pair#BCDF-GHJK', 'caf\u00e9 \u2603 \ud83d\udcfa', '']) {
      const symbol = mod.encodeQr(text);
      assert.equal(decode(symbol.dark)?.text, text, text);
      assert.equal(mod.encodeQr(text).mask, symbol.mask);
    }
  });

  it('holds the longest household address with its code in version 13 or less', () => {
    const host = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(53), 'example'].join('.');
    assert.equal(host.length, 253);
    const link = `https://${host}/jellypass/household/pair#BCDF-GHJK`;
    const symbol = mod.encodeQr(link);
    assert.ok(symbol.version <= 13, String(symbol.version));
    assert.equal(decode(symbol.dark)?.text, link);
  });
});

describe('TV pairing on the Samsung app: the screen', () => {
  function page() {
    const { document, window } = parseHTML('<!DOCTYPE html><html class="layout-tv"><head></head><body><div id="loginPage"><input id="txtManualName"></div></body></html>');
    const w = world();
    const screen = new mod.TvPairingScreen(document, w.pairing);
    const root = () => document.querySelector('[data-jellypass-tv-pairing]');
    return {
      document, window, w, screen, root,
      /** Whether nothing of the screen is in the page. */
      gone: () => root() === null,
      /** Whether `element` has the focus (a boolean, never the node, in an assertion). */
      focused: (element) => element !== null && document.activeElement === element,
    };
  }
  const key = (window, keyCode) => {
    const event = new window.Event('keydown', { cancelable: true, bubbles: true });
    Object.defineProperty(event, 'keyCode', { value: keyCode });
    return event;
  };

  it('draws the offer with one focused button in Jellyfin web\'s look, then the code, and nothing once hidden', async () => {
    const p = page();
    p.screen.update();
    assert.equal(p.gone(), true);
    p.w.pairing.loginShown(ORIGIN);
    await p.w.answer('GET', '/jellypass/household/v1/status', 200, LOCKED);
    p.screen.update();
    const root = p.root();
    assert.equal(root.getAttribute('data-jellypass-tv-pairing'), 'offer');
    assert.ok(root.classList.contains('focuscontainer'));
    const buttons = root.querySelectorAll('button');
    assert.equal(buttons.length, 1);
    assert.equal(buttons[0].className, 'emby-button raised button-submit show-focus jellypass-tv-title-button jellypass-tv-pairing-button');
    assert.equal(buttons[0].textContent, 'Show a code');
    assert.equal(p.focused(buttons[0]), true, 'the button is focused');
    buttons[0].dispatchEvent(new p.window.Event('click'));
    assert.deepEqual(p.w.view(), { kind: 'creating' });
    await p.w.answer('POST', '/jellypass/household/v1/pairings', 201, CREATED);
    p.screen.update();
    assert.equal(p.root().getAttribute('data-jellypass-tv-pairing'), 'code');
    const text = p.root().textContent;
    assert.ok(text.includes('BCDF-GHJK'));
    assert.ok(text.includes(`${ORIGIN}/jellypass/household/pair`));
    // It may wrap after the path's slashes only (strings and counts compared, never nodes).
    const address = p.root().querySelector('.jellypass-tv-pairing-address');
    assert.equal(address.textContent, `${ORIGIN}/jellypass/household/pair`);
    assert.equal(address.querySelectorAll('wbr').length, 2);
    assert.ok(text.includes('Waiting for approval'));
    assert.equal(text.indexOf(HANDLE), -1, 'the handle is never shown');
    assert.equal(p.focused(p.root().querySelector('[tabindex]')), true, 'focus stays on the screen');
    // Jellyfin web's login page focusing its own form underneath: focus comes back.
    p.document.getElementById('txtManualName').focus();
    p.screen.focusIn({ target: p.document.getElementById('txtManualName') });
    assert.equal(p.focused(p.root().querySelector('[tabindex]')), true, 'focus comes back');
    // Jellyfin web focusing the screen's own box (a pointer over it), with a button on the screen: back to the button.
    p.w.pairing.back();
    p.screen.update();
    const offerButton = p.root().querySelector('button');
    p.root().querySelector('[tabindex]').focus();
    p.screen.focusIn({ target: p.root().querySelector('[tabindex]') });
    assert.equal(p.focused(offerButton), true, 'the box gives the focus back to the button');
    p.w.pairing.loginShown(undefined);
    p.screen.update();
    assert.equal(p.gone(), true);
  });

  it('takes Back and the arrows while it is up (preventing Jellyfin web\'s handling), and nothing while it is not', async () => {
    const p = page();
    p.w.pairing.loginShown(ORIGIN);
    await p.w.answer('GET', '/jellypass/household/v1/status', 200, LOCKED);
    p.w.pairing.press();
    await p.w.answer('POST', '/jellypass/household/v1/pairings', 201, CREATED);
    p.screen.update();
    const arrow = key(p.window, 40);
    p.screen.keyDown(arrow);
    assert.equal(arrow.defaultPrevented, true);
    const enter = key(p.window, 13);
    p.screen.keyDown(enter);
    assert.equal(enter.defaultPrevented, false, 'OK is the button\'s own click');
    const back = key(p.window, 10009);
    p.screen.keyDown(back);
    assert.equal(back.defaultPrevented, true);
    assert.deepEqual(p.w.view(), { kind: 'offer' });
    p.screen.update();
    p.screen.keyDown(key(p.window, 27));
    assert.deepEqual(p.w.view(), { kind: 'hidden' });
    p.screen.update();
    assert.equal(p.gone(), true);
    const after = key(p.window, 10009);
    p.screen.keyDown(after);
    assert.equal(after.defaultPrevented, false, 'Back is Jellyfin web\'s again');
  });

  it('says plainly what happened, with OK for a new code', async () => {
    const p = page();
    p.w.pairing.loginShown(ORIGIN);
    await p.w.answer('GET', '/jellypass/household/v1/status', 200, LOCKED);
    p.w.pairing.press();
    await p.w.answer('POST', '/jellypass/household/v1/pairings', 429, { retryAfterSeconds: 60 });
    p.screen.update();
    assert.ok(p.root().textContent.includes('Try again in about 1 minute.'));
    assert.equal(p.root().querySelector('button').textContent, 'Try again');
  });
});

describe('TV pairing on the Samsung app: the QR code', () => {
  const LINK = `${ORIGIN}/jellypass/household/pair#BCDF-GHJK`;
  function page(screen = { innerWidth: 1280, innerHeight: 720, devicePixelRatio: 1 }) {
    const { document, window } = parseHTML('<!DOCTYPE html><html class="layout-tv"><head></head><body></body></html>');
    Object.assign(window, screen);
    const w = world();
    const screenView = new mod.TvPairingScreen(document, w.pairing);
    const root = () => document.querySelector('[data-jellypass-tv-pairing]');
    return { document, window, w, screen: screenView, root, svgs: () => document.querySelectorAll('svg').length };
  }
  async function coded(p, created = CREATED) {
    p.w.pairing.loginShown(ORIGIN);
    await p.w.answer('GET', '/jellypass/household/v1/status', 200, LOCKED);
    p.w.pairing.press();
    await p.w.answer('POST', '/jellypass/household/v1/pairings', 201, created);
    p.screen.update();
  }

  it('draws beside the code a QR code of the approval page\'s address with the code after #, read back exactly by an independent decoder', async () => {
    const p = page();
    await coded(p);
    const qr = drawnQr(p.root());
    assert.equal(decode(qr.rows, { quiet: 0 })?.text, LINK);
    assert.equal(qr.outside, 0, 'the quiet zone is white');
    assert.equal(qr.white, `${qr.modules} ${qr.modules} #fff`, 'white under every module and the quiet zone');
    assert.equal(qr.dark, '#000');
    assert.equal(qr.crisp, 'crispEdges');
    assert.equal(qr.role, 'img');
    assert.equal(qr.label, `QR code. It opens ${ORIGIN}/jellypass/household/pair with the code B C D F - G H J K filled in.`);
    const text = p.root().textContent;
    assert.equal(text.indexOf(HANDLE), -1, 'never the handle');
    assert.ok(!p.root().querySelector('svg').getAttribute('aria-label').includes(HANDLE));
    assert.ok(text.includes('Scan with a phone camera'));
    assert.ok(text.includes('Or, on a phone or computer, open'));
    assert.equal(p.root().querySelector('.jellypass-tv-pairing-address').textContent, `${ORIGIN}/jellypass/household/pair`, 'the address stays as text');
    assert.equal(p.root().querySelector('.jellypass-tv-pairing-code').textContent, 'BCDF-GHJK', 'the code stays as text');
    assert.ok(p.root().classList.contains('jellypass-tv-pairing-with-qr'));
    assert.equal(p.svgs(), 1);
  });

  it('takes the most whole screen pixels per module that fit half the height and a third of the width, at 720p and 1080p', async () => {
    const symbol = mod.encodeQr(LINK);
    const modules = symbol.size + 8;
    for (const [screen, pixels] of [
      [{ innerWidth: 1280, innerHeight: 720, devicePixelRatio: 1 }, Math.floor(360 / modules)],
      [{ innerWidth: 1920, innerHeight: 1080, devicePixelRatio: 1 }, Math.floor(540 / modules)],
      [{ innerWidth: 1280, innerHeight: 720, devicePixelRatio: 1.5 }, Math.floor(540 / modules)],
      [{ innerWidth: 960, innerHeight: 1080, devicePixelRatio: 1 }, Math.floor(307.2 / modules)],
      // None given (linkedom's window is shared by its documents, so each is set): 1280 by 720 at one pixel per pixel.
      [{ innerWidth: undefined, innerHeight: undefined, devicePixelRatio: undefined }, Math.floor(360 / modules)],
    ]) {
      const p = page(screen);
      await coded(p);
      const qr = drawnQr(p.root());
      const ratio = screen.devicePixelRatio ?? 1;
      assert.equal(qr.modules, modules);
      assert.equal(qr.width, String((pixels * modules) / ratio), JSON.stringify(screen));
      assert.equal(qr.height, qr.width);
      assert.ok(pixels >= 2);
      // Each module is a whole number of screen pixels.
      assert.equal((Number(qr.width) * ratio) % modules, 0);
    }
  });

  it('keeps the longest household address: the QR code still fits at 720p, and the address is drawn smaller', async () => {
    const host = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(53), 'example'].join('.');
    const origin = `https://${host}`;
    const { document, window } = parseHTML('<!DOCTYPE html><html class="layout-tv"><head></head><body></body></html>');
    Object.assign(window, { innerWidth: 1280, innerHeight: 720, devicePixelRatio: 1 });
    // A view as the owner makes it for that address (the screen draws views; the owner is tested above).
    const pairing = { view: { kind: 'code', code: 'BCDF-GHJK', address: `${origin}/jellypass/household/pair`, minutes: 10, trouble: false }, press() {}, back() {} };
    new mod.TvPairingScreen(document, pairing).update();
    const root = document.querySelector('[data-jellypass-tv-pairing]');
    const qr = drawnQr(root);
    assert.equal(decode(qr.rows, { quiet: 0 })?.text, `${origin}/jellypass/household/pair#BCDF-GHJK`);
    assert.ok(Number(qr.width) <= 360);
    assert.ok(root.querySelector('.jellypass-tv-pairing-address').classList.contains('jellypass-tv-pairing-address-long'));
  });

  it('works as before, text only, where no QR code can be drawn: a screen too small for it, or no SVG', async () => {
    const small = page({ innerWidth: 160, innerHeight: 90, devicePixelRatio: 1 });
    await coded(small);
    assert.equal(small.svgs(), 0);
    assert.ok(small.root().textContent.includes('On a phone or computer, open'));
    assert.ok(!small.root().textContent.includes('Scan'));
    assert.equal(small.root().querySelector('.jellypass-tv-pairing-code').textContent, 'BCDF-GHJK');
    assert.ok(!small.root().classList.contains('jellypass-tv-pairing-with-qr'));
    const noSvg = page();
    noSvg.document.createElementNS = () => { throw new Error('no SVG'); };
    await coded(noSvg);
    assert.equal(noSvg.root().getAttribute('data-jellypass-tv-pairing'), 'code');
    assert.ok(noSvg.root().textContent.includes('On a phone or computer, open'));
    assert.equal(noSvg.root().querySelector('.jellypass-tv-pairing-address').textContent, `${ORIGIN}/jellypass/household/pair`);
  });

  it('goes with its code: Back, expiry, an ended code, a server change; a new code\'s QR code is the new one, never the older', async () => {
    const p = page();
    await coded(p);
    assert.equal(p.svgs(), 1);
    // A claim with no answer: the code stays, and so does its QR code.
    await p.w.advance(5000);
    await p.w.fail();
    p.screen.update();
    assert.equal(p.root().textContent.includes('Still trying'), true);
    assert.equal(decode(drawnQr(p.root()).rows, { quiet: 0 })?.text, LINK);
    assert.equal(p.svgs(), 1);
    p.w.pairing.back();
    p.screen.update();
    assert.deepEqual([p.root().getAttribute('data-jellypass-tv-pairing'), p.svgs()], ['offer', 0], 'Back');
    p.w.pairing.press();
    await p.w.answer('POST', '/jellypass/household/v1/pairings', 201, { ...CREATED, pairing: HANDLE_2, code: 'LMNP-QRST' });
    p.screen.update();
    assert.equal(p.svgs(), 1);
    assert.equal(decode(drawnQr(p.root()).rows, { quiet: 0 })?.text, `${ORIGIN}/jellypass/household/pair#LMNP-QRST`, 'the new code');
    await p.w.advance(5000);
    await p.w.answer('POST', claimPath, 410, { error: 'pairing_ended' });
    p.screen.update();
    assert.deepEqual([p.root().getAttribute('data-jellypass-tv-pairing'), p.svgs()], ['ended', 0], 'an ended code');
    p.w.pairing.press();
    await p.w.answer('POST', '/jellypass/household/v1/pairings', 201, CREATED);
    p.screen.update();
    assert.equal(p.svgs(), 1);
    await p.w.advance(600_000);
    p.screen.update();
    assert.deepEqual([p.root().getAttribute('data-jellypass-tv-pairing'), p.svgs()], ['ended', 0], 'expired');
    p.w.pairing.press();
    await p.w.answer('POST', '/jellypass/household/v1/pairings', 201, CREATED);
    p.screen.update();
    p.w.pairing.loginShown(OTHER);
    p.screen.update();
    assert.deepEqual([p.root() === null, p.svgs()], [true, 0], 'a server change');
  });
});

describe('TV pairing on the Samsung app: the login page\'s server', () => {
  const credentials = (servers) => JSON.stringify({ Servers: servers });
  const server = { Id: 'abc123', ManualAddress: ORIGIN, LocalAddress: 'http://192.0.2.5:8096', LastConnectionMode: 2, AccessToken: 'never-read' };

  it('reads the address of the server the login page is for, by its id, as jellyfin-apiclient chooses it', () => {
    const read = mod.loginServerAddress;
    assert.equal(read('#/login?serverid=abc123&url=%2Fhome', credentials([server])), ORIGIN);
    assert.equal(read('#!/login.html?serverid=abc123', credentials([server])), ORIGIN);
    assert.equal(read('#/login?serverid=abc123&jellypass=1', credentials([server])), ORIGIN);
    assert.equal(read('#/login?serverid=abc123', credentials([{ ...server, LastConnectionMode: 0 }])), 'http://192.0.2.5:8096');
    assert.equal(read('#/login?serverid=abc123', credentials([{ ...server, LastConnectionMode: 1, RemoteAddress: OTHER }])), OTHER);
    assert.equal(read('#/login?serverid=abc123', credentials([{ ...server, LastConnectionMode: undefined }])), ORIGIN);
    for (const [hash, text] of [
      ['#/home', credentials([server])],
      ['#/login', credentials([server])],
      ['#/login?serverid=other', credentials([server])],
      ['#/login?serverid=abc123', null],
      ['#/login?serverid=abc123', '{not json'],
      ['#/login?serverid=abc123', credentials([server, server])],
      ['#/login?serverid=abc123', JSON.stringify({ Servers: 'x' })],
      ['#/login?serverid=%E0%A4%A', credentials([server])],
      ['#/selectserver?serverid=abc123', credentials([server])],
    ]) assert.equal(read(hash, text), undefined, `${hash} ${text}`);
  });

  it('enters the login view again by adding or removing its own parameter, replacing the history entry', () => {
    const replaced = [];
    const location = (hash) => ({ hash, href: `file:///www/index.html${hash}`, replace: (url) => replaced.push(url) });
    assert.equal(mod.reenterLogin(location('#/login?serverid=abc123&url=%2Fhome')), true);
    assert.equal(mod.reenterLogin(location('#/login?serverid=abc123&url=%2Fhome&jellypass=1')), true);
    assert.equal(mod.reenterLogin(location('#/home')), false);
    assert.deepEqual(replaced, ['file:///www/index.html#/login?serverid=abc123&url=%2Fhome&jellypass=1', 'file:///www/index.html#/login?serverid=abc123&url=%2Fhome']);
  });

  it('the loader takes the login page\'s server first, then ApiClient\'s, by the trusted-host rules', () => {
    const scope = (hash, text, apiAddress) => ({
      location: { hash },
      localStorage: { getItem: (key) => (key === 'jellyfin_credentials' ? text : null) },
      ApiClient: apiAddress === undefined ? undefined : { serverAddress: () => apiAddress },
    });
    const hosts = ['*.example.test'];
    assert.equal(mod.serverOrigin(scope('#/login?serverid=abc123', credentials([server])), hosts), ORIGIN, 'no ApiClient before a sign-in');
    assert.equal(mod.serverOrigin(scope('#/login?serverid=abc123', credentials([server]), OTHER), hosts), ORIGIN, 'the login page\'s, not ApiClient\'s');
    assert.equal(mod.serverOrigin(scope('#/home', credentials([server]), OTHER), hosts), OTHER);
    assert.equal(mod.serverOrigin(scope('#/login?serverid=abc123', credentials([{ ...server, ManualAddress: 'https://evil.example' }]), ORIGIN), hosts), undefined, 'an unlisted login server is not replaced by ApiClient\'s');
    assert.equal(mod.serverOrigin(scope('#/login?serverid=abc123', credentials([{ ...server, ManualAddress: 'http://media-grove.example.test' }])), hosts), undefined);
    const refusing = { location: { hash: '#/login?serverid=abc123' }, localStorage: { getItem() { throw new Error('refused'); } }, ApiClient: { serverAddress: () => ORIGIN } };
    assert.equal(mod.serverOrigin(refusing, hosts), ORIGIN, 'storage that refuses: ApiClient\'s');
  });
});
