/**
 * The model-worker part of `moonpie-server doctor`. By default it only looks at the disk (instant, read-only); with
 * `--workers` it also runs each worker's `--self-check`, CPU only and with a timeout (inspect.ts).
 */
import { dirname } from 'node:path';
import type { InstallHealthRun } from '@moonpie/shared';
import { parsePoolConfig, type PoolConfig } from '../pool/config.js';
import { defaultWorkersDir } from '../pool/registry.js';
import { SELF_CHECK_TIMEOUT_S, describeWorkers, runSelfCheck, workerRow } from './inspect.js';

export type DoctorWorkersMode = 'off' | 'inspect' | 'self-check';

export interface WorkerFinding {
  level: 'ok' | 'warn' | 'fail';
  what: string;
  detail: string;
}

export interface WorkerDoctorOptions {
  home: string;
  mode: DoctorWorkersMode;
  /** Overrides `pool.workers_dir` (tests). */
  workersDir?: string;
  timeoutS?: number;
  env?: NodeJS.ProcessEnv;
}

function firstFailures(run: InstallHealthRun): string {
  if (run.outcome === 'timeout' || run.outcome === 'error') return run.error ?? run.outcome;
  const bad = run.checks.filter((check) => !check.ok && check.required);
  return bad.length ? bad.slice(0, 4).map((check) => `${check.name}: ${check.detail}`).join('; ') + (bad.length > 4 ? `; and ${bad.length - 4} more` : '') : 'failed';
}

/** Findings about the model workers of `rawPool` (`config.pool`). */
export async function workerFindings(rawPool: unknown, options: WorkerDoctorOptions): Promise<WorkerFinding[]> {
  if (options.mode === 'off') return [];
  let pool: PoolConfig;
  try {
    pool = parsePoolConfig(rawPool);
  } catch (error) {
    return [{ level: 'fail', what: 'config.pool', detail: error instanceof Error ? error.message : String(error) }];
  }
  const workersDir = options.workersDir ?? pool.workers_dir ?? defaultWorkersDir();
  const items = describeWorkers(pool, workersDir, { home: options.home, env: options.env });
  const findings: WorkerFinding[] = [];
  const toCheck: { id: string; what: string; soft: boolean; run: () => Promise<InstallHealthRun> }[] = [];
  for (const item of items) {
    const row = workerRow(pool, dirname(workersDir), item);
    const missing = row.install.missing.slice(0, 3).join('; ');
    if (row.configured) {
      const what = `worker ${row.id}`;
      if (!row.enabled) findings.push({ level: 'ok', what, detail: 'disabled in config.pool.models' });
      else if (row.install.installed) findings.push({ level: 'ok', what, detail: `installed${row.install.optional_paths_missing ? ` (${row.install.optional_paths_missing} optional file(s) missing)` : ''}` });
      else findings.push({ level: 'fail', what, detail: `enabled but not fully installed: ${missing}` });
      if (row.enabled && item.def && row.install.python_found && row.install.entry_found) toCheck.push({ id: row.id, what, soft: false, run: () => runSelfCheck(item.def!, { timeoutMs: (options.timeoutS ?? SELF_CHECK_TIMEOUT_S) * 1000, home: options.home }) });
    } else if (row.optional) {
      const what = `optional worker ${row.id} (${row.title})`;
      findings.push({ level: 'ok', what, detail: row.install.installed ? 'installed, not enabled in config.pool.models' : `not set up (Moon-Pie works without it): ${missing}` });
      if (item.def && row.install.installed) toCheck.push({ id: row.id, what, soft: true, run: () => runSelfCheck(item.def!, { timeoutMs: (options.timeoutS ?? SELF_CHECK_TIMEOUT_S) * 1000, home: options.home }) });
    }
  }
  if (options.mode !== 'self-check') return findings;
  // Two at a time: each one imports a whole ML stack on the CPU.
  const queue = [...toCheck];
  const results = new Map<string, InstallHealthRun>();
  await Promise.all(
    [0, 1].map(async () => {
      for (let next = queue.shift(); next; next = queue.shift()) results.set(next.id, await next.run());
    }),
  );
  for (const item of toCheck) {
    const run = results.get(item.id);
    if (!run) continue;
    const seconds = (run.duration_ms / 1000).toFixed(1);
    findings.push(run.outcome === 'pass'
      ? { level: 'ok', what: `${item.what}: self-check`, detail: `passed in ${seconds} s (CPU only)` }
      : { level: item.soft ? 'warn' : 'fail', what: `${item.what}: self-check`, detail: `${run.outcome} after ${seconds} s: ${firstFailures(run)}` });
  }
  return findings;
}
