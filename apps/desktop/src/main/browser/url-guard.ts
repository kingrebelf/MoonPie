/**
 * The address rules of the agent browser. They are the rules of `web_fetch` (harness net/ssrf.ts): only public
 * http(s) addresses, no credentials in the URL, no localhost, private, link-local or `.local` / `.internal` names,
 * and every address a host name resolves to must be public. They are applied to every request the hidden browser
 * makes (pages, frames, scripts, images, XHR, WebSockets), not only to the page the agent opens.
 *
 * Chromium resolves host names itself after this check, so a host could change its DNS answer between the check and
 * the connection (DNS rebinding). The partitions therefore go through a loopback proxy (pinning-proxy.ts) that
 * connects only to the address `vet` approved. Without it (a system proxy is set), two things narrow the gap:
 * verdicts are not cached, and `checkConnected` checks the address Chromium actually connected to, from the response
 * headers (electron-page.ts cancels the response when it is private, loopback or link-local).
 */
import { checkUrl, isPublicAddress, resolvePublic, SsrfError, type SsrfPolicy } from '@moonpie/harness';

export type LookupFn = (hostname: string) => Promise<{ address: string; family: number }[]>;

export type GuardVerdict = { ok: true } | { ok: false; reason: string };

export interface UrlGuardOptions {
  policy?: SsrfPolicy;
  /** DNS lookup; the system resolver by default. */
  lookup?: LookupFn;
}

/** Schemes that never leave the browser and carry nothing from the network. */
const INERT = new Set(['data:', 'blob:', 'about:']);
/** Schemes Chromium uses for its own pages (error pages, view-source of a checked page). */
const INTERNAL = new Set(['chrome-error:', 'devtools:']);

/** Add `https://` to a bare host or path such as `example.com/docs`. */
export function normalizeUrl(input: string): string {
  const s = input.trim();
  return /^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[a-z0-9.-]+:\d+(\/|$)/i.test(s) ? s : `https://${s}`;
}

export class UrlGuard {
  private policy: SsrfPolicy;

  constructor(private readonly opts: UrlGuardOptions = {}) {
    this.policy = opts.policy ?? {};
  }

  /** Replace the refused host names (deny rules changed since the browser opened). Applies to the next request. */
  setBlockedHosts(hosts: readonly string[]): void {
    this.policy = { ...this.policy, blockedHosts: [...hosts] };
  }

  /** May the browser load this URL? Never throws. */
  async check(raw: string): Promise<GuardVerdict> {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return { ok: false, reason: `Invalid URL: ${raw.slice(0, 200)}` };
    }
    if (INERT.has(url.protocol)) return url.protocol === 'about:' && url.href !== 'about:blank' ? { ok: false, reason: `${url.href} is not allowed` } : { ok: true };
    if (INTERNAL.has(url.protocol)) return url.protocol === 'chrome-error:' ? { ok: true } : { ok: false, reason: `${url.protocol} pages are not allowed` };
    // WebSockets follow the rules of the matching http scheme.
    if (url.protocol === 'ws:' || url.protocol === 'wss:') {
      const copy = new URL(url.href);
      copy.protocol = url.protocol === 'ws:' ? 'http:' : 'https:';
      url = copy;
    }
    try {
      checkUrl(url, this.policy);
    } catch (err) {
      return { ok: false, reason: err instanceof SsrfError ? err.message : String(err) };
    }
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    // No cache: a cached "public" verdict is exactly what DNS rebinding relies on.
    try {
      await resolvePublic(host, this.policy, this.opts.lookup);
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: err instanceof SsrfError ? err.message : String(err) };
    }
  }

  /**
   * Check `raw` like `check`, and return the one address to connect to: the first the name resolved to, every one of
   * which passed the rules. The pinning proxy connects there and nowhere else.
   */
  async vet(raw: string): Promise<{ ok: true; address: string } | { ok: false; reason: string }> {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return { ok: false, reason: `Invalid URL: ${raw.slice(0, 200)}` };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, reason: `${url.protocol} is not proxied` };
    try {
      checkUrl(url, this.policy);
      const addrs = await resolvePublic(url.hostname.replace(/^\[|\]$/g, '').toLowerCase(), this.policy, this.opts.lookup);
      return { ok: true, address: addrs[0]!.address };
    } catch (err) {
      return { ok: false, reason: err instanceof SsrfError ? err.message : String(err) };
    }
  }

  /**
   * The address a response actually came from (`details.ip` of Electron's webRequest). Refused when it is private,
   * loopback or link-local and the rules forbid private addresses, whatever the host name resolved to when the
   * request was checked. No address (a response from the cache, or a scheme without one): nothing to check.
   */
  checkConnected(raw: string, ip: string | undefined | null): GuardVerdict {
    const addr = (ip ?? '').trim().replace(/^\[|\]$/g, '');
    if (!addr || this.policy.allowPrivateNetwork) return { ok: true };
    let host = '';
    try {
      host = new URL(raw).hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
    } catch {
      /* judged on the address alone */
    }
    if (host && (this.policy.allowedHosts ?? []).some((e) => (e.startsWith('*.') ? host === e.slice(2).toLowerCase() || host.endsWith(e.slice(1).toLowerCase()) : host === e.toLowerCase()))) return { ok: true };
    if (isPublicAddress(addr)) return { ok: true };
    return { ok: false, reason: `Refusing ${host || raw.slice(0, 200)}: the browser connected to ${addr}, a private, loopback or link-local address` };
  }
}
