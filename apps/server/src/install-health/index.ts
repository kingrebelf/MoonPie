/**
 * The `install-health` extension: `/api/pool/install-health*` (owner/admin, `full` listeners only). Lists every
 * model worker with what is installed for it, and runs a worker's `--self-check` on demand as a CPU-only child
 * process (inspect.ts). Results live in memory until the next restart. docs/OPERATIONS.md, "Model install health".
 */
import { dirname } from 'node:path';
import { INSTALL_HEALTH_ROUTES, type InstallHealthReport, type InstallHealthRun, type InstallHealthWorker } from '@moonpie/shared';
import { audit, param } from '../admin/helpers.js';
import type { AppContext, ServerExtension } from '../context.js';
import { ApiError } from '../http/errors.js';
import { ADMIN_PROFILES, type RouteDef } from '../http/registry.js';
import { parsePoolConfig, type PoolConfig } from '../pool/config.js';
import { defaultWorkersDir } from '../pool/registry.js';
import { SELF_CHECK_TIMEOUT_S, describeWorkers, runSelfCheck, workerRow } from './inspect.js';

export { discoverWorkerIds, findExecutable, inspectInstall, parseSelfCheckOutput, runSelfCheck, describeWorkers, workerRow, SELF_CHECK_TIMEOUT_S } from './inspect.js';

export interface InstallHealthOptions {
  /** Seconds one self-check may take. Default `SELF_CHECK_TIMEOUT_S`. */
  timeoutS?: number;
  /** Self-checks at once (each imports a whole ML stack on the CPU). Default 2. */
  concurrency?: number;
}

const WORKER_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export class InstallHealthService {
  private readonly last = new Map<string, InstallHealthRun>();
  private readonly running = new Map<string, Promise<InstallHealthRun>>();
  private active = 0;
  private readonly abort = new AbortController();
  private readonly waiting: (() => void)[] = [];
  readonly timeoutS: number;
  readonly concurrency: number;

  constructor(
    private readonly ctx: Pick<AppContext, 'config' | 'paths' | 'log'>,
    options: InstallHealthOptions = {},
  ) {
    this.timeoutS = options.timeoutS ?? SELF_CHECK_TIMEOUT_S;
    this.concurrency = Math.max(1, options.concurrency ?? 2);
  }

  private pool(): PoolConfig {
    try {
      return parsePoolConfig(this.ctx.config.value.pool);
    } catch {
      return parsePoolConfig({});
    }
  }

  private scan(): { pool: PoolConfig; repo: string; items: ReturnType<typeof describeWorkers> } {
    const pool = this.pool();
    const workersDir = pool.workers_dir ?? defaultWorkersDir();
    return { pool, repo: dirname(workersDir), items: describeWorkers(pool, workersDir, { home: this.ctx.paths.home }) };
  }

  private row(pool: PoolConfig, repo: string, item: ReturnType<typeof describeWorkers>[number]): InstallHealthWorker {
    return { ...workerRow(pool, repo, item), running: this.running.has(item.id), last: this.last.get(item.id) ?? null };
  }

  report(): InstallHealthReport {
    const { pool, repo, items } = this.scan();
    // Configured models first, then the rest by id; optional workers after the core ones.
    const workers = items.map((item) => this.row(pool, repo, item)).sort((a, b) => Number(b.configured) - Number(a.configured) || Number(a.optional) - Number(b.optional) || a.id.localeCompare(b.id));
    return { workers, timeout_s: this.timeoutS, concurrency: this.concurrency };
  }

  worker(id: string): InstallHealthWorker | null {
    const { pool, repo, items } = this.scan();
    const item = items.find((candidate) => candidate.id === id);
    return item ? this.row(pool, repo, item) : null;
  }

  private async slot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.concurrency) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      this.waiting.shift()?.();
    }
  }

  /** Run (or join the running) self-check of one worker. Null when there is no such worker. */
  check(id: string): Promise<InstallHealthRun> | null {
    const existing = this.running.get(id);
    if (existing) return existing;
    const { items } = this.scan();
    const item = items.find((candidate) => candidate.id === id);
    if (!item) return null;
    const def = item.def;
    const run = this.slot(async () => {
      if (!def) return failed(item.problem ?? 'the manifest cannot be read');
      return runSelfCheck(def, { timeoutMs: this.timeoutS * 1000, home: this.ctx.paths.home, signal: this.abort.signal });
    })
      .catch((error: unknown) => failed(error instanceof Error ? error.message : String(error)))
      .then((result) => {
        this.last.set(id, result);
        this.running.delete(id);
        this.ctx.log.info({ worker: id, outcome: result.outcome, ms: result.duration_ms }, 'worker self-check finished');
        return result;
      });
    this.running.set(id, run);
    return run;
  }

  /** Start the self-check of every worker whose Python and entry script are there; returns the ids started. */
  checkAll(): string[] {
    const started: string[] = [];
    for (const worker of this.report().workers) {
      if (!worker.install.python_found || !worker.install.entry_found) continue;
      if (this.check(worker.id)) started.push(worker.id);
    }
    return started;
  }

  /** Kill every running self-check (server shutdown): they run in their own process groups, so they would outlive it. */
  async stop(): Promise<void> {
    this.abort.abort();
    await this.settle();
  }

  /** Wait for every running check (tests, shutdown). */
  async settle(): Promise<void> {
    await Promise.all([...this.running.values()]);
  }
}

function failed(reason: string): InstallHealthRun {
  return { outcome: 'error', started_at: Math.floor(Date.now() / 1000), duration_ms: 0, exit_code: null, python: null, checks: [], error: reason, stderr_tail: '' };
}

export function installHealthRoutes(ctx: AppContext, service: () => InstallHealthService): RouteDef[] {
  const admin = { scope: 'admin' } as const;
  const workerId = (raw: string): string => {
    if (!WORKER_ID.test(raw)) throw new ApiError(400, 'invalid_request', 'worker id: lowercase letters, digits and dashes');
    return raw;
  };
  return [
    { method: 'GET', path: INSTALL_HEALTH_ROUTES.list, profiles: ADMIN_PROFILES, auth: admin, handler: () => service().report() },
    {
      method: 'POST',
      path: INSTALL_HEALTH_ROUTES.checkAll,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const started = service().checkAll();
        audit(ctx, rc, 'pool.install_health.check_all', null, { workers: started });
        void rc.reply.code(202);
        return service().report();
      },
    },
    {
      method: 'POST',
      path: INSTALL_HEALTH_ROUTES.checkOne,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc) => {
        const id = workerId(param(rc, 'id'));
        const run = service().check(id);
        if (!run) throw new ApiError(404, 'not_found', `there is no worker ${id}`);
        audit(ctx, rc, 'pool.install_health.check', id);
        await run;
        return service().worker(id);
      },
    },
  ];
}

/** Add to `extensions()`: registers `/api/pool/install-health*`. */
export function createInstallHealthExtension(options: InstallHealthOptions = {}): ServerExtension & { service: () => InstallHealthService } {
  let instance: InstallHealthService | null = null;
  const service = (): InstallHealthService => {
    if (!instance) throw new Error('install-health is not registered');
    return instance;
  };
  return {
    name: 'install-health',
    service,
    register(ctx) {
      instance = new InstallHealthService(ctx, options);
      ctx.routes.addAll(installHealthRoutes(ctx, service));
    },
    async stop() {
      await instance?.stop();
    },
  };
}

