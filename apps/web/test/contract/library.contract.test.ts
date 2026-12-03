/**
 * Contract of the model library mock routes: every answer parses against the zod schema the real server answers
 * with (`packages/shared/src/library.ts`, strict objects), and the flows behave like the server's.
 */
import { describe, expect, it } from 'vitest';
import {
  FitResultSchema, HardwareProfileSchema, HubRepoSchema, HubSearchResponseSchema, LocalBrowseSchema, LocalScanSchema, ModelLibrarySchema, ModelTestSchema, ModelUploadListSchema,
  ModelUploadSchema, MoonPieErrorSchema, RecommendedResponseSchema, RegisterModelResponseSchema,
} from '@moonpie/shared';
import { routeNeed } from '../../src/api/mock';
import { conforms, harness } from './harness';

describe('model library', () => {
  it('hardware, fit and the installed list', async () => {
    const h = harness();
    const hw = conforms(HardwareProfileSchema, await h.json('/api/models/hardware'), 'GET /api/models/hardware');
    expect(hw).toMatchObject({ gpu_count: 4, summary: '4 × 32 GB', split_allowed: false });
    conforms(FitResultSchema, await h.json('/api/models/fit', { body: { file_bytes: 18e9, quant: 'Q4_K_M' } }), 'POST /api/models/fit');
    conforms(MoonPieErrorSchema, await h.json('/api/models/fit', { body: { file_bytes: 0 }, status: 400 }), 'bad fit');
    const lib = conforms(ModelLibrarySchema, await h.json('/api/models/library'), 'GET /api/models/library');
    expect(lib.llm.length).toBeGreaterThan(0);
    expect(lib.generators.length).toBeGreaterThan(0);
    expect(lib.llm.find((m) => m.model.id === 'qwen3.8-27b-uncensored')?.template_warning).toMatch(/no tools/);
  });

  it('hub search, recommendations and a repository', async () => {
    const h = harness();
    const search = conforms(HubSearchResponseSchema, await h.json('/api/models/hub/search?q=qwen&sort=downloads&filter=gguf'), 'search');
    expect(search.results.map((r) => r.id)).toContain('unsloth/Qwen3.8-27B-GGUF');
    conforms(MoonPieErrorSchema, await h.json('/api/models/hub/search?sort=nope', { status: 400 }), 'bad sort');
    const rec = conforms(RecommendedResponseSchema, await h.json('/api/models/hub/recommended'), 'recommended');
    expect(rec.items.some((i) => i.current_default)).toBe(true);
    expect(rec.items[0]?.reason).toMatch(/fits one 32 GB GPU/);
    const uncensored = conforms(RecommendedResponseSchema, await h.json('/api/models/hub/recommended?use=uncensored'), 'recommended uncensored');
    expect(uncensored.items.every((i) => i.uses.includes('uncensored'))).toBe(true);
    const repo = conforms(HubRepoSchema, await h.json('/api/models/hub/repo/OBLITERATUS/Qwen3.8-27B-OBLITERATED'), 'repo');
    expect(repo.template.has_tools).toBe(false);
    expect(repo.variants.filter((v) => v.recommended)).toHaveLength(1);
    expect(repo.variants.find((v) => v.id === 'Q4_K_M')?.installed).toBe(true);
    const split = conforms(HubRepoSchema, await h.json('/api/models/hub/repo/unsloth/Qwen3.8-27B-GGUF'), 'repo with split');
    expect(split.variants.find((v) => v.id === 'BF16')?.files).toHaveLength(2);
    conforms(MoonPieErrorSchema, await h.json('/api/models/hub/repo/nobody/nothing', { status: 404 }), 'missing repo');
  });

  it('local folders: roots, a folder, outside refused, scan', async () => {
    const h = harness();
    const top = conforms(LocalBrowseSchema, await h.json('/api/models/local/browse'), 'roots');
    expect(top.entries.length).toBe(top.roots.length);
    const dir = conforms(LocalBrowseSchema, await h.json(`/api/models/local/browse?path=${encodeURIComponent('/home/moonpie/models/Muse-Glimmer-30B-GGUF')}`), 'a folder');
    expect(dir.entries.some((e) => e.role === 'draft')).toBe(true);
    conforms(MoonPieErrorSchema, await h.json('/api/models/local/browse?path=%2Fetc', { status: 403 }), 'outside');
    const scan = conforms(LocalScanSchema, await h.json('/api/models/local/scan', { method: 'POST', body: {} }), 'scan');
    expect(scan.groups.length).toBeGreaterThan(1);
  });

  it('upload in chunks, then register it; register a path; edit, default, test, remove', async () => {
    const h = harness();
    const up = conforms(ModelUploadSchema, await h.json('/api/models/uploads', { body: { filename: 'Mine-Q4_K_M.gguf', size: 100 }, status: 201 }), 'create upload');
    const chunk = async (offset: number, bytes: number, status = 200) => {
      const res = await h.call('PUT', `/api/models/uploads/${up.id}?offset=${offset}`, undefined, { 'x-mock-body-bytes': String(bytes) });
      expect(res.status).toBe(status);
      return res.json();
    };
    conforms(ModelUploadSchema, await chunk(0, 60), 'chunk');
    conforms(MoonPieErrorSchema, await chunk(0, 60, 409), 'wrong offset');
    const done = conforms(ModelUploadSchema, await chunk(60, 40), 'last chunk');
    expect(done.state).toBe('complete');
    conforms(ModelUploadListSchema, await h.json('/api/models/uploads'), 'uploads');
    const reg = conforms(RegisterModelResponseSchema, await h.json('/api/models/llm', { body: { source: { kind: 'upload', id: up.id } }, status: 201 }), 'register upload');
    expect(reg.applied).toBe('live');
    const preview = conforms(RegisterModelResponseSchema, await h.json('/api/models/llm', { body: { source: { kind: 'path', path: '/home/moonpie/models/Qwen3.6-35B-A3B-MTP-GGUF/Qwen3.6-35B-A3B-UD-Q4_K_M.gguf' }, dry_run: true } }), 'dry run');
    expect(preview.applied).toBe('dry_run');
    conforms(MoonPieErrorSchema, await h.json('/api/models/llm', { body: { source: { kind: 'path', path: '/etc/passwd' } }, status: 403 }), 'outside path');
    const id = reg.model.id;
    await h.json(`/api/models/llm/${id}`, { method: 'PATCH', body: { ctx_per_slot: 8192 } });
    expect((await h.json<{ default_llm: string }>(`/api/models/llm/${id}/default`, { method: 'POST', body: {} })).default_llm).toBe(id);
    const test = conforms(ModelTestSchema, await h.json(`/api/models/llm/${id}/test`, { method: 'POST', body: {}, status: 202 }), 'test start');
    expect(test.state).toBe('queued');
    conforms(ModelTestSchema, await h.json(`/api/models/llm/${id}/test`), 'test state');
    await h.json(`/api/models/llm/${id}/template`, { method: 'POST', body: { template: 'chatml-tools' } });
    const removed = await h.json<{ removed: string; file_deleted: boolean }>(`/api/models/llm/${id}?delete_file=1`, { method: 'DELETE' });
    expect(removed).toMatchObject({ removed: id, file_deleted: true });
    conforms(ModelLibrarySchema, await h.json('/api/models/library'), 'library after');
  });

  it('is for owners only (the server\'s `auth: { scope: admin }`)', () => {
    for (const [method, path] of [['GET', '/api/models/library'], ['GET', '/api/models/hub/search'], ['PUT', '/api/models/uploads/up_1'], ['POST', '/api/models/llm'], ['POST', '/api/models/llm/x/test']] as const) {
      expect(routeNeed(method, path)).toBe('admin');
    }
  });
});
