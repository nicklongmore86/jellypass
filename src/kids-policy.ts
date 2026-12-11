import { SWITCHES, UNRATED_TYPES, ids, type KidsRestrictions } from './kids-restrictions.js';
import type { JellyfinPolicy } from './types.js';

export const MANAGED_KEYS = ['EnableAllFolders', 'EnabledFolders', 'MaxParentalRating', 'MaxParentalSubRating', 'BlockUnratedItems', ...SWITCHES] as const;
export type ManagedPolicy = Partial<Record<typeof MANAGED_KEYS[number], unknown>>;
export interface KidsProfilePolicyState {
  householdId: string;
  appliedRevision: number;
  appliedAt: string;
  applied: ManagedPolicy;
  baseline: ManagedPolicy;
  drift?: { fields: string[]; looser: boolean; detectedAt: string };
  adopted?: { at: string; by: { kind: 'root' } };
}
export type LibraryNotices = Record<string, { name: string; firstSeenAt: string; dismissedAt?: string }>;
export const normalizedIdKey = (id: string) => id.replace(/-/g, '').toLowerCase();
export const libraryKey = normalizedIdKey;
export function snapshot(policy: JellyfinPolicy): ManagedPolicy {
  return structuredClone(Object.fromEntries(MANAGED_KEYS.filter(k => Object.hasOwn(policy, k)).map(k => [k, policy[k]])));
}
export function template(r: KidsRestrictions, supportsSubRating: boolean, libraries: { id: string }[]): ManagedPolicy {
  return { EnableAllFolders: false, EnabledFolders: r.libraries.included.map(id => libraries.find(l => libraryKey(l.id) === libraryKey(id))?.id ?? id), MaxParentalRating: r.maxParentalRating?.score ?? null,
    ...(supportsSubRating ? { MaxParentalSubRating: r.maxParentalRating?.subScore ?? null } : {}), BlockUnratedItems: r.blockUnratedItems, ...r.switches };
}
export function comparable(key: string, value: unknown): unknown {
  if (key === 'MaxParentalRating' || key === 'MaxParentalSubRating') return value ?? null;
  if (Array.isArray(value)) return [...new Set(value.map(v => key === 'EnabledFolders' ? libraryKey(String(v)) : v))].sort();
  return value;
}
export function differences(current: ManagedPolicy, target: ManagedPolicy) {
  return MANAGED_KEYS.filter(key => JSON.stringify(comparable(key, current[key])) !== JSON.stringify(comparable(key, target[key]))).map(field => ({ field, current: current[field], target: target[field] }));
}
export function looser(field: string, current: unknown, applied: unknown): boolean {
  if (field === 'EnabledFolders') return Array.isArray(current) && current.some(id => !Array.isArray(applied) || !applied.some(old => libraryKey(String(old)) === libraryKey(String(id))));
  if (field === 'BlockUnratedItems') return Array.isArray(applied) && applied.some(v => !Array.isArray(current) || !current.includes(v));
  if (field === 'MaxParentalRating' || field === 'MaxParentalSubRating') {
    const ceiling = comparable(field, applied), actual = comparable(field, current);
    return ceiling !== null && (actual === null || Number(actual) > Number(ceiling));
  }
  return current === true && applied !== true;
}
/** Missing baseline keys are removed again; every unmanaged key comes from the fresh GET. */
export function mergeManaged(fresh: JellyfinPolicy, managed: ManagedPolicy): JellyfinPolicy {
  const result = { ...fresh };
  for (const key of MANAGED_KEYS) { if (Object.hasOwn(managed, key)) result[key] = managed[key]; else delete result[key]; }
  return result;
}
export function validateManaged(value: unknown): value is ManagedPolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.entries(value).every(([key, v]) => {
    if (!(MANAGED_KEYS as readonly string[]).includes(key)) return false;
    if (key === 'BlockUnratedItems') return Array.isArray(v) && v.every(t => (UNRATED_TYPES as readonly unknown[]).includes(t));
    if (key === 'EnabledFolders') { try { ids(v); return true; } catch { return false; } }
    if (key.startsWith('MaxParental')) return v === null || typeof v === 'number' && Number.isFinite(v) && v >= 0;
    return typeof v === 'boolean';
  });
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const date = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));
export function validPolicyState(value: unknown): boolean {
  if (!record(value)) return false;
  try { ids([value.householdId]); } catch { return false; }
  const drift = value.drift, adopted = value.adopted;
  return typeof value.appliedRevision === 'number' && Number.isSafeInteger(value.appliedRevision) && value.appliedRevision >= 0
    && date(value.appliedAt) && validateManaged(value.baseline) && validateManaged(value.applied)
    && (drift === undefined || record(drift) && Array.isArray(drift.fields) && drift.fields.every(f => (MANAGED_KEYS as readonly unknown[]).includes(f)) && typeof drift.looser === 'boolean' && date(drift.detectedAt))
    && (adopted === undefined || record(adopted) && date(adopted.at) && record(adopted.by) && adopted.by.kind === 'root');
}
export function validLibraryNotices(value: unknown): boolean {
  if (!record(value)) return false;
  try { ids(Object.keys(value)); } catch { return false; }
  return Object.values(value).every(v => record(v) && typeof v.name === 'string' && date(v.firstSeenAt) && (v.dismissedAt === undefined || date(v.dismissedAt)));
}
