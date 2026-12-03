import { ROUTES, ScheduleNotificationsReadSchema, type Scope, type ScheduleStreamEvent } from '@moonpie/shared';
import { refuseInIncognito } from '../incognito.js';
import type { Principal } from '../auth/principal.js';
import { credentialWatch, REVALIDATE_MS } from '../auth/revalidate.js';
import type { AppContext } from '../context.js';
import { ApiError, notFound } from '../http/errors.js';
import type { ProfileSelector, RouteContext, RouteDef } from '../http/registry.js';
import type { ScheduleService } from './service.js';

function params(rc: RouteContext): Record<string, string> {
  return (rc.req.params ?? {}) as Record<string, string>;
}

function query(rc: RouteContext): Record<string, string | undefined> {
  return (rc.req.query ?? {}) as Record<string, string | undefined>;
}

function principalOf(rc: RouteContext): Principal {
  if (!rc.principal) throw new ApiError(401, 'unauthorized', 'missing or wrong API key');
  return rc.principal;
}

/** `/api/schedules*` (scope `agents`). Owners and admin keys see every schedule; other credentials their own. */
export function scheduleRoutes(ctx: AppContext, service: () => ScheduleService | null, enabled: () => boolean, profiles: readonly ProfileSelector[], revalidateMs = REVALIDATE_MS): { routes: RouteDef[]; stop(): void } {
  const streams = new Set<() => void>();
  const { watchCredential } = credentialWatch(ctx, revalidateMs);
  const auth = { scope: 'agents' as Scope };
  const svc = (): ScheduleService => {
    const current = service();
    if (!current || !enabled()) throw notFound('scheduled tasks are turned off on this server (schedules.enabled)');
    return current;
  };
  const audit = (rc: RouteContext, action: string, target: string, detail: Record<string, unknown> = {}): void =>
    ctx.audit.record({ action, actor: rc.principal, target, ip: rc.client.ip, detail });
  const schedule = (rc: RouteContext) => svc().require(principalOf(rc), params(rc).id ?? '');

  const routes: RouteDef[] = [
    { method: 'GET', path: ROUTES.schedulesInfo, profiles, auth, handler: (rc) => svc().info(principalOf(rc)) },
    { method: 'GET', path: ROUTES.schedules, profiles, auth, handler: (rc) => ({ schedules: svc().list(principalOf(rc)) }) },
    {
      method: 'POST', path: ROUTES.schedules, profiles, auth, bodyLimit: 1024 * 1024,
      handler: (rc) => {
        refuseInIncognito(rc, 'A schedule');
        const created = svc().create(principalOf(rc), rc.req.body);
        audit(rc, 'schedule.create', created.id, { name: created.name, trigger: created.trigger.type, mode: created.task.permission_mode, project: created.task.project.mode });
        void rc.reply.code(201);
        return created;
      },
    },
    { method: 'POST', path: ROUTES.schedulePreview, profiles, auth, handler: (rc) => svc().preview(rc.req.body) },
    {
      method: 'GET', path: ROUTES.scheduleNotifications, profiles, auth,
      handler: (rc) => svc().notifications(principalOf(rc), query(rc).unread === '1' || query(rc).unread === 'true', Number(query(rc).limit) || 50),
    },
    {
      method: 'POST', path: ROUTES.scheduleNotificationsRead, profiles, auth,
      handler: (rc) => svc().markRead(principalOf(rc), ScheduleNotificationsReadSchema.parse(rc.req.body ?? {}).ids),
    },
    {
      method: 'GET', path: ROUTES.scheduleEvents, profiles, auth, stream: true,
      handler: (rc) => {
        const principal = principalOf(rc);
        const current = svc();
        const raw = rc.reply.raw;
        rc.reply.hijack();
        raw.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        raw.flushHeaders();
        const send = (event: ScheduleStreamEvent): void => {
          if (!raw.writableEnded) raw.write(`event: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`);
        };
        send({ kind: 'hello', time: Date.now() / 1000 });
        const heartbeat = setInterval(() => {
          if (!raw.writableEnded) raw.write(': hb\n\n');
        }, 15_000);
        heartbeat.unref();
        // `sees` asks the credential as it stands now: a key that loses `admin` stops seeing other owners' schedules.
        let viewer = principal;
        const unsubscribe = current.subscribe((owner, event) => {
          if (current.sees(viewer, owner)) send(event);
        });
        let closed = false;
        // A revoked or disabled credential (or one that lost `agents`) stops receiving events within the re-check interval.
        let stopWatch: () => void = () => undefined;
        const close = (): void => {
          if (closed) return;
          closed = true;
          clearInterval(heartbeat);
          stopWatch();
          unsubscribe();
          streams.delete(close);
          if (!raw.writableEnded) raw.end();
        };
        stopWatch = watchCredential(principal, rc.req.raw, 'agents', close, (fresh) => {
          viewer = fresh;
        });
        streams.add(close);
        raw.once('close', close);
        return undefined;
      },
    },
    { method: 'GET', path: ROUTES.schedule, profiles, auth, handler: (rc) => svc().toApi(schedule(rc)) },
    {
      method: 'PATCH', path: ROUTES.schedule, profiles, auth, bodyLimit: 1024 * 1024,
      handler: (rc) => {
        const row = schedule(rc);
        const updated = svc().update(principalOf(rc), row, rc.req.body);
        audit(rc, 'schedule.update', row.id, { fields: Object.keys((rc.req.body ?? {}) as object) });
        return updated;
      },
    },
    {
      method: 'DELETE', path: ROUTES.schedule, profiles, auth,
      handler: (rc) => {
        const row = schedule(rc);
        svc().remove(row);
        audit(rc, 'schedule.delete', row.id, { name: row.name });
        return { deleted: true };
      },
    },
    {
      method: 'POST', path: ROUTES.scheduleRunNow, profiles, auth,
      handler: (rc) => {
        const row = schedule(rc);
        const run = svc().runNow(row);
        audit(rc, 'schedule.run', row.id, { run: run.id });
        void rc.reply.code(202);
        return run;
      },
    },
    {
      method: 'POST', path: ROUTES.schedulePause, profiles, auth,
      handler: (rc) => {
        const row = schedule(rc);
        const updated = svc().setEnabled(principalOf(rc), row, false);
        audit(rc, 'schedule.pause', row.id);
        return updated;
      },
    },
    {
      method: 'POST', path: ROUTES.scheduleResume, profiles, auth,
      handler: (rc) => {
        const row = schedule(rc);
        const updated = svc().setEnabled(principalOf(rc), row, true);
        audit(rc, 'schedule.resume', row.id);
        return updated;
      },
    },
    { method: 'GET', path: ROUTES.scheduleRuns, profiles, auth, handler: (rc) => svc().runs(schedule(rc), query(rc)) },
    { method: 'GET', path: ROUTES.scheduleRun, profiles, auth, handler: (rc) => svc().runToApi(svc().requireRun(schedule(rc), params(rc).runId ?? '')) },
    {
      method: 'POST', path: ROUTES.scheduleRunCancel, profiles, auth,
      handler: (rc) => {
        const row = schedule(rc);
        const run = svc().cancelRun(row, svc().requireRun(row, params(rc).runId ?? ''));
        audit(rc, 'schedule.run_cancel', row.id, { run: run.id });
        return run;
      },
    },
    {
      method: 'DELETE', path: ROUTES.scheduleRun, profiles, auth,
      handler: (rc) => {
        const row = schedule(rc);
        const run = svc().requireRun(row, params(rc).runId ?? '');
        svc().deleteRun(row, run);
        audit(rc, 'schedule.run_delete', row.id, { run: run.id });
        return { deleted: true };
      },
    },
  ];
  return {
    routes,
    stop() {
      for (const close of [...streams]) close();
    },
  };
}
