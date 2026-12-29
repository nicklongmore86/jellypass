// TV pairing's approval page (src/household-login-page.ts; docs/household-access.md, "Pairing a TV"), its script run in
// a DOM against a fake network and clock: what it shows after Approve (waiting, paired, failed, couldn't confirm), and its
// code field (capitals, the hyphen as the TV shows it, the caret where it was). Every code and answer is synthetic.
//
// Assertion values are strings, numbers and booleans only, never a DOM node (see tv-pairing.test.mjs).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';
import { PAIR_PAGE, PAIR_SCRIPT } from '../dist/household-login-page.js';

const MOST_TIMER_RUNS = 5000;
const LOCKED = { required: true, available: true, unlocked: false, device: null, pairing: true };
const UNLOCKED = { required: true, available: true, unlocked: true, device: { label: 'Web browser', createdAt: '2026-01-01T00:00:00.000Z', carrier: 'cookie' }, pairing: true };
const LOOKED = { label: 'Samsung TV', createdAt: '2026-01-01T00:00:00.000Z' };
const FAILED_NOTE = 'Your TV didn\u2019t connect, so it isn\u2019t paired. Show a new code on the TV and enter it here.';

/**
 * linkedom keeps no focus, caret or selection: the element focus() was last called on stands in for `activeElement`;
 * an input's caret is kept beside it, set by setSelectionRange and moved to the end when a script sets its value, as a
 * browser does.
 */
{
  const { HTMLElement, HTMLInputElement, document } = parseHTML('<html><body><input></body></html>');
  const FOCUSED = new WeakMap();
  HTMLElement.prototype.focus = function focus() { FOCUSED.set(this.ownerDocument, this); };
  Object.defineProperty(Object.getPrototypeOf(document), 'activeElement', {
    configurable: true,
    get() { const el = FOCUSED.get(this); return el && this.documentElement.contains(el) ? el : this.body; },
  });
  let proto = HTMLInputElement.prototype;
  let descriptor;
  while (proto && !(descriptor = Object.getOwnPropertyDescriptor(proto, 'value'))) proto = Object.getPrototypeOf(proto);
  Object.defineProperty(HTMLInputElement.prototype, 'value', {
    configurable: true,
    get() { return descriptor.get.call(this); },
    set(value) { descriptor.set.call(this, value); this.caret = String(value).length; },
  });
  Object.defineProperty(HTMLInputElement.prototype, 'selectionStart', { configurable: true, get() { if (this.refuseCaret) throw new Error('no caret'); return this.caret ?? this.value.length; } });
  HTMLInputElement.prototype.setSelectionRange = function setSelectionRange(start) { this.caret = start; };
}

/** A response as fetch gives it. */
const answer = (status, json, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => headers[name.toLowerCase()] ?? null },
  json: () => (json === undefined ? Promise.reject(new SyntaxError('no JSON')) : Promise.resolve(json)),
});

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};

/**
 * The approval page at `hash`, its script run once. Every fetch waits until the test answers it (`reply`), and timers
 * run only when the clock is moved (`advance`).
 */
async function openPage({ hash = '', abortable = true } = {}) {
  const { document, window } = parseHTML(PAIR_PAGE);
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const calls = [];
  const replaced = [];
  const listeners = {};
  const context = vm.createContext({
    document,
    window: { addEventListener: (type, run) => { (listeners[type] ??= []).push(run); } },
    location: { hash, host: 'media-grove.example.test', pathname: '/jellypass/household/pair' },
    history: { replaceState: (_state, _title, url) => replaced.push(url) },
    fetch: (url, init) => new Promise((resolve, reject) => calls.push({ url, init, body: init.body === undefined ? undefined : JSON.parse(init.body), resolve, reject, answered: false })),
    setTimeout: (run, ms) => { const id = nextId++; timers.set(id, { at: now + ms, run }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    // The real Date (the page shows when a code was made), with the fake clock's now.
    Date: Object.assign(class extends Date {}, { now: () => now }),
    ...(abortable ? { AbortController } : {}),
  });
  vm.runInContext(PAIR_SCRIPT, context);
  const $ = (id) => document.getElementById(id);
  const input = $('code');
  const p = {
    document, window, calls, replaced, timers, $, input,
    /** The one section shown. */
    shown: () => ['unlock', 'enter', 'confirm', 'waiting', 'done', 'unknown', 'unavailable'].filter((id) => !$(id).hidden).join(','),
    focusedId: () => document.activeElement?.id ?? '',
    open: () => calls.filter((call) => !call.answered),
    asked: () => calls.filter((call) => call.url.endsWith('/pairings/outcome')),
    /** Answers the one open call, which must be to `path`. */
    async reply(path, status, json, headers) {
      const open = p.open();
      assert.equal(open.length, 1, `one call open, not ${open.map((call) => call.url).join(', ')}`);
      assert.equal(open[0].url, `/jellypass/household/v1/${path}`);
      open[0].answered = true;
      open[0].resolve(answer(status, json, headers));
      await flush();
      return open[0];
    },
    async fail() {
      const open = p.open();
      assert.equal(open.length, 1);
      open[0].answered = true;
      open[0].reject(new TypeError('Failed to fetch'));
      await flush();
    },
    /** Time passing with no timer run (a phone asleep). */
    sleep(ms) { now += ms; },
    async advance(ms) {
      const until = now + ms;
      for (let runs = 0; ; runs += 1) {
        if (runs >= MOST_TIMER_RUNS) throw new Error('a timer loop');
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].run();
        await flush();
      }
      now = until;
      await flush();
    },
    event(target, type, props = {}) {
      const event = new window.Event(type, { bubbles: true, cancelable: true });
      for (const [key, value] of Object.entries(props)) Object.defineProperty(event, key, { value });
      target.dispatchEvent(event);
      return event;
    },
    async click(id) {
      p.event($(id), 'click');
      await flush();
    },
    async submit(id) {
      p.event($(id), 'submit');
      await flush();
    },
    /** The field's value and caret, as one string: `BC|DF` has the caret after C. */
    field: () => `${input.value.slice(0, input.caret ?? input.value.length)}|${input.value.slice(input.caret ?? input.value.length)}`,
    /** What a keyboard does to the field: the new text and caret first, then an `input` event. */
    edit(value, caret, inputType, extra = {}) {
      input.value = value;
      input.caret = caret;
      p.event(input, 'input', { inputType, isComposing: false, ...extra });
    },
    type(text) {
      for (const letter of text) {
        const at = input.caret ?? input.value.length;
        p.edit(input.value.slice(0, at) + letter + input.value.slice(at), at + 1, 'insertText', { data: letter });
      }
    },
    backspace() {
      const at = input.caret ?? input.value.length;
      p.edit(input.value.slice(0, at - 1) + input.value.slice(at), at - 1, 'deleteContentBackward');
    },
    del() {
      const at = input.caret ?? input.value.length;
      p.edit(input.value.slice(0, at) + input.value.slice(at + 1), at, 'deleteContentForward');
    },
    paste(text) {
      const at = input.caret ?? input.value.length;
      p.edit(input.value.slice(0, at) + text + input.value.slice(at), at + text.length, 'insertFromPaste');
    },
    caretAt(at) { input.caret = at; },
    /** Fires what the page listens for on the window (`pagehide`) or the document (`visibilitychange`). */
    windowEvent(type) { for (const run of listeners[type] ?? []) run(); },
  };
  await flush();
  return p;
}

/** A page signed in to the household, at its code field. */
async function atCodeField(options) {
  const p = await openPage(options);
  await p.reply('status', 200, UNLOCKED);
  assert.equal(p.shown(), 'enter');
  return p;
}

/** A page that has just approved BCDF-GHJK: waiting for the TV. */
async function approvedPage(options) {
  const p = await openPage({ hash: '#BCDF-GHJK', ...options });
  await p.reply('status', 200, UNLOCKED);
  await p.reply('pairings/look', 200, LOOKED);
  assert.equal(p.shown(), 'confirm');
  await p.click('approve');
  await p.reply('pairings/approve', 200, { status: 'approved' });
  return p;
}

describe('TV pairing\'s approval page: after Approve', () => {
  it('says it is waiting for the TV, not that it worked, and asks the outcome of that code every 3 s, one request at a time', async () => {
    const p = await approvedPage();
    assert.equal(p.shown(), 'waiting');
    assert.equal(p.$('waiting-title').textContent, 'Waiting for your TV\u2026');
    assert.equal(p.focusedId(), 'waiting-title', 'the heading has the focus, so a screen reader reads it');
    assert.deepEqual(p.replaced, ['/jellypass/household/pair'], 'the code leaves the address');
    assert.equal(p.open().length, 0);
    await p.advance(2999);
    assert.equal(p.open().length, 0, 'not before 3 s');
    await p.advance(1);
    const asked = p.open();
    assert.deepEqual([asked.length, asked[0].url, JSON.stringify(asked[0].body), asked[0].init.method, asked[0].init.credentials], [1, '/jellypass/household/v1/pairings/outcome', '{"code":"BCDFGHJK"}', 'POST', 'same-origin']);
    await p.advance(9_999);
    assert.equal(p.open().length, 1, 'never a second request while one is open (within its 10 s)');
    await p.reply('pairings/outcome', 200, { outcome: 'waiting' });
    assert.equal(p.shown(), 'waiting');
    await p.advance(3000);
    await p.reply('pairings/outcome', 200, { outcome: 'paired' });
    assert.equal(p.shown(), 'done');
    assert.equal(p.$('done-title').textContent, 'Your TV is paired');
    assert.ok(p.$('done').textContent.includes('Choose your profile on the TV.'));
    assert.equal(p.focusedId(), 'done-title');
    await p.advance(10 * 60_000);
    assert.equal(p.open().length, 0, 'it stops asking once it has an outcome');
    assert.equal(p.timers.size, 0);
  });

  it('on failed: says the TV did not connect and offers the code field at once, with no household password', async () => {
    const p = await approvedPage();
    await p.advance(3000);
    await p.reply('pairings/outcome', 200, { outcome: 'failed' });
    assert.equal(p.shown(), 'enter');
    assert.equal(p.$('enter-note').textContent, FAILED_NOTE);
    assert.equal(p.$('enter-note').getAttribute('role'), 'alert', 'announced');
    assert.equal(p.input.value, '', 'the old code is gone');
    assert.equal(p.focusedId(), 'code');
    assert.equal(p.$('unlock').hidden, true);
    await p.advance(60_000);
    assert.equal(p.open().length, 0);
    // A new code from the same page: look, approve, waiting, paired.
    p.type('lmnpqrst');
    await p.submit('enter');
    assert.equal(JSON.stringify(p.open()[0].body), '{"code":"LMNPQRST"}');
    await p.reply('pairings/look', 200, LOOKED);
    assert.equal(p.shown(), 'confirm');
    await p.click('approve');
    await p.reply('pairings/approve', 200, { status: 'approved' });
    assert.equal(p.shown(), 'waiting');
    await p.advance(3000);
    assert.equal(JSON.stringify(p.open()[0].body), '{"code":"LMNPQRST"}', 'the new code\'s outcome');
    await p.reply('pairings/outcome', 200, { outcome: 'paired' });
    assert.equal(p.shown(), 'done');
  });

  it('could not confirm: a 404 (not kept, another session, a restart), a 401 or a 403, never paired or failed', async () => {
    for (const status of [404, 401, 403]) {
      const p = await approvedPage();
      await p.advance(3000);
      await p.reply('pairings/outcome', status, { error: 'pairing_not_found' });
      assert.equal(p.shown(), 'unknown', String(status));
      assert.equal(p.$('unknown-title').textContent, 'This couldn\u2019t be confirmed');
      assert.ok(p.$('unknown').textContent.includes('Look at the TV'));
      assert.equal(p.focusedId(), 'unknown-title');
      await p.advance(60_000);
      assert.equal(p.open().length, 0);
      await p.click('again');
      assert.deepEqual([p.shown(), p.input.value, p.focusedId()], ['enter', '', 'code']);
    }
  });

  it('keeps asking through a few lost answers (a phone waking up), and could not confirm after five in a row or two minutes of waiting', async () => {
    const p = await approvedPage();
    for (let i = 0; i < 4; i += 1) {
      await p.advance(3000);
      if (i % 2) await p.fail();
      else await p.reply('pairings/outcome', 503, { error: 'household_sign_in_unavailable' });
    }
    assert.equal(p.shown(), 'waiting', 'four in a row: still waiting');
    await p.advance(3000);
    await p.reply('pairings/outcome', 200, { outcome: 'waiting' });
    for (let i = 0; i < 5; i += 1) {
      await p.advance(3000);
      await p.fail();
    }
    assert.equal(p.shown(), 'unknown', 'five in a row');
    // Waiting for two minutes (a claim being saved that never finishes): could not confirm.
    const slow = await approvedPage();
    for (let waited = 0; waited < 120_000; waited += 3000) {
      await slow.advance(3000);
      if (slow.open().length) await slow.reply('pairings/outcome', 200, { outcome: 'waiting' });
    }
    assert.equal(slow.shown(), 'unknown');
    assert.equal(slow.timers.size, 0);
  });

  it('asks at once when the page is shown again (a phone that slept), and stops when it is closed', async () => {
    const p = await approvedPage();
    await p.advance(1000);
    p.document.hidden = false;
    p.event(p.document, 'visibilitychange');
    await flush();
    assert.equal(p.open().length, 1, 'asked at once');
    p.event(p.document, 'visibilitychange');
    assert.equal(p.open().length, 1, 'still one at a time');
    await p.reply('pairings/outcome', 200, { outcome: 'waiting' });
    p.document.hidden = true;
    p.event(p.document, 'visibilitychange');
    assert.equal(p.open().length, 0, 'not while hidden');
    p.windowEvent('pagehide');
    await p.advance(60_000);
    assert.deepEqual([p.open().length, p.timers.size], [0, 0], 'closed: nothing more');
  });

  it('gives up on a request not answered within 10 s, asks again, and drops the late answer', async () => {
    for (const abortable of [true, false]) {
      const p = await approvedPage({ abortable });
      await p.advance(3000);
      const first = p.open()[0];
      await p.advance(9999);
      assert.equal(p.open().length, 1, `${abortable}: still waiting for it`);
      await p.advance(1);
      if (abortable) assert.equal(first.init.signal.aborted, true, 'aborted');
      else assert.equal(first.init.signal, undefined, 'no AbortController: just dropped');
      first.answered = true;
      assert.equal(p.asked().length, 1, 'the next one 3 s later');
      await p.advance(3000);
      assert.equal(p.asked().length, 2);
      first.resolve(answer(200, { outcome: 'paired' }));
      await flush();
      assert.equal(p.shown(), 'waiting', 'the given-up request\'s answer is dropped');
      await p.reply('pairings/outcome', 200, { outcome: 'failed' });
      assert.equal(p.shown(), 'enter');
    }
  });

  it('could not confirm when no request is ever answered: five given up in a row', async () => {
    const p = await approvedPage();
    for (let i = 0; i < 4; i += 1) await p.advance(13_000);
    assert.equal(p.shown(), 'waiting');
    await p.advance(13_000);
    assert.equal(p.shown(), 'unknown');
    assert.deepEqual([p.timers.size, p.asked().length], [0, 5]);
    assert.ok(p.asked().every((call) => call.init.signal.aborted), 'every one aborted');
  });

  it('the two-minute deadline ends the wait by itself, also with a request still out', async () => {
    const p = await approvedPage();
    for (let waited = 3000; waited < 117_000; waited += 3000) {
      await p.advance(3000);
      await p.reply('pairings/outcome', 200, { outcome: 'waiting' });
    }
    await p.advance(3000);
    assert.equal(p.open().length, 1, 'one asked at 117 s, not answered');
    await p.advance(2999);
    assert.equal(p.shown(), 'waiting');
    await p.advance(1);
    assert.equal(p.shown(), 'unknown', 'at 120 s, its own 10 s not yet over');
    assert.equal(p.open()[0].init.signal.aborted, true);
    assert.equal(p.timers.size, 0);
    await p.reply('pairings/outcome', 200, { outcome: 'paired' });
    assert.equal(p.shown(), 'unknown', 'its late answer is dropped');
  });

  it('a phone that slept past the deadline: could not confirm as soon as it is shown again, with no request', async () => {
    const p = await approvedPage();
    await p.advance(3000);
    await p.reply('pairings/outcome', 200, { outcome: 'waiting' });
    p.document.hidden = true;
    p.event(p.document, 'visibilitychange');
    p.sleep(5 * 60_000);
    p.document.hidden = false;
    p.event(p.document, 'visibilitychange');
    await flush();
    assert.deepEqual([p.shown(), p.asked().length, p.timers.size], ['unknown', 1, 0]);
    // Woken before the deadline: it asks at once.
    const q = await approvedPage();
    await q.advance(3000);
    await q.reply('pairings/outcome', 200, { outcome: 'waiting' });
    q.sleep(60_000);
    q.event(q.document, 'visibilitychange');
    await flush();
    assert.equal(q.open().length, 1);
    await q.reply('pairings/outcome', 200, { outcome: 'paired' });
    assert.equal(q.shown(), 'done');
  });

  it('drops a late outcome once the person has moved on', async () => {
    const p = await approvedPage();
    await p.advance(3000);
    assert.equal(p.open().length, 1);
    p.windowEvent('pagehide');
    await p.reply('pairings/outcome', 200, { outcome: 'paired' });
    assert.equal(p.shown(), 'waiting', 'nothing shown for an outcome asked before the page was closed');
  });
});

describe('TV pairing\'s approval page: the code field', () => {
  it('is one plain text field with one label, the hyphen shown in the empty field, capitals and no corrections', async () => {
    const p = await atCodeField();
    const input = p.input;
    assert.equal(p.document.querySelectorAll('#enter input').length, 1);
    assert.equal(p.document.querySelectorAll('label[for="code"]').length, 1);
    assert.deepEqual(['type', 'inputmode', 'autocapitalize', 'autocorrect', 'spellcheck', 'autocomplete', 'placeholder', 'maxlength'].map((name) => input.getAttribute(name)),
      ['text', 'text', 'characters', 'off', 'false', 'off', 'XXXX-XXXX', '32']);
    assert.equal(input.value, '');
  });

  it('adds the hyphen after the fourth letter as it is typed, in capitals, also when a hyphen or space is typed anyway', async () => {
    for (const typed of ['bcdfghjk', 'BCDF-GHJK', 'bcdf ghjk', 'bcdf - ghjk', 'Bc-Df gH-jK']) {
      const p = await atCodeField();
      p.input.focus();
      // Up to the fourth letter, then the rest.
      const fourth = [...typed].findIndex((_, index) => typed.slice(0, index + 1).replace(/[^a-z]/gi, '').length === 4) + 1;
      p.type(typed.slice(0, fourth));
      assert.equal(p.field(), 'BCDF-|', `${typed}: the hyphen comes with the fourth letter`);
      p.type(typed.slice(fourth));
      assert.equal(p.field(), 'BCDF-GHJK|', typed);
    }
    const p = await atCodeField();
    p.input.focus();
    p.type('bc');
    assert.equal(p.field(), 'BC|');
  });

  it('takes a paste with or without the hyphen, with spaces, another dash or more than eight letters', async () => {
    for (const [pasted, shown] of [['bcdf-ghjk', 'BCDF-GHJK|'], ['BCDFGHJK', 'BCDF-GHJK|'], [' bcdf ghjk ', 'BCDF-GHJK|'], ['BCDF\u2013GHJK', 'BCDF-GHJK|'], ['BCDFGHJKLMNP', 'BCDF-GHJK|'], ['bcd', 'BCD|'], ['bcdf', 'BCDF-|']]) {
      const p = await atCodeField();
      p.input.focus();
      p.paste(pasted);
      assert.equal(p.field(), shown, pasted);
    }
  });

  it('deletes across the hyphen with the letter beside it, and edits in the middle without moving the caret to the end', async () => {
    const p = await atCodeField();
    p.input.focus();
    p.type('bcdfghjk');
    p.caretAt(5);
    p.backspace();
    assert.equal(p.field(), 'BCD|G-HJK', 'backspace just after the hyphen takes F with it');
    p.type('f');
    assert.equal(p.field(), 'BCDF|-GHJK');
    p.caretAt(2);
    p.backspace();
    assert.equal(p.field(), 'B|DFG-HJK', 'a letter deleted in the middle: the caret stays');
    p.type('c');
    assert.equal(p.field(), 'BC|DF-GHJK');
    p.caretAt(4);
    p.del();
    assert.equal(p.field(), 'BCDF|-HJK', 'delete just before the hyphen takes G with it');
    p.caretAt(9);
    while (p.input.value) p.backspace();
    assert.equal(p.field(), '|');
    // From a trailing hyphen: backspace takes it and the fourth letter, and typing brings it back.
    p.type('bcdf');
    assert.equal(p.field(), 'BCDF-|');
    p.backspace();
    assert.equal(p.field(), 'BCD|');
    p.type('f');
    assert.equal(p.field(), 'BCDF-|');
  });

  it('waits while a keyboard composes (predictive input), then formats; takes autocorrect\'s replacement as typed text', async () => {
    const p = await atCodeField();
    p.input.focus();
    p.event(p.input, 'compositionstart');
    p.edit('bcdf', 4, 'insertCompositionText', { isComposing: true });
    assert.equal(p.input.value, 'bcdf', 'nothing changed during the composition');
    p.event(p.input, 'compositionend');
    assert.equal(p.field(), 'BCDF-|');
    p.edit('BCDF-ghjk ', 10, 'insertReplacementText');
    assert.equal(p.field(), 'BCDF-GHJK|');
  });

  it('shows the code from the link (#, as the QR code has it) as XXXX-XXXX, through the household password', async () => {
    const p = await openPage({ hash: '#bcdfghjk' });
    await p.reply('status', 200, LOCKED);
    assert.equal(p.shown(), 'unlock');
    p.$('password').value = 'synthetic household passphrase';
    await p.submit('unlock');
    await p.reply('unlock', 200, {});
    await p.reply('status', 200, UNLOCKED);
    assert.equal(JSON.stringify(p.open()[0].body), '{"code":"BCDFGHJK"}', 'the code kept through the password');
    await p.reply('pairings/look', 404, { error: 'pairing_not_found' });
    assert.equal(p.shown(), 'enter');
    assert.equal(p.input.value, 'BCDF-GHJK');
  });

  it('still sends the code as typed if formatting fails, and the server reads it as before', async () => {
    const p = await atCodeField();
    p.input.focus();
    p.input.refuseCaret = true;
    p.edit('bcdf ghjk', 9, 'insertText');
    assert.equal(p.input.value, 'bcdf ghjk', 'left as typed');
    await p.submit('enter');
    assert.equal(JSON.stringify(p.open()[0].body), '{"code":"BCDFGHJK"}');
  });
});
