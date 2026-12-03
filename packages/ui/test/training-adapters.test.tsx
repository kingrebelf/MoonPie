/** LoRA in the Training studio: imported and mixed adapters as runs, the mix and upload checks, the adapter GGUF export. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ADAPTER_UPLOAD_MAX_BYTES, AdapterImportSchema, AdapterMixSchema, AdapterUploadSchema, BASE_MODELS, RegisterAdapterSchema, TRAINING_METHODS, TrainingExportRequestSchema, TrainingRunRequestSchema,
  normalBaseModel, sameBaseModel, type TrainingInfo, type TrainingRun,
} from '@moonpie/shared';
import {
  AdapterCard, RunDetail, RunsList, TrainingStudio, draftToRequest, isAdapterResult, mixProblems, mixableRuns, newDraft, runOrigin, uploadProblems, type TrainingHost,
} from '../src/training';

const NOW = 1_764_300_000;
const info: TrainingInfo = {
  available: true, detail: null, gpus: [], base_models: BASE_MODELS, methods: TRAINING_METHODS, teachers: [], chat_templates: [], versions: {}, can_register: true,
  adapter_bases: [{ id: 'qwen3.8-27b', label: 'Qwen3.8 27B', arch: 'qwen35' }],
};
const nothing = () => undefined;

function adapterRun(id: string, origin: TrainingRun['origin'], base: string, r: number, extra: Partial<TrainingRun> = {}): TrainingRun {
  const req = draftToRequest({ ...newDraft('sft', info), datasets: ['ds_support01'] }, info, NOW * 1000);
  return {
    id, name: `${origin} ${id}`, method: 'sft', state: 'succeeded', request: { ...req, base: { kind: 'hub', repo: base } }, base_label: base, created_at: NOW - 100, started_at: NOW - 90, finished_at: NOW - 10,
    error: null, progress: 1, stage: null, step: 0, total_steps: null, epoch: null, last: null, best_eval_loss: null, eta_s: null, gpus: [], trainable_params: null, total_params: null,
    checkpoints: [], exports: [], export_job: null, owner: 'owner', origin,
    adapter_info: { base_model: base, peft_type: 'LORA', r, alpha: 16, target_modules: ['q_proj', 'v_proj'], bytes: 40_422_168, source: origin === 'import' ? 'someone/pirate-lora@main' : 'trained' },
    ...extra,
  };
}

const pie = adapterRun('tr_pie0000001', 'train', 'unsloth/Qwen3-0.6B-unsloth-bnb-4bit', 16);
const pirate = adapterRun('tr_pirate00001', 'import', 'unsloth/Qwen3-0.6B', 16);
const wide = adapterRun('tr_wide000001', 'import', 'unsloth/Qwen3-0.6B', 64);
const other = adapterRun('tr_other00001', 'import', 'unsloth/Qwen3-4B', 16);
const full = { ...adapterRun('tr_full000001', 'train', 'unsloth/Qwen3-0.6B', 16), adapter_info: null, request: { ...pie.request, adapter: 'full' as const } };
const runs = [pie, pirate, wide, other, full];

describe('the contract', () => {
  it('compares bases without Unsloth’s 4-bit suffixes', () => {
    expect(sameBaseModel('unsloth/Qwen3-0.6B-unsloth-bnb-4bit', 'unsloth/qwen3-0.6b')).toBe(true);
    expect(sameBaseModel('unsloth/Llama-3.2-1B-Instruct-bnb-4bit', 'unsloth/Llama-3.2-1B-Instruct')).toBe(true);
    expect(sameBaseModel('unsloth/Qwen3-0.6B', 'unsloth/Qwen3-4B')).toBe(false);
    expect(normalBaseModel(' Unsloth/Qwen3-0.6B ')).toBe('unsloth/qwen3-0.6b');
  });

  it('checks adapter imports, uploads and mixes', () => {
    expect(AdapterImportSchema.safeParse({ repo: 'someone/lora', revision: 'v1', subfolder: 'persona/pie' }).success).toBe(true);
    expect(AdapterImportSchema.safeParse({ repo: 'not a repo' }).success).toBe(false);
    expect(AdapterImportSchema.safeParse({ repo: 'a/b', subfolder: '../x' }).success).toBe(false);
    expect(AdapterImportSchema.safeParse({ repo: 'a/b', revision: 'main; rm -rf' }).success).toBe(false);
    expect(AdapterUploadSchema.safeParse({ files: [{ filename: 'x.zip', data: 'AA==' }] }).success).toBe(true);
    expect(AdapterUploadSchema.safeParse({ files: [{ filename: '../x.zip', data: 'AA==' }] }).success).toBe(false);
    expect(AdapterUploadSchema.safeParse({ files: [] }).success).toBe(false);
    const mix = AdapterMixSchema.parse({ name: 'Both', sources: [{ run: 'tr_aaaaaaa1' }, { run: 'tr_bbbbbbb2', weight: 0.5 }] });
    expect(mix).toMatchObject({ combination: 'linear', density: 0.5, majority_sign_method: 'total', sources: [{ weight: 1 }, { weight: 0.5 }] });
    expect(AdapterMixSchema.safeParse({ name: 'x', sources: [{ run: 'tr_aaaaaaa1' }, { run: 'tr_aaaaaaa1' }] }).success).toBe(false);
    expect(AdapterMixSchema.safeParse({ name: 'x', sources: [{ run: 'tr_aaaaaaa1' }] }).success).toBe(false);
    expect(AdapterMixSchema.safeParse({ name: 'x', combination: 'magic', sources: [{ run: 'tr_aaaaaaa1' }, { run: 'tr_bbbbbbb2' }] }).success).toBe(false);
  });

  it('exports an adapter GGUF and registers it on a library model', () => {
    expect(TrainingExportRequestSchema.parse({})).toMatchObject({ adapter_gguf: false, adapter_gguf_type: 'f16' });
    const req = TrainingExportRequestSchema.parse({ merged: false, gguf: [], adapter_gguf: true, register_adapter: { base_model: 'qwen3.8-27b' } });
    expect(req.register_adapter).toEqual({ base_model: 'qwen3.8-27b', scale: 1 });
    expect(RegisterAdapterSchema.safeParse({ base_model: 'x', scale: 9 }).success).toBe(false);
    expect(TrainingExportRequestSchema.safeParse({ adapter_gguf_type: 'q4_k_m' }).success).toBe(false);
  });
});

describe('adapter helpers', () => {
  it('knows which runs are adapters and which can be mixed', () => {
    expect(runOrigin(pie)).toBe('train');
    expect(runOrigin({})).toBe('train');
    expect(isAdapterResult(pirate)).toBe(true);
    expect(isAdapterResult(full)).toBe(false);
    expect(mixableRuns(runs).map((r) => r.id)).toEqual(['tr_pie0000001', 'tr_pirate00001', 'tr_wide000001', 'tr_other00001']);
  });

  it('says what keeps a mix from starting', () => {
    expect(mixProblems(runs, { name: 'Pie + pirate', sources: [{ run: pie.id, weight: 1 }, { run: pirate.id, weight: 0.5 }], combination: 'linear' })).toEqual([]);
    expect(mixProblems(runs, { name: 'x', sources: [{ run: pie.id, weight: 1 }, { run: other.id, weight: 1 }], combination: 'linear' })).toContain('The adapters must share one base model.');
    expect(mixProblems(runs, { name: 'x', sources: [{ run: pie.id, weight: 1 }, { run: wide.id, weight: 1 }], combination: 'ties' }).join(' ')).toMatch(/same rank/);
    expect(mixProblems(runs, { name: 'x', sources: [{ run: pie.id, weight: 1 }, { run: wide.id, weight: 1 }], combination: 'svd' })).toEqual([]);
    expect(mixProblems(runs, { name: ' ', sources: [{ run: pie.id, weight: 0 }], combination: 'cat' })).toEqual(['Name the mixed adapter.', 'Pick at least two adapters.', 'A weight of 0 leaves that adapter out: remove it instead.']);
  });

  it('checks an upload before sending it', () => {
    const f = (name: string, size = 10) => ({ name, size });
    expect(uploadProblems([f('lora.zip')], ADAPTER_UPLOAD_MAX_BYTES)).toEqual([]);
    expect(uploadProblems([f('adapter_config.json'), f('adapter_model.safetensors')], ADAPTER_UPLOAD_MAX_BYTES)).toEqual([]);
    expect(uploadProblems([f('adapter_config.json'), f('adapter_model.bin')], ADAPTER_UPLOAD_MAX_BYTES).join(' ')).toMatch(/Pickled/);
    expect(uploadProblems([f('a.zip'), f('adapter_config.json')], ADAPTER_UPLOAD_MAX_BYTES)).toContain('Send a zip alone, or the files without a zip.');
    expect(uploadProblems([f('adapter_model.safetensors')], ADAPTER_UPLOAD_MAX_BYTES)).toContain('adapter_config.json is missing.');
    expect(uploadProblems([f('lora.zip', 400 * 1024 * 1024)], ADAPTER_UPLOAD_MAX_BYTES).join(' ')).toMatch(/Larger than 360 MiB/);
    expect(uploadProblems([], 1)).toHaveLength(1);
  });

  it('puts the adapter GGUF in a run request only for LoRA runs', () => {
    const draft = { ...newDraft('sft', info), datasets: ['ds_support01'], exportAtEnd: true };
    const lora = draftToRequest({ ...draft, export: { ...draft.export, adapter_gguf: true, adapter_gguf_type: 'q8_0', register_adapter: { base_model: 'qwen3.8-27b', scale: 0.7 } } }, info, NOW * 1000);
    expect(TrainingRunRequestSchema.safeParse(lora).success).toBe(true);
    expect(lora.export).toMatchObject({ adapter_gguf: true, adapter_gguf_type: 'q8_0', register_adapter: { base_model: 'qwen3.8-27b', scale: 0.7 } });
    const fullRun = draftToRequest({ ...draft, adapter: 'full', export: { ...draft.export, adapter_gguf: true, register_adapter: { base_model: 'qwen3.8-27b', scale: 1 } } }, info, NOW * 1000);
    expect(fullRun.export).toMatchObject({ adapter_gguf: false });
    expect(fullRun.export).not.toHaveProperty('register_adapter');
  });
});

describe('screens', () => {
  const host = { adapters: { importHub: nothing, upload: nothing, mix: nothing } } as unknown as TrainingHost;

  it('an imported adapter’s page: its facts, Train on it, Mix with…, no loss chart', () => {
    const out = renderToStaticMarkup(createElement(RunDetail, { host, info, run: pirate, points: [], onBack: nothing, onChanged: nothing, onError: nothing, onRunAgain: nothing, onTrainOn: nothing, onMix: nothing }));
    expect(out).toContain('data-testid="tr-adapter-card"');
    expect(out).toContain('someone/pirate-lora@main');
    expect(out).toContain('Imported adapter');
    expect(out).toContain('Train on it');
    expect(out).toContain('Mix with…');
    expect(out).toContain('Try it');
    expect(out).not.toContain('Checkpoints');
    expect(out).not.toContain('Run again');
  });

  it('a trained run keeps its charts and shows its adapter GGUF export', () => {
    const r = { ...pie, exports: [{ kind: 'adapter_gguf' as const, quant: 'f16', file: 'lora-f16.gguf', bytes: 20_212_448, model_id: 'qwen38-pie', at: NOW }] };
    const out = renderToStaticMarkup(createElement(RunDetail, { host, info, run: r, points: [], onBack: nothing, onChanged: nothing, onError: nothing, onRunAgain: nothing }));
    expect(out).toContain('Checkpoints');
    expect(out).toContain('LoRA GGUF adapter F16');
    expect(out).toContain('in library: qwen38-pie');
    expect(out).not.toContain('tr-adapter-card');
  });

  it('the runs list offers Import and Mix and tags adapters', () => {
    const out = renderToStaticMarkup(createElement(RunsList, { runs, points: {}, onOpen: nothing, onNew: nothing, onImport: nothing, onMix: nothing }));
    expect(out).toContain('data-testid="tr-import-adapter"');
    expect(out).toContain('data-testid="tr-mix-adapters"');
    expect(out).toContain('Imported adapter');
    const plain = renderToStaticMarkup(createElement(RunsList, { runs, points: {}, onOpen: nothing, onNew: nothing }));
    expect(plain).not.toContain('tr-import-adapter');
  });

  it('the studio shows the adapter buttons only when the host can import', () => {
    const withAdapters = renderToStaticMarkup(createElement(TrainingStudio, { host, offline: true, initialView: { tab: 'runs' }, initial: { info, runs } }));
    expect(withAdapters).toContain('tr-import-adapter');
    const without = renderToStaticMarkup(createElement(TrainingStudio, { host: {} as TrainingHost, initialView: { tab: 'runs' }, initial: { info, runs }, offline: true }));
    expect(without).not.toContain('tr-import-adapter');
  });

  it('a mixed adapter that is still combining', () => {
    const r = { ...adapterRun('tr_mixing00001', 'mix', 'unsloth/Qwen3-0.6B', 32), state: 'running' as const, stage: 'combining (svd)', adapter_info: null };
    const out = renderToStaticMarkup(createElement(AdapterCard, { run: r }));
    expect(out).toContain('Mixed adapter');
    expect(out).toContain('combining (svd)');
  });
});
