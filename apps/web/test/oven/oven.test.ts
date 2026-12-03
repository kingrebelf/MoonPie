import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OvenGpu, OvenJob, OvenModel, OvenView } from '@moonpie/shared';
import { api } from '../../src/api/client';
import { installMock } from '../../src/api/mock';
import { mockOvenView } from '../../src/api/mock/routes-oven';
import { World, stopWorld } from '../../src/api/mock/world';
import { clockText, finishedSince, glowColor, isIdle, ovenFace, ownJobIds, retryDelay } from '../../src/pages/oven/model';
import { WORKFLOWS, workflowBySlug } from '../../src/pages/workflows/registry';

const job = (over: Partial<OvenJob> = {}): OvenJob => ({ key: 'j1', mine: true, id: 'j1', kind: '3d', title: 'Tin robot', model: '3d', model_title: 'TRELLIS.2', state: 'running', progress: 0.42, message: 'painting the texture', gpu: 1, position: null, started_at: 1, ...over });
const model = (over: Partial<OvenModel> = {}): OvenModel => ({ id: 'qwen', title: 'Qwen 27B', kind: 'llm', state: 'ready', busy: 0, capacity: 4, ...over });
const gpu = (over: Partial<OvenGpu> = {}): OvenGpu => ({ index: 0, name: 'GPU', temp_c: 60, util_pct: 50, power_w: 200, vram_used_mb: 1, vram_total_mb: 2, heat: 0.5, models: [], jobs: [], ...over });

describe('oven window: what each oven shows', () => {
  it('shows the viewer\'s own job first, by name, with its progress', () => {
    const face = ovenFace(gpu({ jobs: [job({ key: 'o', mine: false, id: null, title: null, message: null, kind: 'image', model_title: 'FLUX.2', progress: 0.9 }), job()], models: [model({ id: '3d', kind: '3d', title: 'TRELLIS.2', busy: 2 })] }));
    expect(face).toEqual({ state: 'baking', scene: '3d', title: 'TRELLIS.2 · “Tin robot”', line: 'painting the texture', progress: 0.42, more: 1, mine: true });
  });

  it('shows other people\'s work without a word of theirs', () => {
    const face = ovenFace(gpu({ jobs: [job({ key: 'other-1', mine: false, id: null, title: null, message: null, kind: 'video', model_title: 'Wan 2.2' })] }));
    expect(face).toMatchObject({ state: 'baking', scene: 'video', title: 'Wan 2.2 · a video', line: 'baking for someone else', mine: false });
  });

  it('a loading job warms up; a language model shows its chats; idle and empty ovens say so', () => {
    expect(ovenFace(gpu({ jobs: [job({ state: 'loading', progress: 0 })] }))).toMatchObject({ state: 'warming', scene: 'warming', line: 'warming up the model', progress: null });
    expect(ovenFace(gpu({ models: [model({ busy: 2 })] }))).toMatchObject({ state: 'baking', scene: 'chat', title: 'Qwen 27B · 2 chats', progress: null });
    expect(ovenFace(gpu({ models: [model(), model({ id: 'image', title: 'FLUX.2', kind: 'image' })] }))).toMatchObject({ state: 'ready', title: 'Qwen 27B +1', line: 'ready' });
    expect(ovenFace(gpu({ models: [model({ state: 'loading' })] }))).toMatchObject({ state: 'warming', line: 'warming up' });
    expect(ovenFace(gpu())).toMatchObject({ state: 'empty', scene: 'empty', title: 'Empty' });
  });

  it('glows from violet through gold to ember, and keeps the clock and the retry pause simple', () => {
    expect(glowColor(0)).toBe('hsl(265 55% 58%)');
    expect(glowColor(0.5)).toBe('hsl(40 75% 61%)');
    expect(glowColor(1)).toBe('hsl(18 95% 64%)');
    expect(glowColor(7)).toBe(glowColor(1));
    expect(clockText(new Date(2026, 11, 2, 9, 5))).toBe('09:05');
    expect([0, 1, 2, 3, 4, 5, 9].map(retryDelay)).toEqual([1, 2, 4, 8, 16, 30, 30]);
  });

  it('knows when one of the viewer\'s jobs has left the ovens, and when the screen is idle', () => {
    const view = (jobs: OvenJob[], trays: OvenJob[] = []): OvenView => ({ time: 1, power_w: null, pictures: true, gpus: [gpu({ jobs })], trays, baking: jobs.length, waiting: trays.length });
    const before = ownJobIds(view([job(), job({ key: 'x', mine: false, id: null })], [job({ key: 'j2', id: 'j2', state: 'queued' })]));
    expect(before).toEqual(['j1', 'j2']);
    expect(finishedSince(before, ownJobIds(view([job({ key: 'j2', id: 'j2' })])))).toEqual(['j1']);
    expect(finishedSince(before, before)).toEqual([]);
    expect(ownJobIds(null)).toEqual([]);
    expect(isIdle(view([]))).toBe(true);
    expect(isIdle(view([job()]))).toBe(false);
    expect(isIdle(null)).toBe(false);
  });
});

describe('oven window: the mock server and the hub', () => {
  beforeAll(() => {
    installMock();
  });
  afterAll(() => {
    stopWorld();
  });

  it('answers the view and the live feed in the server\'s shape', async () => {
    const view = await api.oven.view();
    expect(view.gpus.map((g) => g.index)).toEqual([0, 1, 2, 3]);
    expect(view.pictures).toBe(true);
    expect(view.gpus[0]!.models[0]).toMatchObject({ kind: 'llm', title: 'Qwen 27B' });
    expect(view.gpus[1]!.jobs[0]).toMatchObject({ mine: true, kind: '3d', model_title: 'TRELLIS.2', state: 'running' });
    expect(view.trays.map((t) => [t.mine, t.title, t.position])).toEqual([[true, 'Lighthouse at dusk', 1], [false, null, 2]]);
    expect(view.baking).toBe(3 + view.gpus[0]!.models[0]!.busy);
    for (const g of view.gpus) expect(g.heat).toBeGreaterThanOrEqual(0);
    // Somebody else's job never carries words.
    for (const j of [...view.gpus.flatMap((g) => g.jobs), ...view.trays]) if (!j.mine) expect([j.id, j.title, j.message]).toEqual([null, null, null]);
    const stop = new AbortController();
    for await (const message of api.oven.events({ signal: stop.signal })) {
      expect(message.event).toBe('oven');
      if (message.event === 'oven') expect(message.data.gpus).toHaveLength(4);
      break;
    }
    stop.abort();
  });

  it('has an idle bakery and an owner\'s names-only switch', () => {
    const world = new World();
    const idle = mockOvenView(world, 'idle');
    expect(idle).toMatchObject({ baking: 0, waiting: 0, trays: [], pictures: true });
    expect(idle.gpus.every((g) => g.jobs.length === 0)).toBe(true);
    expect(idle.gpus[1]!.models[0]).toMatchObject({ title: 'TRELLIS.2', busy: 0 });
    expect(mockOvenView(world, 'names').pictures).toBe(false);
  });

  it('registers both workflows in the hub with their explainers', () => {
    const oven = workflowBySlug('oven-window')!;
    expect(oven).toMatchObject({ title: 'Oven Window', group: 'Explore', scope: 'monitor:read', explainer: '/explainers/oven-window.mp4', poster: '/explainers/oven-window.jpg' });
    const interpreter = workflowBySlug('interpreter')!;
    expect(interpreter).toMatchObject({ title: 'Interpreter', group: 'Make', scope: 'avatar', explainer: '/explainers/interpreter.mp4', poster: '/explainers/interpreter.jpg' });
    expect(WORKFLOWS.map((w) => w.slug)).toEqual(expect.arrayContaining(['oven-window', 'interpreter']));
  });
});
