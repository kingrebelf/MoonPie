import { appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import {
  BASE_MODELS, GGUF_QUANTS, METHOD_FORMATS, RUN_ORIGINS, TRAINING_METHODS, TrainingEstimateSchema, TrainingExportRequestSchema, TrainingRunRequestSchema,
  type AdapterInfo, type RunOrigin, type TrainingBase, type TrainingCheckpoint, type TrainingExport, type TrainingExportRequest, type TrainingInfo, type TrainingMetricPoint,
  type TrainingRun, type TrainingRunRequest, type TrainingRunState,
} from '@moonpie/shared';
import { z } from 'zod';
import { isAdmin, principalActor, type Principal } from '../../auth/principal.js';
import type { AppContext } from '../../context.js';
import { ApiError } from '../../http/errors.js';
import type { RouteContext } from '../../http/registry.js';
import type { PoolScheduler } from '../../pool/scheduler.js';
import type { WorkerEvent } from '../../pool/worker.js';
import { sseEvent } from '../../util/sse.js';
import { errorMessage, isRecord, nowS, writeFileAtomic } from '../../util/misc.js';
import { TERMINAL, type JobRecord, type JobService } from '../jobs.js';
import type { Caller, Generators } from '../kinds.js';
import { parseBody, type DatasetStore, type TrainingSettings } from './datasets.js';
import { baseInfo, estimateRun, paramsFromName, scratchParamsB, scratchShape } from './estimate.js';
import { JsonlTail, checkpointDirs, latestCheckpoint, readJsonFile, readJsonlSync, tailLines } from './files.js';
import { RUN_DIRS, RUN_FILES, TRAIN_OPS, exportFileKind, exportSpec, sampleGenerations, sampleSpec, trainSpec, withResumeCheckpoint, type DatasetFile, type ResolvedBase } from './worker-spec.js';

/** Chat templates a run may format conversations with (null: the base model's own). */
export const CHAT_TEMPLATES = ['chatml', 'llama-3.1', 'qwen-3', 'gemma-3', 'phi-4', 'mistral', 'alpaca', 'vicuna'];

export const SampleRequestSchema = z.object({
  prompts: z.array(z.string().min(1).max(4000)).min(1).max(8),
  checkpoint: z.number().int().min(0).optional(),
  compare_base: z.boolean().default(false),
  max_new_tokens: z.number().int().min(1).max(4096).default(256),
  temperature: z.number().min(0).max(2).default(0.7),
});

/** What `GET /runs/{id}` answers: the contract's run plus where its files are served. */
export type RunView = TrainingRun & { dir: string; resume_from: string | null; files_url: string; attempts: number };

/** The LLM library's register call (models/library.ts), as the training studio uses it. */
export interface ModelRegistrar {
  register(body: unknown, actor: Principal | null): Promise<{ model: { id: string } }>;
  /** A LoRA adapter GGUF as its own chat model on a managed base (models/library.ts `registerAdapter`). */
  registerAdapter(body: unknown, actor: Principal | null): Promise<{ model: { id: string }; applied: string; notes: string[] }>;
  /** Managed library models an adapter can run on. */
  adapterBases(): { id: string; label: string; arch: string | null }[];
  /** The directory registered GGUF files live in (`models/llm`). */
  llmDir(): string;
}

const STATE: Record<string, TrainingRunState> = { queued: 'queued', loading: 'queued', running: 'running', succeeded: 'succeeded', failed: 'failed', cancelled: 'cancelled' };
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** A metric line as the contract's point (unknown fields kept). */
function toPoint(row: Record<string, unknown>): TrainingMetricPoint | null {
  const step = num(row.step);
  if (step === null) return null;
  return { ...row, step, t: num(row.t) ?? num(row.time) ?? 0 } as TrainingMetricPoint;
}

/**
 * Training runs (`/v1/training/runs`): jobs of kind `train` (op `train`) on the training worker, one GPU each, for as
 * long as they train. The job row holds the request and the state; the worker's files in the run folder hold the rest
 * (`metrics.jsonl`, `samples.jsonl`, `run.json`, `checkpoint-<step>/`), so a run reads the same after a restart.
 * Exports, samples and dataset imports are hidden helper jobs of the same kind.
 */
export class TrainingRuns {
  /** The newest worker log lines per job (also appended to the job folder's `worker.log`). */
  private readonly logs = new Map<string, string[]>();
  private readonly metricsCache = new Map<string, { size: number; mtime: number; points: TrainingMetricPoint[] }>();

  constructor(
    private readonly ctx: AppContext,
    private readonly jobs: JobService,
    private readonly gen: Generators,
    private readonly pool: PoolScheduler,
    private readonly datasets: DatasetStore,
    private readonly settings: () => TrainingSettings,
    private readonly registrar: () => ModelRegistrar | null,
  ) {}

  private get model(): string {
    return this.settings().model;
  }

  // ---- read -----------------------------------------------------------------------------------------------

  /** A run the caller may see (helper jobs are not runs). */
  requireRun(principal: Principal, id: string): JobRecord {
    const record = this.jobs.require(principal, id, ['train'], 'Unknown training run');
    if (record.params.meta.run !== true) throw new ApiError(404, 'not_found', 'Unknown training run');
    return record;
  }

  request(record: JobRecord): TrainingRunRequest {
    const request = record.params.public as unknown as TrainingRunRequest;
    // An imported or mixed adapter learns its base when its job ends (adapter_config.json).
    const resolved = record.params.meta.base_resolved;
    if (this.originOf(record) !== 'train' && isRecord(resolved) && resolved.kind === 'hub' && typeof resolved.repo === 'string') return { ...request, base: { kind: 'hub', repo: resolved.repo } };
    return request;
  }

  /** `train`, or an adapter brought in (`import`) or combined (`mix`). */
  originOf(record: JobRecord): RunOrigin {
    const origin = record.params.meta.origin;
    return typeof origin === 'string' && (RUN_ORIGINS as readonly string[]).includes(origin) ? (origin as RunOrigin) : 'train';
  }

  /** The adapter's facts: reported by an import or mix, else read from a finished adapter run's adapter_config.json. */
  adapterInfo(record: JobRecord): AdapterInfo | null {
    const stored = record.params.meta.adapter_info;
    if (isRecord(stored) && typeof stored.base_model === 'string') return stored as unknown as AdapterInfo;
    if (record.state !== 'succeeded' || !this.isAdapterRun(record)) return null;
    const dir = this.weightsDir(record);
    const config = dir ? readJsonFile(join(dir, 'adapter_config.json')) : null;
    if (!dir || !config || typeof config.base_model_name_or_path !== 'string') return null;
    const targets = Array.isArray(config.target_modules) ? config.target_modules.map(String) : typeof config.target_modules === 'string' ? [config.target_modules] : [];
    let bytes = 0;
    try {
      bytes = statSync(join(dir, 'adapter_model.safetensors')).size;
    } catch {
      // not there (an older format): unknown size
    }
    return { base_model: config.base_model_name_or_path, peft_type: String(config.peft_type ?? 'LORA'), r: num(config.r), alpha: num(config.lora_alpha), target_modules: targets.sort(), bytes, source: `trained (${record.id})` };
  }

  /** Metric points of a run's `metrics.jsonl` (cached until the file changes). */
  points(record: JobRecord): TrainingMetricPoint[] {
    const file = join(this.jobs.dirOf(record), RUN_FILES.metrics);
    let stat;
    try {
      stat = statSync(file);
    } catch {
      return [];
    }
    const cached = this.metricsCache.get(record.id);
    if (cached && cached.size === stat.size && cached.mtime === stat.mtimeMs) return cached.points;
    const points = readJsonlSync(file).map(toPoint).filter((point): point is TrainingMetricPoint => point !== null);
    this.metricsCache.set(record.id, { size: stat.size, mtime: stat.mtimeMs, points });
    if (this.metricsCache.size > 64) this.metricsCache.delete(this.metricsCache.keys().next().value as string);
    return points;
  }

  /** Checkpoints with their eval loss (from the metrics) and the sample generations made at them. */
  private checkpoints(record: JobRecord, points: TrainingMetricPoint[]): TrainingCheckpoint[] {
    const dir = this.jobs.dirOf(record);
    const samples = new Map<number, { prompt: string; output: string }[]>();
    for (const row of readJsonlSync(join(dir, RUN_FILES.samples))) {
      const step = num(row.step);
      if (step === null || typeof row.prompt !== 'string') continue;
      const list = samples.get(step) ?? [];
      list.push({ ...row, prompt: row.prompt, output: typeof row.output === 'string' ? row.output : String(row.output ?? '') } as { prompt: string; output: string });
      samples.set(step, list);
    }
    const evalAt = (step: number): number | null => {
      let best: number | null = null;
      for (const point of points) if (point.step <= step && typeof point.eval_loss === 'number') best = point.eval_loss;
      return best;
    };
    const out: TrainingCheckpoint[] = checkpointDirs(dir).map((checkpoint) => ({ step: checkpoint.step, eval_loss: evalAt(checkpoint.step), at: checkpoint.at, ...(samples.has(checkpoint.step) ? { samples: samples.get(checkpoint.step) } : {}) }));
    // Samples taken at steps without a kept checkpoint (older ones are rotated out) still show.
    for (const [step, list] of samples) if (!out.some((checkpoint) => checkpoint.step === step)) out.push({ step, eval_loss: evalAt(step), at: 0, samples: list });
    return out.sort((a, b) => a.step - b.step);
  }

  private exportsOf(record: JobRecord): TrainingExport[] {
    const file = readJsonFile(join(this.jobs.dirOf(record), RUN_FILES.exports));
    return Array.isArray(file?.exports) ? (file.exports as TrainingExport[]) : [];
  }

  baseLabel(base: TrainingBase, request?: Pick<TrainingRunRequest, 'pretrain'>): string {
    if (base.kind === 'hub') return base.repo;
    if (base.kind === 'run') return `run ${base.run}`;
    return `new ${request?.pretrain?.preset ?? 'micro'} model`;
  }

  view(record: JobRecord): RunView {
    const request = this.request(record);
    const dir = this.jobs.dirOf(record);
    const info = readJsonFile(join(dir, RUN_FILES.run)) ?? {};
    const points = this.points(record);
    const last = points.at(-1) ?? null;
    const evals = points.map((point) => point.eval_loss).filter((value): value is number => typeof value === 'number');
    const step = last?.step ?? num(info.step) ?? 0;
    const total = num(info.total_steps) ?? num(info.max_steps);
    const running = record.state === 'running';
    let eta: number | null = num(info.eta_s);
    if (running && eta === null && total && step > 0 && record.startedAt) eta = Math.max(0, Math.round(((nowS() - record.startedAt) * (total - step)) / step));
    const gpus = record.gpu !== null ? [record.gpu] : Array.isArray(info.gpus) ? (info.gpus as number[]) : Array.isArray(request.gpus) ? request.gpus : [];
    const exportJob = typeof record.params.meta.export_job === 'string' && this.jobs.isActive(record.params.meta.export_job) ? record.params.meta.export_job : null;
    return {
      id: record.id,
      name: request.name ?? String(record.params.meta.name ?? record.id),
      method: request.method,
      state: STATE[record.state] ?? 'queued',
      request,
      base_label: typeof record.params.meta.base_label === 'string' ? record.params.meta.base_label : this.baseLabel(request.base, request),
      created_at: record.createdAt,
      started_at: record.startedAt,
      finished_at: record.finishedAt,
      error: record.error?.message ?? null,
      progress: record.progress,
      stage: record.message,
      step,
      total_steps: total,
      epoch: num(last?.epoch) ?? num(info.epoch),
      last,
      best_eval_loss: evals.length ? Math.min(...evals) : null,
      eta_s: running ? eta : null,
      gpus,
      trainable_params: num(info.trainable_params),
      total_params: num(info.total_params),
      checkpoints: this.checkpoints(record, points),
      exports: this.exportsOf(record),
      export_job: exportJob,
      owner: record.keyId ? `key:${record.keyId}` : record.userId ? `user:${record.userId}` : 'system',
      origin: this.originOf(record),
      adapter_info: this.adapterInfo(record),
      dir: relative(this.ctx.paths.outputs, dir),
      resume_from: request.resume_from ?? null,
      files_url: `/v1/jobs/${record.id}/files/`,
      attempts: record.params.attempts,
    };
  }

  list(principal: Principal, filter: { state?: string; limit: number; offset: number }): { total: number; runs: RunView[] } {
    const states: Record<string, string> = { queued: 'queued', running: 'running', succeeded: 'succeeded', failed: 'failed', cancelled: 'cancelled' };
    const state = filter.state ? states[filter.state] : undefined;
    if (filter.state && !state) throw new ApiError(400, 'invalid_request', 'unknown state');
    const page = this.jobs.list({ principal, kinds: ['train'], ...(state ? { state: state as JobRecord['state'] } : {}), limit: filter.limit, offset: filter.offset });
    const runs = page.jobs.filter((record) => record.params.meta.run === true).map((record) => this.view(record));
    return { total: page.total, runs };
  }

  // ---- create ---------------------------------------------------------------------------------------------

  /** What a run was started from (`meta.base_resolved`, set at creation). */
  baseOf(record: JobRecord): ResolvedBase {
    const stored = record.params.meta.base_resolved;
    if (isRecord(stored) && typeof stored.kind === 'string') return stored as unknown as ResolvedBase;
    const base = this.request(record).base;
    return base.kind === 'hub' ? { kind: 'hub', repo: base.repo } : { kind: 'scratch' };
  }

  /** Is this run's result a LoRA adapter (else whole weights in `model/`)? */
  isAdapterRun(record: JobRecord): boolean {
    const request = this.request(record);
    return request.adapter !== 'full' && request.method !== 'pretrain';
  }

  /**
   * The folder holding a run's trained weights: a checkpoint's, or the final one (`run.json` `final_dir`, else
   * `adapter/` or `model/`). Null when it is not on disk.
   */
  weightsDir(record: JobRecord, checkpoint?: number): string | null {
    const dir = this.jobs.dirOf(record);
    if (checkpoint !== undefined) return checkpointDirs(dir).find((entry) => entry.step === checkpoint)?.path ?? null;
    const info = readJsonFile(join(dir, RUN_FILES.run)) ?? {};
    const result = isRecord(info.result) ? info.result : {};
    const candidates = [record.params.result.final_dir, result.final_dir, info.final_dir, this.isAdapterRun(record) ? RUN_DIRS.adapter : RUN_DIRS.model, RUN_DIRS.adapter, RUN_DIRS.model];
    for (const value of candidates) {
      if (typeof value !== 'string' || !value) continue;
      const path = value.startsWith('/') ? value : join(dir, value);
      if ((path === dir || path.startsWith(`${dir}/`)) && existsSync(path)) return path;
    }
    return null;
  }

  /** The base as the worker takes it, and the run it came from. */
  resolveBase(principal: Principal, base: TrainingBase): { resolved: ResolvedBase; parent: JobRecord | null } {
    if (base.kind === 'hub') return { resolved: { kind: 'hub', repo: base.repo, ...(base.revision ? { revision: base.revision } : {}) }, parent: null };
    if (base.kind === 'scratch') return { resolved: { kind: 'scratch' }, parent: null };
    const parent = this.requireRun(principal, base.run);
    if (parent.state !== 'succeeded') throw new ApiError(409, 'conflict', `Run ${parent.id} has not finished successfully; it cannot be a base`);
    const weights = this.weightsDir(parent);
    if (!weights) throw new ApiError(409, 'conflict', `Run ${parent.id} has no final model on disk to build on`);
    // A LoRA adapter names its own base (the worker reads it); `adapter_of` is for display and estimates.
    const parentBase = this.baseOf(parent);
    const adapterOf = parentBase.kind === 'hub' ? parentBase.repo : parentBase.kind === 'local' ? (parentBase.adapter_of?.repo ?? parentBase.path) : null;
    return { resolved: this.isAdapterRun(parent) && adapterOf ? { kind: 'local', path: weights, adapter_of: { repo: adapterOf } } : { kind: 'local', path: weights }, parent };
  }

  /** Every check a run request passes before it is queued; returns what the job is made of. */
  private prepare(principal: Principal, request: TrainingRunRequest): { spec: Record<string, unknown>; meta: Record<string, unknown> } {
    // Method and base.
    if (request.base.kind === 'scratch' && request.method !== 'pretrain') throw new ApiError(422, 'invalid_request', 'base.kind scratch (a new model) is only for method pretrain', { param: 'base' });
    if (request.method === 'pretrain' && request.base.kind === 'hub') throw new ApiError(422, 'invalid_request', 'method pretrain builds a new model (base.kind scratch); to keep training a Hub model on raw text use method cpt', { param: 'method' });
    if (request.method === 'distill' && request.options.distill_mode === 'logits' && !request.options.teacher_hf) throw new ApiError(422, 'invalid_request', 'options.teacher_hf: distillation by probabilities needs a Hugging Face teacher with the same tokenizer', { param: 'options.teacher_hf' });
    if (request.base.kind === 'scratch' && request.adapter !== 'full') throw new ApiError(422, 'invalid_request', 'a model built from scratch trains all its weights: use adapter full', { param: 'adapter' });
    // The export, when asked for at creation.
    if (request.export?.register && !isAdmin(principal)) throw new ApiError(403, 'forbidden', 'Only admins may add a trained model to the LLM library (export.register)', { param: 'export.register' });
    if (request.export?.register_adapter && !isAdmin(principal)) throw new ApiError(403, 'forbidden', 'Only admins may add an adapter to the LLM library (export.register_adapter)', { param: 'export.register_adapter' });
    if (request.export?.adapter_gguf && (request.adapter === 'full' || request.method === 'pretrain')) throw new ApiError(422, 'invalid_request', 'export.adapter_gguf: a run that trains all weights has no LoRA adapter', { param: 'export.adapter_gguf' });
    // GPUs: one per run in this version.
    let gpu: Record<string, unknown> | null = null;
    if (Array.isArray(request.gpus)) {
      if (request.gpus.length > 1) throw new ApiError(422, 'invalid_request', 'gpus: one GPU per run for now; multi-GPU (DDP) runs are not supported yet', { param: 'gpus' });
      const eligible = this.pool.model(this.model)?.eligible ?? [];
      const wanted = request.gpus[0] as number;
      if (!eligible.includes(wanted)) throw new ApiError(422, 'invalid_request', `gpus: GPU ${wanted} cannot run training here (eligible: ${eligible.join(', ') || 'none'})`, { param: 'gpus' });
      gpu = { exclude_gpus: eligible.filter((index) => index !== wanted) };
    }
    // Datasets: ready, the caller's, of a format the method trains on.
    const allowed = METHOD_FORMATS[request.method];
    const ids = [...new Set(request.datasets)];
    const files: DatasetFile[] = ids.map((id) => {
      const { file, row } = this.datasets.fileFor(principal, id);
      if (!allowed.includes(file.format)) throw new ApiError(422, 'invalid_request', `Dataset ${row.name} is ${file.format}; ${request.method} trains on ${allowed.join(', ')}`, { param: 'datasets' });
      return file;
    });
    let evalFile: DatasetFile | null = null;
    if (request.eval_dataset) {
      const { file, row } = this.datasets.fileFor(principal, request.eval_dataset);
      if (!allowed.includes(file.format)) throw new ApiError(422, 'invalid_request', `Eval dataset ${row.name} is ${file.format}; ${request.method} trains on ${allowed.join(', ')}`, { param: 'eval_dataset' });
      evalFile = file;
    }
    const { resolved, parent } = this.resolveBase(principal, request.base);
    // Continuing an earlier run: its newest checkpoint.
    let resumeCheckpoint: string | null = null;
    if (request.resume_from) {
      const source = this.requireRun(principal, request.resume_from);
      if (this.jobs.isActive(source.id)) throw new ApiError(409, 'conflict', `Run ${source.id} is still active; cancel it before resuming it`);
      const latest = latestCheckpoint(this.jobs.dirOf(source));
      if (!latest) throw new ApiError(409, 'conflict', `Run ${source.id} saved no checkpoint to resume from`);
      resumeCheckpoint = latest.path;
    }
    const spec = trainSpec(request, { datasets: files, evalFile, base: resolved, resumeCheckpoint });
    const meta: Record<string, unknown> = {
      name: request.name,
      run: true,
      datasets: [...ids, ...(request.eval_dataset ? [request.eval_dataset] : [])],
      base_label: parent ? `${this.request(parent).name} (${parent.id})` : this.baseLabel(request.base, request),
      // A run waits for its GPU as long as it takes (jobs.ts).
      wait_forever: true,
      register_allowed: isAdmin(principal),
      base_resolved: resolved,
      ...(gpu ? { gpu } : {}),
      ...(request.resume_from ? { resume_from: request.resume_from } : {}),
    };
    return { spec, meta };
  }

  create(caller: Caller & { principal: Principal }, body: unknown): RunView {
    const request = parseBody(TrainingRunRequestSchema, body);
    const { spec, meta } = this.prepare(caller.principal, request);
    this.jobs.admit(caller.principal, 'train', this.model, 1);
    const record = this.gen.trainJob(caller, { model: this.model, op: TRAIN_OPS.train, spec, public: request as unknown as Record<string, unknown>, meta, lease: true });
    return this.view(record);
  }

  /** `POST /runs/{id}/resume`: a new run with the same settings (or patched ones) from this run's newest checkpoint. */
  resume(caller: Caller & { principal: Principal }, id: string, body: unknown): RunView {
    const source = this.requireRun(caller.principal, id);
    const patch = isRecord(body) ? body : {};
    const request = this.request(source);
    const merged: Record<string, unknown> = { ...request, ...patch, resume_from: source.id };
    for (const key of ['hyper', 'options', 'lora'] as const) if (isRecord(patch[key])) merged[key] = { ...(request[key] as Record<string, unknown>), ...(patch[key] as Record<string, unknown>) };
    if (patch.name === undefined) merged.name = `${request.name} (resumed)`.slice(0, 120);
    return this.create(caller, merged);
  }

  async cancel(principal: Principal, id: string): Promise<RunView> {
    const record = this.requireRun(principal, id);
    await this.jobs.cancel(record.id);
    return this.view(this.jobs.get(record.id) ?? record);
  }

  remove(principal: Principal, id: string): { id: string; deleted: true } {
    const record = this.requireRun(principal, id);
    this.jobs.remove(record);
    this.logs.delete(record.id);
    this.metricsCache.delete(record.id);
    return { id: record.id, deleted: true };
  }

  // ---- metrics and logs -----------------------------------------------------------------------------------

  metrics(principal: Principal, id: string, after: number, limit: number): Record<string, unknown> {
    const record = this.requireRun(principal, id);
    const points = this.points(record).filter((point) => point.step > after);
    return { object: 'list', id: record.id, state: STATE[record.state], points: points.slice(0, limit), more: points.length > limit, done: TERMINAL.includes(record.state) };
  }

  /** Server-sent events: the points after `after`, then each new one as the worker appends it; ends with the run. */
  streamMetrics(rc: RouteContext, principal: Principal, id: string, after: number): void {
    const record = this.requireRun(principal, id);
    const file = join(this.jobs.dirOf(record), RUN_FILES.metrics);
    rc.reply.hijack();
    const res = rc.reply.raw;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
    const tail = new JsonlTail(file);
    let lastStep = after;
    let closed = false;
    const push = (): void => {
      for (const row of tail.read()) {
        const point = toPoint(row);
        if (!point || point.step <= lastStep) continue;
        lastStep = point.step;
        // Unnamed events: an EventSource's `onmessage` gets each point.
        res.write(sseEvent(point));
      }
    };
    // Replaced below once the timers exist; a finished run ends the stream before that (SEC-36: `finish` used to
    // call the later `const cleanup` while it was still uninitialised).
    let cleanup = (): void => {
      closed = true;
    };
    const finish = (): void => {
      if (closed) return;
      push();
      const current = this.jobs.get(record.id) ?? record;
      res.end(sseEvent({ type: 'done', state: STATE[current.state], error: current.error?.message ?? null }, 'done'));
      cleanup();
    };
    push();
    if (!this.jobs.isActive(record.id)) {
      finish();
      return;
    }
    const poll = setInterval(push, 1000);
    const beat = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
    const unsubscribe = this.jobs.subscribe(record.id, (event) => {
      if (event.type === 'done') finish();
      else if (event.type === 'state') res.write(sseEvent({ type: 'state', state: STATE[event.state] }, 'state'));
    });
    cleanup = (): void => {
      closed = true;
      clearInterval(poll);
      clearInterval(beat);
      unsubscribe();
    };
    res.on('close', cleanup);
  }

  /** Every worker event of every `train` job: log lines into the ring and the folder's `worker.log`. */
  onWorkerEvent(record: JobRecord, event: WorkerEvent): void {
    if (event.type !== 'log' || event.keepalive === true || typeof event.message !== 'string') return;
    const level = typeof event.level === 'string' ? event.level : 'info';
    const line = `${new Date().toISOString()} ${level.toUpperCase()} ${event.message}`;
    const ring = this.logs.get(record.id) ?? [];
    ring.push(line);
    const keep = this.settings().log_lines;
    if (ring.length > keep) ring.splice(0, ring.length - keep);
    this.logs.set(record.id, ring);
    try {
      const dir = this.jobs.dirOf(record);
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, RUN_FILES.log), `${line}\n`);
    } catch {
      // the folder went away (the job was deleted): the ring still has it
    }
  }

  logs_(principal: Principal, id: string, tail: number): Record<string, unknown> {
    const record = this.jobs.require(principal, id, ['train'], 'Unknown training run');
    const ring = this.logs.get(record.id);
    const lines = ring && ring.length > 0 ? ring.slice(-tail) : tailLines(join(this.jobs.dirOf(record), RUN_FILES.log), tail);
    return { object: 'list', id: record.id, state: STATE[record.state], source: ring && ring.length > 0 ? 'memory' : 'file', lines };
  }

  /** A run picked up again (server restart, worker crash): continue from its newest checkpoint. */
  resumeSpec(record: JobRecord): void {
    if (record.params.op !== TRAIN_OPS.train && record.params.meta.logical_op !== TRAIN_OPS.train) return;
    if (record.params.meta.run !== true) return;
    const latest = latestCheckpoint(this.jobs.dirOf(record));
    if (!latest) return;
    record.params.spec = withResumeCheckpoint(record.params.spec, latest.path);
    record.params.meta.resumed_at_step = latest.step;
  }

  // ---- sample ---------------------------------------------------------------------------------------------

  /** `POST /runs/{id}/sample`: generations of the trained model (and the base); waits up to `waitS` for them. */
  async sample(caller: Caller & { principal: Principal }, id: string, body: unknown, waitS: number): Promise<Record<string, unknown>> {
    const run = this.requireRun(caller.principal, id);
    const input = parseBody(SampleRequestSchema, body);
    const dir = this.jobs.dirOf(run);
    if (input.checkpoint !== undefined && !checkpointDirs(dir).some((checkpoint) => checkpoint.step === input.checkpoint)) throw new ApiError(404, 'not_found', `Run ${run.id} has no checkpoint at step ${input.checkpoint}`);
    if (input.checkpoint === undefined && run.state !== 'succeeded') {
      if (!latestCheckpoint(dir)) throw new ApiError(409, 'conflict', 'The run has no trained weights yet: wait for a checkpoint or for it to finish');
    }
    const job = this.startSample(caller, run, input);
    let done: JobRecord;
    try {
      done = await this.jobs.wait(job.id, waitS * 1000);
    } catch {
      return { object: 'training.sample', job_id: job.id, state: 'running', samples: [], status_url: `/v1/jobs/${job.id}` };
    }
    return this.sampleResult(done);
  }

  /** Queue a hidden `sample` job on a run's weights (no limit on the prompts: the course exams use it). */
  startSample(caller: Caller & { principal: Principal }, run: JobRecord, input: { prompts: string[]; checkpoint?: number; compare_base: boolean; max_new_tokens: number; temperature: number }): JobRecord {
    const dir = this.jobs.dirOf(run);
    this.jobs.admit(caller.principal, 'train', this.model, 1);
    const checkpoint = input.checkpoint ?? (run.state !== 'succeeded' ? latestCheckpoint(dir)?.step : undefined);
    const weights = this.weightsDir(run, checkpoint);
    if (!weights) throw new ApiError(409, 'conflict', 'The trained weights of this run are not on disk');
    const request = this.request(run);
    const spec = sampleSpec({
      weights: this.isAdapterRun(run) ? { adapter_dir: weights } : { model_dir: weights },
      base: this.baseOf(run),
      prompts: input.prompts,
      maxNewTokens: input.max_new_tokens,
      temperature: input.temperature,
      compareBase: input.compare_base,
      ...(request.system_prompt !== undefined ? { systemPrompt: request.system_prompt } : {}),
      chatTemplate: request.chat_template,
      maxSeqLen: request.hyper.max_seq_len,
      loadIn4bit: request.adapter === 'qlora',
    });
    return this.gen.trainJob(caller, { model: this.model, op: TRAIN_OPS.sample, spec, meta: { hidden: true, parent_id: run.id, name: `Samples of ${run.id}`, ...(checkpoint !== undefined ? { checkpoint } : {}) }, lease: true });
  }

  /** `{samples: [{prompt, output, base?}], checkpoint?}` (what the studio reads), with the job's id and state. */
  sampleResult(job: JobRecord): Record<string, unknown> {
    const checkpoint = typeof job.params.meta.checkpoint === 'number' ? { checkpoint: job.params.meta.checkpoint } : {};
    if (job.state !== 'succeeded') return { object: 'training.sample', job_id: job.id, state: job.state, error: job.error, samples: [], ...checkpoint };
    let file: unknown = null;
    const path = this.jobs.file(job, 'samples.json');
    if (path) {
      try {
        file = JSON.parse(readFileSync(path, 'utf8')) as unknown;
      } catch {
        file = null;
      }
    }
    const prompts = Array.isArray(job.params.spec.prompts) ? (job.params.spec.prompts as unknown[]) : [];
    const samples = sampleGenerations(job.params.result, file).map((entry, index) => {
      const row = isRecord(entry) ? entry : { output: entry };
      const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
      const base = text(row.base) ?? text(row.base_output);
      return { prompt: text(row.prompt) ?? String(prompts[index] ?? ''), output: text(row.output) ?? text(row.text) ?? '', ...(base !== undefined ? { base } : {}) };
    });
    return { object: 'training.sample', job_id: job.id, state: job.state, samples, ...checkpoint };
  }

  // ---- export ---------------------------------------------------------------------------------------------

  /** `POST /runs/{id}/export`: merge, convert, quantize (an export job); with `register`, add the first GGUF to the LLM library. */
  export(caller: Caller & { principal: Principal }, id: string, body: unknown): Record<string, unknown> {
    const run = this.requireRun(caller.principal, id);
    const request = parseBody(TrainingExportRequestSchema, body);
    if (request.register && !isAdmin(caller.principal)) throw new ApiError(403, 'forbidden', 'Only admins may add a trained model to the LLM library (register)', { param: 'register' });
    this.checkAdapterExport(run, request, caller.principal);
    const job = this.startExport(run, request, caller, request.register);
    return { object: 'training.export', job_id: job.id, state: job.state, status_url: `/v1/jobs/${job.id}`, run: this.view(this.jobs.get(run.id) ?? run) };
  }

  /** The adapter GGUF and its library entry: an adapter run, an admin, a managed base that exists. */
  private checkAdapterExport(run: JobRecord, request: TrainingExportRequest, principal: Principal | null): void {
    if (request.adapter_gguf && !this.isAdapterRun(run)) throw new ApiError(422, 'invalid_request', 'adapter_gguf: this run trained all weights; only LoRA runs have an adapter to convert', { param: 'adapter_gguf' });
    const target = request.register_adapter;
    if (!target) return;
    if (principal && !isAdmin(principal)) throw new ApiError(403, 'forbidden', 'Only admins may add an adapter to the LLM library (register_adapter)', { param: 'register_adapter' });
    if (!request.adapter_gguf) throw new ApiError(422, 'invalid_request', 'register_adapter needs adapter_gguf: true (the adapter GGUF is what chat loads)', { param: 'register_adapter' });
    const base = this.ctx.models.all().find((model) => model.id === target.base_model);
    if (!base) throw new ApiError(422, 'invalid_request', `register_adapter.base_model: no library model named ${target.base_model}`, { param: 'register_adapter.base_model' });
    if (base.type !== 'llama-server') throw new ApiError(422, 'invalid_request', `register_adapter.base_model: ${target.base_model} is not a managed (llama-server) model`, { param: 'register_adapter.base_model' });
  }

  private startExport(run: JobRecord, request: TrainingExportRequest, caller: Caller, register: boolean, owner?: { keyId: string | null; userId: string | null }): JobRecord {
    const dir = this.jobs.dirOf(run);
    if (request.checkpoint !== undefined) {
      if (!checkpointDirs(dir).some((checkpoint) => checkpoint.step === request.checkpoint)) throw new ApiError(404, 'not_found', `Run ${run.id} has no checkpoint at step ${request.checkpoint}`);
    } else if (run.state !== 'succeeded') throw new ApiError(409, 'conflict', 'Only a finished run can be exported (or name one of its checkpoints)');
    const active = run.params.meta.export_job;
    if (typeof active === 'string' && this.jobs.isActive(active)) throw new ApiError(409, 'conflict', `An export of this run is already running (${active})`);
    if (request.gguf.length > 0 && !request.merged) throw new ApiError(422, 'invalid_request', 'GGUF files are made from the merged model: set merged true', { param: 'merged' });
    if (!request.merged && !request.adapter && request.gguf.length === 0 && !request.adapter_gguf) throw new ApiError(422, 'invalid_request', 'Nothing to export: ask for merged, gguf, adapter or adapter_gguf', { param: 'merged' });
    if (!owner) this.jobs.admit(caller.principal, 'train', this.model, 1);
    const spec = exportSpec({ runDir: dir, base: this.baseOf(run), adapter: this.request(run).adapter, maxSeqLen: this.request(run).hyper.max_seq_len, request });
    const job = this.gen.trainJob(caller, {
      model: this.model,
      op: TRAIN_OPS.export,
      spec,
      public: request as unknown as Record<string, unknown>,
      // Kept until the run is deleted (`keep`); the run lists what it made.
      meta: {
        hidden: true, keep: true, parent_id: run.id, name: `Export of ${run.id}`, export: true, register, model_id: request.model_id ?? null, label: request.label ?? null,
        // Started by itself at the end of a run: only when an admin asked for the run.
        register_adapter: request.register_adapter && (!owner || run.params.meta.register_allowed === true) ? request.register_adapter : null,
      },
      lease: true,
      ...(owner ? { owner } : {}),
    });
    this.jobs.patchMeta(run, { export_job: job.id });
    return job;
  }

  /** An export job ended: list its files on the run, and register the first GGUF when asked. Once per export. */
  async finishExport(job: JobRecord): Promise<void> {
    if (job.params.meta.export !== true || job.params.meta.finalized === true) return;
    const runId = job.params.meta.parent_id;
    const run = typeof runId === 'string' ? this.jobs.get(runId) : null;
    if (!run) return;
    this.jobs.patchMeta(job, { finalized: true });
    if (run.params.meta.export_job === job.id) this.jobs.patchMeta(run, { export_job: null });
    if (job.state !== 'succeeded') return;
    const at = job.finishedAt ?? nowS();
    const made: (TrainingExport & { job_id: string; url: string; register_error?: string; register_notes?: string[] })[] = [];
    // Merged weights and adapters are folders of files: one entry per top folder.
    const folders = new Map<string, { kind: 'adapter' | 'merged'; bytes: number }>();
    for (const file of job.params.files) {
      const name = file.name;
      const ggufKind = exportFileKind(name);
      if (ggufKind) {
        const quant = GGUF_QUANTS.find((q) => name.toLowerCase().includes(q)) ?? /(?:^|[-_.])((?:i?q\d[a-z0-9_]*)|f16|bf16)\.gguf$/i.exec(name)?.[1]?.toLowerCase();
        made.push({ kind: ggufKind, ...(quant ? { quant } : {}), file: name, bytes: file.bytes ?? 0, at, job_id: job.id, url: `/v1/jobs/${job.id}/files/${name}` });
        continue;
      }
      const top = name.includes('/') ? (name.split('/')[0] as string) : name;
      const kind = /adapter|lora/i.test(top) ? 'adapter' : 'merged';
      const entry = folders.get(top) ?? { kind, bytes: 0 };
      entry.bytes += file.bytes ?? 0;
      folders.set(top, entry);
    }
    for (const [top, entry] of folders) made.unshift({ kind: entry.kind, file: top, bytes: entry.bytes, at, job_id: job.id, url: `/v1/jobs/${job.id}/files/${top}` });
    const firstGguf = made.find((entry) => entry.kind === 'gguf');
    if (job.params.meta.register === true && firstGguf) {
      try {
        firstGguf.model_id = await this.register(job, run, firstGguf.file);
      } catch (error) {
        firstGguf.register_error = errorMessage(error);
        this.ctx.log.warn({ job: job.id, run: run.id, error: errorMessage(error) }, 'could not add the exported model to the LLM library');
      }
    }
    const adapterGguf = made.find((entry) => entry.kind === 'adapter_gguf');
    const target = job.params.meta.register_adapter;
    if (adapterGguf && isRecord(target) && typeof target.base_model === 'string') {
      try {
        const result = await this.registerAdapter(job, run, adapterGguf.file, target);
        adapterGguf.model_id = result.model.id;
        adapterGguf.register_notes = result.notes;
      } catch (error) {
        adapterGguf.register_error = errorMessage(error);
        this.ctx.log.warn({ job: job.id, run: run.id, error: errorMessage(error) }, 'could not add the exported adapter to the LLM library');
      }
    }
    const file = join(this.jobs.dirOf(run), RUN_FILES.exports);
    const existing = readJsonFile(file);
    const list = Array.isArray(existing?.exports) ? (existing.exports as unknown[]) : [];
    writeFileAtomic(file, JSON.stringify({ exports: [...list, ...made] }, null, 1), 0o640);
  }

  /**
   * Add an exported GGUF to the LLM library. The file is hard-linked into `models/llm` under a name of its own (so it
   * survives the run being deleted and never clashes with another run's `model-q4_k_m.gguf`); a symlink when the
   * two directories are on different file systems.
   */
  private async register(job: JobRecord, run: JobRecord, name: string): Promise<string> {
    const registrar = this.registrar();
    if (!registrar) throw new Error('the model library is not available');
    const source = this.jobs.file(job, name);
    if (!source) throw new Error(`${name} is missing`);
    const request = this.request(run);
    const wanted = typeof job.params.meta.model_id === 'string' ? job.params.meta.model_id : `${request.name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'trained'}-${run.id.slice(3, 9)}`;
    const llmDir = registrar.llmDir();
    mkdirSync(llmDir, { recursive: true });
    const target = join(llmDir, `${wanted}-${basename(name)}`);
    if (!existsSync(target)) {
      try {
        linkSync(source, target);
      } catch {
        symlinkSync(source, target);
      }
    }
    const label = typeof job.params.meta.label === 'string' ? job.params.meta.label : `${request.name} (trained)`;
    const result = await registrar.register({ source: { kind: 'path', path: target }, id: wanted, label, template: 'auto' }, null);
    this.ctx.audit.record({ action: 'training.register', actor: null, target: result.model.id, detail: { run: run.id, export: job.id, file: basename(target) } });
    return result.model.id;
  }

  /** Add an exported adapter GGUF to the LLM library on its base (the library links the file into models/llm). */
  private async registerAdapter(job: JobRecord, run: JobRecord, name: string, target: Record<string, unknown>): Promise<{ model: { id: string }; notes: string[] }> {
    const registrar = this.registrar();
    if (!registrar) throw new Error('the model library is not available');
    const source = this.jobs.file(job, name);
    if (!source) throw new Error(`${name} is missing`);
    const request = this.request(run);
    const slug = (text: string, max: number): string => text.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max);
    const wanted = typeof target.model_id === 'string' ? target.model_id : `${slug(String(target.base_model), 30)}-${slug(request.name, 24) || 'lora'}-${run.id.slice(3, 9)}`;
    const label = typeof target.label === 'string' && target.label ? target.label : `${String(target.base_model)} + ${request.name}`.slice(0, 200);
    const result = await registrar.registerAdapter({ base: target.base_model, gguf: source, id: wanted, label, scale: typeof target.scale === 'number' ? target.scale : 1, link: 'hardlink' }, null);
    this.ctx.audit.record({ action: 'training.register_adapter', actor: null, target: result.model.id, detail: { run: run.id, export: job.id, base: target.base_model } });
    return result;
  }

  /** A run ended: start its export when the request asked for one at creation. */
  onRunDone(run: JobRecord): void {
    if (run.params.meta.run !== true || run.state !== 'succeeded') return;
    const request = this.request(run);
    if (!request.export || run.params.meta.auto_export) return;
    this.jobs.patchMeta(run, { auto_export: true });
    try {
      this.startExport(run, request.export, { principal: null, cls: run.cls }, request.export.register && run.params.meta.register_allowed === true, { keyId: run.keyId, userId: run.userId });
    } catch (error) {
      this.jobs.patchMeta(run, { auto_export: `failed: ${errorMessage(error)}` });
      this.ctx.log.warn({ run: run.id, error: errorMessage(error) }, 'could not start the export a training run asked for');
    }
  }

  // ---- estimate and info ----------------------------------------------------------------------------------

  /** `POST /estimate`: VRAM, steps and minutes for a draft (datasets optional). */
  estimate(principal: Principal, body: unknown): Record<string, unknown> {
    const draft = parseBody(TrainingEstimateSchema, body);
    let paramsB: number | null = null;
    let activeB: number | undefined;
    let moe = false;
    let context: number | undefined;
    let hidden: number | undefined;
    if (draft.base.kind === 'hub') {
      const known = baseInfo(draft.base.repo);
      paramsB = known?.params_b ?? paramsFromName(draft.base.repo);
      activeB = known?.active_b;
      moe = known?.moe === true;
      context = known?.context;
    } else if (draft.base.kind === 'run') {
      const parent = this.requireRun(principal, draft.base.run);
      const info = readJsonFile(join(this.jobs.dirOf(parent), RUN_FILES.run)) ?? {};
      const total = num(info.total_params);
      const parentBase = this.request(parent).base;
      paramsB = total ? total / 1e9 : parentBase.kind === 'hub' ? (baseInfo(parentBase.repo)?.params_b ?? paramsFromName(parentBase.repo)) : null;
    } else {
      const shape = scratchShape(draft.pretrain);
      paramsB = scratchParamsB(shape);
      hidden = shape.hidden;
      context = shape.context;
    }
    if (paramsB === null) throw new ApiError(422, 'invalid_request', 'The size of this base model is unknown: pick one of the suggested bases or a repo whose name says its size (for example "-7B")', { param: 'base' });
    let rows: number | null = null;
    let tokens: number | null = null;
    if (draft.datasets?.length) {
      rows = 0;
      tokens = 0;
      for (const id of new Set(draft.datasets)) {
        const view = this.datasets.get(principal, id);
        rows += view.rows;
        tokens += view.tokens_est;
      }
    }
    const gpuGb = this.gpuGb();
    const result = estimateRun({
      method: draft.method, adapter: draft.adapter, paramsB, ...(activeB !== undefined ? { activeB } : {}), moe, ...(hidden ? { hidden } : {}), ...(context ? { context } : {}),
      batchSize: draft.hyper.batch_size, gradAccum: draft.hyper.grad_accum, maxSeqLen: draft.hyper.max_seq_len, epochs: draft.hyper.epochs, maxSteps: draft.hyper.max_steps,
      evalSplit: draft.eval_dataset ? 0 : draft.hyper.eval_split, packing: draft.hyper.packing, loraR: draft.lora.r, numGenerations: draft.options.num_generations, rows, tokens,
      ...(gpuGb ? { gpuGb } : {}),
    });
    return { ...result, params_b: Math.round(paramsB * 1000) / 1000, rows, tokens_est: tokens };
  }

  /** Usable GB of the smallest GPU training may use (a little under its size). */
  private gpuGb(): number | null {
    const eligible = this.pool.model(this.model)?.eligible;
    const gpus = this.pool.snapshot().gpus.filter((gpu) => !eligible || eligible.includes(gpu.index));
    if (gpus.length === 0) return null;
    return Math.round((Math.min(...gpus.map((gpu) => gpu.vram_total_mb)) / 1024) * 0.97 * 10) / 10;
  }

  /** `GET /info`: what can be trained here. */
  async info(principal: Principal): Promise<TrainingInfo & Record<string, unknown>> {
    const installed = this.pool.hasGenerator(this.model);
    const snapshot = this.pool.snapshot();
    const eligible = this.pool.model(this.model)?.eligible ?? [];
    // Busy: something is working on the GPU right now (a run, another model's job, or a model loading onto it); a run
    // would wait for it. Models that are only loaded and idle are not busy: the pool moves them off when a run starts.
    const training = new Set(snapshot.replicas.filter((replica) => replica.busy > 0 || replica.state === 'loading').flatMap((replica) => replica.gpus));
    const gpus = snapshot.gpus
      .filter((gpu) => !installed || eligible.includes(gpu.index))
      .map((gpu) => ({
        index: gpu.index,
        name: gpu.name,
        vram_mb: gpu.vram_total_mb,
        free_mb: gpu.vram_free_mb ?? Math.max(0, gpu.vram_total_mb - gpu.vram_used_mb),
        busy: training.has(gpu.index),
        // Volta (V100) and older have no bfloat16; Ampere and newer do.
        bf16: /A100|A10|A30|A40|A6000|H100|H200|L4|L40|RTX (30|40|50)\d{2}|RTX A\d/i.test(gpu.name) && !/V100|P100|T4/i.test(gpu.name),
      }));
    const unhealthy = this.pool.unhealthyReason(this.model);
    const detail = !installed ? 'The training worker is not installed (pool model `train`): see docs/TRAINING.md.' : unhealthy ? `The training worker is unavailable: ${unhealthy}` : gpus.length === 0 ? 'No GPU may run training.' : null;
    const teachers = this.ctx.models
      .list()
      .filter((model) => !model.embeddings && this.ctx.models.allowedFor(this.ctx.accounts.models(principal), model))
      .map((model) => ({ id: model.id, label: model.label || model.id }));
    return {
      available: detail === null,
      detail,
      gpus,
      base_models: BASE_MODELS,
      methods: TRAINING_METHODS,
      teachers,
      chat_templates: CHAT_TEMPLATES,
      versions: await this.versions(),
      can_register: isAdmin(principal),
      adapter_bases: isAdmin(principal) ? (this.registrar()?.adapterBases() ?? []) : [],
      owner: principalActor(principal),
    };
  }

  private cachedVersions: { at: number; value: Record<string, string> } | null = null;

  /** Library versions the worker reports (`/health` details `versions`) while a process is up; cached a minute. */
  private async versions(): Promise<Record<string, string>> {
    if (this.cachedVersions && Date.now() - this.cachedVersions.at < 60_000) return this.cachedVersions.value;
    const client = this.pool.cpuWorker(this.model);
    let value: Record<string, string> = this.cachedVersions?.value ?? {};
    if (client) {
      try {
        const health = await client.health(2000);
        const details = isRecord(health.details) ? health.details : {};
        const versions = isRecord(details.versions) ? details.versions : {};
        value = Object.fromEntries(Object.entries(versions).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
        if (typeof health.version === 'string') value.worker = health.version;
      } catch {
        // keep what was known
      }
    }
    this.cachedVersions = { at: Date.now(), value };
    return value;
  }
}
