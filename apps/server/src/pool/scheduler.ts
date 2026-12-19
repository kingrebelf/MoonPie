import { createHmac, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { hfDownloadEnv } from '../util/bandwidth.js';
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import type {
  CapacityGpu,
  DemandSignal,
  PoolDecision,
  PoolGpu,
  PoolLease,
  PoolModelStatus,
  PoolQueue,
  PoolReplica,
  PoolSnapshot,
  PoolSwitch,
  PoolTunables,
  PriorityClass,
  ReplicaSnapshot,
} from '@moonpie/shared';
import type { AppContext } from '../context.js';
import type { Row } from '../db/database.js';
import type { SchedulerHost, SchedulerPolicy } from '../llm/policy.js';
import type { PoolCapacityView } from '../llm/swarm.js';
import type { SlotLease } from '../llm/replicas.js';
import { QueueManager, isConstraining, type SlotSource } from '../queue/manager.js';
import type { SupervisedChild } from '../supervisor/child.js';
import { randomToken } from '../util/crypto.js';
import { errorMessage, nowS, sleep, writeFileAtomic } from '../util/misc.js';
import { parsePoolConfig, type PoolConfig } from './config.js';
import { constraintRefusal, decide, mergeConstraints, replicaId } from './decide.js';
import { FakeGpuProbe, NvidiaSmiProbe, type GpuProbe, type GpuReading } from './probe.js';
import { buildRegistry, type Registry, type WorkerDef } from './registry.js';
import { MultiVendorProbe, needsMultiVendorProbe, readHardwareState } from './hardware.js';
import { deviceEnv, type HardwareState } from '@moonpie/shared';
import type { Action, Decision, GpuConstraint, GpuState, GpuThermal, ModelHealth, ModelSpec, PoolReplicaState, PoolState, ReplicaState, Tunables } from './types.js';
import { slotHeat } from './thermal.js';
import { WorkerClient } from './worker.js';
import { mpsEnv } from './mps.js';
import { processStartTime } from '../util/proc.js';

/** One worker process of a replica. */
export interface WorkerProc {
  workerId: string;
  childId: string;
  port: number;
  token: string;
  client: WorkerClient;
  child: SupervisedChild;
  def: WorkerDef;
}

interface WorkerReplica {
  id: string;
  model: string;
  gpus: number[];
  state: PoolReplicaState;
  busy: number;
  capacity: number;
  loadedAt: number;
  lastUsedAt: number;
  since: number;
  drainFor: string | null;
  cause: string;
  /** Main worker first, then companions. Empty until spawned. */
  procs: WorkerProc[];
  jobs: Set<string>;
  idleWaiters: (() => void)[];
}

/** A slot on a generator replica: where to send the job. */
export interface WorkerLease extends SlotLease {
  gpus: number[];
  client: WorkerClient;
  /** Companion workers on the same GPU, by worker id (avatar -> voice). */
  companions: Record<string, WorkerClient>;
}

export interface PoolEvents {
  /** A load, unload or eviction finished (ok or not). */
  switch: [PoolSwitch];
  /** A replica changed state (generator or LLM). */
  replica: [PoolReplica];
  /** A generator replica is gone unexpectedly; jobs running on it are lost. */
  lost: [replica: string, reason: string];
  /** The reasons models are waiting changed. */
  decisions: [PoolDecision[]];
  /** A generator model cannot be served: its queued jobs should fail with this message. */
  unhealthy: [model: string, reason: string];
}

export interface PoolOptions {
  /** Where GPU readings come from. Default: `nvidia-smi`, or the configured GPUs with `pool.simulate`. */
  probe?: GpuProbe;
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

/**
 * Whether the process answering on `port` is the worker started with `token`: `GET /health?nonce=N` (no token sent)
 * must answer `proof` = HMAC-SHA256(token, N). Another process that took the port first cannot.
 */
export async function proveWorker(port: number, token: string, timeoutMs = 5000): Promise<boolean> {
  const nonce = randomToken(16);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health?nonce=${encodeURIComponent(nonce)}`, { signal: AbortSignal.timeout(timeoutMs), headers: { connection: 'close' } });
    const body = (await response.json()) as { proof?: unknown };
    const expected = createHmac('sha256', token).update(nonce).digest();
    const given = typeof body.proof === 'string' && /^[0-9a-f]{64}$/.test(body.proof) ? Buffer.from(body.proof, 'hex') : null;
    return given !== null && timingSafeEqual(given, expected);
  } catch {
    return false;
  }
}

export { processStartTime };

function processGroup(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const value = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
    return Number.isInteger(value) ? value : null;
  } catch {
    return null;
  }
}

interface ChildRecord {
  id: string;
  pid: number;
  start: string;
}

/**
 * Kill process groups left by a previous server run. A recorded pid is only signalled when the process that has it
 * now started at the recorded time, so a reused pid is never touched. Returns the ids that were killed.
 */
export async function cleanupOrphans(file: string, graceMs = 5000): Promise<string[]> {
  let records: ChildRecord[] = [];
  try {
    records = JSON.parse(readFileSync(file, 'utf8')) as ChildRecord[];
  } catch {
    return [];
  }
  const stale = records.filter((record) => Number.isInteger(record.pid) && record.pid > 1 && processStartTime(record.pid) === record.start);
  for (const record of stale) {
    try {
      process.kill(-record.pid, 'SIGTERM');
    } catch {
      // Not a group leader any more, or already gone.
    }
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && stale.some((record) => processStartTime(record.pid) === record.start)) await sleep(100);
  for (const record of stale) {
    if (processStartTime(record.pid) !== record.start) continue;
    try {
      process.kill(-record.pid, 'SIGKILL');
    } catch {
      // Gone in the meantime.
    }
  }
  rmSync(file, { force: true });
  return stale.map((record) => record.id);
}

/** Remove our shared-memory staging files (`/dev/shm/moonpie-*`) left by a worker that was killed. */
export function cleanupShm(dir = '/dev/shm'): string[] {
  const removed: string[] = [];
  try {
    const uid = process.getuid?.();
    for (const name of readdirSync(dir)) {
      if (!name.startsWith('moonpie-')) continue;
      // The preloader's pinned model copies outlive a restart on purpose; it checks and cleans them itself.
      if (name === 'moonpie-preload') continue;
      const file = join(dir, name);
      try {
        if (uid !== undefined && statSync(file).uid !== uid) continue;
        rmSync(file, { recursive: true, force: true });
        removed.push(name);
      } catch {
        // Somebody else's, or already gone.
      }
    }
  } catch {
    // No /dev/shm on this system.
  }
  return removed;
}

/**
 * The GPU scheduler (ARCHITECTURE section 8): the single owner of every GPU. It is the `SchedulerPolicy` of the LLM
 * replica manager and the supervisor of the generator workers, and the `SlotSource` of the generator queue.
 *
 * Decisions come from the pure `decide()`; this class observes (GPUs, replicas, queues), calls it, and carries the
 * actions out: start and stop llama-server replicas through `ReplicaControl`, start, load, park and stop workers
 * through the `Supervisor` and the worker protocol, and record every switch.
 */
/** What the thermal module tells the scheduler (`thermal.pool`). */
export interface PoolThermalSource {
  /** Temperature and governor state of one GPU, or undefined when unknown. */
  gpu(index: number): GpuThermal | undefined;
  /** The cooler-by margin (°C), or null when temperatures should not steer placement. */
  marginC(): number | null;
}

/** The VRAM an eviction should have freed was still in use after `wait_free_s`. */
class WaitFreeError extends Error {}

export class PoolScheduler extends EventEmitter<PoolEvents> implements SchedulerPolicy, SlotSource {
  /** The generator queue: one logical queue per generator model, same classes and fairness as LLM requests. */
  readonly queue: QueueManager;
  private ctx: AppContext | null = null;
  private host: SchedulerHost | null = null;
  private probe: GpuProbe;
  private readonly injectedProbe: boolean;
  private cfg: PoolConfig = parsePoolConfig({});
  private registry: Registry = { models: {}, workers: {}, llm: new Set(), problems: [], autoDisabled: {} };
  /** The GPU scan (`state/hardware.json`, pool/hardware.ts); null: NVIDIA only, every model on every card. */
  private hardware: HardwareState | null = null;
  private readonly replicas = new Map<string, WorkerReplica>();
  private readonly parked = new Map<string, { procs: WorkerProc[]; timer: NodeJS.Timeout; since: number; gpus: number[] }>();
  /** LLM loads in flight (the replica manager does not list them until the evictions are done). */
  private readonly llmPending = new Map<string, ReplicaState>();
  /** Loads that have not started yet: replica id -> the evictions it still waits for. They hold no VRAM so far. */
  private readonly waitingFor = new Map<string, string[]>();
  private readonly llmDrainFor = new Map<string, string | null>();
  private readonly llmCause = new Map<string, string>();
  private readonly health = new Map<string, ModelHealth & { since: number }>();
  private readonly avoid = new Map<number, Record<string, number>>();
  /** model -> until when it takes no group of four GPUs (a load or a job on four failed): it falls back to pairs. */
  private readonly quadAvoid = new Map<string, number>();
  private readonly activated = new Set<string>();
  private readonly usedPorts = new Set<number>();
  private readonly children = new Map<string, ChildRecord>();
  private contested: Record<string, number> = {};
  private decisions: Decision[] = [];
  private readonly decisionLog: PoolDecision[] = [];
  private readings: GpuReading[] = [];
  private readingsAt = 0;
  private gpuStates: GpuState[] = [];
  private hostRam: number | null = null;
  /** Epoch seconds of the first decision since this scheduler started (warm starts wait `warm_start_delay_s` after it). */
  private firstDecisionAt: number | null = null;
  private timer: NodeJS.Timeout | null = null;
  private wake: NodeJS.Timeout | null = null;
  private ticking = false;
  private again = false;
  private running = false;
  private stopped = false;
  private leaseSeq = 0;
  private readonly leases = new Map<string, PoolLease>();
  /** Temperature hints of the thermal module (`setThermalSource`); null: placement ignores temperatures. */
  private thermal: PoolThermalSource | null = null;

  constructor(options: PoolOptions = {}) {
    super();
    this.injectedProbe = options.probe !== undefined;
    this.probe = options.probe ?? new NvidiaSmiProbe(() => this.cfg.nvidia_smi);
    this.queue = new QueueManager(this, () => {
      if (!this.ctx) throw new Error('the pool is not registered');
      return this.ctx.config.settings;
    });
    this.queue.on('demand', () => this.schedule());
  }

  // ---- wiring ---------------------------------------------------------------------------------------------

  /** The GPU scan in use, and the models it switched off (Settings → Hardware). */
  hardwareView(): { state: HardwareState | null; autoDisabled: Record<string, string> } {
    return { state: this.hardware, autoDisabled: { ...this.registry.autoDisabled } };
  }

  /** After Re-scan wrote a new `state/hardware.json`: read it, re-register the models and decide again. */
  reloadHardware(): void {
    this.reloadConfig();
    this.schedule();
  }

  /** The thermal module plugs in here (src/thermal/). Null removes it. */
  setThermalSource(source: PoolThermalSource | null): void {
    this.thermal = source;
  }

  /** Called from the extension's `register`: the context exists, nothing runs yet. */
  attach(ctx: AppContext): void {
    this.ctx = ctx;
    this.reloadConfig();
    // Swarms announce sessions ahead of their requests: re-decide when that changes, and lend the capacity view.
    const swarms = ctx.llm?.swarms;
    if (swarms) {
      swarms.on('change', () => this.schedule());
      swarms.capacityProvider = (model, gpus) => this.capacityView(model, gpus);
    }
  }

  /** `SchedulerPolicy.start`: the LLM side is ready. Ticking starts in `run()` once the extension starts. */
  start(host: SchedulerHost): void {
    this.host = host;
    host.replicas.on('state', (snapshot) => {
      if (snapshot.state === 'stopped' || snapshot.state === 'failed') {
        this.llmDrainFor.delete(snapshot.id);
        this.forgetChild(`llm:${snapshot.id}`);
      } else if (snapshot.pid) this.rememberChild(`llm:${snapshot.id}`, snapshot.pid);
      this.emit('replica', this.llmReplicaView(snapshot));
      this.schedule();
    });
    host.replicas.on('occupancy', () => this.schedule());
    if (this.ctx && !this.running && this.startRequested) void this.run();
  }

  private startRequested = false;

  /** Clean up after a previous run, then start scheduling. */
  async run(): Promise<void> {
    this.startRequested = true;
    const ctx = this.ctx;
    if (!ctx || !this.host || this.running || this.stopped) return;
    this.running = true;
    const killed = await cleanupOrphans(this.childrenFile());
    if (killed.length) ctx.log.warn({ children: killed }, 'killed model processes left by a previous run');
    const shm = cleanupShm();
    if (shm.length) ctx.log.warn({ files: shm.length }, 'removed stale /dev/shm/moonpie-* files');
    this.timer = setInterval(() => void this.tick(), this.cfg.tick_ms);
    this.timer.unref();
    await this.tick();
  }

  /**
   * `SchedulerPolicy.retriesFailedLoads`: a failed LLM load is retried by the next decision (another GPU, or the same
   * one after the back-off), so the requests waiting for the model stay in its queue. They are answered with 503 only
   * when the model is declared unhealthy (`loadFailed`), or when nothing here will ever load it.
   */
  retriesFailedLoads(modelId: string): boolean {
    return this.running && !this.stopped && this.registry.llm.has(modelId) && !this.health.get(modelId)?.unhealthy;
  }

  onDemand(signal: DemandSignal): void {
    // A request for an LLM that is marked unhealthy is refused now instead of waiting for a load nobody will try.
    if (signal.waiting > 0 && this.registry.llm.has(signal.model)) {
      const reason = this.unhealthyReason(signal.model);
      if (reason) {
        this.host?.failQueue(signal.model, `${signal.model} is unhealthy: ${reason}`);
        return;
      }
    }
    if (signal.waiting > 0 && !this.activated.has(signal.model)) {
      this.activated.add(signal.model);
      this.rebuildRegistry();
    }
    this.schedule();
  }

  onConfigChange(): void {
    this.reloadConfig();
    this.schedule();
  }

  private reloadConfig(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    try {
      this.cfg = parsePoolConfig(ctx.config.value.pool);
    } catch (error) {
      ctx.log.error({ err: error }, 'config.pool is not valid; keeping the previous pool settings');
    }
    if (!this.injectedProbe && this.cfg.simulate && !(this.probe instanceof FakeGpuProbe)) {
      this.probe = new FakeGpuProbe(this.cfg.gpus.map((gpu) => ({ index: gpu.index, totalMb: gpu.vram_mb, name: gpu.name })));
    }
    this.hardware = this.cfg.simulate ? null : readHardwareState(ctx.paths.home);
    // AMD and Intel cards are not in nvidia-smi: read them from sysfs too.
    if (!this.injectedProbe && !this.cfg.simulate && needsMultiVendorProbe(this.hardware) && !(this.probe instanceof MultiVendorProbe)) {
      this.probe = new MultiVendorProbe(() => this.hardware, () => this.cfg.nvidia_smi);
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = setInterval(() => void this.tick(), this.cfg.tick_ms);
      this.timer.unref();
    }
    this.rebuildRegistry();
  }

  private gpuIndexes(): number[] {
    const indexes = new Set<number>(this.readings.map((reading) => reading.index));
    for (const gpu of this.cfg.gpus) indexes.add(gpu.index);
    if (this.probe instanceof FakeGpuProbe) for (const gpu of this.probe.gpus) indexes.add(gpu.index);
    return [...indexes].sort((a, b) => a - b);
  }

  private rebuildRegistry(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const before = new Set(Object.keys(this.registry.models));
    this.registry = buildRegistry(ctx.config.value, this.cfg, { gpus: this.gpuIndexes(), activated: this.activated, home: ctx.paths.home, hardware: this.hardware });
    for (const problem of this.registry.problems) {
      if (!before.has(`problem:${problem.model}`)) ctx.log.warn(problem, 'pool model could not be registered');
    }
    // A model that left the config cannot be served: its queue fails now, its replicas go when idle (decide).
    for (const id of before) {
      if (this.registry.models[id] || id.startsWith('problem:')) continue;
      const off = this.registry.autoDisabled[id];
      this.queue.failModel(id, off ? `${id} is switched off: ${off}` : `${id} was removed from the configuration`);
    }
  }

  get tunables(): Tunables {
    return {
      minResidencyS: this.cfg.min_residency_s,
      maxServiceS: this.cfg.max_service_s,
      hostRamReserveMb: this.cfg.host_ram_reserve_mb,
      scaleInIdleS: this.cfg.scale_in_idle_s,
      scaleOutWaitS: this.cfg.scale_out_wait_s,
      minYieldIdleS: this.cfg.min_yield_idle_s,
      minReturnIdleS: this.cfg.min_return_idle_s,
      warmStartDelayS: this.cfg.warm_start_delay_s,
      idleFollowsUse: this.cfg.idle_ttl_follows_use,
      idleFollowRamFloorMb: this.cfg.idle_follow_ram_floor_mb,
    };
  }

  /** The tunables as they go over the wire: the names and nesting of `config.pool` (what `PATCH /api/pool` takes). */
  wireTunables(): PoolTunables {
    const cfg = this.cfg;
    return {
      tick_ms: cfg.tick_ms,
      min_residency_s: cfg.min_residency_s,
      max_service_s: cfg.max_service_s,
      host_ram_reserve_mb: cfg.host_ram_reserve_mb,
      scale_in_idle_s: cfg.scale_in_idle_s,
      scale_out_wait_s: cfg.scale_out_wait_s,
      min_yield_idle_s: cfg.min_yield_idle_s,
      min_return_idle_s: cfg.min_return_idle_s,
      warm_start_delay_s: cfg.warm_start_delay_s,
      idle_ttl_follows_use: cfg.idle_ttl_follows_use,
      idle_follow_ram_floor_mb: cfg.idle_follow_ram_floor_mb,
      wait_free_s: cfg.wait_free_s,
      vram_slack_mb: cfg.vram_slack_mb,
      park_ttl_s: cfg.park_ttl_s,
      load_retry: { ...cfg.load_retry },
    };
  }

  get config(): PoolConfig {
    return this.cfg;
  }

  model(id: string): ModelSpec | undefined {
    return this.registry.models[id];
  }

  worker(id: string): WorkerDef | undefined {
    return this.registry.workers[id];
  }

  /** Is this a generator model the pool can serve (registered, not external, not an LLM)? */
  hasGenerator(id: string): boolean {
    const spec = this.registry.models[id];
    return Boolean(spec && !spec.external && !this.registry.llm.has(id));
  }

  /** Why a model cannot be served at all right now (it is marked unhealthy), or null. */
  unhealthyReason(id: string): string | null {
    const entry = this.health.get(id);
    return entry?.unhealthy ? (entry.reason ?? 'its last loads failed') : null;
  }

  /** Wake the scheduler soon (coalesces bursts of events into one evaluation). */
  schedule(): void {
    if (!this.running || this.stopped || this.wake) return;
    this.wake = setTimeout(() => {
      this.wake = null;
      void this.tick();
    }, 10);
    this.wake.unref();
  }

  // ---- observe --------------------------------------------------------------------------------------------

  private async readGpus(force = false): Promise<GpuReading[]> {
    if (!force && Date.now() - this.readingsAt < this.cfg.probe_ttl_ms && this.readingsAt > 0) return this.readings;
    const before = this.readings.length;
    try {
      this.readings = await this.probe.read();
    } catch (error) {
      this.ctx?.log.warn({ error: errorMessage(error) }, 'GPU probe failed; using the last reading');
    }
    this.readingsAt = Date.now();
    this.hostRam = this.probe.hostRamAvailableMb();
    if (this.readings.length !== before) this.rebuildRegistry();
    return this.readings;
  }

  private ownPids(): Set<number> {
    const pids = new Set<number>();
    for (const replica of this.replicas.values()) for (const proc of replica.procs) if (proc.child.pid) pids.add(proc.child.pid);
    for (const snapshot of this.host?.replicas.listReplicas() ?? []) if (snapshot.pid) pids.add(snapshot.pid);
    return pids;
  }

  private need(spec: ModelSpec, gpu: number): number {
    return spec.vramByGpu[gpu] ?? spec.vramMb;
  }

  private allReplicas(): ReplicaState[] {
    const list: ReplicaState[] = [];
    const seen = new Set<string>();
    for (const snapshot of this.host?.replicas.listReplicas() ?? []) {
      if (snapshot.type !== 'llama-server') continue;
      const state = ({ starting: 'loading', ready: 'ready', draining: 'draining', stopping: 'unloading', stopped: null, failed: null } as const)[snapshot.state];
      if (!state) continue;
      seen.add(snapshot.id);
      const started = snapshot.started_at ?? nowS();
      list.push({
        id: snapshot.id,
        model: snapshot.model,
        gpus: snapshotGpus(snapshot),
        state,
        busy: snapshot.busy,
        capacity: snapshot.capacity,
        loadedAt: state === 'loading' ? started : started + (snapshot.load_s ?? 0),
        lastUsedAt: snapshot.last_used_at ?? started,
        drainFor: this.llmDrainFor.get(snapshot.id) ?? null,
      });
    }
    for (const [id, pending] of this.llmPending) if (!seen.has(id)) list.push(pending);
    for (const replica of this.replicas.values()) {
      list.push({ id: replica.id, model: replica.model, gpus: replica.gpus, state: replica.state, busy: replica.busy, capacity: replica.capacity, loadedAt: replica.loadedAt, lastUsedAt: replica.lastUsedAt, drainFor: replica.drainFor });
    }
    // External reservations are permanent residents.
    for (const spec of Object.values(this.registry.models)) {
      if (spec.external) list.push({ id: replicaId(spec.id, spec.home), model: spec.id, gpus: spec.home, state: 'ready', busy: 0, capacity: 0, loadedAt: 0, lastUsedAt: 0 });
    }
    return list;
  }

  private buildState(readings: GpuReading[], now: number): PoolState {
    const replicas = this.allReplicas();
    const own = this.ownPids();
    const drained = new Set(this.cfg.drained);
    const byIndex = new Map(readings.map((reading) => [reading.index, reading]));
    const gpus: GpuState[] = [];
    for (const index of this.gpuIndexes()) {
      const reading = byIndex.get(index);
      const configured = this.cfg.gpus.find((gpu) => gpu.index === index);
      const totalMb = reading?.totalMb || configured?.vram_mb || 0;
      const residents = replicas.filter((replica) => replica.gpus.includes(index));
      const reservedBy = (filter: (replica: ReplicaState) => boolean): number =>
        residents.filter(filter).reduce((sum, replica) => {
          const spec = this.registry.models[replica.model];
          return sum + (spec ? this.need(spec, index) : 0);
        }, 0);
      let foreignMb = 0;
      if (reading) {
        const externalMb = reservedBy((replica) => this.registry.models[replica.model]?.external === true);
        if (reading.processes) {
          // Anything that is not one of our live replicas (by process group) is unavailable: other users' processes,
          // our own parked workers' CUDA contexts, leftovers. Declared external reservations are already counted.
          const others = reading.processes.filter((entry) => !own.has(entry.pid) && !own.has(processGroup(entry.pid) ?? -1));
          foreignMb = Math.max(0, others.reduce((sum, entry) => sum + entry.usedMb, 0) - externalMb);
        } else {
          foreignMb = Math.max(0, reading.usedMb - reservedBy(() => true));
        }
      }
      const avoid = this.avoid.get(index) ?? {};
      for (const [model, until] of Object.entries(avoid)) if (until <= now) delete avoid[model];
      const thermal = this.thermal?.gpu(index);
      gpus.push({ index, totalMb, foreignMb, draining: drained.has(index), avoid: { ...avoid }, ...(thermal ? { thermal } : {}) });
    }
    this.gpuStates = gpus;
    const demand: PoolState['demand'] = {};
    for (const id of Object.keys(this.registry.models)) {
      const signal = this.registry.llm.has(id) ? this.host?.demand(id) : this.registry.models[id]?.external ? undefined : this.queue.demand(id);
      if (!signal) continue;
      demand[id] = { waiting: signal.waiting, running: signal.running, oldestWaitS: signal.oldest_wait_s, topClass: signal.top_class, topRank: signal.top_rank ?? null };
      const swarm = this.registry.llm.has(id) ? this.ctx?.llm?.swarms.demand(id) : undefined;
      if (swarm) (demand[id] as PoolState['demand'][string]).swarm = swarm;
      if (signal.waiting > 0 && !this.registry.llm.has(id)) {
        const constrained = this.queue.constrainedDemand(id);
        if (constrained.length) (demand[id] as PoolState['demand'][string]).constrained = constrained.map((group) => ({ constraint: group.constraint, waiting: group.waiting, oldestWaitS: group.oldest_wait_s, topClass: group.top_class, topRank: group.top_rank ?? null }));
      }
    }
    const health: PoolState['health'] = {};
    for (const [id, entry] of this.health) {
      // An unhealthy model gets another chance after a while.
      if (entry.unhealthy && this.cfg.load_retry.unhealthy_retry_s > 0 && now - entry.since >= this.cfg.load_retry.unhealthy_retry_s) {
        this.health.delete(id);
        continue;
      }
      health[id] = { failures: entry.failures, retryAt: entry.retryAt, unhealthy: entry.unhealthy, reason: entry.reason };
    }
    const margin = this.thermal?.marginC();
    return { gpus, replicas, models: this.registry.models, demand, hostRamAvailableMb: this.hostRam, health, contested: this.contested, pinned: this.cfg.pinned, ...(this.quadAvoid.size ? { quadAvoid: Object.fromEntries(this.quadAvoid) } : {}), ...(this.firstDecisionAt !== null ? { startedAt: this.firstDecisionAt } : {}), ...(margin !== undefined && margin !== null ? { coolerMarginC: margin } : {}) };
  }

  // ---- decide and act -------------------------------------------------------------------------------------

  private async tick(): Promise<void> {
    if (!this.running || this.stopped) return;
    if (this.ticking) {
      this.again = true;
      return;
    }
    this.ticking = true;
    try {
      const readings = await this.readGpus();
      if (this.stopped) return;
      const now = nowS();
      this.firstDecisionAt ??= now;
      const state = this.buildState(readings, now);
      const result = decide(state, now, this.tunables);
      this.contested = result.contested;
      this.noteDecisions(result.decisions, now);
      for (const action of result.actions) this.execute(action);
    } catch (error) {
      this.ctx?.log.error({ err: error }, 'pool scheduler tick failed');
    } finally {
      this.ticking = false;
      if (this.again) {
        this.again = false;
        this.schedule();
      }
    }
  }

  private noteDecisions(decisions: Decision[], now: number): void {
    const key = (list: Decision[]): string => list.map((entry) => `${entry.model}|${entry.reason.replace(/\d+ s\b/g, 'N s')}`).join('\n');
    const changed = key(decisions) !== key(this.decisions);
    this.decisions = decisions;
    if (!changed) return;
    const stamped = decisions.map((entry) => ({ time: now, ...entry }));
    this.decisionLog.unshift(...stamped);
    this.decisionLog.length = Math.min(this.decisionLog.length, 200);
    this.emit('decisions', stamped);
  }

  /** Why a model's jobs are waiting, in words; null when nothing holds it back. */
  waitingReason(model: string): string | null {
    return this.decisions.find((entry) => entry.model === model)?.reason ?? null;
  }

  private execute(action: Action): void {
    const log = this.ctx?.log;
    if (action.type === 'drain') {
      log?.info({ replica: action.replica, for: action.forModel, cause: action.cause }, 'draining replica');
      const replica = this.replicas.get(action.replica);
      if (replica) {
        this.setState(replica, 'draining');
        replica.drainFor = action.forModel;
        replica.cause = action.cause;
      } else {
        this.llmDrainFor.set(action.replica, action.forModel);
        this.llmCause.set(action.replica, action.cause);
        this.host?.replicas.setDraining(action.replica, true);
      }
      return;
    }
    if (action.type === 'undrain') {
      const replica = this.replicas.get(action.replica);
      if (replica) {
        replica.drainFor = null;
        this.setState(replica, 'ready');
        this.queue.dispatch(replica.model);
      } else {
        this.llmDrainFor.delete(action.replica);
        this.host?.replicas.setDraining(action.replica, false);
      }
      return;
    }
    if (action.type === 'unload') {
      void this.unload(action.replica, action.cause, false).catch((error: unknown) => log?.warn({ replica: action.replica, error: errorMessage(error) }, 'unload failed'));
      return;
    }
    this.load(action);
  }

  private load(action: Extract<Action, { type: 'load' }>): void {
    const spec = this.registry.models[action.model];
    const log = this.ctx?.log;
    if (!spec || !this.host) return;
    const id = replicaId(spec.id, action.gpus);
    const started = Date.now();
    log?.info({ model: spec.id, gpus: action.gpus, evict: action.evict, cause: action.cause }, 'loading model');
    const from = action.evict.map((victim) => this.replicas.get(victim)?.model ?? victim.split('@')[0] ?? victim);
    // Mark the victims at once, so no slot is handed out on a replica that is about to go.
    for (const victim of action.evict) {
      const replica = this.replicas.get(victim);
      if (replica) this.setState(replica, 'unloading');
      else this.host.replicas.setDraining(victim, true);
    }
    if (action.evict.length) this.waitingFor.set(id, [...action.evict]);
    const evictAll = async (): Promise<number> => {
      const begin = Date.now();
      try {
        await Promise.all(action.evict.map((victim) => this.unload(victim, action.cause.startsWith('rotation') ? action.cause : `evict: ${spec.id} needs GPU ${action.gpus.join(' + ')}`, true)));
        if (action.evict.length) await this.waitFree(spec, action.gpus);
      } finally {
        this.waitingFor.delete(id);
      }
      return Date.now() - begin;
    };

    if (this.registry.llm.has(spec.id)) {
      const now = nowS();
      this.llmPending.set(id, { id, model: spec.id, gpus: action.gpus, state: 'loading', busy: 0, capacity: spec.capacity, loadedAt: now, lastUsedAt: now });
      this.llmCause.set(id, action.cause);
      void (async () => {
        await evictAll();
        const snapshot = await this.host?.replicas.ensureReplica(spec.id, action.gpus.length > 1 ? action.gpus : (action.gpus[0] ?? null), action.cause);
        if (snapshot?.pid) this.rememberChild(`llm:${id}`, snapshot.pid);
      })()
        .then(() => this.loadSucceeded(spec.id))
        .catch((error: unknown) => this.loadFailed(spec, action.gpus, errorMessage(error), { avoid: !(error instanceof WaitFreeError) }))
        .finally(() => {
          this.llmPending.delete(id);
          this.schedule();
        });
      return;
    }

    const now = nowS();
    const replica: WorkerReplica = {
      id,
      model: spec.id,
      gpus: action.gpus,
      state: 'loading',
      busy: 0,
      capacity: spec.capacity,
      loadedAt: now,
      lastUsedAt: now,
      since: now,
      drainFor: null,
      cause: action.cause,
      procs: [],
      jobs: new Set(),
      idleWaiters: [],
    };
    this.replicas.set(id, replica);
    this.emit('replica', this.replicaView(replica));
    let unloadMs = 0;
    void (async () => {
      unloadMs = await evictAll();
      await this.startWorkers(replica, spec);
    })()
      .then(() => {
        if (this.replicas.get(id) !== replica || replica.state !== 'loading') return;
        replica.loadedAt = nowS();
        replica.lastUsedAt = replica.loadedAt;
        this.setState(replica, 'ready');
        this.loadSucceeded(spec.id);
        const total = Date.now() - started;
        this.recordSwitch({ model: spec.id, replica: id, gpu: action.gpus[0] ?? null, action: 'load', cause: action.cause, duration_ms: total, ok: true, detail: { gpus: action.gpus, from, unload_ms: unloadMs, load_ms: total - unloadMs } });
        this.queue.dispatch(spec.id);
      })
      .catch(async (error: unknown) => {
        const message = errorMessage(error);
        const mine = this.replicas.get(id) === replica;
        if (mine) {
          this.replicas.delete(id);
          replica.state = 'failed';
          this.emit('replica', this.replicaView(replica));
        }
        if (!this.stopped) {
          // Before anything asynchronous: the next decision must already see the back-off and the GPU to avoid.
          this.recordSwitch({ model: spec.id, replica: id, gpu: action.gpus[0] ?? null, action: 'load', cause: action.cause, duration_ms: Date.now() - started, ok: false, detail: { gpus: action.gpus, from, error: message.slice(0, 300) } });
          // VRAM that was not given back in time is no fault of these GPUs: avoiding them would push the model onto
          // another group and evict whoever lives there (the 27B chat model on GPU 0 for video's pair [1, 0]).
          this.loadFailed(spec, action.gpus, message, { avoid: !(error instanceof WaitFreeError) });
        }
        if (mine) await this.killProcs(replica.procs);
      })
      .finally(() => this.schedule());
  }

  private loadSucceeded(model: string): void {
    this.health.delete(model);
  }

  /** Rollback is the next decision: the model avoids these GPUs, backs off, and whoever was evicted comes back. */
  private loadFailed(spec: ModelSpec, gpus: number[], message: string, options: { avoid?: boolean } = {}): void {
    if (this.stopped) return;
    const retry = this.cfg.load_retry;
    const now = nowS();
    const entry = this.health.get(spec.id) ?? { failures: 0, retryAt: 0, unhealthy: false, reason: null, since: now };
    entry.failures += 1;
    entry.retryAt = now + retry.backoff_s * 2 ** (entry.failures - 1);
    entry.reason = message.slice(0, 300);
    entry.since = now;
    // A group of four that failed: the model keeps away from groups of four for half an hour and the cards themselves
    // are not avoided, so its next try is a pair (which worked before four existed) instead of no video at all.
    const quad = gpus.length > 2 && (spec.quads ?? []).some((group) => group.length === gpus.length && group.every((gpu) => gpus.includes(gpu)));
    if (quad) this.quadAvoid.set(spec.id, now + Math.max(1800, retry.avoid_gpu_s));
    else if (options.avoid !== false && retry.avoid_gpu_s > 0) {
      for (const gpu of gpus) this.avoid.set(gpu, { ...this.avoid.get(gpu), [spec.id]: now + retry.avoid_gpu_s });
    }
    if (entry.failures >= retry.max_failures) {
      entry.unhealthy = true;
      const reason = `${spec.id} failed to load ${entry.failures} times in a row; last error: ${entry.reason}`;
      this.ctx?.log.error({ model: spec.id, failures: entry.failures, error: entry.reason }, 'model marked unhealthy');
      if (this.registry.llm.has(spec.id)) this.host?.failQueue(spec.id, reason);
      else this.queue.failModel(spec.id, reason);
      this.emit('unhealthy', spec.id, reason);
    } else {
      this.ctx?.log.warn({ model: spec.id, gpus, failures: entry.failures, retry_in_s: Math.round(entry.retryAt - now), error: entry.reason }, 'model load failed');
    }
    this.health.set(spec.id, entry);
  }

  /**
   * Poll the GPUs until the memory an unload should have freed is really free (legacy `wait_free`). An evicted model
   * that parks keeps its process, and with it a CUDA context and allocator cache on the card (about 3.4 GB was seen on
   * GPUs 2 + 3): when a card is short, parked processes on it are ended once, so their memory goes to the load that
   * evicted them instead of failing it.
   */
  private async waitFree(spec: ModelSpec, gpus: number[]): Promise<void> {
    const deadline = Date.now() + this.cfg.wait_free_s * 1000;
    let released = false;
    for (;;) {
      const readings = await this.readGpus(true);
      const short = gpus
        .map((gpu) => {
          const reading = readings.find((entry) => entry.index === gpu);
          return reading ? { gpu, free: reading.totalMb - reading.usedMb, need: this.need(spec, gpu) } : null;
        })
        .filter((entry): entry is { gpu: number; free: number; need: number } => entry !== null && entry.free < entry.need - this.cfg.vram_slack_mb);
      const first = short[0];
      if (!first) return;
      if (!released) {
        released = true;
        if (await this.releaseParked(short.map((entry) => entry.gpu), replicaId(spec.id, gpus), `${spec.id} needs GPU ${gpus.join(' + ')}`)) continue;
      }
      if (Date.now() >= deadline || this.stopped) throw new WaitFreeError(`GPU ${first.gpu} has only ${first.free} MiB free; ${first.need} MiB is required`);
      await sleep(Math.min(2000, Math.max(100, this.cfg.tick_ms)));
    }
  }

  /** End the parked processes on any of `gpus` (except `keep`, the replica being loaded). Resolves once they exited. */
  private async releaseParked(gpus: number[], keep: string, cause: string): Promise<boolean> {
    const victims = [...this.parked].filter(([id, entry]) => id !== keep && entry.gpus.some((gpu) => gpus.includes(gpu)));
    if (!victims.length) return false;
    this.ctx?.log.info({ parked: victims.map(([id]) => id), gpus, cause }, 'ending parked workers to free VRAM');
    await Promise.all(
      victims.map(async ([id, entry]) => {
        if (this.parked.get(id) !== entry) return;
        this.parked.delete(id);
        clearTimeout(entry.timer);
        await this.killProcs(entry.procs);
      }),
    );
    return true;
  }

  // ---- worker processes -----------------------------------------------------------------------------------

  private async allocatePort(): Promise<number> {
    const base = this.cfg.worker_port_base;
    for (let port = base; port < base + 100; port += 1) {
      if (this.usedPorts.has(port)) continue;
      this.usedPorts.add(port);
      // A two-GPU worker's ranks meet through a private file, not a port (SEC-15): only this port is needed.
      if (await portFree(port)) return port;
      this.usedPorts.delete(port);
    }
    throw new Error(`no free loopback port in ${base}-${base + 99} for a worker`);
  }

  private async spawnProc(def: WorkerDef, replica: WorkerReplica): Promise<WorkerProc> {
    const ctx = this.ctx as AppContext;
    const port = await this.allocatePort();
    const token = randomToken(24);
    const label = replica.gpus.join(',');
    const mps = mpsEnv(def.mps, replica.gpus, this.cfg.mps_pipe_dirs);
    if (mps.skipped) ctx.log.info({ worker: def.id, gpus: replica.gpus, reason: mps.skipped }, 'worker starts without CUDA MPS');
    else if (def.mps) ctx.log.info({ worker: def.id, gpus: replica.gpus, pipe: mps.env.CUDA_MPS_PIPE_DIRECTORY }, 'worker uses CUDA MPS');
    const childId = `worker-${def.id}-${replica.gpus.length ? `gpu${replica.gpus.join('-')}` : 'cpu'}`;
    await ctx.supervisor.remove(childId);
    const child = ctx.supervisor.add({
      id: childId,
      kind: `worker:${def.id}`,
      cmd: def.cmd,
      args: [...def.args, '--port', String(port), '--gpu', label || 'cpu', '--parent-pid', String(process.pid)],
      cwd: def.cwd,
      env: {
        ...def.env,
        // Moon-Pie's download guard: a worker's Hugging Face client opens few parallel connections (settings.models).
        ...hfDownloadEnv(ctx.config.settings.models),
        MOONPIE_WORKER_TOKEN: token,
        MOONPIE_HOME: ctx.paths.home,
        // CUDA_VISIBLE_DEVICES for NVIDIA; HIP_VISIBLE_DEVICES / GGML_VK_VISIBLE_DEVICES for AMD and Intel cards.
        ...deviceEnv(replica.gpus, this.hardware?.gpus ?? [], this.hardware?.hsa_override ?? null),
        CUDA_DEVICE_ORDER: 'PCI_BUS_ID',
        ...mps.env,
      },
      health: {
        url: `http://127.0.0.1:${port}/health`,
        intervalMs: 5000,
        startTimeoutMs: 120_000,
        failuresBeforeRestart: 1_000_000,
        // Before the token goes anywhere: what answers on the port must prove it holds the token (HMAC of a nonce).
        verify: () => proveWorker(port, token),
      },
      // The scheduler decides what to do with a dead worker; the supervisor must not bring it back by itself.
      restart: { enabled: false },
      stopTimeoutMs: (def.shutdownGraceS + 10) * 1000,
      redact: [token],
    });
    const proc: WorkerProc = { workerId: def.id, childId, port, token, client: new WorkerClient(`http://127.0.0.1:${port}`, token), child, def };
    replica.procs.push(proc);
    child.on('exit', (exit) => this.onWorkerExit(replica, proc, exit));
    await child.start();
    if (child.pid) this.rememberChild(childId, child.pid);
    return proc;
  }

  private async loadProc(proc: WorkerProc, replica: WorkerReplica): Promise<void> {
    await proc.client.load(proc.def.loadOptions);
    const deadline = Date.now() + proc.def.loadTimeoutS * 1000;
    for (;;) {
      if (replica.state !== 'loading' || this.stopped) throw new Error('the load was abandoned');
      const health = await proc.client.health().catch(() => null);
      const status = health?.load?.status;
      if (status === 'loaded') return;
      if (status === 'failed') throw new Error(`${proc.workerId} failed to load: ${health?.load?.error ?? 'no reason given'}`);
      if (proc.child.state !== 'running' && proc.child.state !== 'unhealthy') throw new Error(`${proc.workerId} worker exited while loading; see ${proc.child.status().log_file ?? 'its log'}`);
      if (Date.now() > deadline) throw new Error(`${proc.workerId} did not finish loading in ${proc.def.loadTimeoutS} s`);
      await sleep(health ? 150 : 500);
    }
  }

  private async startWorkers(replica: WorkerReplica, spec: ModelSpec): Promise<void> {
    const def = this.registry.workers[spec.id];
    if (!def) throw new Error(`no worker is registered for ${spec.id}`);
    const parked = this.parked.get(replica.id);
    if (parked) {
      // Weights are still in host RAM: this load takes seconds.
      this.parked.delete(replica.id);
      clearTimeout(parked.timer);
      replica.procs.push(...parked.procs);
      for (const proc of parked.procs) {
        proc.child.removeAllListeners('exit');
        proc.child.on('exit', (exit) => this.onWorkerExit(replica, proc, exit));
      }
      await Promise.all(replica.procs.map((proc) => this.loadProc(proc, replica)));
      return;
    }
    // Companions first (the legacy pool started the Stable Audio / voice process before the main one).
    for (const companion of def.companions) {
      const companionDef = this.registry.workers[companion];
      if (!companionDef) throw new Error(`${spec.id} needs the ${companion} worker, which is not registered`);
      await this.spawnProc(companionDef, replica);
    }
    const main = await this.spawnProc(def, replica);
    replica.procs.unshift(replica.procs.splice(replica.procs.indexOf(main), 1)[0] as WorkerProc);
    // Sequentially: two loads at once would both peak on the same card.
    for (const proc of replica.procs) await this.loadProc(proc, replica);
  }

  private onWorkerExit(replica: WorkerReplica, proc: WorkerProc, exit: { code: number | null; signal: NodeJS.Signals | null }): void {
    this.usedPorts.delete(proc.port);
    this.forgetChild(proc.childId);
    if (this.stopped || this.replicas.get(replica.id) !== replica) return;
    if (replica.state === 'unloading' || replica.state === 'loading' || replica.state === 'failed') return;
    // A worker died under a ready replica: its jobs are gone with it.
    this.crashed(replica, `${proc.workerId} worker exited unexpectedly (${exit.signal ? `signal ${exit.signal}` : `code ${exit.code}`})`);
  }

  private crashed(replica: WorkerReplica, reason: string): void {
    if (this.stopped || this.replicas.get(replica.id) !== replica) return;
    this.ctx?.log.error({ replica: replica.id, reason }, 'worker lost');
    this.replicas.delete(replica.id);
    replica.state = 'failed';
    void this.killProcs(replica.procs, true);
    for (const waiter of replica.idleWaiters.splice(0)) waiter();
    this.recordSwitch({ model: replica.model, replica: replica.id, gpu: replica.gpus[0] ?? null, action: 'unload', cause: 'crashed', duration_ms: null, ok: false, detail: { gpus: replica.gpus, error: reason } });
    this.emit('replica', this.replicaView(replica));
    this.emit('lost', replica.id, reason);
    const spec = this.registry.models[replica.model];
    if (spec) this.loadFailed(spec, replica.gpus, reason, { avoid: false });
    this.schedule();
  }

  /**
   * A job found its worker dead or unusable (the stream broke, or the worker reported `worker_fatal`): take the
   * replica out at once, so the retry and every other queued job get a fresh worker instead of the corpse.
   */
  workerFailed(replicaId: string, reason: string): void {
    const replica = this.replicas.get(replicaId);
    if (replica && replica.state !== 'unloading' && replica.state !== 'loading') this.crashed(replica, reason);
  }

  /** `hard`: the worker is dead or stuck, so its process group is killed outright instead of asked to shut down. */
  private async killProcs(procs: WorkerProc[], hard = false): Promise<void> {
    const ctx = this.ctx;
    if (!ctx) return;
    await Promise.all(
      procs.map(async (proc) => {
        if (hard && proc.child.pid) {
          try {
            process.kill(-proc.child.pid, 'SIGKILL');
          } catch {
            // Already gone.
          }
        }
        await ctx.supervisor.remove(proc.childId).catch(() => undefined);
        this.usedPorts.delete(proc.port);
        this.forgetChild(proc.childId);
      }),
    );
  }

  /** Unload a replica (it must be idle unless `force`). Resolves when its VRAM has been given back. */
  private async unload(id: string, cause: string, evict: boolean): Promise<void> {
    const replica = this.replicas.get(id);
    if (!replica) {
      // An LLM replica: the replica manager stops it and writes the switch row.
      this.llmDrainFor.delete(id);
      await this.host?.replicas.stopReplica(id, { drain: true, cause: evict && !cause.startsWith('evict') ? `evict: ${cause}` : cause });
      this.forgetChild(`llm:${id}`);
      return;
    }
    if (replica.busy > 0) await new Promise<void>((resolve) => replica.idleWaiters.push(resolve));
    if (this.replicas.get(id) !== replica) return;
    const started = Date.now();
    this.setState(replica, 'unloading');
    const def = this.registry.workers[replica.model];
    let parkedOk = false;
    if (def?.park && !this.stopped && replica.procs.length > 0) {
      try {
        await Promise.all(replica.procs.map((proc) => proc.client.unload('park')));
        parkedOk = true;
      } catch (error) {
        this.ctx?.log.warn({ replica: id, error: errorMessage(error) }, 'park failed; stopping the worker instead');
      }
    }
    if (parkedOk) {
      const procs = replica.procs;
      for (const proc of procs) {
        proc.child.removeAllListeners('exit');
        proc.child.on('exit', () => {
          this.usedPorts.delete(proc.port);
          this.forgetChild(proc.childId);
          const entry = this.parked.get(id);
          if (entry?.procs === procs) {
            clearTimeout(entry.timer);
            this.parked.delete(id);
            void this.killProcs(procs);
          }
        });
      }
      const timer = setTimeout(() => {
        if (this.parked.get(id)?.procs !== procs) return;
        this.parked.delete(id);
        void this.killProcs(procs);
      }, this.cfg.park_ttl_s * 1000);
      timer.unref();
      this.parked.set(id, { procs, timer, since: nowS(), gpus: replica.gpus });
    } else {
      // Ask nicely first (the worker frees its memory and exits 0), then make sure the group is gone.
      await Promise.all(replica.procs.map((proc) => proc.client.unload('exit', true, 5).catch(() => undefined)));
      await this.killProcs(replica.procs);
    }
    this.replicas.delete(id);
    replica.procs = [];
    this.recordSwitch({ model: replica.model, replica: id, gpu: replica.gpus[0] ?? null, action: evict ? 'evict' : 'unload', cause, duration_ms: Date.now() - started, ok: true, detail: { gpus: replica.gpus, parked: parkedOk } });
    replica.state = 'failed';
    this.emit('replica', { ...this.replicaView(replica), state: 'unloading' });
    this.schedule();
  }

  /** Kill a replica whose worker misbehaves (a job that ignores cancel). Its running jobs are lost. */
  async recycle(id: string, cause: string): Promise<void> {
    const replica = this.replicas.get(id);
    if (!replica) return;
    this.replicas.delete(id);
    replica.state = 'failed';
    for (const waiter of replica.idleWaiters.splice(0)) waiter();
    await this.killProcs(replica.procs, true);
    this.recordSwitch({ model: replica.model, replica: id, gpu: replica.gpus[0] ?? null, action: 'unload', cause, duration_ms: null, ok: true, detail: { gpus: replica.gpus, recycled: true } });
    this.emit('replica', this.replicaView(replica));
    this.emit('lost', id, cause);
    this.schedule();
  }

  private setState(replica: WorkerReplica, state: PoolReplicaState): void {
    if (replica.state === state) return;
    replica.state = state;
    replica.since = nowS();
    this.emit('replica', this.replicaView(replica));
  }

  // ---- slots (generator queue) ----------------------------------------------------------------------------

  /**
   * The GPU constraint of one job: what `config.pool.models.<id>.ops.<op>.gpu` (or the worker manifest's
   * `ops.<op>.gpu`) says for the op, with the rules whose `over` the job's `cost` exceeds. Undefined when the op has
   * none. THE HOOK FOR THE GENERATORS: pass the result as `constraint` to `pool.queue.acquire({...})`.
   *
   * `cost` is the op's own measure of how heavy the job is; for the 3D `bake` op it is
   * `target_faces * (texture_size / 4096) ** 2` (the legacy PBR budget). Without a cost only the op's plain fields apply.
   */
  constraintFor(modelId: string, op: string, cost?: number): GpuConstraint | undefined {
    const rules = this.registry.workers[modelId]?.opGpu[op];
    if (!rules) return undefined;
    const parts: GpuConstraint[] = [{ exclude_gpus: rules.exclude_gpus, vram_mb: rules.vram_mb, min_free_vram_mb: rules.min_free_vram_mb }];
    if (cost !== undefined && Number.isFinite(cost)) for (const rule of rules.rules) if (cost > rule.over) parts.push(rule);
    const merged = mergeConstraints(parts);
    return isConstraining(merged) ? merged : undefined;
  }

  /** Why a job with this constraint cannot run on a replica right now, or null when it can. */
  private constraintBlocks(replica: { id: string; model: string; gpus: number[] }, constraint: GpuConstraint): string | null {
    const spec = this.registry.models[replica.model];
    if (!spec || replica.gpus.length === 0) return null;
    const all = this.allReplicas();
    for (const index of replica.gpus) {
      const gpu = this.gpuStates.find((entry) => entry.index === index);
      if (!gpu) {
        if (constraint.exclude_gpus?.includes(index)) return `GPU ${index} is excluded for this job`;
        continue;
      }
      const others = all.reduce((sum, other) => {
        const otherSpec = this.registry.models[other.model];
        return other.id === replica.id || !otherSpec || !other.gpus.includes(index) ? sum : sum + this.need(otherSpec, index);
      }, 0);
      const refusal = constraintRefusal(constraint, gpu, others, this.need(spec, index));
      if (refusal) return refusal;
    }
    return null;
  }

  tryAcquire(modelId: string, constraint?: GpuConstraint): SlotLease | null {
    let best: WorkerReplica | null = null;
    for (const replica of this.replicas.values()) {
      if (replica.model !== modelId || replica.state !== 'ready' || replica.busy >= replica.capacity) continue;
      if (constraint && this.constraintBlocks(replica, constraint) !== null) continue;
      const load = replica.busy / replica.capacity;
      const bestLoad = best ? best.busy / best.capacity : Infinity;
      // Equally loaded replicas: the one on a cooler card (or one the thermal governor is not holding back) first.
      const heat = (r: WorkerReplica): number => (this.thermal ? slotHeat(r.gpus, (i) => this.thermal?.gpu(i)) : 0);
      if (!best || load < bestLoad || (load === bestLoad && this.thermal?.marginC() != null && heat(replica) < heat(best))) best = replica;
    }
    const main = best?.procs[0];
    if (!best || !main) return null;
    const replica = best;
    replica.busy += 1;
    replica.lastUsedAt = nowS();
    const leaseId = `lease_${++this.leaseSeq}`;
    let released = false;
    const companions: Record<string, WorkerClient> = {};
    for (const proc of replica.procs.slice(1)) companions[proc.workerId] = proc.client;
    const lease: WorkerLease = {
      replicaId: replica.id,
      model: replica.model,
      baseUrl: main.client.baseUrl,
      upstreamModel: main.workerId,
      authorization: null,
      gpus: replica.gpus,
      client: main.client,
      companions,
      release: () => {
        if (released) return;
        released = true;
        this.leases.delete(leaseId);
        replica.busy = Math.max(0, replica.busy - 1);
        replica.lastUsedAt = nowS();
        if (replica.busy === 0) for (const waiter of replica.idleWaiters.splice(0)) waiter();
        this.schedule();
      },
    };
    this.leases.set(leaseId, { id: leaseId, job_id: '', model: replica.model, replica: replica.id, class: 'standard', since: nowS() });
    (lease as WorkerLease & { leaseId: string }).leaseId = leaseId;
    return lease;
  }

  /** Attach the job to its lease, for the snapshot. */
  bindLease(lease: SlotLease, jobId: string, cls: PriorityClass): void {
    const entry = this.leases.get((lease as SlotLease & { leaseId?: string }).leaseId ?? '');
    if (entry) {
      entry.job_id = jobId;
      entry.class = cls;
    }
    this.replicas.get(lease.replicaId)?.jobs.add(jobId);
  }

  unbindLease(lease: SlotLease, jobId: string): void {
    this.replicas.get(lease.replicaId)?.jobs.delete(jobId);
  }

  freeSlots(modelId: string): number {
    let free = 0;
    for (const replica of this.replicas.values()) if (replica.model === modelId && replica.state === 'ready') free += Math.max(0, replica.capacity - replica.busy);
    return free;
  }

  capacity(modelId: string): number {
    let total = 0;
    for (const replica of this.replicas.values()) if (replica.model === modelId && (replica.state === 'ready' || replica.state === 'loading')) total += replica.capacity;
    return total;
  }

  /**
   * A worker process of this model that can run a CPU op right now (`requires_model: false`): a ready replica, or a
   * parked process. Null when none is up; the caller then queues the op like any job.
   */
  cpuWorker(modelId: string): WorkerClient | null {
    for (const replica of this.replicas.values()) {
      if (replica.model === modelId && (replica.state === 'ready' || replica.state === 'draining') && replica.procs[0]) return replica.procs[0].client;
    }
    for (const [id, entry] of this.parked) if (id.startsWith(`${modelId}@`) && entry.procs[0]) return entry.procs[0].client;
    return null;
  }

  /** The replica that is loading for a model right now, if any (jobs at the head of its queue show "loading"). */
  loadingReplica(modelId: string): { id: string; gpus: number[] } | null {
    for (const replica of this.replicas.values()) if (replica.model === modelId && replica.state === 'loading') return { id: replica.id, gpus: replica.gpus };
    return null;
  }

  // ---- children registry (orphan cleanup) -----------------------------------------------------------------

  private childrenFile(): string {
    return join((this.ctx as AppContext).paths.state, 'pool-children.json');
  }

  private rememberChild(id: string, pid: number): void {
    const start = processStartTime(pid);
    if (!start || this.children.get(id)?.pid === pid) return;
    this.children.set(id, { id, pid, start });
    this.saveChildren();
  }

  private forgetChild(id: string): void {
    if (this.children.delete(id)) this.saveChildren();
  }

  private saveChildren(): void {
    if (!this.ctx) return;
    try {
      writeFileAtomic(this.childrenFile(), JSON.stringify([...this.children.values()]), 0o600);
    } catch {
      // The state directory is gone (shutdown of a temporary home).
    }
  }

  // ---- admin ----------------------------------------------------------------------------------------------

  /** Persist a change to `config.pool` (it is applied through the config change event). */
  private patchPool(patch: Record<string, unknown>): void {
    (this.ctx as AppContext).config.patch({ pool: patch });
    this.reloadConfig();
    this.schedule();
  }

  /** Keep a model loaded until `unpin`. Also clears an unhealthy mark, so an admin can retry at once. */
  pin(modelId: string): void {
    this.health.delete(modelId);
    this.quadAvoid.delete(modelId);
    for (const avoid of this.avoid.values()) delete avoid[modelId];
    if (!this.cfg.pinned.includes(modelId)) this.patchPool({ pinned: [...this.cfg.pinned, modelId] });
    else this.schedule();
  }

  unpin(modelId: string): void {
    if (this.cfg.pinned.includes(modelId)) this.patchPool({ pinned: this.cfg.pinned.filter((id) => id !== modelId) });
  }

  /**
   * Unpin a model and unload its replicas once they are idle, and clear the records of its failed LLM replicas (they
   * hold nothing, but stay listed until a retry or this replaces them). Returns the replica ids being unloaded.
   */
  unloadModel(modelId: string, cause: string): string[] {
    this.unpin(modelId);
    const ids = this.allReplicas().filter((replica) => replica.model === modelId && (replica.state === 'ready' || replica.state === 'draining')).map((replica) => replica.id);
    for (const id of ids) {
      const replica = this.replicas.get(id);
      if (replica) this.setState(replica, 'draining');
      else this.host?.replicas.setDraining(id, true);
      void this.unload(id, cause, false).catch((error: unknown) => this.ctx?.log.warn({ replica: id, error: errorMessage(error) }, 'unload failed'));
    }
    const failed = (this.host?.replicas.listReplicas() ?? []).filter((snapshot) => snapshot.model === modelId && snapshot.type === 'llama-server' && snapshot.state === 'failed').map((snapshot) => snapshot.id);
    for (const id of failed) {
      void this.unload(id, cause, false).catch((error: unknown) => this.ctx?.log.warn({ replica: id, error: errorMessage(error) }, 'clearing a failed replica failed'));
    }
    return [...ids, ...failed];
  }

  /** "Enable anyway" (Settings → Hardware): register `model` on every card whatever the scan says, or stop doing so. */
  setForceEnabled(model: string, on: boolean): void {
    const set = new Set(this.cfg.hardware.force_enabled);
    if (on) set.add(model);
    else set.delete(model);
    this.patchPool({ hardware: { ...this.cfg.hardware, force_enabled: [...set].sort() } });
  }

  setDrained(gpu: number, drained: boolean): void {
    const set = new Set(this.cfg.drained);
    if (drained) set.add(gpu);
    else set.delete(gpu);
    this.patchPool({ drained: [...set].sort((a, b) => a - b) });
  }

  // ---- snapshot -------------------------------------------------------------------------------------------

  private recordSwitch(entry: Omit<PoolSwitch, 'id' | 'time'>): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const time = nowS();
    let id = 0;
    try {
      id = ctx.db.run(
        'INSERT INTO switches (time, model, replica, gpu, action, cause, duration_ms, ok, detail) VALUES (?,?,?,?,?,?,?,?,?)',
        time,
        entry.model,
        entry.replica ?? null,
        entry.gpu,
        entry.action,
        entry.cause,
        entry.duration_ms,
        entry.ok ? 1 : 0,
        JSON.stringify(entry.detail ?? {}),
      ).lastInsertRowid;
    } catch {
      return; // the database is closed (shutdown)
    }
    this.emit('switch', { id, time, ...entry });
  }

  switches(limit = 50): PoolSwitch[] {
    const ctx = this.ctx;
    if (!ctx) return [];
    const rows = ctx.db.all<Row & { id: number; time: number; model: string; replica: string | null; gpu: number | null; action: PoolSwitch['action']; cause: string; duration_ms: number | null; ok: number; detail: string }>(
      'SELECT id, time, model, replica, gpu, action, cause, duration_ms, ok, detail FROM switches ORDER BY id DESC LIMIT ?',
      Math.max(1, Math.min(1000, Math.floor(limit))),
    );
    return rows.map((row) => ({ id: row.id, time: row.time, model: row.model, replica: row.replica, gpu: row.gpu, action: row.action, cause: row.cause, duration_ms: row.duration_ms, ok: row.ok === 1, detail: safeJson(row.detail) }));
  }

  private replicaView(replica: WorkerReplica): PoolReplica {
    const spec = this.registry.models[replica.model];
    return {
      id: replica.id,
      model: replica.model,
      kind: spec?.kind ?? 'image',
      gpus: replica.gpus,
      state: replica.state,
      borrowed: replica.gpus.some((gpu) => !spec?.home.includes(gpu)),
      capacity: replica.capacity,
      busy: replica.busy,
      loaded_at: replica.state === 'loading' ? null : replica.loadedAt,
      last_used_at: replica.lastUsedAt,
      since: replica.since,
      jobs: [...replica.jobs],
      drain_for: replica.drainFor,
      waiting_for: this.waitingFor.get(replica.id) ?? [],
      cause: replica.cause,
      port: replica.procs[0]?.port ?? null,
      pid: replica.procs[0]?.child.pid ?? null,
    };
  }

  private llmReplicaView(snapshot: ReplicaSnapshot): PoolReplica {
    const spec = this.registry.models[snapshot.model];
    const state = ({ starting: 'loading', ready: 'ready', draining: 'draining', stopping: 'unloading', stopped: 'unloading', failed: 'failed' } as const)[snapshot.state];
    return {
      id: snapshot.id,
      model: snapshot.model,
      kind: 'llm',
      gpus: snapshotGpus(snapshot),
      state,
      borrowed: snapshotGpus(snapshot).some((gpu) => !spec?.home.includes(gpu)),
      capacity: snapshot.capacity,
      busy: snapshot.busy,
      loaded_at: snapshot.state === 'starting' || snapshot.started_at === null ? null : snapshot.started_at + (snapshot.load_s ?? 0),
      last_used_at: snapshot.last_used_at,
      since: snapshot.started_at ?? undefined,
      drain_for: this.llmDrainFor.get(snapshot.id) ?? null,
      cause: this.llmCause.get(snapshot.id),
      port: snapshot.port,
      pid: snapshot.pid,
    };
  }

  /**
   * What the pool could do for one model right now (`GET /api/llm/capacity`, the swarm view): per GPU whether a replica
   * is there, could be started now (free VRAM, or only idle residents that would be evicted), or is held by other
   * work. A conservative reading of the same rules `decide` applies; the decision itself stays with `decide`.
   */
  capacityView(modelId: string, swarmGpus: number[] | null = null): PoolCapacityView | null {
    const spec = this.registry.models[modelId];
    if (!spec || spec.external) return null;
    const all = this.allReplicas();
    const live = all.filter((replica) => replica.model === modelId && (replica.state === 'ready' || replica.state === 'loading'));
    const residentGpus = [...new Set(live.flatMap((replica) => replica.gpus))].sort((a, b) => a - b);
    const gpus: CapacityGpu[] = [];
    let addNow = 0;
    let addMax = 0;
    for (const gpu of this.gpuStates) {
      const index = gpu.index;
      if (residentGpus.includes(index)) {
        gpus.push({ index, status: 'resident' });
        continue;
      }
      if (!spec.eligible.includes(index) || (swarmGpus && !swarmGpus.includes(index))) {
        gpus.push({ index, status: 'not_allowed', reason: spec.eligible.includes(index) ? 'not allowed for swarms (pool.swarm.gpus)' : `not eligible for ${modelId}` });
        continue;
      }
      if (gpu.draining) {
        gpus.push({ index, status: 'draining', reason: 'drained by an admin' });
        continue;
      }
      const need = this.need(spec, index);
      const residents = all.filter((replica) => replica.gpus.includes(index));
      const externalMb = residents.reduce((sum, replica) => {
        const other = this.registry.models[replica.model];
        return other?.external ? sum + this.need(other, index) : sum;
      }, 0);
      const usable = gpu.totalMb - gpu.foreignMb - externalMb;
      if (usable < need) {
        gpus.push({ index, status: 'too_small', reason: `${usable} MiB usable beside other processes; ${modelId} needs ${need} MiB` });
        continue;
      }
      const reserved = residents.reduce((sum, replica) => {
        const other = this.registry.models[replica.model];
        return other && !other.external ? sum + this.need(other, index) : sum;
      }, 0);
      const blockers = residents.filter((replica) => {
        const other = this.registry.models[replica.model];
        if (!other || other.external) return false;
        const queued = (this.host && this.registry.llm.has(replica.model) ? this.host.demand(replica.model).waiting : this.queue.demand(replica.model).waiting) > 0;
        const minHome = other.home.includes(index) && other.minReplicas > 0;
        return replica.busy > 0 || replica.state !== 'ready' || queued || minHome;
      });
      if (usable - reserved >= need || blockers.length === 0) {
        gpus.push({ index, status: 'free', ...(residents.length && usable - reserved < need ? { reason: `idle ${residents.map((replica) => replica.model).join(', ')} would be unloaded` } : {}) });
        addNow += 1;
        addMax += 1;
      } else {
        gpus.push({ index, status: 'busy', reason: blockers.map((replica) => `${replica.model} ${replica.busy > 0 ? `busy (${replica.busy})` : replica.state !== 'ready' ? replica.state : 'has work queued or keeps its minimum here'}`).join(', ') });
        addMax += 1;
      }
    }
    const room = Math.max(0, spec.maxReplicas - live.length);
    return { gpus, canAddNow: Math.min(room, addNow), canAddMax: Math.min(room, addMax), maxReplicas: spec.maxReplicas, residentGpus };
  }

  /** `GET /api/pool`: everything the monitor and the UI show about the pool. */
  snapshot(): PoolSnapshot {
    const now = nowS();
    const llm = this.host?.replicas.listReplicas() ?? [];
    const all = this.allReplicas();
    const gpus: PoolGpu[] = this.gpuStates.map((gpu) => {
      const reading = this.readings.find((entry) => entry.index === gpu.index);
      const residents = all.filter((replica) => replica.gpus.includes(gpu.index));
      const reservations = residents.map((replica) => {
        const spec = this.registry.models[replica.model];
        return { replica: replica.id, model: replica.model, vram_mb: spec ? this.need(spec, gpu.index) : 0, external: spec?.external === true, holding: !this.waitingFor.has(replica.id) };
      });
      const reserved = reservations.reduce((sum, entry) => sum + entry.vram_mb, 0);
      return {
        index: gpu.index,
        name: reading?.name ?? this.cfg.gpus.find((entry) => entry.index === gpu.index)?.name ?? `GPU ${gpu.index}`,
        vram_total_mb: gpu.totalMb,
        vram_used_mb: reading?.usedMb ?? 0,
        vram_reserved_mb: reserved,
        draining: gpu.draining,
        residents: residents.map((replica) => replica.id),
        vram_free_mb: Math.max(0, gpu.totalMb - gpu.foreignMb - reserved),
        vram_foreign_mb: gpu.foreignMb,
        reservations,
        avoid: gpu.avoid,
      };
    });
    const generatorIds = Object.values(this.registry.models).filter((spec) => !spec.external && !this.registry.llm.has(spec.id)).map((spec) => spec.id);
    const queues: PoolQueue[] = this.queue.snapshot(generatorIds).map((entry) => ({
      model: entry.model,
      waiting: entry.waiting,
      running: entry.running,
      oldest_wait_s: entry.oldest_wait_s,
      waiting_by_class: entry.waiting_by_class,
      capacity: entry.capacity,
      free_slots: entry.free_slots,
      waiting_reason: entry.waiting > 0 ? this.waitingReason(entry.model) : null,
    }));
    const pinned = new Set(this.cfg.pinned);
    const models: PoolModelStatus[] = Object.values(this.registry.models).map((spec) => {
      const health = this.health.get(spec.id);
      const backingOff = health && health.retryAt > now;
      return {
        id: spec.id,
        kind: spec.kind,
        home: spec.home,
        eligible: spec.eligible,
        vram_mb: spec.vramMb,
        vram_mb_by_gpu: Object.fromEntries(Object.entries(spec.vramByGpu).map(([gpu, value]) => [gpu, value])),
        host_ram_mb: spec.hostRamMb,
        gpus_per_replica: (spec.gpusPerReplica === 2 ? 2 : 1) as 1 | 2,
        min_replicas: spec.minReplicas,
        max_replicas: spec.maxReplicas,
        idle_ttl_s: spec.idleTtlS,
        priority: spec.priority,
        capacity: spec.capacity,
        ...(spec.external ? { external: true as const } : {}),
        ...(spec.exclusive ? { exclusive: true as const } : {}),
        pinned: pinned.has(spec.id),
        ...(spec.placement === 'most_free' ? { placement: spec.placement } : {}),
        healthy: !health?.unhealthy,
        failures: health?.failures ?? 0,
        reason: health?.unhealthy || backingOff ? (health?.reason ?? null) : null,
        retry_at: backingOff ? health.retryAt : null,
      };
    });
    return {
      time: now,
      gpus,
      replicas: [...[...this.replicas.values()].map((replica) => this.replicaView(replica)), ...llm.filter((snapshot) => snapshot.type === 'llama-server').map((snapshot) => this.llmReplicaView(snapshot))],
      llm_replicas: llm,
      queues,
      llm_queues: this.ctx?.queue.snapshot([...this.registry.llm]) ?? [],
      leases: [...this.leases.values()],
      models,
      switches: this.switches(30),
      decisions: this.decisions.map((entry) => ({ time: now, ...entry })),
      decision_log: this.decisionLog.slice(0, 50),
      host: { ram_available_mb: this.hostRam, ram_reserve_mb: this.cfg.host_ram_reserve_mb },
      problems: this.registry.problems,
      tunables: this.wireTunables(),
      swarms: this.ctx?.llm?.swarms.list(undefined, (model) => this.registry.models[model]?.capacity ?? 1) ?? [],
    };
  }

  // ---- shutdown -------------------------------------------------------------------------------------------

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.wake) clearTimeout(this.wake);
    this.timer = null;
    this.wake = null;
    this.queue.close();
    const procs = [...this.replicas.values()].flatMap((replica) => replica.procs);
    for (const entry of this.parked.values()) {
      clearTimeout(entry.timer);
      procs.push(...entry.procs);
    }
    for (const replica of this.replicas.values()) for (const waiter of replica.idleWaiters.splice(0)) waiter();
    this.replicas.clear();
    this.parked.clear();
    await this.killProcs(procs);
    // LLM replicas are stopped by the app right after this; whatever is left in the file is cleaned at next boot.
    if (this.ctx && this.children.size === 0 && existsSync(this.childrenFile())) rmSync(this.childrenFile(), { force: true });
  }
}

function safeJson(text: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text) as unknown;
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The GPUs of an LLM replica (all of them for a split model; older snapshots carry only `gpu`). */
function snapshotGpus(snapshot: ReplicaSnapshot): number[] {
  return snapshot.gpus ?? (snapshot.gpu === null ? [] : [snapshot.gpu]);
}
