import { priorityRank, queueRank, type PriorityClass } from '@moonpie/shared';
import { constraintRefusal, decide, replicaId } from '../../src/pool/decide.js';
import { DEFAULT_TUNABLES, type Action, type Decision, type GpuConstraint, type ModelSpec, type PoolState, type ReplicaState, type Tunables } from '../../src/pool/types.js';

/** A model spec with the defaults of a one-GPU generator. */
export function model(id: string, overrides: Partial<ModelSpec> = {}): ModelSpec {
  const home = overrides.home ?? [];
  return {
    id,
    kind: 'image',
    home,
    eligible: overrides.eligible ?? home,
    vramMb: 20000,
    vramByGpu: {},
    hostRamMb: 0,
    gpusPerReplica: 1,
    pairs: [],
    soloAfterS: -1,
    minReplicas: 0,
    maxReplicas: 1,
    idleTtlS: 0,
    priority: 50,
    capacity: 1,
    external: false,
    ...overrides,
  };
}

export interface SimJob {
  id: number;
  model: string;
  cls: PriorityClass;
  durationS: number;
  arrivedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  replica: string | null;
  /** Per-job GPU constraint, as a generator job declares it. */
  constraint?: GpuConstraint;
  /** The account rank of whoever sent it (docs/ACCOUNTS.md); absent = 0, the owner. */
  rank?: number;
}

interface Pending {
  id: string;
  waitFor: Set<string>;
  readyAt: number | null;
}

export interface SimOptions {
  gpus?: number;
  vramMb?: number;
  models: ModelSpec[];
  tunables?: Partial<Tunables>;
  loadS?: Record<string, number>;
  unloadS?: number;
  hostRamMb?: number | null;
  /** Failure handling, as the executor does it. */
  backoffS?: number;
  avoidS?: number;
  maxFailures?: number;
}

/** A deterministic model of the executor around `decide`: a clock, jobs, loads that take time, failures on demand. */
export class Sim {
  now = 1000;
  readonly state: PoolState;
  readonly cfg: Tunables;
  readonly jobs: SimJob[] = [];
  readonly log: { t: number; action: Action }[] = [];
  decisions: Decision[] = [];
  /** `<model>@<gpus>` -> loads that will fail. */
  readonly failLoads = new Map<string, number>();
  private readonly pending = new Map<string, Pending>();
  private readonly unloading = new Map<string, number>();
  private nextJob = 1;
  private readonly queued = new Map<string, SimJob[]>();
  private readonly active = new Set<SimJob>();
  /** Seconds each replica id held VRAM that was over the GPU's size (must stay empty). */
  readonly violations: string[] = [];
  /** Swarm demand per model (what `SwarmTracker.demand` reports), docs/SWARM.md. */
  swarm: Record<string, { sessions: number; gpus: number[] | null }> = {};

  constructor(private readonly options: SimOptions) {
    const count = options.gpus ?? 4;
    this.cfg = { ...DEFAULT_TUNABLES, ...options.tunables };
    this.state = {
      gpus: Array.from({ length: count }, (_, index) => ({ index, totalMb: options.vramMb ?? 32768, foreignMb: 0, draining: false, avoid: {} })),
      replicas: [],
      models: Object.fromEntries(options.models.map((spec) => [spec.id, spec])),
      demand: {},
      hostRamAvailableMb: options.hostRamMb === undefined ? null : options.hostRamMb,
      health: {},
      contested: {},
      pinned: [],
    };
    // External reservations are residents from the start.
    for (const spec of options.models) {
      if (spec.external) this.state.replicas.push({ id: replicaId(spec.id, spec.home), model: spec.id, gpus: spec.home, state: 'ready', busy: 0, capacity: 0, loadedAt: 0, lastUsedAt: 0 });
    }
  }

  submit(modelId: string, durationS = 10, cls: PriorityClass = 'standard', count = 1, constraint?: GpuConstraint): SimJob[] {
    const made: SimJob[] = [];
    for (let index = 0; index < count; index += 1) {
      const job: SimJob = { id: this.nextJob++, model: modelId, cls, durationS, arrivedAt: this.now, startedAt: null, finishedAt: null, replica: null, ...(constraint ? { constraint } : {}) };
      this.jobs.push(job);
      made.push(job);
      const list = this.queued.get(modelId) ?? [];
      list.push(job);
      this.queued.set(modelId, list);
    }
    return made;
  }

  /** `submit` for a user of account rank `rank` (0 the owner, 5 a normal user). */
  submitRanked(modelId: string, durationS: number, cls: PriorityClass, count: number, rank: number): SimJob[] {
    const made = this.submit(modelId, durationS, cls, count);
    for (const job of made) job.rank = rank;
    return made;
  }

  replica(id: string): ReplicaState | undefined {
    return this.state.replicas.find((entry) => entry.id === id);
  }

  replicasOf(modelId: string): ReplicaState[] {
    return this.state.replicas.filter((entry) => entry.model === modelId);
  }

  on(gpu: number): string[] {
    return this.state.replicas.filter((entry) => entry.gpus.includes(gpu)).map((entry) => `${entry.model}:${entry.state}`).sort();
  }

  waiting(modelId?: string): SimJob[] {
    return modelId === undefined ? [...this.queued.values()].flat() : [...(this.queued.get(modelId) ?? [])];
  }

  running(modelId?: string): SimJob[] {
    return [...this.active].filter((job) => modelId === undefined || job.model === modelId);
  }

  done(modelId?: string): SimJob[] {
    return this.jobs.filter((job) => job.finishedAt !== null && (modelId === undefined || job.model === modelId));
  }

  loads(modelId?: string): { t: number; gpus: number[]; cause: string; evict: string[] }[] {
    return this.log.flatMap((entry) => (entry.action.type === 'load' && (modelId === undefined || entry.action.model === modelId) ? [{ t: entry.t, gpus: entry.action.gpus, cause: entry.action.cause, evict: entry.action.evict }] : []));
  }

  private computeDemand(): void {
    const demand: PoolState['demand'] = {};
    for (const id of Object.keys(this.state.models)) {
      const waiting = this.waiting(id);
      const top = waiting.reduce<PriorityClass | null>((best, job) => (best === null || priorityRank(job.cls) < priorityRank(best) ? job.cls : best), null);
      demand[id] = {
        waiting: waiting.length,
        running: this.running(id).length,
        oldestWaitS: waiting.reduce((max, job) => Math.max(max, this.now - job.arrivedAt), 0),
        topClass: top,
        topRank: waiting.length ? Math.min(...waiting.map((job) => queueRank(job.cls, job.rank ?? 0))) : null,
      };
      // As `QueueManager.constrainedDemand` reports them: the constrained waiters, grouped by constraint.
      const groups = new Map<string, { constraint: GpuConstraint; jobs: SimJob[] }>();
      for (const job of waiting) {
        if (!job.constraint) continue;
        const key = JSON.stringify(job.constraint);
        const group = groups.get(key) ?? { constraint: job.constraint, jobs: [] };
        group.jobs.push(job);
        groups.set(key, group);
      }
      if (groups.size) {
        (demand[id] as PoolState['demand'][string]).constrained = [...groups.values()].map((group) => ({
          constraint: group.constraint,
          waiting: group.jobs.length,
          oldestWaitS: group.jobs.reduce((max, job) => Math.max(max, this.now - job.arrivedAt), 0),
          topClass: group.jobs.reduce<PriorityClass | null>((best, job) => (best === null || priorityRank(job.cls) < priorityRank(best) ? job.cls : best), null),
        }));
      }
    }
    for (const [id, swarm] of Object.entries(this.swarm)) if (demand[id]) (demand[id] as PoolState['demand'][string]).swarm = swarm;
    this.state.demand = demand;
  }

  private dispatch(): void {
    for (const id of Object.keys(this.state.models)) {
      if (!this.queued.get(id)?.length) continue;
      const queue = this.waiting(id).sort((a, b) => priorityRank(a.cls) - priorityRank(b.cls) || a.arrivedAt - b.arrivedAt || a.id - b.id);
      for (const job of queue) {
        const target = this.replicasOf(id)
          .filter((entry) => entry.state === 'ready' && entry.busy < entry.capacity && (!job.constraint || this.allows(entry, job.constraint)))
          .sort((a, b) => a.busy / a.capacity - b.busy / b.capacity)[0];
        // As the queue does: a constrained job nobody can take does not hold up the jobs behind it.
        if (!target && job.constraint) continue;
        if (!target) break;
        target.busy += 1;
        target.lastUsedAt = this.now;
        job.startedAt = this.now;
        job.replica = target.id;
        this.active.add(job);
        const list = this.queued.get(id) as SimJob[];
        list.splice(list.indexOf(job), 1);
      }
    }
  }

  private finishJobs(): void {
    for (const job of this.running()) {
      if (this.now - (job.startedAt as number) < job.durationS) continue;
      job.finishedAt = this.now;
      this.active.delete(job);
      const target = this.replica(job.replica as string);
      if (!target) throw new Error(`job ${job.id} finished on ${job.replica}, which no longer exists: a busy replica was removed`);
      target.busy -= 1;
      target.lastUsedAt = this.now;
    }
  }

  /** Slot assignment's side of a job constraint (the executor's `tryAcquire`). */
  private allows(replica: ReplicaState, constraint: GpuConstraint): boolean {
    return replica.gpus.every((index) => {
      const gpu = this.state.gpus[index] as PoolState['gpus'][number];
      const others = this.state.replicas.filter((entry) => entry.id !== replica.id && entry.gpus.includes(index)).reduce((sum, entry) => sum + this.need(entry, index), 0);
      return constraintRefusal(constraint, gpu, others, this.need(replica, index)) === null;
    });
  }

  private need(replica: ReplicaState, gpu: number): number {
    const spec = this.state.models[replica.model];
    return spec ? (spec.vramByGpu[gpu] ?? spec.vramMb) : 0;
  }

  private checkInvariants(): void {
    for (const gpu of this.state.gpus) {
      const holding = this.state.replicas.filter((entry) => {
        if (!entry.gpus.includes(gpu.index)) return false;
        if (entry.state !== 'loading') return true;
        // A load that still waits for its evictions holds nothing yet.
        return (this.pending.get(entry.id)?.waitFor.size ?? 0) === 0;
      });
      const used = holding.reduce((sum, entry) => sum + this.need(entry, gpu.index), 0);
      if (used + gpu.foreignMb > gpu.totalMb) this.violations.push(`t=${this.now} GPU ${gpu.index} over-committed: ${used} + ${gpu.foreignMb} foreign > ${gpu.totalMb} (${holding.map((entry) => `${entry.id}:${entry.state}`).join(', ')})`);
    }
  }

  private apply(actions: Action[]): void {
    for (const action of actions) {
      this.log.push({ t: this.now, action });
      if (action.type === 'drain') {
        const target = this.replica(action.replica);
        if (!target) throw new Error(`drain of unknown replica ${action.replica}`);
        target.state = 'draining';
        target.drainFor = action.forModel;
      } else if (action.type === 'undrain') {
        const target = this.replica(action.replica);
        if (target) {
          target.state = 'ready';
          target.drainFor = null;
        }
      } else if (action.type === 'unload') {
        this.startUnload(action.replica);
      } else {
        for (const id of action.evict) this.startUnload(id);
        const id = replicaId(action.model, action.gpus);
        if (this.replica(id)) throw new Error(`load of ${id}, which already exists`);
        const spec = this.state.models[action.model] as ModelSpec;
        this.state.replicas.push({ id, model: action.model, gpus: action.gpus, state: 'loading', busy: 0, capacity: spec.capacity, loadedAt: this.now, lastUsedAt: this.now });
        this.pending.set(id, { id, waitFor: new Set(action.evict), readyAt: null });
      }
    }
  }

  private startUnload(id: string): void {
    const target = this.replica(id);
    if (!target) throw new Error(`unload of unknown replica ${id}`);
    if (target.busy > 0) throw new Error(`a busy replica was evicted: ${id} has ${target.busy} job(s)`);
    if (this.state.models[target.model]?.external) throw new Error(`an external reservation was unloaded: ${id}`);
    target.state = 'unloading';
    this.unloading.set(id, this.now + (this.options.unloadS ?? 2));
  }

  private progress(): void {
    for (const [id, doneAt] of this.unloading) {
      if (doneAt > this.now) continue;
      this.unloading.delete(id);
      this.state.replicas.splice(this.state.replicas.findIndex((entry) => entry.id === id), 1);
      for (const pending of this.pending.values()) pending.waitFor.delete(id);
    }
    for (const pending of [...this.pending.values()]) {
      const target = this.replica(pending.id) as ReplicaState;
      const loadS = this.options.loadS?.[target.model] ?? 5;
      if (pending.waitFor.size === 0 && pending.readyAt === null) pending.readyAt = this.now + loadS;
      if (pending.readyAt === null || pending.readyAt > this.now) continue;
      this.pending.delete(pending.id);
      const key = `${target.model}@${target.gpus.join('+')}`;
      const failures = this.failLoads.get(key) ?? 0;
      if (failures > 0) {
        this.failLoads.set(key, failures - 1);
        this.state.replicas.splice(this.state.replicas.indexOf(target), 1);
        const health = this.state.health[target.model] ?? { failures: 0, retryAt: 0, unhealthy: false, reason: null };
        health.failures += 1;
        health.retryAt = this.now + (this.options.backoffS ?? 30) * 2 ** (health.failures - 1);
        health.reason = `load failed on GPU ${target.gpus.join('+')}`;
        if (health.failures >= (this.options.maxFailures ?? 3)) health.unhealthy = true;
        this.state.health[target.model] = health;
        for (const index of target.gpus) (this.state.gpus[index] as PoolState['gpus'][number]).avoid[target.model] = this.now + (this.options.avoidS ?? 600);
      } else {
        target.state = 'ready';
        target.loadedAt = this.now;
        target.lastUsedAt = this.now;
        delete this.state.health[target.model];
      }
    }
  }

  /** Advance the clock by `seconds`, one second at a time. */
  run(seconds: number): this {
    for (let step = 0; step < seconds; step += 1) this.tick();
    return this;
  }

  tick(): void {
    this.now += 1;
    this.finishJobs();
    this.progress();
    this.dispatch();
    this.computeDemand();
    const result = decide(this.state, this.now, this.cfg);
    this.state.contested = result.contested;
    this.decisions = result.decisions;
    this.apply(result.actions);
    this.checkInvariants();
  }

  /** Run until `check` holds; throws after `limit` seconds. */
  until(check: () => boolean, limit = 2000): this {
    for (let step = 0; step < limit; step += 1) {
      if (check()) return this;
      this.tick();
    }
    throw new Error(`simulation did not reach the expected state in ${limit} s; decisions: ${JSON.stringify(this.decisions)}; replicas: ${JSON.stringify(this.state.replicas.map((entry) => `${entry.id}:${entry.state}:${entry.busy}`))}`);
  }
}

/** The models of the machine this replaces: 4 x 32 GB, homes 0 LLM, 1 3D, 2 image + cutout, 3 sound (+ OpenJev). */
export function machine(overrides: Record<string, Partial<ModelSpec>> = {}): ModelSpec[] {
  const specs: ModelSpec[] = [
    model('llm', { kind: 'llm', home: [0], eligible: [0, 1, 2], vramMb: 30000, minReplicas: 1, maxReplicas: 3, capacity: 4, priority: 60, idleTtlS: 900 }),
    model('llm-unc', { kind: 'llm', home: [0], eligible: [0, 1, 2], vramMb: 30000, capacity: 4, priority: 55, idleTtlS: 900 }),
    model('3d', { kind: '3d', home: [1], eligible: [1, 2, 3, 0], vramMb: 30000, vramByGpu: { 1: 24000, 3: 22000 }, priority: 100 }),
    model('image', { kind: 'image', home: [2], eligible: [2, 1, 3, 0], vramMb: 22500, priority: 90 }),
    model('cutout', { kind: 'cutout', home: [2], eligible: [2, 1, 3, 0], vramMb: 2000, priority: 70 }),
    model('sound', { kind: 'sound', home: [3], eligible: [3, 1, 2, 0], vramMb: 15500, priority: 80 }),
    model('sound-sa3', { kind: 'sound', home: [3], eligible: [3, 1, 2, 0], vramMb: 3000, priority: 80 }),
    model('openjev', { kind: 'external', home: [3], eligible: [3], vramMb: 4600, external: true }),
    model('video', { kind: 'video', eligible: [2, 1], gpusPerReplica: 2, pairs: [[2, 1]], soloAfterS: 180, vramMb: 30000, vramByGpu: { 1: 24000 }, hostRamMb: 62000, idleTtlS: 1800, priority: 50 }),
    model('avatar', { kind: 'avatar', eligible: [1, 2], vramMb: 14000, idleTtlS: 180, priority: 40, capacity: 2 }),
  ];
  return specs.map((spec) => ({ ...spec, ...overrides[spec.id] }));
}

/**
 * A one-GPU machine (24 GB): the LLM is at home on GPU 0 with a minimum replica; the generators have no home of
 * their own (their manifests name GPUs that do not exist here) and may only use GPU 0.
 */
export function oneGpuMachine(overrides: Record<string, Partial<ModelSpec>> = {}): ModelSpec[] {
  const specs: ModelSpec[] = [
    model('llm', { kind: 'llm', home: [0], eligible: [0], vramMb: 22000, minReplicas: 1, maxReplicas: 1, capacity: 4, priority: 60, idleTtlS: 900 }),
    model('image', { kind: 'image', eligible: [0], vramMb: 22500, priority: 90 }),
    model('cutout', { kind: 'cutout', eligible: [0], vramMb: 2000, priority: 70 }),
    model('3d', { kind: '3d', eligible: [0], vramMb: 23000, priority: 100 }),
    model('sound', { kind: 'sound', eligible: [0], vramMb: 15500, priority: 80 }),
  ];
  return specs.map((spec) => ({ ...spec, ...overrides[spec.id] }));
}

/** A two-GPU machine (2 x 24 GB): LLM at home on GPU 0, image and cutout on GPU 1, 3D and sound homeless on both. */
export function twoGpuMachine(overrides: Record<string, Partial<ModelSpec>> = {}): ModelSpec[] {
  const specs: ModelSpec[] = [
    model('llm', { kind: 'llm', home: [0], eligible: [0, 1], vramMb: 22000, minReplicas: 1, maxReplicas: 2, capacity: 4, priority: 60, idleTtlS: 900 }),
    model('image', { kind: 'image', home: [1], eligible: [1, 0], vramMb: 20000, priority: 90 }),
    model('cutout', { kind: 'cutout', home: [1], eligible: [1, 0], vramMb: 2000, priority: 70 }),
    model('3d', { kind: '3d', eligible: [1, 0], vramMb: 23000, priority: 100 }),
    model('sound', { kind: 'sound', eligible: [1, 0], vramMb: 15500, priority: 80 }),
  ];
  return specs.map((spec) => ({ ...spec, ...overrides[spec.id] }));
}
