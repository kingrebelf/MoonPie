import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, isAbsolute } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import {
  AGE_FILE_MAGIC, BackupsConfigSchema, STORED_BACKUP_NAME,
  type BackupEstimate, type BackupManifestInfo, type BackupPartSize, type BackupRunInfo, type BackupsConfig, type StoredBackup, type StoredBackupList, type StoredBackupRequest,
} from '@moonpie/shared';
import { VOICES_TREE, createBackupStream, favouriteFolders, type BackupOptions } from '../admin/backup.js';
import type { AppContext } from '../context.js';
import { ApiError } from '../http/errors.js';
import { errorMessage, nowS, writeFileAtomic } from '../util/misc.js';
import { AgeEncryptStream } from '../util/age.js';
import { readTarStream } from '../util/tar.js';

/** Most entries one folder walk of the estimate counts before it stops and says the figure is partial. */
const WALK_LIMIT = 200_000;
/** A backup is not started with less free space than this on the disk of the backup folder. */
const MIN_FREE_BYTES = 512 * 1024 * 1024;
const TICK_MS = 60_000;

type Ctx = Pick<AppContext, 'paths' | 'db' | 'version' | 'log' | 'audit' | 'config'>;

interface ScheduleState {
  /** `schedule:hour:weekday` the schedule had when it was last seen; a change re-arms it. */
  armed_key: string | null;
  /** When the current timing was first seen: slots before it never fire (turning it on does not start a backup). */
  armed_at: number;
  /** The slot (unix seconds) of the last scheduled run, whether it worked or not. */
  last_slot: number;
  last: BackupRunInfo | null;
}

let warned: unknown = null;

/** The validated `config.backups` section; an invalid edit keeps the defaults (and is logged once). */
export function backupsConfig(ctx: Pick<AppContext, 'config' | 'log'>): BackupsConfig {
  const raw: unknown = (ctx.config.value as Record<string, unknown>).backups;
  const parsed = BackupsConfigSchema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  if (warned !== raw) {
    warned = raw;
    ctx.log.error({ issues: parsed.error.issues.slice(0, 5) }, 'config.backups is invalid; using the defaults');
  }
  return BackupsConfigSchema.parse({});
}

/**
 * The most recent scheduled moment at or before `nowMs` (server local time), in milliseconds, or null when the
 * schedule is off. Daily: today at `hour`, else yesterday. Weekly: the last `weekday` at `hour`.
 */
export function lastSlot(config: Pick<BackupsConfig, 'schedule' | 'hour' | 'weekday'>, nowMs: number): number | null {
  if (config.schedule === 'off') return null;
  const at = new Date(nowMs);
  at.setHours(config.hour, 0, 0, 0);
  if (at.getTime() > nowMs) at.setDate(at.getDate() - 1);
  if (config.schedule === 'weekly') {
    for (let i = 0; i < 7 && at.getDay() !== config.weekday; i++) at.setDate(at.getDate() - 1);
  }
  return at.getTime();
}

/** The first scheduled moment after `nowMs`, in milliseconds, or null when the schedule is off. */
export function nextSlot(config: Pick<BackupsConfig, 'schedule' | 'hour' | 'weekday'>, nowMs: number): number | null {
  const last = lastSlot(config, nowMs);
  if (last === null) return null;
  const next = new Date(last);
  next.setDate(next.getDate() + (config.schedule === 'weekly' ? 7 : 1));
  return next.getTime();
}

/** The archive manifest's public part, or null when `raw` is not a Moon-Pie manifest. */
function manifestInfo(raw: unknown): BackupManifestInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Partial<BackupManifestInfo> & { app?: string };
  if (m.app !== 'moonpie') return null;
  return {
    version: String(m.version ?? ''),
    schema_version: Number(m.schema_version ?? 0),
    created_at: Number(m.created_at ?? 0),
    includes_secrets: m.includes_secrets === true,
    includes_metrics: m.includes_metrics === true,
    includes_projects: m.includes_projects === true,
    includes_voices: m.includes_voices === true,
    includes_favourites: m.includes_favourites === true,
    favourites: Number(m.favourites ?? 0),
  };
}

function readSidecar(file: string): BackupManifestInfo | null {
  try {
    return manifestInfo(JSON.parse(readFileSync(manifestSidecar(file), 'utf8')));
  } catch {
    return null;
  }
}

/**
 * The encryption step for archives when `backups.encrypt_to` holds keys (age, X25519): the server has only the
 * public keys, so it cannot open what it wrote. Throws 400 naming a recipient that is not a valid key.
 */
export function backupEncryptor(recipients: readonly string[]): AgeEncryptStream {
  try {
    return new AgeEncryptStream(recipients);
  } catch (error) {
    throw new ApiError(400, 'invalid_request', `backups.encrypt_to: ${errorMessage(error)}`);
  }
}

/** Refuse an age-encrypted archive for a restore: the server never holds the key that opens it. */
export function refuseEncryptedArchive(head: Buffer): void {
  if (head.subarray(0, AGE_FILE_MAGIC.length).toString('latin1') === AGE_FILE_MAGIC) {
    throw new ApiError(400, 'invalid_request', 'this backup is encrypted (age): the server has only the public key and cannot open it. Decrypt it on your own computer first (age -d -i key.txt, or moonpie-server backup-decrypt), then restore the .tar.gz');
  }
}

const empty = (): BackupPartSize => ({ bytes: 0, files: 0 });

/** Is this stored backup encrypted (`backups.encrypt_to`)? */
export const isEncryptedBackup = (name: string): boolean => name.endsWith('.age');
/** The manifest kept beside an encrypted archive, whose own manifest the server cannot read. */
export const manifestSidecar = (file: string): string => `${file}.manifest.json`;

/** Folders of the data directory a backup archives: the backup folder may not be one of them or inside one. */
const ARCHIVED_TREES = ['projects', 'agents', 'skills', 'outputs', 'db', 'secrets'] as const;

/** Why `dir` cannot be the backup folder of the data directory `home` (it would copy itself), or null when it can. */
export function backupDirProblem(home: string, dir: string): string | null {
  const target = resolve(dir);
  for (const archived of ARCHIVED_TREES.map((tree) => join(home, tree))) {
    const rel = relative(archived, target);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return `may not be inside ${archived}: choose a folder of its own`;
  }
  return null;
}

/**
 * Backups kept on the server: written by the schedule (`backups.schedule`) or by hand, listed, downloaded, deleted
 * and restored from. Scheduled ones are pruned to `backups.keep`; ones made by hand never are.
 */
export class BackupService {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<StoredBackup> | null = null;
  private readonly manifests = new Map<string, { key: string; manifest: BackupManifestInfo | null }>();

  constructor(
    private readonly ctx: Ctx,
    private readonly config: () => BackupsConfig = () => backupsConfig(ctx),
    private readonly clock: () => number = () => Date.now(),
  ) {}

  /** Absolute folder of the stored backups. Never one of the folders a backup archives (it would copy itself). */
  dir(): string {
    const configured = this.config().dir;
    const dir = configured ? resolve(configured) : join(this.ctx.paths.home, 'backups');
    const problem = backupDirProblem(this.ctx.paths.home, dir);
    if (problem) throw new ApiError(400, 'invalid_request', `backups.dir ${problem}`);
    return dir;
  }

  /** Remove `.partial` files a backup cut short by a crash or a stop left behind (they are never listed). */
  cleanPartials(): void {
    let dir: string;
    try {
      dir = this.dir();
    } catch {
      return;
    }
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith('.partial') || !STORED_BACKUP_NAME.test(name.slice(0, -'.partial'.length))) continue;
      try {
        if (lstatSync(join(dir, name)).isFile()) rmSync(join(dir, name), { force: true });
      } catch {
        // Gone meanwhile.
      }
    }
  }

  /** The path of a stored backup, by its file name; 404 when the name is not one or the file is gone. */
  file(name: string): string {
    if (!STORED_BACKUP_NAME.test(name)) throw new ApiError(404, 'not_found', 'no such backup');
    const file = join(this.dir(), name);
    try {
      if (lstatSync(file).isFile()) return file;
    } catch {
      // Gone.
    }
    throw new ApiError(404, 'not_found', 'no such backup');
  }

  private statePath(): string {
    return join(this.ctx.paths.state, 'backups.json');
  }

  private readState(): ScheduleState {
    try {
      const raw = JSON.parse(readFileSync(this.statePath(), 'utf8')) as Partial<ScheduleState>;
      return { armed_key: raw.armed_key ?? null, armed_at: raw.armed_at ?? 0, last_slot: raw.last_slot ?? 0, last: raw.last ?? null };
    } catch {
      return { armed_key: null, armed_at: 0, last_slot: 0, last: null };
    }
  }

  private writeState(state: ScheduleState): void {
    try {
      mkdirSync(this.ctx.paths.state, { recursive: true });
      writeFileAtomic(this.statePath(), JSON.stringify(state, null, 2), 0o600);
    } catch (error) {
      this.ctx.log.warn({ error: errorMessage(error) }, 'could not write the backup schedule state');
    }
  }

  /** What an archive's manifest says (cached by size and time), or null when it cannot be read. */
  async manifestOf(file: string): Promise<BackupManifestInfo | null> {
    const stat = statSync(file);
    const key = `${stat.size}:${stat.mtimeMs}`;
    const cached = this.manifests.get(file);
    if (cached?.key === key) return cached.manifest;
    let manifest: BackupManifestInfo | null = null;
    if (isEncryptedBackup(file)) {
      manifest = readSidecar(file);
      this.manifests.set(file, { key, manifest });
      return manifest;
    }
    const parts: Buffer[] = [];
    const STOP = new Error('stop');
    const source = createReadStream(file);
    const gunzip = createGunzip();
    source.once('error', (error) => gunzip.destroy(error));
    source.pipe(gunzip);
    try {
      let seen = 0;
      await readTarStream(gunzip as AsyncIterable<Buffer>, (entry) => {
        seen += 1;
        if (seen > 1 || entry.name !== 'manifest.json') throw STOP;
        return {
          write: (chunk) => {
            parts.push(Buffer.from(chunk));
            if (parts.reduce((n, p) => n + p.length, 0) > 1024 * 1024) throw STOP;
          },
          end: () => undefined,
        };
      });
    } catch {
      // STOP after the manifest, or a damaged file.
    } finally {
      source.destroy();
      gunzip.destroy();
    }
    try {
      manifest = manifestInfo(JSON.parse(Buffer.concat(parts).toString('utf8')));
    } catch {
      manifest = null;
    }
    this.manifests.set(file, { key, manifest });
    return manifest;
  }

  /** The stored backups, newest first. */
  async backups(): Promise<StoredBackup[]> {
    const dir = this.dir();
    let names: string[] = [];
    try {
      names = readdirSync(dir).filter((name) => STORED_BACKUP_NAME.test(name));
    } catch {
      return [];
    }
    const out: StoredBackup[] = [];
    for (const name of names) {
      const file = join(dir, name);
      let stat;
      try {
        stat = lstatSync(file);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      out.push({ name, bytes: stat.size, created_at: Math.floor(stat.mtimeMs / 1000), scheduled: name.includes('-scheduled'), manifest: await this.manifestOf(file), encrypted: isEncryptedBackup(name) });
    }
    // The stamp in the name sorts by time; the file time breaks ties.
    return out.sort((a, b) => b.name.localeCompare(a.name) || b.created_at - a.created_at);
  }

  private freeBytes(dir: string): number | null {
    let probe = dir;
    while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
    try {
      const fs = statfsSync(probe);
      return Number(fs.bavail) * Number(fs.bsize);
    } catch {
      return null;
    }
  }

  async list(): Promise<StoredBackupList> {
    const config = this.config();
    const dir = this.dir();
    const backups = await this.backups();
    const state = this.readState();
    const now = this.clock();
    const next = this.dueSlot(config, state, now) !== null ? now : nextSlot(config, now);
    return {
      dir,
      backups,
      total_bytes: backups.reduce((sum, backup) => sum + backup.bytes, 0),
      free_bytes: this.freeBytes(dir),
      schedule: { frequency: config.schedule, next_at: next === null ? null : Math.floor(next / 1000), keep: config.keep, running: this.running !== null, last: state.last },
    };
  }

  /** What each part of a backup would weigh, before it is made. */
  estimate(): BackupEstimate {
    let partial = false;
    const sizeOf = (file: string): BackupPartSize => {
      try {
        const stat = lstatSync(file);
        return stat.isFile() ? { bytes: stat.size, files: 1 } : empty();
      } catch {
        return empty();
      }
    };
    const walk = (root: string, into: BackupPartSize = empty()): BackupPartSize => {
      const stack = [root];
      let seen = 0;
      while (stack.length) {
        const dir = stack.pop() as string;
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (++seen > WALK_LIMIT) {
            partial = true;
            return into;
          }
          const path = join(dir, entry.name);
          if (entry.isDirectory()) stack.push(path);
          else if (entry.isFile()) {
            try {
              into.bytes += lstatSync(path).size;
              into.files += 1;
            } catch {
              // Gone meanwhile.
            }
          }
        }
      }
      return into;
    };
    const { paths } = this.ctx;
    const database = sizeOf(paths.dbFile);
    const wal = sizeOf(`${paths.dbFile}-wal`);
    database.bytes += wal.bytes;
    const metrics = sizeOf(paths.metricsDbFile);
    const projects = empty();
    for (const tree of ['projects', 'agents', 'skills']) walk(join(paths.home, tree), projects);
    const voiceFiles = walk(join(paths.outputs, ...VOICES_TREE));
    let voices = 0;
    try {
      voices = readdirSync(join(paths.outputs, ...VOICES_TREE)).filter((name) => name.endsWith('.json')).length;
    } catch {
      voices = 0;
    }
    const folders = favouriteFolders(paths, this.ctx.db);
    const favourites = empty();
    for (const folder of folders) walk(join(paths.outputs, folder.dir), favourites);
    return {
      database,
      config: sizeOf(paths.config),
      metrics,
      projects,
      voices: { ...voiceFiles, voices },
      favourites: { ...favourites, results: folders.length },
      partial,
    };
  }

  /** The options a backup is written with: what was asked for, else the schedule's choice. */
  optionsFor(request: StoredBackupRequest = {}): BackupOptions {
    const config = this.config();
    return {
      includeSecrets: request.include_secrets ?? config.include_secrets,
      includeMetrics: request.include_metrics ?? config.include_metrics,
      includeProjects: request.include_projects ?? config.include_projects,
      includeVoices: request.include_voices ?? config.include_voices,
      includeFavourites: request.include_favourites ?? config.include_favourites,
    };
  }

  /** Is a backup being written now? */
  busy(): boolean {
    return this.running !== null;
  }

  /** Write one backup to the folder. One at a time: a second call while one runs is refused (409). */
  write(options: BackupOptions, scheduled: boolean): Promise<StoredBackup> {
    if (this.running) throw new ApiError(409, 'conflict', 'a backup is being written already; wait for it to finish');
    const run = this.writeNow(options, scheduled).finally(() => {
      this.running = null;
    });
    this.running = run;
    return run;
  }

  private async writeNow(options: BackupOptions, scheduled: boolean): Promise<StoredBackup> {
    const dir = this.dir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const free = this.freeBytes(dir);
    if (free !== null && free < MIN_FREE_BYTES) throw new ApiError(507, 'payload_too_large', `only ${Math.floor(free / 1024 / 1024)} MB are free on the disk of ${dir}; a backup needs at least 512 MB`);
    const stamp = new Date(this.clock()).toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const base = `moonpie-backup-${stamp}${scheduled ? '-scheduled' : ''}`;
    const recipients = this.config().encrypt_to;
    const ext = recipients.length > 0 ? '.tar.gz.age' : '.tar.gz';
    // A plain and an encrypted archive of the same second would share a stamp: either one taken means the next number.
    const taken = (stem: string): boolean => existsSync(join(dir, `${stem}.tar.gz`)) || existsSync(join(dir, `${stem}.tar.gz.age`));
    let stem = base;
    for (let n = 2; taken(stem); n++) stem = `${base}-${n}`;
    const name = `${stem}${ext}`;
    const file = join(dir, name);
    const partial = `${file}.partial`;
    try {
      // Before anything is written: a recipient that is not a valid key fails the backup with its reason.
      const encrypt = recipients.length > 0 ? backupEncryptor(recipients) : null;
      const { stream, manifest } = createBackupStream(this.ctx.paths, this.ctx.db, this.ctx.version, options);
      // 0600 like the CLI: the archive holds password and key hashes, and the master key when asked for.
      if (encrypt) await pipeline(stream, encrypt, createWriteStream(partial, { mode: 0o600, flags: 'wx' }));
      else await pipeline(stream, createWriteStream(partial, { mode: 0o600, flags: 'wx' }));
      // The manifest says only what the archive holds (no secret), so it is kept readable beside the encrypted file.
      if (encrypt) writeFileSync(manifestSidecar(file), JSON.stringify(manifest), { mode: 0o600 });
      renameSync(partial, file);
    } catch (error) {
      rmSync(partial, { force: true });
      rmSync(manifestSidecar(file), { force: true });
      throw error;
    }
    const stat = statSync(file);
    return { name, bytes: stat.size, created_at: Math.floor(stat.mtimeMs / 1000), scheduled, manifest: await this.manifestOf(file), encrypted: isEncryptedBackup(name) };
  }

  /** Delete a stored backup. */
  remove(name: string): void {
    const file = this.file(name);
    rmSync(file, { force: true });
    rmSync(manifestSidecar(file), { force: true });
    this.manifests.delete(file);
  }

  /** Scheduled backups beyond `keep`, oldest first, are deleted. Backups made by hand are never touched. */
  async prune(): Promise<string[]> {
    const keep = this.config().keep;
    const scheduled = (await this.backups()).filter((backup) => backup.scheduled);
    const removed: string[] = [];
    for (const backup of scheduled.slice(keep)) {
      try {
        this.remove(backup.name);
        removed.push(backup.name);
      } catch (error) {
        this.ctx.log.warn({ backup: backup.name, error: errorMessage(error) }, 'could not delete an old scheduled backup');
      }
    }
    return removed;
  }

  /** The slot a scheduled backup is due for now, or null. A change of timing re-arms the schedule without firing. */
  private dueSlot(config: BackupsConfig, state: ScheduleState, nowMs: number): number | null {
    const slot = lastSlot(config, nowMs);
    if (slot === null) return null;
    const key = `${config.schedule}:${config.hour}:${config.weekday}`;
    if (state.armed_key !== key) return null;
    const s = Math.floor(slot / 1000);
    return s > state.last_slot && s > state.armed_at ? s : null;
  }

  /** One scheduler step: arm a new timing, or write the due backup. Exposed for tests. */
  async tick(): Promise<StoredBackup | null> {
    const config = this.config();
    const state = this.readState();
    const now = this.clock();
    if (config.schedule === 'off') return null;
    const key = `${config.schedule}:${config.hour}:${config.weekday}`;
    if (state.armed_key !== key) {
      this.writeState({ ...state, armed_key: key, armed_at: Math.floor(now / 1000) });
      return null;
    }
    const slot = this.dueSlot(config, state, now);
    if (slot === null || this.running) return null;
    let dir: string;
    try {
      dir = this.dir();
    } catch (error) {
      this.record(state, slot, { at: nowS(), ok: false, name: null, error: errorMessage(error), scheduled: true });
      return null;
    }
    try {
      const backup = await this.write(this.optionsFor(), true);
      const removed = await this.prune();
      this.record(state, slot, { at: nowS(), ok: true, name: backup.name, error: null, scheduled: true });
      this.ctx.audit.record({
        action: 'system.backup_scheduled', actor: 'system', target: backup.name,
        detail: { bytes: backup.bytes, with_master_key: backup.manifest?.includes_secrets ?? false, with_voices: backup.manifest?.includes_voices ?? false, favourites: backup.manifest?.favourites ?? 0, pruned: removed },
      });
      this.ctx.log.info({ backup: backup.name, bytes: backup.bytes, dir, pruned: removed.length }, 'scheduled backup written');
      return backup;
    } catch (error) {
      this.record(state, slot, { at: nowS(), ok: false, name: null, error: errorMessage(error), scheduled: true });
      this.ctx.audit.record({ action: 'system.backup_scheduled', actor: 'system', ok: false, detail: { error: errorMessage(error) } });
      this.ctx.log.error({ error: errorMessage(error), dir }, 'the scheduled backup failed');
      return null;
    }
  }

  /** Note a run made by hand, so the page can show it. */
  noteManual(info: BackupRunInfo): void {
    const state = this.readState();
    this.writeState({ ...state, last: info });
  }

  private record(state: ScheduleState, slot: number, last: BackupRunInfo): void {
    this.writeState({ ...state, last_slot: slot, last });
  }

  start(): void {
    if (this.timer) return;
    this.cleanPartials();
    const step = (): void => {
      this.tick().catch((error: unknown) => this.ctx.log.error({ error: errorMessage(error) }, 'backup scheduler step failed'));
    };
    this.timer = setInterval(step, TICK_MS);
    this.timer.unref();
    step();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // Let a backup being written finish its file (or clean up its partial file) before the database closes.
    await this.running?.catch(() => undefined);
  }
}
