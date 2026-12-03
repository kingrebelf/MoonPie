import { api, useQuery } from '../../api';

/**
 * The pool's switch log (`GET /api/monitor/switches`), for every monitor panel that draws it (the GPU swap timeline and
 * the switch statistics). One key, so the panels share one request and one poll.
 */
export function useSwitches(live: boolean) {
  return useQuery(['mon-switches'], (signal) => api.monitor.switches({ limit: 500 }, { signal }), { refreshMs: live ? 15_000 : undefined });
}
