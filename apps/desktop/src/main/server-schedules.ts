/**
 * The schedules of a Moon-Pie server (`/api/schedules*`, scope `agents`): the server runs them whether or not this
 * app is open. Errors keep the server's code (`invalid_request`, `quota_exceeded`, `conflict`, ...) so the editor can
 * say what to fix; a 404 on the collection means the server has no schedules.
 */
import { createClient, MoonPieApiError, path, ROUTES, type MoonPieClient } from '@moonpie/shared';
import type {
  Schedule, ScheduleCreate, ScheduleNotificationList, ScheduleNotificationsReadResult, SchedulePreview, SchedulePreviewRequest, ScheduleRun, ScheduleRunList,
  SchedulesInfo, ScheduleUpdate,
} from '@moonpie/shared';
import { AppError } from './context.js';
import { readSse, type ServerAuth } from './server-api.js';

const TIMEOUT_MS = 20_000;

/** Same transport rules as server-api.ts: a timeout on every call and no redirects (a key must not follow one). */
export function scheduleClient(auth: ServerAuth, fetchImpl: typeof fetch = fetch): MoonPieClient {
  const timedFetch: typeof fetch = (input, init) => {
    const signal = init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS);
    return fetchImpl(input, { ...init, signal, redirect: 'error' });
  };
  return createClient({ baseUrl: auth.url, apiKey: auth.apiKey ?? undefined, fetch: timedFetch });
}

/** A server error as the app reports it: the server's code, and its message in words. */
export function scheduleError(err: unknown): Error {
  if (err instanceof MoonPieApiError) {
    if (err.status === 404 && err.code === 'http_404') return new AppError('not_supported', 'This server has no scheduled tasks (it may be older than this app).');
    if (err.status === 401) return new AppError('unauthorized', 'The server did not accept the API key.');
    if (err.status === 403) return new AppError('forbidden', err.message && err.message !== 'HTTP 403' ? err.message : 'This API key lacks the agents scope that schedules need.');
    if (err.status === 429 && err.code === 'quota_exceeded') return new AppError('quota_exceeded', err.message);
    return new AppError(err.code, err.message);
  }
  const e = err as { name?: string; message?: string };
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return new AppError('timeout', 'The server did not answer in time.');
  return new AppError('network', e?.message ?? 'The server could not be reached.');
}

async function call<T>(client: MoonPieClient, route: string, init: { method?: string; body?: unknown; query?: Record<string, string | number | undefined> } = {}): Promise<T> {
  try {
    return await client.json<T>(route, init);
  } catch (err) {
    throw scheduleError(err);
  }
}

/** The `/api/schedules*` calls, one function each. `fetchImpl` is for tests. */
export function serverSchedules(auth: ServerAuth, fetchImpl?: typeof fetch) {
  const c = scheduleClient(auth, fetchImpl);
  const one = (id: string) => path(ROUTES.schedule, { id });
  return {
    info: () => call<SchedulesInfo>(c, ROUTES.schedulesInfo),
    /** Tool names and project templates of the agents API (`GET /api/agents/info`). */
    agentTools: async () => {
      const res = await call<{ tools?: unknown; templates?: unknown }>(c, '/api/agents/info');
      const tools = Array.isArray(res?.tools) ? res.tools.filter((t): t is string => typeof t === 'string') : [];
      const templates = Array.isArray(res?.templates)
        ? res.templates.filter((t): t is { id: string; name?: unknown } => !!t && typeof (t as { id?: unknown }).id === 'string').map((t) => ({ id: t.id, name: typeof t.name === 'string' ? t.name : t.id }))
        : [];
      return { tools, templates };
    },
    list: async () => {
      const res = await call<{ schedules?: Schedule[] } | Schedule[]>(c, ROUTES.schedules);
      return { schedules: Array.isArray(res) ? res : (res.schedules ?? []) };
    },
    get: (id: string) => call<Schedule>(c, one(id)),
    create: (body: ScheduleCreate) => call<Schedule>(c, ROUTES.schedules, { body }),
    update: (id: string, body: ScheduleUpdate) => call<Schedule>(c, one(id), { method: 'PATCH', body }),
    remove: (id: string) => call<void>(c, one(id), { method: 'DELETE' }),
    pause: (id: string) => call<Schedule>(c, path(ROUTES.schedulePause, { id }), { method: 'POST' }),
    resume: (id: string) => call<Schedule>(c, path(ROUTES.scheduleResume, { id }), { method: 'POST' }),
    runNow: (id: string) => call<ScheduleRun>(c, path(ROUTES.scheduleRunNow, { id }), { method: 'POST' }),
    preview: (body: SchedulePreviewRequest) => call<SchedulePreview>(c, ROUTES.schedulePreview, { body }),
    runs: (id: string, query: { limit?: number; before?: number } = {}) => call<ScheduleRunList>(c, path(ROUTES.scheduleRuns, { id }), { query: { limit: query.limit, before: query.before } }),
    run: (id: string, runId: string) => call<ScheduleRun>(c, path(ROUTES.scheduleRun, { id, runId })),
    deleteRun: (id: string, runId: string) => call<void>(c, path(ROUTES.scheduleRun, { id, runId }), { method: 'DELETE' }),
    cancelRun: (id: string, runId: string) => call<ScheduleRun>(c, path(ROUTES.scheduleRunCancel, { id, runId }), { method: 'POST' }),
    notifications: () => call<ScheduleNotificationList>(c, ROUTES.scheduleNotifications),
    markRead: (ids?: string[]) => call<ScheduleNotificationsReadResult>(c, ROUTES.scheduleNotificationsRead, { body: ids ? { ids } : {} }),
  };
}

export type ServerSchedules = ReturnType<typeof serverSchedules>;

/** What one frame of `GET /api/schedules/events` changed (`hello` changes nothing). */
export function scheduleStreamChange(data: string): { scheduleId?: string; runId?: string } | null {
  let env: unknown;
  try {
    env = JSON.parse(data);
  } catch {
    return null;
  }
  if (!env || typeof env !== 'object') return null;
  const e = env as { kind?: unknown; schedule?: { id?: unknown }; id?: unknown; run?: { id?: unknown; schedule_id?: unknown }; notification?: { schedule_id?: unknown; run_id?: unknown } };
  const s = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
  const out = (scheduleId?: string, runId?: string) => ({ ...(scheduleId ? { scheduleId } : {}), ...(runId ? { runId } : {}) });
  switch (e.kind) {
    case 'schedule': return out(s(e.schedule?.id));
    case 'schedule_deleted': return out(s(e.id));
    case 'run': return out(s(e.run?.schedule_id), s(e.run?.id));
    case 'notification': return out(s(e.notification?.schedule_id), s(e.notification?.run_id));
    default: return null;
  }
}

export type ScheduleStreamState = 'open' | 'retrying' | 'closed';

/**
 * Follow a server's schedule events (`GET /api/schedules/events`, SSE) and report each change, so an open Schedules
 * screen refreshes when something happens instead of polling. Reconnects with backoff until `close()`; gives up on
 * 401/403/404 (an old server, or a key without the agents scope), and the screen then falls back to polling.
 */
export function watchServerSchedules(
  auth: ServerAuth,
  handlers: { onChange(change: { scheduleId?: string; runId?: string }): void; onState(state: ScheduleStreamState): void },
  fetchImpl: typeof fetch = fetch,
): { close(): void } {
  const controller = new AbortController();
  void (async () => {
    let attempt = 0;
    while (!controller.signal.aborted) {
      try {
        const res = await fetchImpl(`${auth.url}${ROUTES.scheduleEvents}`, {
          headers: { accept: 'text/event-stream', ...(auth.apiKey ? { authorization: `Bearer ${auth.apiKey}` } : {}) },
          signal: controller.signal,
          redirect: 'error',
        });
        if (!res.ok || !res.body) {
          if (res.status === 401 || res.status === 403 || res.status === 404) break;
          throw new Error(`HTTP ${res.status}`);
        }
        attempt = 0;
        handlers.onState('open');
        // Whatever happened while the stream was down: one refresh catches it up.
        handlers.onChange({});
        for await (const frame of readSse(res.body)) {
          const change = scheduleStreamChange(frame.data);
          if (change) handlers.onChange(change);
        }
      } catch {
        if (controller.signal.aborted) break;
      }
      if (controller.signal.aborted) break;
      handlers.onState('retrying');
      attempt++;
      await new Promise((r) => setTimeout(r, Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5))));
    }
    handlers.onState('closed');
  })();
  return { close: () => controller.abort() };
}
