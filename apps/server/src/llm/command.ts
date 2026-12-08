import { activeDraft, offloadArgs, type ManagedLlmModel, type OffloadPlan } from '@moonpie/shared';
// A pinned RAM copy of the weights when there is a current one (src/preload/), else the disk path unchanged.
import { preloadedPath } from '../preload/pins.js';

export interface LlamaCommand {
  cmd: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * The llama-server command line for one replica. Flags were checked against `llama-server --help` of the build in
 * use (b10507): `-c` is the total context, split evenly across `-np` slots, so it is `ctx_per_slot * parallel`.
 */
/** Context-memory fields of a managed model, with the defaults of older configs that do not have them yet. */
type ContextFields = Pick<ManagedLlmModel, 'ctx_per_slot' | 'parallel'> &
  Partial<Pick<ManagedLlmModel, 'kv_cache_type' | 'kv_unified' | 'ctx_total' | 'flash_attn' | 'cache_ram_mb' | 'ctx_checkpoints' | 'cache_reuse' | 'native_ctx'>>;

/** Total KV tokens of one replica (`-c`): `ctx_total`, or `ctx_per_slot * parallel`. */
export function ctxTotal(model: ContextFields): number {
  return model.ctx_total ?? model.ctx_per_slot * model.parallel;
}

/**
 * The most context one request may use on a replica: with a unified KV cache a slot may grow into the space the
 * idle slots leave (up to the whole cache); with split caches it is `ctx_per_slot`. Never above the native context.
 */
export function maxRequestCtx(model: ContextFields): number {
  const unified = model.kv_unified ?? false;
  const most = unified ? ctxTotal(model) : model.ctx_per_slot;
  return model.native_ctx ? Math.min(most, model.native_ctx) : most;
}

/**
 * The context-memory flags (checked against `llama-server --help` and measured on b10507, see
 * docs/benchmarks/context-memory.md). Flags the owner also put in `extra_args` are left to `extra_args`.
 */
export function contextArgs(model: ContextFields & { extra_args?: string[]; draft?: { model?: string; enabled?: boolean } }): string[] {
  const extra = new Set(model.extra_args ?? []);
  const has = (...flags: string[]): boolean => flags.some((flag) => extra.has(flag));
  const args: string[] = [];
  const kv = model.kv_cache_type ?? 'f16';
  if (!has('-ctk', '--cache-type-k')) args.push('-ctk', kv);
  if (!has('-ctv', '--cache-type-v')) args.push('-ctv', kv);
  // A draft / MTP model has a KV cache of its own, as long as the main one: same type (f16 there runs out of VRAM).
  if (activeDraft(model.draft)?.model) {
    if (!has('-ctkd', '--cache-type-k-draft', '--spec-draft-type-k')) args.push('-ctkd', kv);
    if (!has('-ctvd', '--cache-type-v-draft', '--spec-draft-type-v')) args.push('-ctvd', kv);
  }
  // A quantized V cache needs flash attention; `auto` would also pick it, but say so explicitly.
  const fa = model.flash_attn ?? 'auto';
  if (!has('-fa', '--flash-attn')) args.push('-fa', fa === 'auto' && kv !== 'f16' && kv !== 'bf16' && kv !== 'f32' ? 'on' : fa);
  // With an explicit -np the build turns unified KV off unless asked: say what we want either way.
  if (!has('-kvu', '--kv-unified', '-no-kvu', '--no-kv-unified')) args.push(model.kv_unified ?? false ? '--kv-unified' : '--no-kv-unified');
  if (model.cache_ram_mb !== undefined && !has('-cram', '--cache-ram')) args.push('--cache-ram', String(model.cache_ram_mb));
  if (model.ctx_checkpoints !== undefined && !has('--ctx-checkpoints')) args.push('--ctx-checkpoints', String(model.ctx_checkpoints));
  if (model.cache_reuse !== undefined && !has('--cache-reuse')) args.push('--cache-reuse', String(model.cache_reuse));
  return args;
}

/**
 * Flags of llama-server that only the server sets: where it listens and who may talk to it. `extra_args` cannot
 * change them (a replica on 0.0.0.0, on another port, or with its own key would escape the gateway). Each takes a
 * value. The API key itself is never a flag: the replica manager passes it as `LLAMA_API_KEY` in the environment,
 * so it is not in the process list.
 */
export const RESERVED_LLAMA_FLAGS = ['--host', '--port', '--api-key', '--api-key-file', '--path', '--ssl-key-file', '--ssl-cert-file'] as const;

/**
 * The flag of one `extra_args` entry as llama-server reads it: the part before `=`, and for long flags `_` taken as
 * `-` (llama.cpp's argument parser accepts `--api_key` for `--api-key`), so no spelling slips past the reserved list.
 */
export function llamaFlagOf(arg: string): string {
  const flag = arg.split('=', 1)[0] as string;
  return flag.startsWith('--') ? flag.replaceAll('_', '-') : flag;
}

/** The reserved flags named in `extra_args` (`--host x` and `--host=x` forms), for a validation message. */
export function reservedExtraArgs(extra: readonly string[]): string[] {
  const found: string[] = [];
  for (const arg of extra) {
    const flag = llamaFlagOf(arg);
    if ((RESERVED_LLAMA_FLAGS as readonly string[]).includes(flag) && !found.includes(flag)) found.push(flag);
  }
  return found;
}

/** `extra_args` without the reserved flags and their values: the server's own --host, --port, ... always hold. */
export function safeExtraArgs(extra: readonly string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < extra.length; index += 1) {
    const arg = extra[index] as string;
    const flag = llamaFlagOf(arg);
    if (!(RESERVED_LLAMA_FLAGS as readonly string[]).includes(flag)) {
      out.push(arg);
      continue;
    }
    // `--host x`: skip the value too (`--host=x` is one argument).
    if (!arg.includes('=')) index += 1;
  }
  return out;
}

/**
 * LoRA adapters (docs/LORA.md): every file is loaded at start with scale 0 and not applied
 * (`--lora-scaled FILE:0 --lora-init-without-apply`); each request sets the scales it wants (`lora: [{id, scale}]`,
 * id = the position here). Measured on build e8906e6b0 (CPU): with `--lora FILE --lora-init-without-apply` alone the
 * adapter's default scale stays 1, so a request without a `lora` field (a /v1/messages on a build that drops the
 * field, a model test) would get the adapter; with scale 0 it gets the base. `--lora-scaled` splits on `,` and `:`,
 * so adapter paths never contain them (the schema refuses them).
 */
export function loraArgs(files: readonly string[]): string[] {
  if (files.length === 0) return [];
  return [...files.flatMap((file) => ['--lora-scaled', `${file}:0`]), '--lora-init-without-apply'];
}

export function buildLlamaCommand(model: ManagedLlmModel, options: { port: number; gpu: number | number[] | null; defaultBinary: string; loras?: readonly string[]; offload?: OffloadPlan | null }): LlamaCommand {
  const visible = options.gpu === null ? '' : Array.isArray(options.gpu) ? options.gpu.join(',') : String(options.gpu);
  const args = [
    '-m', preloadedPath(model.gguf),
    '--host', '127.0.0.1',
    '--port', String(options.port),
    '-c', String(ctxTotal(model)),
    '-np', String(model.parallel),
    '-ngl', String(options.gpu === null ? 0 : model.gpu_layers),
    '--alias', model.id,
    '--jinja',
    '--no-webui',
    '--metrics',
  ];
  if (model.mmproj) args.push('--mmproj', preloadedPath(model.mmproj));
  // Speculative decoding switched off (`draft.enabled: false`) leaves out every spec flag; the drafter stays configured.
  const draft = activeDraft(model.draft);
  if (draft) {
    if (draft.model) args.push('--spec-draft-model', preloadedPath(draft.model));
    args.push('--spec-type', draft.spec_type);
    if (draft.n_max !== undefined) args.push('--spec-draft-n-max', String(draft.n_max));
    if (draft.model) args.push('--spec-draft-ngl', String(options.gpu === null ? 0 : (draft.gpu_layers ?? model.gpu_layers)));
  }
  if (model.embeddings) args.push('--embeddings');
  args.push(...loraArgs(options.loras ?? []));
  args.push(...contextArgs(model));
  // Split mode (docs/OFFLOAD.md): only with a GPU; a CPU replica has everything in RAM already.
  if (options.offload && options.gpu !== null) args.push(...offloadArgs(options.offload, model.extra_args));
  args.push(...safeExtraArgs(model.extra_args));
  return {
    cmd: model.binary ?? options.defaultBinary,
    args,
    // An empty value hides every GPU, so a CPU-only replica cannot touch a card even if the build has CUDA.
    env: { CUDA_VISIBLE_DEVICES: visible },
  };
}
