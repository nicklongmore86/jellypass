import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterEach, describe, it, mock } from 'node:test';
import { loadConfig } from '../dist/config.js';

const BASE = {
  WEBHOOK_TOKEN: 'synthetic-webhook-token',
  ADMIN_TOKEN: 'synthetic-admin-token',
  JELLYFIN_URL: 'http://jellyfin.test',
  JELLYFIN_API_KEY: 'jellyfin-key',
  SEERR_URL: 'http://seerr.test',
  SEERR_API_KEY: 'seerr-key',
};
const KEYS = [...Object.keys(BASE), 'REQUEST_BACKFILL_SINCE', 'REQUEST_BACKFILL_ENABLED', 'LOG_LEVEL', 'WS_IDLE_TIMEOUT_MS', 'WS_UPSTREAM_IDLE_TIMEOUT_MS', 'JELLYQUEST_BRIDGE_ENABLED', 'TRUSTED_PROXIES', 'TMDB_API_KEY', 'HOUSEHOLD_APP_ENABLED', 'HOUSEHOLD_DOMAIN', 'HOUSEHOLD_HOST_PREFIX', 'HOUSEHOLD_GATEWAY_ENABLED', 'TV_ADDON_ENABLED', 'TV_ADDON_HOUSEHOLDS', 'HOST', 'PORT', 'ADMIN_HOST', 'ADMIN_PORT', 'LEGACY_WEBHOOK_ON_MEMBER_PORT', 'JELLYFIN_UNTESTED_VERSION_OK', 'HOUSEHOLD_PLUGIN_ROUTES', 'JELLYFIN_PUBLIC_URLS', 'SEERR_PUBLIC_URL', 'GET_THIS_LIMIT_PER_USER', 'GET_THIS_LIMIT_PER_IP', 'GET_THIS_LIMIT_PER_HOUSEHOLD', 'GET_THIS_WINDOW_SECONDS', 'GET_THIS_DAILY_LIMIT_PER_USER'];
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

function load(overrides = {}) {
  for (const key of KEYS) delete process.env[key];
  for (const [key, value] of Object.entries({ ...BASE, ...overrides })) {
    if (value !== undefined) process.env[key] = value;
  }
  return loadConfig();
}

function restoreEnvironment() {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
}

const TMDB_V3_KEY = 'f00dfeedf00dfeedf00dfeedf00dfeed';
const TMDB_V4_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJhdWQiOiJzeW50aGV0aWMiLCJzdWIiOiJ0ZXN0In0.c3ludGhldGljLXNpZ25hdHVyZQ';

describe('the admin and webhook tokens', () => {
  afterEach(restoreEnvironment);

  it('are separate: no admin token is an error, never the webhook token, and one value for both is refused', () => {
    assert.throws(() => load({ ADMIN_TOKEN: undefined }), /^Error: ADMIN_TOKEN is required$/);
    assert.throws(() => load({ ADMIN_TOKEN: ' ' }), /^Error: ADMIN_TOKEN is required$/);
    assert.throws(() => load({ ADMIN_TOKEN: BASE.WEBHOOK_TOKEN }), (error) => /ADMIN_TOKEN and WEBHOOK_TOKEN must be different/.test(error.message) && !error.message.includes(BASE.WEBHOOK_TOKEN));
    assert.deepEqual([load().adminToken, load().webhookToken], [BASE.ADMIN_TOKEN, BASE.WEBHOOK_TOKEN]);
  });

  it('are refused as the documented placeholders, or shorter than 16 characters, naming the variable and never the value', async () => {
    const files = await Promise.all(['.env.example', 'README.md'].map((name) => readFile(new URL(`../${name}`, import.meta.url), 'utf8')));
    const documented = files.flatMap((text) => [...text.matchAll(/^(?:WEBHOOK|ADMIN)_TOKEN=(.+)$/gm)].map((match) => match[1]));
    assert.equal(documented.length, 4);
    for (const name of ['WEBHOOK_TOKEN', 'ADMIN_TOKEN']) {
      const refused = (value) => assert.throws(() => load({ [name]: value }), (error) => error.message.startsWith(`${name} `) && !error.message.includes(value.trim()), `${name} ${value}`);
      for (const value of [...documented, 'YOUR_WEBHOOK_TOKEN', 'Replace-With-A-Long-Random-Secret', ' long-random-secret ']) {
        refused(value);
        assert.throws(() => load({ [name]: value }), /is still the example value/);
      }
      for (const value of ['zq7', 'zq7-zq7-zq7-zq7']) refused(value);
      assert.throws(() => load({ [name]: 'zq7-zq7-zq7-zq7' }), /is too short.*at least 16 characters.*openssl rand -hex 32/);
    }
    // The documented generator, the wizard's own tokens, and shorter random ones that are still long enough.
    for (const value of [randomBytes(32).toString('hex'), randomBytes(32).toString('base64url'), randomBytes(16).toString('hex'), randomBytes(12).toString('base64')]) {
      assert.equal(load({ WEBHOOK_TOKEN: value }).webhookToken, value);
      assert.equal(load({ ADMIN_TOKEN: value }).adminToken, value);
    }
  });
});

describe('JELLYFIN_UNTESTED_VERSION_OK', () => {
  afterEach(restoreEnvironment);

  it('is unset by default, and one exact version when set', () => {
    assert.equal(load().jellyfinUntestedVersionOk, undefined);
    assert.equal(load({ JELLYFIN_UNTESTED_VERSION_OK: ' ' }).jellyfinUntestedVersionOk, undefined);
    assert.equal(load({ JELLYFIN_UNTESTED_VERSION_OK: ' 13.0.0 ' }).jellyfinUntestedVersionOk, '13.0.0');
    for (const value of ['13.0.0, 13.1.0', '13.*', '13.0.0 13.1.0', '../13']) {
      assert.throws(() => load({ JELLYFIN_UNTESTED_VERSION_OK: value }), /JELLYFIN_UNTESTED_VERSION_OK must be one exact Jellyfin version/, value);
    }
  });
});

describe('"Request" limits', () => {
  afterEach(restoreEnvironment);

  it('default to 30 per user, 60 per address and 60 per household in each 10 minutes', () => {
    assert.deepEqual(load().getThisLimits, { perUser: 30, perClient: 60, perHousehold: 60, windowMs: 600_000 });
    const empty = { GET_THIS_LIMIT_PER_USER: '', GET_THIS_LIMIT_PER_IP: ' ', GET_THIS_LIMIT_PER_HOUSEHOLD: '', GET_THIS_WINDOW_SECONDS: '' };
    assert.deepEqual(load(empty).getThisLimits, { perUser: 30, perClient: 60, perHousehold: 60, windowMs: 600_000 });
  });

  it('takes each from the environment', () => {
    assert.deepEqual(load({ GET_THIS_LIMIT_PER_USER: '5', GET_THIS_LIMIT_PER_IP: ' 100 ', GET_THIS_LIMIT_PER_HOUSEHOLD: '100000', GET_THIS_WINDOW_SECONDS: '3600' }).getThisLimits, {
      perUser: 5, perClient: 100, perHousehold: 100_000, windowMs: 3_600_000,
    });
    assert.equal(load({ GET_THIS_WINDOW_SECONDS: '1' }).getThisLimits.windowMs, 1000);
  });

  it('refuses to start on a value that is not a whole number in range, naming the setting', () => {
    assert.equal(load().getThisDailyLimit, 30);
    assert.equal(load({ GET_THIS_DAILY_LIMIT_PER_USER: ' 5 ' }).getThisDailyLimit, 5);
    for (const [name, max] of [['GET_THIS_DAILY_LIMIT_PER_USER', 1000], ['GET_THIS_LIMIT_PER_USER', 100000], ['GET_THIS_LIMIT_PER_IP', 100000], ['GET_THIS_LIMIT_PER_HOUSEHOLD', 100000], ['GET_THIS_WINDOW_SECONDS', 3600]]) {
      for (const value of ['0', '-1', '1.5', '1e3', '030', '+5', 'ten', '0x10', String(max + 1)]) {
        assert.throws(() => load({ [name]: value }), new RegExp(`^Error: ${name} must be a whole number between 1 and ${max}$`), `${name}=${value}`);
      }
    }
  });
});

describe('TMDB configuration', () => {
  afterEach(restoreEnvironment);

  it('is optional, and a TMDB API key or read access token when set, never quoted in an error', () => {
    assert.equal(load().tmdbApiKey, undefined);
    assert.equal(load({ TMDB_API_KEY: ` ${TMDB_V3_KEY} ` }).tmdbApiKey, TMDB_V3_KEY);
    assert.equal(load({ TMDB_API_KEY: TMDB_V4_TOKEN }).tmdbApiKey, TMDB_V4_TOKEN);
    for (const value of ['secret-value', `${TMDB_V3_KEY}0`, 'eyJsecret.value', `Bearer ${TMDB_V4_TOKEN}`]) {
      assert.throws(() => load({ TMDB_API_KEY: value }), (error) =>
        /TMDB_API_KEY must be a TMDB API key/.test(error.message) && !error.message.includes(value.slice(0, 8)), value);
    }
  });
});

describe('household app configuration', () => {
  afterEach(restoreEnvironment);

  it('is off by default, even with everything it needs configured', () => {
    assert.equal(load().householdAppEnabled, false);
    assert.equal(load({ HOUSEHOLD_DOMAIN: 'example.test', TRUSTED_PROXIES: '192.0.2.1', TMDB_API_KEY: TMDB_V3_KEY }).householdAppEnabled, false);
    assert.equal(load({ HOUSEHOLD_APP_ENABLED: 'false' }).householdAppEnabled, false);
  });

  it('needs household hosts, Seerr and TMDB when enabled', () => {
    const ready = { HOUSEHOLD_APP_ENABLED: 'true', HOUSEHOLD_DOMAIN: 'example.test', TRUSTED_PROXIES: '192.0.2.1', TMDB_API_KEY: TMDB_V3_KEY };
    assert.equal(load(ready).householdAppEnabled, true);
    assert.equal(load({ ...ready, HOUSEHOLD_APP_ENABLED: '1' }).householdAppEnabled, true);
    for (const missing of ['HOUSEHOLD_DOMAIN', 'TMDB_API_KEY']) {
      assert.throws(() => load({ ...ready, [missing]: undefined }), /SEERR_API_KEY and TMDB_API_KEY are required when HOUSEHOLD_APP_ENABLED is true/, missing);
    }
    assert.throws(() => load({ ...ready, SEERR_URL: undefined, SEERR_API_KEY: undefined }), /SEERR_URL, SEERR_API_KEY and TMDB_API_KEY are required/);
    assert.throws(() => load({ ...ready, HOUSEHOLD_APP_ENABLED: 'yes' }), /HOUSEHOLD_APP_ENABLED must be true, false, 1, or 0/);
  });
});

describe('listeners and the household gateway', () => {
  afterEach(restoreEnvironment);

  it('puts the admin listener on 127.0.0.1:8788 and the member listener on 0.0.0.0:8787 by default', () => {
    const config = load();
    assert.deepEqual([config.adminHost, config.adminPort, config.host, config.port], ['127.0.0.1', 8788, '0.0.0.0', 8787]);
    assert.equal(config.householdGatewayEnabled, false);
    assert.equal(config.legacyWebhookOnMemberPort, false);
    const custom = load({ ADMIN_HOST: '192.0.2.5', ADMIN_PORT: '9000', HOST: '127.0.0.1', PORT: '9001' });
    assert.deepEqual([custom.adminHost, custom.adminPort, custom.host, custom.port], ['192.0.2.5', 9000, '127.0.0.1', 9001]);
    for (const value of ['0', '65536', 'x']) assert.throws(() => load({ ADMIN_PORT: value }), /ADMIN_PORT must be an integer between 1 and 65535/, value);
  });

  it('turns the gateway on with HOUSEHOLD_GATEWAY_ENABLED or HOUSEHOLD_DOMAIN, and then requires TRUSTED_PROXIES', () => {
    for (const env of [{ HOUSEHOLD_DOMAIN: 'example.test' }, { HOUSEHOLD_GATEWAY_ENABLED: 'true' }]) {
      assert.throws(() => load(env), /^Error: TRUSTED_PROXIES is required when the household gateway is on/, JSON.stringify(env));
      assert.throws(() => load({ ...env, TRUSTED_PROXIES: ' , ' }), /TRUSTED_PROXIES is required/, JSON.stringify(env));
      assert.equal(load({ ...env, TRUSTED_PROXIES: '192.0.2.1' }).householdGatewayEnabled, true);
    }
    // The legacy rule only with HOUSEHOLD_DOMAIN; its prefix defaults to jelly-.
    assert.equal(load({ HOUSEHOLD_GATEWAY_ENABLED: 'true', TRUSTED_PROXIES: '192.0.2.1' }).householdDomain, undefined);
    assert.equal(load({ HOUSEHOLD_DOMAIN: 'example.test', TRUSTED_PROXIES: '192.0.2.1' }).householdHostPrefix, 'jelly-');
    // Off explicitly, even with a domain: no member listener, so no proxy is required.
    assert.equal(load({ HOUSEHOLD_DOMAIN: 'example.test', HOUSEHOLD_GATEWAY_ENABLED: 'false' }).householdGatewayEnabled, false);
  });

  it('refuses one port for both listeners while the gateway is on, and reads LEGACY_WEBHOOK_ON_MEMBER_PORT', () => {
    const on = { HOUSEHOLD_GATEWAY_ENABLED: 'true', TRUSTED_PROXIES: '192.0.2.1' };
    assert.throws(() => load({ ...on, PORT: '8787', ADMIN_PORT: '8787' }), /ADMIN_PORT must differ from PORT/);
    assert.equal(load({ PORT: '8787', ADMIN_PORT: '8787' }).adminPort, 8787, 'no member listener without the gateway');
    assert.equal(load({ ...on, LEGACY_WEBHOOK_ON_MEMBER_PORT: 'true' }).legacyWebhookOnMemberPort, true);
    assert.throws(() => load({ LEGACY_WEBHOOK_ON_MEMBER_PORT: 'yes' }), /LEGACY_WEBHOOK_ON_MEMBER_PORT must be true, false, 1, or 0/);
  });
});

it('warns about the deprecated list once per process without logging its value', async (t) => {
  t.after(restoreEnvironment);
  const warnings = [];
  t.mock.method(console, 'warn', (message) => warnings.push(message));
  const { loadConfig: fresh } = await import('../dist/config.js?deprecation-once');
  load({ TV_ADDON_HOUSEHOLDS: 'private-selection-canary' });
  warnings.length = 0;
  fresh();
  fresh();
  const matching = warnings.filter((message) => message.includes('TV_ADDON_HOUSEHOLDS is deprecated'));
  assert.equal(matching.length, 1);
  assert.ok(!warnings.join('').includes('private-selection-canary'), 'the value must not appear in a warning');
  restoreEnvironment();
});

describe('TV add-on configuration', () => {
  afterEach(restoreEnvironment);
  const app = { HOUSEHOLD_APP_ENABLED: 'true', HOUSEHOLD_DOMAIN: 'example.test', TRUSTED_PROXIES: '192.0.2.1', TMDB_API_KEY: TMDB_V3_KEY };

  it('is off by default, even with households listed', () => {
    assert.equal(load(app).tvAddonEnabled, false);
    assert.equal(load({ ...app, TV_ADDON_HOUSEHOLDS: 'grove' }).tvAddonEnabled, false);
    assert.equal(load({ ...app, TV_ADDON_ENABLED: 'false', TV_ADDON_HOUSEHOLDS: '*' }).tvAddonEnabled, false);
  });

  it('enables the service independently of the deprecated household selection', () => {
    assert.deepEqual(load({ ...app, TV_ADDON_ENABLED: 'true', TV_ADDON_HOUSEHOLDS: 'grove' }).tvAddonEnabled, true);
    assert.deepEqual(load({ ...app, TV_ADDON_ENABLED: '1', TV_ADDON_HOUSEHOLDS: ' Grove, mill,,grove ' }).tvAddonEnabled, true);
    assert.equal(load({ ...app, TV_ADDON_ENABLED: 'true', TV_ADDON_HOUSEHOLDS: '*' }).tvAddonEnabled, true);
  });

  it('keeps a set TV_ADDON_HOUSEHOLDS as the 4.0.0 selection, and hands over to the switches when unset', () => {
    const on = { ...app, TV_ADDON_ENABLED: 'true' };
    assert.equal(load({ ...on, TV_ADDON_HOUSEHOLDS: ' * ' }).tvAddonHouseholds, 'all');
    assert.deepEqual(load({ ...on, TV_ADDON_HOUSEHOLDS: ' Grove, mill,,grove ' }).tvAddonHouseholds, ['grove', 'mill']);
    assert.equal('tvAddonHouseholds' in load(on), false);
    assert.equal('tvAddonHouseholds' in load({ ...on, TV_ADDON_HOUSEHOLDS: '  ' }), false);
    assert.equal('tvAddonHouseholds' in load({ ...app, TV_ADDON_HOUSEHOLDS: '*' }), false, 'ignored while the add-on is off, as in 4.0.0');
    assert.throws(() => load({ ...on, TV_ADDON_HOUSEHOLDS: 'grove,bad id' }), /TV_ADDON_HOUSEHOLDS must list household IDs/);
    assert.throws(() => load({ ...on, TV_ADDON_HOUSEHOLDS: ',' }), /TV_ADDON_HOUSEHOLDS must list household IDs/);
  });

  it('needs the household app but no environment household list', () => {
    assert.throws(() => load({ TV_ADDON_ENABLED: 'true', TV_ADDON_HOUSEHOLDS: 'grove' }), /HOUSEHOLD_APP_ENABLED is required when TV_ADDON_ENABLED is true/);
    assert.equal(load({ ...app, TV_ADDON_ENABLED: 'true' }).tvAddonEnabled, true);
    assert.throws(() => load({ ...app, TV_ADDON_ENABLED: 'yes', TV_ADDON_HOUSEHOLDS: 'grove' }), /TV_ADDON_ENABLED must be true, false, 1, or 0/);
  });
});

describe('request backfill configuration', () => {
  afterEach(restoreEnvironment);

  it('is enabled by default only when REQUEST_BACKFILL_SINCE is set', () => {
    const off = load();
    assert.equal(off.requestBackfillEnabled, false);
    assert.equal(off.requestBackfillSince, undefined);

    const on = load({ REQUEST_BACKFILL_SINCE: '2026-10-15' });
    assert.equal(on.requestBackfillEnabled, true);
    assert.equal(on.requestBackfillSince.toISOString(), '2026-10-15T00:00:00.000Z');

    assert.equal(load({ REQUEST_BACKFILL_SINCE: '2026-10-15', REQUEST_BACKFILL_ENABLED: 'false' }).requestBackfillEnabled, false);
  });

  it('requires a cutoff and Seerr when enabled', () => {
    assert.throws(() => load({ REQUEST_BACKFILL_ENABLED: 'true' }), /REQUEST_BACKFILL_SINCE is required/);
    assert.throws(
      () => load({ REQUEST_BACKFILL_SINCE: '2026-10-15', SEERR_URL: undefined, SEERR_API_KEY: undefined }),
      /SEERR_URL and SEERR_API_KEY are required when REQUEST_BACKFILL_ENABLED/,
    );
    assert.equal(load({ REQUEST_BACKFILL_SINCE: '2026-10-15', REQUEST_BACKFILL_ENABLED: '0', SEERR_URL: undefined, SEERR_API_KEY: undefined }).requestBackfillEnabled, false);
  });

  it('parses dates as UTC midnight and date-times with an explicit offset', () => {
    const since = (value) => load({ REQUEST_BACKFILL_SINCE: value }).requestBackfillSince.toISOString();
    assert.equal(since('2024-02-29'), '2024-02-29T00:00:00.000Z');
    assert.equal(since('2026-10-15T08:00Z'), '2026-10-15T08:00:00.000Z');
    assert.equal(since('2026-10-15T08:00:00+02:00'), '2026-10-15T06:00:00.000Z');
    assert.equal(since('2026-10-15T08:00:00.250-05:30'), '2026-10-15T13:30:00.250Z');
  });

  it('rejects malformed, impossible, and offset-less values', () => {
    for (const value of [
      'yesterday',
      '2026-02-30',
      '2025-02-29',
      '2026-13-01',
      '2026-10-15T08:00:00',
      '2026-10-15T25:00Z',
      '2026-10-15T08:60Z',
      '2026-10-15T08:00+15:00',
      '15/10/2026',
      '2026-10-15 08:00Z',
    ]) {
      assert.throws(() => load({ REQUEST_BACKFILL_SINCE: value }), /REQUEST_BACKFILL_SINCE must be/, value);
    }
  });
});

describe('logging and WebSocket configuration', () => {
  afterEach(() => {
    restoreEnvironment();
    mock.restoreAll();
  });

  it('defaults LOG_LEVEL to info and accepts levels and aliases case-insensitively', () => {
    const warn = mock.method(console, 'warn', () => {});
    assert.equal(load().logLevel, 'info');
    assert.equal(load({ LOG_LEVEL: '' }).logLevel, 'info');
    for (const [value, level] of [
      [' DEBUG ', 'debug'], ['trace', 'debug'], ['Verbose', 'debug'],
      ['info', 'info'], ['Information', 'info'],
      ['warn', 'warn'], ['WARNING', 'warn'],
      ['error', 'error'], ['err', 'error'],
    ]) {
      assert.equal(load({ LOG_LEVEL: value }).logLevel, level, value);
    }
    assert.equal(logLevelWarnings(warn).length, 0);
  });

  it('falls back to info with one startup warning naming an unrecognised LOG_LEVEL', () => {
    const warn = mock.method(console, 'warn', () => {});
    for (const value of ['loud', '1', 'Debugging']) {
      warn.mock.resetCalls();
      assert.equal(load({ LOG_LEVEL: value }).logLevel, 'info', value);
      const warnings = logLevelWarnings(warn);
      assert.equal(warnings.length, 1, value);
      assert.equal(warnings[0].value, value);
      assert.match(warnings[0].message, /using info/);
    }
  });

  it('defaults WS_IDLE_TIMEOUT_MS to five minutes and allows 0 to disable it', () => {
    assert.equal(load().webSocketIdleTimeoutMs, 300_000);
    assert.equal(load({ WS_IDLE_TIMEOUT_MS: '' }).webSocketIdleTimeoutMs, 300_000);
    assert.equal(load({ WS_IDLE_TIMEOUT_MS: '0' }).webSocketIdleTimeoutMs, 0);
    assert.equal(load({ WS_IDLE_TIMEOUT_MS: '600000' }).webSocketIdleTimeoutMs, 600_000);
    assert.equal(load({ WS_IDLE_TIMEOUT_MS: '86400000' }).webSocketIdleTimeoutMs, 86_400_000);
  });

  it('defaults WS_UPSTREAM_IDLE_TIMEOUT_MS to three minutes and allows 0 to disable it', () => {
    assert.equal(load().webSocketUpstreamIdleTimeoutMs, 180_000);
    assert.equal(load({ WS_UPSTREAM_IDLE_TIMEOUT_MS: '' }).webSocketUpstreamIdleTimeoutMs, 180_000);
    assert.equal(load({ WS_UPSTREAM_IDLE_TIMEOUT_MS: '0' }).webSocketUpstreamIdleTimeoutMs, 0);
    assert.equal(load({ WS_UPSTREAM_IDLE_TIMEOUT_MS: '120000' }).webSocketUpstreamIdleTimeoutMs, 120_000);
  });

  for (const name of ['WS_IDLE_TIMEOUT_MS', 'WS_UPSTREAM_IDLE_TIMEOUT_MS']) {
    it(`rejects negative, non-numeric, fractional, and oversized ${name} values`, () => {
      for (const value of ['-1', '-300000', 'abc', '300s', '1e5', '1.5', '0x10', '86400001']) {
        assert.throws(() => load({ [name]: value }), new RegExp(`${name} must be an integer between 0 and 86400000`), value);
      }
    });

    it(`warns when ${name} would cut off healthy Jellyfin connections`, () => {
      const warn = mock.method(console, 'warn', () => {});
      const named = () => warn.mock.calls.filter((call) => JSON.parse(call.arguments[0]).message.startsWith(`${name} `));
      load({ [name]: '30000' });
      load({ [name]: '60000' });
      assert.equal(named().length, 2);
      warn.mock.resetCalls();
      load({ [name]: '0' });
      load({ [name]: '60001' });
      assert.equal(named().length, 0);
    });
  }

});

function logLevelWarnings(warn) {
  return warn.mock.calls.map((call) => JSON.parse(call.arguments[0])).filter((entry) => entry.message.startsWith('LOG_LEVEL'));
}

describe('trusted proxy configuration', () => {
  afterEach(restoreEnvironment);

  it('defaults TRUSTED_PROXIES to an empty list', () => {
    assert.deepEqual(load().trustedProxies, []);
    assert.deepEqual(load({ TRUSTED_PROXIES: '' }).trustedProxies, []);
    assert.deepEqual(load({ TRUSTED_PROXIES: ' , ' }).trustedProxies, []);
  });

  it('accepts IPv4 and IPv6 addresses and CIDR ranges with surrounding whitespace', () => {
    assert.deepEqual(
      load({ TRUSTED_PROXIES: ' 192.0.2.10 , 198.51.100.0/24,2001:DB8::1, fd00::/8,::ffff:203.0.113.7, 10.0.0.0/8,' }).trustedProxies,
      ['192.0.2.10', '198.51.100.0/24', '2001:db8::1', 'fd00::/8', '203.0.113.7', '10.0.0.0/8'],
    );
  });

  it('stores entries in canonical form', () => {
    assert.deepEqual(
      load({ TRUSTED_PROXIES: '::FFFF:CB00:7105, 0:0:0:0:0:ffff:c000:0200/120, ::ffff:0:0/96, 2001:0DB8:0:0::/32, fe80::1%eth0, 0000::0001' }).trustedProxies,
      ['203.0.113.5', '192.0.2.0/24', '0.0.0.0/0', '2001:db8::/32', 'fe80::1', '::1'],
    );
  });

  it('refuses to start on an invalid entry and names it', () => {
    for (const value of ['::ffff:0:0/95', '[2001:db8::1]', '[2001:db8::1]:443', 'fe80::1%', '192.0.2.1%eth0', '2001:db8::1::1', 'proxy.example.test', '192.0.2.300', '192.0.2.0/33', '2001:db8::/129', '10.0.0.0/', '10.0.0.0/8/8', '10.0.0.0/-1', '10.0.0.0/abc', '192.0.2.1:8080']) {
      assert.throws(
        () => load({ TRUSTED_PROXIES: `192.0.2.1, ${value}` }),
        { message: `TRUSTED_PROXIES must be a comma-separated list of IP addresses or CIDR ranges; "${value}" is not valid` },
        value,
      );
    }
  });
});

describe('removed configuration', () => {
  afterEach(() => {
    restoreEnvironment();
    mock.restoreAll();
  });

  it('warns but still starts when JELLYQUEST_BRIDGE_ENABLED is set', () => {
    const warn = mock.method(console, 'warn', () => {});
    const removedWarnings = () => warn.mock.calls
      .map((call) => JSON.parse(call.arguments[0]))
      .filter((entry) => entry.message.includes('JELLYQUEST_BRIDGE_ENABLED'));

    assert.equal(load().jellyfinUrl, 'http://jellyfin.test');
    assert.equal(removedWarnings().length, 0);

    for (const value of ['true', 'false']) {
      warn.mock.resetCalls();
      const config = load({ JELLYQUEST_BRIDGE_ENABLED: value, SEERR_URL: undefined, SEERR_API_KEY: undefined });
      assert.equal('jellyquestBridgeEnabled' in config, false);
      const warnings = removedWarnings();
      assert.equal(warnings.length, 1, value);
      assert.equal(warnings[0].level, 'warn');
    }
  });
});

describe('additional household plugin configuration', () => {
  afterEach(restoreEnvironment);
  it('fails config loading for elevated namespaces and historical refusals', () => {
    for (const route of ['/plugins/abc/configuration', '/auth/keys', '/system/configuration', '/startup/user', '/users/abc/policy', '/scheduledtasks', '/items/abc/refresh', '/libraries/availableoptions', '/library/media/updated', '/jellyfinenhanced/reviews']) {
      assert.throws(() => load({ HOUSEHOLD_PLUGIN_ROUTES: route }), /HOUSEHOLD_PLUGIN_ROUTES.*elevated\/admin.*historically refused/, route);
    }
  });
});
