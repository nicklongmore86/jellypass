// The Samsung app (docs/tv-addon.md, "The Samsung app"): the household host's cross-origin rules for it, the add-on's
// manifest, and the loader the app's build adds to its Jellyfin web (tv/samsung), built as it ships, run against fakes
// and against the gateway.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { parse } from 'acorn';
import { parseHTML } from 'linkedom';
import { buildLoader, injectLoader, parseHosts } from '../tv/samsung/build-loader.mjs';
import { ALICE, HOST_A, HOST_B, T_MOVIE, get, startApp, world } from './support/household-app.mjs';

const DIST_TV = path.join(import.meta.dirname, '..', 'dist', 'tv');
const SCRIPT = readdirSync(DIST_TV).find((name) => name.endsWith('.js'));
const STYLESHEET = readdirSync(DIST_TV).find((name) => name.endsWith('.css'));
const MANIFEST = '/jellypass/tv/manifest.json';
const ADMIN_HOST = 'jellypass.example.test';
const APP_ORIGINS = ['null', 'file://'];
/** Origins that are not the app's: web pages (a household host's own among them) and near misses. */
const OTHER_ORIGINS = ['https://evil.example', `https://${HOST_A}`, 'http://localhost', 'File://', 'FILE://', 'file:///www', 'null, null', 'NULL', 'tizen-app://AprZAARz4r.Jellyfin', 'app://AprZAARz4r'];

const webWorld = (options) => Object.assign(world(options), { webPage: {} });
const tvOn = (households = ['grove']) => ({ tvAddon: true, tvHouseholds: households });
const preflight = (app, pathname, headers, host = HOST_A) => get(app.port, pathname, { Host: host, ...headers }, { method: 'OPTIONS' });
const corsHeaders = (answer) => Object.keys(answer.headers).filter((name) => name.startsWith('access-control-')).sort();
/** What a request's answer is made of, apart from its date: the same for two requests means the Origin changed nothing. */
const shape = (answer) => {
  const { date: _date, ...headers } = answer.headers;
  return { status: answer.status, text: answer.text, headers };
};

describe('Samsung app: cross-origin rules on a household host', { timeout: 30_000 }, () => {
  it('answers the app\'s preflight for the app API before any token is looked at, allowing only what the add-on sends', async (t) => {
    const app = await startApp(t, webWorld(), tvOn());
    const before = app.jellyfin.requests.length;
    for (const origin of APP_ORIGINS) {
      for (const [method, asked] of [['POST', 'authorization,content-type'], ['GET', 'Authorization'], ['GET', undefined], ['POST', ' Content-Type , AUTHORIZATION '], ['DELETE', 'authorization']]) {
        const answer = await preflight(app, '/jellypass/app/v1/movie/550/get', {
          Origin: origin,
          'Access-Control-Request-Method': method,
          ...(asked === undefined ? {} : { 'Access-Control-Request-Headers': asked }),
        });
        assert.equal(answer.status, 204, `${origin} ${method} ${asked}`);
        assert.equal(answer.text, '');
        assert.equal(answer.headers['access-control-allow-origin'], origin);
        assert.equal(answer.headers['access-control-allow-methods'], 'GET, POST, DELETE');
        assert.equal(answer.headers['access-control-allow-headers'], 'Authorization, Content-Type');
        assert.equal(answer.headers['access-control-max-age'], '600');
        assert.equal(answer.headers['access-control-allow-credentials'], undefined, 'credentials are never allowed');
        assert.equal(answer.headers.vary, 'Origin');
        assert.equal(answer.headers['cache-control'], 'no-store');
        assert.equal(answer.headers['cdn-cache-control'], 'no-store');
      }
    }
    assert.equal(app.jellyfin.requests.length, before, 'a preflight never reaches Jellyfin');
  });

  it('lets the app read every API answer, a refusal included, and never allows credentials', async (t) => {
    const app = await startApp(t, webWorld(), tvOn());
    for (const origin of APP_ORIGINS) {
      const me = await app.get('/jellypass/app/v1/me', { headers: { Origin: origin } });
      assert.equal(me.status, 200);
      assert.equal(me.headers['access-control-allow-origin'], origin);
      assert.equal(me.headers.vary, 'Origin');
      assert.equal(me.headers['access-control-allow-credentials'], undefined);
      assert.equal(me.headers['cache-control'], 'no-store');
      // The same answer as without the origin, apart from the two headers.
      const plain = await app.get('/jellypass/app/v1/me');
      assert.deepEqual(me.json(), plain.json());
      const refused = await app.get('/jellypass/app/v1/me', { user: null, headers: { Origin: origin } });
      assert.deepEqual([refused.status, refused.text, refused.headers['access-control-allow-origin']], [401, '{"error":"unauthorized"}', origin]);
      const unknown = await app.get('/jellypass/app/v1/nothing', { headers: { Origin: origin } });
      assert.deepEqual([unknown.status, unknown.headers['access-control-allow-origin']], [404, origin]);
      assert.deepEqual(corsHeaders(me), ['access-control-allow-origin', 'access-control-expose-headers']);
      // Only Retry-After, which a 429 from "Get this" or cancel carries, is shown beyond the safelisted headers.
      assert.equal(me.headers['access-control-expose-headers'], 'Retry-After');
    }
    // "Get this", the add-on's one write (a JSON POST, so preflighted above), is taken from the app's origin as from any.
    const asked = await app.post(`/jellypass/app/v1/movie/${T_MOVIE}/get`, undefined, { headers: { Origin: 'null' } });
    await app.background.settled();
    assert.deepEqual([asked.status, asked.json(), asked.headers['access-control-allow-origin']], [202, { status: 'accepted' }, 'null']);
  });

  it('shows the app a refused "Request"\'s Retry-After, with the same wait in the body for a runtime that hides it', async (t) => {
    t.mock.method(console, 'warn', () => undefined);
    const app = await startApp(t, webWorld(), { ...tvOn(), getThisLimits: { perUser: 1, perClient: 100, perHousehold: 100, windowMs: 60_000 } });
    const ask = () => app.post(`/jellypass/app/v1/movie/${T_MOVIE}/get`, undefined, { headers: { Origin: 'null' } });
    assert.equal((await ask()).status, 202);
    const refused = await ask();
    assert.equal(refused.status, 429);
    assert.equal(refused.headers['access-control-allow-origin'], 'null');
    assert.equal(refused.headers['access-control-expose-headers'], 'Retry-After');
    const seconds = Number(refused.headers['retry-after']);
    assert.ok(seconds >= 1 && seconds <= 60, refused.headers['retry-after']);
    assert.deepEqual(refused.json(), { error: 'too_many_requests', retryAfterSeconds: seconds });
    await app.background.settled();
  });

  it('changes nothing for any other origin, or a preflight asking for another method or header', async (t) => {
    const app = await startApp(t, webWorld(), tvOn());
    const askGet = { 'Access-Control-Request-Method': 'GET' };
    const baseline = shape(await preflight(app, '/jellypass/app/v1/me', askGet));
    assert.equal(baseline.status, 401, 'a preflight is a call without a token, as before');
    for (const origin of OTHER_ORIGINS) {
      const answer = await preflight(app, '/jellypass/app/v1/me', { Origin: origin, ...askGet });
      assert.deepEqual(shape(answer), baseline, origin);
      const read = await app.get('/jellypass/app/v1/me', { headers: { Origin: origin } });
      assert.deepEqual(corsHeaders(read), [], origin);
      // Whether an answer allows the app depends on Origin, so every one says so, whatever Origin it was asked with.
      assert.equal(read.headers.vary, 'Origin', origin);
    }
    for (const [method, asked] of [['PUT', 'authorization'], ['PATCH', undefined], ['post', undefined], ['delete', undefined], ['GET', 'authorization, x-emby-token'], ['GET', 'cookie'], ['POST', 'content-type, x-requested-with']]) {
      const answer = await preflight(app, '/jellypass/app/v1/me', {
        Origin: 'null',
        'Access-Control-Request-Method': method,
        ...(asked === undefined ? {} : { 'Access-Control-Request-Headers': asked }),
      });
      assert.equal(answer.status, 401, `${method} ${asked}`);
      assert.deepEqual(corsHeaders(answer), [], `${method} ${asked}`);
    }
    // An OPTIONS that is not a preflight (no method asked for) is not one either.
    assert.deepEqual(corsHeaders(await preflight(app, '/jellypass/app/v1/me', { Origin: 'null' })), []);
  });

  it('is off unless the add-on is on for the household: off, another household, and the admin host answer as before', async (t) => {
    const off = await startApp(t, webWorld());
    const on = await startApp(t, webWorld(), tvOn());
    const cases = [[off, HOST_A], [on, HOST_B], [on, ADMIN_HOST], [off, ADMIN_HOST]];
    for (const [app, host] of cases) {
      for (const pathname of ['/jellypass/app/v1/me', MANIFEST, `/jellypass/tv/${SCRIPT}`]) {
        const baseline = shape(await preflight(app, pathname, { 'Access-Control-Request-Method': 'GET' }, host));
        const answer = await preflight(app, pathname, { Origin: 'null', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' }, host);
        assert.deepEqual(corsHeaders(answer), [], `${host} ${pathname}`);
        assert.deepEqual(shape(answer).status, baseline.status, `${host} ${pathname}`);
        const read = await get(app.port, pathname, { Host: host, Origin: 'null', Authorization: `MediaBrowser Token="${ALICE}"` });
        assert.deepEqual(corsHeaders(read), [], `${host} ${pathname}`);
        assert.equal(read.headers.vary, undefined, `${host} ${pathname}`);
      }
    }
    // The admin host never serves the manifest; a household without the add-on refuses the inactive path.
    assert.equal((await get(on.adminPort, MANIFEST, { Host: ADMIN_HOST })).status, 401);
    assert.equal((await get(on.port, MANIFEST, { Host: HOST_B })).text, '{"error":"not_found"}');
  });

  it('gives the add-on\'s files and manifest to the app\'s origin, and the household app\'s own pages to no one', async (t) => {
    const app = await startApp(t, webWorld(), tvOn());
    for (const origin of APP_ORIGINS) {
      const ask = await preflight(app, MANIFEST, { Origin: origin, 'Access-Control-Request-Method': 'GET' });
      assert.equal(ask.status, 204);
      assert.equal(ask.headers['access-control-allow-origin'], origin);
      assert.equal(ask.headers['access-control-allow-methods'], 'GET, HEAD');
      assert.equal(ask.headers['access-control-allow-headers'], undefined);
      assert.equal(ask.headers['access-control-allow-credentials'], undefined);
      // The files need no request header, and are never written to.
      assert.equal((await preflight(app, MANIFEST, { Origin: origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' })).status, 404);
      assert.equal((await preflight(app, MANIFEST, { Origin: origin, 'Access-Control-Request-Method': 'POST' })).status, 404);
      const manifest = await app.get(MANIFEST, { user: null, headers: { Origin: origin } });
      assert.equal(manifest.headers['access-control-allow-origin'], origin);
      assert.equal(manifest.headers.vary, 'Origin');
      for (const name of [SCRIPT, STYLESHEET]) {
        const file = await app.get(`/jellypass/tv/${name}`, { user: null, headers: { Origin: origin } });
        assert.equal(file.status, 200);
        assert.equal(file.headers['access-control-allow-origin'], origin);
        // Kept for good by browsers and the CDN: a copy made for one origin is not another's.
        assert.equal(file.headers.vary, 'Origin');
        assert.equal(file.headers['cache-control'], 'public, max-age=31536000, immutable');
      }
      const page = await app.get('/jellypass/app/', { user: null, headers: { Origin: origin } });
      assert.equal(page.status, 200);
      assert.deepEqual(corsHeaders(page), []);
      const missing = await app.get('/jellypass/tv/jellypass-tv.000000000000.js', { user: null, headers: { Origin: origin } });
      assert.deepEqual([missing.status, missing.headers['access-control-allow-origin']], [404, origin]);
    }
  });
});

describe('Samsung app: caches', { timeout: 30_000 }, () => {
  it('varies every answer that could allow the app on Origin, its fingerprinted files included, and nothing else on it', async (t) => {
    const app = await startApp(t, webWorld(), tvOn());
    const askers = [undefined, ...APP_ORIGINS, ...OTHER_ORIGINS];
    for (const [pathname, user] of [[`/jellypass/tv/${SCRIPT}`, null], [`/jellypass/tv/${STYLESHEET}`, null], [MANIFEST, null], ['/jellypass/tv/jellypass-tv.000000000000.js', null], ['/jellypass/app/v1/me', undefined], ['/jellypass/app/v1/me', null]]) {
      const answers = [];
      for (const origin of askers) {
        const answer = await app.get(pathname, { user, headers: origin === undefined ? {} : { Origin: origin } });
        assert.equal(answer.headers.vary, 'Origin', `${pathname} ${origin}`);
        // Only the CORS headers depend on Origin, with fixed values; the answer is otherwise the same.
        assert.ok([undefined, ...APP_ORIGINS].includes(answer.headers['access-control-allow-origin']), `${pathname} ${origin}`);
        assert.equal(answer.headers['access-control-allow-origin'] === undefined, !APP_ORIGINS.includes(origin), `${pathname} ${origin}`);
        // An API answer that allows the app also shows it Retry-After; a fixed value, never one from the request.
        const exposed = APP_ORIGINS.includes(origin) && pathname.startsWith('/jellypass/app/') ? 'Retry-After' : undefined;
        assert.equal(answer.headers['access-control-expose-headers'], exposed, `${pathname} ${origin}`);
        const { 'access-control-allow-origin': _allowed, 'access-control-expose-headers': _exposed, ...rest } = shape(answer).headers;
        answers.push({ ...shape(answer), headers: rest });
      }
      for (const answer of answers.slice(1)) assert.deepEqual(answer, answers[0], pathname);
      // The fingerprinted files alone are stored, and only they could be served from a cache to another origin.
      const stored = answers[0].headers['cache-control'];
      assert.equal(stored === 'public, max-age=31536000, immutable', answers[0].status === 200 && pathname.startsWith('/jellypass/tv/jellypass-tv.'), pathname);
      if (stored !== 'public, max-age=31536000, immutable') assert.equal(stored, 'no-store', pathname);
    }
    // A preflight's answer, and the old answer to one asking for more, vary too.
    for (const origin of [undefined, 'null', 'https://evil.example']) {
      for (const asked of ['GET', 'DELETE']) {
        const answer = await preflight(app, MANIFEST, { ...(origin ? { Origin: origin } : {}), 'Access-Control-Request-Method': asked });
        assert.equal(answer.headers.vary, 'Origin', `${origin} ${asked}`);
      }
    }
  });
});

describe('Samsung app: the add-on\'s manifest', { timeout: 30_000 }, () => {
  it('names the current script, is never stored, and needs no token', async (t) => {
    const app = await startApp(t, webWorld(), tvOn());
    const manifest = await app.get(MANIFEST, { user: null });
    assert.equal(manifest.status, 200);
    assert.deepEqual(manifest.json(), { script: SCRIPT });
    assert.match(SCRIPT, /^jellypass-tv\.[0-9a-f]{12}\.js$/);
    assert.equal(manifest.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(manifest.headers['x-content-type-options'], 'nosniff');
    for (const name of ['cache-control', 'cdn-cache-control', 'cloudflare-cdn-cache-control']) assert.equal(manifest.headers[name], 'no-store', name);
    assert.equal(manifest.headers.etag, undefined);
    const head = await get(app.port, `${MANIFEST}?v=1`, { Host: HOST_A }, { method: 'HEAD' });
    assert.deepEqual([head.status, head.body.length, head.headers['content-length']], [200, 0, manifest.headers['content-length']]);
    // Only at its exact path, and only read.
    for (const pathname of ['/jellypass/tv/Manifest.json', '/jellypass/tv/manifest', '/jellypass/tv/manifest.json/', '/emby/jellypass/tv/manifest.json']) {
      const other = await app.get(pathname, { user: null });
      assert.deepEqual([other.status, other.text], [404, '{"error":"not_found"}'], pathname);
    }
    assert.equal((await app.post(MANIFEST, {}, { user: null })).status, 404);
    assert.equal(app.jellyfin.requests.filter((request) => request.pathname.includes('/jellypass/tv')).length, 0);
  });
});

const HOSTS = ['jelly-*.example.test', 'exact.example.org'];
const NAME = 'jellypass-tv.0123456789ab.js';
/** The add-on as far as the loader goes: it notes the text it runs from and the address it finds itself at. */
const SOURCE = '"use strict";\n(function () { ran.push({ strict: this === undefined, src: document.currentScript.getAttribute("src") }); })();\n';
const SAFE_INIT = { method: 'GET', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', headers: { Accept: 'application/json' } };
let built;
const loaderScript = async () => (built ??= await buildLoader({ hosts: HOSTS }));

/**
 * The loader as built, run in its own VM context with a linkedom page, a clock the test moves (`advance`), and `fetch`
 * as `answer(url, init)` says (a Response, a promise of one, or a throw), or `download` for the script itself, whose
 * calls are in `downloads`. `server(address)` sets what `ApiClient` names (undefined: no ApiClient). As a browser does,
 * the page runs a script put in its head that has text and no `src`, once and at once, unless `csp` forbids inline ones;
 * what ran is in `ran`. A script with a `src` would be asked for again, which nothing here answers.
 */
async function runLoader({ answer = () => jsonResponse({ script: NAME }), download = (url) => scriptResponse(url), csp = false, page = '<!DOCTYPE html><html><head></head><body></body></html>', storage, hash, wall = () => 0 } = {}) {
  const { document, Event } = parseHTML(page);
  let now = 0;
  let timers = [];
  const calls = [];
  const downloads = [];
  const ran = [];
  let address;
  const context = vm.createContext({
    document,
    URL,
    performance: { now: () => now },
    setTimeout: (run, ms) => {
      timers.push({ at: now + ms, run });
      return timers.length;
    },
    ran,
    fetch: (url, init) => {
      const script = !url.endsWith(MANIFEST) && !url.endsWith(STATUS);
      (script ? downloads : calls).push({ url, init: JSON.parse(JSON.stringify(init)) });
      // As fetch does, a promise; a throw is passed on as it is, for the loader to survive one.
      return Promise.resolve((script ? download : answer)(url, init));
    },
  });
  context.window = context;
  // `storage`: the page's localStorage (shared by the pages of one test, as a reload keeps it); `hash`: its route, with
  // `location.reload()` counted in `reloads`; `wall`: Date.now().
  const reloads = [];
  if (storage !== undefined) context.localStorage = storage;
  if (hash !== undefined) context.location = { hash, reload: () => reloads.push(context.location.hash) };
  context.Date = { now: () => wall() };
  let current = null;
  Object.defineProperty(document, 'currentScript', { get: () => current });
  const append = document.head.appendChild;
  document.head.appendChild = (node) => {
    append.call(document.head, node);
    if (node.localName !== 'script' || node.hasAttribute('src') || !node.textContent || csp) return node;
    current = node;
    try {
      vm.runInContext(node.textContent, context);
    } catch {
      // A page goes on after a script that doesn't parse, or throws.
    } finally {
      current = null;
    }
    return node;
  };
  const run = async () => vm.runInContext(await loaderScript(), context);
  const settle = async () => {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const box = {
    document,
    Event,
    reloads,
    calls,
    downloads,
    ran,
    context,
    run,
    pending: () => timers.length,
    server: (value) => {
      address = value;
      if (value === undefined) delete context.ApiClient;
      else context.ApiClient = { serverAddress: () => (typeof address === 'function' ? address() : address) };
    },
    /** Moves the clock on by `ms`, running every timer that falls due, in order, and what they start. */
    advance: async (ms) => {
      const until = now + ms;
      for (;;) {
        await settle();
        const due = timers.filter((timer) => timer.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers = timers.filter((timer) => timer !== due);
        now = Math.max(now, due.at);
        due.run();
      }
      now = until;
      await settle();
    },
    /** The add-on's tags' addresses, without the query each download has of its own. */
    scripts: () => [...document.querySelectorAll('script')].map((script) => script.getAttribute('src').replace(/\?app=[0-9a-z]+$/, '')),
  };
  await run();
  return box;
}

/** A script as fetch gives it, which `url` says where it came from in the end. */
const scriptResponse = (url, body = SOURCE, status = 200) => Object.defineProperty(new Response(body, { status }), 'url', { value: url });
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('Samsung app: the loader as built', () => {
  it('parses as an ES2017 classic script for Chromium 63, and uses no later browser API, console, HTML parsing or storage beyond reading the server list', async () => {
    const source = await loaderScript();
    assert.doesNotThrow(() => parse(source, { ecmaVersion: 2017, sourceType: 'script' }));
    for (const api of [/\breplaceChildren\b/, /\bAbortController\b/, /\bqueueMicrotask\b/, /\bstructuredClone\b/, /\bglobalThis\b/, /\.finally\(/, /\.at\(/, /\bfromEntries\b/, /\.flat\(/, /\.replaceAll\(/]) {
      assert.ok(!api.test(source), `the loader uses ${api}`);
    }
    for (const banned of [/\bconsole\./, /\b(?:sessionStorage|indexedDB|document\.cookie)\b/, /\.clear\(/, /\binnerHTML\b|\binsertAdjacentHTML\b|\bdocument\.write\b/, /\beval\(|\bnew Function\b/, /accessToken|Authorization/]) {
      assert.ok(!banned.test(source), `the loader uses ${banned}`);
    }
    // Storage: jellyfin-apiclient's server list is only read (the login page's server, before a sign-in); the one thing
    // written, read back and removed is the loader's own note of its reloads.
    assert.deepEqual(source.match(/\b[\w.]+\.(?:getItem|setItem|removeItem)\(\w+/g), [
      'scope.localStorage.getItem(CREDENTIALS_KEY', 'storage.getItem(RELOAD_KEY', 'storage.removeItem(RELOAD_KEY', 'storage.setItem(RELOAD_KEY', 'storage.getItem(RELOAD_KEY',
    ]);
    assert.ok(source.includes('"jellyfin_credentials"'), 'of the server list');
    assert.ok(source.includes('"jellypass-loader-reload"'), 'the note\'s key');
    assert.equal((source.match(/\blocalStorage\b/g) ?? []).length, (source.match(/\blocalStorage\b(?=\s*[?.;])/g) ?? []).length, 'storage only checked, read, or taken for the note');
    // The page is only ever loaded again as it is (its route kept), never sent anywhere else.
    assert.deepEqual(source.match(/\blocation\.(?:reload|replace|assign|href)\b/g), ['location.reload', 'location.reload']);
    assert.ok(source.includes(JSON.stringify(HOSTS[0])), 'the hosts are written in');
  });

  it('waits for Jellyfin web\'s server, then loads the add-on from that household host once, with no credentials', async () => {
    const box = await runLoader();
    await box.advance(5000);
    assert.equal(box.calls.length, 0, 'nothing is asked before Jellyfin web names a server');
    box.server(`https://${HOST_A}`);
    await box.advance(1000);
    assert.deepEqual(box.calls, [{ url: `https://${HOST_A}${MANIFEST}`, init: SAFE_INIT }]);
    assert.deepEqual(box.scripts(), [`https://${HOST_A}/jellypass/tv/${NAME}`]);
    const script = box.document.querySelector('script');
    assert.equal(script.parentNode, box.document.head);
    assert.equal(script.hasAttribute('data-jellypass-tv'), true, 'the add-on finds its own script by its marker');
    assert.equal(box.ran.length, 1);
    await box.advance(60 * 60000);
    assert.equal(box.calls.length, 1, 'loaded once, and then it asks for nothing (it only looks, for another household\'s login page)');
    assert.equal(box.pending(), 1, 'one look a second, never more');
    // Started again on the same page, it does nothing.
    await box.run();
    await box.advance(5000);
    assert.deepEqual([box.calls.length, box.scripts().length], [1, 1]);
  });

  it('on the login page, before anyone signs in (no ApiClient), loads from the server that page is for', async () => {
    const box = await runLoader();
    const servers = JSON.stringify({ Servers: [{ Id: 'srv1', ManualAddress: `https://${HOST_A}`, LastConnectionMode: 2 }, { Id: 'srv2', ManualAddress: 'https://evil.example', LastConnectionMode: 2 }] });
    box.context.localStorage = { getItem: (key) => (key === 'jellyfin_credentials' ? servers : null) };
    box.context.location = { hash: '#/selectserver' };
    await box.advance(5000);
    assert.equal(box.calls.length, 0, 'nothing on another page');
    box.context.location.hash = '#/login?serverid=srv2';
    await box.advance(5000);
    assert.equal(box.calls.length, 0, 'an unlisted server is left alone');
    box.context.location.hash = '#/login?serverid=srv1&url=%2Fhome';
    await box.advance(1000);
    assert.deepEqual(box.calls.map((call) => call.url), [`https://${HOST_A}${MANIFEST}`]);
    assert.deepEqual(box.scripts(), [`https://${HOST_A}/jellypass/tv/${NAME}`]);
  });

  it('uses the origin of the address, with a path, a trailing slash or upper case', async () => {
    for (const address of [`https://${HOST_A}/`, `https://${HOST_A.toUpperCase()}/jellyfin`, `https://${HOST_A}:443`, 'https://exact.example.org']) {
      const box = await runLoader();
      box.server(address);
      await box.advance(1000);
      const origin = new URL(address).origin;
      assert.deepEqual(box.calls.map((call) => call.url), [`${origin}${MANIFEST}`], address);
      assert.deepEqual(box.scripts(), [`${origin}/jellypass/tv/${NAME}`], address);
    }
  });

  it('asks nothing of a server the build does not list, or one not on HTTPS at its default port', async () => {
    const box = await runLoader();
    const others = [
      'https://jelly.example.test', `http://${HOST_A}`, `https://${HOST_A}:8443`, `https://user:pw@${HOST_A}`, `https://${HOST_A}.evil.example`,
      `https://evil.example/${HOST_A}`, 'https://jelly-a.b.example.test', 'https://jelly-.example.test', 'https://x.exact.example.org', 'https://exact.example.org.evil',
      'https://192.0.2.88:8096', 'not an address', '', 42, null,
      () => {
        throw new Error('ApiClient broke');
      },
    ];
    for (const address of others) {
      box.server(address);
      await box.advance(2000);
    }
    Object.defineProperty(box.context, 'ApiClient', { configurable: true, get() { throw new Error('no'); } });
    await box.advance(2000);
    assert.deepEqual(box.calls, []);
    assert.deepEqual(box.scripts(), []);
    assert.ok(box.pending() > 0, 'it keeps looking');
    delete box.context.ApiClient;
    box.server(`https://${HOST_A}`);
    await box.advance(1000);
    assert.deepEqual(box.scripts(), [`https://${HOST_A}/jellypass/tv/${NAME}`], 'and loads once a listed server is named');
  });

  it('fails safe on any answer that isn\'t a script name, and asks again later, less and less often', async () => {
    const failures = [
      () => jsonResponse({ error: 'not_found' }, 404),
      () => jsonResponse({ script: NAME }, 500),
      () => jsonResponse({ script: '../evil.js' }),
      () => jsonResponse({ script: 'jellypass-tv.0123456789ab.css' }),
      () => jsonResponse({ script: `https://evil.example/${NAME}` }),
      () => jsonResponse({ script: 'jellypass-tv.0123456789AB.js' }),
      () => jsonResponse([NAME]),
      () => jsonResponse(null),
      () => new Response('<html>', { status: 200 }),
      () => Promise.reject(new TypeError('Failed to fetch')),
      () => {
        throw new TypeError('blocked');
      },
      () => new Promise(() => {}),
    ];
    for (const answer of failures) {
      const box = await runLoader({ answer });
      box.server(`https://${HOST_A}`);
      await box.advance(1000);
      assert.equal(box.calls.length, 1, String(answer));
      await box.advance(10000);
      assert.deepEqual(box.scripts(), [], String(answer));
    }
    // After a failure the same host is asked again after 30 s, then 60 s, 120 s…, up to every 30 minutes.
    let fail = true;
    const box = await runLoader({ answer: () => (fail ? jsonResponse({ error: 'not_found' }, 404) : jsonResponse({ script: NAME })) });
    box.server(`https://${HOST_A}`);
    await box.advance(1000);
    const times = [];
    let last = box.calls.length;
    for (let second = 1; second <= 4000; second += 1) {
      await box.advance(1000);
      if (box.calls.length !== last) {
        times.push(second);
        last = box.calls.length;
      }
    }
    const gaps = times.map((time, index) => time - (index ? times[index - 1] : 0));
    assert.deepEqual(gaps.slice(0, 6), [30, 60, 120, 240, 480, 960]);
    assert.ok(gaps.slice(6).every((gap) => gap === 1800), String(gaps));
    fail = false;
    await box.advance(1800 * 1000);
    assert.deepEqual(box.scripts(), [`https://${HOST_A}/jellypass/tv/${NAME}`]);
  });

  it('leaves nothing of a script that is gone or doesn\'t run, and asks the manifest again later, less and less often, until one runs', async () => {
    // A release deployed between the manifest and the script: each answer names the release of its moment.
    const names = ['jellypass-tv.000000000001.js', 'jellypass-tv.000000000002.js', 'jellypass-tv.000000000003.js', 'jellypass-tv.000000000004.js'];
    let release = 0;
    const broken = [(url) => scriptResponse(url, 'gone', 404), (url) => scriptResponse(url, '<html>not a script'), (url) => scriptResponse(url, '')];
    const box = await runLoader({ answer: () => jsonResponse({ script: names[release] }), download: (url) => (broken[release] ?? scriptResponse)(url) });
    box.server(`https://${HOST_A}`);
    await box.advance(1000);
    for (const [index, wait] of [30_000, 60_000, 120_000].entries()) {
      assert.deepEqual([box.calls.length, box.downloads.length, box.scripts(), box.ran], [index + 1, index + 1, [], []], 'nothing is left in the page, so the add-on never takes it for its own');
      release = index + 1;
      await box.advance(wait - 1000);
      assert.equal(box.calls.length, index + 1, `not asked again within ${wait} ms`);
      await box.advance(1000);
      assert.equal(box.calls.length, index + 2);
    }
    assert.deepEqual(box.scripts(), [`https://${HOST_A}/jellypass/tv/${names[3]}`], 'with the name the manifest gives now');
    await box.advance(60 * 60000);
    assert.deepEqual([box.calls.length, box.ran.length, box.pending()], [4, 1, 1], 'it ran: it asks for nothing more');
  });

  it('leaves Jellyfin web as it is where the page lets no inline script run', async () => {
    const box = await runLoader({ csp: true });
    box.server(`https://${HOST_A}`);
    await box.advance(20_000);
    assert.deepEqual([box.calls.length, box.downloads.length, box.scripts(), box.ran], [1, 1, [], []]);
    await box.advance(15_000);
    assert.equal(box.calls.length, 2, 'and asks again later, as after any failure');
  });

  it('reads the script itself, refusing a redirect, and runs exactly the text it read, asking for nothing again', async () => {
    const box = await runLoader();
    box.server(`https://${HOST_A}`);
    await box.advance(1000);
    const { headers: _accept, ...init } = SAFE_INIT;
    assert.deepEqual(box.downloads.map((call) => call.init), [{ ...init, headers: {} }]);
    const [{ url }] = box.downloads;
    assert.match(url, new RegExp(`^https://${HOST_A}/jellypass/tv/${NAME}\\?app=[0-9a-z]+$`));
    // It ran with no `src` for a browser to fetch, and finds the address it was read from, which its own base comes from.
    assert.deepEqual(JSON.parse(JSON.stringify(box.ran)), [{ strict: true, src: url }]);
    const script = box.document.querySelector('script[data-jellypass-tv]');
    const added = script.textContent.replace(/document\.currentScript\.setAttribute\("src",("[^"]+")\);/, (_all, src) => {
      assert.equal(JSON.parse(src), url);
      return '';
    });
    assert.equal(added, SOURCE, 'nothing else is added to it');
    // A copy a CDN kept for a request with no Origin is never this one's.
    const again = await runLoader();
    again.server(`https://${HOST_A}`);
    await again.advance(1000);
    assert.notEqual(again.downloads[0].url, url);
  });

  it('adds nothing for a script that comes from anywhere else, or can\'t be read, and asks again later', async () => {
    const failures = [
      // What `redirect: 'error'` makes of a redirect.
      () => Promise.reject(new TypeError('Failed to fetch')),
      // A runtime that followed it all the same.
      (url) => scriptResponse(url.replace(HOST_A, 'evil.example')),
      (url) => scriptResponse(url.replace('/jellypass/tv/', '/elsewhere/')),
      () => scriptResponse(''),
      // One that says only that it was redirected, or nothing of where the answer is from.
      (url) => Object.defineProperty(scriptResponse(url), 'redirected', { value: true }),
      (url) => Object.defineProperty(scriptResponse(url), 'url', { value: undefined }),
      (url) => scriptResponse(url, 'gone', 404),
      () => { throw new TypeError('blocked'); },
      () => new Promise(() => {}),
    ];
    for (const download of failures) {
      const box = await runLoader({ download });
      box.server(`https://${HOST_A}`);
      await box.advance(1000);
      assert.deepEqual([box.calls.length, box.downloads.length, box.scripts(), box.ran], [1, 1, [], []], String(download));
      await box.advance(95_000);
      assert.ok(box.calls.length >= 2, `${download} is not asked again`);
      assert.deepEqual(box.scripts(), [], String(download));
    }
  });

  it('never loads for a server Jellyfin web left while the script was read', async () => {
    let release;
    const box = await runLoader({ download: (url) => new Promise((resolve) => { release = () => resolve(scriptResponse(url)); }) });
    box.server(`https://${HOST_A}`);
    await box.advance(1000);
    box.server('https://jelly.example.test');
    release();
    await box.advance(1000);
    assert.deepEqual(box.scripts(), []);
  });

  it('asks a newly named server at once after the script failed to load for another', async () => {
    const box = await runLoader({ download: (url) => scriptResponse(url, SOURCE, url.startsWith(`https://${HOST_B}`) ? 404 : 200) });
    box.server(`https://${HOST_B}`);
    await box.advance(1000);
    box.server(`https://${HOST_A}`);
    await box.advance(1000);
    assert.deepEqual(box.calls.map((call) => new URL(call.url).host), [HOST_B, HOST_A]);
    assert.deepEqual(box.scripts(), [`https://${HOST_A}/jellypass/tv/${NAME}`]);
  });

  it('asks a newly named server at once, and never loads for a server Jellyfin web left while it was asked', async () => {
    let release;
    const box = await runLoader({
      answer: (url) => (url.startsWith(`https://${HOST_A}`) ? new Promise((resolve) => { release = () => resolve(jsonResponse({ script: NAME })); }) : jsonResponse({ error: 'not_found' }, 404)),
    });
    box.server(`https://${HOST_B}`);
    await box.advance(1000);
    box.server(`https://${HOST_A}`);
    await box.advance(1000);
    assert.deepEqual(box.calls.map((call) => new URL(call.url).host), [HOST_B, HOST_A], 'a new host is not held back by the last one\'s failure');
    box.server(`https://${HOST_B}`);
    release();
    await box.advance(1000);
    assert.deepEqual(box.scripts(), [], 'the answer for a server no longer used is dropped');
  });

  it('does nothing on a page that already has the add-on', async () => {
    const box = await runLoader({ page: `<!DOCTYPE html><html><head><script src="/jellypass/tv/${NAME}" data-jellypass-tv></script></head><body></body></html>` });
    box.server(`https://${HOST_A}`);
    await box.advance(5000);
    assert.deepEqual(box.calls, []);
  });

  it('loads the add-on through the gateway, which the browser lets it read only with the app\'s origin', async (t) => {
    const app = await startApp(t, webWorld(), tvOn());
    // As Chromium does for the app's page: the request carries Origin, and an answer without a matching
    // Access-Control-Allow-Origin is a network error to the page.
    const browserFetch = (origin) => async (url, init) => {
      const target = new URL(url);
      const answer = await get(app.port, target.pathname + target.search, { Host: target.host, Origin: origin, ...init.headers });
      if (answer.headers['access-control-allow-origin'] !== origin) throw new TypeError('Failed to fetch');
      const response = new Response(answer.body, { status: answer.status, headers: { 'Content-Type': answer.headers['content-type'] } });
      return Object.defineProperty(response, 'url', { value: url });
    };
    for (const origin of APP_ORIGINS) {
      const box = await runLoader({ answer: browserFetch(origin), download: browserFetch(origin) });
      box.server(`https://${HOST_A}`);
      await box.advance(1000);
      // Reading the script goes over the test's own HTTP, which the fake clock does not wait for.
      for (let tries = 0; !box.scripts().length && tries < 200; tries += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.deepEqual(box.scripts(), [`https://${HOST_A}/jellypass/tv/${SCRIPT}`], origin);
      // The add-on as built, but for the one statement after its directive.
      const text = box.document.querySelector('script[src]').textContent;
      assert.equal(text.replace(/document\.currentScript\.setAttribute\("src","[^"]+"\);/, ''), readFileSync(path.join(DIST_TV, SCRIPT), 'utf8'));
    }
    // Where the add-on is off the manifest isn't there (and isn't readable), so nothing is loaded.
    const box = await runLoader({ answer: browserFetch('null') });
    box.server(`https://${HOST_B}`);
    await box.advance(1000);
    assert.deepEqual([box.calls.length, box.scripts().length], [1, 0]);
  });
});

const STATUS = '/jellypass/household/v1/status';
const REQUIRED = { required: true, available: true, unlocked: false, device: null, pairing: true };
const STATUS_INIT = { method: 'GET', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store', headers: { Accept: 'application/json' } };
const HOST_C = 'exact.example.org';
const LOGIN = '#/login?serverid=srv1';

/**
 * A page's localStorage: jellyfin-apiclient's server list, one server whose address the test sets (as when another
 * household of the same JellyPass, so the same Jellyfin and the same server id, is added), and what the loader writes.
 * `refuse`: 'all' (every call throws), 'write' (writes throw), 'ignore' (writes do nothing), 'note' (reading the
 * loader's note throws), 'list' (reading the server list throws), 'no-write' (no setItem at all).
 */
function pageStorage(refuse) {
  const items = new Map();
  const storage = {
    items,
    address: `https://${HOST_A}`,
    getItem(key) {
      if (refuse === 'all') throw new Error('refused');
      if (key === 'jellyfin_credentials') {
        if (refuse === 'list') throw new Error('refused');
        return typeof storage.address === 'string' ? JSON.stringify({ Servers: [{ Id: 'srv1', ManualAddress: storage.address, LastConnectionMode: 2 }] }) : storage.address;
      }
      if (refuse === 'note') throw new Error('refused');
      return items.has(key) ? items.get(key) : null;
    },
    setItem(key, value) {
      if (refuse === 'all' || refuse === 'write') throw new Error('refused');
      if (refuse !== 'ignore') items.set(key, value);
    },
    removeItem(key) {
      if (refuse === 'all' || refuse === 'write') throw new Error('refused');
      items.delete(key);
    },
    note: () => (items.has('jellypass-loader-reload') ? JSON.parse(items.get('jellypass-loader-reload')) : null),
  };
  if (refuse === 'no-write') delete storage.setItem;
  return storage;
}

/**
 * A page whose add-on was loaded for HOST_A (Jellyfin web signed in to it, at Home), with `statuses[host]()` answering
 * each household's status (404 for any other). `toLogin(host)` adds that household (the server list's address changes)
 * and shows its login page.
 */
async function loadedForA({ storage = pageStorage(), statuses = { [HOST_B]: () => jsonResponse(REQUIRED), [HOST_C]: () => jsonResponse(REQUIRED) }, wall, page, loadA = true } = {}) {
  const box = await runLoader({
    storage, page, wall, hash: '#/home',
    answer: (url) => {
      const target = new URL(url);
      if (target.pathname === MANIFEST) return jsonResponse({ script: NAME });
      const status = statuses[target.host];
      return status ? status() : jsonResponse({ error: 'not_found' }, 404);
    },
  });
  if (loadA) {
    box.server(`https://${HOST_A}`);
    await box.advance(1000);
    assert.deepEqual(box.scripts().map((src) => new URL(src).host), [HOST_A]);
  }
  const w = {
    box, storage,
    statusCalls: () => box.calls.filter((call) => call.url.endsWith(STATUS)),
    async toLogin(host, address = `https://${host}`) {
      storage.address = address;
      box.context.location.hash = LOGIN;
      await box.advance(1000);
    },
    async to(hash) {
      box.context.location.hash = hash;
      await box.advance(1000);
    },
  };
  return w;
}

describe('Samsung app: the loader on another household\'s login page', () => {
  it('reloads the page once, keeping its route, for a listed household that requires household sign-in, reading only its status', async () => {
    const w = await loadedForA();
    await w.toLogin(HOST_B);
    assert.deepEqual(w.statusCalls(), [{ url: `https://${HOST_B}${STATUS}`, init: STATUS_INIT }], 'no cookie, no secret, no redirect');
    assert.deepEqual(w.box.reloads, [LOGIN], 'location.reload(), so the same login page comes back');
    assert.deepEqual(w.storage.note(), { count: 1, since: 0 });
    await w.box.advance(70_000);
    assert.equal(w.box.pending(), 0, 'nothing more on a page being reloaded (once the requests\' time limits have run out)');
    assert.equal(w.box.calls.filter((call) => call.url.endsWith(MANIFEST)).length, 1, 'only the first household\'s manifest: the next page loads the other\'s');
  });

  it('never reloads for a household that does not require sign-in or whose status can\'t be read, and asks once per visit', async () => {
    const statuses = {
      'required false': () => jsonResponse({ ...REQUIRED, required: false }),
      'required missing': () => jsonResponse({ pairing: true }),
      'required "true"': () => jsonResponse({ ...REQUIRED, required: 'true' }),
      '404 (no pairing: not readable from the app)': () => jsonResponse({ error: 'not_found' }, 404),
      '401': () => jsonResponse(REQUIRED, 401),
      '500': () => jsonResponse(REQUIRED, 500),
      'no network or a refused redirect': () => { throw new TypeError('Failed to fetch'); },
      'not JSON': () => new Response('<html>', { status: 200 }),
      'JSON null': () => new Response('null', { status: 200 }),
      'no answer within 10 s': () => new Promise(() => undefined),
    };
    for (const [name, status] of Object.entries(statuses)) {
      const w = await loadedForA({ statuses: { [HOST_B]: status } });
      await w.toLogin(HOST_B);
      await w.box.advance(60_000);
      assert.deepEqual([w.statusCalls().length, w.box.reloads.length], [1, 0], name);
      assert.equal(w.storage.note(), null, name);
      await w.to('#/selectserver');
      await w.to(LOGIN);
      assert.deepEqual([w.statusCalls().length, w.box.reloads.length], [2, 0], `${name}: asked again on the next visit`);
    }
  });

  it('asks nothing for the add-on\'s own household, an unlisted or plain-HTTP server, an unreadable server list, or any page but the login page', async () => {
    const cases = [
      ['the add-on\'s own household', (w) => w.toLogin(HOST_A)],
      ['the same household, upper case and a path', (w) => w.toLogin(HOST_A, `https://${HOST_A.toUpperCase()}/jellyfin/`)],
      ['an unlisted host', (w) => w.toLogin(HOST_B, 'https://evil.example')],
      ['plain HTTP', (w) => w.toLogin(HOST_B, `http://${HOST_B}`)],
      ['another port', (w) => w.toLogin(HOST_B, `https://${HOST_B}:8443`)],
      ['credentials in the address', (w) => w.toLogin(HOST_B, `https://user@${HOST_B}`)],
      ['a server list that isn\'t JSON', (w) => w.toLogin(HOST_B, '{not json')],
      ['a server list that is null', (w) => w.toLogin(HOST_B, null)],
      ['a login page for an unknown server id', async (w) => { w.storage.address = `https://${HOST_B}`; await w.to('#/login?serverid=other'); }],
      ['a login route without a server id', async (w) => { w.storage.address = `https://${HOST_B}`; await w.to('#/login'); }],
    ];
    for (const [name, act] of cases) {
      const w = await loadedForA();
      await act(w);
      await w.box.advance(5000);
      assert.deepEqual([w.statusCalls().length, w.box.reloads.length], [0, 0], name);
    }
    // Signed in to the other household (its ApiClient), on any page but the login page: playback, details, Home.
    for (const hash of ['#/home', '#/video', '#/details?id=1', '#/selectserver', '#/mypreferencesmenu', '#/addserver']) {
      const w = await loadedForA();
      w.storage.address = `https://${HOST_B}`;
      w.box.server(`https://${HOST_B}`);
      await w.to(hash);
      await w.box.advance(5000);
      assert.deepEqual([w.statusCalls().length, w.box.reloads.length], [0, 0], hash);
    }
    // A server list that can't be read on the login page.
    const refusing = await loadedForA({ storage: pageStorage('list') });
    await refusing.toLogin(HOST_B);
    assert.deepEqual([refusing.statusCalls().length, refusing.box.reloads.length], [0, 0], 'the server list refused');
  });

  it('drops an answer for a login page that was left: for playback, another page, the add-on\'s own household, or another household', async () => {
    for (const leave of ['#/video', '#/home', 'own', 'other']) {
      const held = [];
      const statuses = {
        [HOST_B]: () => new Promise((resolve) => held.push(() => resolve(jsonResponse(REQUIRED)))),
        [HOST_C]: () => jsonResponse({ ...REQUIRED, required: false }),
      };
      const w = await loadedForA({ statuses });
      await w.toLogin(HOST_B);
      assert.equal(held.length, 1);
      if (leave === 'own') await w.toLogin(HOST_A);
      else if (leave === 'other') await w.toLogin(HOST_C);
      else await w.to(leave);
      held[0]();
      await w.box.advance(5000);
      assert.deepEqual(w.box.reloads, [], leave);
      assert.equal(w.storage.note(), null, leave);
    }
  });

  it('switching quickly between households reloads only for the last one shown, once', async () => {
    const held = {};
    const statuses = Object.fromEntries([HOST_B, HOST_C].map((host) => [host, () => new Promise((resolve) => { held[host] = () => resolve(jsonResponse(REQUIRED)); })]));
    const w = await loadedForA({ statuses });
    await w.toLogin(HOST_B);
    await w.toLogin(HOST_C);
    assert.deepEqual(w.statusCalls().map((call) => new URL(call.url).host), [HOST_B, HOST_C]);
    held[HOST_B]();
    await w.box.advance(1000);
    assert.deepEqual(w.box.reloads, [], 'B\'s answer comes after C\'s login page: dropped');
    held[HOST_C]();
    await w.box.advance(1000);
    assert.deepEqual(w.box.reloads, [LOGIN]);
    assert.deepEqual(w.storage.note(), { count: 1, since: 0 });
  });

  it('can\'t keep reloading: at most three in ten minutes, whatever Jellyfin web does', async () => {
    let wall = 1_000_000;
    const storage = pageStorage();
    const page = async (target) => {
      // Each page: Jellyfin web comes back with the first household's add-on (the worst case), then shows `target`'s login page.
      const w = await loadedForA({ storage, wall: () => wall });
      await w.toLogin(target);
      return w.box.reloads.length;
    };
    assert.equal(await page(HOST_B), 1);
    assert.equal(await page(HOST_B), 1, 'the add-on didn\'t come back for B: B again (the bound below is what stops this)');
    wall += 60_000;
    assert.equal(await page(HOST_C), 1);
    assert.deepEqual(storage.note(), { count: 3, since: 1_000_000 });
    assert.equal(await page(HOST_B), 0, 'three in ten minutes: no more');
    assert.equal(await page(HOST_C), 0);
    wall = 1_000_000 + 10 * 60_000 - 1;
    assert.equal(await page(HOST_C), 0, 'still within the ten minutes of the first');
    wall = 1_000_000 + 10 * 60_000;
    assert.equal(await page(HOST_C), 1, 'ten minutes after the first: allowed again, counted afresh');
    assert.deepEqual(storage.note(), { count: 1, since: wall });
    // A clock set back by more than the window: the note is old.
    wall -= 11 * 60_000;
    assert.equal(await page(HOST_B), 1);
    assert.deepEqual(storage.note(), { count: 1, since: wall });
  });

  /**
   * The page as it comes back after a reload or an app start, with `storage` (its note and server list as they are): the
   * loader loads the add-on itself, from the login page's own server, as it does at a start.
   */
  async function reopened(storage, { wall, statuses } = {}) {
    const w = await loadedForA({ storage, wall, statuses, loadA: false });
    w.box.server(undefined);
    w.box.context.location.hash = LOGIN;
    await w.box.advance(1000);
    assert.deepEqual(w.box.scripts().map((src) => new URL(src).host), [new URL(storage.address).host], 'the login page\'s own household');
    return w;
  }

  it('a person switching back and forth reloads each time a household that requires sign-in is chosen, also after an app restart', async () => {
    // Household A has sign-in off, B requires it. At A, B chosen; back to A; the app closed and opened again; B again, all
    // within ten minutes: B's login page offers pairing each time.
    let wall = 1_000_000;
    const statuses = { [HOST_A]: () => jsonResponse({ ...REQUIRED, required: false }), [HOST_B]: () => jsonResponse(REQUIRED) };
    const storage = pageStorage();
    const atA = await loadedForA({ storage, statuses, wall: () => wall });
    await atA.toLogin(HOST_B);
    assert.deepEqual(atA.box.reloads, [LOGIN], 'B chosen: one reload');
    wall += 60_000;
    const atB = await reopened(storage, { statuses, wall: () => wall });
    await atB.box.advance(60_000);
    assert.deepEqual(atB.box.reloads, [], 'none by itself on B\'s login page');
    await atB.toLogin(HOST_A);
    assert.deepEqual(atB.box.reloads, [], 'A requires no sign-in: no reload');
    wall += 60_000;
    // The app closed and opened again on A's login page, then B chosen.
    const restarted = await reopened(storage, { statuses, wall: () => wall });
    assert.deepEqual(restarted.box.reloads, []);
    await restarted.toLogin(HOST_B);
    assert.deepEqual(restarted.box.reloads, [LOGIN], 'B chosen again within ten minutes: reloaded, so B offers pairing');
    assert.deepEqual(storage.note(), { count: 2, since: 1_000_000 });
    // A third choice still reloads; a fourth within the ten minutes does not: Jellyfin's own login page, until the app
    // is restarted (which loads B's add-on at its start) or the ten minutes are over.
    const choose = async (target) => {
      const page = await reopened(storage, { statuses, wall: () => wall });
      await page.toLogin(target);
      return page.box.reloads.length;
    };
    assert.equal(await choose(HOST_A), 0);
    assert.equal(await choose(HOST_B), 1, 'the third reload');
    assert.equal(await choose(HOST_A), 0);
    assert.equal(await choose(HOST_B), 0, 'a fourth within ten minutes: none');
    const start = await reopened(storage, { statuses, wall: () => wall });
    assert.equal(start.box.reloads.length, 0);
    wall = 1_000_000 + 10 * 60_000;
    assert.equal(await choose(HOST_A), 0);
    assert.equal(await choose(HOST_B), 1, 'ten minutes after the first: again');
  });

  it('storage that keeps the note only until the page reloads: one reload per household chosen, none by itself', async () => {
    const storage = pageStorage();
    const first = await loadedForA({ storage });
    await first.toLogin(HOST_B);
    assert.deepEqual(first.box.reloads, [LOGIN]);
    for (const next of [HOST_C, HOST_B, HOST_C, HOST_B, HOST_C]) {
      // The note is lost with the reload; the server list (the same storage) is kept, or there would be no login page.
      storage.items.delete('jellypass-loader-reload');
      const page = await reopened(storage);
      await page.box.advance(10 * 60_000);
      assert.deepEqual([page.statusCalls().length, page.box.reloads.length], [0, 0], 'nothing by itself on the login page it came back to');
      await page.toLogin(next);
      assert.deepEqual(page.box.reloads, [LOGIN], `${next} chosen: one reload`);
    }
  });

  it('never reloads unless storage keeps its note: refused, ignoring writes, without setItem, or its note unreadable', async () => {
    for (const refuse of ['all', 'write', 'ignore', 'no-write', 'note']) {
      const w = await loadedForA({ storage: pageStorage(refuse) });
      await w.toLogin(HOST_B);
      await w.box.advance(5000);
      assert.deepEqual(w.box.reloads, [], refuse);
    }
    // No storage at all (localStorage refused by the page): the server list is unreadable too, so nothing is asked.
    const none = await loadedForA({ storage: null });
    none.box.context.location.hash = LOGIN;
    await none.box.advance(5000);
    assert.deepEqual([none.statusCalls().length, none.box.reloads.length], [0, 0]);
    // No location.reload: nothing.
    const stuck = await loadedForA();
    delete stuck.box.context.location.reload;
    await stuck.toLogin(HOST_B);
    assert.equal(stuck.storage.note(), null, 'not even noted');
  });

  it('removes a note it can\'t read, without reloading that time', async () => {
    for (const text of ['{not json', 'null', '[]', '{"count":0,"since":0}', '{"count":4,"since":0}', '{"count":1.5,"since":0}', '{"count":"1","since":0}', '{"count":1,"since":"0"}', '{"count":1}']) {
      const storage = pageStorage();
      storage.items.set('jellypass-loader-reload', text);
      const w = await loadedForA({ storage });
      await w.toLogin(HOST_B);
      assert.deepEqual([w.box.reloads.length, storage.items.has('jellypass-loader-reload')], [0, false], text);
      await w.to('#/selectserver');
      await w.to(LOGIN);
      assert.deepEqual(w.box.reloads, [LOGIN], `${text}: the next visit may`);
    }
  });

  it('takes the add-on\'s household from a tag already in the page, and never reloads when it can\'t tell', async () => {
    const tagged = (src) => `<!DOCTYPE html><html><head><script src="${src}" data-jellypass-tv></script></head><body></body></html>`;
    const known = await loadedForA({ page: tagged(`https://${HOST_A}/jellypass/tv/${NAME}?app=abc`), loadA: false });
    await known.box.advance(1000);
    await known.toLogin(HOST_A);
    assert.deepEqual([known.statusCalls().length, known.box.reloads.length], [0, 0], 'its own household');
    await known.toLogin(HOST_B);
    assert.deepEqual(known.box.reloads, [LOGIN]);
    const unknown = await loadedForA({ page: tagged(`/jellypass/tv/${NAME}`), loadA: false });
    await unknown.box.advance(1000);
    await unknown.toLogin(HOST_B);
    assert.deepEqual([unknown.statusCalls().length, unknown.box.reloads.length], [0, 0]);
  });

  it('changes nothing before the add-on has loaded: the login page\'s household is the one loaded, with no reload (no saved server at start)', async () => {
    const w = await loadedForA({ loadA: false });
    w.box.server(undefined);
    await w.toLogin(HOST_B);
    assert.deepEqual(w.box.scripts().map((src) => new URL(src).host), [HOST_B]);
    assert.deepEqual([w.statusCalls().length, w.box.reloads.length], [0, 0]);
  });
});

describe('Samsung app: the build tooling', () => {
  it('adds exactly one loader tag to Jellyfin web\'s page, before </head>, and refuses a page it can\'t', () => {
    const page = '<!DOCTYPE html><html><head><title>Jellyfin</title></head><body></body></html>';
    assert.equal(injectLoader(page), '<!DOCTYPE html><html><head><title>Jellyfin</title><script defer src="jellypass-loader.js" data-jellypass-loader></script></head><body></body></html>');
    assert.throws(() => injectLoader(injectLoader(page)), /already has/);
    assert.throws(() => injectLoader('<html><body></body></html>'), /no <\/head>/);
  });

  it('takes only lower-case host names, with at most one * in the first label', () => {
    assert.deepEqual(parseHosts(' jelly-*.example.org , exact.example.org '), ['jelly-*.example.org', 'exact.example.org']);
    for (const bad of ['', ' , ', 'Jelly-*.example.org', 'jelly-*', 'localhost', '*.*.example.org', 'jelly.*.example.org', 'jelly-**.example.org', 'https://jelly.example.org', 'jelly.example.org:443', 'jelly.example.org/']) {
      assert.throws(() => parseHosts(bad), /--hosts/, bad);
    }
  });
});
