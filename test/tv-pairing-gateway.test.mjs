// TV pairing on the Samsung app, the gateway's part (docs/household-access.md, "Pairing a TV"): a paired TV lists the
// household's profiles and signs one in from its app's origin with its device secret, so where pairing is available the
// household address answers the preflights of GET /Users/Public and POST /Users/AuthenticateByName from the app's
// origins (file:// and null), and lets those origins read the answers, never with credentials. Everywhere else, and for
// every other origin or preflight, the answers are as before. Every person, password and address is synthetic.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ALICE, ANN, HOST_B } from './support/household-app.mjs';
import { PASSWORD, adminCall, appWorld, mediaBrowser, member, startApp, turnOn, unlock } from './support/household-login.mjs';
import { devices, pairTv, pairingApp } from './support/household-pairing.mjs';

const APP_ORIGINS = ['file://', 'null'];
const OTHER_ORIGINS = ['https://evil.example', 'https://media-grove.example.test', 'File://', 'null, null', 'tizen-app://AprZAARz4r.Jellyfin'];
/** Jellyfin web's own Authorization before a sign-in, as the Samsung app sends it (no token yet). */
const TIZEN_AUTH = mediaBrowser({ Client: 'Jellyfin for Tizen', Device: 'Samsung Smart TV', DeviceId: 'tizen-device-1', Version: '12.3.0' });
/** The two routes, each with the method and request headers the app's preflight asks for (as Chromium lists them). */
const ROUTES = [
  { path: '/Users/Public', method: 'GET', asked: 'authorization,x-jellypass-device', allowed: 'Authorization, X-Jellypass-Device' },
  { path: '/Users/AuthenticateByName', method: 'POST', asked: 'authorization,content-type,x-jellypass-device', allowed: 'Authorization, Content-Type, X-Jellypass-Device' },
];
const corsHeaders = (answer) => Object.keys(answer.headers).filter((name) => name.startsWith('access-control-')).sort();
const preflight = (app, pathname, origin, method, asked, host) => member(app, 'OPTIONS', pathname, {
  host,
  headers: { ...(origin === undefined ? {} : { Origin: origin }), 'Access-Control-Request-Method': method, ...(asked === undefined ? {} : { 'Access-Control-Request-Headers': asked }) },
});
/** What an answer is made of, apart from its date and connection headers. */
const shape = (answer) => ({
  status: answer.status,
  headers: Object.fromEntries(Object.entries(answer.headers).filter(([name]) => !['date', 'connection', 'keep-alive', 'transfer-encoding'].includes(name))),
  text: answer.text,
});
const jellyfinCalls = (app) => app.jellyfin.requests.length;

describe('TV pairing on the Samsung app: the gateway', { timeout: 60_000 }, () => {
  it('answers the app\'s preflights for the profile list and a sign-in itself, before Jellyfin, allowing only what the app sends', async (t) => {
    const app = await pairingApp(t);
    const before = jellyfinCalls(app);
    for (const origin of APP_ORIGINS) {
      for (const route of ROUTES) {
        for (const spelling of [route.path, route.path.toLowerCase(), route.path.toUpperCase()]) {
          for (const asked of [route.asked, route.asked.toUpperCase().split(',').join(' , '), 'x-jellypass-device', undefined]) {
            const answer = await preflight(app, spelling, origin, route.method, asked);
            assert.equal(answer.status, 204, `${origin} ${spelling} ${asked}: ${answer.text}`);
            assert.equal(answer.text, '');
            assert.equal(answer.headers['access-control-allow-origin'], origin);
            assert.equal(answer.headers['access-control-allow-methods'], route.method);
            assert.equal(answer.headers['access-control-allow-headers'], route.allowed);
            assert.equal(answer.headers['access-control-max-age'], '600');
            assert.equal(answer.headers['access-control-allow-credentials'], undefined, 'credentials are never allowed');
            assert.equal(answer.headers.vary, 'Origin');
            assert.equal(answer.headers['cache-control'], 'no-store');
          }
        }
      }
    }
    assert.equal(jellyfinCalls(app), before, 'a preflight never reaches Jellyfin');
  });

  it('does not answer a preflight from any other origin, or one asking for another method or header', async (t) => {
    const app = await pairingApp(t);
    for (const route of ROUTES) {
      for (const origin of OTHER_ORIGINS) {
        const answer = await preflight(app, route.path, origin, route.method, route.asked);
        assert.deepEqual(corsHeaders(answer), [], `${origin} ${route.path}`);
        assert.notEqual(answer.status, 204, `${origin} ${route.path}`);
      }
      for (const [method, asked] of [
        [route.method === 'GET' ? 'POST' : 'GET', route.asked],
        ['PUT', undefined],
        [route.method.toLowerCase(), undefined],
        [route.method, `${route.asked},cookie`],
        [route.method, 'x-emby-token'],
        [route.method, 'x-emby-authorization'],
        [route.method, route.method === 'GET' ? 'content-type' : 'x-requested-with'],
      ]) {
        const answer = await preflight(app, route.path, 'file://', method, asked);
        assert.deepEqual(corsHeaders(answer), [], `${route.path} ${method} ${asked}`);
        assert.notEqual(answer.status, 204, `${route.path} ${method} ${asked}`);
      }
      // An OPTIONS that asks for no method is not a preflight.
      assert.deepEqual(corsHeaders(await member(app, 'OPTIONS', route.path, { headers: { Origin: 'file://' } })), []);
    }
    // Every other Jellyfin route is untouched, even from the app's origin.
    for (const pathname of ['/Users/Me', '/Users/AuthenticateWithQuickConnect', '/System/Info', '/Users/Public/x']) {
      const answer = await preflight(app, pathname, 'file://', 'GET', 'authorization,x-jellypass-device');
      assert.deepEqual(corsHeaders(answer), [], pathname);
    }
  });

  it('lets the paired TV read the profile list and sign a profile in from the app\'s origin, with the secret and no cookie, and read refusals', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    const { secret } = await pairTv(app, cookie);
    for (const origin of APP_ORIGINS) {
      const tv = { Origin: origin, Authorization: TIZEN_AUTH, 'X-JellyPass-Device': secret };
      const listed = await member(app, 'GET', '/Users/Public', { headers: tv });
      assert.equal(listed.status, 200, listed.text);
      assert.deepEqual(listed.json().map((user) => user.Id).sort(), [ALICE, ANN].sort());
      assert.equal(listed.headers['access-control-allow-origin'], origin);
      assert.equal(listed.headers['access-control-allow-credentials'], undefined);
      assert.equal(listed.headers.vary, 'Origin');
      assert.equal(listed.headers['x-jellypass-household-sign-in'], 'required', 'the same answer as without the origin');
      const signedIn = await member(app, 'POST', '/Users/AuthenticateByName', { headers: tv, body: { Username: 'Ann', Pw: '' } });
      assert.equal(signedIn.status, 200, signedIn.text);
      assert.equal(typeof signedIn.json().AccessToken, 'string');
      assert.equal(signedIn.headers['access-control-allow-origin'], origin);
      assert.equal(signedIn.headers['access-control-allow-credentials'], undefined);
      // Without the secret: no one listed, a sign-in refused, and the app can read both.
      const none = await member(app, 'GET', '/Users/Public', { headers: { Origin: origin, Authorization: TIZEN_AUTH } });
      assert.deepEqual([none.status, none.json(), none.headers['access-control-allow-origin']], [200, [], origin]);
      const refusedSignIn = await member(app, 'POST', '/Users/AuthenticateByName', { headers: { Origin: origin, Authorization: TIZEN_AUTH }, body: { Username: 'Ann', Pw: '' } });
      assert.deepEqual([refusedSignIn.status, refusedSignIn.json(), refusedSignIn.headers['access-control-allow-origin']], [401, { error: 'household_sign_in_required' }, origin]);
      // A cookie sent from another origin with a sign-in is refused, as on main, and the app can read that too.
      const withCookie = await member(app, 'POST', '/Users/AuthenticateByName', { headers: { Origin: origin, Authorization: TIZEN_AUTH, Cookie: cookie }, body: { Username: 'Ann', Pw: '' } });
      assert.deepEqual([withCookie.status, withCookie.headers['access-control-allow-origin']], [403, origin]);
    }
    // Signed out by the administrator: the list is empty again, and the TV can read that.
    const tvDevice = (await devices(app)).find((entry) => entry.label === 'Samsung TV');
    assert.equal((await adminCall(app, 'DELETE', `/v1/groups/grove/household-login/devices/${tvDevice.id}`)).status, 200);
    const after = await member(app, 'GET', '/Users/Public', { headers: { Origin: 'file://', Authorization: TIZEN_AUTH, 'X-JellyPass-Device': secret } });
    assert.deepEqual([after.json(), after.headers['access-control-allow-origin']], [[], 'file://']);
  });

  it('gives no other origin, and no request without one, anything new on those routes', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    const { secret } = await pairTv(app, cookie);
    for (const origin of [...OTHER_ORIGINS, undefined]) {
      const headers = { ...(origin === undefined ? {} : { Origin: origin }), Authorization: TIZEN_AUTH, 'X-JellyPass-Device': secret };
      const listed = await member(app, 'GET', '/Users/Public', { headers });
      assert.deepEqual(corsHeaders(listed), [], String(origin));
      assert.equal(listed.json().length, 2, String(origin));
    }
  });
});

describe('TV pairing on the Samsung app: the gateway where pairing is not available, as before', { timeout: 60_000 }, () => {
  /** The requests a Samsung app makes on the two routes, from its origin; answered as the same requests from no origin. */
  async function assertUnchanged(app, label, host) {
    for (const route of ROUTES) {
      for (const origin of APP_ORIGINS) {
        const asked = await preflight(app, route.path, origin, route.method, route.asked, host);
        const plain = await preflight(app, route.path, undefined, route.method, route.asked, host);
        assert.deepEqual(corsHeaders(asked), [], `${label}: ${route.path} preflight`);
        assert.equal(asked.headers.vary, undefined, `${label}: ${route.path} preflight`);
        assert.deepEqual(shape(asked), shape(plain), `${label}: ${route.path} preflight as without an origin`);
      }
    }
    for (const origin of APP_ORIGINS) {
      const listed = await member(app, 'GET', '/Users/Public', { host, headers: { Origin: origin, Authorization: TIZEN_AUTH } });
      const plain = await member(app, 'GET', '/Users/Public', { host, headers: { Authorization: TIZEN_AUTH } });
      assert.deepEqual(corsHeaders(listed), [], `${label}: list`);
      assert.equal(listed.headers.vary, plain.headers.vary, `${label}: list`);
      assert.deepEqual(shape(listed), shape(plain), `${label}: list as without an origin`);
      const signedIn = await member(app, 'POST', '/Users/AuthenticateByName', { host, headers: { Origin: origin, Authorization: TIZEN_AUTH }, body: { Username: 'Ann', Pw: '' } });
      assert.deepEqual(corsHeaders(signedIn), [], `${label}: sign-in`);
    }
  }

  it('with household sign-in off (the TV add-on on), on another household, and with the TV switch or TV_ADDON_ENABLED off', async (t) => {
    const off = await pairingApp(t, { on: false });
    await assertUnchanged(off, 'sign-in off');
    // mill: sign-in off, its TV switch off.
    await assertUnchanged(off, 'another household', HOST_B);
    const tvOff = await pairingApp(t, { tvHouseholds: [] });
    await assertUnchanged(tvOff, 'TV switch off');
    const addonOff = await startApp(t, Object.assign(appWorld(), { webPage: {} }), {});
    await turnOn(addonOff);
    await assertUnchanged(addonOff, 'TV_ADDON_ENABLED off');
    // Its password is the one the tests set: the household is really signed in-required there.
    assert.equal((await member(addonOff, 'POST', '/jellypass/household/v1/devices', { body: { password: PASSWORD, label: 'x' } })).status, 201);
  });
});
