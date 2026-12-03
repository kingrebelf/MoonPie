/**
 * Video on four GPUs: a group of four is taken when it costs nothing (`quad_when: free`) or only idle models
 * (`idle`); otherwise the model gets, or waits for, a pair exactly as before. Pure decisions on the simulator.
 */
import { describe, expect, it } from 'vitest';
import { ConfigSchema } from '@moonpie/shared';
import { parsePoolConfig } from '../../src/pool/config.js';
import { buildRegistry } from '../../src/pool/registry.js';
import type { ModelSpec } from '../../src/pool/types.js';
import { Sim, machine, model } from './sim.js';

/** The live layout: video may use every GPU, pairs across both PCIe bridges, never solo. */
const video = (overrides: Partial<ModelSpec> = {}): Partial<ModelSpec> => ({
  eligible: [2, 3, 1, 0],
  pairs: [[2, 3], [1, 2], [1, 3], [1, 0]],
  soloAfterS: -1,
  quads: [[2, 3, 1, 0]],
  quadWhen: 'free',
  vramMb: 24000,
  vramByGpu: {},
  ...overrides,
});

/** A machine where nothing is resident: every model loads on demand. */
const emptyMachine = (v: Partial<ModelSpec>): ModelSpec[] => [
  model('video', { kind: 'video', gpusPerReplica: 2, hostRamMb: 62000, idleTtlS: 1800, priority: 50, ...v }),
  model('image', { kind: 'image', eligible: [2, 1, 3, 0], vramMb: 22500, priority: 90, idleTtlS: 600 }),
  model('3d', { kind: '3d', eligible: [1, 2, 3, 0], vramMb: 24000, priority: 100, idleTtlS: 600 }),
];

describe('video on four GPUs', () => {
  it('takes all four when they are free', () => {
    const s = new Sim({ models: emptyMachine(video()), hostRamMb: 200000 });
    s.submit('video', 60);
    s.until(() => s.done('video').length === 1);
    expect(s.loads('video')).toHaveLength(1);
    expect(s.loads('video')[0]).toMatchObject({ gpus: [2, 3, 1, 0], evict: [] });
    expect(s.replica('video@gpu2+3+1+0')).toBeDefined();
    expect(s.violations).toEqual([]);
  });

  it('falls back to a pair at once when one of the four is taken (free: nothing is unloaded for four)', () => {
    const s = new Sim({ models: emptyMachine(video()), hostRamMb: 200000 });
    s.submit('3d', 5);
    s.until(() => s.done('3d').length === 1); // 3d now sits idle on GPU 1
    const asked = s.now;
    s.submit('video', 60);
    s.until(() => s.loads('video').length === 1);
    expect(s.loads('video')[0]).toMatchObject({ gpus: [2, 3], evict: [] });
    expect(s.now - asked).toBeLessThan(5);
    expect(s.replica('3d@gpu1')).toBeDefined(); // the idle model was left alone
    expect(s.violations).toEqual([]);
  });

  it('idle: unloads idle models for the four, but never drains a busy one', () => {
    const s = new Sim({ models: emptyMachine(video({ quadWhen: 'idle' })), hostRamMb: 200000 });
    s.submit('3d', 5);
    s.until(() => s.done('3d').length === 1);
    s.submit('video', 30);
    s.until(() => s.loads('video').length === 1);
    expect(s.loads('video')[0]).toMatchObject({ gpus: [2, 3, 1, 0], evict: ['3d@gpu1'] });
    s.until(() => s.done('video').length === 1);
    expect(s.violations).toEqual([]);

    const busy = new Sim({ models: emptyMachine(video({ quadWhen: 'idle' })), hostRamMb: 200000, tunables: { maxServiceS: 100000 } });
    busy.submit('3d', 2000);
    busy.run(30); // 3d is working on GPU 1
    busy.submit('video', 30);
    busy.until(() => busy.loads('video').length === 1);
    expect(busy.loads('video')[0]).toMatchObject({ gpus: [2, 3] }); // a pair now, not a wait for four
    expect(busy.running('3d')).toHaveLength(1);
  });

  it('never: pairs only', () => {
    const s = new Sim({ models: emptyMachine(video({ quadWhen: 'never' })), hostRamMb: 200000 });
    s.submit('video', 30);
    s.until(() => s.loads('video').length === 1);
    expect(s.loads('video')[0]).toMatchObject({ gpus: [2, 3] });
  });

  it('waits for a pair, never one GPU, when neither four nor a pair is free', () => {
    const s = new Sim({ models: emptyMachine(video({ pairs: [[2, 3]] })), hostRamMb: 200000, tunables: { maxServiceS: 100000 } });
    s.submit('image', 400); // lands on GPU 2 and keeps working
    s.run(30);
    const asked = s.now;
    s.submit('video', 30);
    s.run(200);
    expect(s.loads('video')).toEqual([]); // GPUs 3, 1 and 0 are free, but one GPU is not an option
    expect(s.decisions.find((entry) => entry.model === 'video')?.reason).toMatch(/GPU 2/);
    s.until(() => s.loads('video').length === 1);
    // Whatever freed GPU 2 (the image job ending, or its turn being up): a pair, never one GPU.
    expect(s.loads('video')[0]?.gpus).toEqual([2, 3]);
    expect(s.now - asked).toBeGreaterThan(200);
    expect(s.violations).toEqual([]);
  });

  it('the chat model resident on GPU 0 keeps video on a pair (the production layout)', () => {
    const s = new Sim({ models: machine({ video: video({ vramMb: 30000, vramByGpu: { 1: 24000 } }) }), hostRamMb: 200000 });
    s.run(120); // the LLM's minimum replica is up on GPU 0
    expect(s.replicasOf('llm').length).toBe(1);
    s.submit('video', 60);
    s.until(() => s.loads('video').length === 1);
    expect(s.loads('video')[0]?.gpus).toHaveLength(2);
    expect(s.replicasOf('llm').length).toBe(1);
    s.until(() => s.done('video').length === 1);
    expect(s.violations).toEqual([]);
  });

  it('after a failed load on four it stays on pairs for a while, then tries four again', () => {
    const s = new Sim({ models: emptyMachine(video()), hostRamMb: 200000 });
    s.state.quadAvoid = { video: s.now + 600 };
    s.submit('video', 30);
    s.until(() => s.loads('video').length === 1);
    expect(s.loads('video')[0]).toMatchObject({ gpus: [2, 3] });
    s.until(() => s.done('video').length === 1);
    s.until(() => s.replicasOf('video').length === 0, 4000); // idle return
    expect(s.now).toBeGreaterThan(600);
    s.submit('video', 30);
    s.until(() => s.loads('video').length === 2);
    expect(s.loads('video')[1]).toMatchObject({ gpus: [2, 3, 1, 0] });
  });

  it('a model without groups of four decides as it always did', () => {
    const plain = new Sim({ models: emptyMachine({ eligible: [2, 1], pairs: [[2, 1]], soloAfterS: 180, vramMb: 30000 }), hostRamMb: 200000 });
    plain.submit('video', 30);
    plain.until(() => plain.loads('video').length === 1);
    expect(plain.loads('video')[0]).toMatchObject({ gpus: [2, 1] });
  });
});

describe('registry: groups of four', () => {
  const build = (entry: Record<string, unknown>, gpus = [0, 1, 2, 3]) => {
    const pool = parsePoolConfig({ models: { video: entry } });
    return buildRegistry(ConfigSchema.parse({}), pool, { gpus, activated: new Set() }).models.video!;
  };

  it('defaults to the first four eligible GPUs for a worker that can run on four', () => {
    // The manifest's own eligible list has two GPUs: no group of four, as before.
    expect(build({}).quads).toBeUndefined();
    const live = build({ eligible: [2, 3, 1, 0], pairs: [[2, 3], [1, 2], [1, 3], [1, 0]], solo_after_s: -1 });
    expect(live).toMatchObject({ gpusPerReplica: 2, quads: [[2, 3, 1, 0]], quadWhen: 'free', soloAfterS: -1, maxReplicas: 1 });
    expect(live.pairs).toEqual([[2, 3], [1, 2], [1, 3], [1, 0]]);
  });

  it('takes the configured groups and rule, and drops impossible groups', () => {
    expect(build({ eligible: [2, 3, 1, 0], quads: [[1, 0, 2, 3]], quad_when: 'idle' })).toMatchObject({ quads: [[1, 0, 2, 3]], quadWhen: 'idle' });
    expect(build({ eligible: [2, 3, 1, 0], quads: [] }).quads).toBeUndefined();
    expect(build({ eligible: [2, 3, 1, 0], quads: [[2, 2, 1, 0]] }).quads).toBeUndefined();
    expect(build({ eligible: [2, 1, 0] }, [0, 1, 2]).quads).toBeUndefined(); // a three-GPU machine
    expect(() => parsePoolConfig({ models: { video: { quads: [[2, 3]] } } })).toThrow();
    expect(() => parsePoolConfig({ models: { video: { quad_when: 'sometimes' } } })).toThrow();
  });

  it('a one-GPU model never gets groups of four', () => {
    const pool = parsePoolConfig({ models: { image: { eligible: [2, 1, 3, 0], quads: [[2, 3, 1, 0]] } } });
    expect(buildRegistry(ConfigSchema.parse({}), pool, { gpus: [0, 1, 2, 3], activated: new Set() }).models.image!.quads).toBeUndefined();
  });
});
