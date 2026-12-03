import dns from 'node:dns';
import net from 'node:net';

export class SsrfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfError';
  }
}

export interface SsrfPolicy {
  /** Allow loopback, private, link-local and other non-public addresses. Default false. */
  allowPrivateNetwork?: boolean;
  /** Hostnames (exact, or `*.example.com`) exempt from the address check. */
  allowedHosts?: string[];
  /** Hostnames that are always refused. */
  blockedHosts?: string[];
  /** Allowed ports; default: any. */
  allowedPorts?: number[];
}

function parseV4(ip: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((p) => p <= 255) ? parts : null;
}

function v4IsPublic(p: number[]): boolean {
  const [a, b, c] = p as [number, number, number, number];
  if (a === 0) return false; // "this network"
  if (a === 10) return false;
  if (a === 127) return false; // loopback
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT 100.64/10
  if (a === 169 && b === 254) return false; // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && c === 0) return false; // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return false; // TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false; // 6to4 relay
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

/** Expand an IPv6 address to 8 hextets; returns null if invalid. */
function parseV6(input: string): number[] | null {
  let ip = input.toLowerCase();
  const zone = ip.indexOf('%');
  if (zone !== -1) ip = ip.slice(0, zone);
  if (!net.isIPv6(ip)) return null;
  // Embedded IPv4 tail.
  const lastColon = ip.lastIndexOf(':');
  const tail = ip.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseV4(tail);
    if (!v4) return null;
    ip = `${ip.slice(0, lastColon + 1)}${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`;
  }
  const [head, rest] = ip.split('::');
  const h = head ? head.split(':') : [];
  const r = rest !== undefined ? (rest ? rest.split(':') : []) : null;
  let groups: string[];
  if (r === null) groups = h;
  else groups = [...h, ...new Array(8 - h.length - r.length).fill('0'), ...r];
  if (groups.length !== 8) return null;
  return groups.map((g) => parseInt(g, 16));
}

function v6IsPublic(g: number[]): boolean {
  const allZeroUpTo = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (g.every((x) => x === 0)) return false; // ::
  if (allZeroUpTo(7) && g[7] === 1) return false; // ::1
  const embedded = (hi: number, lo: number) => v4IsPublic([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]);
  if (allZeroUpTo(5) && g[5] === 0xffff) return embedded(g[6]!, g[7]!); // ::ffff:a.b.c.d
  if (allZeroUpTo(6)) return embedded(g[6]!, g[7]!); // ::a.b.c.d (deprecated compat)
  if (g[0] === 0x64 && g[1] === 0xff9b) return embedded(g[6]!, g[7]!); // NAT64
  if (g[0] === 0x2002) return embedded(g[1]!, g[2]!); // 6to4
  if (g[0] === 0x2001 && g[1] === 0) return false; // Teredo
  if (g[0] === 0x2001 && g[1] === 0xdb8) return false; // documentation
  if ((g[0]! & 0xfe00) === 0xfc00) return false; // unique local fc00::/7
  if ((g[0]! & 0xffc0) === 0xfe80) return false; // link-local fe80::/10
  if ((g[0]! & 0xffc0) === 0xfec0) return false; // site-local (deprecated)
  if ((g[0]! & 0xff00) === 0xff00) return false; // multicast
  return true;
}

/** True when the address is routable on the public internet. */
export function isPublicAddress(ip: string): boolean {
  const v4 = parseV4(ip);
  if (v4) return v4IsPublic(v4);
  const v6 = parseV6(ip);
  if (v6) return v6IsPublic(v6);
  return false;
}

function hostAllowed(host: string, list: string[] | undefined): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return (list ?? []).some((entry) => {
    const e = entry.toLowerCase();
    if (e.startsWith('*.')) return h === e.slice(2) || h.endsWith(e.slice(1));
    return h === e;
  });
}

/** Static checks on a URL: scheme, credentials, port, literal IPs, obviously-local names. */
export function checkUrl(input: string | URL, policy: SsrfPolicy = {}): URL {
  let url: URL;
  try {
    url = typeof input === 'string' ? new URL(input) : input;
  } catch {
    throw new SsrfError(`Invalid URL: ${String(input)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new SsrfError(`Only http and https URLs can be fetched (got ${url.protocol})`);
  if (url.username || url.password) throw new SsrfError('URLs with embedded credentials are not allowed');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!host) throw new SsrfError('URL has no host');
  if (hostAllowed(host, policy.blockedHosts)) throw new SsrfError(`Host ${host} is blocked`);
  if (policy.allowedPorts && policy.allowedPorts.length > 0) {
    const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
    if (!policy.allowedPorts.includes(port)) throw new SsrfError(`Port ${port} is not allowed`);
  }
  if (policy.allowPrivateNetwork || hostAllowed(host, policy.allowedHosts)) return url;
  if (net.isIP(host)) {
    if (!isPublicAddress(host)) throw new SsrfError(`Refusing to fetch ${host}: private, loopback or link-local address`);
    return url;
  }
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan') || host.endsWith('.home.arpa') || !host.includes('.')) {
    throw new SsrfError(`Refusing to fetch ${host}: local or internal host name`);
  }
  return url;
}

export type LookupFn = (hostname: string) => Promise<{ address: string; family: number }[]>;

const defaultLookup: LookupFn = (hostname) => dns.promises.lookup(hostname, { all: true, verbatim: true });

/**
 * Resolve a host and verify every address is public. Returns the addresses so
 * the caller can connect to exactly what was checked (defeats DNS rebinding).
 */
export async function resolvePublic(hostname: string, policy: SsrfPolicy = {}, lookup: LookupFn = defaultLookup): Promise<{ address: string; family: number }[]> {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (!policy.allowPrivateNetwork && !hostAllowed(host, policy.allowedHosts) && !isPublicAddress(host)) {
      throw new SsrfError(`Refusing to connect to ${host}: private, loopback or link-local address`);
    }
    return [{ address: host, family: net.isIP(host) }];
  }
  let addrs: { address: string; family: number }[];
  try {
    addrs = await lookup(host);
  } catch (err) {
    throw new SsrfError(`Could not resolve ${host}: ${(err as Error).message}`);
  }
  if (addrs.length === 0) throw new SsrfError(`Could not resolve ${host}`);
  if (policy.allowPrivateNetwork || hostAllowed(host, policy.allowedHosts)) return addrs;
  const bad = addrs.find((a) => !isPublicAddress(a.address));
  if (bad) throw new SsrfError(`Refusing to fetch ${host}: it resolves to ${bad.address}, a private, loopback or link-local address`);
  return addrs;
}
