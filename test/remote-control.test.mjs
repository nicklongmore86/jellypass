// Remote control on a household host: a member controls the household's own sessions, and no other's.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ALICE, ANN, BOB, HOST_A, HOST_B, get, startApp, world } from './support/household-app.mjs';

const WEB = 'MediaBrowser Client="Jellyfin Web", Device="Firefox", DeviceId="jellypass-remote-test", Version="10.11.3"';
const ITEM_NOT_FOUND = '{"error":"item_not_found"}';
const NOT_A_MEMBER = '{"error":"unauthorized"}';
const OWN = 'aaaa0000000000000000000000000001';
const TV = 'aaaa0000000000000000000000000002';
const THEIRS = 'bbbb0000000000000000000000000001';
const MIXED = 'bbbb0000000000000000000000000002';
const NOBODY = 'cccc0000000000000000000000000001';
const UNKNOWN = 'dddd0000000000000000000000000001';
const sessions = [
  { Id: OWN, UserId: ALICE, UserName: 'Alice', DeviceName: 'Phone', AdditionalUsers: [] },
  { Id: TV, UserId: ANN, UserName: 'Ann', DeviceName: 'Living room TV', AdditionalUsers: [{ UserId: ALICE, UserName: 'Alice' }] },
  { Id: THEIRS, UserId: BOB, UserName: 'Bob', DeviceName: 'Bob TV', AdditionalUsers: [] },
  { Id: MIXED, UserId: ANN, UserName: 'Ann', DeviceName: 'Lounge', AdditionalUsers: [{ UserId: BOB, UserName: 'Bob' }] },
  { Id: NOBODY, UserId: '00000000000000000000000000000000', DeviceName: 'Laptop' },
];
const as = (host, token) => ({ Host: host, Authorization: `${WEB}, Token="${token}"` });
/** Every route of Jellyfin 10.11 and 12.4 that acts on the session it names. */
const routes = (id) => [
  ['POST', `/Sessions/${id}/Command`], ['POST', `/Sessions/${id}/Command/GoHome`], ['POST', `/Sessions/${id}/Message`],
  ['POST', `/Sessions/${id}/Playing?playCommand=PlayNow&itemIds=1111`], ['POST', `/Sessions/${id}/Playing/Pause`],
  ['POST', `/Sessions/${id}/System/ToggleMute`], ['POST', `/Sessions/${id}/User/${ALICE}`], ['DELETE', `/Sessions/${id}/User/${ALICE}`],
  ['POST', `/Sessions/${id}/Viewing?itemType=Movie&itemId=1111&itemName=x`],
  ['POST', `/Sessions/Capabilities?id=${id}`], ['POST', `/Sessions/Capabilities/Full?ID=${id}`], ['POST', `/Sessions/Viewing?sessionId=${id}&itemId=1111`],
];
const relayed = (app) => app.jellyfin.requests.filter((request) => /^\/(emby\/)?sessions\/./i.test(request.pathname)).map((request) => `${request.method} ${request.path}`);
const ask = (app, method, path, headers) => get(app.port, path, headers, { method });

describe('remote control on a household host', { timeout: 60_000 }, () => {
  it('reaches a session of the household, a TV signed in as another member included', async (t) => {
    const app = await startApp(t, world({ sessions }));
    for (const id of [OWN, TV]) {
      for (const [method, path] of routes(id)) {
        const before = relayed(app).length;
        await ask(app, method, path, as(HOST_A, 'token-alice'));
        assert.deepEqual(relayed(app).slice(before), [`${method} ${path}`]);
      }
    }
    // Bob's own, on his household's host.
    await ask(app, 'POST', `/Sessions/${THEIRS}/Playing/Pause`, as(HOST_B, 'token-bob'));
    assert.equal(relayed(app).at(-1), `POST /Sessions/${THEIRS}/Playing/Pause`);
  });

  it('refuses every other session as one that does not exist, without the command reaching Jellyfin', async (t) => {
    const app = await startApp(t, world({ sessions }));
    for (const id of [THEIRS, MIXED, NOBODY, UNKNOWN]) {
      for (const [method, path] of routes(id)) {
        for (const spelled of [path, `/emby${path}`, path.replace(id, id.toUpperCase())]) {
          const answer = await ask(app, method, spelled, as(HOST_A, 'token-alice'));
          assert.deepEqual([answer.status, answer.text], [404, ITEM_NOT_FOUND], `${method} ${spelled}`);
        }
      }
    }
    // Named twice, or in a query of one encoded key, as Jellyfin may read it.
    for (const path of [`/Sessions/Capabilities?id=${OWN}&id=${THEIRS}`, `/Sessions/Capabilities?id%3D${THEIRS}`, `/Sessions/Viewing?itemId=1111&sessionid=${OWN}&SessionId=${THEIRS}`]) {
      assert.equal((await ask(app, 'POST', path, as(HOST_A, 'token-alice'))).status, 404, path);
    }
    assert.deepEqual(relayed(app), []);
  });

  it('needs a member\'s token, whatever the session', async (t) => {
    const app = await startApp(t, world({ sessions }));
    for (const id of [OWN, THEIRS, UNKNOWN]) {
      for (const [method, path] of routes(id)) {
        for (const headers of [as(HOST_A, 'token-bob'), { Host: HOST_A, Authorization: WEB }]) {
          const answer = await ask(app, method, path, headers);
          assert.ok(answer.status === 401 ? answer.text === NOT_A_MEMBER : answer.status === 404 && answer.text === ITEM_NOT_FOUND, `${method} ${path}: ${answer.status} ${answer.text}`);
        }
      }
    }
    assert.deepEqual(relayed(app), []);
  });

  it('still lets no one act as another member on a session of the household', async (t) => {
    const app = await startApp(t, world({ sessions }));
    for (const [method, path] of [['POST', `/Sessions/${TV}/User/${ANN}`], ['POST', `/Sessions/${TV}/Playing/Pause?controllingUserId=${ANN}`]]) {
      const answer = await ask(app, method, path, as(HOST_A, 'token-alice'));
      assert.deepEqual([answer.status, answer.text], [404, ITEM_NOT_FOUND], path);
    }
    assert.deepEqual(relayed(app), []);
  });

  it('is refused while Jellyfin cannot list its sessions, or lists them unreadably', async (t) => {
    for (const adminSessionsAnswer of [{ status: 500, body: {} }, { status: 200, body: { Items: sessions } }, { status: 302, body: {} }]) {
      const app = await startApp(t, Object.assign(world({ sessions }), { adminSessionsAnswer }));
      for (const [method, path] of routes(OWN)) {
        const answer = await ask(app, method, path, as(HOST_A, 'token-alice'));
        assert.deepEqual([answer.status, answer.text], [502, '{"error":"jellyfin_unavailable"}'], `${method} ${path}`);
      }
      assert.deepEqual(relayed(app), []);
    }
  });

  it('asks for no session where a request names none: a client reporting on its own', async (t) => {
    const app = await startApp(t, world({ sessions }));
    const listings = () => app.jellyfin.requests.filter((request) => request.pathname === '/Sessions').length;
    for (const path of ['/Sessions/Playing', '/Sessions/Playing/Progress', '/Sessions/Playing/Stopped', '/Sessions/Playing/Ping?playSessionId=1', '/Sessions/Capabilities/Full', '/Sessions/Capabilities?id=', '/Sessions/Viewing?itemId=1111']) {
      await ask(app, 'POST', path, as(HOST_A, 'token-alice'));
      assert.equal(relayed(app).at(-1), `POST ${path}`);
    }
    assert.equal(listings(), 0);
  });
});
