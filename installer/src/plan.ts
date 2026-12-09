import type { GeneratorModel, LlmEntry } from './catalog.js';
import type { Gpu } from './hardware.js';

/**
 * The GPU "homes" proposal. A home is the GPU a model normally lives on; the pool lends idle GPUs to other models
 * and takes them back when the home model has work (docs/GPU-POOL.md). This file is pure: a machine in, a plan out.
 *
 * The rules, in order:
 *  1. The default LLM gets the first GPU it fits on (GPU 0 when it can).
 *  2. Generator groups (3D, image + cutout, sound) each get one of the other GPUs, least loaded first.
 *     With one GPU everything is at home on it and models take turns.
 *  3. Models with an idle time-out (video, avatar, voice) have no home: they borrow and give the card back.
 *  4. Video uses a pair of GPUs when two non-LLM cards are large enough, otherwise one large card.
 *  5. GPUs left without a home are spare: the LLM adds replicas there when many requests wait.
 */

export interface PlanLlm {
  id: string;
  /** VRAM the chosen file needs with one small slot: the fit threshold. */
  min_gpu_vram_mb: number;
  /** Size of the weights on the GPU, in MiB. */
  weights_mb: number;
  /** mmproj, MTP head and other extras, in MiB. */
  extras_mb: number;
  overhead_mb: number;
  vram_per_1k_ctx_mb: number;
  default: boolean;
  /** Cards the llama.cpp build can use (docs/GPU-SUPPORT.md); unset: every card. */
  gpus_allowed?: number[];
}

export interface PlanGenerator {
  id: string;
  group: GeneratorModel['group'];
  vram_mb: number;
  min_gpu_vram_mb: number;
  gpus: 1 | 2;
  borrows: boolean;
  /** Cards the worker's engine can use (CUDA, ROCm, Vulkan; docs/GPU-SUPPORT.md); unset: every card. */
  gpus_allowed?: number[];
}

export interface External {
  id: string;
  gpu: number;
  vram_mb: number;
}

export interface LlmTuning {
  ctx_per_slot: number;
  parallel: number;
  max_replicas: number;
  vram_mb: number;
  /** Why these numbers, in one sentence. */
  why: string;
}

export interface ModelPlacement {
  home: number[];
  eligible: number[];
  fits: boolean;
  /** VRAM to reserve per GPU where it differs from the default. */
  vram_mb_by_gpu: Record<string, number>;
  note: string;
}

export interface Plan {
  gpus: { index: number; name: string; vram_mb: number; homes: string[]; reserved_mb: number; spare: boolean }[];
  llm: Record<string, ModelPlacement & { tuning: LlmTuning | null }>;
  generators: Record<string, ModelPlacement>;
  video: { pairs: [number, number][]; solo_after_s: number } | null;
  warnings: string[];
}

export interface PlanInput {
  gpus: Gpu[];
  ram_mb: number;
  llms: PlanLlm[];
  generators: PlanGenerator[];
  externals?: External[];
  /** Homes chosen by the user: model id -> GPU list. They win over the proposal. */
  overrides?: Record<string, number[]>;
}

const SLACK_MB = 512;
const CTX_CHOICES = [32768, 16384, 8192, 4096] as const;

export function planLlmFrom(entry: LlmEntry, variantId: string, extras: string[]): PlanLlm {
  const variant = entry.variants.find((item) => item.id === variantId) ?? entry.variants[0]!;
  const extrasMb = entry.extras.filter((extra) => extras.includes(extra.id)).reduce((sum, extra) => sum + extra.vram_mb, 0);
  return {
    id: entry.id,
    min_gpu_vram_mb: variant.min_gpu_vram_mb,
    // Split mode: only the always-used parts and some experts go to the GPU; the rest stays in RAM or on the disk.
    weights_mb: entry.llm.split_vram_mb ?? Math.ceil((variant.file.size_bytes / 1048576) * 1.03),
    extras_mb: extrasMb,
    overhead_mb: entry.llm.vram_overhead_mb,
    vram_per_1k_ctx_mb: entry.llm.vram_per_1k_ctx_mb,
    default: entry.llm.default,
  };
}

/** Context size, slot count and replica count for an LLM on a GPU of this size. All estimates; all editable. */
export function tuneLlm(llm: PlanLlm, gpuVramMb: number, eligibleGpus: number, spareGpus: number): LlmTuning {
  const fixed = llm.weights_mb + llm.extras_mb + llm.overhead_mb;
  const room = Math.max(0, gpuVramMb - SLACK_MB - fixed);
  const totalCtx = Math.floor((room / llm.vram_per_1k_ctx_mb) * 1000);
  let ctx: number = CTX_CHOICES[CTX_CHOICES.length - 1]!;
  let parallel = 1;
  const twoSlots = CTX_CHOICES.find((choice) => choice >= 16384 && Math.floor(totalCtx / choice) >= 2);
  const oneSlot = CTX_CHOICES.find((choice) => totalCtx >= choice);
  if (twoSlots) {
    ctx = twoSlots;
    parallel = Math.min(4, Math.floor(totalCtx / twoSlots));
  } else if (oneSlot) {
    ctx = oneSlot;
    parallel = Math.min(4, Math.max(1, Math.floor(totalCtx / oneSlot)));
  }
  const maxReplicas = eligibleGpus <= 1 ? 1 : spareGpus > 0 ? Math.min(1 + spareGpus, 8) : Math.min(eligibleGpus, 3);
  const vram = Math.min(gpuVramMb - 256, fixed + Math.ceil((ctx * parallel * llm.vram_per_1k_ctx_mb) / 1000));
  const why =
    `${Math.round(fixed / 1024)} GB for the weights and overhead leaves about ${Math.round(room / 1024)} GB of a ${Math.round(gpuVramMb / 1024)} GB card for context: ` +
    `${parallel} slot${parallel === 1 ? '' : 's'} of ${ctx} tokens. ` +
    (maxReplicas > 1 ? `Up to ${maxReplicas} copies may run when requests queue (they borrow idle GPUs).` : 'One copy only: no other GPU can hold it.');
  return { ctx_per_slot: ctx, parallel, max_replicas: maxReplicas, vram_mb: Math.max(vram, 0), why };
}

export function proposePlan(input: PlanInput): Plan {
  const gpus = [...input.gpus].sort((a, b) => a.index - b.index);
  const warnings: string[] = [];
  const reserved = new Map<number, number>(gpus.map((gpu) => [gpu.index, 0]));
  const homes = new Map<number, string[]>(gpus.map((gpu) => [gpu.index, []]));
  for (const external of input.externals ?? []) {
    if (!reserved.has(external.gpu)) continue;
    reserved.set(external.gpu, (reserved.get(external.gpu) ?? 0) + external.vram_mb);
    homes.get(external.gpu)?.push(`${external.id} (external)`);
  }
  const usable = (gpu: Gpu): number => gpu.vram_mb - (input.externals ?? []).filter((external) => external.gpu === gpu.index).reduce((sum, external) => sum + external.vram_mb, 0);
  // `allowed`: the cards the model's engine can use at all (an AMD card for a CUDA-only worker is never a candidate).
  const fitsOn = (need: number, gpu: Gpu, allowed?: readonly number[]): boolean => (!allowed || allowed.includes(gpu.index)) && usable(gpu) >= need;
  const place = (id: string, gpu: number, mb: number): void => {
    reserved.set(gpu, (reserved.get(gpu) ?? 0) + mb);
    homes.get(gpu)?.push(id);
  };
  const override = (id: string): number[] | null => {
    const chosen = input.overrides?.[id];
    if (!chosen) return null;
    const valid = chosen.filter((index) => gpus.some((gpu) => gpu.index === index));
    if (valid.length !== chosen.length) warnings.push(`${id}: a chosen home GPU does not exist; ignored`);
    return valid;
  };

  // 1. LLMs. The default model first; any other LLM shares its GPU and is loaded on demand.
  const llm: Plan['llm'] = {};
  const llms = [...input.llms].sort((a, b) => Number(b.default) - Number(a.default));
  const primary = llms[0];
  let llmGpu: number | null = null;
  if (primary) {
    const chosen = override(primary.id);
    const candidate = chosen?.[0] ?? gpus.find((gpu) => fitsOn(primary.min_gpu_vram_mb, gpu, primary.gpus_allowed))?.index ?? null;
    llmGpu = candidate;
    if (candidate !== null) place(primary.id, candidate, primary.min_gpu_vram_mb);
  }

  // 2. Generator groups on the remaining GPUs.
  const others = gpus.filter((gpu) => gpu.index !== llmGpu);
  const generators: Plan['generators'] = {};
  const settled = input.generators.filter((model) => !model.borrows && model.gpus === 1);
  const groupOrder: PlanGenerator['group'][] = ['3d', 'image', 'sound', 'avatar', 'video'];
  const groupGpu = new Map<string, number>();
  for (const group of groupOrder) {
    const members = settled.filter((model) => model.group === group);
    if (members.length === 0) continue;
    const pool = others.length > 0 ? others : gpus;
    const least = (need: number, allowed?: readonly number[]): Gpu | undefined => pool.filter((gpu) => fitsOn(need, gpu, allowed)).sort((a, b) => (reserved.get(a.index) ?? 0) - (reserved.get(b.index) ?? 0) || a.index - b.index)[0];
    // The group's GPU is chosen for its largest member that fits anywhere; a member too large for every card is left out.
    const placeable = members.filter((model) => pool.some((gpu) => fitsOn(model.min_gpu_vram_mb, gpu, model.gpus_allowed)));
    const largest = [...placeable].sort((a, b) => b.min_gpu_vram_mb - a.min_gpu_vram_mb)[0];
    const target = largest ? least(largest.min_gpu_vram_mb, largest.gpus_allowed) : undefined;
    if (target) groupGpu.set(group, target.index);
    for (const model of members) {
      const chosen = override(model.id);
      const own = target && fitsOn(model.min_gpu_vram_mb, target, model.gpus_allowed) ? target : least(model.min_gpu_vram_mb, model.gpus_allowed);
      const home = chosen ?? (own ? [own.index] : []);
      if (home[0] !== undefined) place(model.id, home[0], model.min_gpu_vram_mb);
      generators[model.id] = { home, eligible: [], fits: home.length > 0, vram_mb_by_gpu: {}, note: '' };
    }
  }

  const spare = gpus.filter((gpu) => (homes.get(gpu.index) ?? []).length === 0);

  // Eligible lists: home first, then spare GPUs, then the least loaded others, the LLM's GPU last.
  const eligibleFor = (need: number, home: number[], allowLlmGpu: boolean, allowed?: readonly number[]): number[] => {
    const rest = gpus
      .filter((gpu) => !home.includes(gpu.index) && fitsOn(need, gpu, allowed) && (allowLlmGpu || gpu.index !== llmGpu))
      .sort((a, b) => Number(a.index === llmGpu) - Number(b.index === llmGpu) || (reserved.get(a.index) ?? 0) - (reserved.get(b.index) ?? 0) || a.index - b.index);
    return [...home, ...rest.map((gpu) => gpu.index)];
  };
  const byGpu = (model: PlanGenerator, eligible: number[]): Record<string, number> => {
    const result: Record<string, number> = {};
    for (const index of eligible) {
      const gpu = gpus.find((item) => item.index === index);
      if (!gpu) continue;
      const room = usable(gpu) - SLACK_MB;
      if (room < model.vram_mb) result[String(index)] = Math.max(model.min_gpu_vram_mb - SLACK_MB, room);
    }
    return result;
  };

  for (const model of settled) {
    const placement = generators[model.id]!;
    placement.eligible = eligibleFor(model.min_gpu_vram_mb, placement.home, true, model.gpus_allowed);
    placement.vram_mb_by_gpu = byGpu(model, placement.eligible);
    if (!placement.fits) {
      placement.note = `no GPU has the ${Math.round(model.min_gpu_vram_mb / 1024)} GB it needs`;
      warnings.push(`${model.id}: ${placement.note}; it will be left disabled`);
    } else if (placement.home[0] === llmGpu) {
      placement.note = 'shares the GPU with the LLM: they take turns, each swap costs a model load';
    } else if ((homes.get(placement.home[0]!) ?? []).length > 1) {
      const total = reserved.get(placement.home[0]!) ?? 0;
      const gpu = gpus.find((item) => item.index === placement.home[0]);
      placement.note = gpu && total > gpu.vram_mb ? 'shares its GPU; the models there do not all fit at once and take turns' : 'shares its GPU; everything there fits at once';
    }
  }

  // 3 + 4. Borrowers and the video pair.
  let video: Plan['video'] = null;
  for (const model of input.generators.filter((item) => item.borrows || item.gpus === 2)) {
    const chosen = override(model.id);
    if (model.gpus === 2) {
      const candidates = others.filter((gpu) => fitsOn(model.min_gpu_vram_mb, gpu, model.gpus_allowed));
      const preferred = [
        ...spare.filter((gpu) => candidates.includes(gpu)).map((gpu) => gpu.index),
        ...(['image', '3d', 'sound'] as const).map((group) => groupGpu.get(group)).filter((index): index is number => index !== undefined && candidates.some((gpu) => gpu.index === index)),
        ...candidates.map((gpu) => gpu.index),
      ].filter((index, position, list) => list.indexOf(index) === position);
      const pair = chosen && chosen.length >= 2 ? chosen.slice(0, 2) : preferred.slice(0, 2);
      const soloGpu = (others.length > 0 ? others : gpus).find((gpu) => fitsOn(model.vram_mb, gpu, model.gpus_allowed)) ?? gpus.find((gpu) => fitsOn(model.vram_mb, gpu, model.gpus_allowed));
      if (pair.length === 2) {
        video = { pairs: [[pair[0]!, pair[1]!]], solo_after_s: 180 };
        generators[model.id] = { home: [], eligible: pair, fits: true, vram_mb_by_gpu: byGpu(model, pair), note: `runs on the pair GPU ${pair[0]} + GPU ${pair[1]}; on one of them after a job has waited 3 minutes` };
      } else if (soloGpu) {
        video = { pairs: [], solo_after_s: 0 };
        generators[model.id] = { home: [], eligible: [soloGpu.index], fits: true, vram_mb_by_gpu: {}, note: `runs on GPU ${soloGpu.index} alone (no second card is large enough for a pair)` };
      } else {
        generators[model.id] = { home: [], eligible: [], fits: false, vram_mb_by_gpu: {}, note: `needs two GPUs with ${Math.round(model.min_gpu_vram_mb / 1024)} GB each besides the LLM's, or one with ${Math.round(model.vram_mb / 1024)} GB` };
        warnings.push(`${model.id}: ${generators[model.id]!.note}; it will be left disabled`);
      }
      continue;
    }
    const eligible = chosen ?? eligibleFor(model.min_gpu_vram_mb, [], others.length === 0, model.gpus_allowed);
    // Prefer the 3D and image GPUs, as the manifests do: their jobs are short, so a borrower waits least there.
    const ranked = [...eligible].sort((a, b) => rank(a) - rank(b));
    function rank(index: number): number {
      if (spare.some((gpu) => gpu.index === index)) return 0;
      if (index === groupGpu.get('3d')) return 1;
      if (index === groupGpu.get('image')) return 2;
      return index === llmGpu ? 9 : 3;
    }
    generators[model.id] = {
      home: [],
      eligible: ranked,
      fits: ranked.length > 0,
      vram_mb_by_gpu: byGpu(model, ranked),
      note: ranked.length > 0 ? 'no home: it borrows a GPU while in use and gives it back when idle' : `no GPU has the ${Math.round(model.min_gpu_vram_mb / 1024)} GB it needs`,
    };
    if (ranked.length === 0) warnings.push(`${model.id}: ${generators[model.id]!.note}; it will be left disabled`);
  }

  // 5. LLM placement details and tuning.
  for (const model of llms) {
    const isPrimary = model === primary;
    const chosen = override(model.id);
    const home = chosen ?? (llmGpu !== null && gpus.some((gpu) => gpu.index === llmGpu && fitsOn(model.min_gpu_vram_mb, gpu, model.gpus_allowed)) ? [llmGpu] : []);
    if (!isPrimary && home[0] !== undefined) homes.get(home[0])?.push(model.id);
    const homeGpu = gpus.find((gpu) => gpu.index === home[0]);
    const eligible = eligibleFor(model.min_gpu_vram_mb, home, true, model.gpus_allowed);
    const spareCount = spare.filter((gpu) => fitsOn(model.min_gpu_vram_mb, gpu, model.gpus_allowed)).length;
    if (!homeGpu) {
      const cpu = gpus.length === 0;
      llm[model.id] = { home: [], eligible: [], fits: cpu, vram_mb_by_gpu: {}, note: cpu ? 'no GPU: runs on the CPU (slow)' : 'no GPU is large enough for this file', tuning: cpu ? { ctx_per_slot: 8192, parallel: 1, max_replicas: 1, vram_mb: 0, why: 'CPU only: one slot of 8192 tokens keeps memory use and waiting time bounded.' } : null };
      if (!cpu) warnings.push(`${model.id}: no GPU is large enough for the chosen file; pick a smaller one`);
      continue;
    }
    const tuning = tuneLlm(model, usable(homeGpu), isPrimary ? eligible.length : 1, isPrimary ? spareCount : 0);
    llm[model.id] = {
      home,
      eligible: isPrimary ? eligible : home,
      fits: true,
      vram_mb_by_gpu: {},
      note: isPrimary ? (gpus.length === 1 && input.generators.length > 0 ? 'always loaded; generator jobs swap it out while they run' : 'always loaded') : 'loaded on demand; swaps with the default model on the same GPU',
      tuning,
    };
  }

  if (gpus.length === 0) warnings.push('No GPU was found. Only a CPU-bound LLM (slow) or external model servers can be used.');
  if (gpus.length === 1 && settled.length + input.generators.filter((model) => model.borrows).length > 0 && primary) {
    warnings.push('One GPU: the LLM and the generators take turns. A generator job unloads the LLM, and the next chat request loads it again (tens of seconds each way).');
  }
  for (const model of input.generators) {
    if (model.id === 'video' && input.ram_mb < 66000 && generators[model.id]?.fits) warnings.push('video: needs about 62 GB of free RAM while loaded; this machine has less than 66 GB in total, so it will rarely be allowed to start');
  }

  return {
    gpus: gpus.map((gpu) => ({ index: gpu.index, name: gpu.name, vram_mb: gpu.vram_mb, homes: homes.get(gpu.index) ?? [], reserved_mb: reserved.get(gpu.index) ?? 0, spare: (homes.get(gpu.index) ?? []).length === 0 })),
    llm,
    generators,
    video,
    warnings,
  };
}
