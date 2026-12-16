import { SWITCHES, UNRATED_TYPES, ids } from './kids-restrictions.js';
export const MANAGED_KEYS = ['EnableAllFolders', 'EnabledFolders', 'MaxParentalRating', 'MaxParentalSubRating', 'BlockUnratedItems', ...SWITCHES];
export const normalizedIdKey = (id) => id.replace(/-/g, '').toLowerCase();
export function snapshot(policy) {
    return structuredClone(Object.fromEntries(MANAGED_KEYS.filter(k => Object.hasOwn(policy, k)).map(k => [k, policy[k]])));
}
export function template(r, supportsSubRating, libraries) {
    return { EnableAllFolders: false, EnabledFolders: r.libraries.included.map(id => libraries.find(l => normalizedIdKey(l.id) === normalizedIdKey(id))?.id ?? id), MaxParentalRating: r.maxParentalRating?.score ?? null,
        ...(supportsSubRating ? { MaxParentalSubRating: r.maxParentalRating?.subScore ?? null } : {}), BlockUnratedItems: r.blockUnratedItems, ...r.switches };
}
export function comparable(key, value) {
    if (key === 'MaxParentalRating' || key === 'MaxParentalSubRating')
        return value ?? null;
    if (Array.isArray(value))
        return [...new Set(value.map(v => key === 'EnabledFolders' ? normalizedIdKey(String(v)) : v))].sort();
    return value;
}
export function differences(current, target) {
    return MANAGED_KEYS.filter(key => JSON.stringify(comparable(key, current[key])) !== JSON.stringify(comparable(key, target[key]))).map(field => ({ field, current: current[field], target: target[field] }));
}
export function looser(field, current, applied) {
    if (field === 'EnabledFolders')
        return Array.isArray(current) && current.some(id => !Array.isArray(applied) || !applied.some(old => normalizedIdKey(String(old)) === normalizedIdKey(String(id))));
    if (field === 'BlockUnratedItems')
        return Array.isArray(applied) && applied.some(v => !Array.isArray(current) || !current.includes(v));
    if (field === 'MaxParentalRating' || field === 'MaxParentalSubRating') {
        const ceiling = comparable(field, applied), actual = comparable(field, current);
        return ceiling !== null && (actual === null || Number(actual) > Number(ceiling));
    }
    return current === true && applied !== true;
}
/** Missing baseline keys are removed again; every unmanaged key comes from the fresh GET. */
export function mergeManaged(fresh, managed) {
    const result = { ...fresh };
    for (const key of MANAGED_KEYS) {
        if (Object.hasOwn(managed, key))
            result[key] = managed[key];
        else
            delete result[key];
    }
    return result;
}
export function validateManaged(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return false;
    return Object.entries(value).every(([key, v]) => {
        if (!MANAGED_KEYS.includes(key))
            return false;
        if (key === 'BlockUnratedItems')
            return Array.isArray(v) && v.every(t => UNRATED_TYPES.includes(t));
        if (key === 'EnabledFolders') {
            try {
                ids(v);
                return true;
            }
            catch {
                return false;
            }
        }
        if (key.startsWith('MaxParental'))
            return v === null || typeof v === 'number' && Number.isFinite(v) && v >= 0;
        return typeof v === 'boolean';
    });
}
const record = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const date = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));
export function validPolicyState(value) {
    if (!record(value))
        return false;
    try {
        ids([value.householdId]);
    }
    catch {
        return false;
    }
    const drift = value.drift, adopted = value.adopted;
    return typeof value.appliedRevision === 'number' && Number.isSafeInteger(value.appliedRevision) && value.appliedRevision >= 0
        && date(value.appliedAt) && validateManaged(value.baseline) && validateManaged(value.applied)
        && (drift === undefined || record(drift) && Array.isArray(drift.fields) && drift.fields.every(f => MANAGED_KEYS.includes(f)) && typeof drift.looser === 'boolean' && date(drift.detectedAt))
        && (adopted === undefined || record(adopted) && date(adopted.at) && record(adopted.by) && adopted.by.kind === 'root');
}
export function validLibraryNotices(value) {
    if (!record(value))
        return false;
    try {
        ids(Object.keys(value));
    }
    catch {
        return false;
    }
    return Object.values(value).every(v => record(v) && typeof v.name === 'string' && date(v.firstSeenAt) && (v.dismissedAt === undefined || date(v.dismissedAt)));
}
