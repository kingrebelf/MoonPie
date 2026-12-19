import { z } from 'zod';
import { SharesSettingsSchema } from './shares.js';
import { OffloadSchema } from './offload.js';
import { LLM_ENGINES, NinferSchema } from './ninfer.js';

/** Listener profile (ARCHITECTURE section 4). */
export const STUDIO_KINDS = ['images', '3d', 'sound', 'video'] as const;
export const ProfileSchema = z.union([
  z.literal('full'),
  z.literal('public-api'),
  /** The web UI and the non-admin routes, without settings, users, backups, logs or model files (SEC-F05). */
  z.literal('public-ui'),
  z.templateLiteral(['studio:', z.enum(STUDIO_KINDS)]),
]);
export type Profile = z.infer<typeof ProfileSchema>;

export const ListenerSchema = z.object({
  name: z.string().min(1),
  host: z.string().min(1).default('127.0.0.1'),
  port: z.number().int().min(1).max(65535),
  profile: ProfileSchema,
});
export type ListenerConfig = z.infer<typeof ListenerSchema>;

/** llama-server KV cache types (`-ctk`/`-ctv`, build b10507). */
export const KV_CACHE_TYPES = ['f16', 'bf16', 'f32', 'q8_0', 'q5_1', 'q5_0', 'q4_1', 'q4_0', 'iq4_nl'] as const;

export const SPEC_TYPES = [
  'none', 'draft-simple', 'draft-eagle3', 'draft-mtp', 'draft-dflash', 'draft-dspark',
  'ngram-simple', 'ngram-map-k', 'ngram-map-k4v', 'ngram-mod', 'ngram-cache',
] as const;

const modelBase = {
  /** Stable public id. */
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/).describe('Stable public id.'),
  label: z.string().default(''),
  /** Other names clients may send; they resolve to `id`. */
  aliases: z.array(z.string().min(1)).default([]).describe('Other names clients may send; they resolve to `id`.'),
  enabled: z.boolean().default(true),
  /** `/v1/embeddings` is refused unless this is on. */
  embeddings: z.boolean().default(false).describe('`/v1/embeddings` is refused unless this is on.'),
  /** Context tokens per slot, reported by `/v1/models`. */
  ctx_per_slot: z.number().int().min(256).default(32768).describe('Context tokens per slot, reported by `/v1/models`.'),
  /** Tie-break when two models want the same GPU (higher wins). */
  priority: z.number().int().default(0).describe('Tie-break when two models want the same GPU (higher wins).'),
  /**
   * How this model's chat template turns thinking off and on, for models that do not use Qwen's
   * `enable_thinking`. When a request says thinking off (`chat_template_kwargs.enable_thinking: false`,
   * `reasoning_effort: "none"`, or Anthropic `thinking: {type: "disabled"}`), `off` is merged into
   * `chat_template_kwargs` instead; `on` likewise for `enable_thinking: true`. Example (Inkling 2):
   * `{"off": {"reasoning_effort": 0.1}}`.
   */
  thinking: z
    .strictObject({
      off: z.record(z.string(), z.unknown()),
      on: z.record(z.string(), z.unknown()).optional(),
    })
    .optional()
    .describe("Chat-template values that turn this model's thinking off (and optionally on), for templates that do not use `enable_thinking`. Example for Inkling 2: {\"off\": {\"reasoning_effort\": 0.1}}."),
};

/** A model served by a llama-server child that Moon-Pie starts and stops. */
export const ManagedLlmModelSchema = z.object({
  ...modelBase,
  type: z.literal('llama-server'),
  /**
   * What runs the model: `llama.cpp` (llama-server, a GGUF) or `ninfer` (ninfer-serve, a `.ninfer` artifact in `gguf`;
   * docs/NINFER.md). Both go through the same pool, gateway, keys and scale-out.
   */
  engine: z.enum(LLM_ENGINES).default('llama.cpp').describe('What runs the model: `llama.cpp` (llama-server and a GGUF file) or `ninfer` (ninfer-serve and a `.ninfer` artifact named in `gguf`; docs/NINFER.md).'),
  /** The server binary; falls back to `settings.llm.binary` (llama.cpp) or `settings.llm.ninfer_binary` (NInfer). */
  binary: z.string().optional().describe('The server binary; falls back to `settings.llm.binary` (llama.cpp) or `settings.llm.ninfer_binary` (NInfer).'),
  /** The weights: a GGUF for llama.cpp, a `.ninfer` artifact for NInfer. */
  gguf: z.string().min(1),
  /** NInfer's own settings (only with `engine: "ninfer"`). */
  ninfer: NinferSchema.optional().describe('NInfer settings: speculative decoding, KV type, where Qwen 4\'s n-gram table lives (docs/NINFER.md). Only used with `engine: "ninfer"`.'),
  mmproj: z.string().optional(),
  /** Speculative decoding: a draft / MTP model and the `--spec-type` to use with it. */
  draft: z
    .object({
      /** Off: llama-server starts without any speculative-decoding flags; the drafter stays configured for later. */
      enabled: z.boolean().default(true).describe('Use speculative decoding. Off: llama-server starts without the draft flags (and without the draft\'s VRAM); the drafter stays configured.'),
      model: z.string().optional(),
      spec_type: z.enum(SPEC_TYPES),
      n_max: z.number().int().min(1).optional(),
      gpu_layers: z.number().int().optional(),
    })
    .optional(),
  /** Parallel slots per replica (`-np`). */
  parallel: z.number().int().min(1).max(64).default(1).describe('Parallel slots per replica (`-np`).'),
  /** `-ngl`; 0 keeps the model on the CPU. */
  gpu_layers: z.number().int().min(0).default(999).describe('`-ngl`; 0 keeps the model on the CPU.'),
  /** Preferred GPUs, in order. Empty = CPU only (no `CUDA_VISIBLE_DEVICES` device). */
  home: z.array(z.number().int().min(0)).default([]).describe('Preferred GPUs, in order. Empty = CPU only (no `CUDA_VISIBLE_DEVICES` device).'),
  /**
   * One replica spans every home GPU (`CUDA_VISIBLE_DEVICES` lists them all; llama-server splits the layers over
   * them): for a model too big for one card. `vram_mb` is then per GPU, and the model has at most one replica.
   */
  split_gpus: z.boolean().default(false).describe('One replica spans every home GPU (llama-server splits the layers over them), for a model too big for one card. `vram_mb` is then needed on each of those GPUs; at most one replica.'),
  vram_mb: z.number().int().min(0).default(0),
  host_ram_mb: z.number().int().min(0).default(0),
  min_replicas: z.number().int().min(0).default(1),
  max_replicas: z.number().int().min(1).default(1),
  /** Unload after this long idle (non-default models, and replicas beyond `min_replicas`). 0 = never. */
  idle_ttl_s: z.number().int().min(0).default(900).describe('Unload after this long idle (non-default models, and replicas beyond `min_replicas`). 0 = never.'),
  /**
   * As a visitor on another model's home GPU (DeepSeek on the 27B's GPU 0): how long after its last use it keeps the
   * card when the home model only wants its minimum replica back. Unset: `pool.min_return_idle_s`, or this model's
   * `idle_ttl_s` with `split_gpus`. Never longer than `idle_ttl_s` when that is above 0.
   */
  return_idle_s: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("As a visitor on another model's home GPU: how long after its last use it keeps the card when the home model only wants its minimum replica back (a request for the home model still takes it back at once). Unset: `pool.min_return_idle_s`, or `idle_ttl_s` for a `split_gpus` model. Never longer than `idle_ttl_s` when that is above 0."),
  extra_args: z.array(z.string()).default([]),
  /** Seconds to wait for `/health` after spawn. */
  load_timeout_s: z.number().int().min(5).default(600).describe('Seconds to wait for `/health` after spawn.'),
  /**
   * Seconds this model may stay silent on a request before it fails: `settings.llm.upstream_idle_timeout_s` unless set.
   * A model that reads very long prompts sends nothing until it has read them all (a million tokens take about 27
   * minutes on one V100), so give such an entry more.
   */
  upstream_idle_timeout_s: z.number().int().min(5).optional().describe('Seconds this model may stay silent on a request before it fails. Unset: `settings.llm.upstream_idle_timeout_s`. Raise it for a model that reads very long prompts: one V100 reads a million tokens in about 27 minutes before the first word.'),
  // ---- Context memory (docs/SWARM.md, "Context memory"; measured in docs/benchmarks/context-memory.md).
  /**
   * KV cache type for K and V (`-ctk`/`-ctv`; a draft model gets the same). q8_0 halves the KV memory, but on a V100
   * it generates about 45% slower (measured), so f16 stays the default; use q8_0 for a long-context model entry.
   */
  kv_cache_type: z.enum(KV_CACHE_TYPES).default('f16').describe('KV cache type for K and V (`-ctk`/`-ctv`; a draft model gets the same). q8_0 halves KV memory but is slower on V100s (docs/benchmarks/context-memory.md).'),
  /**
   * One KV buffer shared by every slot (`--kv-unified`): a long request may use the space idle slots are not using.
   * Off by default: when the slots together outgrow the buffer, llama-server fails requests ("context size has been
   * exceeded", measured), while split caches guarantee every slot its `ctx_per_slot`.
   */
  kv_unified: z.boolean().default(false).describe('One KV buffer shared by every slot (`--kv-unified`). Off by default: when the slots together outgrow it, requests fail; split caches guarantee each slot its `ctx_per_slot`.'),
  /** Total KV tokens of a replica (`-c`). Default `ctx_per_slot * parallel`. With `kv_unified` one request may use up to this. */
  ctx_total: z.number().int().min(256).optional().describe('Total KV tokens of a replica (`-c`). Default `ctx_per_slot * parallel`. With `kv_unified` one request may use up to this.'),
  /** `-fa`. `auto` turns it on for quantized KV caches (which need it). */
  flash_attn: z.enum(['auto', 'on', 'off']).default('auto').describe('`-fa`. `auto` turns it on for quantized KV caches (which need it).'),
  /**
   * Host-RAM prompt cache per replica in MiB (`--cache-ram`; 0 = off). Idle slots and long shared prefixes (a swarm's
   * system prompt and repo context) are kept there and restored instead of recomputed. Counted in the pool's host-RAM gate.
   */
  cache_ram_mb: z.number().int().min(0).default(16384).describe("Host-RAM prompt cache per replica in MiB (`--cache-ram`; 0 = off). Counted in the pool's host-RAM gate."),
  /** Context checkpoints per slot (`--ctx-checkpoints`): what lets a hybrid (recurrent) model reuse a prefix. Unset = llama-server's default. */
  ctx_checkpoints: z.number().int().min(0).optional().describe('Context checkpoints per slot (`--ctx-checkpoints`). Unset = the llama-server default.'),
  /** `--cache-reuse N`: reuse cached chunks of at least N tokens by KV shifting. Unset = off. */
  cache_reuse: z.number().int().min(0).optional().describe('`--cache-reuse N`: reuse cached chunks of at least N tokens by KV shifting. Unset = off.'),
  /**
   * A model entry to send requests to that are longer than this model takes per request (`max_request_ctx`), for
   * example a long-context entry of the same weights with one slot. Unset: such requests get 400 `context_length_exceeded`.
   */
  long_context_model: z.string().optional().describe('Model id that takes requests longer than this model allows per request. Unset: they get 400 `context_length_exceeded`.'),
  /**
   * Split mode for mixture-of-experts models (docs/OFFLOAD.md): the always-used parts on the GPU within `vram_mb`, the
   * experts that do not fit in host RAM or read off the disk. Unset = the usual load (everything on the GPU).
   */
  offload: OffloadSchema.optional().describe('Split mode for mixture-of-experts models: the parts every token uses on the GPU within `vram_mb`, the rest of the experts in RAM or read from the disk (docs/OFFLOAD.md). Unset = everything on the GPU.'),
  /**
   * A folder on a second drive (a big HDD) that keeps a copy of this model's files. Moon-Pie fills it in the background
   * after a load, and copies a missing file back from it before a load. Unset = no backup copy.
   */
  backup_dir: z.string().regex(/^\//, 'an absolute path').optional().describe("A folder on a second drive (a big HDD) that keeps a copy of this model's files: filled in the background after a load, and used to restore a missing file before a load. Unset = no backup copy."),
  /** The model's native context (GGUF `context_length`); requests above it are refused instead of being cut. Unset = no check. */
  native_ctx: z.number().int().min(256).optional().describe("The model's native context (GGUF `context_length`). Unset = no check."),
});
export type ManagedLlmModel = z.infer<typeof ManagedLlmModelSchema>;

/** A model's draft entry when speculative decoding is on (`enabled` is not false), else undefined. */
export function activeDraft<T extends { enabled?: boolean }>(draft: T | undefined): T | undefined {
  return draft && draft.enabled !== false ? draft : undefined;
}

/**
 * Files in `secrets/` that Moon-Pie itself uses. None of them is an upstream's bearer token, and naming one as
 * `api_key_secret` would send it to whatever URL the model points at (an admin key could add a model at its own
 * server and collect the tunnel token).
 */
export const RESERVED_SECRET_NAMES = ['master.key', 'tunnel-token', 'hf-token', 'smtp-password', 'setup-token'] as const;

/** How an upstream token file is named: `upstream-<name>` (`upstream-openrouter`, `upstream-token`). */
export const UPSTREAM_TOKEN_SECRET_PATTERN = /^upstream-[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** May this `secrets/` file be sent to an external model as its bearer token? Checked in the schema and again at use. */
export function isUpstreamTokenSecretName(name: string): boolean {
  return UPSTREAM_TOKEN_SECRET_PATTERN.test(name) && !(RESERVED_SECRET_NAMES as readonly string[]).includes(name) && !name.includes('..');
}

/** An OpenAI-compatible upstream that is already running; never started or stopped by Moon-Pie. */
export const ExternalLlmModelSchema = z.object({
  ...modelBase,
  type: z.literal('external'),
  url: z.url(),
  /** Concurrent requests the upstream accepts. */
  slots: z.number().int().min(1).max(1024).default(1).describe('Concurrent requests the upstream accepts.'),
  /** Model name the upstream expects; defaults to `id`. */
  upstream_model: z.string().optional().describe('Model name the upstream expects; defaults to `id`.'),
  /** Name of a file under `secrets/` holding the upstream bearer token (`upstream-<name>`), if it needs one. */
  api_key_secret: z
    .string()
    .regex(UPSTREAM_TOKEN_SECRET_PATTERN, 'name the token file upstream-<name> (letters, digits, . _ -); Moon-Pie\'s own secrets cannot be sent to a model')
    .refine(isUpstreamTokenSecretName, 'that is one of Moon-Pie\'s own secrets, not an upstream token')
    .optional()
    .describe('Name of a file under `secrets/` holding the upstream bearer token, if it needs one: `upstream-<name>`. Moon-Pie\'s own secrets (master.key, tunnel-token, hf-token, smtp-password, setup-token) are refused.'),
  vram_mb: z.number().int().min(0).default(0),
  /** The upstream understands pictures (OpenAI `image_url` parts): the Training studio may caption with it. */
  vision: z.boolean().optional().describe('The upstream understands pictures (OpenAI `image_url` parts), so the Training studio may use it to caption image datasets.'),
});
export type ExternalLlmModel = z.infer<typeof ExternalLlmModelSchema>;

/**
 * A LoRA adapter served on a managed library model (docs/LORA.md): it shows up as its own chat model ("Qwen3 27B + Pie
 * persona"), and its requests run on the base model's replicas with the adapter's scale set (`lora` per request). The
 * base model's replicas load every adapter registered for it at start (`--lora ... --lora-init-without-apply`), so a
 * new or removed adapter applies when the base next loads ("restart to apply").
 */
export const LoraLlmModelSchema = z.object({
  ...modelBase,
  type: z.literal('lora'),
  /** Id of the managed (llama-server) library model the adapters were trained on. */
  base: z.string().min(1).describe('Id of the managed (llama-server) library model the adapters run on.'),
  /** Adapter GGUF files (`convert_lora_to_gguf.py`) and their strengths. More than one applies them together. */
  adapters: z
    .array(
      z.object({
        /** llama-server's `--lora-scaled FILE:SCALE` splits on `,` and `:`, so the path has neither. */
        gguf: z.string().min(1).refine((path) => !/[,:]/.test(path), 'an adapter path cannot contain "," or ":" (llama-server splits on them)').describe('Path of a LoRA adapter GGUF (no "," or ":").'),
        /** 1 = as trained, 0 = off; negative values subtract it. */
        scale: z.number().min(-4).max(4).default(1).describe('1 = as trained, 0 = off; applies to the next request.'),
      }),
    )
    .min(1)
    .max(8)
    .describe('Adapter GGUF files and their scales (1 = as trained). Several apply together.'),
});
export type LoraLlmModel = z.infer<typeof LoraLlmModelSchema>;

export const LlmModelSchema = z.discriminatedUnion('type', [ManagedLlmModelSchema, ExternalLlmModelSchema, LoraLlmModelSchema]);

/**
 * The adapter files a managed model's replicas load, in `--lora` order (their index is the `id` of a request's `lora`
 * entry): every enabled `lora` entry on that base, each file once, in registry order.
 */
export function adapterFilesFor(models: readonly LlmModel[], baseId: string): string[] {
  const files: string[] = [];
  for (const model of models) {
    if (model.type !== 'lora' || !model.enabled || model.base !== baseId) continue;
    for (const adapter of model.adapters) if (!files.includes(adapter.gguf)) files.push(adapter.gguf);
  }
  return files;
}
export type LlmModel = z.infer<typeof LlmModelSchema>;
export type LlmModelInput = z.input<typeof LlmModelSchema>;

/**
 * The longest a server timer can wait: Node fires a `setTimeout` of more than 2^31-1 ms (about 24.8 days) at once,
 * so a larger number of seconds would mean "now", not "very long".
 */
export const MAX_TIMER_S = 2_147_483;

/** The most a request body may be (512 MiB): bodies are read into memory, and the HTTP layer refuses anything larger. */
export const MAX_BODY_BYTES = 536_870_912;

const perClass = (interactive: number, standard: number, batch: number, max = MAX_TIMER_S) =>
  z
    .object({
      interactive: z.number().min(0).max(max).default(interactive),
      standard: z.number().min(0).max(max).default(standard),
      batch: z.number().min(0).max(max).default(batch),
    })
    .prefault({});

/** Settings that apply without a restart. Edited through `PATCH /api/settings`. */
/** The official repository the built-in updater follows unless `settings.updates.repo_url` names a fork. */
export const DEFAULT_UPDATE_REPO = 'https://github.com/kingrebelf/MoonPie.git';
/** https://, ssh:// or scp-like git@host:path; never a local path, `file://` or anything starting with `-`. */
export const UPDATE_REPO_URL = /^(https:\/\/[A-Za-z0-9.-]+(:\d+)?\/[A-Za-z0-9._~\/-]+|ssh:\/\/([A-Za-z0-9._-]+@)?[A-Za-z0-9.-]+(:\d+)?\/[A-Za-z0-9._~\/-]+|[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[A-Za-z0-9._~\/-]+)$/;
/** A branch name the updater accepts (no leading `-`, no spaces, no `..`). */
export const UPDATE_BRANCH = /^[A-Za-z0-9_][A-Za-z0-9._\/-]*$/;

export const SettingsSchema = z.object({
  limits: z
    .object({
      /** Requests per minute per client IP, counted before auth. 0 = off. */
      ip_rpm: z.number().int().min(0).default(600).describe('Requests per minute per client IP, counted before auth. 0 = off.'),
      /** Failed credentials per minute per client IP before 429. */
      ip_auth_failures_per_min: z.number().int().min(1).default(30).describe('Failed credentials per minute per client IP before 429.'),
      /** Requests per minute across every client on generation routes. 0 = off. */
      global_rpm: z.number().int().min(0).default(0).describe('Requests per minute across every client on generation routes. 0 = off.'),
      /** Default JSON body limit in bytes. */
      body_bytes: z.number().int().min(1024).max(MAX_BODY_BYTES).default(1_048_576).describe('Default JSON body limit in bytes (at most 536870912, 512 MiB).'),
      /** Body limit for LLM routes (inline images make these large). */
      llm_body_bytes: z.number().int().min(1024).max(MAX_BODY_BYTES).default(67_108_864).describe('Body limit for LLM routes (inline images make these large; at most 536870912, 512 MiB).'),
      /** Event streams and WebSockets one API key or one signed-in user may hold open at once. 0 = unlimited. */
      streams_per_credential: z.number().int().min(0).default(32).describe('Event streams and WebSockets one API key or one signed-in user may hold open at once. 0 = unlimited.'),
      /** Event streams and WebSockets one client IP (IPv6: one /64) may hold open at once, whatever the credentials. 0 = unlimited. */
      streams_per_ip: z.number().int().min(0).default(64).describe('Event streams and WebSockets one client IP (IPv6: one /64) may hold open at once, whatever the credentials. 0 = unlimited.'),
    })
    .prefault({}),
  queue: z
    .object({
      /** Waiting requests per model before 503 `queue_full`. */
      max_length: z.number().int().min(1).default(512).describe('Waiting requests per model before 503 `queue_full`.'),
      /** Longest wait per class in seconds before 503 `queue_timeout`. */
      max_wait_s: perClass(300, 900, 86400).describe('Longest wait per class in seconds before 503 `queue_timeout` (at most 2147483, about 24.8 days).'),
      /** A waiting request is promoted one class after this many seconds. 0 = never. */
      aging_s: perClass(0, 60, 300).describe('A waiting request is promoted one class after this many seconds. 0 = never. `interactive` is the highest class and is never promoted, so its value has no effect.'),
      /** Seconds between `: queue N` comments on a waiting stream. */
      loading_answer_s: z.number().int().min(0).max(3600).default(85).describe('A synchronous request (a non-streaming LLM call, `/v1/audio/speech`) still waiting for its model to load after this many seconds is answered 503 `model_loading` with `Retry-After` and an estimate, before a proxy cuts it (Cloudflare gives up after 100 s with a 524). The load goes on, and the retry is served once the model is in. 0 = wait as long as the queue allows.'),
      heartbeat_s: z.number().min(1).max(3600).default(10).describe('Seconds between `: queue N` comments on a waiting stream.'),
    })
    .prefault({}),
  auth: z
    .object({
      session_ttl_s: z.number().int().min(300).default(1_209_600),
      /** Failed logins for one username before it locks. */
      lockout_threshold: z.number().int().min(1).default(8).describe('Failed logins for one username before it locks.'),
      lockout_s: z.number().int().min(1).default(900),
      /** Mark the session cookie `Secure`. `auto` = when the request arrived over HTTPS (tunnel). */
      cookie_secure: z.enum(['auto', 'always', 'never']).default('auto').describe('Mark the session cookie `Secure`. `auto` = when the request arrived over HTTPS (tunnel).'),
      /** Ask an owner without a verified recovery email to add one at sign-in. */
      /** Keys made by anyone but an owner or an `admin` key expire within this many days (default: exactly this). */
      operator_key_max_days: z.number().int().min(1).max(3650).default(90).describe('Keys created by operators and `keys:manage` keys must expire within this many days; a key created without an expiry gets exactly this. Owners and `admin` keys are not limited.'),
      /** Highest requests per minute such a key may have (0 = unlimited is refused); the default when none is given. */
      operator_key_max_rpm: z.number().int().min(1).default(600).describe('Highest requests per minute a key created by an operator or a `keys:manage` key may have; such a key cannot be unlimited and gets this when none is given.'),
      /** Highest concurrent requests such a key may have (0 = unlimited is refused); the default when none is given. */
      operator_key_max_concurrent: z.number().int().min(1).default(8).describe('Highest concurrent requests a key created by an operator or a `keys:manage` key may have; such a key cannot be unlimited and gets this when none is given.'),
      require_owner_email: z.boolean().default(true).describe('Ask an owner without a verified recovery email to add one at sign-in (the step can be skipped only while outgoing mail is not set up). False: never ask.'),
      /** Who must turn on two-factor sign-in before using a session: `off`, `owners`, `all`. Keys are never affected. */
      require_totp: z.enum(['off', 'owners', 'all']).default('off').describe('Who must turn on two-factor sign-in (TOTP) before a signed-in session can use anything but its own account steps: `off` (nobody), `owners`, or `all` users. Until then every other route answers 403 `totp_setup_required` and the web UI shows the enrolment step. API keys are not affected. `off` when absent, so an upgraded server keeps working as before; `moonpie-setup` writes `owners` into a new install\'s config.'),
      /** SEC-F03: a session unused for this long ends. 0 = no idle limit (only `session_ttl_s`). */
      session_idle_s: z.number().int().min(0).max(31_536_000).default(0).describe('A web sign-in that makes no request for this many seconds ends, even before `session_ttl_s`. 0 = no idle limit (as before). Activity is noted at most once a minute, so the limit is exact to about a minute; values below 300 are raised to 300.'),
      /** SEC-F03: email a user when they sign in from an address they have not used before. */
      new_address_notice: z.boolean().default(false).describe('Email a user who has a verified recovery address when they sign in from an address they have not signed in from before (the same known-address list the sign-in throttle keeps, last 8 addresses). Needs outgoing mail. Off: no such email.'),
      /** SEC-F04: passkeys (WebAuthn). */
      passkeys: z.enum(['off', 'second_factor', 'passwordless']).default('off').describe('Passkeys (WebAuthn: a security key, phone or the computer\'s own authenticator). `off`: no passkeys (registered ones are kept but not used). `second_factor`: a user who registered a passkey must use it (or TOTP when that is on too) after the password. `passwordless`: also allows signing in with the passkey alone, without user name or password.'),
      /** Who may sign in with a passkey alone when `passkeys` is `passwordless`. */
      passkey_passwordless_roles: z.array(z.enum(['owner', 'operator', 'viewer'])).default(['owner']).describe('Roles that may sign in with a passkey alone when `passkeys` is `passwordless`. Others use the passkey as a second factor.'),
      /** WebAuthn relying party id; null = the host name the page was loaded from. */
      passkey_rp_id: z.string().regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/).nullable().default(null).describe('The WebAuthn relying-party id passkeys are bound to (a host name, e.g. `ai.example.com`, or a parent domain of every name the UI is used under). Null: the host name of the page that registers or signs in, so a passkey made on one name does not work on another.'),
    })
    .prefault({}),
  mail: z
    .object({
      /** Send email (recovery and verification codes, test messages). */
      enabled: z.boolean().default(false).describe('Send email: recovery and verification codes, test messages.'),
      /** SMTP server host name. */
      host: z.string().default('').describe('SMTP server host name, for example smtp.gmail.com.'),
      port: z.number().int().min(1).max(65535).default(587).describe('SMTP port: 587 for STARTTLS, 465 for TLS, 25 for none.'),
      /** `starttls`: plain connection upgraded with STARTTLS (required). `tls`: TLS from the start. `none`: no encryption (local relays only). */
      secure: z.enum(['starttls', 'tls', 'none']).default('starttls').describe('`starttls`: connect in plain text and upgrade with STARTTLS (refused if the server does not offer it). `tls`: TLS from the start (port 465). `none`: no encryption, for a relay on this machine or the local network (a host that resolves to a public address is refused).'),
      /** SMTP user name; empty = no AUTH. The password is in `secrets/smtp-password` (sealed), set through the API. */
      username: z.string().default('').describe('SMTP user name; empty = send without AUTH. The password is stored sealed in `secrets/smtp-password` (Settings → Mail, or `moonpie-server mail-password`), never in this file.'),
      /** Sender address, for example `Moon-Pie <moonpie@example.com>`. */
      from: z.string().default('').describe('Sender address, for example `Moon-Pie <moonpie@example.com>`. Gmail and Microsoft 365 accept only the account\'s own address (or an alias of it).'),
      reply_to: z.string().default('').describe('Reply-To address; empty = none.'),
      /** The address people open Moon-Pie at, for the links in emails. */
      base_url: z.string().default('').describe('The address people open Moon-Pie at (https://ai.example.com), for the links in emails. Empty: verification emails link to the address the request came from, and recovery emails carry only the code (a link built from a request\'s Host header could point anywhere).'),
      /** Accept a certificate that does not verify (a self-signed internal relay). */
      allow_invalid_cert: z.boolean().default(false).describe('Accept an SMTP server certificate that does not verify (a self-signed relay on your own network). Off: the certificate must be valid for `host`.'),
      timeout_s: z.number().int().min(1).max(120).default(20).describe('Seconds a connection or one SMTP reply may take.'),
    })
    .prefault({}),
  cors: z
    .object({
      /** Exact origins allowed to call the API from a browser. Empty = same origin only. `*` allows any (keys only, never cookies). */
      origins: z.array(z.string()).default([]).describe('Exact origins allowed to call the API from a browser. Empty = same origin only. `*` allows any (keys only, never cookies).'),
    })
    .prefault({}),
  logging: z
    .object({
      level: z.enum(['trace', 'debug', 'info', 'warn', 'error']).default('info'),
      /** Store prompt and response bodies with each request record. Off by default. */
      store_bodies: z.boolean().default(false).describe('Store prompt and response bodies with each request record. Off by default.'),
      /** Largest body kept per request when `store_bodies` is on. */
      body_max_bytes: z.number().int().min(0).default(262_144).describe('Largest body kept per request when `store_bodies` is on.'),
      /** Days to keep request records and usage events. */
      retention_days: z.number().int().min(1).default(400).describe('Days to keep request records, usage events and audit log entries.'),
    })
    .prefault({}),
  incognito: z
    .object({
      /** Clients may mark requests, studio jobs and agent sessions incognito (`X-MoonPie-Incognito`, docs/INCOGNITO.md). */
      enabled: z.boolean().default(true).describe('Clients may mark requests, studio jobs and agent sessions incognito (`X-MoonPie-Incognito`): no prompts, answers, client address or transcripts are stored, and generated media is kept apart and deleted when the session ends.'),
      /** Longest time incognito media is kept when its session is not ended by the client. */
      media_ttl_s: z.number().int().min(60).max(604_800).default(3600).describe('Seconds incognito media (images, sounds, speech, videos, 3D) is kept at most; deleted sooner when its incognito session ends, and always at server start.'),
    })
    .prefault({}),
  /** The MCP server (`POST /mcp`, docs/MCP.md): coding agents use Moon-Pie's tools with an API key. */
  mcp: z
    .object({
      /** Serve `POST /mcp` at all. */
      enabled: z.boolean().default(true).describe('Serve the MCP endpoint `POST /mcp` (docs/MCP.md): coding agents such as Claude Code, Codex or Antigravity connect with an API key and get Moon-Pie\'s tools (chat, the generators, jobs, and every API route the key may call). Each call does only what the key could already do over the API.'),
      /** Also from outside: through the tunnel or a reverse proxy, or on `public-api` / `public-ui` listeners. */
      remote: z.boolean().default(false).describe('Also answer MCP requests that come from outside: through the Cloudflare tunnel or a reverse proxy, or on a `public-api` or `public-ui` listener. Off, `/mcp` answers only requests made straight to a `full` listener (this machine, your LAN, Tailscale or a VPN) and 404 to the rest. Takes effect at once.'),
      /** The generic `call_api` tool. */
      call_api: z.boolean().default(true).describe('Offer the `call_api` tool, which calls any route of this listener that the key may call (the other tools cover chat, generators and jobs). Off, agents get only the named tools.'),
    })
    .prefault({}),
  llm: z
    .object({
      /** Default llama-server binary for managed models. */
      binary: z.string().default('llama-server').describe('Default llama-server binary for managed models.'),
      /** Default ninfer-serve binary for models with `engine: "ninfer"` (scripts/install-ninfer.sh builds it). */
      ninfer_binary: z.string().default('ninfer-serve').describe('Default ninfer-serve binary for models with `engine: "ninfer"` (scripts/install-ninfer.sh builds it).'),
      /** First loopback port handed to managed replicas. */
      port_base: z.number().int().min(1024).max(65000).default(7300).describe('First loopback port handed to managed llama-server replicas (the next free port from here on, at most 200 ports are tried; keep them clear).'),
      /** Start the default model's `min_replicas` at boot instead of on first request. */
      autostart: z.boolean().default(true).describe('Start the default model\'s `min_replicas` at boot instead of on first request.'),
      /** A freshly loaded replica is not swapped out for this long unless a higher class waits. */
      min_residency_s: z.number().int().min(0).default(60).describe('A freshly loaded replica is not swapped out for this long unless a higher class waits.'),
      /** Seconds an upstream may stay silent before the request fails. */
      upstream_idle_timeout_s: z.number().int().min(5).default(600).describe('Seconds an upstream may stay silent before the request fails.'),
      /** Longest reply (thinking included) of a request that sets no limit of its own. 0 = the engine's own default. */
      default_max_tokens: z.number().int().min(0).max(1_048_576).default(98_304).describe('Longest reply, thinking included, in tokens, for a chat request that sets no `max_tokens` of its own (`max_output_tokens` on `/v1/responses`). A limit the client sends always wins. The answer also stops when the model\'s context is full. 0 = leave it to the engine: NInfer then stops at 8,192 tokens, llama.cpp at the context.'),
      /** A request naming a model that is not in the registry: `reject` (404) or serve it with the `default` model. */
      unknown_model: z.enum(['reject', 'default']).default('reject').describe('A request naming a model that is not in the registry: `reject` (404) or serve it with the `default` model.'),
      /** Seconds between `ping` events on an open `/v1/messages` stream (one is also sent right after `message_start`). 0 = none. */
      messages_ping_s: z.number().min(0).default(10).describe('Seconds between `ping` events on an open `/v1/messages` stream (one is also sent right after `message_start`). 0 = none.'),
      /** http(s) media URLs in requests to managed models: fetched by Moon-Pie through the guarded fetch and sent inline, or refused. */
      remote_media: z.enum(['inline', 'refuse']).default('inline').describe('Image and audio URLs (`http`/`https`) in requests to managed models: `inline` fetches them in Moon-Pie through the SSRF-guarded fetch (public addresses only, 10 MiB each, 8 and 32 MiB per request) and sends the bytes; `refuse` answers 400. The replica never downloads a URL itself.'),
    })
    .prefault({}),
  batches: z
    .object({
      max_items: z.number().int().min(1).default(1000),
      /** Items of one batch running at once (a batch may ask for less). */
      max_concurrency: z.number().int().min(1).default(4).describe('Items of one batch running at once (a batch may ask for less).'),
      result_retention_days: z.number().int().min(1).default(30),
    })
    .prefault({}),
  web_tools: z
    .object({
      enabled: z.boolean().default(false),
      search_provider: z.string().default('duckduckgo'),
      max_fetch_bytes: z.number().int().min(1024).default(2_000_000),
      timeout_s: z.number().int().min(1).default(20),
    })
    .prefault({}),
  /** OpenJev, the local decision encoder behind `/v1/decisions` (decisions.ts). */
  decisions: z
    .object({
      enabled: z.boolean().default(true).describe('Serve `/v1/decisions` and the Studio Decisions tab. Off: they answer 503.'),
      url: z.url().default('http://127.0.0.1:8090').describe('Base URL of the OpenJev server (its router or one encoder); `/v1/systemone` is appended.'),
      timeout_s: z.number().int().min(1).max(300).default(30).describe('Seconds one decision may take before it fails with 504.'),
      max_questions: z.number().int().min(1).max(256).default(32).describe('Questions one request may ask.'),
      max_body_bytes: z.number().int().min(1024).max(16_777_216).default(262_144).describe('Largest request body in bytes.'),
      max_concurrent: z.number().int().min(1).max(64).default(4).describe('Requests sent to OpenJev at once; more wait in line here.'),
      max_waiting: z.number().int().min(0).max(10_000).default(64).describe('Requests that may wait for a turn before 503 `queue_full`.'),
    })
    .prefault({}),
  models: z
    .object({
      /**
       * Hosts a model download may be fetched from, redirects included. Exact names, or `*.example.com` for every
       * subdomain. https only.
       */
      download_hosts: z
        .array(z.string().regex(/^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/, 'a host name, or *.domain'))
        .default(['huggingface.co', 'cdn-lfs.huggingface.co', 'cdn-lfs-us-1.huggingface.co', 'cdn-lfs-eu-1.huggingface.co', '*.hf.co'])
        .describe('Hosts a model download may be fetched from, redirects included. Exact names, or `*.example.com` for every subdomain. https only.'),
      /** Model downloads running at once; more wait in line. */
      max_concurrent_downloads: z.number().int().min(1).max(4).default(1).describe('Model downloads running at once; more wait in line.'),
      /** Bytes per second all of Moon-Pie's own downloads may use together, in MB/s. 0: no cap. */
      download_max_mb_s: z.number().min(0).max(10_000).default(5).describe('Megabytes per second all of Moon-Pie\'s own downloads (model library, Hugging Face, worker model fetches) may use together, so they never fill the internet line and cut off the tunnel. 0: no cap.'),
      /** Connections Moon-Pie's own downloads may hold together. */
      download_max_connections: z.number().int().min(1).max(16).default(2).describe('Connections Moon-Pie\'s own downloads may hold at once: model downloads in parallel, and the parallel range requests a worker\'s Hugging Face client may open.'),
      /** Free space that must remain on the models disk after a download, in MiB. */
      disk_reserve_mb: z.number().int().min(0).default(4096).describe('Free space that must remain on the models disk after a download, in MiB.'),
      /** Folders the model library may browse and scan for GGUF files. Empty: the models directory and `~/models` of the service user. */
      local_roots: z.array(z.string().min(1)).default([]).describe('Folders the model library may browse and scan for GGUF files ("Add from file", "From the server"). Absolute paths; symlinks inside them are followed only when they stay inside one of them. Empty: the models directory and `~/models` of the service user.'),
      /** Largest file "Upload from this computer" accepts, in bytes. */
      upload_max_bytes: z.number().int().min(1024).default(214_748_364_800).describe('Largest GGUF "Upload from this computer" accepts, in bytes (default 200 GiB). The disk reserve applies too.'),
      /** Bytes per upload request. Cloudflare refuses request bodies over 100 MB on its free plans: keep it below that. */
      upload_chunk_bytes: z.number().int().min(1_048_576).max(268_435_456).default(67_108_864).describe('Bytes the browser sends per upload request (default 64 MiB). Behind Cloudflare keep it below 100 MB, its per-request limit on the free plans.'),
      /** Seconds Hugging Face answers (search, repository details, GGUF headers) are cached. */
      hub_cache_ttl_s: z.number().int().min(0).default(600).describe('Seconds answers of the Hugging Face API (search, repository details, GGUF headers) are cached.'),
      /** Requests to the Hugging Face API per minute, for the whole server. */
      hub_requests_per_min: z.number().int().min(1).default(60).describe('Requests the model library may send to the Hugging Face API per minute, for the whole server.'),
      /** Hosts the logos of model makers may be fetched from (the hub's avatar CDN). Empty: no logos, initials instead. */
      logo_hosts: z
        .array(z.string().regex(/^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/, 'a host name, or *.domain'))
        .default(['cdn-avatars.huggingface.co'])
        .describe('Hosts the server may fetch model makers\' logos (Hugging Face avatars) from for the Models page. https only. Empty: no logos are fetched and the page shows initials.'),
      /** Days a fetched logo is kept before it is fetched again. */
      logo_cache_days: z.number().int().min(1).max(365).default(7).describe('Days a model maker\'s logo is kept on disk (`state/hub-logos/`) before the server asks Hugging Face again. An old logo is still shown while the hub cannot be reached.'),
      /** Context per slot the library suggests and judges fits at. */
      default_ctx_per_slot: z.number().int().min(256).default(32768).describe('Context per slot the model library suggests for a new model and judges fits at.'),
      /** Parallel slots the library suggests and judges fits at. */
      default_parallel: z.number().int().min(1).max(64).default(4).describe('Parallel slots per replica the model library suggests and judges fits at.'),
      /** KV cache type the library gives a new model and judges fits with. */
      default_kv_type: z.enum(KV_CACHE_TYPES).default('f16').describe('KV cache type the model library gives a new model (`kv_cache_type`) and judges fits with. f16, like the model default; q8_0 halves the KV memory but generates about 45% slower on a V100.'),
      /** VRAM kept free on every GPU when the library judges whether a model fits, in MiB. */
      gpu_reserve_mb: z.number().int().min(0).default(512).describe('VRAM kept free on every GPU when the model library judges whether a model fits, in MiB.'),
    })
    .prefault({}),
  tunnel: z
    .object({
      enabled: z.boolean().default(false),
      binary: z.string().default('cloudflared'),
      /** Loopback port for cloudflared's own metrics server (used for status and routes). */
      metrics_port: z.number().int().min(1024).max(65535).default(20241).describe('Loopback port for cloudflared\'s own metrics server (used for status and routes). 20241 is cloudflared\'s usual port: change it when another cloudflared on the machine already holds it.'),
      /** A locally managed tunnel: cloudflared runs with this config.yml (written by `moonpie-setup network`) instead of a token. */
      config_file: z.string().nullable().default(null).describe('A locally managed tunnel: the config.yml that `moonpie-setup network` wrote (tunnel id, credentials file, ingress). Set: cloudflared runs `--config <file> run` and no token is needed. Null: the token in secrets/tunnel-token is used.'),
      /** Metrics port of a quick tunnel run beside the server; null: look on cloudflared's usual ports 20241-20245. */
      quick_metrics_port: z.number().int().min(1024).max(65535).nullable().default(null).describe('Loopback metrics port of a Cloudflare quick tunnel (`cloudflared tunnel --url http://127.0.0.1:<port> --metrics 127.0.0.1:<this>`) that runs beside the server, so Settings → Tunnel can show its random trycloudflare.com address. Null: look on cloudflared\'s usual ports 20241-20245. Only a quick tunnel that forwards to one of this server\'s listeners is shown.'),
    })
    .prefault({}),
  server: z
    .object({
      /** UI-F02: the owner may restart the server from Settings (password asked, audited); off by default. */
      allow_ui_restart: z.boolean().default(false).describe('Let a signed-in owner restart the whole server from the web UI (Settings → Services), after typing their password. It works only when a supervisor starts the server again: a systemd unit with `Restart=on-failure` or `always` (the shipped units), or `MOONPIE_RESTART_ON_EXIT=1`. Otherwise the UI shows the command to run on the machine. Off by default.'),
    })
    .prefault({}),
  /** Built-in updates from GitHub (or a fork): check, back up, pull, build, restart. Off by default. */
  updates: z
    .object({
      enabled: z.boolean().default(false).describe('Let the owner update this server from Settings → About: the server asks the repository below for newer commits, and on the owner\'s word (password asked) backs up, pulls them (fast-forward only), runs `npm install` and `npm run build`, and restarts. Off: the server never contacts GitHub. Needs the server to run from a git checkout.'),
      repo_url: z
        .string()
        .trim()
        .min(1)
        .max(500)
        .refine((value) => UPDATE_REPO_URL.test(value), 'an https:// or ssh:// address, or git@host:owner/repo.git')
        .default(DEFAULT_UPDATE_REPO)
        .describe('Where updates come from. The official Moon-Pie repository by default; put the address of a fork here to follow it instead. An https:// address, ssh://, or git@github.com:owner/repo.git (ssh needs the server user\'s own SSH key). The fork must share Moon-Pie\'s history: only fast-forward updates are applied.'),
      branch: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .refine((value) => UPDATE_BRANCH.test(value) && !value.includes('..'), 'a branch name: letters, digits, . _ - /')
        .default('main')
        .describe('The branch of that repository to follow. `main` by default.'),
      check_every_hours: z.number().int().min(0).max(168).default(24).describe('How often the server asks the repository for newer commits while updates are on, in hours. 0: only when the owner presses "Check now". A check only reads; nothing is installed without the owner.'),
    })
    .prefault({}),
  /** Share links (`/s/...`, shares.ts, docs/SHARE-SLICES.md): off by default. */
  shares: SharesSettingsSchema,
  network: z
    .object({
      /** How the server is published: `local`, `cloudflare`, `cloudflare-token`, `tailscale` or `reverse-proxy`. */
      mode: z.enum(['local', 'cloudflare', 'cloudflare-token', 'tailscale', 'reverse-proxy']).default('local').describe('How this server is reached from outside: `local` (this machine and the LAN only), `cloudflare` (locally managed tunnel), `cloudflare-token` (tunnel run with a token, routes in the Cloudflare dashboard), `tailscale` (serve or funnel) or `reverse-proxy` (your own Caddy or nginx). Used by the checks in Settings → Network.'),
      /** Addresses people use from outside, checked end to end. */
      public_urls: z.array(z.string()).default([]).describe('Addresses people use to reach this server from outside (https://ai.example.com). Settings → Network checks each one end to end: DNS, TLS and Moon-Pie\'s /health.'),
      /** Proxies whose `CF-Connecting-IP` / `X-Forwarded-For` name the client: `tunnel` (our own cloudflared) and CIDR ranges. */
      trusted_proxies: z
        .array(z.string().refine((entry) => entry === 'tunnel' || /^[0-9a-fA-F:.]+(\/\d{1,3})?$/.test(entry.trim()), 'tunnel, or an IP address or CIDR range'))
        .default(['tunnel'])
        .describe('Who may tell the server the client\'s address with `CF-Connecting-IP` / `X-Forwarded-For`: `tunnel` (Moon-Pie\'s own cloudflared, checked by process on Linux) and IP addresses or CIDR ranges of your own reverse proxy (`127.0.0.1` for Caddy or nginx on this machine). From anyone else those headers are ignored.'),
      /** SEC-F01: answer only to known `Host` names on the listeners that serve the web UI. */
      host_check: z.enum(['off', 'report', 'enforce']).default('off').describe('Check the `Host` header of requests to `full` and `public-ui` listeners against the names this server is known by (loopback names, the hosts of `public_urls`, the keys of `hosts`, the listener addresses and `allowed_hosts`). `off`: no check (as before). `report`: log each unknown name once and answer as usual. `enforce`: answer 421 to an unknown name, which stops DNS-rebinding pages from reading the UI through a browser on this machine.'),
      /** Extra host names (`*.example.com` for subdomains) the host check accepts. */
      allowed_hosts: z
        .array(z.string().regex(/^(\*\.)?[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$|^\[[0-9a-fA-F:.]+\]$|^[0-9.]+$/, 'a host name, *.domain, an IPv4 address or [IPv6]'))
        .default([])
        .describe('Host names the `host_check` accepts besides the ones it derives (loopback, `public_urls`, `hosts`, listener addresses): a LAN name such as `gpu-box.lan`, a LAN address, or `*.example.com` for every subdomain.'),
    })
    .prefault({}),
});
export type Settings = z.infer<typeof SettingsSchema>;

/** The whole `config.json`. Sections owned by other teams are open objects validated by their own code. */
export const ConfigSchema = z.object({
  listeners: z.array(ListenerSchema).min(1).default([{ name: 'main', host: '127.0.0.1', port: 7700, profile: 'full' }]),
  /** `Host` header (any case, no port) to profile, on `full` listeners. A mapped host can only narrow what its listener serves. */
  hosts: z.record(z.string(), ProfileSchema).default({}).describe('`Host` header (compared without case, port or trailing dot) to profile; consulted on `full` listeners only. A mapped host can only narrow what its listener serves.'),
  web: z
    .object({
      dir: z.string().nullable().default(null),
      /** Directory of desktop app installers to publish at `/downloads/*` on `full` listeners. Null = nothing published. */
      downloads_dir: z.string().nullable().default(null).describe('Directory of desktop app installers to publish at `/downloads/*` on `full` listeners. Null = nothing published.'),
    })
    .prefault({}),
  models: z
    .object({
      llm: z.array(LlmModelSchema).default([]),
      /** Id that `default` and unknown-but-omitted model names resolve to; first enabled model when unset. */
      default_llm: z.string().nullable().default(null).describe('Id that `default` and unknown-but-omitted model names resolve to; first enabled model when unset.'),
    })
    .prefault({}),
  pool: z
    .looseObject({
      gpus: z.array(z.object({ index: z.number().int().min(0), vram_mb: z.number().int().min(0), name: z.string().optional() })).default([]),
    })
    .prefault({}),
  generators: z.looseObject({}).prefault({}),
  monitor: z.looseObject({}).prefault({}),
  agents: z.looseObject({}).prefault({}),
  /** Chat connectors (Telegram, Discord, Slack, Matrix): `ChannelsConfigSchema` in channels.ts, owned by the channels module. */
  channels: z.looseObject({}).prefault({}),
  /** Model memory and preloading; validated by `PreloadConfigSchema` (preload.ts). */
  preload: z.looseObject({}).prefault({}),
  /** Scheduled agent tasks; validated by `SchedulesConfigSchema` (schedules.ts), owned by the schedules module. */
  schedules: z.looseObject({}).prefault({}),
  /** Incoming webhooks; validated by `WebhooksConfigSchema` (webhooks.ts), owned by the webhooks module. */
  webhooks: z.looseObject({}).prefault({}),
  /** Thermals, fans and quiet hours; validated by `ThermalConfigSchema` (thermal.ts), owned by the thermal module. */
  thermal: z.looseObject({}).prefault({}),
  /** Backups kept on the server (schedule, how many, what goes in); validated by `BackupsConfigSchema` (backups.ts). */
  backups: z.looseObject({}).prefault({}),
  /** The health watchdog (checks, incidents, notifications); validated by `WatchdogConfigSchema` (watchdog.ts). */
  watchdog: z.looseObject({}).prefault({}),
  /** Pie Radio (stations, background composing); validated by `RadioConfigSchema` (radio.ts). */
  radio: z.looseObject({}).prefault({}),
  /** Daily Slice (the briefing); validated by `SliceConfigSchema` (daily-slice.ts). */
  daily_slice: z.looseObject({}).prefault({}),
  /** Moonlight Shift (the night window, budgets, the judge); validated by `MoonlightConfigSchema` (moonlight.ts). */
  moonlight: z.looseObject({}).prefault({}),
  /** Frontier CLIs (Claude Code, Codex, Antigravity) as models; validated by `FrontierConfigSchema` (frontier.ts). */
  frontier: z.looseObject({}).prefault({}),
  settings: SettingsSchema.prefault({}),
});
export type Config = z.infer<typeof ConfigSchema>;
export type ConfigInput = z.input<typeof ConfigSchema>;

/** Top-level config sections that only take effect after a restart. Everything else is applied live. */
export const RESTART_REQUIRED_SECTIONS = ['listeners', 'hosts', 'web'] as const;

/**
 * Body of `PATCH /api/settings`: a JSON Merge Patch (RFC 7396) of the config. Objects merge, arrays and scalars
 * replace, and `null` removes the key (a setting whose key is removed falls back to its default, which is `null` for
 * every nullable setting).
 */
export type ConfigPatch = { [K in keyof ConfigInput]?: ConfigInput[K] | Partial<ConfigInput[K]> | null };

/** Apply a JSON Merge Patch (RFC 7396): objects merge, `null` deletes a key, anything else replaces. Never mutates. */
export function applyMergePatch(target: unknown, patch: unknown): unknown {
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isObject(patch)) return patch;
  const out: Record<string, unknown> = isObject(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (value === null) delete out[key];
    else out[key] = applyMergePatch(out[key], value);
  }
  return out;
}

/** The `If-Match` header of `PATCH /api/settings`: the `revision` the edit was made against. */
export const HEADER_IF_MATCH = 'if-match';

export const SettingsResponseSchema = z.object({
  config: ConfigSchema,
  restart_required: z.array(z.string()),
  /**
   * Version of the stored config (changes with every write, from any route or an edit of the file). Send it back as
   * `If-Match` on `PATCH /api/settings`: the server refuses the save with 409 when the config changed meanwhile.
   */
  revision: z.string(),
});
export type SettingsResponse = z.infer<typeof SettingsResponseSchema>;

export interface SettingsSchemaResponse {
  /** JSON Schema (draft 2020-12) of the whole config, with defaults and descriptions, for form rendering. */
  schema: Record<string, unknown>;
  restart_required_sections: readonly string[];
}
