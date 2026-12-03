import { describe, expect, it } from 'vitest';
import type { ModelSpec } from '../../src/pool/types.js';
import { Sim, machine, model } from './sim.js';

/** A DeepSeek-style LLM with `split_gpus`: one replica over all four GPUs, as the registry builds it. */
const ds = (overrides: Partial<ModelSpec> = {}): ModelSpec =>
  model('ds', { kind: 'llm', home: [0, 1, 2, 3], eligible: [0, 1, 2, 3], gpusPerReplica: 2, pairs: [[0, 1, 2, 3]], soloAfterS: -1, vramMb: 27000, maxReplicas: 1, capacity: 1, priority: 60, idleTtlS: 900, exclusive: true, ...overrides });

const sim = (): Sim => new Sim({ models: [...machine(), ds()], hostRamMb: 200000 });
const ALL = 'ds@gpu0+1+2+3';

describe('a model split over a GPU group (DeepSeek mode)', () => {
  it('pinned, it waits for busy residents (never drains them), then takes every GPU of its group at once', () => {
    const s = sim().run(10);
    s.submit('3d', 300);
    s.until(() => s.running('3d').length === 1);
    s.state.pinned.push('ds');
    s.run(120);
    // 3D is still working on GPU 1: nothing was drained or cut off, and DeepSeek has not started.
    expect(s.replicasOf('ds')).toEqual([]);
    expect(s.replicasOf('3d')[0]?.state).toBe('ready');
    expect(s.log.some((entry) => entry.action.type === 'drain')).toBe(false);
    expect(s.decisions.find((decision) => decision.model === 'ds')?.reason).toMatch(/3d busy/);
    s.until(() => s.replica(ALL)?.state === 'ready');
    expect(s.done('3d')).toHaveLength(1);
    expect(s.loads('ds')).toHaveLength(1);
    expect(s.loads('ds')[0]?.gpus).toEqual([0, 1, 2, 3]);
    // The minimum LLM replica on GPU 0 gave its card up once idle, and nothing is over a GPU's size.
    expect(s.replicasOf('llm')).toEqual([]);
    expect(s.violations).toEqual([]);
  });

  it('pinned, no other model evicts it: a request for the home LLM of GPU 0 waits instead', () => {
    const s = sim().run(10);
    s.state.pinned.push('ds');
    s.until(() => s.replica(ALL)?.state === 'ready');
    s.run(600);
    s.submit('llm', 5, 'interactive');
    s.submit('image', 5, 'interactive');
    s.run(900);
    expect(s.replica(ALL)?.state).toBe('ready');
    expect(s.done('llm')).toEqual([]);
    expect(s.done('image')).toEqual([]);
    expect(s.decisions.find((decision) => decision.model === 'llm')?.reason).toMatch(/kept loaded/);
  });

  it('released, it leaves once idle and the always-on model comes back', () => {
    const s = sim().run(10);
    s.state.pinned.push('ds');
    s.until(() => s.replica(ALL)?.state === 'ready');
    s.run(120);
    s.state.pinned = [];
    s.until(() => s.replicasOf('llm').some((replica) => replica.state === 'ready'));
    expect(s.replicasOf('ds')).toEqual([]);
    expect(s.on(0)).toEqual(['llm:ready']);
    expect(s.violations).toEqual([]);
  });

  it('on demand, it keeps the group for its idle_ttl_s after its last request: the home LLM does not take GPU 0 back 60 s after the load (OPT-02)', () => {
    const s = sim().run(10);
    s.until(() => s.replica('llm@gpu0')?.state === 'ready');
    s.run(70);
    const [first] = s.submit('ds', 5);
    s.until(() => first!.finishedAt !== null);
    // Requests every 120 s: one load in all, and the LLM minimum waits.
    for (let round = 0; round < 4; round += 1) {
      s.run(120);
      const [next] = s.submit('ds', 5);
      s.until(() => next!.finishedAt !== null);
    }
    expect(s.loads('ds')).toHaveLength(1);
    expect(s.loads('llm')).toHaveLength(1);
    expect(s.decisions.find((decision) => decision.model === 'llm')?.reason).toMatch(/ds was used \d+ s ago; llm returns after \d+ s more/);
    const last = s.now;
    s.until(() => s.replicasOf('llm').some((replica) => replica.state === 'ready'), 1200);
    expect(s.now - last).toBeGreaterThanOrEqual(900);
    expect(s.violations).toEqual([]);
  });

  it('on demand, a request for the home LLM takes GPU 0 back from the idle group at once (OPT-02)', () => {
    const s = sim().run(10);
    s.until(() => s.replica('llm@gpu0')?.state === 'ready');
    s.run(70);
    const [deep] = s.submit('ds', 5);
    s.until(() => deep!.finishedAt !== null);
    s.run(70);
    const [chat] = s.submit('llm', 5);
    s.until(() => chat!.finishedAt !== null);
    expect(chat!.startedAt! - chat!.arrivedAt).toBeLessThan(40);
    expect(s.replicasOf('ds')).toEqual([]);
  });

  it('on demand (not pinned) it drains nobody: it waits until every resident of its GPUs is idle', () => {
    const s = sim().run(10);
    s.submit('image', 100);
    s.until(() => s.running('image').length === 1);
    s.run(70);
    s.submit('ds', 5);
    s.run(20);
    expect(s.log.filter((entry) => entry.action.type === 'drain')).toEqual([]);
    s.until(() => s.done('ds').length === 1);
    expect(s.done('image')).toHaveLength(1);
    expect(s.loads('ds')[0]?.gpus).toEqual([0, 1, 2, 3]);
  });
});
