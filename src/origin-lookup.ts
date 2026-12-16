/**
 * Countries of origin of single titles, for the household country filter on TMDB's own lists (trending and top rated),
 * which take no country parameter (docs/app-design.md, "Country filter"). A list entry that names its countries
 * (`origin_country`, which series carry) is judged from them; any other is looked up once in TMDB's details for the
 * title and remembered for every household alike (a title's country of origin is TMDB's data, not a household's).
 *
 * The rule is the one `with_origin_country` applies to `discover/*` rows: a title is foreign only when it names at
 * least one country and none of them is allowed, so a co-production with one allowed country stays. A title whose
 * countries are unknown, empty or could not be read is never foreign: the filter fails open, and never hides a title
 * because of an error.
 */

/** How long a title's looked-up countries are reused, for every household: a title's origin hardly ever changes. */
export const ORIGIN_COUNTRY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Titles whose countries are remembered at once, all households together (least recently used forgotten first). */
export const MAX_ORIGIN_COUNTRY_ENTRIES = 20_000;
/** Details lookups one request may start (cache misses only); titles past it are kept. */
export const MAX_ORIGIN_LOOKUPS_PER_REQUEST = 40;
/** Details lookups one household has waiting for or at TMDB at once, all its requests together. */
export const ORIGIN_LOOKUPS_PER_HOUSEHOLD = 4;
/** How long a request waits for its lookups; titles still unknown after it are kept (their lookups go on, for next time). */
export const ORIGIN_LOOKUP_DEADLINE_MS = 5_000;

const COUNTRY = /^[A-Z]{2}$/;
/** More codes than any real title has; a longer list is read only this far. */
const MAX_TITLE_COUNTRIES = 50;

function field(value: unknown, name: string): unknown {
  return value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, name) ? (value as Record<string, unknown>)[name] : undefined;
}

function codes(values: unknown[]): string[] {
  const found: string[] = [];
  for (const value of values.slice(0, MAX_TITLE_COUNTRIES)) {
    if (typeof value === 'string' && COUNTRY.test(value) && !found.includes(value)) found.push(value);
  }
  return found;
}

/**
 * The countries a list entry names itself (`origin_country`, which TMDB's series carry and its movies usually do not),
 * or undefined when it names none, so its details have to be looked up.
 */
export function listedOriginCountries(entry: unknown): string[] | undefined {
  const listed = field(entry, 'origin_country');
  const found = Array.isArray(listed) ? codes(listed) : [];
  return found.length ? found : undefined;
}

/**
 * A title's countries of origin from TMDB's movie or series details: `origin_country`, or else the
 * `production_countries` codes. Empty when it names neither (unknown: never foreign).
 */
export function detailsOriginCountries(details: unknown): string[] {
  const origin = field(details, 'origin_country');
  const fromOrigin = Array.isArray(origin) ? codes(origin) : [];
  if (fromOrigin.length) return fromOrigin;
  const production = field(details, 'production_countries');
  return Array.isArray(production) ? codes(production.map((country) => field(country, 'iso_3166_1'))) : [];
}

/** Whether a title from `countries` is foreign to a household allowing `allowed`: it names some, and none is allowed. */
export function isForeign(countries: readonly string[] | undefined, allowed: ReadonlySet<string>): boolean {
  return Boolean(countries?.length) && !countries!.some((country) => allowed.has(country));
}

/**
 * At most `limit` tasks running at once, the rest waiting their turn in order; one per household (see
 * {@link ORIGIN_LOOKUPS_PER_HOUSEHOLD}), so one household's lookups never take more than a few of its own TMDB queue
 * places, however many rows it opens at once.
 */
export class TaskLimit {
  #running = 0;
  readonly #waiting: Array<() => void> = [];

  public constructor(private readonly limit: number) {}

  /** Whether nothing runs or waits. */
  public get idle(): boolean {
    return this.#running === 0 && this.#waiting.length === 0;
  }

  /** Runs `task` in its turn; `skip` is asked as its turn comes, and a task it says to skip never runs (undefined). */
  public async run<T>(task: () => Promise<T>, skip: () => boolean = () => false): Promise<T | undefined> {
    if (this.#running >= this.limit) await new Promise<void>((resolve) => this.#waiting.push(resolve));
    else this.#running += 1;
    try {
      return skip() ? undefined : await task();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#running -= 1;
    }
  }
}
