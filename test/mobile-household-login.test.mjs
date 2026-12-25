// The phone app's household sign-in, end to end: the app's real sign-in controller and sign-in and API modules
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
    `export { createSignInController } from ${JSON.stringify(path.join(MOBILE_SRC, 'session/signin-controller.ts'))};`,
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

/** The app's sign-in controller on `app`, reaching the household through `log`ged local requests. */
function phone(app) {
  const { createSignInController, createSignInApi, parseHouseholdAddress } = app_;
  const address = parseHouseholdAddress(ORIGIN);
  const log = [];
  const signedIn = [];
  const fetch = async (url, init) => {
    assert.ok(url.startsWith(`${ORIGIN}/`), `only the household origin: ${url}`);
    assert.equal(init.redirect, 'manual');
    const route = `${init.method} ${url.slice(ORIGIN.length)}`;
    const answer = await member(app, init.method, url.slice(ORIGIN.length), { host: HOST_A, headers: init.headers, body: init.body });
    log.push({ route, secret: init.headers[DEVICE], status: answer.status });
    return { status: answer.status, headers: { get: (name) => [answer.headers[name.toLowerCase()]].flat()[0] ?? null }, text: async () => answer.text };
  };
  const signin = createSignInController();
  signin.configure({
    createApi: (target, secrets) => createSignInApi({ address: target, identity: async () => IDENTITY, fetch, deviceSecret: secrets.device, signInSecret: secrets.signIn }),
    epoch: () => 0,
    complete: async (_address, result) => void signedIn.push(result),
  });
  /**
   * Signs `name` in: from the picker with its password step, or (no password: the fake Jellyfin lists every member as
   * having one) by name. Resolves to the token.
   */
  async function signInAs(name, password) {
    const profile = signin.getSnapshot().profiles.find((entry) => entry.name === name);
    assert.ok(profile, `${name} is listed`);
    if (password) {
      await signin.choose(profile);
      await signin.submitPassword(address, profile, password);
    } else {
      signin.showName();
      await signin.submitName(name, '');
    }
    const result = signedIn.pop();
    assert.ok(result?.token, `${name} signed in`);
    return result.token;
  }
  return { signin, address, log, fetch, signInAs, step: () => signin.getSnapshot().step, routes: () => log.map((entry) => entry.route) };
}

describe('phone app against a real household gateway', () => {
  it('a household that does not ask: ordinary sign-in, no household call, no secret', async (t) => {
    const app = await startApp(t, appWorld());
    const { signin, address, log, signInAs, step } = phone(app);
    await signin.enter(address);
    assert.equal(step().kind, 'picker');
    assert.equal(signin.getSnapshot().marked, false);
    assert.ok(signin.getSnapshot().profiles.length >= 2);
    await signInAs('Alice', 'alice-pass');
    assert.deepEqual(log.map((entry) => entry.route), ['GET /Users/Public', 'POST /Users/AuthenticateByName']);
    assert.ok(log.every((entry) => entry.secret === undefined));
    assert.equal(await app_.readDeviceSecret(), undefined);
  });

  it('a household that asks: password step, unlock, picker, profile sign-in, app call, profile sign-out keeps the device', async (t) => {
    const app = await startApp(t, appWorld());
    await turnOn(app);
    const { signin, address, log, fetch, signInAs, step } = phone(app);
    await signin.enter(address);
    assert.deepEqual(step(), { kind: 'household', again: false });
    await signin.unlock('not the household password');
    assert.equal(signin.getSnapshot().notice, 'household_password');
    await signin.unlock(PASSWORD);
    assert.match((await app_.readDeviceSecret()).secret, /^jpd_[A-Za-z0-9_-]{43}$/);
    assert.equal(step().kind, 'picker');
    assert.equal(signin.getSnapshot().marked, true);
    assert.ok(signin.getSnapshot().profiles.length >= 2);
    const alice = await signInAs('Alice', 'alice-pass');
    const client = app_.createApiClient({ address, token: () => alice, fetch });
    assert.ok((await client.me()).apiVersion >= 1);
    await app_.createSignInApi({ address, identity: async () => IDENTITY, fetch }).signOut(alice);
    // The device is still unlocked: a new screen shows the picker, and another profile signs in with no household password.
    await signin.enter(address);
    assert.equal(step().kind, 'picker');
    assert.ok(await signInAs('Ann', ''));
    // The secret went only where the contract says, and never in a URL.
    const allowed = /^(GET \/Users\/Public|GET \/jellypass\/household\/v1\/status|POST \/Users\/AuthenticateByName|POST \/jellypass\/household\/v1\/devices)$/;
    assert.ok(log.filter((entry) => entry.secret !== undefined).every((entry) => allowed.test(entry.route)));
    assert.ok(log.filter((entry) => entry.route.startsWith('GET /jellypass/app/') || entry.route === 'POST /Sessions/Logout').every((entry) => entry.secret === undefined));
    assert.ok(log.every((entry) => !entry.route.includes('jpd_')));
  });

  it('signing the device out, and leaving the household, end it at the household and delete the secret', async (t) => {
    const app = await startApp(t, appWorld());
    await turnOn(app);
    const { signin, address, fetch, step } = phone(app);
    await signin.enter(address);
    await signin.unlock(PASSWORD);
    assert.equal(step().kind, 'picker');
    await signin.signOutDevice();
    assert.equal(await app_.readDeviceSecret(), undefined);
    assert.deepEqual(step(), { kind: 'household', again: false });
    await signin.unlock(PASSWORD);
    const { secret } = await app_.readDeviceSecret();
    // Leaving for no household (Change household): the old household's work stops, then its device is ended.
    signin.stop();
    assert.equal(signin.mustEnd(undefined), true);
    await signin.endOthers(undefined);
    assert.equal(signin.mustEnd(undefined), false);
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
    const { signin, address, step } = phone(app);
    await signin.enter(address);
    await signin.unlock(PASSWORD);
    const answer = await adminCall(app, 'DELETE', '/v1/groups/grove/household-login/devices');
    assert.equal(answer.status, 200, answer.text);
    await signin.enter(address);
    assert.deepEqual(step(), { kind: 'household', again: true });
    assert.equal(await app_.readDeviceSecret(), undefined);
    await signin.unlock(PASSWORD);
    assert.equal(step().kind, 'picker');
  });

  it('the household turning the requirement off while the password step is open: the unlock says not set up, the list is ordinary', async (t) => {
    const app = await startApp(t, appWorld());
    await turnOn(app);
    const { signin, address, step, routes } = phone(app);
    await signin.enter(address);
    assert.equal(step().kind, 'household');
    await setRequired(app, false);
    await signin.unlock(PASSWORD);
    // The 409 "not set up" loads the list once more, which no longer carries the marker: ordinary sign-in.
    assert.equal(step().kind, 'picker');
    assert.equal(signin.getSnapshot().marked, false);
    assert.equal(signin.getSnapshot().notice, undefined);
    assert.deepEqual(routes().slice(-2), ['POST /jellypass/household/v1/devices', 'GET /Users/Public']);
  });
});
