import { validPolicyState, validLibraryNotices, type KidsProfilePolicyState, type LibraryNotices, normalizedIdKey } from './kids-policy.js';
import { ids, validateRestrictions, type KidsRestrictions } from './kids-restrictions.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { HouseholdAddressEntry, LegacyAddressRule } from './household-addresses.js';
import {
  emptyEnding, HouseholdLoginError, LAST_SEEN_WRITE_MS, loginFingerprint, loginStateProblem, MAX_SESSIONS_PER_HOUSEHOLD, MAX_TOKENS_PER_SESSION,
  sessionExpiresAt, StateNotSavedError, type Admission, type LoginEnding, type LoginGrant,
} from './household-login.js';
import { normalizeOriginCountries, validOriginFilters } from './origin-filter.js';
import { forgetPersonIn, itemsOnlyFor, peopleIn, type ForgetPerson, type PersonRecords } from './person-records.js';
import type {
  AccessGroup,
  AccessRemovals,
  AppRequestIntent,
  AppRequestRecord,
  AppRequestStatus,
  AppSafetyTombstone,
  AppHiddenTitles,
  AppWithdrawal,
  GrantRecord,
  GrantState,
  HouseholdDeviceSession,
  HouseholdKids,
  HouseholdLoginState,
  HouseholdPasswordHash,
  KeptRestricted,
  KidsActor,
  KidsDeviceBinding,
  LibraryCatalogItem,
  LibraryJoin,
  RevokeResult,
  SeerrWebhook,
  SyncStatus,
} from './types.js';

/**
 * The most households (groups) the household app supports. With the app enabled, creating another is refused; the app
 * keeps one cache partition and one TMDB queue per household, sized for this many (see docs/app-design.md, "Shared
 * upstreams"). With the app off there is no limit, as before 2.3.0.
 */
export const MAX_HOUSEHOLDS = 100;
/** Refusing a TV switch change while the deprecated TV_ADDON_HOUSEHOLDS decides them (see GrantStore's constructor). */
export const TV_ADDON_LOCKED = 'TV add-on access is set by TV_ADDON_HOUSEHOLDS, which wins over this switch; remove it from the environment and restart to manage TV access here';
/**
 * Settled household app "Get this" records (completed, declined, deleted or failed) are kept for this long after they
 * were made (see GrantStore.writeAppRequests); pending records are never pruned.
 */
export const APP_REQUEST_RETENTION_MS = 400 * 24 * 60 * 60 * 1000;

/**
 * The requester a held grant records for a request whose requester's Jellyfin ID is not known (AppWithdrawal
 * `titleHold`): never an owner, as the requester withdrew the request (see GrantStore.resolveOwners), and the
 * withdrawal is kept for as long as a grant records it.
 */
export const UNKNOWN_REQUESTER = '';

/** Whether a withdrawal becomes a title hold once Seerr no longer has its request (AppWithdrawal `seerrGoneAt`). */
export function becomesTitleHold(withdrawal: AppWithdrawal): boolean {
  return withdrawal.requester === true && (withdrawal.requesterId !== undefined || withdrawal.titleHold === true);
}
/** The most settled "Get this" records kept per household; its own oldest are pruned first. Pending ones are never. */
export const MAX_APP_REQUESTS_PER_HOUSEHOLD = 2000;
/**
 * The most titles one member hides in one household (see GrantState.appHiddenTitles). Past it a new title is refused,
 * never another one forgotten to make room. There is no household or server total: one would let a member's hides
 * decide whether another member's, or another household's, are accepted.
 */
export const MAX_HIDDEN_TITLES_PER_MEMBER = 2000;
/** What hideTitle did: hid the title (or it already was), refused a new one past the limit, or the caller is not a member. */
export type HideTitleResult = 'hidden' | 'limit' | 'not_member';
/** One hidden title, as the member's own list gives it. */
export interface HiddenTitle {
  mediaType: 'movie' | 'tv';
  tmdbId: number;
  hiddenAt: string;
}
/** The most deferred webhooks remembered (see GrantStore.deferWebhook); beyond it the oldest are left to the backfill. */
export const MAX_DEFERRED_REQUESTS = 1000;

const EMPTY_STATE: GrantState = { version: 10, grants: {}, groups: {}, catalog: { items: {} }, passwordlessUserIds: [], handledRequestIds: [] };

export class GrantStore {
  readonly #file: string;
  #state: GrantState = structuredClone(EMPTY_STATE);
  /** The latest state-file write, started or queued; writes never overlap. */
  #writing: Promise<void> = Promise.resolve();
  /** A queued write that has not started yet; saves requested meanwhile share it. */
  #queued: Promise<void> | undefined;
  #closed = false;
  /**
   * The request intents the state file on disk holds: those it was loaded with, then those of the last completed write.
   * See isAppRequestIntentDurable.
   */
  #durableIntents = new Set<string>();
  readonly #activeAppRequests = new Map<string, number>();
  /** "Get this" record IDs by household, rebuilt after each change (see #appIndex). */
  #appIndexCache: Map<string, string[]> | undefined;
  readonly #limitHouseholds: boolean;
  /** The deprecated TV_ADDON_HOUSEHOLDS selection while it is set (see Config.tvAddonHouseholds). */
  readonly #tvAddonHouseholds: readonly string[] | 'all' | undefined;
  /** See getHouseholdAddresses; dropped whenever the map changes. */
  #addressesSnapshot: Readonly<Record<string, Readonly<HouseholdAddressEntry>>> | undefined;
  /** See getHouseholdKids; dropped whenever the map changes. */
  #kidsSnapshot: Readonly<Record<string, Readonly<HouseholdKids>>> | undefined;
  /** See getHouseholdOriginCountries; dropped whenever the map changes. */
  #originSnapshot: Readonly<Record<string, readonly string[]>> | undefined;
  /** Household sign-in (see configureLogin and "Household sign-in" below). */
  #loginConfig: { legacy?: LegacyAddressRule | undefined; routes: boolean; backend: string } = { routes: false, backend: '' };
  #onLoginEnded: (ending: LoginEnding) => void = () => undefined;
  #onTvAddonOff: (householdId: string) => void = () => undefined;
  /** Each household's generation: process-local, new at startup and at every household-wide ending. */
  readonly #generations = new Map<string, string>();
  /** How many times each household's switch was turned on in this process (see loginAdmissionLive). */
  readonly #switchedOn = new Map<string, number>();
  /** The ending being collected by the transaction in progress (see #loginTransaction). */
  #ending: (LoginEnding & { bumped: Set<string> }) | undefined;
  /**
   * Changes that must reach the file even if nothing else is saved after them: endings, and grants already handed out
   * (see LoginGrant). Each takes the next serial; #savedSerial is the latest a completed write contained, and anything
   * after it is retried until saved (#scheduleRetry), and written once more at close().
   */
  #mustSaveSerial = 0;
  #savedSerial = 0;
  #retry: NodeJS.Timeout | undefined;
  #retryMs = 0;
  /** Households whose startup ending is not saved yet, with the ending's serial: they do not serve until it is. */
  readonly #unavailable = new Map<string, number>();

  /**
   * `limitHouseholds` (set when the household app is enabled) refuses new groups beyond {@link MAX_HOUSEHOLDS}.
   * `tvAddonHouseholds`, the deprecated TV_ADDON_HOUSEHOLDS selection while it is set, decides every household's TV
   * switch: load() and upsertGroup() store what it selects (so removing it later keeps the access it gave), and
   * setHouseholdFeatures() refuses to change a TV switch.
   */
  public constructor(file: string, options: { limitHouseholds?: boolean; tvAddonHouseholds?: readonly string[] | 'all' } = {}) {
    this.#file = file;
    this.#limitHouseholds = options.limitHouseholds ?? false;
    this.#tvAddonHouseholds = options.tvAddonHouseholds === 'all' ? 'all' : options.tvAddonHouseholds?.map((id) => id.toLowerCase());
  }

  /** True while TV_ADDON_HOUSEHOLDS decides the TV switches (see the constructor). */
  public get tvAddonFromEnvironment(): boolean {
    return this.#tvAddonHouseholds !== undefined;
  }

  /** The TV switch TV_ADDON_HOUSEHOLDS gives a household, or undefined when it is not set. */
  #tvAddonSelected(groupId: string): boolean | undefined {
    const selection = this.#tvAddonHouseholds;
    if (selection === undefined) return undefined;
    return selection === 'all' || selection.includes(groupId.toLowerCase());
  }

  /** True once close() was called; every later change is refused. */
  public get closed(): boolean {
    return this.#closed;
  }

  public async load(): Promise<void> {
    this.#assertOpen();
    let text: string;
    try {
      text = await readFile(this.#file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.#assertOpen();
      await this.#save();
      return;
    }
    // close() may have been called while the file was being read; state must not change after it.
    this.#assertOpen();
    const original = JSON.parse(text) as { version?: unknown };
    const originalVersion = original?.version;
    const migrated = migrateState(original);
    if (migrated.changed) {
      await writeUpgradeBackup(this.#file, `${this.#file}.v${originalVersion}.bak`, text);
      this.#assertOpen();
    }
    this.#state = migrated.state;
    this.#addressesSnapshot = undefined;
    this.#kidsSnapshot = undefined;
    this.#originSnapshot = undefined;
    this.#durableIntents = new Set(Object.keys(this.#state.appRequestIntents ?? {}));
    // Written only by unreleased builds of "Get this" that counted quotas; dropped with the next write.
    delete (this.#state as { appQuotaLedger?: unknown }).appQuotaLedger;
    this.#appIndexCache = undefined;
    const lifted = liftRemovals(this.#state);
    const prunedHidden = this.#pruneHiddenTitles();
    const prunedKids = this.#pruneHouseholdKids();
    const prunedOrigin = this.#pruneOriginFilters();
    const prunedKept = this.#pruneKeptRestricted();
    // A record still pending was written before its attempt's final check (a restart came first): it was never live.
    dropPendingLogins(this.#state, () => true);
    let tvSynced = false;
    for (const group of Object.values(this.#state.groups)) {
      const selected = this.#tvAddonSelected(group.id);
      if (selected === undefined || group.tvAddonEnabled === selected) continue;
      group.tvAddonEnabled = selected;
      tvSynced = true;
    }
    // Requests already on grants (including ones recorded before handledRequestIds existed)
    // count as handled, so the backfill never re-imports one an administrator later removed.
    const handled = new Set(this.#state.handledRequestIds ?? []);
    const before = handled.size;
    for (const grant of Object.values(this.#state.grants)) Object.keys(grant.requests).forEach((id) => handled.add(id));
    const seeded = this.#state.handledRequestIds === undefined || handled.size !== before;
    if (seeded) this.#state.handledRequestIds = [...handled];
    if (migrated.changed || lifted || seeded || prunedHidden || prunedKids || prunedOrigin || prunedKept || tvSynced) await this.#save();
    if (migrated.seedCounts) {
      const { on, total, unmatched } = migrated.seedCounts;
      console.info(JSON.stringify({ level: 'info', message: `seeded TV on for ${on} of ${total} households, ${unmatched} entries unmatched` }));
    }
    if (this.#limitHouseholds && this.countGroups() > MAX_HOUSEHOLDS) {
      console.warn(JSON.stringify({
        level: 'warn',
        message: `the household app supports at most ${MAX_HOUSEHOLDS} households; no new group can be created until there are fewer, and the app caches nothing while there are more`,
        groups: this.countGroups(),
      }));
    }
  }

  public list(): GrantRecord[] {
    return Object.values(this.#state.grants).map(clone);
  }

  public get(itemId: string): GrantRecord | undefined {
    const grant = own(this.#state.grants, normalizeId(itemId));
    return grant ? clone(grant) : undefined;
  }

  public getKidsRestrictions(groupId: string): KidsRestrictions | null {
    const id = normalizeId(groupId);
    if (!own(this.#state.groups, id)) throw new Error('group not found');
    return structuredClone(own(this.#state.kidsRestrictions, id) ?? null);
  }

  public async saveKidsRestrictions(groupId: string, input: unknown): Promise<KidsRestrictions> {
    this.#assertOpen();
    const id = normalizeId(groupId);
    const previous = this.getKidsRestrictions(id);
    const value = validateRestrictions(input);
    value.revision = (previous?.revision ?? 0) + 1;
    value.updatedAt = new Date().toISOString();
    (this.#state.kidsRestrictions ??= {})[id] = value;
    await this.#refreshKidsNotices();
    await this.#save();
    return structuredClone(value);
  }

  public getKidsPolicies(): Record<string, KidsProfilePolicyState> { return clone(this.#state.kidsProfilePolicies ?? {}); }
  public async setKidsPolicy(userId: string, value?: KidsProfilePolicyState): Promise<void> {
    this.#assertOpen(); ids([userId]);
    if (value && !validPolicyState(value)) throw new Error('invalid kids policy state');
    const next = value && clone(value);
    if (next?.drift && !this.#state.householdKids?.[next.householdId]?.profileIds.some(id => memberKey(id) === memberKey(userId))) delete next.drift;
    if (JSON.stringify(this.#state.kidsProfilePolicies?.[userId]) === JSON.stringify(next)) return;
    if (next) (this.#state.kidsProfilePolicies ??= {})[userId] = next;
    else if (this.#state.kidsProfilePolicies) delete this.#state.kidsProfilePolicies[userId];
    await this.#save();
  }
  public getKidsNotices(groupId: string): LibraryNotices { this.getKidsRestrictions(groupId); return clone(this.#state.kidsLibraryNotices?.[normalizeId(groupId)] ?? {}); }
  /** Without a catalog, only clear reviews; an empty catalog explicitly removes all stale notices. */
  async #refreshKidsNotices(libraries?: { id: string; name: string }[]): Promise<boolean> {
    const next = clone(this.#state.kidsLibraryNotices ?? {});
    const present = libraries && new Set(libraries.map(l => normalizedIdKey(l.id)));
    for (const [groupId, restrictions] of Object.entries(this.#state.kidsRestrictions ?? {})) {
      const notices = next[groupId] ?? {};
      const reviewed = new Set(Object.keys(restrictions.libraries.reviewed).map(normalizedIdKey));
      for (const id of Object.keys(notices)) if (reviewed.has(normalizedIdKey(id)) || present && !present.has(normalizedIdKey(id))) delete notices[id];
      for (const library of libraries ?? []) {
        ids([library.id]);
        if (!reviewed.has(normalizedIdKey(library.id)) && !Object.keys(notices).some(id => normalizedIdKey(id) === normalizedIdKey(library.id))) notices[library.id] = { name: library.name, firstSeenAt: new Date().toISOString() };
      }
      if (Object.keys(notices).length) next[groupId] = notices;
      else delete next[groupId];
    }
    if (!Object.values(next).every(validLibraryNotices)) throw new Error('invalid kids library notices');
    if (JSON.stringify(next) === JSON.stringify(this.#state.kidsLibraryNotices ?? {})) return false;
    if (Object.keys(next).length) this.#state.kidsLibraryNotices = next;
    else delete this.#state.kidsLibraryNotices;
    return true;
  }
  public async updateKidsNotices(libraries: { id: string; name: string }[]): Promise<void> {
    this.#assertOpen();
    if (await this.#refreshKidsNotices(libraries)) await this.#save();
  }
  public async dismissKidsNotice(groupId: string, libraryId: string): Promise<void> {
    this.#assertOpen(); ids([libraryId]); this.getKidsRestrictions(groupId);
    const notices = this.#state.kidsLibraryNotices?.[normalizeId(groupId)];
    const key = Object.keys(notices ?? {}).find(id => normalizedIdKey(id) === normalizedIdKey(libraryId));
    const notice = key ? notices?.[key] : undefined;
    if (!notice) throw new Error('library notice not found');
    if (notice.dismissedAt) return;
    const next = { ...notices, [key!]: { ...notice, dismissedAt: new Date().toISOString() } };
    if (!validLibraryNotices(next)) throw new Error('invalid kids library notices');
    this.#state.kidsLibraryNotices![normalizeId(groupId)] = next; await this.#save();
  }

  public listGroups(): AccessGroup[] {
    return Object.values(this.#state.groups).map(clone);
  }

  public async setHouseholdFeatures(groupId: string, features: { appEnabled?: boolean; tvAddonEnabled?: boolean }): Promise<AccessGroup> {
    this.#assertOpen();
    const group = own(this.#state.groups, normalizeId(groupId));
    if (!group) throw new Error('group not found');
    if (features.tvAddonEnabled !== undefined && this.#tvAddonHouseholds !== undefined && features.tvAddonEnabled !== group.tvAddonEnabled) {
      throw new Error(TV_ADDON_LOCKED);
    }
    const tvWasOn = group.tvAddonEnabled === true;
    Object.assign(group, features, { updatedAt: new Date().toISOString() });
    // Synchronously, before the write is awaited: what the TV switch let in ends with it (see onTvAddonOff).
    if (tvWasOn && group.tvAddonEnabled !== true) {
      try {
        this.#onTvAddonOff(normalizeId(groupId));
      } catch (error) {
        console.error(JSON.stringify({ level: 'error', message: 'TV switch listener failed', error: error instanceof Error ? error.message : String(error) }));
      }
    }
    await this.#save();
    return clone(group);
  }

  /**
   * Called synchronously when a household's TV switch is turned off, in the same step as the change and before its write
   * is awaited: TV pairing drops the household's pairings (see HouseholdPairing.end). One listener.
   */
  public onTvAddonOff(listener: (householdId: string) => void): void {
    this.#onTvAddonOff = listener;
  }

  public countGroups(): number {
    return Object.keys(this.#state.groups).length;
  }

  public getGroup(groupId: string): AccessGroup | undefined {
    const group = own(this.#state.groups, normalizeId(groupId));
    return group ? clone(group) : undefined;
  }

  /**
   * The household address map (see GrantState.householdAddresses). The same object until the map changes, so a caller
   * can keep what it built from it until then.
   */
  public getHouseholdAddresses(): Readonly<Record<string, Readonly<HouseholdAddressEntry>>> {
    this.#addressesSnapshot ??= Object.freeze(clone(this.#state.householdAddresses ?? {}));
    return this.#addressesSnapshot;
  }

  /**
   * Replaces one household's entry in the address map, or removes it (undefined). The caller has checked the whole map
   * (HouseholdAddresses); an unknown group is refused.
   */
  public async setHouseholdAddresses(groupIdInput: string, entry: HouseholdAddressEntry | undefined): Promise<void> {
    this.#assertOpen();
    const groupId = normalizeId(groupIdInput);
    if (!own(this.#state.groups, groupId)) throw new Error('group not found');
    const { ended } = this.#loginTransaction(() => {
      const { [groupId]: _, ...others } = this.#state.householdAddresses ?? {};
      const next = entry ? { ...others, [groupId]: clone(entry) } : others;
      if (Object.keys(next).length > 0) this.#state.householdAddresses = next;
      else delete this.#state.householdAddresses;
      this.#addressesSnapshot = undefined;
    }, true);
    await this.#saveEnded(ended);
  }

  /**
   * A household's Kids mode (see GrantState.householdKids), or undefined when it has never had one. Frozen and the same
   * object until the map changes, so the household gateway reads it on every request without copying it.
   */
  public getHouseholdKids(groupIdInput: string): Readonly<HouseholdKids> | undefined {
    this.#kidsSnapshot ??= deepFreeze(clone(this.#state.householdKids ?? {}));
    return own(this.#kidsSnapshot, normalizeId(groupIdInput));
  }

  /**
   * Changes a household's Kids switch and kids profiles, creating its Kids mode (off, no profiles, no devices) if it has
   * none. Every kids profile must be a member of the household now and in no other household's kids profiles; whether it
   * is a Jellyfin administrator is the caller's to check. Bindings are kept whatever changes.
   */
  public async setHouseholdKids(groupIdInput: string, change: { enabled?: boolean; profileIds?: string[] }, actor: KidsActor): Promise<HouseholdKids> {
    this.#assertOpen();
    const groupId = normalizeId(groupIdInput);
    if (!own(this.#state.groups, groupId)) throw new Error('group not found');
    const current = own(this.#state.householdKids, groupId) ?? emptyKids(actor);
    let profileIds = current.profileIds;
    if (change.profileIds !== undefined) {
      profileIds = [...new Set(change.profileIds.map(normalizeId))].sort();
      const outsider = profileIds.find((id) => !this.#isMember(groupId, memberKey(id)));
      if (outsider) throw new Error(`profileIds must contain only members of the household: ${outsider} is not one`);
      for (const [otherId, other] of Object.entries(this.#state.householdKids ?? {})) {
        const shared = otherId === groupId ? undefined : profileIds.find((id) => other.profileIds.some((otherProfile) => memberKey(otherProfile) === memberKey(id)));
        if (shared) throw new Error(`profileIds must contain only profiles that are no other household's kids profile: ${shared} is one of ${otherId}`);
      }
    }
    const next: HouseholdKids = { ...current, enabled: change.enabled ?? current.enabled, profileIds, updatedAt: new Date().toISOString(), updatedBy: actor };
    this.#setKids(groupId, next);
    await this.#save();
    return clone(next);
  }

  /**
   * Binds a device to a household's Kids mode (creating it, off, if the household has none). A device already bound to
   * this household is refused.
   */
  public async addKidsDevice(groupIdInput: string, binding: KidsDeviceBinding): Promise<HouseholdKids> {
    this.#assertOpen();
    const groupId = normalizeId(groupIdInput);
    if (!own(this.#state.groups, groupId)) throw new Error('group not found');
    const current = own(this.#state.householdKids, groupId) ?? emptyKids(binding.boundBy);
    if (Object.values(current.devices).some((existing) => existing.deviceId === binding.deviceId)) throw new Error('device is already in use as a kids device of this household');
    if (Object.hasOwn(current.devices, binding.id)) throw new Error('binding ID is already in use');
    const next: HouseholdKids = { ...current, devices: { ...current.devices, [binding.id]: clone(binding) }, updatedAt: binding.boundAt, updatedBy: binding.boundBy };
    this.#setKids(groupId, next);
    await this.#save();
    return clone(next);
  }

  /** Unbinds a device from a household's Kids mode: the binding removed, or undefined (nothing written) if there was none. */
  public async removeKidsDevice(groupIdInput: string, bindingId: string, actor: KidsActor): Promise<KidsDeviceBinding | undefined> {
    this.#assertOpen();
    const groupId = normalizeId(groupIdInput);
    const current = own(this.#state.householdKids, groupId);
    if (!current || !Object.hasOwn(current.devices, bindingId)) return undefined;
    const { [bindingId]: removed, ...devices } = current.devices;
    this.#setKids(groupId, { ...current, devices, updatedAt: new Date().toISOString(), updatedBy: actor });
    await this.#save();
    return clone(removed as KidsDeviceBinding);
  }

  /**
   * A household's allowed countries of origin for its Discover browse rows (see GrantState.householdOriginFilters):
   * empty when its filter is off, which is the default. Frozen and the same array until the map changes, so the app reads
   * it on every discover call without copying it.
   */
  public getHouseholdOriginCountries(groupIdInput: string): readonly string[] {
    this.#originSnapshot ??= deepFreeze(Object.fromEntries(Object.entries(this.#state.householdOriginFilters ?? {}).map(([id, filter]) => [id, [...filter.countries]])));
    return Object.hasOwn(this.#originSnapshot, normalizeId(groupIdInput)) ? this.#originSnapshot[normalizeId(groupIdInput)] as readonly string[] : NO_COUNTRIES;
  }

  /**
   * Sets a household's allowed countries of origin (see normalizeOriginCountries, which refuses anything but ISO 3166-1
   * alpha-2 codes), or turns its filter off with an empty list. Returns the list as stored. An unknown group is refused.
   */
  public async setHouseholdOriginCountries(groupIdInput: string, countriesInput: unknown): Promise<string[]> {
    this.#assertOpen();
    const groupId = normalizeId(groupIdInput);
    if (!own(this.#state.groups, groupId)) throw new Error('group not found');
    const countries = normalizeOriginCountries(countriesInput);
    this.#setOriginFilter(groupId, countries);
    await this.#save();
    return [...countries];
  }

  /** Replaces one household's country filter in memory; an empty list (or undefined) removes it. */
  #setOriginFilter(groupId: string, countries: string[] | undefined): void {
    const { [groupId]: _, ...others } = this.#state.householdOriginFilters ?? {};
    const next = countries?.length ? { ...others, [groupId]: { countries } } : others;
    if (Object.keys(next).length > 0) this.#state.householdOriginFilters = next;
    else delete this.#state.householdOriginFilters;
    this.#originSnapshot = undefined;
  }

  /** Drops the country filters of households that no longer exist (a state file an earlier build changed groups in). */
  #pruneOriginFilters(): boolean {
    let pruned = false;
    for (const groupId of Object.keys(this.#state.householdOriginFilters ?? {})) {
      if (this.#state.groups[groupId]) continue;
      this.#setOriginFilter(groupId, undefined);
      pruned = true;
    }
    return pruned;
  }

  /** Replaces (or, with undefined, removes) one household's Kids mode in memory. */
  #setKids(groupId: string, kids: HouseholdKids | undefined): void {
    const { [groupId]: _, ...others } = this.#state.householdKids ?? {};
    const next = kids ? { ...others, [groupId]: kids } : others;
    if (Object.keys(next).length > 0) this.#state.householdKids = next;
    else delete this.#state.householdKids;
    this.#kidsSnapshot = undefined;
    this.#clearRemovedKidsDrift();
  }

  #clearRemovedKidsDrift(): boolean {
    let changed = false;
    for (const [id, policy] of Object.entries(this.#state.kidsProfilePolicies ?? {})) {
      const kids = this.#state.householdKids?.[policy.householdId];
      if (policy.drift && !kids?.profileIds.some(profile => memberKey(profile) === memberKey(id))) { delete policy.drift; changed = true; }
    }
    return changed;
  }

  /**
   * Drops Kids mode of households that no longer exist and kids profiles that are no longer members (a state file an
   * earlier build changed groups in). Returns whether anything was dropped.
   */
  #pruneHouseholdKids(): boolean {
    let pruned = this.#clearRemovedKidsDrift();
    for (const groupId of Object.keys(this.#state.kidsLibraryNotices ?? {})) if (!this.#state.groups[groupId]) { delete this.#state.kidsLibraryNotices![groupId]; pruned = true; }
    for (const [groupId, kids] of Object.entries(this.#state.householdKids ?? {})) {
      if (!this.#state.groups[groupId]) {
        this.#setKids(groupId, undefined);
        pruned = true;
        continue;
      }
      const profileIds = kids.profileIds.filter((id) => this.#isMember(groupId, memberKey(id)));
      if (profileIds.length === kids.profileIds.length) continue;
      this.#setKids(groupId, { ...kids, profileIds });
      pruned = true;
    }
    return pruned;
  }

  /**
   * The titles a member hid in a household (see GrantState.appHiddenTitles), as `mediaType:tmdbId` keys: theirs only,
   * read from their own entry, so the work depends on their own count alone. Empty for a non-member.
   */
  public hiddenTitleKeys(householdIdInput: string, userIdInput: string): ReadonlySet<string> {
    return new Set(Object.keys(this.#hiddenTitlesOf(householdIdInput, userIdInput) ?? {}));
  }

  /** A member's hidden titles in a household, newest first (then by key, so the order is stable). */
  public listHiddenTitles(householdIdInput: string, userIdInput: string): HiddenTitle[] {
    return Object.entries(this.#hiddenTitlesOf(householdIdInput, userIdInput) ?? {})
      .sort(([leftKey, left], [rightKey, right]) => (left === right ? (leftKey < rightKey ? -1 : 1) : left < right ? 1 : -1))
      .map(([key, hiddenAt]) => {
        const [mediaType, tmdbId] = key.split(':') as ['movie' | 'tv', string];
        return { mediaType, tmdbId: Number(tmdbId), hiddenAt };
      });
  }

  /**
   * Hides a title for a member of a household, as of `at`: a title already hidden keeps when it was first hidden. A new
   * one past {@link MAX_HIDDEN_TITLES_PER_MEMBER} is refused (`limit`), and a caller who is not a member of the
   * household now is refused (`not_member`) without writing, so a session verified before a member left never makes
   * them an entry again. Every accepted call is written before it returns, changed or not.
   */
  public async hideTitle(input: { householdId: string; userId: string; mediaType: 'movie' | 'tv'; tmdbId: number; at: string }): Promise<HideTitleResult> {
    this.#assertOpen();
    const householdId = normalizeId(input.householdId);
    const member = memberKey(input.userId);
    if (!this.#isMember(householdId, member)) return 'not_member';
    const key = `${input.mediaType}:${input.tmdbId}`;
    const own = this.#state.appHiddenTitles?.[householdId]?.[member] ?? {};
    if (!Object.hasOwn(own, key)) {
      if (Object.keys(own).length >= MAX_HIDDEN_TITLES_PER_MEMBER) return 'limit';
      const households = this.#state.appHiddenTitles ?? {};
      this.#state.appHiddenTitles = { ...households, [householdId]: { ...households[householdId], [member]: { ...own, [key]: input.at } } };
    }
    await this.#save();
    return 'hidden';
  }

  /**
   * Unhides a title for a member of a household; one not hidden is the same call. Refused (`not_member`) without
   * writing for a caller who is not a member now. Every accepted call is written before it returns, changed or not.
   */
  public async unhideTitle(input: { householdId: string; userId: string; mediaType: 'movie' | 'tv'; tmdbId: number }): Promise<'unhidden' | 'not_member'> {
    this.#assertOpen();
    const householdId = normalizeId(input.householdId);
    const member = memberKey(input.userId);
    if (!this.#isMember(householdId, member)) return 'not_member';
    const key = `${input.mediaType}:${input.tmdbId}`;
    const own = this.#state.appHiddenTitles?.[householdId]?.[member];
    if (own && Object.hasOwn(own, key)) {
      const { [key]: _, ...rest } = own;
      this.#setHiddenTitles(householdId, member, rest);
    }
    await this.#save();
    return 'unhidden';
  }

  /** A member's own entry, or undefined (none, or not a member of that household now). */
  #hiddenTitlesOf(householdIdInput: string, userIdInput: string): AppHiddenTitles | undefined {
    const householdId = normalizeId(householdIdInput);
    const member = memberKey(userIdInput);
    if (!this.#isMember(householdId, member)) return undefined;
    const households = this.#state.appHiddenTitles;
    if (!households || !Object.hasOwn(households, householdId)) return undefined;
    const members = households[householdId] as Record<string, AppHiddenTitles>;
    return Object.hasOwn(members, member) ? members[member] : undefined;
  }

  #isMember(householdId: string, member: string): boolean {
    const group = Object.hasOwn(this.#state.groups, householdId) ? this.#state.groups[householdId] : undefined;
    return group?.userIds.some((id) => memberKey(id) === member) ?? false;
  }

  /** Replaces a member's entry (removing it, and an emptied household, when it is empty). */
  #setHiddenTitles(householdId: string, member: string, titles: AppHiddenTitles): void {
    const { [householdId]: members = {}, ...households } = this.#state.appHiddenTitles ?? {};
    const { [member]: _, ...others } = members;
    const next = Object.keys(titles).length > 0 ? { ...others, [member]: titles } : others;
    const all = Object.keys(next).length > 0 ? { ...households, [householdId]: next } : households;
    if (Object.keys(all).length > 0) this.#state.appHiddenTitles = all;
    else delete this.#state.appHiddenTitles;
  }

  public listPasswordlessUserIds(): string[] {
    return [...this.#state.passwordlessUserIds];
  }

  public async setUserPasswordless(userIdInput: string, passwordless: boolean): Promise<string[]> {
    this.#assertOpen();
    const userId = normalizeId(userIdInput);
    const current = new Set(this.#state.passwordlessUserIds);
    if (passwordless) current.add(userId);
    else current.delete(userId);
    this.#state.passwordlessUserIds = [...current].sort();
    await this.#save();
    return [...this.#state.passwordlessUserIds];
  }

  public getJellyfinVersionConfirmed(): string | undefined {
    return this.#state.jellyfinVersionConfirmed;
  }

  public async setJellyfinVersionConfirmed(version: string | undefined): Promise<void> {
    this.#assertOpen();
    if (version === undefined) delete this.#state.jellyfinVersionConfirmed;
    else this.#state.jellyfinVersionConfirmed = version;
    await this.#save();
  }

  public getCatalog(): { lastSyncedAt?: string; items: LibraryCatalogItem[] } {
    return {
      ...(this.#state.catalog.lastSyncedAt ? { lastSyncedAt: this.#state.catalog.lastSyncedAt } : {}),
      items: Object.values(this.#state.catalog.items).map(clone),
    };
  }

  public async replaceCatalog(items: LibraryCatalogItem[]): Promise<{ lastSyncedAt: string; items: LibraryCatalogItem[] }> {
    this.#assertOpen();
    const lastSyncedAt = new Date().toISOString();
    this.#state.catalog = {
      lastSyncedAt,
      items: Object.fromEntries(items.map((item) => [normalizeId(item.id), clone(item)])),
    };
    await this.#save();
    return { lastSyncedAt, items: items.map(clone) };
  }

  /**
   * The users a grant gives access to: each request's requester (except a requester who withdrew the request, see
   * AppWithdrawal, or is not known: UNKNOWN_REQUESTER), its manual users and the members of its groups.
   */
  public resolveOwners(grant: Pick<GrantRecord, 'requests' | 'manualUserIds' | 'groupIds'>): string[] {
    const withdrawals = this.#state.appWithdrawals ?? {};
    const requesters = Object.entries(grant.requests).filter(([requestId, userId]) => userId !== UNKNOWN_REQUESTER && !withdrawals[requestId]?.requester).map(([, userId]) => userId);
    const groupUsers = grant.groupIds.flatMap((id) => this.#state.groups[id]?.userIds ?? []);
    return [...new Set([...requesters, ...grant.manualUserIds, ...groupUsers].map(normalizeId))].sort();
  }

  public listGroupIdsForUser(userIdInput: string): string[] {
    const userId = normalizeId(userIdInput);
    return Object.values(this.#state.groups)
      .filter((group) => group.userIds.includes(userId))
      .map((group) => group.id)
      .sort();
  }

  public hasHandledRequest(requestId: string): boolean {
    return (this.#state.handledRequestIds ?? []).includes(requestId);
  }

  /** Whether an administrator revoked the request from that item (see GrantState.revokedRequests). */
  public isRequestRevoked(requestId: string, itemId: string): boolean {
    return own(this.#state.revokedRequests, requestId)?.includes(normalizeId(itemId)) ?? false;
  }

  /** Whether an administrator removed the user or group from that item (see GrantState.removedAccess). */
  public isAccessRemoved(itemId: string, kind: keyof AccessRemovals, id: string): boolean {
    return this.#state.removedAccess?.[normalizeId(itemId)]?.[kind]?.includes(normalizeId(id)) ?? false;
  }

  /** The users and groups an administrator removed from that item (see GrantState.removedAccess). */
  public getRemovals(itemId: string): AccessRemovals {
    return clone(this.#state.removedAccess?.[normalizeId(itemId)] ?? {});
  }

  /** The grant that currently records a request, if any. */
  public findGrantForRequest(requestId: string): GrantRecord | undefined {
    const grant = Object.values(this.#state.grants).find((entry) => requestId in entry.requests);
    return grant ? clone(grant) : undefined;
  }

  /**
   * Adds a request to an item's grant. `groupIds` (the requester's households) are merged
   * into the grant's existing groups; groups and manual users already on the grant are kept.
   * A request an administrator revoked from the item is never recorded on it again (see
   * GrantState.revokedRequests); it still counts as handled. A new request is a new grant
   * decision, so it adds its requester's households even if an administrator removed them
   * earlier; replays of handled requests never reach here (see processWebhook).
   */
  public async grant(input: {
    itemId: string;
    mediaType?: string;
    requestId: string;
    userId: string;
    groupIds?: string[];
  }): Promise<GrantRecord> {
    this.#assertOpen();
    const itemId = normalizeId(input.itemId);
    const userId = normalizeId(input.userId);
    const previous = own(this.#state.grants, itemId);
    const requests = this.isRequestRevoked(input.requestId, itemId)
      ? { ...(previous?.requests ?? {}) }
      : { ...(previous?.requests ?? {}), [input.requestId]: userId };
    const manualUserIds = previous?.manualUserIds ?? [];
    const requesterGroupIds = (input.groupIds ?? []).map(normalizeId).filter((id) => own(this.#state.groups, id));
    const groupIds = [...new Set([...(previous?.groupIds ?? []), ...requesterGroupIds])].sort();
    const next = this.#makeGrant(itemId, requests, manualUserIds, groupIds, previous, input.mediaType);
    this.#state.grants[itemId] = next;
    this.#state.handledRequestIds = [...new Set([...(this.#state.handledRequestIds ?? []), input.requestId])];
    const withdrawal = this.#state.appWithdrawals?.[input.requestId];
    if (withdrawal) withdrawal.grantedAt ??= new Date().toISOString();
    this.#pruneWithdrawals();
    await this.#save();
    return clone(next);
  }

  public async revokeRequest(itemIdInput: string, requestId: string): Promise<RevokeResult | undefined> {
    this.#assertOpen();
    const result = this.#revokeRequest(itemIdInput, requestId);
    if (!result) return result;
    this.#pruneWithdrawals();
    await this.#save();
    return result;
  }

  /** What revokeRequest would store, without storing anything (see #preview). */
  public previewRevokeRequest(itemIdInput: string, requestId: string): RevokeResult | undefined {
    return this.#preview(() => this.#revokeRequest(itemIdInput, requestId));
  }

  #revokeRequest(itemIdInput: string, requestId: string): RevokeResult | undefined {
    const itemId = normalizeId(itemIdInput);
    const previous = own(this.#state.grants, itemId);
    if (!previous || !Object.hasOwn(previous.requests, requestId)) return undefined;
    const requests = { ...previous.requests };
    const requester = requests[requestId] as string;
    delete requests[requestId];
    const result = this.#replaceGrant(previous, requests, previous.manualUserIds, previous.groupIds);
    // Only this item: a copy of the request on another grant (a move's source or target) keeps its own access.
    const revokedFrom = this.#state.revokedRequests?.[requestId] ?? [];
    this.#state.revokedRequests = { ...this.#state.revokedRequests, [requestId]: [...new Set([...revokedFrom, itemId])].sort() };
    // Revoking a user's request removes that user's access; a household join must not quietly restore it.
    if (requester !== UNKNOWN_REQUESTER && !Object.values(requests).includes(requester) && !previous.manualUserIds.includes(requester)) {
      const removals = this.#state.removedAccess?.[itemId] ?? {};
      this.#setRemovals(itemId, { ...removals, userIds: [...(removals.userIds ?? []), requester] });
    }
    return result;
  }

  public async setGrantGroups(itemIdInput: string, groupIdsInput: string[]): Promise<RevokeResult> {
    this.#assertOpen();
    const result = this.#setGrantGroups(itemIdInput, groupIdsInput);
    await this.#save();
    return result;
  }

  /** What setGrantGroups would store, without storing anything (see #preview). */
  public previewGrantGroups(itemIdInput: string, groupIdsInput: string[]): RevokeResult {
    return this.#preview(() => this.#setGrantGroups(itemIdInput, groupIdsInput));
  }

  #setGrantGroups(itemIdInput: string, groupIdsInput: string[]): RevokeResult {
    const itemId = normalizeId(itemIdInput);
    const previous = own(this.#state.grants, itemId);
    if (!previous) throw new Error(`grant not found: ${itemId}`);
    const groupIds = [...new Set(groupIdsInput.map(normalizeId))].sort();
    const missing = groupIds.filter((id) => !own(this.#state.groups, id));
    if (missing.length > 0) throw new Error(`group not found: ${missing.join(', ')}`);
    this.#setKeptRestricted(itemId, undefined);
    const result = this.#replaceGrant(previous, previous.requests, previous.manualUserIds, groupIds);
    this.#recordAdministratorChange(itemId, previous, previous.manualUserIds, groupIds);
    return result;
  }

  public async setManualAccess(input: {
    itemId: string;
    mediaType?: string;
    userIds: string[];
    groupIds: string[];
  }): Promise<{ previous?: GrantRecord; current: GrantRecord }> {
    return (await this.setManualAccessBatch([input]))[0] as { previous?: GrantRecord; current: GrantRecord };
  }

  public async setManualAccessBatch(inputs: Array<{
    itemId: string;
    mediaType?: string;
    userIds: string[];
    groupIds: string[];
  }>): Promise<Array<{ previous?: GrantRecord; current: GrantRecord }>> {
    this.#assertOpen();
    const results = this.#atomically(() => this.#setManualAccessBatch(inputs));
    await this.#save();
    return results;
  }

  /** What setManualAccessBatch would store, without storing anything (see #preview). */
  public previewManualAccessBatch(inputs: Array<{
    itemId: string;
    mediaType?: string;
    userIds: string[];
    groupIds: string[];
  }>): Array<{ previous?: GrantRecord; current: GrantRecord }> {
    return this.#preview(() => this.#setManualAccessBatch(inputs));
  }

  #setManualAccessBatch(inputs: Array<{
    itemId: string;
    mediaType?: string;
    userIds: string[];
    groupIds: string[];
  }>): Array<{ previous?: GrantRecord; current: GrantRecord }> {
    const results: Array<{ previous?: GrantRecord; current: GrantRecord }> = [];
    for (const input of inputs) {
      const itemId = normalizeId(input.itemId);
      const previous = own(this.#state.grants, itemId);
      const manualUserIds = [...new Set(input.userIds.map(normalizeId))].sort();
      const groupIds = [...new Set(input.groupIds.map(normalizeId))].sort();
      const missing = groupIds.filter((id) => !own(this.#state.groups, id));
      if (missing.length > 0) throw new Error(`group not found: ${missing.join(', ')}`);
      this.#setKeptRestricted(itemId, undefined);
      const current = this.#makeGrant(itemId, previous?.requests ?? {}, manualUserIds, groupIds, previous, input.mediaType);
      this.#state.grants[itemId] = current;
      this.#recordAdministratorChange(itemId, previous, manualUserIds, groupIds);
      results.push({ ...(previous ? { previous: clone(previous) } : {}), current: clone(current) });
    }
    return results;
  }

  public async upsertGroup(input: { id: string; name: string; userIds: string[] }): Promise<AccessGroup> {
    this.#assertOpen();
    const id = normalizeId(input.id);
    const now = new Date().toISOString();
    const previous = own(this.#state.groups, id);
    if (this.#limitHouseholds && !previous && this.countGroups() >= MAX_HOUSEHOLDS) throw new Error(`groups must be at most ${MAX_HOUSEHOLDS}`);
    const { result: group, ended } = this.#loginTransaction(() => this.#upsertGroup(input, id, now, previous), true);
    await this.#saveEnded(ended);
    return clone(group);
  }

  #upsertGroup(input: { name: string; userIds: string[] }, id: string, now: string, previous: AccessGroup | undefined): AccessGroup {
    const group: AccessGroup = {
      id,
      appEnabled: previous?.appEnabled ?? true,
      tvAddonEnabled: this.#tvAddonSelected(id) ?? previous?.tvAddonEnabled ?? false,
      name: input.name.trim(),
      userIds: [...new Set(input.userIds.map(normalizeId))].sort(),
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    };
    this.#state.groups[id] = group;
    // A member who leaves takes their hidden titles with them: rejoining starts with none.
    for (const member of Object.keys(own(this.#state.appHiddenTitles, id) ?? {})) {
      if (!this.#isMember(id, member)) this.#setHiddenTitles(id, member, {});
    }
    // ...and stops being one of its kids profiles; its Kids mode and bound devices are kept.
    this.#pruneHouseholdKids();
    for (const grant of Object.values(this.#state.grants)) {
      if (grant.groupIds.includes(id)) {
        grant.owners = this.resolveOwners(grant);
        grant.updatedAt = now;
        grant.sync = pendingSync(grant.sync);
      }
    }
    return group;
  }

  /**
   * The items whose grant is active only through this group (no request, manual user, other group or KeptRestricted), by
   * item ID: without it they are public, unless deleteGroup keeps them restricted.
   */
  public listItemsOnlyInGroup(groupIdInput: string): string[] {
    const groupId = normalizeId(groupIdInput);
    return Object.values(this.#state.grants)
      .filter((grant) => grant.active && grant.groupIds.includes(groupId)
        && !this.#isRestricted(grant.itemId, grant.requests, grant.manualUserIds, grant.groupIds.filter((id) => id !== groupId)))
      .map((grant) => grant.itemId)
      .sort();
  }

  /** What an administrator kept restricted on an item (see GrantState.keptRestricted), if anything. */
  public getKeptRestricted(itemId: string): KeptRestricted | undefined {
    const kept = own(this.#state.keptRestricted, normalizeId(itemId));
    return kept ? clone(kept) : undefined;
  }

  /**
   * Deletes a group and takes it off every grant. The items only it restricted (see listItemsOnlyInGroup) are kept
   * restricted for nobody (GrantState.keptRestricted) unless `unrestricted` is `release`, which makes them public.
   */
  public async deleteGroup(groupIdInput: string, unrestricted: 'keep' | 'release' = 'keep'): Promise<RevokeResult[]> {
    this.#assertOpen();
    const groupId = normalizeId(groupIdInput);
    const group = own(this.#state.groups, groupId);
    if (!group) return [];
    const { result, ended } = this.#loginTransaction(() => this.#deleteGroup(groupId, group, unrestricted), true);
    await this.#saveEnded(ended);
    return result;
  }

  #deleteGroup(groupId: string, group: AccessGroup, unrestricted: 'keep' | 'release'): RevokeResult[] {
    // Its sign-in goes with it: every device session ends, and a group created later under the same ID starts without one.
    this.#endHousehold(groupId);
    if (own(this.#state.householdLogins, groupId)) this.#setLogin(groupId, undefined);
    if (unrestricted === 'keep') {
      const kept: KeptRestricted = { groupId, groupName: group.name, at: new Date().toISOString() };
      for (const itemId of this.listItemsOnlyInGroup(groupId)) this.#setKeptRestricted(itemId, kept);
    }
    delete this.#state.groups[groupId];
    this.#pruneHouseholdKids();
    if (this.#state.kidsRestrictions) {
      delete this.#state.kidsRestrictions[groupId];
      if (!Object.keys(this.#state.kidsRestrictions).length) delete this.#state.kidsRestrictions;
    }
    // A group created later under the same ID is a different household: it has no address until one is given.
    if (this.#state.householdAddresses && own(this.#state.householdAddresses, groupId)) {
      const { [groupId]: _address, ...addresses } = this.#state.householdAddresses;
      if (Object.keys(addresses).length > 0) this.#state.householdAddresses = addresses;
      else delete this.#state.householdAddresses;
      this.#addressesSnapshot = undefined;
    }
    // Its members' hidden titles go with it: a group created later under the same ID starts with none.
    if (this.#state.appHiddenTitles && own(this.#state.appHiddenTitles, groupId)) {
      const { [groupId]: _hidden, ...hidden } = this.#state.appHiddenTitles;
      if (Object.keys(hidden).length > 0) this.#state.appHiddenTitles = hidden;
      else delete this.#state.appHiddenTitles;
    }
    // Its Kids mode goes with it: a group created later under the same ID starts without one.
    if (own(this.#state.householdKids, groupId)) this.#setKids(groupId, undefined);
    // So does its country filter: a group created later under the same ID starts unfiltered.
    if (own(this.#state.householdOriginFilters, groupId)) this.#setOriginFilter(groupId, undefined);
    // A group created later under the same ID is a different household, with a new epoch.
    const { [groupId]: _, ...epochs } = this.#state.householdEpochs ?? {};
    if (Object.keys(epochs).length > 0) this.#state.householdEpochs = epochs;
    else delete this.#state.householdEpochs;
    this.#appIndexCache = undefined;
    // A group created later under the same ID is a different household and starts unmarked.
    for (const [itemId, removals] of Object.entries(this.#state.removedAccess ?? {})) {
      if (removals.groupIds?.includes(groupId)) this.#setRemovals(itemId, { ...removals, groupIds: removals.groupIds.filter((id) => id !== groupId) });
    }
    // Its "Get this" records are kept (a request's grant still follows its record), but no household sees or joins them again.
    for (const record of Object.values(this.#state.appRequests ?? {})) {
      if (record.householdId === groupId) record.detached = true;
    }
    const results: RevokeResult[] = [];
    for (const previous of Object.values({ ...this.#state.grants })) {
      if (!previous.groupIds.includes(groupId)) continue;
      results.push(this.#replaceGrant(previous, previous.requests, previous.manualUserIds, previous.groupIds.filter((id) => id !== groupId)));
    }
    return results;
  }

  /** Everyone the state names by Jellyfin user ID, whether or not Jellyfin still has them (see peopleIn). */
  public listPeople(): PersonRecords[] {
    return peopleIn(this.#state);
  }

  /** The items whose grant is active only through this person (see itemsOnlyFor). */
  public listItemsOnlyForPerson(userId: string): string[] {
    return itemsOnlyFor(this.#state, userId);
  }

  /** When a person was last forgotten without a Seerr to ask, if ever (see GrantState.forgottenWithoutSeerrAt). */
  public forgottenWithoutSeerrAt(): string | undefined {
    return this.#state.forgottenWithoutSeerrAt;
  }

  /**
   * Removes a person from every record (see forgetPersonIn), in one write. Resolves with the grants it left inactive
   * (`release`), for the caller to reconcile.
   */
  public async forgetPerson(userId: string, change: ForgetPerson): Promise<GrantRecord[]> {
    this.#assertOpen();
    const { result: released, ended } = this.#loginTransaction(() => this.#atomically(() => {
      const inactive = forgetPersonIn(this.#state, userId, change);
      for (const grant of inactive) grant.sync = pendingSync(grant.sync);
      for (const grant of Object.values(this.#state.grants)) grant.owners = this.resolveOwners(grant);
      this.#pruneHiddenTitles();
      this.#pruneHouseholdKids();
      this.#pruneWithdrawals();
      return inactive.map(clone);
    }), true);
    this.#appIndexCache = undefined;
    await this.#saveEnded(ended);
    return released;
  }

  /**
   * Historical library join: adds the caller's households (`groupIds`), or the caller as a manual user when they
   * belong to none, to the grant of `itemId`. Only an active grant that records at least one request is joined, the
   * same grants the request backfill adds requests to; manual-only grants and items without a grant are left alone, and
   * so is a grant left behind on a deleted item (orphaned, or carrying a `remap` note) for an administrator to resolve.
   * Nothing is ever removed, and a join never undoes an administrator's removal (GrantState.removedAccess for the item,
   * including removals that followed the grant from a deleted item it was moved off):
   *
   * - a marked caller (an administrator's change took their access) joins nothing at all, whichever household they
   *   belong to now;
   * - a marked household is never added; the caller's other households still are;
   * - a caller in no household is added as a user, unless they are marked.
   *
   * A mark is personal: it does not stop another member of the caller's household from joining it, which then gives
   * the whole household, the marked caller included, access. Removing the household itself is what blocks that.
   * Returns undefined, without writing, when nothing changes.
   */
  public async joinGrant(input: { itemId: string; userId: string; groupIds: string[] }): Promise<RevokeResult | undefined> {
    this.#assertOpen();
    const planned = this.#planJoin(input);
    if (!planned) return undefined;
    const { previous, join } = planned;
    const result = this.#replaceGrant(
      previous,
      previous.requests,
      join.userAdded ? [...previous.manualUserIds, join.userId].sort() : previous.manualUserIds,
      [...previous.groupIds, ...join.groupIds].sort(),
      { joins: [...(previous.joins ?? []), join] },
    );
    await this.#save();
    return result;
  }

  #planJoin(input: { itemId: string; userId: string; groupIds: string[] }): { previous: GrantRecord; join: LibraryJoin } | undefined {
    const itemId = normalizeId(input.itemId);
    const userId = normalizeId(input.userId);
    const previous = own(this.#state.grants, itemId);
    if (!previous?.active || Object.keys(previous.requests).length === 0) return undefined;
    if (previous.sync.state === 'orphaned' || previous.remap) return undefined;
    if (this.isAccessRemoved(itemId, 'userIds', userId)) return undefined;
    const households = [...new Set(input.groupIds.map(normalizeId))].filter((id) => own(this.#state.groups, id));
    const addedGroupIds = households
      .filter((id) => !previous.groupIds.includes(id) && !this.isAccessRemoved(itemId, 'groupIds', id))
      .sort();
    const userAdded = households.length === 0 && !this.resolveOwners(previous).includes(userId);
    if (addedGroupIds.length === 0 && !userAdded) return undefined;
    return { previous, join: { userId, groupIds: addedGroupIds, userAdded, joinedAt: new Date().toISOString() } };
  }

  public async markSyncSuccess(itemIdInput: string): Promise<void> {
    await this.markSyncSuccessBatch([itemIdInput]);
  }

  public async markSyncSuccessBatch(itemIds: string[]): Promise<void> {
    this.#assertOpen();
    const now = new Date().toISOString();
    // Every ID is normalized before any grant changes, so a bad one throws with the state untouched.
    const normalized = itemIds.map(normalizeId);
    let changed = false;
    for (const itemId of normalized) {
      const grant = this.#state.grants[itemId];
      if (!grant) continue;
      grant.sync = { state: 'synced', attempts: 0, lastAttemptAt: now, lastSuccessAt: now };
      changed = true;
    }
    if (!changed) return;
    await this.#save();
  }

  public async markSyncError(itemIdInput: string, error: string): Promise<void> {
    await this.markSyncErrorBatch([itemIdInput], error);
  }

  public async markSyncErrorBatch(itemIds: string[], error: string): Promise<void> {
    this.#assertOpen();
    const now = new Date();
    // As in markSyncSuccessBatch; a bad `error` already throws on the first grant, before it changes.
    const normalized = itemIds.map(normalizeId);
    let changed = false;
    for (const itemId of normalized) {
      const grant = this.#state.grants[itemId];
      if (!grant) continue;
      const attempts = grant.sync.attempts + 1;
      const delaySeconds = Math.min(3600, 2 ** Math.min(attempts, 10) * 15);
      grant.sync = {
        state: 'error',
        attempts,
        lastAttemptAt: now.toISOString(),
        nextRetryAt: new Date(now.getTime() + delaySeconds * 1000).toISOString(),
        lastError: error.slice(0, 1000),
        ...(grant.sync.lastSuccessAt ? { lastSuccessAt: grant.sync.lastSuccessAt } : {}),
      };
      changed = true;
    }
    if (!changed) return;
    await this.#save();
  }

  public async purgeInactive(itemIdInput: string): Promise<void> {
    this.#assertOpen();
    const itemId = normalizeId(itemIdInput);
    const grant = this.#state.grants[itemId];
    if (!grant || grant.active) return;
    delete this.#state.grants[itemId];
    await this.#save();
  }

  /** Holds the member in state until accepted work has recorded its result or stopped. */
  public beginAppRequest(householdId: string, userId: string): (() => void) | undefined {
    const key = normalizedIdKey(userId);
    if (!own(this.#state.groups, householdId)?.userIds.some((id) => normalizedIdKey(id) === key)) return undefined;
    this.#activeAppRequests.set(key, (this.#activeAppRequests.get(key) ?? 0) + 1);
    return () => {
      const left = (this.#activeAppRequests.get(key) ?? 1) - 1;
      if (left > 0) this.#activeAppRequests.set(key, left);
      else this.#activeAppRequests.delete(key);
    };
  }

  public hasPendingAppRequests(userId: string): boolean {
    const key = normalizedIdKey(userId);
    return this.#activeAppRequests.has(key)
      || Object.values(this.#state.appRequestIntents ?? {}).some((intent) => normalizedIdKey(intent.jellyfinUserId) === key);
  }

  /** Every household app "Get this" record, with its ID (see AppRequestRecord). */
  public listAppRequests(): Array<[string, AppRequestRecord]> {
    return Object.entries(this.#state.appRequests ?? {}).map(([id, record]) => [id, clone(record)]);
  }

  /** One household app "Get this" record, by ID, as it is now (see AppRequestRecord). */
  public getAppRequest(id: string): AppRequestRecord | undefined {
    const record = own(this.#state.appRequests, id);
    return record ? clone(record) : undefined;
  }

  /**
   * One household's "Get this" records (detached ones included), from an index: the work depends on that household's
   * own records only, never on how many other households have.
   */
  public listAppRequestsForHousehold(householdId: string): Array<[string, AppRequestRecord]> {
    const records = this.#state.appRequests ?? {};
    const epoch = this.#state.householdEpochs?.[normalizeId(householdId)];
    return (this.#appIndex().get(normalizeId(householdId)) ?? []).flatMap((id) => {
      if (!records[id]) return [];
      const record = clone(records[id]);
      // Made for a household since replaced under the same ID.
      if (record.householdEpoch !== undefined && record.householdEpoch !== epoch) record.detached = true;
      return [[id, record] as [string, AppRequestRecord]];
    });
  }

  /** Every "Get this" request intent, with its ID (see AppRequestIntent). */
  public listAppRequestIntents(): Array<[string, AppRequestIntent]> {
    return Object.entries(this.#state.appRequestIntents ?? {}).map(([id, intent]) => [id, clone(intent)]);
  }

  /** Whether an intent names this title (see AppRequestIntent): webhooks and the backfill grant none of its requests. */
  public hasAppRequestIntent(mediaType: string, tmdbId: number): boolean {
    return Object.values(this.#state.appRequestIntents ?? {}).some((intent) => intent.mediaType === mediaType && intent.tmdbId === tmdbId);
  }

  /**
   * Whether the state file on disk holds this request intent: written and renamed into place, not merely in memory.
   * "Get this" checks it immediately before sending the intent's Seerr request (see HouseholdRequests), so a request is
   * never sent before the decision that protects its grant would survive a crash.
   *
   * "On disk" means the atomic write-and-rename completed, not power-loss durability: neither the file nor its directory
   * is fsynced, so an OS crash or power cut right after the rename can still lose the intent (a documented leftover, see
   * docs/app-design.md); a process crash cannot.
   */
  public isAppRequestIntentDurable(id: string): boolean {
    return this.#durableIntents.has(id);
  }

  /** The key the household app derives opaque IDs from, or undefined before the first "Get this" record. */
  public getAppIdKey(): string | undefined {
    return this.#state.appIdKey;
  }

  /**
   * A number that identifies this household for as long as it exists: a household deleted and created again under the
   * same ID has another. Undefined when there is no such household. Kept in the state file (given the first time it is
   * asked for, and written with the next write, such as the intent that names it), so an intent reconciled after a
   * restart tells a household replaced meanwhile from the one it was made for.
   */
  public householdEpoch(householdId: string): number | undefined {
    const id = normalizeId(householdId);
    if (!own(this.#state.groups, id)) return undefined;
    let epoch = own(this.#state.householdEpochs, id);
    if (epoch === undefined) {
      epoch = Math.max(this.#state.nextHouseholdEpoch ?? 1, ...Object.values(this.#state.householdEpochs ?? {}).map((value) => value + 1));
      this.#state.nextHouseholdEpoch = epoch + 1;
      this.#state.householdEpochs = { ...this.#state.householdEpochs, [id]: epoch };
    }
    return epoch;
  }

  /** Every household app safety tombstone (see AppSafetyTombstone). */
  public listAppSafetyTombstones(): AppSafetyTombstone[] {
    return Object.values(this.#state.appSafetyTombstones ?? {}).map(clone);
  }

  /**
   * The safety tombstones that still decide a grant (see outstandingTombstone), as of `now`: what a version that does
   * not read them would decide differently, so a rollback waits until there are none.
   */
  public listOutstandingAppSafetyTombstones(now = Date.now()): AppSafetyTombstone[] {
    const handled = new Set(this.#state.handledRequestIds ?? []);
    return Object.values(this.#state.appSafetyTombstones ?? {}).filter((tombstone) => outstandingTombstone(tombstone, handled, now)).map(clone);
  }

  /** Every household app withdrawal, by the Seerr request ID it names (see AppWithdrawal). */
  public listAppWithdrawals(): Array<[string, AppWithdrawal]> {
    return Object.entries(this.#state.appWithdrawals ?? {}).map(([id, withdrawal]) => [id, clone(withdrawal)]);
  }

  /** The withdrawal that names this Seerr request, if any (see AppWithdrawal). */
  public getAppWithdrawal(requestId: string): AppWithdrawal | undefined {
    const withdrawal = own(this.#state.appWithdrawals, requestId);
    return withdrawal ? clone(withdrawal) : undefined;
  }

  /**
   * The withdrawals that still decide a grant, as of `now` (see AppWithdrawal): one naming a request not handled yet,
   * and one whose requester withdrew a request a grant records. What a version that does not read them would decide
   * differently, so a rollback waits until there are none (docs/app-design.md, "Cancelling (step 2c)").
   */
  public listOutstandingAppWithdrawals(now = Date.now()): Array<[string, AppWithdrawal]> {
    const handled = new Set(this.#state.handledRequestIds ?? []);
    return Object.entries(this.#state.appWithdrawals ?? {})
      .filter(([id, withdrawal]) => this.#keepsWithdrawal(id, withdrawal, handled, now))
      .map(([id, withdrawal]) => [id, clone(withdrawal)]);
  }

  /**
   * The title holds (see AppWithdrawal `seerrGoneAt`): withdrawals whose requester withdrew a genuine request that Seerr
   * no longer has, by request ID. A hold that granted some of its title's items is still one (its request is handled)
   * until every item has an active grant (`dropTitleHolds` in writeAppRequests).
   */
  public listAppTitleHolds(now = Date.now()): Array<[string, AppWithdrawal]> {
    return this.listOutstandingAppWithdrawals(now).filter(([, withdrawal]) => withdrawal.seerrGoneAt !== undefined && becomesTitleHold(withdrawal));
  }

  /** Records requests as handled without granting them (a "Get this" request granted as a join); see hasHandledRequest. */
  public async markRequestsHandled(requestIds: string[]): Promise<void> {
    this.#assertOpen();
    const handled = new Set(this.#state.handledRequestIds ?? []);
    if (requestIds.every((id) => handled.has(id))) return;
    this.#state.handledRequestIds = [...new Set([...handled, ...requestIds])];
    await this.#save();
  }

  /**
   * Writes a "Get this" request intent (see AppRequestIntent) and resolves once the state file has it: only then may
   * the request be sent. Resolves with its ID (see isAppRequestIntentDurable). `claim` is called with the ID before the
   * intent is in memory, so its owner holds it before anything that lists intents can see it.
   */
  public async addAppRequestIntent(intent: AppRequestIntent, claim?: (id: string) => void): Promise<string> {
    this.#assertOpen();
    const id = randomUUID();
    claim?.(id);
    this.#state.appRequestIntents = { ...this.#state.appRequestIntents, [id]: clone(intent) };
    await this.#save();
    return id;
  }

  /**
   * Adds household app "Get this" records, changes the status (and joined items, ready seasons, grant rule or whether
   * it awaits a grant) of existing ones, settles or removes request intents, and adds safety tombstones (see
   * AppSafetyTombstone) and exemptions from them, in one write. Records added with a `householdEpoch` other than their
   * household's current one (it was deleted, or deleted and created again, while the call ran) are added detached.
   * Then settled records are pruned (see pruneAppRequests): never a pending one; and tombstones that can no longer
   * matter (see pruneTombstones), never by how many records there are. The state changes before this returns its
   * promise. Resolves with the IDs of the added records.
   */
  public async writeAppRequests(input: {
    add?: AppRequestRecord[];
    householdEpoch?: number;
    update?: Array<{
      id: string;
      status?: AppRequestStatus;
      itemIds?: string[];
      readySeasons?: number[];
      joinOnGrant?: AppRequestRecord['joinOnGrant'];
      awaitingGrant?: boolean;
      /** Withdrawn by the member who made it (AppRequestRecord.withdrawn); give it `status: 'deleted'` too. */
      withdrawn?: true;
    }>;
    /** Intents now `settling`: their request is recorded, Jellyfin could not be read yet. */
    settleIntents?: Array<{ id: string; seerrRequestId: string }>;
    /** Intents resolved: their request is recorded and settled, or was never made, or a tombstone covers it. */
    removeIntents?: string[];
    tombstones?: AppSafetyTombstone[];
    /** Requests "Get this" made and settled as genuine: no member-wide tombstone for the member and title covers them. */
    exempt?: Array<{ mediaType: 'movie' | 'tv'; tmdbId: number; jellyfinUserId: string; requestId: string }>;
    /** Households withdrawing from Seerr requests (see AppWithdrawal), merged into any withdrawal already kept. */
    withdraw?: Array<{
      requestId: string; mediaType: 'movie' | 'tv'; tmdbId: number; householdId: string; requester: boolean; requesterId?: string; titleHold?: boolean; declined?: boolean;
    }>;
    /** Withdrawals no longer needed: the member deleted their pending request, or a title hold found its title granted. */
    forgetWithdrawals?: string[];
    /**
     * Requests Seerr no longer has (an administrator deleted them), not handled: a withdrawal of one with `requesterId`
     * or `titleHold` becomes a title hold (AppWithdrawal `seerrGoneAt`), any other is forgotten.
     */
    requestsGone?: string[];
    /**
     * Title holds applied to every item of their title: one whose request is handled stays a withdrawal (it keeps the
     * requester out of the grants that record it) and is no longer a hold; any other is forgotten.
     */
    dropTitleHolds?: string[];
  }): Promise<string[]> {
    this.#assertOpen();
    const now = new Date().toISOString();
    const records = { ...this.#state.appRequests };
    const added = (input.add ?? []).map((record) => {
      const id = randomUUID();
      const stale = input.householdEpoch !== undefined && this.householdEpoch(record.householdId) !== input.householdEpoch;
      records[id] = stale
        ? { ...clone(record), detached: true }
        : { ...clone(record), ...(input.householdEpoch !== undefined ? { householdEpoch: input.householdEpoch } : {}) };
      return id;
    });
    for (const change of input.update ?? []) {
      const record = records[change.id];
      if (!record) continue;
      // A withdrawn record stays withdrawn: no later write (a refresh that read it before the cancel, say) makes it
      // followed, listed or settled again.
      if (record.withdrawn && !change.withdrawn) continue;
      const { awaitingGrant: _, ...rest } = record;
      const awaiting = change.awaitingGrant ?? record.awaitingGrant === true;
      records[change.id] = {
        ...rest,
        updatedAt: now,
        ...(change.status ? { status: change.status } : {}),
        ...(change.itemIds ? { itemIds: [...new Set([...(record.itemIds ?? []), ...change.itemIds.map(normalizeId)])].sort() } : {}),
        ...(change.readySeasons ? { readySeasons: [...new Set(change.readySeasons)].sort((left, right) => left - right) } : {}),
        ...(change.joinOnGrant ? { joinOnGrant: change.joinOnGrant } : {}),
        ...(awaiting ? { awaitingGrant: true as const } : {}),
        ...(change.withdrawn ? { withdrawn: true as const } : {}),
      };
    }
    const tombstones = { ...this.#state.appSafetyTombstones };
    for (const tombstone of input.tombstones ?? []) tombstones[randomUUID()] = clone(tombstone);
    for (const exemption of input.exempt ?? []) {
      for (const [id, tombstone] of Object.entries(tombstones)) {
        if (tombstone.jellyfinUserId !== normalizeId(exemption.jellyfinUserId) || tombstone.mediaType !== exemption.mediaType
          || tombstone.tmdbId !== exemption.tmdbId || tombstone.requestIds.includes(exemption.requestId)) continue;
        tombstones[id] = { ...tombstone, exemptRequestIds: [...new Set([...(tombstone.exemptRequestIds ?? []), exemption.requestId])].sort() };
      }
    }
    const kept = pruneTombstones(tombstones, new Set(this.#state.handledRequestIds ?? []), Date.now());
    if (Object.keys(kept).length > 0) this.#state.appSafetyTombstones = kept;
    else delete this.#state.appSafetyTombstones;
    const intents = { ...this.#state.appRequestIntents };
    for (const { id, seerrRequestId } of input.settleIntents ?? []) {
      const intent = intents[id];
      if (intent) intents[id] = { ...intent, status: 'settling', seerrRequestId };
    }
    for (const id of input.removeIntents ?? []) delete intents[id];
    if (Object.keys(intents).length > 0) this.#state.appRequestIntents = intents;
    else delete this.#state.appRequestIntents;
    this.#state.appRequests = pruneAppRequests(records, Date.now());
    const withdrawals = { ...this.#state.appWithdrawals };
    for (const entry of input.withdraw ?? []) {
      const before = withdrawals[entry.requestId];
      const requesterId = before?.requesterId ?? (entry.requester && entry.requesterId ? normalizeId(entry.requesterId) : undefined);
      withdrawals[entry.requestId] = {
        mediaType: entry.mediaType,
        tmdbId: entry.tmdbId,
        householdIds: [...new Set([...(before?.householdIds ?? []), normalizeId(entry.householdId)])].sort(),
        ...(entry.requester || before?.requester ? { requester: true as const } : {}),
        ...(requesterId ? { requesterId } : {}),
        ...(before?.titleHold || (entry.requester && entry.titleHold) ? { titleHold: true as const } : {}),
        createdAt: before?.createdAt ?? now,
        ...(before?.grantedAt ? { grantedAt: before.grantedAt } : {}),
        ...(before?.seerrGoneAt ? { seerrGoneAt: before.seerrGoneAt } : {}),
        ...(before?.declinedAt || entry.declined ? { declinedAt: before?.declinedAt ?? now } : {}),
      };
    }
    for (const id of input.forgetWithdrawals ?? []) delete withdrawals[id];
    const handled = new Set(this.#state.handledRequestIds ?? []);
    for (const id of input.requestsGone ?? []) {
      const withdrawal = withdrawals[id];
      if (!withdrawal || handled.has(id)) continue;
      if (becomesTitleHold(withdrawal)) withdrawals[id] = { ...withdrawal, seerrGoneAt: withdrawal.seerrGoneAt ?? now };
      else delete withdrawals[id];
    }
    for (const id of input.dropTitleHolds ?? []) {
      const withdrawal = withdrawals[id];
      if (!withdrawal) continue;
      if (handled.has(id)) {
        const { seerrGoneAt: _, ...kept } = withdrawal;
        withdrawals[id] = kept;
      } else delete withdrawals[id];
    }
    this.#state.appWithdrawals = withdrawals;
    this.#pruneWithdrawals();
    this.#state.appIdKey ??= randomBytes(32).toString('hex');
    this.#appIndexCache = undefined;
    await this.#save();
    return added;
  }

  /** The webhooks deferred for a "Get this" request intent (see GrantState.deferredWebhooks), oldest first. */
  public listDeferredWebhooks(): SeerrWebhook[] {
    return clone(this.#state.deferredWebhooks ?? []);
  }

  /**
   * Remembers a deferred webhook (only what granting it reads), replacing an earlier one for the same request, at most
   * {@link MAX_DEFERRED_REQUESTS} of them (the oldest are forgotten, left to the backfill).
   */
  public async deferWebhook(event: SeerrWebhook): Promise<void> {
    this.#assertOpen();
    const kept: SeerrWebhook = {
      notificationType: event.notificationType,
      ...(event.media ? { media: {
        ...(event.media.jellyfinMediaId ? { jellyfinMediaId: event.media.jellyfinMediaId } : {}),
        ...(event.media.mediaType ? { mediaType: event.media.mediaType } : {}),
      } } : {}),
      request: {
        id: event.request.id,
        ...(event.request.is4k !== undefined ? { is4k: event.request.is4k } : {}),
        ...(event.request.requestedBy?.jellyfinUserId ? { requestedBy: { jellyfinUserId: event.request.requestedBy.jellyfinUserId } } : {}),
      },
    };
    const deferred = (this.#state.deferredWebhooks ?? []).filter((entry) => entry.request.id !== event.request.id);
    this.#state.deferredWebhooks = [...deferred, kept].slice(-MAX_DEFERRED_REQUESTS);
    await this.#save();
  }

  /** Forgets deferred webhooks that were granted (or need nothing any more), by request ID. */
  public async forgetDeferredWebhooks(requestIds: string[]): Promise<void> {
    this.#assertOpen();
    const forget = new Set(requestIds);
    const before = this.#state.deferredWebhooks ?? [];
    const deferred = before.filter((entry) => !forget.has(entry.request.id));
    if (deferred.length === before.length) return;
    if (deferred.length > 0) this.#state.deferredWebhooks = deferred;
    else delete this.#state.deferredWebhooks;
    await this.#save();
  }

  /** Drops the withdrawals that no longer decide a grant (see listOutstandingAppWithdrawals), and the field once empty. */
  #pruneWithdrawals(): void {
    const handled = new Set(this.#state.handledRequestIds ?? []);
    const now = Date.now();
    const kept = Object.entries(this.#state.appWithdrawals ?? {}).filter(([id, withdrawal]) => this.#keepsWithdrawal(id, withdrawal, handled, now));
    if (kept.length > 0) this.#state.appWithdrawals = Object.fromEntries(kept);
    else delete this.#state.appWithdrawals;
  }

  /**
   * Whether a withdrawal still decides a grant: its request is not handled yet (for at most APP_REQUEST_RETENTION_MS),
   * or its requester withdrew it and a grant records it (that requester is no owner of the grant through it).
   */
  #keepsWithdrawal(requestId: string, withdrawal: AppWithdrawal, handled: ReadonlySet<string>, now: number): boolean {
    if (!handled.has(requestId)) return now - Date.parse(withdrawal.createdAt) <= APP_REQUEST_RETENTION_MS;
    return withdrawal.requester === true && Object.values(this.#state.grants).some((grant) => requestId in grant.requests);
  }

  #appIndex(): Map<string, string[]> {
    if (this.#appIndexCache) return this.#appIndexCache;
    const index = new Map<string, string[]>();
    for (const [id, record] of Object.entries(this.#state.appRequests ?? {})) {
      index.set(record.householdId, [...index.get(record.householdId) ?? [], id]);
    }
    this.#appIndexCache = index;
    return index;
  }

  /** Throws once close() has been called, so a caller can refuse before starting work it could not record. */
  public assertOpen(): void {
    this.#assertOpen();
  }

  /**
   * The grant an item would have after `move` off the grant on `fromItemId` is merged into it, without storing anything
   * (see #preview): requests, manual users and groups are added to whatever grant the item already has (nothing on it
   * is dropped). Groups that no longer exist, requests an administrator revoked from that item and users and groups an
   * administrator removed from it (GrantState.removedAccess) are left out of the moved ones. The source's library joins
   * that go with the move are added as mergeGrants describes.
   */
  public previewMerge(fromItemIdInput: string, move: GrantMove): GrantRecord {
    return this.#preview(() => this.#mergeGrants(fromItemIdInput, [move]))[0] as GrantRecord;
  }

  /**
   * The first step of moving a grant: merges each move into its target item's grant (see previewMerge) in one write,
   * leaving the source grant as it is. A crash before the targets are applied therefore loses nobody: the targets are
   * stored (pending), the source still records everyone, and merging the same move again changes nothing. Moved
   * requests stay handled, so the backfill never re-imports them. Finish with retireMovedGrant once the targets are applied.
   *
   * What an administrator removed from the source item follows the grant to each target, so a move never lets anyone
   * regain access an administrator took (by a later household library join, webhook, backfill or move): the source's
   * removal marks (GrantState.removedAccess) and its revoked requests are recorded for each target too. Marks only ever
   * restrict, so they never give anyone access. A user or group the target's grant already gave access to on its own
   * keeps it, and so does a request it already records: removing access from a stale copy of a grant never takes it
   * from the item that copy was moved to. The source keeps its own marks. The source's library joins (an audit trail,
   * which gives no access) move with the households they added: all of them when the whole audience moves, otherwise
   * those whose households or user moved to that target; the source keeps its own list until it is deleted.
   */
  public async mergeGrants(fromItemIdInput: string, moves: GrantMove[]): Promise<GrantRecord[]> {
    this.#assertOpen();
    const currents = this.#atomically(() => this.#mergeGrants(fromItemIdInput, moves));
    await this.#save();
    return currents;
  }

  #mergeGrants(fromItemIdInput: string, moves: GrantMove[]): GrantRecord[] {
    const fromItemId = normalizeId(fromItemIdInput);
    if (!own(this.#state.grants, fromItemId)) throw new Error(`grant not found: ${fromItemId}`);
    const targetIds = moves.map((move) => normalizeId(move.itemId));
    if (targetIds.length === 0 || targetIds.includes(fromItemId) || new Set(targetIds).size !== targetIds.length) {
      throw new Error('grant move targets are invalid');
    }
    const source = this.#state.grants[fromItemId] as GrantRecord;
    const kept = own(this.#state.keptRestricted, fromItemId);
    const currents = moves.map((move) => {
      const before = own(this.#state.grants, normalizeId(move.itemId));
      // Like a removal mark it only restricts, so it goes along; a target with an active grant is restricted already.
      if (kept && !before?.active) this.#setKeptRestricted(normalizeId(move.itemId), kept);
      const current = this.#mergedMove(source, move);
      this.#carryRemovals(fromItemId, current.itemId, before);
      return current;
    });
    for (const current of currents) this.#state.grants[current.itemId] = current;
    return currents.map(clone);
  }

  /**
   * Runs one of the synchronous mutations behind a write on a copy of the state and discards the copy, so a dry run
   * returns exactly what the write would store (audit fields, remap notes and sync status included) and cannot drift
   * from it. It stores nothing, so it is allowed after close().
   */
  #preview<T>(mutate: () => T): T {
    const state = this.#state;
    this.#state = clone(state);
    try {
      return clone(mutate());
    } finally {
      this.#state = state;
    }
  }

  /**
   * Runs one of the synchronous mutations behind a write that changes the state in several steps on a copy of the
   * state, and keeps the copy only if it completes: a mutation that throws partway (on a later item of a batch, say)
   * leaves the state exactly as it was, so no later save can store half of it.
   */
  #atomically<T>(mutate: () => T): T {
    const state = this.#state;
    this.#state = clone(state);
    try {
      return mutate();
    } catch (error) {
      this.#state = state;
      throw error;
    }
  }

  /**
   * The last step of moving a grant: deletes the source grant or, given `remainder` (the part of its audience that was
   * not moved), replaces it with that part, records the items the rest went to (`remap.splitTo`) and marks it orphaned
   * with `remainder.reason`. Resolves true only when the grant was newly orphaned.
   */
  public async retireMovedGrant(fromItemIdInput: string, remainder?: GrantRemainder): Promise<boolean> {
    this.#assertOpen();
    const fromItemId = normalizeId(fromItemIdInput);
    const previous = this.#state.grants[fromItemId];
    if (!previous) return false;
    if (!remainder) {
      delete this.#state.grants[fromItemId];
      this.#setKeptRestricted(fromItemId, undefined);
      await this.#save();
      return false;
    }
    const groupIds = [...new Set(remainder.groupIds.map(normalizeId))].filter((id) => own(this.#state.groups, id)).sort();
    const manualUserIds = [...new Set(remainder.manualUserIds.map(normalizeId))].sort();
    const next = this.#makeGrant(fromItemId, { ...remainder.requests }, manualUserIds, groupIds, previous, previous.mediaType);
    const splitTo = [...new Set([...(previous.remap?.splitTo ?? []), ...remainder.movedTo.map(normalizeId)])].sort();
    next.remap = { ...next.remap, splitTo };
    next.sync = orphanedSync(previous.sync, remainder.reason);
    this.#state.grants[fromItemId] = next;
    await this.#save();
    return previous.sync.state !== 'orphaned';
  }

  /**
   * Records that a grant's item existed again when a move off it to `movedTo` finished (see GrantRemapNote), leaving
   * the grant's audience as it is. It becomes pending, so the next reconciliation applies it to the item again.
   */
  public async markSourceReappeared(itemIdInput: string, movedTo: string[]): Promise<void> {
    this.#assertOpen();
    const grant = this.#state.grants[normalizeId(itemIdInput)];
    if (!grant) return;
    grant.remap = { ...grant.remap, sourceReappeared: { at: new Date().toISOString(), movedTo: movedTo.map(normalizeId).sort() } };
    grant.sync = pendingSync(grant.sync);
    await this.#save();
  }

  /** Marks a grant orphaned (see SyncStatus); resolves true only when it was not orphaned already. */
  public async markOrphaned(itemIdInput: string, reason: string): Promise<boolean> {
    this.#assertOpen();
    const grant = this.#state.grants[normalizeId(itemIdInput)];
    if (!grant) return false;
    const newlyOrphaned = grant.sync.state !== 'orphaned';
    grant.sync = orphanedSync(grant.sync, reason);
    await this.#save();
    return newlyOrphaned;
  }

  /** The target's grant once `move` off `source` is merged into it (see mergeGrants). */
  #mergedMove(source: GrantRecord, move: GrantMove): GrantRecord {
    const itemId = normalizeId(move.itemId);
    const previous = own(this.#state.grants, itemId);
    const moved = Object.entries(move.requests).filter(([requestId]) => !this.isRequestRevoked(requestId, itemId));
    const requests = { ...(previous?.requests ?? {}), ...Object.fromEntries(moved) };
    const movedUserIds = move.manualUserIds.map(normalizeId).filter((id) => !this.isAccessRemoved(itemId, 'userIds', id));
    const manualUserIds = [...new Set([...(previous?.manualUserIds ?? []), ...movedUserIds])].sort();
    const movedGroupIds = move.groupIds.map(normalizeId)
      .filter((id) => this.#state.groups[id] && !this.isAccessRemoved(itemId, 'groupIds', id));
    const groupIds = [...new Set([...(previous?.groupIds ?? []), ...movedGroupIds])].sort();
    // The same join merged again (a repeated move) is recorded once.
    const allJoins = [...(previous?.joins ?? []), ...this.#movedJoins(source, move)];
    const mergedJoins = allJoins
      .filter((join, index) => allJoins.findIndex((other) => other.userId === join.userId && other.joinedAt === join.joinedAt) === index)
      .sort((left, right) => left.joinedAt.localeCompare(right.joinedAt));
    return this.#makeGrant(itemId, requests, manualUserIds, groupIds, previous, previous?.mediaType ?? move.mediaType, {
      joins: mergedJoins,
    });
  }

  /** The source's library joins that go with `move` (see mergeGrants). */
  #movedJoins(source: GrantRecord, move: GrantMove): LibraryJoin[] {
    const groupIds = new Set(move.groupIds.map(normalizeId));
    const manualUserIds = new Set(move.manualUserIds.map(normalizeId));
    const whole = source.groupIds.every((id) => groupIds.has(id)) && source.manualUserIds.every((id) => manualUserIds.has(id));
    return (source.joins ?? []).filter((join) => whole
      || join.groupIds.some((id) => groupIds.has(id))
      || (join.userAdded && manualUserIds.has(join.userId)));
  }

  /**
   * Records the source item's removal marks and revoked requests for a move's target (see mergeGrants), except for what
   * the target's grant before the move (`before`) already gave access to.
   */
  #carryRemovals(fromItemId: string, toItemId: string, before: GrantRecord | undefined): void {
    const source = this.#state.removedAccess?.[fromItemId];
    if (source) {
      const owners = new Set(before ? this.resolveOwners(before) : []);
      const target = this.#state.removedAccess?.[toItemId] ?? {};
      this.#setRemovals(toItemId, {
        userIds: [...(target.userIds ?? []), ...(source.userIds ?? []).filter((id) => !owners.has(id))],
        groupIds: [...(target.groupIds ?? []), ...(source.groupIds ?? []).filter((id) => !before?.groupIds.includes(id))],
      });
    }
    for (const [requestId, itemIds] of Object.entries(this.#state.revokedRequests ?? {})) {
      if (!itemIds.includes(fromItemId) || itemIds.includes(toItemId) || (before && requestId in before.requests)) continue;
      this.#state.revokedRequests = { ...this.#state.revokedRequests, [requestId]: [...itemIds, toItemId].sort() };
    }
  }

  /**
   * Records an administrator setting an item's groups and manual users (see GrantState.removedAccess), from its grant
   * before the change, if any. Whatever they took off is marked: each removed group, each removed manual user, and every
   * user who loses access through the change (such as the members of a removed household), so that user cannot regain
   * it by joining directly or through another household, or through a move. Whatever they assign is unmarked: the
   * groups and manual users they set, and the members of each group they add. Members of a group that merely stays on
   * the grant keep their marks.
   */
  #recordAdministratorChange(itemId: string, previous: GrantRecord | undefined, manualUserIds: string[], groupIds: string[]): void {
    const removals = this.#state.removedAccess?.[itemId] ?? {};
    const before: Pick<GrantRecord, 'requests' | 'manualUserIds' | 'groupIds'> = previous ?? { requests: {}, manualUserIds: [], groupIds: [] };
    const removedGroupIds = [...(removals.groupIds ?? []), ...before.groupIds].filter((id) => !groupIds.includes(id));
    const owners = new Set(this.resolveOwners({ requests: before.requests, manualUserIds, groupIds }));
    const lostAccess = this.resolveOwners(before).filter((id) => !owners.has(id));
    const assigned = new Set([
      ...manualUserIds,
      ...groupIds.filter((id) => !before.groupIds.includes(id)).flatMap((id) => this.#state.groups[id]?.userIds ?? []),
    ]);
    const removedUserIds = [...(removals.userIds ?? []), ...before.manualUserIds, ...lostAccess].filter((id) => !assigned.has(id));
    this.#setRemovals(itemId, { userIds: removedUserIds, groupIds: removedGroupIds });
  }

  #setRemovals(itemId: string, removals: AccessRemovals): void {
    const next: AccessRemovals = {
      ...(removals.userIds?.length ? { userIds: [...new Set(removals.userIds)].sort() } : {}),
      ...(removals.groupIds?.length ? { groupIds: [...new Set(removals.groupIds)].sort() } : {}),
    };
    const { [itemId]: _, ...others } = this.#state.removedAccess ?? {};
    if (next.userIds || next.groupIds) this.#state.removedAccess = { ...others, [itemId]: next };
    else if (Object.keys(others).length > 0) this.#state.removedAccess = others;
    else delete this.#state.removedAccess;
  }

  #setKeptRestricted(itemId: string, kept: KeptRestricted | undefined): void {
    const { [itemId]: _, ...others } = this.#state.keptRestricted ?? {};
    const next = kept ? { ...others, [itemId]: clone(kept) } : others;
    if (Object.keys(next).length > 0) this.#state.keptRestricted = next;
    else delete this.#state.keptRestricted;
  }

  /** Forgets items with no active grant (an earlier build, which does not know the map, released them since). */
  #pruneKeptRestricted(): boolean {
    const gone = Object.keys(this.#state.keptRestricted ?? {}).filter((itemId) => !own(this.#state.grants, itemId)?.active);
    for (const itemId of gone) this.#setKeptRestricted(itemId, undefined);
    return gone.length > 0;
  }

  /** Whether a grant of an item with this audience is active: something is on it, or it is kept restricted for nobody. */
  #isRestricted(itemId: string, requests: Record<string, string>, manualUserIds: string[], groupIds: string[]): boolean {
    return Object.keys(requests).length > 0 || manualUserIds.length > 0 || groupIds.length > 0
      || Object.hasOwn(this.#state.keptRestricted ?? {}, itemId);
  }

  #makeGrant(
    itemId: string,
    requests: Record<string, string>,
    manualUserIds: string[],
    groupIds: string[],
    previous?: GrantRecord,
    mediaType?: string,
    audit: GrantAudit = {},
  ): GrantRecord {
    const resolvedMediaType = mediaType ?? previous?.mediaType;
    const joins = 'joins' in audit ? audit.joins : previous?.joins;
    const placeholder: GrantRecord = {
      itemId,
      active: this.#isRestricted(itemId, requests, manualUserIds, groupIds),
      owners: [],
      requests,
      manualUserIds: [...manualUserIds],
      groupIds: [...groupIds],
      ...(joins?.length ? { joins: clone(joins) } : {}),
      sync: pendingSync(previous?.sync),
      updatedAt: new Date().toISOString(),
      ...(resolvedMediaType ? { mediaType: resolvedMediaType } : {}),
    };
    if (previous?.remap) placeholder.remap = clone(previous.remap);
    placeholder.owners = this.resolveOwners(placeholder);
    return placeholder;
  }

  /** Synchronous, so a mutation and the save that persists it are never split by close(). */
  #replaceGrant(
    previous: GrantRecord,
    requests: Record<string, string>,
    manualUserIds: string[],
    groupIds: string[],
    audit: GrantAudit = {},
  ): RevokeResult {
    const next = this.#makeGrant(previous.itemId, requests, manualUserIds, groupIds, previous, previous.mediaType, audit);
    this.#state.grants[previous.itemId] = next;
    return { previous: clone(previous), current: clone(next) };
  }

  /**
   * Drops hidden titles of households that no longer exist and of members no longer in them (a state file an earlier
   * build changed groups in). Returns whether anything was dropped.
   */
  #pruneHiddenTitles(): boolean {
    let pruned = false;
    for (const [householdId, members] of Object.entries(this.#state.appHiddenTitles ?? {})) {
      for (const member of Object.keys(members)) {
        if (this.#isMember(householdId, member)) continue;
        this.#setHiddenTitles(householdId, member, {});
        pruned = true;
      }
    }
    return pruned;
  }

  // Household sign-in (household-login.ts). Every change below is made in one synchronous transaction
  // (#loginTransaction): records are inserted or deleted, the household's generation renewed, and the connections of
  // what ended closed, all before the state file write is awaited. Ending is deleting; nothing is worked out later.

  /**
   * What household sign-in's fingerprint reads of this install (the legacy address rule, whether the household listener
   * routes anything, the Jellyfin it relays to) and what closes connections when access ends. Then ends what changed while
   * JellyPass was stopped (a fingerprint mismatch, expiry) and saves it; until that is saved, a household it ended is
   * unavailable (loginUnavailable) and the store retries. Unchanged households need no write.
   */
  public async configureLogin(config: { legacy?: LegacyAddressRule | undefined; routes: boolean; backend: string; onEnded: (ending: LoginEnding) => void }): Promise<void> {
    this.#loginConfig = { legacy: config.legacy, routes: config.routes, backend: config.backend };
    this.#onLoginEnded = config.onEnded;
    const mismatched: string[] = [];
    const { ended } = this.#loginTransaction(() => {
      for (const [householdId, login] of Object.entries(this.#state.householdLogins ?? {})) {
        if (Object.keys(login.sessions).length === 0 || login.fingerprint === this.#fingerprint(householdId)) continue;
        this.#endHousehold(householdId);
        mismatched.push(householdId);
      }
      this.#expireSessions();
    });
    if (!ended) return;
    for (const householdId of mismatched) this.#unavailable.set(householdId, this.#mustSaveSerial);
    await this.#save().catch(() => undefined);
  }

  /** A household's sign-in as stored (read only; replaced, never changed in place, where callers keep parts of it). */
  public householdLogin(householdIdInput: string): Readonly<HouseholdLoginState> | undefined {
    return own(this.#state.householdLogins, normalizeId(householdIdInput));
  }

  /** Whether the household requires household sign-in: one in-memory read. */
  public loginRequired(householdId: string): boolean {
    return own(this.#state.householdLogins, householdId)?.required === true;
  }

  /** Whether an ending found at startup is still unsaved for this household (it does not serve until it is). */
  public loginUnavailable(householdId: string): boolean {
    return (this.#unavailable.get(householdId) ?? 0) > this.#savedSerial;
  }

  public loginGeneration(householdIdInput: string): string {
    const householdId = normalizeId(householdIdInput);
    let generation = this.#generations.get(householdId);
    if (generation === undefined) {
      generation = randomUUID();
      this.#generations.set(householdId, generation);
    }
    return generation;
  }

  /** The live, published session a device secret's hash names on this household address. */
  public loginSession(householdId: string, origin: string, hash: string): { id: string; session: Readonly<HouseholdDeviceSession> } | undefined {
    const login = own(this.#state.householdLogins, householdId);
    if (!login?.required) return undefined;
    for (const [id, session] of Object.entries(login.sessions)) {
      if (session.secretHash === hash && session.origin === origin && this.#live(session)) return { id, session };
    }
    return undefined;
  }

  /** The live, published session a token's hash is recorded under on this household address, and whose token it is. */
  public loginToken(householdId: string, origin: string, hash: string): { sessionId: string; userId: string } | undefined {
    const login = own(this.#state.householdLogins, householdId);
    if (!login?.required) return undefined;
    for (const [id, session] of Object.entries(login.sessions)) {
      const token = own(session.tokens, hash);
      if (token) return session.origin === origin && this.#live(session) && token.pending === undefined ? { sessionId: id, userId: token.userId } : undefined;
    }
    return undefined;
  }

  /** Notes a session's use; saved at most every LAST_SEEN_WRITE_MS. */
  public touchLoginSession(householdId: string, sessionId: string): void {
    const session = own(own(this.#state.householdLogins, householdId)?.sessions, sessionId);
    if (!session || this.#closed || Date.now() - Date.parse(session.lastSeenAt) < LAST_SEEN_WRITE_MS) return;
    session.lastSeenAt = new Date().toISOString();
    this.#save().catch(() => undefined);
  }

  /** Ends every session past its expiry (S2), so their idle connections close too. */
  public sweepLoginSessions(): void {
    if (this.#closed) return;
    if (this.#loginTransaction(() => this.#expireSessions()).ended) this.#save().catch(() => undefined);
  }

  /** Sets or changes the password (hashed by the caller since `generation`): every device session ends. */
  public async setLoginPassword(householdIdInput: string, password: HouseholdPasswordHash, generation: string): Promise<void> {
    this.#assertOpen();
    const householdId = normalizeId(householdIdInput);
    const { ended } = this.#loginTransaction(() => {
      this.#requireGroup(householdId);
      if (this.loginGeneration(householdId) !== generation) throw new HouseholdLoginError('household sign-in changed while the password was hashed; try again', 'household_sign_in_changed', 409);
      const login = own(this.#state.householdLogins, householdId) ?? { required: false, sessions: {} };
      this.#setLogin(householdId, { ...login, password, passwordChangedAt: new Date().toISOString() });
      this.#endHousehold(householdId);
    });
    await this.#saveEnded(ended);
  }

  /** Clears the password (refused while required): every device session ends. */
  public async clearLoginPassword(householdIdInput: string): Promise<void> {
    this.#assertOpen();
    const householdId = normalizeId(householdIdInput);
    const { ended } = this.#loginTransaction(() => {
      this.#requireGroup(householdId);
      const login = own(this.#state.householdLogins, householdId);
      if (login?.required) throw new HouseholdLoginError('turn "Require household sign-in" off before clearing the password', 'household_sign_in_required_on', 409);
      this.#endHousehold(householdId);
      if (login) this.#setLogin(householdId, undefined);
    });
    await this.#saveEnded(ended);
  }

  /** Turns "Require household sign-in" on (with a password only) or off: every device session ends either way. */
  public async setLoginRequired(householdIdInput: string, required: boolean): Promise<void> {
    this.#assertOpen();
    const householdId = normalizeId(householdIdInput);
    const { ended } = this.#loginTransaction(() => {
      this.#requireGroup(householdId);
      const login = own(this.#state.householdLogins, householdId);
      if ((login?.required ?? false) === required) return;
      if (!login?.password) throw new HouseholdLoginError('set a household password first', 'household_password_not_set', 409);
      // Ended while the switch is as it was, so turning it off closes what it let in too.
      this.#endHousehold(householdId, required);
      this.#setLogin(householdId, { ...login, required });
    });
    await this.#saveEnded(ended);
  }

  /** "Sign out every device" (S1). */
  public async endLoginHousehold(householdIdInput: string): Promise<void> {
    this.#assertOpen();
    const householdId = normalizeId(householdIdInput);
    const { ended } = this.#loginTransaction(() => {
      this.#requireGroup(householdId);
      this.#endHousehold(householdId);
    });
    await this.#saveEnded(ended);
  }

  /** Ends one device session and its tokens (S2); false when there is none. */
  public async endLoginSession(householdIdInput: string, sessionId: string): Promise<boolean> {
    this.#assertOpen();
    const householdId = normalizeId(householdIdInput);
    if (!own(own(this.#state.householdLogins, householdId)?.sessions, sessionId)) return false;
    await this.#saveEnded(this.#loginTransaction(() => this.#endSession(householdId, sessionId)).ended);
    return true;
  }

  /** Ends one profile's token (S2); its device session stays. */
  public async endLoginToken(householdId: string, hash: string): Promise<void> {
    this.#assertOpen();
    const login = own(this.#state.householdLogins, householdId);
    const sessionId = Object.entries(login?.sessions ?? {}).find(([, session]) => own(session.tokens, hash))?.[0];
    if (sessionId === undefined) return;
    await this.#saveEnded(this.#loginTransaction(() => this.#endToken(householdId, sessionId, hash)).ended);
  }

  /**
   * Records a new device session for an unlock whose password was checked: only if the switch is still on, the
   * household's generation is the one the unlock began under and the password is the one it checked, and, when it
   * replaces the device's live session, that session is still live (so one of two concurrent replacements commits). It
   * is pending (authorizes nothing, marked with this attempt's ID) until it is published (see LoginGrant), after a write
   * that contains it succeeded; a failed write removes it. Beyond MAX_SESSIONS_PER_HOUSEHOLD the least recently used
   * session ends.
   */
  public async addLoginSession(candidate: {
    householdId: string; origin: string; generation: string; passwordHash: string; replaces?: string;
    carrier: 'cookie' | 'device'; label: string; secretHash: string;
  }): Promise<LoginGrant & { id: string; session: HouseholdDeviceSession } | 'changed' | 'not_saved'> {
    this.#assertOpen();
    const { householdId } = candidate;
    const id = randomBytes(16).toString('hex');
    const attempt = randomBytes(16).toString('hex');
    const valid = () => {
      const login = own(this.#state.householdLogins, householdId);
      return login?.required === true && login.password?.hash === candidate.passwordHash && this.loginGeneration(householdId) === candidate.generation;
    };
    const { result: session } = this.#loginTransaction(() => {
      const login = own(this.#state.householdLogins, householdId);
      if (!login || !valid()) return undefined;
      if (candidate.replaces !== undefined) {
        const replaced = own(login.sessions, candidate.replaces);
        if (!replaced || !this.#live(replaced)) return undefined;
        this.#endSession(householdId, candidate.replaces);
      }
      const byUse = Object.entries(login.sessions).sort(([, left], [, right]) => left.lastSeenAt.localeCompare(right.lastSeenAt));
      while (byUse.length >= MAX_SESSIONS_PER_HOUSEHOLD) this.#endSession(householdId, (byUse.shift() as [string, HouseholdDeviceSession])[0]);
      const now = new Date().toISOString();
      const created: HouseholdDeviceSession = { secretHash: candidate.secretHash, carrier: candidate.carrier, label: candidate.label, origin: candidate.origin, createdAt: now, lastSeenAt: now, tokens: {}, pending: attempt };
      login.sessions[id] = created;
      login.fingerprint = this.#fingerprint(householdId);
      return created;
    });
    if (!session) return 'changed';
    const record = () => own(own(this.#state.householdLogins, householdId)?.sessions, id);
    const saved = await this.#saved(attempt, record, valid);
    return typeof saved === 'object' ? { ...saved, id, session: clone(session) } : saved;
  }

  /**
   * Records the token a profile sign-in issued, under the device session it began under: only if the switch is still on,
   * the generation unchanged, the session live, the token that was the sign-in's only proof (`viaToken`) still recorded,
   * and `allowed()` (the issued user still a member, within the device's Kids scope). Pending and published as
   * addLoginSession's. A token already recorded is never moved: `owned` when it is this session's for this user (nothing
   * to record), `conflict` otherwise (a pending record of it included). Beyond MAX_TOKENS_PER_SESSION the session's oldest
   * token ends.
   */
  public async addLoginToken(candidate: {
    householdId: string; generation: string; sessionId: string; viaToken?: string | undefined; hash: string; userId: string; allowed: () => boolean;
  }): Promise<LoginGrant | 'owned' | 'conflict' | 'changed' | 'not_saved'> {
    this.#assertOpen();
    const { householdId, sessionId, hash } = candidate;
    const sessionOf = () => {
      const login = own(this.#state.householdLogins, householdId);
      return login?.required ? own(login.sessions, sessionId) : undefined;
    };
    const valid = () => {
      const session = sessionOf();
      return session !== undefined && this.#live(session) && this.loginGeneration(householdId) === candidate.generation
        && (candidate.viaToken === undefined || (own(session.tokens, candidate.viaToken) ?? { pending: '' }).pending === undefined)
        && candidate.allowed();
    };
    const attempt = randomBytes(16).toString('hex');
    const { result: outcome } = this.#loginTransaction((): 'inserted' | 'owned' | 'conflict' | 'changed' => {
      const session = sessionOf();
      if (!session || !valid()) return 'changed';
      const owner = this.#tokenOwner(hash);
      if (owner) return owner.sessionId === sessionId && sameUserId(owner.userId, candidate.userId) && !owner.pending ? 'owned' : 'conflict';
      const byAge = Object.entries(session.tokens).sort(([, left], [, right]) => left.at.localeCompare(right.at));
      while (byAge.length >= MAX_TOKENS_PER_SESSION) this.#endToken(householdId, sessionId, (byAge.shift() as [string, { at: string }])[0]);
      session.tokens[hash] = { userId: candidate.userId, at: new Date().toISOString(), pending: attempt };
      return 'inserted';
    });
    if (outcome !== 'inserted') return outcome;
    return this.#saved(attempt, () => own(sessionOf()?.tokens, hash), valid);
  }

  /**
   * Waits for a write that contains the record `attempt` made (still pending, so a restart drops it: see load), then
   * hands the caller its LoginGrant: `not_saved` if that write failed (which removed the record, see #write), `changed`
   * if the record is gone or no longer that attempt's. There is no second write before anything is handed out: the
   * record is published synchronously, as the caller answers (see LoginGrant), and saved without its mark afterwards.
   */
  async #saved(attempt: string, record: () => { pending?: string } | undefined, recheck: () => boolean): Promise<LoginGrant | 'changed' | 'not_saved'> {
    try {
      await this.#save();
    } catch {
      return 'not_saved';
    }
    if (record()?.pending !== attempt) {
      this.#discard(attempt);
      return 'changed';
    }
    let settled = false;
    return {
      publish: (still = () => true) => {
        if (settled) return false;
        settled = true;
        const current = record();
        if (current?.pending !== attempt || !recheck() || !still()) {
          this.#discard(attempt);
          return false;
        }
        delete current.pending;
        // Handed out from here on: saved like an ending, retried until a write contains it and written at close(). Until
        // then the file still marks it, so a crash (not an orderly stop) before that drops it.
        this.#mustSaveSerial += 1;
        this.#save().catch(() => undefined);
        return true;
      },
      abandon: () => {
        if (settled) return;
        settled = true;
        this.#discard(attempt);
      },
    };
  }

  /** Removes the record `attempt` made if it was never published (it may be on disk), and saves that like any ending. */
  #discard(attempt: string): void {
    const { ended } = this.#loginTransaction(() => {
      for (const [householdId, login] of Object.entries(this.#state.householdLogins ?? {})) {
        for (const [sessionId, session] of Object.entries(login.sessions)) {
          if (session.pending === attempt) return this.#endSession(householdId, sessionId);
          const hash = Object.keys(session.tokens).find((key) => session.tokens[key]?.pending === attempt);
          if (hash !== undefined) return this.#endToken(householdId, sessionId, hash);
        }
      }
      return undefined;
    });
    if (ended) this.#save().catch(() => undefined);
  }

  /**
   * Runs one synchronous change; with `compare`, every household whose fingerprint (members, routed addresses, backend)
   * differs afterwards ends. On success the collected ending is applied (generations renewed, pending records
   * forgotten) and its connections are closed, before the caller awaits any write; on a throw nothing of it applies.
   * `ended`: some record or sign-in household was ended, so a failed write is StateNotSavedError.
   */
  #loginTransaction<T>(mutate: () => T, compare = false): { result: T; ended: boolean } {
    const before = compare ? this.#fingerprints() : undefined;
    const ending = { ...emptyEnding(), bumped: new Set<string>() };
    this.#ending = ending;
    let result: T;
    try {
      result = mutate();
      if (before) {
        const after = this.#fingerprints();
        for (const householdId of new Set([...before.keys(), ...after.keys()])) {
          if (before.get(householdId) !== after.get(householdId)) this.#endHousehold(householdId);
        }
      }
    } finally {
      this.#ending = undefined;
    }
    for (const householdId of ending.bumped) this.#generations.set(householdId, randomUUID());
    for (const householdId of ending.switchedOn) this.#switchedOn.set(householdId, (this.#switchedOn.get(householdId) ?? 0) + 1);
    const ended = ending.households.size + ending.sessions.size + ending.tokens.size > 0;
    if (!ended) return { result, ended };
    this.#mustSaveSerial += 1;
    try {
      this.#onLoginEnded(ending);
    } catch (error) {
      console.error(JSON.stringify({ level: 'error', message: 'household sign-in could not close connections', error: error instanceof Error ? error.message : String(error) }));
    }
    return { result, ended };
  }

  /** S1: deletes every device session and token of the household and renews its generation (in a transaction). */
  #endHousehold(householdId: string, switchedOn = false): void {
    const ending = this.#ending as LoginEnding & { bumped: Set<string> };
    ending.bumped.add(householdId);
    const login = own(this.#state.householdLogins, householdId);
    // A household with the switch off and no session (a password set, at most) has nothing to end: it is main's.
    if (!login || !(switchedOn || login.required || Object.keys(login.sessions).length > 0)) return;
    ending.households.add(householdId);
    if (switchedOn) ending.switchedOn.add(householdId);
    for (const sessionId of Object.keys(login.sessions)) this.#endSession(householdId, sessionId);
    delete login.fingerprint;
  }

  /** S2: deletes one device session and its tokens (in a transaction). */
  #endSession(householdId: string, sessionId: string): void {
    const ending = this.#ending as LoginEnding;
    const login = own(this.#state.householdLogins, householdId) as HouseholdLoginState;
    const session = own(login.sessions, sessionId);
    if (!session) return;
    ending.sessions.add(sessionId);
    for (const hash of Object.keys(session.tokens)) ending.tokens.add(hash);
    delete login.sessions[sessionId];
  }

  /** S2: deletes one token (in a transaction). */
  #endToken(householdId: string, sessionId: string, hash: string): void {
    const session = own(own(this.#state.householdLogins, householdId)?.sessions, sessionId);
    if (!session || !own(session.tokens, hash)) return;
    (this.#ending as LoginEnding).tokens.add(hash);
    delete session.tokens[hash];
  }

  #expireSessions(): void {
    const now = Date.now();
    for (const [householdId, login] of Object.entries(this.#state.householdLogins ?? {})) {
      for (const [sessionId, session] of Object.entries(login.sessions)) if (sessionExpiresAt(session) <= now) this.#endSession(householdId, sessionId);
    }
  }

  /** Activated (not pending) and not expired. */
  #live(session: Readonly<HouseholdDeviceSession>): boolean {
    return session.pending === undefined && sessionExpiresAt(session) > Date.now();
  }

  #tokenOwner(hash: string): { sessionId: string; userId: string; pending: boolean } | undefined {
    for (const login of Object.values(this.#state.householdLogins ?? {})) {
      for (const [sessionId, session] of Object.entries(login.sessions)) {
        const token = own(session.tokens, hash);
        if (token) return { sessionId, userId: token.userId, pending: token.pending !== undefined || session.pending !== undefined };
      }
    }
    return undefined;
  }

  /**
   * Whether a token is recorded, published or still pending (a sign-in that may yet hand it out), in a household that
   * requires sign-in: one a cleanup must never sign out at Jellyfin, whichever household's request presented it.
   */
  public loginTokenHeld(hash: string): boolean {
    for (const login of Object.values(this.#state.householdLogins ?? {})) {
      if (!login.required) continue;
      for (const session of Object.values(login.sessions)) {
        if (own(session.tokens, hash)) return sessionExpiresAt(session) > Date.now();
      }
    }
    return false;
  }

  /**
   * Whether what let a request in is still valid (see Admission): for a household with the switch off, that the switch
   * was not turned on since; otherwise that the household still requires sign-in under the same generation, and the
   * request's device session and token, if any, are still recorded and published. Used only for the household app's
   * acceptance check (HouseholdAppRequest.alive): work already accepted is never stopped by it.
   */
  public loginAdmissionLive(admission: Readonly<Admission>): boolean {
    if (admission.ended) return false;
    if (!admission.protected) return (this.#switchedOn.get(admission.householdId) ?? 0) === admission.switchedOn;
    const login = own(this.#state.householdLogins, admission.householdId);
    if (!login?.required || this.loginGeneration(admission.householdId) !== admission.generation) return false;
    if (admission.sessionId === undefined) return true;
    const session = own(login.sessions, admission.sessionId);
    if (!session || !this.#live(session)) return false;
    if (admission.tokenHash === undefined) return true;
    const token = own(session.tokens, admission.tokenHash);
    return token !== undefined && token.pending === undefined;
  }

  /** How many times the household's switch was turned on in this process (see loginAdmissionLive). */
  public loginSwitchedOn(householdId: string): number {
    return this.#switchedOn.get(householdId) ?? 0;
  }

  #fingerprint(householdId: string): string {
    return loginFingerprint({
      householdId,
      members: own(this.#state.groups, householdId)?.userIds ?? [],
      entry: own(this.#state.householdAddresses, householdId),
      ...this.#loginConfig,
    });
  }

  /** The fingerprint of every household that has household sign-in state. */
  #fingerprints(): Map<string, string> {
    return new Map(Object.keys(this.#state.householdLogins ?? {}).map((householdId) => [householdId, this.#fingerprint(householdId)]));
  }

  #setLogin(householdId: string, login: HouseholdLoginState | undefined): void {
    const { [householdId]: _, ...others } = this.#state.householdLogins ?? {};
    const next = login ? { ...others, [householdId]: login } : others;
    if (Object.keys(next).length > 0) this.#state.householdLogins = next;
    else delete this.#state.householdLogins;
  }

  #requireGroup(householdId: string): void {
    if (!own(this.#state.groups, householdId)) throw new HouseholdLoginError('household not found', 'household_not_found', 404);
  }

  /** Saves; a failed write after an ending is StateNotSavedError (the ending stays in effect, and is retried). */
  async #saveEnded(ended: boolean): Promise<void> {
    try {
      await this.#save();
    } catch (error) {
      throw ended ? new StateNotSavedError(error) : error;
    }
  }

  /**
   * After a failed write that left an ending or a handed-out grant unsaved (see #mustSaveSerial): one coalesced retry of
   * the latest state, backing off to a minute.
   */
  #scheduleRetry(): void {
    if (this.#closed || this.#retry || this.#savedSerial >= this.#mustSaveSerial) return;
    this.#retryMs = Math.min(60_000, this.#retryMs ? this.#retryMs * 2 : 1_000);
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      this.#save().catch(() => undefined);
    }, this.#retryMs);
    this.#retry.unref();
  }

  /** Every mutator calls this before touching state, so a change refused after close() leaves memory untouched too. */
  #assertOpen(): void {
    if (this.#closed) throw new Error('state store is closed');
  }

  /**
   * Persists the state. One write runs at a time; saves requested while a write is in flight
   * share the next one, which serializes the state when it starts and so includes every change
   * made before it.
   */
  #save(): Promise<void> {
    if (this.#closed) return Promise.reject(new Error('state store is closed'));
    if (this.#queued) return this.#queued;
    const queued = this.#writing.catch(() => undefined).then(() => {
      this.#queued = undefined;
      return this.#write();
    });
    this.#queued = queued;
    this.#writing = queued;
    return queued;
  }

  /**
   * Refuses further changes, then waits for the write in flight and any queued behind it, so the state file is complete
   * when the process exits; if an ending or a handed-out grant is still unsaved then (its write failed, its retry not
   * run yet), writes once more. Rejects if the last write failed: the file on disk is then missing changes.
   */
  public async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#retry);
    this.#retry = undefined;
    await this.#writing.catch(() => undefined);
    if (this.#savedSerial < this.#mustSaveSerial) this.#writing = this.#write();
    await this.#writing;
  }

  async #write(): Promise<void> {
    // A unique name per write, so a stray concurrent writer can never rename another's file.
    const temporary = `${this.#file}.${randomUUID()}.tmp`;
    // The intents this write holds, taken with the state it serializes; so are the endings and pending sign-in records.
    const intents = Object.keys(this.#state.appRequestIntents ?? {});
    const serial = this.#mustSaveSerial;
    const pending = pendingAttempts(this.#state);
    try {
      await mkdir(path.dirname(this.#file), { recursive: true });
      // The invariants the loader holds a file to hold for every write too.
      const problem = this.#state.householdLogins === undefined ? undefined : loginStateProblem(this.#state.householdLogins, new Set(Object.keys(this.#state.groups)));
      if (problem) throw new Error(`refusing to write invalid household sign-in state: ${problem}`);
      await writeFile(temporary, `${JSON.stringify(this.#state, null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, this.#file);
      this.#durableIntents = new Set(intents);
      this.#savedSerial = Math.max(this.#savedSerial, serial);
      this.#retryMs = 0;
    } catch (error) {
      // Synchronously, before any later write can serialize them: pending records this write held were never saved.
      dropPendingLogins(this.#state, (attempt) => pending.has(attempt));
      await rm(temporary, { force: true }).catch(() => undefined);
      this.#scheduleRetry();
      throw error;
    }
  }
}

/** The attempt IDs of every pending household sign-in record (see HouseholdDeviceSession.pending). */
function pendingAttempts(state: GrantState): Set<string> {
  const attempts = new Set<string>();
  for (const login of Object.values(state.householdLogins ?? {})) {
    for (const session of Object.values(login.sessions)) {
      if (session.pending !== undefined) attempts.add(session.pending);
      for (const token of Object.values(session.tokens)) if (token.pending !== undefined) attempts.add(token.pending);
    }
  }
  return attempts;
}

/** Deletes the pending records whose attempt `drop` names: never published, they authorized nothing, so nothing closes. */
function dropPendingLogins(state: GrantState, drop: (attempt: string) => boolean): void {
  for (const login of Object.values(state.householdLogins ?? {})) {
    for (const [sessionId, session] of Object.entries(login.sessions)) {
      if (session.pending !== undefined && drop(session.pending)) {
        delete login.sessions[sessionId];
        continue;
      }
      for (const [hash, token] of Object.entries(session.tokens)) if (token.pending !== undefined && drop(token.pending)) delete session.tokens[hash];
    }
  }
}

/** Publish only complete, synced backups; a rollback followed by another upgrade must preserve its new source too. */
async function writeUpgradeBackup(file: string, primary: string, contents: string): Promise<void> {
  const temporary = `${primary}.${randomUUID()}.tmp`;
  let backup = primary;
  let createdTemporary = false;
  try {
    try {
      const handle = await open(temporary, 'wx', 0o600);
      createdTemporary = true;
      try {
        await handle.writeFile(contents, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      for (;;) {
        try {
          // link publishes atomically without replacing any existing backup.
          await link(temporary, backup);
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          if (await readFile(backup, 'utf8') === contents) break;
          backup = `${primary.slice(0, -4)}.${new Date().toISOString().replace(/[-:]|\.\d{3}/g, '')}.${randomUUID()}.bak`;
        }
      }
      // Make the published directory entry durable before the state file can advance to the new schema.
      const directory = await open(path.dirname(file), 'r');
      try {
        await directory.sync();
      } catch (error) {
        if (!['EINVAL', 'EPERM', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      } finally {
        await directory.close();
      }
      if (backup !== primary) console.info(JSON.stringify({ level: 'info', message: 'pre-upgrade state backup saved', path: backup }));
    } finally {
      if (createdTemporary) await rm(temporary, { force: true }).catch(() => undefined);
    }
  } catch (error) {
    throw new Error(`could not write pre-upgrade state backup ${backup}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/** Part of a grant moved to another item: merged into that item's grant by GrantStore.mergeGrants. */
export interface GrantMove {
  itemId: string;
  requests: Record<string, string>;
  manualUserIds: string[];
  groupIds: string[];
  mediaType?: string;
}

/** What stays on a moved grant's deleted item, orphaned, because it could not be attributed to a target. */
export interface GrantRemainder {
  requests: Record<string, string>;
  manualUserIds: string[];
  groupIds: string[];
  reason: string;
  /** The items the rest of the grant moved to. */
  movedTo: string[];
}

/** Audit fields to set on a rebuilt grant; a field that is absent is carried over from the previous grant. */
type GrantAudit = Partial<Pick<GrantRecord, 'joins'>>;

/** A household's Kids mode before anything is set: off, with no profiles and no devices. */
function emptyKids(actor: KidsActor): HouseholdKids {
  return { enabled: false, profileIds: [], unknownDevices: 'all_profiles', devices: {}, updatedAt: new Date().toISOString(), updatedBy: actor };
}

/** Whether a state file's householdKids is a map of HouseholdKids, each binding a DeviceId as a non-empty string. */
function validHouseholdKids(value: unknown): boolean {
  const record = (entry: unknown): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry);
  if (!record(value)) return false;
  return Object.values(value).every((kids) => record(kids)
    && typeof kids.enabled === 'boolean'
    && Array.isArray(kids.profileIds) && kids.profileIds.every((id) => typeof id === 'string')
    && kids.unknownDevices === 'all_profiles'
    && record(kids.devices)
    && Object.values(kids.devices).every((binding) => record(binding) && typeof binding.id === 'string'
      && typeof binding.deviceId === 'string' && binding.deviceId !== '' && binding.scope === 'kids'));
}

/** Whether a state file's keptRestricted is a map of KeptRestricted. */
function validKeptRestricted(value: unknown): boolean {
  const record = (entry: unknown): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry);
  return record(value) && Object.values(value).every((kept) => record(kept)
    && typeof kept.groupId === 'string' && typeof kept.groupName === 'string'
    && typeof kept.at === 'string' && Number.isFinite(Date.parse(kept.at)));
}

/** A household's countries when its filter is off. */
const NO_COUNTRIES: readonly string[] = Object.freeze([]);

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

function sameUserId(left: string, right: string): boolean {
  const key = (value: string) => value.toLowerCase().replace(/[{}-]/g, '');
  return key(left) === key(right);
}

export function normalizeId(value: string): string {
  return value.trim().toLowerCase();
}

/** A member's key in GrantState.appHiddenTitles: their Jellyfin ID, lower case and without dashes, as the app compares it. */
function memberKey(userId: string): string {
  return normalizeId(userId).replace(/-/g, '');
}

const HIDDEN_TITLE_KEY = /^(?:movie|tv):[1-9][0-9]{0,9}$/;
const ISO_INSTANT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,3})?Z$/;

/** Whether `value` is a well-formed GrantState.appHiddenTitles: members by key, each at most the limit of valid entries. */
function validHiddenTitles(value: unknown): boolean {
  const isRecord = (entry: unknown): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry);
  if (!isRecord(value)) return false;
  return Object.values(value).every((members) => isRecord(members) && Object.entries(members).every(([member, titles]) =>
    /^[0-9a-z]{1,64}$/.test(member)
    && isRecord(titles)
    && Object.keys(titles).length <= MAX_HIDDEN_TITLES_PER_MEMBER
    && Object.entries(titles).every(([key, at]) => HIDDEN_TITLE_KEY.test(key) && Number(key.split(':')[1]) <= 2_147_483_647
      && typeof at === 'string' && ISO_INSTANT.test(at) && Number.isFinite(Date.parse(at)))));
}

function pendingSync(previous?: SyncStatus): SyncStatus {
  return {
    state: 'pending',
    attempts: previous?.attempts ?? 0,
    ...(previous?.lastSuccessAt ? { lastSuccessAt: previous.lastSuccessAt } : {}),
  };
}

function orphanedSync(previous: SyncStatus, reason: string): SyncStatus {
  return {
    state: 'orphaned',
    attempts: previous.attempts,
    lastAttemptAt: new Date().toISOString(),
    lastError: reason.slice(0, 1000),
    ...(previous.lastSuccessAt ? { lastSuccessAt: previous.lastSuccessAt } : {}),
  };
}

/**
 * See GrantStore.writeAppRequests. A pending record is never pruned (it is still being followed). Settled records
 * (completed, declined, deleted, failed) are kept for APP_REQUEST_RETENTION_MS, at most MAX_APP_REQUESTS_PER_HOUSEHOLD
 * of them per household (its own newest; one household's volume never prunes another's).
 */
function pruneAppRequests(records: Record<string, AppRequestRecord>, now: number): Record<string, AppRequestRecord> {
  const kept: Array<[string, AppRequestRecord]> = [];
  const settled: Array<[string, AppRequestRecord]> = [];
  for (const entry of Object.entries(records)) (entry[1].status === 'pending' ? kept : settled).push(entry);
  const perHousehold = new Map<string, number>();
  settled.sort(([, left], [, right]) => right.createdAt.localeCompare(left.createdAt));
  for (const entry of settled) {
    const [, record] = entry;
    const count = (perHousehold.get(record.householdId) ?? 0) + 1;
    perHousehold.set(record.householdId, count);
    if (now - Date.parse(record.createdAt) <= APP_REQUEST_RETENTION_MS && count <= MAX_APP_REQUESTS_PER_HOUSEHOLD) kept.push(entry);
  }
  return Object.fromEntries(kept);
}

/**
 * See GrantStore.writeAppRequests. A tombstone is kept until its `expiresAt`, and after it while any of its
 * `requestIds` is not handled yet (once handled, a request is never granted again), at most APP_REQUEST_RETENTION_MS
 * after it was made.
 */
function pruneTombstones(tombstones: Record<string, AppSafetyTombstone>, handled: ReadonlySet<string>, now: number): Record<string, AppSafetyTombstone> {
  return Object.fromEntries(Object.entries(tombstones).filter(([, tombstone]) => now < Date.parse(tombstone.expiresAt)
    || (tombstone.requestIds.some((id) => !handled.has(id)) && now - Date.parse(tombstone.createdAt) <= APP_REQUEST_RETENTION_MS)));
}

/**
 * Whether a tombstone still decides a grant: it names a request not handled yet (until it is pruned, at most
 * APP_REQUEST_RETENTION_MS after it was made), or it is member-wide and before its `expiresAt` (the member's later
 * requests for the title are still joins). One that is neither is kept only until the next write prunes it.
 */
function outstandingTombstone(tombstone: AppSafetyTombstone, handled: ReadonlySet<string>, now: number): boolean {
  return (tombstone.requestIds.some((id) => !handled.has(id)) && now - Date.parse(tombstone.createdAt) <= APP_REQUEST_RETENTION_MS)
    || (tombstone.jellyfinUserId !== undefined && now < Date.parse(tombstone.expiresAt));
}

/**
 * `record`'s own entry for `key`, never a property it inherits: an ID can be one (`constructor`), and the household ID of
 * a request is whatever label its Host names.
 */
function own<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

/**
 * Gathers removal records written by earlier development builds into GrantState.removedAccess, keeping every mark:
 * per-grant `removedUserIds` / `removedGroupIds` (household library joins) and the state's `removedManualAccess`
 * (grant moves). Both were keyed by item like removedAccess, with the same meaning per kind. Resolves true when the state
 * changed and must be saved. A 2.1.1 state file has neither and is left as it is.
 */
function liftRemovals(state: GrantState): boolean {
  const legacy = state as GrantState & { removedManualAccess?: Record<string, AccessRemovals> };
  const found: Array<[string, AccessRemovals]> = Object.entries(legacy.removedManualAccess ?? {});
  for (const grant of Object.values(state.grants)) {
    const marked = grant as GrantRecord & { removedUserIds?: string[]; removedGroupIds?: string[] };
    if (!marked.removedUserIds && !marked.removedGroupIds) continue;
    found.push([grant.itemId, { userIds: marked.removedUserIds ?? [], groupIds: marked.removedGroupIds ?? [] }]);
    delete marked.removedUserIds;
    delete marked.removedGroupIds;
  }
  if (!legacy.removedManualAccess && found.length === 0) return false;
  delete legacy.removedManualAccess;
  const removedAccess = { ...state.removedAccess };
  for (const [itemIdInput, removals] of found) {
    const itemId = normalizeId(itemIdInput);
    const userIds = [...new Set([...(removedAccess[itemId]?.userIds ?? []), ...(removals.userIds ?? []).map(normalizeId)])].sort();
    const groupIds = [...new Set([...(removedAccess[itemId]?.groupIds ?? []), ...(removals.groupIds ?? []).map(normalizeId)])].sort();
    if (userIds.length === 0 && groupIds.length === 0) continue;
    removedAccess[itemId] = { ...(userIds.length ? { userIds } : {}), ...(groupIds.length ? { groupIds } : {}) };
  }
  if (Object.keys(removedAccess).length > 0) state.removedAccess = removedAccess;
  return true;
}

function migrateState(value: unknown): { state: GrantState; changed: boolean; seedCounts?: { on: number; total: number; unmatched: number } } {
  if (!value || typeof value !== 'object') throw new Error('state file must be a JSON object');
  const candidate = value as {
    version?: unknown;
    grants?: unknown;
    groups?: unknown;
    catalog?: unknown;
    claims?: unknown;
    passwordlessUserIds?: unknown;
    handledRequestIds?: unknown;
  };
  if (!candidate.grants || typeof candidate.grants !== 'object') throw new Error('state file is missing grants');
  if (typeof candidate.version === 'number' && candidate.version >= 1 && candidate.version < 7) {
    throw new Error('1.x state (schema v1–v6) is unsupported: upgrade via 3.9.x first');
  }
  if (candidate.version !== 10 && candidate.version !== 9 && candidate.version !== 8 && candidate.version !== 7) throw new Error('unsupported state schema version');
  if (!candidate.groups || typeof candidate.groups !== 'object') throw new Error('state file is missing groups');
  if (!candidate.catalog || typeof candidate.catalog !== 'object') throw new Error('state file is missing catalog');
  if (!Array.isArray(candidate.passwordlessUserIds)) throw new Error('state file is missing passwordlessUserIds');
  const addresses = (value as { householdAddresses?: unknown }).householdAddresses;
  if (addresses !== undefined && (!addresses || typeof addresses !== 'object' || Array.isArray(addresses))) {
    throw new Error('state file has an invalid householdAddresses');
  }
  const hidden = (value as { appHiddenTitles?: unknown }).appHiddenTitles;
  if (hidden !== undefined && !validHiddenTitles(hidden)) throw new Error('state file has an invalid appHiddenTitles');
  const extra = value as GrantState;
  const safeMap = (v: unknown): v is Record<string, unknown> => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    try { ids(Object.keys(v)); return true; } catch { return false; }
  };
  if (extra.kidsRestrictions !== undefined) {
    if (!safeMap(extra.kidsRestrictions)) throw new Error('invalid kidsRestrictions');
    for (const r of Object.values(extra.kidsRestrictions)) {
      validateRestrictions(r);
      if (!Number.isSafeInteger(r.revision) || r.revision < 1 || !Number.isFinite(Date.parse(r.updatedAt))) throw new Error('invalid kidsRestrictions metadata');
    }
  }
  if (extra.kidsProfilePolicies !== undefined && (!safeMap(extra.kidsProfilePolicies) || !Object.values(extra.kidsProfilePolicies).every(validPolicyState))) throw new Error('invalid kidsProfilePolicies');
  if (extra.kidsLibraryNotices !== undefined && (!safeMap(extra.kidsLibraryNotices) || !Object.values(extra.kidsLibraryNotices).every(validLibraryNotices))) throw new Error('invalid kidsLibraryNotices');
  const kids = (value as { householdKids?: unknown }).householdKids;
  if (kids !== undefined && !validHouseholdKids(kids)) throw new Error('state file has an invalid householdKids');
  const origin = (value as { householdOriginFilters?: unknown }).householdOriginFilters;
  if (origin !== undefined && (!safeMap(origin) || !validOriginFilters(origin))) throw new Error('state file has an invalid householdOriginFilters');
  if (extra.keptRestricted !== undefined && !validKeptRestricted(extra.keptRestricted)) throw new Error('state file has an invalid keptRestricted');
  if (extra.forgottenWithoutSeerrAt !== undefined && !Number.isFinite(Date.parse(extra.forgottenWithoutSeerrAt))) throw new Error('state file has an invalid forgottenWithoutSeerrAt');
  if (candidate.version === 9) {
    // Schema 10 adds household sign-in, off for every household: nothing of it carries over.
    const state = value as GrantState;
    delete state.householdLogins;
    checkFeatures(state);
    state.version = 10;
    return { state, changed: true };
  }
  if (candidate.version !== 10) {
    const state = value as GrantState;
    delete state.householdLogins;
    const legacy = process.env.TV_ADDON_HOUSEHOLDS?.trim().toLowerCase();
    const selected = new Set(legacy?.split(',').map((id) => id.trim()).filter(Boolean));
    for (const group of Object.values(state.groups)) {
      group.appEnabled = true;
      group.tvAddonEnabled = legacy === '*' || selected.has(group.id.toLowerCase());
    }
    state.version = 10;
    const groups = Object.values(state.groups);
    const ids = new Set(groups.map((group) => group.id.toLowerCase()));
    return { state, changed: true, ...(legacy !== undefined ? { seedCounts: {
      on: groups.filter((group) => group.tvAddonEnabled).length,
      total: groups.length,
      unmatched: legacy === '*' ? 0 : [...selected].filter((id) => !ids.has(id)).length,
    } } : {}) };
  }
  checkFeatures(value as GrantState);
  const logins = (value as GrantState).householdLogins;
  const problem = logins === undefined ? undefined : loginStateProblem(logins, new Set(Object.keys((value as GrantState).groups)));
  if (problem) throw new Error(`state file has invalid household sign-in state: ${problem}`);
  return { state: value as GrantState, changed: false };
}

function checkFeatures(state: GrantState): void {
  for (const group of Object.values(state.groups)) {
    if (typeof group.appEnabled !== 'boolean' || typeof group.tvAddonEnabled !== 'boolean') throw new Error('state file has invalid household features');
  }
}
