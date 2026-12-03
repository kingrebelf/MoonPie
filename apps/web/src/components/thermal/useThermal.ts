import { api, useQuery, type QueryResult } from '../../api';
import type { ThermalStatus } from '../../api';
import { THERMAL_POLL_MS } from './logic';

export const THERMAL_KEY = 'thermal';

/** `GET /api/thermal`, shared by every view on the page (one query key), every ~5 s. */
export function useThermalStatus(opts: { enabled?: boolean } = {}): QueryResult<ThermalStatus> {
  return useQuery(THERMAL_KEY, (signal) => api.thermal.status({ signal }), { enabled: opts.enabled !== false, refreshMs: THERMAL_POLL_MS });
}
