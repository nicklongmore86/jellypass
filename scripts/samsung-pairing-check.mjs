#!/usr/bin/env node
/**
 * End-to-end check of TV pairing on the Samsung app (docs/tv-addon.md, "Pairing on the Samsung app"), headless, with
 * disposable data only. For each Jellyfin image it starts a throwaway Jellyfin container, a JellyPass built from this
 * checkout (dist/) with a fresh state file, and a TLS front for the household addresses; it then opens the packaged
 * app's page (the pinned Jellyfin web with jellyfin-tizen's page changes and the JellyPass loader) on a file:// origin
 * in a headless Chromium, as the TV would, and a second browser as the phone. It never talks to a TV or a real server.
 *
 *   PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core CHROME=/path/to/chrome \
 *   JELLYFIN_WEB_DIST=~/.cache/jellypass-samsung/jellyfin-web/dist JELLYFIN_TIZEN=~/.cache/jellypass-samsung/jellyfin-tizen \
 *   SHOTS=/some/dir node scripts/samsung-pairing-check.mjs jellyfin/jellyfin:10.11.11 jellyfin/jellyfin:12.4.20261026-211555
 *
 * JELLYFIN_WEB_DIST and JELLYFIN_TIZEN are what tv/samsung/build-wgt.sh leaves in its cache (Jellyfin web built at the
 * pinned tag, and jellyfin-tizen's checkout). Run `pnpm build` first. It prints one line per check (never a secret, a
 * code or a token) and exits 1 if any fails. playwright-core is not a dependency of this repository.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { buildLoader, injectLoader } from '../tv/samsung/build-loader.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const dist = (name) => import(pathToFileURL(path.join(ROOT, 'dist', name)).href);
const { AccessService } = await dist('access-service.js');
const { JellyfinClient } = await dist('jellyfin.js');
const { makeServers } = await dist('server.js');
const { GrantStore } = await dist('store.js');

const CORE = process.env.PLAYWRIGHT_CORE;
const WEB_DIST = process.env.JELLYFIN_WEB_DIST;
const TIZEN = process.env.JELLYFIN_TIZEN;
const SHOTS = process.env.SHOTS;
const IMAGES = process.argv.slice(2);
if (!CORE || !WEB_DIST || !TIZEN || !IMAGES.length) {
  console.error('Set PLAYWRIGHT_CORE, JELLYFIN_WEB_DIST and JELLYFIN_TIZEN, and name at least one Jellyfin image.');
  process.exit(2);
}
const { chromium } = (await import(pathToFileURL(path.join(CORE, 'index.js')).href)).default;

const GROVE = 'media-grove.example.test';
const MILL = 'media-mill.example.test';
const HOUSEHOLD_PASSWORD = 'synthetic household passphrase';
const ADMIN_TOKEN = 'e2e-admin-secret';
const SECRET_KEY = `jellypass-device:https://${GROVE}`;
const USERS = { Ann: 'ann-pass-1', Bob: 'bob-pass-1', Cid: 'cid-pass-1' };
const TV_VIEW = { width: 1280, height: 720 };
const TV_VIEW_1080 = { width: 1920, height: 1080 };
/** jsQR (a dev dependency), run in a page to read a QR code from a screenshot: an independent decoder. */
const JSQR = readFileSync(path.join(ROOT, 'node_modules', 'jsqr', 'dist', 'jsQR.js'), 'utf8');
/** A Tizen 5.5 set's User-Agent (Chromium 69): Jellyfin web reads the Tizen version from it. */
const TIZEN_AGENT = 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 5.5) AppleWebKit/537.36 (KHTML, like Gecko) 69.0.3497.106.1/5.5 TV Safari/537.36';

let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : ` (${detail})`}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(what, test, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      if (await test()) return true;
    } catch {
      // Not yet.
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}

async function jf(base, pathname, { method = 'GET', token, body } = {}) {
  const auth = `MediaBrowser Client="jellypass-e2e", Device="e2e", DeviceId="jellypass-e2e", Version="1.0"${token ? `, Token="${token}"` : ''}`;
  const response = await fetch(`${base}${pathname}`, { method, headers: { Authorization: auth, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  if (!response.ok) throw new Error(`${method} ${pathname}: ${response.status}`);
  const text = await response.text();
  return text ? JSON.parse(text) : undefined;
}

/** A fresh Jellyfin in a container (removed afterwards): its address, an administrator token and the users' ids. */
async function startJellyfin(image, tmp) {
  const port = 18300 + Math.floor(Math.random() * 500);
  const name = `jp-pair-e2e-${process.pid}-${port}`;
  execFileSync('docker', ['run', '-d', '--rm', '--name', name, '-p', `127.0.0.1:${port}:8096`, '--tmpfs', '/config', '--tmpfs', '/cache', image], { stdio: 'ignore' });
  const stop = () => { try { execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore' }); } catch { /* gone */ } };
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitFor('Jellyfin', async () => { await jf(base, '/Startup/User'); return true; }, 120_000);
    await jf(base, '/Startup/Configuration', { method: 'POST', body: { UICulture: 'en-US', MetadataCountryCode: 'US', PreferredMetadataLanguage: 'en' } });
    await jf(base, '/Startup/User', { method: 'POST', body: { Name: 'admin', Password: 'e2e-admin-password' } });
    await jf(base, '/Startup/Complete', { method: 'POST' });
    const token = (await jf(base, '/Users/AuthenticateByName', { method: 'POST', body: { Username: 'admin', Pw: 'e2e-admin-password' } })).AccessToken;
    const ids = {};
    for (const [user, password] of Object.entries(USERS)) {
      const created = await jf(base, '/Users/New', { method: 'POST', token, body: { Name: user, Password: password } });
      ids[user] = created.Id;
      // Jellyfin 10.11 hides new users from /Users/Public until IsHidden is false.
      const policy = (await jf(base, `/Users/${created.Id}`, { token })).Policy;
      await jf(base, `/Users/${created.Id}/Policy`, { method: 'POST', token, body: { ...policy, IsHidden: false } });
    }
    const version = (await jf(base, '/System/Info/Public')).Version;
    return { base, token, ids, version, stop };
  } catch (error) {
    stop();
    throw error;
  }
}

/** JellyPass from dist/, households grove (household sign-in on, TV on) and mill (sign-in off, TV on). */
async function startJellyPass(jellyfin, tmp) {
  const store = new GrantStore(path.join(tmp, 'grants.json'));
  await store.load();
  await store.upsertGroup({ id: 'grove', name: 'Grove', userIds: [jellyfin.ids.Ann, jellyfin.ids.Bob] });
  await store.upsertGroup({ id: 'mill', name: 'Mill', userIds: [jellyfin.ids.Cid] });
  for (const id of ['grove', 'mill']) await store.setHouseholdFeatures(id, { appEnabled: true, tvAddonEnabled: true });
  const servers = makeServers(new AccessService(new JellyfinClient(jellyfin.base, jellyfin.token), store), { webhook: 'e2e-webhook', admin: ADMIN_TOKEN }, undefined, {
    householdGateway: { jellyfinUrl: jellyfin.base, domain: 'example.test', hostPrefix: 'media-', loginFailureDelayMs: 0, tvAddon: true },
    householdLogin: { store, scrypt: { N: 1024, r: 8, p: 1, keyLength: 32 } },
  });
  await servers.householdLogin.ready;
  await Promise.all([servers.member, servers.admin].map((server) => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))));
  const adminPort = servers.admin.address().port;
  const admin = async (method, pathname, body) => {
    const response = await fetch(`http://127.0.0.1:${adminPort}${pathname}`, { method, headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, json: await response.json().catch(() => undefined) };
  };
  if ((await admin('PUT', '/v1/groups/grove/household-login/password', { password: HOUSEHOLD_PASSWORD })).status !== 200) throw new Error('password not set');
  if ((await admin('PUT', '/v1/groups/grove/household-login', { required: true })).status !== 200) throw new Error('sign-in not turned on');
  const close = async () => {
    servers.householdLogin.close();
    await Promise.all([servers.member, servers.admin].map((server) => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); }));
    store.close?.();
  };
  return { memberPort: servers.member.address().port, admin, close };
}

/** A TLS front for *.example.test on a local port, passing the bytes to JellyPass's member listener (HTTP/1.1). */
async function startTls(tmp, memberPort) {
  const key = path.join(tmp, 'tls.key');
  const cert = path.join(tmp, 'tls.crt');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1', '-subj', '/CN=example.test',
    '-addext', 'subjectAltName=DNS:*.example.test', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const sockets = new Set();
  const server = tls.createServer({ key: readFileSync(key), cert: readFileSync(cert), ALPNProtocols: ['http/1.1'] }, (socket) => {
    const upstream = net.connect(memberPort, '127.0.0.1');
    sockets.add(socket);
    sockets.add(upstream);
    const end = () => { socket.destroy(); upstream.destroy(); };
    socket.on('error', end).on('close', end);
    upstream.on('error', end).on('close', end);
    socket.pipe(upstream).pipe(socket);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: server.address().port, close: () => { for (const socket of sockets) socket.destroy(); return new Promise((resolve) => server.close(resolve)); } };
}

/**
 * The packaged app's page, as jellyfin-tizen's gulp step and tv/samsung/build-wgt.sh make it: Jellyfin web in www/, its
 * page with the CSP meta, `appMode`, webapis.js and tizen.js before the main bundle, and the JellyPass loader.
 */
async function buildApp(tmp) {
  const app = path.join(tmp, 'app');
  const www = path.join(app, 'www');
  cpSync(WEB_DIST, www, { recursive: true });
  cpSync(path.join(TIZEN, 'tizen.js'), path.join(app, 'tizen.js'));
  let page = readFileSync(path.join(www, 'index.html'), 'utf8');
  const main = page.search(/<script[^>]*src="main\./);
  if (main < 0) throw new Error('no main bundle in index.html');
  page = `${page.slice(0, main)}<script src="$WEBAPIS/webapis/webapis.js"></script><script>window.appMode='cordova';</script><script src="../tizen.js" defer></script>${page.slice(main)}`;
  page = page.replace('</head>', '<meta http-equiv="Content-Security-Policy" content="default-src * \'self\' \'unsafe-inline\' \'unsafe-eval\' data: gap: file: filesystem: ws: wss:;"></head>');
  writeFileSync(path.join(www, 'index.html'), injectLoader(page));
  writeFileSync(path.join(www, 'jellypass-loader.js'), await buildLoader({ hosts: [GROVE, MILL] }));
  return pathToFileURL(path.join(www, 'index.html')).href;
}

/** What tizen.js and the page need from the Tizen runtime, as stubs. */
const TIZEN_STUBS = () => {
  window.tizen = {
    application: { getCurrentApplication: () => ({ appInfo: { version: '0.0.1' }, exit() {} }) },
    systeminfo: { getPropertyValue: (_name, done) => done({ resolutionWidth: 1280, resolutionHeight: 720 }) },
    tvinputdevice: { registerKey() {}, unregisterKey() {} },
  };
  window.webapis = { productinfo: {} };
};

/**
 * The code's screen on the packaged app's own page (Jellyfin web's TV layout and the add-on's stylesheet), drawn with a
 * made-up view for an ordinary address and for the longest one a household can have (a 253-character host), at
 * 1280x720 and 1920x1080: nothing of it off the screen, and its QR code read back exactly from a screenshot.
 */
async function checkLayout(appUrl) {
  const css = readFileSync(path.join(ROOT, 'dist', 'tv', readdirSync(path.join(ROOT, 'dist', 'tv')).find((name) => name.endsWith('.css'))), 'utf8');
  const screen = (await build({
    stdin: { contents: `import { TvPairingScreen } from ${JSON.stringify(path.join(ROOT, 'tv', 'src', 'tv-pairing-screen.ts'))}; window.__drawPairing = (view) => new TvPairingScreen(document, { view, press() {}, back() {} }).update();`, resolveDir: ROOT, loader: 'ts' },
    bundle: true, format: 'iife', target: 'es2017', write: false,
  })).outputFiles[0].text;
  const longest = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(53), 'example'].join('.');
  const browser = await chromium.launch({ executablePath: process.env.CHROME, headless: true, args: ['--allow-file-access-from-files'] });
  try {
    for (const viewport of [TV_VIEW, TV_VIEW_1080]) {
      for (const [name, host] of [['ordinary', GROVE], ['longest', longest]]) {
        const context = await browser.newContext({ viewport, userAgent: TIZEN_AGENT });
        await context.addInitScript(TIZEN_STUBS);
        const page = await context.newPage();
        await page.goto(appUrl);
        await page.waitForFunction(() => document.documentElement.classList.contains('layout-tv'), undefined, { timeout: 30_000 });
        await page.addStyleTag({ content: css });
        await page.addScriptTag({ content: screen });
        const view = { kind: 'code', code: 'BCDF-GHJK', address: `https://${host}/jellypass/household/pair`, minutes: 10, trouble: false };
        await page.evaluate((drawn) => window.__drawPairing(drawn), view);
        await sleep(300);
        const outside = await page.evaluate(() => [...document.querySelectorAll('[data-jellypass-tv-pairing] *')].filter((node) => {
          const box = node.getBoundingClientRect();
          return box.width > 0 && (box.left < 0 || box.top < 0 || box.right > innerWidth || box.bottom > innerHeight);
        }).length);
        const label = `${viewport.width}x${viewport.height}-${name}`;
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `layout-${label}.png`) });
        const png = await page.screenshot();
        await page.setContent('<canvas></canvas>');
        await page.addScriptTag({ content: JSQR });
        const read = await page.evaluate(async (data) => {
          const image = new Image();
          image.src = `data:image/png;base64,${data}`;
          await image.decode();
          const canvas = document.querySelector('canvas');
          canvas.width = image.width;
          canvas.height = image.height;
          const context = canvas.getContext('2d');
          context.drawImage(image, 0, 0);
          const found = window.jsQR(context.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
          return found ? found.data : null;
        }, png.toString('base64'));
        check(`layout ${label}: the code, address and QR code fit on the screen, and the QR code reads back exactly`, outside === 0 && read === `${view.address}#${view.code}`, `outside ${outside}, read ${read === null ? 'nothing' : read.length}`);
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
}

async function runImage(image) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'jp-pair-e2e-'));
  const cleanups = [() => rmSync(tmp, { recursive: true, force: true })];
  const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${label}-${name}.png`) }); };
  let tv;
  let phonePage;
  let label = image.replace(/^.*:/, '').replace(/\..*$/, '').replace(/[^0-9a-z]/gi, '');
  try {
    const jellyfin = await startJellyfin(image, tmp);
    cleanups.unshift(jellyfin.stop);
    label = `jf${jellyfin.version.replace(/\./g, '_')}`;
    console.log(`--- ${image} (Jellyfin ${jellyfin.version})`);
    const jellypass = await startJellyPass(jellyfin, tmp);
    cleanups.unshift(jellypass.close);
    const front = await startTls(tmp, jellypass.memberPort);
    cleanups.unshift(front.close);
    const appUrl = await buildApp(tmp);
    const args = [`--host-resolver-rules=MAP *.example.test 127.0.0.1:${front.port}`];
    const profile = path.join(tmp, 'tv-profile');
    const errors = [];
    let directAttempts = 0;
    /** Loads of the packaged page in the TV's current context (its first start counts as one). */
    let pageLoads = 0;
    const launchTv = async (viewport = TV_VIEW) => {
      if (tv) await tv.context.close().catch(() => undefined);
      pageLoads = 0;
      // A packaged Tizen app may read its own files, so Chromium sends its origin as `file://` (docs/tv-addon.md, "The
      // app's origin"); Jellyfin web reads its config.json that way. This flag gives the page the same.
      const context = await chromium.launchPersistentContext(profile, { executablePath: process.env.CHROME, headless: true, ignoreHTTPSErrors: true, viewport, userAgent: TIZEN_AGENT, args: [...args, '--allow-file-access-from-files'] });
      await context.addInitScript(TIZEN_STUBS);
      // Jellyfin web tries the LocalAddress Jellyfin reports (here the container's) before the address it was given. A
      // deployment must not let members reach Jellyfin directly (the self-check's direct-origin check), so neither can
      // the TV here: only the household addresses answer, and the attempts are counted.
      await context.route((url) => /^https?:$/.test(url.protocol) && !url.hostname.endsWith('.example.test'), (route) => {
        directAttempts += 1;
        return route.abort('addressunreachable');
      });
      if (process.env.E2E_DEBUG_FOCUS) {
        await context.addInitScript(() => document.addEventListener('focusin', (event) => console.log(`focusin ${event.target.tagName}.${event.target.className} ${new Error().stack.split('\n').slice(2, 7).map((line) => line.replace(/^.*\/www\//, '').trim()).join(' | ')}`), true));
      }
      const page = context.pages()[0] ?? await context.newPage();
      // DOMContentLoaded, not load: the deferred loader (and so the offer) runs before it, while load may come much later.
      page.on('domcontentloaded', () => { pageLoads += 1; });
      page.on('pageerror', (error) => { errors.push(error.name); if (process.env.E2E_DEBUG) console.log(`pageerror: ${String(error.stack).slice(0, 600)}`); });
      // E2E_DEBUG=1 prints the page's console (a local debugging aid: it may show addresses, never run it in CI).
      if (process.env.E2E_DEBUG) page.on('console', (message) => console.log(`console.${message.type()}: ${message.text().slice(0, 300)}`));
      if (process.env.E2E_DEBUG) {
        page.on('response', async (response) => {
          if (!/users\/public/i.test(response.url())) return;
          const request = response.request();
          const names = await response.json().then((body) => body.map((user) => user.Name).join(','), () => '-');
          console.log(`debug net: ${request.method()} ${response.url().replace(/^https:\/\/[^/]+/, '')} ${response.status()} device=${Boolean(request.headers()['x-jellypass-device'])} names=${names}`);
        });
      }
      if (process.env.E2E_DEBUG) {
        page.on('requestfailed', (request) => console.log(`debug failed: ${request.method()} ${request.url().replace(/\?.*$/, '')} ${request.failure() && request.failure().errorText}`));
        page.on('response', (response) => { if (response.status() >= 400) console.log(`debug status: ${response.request().method()} ${response.url().replace(/\?.*$/, '')} ${response.status()} acao=${response.headers()['access-control-allow-origin']}`); });
      }
      tv = { context, page };
      await page.goto(appUrl);
      return { context, page };
    };
    const phoneBrowser = await chromium.launch({ executablePath: process.env.CHROME, headless: true, args });
    cleanups.unshift(() => phoneBrowser.close());
    const phone = await (await phoneBrowser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 } })).newPage();
    phonePage = phone;
    /** The text of the QR code in a screenshot of `page`, read by jsQR in a page of its own; null if none is read. */
    const readQr = async (page) => {
      const png = await page.screenshot();
      const reader = await phoneBrowser.newPage();
      try {
        await reader.setContent('<canvas></canvas>');
        await reader.addScriptTag({ content: JSQR });
        return await reader.evaluate(async (data) => {
          const image = new Image();
          image.src = `data:image/png;base64,${data}`;
          await image.decode();
          const canvas = document.querySelector('canvas');
          canvas.width = image.width;
          canvas.height = image.height;
          const context = canvas.getContext('2d');
          context.drawImage(image, 0, 0);
          const found = window.jsQR(context.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
          return found ? found.data : null;
        }, png.toString('base64'));
      } finally {
        await reader.close();
      }
    };
    let phoneSignedIn = false;
    /**
     * Approves `code` on the phone page opened at `link`. `until`: 'paired' waits for the page to say the TV is paired;
     * 'failed' for it to say the TV didn't connect (the code field back); 'none' returns once it waits for the TV.
     */
    const approveOnPhone = async (code, shots, link = `https://${GROVE}/jellypass/household/pair#${code}`, until = 'paired') => {
      // A fresh load each time, as from a new tab: a goto that changes only the hash would keep the page as it was.
      await phone.goto('about:blank');
      await phone.goto(link);
      if (!phoneSignedIn) {
        await phone.waitForSelector('#unlock:not([hidden])');
        if (shots) await shot(phone, '03a-phone-password');
        await phone.fill('#password', HOUSEHOLD_PASSWORD);
        await phone.click('#unlock-submit');
        phoneSignedIn = true;
      }
      await phone.waitForSelector('#confirm:not([hidden])');
      check('the phone page shows the very code to approve (kept through the household password)', (await phone.textContent('#shown-code')) === code);
      if (shots) await shot(phone, '03-phone-confirm');
      await phone.click('#approve');
      await phone.waitForSelector('#waiting:not([hidden])');
      if (shots) await shot(phone, '04a-phone-waiting');
      if (until === 'none') return;
      if (until === 'failed') {
        await phone.waitForSelector('#enter:not([hidden])', { timeout: 45_000 });
        return;
      }
      await phone.waitForSelector('#done:not([hidden])');
      check('the phone page says the TV is paired (after the TV claimed it, not at Approve)', (await phone.textContent('#done')).includes('Your TV is paired') && (await phone.textContent('#done')).includes('Choose your profile on the TV.'));
      if (shots) await shot(phone, '04-phone-done');
    };
    const screenKind = (page) => page.evaluate(() => { const root = document.querySelector('[data-jellypass-tv-pairing]'); return root ? root.getAttribute('data-jellypass-tv-pairing') : null; });
    const hasSecret = (page) => page.evaluate((key) => /^jpd_[A-Za-z0-9_-]{43}$/.test(localStorage.getItem(key) || ''), SECRET_KEY);
    const profiles = (page) => page.evaluate(() => [...document.querySelectorAll('#loginPage:not(.hide) #divUsers .card .cardText')].map((node) => node.textContent));
    const hash = (page) => page.evaluate(() => location.hash);
    /** Jellyfin web's first start: Select Server, Add Server, the household's address. */
    const addServer = async (page, host) => {
      await page.waitForSelector('text=Add Server', { timeout: 60_000 });
      await page.click('text=Add Server');
      await page.waitForSelector('#txtServerHost', { state: 'visible', timeout: 30_000 });
      await page.fill('#txtServerHost', `https://${host}`);
      await page.press('#txtServerHost', 'Enter');
    };
    const signInAs = async (page, name) => {
      await page.evaluate((who) => { const card = [...document.querySelectorAll('#loginPage:not(.hide) #divUsers .card')].find((node) => node.textContent.includes(who)); card.focus(); card.click(); }, name);
      await page.waitForSelector('#loginPage:not(.hide) #txtManualPassword', { state: 'visible' });
      await page.fill('#loginPage:not(.hide) #txtManualPassword', USERS[name]);
      await page.press('#loginPage:not(.hide) #txtManualPassword', 'Enter');
      await waitFor('home', async () => /^#\/home/.test(await hash(page)), 30_000);
    };

    // 1. A clean start: add the household's address, and its login page offers pairing.
    tv = await launchTv();
    await addServer(tv.page, GROVE);
    await waitFor('the pairing offer', async () => (await screenKind(tv.page)) === 'offer', 60_000);
    check('clean start: the household\'s login page offers pairing', true);
    await sleep(1500);
    const active = await tv.page.evaluate(() => { const el = document.activeElement; return el ? `${el.tagName}#${el.id}.${el.className}` : 'none'; });
    check('the offer\'s button has the focus', active.includes('jellypass-tv-pairing-button'), active);
    await shot(tv.page, '01-offer');

    // 2. OK for a code; the phone approves it; the TV lists the household's profiles.
    await tv.page.keyboard.press('Enter');
    await waitFor('a code', async () => (await screenKind(tv.page)) === 'code');
    const code = await tv.page.textContent('.jellypass-tv-pairing-code');
    check('the code is shown as XXXX-XXXX with the address to open', /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/.test(code)
      && (await tv.page.textContent('.jellypass-tv-pairing-address')) === `https://${GROVE}/jellypass/household/pair`);
    await shot(tv.page, '02-code');
    const link = await readQr(tv.page);
    check('the QR code on the TV (1280x720) reads as the approval address with the code after #', link === `https://${GROVE}/jellypass/household/pair#${code}`, link ?? 'unreadable');
    // The phone opens what the QR code holds, as a camera app would, and enters the household password first.
    await approveOnPhone(code, true, link ?? undefined);
    await waitFor('the profile list', async () => (await profiles(tv.page)).length === 2, 30_000);
    check('after approval the pairing screen is gone and the household\'s profiles are listed', (await screenKind(tv.page)) === null && JSON.stringify((await profiles(tv.page)).sort()) === '["Ann","Bob"]');
    check('the device secret is kept for the household\'s exact address', await hasSecret(tv.page));
    await shot(tv.page, '05-profiles');

    // 3. A profile signs in as usual.
    await signInAs(tv.page, 'Ann');
    check('Ann signs in and Home opens', true);
    await shot(tv.page, '06-home');

    // 4. Restart: the app opens signed in, with no pairing screen.
    await tv.context.close();
    tv = await launchTv();
    await waitFor('home after a restart', async () => /^#\/home/.test(await hash(tv.page)), 60_000);
    check('after a restart the TV is still signed in (Home), with no pairing screen', (await screenKind(tv.page)) === null);
    await shot(tv.page, '07-after-restart');

    // 5. Switch profile: sign out of Ann; the login page lists the profiles at once; Bob signs in.
    await tv.page.evaluate(() => { location.hash = '#/mypreferencesmenu'; });
    await tv.page.waitForSelector('.btnLogout.listItem-border', { state: 'attached', timeout: 30_000 });
    await tv.page.locator('.btnLogout.listItem-border').scrollIntoViewIfNeeded();
    await tv.page.click('.btnLogout.listItem-border');
    // The Samsung app is a multi-server app: signing out goes to Select Server, where the household's server is chosen.
    await waitFor('Select Server', async () => /^#\/selectserver/.test(await hash(tv.page)), 30_000);
    await tv.page.click('.card');
    // In the TV layout a server opens a menu: Connect.
    await tv.page.click('.actionSheetMenuItem:has-text("Connect")');
    await waitFor('the profile list after signing out', async () => (await profiles(tv.page)).length === 2, 30_000);
    check('signing out of a profile lists the profiles again, with no pairing screen', (await screenKind(tv.page)) === null);
    await shot(tv.page, '08-switch-profile');
    await signInAs(tv.page, 'Bob');
    check('Bob signs in (switch profile)', true);

    // 6. The administrator signs the TV out while Home is open: without a restart, the TV reaches the login page and
    // offers a new code (its status is read about once a minute while signed in).
    const listed = await jellypass.admin('GET', '/v1/groups/grove/household-login');
    const device = (listed.json?.devices ?? []).find((entry) => entry.label === 'Samsung TV' || entry.label === 'TV');
    check('the paired TV is listed in the admin site', Boolean(device), JSON.stringify((listed.json?.devices ?? []).map((entry) => entry.label)));
    check('Home is open', /^#\/home/.test(await hash(tv.page)), await hash(tv.page));
    check('no uncaught page errors on the TV up to the sign-out', errors.length === 0, errors.join(', '));
    errors.length = 0;
    const signedOutAt = Date.now();
    await jellypass.admin('DELETE', `/v1/groups/grove/household-login/devices/${device.id}`);
    await waitFor('the offer after the sign-out, without a restart', async () => (await screenKind(tv.page)) === 'offer', 100_000);
    const noticed = Math.round((Date.now() - signedOutAt) / 1000);
    check('signed out in the admin site while Home is open: the TV reaches the login page and offers pairing, without a restart', /^#\/login/.test(await hash(tv.page)), await hash(tv.page));
    console.log(`INFO  the TV noticed the sign-out after ${noticed} s (Jellyfin web's uncaught errors before its new start: ${errors.join(', ') || 'none'})`);
    errors.length = 0;
    check('the refused secret was deleted', !(await hasSecret(tv.page)));
    await tv.page.keyboard.press('Enter');
    await waitFor('a new code', async () => (await screenKind(tv.page)) === 'code');
    check('OK shows a new code', (await tv.page.textContent('.jellypass-tv-pairing-code')) !== code);
    await shot(tv.page, '09-revoked-new-code');

    // 7. Back during a poll: the claim in flight (approved, so its answer is "paired") is held until after Back.
    const secondCode = await tv.page.textContent('.jellypass-tv-pairing-code');
    let held;
    const heldClaim = new Promise((resolve) => { held = resolve; });
    await tv.page.route('**/jellypass/household/v1/pairings/claim', (route) => held(route));
    await approveOnPhone(secondCode, false, undefined, 'none');
    const route = await heldClaim;
    await tv.page.keyboard.press('Escape');
    await waitFor('the offer after Back', async () => (await screenKind(tv.page)) === 'offer');
    await route.continue();
    await sleep(3000);
    check('Back during a poll: the late "paired" answer does nothing (offer, no secret, no profiles)', (await screenKind(tv.page)) === 'offer' && !(await hasSecret(tv.page)) && (await profiles(tv.page)).length === 0);
    await tv.page.unroute('**/jellypass/household/v1/pairings/claim');
    await shot(tv.page, '10-back-during-poll');

    // 7b. Back on the TV first, then the old code approved on the phone: the phone waits, then says the TV didn't
    // connect and offers the code field at once; a new code typed there (no household password again) pairs.
    await tv.page.keyboard.press('Enter');
    await waitFor('a third code', async () => (await screenKind(tv.page)) === 'code');
    const thirdCode = await tv.page.textContent('.jellypass-tv-pairing-code');
    await tv.page.keyboard.press('Escape');
    await waitFor('the offer after Back', async () => (await screenKind(tv.page)) === 'offer');
    const approvedAt = Date.now();
    await approveOnPhone(thirdCode, false, undefined, 'failed');
    const note = await phone.textContent('#enter-note');
    check('Back, then approve: the phone says the TV didn\'t connect, so it isn\'t paired, and offers the code field', note === 'Your TV didn\u2019t connect, so it isn\u2019t paired. Show a new code on the TV and enter it here.'
      && (await phone.inputValue('#code')) === '' && (await phone.evaluate(() => document.activeElement && document.activeElement.id)) === 'code', note);
    console.log(`INFO  the phone said it failed ${Math.round((Date.now() - approvedAt) / 1000)} s after Approve`);
    check('no session was made for the old code', !(await hasSecret(tv.page)) && (await jellypass.admin('GET', '/v1/groups/grove/household-login')).json.devices.filter((entry) => entry.label === 'Samsung TV').length <= 1);
    await shot(phone, '14-phone-failed-empty-field');
    await tv.page.keyboard.press('Escape');
    check('Back again puts the screen away, showing Jellyfin\'s own login page', (await screenKind(tv.page)) === null);
    // The login page reached again (Select Server, Connect) offers pairing again.
    await tv.page.evaluate(() => { location.hash = '#/selectserver'; });
    await tv.page.click('.card');
    await tv.page.click('.actionSheetMenuItem:has-text("Connect")');
    await waitFor('the offer again', async () => (await screenKind(tv.page)) === 'offer', 30_000);
    await sleep(1000);
    await tv.page.keyboard.press('Enter');
    await waitFor('a fourth code', async () => (await screenKind(tv.page)) === 'code');
    const fourthCode = await tv.page.textContent('.jellypass-tv-pairing-code');
    // Typed on the phone in lower case, as a person would: the hyphen comes with the fourth letter.
    await phone.click('#code');
    await phone.keyboard.type(fourthCode.slice(0, 4).toLowerCase());
    check('typing four letters on the phone shows them in capitals with the hyphen', (await phone.inputValue('#code')) === `${fourthCode.slice(0, 4)}-`, await phone.inputValue('#code'));
    await shot(phone, '15-phone-half-filled-field');
    await phone.keyboard.type(fourthCode.slice(5).toLowerCase());
    check('the whole code typed reads as on the TV', (await phone.inputValue('#code')) === fourthCode, await phone.inputValue('#code'));
    await phone.keyboard.press('Backspace');
    await phone.keyboard.press('Backspace');
    await phone.keyboard.press('Backspace');
    await phone.keyboard.press('Backspace');
    await phone.keyboard.press('Backspace');
    check('backspace across the hyphen takes the letter before it', (await phone.inputValue('#code')) === fourthCode.slice(0, 3), await phone.inputValue('#code'));
    await phone.keyboard.type(`${fourthCode.slice(3, 4)} ${fourthCode.slice(5)}`);
    check('a space typed anyway is dropped', (await phone.inputValue('#code')) === fourthCode, await phone.inputValue('#code'));
    await phone.keyboard.press('Enter');
    await phone.waitForSelector('#confirm:not([hidden])');
    check('the new code from the same page, without the household password', (await phone.textContent('#shown-code')) === fourthCode && (await phone.isHidden('#unlock')));
    await phone.click('#approve');
    await phone.waitForSelector('#done:not([hidden])');
    await waitFor('the profile list after the new code', async () => (await profiles(tv.page)).length === 2, 30_000);
    check('the new code pairs: the phone says so and the TV lists the profiles', (await phone.textContent('#done')).includes('Your TV is paired') && (await hasSecret(tv.page)));
    await shot(phone, '16-phone-paired-after-new-code');
    await tv.context.close();

    // 8. A household with household sign-in off: no change at all.
    rmSync(profile, { recursive: true, force: true });
    tv = await launchTv();
    await addServer(tv.page, MILL);
    await waitFor('mill\'s profile list', async () => (await profiles(tv.page)).length === 1, 60_000);
    const addonLoaded = () => tv.page.evaluate(() => Boolean(document.querySelector('script[data-jellypass-tv]')));
    const loaded = await waitFor('the add-on on mill\'s login page', addonLoaded, 20_000).then(() => true, () => false);
    await sleep(3000);
    const millScreen = await screenKind(tv.page);
    check('sign-in off: the add-on is loaded, the profiles are listed, and no pairing screen is drawn', loaded && millScreen === null, `add-on ${loaded}, screen ${millScreen}`);
    check('sign-in off: the page is never loaded again', pageLoads === 1, String(pageLoads));
    await shot(tv.page, '11-signin-off');

    // 8a. First connection from another household: signed in to mill, then grove added and connected to in the running
    // app (both households share one Jellyfin, so its one saved server entry gets grove's address). The loader loads the
    // page again once, and grove's login page offers pairing, without a restart.
    await signInAs(tv.page, 'Cid');
    await sleep(1500);
    await tv.page.evaluate(() => { location.hash = '#/selectserver'; });
    await addServer(tv.page, GROVE);
    const fromSignedIn = await waitFor('grove\'s offer without a restart', async () => (await screenKind(tv.page)) === 'offer', 45_000).then(() => true, () => false);
    check('signed in to another household, then this one added: its login page offers pairing without a restart (one reload)', fromSignedIn && pageLoads === 2 && /^#\/login/.test(await hash(tv.page)), `offer ${fromSignedIn}, loads ${pageLoads}, ${await hash(tv.page)}`);
    await shot(tv.page, '12-first-connection-from-signed-in');
    await tv.context.close();

    // 8b. The same from another household's login page, at 1920x1080: the code's QR code is read there too.
    rmSync(profile, { recursive: true, force: true });
    tv = await launchTv(TV_VIEW_1080);
    await addServer(tv.page, MILL);
    await waitFor('mill\'s profile list', async () => (await profiles(tv.page)).length === 1, 60_000);
    await sleep(2000);
    await tv.page.evaluate(() => { location.hash = '#/selectserver'; });
    await addServer(tv.page, GROVE);
    const fromLogin = await waitFor('grove\'s offer without a restart', async () => (await screenKind(tv.page)) === 'offer', 45_000).then(() => true, () => false);
    check('at another household\'s login page, then this one added: its login page offers pairing without a restart (one reload)', fromLogin && pageLoads === 2, `offer ${fromLogin}, loads ${pageLoads}`);
    await tv.page.keyboard.press('Enter');
    await waitFor('a code at 1080p', async () => (await screenKind(tv.page)) === 'code');
    const code1080 = await tv.page.textContent('.jellypass-tv-pairing-code');
    const link1080 = await readQr(tv.page);
    check('the QR code on the TV (1920x1080) reads as the approval address with the code after #', link1080 === `https://${GROVE}/jellypass/household/pair#${code1080}`, link1080 ?? 'unreadable');
    await shot(tv.page, '13-code-1080');
    await tv.page.keyboard.press('Escape');
    await waitFor('the offer after Back', async () => (await screenKind(tv.page)) === 'offer');
    check('Back takes the QR code away with the code', (await tv.page.evaluate(() => document.querySelectorAll('.jellypass-tv-pairing-qr').length)) === 0);
    await tv.page.keyboard.press('Escape');
    // Back to mill (sign-in off) from grove's login page: no reload, mill's profiles as before.
    await tv.page.evaluate(() => { location.hash = '#/selectserver'; });
    await addServer(tv.page, MILL);
    await waitFor('mill\'s profile list again', async () => (await profiles(tv.page)).length === 1, 60_000);
    await sleep(4000);
    check('to a household with sign-in off from this one: no reload, no screen, its profiles listed', pageLoads === 2 && (await screenKind(tv.page)) === null, `loads ${pageLoads}`);
    await tv.context.close();

    // 9. Jellyfin web in a browser on the household's address (as on LG): the add-on runs, the screen never does.
    await phone.goto(`https://${GROVE}/web/`);
    await waitFor('the browser\'s profile list', async () => (await phone.evaluate(() => document.querySelectorAll('#divUsers .card').length)) === 2, 60_000);
    const inBrowser = await phone.evaluate(() => ({ addon: Boolean(document.querySelector('script[data-jellypass-tv]')), screen: Boolean(document.querySelector('[data-jellypass-tv-pairing]')) }));
    check('in a browser (as on LG) the add-on is there and the pairing screen is not', inBrowser.addon && !inBrowser.screen, JSON.stringify(inBrowser));
    check('no uncaught page errors on the TV after its new start', errors.length === 0, errors.join(', '));
    console.log(`INFO  requests the TV app tried to send to Jellyfin's own address (refused here): ${directAttempts}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${image}: ${error.message.split('\n')[0]}`);
    if (tv) await shot(tv.page, 'failure').catch(() => undefined);
    if (phonePage) await shot(phonePage, 'failure-phone').catch(() => undefined);
    if (tv && process.env.E2E_DEBUG) {
      console.log(JSON.stringify(await tv.page.evaluate(() => ({ url: location.href, ready: document.readyState, active: document.activeElement && (document.activeElement.tagName + '#' + document.activeElement.id + '.' + document.activeElement.className), native: typeof window.NativeShell, api: typeof window.ApiClient, appMode: window.appMode, body: document.body.innerText.slice(0, 200) })).catch((e) => String(e))));
    }
  } finally {
    if (tv) await tv.context.close().catch(() => undefined);
    for (const cleanup of cleanups) {
      try { await cleanup(); } catch { /* best effort */ }
    }
  }
}

for (const image of IMAGES) await runImage(image);
{
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'jp-pair-layout-'));
  try {
    console.log('--- layout');
    await checkLayout(await buildApp(tmp));
  } catch (error) {
    failed += 1;
    console.log(`FAIL  layout: ${error.message.split('\n')[0]}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
