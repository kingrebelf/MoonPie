import { describe, expect, it } from 'vitest';
import type { PriorityClass } from '@moonpie/shared';
import type { ModelSpec } from '../../src/pool/types.js';
import { Sim, machine, oneGpuMachine, twoGpuMachine } from './sim.js';

/** Deterministic PRNG (mulberry32), so a failing seed can be replayed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KINDS: { model: string; weight: number; duration: [number, number] }[] = [
  { model: 'llm', weight: 30, duration: [3, 40] },
  { model: 'llm-unc', weight: 4, duration: [3, 40] },
  { model: 'image', weight: 12, duration: [5, 20] },
  { model: 'cutout', weight: 4, duration: [1, 4] },
  { model: '3d', weight: 5, duration: [30, 120] },
  { model: 'sound', weight: 5, duration: [5, 30] },
  { model: 'sound-sa3', weight: 4, duration: [3, 12] },
  { model: 'video', weight: 2, duration: [60, 300] },
  { model: 'avatar', weight: 2, duration: [10, 60] },
];
const CLASSES: PriorityClass[] = ['interactive', 'standard', 'standard', 'standard', 'batch'];

function soak(seed: number, ticks: number, options: { arrival: number; failures?: boolean; foreign?: boolean; drains?: boolean; small?: { gpus: number; models: ModelSpec[] } }): Sim {
  const random = rng(seed);
  const pick = <T,>(list: T[]): T => list[Math.floor(random() * list.length)] as T;
  const small = options.small;
  const kinds = small ? KINDS.filter((kind) => small.models.some((spec) => spec.id === kind.model)) : KINDS;
  const total = kinds.reduce((sum, kind) => sum + kind.weight, 0);
  const s = small
    ? new Sim({ gpus: small.gpus, vramMb: 24576, models: small.models, hostRamMb: 200000, backoffS: 10, avoidS: 120, maxFailures: 1000, loadS: { llm: 30, image: 15, '3d': 20, sound: 10, cutout: 3 } })
    : new Sim({ models: machine({ '3d': { maxReplicas: 2 } }), hostRamMb: 200000, backoffS: 10, avoidS: 120, maxFailures: 1000 });
  const gpuCount = s.state.gpus.length;
  for (let tick = 0; tick < ticks; tick += 1) {
    // Bursty arrivals: quiet stretches and floods of one kind.
    const burst = Math.floor(tick / 400) % 5 === 3;
    if (random() < options.arrival * (burst ? 3 : 1)) {
      let roll = random() * total;
      const kind = kinds.find((entry) => (roll -= entry.weight) < 0) ?? (kinds[0] as (typeof KINDS)[number]);
      const count = kind.model === 'llm' && random() < 0.2 ? 12 : random() < 0.1 ? 4 : 1;
      const [min, max] = kind.duration;
      for (let index = 0; index < count; index += 1) s.submit(kind.model, Math.round(min + random() * (max - min)), pick(CLASSES));
    }
    if (options.failures && random() < 0.004) s.failLoads.set(`${pick(['image', '3d', 'sound', 'llm'])}@${pick([0, 1, 2, 3].slice(0, gpuCount))}`, 1);
    if (options.foreign && tick % 500 === 250) {
      // A foreign process comes and goes on a GPU that has room for it right now (it could not start otherwise).
      for (const gpu of s.state.gpus) gpu.foreignMb = 0;
      const gpu = pick(s.state.gpus);
      const used = s.state.replicas.filter((replica) => replica.gpus.includes(gpu.index)).reduce((sum, replica) => sum + (s.state.models[replica.model]?.vramByGpu[gpu.index] ?? s.state.models[replica.model]?.vramMb ?? 0), 0);
      gpu.foreignMb = Math.max(0, Math.min(9000, gpu.totalMb - used));
    }
    if (options.drains && tick % 900 === 450) {
      // Never the only GPU of a one-GPU machine for good: a drained machine serves nothing (it is resumed 900 ticks later).
      const gpu = s.state.gpus[gpuCount === 1 ? 0 : 1 + Math.floor(random() * (gpuCount - 1))] as (typeof s.state.gpus)[number];
      gpu.draining = !gpu.draining;
    }
    s.tick();
  }
  // Stop arrivals and let everything finish.
  for (const gpu of s.state.gpus) {
    gpu.draining = false;
    gpu.foreignMb = 0;
  }
  s.failLoads.clear();
  s.until(() => s.jobs.every((job) => job.finishedAt !== null), 40000);
  return s;
}

function report(s: Sim): { jobs: number; switches: number; worstWait: Record<string, number> } {
  const worstWait: Record<string, number> = {};
  for (const job of s.jobs) worstWait[job.model] = Math.max(worstWait[job.model] ?? 0, (job.startedAt as number) - job.arrivedAt);
  return { jobs: s.jobs.length, switches: s.loads().length, worstWait };
}

describe('randomized soak of the decision function', () => {
  // The simulator throws when a busy replica is unloaded, an external reservation is touched, or a replica is
  // loaded twice; `violations` collects VRAM over-commitment. `until` proves every job reaches a terminal state.
  it.each([1, 2, 3, 4, 5, 6])('moderate load, seed %i: invariants hold over 6000 ticks', (seed) => {
    const s = soak(seed, 6000, { arrival: 0.05 });
    const result = report(s);
    expect(s.violations).toEqual([]);
    expect(result.jobs).toBeGreaterThan(250);
    expect(s.jobs.every((job) => job.finishedAt !== null && job.finishedAt - (job.startedAt as number) >= job.durationS && job.finishedAt - (job.startedAt as number) <= job.durationS + 1)).toBe(true);
    // No starvation: a job never waits longer than a few rotations plus the longest job ahead of it.
    for (const [model, wait] of Object.entries(result.worstWait)) expect(wait, `${model} waited ${wait} s (seed ${seed})`).toBeLessThan(2400);
  });

  it.each([11, 12, 13])('overload with load failures, foreign VRAM and GPU drains, seed %i', (seed) => {
    const s = soak(seed, 6000, { arrival: 0.15, failures: true, foreign: true, drains: true });
    expect(s.violations).toEqual([]);
    expect(s.jobs.length).toBeGreaterThan(900);
    expect(s.jobs.every((job) => job.finishedAt !== null)).toBe(true);
  });

  // Small machines: the generators have no home GPU of their own and take turns with the LLM's minimum replica.
  const SMALL = [
    { name: 'one GPU', gpus: 1, models: oneGpuMachine },
    { name: 'two GPUs', gpus: 2, models: twoGpuMachine },
  ];
  describe.each(SMALL)('$name', ({ gpus, models }) => {
    it.each([21, 22, 23, 24])('moderate load, seed %i: invariants hold, every job runs, no thrash', (seed) => {
      const ticks = 6000;
      // One card serves everything: keep it below saturation, or the waits measure the overload and not the scheduler.
      const s = soak(seed, ticks, { arrival: gpus === 1 ? 0.012 : 0.03, small: { gpus, models: models() } });
      const result = report(s);
      expect(s.violations).toEqual([]);
      expect(result.jobs).toBeGreaterThan(gpus === 1 ? 60 : 150);
      expect(s.jobs.every((job) => job.finishedAt !== null && job.finishedAt - (job.startedAt as number) >= job.durationS && job.finishedAt - (job.startedAt as number) <= job.durationS + 1)).toBe(true);
      // Every model was served, the generators included (before the fix they waited for ever behind the LLM's minimum).
      for (const spec of models()) expect(s.done(spec.id).length, `${spec.id} (seed ${seed})`).toBeGreaterThan(0);
      for (const [model, wait] of Object.entries(result.worstWait)) expect(wait, `${model} waited ${wait} s (seed ${seed})`).toBeLessThan(gpus === 1 ? 3600 : 2400);
      // No thrash. A model that still has work never loses its card inside min_residency_s to the same or a lower
      // class, so switches are bounded by the work (one per job at worst, when every job is for another model) ...
      expect(result.switches).toBeLessThanOrEqual(result.jobs);
      // ... and a replica that is unloaded and loaded again was away, or at work, for a while in between.
      const lastLoad = new Map<string, number>();
      let quick = 0;
      for (const load of s.loads()) {
        const id = s.log.find((entry) => entry.t === load.t && entry.action.type === 'load' && entry.action.gpus === load.gpus)?.action;
        const key = id && id.type === 'load' ? `${id.model}@${load.gpus.join('+')}` : '';
        const previous = lastLoad.get(key);
        if (previous !== undefined && load.t - previous < 60) quick += 1;
        lastLoad.set(key, load.t);
      }
      expect(quick, `reloads of the same replica within 60 s (seed ${seed})`).toBeLessThanOrEqual(Math.ceil(result.switches * 0.05));
    });

    it.each([31, 32])('overload with load failures, foreign VRAM and GPU drains, seed %i', (seed) => {
      const s = soak(seed, 6000, { arrival: gpus === 1 ? 0.04 : 0.1, failures: true, foreign: true, drains: true, small: { gpus, models: models() } });
      expect(s.violations).toEqual([]);
      expect(s.jobs.length).toBeGreaterThan(gpus === 1 ? 200 : 500);
      expect(s.jobs.every((job) => job.finishedAt !== null)).toBe(true);
    });

    it('a permanent LLM flood cannot starve the generators, and the generators cannot starve the LLM', () => {
      const s = new Sim({ gpus, vramMb: 24576, models: models(), hostRamMb: 200000, loadS: { llm: 30, image: 15, '3d': 20, sound: 10, cutout: 3 } });
      const random = rng(7);
      const ticks = 6000;
      for (let tick = 0; tick < ticks; tick += 1) {
        if (s.waiting('llm').length < 20) s.submit('llm', 15, 'standard', 10);
        if (tick % 150 === 0) s.submit(['image', '3d', 'sound', 'cutout'][Math.floor(random() * 4)] as string, 20, 'standard');
        s.tick();
      }
      expect(s.violations).toEqual([]);
      const others = s.jobs.filter((job) => job.model !== 'llm');
      expect(others.length).toBe(40);
      const waits = others.filter((job) => job.startedAt !== null).map((job) => (job.startedAt as number) - job.arrivedAt);
      expect(waits.length).toBeGreaterThanOrEqual(gpus === 1 ? 34 : 37);
      // One GPU: a rotation (300 s) per generator ahead in line. Two: the second card is theirs.
      expect(Math.max(...waits)).toBeLessThan(gpus === 1 ? 1500 : 500);
      expect(s.done('llm').length).toBeGreaterThan(gpus === 1 ? 600 : 1200);
      // The LLM's longest gap without starting a request is one generator turn, not for ever.
      const starts = s.jobs.filter((job) => job.model === 'llm' && job.startedAt !== null).map((job) => job.startedAt as number).sort((a, b) => a - b);
      const worstGap = Math.max(...starts.slice(1).map((start, index) => start - (starts[index] as number)));
      expect(worstGap).toBeLessThan(400);
      expect(s.loads().length).toBeLessThanOrEqual(Math.floor(ticks / 60) * gpus);
    });
  });

  it('every kind keeps being served under a permanent flood of another (bounded starvation)', () => {
    const s = new Sim({ models: machine(), hostRamMb: 200000 });
    const random = rng(99);
    for (let tick = 0; tick < 5000; tick += 1) {
      // The LLM and image queues never empty.
      if (s.waiting('llm').length < 40) s.submit('llm', 20, 'standard', 20);
      if (s.waiting('image').length < 10) s.submit('image', 15, 'standard', 5);
      if (tick % 200 === 0) s.submit(['3d', 'video', 'sound', 'cutout', 'avatar', 'llm-unc'][Math.floor(random() * 6)] as string, 30, 'standard');
      s.tick();
    }
    expect(s.violations).toEqual([]);
    const others = s.jobs.filter((job) => !['llm', 'image'].includes(job.model));
    expect(others.length).toBe(25);
    const waits = others.filter((job) => job.startedAt !== null).map((job) => (job.startedAt as number) - job.arrivedAt);
    // All but the ones submitted in the last minutes have started, each within a bounded wait.
    expect(waits.length).toBeGreaterThanOrEqual(23);
    expect(Math.max(...waits)).toBeLessThan(700);
    // And the flood itself kept moving on every GPU it had.
    expect(s.done('llm').length).toBeGreaterThan(1500);
    expect(s.done('image').length).toBeGreaterThan(150);
  });

  it('interactive work overtakes batch work across models', () => {
    const s = new Sim({ gpus: 1, models: machine().filter((spec) => ['image', 'sound'].includes(spec.id)).map((spec) => ({ ...spec, home: [0], eligible: [0] })), hostRamMb: 200000 });
    s.submit('image', 10, 'batch', 50);
    s.run(100);
    const [job] = s.submit('sound', 5, 'interactive');
    s.until(() => job!.finishedAt !== null);
    expect(job!.startedAt! - job!.arrivedAt).toBeLessThan(25);
  });
});
