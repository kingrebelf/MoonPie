/**
 * The model library: hardware profile, fit estimates, the Hugging Face catalogue, recommendations, adding models
 * from a server folder or an upload, registering them, and test loads (`/api/models/*` beyond the registry and the
 * downloads). Request bodies and answers are zod schemas so the server validates with them and the web UI's contract
 * tests check its mock against them.
 */
import { z } from 'zod';
import { KV_CACHE_TYPES, LlmModelSchema, SPEC_TYPES } from './config.js';

/** The KV cache types of `models.llm[].kv_cache_type`. */
export const KvCacheTypeSchema = z.enum(KV_CACHE_TYPES);
export type KvCacheType = z.infer<typeof KvCacheTypeSchema>;

export const FIT_VERDICTS = ['fits_one_gpu', 'fits_split', 'needs_cpu_offload', 'too_big'] as const;
export const FitVerdictKindSchema = z.enum(FIT_VERDICTS);
export type FitVerdictKind = z.infer<typeof FitVerdictKindSchema>;

export const QUANT_TIERS = ['full', 'near_lossless', 'very_good', 'balanced', 'lossy', 'very_lossy', 'experimental'] as const;
export const QuantTierSchema = z.enum(QUANT_TIERS);

// ---- hardware ---------------------------------------------------------------------------------------------------

export const HardwareGpuSchema = z.strictObject({
  index: z.number().int(),
  name: z.string(),
  vram_total_mb: z.number(),
  /** Free for a new model now, by the pool's accounting (total - reservations - foreign use). */
  vram_free_mb: z.number(),
  draining: z.boolean(),
  residents: z.array(z.strictObject({ replica: z.string(), model: z.string(), vram_mb: z.number() })),
});
export type HardwareGpu = z.infer<typeof HardwareGpuSchema>;

/** `GET /api/models/hardware`: what models can use on this server, from the pool's view. */
export const HardwareProfileSchema = z.strictObject({
  /** `pool` (the scheduler's live view), `config` (`config.pool.gpus`, no live data) or `none` (no GPU known). */
  source: z.enum(['pool', 'config', 'none']),
  gpus: z.array(HardwareGpuSchema),
  gpu_count: z.number().int(),
  /** "4 × 32 GB" */
  summary: z.string(),
  host: z.strictObject({ ram_total_mb: z.number().nullable(), ram_available_mb: z.number().nullable(), ram_reserve_mb: z.number() }),
  disk: z.strictObject({ models_dir: z.string(), free_bytes: z.number().nullable(), total_bytes: z.number().nullable(), reserve_bytes: z.number() }),
  /** Whether one LLM replica may span several GPUs. Moon-Pie places each replica on one GPU. */
  split_allowed: z.boolean(),
  split_note: z.string(),
  defaults: z.strictObject({ ctx_per_slot: z.number().int(), parallel: z.number().int(), kv_type: KvCacheTypeSchema }),
  /** VRAM kept free on every GPU when judging a fit. */
  reserve_mb: z.number(),
});
export type HardwareProfile = z.infer<typeof HardwareProfileSchema>;

// ---- GGUF metadata and fit ---------------------------------------------------------------------------------------

/** What the server read from a GGUF header (no tokenizer, and the template only as its length and whether it has tools). */
export const GgufMetaSchema = z.strictObject({
  architecture: z.string().nullable(),
  type: z.string().nullable(),
  name: z.string().nullable(),
  size_label: z.string().nullable(),
  file_type: z.string().nullable(),
  block_count: z.number().nullable(),
  context_length: z.number().nullable(),
  embedding_length: z.number().nullable(),
  head_count: z.number().nullable(),
  head_count_kv: z.number().nullable(),
  kv_layers: z.number().nullable(),
  key_length: z.number().nullable(),
  value_length: z.number().nullable(),
  sliding_window: z.number().nullable(),
  /** Layers that use the sliding window (they hold only `sliding_window` tokens). */
  swa_layers: z.number(),
  /** Recurrent state of hybrid models (gated delta net / SSM layers). */
  ssm_inner_size: z.number().nullable(),
  ssm_state_size: z.number().nullable(),
  ssm_conv_kernel: z.number().nullable(),
  ssm_group_count: z.number().nullable(),
  /** The input embedding's size, when the tensor list was read (llama.cpp keeps it in host RAM). */
  token_embd_bytes: z.number().nullable(),
  expert_count: z.number().nullable(),
  expert_used_count: z.number().nullable(),
  full_attention_interval: z.number().nullable(),
  nextn_predict_layers: z.number().nullable(),
  vocab_size: z.number().nullable(),
  chat_template_chars: z.number().nullable(),
  /** Null: the file has no chat template. */
  template_has_tools: z.boolean().nullable(),
  /** False when only the start of the header was read (remote files): fields after the cut are null. */
  complete: z.boolean(),
});
export type GgufMeta = z.infer<typeof GgufMetaSchema>;

export const FitEstimateSchema = z.strictObject({
  weights_mb: z.number(),
  kv_mb: z.number(),
  recurrent_mb: z.number(),
  compute_mb: z.number(),
  extra_mb: z.number(),
  total_mb: z.number(),
  host_mb: z.number(),
  ctx_tokens: z.number(),
  kv_bytes_per_token: z.number(),
  kv_type: KvCacheTypeSchema,
  exact: z.boolean(),
  assumptions: z.array(z.string()),
});
export type FitEstimate = z.infer<typeof FitEstimateSchema>;

export const FitResultSchema = z.strictObject({
  verdict: FitVerdictKindSchema,
  estimate: FitEstimateSchema,
  gpus_needed: z.number().int(),
  gpu: z.number().int().nullable(),
  fits_now: z.boolean().nullable(),
  usable_mb: z.number(),
  headroom_mb: z.number(),
  gpu_fraction: z.number().nullable(),
  summary: z.string(),
  /** The context and slots this was judged at. */
  ctx_per_slot: z.number().int(),
  parallel: z.number().int(),
});
export type FitResult = z.infer<typeof FitResultSchema>;

// ---- Hugging Face ------------------------------------------------------------------------------------------------

export const HubFlagsSchema = z.strictObject({
  vision: z.boolean(),
  tools: z.boolean(),
  uncensored: z.boolean(),
  coding: z.boolean(),
  reasoning: z.boolean(),
  moe: z.boolean(),
});
export type HubFlags = z.infer<typeof HubFlagsSchema>;

export const HUB_SORTS = ['downloads', 'trending', 'recent', 'likes'] as const;

export const HubSearchItemSchema = z.strictObject({
  id: z.string(),
  author: z.string(),
  name: z.string(),
  downloads: z.number(),
  likes: z.number(),
  updated_at: z.string().nullable(),
  pipeline_tag: z.string().nullable(),
  gated: z.boolean(),
  tags: z.array(z.string()),
  flags: HubFlagsSchema,
  /** A family name for the avatar ("qwen", "llama", "gemma", ...). */
  family: z.string(),
  /** Hugging Face organisation of the model's original maker, for its logo (`/api/models/hub/avatars/{name}`); null when unknown. */
  maker: z.string().nullable().optional(),
  /** Parameter count, when the hub states it. */
  params: z.number().nullable(),
  /** Size of the GGUF the hub lists for the repository (often the default quant), when it says. */
  gguf_bytes: z.number().nullable(),
  /** Rough verdict for a Q4_K_M of this size at the default context (from the parameter count; the repo page has the real one). */
  fit_hint: FitVerdictKindSchema.nullable(),
});
export type HubSearchItem = z.infer<typeof HubSearchItemSchema>;

export const HubSearchResponseSchema = z.strictObject({
  results: z.array(HubSearchItemSchema),
  query: z.strictObject({ q: z.string(), sort: z.enum(HUB_SORTS), author: z.string().nullable(), limit: z.number().int() }),
  /** Seconds since the hub was asked (0 = fresh). */
  cached_s: z.number(),
});
export type HubSearchResponse = z.infer<typeof HubSearchResponseSchema>;

export const HubFileSchema = z.strictObject({
  path: z.string(),
  size: z.number().nullable(),
  /** The `resolve` URL a download uses. */
  url: z.string(),
});
export type HubFile = z.infer<typeof HubFileSchema>;

export const HubExtraFileSchema = HubFileSchema.extend({ quant: z.string().nullable() });

export const HubVariantSchema = z.strictObject({
  id: z.string(),
  /** `Q4_K_M`, `UD-Q4_K_XL`, ... null when the name has no recognisable quant. */
  quant: z.string().nullable(),
  files: z.array(HubFileSchema),
  size: z.number().nullable(),
  split: z.boolean(),
  /** Bits per weight: measured from size and parameter count when known, else typical for the quant. */
  bits: z.number().nullable(),
  bits_measured: z.boolean(),
  tier: QuantTierSchema.nullable(),
  quality: z.string(),
  fit: FitResultSchema.nullable(),
  /** The best variant for this server (largest that fits one GPU at the default context). */
  recommended: z.boolean(),
  /** Already downloaded into models/llm (same file name and size). */
  installed: z.boolean(),
});
export type HubVariant = z.infer<typeof HubVariantSchema>;

export const TemplateInfoSchema = z.strictObject({
  chars: z.number().nullable(),
  has_tools: z.boolean().nullable(),
  /** Where it was read: the hub's metadata or the GGUF header. */
  source: z.enum(['hub', 'gguf', 'none']),
  /** A short warning when tool calling will not work with it. */
  warning: z.string().nullable(),
  /** Fixes the register step can apply (`extra_args: ["--chat-template-file", ...]`). */
  fixes: z.array(z.strictObject({ id: z.string(), label: z.string(), detail: z.string() })),
});
export type TemplateInfo = z.infer<typeof TemplateInfoSchema>;

/** `GET /api/models/hub/repo/{owner}/{name}`. */
export const HubRepoSchema = z.strictObject({
  id: z.string(),
  author: z.string(),
  name: z.string(),
  sha: z.string().nullable(),
  pipeline_tag: z.string().nullable(),
  license: z.string().nullable(),
  gated: z.boolean(),
  gated_note: z.string().nullable(),
  base_model: z.string().nullable(),
  tags: z.array(z.string()),
  flags: HubFlagsSchema,
  family: z.string(),
  /** Hugging Face organisation of the model's original maker, for its logo (`/api/models/hub/avatars/{name}`); null when unknown. */
  maker: z.string().nullable().optional(),
  downloads: z.number(),
  likes: z.number(),
  updated_at: z.string().nullable(),
  params: z.number().nullable(),
  summary: z.string().nullable(),
  meta: GgufMetaSchema.nullable(),
  template: TemplateInfoSchema,
  variants: z.array(HubVariantSchema),
  mmproj: z.array(HubExtraFileSchema),
  drafts: z.array(HubExtraFileSchema),
  hardware: z.string(),
  hf_token_configured: z.boolean(),
  cached_s: z.number(),
});
export type HubRepo = z.infer<typeof HubRepoSchema>;

export const RECOMMENDATION_USES = ['general', 'coding', 'uncensored', 'vision', 'small', 'reasoning'] as const;
export const RecommendationUseSchema = z.enum(RECOMMENDATION_USES);
export type RecommendationUse = z.infer<typeof RecommendationUseSchema>;

export const RecommendationSchema = z.strictObject({
  repo: z.string(),
  title: z.string(),
  family: z.string(),
  /** Hugging Face organisation of the model's original maker, for its logo (`/api/models/hub/avatars/{name}`); null when unknown. */
  maker: z.string().nullable().optional(),
  uses: z.array(RecommendationUseSchema),
  blurb: z.string(),
  /** In the server's default config (the two Qwen3.8 27B models). */
  current_default: z.boolean(),
  variant: z.string().nullable(),
  size: z.number().nullable(),
  fit: FitResultSchema.nullable(),
  /** "Q5_K_M fits one 32 GB GPU with 4×32k context, 23.1 GB est." */
  reason: z.string(),
  /** Other variants that fit across several GPUs (bigger, better). */
  split_option: z.strictObject({ variant: z.string(), gpus: z.number().int(), total_mb: z.number() }).nullable(),
  downloads: z.number().nullable(),
  likes: z.number().nullable(),
  flags: HubFlagsSchema,
  /** False when the hub could not be reached: sizes come from the catalogue. */
  live: z.boolean(),
  score: z.number(),
});
export type Recommendation = z.infer<typeof RecommendationSchema>;

/** `GET /api/models/hub/recommended`. */
export const RecommendedResponseSchema = z.strictObject({
  hardware: z.string(),
  ctx_per_slot: z.number().int(),
  parallel: z.number().int(),
  items: z.array(RecommendationSchema),
  /** Hub errors met while building the list (the list still has the catalogue's entries). */
  errors: z.array(z.string()),
});
export type RecommendedResponse = z.infer<typeof RecommendedResponseSchema>;

// ---- local files -------------------------------------------------------------------------------------------------

export const LocalEntrySchema = z.strictObject({
  name: z.string(),
  path: z.string(),
  type: z.enum(['dir', 'gguf']),
  size: z.number().nullable(),
  modified_at: z.number().nullable(),
  /** Followed a symlink (to somewhere inside the roots). */
  link: z.boolean(),
  role: z.enum(['model', 'mmproj', 'draft', 'imatrix']).nullable(),
  quant: z.string().nullable(),
  meta: GgufMetaSchema.nullable(),
  error: z.string().nullable(),
  /** Already registered as a model's gguf / mmproj / draft. */
  registered_as: z.string().nullable(),
});
export type LocalEntry = z.infer<typeof LocalEntrySchema>;

/** `GET /api/models/local/browse?path=`. */
export const LocalBrowseSchema = z.strictObject({
  roots: z.array(z.string()),
  root: z.string().nullable(),
  path: z.string().nullable(),
  parent: z.string().nullable(),
  entries: z.array(LocalEntrySchema),
  truncated: z.boolean(),
});
export type LocalBrowse = z.infer<typeof LocalBrowseSchema>;

export const LocalGroupSchema = z.strictObject({
  id: z.string(),
  dir: z.string(),
  label: z.string(),
  quant: z.string().nullable(),
  files: z.array(z.strictObject({ path: z.string(), size: z.number() })),
  size: z.number(),
  split: z.boolean(),
  meta: GgufMetaSchema.nullable(),
  mmproj: z.array(z.strictObject({ path: z.string(), size: z.number() })),
  drafts: z.array(z.strictObject({ path: z.string(), size: z.number() })),
  fit: FitResultSchema.nullable(),
  registered_as: z.string().nullable(),
  error: z.string().nullable(),
});
export type LocalGroup = z.infer<typeof LocalGroupSchema>;

/** `POST /api/models/local/scan`. */
export const LocalScanSchema = z.strictObject({
  roots: z.array(z.string()),
  groups: z.array(LocalGroupSchema),
  scanned_dirs: z.number().int(),
  truncated: z.boolean(),
  elapsed_ms: z.number(),
});
export type LocalScan = z.infer<typeof LocalScanSchema>;

// ---- uploads -----------------------------------------------------------------------------------------------------

export const UPLOAD_STATES = ['receiving', 'verifying', 'complete', 'failed', 'cancelled'] as const;

export const ModelUploadSchema = z.strictObject({
  id: z.string(),
  filename: z.string(),
  size: z.number(),
  received: z.number(),
  state: z.enum(UPLOAD_STATES),
  /** Send chunks of at most this many bytes (`PUT ...?offset=`). */
  chunk_bytes: z.number().int(),
  sha256: z.string().nullable(),
  expected_sha256: z.string().nullable(),
  /** Where the finished file is. */
  path: z.string().nullable(),
  meta: GgufMetaSchema.nullable(),
  error: z.string().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
  created_by: z.string(),
  registered: z.string().nullable(),
});
export type ModelUpload = z.infer<typeof ModelUploadSchema>;

export const ModelUploadCreateSchema = z.strictObject({
  filename: z.string().min(1).max(200),
  size: z.number().int().min(1),
  sha256: z.string().regex(/^[0-9a-fA-F]{64}$/, '64 hex characters').optional(),
  overwrite: z.boolean().default(false),
});
export type ModelUploadCreate = z.input<typeof ModelUploadCreateSchema>;

export const ModelUploadListSchema = z.strictObject({ uploads: z.array(ModelUploadSchema), max_bytes: z.number(), chunk_bytes: z.number().int() });
export type ModelUploadList = z.infer<typeof ModelUploadListSchema>;

// ---- register / installed / test ---------------------------------------------------------------------------------

export const TEMPLATE_FIXES = ['none', 'auto', 'base', 'chatml-tools'] as const;

/** `POST /api/models/llm`: register a GGUF as a managed model with defaults from its header and the fit estimator. */
export const RegisterModelRequestSchema = z.strictObject({
  source: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('path'), path: z.string().min(1) }),
    z.strictObject({ kind: z.literal('download'), id: z.string().min(1) }),
    z.strictObject({ kind: z.literal('upload'), id: z.string().min(1) }),
  ]),
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/).optional(),
  label: z.string().max(200).optional(),
  aliases: z.array(z.string().min(1)).optional(),
  ctx_per_slot: z.number().int().min(256).optional(),
  parallel: z.number().int().min(1).max(64).optional(),
  kv_type: KvCacheTypeSchema.optional(),
  home: z.array(z.number().int().min(0)).optional(),
  /** `auto`: a projector beside the file; a path; null: none. */
  mmproj: z.union([z.literal('auto'), z.string().min(1), z.null()]).optional(),
  /** `auto`: an MTP / draft file beside it; a path; null: none. */
  draft: z.union([z.literal('auto'), z.string().min(1), z.null()]).optional(),
  /** Chat template: `auto` adds a tool-capable template when the file's has none. */
  template: z.enum(TEMPLATE_FIXES).optional(),
  /** Hugging Face repo whose template to use for `base` (default: the file's base model). */
  template_repo: z.string().optional(),
  /** For a local path outside models/llm: leave it, or link it into models/llm. */
  link: z.enum(['none', 'symlink', 'hardlink']).optional(),
  set_default: z.boolean().optional(),
  enabled: z.boolean().optional(),
  /** Only compute what would be registered (the form's preview). */
  dry_run: z.boolean().optional(),
});
export type RegisterModelRequest = z.input<typeof RegisterModelRequestSchema>;

export const RegisterModelResponseSchema = z.strictObject({
  model: LlmModelSchema,
  meta: GgufMetaSchema.nullable(),
  fit: FitResultSchema.nullable(),
  /** `live`: the scheduler picked it up at once. `restart_needed`: takes effect after a restart. */
  applied: z.enum(['live', 'restart_needed', 'dry_run']),
  notes: z.array(z.string()),
});
export type RegisterModelResponse = z.infer<typeof RegisterModelResponseSchema>;

/**
 * `POST /api/models/llm/adapters`: a LoRA adapter GGUF (from `convert_lora_to_gguf.py`, e.g. a Training studio export)
 * as a chat model of its own on a managed library model. The file's architecture and sizes must match the base's.
 */
export const RegisterAdapterModelRequestSchema = z.strictObject({
  /** The managed (llama-server) library model the adapter runs on. */
  base: z.string().min(1).max(96),
  /** Path of the adapter GGUF (under the models directory, a local root or the training exports). */
  gguf: z.string().min(1).max(4096),
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/).optional(),
  label: z.string().max(200).optional(),
  aliases: z.array(z.string().min(1)).optional(),
  scale: z.number().min(-4).max(4).optional(),
  /** Link the file into models/llm (default `hardlink`, falling back to a symlink across file systems). */
  link: z.enum(['none', 'symlink', 'hardlink']).optional(),
  enabled: z.boolean().optional(),
});
export type RegisterAdapterModelRequest = z.input<typeof RegisterAdapterModelRequestSchema>;

/** What registering an adapter answers: `restart_needed` while the base runs without it. */
export interface RegisterAdapterModelResponse {
  model: z.infer<typeof LlmModelSchema>;
  applied: 'live' | 'restart_needed';
  notes: string[];
}

/** `POST /api/models/llm/{id}/apply-adapters`. */
export interface ApplyAdaptersResponse {
  model: string;
  /** Replicas that drain (finish their requests) and stop, then load again with the adapters. */
  restarting: string[];
  adapters: string[];
  notes: string[];
}

/** `PATCH /api/models/llm/{id}`: fields of a managed model (or an external one's common fields). */
export const ModelPatchSchema = z.strictObject({
  label: z.string().max(200).optional(),
  /** A LoRA entry: the scale of all its adapters (applies to the next request, no restart). */
  scale: z.number().min(-4).max(4).optional(),
  aliases: z.array(z.string().min(1)).optional(),
  enabled: z.boolean().optional(),
  ctx_per_slot: z.number().int().min(256).optional(),
  parallel: z.number().int().min(1).max(64).optional(),
  home: z.array(z.number().int().min(0)).optional(),
  vram_mb: z.number().int().min(0).optional(),
  /** One replica over every home GPU (`vram_mb` is then per GPU; at most one replica). */
  split_gpus: z.boolean().optional(),
  /** `-ngl`; 0 keeps the model on the CPU. */
  gpu_layers: z.number().int().min(0).optional(),
  host_ram_mb: z.number().int().min(0).optional(),
  /** Seconds to wait for `/health` after spawn. */
  load_timeout_s: z.number().int().min(5).optional(),
  /** Host-RAM prompt cache per replica in MiB (`--cache-ram`; 0 = off). */
  cache_ram_mb: z.number().int().min(0).optional(),
  min_replicas: z.number().int().min(0).optional(),
  max_replicas: z.number().int().min(1).optional(),
  idle_ttl_s: z.number().int().min(0).optional(),
  kv_type: KvCacheTypeSchema.optional(),
  mmproj: z.string().min(1).nullable().optional(),
  /**
   * Attach a drafter: `auto` finds one beside the model (as when it was added), a path uses that file, null removes
   * the draft entry.
   */
  draft: z.union([z.literal('auto'), z.string().min(1), z.null()]).optional(),
  /** Speculative decoding on or off (`draft.enabled`); a running replica reloads with the new setting. */
  draft_enabled: z.boolean().optional(),
  extra_args: z.array(z.string()).optional(),
  /** Recompute `vram_mb` from the estimate after the change. */
  reestimate: z.boolean().optional(),
});
export type ModelPatch = z.input<typeof ModelPatchSchema>;

export const MODEL_TEST_STATES = ['queued', 'loading', 'testing', 'passed', 'failed', 'refused'] as const;

export const ModelTestSchema = z.strictObject({
  id: z.string(),
  model: z.string(),
  state: z.enum(MODEL_TEST_STATES),
  gpu: z.number().int().nullable(),
  started_at: z.number(),
  finished_at: z.number().nullable(),
  load_s: z.number().nullable(),
  tokens_per_s: z.number().nullable(),
  prompt_tokens: z.number().nullable(),
  completion_tokens: z.number().nullable(),
  reply: z.string().nullable(),
  tool_call: z.strictObject({ ok: z.boolean(), detail: z.string() }).nullable(),
  vram_estimate_mb: z.number().nullable(),
  vram_measured_mb: z.number().nullable(),
  /** `vram_mb` written to the registry from the measurement. */
  vram_applied_mb: z.number().nullable(),
  steps: z.array(z.strictObject({ at: z.number(), text: z.string() })),
  error: z.string().nullable(),
});
export type ModelTest = z.infer<typeof ModelTestSchema>;

export const InstalledModelSchema = z.strictObject({
  model: LlmModelSchema,
  is_default: z.boolean(),
  replicas: z.array(z.strictObject({ id: z.string(), gpu: z.number().int().nullable(), state: z.string(), busy: z.number(), capacity: z.number() })),
  file: z.strictObject({ exists: z.boolean(), size: z.number().nullable(), inside_models_dir: z.boolean() }).nullable(),
  meta: GgufMetaSchema.nullable(),
  estimate_mb: z.number().nullable(),
  fit: FitResultSchema.nullable(),
  last_test: ModelTestSchema.nullable(),
  /** Tool calls will not work: the file's template has no tools and no template file is set. */
  template_warning: z.string().nullable(),
  /** The model's family and the hub organisation of its maker, for its logo (from the file name and architecture). */
  family: z.string().optional(),
  /** Hugging Face organisation of the model's original maker, for its logo (`/api/models/hub/avatars/{name}`); null when unknown. */
  maker: z.string().nullable().optional(),
  /** A drafter beside a model that has no draft entry: what `draft: 'auto'` would attach. */
  draft_found: z.strictObject({ path: z.string(), spec_type: z.enum(SPEC_TYPES), size: z.number() }).nullable(),
  /**
   * LoRA: on a base model, the adapter files registered for it and whether a running replica still lacks some (or has
   * one that was removed): `pending_restart` until "restart to apply". On a LoRA entry, its base and whether a replica
   * of the base has it loaded.
   */
  adapters: z
    .strictObject({
      files: z.array(z.string()),
      loaded: z.boolean(),
      pending_restart: z.boolean(),
      base: z.string().nullable(),
    })
    .nullable()
    .optional(),
});
export type InstalledModel = z.infer<typeof InstalledModelSchema>;

export const GeneratorModelInfoSchema = z.strictObject({
  id: z.string(),
  kind: z.string(),
  title: z.string(),
  vram_mb: z.number(),
  loaded_on: z.array(z.number().int()),
  weights: z.array(z.strictObject({ path: z.string(), exists: z.boolean(), size: z.number().nullable() })),
  /** The size the worker manifest declares for its downloads. */
  declared_bytes: z.number().nullable(),
  /** Hub organisations of the makers of its models (`generatorMakersOf`), the logo's first: empty for none. */
  makers: z.array(z.string()).optional(),
});
export type GeneratorModelInfo = z.infer<typeof GeneratorModelInfoSchema>;

/** `GET /api/models/library`. */
export const ModelLibrarySchema = z.strictObject({
  llm: z.array(InstalledModelSchema),
  generators: z.array(GeneratorModelInfoSchema),
  default_llm: z.string().nullable(),
  models_dir: z.string(),
});
export type ModelLibrary = z.infer<typeof ModelLibrarySchema>;

/** `POST /api/models/fit`: judge any file size and architecture against this server (the repo page's sliders). */
export const FitRequestSchema = z.strictObject({
  file_bytes: z.number().min(1),
  extra_bytes: z.number().min(0).optional(),
  meta: GgufMetaSchema.partial().optional(),
  quant: z.string().optional(),
  ctx_per_slot: z.number().int().min(256).optional(),
  parallel: z.number().int().min(1).max(64).optional(),
  kv_type: KvCacheTypeSchema.optional(),
});
export type FitRequest = z.input<typeof FitRequestSchema>;
