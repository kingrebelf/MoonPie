/** The owner's preload actions, as the views call them: each one asks the server, then refreshes the shared status. */
import type { PreloadModeSetting, PreloadModelStatus, PreloadPlan, PreloadStatus } from '@moonpie/shared';
import { api, invalidateQueries, setQueryData } from '../../api';
import { applyBodyFromPlan } from './logic';
import { PRELOAD_KEY } from './usePreload';

/** Merge one model's new status into the status the view shows, so the table answers at once; then read it again. */
function patchCached(m: PreloadModelStatus, current: PreloadStatus | undefined): void {
  if (current) setQueryData<PreloadStatus>(PRELOAD_KEY, { ...current, models: current.models.map((x) => (x.id === m.id ? m : x)) });
}

/** `PATCH /api/preload/models/{id}` with `{ mode }`. */
export async function changeMode(id: string, mode: PreloadModeSetting, current?: PreloadStatus): Promise<PreloadModelStatus> {
  const m = await api.preload.setMode(id, mode);
  patchCached(m, current);
  invalidateQueries(PRELOAD_KEY);
  return m;
}

export async function runNow(id: string, current?: PreloadStatus): Promise<PreloadModelStatus> {
  const m = await api.preload.run(id);
  patchCached(m, current);
  invalidateQueries(PRELOAD_KEY);
  return m;
}

export async function cancelModel(id: string, current?: PreloadStatus): Promise<PreloadModelStatus> {
  const m = await api.preload.cancelModel(id);
  patchCached(m, current);
  invalidateQueries(PRELOAD_KEY);
  return m;
}

export async function cancelAll(): Promise<PreloadStatus> {
  const s = await api.preload.cancelAll();
  setQueryData<PreloadStatus>(PRELOAD_KEY, s);
  return s;
}

/** `POST /api/preload/apply` with every proposed mode of the plan, and start the work. */
export async function applyPlan(plan: PreloadPlan): Promise<PreloadStatus> {
  const s = await api.preload.apply(applyBodyFromPlan(plan, true));
  setQueryData<PreloadStatus>(PRELOAD_KEY, s);
  return s;
}
