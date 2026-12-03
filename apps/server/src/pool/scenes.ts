/**
 * Pool scenes (docs/OPERATIONS.md, "Pool scenes"): named presets of which models the pool keeps loaded and which GPUs
 * they prefer, applied by hand or on a weekly timetable. Stored in the `settings` table (not config.json), applied
 * through the scheduler's own controls (pin, unpin, unload once idle, placement), so the live pool sees every change.
 *
 * The rule that matters: applying a scene never interrupts work. A model the scene releases is unpinned at once, but
 * unloaded only when it is idle (no running job, nothing waiting, not loading). Busy ones are queued here and unloaded
 * the moment they go idle, unless something pins them again first.
 */
import {
  POOL_SCENE_ID,
  POOL_SCENE_MAX,
  modelBusy,
  nextTimetableEdge,
  planScene,
  systemTimeZone,
  timetableEdges,
  type PoolScene,
  type PoolSceneActive,
  type PoolSceneApplyResult,
  type PoolSceneFields,
  type PoolScenePending,
  type PoolScenePlan,
  type PoolScenesStatus,
  type PoolSceneLike,
  type PoolSnapshot,
} from '@moonpie/shared';
import type { Database } from '../db/database.js';
import { readSetting, writeSetting } from '../monitor/lifetime.js';

export { modelBusy, planScene };

const SCENES_KEY = 'pool.scenes';
const STATE_KEY = 'pool.scenes.state';

/** What the scenes need from the pool. `PoolScheduler` plus a placement writer in production; a fake in tests. */
export interface ScenePool {
  snapshot(): PoolSnapshot;
  pin(id: string): void;
  unpin(id: string): void;
  /** Unpin and unload the model's replicas once idle (the scheduler waits for running jobs; it never kills them). */
  unloadModel(id: string, cause: string): string[];
  /** Set the model's home GPUs (its placement), as `PATCH /api/pool/models/{id}` does. */
  setHome(id: string, gpus: number[]): void;
}

interface Restore {
  scene: string;
  keep_loaded: string[];
  homes: Record<string, number[]>;
}

interface SceneState {
  active: PoolSceneActive | null;
  pending: PoolScenePending[];
  restore: Restore | null;
  /** Last timetable check (epoch ms): edges after it are applied after a restart. */
  checked_at: number | null;
}

const EMPTY_STATE: SceneState = { active: null, pending: [], restore: null, checked_at: null };

export interface SceneServiceOptions {
  now?: () => number;
  /** Time zone of timetables that name none. */
  zone?: string;
  /** Milliseconds between checks of the timetable and the queued unloads; 0: no timer (tests call `tick`). */
  tickMs?: number;
  log?: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
}

export class SceneError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    readonly code: 'invalid_request' | 'not_found' | 'conflict',
    message: string,
  ) {
    super(message);
  }
}

export class SceneService {
  private readonly now: () => number;
  readonly zone: string;
  private readonly tickMs: number;
  private timer: NodeJS.Timeout | null = null;
  private state: SceneState;

  constructor(
    private readonly db: Database,
    private readonly pool: ScenePool,
    private readonly options: SceneServiceOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.zone = options.zone ?? systemTimeZone();
    this.tickMs = options.tickMs ?? 15_000;
    this.state = { ...EMPTY_STATE, ...(readSetting<SceneState>(db, STATE_KEY) ?? {}) };
  }

  start(): void {
    if (this.tickMs > 0 && !this.timer) {
      this.timer = setInterval(() => this.tick(), this.tickMs);
      this.timer.unref();
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ---- storage ------------------------------------------------------------------------------------------------

  list(): PoolScene[] {
    return readSetting<PoolScene[]>(this.db, SCENES_KEY) ?? [];
  }

  get(id: string): PoolScene {
    const scene = this.list().find((entry) => entry.id === id);
    if (!scene) throw new SceneError(404, 'not_found', `there is no scene ${id}`);
    return scene;
  }

  private save(scenes: PoolScene[]): void {
    writeSetting(this.db, SCENES_KEY, scenes, Math.floor(this.now() / 1000));
  }

  private saveState(): void {
    writeSetting(this.db, STATE_KEY, this.state, Math.floor(this.now() / 1000));
  }

  /** Refuse models the pool does not know and GPUs it does not have (checked on save; apply skips what changed since). */
  private validate(fields: PoolSceneFields): void {
    const snapshot = this.pool.snapshot();
    const models = new Map((snapshot.models ?? []).map((model) => [model.id, model]));
    const gpus = new Set(snapshot.gpus.map((gpu) => gpu.index));
    for (const id of [...fields.keep_loaded, ...Object.keys(fields.prefer_gpus)]) {
      const model = models.get(id);
      if (!model) throw new SceneError(400, 'invalid_request', `the pool has no model named ${id}`);
      if (model.external) throw new SceneError(400, 'invalid_request', `${id} is an external reservation: Moon-Pie never starts or stops it`);
    }
    for (const [id, want] of Object.entries(fields.prefer_gpus)) {
      const missing = gpus.size > 0 ? want.filter((gpu) => !gpus.has(gpu)) : [];
      if (missing.length) throw new SceneError(400, 'invalid_request', `prefer_gpus.${id}: there is no GPU ${missing.join(', ')}`);
      if (new Set(want).size !== want.length) throw new SceneError(400, 'invalid_request', `prefer_gpus.${id}: a GPU is listed twice`);
    }
  }

  private slug(name: string, taken: Set<string>): string {
    const base = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'scene';
    let id = base === 'pending' ? 'pending-scene' : base;
    for (let n = 2; taken.has(id); n += 1) id = `${base}-${n}`;
    return id;
  }

  create(fields: PoolSceneFields): PoolScene {
    const scenes = this.list();
    if (scenes.length >= POOL_SCENE_MAX) throw new SceneError(409, 'conflict', `at most ${POOL_SCENE_MAX} scenes; delete one first`);
    this.validate(fields);
    const now = Math.floor(this.now() / 1000);
    const scene: PoolScene = { ...fields, keep_loaded: [...new Set(fields.keep_loaded)], id: this.slug(fields.name, new Set(scenes.map((entry) => entry.id))), created_at: now, updated_at: now, last_applied_at: null };
    this.save([...scenes, scene]);
    return scene;
  }

  update(id: string, fields: PoolSceneFields): PoolScene {
    const old = this.get(id);
    this.validate(fields);
    const scene: PoolScene = { ...old, ...fields, keep_loaded: [...new Set(fields.keep_loaded)], id, updated_at: Math.floor(this.now() / 1000) };
    this.save(this.list().map((entry) => (entry.id === id ? scene : entry)));
    return scene;
  }

  remove(id: string): void {
    this.get(id);
    this.save(this.list().filter((entry) => entry.id !== id));
    let changed = false;
    if (this.state.restore?.scene === id) {
      this.state.restore = null;
      changed = true;
    }
    if (this.state.pending.some((entry) => entry.scene === id)) {
      this.state.pending = this.state.pending.filter((entry) => entry.scene !== id);
      changed = true;
    }
    if (changed) this.saveState();
  }

  // ---- applying -----------------------------------------------------------------------------------------------

  preview(id: string): PoolScenePlan {
    return planScene(this.get(id), this.pool.snapshot());
  }

  apply(id: string, by: string | null, source: 'manual' | 'timetable' = 'manual'): PoolSceneApplyResult {
    const scene = this.get(id);
    if (source === 'manual') this.state.restore = null; // a hand-applied scene takes over from a timetable
    const result = this.run(scene, source);
    this.state.active = { scene: scene.id, name: scene.name, applied_at: result.applied_at, source, by };
    this.save(this.list().map((entry) => (entry.id === id ? { ...entry, last_applied_at: result.applied_at } : entry)));
    this.saveState();
    return result;
  }

  /** Forget every queued unload (the models stay loaded until the scheduler decides otherwise). */
  clearPending(): number {
    const count = this.state.pending.length;
    this.state.pending = [];
    this.saveState();
    return count;
  }

  private run(scene: PoolSceneLike, source: PoolSceneApplyResult['source']): PoolSceneApplyResult {
    const plan = planScene(scene, this.pool.snapshot());
    const now = Math.floor(this.now() / 1000);
    const cause = `scene ${scene.name}`;
    // A model this scene keeps is no longer waiting to be unloaded by an earlier scene.
    const keep = new Set(scene.keep_loaded);
    this.state.pending = this.state.pending.filter((entry) => !keep.has(entry.model));
    for (const step of plan.steps) {
      try {
        if (step.action === 'prefer' && step.gpus) this.pool.setHome(step.model, step.gpus);
      } catch (error) {
        step.action = 'skip';
        step.reason = `placement refused: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    for (const step of plan.steps) {
      if (step.action === 'pin') this.pool.pin(step.model);
      else if (step.action === 'release') this.pool.unpin(step.model);
      else if (step.action === 'unload') this.pool.unloadModel(step.model, cause);
      else if (step.action === 'queue' && !this.state.pending.some((entry) => entry.model === step.model)) this.state.pending.push({ model: step.model, scene: scene.id, since: now });
      else if (step.action === 'queue') this.state.pending = this.state.pending.map((entry) => (entry.model === step.model ? { ...entry, scene: scene.id } : entry));
    }
    this.options.log?.info({ scene: scene.id, source, steps: plan.steps.length }, `pool scene ${scene.name} applied`);
    return { ...plan, applied_at: now, source };
  }

  /** Unload queued models that went idle; drop the ones that were pinned again or are gone. */
  drainPending(): string[] {
    if (this.state.pending.length === 0) return [];
    const snapshot = this.pool.snapshot();
    const models = new Map((snapshot.models ?? []).map((model) => [model.id, model]));
    const unloaded: string[] = [];
    const left: PoolScenePending[] = [];
    for (const entry of this.state.pending) {
      const model = models.get(entry.model);
      if (!model || model.pinned) continue;
      const loaded = snapshot.replicas.some((replica) => replica.model === entry.model && replica.state !== 'unloading' && replica.state !== 'failed');
      if (!loaded) continue;
      if (modelBusy(snapshot, entry.model)) {
        left.push(entry);
        continue;
      }
      const name = this.list().find((scene) => scene.id === entry.scene)?.name ?? entry.scene;
      this.pool.unloadModel(entry.model, `scene ${name} (after its jobs finished)`);
      unloaded.push(entry.model);
    }
    if (left.length !== this.state.pending.length) {
      this.state.pending = left;
      this.saveState();
    }
    return unloaded;
  }

  /** Apply timetable edges that passed since the last check, then unload queued models that went idle. */
  tick(): void {
    const nowMs = this.now();
    // After a restart, edges up to an hour old are still applied; older ones are history.
    const from = Math.max(this.state.checked_at ?? nowMs, nowMs - 3_600_000);
    const edges: { at: number; edge: 'start' | 'end'; scene: PoolScene }[] = [];
    for (const scene of this.list()) {
      if (!scene.timetable) continue;
      for (const edge of timetableEdges(scene.timetable, from, nowMs, this.zone)) edges.push({ ...edge, scene });
    }
    // Oldest first; at the same minute an end goes before a start, so back-to-back scenes hand over cleanly.
    edges.sort((a, b) => a.at - b.at || (a.edge === b.edge ? a.scene.id.localeCompare(b.scene.id) : a.edge === 'end' ? -1 : 1));
    for (const edge of edges) {
      try {
        if (edge.edge === 'start') this.startTimetabled(edge.scene);
        else this.endTimetabled(edge.scene);
      } catch (error) {
        this.options.log?.warn({ scene: edge.scene.id, error: error instanceof Error ? error.message : String(error) }, 'pool scene timetable step failed');
      }
    }
    this.state.checked_at = nowMs;
    this.saveState();
    this.drainPending();
  }

  private startTimetabled(scene: PoolScene): void {
    const snapshot = this.pool.snapshot();
    if (scene.timetable?.end) {
      // Remember how the pool was, so the end can put it back.
      const homes: Record<string, number[]> = {};
      for (const id of Object.keys(scene.prefer_gpus)) {
        const model = snapshot.models?.find((entry) => entry.id === id);
        if (model) homes[id] = model.home;
      }
      const pinned = (snapshot.models ?? []).filter((model) => model.pinned).map((model) => model.id);
      // A scene that follows another timetabled one keeps the first "before" picture.
      this.state.restore = this.state.restore && this.state.active?.source === 'timetable' ? { ...this.state.restore, scene: scene.id, homes: { ...homes, ...this.state.restore.homes } } : { scene: scene.id, keep_loaded: pinned, homes };
    } else {
      this.state.restore = null;
    }
    this.apply(scene.id, 'timetable', 'timetable');
  }

  private endTimetabled(scene: PoolScene): void {
    const restore = this.state.restore;
    // Only the scene that is still in force puts things back; a scene applied since then owns the pool now.
    if (!restore || restore.scene !== scene.id || this.state.active?.scene !== scene.id) return;
    this.state.restore = null;
    const result = this.run({ id: scene.id, name: `${scene.name} ended`, keep_loaded: restore.keep_loaded, prefer_gpus: restore.homes, release_others: true }, 'restore');
    this.state.active = { scene: scene.id, name: `Before ${scene.name}`, applied_at: result.applied_at, source: 'restore', by: 'timetable' };
    this.saveState();
  }

  status(): PoolScenesStatus {
    const nowMs = this.now();
    const scenes = this.list();
    const upcoming: PoolScenesStatus['upcoming'] = [];
    for (const scene of scenes) {
      if (!scene.timetable) continue;
      const next = nextTimetableEdge(scene.timetable, nowMs, this.zone);
      if (next) upcoming.push({ scene: scene.id, name: scene.name, ...next });
    }
    upcoming.sort((a, b) => a.at - b.at);
    const restore = this.state.restore;
    const restoreScene = restore ? scenes.find((scene) => scene.id === restore.scene) : undefined;
    const until = restoreScene?.timetable ? (upcoming.find((entry) => entry.scene === restoreScene.id && entry.edge === 'end')?.at ?? null) : null;
    return {
      scenes,
      active: this.state.active,
      pending: this.state.pending,
      upcoming: upcoming.slice(0, 10),
      restore: restore ? { scene: restore.scene, keep_loaded: restore.keep_loaded, until } : null,
      zone: this.zone,
    };
  }
}

export function isSceneId(id: string): boolean {
  return POOL_SCENE_ID.test(id) && id !== 'pending';
}
