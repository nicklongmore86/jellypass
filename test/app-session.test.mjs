// The household app's own reading of what this browser keeps (app/src/session.ts), as compiled: which saved Jellyfin web
// sign-in is this household's. The page around it is tested in test/app-pwa.test.mjs.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { clearSignIn, deviceId, jellyfinToken, knownDeviceIds, storeSignIn } from '../dist/app-js/session.js';

const ORIGIN = 'https://grove.example.test';
const storageOf = (initial = {}) => {
  const items = new Map(Object.entries(initial));
  return { items, getItem: (key) => items.get(key) ?? null, setItem: (key, value) => void items.set(key, String(value)) };
};
const saved = (...servers) => storageOf({ jellyfin_credentials: JSON.stringify({ Servers: servers }) });
const signedIn = (server, token = 'token') => ({ Id: 'server', UserId: 'user', AccessToken: token, ...server });

describe('which saved sign-in the app uses', () => {
  it('never uses another server\'s, even when it is the only one', () => {
    for (const ManualAddress of ['https://elsewhere.example.test', 'http://grove.example.test', `${ORIGIN}:8443`, `${ORIGIN}.evil.example`, `${ORIGIN}/other-server`,
      'https://grove.example.test@evil.example', 'grove.example.test', '', undefined, 7]) {
      assert.equal(jellyfinToken(saved(signedIn({ ManualAddress })), ORIGIN), undefined, String(ManualAddress));
    }
    assert.equal(jellyfinToken(saved(signedIn({})), ORIGIN), undefined, 'a record with no address says nothing about whose it is');
  });

  it('goes by the address a server was reached at, not by one the server gave for itself', () => {
    // LocalAddress is whatever the server's /System/Info/Public said: two homes can both say http://192.168.1.10:8096.
    const home = 'http://192.168.1.10:8096';
    assert.equal(jellyfinToken(saved(signedIn({ ManualAddress: 'https://elsewhere.example.test', LocalAddress: home })), home), undefined);
    assert.equal(jellyfinToken(saved(signedIn({ ManualAddress: 'https://elsewhere.example.test', RemoteAddress: ORIGIN })), ORIGIN), undefined);
  });

  it('keeps every sign-in Jellyfin web or the app saved for this address', () => {
    for (const ManualAddress of [ORIGIN, `${ORIGIN}/`, 'https://Grove.Example.Test', `${ORIGIN}:443`]) {
      assert.equal(jellyfinToken(saved(signedIn({ ManualAddress })), ORIGIN), 'token', ManualAddress);
    }
    assert.equal(jellyfinToken(saved(signedIn({ ManualAddress: 'http://192.168.1.10:8787' })), 'http://192.168.1.10:8787'), 'token');
    // No address was typed: Jellyfin web then uses the local one, or the remote one.
    assert.equal(jellyfinToken(saved(signedIn({ LocalAddress: ORIGIN })), ORIGIN), 'token');
    assert.equal(jellyfinToken(saved(signedIn({ ManualAddress: '', RemoteAddress: ORIGIN })), ORIGIN), 'token');
    // Whatever else is saved, and in whatever order.
    assert.equal(jellyfinToken(saved(signedIn({ ManualAddress: 'https://elsewhere.example.test' }, 'other'), signedIn({ ManualAddress: ORIGIN, LocalAddress: 'http://10.0.0.5:8096' }, 'mine')), ORIGIN), 'mine');
  });

  it('signs in beside another server\'s sign-in, which stays as it was', () => {
    const other = signedIn({ Id: 'other', ManualAddress: 'https://elsewhere.example.test', LocalAddress: ORIGIN }, 'other');
    const storage = saved(other);
    assert.equal(storeSignIn(storage, ORIGIN, { serverId: 'server', userId: 'user', token: 'mine' }), true);
    assert.equal(jellyfinToken(storage, ORIGIN), 'mine');
    assert.deepEqual(JSON.parse(storage.items.get('jellyfin_credentials')).Servers[1], other);
  });
});

describe('signing out', () => {
  const servers = (storage) => JSON.parse(storage.items.get('jellyfin_credentials')).Servers;

  it('leaves the sign-ins of other servers, and everything else saved, as they were', () => {
    const others = [
      signedIn({ Id: 'other', ManualAddress: 'https://elsewhere.example.test', LocalAddress: 'http://192.168.1.10:8096' }, 'other'),
      signedIn({ Id: 'near', ManualAddress: `${ORIGIN}:8443` }, 'near'),
      signedIn({ Id: 'none' }, 'none'),
    ];
    const storage = saved(others[0], signedIn({ ManualAddress: ORIGIN, Name: 'Home', LocalAddress: 'http://192.168.1.10:8096' }, 'mine'), others[1], others[2]);
    assert.equal(clearSignIn(storage, ORIGIN), true);
    assert.equal(jellyfinToken(storage, ORIGIN), undefined);
    assert.deepEqual(servers(storage), [others[0], { Id: 'server', ManualAddress: ORIGIN, Name: 'Home', LocalAddress: 'http://192.168.1.10:8096' }, others[1], others[2]]);
  });

  it('leaves no token for this household in another record: the address written otherwise, or the same server under another', () => {
    const elsewhere = 'https://old-name.example.test';
    const leftovers = {
      'the same address, written otherwise': { Id: 'older', ManualAddress: `${ORIGIN.toUpperCase()}:443/` },
      'one Jellyfin web would open here, by the address the server gives for itself': { Id: 'older', ManualAddress: elsewhere, LocalAddress: `${ORIGIN}/` },
      'the same, by its remote address': { Id: 'older', ManualAddress: elsewhere, RemoteAddress: ORIGIN },
      'the same server at another address': { Id: 'server', ManualAddress: elsewhere },
    };
    for (const [label, leftover] of Object.entries(leftovers)) {
      const mine = signedIn({ ManualAddress: ORIGIN }, 'mine');
      for (const list of [[mine, signedIn(leftover, 'left')], [signedIn(leftover, 'left'), mine]]) {
        const storage = saved(...list);
        assert.equal(clearSignIn(storage, ORIGIN), true, label);
        assert.deepEqual(servers(storage).filter((server) => server.AccessToken || server.UserId), [], label);
        assert.equal(servers(storage).length, 2, label);
      }
    }
    // The very token that was revoked goes wherever it is.
    const copy = saved(signedIn({ ManualAddress: ORIGIN }, 'mine'), signedIn({ Id: 'copy', ManualAddress: elsewhere }, 'mine'));
    clearSignIn(copy, ORIGIN);
    assert.deepEqual(servers(copy).filter((server) => server.AccessToken), []);
  });

  it('changes no other server when nobody is signed in here', () => {
    const other = signedIn({ Id: 'other', ManualAddress: 'https://elsewhere.example.test' }, 'other');
    const storage = saved(other, { ManualAddress: ORIGIN }, signedIn({ Id: undefined, ManualAddress: 'https://third.example.test' }, 'third'));
    assert.equal(clearSignIn(storage, ORIGIN), true);
    assert.deepEqual(servers(storage).map((server) => server.AccessToken), ['other', undefined, 'third']);
  });
});

describe('the device IDs the app names this browser by', () => {
  it('are its own, once it has signed in, and Jellyfin web\'s, which it only reads', () => {
    const storage = storageOf();
    assert.deepEqual(knownDeviceIds(storage), [], 'none is made for a call: only a sign-in makes one');
    assert.equal(storage.items.size, 0);
    storage.setItem('_deviceId2', 'TW96aWxsYS81LjA/fDE3+w11');
    assert.deepEqual(knownDeviceIds(storage), ['TW96aWxsYS81LjA/fDE3+w11']);
    const own = deviceId(storage);
    assert.deepEqual(knownDeviceIds(storage), [own, 'TW96aWxsYS81LjA/fDE3+w11']);
    assert.deepEqual(knownDeviceIds(storage), [own, 'TW96aWxsYS81LjA/fDE3+w11'], 'the same every time');
    assert.equal(storage.items.size, 2);
  });

  it('are left out when storage has nothing usable or can\'t be read', () => {
    assert.deepEqual(knownDeviceIds(storageOf({ _deviceId2: '', jellypass_device_id: 'short' })), []);
    assert.deepEqual(knownDeviceIds(storageOf({ _deviceId2: 'x'.repeat(5000) })), []);
    assert.deepEqual(knownDeviceIds({ getItem() { throw new Error('blocked'); } }), []);
  });
});
