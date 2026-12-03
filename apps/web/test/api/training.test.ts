import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TRAINING_ROUTES, TrainingRunRequestSchema } from '@moonpie/shared';
import { draftToRequest, newDraft } from '@moonpie/ui/training';
import { api } from '../../src/api/client';
import { fileToBase64, listOf, pointsOfEvent } from '../../src/api/endpoints/training';
import { installMock, routeNeed } from '../../src/api/mock';
import { stopWorld } from '../../src/api/mock/world';

beforeAll(() => {
  installMock();
});
afterAll(() => {
  stopWorld();
});

describe('training client helpers', () => {
  it('reads list answers wrapped or bare, and SSE points one by one or batched', async () => {
    expect(listOf([1, 2], 'x')).toEqual([1, 2]);
    expect(listOf({ runs: [3] }, 'runs')).toEqual([3]);
    expect(listOf({ other: [3] }, 'runs')).toEqual([]);
    expect(pointsOfEvent({ t: 1, step: 2, loss: 1 })).toEqual([{ t: 1, step: 2, loss: 1 }]);
    expect(pointsOfEvent({ points: [{ t: 1, step: 1 }] })).toHaveLength(1);
    expect(pointsOfEvent({ state: 'succeeded' })).toEqual([]);
    expect(await fileToBase64(new Blob(['{"a":1}\n']))).toBe(btoa('{"a":1}\n'));
  });

  it('every contract route needs the training scope in the mock', () => {
    for (const route of Object.values(TRAINING_ROUTES)) expect(routeNeed('GET', route.replace(':id', 'tr_abcdef'))).toBe('training');
  });
});

describe('the training mock world through the client', () => {
  it('has four V100s, three datasets and two runs', async () => {
    const info = await api.training.info();
    expect(info.gpus).toHaveLength(4);
    expect(info.gpus.every((g) => g.name.includes('V100') && g.vram_mb === 32_768)).toBe(true);
    expect(info.base_models.length).toBeGreaterThan(10);
    expect(info.teachers.length).toBeGreaterThan(0);
    const ds = await api.training.datasets.list();
    expect(ds.map((d) => d.format).sort()).toEqual(['instruction', 'preference', 'prompt_answer']);
    const runs = await api.training.runs.list();
    expect(runs.map((r) => r.state).sort()).toEqual(['running', 'succeeded']);
  });

  it('the finished run has a falling loss, tests, checkpoints with samples and exports', async () => {
    const run = (await api.training.runs.list()).find((r) => r.state === 'succeeded')!;
    expect(run.exports.map((e) => e.kind)).toEqual(['adapter', 'merged', 'gguf', 'gguf']);
    expect(run.exports.find((e) => e.model_id)?.model_id).toBe('bike-support-4b');
    expect(run.checkpoints.length).toBeGreaterThanOrEqual(4);
    expect(run.checkpoints.at(-1)!.samples![0]!.output).toMatch(/order number/);
    const pts = await api.training.runs.metrics(run.id);
    expect(pts).toHaveLength(run.total_steps!);
    const head = pts.slice(0, 20).reduce((n, p) => n + p.loss!, 0) / 20;
    const tail = pts.slice(-20).reduce((n, p) => n + p.loss!, 0) / 20;
    expect(tail).toBeLessThan(head / 2.5);
    expect(pts.filter((p) => p.eval_loss != null).length).toBeGreaterThan(10);
    expect((await api.training.runs.metrics(run.id, run.total_steps! - 5)).map((p) => p.step)).toEqual([1046, 1047, 1048, 1049, 1050]);
    expect((await api.training.runs.logs(run.id)).join('\n')).toMatch(/Unsloth[\s\S]*eval_loss[\s\S]*done/);
  });

  it('the running run advances, live over SSE too', async () => {
    const run = (await api.training.runs.list()).find((r) => r.state === 'running')!;
    expect(run.method).toBe('dpo');
    const before = await api.training.runs.metrics(run.id);
    expect(before.at(-1)!.rewards_margin).toBeGreaterThan(0);
    const ctl = new AbortController();
    const got: number[] = [];
    for await (const p of api.training.runs.metricStream(run.id, before.at(-1)!.step - 2, { signal: ctl.signal })) {
      got.push(p.step);
      if (got.length === 3) break;
    }
    ctl.abort();
    expect(got[0]).toBe(before.at(-1)!.step - 1);
    expect(got[2]).toBeGreaterThan(before.at(-1)!.step);
  }, 15_000);

  it('pages rows after the mapping, uploads, patches and deletes datasets', async () => {
    const ds = (await api.training.datasets.list()).find((d) => d.format === 'instruction')!;
    const page = await api.training.datasets.rows(ds.id, 20, 10);
    expect(page).toMatchObject({ total: ds.rows, offset: 20 });
    expect(Object.keys(page.rows[0]!).sort()).toEqual(['instruction', 'output']);
    const file = new File(['{"prompt":"hi","chosen":"Hello! How can I help?","rejected":"what"}\n{"prompt":"bye","chosen":"Goodbye, take care!","rejected":"ok"}\n'], 'prefs.jsonl');
    const up = await api.training.datasets.upload(file, { name: 'Tiny prefs' });
    expect(up).toMatchObject({ name: 'Tiny prefs', format: 'preference', rows: 2, source: 'upload', state: 'ready' });
    const patched = await api.training.datasets.patch(up.id, { name: 'Renamed', mapping: { prompt: 'prompt', chosen: 'chosen', rejected: 'rejected' } });
    expect(patched.name).toBe('Renamed');
    const mixed = await api.training.datasets.mix({ sources: [up.id, (await api.training.datasets.list()).find((d) => d.format === 'preference' && d.id !== up.id)!.id], name: 'Mix' });
    expect(mixed.rows).toBeGreaterThan(1000);
    await api.training.datasets.remove(up.id);
    await expect(api.training.datasets.get(up.id)).rejects.toMatchObject({ status: 404 });
    const imp = await api.training.datasets.importHub({ repo: 'openai/gsm8k', split: 'train', max_rows: 500 });
    expect(imp.state).toBe('importing');
    const syn = await api.training.datasets.synthesize({ name: 'Teacher', teacher: 'qwen3.8-27b', kind: 'chat', brief: 'support', seeds: [], count: 50, temperature: 0.8, max_tokens: 512, turns: 1, min_quality: 0, concurrency: 4 });
    expect(syn.state).toBe('generating');
  });

  it('starts a run from the studio draft, estimates it, and cancels, resumes and exports', async () => {
    const ds = (await api.training.datasets.list()).find((d) => d.format === 'instruction')!;
    const draft = { ...newDraft('sft'), datasets: [ds.id], sample_prompts: ['Where is my order?'] };
    const req = draftToRequest(draft);
    expect(TrainingRunRequestSchema.safeParse(req).success).toBe(true);
    const est = await api.training.estimate(req);
    expect(est.vram_gb).toBeGreaterThan(1);
    expect(est.steps).toBeGreaterThan(10);
    const run = await api.training.runs.create(req);
    expect(['queued', 'running']).toContain(run.state);
    await expect(api.training.runs.create({ ...req, method: 'dpo' })).rejects.toMatchObject({ status: 422 });
    const cancelled = await api.training.runs.cancel(run.id);
    expect(cancelled.state).toBe('cancelled');
    await expect(api.training.runs.resume(run.id)).rejects.toMatchObject({ status: 409 });
    const done = (await api.training.runs.list()).find((r) => r.state === 'succeeded')!;
    const exp = await api.training.runs.export(done.id, { merged: true, gguf: ['q5_k_m'], adapter: false, register: false, adapter_gguf: false, adapter_gguf_type: 'f16' });
    expect(exp.export_job).toBeTruthy();
    const sample = await api.training.runs.sample(done.id, { prompts: ['Where is my order?'], compare_base: true });
    expect(sample.samples[0]!.output).toMatch(/order/);
    expect(sample.samples[0]!.base).toBeTruthy();
  });
});

describe('LoRA adapters through the client and the mock', () => {
  it('imports, uploads and mixes adapters as run-like records', async () => {
    const imported = await api.training.adapters.importHub({ repo: 'someone/pirate-lora', revision: 'main' });
    expect(imported).toMatchObject({ origin: 'import', state: 'succeeded', adapter_info: { base_model: 'unsloth/Qwen3-0.6B', r: 16, source: 'someone/pirate-lora@main' } });
    const uploaded = await api.training.adapters.upload([new File(['{}'], 'adapter_config.json'), new File(['x'], 'adapter_model.safetensors')], { name: 'Pie' });
    expect(uploaded).toMatchObject({ origin: 'import', name: 'Pie' });
    await expect(api.training.adapters.upload([new File(['x'], 'adapter_model.bin')])).rejects.toMatchObject({ status: 422 });
    const mixed = await api.training.adapters.mix({ name: 'Both', sources: [{ run: imported.id, weight: 1 }, { run: uploaded.id, weight: 0.5 }], combination: 'linear', density: 0.5, majority_sign_method: 'total' });
    expect(mixed).toMatchObject({ origin: 'mix', adapter_info: { r: 16 } });
    const exp = await api.training.runs.export(mixed.id, { merged: false, gguf: [], adapter: false, register: false, adapter_gguf: true, adapter_gguf_type: 'q8_0', register_adapter: { base_model: 'qwen3.8-27b', scale: 1 } });
    expect(exp.export_job).toBeTruthy();
  });

  it('adds an adapter to the LLM library and restarts its base to apply it', async () => {
    const lib = await api.library.list();
    const base = lib.llm.find((m) => m.model.type === 'llama-server')!.model;
    const added = await api.library.registerAdapter({ base: base.id, gguf: '/srv/moonpie/outputs/train/x/lora-f16.gguf', label: 'Base + Pie' });
    expect(added.model).toMatchObject({ type: 'lora', base: base.id, label: 'Base + Pie', adapters: [{ scale: 1 }] });
    await expect(api.library.registerAdapter({ base: base.id, gguf: '/x/qwen3-0.6b-lora.gguf' })).rejects.toMatchObject({ status: 422 });
    const applied = await api.library.applyAdapters(base.id);
    expect(applied.adapters).toHaveLength(1);
    const after = await api.library.list();
    expect(after.llm.find((m) => m.model.id === added.model.id)?.adapters).toMatchObject({ base: base.id });
  });
});
