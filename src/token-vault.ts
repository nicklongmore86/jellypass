/**
 * The token vault: household sign-in keeps each Jellyfin token it records sealed (AES-256-GCM) in the state file, so it
 * can sign that exact token out at Jellyfin later, after a restart too, without ever writing the token itself anywhere.
 *
 * The key is 32 random bytes in its own file next to the state file (`household-login.key`, mode 0600), never in the
 * state file and never logged. The state file records the key's identifier (an HMAC of a fixed label under the key, see
 * keyId), so a key file that is missing, unreadable, damaged or holds another key is told apart from no key yet: while
 * sealed tokens or a recorded identifier exist, no other key is ever created or used in its place (the vault is
 * faulted, see fault), and the original key works again the moment it is put back (see load). Only the administrator's
 * explicit reset (see reset, and HouseholdLogin.resetTokenKey) puts a new key in place of a lost one.
 *
 * A new key file is published atomically: written to a temporary file (0600) and synced, then linked to its name (which
 * never replaces a file that appeared meanwhile), and the directory synced. A key file is opened without following a
 * link, must be a regular file, and is narrowed to 0600 if it was wider.
 *
 * Each sealed value is bound to its household and the token's hash (additional authenticated data), so one moved to
 * another entry cannot be unsealed.
 *
 * Threat model (docs/household-access.md, "The token key"): someone who reads both the state file and the key file can
 * unseal the tokens of the devices signed in through household sign-in now (until each is revoked). The key adds nothing
 * against them; it keeps tokens out of a state file that is copied, backed up or shared alone.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const VERSION = 'v1';
/** A sealed value: `v1.<iv>.<ciphertext>.<tag>`, each base64url (a Jellyfin token is far shorter than the bound). */
export const SEALED_PATTERN = /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{1,1400}\.[A-Za-z0-9_-]{22}$/;
/** The key file's name, in the state file's directory. */
export const TOKEN_KEY_FILE = 'household-login.key';
/** A key file is a line of base64: anything much larger is not one. */
const MAX_KEY_FILE_BYTES = 1024;

/** Why the vault has no usable key. */
export type TokenKeyFault = 'missing' | 'unreadable' | 'malformed' | 'mismatch';

export class TokenVaultUnavailableError extends Error {}

/** A sealed value to check a key against when the state records no identifier yet (see load). */
export interface SealedSample {
  householdId: string;
  hash: string;
  sealed: string;
}

export class TokenVault {
  readonly #file: string | undefined;
  #key: Buffer | undefined;
  #fault: { kind: TokenKeyFault; detail: string } | undefined;
  #loaded = false;

  private constructor(file: string | undefined, key?: Buffer) {
    this.#file = file;
    this.#key = key;
    this.#loaded = key !== undefined;
  }

  /** The vault of a key file, read (or created) by load: until then it seals and unseals nothing. */
  public static atFile(file: string): TokenVault {
    return new TokenVault(file);
  }

  /** A vault whose key lives in memory only (tests, and a server without a data directory): lost at every restart. */
  public static ephemeral(): TokenVault {
    return new TokenVault(undefined, randomBytes(KEY_BYTES));
  }

  /** Whether a key is loaded and may be used. */
  public get available(): boolean {
    return this.#key !== undefined;
  }

  /** Why there is no usable key, once load found none; undefined while one is loaded (or before load). */
  public get fault(): { kind: TokenKeyFault; detail: string } | undefined {
    return this.#fault;
  }

  /** Whether the key lives in a file (and so can be lost, put back or reset). */
  public get persistent(): boolean {
    return this.#file !== undefined;
  }

  /** Whether load ran at least once (or the key is in memory). */
  public get loaded(): boolean {
    return this.#loaded;
  }

  /** The loaded key's identifier, as the state records it (see GrantState.householdLoginKeyId). */
  public get id(): string | undefined {
    return this.#key ? keyId(this.#key) : undefined;
  }

  /**
   * Reads the key file against what the state holds: `expected`, the identifier it records, and `sample`, a sealed value
   * to check the key with when it records none. The key is used only when it is the expected one (or opens the sample);
   * otherwise the vault is faulted and nothing is changed. A missing file gets a new key only when nothing was ever
   * sealed (no identifier, no sample). Called again, it picks up a key that was put back.
   */
  public async load(expected: string | undefined, sample: SealedSample | undefined): Promise<'loaded' | 'created' | 'faulted'> {
    if (!this.#file) {
      // A key in memory only: one recorded in the state is another (that of an earlier run).
      if (expected !== undefined && expected !== this.id) return this.#faulted('mismatch', 'the key in memory is not the one the state file records');
      return 'loaded';
    }
    const read = await readKeyFile(this.#file);
    if (read.kind === 'missing') {
      if (expected !== undefined || sample !== undefined) return this.#faulted('missing', 'the key file is missing, but tokens were sealed with a key');
      const created = await publishNewKey(this.#file);
      if (created.kind !== 'key') return this.load(expected, sample);
      this.#use(created.key);
      log('household sign-in token key created', {});
      return 'created';
    }
    if (read.kind !== 'key') return this.#faulted(read.kind, read.detail);
    if (expected !== undefined ? keyId(read.key) !== expected : sample !== undefined && unsealWith(read.key, sample) === undefined) {
      return this.#faulted('mismatch', 'the key file holds another key than the one the tokens were sealed with');
    }
    const wasFaulted = this.#fault !== undefined;
    this.#use(read.key);
    if (wasFaulted) log('household sign-in token key is back', {});
    return 'loaded';
  }

  /**
   * The administrator's reset of a lost key: the key file there now (if any) is moved aside to
   * `household-login.key.lost-<time>` (never deleted), and a new key is published in its place. Only on a persistent,
   * faulted vault.
   */
  public async reset(): Promise<void> {
    if (!this.#file || !this.#fault) throw new Error('the token key is not faulted');
    try {
      await rename(this.#file, `${this.#file}.lost-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const created = await publishNewKey(this.#file);
    if (created.kind !== 'key') throw new Error('another key file appeared during the reset; try again');
    this.#use(created.key);
    log('household sign-in token key reset by the administrator: a new key is in use', {}, 'warn');
  }

  /** Seals a token for one household's entry (its hash, see tokenHash). Throws TokenVaultUnavailableError without a key. */
  public seal(householdId: string, hash: string, token: string): string {
    if (!this.#key) throw new TokenVaultUnavailableError('the household sign-in token key is unavailable');
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(aad(householdId, hash));
    const sealed = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    return [VERSION, iv.toString('base64url'), sealed.toString('base64url'), cipher.getAuthTag().toString('base64url')].join('.');
  }

  /** The token a sealed value holds, or undefined when it cannot be unsealed (no key, another key, another entry). */
  public unseal(householdId: string, hash: string, sealed: string): string | undefined {
    return this.#key ? unsealWith(this.#key, { householdId, hash, sealed }) : undefined;
  }

  #use(key: Buffer): void {
    this.#key = key;
    this.#fault = undefined;
    this.#loaded = true;
  }

  #faulted(kind: TokenKeyFault, detail: string): 'faulted' {
    const changed = this.#fault?.kind !== kind;
    this.#key = undefined;
    this.#fault = { kind, detail };
    this.#loaded = true;
    if (changed) log('household sign-in token key unavailable: household sign-in issues no token and queued revocations wait for the key', { problem: kind, detail }, 'warn');
    return 'faulted';
  }
}

/** The identifier of a key: an HMAC of a fixed label under it (tells keys apart, reveals nothing of the key). */
export function keyId(key: Buffer): string {
  return createHmac('sha256', key).update('jellypass-token-key-id').digest('hex').slice(0, 32);
}

function unsealWith(key: Buffer, sample: SealedSample): string | undefined {
  if (!SEALED_PATTERN.test(sample.sealed)) return undefined;
  const [, iv, body, tag] = sample.sealed.split('.') as [string, string, string, string];
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'), { authTagLength: TAG_BYTES });
    decipher.setAAD(aad(sample.householdId, sample.hash));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    return undefined;
  }
}

type KeyRead = { kind: 'key'; key: Buffer } | { kind: 'missing' } | { kind: 'unreadable' | 'malformed'; detail: string };

/** Reads a key file without following a link: a regular file holding one base64 key, narrowed to 0600 if wider. */
async function readKeyFile(file: string): Promise<KeyRead> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'unreadable', detail: code === 'ELOOP' ? 'the key file is a symbolic link' : `the key file could not be opened (${code ?? 'error'})` };
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return { kind: 'unreadable', detail: 'the key file is not a regular file' };
    if (info.size > MAX_KEY_FILE_BYTES) return { kind: 'malformed', detail: 'the key file does not hold a key' };
    if ((info.mode & 0o077) !== 0) {
      await handle.chmod(0o600);
      log('household sign-in token key file was readable by others; it is now 0600', {}, 'warn');
    }
    const text = (await handle.readFile('utf8')).trim();
    const key = Buffer.from(text, 'base64');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text) || key.length !== KEY_BYTES) return { kind: 'malformed', detail: 'the key file does not hold a valid key' };
    return { kind: 'key', key };
  } catch (error) {
    return { kind: 'unreadable', detail: `the key file could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'})` };
  } finally {
    await handle.close();
  }
}

/**
 * Publishes a new random key at `file` atomically: a temporary file (0600) written and synced, linked to its name (never
 * replacing one that is there), then the directory synced. `exists` when another file took the name first.
 */
async function publishNewKey(file: string): Promise<{ kind: 'key'; key: Buffer } | { kind: 'exists' }> {
  const key = randomBytes(KEY_BYTES);
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(`${key.toString('base64')}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await link(temporary, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { kind: 'exists' };
    throw error;
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
  const directory = await open(path.dirname(file), 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
  return { kind: 'key', key };
}

function aad(householdId: string, hash: string): Buffer {
  return Buffer.from(`jellypass-token-vault\n${householdId}\n${hash}`, 'utf8');
}

function log(message: string, fields: Record<string, unknown>, level: 'info' | 'warn' = 'info'): void {
  const line = JSON.stringify({ level, message, ...fields });
  if (level === 'warn') console.warn(line);
  else console.info(line);
}
