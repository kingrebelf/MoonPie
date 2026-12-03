import type { DatasetFormat, TrainingExportRequest, TrainingRunRequest } from '@moonpie/shared';

/**
 * The one place that knows the training worker's (`workers/train`) op names, job spec field names and the files it
 * leaves in a job's output folder. Everything else in the training studio builds on these functions, so a renamed
 * worker field is changed here only.
 */

export const TRAIN_OPS = {
  train: 'train',
  export: 'export',
  sample: 'sample',
  datasetImport: 'dataset_import',
  datasetInspect: 'dataset_inspect',
  adapterImport: 'adapter_import',
  adapterMix: 'adapter_mix',
} as const;

/** Files the worker writes in a run's output folder (the server appends `worker.log` and writes `exports.json`). */
export const RUN_FILES = {
  metrics: 'metrics.jsonl',
  samples: 'samples.jsonl',
  run: 'run.json',
  log: 'worker.log',
  exports: 'exports.json',
} as const;

/** What a dataset import or inspection leaves in its job folder: the normalised rows (its guesses are in the result metadata). */
export const DATASET_OUTPUT = { data: 'data.jsonl' } as const;

/**
 * What a run starts from, resolved by the server (kept in the run's `meta.base_resolved`). `workerBase` turns it into
 * the worker's `base`: `{repo, revision}`, `{local_path}` or `{scratch: true}`.
 */
export type ResolvedBase =
  | { kind: 'hub'; repo: string; revision?: string }
  /** The model (full / pretrain) or LoRA adapter of an earlier run; an adapter names its own base. */
  | { kind: 'local'; path: string; adapter_of?: { repo: string } }
  | { kind: 'scratch' };

/** The worker's `base` object (op `train`; informational for `export`). */
export function workerBase(base: ResolvedBase): Record<string, unknown> {
  if (base.kind === 'hub') return { repo: base.repo, ...(base.revision ? { revision: base.revision } : {}) };
  if (base.kind === 'local') return { local_path: base.path };
  return { scratch: true };
}

/** Where a run leaves its final weights: `adapter/` (qlora, lora) or `model/` (full, pretrain). */
export const RUN_DIRS = { adapter: 'adapter', model: 'model', checkpoints: 'checkpoints' } as const;

export interface DatasetFile {
  path: string;
  format: DatasetFormat;
  mapping: Record<string, string>;
}

/** Spec of op `train`: the run request's settings, with datasets as files and the base resolved. */
export function trainSpec(request: TrainingRunRequest, input: { datasets: DatasetFile[]; evalFile: DatasetFile | null; base: ResolvedBase; resumeCheckpoint: string | null }): Record<string, unknown> {
  const spec: Record<string, unknown> = {
    name: request.name,
    method: request.method,
    base: workerBase(input.base),
    adapter: request.adapter,
    lora: request.lora,
    hyper: request.hyper,
    options: request.options,
    chat_template: request.chat_template,
    gpus: request.gpus,
    sample_prompts: request.sample_prompts,
    dataset_files: input.datasets,
    eval_file: input.evalFile,
  };
  if (request.pretrain) spec.pretrain = request.pretrain;
  if (request.system_prompt !== undefined) spec.system_prompt = request.system_prompt;
  if (input.resumeCheckpoint) spec.resume_checkpoint = input.resumeCheckpoint;
  return spec;
}

/** Set (or clear) the checkpoint a stored train spec continues from: a run picked up again after a restart. */
export function withResumeCheckpoint(spec: Record<string, unknown>, checkpoint: string | null): Record<string, unknown> {
  const next = { ...spec };
  if (checkpoint) next.resume_checkpoint = checkpoint;
  else delete next.resume_checkpoint;
  return next;
}

/** Spec of op `export`: merge the adapter, convert to GGUF and quantize (into the export job's own folder). */
export function exportSpec(input: { runDir: string; base: ResolvedBase; adapter: string; maxSeqLen: number; request: TrainingExportRequest }): Record<string, unknown> {
  return {
    run_dir: input.runDir,
    adapter_kind: input.adapter,
    base: workerBase(input.base),
    merged: input.request.merged,
    gguf: input.request.gguf,
    adapter: input.request.adapter,
    checkpoint: input.request.checkpoint ?? null,
    max_seq_len: input.maxSeqLen,
    stem: 'model',
    adapter_gguf: input.request.adapter_gguf ?? false,
    adapter_gguf_type: input.request.adapter_gguf_type ?? 'f16',
  };
}

/** A file the export made: an adapter GGUF is `lora-<type>.gguf` (worker `lora_gguf_name`), any other `.gguf` a model. */
export function exportFileKind(name: string): 'gguf' | 'adapter_gguf' | null {
  if (!/\.gguf$/i.test(name)) return null;
  return /^lora-[a-z0-9_]+\.gguf$/i.test(name) ? 'adapter_gguf' : 'gguf';
}

/** Spec of op `adapter_import`: a Hub repo, or uploaded files (absolute paths), checked and kept as `adapter/`. */
export function adapterImportSpec(input: { repo: string; revision?: string; subfolder?: string; base?: string } | { files: string[]; base?: string }): Record<string, unknown> {
  const spec: Record<string, unknown> = {};
  if ('repo' in input) {
    spec.repo = input.repo;
    if (input.revision) spec.revision = input.revision;
    if (input.subfolder) spec.subfolder = input.subfolder;
  } else spec.files = input.files;
  if (input.base) spec.base = input.base;
  return spec;
}

/** Spec of op `adapter_mix`: PEFT `add_weighted_adapter` over adapter folders of one base. */
export function adapterMixSpec(input: { adapters: { path: string; weight: number; name: string }[]; combination: string; density: number; majoritySign: string; svdRank?: number; base: string; loadIn4bit: boolean }): Record<string, unknown> {
  return {
    adapters: input.adapters.map((a) => ({ path: a.path, weight: a.weight, name: a.name })),
    combination_type: input.combination,
    density: input.density,
    majority_sign_method: input.majoritySign,
    svd_rank: input.svdRank ?? null,
    base: input.base,
    load_in_4bit: input.loadIn4bit,
  };
}

/** The adapter facts a finished import or mix reports (result metadata `adapter`). */
export function adapterResult(metadata: Record<string, unknown>): Record<string, unknown> | null {
  const value = metadata.adapter;
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * Spec of op `sample`: generate with the trained weights (`adapter_dir` for a LoRA run, `model_dir` for a full or
 * from-scratch one; a checkpoint folder instead of the final one), and the base side by side.
 */
export function sampleSpec(input: { weights: { adapter_dir: string } | { model_dir: string }; base: ResolvedBase; prompts: string[]; maxNewTokens: number; temperature: number; compareBase: boolean; systemPrompt?: string; chatTemplate: string | null; maxSeqLen: number; loadIn4bit: boolean }): Record<string, unknown> {
  const base = input.base.kind === 'hub' ? { repo: input.base.repo } : input.base.kind === 'local' ? { local_path: input.base.path } : null;
  return {
    ...input.weights,
    base,
    prompts: input.prompts,
    max_new_tokens: input.maxNewTokens,
    temperature: input.temperature,
    compare_base: input.compareBase && base !== null,
    ...(input.systemPrompt !== undefined ? { system_prompt: input.systemPrompt } : {}),
    chat_template: input.chatTemplate,
    max_seq_len: input.maxSeqLen,
    load_in_4bit: input.loadIn4bit,
  };
}

/** Spec of op `dataset_import`: a Hugging Face dataset into `data.jsonl`. */
export function importSpec(input: { repo: string; subset?: string; split: string; revision?: string; maxRows: number }): Record<string, unknown> {
  const spec: Record<string, unknown> = { repo: input.repo, split: input.split, max_rows: input.maxRows };
  if (input.subset) spec.subset = input.subset;
  if (input.revision) spec.revision = input.revision;
  return spec;
}

/** Spec of op `dataset_inspect`: normalise an uploaded file (json, csv, parquet, md, zip) into `data.jsonl`. */
export function inspectSpec(path: string): Record<string, unknown> {
  return { path };
}

/** What a dataset import or inspection guessed (result metadata `format_guess`, `mapping_guess`). */
export function datasetGuess(metadata: Record<string, unknown>): { format: string | null; mapping: Record<string, string> | null } {
  const mapping = metadata.mapping_guess;
  return {
    format: typeof metadata.format_guess === 'string' ? metadata.format_guess : null,
    mapping: mapping && typeof mapping === 'object' && !Array.isArray(mapping) ? Object.fromEntries(Object.entries(mapping).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : null,
  };
}

/** The generations of a finished `sample` job: its result metadata, or a `samples.json` it wrote. */
export function sampleGenerations(metadata: Record<string, unknown>, file: unknown): unknown[] {
  if (Array.isArray(metadata.generations)) return metadata.generations;
  if (Array.isArray(metadata.samples)) return metadata.samples;
  if (Array.isArray(file)) return file;
  if (file && typeof file === 'object' && Array.isArray((file as { generations?: unknown }).generations)) return (file as { generations: unknown[] }).generations;
  return [];
}
