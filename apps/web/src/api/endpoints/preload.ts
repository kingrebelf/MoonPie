/** Model memory and preloading (`/api/preload/*`): what is warm in the page cache or pinned in RAM, and the owner's controls. */
import type { PreloadApplyRequest, PreloadModeSetting, PreloadModelStatus, PreloadPlan, PreloadStatus } from '@moonpie/shared';
import { get, patch, post } from './core';
import type { CallOptions } from './core';

/** The routes (not in `ROUTES` of `@moonpie/shared` yet). */
export const PRELOAD_ROUTES = {
  status: '/api/preload',
  plan: '/api/preload/plan',
  apply: '/api/preload/apply',
  cancel: '/api/preload/cancel',
  model: (id: string) => `/api/preload/models/${encodeURIComponent(id)}`,
  run: (id: string) => `/api/preload/models/${encodeURIComponent(id)}/run`,
  cancelModel: (id: string) => `/api/preload/models/${encodeURIComponent(id)}/cancel`,
} as const;

export const preload = {
  /** RAM breakdown and every model's preload state (`monitor:read`). */
  status: (o?: CallOptions) => get<PreloadStatus>(PRELOAD_ROUTES.status, o),
  /** The planner's proposal: what goes pinned, warm or off. Applies nothing. Owner only. */
  plan: () => post<PreloadPlan>(PRELOAD_ROUTES.plan, {}),
  /** Write modes (and the default mode) to the config and start the work. Owner only. */
  apply: (body: PreloadApplyRequest) => post<PreloadStatus>(PRELOAD_ROUTES.apply, body),
  /** Set one model's mode (`default` follows `preload.default_mode`). Owner only. */
  setMode: (id: string, mode: PreloadModeSetting) => patch<PreloadModelStatus>(PRELOAD_ROUTES.model(id), { mode }),
  /** Preload this model now. Owner only. */
  run: (id: string) => post<PreloadModelStatus>(PRELOAD_ROUTES.run(id), {}),
  cancelModel: (id: string) => post<PreloadModelStatus>(PRELOAD_ROUTES.cancelModel(id), {}),
  /** Stop everything queued or running. Owner only. */
  cancelAll: () => post<PreloadStatus>(PRELOAD_ROUTES.cancel, {}),
};
