import { BASE_MODELS, PRETRAIN_PRESETS, estimateVramGb, type Adapter, type BaseModelInfo, type TrainingEstimate, type TrainingMethod } from '@moonpie/shared';

/**
 * Rough planning numbers for a run draft (`POST /v1/training/estimate`): peak VRAM (`estimateVramGb` of the shared
 * contract), optimizer steps from the dataset sizes, and minutes on one V100 from a tokens-per-second table. The worker
 * measures the real numbers; these are for warnings and for choosing settings.
 */

/** Tokens per second of a 1B model with QLoRA on one V100 (fp16, gradient checkpointing). Scaled by size below. */
export const BASE_TOKENS_PER_S = 2500;
/** Vocabulary of the default tokenizer of a model built from scratch (Qwen3's). */
const SCRATCH_VOCAB = 151_936;
/** Usable memory of a 32 GB V100 for one run (CUDA context and allocator slack taken off). */
const DEFAULT_GPU_GB = 31;

const ADAPTER_SPEED: Record<Adapter, number> = { qlora: 1, lora: 1.25, full: 0.55 };
const METHOD_SPEED: Record<TrainingMethod, number> = { sft: 1, cpt: 1.05, dpo: 0.45, orpo: 0.55, simpo: 0.5, kto: 0.55, grpo: 0.12, distill: 0.8, pretrain: 1.1 };

/** The catalogue entry of a Hub repo, if it is one of the suggested bases. */
export function baseInfo(repo: string): BaseModelInfo | null {
  const lower = repo.toLowerCase();
  return BASE_MODELS.find((model) => model.repo.toLowerCase() === lower) ?? null;
}

/** Billions of parameters from a repo name ("Qwen3-4B", "gemma-3-12b-it", "Mixtral-8x7B", "SmolLM2-360M"). */
export function paramsFromName(repo: string): number | null {
  const name = repo.split('/').pop() ?? repo;
  const experts = /(\d+)x(\d+(?:\.\d+)?)b/i.exec(name);
  if (experts) return Number(experts[1]) * Number(experts[2]);
  const billions = /(?:^|[-_.])(\d+(?:\.\d+)?)b(?:$|[-_.])/i.exec(name);
  if (billions) return Number(billions[1]);
  const millions = /(?:^|[-_.])(\d+(?:\.\d+)?)m(?:$|[-_.])/i.exec(name);
  if (millions) return Number(millions[1]) / 1000;
  return null;
}

export interface ScratchShape {
  hidden: number;
  layers: number;
  heads: number;
  kv_heads: number;
  intermediate: number;
  context: number;
}

/** The architecture of a from-scratch model: the preset, with any custom field over it. */
export function scratchShape(pretrain: { preset?: string; hidden?: number; layers?: number; heads?: number; kv_heads?: number; intermediate?: number; context?: number } | undefined): ScratchShape {
  const preset = PRETRAIN_PRESETS[(pretrain?.preset && pretrain.preset in PRETRAIN_PRESETS ? pretrain.preset : 'micro') as keyof typeof PRETRAIN_PRESETS];
  return {
    hidden: pretrain?.hidden ?? preset.hidden,
    layers: pretrain?.layers ?? preset.layers,
    heads: pretrain?.heads ?? preset.heads,
    kv_heads: pretrain?.kv_heads ?? preset.kv_heads,
    intermediate: pretrain?.intermediate ?? preset.intermediate,
    context: pretrain?.context ?? preset.context,
  };
}

/** Parameters (billions) of a Llama-style decoder: attention, MLP and tied-in embeddings plus the output head. */
export function scratchParamsB(shape: ScratchShape, vocab = SCRATCH_VOCAB): number {
  const head = shape.hidden / shape.heads;
  const attention = shape.hidden * shape.hidden * 2 + shape.hidden * head * shape.kv_heads * 2;
  const mlp = 3 * shape.hidden * shape.intermediate;
  const perLayer = attention + mlp + 2 * shape.hidden;
  return (shape.layers * perLayer + 2 * vocab * shape.hidden) / 1e9;
}

export interface EstimateInput {
  method: TrainingMethod;
  adapter: Adapter;
  /** Total parameters (billions); for MoE the total, with `activeB` the active share. */
  paramsB: number;
  activeB?: number;
  moe?: boolean;
  hidden?: number;
  context?: number;
  batchSize: number;
  gradAccum: number;
  maxSeqLen: number;
  epochs: number;
  maxSteps: number;
  evalSplit: number;
  packing: boolean;
  loraR: number;
  numGenerations: number;
  /** Rows and estimated tokens of the training datasets, when known. */
  rows: number | null;
  tokens: number | null;
  /** Usable VRAM of the GPU the run would get, in GB. */
  gpuGb?: number;
}

/** Steps, VRAM, minutes and warnings for a draft. */
export function estimateRun(input: EstimateInput): TrainingEstimate & { tokens_per_s: number | null; rough: true } {
  const warnings: string[] = [];
  const vram = estimateVramGb({ params_b: input.paramsB, adapter: input.adapter, method: input.method, batch_size: input.batchSize, max_seq_len: input.maxSeqLen, lora_r: input.loraR, ...(input.hidden ? { hidden: input.hidden } : {}), num_generations: input.numGenerations });
  const gpuGb = input.gpuGb ?? DEFAULT_GPU_GB;
  const fits = vram <= gpuGb;
  if (!fits) warnings.push(`About ${vram} GB of VRAM is needed; one GPU has about ${gpuGb} GB. Use QLoRA, a smaller batch or shorter sequences.`);
  else if (vram > gpuGb * 0.9) warnings.push(`About ${vram} GB of the GPU's ${gpuGb} GB: tight. Long rows may still run out of memory.`);
  if (input.moe && input.adapter !== 'qlora') warnings.push('Mixture-of-experts models only fit here in 4-bit (QLoRA).');
  if (input.moe) warnings.push('MoE training is tight on a 32 GB V100: keep sequences short and the batch at 1 or 2.');
  if (input.method === 'pretrain' && input.paramsB > 1.2) warnings.push('Building a model from scratch is for small models here (up to about 1B); larger ones need far more data and time than one GPU gives.');
  if (input.context && input.maxSeqLen > input.context) warnings.push(`max_seq_len ${input.maxSeqLen} is longer than the model's context (${input.context}).`);
  if (input.adapter === 'full' && input.paramsB > 3) warnings.push('Full fine-tuning of a model this size will not fit one 32 GB GPU; use LoRA or QLoRA.');
  if (input.method === 'grpo') warnings.push('GRPO spends most of its time generating answers: times are especially rough.');

  // Optimizer steps.
  let steps: number | null = null;
  const perStep = input.batchSize * input.gradAccum;
  const avgRowTokens = input.rows && input.tokens ? input.tokens / input.rows : null;
  if (input.maxSteps > 0) steps = input.maxSteps;
  else if (input.rows !== null && input.rows > 0) {
    const trainRows = input.rows * (1 - input.evalSplit);
    // Packed rows fill whole sequences: the number of sequences is the tokens over the sequence length.
    const sequences = input.packing && input.tokens ? (input.tokens * (1 - input.evalSplit)) / input.maxSeqLen : trainRows;
    steps = Math.max(1, Math.ceil((Math.ceil(sequences / perStep) * input.epochs)));
  }

  // Throughput, scaled by the parameters that compute (MoE: the active ones).
  const computeB = Math.max(0.05, input.moe && input.activeB ? input.activeB * 1.6 : input.paramsB);
  const tokensPerS = Math.round((BASE_TOKENS_PER_S / computeB) * ADAPTER_SPEED[input.adapter] * METHOD_SPEED[input.method]);
  let minutes: number | null = null;
  if (steps !== null) {
    const rowTokens = Math.min(input.maxSeqLen, avgRowTokens ?? input.maxSeqLen * 0.5);
    const tokensPerStep = perStep * (input.packing ? input.maxSeqLen : rowTokens) * (input.method === 'grpo' ? input.numGenerations : 1);
    minutes = Math.max(1, Math.round((steps * tokensPerStep) / tokensPerS / 60));
  }
  warnings.push('Times are rough: measured as about 2500 tokens/s for a 1B model with QLoRA on one V100 and scaled by size and method.');
  return { vram_gb: vram, fits, steps, minutes, warnings, tokens_per_s: tokensPerS, rough: true };
}
