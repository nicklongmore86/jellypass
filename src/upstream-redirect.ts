/** An upstream service JellyPass sends credentials to, and the setting that holds its address. */
const ADDRESS_SETTINGS = { Jellyfin: 'JELLYFIN_URL', Seerr: 'SEERR_URL' } as const;
export type UpstreamService = keyof typeof ADDRESS_SETTINGS;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** The same redirect is logged again after this long: every call to a service whose address redirects meets it. */
const REPEAT_LOG_MS = 10 * 60 * 1000;
const logged = new Map<UpstreamService, { to: string; at: number }>();

/**
 * Why a call that carries a key, token or password ended at a redirect, or undefined when `response` (to a fetch with
 * `redirect: 'manual'`) is not one. Such a call never follows a redirect: it would take what it carries wherever the
 * redirect points. Only calls that carry no credential of JellyPass's or a member's may (Seerr's posters, from TMDB's
 * image host); what the household gateway relays is not followed either, but answered as Jellyfin answered it.
 *
 * Says where the redirect points by origin alone, never its path, query or user info, and is logged too (once in a
 * while), as many callers answer their client without saying why.
 */
export function redirectRefusal(service: UpstreamService, response: Response, requested: string | URL): string | undefined {
  if (!REDIRECT_STATUSES.has(response.status)) return undefined;
  void response.body?.cancel().catch(() => undefined);
  const setting = ADDRESS_SETTINGS[service];
  const from = new URL(requested).origin;
  const target = URL.parse(response.headers.get('location') ?? '', String(requested));
  const to = target && (target.protocol === 'http:' || target.protocol === 'https:') ? target.origin : 'an address that cannot be read';
  const refusal = `${service} answered with a redirect to ${to === from ? 'another path on the same address' : to}, which JellyPass does not follow; `
    + (to === from ? `check the path in ${setting}` : `set ${setting} to the address ${service} itself answers on`);
  const last = logged.get(service);
  if (last?.to !== to || Date.now() - last.at >= REPEAT_LOG_MS) {
    logged.set(service, { to, at: Date.now() });
    console.warn(JSON.stringify({ level: 'warn', message: 'upstream redirect refused', service, detail: refusal }));
  }
  return refusal;
}
