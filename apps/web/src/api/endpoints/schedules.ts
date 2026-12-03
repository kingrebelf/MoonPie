/** Scheduled agent tasks (`/api/schedules*`): schedules, their runs, the timing preview, live events and notifications. */
import type {
  Schedule, ScheduleCreate, ScheduleList, ScheduleNotificationList, SchedulePreview, SchedulePreviewRequest, ScheduleRun, ScheduleRunList, ScheduleStreamEvent,
  ScheduleUpdate, SchedulesInfo,
} from '@moonpie/shared';
import { ROUTES, del, get, patch, path, post, sseStream } from './core';
import type { CallOptions } from './core';

export const schedules = {
  /** Limits and capabilities for the editor: server zone, agent modes, the highest permission mode, mail. */
  info: (o?: CallOptions) => get<SchedulesInfo>(ROUTES.schedulesInfo, o),
  list: async (o?: CallOptions): Promise<Schedule[]> => (await get<ScheduleList>(ROUTES.schedules, o)).schedules,
  create: (body: ScheduleCreate) => post<Schedule>(ROUTES.schedules, body),
  get: (id: string, o?: CallOptions) => get<Schedule>(path(ROUTES.schedule, { id }), o),
  /** `task`, `policies` and `notify` replace their whole object; a webhook without `secret` keeps the current one. */
  update: (id: string, body: ScheduleUpdate) => patch<Schedule>(path(ROUTES.schedule, { id }), body),
  remove: (id: string) => del<{ deleted: boolean }>(path(ROUTES.schedule, { id })),
  /** Description, next run times and timing problems (in `issues`; a 400 only for a malformed request). */
  preview: (body: SchedulePreviewRequest, o?: CallOptions) => post<SchedulePreview>(ROUTES.schedulePreview, body, o),
  /** Run now, outside the timing (does not count towards `max_runs`). */
  runNow: (id: string) => post<ScheduleRun>(path(ROUTES.scheduleRunNow, { id }), {}),
  pause: (id: string) => post<Schedule>(path(ROUTES.schedulePause, { id }), {}),
  resume: (id: string) => post<Schedule>(path(ROUTES.scheduleResume, { id }), {}),
  /** Newest first; pass `next_before` of the last page as `before` for the next one. */
  runs: (id: string, q?: { limit?: number; before?: number }, o?: CallOptions) => get<ScheduleRunList>(path(ROUTES.scheduleRuns, { id }), o, { limit: q?.limit, before: q?.before }),
  run: (id: string, runId: string, o?: CallOptions) => get<ScheduleRun>(path(ROUTES.scheduleRun, { id, runId }), o),
  cancelRun: (id: string, runId: string) => post<ScheduleRun>(path(ROUTES.scheduleRunCancel, { id, runId }), {}),
  /** 409 while the run is queued or running. */
  removeRun: (id: string, runId: string) => del<{ deleted: boolean }>(path(ROUTES.scheduleRun, { id, runId })),
  notifications: (o?: CallOptions) => get<ScheduleNotificationList>(ROUTES.scheduleNotifications, o),
  /** Mark these as read; no ids marks all. */
  markRead: (ids?: string[]) => post<{ unread?: number } | undefined>(ROUTES.scheduleNotificationsRead, ids ? { ids } : {}),
  /** Live changes of every schedule this credential sees (SSE events `schedule`, `schedule_deleted`, `run`, `notification`). */
  async *events(o?: CallOptions): AsyncGenerator<ScheduleStreamEvent, void, void> {
    for await (const msg of sseStream<ScheduleStreamEvent>(ROUTES.scheduleEvents, o)) {
      const data = msg.data;
      if (data && typeof data === 'object' && typeof (data as { kind?: unknown }).kind === 'string') yield data;
    }
  },
};
