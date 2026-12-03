import { z } from 'zod';
import type { PoolSnapshot } from './contracts.js';
import { isValidTimeZone, parseHhmm, zonedParts, MINUTE_MS } from './schedules-time.js';

/**
 * Pool scenes (docs/OPERATIONS.md, "Pool scenes"): named presets of which models the GPU pool keeps loaded and which
 * GPUs they prefer ("Music session", "Agent day"). An admin applies one by hand from Settings > GPU pool, or it applies
 * itself on a weekly timetable. Applying never interrupts work: models the scene does not want are unloaded only once
 * they are idle; busy ones are queued and unloaded when their jobs finish. Routes `/api/pool/scenes*`, admin only.
 */

export const POOL_SCENE_ROUTES = {
  list: '/api/pool/scenes',
  scene: '/api/pool/scenes/:id',
  apply: '/api/pool/scenes/:id/apply',
  preview: '/api/pool/scenes/:id/preview',
  /** DELETE: forget the unloads a scene queued for busy models. */
  pending: '/api/pool/scenes/pending',
} as const;

/** Icons a scene can show (lucide names in the web and desktop apps). */
export const POOL_SCENE_ICONS = ['layers', 'music', 'bot', 'image', 'video', 'mic', 'box', 'moon', 'sun', 'sparkles', 'gamepad', 'briefcase', 'brain', 'zap'] as const;
export type PoolSceneIcon = (typeof POOL_SCENE_ICONS)[number];

/** A scene id: lowercase letters, digits and dashes (it is part of URLs). */
export const POOL_SCENE_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const POOL_SCENE_MAX = 50;

const hhmm = z.string().refine((value) => parseHhmm(value) !== null, 'use HH:MM (24-hour)');
const modelId = z.string().min(1).max(200);

export const PoolSceneTimetableSchema = z.object({
  enabled: z.boolean().default(true),
  /** Local time the scene is applied (HH:MM, 24-hour). */
  start: hhmm,
  /** Local time the pool goes back to how it was before the scene started. Null: the scene stays until something else is applied. */
  end: hhmm.nullable().default(null),
  /** Days the scene starts on, 0 = Sunday. An end earlier than the start is the next morning. */
  days: z.array(z.number().int().min(0).max(6)).min(1).max(7).default([0, 1, 2, 3, 4, 5, 6]),
  /** IANA time zone of `start` and `end`. Null: the server's own. */
  timezone: z.string().refine(isValidTimeZone, 'unknown time zone').nullable().default(null),
});
export type PoolSceneTimetable = z.infer<typeof PoolSceneTimetableSchema>;

/** What an admin sends to create or replace a scene. */
export const PoolSceneInputSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    description: z.string().max(300).default(''),
    icon: z.enum(POOL_SCENE_ICONS).default('layers'),
    /** Models to load and keep loaded (pinned) while the scene is in force. */
    keep_loaded: z.array(modelId).max(64).default([]),
    /** Preferred (home) GPUs per model, in order. Written to the model's placement when the scene is applied. */
    prefer_gpus: z.record(modelId, z.array(z.number().int().min(0).max(63)).min(1).max(8)).default({}),
    /**
     * Release every other model: unpin it, and unload it once idle. Models with a minimum replica count (always-on
     * services) are left alone. Off: the scene only adds pins and preferences.
     */
    release_others: z.boolean().default(true),
    timetable: PoolSceneTimetableSchema.nullable().default(null),
  })
  .strict();
export type PoolSceneInput = z.input<typeof PoolSceneInputSchema>;
export type PoolSceneFields = z.infer<typeof PoolSceneInputSchema>;

export interface PoolScene extends PoolSceneFields {
  id: string;
  created_at: number;
  updated_at: number;
  last_applied_at: number | null;
}

/** One step of applying a scene, per model. */
export interface PoolSceneStep {
  model: string;
  /**
   * `pin`: loaded and kept loaded. `release`: no longer kept loaded. `unload`: idle, unloaded now. `queue`: busy (or
   * loading, or jobs waiting), unloaded once idle. `prefer`: home GPUs changed. `keep`: left alone (why in `reason`).
   * `skip`: not possible (why in `reason`).
   */
  action: 'pin' | 'release' | 'unload' | 'queue' | 'prefer' | 'keep' | 'skip';
  reason?: string;
  gpus?: number[];
  from_gpus?: number[];
}

export interface PoolScenePlan {
  scene: string;
  steps: PoolSceneStep[];
}

export interface PoolSceneApplyResult extends PoolScenePlan {
  applied_at: number;
  source: 'manual' | 'timetable' | 'restore';
}

/** A model whose unload a scene queued until it is idle. */
export interface PoolScenePending {
  model: string;
  scene: string;
  since: number;
}

export interface PoolSceneActive {
  scene: string;
  name: string;
  applied_at: number;
  source: 'manual' | 'timetable' | 'restore';
  by: string | null;
}

/** `GET /api/pool/scenes`. */
export interface PoolScenesStatus {
  scenes: PoolScene[];
  active: PoolSceneActive | null;
  pending: PoolScenePending[];
  /** The next timetable changes, soonest first (epoch ms). `end` puts back the pool as it was before the scene. */
  upcoming: { scene: string; name: string; at: number; edge: 'start' | 'end' }[];
  /** While a timetabled scene with an end is in force: what the end puts back. */
  restore: { scene: string; keep_loaded: string[]; until: number | null } | null;
  zone: string;
}

/* ------------------------------------------------------------------ planning ------------------------------------------------------------------ */

/** A scene as applied: the stored fields, or the "put it back" scene a timetable end builds (home may be empty). */
export interface PoolSceneLike {
  id: string;
  name: string;
  keep_loaded: string[];
  prefer_gpus: Record<string, number[]>;
  release_others: boolean;
}

const same = (a: number[], b: number[]): boolean => a.length === b.length && a.every((value, index) => value === b[index]);

/** Busy for the purpose of a scene: running work, jobs waiting for it, or a replica still loading. */
export function modelBusy(snapshot: PoolSnapshot, model: string): string | null {
  const replicas = snapshot.replicas.filter((replica) => replica.model === model);
  const running = replicas.reduce((sum, replica) => sum + replica.busy, 0);
  if (running > 0) return `${running} running ${running === 1 ? 'job' : 'jobs'}`;
  const waiting = [...snapshot.queues, ...snapshot.llm_queues].filter((queue) => queue.model === model).reduce((sum, queue) => sum + queue.waiting, 0);
  if (waiting > 0) return `${waiting} waiting ${waiting === 1 ? 'job' : 'jobs'}`;
  if (replicas.some((replica) => replica.state === 'loading')) return 'still loading';
  return null;
}

/** What applying `scene` would do now. Pure: reads the snapshot, changes nothing. */
export function planScene(scene: PoolSceneLike, snapshot: PoolSnapshot): PoolScenePlan {
  const steps: PoolSceneStep[] = [];
  const models = new Map((snapshot.models ?? []).map((model) => [model.id, model]));
  const gpus = new Set(snapshot.gpus.map((gpu) => gpu.index));
  const keep = new Set(scene.keep_loaded);
  for (const id of scene.keep_loaded) {
    const model = models.get(id);
    if (!model) steps.push({ model: id, action: 'skip', reason: 'the pool has no model by this name now' });
    else if (model.external) steps.push({ model: id, action: 'skip', reason: 'an external reservation: Moon-Pie never starts or stops it' });
    else if (!model.pinned) steps.push({ model: id, action: 'pin' });
    else steps.push({ model: id, action: 'keep', reason: 'already kept loaded' });
  }
  for (const [id, want] of Object.entries(scene.prefer_gpus)) {
    const model = models.get(id);
    if (!model) steps.push({ model: id, action: 'skip', reason: 'the pool has no model by this name now', gpus: want });
    else if (model.external) steps.push({ model: id, action: 'skip', reason: 'an external reservation has a fixed GPU', gpus: want });
    else if (gpus.size > 0 && want.some((gpu) => !gpus.has(gpu))) steps.push({ model: id, action: 'skip', reason: `GPU ${want.filter((gpu) => !gpus.has(gpu)).join(', ')} does not exist here`, gpus: want });
    else if (!same(model.home, want)) steps.push({ model: id, action: 'prefer', gpus: want, from_gpus: model.home });
  }
  // A kept exclusive model (one replica over a GPU group) takes those GPUs from always-on models once they are idle.
  const exclusive = scene.keep_loaded.map((id) => models.get(id)).filter((model): model is NonNullable<typeof model> => Boolean(model?.exclusive));
  const takenBy = (gpus: number[]): string | null => exclusive.find((model) => model.home.some((gpu) => gpus.includes(gpu)))?.id ?? null;
  if (scene.release_others) {
    for (const model of models.values()) {
      if (keep.has(model.id) || model.external) continue;
      const replicas = snapshot.replicas.filter((replica) => replica.model === model.id && replica.state !== 'unloading' && replica.state !== 'failed');
      const loaded = replicas.length > 0;
      if (model.pinned) steps.push({ model: model.id, action: 'release' });
      if (!loaded) continue;
      if (model.min_replicas > 0) {
        const taker = takenBy(replicas.flatMap((replica) => replica.gpus));
        steps.push({ model: model.id, action: 'keep', reason: taker ? `always on: it gives its GPU to ${taker} once idle, and comes back when ${taker} is released` : 'always on (it has a minimum replica count)' });
        continue;
      }
      const busy = modelBusy(snapshot, model.id);
      steps.push(busy ? { model: model.id, action: 'queue', reason: `${busy}: unloaded once idle` } : { model: model.id, action: 'unload' });
    }
  }
  return { scene: scene.id, steps };
}

/* ------------------------------------------------------------------ timetable ------------------------------------------------------------------ */

/** Whether the minute starting at `minuteMs` is a start or end edge of the timetable. */
export function timetableEdgeAt(tt: PoolSceneTimetable, minuteMs: number, defaultZone: string): 'start' | 'end' | null {
  if (!tt.enabled) return null;
  const start = parseHhmm(tt.start);
  if (start === null) return null;
  const end = tt.end === null ? null : parseHhmm(tt.end);
  const p = zonedParts(minuteMs, tt.timezone ?? defaultZone);
  const minute = p.hour * 60 + p.minute;
  const days = new Set(tt.days);
  if (minute === start && days.has(p.weekday)) return 'start';
  if (end !== null && end !== start && minute === end) {
    // An end earlier than the start belongs to the window that started the day before.
    const startDay = end < start ? (p.weekday + 6) % 7 : p.weekday;
    if (days.has(startDay)) return 'end';
  }
  return null;
}

/**
 * Timetable edges in `(fromMs, toMs]`, to the minute, oldest first. Looks back at most a day (a server that was
 * asleep for longer does not replay old edges).
 */
export function timetableEdges(tt: PoolSceneTimetable, fromMs: number, toMs: number, defaultZone: string): { at: number; edge: 'start' | 'end' }[] {
  const out: { at: number; edge: 'start' | 'end' }[] = [];
  if (!tt.enabled || toMs <= fromMs) return out;
  const first = Math.max(Math.floor(fromMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS, toMs - 24 * 60 * MINUTE_MS);
  for (let t = first; t <= toMs; t += MINUTE_MS) {
    const edge = timetableEdgeAt(tt, t, defaultZone);
    if (edge) out.push({ at: t, edge });
  }
  return out;
}

/** The next edge after `nowMs`, within 8 days; null if none. */
export function nextTimetableEdge(tt: PoolSceneTimetable, nowMs: number, defaultZone: string): { at: number; edge: 'start' | 'end' } | null {
  if (!tt.enabled) return null;
  let t = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  for (let i = 0; i < 8 * 24 * 60; i += 1, t += MINUTE_MS) {
    const edge = timetableEdgeAt(tt, t, defaultZone);
    if (edge) return { at: t, edge };
  }
  return null;
}

/** "Mon-Fri 09:00-18:00", "Every day at 22:00". */
export function describeTimetable(tt: PoolSceneTimetable): string {
  const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const days = [...new Set(tt.days)].sort((a, b) => a - b);
  let dayText: string;
  if (days.length === 7) dayText = 'Every day';
  else if (days.join() === '1,2,3,4,5') dayText = 'Weekdays';
  else if (days.join() === '0,6') dayText = 'Weekends';
  else dayText = days.map((d) => names[d]).join(', ');
  const time = tt.end ? `${tt.start}-${tt.end}` : `at ${tt.start}`;
  return `${dayText} ${time}${tt.enabled ? '' : ' (off)'}`;
}
