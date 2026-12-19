import { EventEmitter } from 'node:events';
import { currentIncognito } from '../incognito.js';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { JOB_ID_PREFIX, PRIORITY_CLASSES, clampPriority, type IncognitoTag, type OwnerView, type Job, type JobEvent, type JobKind, type JobState, type PriorityClass } from '@moonpie/shared';
import { isAdmin, principalActor, type Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import type { Row } from '../db/database.js';
import { limitsOf } from '../auth/accounts.js';
import { ApiError } from '../http/errors.js';
import type { PoolScheduler, WorkerLease } from '../pool/scheduler.js';
import { WorkerRefusal, type WorkerClient, type WorkerEvent } from '../pool/worker.js';
import type { QueueTicket } from '../queue/manager.js';
import { randomId } from '../util/crypto.js';
import { errorMessage, isRecord, nowS, sleep, utcDayStart } from '../util/misc.js';
import { callbackView } from './callback-view.js';
import type { GeneratorsConfig } from './files.js';
import { JOB_NOT_HIDDEN, JOB_PARENT_ID } from '../db/job-sql.js';
import { VariationBatches, batchTag, leaderOwnFiles, moveBatchOutput, seedOf } from './batch.js';

/** `outputs/<dir>/<job>/` per kind (ARCHITECTURE section 3). */
export const KIND_DIR: Record<JobKind, string> = { image: 'images', cutout: 'images', '3d': '3d', sound: 'sound', music: 'music', video: 'video', avatar: 'avatar', voice: 'voice', train: 'train', render: 'render' };
export const TERMINAL: readonly JobState[] = ['succeeded', 'failed', 'cancelled'];
/**
 * Incognito jobs (docs/INCOGNITO.md) keep their files here, `outputs/incognito/<dir>/<job>/`, never in the library
 * directories; the whole directory is deleted at every start.
 */
export const INCOGNITO_DIR = 'incognito';
/** How often incognito jobs past their lifetime are looked for (independent of the retention sweep). */
const INCOGNITO_SWEEP_MS = 60_000;
/** `<prefix>_<id>`: three-letter prefixes, and `tr_` of the training runs. */
const JOB_ID = /^[a-z0-9]{2,3}_[A-Za-z0-9]{8,40}$/;
/**
 * Key of a preparer's answer that finishes the job on the server: `{ [PREPARED_RESULT]: { files, metadata } }` (the
 * files already in the job's folder). No worker runs it.
 */
export const PREPARED_RESULT = '$prepared_result';

/** Derived (hidden) ops that are still usage: GPU bakes and file exports. Thumbnails, previews and peaks are not. */
export const USAGE_DERIVED_OPS: ReadonlySet<string> = new Set(['export', 'bake']);

export interface JobFile {
  name: string;
  kind?: string;
  bytes?: number;
  mime?: string;
}

/** What is stored in `jobs.params`: everything about a job that has no column of its own. */
export interface JobParams {
  /** Worker op. */
  op: string;
  /** The spec sent to the worker (uploads already stored; blobs are `{path}` references). */
  spec: Record<string, unknown>;
  /** The request as the client sees it (echoed in job objects). Never holds paths or blobs. */
  public: Record<string, unknown>;
  /** Library fields: `name`, `favorite`, `parent_id`, `kind` (legacy sub-kind), `hidden` (derived/utility job), ... */
  meta: Record<string, unknown>;
  /** The op needs a slot on a loaded replica (false: a CPU op that any live worker process can run). */
  lease: boolean;
  attempts: number;
  files: JobFile[];
  /** The worker's `result.metadata`. */
  result: Record<string, unknown>;
  timings?: Record<string, unknown>;
}

/**
 * What a job needs from the GPU it runs on, beyond what its model needs (the legacy pool's `gpu_allowed_for_job`).
 * It comes from the pool's per-op rules (`PoolScheduler.constraintFor`: `config.pool.models.<id>.ops.<op>.gpu`, or
 * the worker manifest's, with the job's `meta.gpu_cost`), and / or from the job itself (`meta.gpu`).
 */
export interface GpuConstraint {
  exclude_gpus?: number[];
  vram_mb?: number;
  min_free_vram_mb?: number;
}

const CONSTRAINT_RETRY_MS = 2000;

/** The constraint a job declares for itself in `meta.gpu`, if any. */
export function gpuConstraint(record: Pick<JobRecord, 'params'>): GpuConstraint | null {
  const value = record.params.meta.gpu;
  if (value === null || typeof value !== 'object') return null;
  const constraint = value as GpuConstraint;
  return (constraint.exclude_gpus?.length ?? 0) > 0 || (constraint.vram_mb ?? 0) > 0 || (constraint.min_free_vram_mb ?? 0) > 0 ? constraint : null;
}

/** Both constraints at once: every exclusion, the larger needs. */
function mergeConstraint(a: GpuConstraint | null | undefined, b: GpuConstraint | null | undefined): GpuConstraint | null {
  if (!a || !b) return a ?? b ?? null;
  return { exclude_gpus: [...new Set([...(a.exclude_gpus ?? []), ...(b.exclude_gpus ?? [])])], vram_mb: Math.max(a.vram_mb ?? 0, b.vram_mb ?? 0), min_free_vram_mb: Math.max(a.min_free_vram_mb ?? 0, b.min_free_vram_mb ?? 0) };
}

/** Why a granted slot on `gpus` may not be used, or null when it may (the pool checks this before it grants one). */
export function constraintRefuses(constraint: GpuConstraint | null, gpus: readonly number[]): string | null {
  if (!constraint) return null;
  const excluded = gpus.find((gpu) => constraint.exclude_gpus?.includes(gpu));
  return excluded === undefined ? null : `GPU ${excluded} is excluded for this job`;
}

export interface JobRecord {
  id: string;
  kind: JobKind;
  model: string;
  state: JobState;
  cls: PriorityClass;
  keyId: string | null;
  userId: string | null;
  progress: number;
  message: string | null;
  params: JobParams;
  outputs: string[];
  error: { code: string; message: string } | null;
  replica: string | null;
  gpu: number | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  /** Set on incognito jobs (see `SubmitInput.incognito`). */
  incognito?: IncognitoTag;
}

export interface SubmitInput {
  id: string;
  kind: JobKind;
  model: string;
  op: string;
  spec: Record<string, unknown>;
  public?: Record<string, unknown>;
  meta?: Record<string, unknown>;
  /** Default true. */
  lease?: boolean;
  principal: Principal | null;
  /** Owner of a job the server starts by itself on someone's behalf (a step chained after their job): theirs. */
  owner?: { keyId: string | null; userId: string | null };
  cls?: PriorityClass;
  /** Raw worker events (previews included), for live relays. Lost if the server restarts. */
  onWorkerEvent?: (event: WorkerEvent) => void;
  /**
   * An incognito job: no `jobs` row (it lives in memory), files under `outputs/incognito/`, never listed in the
   * library, deleted when its session ends, after `settings.incognito.media_ttl_s`, or at the next start. A job
   * derived from an incognito job (a thumbnail, an export, a cutout) is incognito too, whatever this says.
   */
  incognito?: IncognitoTag | null;
}

/** An incognito job: held only here, with its owner (`key:<id>` / `user:<id>`), session and end of life. */
interface Ephemeral {
  record: JobRecord;
  owner: string;
  session: string | null;
  expiresAt: number;
  /** Delete it as soon as it finishes (its session ended or it expired while it ran). */
  discard: boolean;
}

interface Active {
  record: JobRecord;
  ticket: QueueTicket | null;
  lease: WorkerLease | null;
  client: WorkerClient | null;
  workerJob: string;
  abort: AbortController;
  cancelled: boolean;
  position: number;
  maxConcurrent: number;
  subject: string;
  lastWrite: number;
  onWorkerEvent?: (event: WorkerEvent) => void;
}

export interface ListFilter {
  principal: Principal;
  kinds?: JobKind[];
  state?: JobState;
  /** Substring of prompt or name. */
  q?: string;
  /** `meta.kind` (legacy image sub-kinds). */
  metaKind?: string;
  favorites?: boolean;
  includeHidden?: boolean;
  /** Only jobs derived from this one. */
  parent?: string;
  /**
   * List the caller's incognito jobs of this incognito session instead of the library (`X-MoonPie-Incognito` on a
   * list route). `{ session: null }`: those made with `X-MoonPie-Incognito: 1`.
   */
  incognito?: IncognitoTag | null;
  /**
   * `me`: only the caller's own account's jobs, even for an admin who may see everyone's ("Only mine",
   * docs/API.md). Absent or `all`: everything the caller may see, as before.
   */
  owner?: OwnerView;
  limit: number;
  offset: number;
}

/** Whose jobs count as a principal's own (`owner=me`): its account's sessions and keys. */
export interface MineScope {
  /** The account; null for a key no account stands behind (then only that key's jobs). */
  userId: string | null;
  /** Every key of the account, or just the key itself. */
  keyIds: string[];
  /** The owner account also owns the jobs nobody stands behind (imports, the server's own work). */
  unowned: boolean;
}

/** SQL for "this job is mine" over the `jobs` table (`alias`: e.g. `j.`). */
export function mineSql(mine: MineScope, alias = ''): { sql: string; args: string[] } {
  const parts: string[] = [];
  const args: string[] = [];
  if (mine.userId) {
    parts.push(`${alias}user_id = ?`);
    args.push(mine.userId);
  }
  if (mine.keyIds.length) {
    parts.push(`${alias}key_id IN (${mine.keyIds.map(() => '?').join(',')})`);
    args.push(...mine.keyIds);
  }
  if (mine.unowned) parts.push(`(${alias}user_id IS NULL AND ${alias}key_id IS NULL)`);
  return { sql: parts.length ? `(${parts.join(' OR ')})` : '0', args };
}

/** The in-memory twin of `mineSql`. */
export function isMine(mine: MineScope, record: Pick<JobRecord, 'userId' | 'keyId'>): boolean {
  if (mine.userId && record.userId === mine.userId) return true;
  if (record.keyId && mine.keyIds.includes(record.keyId)) return true;
  return mine.unowned && !record.userId && !record.keyId;
}

interface JobRow extends Row {
  id: string;
  kind: JobKind;
  model: string;
  state: JobState;
  class: PriorityClass;
  key_id: string | null;
  user_id: string | null;
  progress: number;
  message: string | null;
  params: string;
  outputs: string;
  error_code: string | null;
  error_message: string | null;
  replica: string | null;
  gpu: number | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

interface JobServiceEvents {
  /** Every state change, progress report and completion of every job. */
  event: [jobId: string, event: JobEvent];
}

function parseRow(row: JobRow): JobRecord {
  const stored = JSON.parse(row.params) as Partial<JobParams>;
  return {
    id: row.id,
    kind: row.kind,
    model: row.model,
    state: row.state,
    cls: row.class,
    keyId: row.key_id,
    userId: row.user_id,
    progress: row.progress,
    message: row.message,
    params: { op: stored.op ?? 'generate', spec: stored.spec ?? {}, public: stored.public ?? {}, meta: stored.meta ?? {}, lease: stored.lease ?? true, attempts: stored.attempts ?? 0, files: stored.files ?? [], result: stored.result ?? {}, timings: stored.timings },
    outputs: JSON.parse(row.outputs) as string[],
    error: row.error_code ? { code: row.error_code, message: row.error_message ?? '' } : null,
    replica: row.replica,
    gpu: row.gpu,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

/**
 * The durable job system behind every generator API (ARCHITECTURE section 9). A job is a row of the `jobs` table
 * and a directory `outputs/<kind>/<id>/`; it waits in the pool's generator queue (same classes and per-key fairness
 * as LLM requests), runs on a worker over the worker protocol, and reports through events.
 *
 * Restart policy: queued jobs are queued again. A job that was running when the server stopped is run again from
 * the start (generation is deterministic for a seed, and the worker rewrites its outputs) unless it has used up
 * `generators.max_attempts`; then it fails with code `interrupted`.
 */
export class JobService extends EventEmitter<JobServiceEvents> {
  private readonly active = new Map<string, Active>();
  /** Variations in one pass (generators/batch.ts): leaders not yet running and the followers waiting for them. */
  private readonly batches = new VariationBatches();
  private readonly waiters = new Map<string, ((record: JobRecord) => void)[]>();
  /**
   * Steps a job needs before it can be queued (`meta.prepare.type` names one): they return fields to merge into the
   * spec. Kept by name, not as closures, so a job that was waiting on one survives a restart.
   */
  readonly preparers = new Map<string, (record: JobRecord) => Promise<Record<string, unknown>>>();
  /**
   * Every raw worker event of every job of a kind, whoever submitted it and across restarts (unlike
   * `SubmitInput.onWorkerEvent`, which a restart loses): the training studio keeps its runs' log lines this way.
   */
  readonly workerHooks = new Map<JobKind, (record: JobRecord, event: WorkerEvent) => void>();
  /**
   * Called before a job of a kind is run again after its worker stopped or the server restarted, to adjust its spec
   * (a training run continues from its latest checkpoint instead of starting over).
   */
  readonly resumers = new Map<JobKind, (record: JobRecord) => void>();
  private stopping = false;
  private sweeper: NodeJS.Timeout | null = null;
  private incognitoSweeper: NodeJS.Timeout | null = null;
  /** Incognito jobs by id. They have no database row; this map and their directory are all there is. */
  private readonly ephemeral = new Map<string, Ephemeral>();

  constructor(
    private readonly ctx: AppContext,
    readonly pool: PoolScheduler,
    private readonly config: () => GeneratorsConfig,
  ) {
    super();
    this.setMaxListeners(0);
    pool.on('replica', (replica) => this.reconcileLoading(replica.model));
    // Incognito media of an earlier run is gone with that run: nothing can reach it any more.
    this.wipeIncognito();
    ctx.incognito?.register({ end: (owner, session) => this.endIncognito(owner, session), count: (owner) => this.incognitoCount(owner) });
  }

  // ---- ids and paths --------------------------------------------------------------------------------------

  newId(kind: JobKind): string {
    return `${JOB_ID_PREFIX[kind]}${randomId(20)}`;
  }

  dir(kind: JobKind, id: string): string {
    if (!JOB_ID.test(id)) throw new ApiError(404, 'not_found', 'Unknown job id');
    return this.ephemeral.has(id) ? join(this.ctx.paths.outputs, INCOGNITO_DIR, KIND_DIR[kind], id) : join(this.ctx.paths.outputs, KIND_DIR[kind], id);
  }

  /** Is this an incognito job (held in memory, files in the ephemeral area)? */
  isIncognito(id: string): boolean {
    return this.ephemeral.has(id);
  }

  dirOf(record: JobRecord): string {
    return this.dir(record.kind, record.id);
  }

  /** Absolute path of one output file of a job, or null when the name is not one of its outputs on disk. */
  file(record: JobRecord, name: string): string | null {
    if (name.includes('\0') || name.split('/').some((part) => part === '..' || part === '')) return null;
    const file = join(this.dirOf(record), name);
    try {
      return statSync(file).isFile() ? file : null;
    } catch {
      return null;
    }
  }

  // ---- admission ------------------------------------------------------------------------------------------

  /** The class a principal's jobs run at; a request may ask for less (`X-MoonPie-Priority`), never more. */
  classFor(principal: Principal | null, requested?: string | string[] | undefined): PriorityClass {
    const ceiling: PriorityClass = this.ctx.accounts.ceiling(principal);
    const asked = Array.isArray(requested) ? requested[0] : requested;
    return asked && (PRIORITY_CLASSES as readonly string[]).includes(asked) ? clampPriority(asked as PriorityClass, ceiling) : ceiling;
  }

  /**
   * Whether an unfinished job counts against its key's quota and its kind's queue limit: every visible job, and the
   * hidden GPU work a caller can start at will (PBR bakes behind previews and exports), which costs a GPU like any
   * other generation.
   */
  private counted(record: JobRecord): boolean {
    return record.params.meta.hidden !== true || (record.params.lease && record.params.meta.logical_op === 'bake');
  }

  /** Jobs of a key that are not finished yet (they are not in the usage table until they finish). */
  private pendingOf(keyId: string): number {
    let count = 0;
    for (const entry of this.active.values()) if (entry.record.keyId === keyId && this.counted(entry.record)) count += 1;
    return count;
  }

  /** Unfinished jobs of an account (its sessions' and its keys'), visible and hidden. */
  activeOfAccount(userId: string, keyIds: readonly string[]): JobRecord[] {
    const keys = new Set(keyIds);
    return [...this.active.values()].map((entry) => entry.record).filter((record) => record.userId === userId || (record.keyId !== null && keys.has(record.keyId)));
  }

  /** Unfinished jobs of an account: its own (session) jobs and those of every key it made. */
  private pendingOfAccount(userId: string): number {
    const keys = new Set(this.ctx.keys.idsOfAccount(userId));
    let count = 0;
    for (const entry of this.active.values()) {
      const record = entry.record;
      if (!this.counted(record)) continue;
      if (record.userId === userId || (record.keyId && keys.has(record.keyId))) count += 1;
    }
    return count;
  }

  /** Unfinished jobs that `match`, for limits on hidden work (bakes per parent and per key). */
  activeCount(match: (record: JobRecord) => boolean): number {
    let count = 0;
    for (const entry of this.active.values()) if (match(entry.record)) count += 1;
    return count;
  }

  /** Refuse `count` new jobs when the key's daily quota or the kind's queue limit would be exceeded. */
  admit(principal: Principal | null, kind: JobKind, model: string, count: number, queueFullMessage?: string, options: { model?: boolean } = {}): void {
    // `model: false`: work the server does itself (a video join), held to the quotas and queue limit only.
    if (options.model !== false) {
      if (!this.pool.hasGenerator(model)) throw new ApiError(503, 'model_unavailable', `${model} is not available on this server`);
      const unhealthy = this.pool.unhealthyReason(model);
      if (unhealthy) throw new ApiError(503, 'model_unavailable', `${model} is not available: ${unhealthy}`, { retryAfterS: 60 });
    }
    if (principal?.kind === 'key' && principal.key.daily_job_quota > 0) {
      const used = this.ctx.usage.dayJobs(principal.key.id) + this.pendingOf(principal.key.id);
      if (used + count > principal.key.daily_job_quota) {
        const resetIn = Math.max(1, Math.ceil(utcDayStart() + 86400 - nowS()));
        throw new ApiError(429, 'quota_exceeded', `this API key has used its daily quota of ${principal.key.daily_job_quota} jobs (${used} used); it resets at 00:00 UTC`, { retryAfterS: resetIn });
      }
    }
    const account = this.ctx.accounts.ofPrincipal(principal);
    const accountQuota = account ? limitsOf(account).daily_job_quota : 0;
    if (account && accountQuota > 0) {
      const used = this.ctx.usage.accountDayJobs(account.id) + this.pendingOfAccount(account.id);
      if (used + count > accountQuota) {
        const resetIn = Math.max(1, Math.ceil(utcDayStart() + 86400 - nowS()));
        throw new ApiError(429, 'quota_exceeded', `${principal?.kind === 'key' ? "this key's account" : 'your account'} has used its daily quota of ${accountQuota} jobs (${used} used); it resets at 00:00 UTC`, { retryAfterS: resetIn });
      }
    }
    const limit = this.config().max_active[kind] ?? 0;
    if (limit > 0) {
      let activeOfKind = 0;
      for (const entry of this.active.values()) if (entry.record.kind === kind && this.counted(entry.record)) activeOfKind += 1;
      if (activeOfKind + count > limit) throw new ApiError(429, 'rate_limited', queueFullMessage ?? `the ${kind} queue is full; wait for a job to finish`, { retryAfterS: 5 });
    }
  }

  // ---- create ---------------------------------------------------------------------------------------------

  submit(input: SubmitInput): JobRecord {
    if (this.stopping) throw new ApiError(503, 'model_unavailable', 'the server is restarting');
    const principal = input.principal;
    // Work derived from an incognito job stays incognito, in the same session, whoever asks for it.
    const parentId = input.meta?.parent_id;
    const parent = typeof parentId === 'string' ? this.ephemeral.get(parentId) : undefined;
    const incognito: { owner: string; session: string | null } | null = parent
      ? { owner: parent.owner, session: parent.session }
      : (input.incognito ?? currentIncognito())
        ? { owner: principal ? principalActor(principal) : 'system', session: (input.incognito ?? currentIncognito())?.session ?? null }
        : null;
    const record: JobRecord = {
      id: input.id,
      kind: input.kind,
      model: input.model,
      state: 'queued',
      cls: input.cls ?? this.classFor(principal),
      keyId: input.owner ? input.owner.keyId : principal?.kind === 'key' ? principal.key.id : null,
      userId: input.owner ? input.owner.userId : principal?.kind === 'session' ? principal.user.id : null,
      progress: 0,
      message: 'queued',
      params: { op: input.op, spec: input.spec, public: input.public ?? {}, meta: input.meta ?? {}, lease: input.lease ?? true, attempts: 0, files: [], result: {} },
      outputs: [],
      error: null,
      replica: null,
      gpu: null,
      createdAt: nowS(),
      startedAt: null,
      finishedAt: null,
    };
    if (incognito) {
      record.incognito = { session: incognito.session };
      this.ephemeral.set(record.id, { record, ...incognito, expiresAt: record.createdAt + this.ctx.config.settings.incognito.media_ttl_s, discard: false });
      mkdirSync(this.dirOf(record), { recursive: true });
      this.start(record, principal?.kind === 'key' ? principal.key.max_concurrent : 0, input.onWorkerEvent);
      return record;
    }
    mkdirSync(this.dirOf(record), { recursive: true });
    this.ctx.db.run(
      'INSERT INTO jobs (id, kind, model, state, class, key_id, user_id, progress, message, params, outputs, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      record.id,
      record.kind,
      record.model,
      record.state,
      record.cls,
      record.keyId,
      record.userId,
      0,
      record.message,
      JSON.stringify(record.params),
      '[]',
      record.createdAt,
    );
    this.start(record, principal?.kind === 'key' ? principal.key.max_concurrent : 0, input.onWorkerEvent);
    return record;
  }

  private start(record: JobRecord, maxConcurrent: number, onWorkerEvent?: (event: WorkerEvent) => void): void {
    const entry: Active = {
      record,
      ticket: null,
      lease: null,
      client: null,
      workerJob: record.id,
      abort: new AbortController(),
      cancelled: false,
      position: 0,
      maxConcurrent,
      subject: record.keyId ? `key:${record.keyId}` : record.userId ? `user:${record.userId}` : 'system',
      lastWrite: 0,
      onWorkerEvent,
    };
    this.active.set(record.id, entry);
    if (batchTag(record.params.meta)?.index === 0) this.batches.openGroup(record.id);
    void this.run(entry).catch((error: unknown) => {
      this.ctx.log.error({ err: error, job: record.id }, 'job runner failed');
      if (this.active.has(record.id) && !this.stopping) this.finish(entry, 'failed', { code: 'internal', message: 'the job could not be run; see the server log' });
    });
  }

  // ---- persistence and events -----------------------------------------------------------------------------

  private save(record: JobRecord): void {
    if (this.ephemeral.has(record.id)) return;
    try {
      this.ctx.db.run(
        'UPDATE jobs SET state = ?, progress = ?, message = ?, params = ?, outputs = ?, error_code = ?, error_message = ?, replica = ?, gpu = ?, started_at = ?, finished_at = ? WHERE id = ?',
        record.state,
        record.progress,
        record.message,
        JSON.stringify(record.params),
        JSON.stringify(record.outputs),
        record.error?.code ?? null,
        record.error?.message ?? null,
        record.replica,
        record.gpu,
        record.startedAt,
        record.finishedAt,
        record.id,
      );
    } catch (error) {
      if (!this.stopping) throw error;
    }
  }

  private setState(entry: Active, state: JobState, message: string | null): void {
    const record = entry.record;
    if (record.state === state && record.message === message) return;
    const changed = record.state !== state;
    record.state = state;
    record.message = message;
    this.save(record);
    if (changed) this.emit('event', record.id, { type: 'state', state, time: nowS() });
    else this.emit('event', record.id, { type: 'progress', progress: record.progress, message: message ?? undefined, time: nowS() });
  }

  /** Jobs at the head of a model's queue show `loading` while a replica of that model is being loaded for them. */
  private reconcileLoading(model: string): void {
    if (this.stopping) return;
    const loading = this.pool.loadingReplica(model);
    const capacity = this.pool.model(model)?.capacity ?? 1;
    const waiting = [...this.active.values()].filter((entry) => entry.record.model === model && entry.ticket && (entry.record.state === 'queued' || entry.record.state === 'loading')).sort((a, b) => a.position - b.position || a.record.createdAt - b.record.createdAt);
    waiting.forEach((entry, index) => {
      if (loading && index < capacity) this.setState(entry, 'loading', `Loading ${model} on ${loading.gpus.length ? `GPU${loading.gpus.length > 1 ? 's' : ''} ${loading.gpus.join(' + ')}` : 'the CPU'}`);
      else if (entry.record.state === 'loading') this.setState(entry, 'queued', 'queued');
    });
  }

  private finish(entry: Active, state: 'succeeded' | 'failed' | 'cancelled', error: { code: string; message: string } | null = null): void {
    const record = entry.record;
    if (!this.active.delete(record.id)) return;
    this.batches.close(record.id);
    record.state = state;
    record.error = error;
    record.finishedAt = nowS();
    if (state === 'succeeded') {
      record.progress = 1;
      record.message = 'complete';
    } else record.message = state === 'cancelled' ? 'cancelled' : 'failed';
    this.save(record);
    this.recordUsage(record, state);
    this.emit('event', record.id, { type: 'state', state, time: record.finishedAt });
    this.emit('event', record.id, { type: 'done', job: this.view(record) });
    for (const waiter of this.waiters.get(record.id) ?? []) waiter(record);
    this.waiters.delete(record.id);
    if (this.ephemeral.get(record.id)?.discard) this.dropIncognito(record.id);
  }

  /**
   * One `usage_events` row per finished job, in the units the monitor counts (`src/monitor/usage.ts`): `jobs: 1` and
   * `units` = pictures for `image` (1 per job), seconds of footage for `video`, seconds of audio for `sound` and
   * `voice`, else 1. Failures count as `failed`. Cancelled jobs are not usage.
   *
   * Derived GPU / CPU work the legacy stack never recorded is recorded too, without counting as an asset or against
   * the daily job quota (`jobs: 0`): 3D exports and PBR bakes, sound exports (`USAGE_DERIVED_OPS`). Their time is in
   * the `jobs` table like every job's. Avatar steps are recorded per turn by the avatar service.
   */
  private recordUsage(record: JobRecord, state: 'succeeded' | 'failed' | 'cancelled'): void {
    if (state === 'cancelled' || record.kind === 'avatar') return;
    const meta = record.params.meta;
    const derived = meta.hidden === true;
    if (derived && !USAGE_DERIVED_OPS.has(String(meta.logical_op ?? record.params.op))) return;
    const result = record.params.result;
    const seconds = (...keys: string[]): number => {
      for (const key of keys) if (typeof result[key] === 'number') return result[key] as number;
      return 0;
    };
    // (A worker that does not report the length leaves the length that was asked for.)
    const asked = typeof record.params.public.seconds === 'number' ? record.params.public.seconds : 0;
    let units = 1;
    if (record.kind === 'video') units = seconds('duration') || asked;
    else if (record.kind === 'sound' || record.kind === 'music') units = seconds('duration') || asked;
    else if (record.kind === 'voice') units = seconds('duration_s', 'duration');
    try {
      this.ctx.usage.recordEvent({
        key_id: record.keyId,
        user_id: record.userId,
        kind: record.kind,
        model: typeof meta.usage_model === 'string' ? meta.usage_model : record.model,
        request_id: record.id,
        jobs: derived ? 0 : 1,
        units: state === 'succeeded' && !derived ? units : 0,
        failed: state === 'failed',
      });
    } catch (usageError) {
      this.ctx.log.warn({ error: errorMessage(usageError), job: record.id }, 'could not record job usage');
    }
  }

  // ---- the runner -----------------------------------------------------------------------------------------

  private async run(entry: Active): Promise<void> {
    const record = entry.record;
    const maxAttempts = this.config().max_attempts;
    let softRetries = 0;
    let constraintWaits = 0;
    // Jobs that hold a GPU for hours (training runs) wait for one as long as it takes: neither the queue's class limit
    // nor `gpu_constraint_wait_s` fails them (`meta.wait_forever`).
    const waitForever = record.params.meta.wait_forever === true;
    let queueRounds = 0;
    const prepare = record.params.meta.prepare as { type?: string; done?: boolean } | undefined;
    if (prepare?.type && !prepare.done) {
      const preparer = this.preparers.get(prepare.type);
      if (!preparer) return this.finish(entry, 'failed', { code: 'internal', message: `nothing can prepare a ${prepare.type} job` });
      try {
        const patch = await preparer(record);
        if (this.stopping) return;
        if (entry.cancelled) return this.finish(entry, 'cancelled');
        // The preparer did the whole job on the server (a narration joined from its parts): no worker runs.
        const served = isRecord(patch[PREPARED_RESULT]) ? (patch[PREPARED_RESULT] as { files?: JobFile[]; metadata?: Record<string, unknown> }) : null;
        if (served) {
          record.params.files = Array.isArray(served.files) ? served.files : [];
          record.outputs = record.params.files.map((file) => file.name);
          record.params.result = served.metadata ?? {};
          prepare.done = true;
          return this.finish(entry, 'succeeded');
        }
        record.params.spec = { ...record.params.spec, ...patch };
        prepare.done = true;
        this.save(record);
      } catch (error) {
        if (this.stopping) return;
        if (entry.cancelled) return this.finish(entry, 'cancelled');
        return this.finish(entry, 'failed', { code: error instanceof ApiError ? error.code : 'failed', message: errorMessage(error) });
      }
      if (entry.cancelled) return this.finish(entry, 'cancelled');
    }
    // Variations in one pass: a follower waits for its leader, which runs it in the same worker call when it can.
    const tag = batchTag(record.params.meta);
    if (tag && tag.index > 0) {
      const joined = this.batches.join(tag.group, record.id);
      if (joined) {
        this.setState(entry, 'queued', `queued to run in one pass with ${tag.group}`);
        const outcome = await joined;
        if (outcome === 'done' || !this.active.has(record.id) || this.stopping) return;
        if (entry.cancelled) return this.finish(entry, 'cancelled');
        record.replica = null;
        record.gpu = null;
        record.startedAt = null;
        this.setState(entry, 'queued', 'queued');
      }
    }
    // What the job needs from its GPU: the pool's rules for the op (with the job's cost), and its own declaration.
    const cost = typeof record.params.meta.gpu_cost === 'number' ? record.params.meta.gpu_cost : undefined;
    const constraint = mergeConstraint(this.pool.constraintFor(record.model, String(record.params.meta.logical_op ?? record.params.op), cost), gpuConstraint(record));
    for (;;) {
      if (this.stopping) return;
      let lease: WorkerLease | null = null;
      let client: WorkerClient | null = record.params.lease ? null : this.pool.cpuWorker(record.model);
      if (!client) {
        if (!this.pool.hasGenerator(record.model)) return this.finish(entry, 'failed', { code: 'model_unavailable', message: `${record.model} is not available on this server` });
        let ticket: QueueTicket;
        try {
          ticket = this.pool.queue.acquire({ requestId: `${record.id}#${record.params.attempts + softRetries}${queueRounds ? `.${queueRounds}` : ''}`, modelId: record.model, subject: entry.subject, cls: record.cls, maxConcurrent: entry.maxConcurrent, route: `${record.kind}:${record.params.op}`, ...(constraint ? { constraint } : {}) });
        } catch (error) {
          return this.finish(entry, 'failed', { code: error instanceof ApiError ? error.code : 'internal', message: errorMessage(error) });
        }
        entry.ticket = ticket;
        entry.position = ticket.position;
        ticket.onPosition((position) => (entry.position = position));
        this.reconcileLoading(record.model);
        try {
          lease = (await ticket.ready) as WorkerLease;
        } catch (error) {
          entry.ticket = null;
          if (this.stopping) return;
          if (entry.cancelled) return this.finish(entry, 'cancelled');
          const code = error instanceof ApiError ? error.code : 'internal';
          if (waitForever && code === 'queue_timeout') {
            queueRounds += 1;
            continue;
          }
          return this.finish(entry, 'failed', { code, message: code === 'queue_timeout' ? `no ${record.model} worker became free in time; try again later` : errorMessage(error) });
        }
        entry.ticket = null;
        entry.position = 0;
        // The pool only grants a slot the constraint allows; this is the belt to its braces (a slot on an excluded GPU
        // is given back and asked for again shortly).
        const refused = constraintRefuses(constraint, lease.gpus);
        if (refused !== null && !entry.cancelled && !this.stopping) {
          lease.release();
          softRetries += 1;
          constraintWaits += 1;
          if (!waitForever && constraintWaits * CONSTRAINT_RETRY_MS > this.config().gpu_constraint_wait_s * 1000) {
            return this.finish(entry, 'failed', { code: 'model_unavailable', message: `No GPU that may run this job became free in time (${refused}). Try again later, or ask for a smaller texture or fewer polygons.` });
          }
          this.setState(entry, 'queued', `Waiting for a GPU that may run this job (${refused})`);
          await sleep(CONSTRAINT_RETRY_MS);
          continue;
        }
        // `meta.worker` names a companion process of the replica (the avatar's voice worker).
        const companion = typeof record.params.meta.worker === 'string' ? record.params.meta.worker : null;
        client = (companion ? lease.companions[companion] : undefined) ?? lease.client;
        this.pool.bindLease(lease, record.id, record.cls);
        this.reconcileLoading(record.model);
      }
      if (entry.cancelled || this.stopping) {
        lease?.release();
        if (entry.cancelled && !this.stopping) this.finish(entry, 'cancelled');
        return;
      }
      record.params.attempts += 1;
      entry.lease = lease;
      entry.client = client;
      entry.workerJob = record.params.attempts > 1 || softRetries > 0 ? `${record.id}-r${record.params.attempts + softRetries}` : record.id;
      entry.abort = new AbortController();
      record.replica = lease?.replicaId ?? null;
      record.gpu = lease?.gpus[0] ?? null;
      record.startedAt = nowS();
      record.progress = 0;
      this.setState(entry, 'running', lease ? `Starting on ${lease.gpus.length ? `GPU ${lease.gpus.join(' + ')}` : 'the CPU worker'}` : 'Starting');
      // A leader takes the followers still waiting (first dispatch only: the group closes here).
      const mates = this.takeMates(entry);
      const spec = mates.length ? { ...record.params.spec, batch_seeds: mates.map((mate) => seedOf(mate.entry.record)) } : record.params.spec;
      const settled = new Set<string>();
      let retry: string | null = null;
      let soft = false;
      try {
        const dir = this.dirOf(record);
        for await (const event of client.run({ job_id: entry.workerJob, op: record.params.op, spec, output_dir: dir, input_dir: dir }, entry.abort.signal)) {
          this.onWorkerEvent(entry, event);
          if (event.type === 'progress' || event.type === 'stage') for (const mate of mates) if (this.active.has(mate.entry.record.id)) this.onWorkerEvent(mate.entry, event);
          if (event.type === 'result') {
            record.params.files = Array.isArray(event.files) ? (event.files as JobFile[]) : [];
            if (mates.length) this.settleMates(entry, mates, settled, (event.metadata ?? {}) as Record<string, unknown>, event.timings as Record<string, unknown> | undefined);
            record.outputs = record.params.files.map((file) => file.name);
            record.params.result = (event.metadata ?? {}) as Record<string, unknown>;
            if (mates.length) record.params.result = { ...record.params.result, batch: { leader: record.id, size: mates.length + 1, joined: mates.filter((mate) => settled.has(mate.entry.record.id) && !mate.entry.cancelled).length } };
            record.params.timings = event.timings as Record<string, unknown> | undefined;
            this.finish(entry, 'succeeded');
          } else if (event.type === 'error') {
            const code = String(event.code ?? 'failed');
            const message = String(event.message ?? 'the job failed');
            if (code === 'cancelled') {
              if (entry.cancelled) this.finish(entry, 'cancelled');
              // The worker cancelled it on its own (it is unloading or shutting down): run it again.
              else retry = 'the worker stopped before the job finished';
            } else if (code === 'worker_fatal') retry = message;
            else {
              if (typeof event.http_status === 'number') record.params.result = { ...record.params.result, http_status: event.http_status, field: event.field };
              this.finish(entry, 'failed', { code, message });
            }
          }
        }
      } catch (error) {
        if (this.stopping) return;
        if (entry.cancelled) this.finish(entry, 'cancelled');
        else if (error instanceof WorkerRefusal) {
          if (error.code === 'at_capacity' || error.code === 'not_loaded' || error.code === 'unloading') {
            soft = true;
            retry = error.message;
          } else if (error.code === 'worker_lost') retry = error.message;
          else if (error.code === 'invalid_spec' || error.code === 'bad_request') {
            record.params.result = { http_status: error.status, field: error.detail.field };
            this.finish(entry, 'failed', { code: 'invalid_spec', message: error.message });
          } else this.finish(entry, 'failed', { code: error.code, message: error.message });
        } else this.finish(entry, 'failed', { code: 'internal', message: `the job could not be run: ${errorMessage(error)}` });
      } finally {
        // Followers the pass did not finish queue alone, as they would have without it.
        for (const mate of mates) if (!settled.has(mate.entry.record.id)) mate.resolve('alone');
        if (lease) {
          this.pool.unbindLease(lease, record.id);
          lease.release();
          // A dead or fatally broken worker must not get the retry (or anybody else's job).
          if (retry !== null && !soft && !this.stopping) this.pool.workerFailed(lease.replicaId, retry);
        }
        entry.lease = null;
        entry.client = null;
      }
      if (!this.active.has(record.id) || this.stopping) return;
      if (retry === null) return this.finish(entry, 'failed', { code: 'internal', message: 'the worker ended the job without a result' });
      if (soft) {
        // The worker was not ready for the job (full, or its model left the GPU): not the job's fault.
        record.params.attempts -= 1;
        softRetries += 1;
        if (softRetries > 60) return this.finish(entry, 'failed', { code: 'model_unavailable', message: `the ${record.model} worker kept refusing the job: ${retry}` });
        await sleep(1000);
      } else if (record.params.attempts >= maxAttempts) {
        return this.finish(entry, 'failed', { code: 'worker_crashed', message: `The ${record.model} worker stopped while running this job (${retry}). It was tried ${record.params.attempts} time${record.params.attempts === 1 ? '' : 's'}; please try again.` });
      } else {
        this.ctx.log.warn({ job: record.id, attempt: record.params.attempts, reason: retry }, 'job will be run again');
        this.resume(record);
      }
      record.replica = null;
      record.gpu = null;
      record.progress = 0;
      this.setState(entry, 'queued', soft ? 'queued' : 'queued again after the worker stopped');
    }
  }

  /** Largest number of variations of `model`'s `op` one worker call may make: the setting, capped by the manifest. */
  batchSize(model: string, op: string): number {
    const batch = this.pool.worker(model)?.manifest.batch;
    const cap = batch && batch.op === op ? batch.max : 1;
    const wanted = this.config().batch_variations[model] ?? 1;
    return Math.max(1, Math.min(wanted, cap));
  }

  /** The followers a leader runs with now (each still active and not cancelled); the others queue alone. */
  private takeMates(entry: Active): { entry: Active; resolve: (outcome: 'done' | 'alone') => void }[] {
    const tag = batchTag(entry.record.params.meta);
    if (!tag || tag.index !== 0) return [];
    const mates: { entry: Active; resolve: (outcome: 'done' | 'alone') => void }[] = [];
    for (const follower of this.batches.take(entry.record.id)) {
      const mate = this.active.get(follower.id);
      if (!mate || mate.cancelled) follower.resolve('alone');
      else mates.push({ entry: mate, resolve: follower.resolve });
    }
    const record = entry.record;
    for (const mate of mates) {
      mate.entry.record.replica = record.replica;
      mate.entry.record.gpu = record.gpu;
      mate.entry.record.startedAt = record.startedAt;
      mate.entry.record.progress = 0;
      this.setState(mate.entry, 'running', `Running in one pass with ${record.id}`);
    }
    return mates;
  }

  /** The pass is done: each follower gets its files (`batch/<n>/`) and its own seed, and finishes. */
  private settleMates(entry: Active, mates: { entry: Active; resolve: (outcome: 'done' | 'alone') => void }[], settled: Set<string>, metadata: Record<string, unknown>, timings: Record<string, unknown> | undefined): void {
    const record = entry.record;
    const leaderDir = this.dirOf(record);
    mates.forEach((mate, index) => {
      const follower = mate.entry.record;
      if (!this.active.has(follower.id)) return;
      if (mate.entry.cancelled) {
        // Cancelled while the pass ran: its picture is dropped with the leader's leftovers.
        settled.add(follower.id);
        this.finish(mate.entry, 'cancelled');
        mate.resolve('done');
        return;
      }
      let files: JobFile[] | null = null;
      try {
        files = moveBatchOutput(leaderDir, this.dirOf(follower), index + 1, record.params.files);
      } catch (error) {
        this.ctx.log.warn({ job: follower.id, leader: record.id, error: errorMessage(error) }, 'could not take a variation from the batch; it runs alone');
      }
      if (!files || !this.active.has(follower.id)) return;
      settled.add(follower.id);
      follower.params.files = files;
      follower.outputs = files.map((file) => file.name);
      const { batch: _variations, ...shared } = metadata;
      follower.params.result = { ...shared, seed: seedOf(follower), batch: { leader: record.id, size: mates.length + 1 } };
      follower.params.timings = timings;
      this.finish(mate.entry, 'succeeded');
      mate.resolve('done');
    });
    record.params.files = leaderOwnFiles(leaderDir, record.params.files);
  }

  private onWorkerEvent(entry: Active, event: WorkerEvent): void {
    entry.onWorkerEvent?.(event);
    const record = entry.record;
    const hook = this.workerHooks.get(record.kind);
    if (hook) {
      try {
        hook(record, event);
      } catch (error) {
        this.ctx.log.warn({ job: record.id, error: errorMessage(error) }, 'a worker event hook failed');
      }
    }
    if (event.type !== 'progress' && event.type !== 'stage') return;
    if (typeof event.progress === 'number') record.progress = Math.max(0, Math.min(1, event.progress));
    const text = event.type === 'stage' ? event.stage : event.message;
    if (typeof text === 'string' && text) record.message = text;
    const now = Date.now();
    // The row is written at most once a second; subscribers get every event.
    if (now - entry.lastWrite > 1000 || event.type === 'stage') {
      entry.lastWrite = now;
      this.save(record);
    }
    this.emit('event', record.id, { type: 'progress', progress: record.progress, message: record.message ?? undefined, time: nowS() });
  }

  // ---- read -----------------------------------------------------------------------------------------------

  get(id: string): JobRecord | null {
    const live = this.active.get(id);
    if (live) return live.record;
    const ephemeral = this.ephemeral.get(id);
    if (ephemeral) return ephemeral.record;
    if (!JOB_ID.test(id)) return null;
    const row = this.ctx.db.get<JobRow>('SELECT * FROM jobs WHERE id = ?', id);
    return row ? parseRow(row) : null;
  }

  /** May this principal see the job? Admins see all; a key sees its own jobs; a signed-in user theirs. */
  visible(principal: Principal | null, record: JobRecord): boolean {
    if (!principal) return false;
    if (isAdmin(principal)) return true;
    return principal.kind === 'key' ? record.keyId === principal.key.id : record.userId === principal.user.id;
  }

  /** Whose jobs are the principal's own (`owner=me`): its account's (signed in and through its keys). */
  mineOf(principal: Principal): MineScope {
    const account = principal.kind === 'session' ? principal.user : this.ctx.accounts.ofKey(principal.key);
    if (!account) return { userId: null, keyIds: principal.kind === 'key' ? [principal.key.id] : [], unowned: false };
    const keyIds = this.ctx.keys.idsOfAccount(account.id);
    if (principal.kind === 'key' && !keyIds.includes(principal.key.id)) keyIds.push(principal.key.id);
    return { userId: account.id, keyIds, unowned: account.role === 'owner' };
  }

  /** The job, or a 404 that does not reveal whether somebody else's job has this id. */
  require(principal: Principal | null, id: string, kinds?: JobKind[], message = 'Unknown job id'): JobRecord {
    const record = this.get(id);
    if (!record || !this.visible(principal, record) || (kinds && !kinds.includes(record.kind))) throw new ApiError(404, 'not_found', message);
    return record;
  }

  list(filter: ListFilter): { total: number; jobs: JobRecord[] } {
    if (filter.incognito) return this.listIncognito(filter, filter.incognito);
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (!isAdmin(filter.principal)) {
      if (filter.principal.kind === 'key') {
        where.push('key_id = ?');
        args.push(filter.principal.key.id);
      } else {
        where.push('user_id = ?');
        args.push(filter.principal.user.id);
      }
    } else if (filter.owner === 'me') {
      const mine = mineSql(this.mineOf(filter.principal));
      where.push(mine.sql);
      args.push(...mine.args);
    }
    if (filter.kinds?.length) {
      where.push(`kind IN (${filter.kinds.map(() => '?').join(',')})`);
      args.push(...filter.kinds);
    }
    if (filter.state) {
      where.push('state = ?');
      args.push(filter.state);
    }
    if (!filter.includeHidden) where.push(JOB_NOT_HIDDEN);
    if (filter.parent) {
      where.push(`${JOB_PARENT_ID} = ?`);
      args.push(filter.parent);
    }
    if (filter.metaKind) {
      where.push("json_extract(params, '$.meta.kind') = ?");
      args.push(filter.metaKind);
    }
    if (filter.favorites) where.push("json_extract(params, '$.meta.favorite') = 1");
    if (filter.q) {
      where.push("(LOWER(COALESCE(json_extract(params, '$.public.prompt'), '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(json_extract(params, '$.meta.name'), '')) LIKE ? ESCAPE '\\')");
      const like = `%${filter.q.toLowerCase().replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
      args.push(like, like);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = this.ctx.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM jobs ${clause}`, ...args)?.n ?? 0;
    const rows = this.ctx.db.all<JobRow>(`SELECT * FROM jobs ${clause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, ...args, filter.limit, filter.offset);
    return { total, jobs: rows.map((row) => this.active.get(row.id)?.record ?? parseRow(row)) };
  }

  /** The caller's incognito jobs of one incognito session, newest first, filtered like the library. */
  private listIncognito(filter: ListFilter, tag: IncognitoTag): { total: number; jobs: JobRecord[] } {
    const owner = principalActor(filter.principal);
    const q = filter.q?.toLowerCase();
    const matches = [...this.ephemeral.values()]
      .filter((entry) => entry.owner === owner && entry.session === tag.session && !entry.discard)
      .map((entry) => entry.record)
      .filter((record) => {
        const meta = record.params.meta;
        if (filter.kinds?.length && !filter.kinds.includes(record.kind)) return false;
        if (filter.state && record.state !== filter.state) return false;
        if (!filter.includeHidden && meta.hidden === true) return false;
        if (filter.parent && meta.parent_id !== filter.parent) return false;
        if (filter.metaKind && meta.kind !== filter.metaKind) return false;
        if (filter.favorites && meta.favorite !== true) return false;
        if (q && !String(record.params.public.prompt ?? '').toLowerCase().includes(q) && !String(meta.name ?? '').toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
    return { total: matches.length, jobs: matches.slice(filter.offset, filter.offset + filter.limit) };
  }

  /** The unified job object (`GET /v1/jobs/{id}`): the shared `Job` contract plus what the UI shows. */
  view(record: JobRecord): Job & Record<string, unknown> {
    const entry = this.active.get(record.id);
    const waiting = record.state === 'queued' || record.state === 'loading';
    return {
      id: record.id,
      kind: record.kind,
      model: record.model,
      op: record.params.op,
      state: record.state,
      class: record.cls,
      key_id: record.keyId,
      progress: record.progress,
      message: record.message,
      params: record.params.public,
      outputs: record.outputs,
      files: record.params.files,
      metadata: record.params.result,
      error: record.error,
      name: (record.params.meta.name as string | null | undefined) ?? null,
      favorite: record.params.meta.favorite === true,
      parent_id: (record.params.meta.parent_id as string | null | undefined) ?? null,
      // A narration's parts as they are spoken (generators/speech-pro.ts).
      ...(isRecord(record.params.meta.narration) ? { narration: record.params.meta.narration } : {}),
      // Where a recast is: reading, movement, part n of m, voice (generators/recast.ts).
      ...(isRecord(record.params.meta.recast) ? { recast: record.params.meta.recast } : {}),
      gpu: record.gpu,
      replica: record.replica,
      attempts: record.params.attempts,
      queue_position: waiting && entry ? entry.position : null,
      waiting_reason: waiting ? this.pool.waitingReason(record.model) : null,
      created_at: record.createdAt,
      started_at: record.startedAt,
      finished_at: record.finishedAt,
      ...(this.ephemeral.has(record.id) ? { incognito: true, expires_at: this.ephemeral.get(record.id)?.expiresAt ?? null } : {}),
      // Job webhooks (callbacks.ts): only on jobs submitted with a `callback_url`.
      ...(record.params.meta.callback ? { callback: callbackView(record.params.meta) } : {}),
    };
  }

  /** The newest finished hidden job derived from `parentId` with this cache key (a thumbnail, a conversion, a bake). */
  derived(parentId: string, cacheKey: string): JobRecord | null {
    if (this.ephemeral.has(parentId)) {
      let newest: JobRecord | null = null;
      for (const { record, discard } of this.ephemeral.values()) {
        const meta = record.params.meta;
        if (discard || meta.parent_id !== parentId || meta.cache_key !== cacheKey || record.state === 'failed' || record.state === 'cancelled') continue;
        if (!newest || record.createdAt > newest.createdAt) newest = record;
      }
      return newest;
    }
    const row = this.ctx.db.get<JobRow>(
      `SELECT * FROM jobs WHERE ${JOB_PARENT_ID} = ? AND json_extract(params, '$.meta.cache_key') = ? AND state IN ('succeeded','queued','loading','running') ORDER BY created_at DESC LIMIT 1`,
      parentId,
      cacheKey,
    );
    return row ? (this.active.get(row.id)?.record ?? parseRow(row)) : null;
  }

  /**
   * A preparer's progress: the job shows as running (it is no longer waiting for a worker slot, so `waitingFor`
   * does not count it), with this fraction and message.
   */
  progress(id: string, fraction: number, message: string): void {
    const entry = this.active.get(id);
    if (!entry) return;
    entry.record.progress = Math.max(0, Math.min(1, fraction));
    if (entry.record.state !== 'running') {
      if (entry.record.startedAt === null) entry.record.startedAt = nowS();
      this.setState(entry, 'running', message);
    } else if (entry.record.message !== message) this.setState(entry, 'running', message);
    else this.save(entry.record);
    this.emit('event', id, { type: 'progress', progress: entry.record.progress, message, time: nowS() });
  }

  /** Whether a cancel was asked for this job while it is still active (preparers stop their own work on it). */
  cancelRequested(id: string): boolean {
    return this.active.get(id)?.cancelled === true;
  }

  /**
   * Also hand the raw worker events (previews included) of an active job to `listener`, until the returned function
   * is called. Set it right after `submit`: the job reaches its worker only after an await.
   */
  tap(id: string, listener: (event: WorkerEvent) => void): () => void {
    const entry = this.active.get(id);
    if (!entry) return () => undefined;
    const before = entry.onWorkerEvent;
    let on = true;
    entry.onWorkerEvent = (event) => {
      before?.(event);
      if (on) listener(event);
    };
    return () => {
      on = false;
    };
  }

  /** Show what a waiting job is doing (used by preparers). */
  note(id: string, message: string): void {
    const entry = this.active.get(id);
    if (entry && entry.record.message !== message) this.setState(entry, entry.record.state, message);
  }

  queuePosition(id: string): number | null {
    const entry = this.active.get(id);
    return entry?.ticket ? entry.position : null;
  }

  /**
   * Every job the server holds now (queued, loading, running), with its place in its model's queue while it waits
   * for a slot (0 otherwise: running, preparing, or a CPU op). For the admin queue page; callers check rights.
   */
  activeJobs(): { record: JobRecord; position: number; inQueue: boolean; cancelling: boolean }[] {
    return [...this.active.values()].map((entry) => ({ record: entry.record, position: entry.ticket ? entry.position : 0, inQueue: entry.ticket !== null, cancelling: entry.cancelled }));
  }

  /**
   * Move a waiting job in its model's queue (admins only; the route checks). `top`: first in line; `cls`: that
   * priority class. The job keeps the class for later attempts too. 409 when the job is not waiting in a queue
   * (running, still being prepared, or finished).
   */
  reprioritise(id: string, change: { cls?: PriorityClass; top?: boolean }): { record: JobRecord; position: number } {
    const entry = this.active.get(id);
    if (!entry) throw new ApiError(409, 'conflict', 'Only waiting jobs can be moved; this one is not queued');
    if (!entry.ticket || entry.cancelled) throw new ApiError(409, 'conflict', 'This job is not waiting in a queue right now (it is running, being prepared or cancelling)');
    const position = this.pool.queue.reprioritise(entry.ticket.requestId, change);
    if (position === null) throw new ApiError(409, 'conflict', 'This job just left the queue');
    const cls = change.top ? PRIORITY_CLASSES[0] : change.cls;
    if (cls && cls !== entry.record.cls) {
      entry.record.cls = cls;
      if (!this.ephemeral.has(id)) this.ctx.db.run('UPDATE jobs SET class = ? WHERE id = ?', cls, id);
    }
    // A job bound at once has `ticket` cleared by its runner; until then report what the queue said.
    if (entry.ticket) entry.position = position;
    this.reconcileLoading(entry.record.model);
    return { record: entry.record, position };
  }

  isActive(id: string): boolean {
    return this.active.has(id);
  }

  /** Jobs for `model` that wait for a slot (queued or loading), not counting hidden (derived or helper) jobs. */
  waitingFor(model: string): number {
    let count = 0;
    for (const entry of this.active.values()) {
      if (entry.record.model === model && (entry.record.state === 'queued' || entry.record.state === 'loading') && entry.record.params.meta.hidden !== true) count += 1;
    }
    return count;
  }

  /** Resolve when the job reaches a terminal state (at once if it has). Rejects with 504 after `timeoutMs`. */
  wait(id: string, timeoutMs: number): Promise<JobRecord> {
    const record = this.get(id);
    if (!record) return Promise.reject(new ApiError(404, 'not_found', 'Unknown job id'));
    if (!this.active.has(id)) return Promise.resolve(record);
    return new Promise((resolve, reject) => {
      const list = this.waiters.get(id) ?? [];
      const timer = setTimeout(() => {
        const index = list.indexOf(done);
        if (index >= 0) list.splice(index, 1);
        reject(new ApiError(504, 'upstream_error', 'the job did not finish in time; poll its status'));
      }, timeoutMs);
      timer.unref();
      const done = (finished: JobRecord): void => {
        clearTimeout(timer);
        resolve(finished);
      };
      list.push(done);
      this.waiters.set(id, list);
    });
  }

  subscribe(id: string, listener: (event: JobEvent) => void): () => void {
    const handler = (jobId: string, event: JobEvent): void => {
      if (jobId === id) listener(event);
    };
    this.on('event', handler);
    return () => this.off('event', handler);
  }

  // ---- change ---------------------------------------------------------------------------------------------

  /** Cancel a queued or running job. A running job stops at the worker's next safe point. */
  async cancel(id: string): Promise<JobRecord> {
    const entry = this.active.get(id);
    if (!entry) throw new ApiError(409, 'conflict', 'Only queued or running jobs can be cancelled');
    if (!entry.cancelled) {
      entry.cancelled = true;
      if (entry.ticket) entry.ticket.cancel('cancelled');
      else if (this.batches.wake(id)) {
        // A follower waiting for its leader: it ends at once (its run sees `cancelled`).
      } else if (entry.client) {
        const { client, workerJob, lease, abort } = entry;
        this.setState(entry, entry.record.state, 'cancelling');
        void client.cancel(workerJob).catch(() => undefined);
        const grace = setTimeout(() => {
          if (!this.active.has(id)) return;
          // The worker did not reach a safe point in time: cut the stream (a cancel too) and take the slot back.
          abort.abort();
          const check = setTimeout(() => {
            void client
              .health()
              .then((health) => {
                if (lease && health.running?.includes(workerJob)) return this.pool.recycle(lease.replicaId, `a cancelled job (${id}) did not stop`);
                return undefined;
              })
              .catch(() => undefined);
          }, 3000);
          check.unref();
        }, this.config().cancel_grace_s * 1000);
        grace.unref();
      }
    }
    // Most cancels complete within a moment; answer with the final state when they do.
    return this.wait(id, 2000).catch(() => entry.record);
  }

  /** Delete a finished job, its files, and the files derived from it. */
  /** Re-parent a song cover (`meta.cover_of`) to another of its songs that still exists; false when there is none. */
  private keepSharedCover(row: JobRow, removing: string): boolean {
    const child = parseRow(row);
    const owners = child.params.meta.cover_of;
    if (!Array.isArray(owners)) return false;
    const heir = owners.find((id): id is string => typeof id === 'string' && id !== removing && this.get(id) !== null);
    if (!heir) return false;
    this.patchMeta(child, { parent_id: heir, cover_of: owners.filter((id) => id !== removing) });
    return true;
  }

  remove(record: JobRecord): void {
    if (this.active.has(record.id)) throw new ApiError(409, 'conflict', 'Wait for the job to finish (or cancel it) before deleting it');
    if (this.ephemeral.has(record.id)) {
      this.dropIncognito(record.id);
      return;
    }
    const derived = this.ctx.db.all<JobRow>(`SELECT * FROM jobs WHERE ${JOB_PARENT_ID} = ? AND json_extract(params, '$.meta.hidden') = 1`, record.id);
    for (const row of derived) {
      if (this.active.has(row.id)) continue;
      // A cover shared with other songs (both takes of a request, an album) stays with the songs still here.
      if (this.keepSharedCover(row, record.id)) continue;
      rmSync(this.dir(row.kind, row.id), { recursive: true, force: true });
      this.ctx.db.run('DELETE FROM jobs WHERE id = ?', row.id);
    }
    rmSync(this.dirOf(record), { recursive: true, force: true });
    this.ctx.db.run('DELETE FROM jobs WHERE id = ?', record.id);
  }

  /** Change library fields (`name`, `favorite`, ...). */
  /**
   * Finished jobs of `kind` that asked for a follow-up step (`meta[want]` set) which has not been started yet
   * (`meta[started]` unset): a step missed while the server was down. Library jobs only (incognito ones end with it).
   */
  pendingFollowUps(kind: JobKind, want: string, started: string): JobRecord[] {
    const field = (name: string): string => `json_extract(params, '$.meta.${name.replace(/[^a-z_]/gi, '')}')`;
    const rows = this.ctx.db.all<JobRow>(`SELECT * FROM jobs WHERE kind = ? AND state = 'succeeded' AND ${field(want)} IS NOT NULL AND ${field(started)} IS NULL ORDER BY created_at`, kind);
    return rows.map((row) => parseRow(row));
  }

  patchMeta(record: JobRecord, patch: Record<string, unknown>): JobRecord {
    record.params.meta = { ...record.params.meta, ...patch };
    if (!this.ephemeral.has(record.id)) this.ctx.db.run('UPDATE jobs SET params = ? WHERE id = ?', JSON.stringify(record.params), record.id);
    return record;
  }

  // ---- incognito ------------------------------------------------------------------------------------------

  /** Delete an incognito job now: its files, its record and those of the incognito jobs derived from it. */
  private dropIncognito(id: string): void {
    const entry = this.ephemeral.get(id);
    if (!entry) return;
    for (const child of [...this.ephemeral.values()]) {
      if (child.record.params.meta.parent_id === id && child.record.id !== id) this.discardIncognito(child.record.id);
    }
    try {
      rmSync(this.dirOf(entry.record), { recursive: true, force: true });
    } catch (error) {
      this.ctx.log.warn({ job: id, error: errorMessage(error) }, 'could not delete the files of an incognito job');
    }
    this.ephemeral.delete(id);
  }

  /** Delete an incognito job, cancelling it first when it still runs (it is then deleted the moment it stops). */
  private discardIncognito(id: string): void {
    const entry = this.ephemeral.get(id);
    if (!entry) return;
    if (this.active.has(id)) {
      entry.discard = true;
      void this.cancel(id).catch(() => undefined);
      return;
    }
    this.dropIncognito(id);
  }

  /** End an incognito session of `owner` (null: all of the owner's): every job of it goes. Returns how many. */
  endIncognito(owner: string, session: string | null): number {
    let count = 0;
    for (const entry of [...this.ephemeral.values()]) {
      if (entry.owner !== owner || (session !== null && entry.session !== session) || entry.discard) continue;
      this.discardIncognito(entry.record.id);
      count += 1;
    }
    return count;
  }

  incognitoCount(owner: string): number {
    let count = 0;
    for (const entry of this.ephemeral.values()) if (entry.owner === owner && !entry.discard) count += 1;
    return count;
  }

  /** Delete incognito jobs past their lifetime. Returns how many were deleted or marked for deletion. */
  sweepIncognito(now = nowS()): number {
    let count = 0;
    for (const entry of [...this.ephemeral.values()]) {
      if (entry.discard || entry.expiresAt > now) continue;
      this.discardIncognito(entry.record.id);
      count += 1;
    }
    return count;
  }

  /** Remove the whole incognito area (start and stop). */
  private wipeIncognito(): void {
    try {
      rmSync(join(this.ctx.paths.outputs, INCOGNITO_DIR), { recursive: true, force: true });
    } catch (error) {
      this.ctx.log.warn({ error: errorMessage(error) }, 'could not clear the incognito media area');
    }
  }

  // ---- lifecycle ------------------------------------------------------------------------------------------

  /** Pick up what a previous run left: see the restart policy in the class comment. Returns counts for the log. */
  recover(): { requeued: number; failed: number } {
    const rows = this.ctx.db.all<JobRow>("SELECT * FROM jobs WHERE state IN ('queued','loading','running') ORDER BY created_at");
    let requeued = 0;
    let failed = 0;
    for (const row of rows) {
      const record = parseRow(row);
      const wasRunning = record.state === 'running';
      const key = record.keyId ? this.ctx.keys.get(record.keyId) : null;
      let reason: string | null = null;
      if (wasRunning && record.params.attempts >= this.config().max_attempts) reason = 'The server restarted while this job was running, and it had already been tried again once. Please submit it again.';
      else if (record.keyId && (!key || !this.ctx.keys.usable(key))) reason = 'The API key that created this job no longer exists or is disabled.';
      else if (!this.pool.hasGenerator(record.model)) reason = `${record.model} is no longer available on this server.`;
      // A step of a live avatar turn: the conversation it belonged to ended with the server.
      else if (record.kind === 'avatar') reason = 'The server restarted during this avatar step.';
      if (reason) {
        this.ctx.db.run("UPDATE jobs SET state = 'failed', message = 'failed', error_code = ?, error_message = ?, finished_at = ? WHERE id = ?", wasRunning ? 'interrupted' : 'model_unavailable', reason, nowS(), record.id);
        failed += 1;
        continue;
      }
      if (wasRunning) this.resume(record);
      record.state = 'queued';
      record.message = wasRunning ? 'queued again after a server restart' : 'queued';
      record.progress = 0;
      record.replica = null;
      record.gpu = null;
      this.save(record);
      this.start(record, key?.max_concurrent ?? 0);
      requeued += 1;
    }
    return { requeued, failed };
  }

  /** Let the kind's resumer adjust a job that is about to run again (see `resumers`). */
  private resume(record: JobRecord): void {
    const resumer = this.resumers.get(record.kind);
    if (!resumer) return;
    try {
      resumer(record);
    } catch (error) {
      this.ctx.log.warn({ job: record.id, error: errorMessage(error) }, 'could not prepare the job to continue; it starts over');
    }
  }

  /** Apply the retention policy once. Returns how many jobs were deleted. */
  sweep(now = nowS()): number {
    const retention = this.config().retention;
    const rules: [string, number][] = [
      // Training runs (their checkpoints and exports) are kept until their owner deletes them.
      ["state = 'succeeded' AND kind != 'train' AND COALESCE(json_extract(params, '$.meta.hidden'), 0) != 1", retention.succeeded_days * 86400],
      ["state IN ('failed','cancelled') AND kind != 'train' AND COALESCE(json_extract(params, '$.meta.hidden'), 0) != 1", retention.failed_days * 86400],
      ["state IN ('succeeded','failed','cancelled') AND json_extract(params, '$.meta.hidden') = 1 AND COALESCE(json_extract(params, '$.meta.keep'), 0) != 1", retention.utility_hours * 3600],
    ];
    let deleted = 0;
    for (const [clause, age] of rules) {
      if (age <= 0) continue;
      const rows = this.ctx.db.all<JobRow>(`SELECT * FROM jobs WHERE ${clause} AND COALESCE(finished_at, created_at) < ? LIMIT 500`, now - age);
      for (const row of rows) {
        if (this.active.has(row.id)) continue;
        try {
          rmSync(this.dir(row.kind, row.id), { recursive: true, force: true });
        } catch {
          // An odd id from an older version: drop the row anyway.
        }
        this.ctx.db.run('DELETE FROM jobs WHERE id = ?', row.id);
        deleted += 1;
      }
    }
    return deleted;
  }

  /** Output directories that no job row points at (deleted by hand, or a crash between the two steps). */
  orphanDirs(): string[] {
    const orphans: string[] = [];
    for (const dir of new Set(Object.values(KIND_DIR))) {
      const root = join(this.ctx.paths.outputs, dir);
      if (!existsSync(root)) continue;
      for (const name of readdirSync(root)) {
        if (JOB_ID.test(name) && !this.get(name)) orphans.push(join(root, name));
      }
    }
    return orphans;
  }

  startSweeper(): void {
    this.incognitoSweeper = setInterval(() => {
      try {
        this.sweepIncognito();
      } catch (error) {
        this.ctx.log.warn({ error: errorMessage(error) }, 'incognito sweep failed');
      }
    }, INCOGNITO_SWEEP_MS);
    this.incognitoSweeper.unref();
    const tick = (): void => {
      try {
        const deleted = this.sweep();
        if (deleted) this.ctx.log.info({ deleted }, 'removed expired generator jobs');
      } catch (error) {
        this.ctx.log.warn({ error: errorMessage(error) }, 'job retention sweep failed');
      }
    };
    // Each sweep schedules the next with the interval configured at that moment, so a changed
    // `generators.retention.sweep_interval_s` applies from the next sweep on, without a restart.
    const arm = (): void => {
      if (this.stopping) return;
      this.sweeper = setTimeout(() => {
        tick();
        arm();
      }, this.config().retention.sweep_interval_s * 1000);
      this.sweeper.unref();
    };
    arm();
  }

  /** Shutdown: running and queued jobs keep their rows and are picked up by `recover()` at the next start. */
  stop(): void {
    this.stopping = true;
    if (this.sweeper) clearTimeout(this.sweeper);
    if (this.incognitoSweeper) clearInterval(this.incognitoSweeper);
    for (const entry of this.active.values()) {
      entry.ticket?.cancel('the server is shutting down');
      entry.abort.abort();
    }
    this.batches.closeAll();
  }
}
