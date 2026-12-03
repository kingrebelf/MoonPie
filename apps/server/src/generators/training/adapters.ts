import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ADAPTER_MIX_INFO, ADAPTER_UPLOAD_MAX_BYTES, AdapterImportSchema, AdapterMixSchema, AdapterUploadSchema, HyperSchema, LoraSchema, MethodOptionsSchema, sameBaseModel,
  type TrainingRunRequest,
} from '@moonpie/shared';
import { isAdmin, type Principal } from '../../auth/principal.js';
import type { AppContext } from '../../context.js';
import { ApiError } from '../../http/errors.js';
import { errorMessage, isRecord } from '../../util/misc.js';
import type { JobRecord, JobService } from '../jobs.js';
import type { Caller, Generators } from '../kinds.js';
import { parseBody, type TrainingSettings } from './datasets.js';
import { readJsonFile } from './files.js';
import type { RunView, TrainingRuns } from './runs.js';
import { TRAIN_OPS, adapterImportSpec, adapterMixSpec, adapterResult } from './worker-spec.js';

/** Files of an upload, as the worker matches them by name (a zip, or the adapter's files). */
const UPLOAD_NAME = /^(?:[\w.-]+\.zip|adapter_config\.json|[\w.-]+\.safetensors|tokenizer\.json|tokenizer_config\.json|special_tokens_map\.json|tokenizer\.model|vocab\.json|merges\.txt|added_tokens\.json|chat_template\.jinja|chat_template\.json|README\.md)$/;
const PICKLE = /\.(bin|pt|pth|pkl|pickle|ckpt)$/i;

/**
 * The request a run-like adapter record carries, so everything that reads a run (the studio, `base: {kind: "run"}`,
 * sample, export, estimate) reads it too: a LoRA (`qlora`: Try it and the merge load the base in 4 bits, as for a
 * trained QLoRA run) on the adapter's base, with no data of its own.
 */
export function adapterRequest(name: string, base: string | null, facts?: { r?: number | null; alpha?: number | null }): TrainingRunRequest {
  const lora = LoraSchema.safeParse({ ...(facts?.r ? { r: facts.r } : {}), ...(facts?.alpha && Number.isInteger(facts.alpha) ? { alpha: facts.alpha } : {}) });
  return {
    name,
    method: 'sft',
    // Filled in from adapter_config.json when the job ends (TrainingRuns.request reads meta.base_resolved).
    base: { kind: 'hub', repo: base ?? 'unknown/adapter-base' },
    adapter: 'qlora',
    lora: lora.success ? lora.data : LoraSchema.parse({}),
    datasets: [],
    hyper: HyperSchema.parse({}),
    options: MethodOptionsSchema.parse({}),
    chat_template: null,
    gpus: 'auto',
    sample_prompts: [],
  } as TrainingRunRequest;
}

/**
 * Outside adapters and mixing (docs/TRAINING.md, "Adapters from outside" and "Mixing adapters"): each is a job of kind
 * `train` that looks like a run (`meta.run`, id `tr_...`), with `meta.origin` `import` or `mix`. Its folder holds
 * `adapter/` and `run.json` like a trained LoRA run's, so it can be a base, be tried, exported and mixed again.
 */
export class TrainingAdapters {
  constructor(
    private readonly ctx: AppContext,
    private readonly jobs: JobService,
    private readonly gen: Generators,
    private readonly runs: TrainingRuns,
    private readonly settings: () => TrainingSettings,
  ) {}

  private get model(): string {
    return this.settings().model;
  }

  private start(caller: Caller & { principal: Principal }, input: { id?: string; op: string; spec: Record<string, unknown>; name: string; origin: 'import' | 'mix'; base: string | null; source: string; lease: boolean; facts?: { r?: number | null; alpha?: number | null }; extra?: Record<string, unknown> }): JobRecord {
    this.jobs.admit(caller.principal, 'train', this.model, 1);
    return this.gen.trainJob(caller, {
      ...(input.id ? { id: input.id } : {}),
      model: this.model,
      op: input.op,
      spec: input.spec,
      public: adapterRequest(input.name, input.base, input.facts) as unknown as Record<string, unknown>,
      meta: {
        name: input.name,
        run: true,
        origin: input.origin,
        source: input.source,
        base_label: input.base ?? `${input.source} (reading…)`,
        ...(input.base ? { base_resolved: { kind: 'hub', repo: input.base } } : {}),
        register_allowed: isAdmin(caller.principal),
        ...input.extra,
      },
      lease: input.lease,
    });
  }

  /** `POST /adapters/import`: a PEFT adapter from the Hub, fetched and checked by the training worker. */
  importHub(caller: Caller & { principal: Principal }, body: unknown): RunView {
    const input = parseBody(AdapterImportSchema, body);
    const source = `${input.repo}${input.revision ? `@${input.revision}` : ''}${input.subfolder ? `/${input.subfolder}` : ''}`;
    const job = this.start(caller, {
      op: TRAIN_OPS.adapterImport,
      spec: adapterImportSpec({ repo: input.repo, ...(input.revision ? { revision: input.revision } : {}), ...(input.subfolder ? { subfolder: input.subfolder } : {}), ...(input.base ? { base: input.base } : {}) }),
      name: input.name ?? (input.subfolder ? input.subfolder.split('/').pop() : input.repo.split('/')[1]) ?? input.repo,
      origin: 'import',
      base: input.base ?? null,
      source,
      lease: false,
    });
    return this.runs.view(job);
  }

  /** `POST /adapters/upload`: a zip, or adapter_config.json + adapter_model.safetensors (base64); checked by the worker. */
  upload(caller: Caller & { principal: Principal }, body: unknown): RunView {
    const input = parseBody(AdapterUploadSchema, body);
    const limit = Math.min(ADAPTER_UPLOAD_MAX_BYTES, this.settings().upload_max_mb * 1024 * 1024);
    const files: { name: string; bytes: Buffer }[] = [];
    let total = 0;
    for (const [index, file] of input.files.entries()) {
      if (PICKLE.test(file.filename)) throw new ApiError(422, 'invalid_request', `files[${index}]: ${file.filename} is a pickle, which can run code when loaded; only adapter_model.safetensors is accepted`, { param: `files[${index}]` });
      if (!UPLOAD_NAME.test(file.filename)) throw new ApiError(422, 'invalid_request', `files[${index}]: ${file.filename} is not an adapter file (a .zip, adapter_config.json, *.safetensors, tokenizer files)`, { param: `files[${index}]` });
      const text = file.data.replace(/^data:[^,]*;base64,/, '').replace(/\s+/g, '');
      if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(text)) throw new ApiError(422, 'invalid_request', `files[${index}].data: not valid base64`, { param: `files[${index}].data` });
      total += Math.floor(text.length * 0.75);
      if (total > limit + 3) throw new ApiError(413, 'payload_too_large', `the adapter is larger than ${Math.round(limit / 1024 / 1024)} MiB`);
      const bytes = Buffer.from(text, 'base64');
      if (bytes.length === 0) throw new ApiError(422, 'invalid_request', `files[${index}]: the file is empty`, { param: `files[${index}]` });
      if (files.some((f) => f.name === file.filename)) throw new ApiError(422, 'invalid_request', `files[${index}]: ${file.filename} twice`, { param: `files[${index}]` });
      files.push({ name: file.filename, bytes });
    }
    const zips = files.filter((f) => f.name.endsWith('.zip'));
    if (zips.length > 0 && files.length > 1) throw new ApiError(422, 'invalid_request', 'files: send a zip alone, or the adapter files without a zip', { param: 'files' });
    if (zips.length === 0 && !files.some((f) => f.name === 'adapter_config.json')) throw new ApiError(422, 'invalid_request', 'files: adapter_config.json is missing', { param: 'files' });
    if (zips.length === 0 && !files.some((f) => f.name.endsWith('.safetensors'))) throw new ApiError(422, 'invalid_request', 'files: the weights (adapter_model.safetensors) are missing', { param: 'files' });
    let config: Record<string, unknown> | null = null;
    const configFile = files.find((f) => f.name === 'adapter_config.json');
    if (configFile) {
      try {
        const parsed: unknown = JSON.parse(configFile.bytes.toString('utf8'));
        config = isRecord(parsed) ? parsed : null;
      } catch {
        config = null;
      }
      if (!config) throw new ApiError(422, 'invalid_request', 'adapter_config.json is not a JSON object', { param: 'files' });
    }
    // Staged where the worker may read (outputs/), removed when the job ends.
    const id = this.jobs.newId('train');
    const staging = join(this.ctx.paths.outputs, 'train-uploads', id);
    mkdirSync(staging, { recursive: true, mode: 0o750 });
    const paths = files.map((file) => {
      const path = join(staging, file.name);
      writeFileSync(path, file.bytes, { mode: 0o640 });
      return path;
    });
    const base = input.base ?? (config && typeof config.base_model_name_or_path === 'string' && /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/.test(config.base_model_name_or_path) ? config.base_model_name_or_path : null);
    const source = files.map((f) => f.name).join(', ').slice(0, 200);
    try {
      const job = this.start(caller, {
        id,
        op: TRAIN_OPS.adapterImport,
        spec: adapterImportSpec({ files: paths, ...(input.base ? { base: input.base } : {}) }),
        name: input.name ?? (zips[0]?.name.replace(/\.zip$/i, '') || 'Uploaded adapter'),
        origin: 'import',
        base,
        source,
        lease: false,
        facts: { r: typeof config?.r === 'number' ? config.r : null, alpha: typeof config?.lora_alpha === 'number' ? config.lora_alpha : null },
        extra: { upload_dir: staging },
      });
      return this.runs.view(job);
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      throw error;
    }
  }

  /** `POST /adapters/mix`: combine adapter runs of one base (PEFT add_weighted_adapter on the training worker). */
  mix(caller: Caller & { principal: Principal }, body: unknown): RunView {
    const input = parseBody(AdapterMixSchema, body);
    const sources = input.sources.map((source, index) => {
      const run = this.runs.requireRun(caller.principal, source.run);
      if (run.state !== 'succeeded') throw new ApiError(409, 'conflict', `sources[${index}]: ${run.id} has not finished successfully`, { param: `sources[${index}].run` });
      if (!this.runs.isAdapterRun(run)) throw new ApiError(422, 'invalid_request', `sources[${index}]: ${run.id} trained all weights; only LoRA adapters can be mixed`, { param: `sources[${index}].run` });
      const dir = this.runs.weightsDir(run);
      const info = this.runs.adapterInfo(run);
      if (!dir || !info) throw new ApiError(409, 'conflict', `sources[${index}]: the adapter of ${run.id} is not on disk`, { param: `sources[${index}].run` });
      return { run, dir, info, weight: source.weight, name: this.runs.request(run).name };
    });
    const first = sources[0] as (typeof sources)[number];
    const other = sources.find((s) => !sameBaseModel(s.info.base_model, first.info.base_model));
    if (other) throw new ApiError(422, 'invalid_request', `The adapters were trained on different bases (${first.run.id}: ${first.info.base_model}; ${other.run.id}: ${other.info.base_model}); only adapters of one base can be mixed`, { param: 'sources' });
    const method = ADAPTER_MIX_INFO[input.combination];
    const ranks = [...new Set(sources.map((s) => s.info.r))];
    if (method.same_rank && ranks.length > 1) throw new ApiError(422, 'invalid_request', `${method.label} needs adapters of the same rank (these have ${ranks.join(', ')}); use Concatenate or SVD`, { param: 'combination' });
    const spec = adapterMixSpec({
      adapters: sources.map((s) => ({ path: s.dir, weight: s.weight, name: s.name })),
      combination: input.combination,
      density: input.density,
      majoritySign: input.majority_sign_method,
      ...(input.svd_rank ? { svdRank: input.svd_rank } : {}),
      base: first.info.base_model,
      loadIn4bit: true,
    });
    const job = this.start(caller, {
      op: TRAIN_OPS.adapterMix,
      spec,
      name: input.name,
      origin: 'mix',
      base: first.info.base_model,
      source: `${method.label} of ${sources.map((s) => `${s.name} ×${s.weight}`).join(', ')}`.slice(0, 300),
      lease: true,
      facts: { r: input.combination === 'cat' ? sources.reduce((sum, s) => sum + (s.info.r ?? 0), 0) || null : input.combination === 'svd' ? (input.svd_rank ?? Math.max(...sources.map((s) => s.info.r ?? 0))) || null : first.info.r, alpha: first.info.alpha },
      extra: { mix: { sources: input.sources, combination: input.combination, density: input.density } },
    });
    return this.runs.view(job);
  }

  /** An import or mix ended: keep what it learned about the adapter (its base above all), drop the upload. */
  onDone(record: JobRecord): void {
    const origin = record.params.meta.origin;
    if ((origin !== 'import' && origin !== 'mix') || record.params.meta.adapter_done === true) return;
    const patch: Record<string, unknown> = { adapter_done: true };
    if (record.state === 'succeeded') {
      const info = adapterResult(record.params.result) ?? (readJsonFile(join(this.jobs.dirOf(record), 'run.json'))?.adapter_info as Record<string, unknown> | undefined) ?? null;
      if (info && typeof info.base_model === 'string') {
        patch.adapter_info = info;
        patch.base_resolved = { kind: 'hub', repo: info.base_model };
        patch.base_label = info.base_model;
      }
    }
    this.jobs.patchMeta(record, patch);
    const staging = record.params.meta.upload_dir;
    if (typeof staging === 'string' && staging.startsWith(join(this.ctx.paths.outputs, 'train-uploads'))) {
      try {
        rmSync(staging, { recursive: true, force: true });
      } catch (error) {
        this.ctx.log.warn({ job: record.id, error: errorMessage(error) }, 'could not remove an adapter upload');
      }
    }
  }
}
