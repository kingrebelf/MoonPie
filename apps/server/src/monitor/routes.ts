import { MONITOR_USAGE_GROUPS, ROUTES, USAGE_RANGES, type MonitorAlertsResponse, type MonitorAuditResponse, type MonitorRequestRow, type MonitorRequestsResponse, type MonitorUsageGroup, type UsageRange } from '@moonpie/shared';
import { isAdmin, principalAllows } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import type { Param, Row } from '../db/database.js';
import { ApiError } from '../http/errors.js';
import { ADMIN_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { pricesOf } from './config.js';
import { foldLifetime, lifetimeReport } from './lifetime.js';
import { prometheusName, renderPrometheus } from './prometheus.js';
import type { MonitorService } from './service.js';
import { SeriesError } from './store.js';
import { switchesReport } from './switches.js';
import { usageReport } from './usage.js';

function q(rc: RouteContext, name: string): string | undefined {
  const value = (rc.req.query as Record<string, string | string[] | undefined>)[name];
  const first = Array.isArray(value) ? value[0] : value;
  return first === undefined || first === '' ? undefined : first;
}

function bad(message: string): never {
  throw new ApiError(400, 'invalid_request', message);
}

/** An optional integer query parameter within bounds. */
function intParam(rc: RouteContext, name: string, fallback: number, min: number, max: number): number {
  const raw = q(rc, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < min || value > max) bad(`${name} must be a whole number from ${min} to ${max}`);
  return value;
}

/** A time: epoch seconds, epoch milliseconds, or `-<seconds>` / `-15m` / `-6h` / `-7d` relative to now. */
export function parseTime(raw: string, now: number): number | null {
  const relative = /^-(\d+(?:\.\d+)?)([smhd]?)$/.exec(raw);
  if (relative) return now - Number(relative[1]) * { '': 1, s: 1, m: 60, h: 3600, d: 86400 }[relative[2] as '' | 's' | 'm' | 'h' | 'd'];
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return null;
  return value > 1e11 ? value / 1000 : value;
}

export function parseStep(raw: string): number | null {
  const match = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(raw);
  if (!match) return null;
  return Number(match[1]) * { '': 1, s: 1, m: 60, h: 3600, d: 86400 }[match[2] as '' | 's' | 'm' | 'h' | 'd'];
}

const monitorRead = { scope: 'monitor:read' } as const;

export function monitorRoutes(ctx: AppContext, service: MonitorService): RouteDef[] {
  const now = (): number => Date.now() / 1000;
  // Totals of the requests table are kept as a running sum: a full scan once an hour (pruning removes old rows),
  // and in between only the rows added since the last call.
  let requestTotals: { scannedAt: number; cursor: number; value: MonitorRequestsResponse['totals'] } | null = null;
  const requestTotalsNow = (): MonitorRequestsResponse['totals'] => {
    const full = !requestTotals || now() - requestTotals.scannedAt > 3600;
    const cursor = full ? 0 : (requestTotals as NonNullable<typeof requestTotals>).cursor;
    const row = ctx.db.get<{ since: number | null; n: number; failed: number | null; input: number | null; cached: number | null; output: number | null; last: number | null }>(
      'SELECT MIN(time) AS since, COUNT(*) AS n, SUM(status >= 400) AS failed, SUM(prompt_tokens) AS input, SUM(cached_tokens) AS cached, SUM(output_tokens) AS output, MAX(rowid) AS last FROM requests WHERE rowid > ?',
      cursor,
    );
    const base = full ? { since: null, requests: 0, failed: 0, input_tokens: 0, cached_tokens: 0, output_tokens: 0 } : (requestTotals as NonNullable<typeof requestTotals>).value;
    const value = {
      since: base.since ?? row?.since ?? null,
      requests: base.requests + (row?.n ?? 0),
      failed: base.failed + (row?.failed ?? 0),
      input_tokens: base.input_tokens + (row?.input ?? 0),
      cached_tokens: base.cached_tokens + (row?.cached ?? 0),
      output_tokens: base.output_tokens + (row?.output ?? 0),
    };
    requestTotals = { scannedAt: full ? now() : (requestTotals as NonNullable<typeof requestTotals>).scannedAt, cursor: row?.last ?? cursor, value };
    return value;
  };

  const json = (rc: RouteContext, text: string): string => {
    void rc.reply.type('application/json; charset=utf-8');
    return text;
  };

  return [
    {
      method: 'GET',
      path: ROUTES.monitorSnapshot,
      profiles: ADMIN_PROFILES,
      auth: monitorRead,
      handler: async (rc) => {
        await service.freshSnapshot();
        const text = service.snapshotJson();
        if (text === null) throw new ApiError(503, 'model_unavailable', 'the monitor has no sample yet');
        return json(rc, text);
      },
    },
    {
      method: 'GET',
      path: ROUTES.monitorStream,
      profiles: ADMIN_PROFILES,
      auth: monitorRead,
      stream: true,
      handler: async (rc) => {
        await service.freshSnapshot();
        const mode = q(rc, 'full') === '1' || q(rc, 'mode') === 'full' ? 'full' : 'frames';
        if (service.stream.size >= 64) throw new ApiError(503, 'queue_full', 'too many monitor streams are open');
        rc.reply.hijack();
        const res = rc.reply.raw;
        if (!service.stream.add(res, mode)) {
          res.writeHead(503).end();
          return undefined;
        }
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
      path: ROUTES.monitorCatalogue,
      profiles: ADMIN_PROFILES,
      auth: monitorRead,
      handler: () => service.catalogue(),
    },
    {
      method: 'GET',
      path: ROUTES.monitorSeries,
      profiles: ADMIN_PROFILES,
      auth: monitorRead,
      handler: (rc) => {
        const t = now();
        const metrics = (q(rc, 'metric') ?? q(rc, 'metrics') ?? '').split(',').map((name) => name.trim()).filter(Boolean);
        if (metrics.length === 0) bad('metric is required: one or more catalogue names separated by commas');
        const to = parseTime(q(rc, 'to') ?? String(t), t);
        const from = parseTime(q(rc, 'from') ?? '-1h', t);
        if (from === null || to === null) bad('from and to must be epoch seconds, epoch milliseconds, or relative like -15m');
        const stepRaw = q(rc, 'step');
        const step = stepRaw === undefined ? undefined : parseStep(stepRaw);
        if (step === null) bad('step must be a number of seconds, or like 30s, 5m, 1h');
        const labels: Record<string, string> = {};
        for (const pair of (q(rc, 'labels') ?? '').split(',').filter(Boolean)) {
          const eq = pair.indexOf('=');
          if (eq <= 0) bad('labels must look like gpu=0 or gpu=0,model=x');
          labels[pair.slice(0, eq)] = pair.slice(eq + 1);
        }
        try {
          return service.store.series({ metrics, labels, from: from as number, to: Math.min(to as number, t + 60), step }, service.metricDefs(), t);
        } catch (error) {
          if (error instanceof SeriesError) bad(error.message);
          throw error;
        }
      },
    },
    {
      method: 'GET',
      path: ROUTES.monitorUsage,
      profiles: ADMIN_PROFILES,
      auth: monitorRead,
      handler: (rc) => {
        const range = (q(rc, 'range') ?? '24h') as UsageRange;
        const group = (q(rc, 'group') ?? 'key') as MonitorUsageGroup;
        if (!USAGE_RANGES.includes(range)) bad(`range must be one of ${USAGE_RANGES.join(', ')}`);
        if (!MONITOR_USAGE_GROUPS.includes(group)) bad(`group must be one of ${MONITOR_USAGE_GROUPS.join(', ')}`);
        return usageReport(ctx.db, range, group, now());
      },
    },
    {
      method: 'GET',
      path: ROUTES.monitorRequests,
      profiles: ADMIN_PROFILES,
      auth: monitorRead,
      handler: (rc): MonitorRequestsResponse => {
        const limit = intParam(rc, 'limit', 50, 1, 500);
        const where: string[] = [];
        const params: Param[] = [];
        const before = q(rc, 'before');
        if (before !== undefined) {
          const value = Number(before);
          if (!Number.isFinite(value)) bad('before must be a time in epoch seconds');
          where.push('r.time < ?');
          params.push(value);
        }
        for (const [name, column] of [['key_id', 'r.key_id'], ['model', 'r.model'], ['route', 'r.route'], ['class', 'r.class']] as const) {
          const value = q(rc, name);
          if (value === undefined) continue;
          if (value.length > 200) bad(`${name} is too long`);
          where.push(`${column} = ?`);
          params.push(value);
        }
        const status = q(rc, 'status');
        if (status === 'error') where.push('r.status >= 400');
        else if (status === 'ok') where.push('r.status < 400');
        else if (status !== undefined) bad('status must be ok or error');
        const stored = ctx.config.settings.logging.store_bodies;
        // Prompts leave the server only for an admin, only when asked for, and only when the owner turned logging on.
        const bodies = q(rc, 'bodies') === '1' && stored && !!rc.principal && principalAllows(rc.principal, 'admin');
        if (q(rc, 'bodies') === '1' && !bodies) {
          throw new ApiError(403, 'forbidden', stored ? 'request bodies need the admin scope' : 'request bodies are not stored (settings.logging.store_bodies is off)');
        }
        const rows = ctx.db.all<Row>(
          `SELECT r.id, r.time, r.key_id, r.user_id, r.model, r.route, r.kind, r.class, r.status, r.stream, r.queue_wait_ms, r.ttft_ms, r.duration_ms,
                  r.prompt_tokens, r.cached_tokens, r.output_tokens, r.tokens_per_s, r.finish_reason, r.error, r.replica, r.batch_id, r.incognito,
                  ${bodies ? 'r.request_body, r.response_body,' : ''} k.name AS key_name, u.username AS user_name
           FROM requests r LEFT JOIN api_keys k ON k.id = r.key_id LEFT JOIN users u ON u.id = r.user_id
           ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY r.time DESC LIMIT ?`,
          ...params,
          limit + 1,
        );
        const page = rows.slice(0, limit).map((row) => ({ ...row, stream: row.stream === 1, incognito: row.incognito === 1 }) as unknown as MonitorRequestRow);
        const totals = requestTotalsNow();
        const last = page[page.length - 1];
        return { requests: page, next_before: rows.length > limit && last ? last.time : null, bodies_logged: stored, totals };
      },
    },
    {
      method: 'GET',
      path: ROUTES.monitorSwitches,
      profiles: ADMIN_PROFILES,
      auth: monitorRead,
      handler: (rc) => {
        const t = now();
        const since = parseTime(q(rc, 'since') ?? '-30d', t);
        if (since === null) bad('since must be epoch seconds or relative like -7d');
        return switchesReport(ctx.db, { since: since as number, limit: intParam(rc, 'limit', 200, 1, 2000) });
      },
    },
    {
      method: 'GET',
      path: ROUTES.monitorLifetime,
      profiles: ADMIN_PROFILES,
      auth: monitorRead,
      handler: () => {
        // Fold what happened since the sampler last did, so the totals include the request that just finished.
        foldLifetime(ctx.db, now());
        return lifetimeReport(ctx.db, pricesOf(service.config()), service.energy(), now());
      },
    },
    {
      method: 'GET',
      path: ROUTES.monitorAudit,
      profiles: ADMIN_PROFILES,
      auth: monitorRead,
      handler: (rc): MonitorAuditResponse => {
        const before = q(rc, 'before');
        if (before !== undefined && !/^\d+$/.test(before)) bad('before must be an audit entry id');
        const action = q(rc, 'action');
        const actor = q(rc, 'actor');
        if ((action?.length ?? 0) > 100 || (actor?.length ?? 0) > 100) bad('action and actor are limited to 100 characters');
        const page = ctx.audit.list({ limit: intParam(rc, 'limit', 100, 1, 1000), before: before === undefined ? undefined : Number(before), action, actor });
        // `monitor:read` (viewers, dashboards) sees who did what and when, not whom it was done to or from where:
        // targets and client addresses are for admins.
        if (rc.principal && isAdmin(rc.principal)) return page;
        return { ...page, entries: page.entries.map((entry) => ({ ...entry, target: null, ip: null })) };
      },
    },
    {
      method: 'GET',
      path: ROUTES.monitorAlerts,
      profiles: ADMIN_PROFILES,
      auth: monitorRead,
      handler: (): MonitorAlertsResponse => {
        const config = service.config().alerts;
        return { firing: service.alerts.firing(), history: service.alerts.allHistory(), rules: service.alerts.describe(config), webhook_configured: !!config.webhook_url };
      },
    },
    {
      method: 'GET',
      path: ROUTES.monitorStorage,
      profiles: ADMIN_PROFILES,
      auth: monitorRead,
      // Folder names and file paths tell more about the machine than a dashboard should know: admins only.
      handler: (rc) => service.storage.report({ details: !!rc.principal && isAdmin(rc.principal), start: true }),
    },
    {
      method: 'POST',
      path: ROUTES.monitorStorageScan,
      profiles: ADMIN_PROFILES,
      auth: { scope: 'admin' },
      handler: (rc) => {
        if (service.storage.startScan()) ctx.audit.record({ action: 'monitor.storage_scan', actor: rc.principal, ip: rc.client.ip });
        return service.storage.report({ details: true });
      },
    },
    {
      method: 'GET',
      path: ROUTES.prometheus,
      // Operational data (GPU, host, queue and key activity): `full` listeners only, like the rest of the monitor.
      // ARCHITECTURE section 4: a `public-api` listener serves `/v1/*` and `/health`, nothing else.
      profiles: ADMIN_PROFILES,
      auth: monitorRead,
      handler: async (rc) => {
        await service.freshSnapshot();
        const routes = [...service.routeStats.totals.entries()];
        const text = renderPrometheus(service.points(), service.metricDefs(), [
          { name: 'moonpie_build_info', help: 'Server version', type: 'gauge', samples: [{ labels: { version: ctx.version }, value: 1 }] },
          { name: 'moonpie_start_time_seconds', help: 'When the server started', type: 'gauge', samples: [{ value: Math.round(ctx.startedAt) }] },
          {
            name: prometheusName('http.requests_total'),
            help: 'HTTP requests handled, by route and status class',
            type: 'counter',
            samples: routes.flatMap(([route, counts]) => [
              { labels: { route, class: 'ok' }, value: counts.requests - counts.e4 - counts.e5 },
              { labels: { route, class: '4xx' }, value: counts.e4 },
              { labels: { route, class: '5xx' }, value: counts.e5 },
            ]),
          },
          { name: prometheusName('auth.rate_limit_hits_total'), help: '429 answers from the rate limiter', type: 'counter', samples: [{ value: service.rateLimits.total }] },
        ]);
        void rc.reply.type('text/plain; version=0.0.4; charset=utf-8');
        return text;
      },
    },
  ];
}
