import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { delimiter, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Config } from '@moonpie/shared';
import { restoreStagingFile } from './admin/backup.js';
import { HOME_FORBIDDEN_BITS, pathsFor, privateDirs, resolveHome } from './config/paths.js';
import { ConfigError, validateConfig } from './config/store.js';
import { MIGRATIONS } from './db/migrations.js';
import { workerFindings, type DoctorWorkersMode } from './install-health/doctor.js';
import { errorMessage } from './util/misc.js';

export type FindingLevel = 'ok' | 'warn' | 'fail';

export interface Finding {
  level: FindingLevel;
  what: string;
  detail: string;
}

export interface DoctorReport {
  home: string;
  findings: Finding[];
  /** The data directory holds a database (false on a home that was never started). */
  initialised: boolean;
  /**
   * 0: nothing is wrong (warnings allowed). 1: at least one FAIL. 2: the data directory is not initialised yet
   * (nothing failed, but there is no database to inspect; `start`, `migrate` or `create-owner` creates it).
   */
  exitCode: 0 | 1 | 2;
}

export interface DoctorOptions {
  home?: string;
  /** Probe listener ports and external model upstreams (default true). Tests turn it off. */
  network?: boolean;
  /**
   * Model workers: `inspect` (default) looks for each worker's Python, script and weight files; `self-check` also runs
   * every enabled worker's `--self-check` (CPU only, with a timeout); `off` skips them.
   */
  workers?: DoctorWorkersMode;
  /** Overrides `pool.workers_dir` (tests). */
  workersDir?: string;
}

function findBinary(name: string): string | null {
  const candidates = isAbsolute(name) || name.includes('/') ? [name] : (process.env.PATH ?? '').split(delimiter).map((dir) => join(dir, name));
  return (
    candidates.find((candidate) => {
      try {
        accessSync(candidate, constants.X_OK);
        return statSync(candidate).isFile();
      } catch {
        return false;
      }
    }) ?? null
  );
}

/** Whether something accepts connections there. A connect, not a bind: the doctor never takes a port, even briefly. */
function portInUse(host: string, port: number): Promise<boolean> {
  const target = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host;
  return new Promise((resolve) => {
    const socket = connect({ host: target, port });
    const done = (inUse: boolean): void => {
      socket.destroy();
      resolve(inUse);
    };
    socket.setTimeout(1000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

function modeOf(file: string): number | null {
  try {
    return statSync(file).mode & 0o777;
  } catch {
    return null;
  }
}

/**
 * Open a database without changing anything on disk. A database with no `-wal` file beside it is opened immutable,
 * so SQLite creates no `-shm` / `-wal`; one with a WAL (a running server) is opened read-only and shares its files.
 */
function openReadOnly(file: string): DatabaseSync {
  return existsSync(`${file}-wal`) ? new DatabaseSync(file, { readOnly: true }) : new DatabaseSync(`file:${encodeURI(file)}?immutable=1`, { readOnly: true });
}

/**
 * Inspect an installation and report. Read-only: it creates no directory, database, key or config file, applies no
 * migration and no staged restore, and binds no port. Safe to run beside a live server and on a home that does not
 * exist yet.
 */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const findings: Finding[] = [];
  const report = (level: FindingLevel | boolean, what: string, detail = ''): void => {
    findings.push({ level: level === true ? 'ok' : level === false ? 'fail' : level, what, detail });
  };
  const paths = pathsFor(resolveHome(options.home));
  const finish = (initialised: boolean): DoctorReport => {
    const failed = findings.some((finding) => finding.level === 'fail');
    return { home: paths.home, findings, initialised, exitCode: failed ? 1 : initialised ? 0 : 2 };
  };

  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  report(major > 22 || (major === 22 && minor >= 5), 'Node.js 22.5 or newer', process.version);

  if (!existsSync(paths.home)) {
    report('warn', 'data directory', `${paths.home} does not exist; it is created at first start (nothing was created now)`);
    return finish(false);
  }
  try {
    accessSync(paths.home, constants.R_OK | constants.W_OK | constants.X_OK);
    report(true, 'data directory', paths.home);
  } catch {
    report(false, 'data directory', `${paths.home} is not readable and writable by this user`);
  }
  // Group and other bits: the server tightens these at start (ensureLayout); a data directory that was opened up
  // since, or never started, is reported here. models/ is not checked: it may be shared with another OS user.
  const open: string[] = [];
  const homeMode = modeOf(paths.home);
  if (homeMode !== null && homeMode & HOME_FORBIDDEN_BITS) open.push(`${paths.home} (${homeMode.toString(8)})`);
  for (const dir of privateDirs(paths)) {
    const mode = modeOf(dir);
    if (mode !== null && mode & 0o077) open.push(`${dir} (${mode.toString(8)})`);
  }
  if (open.length) report('warn', 'data directory permissions', `other users can list or read ${open.join(', ')}; the server sets 0700 (the data directory: no read or write for others) at its next start`);
  else report(true, 'data directory permissions', 'private to this user');

  let config: Config | null = null;
  if (!existsSync(paths.config)) {
    report('warn', 'config.json', 'missing; defaults are used and the file is written at first start');
    config = validateConfig({});
  } else {
    try {
      config = validateConfig(JSON.parse(readFileSync(paths.config, 'utf8')));
      report(true, 'config.json is valid');
    } catch (error) {
      report(false, 'config.json', error instanceof ConfigError ? [error.message, ...error.issues].join('; ') : errorMessage(error));
    }
  }
  for (const staged of [restoreStagingFile(paths), `${paths.config}.restore`, `${join(paths.secrets, 'master.key')}.restore`]) {
    if (existsSync(staged)) report('warn', 'staged restore', `${staged} is waiting; it replaces the live file at the next start`);
  }

  // ---- secrets ----
  const keyFile = join(paths.secrets, 'master.key');
  const secretsMode = modeOf(paths.secrets);
  if (secretsMode === null) report('warn', 'secrets/', 'missing; created (0700) at first start');
  else report(secretsMode === 0o700, 'secrets/ is private', `mode ${secretsMode.toString(8)}`);
  const keyMode = modeOf(keyFile);
  const databaseExists = existsSync(paths.dbFile);
  if (keyMode === null) {
    if (databaseExists) report(false, 'secrets/master.key', 'missing although a database exists: values sealed with the old key (TOTP secrets, MCP credentials) cannot be read. Restore the key from a backup made with include_secrets');
    else report('warn', 'secrets/master.key', 'missing; created at first start');
  } else {
    report(keyMode === 0o600, 'secrets/master.key is private', `mode ${keyMode.toString(8)}`);
    try {
      const size = statSync(keyFile).size;
      if (size !== 32) report(false, 'secrets/master.key', `is ${size} bytes, expected 32`);
    } catch {
      // Reported by the mode check.
    }
  }

  // ---- database ----
  let initialised = false;
  if (!databaseExists) {
    report('warn', 'database', `${paths.dbFile} does not exist; it is created by start, migrate or create-owner`);
  } else {
    let db: DatabaseSync | null = null;
    try {
      db = openReadOnly(paths.dbFile);
      const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
      initialised = true;
      if (version > MIGRATIONS.length) report(false, 'database', `schema version ${version} is newer than this server understands (${MIGRATIONS.length}); upgrade the server`);
      else if (version < MIGRATIONS.length) report('warn', 'database', `schema version ${version} of ${MIGRATIONS.length}; the migration runs at the next start (or run migrate)`);
      else report(true, 'database', `schema version ${version}`);
      if (version >= 1) {
        const owners = (db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'owner' AND disabled = 0").get() as { n: number }).n;
        report(owners > 0 ? true : 'warn', 'owner account', owners > 0 ? 'present' : 'none yet: run create-owner or open the setup page');
        const setup = db.prepare("SELECT value FROM settings WHERE key = 'setup_complete'").get() as { value: string } | undefined;
        report(setup?.value === '1' ? true : 'warn', 'first-run setup', setup?.value === '1' ? 'complete' : 'not complete: /api/setup/* is open to whoever holds the setup token (secrets/setup-token)');
        // Keys made by keys stop when a key above them is disabled, expired or deleted: name the enabled ones that are
        // stopped that way, so nobody is surprised by their 401s (a deploy of that rule included).
        const keys = db.prepare('SELECT id, name, enabled, expires_at, created_by FROM api_keys').all() as { id: string; name: string; enabled: number; expires_at: number | null; created_by: string | null }[];
        const byId = new Map(keys.map((key) => [key.id, key]));
        const now = Date.now() / 1000;
        const standing = (createdBy: string | null, depth = 0): boolean => {
          if (!createdBy?.startsWith('key:')) return true;
          const parent = byId.get(createdBy.slice(4));
          if (!parent || depth > 16 || parent.enabled !== 1 || (parent.expires_at !== null && parent.expires_at <= now)) return false;
          return standing(parent.created_by, depth + 1);
        };
        const stopped = keys.filter((key) => key.enabled === 1 && (key.expires_at === null || key.expires_at > now) && !standing(key.created_by));
        if (stopped.length > 0) {
          report('warn', 'API keys stopped with their maker', `${stopped.length} enabled key(s) made by a key that is now disabled, expired or deleted get 401: ${stopped.slice(0, 5).map((key) => `${key.name} (${key.id})`).join(', ')}${stopped.length > 5 ? ', ...' : ''}. Make fresh keys for them, or delete them.`);
        }
      }
    } catch (error) {
      report(false, 'database', `${paths.dbFile} cannot be read: ${errorMessage(error)}`);
    } finally {
      db?.close();
    }
  }

  if (!config) return finish(initialised);

  // ---- listeners, UI, models, tunnel ----
  for (const listener of config.listeners) {
    const label = `listener ${listener.name} ${listener.host}:${listener.port} (${listener.profile})`;
    if (options.network === false) report(true, label, 'not probed');
    else {
      const inUse = await portInUse(listener.host, listener.port);
      report(inUse ? 'warn' : true, label, inUse ? 'in use (fine if the server is running)' : 'free');
    }
    if (listener.host === '0.0.0.0' || listener.host === '::') report('warn', `listener ${listener.name} is reachable from the network`, 'make sure a firewall is in front of it');
  }
  if (config.web.dir) report(existsSync(join(config.web.dir, 'index.html')), 'web UI directory', config.web.dir);
  else report('warn', 'web UI', 'web.dir is not set; the API works, no UI is served');
  if (config.models.llm.length === 0) report('warn', 'LLM models', 'none configured');
  for (const model of config.models.llm) {
    if (model.type === 'external') {
      if (options.network === false) continue;
      const healthy = await fetch(`${model.url.replace(/\/+$/, '')}/health`, { signal: AbortSignal.timeout(3000) }).then((res) => res.ok, () => false);
      report(healthy ? true : 'warn', `model ${model.id} (external ${model.url})`, healthy ? 'healthy' : 'not answering /health');
      continue;
    }
    if (model.type === 'lora') {
      const base = config.models.llm.find((entry) => entry.id === model.base);
      report(base?.type === 'llama-server', `model ${model.id}: LoRA base`, base?.type === 'llama-server' ? model.base : `${model.base} is not a managed model`);
      for (const adapter of model.adapters) report(existsSync(adapter.gguf), `model ${model.id}: adapter`, adapter.gguf);
      continue;
    }
    const binary = model.binary ?? config.settings.llm.binary;
    const found = findBinary(binary);
    report(found !== null, `model ${model.id}: llama-server binary`, found ?? `${binary} not found`);
    for (const [label, file] of [['gguf', model.gguf], ['mmproj', model.mmproj], ['draft model', model.draft?.model]] as const) {
      if (file) report(existsSync(file), `model ${model.id}: ${label}`, file);
    }
  }
  if (config.settings.tunnel.enabled) {
    report(findBinary(config.settings.tunnel.binary) !== null, 'cloudflared binary', config.settings.tunnel.binary);
    const configFile = config.settings.tunnel.config_file;
    // A locally managed tunnel runs from its config.yml (and the credentials file it names): no token is needed.
    if (configFile) report(existsSync(configFile), 'tunnel config file', configFile);
    else report(existsSync(join(paths.secrets, 'tunnel-token')), 'tunnel token', 'secrets/tunnel-token');
    if (options.network !== false) {
      const port = config.settings.tunnel.metrics_port;
      const inUse = await portInUse('127.0.0.1', port);
      report(inUse ? 'warn' : true, `tunnel metrics port 127.0.0.1:${port}`, inUse ? 'in use: fine if it is this server\'s cloudflared; another cloudflared (the old stack\'s) blocks ours, so set settings.tunnel.metrics_port' : 'free');
    }
  }
  // ---- model workers (src/install-health/) ----
  for (const finding of await workerFindings(config.pool, { home: paths.home, mode: options.workers ?? 'inspect', workersDir: options.workersDir })) {
    report(finding.level, finding.what, finding.detail);
  }
  return finish(initialised);
}

export function formatDoctorReport(report: DoctorReport): string {
  const tag: Record<FindingLevel, string> = { ok: ' ok ', warn: 'WARN', fail: 'FAIL' };
  const lines = report.findings.map((finding) => `${tag[finding.level]}  ${finding.what}${finding.detail ? `: ${finding.detail}` : ''}`);
  const failed = report.findings.filter((finding) => finding.level === 'fail').length;
  const warned = report.findings.filter((finding) => finding.level === 'warn').length;
  const summary =
    failed > 0 ? `${failed} problem(s) found` : !report.initialised ? 'not initialised yet: no database to inspect (exit code 2)' : warned > 0 ? `no problems found (${warned} warning(s))` : 'no problems found';
  return `${lines.join('\n')}\n\n${summary}\n`;
}
