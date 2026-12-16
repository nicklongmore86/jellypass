/**
 * The household country filter for Discover browse rows (docs/app-design.md, "Country filter"). One setting per
 * household (GrantState.householdOriginFilters), off unless an administrator turns it on: a list of allowed countries of
 * origin, ISO 3166-1 alpha-2 codes. With it on, the TMDB `discover/*` rows ask TMDB only for titles from one of those
 * countries (`with_origin_country`, `|` = OR), so a co-production counts as foreign only when none of its countries is
 * allowed. Search, title pages, collections and "Get this" are never filtered.
 */

/**
 * The countries the admin page's picker starts with when an administrator turns the filter on for a household (they
 * can add or remove any): the English-speaking countries the owner chose. Never applied on its own: a household with no
 * saved list is unfiltered.
 */
export const DEFAULT_ALLOWED_ORIGIN_COUNTRIES: readonly string[] = Object.freeze(['US', 'GB', 'CA', 'AU', 'IE', 'NZ']);

/** The most countries one household's list may hold. */
export const MAX_ORIGIN_COUNTRIES = 100;

/** Every officially assigned ISO 3166-1 alpha-2 code (249), the only codes a list may hold. */
export const ISO_COUNTRY_CODES: ReadonlySet<string> = new Set((
  'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ '
  + 'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR '
  + 'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO '
  + 'JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR '
  + 'MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO '
  + 'RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV '
  + 'TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'
).split(' '));

/**
 * An administrator's list as stored: each entry trimmed and upper-cased, duplicates dropped (first kept), in the order
 * given. Throws (a 400 on the admin listener) for anything but an array of at most {@link MAX_ORIGIN_COUNTRIES} ISO
 * 3166-1 alpha-2 codes. An empty list turns the filter off.
 */
export function normalizeOriginCountries(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('countries must be an array of ISO 3166-1 alpha-2 country codes');
  const countries: string[] = [];
  for (const entry of value) {
    const code = typeof entry === 'string' ? entry.trim().toUpperCase() : '';
    if (!ISO_COUNTRY_CODES.has(code)) throw new Error(`countries must contain only ISO 3166-1 alpha-2 country codes: ${JSON.stringify(String(entry)).slice(0, 12)} is invalid`);
    if (!countries.includes(code)) countries.push(code);
  }
  if (countries.length > MAX_ORIGIN_COUNTRIES) throw new Error(`countries must contain at most ${MAX_ORIGIN_COUNTRIES} countries`);
  return countries;
}

/**
 * Whether a state file's householdOriginFilters is well formed: a map of entries whose `countries` is a non-empty list
 * as {@link normalizeOriginCountries} stores it (upper case, known, no duplicates, within the limit). Other fields of an
 * entry are left alone, for a later build to add.
 */
export function validOriginFilters(value: unknown): boolean {
  const isRecord = (entry: unknown): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry);
  if (!isRecord(value)) return false;
  return Object.values(value).every((filter) => {
    if (!isRecord(filter) || !Array.isArray(filter.countries) || filter.countries.length === 0) return false;
    try {
      const stored = normalizeOriginCountries(filter.countries);
      return stored.length === filter.countries.length && stored.every((code, index) => code === (filter.countries as unknown[])[index]);
    } catch {
      return false;
    }
  });
}
