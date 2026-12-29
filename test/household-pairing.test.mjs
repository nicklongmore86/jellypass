// TV pairing (docs/household-access.md, "Pairing a TV"): its parts on their own (codes, labels, limits), and its rules on
// a household address (create, look, approve, claim, the approval page, CORS, and every household where it is not
// available answered as before). Races, saves and endings are in household-pairing-races.test.mjs. Every person,
// password and address here is synthetic.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { PAIR_SCRIPT, pairPagePaths } from '../dist/household-login-page.js';
import { secretHash, secretInTarget } from '../dist/household-login.js';
import { CLAIM_WINDOW_MS, CODE_ALPHABET, HouseholdPairing, MAX_OUTCOMES, OUTCOME_KEEP_MS, formatCode, normalizeCode, pairingLabel } from '../dist/household-pairing.js';
import { ALICE, ANN, BOB, HOST_A, HOST_B } from './support/household-app.mjs';
import {
  ADMIN, PASSWORD, SAME_ORIGIN, adminCall, appWorld, member, mediaBrowser, openSocket, refused, setRequired, signIn, startApp,
  tokenHeader, turnOn, unlock,
} from './support/household-login.mjs';
import {
  ENDED, NOT_FOUND, PAIRINGS, PAIR_PAGE, TV, TIZEN_AGENT, approve, approved, claim, create, devices, look, newPairing,
  outcome, pairTv, pairingApp, testClock,
} from './support/household-pairing.mjs';

const HANDLE_LIKE = `jpp_${'A'.repeat(43)}`;
const ORIGIN_A = `https://${HOST_A}`;

/** A store with just what TV pairing reads: households that require sign-in, sessions by secret, and an unlock's record. */
function fakeStore(householdIds) {
  const logins = Object.fromEntries(householdIds.map((id) => [id, { required: true, password: { hash: 'hash-1' }, sessions: {} }]));
  const generations = new Map();
  const sessions = new Map();
  return {
    logins,
    generations,
    sessions,
    householdLogin: (id) => logins[id],
    loginGeneration: (id) => generations.get(id) ?? 'generation-1',
    loginUnavailable: () => false,
    loginSession: (householdId, origin, hash) => sessions.get(`${householdId} ${origin} ${hash}`),
    addSession(householdId, origin, secret, id) { sessions.set(`${householdId} ${origin} ${secretHash(secret)}`, { id, session: {} }); },
  };
}

function pairingOn(store, { now } = {}) {
  const clock = now ?? testClock();
  return { pairing: new HouseholdPairing({ store, tvOn: () => true, now: clock.read }), clock };
}

const start = (pairing, householdId, origin = ORIGIN_A) => pairing.begin(householdId, origin);

describe('TV pairing: its parts', () => {
  it('makes codes of eight letters from twenty consonants, shown XXXX-XXXX, and reads them in any case, with or without the hyphen', () => {
    assert.equal(CODE_ALPHABET, 'BCDFGHJKLMNPQRSTVWXZ');
    const store = fakeStore(['grove']);
    const { pairing } = pairingOn(store);
    const seen = new Set();
    for (let index = 0; index < 5; index += 1) {
      const created = pairing.create(start(pairing, 'grove'), { network: `192.0.2.${index}`, userAgent: undefined });
      assert.equal(created.status, 'created');
      assert.match(created.code, /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
      assert.match(created.pairing, /^jpp_[A-Za-z0-9_-]{43}$/);
      seen.add(created.code);
    }
    assert.equal(seen.size, 5, 'live codes are distinct');
    assert.equal(normalizeCode('bcdf-ghjk'), 'BCDFGHJK');
    assert.equal(normalizeCode('BCDFGHJK'), 'BCDFGHJK');
    assert.equal(normalizeCode('B-C-D-F-G-H-J-K'), 'BCDFGHJK');
    for (const wrong of ['BCDFGHJ', 'BCDFGHJKL', 'ABCDEFGH', 'BCDF GHJK', 'BCDFGHJ1', '']) assert.equal(normalizeCode(wrong), undefined, wrong);
    assert.equal(formatCode('BCDFGHJK'), 'BCDF-GHJK');
  });

  it('labels a paired device "TV", or the TV the server recognises, from its User-Agent alone', () => {
    assert.equal(pairingLabel(TIZEN_AGENT), 'Samsung TV');
    assert.equal(pairingLabel('Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 Chrome/79 Safari/537.36 WebAppManager'), 'LG TV');
    assert.equal(pairingLabel('Mozilla/5.0 (X11; Linux x86_64) Chrome/120'), 'TV');
    assert.equal(pairingLabel(undefined), 'TV');
  });

  it('recognises a pairing handle in a URL, as sent or percent-encoded up to three times, like a device secret', () => {
    assert.equal(secretInTarget(`/x?h=${HANDLE_LIKE}`), true);
    assert.equal(secretInTarget(`/x/${HANDLE_LIKE.replace('jpp_', '%6App_')}`), true);
    assert.equal(secretInTarget(`/x?h=${HANDLE_LIKE.replace('j', '%25256A')}`), true);
    assert.equal(secretInTarget(`/x?h=jpp_${'A'.repeat(42)}`), false, 'too short to be one');
  });

  it('creates at most 10 per network in 5 minutes, 5 live per network, 20 live per household and 200 in all, purging expired ones first and never evicting a live one', () => {
    const households = Array.from({ length: 12 }, (_, index) => `house${index}`);
    const store = fakeStore(households);
    const { pairing, clock } = pairingOn(store);
    const make = (householdId, network) => pairing.create(start(pairing, householdId), { network, userAgent: undefined });
    // 5 live from one network; the 6th waits for the oldest to expire.
    for (let index = 0; index < 5; index += 1) assert.equal(make('house0', 'net-a').status, 'created');
    const sixth = make('house0', 'net-a');
    assert.equal(sixth.status, 'limited');
    assert.ok(sixth.retryAfterSeconds > 590 && sixth.retryAfterSeconds <= 600, String(sixth.retryAfterSeconds));
    // Expired, they are purged first: the network may create again, up to 10 in its window.
    clock.advance(10 * 60 * 1000);
    assert.equal(pairing.size, 5, 'not purged until something asks');
    for (let index = 0; index < 5; index += 1) assert.equal(make('house0', 'net-b').status, 'created');
    pairing.end(['house0']);
    for (let index = 0; index < 5; index += 1) assert.equal(make('house1', 'net-b').status, 'created');
    pairing.end(['house1']);
    const eleventh = make('house1', 'net-b');
    assert.equal(eleventh.status, 'limited', '10 created in its window, none live');
    assert.ok(eleventh.retryAfterSeconds > 290 && eleventh.retryAfterSeconds <= 300);
    // 20 live per household, from four networks; the 21st is refused whichever network asks.
    clock.advance(5 * 60 * 1000 + 1);
    for (let index = 0; index < 20; index += 1) assert.equal(make('house2', `net-h${Math.floor(index / 5)}`).status, 'created');
    assert.equal(make('house2', 'net-h9').status, 'limited');
    // 200 in all: ten households of 20; then even a household with none live, from a new network, waits.
    for (let house = 3; house < 12; house += 1) {
      for (let index = 0; index < 20; index += 1) assert.equal(make(households[house], `net-${house}-${Math.floor(index / 5)}`).status, 'created');
    }
    assert.equal(pairing.size, 200);
    const overflow = make('house0', 'net-z');
    assert.equal(overflow.status, 'limited', 'no live pairing is evicted for a new one');
    assert.equal(pairing.size, 200);
  });

  it('counts misses of look and approve in one bucket per approving session: 10 in 5 minutes', () => {
    const store = fakeStore(['grove']);
    const { pairing, clock } = pairingOn(store);
    store.addSession('grove', ORIGIN_A, 'secret-one', 'session-one');
    store.addSession('grove', ORIGIN_A, 'secret-two', 'session-two');
    const created = pairing.create(start(pairing, 'grove'), { network: 'net', userAgent: undefined });
    const ask = (operation, secret, code) => pairing[operation]({ householdId: 'grove', origin: ORIGIN_A, cookies: [secret], code });
    for (let index = 0; index < 5; index += 1) assert.equal(ask('look', 'secret-one', 'BBBB-BBBB').status, 'missing');
    for (let index = 0; index < 5; index += 1) assert.equal(ask('approve', 'secret-one', 'BBBB-BBBB').status, 'missing');
    const limited = ask('approve', 'secret-one', created.code);
    assert.equal(limited.status, 'limited', 'even a live code, once the bucket is full');
    assert.equal(ask('look', 'secret-one', created.code).status, 'limited');
    assert.equal(ask('look', 'secret-two', created.code).status, 'found', 'another session has its own bucket');
    assert.equal(ask('look', 'secret-one', created.code).status, 'limited', 'a hit elsewhere empties nothing');
    clock.advance(5 * 60 * 1000 + 1);
    assert.equal(ask('approve', 'secret-one', created.code).status, 'approved');
    assert.equal(ask('look', 'unknown-secret', created.code).status, 'signed_out', 'no session, nothing counted or decided');
  });

  it('takes an approved pairing out of both indexes at its claim, and makes a claim wait the interval', () => {
    const store = fakeStore(['grove']);
    const { pairing, clock } = pairingOn(store);
    store.addSession('grove', ORIGIN_A, 'secret-one', 'session-one');
    const created = pairing.create(start(pairing, 'grove'), { network: 'net', userAgent: TIZEN_AGENT });
    const poll = () => pairing.claim({ householdId: 'grove', origin: ORIGIN_A, handle: created.pairing });
    assert.deepEqual(poll(), { status: 'too_fast', retryAfterSeconds: 5 }, 'the first claim comes an interval after the code');
    clock.advance(4000);
    assert.deepEqual(poll(), { status: 'waiting' }, 'a second of jitter is allowed');
    clock.advance(1000);
    assert.equal(poll().status, 'too_fast');
    assert.equal(pairing.approve({ householdId: 'grove', origin: ORIGIN_A, cookies: ['secret-one'], code: created.code }).status, 'approved');
    clock.advance(5000);
    const taken = poll();
    assert.equal(taken.status, 'approved');
    assert.equal(taken.ticket.label, 'Samsung TV');
    assert.equal(pairing.size, 0, 'out of both indexes');
    clock.advance(5000);
    assert.deepEqual(poll(), { status: 'ended' });
    assert.equal(pairing.look({ householdId: 'grove', origin: ORIGIN_A, cookies: ['secret-one'], code: created.code }).status, 'missing');
    assert.equal(pairing.ticketLive(taken.ticket), true);
    pairing.end(['grove']);
    assert.equal(pairing.ticketLive(taken.ticket), false, 'an ending reaches a claim being saved');
  });

  it('ends an approved code its TV does not claim within 30 s of the approval (never past its 10 minutes), and says so as its outcome', () => {
    const store = fakeStore(['grove']);
    const { pairing, clock } = pairingOn(store);
    store.addSession('grove', ORIGIN_A, 'secret-one', 'session-one');
    const ask = (code) => pairing.outcome({ householdId: 'grove', origin: ORIGIN_A, cookies: ['secret-one'], code });
    for (const [wait, claimed] of [[CLAIM_WINDOW_MS - 1, true], [CLAIM_WINDOW_MS, false]]) {
      const created = pairing.create(start(pairing, 'grove'), { network: `net-${wait}`, userAgent: TIZEN_AGENT });
      clock.advance(5000);
      assert.equal(pairing.approve({ householdId: 'grove', origin: ORIGIN_A, cookies: ['secret-one'], code: created.code }).status, 'approved');
      assert.deepEqual(ask(created.code), { status: 'outcome', outcome: 'waiting' });
      clock.advance(wait - 1);
      assert.deepEqual(ask(created.code), { status: 'outcome', outcome: 'waiting' }, 'just before the edge');
      clock.advance(1);
      const taken = pairing.claim({ householdId: 'grove', origin: ORIGIN_A, handle: created.pairing });
      assert.equal(taken.status, claimed ? 'approved' : 'ended', `claimed ${wait} ms after the approval`);
      if (claimed) {
        assert.deepEqual(ask(created.code), { status: 'outcome', outcome: 'waiting' }, 'claimed, its session being saved');
        pairing.settle(taken.ticket, true);
        assert.deepEqual(ask(created.code), { status: 'outcome', outcome: 'paired' });
        pairing.settle(taken.ticket, false);
        assert.deepEqual(ask(created.code), { status: 'outcome', outcome: 'paired' }, 'settled once');
      } else {
        assert.deepEqual(ask(created.code), { status: 'outcome', outcome: 'failed' });
      }
    }
    // Approved 10 s before the code's own end: it ends then, not 30 s later.
    const late = pairing.create(start(pairing, 'grove'), { network: 'net-late', userAgent: TIZEN_AGENT });
    clock.advance(10 * 60 * 1000 - 10_000);
    pairing.approve({ householdId: 'grove', origin: ORIGIN_A, cookies: ['secret-one'], code: late.code });
    clock.advance(10_000);
    assert.deepEqual(ask(late.code), { status: 'outcome', outcome: 'failed' });
    assert.equal(pairing.claim({ householdId: 'grove', origin: ORIGIN_A, handle: late.pairing }).status, 'ended');
  });

  it('gives an outcome only to the session that approved the code, on its address, while pairing is available, for 15 minutes', () => {
    const store = fakeStore(['grove', 'mill']);
    const { pairing, clock } = pairingOn(store);
    store.addSession('grove', ORIGIN_A, 'secret-one', 'session-one');
    store.addSession('grove', ORIGIN_A, 'secret-two', 'session-two');
    store.addSession('mill', ORIGIN_A, 'secret-one', 'session-mill');
    store.addSession('grove', 'https://alias.example.net', 'secret-one', 'session-one');
    const created = pairing.create(start(pairing, 'grove'), { network: 'net', userAgent: TIZEN_AGENT });
    pairing.approve({ householdId: 'grove', origin: ORIGIN_A, cookies: ['secret-one'], code: created.code });
    const ask = (input) => pairing.outcome({ householdId: 'grove', origin: ORIGIN_A, cookies: ['secret-one'], code: created.code, ...input }).status;
    assert.equal(ask({}), 'outcome');
    assert.equal(ask({ code: created.code.toLowerCase().replace('-', '') }), 'outcome', 'in any spelling');
    for (const [name, input] of [
      ['another session', { cookies: ['secret-two'] }],
      ['no session', { cookies: [] }],
      ['two sessions', { cookies: ['secret-one', 'secret-two'] }],
      ['another household', { householdId: 'mill' }],
      ['another address', { origin: 'https://alias.example.net' }],
      ['another code', { code: 'BBBB-BBBB' }],
      ['not a code', { code: 'nonsense' }],
    ]) assert.equal(ask(input), 'missing', name);
    // Household sign-in off (which also ends its sessions): nothing to say. The TV switch off ends no session: its
    // approver is still told (failed, as it can no longer be claimed).
    store.logins.grove.required = false;
    assert.equal(ask({}), 'missing');
    store.logins.grove.required = true;
    let tvOn = true;
    const switched = new HouseholdPairing({ store, tvOn: () => tvOn, now: clock.read });
    const offCode = switched.create(start(switched, 'grove'), { network: 'net-off', userAgent: TIZEN_AGENT });
    switched.approve({ householdId: 'grove', origin: ORIGIN_A, cookies: ['secret-one'], code: offCode.code });
    const askOff = (cookies) => switched.outcome({ householdId: 'grove', origin: ORIGIN_A, cookies, code: offCode.code });
    assert.deepEqual(askOff(['secret-one']), { status: 'outcome', outcome: 'waiting' });
    assert.equal(switched.keepsOutcome('grove', ORIGIN_A), true);
    assert.equal(switched.keepsOutcome('mill', ORIGIN_A), false);
    tvOn = false;
    assert.deepEqual(askOff(['secret-one']), { status: 'outcome', outcome: 'failed' }, 'failed at once, not after 30 s');
    assert.deepEqual(askOff(['secret-two']), { status: 'missing' });
    clock.advance(OUTCOME_KEEP_MS - 1);
    assert.equal(ask({}), 'outcome');
    clock.advance(1);
    assert.equal(ask({}), 'missing', 'kept 15 minutes');
    assert.equal(pairing.outcomes, 1, 'dropped at the next change, not by a read');
    pairing.create(start(pairing, 'grove'), { network: 'net-2', userAgent: TIZEN_AGENT });
    assert.equal(pairing.outcomes, 0);
  });

  it('fails a waiting or claimed outcome when its household ends or its TV switch goes off, and keeps a paired one', () => {
    const store = fakeStore(['grove']);
    const { pairing, clock } = pairingOn(store);
    store.addSession('grove', ORIGIN_A, 'secret-one', 'session-one');
    const approvedCode = () => {
      const created = pairing.create(start(pairing, 'grove'), { network: `net-${clock.now}`, userAgent: TIZEN_AGENT });
      pairing.approve({ householdId: 'grove', origin: ORIGIN_A, cookies: ['secret-one'], code: created.code });
      return created;
    };
    const ask = (code) => pairing.outcome({ householdId: 'grove', origin: ORIGIN_A, cookies: ['secret-one'], code }).outcome;
    const paired = approvedCode();
    clock.advance(5000);
    const pairedTicket = pairing.claim({ householdId: 'grove', origin: ORIGIN_A, handle: paired.pairing }).ticket;
    pairing.settle(pairedTicket, true);
    const saving = approvedCode();
    clock.advance(5000);
    const savingTicket = pairing.claim({ householdId: 'grove', origin: ORIGIN_A, handle: saving.pairing }).ticket;
    const waiting = approvedCode();
    pairing.end(['grove']);
    assert.deepEqual([ask(paired.code), ask(saving.code), ask(waiting.code)], ['paired', 'failed', 'failed']);
    pairing.settle(savingTicket, true);
    assert.equal(ask(saving.code), 'failed', 'a claim that can no longer be published stays failed');
  });

  it('keeps at most 1000 outcomes, forgetting the oldest first', () => {
    const households = Array.from({ length: 10 }, (_, index) => `house${index}`);
    const store = fakeStore(households);
    const { pairing, clock } = pairingOn(store);
    for (const id of households) store.addSession(id, ORIGIN_A, `secret-${id}`, `session-${id}`);
    let first;
    let last;
    let made = 0;
    for (let round = 0; made < MAX_OUTCOMES + 200; round += 1) {
      for (const id of households) {
        for (let index = 0; index < 20; index += 1) {
          const created = pairing.create(start(pairing, id), { network: `net-${round}-${id}-${Math.floor(index / 5)}`, userAgent: TIZEN_AGENT });
          assert.equal(created.status, 'created', created.status);
          pairing.approve({ householdId: id, origin: ORIGIN_A, cookies: [`secret-${id}`], code: created.code });
          last = { id, code: created.code };
          first ??= last;
          made += 1;
        }
      }
      clock.advance(CLAIM_WINDOW_MS);
    }
    assert.equal(pairing.outcomes, MAX_OUTCOMES);
    const ask = ({ id, code }) => pairing.outcome({ householdId: id, origin: ORIGIN_A, cookies: [`secret-${id}`], code }).status;
    assert.deepEqual([ask(first), ask(last)], ['missing', 'outcome']);
  });

  it('holds a token only for a household that used pairing since its last ending, and never revives what was bound to an ended one', () => {
    const store = fakeStore(['grove', 'mill']);
    const { pairing, clock } = pairingOn(store);
    for (let index = 0; index < 1000; index += 1) pairing.end([`house${index}`, 'grove', 'mill']);
    assert.equal(pairing.tokens, 0, 'endings without pairing leave nothing');
    assert.equal(pairing.claim({ householdId: 'grove', origin: ORIGIN_A, handle: HANDLE_LIKE }).status, 'ended');
    assert.equal(pairing.tokens, 0, 'a check never makes a token');
    const held = start(pairing, 'grove');
    const created = pairing.create(start(pairing, 'grove'), { network: 'net', userAgent: TIZEN_AGENT });
    store.addSession('grove', ORIGIN_A, 'secret-one', 'session-one');
    assert.equal(pairing.approve({ householdId: 'grove', origin: ORIGIN_A, cookies: ['secret-one'], code: created.code }).status, 'approved');
    clock.advance(5000);
    const { ticket } = pairing.claim({ householdId: 'grove', origin: ORIGIN_A, handle: created.pairing });
    assert.equal(pairing.tokens, 1, 'one per household, however many starts');
    // Off and on again: what was bound before the ending never holds again, though a new start makes a new token.
    pairing.end(['grove']);
    assert.equal(pairing.tokens, 0);
    const fresh = start(pairing, 'grove');
    assert.equal(pairing.tokens, 1);
    assert.equal(pairing.ticketLive(ticket), false, 'a ticket of the ended token');
    assert.deepEqual(pairing.create(held, { network: 'net', userAgent: TIZEN_AGENT }), { status: 'changed' }, 'a start of the ended token');
    assert.equal(pairing.create(fresh, { network: 'net', userAgent: TIZEN_AGENT }).status, 'created');
    pairing.end(['grove']);
    assert.deepEqual([pairing.tokens, pairing.size], [0, 0]);
  });
});

describe('TV pairing: on a household address', { timeout: 60_000 }, () => {
  it('pairs a TV: a code, the page looks it up and approves it, and the TV claims an ordinary device session once', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    const created = await create(app);
    assert.equal(created.status, 201, created.text);
    const pairing = created.json();
    assert.deepEqual(Object.keys(pairing).sort(), ['address', 'code', 'expiresIn', 'interval', 'pairing']);
    assert.equal(pairing.address, ORIGIN_A);
    assert.equal(pairing.expiresIn, 600);
    assert.equal(pairing.interval, 5);
    assert.equal(created.headers['cache-control'], 'no-store');
    // The TV polls: waiting, then too fast (the code stays), then waiting again.
    app.clock.advance(5000);
    assert.deepEqual((await claim(app, pairing.pairing)).json(), { status: 'waiting' });
    const fast = await claim(app, pairing.pairing);
    assert.equal(fast.status, 429);
    assert.equal(fast.headers['retry-after'], '5');
    assert.deepEqual(fast.json(), { error: 'too_fast', retryAfterSeconds: 5 });
    // The page shows it, in any spelling; looking decides nothing.
    const shown = await look(app, cookie, pairing.code.toLowerCase().replace('-', ''));
    assert.equal(shown.status, 200, shown.text);
    assert.equal(shown.json().label, 'Samsung TV');
    assert.ok(Number.isFinite(Date.parse(shown.json().createdAt)));
    app.clock.advance(5000);
    assert.deepEqual((await claim(app, pairing.pairing)).json(), { status: 'waiting' }, 'still waiting after a look');
    assert.deepEqual((await approve(app, cookie, pairing.code)).json(), { status: 'approved' });
    assert.equal((await approve(app, cookie, pairing.code)).status, 404, 'approved once');
    app.clock.advance(5000);
    const claimed = await claim(app, pairing.pairing);
    assert.equal(claimed.status, 200, claimed.text);
    const body = claimed.json();
    assert.equal(body.status, 'paired');
    assert.match(body.deviceSecret, /^jpd_[A-Za-z0-9_-]{43}$/);
    assert.deepEqual({ ...body.device, createdAt: undefined }, { label: 'Samsung TV', carrier: 'device', createdAt: undefined });
    app.clock.advance(5000);
    const again = await claim(app, pairing.pairing);
    assert.deepEqual([again.status, again.json()], [410, ENDED], 'no replay');
    // An ordinary device session: listed for the administrator, and unlocked by its secret.
    const listed = await devices(app);
    assert.deepEqual(listed.map((device) => [device.label, device.carrier, device.origin]).sort(), [['Samsung TV', 'device', ORIGIN_A], ['Web browser', 'cookie', ORIGIN_A]]);
    const status = await member(app, 'GET', '/jellypass/household/v1/status', { headers: { 'X-JellyPass-Device': body.deviceSecret } });
    assert.equal(status.json().unlocked, true);
    assert.equal(status.json().device.label, 'Samsung TV');
    assert.equal(status.json().pairing, true);
  });

  it('tells the approving browser what came of its code: waiting, then paired once the TV has its session', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    const pairing = await newPairing(app);
    app.clock.advance(5000);
    assert.deepEqual((await outcome(app, cookie, pairing.code)).json(), NOT_FOUND, 'not approved: nothing to say');
    assert.equal((await approve(app, cookie, pairing.code)).status, 200);
    const waiting = await outcome(app, cookie, pairing.code);
    assert.deepEqual([waiting.status, waiting.json(), waiting.headers['cache-control']], [200, { outcome: 'waiting' }, 'no-store']);
    assert.equal((await claim(app, pairing.pairing)).json().status, 'paired');
    assert.deepEqual((await outcome(app, cookie, pairing.code.toLowerCase())).json(), { outcome: 'paired' });
    // Cross-origin: refused before its body, as look and approve.
    const cross = await outcome(app, cookie, pairing.code, { headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(cross.status, 403);
  });

  it('says failed when the TV never claims (Back pressed on the TV, or the TV off or offline): 30 s after the approval, and the code is ended', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    const pairing = await newPairing(app);
    app.clock.advance(5000);
    assert.deepEqual((await claim(app, pairing.pairing)).json(), { status: 'waiting' });
    // Back on the TV: it asks no more. The code is approved all the same.
    assert.equal((await approve(app, cookie, pairing.code)).status, 200);
    app.clock.advance(CLAIM_WINDOW_MS - 1);
    assert.deepEqual((await outcome(app, cookie, pairing.code)).json(), { outcome: 'waiting' });
    app.clock.advance(1);
    assert.deepEqual((await outcome(app, cookie, pairing.code)).json(), { outcome: 'failed' });
    assert.deepEqual((await claim(app, pairing.pairing)).json(), ENDED, 'a TV that comes back later gets the code ended');
    assert.deepEqual((await outcome(app, cookie, pairing.code)).json(), { outcome: 'failed' });
    assert.deepEqual((await devices(app)).map((device) => device.label), ['Web browser'], 'nothing paired');
    // A new code from the same browser, without the password again.
    const next = await newPairing(app);
    assert.equal((await approve(app, cookie, next.code)).status, 200);
    app.clock.advance(5000);
    assert.equal((await claim(app, next.pairing)).json().status, 'paired');
    assert.deepEqual((await outcome(app, cookie, next.code)).json(), { outcome: 'paired' });
  });

  it('pairs a claim at 29.999 s after the approval, and ends one at 30 s, with outcomes to match', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    for (const [wait, expected] of [[CLAIM_WINDOW_MS - 1, 'paired'], [CLAIM_WINDOW_MS, 'failed']]) {
      const pairing = await newPairing(app);
      assert.equal((await approve(app, cookie, pairing.code)).status, 200);
      app.clock.advance(wait);
      const claimed = await claim(app, pairing.pairing);
      assert.equal(claimed.status, expected === 'paired' ? 200 : 410, `${wait}: ${claimed.text}`);
      assert.deepEqual((await outcome(app, cookie, pairing.code)).json(), { outcome: expected }, String(wait));
    }
  });

  it('after the TV switch is turned off, still tells the approving browser its outcome; everyone else gets the 404 of a household without pairing', async (t) => {
    const app = await pairingApp(t, { tvHouseholds: ['grove', 'mill'] });
    const { cookie } = await unlock(app);
    const other = await unlock(app);
    const paired = await pairTv(app, cookie);
    const waiting = await newPairing(app);
    assert.equal((await approve(app, cookie, waiting.code)).status, 200);
    assert.deepEqual((await outcome(app, cookie, waiting.code)).json(), { outcome: 'waiting' });
    // What a household without pairing answers on that route, before the switch: the request every check below compares with.
    const plain = async (headers, body = { code: waiting.code }, host = HOST_B) => {
      const answer = await member(app, 'POST', `${PAIRINGS}/outcome`, { host, headers: { ...SAME_ORIGIN, ...headers }, body });
      return [answer.status, answer.text];
    };
    const without = await plain({ Cookie: cookie });
    assert.deepEqual(without, [404, JSON.stringify({ error: 'not_found' })]);
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/features', { tvAddonEnabled: false })).status, 200);
    // The approving browser (still signed in: the switch ends no session) is told what happened.
    assert.deepEqual((await outcome(app, cookie, waiting.code)).json(), { outcome: 'failed' }, 'it can no longer be claimed');
    assert.deepEqual((await outcome(app, cookie, paired.pairing.code.toLowerCase())).json(), { outcome: 'paired' });
    assert.deepEqual((await claim(app, waiting.pairing)).status, 404, 'claims answer as without pairing');
    // Everyone and everything else: exactly the answer of a household without pairing.
    const grove = async (headers, body = { code: waiting.code }) => {
      const answer = await member(app, 'POST', `${PAIRINGS}/outcome`, { headers: { ...SAME_ORIGIN, ...headers }, body });
      return [answer.status, answer.text];
    };
    for (const [name, headers, body] of [
      ['another browser', { Cookie: other.cookie }],
      ['no cookie', {}],
      ['two cookies', { Cookie: `${cookie}; ${other.cookie}` }],
      ['another code', { Cookie: cookie }, { code: 'BBBB-BBBB' }],
      ['a malformed body', { Cookie: cookie }, { code: 7 }],
      ['another field', { Cookie: cookie }, { code: waiting.code, more: 1 }],
      ['cross-origin', { Cookie: cookie, Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }],
    ]) assert.deepEqual(await grove(headers, body), without, name);
    const wrongType = await member(app, 'POST', `${PAIRINGS}/outcome`, { headers: { ...SAME_ORIGIN, Cookie: cookie, 'Content-Type': 'text/plain' }, body: { code: waiting.code } });
    assert.equal(wrongType.status, 415, 'as before: the type is checked first');
    assert.deepEqual(await plain({ Cookie: cookie }), without, 'the household without pairing: unchanged');
    // Turning household sign-in off ends every device session, the approving browser's too: then the same 404 (the page
    // says it couldn't confirm).
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/household-login', { required: false })).status, 200);
    assert.deepEqual(await grove({ Cookie: cookie }), without);
  });

  it('gives everyone else the one 404: another browser of the household, another household, another address, and a restart', async (t) => {
    const app = await pairingApp(t, { addresses: { grove: { origin: 'https://grove.example.net', aliases: ['https://alias.example.net'] } }, tvHouseholds: ['grove', 'mill'] });
    await turnOn(app, 'mill');
    const { cookie } = await unlock(app);
    const other = await unlock(app);
    const pairing = await newPairing(app);
    assert.equal((await approve(app, cookie, pairing.code)).status, 200);
    const answers = [];
    const miss = async (name, answered) => {
      const answer = await answered;
      assert.equal(answer.status, 404, `${name}: ${answer.text}`);
      answers.push(answer.text);
    };
    await miss('another browser of the household', outcome(app, other.cookie, pairing.code));
    await miss('no cookie', member(app, 'POST', `${PAIRINGS}/outcome`, { headers: SAME_ORIGIN, body: { code: pairing.code } }));
    await miss('another code', outcome(app, cookie, 'BBBB-BBBB'));
    const millBrowser = await unlock(app, { host: HOST_B });
    await miss('another household', outcome(app, millBrowser.cookie, pairing.code, { host: HOST_B }));
    const aliasBrowser = await unlock(app, { host: 'alias.example.net' });
    await miss('another address', outcome(app, aliasBrowser.cookie, pairing.code, { host: 'alias.example.net' }));
    assert.equal(new Set(answers).size, 1, 'one answer');
    assert.equal(answers[0], JSON.stringify(NOT_FOUND));
    assert.deepEqual((await outcome(app, cookie, pairing.code)).json(), { outcome: 'waiting' }, 'the approver still has it');
    // Nothing of an outcome survives a restart: the page then says it could not confirm.
    const restarted = await pairingApp(t, { stateFile: JSON.parse(await readFile(app.stateFile, 'utf8')), households: [], tvHouseholds: null, jellyfin: app.jellyfin, on: false });
    await miss('after a restart', outcome(restarted, cookie, pairing.code));
  });

  it('lets the paired TV list profiles and sign one in through the membership check, and the administrator sign it out', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    const { secret } = await pairTv(app, cookie);
    const device = { 'X-JellyPass-Device': secret };
    const listed = await member(app, 'GET', '/Users/Public', { headers: device });
    assert.deepEqual(listed.json().map((user) => user.Id).sort(), [ALICE, ANN].sort());
    assert.equal((await member(app, 'GET', '/Users/Public')).json().length, 0, 'nobody without it');
    const { answer, token } = await signIn(app, 'Alice', 'alice-pass', { headers: device });
    assert.equal(answer.status, 200, answer.text);
    assert.equal((await member(app, 'GET', '/Users/Me', { headers: tokenHeader(token) })).status, 200);
    // Bob is mill's: refused on grove's address, paired device or not.
    const bob = await signIn(app, 'Bob', 'bob-pass', { headers: device });
    assert.notEqual(bob.answer.status, 200, bob.answer.text);
    // The administrator signs the TV out: its secret and its profile's token stop working at once.
    const tv = (await devices(app)).find((entry) => entry.label === 'Samsung TV');
    assert.equal((await adminCall(app, 'DELETE', `/v1/groups/grove/household-login/devices/${tv.id}`)).status, 200);
    refused(await member(app, 'GET', '/Users/Me', { headers: tokenHeader(token) }), 'its profile token');
    assert.equal((await member(app, 'GET', '/jellypass/household/v1/status', { headers: device })).json().unlocked, false);
    assert.deepEqual((await member(app, 'GET', '/Users/Public', { headers: device })).json(), []);
  });

  it('keeps Kids mode on a paired TV bound to it: only its kids profiles are listed and signed in', async (t) => {
    const KIDS_TV = 'kids-tv-0000-example';
    const tvHeader = (token) => mediaBrowser({ Client: 'Jellyfin Tizen', Device: 'Living room TV', DeviceId: KIDS_TV, Version: '10.11.0', ...(token ? { Token: token } : {}) });
    const state = Object.assign(appWorld(), { webPage: {} });
    state.devices = [{ Id: KIDS_TV, Name: 'Living room TV', AppName: 'Jellyfin Tizen', AppVersion: '10.11.0', LastUserId: ALICE, LastUserName: 'Alice', DateLastActivity: '2026-12-10T19:00:00.0000000Z' }];
    const app = await pairingApp(t, { state, kids: true, on: false });
    const seen = await member(app, 'POST', '/Users/AuthenticateByName', { headers: { Authorization: tvHeader() }, body: { Username: 'Alice', Pw: 'alice-pass' } });
    assert.equal(seen.status, 200, seen.text);
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/kids', { profileIds: [ANN] })).status, 200);
    const recent = (await adminCall(app, 'GET', '/v1/groups/grove/kids/recent-devices')).json().devices.find((entry) => entry.deviceName === 'Living room TV');
    assert.equal((await adminCall(app, 'POST', '/v1/groups/grove/kids/devices', { recentDevice: recent.key, label: 'Kids TV' })).status, 200);
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/kids', { enabled: true })).status, 200);
    await turnOn(app);
    const { cookie } = await unlock(app);
    const { secret } = await pairTv(app, cookie);
    const device = { 'X-JellyPass-Device': secret, Authorization: tvHeader() };
    assert.deepEqual((await member(app, 'GET', '/Users/Public', { headers: device })).json().map((user) => user.Id), [ANN]);
    const alice = await member(app, 'POST', '/Users/AuthenticateByName', { headers: device, body: { Username: 'Alice', Pw: 'alice-pass' } });
    assert.notEqual(alice.status, 200, 'a grown-up is not signed in on the bound TV');
    const ann = await member(app, 'POST', '/Users/AuthenticateByName', { headers: device, body: { Username: 'Ann', Pw: '' } });
    assert.equal(ann.status, 200, ann.text);
  });

  it('gives one answer for every code that cannot be approved: unknown, malformed, expired, used, another household\'s or another address\'s', async (t) => {
    const app = await pairingApp(t, { addresses: { grove: { origin: 'https://grove.example.net', aliases: ['https://alias.example.net'] } }, tvHouseholds: ['grove', 'mill'] });
    await turnOn(app, 'mill');
    const { cookie } = await unlock(app);
    const unknown = await look(app, cookie, 'BBBB-BBBB');
    assert.deepEqual([unknown.status, unknown.json()], [404, NOT_FOUND]);
    const answers = [unknown.text];
    const ask = async (code) => {
      const looked = await look(app, cookie, code);
      const approval = await approve(app, cookie, code);
      assert.equal(looked.status, 404, looked.text);
      assert.equal(approval.status, 404, approval.text);
      answers.push(looked.text, approval.text);
    };
    await ask('not a code');
    await ask('AEIO-UAEI');
    // Another household's code (mill requires sign-in, its TV add-on is on).
    const mill = await newPairing(app, { host: HOST_B });
    await ask(mill.code);
    // Created on grove's alias, looked up on its legacy address: another address.
    const alias = await newPairing(app, { host: 'alias.example.net' });
    assert.equal(alias.address, 'https://alias.example.net');
    await ask(alias.code);
    // The alias's own code works on the alias, from a browser signed in there.
    const aliasBrowser = await unlock(app, { host: 'alias.example.net' });
    assert.equal((await look(app, aliasBrowser.cookie, alias.code, { host: 'alias.example.net' })).status, 200);
    // Expired.
    const old = await newPairing(app);
    app.clock.advance(10 * 60 * 1000);
    await ask(old.code);
    // Used.
    const used = await approved(app, cookie);
    assert.equal((await claim(app, used.pairing)).status, 200);
    await ask(used.code);
    assert.equal(new Set(answers).size, 1, 'one answer');
    // Claims alike: unknown, another household's address, another address of the household, expired, used.
    const claims = [];
    for (const [pairingHandle, host] of [[`jpp_${'Z'.repeat(43)}`, HOST_A], ['nonsense', HOST_A], [mill.pairing, HOST_A], [alias.pairing, HOST_A], [old.pairing, HOST_A], [used.pairing, HOST_A]]) {
      app.clock.advance(5000);
      const answer = await claim(app, pairingHandle, { host });
      assert.equal(answer.status, 410, `${pairingHandle}: ${answer.text}`);
      claims.push(answer.text);
    }
    assert.deepEqual(new Set(claims), new Set([JSON.stringify(ENDED)]));
  });

  it('counts look and approve misses in one bucket per approving browser, and the page then waits', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    const other = await unlock(app);
    const pairing = await newPairing(app);
    for (let index = 0; index < 5; index += 1) assert.equal((await look(app, cookie, 'BBBB-BBBB')).status, 404);
    for (let index = 0; index < 5; index += 1) assert.equal((await approve(app, cookie, 'CCCC-CCCC')).status, 404);
    const limited = await approve(app, cookie, pairing.code);
    assert.equal(limited.status, 429);
    assert.equal(limited.json().error, 'too_many_tries');
    assert.ok(Number(limited.headers['retry-after']) > 0 && Number(limited.headers['retry-after']) <= 300);
    assert.equal(limited.json().retryAfterSeconds, Number(limited.headers['retry-after']));
    assert.equal((await look(app, cookie, pairing.code)).status, 429);
    assert.equal((await approve(app, other.cookie, pairing.code)).status, 200, 'another browser is not held up');
  });

  it('limits creation per network behind a trusted proxy, and refuses malformed and oversized bodies', async (t) => {
    const app = await pairingApp(t, { trustedProxies: ['127.0.0.1'] });
    const from = (address) => ({ headers: { 'X-Forwarded-For': address } });
    for (let index = 0; index < 5; index += 1) assert.equal((await create(app, from('198.51.100.7'))).status, 201);
    const limited = await create(app, from('198.51.100.7'));
    assert.equal(limited.status, 429);
    assert.equal(limited.json().error, 'too_many_pairings');
    assert.equal(limited.headers['access-control-allow-origin'], 'file://', 'the TV can read the refusal');
    assert.equal(limited.headers['access-control-expose-headers'], 'Retry-After');
    assert.ok(Number(limited.headers['retry-after']) > 0);
    assert.equal((await create(app, from('198.51.100.8'))).status, 201, 'another network');
    const { cookie } = await unlock(app);
    const bodies = [
      ['create', PAIRINGS, '{"x":1}'], ['create', PAIRINGS, '[]'], ['create', PAIRINGS, '"text"'], ['create', PAIRINGS, '{'], ['create', PAIRINGS, 'null'],
      ['create', PAIRINGS, JSON.stringify({ padding: 'x'.repeat(2000) })],
      ['claim', `${PAIRINGS}/claim`, '{}'], ['claim', `${PAIRINGS}/claim`, '{"pairing":7}'], ['claim', `${PAIRINGS}/claim`, JSON.stringify({ pairing: 'x'.repeat(65) })],
      ['look', `${PAIRINGS}/look`, '{"code":["BCDF"]}'], ['look', `${PAIRINGS}/look`, JSON.stringify({ code: 'BCDF-GHJK', more: 1 })],
      ['approve', `${PAIRINGS}/approve`, JSON.stringify({ code: 'B'.repeat(65) })], ['approve', `${PAIRINGS}/approve`, ''],
    ];
    for (const [what, pathname, text] of bodies) {
      const answer = await member(app, 'POST', pathname, { headers: { ...TV, ...SAME_ORIGIN, Cookie: cookie, 'X-Forwarded-For': '198.51.100.9' }, body: text });
      assert.deepEqual([answer.status, answer.json()], [400, { error: 'invalid_request' }], `${what} ${text.slice(0, 40)}`);
    }
    const plain = await member(app, 'POST', PAIRINGS, { headers: { ...TV, 'Content-Type': 'text/plain', 'Content-Length': '2' }, body: undefined });
    assert.equal(plain.status, 415);
    for (const method of ['GET', 'DELETE']) assert.equal((await member(app, method, PAIRINGS, { headers: TV })).status, 404, method);
    assert.equal((await member(app, 'POST', `${PAIRINGS}/other`, { headers: TV, body: {} })).status, 404);
  });

  it('refuses a pairing handle in a URL on every household, on HTTP and on WebSocket upgrades, before anything else', async (t) => {
    const app = await pairingApp(t);
    for (const host of [HOST_A, HOST_B]) {
      for (const target of [`/Users/Public?pairing=${HANDLE_LIKE}`, `${PAIRINGS}/claim?pairing=${HANDLE_LIKE}`, `/web/${HANDLE_LIKE.replace('j', '%256A')}`]) {
        const answer = await member(app, 'GET', target, { host });
        assert.deepEqual([answer.status, answer.json()], [400, { error: 'device_secret_in_url' }], `${host} ${target}`);
      }
      const upgrade = await openSocket(app, `/socket?api_key=${HANDLE_LIKE}`, {}, host);
      assert.match(upgrade.answer, /^HTTP\/1\.1 400 /, host);
    }
  });

  it('answers the Samsung app\'s origins on create, claim and status only, for their own method, on error answers too, never with credentials', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    for (const origin of ['file://', 'null']) {
      const created = await create(app, { headers: { Origin: origin } });
      assert.equal(created.headers['access-control-allow-origin'], origin);
      assert.equal(created.headers['access-control-allow-credentials'], undefined);
      assert.equal(created.headers.vary, 'Origin');
      for (const [pathname, method, headers] of [[PAIRINGS, 'POST', 'content-type'], [`${PAIRINGS}/claim`, 'POST', 'Content-Type'], ['/jellypass/household/v1/status', 'GET', 'x-jellypass-device']]) {
        const preflight = await member(app, 'OPTIONS', pathname, { headers: { Origin: origin, 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': headers } });
        assert.equal(preflight.status, 204, `${pathname} ${preflight.text}`);
        assert.equal(preflight.headers['access-control-allow-origin'], origin);
        assert.equal(preflight.headers['access-control-allow-methods'], method);
        assert.equal(preflight.headers['access-control-allow-credentials'], undefined);
        assert.equal(preflight.headers['cache-control'], 'no-store');
        for (const [wrongMethod, wrongHeaders] of [[method === 'GET' ? 'POST' : 'GET', headers], [method, `${headers}, authorization`], [method, 'cookie']]) {
          const refusedPreflight = await member(app, 'OPTIONS', pathname, { headers: { Origin: origin, 'Access-Control-Request-Method': wrongMethod, 'Access-Control-Request-Headers': wrongHeaders } });
          assert.equal(refusedPreflight.headers['access-control-allow-origin'], undefined, `${pathname} ${wrongMethod} ${wrongHeaders}`);
        }
      }
    }
    // Error answers carry it too: a claim of nothing, a malformed body, the wrong media type.
    for (const answer of [
      await claim(app, `jpp_${'Q'.repeat(43)}`),
      await member(app, 'POST', `${PAIRINGS}/claim`, { headers: TV, body: '{' }),
      await member(app, 'POST', PAIRINGS, { headers: { ...TV, 'Content-Type': 'text/plain', 'Content-Length': '2' } }),
    ]) {
      assert.ok(answer.status >= 400, answer.text);
      assert.equal(answer.headers['access-control-allow-origin'], 'file://', answer.text);
      assert.equal(answer.headers['cache-control'], 'no-store');
    }
    // Any other origin gets none; the status from another origin reads the device header, never a cookie.
    const evil = await create(app, { headers: { Origin: 'https://evil.example' } });
    assert.equal(evil.headers['access-control-allow-origin'], undefined);
    const crossStatus = await member(app, 'GET', '/jellypass/household/v1/status', { headers: { Origin: 'file://', Cookie: cookie } });
    assert.equal(crossStatus.headers['access-control-allow-origin'], 'file://');
    assert.equal(crossStatus.json().unlocked, false, 'no cookie authority across origins');
    assert.equal((await member(app, 'GET', '/jellypass/household/v1/status', { headers: { 'Sec-Fetch-Site': 'cross-site', Cookie: cookie } })).json().unlocked, false);
    assert.equal((await member(app, 'GET', '/jellypass/household/v1/status', { headers: { ...SAME_ORIGIN, Cookie: cookie } })).json().unlocked, true);
    // Look and approve: the address's own pages only, no CORS, whatever the cookie.
    const pairing = await newPairing(app);
    for (const headers of [{ Origin: 'file://', 'Sec-Fetch-Site': 'cross-site' }, { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' }]) {
      for (const operation of [look, approve]) {
        const answer = await operation(app, cookie, pairing.code, { headers });
        assert.deepEqual([answer.status, answer.json()], [403, { error: 'cross_origin_request_refused' }], JSON.stringify(headers));
        assert.equal(answer.headers['access-control-allow-origin'], undefined);
      }
      const preflight = await member(app, 'OPTIONS', `${PAIRINGS}/approve`, { headers: { Origin: 'file://', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' } });
      assert.equal(preflight.headers['access-control-allow-origin'], undefined);
    }
    // Other household routes get none of it.
    const unlockPreflight = await member(app, 'OPTIONS', '/jellypass/household/v1/unlock', { headers: { Origin: 'file://', 'Access-Control-Request-Method': 'POST' } });
    assert.equal(unlockPreflight.headers['access-control-allow-origin'], undefined);
  });

  it('serves the approval page with the sign-in page\'s headers, and its script carries the plain words and every answer', async (t) => {
    const app = await pairingApp(t);
    const page = await member(app, 'GET', PAIR_PAGE);
    assert.equal(page.status, 200);
    assert.match(page.headers['content-type'], /^text\/html/);
    assert.match(page.headers['content-security-policy'], /default-src 'none'/);
    assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.equal(page.headers['x-frame-options'], 'DENY');
    assert.equal(page.headers['referrer-policy'], 'no-referrer');
    const signInPage = await member(app, 'GET', '/jellypass/household/');
    const security = (answer) => Object.fromEntries(Object.entries(answer.headers).filter(([name]) => !['date', 'connection', 'keep-alive', 'content-length', 'etag'].includes(name)));
    assert.deepEqual(security(page), security(signInPage), 'the sign-in page\'s headers');
    assert.match(page.text, /Approve only a code you can see on your own TV right now\./);
    assert.match(page.text, /<label for="code">/);
    assert.match(page.text, /<label for="password">/);
    for (const pathname of pairPagePaths()) assert.equal((await member(app, 'GET', pathname)).status, 200, pathname);
    for (const words of ['not waiting to be approved here', 'Too many codes', 'not available on this address', 'open that address instead', 'Waiting for your TV', 'Your TV is paired', 'Choose your profile on the TV.', 'so it isn\u2019t paired', 'couldn\u2019t be confirmed', 'no longer signed in']) {
      assert.ok(PAIR_SCRIPT.includes(words) || page.text.includes(words), words);
    }
  });

  it('answers 503 on every pairing route while the household\'s startup ending is unsaved, and status says pairing: false', async (t) => {
    const app = await pairingApp(t);
    const { cookie } = await unlock(app);
    const store = app.householdLogin.store;
    const original = store.loginUnavailable.bind(store);
    store.loginUnavailable = (householdId) => householdId === 'grove' || original(householdId);
    t.after(() => { store.loginUnavailable = original; });
    for (const [pathname, body] of [[PAIRINGS, {}], [`${PAIRINGS}/claim`, { pairing: HANDLE_LIKE }], [`${PAIRINGS}/look`, { code: 'BCDF-GHJK' }], [`${PAIRINGS}/approve`, { code: 'BCDF-GHJK' }]]) {
      const answer = await member(app, 'POST', pathname, { headers: { ...TV, ...SAME_ORIGIN, Cookie: cookie }, body });
      assert.deepEqual([answer.status, answer.json(), answer.headers['retry-after']], [503, { error: 'household_sign_in_unavailable' }, '5'], pathname);
      assert.equal(answer.headers['access-control-allow-origin'], pathname.endsWith('/look') || pathname.endsWith('/approve') ? undefined : 'file://');
    }
    assert.equal((await member(app, 'GET', '/jellypass/household/v1/status', { headers: SAME_ORIGIN })).json().pairing, false);
  });

  it('never logs a handle or a code', async (t) => {
    const logged = [];
    const originals = { log: console.log, error: console.error, warn: console.warn };
    for (const name of Object.keys(originals)) console[name] = (...parts) => logged.push(parts.join(' '));
    t.after(() => Object.assign(console, originals));
    const app = await pairingApp(t, { gateway: { logLevel: 'debug' } });
    const { cookie } = await unlock(app);
    const { pairing, secret } = await pairTv(app, cookie);
    await look(app, cookie, pairing.code);
    await outcome(app, cookie, pairing.code);
    await outcome(app, cookie, 'BBBB-BBBB');
    await claim(app, pairing.pairing);
    await member(app, 'GET', `/Users/Public?x=${pairing.pairing}`);
    const text = logged.join('\n');
    for (const value of [pairing.pairing, pairing.code, pairing.code.replace('-', ''), secret]) assert.equal(text.includes(value), false, 'logged');
  });
});

describe('TV pairing: where it is not available, as before it existed', { timeout: 60_000 }, () => {
  /** Every request a pairing client could make, from the TV's origin, the page's and none. */
  const requests = (cookie) => [
    ['POST', PAIRINGS, { ...TV }, {}],
    ['POST', `${PAIRINGS}/claim`, { ...TV }, { pairing: `jpp_${'Q'.repeat(43)}` }],
    ['POST', `${PAIRINGS}/look`, { ...SAME_ORIGIN, Cookie: cookie }, { code: 'BCDF-GHJK' }],
    ['POST', `${PAIRINGS}/approve`, { ...SAME_ORIGIN, Cookie: cookie }, { code: 'BCDF-GHJK' }],
    ['POST', `${PAIRINGS}/nothing`, { ...TV }, {}],
    ['GET', PAIR_PAGE, {}, undefined],
    ['GET', '/jellypass/household/pair.js', {}, undefined],
    ['GET', '/jellypass/household/pair.css', {}, undefined],
    ['OPTIONS', PAIRINGS, { Origin: 'file://', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' }, undefined],
    ['OPTIONS', '/jellypass/household/v1/status', { Origin: 'file://', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'x-jellypass-device' }, undefined],
  ];
  // The answers main gives every path under /jellypass/household it does not know: a GET or OPTIONS, and a JSON POST.
  const MAIN_404 = {
    status: 404,
    headers: {
      'cache-control': 'no-store', 'cdn-cache-control': 'no-store', 'cloudflare-cdn-cache-control': 'no-store', 'content-length': '21',
      'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff',
    },
    text: '{"error":"not_found"}',
  };
  const comparable = (answer) => ({
    status: answer.status,
    headers: Object.fromEntries(Object.entries(answer.headers).filter(([name]) => !['date', 'connection', 'keep-alive', 'transfer-encoding'].includes(name))),
    text: answer.text,
  });

  async function assertAsMain(app, cookie, label) {
    for (const [method, pathname, headers, body] of requests(cookie)) {
      const answer = await member(app, method, pathname, { headers, body });
      const unknown = await member(app, method, '/jellypass/household/v1/unknown-route', { headers, body });
      assert.deepEqual(comparable(answer), comparable(unknown), `${label}: ${method} ${pathname} as main's unknown path`);
      assert.deepEqual(comparable(answer), MAIN_404, `${label}: ${method} ${pathname}`);
    }
    const status = await member(app, 'GET', '/jellypass/household/v1/status', { headers: { Origin: 'file://', Cookie: cookie } });
    assert.deepEqual(Object.keys(status.json()), ['required', 'available', 'unlocked', 'device'], `${label}: status as main`);
    assert.equal(status.headers['access-control-allow-origin'], undefined, label);
    assert.equal(status.headers.vary, undefined, label);
  }

  it('with household sign-in off, the TV add-on on', async (t) => {
    const app = await pairingApp(t, { on: false });
    await assertAsMain(app, '', 'sign-in off');
    assert.deepEqual((await member(app, 'GET', '/jellypass/household/v1/status')).json(), { required: false, available: false, unlocked: false, device: null });
  });

  it('with household sign-in on, the household\'s TV switch off, and with TV_ADDON_ENABLED off', async (t) => {
    const app = await pairingApp(t, { tvHouseholds: [] });
    const { cookie } = await unlock(app);
    await assertAsMain(app, cookie, 'TV switch off');
    const status = await member(app, 'GET', '/jellypass/household/v1/status', { headers: { ...SAME_ORIGIN, Cookie: cookie } });
    assert.deepEqual(Object.keys(status.json()), ['required', 'available', 'unlocked', 'device']);
    assert.equal(status.json().unlocked, true);
    const off = await startApp(t, Object.assign(appWorld(), { webPage: {} }), {});
    await turnOn(off);
    const offBrowser = await unlock(off);
    await assertAsMain(off, offBrowser.cookie, 'TV_ADDON_ENABLED off');
  });

  it('turned on later, it serves; turned off again, its codes are gone and it answers as main again', async (t) => {
    const app = await pairingApp(t, { tvHouseholds: [] });
    const { cookie } = await unlock(app);
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/features', { tvAddonEnabled: true })).status, 200);
    const pairing = await newPairing(app);
    assert.equal((await look(app, cookie, pairing.code)).status, 200);
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/features', { tvAddonEnabled: false })).status, 200);
    await assertAsMain(app, cookie, 'switched off');
    assert.equal((await adminCall(app, 'PUT', '/v1/groups/grove/features', { tvAddonEnabled: true })).status, 200);
    assert.deepEqual((await look(app, cookie, pairing.code)).json(), NOT_FOUND, 'off then on revives none');
    app.clock.advance(5000);
    assert.deepEqual((await claim(app, pairing.pairing)).json(), ENDED);
  });

  it('on an address that is not HTTPS', async (t) => {
    const app = await pairingApp(t, { addresses: { grove: { origin: 'http://grove.example.net', aliases: [] } } });
    const { cookie } = await unlock(app, { host: 'grove.example.net' });
    for (const [method, pathname, headers, body] of requests(cookie)) {
      const answer = await member(app, method, pathname, { host: 'grove.example.net', headers, body });
      assert.deepEqual(comparable(answer), MAIN_404, `${method} ${pathname}`);
    }
    assert.equal((await create(app)).status, 201, 'the household\'s HTTPS address pairs');
  });

  it('with no household login configured, as main had it', async (t) => {
    const app = await startApp(t, Object.assign(appWorld(), { webPage: {} }), { tvAddon: true, tvHouseholds: ['grove'], householdLogin: false });
    for (const [method, pathname, headers, body] of requests('')) {
      const answer = await member(app, method, pathname, { headers, body });
      assert.equal(answer.status, 404, `${method} ${pathname}`);
      assert.equal(answer.headers['access-control-allow-origin'], undefined);
    }
    void ADMIN; void PASSWORD; void BOB; void setRequired;
  });
});
