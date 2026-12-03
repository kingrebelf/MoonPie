/** IPC handlers of the schedule channels (shared/schedules-api.ts): local ones here, server ones over HTTP. */
import { BUILTIN_TOOL_NAMES } from '@moonpie/harness';
import type { ScheduleChannel, ScheduleTarget } from '../shared/schedules-api.js';
import { AppError } from './context.js';
import type { Handlers } from './ipc.js';
import type { LocalSchedules } from './schedules.js';
import type { ServerAuth } from './server-api.js';
import { serverSchedules, watchServerSchedules, type ServerSchedules, type ScheduleStreamState } from './server-schedules.js';

export interface ScheduleHandlerDeps {
  /** Null until the local schedules are loaded. */
  local: () => LocalSchedules;
  auth: (serverId: string) => ServerAuth;
  /** Open (or register once) a server-hosted session in the Sessions screen; returns the app's session id. */
  followServerSession: (input: { serverId: string; sessionId: string; projectId: string; title: string }) => Promise<string>;
  /** Override for tests. */
  server?: (auth: ServerAuth) => ServerSchedules;
  /** Tell the renderer about a server's schedule changes (`schedules.watch`). */
  emit?: (event: { type: 'schedules.changed'; serverId: string; scheduleId?: string; runId?: string } | { type: 'schedules.stream'; serverId: string; state: ScheduleStreamState }) => void;
  /** Override for tests. */
  watch?: typeof watchServerSchedules;
}

export function scheduleHandlers(deps: ScheduleHandlerDeps): Pick<Handlers, ScheduleChannel> {
  const srv = (t: Extract<ScheduleTarget, { where: 'server' }>) => (deps.server ?? serverSchedules)(deps.auth(t.serverId));
  const local = deps.local;
  // One watched server at a time: the one the Schedules screen shows.
  let watching: { serverId: string; close(): void } | null = null;
  return {
    'schedules.watch': ({ serverId }) => {
      if (watching && watching.serverId === serverId) return;
      watching?.close();
      watching = null;
      if (!serverId || !deps.emit) return;
      const emit = deps.emit;
      const handle = (deps.watch ?? watchServerSchedules)(deps.auth(serverId), {
        onChange: (change) => emit({ type: 'schedules.changed', serverId, ...change }),
        onState: (state) => emit({ type: 'schedules.stream', serverId, state }),
      });
      watching = { serverId, close: () => handle.close() };
    },
    'schedules.info': ({ target }) => (target.where === 'local' ? local().info() : srv(target).info()),
    'schedules.list': ({ target }) => (target.where === 'local' ? { schedules: local().list() } : srv(target).list()),
    'schedules.tools': ({ target }) => (target.where === 'local' ? { tools: [...BUILTIN_TOOL_NAMES], templates: [] } : srv(target).agentTools()),
    'schedules.get':({ target, id }) => (target.where === 'local' ? local().get(id) : srv(target).get(id)),
    'schedules.create': ({ target, schedule, env, serverId, confirmBypass }) => {
      if (target.where === 'server') return srv(target).create(schedule);
      if (!env) throw new AppError('invalid_request', 'Pick where the schedule runs: a folder on this computer or an SSH host.');
      return local().create({ schedule, env, serverId: serverId ?? null, ...(confirmBypass !== undefined ? { confirmBypass } : {}) });
    },
    'schedules.update': ({ target, id, patch, env, serverId, confirmBypass }) => {
      if (target.where === 'server') return srv(target).update(id, patch);
      return local().update(id, { patch, ...(env ? { env } : {}), ...(serverId !== undefined ? { serverId } : {}), ...(confirmBypass !== undefined ? { confirmBypass } : {}) });
    },
    'schedules.remove': ({ target, id }) => (target.where === 'local' ? local().remove(id) : srv(target).remove(id)),
    'schedules.pause': ({ target, id }) => (target.where === 'local' ? local().pause(id) : srv(target).pause(id)),
    'schedules.resume': ({ target, id }) => (target.where === 'local' ? local().resume(id) : srv(target).resume(id)),
    'schedules.runNow': ({ target, id }) => (target.where === 'local' ? local().runNow(id) : srv(target).runNow(id)),
    'schedules.preview': ({ target, request }) => (target.where === 'local' ? local().preview(request) : srv(target).preview(request)),
    'schedules.runs': ({ target, id, limit, before }) =>
      target.where === 'local' ? local().runs(id, limit, before) : srv(target).runs(id, { ...(limit !== undefined ? { limit } : {}), ...(before !== undefined ? { before } : {}) }),
    'schedules.run': ({ target, id, runId }) => (target.where === 'local' ? local().run(id, runId) : srv(target).run(id, runId)),
    'schedules.deleteRun': ({ target, id, runId }) => (target.where === 'local' ? local().deleteRun(id, runId) : srv(target).deleteRun(id, runId)),
    'schedules.cancelRun': ({ target, id, runId }) => (target.where === 'local' ? local().cancelRun(id, runId) : srv(target).cancelRun(id, runId)),
    'schedules.notifications': ({ target }) => (target.where === 'local' ? local().notificationList() : srv(target).notifications()),
    'schedules.markRead': ({ target, ids }) => (target.where === 'local' ? local().markRead(ids) : srv(target).markRead(ids)),
    'schedules.openSession': async ({ target, sessionId, projectId, title }) => {
      if (target.where === 'local') return { sessionId };
      if (!projectId) throw new AppError('invalid_request', 'That run has no project to open.');
      return { sessionId: await deps.followServerSession({ serverId: target.serverId, sessionId, projectId, title: title ?? 'Scheduled run' }) };
    },
  };
}
