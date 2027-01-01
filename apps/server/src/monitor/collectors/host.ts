import { readdirSync, readFileSync, realpathSync, statfsSync } from 'node:fs';
import { hostname } from 'node:os';
import type { MonitorDisk, MonitorHost } from '@moonpie/shared';
import { HealthTracker, round, type CollectorHealth } from './types.js';

/** The few filesystem calls the host collector makes, so tests can feed it recorded `/proc` files. */
export interface ProcFs {
  /** File content, or null when it cannot be read. */
  read(path: string): string | null;
  list(dir: string): string[];
  statfs(path: string): { total: number; free: number; available: number; files?: number; files_free?: number } | null;
  realpath(path: string): string;
}

export const realProcFs: ProcFs = {
  read(path) {
    try {
      return readFileSync(path, 'latin1');
    } catch {
      return null;
    }
  },
  list(dir) {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  },
  statfs(path) {
    try {
      const s = statfsSync(path);
      return { total: s.blocks * s.bsize, free: s.bfree * s.bsize, available: s.bavail * s.bsize, files: s.files, files_free: s.ffree };
    } catch {
      return null;
    }
  },
  realpath(path) {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  },
};

// ---- parsers (pure) -------------------------------------------------------------------------------------------

export interface CpuTimes {
  /** user + nice + system + irq + softirq + steal. */
  busy: number;
  iowait: number;
  total: number;
}

/** `/proc/stat`: the `cpu` total and each `cpuN`. Only the leading `cpu` lines are parsed (the `intr` line is huge). */
export function parseProcStat(text: string): { total: CpuTimes | null; cpus: Map<number, CpuTimes> } {
  let total: CpuTimes | null = null;
  const cpus = new Map<number, CpuTimes>();
  let start = 0;
  while (start < text.length && text.startsWith('cpu', start)) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = text.length;
    const parts = text.slice(start, end).split(' ');
    start = end + 1;
    // "cpu  1 2 3 ..." has two spaces after the name; "cpu12 1 2 3 ..." has one.
    const offset = parts[1] === '' ? 2 : 1;
    if (parts.length < offset + 8) continue;
    const user = Number(parts[offset]);
    const nice = Number(parts[offset + 1]);
    const system = Number(parts[offset + 2]);
    const idle = Number(parts[offset + 3]);
    const iowait = Number(parts[offset + 4]);
    const irq = Number(parts[offset + 5]);
    const softirq = Number(parts[offset + 6]);
    const steal = Number(parts[offset + 7]);
    const busy = user + nice + system + irq + softirq + steal;
    const sum = busy + idle + iowait;
    if (!Number.isFinite(sum)) continue;
    const times = { busy, iowait, total: sum };
    const name = parts[0] as string;
    if (name === 'cpu') total = times;
    else cpus.set(Number(name.slice(3)), times);
  }
  return { total, cpus };
}

export function cpuPct(previous: CpuTimes | undefined | null, current: CpuTimes | undefined | null): { util: number | null; iowait: number | null } {
  if (!previous || !current) return { util: null, iowait: null };
  const total = current.total - previous.total;
  if (total <= 0) return { util: null, iowait: null };
  const clamp = (value: number): number => Math.min(100, Math.max(0, round((value / total) * 100, 1)));
  return { util: clamp(current.busy - previous.busy), iowait: clamp(current.iowait - previous.iowait) };
}

/** `/proc/meminfo` in MiB. */
export function parseMeminfo(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of text.split('\n')) {
    const match = /^([A-Za-z_()0-9]+):\s+(\d+)\s*kB/.exec(line);
    if (match) out[match[1] as string] = Number(match[2]) / 1024;
  }
  return out;
}

export function ramFromMeminfo(m: Record<string, number>): Omit<MonitorHost['ram'], 'moonpie_mb' | 'other_mb'> {
  const has = (key: string): number | null => (key in m ? (m[key] as number) : null);
  const total = has('MemTotal');
  const available = has('MemAvailable');
  const swapTotal = has('SwapTotal');
  const swapFree = has('SwapFree');
  const mb = (value: number | null): number | null => (value === null ? null : Math.round(value));
  return {
    total_mb: mb(total),
    // From the rounded figures, so total - available = used holds exactly for whoever reads them.
    used_mb: total !== null && available !== null ? Math.round(total) - Math.round(available) : null,
    free_mb: mb(has('MemFree')),
    available_mb: mb(available),
    page_cache_mb: 'Cached' in m ? Math.max(0, Math.round((m.Cached ?? 0) + (m.Buffers ?? 0) - (m.Shmem ?? 0))) : null,
    shared_mb: mb(has('Shmem')),
    pinned_mb: 'Mlocked' in m || 'Unevictable' in m ? Math.round(Math.max(m.Mlocked ?? 0, m.Unevictable ?? 0)) : null,
    swap_total_mb: mb(swapTotal),
    swap_used_mb: swapTotal !== null && swapFree !== null ? Math.round(swapTotal - swapFree) : null,
  };
}

export function parseLoadavg(text: string): [number, number, number] | null {
  const parts = text.trim().split(/\s+/).slice(0, 3).map(Number);
  return parts.length === 3 && parts.every(Number.isFinite) ? (parts as [number, number, number]) : null;
}

/** `/proc/diskstats`: bytes read and written per device (sectors are always 512 bytes there). */
export function parseDiskstats(text: string): Map<string, { read: number; written: number }> {
  const out = new Map<string, { read: number; written: number }>();
  for (const line of text.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 10) continue;
    const read = Number(parts[5]);
    const written = Number(parts[9]);
    if (Number.isFinite(read) && Number.isFinite(written)) out.set(parts[2] as string, { read: read * 512, written: written * 512 });
  }
  return out;
}

/** `/proc/net/dev`: cumulative bytes per interface. */
export function parseNetDev(text: string): Map<string, { rx: number; tx: number }> {
  const out = new Map<string, { rx: number; tx: number }>();
  for (const line of text.split('\n')) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const parts = line.slice(colon + 1).trim().split(/\s+/).map(Number);
    if (parts.length < 9 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[8])) continue;
    out.set(line.slice(0, colon).trim(), { rx: parts[0] as number, tx: parts[8] as number });
  }
  return out;
}

export interface Mount {
  device: string;
  mount: string;
  fs: string;
}

export function parseMounts(text: string): Mount[] {
  const out: Mount[] = [];
  for (const line of text.split('\n')) {
    const parts = line.split(' ');
    if (parts.length < 3) continue;
    out.push({ device: parts[0] as string, mount: (parts[1] as string).replace(/\\040/g, ' '), fs: parts[2] as string });
  }
  return out;
}

/** The mount a path lives on: the longest mount point that is a prefix of it. */
export function mountOf(path: string, mounts: readonly Mount[]): Mount | null {
  let best: Mount | null = null;
  for (const mount of mounts) {
    const prefix = mount.mount === '/' ? '/' : `${mount.mount}/`;
    if (path !== mount.mount && !path.startsWith(prefix)) continue;
    if (!best || mount.mount.length >= best.mount.length) best = mount;
  }
  return best;
}

/** Interfaces that only carry local or container traffic. */
const VIRTUAL_NIC = /^(lo|veth|docker|br-|virbr|tun|tap|cni|flannel|cali|dummy|bond_slave)/;
/** Block devices that are not physical disks (their I/O is already counted on the disk beneath them). */
const VIRTUAL_DISK = /^(loop|ram|zram|dm-|md|sr|fd)/;

// ---- collector ------------------------------------------------------------------------------------------------

export interface HostCollector {
  /** Fast numbers: CPU, load, RAM, I/O and network rates. Cheap enough for every tick. */
  collect(now: number): MonitorHost;
  /** Disks, temperatures and uptime; call every slow tick. */
  refreshSlow(now: number): void;
  setWatchedPaths(paths: Record<string, string>): void;
  health(): CollectorHealth;
}

interface Rates {
  time: number;
  cpu: ReturnType<typeof parseProcStat>;
  disks: Map<string, { read: number; written: number }>;
  net: Map<string, { rx: number; tx: number }>;
}

export class ProcHostCollector implements HostCollector {
  private readonly tracker = new HealthTracker();
  private previous: Rates | null = null;
  private topology: { sockets: Map<number, number[]>; model: string; cores: number; threads: number } | null = null;
  private wholeDisks: Set<string> | null = null;
  private watched: Record<string, string> = {};
  private disks: MonitorDisk[] = [];
  private diskRates = new Map<string, { read_bps: number; write_bps: number }>();
  private temps: MonitorHost['temps'] = [];
  private socketTemps = new Map<number, number>();
  private uptime: number | null = null;

  constructor(private readonly fs: ProcFs = realProcFs) {}

  setWatchedPaths(paths: Record<string, string>): void {
    this.watched = paths;
    this.tempsAt = -Infinity;
  }

  private loadTopology(): NonNullable<ProcHostCollector['topology']> {
    if (this.topology) return this.topology;
    const sockets = new Map<number, number[]>();
    const cores = new Set<string>();
    for (const entry of this.fs.list('/sys/devices/system/cpu')) {
      const match = /^cpu(\d+)$/.exec(entry);
      if (!match) continue;
      const cpu = Number(match[1]);
      const pkg = Number(this.fs.read(`/sys/devices/system/cpu/${entry}/topology/physical_package_id`)?.trim() ?? '0');
      const core = this.fs.read(`/sys/devices/system/cpu/${entry}/topology/core_id`)?.trim() ?? String(cpu);
      const socket = Number.isFinite(pkg) && pkg >= 0 ? pkg : 0;
      sockets.set(socket, [...(sockets.get(socket) ?? []), cpu]);
      cores.add(`${socket}:${core}`);
    }
    const model = /^model name\s*:\s*(.+)$/m.exec(this.fs.read('/proc/cpuinfo') ?? '')?.[1]?.trim() ?? 'unknown';
    const threads = [...sockets.values()].reduce((sum, list) => sum + list.length, 0);
    this.topology = { sockets, model, cores: cores.size, threads };
    return this.topology;
  }

  collect(now: number): MonitorHost {
    const topology = this.loadTopology();
    const statText = this.fs.read('/proc/stat');
    const memText = this.fs.read('/proc/meminfo');
    const current: Rates = {
      time: now,
      cpu: parseProcStat(statText ?? ''),
      disks: parseDiskstats(this.fs.read('/proc/diskstats') ?? ''),
      net: parseNetDev(this.fs.read('/proc/net/dev') ?? ''),
    };
    const previous = this.previous;
    const dt = previous ? now - previous.time : 0;
    this.previous = current;
    const missing: string[] = [];
    if (!statText) missing.push('/proc/stat');
    if (!memText) missing.push('/proc/meminfo');
    if (missing.length) this.tracker.fail(`cannot read ${missing.join(', ')}`);
    else this.tracker.ok(now);

    const total = cpuPct(previous?.cpu.total, current.cpu.total);
    const sockets = [...topology.sockets.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([socket, cpus]) => {
        const sum = (rates: Rates | null): CpuTimes | null => {
          if (!rates) return null;
          const acc = { busy: 0, iowait: 0, total: 0 };
          for (const cpu of cpus) {
            const t = rates.cpu.cpus.get(cpu);
            if (!t) continue;
            acc.busy += t.busy;
            acc.iowait += t.iowait;
            acc.total += t.total;
          }
          return acc.total > 0 ? acc : null;
        };
        return { socket, threads: cpus.length, util_pct: cpuPct(sum(previous), sum(current)).util, temp_c: this.socketTemps.get(socket) ?? null };
      });

    // Disk and network rates need two readings; a counter that went backwards (device reset) is skipped.
    const rate = (before: number | undefined, after: number): number | null => (before === undefined || dt <= 0 || after < before ? null : (after - before) / dt);
    this.wholeDisks ??= new Set(this.fs.list('/sys/block').filter((name) => !VIRTUAL_DISK.test(name)));
    let read: number | null = null;
    let written: number | null = null;
    this.diskRates = new Map();
    for (const [name, counters] of current.disks) {
      const before = previous?.disks.get(name);
      const r = rate(before?.read, counters.read);
      const w = rate(before?.written, counters.written);
      if (r === null || w === null) continue;
      this.diskRates.set(name, { read_bps: Math.round(r), write_bps: Math.round(w) });
      if (this.wholeDisks.has(name)) {
        read = (read ?? 0) + r;
        written = (written ?? 0) + w;
      }
    }
    const interfaces: MonitorHost['net']['interfaces'] = [];
    let rx: number | null = null;
    let tx: number | null = null;
    for (const [name, counters] of current.net) {
      if (VIRTUAL_NIC.test(name)) continue;
      const before = previous?.net.get(name);
      const r = rate(before?.rx, counters.rx);
      const t = rate(before?.tx, counters.tx);
      if (r === null || t === null) continue;
      rx = (rx ?? 0) + r;
      tx = (tx ?? 0) + t;
      if (counters.rx + counters.tx > 0) interfaces.push({ name, rx_bps: Math.round(r), tx_bps: Math.round(t) });
    }

    return {
      hostname: hostname(),
      uptime_s: this.uptime,
      cpu: {
        model: topology.model,
        cores: topology.cores,
        threads: topology.threads,
        util_pct: total.util,
        iowait_pct: total.iowait,
        sockets,
        load: parseLoadavg(this.fs.read('/proc/loadavg') ?? ''),
      },
      ram: { ...ramFromMeminfo(parseMeminfo(memText ?? '')), moonpie_mb: 0, other_mb: null },
      processes: [],
      disks: this.disks.map((disk) => {
        const rates = this.diskRates.get(disk.device.replace(/^\/dev\//, ''));
        return { ...disk, read_bps: rates?.read_bps ?? null, write_bps: rates?.write_bps ?? null };
      }),
      io: { read_bps: read === null ? null : Math.round(read), write_bps: written === null ? null : Math.round(written) },
      net: { rx_bps: rx === null ? null : Math.round(rx), tx_bps: tx === null ? null : Math.round(tx), interfaces },
      temps: this.temps,
    };
  }

  refreshSlow(now = Date.now() / 1000): void {
    const uptime = Number((this.fs.read('/proc/uptime') ?? '').split(' ')[0]);
    this.uptime = Number.isFinite(uptime) && uptime > 0 ? Math.round(uptime) : null;
    // Disk space and temperatures move slowly, and a two-socket host has a hundred sensor files: every 30 s.
    if (now - this.tempsAt >= 30 || now < this.tempsAt) {
      this.tempsAt = now;
      this.refreshDisks();
      this.refreshTemps();
    }
  }

  /** The sensors of every hwmon chip, found once: labels and critical thresholds do not change. */
  private sensors: { chip: string; input: string; label: string; crit_c: number | null }[] | null = null;
  private tempsAt = -Infinity;

  private findSensors(): NonNullable<ProcHostCollector['sensors']> {
    const found: NonNullable<ProcHostCollector['sensors']> = [];
    for (const dir of this.fs.list('/sys/class/hwmon')) {
      const base = `/sys/class/hwmon/${dir}`;
      const chip = this.fs.read(`${base}/name`)?.trim();
      if (!chip) continue;
      for (const file of this.fs.list(base)) {
        const match = /^temp(\d+)_input$/.exec(file);
        if (!match) continue;
        const crit = Number(this.fs.read(`${base}/temp${match[1]}_crit`)?.trim());
        found.push({ chip, input: `${base}/${file}`, label: this.fs.read(`${base}/temp${match[1]}_label`)?.trim() ?? `temp${match[1]}`, crit_c: Number.isFinite(crit) && crit > 0 ? round(crit / 1000, 1) : null });
      }
    }
    return found;
  }

  private refreshDisks(): void {
    const mounts = parseMounts(this.fs.read('/proc/mounts') ?? '');
    const byMount = new Map<string, { mount: Mount; holds: string[] }>();
    for (const [label, path] of Object.entries(this.watched)) {
      const mount = mountOf(this.fs.realpath(path), mounts);
      if (!mount) continue;
      const entry = byMount.get(mount.mount) ?? { mount, holds: [] };
      if (!entry.holds.includes(label)) entry.holds.push(label);
      byMount.set(mount.mount, entry);
    }
    const disks: MonitorDisk[] = [];
    for (const { mount, holds } of byMount.values()) {
      const stat = this.fs.statfs(mount.mount);
      if (!stat || stat.total <= 0) continue;
      const gb = (bytes: number): number => round(bytes / 1024 ** 3, 1);
      // "Used" as df shows it: what is taken out of the space an unprivileged process could use.
      const usable = stat.total - (stat.free - stat.available);
      disks.push({
        mount: mount.mount,
        device: mount.device,
        fs: mount.fs,
        holds,
        total_gb: gb(stat.total),
        used_gb: gb(stat.total - stat.free),
        free_gb: gb(stat.available),
        used_pct: usable > 0 ? round(((stat.total - stat.free) / usable) * 100, 1) : 0,
        read_bps: null,
        write_bps: null,
      });
    }
    this.disks = disks.sort((a, b) => a.mount.localeCompare(b.mount));
  }

  private refreshTemps(): void {
    this.sensors ??= this.findSensors();
    const temps: MonitorHost['temps'] = [];
    this.socketTemps = new Map();
    for (const sensor of this.sensors) {
      const milli = Number(this.fs.read(sensor.input)?.trim());
      if (!Number.isFinite(milli) || milli <= 0) continue;
      const temp = round(milli / 1000, 1);
      temps.push({ chip: sensor.chip, label: sensor.label, temp_c: temp, crit_c: sensor.crit_c });
      const pkg = /^Package id (\d+)$/.exec(sensor.label);
      if (pkg) this.socketTemps.set(Number(pkg[1]), temp);
    }
    // Several identical chips (four ports of one network card) show up once, with their hottest reading.
    const seen = new Set<string>();
    this.temps = temps
      .sort((a, b) => b.temp_c - a.temp_c)
      .filter((entry) => {
        const key = `${entry.chip}/${entry.label}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, 8);
  }

  health(): CollectorHealth {
    return this.tracker.get();
  }
}

// ---- processes ------------------------------------------------------------------------------------------------

export interface ProcessInfo {
  pid: number;
  ppid: number;
  /** Anonymous resident memory, MiB. */
  anon_mb: number;
  /** File-backed plus shared-memory resident pages, MiB. */
  shared_mb: number;
  pinned_mb: number;
  /** utime + stime in clock ticks. */
  cpu_ticks: number;
}

/** `/proc/<pid>/stat`: ppid and CPU ticks. The command name may hold spaces and brackets, so parse after the last `)`. */
export function parsePidStat(text: string): { ppid: number; cpu_ticks: number } | null {
  const close = text.lastIndexOf(')');
  if (close < 0) return null;
  const fields = text.slice(close + 2).split(' ');
  const ppid = Number(fields[1]);
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  if (!Number.isFinite(ppid) || !Number.isFinite(utime) || !Number.isFinite(stime)) return null;
  return { ppid, cpu_ticks: utime + stime };
}

/** `/proc/<pid>/status`: resident memory split and locked pages, MiB. */
export function parsePidStatus(text: string): { anon_mb: number; shared_mb: number; pinned_mb: number } | null {
  const kb = (key: string): number | null => {
    const match = new RegExp(`^${key}:\\s+(\\d+)\\s*kB`, 'm').exec(text);
    return match ? Number(match[1]) : null;
  };
  const rss = kb('VmRSS');
  if (rss === null) return null; // a kernel thread or a zombie
  const anon = kb('RssAnon') ?? rss;
  const shared = (kb('RssFile') ?? 0) + (kb('RssShmem') ?? 0);
  return { anon_mb: anon / 1024, shared_mb: shared / 1024, pinned_mb: ((kb('VmLck') ?? 0) + (kb('VmPin') ?? 0)) / 1024 };
}

/**
 * Finds which supervised child a process belongs to and how much memory each group holds.
 * `scan` walks all of `/proc` (tens of milliseconds on a busy host), so it runs rarely; `ownerOf` climbs the parent
 * chain of one pid and is cheap enough for every GPU process.
 */
export class ProcessTable {
  /** pid -> root pid, for every known descendant of a root. */
  private members = new Map<number, number>();
  private readonly cpu = new Map<number, { ticks: number; time: number }>();

  constructor(private readonly fs: ProcFs = realProcFs) {}

  private stat(pid: number): { ppid: number; cpu_ticks: number } | null {
    const text = this.fs.read(`/proc/${pid}/stat`);
    return text ? parsePidStat(text) : null;
  }

  /** Answers of `ownerOf`, kept for a minute: a process does not change its ancestors. */
  private readonly owners = new Map<number, { root: number | null; at: number }>();

  /** The root this pid descends from, or null. Climbs at most 12 parents; the answer is remembered for 60 s. */
  ownerOf(pid: number, roots: ReadonlySet<number>, now = Date.now() / 1000): number | null {
    const cached = this.owners.get(pid);
    if (cached && now - cached.at < 60 && now >= cached.at && (cached.root === null || roots.has(cached.root))) return cached.root;
    const root = this.climb(pid, roots);
    if (this.owners.size > 4096) this.owners.clear();
    this.owners.set(pid, { root, at: now });
    return root;
  }

  private climb(pid: number, roots: ReadonlySet<number>): number | null {
    let current = pid;
    for (let depth = 0; depth < 12 && current > 1; depth += 1) {
      if (roots.has(current)) return current;
      const known = this.members.get(current);
      if (known !== undefined && roots.has(known)) return known;
      const stat = this.stat(current);
      if (!stat) return null;
      current = stat.ppid;
    }
    return null;
  }

  /** Rebuild the membership map from a full scan of `/proc`. */
  scan(roots: ReadonlySet<number>): void {
    const parents = new Map<number, number>();
    for (const entry of this.fs.list('/proc')) {
      const code = entry.charCodeAt(0);
      if (code < 48 || code > 57) continue;
      const stat = this.stat(Number(entry));
      if (stat) parents.set(Number(entry), stat.ppid);
    }
    const members = new Map<number, number>();
    for (const pid of parents.keys()) {
      let current = pid;
      for (let depth = 0; depth < 32 && current > 1; depth += 1) {
        if (roots.has(current)) {
          members.set(pid, current);
          break;
        }
        const parent = parents.get(current);
        if (parent === undefined) break;
        current = parent;
      }
    }
    this.members = members;
  }

  /** Memory and CPU of each root's process tree (the roots themselves are always included). */
  usage(roots: ReadonlySet<number>, now: number, ticksPerSecond = 100): Map<number, { processes: number; rss_mb: number; pinned_mb: number; cpu_pct: number | null }> {
    const groups = new Map<number, { processes: number; anon: number; shared: number; pinned: number; cpu: number; cpuKnown: boolean }>();
    const pids = new Map<number, number>([...roots].map((root) => [root, root]));
    for (const [pid, root] of this.members) if (roots.has(root)) pids.set(pid, root);
    const seen = new Set<number>();
    for (const [pid, root] of pids) {
      const statusText = this.fs.read(`/proc/${pid}/status`);
      const status = statusText ? parsePidStatus(statusText) : null;
      if (!status) continue;
      seen.add(pid);
      const group = groups.get(root) ?? { processes: 0, anon: 0, shared: 0, pinned: 0, cpu: 0, cpuKnown: false };
      group.processes += 1;
      group.anon += status.anon_mb;
      // Worker ranks map the same weights: count file and shm pages once, by the largest mapping.
      group.shared = Math.max(group.shared, status.shared_mb);
      group.pinned += status.pinned_mb;
      const stat = this.stat(pid);
      const before = this.cpu.get(pid);
      if (stat) {
        if (before && now > before.time && stat.cpu_ticks >= before.ticks) {
          group.cpu += ((stat.cpu_ticks - before.ticks) / ticksPerSecond / (now - before.time)) * 100;
          group.cpuKnown = true;
        }
        this.cpu.set(pid, { ticks: stat.cpu_ticks, time: now });
      }
      groups.set(root, group);
    }
    for (const pid of this.cpu.keys()) if (!seen.has(pid)) this.cpu.delete(pid);
    const out = new Map<number, { processes: number; rss_mb: number; pinned_mb: number; cpu_pct: number | null }>();
    for (const [root, group] of groups) {
      out.set(root, {
        processes: group.processes,
        rss_mb: Math.round(group.anon + group.shared),
        pinned_mb: Math.round(group.pinned),
        cpu_pct: group.cpuKnown ? round(group.cpu, 1) : null,
      });
    }
    return out;
  }
}

/** Test double for `ProcFs`: a map of path to content, plus directory listings. */
export class FakeProcFs implements ProcFs {
  files = new Map<string, string>();
  dirs = new Map<string, string[]>();
  stat = new Map<string, { total: number; free: number; available: number; files?: number; files_free?: number }>();
  links = new Map<string, string>();

  read(path: string): string | null {
    return this.files.get(path) ?? null;
  }

  list(dir: string): string[] {
    return this.dirs.get(dir) ?? [];
  }

  statfs(path: string): { total: number; free: number; available: number; files?: number; files_free?: number } | null {
    return this.stat.get(path) ?? null;
  }

  realpath(path: string): string {
    return this.links.get(path) ?? path;
  }
}
