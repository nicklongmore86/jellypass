import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { connect } from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import { AccessService } from '../dist/access-service.js';
import { loadConfig } from '../dist/config.js';
import { JellyfinClient } from '../dist/jellyfin.js';
import { makeServers, makeSetupServer } from '../dist/server.js';
import { mergedEnvironment, missingRequired, readAdminTokenFile, settingsPaths, SettingsStore, setupRequired } from '../dist/settings.js';
import { MAX_RESPONSE_BYTES, SEERR_MEDIA_AVAILABLE, SEERR_WEBHOOK_TEMPLATE, SetupWizard } from '../dist/setup.js';
import { SETUP_APP_JS, SETUP_HTML } from '../dist/setup-ui.js';
import { GrantStore } from '../dist/store.js';
import { createSetupJellyfin, createSetupSeerr, createSetupTmdb, SECRETS } from './support/setup-fakes.mjs';
import { makeTempDir } from './support/temp-dir.mjs';

const ENTRYPOINT = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const BEARER = { Authorization: `Bearer ${SECRETS.adminToken}` };

/** Every value that must never leave the server: the fixed secrets, and those made during a test (keys, tokens). */
function assertNoSecret(text, extra = []) {
  for (const secret of [...Object.values(SECRETS), ...extra].filter(Boolean)) {
    assert.ok(!String(text).includes(secret), `a secret leaked: ${String(text).slice(0, 200)}`);
  }
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

function closeServer(server) {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

/** A setup-mode listener with a wizard over a fresh settings file; `answers` collects every response body. */
async function setupMode(t, { environment = {}, mode = 'setup' } = {}) {
  const directory = await makeTempDir(t, 'jfa-setup-');
  const file = path.join(directory, 'settings.json');
  const settings = await SettingsStore.load(file);
  const applied = [];
  const logs = [];
  const tmdb = await createSetupTmdb();
  const wizard = new SetupWizard({
    settings,
    environment,
    mode,
    adminTokenSource: 'file',
    adminToken: SECRETS.adminToken,
    apply: () => applied.push(Date.now()),
    tmdbBaseUrl: tmdb.url,
    log: (message, fields) => logs.push(JSON.stringify({ message, ...fields })),
  });
  const server = makeSetupServer({ setup: wizard, adminToken: SECRETS.adminToken });
  const base = await listen(server);
  const answers = [];
  t.after(async () => { await closeServer(server); await tmdb.close(); });
  const call = async (pathname, { method = 'POST', body, headers = BEARER } = {}) => {
    const response = await fetch(`${base}${pathname}`, {
      method,
      headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    answers.push(text);
    return { status: response.status, body: text ? JSON.parse(text) : undefined, headers: response.headers };
  };
  return { base, file, settings, wizard, applied, logs, answers, call, tmdb };
}

async function reviewedReplacement(call, base) {
  const webhook = (await call('/v1/setup', { method: 'GET' })).body.steps.seerr.webhook;
  return { jellypassUrl: base, ...(webhook ? { replace: true, expectedCurrentUrl: webhook.url,
    expectedState: webhook.currentState, expectedTargetUrl: base + '/webhooks/seerr' } : {}) };
}

describe('setup settings: stored settings under the environment', () => {
  it('lets every variable the environment sets win, and never lets a stored choice override HOUSEHOLD_DOMAIN', () => {
    const stored = { version: 1, createdAt: '2026-10-31T00:00:00.000Z', jellyfinUrl: 'http://stored:8096', jellyfinApiKey: 'stored-key', webhookToken: 'stored-webhook-token', householdGatewayEnabled: false, trustedProxies: '10.0.0.1' };
    const merged = mergedEnvironment({ JELLYFIN_URL: 'http://env:8096', HOUSEHOLD_DOMAIN: 'example.com', TRUSTED_PROXIES: ' ' }, stored, 'synthetic-file-token');
    assert.equal(merged.JELLYFIN_URL, 'http://env:8096');
    assert.equal(merged.JELLYFIN_API_KEY, 'stored-key');
    assert.equal(merged.WEBHOOK_TOKEN, 'stored-webhook-token');
    assert.equal(merged.HOUSEHOLD_GATEWAY_ENABLED, undefined);
    // A blank variable is not set, as loadConfig reads it.
    assert.equal(merged.TRUSTED_PROXIES, '10.0.0.1');
    assert.equal(merged.ADMIN_TOKEN, 'synthetic-file-token');
    assert.equal(mergedEnvironment({ ADMIN_TOKEN: 'env-admin' }, stored, 'synthetic-file-token').ADMIN_TOKEN, 'env-admin');
    assert.deepEqual(missingRequired(mergedEnvironment({}, undefined)), ['JELLYFIN_URL', 'JELLYFIN_API_KEY', 'WEBHOOK_TOKEN']);
    assert.deepEqual(missingRequired(merged), []);
    const config = loadConfig({ ...merged, HOUSEHOLD_DOMAIN: '' });
    assert.equal(config.jellyfinUrl, 'http://env:8096');
    assert.equal(config.jellyfinApiKey, 'stored-key');
    assert.equal(config.adminToken, 'synthetic-file-token');
    assert.equal(config.householdGatewayEnabled, false);
  });

  it('keeps the settings file next to the state file unless SETTINGS_FILE names another', () => {
    assert.deepEqual(settingsPaths({ STATE_FILE: '/srv/jp/grants.json' }), { settingsFile: '/srv/jp/settings.json', adminTokenFile: '/srv/jp/admin-token' });
    assert.deepEqual(settingsPaths({ STATE_FILE: '/srv/jp/grants.json', SETTINGS_FILE: '/etc/jp/settings.json' }), { settingsFile: '/etc/jp/settings.json', adminTokenFile: '/etc/jp/admin-token' });
  });

  it('creates no file by reading, writes it whole with mode 0600, and refuses a broken one without quoting it', async (t) => {
    const directory = await makeTempDir(t, 'jfa-settings-');
    const file = path.join(directory, 'settings.json');
    const settings = await SettingsStore.load(file);
    assert.equal(settings.current, undefined);
    await assert.rejects(stat(file), { code: 'ENOENT' });
    await settings.update(() => ({ jellyfinApiKey: 'stored-secret-key' }));
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(saved.version, 1);
    assert.ok(Date.parse(saved.createdAt));
    assert.equal((await SettingsStore.load(file)).current.jellyfinApiKey, 'stored-secret-key');
    await settings.update(() => ({ jellyfinApiKey: undefined }));
    assert.equal('jellyfinApiKey' in JSON.parse(await readFile(file, 'utf8')), false);
    await writeFile(file, JSON.stringify({ version: 1, createdAt: saved.createdAt, seerrApiKey: 42, webhookToken: 'leak-me-not' }));
    await assert.rejects(SettingsStore.load(file), (error) => /invalid seerrApiKey/.test(error.message) && !error.message.includes('leak-me-not'));
    await writeFile(file, '{"version":2}');
    await assert.rejects(SettingsStore.load(file), /unsupported version/);
  });

  it('makes the setup token file once, mode 0600, and reads the same token after', async (t) => {
    const directory = await makeTempDir(t, 'jfa-token-');
    const file = path.join(directory, 'admin-token');
    assert.equal(await readAdminTokenFile(file, { create: false }), undefined);
    const token = await readAdminTokenFile(file, { create: true });
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal(await readAdminTokenFile(file, { create: true }), token);
    await writeFile(file, 'short\n');
    await assert.rejects(readAdminTokenFile(file, { create: false }), /does not hold a setup token/);
  });
});

describe('setup wizard: authentication and setup mode', () => {
  it('needs ADMIN_TOKEN as a bearer token for every /v1/setup call; a cookie, a wrong token or none is 401', async (t) => {
    const { call } = await setupMode(t);
    for (const headers of [{}, { Authorization: 'Bearer wrong' }, { Cookie: '__Host-jellypass_session=anything; jellypass_session=anything' }, { Authorization: SECRETS.adminToken }]) {
      assert.equal((await call('/v1/setup', { method: 'GET', headers })).status, headers.Authorization === SECRETS.adminToken ? 200 : 401, JSON.stringify(headers));
      for (const step of ['jellyfin', 'seerr', 'webhook', 'secrets', 'tmdb', 'backfill', 'household', 'finish']) {
        const answer = await call(`/v1/setup/${step}`, { headers, body: {} });
        if (headers.Authorization !== SECRETS.adminToken) assert.deepEqual([answer.status, answer.body], [401, { error: 'unauthorized' }], step);
      }
    }
  });

  it('serves the wizard page, styles and health, and answers every other admin path 503 setup_required', async (t) => {
    const { base, call } = await setupMode(t);
    const redirect = await fetch(`${base}/admin/`, { redirect: 'manual' });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get('location'), '/admin/setup/');
    const page = await fetch(`${base}/admin/setup/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
    assert.match(await page.text(), /Set up JellyPass/);
    assert.equal((await fetch(`${base}/admin/setup.js`)).status, 200);
    assert.equal((await fetch(`${base}/admin/styles.css`)).status, 200);
    assert.deepEqual(await (await fetch(`${base}/health`)).json(), { status: 'ok', setup: 'required' });
    for (const [method, pathname] of [['GET', '/v1/grants'], ['GET', '/v1/groups'], ['GET', '/metrics'], ['PUT', '/v1/groups/grove/addresses'], ['POST', '/auth/login']]) {
      const answer = await call(pathname, { method, body: method === 'GET' ? undefined : {} });
      assert.deepEqual([answer.status, answer.body], [503, { error: 'setup_required' }], pathname);
    }
  });
});

describe('setup wizard: steps', () => {
  let jellyfin;
  let seerr;
  before(async () => {
    jellyfin = await createSetupJellyfin();
    seerr = await createSetupSeerr();
  });
  after(async () => { await jellyfin.close(); await seerr.close(); });

  it('connects Jellyfin with an administrator\'s sign-in: creates a JellyPass key, signs out, stores no password, and keeps the key on a re-run', async (t) => {
    const { call, file, answers, logs } = await setupMode(t);
    const refused = await call('/v1/setup/jellyfin', { body: { url: jellyfin.url, username: 'admin', password: 'wrong' } });
    assert.deepEqual([refused.status, refused.body.error], [400, 'jellyfin_sign_in_refused']);
    const member = await call('/v1/setup/jellyfin', { body: { url: jellyfin.url, username: 'member', password: SECRETS.memberPassword } });
    assert.deepEqual([member.status, member.body.error], [403, 'jellyfin_not_administrator']);
    assert.equal(jellyfin.keys.length, 0);
    const missing = await call('/v1/setup/jellyfin', { body: { url: jellyfin.url } });
    assert.deepEqual([missing.status, missing.body.error], [400, 'jellyfin_credentials_required']);
    for (const url of ['jellyfin:8096', 'ftp://jellyfin', 'http://user:pw@jellyfin:8096', 'http://jellyfin:8096/?x=1']) {
      assert.deepEqual((await call('/v1/setup/jellyfin', { body: { url, username: 'admin', password: SECRETS.adminPassword } })).body.error, 'url_invalid', url);
    }
    const created = await call('/v1/setup/jellyfin', { body: { url: `${jellyfin.url}/`, username: 'admin', password: SECRETS.adminPassword } });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.deepEqual([created.body.status, created.body.url, created.body.keyName, created.body.version], ['created', jellyfin.url, 'JellyPass', '10.11.3']);
    assert.equal(jellyfin.keys.length, 1);
    assert.equal(jellyfin.keys[0].AppName, 'JellyPass');
    // The sign-in names this build's version (package.json), so a release bump cannot leave it behind.
    const { version: packageVersion } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    const signIn = jellyfin.requests.find((entry) => entry.path === '/Users/AuthenticateByName');
    assert.match(signIn.headers.authorization, /^MediaBrowser /);
    assert.ok(signIn.headers.authorization.includes(`Version="${packageVersion}"`), signIn.headers.authorization);
    const key = jellyfin.keys[0].AccessToken;
    // Every session the wizard opened was signed out again, the refused member's included.
    assert.equal(jellyfin.requests.filter((entry) => entry.path === '/Sessions/Logout').length, 2);
    const stored = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(stored.jellyfinApiKey, key);
    assert.equal(stored.jellyfinUrl, jellyfin.url);
    assert.ok(!JSON.stringify(stored).includes(SECRETS.adminPassword));
    assert.deepEqual(created.body.setup.steps.jellyfin, { url: jellyfin.url, apiKey: 'set', source: 'settings', createdByJellyPass: true, locked: false, fields: { url: false, apiKey: false }, lockedBy: [] });

    // Run again: the stored key still works, so no sign-in and no second key.
    const before = jellyfin.requests.length;
    const kept = await call('/v1/setup/jellyfin', { body: { url: jellyfin.url } });
    assert.deepEqual([kept.status, kept.body.status], [200, 'kept']);
    assert.equal(jellyfin.keys.length, 1);
    assert.equal(jellyfin.requests.slice(before).some((entry) => entry.path === '/Users/AuthenticateByName'), false);
    // A key revoked in Jellyfin is replaced on the next run.
    jellyfin.revoke(key);
    const replaced = await call('/v1/setup/jellyfin', { body: { url: jellyfin.url, username: 'admin', password: SECRETS.adminPassword } });
    assert.equal(replaced.body.status, 'created');
    assert.notEqual(JSON.parse(await readFile(file, 'utf8')).jellyfinApiKey, key);
    assertNoSecret(answers.join('\n') + logs.join('\n'), jellyfin.keys.map((entry) => entry.AccessToken).concat(key));
  });

  it('connects Seerr with an administrator key, keeps it on a re-run, and refuses a wrong one', async (t) => {
    const { call, file, answers } = await setupMode(t);
    const wrong = await call('/v1/setup/seerr', { body: { url: seerr.url, apiKey: 'not-the-key' } });
    assert.deepEqual([wrong.status, wrong.body.error], [400, 'seerr_key_refused']);
    const unreachable = await call('/v1/setup/seerr', { body: { url: 'http://127.0.0.1:1', apiKey: SECRETS.seerrKey } });
    assert.deepEqual([unreachable.status, unreachable.body.error], [502, 'seerr_unreachable']);
    const saved = await call('/v1/setup/seerr', { body: { url: seerr.url, apiKey: SECRETS.seerrKey } });
    assert.deepEqual([saved.status, saved.body.status, saved.body.version], [200, 'connected', '3.5.1']);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).seerrApiKey, SECRETS.seerrKey);
    const again = await call('/v1/setup/seerr', { body: { url: seerr.url } });
    assert.deepEqual([again.status, again.body.status], [200, 'connected']);
    assert.equal(again.body.setup.steps.seerr.apiKey, 'set');
    assertNoSecret(answers.join('\n'));
  });

  it('generates the webhook token once, points Seerr\'s webhook at JellyPass with it, and sees Seerr\'s test arrive', async (t) => {
    const { call, file, base, answers, logs } = await setupMode(t);
    assert.deepEqual((await call('/v1/setup/webhook', { body: { jellypassUrl: base } })).body.error, 'seerr_required');
    await call('/v1/setup/seerr', { body: { url: seerr.url, apiKey: SECRETS.seerrKey } });
    const secrets = await call('/v1/setup/secrets', { body: {} });
    assert.equal(secrets.body.webhookToken, 'generated');
    const token = JSON.parse(await readFile(file, 'utf8')).webhookToken;
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal((await call('/v1/setup/secrets')).body.webhookToken, 'kept');
    const configured = await call('/v1/setup/webhook', { body: { jellypassUrl: `${base}/` } });
    assert.equal(configured.status, 200, JSON.stringify(configured.body));
    assert.deepEqual([configured.body.status, configured.body.url, configured.body.tested], ['configured', `${base}/webhooks/seerr`, true]);
    const webhook = seerr.state.webhook;
    assert.equal(webhook.enabled, true);
    assert.equal(webhook.types, SEERR_MEDIA_AVAILABLE);
    assert.equal(webhook.options.webhookUrl, `${base}/webhooks/seerr`);
    assert.equal(webhook.options.authHeader, `Bearer ${token}`);
    const template = JSON.parse(webhook.options.jsonPayload);
    assert.deepEqual(template.request.requestedBy, { jellyfinUserId: '{{requestedBy_jellyfinUserId}}', username: '{{requestedBy_username}}' });
    assert.equal(JSON.parse(await readFile(file, 'utf8')).webhookToken, token, 'the token is never replaced');
    assert.equal(seerr.deliveries.at(-1).status, 202);
    // The setup listener answers only the test: a wrong token is 401, a real event is refused until setup finishes.
    const wrong = await fetch(`${base}/webhooks/seerr`, { method: 'POST', headers: { Authorization: 'Bearer wrong' }, body: '{}' });
    assert.equal(wrong.status, 401);
    const available = await fetch(`${base}/webhooks/seerr`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ notificationType: 'MEDIA_AVAILABLE', event: 'Movie Request Now Available', media: { jellyfinMediaId: 'a1', mediaType: 'movie' }, request: { id: '1', requestedBy: { jellyfinUserId: 'b2', username: 'x' } } }) });
    assert.equal(available.status, 503);
    assertNoSecret(answers.join('\n') + logs.join('\n'), [token]);
  });

  it('replaces another enabled Seerr webhook only when asked, and reports a test that did not reach JellyPass', async (t) => {
    const other = await createSetupSeerr({ webhook: { enabled: true, types: 8, options: { webhookUrl: 'https://hooks.example.net/path?token=leak-me-not', jsonPayload: '{}', customHeaders: [{ key: 'X-Kept', value: 'kept' }] } } });
    t.after(() => other.close());
    const { call, base, answers } = await setupMode(t);
    await call('/v1/setup/seerr', { body: { url: other.url, apiKey: SECRETS.seerrKey } });
    const refused = await call('/v1/setup/webhook', { body: { jellypassUrl: base } });
    assert.deepEqual([refused.status, refused.body.error, refused.body.currentHost], [409, 'seerr_webhook_in_use', 'hooks.example.net']);
    assert.equal(other.state.webhook.options.webhookUrl, 'https://hooks.example.net/path?token=leak-me-not');
    const unreachable = await call('/v1/setup/webhook', { body: await reviewedReplacement(call, 'http://127.0.0.1:1') });
    assert.deepEqual([unreachable.status, unreachable.body.tested], [200, false]);
    assert.deepEqual(other.state.webhook.options.customHeaders, [{ key: 'X-Kept', value: 'kept' }]);
    assert.equal(unreachable.body.setup.steps.seerr.webhook.tested, false);
    assertNoSecret(answers.join('\n'), ['leak-me-not']);
  });

  it('checks the TMDB key with TMDB before storing it, and removes it only while the app is off', async (t) => {
    const { call, file, answers } = await setupMode(t);
    assert.deepEqual((await call('/v1/setup/tmdb', { body: { apiKey: 'not a key' } })).body.error, 'tmdb_key_invalid');
    assert.deepEqual((await call('/v1/setup/tmdb', { body: { apiKey: 'deadbeefdeadbeefdeadbeefdeadbeef' } })).body.error, 'tmdb_key_refused');
    const saved = await call('/v1/setup/tmdb', { body: { apiKey: SECRETS.tmdbKey } });
    assert.deepEqual([saved.status, saved.body.status, saved.body.setup.steps.tmdb.apiKey], [200, 'validated', 'set']);
    assert.ok(saved.body.setup.steps.tmdb.validatedAt);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).tmdbApiKey, SECRETS.tmdbKey);
    assert.equal((await call('/v1/setup/tmdb', { body: { apiKey: null } })).body.status, 'removed');
    assertNoSecret(answers.join('\n'));
  });

  it('sets the backfill cutoff to the install date by default, or a date given, and needs Seerr', async (t) => {
    const { call, settings } = await setupMode(t);
    assert.equal((await call('/v1/setup/backfill', { body: {} })).body.error, 'seerr_required');
    await call('/v1/setup/seerr', { body: { url: seerr.url, apiKey: SECRETS.seerrKey } });
    const installed = settings.current.createdAt;
    const saved = await call('/v1/setup/backfill', { body: {} });
    assert.deepEqual([saved.status, saved.body.since, saved.body.setup.steps.backfill.enabled], [200, installed, true]);
    assert.equal((await call('/v1/setup/backfill', { body: { since: '2026-10-01' } })).body.since, '2026-10-01T00:00:00.000Z');
    assert.equal((await call('/v1/setup/backfill', { body: { since: '2026-02-30' } })).body.error, 'backfill_since_invalid');
    const off = await call('/v1/setup/backfill', { body: { since: null } });
    assert.deepEqual([off.body.status, off.body.setup.steps.backfill.enabled], ['off', false]);
  });

  it('turns household addresses on only with the reverse proxy named, and the app only with Seerr and TMDB', async (t) => {
    const { call } = await setupMode(t);
    assert.equal((await call('/v1/setup/household', { body: { gatewayEnabled: true } })).body.error, 'trusted_proxies_required');
    assert.equal((await call('/v1/setup/household', { body: { trustedProxies: 'not-an-ip' } })).body.error, 'trusted_proxies_invalid');
    const saved = await call('/v1/setup/household', { body: { gatewayEnabled: true, trustedProxies: '192.168.1.5, 10.0.0.0/8' } });
    assert.deepEqual(saved.body.setup.steps.household.trustedProxies, ['192.168.1.5', '10.0.0.0/8']);
    assert.equal(saved.body.setup.steps.household.gatewayEnabled, true);
    assert.equal((await call('/v1/setup/household', { body: { appEnabled: true } })).body.error, 'app_requirements_missing');
    await call('/v1/setup/seerr', { body: { url: seerr.url, apiKey: SECRETS.seerrKey } });
    await call('/v1/setup/tmdb', { body: { apiKey: SECRETS.tmdbKey } });
    assert.equal((await call('/v1/setup/household', { body: { appEnabled: true } })).body.status, 'saved');
    assert.equal((await call('/v1/setup/tmdb', { body: { apiKey: null } })).body.error, 'tmdb_required_by_app');
    assert.equal((await call('/v1/setup/household', { body: { surprise: true } })).body.error, 'invalid_request');
  });

  it('finishes only once the required settings are in and the whole configuration loads; a half-done wizard resumes', async (t) => {
    const first = await setupMode(t);
    const incomplete = await first.call('/v1/setup/finish');
    assert.deepEqual([incomplete.status, incomplete.body.error, incomplete.body.missing], [409, 'setup_incomplete', ['Jellyfin address', 'Jellyfin API key', 'webhook token']]);
    await first.call('/v1/setup/jellyfin', { body: { url: jellyfin.url, username: 'admin', password: SECRETS.adminPassword } });
    // Left half done: a new wizard over the same file (JellyPass restarted) picks up where it stopped.
    const settings = await SettingsStore.load(first.file);
    const applied = [];
    const second = new SetupWizard({ settings, environment: {}, mode: 'setup', adminTokenSource: 'file', adminToken: SECRETS.adminToken, apply: () => applied.push(1) });
    assert.deepEqual(second.status().missing, ['webhook token']);
    assert.equal(second.status().steps.jellyfin.apiKey, 'set');
    await second.secrets({});
    await second.household({ trustedProxies: '192.168.1.5' });
    await settings.update(() => ({ householdGatewayEnabled: true, householdAppEnabled: true }));
    await assert.rejects(second.finish({}), (error) => error.code === 'configuration_invalid' && /HOUSEHOLD_APP_ENABLED/.test(error.message));
    await settings.update(() => ({ householdAppEnabled: undefined }));
    assert.deepEqual(await second.finish({}), { status: 'restarting' });
    assert.ok(settings.current.setupCompletedAt);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(applied.length, 1);
    assert.deepEqual(await second.finish({}), { status: 'restarting' });
  });

  it('refuses to change a setting the environment sets, and shows it as locked', async (t) => {
    const { call } = await setupMode(t, { environment: { JELLYFIN_URL: 'http://env-jellyfin:8096', JELLYFIN_API_KEY: 'env-jellyfin-key', TMDB_API_KEY: SECRETS.tmdbKey, TRUSTED_PROXIES: '192.168.1.5', HOUSEHOLD_DOMAIN: 'example.com' } });
    const calls = jellyfin.requests.length;
    const locked = await call('/v1/setup/jellyfin', { body: { url: jellyfin.url, username: 'admin', password: SECRETS.adminPassword } });
    assert.deepEqual([locked.status, locked.body.error, locked.body.variables], [409, 'locked_by_environment', ['JELLYFIN_URL', 'JELLYFIN_API_KEY']]);
    assert.equal(jellyfin.requests.length, calls, 'a locked step never reaches Jellyfin');
    assert.equal((await call('/v1/setup/tmdb', { body: { apiKey: SECRETS.tmdbKey } })).body.error, 'locked_by_environment');
    assert.equal((await call('/v1/setup/household', { body: { trustedProxies: '10.0.0.1' } })).body.error, 'locked_by_environment');
    assert.equal((await call('/v1/setup/household', { body: { gatewayEnabled: false } })).body.error, 'locked_by_environment');
    const status = (await call('/v1/setup', { method: 'GET' })).body;
    assert.deepEqual([status.steps.jellyfin.locked, status.steps.jellyfin.lockedBy, status.steps.jellyfin.url, status.steps.jellyfin.fields], [true, ['JELLYFIN_URL', 'JELLYFIN_API_KEY'], 'http://env-jellyfin:8096', { url: true, apiKey: true }]);
    assert.deepEqual([status.steps.tmdb.locked, status.steps.tmdb.apiKey, status.steps.tmdb.source], [true, 'set', 'environment']);
    assert.deepEqual(status.steps.household.locked, { gatewayEnabled: true, appEnabled: false, trustedProxies: true });
    assert.equal(status.steps.household.gatewayEnabled, true);
    assertNoSecret(JSON.stringify(status), ['env-jellyfin-key']);
  });

  it('with only JELLYFIN_URL in the environment, creates the key at that address and stores the key alone', async (t) => {
    const { call, file, wizard } = await setupMode(t, { environment: { JELLYFIN_URL: `${jellyfin.url}/` } });
    const status = (await call('/v1/setup', { method: 'GET' })).body.steps.jellyfin;
    assert.deepEqual([status.locked, status.fields, status.lockedBy, status.url], [false, { url: true, apiKey: false }, ['JELLYFIN_URL'], `${jellyfin.url}/`]);
    const other = await call('/v1/setup/jellyfin', { body: { url: 'http://elsewhere:8096', username: 'admin', password: SECRETS.adminPassword } });
    assert.deepEqual([other.status, other.body.error, other.body.variables], [409, 'locked_by_environment', ['JELLYFIN_URL']]);
    const created = await call('/v1/setup/jellyfin', { body: { username: 'admin', password: SECRETS.adminPassword } });
    assert.deepEqual([created.status, created.body.status, created.body.url], [200, 'created', jellyfin.url], JSON.stringify(created.body));
    const stored = JSON.parse(await readFile(file, 'utf8'));
    assert.equal('jellyfinUrl' in stored, false, 'the locked address is not stored');
    assert.equal(stored.jellyfinApiKey, jellyfin.keys.at(-1).AccessToken);
    // The same address given again is not a change; the stored key is kept.
    assert.equal((await call('/v1/setup/jellyfin', { body: { url: jellyfin.url } })).body.status, 'kept');
    await wizard.secrets({});
    assert.deepEqual(wizard.status().missing, []);
  });

  it('never sends JELLYFIN_API_KEY from the environment to an address given in the wizard', async (t) => {
    const key = 'env-only-jellyfin-key-000000000000';
    jellyfin.addKey(key);
    const { call, answers, logs, settings } = await setupMode(t, { environment: { JELLYFIN_API_KEY: key } });
    assert.deepEqual((await call('/v1/setup', { method: 'GET' })).body.steps.jellyfin.fields, { url: false, apiKey: true });
    const before = jellyfin.requests.length;
    const refused = await call('/v1/setup/jellyfin', { body: { url: jellyfin.url } });
    assert.deepEqual([refused.status, refused.body.error, refused.body.variables], [409, 'url_not_in_environment', ['JELLYFIN_URL']]);
    assert.match(refused.body.message, /JELLYFIN_API_KEY.*JELLYFIN_URL/);
    // Neither do credentials given with it change that.
    assert.equal((await call('/v1/setup/jellyfin', { body: { url: jellyfin.url, username: 'admin', password: SECRETS.adminPassword } })).status, 409);
    assert.equal(jellyfin.requests.length, before, 'nothing was sent to that address');
    assert.equal(settings.current, undefined);
    assertNoSecret(answers.join('\n') + logs.join('\n'), [key]);
  });

  it('with only SEERR_URL in the environment, uses it and stores the key; with only SEERR_API_KEY, never sends it to an address given', async (t) => {
    const urlOnly = await setupMode(t, { environment: { SEERR_URL: seerr.url } });
    assert.deepEqual((await urlOnly.call('/v1/setup', { method: 'GET' })).body.steps.seerr.fields, { url: true, apiKey: false });
    assert.equal((await urlOnly.call('/v1/setup/seerr', { body: { url: 'http://elsewhere:5055', apiKey: SECRETS.seerrKey } })).body.error, 'locked_by_environment');
    const connected = await urlOnly.call('/v1/setup/seerr', { body: { apiKey: SECRETS.seerrKey } });
    assert.deepEqual([connected.status, connected.body.status], [200, 'connected'], JSON.stringify(connected.body));
    const stored = JSON.parse(await readFile(urlOnly.file, 'utf8'));
    assert.deepEqual(['seerrUrl' in stored, stored.seerrApiKey], [false, SECRETS.seerrKey]);
    // The stored key is reused for the environment's address.
    assert.equal((await urlOnly.call('/v1/setup/seerr', { body: {} })).body.status, 'connected');

    const keyOnly = await setupMode(t, { environment: { SEERR_API_KEY: SECRETS.seerrKey } });
    assert.deepEqual((await keyOnly.call('/v1/setup', { method: 'GET' })).body.steps.seerr.fields, { url: false, apiKey: true });
    const before = seerr.requests.length;
    for (const body of [{ url: seerr.url }, { url: seerr.url, apiKey: 'another-key' }]) {
      const refused = await keyOnly.call('/v1/setup/seerr', { body });
      assert.deepEqual([refused.status, refused.body.error, refused.body.variables], [409, 'url_not_in_environment', ['SEERR_URL']]);
    }
    assert.equal(seerr.requests.length, before, 'nothing was sent to that address');
    assert.equal(keyOnly.settings.current, undefined);
    const both = await setupMode(t, { environment: { SEERR_URL: seerr.url, SEERR_API_KEY: SECRETS.seerrKey } });
    assert.deepEqual((await both.call('/v1/setup/seerr', { body: {} })).body.variables, ['SEERR_URL', 'SEERR_API_KEY']);
    assertNoSecret(urlOnly.answers.join('\n') + keyOnly.answers.join('\n'));
  });

  it('discovers environment-configured webhooks and guards same-URL auth replacement', async (t) => {
    const seerr = await createSetupSeerr();
    t.after(() => seerr.close());
    const { call, base } = await setupMode(t, { mode: 'running', environment: {
      SEERR_URL: seerr.url, SEERR_API_KEY: SECRETS.seerrKey,
      WEBHOOK_TOKEN: 'synthetic-webhook-token', TMDB_API_KEY: SECRETS.tmdbKey,
      REQUEST_BACKFILL_ENABLED: 'false',
    } });
    const url = base + '/webhooks/seerr';
    seerr.state.webhook = { enabled: true, options: { webhookUrl: url, authHeader: 'Bearer different', jsonPayload: '{}' } };
    const status = (await call('/v1/setup', { method: 'GET' })).body;
    assert.equal(status.steps.seerr.webhook.url, url);
    assert.equal(status.steps.seerr.webhookChecked, true);
    assert.equal(status.steps.seerr.source, 'environment');
    assert.equal(status.steps.seerr.locked, true);
    assert.equal(status.steps.tmdb.source, 'environment');
    assert.equal(status.steps.tmdb.locked, true);
    assert.equal(status.steps.backfill.locked, true);
    assert.equal(status.steps.secrets.source, 'environment');
    const refused = await call('/v1/setup/webhook', { body: { jellypassUrl: base } });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.currentUrl, url);
    assert.match(refused.body.message, /different authorization/);
    assert.equal(seerr.requests.filter((r) => r.method === 'POST').length, 0);
    assert.equal((await call('/v1/setup/webhook', { body: await reviewedReplacement(call, base) })).status, 200);
    const writes = seerr.requests.filter((r) => r.method === 'POST').length;
    assert.equal((await call('/v1/setup/webhook', { body: { jellypassUrl: base } })).body.status, 'kept');
    assert.equal(seerr.requests.filter((r) => r.method === 'POST').length, writes);
  });

  it('binds replacement to live URL, authorization, settings and reviewed target; masks foreign paths', async (t) => {
    const seerr = await createSetupSeerr({ webhook: { enabled: true, options: {
      webhookUrl: 'https://discord.com/api/webhooks/private-id/private-token', authHeader: 'Bearer private-auth' } } });
    t.after(() => seerr.close());
    const { call, base, answers } = await setupMode(t, { environment: { SEERR_URL: seerr.url, SEERR_API_KEY: SECRETS.seerrKey } });
    const review = await reviewedReplacement(call, base);
    assert.equal(review.expectedCurrentUrl, 'https://discord.com/[masked]');
    seerr.state.webhook.options.webhookUrl = 'https://hooks.slack.com/services/private-path';
    assert.equal((await call('/v1/setup/webhook', { body: review })).status, 409);
    assert.match((await call('/v1/setup/webhook', { body: { jellypassUrl: base } })).body.message, /different address/);
    const authReview = await reviewedReplacement(call, base);
    seerr.state.webhook.options.authHeader = 'Bearer changed-auth';
    assert.equal((await call('/v1/setup/webhook', { body: authReview })).status, 409);
    const targetReview = await reviewedReplacement(call, base);
    assert.equal((await call('/v1/setup/webhook', { body: { ...targetReview, jellypassUrl: 'http://changed:8788' } })).status, 409);
    assert.equal((await call('/v1/setup/webhook', { body: { jellypassUrl: base, replace: true } })).status, 400);
    assert.equal(seerr.requests.filter((r) => r.method === 'POST').length, 0);
    assertNoSecret(answers.join('\n'), ['private-id', 'private-token', 'private-auth', 'private-path', 'changed-auth']);
  });

  it('keeps an independently configured exact webhook, reviews config differences and disabled webhooks', async (t) => {
    const seerr = await createSetupSeerr();
    t.after(() => seerr.close());
    const { call, base } = await setupMode(t, { mode: 'running', environment: {
      SEERR_URL: seerr.url, SEERR_API_KEY: SECRETS.seerrKey, WEBHOOK_TOKEN: 'synthetic-webhook-token' } });
    seerr.state.webhook = { enabled: true, embedPoster: false, types: SEERR_MEDIA_AVAILABLE, options: {
      webhookUrl: base + '/webhooks/seerr', authHeader: 'Bearer synthetic-webhook-token',
      jsonPayload: SEERR_WEBHOOK_TEMPLATE, supportVariables: false, customHeaders: [] } };
    assert.equal((await call('/v1/setup/webhook', { body: { jellypassUrl: base } })).body.status, 'kept');
    assert.equal(seerr.requests.filter((r) => r.method === 'POST').length, 0);
    assert.equal((await call('/v1/setup/webhook', { body: await reviewedReplacement(call, base) })).body.status, 'configured');
    for (const change of [{ types: 0 }, { options: { ...seerr.state.webhook.options, jsonPayload: '{}' } },
      { options: { ...seerr.state.webhook.options, supportVariables: true } }, { enabled: false }]) {
      Object.assign(seerr.state.webhook, change);
      const refused = await call('/v1/setup/webhook', { body: { jellypassUrl: base } });
      assert.equal(refused.status, 409);
      assert.equal((await call('/v1/setup/webhook', { body: await reviewedReplacement(call, base) })).body.status, 'configured');
    }
  });

  it('requires review fields with a clear 400, including when no webhook exists', async (t) => {
    const seerr = await createSetupSeerr();
    t.after(() => seerr.close());
    const { call, base } = await setupMode(t, { environment: { SEERR_URL: seerr.url, SEERR_API_KEY: SECRETS.seerrKey } });
    for (const webhookUrl of ['', 'https://hooks.example.net/existing']) {
      seerr.state.webhook.options.webhookUrl = webhookUrl;
      const answer = await call('/v1/setup/webhook', { body: { jellypassUrl: base, replace: true } });
      assert.equal(answer.status, 400);
      assert.equal(answer.body.error, 'review_required');
      assert.equal(answer.body.currentUrl, undefined);
      assert.doesNotMatch(JSON.stringify(answer.body), /invalid webhook URL/);
    }
    seerr.state.webhook.options.webhookUrl = '';
    const stale = await call('/v1/setup/webhook', { body: { jellypassUrl: base, replace: true,
      expectedState: 'stale', expectedCurrentUrl: 'https://old.example/webhooks/seerr', expectedTargetUrl: base + '/webhooks/seerr' } });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.currentUrl, null);
    assert.equal(seerr.requests.filter((r) => r.method === 'POST').length, 0);
  });

  it('accepts a reviewed target with mixed-case host and a default port', async (t) => {
    const seerr = await createSetupSeerr({ webhook: { enabled: true, options: { webhookUrl: 'https://old.example/webhooks/seerr' } } });
    t.after(() => seerr.close());
    const { call } = await setupMode(t, { environment: { SEERR_URL: seerr.url, SEERR_API_KEY: SECRETS.seerrKey } });
    const input = 'http://JellyPass:80/';
    const review = await call('/v1/setup/webhook', { body: { jellypassUrl: input } });
    assert.equal(review.body.newUrl, 'http://jellypass/webhooks/seerr');
    const answer = await call('/v1/setup/webhook', { body: { jellypassUrl: input, replace: true,
      expectedState: review.body.currentState, expectedCurrentUrl: review.body.currentUrl, expectedTargetUrl: review.body.newUrl } });
    assert.equal(answer.status, 200);
    assert.equal(seerr.state.webhook.options.webhookUrl, review.body.newUrl);
  });

  it('reports failed live webhook reads without trusting wizard history', async (t) => {
    const seerr = await createSetupSeerr();
    const { call } = await setupMode(t, { environment: { SEERR_URL: seerr.url, SEERR_API_KEY: SECRETS.seerrKey } });
    await seerr.close();
    const status = (await call('/v1/setup', { method: 'GET' })).body;
    assert.equal(status.steps.seerr.webhookChecked, false);
    assert.equal(status.steps.seerr.webhook, null);
  });

  it('asks before replacing a Seerr webhook that is off but set to call another address', async (t) => {
    const other = await createSetupSeerr({ webhook: { enabled: false, types: 8, options: { webhookUrl: 'https://hooks.example.net/kept', jsonPayload: '{}', customHeaders: [] } } });
    t.after(() => other.close());
    const { call, base } = await setupMode(t);
    await call('/v1/setup/seerr', { body: { url: other.url, apiKey: SECRETS.seerrKey } });
    const refused = await call('/v1/setup/webhook', { body: { jellypassUrl: base } });
    assert.deepEqual([refused.status, refused.body.error, refused.body.currentHost, refused.body.currentEnabled], [409, 'seerr_webhook_in_use', 'hooks.example.net', false]);
    assert.equal(other.state.webhook.options.webhookUrl, 'https://hooks.example.net/kept');
    assert.equal(other.requests.filter((entry) => entry.method === 'POST').length, 0, 'nothing was written to Seerr');
    const replaced = await call('/v1/setup/webhook', { body: await reviewedReplacement(call, base) });
    assert.deepEqual([replaced.status, replaced.body.tested], [200, true]);
    assert.equal(other.state.webhook.options.webhookUrl, `${base}/webhooks/seerr`);
    // Ours already: a re-run needs no confirmation.
    assert.equal((await call('/v1/setup/webhook', { body: { jellypassUrl: base } })).status, 200);
  });

  it('reports the final-address requirement for setup calls carrying a key or password', async (t) => {
    const calls = [];
    const server = createHttpServer((request, response) => {
      calls.push(request.url);
      request.resume();
      if (request.url === '/System/Info/Public' || request.url === '/api/v1/status') {
        return response.end(JSON.stringify({ Id: 'synthetic', Version: '10.11.11', version: '3.5.1' }));
      }
      response.writeHead(307, { Location: '/final/private?query=synthetic', 'Content-Length': MAX_RESPONSE_BYTES + 1 });
      response.end();
    });
    const url = await listen(server);
    t.after(() => closeServer(server));
    const { call } = await setupMode(t);
    for (const [service, body] of [
      ['jellyfin', { url, username: 'admin', password: SECRETS.adminPassword }],
      ['seerr', { url, apiKey: SECRETS.seerrKey }],
    ]) {
      const result = await call(`/v1/setup/${service}`, { body });
      assert.deepEqual([result.status, result.body.error], [502, `${service}_redirected`]);
      assert.match(JSON.stringify(result.body), /another path on the same address/);
      assert.doesNotMatch(JSON.stringify(result.body), /final\/private|query=/);
    }
    assert.ok(calls.includes('/Users/AuthenticateByName'));
    assert.ok(calls.some((pathname) => pathname.startsWith('/api/v1/') && pathname !== '/api/v1/status'));
    assert.ok(calls.every((pathname) => !pathname.startsWith('/final')));
  });

  it('reports 300 and 304 without a Location as setup failures', async (t) => {
    let status = 300;
    const server = createHttpServer((request, response) => {
      request.resume();
      if (request.url === '/System/Info/Public' || request.url === '/api/v1/status') {
        return response.end(JSON.stringify({ Id: 'synthetic', Version: '10.11.11', version: '3.5.1' }));
      }
      response.writeHead(status).end();
    });
    const url = await listen(server);
    t.after(() => closeServer(server));
    const { call } = await setupMode(t);
    for (status of [300, 304]) {
      for (const [service, body] of [
        ['jellyfin', { url, username: 'admin', password: SECRETS.adminPassword }],
        ['seerr', { url, apiKey: SECRETS.seerrKey }],
      ]) {
        const result = await call(`/v1/setup/${service}`, { body });
        assert.deepEqual([result.status, result.body.error, result.body.serviceStatus], [502, `${service}_failed`, status]);
      }
    }
  });

  it('refuses an answer larger than it reads, with or without a Content-Length', async (t) => {
    const big = 'x'.repeat(MAX_RESPONSE_BYTES + 1);
    const server = createHttpServer((request, response) => {
      if (request.url.startsWith('/declared')) {
        response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(big) });
      } else {
        response.writeHead(200, { 'Content-Type': 'application/json' });
      }
      // Streamed in pieces, so the chunked answer is read part way before it is refused.
      for (let offset = 0; offset < big.length; offset += 65_536) response.write(big.slice(offset, offset + 65_536));
      response.end();
    });
    const url = await listen(server);
    t.after(() => closeServer(server));
    const { call } = await setupMode(t);
    for (const pathname of ['/declared', '/chunked']) {
      const answer = await call('/v1/setup/jellyfin', { body: { url: `${url}${pathname}`, username: 'admin', password: SECRETS.adminPassword } });
      assert.deepEqual([answer.status, answer.body.error], [502, 'jellyfin_response_too_large'], pathname);
    }
  });
});

describe('setup wizard: finishing', () => {
  let jellyfin;
  before(async () => { jellyfin = await createSetupJellyfin(); });
  after(() => jellyfin.close());

  it('refuses every step once finish has begun, lets the steps before it complete, and closes the settings before applying', async (t) => {
    const slowSeerr = await createSetupSeerr({ delayMs: 300 });
    t.after(() => slowSeerr.close());
    const { settings, wizard, applied, file } = await setupMode(t);
    await wizard.jellyfin({ url: jellyfin.url, username: 'admin', password: SECRETS.adminPassword });
    await wizard.secrets({});
    // A slow step in flight when finish is asked for: finish waits for it, and it is stored.
    const inFlight = wizard.seerr({ url: slowSeerr.url, apiKey: SECRETS.seerrKey });
    const finished = wizard.finish({});
    // Another tab's steps, queued behind finish: refused before they reach any service or the settings.
    const queued = [wizard.seerr({ url: slowSeerr.url, apiKey: SECRETS.seerrKey }), wizard.tmdb({ apiKey: SECRETS.tmdbKey }), wizard.backfill({ since: null })];
    assert.equal((await inFlight).status, 'connected');
    const probesBefore = slowSeerr.requests.length;
    assert.deepEqual(await finished, { status: 'restarting' });
    for (const step of queued) await assert.rejects(step, (error) => error.status === 409 && error.code === 'setup_applying');
    assert.equal(slowSeerr.requests.length, probesBefore, 'a refused step made no call');
    assert.deepEqual(await wizard.finish({}), { status: 'restarting' });
    await waitUntil(() => applied.length === 1);
    // The store the next phase replaces is closed: nothing from this wizard can write the file again.
    await assert.rejects(settings.update(() => ({ tmdbApiKey: SECRETS.tmdbKey })), /closed/);
    await assert.rejects(wizard.household({ trustedProxies: '10.0.0.1' }), (error) => error.code === 'setup_applying');
    const stored = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual([stored.seerrUrl, 'tmdbApiKey' in stored, Boolean(stored.setupCompletedAt)], [slowSeerr.url, false, true]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(applied.length, 1);
  });

  it('does not finish with a webhook token that is the admin token, or an example value, and says which to change', async (t) => {
    for (const mode of ['setup', 'running']) {
      const { settings, wizard, applied, file } = await setupMode(t, { mode });
      await wizard.jellyfin({ url: jellyfin.url, username: 'admin', password: SECRETS.adminPassword });
      const refused = async (pattern, value) => assert.rejects(wizard.finish({}), (error) => {
        assert.deepEqual([error.status, error.code], [409, 'configuration_invalid']);
        assert.match(error.message, pattern);
        assertNoSecret(error.message, [value]);
        return true;
      });
      await settings.update(() => ({ webhookToken: SECRETS.adminToken }));
      await refused(/admin token in the file .*admin-token.* must be different/, SECRETS.adminToken);
      await settings.update(() => ({ webhookToken: 'replace-with-a-long-random-secret' }));
      await refused(/webhook token .*webhookToken in .*settings\.json.* example value/, 'replace-with-a-long-random-secret');
      assert.equal(JSON.parse(await readFile(file, 'utf8')).setupCompletedAt, undefined);
      assert.equal(applied.length, 0);
      // Dropped and made again by the wizard, it finishes.
      await settings.update(() => ({ webhookToken: undefined }));
      await wizard.secrets({});
      assert.deepEqual(await wizard.finish({}), { status: 'restarting' });
      await waitUntil(() => applied.length === 1);
    }
  });

  it('starts JellyPass only once the wizard is finished, unless the environment alone is complete', () => {
    const complete = { JELLYFIN_URL: 'http://jellyfin:8096', JELLYFIN_API_KEY: 'key', WEBHOOK_TOKEN: 'token' };
    const stored = { version: 1, createdAt: '2026-10-31T00:00:00.000Z', jellyfinUrl: 'http://jellyfin:8096', jellyfinApiKey: 'key', webhookToken: 'token' };
    const required = (environment, settings) => setupRequired(environment, settings, mergedEnvironment(environment, settings));
    assert.equal(required({}, undefined), true);
    assert.equal(required({}, stored), true, 'complete from the wizard, not finished');
    assert.equal(required({ JELLYFIN_URL: 'http://jellyfin:8096' }, stored), true, 'partly from the environment, not finished');
    assert.equal(required({}, { ...stored, setupCompletedAt: '2026-10-31T01:00:00.000Z' }), false);
    assert.equal(required(complete, undefined), false, 'environment only');
    assert.equal(required(complete, { version: 1, createdAt: stored.createdAt, requestBackfillSince: stored.createdAt }), false, 'environment only, a wizard change never applied');
    assert.equal(required({}, { ...stored, setupCompletedAt: '2026-10-31T01:00:00.000Z', webhookToken: undefined }), true, 'finished, then a required setting went missing');
  });
});

describe('setup wizard on a running JellyPass', () => {
  it('is on the admin listener for the admin token only, and never on the member listener, whatever the Host', async (t) => {
    const jellyfin = await createSetupJellyfin();
    const directory = await makeTempDir(t, 'jfa-setup-running-');
    const store = new GrantStore(path.join(directory, 'grants.json'));
    await store.load();
    await store.upsertGroup({ id: 'grove', name: 'Grove', userIds: [] });
    await store.setHouseholdAddresses('grove', { origin: 'https://media.example.com', aliases: [] });
    const settings = await SettingsStore.load(path.join(directory, 'settings.json'));
    const applied = [];
    const setup = new SetupWizard({ settings, environment: { JELLYFIN_URL: jellyfin.url, JELLYFIN_API_KEY: 'k', WEBHOOK_TOKEN: 'w' }, mode: 'running', adminTokenSource: 'environment', adminToken: SECRETS.adminToken, apply: () => applied.push(1) });
    const servers = makeServers(new AccessService(new JellyfinClient(jellyfin.url, 'k'), store), { webhook: 'webhook-secret', admin: SECRETS.adminToken }, undefined, {
      setup,
      trustedProxies: ['127.0.0.1'],
      householdGateway: { jellyfinUrl: jellyfin.url },
    });
    const admin = await listen(servers.admin);
    const member = await listen(servers.member);
    t.after(async () => { await closeServer(servers.admin); await closeServer(servers.member); await store.close(); await jellyfin.close(); });

    const status = await fetch(`${admin}/v1/setup`, { headers: BEARER });
    assert.equal(status.status, 200);
    assert.equal((await status.json()).mode, 'running');
    assert.equal((await fetch(`${admin}/v1/setup`)).status, 401);
    assert.equal((await fetch(`${admin}/v1/setup`, { headers: { Cookie: 'jellypass_session=x' } })).status, 401);
    assert.equal((await fetch(`${admin}/admin/setup/`)).status, 200);
    assert.deepEqual((await (await fetch(`${admin}/v1/setup/jellyfin`, { method: 'POST', headers: { ...BEARER, 'Content-Type': 'application/json' }, body: JSON.stringify({ url: jellyfin.url }) })).json()).error, 'locked_by_environment');

    // On the member listener: a household's Host goes to the household gateway, any other Host is a fixed 421.
    for (const host of ['media.example.com', 'unknown.example.com', '127.0.0.1']) {
      for (const [method, pathname] of [['GET', '/v1/setup'], ['POST', '/v1/setup/finish'], ['POST', '/v1/setup/secrets'], ['GET', '/admin/setup/'], ['GET', '/admin/setup.js']]) {
        const answer = await rawRequest(member, method, pathname, { Host: host, ...BEARER, ...(method === 'POST' ? { 'Content-Type': 'application/json', 'Content-Length': '2' } : {}) }, method === 'POST' ? '{}' : '');
        assert.doesNotMatch(answer, /"mode":|"steps":|Set up JellyPass|restarting|webhookToken/, `${host} ${method} ${pathname}`);
        if (host !== 'media.example.com') assert.match(answer, /^HTTP\/1\.1 421 /, `${host} ${pathname}`);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(applied.length, 0);
    assert.equal(settings.current, undefined, 'nothing on the member listener wrote settings');
  });

  it('serves the address editor\'s API over state v9: saves, refuses a conflict, removes, and keeps the household switches', async (t) => {
    const jellyfin = await createSetupJellyfin();
    const directory = await makeTempDir(t, 'jfa-setup-addresses-');
    const stateFile = path.join(directory, 'grants.json');
    const store = new GrantStore(stateFile);
    await store.load();
    await store.upsertGroup({ id: 'grove', name: 'Grove', userIds: [] });
    await store.upsertGroup({ id: 'heath', name: 'Heath', userIds: [] });
    await store.setHouseholdFeatures('grove', { appEnabled: false, tvAddonEnabled: true });
    await store.setHouseholdAddresses('heath', { origin: 'https://films.example.net', aliases: [] });
    const servers = makeServers(new AccessService(new JellyfinClient(jellyfin.url, 'k'), store), { webhook: 'webhook-secret', admin: SECRETS.adminToken }, undefined, {
      trustedProxies: ['127.0.0.1'],
      householdGateway: { jellyfinUrl: jellyfin.url },
    });
    const admin = await listen(servers.admin);
    t.after(async () => { await closeServer(servers.admin); await closeServer(servers.member); await store.close(); await jellyfin.close(); });
    const send = async (method, groupId, body) => {
      const response = await fetch(`${admin}/v1/groups/${groupId}/addresses`, { method, headers: { ...BEARER, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: response.status, body: await response.json() };
    };
    const saved = await send('PUT', 'grove', { origin: 'https://media.example.com', aliases: ['https://watch.example.org:8443'] });
    assert.deepEqual([saved.status, saved.body.origin, saved.body.aliases], [200, 'https://media.example.com', ['https://watch.example.org:8443']], JSON.stringify(saved.body));
    assert.deepEqual((await send('GET', 'grove')).body.aliases, ['https://watch.example.org:8443']);
    const conflict = await send('PUT', 'grove', { origin: 'https://media.example.com', aliases: ['https://FILMS.example.net:443'] });
    assert.ok(conflict.status >= 400 && conflict.status < 500, JSON.stringify(conflict.body));
    assert.match(JSON.stringify(conflict.body), /films\.example\.net/);
    assert.equal((await send('PUT', 'grove', { origin: 'https://media.example.com/path', aliases: [] })).status, 400, 'a path is refused');
    let state = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.equal(state.version, 10);
    assert.deepEqual([state.groups.grove.appEnabled, state.groups.grove.tvAddonEnabled], [false, true], 'the switches survive address edits');
    assert.deepEqual(state.householdAddresses.grove, { origin: 'https://media.example.com', aliases: ['https://watch.example.org:8443'] }, 'a refused change stored nothing');
    const removed = await send('DELETE', 'grove');
    assert.deepEqual([removed.status, removed.body.status, removed.body.origin], [200, 'deleted', undefined]);
    state = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.deepEqual([state.version, state.groups.grove.appEnabled, state.groups.grove.tvAddonEnabled], [10, false, true]);
    assert.equal((await send('GET', 'heath')).body.origin, 'https://films.example.net');
  });
});

describe('setup wizard page', () => {
  function setupPage(answer) {
    const { window, document } = parseHTML(SETUP_HTML);
    window.location = { origin: 'http://setup.example:8788' };
    const requests = [];
    const storage = [];
    const context = {
      window,
      document,
      fetch: async (pathname, init) => {
        requests.push({ pathname, init });
        const reply = await answer(pathname, init);
        return { ok: reply.status < 300, status: reply.status, json: async () => reply.body };
      },
      confirm: () => true,
      setTimeout,
      clearTimeout,
      Date,
      URL,
      localStorage: { setItem: (...args) => storage.push(args) },
      sessionStorage: { setItem: (...args) => storage.push(args) },
    };
    runInNewContext(SETUP_APP_JS, context);
    const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
    const submit = async (id) => { document.getElementById(id).dispatchEvent(new window.Event('submit')); await settle(); };
    return { window, document, requests, storage, submit };
  }

  const STATUS = {
    mode: 'setup', completedAt: null, installedAt: null, missing: ['Jellyfin address', 'Jellyfin API key', 'webhook token'], restartNeeded: false,
    steps: {
      jellyfin: { url: null, apiKey: 'unset', locked: false, lockedBy: [] },
      seerr: { url: null, apiKey: 'unset', locked: false, lockedBy: [], webhook: null },
      secrets: { webhookToken: 'unset', locked: false, lockedBy: [] },
      tmdb: { apiKey: 'set', locked: true, lockedBy: ['TMDB_API_KEY'], validatedAt: null },
      backfill: { since: null, enabled: false, suggested: '2026-10-31T00:00:00.000Z', locked: false, lockedBy: [] },
      household: { gatewayEnabled: false, appEnabled: false, trustedProxies: [], locked: { gatewayEnabled: false, appEnabled: false, trustedProxies: false }, lockedBy: [] },
    },
  };

  it('reviews webhook replacement and running-mode restart before sending writes', async () => {
    const current = { ...STATUS, mode: 'running', changedSettings: ['trustedProxies'],
      steps: { ...STATUS.steps, seerr: { ...STATUS.steps.seerr, apiKey: 'set', webhookChecked: true,
        webhook: { url: 'http://access-bridge:8788/webhooks/seerr', enabled: true } } } };
    const page = setupPage(() => ({ status: 200, body: current }));
    const byId = (id) => page.document.getElementById(id);
    byId('setup-token').value = SECRETS.adminToken;
    await page.submit('setup-token-form');
    assert.equal(byId('webhook-base').value, 'http://access-bridge:8788');
    assert.match(page.document.querySelector('[data-state="webhook"]').textContent, /Already configured/);
    byId('webhook-base').value = 'http://new-bridge:8788';
    await page.submit('webhook-form');
    assert.equal(page.requests.length, 1);
    assert.equal(byId('webhook-review').hidden, false);
    assert.match(byId('webhook-change').textContent, /access-bridge.*→.*new-bridge/);
    byId('webhook-confirm').checked = true;
    await page.submit('webhook-form');
    assert.equal(JSON.parse(page.requests[1].init.body).replace, true);
    await page.submit('finish-form');
    assert.equal(page.requests.length, 2);
    assert.equal(byId('finish-review').hidden, false);
    assert.match(byId('finish-changes').textContent, /restarts JellyPass.*trustedProxies/);
  });

  it('clears a pending confirmation on refresh and uses safe defaults for foreign URLs', async () => {
    const current = structuredClone(STATUS);
    current.steps.seerr = { ...current.steps.seerr, apiKey: 'set', webhookChecked: true,
      webhook: { url: 'https://discord.com/[masked]', currentState: 'review-state' } };
    const page = setupPage((path) => ({ status: 200, body: path === '/v1/setup' ? current : { setup: current } }));
    const byId = (id) => page.document.getElementById(id);
    byId('setup-token').value = SECRETS.adminToken;
    await page.submit('setup-token-form');
    assert.equal(byId('webhook-base').value, 'http://setup.example:8788');
    await page.submit('webhook-form');
    byId('webhook-confirm').checked = true;
    await page.submit('backfill-form');
    assert.equal(byId('webhook-confirm').checked, false);
    await page.submit('webhook-form');
    assert.equal(page.requests.filter((r) => r.pathname === '/v1/setup/webhook').length, 0);
    current.steps.seerr.webhookChecked = false;
    await page.submit('backfill-form');
    assert.equal(byId('webhook-base').disabled, true);
    assert.equal(byId('webhook-form').querySelector('button').disabled, true);
    assert.match(page.document.querySelector('[data-state="tmdb"]').textContent, /Set by environment/);
  });

  it('skips review for an unchanged matching webhook', async () => {
    const current = structuredClone(STATUS);
    current.steps.seerr = { ...current.steps.seerr, apiKey: 'set', webhookChecked: true,
      webhook: { url: 'http://access-bridge:8788/webhooks/seerr', matches: true } };
    const page = setupPage((path) => ({ status: 200, body: path === '/v1/setup' ? current : { status: 'kept', setup: current } }));
    page.document.getElementById('setup-token').value = SECRETS.adminToken;
    await page.submit('setup-token-form');
    page.document.getElementById('webhook-base').value = '  http://ACCESS-BRIDGE:80/  ';
    current.steps.seerr.webhook.url = 'http://access-bridge/webhooks/seerr';
    await page.submit('webhook-form');
    assert.equal(page.requests[1].pathname, '/v1/setup/webhook');
    assert.equal(JSON.parse(page.requests[1].init.body).replace, undefined);
    assert.equal(page.document.getElementById('webhook-review').hidden, true);
  });

  it('binds a page review to a normalized mixed-case/default-port target', async () => {
    const current = structuredClone(STATUS);
    current.steps.seerr = { ...current.steps.seerr, apiKey: 'set', webhookChecked: true,
      webhook: { url: 'https://old.example/webhooks/seerr', currentState: 'review-state' } };
    const page = setupPage((path) => ({ status: 200, body: path === '/v1/setup' ? current : { status: 'configured', setup: current } }));
    const byId = (id) => page.document.getElementById(id);
    byId('setup-token').value = SECRETS.adminToken;
    await page.submit('setup-token-form');
    byId('webhook-base').value = '  http://JellyPass:80/  ';
    await page.submit('webhook-form');
    assert.match(byId('webhook-change').textContent, /→ http:\/\/jellypass\/webhooks\/seerr/);
    byId('webhook-confirm').checked = true;
    await page.submit('webhook-form');
    assert.equal(JSON.parse(page.requests[1].init.body).expectedTargetUrl, 'http://jellypass/webhooks/seerr');
  });

  it('keeps the token in memory only, sends it as a bearer token, clears the password once sent, and greys out locked steps', async () => {
    const page = setupPage((pathname, init) => {
      if (init.headers.Authorization !== `Bearer ${SECRETS.adminToken}`) return { status: 401, body: { error: 'unauthorized' } };
      if (pathname === '/v1/setup/jellyfin') return { status: 200, body: { status: 'created', setup: { ...STATUS, steps: { ...STATUS.steps, jellyfin: { url: 'http://jellyfin:8096', apiKey: 'set', createdByJellyPass: true, locked: false, lockedBy: [] } } } } };
      return { status: 200, body: STATUS };
    });
    const byId = (id) => page.document.getElementById(id);
    byId('setup-token').value = 'wrong';
    await page.submit('setup-token-form');
    assert.equal(byId('setup-token-error').textContent, 'That token was not accepted.');
    assert.equal(byId('setup-steps').hidden, true);
    byId('setup-token').value = SECRETS.adminToken;
    await page.submit('setup-token-form');
    assert.equal(byId('setup-steps').hidden, false);
    assert.equal(byId('setup-token').value, '');
    assert.equal(byId('tmdb-key').disabled, true);
    assert.match(page.document.querySelector('[data-state="tmdb"]').textContent, /TMDB_API_KEY/);
    byId('jellyfin-url').value = 'http://jellyfin:8096';
    byId('jellyfin-username').value = 'admin';
    byId('jellyfin-password').value = SECRETS.adminPassword;
    await page.submit('jellyfin-form');
    const sent = page.requests.find((entry) => entry.pathname === '/v1/setup/jellyfin');
    assert.deepEqual(JSON.parse(sent.init.body), { url: 'http://jellyfin:8096', username: 'admin', password: SECRETS.adminPassword });
    assert.equal(byId('jellyfin-password').value, '');
    assert.match(page.document.querySelector('[data-state="jellyfin"]').textContent, /JellyPass's own API key/);
    assert.deepEqual(page.storage, []);
    assertNoSecret(page.document.documentElement.outerHTML);
  });

  it('turns off only the fields the environment sets, and leaves them out of what it sends', async () => {
    const partial = {
      ...STATUS,
      steps: {
        ...STATUS.steps,
        jellyfin: { url: 'http://env-jellyfin:8096', apiKey: 'unset', locked: false, fields: { url: true, apiKey: false }, lockedBy: ['JELLYFIN_URL'] },
        seerr: { url: null, apiKey: 'set', locked: false, fields: { url: false, apiKey: true }, lockedBy: ['SEERR_API_KEY'], webhook: null },
      },
    };
    const page = setupPage(() => ({ status: 200, body: { status: 'created', setup: partial, ...partial } }));
    const byId = (id) => page.document.getElementById(id);
    byId('setup-token').value = SECRETS.adminToken;
    await page.submit('setup-token-form');
    assert.deepEqual([byId('jellyfin-url').disabled, byId('jellyfin-url').value, byId('jellyfin-username').disabled, byId('jellyfin-password').disabled], [true, 'http://env-jellyfin:8096', false, false]);
    assert.doesNotMatch(page.document.querySelector('[data-state="seerr"]').textContent, /Connected to/);
    assert.deepEqual([byId('seerr-url').disabled, byId('seerr-key').disabled], [false, true]);
    assert.match(page.document.querySelector('[data-state="jellyfin"]').textContent, /JELLYFIN_URL/);
    assert.match(page.document.querySelector('[data-state="seerr"]').textContent, /SEERR_API_KEY only goes to an address from the environment: set SEERR_URL there too/);
    byId('jellyfin-username').value = 'admin';
    byId('jellyfin-password').value = SECRETS.adminPassword;
    await page.submit('jellyfin-form');
    assert.deepEqual(JSON.parse(page.requests.find((entry) => entry.pathname === '/v1/setup/jellyfin').init.body), { username: 'admin', password: SECRETS.adminPassword });
    byId('seerr-url').value = 'http://seerr:5055';
    await page.submit('seerr-form');
    assert.deepEqual(JSON.parse(page.requests.find((entry) => entry.pathname === '/v1/setup/seerr').init.body), { url: 'http://seerr:5055' });
  });
});

describe('setup mode and the configured start, as a process', () => {
  it('starts in setup mode with no configuration: health answers, the token is in a 0600 file and never logged, no member listener', async (t) => {
    const directory = await makeTempDir(t, 'jfa-setup-process-');
    const [adminPort, memberPort] = await freePorts(2);
    const child = startProcess(t, { STATE_FILE: path.join(directory, 'grants.json'), ADMIN_PORT: String(adminPort), PORT: String(memberPort) });
    await child.waitFor(/not configured yet/);
    const token = (await readFile(path.join(directory, 'admin-token'), 'utf8')).trim();
    assert.equal((await stat(path.join(directory, 'admin-token'))).mode & 0o777, 0o600);
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${adminPort}/health`)).json(), { status: 'ok', setup: 'required' });
    assert.equal((await fetch(`http://127.0.0.1:${adminPort}/v1/setup`, { headers: { Authorization: `Bearer ${token}` } })).status, 200);
    assert.equal(await portOpen(memberPort), false);
    await assert.rejects(stat(path.join(directory, 'settings.json')), { code: 'ENOENT' });
    assertNoSecret(child.output(), [token]);
  });

  it('goes from setup mode to a running JellyPass in place when the wizard finishes, and keeps the settings across restarts', async (t) => {
    const jellyfin = await createSetupJellyfin();
    const seerr = await createSetupSeerr();
    t.after(async () => { await jellyfin.close(); await seerr.close(); });
    const directory = await makeTempDir(t, 'jfa-setup-flow-');
    const [adminPort] = await freePorts(1);
    const base = `http://127.0.0.1:${adminPort}`;
    const environment = { STATE_FILE: path.join(directory, 'grants.json'), ADMIN_PORT: String(adminPort), ADMIN_TOKEN: SECRETS.adminToken, RECONCILE_INTERVAL_SECONDS: '0', CATALOG_SYNC_INTERVAL_SECONDS: '0' };
    const child = startProcess(t, environment);
    await child.waitFor(/not configured yet/);
    const post = async (step, body) => {
      const response = await fetch(`${base}/v1/setup/${step}`, { method: 'POST', headers: { ...BEARER, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const answer = await response.json();
      assert.equal(response.status, 200, `${step}: ${JSON.stringify(answer)}`);
      return answer;
    };
    await post('jellyfin', { url: jellyfin.url, username: 'admin', password: SECRETS.adminPassword });
    await post('seerr', { url: seerr.url, apiKey: SECRETS.seerrKey });
    assert.equal((await post('webhook', { jellypassUrl: base })).tested, true);
    await post('backfill', {});
    assert.equal((await post('finish', {})).status, 'restarting');
    await child.waitFor(/"message":"server started"/);
    // Running: the admin API answers with the token, and the wizard says so.
    assert.equal((await fetch(`${base}/v1/groups`, { headers: BEARER })).status, 200);
    const status = await (await fetch(`${base}/v1/setup`, { headers: BEARER })).json();
    assert.deepEqual([status.mode, status.restartNeeded, status.missing], ['running', false, []]);
    assert.deepEqual(await (await fetch(`${base}/health`)).json(), { status: 'ok' });
    // The webhook now goes to the running JellyPass, with the token the wizard generated.
    const stored = JSON.parse(await readFile(path.join(directory, 'settings.json'), 'utf8'));
    assert.equal((await stat(path.join(directory, 'settings.json'))).mode & 0o777, 0o600);
    const test = await fetch(`${base}/webhooks/seerr`, { method: 'POST', headers: { Authorization: `Bearer ${stored.webhookToken}` }, body: JSON.stringify({ notificationType: 'TEST_NOTIFICATION', event: '', media: {}, request: { id: '', requestedBy: { jellyfinUserId: '', username: '' } } }) });
    assert.equal(test.status, 202);
    assert.match(child.output(), /"requestBackfillSince":"20/);
    // A change on the running JellyPass waits for "apply", which restarts its services in place.
    await post('backfill', { since: null });
    assert.equal((await (await fetch(`${base}/v1/setup`, { headers: BEARER })).json()).restartNeeded, true);
    const starts = child.output().split('"message":"server started"').length - 1;
    await post('finish', {});
    await child.waitFor(new RegExp(`("message":"server started"[^]*){${starts + 1}}`));
    assert.match(child.output().split('"message":"server started"').at(-1), /"requestBackfillSince":null/);
    assertNoSecret(child.output(), [stored.webhookToken, stored.jellyfinApiKey]);
  });

  it('runs an install configured only by environment variables as before: no settings file, and the wizard shows it locked', async (t) => {
    const jellyfin = await createSetupJellyfin();
    t.after(() => jellyfin.close());
    const directory = await makeTempDir(t, 'jfa-setup-env-');
    const [adminPort] = await freePorts(1);
    const child = startProcess(t, {
      STATE_FILE: path.join(directory, 'grants.json'), ADMIN_PORT: String(adminPort), ADMIN_TOKEN: SECRETS.adminToken,
      JELLYFIN_URL: jellyfin.url, JELLYFIN_API_KEY: 'env-jellyfin-key', WEBHOOK_TOKEN: 'env-webhook-token', RECONCILE_INTERVAL_SECONDS: '0', CATALOG_SYNC_INTERVAL_SECONDS: '0',
    });
    await child.waitFor(/"message":"server started"/);
    assert.doesNotMatch(child.output(), /not configured yet/);
    assert.equal((await fetch(`http://127.0.0.1:${adminPort}/v1/groups`, { headers: BEARER })).status, 200);
    const status = await (await fetch(`http://127.0.0.1:${adminPort}/v1/setup`, { headers: BEARER })).json();
    assert.deepEqual([status.mode, status.completedAt, status.steps.jellyfin.locked, status.steps.secrets.locked, status.missing], ['running', null, true, true, []]);
    await assert.rejects(stat(path.join(directory, 'settings.json')), { code: 'ENOENT' });
    await assert.rejects(stat(path.join(directory, 'admin-token')), { code: 'ENOENT' });
  });

  it('gives an install without ADMIN_TOKEN an admin token of its own in a 0600 file, never the webhook token', async (t) => {
    const jellyfin = await createSetupJellyfin();
    t.after(() => jellyfin.close());
    const directory = await makeTempDir(t, 'jfa-setup-no-admin-token-');
    const file = path.join(directory, 'admin-token');
    const webhookToken = 'env-webhook-token-0000000000000000';
    const [adminPort] = await freePorts(1);
    const environment = {
      STATE_FILE: path.join(directory, 'grants.json'), ADMIN_PORT: String(adminPort), JELLYFIN_URL: jellyfin.url, JELLYFIN_API_KEY: 'env-jellyfin-key',
      WEBHOOK_TOKEN: webhookToken, RECONCILE_INTERVAL_SECONDS: '0', CATALOG_SYNC_INTERVAL_SECONDS: '0',
    };
    const status = async (token, pathname = '/v1/groups') => (await fetch(`http://127.0.0.1:${adminPort}${pathname}`, { headers: { Authorization: `Bearer ${token}` } })).status;
    const child = startProcess(t, environment);
    await child.waitFor(/"message":"server started"/);
    for (const pathname of ['/v1/groups', '/v1/setup', '/metrics']) assert.equal(await status(webhookToken, pathname), 401, pathname);
    const token = (await readFile(file, 'utf8')).trim();
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal(await status(token), 200);
    // The webhook itself is as it was, and the log says where the admin token is, never what it is.
    const hook = await fetch(`http://127.0.0.1:${adminPort}/webhooks/seerr`, { method: 'POST', headers: { Authorization: `Bearer ${webhookToken}` }, body: JSON.stringify({ notificationType: 'TEST_NOTIFICATION', event: '', media: {}, request: { id: '', requestedBy: { jellyfinUserId: '', username: '' } } }) });
    assert.equal(hook.status, 202);
    const warning = child.output().split('\n').filter(Boolean).map((line) => JSON.parse(line)).find((entry) => /ADMIN_TOKEN is not set/.test(entry.message));
    assert.deepEqual([warning.level, warning.adminTokenFile], ['warn', file]);
    assert.match(warning.message, /WEBHOOK_TOKEN no longer/);
    assertNoSecret(child.output(), [token, webhookToken]);
    // The same token after a restart.
    await child.stop();
    const restarted = startProcess(t, environment);
    await restarted.waitFor(/"message":"server started"/);
    assert.equal(await status(token), 200);
  });

  it('refuses to start, in setup mode too, with one value for both tokens, naming them and never the value', async (t) => {
    const directory = await makeTempDir(t, 'jfa-setup-same-token-');
    const [adminPort] = await freePorts(1);
    const same = 'one-value-for-both-0000000000000000';
    const base = { STATE_FILE: path.join(directory, 'grants.json'), ADMIN_PORT: String(adminPort), ADMIN_TOKEN: same, WEBHOOK_TOKEN: same };
    for (const environment of [base, { ...base, JELLYFIN_URL: 'http://127.0.0.1:9', JELLYFIN_API_KEY: 'k' }]) {
      const child = startProcess(t, environment);
      await child.waitFor(/ADMIN_TOKEN and WEBHOOK_TOKEN must be different/);
      await child.stop();
      assert.doesNotMatch(child.output(), /server started|not configured yet/);
      assertNoSecret(child.output(), [same]);
    }
  });

  it('checks the admin token it uses, the file\'s too, against the webhook token it uses, stored or not, in every start mode', async (t) => {
    const at = '2026-10-31T00:00:00.000Z';
    const same = 'one-value-for-both-0000000000000000';
    const example = 'replace-with-a-long-random-secret';
    const complete = { version: 1, createdAt: at, jellyfinUrl: 'http://127.0.0.1:9', jellyfinApiKey: 'stored-key' };
    const [setup, unfinished, finished] = ['setup mode', 'setup mode, not finished', 'running'];
    const cases = [
      // The webhook token from the environment, the admin token from the file.
      { mode: setup, file: same, environment: { WEBHOOK_TOKEN: same }, says: /admin token in the file \S*admin-token and WEBHOOK_TOKEN must be different: delete that file/ },
      { mode: finished, file: same, environment: { WEBHOOK_TOKEN: same, JELLYFIN_URL: 'http://127.0.0.1:9', JELLYFIN_API_KEY: 'k' }, says: /admin token in the file \S*admin-token and WEBHOOK_TOKEN must be different: delete that file/ },
      // The webhook token from the settings file.
      { mode: setup, file: same, settings: { version: 1, createdAt: at, webhookToken: same }, says: /admin token in the file \S*admin-token and the webhook token \(webhookToken in \S*settings\.json\) must be different: delete that file/ },
      { mode: unfinished, file: same, settings: { ...complete, webhookToken: same }, says: /admin token in the file .* must be different/ },
      { mode: finished, file: same, settings: { ...complete, setupCompletedAt: at, webhookToken: same }, says: /admin token in the file .* must be different/ },
      { mode: unfinished, environment: { ADMIN_TOKEN: same }, settings: { ...complete, webhookToken: same }, says: /ADMIN_TOKEN and the webhook token \(webhookToken in \S*settings\.json\) must be different: set ADMIN_TOKEN/ },
      // Example and short values, wherever they come from.
      { mode: setup, file: 'replace-with-a-different-long-random-secret', says: /admin token in the file \S*admin-token is still the example value.*delete that file/ },
      { mode: unfinished, settings: { ...complete, webhookToken: example }, says: /webhook token \(webhookToken in \S*settings\.json\) is still the example value.*remove webhookToken/ },
      { mode: setup, settings: { version: 1, createdAt: at, webhookToken: 'zq7-zq7' }, says: /webhook token \(webhookToken in \S*settings\.json\) is too short.*remove webhookToken/ },
    ];
    const ports = await freePorts(cases.length);
    await Promise.all(cases.map(async ({ mode, file, settings, environment = {}, says }, index) => {
      const directory = await makeTempDir(t, 'jfa-setup-resolved-token-');
      if (file) await writeFile(path.join(directory, 'admin-token'), `${file}\n`, { mode: 0o600 });
      if (settings) await writeFile(path.join(directory, 'settings.json'), JSON.stringify(settings), { mode: 0o600 });
      const child = startProcess(t, { STATE_FILE: path.join(directory, 'grants.json'), ADMIN_PORT: String(ports[index]), RECONCILE_INTERVAL_SECONDS: '0', CATALOG_SYNC_INTERVAL_SECONDS: '0', ...environment });
      await waitUntil(() => child.exited() || /server started|setup is not finished yet|not configured yet/.test(child.output()), 15_000);
      assert.match(child.output(), says, `${index} (${mode})`);
      assert.equal(child.exited(), true, `${index} (${mode})`);
      assertNoSecret(child.output(), [same, example, 'different-long-random-secret', 'zq7-zq7']);
    }));
  });

  it('starts again once the admin token file that held the webhook token is deleted, and never takes the webhook token in setup mode', async (t) => {
    const directory = await makeTempDir(t, 'jfa-setup-replaced-token-');
    const webhookToken = 'one-value-for-both-0000000000000000';
    const file = path.join(directory, 'admin-token');
    await writeFile(file, `${webhookToken}\n`, { mode: 0o600 });
    const [adminPort] = await freePorts(1);
    const environment = { STATE_FILE: path.join(directory, 'grants.json'), ADMIN_PORT: String(adminPort), WEBHOOK_TOKEN: webhookToken };
    const refused = startProcess(t, environment);
    await waitUntil(() => refused.exited() || /not configured yet/.test(refused.output()), 15_000);
    assert.equal(refused.exited(), true);
    await rm(file);
    const child = startProcess(t, environment);
    await child.waitFor(/not configured yet/);
    const status = async (token) => (await fetch(`http://127.0.0.1:${adminPort}/v1/setup`, { headers: { Authorization: `Bearer ${token}` } })).status;
    assert.deepEqual([await status(webhookToken), await status((await readFile(file, 'utf8')).trim())], [401, 200]);
  });

  it('keeps an install running whose environment key was set up with a stored address, and says to set the address too', async (t) => {
    const jellyfin = await createSetupJellyfin();
    t.after(() => jellyfin.close());
    const directory = await makeTempDir(t, 'jfa-setup-stored-address-');
    const at = '2026-10-31T00:00:00.000Z';
    await writeFile(path.join(directory, 'settings.json'), JSON.stringify({ version: 1, createdAt: at, setupCompletedAt: at, jellyfinUrl: jellyfin.url, webhookToken: 'synthetic-webhook-token' }), { mode: 0o600 });
    const [adminPort] = await freePorts(1);
    const child = startProcess(t, { STATE_FILE: path.join(directory, 'grants.json'), ADMIN_PORT: String(adminPort), ADMIN_TOKEN: SECRETS.adminToken, JELLYFIN_API_KEY: 'env-jellyfin-key', RECONCILE_INTERVAL_SECONDS: '0', CATALOG_SYNC_INTERVAL_SECONDS: '0' });
    await child.waitFor(/"message":"server started"/);
    assert.match(child.output(), /JELLYFIN_API_KEY from the environment is used with an address stored by the setup wizard; set JELLYFIN_URL/);
    assertNoSecret(child.output(), ['env-jellyfin-key']);
  });

  it('refuses to start setup mode with an example or very short token in the environment', async (t) => {
    const directory = await makeTempDir(t, 'jfa-setup-weak-token-');
    const [adminPort] = await freePorts(1);
    for (const [name, value] of [['ADMIN_TOKEN', 'replace-with-a-different-long-random-secret'], ['ADMIN_TOKEN', 'zq7'], ['WEBHOOK_TOKEN', 'replace-with-a-long-random-secret']]) {
      const child = startProcess(t, { STATE_FILE: path.join(directory, 'grants.json'), ADMIN_PORT: String(adminPort), [name]: value });
      await child.waitFor(new RegExp(`${name} is (still the example value|too short)`));
      await child.stop();
      assertNoSecret(child.output(), [value]);
    }
  });

  it('lets the environment win over a stored setting at startup', async (t) => {
    const jellyfin = await createSetupJellyfin();
    t.after(() => jellyfin.close());
    const directory = await makeTempDir(t, 'jfa-setup-precedence-');
    await writeFile(path.join(directory, 'settings.json'), JSON.stringify({ version: 1, createdAt: '2026-10-31T00:00:00.000Z', setupCompletedAt: '2026-10-31T00:01:00.000Z', jellyfinUrl: 'http://127.0.0.1:1', jellyfinApiKey: 'stored-key', webhookToken: 'stored-webhook-token-0000000000000000000' }), { mode: 0o600 });
    const [adminPort] = await freePorts(1);
    const child = startProcess(t, { STATE_FILE: path.join(directory, 'grants.json'), ADMIN_PORT: String(adminPort), ADMIN_TOKEN: SECRETS.adminToken, JELLYFIN_URL: jellyfin.url, RECONCILE_INTERVAL_SECONDS: '0', CATALOG_SYNC_INTERVAL_SECONDS: '0' });
    await child.waitFor(/"message":"server started"/);
    const status = await (await fetch(`http://127.0.0.1:${adminPort}/v1/setup`, { headers: BEARER })).json();
    assert.deepEqual([status.steps.jellyfin.url, status.steps.jellyfin.lockedBy, status.steps.jellyfin.source], [jellyfin.url, ['JELLYFIN_URL'], 'settings']);
    // The version check reached the environment's Jellyfin, not the stored address.
    await waitUntil(() => jellyfin.requests.some((entry) => entry.path === '/System/Info/Public'));
  });

  it('stays in setup mode while the wizard has every required setting but was never finished, and serves no household', async (t) => {
    const jellyfin = await createSetupJellyfin();
    t.after(() => jellyfin.close());
    const directory = await makeTempDir(t, 'jfa-setup-unfinished-');
    await writeFile(path.join(directory, 'settings.json'), JSON.stringify({ version: 1, createdAt: '2026-10-31T00:00:00.000Z', jellyfinUrl: jellyfin.url, jellyfinApiKey: 'stored-key', webhookToken: 'stored-webhook-token-0000000000000000000' }), { mode: 0o600 });
    const [adminPort, memberPort] = await freePorts(2);
    const child = startProcess(t, { STATE_FILE: path.join(directory, 'grants.json'), ADMIN_PORT: String(adminPort), PORT: String(memberPort), ADMIN_TOKEN: SECRETS.adminToken, HOUSEHOLD_GATEWAY_ENABLED: 'true', TRUSTED_PROXIES: '127.0.0.1' });
    await child.waitFor(/setup is not finished yet/);
    assert.doesNotMatch(child.output(), /"message":"server started"/);
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${adminPort}/health`)).json(), { status: 'ok', setup: 'required' });
    assert.equal((await fetch(`http://127.0.0.1:${adminPort}/v1/groups`, { headers: BEARER })).status, 503);
    assert.equal(await portOpen(memberPort), false);
    const status = await (await fetch(`http://127.0.0.1:${adminPort}/v1/setup`, { headers: BEARER })).json();
    assert.deepEqual([status.mode, status.missing, status.completedAt], ['setup', [], null]);
    assertNoSecret(child.output(), ['stored-key', 'stored-webhook-token-0000000000000000000']);
  });

  it('starts a finished wizard install directly with the setup token file as its admin token, and rotates it when the file is deleted', async (t) => {
    const jellyfin = await createSetupJellyfin();
    t.after(() => jellyfin.close());
    jellyfin.addKey('stored-jellyfin-key-0000000000000000');
    const directory = await makeTempDir(t, 'jfa-setup-finished-');
    await writeFile(path.join(directory, 'settings.json'), JSON.stringify({ version: 1, createdAt: '2026-10-31T00:00:00.000Z', setupCompletedAt: '2026-10-31T00:05:00.000Z', jellyfinUrl: jellyfin.url, jellyfinApiKey: 'stored-jellyfin-key-0000000000000000', webhookToken: 'stored-webhook-token-0000000000000000000' }), { mode: 0o600 });
    const [adminPort] = await freePorts(1);
    const child = startProcess(t, { STATE_FILE: path.join(directory, 'grants.json'), ADMIN_PORT: String(adminPort), RECONCILE_INTERVAL_SECONDS: '0', CATALOG_SYNC_INTERVAL_SECONDS: '0' });
    await child.waitFor(/"message":"server started"/);
    assert.doesNotMatch(child.output(), /not (configured|finished) yet/);
    const token = (await readFile(path.join(directory, 'admin-token'), 'utf8')).trim();
    assert.equal((await stat(path.join(directory, 'admin-token'))).mode & 0o777, 0o600);
    assert.equal((await fetch(`http://127.0.0.1:${adminPort}/v1/groups`, { headers: { Authorization: `Bearer ${token}` } })).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${adminPort}/v1/groups`, { headers: { Authorization: 'Bearer stored-webhook-token-0000000000000000000' } })).status, 401);
    const status = await (await fetch(`http://127.0.0.1:${adminPort}/v1/setup`, { headers: { Authorization: `Bearer ${token}` } })).json();
    assert.deepEqual([status.mode, status.adminToken], ['running', 'file']);
    assertNoSecret(child.output(), [token, 'stored-jellyfin-key-0000000000000000', 'stored-webhook-token-0000000000000000000']);

    // Rotation as documented: stop, delete admin-token, start again.
    await child.stop();
    await rm(path.join(directory, 'admin-token'));
    const restarted = startProcess(t, { STATE_FILE: path.join(directory, 'grants.json'), ADMIN_PORT: String(adminPort), RECONCILE_INTERVAL_SECONDS: '0', CATALOG_SYNC_INTERVAL_SECONDS: '0' });
    await restarted.waitFor(/"message":"server started"/);
    const rotated = (await readFile(path.join(directory, 'admin-token'), 'utf8')).trim();
    assert.match(rotated, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(rotated, token);
    assert.equal((await stat(path.join(directory, 'admin-token'))).mode & 0o777, 0o600);
    for (const pathname of ['/v1/groups', '/v1/setup', '/metrics']) {
      assert.equal((await fetch(`http://127.0.0.1:${adminPort}${pathname}`, { headers: { Authorization: `Bearer ${token}` } })).status, 401, `old token, ${pathname}`);
      assert.equal((await fetch(`http://127.0.0.1:${adminPort}${pathname}`, { headers: { Authorization: `Bearer ${rotated}` } })).status, 200, `new token, ${pathname}`);
    }
    // The settings file is untouched by the rotation, and neither token is logged.
    assert.equal(JSON.parse(await readFile(path.join(directory, 'settings.json'), 'utf8')).jellyfinApiKey, 'stored-jellyfin-key-0000000000000000');
    assertNoSecret(restarted.output(), [token, rotated]);
  });
});

/** JellyPass as a child process with only `environment` (and PATH); stopped when the test ends. */
function startProcess(t, environment) {
  let output = '';
  const child = spawn(process.execPath, [ENTRYPOINT], { env: { PATH: process.env.PATH, ...environment }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const exited = new Promise((resolve) => child.once('close', resolve));
  t.after(async () => {
    child.kill('SIGTERM');
    await exited;
  });
  return {
    output: () => output,
    exited: () => child.exitCode !== null,
    /** Stops it now (SIGTERM) and waits for it to exit; the test's own cleanup is then a no-op. */
    stop: async () => {
      child.kill('SIGTERM');
      await exited;
    },
    waitFor: async (pattern) => {
      await waitUntil(() => pattern.test(output) || child.exitCode !== null, 15_000);
      assert.match(output, pattern);
    },
  };
}

async function waitUntil(predicate, timeoutMs = 5_000) {
  const until = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function freePorts(count) {
  const { createServer } = await import('node:net');
  const servers = await Promise.all(Array.from({ length: count }, () => new Promise((resolve) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => resolve(server));
  })));
  const ports = servers.map((server) => server.address().port);
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  return ports;
}

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}

/** One request written as it is, and its whole answer (the connection is closed after it). */
function rawRequest(base, method, pathname, headers, body) {
  const { port } = new URL(base);
  return new Promise((resolve, reject) => {
    const socket = connect(Number(port), '127.0.0.1');
    let answer = '';
    socket.once('connect', () => {
      const lines = Object.entries({ ...headers, Connection: 'close' }).map(([name, value]) => `${name}: ${value}\r\n`).join('');
      socket.write(`${method} ${pathname} HTTP/1.1\r\n${lines}\r\n${body}`);
    });
    socket.on('data', (chunk) => { answer += chunk; });
    socket.once('close', () => resolve(answer));
    socket.once('error', (error) => (error.code === 'ECONNRESET' ? resolve(answer) : reject(error)));
  });
}
