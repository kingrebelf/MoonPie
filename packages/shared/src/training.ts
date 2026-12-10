import { z } from 'zod';

/**
 * Training studio (docs/TRAINING.md): fine-tune, continue pre-training, align, distil and pre-train language models on
 * the server's GPUs with Unsloth (workers/train). A run is a job of kind `train` (id `tr_...`); datasets are their own
 * records (id `ds_...`). Routes `/v1/training/*`, scope `training`. Finished models can be exported (merged 16-bit,
 * GGUF) and added to the LLM library, so they show up in chat.
 *
 * This file is the contract the worker, the server and both studios build against.
 */

export { TRAINING_ROUTES } from './training-routes.js';

export const TRAIN_RUN_ID = /^tr_[a-z0-9]{6,40}$/;
export const DATASET_ID = /^ds_[a-z0-9]{6,40}$/;
/** A Hugging Face repo id, owner/name. */
export const HUB_REPO = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/;
/** A Hub model name for fields the worker hands to `from_pretrained` (teacher, tokenizer): never `.` or `..` as the name. */
export const HUB_MODEL = /^[A-Za-z0-9][\w.-]*\/(?!\.\.?$)[\w.-]+$/;

/* ------------------------------------------------------------------ datasets */

/**
 * Row shapes the trainer understands:
 * - chat:        {messages: [{role, content}]}                          (SFT, distil)
 * - instruction: {instruction, input?, output}                          (SFT; Alpaca)
 * - completion:  {prompt, completion}                                   (SFT)
 * - text:        {text}                                                 (continued pre-training, pre-training)
 * - preference:  {prompt, chosen, rejected}                             (DPO, ORPO, SimPO)
 * - kto:         {prompt, completion, label: boolean}                   (KTO)
 * - prompt_answer: {prompt, answer?}                                    (GRPO; answer feeds the rewards)
 */
export const DATASET_FORMATS = ['chat', 'instruction', 'completion', 'text', 'preference', 'kto', 'prompt_answer'] as const;
export type DatasetFormat = (typeof DATASET_FORMATS)[number];

export const DATASET_FORMAT_LABEL: Record<DatasetFormat, string> = {
  chat: 'Conversations',
  instruction: 'Instruction / answer',
  completion: 'Prompt / completion',
  text: 'Plain text',
  preference: 'Chosen vs rejected',
  kto: 'Good / bad answers',
  prompt_answer: 'Prompts with answers (RL)',
};

/** Which dataset formats each method can train on. */
export const METHOD_FORMATS: Record<TrainingMethod, readonly DatasetFormat[]> = {
  sft: ['chat', 'instruction', 'completion'],
  cpt: ['text'],
  dpo: ['preference'],
  orpo: ['preference'],
  simpo: ['preference'],
  kto: ['kto'],
  grpo: ['prompt_answer'],
  distill: ['chat', 'instruction', 'completion', 'prompt_answer', 'text'],
  pretrain: ['text'],
};

/** Map source columns onto the format's fields (e.g. {instruction: 'question', output: 'response'}). */
export const ColumnMappingSchema = z.record(z.string().min(1).max(64), z.string().min(1).max(200));

/** `downloading` / `paused`: a Hub download of the Dataset Library (dataset-library.ts). */
export const DATASET_STATES = ['ready', 'importing', 'generating', 'downloading', 'paused', 'failed'] as const;
export type DatasetState = (typeof DATASET_STATES)[number];

export interface Dataset {
  id: string;
  name: string;
  format: DatasetFormat;
  /** `manual`: made by hand in the builder; `split`: a split of another dataset; `chat`: captured from chats. */
  source: 'upload' | 'huggingface' | 'synthetic' | 'mix' | 'manual' | 'split' | 'chat';
  /** Hub repo, file name or teacher model, for display. */
  origin: string | null;
  state: DatasetState;
  /** The job that fills it (import or synthesis), while it runs. */
  job_id: string | null;
  error: string | null;
  rows: number;
  /** Rough token count (characters / 4) of all rows. */
  tokens_est: number;
  columns: string[];
  mapping: Record<string, string>;
  /** Up to five rows as stored, for the list. */
  preview: Record<string, unknown>[];
  created_at: number;
  owner: string;
  bytes: number;
  /** The Dataset Library's fields (dataset-library.ts); absent on servers without it. */
  library?: import('./dataset-library.js').DatasetLibraryFields;
}

export const DatasetPatchSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  format: z.enum(DATASET_FORMATS).optional(),
  mapping: ColumnMappingSchema.optional(),
});
export type DatasetPatch = z.infer<typeof DatasetPatchSchema>;

export const DatasetUploadSchema = z.object({
  filename: z.string().min(1).max(200),
  /** base64 of the file (the multipart form is also accepted). */
  data: z.string().min(1),
  name: z.string().trim().min(1).max(120).optional(),
  /** Guessed from the columns when absent. */
  format: z.enum(DATASET_FORMATS).optional(),
  mapping: ColumnMappingSchema.optional(),
});
export type DatasetUpload = z.infer<typeof DatasetUploadSchema>;

export const DatasetImportSchema = z.object({
  /** owner/name on the Hub. */
  repo: z.string().regex(/^[A-Za-z0-9][\w.-]*\/[\w.-]+$/, 'use owner/name'),
  subset: z.string().max(100).optional(),
  split: z.string().max(100).default('train'),
  revision: z.string().max(100).optional(),
  max_rows: z.number().int().min(1).max(5_000_000).default(100_000),
  name: z.string().trim().min(1).max(120).optional(),
  format: z.enum(DATASET_FORMATS).optional(),
  mapping: ColumnMappingSchema.optional(),
});
export type DatasetImport = z.infer<typeof DatasetImportSchema>;

export const SYNTH_KINDS = ['chat', 'instruction', 'preference', 'reasoning', 'prompt_answer', 'text'] as const;
export type SynthKind = (typeof SYNTH_KINDS)[number];

/** A teacher model writes a dataset: the "big model trains the small one" path (distillation by data). */
export const DatasetSynthesizeSchema = z.object({
  name: z.string().trim().min(1).max(120),
  /** An LLM library model id (the teacher). */
  teacher: z.string().min(1).max(200),
  kind: z.enum(SYNTH_KINDS).default('chat'),
  /** What the data should teach, in plain words. */
  brief: z.string().trim().min(1).max(8000),
  /** Optional seed prompts or topics, one per entry; the teacher varies around them. */
  seeds: z.array(z.string().max(2000)).max(2000).default([]),
  /** Optional: turn an existing dataset's prompts into answers from the teacher. */
  from_dataset: z.string().regex(DATASET_ID).optional(),
  count: z.number().int().min(1).max(50_000).default(500),
  system_prompt: z.string().max(8000).optional(),
  temperature: z.number().min(0).max(2).default(0.8),
  max_tokens: z.number().int().min(16).max(8192).default(1024),
  /** Turns per conversation for kind chat. */
  turns: z.number().int().min(1).max(8).default(1),
  /** Ask the teacher to grade each row (1-10) and drop the ones below this. 0: keep everything. */
  min_quality: z.number().int().min(0).max(10).default(0),
  /** Parallel requests to the teacher. */
  concurrency: z.number().int().min(1).max(16).default(4),
  /**
   * Optional: split the rows between topics (skills), each with its own brief and seeds; `count` rows of each, in
   * turn. `brief` stays the overall goal. Teaching courses use it to write one round's lessons in one dataset.
   */
  topics: z
    .array(z.object({ label: z.string().trim().min(1).max(80), brief: z.string().trim().min(1).max(4000), count: z.number().int().min(0).max(50_000), seeds: z.array(z.string().max(2000)).max(200).default([]) }))
    .max(32)
    .optional(),
});
export type DatasetSynthesize = z.infer<typeof DatasetSynthesizeSchema>;

/* ------------------------------------------------------------------ methods and settings */

export const TRAINING_METHODS = ['sft', 'cpt', 'dpo', 'orpo', 'simpo', 'kto', 'grpo', 'distill', 'pretrain'] as const;
export type TrainingMethod = (typeof TRAINING_METHODS)[number];

export const METHOD_INFO: Record<TrainingMethod, { label: string; blurb: string }> = {
  sft: { label: 'Fine-tune (SFT)', blurb: 'Teach a skill, a style or a format from examples of the answers you want.' },
  cpt: { label: 'Continued pre-training', blurb: 'Feed raw text (a domain, a codebase, a language) so the model knows it.' },
  dpo: { label: 'Preferences (DPO)', blurb: 'Show a better and a worse answer for each prompt; the model leans to the better.' },
  orpo: { label: 'Preferences (ORPO)', blurb: 'Fine-tune and align in one pass, no reference model; lighter than DPO.' },
  simpo: { label: 'Preferences (SimPO)', blurb: 'Reference-free preference training with a length-normalised reward.' },
  kto: { label: 'Good / bad (KTO)', blurb: 'Only thumbs up or down per answer, no pairs needed.' },
  grpo: { label: 'Reasoning RL (GRPO)', blurb: 'The model tries several answers per prompt and learns from rewards you define.' },
  distill: { label: 'Teacher → student', blurb: 'A bigger model teaches a smaller one, by writing its data or by its own probabilities.' },
  pretrain: { label: 'Build from scratch', blurb: 'A new small model, randomly initialised, trained on your text.' },
};

export const ADAPTERS = ['qlora', 'lora', 'full'] as const;
export type Adapter = (typeof ADAPTERS)[number];

export const LORA_TARGETS = ['q_proj', 'k_proj', 'v_proj', 'o_proj', 'gate_proj', 'up_proj', 'down_proj', 'embed_tokens', 'lm_head'] as const;

export const LoraSchema = z.object({
  r: z.number().int().min(1).max(512).default(16),
  alpha: z.number().int().min(1).max(1024).default(16),
  dropout: z.number().min(0).max(0.5).default(0),
  target_modules: z.array(z.enum(LORA_TARGETS)).min(1).default(['q_proj', 'k_proj', 'v_proj', 'o_proj', 'gate_proj', 'up_proj', 'down_proj']),
  /** Rank-stabilised LoRA (alpha / sqrt(r)). */
  use_rslora: z.boolean().default(false),
  use_dora: z.boolean().default(false),
  /** LoftQ initialisation (QLoRA only). */
  loftq: z.boolean().default(false),
});

export const SCHEDULERS = ['linear', 'cosine', 'cosine_with_restarts', 'constant', 'constant_with_warmup', 'polynomial', 'inverse_sqrt', 'warmup_stable_decay'] as const;
export const OPTIMIZERS = ['adamw_8bit', 'paged_adamw_8bit', 'adamw_torch', 'adamw_torch_fused', 'adafactor', 'lion_8bit', 'sgd'] as const;

export const HyperSchema = z.object({
  /** Exactly one of epochs and max_steps is used: max_steps > 0 wins. */
  epochs: z.number().min(0.01).max(100).default(1),
  max_steps: z.number().int().min(0).max(10_000_000).default(0),
  learning_rate: z.number().gt(0).max(1).default(2e-4),
  scheduler: z.enum(SCHEDULERS).default('linear'),
  warmup_ratio: z.number().min(0).max(0.5).default(0.03),
  warmup_steps: z.number().int().min(0).max(100_000).default(0),
  batch_size: z.number().int().min(1).max(512).default(2),
  grad_accum: z.number().int().min(1).max(1024).default(4),
  max_seq_len: z.number().int().min(64).max(131_072).default(2048),
  /** Pack short rows together (SFT / CPT). */
  packing: z.boolean().default(false),
  /** Train on the assistant's turns only (SFT). */
  completion_only: z.boolean().default(true),
  weight_decay: z.number().min(0).max(1).default(0.01),
  optimizer: z.enum(OPTIMIZERS).default('adamw_8bit'),
  max_grad_norm: z.number().min(0).max(100).default(1),
  /** NEFTune noise on embeddings (SFT); 0 = off. */
  neftune_alpha: z.number().min(0).max(50).default(0),
  seed: z.number().int().min(0).max(2 ** 31 - 1).default(3407),
  gradient_checkpointing: z.enum(['unsloth', 'true', 'false']).default('unsloth'),
  /** Share of the dataset held out for evaluation (0 = none). */
  eval_split: z.number().min(0).max(0.5).default(0.02),
  eval_steps: z.number().int().min(0).max(1_000_000).default(0),
  save_steps: z.number().int().min(0).max(1_000_000).default(0),
  save_total_limit: z.number().int().min(1).max(100).default(3),
  /** Stop when eval loss has not improved for this many evaluations (0 = off). */
  early_stopping_patience: z.number().int().min(0).max(100).default(0),
  logging_steps: z.number().int().min(1).max(10_000).default(1),
});
export type Hyper = z.infer<typeof HyperSchema>;

export const GRPO_REWARDS = ['exact', 'contains', 'numeric', 'regex', 'format', 'length', 'xml_tags', 'no_repeat'] as const;
export const GrpoRewardSchema = z.object({
  type: z.enum(GRPO_REWARDS),
  weight: z.number().min(-10).max(10).default(1),
  /** regex: the pattern a good answer matches; format/xml_tags: the tag names, e.g. "think,answer". */
  pattern: z.string().max(500).optional(),
  /** length: the ideal length in characters. */
  target: z.number().int().min(1).max(100_000).optional(),
});

export const MethodOptionsSchema = z.object({
  /** DPO / ORPO / SimPO / KTO strength. */
  beta: z.number().min(0).max(10).default(0.1),
  dpo_loss: z.enum(['sigmoid', 'ipo', 'hinge', 'robust', 'bco_pair']).default('sigmoid'),
  simpo_gamma: z.number().min(0).max(10).default(0.5),
  kto_desirable_weight: z.number().min(0).max(10).default(1),
  kto_undesirable_weight: z.number().min(0).max(10).default(1),
  /** GRPO */
  num_generations: z.number().int().min(2).max(64).default(4),
  max_prompt_len: z.number().int().min(16).max(32_768).default(512),
  max_completion_len: z.number().int().min(16).max(32_768).default(512),
  temperature: z.number().min(0).max(2).default(1),
  rewards: z.array(GrpoRewardSchema).max(16).default([{ type: 'exact', weight: 2 }, { type: 'format', weight: 0.5, pattern: 'think,answer' }]),
  /** Continued pre-training: also train the embeddings and output head, at a smaller learning rate. */
  train_embeddings: z.boolean().default(false),
  embedding_lr: z.number().gt(0).max(1).default(5e-6),
  /** Distillation by probabilities: a Hugging Face teacher with the same tokenizer as the student. */
  distill_mode: z.enum(['data', 'logits']).default('data'),
  teacher_hf: z.string().max(200).regex(HUB_MODEL, 'use owner/name (a Hugging Face repo, not a path)').optional(),
  distill_alpha: z.number().min(0).max(1).default(0.5),
  distill_temperature: z.number().min(0.5).max(10).default(2),
});
export type MethodOptions = z.infer<typeof MethodOptionsSchema>;

/** Architecture of a model built from scratch (Llama-style decoder). */
export const PRETRAIN_PRESETS = {
  nano: { label: 'Nano (~25M)', hidden: 384, layers: 6, heads: 6, kv_heads: 6, intermediate: 1024, context: 1024 },
  micro: { label: 'Micro (~110M)', hidden: 768, layers: 12, heads: 12, kv_heads: 4, intermediate: 2048, context: 2048 },
  small: { label: 'Small (~350M)', hidden: 1024, layers: 24, heads: 16, kv_heads: 4, intermediate: 2816, context: 2048 },
  base: { label: 'Base (~1B)', hidden: 2048, layers: 22, heads: 32, kv_heads: 8, intermediate: 5632, context: 2048 },
} as const;
export type PretrainPreset = keyof typeof PRETRAIN_PRESETS;

export const PretrainSchema = z.object({
  preset: z.enum(['nano', 'micro', 'small', 'base', 'custom']).default('micro'),
  hidden: z.number().int().min(64).max(8192).optional(),
  layers: z.number().int().min(1).max(96).optional(),
  heads: z.number().int().min(1).max(128).optional(),
  kv_heads: z.number().int().min(1).max(128).optional(),
  intermediate: z.number().int().min(64).max(32_768).optional(),
  context: z.number().int().min(128).max(32_768).optional(),
  /** A Hub model whose tokenizer is reused (no new tokenizer is trained). */
  tokenizer_from: z.string().max(200).regex(HUB_MODEL, 'use owner/name (a Hugging Face repo, not a path)').default('unsloth/Qwen3-0.6B'),
});

/** What the run starts from. */
export const BaseSchema = z.discriminatedUnion('kind', [
  /** A Hugging Face repo (unsloth/... names get Unsloth's pre-quantised weights). */
  z.object({ kind: z.literal('hub'), repo: z.string().regex(/^[A-Za-z0-9][\w.-]*\/[\w.-]+$/), revision: z.string().max(100).optional() }),
  /** The result of an earlier run (its merged model, or its adapter on its base). */
  z.object({ kind: z.literal('run'), run: z.string().regex(TRAIN_RUN_ID) }),
  /** A new model (method pretrain). */
  z.object({ kind: z.literal('scratch') }),
]);
export type TrainingBase = z.infer<typeof BaseSchema>;

export const TrainingRunRequestSchema = z.object({
  name: z.string().trim().min(1).max(120),
  method: z.enum(TRAINING_METHODS),
  base: BaseSchema,
  adapter: z.enum(ADAPTERS).default('qlora'),
  lora: LoraSchema.prefault({}),
  /** Train datasets (mixed and shuffled) and an optional separate eval set. */
  datasets: z.array(z.string().regex(DATASET_ID)).min(1).max(16),
  eval_dataset: z.string().regex(DATASET_ID).optional(),
  hyper: HyperSchema.prefault({}),
  options: MethodOptionsSchema.prefault({}),
  pretrain: PretrainSchema.optional(),
  /** Chat template to format conversations with (null: the base model's own). */
  chat_template: z.string().max(64).nullable().default(null),
  system_prompt: z.string().max(8000).optional(),
  /** Which GPU(s): 'auto' takes the first free eligible one. 2 GPUs run DDP (the model must fit on one). */
  gpus: z.union([z.literal('auto'), z.array(z.number().int().min(0).max(15)).min(1).max(2)]).default('auto'),
  /** Prompts generated with every checkpoint, to watch the model change. */
  sample_prompts: z.array(z.string().max(4000)).max(8).default([]),
  /** Export when the run finishes. */
  export: z.lazy(() => TrainingExportRequestSchema.optional()),
  /** Resume from this run's last checkpoint (set by the resume route). */
  resume_from: z.string().regex(TRAIN_RUN_ID).optional(),
});
export type TrainingRunRequest = z.infer<typeof TrainingRunRequestSchema>;

export const GGUF_QUANTS = ['q4_k_m', 'q5_k_m', 'q6_k', 'q8_0', 'f16', 'iq4_xs', 'q3_k_m'] as const;
/** Tensor types of an adapter GGUF (`convert_lora_to_gguf.py --outtype`). */
export const ADAPTER_GGUF_TYPES = ['f16', 'q8_0'] as const;

export const TrainingExportRequestSchema = z.object({
  /** Merge the adapter into 16-bit safetensors (needed for GGUF and other runtimes). */
  merged: z.boolean().default(true),
  /** GGUF files to write (llama.cpp convert + quantize). */
  gguf: z.array(z.enum(GGUF_QUANTS)).max(4).default(['q4_k_m']),
  /** Keep the LoRA adapter on its own too. */
  adapter: z.boolean().default(true),
  /** Add the first GGUF to the LLM library so it appears in chat (admin keys only). */
  register: z.boolean().default(false),
  /** The library id and label when registering. */
  model_id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/).optional(),
  label: z.string().max(120).optional(),
  /** Export this checkpoint instead of the final weights. */
  checkpoint: z.number().int().min(0).optional(),
  /**
   * Convert the LoRA alone into a llama.cpp adapter GGUF (`convert_lora_to_gguf.py`): a few MB to a few hundred, loaded
   * on top of a base model in chat (`--lora`). Adapter runs only.
   */
  adapter_gguf: z.boolean().default(false),
  /** Type of the adapter GGUF's tensors. */
  adapter_gguf_type: z.enum(ADAPTER_GGUF_TYPES).default('f16'),
  /**
   * Add the adapter GGUF to the LLM library as its own chat model on top of an existing library model (admin keys only).
   * The base model's replicas load it after a restart ("restart to apply").
   */
  register_adapter: z.lazy(() => RegisterAdapterSchema.optional()),
});
export type TrainingExportRequest = z.infer<typeof TrainingExportRequestSchema>;

/** The LLM library entry an exported adapter GGUF becomes (`register_adapter`). */
export const RegisterAdapterSchema = z.object({
  /** Id of a managed (llama-server) library model with the same architecture as the adapter's base. */
  base_model: z.string().min(1).max(96),
  model_id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/).optional(),
  label: z.string().max(120).optional(),
  /** Default strength in chat (1 = as trained, 0 = off). */
  scale: z.number().min(-4).max(4).default(1),
});
export type RegisterAdapter = z.infer<typeof RegisterAdapterSchema>;

/* ------------------------------------------------------------------ outside adapters and mixing */

/**
 * A PEFT LoRA adapter from the Hugging Face Hub. The train worker downloads only `adapter_config.json`, the
 * `.safetensors` weights and tokenizer files (never pickles), checks them, and keeps the adapter as a run-like record
 * (`origin: "import"`) that can be a `base: {kind: "run"}`, tried, exported and mixed.
 */
export const AdapterImportSchema = z.object({
  repo: z.string().regex(HUB_REPO, 'use owner/name'),
  revision: z.string().max(100).regex(/^[\w./-]+$/, 'a branch, tag or commit').optional(),
  /** A folder of the repo that holds the adapter (repos with several adapters). */
  subfolder: z.string().max(200).regex(/^[\w.-]+(\/[\w.-]+)*$/, 'a folder of the repo').refine((v) => !v.split('/').includes('..'), 'a folder of the repo').optional(),
  name: z.string().trim().min(1).max(120).optional(),
  /** The base's Hub repo when adapter_config.json names a local path (or the wrong repo). */
  base: z.string().regex(HUB_REPO, 'use owner/name').optional(),
});
export type AdapterImport = z.infer<typeof AdapterImportSchema>;

/** Most bytes an uploaded adapter may have (all its files together, decoded). */
export const ADAPTER_UPLOAD_MAX_BYTES = 360 * 1024 * 1024;

/**
 * An adapter uploaded as files (base64): one zip holding `adapter_config.json` and `adapter_model.safetensors` (and
 * optionally tokenizer files), or those files one by one. Pickled weights (`.bin`, `.pt`) are refused.
 */
export const AdapterUploadSchema = z.object({
  files: z.array(z.object({ filename: z.string().min(1).max(200).regex(/^[^/\\\0]+$/, 'a file name, not a path'), data: z.string().min(1) })).min(1).max(12),
  name: z.string().trim().min(1).max(120).optional(),
  base: z.string().regex(HUB_REPO, 'use owner/name').optional(),
});
export type AdapterUpload = z.infer<typeof AdapterUploadSchema>;

/** PEFT `add_weighted_adapter` combination types offered for mixing. */
export const ADAPTER_MIX_METHODS = ['linear', 'cat', 'svd', 'ties', 'dare_ties', 'dare_linear'] as const;
export type AdapterMixMethod = (typeof ADAPTER_MIX_METHODS)[number];

export const ADAPTER_MIX_INFO: Record<AdapterMixMethod, { label: string; blurb: string; same_rank: boolean; density: boolean }> = {
  linear: { label: 'Linear', blurb: 'A weighted sum of the adapters. Needs the same rank.', same_rank: true, density: false },
  cat: { label: 'Concatenate', blurb: 'Stacks the adapters side by side (rank adds up); exact, no information lost.', same_rank: false, density: false },
  svd: { label: 'SVD', blurb: 'Sums the full updates and keeps the strongest directions; any ranks.', same_rank: false, density: false },
  ties: { label: 'TIES', blurb: 'Keeps the largest changes (density) and resolves sign conflicts before summing.', same_rank: true, density: true },
  dare_ties: { label: 'DARE + TIES', blurb: 'Drops changes at random (density), rescales, then TIES.', same_rank: true, density: true },
  dare_linear: { label: 'DARE linear', blurb: 'Drops changes at random (density), rescales, then a weighted sum.', same_rank: true, density: true },
};

/** Combine adapters that share a base into a new adapter (a run-like record, `origin: "mix"`). */
export const AdapterMixSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    /** Adapter runs (trained, imported or mixed) of one base, each with its weight. */
    sources: z.array(z.object({ run: z.string().regex(TRAIN_RUN_ID), weight: z.number().min(-4).max(4).default(1) })).min(2).max(8),
    combination: z.enum(ADAPTER_MIX_METHODS).default('linear'),
    /** Share of each adapter's changes kept (ties, dare_ties, dare_linear). */
    density: z.number().gt(0).max(1).default(0.5),
    majority_sign_method: z.enum(['total', 'frequency']).default('total'),
    /** svd: the rank of the result (default: the largest source rank). */
    svd_rank: z.number().int().min(1).max(1024).optional(),
  })
  .refine((v) => new Set(v.sources.map((s) => s.run)).size === v.sources.length, { message: 'each run only once', path: ['sources'] });
export type AdapterMixRequest = z.infer<typeof AdapterMixSchema>;

/** Where a run-like record came from. */
export const RUN_ORIGINS = ['train', 'import', 'mix'] as const;
export type RunOrigin = (typeof RUN_ORIGINS)[number];

/** What is known about a LoRA adapter (from its adapter_config.json). */
export interface AdapterInfo {
  /** The base's Hub repo (adapter_config.json `base_model_name_or_path`, or the one given). */
  base_model: string;
  peft_type: string;
  r: number | null;
  alpha: number | null;
  target_modules: string[];
  bytes: number;
  /** Repo@revision, file name, or the mixed runs and method. */
  source: string;
}

/**
 * Do two bases name the same weights? Unsloth's pre-quantised repos (`-bnb-4bit`, `-unsloth-bnb-4bit`) are the same
 * model as their 16-bit repo; case does not matter.
 */
export function sameBaseModel(a: string, b: string): boolean {
  return normalBaseModel(a) === normalBaseModel(b);
}

/** A base repo without the quantisation suffixes Unsloth adds, lower case. */
export function normalBaseModel(repo: string): string {
  return repo.trim().toLowerCase().replace(/-(unsloth-)?bnb-4bit$/, '').replace(/-unsloth$/, '');
}

/* ------------------------------------------------------------------ runs and metrics */

export interface TrainingMetricPoint {
  /** Seconds since the epoch. */
  t: number;
  step: number;
  epoch?: number;
  loss?: number;
  eval_loss?: number;
  learning_rate?: number;
  grad_norm?: number;
  tokens_per_s?: number;
  gpu_mem_gb?: number;
  /** GRPO */
  reward?: number;
  reward_std?: number;
  kl?: number;
  /** Preference methods */
  rewards_margin?: number;
  rewards_accuracy?: number;
  /** Per-reward-function means for GRPO, by type. */
  rewards?: Record<string, number>;
}

export interface TrainingCheckpoint {
  step: number;
  eval_loss: number | null;
  at: number;
  /** Generations of the sample prompts at this checkpoint. */
  samples?: { prompt: string; output: string }[];
}

export interface TrainingExport {
  /** `adapter_gguf`: the LoRA alone as a llama.cpp adapter GGUF (`lora-<type>.gguf`). */
  kind: 'adapter' | 'merged' | 'gguf' | 'adapter_gguf';
  quant?: string;
  file: string;
  bytes: number;
  /** The LLM library id when it was registered. */
  model_id?: string;
  at: number;
}

export type TrainingRunState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface TrainingRun {
  id: string;
  name: string;
  method: TrainingMethod;
  state: TrainingRunState;
  request: TrainingRunRequest;
  /** Human-readable base ("unsloth/Qwen3-4B", "run tr_x", "new micro model"). */
  base_label: string;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  error: string | null;
  progress: number;
  stage: string | null;
  step: number;
  total_steps: number | null;
  epoch: number | null;
  /** The latest metric point. */
  last: TrainingMetricPoint | null;
  best_eval_loss: number | null;
  eta_s: number | null;
  gpus: number[];
  trainable_params: number | null;
  total_params: number | null;
  checkpoints: TrainingCheckpoint[];
  exports: TrainingExport[];
  /** Export job in progress, if any. */
  export_job: string | null;
  owner: string;
  /** `train`: a training run; `import`: an outside adapter; `mix`: adapters combined. Absent on older servers (train). */
  origin?: RunOrigin;
  /** The LoRA adapter's facts, for imported and mixed adapters (and trained ones once known). */
  adapter_info?: AdapterInfo | null;
}

/* ------------------------------------------------------------------ catalogue and estimates */

export interface BaseModelInfo {
  repo: string;
  label: string;
  family: string;
  /** Billions of parameters (total; for MoE also the active count). */
  params_b: number;
  active_b?: number;
  moe?: boolean;
  context: number;
  /** Licence short name. */
  license: string;
  /** Gated on the Hub (needs an HF token). */
  gated?: boolean;
  vision?: boolean;
  note?: string;
}

/** Suggested bases that fit a 32 GB V100 with QLoRA (all fp16; no bf16 on V100). */
export const BASE_MODELS: readonly BaseModelInfo[] = [
  { repo: 'unsloth/Qwen3-0.6B', label: 'Qwen3 0.6B', family: 'Qwen3', params_b: 0.6, context: 32_768, license: 'Apache-2.0', note: 'Fast to try ideas on.' },
  { repo: 'unsloth/Qwen3-1.7B', label: 'Qwen3 1.7B', family: 'Qwen3', params_b: 1.7, context: 32_768, license: 'Apache-2.0' },
  { repo: 'unsloth/Qwen3-4B', label: 'Qwen3 4B', family: 'Qwen3', params_b: 4, context: 32_768, license: 'Apache-2.0' },
  { repo: 'unsloth/Qwen3-8B', label: 'Qwen3 8B', family: 'Qwen3', params_b: 8, context: 32_768, license: 'Apache-2.0' },
  { repo: 'unsloth/Qwen3-14B', label: 'Qwen3 14B', family: 'Qwen3', params_b: 14, context: 32_768, license: 'Apache-2.0', note: 'QLoRA only on 32 GB.' },
  { repo: 'unsloth/Qwen3-30B-A3B', label: 'Qwen3 30B-A3B (MoE)', family: 'Qwen3', params_b: 30, active_b: 3, moe: true, context: 32_768, license: 'Apache-2.0', note: 'MoE: 4-bit only here, tight on 32 GB; short sequences.' },
  { repo: 'unsloth/Llama-3.2-1B-Instruct', label: 'Llama 3.2 1B Instruct', family: 'Llama', params_b: 1, context: 131_072, license: 'Llama 3.2 Community' },
  { repo: 'unsloth/Llama-3.2-3B-Instruct', label: 'Llama 3.2 3B Instruct', family: 'Llama', params_b: 3, context: 131_072, license: 'Llama 3.2 Community' },
  { repo: 'unsloth/Meta-Llama-3.1-8B-Instruct', label: 'Llama 3.1 8B Instruct', family: 'Llama', params_b: 8, context: 131_072, license: 'Llama 3.1 Community' },
  { repo: 'unsloth/gemma-3-1b-it', label: 'Gemma 3 1B', family: 'Gemma', params_b: 1, context: 32_768, license: 'Gemma' },
  { repo: 'unsloth/gemma-3-4b-it', label: 'Gemma 3 4B', family: 'Gemma', params_b: 4, context: 131_072, license: 'Gemma', vision: true },
  { repo: 'unsloth/gemma-3-12b-it', label: 'Gemma 3 12B', family: 'Gemma', params_b: 12, context: 131_072, license: 'Gemma', vision: true, note: 'QLoRA only on 32 GB.' },
  { repo: 'unsloth/Phi-4-mini-instruct', label: 'Phi-4 mini', family: 'Phi', params_b: 3.8, context: 131_072, license: 'MIT' },
  { repo: 'unsloth/mistral-7b-instruct-v0.3', label: 'Mistral 7B Instruct v0.3', family: 'Mistral', params_b: 7, context: 32_768, license: 'Apache-2.0' },
  { repo: 'unsloth/gpt-oss-20b', label: 'gpt-oss 20B (MoE)', family: 'gpt-oss', params_b: 21, active_b: 3.6, moe: true, context: 131_072, license: 'Apache-2.0', note: 'MoE: 4-bit only here.' },
];

/**
 * Rough peak VRAM in GB for a run, for warnings in the studio (the worker measures the real number). fp16 weights are
 * 2 bytes/param, 4-bit about 0.55; LoRA adds little; full fine-tuning with 8-bit Adam about 12 bytes/param; activations
 * grow with batch x sequence (gradient checkpointing keeps them small).
 */
export function estimateVramGb(input: { params_b: number; adapter: Adapter; method: TrainingMethod; batch_size: number; max_seq_len: number; lora_r?: number; hidden?: number; num_generations?: number }): number {
  const p = input.params_b;
  const weights = input.adapter === 'qlora' ? p * 0.55 : p * 2;
  const train = input.adapter === 'full' ? p * 10 : (p * 2 * (input.lora_r ?? 16)) / 1000;
  const hidden = input.hidden ?? Math.max(1024, Math.round(Math.sqrt(p) * 2400));
  const seqs = input.batch_size * (input.method === 'grpo' ? (input.num_generations ?? 4) : 1) * (input.method === 'dpo' || input.method === 'orpo' || input.method === 'simpo' ? 2 : 1);
  const activations = (seqs * input.max_seq_len * hidden * 2 * 6) / 1e9;
  const reference = input.method === 'dpo' && input.adapter === 'full' ? weights : 0;
  return Math.round((weights + train + activations + reference + 1.2) * 10) / 10;
}

export interface TrainingInfo {
  available: boolean;
  /** Why not, when unavailable (worker not installed, no GPU). */
  detail: string | null;
  gpus: { index: number; name: string; vram_mb: number; free_mb: number; busy: boolean; bf16: boolean }[];
  base_models: readonly BaseModelInfo[];
  methods: readonly TrainingMethod[];
  /** LLM library models that can be teachers for synthetic data. */
  teachers: { id: string; label: string }[];
  chat_templates: string[];
  versions: Record<string, string>;
  /** The caller may register exports in the LLM library (admin). */
  can_register: boolean;
  /** Library models an adapter GGUF can be added on top of (managed llama-server models; admins only, else empty). */
  adapter_bases?: { id: string; label: string; arch: string | null }[];
}

export const TrainingEstimateSchema = TrainingRunRequestSchema.partial({ name: true, datasets: true });
export interface TrainingEstimate {
  vram_gb: number;
  fits: boolean;
  /** Total optimizer steps when the dataset sizes are known. */
  steps: number | null;
  /** Rough minutes on one V100 (tokens per second measured on this machine where known). */
  minutes: number | null;
  warnings: string[];
}

/* ------------------------------------------------------------------ teaching courses (teacher → student, by skill) */

/**
 * A teaching course: a teacher model of the LLM library teaches a student model (a Hub base or an earlier run) the
 * skills you pick. Each round the teacher writes lessons (a dataset) weighted towards the student's weak skills, the
 * student trains on them, then sits an exam the teacher wrote and grades; the next round's lessons follow the scores.
 * Routes `/v1/training/courses`, ids `tc_...`.
 */
export const TEACH_COURSE_ID = /^tc_[a-z0-9]{6,40}$/;

export interface TeachSkillInfo {
  id: string;
  label: string;
  /** One line for the picker. */
  blurb: string;
  /** What the teacher is told to teach. */
  brief: string;
  group: 'build' | 'think' | 'communicate' | 'know';
}

/** The disciplines a teacher can teach (plus your own, described in words). */
export const TEACH_SKILLS: readonly TeachSkillInfo[] = [
  { id: 'coding', group: 'build', label: 'Coding', blurb: 'Write correct, clean code in common languages', brief: 'Writing correct, idiomatic, well-structured code in Python, TypeScript/JavaScript, Go, Rust, C# and shell: functions, classes, small programs, with brief explanations where useful.' },
  { id: 'debugging', group: 'build', label: 'Debugging & code review', blurb: 'Find and fix bugs, review diffs, explain errors', brief: 'Reading code and error messages, finding the real cause of bugs, fixing them minimally, reviewing code for correctness, security and clarity.' },
  { id: 'agentic', group: 'build', label: 'Agentic work & tool use', blurb: 'Plan multi-step tasks, call tools, recover from errors', brief: 'Acting as an agent: breaking a task into steps, choosing and calling tools (shell, file edits, web search, APIs) with well-formed JSON arguments, reading tool results, recovering from failures and knowing when the task is done. Show tool calls and their results inside the assistant turns.' },
  { id: 'shell_devops', group: 'build', label: 'Shell, Linux & DevOps', blurb: 'Command line, Docker, CI, servers', brief: 'Linux command line, bash scripting, git, Docker and Compose, CI pipelines, nginx, systemd, diagnosing servers and deployments safely.' },
  { id: 'data_sql', group: 'build', label: 'Data & SQL', blurb: 'Queries, data cleaning, analysis', brief: 'Writing SQL (joins, window functions, indexes), cleaning and transforming data with pandas, reading tables and charts, and drawing sound conclusions from data.' },
  { id: 'math', group: 'think', label: 'Maths', blurb: 'Arithmetic to calculus, shown step by step', brief: 'Mathematics from arithmetic and algebra to probability, statistics and calculus, worked step by step with a clear final answer.' },
  { id: 'reasoning', group: 'think', label: 'Logic & reasoning', blurb: 'Puzzles, planning, careful multi-step thinking', brief: 'Careful multi-step reasoning: logic puzzles, planning and scheduling problems, estimating, spotting flawed arguments, checking an answer before giving it.' },
  { id: 'science', group: 'know', label: 'Science', blurb: 'Physics, chemistry, biology explained correctly', brief: 'Physics, chemistry, biology and earth science: explaining concepts correctly and solving quantitative problems.' },
  { id: 'knowledge', group: 'know', label: 'General knowledge', blurb: 'History, geography, culture, how things work', brief: 'Accurate general knowledge (history, geography, culture, technology, how everyday things work), saying plainly when something is uncertain.' },
  { id: 'instructions', group: 'communicate', label: 'Following instructions', blurb: 'Exact formats, constraints, JSON output', brief: 'Following instructions exactly: required formats, lengths, word limits, JSON or table output, several constraints at once, and asking when a request is ambiguous.' },
  { id: 'writing', group: 'communicate', label: 'Writing', blurb: 'Emails, docs, stories, clear prose', brief: 'Clear, well-organised writing in the asked tone: emails, documentation, reports, product copy, stories, editing and rewriting text.' },
  { id: 'summarising', group: 'communicate', label: 'Summarising & extraction', blurb: 'Condense long text, pull out facts', brief: 'Summarising long texts faithfully at different lengths, and extracting names, dates, numbers and structured fields from messy text.' },
  { id: 'conversation', group: 'communicate', label: 'Conversation & helpfulness', blurb: 'Natural, warm, useful multi-turn chat', brief: 'Natural, friendly, genuinely helpful multi-turn conversation: understanding what the person needs, asking good follow-up questions and remembering earlier turns.' },
  { id: 'multilingual', group: 'communicate', label: 'Languages & translation', blurb: 'Answer and translate across languages', brief: 'Understanding and answering in many languages (French, Spanish, German, Chinese, Japanese and more) and translating accurately while keeping tone and meaning.' },
];

/** How much the teacher should stress a skill. `boost` gives it about twice the lessons. */
export const TEACH_FOCUS = ['on', 'boost'] as const;
export type TeachFocus = (typeof TEACH_FOCUS)[number];

export const TeachSkillSchema = z.object({
  /** A catalogue id (TEACH_SKILLS) or your own id for a custom skill (then `label` and `brief` are needed). */
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/),
  focus: z.enum(TEACH_FOCUS).default('on'),
  label: z.string().trim().min(1).max(80).optional(),
  brief: z.string().trim().min(1).max(2000).optional(),
});
export type TeachSkill = z.infer<typeof TeachSkillSchema>;

export const TeachingCourseRequestSchema = z.object({
  name: z.string().trim().min(1).max(120),
  /** An LLM library model id: the teacher, who writes the lessons and the exams and grades them. */
  teacher: z.string().min(1).max(200),
  skills: z.array(TeachSkillSchema).min(1).max(24),
  /** Lesson → train → exam rounds (fewer when every skill reaches `target_score` sooner). */
  rounds: z.number().int().min(1).max(10).default(3),
  /** Lessons (rows) the teacher writes per round, split between the skills. */
  lessons_per_round: z.number().int().min(20).max(20_000).default(600),
  /** Exam questions per skill (the same exam every round, so the scores compare). */
  exam_per_skill: z.number().int().min(2).max(12).default(4),
  /** Lessons the teacher grades below this (1-10) are dropped. 0: keep everything. */
  min_quality: z.number().int().min(0).max(10).default(6),
  /** Shift each round's lessons towards the skills the student scored worst in. */
  adapt: z.boolean().default(true),
  /** Stop early once every skill averages at least this on the exam (1-10). */
  target_score: z.number().min(1).max(10).default(9),
  /** `reasoning`: lessons show their working (`<think>` blocks) before the answer. */
  style: z.enum(['chat', 'reasoning']).default('chat'),
  /**
   * A brand-new student (`run.base` scratch, sized by `run.pretrain`) first learns language in foundation rounds: the
   * teacher writes textbook-style passages about the skills (plus any `foundation_datasets`), and the student is
   * pre-trained on them (round 1) and keeps pre-training (later ones), before the lesson rounds start.
   */
  foundation_rounds: z.number().int().min(0).max(20).default(2),
  /** Passages the teacher writes per foundation round. */
  foundation_lessons: z.number().int().min(20).max(50_000).default(2000),
  /** Text datasets mixed into every foundation round (e.g. TinyStories or FineWeb-Edu from the Hub): far more text than a teacher can write. */
  foundation_datasets: z.array(z.string().regex(DATASET_ID)).max(8).default([]),
  /** Longest teacher reply per lesson. */
  max_tokens: z.number().int().min(256).max(8192).default(2048),
  /** Parallel teacher calls. */
  concurrency: z.number().int().min(1).max(16).default(4),
  /**
   * How the student trains each round: a run request without `datasets` (the course adds each round's lessons).
   * `method` is always `distill` (by data); `export` applies to the final model only.
   */
  run: TrainingRunRequestSchema.omit({ datasets: true, resume_from: true }).partial({ name: true, method: true }),
});
export type TeachingCourseRequest = z.infer<typeof TeachingCourseRequestSchema>;

export const TEACH_COURSE_STATES = ['writing_exam', 'writing_lessons', 'training', 'testing', 'done', 'failed', 'cancelled', 'interrupted'] as const;
export type TeachCourseState = (typeof TEACH_COURSE_STATES)[number];

export interface TeachCourseRound {
  round: number;
  /** `foundation`: text passages, the student pre-trains (a new model only). `lessons`: chat lessons, then the exam. */
  phase?: 'foundation' | 'lessons';
  /** Lessons asked per skill id. */
  lessons: Record<string, number>;
  dataset_id: string | null;
  run_id: string | null;
  /** Average exam score per skill id (1-10) after this round; null until tested. */
  scores: Record<string, number> | null;
  /** What the student got wrong, per skill (the grader's notes; the next round's lessons work on them). */
  weak_points?: Record<string, string[]>;
}

export interface TeachingCourse {
  id: string;
  name: string;
  state: TeachCourseState;
  /** What is happening now, in words. */
  detail: string | null;
  error: string | null;
  teacher: string;
  /** The student as the person picked it (a Hub repo or `run tr_...`). */
  student: string;
  skills: { id: string; label: string; focus: TeachFocus }[];
  rounds_planned: number;
  /** Foundation rounds planned (a brand-new student only). */
  foundation_planned?: number;
  rounds: TeachCourseRound[];
  /** The student's exam scores before any lesson (per skill id), when known. */
  baseline: Record<string, number> | null;
  exam_questions: number;
  /** The last finished round's run: the trained student. */
  final_run: string | null;
  created_at: number;
  updated_at: number;
}

/* ------------------------------------------------------------------ teaching course estimate */

export interface CourseEstimateInput {
  /** Parameters of the student (billions). */
  student_params_b: number;
  /** The student is a brand-new model. */
  scratch: boolean;
  adapter: Adapter;
  skills: number;
  rounds: number;
  lessons_per_round: number;
  foundation_rounds: number;
  foundation_lessons: number;
  /** Tokens of text in the foundation datasets, when any are picked. */
  foundation_dataset_tokens: number;
  exam_per_skill: number;
  style: 'chat' | 'reasoning';
  max_tokens: number;
  min_quality: number;
  epochs: number;
  /** What the teacher writes per second across its parallel requests (measure it in chat; ~90 per stream on a V100 for Qwen4-35B-A3B). */
  teacher_tokens_per_s: number;
}

export interface CourseEstimate {
  /** Minutes per part, the whole course if every round runs. */
  minutes: { writing: number; training: number; exams: number; total: number };
  /** Tokens the teacher writes, and the tokens the student trains on. */
  teacher_tokens: number;
  train_tokens: number;
  lessons_per_skill: number;
  /** For a new model: its training tokens as a share of the ~20 tokens per parameter it needs (1 = enough). */
  data_coverage: number | null;
  /** What to expect, in words: a short headline and a few notes. */
  outcome: { level: 'tiny' | 'small' | 'clear' | 'strong'; headline: string; notes: string[] };
}

/**
 * Rough planning numbers for a teaching course: how long the teacher writes, the student trains and the exams take,
 * and what the student is likely to be able to do at the end. Uses the same throughput table as the run estimate
 * (about 2500 tokens/s for a 1B model with QLoRA on one V100). These are estimates for choosing settings, not promises.
 */
export function estimateCourse(input: CourseEstimateInput): CourseEstimate {
  const lessonTokens = Math.min(input.max_tokens, input.style === 'reasoning' ? 1400 : 650) + 120;
  const passageTokens = Math.min(input.max_tokens, 700) + 60;
  // Rejected rows and the grading call cost extra teacher time when a quality bar is set.
  const quality = input.min_quality > 0 ? 1.35 : 1.05;
  const foundations = input.scratch ? Math.max(1, input.foundation_rounds) : 0;
  const lessonRows = input.rounds * input.lessons_per_round;
  const passageRows = foundations * input.foundation_lessons;
  const examQuestions = input.skills * input.exam_per_skill;
  const examTeacherTokens = examQuestions * 450 + input.rounds * examQuestions * 120 * (input.scratch ? 1 : 2) / 2;
  const teacherTokens = Math.round((lessonRows * lessonTokens + passageRows * passageTokens) * quality + examTeacherTokens);
  const teacherSpeed = Math.max(1, input.teacher_tokens_per_s);
  const writing = teacherTokens / teacherSpeed / 60;

  const lessonTrainTokens = lessonRows * lessonTokens * Math.max(0.01, input.epochs);
  const foundationTrainTokens = (passageRows * passageTokens + foundations * input.foundation_dataset_tokens) * Math.max(0.01, input.epochs);
  const trainTokens = Math.round(lessonTrainTokens + foundationTrainTokens);
  const params = Math.max(0.005, input.student_params_b);
  const adapterSpeed = input.adapter === 'full' ? 0.55 : input.adapter === 'lora' ? 1.25 : 1;
  const trainSpeed = (2500 / Math.max(0.05, params)) * adapterSpeed;
  // Every run loads the model first (about a minute, more for big ones).
  const loads = (input.rounds + foundations) * (1 + params * 0.6);
  const training = (lessonTrainTokens / (trainSpeed * 0.8) + foundationTrainTokens / (trainSpeed * 1.05)) / 60 + loads;
  // Exams: the student generates up to 1024 tokens per question at plain-HF speed, plus a model load.
  const studentGen = Math.max(6, 40 / Math.max(0.3, params));
  const exams = input.rounds * ((examQuestions * 500) / studentGen / 60 + 1 + params * 0.6) * (input.scratch ? 1 : 1.3);
  const total = writing + training + exams;
  const round = (n: number): number => Math.max(1, Math.round(n));

  const lessonsPerSkill = input.skills > 0 ? Math.round(lessonRows / input.skills) : 0;
  const notes: string[] = [];
  let level: CourseEstimate['outcome']['level'];
  let headline: string;
  let coverage: number | null = null;
  if (input.scratch) {
    coverage = trainTokens / (params * 1e9 * 20);
    if (coverage < 0.05) {
      level = 'tiny';
      headline = 'It will learn word patterns and short phrases, not yet real sentences or answers.';
    } else if (coverage < 0.3) {
      level = 'small';
      headline = 'Simple, mostly grammatical sentences on familiar topics; answers will be shallow and often wrong.';
    } else if (coverage < 1) {
      level = 'clear';
      headline = 'Coherent short text and basic question answering in the taught skills, with frequent mistakes.';
    } else {
      level = 'strong';
      headline = `A small but usable model for simple tasks at its size (${params < 0.2 ? 'think TinyStories-class' : 'think SmolLM-class'}).`;
    }
    const tok = (n: number): string => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)}M`);
    notes.push(`It reads about ${tok(trainTokens)} tokens; a model this size wants about ${tok(params * 1e9 * 20)} (20 per parameter).`);
    if (coverage < 1) notes.push('Add a big text dataset (TinyStories, FineWeb-Edu) to the foundation rounds, or more foundation rounds: a teacher alone writes too slowly to fill a new model.');
    if (params > 0.5) notes.push('From-scratch models above ~0.5B need billions of tokens; a smaller size gets further with the same time.');
  } else {
    if (lessonsPerSkill < 150) {
      level = 'tiny';
      headline = 'A light nudge: the student picks up the teacher\'s style and format more than new ability.';
    } else if (lessonsPerSkill < 800) {
      level = 'small';
      headline = 'Noticeably better at the common tasks of each skill, in the teacher\'s style.';
    } else if (lessonsPerSkill < 4000) {
      level = 'clear';
      headline = 'Clear gains in the taught skills; on narrow, familiar tasks it gets close to the teacher.';
    } else {
      level = 'strong';
      headline = 'Strong gains: as close to the teacher on these skills as a model of its size can get.';
    }
    notes.push(`About ${lessonsPerSkill.toLocaleString('en-US')} lessons per skill over the course.`);
    if (params < 2) notes.push('Below ~2B parameters, coding and agentic work stay limited: expect simple scripts and short tool chains, not long projects.');
    notes.push('The student cannot become better than the teacher, and skills not taught can slip a little.');
  }
  notes.push('The exam after every round shows the real gain per skill; the next round puts more lessons where it is weak.');
  return {
    minutes: { writing: round(writing), training: round(training), exams: round(exams), total: round(total) },
    teacher_tokens: teacherTokens,
    train_tokens: trainTokens,
    lessons_per_skill: lessonsPerSkill,
    data_coverage: coverage,
    outcome: { level, headline, notes },
  };
}
