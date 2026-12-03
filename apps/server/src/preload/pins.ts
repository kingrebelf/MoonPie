import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

/**
 * Pinned copies: model files copied into a tmpfs directory (default `/dev/shm/moonpie-preload/`) that the model
 * loads from instead of the disk. `index.json` in the same directory maps each source file to its copy with the
 * source's size, modification time and inode at copy time and the sha256 taken while copying. A copy is used only
 * while all of that still matches; otherwise the disk path is used (fallback) and the copy is stale.
 */

export interface PinEntry {
  model: string;
  source: string;
  copy: string;
  size: number;
  mtime_ms: number;
  ino: number;
  sha256: string;
  copied_at: number;
}

interface IndexFile {
  version: 1;
  copies: Record<string, PinEntry>;
}

export class PinStore {
  private index: IndexFile = { version: 1, copies: {} };
  problem: string | null = null;

  constructor(readonly dir: string) {
    this.load();
  }

  private get indexFile(): string {
    return join(this.dir, 'index.json');
  }

  /** Create the directory (0700, ours, not a link). Returns a problem in words, or null. */
  ensureDir(): string | null {
    try {
      if (existsSync(this.dir)) {
        const stats = lstatSync(this.dir);
        if (stats.isSymbolicLink() || !stats.isDirectory()) return (this.problem = `${this.dir} is not a directory`);
        const uid = process.getuid?.();
        if (uid !== undefined && stats.uid !== uid) return (this.problem = `${this.dir} belongs to another user`);
        if ((stats.mode & 0o077) !== 0) chmodSync(this.dir, 0o700);
      } else {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      }
      this.problem = null;
      return null;
    } catch (error) {
      return (this.problem = `cannot use ${this.dir}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private load(): void {
    try {
      const parsed = JSON.parse(readFileSync(this.indexFile, 'utf8')) as IndexFile;
      if (parsed?.version === 1 && parsed.copies && typeof parsed.copies === 'object') this.index = parsed;
    } catch {
      this.index = { version: 1, copies: {} };
    }
  }

  private save(): void {
    if (this.ensureDir()) return;
    const tmp = `${this.indexFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.index, null, 1), { mode: 0o600 });
    renameSync(tmp, this.indexFile);
  }

  /** Where the copy of a source file goes: `<dir>/<model>/<hash>-<name>`. */
  copyPathFor(model: string, source: string): string {
    const safeModel = model.replace(/[^A-Za-z0-9._-]/g, '_');
    const tag = createHash('sha1').update(source).digest('hex').slice(0, 10);
    return join(this.dir, safeModel, `${tag}-${basename(source).replace(/[^A-Za-z0-9._-]/g, '_')}`);
  }

  prepareModelDir(model: string): string {
    const dir = join(this.dir, model.replace(/[^A-Za-z0-9._-]/g, '_'));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  entries(model?: string): PinEntry[] {
    return Object.values(this.index.copies).filter((entry) => model === undefined || entry.model === model);
  }

  entry(source: string): PinEntry | null {
    return this.index.copies[source] ?? null;
  }

  record(entry: PinEntry): void {
    this.index.copies[entry.source] = entry;
    this.save();
  }

  /** Why the copy of a source cannot be used, or null when it is current (size, mtime and inode of the source match, the copy is complete). */
  staleReason(entry: PinEntry): string | null {
    let copySize: number;
    try {
      copySize = statSync(entry.copy).size;
    } catch {
      return 'the copy is missing';
    }
    if (copySize !== entry.size) return 'the copy is incomplete';
    try {
      const source = statSync(entry.source);
      if (source.size !== entry.size || Math.round(source.mtimeMs) !== Math.round(entry.mtime_ms) || source.ino !== entry.ino) return 'the disk file changed since it was copied';
    } catch {
      return 'the disk file is gone';
    }
    return null;
  }

  /** The RAM copy to load instead of `source`, or null (use the disk path). Synchronous: called when a command line is built. */
  resolve(source: string): string | null {
    const entry = this.index.copies[source];
    if (!entry) return null;
    return this.staleReason(entry) === null ? entry.copy : null;
  }

  /** Remove one source's copy. */
  drop(source: string): number {
    const entry = this.index.copies[source];
    if (!entry) return 0;
    rmSync(entry.copy, { force: true });
    rmSync(`${entry.copy}.partial`, { force: true });
    delete this.index.copies[source];
    this.save();
    return entry.size;
  }

  /** Remove every copy of a model. Returns the bytes freed. */
  dropModel(model: string): number {
    let freed = 0;
    for (const entry of this.entries(model)) freed += this.drop(entry.source);
    try {
      rmSync(join(this.dir, model.replace(/[^A-Za-z0-9._-]/g, '_')), { recursive: true, force: true });
    } catch {
      // Already gone.
    }
    return freed;
  }

  pinnedBytes(model?: string): number {
    return this.entries(model).reduce((sum, entry) => sum + entry.size, 0);
  }

  /**
   * At start and after a config change: drop copies that are stale, or whose (model, source) is no longer wanted,
   * and every file in the directory the index does not know (partials of an interrupted copy, leftovers).
   * Returns what was removed, in words.
   */
  cleanup(wanted: (entry: PinEntry) => boolean, busy: ReadonlySet<string> = new Set()): string[] {
    const removed: string[] = [];
    for (const entry of this.entries()) {
      const stale = this.staleReason(entry);
      if (stale || !wanted(entry)) {
        this.drop(entry.source);
        removed.push(`${entry.model}: ${basename(entry.source)} (${stale ?? 'no longer pinned'})`);
      }
    }
    const known = new Set(this.entries().map((entry) => entry.copy));
    try {
      for (const sub of readdirSync(this.dir, { withFileTypes: true })) {
        const path = join(this.dir, sub.name);
        if (sub.isFile() && (sub.name === 'index.json')) continue;
        if (sub.isDirectory()) {
          for (const file of readdirSync(path)) {
            const full = join(path, file);
            if (!known.has(full) && !busy.has(full)) {
              rmSync(full, { recursive: true, force: true });
              removed.push(`stray file ${sub.name}/${file}`);
            }
          }
          if (readdirSync(path).length === 0) rmSync(path, { recursive: true, force: true });
        } else {
          rmSync(path, { recursive: true, force: true });
          removed.push(`stray file ${sub.name}`);
        }
      }
    } catch {
      // No directory yet.
    }
    return removed;
  }
}

/** The store the llama-server command line consults; set by the preload service while it runs. */
let active: PinStore | null = null;

export function setActivePinStore(store: PinStore | null): void {
  active = store;
}

/**
 * The path a model should load a file from: its pinned RAM copy when there is a current one, else the disk path
 * unchanged. Used by `buildLlamaCommand` for `-m`, `--mmproj` and the draft model.
 */
export function preloadedPath(source: string): string {
  if (!active) return source;
  try {
    return active.resolve(source) ?? source;
  } catch {
    return source;
  }
}
