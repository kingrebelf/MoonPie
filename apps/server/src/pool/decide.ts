import {
  NO_DEMAND,
  demandRank,
  type Action,
  type GpuConstraint,
  type Decision,
  type DecideResult,
  type Demand,
  type GpuState,
  type ModelSpec,
  type PoolState,
  type ReplicaState,
  type Tunables,
} from './types.js';
import { admissibleRamMb, modelRamNeedMb } from './ram.js';
import { lookupFrom, thermallyBetter } from './thermal.js';

/**
 * The scheduler's decision function (ARCHITECTURE section 8). Pure: `(state, now, tunables) -> actions`.
 *
 * In plain words, every tick:
 *  1. Replicas that must go (their model was removed, their GPU is being drained by an admin) are drained, then
 *     unloaded when idle. A replica that was drained for another model is handed over the moment it is idle.
 *  2. Idle borrowed or surplus replicas past their idle time are unloaded (with `idleFollowsUse`: only when another
 *     model wants one of their GPUs or host RAM is tight; otherwise they stay).
 *  3. Every model that needs a replica is listed: "starving" (jobs waiting, no replica), "min" (below
 *     `min_replicas`, or pinned by an admin), "scale" (queue deeper than its free slots, below `max_replicas`) and
 *     "prewarm" (a `warm_start` model with no replica: free VRAM on its home GPU only, one load at a time, last).
 *     Starving models go first, by class, then by how long their oldest job has waited.
 *  4. For each, a GPU is chosen from the model's eligible list: (a) one with enough free VRAM; else (b) one whose
 *     blocking residents are idle and may be evicted (borrowed first, then lowest priority, then least recently
 *     used); else, for a starving model only, (c) one whose busy residents may be drained: a borrowed replica on the
 *     waiting model's home GPU, a resident serving a lower class, or a resident that has kept a contested GPU for
 *     `maxServiceS` (rotation). Among equally cheap GPUs the model's own order wins, or, for a model with
 *     `placement: 'most_free'` (an always-on service), the GPU with the most VRAM left after the load.
 *  5. Whatever still waits gets a human-readable reason. A GPU a starving model is blocked on is kept for it: no
 *     other model may scale out onto it meanwhile.
 *
 *  6. Per-job GPU constraints (`Demand.constrained`): a waiting job that no live replica of its model can run (its
 *     GPU is excluded for the job, or lacks the VRAM the job needs) makes the model want a replica on a GPU that
 *     satisfies it, exactly as if it had none; at `maxReplicas` the replica it cannot use is moved instead (unloaded
 *     once idle with nothing else to do, drained after `maxServiceS`).
 *
 * Never: evict a busy replica, evict an `external` reservation, exceed a GPU's VRAM, touch a GPU that is in the
 * middle of a switch, place on a draining GPU or on one the model is avoiding after a failed load.
 */
export function decide(state: PoolState, now: number, cfg: Tunables): DecideResult {
  const actions: Action[] = [];
  const decisions: Decision[] = [];
  const contested: Record<string, number> = {};
  const models = state.models;
  const demandOf = (id: string): Demand => state.demand[id] ?? NO_DEMAND;
  const gpus = new Map(state.gpus.map((gpu) => [gpu.index, gpu]));
  const heat = lookupFrom(gpus);

  // Working copy: actions planned earlier in this tick change what later ones may use.
  const replicas: ReplicaState[] = state.replicas.filter((replica) => replica.state !== 'failed').map((replica) => ({ ...replica }));
  const transit = new Set<number>();
  for (const replica of replicas) {
    if (replica.state === 'loading' || replica.state === 'unloading') for (const gpu of replica.gpus) transit.add(gpu);
  }
  // RAM of loads in flight is not in MemAvailable yet, and what live replicas may still grow into (LLM prompt caches
  // in host RAM) is spoken for as well. One budget for the pool and the preloader: ./ram.ts.
  let hostRam = admissibleRamMb(state.hostRamAvailableMb, replicas, models);
  /** Host RAM a new replica of the model needs now and may grow into later. */
  const ramNeed = (model: ModelSpec): number => modelRamNeedMb(model);

  const need = (model: ModelSpec, gpu: number): number => model.vramByGpu[gpu] ?? model.vramMb;
  const residents = (gpu: number): ReplicaState[] => replicas.filter((replica) => replica.gpus.includes(gpu));
  const reserved = (gpu: number): number =>
    residents(gpu).reduce((sum, replica) => {
      const model = models[replica.model];
      return sum + (model ? need(model, gpu) : 0);
    }, 0);
  const free = (gpu: GpuState): number => gpu.totalMb - gpu.foreignMb - reserved(gpu.index);
  const active = (modelId: string): ReplicaState[] => replicas.filter((replica) => replica.model === modelId && (replica.state === 'loading' || replica.state === 'ready'));
  const isHome = (modelId: string, gpu: number): boolean => models[modelId]?.home.includes(gpu) ?? false;
  const borrowed = (replica: ReplicaState): boolean => replica.gpus.some((gpu) => !isHome(replica.model, gpu));
  const pinned = new Set(state.pinned);
  const minOf = (model: ModelSpec): number => Math.max(model.minReplicas, pinned.has(model.id) ? 1 : 0);
  const remove = (id: string): void => {
    const index = replicas.findIndex((replica) => replica.id === id);
    if (index >= 0) replicas.splice(index, 1);
  };

  /** VRAM reserved on a GPU by everyone but one replica. */
  const othersOn = (gpu: number, replicaId: string): number =>
    residents(gpu).reduce((sum, replica) => {
      const model = models[replica.model];
      return replica.id === replicaId || !model ? sum : sum + need(model, gpu);
    }, 0);
  /** Can a job with this constraint run on this replica? */
  const serves = (replica: ReplicaState, constraint: GpuConstraint): boolean => {
    const model = models[replica.model];
    if (!model) return false;
    return replica.gpus.every((index) => {
      const gpu = gpus.get(index);
      return gpu !== undefined && constraintRefusal(constraint, gpu, othersOn(index, replica.id), need(model, index)) === null;
    });
  };

  // ---- 3 (computed first, steps 1 and 2 need to know who still wants a GPU): the models that need a replica.
  interface Want {
    model: ModelSpec;
    kind: 'starving' | 'min' | 'scale' | 'prewarm';
    /** 0 interactive .. 2 batch, plus the account rank / 20 (docs/ACCOUNTS.md); 3 when no job is waiting (min replicas, warm starts). */
    rank: number;
    waitS: number;
    /** The replica must suit waiting jobs with this constraint. */
    constraint?: GpuConstraint;
    /** With `constraint`: every waiting job needs it, so a GPU that does not satisfy it is of no use. */
    strict?: boolean;
    /** The model has replicas, but none that the constrained jobs can run on. */
    extra?: boolean;
    /** A swarm pre-warm (no queue behind it): only these GPUs (null = any eligible). */
    swarmGpus?: number[] | null;
  }
  /** A replica its model's waiting jobs cannot use, while the model may not grow: it has to move. */
  interface Relocation {
    model: ModelSpec;
    constraint: GpuConstraint;
    rank: number;
    waitS: number;
    /** Waiting jobs the present replicas can still run. */
    servable: number;
  }
  const relocations: Relocation[] = [];
  const wants: Want[] = [];
  for (const model of Object.values(models)) {
    if (model.external) continue;
    const demand = demandOf(model.id);
    const health = state.health[model.id];
    const live = active(model.id);
    const hasWork = demand.waiting > 0;
    const belowMin = live.length < minOf(model);
    const swarm = demand.swarm && demand.swarm.sessions > 0 && model.capacity > 0 ? demand.swarm : null;
    // Warm start: a resident home model with nothing to do and no replica in any state asks for one on its home GPU.
    const prewarm =
      model.warmStart === true && model.gpusPerReplica === 1 && model.home.length > 0 && model.idleTtlS <= 0 && !hasWork && demand.running === 0 && !replicas.some((replica) => replica.model === model.id);
    if (!hasWork && !belowMin && !swarm && !prewarm) continue;
    if (health?.unhealthy) {
      if (hasWork) decisions.push({ model: model.id, reason: `${model.id} is unhealthy: ${health.reason ?? 'its last loads failed'}`, gpu: null });
      continue;
    }
    if (health && health.retryAt > now) {
      if (hasWork) decisions.push({ model: model.id, reason: `retrying ${model.id} in ${Math.ceil(health.retryAt - now)} s after a failed load${health.reason ? ` (${health.reason})` : ''}`, gpu: null });
      continue;
    }
    const rank = demandRank(demand);
    const constrained = model.gpusPerReplica === 0 ? [] : (demand.constrained ?? []).filter((group) => group.waiting > 0);
    const unserved = constrained.filter((group) => !live.some((replica) => serves(replica, group.constraint)));
    if (hasWork && live.length === 0) {
      const all = constrained.reduce((sum, group) => sum + group.waiting, 0);
      wants.push({ model, kind: 'starving', rank, waitS: demand.oldestWaitS, ...(constrained.length ? { constraint: mergeConstraints(constrained.map((group) => group.constraint)), strict: all >= demand.waiting } : {}) });
    } else if (belowMin) {
      wants.push({ model, kind: 'min', rank: 3, waitS: 0 });
    } else if (unserved.length > 0) {
      // Jobs are waiting that none of the model's replicas can run: for them the model has no replica.
      const constraint = mergeConstraints(unserved.map((group) => group.constraint));
      const top = unserved.reduce((best, group) => Math.min(best, demandRank(group)), 3);
      const waitS = unserved.reduce((max, group) => Math.max(max, group.oldestWaitS), 0);
      if (live.length < model.maxReplicas) wants.push({ model, kind: 'starving', rank: top, waitS, constraint, strict: true, extra: true });
      else relocations.push({ model, constraint, rank: top, waitS, servable: demand.waiting - unserved.reduce((sum, group) => sum + group.waiting, 0) });
    } else if ((hasWork || swarm) && live.length < model.maxReplicas) {
      const freeSlots = live.filter((replica) => replica.state === 'ready').reduce((sum, replica) => sum + Math.max(0, replica.capacity - replica.busy), 0);
      const pending = live.filter((replica) => replica.state === 'loading').reduce((sum, replica) => sum + replica.capacity, 0);
      const deep = hasWork && demand.waiting > freeSlots + pending && demand.oldestWaitS >= cfg.scaleOutWaitS;
      // Swarm pre-warm: the announced sessions need more slots than the live and loading replicas have.
      const short = swarm !== null && swarm.sessions > live.reduce((sum, replica) => sum + replica.capacity, 0);
      if (deep) wants.push({ model, kind: 'scale', rank, waitS: demand.oldestWaitS });
      else if (short) wants.push({ model, kind: 'scale', rank, waitS: demand.oldestWaitS, swarmGpus: swarm.gpus });
    } else if (prewarm) {
      wants.push({ model, kind: 'prewarm', rank: 3, waitS: 0 });
    }
  }
  const kindOrder = { starving: 0, min: 1, scale: 2, prewarm: 3 } as const;
  wants.sort(
    (a, b) =>
      kindOrder[a.kind] - kindOrder[b.kind] ||
      a.rank - b.rank ||
      b.waitS - a.waitS ||
      b.model.priority - a.model.priority ||
      a.model.id.localeCompare(b.model.id),
  );
  const wanting = new Map(wants.map((want) => [want.model.id, want]));

  // ---- 1: replicas that must go, and hand-overs of drained replicas.
  for (const replica of [...replicas]) {
    if (replica.state !== 'ready' && replica.state !== 'draining') continue;
    const model = models[replica.model];
    if (model?.external) continue;
    const gone = !model;
    const gpuDraining = replica.gpus.some((gpu) => gpus.get(gpu)?.draining);
    if (!gone && !gpuDraining) continue;
    const cause = gone ? 'model removed from config' : `GPU ${replica.gpus.find((gpu) => gpus.get(gpu)?.draining)} is being drained`;
    if (replica.busy > 0) {
      if (replica.state === 'ready') {
        actions.push({ type: 'drain', replica: replica.id, forModel: null, cause });
        replica.state = 'draining';
        replica.drainFor = null;
      }
    } else if (!replica.gpus.some((gpu) => transit.has(gpu))) {
      actions.push({ type: 'unload', replica: replica.id, cause });
      replica.state = 'unloading';
      for (const gpu of replica.gpus) transit.add(gpu);
    }
  }
  // Group replicas draining for a model: the switch happens when the whole group is idle.
  const groups = new Map<string, ReplicaState[]>();
  for (const replica of replicas) {
    if (replica.state !== 'draining' || !replica.drainFor) continue;
    const list = groups.get(replica.drainFor) ?? [];
    list.push(replica);
    groups.set(replica.drainFor, list);
  }
  const placedByHandOver = new Set<string>();
  for (const [modelId, group] of groups) {
    const want = wanting.get(modelId);
    const model = models[modelId];
    if (!want || !model || want.kind === 'scale' || want.kind === 'prewarm') {
      // Nobody is waiting for these GPUs any more: back to work.
      for (const replica of group) {
        actions.push({ type: 'undrain', replica: replica.id, cause: `${modelId} no longer needs the GPU` });
        replica.state = 'ready';
        replica.drainFor = null;
      }
      continue;
    }
    placedByHandOver.add(modelId);
    if (group.some((replica) => replica.busy > 0)) {
      const busy = group.filter((replica) => replica.busy > 0);
      decisions.push({
        model: modelId,
        gpu: busy[0]?.gpus[0] ?? null,
        reason: `waiting for GPU ${[...new Set(busy.flatMap((replica) => replica.gpus))].join(' + ')}: ${busy.map((replica) => `${replica.model} is finishing ${replica.busy} job${replica.busy === 1 ? '' : 's'}`).join(', ')}`,
      });
      continue;
    }
    const target = [...new Set(group.flatMap((replica) => replica.gpus))];
    if (target.some((gpu) => transit.has(gpu))) continue;
    const evict = group.map((replica) => replica.id);
    /** VRAM free on a GPU once the group is gone; -1 when the GPU cannot be used right now. */
    const without = (gpu: number): number => {
      const state_ = gpus.get(gpu);
      if (!state_ || state_.draining || (transit.has(gpu) && !target.includes(gpu))) return -1;
      const freed = group.filter((replica) => replica.gpus.includes(gpu)).reduce((sum, replica) => sum + need(models[replica.model] as ModelSpec, gpu), 0);
      return free(state_) + freed;
    };
    const fits = (gpu: number): boolean => without(gpu) >= need(model, gpu);
    let placement: number[] = [];
    if (model.gpusPerReplica === 2) {
      // Both GPUs of a pair when the drained group plus what is free covers them; else one GPU (solo), once allowed.
      for (const pair of model.pairs) {
        if (pair.some((gpu) => target.includes(gpu)) && pair.every(fits)) {
          placement = [...pair];
          break;
        }
      }
      if (placement.length === 0) {
        const soloAllowed = model.pairs.length === 0 || (model.soloAfterS >= 0 && want.waitS >= model.soloAfterS);
        const solo = model.eligible.find((gpu) => target.includes(gpu) && fits(gpu));
        if (soloAllowed && solo !== undefined) placement = [solo];
        else if (!soloAllowed) {
          const reason = model.soloAfterS < 0 ? `waiting for every GPU of ${modelId} (${model.pairs[0]?.join(' + ') ?? ''}) to be free` : `waiting for the partner GPU of ${modelId}; it runs on one GPU after ${model.soloAfterS} s of waiting`;
          decisions.push({ model: modelId, gpu: target[0] ?? null, reason });
          continue;
        }
      }
    } else {
      placement = target.filter(fits).slice(0, 1);
    }
    if (placement.length === 0) {
      for (const replica of group) {
        actions.push({ type: 'undrain', replica: replica.id, cause: `${modelId} no longer fits` });
        replica.state = 'ready';
        replica.drainFor = null;
      }
      placedByHandOver.delete(modelId);
      continue;
    }
    actions.push({ type: 'load', model: modelId, gpus: placement, evict, cause: `rotation: ${group.map((replica) => replica.model).join(', ')} drained for ${modelId}` });
    for (const id of evict) remove(id);
    replicas.push({ id: replicaId(modelId, placement), model: modelId, gpus: placement, state: 'loading', busy: 0, capacity: model.capacity, loadedAt: now, lastUsedAt: now });
    for (const gpu of target) transit.add(gpu);
    if (hostRam !== null) hostRam -= ramNeed(model);
  }
  // Draining with no beneficiary (GPU drain, model removed) is handled above; anything else idle and draining goes.
  for (const replica of replicas) {
    if (replica.state === 'draining' && !replica.drainFor && replica.busy === 0 && !replica.gpus.some((gpu) => transit.has(gpu))) {
      actions.push({ type: 'unload', replica: replica.id, cause: 'drained' });
      replica.state = 'unloading';
      for (const gpu of replica.gpus) transit.add(gpu);
    }
  }

  // ---- 1b: a replica whose model has waiting jobs it cannot run (per-job GPU constraint), and no room to grow.
  for (const move of relocations) {
    const model = move.model;
    const what = describeConstraint(move.constraint);
    const externalMb = (gpu: number): number => residents(gpu).reduce((sum, replica) => (models[replica.model]?.external ? sum + need(models[replica.model] as ModelSpec, gpu) : sum), 0);
    const possible = model.eligible.some((index) => {
      const gpu = gpus.get(index);
      return gpu !== undefined && constraintRefusal(move.constraint, gpu, externalMb(index), need(model, index)) === null;
    });
    if (!possible) {
      decisions.push({ model: model.id, gpu: null, reason: `a waiting ${model.id} job cannot run on any GPU of this machine: it ${what}` });
      continue;
    }
    const stuck = replicas.filter((replica) => replica.model === model.id && replica.state === 'ready' && !serves(replica, move.constraint)).sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    const victim = stuck[0];
    if (!victim || victim.gpus.some((gpu) => transit.has(gpu))) continue;
    const where = `GPU ${victim.gpus.join(' + ')}`;
    const due = move.waitS >= cfg.maxServiceS;
    const cause = `relocate: a waiting ${model.id} job cannot run on ${where} (it ${what})`;
    if (victim.busy === 0 && (move.servable <= 0 || due)) {
      actions.push({ type: 'unload', replica: victim.id, cause });
      victim.state = 'unloading';
      for (const gpu of victim.gpus) transit.add(gpu);
    } else if (due) {
      actions.push({ type: 'drain', replica: victim.id, forModel: null, cause });
      victim.state = 'draining';
      victim.drainFor = null;
    } else {
      const left = Math.ceil(cfg.maxServiceS - move.waitS);
      decisions.push({ model: model.id, gpu: victim.gpus[0] ?? null, reason: `a waiting ${model.id} job cannot run on ${where} (it ${what}); ${model.id} moves when it is idle, or in ${left} s` });
    }
  }

  // ---- 2: idle replicas that have outstayed their welcome.
  /**
   * Idle TTL that follows use (`cfg.idleFollowsUse`, OPT-F03): is anyone else asking for one of these GPUs this tick,
   * or is host RAM tight? Without either, a replica past its idle time stays: unloading it would free a card nobody
   * wants and cost a load on its next request.
   */
  const wantedByOthers = (replica: ReplicaState): boolean =>
    wants.some((want) => {
      if (want.model.id === replica.model) return false;
      const reach = want.kind === 'prewarm' ? want.model.home : want.swarmGpus ? want.model.eligible.filter((gpu) => want.swarmGpus?.includes(gpu)) : want.model.eligible;
      return replica.gpus.some((gpu) => reach.includes(gpu));
    }) || relocations.some((move) => move.model.id !== replica.model && replica.gpus.some((gpu) => move.model.eligible.includes(gpu)));
  const ramTight = (): boolean => hostRam !== null && hostRam < cfg.hostRamReserveMb + cfg.idleFollowRamFloorMb;
  for (const model of Object.values(models)) {
    if (model.external) continue;
    if (demandOf(model.id).waiting > 0) continue;
    const ready = replicas.filter((replica) => replica.model === model.id && replica.state === 'ready');
    // An active swarm keeps the replicas it asked for (but no more than the model may have).
    const swarmDemand = demandOf(model.id).swarm;
    const swarmKeep = swarmDemand && model.capacity > 0 ? Math.min(model.maxReplicas, Math.ceil(swarmDemand.sessions / model.capacity)) : 0;
    let surplus = active(model.id).length - Math.max(minOf(model), swarmKeep);
    // Borrowed replicas go first, then the least recently used.
    const order = [...ready].sort((a, b) => Number(borrowed(b)) - Number(borrowed(a)) || a.lastUsedAt - b.lastUsedAt);
    // The replicas that make up the minimum (home ones, most recently used) are never candidates.
    const keep = new Set(order.slice(Math.max(0, order.length - minOf(model))).map((replica) => replica.id));
    for (const replica of order) {
      if (surplus <= 0) break;
      if (keep.has(replica.id)) continue;
      if (replica.busy > 0 || replica.gpus.some((gpu) => transit.has(gpu))) continue;
      const idleFor = now - Math.max(replica.lastUsedAt, replica.loadedAt);
      const extra = active(model.id).length > Math.max(1, minOf(model));
      // A model at home with one replica stays until the GPU is needed, unless it has an idle TTL of its own.
      const ttl = extra && model.kind === 'llm' ? Math.min(cfg.scaleInIdleS, model.idleTtlS || cfg.scaleInIdleS) : model.idleTtlS;
      if (ttl <= 0 || idleFor < ttl) continue;
      if (!borrowed(replica) && !extra && model.idleTtlS <= 0) continue;
      if (cfg.idleFollowsUse && !wantedByOthers(replica) && !ramTight()) continue;
      actions.push({ type: 'unload', replica: replica.id, cause: extra ? 'scale in: queue drained' : 'idle' });
      replica.state = 'unloading';
      for (const gpu of replica.gpus) transit.add(gpu);
      surplus -= 1;
    }
  }

  // ---- 4: placement.
  /** Can `victim` be evicted right now (it is idle) for `want`? Returns a tier (lower = cheaper) or a refusal. */
  /** A model's minimum replica on its own home GPU (the last one that makes up `min_replicas`, or an admin's pin). */
  const protectedMin = (victim: ReplicaState): boolean => {
    const model = models[victim.model];
    return Boolean(model) && !borrowed(victim) && active(victim.model).length <= minOf(model as ModelSpec);
  };
  const rotationLeft = (victim: ReplicaState): number => {
    const since = state.contested[victim.id];
    return since === undefined ? cfg.maxServiceS : Math.max(0, cfg.maxServiceS - (now - since));
  };
  /** Is `gpu` home ground `want` may reclaim? Never for an exclusive model: it waits for idle residents like a guest. */
  const homeFor = (want: Want, gpu: number): boolean => !want.model.exclusive && isHome(want.model.id, gpu);
  /** An exclusive model an admin keeps loaded (DeepSeek mode): no other model evicts or drains it. */
  const keptExclusive = (victim: ReplicaState): boolean => Boolean(models[victim.model]?.exclusive) && pinned.has(victim.model);
  const keptExclusiveWhy = (victim: ReplicaState): string => `${victim.model} is kept loaded on GPU ${victim.gpus.join(' + ')} by an admin (a pool scene); release it to free the GPUs`;
  const rotationDue = (victim: ReplicaState): boolean => state.contested[victim.id] !== undefined && rotationLeft(victim) <= 0;
  /**
   * Why a minimum replica never yields to `want`, or null when the two take turns. Only a model with jobs and no
   * replica anywhere may displace it, and never one an admin pinned ("load and keep").
   */
  const minKeeps = (victim: ReplicaState, want: Want): string | null => {
    // A pinned exclusive model (DeepSeek mode) takes turns with minimum replicas once they are idle.
    if (want.model.exclusive && pinned.has(want.model.id)) return null;
    if (want.kind !== 'starving') return `${victim.model} keeps its minimum replica here`;
    if (pinned.has(victim.model)) return `${victim.model} is pinned here by an admin`;
    return null;
  };
  /**
   * A model that is not at home on this GPU got its turn here although the home model keeps a minimum replica on it
   * (the GPU is shared ground, as on a one-GPU machine). The home model takes the card back as soon as it has work,
   * but not inside the visitor's first `minResidencyS` while the visitor still has work: otherwise a trickle of
   * home-model requests would bounce the two models on every request.
   */
  const turnKeeps = (victim: ReplicaState, want: Want, victimRank: number): string | null => {
    if (want.model.minReplicas < 1 || active(want.model.id).length > 0) return null;
    const demand = demandOf(victim.model);
    if (demand.waiting === 0 && victim.busy === 0) return null;
    if (demand.waiting > 0 && want.rank < victimRank) return null;
    const age = now - victim.loadedAt;
    if (age >= cfg.minResidencyS) return null;
    return `${victim.model} took its turn ${Math.round(age)} s ago (min residency ${cfg.minResidencyS} s)`;
  };
  /** Models whose minimum replica waits this tick because a visitor still has its stay (`returnWait`): their reason is shown. */
  const returning = new Set<string>();
  /**
   * A home model that only wants its minimum replica back (nothing of it waits, not an admin's pin) lets an idle
   * visitor keep the card for the visitor's stay after its last use (`return_idle_s`, default `min_return_idle_s`; an
   * exclusive model's own `idle_ttl_s`), never longer than the visitor's `idle_ttl_s`. Otherwise every visitor would
   * leave `min_residency_s` after its load, and come back (another load) for its user's next request.
   */
  const returnWait = (victim: ReplicaState, victimModel: ModelSpec, want: Want): string | null => {
    if (want.kind !== 'min' || pinned.has(want.model.id) || demandOf(want.model.id).waiting > 0) return null;
    let stay = victimModel.returnIdleS ?? (victimModel.exclusive ? victimModel.idleTtlS : cfg.minReturnIdleS);
    if (victimModel.idleTtlS > 0) stay = Math.min(stay, victimModel.idleTtlS);
    const idleFor = now - Math.max(victim.lastUsedAt, victim.loadedAt);
    if (stay <= 0 || idleFor >= stay) return null;
    returning.add(want.model.id);
    return `${victim.model} was used ${Math.round(idleFor)} s ago; ${want.model.id} returns after ${Math.ceil(stay - idleFor)} s more`;
  };
  const idleEvictable = (victim: ReplicaState, want: Want, gpu: number): { ok: true; tier: number; yields?: boolean } | { ok: false; why: string } => {
    const model = models[victim.model];
    if (!model) return { ok: true, tier: 0 };
    if (model.external) return { ok: false, why: `${victim.model} is an external reservation` };
    if (keptExclusive(victim)) return { ok: false, why: keptExclusiveWhy(victim) };
    if (victim.state !== 'ready') return { ok: false, why: `${victim.model} is ${victim.state}` };
    if (victim.busy > 0) return { ok: false, why: `${victim.model} busy (${victim.busy} job${victim.busy === 1 ? '' : 's'})` };
    const demand = demandOf(victim.model);
    const victimRank = demand.waiting > 0 ? demandRank(demand) : 3;
    const age = now - victim.loadedAt;
    if (protectedMin(victim) && !(want.kind === 'starving' && homeFor(want, gpu))) {
      // A minimum replica on its home GPU, and a model that is not at home here: they take turns (`yieldsMin`).
      const refusal = minKeeps(victim, want);
      if (refusal) return { ok: false, why: refusal };
      const higher = demand.waiting > 0 && want.rank < victimRank;
      if (age < cfg.minResidencyS && !higher) return { ok: false, why: `${victim.model} was loaded ${Math.round(age)} s ago (min residency ${cfg.minResidencyS} s)` };
      if (demand.waiting === 0) {
        const idleFor = now - Math.max(victim.lastUsedAt, victim.loadedAt);
        if (idleFor >= cfg.minYieldIdleS || rotationDue(victim)) return { ok: true, tier: 2, yields: true };
        return { ok: false, why: `${victim.model} keeps its minimum replica here until it has been idle for ${Math.ceil(cfg.minYieldIdleS - idleFor)} s more` };
      }
      if (higher || rotationDue(victim)) return { ok: true, tier: 2, yields: true };
      return { ok: false, why: `${victim.model} has ${demand.waiting} job${demand.waiting === 1 ? '' : 's'} waiting; rotation in ${Math.ceil(rotationLeft(victim))} s` };
    }
    if (age < cfg.minResidencyS && !(want.rank < victimRank)) {
      return { ok: false, why: `${victim.model} was loaded ${Math.round(age)} s ago (min residency ${cfg.minResidencyS} s)` };
    }
    if (demand.waiting === 0) {
      const stays = returnWait(victim, model, want);
      return stays ? { ok: false, why: stays } : { ok: true, tier: 0 };
    }
    if (want.kind !== 'starving') return { ok: false, why: `${victim.model} has ${demand.waiting} job${demand.waiting === 1 ? '' : 's'} waiting` };
    if (borrowed(victim) && homeFor(want, gpu)) {
      const keeps = turnKeeps(victim, want, victimRank);
      if (keeps) return { ok: false, why: keeps };
      return { ok: true, tier: 1 };
    }
    if (want.rank < victimRank) return { ok: true, tier: 1 };
    const since = state.contested[victim.id];
    if (since !== undefined && now - since >= cfg.maxServiceS) return { ok: true, tier: 1 };
    return { ok: false, why: `${victim.model} has ${demand.waiting} job${demand.waiting === 1 ? '' : 's'} waiting` };
  };
  /** Can a busy `victim` be drained for `want`? */
  const drainable = (victim: ReplicaState, want: Want, gpu: number): { ok: true; yields?: boolean } | { ok: false; why: string } => {
    const model = models[victim.model];
    if (!model || model.external) return { ok: false, why: `${victim.model} is an external reservation` };
    if (keptExclusive(victim)) return { ok: false, why: keptExclusiveWhy(victim) };
    if (victim.state !== 'ready') return { ok: false, why: `${victim.model} is ${victim.state}` };
    const jobs = `${victim.model} busy (${victim.busy} job${victim.busy === 1 ? '' : 's'})`;
    const demand = demandOf(victim.model);
    if (protectedMin(victim) && !homeFor(want, gpu)) {
      // The busy minimum replica is drained only by rotation, or for a class above the work it still has queued.
      // (Being busy with nothing queued is not "about to be idle" here: an agent between two model calls looks so.)
      const refusal = minKeeps(victim, want);
      if (refusal) return { ok: false, why: refusal };
      const higher = demand.waiting > 0 && demand.topClass !== null && want.rank < demandRank(demand);
      if (higher) return { ok: true, yields: true };
      const loadedFor = now - victim.loadedAt;
      if (loadedFor < cfg.minResidencyS) return { ok: false, why: `${jobs}, loaded ${Math.round(loadedFor)} s ago (min residency ${cfg.minResidencyS} s)` };
      if (rotationDue(victim)) return { ok: true, yields: true };
      return { ok: false, why: `${jobs}; rotation in ${Math.ceil(rotationLeft(victim))} s` };
    }
    // With nothing queued behind its running jobs the resident is about to be idle anyway.
    const victimRank = demand.waiting > 0 ? demandRank(demand, 2.5) : 2.5;
    if (borrowed(victim) && homeFor(want, gpu)) {
      const keeps = turnKeeps(victim, want, victimRank);
      return keeps ? { ok: false, why: `${jobs}; ${keeps}` } : { ok: true };
    }
    const age = now - victim.loadedAt;
    if (want.rank < victimRank) return { ok: true };
    if (age < cfg.minResidencyS) return { ok: false, why: `${jobs}, loaded ${Math.round(age)} s ago (min residency ${cfg.minResidencyS} s)` };
    const since = state.contested[victim.id];
    if (since !== undefined && now - since >= cfg.maxServiceS) return { ok: true };
    const left = since === undefined ? cfg.maxServiceS : Math.max(0, cfg.maxServiceS - (now - since));
    return { ok: false, why: `${jobs}; rotation in ${Math.ceil(left)} s` };
  };

  interface Plan {
    gpu: number;
    /** 0 free, 1 evict idle residents, 2 drain busy residents, 3 a minimum replica gives up its home GPU (last resort). */
    level: 0 | 1 | 2 | 3;
    tier: number;
    evict: ReplicaState[];
    drain: ReplicaState[];
    /** VRAM left on the GPU after the load (and its evictions). */
    spare: number;
  }
  interface Blocked {
    gpu: number;
    why: string;
    blockers: ReplicaState[];
  }
  /** What it takes to make room for `want` on one GPU. */
  const planGpu = (want: Want, index: number): Plan | Blocked => {
    const gpu = gpus.get(index);
    const model = want.model;
    if (!gpu) return { gpu: index, why: `GPU ${index} does not exist`, blockers: [] };
    if (gpu.draining) return { gpu: index, why: `GPU ${index} is being drained`, blockers: [] };
    const avoidUntil = gpu.avoid[model.id];
    if (avoidUntil !== undefined && avoidUntil > now) return { gpu: index, why: `avoiding GPU ${index} for ${Math.ceil(avoidUntil - now)} s after a failed load`, blockers: [] };
    if (transit.has(index)) return { gpu: index, why: `GPU ${index} is in the middle of a switch`, blockers: [] };
    // A model with jobs and no replica at all is waiting for this GPU: growing another model must not take it.
    const claimant = claimed.get(index);
    if (want.kind === 'scale' && claimant !== undefined && claimant !== model.id) return { gpu: index, why: `GPU ${index} is being kept for ${claimant}, which has jobs and no replica`, blockers: [] };
    if (residents(index).some((replica) => replica.model === model.id)) return { gpu: index, why: `${model.id} is already on GPU ${index}`, blockers: [] };
    const limits = want.constraint;
    if (limits?.exclude_gpus?.includes(index)) return { gpu: index, why: `GPU ${index} is excluded for the waiting ${model.id} job`, blockers: [] };
    // The job's own needs count at placement, so the replica lands where the job can run.
    const required = limits ? Math.max(need(model, index), limits.vram_mb ?? 0) + (limits.min_free_vram_mb ?? 0) : need(model, index);
    let available = free(gpu);
    if (available >= required) return { gpu: index, level: 0, tier: 0, evict: [], drain: [], spare: available - required };
    if (gpu.totalMb - gpu.foreignMb < required) {
      return { gpu: index, why: `GPU ${index} has ${Math.max(0, gpu.totalMb - gpu.foreignMb)} MiB usable (${gpu.foreignMb} MiB used by other processes); ${model.id} needs ${required} MiB`, blockers: [] };
    }
    // Eviction order: borrowed first, then lowest priority, then least recently used.
    const order = residents(index)
      .filter((replica) => !models[replica.model]?.external)
      .sort(
        (a, b) =>
          Number(borrowed(b)) - Number(borrowed(a)) ||
          (models[a.model]?.priority ?? 0) - (models[b.model]?.priority ?? 0) ||
          a.lastUsedAt - b.lastUsedAt,
      );
    const evict: ReplicaState[] = [];
    const drain: ReplicaState[] = [];
    const reasons: string[] = [];
    const blockers: ReplicaState[] = [];
    let tier = 0;
    let yields = false;
    for (const victim of order) {
      if (available >= required) break;
      const victimModel = models[victim.model];
      const gain = victimModel ? need(victimModel, index) : 0;
      const idle = idleEvictable(victim, want, index);
      if (idle.ok) {
        evict.push(victim);
        tier = Math.max(tier, idle.tier);
        yields ||= idle.yields === true;
        available += gain;
        continue;
      }
      // An exclusive model (a whole GPU group) never drains anyone: it starts only once every resident is idle.
      if (want.kind === 'starving' && victim.busy > 0 && !model.exclusive) {
        const busy = drainable(victim, want, index);
        if (busy.ok) {
          drain.push(victim);
          yields ||= busy.yields === true;
          available += gain;
          continue;
        }
        reasons.push(busy.why);
      } else {
        reasons.push(idle.why);
      }
      blockers.push(victim);
      // A resident that cannot go is skipped: a smaller one behind it may still make enough room.
    }
    if (available < required) {
      const why = reasons.length ? reasons.join(', ') : `not enough VRAM (${Math.max(0, free(gpu))} MiB free, ${required} MiB needed)`;
      return { gpu: index, why: `waiting for GPU ${index}: ${why}`, blockers };
    }
    // A victim spanning two GPUs (a pair) frees both; nothing else to account for here.
    return { gpu: index, level: yields ? 3 : drain.length ? 2 : evict.length ? 1 : 0, tier, evict, drain, spare: available - required };
  };
  const isPlan = (value: Plan | Blocked): value is Plan => 'level' in value;
  /** GPU -> the starving model that is blocked on it this tick. */
  const claimed = new Map<number, string>();

  for (const want of wants) {
    const model = want.model;
    if (placedByHandOver.has(model.id)) continue;
    if (hostRam !== null && ramNeed(model) > 0 && hostRam - ramNeed(model) < cfg.hostRamReserveMb) {
      if (want.kind === 'prewarm') continue;
      decisions.push({
        model: model.id,
        gpu: null,
        reason: `host RAM: only ${Math.max(0, Math.round(hostRam))} MiB available; ${model.id} needs ${ramNeed(model)} MiB${model.hostRamGrowMb ? ` (${model.hostRamGrowMb} MiB of it prompt cache)` : ''} (plus ${cfg.hostRamReserveMb} MiB kept free)`,
      });
      continue;
    }
    if (model.gpusPerReplica === 0) {
      if (replicas.some((replica) => replica.model === model.id && replica.state !== 'draining')) continue;
      commit(want, [], [], []);
      continue;
    }

    if (want.kind === 'prewarm') {
      // Only once the server has settled, and while the pool is quiet: no job waits for any model, and no other load
      // or hand-over is under way (one load at a time: they are CPU-heavy; a drain's beneficiary may need this GPU).
      // On a home GPU with the VRAM free now, never one kept for a starving model. Never evicts or drains.
      const busyPool = replicas.some((replica) => replica.state === 'loading' || replica.state === 'draining') || Object.values(state.demand).some((demand) => demand.waiting > 0);
      if (now - (state.startedAt ?? -Infinity) < cfg.warmStartDelayS || busyPool) continue;
      const home = model.home.find((index) => {
        if (claimed.has(index)) return false;
        const plan = planGpu(want, index);
        return isPlan(plan) && plan.level === 0;
      });
      if (home !== undefined) commit(want, [home], [], []);
      continue;
    }

    // A home GPU that is only mid-switch and has the room: wait a moment for it instead of borrowing another card.
    const settling = model.home.find((gpu) => {
      const home = gpus.get(gpu);
      return home && transit.has(gpu) && !home.draining && !((home.avoid[model.id] ?? 0) > now) && !residents(gpu).some((replica) => replica.model === model.id) && free(home) >= need(model, gpu);
    });
    if (settling !== undefined && model.gpusPerReplica === 1) {
      if (want.kind !== 'min') decisions.push({ model: model.id, gpu: settling, reason: `GPU ${settling} is in the middle of a switch` });
      continue;
    }

    let chosen: { gpus: number[]; plans: Plan[] } | null = null;
    let blocked: Blocked[] = [];
    let wanted = new Set<number>();
    /** Look for GPUs for `want` (or for `want` without its job constraint, when it is only a preference). */
    const select = (want: Want): void => {
    chosen = null;
    blocked = [];
    wanted = new Set<number>();
    const consider = (candidates: number[][]): void => {
      // Cheapest first: free VRAM, then idle evictions, then drains; within a level, the model's own order.
      let best: { gpus: number[]; plans: Plan[]; level: number; tier: number; order: number; spare: number } | null = null;
      candidates.forEach((candidate, order) => {
        const plans = candidate.map((gpu) => planGpu(want, gpu));
        const failed = plans.filter((plan): plan is Blocked => !isPlan(plan));
        if (failed.length) {
          blocked.push(...failed);
          // A pair that waits for one busy GPU also needs the other one kept.
          if (failed.some((entry) => entry.blockers.length)) for (const gpu of candidate) wanted.add(gpu);
          return;
        }
        const good = plans as Plan[];
        // Taking back a home GPU from idle borrowers costs as little as free VRAM: the pool drifts home.
        const reclaim = good.every((plan) => plan.level === 0 || (plan.level === 1 && isHome(model.id, plan.gpu) && plan.evict.every(borrowed)));
        const level = reclaim ? 0 : Math.max(...good.map((plan) => plan.level));
        const tier = reclaim ? 0 : Math.max(...good.map((plan) => plan.tier));
        // Equal cost: a cooler card (or one the thermal governor is not holding back) wins over the model's order.
        const cooler = (b: { gpus: number[] }): boolean => state.coolerMarginC !== undefined && thermallyBetter(candidate, b.gpus, heat, state.coolerMarginC);
        // `most_free` (an always-on service): the card with the most VRAM left wins first, then the cooler one.
        const spare = Math.min(...good.map((plan) => plan.spare));
        const spread = model.placement === 'most_free';
        const better = (b: { gpus: number[]; spare: number }): boolean => (spread && spare !== b.spare ? spare > b.spare : cooler(b));
        if (!best || level < best.level || (level === best.level && (tier < best.tier || (tier === best.tier && better(best))))) best = { gpus: candidate, plans: good, level, tier, order, spare };
      });
      if (best) chosen = best;
    };
    if (model.gpusPerReplica === 2) {
      // Four GPUs when that is free of cost (`free`: room on all four right now; `idle`: idle models may go). A
      // group of four never drains busy work and never makes the job wait: if it cannot be had now, the pair rules
      // below apply exactly as they always did.
      // After a failed load on four GPUs the model stays on pairs for a while (it must not lose video altogether).
      const quads = model.quadWhen === 'never' || (state.quadAvoid?.[model.id] ?? 0) > now ? [] : (model.quads ?? []);
      if (quads.length) {
        consider(quads.map((group) => [...group]));
        const quad = chosen as { gpus: number[]; plans: Plan[] } | null;
        const limit = model.quadWhen === 'idle' ? 1 : 0;
        if (quad && quad.plans.every((plan) => plan.level <= limit && plan.drain.length === 0 && (limit > 0 || plan.evict.length === 0))) return;
        chosen = null;
        blocked = [];
        wanted = new Set<number>();
      }
      consider(model.pairs.map((group) => [...group]));
      const soloAllowed = model.pairs.length === 0 || (model.soloAfterS >= 0 && (want.kind !== 'starving' || want.waitS >= model.soloAfterS));
      // A pair that needs draining loses to a solo GPU that is free now, once the job has waited long enough.
      const pairLevel = (chosen as { plans: Plan[] } | null)?.plans.reduce((max, plan) => Math.max(max, plan.level), 0) ?? 4;
      if (soloAllowed && pairLevel > 1) {
        const pair: { gpus: number[]; plans: Plan[] } | null = chosen;
        chosen = null;
        consider(model.eligible.map((gpu) => [gpu]));
        const solo = chosen as { gpus: number[]; plans: Plan[] } | null;
        const soloLevel = solo?.plans.reduce((max, plan) => Math.max(max, plan.level), 0) ?? 4;
        if (pair && soloLevel >= pairLevel) chosen = pair;
      }
    } else {
      const allowed = want.swarmGpus ? model.eligible.filter((gpu) => want.swarmGpus?.includes(gpu)) : model.eligible;
      consider(allowed.map((gpu) => [gpu]));
    }
    };
    select(want);
    // Some waiting jobs have no constraint: a GPU that only they can use is better than none.
    if (!chosen && want.constraint && !want.strict) select({ ...want, constraint: undefined });

    if (!chosen) {
      const first = blocked[0];
      const reason = blocked.length ? [...new Set(blocked.map((entry) => entry.why))].slice(0, 3).join('; ') : `${model.id} has no eligible GPU`;
      if (want.kind !== 'min' || demandOf(model.id).waiting > 0 || model.exclusive || returning.has(model.id)) decisions.push({ model: model.id, gpu: first?.gpu ?? null, reason });
      // Start (or keep) the rotation clock of residents that keep a starving model waiting.
      if (want.kind === 'starving') {
        for (const entry of blocked) {
          for (const replica of entry.blockers) contested[replica.id] = state.contested[replica.id] ?? now;
        }
        for (const gpu of wanted) if (!claimed.has(gpu)) claimed.set(gpu, model.id);
      }
      continue;
    }
    const pick = chosen as { gpus: number[]; plans: Plan[] };
    const evict = uniq(pick.plans.flatMap((plan) => plan.evict));
    const drain = uniq(pick.plans.flatMap((plan) => plan.drain));
    commit(want, pick.gpus, evict, drain);
  }

  function commit(want: Want, target: number[], evict: ReplicaState[], drain: ReplicaState[]): void {
    const model = want.model;
    const label = target.length ? `GPU ${target.join(' + ')}` : 'CPU';
    if (drain.length) {
      // Busy residents finish their jobs first; idle ones are held back with them so they do not start new work.
      for (const victim of [...drain, ...evict]) {
        const rotation = state.contested[victim.id] !== undefined && now - (state.contested[victim.id] as number) >= cfg.maxServiceS;
        const cause = borrowed(victim) && target.some((gpu) => isHome(model.id, gpu)) ? `home model ${model.id} needs ${label}` : rotation ? `rotation: ${model.id} has waited for ${label}` : `${model.id} (higher class) needs ${label}`;
        actions.push({ type: 'drain', replica: victim.id, forModel: model.id, cause });
        victim.state = 'draining';
        victim.drainFor = model.id;
      }
      for (const victim of [...drain, ...evict]) for (const gpu of victim.gpus) transit.add(gpu);
      for (const gpu of target) transit.add(gpu);
      decisions.push({
        model: model.id,
        gpu: target[0] ?? null,
        reason: `waiting for ${label}: ${drain.map((victim) => `${victim.model} is finishing ${victim.busy} job${victim.busy === 1 ? '' : 's'}`).join(', ')}`,
      });
      return;
    }
    const kindCause = { starving: want.extra ? `job waiting that cannot run on ${model.id}'s other GPU` : 'job waiting', min: pinned.has(model.id) && model.minReplicas === 0 ? 'pinned by an admin' : 'min replicas', scale: want.swarmGpus !== undefined ? 'swarm: pre-warm for the announced sessions' : 'scale out: queue deeper than free slots', prewarm: 'warm start' }[want.kind];
    const cause = evict.length ? `evict: ${model.id} needs ${label} (${kindCause}); ${evict.map((victim) => victim.model).join(', ')} idle` : kindCause;
    actions.push({ type: 'load', model: model.id, gpus: target, evict: evict.map((victim) => victim.id), cause });
    for (const victim of evict) {
      for (const gpu of victim.gpus) transit.add(gpu);
      remove(victim.id);
    }
    replicas.push({ id: replicaId(model.id, target), model: model.id, gpus: target, state: 'loading', busy: 0, capacity: model.capacity, loadedAt: now, lastUsedAt: now });
    for (const gpu of target) transit.add(gpu);
    if (hostRam !== null) hostRam -= ramNeed(model);
  }

  return { actions, decisions, contested };
}

function uniq(list: ReplicaState[]): ReplicaState[] {
  return [...new Map(list.map((replica) => [replica.id, replica])).values()];
}

/** `<model>@gpu<N>` (the LLM replica manager's naming), `<model>@gpu<N>+<M>` for a pair, `<model>@cpu`. */
export function replicaId(model: string, gpus: number[]): string {
  return gpus.length === 0 ? `${model}@cpu` : `${model}@gpu${gpus.join('+')}`;
}

/**
 * Why a job with `constraint` cannot run on a replica of a model that reserves `needMb` on this GPU, or null when it
 * can. `othersMb` is what everyone else has reserved there. Shared by the decision and by slot assignment.
 */
export function constraintRefusal(constraint: GpuConstraint, gpu: Pick<GpuState, 'index' | 'totalMb' | 'foreignMb'>, othersMb: number, needMb: number): string | null {
  if (constraint.exclude_gpus?.includes(gpu.index)) return `GPU ${gpu.index} is excluded for this job`;
  const required = Math.max(needMb, constraint.vram_mb ?? 0) + (constraint.min_free_vram_mb ?? 0);
  const usable = gpu.totalMb - gpu.foreignMb - othersMb;
  if (required > needMb && usable < required) return `GPU ${gpu.index} has ${Math.max(0, usable)} MiB for this job, which needs ${required} MiB`;
  return null;
}

/** One constraint that satisfies all of them: every exclusion, the largest needs. */
export function mergeConstraints(list: GpuConstraint[]): GpuConstraint {
  const exclude = [...new Set(list.flatMap((entry) => entry.exclude_gpus ?? []))].sort((a, b) => a - b);
  const vram = Math.max(0, ...list.map((entry) => entry.vram_mb ?? 0));
  const free = Math.max(0, ...list.map((entry) => entry.min_free_vram_mb ?? 0));
  return { ...(exclude.length ? { exclude_gpus: exclude } : {}), ...(vram > 0 ? { vram_mb: vram } : {}), ...(free > 0 ? { min_free_vram_mb: free } : {}) };
}

/** "must not use GPU 3 and needs 6000 MiB free beside the model". */
export function describeConstraint(constraint: GpuConstraint): string {
  const parts: string[] = [];
  if (constraint.exclude_gpus?.length) parts.push(`must not use GPU ${constraint.exclude_gpus.join(', ')}`);
  if (constraint.vram_mb) parts.push(`needs ${constraint.vram_mb} MiB of VRAM`);
  if (constraint.min_free_vram_mb) parts.push(`needs ${constraint.min_free_vram_mb} MiB free beside the model`);
  return parts.join(' and ') || 'has no GPU constraint';
}
