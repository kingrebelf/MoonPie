/**
 * Mock pool scenes (`/api/pool/scenes*`), answering as `apps/server/src/pool/scenes-routes.ts` does. Plans come from
 * the shared `planScene`, applied to the simulated pool: pins load, idle models unload, busy ones wait in `pending`
 * until the simulation sees them idle. Admin only (decided in `index.ts`).
 */
import { POOL_SCENE_MAX, POOL_SCENE_ROUTES, PoolSceneInputSchema, modelBusy, nextTimetableEdge, planScene } from '../types';
import type { PoolScene, PoolSceneActive, PoolSceneApplyResult, PoolSceneFields, PoolScenePending, PoolScenesStatus } from '../types';
import { err, json, notFound } from './router';
import type { Ctx, Router } from './router';
import { recordAudit } from './state';
import type { World } from './world';

const ZONE = ((): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
})();

/** The mock's scenes, seeded with two examples. Exported for tests. */
export const scenesMock: { scenes: PoolScene[]; active: PoolSceneActive | null; pending: PoolScenePending[] } = { scenes: [], active: null, pending: [] };

function seed(world: World): void {
  if (scenesMock.scenes.length) return;
  const ids = (world.poolSnapshot().models ?? []).filter((m) => !m.external).map((m) => m.id);
  const pick = (...want: string[]): string[] => want.filter((id) => ids.includes(id));
  const now = Math.floor(Date.now() / 1000);
  const base = { description: '', prefer_gpus: {}, release_others: true, timetable: null, created_at: now - 86400, updated_at: now - 86400, last_applied_at: null };
  scenesMock.scenes.push(
    { ...base, id: 'music-session', name: 'Music session', icon: 'music', description: 'Music and sound effects warm, everything else out of the way.', keep_loaded: pick('music', 'sound') },
    { ...base, id: 'agent-day', name: 'Agent day', icon: 'bot', description: 'Language models ready for agents during work hours.', keep_loaded: ids.filter((id) => (world.poolSnapshot().models ?? []).find((m) => m.id === id)?.kind === 'llm').slice(0, 2), timetable: { enabled: true, start: '09:00', end: '18:00', days: [1, 2, 3, 4, 5], timezone: null } },
  );
}

export function registerPoolScenes(router: Router, world: World): void {
  const find = (ctx: Ctx): PoolScene | Response => scenesMock.scenes.find((s) => s.id === ctx.params['id']) ?? notFound(`there is no scene ${ctx.params['id'] ?? ''}`);
  const validate = (body: unknown): PoolSceneFields | Response => {
    const r = PoolSceneInputSchema.safeParse(body ?? {});
    if (!r.success) {
      const issue = r.error.issues[0];
      return err(400, 'invalid_request', `${issue?.path.join('.') ? `${issue.path.join('.')}: ` : ''}${issue?.message ?? 'invalid request'}`);
    }
    const snap = world.poolSnapshot();
    for (const id of [...r.data.keep_loaded, ...Object.keys(r.data.prefer_gpus)]) {
      const m = snap.models?.find((x) => x.id === id);
      if (!m) return err(400, 'invalid_request', `the pool has no model named ${id}`);
      if (m.external) return err(400, 'invalid_request', `${id} is an external reservation: Moon-Pie never starts or stops it`);
    }
    for (const [id, gpus] of Object.entries(r.data.prefer_gpus)) {
      const missing = gpus.filter((g) => !snap.gpus.some((x) => x.index === g));
      if (missing.length) return err(400, 'invalid_request', `prefer_gpus.${id}: there is no GPU ${missing.join(', ')}`);
    }
    return { ...r.data, keep_loaded: [...new Set(r.data.keep_loaded)] };
  };
  const slug = (name: string): string => {
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'scene';
    let id = base === 'pending' ? 'pending-scene' : base;
    for (let n = 2; scenesMock.scenes.some((s) => s.id === id); n++) id = `${base}-${n}`;
    return id;
  };
  // Queued unloads go once their model is idle.
  world.onTick(() => {
    if (!scenesMock.pending.length) return;
    const snap = world.poolSnapshot();
    scenesMock.pending = scenesMock.pending.filter((p) => {
      if (world.pinned.has(p.model) || !snap.replicas.some((r) => r.model === p.model)) return false;
      if (modelBusy(snap, p.model)) return true;
      world.unloadModel(p.model);
      return false;
    });
  });

  router.get(POOL_SCENE_ROUTES.list, () => {
    seed(world);
    const now = Date.now();
    const upcoming = scenesMock.scenes.flatMap((s) => {
      const next = s.timetable ? nextTimetableEdge(s.timetable, now, ZONE) : null;
      return next ? [{ scene: s.id, name: s.name, ...next }] : [];
    }).sort((a, b) => a.at - b.at);
    const status: PoolScenesStatus = { scenes: scenesMock.scenes, active: scenesMock.active, pending: scenesMock.pending, upcoming, restore: null, zone: ZONE };
    return json(status);
  });

  router.post(POOL_SCENE_ROUTES.list, (ctx) => {
    seed(world);
    if (scenesMock.scenes.length >= POOL_SCENE_MAX) return err(409, 'conflict', `at most ${POOL_SCENE_MAX} scenes; delete one first`);
    const fields = validate(ctx.body);
    if (fields instanceof Response) return fields;
    const now = Math.floor(Date.now() / 1000);
    const scene: PoolScene = { ...fields, id: slug(fields.name), created_at: now, updated_at: now, last_applied_at: null };
    scenesMock.scenes.push(scene);
    recordAudit('pool.scene.create', scene.id, { name: scene.name });
    return json(scene, 201);
  });

  router.delete(POOL_SCENE_ROUTES.pending, () => {
    const cleared = scenesMock.pending.length;
    scenesMock.pending = [];
    recordAudit('pool.scene.pending.clear', null, { cleared });
    return json({ ok: true, cleared });
  });

  router.get(POOL_SCENE_ROUTES.scene, (ctx) => {
    seed(world);
    const s = find(ctx);
    return s instanceof Response ? s : json(s);
  });

  router.put(POOL_SCENE_ROUTES.scene, (ctx) => {
    const s = find(ctx);
    if (s instanceof Response) return s;
    const fields = validate(ctx.body);
    if (fields instanceof Response) return fields;
    Object.assign(s, fields, { updated_at: Math.floor(Date.now() / 1000) });
    recordAudit('pool.scene.update', s.id, { name: s.name });
    return json(s);
  });

  router.delete(POOL_SCENE_ROUTES.scene, (ctx) => {
    const s = find(ctx);
    if (s instanceof Response) return s;
    scenesMock.scenes = scenesMock.scenes.filter((x) => x.id !== s.id);
    scenesMock.pending = scenesMock.pending.filter((p) => p.scene !== s.id);
    recordAudit('pool.scene.delete', s.id);
    return json({ ok: true, id: s.id });
  });

  router.get(POOL_SCENE_ROUTES.preview, (ctx) => {
    seed(world);
    const s = find(ctx);
    return s instanceof Response ? s : json(planScene(s, world.poolSnapshot()));
  });

  router.post(POOL_SCENE_ROUTES.apply, (ctx) => {
    seed(world);
    const s = find(ctx);
    if (s instanceof Response) return s;
    const plan = planScene(s, world.poolSnapshot());
    const now = Math.floor(Date.now() / 1000);
    scenesMock.pending = scenesMock.pending.filter((p) => !s.keep_loaded.includes(p.model));
    for (const step of plan.steps) {
      if (step.action === 'prefer' && step.gpus) world.patchModel(step.model, { home: step.gpus });
      else if (step.action === 'pin') {
        world.pinned.add(step.model);
        world.loadModel(step.model);
      } else if (step.action === 'release') world.pinned.delete(step.model);
      else if (step.action === 'unload') world.unloadModel(step.model);
      else if (step.action === 'queue' && !scenesMock.pending.some((p) => p.model === step.model)) scenesMock.pending.push({ model: step.model, scene: s.id, since: now });
    }
    s.last_applied_at = now;
    scenesMock.active = { scene: s.id, name: s.name, applied_at: now, source: 'manual', by: 'user' };
    recordAudit('pool.scene.apply', s.id, { steps: plan.steps.map((x) => `${x.action}:${x.model}`) });
    const result: PoolSceneApplyResult = { ...plan, applied_at: now, source: 'manual' };
    return json(result);
  });
}
