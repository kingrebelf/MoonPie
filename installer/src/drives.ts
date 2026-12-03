import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, realpathSync, rmSync, statfsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { expandHome } from './util.js';

/**
 * The drives of this machine, for choosing where model files live. Model files are large (17 GB for the default
 * LLM, about 150 GB for every studio) and are read whole every time a model loads, so both the room on a drive and
 * its read speed matter: a model on a slow disk loads in minutes instead of seconds.
 */

export type DriveKind = 'nvme' | 'ssd' | 'hdd' | 'virtual' | 'network' | 'unknown';

export interface Drive {
  mount: string;
  device: string;
  fstype: string;
  kind: DriveKind;
  total_mb: number;
  free_mb: number;
  writable: boolean;
}

/** File systems that hold real data. Everything else (proc, tmpfs, overlay, squashfs for snaps, ...) is left out. */
const DATA_FS = new Set(['ext4', 'ext3', 'ext2', 'xfs', 'btrfs', 'zfs', 'f2fs', 'jfs', 'reiserfs', 'bcachefs', 'ntfs', 'ntfs3', 'fuseblk', 'exfat', 'nfs', 'nfs4', 'cifs', 'smb3', '9p', 'virtiofs']);
const NETWORK_FS = new Set(['nfs', 'nfs4', 'cifs', 'smb3']);
/** Mount points that are never a place for models. */
const SKIP_MOUNT = /^\/(boot|snap|efi|var\/snap|var\/lib\/docker|var\/lib\/containers)(\/|$)/;

/** One line of /proc/self/mounts: spaces in fields are written as \040. */
const unescape = (field: string): string => field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));

export interface MountEntry {
  device: string;
  mount: string;
  fstype: string;
}

export function parseMounts(text: string): MountEntry[] {
  const entries: MountEntry[] = [];
  for (const line of text.split('\n')) {
    const [device, mount, fstype] = line.trim().split(/\s+/);
    if (!device || !mount || !fstype) continue;
    entries.push({ device: unescape(device), mount: unescape(mount), fstype });
  }
  return entries;
}

export interface SysReader {
  read(path: string): string | null;
  realpath(path: string): string | null;
  exists(path: string): boolean;
}

const realSys: SysReader = {
  read: (path) => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return null;
    }
  },
  realpath: (path) => {
    try {
      return realpathSync(path);
    } catch {
      return null;
    }
  },
  exists: (path) => existsSync(path),
};

/**
 * SSD, NVMe or spinning disk, from /sys/class/block/<name>/queue/rotational. A partition (sda1) answers for its disk
 * (sda); LVM and dm-crypt volumes (dm-0) carry the flag of what is below them.
 */
export function driveKind(device: string, fstype: string, sys: SysReader = realSys): DriveKind {
  if (NETWORK_FS.has(fstype)) return 'network';
  if (!device.startsWith('/dev/')) return 'unknown';
  const real = sys.realpath(device) ?? device;
  const name = basename(real);
  let dir = sys.realpath(`/sys/class/block/${name}`);
  if (!dir) return name.startsWith('nvme') ? 'nvme' : 'unknown';
  if (sys.exists(join(dir, 'partition'))) dir = dirname(dir);
  const disk = basename(dir);
  // Virtual machine disks (virtio, Xen) say "rotational" whatever is behind them: only a speed test tells.
  if (/^(vd|xvd)[a-z]/.test(disk)) return 'virtual';
  const rotational = sys.read(join(dir, 'queue', 'rotational'))?.trim();
  if (rotational === '1') return 'hdd';
  if (rotational === '0') return disk.startsWith('nvme') ? 'nvme' : 'ssd';
  return disk.startsWith('nvme') ? 'nvme' : 'unknown';
}

export const KIND_LABEL: Record<DriveKind, string> = { nvme: 'NVMe SSD', ssd: 'SSD', hdd: 'spinning disk (HDD)', virtual: 'virtual disk', network: 'network drive', unknown: 'disk' };

function canWrite(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** The data drives of this machine, one per device (the first mount point of each), biggest free space first. */
export function listDrives(options: { mounts?: string; sys?: SysReader; statfs?: (path: string) => { total_mb: number; free_mb: number } | null; writable?: (path: string) => boolean } = {}): Drive[] {
  const sys = options.sys ?? realSys;
  const mounts = parseMounts(options.mounts ?? sys.read('/proc/self/mounts') ?? '');
  const statfs =
    options.statfs ??
    ((path: string) => {
      try {
        const stats = statfsSync(path);
        return { total_mb: Math.floor((stats.blocks * stats.bsize) / 1048576), free_mb: Math.floor((stats.bavail * stats.bsize) / 1048576) };
      } catch {
        return null;
      }
    });
  const writable = options.writable ?? canWrite;
  const seen = new Set<string>();
  const drives: Drive[] = [];
  for (const entry of mounts) {
    if (!DATA_FS.has(entry.fstype) || SKIP_MOUNT.test(entry.mount)) continue;
    const key = entry.fstype === 'zfs' || entry.fstype === 'btrfs' ? `${entry.device}:${entry.mount}` : entry.device;
    if (seen.has(key)) continue;
    seen.add(key);
    const space = statfs(entry.mount);
    if (!space || space.total_mb < 1024) continue;
    drives.push({ mount: entry.mount, device: entry.device, fstype: entry.fstype, kind: driveKind(entry.device, entry.fstype, sys), ...space, writable: writable(entry.mount) });
  }
  return drives.sort((a, b) => b.free_mb - a.free_mb);
}

/** The drive a path is (or would be) on: the longest mount point that contains its nearest existing folder. */
export function driveOf(path: string, drives: Drive[], sys: SysReader = realSys): Drive | null {
  let probe = resolve(expandHome(path));
  while (!sys.exists(probe) && dirname(probe) !== probe) probe = dirname(probe);
  const real = sys.realpath(probe) ?? probe;
  let best: Drive | null = null;
  for (const drive of drives) {
    const inside = drive.mount === '/' || real === drive.mount || real.startsWith(`${drive.mount}/`);
    if (inside && (!best || drive.mount.length > best.mount.length)) best = drive;
  }
  return best;
}

/** The nearest folder of `path` that exists, and whether this user can create `path` there. */
export function creatable(path: string): { existing: string; ok: boolean } {
  let probe = resolve(expandHome(path));
  while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
  return { existing: probe, ok: canWrite(probe) };
}

export interface SpeedResult {
  write_mbps: number | null;
  read_mbps: number | null;
  /** True when the read could not bypass the page cache, so the figure is too high. */
  cached: boolean;
  error: string | null;
}

/** "268435456 bytes (268 MB, 256 MiB) copied, 1.2 s, 224 MB/s": bytes / seconds, in MB/s (10^6). */
export function parseDd(stderr: string): number | null {
  const match = /(\d+) bytes[^,]*(?:,[^,]*)?, ([\d.,]+) s/.exec(stderr);
  if (!match) return null;
  const bytes = Number(match[1]);
  const seconds = Number(match[2]!.replace(',', '.'));
  return seconds > 0 ? Math.round(bytes / seconds / 1e6) : null;
}

/**
 * Write a test file of `mb` MB into `dir`, read it back, delete it. Direct I/O where the file system allows it (so
 * the figures are the disk's, not the page cache's). About 5 seconds on an SSD, half a minute on a slow disk.
 */
export function measureSpeed(dir: string, mb = 256): SpeedResult {
  const file = join(dir, `.moonpie-speed-test-${process.pid}`);
  const dd = (args: string[]): { ok: boolean; stderr: string } => {
    const result = spawnSync('dd', args, { encoding: 'utf8', timeout: 120_000 });
    return { ok: result.status === 0, stderr: `${result.stderr ?? ''}${result.error ? String(result.error) : ''}` };
  };
  const count = String(Math.max(1, Math.round(mb / 4)));
  try {
    let write = dd(['if=/dev/zero', `of=${file}`, 'bs=4M', `count=${count}`, 'oflag=direct', 'conv=fsync']);
    if (!write.ok) write = dd(['if=/dev/zero', `of=${file}`, 'bs=4M', `count=${count}`, 'conv=fsync']);
    if (!write.ok) return { write_mbps: null, read_mbps: null, cached: false, error: write.stderr.trim().split('\n').pop() ?? 'dd failed' };
    let cached = false;
    let read = dd([`if=${file}`, 'of=/dev/null', 'bs=4M', 'iflag=direct']);
    if (!read.ok) {
      cached = true;
      read = dd([`if=${file}`, 'of=/dev/null', 'bs=4M']);
    }
    return { write_mbps: parseDd(write.stderr), read_mbps: read.ok ? parseDd(read.stderr) : null, cached, error: null };
  } finally {
    rmSync(file, { force: true });
  }
}

/** Below this read speed loading models is slow enough to notice (a 17 GB LLM takes more than two minutes). */
export const SLOW_READ_MBPS = 150;

/** How long reading `bytes` takes at `mbps`, in words. */
export function loadTime(bytes: number, mbps: number): string {
  const seconds = bytes / (mbps * 1e6);
  return seconds < 90 ? `${Math.max(1, Math.round(seconds))} s` : `${Math.round(seconds / 60)} min`;
}

/** A one-line judgement of a drive for model files. */
export function speedVerdict(kind: DriveKind, readMbps: number | null): { slow: boolean; text: string } {
  if (readMbps !== null) {
    const llm = 17e9;
    if (readMbps < SLOW_READ_MBPS) return { slow: true, text: `slow for models: ${readMbps} MB/s read, so the 17 GB LLM takes about ${loadTime(llm, readMbps)} to load` };
    return { slow: false, text: `${readMbps} MB/s read: the 17 GB LLM loads in about ${loadTime(llm, readMbps)}` };
  }
  if (kind === 'hdd') return { slow: true, text: 'a spinning disk: models load several times slower than from an SSD' };
  if (kind === 'network') return { slow: true, text: 'a network drive: models load only as fast as the network' };
  return { slow: false, text: kind === 'unknown' || kind === 'virtual' ? `${KIND_LABEL[kind]}, speed not measured` : `${KIND_LABEL[kind]}: fast enough for models` };
}

/** The suggested drive for models: the roomiest drive that is not slow, has `need_mb` free and this user can write. */
export function suggestDrive(drives: Drive[], needMb: number, current: Drive | null): Drive | null {
  const good = (drive: Drive): boolean => drive.kind !== 'hdd' && drive.kind !== 'network' && drive.free_mb >= needMb;
  if (current && good(current)) return current;
  return drives.find((drive) => good(drive) && drive.writable) ?? drives.find(good) ?? current;
}

/** Room for the planned downloads where the model files go. `need_bytes` counts the files of known size only. */
export interface StorageCheck {
  path: string;
  drive: Drive | null;
  free_mb: number | null;
  need_bytes: number;
  enough: boolean;
  warnings: string[];
}

/** Model downloads all land under the models folder (or the runtime beside it); 2 GB stays free for the rest. */
export function storageCheck(layout: { models: string; storage: string | null }, downloads: { size_bytes: number | null }[], drives: Drive[] = listDrives(), sys: SysReader = realSys): StorageCheck {
  const path = layout.storage ? join(layout.storage, 'models') : layout.models;
  const drive = driveOf(path, drives, sys);
  let free = drive?.free_mb ?? null;
  if (free === null) {
    let probe = resolve(path);
    while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
    try {
      const stats = statfsSync(probe);
      free = Math.floor((stats.bavail * stats.bsize) / 1048576);
    } catch {
      free = null;
    }
  }
  const need = downloads.reduce((sum, item) => sum + (item.size_bytes ?? 0), 0);
  const enough = free === null || need <= (free - 2048) * 1048576;
  const warnings: string[] = [];
  const gb = (bytes: number): string => `${Math.ceil(bytes / 1e9)} GB`;
  if (!enough) warnings.push(`model files: the downloads need at least ${gb(need)} but only ${gb((free ?? 0) * 1048576)} is free on the drive of ${path}. Choose another drive (storage.models_dir) or fewer models`);
  const verdict = drive ? speedVerdict(drive.kind, null) : null;
  if (drive && verdict?.slow && need > 0) warnings.push(`model files go to ${path}, on ${verdict.text}`);
  return { path, drive, free_mb: free, need_bytes: need, enough, warnings };
}
