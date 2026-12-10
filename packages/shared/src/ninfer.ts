import { z } from 'zod';

/**
 * NInfer (docs/NINFER.md): a second engine for managed language models, next to llama.cpp. It is native C++/CUDA with
 * hand-written kernels per model family, built for V100 (`sm_70`) in the ninfer-volta fork, and it reads its own
 * `.ninfer` artifacts instead of GGUF. One `ninfer-serve` process runs several chats at once (`max_concurrency`,
 * Moon-Pie's `parallel`) from one shared KV pool, so a long chat can use the room idle chats leave, and it parses
 * tool calls itself (OpenAI and Anthropic routes).
 *
 * Model families it runs on V100: Qwen4-35B-A3B, Qwen3.5 / 3.6 / 3.8 27B and Inkling-2-Mini. Everything else stays on
 * llama.cpp.
 */
export const LLM_ENGINES = ['llama.cpp', 'ninfer'] as const;
export type LlmEngine = (typeof LLM_ENGINES)[number];

/** How the `engine` of a `/v1/models` entry is named to people (Chat info, Session info). Unknown names pass through. */
export function llmEngineLabel(engine: string): string {
  return engine === 'ninfer' ? 'NInfer' : engine === 'external' ? 'External server' : engine;
}

/** `engine.kv_dtype` of ninfer-serve. */
export const NINFER_KV_DTYPES = ['bf16', 'int8', 'fp8', 'nvfp4', 'k8v4'] as const;
/** `speculative.backend` of ninfer-serve; the artifact must hold the weights of the one chosen. */
export const NINFER_SPEC_BACKENDS = ['none', 'mtp', 'dflash', 'dflash2', 'dspark'] as const;

export const NinferSchema = z.object({
  /** Speculative decoding (`--spec`). Unset: NInfer's default (none). */
  spec: z.enum(NINFER_SPEC_BACKENDS).optional().describe('Speculative decoding (`--spec`): `mtp`, `dflash2` (Qwen4, Qwen3.8 27B), `dspark` (Inkling-2-Mini) or `none`. The artifact must contain the weights of the one chosen. Unset: none.'),
  /** Draft window (`--draft-tokens`): MTP 1-5, DFlash/DFlash2 1-15, DSpark 1-7. Unset: NInfer's default for the backend. */
  draft_tokens: z.number().int().min(1).max(15).optional().describe('Most tokens drafted per step (`--draft-tokens`): MTP 1-5, DFlash2 1-15, DSpark 1-7. Unset: the backend\'s default.'),
  /** `--proposal-head`: `full` (higher acceptance) or `optimized` (a smaller head, a little faster per round). */
  proposal_head: z.enum(['full', 'optimized']).optional().describe('Draft proposal head (`--proposal-head`): `full` (higher acceptance) or `optimized` (smaller, slightly faster per round). The artifact must contain it.'),
  /** Context-lookup n-gram drafting (`--lookup-ngram N`): copies spans the chat already holds; good for code edits and tool echoes. */
  lookup_ngram: z.number().int().min(1).max(16).optional().describe('Context-lookup n-gram drafting (`--lookup-ngram`): proposes text the conversation already contains. Helps code edits, JSON and tool echoes. Unset: off.'),
  /** Draft tokens of the n-gram lookup (`--lookup-draft-tokens`). */
  lookup_draft_tokens: z.number().int().min(1).max(15).optional().describe('Most tokens the n-gram lookup proposes per step (`--lookup-draft-tokens`): up to 15 with `spec: none`, else at most `draft_tokens`.'),
  /** KV cache representation (`--kv-dtype`). FP8 holds about twice the tokens of BF16. */
  kv_dtype: z.enum(NINFER_KV_DTYPES).default('fp8').describe('KV cache representation (`--kv-dtype`). `fp8` holds about twice the context of `bf16` with NInfer\'s own V100 kernels.'),
  /** Recurrent (GDN) state representation (`--linear-state-dtype`). */
  linear_state_dtype: z.enum(['fp32', 'bf16']).default('fp32').describe('Linear-attention (GDN) state representation (`--linear-state-dtype`). `bf16` frees VRAM for context.'),
  /** Where Qwen4's 10.7 GiB n-gram PLE table lives (`--ple-placement`). */
  ple_placement: z.enum(['auto', 'host', 'disk']).default('auto').describe('Where Qwen 4\'s n-gram (PLE) table lives (`--ple-placement`): `host` RAM (needs about 19 GiB free), `disk` (read with io_uring), or `auto`.'),
  /** Shared KV/state pool on the GPU (`--context-capacity`). Unset: auto, everything left after weights and workspace. */
  context_capacity_mb: z.number().int().min(256).optional().describe('VRAM for the shared KV and state pool of all chats (`--context-capacity`). Unset: auto, what is left of the GPU after weights and workspace.'),
  /** Startup planning allowance (`--memory-headroom`). */
  memory_headroom_mb: z.number().int().min(0).default(512).describe('VRAM NInfer leaves out of its startup plan (`--memory-headroom`).'),
  /** Pinned host RAM for context that spills off the GPU (`--host-cache-capacity`). */
  host_cache_mb: z.number().int().min(0).default(0).describe('Pinned host RAM for prefixes that spill off the GPU (`--host-cache-capacity`). Counted in the pool\'s host-RAM gate. 0 = none.'),
  /** Prefill chunk (`--prefill-chunk`), a multiple of 128. Unset: the model's default (4096 for Qwen4). */
  prefill_chunk: z.number().int().min(128).max(65536).multipleOf(128).optional().describe('Prompt tokens processed per step (`--prefill-chunk`), a multiple of 128. Unset: the model\'s default.'),
  /** CUDA graph decode (`--cuda-graph`). */
  cuda_graph: z.boolean().default(true).describe('CUDA graph decode (`--cuda-graph`). Off only to debug.'),
  /** Load the vision encoder from the artifact (`--vision`). */
  vision: z.boolean().default(false).describe('Load the vision encoder that the artifact contains (`--vision`), so chats may send pictures. Costs VRAM.'),
  /** Keep the thinking of earlier assistant turns in the prompt (`--preserve-thinking`). */
  preserve_thinking: z.boolean().optional().describe('Keep earlier turns\' thinking in the prompt (`--preserve-thinking`). Unset: the model\'s template default.'),
});
export type NinferConfig = z.infer<typeof NinferSchema>;

/** What a model entry needs and may not have when it runs on NInfer: one message per problem, empty when it is fine. */
export function ninferProblems(model: {
  engine?: LlmEngine;
  gguf: string;
  home: readonly number[];
  split_gpus?: boolean;
  offload?: { enabled?: boolean } | undefined;
  draft?: { enabled?: boolean } | undefined;
  embeddings?: boolean;
  mmproj?: string | undefined;
}, adapters = 0): string[] {
  if ((model.engine ?? 'llama.cpp') !== 'ninfer') return [];
  const problems: string[] = [];
  if (!model.gguf.endsWith('.ninfer')) problems.push('`gguf` must name a `.ninfer` artifact (NInfer does not read GGUF files)');
  if (model.home.length === 0) problems.push('NInfer needs a GPU: give the model a home GPU');
  if (model.split_gpus) problems.push('NInfer runs one model on one V100: turn `split_gpus` off');
  if (model.offload && model.offload.enabled !== false) problems.push('split mode is llama.cpp only: NInfer places its own tables (`ninfer.ple_placement`)');
  if (model.draft && model.draft.enabled !== false) problems.push('`draft` is llama.cpp only: use `ninfer.spec` (the drafter is inside the artifact)');
  if (model.embeddings) problems.push('NInfer has no /v1/embeddings');
  if (model.mmproj) problems.push('`mmproj` is llama.cpp only: NInfer\'s vision encoder is inside the artifact (`ninfer.vision`)');
  if (adapters > 0) problems.push('LoRA adapters are llama.cpp only');
  return problems;
}

/**
 * Whether a language model reads pictures: a llama.cpp model with a vision projector (`mmproj`), an NInfer model with its
 * vision encoder loaded (`ninfer.vision`), or an external upstream marked `vision`.
 */
export function llmSeesPictures(model: {
  type: string;
  engine?: LlmEngine;
  mmproj?: string | null | undefined;
  ninfer?: { vision?: boolean } | undefined;
  vision?: boolean | undefined;
}): boolean {
  if (model.type === 'external') return model.vision === true;
  if (model.type !== 'llama-server') return false;
  return (model.engine ?? 'llama.cpp') === 'ninfer' ? model.ninfer?.vision === true : Boolean(model.mmproj);
}
