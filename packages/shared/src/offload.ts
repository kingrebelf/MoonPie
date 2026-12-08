import { z } from 'zod';

/**
 * Split mode for mixture-of-experts models (docs/OFFLOAD.md): the parts every token uses go to the GPU, and the experts
 * (most of the file, but only a few of them run per token) go where they fit best: the GPU while there is room, then
 * host RAM, then straight off the disk.
 *
 *   GPU   attention, norms, shared experts, the output head, the KV cache and compute buffers (always), then the
 *         experts of the last layers while the model's VRAM budget (`vram_mb`) lasts, and an expert cache
 *         (`--moe-cache-mib`) that keeps the experts in use right now on the card.
 *   RAM   the experts of the first `--n-cpu-moe` layers, read into memory when free RAM holds them (`--load-mode none`).
 *   disk  the same experts memory-mapped from the file (`--load-mode mmap`) when RAM is short: the kernel pages them in
 *         from the SSD and keeps what it can. Per-layer embedding tables (Qwen 4's n-gram "engram") always stay on the
 *         disk and are read a row at a time (`--lazy-mode on`, `-ot per_layer_token_embd=CPU`).
 *
 * Pure functions, no I/O: the server measures the file and the free RAM and calls `planOffload` at each load.
 */
export const OFFLOAD_PLACEMENTS = ['auto', 'ram', 'disk'] as const;
export type OffloadPlacement = (typeof OFFLOAD_PLACEMENTS)[number];

export const OffloadSchema = z.object({
  /** Off: the model loads the usual way (every layer on the GPU with `gpu_layers`). */
  enabled: z.boolean().default(true).describe('Use split mode. Off: the model loads the usual way, every layer on the GPU.'),
  /** Layers whose experts stay off the GPU (`--n-cpu-moe`). `auto`: as few as fit in `vram_mb`. */
  cpu_moe_layers: z.union([z.literal('auto'), z.number().int().min(0)]).default('auto').describe('Layers whose experts stay off the GPU (`--n-cpu-moe`). `auto`: as few as fit in the model\'s `vram_mb`.'),
  /** VRAM for the expert cache (`--moe-cache-mib`). `auto`: half of the VRAM left after the always-on parts, at most 8 GiB. */
  expert_cache_mb: z.union([z.literal('auto'), z.number().int().min(0)]).default('auto').describe('VRAM for the cache of experts in use (`--moe-cache-mib`). `auto`: half the VRAM left after the always-on parts, at most 8192. 0 = no cache.'),
  /** Where the experts that are off the GPU live. `auto`: RAM when free RAM holds them, else the disk. */
  placement: z.enum(OFFLOAD_PLACEMENTS).default('auto').describe('Where the experts that are off the GPU live: `ram` (read into memory, fastest), `disk` (memory-mapped from the SSD; for when RAM is short), or `auto` (RAM when it fits, else disk).'),
  /** RAM to leave free for everything else when `placement` is `auto`. */
  ram_floor_mb: z.number().int().min(0).default(8192).describe('RAM to leave free for everything else when choosing `ram` under `auto`.'),
  /** Keep per-layer embedding tables (Qwen 4's engram) on the disk, read row by row. */
  lazy_tables: z.boolean().default(true).describe('Keep per-layer embedding tables (Qwen 4\'s n-gram "engram") on the disk and read only the rows each token needs (`--lazy-mode on`).'),
});
export type OffloadConfig = z.infer<typeof OffloadSchema>;

/** Where a GGUF's bytes go, measured from its tensor list (all split parts). */
export interface MoeLayout {
  /** Expert bytes of each layer that has experts, by layer index (`blk.N.ffn_*_exps`). */
  expert_bytes_by_layer: Record<number, number>;
  /** Every other tensor llama-server puts on the GPU with `-ngl 999` (attention, norms, shared experts, output). */
  dense_bytes: number;
  /** The input embedding: llama.cpp keeps it in host RAM. */
  token_embd_bytes: number;
  /** Per-layer embedding tables (`per_layer_token_embd`): on the disk with `lazy_tables`. */
  table_bytes: number;
}

export interface OffloadInput {
  layout: MoeLayout;
  config: OffloadConfig;
  /** The model's VRAM budget on its GPU (`vram_mb`); 0 = unknown. */
  vram_budget_mb: number;
  /** KV cache, recurrent state, compute buffers, mmproj and draft: the VRAM the model needs besides its weights. */
  runtime_mb: number;
  /** Free host RAM right now (MemAvailable), null when unknown. */
  ram_available_mb: number | null;
}

export interface OffloadPlan {
  /** Every expert fits on the GPU: no flags, the usual load. */
  all_on_gpu: boolean;
  /** `--n-cpu-moe`: the first N layers keep their experts off the GPU. */
  cpu_moe_layers: number;
  /** Layers that have experts. */
  moe_layers: number;
  expert_cache_mb: number;
  placement: 'ram' | 'disk';
  lazy_tables: boolean;
  /** Estimated VRAM of the plan (weights on the GPU + cache + runtime). */
  vram_mb: number;
  /** Expert weights off the GPU (in RAM or read from the disk). */
  off_gpu_mb: number;
  /** Host RAM the plan holds for itself: the experts with `ram`, the input embedding either way. */
  host_ram_mb: number;
  /** Why each choice was made, for the load log and the settings page. */
  notes: string[];
}

const MIB = 1024 * 1024;
/** VRAM kept back from the budget for allocator slack and the estimate's error. */
const MARGIN_MB = 512;
const AUTO_CACHE_CAP_MB = 8192;

export function planOffload(input: OffloadInput): OffloadPlan {
  const { layout, config } = input;
  const notes: string[] = [];
  const layers = Object.keys(layout.expert_bytes_by_layer).map(Number).sort((a, b) => a - b);
  const expertMb = (index: number): number => (layout.expert_bytes_by_layer[index] ?? 0) / MIB;
  const allExpertsMb = layers.reduce((sum, index) => sum + expertMb(index), 0);
  const denseMb = layout.dense_bytes / MIB;
  const lazy = config.lazy_tables && layout.table_bytes > 0;
  // Without lazy tables the per-layer embeddings are weights like the rest: on the GPU with -ngl 999.
  const fixedMb = denseMb + (lazy ? 0 : layout.table_bytes / MIB) + input.runtime_mb;
  const budget = input.vram_budget_mb;
  const spare = budget > 0 ? budget - MARGIN_MB - fixedMb : 0;
  if (budget <= 0) notes.push('the model has no vram_mb: every expert stays off the GPU, with no expert cache');
  else if (spare < 0) notes.push(`vram_mb ${budget} is below the parts that must be on the GPU (about ${Math.ceil(fixedMb + MARGIN_MB)} MiB): the load may fail`);

  let cpuLayers: number;
  let cache = 0;
  if (config.cpu_moe_layers !== 'auto') {
    cpuLayers = Math.min(config.cpu_moe_layers, layers.length);
    notes.push(`cpu_moe_layers is set to ${config.cpu_moe_layers}`);
  } else if (budget > 0 && allExpertsMb <= spare) {
    cpuLayers = 0;
    notes.push('every expert fits in vram_mb: the whole model is on the GPU');
  } else {
    // n-cpu-moe keeps the experts of the FIRST N layers off the GPU, so the GPU holds the last ones.
    cache = config.expert_cache_mb === 'auto' ? autoCache(spare) : config.expert_cache_mb;
    let room = Math.max(0, spare - cache);
    let onGpu = 0;
    for (let i = layers.length - 1; i >= 0; i -= 1) {
      const need = expertMb(layers[i]!);
      if (need > room) break;
      room -= need;
      onGpu += 1;
    }
    cpuLayers = layers.length - onGpu;
  }
  const offGpuMb = layers.slice(0, cpuLayers).reduce((sum, index) => sum + expertMb(index), 0);
  const onGpuMb = allExpertsMb - offGpuMb;
  if (cpuLayers === 0) cache = 0;
  else if (config.cpu_moe_layers !== 'auto') cache = config.expert_cache_mb === 'auto' ? autoCache(spare - onGpuMb) : config.expert_cache_mb;
  let placement: 'ram' | 'disk';
  if (config.placement !== 'auto') {
    placement = config.placement;
    notes.push(`placement is set to ${config.placement}`);
  } else if (offGpuMb === 0) {
    placement = 'ram';
  } else if (input.ram_available_mb === null) {
    placement = 'disk';
    notes.push('free RAM is unknown: the experts are read from the disk');
  } else if (input.ram_available_mb - config.ram_floor_mb >= offGpuMb) {
    placement = 'ram';
    notes.push(`${Math.round(offGpuMb)} MiB of experts go to RAM (${Math.round(input.ram_available_mb)} MiB free, ${config.ram_floor_mb} kept back)`);
  } else {
    placement = 'disk';
    notes.push(`${Math.round(offGpuMb)} MiB of experts do not fit in free RAM (${Math.round(input.ram_available_mb)} MiB free, ${config.ram_floor_mb} kept back): they are read from the disk`);
  }
  if (cpuLayers > 0) notes.push(`${cpuLayers} of ${layers.length} layers keep their experts off the GPU; expert cache ${cache} MiB`);
  if (lazy) notes.push(`${Math.round(layout.table_bytes / MIB)} MiB of per-layer tables stay on the disk (read row by row)`);
  const tokenEmbdMb = layout.token_embd_bytes / MIB;
  return {
    all_on_gpu: cpuLayers === 0 && !lazy,
    cpu_moe_layers: cpuLayers,
    moe_layers: layers.length,
    expert_cache_mb: cache,
    placement,
    lazy_tables: lazy,
    vram_mb: Math.ceil(fixedMb + onGpuMb + cache),
    off_gpu_mb: Math.ceil(offGpuMb),
    host_ram_mb: Math.ceil(tokenEmbdMb + (placement === 'ram' ? offGpuMb : 0)),
    notes,
  };
}

/** Half the spare VRAM, at most 8 GiB, in steps of 256 MiB; none below 512 MiB. */
function autoCache(spareMb: number): number {
  const half = Math.min(AUTO_CACHE_CAP_MB, Math.max(0, spareMb) / 2);
  const stepped = Math.floor(half / 256) * 256;
  return stepped >= 512 ? stepped : 0;
}

/** Flags a plan adds to llama-server. Flags the owner already put in `extra_args` are left to them. */
export function offloadArgs(plan: OffloadPlan, extraArgs: readonly string[] = []): string[] {
  if (plan.all_on_gpu) return [];
  const named = (...flags: string[]): boolean => extraArgs.some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
  const out: string[] = [];
  if (plan.cpu_moe_layers > 0 && !named('--n-cpu-moe', '-ncmoe', '--cpu-moe', '-cmoe')) {
    if (plan.cpu_moe_layers >= plan.moe_layers) out.push('--cpu-moe');
    else out.push('--n-cpu-moe', String(plan.cpu_moe_layers));
  }
  if (plan.cpu_moe_layers > 0 && plan.expert_cache_mb > 0 && !named('--moe-cache-mib')) out.push('--moe-cache-mib', String(plan.expert_cache_mb));
  if (plan.cpu_moe_layers > 0 && !named('--load-mode', '-lm')) out.push('--load-mode', plan.placement === 'ram' ? 'none' : 'mmap');
  if (plan.lazy_tables) {
    if (!named('--lazy-mode', '-lzm')) out.push('--lazy-mode', 'on');
    if (!extraArgs.some((arg) => arg.includes('per_layer_token_embd'))) out.push('-ot', 'per_layer_token_embd=CPU');
  }
  return out;
}

/** Which part of a model a tensor name belongs to. */
export function tensorRole(name: string): { role: 'expert'; layer: number } | { role: 'token_embd' | 'table' | 'dense' } {
  const expert = /^blk\.(\d+)\.ffn_(up|down|gate|gate_up)_(ch|)exps\b/.exec(name);
  if (expert) return { role: 'expert', layer: Number(expert[1]) };
  if (name.startsWith('per_layer_token_embd')) return { role: 'table' };
  if (name === 'token_embd.weight') return { role: 'token_embd' };
  return { role: 'dense' };
}

/** Sum tensor sizes into a layout. */
export function moeLayoutOf(tensors: Iterable<{ name: string; bytes: number }>): MoeLayout {
  const layout: MoeLayout = { expert_bytes_by_layer: {}, dense_bytes: 0, token_embd_bytes: 0, table_bytes: 0 };
  for (const tensor of tensors) {
    const role = tensorRole(tensor.name);
    if (role.role === 'expert') layout.expert_bytes_by_layer[role.layer] = (layout.expert_bytes_by_layer[role.layer] ?? 0) + tensor.bytes;
    else if (role.role === 'table') layout.table_bytes += tensor.bytes;
    else if (role.role === 'token_embd') layout.token_embd_bytes += tensor.bytes;
    else layout.dense_bytes += tensor.bytes;
  }
  return layout;
}
