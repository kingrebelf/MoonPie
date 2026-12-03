import { isIP } from 'node:net';

export interface Cidr {
  /** Address as a 128-bit integer; IPv4 is mapped into `::ffff:0:0/96`. */
  base: bigint;
  /** Prefix length in the 128-bit space. */
  bits: number;
}

const V4_MAPPED = 0xffffn << 32n;

function parseV4(text: string): bigint | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = (value << 8n) | BigInt(n);
  }
  return value;
}

function parseV6(text: string): bigint | null {
  let source = text;
  const zone = source.indexOf('%');
  if (zone >= 0) source = source.slice(0, zone);
  // An embedded IPv4 tail (`::ffff:1.2.3.4`) becomes two hex groups.
  const lastColon = source.lastIndexOf(':');
  const tail = source.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseV4(tail);
    if (v4 === null) return null;
    source = `${source.slice(0, lastColon + 1)}${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`;
  }
  const halves = source.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    value = (value << 16n) | BigInt(parseInt(group, 16));
  }
  return value;
}

/** Parse an IPv4 or IPv6 address to its 128-bit form, or null when it is not an address. */
export function parseAddress(text: string): bigint | null {
  const kind = isIP(text.includes('%') ? text.slice(0, text.indexOf('%')) : text);
  if (kind === 4) {
    const v4 = parseV4(text);
    return v4 === null ? null : V4_MAPPED | v4;
  }
  if (kind === 6) return parseV6(text);
  return null;
}

/** Parse `a.b.c.d/n`, `x:y::z/n`, or a bare address (a /32 or /128). */
export function parseCidr(text: string): Cidr | null {
  const trimmed = text.trim();
  const slash = trimmed.indexOf('/');
  const address = slash < 0 ? trimmed : trimmed.slice(0, slash);
  const base = parseAddress(address);
  if (base === null) return null;
  const isV4 = isIP(address) === 4;
  const max = isV4 ? 32 : 128;
  let prefix = max;
  if (slash >= 0) {
    const raw = trimmed.slice(slash + 1);
    if (!/^\d{1,3}$/.test(raw)) return null;
    prefix = Number(raw);
    if (prefix > max) return null;
  }
  const bits = isV4 ? prefix + 96 : prefix;
  return { base: maskTo(base, bits), bits };
}

function maskTo(value: bigint, bits: number): bigint {
  if (bits === 0) return 0n;
  const shift = BigInt(128 - bits);
  return (value >> shift) << shift;
}

export function cidrContains(cidr: Cidr, address: string): boolean {
  const value = parseAddress(address);
  return value !== null && maskTo(value, cidr.bits) === cidr.base;
}

/** True when `address` matches any entry. Entries that fail to parse never match. */
export function ipAllowed(allowList: readonly string[], address: string): boolean {
  if (allowList.length === 0) return true;
  return allowList.some((entry) => {
    const cidr = parseCidr(entry);
    return cidr !== null && cidrContains(cidr, address);
  });
}

const PRIVATE_RANGES = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24',
  '192.0.2.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
  '192.88.99.0/24',
  // `::/96` (IPv4-compatible, deprecated; covers `::` and `::1`) and `::ffff:0:0:0/96` (IPv4-translated): both carry an
  // IPv4 address that some stacks route to it, so `[::127.0.0.1]` must not count as public.
  '::/96', '::ffff:0:0:0/96', '64:ff9b::/96', '64:ff9b:1::/48', '100::/64', '2001:db8::/32', 'fc00::/7', 'fe80::/10', 'fec0::/10', 'ff00::/8',
  // Transition prefixes that carry an IPv4 address inside (6to4, Teredo and the rest of the IETF protocol block): a
  // name answering with one of these could reach a private IPv4 host through a relay.
  '2002::/16', '2001::/23',
].map((range) => parseCidr(range) as Cidr);

/** Loopback, private, link-local, multicast, documentation and other non-public ranges. Unparseable = not public. */
export function isPublicAddress(address: string): boolean {
  const value = parseAddress(address);
  if (value === null) return false;
  return !PRIVATE_RANGES.some((range) => maskTo(value, range.bits) === range.base);
}

export function isLoopback(address: string | undefined): boolean {
  if (!address) return false;
  const value = parseAddress(address);
  if (value === null) return false;
  return value === 1n || (value >> 24n) === ((V4_MAPPED | (127n << 24n)) >> 24n);
}

/** Canonical text for logs and rate-limit keys: IPv4-mapped IPv6 collapses to dotted IPv4. */
export function normalizeIp(address: string): string {
  const lower = address.toLowerCase();
  return lower.startsWith('::ffff:') && lower.includes('.') ? lower.slice(7) : lower;
}

/** True when the range `entry` lies wholly inside one of the ranges of `allowList` (both as written in `ip_allow`). */
export function cidrWithin(entry: string, allowList: readonly string[]): boolean {
  const inner = parseCidr(entry);
  if (!inner) return false;
  return allowList.some((candidate) => {
    const outer = parseCidr(candidate);
    return outer !== null && inner.bits >= outer.bits && maskTo(inner.base, outer.bits) === outer.base;
  });
}

/**
 * What a per-address rate limit counts by: the address itself for IPv4, the /64 for IPv6. One IPv6 customer holds
 * at least a /64 (2^64 addresses), so counting single addresses would let one client look like any number of them.
 */
export function rateSubject(address: string): string {
  const value = parseAddress(address);
  if (value === null || isIP(address.includes('%') ? address.slice(0, address.indexOf('%')) : address) === 4) return address;
  if ((value >> 32n) === 0xffffn) return address;
  return `${(value >> 64n).toString(16)}::/64`;
}
