import { describe, expect, it } from 'vitest';
import type { ModelSpec } from '../../src/pool/types.js';
import { Sim, machine } from './sim.js';

const sim = (overrides: Record<string, Partial<ModelSpec>> = {}): Sim => new Sim({ models: machine({ llm: { maxReplicas: 4, eligible: [0, 1, 2, 3], ...overrides.llm }, ...overrides }), hostRamMb: 200000 });
const ready = (s: Sim, model = 'llm'): number[] => s.replicasOf(model).filter((r) => r.state === 'ready').map((r) => r.gpus[0] as number).sort();

describe('swarm pre-warming', () => {
  it('scales the LLM out ahead of the queue for the announced sessions, 4 per GPU, without any request waiting', () => {
    const s = sim().run(10);
    expect(ready(s)).toEqual([0]);
    s.swarm.llm = { sessions: 12, gpus: null };
    s.until(() => ready(s).length === 3, 600);
    // 12 sessions / 4 slots = 3 replicas: GPU 0 (home) plus the two idle cards; GPU 3 is too small beside OpenJev.
    expect(ready(s)).toEqual([0, 1, 2]);
    expect(s.loads('llm').slice(1).every((load) => load.cause.startsWith('swarm'))).toBe(true);
    expect(s.waiting('llm')).toEqual([]);
    expect(s.violations).toEqual([]);
  });

  it('stops at what the swarm asked for and at max_replicas', () => {
    const s = sim().run(10);
    s.swarm.llm = { sessions: 5, gpus: null };
    s.run(300);
    expect(ready(s)).toEqual([0, 1]);
    s.swarm.llm = { sessions: 64, gpus: null };
    s.run(600);
    expect(ready(s).length).toBeLessThanOrEqual(4);
  });

  it('uses only the GPUs the owner allows for swarms', () => {
    const s = sim().run(10);
    s.swarm.llm = { sessions: 16, gpus: [0, 2] };
    s.run(600);
    expect(ready(s)).toEqual([0, 2]);
  });

  it('never evicts busy work: a generator that is working keeps its card', () => {
    const s = sim().run(10);
    s.submit('image', 400);
    s.until(() => s.running('image').length === 1);
    s.swarm.llm = { sessions: 12, gpus: null };
    s.run(200);
    expect(ready(s)).toEqual([0, 1]);
    expect(s.replicasOf('image')[0]?.state).toBe('ready');
    s.until(() => s.done('image').length === 1, 1000);
    expect(s.violations).toEqual([]);
  });

  it('gives a borrowed card back as soon as its home generator has a job', () => {
    const s = sim().run(10);
    s.swarm.llm = { sessions: 12, gpus: null };
    s.until(() => ready(s).length === 3, 600);
    s.run(120);
    s.submit('image', 5);
    s.until(() => s.done('image').length === 1, 600);
    expect(s.loads('image')[0]?.gpus).toEqual([2]);
    expect(s.loads('image')[0]?.evict).toContain('llm@gpu2');
    expect(s.violations).toEqual([]);
  });

  it('keeps the swarm replicas while it lasts, and scales in after it ends', () => {
    const s = sim().run(10);
    s.swarm.llm = { sessions: 8, gpus: null };
    s.until(() => ready(s).length === 2, 600);
    // Idle for far longer than scale_in_idle_s: kept, the swarm still wants them.
    s.run(600);
    expect(ready(s)).toEqual([0, 1]);
    delete s.swarm.llm;
    s.run(400);
    expect(ready(s)).toEqual([0]);
  });
});
