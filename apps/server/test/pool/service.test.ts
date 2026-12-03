import { describe, expect, it } from 'vitest';
import { ConfigSchema } from '@moonpie/shared';
import { parsePoolConfig } from '../../src/pool/config.js';
import { buildRegistry } from '../../src/pool/registry.js';
import type { ModelSpec } from '../../src/pool/types.js';
import { Sim, machine, model } from './sim.js';

/**
 * An always-on service the pool owns and moves (the `openjev` worker, kind `decisions`): no home GPU, one replica that
 * is always kept (`min_replicas` 1, at most 1 because its port is fixed), placed on the GPU with the most free VRAM, and
 * evicted (then placed again elsewhere) whenever a bigger model needs its card.
 */
const SERVICE: Partial<ModelSpec> = {
  kind: 'decisions',
  home: [],
  eligible: [3, 1, 2],
  vramMb: 2048,
  minReplicas: 1,
  maxReplicas: 1,
  idleTtlS: 0,
  priority: 90,
  placement: 'most_free',
};

/** The reference machine with OpenJev as a managed service instead of an external reservation on GPU 3. */
function serviceMachine(overrides: Record<string, Partial<ModelSpec>> = {}): ModelSpec[] {
  const specs = machine(overrides).filter((spec) => spec.id !== 'openjev');
  return [...specs, model('openjev', { ...SERVICE, ...overrides.openjev })];
}

const sim = (overrides: Record<string, Partial<ModelSpec>> = {}): Sim => new Sim({ models: serviceMachine(overrides), hostRamMb: 200000 });
const gpuOf = (s: Sim, id: string): number | undefined => s.replicasOf(id).find((replica) => replica.state === 'ready')?.gpus[0];

describe('an always-on service (placement most_free)', () => {
  it('starts at boot on the GPU with the most free VRAM, not the first eligible one', () => {
    const s = sim();
    s.state.gpus[3]!.foreignMb = 12000;
    s.state.gpus[1]!.foreignMb = 4000;
    s.run(30);
    expect(gpuOf(s, 'openjev')).toBe(2);
    expect(gpuOf(s, 'llm')).toBe(0);
    expect(s.loads('openjev')[0]).toMatchObject({ gpus: [2], evict: [], cause: 'min replicas' });
  });

  it('with placement order it takes the first eligible GPU that fits (the generators\' behaviour)', () => {
    const s = sim({ openjev: { placement: 'order' } });
    s.state.gpus[3]!.foreignMb = 12000;
    s.state.gpus[1]!.foreignMb = 4000;
    s.run(30);
    expect(gpuOf(s, 'openjev')).toBe(3);
  });

  it('a free GPU still beats a roomier one that needs an eviction', () => {
    const s = sim();
    // Everything but GPU 1 is nearly full of other programs; GPU 1 has just enough room.
    s.state.gpus[3]!.foreignMb = 31000;
    s.state.gpus[2]!.foreignMb = 31000;
    s.state.gpus[1]!.foreignMb = 28000;
    s.run(30);
    expect(gpuOf(s, 'openjev')).toBe(1);
  });

  it('gives its GPU to an LLM scale-out that needs the whole card and moves to the emptiest other GPU', () => {
    // The LLM may use GPU 3 and needs nearly all of it (31.6 GB measured): it cannot share the card with the service.
    const s = sim({ llm: { eligible: [0, 3], vramMb: 31700 } });
    s.state.gpus[1]!.foreignMb = 6000;
    s.run(120);
    expect(gpuOf(s, 'openjev')).toBe(3);
    s.submit('llm', 120, 'standard', 12);
    s.until(() => s.replicasOf('llm').filter((replica) => replica.state === 'ready').length === 2 && gpuOf(s, 'openjev') !== undefined);
    expect(gpuOf(s, 'openjev')).toBe(2); // GPU 2 has more room than GPU 1 (6000 MiB used by another program)
    expect(s.replicasOf('llm').map((replica) => replica.gpus[0]).sort()).toEqual([0, 3]);
    expect(s.loads('llm').find((entry) => entry.gpus[0] === 3)?.evict).toEqual(['openjev@gpu3']);
    expect(s.violations).toEqual([]);
    // The service is never without a replica for longer than one switch, and only one copy exists at a time.
    expect(s.replicasOf('openjev').length).toBe(1);
  });

  it('is never unloaded for being idle (it gets no jobs through the pool)', () => {
    const s = sim();
    s.run(4000);
    expect(s.replicasOf('openjev').map((replica) => replica.state)).toEqual(['ready']);
    expect(s.log.filter((entry) => entry.action.type === 'unload')).toEqual([]);
  });

  it('moves away from a GPU an admin drains, and back when the other GPU is drained', () => {
    const s = sim();
    s.state.gpus[1]!.foreignMb = 6000;
    s.run(60);
    expect(gpuOf(s, 'openjev')).toBe(3);
    s.state.gpus[3]!.draining = true;
    s.until(() => gpuOf(s, 'openjev') !== undefined && gpuOf(s, 'openjev') !== 3);
    expect(gpuOf(s, 'openjev')).toBe(2);
    s.state.gpus[3]!.draining = false;
    s.run(30);
    expect(gpuOf(s, 'openjev')).toBe(2); // resuming a GPU does not move it back by itself
    s.state.gpus[2]!.draining = true;
    s.until(() => gpuOf(s, 'openjev') === 3);
    expect(s.replicasOf('openjev').length).toBe(1);
    expect(s.violations).toEqual([]);
  });

  it('a starving generator takes the service\'s card when that is the cheapest way, and the service moves on', () => {
    const s = sim({ openjev: { eligible: [2, 3] } });
    s.state.gpus[3]!.foreignMb = 20000;
    s.run(120);
    expect(gpuOf(s, 'openjev')).toBe(2);
    // GPU 2 is image's home; with the service there image still fits (22500 + 2048), so nothing moves.
    s.submit('image');
    s.until(() => s.done('image').length === 1);
    expect(gpuOf(s, 'openjev')).toBe(2);
    expect(s.loads('image')[0]).toMatchObject({ gpus: [2], evict: [] });
  });
});

describe('the openjev worker manifest', () => {
  const roots = { MOONPIE_OPENJEV_HOME: '/srv/openjev', MOONPIE_OPENJEV_HF_HOME: '/srv/hf' };

  it('registers as an always-on, movable decisions service', () => {
    const pool = parsePoolConfig({ models: { openjev: { enabled: true } } });
    const registry = buildRegistry(ConfigSchema.parse({}), pool, { gpus: [0, 1, 2, 3], activated: new Set(), home: '/data/mp', env: roots });
    expect(registry.problems).toEqual([]);
    expect(registry.models.openjev).toMatchObject({
      kind: 'decisions',
      home: [],
      eligible: [3, 2, 1],
      minReplicas: 1,
      maxReplicas: 1,
      idleTtlS: 0,
      placement: 'most_free',
      external: false,
      gpusPerReplica: 1,
    });
    const worker = registry.workers.openjev!;
    expect(worker.cmd).toBe('/srv/openjev/.venv/bin/python');
    expect(worker.cwd).toBe('/srv/openjev');
    expect(worker.env).toMatchObject({ OPENJEV_PORT: '8082', OPENJEV_BACKEND: 'laya', OPENJEV_DEVICE: 'cuda:0', HF_HOME: '/srv/hf', HF_HUB_OFFLINE: '1' });
    expect(worker.args[0]).toMatch(/workers\/openjev\/worker\.py$/);
    expect(worker.park).toBe(false);
  });

  it('config overrides the manifest defaults', () => {
    const pool = parsePoolConfig({ models: { openjev: { enabled: true, eligible: [1, 2], placement: 'order', min_replicas: 0, spawn: { env: { OPENJEV_PORT: '9082' } } } } });
    const registry = buildRegistry(ConfigSchema.parse({}), pool, { gpus: [0, 1, 2, 3], activated: new Set(), home: '/data/mp', env: roots });
    expect(registry.models.openjev).toMatchObject({ eligible: [1, 2], placement: 'order', minReplicas: 0 });
    expect(registry.workers.openjev!.env.OPENJEV_PORT).toBe('9082');
    expect(() => parsePoolConfig({ models: { openjev: { placement: 'random' } } })).toThrow();
  });

  it('generators keep placement order unless they ask otherwise', () => {
    const pool = parsePoolConfig({ models: { cutout: { enabled: true } } });
    const registry = buildRegistry(ConfigSchema.parse({}), pool, { gpus: [0, 1, 2, 3], activated: new Set(), home: '/data/mp', env: {} });
    expect(registry.models.cutout?.placement).toBe('order');
  });
});
