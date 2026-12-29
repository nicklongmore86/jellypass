/**
 * TV pairing (docs/household-access.md, "Pairing a TV"): a TV that cannot type the household password shows a short code;
 * a browser already signed in to the household approves it on the same address; the TV then claims an ordinary device
 * session, once. Only while the household requires household sign-in and its TV add-on is on (with TV_ADDON_ENABLED),
 * and only on an HTTPS address.
 *
 * Every pairing is in memory only and bound to one household, one exact address (origin), the household's generation,
 * its password and this module's token for the household, all captured when the pairing is created. Any household-wide
 * ending (GrantStore's), the TV switch going off and a restart drop the household's pairings and its token in the same
 * synchronous step, a claim being saved included (its token is gone), and nothing brings them back.
 *
 * Every operation here is synchronous: create, look, approve, claim (which takes an approved pairing out of both indexes
 * before its session is saved), settle, outcome and end.
 *
 * An approved code must be claimed within {@link CLAIM_WINDOW_MS} of its approval, or it ends as an expired one does. The
 * approving browser can ask what came of the code it approved (`outcome`): waiting, paired (only once the claim's session
 * was published, set in that same step by `settle`) or failed. Outcomes are kept in memory, briefly and bounded. The gateway parses requests, calls these and writes the answers; the claim's
 * one asynchronous step is the store's own pending session, its first save and its synchronous publish (LoginGrant).
 *
 * Nothing secret is stored or logged: a handle as SHA-256 only, and neither handles nor codes are ever logged.
 */
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { deviceView, PAIRING_HANDLE_PATTERN, secretHash, type DeviceView, type LoginGrant } from './household-login.js';
import { AttemptCounter } from './rate-limit.js';
import type { GrantStore } from './store.js';

const HANDLE = new RegExp(`^${PAIRING_HANDLE_PATTERN.source}$`);
/** A code's letters: consonants only, so no word is spelled and nothing is mistaken for a digit. */
export const CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';
export const CODE_LENGTH = 8;
/** A pairing's life, and how often (in seconds) the TV may ask whether it was approved. */
export const PAIRING_LIFETIME_MS = 10 * 60 * 1000;
export const POLL_INTERVAL_SECONDS = 5;
/**
 * How long an approved code waits for its TV's claim, in milliseconds (O1). The TV asks every interval, one request at a
 * time with a 15 s limit, and a 429 waits at most the interval, so in normal use it claims within 25 s of an approval.
 */
export const CLAIM_WINDOW_MS = 30 * 1000;
/** How long the approving browser can read what came of a code, from its approval: enough for a phone that slept a while. */
export const OUTCOME_KEEP_MS = 15 * 60 * 1000;
/** The most outcomes kept; past it the oldest is forgotten (its browser is told it can't be confirmed). */
export const MAX_OUTCOMES = 1000;
/** The least time between two claims of one pairing: the interval, less a second for the network's jitter. */
const MIN_POLL_GAP_MS = (POLL_INTERVAL_SECONDS - 1) * 1000;

/** Creation limits (docs/household-access.md, "Pairing a TV"). */
const CREATE_WINDOW_MS = 5 * 60 * 1000;
const MAX_CREATES_PER_NETWORK = 10;
const MAX_LIVE_PER_NETWORK = 5;
const MAX_LIVE_PER_HOUSEHOLD = 20;
const MAX_LIVE = 200;
/** Codes that could not be looked up or approved, per approving device session: one bucket for both. */
const MISS_WINDOW_MS = 5 * 60 * 1000;
const MAX_MISSES = 10;
const MAX_TRACKED = 10_000;

interface Pairing {
  readonly handleHash: string;
  readonly code: string;
  readonly householdId: string;
  readonly origin: string;
  readonly generation: string;
  readonly passwordHash: string;
  readonly token: object;
  readonly createdAt: number;
  readonly label: string;
  readonly network: string;
  lastPoll: number;
  approved: boolean;
  /** When it was approved, and by which device session (set together with `approved`). */
  approvedAt: number;
  approverId: string | undefined;
}

/**
 * What came of an approved code, for the browser that approved it: `waiting` for the claim, `claimed` while its session
 * is saved (shown as waiting), then `paired` (published) or `failed`. Bound to the household, address and approving
 * session; dropped `OUTCOME_KEEP_MS` after the approval.
 */
interface Outcome {
  readonly householdId: string;
  readonly origin: string;
  readonly approverId: string;
  readonly approvedAt: number;
  /** When the code would have expired: a waiting outcome is failed from then, or from the end of the claim window. */
  readonly endsAt: number;
  state: 'waiting' | 'claimed' | 'paired' | 'failed';
}

/** What a pairing is bound to, captured as its request arrives and checked again before anything is decided. */
export interface PairingStart {
  readonly householdId: string;
  readonly origin: string;
  readonly generation: string;
  readonly passwordHash: string;
  readonly token: object;
}

/** An approved pairing taken out of both indexes by its claim (see HouseholdPairing.claim), and valid until `expiresAt`. */
export interface ClaimTicket extends PairingStart {
  readonly label: string;
  readonly expiresAt: number;
  /** Its code, for settle(): internal, never in an answer. */
  readonly code: string;
}

export type CreateResult =
  | { status: 'created'; pairing: string; code: string; address: string; expiresIn: number; interval: number }
  | { status: 'changed' }
  | { status: 'limited'; retryAfterSeconds: number };

export type LookResult =
  | { status: 'found'; label: string; createdAt: string }
  | Miss;

export type ApproveResult = { status: 'approved' } | Miss;

/** What came of an approved code (O2), for the session that approved it; `missing` for anyone else or anything else. */
export type OutcomeResult = { status: 'outcome'; outcome: 'waiting' | 'paired' | 'failed' } | { status: 'missing' };

/** Why a code cannot be looked up or approved: pairing is off here, the browser is not signed in, no such code, or too many misses. */
export type Miss = { status: 'unavailable' | 'signed_out' | 'missing' } | { status: 'limited'; retryAfterSeconds: number };

export type ClaimResult =
  | { status: 'waiting' }
  | { status: 'ended' }
  | { status: 'too_fast'; retryAfterSeconds: number }
  | { status: 'approved'; ticket: ClaimTicket };

export type PairResult =
  | { status: 'paired'; secret: string; device: DeviceView; grant: LoginGrant }
  | { status: 'changed' | 'not_saved' };

/** The label a paired device gets, from its User-Agent: which TV, where the server recognises it, and nothing more. */
export function pairingLabel(userAgent: string | undefined): string {
  const agent = userAgent ?? '';
  if (/Tizen/i.test(agent)) return 'Samsung TV';
  if (/Web0S|webOS|NetCast/i.test(agent)) return 'LG TV';
  return 'TV';
}

/** A code as entered, in capitals without hyphens (case and hyphens are ignored), or undefined if it cannot be one. */
export function normalizeCode(input: string): string | undefined {
  const code = input.replace(/-/g, '').toUpperCase();
  return code.length === CODE_LENGTH && [...code].every((letter) => CODE_ALPHABET.includes(letter)) ? code : undefined;
}

/** A code as shown: XXXX-XXXX. */
export function formatCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function handleHash(handle: string): string {
  return createHash('sha256').update(`jellypass-pairing\n${handle}`).digest('hex');
}

export interface HouseholdPairingOptions {
  store: GrantStore;
  /** Whether the household's TV add-on is on (TV_ADDON_ENABLED and its TV switch). */
  tvOn: (householdId: string) => boolean;
  now?: () => number;
}

export class HouseholdPairing {
  readonly #store: GrantStore;
  readonly #tvOn: (householdId: string) => boolean;
  readonly #now: () => number;
  readonly #byHandle = new Map<string, Pairing>();
  readonly #byCode = new Map<string, Pairing>();
  /** Outcomes of approved codes, by code, oldest first (a code is never reused while its outcome is kept). */
  readonly #outcomes = new Map<string, Outcome>();
  /**
   * Each household's token, an identity that every start, pairing and ticket is bound to. Made by the first begin after
   * the household's last ending and deleted by end, so whatever was bound before can never hold again (a token is
   * never made twice), and only households that used pairing since their last ending have one.
   */
  readonly #tokens = new Map<string, object>();
  readonly #creates: AttemptCounter;
  readonly #misses: AttemptCounter;

  public constructor(options: HouseholdPairingOptions) {
    this.#store = options.store;
    this.#tvOn = options.tvOn;
    this.#now = options.now ?? Date.now;
    this.#creates = new AttemptCounter({ windowMs: CREATE_WINDOW_MS, maxKeys: MAX_TRACKED, now: this.#now });
    this.#misses = new AttemptCounter({ windowMs: MISS_WINDOW_MS, maxKeys: MAX_TRACKED, now: this.#now });
  }

  /**
   * Whether pairing exists on this address (P1): the household requires household sign-in (with a password), its TV
   * add-on is on, and the address is HTTPS. Where it does not, every pairing route answers as if pairing did not exist.
   */
  public available(householdId: string, origin: string): boolean {
    const login = this.#store.householdLogin(householdId);
    return login?.required === true && login.password !== undefined && this.#tvOn(householdId) && origin.startsWith('https://');
  }

  /** What a pairing created by this request would be bound to, captured as it arrives (before its body is read). */
  public begin(householdId: string, origin: string): PairingStart | undefined {
    const password = this.#store.householdLogin(householdId)?.password;
    if (!this.available(householdId, origin) || !password) return undefined;
    return { householdId, origin, generation: this.#store.loginGeneration(householdId), passwordHash: password.hash, token: this.#token(householdId) };
  }

  /** Creates a pairing if nothing it was begun under changed and the limits allow it (P3, P8). */
  public create(start: PairingStart, input: { network: string; userAgent: string | undefined }): CreateResult {
    if (!this.#holds(start)) return { status: 'changed' };
    const now = this.#now();
    this.#purge(now);
    const live = [...this.#byHandle.values()];
    const limited = (ofThem: Pairing[]) => ({
      status: 'limited' as const,
      retryAfterSeconds: Math.max(1, Math.ceil((Math.min(...ofThem.map((pairing) => pairing.createdAt)) + PAIRING_LIFETIME_MS - now) / 1000)),
    });
    if (this.#creates.attempts(input.network) >= MAX_CREATES_PER_NETWORK) {
      return { status: 'limited', retryAfterSeconds: Math.max(1, Math.ceil(this.#creates.resetsIn(input.network) / 1000)) };
    }
    const ofNetwork = live.filter((pairing) => pairing.network === input.network);
    if (ofNetwork.length >= MAX_LIVE_PER_NETWORK) return limited(ofNetwork);
    const ofHousehold = live.filter((pairing) => pairing.householdId === start.householdId);
    if (ofHousehold.length >= MAX_LIVE_PER_HOUSEHOLD) return limited(ofHousehold);
    if (live.length >= MAX_LIVE) return limited(live);
    let code: string;
    do code = Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
    while (this.#byCode.has(code) || this.#outcomes.has(code));
    const handle = `jpp_${randomBytes(32).toString('base64url')}`;
    const pairing: Pairing = {
      ...start,
      handleHash: handleHash(handle),
      code,
      createdAt: now,
      label: pairingLabel(input.userAgent),
      network: input.network,
      lastPoll: now,
      approved: false,
      approvedAt: 0,
      approverId: undefined,
    };
    this.#byHandle.set(pairing.handleHash, pairing);
    this.#byCode.set(code, pairing);
    this.#creates.increment(input.network);
    return { status: 'created', pairing: handle, code: formatCode(code), address: start.origin, expiresIn: PAIRING_LIFETIME_MS / 1000, interval: POLL_INTERVAL_SECONDS };
  }

  /** What the approval page shows of a code (P6). It decides nothing; a miss counts in the approving session's bucket. */
  public look(input: { householdId: string; origin: string; cookies: readonly string[]; code: string }): LookResult {
    const found = this.#approvable(input);
    if (found.status !== 'found') return found;
    return { status: 'found', label: found.pairing.label, createdAt: new Date(found.pairing.createdAt).toISOString() };
  }

  /**
   * THE decision (P5), in one synchronous step: the approving browser's device session live now (its one device cookie,
   * on this address), and the code live and still waiting on this address. The first approval wins: the approver signing
   * out later does not undo it, and nothing about the approver is checked again. Its TV must claim it within
   * {@link CLAIM_WINDOW_MS} (O1), or it ends. Its outcome starts as waiting. The caller has refused a request from another
   * origin before reading its body.
   */
  public approve(input: { householdId: string; origin: string; cookies: readonly string[]; code: string }): ApproveResult {
    const found = this.#approvable(input);
    if (found.status !== 'found') return found;
    const { pairing, sessionId } = found;
    const now = this.#now();
    pairing.approved = true;
    pairing.approvedAt = now;
    pairing.approverId = sessionId;
    this.#purgeOutcomes(now);
    while (this.#outcomes.size >= MAX_OUTCOMES) this.#outcomes.delete(this.#outcomes.keys().next().value as string);
    this.#outcomes.set(pairing.code, {
      householdId: pairing.householdId,
      origin: pairing.origin,
      approverId: sessionId,
      approvedAt: now,
      endsAt: Math.min(now + CLAIM_WINDOW_MS, pairing.createdAt + PAIRING_LIFETIME_MS),
      state: 'waiting',
    });
    return { status: 'approved' };
  }

  /**
   * What came of `code` (O2, O3), for the device session that approved it, on this address: waiting (not claimed yet, or
   * claimed and being saved), paired (its session was published) or failed (not claimed in time, a failed save, an
   * ending, the TV switch turned off). Also once pairing is no longer available here, as long as that session is still
   * live (the TV switch off ends no session; anything that ends household access ends it, and then it is `missing`).
   * Anyone else, any other code, and a code whose outcome is no longer kept: `missing`. It decides and changes nothing,
   * and counts no miss.
   */
  public outcome(input: { householdId: string; origin: string; cookies: readonly string[]; code: string }): OutcomeResult {
    if (this.#store.householdLogin(input.householdId)?.required !== true) return { status: 'missing' };
    const distinct = [...new Set(input.cookies)];
    const session = distinct.length === 1 ? this.#store.loginSession(input.householdId, input.origin, secretHash(distinct[0] as string)) : undefined;
    const code = normalizeCode(input.code);
    const kept = code === undefined ? undefined : this.#outcomes.get(code);
    const now = this.#now();
    if (!session || !kept || kept.householdId !== input.householdId || kept.origin !== input.origin || kept.approverId !== session.id || now - kept.approvedAt >= OUTCOME_KEEP_MS) {
      return { status: 'missing' };
    }
    if (kept.state === 'paired' || kept.state === 'failed') return { status: 'outcome', outcome: kept.state };
    if (kept.state === 'waiting') {
      // Not claimed yet: failed as soon as it can no longer be claimed (its window over, or what it was bound to changed).
      const pairing = this.#byCode.get(code as string);
      if (now >= kept.endsAt || !pairing || !pairing.approved || pairing.approverId !== kept.approverId || !this.#holds(pairing)) return { status: 'outcome', outcome: 'failed' };
    }
    return { status: 'outcome', outcome: 'waiting' };
  }

  /**
   * Whether an outcome is kept for an approval on this household's address (so that, where pairing is no longer
   * available, the gateway reads the outcome route's body only then, and otherwise answers exactly as before).
   */
  public keepsOutcome(householdId: string, origin: string): boolean {
    const now = this.#now();
    for (const kept of this.#outcomes.values()) if (kept.householdId === householdId && kept.origin === origin && now - kept.approvedAt < OUTCOME_KEEP_MS) return true;
    return false;
  }

  /**
   * A TV's claim (P7). Waiting: `waiting`. Approved: taken out of both indexes here, synchronously, so a second claim finds
   * nothing (`ended`), and returned as a ticket for pair(). Too soon after the last claim: `too_fast`, and the code stays.
   * Unknown, expired, used, another household's or another address's: `ended`, all alike.
   */
  public claim(input: { householdId: string; origin: string; handle: string }): ClaimResult {
    const now = this.#now();
    this.#purge(now);
    const pairing = HANDLE.test(input.handle) ? this.#byHandle.get(handleHash(input.handle)) : undefined;
    if (!pairing || pairing.householdId !== input.householdId || pairing.origin !== input.origin || !this.#holds(pairing)) return { status: 'ended' };
    if (now - pairing.lastPoll < MIN_POLL_GAP_MS) {
      return { status: 'too_fast', retryAfterSeconds: Math.max(1, Math.ceil((pairing.lastPoll + POLL_INTERVAL_SECONDS * 1000 - now) / 1000)) };
    }
    pairing.lastPoll = now;
    if (!pairing.approved) return { status: 'waiting' };
    this.#remove(pairing, true);
    const { householdId, origin, generation, passwordHash, token, label, code } = pairing;
    return { status: 'approved', ticket: { householdId, origin, generation, passwordHash, token, label, code, expiresAt: pairing.createdAt + PAIRING_LIFETIME_MS } };
  }

  /**
   * What came of a claimed code's session: `paired` only when the caller has just published it, in the same synchronous
   * step; otherwise (a failed save, a change, an answer that could not be delivered) `failed`. Only a claimed outcome
   * changes, once.
   */
  public settle(ticket: ClaimTicket, paired: boolean): void {
    const kept = this.#outcomes.get(ticket.code);
    if (kept && kept.state === 'claimed' && kept.householdId === ticket.householdId && kept.origin === ticket.origin) kept.state = paired ? 'paired' : 'failed';
  }

  /**
   * Records the claimed device's session as the store records an unlock's (pending, one save, then the caller publishes
   * it as it answers). The caller calls this synchronously after claim(), and publishes the grant with
   * `still: () => ticketLive(ticket) && <its answer can still be delivered>`. A failed save (`not_saved`) or a change
   * (`changed`) ends the code all the same: there is no replay.
   */
  public async pair(ticket: ClaimTicket): Promise<PairResult> {
    const secret = `jpd_${randomBytes(32).toString('base64url')}`;
    const added = await this.#store.addLoginSession({
      householdId: ticket.householdId,
      origin: ticket.origin,
      generation: ticket.generation,
      passwordHash: ticket.passwordHash,
      carrier: 'device',
      label: ticket.label,
      secretHash: secretHash(secret),
    });
    if (typeof added !== 'object') return { status: added };
    return { status: 'paired', secret, device: deviceView(added.id, added.session), grant: added };
  }

  /** The claim's final check, just before its session is published: the gates, generation, token and expiry. */
  public ticketLive(ticket: ClaimTicket): boolean {
    return this.#holds(ticket) && this.#now() < ticket.expiresAt;
  }

  /**
   * Drops every pairing of these households and their tokens, a claim being saved included, in the caller's synchronous
   * step.
   */
  public end(householdIds: Iterable<string>): void {
    for (const householdId of householdIds) {
      this.#tokens.delete(householdId);
      for (const pairing of [...this.#byHandle.values()]) if (pairing.householdId === householdId) this.#remove(pairing);
      // A claim being saved can no longer be published (its token is gone): failed now.
      for (const kept of this.#outcomes.values()) if (kept.householdId === householdId && kept.state === 'claimed') kept.state = 'failed';
    }
  }

  /** How many pairings are held now, expired ones not yet purged included (for tests). */
  public get size(): number {
    return this.#byHandle.size;
  }

  /** How many outcomes are kept now (for tests). */
  public get outcomes(): number {
    return this.#outcomes.size;
  }

  /** How many households have a token now (for tests). */
  public get tokens(): number {
    return this.#tokens.size;
  }

  /** The approving session and the pairing a code names, or why there is none; a miss is counted. */
  #approvable(input: { householdId: string; origin: string; cookies: readonly string[]; code: string }): { status: 'found'; pairing: Pairing; sessionId: string } | Miss {
    if (!this.available(input.householdId, input.origin)) return { status: 'unavailable' };
    const distinct = [...new Set(input.cookies)];
    const session = distinct.length === 1 ? this.#store.loginSession(input.householdId, input.origin, secretHash(distinct[0] as string)) : undefined;
    if (!session) return { status: 'signed_out' };
    if (this.#misses.attempts(session.id) >= MAX_MISSES) {
      return { status: 'limited', retryAfterSeconds: Math.max(1, Math.ceil(this.#misses.resetsIn(session.id) / 1000)) };
    }
    const now = this.#now();
    this.#purge(now);
    const code = normalizeCode(input.code);
    const pairing = code === undefined ? undefined : this.#byCode.get(code);
    if (!pairing || pairing.householdId !== input.householdId || pairing.origin !== input.origin || pairing.approved || !this.#holds(pairing)) {
      this.#misses.increment(session.id);
      return { status: 'missing' };
    }
    return { status: 'found', pairing, sessionId: session.id };
  }

  /** Whether what a pairing (or its start, or its ticket) was bound to still holds. */
  #holds(bound: PairingStart): boolean {
    return this.available(bound.householdId, bound.origin) && !this.#store.loginUnavailable(bound.householdId)
      && this.#store.loginGeneration(bound.householdId) === bound.generation
      && this.#store.householdLogin(bound.householdId)?.password?.hash === bound.passwordHash
      && this.#tokens.get(bound.householdId) === bound.token;
  }

  /** The household's token, made if it has none (begin only: a check never makes one). */
  #token(householdId: string): object {
    let token = this.#tokens.get(householdId);
    if (!token) this.#tokens.set(householdId, token = {});
    return token;
  }

  /**
   * Drops expired pairings, approved ones not claimed within {@link CLAIM_WINDOW_MS} (O1), and any whose household
   * changed (they could never be used again); and outcomes no longer kept.
   */
  #purge(now: number): void {
    for (const pairing of [...this.#byHandle.values()]) {
      if (pairing.createdAt + PAIRING_LIFETIME_MS <= now || (pairing.approved && pairing.approvedAt + CLAIM_WINDOW_MS <= now) || !this.#holds(pairing)) this.#remove(pairing);
    }
    this.#purgeOutcomes(now);
  }

  #purgeOutcomes(now: number): void {
    for (const [code, kept] of this.#outcomes) {
      if (now - kept.approvedAt < OUTCOME_KEEP_MS) break;
      this.#outcomes.delete(code);
    }
  }

  /** Takes a pairing out of both indexes: by its claim (`claimed`), or as it ends, which fails an approved one's outcome. */
  #remove(pairing: Pairing, claimed = false): void {
    this.#byHandle.delete(pairing.handleHash);
    if (this.#byCode.get(pairing.code) === pairing) this.#byCode.delete(pairing.code);
    const kept = pairing.approved ? this.#outcomes.get(pairing.code) : undefined;
    if (kept && kept.state === 'waiting' && kept.approverId === pairing.approverId) kept.state = claimed ? 'claimed' : 'failed';
  }
}
