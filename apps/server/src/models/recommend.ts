import type { FitResult, HardwareProfile, HubFlags, Recommendation, RecommendationUse } from '@moonpie/shared';
import { makerOf } from '@moonpie/shared';
import catalogueJson from './catalogue.json' with { type: 'json' };
import { fitFor, fitModelOf } from './meta.js';
import { parseQuant } from './quant.js';
import type { GgufSummary } from './gguf.js';

/** One entry of `catalogue.json`. */
export interface CatalogueEntry {
  repo: string;
  title: string;
  family: string;
  uses: RecommendationUse[];
  blurb: string;
  /** One of the server's default models. */
  current_default: boolean;
  params: number | null;
  /** Architecture numbers for the estimator (from the GGUF header), used until the live header is read. */
  arch: Partial<GgufSummary>;
  /** Sizes of a few variants, used when Hugging Face cannot be reached. */
  fallback_sizes: Record<string, number>;
  /** A repository whose chat template to use when the model's own has no tools. */
  template_repo?: string;
}

export function catalogue(): CatalogueEntry[] {
  return (catalogueJson as unknown as { entries: CatalogueEntry[] }).entries;
}

/** A variant as the ranking sees it. */
export interface RankVariant {
  id: string;
  size: number;
}

/** Live data for one repository (from the hub), when it could be fetched. */
export interface LiveRepo {
  variants: RankVariant[];
  downloads: number | null;
  likes: number | null;
  flags: HubFlags | null;
  /** Base models the hub names for the repository (`cardData.base_model`, `base_model:*` tags). */
  base_models?: string[];
}

const ctxWords = (ctx: number): string => (ctx % 1024 === 0 ? `${ctx / 1024}k` : String(ctx));
const gb = (mb: number): string => `${(mb / 1024).toFixed(1)} GB`;
const gpuWords = (hardware: HardwareProfile): string => {
  const largest = Math.max(0, ...hardware.gpus.map((gpu) => gpu.vram_total_mb));
  return `${Math.round(largest / 1024)} GB`;
};

/** The quality ceiling for a recommendation: above Q8 the extra bits buy nothing worth the VRAM. */
const MAX_BITS = 8.6;

/**
 * Pick, for one model, the best variant that fits one GPU at the default context (the most bits up to Q8), and the
 * best that would need several GPUs when that is better still. Pure: hardware and live data are passed in.
 */
export function pickVariant(entry: CatalogueEntry, variants: readonly RankVariant[], hardware: HardwareProfile): { best: { variant: RankVariant; fit: FitResult } | null; split: { variant: RankVariant; fit: FitResult } | null; smallest: { variant: RankVariant; fit: FitResult } | null } {
  const judged = variants
    .map((variant) => {
      const quant = parseQuant(`x-${variant.id}.gguf`);
      return { variant, quant, fit: fitFor(fitModelOf(variant.size, entry.arch, { quant: quant?.label ?? null }), hardware, { label: variant.id }) };
    })
    .filter((item) => (item.quant?.bits ?? 4.5) <= MAX_BITS || variants.length === 1)
    .sort((a, b) => (b.quant?.rank ?? 0) - (a.quant?.rank ?? 0) || b.variant.size - a.variant.size);
  let best = judged.find((item) => item.fit.verdict === 'fits_one_gpu') ?? null;
  if (!best) {
    // Nothing fits at the default context and slots: what fits one GPU with one slot of 8k (small cards).
    const small = judged.map((item) => ({ ...item, fit: fitFor(fitModelOf(item.variant.size, entry.arch, { quant: item.quant?.label ?? null }), hardware, { label: item.variant.id, ctx_per_slot: Math.min(8192, hardware.defaults.ctx_per_slot), parallel: 1 }) }));
    best = small.find((item) => item.fit.verdict === 'fits_one_gpu') ?? null;
  }
  const split = judged.find((item) => item.fit.verdict === 'fits_split' && (!best || (item.quant?.rank ?? 0) > (parseQuant(`x-${best.variant.id}.gguf`)?.rank ?? 0))) ?? null;
  const smallest = [...judged].sort((a, b) => a.variant.size - b.variant.size)[0] ?? null;
  return { best: best && { variant: best.variant, fit: best.fit }, split: split && { variant: split.variant, fit: split.fit }, smallest: smallest && { variant: smallest.variant, fit: smallest.fit } };
}

const TIER_SCORE = (bits: number): number => Math.min(bits, MAX_BITS) / MAX_BITS;

/**
 * Rank the catalogue for this server. Score: fits one GPU (a must for the top), quality of the best fitting quant,
 * popularity (log of downloads), a match with the wanted use, and the current defaults first among equals.
 */
export function rankRecommendations(entries: readonly CatalogueEntry[], live: ReadonlyMap<string, LiveRepo | null>, hardware: HardwareProfile, use: RecommendationUse | null = null): Recommendation[] {
  const out: Recommendation[] = [];
  for (const entry of entries) {
    if (use && !entry.uses.includes(use)) continue;
    const data = live.get(entry.repo) ?? null;
    const variants = data?.variants.length ? data.variants : Object.entries(entry.fallback_sizes).map(([id, size]) => ({ id, size }));
    const { best, split, smallest } = pickVariant(entry, variants, hardware);
    const chosen = best ?? smallest;
    const bits = chosen ? (parseQuant(`x-${chosen.variant.id}.gguf`)?.bits ?? 4.5) : 0;
    let reason: string;
    if (best) {
      reason = `${best.variant.id} fits one ${gpuWords(hardware)} GPU with ${best.fit.parallel}×${ctxWords(best.fit.ctx_per_slot)} context, ${gb(best.fit.estimate.total_mb)} est.`;
    } else if (smallest?.fit.verdict === 'fits_split') {
      reason = `Even ${smallest.variant.id} needs ${smallest.fit.gpus_needed} GPUs together (${gb(smallest.fit.estimate.total_mb)} est.); Moon-Pie runs a replica on one GPU.`;
    } else if (smallest) {
      reason = `Too big for one GPU: ${smallest.variant.id} needs ${gb(smallest.fit.estimate.total_mb)} est.`;
    } else reason = 'No GGUF variant is known for this repository.';
    const downloads = data?.downloads ?? null;
    const popularity = downloads ? Math.min(1, Math.log10(downloads + 1) / 7) : 0.3;
    const score = (best ? 10 : 0) + TIER_SCORE(bits) * 3 + popularity * 2 + (use && entry.uses[0] === use ? 1 : 0) + (entry.current_default ? 0.5 : 0);
    out.push({
      repo: entry.repo,
      title: entry.title,
      family: entry.family,
      maker: makerOf({ id: entry.repo, family: entry.family, baseModels: data?.base_models ?? [] }),
      uses: entry.uses,
      blurb: entry.blurb,
      current_default: entry.current_default,
      variant: chosen?.variant.id ?? null,
      size: chosen?.variant.size ?? null,
      fit: chosen?.fit ?? null,
      reason,
      split_option: split ? { variant: split.variant.id, gpus: split.fit.gpus_needed, total_mb: split.fit.estimate.total_mb } : null,
      downloads,
      likes: data?.likes ?? null,
      flags: data?.flags ?? {
        vision: entry.uses.includes('vision'),
        tools: entry.template_repo === undefined,
        uncensored: entry.uses.includes('uncensored'),
        coding: entry.uses.includes('coding'),
        reasoning: entry.uses.includes('reasoning'),
        moe: (entry.arch.expert_count ?? 0) > 0,
      },
      live: data !== null,
      score: Math.round(score * 100) / 100,
    });
  }
  return out.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
}
