import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ConfigSchema, ManagedLlmModelSchema, fitModelOf, judgeFit, type HardwareProfile, type ModelDownload } from '@moonpie/shared';
import { defaultDraft, downloadName } from '../../src/pages/models/RepoView';
import { draftToggle, modelVariantSchema } from '../../src/pages/settings/sections/ModelsSection';
import type { SchemaNode } from '../../src/pages/settings/schema';
import { readyToAdd, roleOfFile, type DownloadPlan } from '../../src/pages/models/plans';
import { nextChunk, safeName } from '../../src/pages/models/upload';

const dl = (id: string, filename: string, state: ModelDownload['state'] = 'done', registered: string | null = null): ModelDownload => ({
  id, state, url: `https://huggingface.co/x/y/resolve/main/${filename}`, filename, path: `/m/llm/${filename}`, bytes: 10, total: 10, speed_bps: 0, eta_s: null, resumed_from: 0, queue_position: null,
  expected_sha256: null, sha256: null, registered, error: null, created_at: 1, started_at: 1, finished_at: 2, created_by: 'u', resumable: false, partial_bytes: 0,
});

describe('upload chunks', () => {
  it('plans the next chunk from what the server has', () => {
    expect(nextChunk(0, 100, 64)).toEqual([0, 64]);
    expect(nextChunk(64, 100, 64)).toEqual([64, 100]);
    expect(nextChunk(100, 100, 64)).toBeNull();
    expect(nextChunk(0, 10, 0)).toEqual([0, 1]);
  });
  it('makes a file name the server accepts', () => {
    expect(safeName('Qwen3.8 27B (Q4_K_M).gguf')).toBe('Qwen3.8-27B-Q4_K_M-.gguf');
    expect(safeName('.hidden.GGUF')).toBe('hidden.gguf');
    expect(safeName('модель.gguf')).toBe('model.gguf');
  });
});

describe('download plans', () => {
  it('names projector and draft downloads after the repository', () => {
    expect(downloadName('unsloth/Qwen3.8-27B-GGUF', 'Qwen3.8-27B-Q4_K_M.gguf', 'model')).toBe('Qwen3.8-27B-Q4_K_M.gguf');
    expect(downloadName('unsloth/Qwen3.8-27B-GGUF', 'mmproj-F16.gguf', 'mmproj')).toBe('Qwen3.8-27B-GGUF-mmproj-F16.gguf');
    expect(downloadName('unsloth/Qwen3.8-27B-GGUF', 'MTP/mtp-Qwen3.8-27B-Q4_0.gguf', 'draft')).toBe('Qwen3.8-27B-GGUF-mtp-Qwen3.8-27B-Q4_0.gguf');
    expect(roleOfFile('Qwen3.8-27B-GGUF-mmproj-F16.gguf')).toBe('mmproj');
    expect(roleOfFile('Qwen3.8-27B-GGUF-mtp-Qwen3.8-27B-Q4_0.gguf')).toBe('draft');
    // A drafter known only by its folder keeps a drafter's name in models/llm.
    expect(downloadName('org/Small-GGUF', 'drafter/Small-0.6B-Q8_0.gguf', 'draft')).toBe('Small-GGUF-draft-Small-0.6B-Q8_0.gguf');
    expect(roleOfFile('Small-GGUF-draft-Small-0.6B-Q8_0.gguf')).toBe('draft');
  });

  it('knows every kind of drafter by name', () => {
    for (const name of ['dspark-Inkling-2-Mini-Q8_0.gguf', 'mtp-Qwen3.8-27B-Q4_0.gguf', 'Qwen3.8-27B-DFlash2-Q8_0.gguf', 'mtp-gemma-4-E4B-it-Q8_0.gguf', 'Model-nextn-Q8_0.gguf', 'eagle3-Model.gguf', 'Model-draft-Q8_0.gguf']) {
      expect(roleOfFile(name), name).toBe('draft');
    }
    expect(roleOfFile('Inkling-2-Mini-UD-Q4_K_XL.gguf')).toBe('model');
  });

  it('downloads the drafter by default whenever the repository has one, preferring MTP', () => {
    const drafts = [{ path: 'Qwen3.8-27B-DFlash2-Q8_0.gguf', size: 2 }, { path: 'MTP/mtp-Qwen3.8-27B-Q4_0.gguf', size: 1 }];
    expect(defaultDraft(drafts)).toEqual({ draft: drafts[1], withDraft: true });
    expect(defaultDraft([{ path: 'dspark-Inkling-2-Mini-Q8_0.gguf', size: 1 }]).withDraft).toBe(true);
    expect(defaultDraft([])).toEqual({ draft: undefined, withDraft: false });
  });

  it('switches speculative decoding on a model, or attaches the drafter found beside it', () => {
    const base = { id: 'q', type: 'llama-server', gguf: '/m/q.gguf' } as const;
    const wired = ManagedLlmModelSchema.parse({ ...base, draft: { model: '/m/mtp-q.gguf', spec_type: 'draft-mtp' } });
    const on = draftToggle(wired, null)!;
    expect(on).toMatchObject({ on: true, attached: true, spec: 'draft-mtp' });
    expect(on.patch(false)).toEqual({ draft_enabled: false });
    const off = ManagedLlmModelSchema.parse({ ...base, draft: { enabled: false, model: '/m/mtp-q.gguf', spec_type: 'draft-mtp' } });
    expect(draftToggle(off, null)).toMatchObject({ on: false, attached: true });
    const bare = ManagedLlmModelSchema.parse(base);
    expect(draftToggle(bare, null)).toBeNull();
    const found = draftToggle(bare, { path: '/m/drafter/dspark-q.gguf', spec_type: 'draft-dspark', size: 5 })!;
    expect(found).toMatchObject({ on: false, attached: false, spec: 'draft-dspark', size: 5 });
    expect(found.patch(true)).toEqual({ draft: 'auto' });
    expect(draftToggle({ id: 'x', type: 'external', url: 'http://h', slots: 1, label: '', aliases: [], enabled: true, embeddings: false, ctx_per_slot: 4096, priority: 0, vram_mb: 0 }, null)).toBeNull();
  });

  it('is ready when every part and companion is in; single files without a plan too; registered ones never', () => {
    const plan: DownloadPlan = { repo: 'a/b', variant: 'BF16', label: 'B BF16', model: ['p1', 'p2'], mmproj: 'mm', draft: null, created_at: 1 };
    const waiting = readyToAdd([dl('p1', 'B-BF16-00001-of-00002.gguf'), dl('p2', 'B-BF16-00002-of-00002.gguf', 'downloading'), dl('mm', 'b-mmproj-F16.gguf')], [plan], new Set());
    expect(waiting).toHaveLength(1);
    expect(waiting[0]?.complete).toBe(false);
    const ready = readyToAdd([dl('p1', 'B-BF16-00001-of-00002.gguf'), dl('p2', 'B-BF16-00002-of-00002.gguf'), dl('mm', 'b-mmproj-F16.gguf')], [plan], new Set());
    expect(ready[0]).toMatchObject({ complete: true, mmproj: '/m/llm/b-mmproj-F16.gguf', draft: null });
    const loose = readyToAdd([dl('x', 'Other-Q4_K_M.gguf'), dl('y', 'Other-Q4_K_M-00002-of-00002.gguf'), dl('z', 'x-mmproj-F16.gguf'), dl('r', 'Done.gguf', 'done', 'done-id')], [], new Set());
    expect(loose.map((i) => i.download.id)).toEqual(['x']);
    expect(readyToAdd([dl('x', 'Other-Q4_K_M.gguf')], [], new Set(['/m/llm/Other-Q4_K_M.gguf']))).toHaveLength(0);
  });
});

describe('the shared fit estimator in the browser', () => {
  it('judges a repo variant again at another context', () => {
    const hw: HardwareProfile = {
      source: 'pool', gpus: [{ index: 0, name: 'V100', vram_total_mb: 32768, vram_free_mb: 32768, draining: false, residents: [] }], gpu_count: 1, summary: '1 × 32 GB',
      host: { ram_total_mb: 1e5, ram_available_mb: 9e4, ram_reserve_mb: 4096 }, disk: { models_dir: '/m', free_bytes: 1e12, total_bytes: 2e12, reserve_bytes: 0 }, split_allowed: false, split_note: '',
      defaults: { ctx_per_slot: 32768, parallel: 4, kv_type: 'f16' }, reserve_mb: 512,
    };
    const meta = { block_count: 64, kv_layers: 16, head_count: 24, head_count_kv: 4, key_length: 256, value_length: 256, embedding_length: 5120, vocab_size: 248320 };
    const at32k = judgeFit(fitModelOf(25.3e9, meta, { quant: 'UD-Q6_K_XL' }), hw);
    const at8k = judgeFit(fitModelOf(25.3e9, meta, { quant: 'UD-Q6_K_XL' }), hw, { ctx_per_slot: 8192 });
    expect(at32k.verdict).not.toBe('fits_one_gpu');
    expect(at8k.verdict).toBe('fits_one_gpu');
    expect(at8k.estimate.kv_mb).toBe(at32k.estimate.kv_mb / 4);
  });
});

describe('model dialog schema', () => {
  it('finds each kind of model in the schema the server serves (a oneOf), so Edit and Add show their form', () => {
    const schema = z.toJSONSchema(ConfigSchema, { io: 'input', unrepresentable: 'any' }) as unknown as SchemaNode;
    for (const kind of ['llama-server', 'external', 'lora'] as const) {
      const variant = modelVariantSchema(schema, kind);
      expect(variant?.properties?.['type']?.const, kind).toBe(kind);
      expect(variant?.properties?.['id'], kind).toBeDefined();
    }
    expect(modelVariantSchema(undefined, 'llama-server')).toBeUndefined();
  });
});
