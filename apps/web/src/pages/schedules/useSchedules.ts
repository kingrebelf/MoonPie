/** Data hooks of the schedules views: queries, and the live event stream that keeps them current. */
import { useEffect, useRef, useState } from 'react';
import { announce } from '@moonpie/ui';
import { api, isAbortError, setQueryData, useQuery } from '../../api';
import type { Schedule, ScheduleNotificationList, ScheduleRun, ScheduleRunList, ScheduleStreamEvent } from '../../api';

export const KEYS = {
  info: 'schedules:info',
  list: 'schedules:list',
  notifications: 'schedules:notifications',
  runs: (id: string) => ['schedules:runs', id] as const,
};

export const useSchedulesInfo = () => useQuery(KEYS.info, (signal) => api.schedules.info({ signal }), { refreshMs: 60_000 });
/** Polls slowly; the event stream keeps it current in between. */
export const useScheduleList = (live: boolean) => useQuery(KEYS.list, (signal) => api.schedules.list({ signal }), { refreshMs: live ? 60_000 : 10_000 });
export const useNotifications = (live: boolean) => useQuery(KEYS.notifications, (signal) => api.schedules.notifications({ signal }), { refreshMs: live ? 120_000 : 20_000 });
export const useScheduleRuns = (id: string, live: boolean) =>
  useQuery(KEYS.runs(id), (signal) => api.schedules.runs(id, { limit: 25 }, { signal }), { enabled: !!id, refreshMs: live ? 60_000 : 8000 });

/** Put one schedule into a list (replace by id, or append). */
export function upsertSchedule(list: readonly Schedule[], next: Schedule): Schedule[] {
  const i = list.findIndex((s) => s.id === next.id);
  if (i === -1) return [...list, next];
  const out = [...list];
  out[i] = next;
  return out;
}

/** Put one run into a page of runs (replace by id, or add at the top), newest first. */
export function upsertRun(list: ScheduleRunList, run: ScheduleRun): ScheduleRunList {
  const i = list.runs.findIndex((r) => r.id === run.id);
  const runs = i === -1 ? [run, ...list.runs] : list.runs.map((r) => (r.id === run.id ? run : r));
  return { ...list, runs: runs.sort((a, b) => b.queued_at - a.queued_at) };
}

export type LiveStatus = 'connecting' | 'live' | 'retrying';

interface Caches {
  list?: Schedule[] | undefined;
  notifications?: ScheduleNotificationList | undefined;
  runs: Map<string, ScheduleRunList | undefined>;
}

/**
 * One live stream for the page: schedule changes, runs and notifications land in the query caches as they happen.
 * Reconnects with a growing pause; while it is down the queries poll faster (`live` false).
 */
export function useScheduleEvents(caches: Caches): LiveStatus {
  const [status, setStatus] = useState<LiveStatus>('connecting');
  const ref = useRef(caches);
  ref.current = caches;
  useEffect(() => {
    const controller = new AbortController();
    let attempt = 0;
    const apply = (ev: ScheduleStreamEvent): void => {
      const c = ref.current;
      // The server's first event: the stream is live.
      if (ev.kind === 'hello') setStatus('live');
      else if (ev.kind === 'schedule') {
        if (c.list) setQueryData(KEYS.list, upsertSchedule(c.list, ev.schedule));
      } else if (ev.kind === 'schedule_deleted') {
        if (c.list) setQueryData(KEYS.list, c.list.filter((s) => s.id !== ev.id));
      } else if (ev.kind === 'run') {
        const runs = c.runs.get(ev.run.schedule_id);
        if (runs) setQueryData(KEYS.runs(ev.run.schedule_id), upsertRun(runs, ev.run));
        const name = c.list?.find((s) => s.id === ev.run.schedule_id)?.name ?? 'A schedule';
        // Spoken sparingly: a run starting and a run ending, never the countdown.
        if (ev.run.status === 'running' && ev.run.started_at !== null) announce(`${name}: run started`);
        else if (ev.run.finished_at !== null && ev.run.status !== 'skipped') announce(`${name}: run ${ev.run.status.replace('_', ' ')}`);
      } else if (ev.kind === 'notification') {
        const n = c.notifications;
        if (n && !n.notifications.some((x) => x.id === ev.notification.id)) {
          setQueryData(KEYS.notifications, { notifications: [ev.notification, ...n.notifications], unread: n.unread + (ev.notification.read_at === null ? 1 : 0) });
        }
      }
    };
    void (async () => {
      while (!controller.signal.aborted) {
        setStatus(attempt === 0 ? 'connecting' : 'retrying');
        // The stream says nothing until something happens: a connection that has not failed after a moment is live.
        const timer = setTimeout(() => setStatus('live'), 1200);
        try {
          for await (const ev of api.schedules.events({ signal: controller.signal })) {
            attempt = 0;
            setStatus('live');
            apply(ev);
          }
        } catch (e) {
          if (controller.signal.aborted || isAbortError(e)) return;
        } finally {
          clearTimeout(timer);
        }
        if (controller.signal.aborted) return;
        attempt += 1;
        setStatus('retrying');
        await new Promise((resolve) => setTimeout(resolve, Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5))));
      }
    })();
    return () => controller.abort();
  }, []);
  return status;
}
