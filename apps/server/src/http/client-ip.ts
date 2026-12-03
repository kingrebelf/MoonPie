import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { isIP, type Socket } from 'node:net';
import { ipAllowed, isLoopback, normalizeIp, parseCidr } from '../util/cidr.js';

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

export interface ClientAddress {
  ip: string;
  /** True when the TCP peer is loopback (a local client, or the tunnel). */
  peerLoopback: boolean;
  /** True when the address came from a forwarding header. */
  forwarded: boolean;
  https: boolean;
}

/** The `settings.network.trusted_proxies` entry that stands for Moon-Pie's own `cloudflared` child. */
export const TUNNEL_PROXY = 'tunnel';

/**
 * What a trusted peer is:
 * - `tunnel`: the server's own, verified `cloudflared`. Cloudflare sets `CF-Connecting-IP`, so that header is believed.
 * - `proxy`: a configured proxy range (your nginx or Caddy). Only `X-Forwarded-For` is believed, read from the right
 *   (see `clientAddress`); `CF-Connecting-IP` is ignored, since any client can send it through a plain proxy.
 */
export type ProxyKind = 'tunnel' | 'proxy';

/**
 * Who may tell the server the client's address. Forwarding headers (`CF-Connecting-IP`, `X-Forwarded-For`,
 * `X-Forwarded-Proto`) are believed only from a peer this vouches for; from anyone else they are ignored and the TCP
 * peer is the client.
 */
export interface ProxyTrust {
  trusts(req: IncomingMessage): boolean;
  /** What kind of trusted peer this is (null: not trusted). Without it, a trusted peer counts as `tunnel`. */
  kind?(req: IncomingMessage): ProxyKind | null;
  /** Is this address a trusted proxy (an X-Forwarded-For hop to skip)? Without it, no hop is skipped. */
  isProxy?(address: string): boolean;
}

/** Trust nobody: every client is its TCP peer. */
export const TRUST_NOBODY: ProxyTrust = { trusts: () => false };

/**
 * Trust any loopback peer as the tunnel: what the server did before `trusted_proxies` existed. Only for unit tests and
 * in-process callers; a real listener uses `ConfiguredProxyTrust`.
 */
export const TRUST_LOOPBACK: ProxyTrust = { trusts: (req) => isLoopback(normalizeIp(req.socket?.remoteAddress ?? '')) };

/** `/proc/net/tcp*` ports are upper-case hex, four digits. */
function hexPort(port: number): string {
  return port.toString(16).toUpperCase().padStart(4, '0');
}

/**
 * The socket inode of the peer end of a loopback TCP connection, found in `/proc/net/tcp` and `/proc/net/tcp6`: the
 * row whose local port is the peer's port and whose remote port is ours. Null when it cannot be found (not Linux, or
 * the connection is already gone).
 */
export function peerSocketInode(peerPort: number, localPort: number, read: (path: string) => string = (path) => readFileSync(path, 'utf8')): string | null {
  const local = `:${hexPort(peerPort)}`;
  const remote = `:${hexPort(localPort)}`;
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text: string;
    try {
      text = read(table);
    } catch {
      continue;
    }
    for (const line of text.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      // sl local_address rem_address st tx:rx tr:when retrnsmt uid timeout inode
      if (cols.length < 10) continue;
      if (cols[1]?.endsWith(local) && cols[2]?.endsWith(remote) && cols[9] && cols[9] !== '0') return cols[9];
    }
  }
  return null;
}

/** Does process `pid` hold socket `inode` open? */
export function processHoldsSocket(pid: number, inode: string, list: (dir: string) => string[] = (dir) => readdirSync(dir), link: (path: string) => string = (path) => readlinkSync(path)): boolean {
  const want = `socket:[${inode}]`;
  let fds: string[];
  try {
    fds = list(`/proc/${pid}/fd`);
  } catch {
    return false;
  }
  for (const fd of fds) {
    try {
      if (link(`/proc/${pid}/fd/${fd}`) === want) return true;
    } catch {
      // The descriptor closed while we looked.
    }
  }
  return false;
}

export interface ProxyTrustOptions {
  /** `settings.network.trusted_proxies`, read live. */
  entries: () => readonly string[];
  /** Pid of the server's own `cloudflared` child while it runs. */
  tunnelPid: () => number | null;
  /** Linux: verify the tunnel by socket ownership. Elsewhere `/proc` does not exist and any loopback peer counts. */
  procAvailable?: boolean;
  /** For tests. */
  peerInode?: (peerPort: number, localPort: number) => string | null;
  holds?: (pid: number, inode: string) => boolean;
}

const verdicts = new WeakMap<Socket, boolean>();

/**
 * `settings.network.trusted_proxies`: CIDR ranges of proxies whose forwarding headers are believed (your own nginx or
 * Caddy, for example `127.0.0.1`), and `tunnel`, the server's own `cloudflared` child. On Linux `tunnel` is checked
 * by asking the kernel which process owns the other end of the connection, so another program on this machine cannot
 * pose as the tunnel and choose its own address (and with it pass a key's IP allow-list). The answer is kept per
 * connection; cloudflared reuses its connections, so the lookup is rare.
 */
export class ConfiguredProxyTrust implements ProxyTrust {
  private readonly proc: boolean;

  constructor(private readonly options: ProxyTrustOptions) {
    this.proc = options.procAvailable ?? process.platform === 'linux';
  }

  trusts(req: IncomingMessage): boolean {
    return this.kind(req) !== null;
  }

  /** The verified tunnel first (it may share loopback with a configured `127.0.0.1` proxy), then the ranges. */
  kind(req: IncomingMessage): ProxyKind | null {
    const socket = req.socket as Socket | undefined;
    const peer = normalizeIp(socket?.remoteAddress ?? '');
    if (!peer) return null;
    const entries = this.options.entries();
    if (entries.includes(TUNNEL_PROXY) && isLoopback(peer) && this.isOurTunnel(socket)) return 'tunnel';
    const ranges = entries.filter((entry) => entry !== TUNNEL_PROXY);
    if (ranges.length > 0 && ipAllowed(ranges, peer)) return 'proxy';
    return null;
  }

  isProxy(address: string): boolean {
    const ranges = this.options.entries().filter((entry) => entry !== TUNNEL_PROXY);
    return ranges.length > 0 && ipAllowed(ranges, normalizeIp(address));
  }

  private isOurTunnel(socket: Socket | undefined): boolean {
    const pid = this.options.tunnelPid();
    if (pid === null) return false;
    if (!this.proc) return true;
    if (socket) {
      const known = verdicts.get(socket);
      if (known !== undefined) return known;
    }
    const verdict = this.isTunnel(socket, pid);
    if (socket) verdicts.set(socket, verdict);
    return verdict;
  }

  private isTunnel(socket: Socket | undefined, pid: number): boolean {
    const peerPort = socket?.remotePort;
    const localPort = socket?.localPort;
    if (!peerPort || !localPort) return false;
    const inode = (this.options.peerInode ?? peerSocketInode)(peerPort, localPort);
    if (!inode) return false;
    return (this.options.holds ?? processHoldsSocket)(pid, inode);
  }
}

/** A `trusted_proxies` entry: `tunnel`, or an IPv4/IPv6 address or CIDR range. */
export function validProxyEntry(entry: string): boolean {
  return entry === TUNNEL_PROXY || parseCidr(entry) !== null;
}

/**
 * The client in an `X-Forwarded-For` list: the right-most entry that is not itself a trusted proxy. Entries to its
 * left were written by the client (or by proxies we know nothing about) and can say anything. Null when that entry
 * is not an address.
 */
export function forwardedClient(xff: string, isProxy: (address: string) => boolean): string | null {
  const hops = xff.split(',').map((entry) => entry.trim()).filter(Boolean);
  for (let i = hops.length - 1; i >= 0; i -= 1) {
    const hop = hops[i] as string;
    if (!isIP(hop)) return null;
    if (!isProxy(hop)) return hop;
  }
  // Every hop is a trusted proxy: the left-most is as near the client as the list goes.
  return hops[0] ?? null;
}

/**
 * The client address. Forwarding headers are honoured only when `trust` vouches for the TCP peer; from any other peer
 * they are ignored, so neither a remote client nor another program on this machine can choose its own address.
 * - From the server's own tunnel: `CF-Connecting-IP` (Cloudflare sets it), else the right-most `X-Forwarded-For`.
 * - From a configured proxy range: the right-most `X-Forwarded-For` entry that is not a trusted proxy.
 *   `CF-Connecting-IP` is ignored there: a plain proxy passes on whatever the client put in it.
 */
export function clientAddress(req: IncomingMessage, trust: ProxyTrust): ClientAddress {
  const peer = normalizeIp(req.socket?.remoteAddress ?? '');
  const peerLoopback = isLoopback(peer);
  const cf = header(req, 'cf-connecting-ip')?.trim();
  const xff = header(req, 'x-forwarded-for');
  if (cf || xff) {
    const kind: ProxyKind | null = trust.kind ? trust.kind(req) : trust.trusts(req) ? 'tunnel' : null;
    let candidate: string | null | undefined = null;
    if (kind === 'tunnel') candidate = cf || xff?.split(',').pop()?.trim();
    else if (kind === 'proxy' && xff) candidate = forwardedClient(xff, (address) => trust.isProxy?.(address) ?? false);
    if (candidate && isIP(candidate)) {
      const proto = header(req, 'x-forwarded-proto');
      return { ip: normalizeIp(candidate), peerLoopback, forwarded: true, https: proto === 'https' || (kind === 'tunnel' && Boolean(cf)) };
    }
  }
  return { ip: peer || 'unknown', peerLoopback, forwarded: false, https: false };
}
