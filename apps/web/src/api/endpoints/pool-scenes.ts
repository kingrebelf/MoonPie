/** Pool scenes (`/api/pool/scenes*`): named presets of kept-loaded models and preferred GPUs. Owner only. */
import { POOL_SCENE_ROUTES } from '@moonpie/shared';
import type { PoolScene, PoolSceneApplyResult, PoolSceneInput, PoolScenePlan, PoolScenesStatus } from '@moonpie/shared';
import { del, get, path, post, put } from './core';
import type { CallOptions } from './core';

export { POOL_SCENE_ROUTES };

export const poolScenes = {
  /** Every scene, the one in force, unloads waiting for busy models, and the next timetable changes. */
  status: (o?: CallOptions) => get<PoolScenesStatus>(POOL_SCENE_ROUTES.list, o),
  create: (body: PoolSceneInput) => post<PoolScene>(POOL_SCENE_ROUTES.list, body),
  update: (id: string, body: PoolSceneInput) => put<PoolScene>(path(POOL_SCENE_ROUTES.scene, { id }), body),
  remove: (id: string) => del<{ ok: true; id: string }>(path(POOL_SCENE_ROUTES.scene, { id })),
  /** What applying would do now, without doing it. */
  preview: (id: string, o?: CallOptions) => get<PoolScenePlan>(path(POOL_SCENE_ROUTES.preview, { id }), o),
  /** Apply now: pins and placement at once; idle models released now, busy ones once their jobs finish. */
  apply: (id: string) => post<PoolSceneApplyResult>(path(POOL_SCENE_ROUTES.apply, { id }), {}),
  /** Forget the unloads waiting for busy models. */
  clearPending: () => del<{ ok: true; cleared: number }>(POOL_SCENE_ROUTES.pending),
};
