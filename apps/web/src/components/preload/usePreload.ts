import { api, useQuery, type QueryResult } from '../../api';
import type { PreloadStatus } from '../../api';
import { pollMs } from './logic';

export const PRELOAD_KEY = 'preload';

/**
 * `GET /api/preload`, shared by every view on the page (one query key): every ~2 s while something is queued,
 * warming or pinning, every ~10 s otherwise. `slow` keeps a view that only shows badges on the slow cadence.
 */
export function usePreloadStatus(opts: { enabled?: boolean; slow?: boolean } = {}): QueryResult<PreloadStatus> {
  const fetcher = (signal: AbortSignal): Promise<PreloadStatus> => api.preload.status({ signal });
  // The query cache is shared, so a first call without a cadence reads what is there to pick one.
  const probe = useQuery(PRELOAD_KEY, fetcher, { enabled: false });
  return useQuery(PRELOAD_KEY, fetcher, { enabled: opts.enabled !== false, refreshMs: opts.slow ? 10_000 : pollMs(probe.data) });
}
