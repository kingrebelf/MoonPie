import { readFileSync, readdirSync, readlinkSync } from 'node:fs';

/** The parts of /proc the network probe reads. Tests hand in a fake. */
export interface NetProcFs {
  read(path: string): string | null;
  list(path: string): string[];
  link(path: string): string | null;
}

export const realNetProcFs: NetProcFs = {
  read: (path) => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return null;
    }
  },
  list: (path) => {
    try {
      return readdirSync(path);
    } catch {
      return [];
    }
  },
  link: (path) => {
    try {
      return readlinkSync(path);
    } catch {
      return null;
    }
  },
};

/** The interface of the default route (`/proc/net/route`, destination 0.0.0.0). */
export function defaultInterface(route: string | null): string | null {
  for (const line of (route ?? '').split('\n').slice(1)) {
    const [iface, destination, , , , , , mask] = line.trim().split(/\s+/);
    if (iface && destination === '00000000' && (mask === undefined || mask === '00000000')) return iface;
  }
  return null;
}

/** Received and sent bytes of one interface from `/proc/net/dev`. */
export function interfaceBytes(dev: string | null, iface: string): { rx: number; tx: number } | null {
  for (const line of (dev ?? '').split('\n')) {
    const colon = line.indexOf(':');
    if (colon < 0 || line.slice(0, colon).trim() !== iface) continue;
    const fields = line.slice(colon + 1).trim().split(/\s+/).map(Number);
    if (fields.length < 9) return null;
    return { rx: fields[0] as number, tx: fields[8] as number };
  }
  return null;
}

/** Is a hex address from /proc/net/tcp a loopback, private, link-local or unspecified one (not the internet)? */
export function localAddress(hex: string): boolean {
  if (hex.length === 8) {
    // IPv4, little-endian per 32-bit word.
    const bytes = [6, 4, 2, 0].map((at) => parseInt(hex.slice(at, at + 2), 16));
    const [a, b] = bytes as [number, number];
    return a === 0 || a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  const lower = hex.toLowerCase();
  if (/^0{32}$/.test(lower) || lower === '00000000000000000000000001000000') return true;
  // IPv4-mapped (::ffff:a.b.c.d): judge the IPv4 part.
  if (lower.startsWith('0000000000000000ffff0000')) return localAddress(lower.slice(24));
  const first = parseInt(lower.slice(0, 4).match(/../g)?.reverse().join('') ?? '0', 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
}

/** Socket inodes of established connections to internet addresses (TCP; and UDP sockets with a remote, i.e. QUIC). */
export function internetSockets(fs: NetProcFs): Set<string> {
  const inodes = new Set<string>();
  for (const [file, established] of [['/proc/net/tcp', '01'], ['/proc/net/tcp6', '01'], ['/proc/net/udp', '01'], ['/proc/net/udp6', '01']] as const) {
    const text = fs.read(file);
    if (!text) continue;
    for (const line of text.split('\n').slice(1)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 10) continue;
      const remote = parts[2] as string;
      const state = parts[3] as string;
      const inode = parts[9] as string;
      const [address, port] = remote.split(':') as [string, string];
      if (state !== established || port === '0000' || localAddress(address) || inode === '0') continue;
      inodes.add(inode);
    }
  }
  return inodes;
}

export interface ConnectionOwner {
  pid: number;
  name: string;
  connections: number;
  moonpie: boolean;
}

function parentOf(fs: NetProcFs, pid: number): number | null {
  const stat = fs.read(`/proc/${pid}/stat`);
  if (!stat) return null;
  // The command name may hold spaces and parentheses: the fields after the last ')' are fixed.
  const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const ppid = Number(after[1]);
  return Number.isFinite(ppid) ? ppid : null;
}

/**
 * Processes holding the most internet connections, most first. Walks /proc/<pid>/fd, which costs a few milliseconds
 * on a busy host: the watchdog only does it while the line is saturated. `moonpie` marks this server and its children.
 */
export function topConnectionOwners(fs: NetProcFs, selfPid: number, limit = 5): ConnectionOwner[] {
  const sockets = internetSockets(fs);
  if (sockets.size === 0) return [];
  const counts = new Map<number, number>();
  for (const entry of fs.list('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    let count = 0;
    for (const fd of fs.list(`/proc/${pid}/fd`)) {
      const target = fs.link(`/proc/${pid}/fd/${fd}`);
      const match = target ? /^socket:\[(\d+)\]$/.exec(target) : null;
      if (match && sockets.has(match[1] as string)) count += 1;
    }
    if (count > 0) counts.set(pid, count);
  }
  const owners = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
  return owners.map(([pid, connections]) => {
    let moonpie = pid === selfPid;
    for (let at: number | null = pid, hops = 0; !moonpie && at !== null && at > 1 && hops < 32; hops += 1) {
      at = parentOf(fs, at);
      if (at === selfPid) moonpie = true;
    }
    const cmdline = (fs.read(`/proc/${pid}/cmdline`) ?? '').split('\0').filter(Boolean);
    const comm = (fs.read(`/proc/${pid}/comm`) ?? '').trim();
    // `python -m huggingface_hub ...` says more than `python`: show the program and its first argument.
    const program = cmdline[0]?.split('/').pop() ?? comm;
    const args = cmdline.length > 1 ? ` ${cmdline.slice(1, 3).map((arg) => arg.split('/').pop()).join(' ')}` : '';
    // argv[0] says little when it is a versioned binary path: lead with the kernel's name for the process then.
    const lead = comm && !program.toLowerCase().startsWith(comm.toLowerCase().slice(0, 6)) ? `${comm}: ${program}` : program || comm;
    const name = (lead ? `${lead}${args}` : `pid ${pid}`).slice(0, 80);
    return { pid, name, connections, moonpie };
  });
}

/** Rates between two readings of the interface counters. */
export class InterfaceRate {
  private last: { at: number; rx: number; tx: number } | null = null;

  update(now: number, bytes: { rx: number; tx: number } | null): { rx_bps: number; tx_bps: number } | null {
    if (!bytes) {
      this.last = null;
      return null;
    }
    const previous = this.last;
    this.last = { at: now, ...bytes };
    if (!previous || now <= previous.at || bytes.rx < previous.rx || bytes.tx < previous.tx) return null;
    const seconds = now - previous.at;
    return { rx_bps: (bytes.rx - previous.rx) / seconds, tx_bps: (bytes.tx - previous.tx) / seconds };
  }
}
