import { describe, expect, it } from 'vitest';
import {
  PoolSceneInputSchema,
  describeTimetable,
  nextTimetableEdge,
  timetableEdges,
  type PoolModelStatus,
  type PoolReplica,
  type PoolSceneInput,
  type PoolSnapshot,
} from '@moonpie/shared';
import { Database } from '../../src/db/database.js';
import { SceneService, modelBusy, planScene, type ScenePool } from '../../src/pool/scenes.js';

/** Monday 2026-11-30 08:00 UTC. */
const MONDAY_8 = Date.UTC(2026, 10, 30, 8, 0);
const MIN = 60_000;

function status(id: string, over: Partial<PoolModelStatus> = {}): PoolModelStatus {
  return {
    id, kind: id.startsWith('llm') ? 'llm' : 'image', home: [0], eligible: [0, 1], vram_mb: 1000, vram_mb_by_gpu: {}, host_ram_mb: 0, gpus_per_replica: 1,
    min_replicas: 0, max_replicas: 1, idle_ttl_s: 0, priority: 50, capacity: 1, pinned: false, healthy: true, failures: 0, reason: null, retry_at: null, ...over,
  } as PoolModelStatus;
}

function replica(model: string, over: Partial<PoolReplica> = {}): PoolReplica {
  return { id: `${model}@gpu0`, model, kind: 'image', gpus: [0], state: 'ready', borrowed: false, capacity: 1, busy: 0, loaded_at: 1, last_used_at: 1, ...over };
}

/** A pool that records what it was asked to do and changes its snapshot like the scheduler would. */
class FakePool implements ScenePool {
  calls: string[] = [];
  models: PoolModelStatus[];
  replicas: PoolReplica[] = [];
  queues: PoolSnapshot['queues'] = [];
  constructor(models: PoolModelStatus[]) {
    this.models = models;
  }
  snapshot(): PoolSnapshot {
    return {
      time: 0, gpus: [0, 1, 2, 3].map((index) => ({ index, name: `GPU ${index}`, vram_total_mb: 32000, vram_used_mb: 0, vram_reserved_mb: 0, draining: false, residents: [] })),
      replicas: this.replicas, llm_replicas: [], queues: this.queues, llm_queues: [], leases: [], models: this.models.map((model) => ({ ...model })),
    } as PoolSnapshot;
  }
  pin(id: string): void {
    this.calls.push(`pin ${id}`);
    this.models = this.models.map((model) => (model.id === id ? { ...model, pinned: true } : model));
  }
  unpin(id: string): void {
    this.calls.push(`unpin ${id}`);
    this.models = this.models.map((model) => (model.id === id ? { ...model, pinned: false } : model));
  }
  unloadModel(id: string): string[] {
    this.calls.push(`unload ${id}`);
    const ids = this.replicas.filter((entry) => entry.model === id).map((entry) => entry.id);
    this.replicas = this.replicas.filter((entry) => entry.model !== id);
    return ids;
  }
  setHome(id: string, gpus: number[]): void {
    this.calls.push(`home ${id} ${gpus.join(',')}`);
    this.models = this.models.map((model) => (model.id === id ? { ...model, home: gpus } : model));
  }
}

const input = (fields: PoolSceneInput) => PoolSceneInputSchema.parse(fields);

function setup(models = [status('llm'), status('music'), status('image'), status('voice'), status('openjev', { min_replicas: 1 }), status('ext', { external: true })]) {
  const db = new Database(':memory:');
  db.migrate();
  const pool = new FakePool(models);
  let now = MONDAY_8;
  const service = new SceneService(db, pool, { now: () => now, zone: 'UTC', tickMs: 0 });
  return { db, pool, service, setNow: (ms: number) => (now = ms), now: () => now };
}

describe('planScene', () => {
  it('pins what the scene keeps, releases and unloads idle others, queues busy ones, leaves always-on services alone', () => {
    const { pool } = setup();
    pool.models = pool.models.map((model) => (model.id === 'image' ? { ...model, pinned: true } : model));
    pool.replicas = [replica('image'), replica('voice', { busy: 1 }), replica('openjev'), replica('llm')];
    pool.queues = [{ model: 'llm', waiting: 0, running: 0, oldest_wait_s: 0 }];
    const plan = planScene({ id: 'music', name: 'Music', keep_loaded: ['music', 'llm'], prefer_gpus: { music: [2] }, release_others: true }, pool.snapshot());
    expect(plan.steps).toEqual([
      { model: 'music', action: 'pin' },
      { model: 'llm', action: 'pin' },
      { model: 'music', action: 'prefer', gpus: [2], from_gpus: [0] },
      { model: 'image', action: 'release' },
      { model: 'image', action: 'unload' },
      { model: 'voice', action: 'queue', reason: '1 running job: unloaded once idle' },
      { model: 'openjev', action: 'keep', reason: 'always on (it has a minimum replica count)' },
    ]);
  });

  it('a kept exclusive model (one replica over a GPU group) says which always-on models give it their GPU', () => {
    const { pool } = setup([status('llm', { min_replicas: 1 }), status('ds', { home: [0, 1, 2, 3], gpus_per_replica: 2, exclusive: true }), status('openjev', { min_replicas: 1 })]);
    pool.replicas = [replica('llm'), replica('openjev', { id: 'openjev@gpu3', gpus: [3] })];
    const plan = planScene({ id: 'deepseek', name: 'DeepSeek mode', keep_loaded: ['ds'], prefer_gpus: {}, release_others: true }, pool.snapshot());
    expect(plan.steps).toEqual([
      { model: 'ds', action: 'pin' },
      { model: 'llm', action: 'keep', reason: 'always on: it gives its GPU to ds once idle, and comes back when ds is released' },
      { model: 'openjev', action: 'keep', reason: 'always on: it gives its GPU to ds once idle, and comes back when ds is released' },
    ]);
  });

  it('counts waiting jobs and loading replicas as busy', () => {
    const { pool } = setup();
    pool.queues = [{ model: 'image', waiting: 2, running: 0, oldest_wait_s: 3 }];
    pool.replicas = [replica('image'), replica('voice', { state: 'loading' })];
    const snap = pool.snapshot();
    expect(modelBusy(snap, 'image')).toBe('2 waiting jobs');
    expect(modelBusy(snap, 'voice')).toBe('still loading');
    expect(modelBusy(snap, 'music')).toBeNull();
  });

  it('skips models and GPUs that are gone, and changes nothing with release_others off', () => {
    const { pool } = setup();
    pool.replicas = [replica('image')];
    const plan = planScene({ id: 's', name: 'S', keep_loaded: ['gone', 'ext'], prefer_gpus: { music: [9], image: [0] }, release_others: false }, pool.snapshot());
    expect(plan.steps.map((step) => `${step.action} ${step.model}`)).toEqual(['skip gone', 'skip ext', 'skip music']);
  });
});

describe('SceneService', () => {
  it('stores scenes with unique ids and refuses unknown models, external reservations and missing GPUs', () => {
    const { service } = setup();
    const a = service.create(input({ name: 'Music session', keep_loaded: ['music', 'music'] }));
    const b = service.create(input({ name: 'Music session' }));
    expect([a.id, b.id]).toEqual(['music-session', 'music-session-2']);
    expect(a.keep_loaded).toEqual(['music']);
    expect(() => service.create(input({ name: 'x', keep_loaded: ['nope'] }))).toThrow(/no model named nope/);
    expect(() => service.create(input({ name: 'x', keep_loaded: ['ext'] }))).toThrow(/external/);
    expect(() => service.create(input({ name: 'x', prefer_gpus: { music: [7] } }))).toThrow(/no GPU 7/);
    expect(() => service.create(input({ name: 'x', prefer_gpus: { music: [1, 1] } }))).toThrow(/twice/);
    expect(service.create(input({ name: 'Pending' })).id).toBe('pending-scene');
    service.remove(b.id);
    expect(service.list().map((scene) => scene.id)).toEqual(['music-session', 'pending-scene']);
    expect(() => service.get('music-session-2')).toThrow(/no scene/);
  });

  it('applies a scene without touching busy models, then unloads them once idle', () => {
    const { pool, service } = setup();
    pool.replicas = [replica('image'), replica('voice', { busy: 1 })];
    const scene = service.create(input({ name: 'Music', keep_loaded: ['music'], prefer_gpus: { music: [3, 2] } }));
    const result = service.apply(scene.id, 'user:1');
    expect(result.source).toBe('manual');
    expect(pool.calls).toEqual(['home music 3,2', 'pin music', 'unload image']);
    expect(service.status().pending).toEqual([{ model: 'voice', scene: 'music', since: MONDAY_8 / 1000 }]);
    expect(service.status().active).toMatchObject({ scene: 'music', source: 'manual', by: 'user:1' });
    expect(service.get('music').last_applied_at).toBe(MONDAY_8 / 1000);
    // Still busy: nothing happens.
    expect(service.drainPending()).toEqual([]);
    pool.replicas = [replica('voice', { busy: 0 })];
    expect(service.drainPending()).toEqual(['voice']);
    expect(pool.calls.at(-1)).toBe('unload voice');
    expect(service.status().pending).toEqual([]);
  });

  it('drops a queued unload when the model is pinned again or kept by a later scene', () => {
    const { pool, service } = setup();
    pool.replicas = [replica('voice', { busy: 1 }), replica('image', { busy: 1 })];
    service.create(input({ name: 'Music', keep_loaded: ['music'] }));
    service.create(input({ name: 'Voices', keep_loaded: ['voice'], release_others: false }));
    service.apply('music', null);
    expect(service.status().pending.map((entry) => entry.model)).toEqual(['image', 'voice']);
    service.apply('voices', null);
    expect(service.status().pending.map((entry) => entry.model)).toEqual(['image']);
    pool.pin('image');
    pool.replicas = [replica('voice'), replica('image')];
    expect(service.drainPending()).toEqual([]);
    expect(service.status().pending).toEqual([]);
    expect(pool.calls).not.toContain('unload image');
  });

  it('clears the queue on request', () => {
    const { pool, service } = setup();
    pool.replicas = [replica('voice', { busy: 1 })];
    service.create(input({ name: 'Music', keep_loaded: ['music'] }));
    service.apply('music', null);
    expect(service.clearPending()).toBe(1);
    pool.replicas = [replica('voice')];
    expect(service.drainPending()).toEqual([]);
  });

  it('applies a timetabled scene at its start and puts the pool back at its end', () => {
    const { pool, service, setNow } = setup();
    pool.pin('image');
    pool.calls = [];
    service.create(input({ name: 'Agent day', keep_loaded: ['llm'], prefer_gpus: { llm: [1] }, timetable: { start: '09:00', end: '17:00', days: [1, 2, 3, 4, 5] } }));
    service.tick(); // first check: remembers the time, applies nothing
    setNow(MONDAY_8 + 30 * MIN);
    service.tick();
    expect(pool.calls).toEqual([]);
    expect(service.status().upcoming[0]).toMatchObject({ scene: 'agent-day', edge: 'start', at: Date.UTC(2026, 10, 30, 9, 0) });
    setNow(MONDAY_8 + 60 * MIN + 10_000);
    pool.replicas = [replica('image')];
    service.tick();
    expect(pool.calls).toEqual(['home llm 1', 'pin llm', 'unpin image', 'unload image']);
    expect(service.status().active).toMatchObject({ scene: 'agent-day', source: 'timetable' });
    expect(service.status().restore).toEqual({ scene: 'agent-day', keep_loaded: ['image'], until: Date.UTC(2026, 10, 30, 17, 0) });
    pool.calls = [];
    pool.replicas = [replica('llm')];
    setNow(Date.UTC(2026, 10, 30, 17, 0, 5));
    service.tick();
    expect(pool.calls).toEqual(['home llm 0', 'pin image', 'unpin llm', 'unload llm']);
    expect(service.status().active).toMatchObject({ name: 'Before Agent day', source: 'restore' });
    expect(service.status().restore).toBeNull();
  });

  it('does not undo a scene an admin applied by hand during a timetabled one', () => {
    const { pool, service, setNow } = setup();
    service.create(input({ name: 'Agent day', keep_loaded: ['llm'], timetable: { start: '09:00', end: '17:00' } }));
    service.create(input({ name: 'Music', keep_loaded: ['music'] }));
    service.tick();
    setNow(Date.UTC(2026, 10, 30, 9, 0, 30));
    service.tick();
    service.apply('music', 'user:1');
    pool.calls = [];
    setNow(Date.UTC(2026, 10, 30, 17, 0, 30));
    service.tick();
    expect(pool.calls).toEqual([]);
    expect(service.status().active?.scene).toBe('music');
  });

  it('applies an edge missed while the server was down for less than an hour, not older ones', () => {
    const { db, pool, service, setNow } = setup();
    service.create(input({ name: 'Music', keep_loaded: ['music'], timetable: { start: '09:00' } }));
    setNow(Date.UTC(2026, 10, 30, 8, 50));
    service.tick();
    setNow(Date.UTC(2026, 10, 30, 9, 20));
    const after = new SceneService(db, pool, { now: () => Date.UTC(2026, 10, 30, 9, 20), zone: 'UTC', tickMs: 0 });
    after.tick();
    expect(pool.calls).toContain('pin music');
    pool.calls = [];
    const late = new SceneService(db, pool, { now: () => Date.UTC(2026, 11, 1, 11, 0), zone: 'UTC', tickMs: 0 });
    late.tick();
    expect(pool.calls).toEqual([]);
  });
});

describe('timetables', () => {
  const tt = (fields: object) => PoolSceneInputSchema.parse({ name: 'x', timetable: fields }).timetable!;

  it('finds start and end edges, an end before the start belonging to the evening before', () => {
    const night = tt({ start: '22:00', end: '06:00', days: [1] });
    const edges = timetableEdges(night, Date.UTC(2026, 10, 30, 21, 0), Date.UTC(2026, 11, 1, 7, 0), 'UTC');
    expect(edges).toEqual([{ at: Date.UTC(2026, 10, 30, 22, 0), edge: 'start' }, { at: Date.UTC(2026, 11, 1, 6, 0), edge: 'end' }]);
    // It looks back at most a day.
    expect(timetableEdges(night, Date.UTC(2026, 10, 30, 21, 0), Date.UTC(2026, 11, 2, 7, 0), 'UTC')).toEqual([]);
    // Sunday night is not in the days: no end on Monday morning.
    expect(timetableEdges(night, Date.UTC(2026, 10, 30, 5, 0), Date.UTC(2026, 10, 30, 7, 0), 'UTC')).toEqual([]);
    expect(nextTimetableEdge(night, Date.UTC(2026, 10, 30, 22, 30), 'UTC')).toEqual({ at: Date.UTC(2026, 11, 1, 6, 0), edge: 'end' });
    expect(nextTimetableEdge(tt({ start: '22:00', enabled: false }), MONDAY_8, 'UTC')).toBeNull();
  });

  it('uses the timetable\'s own time zone', () => {
    const berlin = tt({ start: '09:00', timezone: 'Europe/Berlin' });
    expect(nextTimetableEdge(berlin, MONDAY_8 - 2 * 60 * MIN, 'UTC')).toEqual({ at: MONDAY_8, edge: 'start' });
  });

  it('describes itself in words and validates input', () => {
    expect(describeTimetable(tt({ start: '09:00', end: '17:00', days: [5, 1, 2, 3, 4] }))).toBe('Weekdays 09:00-17:00');
    expect(describeTimetable(tt({ start: '22:00' }))).toBe('Every day at 22:00');
    expect(describeTimetable(tt({ start: '10:00', days: [0, 6], enabled: false }))).toBe('Weekends at 10:00 (off)');
    expect(PoolSceneInputSchema.safeParse({ name: 'x', timetable: { start: '25:00' } }).success).toBe(false);
    expect(PoolSceneInputSchema.safeParse({ name: 'x', timetable: { start: '09:00', timezone: 'Mars/Base' } }).success).toBe(false);
    expect(PoolSceneInputSchema.safeParse({ name: 'x', icon: 'rocket' }).success).toBe(false);
    expect(PoolSceneInputSchema.safeParse({ name: 'x', extra: 1 }).success).toBe(false);
    expect(PoolSceneInputSchema.safeParse({ name: '  ' }).success).toBe(false);
  });
});
