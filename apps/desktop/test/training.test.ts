import { describe, expect, it } from 'vitest';
import { api, CHANNELS, parseRequest } from '../src/shared/api';
import { studioTabs, STUDIO_TAB_SCOPE } from '../src/shared/media';
import { trainingChannels, TRAINING_UPLOAD_MAX_BYTES } from '../src/shared/training-api';
import { listOf, trainingHandlers } from '../src/main/training';

const run = { name: 'x', method: 'sft', base: { kind: 'hub', repo: 'unsloth/Qwen3-4B' }, datasets: ['ds_abcdef12'] };

describe('the Train tab over IPC', () => {
  it('has every training channel in the contract', () => {
    for (const name of Object.keys(trainingChannels)) expect(CHANNELS).toContain(name);
    expect(STUDIO_TAB_SCOPE.train).toBe('training');
  });

  it('validates ids, bodies and uploads with the contract schemas', () => {
    expect(() => parseRequest('training.run', { id: 'tr_abcdef' })).not.toThrow();
    expect(() => parseRequest('training.run', { id: '../etc/passwd' })).toThrow();
    expect(() => parseRequest('training.dataset', { id: 'tr_abcdef' })).toThrow();
    expect(() => parseRequest('training.datasetRows', { id: 'ds_abcdef', offset: 0, limit: 500 })).toThrow();
    expect(() => parseRequest('training.info', undefined)).not.toThrow();
    expect(() => parseRequest('training.info', { sneaky: true })).toThrow();

    const created = api['training.runCreate'].schema.parse(run);
    expect(created.hyper.learning_rate).toBe(2e-4);
    expect(created.lora.r).toBe(16);
    expect(() => parseRequest('training.runCreate', { ...run, method: 'magic' })).toThrow();
    expect(() => parseRequest('training.runCreate', { ...run, datasets: [] })).toThrow();
    expect(() => parseRequest('training.estimate', { method: 'grpo', base: { kind: 'hub', repo: 'unsloth/Qwen3-4B' } })).not.toThrow();

    expect(() => parseRequest('training.datasetUpload', { filename: 'a.jsonl', data: new Uint8Array([1]) })).not.toThrow();
    expect(() => parseRequest('training.datasetUpload', { filename: '../a.jsonl', data: new Uint8Array([1]) })).toThrow();
    expect(() => parseRequest('training.datasetUpload', { filename: 'a.jsonl', data: 'AAAA' })).toThrow();
    expect(() => parseRequest('training.datasetUpload', { filename: 'a.jsonl', data: new Uint8Array(0) })).toThrow();
    expect(TRAINING_UPLOAD_MAX_BYTES).toBe(1024 ** 3);
    expect(() => parseRequest('training.datasetImport', { repo: 'not a repo' })).toThrow();
    expect(() => parseRequest('training.datasetSynthesize', { name: 'n', teacher: 't', brief: 'b', count: 999_999 })).toThrow();
    expect(() => parseRequest('training.datasetMix', { sources: ['ds_abcdef'], name: 'm' })).toThrow();
    expect(() => parseRequest('training.datasetPatch', { id: 'ds_abcdef', patch: { format: 'video' } })).toThrow();
    expect(() => parseRequest('training.runResume', { id: 'tr_abcdef', patch: { hyper: { epochs: 2 } } })).not.toThrow();
    expect(() => parseRequest('training.runResume', { id: 'tr_abcdef', patch: { method: 'dpo' } })).toThrow();
    expect(() => parseRequest('training.runSample', { id: 'tr_abcdef', prompts: [] })).toThrow();
    expect(() => parseRequest('training.runSample', { id: 'tr_abcdef', prompts: Array(9).fill('x') })).toThrow();
    expect(api['training.runExport'].schema.parse({ id: 'tr_abcdef', request: {} }).request.gguf).toEqual(['q4_k_m']);
    expect(() => parseRequest('training.runExport', { id: 'tr_abcdef', request: { gguf: ['q99'] } })).toThrow();
    expect(() => parseRequest('training.runMetrics', { id: 'tr_abcdef', after: -1 })).toThrow();
  });

  it('routes each channel to its server route', async () => {
    const seen: string[] = [];
    const h = trainingHandlers({
      auth: () => ({ url: 'http://srv', apiKey: 'mp_k' }),
      request: async (_auth, route, init) => {
        seen.push(`${init.method ?? 'GET'} ${route}${init.json && typeof init.json === 'object' && 'data' in (init.json as object) ? ` data=${(init.json as { data: string }).data}` : ''}`);
        if (route.endsWith('/rows?offset=20&limit=10')) return { rows: [{ a: 1 }], total: 99 };
        if (route.includes('/metrics')) return { points: [{ t: 1, step: 5 }] };
        if (route.includes('/logs')) return { lines: ['hi'] };
        if (route === '/v1/training/runs') return init.method === 'POST' ? { id: 'tr_new' } : { runs: [{ id: 'tr_a' }] };
        return {};
      },
    });
    const ev = {} as never;
    await h['training.datasetUpload']({ filename: 'a.jsonl', data: new TextEncoder().encode('{"a":1}') } as never, ev);
    expect(await h['training.datasetRows']({ id: 'ds_abcdef', offset: 20, limit: 10 }, ev)).toEqual({ rows: [{ a: 1 }], total: 99, offset: 20 });
    expect(await h['training.runMetrics']({ id: 'tr_abcdef', after: 4 }, ev)).toEqual([{ t: 1, step: 5 }]);
    expect(await h['training.runLogs']({ id: 'tr_abcdef' }, ev)).toEqual(['hi']);
    expect(await h['training.runs'](undefined, ev)).toEqual([{ id: 'tr_a' }]);
    await h['training.runCancel']({ id: 'tr_abcdef' }, ev);
    await h['training.runSample']({ id: 'tr_abcdef', prompts: ['hi'] }, ev);
    await h['training.runExport']({ id: 'tr_abcdef', request: { merged: true, gguf: [], adapter: true, register: false, adapter_gguf: false, adapter_gguf_type: 'f16' } }, ev);
    await h['training.datasetRemove']({ id: 'ds_abcdef' }, ev);
    await h['training.datasetPatch']({ id: 'ds_abcdef', patch: { name: 'n' } }, ev);
    expect(seen).toEqual([
      `POST /v1/training/datasets/upload data=${Buffer.from('{"a":1}').toString('base64')}`,
      'GET /v1/training/datasets/ds_abcdef/rows?offset=20&limit=10',
      'GET /v1/training/runs/tr_abcdef/metrics?after=4',
      'GET /v1/training/runs/tr_abcdef/logs',
      'GET /v1/training/runs',
      'POST /v1/training/runs/tr_abcdef/cancel',
      'POST /v1/training/runs/tr_abcdef/sample',
      'POST /v1/training/runs/tr_abcdef/export',
      'DELETE /v1/training/datasets/ds_abcdef',
      'PATCH /v1/training/datasets/ds_abcdef',
    ]);
    expect(listOf({ datasets: [1] }, 'datasets')).toEqual([1]);
  });

  it('brings in, uploads and mixes LoRA adapters through main', async () => {
    expect(() => parseRequest('training.adapterImport', { repo: 'someone/lora', revision: 'v2' })).not.toThrow();
    expect(() => parseRequest('training.adapterImport', { repo: 'someone/lora', subfolder: '../../x' })).toThrow();
    expect(() => parseRequest('training.adapterUpload', { files: [{ filename: 'lora.zip', data: new Uint8Array([1]) }] })).not.toThrow();
    expect(() => parseRequest('training.adapterUpload', { files: [{ filename: 'adapter_model.bin', data: new Uint8Array([1]) }] })).toThrow();
    expect(() => parseRequest('training.adapterUpload', { files: [{ filename: '../lora.zip', data: new Uint8Array([1]) }] })).toThrow();
    expect(() => parseRequest('training.adapterMix', { name: 'm', sources: [{ run: 'tr_abcdef' }] })).toThrow();
    expect(api['training.runExport'].schema.parse({ id: 'tr_abcdef', request: { adapter_gguf: true, register_adapter: { base_model: 'qwen3.8-27b' } } }).request.register_adapter).toEqual({ base_model: 'qwen3.8-27b', scale: 1 });
    const seen: { route: string; json: unknown }[] = [];
    const h = trainingHandlers({ auth: () => ({ url: 'http://srv', apiKey: 'mp_k' }), request: async (_a, route, init) => (seen.push({ route, json: init.json }), { id: 'tr_new', origin: 'import' }) });
    const ev = {} as never;
    expect(await h['training.adapterImport']({ repo: 'someone/lora' }, ev)).toMatchObject({ id: 'tr_new' });
    await h['training.adapterUpload']({ files: [{ filename: 'lora.zip', data: new Uint8Array([1, 2]) }], name: 'Pie' }, ev);
    await h['training.adapterMix'](api['training.adapterMix'].schema.parse({ name: 'm', sources: [{ run: 'tr_abcdef' }, { run: 'tr_bcdefg' }] }), ev);
    expect(seen.map((s) => s.route)).toEqual(['/v1/training/adapters/import', '/v1/training/adapters/upload', '/v1/training/adapters/mix']);
    expect(seen[1]!.json).toEqual({ files: [{ filename: 'lora.zip', data: Buffer.from([1, 2]).toString('base64') }], name: 'Pie' });
  });

  it('shows the Train tab only when the server answers for training', () => {
    const caps = { generators: [{ kind: 'image', allowed: true }] } as never;
    expect(studioTabs(caps)).toEqual(['images']);
    expect(studioTabs(caps, { training: true })).toEqual(['images', 'train']);
  });
});
