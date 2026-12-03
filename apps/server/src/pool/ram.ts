import type { ModelSpec, ReplicaState } from './types.js';

/**
 * The host-RAM budget, in one place. The pool's admission gate (`decide.ts`) and the preloader's budget
 * (`src/preload/budget.ts`) both count RAM with these functions, so model processes, LLM prompt caches
 * (`cache_ram_mb`), pinned model copies and the `host_ram_reserve_mb` floor all add up to the same picture.
 *
 * Pinned copies live on tmpfs: they are shared memory, which `MemAvailable` already leaves out, so the gate sees them
 * without counting them twice. The preloader releases them (lowest priority first) when the gate refuses a load.
 */

/** Host RAM a new replica of the model needs now and may grow into later (an LLM's `--cache-ram` prompt cache). */
export function modelRamNeedMb(model: Pick<ModelSpec, 'hostRamMb' | 'hostRamGrowMb'>): number {
  return model.hostRamMb + (model.hostRamGrowMb ?? 0);
}

/**
 * RAM already promised to live replicas that `MemAvailable` does not show yet: the whole need of a replica that is
 * still loading, and the cache a live replica may still grow into.
 */
export function committedRamMb(replicas: readonly Pick<ReplicaState, 'model' | 'state'>[], models: Record<string, Pick<ModelSpec, 'hostRamMb' | 'hostRamGrowMb'> | undefined>): number {
  let sum = 0;
  for (const replica of replicas) {
    if (replica.state === 'failed') continue;
    const model = models[replica.model];
    if (!model) continue;
    if (replica.state === 'loading') sum += model.hostRamMb;
    sum += model.hostRamGrowMb ?? 0;
  }
  return sum;
}

/** `MemAvailable` minus what live replicas are promised; null when unknown. */
export function admissibleRamMb(availableMb: number | null, replicas: readonly Pick<ReplicaState, 'model' | 'state'>[], models: Record<string, Pick<ModelSpec, 'hostRamMb' | 'hostRamGrowMb'> | undefined>): number | null {
  return availableMb === null ? null : availableMb - committedRamMb(replicas, models);
}

/** Can a model start without RAM falling below the reserve? (`MemAvailable - promised - need >= reserve`). */
export function ramAdmits(admissibleMb: number | null, model: Pick<ModelSpec, 'hostRamMb' | 'hostRamGrowMb'>, reserveMb: number): boolean {
  const need = modelRamNeedMb(model);
  return admissibleMb === null || need === 0 || admissibleMb - need >= reserveMb;
}

/** How much RAM must be freed for the model to start (0 = it fits). */
export function ramShortfallMb(admissibleMb: number | null, model: Pick<ModelSpec, 'hostRamMb' | 'hostRamGrowMb'>, reserveMb: number): number {
  if (admissibleMb === null) return 0;
  return Math.max(0, reserveMb + modelRamNeedMb(model) - admissibleMb);
}
