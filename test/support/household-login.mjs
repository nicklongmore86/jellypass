// Helpers for the household sign-in tests (household-login*.test.mjs). Every person, password and address is synthetic.
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { connect } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ADMIN_HOST, ALICE, ANN, BOB, HOST_A, ITEMS, get, startApp, world } from './household-app.mjs';

const require = createRequire(import.meta.url);
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');

export const PASSWORD = 'correct horse battery';
export const OTHER_PASSWORD = 'another long secret';
export const PASSWORDS = { [ALICE]: 'alice-pass', [ANN]: '', [BOB]: 'bob-pass' };
export const ADMIN = { Host: ADMIN_HOST, Authorization: 'Bearer admin-secret' };
export const SAME_ORIGIN = { 'Sec-Fetch-Site': 'same-origin' };
export const REQUIRED = { error: 'household_sign_in_required' };
/** A relayed path (a title every member of grove sees) the tests' Jellyfin answers as a stream that stays open (see `streaming`). */
export const STREAM_PATH = `/Videos/${ITEMS.ownMovie}/stream`;

export const appWorld = (extra = {}) => Object.assign(world({ passwords: PASSWORDS }), extra);

export function adminCall(app, method, pathname, body) {
  const text = body === undefined ? undefined : JSON.stringify(body);
  return get(app.adminPort, pathname, {
    ...ADMIN,
    ...(text === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) }),
  }, { method, body: text });
}

export async function setPassword(app, password = PASSWORD, group = 'grove') {
  const answer = await adminCall(app, 'PUT', `/v1/groups/${group}/household-login/password`, { password });
  assert.equal(answer.status, 200, answer.text);
  return answer;
}

export async function setRequired(app, required = true, group = 'grove') {
  const answer = await adminCall(app, 'PUT', `/v1/groups/${group}/household-login`, { required });
  assert.equal(answer.status, 200, answer.text);
  return answer.json();
}

/** Turns household sign-in on for a household: a password, then the switch. */
export async function turnOn(app, group = 'grove') {
  await setPassword(app, PASSWORD, group);
  await setRequired(app, true, group);
}

/** A raw request on the member listener. */
export function member(app, method, pathname, { host = HOST_A, headers = {}, body } = {}) {
  const text = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  return get(app.port, pathname, {
    Host: host,
    ...(text === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) }),
    ...headers,
  }, { method, body: text });
}

/** A browser's unlock: its device cookie (as the Cookie header to send back) and the answer. */
export async function unlock(app, { host = HOST_A, password = PASSWORD, headers = {} } = {}) {
  const answer = await member(app, 'POST', '/jellypass/household/v1/unlock', { host, headers: { ...SAME_ORIGIN, ...headers }, body: { password } });
  const setCookie = [answer.headers['set-cookie'] ?? []].flat()[0] ?? '';
  return { answer, cookie: setCookie.split(';', 1)[0], setCookie };
}

/** A cookieless device's unlock: its device secret, sent in X-JellyPass-Device from then on. */
export async function unlockDevice(app, { host = HOST_A, password = PASSWORD, label = 'Living room TV', headers = {} } = {}) {
  const answer = await member(app, 'POST', '/jellypass/household/v1/devices', { host, headers, body: { password, label } });
  return { answer, secret: answer.status === 201 ? answer.json().deviceSecret : undefined };
}

export function mediaBrowser(fields) {
  return `MediaBrowser ${Object.entries(fields).map(([name, value]) => `${name}="${value}"`).join(', ')}`;
}

/** Signs a profile in through the household address, as Jellyfin web does, with whatever carriers `headers` hold. */
export async function signIn(app, name, password, { host = HOST_A, headers = {}, deviceId = 'browser-device-1' } = {}) {
  const answer = await member(app, 'POST', '/Users/AuthenticateByName', {
    host,
    headers: { ...SAME_ORIGIN, Authorization: mediaBrowser({ Client: 'Jellyfin Web', Device: 'Firefox', DeviceId: deviceId, Version: '10.11.0' }), ...headers },
    body: { Username: name, Pw: password },
  });
  return { answer, token: answer.status === 200 ? answer.json().AccessToken : undefined };
}

export function tokenHeader(token, deviceId = 'browser-device-1') {
  return { Authorization: mediaBrowser({ Client: 'Jellyfin Web', Device: 'Firefox', DeviceId: deviceId, Version: '10.11.0', Token: token }) };
}

export function refused(answer, message) {
  assert.equal(answer.status, 401, `${message}: ${answer.status} ${answer.text}`);
  assert.deepEqual(answer.json(), REQUIRED, message);
}

/** Waits for `check` to be truthy. A check whose request an ending cut off (a connection it closed) counts as false. */
export async function until(check, what, timeoutMs = 5000) {
  const started = Date.now();
  for (;;) {
    const value = await Promise.resolve().then(check).catch(() => false);
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await delay(5);
  }
}

export function names(answer) {
  return answer.json().map((user) => user.Name);
}

/** An open WebSocket through the household address: its socket, the first answer and when it closes. */
export function openSocket(app, pathname, headers = {}, host = HOST_A) {
  const lines = Object.entries(headers).flatMap(([name, value]) => [value].flat().map((line) => `${name}: ${line}\r\n`)).join('');
  return new Promise((resolve, reject) => {
    let answer = '';
    let isClosed = false;
    const socket = connect(app.port, '127.0.0.1');
    socket.once('connect', () => socket.write(`GET ${pathname} HTTP/1.1\r\nHost: ${host}\r\n${lines}Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGVzdA==\r\nSec-WebSocket-Version: 13\r\n\r\n`));
    const closed = new Promise((done) => socket.once('close', () => { isClosed = true; done(); }));
    socket.on('data', (chunk) => {
      answer += chunk.toString('utf8');
      if (answer.includes('\r\n\r\n')) resolve({ answer, socket, closed, get isClosed() { return isClosed; } });
    });
    socket.once('end', () => resolve({ answer, socket, closed, get isClosed() { return isClosed; } }));
    socket.once('error', (error) => (answer ? undefined : reject(error)));
  });
}

/**
 * Makes the tests' Jellyfin answer STREAM_PATH, when relayed, as a stream that writes one chunk and stays open, and
 * opens one such stream with `headers`: resolves once its first chunk arrived, with whether it was cut off since.
 */
export function streaming(app, headers, host = HOST_A) {
  const state = app.jellyfin.state;
  const previous = state.relayedAnswer;
  state.relayedAnswer = (request, response, route) => {
    if (route === STREAM_PATH.toLowerCase()) {
      response.writeHead(200, { 'Content-Type': 'video/mp4' });
      response.write(Buffer.alloc(1024, 1));
      return true;
    }
    return previous?.(request, response, route) ?? false;
  };
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join('');
  return new Promise((resolve, reject) => {
    let received = 0;
    let isClosed = false;
    const socket = connect(app.port, '127.0.0.1');
    const closed = new Promise((done) => socket.once('close', () => { isClosed = true; done(); }));
    socket.once('connect', () => socket.write(`GET ${STREAM_PATH} HTTP/1.1\r\nHost: ${host}\r\n${lines}\r\n`));
    socket.on('data', (chunk) => {
      received += chunk.length;
      if (received > 1024) resolve({ socket, closed, get isClosed() { return isClosed; } });
    });
    socket.once('error', () => undefined);
    socket.once('close', () => (received > 1024 ? undefined : reject(new Error('stream closed before its first chunk'))));
  });
}

/**
 * Controls the store's state file writes (the temporary file each write starts with): `mode` is `pass`, `hold` (each
 * write waits for release()) or `fail` (each write throws ENOSPC). `writes` counts them and `contents` keeps what each
 * wrote. `stateFile` may be a pattern of temporary file names instead, for a store not started yet. With `stage: 'mkdir'`
 * a failing write fails earlier, creating the state file's directory (EACCES), and holds nothing.
 */
export function controlWrites(t, stateFile, { stage = 'write' } = {}) {
  const original = fsp.writeFile;
  const originalMkdir = fsp.mkdir;
  const control = {
    mode: 'pass',
    writes: 0,
    failHeld: false,
    holdIf: undefined,
    contents: [],
    waiting: [],
    release() { for (const resolve of this.waiting.splice(0)) resolve(); },
  };
  fsp.writeFile = async function writeFile(file, ...rest) {
    const matches = stateFile instanceof RegExp ? stateFile.test(String(file)) : String(file).startsWith(`${stateFile}.`) && String(file).endsWith('.tmp');
    if (typeof file === 'string' && matches) {
      control.writes += 1;
      if (stage === 'write' && control.mode === 'fail') throw Object.assign(new Error('no space left (test)'), { code: 'ENOSPC' });
      // `holdIf(contents)`: holds only the writes it picks (by what they write), whatever the mode.
      const held = control.mode === 'hold' || control.holdIf?.(String(rest[0])) === true;
      if (held) await new Promise((resolve) => control.waiting.push(resolve));
      // `failHeld`: the next write released from a hold fails (a hold comes after the fail check otherwise).
      if (held && control.failHeld) {
        control.failHeld = false;
        throw Object.assign(new Error('no space left (test)'), { code: 'ENOSPC' });
      }
      control.contents.push(String(rest[0]));
    }
    return original.call(this, file, ...rest);
  };
  if (stage === 'mkdir') {
    fsp.mkdir = async function mkdir(directory, ...rest) {
      const matches = stateFile instanceof RegExp ? true : String(directory) === path.dirname(stateFile);
      if (control.mode === 'fail' && matches) throw Object.assign(new Error('permission denied (test)'), { code: 'EACCES' });
      return originalMkdir.call(this, directory, ...rest);
    };
  }
  syncBuiltinESMExports();
  t.after(() => {
    fsp.writeFile = original;
    fsp.mkdir = originalMkdir;
    syncBuiltinESMExports();
    control.release();
  });
  return control;
}

/**
 * Waits until the state file holds the household's sessions and tokens published (no pending mark): a record is saved
 * without its mark just after it was handed out, and a restart before that drops it.
 */
export async function savedPublished(app, householdId = 'grove') {
  await until(async () => {
    const sessions = Object.values(JSON.parse(await fsp.readFile(app.stateFile, 'utf8')).householdLogins?.[householdId]?.sessions ?? {});
    return sessions.length > 0 && sessions.every((session) => session.pending === undefined && Object.values(session.tokens).every((token) => token.pending === undefined));
  }, `${householdId}'s published records to be saved`);
}

/** Holds every scrypt derivation, while `hold` is true, until release(); `started` counts those it held. */
export function holdScrypt(t) {
  const original = crypto.scrypt;
  const control = { started: 0, hold: true, waiting: [], release() { for (const resolve of this.waiting.splice(0)) resolve(); } };
  crypto.scrypt = function scrypt(...args) {
    if (!control.hold) return original.apply(this, args);
    control.started += 1;
    new Promise((resolve) => control.waiting.push(resolve)).then(() => original.apply(this, args));
  };
  syncBuiltinESMExports();
  t.after(() => {
    crypto.scrypt = original;
    syncBuiltinESMExports();
    control.release();
  });
  return control;
}

/** Holds the tests' Jellyfin's answer to granted sign-ins until release(); `held` counts them. */
export function holdSignIns(app) {
  const control = { held: 0, waiting: [], release() { for (const resolve of this.waiting.splice(0)) resolve(); } };
  app.jellyfin.state.holdSignIn = () => {
    control.held += 1;
    return new Promise((resolve) => control.waiting.push(resolve));
  };
  return control;
}

export { startApp };
