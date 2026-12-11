import type { JellyfinItem, JellyfinPolicy } from './types.js';

export const UNRATED_TYPES = ['Movie', 'Series', 'Trailer', 'Music', 'Book', 'LiveTvChannel', 'LiveTvProgram', 'ChannelContent', 'Other'] as const;
export type UnratedItem = typeof UNRATED_TYPES[number];
export const SWITCHES = ['EnableLiveTvManagement', 'EnableLiveTvAccess', 'EnablePublicSharing', 'EnableSharedDeviceControl', 'EnableRemoteControlOfOtherUsers', 'EnableContentDeletion'] as const;
export type Actor = { kind: 'root' };
export interface KidsRestrictions {
  revision: number;
  basedOn?: { presetId?: string; importedFromUserId?: string };
  libraries: { included: string[]; reviewed: Record<string, { name: string; included: boolean; decidedAt: string }> };
  maxParentalRating: { score: number; subScore?: number | null; label: string } | null;
  blockUnratedItems: UnratedItem[];
  switches: Record<typeof SWITCHES[number], boolean>;
  householdApp: { getThis: boolean; discover: boolean };
  updatedAt: string;
  updatedBy: Actor;
}
export interface ParentalRating { Name: string; Value?: number; SubScore?: number; }
export interface SurveyLibrary { id: string; name: string; collectionType: string; items: JellyfinItem[]; }
export interface SurveySnapshot { libraries: SurveyLibrary[]; ratings: ParentalRating[]; usRatings?: ParentalRating[]; }
export const offSwitches = () => Object.fromEntries(SWITCHES.map(key => [key, false])) as KidsRestrictions['switches'];
/** Normalize metadata labels without mistaking a rating such as PG-13 for a country prefix. */
export function normalizeRatingLabel(label: string): string {
  return label.trim().replace(/^(?!(?:PG|TV)-)[a-z]{2}-/i, '').trim().toUpperCase();
}
export function isUnratedLabel(label: string): boolean {
  return ['', 'NR', 'UNRATED', 'NOT RATED', 'N/A'].includes(normalizeRatingLabel(label));
}

export function presets(ratings: ParentalRating[]) {
  return [['little-kids', 'Little kids', 7], ['kids', 'Kids', 10], ['tween', 'Tween', 13]].map(([id, name, value]) => {
    const score = value as number;
    const match = ratings.filter((r): r is ParentalRating & { Value: number } => typeof r.Value === 'number' && Number.isFinite(r.Value) && !isUnratedLabel(r.Name)).sort((a, b) => Math.abs(a.Value - score) - Math.abs(b.Value - score) || a.Value - b.Value)[0];
    return { id, name, maxParentalRating: { score: match?.Value ?? score, label: match?.Name ?? String(score) }, blockUnratedItems: id === 'little-kids' ? UNRATED_TYPES.filter(type => type !== 'Music' && type !== 'Book') : ['Movie', 'Series'], switches: offSwitches(), householdApp: { getThis: false, discover: false } };
  });
}
export function survey(snapshot: SurveySnapshot, maxScore: number | null, blocked: readonly string[], maxSubScore: number | null = null) {
  const ratingScores = (ratings: ParentalRating[]) => {
    const exact = new Map<string, { score: number; subScore: number } | undefined>(), normalized = new Map<string, { score: number; subScore: number } | undefined>();
    for (const r of ratings.filter(r => !isUnratedLabel(r.Name))) {
      const score = typeof r.Value === 'number' && Number.isFinite(r.Value) ? { score: r.Value, subScore: r.SubScore ?? 0 } : undefined;
      exact.set(r.Name.trim().toUpperCase(), score); normalized.set(normalizeRatingLabel(r.Name), score);
    }
    return { exact, normalized };
  };
  const scores = ratingScores(snapshot.ratings), usScores = ratingScores(snapshot.usRatings ?? []);
  return snapshot.libraries.map(library => {
    const histogram = new Map<string, number>();
    let unrated = 0, aboveMax = 0, hiddenUnrated = 0, adult = 0, sports = 0;
    const sportsPattern = /\b(?:sports?|wrestling|ufc)\b/i;
    for (const item of library.items) {
      const label = typeof item.OfficialRating === 'string' ? item.OfficialRating : '';
      histogram.set(label || '(unrated)', (histogram.get(label || '(unrated)') ?? 0) + 1);
      const normalized = normalizeRatingLabel(label);
      const exact = label.trim().toUpperCase();
      const score = isUnratedLabel(label) ? undefined : scores.exact.has(exact) ? scores.exact.get(exact) : usScores.exact.has(exact) ? usScores.exact.get(exact) : scores.normalized.has(normalized) ? scores.normalized.get(normalized) : usScores.normalized.get(normalized);
      if (score === undefined) {
        unrated++;
        if (blocked.includes(item.Type === 'Video' ? 'Other' : item.Type === 'MusicAlbum' || item.Type === 'Audio' ? 'Music' : item.Type ?? 'Other')) hiddenUnrated++;
      } else {
        if (maxScore !== null && (score.score > maxScore || score.score === maxScore && maxSubScore !== null && score.subScore > maxSubScore)) aboveMax++;
        if (score.score >= 17) adult++;
      }
      if (Array.isArray(item.Genres) && item.Genres.some(g => typeof g === 'string' && sportsPattern.test(g))) sports++;
    }
    const count = library.items.length;
    const flags: string[] = [];
    const kind = library.collectionType.toLowerCase();
    // Defensive: ordinary Jellyfin virtual folders omit Live TV; channels use /LiveTv/Channels.
    // EnableLiveTvAccess is managed separately and defaults to false.
    if (/livetv|live_tv/.test(kind)) flags.push('live_tv');
    if (/music/.test(kind)) flags.push('music');
    if (sportsPattern.test(library.name) || (count > 0 && sports > count / 2)) flags.push('sports_like');
    if (/adult|xxx|porn/i.test(library.name) || (count > 0 && adult > count / 2)) flags.push('adult_like');
    if (count && unrated > count / 2) flags.push('mostly_unrated');
    if (kind === 'boxsets') flags.push('boxsets');
    const hidden = aboveMax + hiddenUnrated;
    return { id: library.id, name: library.name, collectionType: kind, itemCount: count, ratingHistogram: Object.fromEntries(histogram), unratedCount: unrated, unratedShare: count ? unrated / count : 0, aboveMax, hiddenByRating: aboveMax, hiddenByUnrated: hiddenUnrated, estimatedHidden: hidden, flags, warnings: flags.includes('mostly_unrated') ? [`Block unrated hides ${unrated} of ${count} here`] : [], suggested: ['movies', 'tvshows', 'homevideos', 'boxsets'].includes(kind) && !flags.some(f => ['sports_like', 'adult_like', 'live_tv'].includes(f)) && count > hidden };
  });
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('restrictions must be an object');
  return value as Record<string, unknown>;
}
function only(value: Record<string, unknown>, keys: readonly string[]) { if (Object.keys(value).some(k => !keys.includes(k))) throw new Error('invalid restrictions field'); }
function text(value: unknown): string { if (typeof value !== 'string' || !value.trim() || value.length > 500) throw new Error('invalid restrictions string'); return value; }
export function ids(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 10000 || value.some(id => typeof id !== 'string' || (!/^[a-zA-Z0-9_-]{1,128}$/.test(id) || ['__proto__', 'constructor', 'prototype'].includes(id.toLowerCase())))) throw new Error('invalid IDs');
  return [...new Set(value)] as string[];
}
export function validateRestrictions(input: unknown): KidsRestrictions {
  const v = object(input);
  only(v, ['revision', 'basedOn', 'libraries', 'maxParentalRating', 'blockUnratedItems', 'switches', 'householdApp', 'updatedAt', 'updatedBy']);
  if (v.revision !== undefined && (!Number.isSafeInteger(v.revision) || (v.revision as number) < 0)) throw new Error('invalid revision');
  if (v.updatedAt !== undefined && v.updatedAt !== '' && (typeof v.updatedAt !== 'string' || !Number.isFinite(Date.parse(v.updatedAt)))) throw new Error('invalid updatedAt');
  if (v.updatedBy !== undefined) { const actor = object(v.updatedBy); only(actor, ['kind']); if (actor.kind !== 'root') throw new Error('invalid actor'); }
  const libraries = object(v.libraries); only(libraries, ['included', 'reviewed']);
  const included = ids(libraries.included), reviewed: KidsRestrictions['libraries']['reviewed'] = {};
  for (const [id, raw] of Object.entries(object(libraries.reviewed))) {
    ids([id]); const entry = object(raw); only(entry, ['name', 'included', 'decidedAt']);
    if (typeof entry.included !== 'boolean' || included.includes(id) !== entry.included) throw new Error('invalid library review');
    const decidedAt = text(entry.decidedAt); if (!Number.isFinite(Date.parse(decidedAt))) throw new Error('invalid review date');
    reviewed[id] = { name: text(entry.name), included: entry.included, decidedAt };
  }
  let max: KidsRestrictions['maxParentalRating'] = null;
  if (v.maxParentalRating !== null) {
    const rating = object(v.maxParentalRating); only(rating, ['score', 'subScore', 'label']);
    for (const score of [rating.score, ...(rating.subScore == null ? [] : [rating.subScore])]) if (typeof score !== 'number' || !Number.isFinite(score) || score < 0) throw new Error('invalid rating score');
    max = { score: rating.score as number, label: text(rating.label), ...(rating.subScore !== undefined ? { subScore: rating.subScore as number | null } : {}) };
  }
  if (!Array.isArray(v.blockUnratedItems) || v.blockUnratedItems.some(t => !UNRATED_TYPES.includes(t))) throw new Error('invalid unrated types');
  const switches = object(v.switches); only(switches, SWITCHES);
  if (SWITCHES.some(k => typeof switches[k] !== 'boolean')) throw new Error('invalid switches');
  const app = object(v.householdApp); only(app, ['getThis', 'discover']);
  if (typeof app.getThis !== 'boolean' || typeof app.discover !== 'boolean') throw new Error('invalid householdApp switches');
  let basedOn: KidsRestrictions['basedOn'];
  if (v.basedOn !== undefined) { const b = object(v.basedOn); only(b, ['presetId', 'importedFromUserId']); basedOn = { ...(b.presetId !== undefined ? { presetId: text(b.presetId) } : {}), ...(b.importedFromUserId !== undefined ? { importedFromUserId: ids([b.importedFromUserId])[0]! } : {}) }; }
  return { revision: 0, ...(basedOn ? { basedOn } : {}), libraries: { included, reviewed }, maxParentalRating: max, blockUnratedItems: [...new Set(v.blockUnratedItems)] as UnratedItem[], switches: switches as KidsRestrictions['switches'], householdApp: app as KidsRestrictions['householdApp'], updatedAt: '', updatedBy: { kind: 'root' } };
}
export function importPolicy(userId: string, policy: JellyfinPolicy, snapshot: SurveySnapshot): KidsRestrictions {
  if (policy.IsAdministrator) throw new Error('invalid import: cannot import a Jellyfin administrator');
  const included = policy.EnableAllFolders === true ? snapshot.libraries.map(l => l.id) : ids(policy.EnabledFolders ?? []).map(id => snapshot.libraries.find(l => l.id.replace(/-/g, '').toLowerCase() === id.replace(/-/g, '').toLowerCase())?.id ?? id);
  const score = policy.MaxParentalRating;
  const now = new Date().toISOString();
  return validateRestrictions({ basedOn: { importedFromUserId: userId }, libraries: { included, reviewed: Object.fromEntries(snapshot.libraries.map(l => [l.id, { name: l.name, included: included.some(id => id.replace(/-/g, '').toLowerCase() === l.id.replace(/-/g, '').toLowerCase()), decidedAt: now }])) }, maxParentalRating: score == null ? null : { score, label: snapshot.ratings.find(r => r.Value === score)?.Name ?? String(score), ...(policy.MaxParentalSubRating !== undefined ? { subScore: policy.MaxParentalSubRating } : policy.SubRating !== undefined ? { subScore: policy.SubRating } : {}) }, blockUnratedItems: policy.BlockUnratedItems ?? [], switches: Object.fromEntries(SWITCHES.map(k => [k, policy[k] ?? false])), householdApp: { getThis: false, discover: false } });
}
