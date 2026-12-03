/**
 * The `watchdog` extension (docs/WATCHDOG.md): health checks on a schedule, incidents with log excerpts, and
 * notifications by email, webhook, push topic, chat, web UI and desktop app. Its rules run inside the monitor's alert
 * engine, so it needs the monitor extension (registered before it).
 */
import { z } from 'zod';
import { WATCHDOG_ROUTES, WatchdogConfigSchema, type WatchdogConfig } from '@moonpie/shared';
import { audit, param, parseBody, query, requireOwnerSession } from '../admin/helpers.js';
import type { AppContext, ServerExtension } from '../context.js';
import { ApiError } from '../http/errors.js';
import { ADMIN_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { monitorHooks } from '../monitor/hooks.js';
import { bandwidthGuard } from '../util/bandwidth.js';
import { PushTopic } from './push.js';
import { WatchdogService, type WatchdogServiceOptions } from './service.js';

export { WatchdogService } from './service.js';

/** `secrets/watchdog-push-topic`: the push topic's name, sealed. Whoever knows it can read the alerts. */
export const PUSH_TOPIC_SECRET = 'watchdog-push-topic';

let warned: unknown = null;
const cache = new WeakMap<object, WatchdogConfig>();

/** The validated `watchdog` section (cached per config version); an invalid edit keeps the defaults and logs why. */
export function watchdogConfig(ctx: Pick<AppContext, 'config' | 'log'>): WatchdogConfig {
  const value = ctx.config.value as Record<string, unknown>;
  const cached = cache.get(value);
  if (cached) return cached;
  const raw = value.watchdog;
  const parsed = WatchdogConfigSchema.safeParse(raw ?? {});
  let result: WatchdogConfig;
  if (parsed.success) result = parsed.data;
  else {
    if (warned !== raw) {
      warned = raw;
      ctx.log.error({ issues: parsed.error.issues.slice(0, 5) }, 'config.watchdog is invalid; using the defaults');
    }
    result = WatchdogConfigSchema.parse({});
  }
  cache.set(value, result);
  return result;
}

const MuteBody = z.object({ id: z.string().min(1).max(300), minutes: z.number().int().min(1).max(525_600).nullable().default(60) }).strict();
const TestBody = z.object({ channel: z.enum(['web', 'desktop', 'email', 'webhook', 'chat', 'push']).optional() }).strict();

export function watchdogRoutes(ctx: AppContext, service: () => WatchdogService, topic: { get: () => string | null; rotate: () => string }): RouteDef[] {
  const read = { scope: 'monitor:read' } as const;
  const admin = { scope: 'admin' } as const;
  const actor = (rc: RouteContext): string => (rc.principal?.kind === 'session' ? `user:${rc.principal.user.username}` : rc.principal?.kind === 'key' ? `key:${rc.principal.key.id}` : 'system');
  const pushUrl = (name: string): { topic: string; server: string | null; url: string | null } => {
    const base = ctx.config.settings.mail.base_url.trim().replace(/\/+$/, '');
    return { topic: name, server: base ? `${base}/ntfy` : null, url: base ? `${base}/ntfy/${name}` : null };
  };
  const ntfy = (format: 'json' | 'sse') => (rc: RouteContext) => {
    const svc = service();
    const name = param(rc, 'topic');
    // Off, or a wrong topic: the same 404, so a guess learns nothing.
    if (!watchdogConfig(ctx).notify.push.enabled || !svc.push.matches(name)) throw new ApiError(404, 'not_found', 'not found');
    const now = svc.now();
    const backlog = svc.push.since(query(rc, 'since'), now);
    if (query(rc, 'poll') === '1' || query(rc, 'poll') === 'true') {
      void rc.reply.header('Cache-Control', 'no-store').type('application/x-ndjson');
      return backlog.map((message) => JSON.stringify(message)).join('\n') + (backlog.length ? '\n' : '');
    }
    rc.reply.hijack();
    svc.push.streams.add(rc.reply.raw, format, backlog);
    return undefined;
  };
  return [
    { method: 'GET', path: WATCHDOG_ROUTES.status, profiles: ADMIN_PROFILES, auth: read, handler: () => service().status() },
    {
      method: 'POST',
      path: WATCHDOG_ROUTES.run,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: () => service().runNow(),
    },
    {
      method: 'GET',
      path: WATCHDOG_ROUTES.incidents,
      profiles: ADMIN_PROFILES,
      auth: read,
      handler: (rc) => {
        const state = query(rc, 'state');
        if (state !== undefined && state !== 'open' && state !== 'resolved') throw new ApiError(400, 'invalid_request', 'state: open or resolved');
        const limit = Math.min(200, Math.max(1, Number(query(rc, 'limit') ?? 50) || 50));
        const before = query(rc, 'before') === undefined ? undefined : Number(query(rc, 'before'));
        const incidents = service().store.list({ state: state as 'open' | 'resolved' | undefined, limit, before: Number.isFinite(before) ? before : undefined });
        return { incidents: incidents.map(({ excerpts: _excerpts, ...rest }) => rest), next_before: incidents.length === limit ? (incidents.at(-1)?.opened_at ?? null) : null };
      },
    },
    {
      method: 'GET',
      path: WATCHDOG_ROUTES.incident,
      profiles: ADMIN_PROFILES,
      auth: read,
      handler: (rc) => {
        const incident = service().store.get(param(rc, 'id'));
        if (!incident) throw new ApiError(404, 'not_found', 'no such incident');
        return incident;
      },
    },
    {
      method: 'POST',
      path: WATCHDOG_ROUTES.ack,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const id = param(rc, 'id');
        const svc = service();
        if (!svc.store.get(id)) throw new ApiError(404, 'not_found', 'no such incident');
        svc.store.acknowledge(id, actor(rc), service().now());
        audit(ctx, rc, 'watchdog.ack', id);
        return svc.store.get(id);
      },
    },
    { method: 'GET', path: WATCHDOG_ROUTES.mutes, profiles: ADMIN_PROFILES, auth: read, handler: () => ({ mutes: service().store.mutes(service().now()) }) },
    {
      method: 'POST',
      path: WATCHDOG_ROUTES.mutes,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const body = parseBody(MuteBody, rc.req.body ?? {});
        const now = service().now();
        service().store.mute(body.id, body.minutes === null ? null : now + body.minutes * 60, actor(rc), now);
        audit(ctx, rc, 'watchdog.mute', body.id, { minutes: body.minutes });
        return { mutes: service().store.mutes(now) };
      },
    },
    {
      method: 'DELETE',
      path: WATCHDOG_ROUTES.mute,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const id = param(rc, 'id');
        if (!service().store.unmute(id)) throw new ApiError(404, 'not_found', 'not muted');
        audit(ctx, rc, 'watchdog.unmute', id);
        return { mutes: service().store.mutes(service().now()) };
      },
    },
    {
      method: 'POST',
      path: WATCHDOG_ROUTES.test,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc) => {
        const body = parseBody(TestBody, rc.req.body ?? {});
        audit(ctx, rc, 'watchdog.test', body.channel ?? 'all');
        return { results: await service().notifier.test(body.channel) };
      },
    },
    {
      method: 'GET',
      path: WATCHDOG_ROUTES.events,
      profiles: ADMIN_PROFILES,
      auth: read,
      stream: true,
      handler: (rc) => {
        rc.reply.hijack();
        const res = rc.reply.raw;
        service().events.add(res, 'sse');
        // A stream must not outlive the session that opened it.
        if (rc.principal?.kind === 'session') {
          const timer = setTimeout(() => res.end(), Math.min(2 ** 31 - 1, Math.max(0, rc.principal.expiresAt * 1000 - Date.now())));
          timer.unref();
          res.once('close', () => clearTimeout(timer));
        }
        return undefined;
      },
    },
    {
      method: 'GET',
      path: WATCHDOG_ROUTES.push,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      handler: (rc) => {
        requireOwnerSession(rc, 'only a signed-in owner can see the push topic');
        const name = topic.get() ?? topic.rotate();
        return { enabled: watchdogConfig(ctx).notify.push.enabled, ...pushUrl(name) };
      },
    },
    {
      method: 'POST',
      path: WATCHDOG_ROUTES.push,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      handler: (rc) => {
        requireOwnerSession(rc, 'only a signed-in owner can change the push topic');
        const name = topic.rotate();
        service().push.streams.close();
        audit(ctx, rc, 'watchdog.push_topic_rotated', null);
        return { enabled: watchdogConfig(ctx).notify.push.enabled, ...pushUrl(name) };
      },
    },
    { method: 'GET', path: WATCHDOG_ROUTES.bandwidth, profiles: ADMIN_PROFILES, auth: admin, handler: () => bandwidthGuard(ctx.config).status() },
    // The push topic, ntfy-compatible: no credential, the topic name is the secret. Only on `full` listeners.
    { method: 'GET', path: '/ntfy/:topic/json', profiles: ADMIN_PROFILES, auth: 'public', stream: true, handler: ntfy('json') },
    { method: 'GET', path: '/ntfy/:topic/sse', profiles: ADMIN_PROFILES, auth: 'public', stream: true, handler: ntfy('sse') },
  ];
}

export interface WatchdogExtension extends ServerExtension {
  service(): WatchdogService | null;
}

/** The watchdog extension. `deps` are test hooks (fake probes, clock, no timers). */
export function createWatchdogExtension(deps: Partial<Pick<WatchdogServiceOptions, 'probes' | 'notifier' | 'now'>> & { timers?: boolean } = {}): WatchdogExtension {
  let service: WatchdogService | null = null;
  let stopAlerts: (() => void) | null = null;
  const need = (): WatchdogService => {
    if (!service) throw new ApiError(503, 'internal_error', 'the watchdog is not running');
    return service;
  };
  return {
    name: 'watchdog',
    configSchema: { section: 'watchdog', schema: WatchdogConfigSchema },
    service: () => service,
    register(ctx: AppContext) {
      const hooks = monitorHooks(ctx);
      const topic = {
        get: (): string | null => {
          const sealed = ctx.secrets.read(PUSH_TOPIC_SECRET);
          if (!sealed) return null;
          try {
            return ctx.secrets.open(sealed);
          } catch {
            return null;
          }
        },
        rotate: (): string => {
          const name = PushTopic.newTopic();
          ctx.secrets.write(PUSH_TOPIC_SECRET, ctx.secrets.seal(name));
          return name;
        },
      };
      let topicCache: { at: number; name: string | null } = { at: 0, name: null };
      service = new WatchdogService({
        ctx,
        config: () => watchdogConfig(ctx),
        monitor: () => hooks.monitor,
        // Read at most every 10 s: the topic is checked on each push request.
        topic: () => {
          if (Date.now() - topicCache.at > 10_000) topicCache = { at: Date.now(), name: topic.get() };
          return topicCache.name;
        },
        ...deps,
      });
      for (const rule of service.rules) hooks.registerAlertRule(rule);
      stopAlerts = hooks.onAlert((alert) => service?.onAlert(alert));
      ctx.routes.addAll(watchdogRoutes(ctx, need, {
        get: topic.get,
        rotate: () => {
          const name = topic.rotate();
          topicCache = { at: Date.now(), name };
          return name;
        },
      }));
    },
    start() {
      if (deps.timers !== false) service?.start();
    },
    async stop() {
      stopAlerts?.();
      await service?.stop();
    },
  };
}
