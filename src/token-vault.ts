/**
 * The token vault: household sign-in keeps each Jellyfin token it records sealed (AES-256-GCM) in the state file, so it
 * can sign that exact token out at Jellyfin later, after a restart too, without ever writing the token itself anywhere.
 *
 * The key is 32 random bytes in its own file next to the state file (`household-login.key`, mode 0600), never in the
 * state file, never logged and never overwritten: a key file that exists is only ever read. Each sealed value is bound to
 * its household and the token's hash (additional authenticated data), so one cannot be moved to another entry. Without
 * the key (lost, wrong, unreadable) nothing can be unsealed: those revocations stay queued and are shown to the
 * administrator as "could not revoke at Jellyfin"; nothing is ever marked done that was not (see household-login.ts).
 *
 * Threat model (docs/household-access.md, "The token key"): someone who reads both the state file and the key file can
 * unseal the tokens of the devices signed in through household sign-in now (until each is revoked). The key adds nothing
 * against them; it keeps tokens out of a state file that is copied, backed up or shared alone.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmod, open, readFile, stat } from 'node:fs/promises';

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const VERSION = 'v1';
/** A sealed value: `v1.<iv>.<ciphertext>.<tag>`, each base64url (a Jellyfin token is far shorter than the bound). */
export const SEALED_PATTERN = /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{1,1400}\.[A-Za-z0-9_-]{22}$/;
/** The key file's name, in the state file's directory. */
export const TOKEN_KEY_FILE = 'household-login.key';

export class TokenVaultUnavailableError extends Error {}

export class TokenVault {
  readonly #key: Buffer | undefined;
  /** Why there is no key (for the log and the admin view), when there is none. */
  public readonly problem: string | undefined;

  private constructor(key: Buffer | undefined, problem?: string) {
    this.#key = key;
    this.problem = problem;
  }

  /**
   * The vault of a key file: created with a new random key when there is none (mode 0600, never replacing one that
   * appears meanwhile), read otherwise. One that cannot be read or holds no valid key gives a vault that seals and
   * unseals nothing (see available), so JellyPass still starts and refuses what needs the key.
   */
  public static async open(file: string): Promise<TokenVault> {
    try {
      const handle = await open(file, 'wx', 0o600);
      try {
        const key = randomBytes(KEY_BYTES);
        await handle.writeFile(`${key.toString('base64')}\n`);
        await handle.sync();
        log('household sign-in token key created', {});
        return new TokenVault(key);
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return TokenVault.#unavailable(`the key file could not be created (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
    }
    try {
      const info = await stat(file);
      if ((info.mode & 0o077) !== 0) {
        await chmod(file, 0o600);
        log('household sign-in token key file was readable by others; it is now 0600', {}, 'warn');
      }
      const key = Buffer.from((await readFile(file, 'utf8')).trim(), 'base64');
      if (key.length !== KEY_BYTES) return TokenVault.#unavailable('the key file does not hold a valid key');
      return new TokenVault(key);
    } catch (error) {
      return TokenVault.#unavailable(`the key file could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
    }
  }

  /** A vault whose key lives in memory only (tests, and a server without a data directory): lost at every restart. */
  public static ephemeral(): TokenVault {
    return new TokenVault(randomBytes(KEY_BYTES));
  }

  static #unavailable(problem: string): TokenVault {
    log('household sign-in token key unavailable: new household sign-ins are refused and queued revocations cannot be sent', { problem }, 'warn');
    return new TokenVault(undefined, problem);
  }

  public get available(): boolean {
    return this.#key !== undefined;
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
    if (!this.#key || !SEALED_PATTERN.test(sealed)) return undefined;
    const [, iv, body, tag] = sealed.split('.') as [string, string, string, string];
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.#key, Buffer.from(iv, 'base64url'), { authTagLength: TAG_BYTES });
      decipher.setAAD(aad(householdId, hash));
      decipher.setAuthTag(Buffer.from(tag, 'base64url'));
      return Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8');
    } catch {
      return undefined;
    }
  }
}

function aad(householdId: string, hash: string): Buffer {
  return Buffer.from(`jellypass-token-vault\n${householdId}\n${hash}`, 'utf8');
}

function log(message: string, fields: Record<string, unknown>, level: 'info' | 'warn' = 'info'): void {
  const line = JSON.stringify({ level, message, ...fields });
  if (level === 'warn') console.warn(line);
  else console.info(line);
}
