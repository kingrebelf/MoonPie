/**
 * Mock Oven Window (`/api/oven`, `/api/oven/events`), shaped like apps/server/src/generators/oven.ts: one oven per
 * GPU of the simulated machine with its live temperature and watts, and a small scripted bakery on top (a language
 * model with chats, a 3D model, a batch of pictures, a song, two jobs on trays) whose progress follows the clock.
 * Flags: `?mockOven=idle` nothing is baking, `?mockOven=names` the owner set names only, `?mockOven=off` switched off.
 */
import { ovenHeat } from '@moonpie/shared';
import type { OvenGpu, OvenJob, OvenModel, OvenView } from '@moonpie/shared';
import { err, json, sse } from './router';
import type { Router } from './router';
import type { World } from './world';

function flag(): string {
  try {
    return new URLSearchParams(globalThis.location?.search ?? '').get('mockOven') ?? '';
  } catch {
    return '';
  }
}

interface Bake {
  gpu: number;
  model: OvenModel;
  /** Seconds one job takes; the list is baked one after another, for ever. */
  seconds: number;
  jobs: { title: string | null; kind: OvenJob['kind']; mine: boolean; message: (p: number) => string }[];
}

const BAKERY: Bake[] = [
  {
    gpu: 1, seconds: 46, model: { id: '3d', title: 'TRELLIS.2', kind: '3d', state: 'ready', busy: 1, capacity: 1 },
    jobs: [{ title: 'Tin robot', kind: '3d', mine: true, message: (p) => (p < 0.45 ? 'shaping the mesh' : p < 0.85 ? 'painting the texture' : 'baking the GLB') }, { title: 'Brass lantern', kind: '3d', mine: true, message: () => 'shaping the mesh' }],
  },
  {
    gpu: 2, seconds: 7, model: { id: 'image', title: 'FLUX.2', kind: 'image', state: 'ready', busy: 1, capacity: 2 },
    jobs: Array.from({ length: 20 }, (_, i) => ({ title: `logo ${i + 1} of 20`, kind: 'image' as const, mine: true, message: (p: number) => `step ${Math.min(8, 1 + Math.floor(p * 8))} of 8` })),
  },
  {
    gpu: 3, seconds: 64, model: { id: 'music-ace', title: 'ACE-Step', kind: 'music', state: 'ready', busy: 1, capacity: 1 },
    jobs: [{ title: 'Closing Time', kind: 'music', mine: true, message: (p) => (p < 0.8 ? 'composing' : 'mastering') }, { title: null, kind: 'music', mine: false, message: () => '' }],
  },
];

export function mockOvenView(world: World, mode = flag()): OvenView {
  const t = world.now / 1000;
  const monitor = world.snapshot();
  const idle = mode === 'idle';
  const gpus: OvenGpu[] = monitor.gpus.map((reading) => {
    const bake = idle ? undefined : BAKERY.find((entry) => entry.gpu === reading.index);
    const models: OvenModel[] = [];
    const jobs: OvenJob[] = [];
    if (reading.index === 0) models.push({ id: 'qwen-27b', title: 'Qwen 27B', kind: 'llm', state: 'ready', busy: idle ? 0 : 1 + (Math.floor(t / 9) % 2), capacity: 4 });
    else if (bake) {
      const n = Math.floor(t / bake.seconds) % bake.jobs.length;
      const job = bake.jobs[n] as Bake['jobs'][number];
      const progress = Math.round(((t % bake.seconds) / bake.seconds) * 100) / 100;
      models.push(bake.model);
      jobs.push({
        key: job.mine ? `mock-${bake.gpu}-${n}` : `other-${bake.gpu}`, mine: job.mine, id: job.mine ? `mock-${bake.gpu}-${n}` : null, kind: job.kind, title: job.title, model: bake.model.id, model_title: bake.model.title,
        state: 'running', progress, message: job.mine ? job.message(progress) : null, gpu: bake.gpu, position: null, started_at: Math.floor(t - (t % bake.seconds)),
      });
    } else {
      const model = BAKERY.find((entry) => entry.gpu === reading.index)?.model;
      if (model) models.push({ ...model, busy: 0 });
    }
    return {
      index: reading.index, name: reading.name, temp_c: reading.temp_c, util_pct: reading.util_pct, power_w: reading.power_w, vram_used_mb: reading.vram_used_mb, vram_total_mb: reading.vram_total_mb,
      heat: ovenHeat(reading.temp_c, reading.util_pct), models, jobs,
    };
  });
  const tray = (key: string, mine: boolean, kind: OvenJob['kind'], title: string | null, model: string, modelTitle: string, position: number): OvenJob => ({
    key, mine, id: mine ? key : null, kind, title, model, model_title: modelTitle, state: 'queued', progress: 0, message: null, gpu: null, position, started_at: null,
  });
  const trays = idle ? [] : [tray('mock-tray-1', true, 'video', 'Lighthouse at dusk', 'video', 'Wan 2.2', 1), tray('other-tray', false, 'image', null, 'image', 'FLUX.2', 2)];
  const placed = gpus.reduce((sum, gpu) => sum + gpu.jobs.length, 0);
  const chats = gpus.flatMap((gpu) => gpu.models).filter((model) => model.kind === 'llm').reduce((sum, model) => sum + model.busy, 0);
  return { time: Math.floor(t), power_w: monitor.power.total_w, pictures: mode !== 'names', gpus, trays, baking: placed + chats, waiting: trays.length };
}

export function registerOven(router: Router, world: World): void {
  const off = (): Response => err(404, 'not_found', 'The Oven Window is switched off on this server (generators.oven.enabled)');
  router.get('/api/oven', () => (flag() === 'off' ? off() : json(mockOvenView(world))));
  router.get('/api/oven/events', (ctx) => {
    if (flag() === 'off') return off();
    return sse(ctx, (sink, onClose) => {
      let last = '';
      const send = (): void => {
        const { time, ...view } = mockOvenView(world);
        const body = JSON.stringify(view);
        if (body === last) return;
        last = body;
        sink.send({ time, ...view }, 'oven');
      };
      send();
      onClose(world.onTick(send));
    });
  });
}
