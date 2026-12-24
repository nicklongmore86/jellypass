// Kids mode on a household host (docs: Kids mode, PR 2). A device bound to a household's Kids mode is scoped to its
// kids profiles while Kids mode is on: its profile picker, sign-in, tokens, the app API and the WebSocket. Turned off,
// bindings are ignored and kept. One case per row of the enforcement table, each in both toggle states.
//
// Household "grove": Alice (a grown-up) and Ann (a kids profile). Household "mill": Bob. Every DeviceId and user ID
// here is made up.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createApi, createSignInApi } from '../dist/app-js/api.js';
import { knownDeviceIds } from '../dist/app-js/session.js';
import { JellyfinClient } from '../dist/jellyfin.js';
import { KIDS_ADMINISTRATORS_FAILURE_TTL_MS, KIDS_ADMINISTRATORS_TTL_MS, KidsAdmin } from '../dist/kids-admin.js';
import { deviceHash, kidsScope, requestDeviceIds } from '../dist/kids-scope.js';
import { GrantStore } from '../dist/store.js';
import { ALICE, ANN, ADMIN_HOST, BOB, HOST_A, HOST_B, ITEMS, JELLYFIN_ADMIN, get, startApp, world } from './support/household-app.mjs';
import { makeTempDir } from './support/temp-dir.mjs';

const KIDS_TV = 'kids-tv-0000-example';
const OTHER_DEVICE = 'parent-phone-0000-example';
const BOB_DEVICE = 'mill-tablet-0000-example';
const APP = '/jellypass/app/v1';
const header = (deviceId, token) => `MediaBrowser Client="Jellyfin Tizen", Device="Living room TV", DeviceId="${deviceId}", Version="10.11.0"${token ? `, Token="${token}"` : ''}`;
const on = (deviceId, token, extra = {}) => ({ Host: HOST_A, Authorization: header(deviceId, token), ...extra });
const ADMIN = { Host: ADMIN_HOST, Authorization: 'Bearer admin-secret' };
const INVALID_CREDENTIALS = '{"error":"invalid_credentials"}';
const NOT_A_MEMBER = '{"error":"unauthorized"}';
const ITEM_NOT_FOUND = '{"error":"item_not_found"}';
const passwords = { [ALICE]: 'alice-pass', [ANN]: 'ann-pass', [BOB]: 'bob-pass' };

/** The world every case starts from: Jellyfin knows the kids TV (last used by Alice), a parent's phone and Bob's tablet. */
const SYNCPLAY = { ann: 'a0a0a0a0000000000000000000000001', family: 'a0a0a0a0000000000000000000000002' };
const kidsWorld = () => world({
  passwords,
  sessions: [{ Id: 'session-alice', UserId: ALICE, UserName: 'Alice', DeviceName: 'Living room TV', AdditionalUsers: [] }],
  syncPlayGroups: [
    { GroupId: SYNCPLAY.ann, GroupName: 'Ann\'s group', State: 'Idle', Participants: ['Ann'], LastUpdatedAt: '2026-12-10T00:00:00Z' },
    { GroupId: SYNCPLAY.family, GroupName: 'Family', State: 'Idle', Participants: ['Alice', 'Ann'], LastUpdatedAt: '2026-12-10T00:00:00Z' },
  ],
});
function devices(state) {
  state.devices = [
    { Id: KIDS_TV, Name: 'Living room TV', AppName: 'Jellyfin Tizen', AppVersion: '10.11.0', LastUserId: ALICE, LastUserName: 'Alice', DateLastActivity: '2026-12-10T19:00:00.0000000Z' },
    { Id: OTHER_DEVICE, Name: 'Parent phone', AppName: 'Jellyfin iOS', AppVersion: '1.6.1', LastUserId: ALICE, LastUserName: 'Alice', DateLastActivity: '2026-12-09T19:00:00.0000000Z' },
    { Id: BOB_DEVICE, Name: 'Mill tablet', AppName: 'Jellyfin Android', AppVersion: '2.6.0', LastUserId: BOB, LastUserName: 'Bob', DateLastActivity: '2026-12-10T20:00:00.0000000Z' },
  ];
  return state;
}

/** An admin API call on the admin listener. */
async function admin(app, method, pathname, body) {
  const answer = await get(app.adminPort, pathname, {
    ...ADMIN,
    ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(JSON.stringify(body)) }),
  }, { method, body: body === undefined ? undefined : JSON.stringify(body) });
  return answer;
}

/**
 * Starts the app with Kids mode, makes Ann grove's kids profile, binds the kids TV through the recently-seen fallback
 * (after the TV was seen on grove's address), and turns Kids mode on unless `enabled` is false.
 */
async function boundApp(t, { enabled = true, loginFailureDelayMs = 0, kids = true } = {}) {
  const state = devices(kidsWorld());
  const app = await startApp(t, state, { kids, loginFailureDelayMs });
  // Alice signs in on the TV through grove's address (which fills the household's recently-seen list).
  const signedIn = await signIn(app, KIDS_TV, 'Alice', 'alice-pass');
  assert.equal(signedIn.status, 200);
  assert.equal((await admin(app, 'PUT', '/v1/groups/grove/kids', { profileIds: [ANN] })).status, 200);
  const recent = (await admin(app, 'GET', '/v1/groups/grove/kids/recent-devices')).json();
  const tv = recent.devices.find((device) => device.deviceName === 'Living room TV');
  assert.ok(tv, 'the kids TV is listed');
  const bound = await admin(app, 'POST', '/v1/groups/grove/kids/devices', { recentDevice: tv.key, label: 'Kids TV' });
  assert.equal(bound.status, 200, bound.text);
  const binding = bound.json();
  if (enabled) assert.equal((await admin(app, 'PUT', '/v1/groups/grove/kids', { enabled: true })).status, 200);
  return { app, state, binding, aliceTvToken: signedIn.json().AccessToken };
}

const setKids = async (app, enabled) => assert.equal((await admin(app, 'PUT', '/v1/groups/grove/kids', { enabled })).status, 200);
const signIn = (app, deviceId, Username, Pw) => get(app.port, '/Users/AuthenticateByName', { ...on(deviceId), 'Content-Type': 'application/json' }, { method: 'POST', body: JSON.stringify({ Username, Pw }) });
const publicIds = async (app, deviceId) => (await get(app.port, '/Users/Public', on(deviceId))).json().map((user) => user.Id);
const metric = async (app, path) => Number(new RegExp(`jfa_kids_refusals_total\\{path="${path}"\\} ([0-9]+)`).exec((await admin(app, 'GET', '/metrics')).text)?.[1] ?? 0);

/**
 * The kids TV's DeviceId with its quotes as a client may garble them, each a whole Authorization header value (with the
 * token, if given): redundant quotes (Jellyfin strips every one), unbalanced ones, backslash-escaped ones, spaces around
 * them, and percent-encoded ones. Every one of them must bind the request.
 */
const quotedDeviceIds = (token) => {
  const tail = token ? `, Token="${token}"` : '';
  // An unbalanced quote runs to the end of the header (as Jellyfin reads it), so those fields come last.
  return [
    `MediaBrowser Client="c", DeviceId=""${KIDS_TV}"", Version="1"${tail}`,
    `MediaBrowser Client="c", DeviceId="""${KIDS_TV}", Version="1"${tail}`,
    `MediaBrowser Client="c"${tail}, DeviceId="${KIDS_TV}`,
    `MediaBrowser Client="c"${tail}, DeviceId=${KIDS_TV}"`,
    `MediaBrowser Client="c", DeviceId=\\"${KIDS_TV}\\", Version="1"${tail}`,
    `MediaBrowser Client="c", Device="Living \\"room\\" TV", DeviceId="${KIDS_TV}", Version="1"${tail}`,
    `MediaBrowser Client="c", DeviceId= "${KIDS_TV}" , Version="1"${tail}`,
    `MediaBrowser Client="c", DeviceId="%22${KIDS_TV}%22", Version="1"${tail}`,
  ];
};
const QUOTED_DEVICE_IDS = quotedDeviceIds();

/**
 * Headers that hold the kids TV's DeviceId only as text that is not a DeviceId field (with the token, if given): inside
 * another field's value, or as part of another field's name. Jellyfin reads no DeviceId of the kids TV in any of them,
 * so none may bind a request.
 */
const notDeviceIds = (token) => {
  const tail = token ? `, Token="${token}"` : '';
  return [
    `MediaBrowser Client="c", Device="TV, DeviceId=${KIDS_TV}", DeviceId="${OTHER_DEVICE}", Version="1"${tail}`,
    `MediaBrowser Client="DeviceId=${KIDS_TV}", Device="TV", Version="1"${tail}`,
    `MediaBrowser Client="c", XDeviceId="${KIDS_TV}", Version="1"${tail}`,
    `MediaBrowser Client="c", MyDeviceId=${KIDS_TV}, Version="1"${tail}`,
    `MediaBrowser Client="c", My DeviceId="${KIDS_TV}", Version="1"${tail}`,
    `MediaBrowser Client="c", Device_Id="${KIDS_TV}", Version="1"${tail}`,
  ];
};

describe('Kids mode: the pure scope', () => {
  const kids = (overrides = {}) => ({ enabled: true, profileIds: [ANN], unknownDevices: 'all_profiles', devices: { b1: { id: 'b1', deviceId: KIDS_TV, scope: 'kids' } }, ...overrides });

  it('scopes a bound device to the kids profiles while on, and every member while off or unbound', () => {
    assert.deepEqual(kidsScope([ALICE, ANN], kids(), [KIDS_TV], []), { householdMemberIds: [ALICE, ANN], effectiveMemberIds: [ANN], deviceBound: true, kidsProfileIds: [ANN] });
    assert.deepEqual(kidsScope([ALICE, ANN], kids({ enabled: false }), [KIDS_TV], []).effectiveMemberIds, [ALICE, ANN]);
    assert.equal(kidsScope([ALICE, ANN], kids({ enabled: false }), [KIDS_TV], []).deviceBound, false);
    assert.deepEqual(kidsScope([ALICE, ANN], kids(), [OTHER_DEVICE], []).effectiveMemberIds, [ALICE, ANN]);
    assert.deepEqual(kidsScope([ALICE, ANN], undefined, [KIDS_TV], []).effectiveMemberIds, [ALICE, ANN]);
    // No DeviceId: never bound; the token alone is judged, against every member.
    assert.equal(kidsScope([ALICE, ANN], kids(), [], []).deviceBound, false);
    // Fails closed: any one bound DeviceId binds the request, in any letter case.
    assert.equal(kidsScope([ALICE, ANN], kids(), [OTHER_DEVICE, KIDS_TV.toUpperCase()], []).deviceBound, true);
    // A kids profile that left the household is not one; an empty set lists no one.
    assert.deepEqual(kidsScope([ALICE], kids(), [KIDS_TV], []).effectiveMemberIds, []);
  });

  it('never counts a Jellyfin administrator as a kids profile, and accepts no one on a bound device when it cannot tell', () => {
    // Ann promoted to administrator after she was made a kids profile (her ID in another form, too).
    const promoted = kidsScope([ALICE, ANN], kids(), [KIDS_TV], [ANN.toUpperCase()]);
    assert.deepEqual([promoted.effectiveMemberIds, promoted.kidsProfileIds], [[], []]);
    assert.deepEqual(kidsScope([ALICE, ANN], kids(), [OTHER_DEVICE], [ANN]).kidsProfileIds, []);
    // Jellyfin could not list its administrators: a bound device accepts no one; elsewhere the kids profiles stay so.
    const unknown = kidsScope([ALICE, ANN], kids(), [KIDS_TV], undefined);
    assert.deepEqual([unknown.effectiveMemberIds, unknown.kidsProfileIds, unknown.deviceBound], [[], [ANN], true]);
    assert.deepEqual(kidsScope([ALICE, ANN], kids(), [OTHER_DEVICE], undefined).effectiveMemberIds, [ALICE, ANN]);
    assert.deepEqual(kidsScope([ALICE, ANN], kids({ enabled: false }), [KIDS_TV], undefined).effectiveMemberIds, [ALICE, ANN]);
  });

  it('reads every DeviceId a request carries: every header line and field, both authorization headers (percent-decoded), and deviceId in any case', () => {
    const raw = (...pairs) => pairs.flat();
    const ids = (rawHeaders, query = []) => requestDeviceIds(rawHeaders, query);
    assert.deepEqual(ids(raw(['Authorization', header('a%2Db')])), ['a%2Db', 'a-b']);
    assert.deepEqual(ids(raw(['X-Emby-Authorization', 'Emby DeviceId="x1", Token="t"']), [['DEVICEID', 'q1'], ['deviceId', ' q2 '], ['other', 'z']]), ['x1', 'q1', 'q2']);
    assert.deepEqual(ids(raw(['authorization', 'Bearer something']), [['deviceid', ''], ['other', KIDS_TV]]), []);
    // Repeated header lines (which request.headers would drop or join), in any letter case, and both header names.
    assert.deepEqual(ids(raw(['Authorization', header(OTHER_DEVICE)], ['AUTHORIZATION', header(KIDS_TV)], ['x-emby-authorization', header(BOB_DEVICE)])), [OTHER_DEVICE, KIDS_TV, BOB_DEVICE]);
    // A DeviceId field repeated in one header: every one of them.
    assert.deepEqual(ids(raw(['Authorization', `MediaBrowser DeviceId="${OTHER_DEVICE}", Client="c", DeviceId="${KIDS_TV}"`])), [OTHER_DEVICE, KIDS_TV]);
    // A quoted value may hold commas (and what looks like a field): it neither ends the field nor gives a DeviceId.
    assert.deepEqual(ids(raw(['Authorization', `MediaBrowser DeviceId="${KIDS_TV}", Device="TV, living room,DeviceId=${OTHER_DEVICE}", Version="1"`])), [KIDS_TV]);
    assert.deepEqual(ids(raw(['Authorization', `MediaBrowser Device="a, b", DeviceId=${KIDS_TV}, Version="1"`])), [KIDS_TV]);
    // Two lines joined into one (a second scheme inside), the X-Emby-Device-Id header, and the query, all together.
    assert.deepEqual(ids(raw(['Authorization', `MediaBrowser Client="c", MediaBrowser DeviceId="${KIDS_TV}"`], ['X-Emby-Device-Id', BOB_DEVICE]), [['deviceid', OTHER_DEVICE]]), [KIDS_TV, BOB_DEVICE, OTHER_DEVICE]);
    // Other headers are not read.
    assert.deepEqual(ids(raw(['X-Other', `MediaBrowser DeviceId="${KIDS_TV}"`])), []);
    assert.equal(deviceHash(KIDS_TV), deviceHash(KIDS_TV.toUpperCase()));
    assert.match(deviceHash(KIDS_TV), /^[0-9a-f]{16}$/);
  });

  it('keeps a DeviceId field\'s value in every form it may be read as: redundant, unbalanced and escaped quotes, as Jellyfin strips them', () => {
    const forms = (value) => requestDeviceIds(['Authorization', value], []);
    assert.deepEqual(QUOTED_DEVICE_IDS.map(forms), [
      [KIDS_TV, `"${KIDS_TV}"`],
      [KIDS_TV, `""${KIDS_TV}`],
      [KIDS_TV],
      [KIDS_TV],
      [`\\"${KIDS_TV}\\`, KIDS_TV],
      [KIDS_TV],
      [`"${KIDS_TV}"`, KIDS_TV],
      [`%22${KIDS_TV}%22`, `"${KIDS_TV}"`, KIDS_TV],
    ]);
    const bound = (value, deviceId = KIDS_TV) => kidsScope([ALICE, ANN], kids({ devices: { b1: { id: 'b1', deviceId, scope: 'kids' } } }), forms(value), []).deviceBound;
    for (const value of QUOTED_DEVICE_IDS) assert.equal(bound(value), true, value);
    // Jellyfin's own reading (every quote off both ends) of a DeviceId bound with a quote inside it.
    assert.deepEqual(forms('MediaBrowser DeviceId=""a"b""'), ['a"b', '"a"b"']);
    assert.equal(bound('MediaBrowser DeviceId=""a"b""', 'a"b'), true);
    assert.equal(bound(`MediaBrowser DeviceId="${OTHER_DEVICE}"`), false);
  });

  it('reads a DeviceId from DeviceId fields only: never from another field\'s value or a name that only contains it', () => {
    assert.deepEqual(notDeviceIds().map((value) => requestDeviceIds(['Authorization', value], [])), [[OTHER_DEVICE], [], [], [], [], []]);
    for (const value of notDeviceIds()) {
      assert.equal(kidsScope([ALICE, ANN], kids(), requestDeviceIds(['Authorization', value], []), []).deviceBound, false, value);
    }
  });
});

describe('Kids mode on a household host', { timeout: 60_000 }, () => {
  it('binds a recently seen device of a member, revokes the grown-up session on it, and logs only its hash', async (t) => {
    const lines = [];
    const original = { info: console.info, warn: console.warn };
    console.info = (line) => lines.push(String(line));
    console.warn = (line) => lines.push(String(line));
    let bound;
    try {
      bound = await boundApp(t);
    } finally {
      console.info = original.info;
      console.warn = original.warn;
    }
    const { app, state, binding, aliceTvToken } = bound;
    assert.equal(binding.signOut, 'revoked');
    assert.deepEqual(state.deviceDeletes, [KIDS_TV], 'admin DELETE /Devices?id= for the TV, last used by a grown-up');
    assert.equal(binding.binding.label, 'Kids TV');
    assert.equal(binding.binding.method, 'recent_device');
    assert.equal(binding.binding.device, deviceHash(KIDS_TV));
    assert.equal(JSON.stringify(binding).includes(KIDS_TV), false, 'the admin API never shows the raw DeviceId');
    assert.equal(lines.some((line) => line.includes(KIDS_TV)), false, 'no raw DeviceId is logged');
    assert.ok(lines.some((line) => line.includes(deviceHash(KIDS_TV))));
    // Alice's session on the TV was signed out at Jellyfin itself.
    assert.equal((await get(new URL(app.jellyfin.url).port, '/Users/Me', { Authorization: header(KIDS_TV, aliceTvToken) })).status, 401);
    // The recently-seen list: grove members' devices only (not Bob's), the bound TV no longer, never a raw DeviceId.
    const recent = await admin(app, 'GET', '/v1/groups/grove/kids/recent-devices');
    assert.deepEqual(recent.json().devices.map((device) => device.deviceName), ['Parent phone']);
    assert.equal(recent.text.includes(OTHER_DEVICE), false);
    assert.deepEqual((await admin(app, 'GET', '/v1/groups/mill/kids/recent-devices')).json().devices.map((device) => device.deviceName), ['Mill tablet']);
    // The stored binding keeps the DeviceId, to sign the device out later.
    assert.deepEqual(Object.values(app.store.getHouseholdKids('grove').devices).map((device) => device.deviceId), [KIDS_TV]);
  });

  it('does not sign out a device a kids profile used last, and refuses an unknown device, a grown-up profile and an outsider', async (t) => {
    const state = devices(kidsWorld());
    state.devices[0].LastUserId = ANN;
    const app = await startApp(t, state, { kids: true });
    assert.equal((await admin(app, 'PUT', '/v1/groups/grove/kids', { profileIds: [ANN] })).status, 200);
    const tv = (await admin(app, 'GET', '/v1/groups/grove/kids/recent-devices')).json().devices.find((device) => device.deviceName === 'Living room TV');
    const bound = await admin(app, 'POST', '/v1/groups/grove/kids/devices', { recentDevice: tv.key, label: 'Kids TV' });
    assert.equal(bound.json().signOut, 'not_needed');
    assert.equal(state.deviceDeletes, undefined);
    assert.equal((await admin(app, 'POST', '/v1/groups/grove/kids/devices', { recentDevice: tv.key, label: 'Again' })).status, 404, 'a bound device is no longer listed');
    assert.equal((await admin(app, 'POST', '/v1/groups/grove/kids/devices', { recentDevice: 'ffffffffffffffff', label: 'X' })).status, 404);
    // Invariants: members only, never a Jellyfin administrator, one household's kids set only.
    assert.equal((await admin(app, 'PUT', '/v1/groups/grove/kids', { profileIds: [BOB] })).status, 400);
    assert.equal((await app.store.upsertGroup({ id: 'grove', name: 'Grove', userIds: [ALICE, ANN, JELLYFIN_ADMIN] })).id, 'grove');
    const administrator = await admin(app, 'PUT', '/v1/groups/grove/kids', { profileIds: [ANN, JELLYFIN_ADMIN] });
    assert.equal(administrator.status, 400);
    assert.match(administrator.json().error, /Jellyfin administrator/);
    await app.store.upsertGroup({ id: 'mill', name: 'Mill', userIds: [BOB, ANN] });
    assert.equal((await admin(app, 'PUT', '/v1/groups/mill/kids', { profileIds: [ANN] })).status, 400);
    assert.equal((await admin(app, 'PUT', '/v1/groups/grove/kids', { unknownDevices: 'kids_only' })).status, 400);
    assert.equal((await admin(app, 'PUT', '/v1/groups/nowhere/kids', { enabled: true })).status, 404);
    assert.equal((await admin(app, 'POST', '/v1/groups/grove/kids/devices', { recentDevice: tv.key, label: '' })).status, 400);
    const view = (await admin(app, 'GET', '/v1/groups/grove/kids')).json();
    assert.deepEqual(view.members.map((member) => [member.name, member.kidsProfile, member.isAdministrator]), [['Alice', false, false], ['Ann', true, false], ['Administrator', false, true]]);
    assert.equal(view.devices.length, 1);
    // Unbinding without signing out leaves Jellyfin alone; with it, the device is deleted there.
    const unbound = await admin(app, 'DELETE', `/v1/groups/grove/kids/devices/${view.devices[0].id}?signOut=true`);
    assert.equal(unbound.status, 200);
    assert.equal(unbound.json().signOut, 'revoked');
    assert.deepEqual(state.deviceDeletes, [KIDS_TV]);
    assert.equal((await admin(app, 'DELETE', `/v1/groups/grove/kids/devices/${view.devices[0].id}`)).status, 404);
  });

  describe('GET /Users/Public', () => {
    it('lists only the kids profiles on the bound device while on, and every member while off', async (t) => {
      const { app } = await boundApp(t);
      assert.deepEqual(await publicIds(app, KIDS_TV), [ANN]);
      assert.deepEqual(await publicIds(app, OTHER_DEVICE), [ALICE, ANN], 'an unbound device lists every member');
      // The deviceId query parameter, in any case, and a percent-encoded header value bind it too.
      assert.deepEqual((await get(app.port, `/Users/Public?DEVICEID=${KIDS_TV}`, { Host: HOST_A })).json().map((user) => user.Id), [ANN]);
      assert.deepEqual(await publicIds(app, KIDS_TV.replaceAll('-', '%2D')), [ANN]);
      await setKids(app, false);
      assert.deepEqual(await publicIds(app, KIDS_TV), [ALICE, ANN]);
    });
  });

  describe('POST /Users/AuthenticateByName', () => {
    it('refuses a grown-up name on the bound device exactly as an unknown name, after at least a second, while on', async (t) => {
      const { app } = await boundApp(t, { loginFailureDelayMs: 1000 });
      const attemptsBefore = app.jellyfin.signInAttempts.length;
      for (const [name, password] of [['Alice', 'alice-pass'], ['alice', 'alice-pass'], ['Nobody', 'x']]) {
        // The client's monotonic clock spans the whole of the server's wait, so it measures at least the full second.
        const started = performance.now();
        const answer = await signIn(app, KIDS_TV, name, password);
        const waited = performance.now() - started;
        assert.ok(waited >= 1000, `${name} waited ${waited} ms`);
        assert.equal(answer.status, 401, name);
        assert.equal(answer.text, INVALID_CREDENTIALS, name);
      }
      assert.deepEqual(app.jellyfin.signInAttempts.slice(attemptsBefore), [], 'never sent to Jellyfin');
      assert.equal(await metric(app, 'sign_in'), 2);
      const ann = await signIn(app, KIDS_TV, 'Ann', 'ann-pass');
      assert.equal(ann.status, 200);
      assert.equal(ann.json().User.Id, ANN);
      // Another device of the household signs Alice in.
      assert.equal((await signIn(app, OTHER_DEVICE, 'Alice', 'alice-pass')).status, 200);
      await setKids(app, false);
      assert.equal((await signIn(app, KIDS_TV, 'Alice', 'alice-pass')).status, 200);
    });
  });

  describe('POST /Users/{id}/Authenticate', () => {
    it('stays refused on the bound device, on or off', async (t) => {
      const { app } = await boundApp(t);
      for (const enabled of [true, false]) {
        await setKids(app, enabled);
        for (const userId of [ALICE, ANN]) {
          const answer = await get(app.port, `/Users/${userId}/Authenticate?pw=x`, on(KIDS_TV), { method: 'POST' });
          assert.equal(answer.status, 401, `${enabled} ${userId}`);
          assert.equal(answer.text, INVALID_CREDENTIALS);
        }
      }
    });
  });

  describe('Quick Connect', () => {
    it('stays off (false and 403) on the bound device, on or off', async (t) => {
      const { app } = await boundApp(t);
      for (const enabled of [true, false]) {
        await setKids(app, enabled);
        const enabledAnswer = await get(app.port, '/QuickConnect/Enabled', on(KIDS_TV));
        assert.equal(enabledAnswer.status, 200);
        assert.equal(enabledAnswer.text, 'false');
        assert.equal((await get(app.port, '/QuickConnect/Initiate', on(KIDS_TV), { method: 'POST' })).status, 403);
        assert.equal((await get(app.port, '/Users/AuthenticateWithQuickConnect', on(KIDS_TV), { method: 'POST' })).status, 403);
      }
    });
  });

  describe('existing tokens (token-checked routes)', () => {
    it('refuses a grown-up token with the bound DeviceId (401) while on, and takes it again while off', async (t) => {
      const { app } = await boundApp(t);
      const answer = await get(app.port, '/Users', on(KIDS_TV, 'token-alice'));
      assert.equal(answer.status, 401);
      assert.equal(answer.text, NOT_A_MEMBER);
      // In the query (any case), in X-Emby-Authorization, or alongside an unbound DeviceId: bound all the same.
      assert.equal((await get(app.port, `/Users?api_key=token-alice&DeviceId=${KIDS_TV}`, { Host: HOST_A })).status, 401);
      assert.equal((await get(app.port, '/Users', { Host: HOST_A, 'X-Emby-Authorization': header(KIDS_TV, 'token-alice') })).status, 401);
      assert.equal((await get(app.port, `/Users?deviceid=${KIDS_TV}`, on(OTHER_DEVICE, 'token-alice'))).status, 401, 'fails closed');
      assert.ok(await metric(app, 'token') >= 4);
      // A kids profile's token works, and lists only the scope.
      const ann = await get(app.port, '/Users', on(KIDS_TV, 'token-ann'));
      assert.equal(ann.status, 200);
      assert.deepEqual(ann.json().map((user) => user.Id), [ANN]);
      // Another household's member gets the same fixed answer there as before.
      assert.equal((await get(app.port, '/Users', on(KIDS_TV, 'token-bob'))).status, 401);
      await setKids(app, false);
      const alice = await get(app.port, '/Users', on(KIDS_TV, 'token-alice'));
      assert.equal(alice.status, 200);
      assert.deepEqual(alice.json().map((user) => user.Id), [ALICE, ANN]);
    });

    it('reads the DeviceId from every Authorization line and field, quoted commas included, on or off', async (t) => {
      const { app } = await boundApp(t);
      const carriers = [
        // Two Authorization lines: Node keeps only the first in request.headers; the bound DeviceId is in the second.
        { Host: HOST_A, Authorization: [header(OTHER_DEVICE, 'token-alice'), header(KIDS_TV)] },
        // Both header names, the bound DeviceId only in X-Emby-Authorization.
        { Host: HOST_A, Authorization: header(OTHER_DEVICE, 'token-alice'), 'X-Emby-Authorization': header(KIDS_TV) },
        // The DeviceId field twice in one header.
        { Host: HOST_A, Authorization: `MediaBrowser Client="c", DeviceId="${OTHER_DEVICE}", DeviceId="${KIDS_TV}", Version="1", Token="token-alice"` },
        // A quoted value with commas (and a decoy field) before the DeviceId.
        { Host: HOST_A, Authorization: `MediaBrowser Client="c", Device="TV, living room,DeviceId=${OTHER_DEVICE}", DeviceId="${KIDS_TV}", Version="1", Token="token-alice"` },
      ];
      for (const enabled of [true, false]) {
        await setKids(app, enabled);
        for (const headers of carriers) {
          const answer = await get(app.port, '/Users', headers);
          assert.equal(answer.status, enabled ? 401 : 200, `${enabled} ${JSON.stringify(headers)}`);
        }
        // Mixed sources: an unbound DeviceId in the header and the bound one in the query, and the other way round.
        assert.equal((await get(app.port, `/Users?DeviceId=${KIDS_TV}`, on(OTHER_DEVICE, 'token-alice'))).status, enabled ? 401 : 200);
        assert.equal((await get(app.port, `/Users?deviceid=${OTHER_DEVICE}`, on(KIDS_TV, 'token-alice'))).status, enabled ? 401 : 200);
        // The picker of a request with the bound DeviceId in a second Authorization line.
        assert.deepEqual((await get(app.port, '/Users/Public', { Host: HOST_A, Authorization: [header(OTHER_DEVICE), header(KIDS_TV)] })).json().map((user) => user.Id), enabled ? [ANN] : [ALICE, ANN]);
      }
    });

    it('binds a request whose DeviceId has redundant, unbalanced or escaped quotes, on HTTP and the WebSocket, on or off', async (t) => {
      const { app } = await boundApp(t);
      for (const enabled of [true, false]) {
        await setKids(app, enabled);
        for (const value of quotedDeviceIds('token-alice')) {
          assert.equal((await get(app.port, '/Users', { Host: HOST_A, Authorization: value })).status, enabled ? 401 : 200, `${enabled} ${value}`);
          assert.equal((await get(app.port, '/Users', { Host: HOST_A, 'X-Emby-Authorization': value })).status, enabled ? 401 : 200, `${enabled} X-Emby ${value}`);
          const upgraded = await upgrade(app.port, '/socket', { Authorization: value });
          if (enabled) assert.match(upgraded, /^HTTP\/1\.1 401 /, value);
          else assert.doesNotMatch(upgraded, /^HTTP\/1\.1 (401|404|502) /, value);
        }
        for (const value of QUOTED_DEVICE_IDS) {
          assert.deepEqual((await get(app.port, '/Users/Public', { Host: HOST_A, Authorization: value })).json().map((user) => user.Id), enabled ? [ANN] : [ALICE, ANN], value);
        }
      }
    });

    it('neither binds nor restricts a request whose kids TV DeviceId is only text in another field, on HTTP and the WebSocket, on or off', async (t) => {
      const { app } = await boundApp(t);
      for (const enabled of [true, false]) {
        await setKids(app, enabled);
        for (const value of notDeviceIds('token-alice')) {
          for (const name of ['Authorization', 'X-Emby-Authorization']) {
            const answer = await get(app.port, '/Users', { Host: HOST_A, [name]: value });
            assert.equal(answer.status, 200, `${enabled} ${name} ${value}`);
            assert.deepEqual(answer.json().map((user) => user.Id), [ALICE, ANN]);
          }
          assert.doesNotMatch(await upgrade(app.port, '/socket', { Authorization: value }), /^HTTP\/1\.1 (401|404|502) /, `${enabled} ${value}`);
        }
        for (const value of notDeviceIds()) {
          assert.deepEqual((await get(app.port, '/Users/Public', { Host: HOST_A, Authorization: value })).json().map((user) => user.Id), [ALICE, ANN], `${enabled} ${value}`);
        }
      }
      assert.equal(await metric(app, 'token'), 0);
      assert.equal(await metric(app, 'websocket'), 0);
    });

    it('judges a request with no DeviceId by its token against every member', async (t) => {
      const { app } = await boundApp(t);
      for (const enabled of [true, false]) {
        await setKids(app, enabled);
        for (const headers of [{ 'X-Emby-Token': 'token-alice' }, { Authorization: 'MediaBrowser Token="token-alice"' }]) {
          const answer = await get(app.port, '/Users', { Host: HOST_A, ...headers });
          assert.equal(answer.status, 200, `${enabled} ${JSON.stringify(headers)}`);
          assert.deepEqual(answer.json().map((user) => user.Id), [ALICE, ANN]);
        }
        assert.equal((await get(app.port, '/Users?api_key=token-alice', { Host: HOST_A })).status, 200);
      }
    });
  });

  describe('item-scoped routes', () => {
    it('let only the scope\'s tokens at an item on the bound device while on, and every member\'s while off', async (t) => {
      const { app } = await boundApp(t);
      const playbackInfo = `/Items/${ITEMS.ownMovie}/PlaybackInfo`;
      const stream = `/Videos/${ITEMS.ownMovie}/stream`;
      for (const enabled of [true, false]) {
        await setKids(app, enabled);
        for (const pathname of [playbackInfo, stream]) {
          const alice = await get(app.port, pathname, on(KIDS_TV, 'token-alice'));
          if (enabled) assert.deepEqual([alice.status, alice.text], [404, ITEM_NOT_FOUND], pathname);
          else assert.equal(alice.status, 200, pathname);
          assert.equal((await get(app.port, pathname, on(KIDS_TV, 'token-ann'))).status, 200, `${enabled} ${pathname}`);
          // On another device, Alice is a member as ever.
          assert.equal((await get(app.port, pathname, on(OTHER_DEVICE, 'token-alice'))).status, 200, `${enabled} ${pathname}`);
        }
      }
    });
  });

  describe('SyncPlay', () => {
    const join = (app, deviceId, token, groupId) => get(app.port, '/SyncPlay/Join', { ...on(deviceId, token), 'Content-Type': 'application/json' }, { method: 'POST', body: JSON.stringify({ GroupId: groupId }) });
    const groups = async (app, deviceId, token) => (await get(app.port, '/SyncPlay/List', on(deviceId, token))).json().map((group) => group.GroupId);

    it('lists and joins only groups of the scope on the bound device while on, and every member\'s group while off', async (t) => {
      const { app, state } = await boundApp(t);
      // On: Ann sees and joins only a group of kids profiles; Alice's token is refused there outright.
      assert.deepEqual(await groups(app, KIDS_TV, 'token-ann'), [SYNCPLAY.ann]);
      assert.deepEqual([(await join(app, KIDS_TV, 'token-ann', SYNCPLAY.family)).status, (await join(app, KIDS_TV, 'token-ann', SYNCPLAY.family)).text], [404, ITEM_NOT_FOUND]);
      assert.equal((await join(app, KIDS_TV, 'token-ann', SYNCPLAY.ann)).status, 204);
      assert.equal((await join(app, KIDS_TV, 'token-alice', SYNCPLAY.ann)).status, 401);
      assert.equal((await get(app.port, '/SyncPlay/List', on(KIDS_TV, 'token-alice'))).status, 401);
      assert.equal((await get(app.port, `/SyncPlay/${SYNCPLAY.family}`, on(KIDS_TV, 'token-ann'))).text, ITEM_NOT_FOUND);
      assert.deepEqual(state.syncPlayJoins, [{ userId: ANN, groupId: SYNCPLAY.ann }]);
      // Off: the household's groups, for every member.
      await setKids(app, false);
      assert.deepEqual(await groups(app, KIDS_TV, 'token-ann'), [SYNCPLAY.ann, SYNCPLAY.family]);
      assert.deepEqual(await groups(app, KIDS_TV, 'token-alice'), [SYNCPLAY.ann, SYNCPLAY.family]);
      assert.equal((await join(app, KIDS_TV, 'token-ann', SYNCPLAY.family)).status, 204);
      assert.equal((await join(app, KIDS_TV, 'token-alice', SYNCPLAY.family)).status, 204);
      assert.deepEqual(state.syncPlayJoins.slice(1), [{ userId: ANN, groupId: SYNCPLAY.family }, { userId: ALICE, groupId: SYNCPLAY.family }]);
    });
  });

  describe('user-scoped routes, user lists and images', () => {
    it('use the scope: a grown-up\'s picture and ID are refused on the bound device while on', async (t) => {
      const { app } = await boundApp(t);
      assert.equal((await get(app.port, `/Users/${ALICE}/Images/Primary`, on(KIDS_TV))).text, ITEM_NOT_FOUND);
      assert.notEqual((await get(app.port, `/Users/${ANN}/Images/Primary`, on(KIDS_TV))).text, ITEM_NOT_FOUND);
      assert.equal((await get(app.port, `/Users/${ALICE}/Items/Latest`, on(KIDS_TV, 'token-alice'))).text, ITEM_NOT_FOUND);
      assert.deepEqual((await get(app.port, '/Sessions', on(KIDS_TV, 'token-ann'))).json(), [], 'Alice\'s session is not listed');
      await setKids(app, false);
      assert.notEqual((await get(app.port, `/Users/${ALICE}/Images/Primary`, on(KIDS_TV))).text, ITEM_NOT_FOUND);
      assert.deepEqual((await get(app.port, '/Sessions', on(KIDS_TV, 'token-alice'))).json().map((session) => session.Id), ['session-alice']);
    });
  });

  describe('the household app API', () => {
    it('scopes the bound device, says so in /me, and refuses a kids profile Get this, search and Discover while on', async (t) => {
      const { app } = await boundApp(t);
      assert.equal((await get(app.port, `${APP}/me`, on(KIDS_TV, 'token-alice'))).status, 401, 'a grown-up on the bound device');
      const me = await get(app.port, `${APP}/me`, on(KIDS_TV, 'token-ann'));
      assert.equal(me.status, 200);
      assert.deepEqual(me.json().kids, { profile: true, device: true });
      assert.equal(me.json().apiVersion, 7);
      // A kids profile on an unbound device is still one.
      assert.deepEqual((await get(app.port, `${APP}/me`, on(OTHER_DEVICE, 'token-ann'))).json().kids, { profile: true, device: false });
      assert.deepEqual((await get(app.port, `${APP}/me`, on(OTHER_DEVICE, 'token-alice'))).json().kids, { profile: false, device: false });
      for (const [method, pathname] of [['GET', `${APP}/search?q=synthetic`], ['GET', `${APP}/discover/trending`], ['GET', `${APP}/discover/sources`], ['POST', `${APP}/movie/900001/get`]]) {
        const answer = await get(app.port, pathname, { ...on(OTHER_DEVICE, 'token-ann'), 'Content-Type': 'application/json' }, { method, body: method === 'POST' ? '{}' : undefined });
        assert.equal(answer.status, 403, pathname);
        assert.equal(answer.text, '{"error":"kids_restricted"}', pathname);
      }
      assert.equal(await metric(app, 'app_search'), 1);
      assert.equal(await metric(app, 'app_discover'), 2);
      assert.equal(await metric(app, 'app_get_this'), 1);
      // A grown-up searches as before.
      assert.equal((await get(app.port, `${APP}/search?q=synthetic`, on(OTHER_DEVICE, 'token-alice'))).status, 200);
      await setKids(app, false);
      assert.deepEqual((await get(app.port, `${APP}/me`, on(KIDS_TV, 'token-ann'))).json().kids, { profile: false, device: false });
      assert.equal((await get(app.port, `${APP}/me`, on(KIDS_TV, 'token-alice'))).status, 200);
      // Off: Get this, search and Discover are Ann's again, on the bound device and elsewhere.
      for (const deviceId of [KIDS_TV, OTHER_DEVICE]) {
        for (const [method, pathname] of [['GET', `${APP}/search?q=synthetic`], ['GET', `${APP}/discover/trending`], ['GET', `${APP}/discover/sources`], ['POST', `${APP}/movie/900001/get`]]) {
          const answer = await get(app.port, pathname, { ...on(deviceId, 'token-ann'), 'Content-Type': 'application/json' }, { method, body: method === 'POST' ? '{}' : undefined });
          assert.notEqual(answer.status, 403, `${deviceId} ${pathname}`);
          assert.notEqual(answer.text, '{"error":"kids_restricted"}', `${deviceId} ${pathname}`);
          assert.ok(answer.status < 400, `${deviceId} ${pathname} ${answer.status} ${answer.text}`);
        }
      }
      assert.equal(await metric(app, 'app_get_this'), 1, 'nothing more was refused');
    });
  });

  describe('JellyPass\'s own apps on the bound device', () => {
    /** The web app as compiled, in a browser with this storage, on grove's address. */
    const webApp = (app, items) => {
      const storage = { getItem: (key) => items.get(key) ?? null };
      const fetch = async (pathname, init) => {
        const answer = await get(app.port, pathname, { Host: HOST_A, ...init.headers }, { method: init.method, body: init.body });
        return new Response(answer.body, { status: answer.status });
      };
      const deviceIds = () => knownDeviceIds(storage);
      return {
        api: (token) => createApi({ fetch, token: () => token, deviceIds }),
        signInApi: createSignInApi({ fetch, deviceId: () => items.get('jellypass_device_id'), deviceIds, deviceName: 'iPad' }),
      };
    };
    const kind = (promise) => promise.then(() => 'ok', (error) => error.kind);

    it('refuse a grown-up\'s token left there, whichever of the browser\'s two device IDs was bound, and keep a kids profile\'s', async (t) => {
      const { app } = await boundApp(t);
      const own = 'jellypass-00000000-0000-4000-8000-000000000001';
      const browsers = {
        'Jellyfin web\'s, signed in there': [['_deviceId2', KIDS_TV]],
        'Jellyfin web\'s, with the app signed in too': [['jellypass_device_id', own], ['_deviceId2', KIDS_TV]],
        'the app\'s own': [['jellypass_device_id', KIDS_TV], ['_deviceId2', OTHER_DEVICE]],
      };
      for (const [label, items] of Object.entries(browsers)) {
        const { api } = webApp(app, new Map(items));
        assert.equal(await kind(api('token-alice').me()), 'unauthorized', label);
        assert.deepEqual((await api('token-ann').me()).kids, { profile: true, device: true }, label);
      }
      const elsewhere = webApp(app, new Map([['jellypass_device_id', own], ['_deviceId2', OTHER_DEVICE]]));
      assert.equal((await elsewhere.api('token-alice').me()).kids.device, false);
      await setKids(app, false);
      assert.equal(await kind(webApp(app, new Map(browsers['the app\'s own'])).api('token-alice').me()), 'ok');
    });

    it('refuse a grown-up\'s sign-in there, instead of giving a token no call takes', async (t) => {
      const { app } = await boundApp(t);
      const { signInApi } = webApp(app, new Map([['jellypass_device_id', 'jellypass-00000000-0000-4000-8000-000000000001'], ['_deviceId2', KIDS_TV]]));
      assert.equal(await kind(signInApi.signIn('Alice', 'alice-pass')), 'invalid');
      assert.equal(await kind(signInApi.signIn('Ann', 'ann-pass')), 'ok');
    });

    it('go on working with no device ID, as released apps send none: the token alone is judged', async (t) => {
      const { app } = await boundApp(t);
      const { api } = webApp(app, new Map());
      assert.deepEqual((await api('token-alice').me()).kids, { profile: false, device: false });
      assert.deepEqual((await api('token-ann').me()).kids, { profile: true, device: false });
    });

    it('read the device ID beside a token alone, as the phone and TV apps send it', async (t) => {
      const { app } = await boundApp(t);
      const call = (Authorization, extra = {}) => get(app.port, `${APP}/me`, { Host: HOST_A, Authorization, ...extra });
      assert.equal((await call(`MediaBrowser Token="token-alice", DeviceId="${KIDS_TV}"`)).status, 401);
      assert.equal((await call('MediaBrowser Token="token-alice"', { 'X-Emby-Device-Id': KIDS_TV })).status, 401);
      assert.equal((await call(`MediaBrowser Token="token-alice", DeviceId="${OTHER_DEVICE}"`)).status, 200);
    });
  });

  it('keeps a recent device\'s name, app and version when its last call gave only its ID', async (t) => {
    const { app } = await boundApp(t);
    const phone = async () => (await admin(app, 'GET', '/v1/groups/grove/kids/recent-devices')).json().devices.find((device) => device.lastUserName === 'Alice' && device.appVersion === '1.6.1');
    const before = await phone();
    assert.deepEqual([before.client, before.deviceName, before.seenHere], ['Jellyfin iOS', 'Parent phone', false]);
    assert.equal((await get(app.port, `${APP}/me`, { Host: HOST_A, Authorization: `MediaBrowser Token="token-alice", DeviceId="${OTHER_DEVICE}"` })).status, 200);
    const after = await phone();
    assert.deepEqual([after?.client, after?.deviceName, after?.seenHere], ['Jellyfin iOS', 'Parent phone', true]);
  });

  describe('WebSocket /socket', () => {
    it('refuses a grown-up token with the bound deviceId (401) while on, relays a kids profile\'s and a tokenless one', async (t) => {
      const { app } = await boundApp(t);
      assert.match(await upgrade(app.port, `/socket?api_key=token-alice&deviceId=${KIDS_TV}`), /^HTTP\/1\.1 401 /);
      assert.match(await upgrade(app.port, `/socket?api_key=token-alice&DEVICEID=${KIDS_TV}`), /^HTTP\/1\.1 401 /);
      assert.ok(await metric(app, 'websocket') >= 1);
      // Refused ones never reach Jellyfin; a kids profile's, and a tokenless one (Jellyfin answers it), are relayed.
      const relayed = () => app.jellyfin.requests.filter((request) => request.pathname === '/socket').map((request) => request.path);
      assert.deepEqual(relayed(), []);
      await upgrade(app.port, `/socket?api_key=token-ann&deviceId=${KIDS_TV}`);
      await upgrade(app.port, `/socket?deviceId=${KIDS_TV}`);
      assert.deepEqual(relayed(), [`/socket?api_key=token-ann&deviceId=${KIDS_TV}`, `/socket?deviceId=${KIDS_TV}`]);
      await setKids(app, false);
      await upgrade(app.port, `/socket?api_key=token-alice&deviceId=${KIDS_TV}`);
      assert.equal(relayed().at(-1), `/socket?api_key=token-alice&deviceId=${KIDS_TV}`);
    });

    it('reads the DeviceId of an upgrade from its Authorization header and from every source together, on or off', async (t) => {
      const { app } = await boundApp(t);
      const cases = [
        // The DeviceId and the token in the Authorization header alone.
        ['/socket', { Authorization: header(KIDS_TV, 'token-alice') }],
        // In X-Emby-Authorization, with the token in the query.
        ['/socket?api_key=token-alice', { 'X-Emby-Authorization': header(KIDS_TV) }],
        // Mixed: an unbound DeviceId in the header, the bound one in the query; and the other way round.
        [`/socket?deviceId=${KIDS_TV}`, { Authorization: header(OTHER_DEVICE, 'token-alice') }],
        [`/socket?api_key=token-alice&deviceId=${OTHER_DEVICE}`, { Authorization: header(KIDS_TV) }],
        // A second Authorization line.
        ['/socket', { Authorization: [header(OTHER_DEVICE, 'token-alice'), header(KIDS_TV)] }],
      ];
      for (const enabled of [true, false]) {
        await setKids(app, enabled);
        for (const [pathname, headers] of cases) {
          const answer = await upgrade(app.port, pathname, headers);
          if (enabled) assert.match(answer, /^HTTP\/1\.1 401 /, `${pathname} ${JSON.stringify(headers)}`);
          else assert.doesNotMatch(answer, /^HTTP\/1\.1 (401|404|502) /, `${pathname} ${JSON.stringify(headers)}`);
        }
        // Ann's token with the bound DeviceId in the header is relayed in both states.
        assert.doesNotMatch(await upgrade(app.port, '/socket', { Authorization: header(KIDS_TV, 'token-ann') }), /^HTTP\/1\.1 (401|404|502) /);
      }
    });
  });

  describe('answers kept from before a change', () => {
    it('refuses, on the very next request, a token whose owner and app checks were cached before the device was bound', async (t) => {
      const state = devices(kidsWorld());
      const app = await startApp(t, state, { kids: true });
      assert.equal((await signIn(app, KIDS_TV, 'Alice', 'alice-pass')).status, 200);
      assert.equal((await admin(app, 'PUT', '/v1/groups/grove/kids', { profileIds: [ANN], enabled: true })).status, 200);
      // Warm every cache: whose token-alice is (HTTP, WebSocket) and the app's check of it, on the not-yet-bound TV.
      for (let round = 0; round < 2; round += 1) {
        assert.equal((await get(app.port, '/Users', on(KIDS_TV, 'token-alice'))).status, 200);
        assert.equal((await get(app.port, `${APP}/me`, on(KIDS_TV, 'token-alice'))).status, 200);
        assert.doesNotMatch(await upgrade(app.port, '/socket', { Authorization: header(KIDS_TV, 'token-alice') }), /^HTTP\/1\.1 (401|404|502) /);
      }
      assert.deepEqual(await publicIds(app, KIDS_TV), [ALICE, ANN]);
      const tv = (await admin(app, 'GET', '/v1/groups/grove/kids/recent-devices')).json().devices.find((device) => device.deviceName === 'Living room TV');
      assert.equal((await admin(app, 'POST', '/v1/groups/grove/kids/devices', { recentDevice: tv.key, label: 'Kids TV' })).status, 200);
      // token-alice is not one Jellyfin revoked (only the TV's own sign-in was): the gateway alone refuses it now.
      assert.equal((await get(new URL(app.jellyfin.url).port, '/Users/Me', { Authorization: header(OTHER_DEVICE, 'token-alice') })).status, 200);
      assert.equal((await get(app.port, '/Users', on(KIDS_TV, 'token-alice'))).status, 401);
      assert.equal((await get(app.port, `${APP}/me`, on(KIDS_TV, 'token-alice'))).status, 401);
      assert.match(await upgrade(app.port, '/socket', { Authorization: header(KIDS_TV, 'token-alice') }), /^HTTP\/1\.1 401 /);
      assert.deepEqual(await publicIds(app, KIDS_TV), [ANN]);
    });

    it('refuses a kids profile\'s cached token on the next request once it is no longer a kids profile, and takes it back after', async (t) => {
      const { app } = await boundApp(t);
      for (let round = 0; round < 2; round += 1) {
        assert.equal((await get(app.port, '/Users', on(KIDS_TV, 'token-ann'))).status, 200);
        assert.equal((await get(app.port, `${APP}/me`, on(KIDS_TV, 'token-ann'))).status, 200);
      }
      assert.equal((await admin(app, 'PUT', '/v1/groups/grove/kids', { profileIds: [] })).status, 200);
      assert.equal((await get(app.port, '/Users', on(KIDS_TV, 'token-ann'))).status, 401);
      assert.equal((await get(app.port, `${APP}/me`, on(KIDS_TV, 'token-ann'))).status, 401);
      assert.match(await upgrade(app.port, '/socket', { Authorization: header(KIDS_TV, 'token-ann') }), /^HTTP\/1\.1 401 /);
      assert.deepEqual(await publicIds(app, KIDS_TV), []);
      // Turned off, the same cached token is a member's again.
      await setKids(app, false);
      assert.equal((await get(app.port, '/Users', on(KIDS_TV, 'token-ann'))).status, 200);
    });
  });

  describe('Jellyfin administrators', () => {
    it('drops a kids profile promoted to administrator from the bound device at once, and from the stored profiles, with a warning', async (t) => {
      const warnings = [];
      const original = console.warn;
      console.warn = (line) => warnings.push(String(line));
      t.after(() => {
        console.warn = original;
      });
      const { app, state } = await boundApp(t, { kids: { administratorsTtlMs: 0 } });
      assert.deepEqual(await publicIds(app, KIDS_TV), [ANN]);
      assert.equal((await get(app.port, '/Users', on(KIDS_TV, 'token-ann'))).status, 200);
      // Promoted at Jellyfin, behind JellyPass's back.
      state.jellyfinUsers[ANN].Policy = { ...state.jellyfinUsers[ANN].Policy, IsAdministrator: true };
      assert.deepEqual(await publicIds(app, KIDS_TV), [], 'never on the bound device\'s picker');
      assert.equal((await signIn(app, KIDS_TV, 'Ann', 'ann-pass')).text, INVALID_CREDENTIALS, 'never signs in there');
      assert.equal((await get(app.port, '/Users', on(KIDS_TV, 'token-ann'))).status, 401);
      assert.match(await upgrade(app.port, '/socket', { Authorization: header(KIDS_TV, 'token-ann') }), /^HTTP\/1\.1 401 /);
      // Not a kids profile anywhere: no refusal in the app.
      assert.deepEqual((await get(app.port, `${APP}/me`, on(OTHER_DEVICE, 'token-ann'))).json().kids, { profile: false, device: false });
      // Taken out of the stored kids profiles too, with a warning (that names no DeviceId).
      for (let tries = 0; tries < 50 && app.store.getHouseholdKids('grove').profileIds.length; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.deepEqual(app.store.getHouseholdKids('grove').profileIds, []);
      assert.ok(warnings.some((line) => line.includes('Jellyfin administrator')), warnings.join('\n'));
      assert.equal(warnings.some((line) => line.includes(KIDS_TV)), false);
      // Demoted again, Ann is not a kids profile again by herself.
      state.jellyfinUsers[ANN].Policy = { ...state.jellyfinUsers[ANN].Policy, IsAdministrator: false };
      assert.deepEqual(await publicIds(app, KIDS_TV), []);
    });

    it('revalidates the kids profiles on every save that leaves Kids mode on, a switch-only one included; turning it off is never refused', async (t) => {
      const { app, state } = await boundApp(t, { enabled: false });
      state.jellyfinUsers[ANN].Policy = { ...state.jellyfinUsers[ANN].Policy, IsAdministrator: true };
      const enable = await admin(app, 'PUT', '/v1/groups/grove/kids', { enabled: true });
      assert.equal(enable.status, 400, 'turning Kids mode on with an administrator among the kids profiles');
      assert.match(enable.json().error, /Jellyfin administrator/);
      assert.equal(app.store.getHouseholdKids('grove').enabled, false);
      state.jellyfinUsers[ANN].Policy = { ...state.jellyfinUsers[ANN].Policy, IsAdministrator: false };
      await setKids(app, true);
      state.jellyfinUsers[ANN].Policy = { ...state.jellyfinUsers[ANN].Policy, IsAdministrator: true };
      assert.equal((await admin(app, 'PUT', '/v1/groups/grove/kids', { enabled: true })).status, 400, 'a switch-only save while on');
      assert.equal((await admin(app, 'PUT', '/v1/groups/grove/kids', {})).status, 400, 'an empty save while on');
      assert.equal((await admin(app, 'PUT', '/v1/groups/grove/kids', { enabled: false })).status, 200, 'turning it off');
      assert.equal(app.store.getHouseholdKids('grove').enabled, false);
    });

    it('accepts no one on a bound device while Jellyfin cannot say who its administrators are', async (t) => {
      const { app, state } = await boundApp(t, { kids: { administratorsTtlMs: 0, administratorsFailureTtlMs: 0 } });
      state.failAdminUsers = true;
      assert.deepEqual(await publicIds(app, KIDS_TV), []);
      assert.equal((await get(app.port, '/Users', on(KIDS_TV, 'token-ann'))).status, 401);
      // Another device is judged by its token as ever; Ann stays a kids profile in the app.
      assert.equal((await get(app.port, '/Users', on(OTHER_DEVICE, 'token-alice'))).status, 200);
      assert.equal((await get(app.port, `${APP}/search?q=synthetic`, on(OTHER_DEVICE, 'token-ann'))).status, 403);
      state.failAdminUsers = false;
      assert.deepEqual(await publicIds(app, KIDS_TV), [ANN]);
    });
  });

  describe('a Jellyfin outage', () => {
    it('turns Kids mode off without asking Jellyfin, keeping profiles and bindings, while Jellyfin cannot list its users', async (t) => {
      const { app, state } = await boundApp(t, { kids: { administratorsTtlMs: 0, administratorsFailureTtlMs: 0 } });
      const before = app.store.getHouseholdKids('grove');
      state.failAdminUsers = true;
      assert.deepEqual(await publicIds(app, KIDS_TV), [], 'fail closed while on');
      const off = await admin(app, 'PUT', '/v1/groups/grove/kids', { enabled: false });
      assert.equal(off.status, 200, off.text);
      assert.equal(off.json().kids.enabled, false);
      const after = app.store.getHouseholdKids('grove');
      assert.deepEqual([after.enabled, after.profileIds, after.devices], [false, before.profileIds, before.devices]);
      assert.deepEqual(await publicIds(app, KIDS_TV), [ALICE, ANN], 'the bound device sees every member again');
      // Turning it back on needs Jellyfin to check the profiles: refused (502) while it is down, and stays off.
      assert.equal((await admin(app, 'PUT', '/v1/groups/grove/kids', { enabled: true })).status, 502);
      assert.equal(app.store.getHouseholdKids('grove').enabled, false);
      state.failAdminUsers = false;
      await setKids(app, true);
      assert.deepEqual(await publicIds(app, KIDS_TV), [ANN]);
    });

    it('saves Kids mode off at once while Jellyfin hangs, answering within its short wait for names', async (t) => {
      const { app, state } = await boundApp(t);
      let open;
      state.adminUsersGate = new Promise((resolve) => {
        open = resolve;
      });
      t.after(() => open());
      const calls = state.adminUsersCalls ?? 0;
      // The order of the save and of Jellyfin being asked for its users.
      const events = [];
      const save = app.store.setHouseholdKids.bind(app.store);
      app.store.setHouseholdKids = async (...args) => {
        events.push('save');
        return save(...args);
      };
      state.onAdminUsers = () => events.push('getUsers');
      const answer = admin(app, 'PUT', '/v1/groups/grove/kids', { enabled: false });
      for (let tries = 0; tries < 100 && app.store.getHouseholdKids('grove').enabled; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(app.store.getHouseholdKids('grove').enabled, false, 'saved before Jellyfin answered anything');
      assert.deepEqual(await publicIds(app, KIDS_TV), [ALICE, ANN]);
      const off = await answer;
      assert.equal(off.status, 200, off.text);
      assert.equal(off.json().kids.enabled, false);
      assert.ok((state.adminUsersCalls ?? 0) - calls <= 1, 'at most the best-effort lookup of names');
      assert.deepEqual(events, ['save', 'getUsers'], 'saved before Jellyfin was asked anything (only for names)');
    });

    it('never makes an unbound request, one with no DeviceId, or a sign-out wait for the administrators lookup', async (t) => {
      const { app, state } = await boundApp(t, { kids: { administratorsTtlMs: 0, administratorsTimeoutMs: 60_000 } });
      // A session of Alice's to sign out later (signing in lists Jellyfin's users, so before Jellyfin starts hanging).
      const session = (await signIn(app, OTHER_DEVICE, 'Alice', 'alice-pass')).json().AccessToken;
      let open;
      state.adminUsersGate = new Promise((resolve) => {
        open = resolve;
      });
      t.after(() => open());
      const calls = state.adminUsersCalls ?? 0;
      // A bound request waits for the lookup (Jellyfin is holding it)...
      let boundAnswer;
      const bound = publicIds(app, KIDS_TV).then((ids) => {
        boundAnswer = ids;
      });
      // ...while these are answered at once (were they waiting, the test would time out).
      assert.equal((await get(app.port, '/Users', on(OTHER_DEVICE, 'token-alice'))).status, 200);
      assert.equal((await get(app.port, '/Users', { Host: HOST_A, 'X-Emby-Token': 'token-alice' })).status, 200);
      assert.deepEqual(await publicIds(app, OTHER_DEVICE), [ALICE, ANN]);
      assert.equal((await get(app.port, `${APP}/search?q=synthetic`, on(OTHER_DEVICE, 'token-ann'))).status, 403, 'still a kids profile in the app');
      assert.equal((await get(app.port, '/Sessions/Logout', on(KIDS_TV, session), { method: 'POST' })).status, 204, 'sign-out on the bound device');
      assert.ok(app.jellyfin.logouts.includes(session));
      assert.equal(boundAnswer, undefined, 'the bound request is still waiting');
      // Every caller shared one lookup.
      assert.equal((state.adminUsersCalls ?? 0) - calls, 1);
      open();
      await bound;
      assert.deepEqual(boundAnswer, [ANN]);
    });
  });

  describe('sign-out', () => {
    it('signs a grown-up\'s token out on the bound device, on or off (the full household)', async (t) => {
      const { app } = await boundApp(t);
      for (const enabled of [false, true]) {
        await setKids(app, false);
        const signedIn = await signIn(app, KIDS_TV, 'Alice', 'alice-pass');
        assert.equal(signedIn.status, 200);
        const token = signedIn.json().AccessToken;
        await setKids(app, enabled);
        const answer = await get(app.port, '/Sessions/Logout', on(KIDS_TV, token), { method: 'POST' });
        assert.equal(answer.status, 204, `${enabled}`);
        assert.ok(app.jellyfin.logouts.includes(token));
      }
      // Bob, another household's member, still cannot sign out there.
      assert.equal((await get(app.port, '/Sessions/Logout', on(KIDS_TV, 'token-bob'), { method: 'POST' })).status, 401);
    });
  });

  describe('the toggle', () => {
    it('turned off restores every member and keeps the profiles and bindings; on again restores the scope', async (t) => {
      const { app } = await boundApp(t);
      const before = (await admin(app, 'GET', '/v1/groups/grove/kids')).json();
      await setKids(app, false);
      const off = (await admin(app, 'GET', '/v1/groups/grove/kids')).json();
      assert.equal(off.enabled, false);
      assert.deepEqual(off.profileIds, before.profileIds);
      assert.deepEqual(off.devices, before.devices);
      assert.deepEqual(await publicIds(app, KIDS_TV), [ALICE, ANN]);
      assert.equal((await get(app.port, '/Users', on(KIDS_TV, 'token-alice'))).status, 200);
      const groups = (await admin(app, 'GET', '/v1/groups')).json().groups;
      assert.deepEqual(groups.find((group) => group.id === 'grove').kids, { enabled: false, profiles: 1, devices: 1 });
      await setKids(app, true);
      assert.deepEqual(await publicIds(app, KIDS_TV), [ANN]);
      // Another household's address is not affected by grove's binding.
      assert.deepEqual((await get(app.port, '/Users/Public', { Host: HOST_B, Authorization: header(KIDS_TV) })).json().map((user) => user.Id), [BOB]);
    });
  });
});

describe('Kids mode state (grants.json)', () => {
  const V9 = { version: 9, grants: {}, groups: { grove: { id: 'grove', name: 'Grove', userIds: [ALICE, ANN], appEnabled: true, tvAddonEnabled: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }, mill: { id: 'mill', name: 'Mill', userIds: [BOB], appEnabled: true, tvAddonEnabled: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' } }, catalog: { items: {} }, passwordlessUserIds: [], handledRequestIds: [] };

  it('loads a 4.6.0-shaped state with nothing changed but its schema version (v10), keeping the v9 file as a backup', async (t) => {
    const file = path.join(await makeTempDir(t, 'jfa-kids-'), 'grants.json');
    const text = `${JSON.stringify(V9, null, 2)}\n`;
    await writeFile(file, text);
    const store = new GrantStore(file);
    await store.load();
    assert.equal(store.getHouseholdKids('grove'), undefined);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { ...V9, version: 10 });
    assert.equal(await readFile(`${file}.v9.bak`, 'utf8'), text);
  });

  it('keeps the map through group saves and a reload, prunes a member who leaves and drops it with its group', async (t) => {
    const file = path.join(await makeTempDir(t, 'jfa-kids-'), 'grants.json');
    await writeFile(file, JSON.stringify(V9));
    const store = new GrantStore(file);
    await store.load();
    await store.setHouseholdKids('grove', { enabled: true, profileIds: [ANN.toUpperCase()] }, { kind: 'root' });
    await store.addKidsDevice('grove', { id: 'b1', deviceId: KIDS_TV, scope: 'kids', label: 'TV', client: 'c', deviceName: 'd', appVersion: '1', method: 'recent_device', boundAt: '2026-12-11T00:00:00.000Z', boundBy: { kind: 'root' } });
    await assert.rejects(store.addKidsDevice('grove', { id: 'b2', deviceId: KIDS_TV, scope: 'kids', label: 'TV', client: 'c', deviceName: 'd', appVersion: '1', method: 'recent_device', boundAt: '2026-12-11T00:00:00.000Z', boundBy: { kind: 'root' } }), /already in use/);
    // A group save (rename) and another group's save keep it; it is never a field of the group.
    await store.upsertGroup({ id: 'grove', name: 'Grove renamed', userIds: [ALICE, ANN] });
    await store.upsertGroup({ id: 'mill', name: 'Mill', userIds: [BOB] });
    assert.equal(Object.hasOwn(store.getGroup('grove'), 'kids'), false);
    const reloaded = new GrantStore(file);
    await reloaded.load();
    assert.deepEqual({ ...reloaded.getHouseholdKids('grove'), updatedAt: 'x' }, { enabled: true, profileIds: [ANN], unknownDevices: 'all_profiles', devices: { b1: { id: 'b1', deviceId: KIDS_TV, scope: 'kids', label: 'TV', client: 'c', deviceName: 'd', appVersion: '1', method: 'recent_device', boundAt: '2026-12-11T00:00:00.000Z', boundBy: { kind: 'root' } } }, updatedAt: 'x', updatedBy: { kind: 'root' } });
    assert.ok(Object.isFrozen(reloaded.getHouseholdKids('grove')));
    // A member who leaves stops being a kids profile; the bindings stay.
    await reloaded.upsertGroup({ id: 'grove', name: 'Grove', userIds: [ALICE] });
    assert.deepEqual(reloaded.getHouseholdKids('grove').profileIds, []);
    assert.deepEqual(Object.keys(reloaded.getHouseholdKids('grove').devices), ['b1']);
    await reloaded.deleteGroup('grove');
    assert.equal(reloaded.getHouseholdKids('grove'), undefined);
    assert.equal(Object.hasOwn(JSON.parse(await readFile(file, 'utf8')), 'householdKids'), false);
  });

  it('prunes, at load, Kids mode of a household an older build removed and kids profiles it took out of the household', async (t) => {
    const file = path.join(await makeTempDir(t, 'jfa-kids-'), 'grants.json');
    const kids = (profileIds) => ({ enabled: true, profileIds, unknownDevices: 'all_profiles', devices: {}, updatedAt: '2026-12-11T00:00:00.000Z', updatedBy: { kind: 'root' } });
    await writeFile(file, JSON.stringify({ ...V9, householdKids: { grove: kids([ANN, BOB]), gone: kids([]) } }));
    const store = new GrantStore(file);
    await store.load();
    assert.deepEqual(store.getHouseholdKids('grove').profileIds, [ANN]);
    assert.equal(store.getHouseholdKids('gone'), undefined);
    assert.deepEqual(Object.keys(JSON.parse(await readFile(file, 'utf8')).householdKids), ['grove']);
    // An invalid map stops the load, as any other invalid field does.
    await writeFile(file, JSON.stringify({ ...V9, householdKids: { grove: { ...kids([]), unknownDevices: 'kids_only' } } }));
    await assert.rejects(new GrantStore(file).load(), /invalid householdKids/);
  });
});

/** The first answer line and headers to a WebSocket upgrade of `pathname` on grove's address. */
function upgrade(port, pathname, headers = {}) {
  const lines = Object.entries(headers).flatMap(([name, value]) => [value].flat().map((line) => `${name}: ${line}\r\n`)).join('');
  return new Promise((resolve, reject) => {
    let answer = '';
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => socket.write(`GET ${pathname} HTTP/1.1\r\nHost: ${HOST_A}\r\n${lines}Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGVzdA==\r\nSec-WebSocket-Version: 13\r\n\r\n`));
    socket.on('data', (chunk) => {
      answer += chunk.toString('utf8');
      if (answer.includes('\r\n\r\n')) {
        socket.destroy();
        resolve(answer);
      }
    });
    socket.once('end', () => resolve(answer));
    socket.once('error', reject);
  });
}

describe('Kids mode: asking Jellyfin for its users', () => {
  it('lets an AbortSignal end JellyfinClient.getUsers, as Kids mode does with a lookup it gave up on', async (t) => {
    const held = [];
    const server = createServer((request, response) => held.push(response));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
      for (const response of held) response.destroy();
      server.close();
    });
    const client = new JellyfinClient(`http://127.0.0.1:${server.address().port}`, 'example-api-key');
    const controller = new AbortController();
    const users = client.getUsers(controller.signal);
    while (!held.length) await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    await assert.rejects(users, (error) => error.name === 'AbortError');
  });
});

describe('Kids mode: deleting a device at Jellyfin', () => {
  // Jellyfin 10.11 answers a device it does not have 404; Jellyfin 12 answers it 400 (see test:real).
  it('counts a 400 as no such device only when GET /Devices does not list it, and never names the DeviceId in an error', async (t) => {
    let listed = [];
    let status = 400;
    const server = createServer((request, response) => {
      response.setHeader('Content-Type', 'application/json');
      if (request.method === 'GET' && request.url === '/Devices') return response.end(JSON.stringify({ Items: listed }));
      response.statusCode = status;
      response.end(JSON.stringify({ message: `no device ${KIDS_TV}` }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const client = new JellyfinClient(`http://127.0.0.1:${server.address().port}`, 'example-api-key');
    assert.equal(await client.deleteDevice(KIDS_TV), false);
    listed = [{ Id: KIDS_TV }];
    const refused = await client.deleteDevice(KIDS_TV).then(() => undefined, (error) => error);
    assert.equal(refused?.status, 400);
    assert.doesNotMatch(refused.message, /kids-tv/);
    status = 500;
    listed = [];
    assert.equal((await client.deleteDevice(KIDS_TV).then(() => undefined, (error) => error))?.status, 500);
    status = 404;
    assert.equal(await client.deleteDevice(KIDS_TV), false);
  });
});

describe('Kids mode: the administrators lookup, on a controlled clock', () => {
  const KIDS = Object.freeze({ enabled: true, profileIds: [ANN], unknownDevices: 'all_profiles', devices: { b1: { id: 'b1', deviceId: KIDS_TV, scope: 'kids' } } });
  const USERS = [{ Id: ALICE, Name: 'Alice', Policy: {} }, { Id: ANN, Name: 'Ann', Policy: {} }, { Id: JELLYFIN_ADMIN, Name: 'Administrator', Policy: { IsAdministrator: true } }];

  /** A KidsAdmin with the production TTLs (unless `options` set others) over a fake store and a fake Jellyfin. */
  function lookup(options = {}) {
    let clock = Date.parse('2026-12-11T00:00:00Z');
    const jellyfin = { calls: 0, signals: [], next: () => Promise.resolve(USERS) };
    const kids = new KidsAdmin({
      store: {
        getHouseholdKids: (id) => (id === 'grove' ? KIDS : undefined),
        listGroups: () => [{ id: 'grove', userIds: [ALICE, ANN] }],
        getGroup: (id) => (id === 'grove' ? { id: 'grove', userIds: [ALICE, ANN] } : undefined),
        setHouseholdKids: async () => KIDS,
      },
      jellyfin: {
        getUsers: (signal) => {
          jellyfin.calls += 1;
          jellyfin.signals.push(signal);
          return jellyfin.next(signal);
        },
      },
      now: () => new Date(clock),
      ...options,
    });
    const bound = () => kids.scope('grove', [ALICE, ANN], [KIDS_TV]).then((scope) => scope.effectiveMemberIds);
    const unbound = () => kids.scope('grove', [ALICE, ANN], [OTHER_DEVICE]).then((scope) => scope.effectiveMemberIds);
    return { kids, jellyfin, bound, unbound, advance: (ms) => { clock += ms; } };
  }
  const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return { promise, resolve, reject };
  };
  /**
   * A users request to a Jellyfin that never answers. Like a real stalled request (an open socket), it keeps the event
   * loop alive until its signal aborts it. The lookup's own deadline timer is unref'd, as it must be for shutdown, so a
   * bare never-settling promise would leave nothing pending and Node would end the run before the test settles. As a
   * guard, it gives up by itself after 5 seconds, so a lookup that never aborts fails the test rather than hanging it.
   */
  const hanging = (signal) => new Promise((_, reject) => {
    const open = setInterval(() => {}, 1_000);
    const guard = setTimeout(() => stop(new Error('the users request was never aborted')), 5_000);
    function stop(reason) {
      clearInterval(open);
      clearTimeout(guard);
      reject(reason);
    }
    if (signal.aborted) stop(signal.reason);
    else signal.addEventListener('abort', () => stop(signal.reason), { once: true });
  });

  it('reuses a lookup for the default 10 seconds, then asks Jellyfin again', async () => {
    assert.equal(KIDS_ADMINISTRATORS_TTL_MS, 10_000);
    const { jellyfin, bound, advance } = lookup();
    assert.deepEqual(await bound(), [ANN]);
    assert.equal(jellyfin.calls, 1);
    advance(KIDS_ADMINISTRATORS_TTL_MS - 1);
    assert.deepEqual(await bound(), [ANN]);
    assert.equal(jellyfin.calls, 1, 'still fresh');
    advance(1);
    assert.deepEqual(await bound(), [ANN]);
    assert.equal(jellyfin.calls, 2, 'expired: asked again');
  });

  it('shares one lookup between concurrent requests, even when the clock passes its expiry while it is under way', async () => {
    const { jellyfin, bound, advance } = lookup();
    const answer = deferred();
    jellyfin.next = () => answer.promise;
    const first = bound();
    advance(KIDS_ADMINISTRATORS_TTL_MS * 2);
    const second = bound();
    const third = bound();
    assert.equal(jellyfin.calls, 1);
    answer.resolve(USERS);
    assert.deepEqual(await Promise.all([first, second, third]), [[ANN], [ANN], [ANN]]);
    assert.equal(jellyfin.calls, 1);
  });

  it('reuses a failure for 5 seconds (a bound device admits no one meanwhile), then recovers', async () => {
    assert.equal(KIDS_ADMINISTRATORS_FAILURE_TTL_MS, 5_000);
    const { jellyfin, bound, unbound, advance } = lookup();
    jellyfin.next = () => Promise.reject(new Error('Jellyfin is down'));
    assert.deepEqual(await bound(), []);
    assert.equal(jellyfin.calls, 1);
    advance(KIDS_ADMINISTRATORS_FAILURE_TTL_MS - 1);
    assert.deepEqual(await bound(), [], 'the failure is reused');
    assert.deepEqual(await unbound(), [ALICE, ANN], 'an unbound device is not affected');
    assert.equal(jellyfin.calls, 1, 'Jellyfin is not asked again meanwhile');
    jellyfin.next = () => Promise.resolve(USERS);
    advance(1);
    assert.deepEqual(await bound(), [ANN], 'recovered');
    assert.equal(jellyfin.calls, 2);
    advance(KIDS_ADMINISTRATORS_TTL_MS - 1);
    assert.deepEqual(await bound(), [ANN]);
    assert.equal(jellyfin.calls, 2, 'the success is reused for the full 10 seconds');
  });

  it('never makes an unbound request wait, starting at most one lookup in the background', async () => {
    const { jellyfin, bound, unbound, kids } = lookup();
    const answer = deferred();
    jellyfin.next = () => answer.promise;
    for (let index = 0; index < 5; index += 1) assert.deepEqual(await unbound(), [ALICE, ANN]);
    assert.deepEqual((await kids.scope('grove', [ALICE, ANN], [])).effectiveMemberIds, [ALICE, ANN], 'no DeviceId');
    assert.equal(jellyfin.calls, 1, 'one background lookup, shared');
    const waiting = bound();
    assert.equal(jellyfin.calls, 1, 'a bound request joins it');
    answer.resolve(USERS);
    assert.deepEqual(await waiting, [ANN]);
  });

  it('gives a lookup up after its timeout, which counts as a failure', async () => {
    const { jellyfin, bound } = lookup({ administratorsTimeoutMs: 20 });
    jellyfin.next = hanging;
    assert.deepEqual(await bound(), []);
    assert.deepEqual(await bound(), [], 'the failure is reused');
    assert.equal(jellyfin.calls, 1);
  });

  it('turns Kids mode off without asking Jellyfin when it is down: saved first, users asked only for names', async () => {
    const events = [];
    const kids = new KidsAdmin({
      store: {
        getHouseholdKids: () => KIDS,
        listGroups: () => [{ id: 'grove', userIds: [ALICE, ANN] }],
        getGroup: () => ({ id: 'grove', userIds: [ALICE, ANN] }),
        setHouseholdKids: async (id, change) => {
          events.push(['save', id, change]);
          return KIDS;
        },
      },
      jellyfin: {
        getUsers: () => {
          events.push(['getUsers']);
          return Promise.reject(new Error('Jellyfin is down'));
        },
      },
    });
    const view = await kids.update('grove', { enabled: false });
    assert.deepEqual(events, [['save', 'grove', { enabled: false }], ['getUsers']]);
    assert.deepEqual(view.members.map((member) => member.id), [ALICE, ANN], 'members named by ID');
    // Turning it on asks Jellyfin first, and saves nothing when Jellyfin is down.
    events.length = 0;
    await assert.rejects(kids.update('grove', { enabled: true }), /down/);
    assert.deepEqual(events, [['getUsers']]);
  });

  it('caches an answer of the wrong shape as a failure, never as an unhandled rejection, and recovers after 5 seconds', async (t) => {
    const unhandled = [];
    const listener = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', listener);
    t.after(() => process.off('unhandledRejection', listener));
    const { jellyfin, bound, unbound, advance } = lookup();
    // A 200 from Jellyfin whose JSON is not a list of users.
    jellyfin.next = () => Promise.resolve({ Items: USERS });
    // An unbound request starts the lookup in the background and is answered without it.
    assert.deepEqual(await unbound(), [ALICE, ANN]);
    assert.equal(jellyfin.calls, 1);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(unhandled, [], 'no unhandled rejection');
    // The failure is cached: a bound device admits no one, and Jellyfin is not asked again for 5 seconds.
    assert.deepEqual(await bound(), []);
    assert.equal(jellyfin.calls, 1);
    advance(KIDS_ADMINISTRATORS_FAILURE_TTL_MS - 1);
    assert.deepEqual(await bound(), []);
    assert.equal(jellyfin.calls, 1);
    jellyfin.next = () => Promise.resolve(USERS);
    advance(1);
    assert.deepEqual(await bound(), [ANN], 'recovered');
    assert.equal(jellyfin.calls, 2);
    assert.deepEqual(unhandled, []);
  });

  it('aborts the users request it gave up on, at its timeout and on close()', async () => {
    const timedOut = lookup({ administratorsTimeoutMs: 20 });
    timedOut.jellyfin.next = hanging;
    assert.deepEqual(await timedOut.bound(), []);
    assert.equal(timedOut.jellyfin.signals[0].aborted, true, 'aborted at the timeout');
    const closing = lookup({ administratorsTimeoutMs: 60_000 });
    closing.jellyfin.next = hanging;
    const waiting = closing.bound();
    assert.equal(closing.jellyfin.signals[0].aborted, false);
    closing.kids.close();
    assert.equal(closing.jellyfin.signals[0].aborted, true, 'aborted on close()');
    assert.deepEqual(await waiting, [], 'a bound request admits no one');
    // A finished lookup has nothing left to abort.
    const done = lookup();
    assert.deepEqual(await done.bound(), [ANN]);
    done.kids.close();
    assert.equal(done.jellyfin.signals[0].aborted, false);
  });
});

for (const enabled of [true, false]) for (const getThis of [true, false]) for (const discover of [true, false]) {
  it(`Kids app flags getThis=${getThis} discover=${discover} while enabled=${enabled}`, async t => {
    const { app } = await boundApp(t, { enabled });
    const restrictions = { maxParentalRating: null, blockUnratedItems: [], switches: Object.fromEntries(['EnableLiveTvManagement', 'EnableLiveTvAccess', 'EnablePublicSharing', 'EnableSharedDeviceControl', 'EnableRemoteControlOfOtherUsers', 'EnableContentDeletion'].map(key => [key, false])) };
    const saved = await admin(app, 'PUT', '/v1/groups/grove/kids/restrictions', { ...restrictions, libraries: { included: [], reviewed: {} }, householdApp: { getThis, discover } });
    assert.equal(saved.status, 200, saved.text);
    for (const [method, path, allowed] of [['GET', '/search?q=synthetic', discover], ['GET', '/discover/trending', discover], ['GET', '/discover/sources', discover], ['POST', '/movie/900001/get', getThis]]) {
      const result = await get(app.port, APP + path, { ...on(OTHER_DEVICE, 'token-ann'), 'Content-Type': 'application/json' }, { method, body: method === 'POST' ? '{}' : undefined });
      if (enabled && !allowed) assert.deepEqual(result.json(), { error: 'kids_restricted' });
      else assert.ok(result.status < 400, `${path} ${result.status} ${result.text}`);
    }
  });
}

describe('Kids mode with household sign-in required', { timeout: 60_000 }, () => {
  it('keeps every Kids restriction: a device signed in to the household still lists and signs in only kids profiles', async (t) => {
    const { app, aliceTvToken } = await boundApp(t);
    assert.equal((await admin(app, 'PUT', '/v1/groups/grove/household-login/password', { password: 'kids household password' })).status, 200);
    assert.equal((await admin(app, 'PUT', '/v1/groups/grove/household-login', { required: true })).status, 200);
    // The TV unlocks the household (cookieless), keeping its own DeviceId, which Kids mode binds.
    const unlocked = await get(app.port, '/jellypass/household/v1/devices', { Host: HOST_A, 'Content-Type': 'application/json' }, { method: 'POST', body: JSON.stringify({ password: 'kids household password', label: 'Kids TV' }) });
    assert.equal(unlocked.status, 201, unlocked.text);
    const device = { 'X-JellyPass-Device': unlocked.json().deviceSecret };
    // A token Alice had before the switch is refused, as every one is.
    assert.equal((await get(app.port, '/Users/Me', on(KIDS_TV, aliceTvToken))).status, 401);
    const listed = (await get(app.port, '/Users/Public', on(KIDS_TV, undefined, device))).json().map((user) => user.Id);
    assert.deepEqual(listed, [ANN], 'only the kids profile on the kids TV');
    const grownUp = await get(app.port, '/Users/AuthenticateByName', { ...on(KIDS_TV, undefined, device), 'Content-Type': 'application/json' }, { method: 'POST', body: JSON.stringify({ Username: 'Alice', Pw: 'alice-pass' }) });
    assert.equal(grownUp.status, 401);
    assert.equal(grownUp.text, INVALID_CREDENTIALS, 'refused by Kids mode as before');
    const kid = await get(app.port, '/Users/AuthenticateByName', { ...on(KIDS_TV, undefined, device), 'Content-Type': 'application/json' }, { method: 'POST', body: JSON.stringify({ Username: 'Ann', Pw: 'ann-pass' }) });
    assert.equal(kid.status, 200, kid.text);
    // Ann's recorded token still carries the kids TV's scope: a request naming another device with it is not widened.
    const token = kid.json().AccessToken;
    assert.equal((await get(app.port, '/Users/Me', on(KIDS_TV, token))).status, 200);
    assert.deepEqual((await get(app.port, '/Users/Public', on(OTHER_DEVICE, token))).json().map((user) => user.Id).includes(ALICE), true, 'a grown-up device lists grown-ups, as without household sign-in');
  });

  // Jellyfin 10.11.11 and 12.4 ignore `Authorization: Bearer <token>` (401 over HTTP, 403 on /socket; checked live in
  // real-jellyfin.test.mjs), and so does the fake. The gateway relays it as no token at all with the switch off, and
  // refuses it (it is a token, and not one recorded) with the switch on: either way nobody is let past Kids mode.
  it('lets no grown-up past Kids mode with a literal Bearer credential, household sign-in off or on', async (t) => {
    const { app, aliceTvToken } = await boundApp(t);
    const bearer = (token, extra = {}) => ({ Host: HOST_A, Authorization: `Bearer ${token}`, 'X-Emby-Authorization': header(KIDS_TV), ...extra });
    // Off (as on main): relayed without a token, so Jellyfin answers as to anyone.
    const me = await get(app.port, '/Users/Me', bearer(aliceTvToken));
    assert.equal(me.status, 401, me.text);
    assert.deepEqual((await get(app.port, '/Users/Public', bearer(aliceTvToken))).json().map((user) => user.Id), [ANN], 'the kids TV still lists only the kids profile');
    // On: a Bearer credential is a token like any other, and must be one recorded for this device; two distinct ones never pass.
    assert.equal((await admin(app, 'PUT', '/v1/groups/grove/household-login/password', { password: 'kids household password' })).status, 200);
    assert.equal((await admin(app, 'PUT', '/v1/groups/grove/household-login', { required: true })).status, 200);
    const unlocked = await get(app.port, '/jellypass/household/v1/devices', { Host: HOST_A, 'Content-Type': 'application/json' }, { method: 'POST', body: JSON.stringify({ password: 'kids household password', label: 'Kids TV' }) });
    const device = { 'X-JellyPass-Device': unlocked.json().deviceSecret };
    const kid = await get(app.port, '/Users/AuthenticateByName', { ...on(KIDS_TV, undefined, device), 'Content-Type': 'application/json' }, { method: 'POST', body: JSON.stringify({ Username: 'Ann', Pw: 'ann-pass' }) });
    const annToken = kid.json().AccessToken;
    for (const headers of [bearer(aliceTvToken, device), { ...on(KIDS_TV, annToken, device), 'X-Emby-Token': aliceTvToken }, { ...bearer(aliceTvToken, device), 'X-Emby-Authorization': header(KIDS_TV, annToken) }]) {
      const answer = await get(app.port, '/Users/Me', headers);
      assert.equal(answer.status, 401, answer.text);
      assert.deepEqual(answer.json(), { error: 'household_sign_in_required' });
    }
    assert.equal((await get(app.port, '/Users/Me', on(KIDS_TV, annToken, device))).status, 200, 'the kids profile alone works');
  });
});
