/**
 * The Training studio's data: the host adapter it talks through, the run draft of the wizard and its request, the
 * presets, the reward builder, the scheduler curve, the estimate and the dataset mapping preview. Plain data and
 * functions (no React), so web, desktop and tests share them.
 *
 * Shapes come from the contract (`@moonpie/shared` training.ts). The defaults below mirror its schemas' defaults
 * (test/training.test.ts pins them to `Schema.parse({})`): the web bundle never runs a schema (zod is stubbed there).
 */
import {
  ADAPTER_MIX_INFO,
  BASE_MODELS,
  DATASET_FORMAT_LABEL,
  METHOD_FORMATS,
  METHOD_INFO,
  PRETRAIN_PRESETS,
  TEACH_SKILLS,
  estimateCourse,
  estimateVramGb,
  sameBaseModel,
  type Adapter,
  type AdapterImport,
  type AdapterMixRequest,
  type RunOrigin,
  type BaseModelInfo,
  type CourseEstimate,
  type CourseEstimateInput,
  type TeachingCourse,
  type TeachingCourseRequest,
  type Dataset,
  type DatasetFormat,
  type DatasetImport,
  type DatasetPatch,
  type DatasetSynthesize,
  type Hyper,
  type MethodOptions,
  type TrainingEstimate,
  type TrainingExportRequest,
  type TrainingInfo,
  type TrainingMethod,
  type TrainingMetricPoint,
  type TrainingRun,
  type TrainingRunRequest,
  type VoiceLibraryEntry,
} from '@moonpie/shared';

/* ------------------------------------------------------------------ host adapter */

export type Lora = TrainingRunRequest['lora'];
export type Pretrain = NonNullable<TrainingRunRequest['pretrain']>;
export type GrpoReward = MethodOptions['rewards'][number];
export type RewardType = GrpoReward['type'];
export type Scheduler = Hyper['scheduler'];

/** `POST /v1/training/estimate`: a draft without a name or datasets is fine. */
export type TrainingEstimateRequest = Omit<TrainingRunRequest, 'name' | 'datasets'> & Partial<Pick<TrainingRunRequest, 'name' | 'datasets'>>;

/** One page of `GET /v1/training/datasets/:id/rows`: rows as the trainer will see them. */
export interface DatasetRowsPage {
  rows: Record<string, unknown>[];
  total: number;
  offset: number;
}

export interface TrainingSampleRequest {
  prompts: string[];
  checkpoint?: number;
  compare_base?: boolean;
}

/** `POST /v1/training/runs/:id/sample`: one generation per prompt, and the base model's when asked. */
export interface TrainingSampleResult {
  samples: { prompt: string; output: string; base?: string | null }[];
  checkpoint?: number | null;
}

export interface DatasetMixRequest {
  sources: string[];
  name: string;
}

/** What `resume` may change: the rest is the earlier run's settings. */
export interface TrainingResumePatch {
  name?: string;
  hyper?: Partial<Hyper>;
}

/**
 * What the studio needs from its host (web: `/v1/training/*` with the session; desktop: the main process with the
 * key). Every function throws an Error whose message a person can read.
 */
export interface TrainingHost {
  info(): Promise<TrainingInfo>;
  estimate(req: TrainingEstimateRequest): Promise<TrainingEstimate>;
  datasets: {
    list(): Promise<Dataset[]>;
    get(id: string): Promise<Dataset>;
    rows(id: string, offset: number, limit: number): Promise<DatasetRowsPage>;
    upload(file: File, opts?: { name?: string; format?: DatasetFormat }): Promise<Dataset>;
    importHub(req: DatasetImport): Promise<Dataset>;
    synthesize(req: DatasetSynthesize): Promise<Dataset>;
    mix(req: DatasetMixRequest): Promise<Dataset>;
    patch(id: string, patch: DatasetPatch): Promise<Dataset>;
    remove(id: string): Promise<void>;
  };
  runs: {
    list(): Promise<TrainingRun[]>;
    get(id: string): Promise<TrainingRun>;
    create(req: TrainingRunRequest): Promise<TrainingRun>;
    cancel(id: string): Promise<TrainingRun>;
    resume(id: string, patch?: TrainingResumePatch): Promise<TrainingRun>;
    sample(id: string, req: TrainingSampleRequest): Promise<TrainingSampleResult>;
    export(id: string, req: TrainingExportRequest): Promise<TrainingRun>;
    /** Points after `after` (a step), oldest first. */
    metrics(id: string, after?: number): Promise<TrainingMetricPoint[]>;
    /** Live points as they are logged; returns the unsubscribe. Without it the studio polls `metrics`. */
    subscribeMetrics?(id: string, onPoint: (p: TrainingMetricPoint) => void): () => void;
    logs(id: string): Promise<string[]>;
  };
  /**
   * Outside adapters and mixing (`/v1/training/adapters/*`): each answers a run-like record (`origin` import / mix).
   * Hosts without it get no Import / Mix buttons.
   */
  adapters?: {
    importHub(req: AdapterImport): Promise<TrainingRun>;
    /** A zip, or adapter_config.json + adapter_model.safetensors (+ tokenizer files). */
    upload(files: File[], opts?: { name?: string; base?: string }): Promise<TrainingRun>;
    mix(req: AdapterMixRequest): Promise<TrainingRun>;
  };
  /**
   * Teaching courses (`/v1/training/courses`): a teacher model teaches a student the skills picked, round by round.
   * Hosts without it offer teacher → student only with datasets picked by hand.
   */
  courses?: {
    list(): Promise<TeachingCourse[]>;
    get(id: string): Promise<TeachingCourse>;
    create(req: TeachingCourseRequest): Promise<TeachingCourse>;
    cancel(id: string): Promise<TeachingCourse>;
    resume(id: string): Promise<TeachingCourse>;
    remove(id: string): Promise<void>;
  };
  /** The Dataset Library (browser, library, builder, image datasets); hosts without it show the plain Datasets screen. */
  library?: import('./library-host').LibraryHost;
  /**
   * Voice models of the caller's voice profiles (`/v1/audio/voices/{id}/train`): hosts with it show a Voice models
   * section on the Overview.
   */
  voices?: {
    list(): Promise<VoiceLibraryEntry[]>;
    /** `target` "speech" trains the speaking voice model; default (or "singing") the singing model. */
    train(id: string, target?: import('@moonpie/shared').VoiceTrainTarget): Promise<unknown>;
    removeModel(id: string, target?: import('@moonpie/shared').VoiceTrainTarget): Promise<unknown>;
  };
  /**
   * Image LoRAs (`/v1/training/image-loras`): style, character or product adapters for the image model, trained from
   * an image dataset. Hosts with it show them on the Voices & images tab.
   */
  imageLoras?: {
    list(): Promise<import('@moonpie/shared').ImageLora[]>;
    create(req: import('@moonpie/shared').ImageLoraRequest): Promise<import('@moonpie/shared').ImageLora>;
    cancel(id: string): Promise<unknown>;
    remove(id: string): Promise<unknown>;
  };
}

/* ------------------------------------------------------------------ adapters from outside and mixing */

export const ORIGIN_LABEL: Record<RunOrigin, string> = { train: 'Trained', import: 'Imported adapter', mix: 'Mixed adapter' };

export function runOrigin(run: Pick<TrainingRun, 'origin'>): RunOrigin {
  return run.origin ?? 'train';
}

/** Is the run's result a LoRA adapter (it can be mixed, converted to an adapter GGUF and run on a library model)? */
export function isAdapterResult(run: Pick<TrainingRun, 'request' | 'method' | 'origin'>): boolean {
  return runOrigin(run) !== 'train' || (run.request.adapter !== 'full' && run.method !== 'pretrain');
}

/** Finished adapters that can be mixed: with their base and rank known. */
export function mixableRuns(runs: readonly TrainingRun[]): TrainingRun[] {
  return runs.filter((r) => r.state === 'succeeded' && isAdapterResult(r) && r.adapter_info?.base_model);
}

/** What keeps a mix from being started (empty when it can go). Mirrors the server's checks. */
export function mixProblems(runs: readonly TrainingRun[], req: Pick<AdapterMixRequest, 'name' | 'sources' | 'combination'>): string[] {
  const out: string[] = [];
  if (!req.name.trim()) out.push('Name the mixed adapter.');
  const picked = req.sources.map((s) => runs.find((r) => r.id === s.run)).filter((r): r is TrainingRun => Boolean(r));
  if (picked.length < 2) out.push('Pick at least two adapters.');
  const first = picked[0]?.adapter_info?.base_model;
  if (first && picked.some((r) => !sameBaseModel(r.adapter_info?.base_model ?? '', first))) out.push('The adapters must share one base model.');
  const ranks = new Set(picked.map((r) => r.adapter_info?.r ?? null));
  if (ADAPTER_MIX_INFO[req.combination].same_rank && ranks.size > 1) out.push(`${ADAPTER_MIX_INFO[req.combination].label} needs the same rank; these have ${[...ranks].join(', ')}. Use Concatenate or SVD.`);
  if (req.sources.some((s) => s.weight === 0)) out.push('A weight of 0 leaves that adapter out: remove it instead.');
  return out;
}

/** An upload's files: one zip, or adapter_config.json with the weights. Pickles are never sent. */
export function uploadProblems(files: readonly { name: string; size: number }[], maxBytes: number): string[] {
  if (files.length === 0) return ['Choose a zip, or adapter_config.json and adapter_model.safetensors.'];
  const out: string[] = [];
  const names = files.map((f) => f.name);
  if (names.some((n) => /\.(bin|pt|pth|pkl|pickle|ckpt)$/i.test(n))) out.push('Pickled weights (.bin, .pt) can run code when loaded: only .safetensors is accepted.');
  const zips = names.filter((n) => /\.zip$/i.test(n));
  if (zips.length && files.length > 1) out.push('Send a zip alone, or the files without a zip.');
  if (!zips.length && !names.includes('adapter_config.json')) out.push('adapter_config.json is missing.');
  if (!zips.length && !names.some((n) => n.endsWith('.safetensors'))) out.push('The weights (adapter_model.safetensors) are missing.');
  if (files.reduce((n, f) => n + f.size, 0) > maxBytes) out.push(`Larger than ${Math.round(maxBytes / 1024 / 1024)} MiB.`);
  return out;
}

/* ------------------------------------------------------------------ defaults (= the schemas' defaults) */

export const DEFAULT_LORA: Lora = {
  r: 16, alpha: 16, dropout: 0, target_modules: ['q_proj', 'k_proj', 'v_proj', 'o_proj', 'gate_proj', 'up_proj', 'down_proj'], use_rslora: false, use_dora: false, loftq: false,
};

export const DEFAULT_HYPER: Hyper = {
  epochs: 1, max_steps: 0, learning_rate: 2e-4, scheduler: 'linear', warmup_ratio: 0.03, warmup_steps: 0, batch_size: 2, grad_accum: 4, max_seq_len: 2048, packing: false,
  completion_only: true, weight_decay: 0.01, optimizer: 'adamw_8bit', max_grad_norm: 1, neftune_alpha: 0, seed: 3407, gradient_checkpointing: 'unsloth', eval_split: 0.02, eval_steps: 0,
  save_steps: 0, save_total_limit: 3, early_stopping_patience: 0, logging_steps: 1,
};

export const DEFAULT_OPTIONS: MethodOptions = {
  beta: 0.1, dpo_loss: 'sigmoid', simpo_gamma: 0.5, kto_desirable_weight: 1, kto_undesirable_weight: 1, num_generations: 4, max_prompt_len: 512, max_completion_len: 512, temperature: 1,
  rewards: [{ type: 'exact', weight: 2 }, { type: 'format', weight: 0.5, pattern: 'think,answer' }], train_embeddings: false, embedding_lr: 5e-6, distill_mode: 'data', distill_alpha: 0.5,
  distill_temperature: 2,
};

export const DEFAULT_PRETRAIN: Pretrain = { preset: 'micro', tokenizer_from: 'unsloth/Qwen3-0.6B' };

export const DEFAULT_EXPORT: TrainingExportRequest = { merged: true, gguf: ['q4_k_m'], adapter: true, register: false, adapter_gguf: false, adapter_gguf_type: 'f16' };

/* ------------------------------------------------------------------ methods */

export type MethodGroup = 'teach' | 'align' | 'build';

export interface MethodVisual {
  /** A lucide icon name, resolved by the view (keeps this file free of React). */
  icon: 'graduation' | 'book' | 'scale' | 'merge' | 'ruler' | 'thumbs' | 'dice' | 'school' | 'sprout';
  tone: string;
  /** One line: when to pick it. */
  when: string;
  group: MethodGroup;
}

export const METHOD_VISUAL: Record<TrainingMethod, MethodVisual> = {
  sft: { icon: 'graduation', tone: 'violet', group: 'teach', when: 'You have examples of good answers: a support bot, a writing style, a JSON format.' },
  cpt: { icon: 'book', tone: 'ice', group: 'teach', when: 'You have lots of raw text (manuals, a codebase, another language) and no Q&A pairs.' },
  distill: { icon: 'school', tone: 'orchid', group: 'teach', when: 'A big model already does the job well and you want a small, fast one that does too.' },
  dpo: { icon: 'scale', tone: 'gold', group: 'align', when: 'The model is close, but you can say which of two answers is better.' },
  orpo: { icon: 'merge', tone: 'gold', group: 'align', when: 'You have better/worse pairs and want one light pass instead of fine-tune then DPO.' },
  simpo: { icon: 'ruler', tone: 'gold', group: 'align', when: 'Like DPO without the reference model; good when answers get too long.' },
  kto: { icon: 'thumbs', tone: 'rose', group: 'align', when: 'You only have thumbs up or down on single answers (feedback logs).' },
  grpo: { icon: 'dice', tone: 'mint', group: 'align', when: 'Answers can be checked by a rule (maths, code, a format): the model learns to reason.' },
  pretrain: { icon: 'sprout', tone: 'ok', group: 'build', when: 'A tiny model of your own from zero, to learn how it works or for a narrow domain.' },
};

export const METHOD_GROUP_LABEL: Record<MethodGroup, string> = { teach: 'Teach it something', align: 'Shape its answers', build: 'Start from nothing' };

export const isPreference = (m: TrainingMethod): boolean => m === 'dpo' || m === 'orpo' || m === 'simpo' || m === 'kto';

/* ------------------------------------------------------------------ the draft */

export type PresetId = 'quick' | 'balanced' | 'thorough';

export type DraftBase = { kind: 'hub'; repo: string } | { kind: 'run'; run: string } | { kind: 'scratch' };

/** The wizard's state: everything a run request holds, plus the wizard's own choices. */
export interface TrainingDraft {
  name: string;
  method: TrainingMethod;
  base: DraftBase;
  adapter: Adapter;
  lora: Lora;
  datasets: string[];
  eval_dataset: string | null;
  hyper: Hyper;
  options: MethodOptions;
  pretrain: Pretrain;
  chat_template: string | null;
  system_prompt: string;
  gpus: 'auto' | number[];
  sample_prompts: string[];
  /** Export when the run finishes. */
  exportAtEnd: boolean;
  export: TrainingExportRequest;
  mode: 'simple' | 'advanced';
  /** The last preset applied (simple mode); null once a knob was changed by hand. */
  preset: PresetId | null;
  /** Teacher → student: who teaches, what, and how (older saved drafts have none: see `teachOf`). */
  teach?: TeachDraft;
}

/* ------------------------------------------------------------------ teacher → student */

export type SkillFocus = 'off' | 'on' | 'boost';

/** The teacher → student choices of the wizard. */
export interface TeachDraft {
  /** `course`: the teacher writes the lessons as it goes, by skill. `datasets`: train on datasets picked by hand. */
  source: 'course' | 'datasets';
  /** LLM library model id of the teacher ('' until picked). */
  teacher: string;
  /** `new`: the student is a brand-new model built from nothing (sized in the Student step). */
  student: 'existing' | 'new';
  skills: Record<string, SkillFocus>;
  custom: { id: string; label: string; brief: string; focus: 'on' | 'boost' }[];
  rounds: number;
  lessons_per_round: number;
  exam_per_skill: number;
  min_quality: number;
  adapt: boolean;
  target_score: number;
  style: 'chat' | 'reasoning';
  max_tokens: number;
  concurrency: number;
  foundation_rounds: number;
  foundation_lessons: number;
  foundation_datasets: string[];
  /** For the estimate: what the teacher writes per second across its parallel requests. */
  teacher_tokens_per_s: number;
}

export function newTeach(teacher = ''): TeachDraft {
  return {
    source: 'course', teacher, student: 'existing', skills: { coding: 'boost', agentic: 'boost', debugging: 'on', reasoning: 'on' }, custom: [], rounds: 3, lessons_per_round: 600, exam_per_skill: 4,
    min_quality: 6, adapt: true, target_score: 9, style: 'chat', max_tokens: 2048, concurrency: 4, foundation_rounds: 2, foundation_lessons: 2000, foundation_datasets: [], teacher_tokens_per_s: 150,
  };
}

/** The draft's teacher → student choices (defaults for drafts saved before they existed). */
export function teachOf(d: TrainingDraft): TeachDraft {
  return d.teach ? { ...newTeach(), ...d.teach } : newTeach();
}

/** Teaching a brand-new student or by course: the course path of the wizard. */
export function isCourse(d: TrainingDraft): boolean {
  if (d.method !== 'distill') return false;
  const t = teachOf(d);
  return t.source === 'course' || t.student === 'new';
}

/** The skills a course teaches, as the request takes them. */
export function courseSkills(t: TeachDraft): TeachingCourseRequest['skills'] {
  const known = TEACH_SKILLS.filter((s) => t.skills[s.id] && t.skills[s.id] !== 'off').map((s) => ({ id: s.id, focus: t.skills[s.id] as 'on' | 'boost' }));
  const mine = t.custom.filter((c) => c.label.trim() && c.brief.trim()).map((c) => ({ id: c.id, focus: c.focus, label: c.label.trim(), brief: c.brief.trim() }));
  return [...known, ...mine];
}

/** An id for a skill of your own, from its label. */
export function customSkillId(label: string, taken: readonly string[]): string {
  const base = `my_${label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30) || 'skill'}`;
  let id = base;
  for (let n = 2; taken.includes(id); n++) id = `${base}_${n}`;
  return id;
}

/** A model shape of about `paramsB` billion parameters (Llama-style, 32k vocabulary), for the size dial. */
export function shapeForParams(paramsB: number): Required<Pick<Pretrain, 'hidden' | 'layers' | 'heads' | 'kv_heads' | 'intermediate'>> {
  let best: ReturnType<typeof shapeForParams> | null = null;
  let bestErr = Infinity;
  for (let hidden = 256; hidden <= 4096; hidden += 64) {
    const heads = Math.max(4, Math.round(hidden / 64));
    if (hidden % heads !== 0) continue;
    const kv = [heads / 4, heads / 2, heads].find((k) => Number.isInteger(k) && k >= 1 && heads % k === 0) ?? heads;
    const intermediate = Math.round((hidden * 8) / 3 / 64) * 64;
    for (let layers = 4; layers <= 48; layers += 2) {
      // Deep-and-narrow beyond ~hidden/48 layers stops paying off: keep the usual aspect ratio.
      if (layers > Math.max(6, Math.round(hidden / 40))) break;
      const shape = { hidden, layers, heads, kv_heads: kv, intermediate };
      const err = Math.abs(Math.log(pretrainParamsB({ ...DEFAULT_PRETRAIN, preset: 'custom', ...shape }) / paramsB));
      if (err < bestErr) {
        bestErr = err;
        best = shape;
      }
    }
  }
  return best!;
}

/** `POST /v1/training/courses` for the draft. */
export function draftToCourse(d: TrainingDraft, info?: Pick<TrainingInfo, 'base_models'> | null, now = Date.now()): TeachingCourseRequest {
  const t = teachOf(d);
  const fresh = t.student === 'new';
  const run = draftToRequest({ ...d, method: fresh ? 'pretrain' : 'distill', adapter: fresh ? 'full' : d.adapter }, info, now);
  const { name, datasets: _datasets, eval_dataset: _eval, resume_from: _resume, sample_prompts, ...rest } = run;
  return {
    name,
    teacher: t.teacher,
    skills: courseSkills(t),
    rounds: t.rounds,
    lessons_per_round: t.lessons_per_round,
    exam_per_skill: t.exam_per_skill,
    min_quality: t.min_quality,
    adapt: t.adapt,
    target_score: t.target_score,
    style: t.style,
    max_tokens: t.max_tokens,
    concurrency: t.concurrency,
    foundation_rounds: t.foundation_rounds,
    foundation_lessons: t.foundation_lessons,
    foundation_datasets: fresh ? [...t.foundation_datasets] : [],
    run: { ...rest, method: 'distill', sample_prompts, ...(fresh ? { base: { kind: 'scratch' as const }, adapter: 'full' as const } : {}) },
  };
}

/** The course estimate's input for the draft. */
export function courseEstimateInput(d: TrainingDraft, datasets: readonly Dataset[] = [], info?: Pick<TrainingInfo, 'base_models'> | null, runs: readonly TrainingRun[] = []): CourseEstimateInput {
  const t = teachOf(d);
  const fresh = t.student === 'new';
  const params = fresh ? pretrainParamsB(d.pretrain) : (draftParamsB({ ...d, method: 'distill' }, info, runs) ?? 4);
  return {
    student_params_b: params,
    scratch: fresh,
    adapter: fresh ? 'full' : d.adapter,
    skills: Math.max(1, courseSkills(t).length),
    rounds: t.rounds,
    lessons_per_round: t.lessons_per_round,
    foundation_rounds: t.foundation_rounds,
    foundation_lessons: t.foundation_lessons,
    foundation_dataset_tokens: fresh ? datasets.filter((x) => t.foundation_datasets.includes(x.id)).reduce((n, x) => n + (x.tokens_est ?? 0), 0) : 0,
    exam_per_skill: t.exam_per_skill,
    style: t.style,
    max_tokens: t.max_tokens,
    min_quality: t.min_quality,
    epochs: d.hyper.max_steps > 0 ? 1 : d.hyper.epochs,
    teacher_tokens_per_s: t.teacher_tokens_per_s,
  };
}

export function draftCourseEstimate(d: TrainingDraft, datasets: readonly Dataset[] = [], info?: Pick<TrainingInfo, 'base_models'> | null, runs: readonly TrainingRun[] = []): CourseEstimate {
  return estimateCourse(courseEstimateInput(d, datasets, info, runs));
}

export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export function newDraft(method: TrainingMethod = 'sft', info?: Pick<TrainingInfo, 'base_models'> | null): TrainingDraft {
  const bases = info?.base_models?.length ? info.base_models : BASE_MODELS;
  const first = bases.find((b) => b.params_b >= 1 && b.params_b <= 4) ?? bases[0];
  const d: TrainingDraft = {
    name: '',
    method,
    base: method === 'pretrain' ? { kind: 'scratch' } : { kind: 'hub', repo: first?.repo ?? 'unsloth/Qwen3-4B' },
    adapter: method === 'pretrain' ? 'full' : 'qlora',
    lora: clone(DEFAULT_LORA),
    datasets: [],
    eval_dataset: null,
    hyper: clone(DEFAULT_HYPER),
    options: clone(DEFAULT_OPTIONS),
    pretrain: clone(DEFAULT_PRETRAIN),
    chat_template: null,
    system_prompt: '',
    gpus: 'auto',
    sample_prompts: [],
    exportAtEnd: false,
    export: clone(DEFAULT_EXPORT),
    mode: 'simple',
    preset: 'balanced',
  };
  return applyPreset(d, 'balanced');
}

/** Switch method: keeps what still fits (name, data of a valid format, GPUs, prompts), resets the rest to the preset. */
export function withMethod(d: TrainingDraft, method: TrainingMethod, datasets: readonly Dataset[] = []): TrainingDraft {
  const ok = new Set(METHOD_FORMATS[method]);
  const next: TrainingDraft = {
    ...d,
    method,
    datasets: d.datasets.filter((id) => { const ds = datasets.find((x) => x.id === id); return !ds || ok.has(ds.format); }),
    base: method === 'pretrain' ? { kind: 'scratch' } : d.base.kind === 'scratch' ? { kind: 'hub', repo: BASE_MODELS[2]!.repo } : d.base,
    adapter: method === 'pretrain' ? 'full' : d.adapter === 'full' && d.method === 'pretrain' ? 'qlora' : d.adapter,
  };
  return applyPreset(next, d.preset ?? 'balanced');
}

/* ------------------------------------------------------------------ presets */

export interface PresetInfo {
  id: PresetId;
  label: string;
  blurb: string;
  icon: 'zap' | 'scale' | 'mountain';
}

export const PRESETS: readonly PresetInfo[] = [
  { id: 'quick', label: 'Quick test', blurb: 'A few minutes. Checks the data and settings work before you spend an evening.', icon: 'zap' },
  { id: 'balanced', label: 'Balanced', blurb: 'The usual choice: a couple of passes over the data with safe settings.', icon: 'scale' },
  { id: 'thorough', label: 'Thorough', blurb: 'More passes, a bigger adapter and early stopping. Hours, not minutes.', icon: 'mountain' },
];

/** The usual learning rate of each method (LoRA / QLoRA). */
export const METHOD_LR: Record<TrainingMethod, number> = { sft: 2e-4, cpt: 5e-5, dpo: 5e-6, orpo: 8e-6, simpo: 1e-6, kto: 5e-6, grpo: 5e-6, distill: 2e-4, pretrain: 6e-4 };

/**
 * The knobs a preset sets for a method. Everything else keeps its value. Steps-based methods (GRPO) use
 * `max_steps`; the rest count passes over the data (`epochs`).
 */
export function presetValues(preset: PresetId, method: TrainingMethod): { hyper: Partial<Hyper>; lora: Partial<Lora>; options: Partial<MethodOptions> } {
  const lr = METHOD_LR[method];
  const scratch = method === 'pretrain';
  const raw = method === 'cpt' || scratch;
  const hyper: Partial<Hyper> = {
    learning_rate: preset === 'thorough' && method === 'sft' ? lr / 2 : lr,
    packing: raw,
    completion_only: method === 'sft' || method === 'distill',
    warmup_steps: 0,
    eval_split: preset === 'quick' ? 0.02 : 0.05,
  };
  if (preset === 'quick') Object.assign(hyper, { epochs: 1, max_steps: method === 'grpo' ? 30 : 60, scheduler: 'linear', warmup_ratio: 0, warmup_steps: 5, batch_size: 2, grad_accum: 4, max_seq_len: scratch ? 1024 : 1024, eval_steps: 20, save_steps: 30, save_total_limit: 2, early_stopping_patience: 0, neftune_alpha: 0 });
  if (preset === 'balanced') Object.assign(hyper, { epochs: scratch ? 1 : 2, max_steps: method === 'grpo' ? 250 : 0, scheduler: 'cosine', warmup_ratio: 0.03, batch_size: scratch ? 8 : 2, grad_accum: 4, max_seq_len: 2048, eval_steps: 50, save_steps: 100, save_total_limit: 3, early_stopping_patience: 0, neftune_alpha: 0 });
  if (preset === 'thorough') Object.assign(hyper, { epochs: scratch ? 2 : 3, max_steps: method === 'grpo' ? 600 : 0, scheduler: 'cosine', warmup_ratio: 0.05, batch_size: scratch ? 8 : 2, grad_accum: 8, max_seq_len: 2048, eval_steps: 100, save_steps: 200, save_total_limit: 4, early_stopping_patience: scratch ? 0 : 3, neftune_alpha: method === 'sft' ? 5 : 0 });
  const r = preset === 'quick' ? 8 : preset === 'balanced' ? 16 : 32;
  const lora: Partial<Lora> = { r, alpha: r, dropout: preset === 'thorough' ? 0.05 : 0 };
  const options: Partial<MethodOptions> = {};
  if (method === 'grpo') Object.assign(options, { num_generations: preset === 'thorough' ? 8 : 4, max_completion_len: preset === 'quick' ? 256 : 512 });
  if (method === 'cpt') Object.assign(options, { train_embeddings: preset === 'thorough' });
  return { hyper, lora, options };
}

export function applyPreset(d: TrainingDraft, preset: PresetId): TrainingDraft {
  const v = presetValues(preset, d.method);
  return { ...d, preset, hyper: { ...d.hyper, ...v.hyper }, lora: { ...d.lora, ...v.lora }, options: { ...d.options, ...v.options } };
}

/** Sequences per optimizer step: batch x accumulation x GPUs. */
export function effectiveBatch(hyper: Pick<Hyper, 'batch_size' | 'grad_accum'>, gpus: 'auto' | readonly number[] = 'auto'): number {
  const n = gpus === 'auto' ? 1 : Math.max(1, gpus.length);
  return hyper.batch_size * hyper.grad_accum * n;
}

/* ------------------------------------------------------------------ the request */

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').replace(/-+$/, '').slice(0, 64);

/** A name for a draft that has none: "Qwen3 4B · SFT · Nov 28". */
export function autoName(d: TrainingDraft, info?: Pick<TrainingInfo, 'base_models'> | null, now = Date.now()): string {
  const base = d.base.kind === 'hub' ? (baseInfo(d.base.repo, info)?.label ?? d.base.repo.split('/').pop() ?? 'model') : d.base.kind === 'run' ? 'continued' : `${PRETRAIN_PRESETS[d.pretrain.preset as keyof typeof PRETRAIN_PRESETS]?.label.split(' ')[0] ?? 'Custom'} model`;
  const date = new Date(now).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  return `${base} · ${d.method.toUpperCase()} · ${date}`;
}

/** The model id an export registers under, from the run name when none was typed. */
export function exportModelId(name: string, given?: string): string {
  const id = slug(given?.trim() || name);
  return id || 'my-model';
}

function cleanPretrain(p: Pretrain): Pretrain {
  if (p.preset !== 'custom') return { preset: p.preset, tokenizer_from: p.tokenizer_from };
  const arch = PRETRAIN_PRESETS.micro;
  return {
    preset: 'custom', tokenizer_from: p.tokenizer_from, hidden: p.hidden ?? arch.hidden, layers: p.layers ?? arch.layers, heads: p.heads ?? arch.heads, kv_heads: p.kv_heads ?? arch.kv_heads,
    intermediate: p.intermediate ?? arch.intermediate, context: p.context ?? arch.context,
  };
}

/** The draft as `POST /v1/training/runs` takes it (TrainingRunRequestSchema). */
export function draftToRequest(d: TrainingDraft, info?: Pick<TrainingInfo, 'base_models'> | null, now = Date.now()): TrainingRunRequest {
  const name = d.name.trim() || autoName(d, info, now);
  const scratch = d.method === 'pretrain';
  const base: TrainingRunRequest['base'] = scratch ? { kind: 'scratch' } : d.base.kind === 'scratch' ? { kind: 'hub', repo: BASE_MODELS[0]!.repo } : d.base.kind === 'hub' ? { kind: 'hub', repo: d.base.repo.trim() } : { kind: 'run', run: d.base.run };
  const options: MethodOptions = { ...d.options, rewards: d.options.rewards.map(cleanReward) };
  if (!options.teacher_hf?.trim()) delete options.teacher_hf;
  const req: TrainingRunRequest = {
    name: name.slice(0, 120),
    method: d.method,
    base,
    adapter: scratch ? 'full' : d.adapter,
    lora: { ...d.lora, loftq: d.adapter === 'qlora' ? d.lora.loftq : false, target_modules: d.lora.target_modules.length ? [...d.lora.target_modules] : [...DEFAULT_LORA.target_modules] },
    datasets: [...d.datasets],
    hyper: { ...d.hyper },
    options,
    chat_template: d.chat_template,
    gpus: d.gpus === 'auto' || d.gpus.length === 0 ? 'auto' : [...d.gpus].slice(0, 2),
    sample_prompts: d.sample_prompts.map((p) => p.trim()).filter(Boolean).slice(0, 8),
  };
  if (d.eval_dataset) req.eval_dataset = d.eval_dataset;
  if (scratch) req.pretrain = cleanPretrain(d.pretrain);
  if (d.system_prompt.trim()) req.system_prompt = d.system_prompt.trim();
  if (d.exportAtEnd) {
    const e: TrainingExportRequest = {
      merged: d.export.merged || d.export.gguf.length > 0, gguf: [...d.export.gguf].slice(0, 4), adapter: scratch ? false : d.export.adapter, register: d.export.register,
      adapter_gguf: !scratch && d.adapter !== 'full' && (d.export.adapter_gguf ?? false), adapter_gguf_type: d.export.adapter_gguf_type ?? 'f16',
    };
    if (e.adapter_gguf && d.export.register_adapter?.base_model) e.register_adapter = { ...d.export.register_adapter };
    if (e.register) {
      e.model_id = exportModelId(name, d.export.model_id);
      if (d.export.label?.trim()) e.label = d.export.label.trim();
    }
    req.export = e;
  }
  return req;
}

/** The draft for the estimate route: no name or datasets needed. */
export function draftToEstimate(d: TrainingDraft, info?: Pick<TrainingInfo, 'base_models'> | null): TrainingEstimateRequest {
  const { name: _n, datasets, ...rest } = draftToRequest(d, info);
  return datasets.length ? { ...rest, datasets } : rest;
}

/** A draft that repeats a run (the "Run again" and the "earlier run" base use it). */
export function draftFromRequest(req: TrainingRunRequest): TrainingDraft {
  const d = newDraft(req.method);
  return {
    ...d,
    name: `${req.name} (again)`.slice(0, 120),
    base: req.base.kind === 'hub' ? { kind: 'hub', repo: req.base.repo } : req.base,
    adapter: req.adapter,
    lora: { ...DEFAULT_LORA, ...req.lora },
    datasets: [...req.datasets],
    eval_dataset: req.eval_dataset ?? null,
    hyper: { ...DEFAULT_HYPER, ...req.hyper },
    options: { ...DEFAULT_OPTIONS, ...req.options },
    pretrain: req.pretrain ? { ...DEFAULT_PRETRAIN, ...req.pretrain } : clone(DEFAULT_PRETRAIN),
    chat_template: req.chat_template ?? null,
    system_prompt: req.system_prompt ?? '',
    gpus: req.gpus,
    sample_prompts: [...(req.sample_prompts ?? [])],
    exportAtEnd: Boolean(req.export),
    export: req.export ? { ...DEFAULT_EXPORT, ...req.export } : clone(DEFAULT_EXPORT),
    mode: 'advanced',
    preset: null,
  };
}

/* ------------------------------------------------------------------ wizard steps and problems */

export const WIZARD_STEPS = ['method', 'base', 'data', 'settings', 'review'] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number];
export const WIZARD_STEP_LABEL: Record<WizardStep, string> = { method: 'Method', base: 'Base model', data: 'Data', settings: 'Settings', review: 'Review & start' };

/** A step's label for the draft: teacher → student names its steps Student and Teacher. */
export function stepLabel(step: WizardStep, method: TrainingMethod): string {
  if (method === 'distill' && step === 'base') return 'Student';
  if (method === 'distill' && step === 'data') return 'Teacher & lessons';
  return WIZARD_STEP_LABEL[step];
}

const HUB_REPO = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/;
const RUN_ID = /^tr_[a-z0-9]{6,40}$/;

/** What blocks each step, in words. Empty: the step is fine. */
export function draftProblems(d: TrainingDraft, datasets: readonly Dataset[] = []): Record<WizardStep, string[]> {
  const out: Record<WizardStep, string[]> = { method: [], base: [], data: [], settings: [], review: [] };
  if (d.method === 'pretrain') {
    if (d.pretrain.preset === 'custom') {
      const h = d.pretrain.hidden ?? 0;
      const heads = d.pretrain.heads ?? 0;
      const kv = d.pretrain.kv_heads ?? 0;
      if (!h || !heads || h % heads !== 0) out.base.push('The hidden size must divide evenly by the number of attention heads.');
      if (kv && heads && heads % kv !== 0) out.base.push('The attention heads must divide evenly by the key/value heads.');
    }
  } else if (d.method === 'distill' && teachOf(d).student === 'new') {
    // A brand-new student: sized in the Student step, like "Build from scratch".
  } else if (d.base.kind === 'hub' && !HUB_REPO.test(d.base.repo.trim())) out.base.push('Pick a base model, or type a Hugging Face repo as owner/name.');
  else if (d.base.kind === 'run' && !RUN_ID.test(d.base.run)) out.base.push('Pick the earlier run to continue from.');
  else if (d.base.kind === 'scratch') out.base.push('Only "Build from scratch" starts from nothing. Pick a base model.');

  const ok = METHOD_FORMATS[d.method];
  if (isCourse(d)) {
    const t = teachOf(d);
    if (!t.teacher) out.data.push('Pick the teacher: the model from your library that does the teaching.');
    if (courseSkills(t).length === 0) out.data.push('Pick at least one skill for the teacher to teach.');
    if (courseSkills(t).length > 24) out.data.push('At most 24 skills per course.');
    t.custom.forEach((c, i) => { if (!c.label.trim() || !c.brief.trim()) out.data.push(`Your skill ${i + 1} needs a name and a description.`); });
    for (const id of t.student === 'new' ? t.foundation_datasets : []) {
      const ds = datasets.find((x) => x.id === id);
      if (ds && ds.format !== 'text') out.data.push(`"${ds.name}" is not plain text; foundation rounds read text.`);
    }
  } else if (d.datasets.length === 0) out.data.push(`Pick at least one dataset (${ok.map((f) => DATASET_FORMAT_LABEL[f]).join(', ')}).`);
  if (d.datasets.length > 16) out.data.push('At most 16 datasets per run.');
  for (const id of d.datasets) {
    const ds = datasets.find((x) => x.id === id);
    if (ds && !ok.includes(ds.format)) out.data.push(`"${ds.name}" is ${DATASET_FORMAT_LABEL[ds.format].toLowerCase()}; ${METHOD_INFO[d.method].label} needs ${ok.map((f) => DATASET_FORMAT_LABEL[f].toLowerCase()).join(' or ')}.`);
    if (ds && ds.state !== 'ready') out.data.push(`"${ds.name}" is not ready yet (${ds.state}).`);
  }
  if (d.eval_dataset && d.datasets.includes(d.eval_dataset)) out.data.push('The evaluation set should not also be a training set.');

  const h = d.hyper;
  if (!(h.learning_rate > 0 && h.learning_rate <= 1)) out.settings.push('The learning rate must be above 0 and at most 1.');
  if (h.max_steps <= 0 && !(h.epochs >= 0.01)) out.settings.push('Set the number of passes (epochs) or a step limit.');
  if (d.method === 'grpo') {
    if (d.options.rewards.length === 0) out.settings.push('GRPO needs at least one reward.');
    d.options.rewards.forEach((r, i) => out.settings.push(...rewardProblems(r).map((p) => `Reward ${i + 1}: ${p}`)));
    if (h.batch_size * effectiveBatch({ batch_size: 1, grad_accum: h.grad_accum }, d.gpus) % d.options.num_generations !== 0) out.settings.push('For GRPO, batch x accumulation should be a multiple of the generations per prompt.');
  }
  if (d.method === 'distill' && d.options.distill_mode === 'logits' && !d.options.teacher_hf?.trim()) out.settings.push('Distilling by probabilities needs the teacher model (a Hugging Face repo with the same tokenizer).');
  if (d.lora.target_modules.length === 0 && d.adapter !== 'full') out.settings.push('LoRA needs at least one target layer.');
  if (d.exportAtEnd && d.export.register && d.export.model_id && !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(d.export.model_id)) out.settings.push('The model id may use a-z, 0-9, dot, dash and underscore.');
  if (d.exportAtEnd && d.export.gguf.length > 4) out.settings.push('At most four GGUF files.');
  if (d.name.length > 120) out.review.push('The name is too long (120 characters at most).');
  return out;
}

export function firstBlockedStep(p: Record<WizardStep, string[]>): WizardStep | null {
  return WIZARD_STEPS.find((s) => p[s].length > 0) ?? null;
}

/* ------------------------------------------------------------------ GRPO reward builder */

export interface RewardInfo {
  label: string;
  hint: string;
  field: 'pattern' | 'target' | null;
  placeholder?: string;
  defaults: Partial<GrpoReward>;
}

export const REWARD_INFO: Record<RewardType, RewardInfo> = {
  exact: { label: 'Exact answer', hint: "Full points when the final answer equals the dataset's answer.", field: null, defaults: { weight: 2 } },
  contains: { label: 'Contains the answer', hint: "Points when the dataset's answer appears anywhere in the reply.", field: null, defaults: { weight: 1 } },
  numeric: { label: 'Same number', hint: 'Points when the last number in the reply equals the answer (1,000 = 1000.0).', field: null, defaults: { weight: 2 } },
  regex: { label: 'Matches a pattern', hint: 'Points when the reply matches a regular expression you write.', field: 'pattern', placeholder: '^\\s*<answer>.*</answer>\\s*$', defaults: { weight: 1, pattern: '' } },
  format: { label: 'Uses the format', hint: 'Points for wrapping the reasoning and the answer in these tags, in order.', field: 'pattern', placeholder: 'think,answer', defaults: { weight: 0.5, pattern: 'think,answer' } },
  length: { label: 'Close to a length', hint: 'More points the closer the reply is to this many characters.', field: 'target', defaults: { weight: 0.3, target: 800 } },
  xml_tags: { label: 'Tidy tags', hint: 'Points when each of these tags is opened and closed exactly once.', field: 'pattern', placeholder: 'think,answer', defaults: { weight: 0.3, pattern: 'think,answer' } },
  no_repeat: { label: 'No repetition', hint: 'Takes points away when the reply repeats the same phrases.', field: null, defaults: { weight: 0.5 } },
};

export function newReward(type: RewardType): GrpoReward {
  return { type, weight: 1, ...REWARD_INFO[type].defaults };
}

export function addReward(rewards: readonly GrpoReward[], type: RewardType): GrpoReward[] {
  return rewards.length >= 16 ? [...rewards] : [...rewards, newReward(type)];
}

export function removeReward(rewards: readonly GrpoReward[], index: number): GrpoReward[] {
  return rewards.filter((_r, i) => i !== index);
}

/** Change one reward; a new type takes that type's defaults for the fields it uses. */
export function updateReward(rewards: readonly GrpoReward[], index: number, patch: Partial<GrpoReward>): GrpoReward[] {
  return rewards.map((r, i) => {
    if (i !== index) return r;
    if (patch.type && patch.type !== r.type) return { ...newReward(patch.type), weight: patch.weight ?? r.weight };
    return { ...r, ...patch };
  });
}

/** Only the fields the reward's type uses. */
export function cleanReward(r: GrpoReward): GrpoReward {
  const info = REWARD_INFO[r.type];
  const out: GrpoReward = { type: r.type, weight: Math.max(-10, Math.min(10, Number.isFinite(r.weight) ? r.weight : 1)) };
  if (info.field === 'pattern' && r.pattern?.trim()) out.pattern = r.pattern.trim().slice(0, 500);
  if (info.field === 'target' && r.target) out.target = Math.max(1, Math.min(100_000, Math.round(r.target)));
  return out;
}

export function rewardProblems(r: GrpoReward): string[] {
  const out: string[] = [];
  const info = REWARD_INFO[r.type];
  if (!Number.isFinite(r.weight) || r.weight < -10 || r.weight > 10) out.push('the weight must be between -10 and 10');
  if (r.type === 'regex') {
    if (!r.pattern?.trim()) out.push('write the pattern a good answer matches');
    else {
      try {
        new RegExp(r.pattern);
      } catch {
        out.push('the pattern is not a valid regular expression');
      }
    }
  }
  if (info.field === 'pattern' && r.type !== 'regex' && r.pattern !== undefined && !/^\s*[A-Za-z_][\w-]*(\s*,\s*[A-Za-z_][\w-]*)*\s*$/.test(r.pattern)) out.push('list tag names separated by commas, e.g. think,answer');
  if (r.type === 'length' && !(r.target && r.target >= 1)) out.push('set the ideal length in characters');
  return out;
}

/* ------------------------------------------------------------------ the scheduler curve */

/** Learning-rate multiplier (0..1) at progress `p` (0..1) of training with `warm` of it as warmup. */
export function lrFactor(s: Scheduler, p: number, warm: number): number {
  const x = Math.max(0, Math.min(1, p));
  const w = Math.max(0, Math.min(0.5, warm));
  if (s === 'constant') return 1;
  if (w > 0 && x < w) return x / w;
  const q = w >= 1 ? 1 : (x - w) / (1 - w);
  switch (s) {
    case 'linear':
    case 'polynomial':
      return 1 - q;
    case 'cosine':
      return 0.5 * (1 + Math.cos(Math.PI * q));
    case 'cosine_with_restarts': {
      const cycles = 3;
      const c = q >= 1 ? 1 : (q * cycles) % 1;
      return 0.5 * (1 + Math.cos(Math.PI * c));
    }
    case 'constant_with_warmup':
      return 1;
    case 'inverse_sqrt': {
      const ts = Math.max(w, 0.05);
      return Math.min(1, Math.sqrt(ts / Math.max(x, ts)));
    }
    case 'warmup_stable_decay': {
      const decay = 0.2;
      if (x < 1 - decay) return 1;
      return 0.5 * (1 + Math.cos(Math.PI * ((x - (1 - decay)) / decay)));
    }
    default:
      return 1;
  }
}

/** The warmup as a share of training: `warmup_steps` when set (needs the total), else `warmup_ratio`. */
export function warmupShare(h: Pick<Hyper, 'warmup_ratio' | 'warmup_steps'>, totalSteps: number | null): number {
  if (h.warmup_steps > 0 && totalSteps && totalSteps > 0) return Math.min(0.5, h.warmup_steps / totalSteps);
  if (h.warmup_steps > 0) return 0.05;
  return h.warmup_ratio;
}

/** `n + 1` points [progress, multiplier] of the schedule. */
export function schedulerCurve(s: Scheduler, warm: number, n = 48): [number, number][] {
  return Array.from({ length: n + 1 }, (_v, i) => [i / n, lrFactor(s, i / n, warm)] as [number, number]);
}

export const SCHEDULER_LABEL: Record<Scheduler, string> = {
  linear: 'Linear decay', cosine: 'Cosine', cosine_with_restarts: 'Cosine with restarts', constant: 'Constant', constant_with_warmup: 'Constant after warmup', polynomial: 'Polynomial',
  inverse_sqrt: 'Inverse square root', warmup_stable_decay: 'Warmup, stable, decay',
};

/* ------------------------------------------------------------------ base models and the estimate */

export function baseInfo(repo: string, info?: Pick<TrainingInfo, 'base_models'> | null): BaseModelInfo | null {
  const list = info?.base_models?.length ? info.base_models : BASE_MODELS;
  return list.find((b) => b.repo === repo) ?? BASE_MODELS.find((b) => b.repo === repo) ?? null;
}

/** Billions of parameters from a repo name ("…-7B-…", "Qwen3-0.6B", "30B-A3B" → 30). */
export function paramsFromName(repo: string): number | null {
  const m = /(?:^|[^\d.])(\d+(?:\.\d+)?)\s*[bB](?![a-zA-Z])/.exec(repo.split('/').pop() ?? repo);
  return m ? Number(m[1]) : null;
}

/** Architecture of a model built from scratch: a preset's numbers, or the custom ones. */
export function pretrainArch(p: Pretrain): { hidden: number; layers: number; heads: number; kv_heads: number; intermediate: number; context: number } {
  const preset = p.preset === 'custom' ? PRETRAIN_PRESETS.micro : PRETRAIN_PRESETS[p.preset];
  if (p.preset !== 'custom') return { hidden: preset.hidden, layers: preset.layers, heads: preset.heads, kv_heads: preset.kv_heads, intermediate: preset.intermediate, context: preset.context };
  return {
    hidden: p.hidden ?? preset.hidden, layers: p.layers ?? preset.layers, heads: p.heads ?? preset.heads, kv_heads: p.kv_heads ?? preset.kv_heads, intermediate: p.intermediate ?? preset.intermediate,
    context: p.context ?? preset.context,
  };
}

/** Rough parameter count (billions) of a Llama-style decoder with tied embeddings and a 32k vocabulary. */
export function pretrainParamsB(p: Pretrain, vocab = 32_000): number {
  const a = pretrainArch(p);
  const kvDim = (a.hidden / Math.max(1, a.heads)) * a.kv_heads;
  const attn = 2 * a.hidden * a.hidden + 2 * a.hidden * kvDim;
  const mlp = 3 * a.hidden * a.intermediate;
  return (a.layers * (attn + mlp) + vocab * a.hidden) / 1e9;
}

/** Parameters (billions) of what the draft trains, when known. */
export function draftParamsB(d: TrainingDraft, info?: Pick<TrainingInfo, 'base_models'> | null, runs: readonly TrainingRun[] = []): number | null {
  if (d.method === 'pretrain') return pretrainParamsB(d.pretrain);
  if (d.base.kind === 'hub') return baseInfo(d.base.repo, info)?.params_b ?? paramsFromName(d.base.repo);
  if (d.base.kind === 'run') {
    const run = runs.find((r) => r.id === (d.base as { run: string }).run);
    if (!run) return null;
    if (run.total_params) return run.total_params / 1e9;
    const b = run.request.base;
    return b.kind === 'hub' ? (baseInfo(b.repo, info)?.params_b ?? paramsFromName(b.repo)) : null;
  }
  return null;
}

export interface LocalEstimate {
  vram_gb: number | null;
  /** The card's memory in GB (the chosen one, else the smallest of the server's, else 32). */
  capacity_gb: number;
  fits: boolean | null;
  steps: number | null;
  rows: number;
  tokens: number;
  effective_batch: number;
  warnings: string[];
}

/** Steps: `max_steps`, else rows (less the eval share) / effective batch x epochs. */
export function estimateSteps(d: TrainingDraft, rows: number): number | null {
  if (d.hyper.max_steps > 0) return d.hyper.max_steps;
  if (rows <= 0) return null;
  const train = Math.max(1, Math.round(rows * (d.eval_dataset ? 1 : 1 - d.hyper.eval_split)));
  const perEpoch = Math.max(1, Math.ceil(train / effectiveBatch(d.hyper, d.gpus)));
  return Math.max(1, Math.ceil(perEpoch * d.hyper.epochs));
}

/** The studio's own estimate (instant, while the server's is on its way). */
export function localEstimate(d: TrainingDraft, info: Pick<TrainingInfo, 'base_models' | 'gpus'> | null, datasets: readonly Dataset[] = [], runs: readonly TrainingRun[] = []): LocalEstimate {
  const params = draftParamsB(d, info, runs);
  const gpuList = info?.gpus ?? [];
  const chosen = d.gpus === 'auto' ? gpuList : gpuList.filter((g) => (d.gpus as number[]).includes(g.index));
  const capacity_gb = chosen.length ? Math.min(...chosen.map((g) => g.vram_mb)) / 1024 : 32;
  const picked = datasets.filter((x) => d.datasets.includes(x.id));
  const rows = picked.reduce((n, x) => n + x.rows, 0);
  const tokens = picked.reduce((n, x) => n + x.tokens_est, 0);
  const warnings: string[] = [];
  let vram: number | null = null;
  if (params != null) {
    const arch = d.method === 'pretrain' ? pretrainArch(d.pretrain) : null;
    vram = estimateVramGb({
      params_b: params, adapter: d.method === 'pretrain' ? 'full' : d.adapter, method: d.method, batch_size: d.hyper.batch_size, max_seq_len: d.hyper.max_seq_len, lora_r: d.lora.r,
      ...(arch ? { hidden: arch.hidden } : {}), num_generations: d.options.num_generations,
    });
  }
  const fits = vram == null ? null : vram <= capacity_gb * 0.95;
  if (vram != null && !fits) warnings.push(`About ${vram} GB is more than the ${Math.round(capacity_gb)} GB card. Try QLoRA, a smaller batch or shorter sequences.`);
  else if (vram != null && vram > capacity_gb * 0.8) warnings.push('Close to the memory limit: a long row could run out of memory.');
  const b = d.base.kind === 'hub' ? baseInfo(d.base.repo, info) : null;
  if (b?.moe && d.adapter !== 'qlora') warnings.push(`${b.label} is a mixture of experts: only 4-bit (QLoRA) fits here.`);
  if (b?.gated) warnings.push(`${b.label} is gated on the Hub: the server needs a Hugging Face token that accepted its licence.`);
  if (b && d.hyper.max_seq_len > b.context) warnings.push(`${b.label} reads at most ${b.context.toLocaleString('en-US')} tokens; longer sequences are cut.`);
  if (d.adapter === 'full' && d.method !== 'pretrain' && params != null && params > 1.5) warnings.push('Full fine-tuning a model this size needs far more memory than LoRA.');
  if (gpuList.some((g) => !g.bf16) && d.hyper.optimizer === 'adamw_torch_fused') warnings.push('The fused optimizer is fastest on newer cards; on V100 the 8-bit one saves memory.');
  const steps = estimateSteps(d, rows);
  if (steps != null && d.hyper.max_steps <= 0 && steps < 10) warnings.push('Very few steps: the model will barely change. Add data or passes.');
  return { vram_gb: vram, capacity_gb, fits, steps, rows, tokens, effective_batch: effectiveBatch(d.hyper, d.gpus), warnings };
}

/* ------------------------------------------------------------------ datasets: fields, mapping and the chat preview */

export interface FormatField {
  field: string;
  label: string;
  required: boolean;
  /** Column names that usually hold it, best first. */
  guess: string[];
}

export const FORMAT_FIELDS: Record<DatasetFormat, FormatField[]> = {
  chat: [{ field: 'messages', label: 'Conversation (a list of messages)', required: true, guess: ['messages', 'conversations', 'conversation', 'chat', 'dialog'] }],
  instruction: [
    { field: 'instruction', label: 'Instruction', required: true, guess: ['instruction', 'question', 'query', 'prompt', 'task'] },
    { field: 'input', label: 'Extra input', required: false, guess: ['input', 'context', 'document'] },
    { field: 'output', label: 'Answer', required: true, guess: ['output', 'response', 'answer', 'completion', 'target'] },
  ],
  completion: [
    { field: 'prompt', label: 'Prompt', required: true, guess: ['prompt', 'question', 'input', 'instruction'] },
    { field: 'completion', label: 'Completion', required: true, guess: ['completion', 'response', 'output', 'answer'] },
  ],
  text: [{ field: 'text', label: 'Text', required: true, guess: ['text', 'content', 'body', 'document', 'markdown'] }],
  preference: [
    { field: 'prompt', label: 'Prompt', required: true, guess: ['prompt', 'question', 'instruction'] },
    { field: 'chosen', label: 'Better answer', required: true, guess: ['chosen', 'preferred', 'good', 'accepted'] },
    { field: 'rejected', label: 'Worse answer', required: true, guess: ['rejected', 'dispreferred', 'bad'] },
  ],
  kto: [
    { field: 'prompt', label: 'Prompt', required: true, guess: ['prompt', 'question', 'instruction'] },
    { field: 'completion', label: 'Answer', required: true, guess: ['completion', 'response', 'output', 'answer'] },
    { field: 'label', label: 'Good? (true/false)', required: true, guess: ['label', 'good', 'thumbs_up', 'is_good', 'desirable'] },
  ],
  prompt_answer: [
    { field: 'prompt', label: 'Prompt', required: true, guess: ['prompt', 'question', 'problem', 'query'] },
    { field: 'answer', label: 'Reference answer', required: false, guess: ['answer', 'solution', 'target', 'label'] },
  ],
};

/** A mapping from the columns: an existing one kept, else the best guess per field. */
export function guessMapping(columns: readonly string[], format: DatasetFormat, current: Record<string, string> = {}): Record<string, string> {
  const lower = new Map(columns.map((c) => [c.toLowerCase(), c]));
  const out: Record<string, string> = {};
  for (const f of FORMAT_FIELDS[format]) {
    if (current[f.field] && columns.includes(current[f.field]!)) out[f.field] = current[f.field]!;
    else {
      const hit = f.guess.map((g) => lower.get(g)).find(Boolean);
      if (hit) out[f.field] = hit;
    }
  }
  return out;
}

export function mappingProblems(format: DatasetFormat, mapping: Record<string, string>, columns: readonly string[]): string[] {
  return FORMAT_FIELDS[format].filter((f) => f.required && !(mapping[f.field] && columns.includes(mapping[f.field]!))).map((f) => `Pick the column for "${f.label}".`);
}

export type PreviewRole = 'system' | 'user' | 'assistant' | 'text' | 'chosen' | 'rejected' | 'answer';
export interface PreviewTurn {
  role: PreviewRole;
  content: string;
  /** e.g. "good", "bad" for KTO. */
  tag?: string;
}

const str = (v: unknown): string => (v == null ? '' : typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v, null, 1));

function messagesOf(v: unknown): PreviewTurn[] {
  let list = v;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      return [{ role: 'user', content: list as string }];
    }
  }
  if (!Array.isArray(list)) return [];
  return list.map((m) => {
    const o = (m ?? {}) as Record<string, unknown>;
    const role = str(o['role'] ?? o['from']).toLowerCase();
    const r: PreviewRole = role === 'system' ? 'system' : role === 'assistant' || role === 'gpt' || role === 'model' || role === 'bot' ? 'assistant' : 'user';
    return { role: r, content: str(o['content'] ?? o['value'] ?? o['text']) };
  });
}

/** How one stored row will look to the trainer, as chat turns, after the mapping. */
export function previewTurns(row: Record<string, unknown> | undefined, format: DatasetFormat, mapping: Record<string, string>, system?: string): PreviewTurn[] {
  if (!row) return [];
  const get = (field: string): unknown => row[mapping[field] ?? field];
  const sys: PreviewTurn[] = system?.trim() && format !== 'text' ? [{ role: 'system', content: system.trim() }] : [];
  switch (format) {
    case 'chat': {
      const turns = messagesOf(get('messages'));
      return turns.some((t) => t.role === 'system') ? turns : [...sys, ...turns];
    }
    case 'instruction': {
      const input = str(get('input')).trim();
      return [...sys, { role: 'user', content: `${str(get('instruction'))}${input ? `\n\n${input}` : ''}` }, { role: 'assistant', content: str(get('output')) }];
    }
    case 'completion':
      return [...sys, { role: 'user', content: str(get('prompt')) }, { role: 'assistant', content: str(get('completion')) }];
    case 'text':
      return [{ role: 'text', content: str(get('text')) }];
    case 'preference':
      return [...sys, { role: 'user', content: str(get('prompt')) }, { role: 'chosen', content: str(get('chosen')) }, { role: 'rejected', content: str(get('rejected')) }];
    case 'kto': {
      const l = get('label');
      const good = l === true || l === 1 || /^(true|1|yes|good|up)$/i.test(str(l));
      return [...sys, { role: 'user', content: str(get('prompt')) }, { role: 'assistant', content: str(get('completion')), tag: good ? 'good' : 'bad' }];
    }
    case 'prompt_answer': {
      const answer = str(get('answer'));
      return [...sys, { role: 'user', content: str(get('prompt')) }, ...(answer ? [{ role: 'answer' as const, content: answer }] : [])];
    }
  }
}

/** Formats a method can use, as a sentence ("conversations, instruction / answer or prompt / completion"). */
export function formatsSentence(method: TrainingMethod): string {
  const list = METHOD_FORMATS[method].map((f) => DATASET_FORMAT_LABEL[f].toLowerCase());
  return list.length <= 1 ? (list[0] ?? '') : `${list.slice(0, -1).join(', ')} or ${list[list.length - 1]}`;
}

export const SOURCE_LABEL: Record<Dataset['source'], string> = { upload: 'Uploaded', huggingface: 'Hugging Face', synthetic: 'Written by a teacher', mix: 'Mix', manual: 'Made by hand', split: 'Split', chat: 'From chats' };

/** Defaults of a teacher-written dataset (= DatasetSynthesizeSchema's). */
export function newSynthesize(teacher = ''): DatasetSynthesize {
  return { name: '', teacher, kind: 'chat', brief: '', seeds: [], count: 500, temperature: 0.8, max_tokens: 1024, turns: 1, min_quality: 0, concurrency: 4 };
}

/** Defaults of a Hub import (= DatasetImportSchema's). */
export function newImport(): DatasetImport {
  return { repo: '', split: 'train', max_rows: 100_000 };
}

/* ------------------------------------------------------------------ runs and metrics */

export const ACTIVE_RUN_STATES: ReadonlySet<TrainingRun['state']> = new Set(['queued', 'running']);
export const isActiveRun = (r: Pick<TrainingRun, 'state'>): boolean => ACTIVE_RUN_STATES.has(r.state);

/** Merge new points into a list sorted by step (a later point for the same step wins). */
export function mergePoints(list: readonly TrainingMetricPoint[], more: readonly TrainingMetricPoint[]): TrainingMetricPoint[] {
  if (!more.length) return list as TrainingMetricPoint[];
  const last = list[list.length - 1];
  if (last && more.every((p, i) => p.step > (i === 0 ? last.step : more[i - 1]!.step))) return [...list, ...more];
  const by = new Map<number, TrainingMetricPoint>();
  for (const p of list) by.set(p.step, p);
  for (const p of more) by.set(p.step, { ...by.get(p.step), ...p });
  return [...by.values()].sort((a, b) => a.step - b.step);
}

export interface MetricSeries {
  /** Epoch ms of each point. */
  times: number[];
  steps: number[];
  loss: number[];
  /** Eval loss carried between evaluations (NaN before the first one). */
  evalLoss: number[];
  lr: number[];
  reward: number[];
  margin: number[];
  accuracy: number[];
  gradNorm: number[];
  /** Per-reward lines of GRPO, by reward type. */
  rewards: Record<string, number[]>;
  /** Raw eval points, for markers. */
  evals: { step: number; t: number; value: number }[];
}

/** Arrays for the charts. Times are strictly increasing (a duplicate second is nudged by a millisecond). */
export function metricSeries(points: readonly TrainingMetricPoint[]): MetricSeries {
  const n = points.length;
  const s: MetricSeries = { times: [], steps: [], loss: [], evalLoss: [], lr: [], reward: [], margin: [], accuracy: [], gradNorm: [], rewards: {}, evals: [] };
  const rewardKeys = new Set<string>();
  for (const p of points) for (const k of Object.keys(p.rewards ?? {})) rewardKeys.add(k);
  for (const k of rewardKeys) s.rewards[k] = [];
  let prevT = -Infinity;
  let lastLoss = NaN;
  for (let i = 0; i < n; i++) {
    const p = points[i]!;
    let t = p.t * 1000;
    if (t <= prevT) t = prevT + 1;
    prevT = t;
    s.times.push(t);
    s.steps.push(p.step);
    if (p.loss != null && Number.isFinite(p.loss)) lastLoss = p.loss;
    s.loss.push(p.loss ?? lastLoss);
    s.lr.push(p.learning_rate ?? NaN);
    s.reward.push(p.reward ?? NaN);
    s.margin.push(p.rewards_margin ?? NaN);
    s.accuracy.push(p.rewards_accuracy ?? NaN);
    s.gradNorm.push(p.grad_norm ?? NaN);
    for (const k of rewardKeys) s.rewards[k]!.push(p.rewards?.[k] ?? NaN);
    if (p.eval_loss != null && Number.isFinite(p.eval_loss)) s.evals.push({ step: p.step, t, value: p.eval_loss });
  }
  // Eval loss: linear between evaluations, held after the last one.
  let k = 0;
  for (let i = 0; i < n; i++) {
    const t = s.times[i]!;
    while (k < s.evals.length - 1 && s.evals[k + 1]!.t <= t) k++;
    const a = s.evals[k];
    const b = s.evals[k + 1];
    if (!a || t < a.t) s.evalLoss.push(NaN);
    else if (!b) s.evalLoss.push(a.value);
    else s.evalLoss.push(a.value + ((b.value - a.value) * (t - a.t)) / Math.max(1, b.t - a.t));
  }
  return s;
}

/** Has any finite value. */
export const hasData = (a: ArrayLike<number>): boolean => Array.prototype.some.call(a, (v: number) => Number.isFinite(v));

/** Smoothed copy (exponential moving average, like TensorBoard's slider). */
export function smooth(values: readonly number[], weight = 0.6): number[] {
  let last = NaN;
  return values.map((v) => {
    if (!Number.isFinite(v)) return last;
    last = Number.isFinite(last) ? last * weight + v * (1 - weight) : v;
    return last;
  });
}

/** Percent done of a run, 0..1. */
export function runProgress(r: Pick<TrainingRun, 'progress' | 'step' | 'total_steps' | 'state'>): number {
  if (r.state === 'succeeded') return 1;
  if (r.total_steps && r.total_steps > 0) return Math.max(0, Math.min(1, r.step / r.total_steps));
  return Math.max(0, Math.min(1, r.progress > 1 ? r.progress / 100 : r.progress));
}

/* ------------------------------------------------------------------ formatting */

/** 4B, 0.6B, 33.5M (from a count of parameters). */
export function formatParams(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '–';
  if (n >= 1e9) return `${trimNum(n / 1e9, n >= 1e10 ? 0 : 1)}B`;
  if (n >= 1e6) return `${trimNum(n / 1e6, 1)}M`;
  if (n >= 1e3) return `${trimNum(n / 1e3, 0)}k`;
  return String(Math.round(n));
}

/** 0.6B, 14B (from billions). */
export const formatBillions = (b: number): string => (b >= 1e-3 ? (b < 1 ? `${trimNum(b * 1000, 0)}M` : `${trimNum(b, 1)}B`) : '–');

function trimNum(v: number, digits: number): string {
  return v.toFixed(digits).replace(/\.0+$|(\.\d*?[1-9])0+$/, '$1');
}

/** 2e-4, 5e-6, 0.001. */
export function formatLr(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '–';
  if (v === 0) return '0';
  if (v >= 0.001) return trimNum(v, 4);
  const [m, e] = v.toExponential(1).split('e');
  return `${m!.replace(/\.0$/, '')}e${Number(e)}`;
}

/** "about 2 h 10 min", "4 min", "under a minute". */
export function formatEta(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '–';
  if (seconds < 60) return 'under a minute';
  const m = Math.round(seconds / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  return r ? `${h} h ${r} min` : `${h} h`;
}

/** Log-scale slider position (0..1000) of a learning rate between 1e-7 and 1e-2, and back. */
export const LR_MIN = 1e-7;
export const LR_MAX = 1e-2;
export function lrToSlider(lr: number): number {
  const v = Math.max(LR_MIN, Math.min(LR_MAX, lr));
  return Math.round(((Math.log10(v) - Math.log10(LR_MIN)) / (Math.log10(LR_MAX) - Math.log10(LR_MIN))) * 1000);
}
export function sliderToLr(pos: number): number {
  const e = Math.log10(LR_MIN) + (Math.max(0, Math.min(1000, pos)) / 1000) * (Math.log10(LR_MAX) - Math.log10(LR_MIN));
  const v = 10 ** e;
  // Two significant digits, so the number stays readable (2e-4, 1.5e-5).
  return Number(v.toPrecision(2));
}

export { DATASET_FORMAT_LABEL, METHOD_INFO, METHOD_FORMATS };
