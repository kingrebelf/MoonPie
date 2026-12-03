import { describe, expect, it } from 'vitest';
import type { HardwareProfile } from '@moonpie/shared';
import { classifyFit, estimateVram, maxContextFor, vramMbFor, type FitModel } from '../../src/models/fit.js';
import { fitFor } from '../../src/models/meta.js';
import { catalogue, pickVariant, rankRecommendations } from '../../src/models/recommend.js';

/** Qwen3.8-27B as its GGUF header and tensor list say (the file used in production on this machine). */
const QWEN38: Omit<FitModel, 'file_bytes'> = {
  block_count: 64, kv_layers: 16, head_count: 24, head_count_kv: 4, key_length: 256, value_length: 256, embedding_length: 5120, vocab_size: 248320,
  full_attention_interval: 4, ssm_inner_size: 6144, ssm_state_size: 128, ssm_conv_kernel: 4, ssm_group_count: 16, token_embd_bytes: 715_161_600, bits: 4.89,
};
const V100 = { gpus: [0, 1, 2, 3].map((index) => ({ index, total_mb: 32768, free_mb: 32768 })), host_ram_available_mb: 200_000, reserve_mb: 512 };

export function hardware(gpus: number[] = [32768, 32768, 32768, 32768], free?: number[]): HardwareProfile {
  return {
    source: 'config',
    gpus: gpus.map((mb, index) => ({ index, name: `GPU ${index}`, vram_total_mb: mb, vram_free_mb: free?.[index] ?? mb, draining: false, residents: [] })),
    gpu_count: gpus.length,
    summary: `${gpus.length} × ${Math.round((gpus[0] ?? 0) / 1024)} GB`,
    host: { ram_total_mb: 256_000, ram_available_mb: 200_000, ram_reserve_mb: 4096 },
    disk: { models_dir: '/x', free_bytes: 1e12, total_bytes: 2e12, reserve_bytes: 4 << 30 },
    split_allowed: false,
    split_note: '',
    defaults: { ctx_per_slot: 32768, parallel: 4, kv_type: 'f16' },
    reserve_mb: 512,
  };
}

describe('fit estimator', () => {
  it('matches the measured Qwen3.8-27B Q4_K_M on a V100 (4 slots x 32768): within 2 %', () => {
    const estimate = estimateVram({ ...QWEN38, file_bytes: 18_973_870_432 }, { ctx_per_slot: 32768, parallel: 4 });
    expect(estimate.kv_mb).toBe(8192);
    expect(estimate.ctx_tokens).toBe(131072);
    expect(estimate.exact).toBe(true);
    const measured = 27_000;
    expect(Math.abs(estimate.total_mb - measured) / measured).toBeLessThan(0.02);
    // The parts, as documented in fit.ts.
    expect(estimate.weights_mb).toBe(17_413);
    expect(estimate.recurrent_mb).toBeGreaterThan(550);
    expect(estimate.recurrent_mb).toBeLessThan(650);
    expect(estimate.compute_mb).toBeGreaterThan(700);
    expect(estimate.compute_mb).toBeLessThan(900);
  });

  it('puts the OBLITERATED Q4_K_M (16.8 GB) in the same class, a little lower', () => {
    const big = estimateVram({ ...QWEN38, file_bytes: 18_973_870_432 }, { ctx_per_slot: 32768, parallel: 4 });
    const obliterated = estimateVram({ ...QWEN38, file_bytes: 16_810_705_952, token_embd_bytes: null }, { ctx_per_slot: 32768, parallel: 4 });
    expect(obliterated.total_mb).toBeLessThan(big.total_mb);
    expect(obliterated.total_mb).toBeGreaterThan(24_000);
    expect(obliterated.total_mb).toBeLessThan(27_500);
    expect(classifyFit(obliterated, V100).verdict).toBe('fits_one_gpu');
  });

  it('shrinks the KV cache with q8_0 and q4_0', () => {
    const f16 = estimateVram({ ...QWEN38, file_bytes: 18e9 }, { ctx_per_slot: 32768, parallel: 4, kv_type: 'f16' });
    const q8 = estimateVram({ ...QWEN38, file_bytes: 18e9 }, { ctx_per_slot: 32768, parallel: 4, kv_type: 'q8_0' });
    const q4 = estimateVram({ ...QWEN38, file_bytes: 18e9 }, { ctx_per_slot: 32768, parallel: 4, kv_type: 'q4_0' });
    expect(q8.kv_mb).toBe(Math.round(8192 * (34 / 32) / 2));
    expect(q4.kv_mb).toBe(Math.round(8192 * (18 / 32) / 2));
    expect(q4.total_mb).toBeLessThan(q8.total_mb);
  });

  it('caps sliding-window layers at the window', () => {
    const base = { file_bytes: 8e9, block_count: 12, kv_layers: 12, head_count: 8, head_count_kv: 4, key_length: 128, value_length: 128, embedding_length: 2048, vocab_size: 32000 };
    const plain = estimateVram(base, { ctx_per_slot: 32768, parallel: 1 });
    const swa = estimateVram({ ...base, sliding_window: 1024, swa_layers: 10 }, { ctx_per_slot: 32768, parallel: 1 });
    expect(swa.kv_mb).toBeLessThan(plain.kv_mb / 3);
  });

  it('guesses (and says so) without architecture numbers', () => {
    const estimate = estimateVram({ file_bytes: 18e9 }, { ctx_per_slot: 32768, parallel: 4 });
    expect(estimate.exact).toBe(false);
    expect(estimate.assumptions.length).toBeGreaterThan(0);
    expect(estimate.kv_mb).toBeGreaterThan(0);
  });

  it('classifies: one GPU, several, CPU offload, too big', () => {
    const at = (total: number) => ({ ...estimateVram({ file_bytes: 1e9 }, { ctx_per_slot: 4096, parallel: 1 }), total_mb: total, weights_mb: total - 1500, kv_mb: 1000, recurrent_mb: 0, compute_mb: 500, extra_mb: 0 });
    expect(classifyFit(at(20_000), V100)).toMatchObject({ verdict: 'fits_one_gpu', gpus_needed: 1, fits_now: true });
    const busy = { ...V100, gpus: V100.gpus.map((g) => ({ ...g, free_mb: 4000 })) };
    expect(classifyFit(at(20_000), busy)).toMatchObject({ verdict: 'fits_one_gpu', fits_now: false });
    expect(classifyFit(at(50_000), V100)).toMatchObject({ verdict: 'fits_split', gpus_needed: 2 });
    expect(classifyFit(at(100_000), V100)).toMatchObject({ verdict: 'fits_split', gpus_needed: 4 });
    const cpu = classifyFit(at(200_000), V100);
    expect(cpu.verdict).toBe('needs_cpu_offload');
    expect(cpu.gpu_fraction).toBeGreaterThan(0);
    expect(cpu.gpu_fraction).toBeLessThan(1);
    expect(classifyFit(at(500_000), V100).verdict).toBe('too_big');
    expect(classifyFit(at(500), { gpus: [], host_ram_available_mb: 8000 }).verdict).toBe('needs_cpu_offload');
    expect(classifyFit(at(20_000), V100).summary).toMatch(/fits one 32\.0 GB GPU/);
  });

  it('rounds vram_mb up with a margin, and finds the largest context that fits', () => {
    const estimate = estimateVram({ ...QWEN38, file_bytes: 18_973_870_432 }, { ctx_per_slot: 32768, parallel: 4 });
    const vram = vramMbFor(estimate);
    expect(vram % 256).toBe(0);
    expect(vram).toBeGreaterThan(estimate.total_mb);
    const ctx = maxContextFor({ ...QWEN38, file_bytes: 18_973_870_432 }, 32768 - 512, 4);
    expect(ctx).toBeGreaterThanOrEqual(32768);
    expect(estimateVram({ ...QWEN38, file_bytes: 18_973_870_432 }, { ctx_per_slot: ctx, parallel: 4 }).total_mb).toBeLessThanOrEqual(32768 - 512);
    expect(estimateVram({ ...QWEN38, file_bytes: 18_973_870_432 }, { ctx_per_slot: ctx + 1024, parallel: 4 }).total_mb).toBeGreaterThan(32768 - 512);
  });

  it('fitFor uses the hardware defaults', () => {
    const result = fitFor({ ...QWEN38, file_bytes: 18_973_870_432 }, hardware());
    expect(result).toMatchObject({ verdict: 'fits_one_gpu', ctx_per_slot: 32768, parallel: 4 });
  });
});

describe('recommendations', () => {
  it('the catalogue has the two defaults and every entry is complete', () => {
    const entries = catalogue();
    expect(entries.filter((e) => e.current_default).map((e) => e.repo).sort()).toEqual(['OBLITERATUS/Qwen3.8-27B-OBLITERATED', 'unsloth/Qwen3.8-27B-GGUF']);
    for (const entry of entries) {
      expect(entry.repo).toMatch(/^[\w.-]+\/[\w.-]+$/);
      expect(entry.uses.length).toBeGreaterThan(0);
      expect(Object.keys(entry.fallback_sizes).length).toBeGreaterThan(0);
      expect(entry.arch.block_count).toBeGreaterThan(0);
    }
    expect(new Set(entries.flatMap((e) => e.uses))).toEqual(new Set(['general', 'coding', 'uncensored', 'vision', 'small', 'reasoning']));
  });

  it('picks the most bits that fit one 32 GB GPU at 4 x 32k (Q5_K_XL for the 27B), and a split option above it', () => {
    const entry = catalogue().find((e) => e.repo === 'unsloth/Qwen3.8-27B-GGUF')!;
    const variants = [{ id: 'Q8_0', size: 29.05e9 }, { id: 'UD-Q6_K_XL', size: 25.3e9 }, { id: 'UD-Q5_K_XL', size: 20.98e9 }, { id: 'UD-Q4_K_XL', size: 17.66e9 }, { id: 'BF16', size: 54.66e9 }];
    const { best, split } = pickVariant(entry, variants, hardware());
    expect(best?.variant.id).toBe('UD-Q5_K_XL');
    expect(best?.fit.verdict).toBe('fits_one_gpu');
    expect(split?.variant.id).toBe('Q8_0');
    expect(split?.fit.gpus_needed).toBe(2);
    // On 48 GB cards the Q8_0 fits one.
    expect(pickVariant(entry, variants, hardware([49152, 49152])).best?.variant.id).toBe('Q8_0');
  });

  it('ranks what fits first and explains why; filters by use; works without live data', () => {
    const items = rankRecommendations(catalogue(), new Map(), hardware());
    expect(items.length).toBe(catalogue().length);
    const fitting = items.filter((i) => i.fit?.verdict === 'fits_one_gpu');
    const firstNot = items.findIndex((i) => i.fit?.verdict !== 'fits_one_gpu');
    if (firstNot >= 0) expect(firstNot).toBeGreaterThanOrEqual(fitting.length);
    const qwen = items.find((i) => i.repo === 'unsloth/Qwen3.8-27B-GGUF')!;
    expect(qwen.reason).toMatch(/fits one 32 GB GPU with 4×32k context, \d+\.\d GB est\./);
    expect(qwen.live).toBe(false);
    const big = items.find((i) => i.repo === 'ggml-org/gpt-oss-120b-GGUF')!;
    expect(big.fit?.verdict).not.toBe('fits_one_gpu');
    const uncensored = rankRecommendations(catalogue(), new Map(), hardware(), 'uncensored');
    expect(uncensored.every((i) => i.uses.includes('uncensored'))).toBe(true);
    expect(uncensored.map((i) => i.repo)).toContain('OBLITERATUS/Qwen3.8-27B-OBLITERATED');
  });

  it('a small GPU changes the picks: smaller models, and a smaller context when the default does not fit', () => {
    const items = rankRecommendations(catalogue(), new Map(), hardware([8192]));
    const top = items[0]!;
    expect(top.fit?.verdict).toBe('fits_one_gpu');
    expect(top.size ?? Infinity).toBeLessThan(8e9);
    // 4 x 32k of KV alone is more than 8 GB for these models: the pick is at one slot of 8k, and says so.
    expect(top.fit?.parallel).toBe(1);
    expect(top.reason).toMatch(/1×8k context/);
    const qwen = items.find((i) => i.repo === 'unsloth/Qwen3.8-27B-GGUF')!;
    expect(qwen.fit?.verdict).not.toBe('fits_one_gpu');
  });

  it('live data wins over the fallback sizes', () => {
    const live = new Map([['unsloth/Qwen3.8-27B-GGUF', { variants: [{ id: 'Q4_K_M', size: 16.5e9 }], downloads: 1_000_000, likes: 10, flags: null }]]);
    const qwen = rankRecommendations(catalogue(), live, hardware()).find((i) => i.repo === 'unsloth/Qwen3.8-27B-GGUF')!;
    expect(qwen).toMatchObject({ variant: 'Q4_K_M', live: true, downloads: 1_000_000 });
  });
});
