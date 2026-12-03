/** The GPU scheduler: snapshot, switch log, and the owner's controls (`/api/pool/*`). */
import type { PoolModelStatus, PoolSnapshot, PoolSwitch, PoolTunables } from '@moonpie/shared';
import { ROUTES, get, patch, path, post, sseStream } from './core';
import type { CallOptions } from './core';

/** Fields of `PATCH /api/pool/models/{id}`. Generator models take any of them; an LLM takes the subset the server lists. */
export interface PoolModelPatch {
  enabled?: boolean;
  home?: number[];
  eligible?: number[];
  vram_mb?: number;
  host_ram_mb?: number;
  min_replicas?: number;
  max_replicas?: number;
  idle_ttl_s?: number;
  priority?: number;
  capacity?: number;
  park?: boolean;
}

/** Body of `PATCH /api/pool`: any part of the tunables, in the names `GET /api/pool` reports. */
export type PoolTunablesPatch = Partial<Omit<PoolTunables, 'load_retry'>> & { load_retry?: Partial<PoolTunables['load_retry']> };

export type PoolEvent =
  | { event: 'snapshot'; data: PoolSnapshot }
  | { event: 'switch'; data: PoolSwitch }
  | { event: 'replica' | 'decisions'; data: unknown };

export const pool = {
  snapshot: (o?: CallOptions) => get<PoolSnapshot>(ROUTES.pool, o),
  switches: async (limit = 100, o?: CallOptions): Promise<PoolSwitch[]> => (await get<{ switches: PoolSwitch[] }>(ROUTES.poolSwitches, o, { limit })).switches,
  /** SSE: `snapshot` first, then `switch`, `replica` and `decisions` as they happen. */
  events: (o?: CallOptions) => sseStream<unknown>(ROUTES.poolEvents, o) as AsyncGenerator<PoolEvent, void, void>,
  /** Pin: load the model and keep it. Also clears an unhealthy mark. Owner only. */
  loadModel: (id: string) => post<{ ok: true; model: string; pinned: true }>(path(ROUTES.poolModelLoad, { id }), {}),
  /** Unpin, and unload once idle. Owner only. */
  unloadModel: (id: string) => post<{ ok: true; model: string; pinned: false; unloading: string[] }>(path(ROUTES.poolModelUnload, { id }), {}),
  /** Empty a GPU and place nothing on it until resumed; kept across restarts. Owner only. */
  drainGpu: (n: number) => post<{ ok: true; gpu: number; draining: true }>(path(ROUTES.poolGpuDrain, { n }), {}),
  resumeGpu: (n: number) => post<{ ok: true; gpu: number; draining: false }>(path(ROUTES.poolGpuResume, { n }), {}),
  patchModel: (id: string, body: PoolModelPatch) => patch<{ ok: true; model: PoolModelStatus | null }>(path(ROUTES.poolModel, { id }), body),
  /** Scheduler tunables (`min_residency_s`, `max_service_s`, ...), in the snake_case of `config.pool`. */
  patchTunables: (body: PoolTunablesPatch) => patch<{ ok: true; tunables: PoolTunables }>(ROUTES.pool, body),
};
