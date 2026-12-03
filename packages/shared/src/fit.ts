/**
 * How much VRAM a GGUF model needs under llama-server, and whether it fits this server. Pure functions, no I/O.
 *
 * The formula (all sizes in MiB, 1 MiB = 1,048,576 bytes):
 *
 *   weights   = (file bytes - token_embd bytes) / MiB
 *               llama.cpp keeps the input embedding (`token_embd.weight`) in host RAM; every other tensor goes to
 *               the GPU with `-ngl 999`. When the tensor list is not known, token_embd = vocab x n_embd x bits / 8
 *               with the quant's typical bits per weight.
 *   kv        = ctx_tokens x kv_layers x n_head_kv x (key_length + value_length) x kv_bytes / MiB
 *               ctx_tokens = `ctx_total`, else ctx_per_slot x parallel (llama-server's `-c`). kv_layers are the layers with attention:
 *               all of them for a plain transformer, 1 in `full_attention_interval` for hybrid models (Qwen3.5+,
 *               Qwen3-Next), the non-zero entries of a per-layer `head_count_kv`. Sliding-window layers hold
 *               parallel x min(ctx_per_slot, window + 512) tokens instead. kv_bytes: f16 2, q8_0 34/32, q4_0 18/32 (and the other
 *               `kv_cache_type`s by their ggml block size).
 *   recurrent = parallel x recurrent_layers x (ssm_inner x ssm_state + (conv_kernel - 1) x (ssm_inner + 2 x groups x
 *               ssm_state)) x 4 / MiB   (hybrid models only: fixed-size f32 state per sequence)
 *   compute   = 256 + ubatch x vocab x 4 / MiB + ubatch x n_embd x 32 / MiB
 *               the CUDA context and cuBLAS workspace (about 256 MiB on a V100), the logits of one micro-batch
 *               (ubatch = 512, f32) and the activations of one layer.
 *   extra     = mmproj and draft files loaded beside the model, plus 10 % of them for their own buffers.
 *   total     = weights + kv + recurrent + compute + extra
 *
 * Calibration on this machine (Tesla V100 32 GB, llama.cpp b10507, `-np 4 -c 131072`, f16 KV, flash attention
 * auto): Qwen3.8-27B Q4_K_M (18,973,870,432 bytes; 64 blocks, 16 attention layers with 4 KV heads of 256, 48 gated
 * delta-net layers, token_embd 682 MiB) is estimated at 17,413 + 8,192 + 599 + 821 = 27,024 MiB against about
 * 27,000 MiB measured (+0.1 %). The OBLITERATED Q4_K_M (16,810,705,952 bytes, same architecture) is estimated at
 * 24,902 MiB (25,879 MiB with its 931 MB mmproj loaded); its measurement was reported only as "similar" (about
 * 27,000 MiB), so the error there is -4 % to -8 %. The test load measures the real figure and writes it back into
 * `vram_mb` (see docs/OPERATIONS.md, "Models").
 *
 * The verdict compares the total plus a 3 % margin with each GPU's size minus `reserve_mb` (allocator slack, other
 * small users):
 * `fits_one_gpu` when one card holds it; `fits_split` when N cards together hold it (each extra card needs its own
 * compute buffer); `needs_cpu_offload` when the GPUs together are too small but GPUs + free host RAM are not;
 * `too_big` otherwise.
 */

import type { FitEstimate, FitResult, FitVerdictKind, GgufMeta, HardwareProfile, KvCacheType } from './library.js';
import { parseQuant } from './quant.js';

/** Bytes per KV element of each cache type (ggml block sizes: q8_0 34 bytes per 32, q4_0 18 per 32, ...). */
export const KV_BYTES: Record<KvCacheType, number> = { f32: 4, f16: 2, bf16: 2, q8_0: 34 / 32, q5_1: 24 / 32, q5_0: 22 / 32, q4_1: 20 / 32, q4_0: 18 / 32, iq4_nl: 18 / 32 };

export interface FitModel {
  /** Bytes of the model's GGUF (all split parts). */
  file_bytes: number;
  /** Bytes of files loaded beside it (mmproj, draft). */
  extra_bytes?: number;
  block_count?: number | null;
  kv_layers?: number | null;
  head_count?: number | null;
  head_count_kv?: number | null;
  key_length?: number | null;
  value_length?: number | null;
  embedding_length?: number | null;
  vocab_size?: number | null;
  sliding_window?: number | null;
  swa_layers?: number | null;
  full_attention_interval?: number | null;
  ssm_inner_size?: number | null;
  ssm_state_size?: number | null;
  ssm_conv_kernel?: number | null;
  ssm_group_count?: number | null;
  token_embd_bytes?: number | null;
  /** MTP layers counted in block_count (no state of their own in the main model's run). */
  nextn_predict_layers?: number | null;
  expert_count?: number | null;
  expert_used_count?: number | null;
  /** Typical bits per weight of the quant (for the token_embd estimate). */
  bits?: number | null;
}

export interface FitOptions {
  ctx_per_slot: number;
  parallel: number;
  /** Total KV tokens (`ctx_total`, llama-server's `-c`) when it is not `ctx_per_slot * parallel`. */
  ctx_total?: number | null;
  kv_type?: KvCacheType;
  ubatch?: number;
}


const MIB = 1024 * 1024;
const round = (value: number): number => Math.round(value);

/** VRAM of one replica. */
export function estimateVram(model: FitModel, options: FitOptions): FitEstimate {
  const kvType = options.kv_type ?? 'f16';
  const parallel = Math.max(1, Math.floor(options.parallel));
  const ctxPerSlot = Math.max(256, Math.floor(options.ctx_per_slot));
  const ctxTokens = options.ctx_total && options.ctx_total >= 256 ? Math.floor(options.ctx_total) : ctxPerSlot * parallel;
  const ubatch = options.ubatch ?? 512;
  const assumptions: string[] = [];
  let exact = true;

  const embd = model.embedding_length ?? null;
  const vocab = model.vocab_size ?? null;
  const bits = model.bits ?? 4.5;
  let tokenEmbd = model.token_embd_bytes ?? null;
  if (tokenEmbd === null) {
    if (embd && vocab) tokenEmbd = (vocab * embd * bits) / 8;
    else {
      tokenEmbd = 0;
      assumptions.push('the input embedding size is unknown: counted on the GPU');
    }
  }
  tokenEmbd = Math.min(tokenEmbd, model.file_bytes * 0.5);
  const weights = (model.file_bytes - tokenEmbd) / MIB;

  // KV cache.
  const blocks = model.block_count ?? null;
  let kvLayers = model.kv_layers ?? null;
  if (kvLayers === null && blocks) kvLayers = model.full_attention_interval && model.full_attention_interval > 1 ? Math.floor(blocks / model.full_attention_interval) : blocks;
  const kvHeads = model.head_count_kv ?? model.head_count ?? null;
  const headDim = embd && model.head_count ? embd / model.head_count : null;
  const keyLength = model.key_length ?? headDim;
  const valueLength = model.value_length ?? headDim;
  let perToken: number;
  let kv: number;
  if (kvLayers && kvHeads && keyLength && valueLength) {
    perToken = kvHeads * (keyLength + valueLength) * KV_BYTES[kvType];
    const swa = Math.min(model.swa_layers ?? 0, kvLayers);
    const full = kvLayers - swa;
    const swaTokens = model.sliding_window ? parallel * Math.min(ctxPerSlot, model.sliding_window + ubatch) : ctxTokens;
    kv = (perToken * (full * ctxTokens + swa * swaTokens)) / MIB;
    perToken *= kvLayers;
  } else {
    // Without the architecture: about 128 KiB of f16 KV per token for a 30B-class model (Llama 3 8B has 128, Mistral
    // Small 24B 160, hybrid models far less), scaled by size.
    exact = false;
    const scale = Math.sqrt(Math.max(0.05, model.file_bytes / (18 * 1024 * MIB)));
    perToken = 128 * 1024 * scale * (KV_BYTES[kvType] / 2);
    kv = (perToken * ctxTokens) / MIB;
    assumptions.push('layer and head counts are unknown: the KV cache is a size-based guess');
  }

  // Recurrent state of hybrid models.
  let recurrent = 0;
  if (blocks && kvLayers !== null && kvLayers < blocks && model.ssm_inner_size && model.ssm_state_size) {
    const layers = Math.max(0, blocks - (model.nextn_predict_layers ?? 0) - kvLayers);
    const conv = Math.max(0, (model.ssm_conv_kernel ?? 4) - 1) * (model.ssm_inner_size + 2 * (model.ssm_group_count ?? 1) * model.ssm_state_size);
    recurrent = (parallel * layers * (model.ssm_inner_size * model.ssm_state_size + conv) * 4) / MIB;
  }

  // Compute buffers.
  let compute = 256;
  if (vocab) compute += (ubatch * vocab * 4) / MIB;
  else {
    compute += 300;
    if (exact) assumptions.push('the vocabulary size is unknown: 300 MiB assumed for the logits');
  }
  compute += ((embd ?? 4096) * ubatch * 32) / MIB;

  const extraBytes = model.extra_bytes ?? 0;
  const extra = (extraBytes * 1.1) / MIB;
  const total = weights + kv + recurrent + compute + extra;
  return {
    weights_mb: round(weights),
    kv_mb: round(kv),
    recurrent_mb: round(recurrent),
    compute_mb: round(compute),
    extra_mb: round(extra),
    total_mb: round(total),
    host_mb: round(tokenEmbd / MIB),
    ctx_tokens: ctxTokens,
    kv_bytes_per_token: Math.round(perToken),
    kv_type: kvType,
    exact,
    assumptions,
  };
}

export interface FitGpu {
  index: number;
  total_mb: number;
  /** Free for a new model right now (the pool's view), when known. */
  free_mb?: number | null;
  name?: string;
}

export interface FitHardware {
  gpus: FitGpu[];
  host_ram_available_mb: number | null;
  /** VRAM kept free on every card (allocator slack, small foreign users). */
  reserve_mb?: number;
  /** Whether the scheduler can run one replica across several GPUs. */
  split_allowed?: boolean;
  /** Safety margin on the estimate when judging a fit (0.03 = 3 %, the margin `vramMbFor` adds too). */
  margin?: number;
}

export interface FitVerdict {
  verdict: FitVerdictKind;
  estimate: FitEstimate;
  /** GPUs one replica would need (1 for `fits_one_gpu`; 0 when it does not fit on GPUs at all). */
  gpus_needed: number;
  /** The GPU it would go to (largest that fits, preferring one free right now), or null. */
  gpu: number | null;
  /** Free right now on that GPU (or the chosen set) by the pool's accounting; null when unknown. */
  fits_now: boolean | null;
  /** VRAM of the largest single GPU, after the reserve. */
  usable_mb: number;
  /** usable_mb - total_mb for one GPU (negative = short by that much). */
  headroom_mb: number;
  /** Share of the layers that would stay on the GPUs for `needs_cpu_offload` (0..1). */
  gpu_fraction: number | null;
  /** One sentence with the numbers. */
  summary: string;
}

const gb = (mb: number): string => `${(mb / 1024).toFixed(1)} GB`;

/** Classify one estimate against the hardware. */
export function classifyFit(estimate: FitEstimate, hardware: FitHardware, label = 'This model'): FitVerdict {
  const reserve = hardware.reserve_mb ?? 512;
  const gpus = [...hardware.gpus].filter((gpu) => gpu.total_mb > 0).sort((a, b) => b.total_mb - a.total_mb || a.index - b.index);
  const usable = (gpu: FitGpu): number => gpu.total_mb - reserve;
  const largest = gpus[0];
  const usableMb = largest ? usable(largest) : 0;
  // The estimate plus the margin `vram_mb` gets: a card that holds only the bare estimate is too tight to promise.
  const total = Math.round(estimate.total_mb * (1 + (hardware.margin ?? 0.03)));
  const base = { estimate, usable_mb: usableMb, headroom_mb: usableMb - total, gpu_fraction: null as number | null };
  const sizeWords = `${gb(estimate.total_mb)} est. (weights ${gb(estimate.weights_mb)} + KV ${gb(estimate.kv_mb + estimate.recurrent_mb)} + overhead ${gb(estimate.compute_mb + estimate.extra_mb)})`;

  const fitting = gpus.filter((gpu) => usable(gpu) >= total);
  if (fitting.length > 0) {
    // The smallest card that holds it (lowest index among equals), preferring one with the room free right now.
    const bestFit = [...fitting].sort((a, b) => a.total_mb - b.total_mb || a.index - b.index);
    const free = bestFit.find((gpu) => typeof gpu.free_mb === 'number' && gpu.free_mb - reserve >= total);
    const chosen = free ?? bestFit[0];
    const known = fitting.some((gpu) => typeof gpu.free_mb === 'number');
    return {
      ...base,
      verdict: 'fits_one_gpu',
      gpus_needed: 1,
      gpu: chosen?.index ?? null,
      fits_now: known ? Boolean(free) : null,
      summary: `${label} fits one ${gb(chosen?.total_mb ?? 0)} GPU: ${sizeWords}, ${gb(Math.max(0, (chosen ? usable(chosen) : 0) - total))} to spare.`,
    };
  }
  // Several cards: each one beyond the first holds its own copy of the compute buffers.
  for (let n = 2; n <= gpus.length; n += 1) {
    const set = gpus.slice(0, n);
    const capacity = set.reduce((sum, gpu) => sum + usable(gpu), 0);
    const need = total + (n - 1) * estimate.compute_mb;
    if (capacity >= need) {
      const known = set.every((gpu) => typeof gpu.free_mb === 'number');
      const freeNow = known ? set.reduce((sum, gpu) => sum + ((gpu.free_mb ?? 0) - reserve), 0) >= need : null;
      return {
        ...base,
        verdict: 'fits_split',
        gpus_needed: n,
        gpu: set[0]?.index ?? null,
        fits_now: freeNow,
        summary: `${label} needs ${n} GPUs together: ${sizeWords} is more than one ${gb(largest?.total_mb ?? 0)} card holds.${hardware.split_allowed ? '' : ' Moon-Pie runs a replica on one GPU, so this needs a smaller quant or context.'}`,
      };
    }
  }
  const vram = gpus.reduce((sum, gpu) => sum + usable(gpu), 0);
  const ram = hardware.host_ram_available_mb ?? 0;
  // With layers on the CPU: the KV cache and compute buffer of the offloaded layers move too, roughly in proportion.
  if (total <= vram + ram * 0.8 && total > 0) {
    const onGpu = Math.max(0, usableMb - estimate.compute_mb - estimate.extra_mb);
    const fraction = Math.max(0, Math.min(1, onGpu / Math.max(1, estimate.weights_mb + estimate.kv_mb + estimate.recurrent_mb)));
    return {
      ...base,
      verdict: 'needs_cpu_offload',
      gpus_needed: gpus.length > 0 ? 1 : 0,
      gpu: largest?.index ?? null,
      fits_now: null,
      gpu_fraction: Math.round(fraction * 100) / 100,
      summary: `${label} is larger than the GPUs: ${sizeWords}. About ${Math.round(fraction * 100)} % of it would run on one GPU and the rest on the CPU (slow).`,
    };
  }
  return {
    ...base,
    verdict: 'too_big',
    gpus_needed: 0,
    gpu: null,
    fits_now: false,
    summary: `${label} is too big for this server: ${sizeWords}, against ${gb(vram)} of GPU memory and ${gb(ram)} of free host RAM.`,
  };
}

/** `vram_mb` for the registry from an estimate: rounded up to 256 MiB with a 3 % margin. */
export function vramMbFor(estimate: FitEstimate): number {
  return Math.ceil((estimate.total_mb * 1.03) / 256) * 256;
}

/** Largest context per slot (a multiple of 1024, at most `max`) that still fits `usable_mb` with `parallel` slots. */
export function maxContextFor(model: FitModel, usableMb: number, parallel: number, kvType: KvCacheType = 'f16', max = 262_144): number {
  let low = 0;
  let high = Math.floor(max / 1024);
  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2);
    const total = estimateVram(model, { ctx_per_slot: Math.max(256, mid * 1024), parallel, kv_type: kvType }).total_mb;
    if (total <= usableMb) low = mid;
    else high = mid - 1;
  }
  return low * 1024;
}

// ---- helpers shared by the server, the web UI and its mock ------------------------------------------------------

/** The estimator's view of a hardware profile (`GET /api/models/hardware`): draining GPUs left out. */
export function fitHardwareOf(profile: HardwareProfile): FitHardware {
  return {
    gpus: profile.gpus.filter((gpu) => !gpu.draining).map((gpu) => ({ index: gpu.index, total_mb: gpu.vram_total_mb, free_mb: profile.source === 'pool' ? gpu.vram_free_mb : null, name: gpu.name })),
    host_ram_available_mb: profile.host.ram_available_mb,
    reserve_mb: profile.reserve_mb,
    split_allowed: profile.split_allowed,
  };
}

/** The estimator's input from a file size and what is known of its header (an API `GgufMeta`, or more). */
export function fitModelOf(fileBytes: number, meta: Partial<GgufMeta> | null, options: { extraBytes?: number; quant?: string | null } = {}): FitModel {
  const quant = options.quant ? parseQuant(`x-${options.quant}.gguf`) : null;
  return {
    file_bytes: fileBytes,
    extra_bytes: options.extraBytes ?? 0,
    block_count: meta?.block_count ?? null,
    kv_layers: meta?.kv_layers ?? null,
    head_count: meta?.head_count ?? null,
    head_count_kv: meta?.head_count_kv ?? null,
    key_length: meta?.key_length ?? null,
    value_length: meta?.value_length ?? null,
    embedding_length: meta?.embedding_length ?? null,
    vocab_size: meta?.vocab_size ?? null,
    sliding_window: meta?.sliding_window ?? null,
    swa_layers: meta?.swa_layers ?? 0,
    full_attention_interval: meta?.full_attention_interval ?? null,
    ssm_inner_size: meta?.ssm_inner_size ?? null,
    ssm_state_size: meta?.ssm_state_size ?? null,
    ssm_conv_kernel: meta?.ssm_conv_kernel ?? null,
    ssm_group_count: meta?.ssm_group_count ?? null,
    token_embd_bytes: meta?.token_embd_bytes ?? null,
    nextn_predict_layers: meta?.nextn_predict_layers ?? null,
    expert_count: meta?.expert_count ?? null,
    expert_used_count: meta?.expert_used_count ?? null,
    bits: quant?.bits ?? null,
  };
}

/** Estimate and judge against a hardware profile, at the given (or its default) context and slots. */
export function judgeFit(model: FitModel, hardware: HardwareProfile, options: { ctx_per_slot?: number; parallel?: number; ctx_total?: number | null; kv_type?: KvCacheType; label?: string } = {}): FitResult {
  const ctx = options.ctx_per_slot ?? hardware.defaults.ctx_per_slot;
  const parallel = options.parallel ?? hardware.defaults.parallel;
  const estimate = estimateVram(model, { ctx_per_slot: ctx, parallel, ctx_total: options.ctx_total, kv_type: options.kv_type ?? hardware.defaults.kv_type });
  return { ...classifyFit(estimate, fitHardwareOf(hardware), options.label), ctx_per_slot: ctx, parallel };
}

