import { EventEmitter } from 'node:events';
import type { CapacityGpu, SwarmStatus } from '@moonpie/shared';
import { z } from 'zod';
import { nowS } from '../util/misc.js';

/**
 * `config.pool.swarm`: what the owner allows swarms to do (docs/SWARM.md). Read from the live config on every use, so
 * a change applies at once.
 */
export const SwarmConfigSchema = z.object({
  /** Off = swarm headers are ignored (requests still run, without pre-warming). */
  enabled: z.boolean().default(true),
  /** GPUs a swarm may scale its model onto. null = every GPU the model is eligible for. */
  gpus: z.array(z.number().int().min(0)).nullable().default(null),
  /** Sessions one key (or signed-in user) may announce across its active swarms; larger sizes are capped. */
  max_sessions_per_key: z.number().int().min(1).max(256).default(16),
  /** Per-key overrides of `max_sessions_per_key`, by key id. */
  per_key: z.record(z.string(), z.number().int().min(0).max(256)).default({}),
  /** A swarm that sent nothing for this long is over: its pre-warmed replicas may scale in again. */
  idle_s: z.number().min(5).default(90),
});
export type SwarmConfig = z.infer<typeof SwarmConfigSchema>;

export function swarmConfig(raw: unknown): SwarmConfig {
  const pool = typeof raw === 'object' && raw !== null ? (raw as { swarm?: unknown }).swarm : undefined;
  const parsed = SwarmConfigSchema.safeParse(pool ?? {});
  return parsed.success ? parsed.data : SwarmConfigSchema.parse({});
}

/** What a request says about its swarm (`X-MoonPie-Swarm`, `X-MoonPie-Swarm-Size`). */
export interface SwarmTag {
  id: string;
  size: number | null;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** Parse the swarm headers; null when absent. A malformed id is an error the caller reports as 400. */
export function parseSwarmHeaders(idHeader: unknown, sizeHeader: unknown): SwarmTag | { error: string } | null {
  const first = (value: unknown): string | undefined => (Array.isArray(value) ? value[0] : typeof value === 'string' ? value : undefined);
  const id = first(idHeader)?.trim();
  if (!id) return null;
  if (!ID.test(id)) return { error: 'X-MoonPie-Swarm must be 1-64 characters: letters, digits, ".", "_", ":" or "-"' };
  const rawSize = first(sizeHeader)?.trim();
  if (!rawSize) return { id, size: null };
  const size = Number(rawSize);
  if (!Number.isInteger(size) || size < 1 || size > 1024) return { error: 'X-MoonPie-Swarm-Size must be a whole number from 1 to 1024' };
  return { id, size };
}

interface Swarm {
  key: string;
  swarm: string;
  model: string;
  subject: string;
  keyId: string | null;
  userId: string | null;
  requestedSize: number;
  size: number;
  active: number;
  running: number;
  requests: number;
  promptTokens: number;
  outputTokens: number;
  /** (time, output tokens) of finished generations in the last minute. */
  recent: [number, number][];
  startedAt: number;
  lastSeen: number;
}

export interface SwarmDemand {
  /** Sessions the active swarms of this model want to run at once. */
  sessions: number;
  /** GPUs they may use (null = every eligible GPU). */
  gpus: number[] | null;
}

/** Placement facts the pool lends to the capacity endpoint and the swarm view. */
export interface PoolCapacityView {
  gpus: CapacityGpu[];
  canAddNow: number;
  canAddMax: number;
  maxReplicas: number;
  /** GPUs the model's replicas are on. */
  residentGpus: number[];
}

export interface SwarmEvents {
  /** The wanted sessions of a model changed (a swarm appeared, grew or ended). */
  change: [model: string];
}

/**
 * Keeps track of swarms: generations that carry `X-MoonPie-Swarm`. A swarm announces how many sessions it will run
 * at once; the pool reads `demand(model)` and scales the model out ahead of the queue (docs/SWARM.md). Fairness is
 * unchanged: every request still queues under its key, so a swarm is one key's traffic.
 */
export class SwarmTracker extends EventEmitter<SwarmEvents> {
  private readonly swarms = new Map<string, Swarm>();
  private timer: NodeJS.Timeout | null = null;
  /** Set by the pool: what it could do for a model right now. */
  capacityProvider: ((model: string, swarmGpus: number[] | null) => PoolCapacityView | null) | null = null;

  constructor(private readonly config: () => unknown) {
    super();
  }

  settings(): SwarmConfig {
    return swarmConfig(this.config());
  }

  /** The cap for one subject: `per_key[keyId]`, else `max_sessions_per_key`. */
  capFor(keyId: string | null): number {
    const cfg = this.settings();
    return (keyId !== null ? cfg.per_key[keyId] : undefined) ?? cfg.max_sessions_per_key;
  }

  /** A generation of a swarm was admitted. Returns the swarm's key, for `finish`. */
  begin(tag: SwarmTag, info: { model: string; subject: string; keyId: string | null; userId: string | null }): string | null {
    const cfg = this.settings();
    if (!cfg.enabled) return null;
    const key = `${info.subject}:${tag.id}`;
    const now = nowS();
    let swarm = this.swarms.get(key);
    const before = this.sessionsWanted(info.model);
    if (!swarm) {
      swarm = {
        key, swarm: tag.id, model: info.model, subject: info.subject, keyId: info.keyId, userId: info.userId,
        requestedSize: 1, size: 1, active: 0, running: 0, requests: 0, promptTokens: 0, outputTokens: 0, recent: [], startedAt: now, lastSeen: now,
      };
      this.swarms.set(key, swarm);
    }
    swarm.model = info.model;
    if (tag.size !== null) swarm.requestedSize = tag.size;
    swarm.active += 1;
    swarm.requests += 1;
    swarm.lastSeen = now;
    // The announced size, at least what is in flight, capped by what the subject may use across all its swarms.
    const want = Math.max(swarm.requestedSize, swarm.active);
    const others = [...this.swarms.values()].filter((entry) => entry.subject === info.subject && entry.key !== key).reduce((sum, entry) => sum + entry.size, 0);
    swarm.size = Math.max(1, Math.min(want, this.capFor(info.keyId) - others));
    if (this.sessionsWanted(info.model) !== before) this.emit('change', info.model);
    this.arm();
    return key;
  }

  /** The generation got a slot. */
  started(key: string | null): void {
    const swarm = key ? this.swarms.get(key) : undefined;
    if (swarm) swarm.running += 1;
  }

  /** The generation is over (any outcome). */
  finish(key: string | null, usage: { promptTokens: number; outputTokens: number }, wasRunning: boolean): void {
    const swarm = key ? this.swarms.get(key) : undefined;
    if (!swarm) return;
    const now = nowS();
    swarm.active = Math.max(0, swarm.active - 1);
    if (wasRunning) swarm.running = Math.max(0, swarm.running - 1);
    swarm.promptTokens += usage.promptTokens;
    swarm.outputTokens += usage.outputTokens;
    swarm.recent.push([now, usage.outputTokens]);
    swarm.lastSeen = now;
  }

  /** Sessions the live swarms of a model want at once, and the GPUs they may use. */
  demand(model: string): SwarmDemand | undefined {
    const sessions = this.sessionsWanted(model);
    if (sessions === 0) return undefined;
    return { sessions, gpus: this.settings().gpus };
  }

  private sessionsWanted(model: string): number {
    let sum = 0;
    for (const swarm of this.swarms.values()) if (swarm.model === model && this.live(swarm)) sum += swarm.size;
    return sum;
  }

  private live(swarm: Swarm, now = nowS()): boolean {
    return swarm.active > 0 || now - swarm.lastSeen < this.settings().idle_s;
  }

  /** Forget swarms that went quiet, and tell the pool. */
  sweep(now = nowS()): void {
    const changed = new Set<string>();
    for (const [key, swarm] of this.swarms) {
      swarm.recent = swarm.recent.filter(([time]) => now - time <= 60);
      if (!this.live(swarm, now)) {
        this.swarms.delete(key);
        changed.add(swarm.model);
      }
    }
    for (const model of changed) this.emit('change', model);
    if (this.swarms.size === 0 && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private arm(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.sweep(), 5000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Active swarms; `subject` limits the list to one caller's. */
  list(filter?: { subject?: string }, replicaCapacity?: (model: string) => number): SwarmStatus[] {
    const now = nowS();
    const out: SwarmStatus[] = [];
    for (const swarm of this.swarms.values()) {
      if (filter?.subject && swarm.subject !== filter.subject) continue;
      if (!this.live(swarm, now)) continue;
      const recent = swarm.recent.filter(([time]) => now - time <= 60);
      const window = Math.max(1, Math.min(60, now - swarm.startedAt));
      const perReplica = Math.max(1, replicaCapacity?.(swarm.model) ?? 4);
      const view = this.capacityProvider?.(swarm.model, this.settings().gpus) ?? null;
      out.push({
        id: swarm.key,
        swarm: swarm.swarm,
        model: swarm.model,
        key_id: swarm.keyId,
        user_id: swarm.userId,
        size: swarm.size,
        requested_size: swarm.requestedSize,
        active: swarm.active,
        running: swarm.running,
        requests: swarm.requests,
        prompt_tokens: swarm.promptTokens,
        output_tokens: swarm.outputTokens,
        tokens_per_s: Math.round((recent.reduce((sum, [, tokens]) => sum + tokens, 0) / window) * 10) / 10,
        replicas_wanted: Math.ceil(swarm.size / perReplica),
        gpus: view?.residentGpus ?? [],
        started_at: swarm.startedAt,
        last_seen: swarm.lastSeen,
      });
    }
    return out.sort((a, b) => a.started_at - b.started_at);
  }
}
