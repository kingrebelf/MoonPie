import type { StorageDrive, StorageDriveType, StorageFilesystem } from '@moonpie/shared';
import type { ProcFs } from '../collectors/host.js';
import { round } from '../collectors/types.js';
import type { ScanTarget } from './scan-child.js';

/** One line of `/proc/self/mountinfo`. */
export interface MountInfo {
  /** `major:minor`. */
  dev: string;
  /** The folder of the file system that is mounted (not `/` for a bind mount or a btrfs subvolume). */
  root: string;
  mount: string;
  read_only: boolean;
  fs: string;
  device: string;
}

const unescape = (field: string): string => field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));

export function parseMountinfo(text: string): MountInfo[] {
  const out: MountInfo[] = [];
  for (const line of text.split('\n')) {
    const [left, right] = line.split(' - ');
    const a = left?.split(' ') ?? [];
    const b = right?.split(' ') ?? [];
    if (a.length < 6 || b.length < 2) continue;
    out.push({
      dev: a[2] as string,
      root: unescape(a[3] as string),
      mount: unescape(a[4] as string),
      read_only: (a[5] as string).split(',').includes('ro') || (b[2] ?? '').split(',').includes('ro'),
      fs: b[0] as string,
      device: unescape(b[1] as string),
    });
  }
  return out;
}

const NETWORK_FS = new Set(['nfs', 'nfs4', 'cifs', 'smb3', 'fuse.sshfs', 'fuse.rclone', 'ceph', 'glusterfs']);
/** File systems that keep files on a drive. Everything else (proc, tmpfs, squashfs of snaps ...) is not storage. */
const DATA_FS = new Set(['ext4', 'ext3', 'ext2', 'xfs', 'btrfs', 'zfs', 'f2fs', 'jfs', 'reiserfs', 'bcachefs', 'ntfs', 'ntfs3', 'fuseblk', 'exfat', 'vfat', '9p', 'virtiofs']);
export const isNetwork = (mount: Pick<MountInfo, 'fs'>): boolean => NETWORK_FS.has(mount.fs);
const SKIP_MOUNT = /^\/(boot|efi|snap|var\/snap|var\/lib\/docker|var\/lib\/containers|var\/lib\/kubelet)(\/|$)/;

/** The same for every mount of one file system. */
const fsKey = (entry: MountInfo): string => (entry.device.startsWith('/') || entry.fs === 'zfs' || NETWORK_FS.has(entry.fs) ? entry.device : entry.dev);

/**
 * The mount of every file system, each once. One that is mounted in several places (bind mounts, subvolumes, a service
 * sandbox) counts at `/`, else where all of it is mounted and not just one of its folders, else at its shortest mount
 * point. `/` counts whatever it is (an overlay inside a container).
 */
export function dataMounts(all: readonly MountInfo[]): MountInfo[] {
  const best = new Map<string, MountInfo>();
  const rank = (entry: MountInfo): number => (entry.mount === '/' ? 0 : entry.root === '/' ? 1 : 2);
  // A later line covers an earlier one at the same place.
  const visible = new Map(all.map((entry) => [entry.mount, entry]));
  for (const entry of visible.values()) {
    if (entry.mount !== '/' && ((!DATA_FS.has(entry.fs) && !NETWORK_FS.has(entry.fs)) || SKIP_MOUNT.test(entry.mount))) continue;
    const key = fsKey(entry);
    const known = best.get(key);
    if (!known || rank(entry) < rank(known) || (rank(entry) === rank(known) && entry.mount.length < known.mount.length)) best.set(key, entry);
  }
  return [...best.values()].sort((a, b) => a.mount.localeCompare(b.mount));
}

/** Where a scan meets a path: one inside a bind mount is found in the folder that is mounted there. */
export function scannedPath(path: string, all: readonly MountInfo[]): string {
  const under = (child: string, parent: string): boolean => child === parent || child.startsWith(parent === '/' ? '/' : `${parent}/`);
  const join = (base: string, rest: string): string => (rest === '' ? base : base === '/' ? rest : base + rest);
  const after = (child: string, parent: string): string => (parent === '/' ? (child === '/' ? '' : child) : child.slice(parent.length));
  const on = [...new Map(all.map((entry) => [entry.mount, entry])).values()].filter((entry) => under(path, entry.mount)).sort((a, b) => b.mount.length - a.mount.length)[0];
  const listed = on && dataMounts(all).find((entry) => fsKey(entry) === fsKey(on));
  if (!on || !listed || on.mount === listed.mount || !under(on.root, listed.root)) return path;
  return join(join(listed.mount, after(on.root, listed.root)), after(path, on.mount));
}

/**
 * Mount points below `of` a scan must not enter: other file systems, and folders of this one that it meets elsewhere
 * too. A folder mounted onto itself (how systemd opens the data directory to a sandboxed service) is not one of them.
 */
export function mountsToSkip(of: MountInfo, all: readonly MountInfo[]): string[] {
  const prefix = of.mount === '/' ? '/' : `${of.mount}/`;
  const visible = new Map(all.map((entry) => [entry.mount, entry]));
  return [...visible.values()]
    .filter((entry) => entry.mount !== of.mount && entry.mount.startsWith(prefix))
    .filter((entry) => {
      if (entry.device !== of.device) return true;
      if (of.fs === 'btrfs') return false;
      if (entry.dev !== of.dev) return true;
      const home = (of.root === '/' ? '/' : `${of.root}/`) + entry.mount.slice(prefix.length);
      return entry.root !== home;
    })
    .map((entry) => entry.mount);
}

// ---- drives ---------------------------------------------------------------------------------------------------

const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** Kernel name of the block device behind a mount, or null (network, ZFS, container overlay). */
export function blockName(mount: Pick<MountInfo, 'dev' | 'device'>, fs: ProcFs): string | null {
  for (const link of [`/sys/dev/block/${mount.dev}`, ...(mount.device.startsWith('/dev/') ? [mount.device] : [])]) {
    const name = baseName(fs.realpath(link));
    if (fs.read(`/sys/class/block/${name}/size`) !== null) return name;
  }
  return null;
}

/** Physical drives under a block device, and the software RAID on the way: sda2 is on sda, dm-0 on its slaves. */
export function drivesUnder(name: string, fs: ProcFs, depth = 0): { drives: string[]; raid: StorageFilesystem['raid'] } {
  const base = `/sys/class/block/${name}`;
  if (fs.read(`${base}/partition`) !== null) {
    const parent = fs.realpath(base).split('/').at(-2);
    return parent && depth < 8 ? drivesUnder(parent, fs, depth + 1) : { drives: [], raid: null };
  }
  const level = fs.read(`${base}/md/level`)?.trim();
  let raid: StorageFilesystem['raid'] = level ? { level, degraded: Number(fs.read(`${base}/md/degraded`) ?? 0) > 0 } : null;
  const slaves = fs.list(`${base}/slaves`);
  if (slaves.length === 0 || depth >= 8) return { drives: [name], raid };
  const drives = new Set<string>();
  for (const slave of slaves) {
    const under = drivesUnder(slave, fs, depth + 1);
    under.drives.forEach((drive) => drives.add(drive));
    raid ??= under.raid;
  }
  return { drives: [...drives].sort(), raid };
}

export function driveType(name: string, fs: ProcFs): StorageDriveType {
  // Disks of a virtual machine say "rotational" whatever is behind them.
  if (/^(vd|xvd)[a-z]/.test(name)) return 'virtual';
  const rotational = fs.read(`/sys/class/block/${name}/queue/rotational`)?.trim();
  if (rotational === '1') return 'hdd';
  if (name.startsWith('nvme')) return 'nvme';
  return rotational === '0' ? 'ssd' : 'unknown';
}

/** Cumulative counters of one block device. */
export interface IoCounters {
  read: number;
  written: number;
  /** Milliseconds with at least one request in flight. */
  busy_ms: number;
}

export function parseIoCounters(text: string): Map<string, IoCounters> {
  const out = new Map<string, IoCounters>();
  for (const line of text.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 13) continue;
    out.set(parts[2] as string, { read: Number(parts[5]) * 512, written: Number(parts[9]) * 512, busy_ms: Number(parts[12]) });
  }
  return out;
}

const NOT_A_DRIVE = /^(loop|ram|zram|dm-|md|sr|fd|nbd|zd|drbd)/;
/** Models a controller or hypervisor writes that say nothing. */
const clean = (text: string | null): string | null => text?.replace(/\s+/g, ' ').trim() || null;

function driveTemp(name: string, fs: ProcFs): number | null {
  for (const dir of [`/sys/class/block/${name}/device`, `/sys/class/block/${name}/device/hwmon`]) {
    for (const entry of fs.list(dir)) {
      if (!/^hwmon\d+$/.test(entry)) continue;
      const milli = Number(fs.read(`${dir}/${entry}/temp1_input`)?.trim());
      if (Number.isFinite(milli) && milli > 0) return round(milli / 1000, 1);
    }
  }
  return null;
}

export type DriveFacts = Omit<StorageDrive, 'busy_pct' | 'read_bps' | 'write_bps' | 'mounts'>;

export function listDrives(fs: ProcFs): DriveFacts[] {
  return fs
    .list('/sys/block')
    .filter((name) => !NOT_A_DRIVE.test(name))
    .map((name) => ({
      name,
      model: clean(fs.read(`/sys/class/block/${name}/device/model`)),
      type: driveType(name, fs),
      size_bytes: Number(fs.read(`/sys/class/block/${name}/size`)?.trim() ?? 0) * 512,
      removable: fs.read(`/sys/class/block/${name}/removable`)?.trim() === '1',
      temp_c: driveTemp(name, fs),
    }))
    .filter((drive) => drive.size_bytes > 0)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

/** File-system labels by kernel device name, from the links udev keeps. */
export function readLabels(fs: ProcFs): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of fs.list('/dev/disk/by-label')) {
    out.set(baseName(fs.realpath(`/dev/disk/by-label/${entry}`)), entry.replace(/\\x([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))));
  }
  return out;
}

export type FilesystemFacts = Omit<StorageFilesystem, 'holds' | 'trend' | 'usage'>;

/**
 * Every file system with its space. `statfs` on a network drive whose server is gone never returns, so those are only
 * asked when `askNetwork` says the monitor watches them anyway.
 */
export function listFilesystems(mounts: readonly MountInfo[], fs: ProcFs, askNetwork: (mount: string) => boolean): FilesystemFacts[] {
  const labels = readLabels(fs);
  const out: FilesystemFacts[] = [];
  for (const mount of dataMounts(mounts)) {
    const network = isNetwork(mount);
    if (network && !askNetwork(mount.mount)) continue;
    const stat = fs.statfs(mount.mount);
    if (!stat || stat.total <= 0) continue;
    const block = network ? null : blockName(mount, fs);
    const { drives, raid } = block ? drivesUnder(block, fs) : { drives: [], raid: null };
    const types = new Set(drives.map((drive) => driveType(drive, fs)));
    const used = stat.total - stat.free;
    // As `df` has it: the share of what an ordinary program could ever use.
    const usable = used + stat.available;
    const inodes = stat.files ?? 0;
    out.push({
      mount: mount.mount,
      device: mount.device,
      fs: mount.fs,
      label: (block && labels.get(block)) || null,
      read_only: mount.read_only,
      network,
      drives,
      type: network ? 'network' : types.size === 1 ? ([...types][0] as StorageDriveType) : 'unknown',
      raid,
      total_bytes: stat.total,
      used_bytes: used,
      free_bytes: stat.available,
      reserved_bytes: Math.max(0, stat.free - stat.available),
      used_pct: usable > 0 ? round((used / usable) * 100, 1) : 0,
      inodes: inodes > 0 ? { total: inodes, used: inodes - (stat.files_free ?? 0), used_pct: round(((inodes - (stat.files_free ?? 0)) / inodes) * 100, 1) } : null,
    });
  }
  return out;
}

export function scanTargets(mounts: readonly MountInfo[], filesystems: readonly FilesystemFacts[]): ScanTarget[] {
  const byMount = new Map(dataMounts(mounts).map((mount) => [mount.mount, mount]));
  return filesystems.flatMap((entry) => {
    const mount = byMount.get(entry.mount);
    if (!mount || entry.network) return [];
    return [{ mount: entry.mount, used_bytes: entry.used_bytes, skip: mountsToSkip(mount, mounts), cross_devices: mount.fs === 'btrfs' }];
  });
}
