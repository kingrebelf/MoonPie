import { describe, expect, it } from 'vitest';
import { decide } from '../../src/pool/decide.js';
import { DEFAULT_TUNABLES, type ModelSpec, type PoolState } from '../../src/pool/types.js';
import { Sim, machine, model, oneGpuMachine, twoGpuMachine } from './sim.js';

const sim = (overrides: Record<string, Partial<ModelSpec>> = {}, options: Partial<ConstructorParameters<typeof Sim>[0]> = {}): Sim =>
  new Sim({ models: machine(overrides), hostRamMb: 200000, ...options });

describe('placement', () => {
  it('loads min replicas at boot and everything else on demand, each on its home GPU', () => {
    const s = sim().run(10);
    expect(s.on(0)).toEqual(['llm:ready']);
    expect(s.on(1)).toEqual([]);
    s.submit('3d');
    s.submit('image');
    s.submit('cutout');
    s.submit('sound');
    s.submit('sound-sa3');
    s.until(() => s.done().length === 5);
    expect(s.on(1)).toEqual(['3d:ready']);
    expect(s.on(2)).toEqual(['cutout:ready', 'image:ready']);
    expect(s.on(3)).toEqual(['openjev:ready', 'sound-sa3:ready', 'sound:ready']);
    expect(s.violations).toEqual([]);
    // Home models have no idle TTL: they stay until the card is needed.
    s.run(4000);
    expect(s.on(2)).toEqual(['cutout:ready', 'image:ready']);
  });

  it('uses free VRAM before evicting anything, and co-locates small models', () => {
    const s = sim();
    s.submit('image');
    s.until(() => s.done('image').length === 1);
    s.submit('cutout');
    s.until(() => s.done('cutout').length === 1);
    expect(s.loads('cutout')[0]).toMatchObject({ gpus: [2], evict: [] });
    expect(s.log.filter((entry) => entry.action.type === 'unload')).toEqual([]);
  });

  it('respects per-GPU VRAM needs (the legacy GPU_NEEDS overrides)', () => {
    // 3D needs 30000 MiB in general but is known to fit GPU 3 in 22000 beside OpenJev.
    const s = sim();
    s.state.gpus[1]!.draining = true;
    s.state.gpus[2]!.draining = true;
    s.state.gpus[0]!.draining = true;
    s.submit('3d');
    s.until(() => s.done('3d').length === 1);
    expect(s.loads('3d')[0]?.gpus).toEqual([3]);
    expect(s.violations).toEqual([]);
  });

  it('a CPU model needs no GPU', () => {
    const s = new Sim({ models: [model('post', { gpusPerReplica: 0, eligible: [], hostRamMb: 8000 })], hostRamMb: 64000 });
    s.submit('post');
    s.until(() => s.done().length === 1);
    expect(s.replicasOf('post')[0]).toMatchObject({ id: 'post@cpu', gpus: [] });
  });
});

describe('borrowing and return', () => {
  it('borrows an idle GPU when the home GPU is busy, and gives it back when the home model has a job', () => {
    const s = sim({ '3d': { maxReplicas: 2 } });
    s.submit('3d', 200, 'standard', 3);
    // First replica at home (GPU 1); the queue is deeper than its slots, so a second borrows an idle GPU.
    s.until(() => s.replicasOf('3d').filter((r) => r.state === 'ready').length === 2);
    const borrowedGpu = s.replicasOf('3d').map((r) => r.gpus[0]).find((gpu) => gpu !== 1);
    expect(borrowedGpu).toBe(2);
    // The home model of GPU 2 gets a job: the borrowed replica drains (its job finishes) and hands the GPU over.
    s.run(30);
    s.state.gpus[3]!.draining = true; // no other free card: image must take its home back
    const before = s.now;
    s.submit('image', 5);
    s.tick();
    expect(s.replica('3d@gpu2')?.state).toBe('draining');
    expect(s.replica('3d@gpu2')?.busy).toBe(1);
    s.until(() => s.done('image').length === 1);
    const imageLoad = s.loads('image')[0]!;
    expect(imageLoad.gpus).toEqual([2]);
    expect(imageLoad.evict).toEqual(['3d@gpu2']);
    // It waited for the running 3D job; nothing was cut off.
    expect(s.jobs.filter((job) => job.model === '3d' && job.finishedAt !== null && job.finishedAt - job.startedAt! < 200)).toEqual([]);
    expect(imageLoad.t).toBeGreaterThan(before + 100);
    s.until(() => s.done('3d').length === 3);
    expect(s.violations).toEqual([]);
  });

  it('evicts a borrowed idle replica immediately for the home model', () => {
    const s = sim({}, { tunables: { minResidencyS: 0 } });
    s.state.gpus[1]!.draining = true; // send the avatar to GPU 2
    s.state.pinned.push('avatar');
    s.until(() => s.replica('avatar@gpu2')?.state === 'ready');
    s.state.pinned = [];
    s.submit('image', 5);
    s.tick();
    expect(s.log.at(-1)?.action).toMatchObject({ type: 'load', model: 'image', gpus: [2], evict: ['avatar@gpu2'] });
  });

  it('unloads an idle borrowed replica after its idle TTL', () => {
    const s = sim();
    s.submit('avatar', 10);
    s.until(() => s.done('avatar').length === 1);
    const finished = s.now;
    s.until(() => s.replicasOf('avatar').length === 0);
    expect(s.now - finished).toBeGreaterThanOrEqual(180);
    expect(s.now - finished).toBeLessThan(190);
    expect(s.log.at(-1)?.action).toMatchObject({ type: 'unload', cause: 'idle' });
  });
});

describe('eviction order', () => {
  it('evicts borrowed before home, then lowest priority, then least recently used, and only as much as needed', () => {
    const models = [
      model('big', { eligible: [0], vramMb: 20000 }),
      model('a', { home: [0], eligible: [0], vramMb: 8000, priority: 10 }),
      model('b', { home: [0], eligible: [0], vramMb: 8000, priority: 90 }),
      model('c', { eligible: [0], vramMb: 8000, priority: 99 }), // borrowed
      model('d', { home: [0], eligible: [0], vramMb: 8000, priority: 10 }),
    ];
    const s = new Sim({ gpus: 1, models, tunables: { minResidencyS: 0 } });
    for (const id of ['a', 'd', 'b', 'c']) {
      s.submit(id, 3);
      s.until(() => s.done(id).length === 1);
      s.run(5);
    }
    // 32768 total, 32000 in use. `big` needs 20000: three of the four must go.
    s.submit('big', 3);
    s.tick();
    const load = s.log.at(-1)!.action;
    // c is borrowed (first), then the two priority-10 models oldest first; b (priority 90) stays.
    expect(load).toMatchObject({ type: 'load', model: 'big', evict: ['c@gpu0', 'a@gpu0', 'd@gpu0'] });
    s.until(() => s.done('big').length === 1);
    expect(s.on(0)).toEqual(['b:ready', 'big:ready']);
    expect(s.violations).toEqual([]);
  });

  it('never evicts a replica that has running jobs', () => {
    const s = new Sim({ gpus: 1, models: [model('x', { home: [0], eligible: [0] }), model('y', { home: [0], eligible: [0] })], tunables: { minResidencyS: 0 } });
    s.submit('x', 50);
    s.run(20);
    s.submit('y', 5, 'interactive');
    s.run(10);
    expect(s.replica('x@gpu0')?.busy).toBe(1);
    expect(s.loads('y')).toEqual([]);
    expect(s.decisions[0]?.reason).toMatch(/waiting for GPU 0: x is finishing 1 job/);
    s.until(() => s.done('y').length === 1);
    expect(s.done('x')[0]!.finishedAt! - s.done('x')[0]!.startedAt!).toBe(50);
  });
});

describe('hysteresis', () => {
  const two = (): Sim => new Sim({ gpus: 1, models: [model('x', { home: [0], eligible: [0] }), model('y', { home: [0], eligible: [0] })], tunables: { minResidencyS: 60, maxServiceS: 300 } });

  it('a freshly loaded replica is not evicted for min_residency_s by the same class', () => {
    // Rotation would be due after 20 s, but the residency of 60 s comes first.
    const s = new Sim({ gpus: 1, models: [model('x', { home: [0], eligible: [0] }), model('y', { home: [0], eligible: [0] })], tunables: { minResidencyS: 60, maxServiceS: 20 } });
    s.submit('x', 5, 'standard', 100);
    s.until(() => s.replica('x@gpu0')?.state === 'ready');
    const loaded = s.now;
    s.submit('y', 5, 'standard');
    s.until(() => s.loads('y').length === 1);
    expect(s.now - loaded).toBeGreaterThanOrEqual(60);
    expect(s.now - loaded).toBeLessThan(70);
    // An idle replica with no work left is not protected: there is nothing to thrash.
    const t = two();
    t.submit('x', 5);
    t.until(() => t.done('x').length === 1);
    t.submit('y', 5);
    t.tick();
    expect(t.loads('y').length).toBe(1);
  });

  it('unless a higher class is waiting', () => {
    const s = two();
    s.submit('x', 5, 'batch', 3);
    s.until(() => s.replica('x@gpu0')?.state === 'ready');
    const loaded = s.now;
    s.submit('y', 5, 'interactive');
    s.until(() => s.loads('y').length === 1);
    expect(s.now - loaded).toBeLessThan(15);
    // x's running job finished first; its other jobs wait.
    expect(s.done('x').length).toBe(1);
    s.until(() => s.done().length === 4);
    expect(s.violations).toEqual([]);
  });

  it("the owner's waiting work outranks another user's in the same class (docs/ACCOUNTS.md)", () => {
    // Another user (rank 5) keeps x busy with interactive work; the owner (rank 0) asks for y in the same class.
    const s = two();
    s.submitRanked('x', 5, 'interactive', 3, 5);
    s.until(() => s.replica('x@gpu0')?.state === 'ready');
    const loaded = s.now;
    s.submitRanked('y', 5, 'interactive', 1, 0);
    s.until(() => s.loads('y').length === 1);
    // Without ranks this waits out the 60 s residency; the owner's request does not.
    expect(s.now - loaded).toBeLessThan(15);
    s.until(() => s.done().length === 4);
    expect(s.violations).toEqual([]);
  });

  it("another user's waiting work does not outrank the owner's in the same class", () => {
    const s = two();
    s.submitRanked('x', 5, 'interactive', 3, 0);
    s.until(() => s.replica('x@gpu0')?.state === 'ready');
    const loaded = s.now;
    s.submitRanked('y', 5, 'interactive', 1, 5);
    s.until(() => s.loads('y').length === 1);
    expect(s.now - loaded).toBeGreaterThanOrEqual(15);
  });

  it('does not thrash: two models with steady queues swap at most once per max_service_s', () => {
    const s = two();
    s.submit('x', 10, 'standard', 200);
    s.submit('y', 10, 'standard', 200);
    s.run(1800);
    const switches = s.loads().length;
    expect(switches).toBeGreaterThanOrEqual(5);
    expect(switches).toBeLessThanOrEqual(7);
  });
});

describe('rotation under two competing queues', () => {
  it('a long queue of one kind cannot hold a GPU forever while another kind waits', () => {
    const s = new Sim({ gpus: 1, models: [model('image', { home: [0], eligible: [0] }), model('sound', { eligible: [0] })], tunables: { minResidencyS: 60, maxServiceS: 120 } });
    s.submit('image', 20, 'standard', 100);
    s.run(30);
    const asked = s.now;
    s.submit('sound', 20, 'standard', 3);
    s.until(() => s.done('sound').length >= 1);
    const firstSound = s.done('sound')[0]!;
    // Rotated after max_service_s, not after the 2000 s the image queue would need.
    expect(firstSound.startedAt! - asked).toBeGreaterThanOrEqual(120);
    expect(firstSound.startedAt! - asked).toBeLessThan(120 + 20 + 15);
    expect(s.loads('sound')[0]?.cause).toMatch(/^rotation/);
    // And image gets it back the same way while sound still has work.
    s.submit('sound', 20, 'standard', 50);
    const imageDone = s.done('image').length;
    s.run(400);
    expect(s.done('image').length).toBeGreaterThan(imageDone);
    expect(s.loads().length).toBeGreaterThanOrEqual(3);
    expect(s.violations).toEqual([]);
  });

  it('rotates to the longest-waiting other model', () => {
    const s = new Sim({
      gpus: 1,
      models: [model('a', { home: [0], eligible: [0] }), model('b', { eligible: [0], priority: 99 }), model('c', { eligible: [0], priority: 1 })],
      tunables: { minResidencyS: 10, maxServiceS: 60 },
    });
    s.submit('a', 10, 'standard', 100);
    s.run(20);
    s.submit('c', 10, 'standard', 2);
    s.run(10);
    s.submit('b', 10, 'standard', 2);
    s.until(() => s.loads().length === 2);
    // c asked first: it wins although b has the higher priority (priority only breaks ties).
    expect(s.loads()[1]).toMatchObject({ gpus: [0] });
    expect(s.log.filter((entry) => entry.action.type === 'load')[1]?.action).toMatchObject({ model: 'c' });
  });
});

describe('video pair and solo fallback', () => {
  it('takes the pair when both GPUs can be freed', () => {
    const s = sim();
    s.submit('image', 5);
    s.submit('3d', 5);
    s.until(() => s.done().length === 2);
    s.run(70);
    s.submit('video', 60);
    s.until(() => s.done('video').length === 1);
    expect(s.loads('video')[0]).toMatchObject({ gpus: [2, 1] });
    expect(s.loads('video')[0]?.evict.sort()).toEqual(['3d@gpu1', 'image@gpu2']);
    expect(s.replica('video@gpu2+1')).toBeDefined();
    expect(s.violations).toEqual([]);
    // Idle return after 1800 s.
    s.until(() => s.replicasOf('video').length === 0, 2500);
  });

  it('waits for the partner, then runs solo after solo_after_s', () => {
    const s = sim({}, { tunables: { maxServiceS: 100000 } });
    // GPU 1 stays busy with a long 3D queue (same class), so the pair cannot form.
    s.submit('3d', 1000, 'standard', 3);
    s.run(70);
    const asked = s.now;
    s.submit('video', 60);
    s.run(100);
    expect(s.loads('video')).toEqual([]);
    expect(s.decisions.find((entry) => entry.model === 'video')?.reason).toMatch(/GPU 1/);
    s.until(() => s.loads('video').length === 1);
    expect(s.loads('video')[0]?.gpus).toEqual([2]);
    expect(s.now - asked).toBeGreaterThanOrEqual(180);
    expect(s.now - asked).toBeLessThan(190);
    s.until(() => s.done('video').length === 1);
  });

  it('only one video worker exists, and it needs the host RAM', () => {
    const s = sim({}, { hostRamMb: 50000 });
    s.submit('video', 10);
    s.run(300);
    expect(s.loads('video')).toEqual([]);
    expect(s.decisions.find((entry) => entry.model === 'video')?.reason).toMatch(/host RAM: only \d+ MiB available; video needs 62000 MiB/);
    s.state.hostRamAvailableMb = 120000;
    s.until(() => s.done('video').length === 1);
  });
});

describe('LLM elasticity', () => {
  it('scales out onto idle GPUs while the queue is deeper than the free slots, up to max_replicas', () => {
    const s = sim();
    s.run(10);
    s.submit('llm', 60, 'standard', 30);
    s.until(() => s.replicasOf('llm').filter((r) => r.state === 'ready').length === 3);
    expect(s.replicasOf('llm').map((r) => r.gpus[0]).sort()).toEqual([0, 1, 2]);
    expect(s.loads('llm').slice(1).every((load) => /scale out/.test(load.cause))).toBe(true);
    s.run(30);
    expect(s.replicasOf('llm').length).toBe(3); // never beyond max
    // The queue drains: the extras go back after scale_in_idle_s, the home replica stays.
    s.until(() => s.done('llm').length === 30);
    s.until(() => s.replicasOf('llm').length === 1, 400);
    expect(s.replica('llm@gpu0')?.state).toBe('ready');
    expect(s.log.filter((entry) => entry.action.type === 'unload').every((entry) => entry.action.type === 'unload' && /scale in/.test(entry.action.cause))).toBe(true);
    expect(s.violations).toEqual([]);
  });

  it('does not add a replica for a queue its free slots will absorb', () => {
    const s = sim();
    s.run(10);
    s.submit('llm', 5, 'standard', 4);
    s.run(60);
    expect(s.replicasOf('llm').length).toBe(1);
  });

  it('gives a borrowed GPU back under generator pressure, and never gives up its home minimum', () => {
    const s = sim();
    s.run(10);
    s.submit('llm', 300, 'standard', 40);
    s.until(() => s.replicasOf('llm').filter((r) => r.state === 'ready').length === 3);
    s.run(70);
    s.state.gpus[3]!.draining = true;
    s.submit('image', 10, 'standard', 2);
    s.submit('3d', 10, 'standard', 1);
    s.until(() => s.done('image').length === 2 && s.done('3d').length === 1, 1500);
    expect(s.loads('image')[0]).toMatchObject({ gpus: [2], evict: ['llm@gpu2'] });
    expect(s.loads('3d')[0]).toMatchObject({ gpus: [1], evict: ['llm@gpu1'] });
    // The LLM jobs that were running on the borrowed replicas finished; none was cut.
    expect(s.jobs.filter((job) => job.model === 'llm' && job.finishedAt !== null && job.finishedAt - job.startedAt! !== 300)).toEqual([]);
    expect(s.replica('llm@gpu0')?.state).toBe('ready');
    // Nothing could take GPU 0 from the LLM.
    expect(s.loads().filter((load) => load.gpus.includes(0) && load.cause !== 'min replicas')).toEqual([]);
    expect(s.violations).toEqual([]);
  });
});

describe('LLM model swap', () => {
  it('loads the second model on an idle GPU when there is one', () => {
    const s = sim();
    s.run(10);
    s.submit('llm-unc', 10);
    s.until(() => s.done('llm-unc').length === 1);
    expect(s.loads('llm-unc')[0]).toMatchObject({ gpus: [1], evict: [] });
    expect(s.replica('llm@gpu0')?.state).toBe('ready');
  });

  it('swaps on the home GPU when no other GPU is free, once the first model is idle, and swaps back', () => {
    const s = new Sim({
      gpus: 1,
      models: [
        model('llm', { kind: 'llm', home: [0], eligible: [0], vramMb: 30000, minReplicas: 1, capacity: 4, idleTtlS: 900 }),
        model('llm-unc', { kind: 'llm', home: [0], eligible: [0], vramMb: 30000, capacity: 4, idleTtlS: 900 }),
      ],
    });
    s.run(70);
    s.submit('llm', 30);
    s.run(5);
    s.submit('llm-unc', 10);
    s.until(() => s.done('llm-unc').length === 1);
    // It waited for the running request of the first model, then swapped.
    expect(s.done('llm')[0]!.finishedAt! - s.done('llm')[0]!.startedAt!).toBe(30);
    expect(s.loads('llm-unc')[0]?.evict).toEqual(['llm@gpu0']);
    // The default model comes back when the second is idle (after its residency).
    s.until(() => s.replica('llm@gpu0')?.state === 'ready');
    expect(s.replicasOf('llm-unc')).toEqual([]);
    expect(s.violations).toEqual([]);
  });

  it('is fair when both have queues', () => {
    const s = new Sim({
      gpus: 1,
      models: [
        model('llm', { kind: 'llm', home: [0], eligible: [0], vramMb: 30000, minReplicas: 1, capacity: 2, idleTtlS: 900 }),
        model('llm-unc', { kind: 'llm', home: [0], eligible: [0], vramMb: 30000, capacity: 2, idleTtlS: 900 }),
      ],
      tunables: { minResidencyS: 30, maxServiceS: 100 },
    });
    s.run(10);
    s.submit('llm', 10, 'standard', 200);
    s.submit('llm-unc', 10, 'standard', 200);
    s.run(1000);
    const a = s.done('llm').length;
    const b = s.done('llm-unc').length;
    expect(a).toBeGreaterThan(40);
    expect(b).toBeGreaterThan(40);
    expect(Math.max(a, b) / Math.min(a, b)).toBeLessThan(1.6);
  });
});

describe('external reservations and foreign VRAM', () => {
  it('reserves the VRAM of an external model and never unloads it', () => {
    const s = sim();
    // GPU 3: 32768 - 4600 (OpenJev) = 28168 usable. Sound (15500) + SA3 (3000) fit; 3D (22000 there) does not fit beside them.
    s.submit('sound', 5);
    s.submit('sound-sa3', 5);
    s.until(() => s.done().length === 2);
    s.state.gpus[0]!.draining = true;
    s.state.gpus[1]!.draining = true;
    s.state.gpus[2]!.draining = true;
    s.run(70);
    s.submit('3d', 5);
    s.until(() => s.done('3d').length === 1);
    expect(s.loads('3d')[0]?.gpus).toEqual([3]);
    expect(s.loads('3d')[0]?.evict).toEqual(['sound@gpu3']);
    expect(s.on(3)).toContain('openjev:ready');
    expect(s.violations).toEqual([]);
  });

  it('treats VRAM used by foreign processes as unavailable', () => {
    const s = sim();
    s.state.gpus[2]!.foreignMb = 15000; // somebody else's process
    s.submit('image', 5);
    s.until(() => s.done('image').length === 1);
    // 22500 does not fit beside 15000 foreign MiB on its home: it goes to the next eligible GPU.
    expect(s.loads('image')[0]?.gpus).toEqual([1]);
    // With every GPU taken by foreign processes the job waits and says why.
    const t = sim();
    for (const gpu of t.state.gpus) gpu.foreignMb = 20000;
    t.submit('image', 5);
    t.run(30);
    expect(t.loads('image')).toEqual([]);
    expect(t.decisions.find((entry) => entry.model === 'image')?.reason).toMatch(/GPU 2 has 12768 MiB usable \(20000 MiB used by other processes\); image needs 22500 MiB/);
    expect(t.violations).toEqual([]);
  });
});

describe('drain and resume of a GPU', () => {
  it('moves work off a draining GPU after its jobs finish and places nothing new there', () => {
    const s = sim();
    s.submit('image', 40, 'standard', 3);
    s.until(() => s.running('image').length === 1);
    s.state.gpus[2]!.draining = true;
    s.tick();
    expect(s.replica('image@gpu2')?.state).toBe('draining');
    s.until(() => s.done('image').length === 3);
    // The first job finished on GPU 2; the rest ran on a borrowed GPU.
    expect(s.loads('image').map((load) => load.gpus[0])).toEqual([2, 1]);
    expect(s.on(2)).toEqual([]);
    s.state.gpus[2]!.draining = false;
    s.submit('cutout', 5);
    s.until(() => s.done('cutout').length === 1);
    expect(s.loads('cutout')[0]?.gpus).toEqual([2]);
  });

  it('does not restore min replicas on a draining GPU', () => {
    const s = sim();
    s.run(10);
    s.state.gpus[0]!.draining = true;
    s.run(60);
    expect(s.on(0)).toEqual([]);
    // The LLM minimum is kept on another eligible GPU meanwhile.
    expect(s.replicasOf('llm').map((r) => r.gpus[0])).toEqual([1]);
  });
});

describe('load failure', () => {
  it('rolls back, avoids the GPU, retries elsewhere with backoff', () => {
    const s = sim({}, { backoffS: 30, avoidS: 600 });
    s.failLoads.set('image@2', 1);
    s.submit('image', 5);
    s.until(() => s.loads('image').length === 1);
    const failedAt = s.now;
    s.run(10);
    expect(s.replicasOf('image')).toEqual([]);
    expect(s.state.gpus[2]!.avoid.image).toBeGreaterThan(s.now);
    expect(s.decisions.find((entry) => entry.model === 'image')?.reason).toMatch(/retrying image in \d+ s after a failed load/);
    s.until(() => s.done('image').length === 1);
    expect(s.loads('image')[1]?.gpus).toEqual([1]); // not GPU 2: it is avoided for 10 minutes
    expect(s.loads('image')[1]!.t - failedAt).toBeGreaterThanOrEqual(30);
    expect(s.state.health.image).toBeUndefined(); // success clears the failure count
  });

  it('puts the evicted model back when the load that evicted it fails', () => {
    const s = new Sim({ gpus: 1, models: [model('x', { home: [0], eligible: [0], minReplicas: 1 }), model('y', { home: [0], eligible: [0] })], tunables: { minResidencyS: 0 } });
    s.run(20);
    s.failLoads.set('y@0', 5);
    s.submit('y', 5);
    s.run(40);
    // y failed and now avoids GPU 0; x (min replicas) is restored.
    expect(s.on(0)).toEqual(['x:ready']);
    expect(s.loads('x').length).toBe(2);
  });

  it('marks the model unhealthy after N failures and says why', () => {
    const s = sim({}, { backoffS: 5, avoidS: 0, maxFailures: 3 });
    s.failLoads.set('image@2', 99);
    s.submit('image', 5);
    s.run(200);
    expect(s.loads('image').length).toBe(3);
    expect(s.state.health.image).toMatchObject({ unhealthy: true, failures: 3 });
    expect(s.decisions.find((entry) => entry.model === 'image')?.reason).toMatch(/image is unhealthy: load failed on GPU 2/);
  });
});

describe('host RAM gate', () => {
  it('counts loads in flight and keeps the reserve', () => {
    const models = [model('a', { home: [0], eligible: [0], hostRamMb: 20000 }), model('b', { home: [1], eligible: [1], hostRamMb: 20000 })];
    const s = new Sim({ gpus: 2, models, hostRamMb: 40000, tunables: { hostRamReserveMb: 4096 }, loadS: { a: 20, b: 20 } });
    s.submit('a', 5);
    s.submit('b', 5);
    s.tick();
    // 40000 available: a takes 20000 (in flight), b would leave under the 4096 reserve.
    expect(s.loads().length).toBe(1);
    expect(s.decisions[0]?.reason).toMatch(/host RAM: only 20000 MiB available; b needs 20000 MiB/);
  });

  it('is skipped when available RAM is unknown', () => {
    const s = new Sim({ gpus: 1, models: [model('a', { home: [0], eligible: [0], hostRamMb: 999999 })], hostRamMb: null });
    s.submit('a', 5);
    s.until(() => s.done().length === 1);
  });
});

describe('admin pins and purity', () => {
  it('a pinned model is loaded and kept; unpinning lets it go when its GPU is needed', () => {
    const s = sim();
    s.state.pinned.push('image');
    s.run(20);
    expect(s.replica('image@gpu2')?.state).toBe('ready');
    expect(s.loads('image')[0]?.cause).toBe('pinned by an admin');
  });

  it('is a pure function: same input, same output, input untouched', () => {
    const s = sim();
    s.submit('image', 50, 'standard', 3);
    s.submit('video', 50);
    s.submit('llm', 50, 'batch', 20);
    s.run(40);
    const state: PoolState = JSON.parse(JSON.stringify(s.state));
    const frozen = JSON.stringify(state);
    const first = decide(state, s.now + 1, DEFAULT_TUNABLES);
    const second = decide(state, s.now + 1, DEFAULT_TUNABLES);
    expect(JSON.stringify(state)).toBe(frozen);
    expect(second).toEqual(first);
  });

  it('acts on nothing while a GPU is mid-switch', () => {
    const s = sim();
    s.submit('image', 5);
    s.tick(); // image@gpu2 is loading
    s.submit('cutout', 5);
    s.tick();
    // Cutout fits GPU 2 beside image, but GPU 2 is loading: it does not grab another GPU's home, it waits a moment.
    expect(s.loads('cutout').every((load) => load.gpus[0] !== 2 || load.t > s.loads('image')[0]!.t)).toBe(true);
    s.until(() => s.done().length === 2);
    expect(s.violations).toEqual([]);
  });
});

describe('small machines: taking turns with the minimum replica of the LLM', () => {
  const LOAD = { llm: 30, image: 15, '3d': 20, sound: 10, cutout: 3 };
  const one = (options: Partial<ConstructorParameters<typeof Sim>[0]> = {}): Sim => new Sim({ gpus: 1, vramMb: 24576, models: oneGpuMachine(), loadS: LOAD, ...options });
  const two = (options: Partial<ConstructorParameters<typeof Sim>[0]> = {}): Sim => new Sim({ gpus: 2, vramMb: 24576, models: twoGpuMachine(), loadS: LOAD, ...options });
  const lastUnloadOf = (s: Sim, id: string): number => s.log.findLast((entry) => (entry.action.type === 'load' && entry.action.evict.includes(id)) || (entry.action.type === 'unload' && entry.action.replica === id))?.t ?? -1;

  it('one GPU: an idle LLM gives the card to a waiting generator after min_yield_idle_s, then comes back', () => {
    const s = one();
    s.until(() => s.replica('llm@gpu0')?.state === 'ready');
    // The LLM has just answered a request: it is not idle long enough yet (an agent between two calls looks like this).
    s.run(100);
    const [chat] = s.submit('llm', 5);
    s.until(() => chat!.finishedAt !== null);
    const idleSince = s.now;
    const [picture] = s.submit('image', 10);
    s.run(5);
    expect(s.loads('image')).toEqual([]);
    expect(s.decisions.find((entry) => entry.model === 'image')?.reason).toMatch(/llm keeps its minimum replica here until it has been idle for \d+ s more/);
    s.until(() => s.loads('image').length === 1);
    expect(s.now - idleSince).toBeGreaterThanOrEqual(20);
    expect(s.now - idleSince).toBeLessThanOrEqual(22);
    expect(s.loads('image')[0]).toMatchObject({ gpus: [0], evict: ['llm@gpu0'] });
    s.until(() => picture!.finishedAt !== null);
    // The LLM (min_replicas 1) returns by itself once the generator has been idle for min_return_idle_s (300 s), so a
    // second picture soon after the first finds the card still loaded.
    s.until(() => s.replica('llm@gpu0')?.state === 'ready', 400);
    expect(s.loads('llm')[1]!.t - picture!.finishedAt!).toBeGreaterThanOrEqual(300);
    expect(s.loads('llm')[1]!.t - picture!.finishedAt!).toBeLessThanOrEqual(302);
    expect(s.loads().length).toBe(3);
    expect(s.violations).toEqual([]);
  });

  it('one GPU: the LLM minimum waits for the visitor to be idle min_return_idle_s, not just past its residency (OPT-02)', () => {
    const s = one();
    s.until(() => s.replica('llm@gpu0')?.state === 'ready');
    s.run(100);
    const [picture] = s.submit('image', 10);
    s.until(() => picture!.finishedAt !== null);
    const done = s.now;
    s.run(100);
    // Past image's residency and idle, but used 100 s ago: the LLM's seat waits, and says why.
    expect(s.loads('llm')).toHaveLength(1);
    expect(s.replica('image@gpu0')?.state).toBe('ready');
    expect(s.decisions.find((entry) => entry.model === 'llm')?.reason).toMatch(/image was used \d+ s ago; llm returns after \d+ s more/);
    // A second picture inside that time needs no load.
    const [again] = s.submit('image', 10);
    s.until(() => again!.finishedAt !== null);
    expect(s.loads('image')).toHaveLength(1);
    const lastUse = s.now;
    s.until(() => s.loads('llm').length === 2, 400);
    expect(s.loads('llm')[1]!.t - lastUse).toBeGreaterThanOrEqual(300);
    expect(s.loads('llm')[1]!.t - lastUse).toBeLessThanOrEqual(302);
    expect(s.loads('llm')[1]!.t - done).toBeGreaterThan(300);
    expect(s.violations).toEqual([]);
  });

  it('one GPU: a waiting request for the home model still takes the card back at once (OPT-02)', () => {
    const s = one();
    s.until(() => s.replica('llm@gpu0')?.state === 'ready');
    s.run(100);
    const [picture] = s.submit('image', 10);
    s.until(() => picture!.finishedAt !== null);
    s.run(70);
    const [chat] = s.submit('llm', 5);
    s.tick();
    expect(s.loads('llm')[1]).toMatchObject({ gpus: [0], evict: ['image@gpu0'] });
    s.until(() => chat!.finishedAt !== null);
    expect(chat!.startedAt! - chat!.arrivedAt).toBeLessThan(2 + 30 + 5);
  });

  it('one GPU: return_idle_s of the visitor, its idle TTL, and min_return_idle_s 0 shorten the stay; an admin pin does not wait (OPT-02)', () => {
    const returnAfter = (options: { tunables?: Partial<typeof DEFAULT_TUNABLES>; image?: Partial<ModelSpec>; pin?: boolean }): number => {
      const models = oneGpuMachine().map((spec) => {
        if (spec.id === 'image') return { ...spec, ...options.image };
        if (spec.id === 'llm' && options.pin) return { ...spec, minReplicas: 0 };
        return spec;
      });
      const s = one({ models, ...(options.tunables ? { tunables: options.tunables } : {}) });
      s.run(100);
      const [picture] = s.submit('image', 10);
      s.until(() => picture!.finishedAt !== null);
      s.run(60);
      const at = picture!.finishedAt!;
      if (options.pin) s.state.pinned.push('llm');
      s.until(() => s.loads('llm').some((load) => load.t > at), 1000);
      return s.loads('llm').find((load) => load.t > at)!.t - at;
    };
    expect(returnAfter({})).toBeGreaterThanOrEqual(300);
    expect(returnAfter({ image: { returnIdleS: 120 } })).toBeGreaterThanOrEqual(120);
    expect(returnAfter({ image: { returnIdleS: 120 } })).toBeLessThan(125);
    // The visitor's own idle TTL is shorter: it is unloaded by it, and the LLM comes back then.
    expect(returnAfter({ image: { idleTtlS: 90 } })).toBeLessThan(95);
    // min_return_idle_s 0: the previous rule (back once the visitor is idle and past min_residency_s).
    expect(returnAfter({ tunables: { minReturnIdleS: 0 } })).toBeLessThan(62);
    // An admin's "keep loaded" is a minimum with nothing waiting, but it does not wait for the visitor.
    expect(returnAfter({ pin: true })).toBeLessThan(62);
  });

  it('one GPU: a busy LLM is rotated out after max_service_s, never interrupted, and is back for its next request', () => {
    const s = one({ tunables: { maxServiceS: 120 } });
    s.until(() => s.replica('llm@gpu0')?.state === 'ready');
    const keepBusy = (ticks: number): void => {
      for (let tick = 0; tick < ticks; tick += 1) {
        // An agent: the next call follows the previous one within a second or two.
        if (s.running('llm').length === 0 && s.waiting('llm').length === 0 && tick % 2 === 0) s.submit('llm', 6);
        s.tick();
      }
    };
    keepBusy(200);
    const asked = s.now;
    const pictures = s.submit('image', 10, 'standard', 2);
    keepBusy(100);
    expect(s.loads('image')).toEqual([]);
    expect(s.decisions.find((entry) => entry.model === 'image')?.reason).toMatch(/llm busy \(1 job\); rotation in \d+ s|llm keeps its minimum replica here until/);
    keepBusy(400);
    expect(pictures.every((job) => job.finishedAt !== null)).toBe(true);
    const waited = pictures[0]!.startedAt! - asked;
    expect(waited).toBeGreaterThanOrEqual(120);
    expect(waited).toBeLessThan(120 + 6 + 2 + 15 + 5); // rotation + the running call + unload + image load
    expect(s.log.find((entry) => entry.action.type === 'drain')?.action).toMatchObject({ replica: 'llm@gpu0', forModel: 'image', cause: expect.stringMatching(/^rotation/) });
    // The agent got its model back: it kept finishing calls after the pictures (the simulator throws on any interrupted job).
    expect(s.done('llm').some((job) => job.startedAt! > pictures[1]!.finishedAt!)).toBe(true);
    expect(s.loads().length).toBe(3);
    expect(s.violations).toEqual([]);
  });

  it('one GPU: a generator flood and a trickle of LLM requests take turns without thrashing', () => {
    const s = one();
    s.run(40);
    const ticks = 3600;
    for (let tick = 0; tick < ticks; tick += 1) {
      if (s.waiting('image').length < 5) s.submit('image', 12, 'standard', 5);
      if (tick % 15 === 0) s.submit('llm', 4);
      s.tick();
    }
    // Both keep being served.
    expect(s.done('image').length).toBeGreaterThan(25);
    expect(s.done('llm').length).toBeGreaterThan(200);
    // Bounded waits: an LLM request at most one generator turn (residency + its job + the loads), a picture at most one rotation.
    const waits = (id: string): number[] => s.jobs.filter((job) => job.model === id && job.startedAt !== null).map((job) => job.startedAt! - job.arrivedAt);
    expect(Math.max(...waits('llm'))).toBeLessThan(60 + 12 + 2 + 30 + 20);
    // A picture waits for the pictures ahead of it, so look at how long the queue as a whole went unserved.
    const starts = s.jobs.filter((job) => job.model === 'image' && job.startedAt !== null).map((job) => job.startedAt!).sort((a, b) => a - b);
    const gaps = starts.slice(1).map((start, index) => start - (starts[index] as number));
    expect(Math.max(...gaps)).toBeLessThan(300 + 60 + 30 + 2 + 15 + 12);
    // No thrash: each turn lasts at least min_residency_s, so at most one switch per residency (in fact far fewer).
    expect(s.loads().length).toBeLessThanOrEqual(Math.floor(ticks / 60));
    expect(s.loads().length).toBeGreaterThanOrEqual(8);
    // A turn of the generator is never cut inside its residency while it has work.
    for (const load of s.loads('image')) {
      const gone = s.log.find((entry) => entry.t > load.t && entry.action.type === 'drain' && entry.action.replica === 'image@gpu0');
      if (gone) expect(gone.t - load.t).toBeGreaterThanOrEqual(60);
    }
    expect(s.violations).toEqual([]);
  });

  it('one GPU: classes still count: interactive work overtakes a batch queue in both directions', () => {
    const s = one();
    s.until(() => s.replica('llm@gpu0')?.state === 'ready');
    s.run(70);
    s.submit('llm', 20, 'batch', 30);
    s.run(10);
    const [picture] = s.submit('image', 10, 'interactive');
    s.until(() => picture!.startedAt !== null);
    // The four running calls finish (20 s), then unload + load: no waiting for a rotation.
    expect(picture!.startedAt! - picture!.arrivedAt).toBeLessThan(20 + 2 + 15 + 5);
    // The picture queue goes on at standard class; an interactive LLM request takes the card back inside its residency.
    s.submit('image', 10, 'standard', 20);
    s.run(3);
    const [chat] = s.submit('llm', 5, 'interactive');
    s.until(() => chat!.startedAt !== null);
    expect(chat!.startedAt! - chat!.arrivedAt).toBeLessThan(10 + 2 + 30 + 5);
    expect(s.violations).toEqual([]);
  });

  it('one GPU: a pinned LLM never yields', () => {
    const s = one({ tunables: { maxServiceS: 60 } });
    s.state.pinned.push('llm');
    s.run(100);
    s.submit('image', 10);
    s.run(600);
    expect(s.loads('image')).toEqual([]);
    expect(s.decisions.find((entry) => entry.model === 'image')?.reason).toMatch(/llm is pinned here by an admin/);
  });

  it('one GPU: generators also take turns with each other, and small ones share the card', () => {
    const s = one();
    s.run(100);
    s.submit('image', 10, 'standard', 3);
    s.submit('cutout', 3, 'standard', 3);
    s.submit('3d', 40, 'standard', 2);
    s.submit('sound', 10, 'standard', 2);
    s.until(() => s.jobs.every((job) => job.finishedAt !== null), 3000);
    // Cutout (2 GB) ran beside image instead of taking a turn of its own.
    expect(s.loads('cutout')[0]?.evict).toEqual([]);
    s.until(() => s.replica('llm@gpu0')?.state === 'ready', 400);
    expect(s.violations).toEqual([]);
  });

  it('two GPUs: the LLM minimum is the last resort, not the first choice', () => {
    const s = two();
    s.until(() => s.replica('llm@gpu0')?.state === 'ready');
    s.run(100);
    // GPU 1 is free: 3D goes there.
    s.submit('3d', 20);
    s.until(() => s.done('3d').length === 1);
    expect(s.loads('3d')[0]).toMatchObject({ gpus: [1], evict: [] });
    s.run(70);
    // GPU 1 holds an idle 3D, GPU 0 an idle LLM: sound evicts the idle generator, not the LLM.
    s.submit('sound', 10);
    s.until(() => s.done('sound').length === 1);
    expect(s.loads('sound')[0]).toMatchObject({ gpus: [1], evict: ['3d@gpu1'] });
    expect(s.loads('llm').length).toBe(1);
    expect(s.violations).toEqual([]);
  });

  it('two GPUs: with the other card held by a busy home model, a waiting generator gets the idle LLM card, and the LLM returns on demand', () => {
    const s = two();
    s.until(() => s.replica('llm@gpu0')?.state === 'ready');
    s.run(100);
    s.submit('image', 15, 'standard', 60); // GPU 1 is busy at home for 15 minutes
    s.run(30);
    const [asset] = s.submit('3d', 40);
    s.until(() => asset!.startedAt !== null);
    // Not after a rotation with image (300 s): the idle LLM yields GPU 0 at once.
    expect(asset!.startedAt! - asset!.arrivedAt).toBeLessThan(2 + 20 + 5);
    expect(s.loads('3d')[0]).toMatchObject({ gpus: [0], evict: ['llm@gpu0'] });
    s.submit('3d', 40, 'standard', 3);
    const [chat] = s.submit('llm', 5);
    s.until(() => chat!.finishedAt !== null);
    // Back on its home GPU after the visitor's residency and running job, well before 3D's queue is empty.
    expect(chat!.replica).toBe('llm@gpu0');
    expect(chat!.startedAt! - chat!.arrivedAt).toBeLessThan(60 + 40 + 2 + 30 + 5);
    expect(lastUnloadOf(s, '3d@gpu0')).toBeGreaterThan(0);
    expect(s.waiting('3d').length).toBeGreaterThan(0);
    s.until(() => s.jobs.every((job) => job.finishedAt !== null), 4000);
    expect(s.violations).toEqual([]);
  });

  it('four GPUs: a home model that can have its own card back does not touch the idle LLM', () => {
    const s = sim();
    s.run(100);
    // Image borrows GPU 1 (its home GPU 2 is being drained) and keeps it busy.
    s.state.gpus[2]!.draining = true;
    s.state.gpus[3]!.draining = true;
    s.submit('image', 120);
    s.until(() => s.replica('image@gpu1')?.busy === 1);
    s.run(70);
    s.submit('3d', 20);
    s.until(() => s.loads('3d').length === 1);
    // 3D waited for its home GPU (drain of the borrower) although evicting the idle LLM on GPU 0 was possible at once.
    expect(s.loads('3d')[0]?.gpus).toEqual([1]);
    expect(s.now - s.jobs.find((job) => job.model === '3d')!.arrivedAt).toBeGreaterThan(40);
    expect(s.loads('llm').length).toBe(1);
    expect(s.replica('llm@gpu0')?.state).toBe('ready');
    s.until(() => s.jobs.every((job) => job.finishedAt !== null), 3000);
    expect(s.violations).toEqual([]);
  });
});

describe('warm start (OPT-05)', () => {
  const warm = { warmStart: true };
  const warmSim = (overrides: Record<string, Partial<ModelSpec>> = { image: warm, sound: warm }, options: Partial<ConstructorParameters<typeof Sim>[0]> = {}): Sim => {
    const s = sim(overrides, { loadS: { llm: 30, image: 40, sound: 80, '3d': 20 }, ...options });
    s.state.startedAt = s.now;
    return s;
  };

  it('after warm_start_delay_s, loads each warm-start model on free home VRAM, one at a time, the LLM minimum first', () => {
    const s = warmSim();
    s.run(59);
    expect(s.loads('image')).toEqual([]);
    s.until(() => s.replica('image@gpu2')?.state === 'ready' && s.replica('sound@gpu3')?.state === 'ready', 400);
    const [image] = s.loads('image');
    const [sound] = s.loads('sound');
    expect(image).toMatchObject({ gpus: [2], evict: [], cause: 'warm start' });
    expect(sound).toMatchObject({ gpus: [3], evict: [], cause: 'warm start' });
    expect(image!.t - 1000).toBeGreaterThanOrEqual(60);
    // Staggered: the second starts only after the first (and the LLM's minimum) finished loading.
    expect(s.loads('llm')[0]!.t).toBeLessThan(image!.t);
    expect(Math.abs(sound!.t - image!.t)).toBeGreaterThanOrEqual(40);
    // Models without the flag, and the flag on a model with an idle TTL, load nothing.
    expect(s.loads('cutout')).toEqual([]);
    expect(s.loads('3d')).toEqual([]);
    // It stays like any home replica with no idle TTL, and serves the first job at once.
    s.run(4000);
    expect(s.loads('image')).toHaveLength(1);
    const [job] = s.submit('image', 5);
    s.tick();
    expect(job!.startedAt).not.toBeNull();
    expect(s.violations).toEqual([]);
  });

  it('never evicts or drains: an occupied home GPU stays as it is, and so does a drained one', () => {
    const s = warmSim({ image: warm, sound: warm, '3d': { home: [], eligible: [2] } });
    s.state.gpus[3]!.draining = true;
    s.submit('3d', 30);
    s.run(200);
    // 3D borrowed GPU 2 before the delay and went idle: image does not evict it.
    expect(s.replica('3d@gpu2')?.state).toBe('ready');
    expect(s.loads('image')).toEqual([]);
    expect(s.loads('sound')).toEqual([]);
    expect(s.log.filter((entry) => entry.action.type === 'unload' || entry.action.type === 'drain')).toEqual([]);
    expect(s.decisions.filter((entry) => entry.model === 'image' || entry.model === 'sound')).toEqual([]);
  });

  it('does not take a GPU a waiting model is about to get (a drain hand-over), nor run while any job waits', () => {
    // Video (pair 2 + 1) waits for busy 3D on GPU 1 to finish; GPU 2 is free, and the hand-over will need it.
    const s = warmSim({ image: warm });
    s.submit('3d', 400);
    s.until(() => s.running('3d').length === 1);
    s.submit('video', 10);
    s.run(150);
    expect(s.loads('image')).toEqual([]);
    expect(s.decisions.find((entry) => entry.model === 'video')?.reason).toMatch(/3d is finishing 1 job/);
    s.until(() => s.done('video').length === 1, 600);
    expect(s.loads('video')[0]?.gpus).toEqual([2, 1]);
    expect(s.violations).toEqual([]);
  });

  it('respects the host-RAM gate, quietly', () => {
    const s = warmSim({ image: { warmStart: true, hostRamMb: 199_000 } });
    s.run(300);
    expect(s.loads('image')).toEqual([]);
    expect(s.decisions.filter((entry) => entry.model === 'image')).toEqual([]);
  });

  it('yields like any idle home replica, and does not come back while its model has a replica elsewhere', () => {
    const s = warmSim({ image: warm }, { tunables: { minResidencyS: 0 } });
    s.until(() => s.replica('image@gpu2')?.state === 'ready', 400);
    // Video needs GPU 2 + 1: the idle warm image is evicted for the waiting job.
    s.submit('video', 30);
    s.until(() => s.done('video').length === 1);
    expect(s.loads('video')[0]).toMatchObject({ gpus: [2, 1], evict: ['image@gpu2'] });
    // Video leaves after its idle TTL; image warms back onto its home GPU (one more load, no churn).
    s.until(() => s.replicasOf('video').length === 0, 2500);
    s.until(() => s.replica('image@gpu2')?.state === 'ready', 200);
    s.run(1000);
    expect(s.loads('image')).toHaveLength(2);
    expect(s.violations).toEqual([]);
  });

  it('is off without the flag, and adds no switch under load (soak)', () => {
    const plain = sim().run(600);
    expect(plain.loads().map((load) => load.cause)).toEqual(['min replicas']);
    const s = warmSim();
    s.run(400);
    const before = s.loads().length;
    for (let tick = 0; tick < 1800; tick += 1) {
      if (s.waiting('image').length < 3) s.submit('image', 8, 'standard', 2);
      if (s.waiting('sound').length < 2) s.submit('sound', 20);
      s.tick();
    }
    expect(s.loads().length).toBe(before);
    expect(s.violations).toEqual([]);
  });
});

describe('idle TTL that follows use (OPT-F03)', () => {
  const follow = { idleFollowsUse: true };

  it('off (default): an idle borrowed replica leaves after its idle TTL although nobody wants its GPU', () => {
    expect(DEFAULT_TUNABLES.idleFollowsUse).toBe(false);
    const s = sim();
    s.submit('avatar', 10);
    s.until(() => s.done('avatar').length === 1);
    s.run(200);
    expect(s.replicasOf('avatar')).toEqual([]);
  });

  it('on: the idle replica stays past its TTL while no other model wants its GPU and RAM is plentiful', () => {
    const s = sim({}, { tunables: follow });
    s.submit('avatar', 10);
    s.until(() => s.done('avatar').length === 1);
    s.run(3000);
    expect(s.replicasOf('avatar').map((replica) => replica.state)).toEqual(['ready']);
    expect(s.log.filter((entry) => entry.action.type === 'unload')).toEqual([]);
    // Its next request is served without a load.
    const [job] = s.submit('avatar', 10);
    s.tick();
    expect(job!.startedAt).not.toBeNull();
    expect(s.loads('avatar')).toHaveLength(1);
  });

  it('on: another model asking for one of its GPUs ends the stay', () => {
    const s = sim({}, { tunables: { ...follow, minResidencyS: 0 } });
    s.submit('avatar', 10);
    s.until(() => s.done('avatar').length === 1);
    const gpu = s.replicasOf('avatar')[0]!.gpus[0]!;
    s.run(1000);
    // 3D is at home on GPU 1, image on GPU 2: whichever card the avatar holds, its home model asks for it.
    const claimant = gpu === 1 ? '3d' : 'image';
    s.submit(claimant, 10);
    s.until(() => s.done(claimant).length === 1, 400);
    // The claimant may land on a free card first; the idle avatar past its TTL still leaves (it was asked for).
    expect(s.replicasOf('avatar')).toEqual([]);
    expect(s.loads(claimant)).toHaveLength(1);
    expect(s.violations).toEqual([]);
  });

  it('on: a model waiting for any GPU the idle replica holds makes it leave by its TTL, even if the waiter lands elsewhere', () => {
    const s = sim({ cutout: { home: [], eligible: [1, 2] } }, { tunables: follow });
    s.submit('avatar', 10);
    s.until(() => s.done('avatar').length === 1);
    s.run(1000);
    s.submit('cutout', 30);
    s.tick();
    expect(s.log.some((entry) => entry.action.type === 'unload' && entry.action.replica.startsWith('avatar@') && entry.action.cause === 'idle')).toBe(true);
  });

  it('on: tight host RAM unloads idle replicas past their TTL as before', () => {
    const s = sim({}, { tunables: { ...follow, hostRamReserveMb: 4096, idleFollowRamFloorMb: 16384 } });
    s.submit('avatar', 10);
    s.until(() => s.done('avatar').length === 1);
    s.run(1000);
    expect(s.replicasOf('avatar')).toHaveLength(1);
    s.state.hostRamAvailableMb = 12000;
    s.run(5);
    expect(s.replicasOf('avatar')).toEqual([]);
    expect(s.log.at(-1)?.action).toMatchObject({ type: 'unload', cause: 'idle' });
  });

  it('on: extra LLM replicas stay after the queue drains while their GPUs are uncontended, and leave for a generator', () => {
    const s = sim({}, { tunables: { ...follow, minResidencyS: 0 } });
    s.submit('llm', 30, 'standard', 16);
    s.until(() => s.replicasOf('llm').length === 3);
    s.until(() => s.done('llm').length === 16);
    s.run(1000);
    expect(s.replicasOf('llm')).toHaveLength(3);
    s.submit('image', 10);
    s.until(() => s.done('image').length === 1, 400);
    expect(s.replicasOf('llm').length).toBeLessThan(3);
    expect(s.replicasOf('llm').some((replica) => replica.gpus.includes(0))).toBe(true);
    expect(s.violations).toEqual([]);
  });

  it('on: the soak of the one-GPU machine still takes turns without thrashing', () => {
    const s = new Sim({ gpus: 1, vramMb: 24576, models: oneGpuMachine({ image: { idleTtlS: 120 } }), hostRamMb: 200000, tunables: follow });
    for (let tick = 0; tick < 3600; tick += 1) {
      if (tick % 60 === 0) s.submit('llm', 5);
      if (tick % 300 === 0) s.submit('image', 8, 'standard', 3);
      s.tick();
    }
    expect(s.done('image')).toHaveLength(36);
    expect(s.done('llm').length).toBeGreaterThanOrEqual(58);
    expect(s.loads().length).toBeLessThan(40);
    expect(s.violations).toEqual([]);
  });
});

describe('per-job GPU constraints', () => {
  // The legacy rule: a large 3D PBR bake must not run on GPU 3, where another program stays resident on the legacy machine.
  const BIG_BAKE = { exclude_gpus: [3] };
  /** 3D ends up on GPU 3 only: its other cards are drained while it loads, then given back. */
  const threeDOnGpu3 = (overrides: Record<string, Partial<ModelSpec>> = {}): Sim => {
    const s = sim(overrides);
    for (const index of [0, 1, 2]) s.state.gpus[index]!.draining = true;
    s.submit('3d', 5);
    s.until(() => s.done('3d').length === 1);
    expect(s.replica('3d@gpu3')?.state).toBe('ready');
    for (const index of [0, 1, 2]) s.state.gpus[index]!.draining = false;
    s.run(70);
    return s;
  };

  it('a job that must not use GPU 3 never runs on the replica there: the model gets a replica on another GPU', () => {
    const s = threeDOnGpu3({ '3d': { maxReplicas: 2 } });
    const [bake] = s.submit('3d', 20, 'standard', 1, BIG_BAKE);
    const [small] = s.submit('3d', 5); // a small bake is welcome on GPU 3
    s.until(() => bake!.finishedAt !== null && small!.finishedAt !== null);
    expect(small!.replica).toBe('3d@gpu3');
    expect(small!.startedAt! - small!.arrivedAt).toBeLessThanOrEqual(2); // not held up by the constrained job ahead of it
    expect(bake!.replica).toBe('3d@gpu1');
    expect(s.loads('3d')[1]).toMatchObject({ gpus: [1], cause: expect.stringMatching(/job waiting that cannot run on 3d's other GPU/) });
    expect(s.violations).toEqual([]);
  });

  it('at max_replicas the replica is moved: at once when idle with nothing else to do', () => {
    const s = threeDOnGpu3({ '3d': { maxReplicas: 1 } });
    const [bake] = s.submit('3d', 20, 'standard', 1, BIG_BAKE);
    s.tick();
    expect(s.log.at(-1)?.action).toMatchObject({ type: 'unload', replica: '3d@gpu3', cause: 'relocate: a waiting 3d job cannot run on GPU 3 (it must not use GPU 3)' });
    s.until(() => bake!.finishedAt !== null);
    expect(bake!.replica).toBe('3d@gpu1');
    expect(s.replicasOf('3d').map((replica) => replica.id)).toEqual(['3d@gpu1']);
    expect(s.violations).toEqual([]);
  });

  it('at max_replicas with other work on the replica: it says why it waits, and moves after max_service_s', () => {
    const s = threeDOnGpu3({ '3d': { maxReplicas: 1 } });
    s.submit('3d', 30, 'standard', 40); // 20 minutes of work GPU 3 can do
    s.run(10);
    const [bake] = s.submit('3d', 20, 'standard', 1, BIG_BAKE);
    s.run(30);
    expect(bake!.startedAt).toBeNull();
    expect(s.decisions.find((entry) => entry.model === '3d')?.reason).toMatch(/a waiting 3d job cannot run on GPU 3 \(it must not use GPU 3\); 3d moves when it is idle, or in \d+ s/);
    s.until(() => s.replica('3d@gpu1')?.state === 'ready', 600);
    const moved = s.now - bake!.arrivedAt;
    expect(moved).toBeGreaterThanOrEqual(300);
    expect(moved).toBeLessThan(300 + 30 + 2 + 5 + 5); // rotation + the running job + unload + load
    expect(s.log.find((entry) => entry.action.type === 'drain')?.action).toMatchObject({ replica: '3d@gpu3', forModel: null, cause: expect.stringMatching(/^relocate: a waiting 3d job cannot run on GPU 3/) });
    // The old replica finishes its running job while the new one loads, then goes.
    s.until(() => s.replica('3d@gpu3') === undefined, 60);
    // The running job was finished, not cut (the simulator throws on that), and the rest of the queue follows the replica.
    s.until(() => s.jobs.every((job) => job.finishedAt !== null), 3000);
    expect(bake!.replica).toBe('3d@gpu1');
    expect(s.loads('3d').length).toBe(2); // one move, no bouncing
    expect(s.violations).toEqual([]);
  });

  it('a model with no replica is placed where its waiting job can run, not on its first choice', () => {
    const s = sim({ '3d': { home: [], eligible: [3, 1, 2] } });
    s.run(20);
    const [bake] = s.submit('3d', 10, 'standard', 1, BIG_BAKE);
    s.until(() => bake!.finishedAt !== null);
    expect(s.loads('3d').map((load) => load.gpus)).toEqual([[1]]);
    // Without the constraint the first choice is taken.
    const t = sim({ '3d': { home: [], eligible: [3, 1, 2] } });
    t.submit('3d', 10);
    t.until(() => t.done('3d').length === 1);
    expect(t.loads('3d')[0]?.gpus).toEqual([3]);
  });

  it('when only some waiting jobs are constrained and their GPU cannot be had, the others are still served', () => {
    const s = sim({ '3d': { home: [], eligible: [3, 1], maxReplicas: 1 } }, { tunables: { maxServiceS: 100000 } });
    // GPU 1 is held by a long image queue of the same class; GPU 3 is free.
    s.state.gpus[2]!.draining = true;
    s.submit('image', 500, 'standard', 3);
    s.until(() => s.replica('image@gpu1')?.busy === 1);
    const [bake] = s.submit('3d', 20, 'standard', 1, BIG_BAKE);
    const [plain] = s.submit('3d', 10);
    s.until(() => plain!.finishedAt !== null);
    expect(plain!.replica).toBe('3d@gpu3');
    expect(bake!.startedAt).toBeNull();
    expect(s.violations).toEqual([]);
  });

  it('vram_mb and min_free_vram_mb: a job that needs more than the model reserved on a shared card goes elsewhere', () => {
    // GPU 3: 32768 - 4600 (OpenJEV) = 28168 usable, 3D reserves 22000 there.
    for (const constraint of [{ vram_mb: 29000 }, { min_free_vram_mb: 7000 }]) {
      const s = threeDOnGpu3({ '3d': { maxReplicas: 2 } });
      const [fits] = s.submit('3d', 5, 'standard', 1, constraint.vram_mb ? { vram_mb: 28000 } : { min_free_vram_mb: 6000 });
      s.until(() => fits!.finishedAt !== null);
      expect(fits!.replica).toBe('3d@gpu3');
      const [heavy] = s.submit('3d', 5, 'standard', 1, constraint);
      s.until(() => heavy!.finishedAt !== null);
      expect(heavy!.replica).not.toBe('3d@gpu3');
      expect(s.violations).toEqual([]);
    }
  });

  it('a constraint no GPU can satisfy is reported, and nothing is moved for it', () => {
    const s = threeDOnGpu3({ '3d': { maxReplicas: 1 } });
    const before = s.log.length;
    s.submit('3d', 5, 'standard', 1, { exclude_gpus: [0, 1, 2, 3] });
    s.run(400);
    expect(s.log.length).toBe(before);
    expect(s.decisions.find((entry) => entry.model === '3d')?.reason).toBe('a waiting 3d job cannot run on any GPU of this machine: it must not use GPU 0, 1, 2, 3');
    // Jobs without the constraint are not held up by it.
    const [plain] = s.submit('3d', 5);
    s.until(() => plain!.finishedAt !== null);
  });

  it('unconstrained behaviour is unchanged: a constraint that excludes nothing in use causes no action', () => {
    const s = sim();
    s.submit('3d', 5);
    s.until(() => s.done('3d').length === 1);
    const before = s.log.length;
    const [bake] = s.submit('3d', 5, 'standard', 1, BIG_BAKE);
    s.until(() => bake!.finishedAt !== null);
    expect(bake!.replica).toBe('3d@gpu1');
    expect(s.log.length).toBe(before);
  });
});
