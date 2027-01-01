/**
 * The folder scan of the Monitor's Storage section: walks file systems and adds up what fills them. Names and sizes
 * only (`lstat`); no file is ever opened.
 *
 * It is its own program because every step may wait for a disk. On the server's event loop, or in its four file-system
 * threads, a busy disk would hold up every request. Here one synchronous call waits at a time, at idle CPU and disk
 * priority, resting more than half of the time and longer still while the kernel reports programs waiting for I/O.
 *
 * Input: one JSON `ScanJob` as the first argument. Output: one JSON `ScanMessage` per line. This file imports
 * nothing of the server (types only), so it starts fast and runs alone.
 */
import { lstatSync, opendirSync, readFileSync, writeSync } from 'node:fs';
import { setPriority } from 'node:os';
import type { StorageKind, StorageNode, StorageUsage } from '@moonpie/shared';

export interface ScanTarget {
  mount: string;
  /** Space in use, the yardstick for "large enough to show". */
  used_bytes: number;
  /** Mount points inside it that hold something else. */
  skip: string[];
  /** One file system may span several device numbers (btrfs subvolumes). */
  cross_devices: boolean;
}

export interface ScanJob {
  targets: ScanTarget[];
  /** Moon-Pie's own folders and files, by real path. The innermost one wins. */
  areas: { label: string; path: string }[];
  /** Seconds for the whole job. */
  limit_s: number;
}

export type ScanMessage =
  | { type: 'progress'; mount: string; files: number }
  | { type: 'filesystem'; mount: string; usage: StorageUsage };

/** In the order of `STORAGE_KINDS` of `@moonpie/shared` (a test holds them together). */
export const KINDS: readonly StorageKind[] = ['models', 'images', 'video', 'audio', 'archives', 'data', 'code', 'other'];
const OTHER = KINDS.length - 1;

const EXTENSIONS: Partial<Record<StorageKind, string>> = {
  models: 'safetensors gguf ggml ninfer ckpt pt pth onnx tflite engine nemo',
  images: 'png jpg jpeg webp gif bmp tif tiff avif heic exr hdr tga dds psd kra svg ico ktx ktx2 raw cr2 nef blend glb gltf fbx obj stl ply usd usdz uasset',
  video: 'mp4 mkv webm mov avi m4v mpg mpeg wmv flv ts',
  audio: 'wav mp3 flac ogg opus m4a aac aiff mid midi',
  archives: 'zip tar gz tgz bz2 xz zst 7z rar lz4 iso img qcow2 vmdk vdi vhd vhdx deb rpm whl jar apk appimage msi dmg',
  data: 'db sqlite sqlite3 log jsonl csv tsv parquet arrow npy npz h5 hdf5 pkl feather lmdb mdb journal wal',
  code: 'js mjs cjs jsx tsx py pyc pyi c h cc cpp hpp cs rs go java class rb php lua sh html css scss json yaml yml toml xml md txt map so a o dll exe lib pdb node wasm',
};
const KIND_OF = new Map(Object.entries(EXTENSIONS).flatMap(([kind, list]) => list.split(' ').map((ext) => [ext, KINDS.indexOf(kind as StorageKind)] as const)));

/** Index into `KINDS`. Large `.bin` files are model weights far more often than anything else. */
export function kindIndex(name: string, bytes: number): number {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return OTHER;
  let ext = name.slice(dot + 1).toLowerCase();
  if (ext === 'ts') return bytes > 2_000_000 ? KINDS.indexOf('video') : KINDS.indexOf('code');
  if (ext === 'bin') return bytes > 50_000_000 ? 0 : OTHER;
  // `data.db-wal`, `libfoo.so.1`, `server.log.3`
  if (/^\d+$/.test(ext) || ext.includes('-')) ext = /\.(so|log|db|sqlite3?)[.-]/i.exec(name)?.[1]?.toLowerCase() ?? ext;
  return KIND_OF.get(ext) ?? OTHER;
}

interface Folder {
  name: string;
  parent: Folder | null;
  depth: number;
  bytes: number;
  files: number;
  kinds: Float64Array;
  children: Folder[];
  /** Files large enough to be shown on their own. */
  big: { name: string; bytes: number; kind: number }[];
}

const MAX_DEPTH = 7;
const MAX_CHILDREN = 16;
/** A folder or file smaller than this share of the space in use is not shown on its own. */
const MIN_SHARE = 0.002;
const LARGEST = 25;

const largestKind = (kinds: Float64Array): StorageKind => {
  let best = OTHER;
  for (let i = 0; i < kinds.length; i += 1) if ((kinds[i] as number) > (kinds[best] as number)) best = i;
  return KINDS[best] as StorageKind;
};

function toNode(folder: Folder, min: number): StorageNode {
  const children: StorageNode[] = [
    ...folder.children.filter((child) => child.bytes >= min).map((child) => toNode(child, min)),
    ...folder.big.filter((file) => file.bytes >= min).map((file) => ({ name: file.name, bytes: file.bytes, files: 1, kind: KINDS[file.kind] as StorageKind, file: true })),
  ]
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, MAX_CHILDREN);
  return { name: folder.name, bytes: folder.bytes, files: folder.files, kind: largestKind(folder.kinds), ...(children.length ? { children } : {}) };
}

export interface ScanHooks {
  /** Called between entries; sleeps when it is time to rest. */
  rest?: () => void;
  progress?: (files: number) => void;
  /** Epoch milliseconds after which the walk stops. */
  deadline?: number;
}

/** Walk one file system. Synchronous on purpose: see the top of the file. */
export function scanFilesystem(target: ScanTarget, areas: ScanJob['areas'], hooks: ScanHooks = {}): StorageUsage {
  const started = Date.now();
  const areaAt = new Map(areas.map((area) => [area.path, area.label]));
  const skip = new Set(target.skip);
  const min = Math.max(1, target.used_bytes * MIN_SHARE);
  const perArea = new Map<string, { bytes: number; files: number }>();
  const kinds = KINDS.map((kind) => ({ kind, bytes: 0, files: 0 }));
  const largest: NonNullable<StorageUsage['largest']> = [];
  /** Inodes with several names, counted the first time only. */
  const linked = new Set<string>();
  let folders = 0;
  let files = 0;
  let denied = 0;
  let complete = true;

  const folder = (name: string, parent: Folder | null): Folder => ({ name, parent, depth: parent ? parent.depth + 1 : 0, bytes: 0, files: 0, kinds: new Float64Array(KINDS.length), children: [], big: [] });
  const root = folder(target.mount, null);
  let device: number;
  try {
    device = lstatSync(target.mount).dev;
  } catch {
    return { scanned_at: started / 1000, duration_s: 0, complete: false, bytes: 0, files: 0, folders: 0, denied: 1, kinds, areas: [], tree: toNode(root, min), largest };
  }

  // The area the mount itself lies in: the innermost one that contains it.
  const rootArea = areas.filter((area) => target.mount === area.path || target.mount.startsWith(`${area.path}/`)).sort((a, b) => b.path.length - a.path.length)[0]?.label ?? null;
  // Depth first. Below MAX_DEPTH a folder adds to its ancestor; above it, one that turns out small is forgotten as soon
  // as it is finished (`close`), so memory does not grow with the number of folders.
  const stack: ({ path: string; into: Folder; area: string | null } | { close: Folder })[] = [{ path: target.mount, into: root, area: rootArea }];
  const close = (done: Folder): void => {
    if (done.bytes >= min) done.parent?.children.push(done);
  };
  const add = (into: Folder, kind: number, bytes: number, count: number): void => {
    for (let at: Folder | null = into; at; at = at.parent) {
      at.bytes += bytes;
      at.files += count;
      at.kinds[kind] = (at.kinds[kind] as number) + bytes;
    }
  };
  const addArea = (area: string | null, bytes: number, count: number): void => {
    if (!area) return;
    const entry = perArea.get(area) ?? { bytes: 0, files: 0 };
    entry.bytes += bytes;
    entry.files += count;
    perArea.set(area, entry);
  };

  walk: while (stack.length > 0) {
    const next = stack.pop() as (typeof stack)[number];
    if ('close' in next) {
      close(next.close);
      continue;
    }
    const { path, into, area } = next;
    let dir;
    try {
      dir = opendirSync(path);
    } catch {
      denied += 1;
      continue;
    }
    folders += 1;
    const prefix = path === '/' ? '/' : `${path}/`;
    try {
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        hooks.rest?.();
        if (hooks.deadline !== undefined && Date.now() > hooks.deadline) {
          complete = false;
          break walk;
        }
        const full = prefix + entry.name;
        let stat;
        try {
          stat = lstatSync(full);
        } catch {
          continue; // deleted since, or not ours to see
        }
        const bytes = stat.blocks * 512;
        if (stat.isDirectory()) {
          if (skip.has(full) || (!target.cross_devices && stat.dev !== device)) continue;
          const inside = areaAt.get(full) ?? area;
          let child = into;
          if (into.depth < MAX_DEPTH) {
            child = folder(entry.name, into);
            stack.push({ close: child });
          }
          add(child, OTHER, bytes, 0);
          (kinds[OTHER] as { bytes: number }).bytes += bytes;
          addArea(inside, bytes, 0);
          stack.push({ path: full, into: child, area: inside });
          continue;
        }
        if (stat.nlink > 1) {
          const key = `${stat.dev}:${stat.ino}`;
          if (linked.has(key)) continue;
          linked.add(key);
        }
        files += 1;
        const kind = stat.isFile() ? kindIndex(entry.name, bytes) : OTHER;
        add(into, kind, bytes, 1);
        const total = kinds[kind] as { bytes: number; files: number };
        total.bytes += bytes;
        total.files += 1;
        addArea(areaAt.get(full) ?? area, bytes, 1);
        if (bytes >= min && into.depth < MAX_DEPTH) into.big.push({ name: entry.name, bytes, kind });
        if (bytes > 0 && (largest.length < LARGEST || bytes > (largest[largest.length - 1] as { bytes: number }).bytes)) {
          const at = largest.findIndex((file) => file.bytes < bytes);
          largest.splice(at < 0 ? largest.length : at, 0, { path: full, bytes, modified_at: Math.round(stat.mtimeMs / 1000), kind: KINDS[kind] as StorageKind });
          if (largest.length > LARGEST) largest.pop();
        }
        if (files % 2000 === 0) hooks.progress?.(files);
      }
    } catch {
      denied += 1; // the folder could not be read to its end
    } finally {
      try {
        dir.closeSync();
      } catch {
        // already closed
      }
    }
  }
  // Stopped early: what was open is kept with what it has.
  for (let next = stack.pop(); next; next = stack.pop()) if ('close' in next) close(next.close);
  return {
    scanned_at: Date.now() / 1000,
    duration_s: Math.round((Date.now() - started) / 100) / 10,
    complete,
    bytes: root.bytes,
    files,
    folders,
    denied,
    kinds: kinds.filter((entry) => entry.bytes > 0 || entry.files > 0),
    areas: [...perArea.entries()].map(([label, value]) => ({ label, ...value })).filter((entry) => entry.bytes > 0).sort((a, b) => b.bytes - a.bytes),
    tree: toNode(root, min),
    largest,
  };
}

/** Share of the last 10 s in which some program waited for a disk (`/proc/pressure/io`), or 0 when the kernel does not say. */
function ioPressure(): number {
  try {
    return Number(/^some avg10=([\d.]+)/m.exec(readFileSync('/proc/pressure/io', 'latin1'))?.[1] ?? 0);
  } catch {
    return 0;
  }
}

/** Rest `rest_ms` after every `work_ms`; much longer while others wait for the disks. */
export function makeThrottle(sleep: (ms: number) => void, pressure: () => number = ioPressure, now: () => number = Date.now): () => void {
  const WORK_MS = 40;
  let since = now();
  let checked = -Infinity;
  let rest = 60;
  return () => {
    if (now() - since < WORK_MS) return;
    if (now() - checked > 3000) {
      checked = now();
      const waiting = pressure();
      rest = waiting > 25 ? 1000 : waiting > 8 ? 300 : 60;
    }
    sleep(rest);
    since = now();
  };
}

function main(): void {
  const job = JSON.parse(process.argv[2] as string) as ScanJob;
  try {
    setPriority(19);
  } catch {
    // Not allowed here: it still rests most of the time.
  }
  const parent = process.ppid;
  const cell = new Int32Array(new SharedArrayBuffer(4));
  const send = (message: ScanMessage): void => {
    const data = Buffer.from(`${JSON.stringify(message)}\n`);
    for (let at = 0; at < data.length; ) {
      try {
        at += writeSync(1, data, at);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') process.exit(1); // the server is gone
        Atomics.wait(cell, 0, 0, 20);
      }
    }
  };
  const throttle = makeThrottle((ms) => {
    if (process.ppid !== parent) process.exit(1);
    Atomics.wait(cell, 0, 0, ms);
  });
  const deadline = Date.now() + job.limit_s * 1000;
  let before = 0;
  for (const target of job.targets) {
    send({ type: 'progress', mount: target.mount, files: before });
    const usage = scanFilesystem(target, job.areas, { rest: throttle, deadline, progress: (files) => send({ type: 'progress', mount: target.mount, files: before + files }) });
    before += usage.files;
    send({ type: 'filesystem', mount: target.mount, usage });
  }
}

// Only the scan process gets this argument; importing the module runs nothing.
if (process.argv[3] === '--moonpie-storage-scan') main();
