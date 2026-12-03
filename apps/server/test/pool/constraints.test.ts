import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigSchema, SettingsSchema, type ConfigInput } from '@moonpie/shared';
import { createApp, type App } from '../../src/app.js';
import type { SlotLease } from '../../src/llm/replicas.js';
import { parsePoolConfig } from '../../src/pool/config.js';
import { constraintRefusal, describeConstraint, mergeConstraints } from '../../src/pool/decide.js';
import { FakeGpuProbe, createPool, type Pool, type WorkerLease } from '../../src/pool/index.js';
import { buildRegistry, opGpuRules } from '../../src/pool/registry.js';
import { QueueManager, constraintKey, isConstraining, type SlotConstraint, type SlotSource } from '../../src/queue/manager.js';
import { tempHome, waitFor } from '../helpers.js';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const FAKE_WORKER_MANIFEST = join(REPO, 'workers/dev/fake_manifest.json');
const WORKER_PYTHON = join(REPO, 'workers/.venv/bin/python');

describe('constraint arithmetic', () => {
  const gpu = { index: 3, totalMb: 32768, foreignMb: 0 };
  it('excluded GPUs, total need and headroom', () => {
    expect(constraintRefusal({ exclude_gpus: [3] }, gpu, 0, 22000)).toBe('GPU 3 is excluded for this job');
    expect(constraintRefusal({ exclude_gpus: [2] }, gpu, 0, 22000)).toBeNull();
    // 4600 MiB of OpenJEV beside a model that reserved 22000: 28168 for the job.
    expect(constraintRefusal({ vram_mb: 28000 }, gpu, 4600, 22000)).toBeNull();
    expect(constraintRefusal({ vram_mb: 29000 }, gpu, 4600, 22000)).toBe('GPU 3 has 28168 MiB for this job, which needs 29000 MiB');
    expect(constraintRefusal({ min_free_vram_mb: 6168 }, gpu, 4600, 22000)).toBeNull();
    expect(constraintRefusal({ min_free_vram_mb: 6169 }, gpu, 4600, 22000)).toMatch(/needs 28169 MiB/);
    expect(constraintRefusal({ min_free_vram_mb: 1000 }, { ...gpu, foreignMb: 6000 }, 4600, 22000)).toMatch(/has 22168 MiB/);
    // A constraint that asks for no more than the model already reserved never refuses the model's own replica.
    expect(constraintRefusal({ vram_mb: 20000 }, { ...gpu, foreignMb: 9000 }, 4600, 22000)).toBeNull();
  });

  it('merges to the strictest of each, and describes itself', () => {
    const merged = mergeConstraints([{ exclude_gpus: [3] }, { exclude_gpus: [0, 3], vram_mb: 100 }, { vram_mb: 50, min_free_vram_mb: 7 }, {}]);
    expect(merged).toEqual({ exclude_gpus: [0, 3], vram_mb: 100, min_free_vram_mb: 7 });
    expect(describeConstraint(merged)).toBe('must not use GPU 0, 3 and needs 100 MiB of VRAM and needs 7 MiB free beside the model');
    expect(mergeConstraints([{}, { exclude_gpus: [] }])).toEqual({});
    expect(isConstraining({})).toBe(false);
    expect(isConstraining({ exclude_gpus: [] })).toBe(false);
    expect(isConstraining({ min_free_vram_mb: 1 })).toBe(true);
    expect(constraintKey({ exclude_gpus: [3, 1] })).toBe(constraintKey({ exclude_gpus: [1, 3, 3], vram_mb: 0 }));
  });
});

describe('the queue with constrained jobs', () => {
  /** Two replicas of one model, on GPU 1 and GPU 3, one slot each. */
  class Slots implements SlotSource {
    busy = new Set<number>();
    seen: (SlotConstraint | undefined)[] = [];
    tryAcquire(_modelId: string, constraint?: SlotConstraint): SlotLease | null {
      this.seen.push(constraint);
      const gpu = [3, 1].find((index) => !this.busy.has(index) && !constraint?.exclude_gpus?.includes(index));
      if (gpu === undefined) return null;
      this.busy.add(gpu);
      return { replicaId: `m@gpu${gpu}`, model: 'm', baseUrl: '', upstreamModel: 'm', authorization: null, release: () => void this.busy.delete(gpu) };
    }
    freeSlots(): number {
      return 2 - this.busy.size;
    }
    capacity(): number {
      return 2;
    }
  }
  const settings = SettingsSchema.parse({});
  const request = (id: string, constraint?: SlotConstraint) => ({ requestId: id, modelId: 'm', subject: 'key:a', cls: 'standard' as const, maxConcurrent: 0, route: 'test', constraint });

  it('binds a constrained job only to a replica that satisfies it, and does not let it block the jobs behind', async () => {
    let now = 0;
    const slots = new Slots();
    const queue = new QueueManager(slots, () => settings, () => now);
    const first = queue.acquire(request('a')); // takes GPU 3 (the least loaded, first in line)
    expect((await first.ready).replicaId).toBe('m@gpu3');
    const blocker = queue.acquire(request('b')); // takes GPU 1
    const onOne = await blocker.ready;
    expect(onOne.replicaId).toBe('m@gpu1');
    now += 1000;
    const bake = queue.acquire(request('bake', { exclude_gpus: [3] }));
    now += 1000;
    const plain = queue.acquire(request('c'));
    expect(bake.position).toBe(1);
    expect(plain.position).toBe(2);
    expect(queue.constrainedDemand('m')).toEqual([{ constraint: { exclude_gpus: [3] }, waiting: 1, oldest_wait_s: 1, top_class: 'standard', top_rank: 1 }]);
    expect(queue.demand('m').waiting).toBe(2);

    // GPU 3 frees up: the bake at the head cannot use it, the job behind it can.
    (await first.ready).release();
    expect((await plain.ready).replicaId).toBe('m@gpu3');
    expect(queue.demand('m').waiting).toBe(1);
    // GPU 1 frees up: now the bake runs.
    onOne.release();
    expect((await bake.ready).replicaId).toBe('m@gpu1');
    expect(queue.constrainedDemand('m')).toEqual([]);
    queue.close();
  });

  it('treats an empty constraint as none, and groups equal constraints', () => {
    const slots = new Slots();
    slots.busy.add(1).add(3);
    const queue = new QueueManager(slots, () => settings);
    queue.acquire(request('a', {}));
    queue.acquire(request('b', { exclude_gpus: [3] }));
    queue.acquire(request('c', { exclude_gpus: [3] }));
    queue.acquire(request('d', { min_free_vram_mb: 4000 }));
    const groups = queue.constrainedDemand('m');
    expect(groups.map((group) => [group.constraint, group.waiting])).toEqual([[{ exclude_gpus: [3] }, 2], [{ min_free_vram_mb: 4000 }, 1]]);
    // One probe per distinct constraint per pass, not one per job.
    slots.seen.length = 0;
    queue.dispatch('m');
    expect(slots.seen).toEqual([undefined]);
    queue.close();
  });
});

describe('per-op constraints from the manifest and config.pool', () => {
  const config = ConfigSchema.parse({});
  it('reads the legacy PBR budget of the real 3D worker manifest as a rule for the bake op', () => {
    const registry = buildRegistry(config, parsePoolConfig({ models: { '3d': {} } }), { gpus: [0, 1, 2, 3], activated: new Set() });
    expect(registry.problems).toEqual([]);
    expect(registry.workers['3d']!.opGpu).toEqual({ bake: { rules: [{ over: 125000, exclude_gpus: [3] }] } });
  });

  it('takes ops.<op>.gpu from the manifest, and config.pool.models.<id>.ops over it', () => {
    const manifest = { id: 'x', kind: '3d', entry: 'x.py', ops: { bake: { gpu: { min_free_vram_mb: 4000, rules: [{ over: 10, exclude_gpus: [3] }] } }, generate: { gpu: { nonsense: true, exclude_gpus: 'no' } }, export: {} } };
    expect(opGpuRules(manifest, undefined)).toEqual({ bake: { min_free_vram_mb: 4000, rules: [{ over: 10, exclude_gpus: [3] }] } });
    const entry = parsePoolConfig({ models: { x: { ops: { bake: { gpu: { exclude_gpus: [2] } }, export: { gpu: { vram_mb: 9000 } } } } } }).models.x;
    expect(opGpuRules(manifest, entry)).toEqual({ bake: { exclude_gpus: [2], rules: [] }, export: { vram_mb: 9000, rules: [] } });
    expect(() => parsePoolConfig({ models: { x: { ops: { bake: { gpu: { exclude_gpus: [-1] } } } } } })).toThrow();
  });
});

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

describe('the scheduler with constrained jobs (fake workers on a simulated machine)', () => {
  let app: App | null = null;
  let home = '';
  let scratch = '';
  afterEach(async () => {
    await app?.stop();
    app = null;
    if (home) rmSync(home, { recursive: true, force: true });
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  const boot = async (model: Record<string, unknown>): Promise<Pool> => {
    let port = 0;
    for (let candidate = 7750; candidate < 7780 && !port; candidate += 1) if (await portFree(candidate)) port = candidate;
    home = tempHome();
    scratch = mkdtempSync(join(tmpdir(), 'moonpie-constraint-'));
    const probe = new FakeGpuProbe(Array.from({ length: 4 }, (_, index) => ({ index, totalMb: 32768, name: 'Fake V100' })));
    probe.hostRamMb = 200000;
    const config: ConfigInput = {
      listeners: [{ name: 'main', host: '127.0.0.1', port, profile: 'full' }],
      models: { llm: [] },
      pool: {
        gpus: Array.from({ length: 4 }, (_, index) => ({ index, vram_mb: 32768 })),
        tick_ms: 100, probe_ttl_ms: 0, min_residency_s: 0, wait_free_s: 5, worker_port_base: 9560,
        externals: [{ id: 'openjev', gpu: 3, vram_mb: 4600 }],
        models: {
          tri: {
            manifest: FAKE_WORKER_MANIFEST, kind: '3d', home: [3], eligible: [3, 1], vram_mb: 24000, vram_mb_by_gpu: { '3': 22000 }, host_ram_mb: 0, gpus_per_replica: 1, idle_ttl_s: 0,
            spawn: { cmd: WORKER_PYTHON, args: ['--load-seconds', '0.2'] },
            ...model,
          },
        },
      },
      settings: { limits: { ip_auth_failures_per_min: 100_000, ip_rpm: 0 } },
    };
    writeFileSync(join(home, 'config.json'), JSON.stringify(config, null, 2));
    const pool = createPool({ probe });
    app = await createApp({ home, log: { destination: 'silent' }, extensions: [pool.extension], schedulerPolicy: pool.scheduler });
    app.ctx.setup.complete();
    await app.start();
    return pool;
  };
  const acquire = (pool: Pool, id: string, constraint?: SlotConstraint) => pool.scheduler.queue.acquire({ requestId: id, modelId: 'tri', subject: 'key:test', cls: 'standard', maxConcurrent: 0, route: '3d:bake', constraint });

  it('constraintFor resolves the op rules; a large bake leaves GPU 3 alone, a small one uses it', async () => {
    const pool = await boot({ max_replicas: 2, ops: { bake: { gpu: { rules: [{ over: 125000, exclude_gpus: [3] }] } } } });
    const scheduler = pool.scheduler;
    // faces x (texture_size / 4096)^2: the legacy budget.
    const small = scheduler.constraintFor('tri', 'bake', 100_000 * (4096 / 4096) ** 2);
    const large = scheduler.constraintFor('tri', 'bake', 500_000 * (2048 / 4096) ** 2 + 1);
    expect(small).toBeUndefined();
    expect(scheduler.constraintFor('tri', 'bake', 125000)).toBeUndefined();
    expect(scheduler.constraintFor('tri', 'bake')).toBeUndefined();
    expect(scheduler.constraintFor('tri', 'generate', 1e9)).toBeUndefined();
    expect(scheduler.constraintFor('nope', 'bake', 1e9)).toBeUndefined();
    expect(large).toEqual({ exclude_gpus: [3] });

    const first = (await acquire(pool, 'small', small).ready) as WorkerLease;
    expect(first.gpus).toEqual([3]); // the home GPU
    first.release();

    // The replica on GPU 3 is free, but this job may not use it: it waits for a replica elsewhere.
    const ticket = acquire(pool, 'large', large);
    expect(ticket.position).toBe(1);
    const lease = (await ticket.ready) as WorkerLease;
    expect(lease.gpus).toEqual([1]);
    expect(lease.replicaId).toBe('tri@gpu1');
    const snapshot = scheduler.snapshot();
    expect(snapshot.replicas.filter((replica) => replica.model === 'tri').map((replica) => replica.id).sort()).toEqual(['tri@gpu1', 'tri@gpu3']);
    expect(snapshot.switches?.find((entry) => entry.replica === 'tri@gpu1')?.cause).toMatch(/job waiting that cannot run on tri's other GPU/);
    // Meanwhile GPU 3 keeps serving what it can.
    const other = (await acquire(pool, 'small-2').ready) as WorkerLease;
    expect(other.gpus).toEqual([3]);
    other.release();
    lease.release();
  }, 40000);

  it('with one replica allowed the model moves, and the waiting job shows why it waits', async () => {
    const pool = await boot({ max_replicas: 1, ops: { bake: { gpu: { min_free_vram_mb: 8000 } } } });
    const scheduler = pool.scheduler;
    const warm = (await acquire(pool, 'warm').ready) as WorkerLease;
    expect(warm.gpus).toEqual([3]);
    // GPU 3: 32768 - 4600 - 22000 = 6168 MiB unreserved beside the model: not the 8000 this op asks for.
    const constraint = scheduler.constraintFor('tri', 'bake');
    expect(constraint).toEqual({ min_free_vram_mb: 8000 });
    const ticket = acquire(pool, 'bake', constraint);
    await waitFor(() => /a waiting tri job cannot run on GPU 3 \(it needs 8000 MiB free beside the model\); tri moves when it is idle/.test(scheduler.waitingReason('tri') ?? ''), 5000, 'the waiting reason');
    expect(scheduler.snapshot().queues.find((queue) => queue.model === 'tri')?.waiting_reason).toMatch(/cannot run on GPU 3/);
    warm.release();
    const lease = (await ticket.ready) as WorkerLease;
    expect(lease.gpus).toEqual([1]); // 32768 - 24000 = 8768 free there
    expect(scheduler.switches(10).some((entry) => entry.replica === 'tri@gpu3' && entry.cause.startsWith('relocate: a waiting tri job cannot run on GPU 3'))).toBe(true);
    lease.release();
  }, 40000);
});
