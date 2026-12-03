import type { PreloadConfig, PreloadMode, PreloadPlan, PreloadPlanEntry } from '@moonpie/shared';

/**
 * The preloader's pure rules: priority order, the RAM floor, the pin and warm budgets, the "what fits" planner and
 * the order pinned copies are released in. No I/O here; `service.ts` feeds in what it measured.
 */

export interface RankInput {
  id: string;
  isLlm: boolean;
  isDefault: boolean;
  /** A generator that stays resident (has a home GPU) ranks before on-demand ones. */
  home: boolean;
  lastUsedAt: number | null;
}

/**
 * Most important first: the owner's `order`, then the default LLM, then the other LLMs by recent use, then the
 * generators (resident ones first) by recent use. Ties by id, so the order is stable.
 */
export function rankModels<T extends RankInput>(models: T[], order: string[]): T[] {
  const position = new Map(order.map((id, index) => [id, index]));
  const group = (model: T): number => (position.has(model.id) ? 0 : model.isDefault && model.isLlm ? 1 : model.isLlm ? 2 : model.home ? 3 : 4);
  return [...models].sort((a, b) => {
    const ga = group(a);
    const gb = group(b);
    if (ga !== gb) return ga - gb;
    if (ga === 0) return (position.get(a.id) as number) - (position.get(b.id) as number);
    const ua = a.lastUsedAt ?? 0;
    const ub = b.lastUsedAt ?? 0;
    if (ua !== ub) return ub - ua;
    return a.id.localeCompare(b.id);
  });
}

/** Free RAM preloading always leaves: the larger of `min_free_mb` and `min_free_pct` of the total. */
export function floorMb(totalMb: number, floor: PreloadConfig['floor']): number {
  return Math.max(floor.min_free_mb, Math.round((totalMb * floor.min_free_pct) / 100));
}

export interface BudgetInput {
  totalMb: number;
  availableMb: number;
  /** Our pinned copies now (they are inside `total - available`). */
  pinnedMb: number;
  floorMb: number;
  /** `pool.host_ram_reserve_mb`. */
  reserveMb: number;
  /** RAM kept for model processes that may still start. */
  headroomMb: number;
  /** RAM the pool already promised to live replicas beyond MemAvailable (loads in flight, prompt caches). */
  committedMb: number;
  /** Free space of the pin tmpfs (null = unknown), and `pin.max_mb` (0 = none). */
  tmpfsFreeMb: number | null;
  pinMaxMb: number;
}

export interface Budget {
  /** RAM in use that is not ours to give back: everything but our pins and reclaimable cache, plus promises. */
  baseUsedMb: number;
  /** Most RAM pinned copies may use in all (ours included). */
  pinBudgetMb: number;
  /** Most RAM pins plus warm files may use in all. */
  warmBudgetMb: number;
  /** What more could be pinned right now. */
  pinnableMb: number;
}

/**
 * The budget. Pins must leave room for the floor (or the pool reserve, whichever is larger), for the processes that
 * may still start (headroom) and for what the pool already promised. Warm files only need the floor: page cache is
 * given back by the kernel when a process needs it, and re-warming stops below the floor.
 */
export function computeBudget(input: BudgetInput): Budget {
  const baseUsedMb = Math.max(0, input.totalMb - input.availableMb - input.pinnedMb + input.committedMb);
  const keep = Math.max(input.floorMb, input.reserveMb);
  let pinBudgetMb = Math.max(0, input.totalMb - baseUsedMb - keep - input.headroomMb);
  if (input.tmpfsFreeMb !== null) pinBudgetMb = Math.min(pinBudgetMb, input.tmpfsFreeMb + input.pinnedMb);
  if (input.pinMaxMb > 0) pinBudgetMb = Math.min(pinBudgetMb, input.pinMaxMb);
  const warmBudgetMb = Math.max(0, input.totalMb - baseUsedMb - keep);
  return { baseUsedMb, pinBudgetMb, warmBudgetMb, pinnableMb: Math.max(0, pinBudgetMb - input.pinnedMb) };
}

export interface PlanModel extends RankInput {
  label: string;
  kind: string;
  sizeMb: number;
  pinSupported: boolean;
  current: PreloadMode;
}

/**
 * "Preload everything that fits": walk the models in priority order; pin what may be pinned while the pin budget
 * lasts, keep warm what fits in the rest, leave the others off. Pins count against the warm budget too.
 */
export function planFit(models: PlanModel[], order: string[], budget: Budget, extra: { totalMb: number; floorMb: number; headroomMb: number }): PreloadPlan {
  const ranked = rankModels(models, order);
  let pinLeft = budget.pinBudgetMb;
  let warmLeft = budget.warmBudgetMb;
  let pinned = 0;
  let warm = 0;
  const entries: PreloadPlanEntry[] = ranked.map((model, index) => {
    const size = Math.ceil(model.sizeMb);
    let proposed: PreloadMode = 'off';
    let reason: string;
    if (size <= 0) {
      reason = 'no files found to preload';
    } else if (model.pinSupported && size <= pinLeft && size <= warmLeft) {
      proposed = 'pin';
      pinLeft -= size;
      warmLeft -= size;
      pinned += size;
      reason = `fits the pin budget (${gb(pinLeft)} left after it)`;
    } else if (size <= warmLeft) {
      proposed = 'warm';
      warmLeft -= size;
      warm += size;
      reason = model.pinSupported ? `too large for what is left of the pin budget (${gb(pinLeft)}); kept warm` : `kept warm (pinning needs a llama-server model); ${gb(warmLeft)} left after it`;
    } else {
      reason = `does not fit: needs ${gb(size)}, ${gb(warmLeft)} left above the floor`;
    }
    return { id: model.id, label: model.label, kind: model.kind, rank: index + 1, size_mb: size, current: model.current, proposed, reason };
  });
  return {
    entries,
    totals: {
      pinned_mb: pinned,
      warm_mb: warm,
      pin_budget_mb: budget.pinBudgetMb,
      warm_budget_mb: budget.warmBudgetMb,
      total_mb: extra.totalMb,
      floor_mb: extra.floorMb,
      headroom_mb: extra.headroomMb,
      used_mb: budget.baseUsedMb,
    },
  };
}

export interface PinnedCopy {
  id: string;
  rank: number;
  sizeMb: number;
  /** A replica of the model is loading: its copy is being read and is never released. */
  loading: boolean;
  /** A replica is running and maps the copy: releasing it frees nothing until that replica is gone. */
  running: boolean;
}

/**
 * Which pinned copies to release to free `needMb`: lowest priority first, copies of running models last (deleting
 * a file a process maps frees nothing until the process lets go), never one a loading model reads. Returns the ids
 * in release order; empty when nothing helps.
 */
export function releaseOrder(pins: PinnedCopy[], needMb: number, protect: ReadonlySet<string> = new Set()): string[] {
  if (needMb <= 0) return [];
  const candidates = pins.filter((pin) => !pin.loading && !pin.running && !protect.has(pin.id)).sort((a, b) => b.rank - a.rank);
  const chosen: string[] = [];
  let freed = 0;
  for (const pin of candidates) {
    if (freed >= needMb) break;
    chosen.push(pin.id);
    freed += pin.sizeMb;
  }
  return chosen;
}

/** Load-time estimate (seconds) from the size and a read speed, plus a few seconds of fixed start-up. */
export function estimateLoadS(sizeBytes: number, mbPerS: number | null): number | null {
  if (!mbPerS || mbPerS <= 0 || sizeBytes <= 0) return null;
  return Math.round(sizeBytes / 1e6 / mbPerS + 3);
}

/** Default disk read speeds (MB/s) until one is measured. */
export function defaultDiskMbPerS(rotational: boolean | null): number {
  return rotational === true ? 135 : rotational === false ? 450 : 200;
}

function gb(mb: number): string {
  return `${(Math.max(0, mb) / 1024).toFixed(1)} GB`;
}
