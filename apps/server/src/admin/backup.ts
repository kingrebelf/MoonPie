import { createHash } from 'node:crypto';
import {
  closeSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, renameSync,
  rmSync, statfsSync, statSync, writeFileSync, type WriteStream,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { createGunzip, createGzip } from 'node:zlib';
import type { Paths } from '../config/paths.js';
import { validateConfig } from '../config/store.js';
import type { Database } from '../db/database.js';
import { ApiError } from '../http/errors.js';
import { backupMetricsDb } from '../monitor/metrics-db.js';
import { decryptWithKey, encryptWithKey } from '../util/crypto.js';
import { errorMessage, nowS, writeFileAtomic } from '../util/misc.js';
import { readTarStream, tarChunks, type TarSink, type TarSource } from '../util/tar.js';

const DB_ENTRY = 'db/moonpie.sqlite';
const METRICS_ENTRY = 'db/metrics.sqlite';
const CONFIG_ENTRY = 'config.json';
const KEY_ENTRY = 'secrets/master.key';
const MANIFEST_ENTRY = 'manifest.json';
/** Directories that go into a backup together when projects are asked for: workspaces, per-owner agent data, global skills. */
const PROJECT_TREES = ['projects', 'agents', 'skills'] as const;
const SQLITE_MAGIC = Buffer.from('SQLite format 3');
/** The voice library below `outputs/` (generators/voices.ts): cloned voices and blends, `<id>.wav` + `<id>.json`. */
export const VOICES_TREE = ['avatar', 'voices'] as const;
/**
 * Library folders below `outputs/` that hold one folder per job (`KIND_DIR` of generators/jobs.ts; a unit test keeps
 * the two equal). Starred results are archived from these, never from `outputs/incognito/`.
 */
export const MEDIA_DIRS = ['images', '3d', 'sound', 'music', 'video', 'avatar', 'voice', 'render'] as const;
const JOB_ID = /^[a-z0-9]{3}_[A-Za-z0-9]{8,40}$/;

export function restoreStagingFile(paths: Paths): string {
  return `${paths.dbFile}.restore`;
}
const stagedMetrics = (paths: Paths): string => `${paths.metricsDbFile}.restore`;
const stagedKey = (paths: Paths): string => `${join(paths.secrets, 'master.key')}.restore`;
const stagedConfig = (paths: Paths): string => `${paths.config}.restore`;
const stagedTree = (paths: Paths, tree: string): string => join(paths.home, `${tree}.restore`);
const stagedNote = (paths: Paths): string => join(paths.db, 'restore-pending.json');
/** Voice and starred-result files waiting to be added to `outputs/` (never replacing a file that exists). */
const stagedOutputs = (paths: Paths): string => join(paths.home, 'outputs.restore');

const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');
const liveConfigHash = (paths: Paths): string | null => (existsSync(paths.config) ? sha256(readFileSync(paths.config)) : null);

export interface BackupOptions {
  /**
   * Include `secrets/master.key`. Without it sealed values (TOTP secrets, MCP credentials) cannot be read on another
   * machine; with it the archive must be guarded like the key itself. Default false.
   */
  includeSecrets?: boolean;
  /** Include the monitor's samples and rollups (`db/metrics.sqlite`). Charts only; can be large. Default false. */
  includeMetrics?: boolean;
  /**
   * Include `projects/` (agent workspaces with their transcripts), `agents/` (per-owner memory and saved rules) and
   * `skills/`. Can be many gigabytes; regular files and directories only (links are left out). Default false.
   */
  includeProjects?: boolean;
  /** Include the voice library (`outputs/avatar/voices/`): cloned voices and blends. Default false. */
  includeVoices?: boolean;
  /** Include the folders of starred (favourite) studio results below `outputs/`. No other outputs. Default false. */
  includeFavourites?: boolean;
}

export interface BackupManifest {
  app: 'moonpie';
  version: string;
  schema_version: number;
  created_at: number;
  includes_secrets: boolean;
  includes_metrics: boolean;
  includes_projects: boolean;
  includes_voices: boolean;
  includes_favourites: boolean;
  /** Starred results whose folders are in the archive. */
  favourites: number;
}

/** Starred results of the library: their job id and their folder below `outputs/` (only folders that exist). */
export function favouriteFolders(paths: Paths, db: Database): { id: string; dir: string }[] {
  let rows: { id: string; kind: string }[] = [];
  try {
    rows = db.all<{ id: string; kind: string }>("SELECT id, kind FROM jobs WHERE json_extract(params, '$.meta.favorite') = 1 ORDER BY created_at");
  } catch {
    return [];
  }
  const byKind: Record<string, string> = { image: 'images', cutout: 'images', '3d': '3d', sound: 'sound', music: 'music', video: 'video', avatar: 'avatar', voice: 'voice' };
  const out: { id: string; dir: string }[] = [];
  for (const row of rows) {
    const dir = byKind[row.kind];
    if (!dir || !JOB_ID.test(row.id)) continue;
    const full = join(paths.outputs, dir, row.id);
    try {
      if (lstatSync(full).isDirectory()) out.push({ id: row.id, dir: `${dir}/${row.id}` });
    } catch {
      // Deleted by retention or by hand: nothing to archive.
    }
  }
  return out;
}

function* walkTree(root: string, prefix: string): Generator<TarSource> {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(root, entry.name);
    const name = `${prefix}/${entry.name}`;
    let stat;
    try {
      stat = lstatSync(path);
    } catch {
      continue;
    }
    // Links, sockets and devices are not archived: a link could point anywhere on the host.
    if (stat.isDirectory()) {
      yield { name, directory: true, mode: stat.mode & 0o777 };
      yield* walkTree(path, name);
    } else if (stat.isFile()) yield { name, file: path, size: stat.size, mode: stat.mode & 0o777 };
  }
}

/**
 * A gzip tar, produced as a stream: a consistent copy of the database (`VACUUM INTO`, safe while the server runs),
 * `config.json` and a manifest; on request the master key, the metrics database and the project trees. The
 * database copies are made before the stream starts; project files are read while it is sent, so a file an agent
 * is writing at that moment may be captured half-written (stop the agents first for an exact copy).
 */
export function createBackupStream(paths: Paths, db: Database, version: string, options: BackupOptions = {}): { stream: Readable; manifest: BackupManifest } {
  const scratch = mkdtempSync(join(tmpdir(), 'moonpie-backup-'));
  const cleanup = (): void => rmSync(scratch, { recursive: true, force: true });
  try {
    const manifest: BackupManifest = {
      app: 'moonpie',
      version,
      schema_version: db.schemaVersion(),
      created_at: nowS(),
      includes_secrets: options.includeSecrets === true,
      includes_metrics: options.includeMetrics === true && existsSync(paths.metricsDbFile),
      includes_projects: options.includeProjects === true,
      includes_voices: options.includeVoices === true,
      includes_favourites: options.includeFavourites === true,
      favourites: 0,
    };
    const favourites = manifest.includes_favourites ? favouriteFolders(paths, db) : [];
    manifest.favourites = favourites.length;
    const copy = join(scratch, 'moonpie.sqlite');
    db.backupTo(copy);
    const metricsCopy = join(scratch, 'metrics.sqlite');
    if (manifest.includes_metrics) backupMetricsDb(paths.metricsDbFile, metricsCopy);
    const keyFile = join(paths.secrets, 'master.key');
    function* sources(): Generator<TarSource> {
      yield { name: MANIFEST_ENTRY, data: Buffer.from(JSON.stringify(manifest, null, 2)) };
      yield { name: DB_ENTRY, file: copy, size: statSync(copy).size };
      if (existsSync(paths.config)) yield { name: CONFIG_ENTRY, data: readFileSync(paths.config) };
      if (manifest.includes_secrets && existsSync(keyFile)) yield { name: KEY_ENTRY, data: readFileSync(keyFile) };
      if (manifest.includes_metrics) yield { name: METRICS_ENTRY, file: metricsCopy, size: statSync(metricsCopy).size };
      if (manifest.includes_projects) for (const tree of PROJECT_TREES) yield* walkTree(join(paths.home, tree), tree);
      if (manifest.includes_voices) yield* walkTree(join(paths.outputs, ...VOICES_TREE), `outputs/${VOICES_TREE.join('/')}`);
      for (const favourite of favourites) yield* walkTree(join(paths.outputs, favourite.dir), `outputs/${favourite.dir}`);
    }
    const gzip = createGzip();
    const tar = Readable.from(tarChunks(sources(), (file) => createReadStream(file)));
    tar.once('error', (error) => gzip.destroy(error));
    gzip.once('close', cleanup);
    tar.pipe(gzip);
    return { stream: gzip, manifest };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** The archive in memory: for small backups (no projects) and tests. */
export async function createBackup(paths: Paths, db: Database, version: string, options: BackupOptions | boolean = {}): Promise<Buffer> {
  const { stream } = createBackupStream(paths, db, version, typeof options === 'boolean' ? { includeSecrets: options } : options);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

export interface RestoreOptions {
  /** Schema version this server understands; a backup from a newer server is refused. */
  schemaVersion: number;
  /**
   * `keep` (default): `config.json` stays as it is; the archive's copy is not applied. `replace`: it is staged and
   * replaces the live file at the next start, unless the live file was changed again in between (then the live file
   * wins and the staged copy is set aside).
   */
  config?: 'keep' | 'replace';
  /** Replace `projects/`, `agents/` and `skills/` with the archive's (when it has them). Default false. */
  projects?: boolean;
  /** Replace the metrics database with the archive's (when it has one). Default false. */
  metrics?: boolean;
  /** Add the archive's voice library files that are missing here; existing files are kept. Default false. */
  voices?: boolean;
  /** Add the archive's starred-result files that are missing here; existing files are kept. Default false. */
  favourites?: boolean;
}

export interface RestoreResult {
  /** What was staged; it takes effect at the next start. */
  restored: string[];
  /** What the archive holds but was left out, with the option that would include it. */
  skipped: string[];
}

interface PendingNote {
  staged_at: number;
  /** sha256 of the live `config.json` when the restore was staged; null when there was none. */
  config_sha256: string | null;
  restored: string[];
}

function discardStaging(paths: Paths): void {
  for (const file of [restoreStagingFile(paths), stagedMetrics(paths), stagedKey(paths), stagedConfig(paths), stagedNote(paths)]) rmSync(file, { force: true });
  for (const tree of PROJECT_TREES) rmSync(stagedTree(paths, tree), { recursive: true, force: true });
  rmSync(stagedOutputs(paths), { recursive: true, force: true });
}

/**
 * Which `outputs/` part an archive entry belongs to, or null when it may not be extracted: the voice library
 * (`outputs/avatar/voices/<file>`, flat) or a job folder of a library kind (`outputs/<kind dir>/<job id>/...`).
 */
function outputsPart(segments: string[]): 'voices' | 'favourites' | null {
  if (segments[0] !== 'outputs') return null;
  if (segments[1] === VOICES_TREE[0] && segments[2] === VOICES_TREE[1]) return segments.length <= 4 ? 'voices' : null;
  if ((MEDIA_DIRS as readonly string[]).includes(segments[1] ?? '') && JOB_ID.test(segments[2] ?? '')) return 'favourites';
  return null;
}

/** A path inside an archive that may be extracted: relative, no `..`, no empty or dot segments, no NUL or backslash. */
function safeRelative(name: string): string[] | null {
  if (!name || name.startsWith('/') || name.includes('\0') || name.includes('\\')) return null;
  const segments = name.replace(/\/+$/, '').split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null;
  return segments;
}

function fileSink(file: string, mode: number, onBytes: (n: number) => void): TarSink {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const out: WriteStream = createWriteStream(file, { mode });
  let failed: Error | null = null;
  out.on('error', (error) => (failed = error));
  return {
    write: (chunk) => {
      if (failed) throw failed;
      onBytes(chunk.length);
      if (!out.write(chunk)) return new Promise<void>((resolve) => out.once('drain', resolve));
      return undefined;
    },
    end: () =>
      new Promise<void>((resolve, reject) => {
        if (failed) return reject(failed);
        out.end(() => (failed ? reject(failed) : resolve()));
      }),
  };
}

/**
 * Validate an archive and stage what was asked for beside the live files. Nothing live is touched: the database,
 * the key, the config and the project trees are swapped in by `applyStagedRestore` at the next start, because a
 * live SQLite file cannot be replaced under an open connection (and a workspace not under a running agent).
 * A failed or refused archive leaves no staging behind. A new restore replaces an earlier staged one.
 */
export async function stageRestore(paths: Paths, archive: Buffer | AsyncIterable<Buffer>, options: RestoreOptions): Promise<RestoreResult> {
  const restored: string[] = [];
  const skipped = new Set<string>();
  const configLive = liveConfigHash(paths);
  discardStaging(paths);
  // Never fill the disk: an archive may expand to far more than its upload size.
  let budget = 0;
  try {
    const fs = statfsSync(paths.home);
    budget = Math.max(0, Number(fs.bavail) * Number(fs.bsize) - 512 * 1024 * 1024);
  } catch {
    budget = 16 * 1024 * 1024 * 1024;
  }
  const spend = (bytes: number): void => {
    budget -= bytes;
    if (budget < 0) throw new ApiError(413, 'payload_too_large', 'the archive does not fit on the disk of the data directory');
  };
  const small = new Map<string, Buffer[]>();
  const collect = (name: string, limit: number): TarSink => {
    const parts: Buffer[] = [];
    let size = 0;
    small.set(name, parts);
    return {
      write: (chunk) => {
        size += chunk.length;
        if (size > limit) throw new ApiError(400, 'invalid_request', `${name} in the archive is implausibly large`);
        parts.push(Buffer.from(chunk));
      },
      end: () => undefined,
    };
  };
  const seen = new Set<string>();
  const trees = new Set<string>();
  const outputs = new Set<'voices' | 'favourites'>();
  let first = true;

  try {
    const gunzip = createGunzip();
    const source = Buffer.isBuffer(archive) ? Readable.from([archive]) : Readable.from(archive);
    source.once('error', (error) => gunzip.destroy(error));
    source.pipe(gunzip);
    await readTarStream(gunzip as AsyncIterable<Buffer>, (entry) => {
      // The manifest comes first in every archive this server writes; anything else is not a backup.
      if (first && entry.name !== MANIFEST_ENTRY) throw new ApiError(400, 'invalid_request', 'not a Moon-Pie backup archive: manifest or database missing');
      first = false;
      if (seen.has(entry.name)) return null;
      seen.add(entry.name);
      if (entry.name === MANIFEST_ENTRY) return collect(MANIFEST_ENTRY, 1024 * 1024);
      if (entry.name === CONFIG_ENTRY) return collect(CONFIG_ENTRY, 16 * 1024 * 1024);
      if (entry.name === KEY_ENTRY) return collect(KEY_ENTRY, 1024);
      if (entry.name === DB_ENTRY && entry.type === 'file') return fileSink(restoreStagingFile(paths), 0o600, spend);
      if (entry.name === METRICS_ENTRY && entry.type === 'file') {
        if (!options.metrics) {
          skipped.add(`${METRICS_ENTRY} (metrics=1)`);
          return null;
        }
        return fileSink(stagedMetrics(paths), 0o600, spend);
      }
      const segments = safeRelative(entry.name);
      const part = segments ? outputsPart(segments) : null;
      if (segments && part) {
        if (!(part === 'voices' ? options.voices : options.favourites)) {
          skipped.add(part === 'voices' ? 'outputs/avatar/voices/ (voices=1)' : 'outputs/ starred results (favourites=1)');
          return null;
        }
        const target = join(stagedOutputs(paths), ...segments.slice(1));
        outputs.add(part);
        if (entry.type === 'directory') {
          mkdirSync(target, { recursive: true, mode: 0o700 });
          return null;
        }
        if (entry.type !== 'file' || segments.length < 4) return null;
        // Media files are data, never programs: no execute bits.
        return fileSink(target, (entry.mode & 0o666) | 0o600, spend);
      }
      const tree = segments?.[0];
      if (!segments || !tree || !(PROJECT_TREES as readonly string[]).includes(tree)) return null;
      if (!options.projects) {
        skipped.add(`${tree}/ (projects=1)`);
        return null;
      }
      const target = join(stagedTree(paths, tree), ...segments.slice(1));
      trees.add(tree);
      if (entry.type === 'directory') {
        mkdirSync(target, { recursive: true, mode: 0o700 });
        return null;
      }
      if (entry.type !== 'file' || segments.length < 2) return null;
      // Keep the permission bits (scripts stay executable); never setuid, setgid or sticky.
      return fileSink(target, (entry.mode & 0o777) | 0o600, spend);
    });

    const manifestData = small.get(MANIFEST_ENTRY);
    if (!manifestData || !existsSync(restoreStagingFile(paths))) throw new ApiError(400, 'invalid_request', 'not a Moon-Pie backup archive: manifest or database missing');
    let manifest: { app?: string; schema_version?: number };
    try {
      manifest = JSON.parse(Buffer.concat(manifestData).toString('utf8')) as { app?: string; schema_version?: number };
    } catch {
      throw new ApiError(400, 'invalid_request', 'not a Moon-Pie backup archive');
    }
    if (manifest.app !== 'moonpie') throw new ApiError(400, 'invalid_request', 'not a Moon-Pie backup archive');
    if ((manifest.schema_version ?? 0) > options.schemaVersion) {
      throw new ApiError(400, 'invalid_request', `the backup is from a newer server (schema ${manifest.schema_version}); upgrade before restoring`);
    }
    const sqliteHead = (file: string): boolean => {
      const head = Buffer.alloc(SQLITE_MAGIC.length);
      const fd = openSync(file, 'r');
      try {
        readSync(fd, head, 0, head.length, 0);
      } finally {
        closeSync(fd);
      }
      return head.equals(SQLITE_MAGIC);
    };
    if (!sqliteHead(restoreStagingFile(paths))) throw new ApiError(400, 'invalid_request', 'the database in the archive is not a SQLite file');
    restored.push(DB_ENTRY);
    if (existsSync(stagedMetrics(paths))) {
      if (!sqliteHead(stagedMetrics(paths))) throw new ApiError(400, 'invalid_request', 'the metrics database in the archive is not a SQLite file');
      restored.push(METRICS_ENTRY);
    }
    const key = small.get(KEY_ENTRY) ? Buffer.concat(small.get(KEY_ENTRY) as Buffer[]) : null;
    if (key && key.length === 32) {
      writeFileAtomic(stagedKey(paths), key, 0o600);
      restored.push(KEY_ENTRY);
    }
    const config = small.get(CONFIG_ENTRY) ? Buffer.concat(small.get(CONFIG_ENTRY) as Buffer[]) : null;
    if (config) {
      try {
        validateConfig(JSON.parse(config.toString('utf8')));
      } catch (error) {
        if (options.config === 'replace') throw new ApiError(400, 'invalid_request', `the config in the archive is not valid: ${errorMessage(error)}`);
      }
      if (options.config === 'replace') {
        writeFileAtomic(stagedConfig(paths), config, 0o640);
        restored.push(CONFIG_ENTRY);
      } else skipped.add(`${CONFIG_ENTRY} (config=replace)`);
    }
    for (const tree of PROJECT_TREES) if (trees.has(tree)) restored.push(`${tree}/`);
    if (outputs.has('voices')) restored.push('outputs/avatar/voices/ (missing files only)');
    if (outputs.has('favourites')) restored.push('outputs/ starred results (missing files only)');
    const note: PendingNote = { staged_at: nowS(), config_sha256: configLive, restored };
    writeFileAtomic(stagedNote(paths), JSON.stringify(note, null, 2), 0o600);
    return { restored, skipped: [...skipped] };
  } catch (error) {
    discardStaging(paths);
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, 'invalid_request', `not a Moon-Pie backup archive: ${errorMessage(error)}`);
  }
}

/** What a staged restore will replace at the next start, or null when none is waiting. */
export function pendingRestore(paths: Paths): { staged_at: number; restored: string[] } | null {
  if (!existsSync(restoreStagingFile(paths))) return null;
  try {
    const note = JSON.parse(readFileSync(stagedNote(paths), 'utf8')) as PendingNote;
    return { staged_at: note.staged_at, restored: note.restored };
  } catch {
    return { staged_at: 0, restored: [DB_ENTRY] };
  }
}

/** What the last applied restore replaced and left alone (`db/restore-applied.json`), or null. */
export function lastAppliedRestore(paths: Paths): (AppliedRestore & { applied_at: number }) | null {
  try {
    return JSON.parse(readFileSync(join(paths.db, 'restore-applied.json'), 'utf8')) as AppliedRestore & { applied_at: number };
  } catch {
    return null;
  }
}

/** Drop a staged restore before it is applied. Returns whether there was one. */
export function cancelStagedRestore(paths: Paths): boolean {
  const pending = pendingRestore(paths) !== null;
  discardStaging(paths);
  return pending;
}

export interface AppliedRestore {
  /** Live paths that were replaced. The previous ones are kept beside them as `*.before-restore-<time>`. */
  applied: string[];
  /** Staged items that were not applied, with the reason. */
  skipped: string[];
}

/** Files under `secrets/` whose content is sealed with the master key. */
export const SEALED_SECRET_FILES = ['smtp-password'] as const;

/** The plaintext of every sealed secret file that `key` opens (one it cannot open is left as it is). */
function openSealedFiles(paths: Paths, key: Buffer): { file: string; plaintext: string }[] {
  const out: { file: string; plaintext: string }[] = [];
  for (const name of SEALED_SECRET_FILES) {
    const file = join(paths.secrets, name);
    try {
      const sealed = readFileSync(file, 'utf8').trim();
      if (sealed) out.push({ file, plaintext: decryptWithKey(key, sealed) });
    } catch {
      // Missing, or sealed with another key already: nothing to carry over.
    }
  }
  return out;
}

/**
 * Move every file of `from` to the same place below `to` when nothing is there yet. A file, folder or link that
 * exists is never replaced, and links on the way are never followed (the part is counted as kept).
 */
function mergeMissing(from: string, to: string): { added: number; kept: number } {
  let added = 0;
  let kept = 0;
  const walk = (src: string, dst: string): void => {
    let entries;
    try {
      entries = readdirSync(src, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const s = join(src, entry.name);
      const d = join(dst, entry.name);
      let live: ReturnType<typeof lstatSync> | null = null;
      try {
        live = lstatSync(d);
      } catch {
        live = null;
      }
      if (entry.isDirectory()) {
        if (!live) mkdirSync(d, { recursive: true, mode: 0o700 });
        else if (!live.isDirectory()) {
          kept += 1;
          continue;
        }
        walk(s, d);
      } else if (entry.isFile()) {
        if (live) kept += 1;
        else {
          renameSync(s, d);
          added += 1;
        }
      }
    }
  };
  mkdirSync(to, { recursive: true });
  walk(from, to);
  return { added, kept };
}

/** Swap staged restore files into place. Runs at start, before the config or database is opened. */
export function applyStagedRestore(paths: Paths): AppliedRestore {
  const result: AppliedRestore = { applied: [], skipped: [] };
  if (!existsSync(restoreStagingFile(paths))) {
    // A config, key or tree is only ever staged together with a database: leftovers without one are stale.
    if (existsSync(stagedNote(paths)) || existsSync(stagedConfig(paths)) || existsSync(stagedKey(paths)) || existsSync(stagedOutputs(paths))) discardStaging(paths);
    return result;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let note: PendingNote | null = null;
  try {
    note = JSON.parse(readFileSync(stagedNote(paths), 'utf8')) as PendingNote;
  } catch {
    note = null;
  }
  const swap = (live: string, staged: string): void => {
    if (!existsSync(staged)) return;
    if (existsSync(live)) renameSync(live, `${live}.before-restore-${stamp}`);
    renameSync(staged, live);
    result.applied.push(live);
  };
  // WAL and SHM files belong to the database being replaced.
  for (const suffix of ['-wal', '-shm']) rmSync(`${paths.dbFile}${suffix}`, { force: true });
  swap(paths.dbFile, restoreStagingFile(paths));
  if (existsSync(stagedMetrics(paths))) for (const suffix of ['-wal', '-shm']) rmSync(`${paths.metricsDbFile}${suffix}`, { force: true });
  swap(paths.metricsDbFile, stagedMetrics(paths));
  const liveKeyFile = join(paths.secrets, 'master.key');
  // Files in secrets/ sealed with the master key stay with the live config (the SMTP password goes with the live
  // `settings.mail`): when the key is replaced they are opened with the old key and sealed again with the new one, or
  // they could never be read again.
  const resealed = existsSync(stagedKey(paths)) && existsSync(liveKeyFile) ? openSealedFiles(paths, readFileSync(liveKeyFile)) : [];
  swap(liveKeyFile, stagedKey(paths));
  if (resealed.length > 0) {
    const key = readFileSync(liveKeyFile);
    for (const { file, plaintext } of resealed) {
      try {
        writeFileSync(file, `${encryptWithKey(key, plaintext)}\n`, { mode: 0o600 });
        result.applied.push(`${file} (sealed again with the restored master key)`);
      } catch {
        result.skipped.push(`${file}: could not be sealed again with the restored master key; set it again`);
      }
    }
  }
  if (existsSync(stagedConfig(paths))) {
    // The config was changed after the restore was staged (the UI, the wizard, an editor): those edits are newer than
    // the decision to restore, so they stay. The archive's config is set aside, not lost.
    if (note && liveConfigHash(paths) !== note.config_sha256) {
      const aside = `${paths.config}.restore-skipped-${stamp}`;
      renameSync(stagedConfig(paths), aside);
      result.skipped.push(`${paths.config}: changed after the restore was staged; the live file was kept and the archive's copy is ${aside}`);
    } else swap(paths.config, stagedConfig(paths));
  }
  for (const tree of PROJECT_TREES) swap(join(paths.home, tree), stagedTree(paths, tree));
  if (existsSync(stagedOutputs(paths))) {
    const merged = mergeMissing(stagedOutputs(paths), paths.outputs);
    rmSync(stagedOutputs(paths), { recursive: true, force: true });
    result.applied.push(`${paths.outputs} (${merged.added} file${merged.added === 1 ? '' : 's'} added${merged.kept ? `, ${merged.kept} already there kept` : ''})`);
  }
  rmSync(stagedNote(paths), { force: true });
  try {
    // Written after the swap, so it lands beside the restored database and survives it.
    writeFileSync(join(paths.db, 'restore-applied.json'), JSON.stringify({ applied_at: nowS(), ...result }, null, 2), { mode: 0o600 });
  } catch {
    // A note for the operator only.
  }
  return result;
}
