import { execFile } from 'node:child_process';
import { readFileSync, readlinkSync, realpathSync, statSync, statfsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { CHILD_ENV } from '../monitor/exec.js';

/**
 * What the preloader reads from the system: /proc/meminfo, memory PSI, the disk a file is on, and how much of a file
 * is in the page cache. Every reader is read-only and returns null when the information is not there.
 */

export interface MemInfo {
  totalMb: number;
  availableMb: number;
  freeMb: number;
  /** Page cache (`Cached`, which includes shared memory) + `Buffers`. */
  cachedMb: number;
  /** Shared memory: tmpfs files and shared anonymous mappings. */
  shmemMb: number;
}

/** Parse /proc/meminfo text. */
export function parseMeminfo(text: string): MemInfo | null {
  const kb = (name: string): number | null => {
    const match = new RegExp(`^${name}:\\s+(\\d+)\\s+kB`, 'm').exec(text);
    return match ? Number(match[1]) : null;
  };
  const total = kb('MemTotal');
  const available = kb('MemAvailable');
  if (total === null || available === null) return null;
  const mb = (value: number | null): number => Math.floor((value ?? 0) / 1024);
  return { totalMb: mb(total), availableMb: mb(available), freeMb: mb(kb('MemFree')), cachedMb: mb((kb('Cached') ?? 0) + (kb('Buffers') ?? 0)), shmemMb: mb(kb('Shmem')) };
}

export function readMeminfo(file = '/proc/meminfo'): MemInfo | null {
  try {
    return parseMeminfo(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export interface Psi {
  some_avg10: number;
  full_avg10: number;
}

/** Parse /proc/pressure/memory (`some avg10=0.00 avg60=... total=...` / `full ...`). */
export function parsePsi(text: string): Psi | null {
  const avg = (kind: string): number | null => {
    const match = new RegExp(`^${kind}\\s+avg10=([0-9.]+)`, 'm').exec(text);
    return match ? Number(match[1]) : null;
  };
  const some = avg('some');
  if (some === null || Number.isNaN(some)) return null;
  return { some_avg10: some, full_avg10: avg('full') ?? 0 };
}

export function readPsi(file = '/proc/pressure/memory'): Psi | null {
  try {
    return parsePsi(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export interface Mount {
  mount: string;
  devId: string;
  fstype: string;
  source: string;
}

/** Parse /proc/self/mountinfo. Mount points have octal escapes (`\040` for a space). */
export function parseMountinfo(text: string): Mount[] {
  const mounts: Mount[] = [];
  const unescape = (value: string): string => value.replace(/\\([0-7]{3})/g, (_m, oct: string) => String.fromCharCode(parseInt(oct, 8)));
  for (const line of text.split('\n')) {
    const [left, right] = line.split(' - ');
    if (!left || !right) continue;
    const fields = left.split(' ');
    const [fstype, source] = right.split(' ');
    if (fields.length < 5 || !fstype) continue;
    mounts.push({ mount: unescape(fields[4] as string), devId: fields[2] as string, fstype, source: source ?? '' });
  }
  return mounts;
}

/** The mount a path is on: the longest mount point that is a prefix of it. */
export function mountOf(path: string, mounts: Mount[]): Mount | null {
  let best: Mount | null = null;
  for (const mount of mounts) {
    const prefix = mount.mount === '/' ? '/' : `${mount.mount}/`;
    if ((path === mount.mount || path.startsWith(prefix)) && (!best || mount.mount.length > best.mount.length)) best = mount;
  }
  return best;
}

export interface DiskInfo {
  /** Whole-disk name (`sda`), or the mount's source for a non-block filesystem. */
  device: string | null;
  mount: string | null;
  fstype: string | null;
  rotational: boolean | null;
}

const diskCache = new Map<string, { device: string | null; rotational: boolean | null }>();

/** The physical disk behind a `major:minor` (a partition resolves to its disk), from /sys. */
export function blockDisk(devId: string, sys = '/sys'): { device: string | null; rotational: boolean | null } {
  const cached = diskCache.get(`${sys}|${devId}`);
  if (cached) return cached;
  let result: { device: string | null; rotational: boolean | null } = { device: null, rotational: null };
  try {
    const target = readlinkSync(join(sys, 'dev/block', devId));
    let name = basename(target);
    // A partition: its directory sits inside the disk's.
    try {
      readFileSync(join(sys, 'dev/block', devId, 'partition'), 'utf8');
      name = basename(dirname(target));
    } catch {
      // A whole disk (or a device-mapper / md device).
    }
    let rotational: boolean | null = null;
    try {
      rotational = readFileSync(join(sys, 'block', name, 'queue/rotational'), 'utf8').trim() === '1';
    } catch {
      rotational = null;
    }
    result = { device: name, rotational };
  } catch {
    // Not a block device (tmpfs, network filesystems).
  }
  diskCache.set(`${sys}|${devId}`, result);
  return result;
}

let mountsCache: { at: number; mounts: Mount[] } | null = null;

export function readMounts(): Mount[] {
  if (mountsCache && Date.now() - mountsCache.at < 60_000) return mountsCache.mounts;
  let mounts: Mount[] = [];
  try {
    mounts = parseMountinfo(readFileSync('/proc/self/mountinfo', 'utf8'));
  } catch {
    mounts = [];
  }
  mountsCache = { at: Date.now(), mounts };
  return mounts;
}

/** Disk and mount of a file (symlinks resolved). */
export function diskOf(path: string, mounts = readMounts()): DiskInfo {
  let real = path;
  try {
    real = realpathSync(path);
  } catch {
    // Missing: use the path as given.
  }
  const mount = mountOf(real, mounts);
  if (!mount) return { device: null, mount: null, fstype: null, rotational: null };
  const disk = blockDisk(mount.devId);
  return { device: disk.device ?? (mount.source || null), mount: mount.mount, fstype: mount.fstype, rotational: disk.rotational };
}

const TMPFS_MAGIC = 0x01021994;
const RAMFS_MAGIC = 0x858458f6;

/** Is the directory on tmpfs or ramfs, and how much room is left there (MiB)? */
export function ramFs(dir: string): { ok: boolean; freeMb: number | null; sizeMb: number | null } {
  try {
    const stats = statfsSync(dir);
    const ok = stats.type === TMPFS_MAGIC || stats.type === RAMFS_MAGIC;
    return { ok, freeMb: Math.floor((Number(stats.bavail) * Number(stats.bsize)) / 2 ** 20), sizeMb: Math.floor((Number(stats.blocks) * Number(stats.bsize)) / 2 ** 20) };
  } catch {
    return { ok: false, freeMb: null, sizeMb: null };
  }
}

/** Bytes of each file in the page cache (`mincore`, through util-linux `fincore`; a Python fallback). Null when unknown. */
export type CacheProbe = (files: string[]) => Promise<Map<string, number | null>>;

function run(cmd: string, args: string[], timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 * 2 ** 20, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } }, (error, stdout) => {
      resolve(stdout && stdout.trim() ? stdout : error ? null : stdout);
    });
  });
}

const PY_MINCORE = `
import ctypes, json, mmap, os, sys
libc = ctypes.CDLL("libc.so.6", use_errno=True)
page = os.sysconf("SC_PAGE_SIZE")
out = {}
for path in sys.argv[1:]:
    try:
        size = os.stat(path).st_size
        if size == 0:
            out[path] = 0
            continue
        vec = (ctypes.c_ubyte * ((size + page - 1) // page))()
        with open(path, "rb") as fh:
            mm = mmap.mmap(fh.fileno(), size, access=mmap.ACCESS_COPY)
            anchor = ctypes.c_char.from_buffer(mm)
            try:
                ok = libc.mincore(ctypes.c_void_p(ctypes.addressof(anchor)), ctypes.c_size_t(size), vec) == 0
            finally:
                del anchor
                mm.close()
        out[path] = min(size, sum(1 for v in bytes(vec) if v & 1) * page) if ok else None
    except Exception:
        out[path] = None
print(json.dumps(out))
`;

export const fincoreProbe: CacheProbe = async (files) => {
  const result = new Map<string, number | null>();
  if (!files.length) return result;
  for (let i = 0; i < files.length; i += 64) {
    const batch = files.slice(i, i + 64);
    const out = await run('fincore', ['--json', '--bytes', '--output', 'RES,FILE', '--', ...batch], 30_000);
    let parsed = false;
    if (out) {
      try {
        const json = JSON.parse(out) as { fincore?: { res: number | string; file: string }[] };
        for (const row of json.fincore ?? []) result.set(row.file, Number(row.res));
        parsed = true;
      } catch {
        parsed = false;
      }
    }
    if (!parsed) {
      const py = await run('python3', ['-I', '-c', PY_MINCORE, ...batch], 60_000);
      try {
        const json = JSON.parse(py ?? '') as Record<string, number | null>;
        for (const [file, value] of Object.entries(json)) result.set(file, value);
      } catch {
        // Unknown.
      }
    }
    for (const file of batch) if (!result.has(file)) result.set(file, null);
  }
  return result;
};

/** Anonymous memory (`RssAnon`) of processes, MiB. Shared file pages (a mapped pinned copy) are not counted twice. */
export function processAnonMb(pids: Iterable<number>): number {
  let kb = 0;
  for (const pid of pids) {
    try {
      const match = /^RssAnon:\s+(\d+)\s+kB/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'));
      if (match) kb += Number(match[1]);
    } catch {
      // Gone.
    }
  }
  return Math.round(kb / 1024);
}

/** A file's identity (device and inode), so hard links of one file compare equal; null when it cannot be read. */
export function inodeOf(path: string): string | null {
  try {
    const stat = statSync(path);
    return `${stat.dev}:${stat.ino}`;
  } catch {
    return null;
  }
}

/**
 * Hand a file's page cache back to the kernel: GNU dd with `iflag=nocache count=0` advises POSIX_FADV_DONTNEED for
 * the whole file (Node has no fadvise). Only the cache: the file is not read or written. Pages a process has mapped
 * and uses stay.
 */
export function dropPageCache(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('dd', [`if=${path}`, 'iflag=nocache', 'count=0', 'status=none'], { timeout: 30_000, env: CHILD_ENV }, (error) => resolve(!error));
  });
}
