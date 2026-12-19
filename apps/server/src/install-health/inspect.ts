/**
 * Install health of the model workers, without the server: what `doctor` and the `/api/pool/install-health` routes
 * share. Two levels:
 *
 *   - `inspectInstall`: looks at the disk only (the worker's Python, its entry script, the weight files and tools its
 *     manifest lists). Instant, starts nothing.
 *   - `runSelfCheck`: runs `<python> <entry> --self-check --allow-no-cuda` as a child process, CPU only
 *     (`CUDA_VISIBLE_DEVICES` empty), at low priority, with a timeout. The worker's self-check imports its libraries
 *     and checks its paths and tools; it never loads a model (workers/common/moonpie_worker/worker.py `run_self_check`).
 */
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import { setPriority } from 'node:os';
import { OPTIONAL_WORKERS, type InstallHealthCheck, type InstallHealthInstall, type InstallHealthRun, type InstallHealthWorker } from '@moonpie/shared';
import type { PoolConfig } from '../pool/config.js';
import { workerDef, workerPathRoots, type WorkerDef } from '../pool/registry.js';
import { minimalEnv } from '../supervisor/child.js';

/** Seconds a self-check may take (importing torch and friends from a slow disk can take a minute or two). */
export const SELF_CHECK_TIMEOUT_S = 240;
/** Lines of `missing` shown per worker before "and N more". */
const MISSING_SHOWN = 12;
/** Bytes of stdout kept (the JSON report is a few kB). */
const STDOUT_CAP = 1 << 20;
const STDERR_TAIL = 4000;

/** Worker ids of a workers directory: `<dir>` for `<dir>/manifest.json`, `<dir>-<variant>` for `<dir>/manifest.<variant>.json`. */
export function discoverWorkerIds(workersDir: string): string[] {
  const ids: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(workersDir).sort();
  } catch {
    return [];
  }
  for (const dir of entries) {
    const full = join(workersDir, dir);
    try {
      if (!statSync(full).isDirectory()) continue;
    } catch {
      continue;
    }
    if (existsSync(join(full, 'manifest.json'))) ids.push(dir);
    let files: string[] = [];
    try {
      files = readdirSync(full);
    } catch {
      // Unreadable: skipped.
    }
    for (const file of files.sort()) {
      const variant = /^manifest\.([a-z0-9]+)\.json$/.exec(file)?.[1];
      if (variant) ids.push(`${dir}-${variant}`);
    }
  }
  return ids;
}

/** An executable file: an absolute or relative path as is, a bare name looked up on PATH. */
export function findExecutable(name: string, path = process.env.PATH ?? ''): string | null {
  const candidates = isAbsolute(name) || name.includes('/') ? [name] : path.split(delimiter).filter(Boolean).map((dir) => join(dir, name));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Next.
    }
  }
  return null;
}

interface ManifestExtras {
  model_paths?: (string | { path?: string; required?: boolean; note?: string })[];
  downloads?: { size_bytes?: number | null }[];
  self_check?: { binaries?: string[] };
}

/** The paths a manifest lists, with `${ENV}` / `${REPO}` / `~` filled in as the worker would. */
function modelPaths(def: WorkerDef, repo: string): { path: string; required: boolean; note: string }[] {
  const extras = def.manifest as unknown as ManifestExtras;
  const env = def.manifest.python_env ?? '';
  const home = process.env.HOME ?? '';
  const expand = (value: string): string => value.replaceAll('${ENV}', env).replaceAll('${REPO}', repo).replace(/^~(?=\/|$)/, home);
  // A folder variable of the manifest (`spawn.env`, e.g. VIDEO_ANIMATE_SOURCE_DIR) that config.pool.models.<id>.spawn.env
  // points somewhere else moves the files below its default place with it, as the worker would read them.
  const moved: { from: string; to: string }[] = [];
  for (const [name, value] of Object.entries(def.manifest.spawn?.env ?? {})) {
    const from = expand(String(value)).replace(/\/+$/, '');
    const to = def.env[name]?.replace(/\/+$/, '');
    if (to && from.startsWith('/') && to !== from) moved.push({ from, to });
  }
  const place = (value: string): string => {
    const path = expand(value);
    const hit = moved.find(({ from }) => path === from || path.startsWith(`${from}/`));
    return hit ? hit.to + path.slice(hit.from.length) : path;
  };
  const out: { path: string; required: boolean; note: string }[] = [];
  for (const item of extras.model_paths ?? []) {
    if (typeof item === 'string') out.push({ path: place(item), required: true, note: '' });
    else if (item && typeof item.path === 'string') out.push({ path: place(item.path), required: item.required !== false, note: item.note ?? '' });
  }
  return out;
}

/** What is on disk for one worker. Reads only; starts nothing. */
export function inspectInstall(def: WorkerDef, repo: string): InstallHealthInstall {
  const missing: string[] = [];
  const python = def.cmd;
  const pythonFound = findExecutable(python) !== null;
  if (!pythonFound) missing.push(`Python environment: ${python} was not found (create the worker's environment; see its README)`);
  const entry = def.args[0] ?? '';
  const entryFound = entry !== '' && existsSync(entry);
  if (!entryFound) missing.push(`Worker script: ${entry || '(none)'} was not found`);
  if (def.cwd && !existsSync(def.cwd)) missing.push(`Working folder: ${def.cwd} does not exist`);

  const paths = modelPaths(def, repo);
  let requiredMissing = 0;
  let optionalMissing = 0;
  const optionalLines: string[] = [];
  for (const item of paths) {
    const unresolved = /\$\{[A-Z_]+\}/.test(item.path);
    if (!unresolved && existsSync(item.path)) continue;
    const what = `${basename(item.path)}${item.note ? ` (${item.note})` : ''}`;
    const where = unresolved ? `${item.path}: a path root is not set (pool.paths in config.json, or workers/paths.local.json)` : item.path;
    if (item.required) {
      requiredMissing += 1;
      missing.push(`Weight file: ${what} at ${where}`);
    } else {
      optionalMissing += 1;
      optionalLines.push(`Optional file: ${what} at ${where}`);
    }
  }
  for (const binary of (def.manifest as unknown as ManifestExtras).self_check?.binaries ?? []) {
    if (!findExecutable(binary)) missing.push(`Tool: ${binary} is not on PATH`);
  }
  missing.push(...optionalLines);
  const extra = missing.length - MISSING_SHOWN;
  const shown = extra > 0 ? [...missing.slice(0, MISSING_SHOWN), `and ${extra} more`] : missing;

  const sizes = ((def.manifest as unknown as ManifestExtras).downloads ?? []).map((d) => d?.size_bytes).filter((n): n is number => typeof n === 'number' && n > 0);
  return {
    python,
    python_found: pythonFound,
    entry_found: entryFound,
    required_paths: paths.filter((p) => p.required).length,
    required_paths_missing: requiredMissing,
    optional_paths_missing: optionalMissing,
    missing: shown,
    download_bytes: sizes.length ? sizes.reduce((a, b) => a + b, 0) : null,
    installed: pythonFound && entryFound && requiredMissing === 0,
  };
}

/** Pull the self-check JSON out of stdout: the whole output, or the last top-level `{ ... }` block of it. */
export function parseSelfCheckOutput(stdout: string): { ok: boolean; python: string | null; checks: InstallHealthCheck[] } | null {
  const text = stdout.trim();
  const attempts = [text];
  // A library may print to stdout before the report; the report is pretty-printed, so it starts with a `{` line.
  const starts: number[] = [];
  for (let i = text.indexOf('{'); i !== -1; i = text.indexOf('{', i + 1)) if (i === 0 || text[i - 1] === '\n') starts.push(i);
  for (const start of starts.reverse()) attempts.push(text.slice(start));
  for (const attempt of attempts) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(attempt);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { checks?: unknown }).checks)) continue;
    const report = parsed as { ok?: unknown; python?: unknown; checks: unknown[] };
    const checks: InstallHealthCheck[] = report.checks.filter((c): c is Record<string, unknown> => !!c && typeof c === 'object').map((c) => ({
      name: String(c.name ?? '?').slice(0, 300),
      ok: c.ok === true,
      required: c.required !== false,
      detail: String(c.detail ?? '').slice(0, 600),
    }));
    return { ok: report.ok === true, python: typeof report.python === 'string' ? report.python : null, checks };
  }
  return null;
}

export interface SelfCheckOptions {
  timeoutMs?: number;
  /** MOONPIE_HOME for the worker (it may read files below it). */
  home?: string;
  /** Lower the child's CPU priority (default true; off where setpriority is not allowed). */
  nice?: boolean;
  /** Aborting it kills the check's process group (the server is shutting down). */
  signal?: AbortSignal;
}

/** After the worker exits, how long a helper it left behind may keep its output pipes open before the group is killed. */
const EXIT_GRACE_MS = 2000;

/**
 * Run a worker's `--self-check`, CPU only. Never throws: every way it can go wrong is an `error` / `timeout` outcome.
 * The child gets the minimal server environment plus the worker's own (`def.env`), `CUDA_VISIBLE_DEVICES=""` so no
 * GPU is visible to it, and `--allow-no-cuda` so the missing GPU is reported but not fatal. No worker token is given.
 */
export function runSelfCheck(def: WorkerDef, options: SelfCheckOptions = {}): Promise<InstallHealthRun> {
  const timeoutMs = options.timeoutMs ?? SELF_CHECK_TIMEOUT_S * 1000;
  const startedAt = Date.now();
  const done = (partial: Partial<InstallHealthRun> & Pick<InstallHealthRun, 'outcome'>): InstallHealthRun => ({
    started_at: Math.floor(startedAt / 1000),
    duration_ms: Date.now() - startedAt,
    exit_code: null,
    python: null,
    checks: [],
    error: null,
    stderr_tail: '',
    ...partial,
  });
  if (options.signal?.aborted) return Promise.resolve(done({ outcome: 'error', error: 'stopped: the server is shutting down' }));
  if (!findExecutable(def.cmd)) return Promise.resolve(done({ outcome: 'error', error: `${def.cmd} was not found: the worker's Python environment is not installed` }));
  if (def.cwd && !existsSync(def.cwd)) return Promise.resolve(done({ outcome: 'error', error: `the working folder ${def.cwd} does not exist` }));

  return new Promise((resolve) => {
    const env = minimalEnv({
      ...def.env,
      ...(options.home ? { MOONPIE_HOME: options.home } : {}),
      CUDA_VISIBLE_DEVICES: '',
      HIP_VISIBLE_DEVICES: '',
      PYTHONUNBUFFERED: '1',
      PYTHONDONTWRITEBYTECODE: '1',
    });
    delete env.MOONPIE_WORKER_TOKEN;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(def.cmd, [...def.args, '--self-check', '--allow-no-cuda'], { cwd: def.cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve(done({ outcome: 'error', error: `could not start: ${error instanceof Error ? error.message : String(error)}` }));
      return;
    }
    if (options.nice !== false && child.pid) {
      try {
        setPriority(child.pid, 10);
      } catch {
        // Not allowed here: it runs at normal priority.
      }
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let finished = false;
    let exitTimer: NodeJS.Timeout | undefined;
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < STDOUT_CAP) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_TAIL * 2);
    });
    const killGroup = (): void => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutMs);
    const onAbort = (): void => {
      aborted = true;
      killGroup();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (code: number | null, error?: Error): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(exitTimer);
      options.signal?.removeEventListener('abort', onAbort);
      // A self-check may leave helpers behind (`os._exit` skips their cleanup): end the whole group.
      killGroup();
      const tail = stderr.slice(-STDERR_TAIL).trim();
      if (error) return resolve(done({ outcome: 'error', error: `could not start: ${error.message}`, stderr_tail: tail }));
      if (aborted) return resolve(done({ outcome: 'error', exit_code: code, error: 'stopped: the server is shutting down', stderr_tail: tail }));
      if (timedOut) return resolve(done({ outcome: 'timeout', exit_code: code, error: `no answer within ${Math.round(timeoutMs / 1000)} s: stopped`, stderr_tail: tail }));
      const report = parseSelfCheckOutput(stdout);
      if (!report) return resolve(done({ outcome: 'error', exit_code: code, error: `the worker printed no self-check report (exit code ${code ?? 'none'})`, stderr_tail: tail }));
      const outcome = code === 0 && report.ok ? 'pass' : 'fail';
      resolve(done({ outcome, exit_code: code, python: report.python, checks: report.checks, stderr_tail: tail }));
    };
    child.on('error', (error) => finish(null, error));
    // 'close' waits for the output pipes; a helper process left behind would hold them open until the timeout.
    child.on('exit', () => {
      exitTimer = setTimeout(killGroup, EXIT_GRACE_MS);
    });
    child.on('close', (code) => finish(code));
  });
}

/** Every worker of a workers directory, with how the pool would start it (or why its manifest cannot be read). */
export function describeWorkers(pool: PoolConfig, workersDir: string, options: { home?: string; env?: NodeJS.ProcessEnv } = {}): { id: string; def: WorkerDef | null; problem: string | null }[] {
  let roots: Record<string, string>;
  try {
    roots = workerPathRoots(pool, workersDir, options);
  } catch {
    roots = workerPathRoots(pool, join(workersDir, '.no-overlay'), options);
  }
  const ids = new Set([...discoverWorkerIds(workersDir), ...Object.keys(pool.models)]);
  return [...ids].map((id) => {
    try {
      return { id, def: workerDef(id, pool.models[id], workersDir, roots), problem: null };
    } catch (error) {
      return { id, def: null, problem: error instanceof Error ? error.message : String(error) };
    }
  });
}

/** The report row of one worker; `last` and `running` are filled in by the caller. */
export function workerRow(pool: PoolConfig, repo: string, item: { id: string; def: WorkerDef | null; problem: string | null }): InstallHealthWorker {
  const entry = pool.models[item.id];
  const optional = OPTIONAL_WORKERS[item.id];
  const install: InstallHealthInstall = item.def
    ? inspectInstall(item.def, repo)
    : { python: '', python_found: false, entry_found: false, required_paths: 0, required_paths_missing: 0, optional_paths_missing: 0, missing: [`Manifest: ${item.problem ?? 'unreadable'}`], download_bytes: null, installed: false };
  return {
    id: item.id,
    title: item.def?.manifest.title ?? optional?.label ?? item.id,
    kind: item.def?.manifest.kind ?? entry?.kind ?? 'unknown',
    optional: optional !== undefined,
    adds: optional?.adds ?? null,
    configured: entry !== undefined,
    enabled: entry?.enabled === true,
    install,
    running: false,
    last: null,
    problem: item.problem,
  };
}
