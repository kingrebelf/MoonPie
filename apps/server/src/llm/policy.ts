import type { Config, DemandSignal, ManagedLlmModel, ReplicaSnapshot } from '@moonpie/shared';
import { priorityRank } from '@moonpie/shared';
import { errorMessage, nowS } from '../util/misc.js';
import type { ModelRegistry } from './models.js';
import type { ReplicaControl } from './replicas.js';

/** What a scheduling policy may see and do. */
export interface SchedulerHost {
  replicas: ReplicaControl;
  models: ModelRegistry;
  config(): Config;
  /** Latest demand for a model (zero demand when nothing waits or runs). */
  demand(modelId: string): DemandSignal;
  log(level: 'info' | 'warn', message: string, detail?: Record<string, unknown>): void;
  /**
   * Answer every request waiting for a model with 503 `model_unavailable` and this message. For a policy that keeps
   * the queue across its own load retries (`retriesFailedLoads`): it calls this once it gives the model up.
   */
  failQueue(modelId: string, message: string): void;
}

/**
 * Decides which GPU gets an LLM replica and when. The router and queue never call replicas directly: they emit
 * demand, and the policy reacts. The pool team replaces `DefaultSchedulerPolicy` with the real GPU scheduler by
 * passing another implementation to `createApp({ schedulerPolicy })`.
 */
export interface SchedulerPolicy {
  /** Called once, after external replicas are registered. */
  start(host: SchedulerHost): void | Promise<void>;
  /** Called whenever a model's queue changes (enqueue, dispatch, release, cancel) and about once a second while requests wait. */
  onDemand(signal: DemandSignal): void;
  /** Called when the config changed (models added, removed or edited). */
  onConfigChange?(): void;
  /**
   * Asked when the last replica of a model failed to start or died for good. True = this policy will try again (on
   * another GPU, after a back-off), so the requests waiting for the model stay queued; the policy then answers them
   * through `SchedulerHost.failQueue` if it declares the model unhealthy. Absent or false = they get 503 at once.
   */
  retriesFailedLoads?(modelId: string): boolean;
  stop(): void | Promise<void>;
}

/**
 * The built-in policy for a server without the GPU pool:
 * - the default model keeps `min_replicas` on its home GPU(s), started at boot (`settings.llm.autostart`) or on first demand;
 * - any other model is started on demand on its home GPU;
 * - when the requested model and a resident LLM do not both fit on the GPU (`pool.gpus[].vram_mb`), the resident is
 *   drained and swapped out, but not before it has been up for `min_residency_s` unless a higher class is waiting;
 * - a non-default model is unloaded after `idle_ttl_s` without work.
 */
export class DefaultSchedulerPolicy implements SchedulerPolicy {
  private host: SchedulerHost | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** Models with a start in flight, so demand ticks do not pile up starts. */
  private readonly starting = new Set<string>();
  private readonly swapping = new Set<string>();

  constructor(private readonly options: { reapIntervalMs?: number } = {}) {}

  start(host: SchedulerHost): void {
    this.host = host;
    if (host.config().settings.llm.autostart) {
      const model = host.models.defaultModel();
      if (model?.type === 'llama-server') {
        for (let index = 0; index < model.min_replicas; index += 1) this.startOn(model, this.homeGpu(model, index), 'autostart');
      }
    }
    this.timer = setInterval(() => this.reapIdle(), this.options.reapIntervalMs ?? 15_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.host = null;
  }

  private homeGpu(model: ManagedLlmModel, index: number): number | null {
    if (model.home.length === 0) return null;
    return model.home[Math.min(index, model.home.length - 1)] ?? null;
  }

  private managed(modelId?: string): ReplicaSnapshot[] {
    const replicas = this.host?.replicas.listReplicas() ?? [];
    return replicas.filter((replica) => replica.type === 'llama-server' && (modelId === undefined || replica.model === modelId));
  }

  onDemand(signal: DemandSignal): void {
    const host = this.host;
    if (!host || signal.waiting === 0) return;
    const model = host.models.get(signal.model);
    if (!model || model.type !== 'llama-server') return;
    const live = this.managed(model.id).filter((replica) => replica.state === 'ready' || replica.state === 'starting');
    if (live.length >= model.max_replicas) return;
    // Grow only while the queue is deeper than the slots that are free or about to be.
    const pendingSlots = live.filter((replica) => replica.state === 'starting').reduce((sum, replica) => sum + replica.capacity, 0);
    if (live.length > 0 && signal.waiting <= signal.free_slots + pendingSlots) return;
    const usedGpus = new Set(live.map((replica) => replica.gpu));
    const candidates = model.home.length ? model.home : [null];
    const gpu = candidates.find((candidate) => !usedGpus.has(candidate));
    if (gpu === undefined) return;
    this.startOn(model, gpu, 'demand', signal);
  }

  onConfigChange(): void {
    const host = this.host;
    if (!host) return;
    // Replicas of models that were removed or disabled go away once idle.
    for (const replica of this.managed()) {
      if (!host.models.get(replica.model)) void host.replicas.stopReplica(replica.id, { drain: true, cause: 'model removed from config' });
    }
  }

  /** Managed replicas of other models on this GPU that would not fit beside `model`. */
  private conflicts(model: ManagedLlmModel, gpu: number | null): ReplicaSnapshot[] {
    const host = this.host;
    if (!host || gpu === null) return [];
    const residents = this.managed().filter((replica) => replica.gpu === gpu && replica.model !== model.id && replica.state !== 'stopped' && replica.state !== 'failed');
    if (residents.length === 0) return [];
    const total = host.config().pool.gpus.find((entry) => entry.index === gpu)?.vram_mb;
    const residentVram = residents.reduce((sum, replica) => {
      const resident = host.models.get(replica.model);
      return sum + (resident?.type === 'llama-server' ? resident.vram_mb : 0);
    }, 0);
    // Without a known GPU size or model sizes, assume two LLMs do not share a card.
    const fits = total !== undefined && model.vram_mb > 0 && residentVram > 0 && model.vram_mb + residentVram <= total;
    return fits ? [] : residents;
  }

  private startOn(model: ManagedLlmModel, gpu: number | null, cause: string, signal?: DemandSignal): void {
    const host = this.host;
    if (!host) return;
    const key = `${model.id}@${gpu}`;
    if (this.starting.has(key)) return;
    const conflicts = this.conflicts(model, gpu);
    if (conflicts.length > 0) {
      this.swap(model, gpu, conflicts, signal);
      return;
    }
    this.starting.add(key);
    host.replicas
      .ensureReplica(model.id, gpu, cause)
      .catch((error: unknown) => host.log('warn', `could not start ${model.id}`, { gpu, error: errorMessage(error) }))
      .finally(() => this.starting.delete(key));
  }

  private swap(model: ManagedLlmModel, gpu: number | null, residents: ReplicaSnapshot[], signal?: DemandSignal): void {
    const host = this.host;
    if (!host) return;
    const key = `${model.id}@${gpu}`;
    if (this.swapping.has(key)) return;
    const minResidency = host.config().settings.llm.min_residency_s;
    for (const resident of residents) {
      const age = resident.started_at === null ? Infinity : nowS() - resident.started_at;
      const residentDemand = host.demand(resident.model);
      const residentBusy = resident.busy > 0 || residentDemand.waiting > 0;
      const higherClassWaiting =
        signal?.top_class != null && (residentDemand.top_class === null || priorityRank(signal.top_class) < priorityRank(residentDemand.top_class));
      // Hysteresis: a fresh replica that still has work stays, unless a higher class is waiting for the card.
      if (age < minResidency && residentBusy && !higherClassWaiting) return;
    }
    this.swapping.add(key);
    host.log('info', `swapping ${residents.map((replica) => replica.model).join(', ')} out for ${model.id}`, { gpu });
    Promise.all(residents.map((resident) => host.replicas.stopReplica(resident.id, { drain: true, cause: `evict: ${model.id} requested` })))
      .then(() => host.replicas.ensureReplica(model.id, gpu, 'swap'))
      .catch((error: unknown) => host.log('warn', `swap to ${model.id} failed`, { gpu, error: errorMessage(error) }))
      .finally(() => this.swapping.delete(key));
  }

  private reapIdle(): void {
    const host = this.host;
    if (!host) return;
    const defaultId = host.models.defaultModel()?.id;
    for (const model of host.models.list()) {
      if (model.type !== 'llama-server' || model.idle_ttl_s === 0) continue;
      const replicas = this.managed(model.id).filter((replica) => replica.state === 'ready');
      const demand = host.demand(model.id);
      if (demand.waiting > 0) continue;
      // The default model keeps its minimum; other models may go to zero.
      let keep = model.id === defaultId ? model.min_replicas : 0;
      for (const replica of replicas) {
        if (keep > 0) {
          keep -= 1;
          continue;
        }
        const idleFor = nowS() - (replica.last_used_at ?? replica.started_at ?? nowS());
        if (replica.busy === 0 && idleFor >= model.idle_ttl_s) {
          host.log('info', `unloading idle replica ${replica.id}`, { idle_s: Math.round(idleFor) });
          void host.replicas.stopReplica(replica.id, { cause: 'idle' });
        }
      }
    }
  }
}
