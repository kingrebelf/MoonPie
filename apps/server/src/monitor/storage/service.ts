import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MonitorStorage, StorageDrive, StorageFilesystem, StorageScanState, StorageUsage } from '@moonpie/shared';
import type { ProcFs } from '../collectors/host.js';
import { round } from '../collectors/types.js';
import type { MetricPoint } from '../hooks.js';
import type { ScanJob, ScanMessage } from './scan-child.js';
import { dataMounts, isNetwork, listDrives, listFilesystems, parseIoCounters, parseMountinfo, scanTargets, scannedPath, type FilesystemFacts, type IoCounters, type MountInfo } from './volumes.js';

/** A scan under way. */
export interface ScanHandle {
  stop(): void;
  /** Settles when it ends; rejects when it failed. */
  done: Promise<void>;
}
export type ScanRunner = (job: ScanJob, onMessage: (message: ScanMessage) => void) => ScanHandle;

export interface StorageDeps {
  fs: ProcFs;
  /** Where the result of the last scan is kept. */
  stateDir: string;
  now: () => number;
  everyHours: () => number;
  /** Moon-Pie's own paths by label, as `host.disks[].holds` has them. */
  watched: () => Record<string, string>;
  /** `host.disk_used_pct` of every mount over the last `days`, oldest first. */
  history: (days: number) => { mount: string; points: { time: number; pct: number }[] }[];
  run: ScanRunner;
  warn: (error: unknown, message: string) => void;
}

const TREND_DAYS = 14;
const SCAN_LIMIT_S = 2 * 3600;
const AREA_LABELS: Record<string, string> = { home: 'Other Moon-Pie data', db: 'Database', models: 'Models', outputs: 'Generated files', projects: 'Agent projects', logs: 'Logs', backups: 'Backups' };

/** Starts `scan-child.js` with no environment of the server's (it needs none, and the server's holds secrets). */
export const runScanProcess: ScanRunner = (job, onMessage) => {
  const compiled = fileURLToPath(new URL('./scan-child.js', import.meta.url));
  const script = existsSync(compiled) ? compiled : compiled.replace(/\.js$/, '.ts');
  const args = ['--max-old-space-size=512', script, JSON.stringify(job), '--moonpie-storage-scan'];
  // Idle disk priority, where the disk scheduler knows priorities; `-t` carries on when the kernel says no.
  const ionice = ['/usr/bin/ionice', '/bin/ionice'].find((path) => existsSync(path));
  const child = ionice
    ? spawn(ionice, ['-c', '3', '-t', process.execPath, ...args], { env: {}, stdio: ['ignore', 'pipe', 'pipe'] })
    : spawn(process.execPath, args, { env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
  let stopped = false;
  const done = new Promise<void>((resolve, reject) => {
    let buffer = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      buffer += chunk;
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          onMessage(JSON.parse(line) as ScanMessage);
        } catch {
          // not ours
        }
      }
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr = (stderr + chunk).slice(-2000)));
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0 || stopped) resolve();
      else reject(new Error(`the folder scan ended early (${signal ?? `exit ${code}`})${stderr ? `: ${stderr.trim().split('\n').at(-1)}` : ''}`));
    });
  });
  return {
    done,
    stop() {
      stopped = true;
      child.kill('SIGKILL');
    },
  };
};

/** The straight line through the stored readings of one mount. */
export function trendOf(points: readonly { time: number; pct: number }[], usableBytes: number, freeBytes: number): StorageFilesystem['trend'] {
  const first = points[0];
  const last = points[points.length - 1];
  if (!first || !last || last.time - first.time < 86_400 || points.length < 4) return null;
  const mt = points.reduce((sum, p) => sum + p.time, 0) / points.length;
  const mp = points.reduce((sum, p) => sum + p.pct, 0) / points.length;
  let over = 0;
  let under = 0;
  for (const p of points) {
    over += (p.time - mt) * (p.pct - mp);
    under += (p.time - mt) ** 2;
  }
  const perDay = Math.round((over / under) * 86_400 * (usableBytes / 100));
  const fullIn = perDay > 0 ? freeBytes / perDay : Infinity;
  return { days: round((last.time - first.time) / 86_400, 1), bytes_per_day: perDay, full_in_days: fullIn < 3650 ? round(fullIn, 1) : null };
}

interface SavedScan {
  version: 1;
  finished_at: number | null;
  usage: Record<string, StorageUsage>;
}

/** The Storage section: live space and drives, and the last folder scan. */
export class StorageService {
  private usage = new Map<string, StorageUsage>();
  private scan: StorageScanState = { running: false, mount: null, files: 0, started_at: null, finished_at: null, error: null, every_hours: 0 };
  private handle: ScanHandle | null = null;
  private loaded: Promise<void> | null = null;
  private stopped = false;
  private io: { time: number; counters: Map<string, IoCounters> } | null = null;
  private facts: { time: number; mounts: MountInfo[]; filesystems: FilesystemFacts[]; drives: Omit<StorageDrive, 'mounts'>[] } | null = null;
  private trends: { time: number; value: Map<string, StorageFilesystem['trend']> } | null = null;

  constructor(private readonly deps: StorageDeps) {}

  private get file(): string {
    return join(this.deps.stateDir, 'storage-scan.json');
  }

  private load(): Promise<void> {
    this.loaded ??= readFile(this.file, 'utf8').then(
      (text) => {
        const saved = JSON.parse(text) as SavedScan;
        if (saved.version !== 1) return;
        this.usage = new Map(Object.entries(saved.usage));
        this.scan.finished_at = saved.finished_at;
      },
      () => undefined, // no scan yet
    ).catch((error: unknown) => this.deps.warn(error, 'the saved folder scan could not be read'));
    return this.loaded;
  }

  private async save(): Promise<void> {
    const saved: SavedScan = { version: 1, finished_at: this.scan.finished_at, usage: Object.fromEntries(this.usage) };
    const temporary = `${this.file}.tmp`;
    await writeFile(temporary, JSON.stringify(saved), { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, this.file);
  }

  private mounts(): MountInfo[] {
    return parseMountinfo(this.deps.fs.read('/proc/self/mountinfo') ?? '');
  }

  /** Labels of the watched paths on each mount, and the mounts they are on. */
  private holds(mounts: readonly MountInfo[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const [label, path] of Object.entries(this.deps.watched())) {
      const real = this.deps.fs.realpath(path);
      const on = mounts.filter((mount) => real === mount.mount || real.startsWith(mount.mount === '/' ? '/' : `${mount.mount}/`)).sort((a, b) => b.mount.length - a.mount.length)[0];
      if (!on) continue;
      // A bind mount of a file system belongs to the place that file system is listed at.
      const device = on.device;
      for (const mount of mounts) if (mount.device === device && mount.dev === on.dev) out.set(mount.mount, [...new Set([...(out.get(mount.mount) ?? []), label])]);
    }
    return out;
  }

  /** Space and drive facts, at most every two seconds: several open pages share one reading. */
  private refresh(): NonNullable<StorageService['facts']> & { holds: Map<string, string[]> } {
    const now = this.deps.now();
    const { fs } = this.deps;
    if (!this.facts || now - this.facts.time >= 2 || now < this.facts.time) {
      const mounts = this.mounts();
      const watched = this.holds(mounts);
      const counters = parseIoCounters(fs.read('/proc/diskstats') ?? '');
      const before = this.io && now > this.io.time && now - this.io.time <= 60 ? this.io : null;
      const dt = before ? now - before.time : 0;
      const drives = listDrives(fs).map((drive) => {
        const a = before?.counters.get(drive.name);
        const b = counters.get(drive.name);
        const rate = (key: keyof IoCounters): number | null => (a && b && b[key] >= a[key] ? (b[key] - a[key]) / dt : null);
        const busy = rate('busy_ms');
        const read = rate('read');
        const written = rate('written');
        return { ...drive, busy_pct: busy === null ? null : Math.min(100, round(busy / 10, 1)), read_bps: read === null ? null : Math.round(read), write_bps: written === null ? null : Math.round(written) };
      });
      this.io = { time: now, counters };
      this.facts = { time: now, mounts, filesystems: listFilesystems(mounts, fs, (mount) => watched.has(mount)), drives };
    }
    return { ...this.facts, holds: this.holds(this.facts.mounts) };
  }

  private trendsNow(filesystems: readonly FilesystemFacts[]): Map<string, StorageFilesystem['trend']> {
    const now = this.deps.now();
    if (!this.trends || now - this.trends.time > 900 || now < this.trends.time) {
      const value = new Map<string, StorageFilesystem['trend']>();
      try {
        for (const line of this.deps.history(TREND_DAYS)) {
          const entry = filesystems.find((candidate) => candidate.mount === line.mount);
          if (entry) value.set(line.mount, trendOf(line.points, entry.used_bytes + entry.free_bytes, entry.free_bytes));
        }
      } catch (error) {
        this.deps.warn(error, 'the disk history could not be read');
      }
      this.trends = { time: now, value };
    }
    return this.trends.value;
  }

  /** `details`: with folder names and file paths (admins only). `start`: begin a scan when the last one is too old. */
  async report(options: { details: boolean; start?: boolean }): Promise<MonitorStorage> {
    await this.load();
    const now = this.deps.now();
    const every = this.deps.everyHours();
    const last = Math.max(this.scan.finished_at ?? 0, this.scan.started_at ?? 0);
    if (options.start && every > 0 && !this.scan.running && now - last > every * 3600) this.startScan();
    const { filesystems, drives, holds } = this.refresh();
    const trends = this.trendsNow(filesystems);
    return {
      time: now,
      filesystems: filesystems.map((entry) => {
        const usage = this.usage.get(entry.mount) ?? null;
        return {
          ...entry,
          holds: holds.get(entry.mount) ?? [],
          trend: trends.get(entry.mount) ?? null,
          usage: usage && !options.details ? { ...usage, tree: null, largest: null } : usage,
        };
      }),
      drives: drives.map((drive) => ({ ...drive, mounts: filesystems.filter((entry) => entry.drives.includes(drive.name)).map((entry) => entry.mount) })),
      scan: { ...this.scan, every_hours: every },
    };
  }

  private areas(mounts: readonly MountInfo[]): ScanJob['areas'] {
    const at = (path: string): string => scannedPath(path, mounts);
    const watched = this.deps.watched();
    const entries = Object.entries(watched).flatMap(([name, path]) => {
      const label = name.startsWith('model:') ? 'Models' : AREA_LABELS[name];
      return label ? [{ label, path: at(this.deps.fs.realpath(path)) }] : [];
    });
    return watched.home ? [...entries, { label: 'Backups', path: at(join(this.deps.fs.realpath(watched.home), 'backups')) }] : entries;
  }

  /** Start a folder scan. False when one is running already. */
  startScan(): boolean {
    if (this.scan.running || this.stopped) return false;
    const mounts = this.mounts();
    const targets = scanTargets(mounts, listFilesystems(mounts, this.deps.fs, () => false));
    this.scan = { ...this.scan, running: true, mount: null, files: 0, started_at: this.deps.now(), error: null };
    const handle = this.deps.run({ targets, areas: this.areas(mounts), limit_s: SCAN_LIMIT_S }, (message) => {
      this.scan.mount = message.mount;
      if (message.type === 'progress') this.scan.files = message.files;
      else this.usage.set(message.mount, message.usage);
    });
    this.handle = handle;
    void handle.done
      .then(
        () => {
          // File systems that are gone (an unplugged drive) leave the map with the scan that no longer sees them.
          const seen = new Set(targets.map((target) => target.mount));
          for (const mount of this.usage.keys()) if (!seen.has(mount)) this.usage.delete(mount);
          this.scan.finished_at = this.deps.now();
        },
        (error: unknown) => {
          this.scan.error = error instanceof Error ? error.message.slice(0, 300) : String(error);
          this.deps.warn(error, 'the folder scan failed');
        },
      )
      .then(async () => {
        this.scan = { ...this.scan, running: false, mount: null };
        this.handle = null;
        if (!this.stopped) await this.save();
      })
      .catch((error: unknown) => this.deps.warn(error, 'the folder scan could not be saved'));
    return true;
  }

  /**
   * Space of the file systems the sampler does not watch, for the history charts and the trend. They stay out of
   * `host.disks`, so they raise no `disk_low` alert nobody asked for.
   */
  points(watched: readonly { mount: string }[]): MetricPoint[] {
    const known = new Set(watched.map((disk) => disk.mount));
    return dataMounts(this.mounts()).flatMap((entry) => {
      if (known.has(entry.mount) || isNetwork(entry)) return [];
      const stat = this.deps.fs.statfs(entry.mount);
      const usable = stat ? stat.total - stat.free + stat.available : 0;
      return stat && usable > 0 ? [{ metric: 'host.disk_used_pct', labels: { mount: entry.mount }, value: round(((stat.total - stat.free) / usable) * 100, 1) }] : [];
    });
  }

  stop(): void {
    this.stopped = true;
    this.handle?.stop();
  }
}
