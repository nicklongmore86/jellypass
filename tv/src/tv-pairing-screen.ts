import type { PairingView, TvPairing } from './tv-pairing.js';

/** On the screen's root: the stylesheet's hook, and how tests find it. */
export const SCREEN_ATTR = 'data-jellypass-tv-pairing';
/** Keys that are Back on the remotes and keyboards Jellyfin web maps (Tizen 10009, webOS 461, Escape, Backspace). */
const BACK_KEYS = [10009, 461, 27, 8];
/** Arrow keys: kept on the screen, whose one button needs no moving between. */
const ARROW_KEYS = [37, 38, 39, 40];

/**
 * TV pairing's screen on the Samsung app: draws the owner's `view` (tv-pairing.ts) over Jellyfin web's login page and
 * passes OK (its one button's click) and Back to the owner. It decides nothing.
 *
 * Remote control only: the screen is a `focuscontainer` holding at most one button, in Jellyfin web's own look
 * (`emby-button raised button-submit`, `show-focus` on a TV, with the add-on's focus ring), focused as it is drawn and
 * kept focused while the screen is up (Jellyfin web's login page focuses its own form underneath). While it is up,
 * Back and the arrows are the screen's: its key listener, on `window` before Jellyfin web's, prevents their default,
 * which Jellyfin web's own listener honours. OK is the button's own click. Nothing is drawn as HTML text.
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
    const text = (line: string, className = 'jellypass-tv-pairing-text') => box.appendChild(this.#el('p', className, line));
    switch (view.kind) {
      case 'offer':
        text('This household asks each TV to be paired once.');
        this.#button(box, 'Show a code');
        break;
      case 'creating':
        text('Getting a code…');
        break;
      case 'code': {
        const code = this.#el('p', 'jellypass-tv-pairing-code', view.code);
        code.setAttribute('aria-label', `Code ${view.code.split('').join(' ')}`);
        box.appendChild(code);
        text('On a phone or computer, open');
        // The address may wrap after a slash (a <wbr> after each), never inside a word.
        const address = this.#el('p', 'jellypass-tv-pairing-address');
        view.address.split('/').forEach((part, index, parts) => {
          address.appendChild(this.#document.createTextNode(index < parts.length - 1 ? `${part}/` : part));
          if (index > 2 && index < parts.length - 1) address.appendChild(this.#document.createElement('wbr'));
        });
        box.appendChild(address);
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
