import { QUIET_ZONE, encodeQr } from './qr.js';
import type { PairingView, TvPairing } from './tv-pairing.js';

/** On the screen's root: the stylesheet's hook, and how tests find it. */
export const SCREEN_ATTR = 'data-jellypass-tv-pairing';
/** Keys that are Back on the remotes and keyboards Jellyfin web maps (Tizen 10009, webOS 461, Escape, Backspace). */
const BACK_KEYS = [10009, 461, 27, 8];
/** Arrow keys: kept on the screen, whose one button needs no moving between. */
const ARROW_KEYS = [37, 38, 39, 40];
const SVG_NS = 'http://www.w3.org/2000/svg';
/** The QR code's largest share of the screen's height and width (it is made smaller, never larger, to keep whole pixels). */
const QR_HEIGHT_SHARE = 0.5;
const QR_WIDTH_SHARE = 0.32;
/** The fewest screen pixels per module: below that (an address too long for the screen) there is no QR code. */
const QR_LEAST_MODULE_PIXELS = 2;
/** An address longer than this is drawn smaller, so the longest still fits beside the QR code. */
const LONG_ADDRESS = 60;

/**
 * TV pairing's screen on the Samsung app: draws the owner's `view` (tv-pairing.ts) over Jellyfin web's login page and
 * passes OK (its one button's click) and Back to the owner. It decides nothing.
 *
 * Remote control only: the screen is a `focuscontainer` holding at most one button, in Jellyfin web's own look
 * (`emby-button raised button-submit`, `show-focus` on a TV, with the add-on's focus ring), focused as it is drawn and
 * kept focused while the screen is up (Jellyfin web's login page focuses its own form underneath). While it is up,
 * Back and the arrows are the screen's: its key listener, on `window` before Jellyfin web's, prevents their default,
 * which Jellyfin web's own listener honours. OK is the button's own click. Nothing is drawn as HTML text.
 *
 * Beside a code, a QR code a phone camera opens: the approval page's address with the code after `#`
 * (`<address>/jellypass/household/pair#XXXX-XXXX`), which the page shows and approves only on a press (no request carries
 * what follows `#`). Never the pairing handle or a secret. Made on the TV (qr.ts) and drawn as an inline SVG through DOM
 * calls: dark modules on white with the full quiet zone, each module a whole number of screen pixels. It is part of the
 * code's view, so it goes with the code; if it can't be made or drawn, the code and address are there as text all the same.
 */
export class TvPairingScreen {
  readonly #document: Document;
  readonly #pairing: TvPairing;
  #root: HTMLElement | undefined;
  #drawn = '';

  public constructor(document: Document, pairing: TvPairing) {
    this.#document = document;
    this.#pairing = pairing;
  }

  /** Draws the owner's view now (called whenever it changes, and when the page changes, in case it was taken out). */
  public update(): void {
    const view = this.#pairing.view;
    if (view.kind === 'hidden') {
      this.#remove();
      return;
    }
    const key = JSON.stringify(view);
    if (this.#root && this.#root.parentNode && key === this.#drawn) return;
    this.#remove();
    this.#drawn = key;
    const root = this.#draw(view);
    this.#root = root;
    (this.#document.body || this.#document.documentElement).appendChild(root);
    this.#focus();
  }

  /** A key, from the page's `window`, before Jellyfin web sees it. */
  public keyDown(event: KeyboardEvent): void {
    if (!this.#root || !this.#root.parentNode) return;
    const code = event.keyCode;
    if (BACK_KEYS.indexOf(code) >= 0) {
      event.preventDefault();
      event.stopPropagation();
      this.#pairing.back();
    } else if (ARROW_KEYS.indexOf(code) >= 0) {
      event.preventDefault();
      this.#focus();
    }
  }

  /**
   * Focus moved: while the screen is up, focus anywhere but its target comes back to it. That includes the screen's own
   * box: Jellyfin web focuses whatever focusable element is under a mouse pointer (a Samsung remote can be one).
   */
  public focusIn(event: Event): void {
    const root = this.#root;
    if (root && root.parentNode && event.target !== this.#target()) this.#focus();
  }

  /** What has the focus while the screen is up: its button, else its box. */
  #target(): HTMLElement | null {
    const root = this.#root;
    return root ? (root.querySelector('button') || root.querySelector('[tabindex]')) as HTMLElement | null : null;
  }

  #focus(): void {
    const target = this.#target();
    if (target && this.#document.activeElement !== target) target.focus();
  }

  #remove(): void {
    if (this.#root && this.#root.parentNode) this.#root.parentNode.removeChild(this.#root);
    this.#root = undefined;
    this.#drawn = '';
  }

  #draw(view: Exclude<PairingView, { kind: 'hidden' }>): HTMLElement {
    const root = this.#el('div', 'jellypass-tv-pairing focuscontainer');
    root.setAttribute(SCREEN_ATTR, view.kind);
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    const box = this.#el('div', 'jellypass-tv-pairing-box');
    box.setAttribute('tabindex', '-1');
    root.appendChild(box);
    const heading = this.#el('h1', 'jellypass-tv-pairing-heading', 'Pair this TV');
    box.appendChild(heading);
    let into: HTMLElement = box;
    const text = (line: string, className = 'jellypass-tv-pairing-text') => into.appendChild(this.#el('p', className, line));
    switch (view.kind) {
      case 'offer':
        text('This household asks each TV to be paired once.');
        this.#button(box, 'Show a code');
        break;
      case 'creating':
        text('Getting a code\u2026');
        break;
      case 'code': {
        const columns = this.#el('div', 'jellypass-tv-pairing-columns');
        box.appendChild(columns);
        const qr = this.#qr(`${view.address}#${view.code}`, view);
        if (qr) {
          columns.appendChild(qr);
          root.classList.add('jellypass-tv-pairing-with-qr');
        }
        into = this.#el('div', 'jellypass-tv-pairing-details');
        columns.appendChild(into);
        const code = this.#el('p', 'jellypass-tv-pairing-code', view.code);
        code.setAttribute('aria-label', `Code ${view.code.split('').join(' ')}`);
        into.appendChild(code);
        text(qr ? 'Or, on a phone or computer, open' : 'On a phone or computer, open');
        // The address may wrap after a slash (a <wbr> after each), never inside a word.
        const address = this.#el('p', `jellypass-tv-pairing-address${view.address.length > LONG_ADDRESS ? ' jellypass-tv-pairing-address-long' : ''}`);
        view.address.split('/').forEach((part, index, parts) => {
          address.appendChild(this.#document.createTextNode(index < parts.length - 1 ? `${part}/` : part));
          if (index > 2 && index < parts.length - 1) address.appendChild(this.#document.createElement('wbr'));
        });
        into.appendChild(address);
        text('Enter the code there and choose Approve.');
        text(view.trouble ? 'Can\u2019t reach the server. Still trying\u2026' : 'Waiting for approval\u2026', 'jellypass-tv-pairing-status');
        text(`The code works for ${view.minutes} minutes. Press Back to stop.`, 'jellypass-tv-pairing-hint');
        break;
      }
      case 'ended':
        text(view.reason === 'expired' ? 'This code has expired.' : view.reason === 'ended' ? 'This code can\u2019t be used any more.' : 'Pairing didn\u2019t finish.');
        this.#button(box, 'New code');
        break;
      case 'limited':
        text(`Too many codes were asked for. Try again in about ${view.minutes} ${view.minutes === 1 ? 'minute' : 'minutes'}.`);
        this.#button(box, 'Try again');
        break;
      case 'failed':
        text('Couldn\u2019t get a code. Check the TV\u2019s connection.');
        this.#button(box, 'Try again');
        break;
    }
    return root;
  }

  /**
   * The QR code for `link` with its caption, or undefined if it can't be made or would need modules smaller than
   * {@link QR_LEAST_MODULE_PIXELS} screen pixels. Its size is the most whole screen pixels per module that fits in
   * {@link QR_HEIGHT_SHARE} of the screen's height and {@link QR_WIDTH_SHARE} of its width (Jellyfin web's TV layout
   * fills the screen), so every module is the same, sharp. Drawn with createElementNS and setAttribute only: what is
   * set is numbers this computes, and the alternative text.
   */
  #qr(link: string, view: { code: string; address: string }): HTMLElement | undefined {
    try {
      const symbol = encodeQr(link);
      if (!symbol) return undefined;
      const frame = this.#document.defaultView as { innerWidth?: unknown; innerHeight?: unknown; devicePixelRatio?: unknown } | null;
      const number = (value: unknown, fallback: number) => (typeof value === 'number' && value > 0 && isFinite(value) ? value : fallback);
      const width = number(frame && frame.innerWidth, 1280);
      const height = number(frame && frame.innerHeight, 720);
      const ratio = number(frame && frame.devicePixelRatio, 1);
      const modules = symbol.size + 2 * QUIET_ZONE;
      const pixels = Math.floor((Math.min(height * QR_HEIGHT_SHARE, width * QR_WIDTH_SHARE) * ratio) / modules);
      if (pixels < QR_LEAST_MODULE_PIXELS) return undefined;
      const side = String((pixels * modules) / ratio);
      const svg = this.#document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('class', 'jellypass-tv-pairing-qr-image');
      svg.setAttribute('width', side);
      svg.setAttribute('height', side);
      svg.setAttribute('viewBox', `0 0 ${modules} ${modules}`);
      svg.setAttribute('shape-rendering', 'crispEdges');
      svg.setAttribute('role', 'img');
      svg.setAttribute('aria-label', `QR code. It opens ${view.address} with the code ${view.code.split('').join(' ')} filled in.`);
      const light = this.#document.createElementNS(SVG_NS, 'rect');
      light.setAttribute('width', String(modules));
      light.setAttribute('height', String(modules));
      light.setAttribute('fill', '#fff');
      svg.appendChild(light);
      // One path: a rectangle for each run of dark modules in a row.
      const runs: string[] = [];
      for (let y = 0; y < symbol.size; y += 1) {
        const row = symbol.dark[y] as boolean[];
        for (let x = 0; x < symbol.size;) {
          if (!row[x]) {
            x += 1;
            continue;
          }
          let end = x;
          while (end < symbol.size && row[end]) end += 1;
          runs.push(`M${x + QUIET_ZONE} ${y + QUIET_ZONE}h${end - x}v1h-${end - x}z`);
          x = end;
        }
      }
      const dark = this.#document.createElementNS(SVG_NS, 'path');
      dark.setAttribute('d', runs.join(''));
      dark.setAttribute('fill', '#000');
      svg.appendChild(dark);
      const figure = this.#el('div', 'jellypass-tv-pairing-qr');
      figure.appendChild(svg);
      figure.appendChild(this.#el('p', 'jellypass-tv-pairing-qr-caption', 'Scan with a phone camera'));
      return figure;
    } catch {
      return undefined;
    }
  }

  #button(box: HTMLElement, label: string): void {
    const tv = this.#document.documentElement.classList.contains('layout-tv');
    const button = this.#el('button', `emby-button raised button-submit ${tv ? 'show-focus ' : ''}jellypass-tv-title-button jellypass-tv-pairing-button`, label) as HTMLButtonElement;
    button.type = 'button';
    button.addEventListener('click', () => this.#pairing.press());
    box.appendChild(button);
  }

  #el(tag: string, className: string, text?: string): HTMLElement {
    const node = this.#document.createElement(tag);
    node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
}
