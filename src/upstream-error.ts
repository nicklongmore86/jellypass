import { deviceHash } from './kids-scope.js';

/** Most of an upstream's error answer that is read, in bytes, and most of what it says that is kept, in characters. */
const MAX_READ_BYTES = 8 * 1024;
const MAX_DETAIL = 200;
/** The fields of a JSON error answer that say what went wrong (Jellyfin's problem details, Seerr's errors). */
const MESSAGE_FIELDS = ['message', 'title', 'error', 'detail'];

/**
 * What Jellyfin, Seerr or TMDB said about a call it refused, as `: <text>`, or '' if it said nothing readable: for an
 * error's message, which is logged, kept as a grant's last error and shown to administrators. One line of at most
 * MAX_DETAIL characters, without what could name a person or a title: IDs, addresses, file paths, tokens and anything
 * quoted. Reads no more than MAX_READ_BYTES, whatever the answer's size.
 */
export async function upstreamDetail(response: Response): Promise<string> {
  const detail = sanitized(message(await readStart(response)));
  return detail && `: ${detail}`;
}

/**
 * A call's path for an error's message: without its query, and with a hash (as for a DeviceId, see {@link deviceHash})
 * in place of the user it names, so failures about one user can be told apart without the log saying who.
 */
export function upstreamPath(path: string): string {
  return (path.split('?', 1)[0] as string).replace(/^\/Users\/(?!(?:AuthenticateByName|Me|New|Public)(?:\/|$))([^/]+)/i,
    (_match, userId: string) => `/Users/user:${deviceHash(decodeURIComponent(userId))}`);
}

/** An error's message for the log: a list of user IDs, which the administrator is answered with, is only counted. */
export function loggedMessage(message: string): string {
  return message.replace(/(\buser not found: )(.+)$/s, (_match, start: string, ids: string) => `${start}${ids.split(',').length} account(s)`);
}

/** Diagnostic fields for errors whose message may contain private data. */
export function errorMetadata(error: unknown): { name: string; code?: string | number } {
  if (!(error instanceof Error)) return { name: 'UnknownError' };
  const code = 'code' in error ? error.code : undefined;
  return { name: error.name, ...(typeof code === 'string' || typeof code === 'number' ? { code } : {}) };
}

async function readStart(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < MAX_READ_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
  } catch {
    // What arrived before the answer broke off is all there is to say.
  }
  void reader.cancel().catch(() => undefined);
  return Buffer.concat(chunks).subarray(0, MAX_READ_BYTES).toString('utf8');
}

/** What a JSON answer says went wrong; any other text as it is. JSON that cannot be read, or says nothing, is ''. */
function message(text: string): string {
  if (!/^\s*[{["]/.test(text)) return text;
  try {
    const value = JSON.parse(text) as unknown;
    if (typeof value === 'string') return value;
    if (!value || typeof value !== 'object') return '';
    return Object.entries(value).filter(([name, entry]) => MESSAGE_FIELDS.includes(name.toLowerCase()) && typeof entry === 'string').map(([, entry]) => entry as string).join(' ');
  } catch {
    return '';
  }
}

function sanitized(text: string): string {
  const line = text
    .replace(/<(style|script)\b.*?<\/\1\s*>/gis, ' ')
    .replace(/<[^<>]*>/g, ' ')
    .replace(/[\p{C}\p{Z}\s]+/gu, ' ')
    .replace(/"[^"]*"|“[^”]*”|(?<!\w)'[^']*'(?!\w)/g, '[…]')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[address]')
    .replace(/\S+@\S+/g, '[address]')
    .replace(/(?<!\w)(?:[a-z]:)?(?:[\\/][^\s\\/]+){2,}[\\/]?/gi, '[path]')
    .replace(/(?<![\w-])(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|[0-9a-f]{32})(?![\w-])/gi, '[id]')
    .replace(/[\w+/=.-]{24,}/g, '[removed]')
    .trim();
  return line.length > MAX_DETAIL ? `${line.slice(0, MAX_DETAIL)}…` : line;
}

/**
 * A caller's check that its work may still go on. Jellyfin and Seerr calls that take one run it immediately before the
 * call is sent (nothing awaited in between, each page of a paged read included); it throws to stop that call and, with
 * it, the rest of the work. The household app passes one that throws once the request's admission ended (see
 * HouseholdAppRequest.alive); administrators, webhooks and reconciliation pass none.
 */
export type Going = () => void;
