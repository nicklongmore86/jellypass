// Helpers for the TV pairing tests (household-pairing*.test.mjs). Every person, password and address is synthetic.
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { HOST_A } from './household-app.mjs';
import { SAME_ORIGIN, adminCall, appWorld, member, startApp, turnOn, until } from './household-login.mjs';

export const PAIRINGS = '/jellypass/household/v1/pairings';
export const PAIR_PAGE = '/jellypass/household/pair';
/** What the Samsung app sends: its packaged page's origin, and Tizen's User-Agent. */
export const TIZEN_AGENT = 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Version/5.0 TV Safari/537.36';
export const TV = { Origin: 'file://', 'User-Agent': TIZEN_AGENT };
export const ENDED = { error: 'pairing_ended' };
export const NOT_FOUND = { error: 'pairing_not_found' };

/** A clock the tests move on: TV pairing's (polls, expiry, limits). */
export function testClock() {
  const clock = { now: Date.now(), read: () => clock.now, advance(ms) { clock.now += ms; } };
  return clock;
}

/**
 * grove with household sign-in on and its TV add-on on (mill: sign-in off, TV off), with a clock to move on. `on: false`
 * leaves grove's sign-in off.
 */
export async function pairingApp(t, { clock = testClock(), on = true, state, ...options } = {}) {
  const app = await startApp(t, state ?? Object.assign(appWorld(), { webPage: {} }), {
    tvAddon: true,
    tvHouseholds: ['grove'],
    ...options,
    householdLogin: { pairingClock: clock.read, ...options.householdLogin },
  });
  if (on) await turnOn(app);
  return Object.assign(app, { clock });
}

export function create(app, { host = HOST_A, headers = {}, body = {} } = {}) {
  return member(app, 'POST', PAIRINGS, { host, headers: { ...TV, ...headers }, body });
}

export function claim(app, pairing, { host = HOST_A, headers = {} } = {}) {
  return member(app, 'POST', `${PAIRINGS}/claim`, { host, headers: { ...TV, ...headers }, body: { pairing } });
}

export function look(app, cookie, code, { host = HOST_A, headers = {} } = {}) {
  return member(app, 'POST', `${PAIRINGS}/look`, { host, headers: { ...SAME_ORIGIN, Cookie: cookie, ...headers }, body: { code } });
}

export function approve(app, cookie, code, { host = HOST_A, headers = {} } = {}) {
  return member(app, 'POST', `${PAIRINGS}/approve`, { host, headers: { ...SAME_ORIGIN, Cookie: cookie, ...headers }, body: { code } });
}

/** What came of `code`, asked by the browser with `cookie` (the approval page after Approve). */
export function outcome(app, cookie, code, { host = HOST_A, headers = {} } = {}) {
  return member(app, 'POST', `${PAIRINGS}/outcome`, { host, headers: { ...SAME_ORIGIN, Cookie: cookie, ...headers }, body: { code } });
}

/** A new pairing on `host`: its answer's body. */
export async function newPairing(app, options) {
  const answer = await create(app, options);
  assert.equal(answer.status, 201, answer.text);
  return answer.json();
}

/** A pairing approved by the browser with `cookie`, the TV's next poll due. */
export async function approved(app, cookie, options = {}) {
  const pairing = await newPairing(app, options);
  const answer = await approve(app, cookie, pairing.code, options);
  assert.equal(answer.status, 200, answer.text);
  app.clock.advance(5000);
  return pairing;
}

/** A whole pairing: created, approved by `cookie`, claimed. The device secret and the claim's answer. */
export async function pairTv(app, cookie, options = {}) {
  const pairing = await approved(app, cookie, options);
  const answer = await claim(app, pairing.pairing, options);
  assert.equal(answer.status, 200, answer.text);
  return { secret: answer.json().deviceSecret, answer, pairing };
}

/** The household's signed-in devices, as the admin API lists them. */
export async function devices(app, group = 'grove') {
  return (await adminCall(app, 'GET', `/v1/groups/${group}/household-login`)).json().devices;
}

/**
 * A POST whose headers are sent at once and whose body only on `end()`: `answered` resolves with the status, headers and
 * parsed body (or rejects when the connection closed without one). `destroy()` drops the connection.
 */
export function heldPost(app, pathname, { host = HOST_A, headers = {}, body = {} } = {}) {
  const text = JSON.stringify(body);
  const request = httpRequest({ port: app.port, method: 'POST', path: pathname, headers: { Host: host, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...headers } });
  const answered = new Promise((resolve, reject) => {
    request.once('response', (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.once('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve({ status: response.statusCode, headers: response.headers, text: raw, json: () => JSON.parse(raw) });
      });
    });
    request.once('error', reject);
  });
  answered.catch(() => undefined);
  request.flushHeaders();
  return { answered, end: () => request.end(text), destroy: () => request.destroy() };
}

/**
 * Counts reads of the household's sign-in state (every pairing route reads it as its request arrives): `arrived(n)` waits
 * until n more were made since it was called.
 */
export function watchArrivals(t, app) {
  const store = app.householdLogin.store;
  const original = store.householdLogin.bind(store);
  let reads = 0;
  store.householdLogin = (householdId) => { reads += 1; return original(householdId); };
  t.after(() => { store.householdLogin = original; });
  return { mark: () => reads, async since(mark) { await until(() => reads > mark, 'the request to arrive'); } };
}
