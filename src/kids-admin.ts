import { randomBytes } from 'node:crypto';
import type { JellyfinClient, JellyfinDevice } from './jellyfin.js';
import { deviceHash, deviceKey, isKidsProfile, kidsScope, type KidsScope } from './kids-scope.js';
import type { GrantStore } from './store.js';
import type { HouseholdKids, KidsActor, KidsDeviceBinding } from './types.js';

/** The most recently seen devices kept per household, the least recently seen forgotten first. */
export const MAX_RECENT_DEVICES = 50;
/** The longest label a bound device may have. */
export const MAX_KIDS_LABEL_LENGTH = 64;
const ROOT: KidsActor = { kind: 'root' };

/** A device as a household's address saw it: the client metadata of its last request there. */
export interface SeenDevice {
  deviceId: string;
  client: string;
  deviceName: string;
  appVersion: string;
}

/** Where the household gateway refused a request because of Kids mode (the `path` of jfa_kids_refusals_total). */
export type KidsRefusalPath = 'sign_in' | 'token' | 'websocket' | 'app_get_this' | 'app_search' | 'app_discover';

/** A recently seen device as the admin API lists it: never its DeviceId, only its hash (`key`). */
export interface RecentDevice {
  key: string;
  client: string;
  deviceName: string;
  appVersion: string;
  lastUserId: string | null;
  lastUserName: string | null;
  lastActivity: string | null;
  /** Seen on the household's own address since JellyPass started. */
  seenHere: boolean;
}

/** What binding a device did about its sessions at Jellyfin. */
export type SignOutResult = 'revoked' | 'not_needed' | 'not_found' | 'failed' | 'not_requested';

export interface KidsAdminOptions {
  store: Pick<GrantStore, 'getGroup' | 'listGroups' | 'getHouseholdKids' | 'setHouseholdKids' | 'addKidsDevice' | 'removeKidsDevice'>;
  jellyfin: Pick<JellyfinClient, 'getUsers' | 'getDevices' | 'deleteDevice'>;
  now?: () => Date;
}

/**
 * Kids mode, as root manages it on the admin listener and as the household gateway applies it: each household's switch,
 * kids profiles and bound devices (GrantState.householdKids), the devices each household's address saw recently (kept in
 * memory only, at most {@link MAX_RECENT_DEVICES} per household), and the refusals Kids mode made. Changes are made one
 * at a time.
 */
export class KidsAdmin {
  readonly #store: KidsAdminOptions['store'];
  readonly #jellyfin: KidsAdminOptions['jellyfin'];
  readonly #now: () => Date;
  readonly #seen = new Map<string, Map<string, SeenDevice & { seenAt: string }>>();
  readonly #refusals = new Map<KidsRefusalPath, number>();
  #queue: Promise<unknown> = Promise.resolve();

  public constructor(options: KidsAdminOptions) {
    this.#store = options.store;
    this.#jellyfin = options.jellyfin;
    this.#now = options.now ?? (() => new Date());
  }

  /** The scope of a request to a household's address that carries these DeviceIds (see kidsScope). */
  public scope(householdId: string, memberIds: readonly string[], deviceIds: readonly string[]): KidsScope {
    return kidsScope(memberIds, this.#store.getHouseholdKids(householdId), deviceIds);
  }

  /** Remembers that a household's address saw this device just now. */
  public seen(householdId: string, device: SeenDevice): void {
    const key = deviceKey(device.deviceId);
    if (!key) return;
    let devices = this.#seen.get(householdId);
    if (!devices) {
      devices = new Map();
      this.#seen.set(householdId, devices);
    }
    devices.delete(key);
    devices.set(key, { ...device, seenAt: this.#now().toISOString() });
    while (devices.size > MAX_RECENT_DEVICES) devices.delete(devices.keys().next().value as string);
  }

  /** Counts a request Kids mode refused. */
  public refused(path: KidsRefusalPath): void {
    this.#refusals.set(path, (this.#refusals.get(path) ?? 0) + 1);
  }

  public renderMetrics(): string {
    const lines = [
      '# HELP jfa_kids_refusals_total Requests to a household address that Kids mode refused, by path (sign_in, token, websocket, app_get_this, app_search, app_discover).',
      '# TYPE jfa_kids_refusals_total counter',
    ];
    for (const [path, count] of [...this.#refusals].sort(([a], [b]) => a.localeCompare(b))) lines.push(`jfa_kids_refusals_total{path="${path}"} ${count}`);
    return `${lines.join('\n')}\n`;
  }

  /** A household's Kids mode, with each member's name and whether they could be a kids profile. */
  public async get(groupId: string): Promise<KidsView> {
    const group = this.#store.getGroup(groupId);
    if (!group) throw new Error('group not found');
    const users = await this.#jellyfin.getUsers();
    return this.#view(group.id, group.userIds, users);
  }

  /**
   * Turns a household's Kids mode on or off, or replaces its kids profiles. A kids profile must be a member of the
   * household, must not be a Jellyfin administrator (checked with Jellyfin now) and must not be another household's.
   * Bindings are kept whatever changes, so turning Kids mode off and on again restores it as it was.
   */
  public update(groupId: string, change: { enabled?: boolean; profileIds?: string[] }): Promise<KidsView> {
    return this.#serialized(async () => {
      const group = this.#store.getGroup(groupId);
      if (!group) throw new Error('group not found');
      const users = await this.#jellyfin.getUsers();
      if (change.profileIds !== undefined) {
        const administrator = change.profileIds.find((id) => users.some((user) => sameUser(user.Id, id) && user.Policy?.IsAdministrator === true));
        if (administrator) throw new Error(`profileIds must contain only profiles that are not a Jellyfin administrator: ${administrator} is one`);
      }
      await this.#store.setHouseholdKids(group.id, change, ROOT);
      return this.#view(group.id, group.userIds, users);
    });
  }

  /**
   * The devices recently used with the household: those its own address saw since JellyPass started, and every device
   * Jellyfin lists, kept only when the user Jellyfin says last used it is a member of the household. A device already
   * bound to the household is left out. Most recently active first.
   */
  public async recentDevices(groupId: string): Promise<{ devices: RecentDevice[] }> {
    const group = this.#store.getGroup(groupId);
    if (!group) throw new Error('group not found');
    return { devices: (await this.#recent(group.id, group.userIds)).map(({ deviceId: _, ...device }) => device) };
  }

  /**
   * Binds a recently seen device (by its `key`, see recentDevices) to the household's Kids mode, with a label. Unless the
   * user who last used it is one of the household's kids profiles, the device is then deleted at Jellyfin, which signs
   * out its sessions, so a grown-up's session on it ends at once (the binding already refuses its token).
   */
  public bindRecentDevice(groupId: string, input: { key: string; label: string }): Promise<{ binding: BindingView; signOut: SignOutResult; kids: KidsView }> {
    return this.#serialized(async () => {
      const group = this.#store.getGroup(groupId);
      if (!group) throw new Error('group not found');
      const label = kidsLabel(input.label);
      const found = (await this.#recent(group.id, group.userIds)).find((device) => device.key === input.key);
      if (!found) throw new Error('recent device not found');
      const now = this.#now().toISOString();
      const binding: KidsDeviceBinding = {
        id: randomBytes(16).toString('hex'),
        deviceId: found.deviceId,
        scope: 'kids',
        label,
        client: found.client,
        deviceName: found.deviceName,
        appVersion: found.appVersion,
        method: 'recent_device',
        boundAt: now,
        boundBy: ROOT,
      };
      const kids = await this.#store.addKidsDevice(group.id, binding);
      let signOut: SignOutResult = 'not_needed';
      if (!found.lastUserId || !isKidsProfile(kids.profileIds, found.lastUserId)) signOut = await this.#signOut(found.deviceId, 'bind');
      log('kids device bound', { householdId: group.id, bindingId: binding.id, device: deviceHash(found.deviceId), signOut });
      const users = await this.#jellyfin.getUsers().catch(() => []);
      return { binding: bindingView(binding), signOut, kids: this.#view(group.id, group.userIds, users) };
    });
  }

  /** Unbinds a device; with `signOut`, also deletes it at Jellyfin, signing out its sessions. */
  public unbind(groupId: string, bindingId: string, signOut: boolean): Promise<{ binding: BindingView; signOut: SignOutResult }> {
    return this.#serialized(async () => {
      const group = this.#store.getGroup(groupId);
      if (!group) throw new Error('group not found');
      const removed = await this.#store.removeKidsDevice(group.id, bindingId, ROOT);
      if (!removed) throw new Error('binding not found');
      const result = signOut ? await this.#signOut(removed.deviceId, 'unbind') : 'not_requested';
      log('kids device unbound', { householdId: group.id, bindingId, device: deviceHash(removed.deviceId), signOut: result });
      return { binding: bindingView(removed), signOut: result };
    });
  }

  /** A summary of every household's Kids mode, for the admin site's group cards. */
  public summary(groupId: string): { enabled: boolean; profiles: number; devices: number } {
    const kids = this.#store.getHouseholdKids(groupId);
    return { enabled: kids?.enabled === true, profiles: kids?.profileIds.length ?? 0, devices: Object.keys(kids?.devices ?? {}).length };
  }

  async #recent(groupId: string, memberIds: readonly string[]): Promise<Array<RecentDevice & { deviceId: string }>> {
    const listed = await this.#jellyfin.getDevices();
    const bound = new Set(Object.values(this.#store.getHouseholdKids(groupId)?.devices ?? {}).map((binding) => deviceKey(binding.deviceId)));
    const seen = this.#seen.get(groupId) ?? new Map<string, SeenDevice & { seenAt: string }>();
    const byKey = new Map<string, JellyfinDevice>(listed.map((device) => [deviceKey(device.Id), device]));
    const keys = new Set([...seen.keys(), ...byKey.keys()]);
    const devices: Array<RecentDevice & { deviceId: string; at: string }> = [];
    for (const key of keys) {
      if (bound.has(key)) continue;
      const known = byKey.get(key);
      const here = seen.get(key);
      const lastUserId = typeof known?.LastUserId === 'string' && known.LastUserId ? known.LastUserId : null;
      if (!lastUserId || !memberIds.some((id) => sameUser(id, lastUserId))) continue;
      const at = [here?.seenAt, known?.DateLastActivity].filter((value): value is string => typeof value === 'string').sort().at(-1) ?? '';
      devices.push({
        deviceId: known?.Id ?? (here as SeenDevice).deviceId,
        key: deviceHash(key),
        client: text(here?.client ?? known?.AppName),
        deviceName: text(here?.deviceName ?? known?.Name),
        appVersion: text(here?.appVersion ?? known?.AppVersion),
        lastUserId,
        lastUserName: typeof known?.LastUserName === 'string' ? known.LastUserName : null,
        lastActivity: at || null,
        seenHere: here !== undefined,
        at,
      });
    }
    return devices.sort((left, right) => (left.at === right.at ? left.key.localeCompare(right.key) : left.at < right.at ? 1 : -1))
      .map(({ at: _, ...device }) => device);
  }

  async #signOut(deviceId: string, when: 'bind' | 'unbind'): Promise<SignOutResult> {
    try {
      return await this.#jellyfin.deleteDevice(deviceId) ? 'revoked' : 'not_found';
    } catch (error) {
      log('kids device sign-out failed', { when, device: deviceHash(deviceId), error: error instanceof Error ? error.message : String(error) }, 'warn');
      return 'failed';
    }
  }

  #view(groupId: string, memberIds: readonly string[], users: ReadonlyArray<{ Id: string; Name: string; Policy?: { IsAdministrator?: boolean } }>): KidsView {
    const kids: Readonly<HouseholdKids> | undefined = this.#store.getHouseholdKids(groupId);
    const elsewhere = new Map<string, string>();
    for (const other of this.#store.listGroups()) {
      if (other.id === groupId) continue;
      for (const id of this.#store.getHouseholdKids(other.id)?.profileIds ?? []) elsewhere.set(id.replace(/-/g, '').toLowerCase(), other.id);
    }
    return {
      groupId,
      enabled: kids?.enabled === true,
      unknownDevices: 'all_profiles',
      profileIds: [...(kids?.profileIds ?? [])],
      members: memberIds.map((id) => {
        const user = users.find((candidate) => sameUser(candidate.Id, id));
        const other = elsewhere.get(id.replace(/-/g, '').toLowerCase());
        return {
          id,
          name: user?.Name ?? '',
          isAdministrator: user?.Policy?.IsAdministrator === true,
          kidsProfile: isKidsProfile(kids?.profileIds ?? [], id),
          ...(other ? { kidsProfileElsewhere: other } : {}),
        };
      }),
      devices: Object.values(kids?.devices ?? {}).map(bindingView).sort((left, right) => left.boundAt.localeCompare(right.boundAt)),
      updatedAt: kids?.updatedAt ?? null,
    };
  }

  #serialized<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#queue.catch(() => undefined).then(work);
    this.#queue = run.catch(() => undefined);
    return run;
  }
}

/** A household's Kids mode as the admin API shows it. */
export interface KidsView {
  groupId: string;
  enabled: boolean;
  unknownDevices: 'all_profiles';
  profileIds: string[];
  members: Array<{ id: string; name: string; isAdministrator: boolean; kidsProfile: boolean; kidsProfileElsewhere?: string }>;
  devices: BindingView[];
  updatedAt: string | null;
}

/** A binding as the admin API shows it: its DeviceId only as a hash (`device`). */
export type BindingView = Omit<KidsDeviceBinding, 'deviceId'> & { device: string };

function bindingView(binding: Readonly<KidsDeviceBinding>): BindingView {
  const { deviceId, ...rest } = binding;
  return { ...structuredClone(rest), device: deviceHash(deviceId) };
}

/** A label for a bound device: a non-empty string of at most MAX_KIDS_LABEL_LENGTH characters, without control characters. */
function kidsLabel(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('label must be a non-empty string');
  const label = value.trim();
  if (label.length > MAX_KIDS_LABEL_LENGTH || /[\u0000-\u001f\u007f]/.test(label)) throw new Error(`label must be at most ${MAX_KIDS_LABEL_LENGTH} characters, without control characters`);
  return label;
}

function sameUser(left: string, right: string): boolean {
  return left.replace(/[{}()-]/g, '').toLowerCase() === right.replace(/[{}()-]/g, '').toLowerCase();
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, 200) : '';
}

function log(message: string, fields: Record<string, unknown>, level: 'info' | 'warn' = 'info'): void {
  const line = JSON.stringify({ level, message, ...fields });
  if (level === 'warn') console.warn(line);
  else console.info(line);
}
