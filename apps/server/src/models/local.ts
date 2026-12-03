import { closeSync, openSync, readSync, readdirSync, realpathSync, statSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { GgufMeta, LocalBrowse, LocalEntry } from '@moonpie/shared';
import { ApiError } from '../http/errors.js';
import { errorMessage } from '../util/misc.js';
import { GgufError, GgufNeedMore, parseGgufHeader, summarizeGguf, type GgufSummary } from './gguf.js';
import { metaOf } from './meta.js';
import { parseQuant, roleOf } from './quant.js';

/** Paths no root may be, or be inside of: system trees a model never lives in. */
const SYSTEM = ['/proc', '/sys', '/dev', '/boot', '/etc', '/run', '/root', '/var/lib', '/usr', '/bin', '/sbin', '/lib', '/lib64'];

export function isSystemPath(path: string): boolean {
  return path === '/' || SYSTEM.some((root) => path === root || path.startsWith(`${root}/`));
}

/** The roots the library may read: configured, or the models directory and `~/models`. Real paths, existing ones only. */
export function localRoots(configured: readonly string[], modelsDir: string, home = homedir()): { roots: string[]; refused: string[] } {
  const wanted = configured.length > 0 ? configured : [modelsDir, join(home, 'models')];
  const roots: string[] = [];
  const refused: string[] = [];
  for (const raw of wanted) {
    if (!isAbsolute(raw)) {
      refused.push(`${raw}: not an absolute path`);
      continue;
    }
    let real: string;
    try {
      real = realpathSync(raw);
      if (!statSync(real).isDirectory()) continue;
    } catch {
      continue;
    }
    if (isSystemPath(real)) {
      refused.push(`${raw}: a system directory`);
      continue;
    }
    if (!roots.includes(real)) roots.push(real);
  }
  return { roots, refused };
}

export function inside(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/**
 * Resolve a path a request names to a real path inside one of the roots, or throw 403/404. Symlinks are followed and
 * the target must stay inside a root; no part of the path below the root may be hidden (start with a dot).
 */
export function confine(raw: string, roots: readonly string[]): { real: string; root: string } {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096 || raw.includes('\0')) throw new ApiError(400, 'invalid_request', 'path: give an absolute path');
  if (!isAbsolute(raw)) throw new ApiError(400, 'invalid_request', 'path: give an absolute path');
  const normal = resolve(raw);
  let real: string;
  try {
    real = realpathSync(normal);
  } catch {
    throw new ApiError(404, 'not_found', `${raw} does not exist`);
  }
  const root = roots.find((candidate) => inside(real, candidate));
  if (!root) throw new ApiError(403, 'forbidden', `${raw} is outside the folders the model library may read (settings.models.local_roots)`);
  const below = relative(root, real);
  if (below.split(sep).some((part) => part.startsWith('.'))) throw new ApiError(403, 'forbidden', `${raw} is hidden`);
  return { real, root };
}

interface HeaderCacheEntry {
  key: string;
  summary: GgufSummary | null;
  complete: boolean;
  error: string | null;
}

/** Headers of local files, cached by path, size and modification time. */
export class LocalHeaders {
  private readonly cache = new Map<string, HeaderCacheEntry>();

  /** Read (or reuse) the header. `full` reads the whole metadata (the template too) and the tensor list. */
  read(file: string, stat: Stats, full = false): HeaderCacheEntry {
    const key = `${stat.size}:${stat.mtimeMs}:${full ? 'full' : 'head'}`;
    const hit = this.cache.get(file);
    if (hit && (hit.key === key || (!full && hit.key === `${stat.size}:${stat.mtimeMs}:full`))) return hit;
    let entry: HeaderCacheEntry;
    try {
      const fd = openSync(file, 'r');
      try {
        // The first 2 MiB hold every architecture key; a full read goes on until the template and the tensor list are in.
        const readPrefix = (bytes: number): Buffer => {
          const length = Math.min(bytes, stat.size);
          const buf = Buffer.alloc(length);
          let got = 0;
          while (got < length) {
            const n = readSync(fd, buf, got, length - got, got);
            if (n === 0) break;
            got += n;
          }
          return buf.subarray(0, got);
        };
        if (full) {
          let summary: GgufSummary | null = null;
          // Growing prefixes until the whole header is in (as readGgufHeaderWith does, synchronously).
          let size = 4 * 1024 * 1024;
          for (;;) {
            const buf = readPrefix(size);
            try {
              summary = summarizeGguf(parseGgufHeader(buf, { tensors: true }));
              break;
            } catch (error) {
              if (error instanceof GgufNeedMore && buf.length >= size && size < 64 * 1024 * 1024) {
                size = Math.min(64 * 1024 * 1024, Math.max(size * 2, error.needed + 1024 * 1024));
                continue;
              }
              if (error instanceof GgufNeedMore) throw new GgufError('the file ends inside its GGUF header');
              throw error;
            }
          }
          entry = { key, summary, complete: true, error: null };
        } else {
          const header = parseGgufHeader(readPrefix(2 * 1024 * 1024), { partial: true });
          entry = { key, summary: summarizeGguf(header), complete: header.complete, error: null };
        }
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      entry = { key, summary: null, complete: false, error: error instanceof GgufError ? error.message : `could not read it: ${errorMessage(error)}` };
    }
    if (this.cache.size > 2000) this.cache.clear();
    this.cache.set(file, entry);
    return entry;
  }

  meta(file: string, stat: Stats): { meta: GgufMeta | null; error: string | null } {
    const entry = this.read(file, stat);
    return { meta: entry.summary ? metaOf(entry.summary, entry.complete) : null, error: entry.error };
  }
}

const ENTRY_MAX = 500;

/** List one folder (or the roots themselves when `path` is empty). */
export function browse(path: string | undefined, roots: readonly string[], headers: LocalHeaders, registered: Map<string, string>): LocalBrowse {
  if (!path) {
    return {
      roots: [...roots],
      root: null,
      path: null,
      parent: null,
      entries: roots.map((root) => ({ name: root, path: root, type: 'dir', size: null, modified_at: null, link: false, role: null, quant: null, meta: null, error: null, registered_as: null })),
      truncated: false,
    };
  }
  const { real, root } = confine(path, roots);
  let stat: Stats;
  try {
    stat = statSync(real);
  } catch {
    throw new ApiError(404, 'not_found', `${path} does not exist`);
  }
  if (!stat.isDirectory()) throw new ApiError(400, 'invalid_request', `${path} is not a folder`);
  const entries: LocalEntry[] = [];
  let names: string[];
  try {
    names = readdirSync(real).sort((a, b) => a.localeCompare(b));
  } catch (error) {
    throw new ApiError(403, 'forbidden', `${path} cannot be read: ${errorMessage(error)}`);
  }
  let truncated = false;
  for (const name of names) {
    if (name.startsWith('.')) continue;
    if (entries.length >= ENTRY_MAX) {
      truncated = true;
      break;
    }
    const full = join(real, name);
    let target = full;
    let link = false;
    let entryStat: Stats;
    try {
      const lstat = statSync(full, { throwIfNoEntry: false });
      if (!lstat) continue;
      target = realpathSync(full);
      link = target !== full;
      if (link && !roots.some((r) => inside(target, r))) continue; // a link out of the roots is not shown
      entryStat = statSync(target);
    } catch {
      continue;
    }
    if (entryStat.isDirectory()) {
      entries.push({ name, path: full, type: 'dir', size: null, modified_at: entryStat.mtimeMs / 1000, link, role: null, quant: null, meta: null, error: null, registered_as: null });
    } else if (entryStat.isFile() && name.toLowerCase().endsWith('.gguf')) {
      const { meta, error } = headers.meta(target, entryStat);
      entries.push({
        name, path: full, type: 'gguf', size: entryStat.size, modified_at: entryStat.mtimeMs / 1000, link, role: roleOf(name), quant: parseQuant(name)?.label ?? null, meta, error,
        registered_as: registered.get(target) ?? registered.get(full) ?? null,
      });
    }
  }
  entries.sort((a, b) => (a.type === b.type ? 0 : a.type === 'dir' ? -1 : 1));
  const parentDir = dirname(real);
  return { roots: [...roots], root, path: real, parent: real === root ? null : parentDir, entries, truncated };
}

export interface ScanFile {
  path: string;
  real: string;
  size: number;
  stat: Stats;
}

/** Every `.gguf` under the roots: breadth first, at most `maxDepth` deep, `maxDirs` folders and `budgetMs` long. */
export function scanFiles(roots: readonly string[], options: { maxDepth?: number; maxDirs?: number; budgetMs?: number } = {}): { files: ScanFile[]; dirs: number; truncated: boolean } {
  const maxDepth = options.maxDepth ?? 6;
  const maxDirs = options.maxDirs ?? 3000;
  const deadline = Date.now() + (options.budgetMs ?? 8000);
  const files: ScanFile[] = [];
  const seenDirs = new Set<string>();
  const seenFiles = new Set<string>();
  const queue: { dir: string; depth: number }[] = roots.map((dir) => ({ dir, depth: 0 }));
  let truncated = false;
  while (queue.length > 0) {
    const next = queue.shift() as { dir: string; depth: number };
    if (seenDirs.has(next.dir)) continue;
    if (seenDirs.size >= maxDirs || Date.now() > deadline) {
      truncated = true;
      break;
    }
    seenDirs.add(next.dir);
    let names: string[];
    try {
      names = readdirSync(next.dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const full = join(next.dir, name);
      let real: string;
      let stat: Stats;
      try {
        real = realpathSync(full);
        if (!roots.some((root) => inside(real, root))) continue;
        stat = statSync(real);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        if (next.depth < maxDepth) queue.push({ dir: real, depth: next.depth + 1 });
      } else if (stat.isFile() && name.toLowerCase().endsWith('.gguf') && !seenFiles.has(real)) {
        seenFiles.add(real);
        files.push({ path: full, real, size: stat.size, stat });
      }
    }
  }
  return { files, dirs: seenDirs.size, truncated };
}

/** Name for a model file's group label: the file name without the split suffix and extension. */
export function stemOf(path: string): string {
  return basename(path).replace(/-\d{5}-of-\d{5}\.gguf$/i, '').replace(/\.gguf$/i, '');
}

