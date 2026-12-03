/**
 * The `pool-scenes` extension: `/api/pool/scenes*` (docs/API.md, "Pool scenes"; docs/OPERATIONS.md, "Pool scenes").
 * Admin only. Scenes live in the database; they act on the live pool through the scheduler's own controls.
 */
import { POOL_SCENE_ROUTES, PoolSceneInputSchema } from '@moonpie/shared';
import { audit, param, parseBody } from '../admin/helpers.js';
import { principalActor } from '../auth/principal.js';
import type { AppContext, ServerExtension } from '../context.js';
import { ApiError } from '../http/errors.js';
import { ADMIN_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import type { PoolScheduler } from './scheduler.js';
import { SceneError, SceneService, isSceneId, type ScenePool, type SceneServiceOptions } from './scenes.js';

/** The scheduler as a `ScenePool`: placement is written like `PATCH /api/pool/models/{id}` writes it. */
export function scenePool(ctx: AppContext, scheduler: PoolScheduler): ScenePool {
  return {
    snapshot: () => scheduler.snapshot(),
    pin: (id) => scheduler.pin(id),
    unpin: (id) => scheduler.unpin(id),
    unloadModel: (id, cause) => scheduler.unloadModel(id, cause),
    setHome: (id, gpus) => {
      const config = ctx.config.value;
      if (config.models.llm.some((model) => model.id === id)) {
        ctx.config.patch({ models: { llm: config.models.llm.map((model) => (model.id === id ? { ...model, home: gpus } : model)) } });
      } else {
        ctx.config.patch({ pool: { models: { [id]: { home: gpus } } } });
      }
      scheduler.onConfigChange();
    },
  };
}

function wrap<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof SceneError) throw new ApiError(error.status, error.code, error.message);
    throw error;
  }
}

export function sceneRoutes(ctx: AppContext, service: () => SceneService): RouteDef[] {
  const admin = { scope: 'admin' } as const;
  const sceneId = (rc: RouteContext): string => {
    const id = param(rc, 'id');
    if (!isSceneId(id)) throw new ApiError(404, 'not_found', `there is no scene ${id}`);
    return id;
  };
  return [
    { method: 'GET', path: POOL_SCENE_ROUTES.list, profiles: ADMIN_PROFILES, auth: admin, handler: () => service().status() },
    {
      method: 'POST',
      path: POOL_SCENE_ROUTES.list,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const body = parseBody(PoolSceneInputSchema, rc.req.body);
        const scene = wrap(() => service().create(body));
        audit(ctx, rc, 'pool.scene.create', scene.id, { name: scene.name });
        rc.reply.status(201);
        return scene;
      },
    },
    {
      method: 'DELETE',
      path: POOL_SCENE_ROUTES.pending,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const cleared = service().clearPending();
        audit(ctx, rc, 'pool.scene.pending.clear', null, { cleared });
        return { ok: true, cleared };
      },
    },
    { method: 'GET', path: POOL_SCENE_ROUTES.scene, profiles: ADMIN_PROFILES, auth: admin, handler: (rc) => wrap(() => service().get(sceneId(rc))) },
    {
      method: 'PUT',
      path: POOL_SCENE_ROUTES.scene,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const id = sceneId(rc);
        const body = parseBody(PoolSceneInputSchema, rc.req.body);
        const scene = wrap(() => service().update(id, body));
        audit(ctx, rc, 'pool.scene.update', id, { name: scene.name });
        return scene;
      },
    },
    {
      method: 'DELETE',
      path: POOL_SCENE_ROUTES.scene,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const id = sceneId(rc);
        wrap(() => service().remove(id));
        audit(ctx, rc, 'pool.scene.delete', id);
        return { ok: true, id };
      },
    },
    { method: 'GET', path: POOL_SCENE_ROUTES.preview, profiles: ADMIN_PROFILES, auth: admin, handler: (rc) => wrap(() => service().preview(sceneId(rc))) },
    {
      method: 'POST',
      path: POOL_SCENE_ROUTES.apply,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const id = sceneId(rc);
        const result = wrap(() => service().apply(id, principalActor(rc.principal ?? null)));
        audit(ctx, rc, 'pool.scene.apply', id, { steps: result.steps.map((step) => `${step.action}:${step.model}`) });
        return result;
      },
    },
  ];
}

/** Scenes for `scheduler`'s pool. Add after the pool extension. */
export function createPoolScenesExtension(scheduler: PoolScheduler, options: SceneServiceOptions = {}): ServerExtension & { service(): SceneService | null } {
  let service: SceneService | null = null;
  const need = (): SceneService => {
    if (!service) throw new ApiError(503, 'internal_error', 'pool scenes are not running');
    return service;
  };
  return {
    name: 'pool-scenes',
    service: () => service,
    register(ctx) {
      service = new SceneService(ctx.db, scenePool(ctx, scheduler), { log: ctx.log, ...options });
      ctx.routes.addAll(sceneRoutes(ctx, need));
    },
    start() {
      service?.start();
    },
    stop() {
      service?.stop();
    },
  };
}
