export interface AttemptCounterOptions {
  windowMs: number;
  /** Most clients tracked at once; the oldest window is evicted to admit a new client. */
  maxKeys: number;
  now?: () => number;
}

/**
 * Per-client attempt counts over a fixed window, in bounded memory. A client's window starts with its first counted
 * attempt. Every window has the same length and a new window is inserted at the end of the map, so the map stays ordered
 * by expiry: each access drops expired windows from the front, and a full map evicts the window that ends soonest.
 */
export class AttemptCounter {
  readonly #windows = new Map<string, { attempts: number; resetsAt: number }>();
  readonly #windowMs: number;
  readonly #maxKeys: number;
  readonly #now: () => number;

  public constructor(options: AttemptCounterOptions) {
    this.#windowMs = options.windowMs;
    this.#maxKeys = Math.max(1, options.maxKeys);
    this.#now = options.now ?? Date.now;
  }

  public get size(): number {
    this.#expire(this.#now());
    return this.#windows.size;
  }

  public attempts(key: string): number {
    const now = this.#now();
    this.#expire(now);
    const window = this.#windows.get(key);
    return window && window.resetsAt > now ? window.attempts : 0;
  }

  public increment(key: string): number {
    const now = this.#now();
    this.#expire(now);
    const window = this.#windows.get(key);
    if (window && window.resetsAt > now) return ++window.attempts;
    this.#windows.delete(key);
    while (this.#windows.size >= this.#maxKeys) {
      this.#windows.delete(this.#windows.keys().next().value as string);
    }
    this.#windows.set(key, { attempts: 1, resetsAt: now + this.#windowMs });
    return 1;
  }

  /** Milliseconds until the key's current window ends (its count starts again from 0), or 0 when it has none. */
  public resetsIn(key: string): number {
    const now = this.#now();
    const window = this.#windows.get(key);
    return window && window.resetsAt > now ? window.resetsAt - now : 0;
  }

  public delete(key: string): void {
    this.#windows.delete(key);
  }

  #expire(now: number): void {
    for (const [key, window] of this.#windows) {
      if (window.resetsAt > now) return;
      this.#windows.delete(key);
    }
  }
}

/** Places to wait in: at most `perKey` for one key, and `total` in all. Holds nothing for a key nobody waits under. */
export class WaitingPlaces {
  readonly #taken = new Map<string, number>();
  readonly #perKey: number;
  readonly #total: number;
  #size = 0;

  public constructor(options: { perKey: number; total: number }) {
    this.#perKey = options.perKey;
    this.#total = options.total;
  }

  public get size(): number {
    return this.#size;
  }

  /** Takes a place and returns what gives it back (once, however often it is called); undefined when none is free. */
  public take(key: string): (() => void) | undefined {
    const taken = this.#taken.get(key) ?? 0;
    if (taken >= this.#perKey || this.#size >= this.#total) return undefined;
    this.#taken.set(key, taken + 1);
    this.#size += 1;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.#size -= 1;
      const left = (this.#taken.get(key) as number) - 1;
      if (left > 0) this.#taken.set(key, left);
      else this.#taken.delete(key);
    };
  }
}

/**
 * The client networks each household's members were seen on within `ttlMs`, at most `perHousehold` for each: a full one
 * forgets the network seen longest ago, and never another household's.
 */
export class KnownNetworks {
  readonly #households = new Map<string, Map<string, number>>();
  readonly #perHousehold: number;
  readonly #ttlMs: number;
  readonly #now: () => number;

  public constructor(options: { perHousehold: number; ttlMs: number; now?: () => number }) {
    this.#perHousehold = options.perHousehold;
    this.#ttlMs = options.ttlMs;
    this.#now = options.now ?? Date.now;
  }

  public has(householdId: string, network: string): boolean {
    return (this.#households.get(householdId)?.get(network) ?? -Infinity) > this.#now();
  }

  public add(householdId: string, network: string): void {
    const networks = this.#households.get(householdId) ?? new Map<string, number>();
    this.#households.set(householdId, networks);
    // Kept in the order they were last seen.
    networks.delete(network);
    networks.set(network, this.#now() + this.#ttlMs);
    if (networks.size > this.#perHousehold) networks.delete(networks.keys().next().value as string);
  }
}
