import { priorityRank, type PoolModelKind, type PriorityClass } from '@moonpie/shared';
import type { SlotConstraint } from '../queue/manager.js';

/**
 * Data model of the GPU scheduler's decision function. Everything here is plain data: the decision function
 * (`decide.ts`) is pure, the executor (`scheduler.ts`) builds a `PoolState` from the live system and carries out
 * the returned actions, and the tests build one from a simulation.
 */

/** A model as the scheduler sees it (from `config.models.llm`, worker manifests and `config.pool.models`). */
export interface ModelSpec {
  id: string;
  kind: PoolModelKind;
  /** Home GPUs, in order of preference. A replica anywhere else is "borrowed". */
  home: number[];
  /** Every GPU the model may run on, in order of preference (home GPUs first). */
  eligible: number[];
  vramMb: number;
  /** Per-GPU override of `vramMb` (legacy `GPU_NEEDS`). */
  vramByGpu: Record<number, number>;
  hostRamMb: number;
  /**
   * Host RAM a replica may grow into after it loaded (an LLM's `--cache-ram` prompt cache). Counted against the host-RAM
   * gate for every live replica, so the caches of all replicas plus the other models' RAM stay within the reserve.
   */
  hostRamGrowMb?: number;
  /**
   * 0 = no GPU (CPU worker), 1, or 2 = a GPU group: a pair with a solo fallback, or (an LLM with `split_gpus`) all of
   * its home GPUs at once, with no solo fallback.
   */
  gpusPerReplica: 0 | 1 | 2;
  /** The GPU groups a `gpusPerReplica: 2` replica may take: `[primary, partner]` pairs, or one group of every home GPU. */
  pairs: number[][];
  /** A waiting job may run solo on one GPU after this many seconds; negative = never solo. */
  soloAfterS: number;
  /** Groups of four GPUs a `gpusPerReplica: 2` model takes instead of a pair when `quadWhen` allows. */
  quads?: number[][];
  /** `free`: only when all four have the room now; `idle`: idle models may be unloaded for it; `never`. */
  quadWhen?: 'free' | 'idle' | 'never';
  minReplicas: number;
  maxReplicas: number;
  /** Unload an idle borrowed or surplus replica after this long; 0 = keep until the GPU is needed. */
  idleTtlS: number;
  /** Higher wins a tie, and is evicted later. */
  priority: number;
  /** Concurrent jobs per replica. */
  capacity: number;
  /** Never started or stopped: only its VRAM is reserved. */
  external: boolean;
  /**
   * Holds a whole GPU group (an LLM with `split_gpus`). It never reclaims GPUs as their home model (it waits for idle
   * residents like a guest), and while an admin keeps it loaded (pinned) no other model may evict or drain it; pinned,
   * it takes turns with idle minimum replicas.
   */
  exclusive?: boolean;
  /**
   * Among equally cheap GPUs: `order` takes the first in `eligible`, `most_free` the one with the most VRAM left after
   * the load. Absent = `order`.
   */
  placement?: 'order' | 'most_free';
  /**
   * How long this model, as a visitor on another model's home GPU, keeps the card after its last use when the home
   * model only wants its minimum replica back (no request waiting). Absent: `Tunables.minReturnIdleS`, or for an
   * `exclusive` model its own `idleTtlS`. Never longer than `idleTtlS` when that is above 0.
   */
  returnIdleS?: number;
  /**
   * Load one replica on a free home GPU without waiting for a job (`pool.models.<id>.warm_start`): only on free VRAM,
   * never evicting or draining anyone, one such load at a time. Only for a one-GPU model with a home GPU and no idle TTL.
   */
  warmStart?: boolean;
}

export interface GpuState {
  index: number;
  totalMb: number;
  /** VRAM used by processes the scheduler does not own and has not reserved for (unavailable to placement). */
  foreignMb: number;
  draining: boolean;
  /** model id -> epoch seconds until which the model is not placed here (after a failed load). */
  avoid: Record<string, number>;
  /** Temperature hints from the thermal module; absent when it is off or has no reading (see pool/thermal.ts). */
  thermal?: GpuThermal;
}

export interface GpuThermal {
  tempC: number | null;
  /** The thermal governor is holding this card below its power ceiling. */
  capped: boolean;
}

export type PoolReplicaState = 'loading' | 'ready' | 'draining' | 'unloading' | 'failed';

export interface ReplicaState {
  id: string;
  model: string;
  /** Empty for a CPU replica; two entries (primary first) for a pair. */
  gpus: number[];
  state: PoolReplicaState;
  busy: number;
  capacity: number;
  /** When the load began (`loading`) or finished (other states), epoch seconds. */
  loadedAt: number;
  lastUsedAt: number;
  /** Set while draining for another model: that model gets the GPU as soon as this replica is idle. */
  drainFor?: string | null;
}

/**
 * What one job needs from its GPU beyond what the model needs: GPUs it must not use, VRAM it needs in all
 * (`vram_mb`, when above the model's reservation), VRAM that must be unreserved beside the model (`min_free_vram_mb`).
 */
export type GpuConstraint = SlotConstraint;

/** Waiting jobs of a model that share a GPU constraint (they are part of `Demand.waiting`). */
export interface ConstrainedWaiters {
  constraint: GpuConstraint;
  waiting: number;
  oldestWaitS: number;
  topClass: PriorityClass | null;
  /** `topClass` with the waiter's account rank folded in (`DemandSignal.top_rank`); absent = the class alone. */
  topRank?: number | null;
}

export interface Demand {
  waiting: number;
  running: number;
  /** Seconds the oldest waiting job has waited. */
  oldestWaitS: number;
  /** Highest class among the waiters (after aging); null when nothing waits. */
  topClass: PriorityClass | null;
  /**
   * The most urgent waiter's class rank plus its account rank / 20 (0 .. 2.45; docs/ACCOUNTS.md), so the owner's
   * waiting work outranks another user's in the same class. Absent: the class alone.
   */
  topRank?: number | null;
  /** The waiters that carry a per-job GPU constraint, by constraint. Absent = none. */
  constrained?: ConstrainedWaiters[];
  /**
   * Swarm pre-warming (LLM models, docs/SWARM.md): sessions the active swarms want to run at once. The model scales
   * out ahead of its queue until its replicas have that many slots, onto `gpus` only (null = any eligible GPU), and
   * its extra replicas do not scale in while the swarm lasts. Never evicts busy work.
   */
  swarm?: { sessions: number; gpus: number[] | null };
}

export interface ModelHealth {
  /** Consecutive failed loads. */
  failures: number;
  /** Do not try again before this time. */
  retryAt: number;
  unhealthy: boolean;
  reason: string | null;
}

export interface PoolState {
  gpus: GpuState[];
  replicas: ReplicaState[];
  models: Record<string, ModelSpec>;
  demand: Record<string, Demand>;
  /** `MemAvailable`, or null when unknown (the gate is then skipped). */
  hostRamAvailableMb: number | null;
  health: Record<string, ModelHealth>;
  /** replica id -> since when another model has been waiting for its GPU while it keeps working. */
  contested: Record<string, number>;
  /** Models an admin asked to keep loaded (`POST /api/pool/models/{id}/load`). */
  pinned: string[];
  /** model -> until when (epoch seconds) it takes no group of four GPUs: a load on four failed, pairs still work. */
  quadAvoid?: Record<string, number>;
  /** Margin (°C) for preferring a cooler GPU among equal-cost candidates; absent: temperatures are ignored. */
  coolerMarginC?: number;
  /** When the scheduler made its first decision (epoch seconds); absent: long ago (warm starts are not delayed). */
  startedAt?: number;
}

export interface Tunables {
  /** A freshly loaded replica is not evicted for this long unless a higher class waits. */
  minResidencyS: number;
  /** Longest a model keeps a contested GPU while another model waits for it. */
  maxServiceS: number;
  /** Host RAM that must stay available after a load. */
  hostRamReserveMb: number;
  /** A replica beyond `min_replicas` goes back after this long idle with an empty queue. */
  scaleInIdleS: number;
  /** A queue must have been deeper than the free slots for this long before another replica is added. */
  scaleOutWaitS: number;
  /**
   * A model's minimum replica on its home GPU gives the card to a waiting model that is not at home there once it
   * has been idle this long (and, busy or not, by rotation after `maxServiceS`).
   */
  minYieldIdleS: number;
  /**
   * A visitor on a model's home GPU keeps the card for this long after its last use when the home model only wants its
   * minimum replica back (nothing of it is waiting); a waiting request still takes the card back at once. 0 = at once.
   */
  minReturnIdleS: number;
  /** Warm starts (`ModelSpec.warmStart`) begin this long after the scheduler's first decision. */
  warmStartDelayS: number;
  /**
   * Idle TTL that follows use (`pool.idle_ttl_follows_use`): a replica past its idle time stays while no other model
   * wants one of its GPUs and host RAM is above `idleFollowRamFloorMb` (beyond the reserve). Off: today's fixed TTL.
   */
  idleFollowsUse: boolean;
  /** With `idleFollowsUse`: RAM is "tight" when the admissible host RAM is below `hostRamReserveMb` plus this. */
  idleFollowRamFloorMb: number;
}

export const DEFAULT_TUNABLES: Tunables = {
  minResidencyS: 60,
  maxServiceS: 300,
  hostRamReserveMb: 4096,
  scaleInIdleS: 120,
  scaleOutWaitS: 3,
  minYieldIdleS: 20,
  minReturnIdleS: 300,
  warmStartDelayS: 60,
  idleFollowsUse: false,
  idleFollowRamFloorMb: 16384,
};

export type Action =
  /** Start a replica. `evict` lists idle replicas to unload first, as one switch. */
  | { type: 'load'; model: string; gpus: number[]; evict: string[]; cause: string }
  | { type: 'unload'; replica: string; cause: string }
  /** Stop handing out slots; the replica is unloaded (or handed to `forModel`) once its jobs finish. */
  | { type: 'drain'; replica: string; forModel: string | null; cause: string }
  | { type: 'undrain'; replica: string; cause: string };

/** Why a model with work is not being served yet. Shown in `GET /api/pool` and next to waiting jobs. */
export interface Decision {
  model: string;
  reason: string;
  gpu: number | null;
}

export interface DecideResult {
  actions: Action[];
  decisions: Decision[];
  contested: Record<string, number>;
}

/** How urgent a model's (or a constraint group's) waiting work is: 0 most .. 3 when nothing waits. */
export function demandRank(demand: { topClass: PriorityClass | null; topRank?: number | null }, none = 3): number {
  if (demand.topRank !== undefined && demand.topRank !== null) return demand.topRank;
  return demand.topClass ? priorityRank(demand.topClass) : none;
}

export const NO_DEMAND: Demand = { waiting: 0, running: 0, oldestWaitS: 0, topClass: null };
