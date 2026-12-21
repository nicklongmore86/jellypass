import { normalizedIdKey as personKey } from './kids-policy.js';
import { deviceHash } from './kids-scope.js';
import type { GrantRecord, GrantState } from './types.js';

/** What JellyPass's state holds about one person: for an administrator to recognize an account Jellyfin no longer has. */
export interface PersonRecords {
  /** Their Jellyfin user ID, as the state has it. */
  userId: string;
  /** The households that list them. */
  groupIds: string[];
  /** Titles whose grant names them: a request of theirs, by hand, or a join they made. */
  titles: number;
  /** Household app records of what they asked for. */
  requests: number;
}

/** What forgetPersonIn does with the titles only they are on, and with what they asked for and has not been granted. */
export interface ForgetPerson {
  unrestricted: 'keep' | 'release';
  /** Seerr requests of theirs to hold for nobody should they still be granted (see AppWithdrawal). */
  withdraw: Array<{ requestId: string; mediaType: 'movie' | 'tv'; tmdbId: number; titleHold: boolean; createdAt: string }>;
  /** Seerr requests of theirs that a safety tombstone covers only by their ID (see AppSafetyTombstone). */
  covered: Array<{ requestId: string; mediaType: 'movie' | 'tv'; tmdbId: number }>;
  /** No Seerr is configured to say what they asked for (see GrantState.forgottenWithoutSeerrAt). */
  requestsUnknown?: boolean;
}

/** The requester a record keeps once its own is forgotten: nobody (see UNKNOWN_REQUESTER in store.ts). */
const NOBODY = '';

/** Everyone the state names by Jellyfin user ID, wherever it does. */
export function peopleIn(state: GrantState): PersonRecords[] {
  const people = new Map<string, { userId: string; groupIds: Set<string>; titles: Set<string>; requests: number }>();
  const add = (userId: string | undefined) => {
    if (!userId) return undefined;
    const key = personKey(userId);
    const known = people.get(key) ?? { userId, groupIds: new Set(), titles: new Set(), requests: 0 };
    people.set(key, known);
    return known;
  };
  const asked = (userId: string | undefined) => { const person = add(userId); if (person) person.requests += 1; };
  for (const group of Object.values(state.groups)) for (const id of group.userIds) add(id)?.groupIds.add(group.id);
  for (const grant of Object.values(state.grants)) {
    for (const id of [...Object.values(grant.requests), ...grant.manualUserIds, ...(grant.joins ?? []).map((join) => join.userId)]) add(id)?.titles.add(grant.itemId);
  }
  state.passwordlessUserIds.forEach(add);
  for (const removals of Object.values(state.removedAccess ?? {})) removals.userIds?.forEach(add);
  for (const kids of Object.values(state.householdKids ?? {})) kids.profileIds.forEach(add);
  Object.keys(state.kidsProfilePolicies ?? {}).forEach(add);
  for (const restrictions of Object.values(state.kidsRestrictions ?? {})) add(restrictions.basedOn?.importedFromUserId);
  for (const record of Object.values(state.appRequests ?? {})) asked(record.jellyfinUserId);
  for (const intent of Object.values(state.appRequestIntents ?? {})) asked(intent.jellyfinUserId);
  for (const tombstone of Object.values(state.appSafetyTombstones ?? {})) asked(tombstone.jellyfinUserId);
  for (const withdrawal of Object.values(state.appWithdrawals ?? {})) asked(withdrawal.requesterId);
  for (const event of state.deferredWebhooks ?? []) asked(event.request.requestedBy?.jellyfinUserId);
  // Last: these are kept by key, without the ID's dashes.
  for (const members of Object.values(state.appHiddenTitles ?? {})) Object.keys(members).forEach(add);
  return [...people.values()]
    .map(({ userId, groupIds, titles, requests }) => ({ userId, groupIds: [...groupIds].sort(), titles: titles.size, requests }))
    .sort((left, right) => left.userId.localeCompare(right.userId));
}

/** The items whose grant is active only through this person: without them (and unless kept restricted) they are public. */
export function itemsOnlyFor(state: GrantState, userId: string): string[] {
  const is = samePerson(userId);
  return Object.values(state.grants)
    .filter((grant) => grant.active && namesOwner(grant, is) && grant.groupIds.length === 0 && grant.manualUserIds.every(is)
      && Object.values(grant.requests).every(is) && !Object.hasOwn(state.keptRestricted ?? {}, grant.itemId))
    .map((grant) => grant.itemId)
    .sort();
}

/**
 * Takes a person out of every record of the state, in place: their own entries are deleted, and a record that still
 * decides something for others keeps deciding it without naming them (a request on a grant, a household app record, a
 * withdrawal, a safety tombstone). No title becomes public through it, except those itemsOnlyFor gives with `release`,
 * whose grants it leaves inactive, to be reconciled: it returns them. The store settles what follows from it (owners,
 * the entries of members who left). The person must have no request intent: one still decides whose request it is.
 */
export function forgetPersonIn(state: GrantState, userId: string, change: ForgetPerson): GrantRecord[] {
  const is = samePerson(userId);
  const others = (ids: string[]) => ids.filter((id) => !is(id));
  const now = new Date().toISOString();
  const only = new Set(itemsOnlyFor(state, userId));
  const released: GrantRecord[] = [];

  for (const group of Object.values(state.groups)) {
    if (group.userIds.some(is)) Object.assign(group, { userIds: others(group.userIds), updatedAt: now });
  }
  for (const grant of Object.values(state.grants)) {
    if (grant.sync.lastError && mentions(grant.sync.lastError, userId)) delete grant.sync.lastError;
    const joins = grant.joins?.filter((join) => !is(join.userId));
    if (!namesOwner(grant, is) && joins?.length === grant.joins?.length) continue;
    const release = change.unrestricted === 'release' && only.has(grant.itemId);
    if (release) {
      // Handled, so no replay or backfill grants them again.
      state.handledRequestIds = [...new Set([...(state.handledRequestIds ?? []), ...Object.keys(grant.requests)])];
      Object.assign(grant, { active: false, requests: {} });
      released.push(grant);
    } else grant.requests = Object.fromEntries(Object.entries(grant.requests).map(([id, requester]) => [id, is(requester) ? NOBODY : requester]));
    grant.manualUserIds = others(grant.manualUserIds);
    if (joins?.length) grant.joins = joins;
    else delete grant.joins;
    grant.updatedAt = now;
  }
  if (change.unrestricted === 'keep' && only.size > 0) {
    const kept = { groupId: '', groupName: 'a removed person', at: now };
    state.keptRestricted = { ...state.keptRestricted, ...Object.fromEntries([...only].map((itemId) => [itemId, { ...kept }])) };
  }

  state.passwordlessUserIds = others(state.passwordlessUserIds);
  for (const [itemId, { userIds, ...removals }] of Object.entries(state.removedAccess ?? {})) {
    const left = others(userIds ?? []);
    if (left.length > 0 || removals.groupIds) state.removedAccess![itemId] = { ...(left.length > 0 ? { userIds: left } : {}), ...removals };
    else delete state.removedAccess![itemId];
  }
  if (Object.keys(state.removedAccess ?? {}).length === 0) delete state.removedAccess;

  for (const id of Object.keys(state.kidsProfilePolicies ?? {})) if (is(id)) delete state.kidsProfilePolicies![id];
  for (const { basedOn } of Object.values(state.kidsRestrictions ?? {})) {
    if (basedOn?.importedFromUserId && is(basedOn.importedFromUserId)) delete basedOn.importedFromUserId;
  }

  for (const record of Object.values(state.appRequests ?? {})) if (is(record.jellyfinUserId)) record.jellyfinUserId = NOBODY;
  for (const [id, tombstone] of Object.entries(state.appSafetyTombstones ?? {})) {
    if (!tombstone.jellyfinUserId || !is(tombstone.jellyfinUserId)) continue;
    const { jellyfinUserId: _, since: _since, exemptRequestIds: exempt, ...kept } = tombstone;
    const covered = change.covered.filter((request) => request.mediaType === kept.mediaType && request.tmdbId === kept.tmdbId && !exempt?.includes(request.requestId));
    const requestIds = [...new Set([...kept.requestIds, ...covered.map((request) => request.requestId)])];
    if (requestIds.length > 0) state.appSafetyTombstones![id] = { ...kept, requestIds };
    else delete state.appSafetyTombstones![id];
  }
  if (Object.keys(state.appSafetyTombstones ?? {}).length === 0) delete state.appSafetyTombstones;
  for (const withdrawal of Object.values(state.appWithdrawals ?? {})) {
    if (!withdrawal.requesterId || !is(withdrawal.requesterId)) continue;
    delete withdrawal.requesterId;
    withdrawal.titleHold = true;
  }
  for (const { requestId, titleHold, ...request } of change.withdraw) {
    const before = state.appWithdrawals && Object.hasOwn(state.appWithdrawals, requestId) ? state.appWithdrawals[requestId] : undefined;
    state.appWithdrawals = {
      ...state.appWithdrawals,
      [requestId]: { householdIds: [], ...request, ...before, requester: true, ...(titleHold || before?.titleHold ? { titleHold: true as const } : {}) },
    };
  }
  if (change.requestsUnknown) state.forgottenWithoutSeerrAt = now;
  for (const { request } of state.deferredWebhooks ?? []) {
    if (request.requestedBy?.jellyfinUserId && is(request.requestedBy.jellyfinUserId)) delete request.requestedBy;
  }
  return released;
}

function samePerson(userId: string): (other: string) => boolean {
  const key = personKey(userId);
  return (other) => personKey(other) === key;
}

function namesOwner(grant: GrantRecord, is: (userId: string) => boolean): boolean {
  return Object.values(grant.requests).some(is) || grant.manualUserIds.some(is);
}

/** Whether an error's text names the person, by ID or by the hash upstreamPath gives in its place. */
function mentions(text: string, userId: string): boolean {
  return personKey(text).includes(personKey(userId)) || text.includes(`user:${deviceHash(userId)}`);
}
