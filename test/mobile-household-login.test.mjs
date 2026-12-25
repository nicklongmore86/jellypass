// The phone app's household sign-in, end to end: the app's real household device object and sign-in and API modules
// (mobile/src, bundled in memory with esbuild; only expo-secure-store and expo/fetch are replaced, the first by a map)
// against this repository's real gateway with household sign-in on and the tests' fake Jellyfin. Only the transport is
// rerouted: https://<household host> goes to the local listener with that Host header. Every person, password and
// address is synthetic; nothing leaves this machine.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { HOST_A, startApp } from './support/household-app.mjs';
import { PASSWORD, adminCall, appWorld, member, setRequired, turnOn } from './support/household-login.mjs';
import { makeTempDir } from './support/temp-dir.mjs';

const MOBILE_SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'mobile', 'src');
const ORIGIN = `https://${HOST_A}`;
const DEVICE = 'X-JellyPass-Device';
const IDENTITY = { client: 'JellyPass iOS', device: 'Synthetic Phone', deviceId: 'synthetic-device-0001', version: '1.0.0' };
let app_;

before(async () => {
  const dir = await makeTempDir(null, 'jfa-mobile-household-');
  await writeFile(path.join(dir, 'entry.ts'), [
    `export { createHouseholdDevice } from ${JSON.stringify(path.join(MOBILE_SRC, 'session/household-device.ts'))};`,
    `export { createSignInApi, SignInError } from ${JSON.stringify(path.join(MOBILE_SRC, 'signin/signin-api.ts'))};`,
    `export { createApiClient } from ${JSON.stringify(path.join(MOBILE_SRC, 'api/client.ts'))};`,
    `export { parseHouseholdAddress } from ${JSON.stringify(path.join(MOBILE_SRC, 'api/address.ts'))};`,
    `export { readDeviceSecret } from ${JSON.stringify(path.join(MOBILE_SRC, 'session/store.ts'))};`,
    `export { ApiError } from ${JSON.stringify(path.join(MOBILE_SRC, 'api/errors.ts'))};`,
  ].join('\n'));
  await writeFile(path.join(dir, 'secure-store.js'), [
    'const items = new Map();',
    'export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 6;',
    'export const getItemAsync = async (key) => items.get(key) ?? null;',
    'export const setItemAsync = async (key, value) => void items.set(key, value);',
    'export const deleteItemAsync = async (key) => void items.delete(key);',
    'export const __items = items;',
  ].join('\n'));
  await writeFile(path.join(dir, 'expo-fetch.js'), "export const fetch = () => { throw new Error('the tests pass their own fetch'); };\n");
  const outfile = path.join(dir, 'app-modules.mjs');
  await build({
    entryPoints: [path.join(dir, 'entry.ts')], bundle: true, platform: 'node', format: 'esm', outfile, logLevel: 'silent',
    alias: { 'expo-secure-store': path.join(dir, 'secure-store.js'), 'expo/fetch': path.join(dir, 'expo-fetch.js') },
  });
  const modules = await import(pathToFileURL(outfile).href);
  app_ = modules;
});

/** The app's household device on `app`, reaching the household through `log`ged local requests. */
function phone(app) {
  const { createHouseholdDevice, createSignInApi, parseHouseholdAddress } = app_;
  const address = parseHouseholdAddress(ORIGIN);
  const log = [];
  const fetch = async (url, init) => {
    assert.ok(url.startsWith(`${ORIGIN}/`), `only the household origin: ${url}`);
    assert.equal(init.redirect, 'manual');
    const route = `${init.method} ${url.slice(ORIGIN.length)}`;
    const answer = await member(app, init.method, url.slice(ORIGIN.length), { host: HOST_A, headers: init.headers, body: init.body });
    log.push({ route, secret: init.headers[DEVICE], status: answer.status });
    return { status: answer.status, headers: { get: (name) => [answer.headers[name.toLowerCase()]].flat()[0] ?? null }, text: async () => answer.text };
  };
  const device = createHouseholdDevice({
    now: Date.now,
    createApi: (target, secrets) => createSignInApi({ address: target, identity: async () => IDENTITY, fetch, deviceSecret: secrets.device, signInSecret: secrets.signIn }),
  });
  return { device, address, log, fetch, routes: () => log.map((entry) => entry.route) };
}

describe('phone app against a real household gateway', () => {
  it('a household that does not ask: ordinary sign-in, no household call, no secret', async (t) => {
    const app = await startApp(t, appWorld());
    const { device, address, log } = phone(app);
    const found = await device.check(address);
    assert.equal(found.kind, 'ordinary');
    assert.ok(found.profiles.length >= 2);
    const alice = await device.api(address).signIn('Alice', 'alice-pass');
    assert.ok(alice.token);
    assert.deepEqual(log.map((entry) => entry.route), ['GET /Users/Public', 'POST /Users/AuthenticateByName']);
    assert.ok(log.every((entry) => entry.secret === undefined));
    assert.equal(device.stored(), undefined);
  });

  it('a household that asks: password step, unlock, picker, profile sign-in, app call, profile sign-out keeps the device', async (t) => {
    const app = await startApp(t, appWorld());
    await turnOn(app);
    const { device, address, log, fetch } = phone(app);
    assert.deepEqual(await device.check(address), { kind: 'password', again: false });
    assert.equal(await device.unlock(address, 'not the household password'), 'failed');
    assert.equal(device.snapshot().notice, 'household_password');
    assert.equal(await device.unlock(address, PASSWORD), 'unlocked');
    assert.match(device.stored().secret, /^jpd_[A-Za-z0-9_-]{43}$/);
    const picker = await device.check(address);
    assert.equal(picker.kind, 'picker');
    assert.ok(picker.profiles.length >= 2);
    const alice = await device.api(address).signIn('Alice', 'alice-pass');
    const client = app_.createApiClient({ address, token: () => alice.token, fetch });
    assert.ok((await client.me()).apiVersion >= 1);
    await device.api(address).signOut(alice.token);
    // The device is still unlocked: another profile signs in with no household password.
    assert.equal((await device.check(address)).kind, 'picker');
    const ann = await device.api(address).signIn('Ann', '');
    assert.ok(ann.token);
    // The secret went only where the contract says, and never in a URL.
    const allowed = /^(GET \/Users\/Public|GET \/jellypass\/household\/v1\/status|POST \/Users\/AuthenticateByName|POST \/jellypass\/household\/v1\/devices)$/;
    assert.ok(log.filter((entry) => entry.secret !== undefined).every((entry) => allowed.test(entry.route)));
    assert.ok(log.filter((entry) => entry.route.startsWith('GET /jellypass/app/') || entry.route === 'POST /Sessions/Logout').every((entry) => entry.secret === undefined));
    assert.ok(log.every((entry) => !entry.route.includes('jpd_')));
  });

  it('signing the device out, and leaving the household, end it at the household and delete the secret', async (t) => {
    const app = await startApp(t, appWorld());
    await turnOn(app);
    const { device, address, fetch } = phone(app);
    await device.unlock(address, PASSWORD);
    assert.equal(await device.signOut(address), 'done');
    assert.equal(device.stored(), undefined);
    assert.equal(await app_.readDeviceSecret(), undefined);
    assert.deepEqual(await device.check(address), { kind: 'password', again: false });
    await device.unlock(address, PASSWORD);
    const secret = device.stored().secret;
    assert.equal((await app_.readDeviceSecret()).secret, secret);
    await device.leave();
    assert.equal(device.stored(), undefined);
    // The stored item is gone, and the gateway refuses the old secret: it lists no one and says the device is not unlocked.
    assert.equal(await app_.readDeviceSecret(), undefined);
    const old = app_.createSignInApi({ address, identity: async () => IDENTITY, fetch, deviceSecret: () => secret });
    assert.deepEqual((await old.directory()).profiles, []);
    assert.deepEqual(await old.status(), { required: true, unlocked: false });
    await assert.rejects(old.signIn('Alice', 'alice-pass'), (error) => error.kind === 'locked');
  });

  it('the household ending every device: the phone learns it from the status, forgets the secret and says "again"', async (t) => {
    const app = await startApp(t, appWorld());
    await turnOn(app);
    const { device, address } = phone(app);
    await device.unlock(address, PASSWORD);
    const answer = await adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices');
    assert.equal(answer.status, 200, answer.text);
    assert.deepEqual(await device.check(address), { kind: 'password', again: true });
    assert.equal(device.stored(), undefined);
    assert.equal(await device.unlock(address, PASSWORD), 'unlocked');
  });

  it('the household turning the requirement off while the password step is open: the unlock says not set up, the list is ordinary', async (t) => {
    const app = await startApp(t, appWorld());
    await turnOn(app);
    const { device, address } = phone(app);
    assert.equal((await device.check(address)).kind, 'password');
    await setRequired(app, false);
    assert.equal(await device.unlock(address, PASSWORD), 'failed');
    assert.equal(device.snapshot().notice, 'not_set_up');
    assert.equal((await device.check(address)).kind, 'ordinary');
  });
});
