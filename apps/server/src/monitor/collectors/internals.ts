import type {
  MonitorAuth,
  MonitorFleet,
  MonitorGenerators,
  MonitorLlm,
  MonitorLlmReplica,
  MonitorPool,
  MonitorQueue,
  MonitorService,
  MonitorTunnel,
  PoolSnapshot,
  PoolSwitch,
  PriorityClass,
} from '@moonpie/shared';
import type { AppContext } from '../../context.js';
import type { Row } from '../../db/database.js';
import type { RouteContext } from '../../http/registry.js';
import type { GuardedFetchOptions, GuardedResponse } from '../../util/ssrf.js';
import type { MonitorHooks } from '../hooks.js';
import type { LlamaScraper, ScrapeTarget } from './llama.js';
import { percentile, round } from './types.js';

const WINDOW_S = 300;

export interface RecentRequests {
  /** Per model: queue waits (ms) of requests in the window. */
  waits: Map<string, number[]>;
  ttfts: number[];
  /** Prompt tokens each LLM call had to read (not served from the prompt cache). */
  uncached: number[];
  requests: number;
  errors: number;
  prompt: number;
  cached: number;
  output: number;
  /** Tokens of requests that finished in the last 10 seconds, for the fallback rate. */
  recentPrompt: number;
  recentOutput: number;
}

/** One pass over the last five minutes of the `requests` table (indexed by time). */
export function recentRequests(ctx: Pick<AppContext, 'db'>, now: number): RecentRequests {
  const rows = ctx.db.all<Row & { time: number; model: string | null; status: number; queue_wait_ms: number; ttft_ms: number | null; prompt_tokens: number; cached_tokens: number; output_tokens: number }>(
    "SELECT time, model, status, queue_wait_ms, ttft_ms, prompt_tokens, cached_tokens, output_tokens FROM requests WHERE time >= ? AND kind != 'count_tokens' ORDER BY time DESC LIMIT 20000",
    now - WINDOW_S,
  );
  const out: RecentRequests = { waits: new Map(), ttfts: [], uncached: [], requests: rows.length, errors: 0, prompt: 0, cached: 0, output: 0, recentPrompt: 0, recentOutput: 0 };
  for (const row of rows) {
    if (row.status >= 400) out.errors += 1;
    if (row.ttft_ms !== null) out.ttfts.push(row.ttft_ms);
    if (row.status < 400 && row.prompt_tokens + row.cached_tokens > 0) out.uncached.push(row.prompt_tokens);
    const model = row.model ?? 'unknown';
    const waits = out.waits.get(model) ?? [];
    waits.push(row.queue_wait_ms);
    out.waits.set(model, waits);
    out.prompt += row.prompt_tokens;
    out.cached += row.cached_tokens;
    out.output += row.output_tokens;
    if (row.time >= now - 10) {
      out.recentPrompt += row.prompt_tokens;
      out.recentOutput += row.output_tokens;
    }
  }
  return out;
}

/**
 * Per model: how long (ms) the generator jobs that started running in the last five minutes waited since they were
 * submitted (queueing plus model loading). Uses the `jobs(state, created_at)` index: only jobs created in the last
 * day are looked at, which covers every queue limit (`settings.queue.max_wait_s`).
 */
export function recentJobWaits(ctx: Pick<AppContext, 'db'>, now: number): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const row of ctx.db.all<Row & { model: string; created_at: number; started_at: number }>(
    `SELECT model, created_at, started_at FROM jobs
     WHERE state IN ('running','succeeded','failed','cancelled') AND created_at >= ? AND started_at >= ? ORDER BY created_at DESC LIMIT 20000`,
    now - 86400,
    now - WINDOW_S,
  )) {
    const waits = out.get(row.model) ?? [];
    waits.push(Math.max(0, (row.started_at - row.created_at) * 1000));
    out.set(row.model, waits);
  }
  return out;
}

/** Where each replica's llama-server answers `/metrics` and `/slots`. */
export function scrapeTargets(ctx: Pick<AppContext, 'replicas' | 'models'>): ScrapeTarget[] {
  const targets: ScrapeTarget[] = [];
  for (const replica of ctx.replicas.listReplicas()) {
    if (replica.state !== 'ready' && replica.state !== 'draining') continue;
    if (replica.type === 'llama-server') {
      // Our replicas take their own key on every endpoint but /health.
      if (replica.port) targets.push({ id: replica.id, url: `http://127.0.0.1:${replica.port}`, authorization: ctx.replicas.authorizationFor(replica.id) });
    } else {
      const model = ctx.models.all().find((entry) => entry.id === replica.model);
      if (model?.type === 'external') targets.push({ id: replica.id, url: model.url });
    }
  }
  return targets;
}

export function llmSection(ctx: Pick<AppContext, 'replicas' | 'queue' | 'models'>, scraper: LlamaScraper, recent: RecentRequests): MonitorLlm {
  const snapshots = ctx.replicas.listReplicas();
  let tokensIn = 0;
  let tokensOut = 0;
  let upstream = false;
  let windowPrompt = 0;
  let windowCached = 0;
  const fills: number[] = [];
  let slotsKnown = false;
  let reading = false;
  let generating = false;
  const replicas: MonitorLlmReplica[] = snapshots.map((replica) => {
    const stats = scraper.get(replica.id);
    if (stats && stats.tokens_in_per_s !== null && stats.metrics_age_s !== null && stats.metrics_age_s < 30) {
      upstream = true;
      tokensIn += Math.max(0, stats.tokens_in_per_s);
      tokensOut += Math.max(0, stats.tokens_out_per_s ?? 0);
      windowPrompt += stats.window_prompt;
      windowCached += stats.window_cached;
    }
    if (stats?.slots) {
      slotsKnown = true;
      for (const slot of stats.slots) {
        if (slot.state === 'idle') continue;
        if (slot.ctx_max > 0) fills.push(slot.ctx_used / slot.ctx_max);
        if (slot.state === 'reading') reading = true;
        else generating = true;
      }
    }
    return {
      id: replica.id,
      model: replica.model,
      gpu: replica.gpu,
      state: replica.state,
      healthy: replica.healthy,
      slots_busy: replica.busy,
      slots_total: replica.capacity,
      tokens_in_per_s: stats?.tokens_in_per_s ?? null,
      tokens_out_per_s: stats?.tokens_out_per_s ?? null,
      slots: stats?.slots ?? null,
      load_s: replica.load_s,
      restarts: replica.restarts,
    };
  });
  const ready = snapshots.filter((replica) => replica.state === 'ready' || replica.state === 'draining');
  const busy = ready.reduce((sum, replica) => sum + replica.busy, 0);
  const total = ready.reduce((sum, replica) => sum + replica.capacity, 0);
  const queued = ctx.queue.snapshot(ctx.models.list().map((model) => model.id)).reduce((sum, queue) => sum + queue.waiting, 0);
  if (!upstream) {
    tokensIn = recent.recentPrompt / 10;
    tokensOut = recent.recentOutput / 10;
  }
  const hitTokens = upstream ? { prompt: windowPrompt, cached: windowCached } : { prompt: recent.prompt, cached: recent.cached };
  let state: MonitorLlm['state'] = 'idle';
  if (ready.length === 0) state = queued > 0 ? 'queued' : 'unloaded';
  else if (generating || (busy > 0 && tokensOut > 0)) state = 'generating';
  else if (reading || busy > 0) state = 'reading';
  else if (queued > 0) state = 'queued';
  return {
    state,
    tokens_in_per_s: round(tokensIn, 1),
    tokens_out_per_s: round(tokensOut, 1),
    ttft_ms_p50: percentile(recent.ttfts, 50),
    ttft_ms_p95: percentile(recent.ttfts, 95),
    slots_busy: busy,
    slots_total: total,
    context_fill: slotsKnown ? (fills.length ? round(fills.reduce((a, b) => a + b, 0) / fills.length, 4) : 0) : null,
    context_fill_max: slotsKnown ? (fills.length ? round(Math.max(...fills), 4) : 0) : null,
    prompt_uncached_tokens_p90: percentile(recent.uncached, 90),
    cache_hit_ratio: hitTokens.prompt + hitTokens.cached > 0 ? round(hitTokens.cached / (hitTokens.prompt + hitTokens.cached), 4) : null,
    requests_per_min: round(recent.requests / (WINDOW_S / 60), 2),
    errors_per_min: round(recent.errors / (WINDOW_S / 60), 2),
    queued,
    rate_source: upstream ? 'upstream' : 'requests',
    replicas,
  };
}

const roundOrNull = (value: number | null): number | null => (value === null ? null : Math.round(value));

const NO_CLASSES: Record<PriorityClass, number> = { interactive: 0, standard: 0, batch: 0 };

export function queueSection(ctx: Pick<AppContext, 'queue' | 'models'>, pool: PoolSnapshot | null, recent: RecentRequests, jobWaits: ReadonlyMap<string, number[]> = new Map()): MonitorQueue[] {
  const queues: MonitorQueue[] = ctx.queue.snapshot(ctx.models.list().map((model) => model.id)).map((queue) => {
    const waits = recent.waits.get(queue.model) ?? [];
    return {
      model: queue.model,
      kind: 'llm',
      waiting: queue.waiting,
      running: queue.running,
      waiting_by_class: queue.waiting_by_class,
      capacity: queue.capacity,
      free_slots: queue.free_slots,
      oldest_wait_s: round(queue.oldest_wait_s, 1),
      wait_ms_p50: percentile(waits, 50),
      wait_ms_p95: percentile(waits, 95),
      waiting_reason: queue.waiting > 0 ? (pool?.decisions?.find((entry) => entry.model === queue.model)?.reason ?? null) : null,
    };
  });
  const known = new Set(queues.map((queue) => queue.model));
  for (const queue of pool?.queues ?? []) {
    if (known.has(queue.model)) continue;
    const replicas = pool?.replicas.filter((replica) => replica.model === queue.model) ?? [];
    const capacity = replicas.reduce((sum, replica) => sum + replica.capacity, 0);
    const waits = jobWaits.get(queue.model) ?? [];
    queues.push({
      model: queue.model,
      kind: replicas[0]?.kind ?? 'generator',
      waiting: queue.waiting,
      running: queue.running,
      waiting_by_class: queue.waiting_by_class ?? { ...NO_CLASSES },
      capacity: queue.capacity ?? (replicas.length ? capacity : null),
      free_slots: queue.free_slots ?? (replicas.length ? Math.max(0, capacity - replicas.reduce((sum, replica) => sum + replica.busy, 0)) : null),
      oldest_wait_s: round(queue.oldest_wait_s, 1),
      wait_ms_p50: roundOrNull(percentile(waits, 50)),
      wait_ms_p95: roundOrNull(percentile(waits, 95)),
      waiting_reason: queue.waiting_reason ?? null,
    });
  }
  return queues;
}

function looksLikePoolSnapshot(value: unknown): value is PoolSnapshot {
  const v = value as Partial<PoolSnapshot> | null;
  return !!v && typeof v === 'object' && Array.isArray(v.gpus) && Array.isArray(v.replicas) && Array.isArray(v.queues);
}

/**
 * The pool's snapshot: from the provider the pool extension registered, else by calling its `GET /api/pool` handler
 * in-process. Null when there is no pool extension, or when either way fails.
 */
export async function readPool(ctx: Pick<AppContext, 'routes'>, hooks: MonitorHooks): Promise<PoolSnapshot | null> {
  try {
    if (hooks.pool) {
      const snapshot = hooks.pool();
      return looksLikePoolSnapshot(snapshot) ? snapshot : null;
    }
    const def = ctx.routes.list().find((route) => route.method === 'GET' && route.path === '/api/pool');
    if (!def) return null;
    const rc = { req: { query: {}, params: {}, headers: {} }, reply: null, principal: null, client: { ip: '127.0.0.1', peerLoopback: true, forwarded: false, https: false }, requestId: 'monitor', profile: 'full', listener: 'internal' };
    const result = await def.handler(rc as unknown as RouteContext);
    return looksLikePoolSnapshot(result) ? result : null;
  } catch {
    return null;
  }
}

export function poolSection(ctx: Pick<AppContext, 'db' | 'replicas'>, pool: PoolSnapshot | null, now: number): MonitorPool {
  const rows = ctx.db.all<Row & { id: number; time: number; model: string; gpu: number | null; action: PoolSwitch['action']; cause: string; duration_ms: number | null; ok: number }>(
    'SELECT id, time, model, gpu, action, cause, duration_ms, ok FROM switches ORDER BY id DESC LIMIT 12',
  );
  const hour = ctx.db.get<{ n: number; failed: number | null }>('SELECT COUNT(*) AS n, SUM(ok = 0) AS failed FROM switches WHERE time >= ?', now - 3600);
  const resident: Record<string, string[]> = {};
  const add = (gpu: number | null, model: string): void => {
    if (gpu === null) return;
    const list = (resident[String(gpu)] ??= []);
    if (!list.includes(model)) list.push(model);
  };
  for (const replica of ctx.replicas.listReplicas()) if (replica.state !== 'stopped' && replica.state !== 'failed') add(replica.gpu, replica.model);
  for (const replica of pool?.replicas ?? []) for (const gpu of replica.gpus) add(gpu, replica.model);
  return {
    available: pool !== null,
    gpus: pool?.gpus ?? [],
    replicas: pool?.replicas ?? [],
    resident,
    recent_switches: rows.map((row) => ({ ...row, ok: row.ok === 1 })),
    switches_last_hour: hour?.n ?? 0,
    failed_switches_last_hour: hour?.failed ?? 0,
    decisions: pool?.decisions ?? [],
    unhealthy_models: (pool?.models ?? []).filter((model) => !model.healthy || model.reason !== null).map((model) => ({ model: model.id, reason: model.reason, failures: model.failures })),
    problems: pool?.problems ?? [],
  };
}

export function generatorsSection(ctx: Pick<AppContext, 'db'>, now: number): MonitorGenerators {
  const byKind = new Map<string, MonitorGenerators['by_kind'][number]>();
  const entry = (kind: string): MonitorGenerators['by_kind'][number] => {
    let row = byKind.get(kind);
    if (!row) {
      row = { kind, queued: 0, loading: 0, running: 0, succeeded_24h: 0, failed_24h: 0, cancelled_24h: 0, duration_s_p50: null, duration_s_p95: null, queue_wait_s_p50: null, queue_wait_s_p95: null };
      byKind.set(kind, row);
    }
    return row;
  };
  for (const row of ctx.db.all<Row & { kind: string; state: string; n: number }>(
    "SELECT kind, state, COUNT(*) AS n FROM jobs WHERE state IN ('queued','loading','running') GROUP BY kind, state",
  )) {
    const target = entry(row.kind);
    if (row.state === 'queued') target.queued = row.n;
    else if (row.state === 'loading') target.loading = row.n;
    else target.running = row.n;
  }
  const durations = new Map<string, number[]>();
  const waits = new Map<string, number[]>();
  const waited = (kind: string, createdAt: number, startedAt: number | null): void => {
    if (startedAt === null) return;
    const list = waits.get(kind) ?? [];
    list.push(Math.max(0, startedAt - createdAt));
    waits.set(kind, list);
  };
  // Jobs running now have waited too: without them a long queue would only show once its jobs finish.
  for (const row of ctx.db.all<Row & { kind: string; created_at: number; started_at: number | null }>(
    "SELECT kind, created_at, started_at FROM jobs WHERE state = 'running' AND created_at >= ? LIMIT 2000",
    now - 86400,
  )) {
    waited(row.kind, row.created_at, row.started_at);
  }
  for (const row of ctx.db.all<Row & { kind: string; state: string; created_at: number; started_at: number | null; finished_at: number | null }>(
    "SELECT kind, state, created_at, started_at, finished_at FROM jobs WHERE state IN ('succeeded','failed','cancelled') AND created_at >= ? ORDER BY created_at DESC LIMIT 20000",
    now - 86400,
  )) {
    const target = entry(row.kind);
    waited(row.kind, row.created_at, row.started_at);
    if (row.state === 'succeeded') target.succeeded_24h += 1;
    else if (row.state === 'failed') target.failed_24h += 1;
    else target.cancelled_24h += 1;
    if (row.state === 'succeeded' && row.started_at !== null && row.finished_at !== null) {
      const list = durations.get(row.kind) ?? [];
      list.push(row.finished_at - row.started_at);
      durations.set(row.kind, list);
    }
  }
  for (const [kind, list] of durations) {
    const target = entry(kind);
    target.duration_s_p50 = round(percentile(list, 50) as number, 2);
    target.duration_s_p95 = round(percentile(list, 95) as number, 2);
  }
  for (const [kind, list] of waits) {
    const target = entry(kind);
    target.queue_wait_s_p50 = round(percentile(list, 50) as number, 2);
    target.queue_wait_s_p95 = round(percentile(list, 95) as number, 2);
  }
  const rows = [...byKind.values()].sort((a, b) => a.kind.localeCompare(b.kind));
  return { by_kind: rows, active: rows.reduce((sum, row) => sum + row.queued + row.loading + row.running, 0) };
}

export function servicesSection(
  ctx: Pick<AppContext, 'supervisor' | 'replicas'>,
  rss: (pid: number) => number | null,
  now: number,
): MonitorService[] {
  const modelOf = new Map(ctx.replicas.listReplicas().map((replica) => [replica.id, replica.model]));
  return ctx.supervisor.list().map((service) => {
    const { log_file: _logFile, ...rest } = service;
    return {
      ...rest,
      uptime_s: service.started_at !== null && service.pid !== null ? Math.max(0, Math.round(now - service.started_at)) : null,
      rss_mb: service.pid === null ? null : rss(service.pid),
      model: modelOf.get(service.id) ?? (service.id.includes('@') ? (service.id.split('@')[0] as string) : null),
    };
  });
}

export type GuardedFetch = (url: string, options: GuardedFetchOptions) => Promise<GuardedResponse>;

/**
 * Tunnel state: whether cloudflared runs and how many edge connections it reports; the hostnames it routes (from
 * its local `/config`); and, when enabled in config, whether each hostname answers from the public side.
 */
export class TunnelWatcher {
  private hostnames: MonitorTunnel['hostnames'] = [];
  private routesAt = 0;
  private checkedAt = 0;
  private checking = false;

  constructor(
    private readonly ctx: Pick<AppContext, 'tunnel' | 'config'>,
    private readonly fetch: GuardedFetch,
  ) {}

  async collect(now: number, check: { enabled: boolean; interval_s: number; path: string }): Promise<MonitorTunnel> {
    const enabled = this.ctx.config.settings.tunnel.enabled;
    let status: Awaited<ReturnType<AppContext['tunnel']['status']>> | null = null;
    try {
      status = await this.ctx.tunnel.status();
    } catch {
      status = null;
    }
    const service = status?.service ?? null;
    const running = !!service && (service.state === 'running' || service.state === 'starting' || service.state === 'unhealthy');
    if (running && now - this.routesAt >= 60) {
      this.routesAt = now;
      try {
        const routes = await this.ctx.tunnel.routes();
        const names = routes.ingress.filter((rule) => rule.hostname).map((rule) => ({ hostname: rule.hostname as string, service: rule.service }));
        this.hostnames = names.map((name) => this.hostnames.find((known) => known.hostname === name.hostname) ?? { ...name, reachable: null, status: null, checked_at: null });
      } catch {
        // keep what we had
      }
    }
    if (!running) this.hostnames = this.hostnames.map((entry) => ({ ...entry, reachable: null, status: null }));
    if (running && check.enabled && !this.checking && now - this.checkedAt >= check.interval_s && this.hostnames.length) {
      this.checkedAt = now;
      this.checking = true;
      void this.checkAll(check.path, now).finally(() => (this.checking = false));
    }
    return {
      enabled,
      running,
      connections: status?.connections ?? null,
      restarts: service?.restarts ?? 0,
      uptime_s: running && service?.started_at ? Math.max(0, Math.round(now - service.started_at)) : null,
      hostnames: this.hostnames,
    };
  }

  /** One hostname after another, so a slow edge never has several fetches open at once. */
  private async checkAll(path: string, now: number): Promise<void> {
    for (const entry of this.hostnames) {
      try {
        const response = await this.fetch(`https://${entry.hostname}${path.startsWith('/') ? path : `/${path}`}`, { maxBytes: 4096, timeoutMs: 8000, maxRedirects: 2 });
        entry.status = response.status;
        // Any answer from the edge that is not a Cloudflare tunnel error (502, 503, 530) means the route works.
        entry.reachable = response.status > 0 && ![502, 503, 530].includes(response.status);
      } catch {
        entry.status = null;
        entry.reachable = false;
      }
      entry.checked_at = now;
    }
  }
}

/** Fleet numbers from the agents module's provider; tokens per second from the change in its token total. */
export class FleetWatcher {
  private previous: { time: number; tokens: number } | null = null;

  collect(hooks: MonitorHooks, now: number): MonitorFleet {
    let schedules: MonitorFleet['schedules'];
    try {
      schedules = hooks.schedules?.() ?? undefined;
    } catch {
      schedules = undefined;
    }
    const empty: MonitorFleet = { available: false, sessions_running: 0, sessions_waiting: 0, sessions_awaiting_permission: 0, sessions_total: 0, fleets_running: 0, tokens_total: 0, tokens_per_s: 0, ...(schedules ? { schedules } : {}) };
    if (!hooks.agents) return empty;
    try {
      const counts = hooks.agents();
      const previous = this.previous;
      this.previous = { time: now, tokens: counts.tokens_total };
      const rate = previous && now > previous.time && counts.tokens_total >= previous.tokens ? (counts.tokens_total - previous.tokens) / (now - previous.time) : 0;
      return { ...counts, available: true, tokens_per_s: round(rate, 1), ...(schedules ? { schedules } : {}) };
    } catch {
      return empty;
    }
  }
}

/** Is a `full` listener (sign-in, recovery, the admin API) published to the internet: any public URL and a `full` listener? */
function fullListenerPublic(config: { settings: AppContext['config']['settings']; value?: Pick<AppContext['config']['value'], 'listeners'> }): boolean {
  return config.settings.network.public_urls.length > 0 && (config.value?.listeners ?? []).some((listener) => listener.profile === 'full');
}

export function authSection(ctx: Pick<AppContext, 'db'> & { config?: Pick<AppContext['config'], 'settings' | 'value'> }, now: number, rateLimit: { last5m: number; total: number }): MonitorAuth {
  const rows = ctx.db.all<Row & { action: string; hour: number; recent: number | null }>(
    "SELECT action, COUNT(*) AS hour, SUM(time >= ?) AS recent FROM audit_log WHERE time >= ? AND ok = 0 AND action LIKE 'auth.%' GROUP BY action",
    now - 300,
    now - 3600,
  );
  const auth: MonitorAuth = {
    failed_logins_5m: 0,
    failed_logins_1h: 0,
    lockouts_1h: 0,
    rejected_credentials_5m: 0,
    rejected_credentials_1h: 0,
    rate_limit_hits_5m: rateLimit.last5m,
    rate_limit_hits_total: rateLimit.total,
    active_sessions: ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM sessions WHERE expires_at > ?', now)?.n ?? 0,
    owners_without_recovery_email: ctx.config?.settings.auth.require_owner_email === false
      ? 0
      : (ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE role = 'owner' AND disabled = 0 AND (email IS NULL OR email_verified_at IS NULL)")?.n ?? 0),
    owners_without_totp: ctx.config && fullListenerPublic(ctx.config)
      ? (ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE role = 'owner' AND disabled = 0 AND totp_enabled = 0")?.n ?? 0)
      : 0,
    recovery_floods: ctx.db
      .all<{ target: string }>(
        "SELECT DISTINCT target FROM audit_log WHERE action = 'auth.recover_requested' AND time >= ? AND target IS NOT NULL AND json_extract(detail, '$.outcome') = 'throttled_day' ORDER BY target LIMIT 20",
        now - 86_400,
      )
      .map((row) => row.target),
  };
  for (const row of rows) {
    if (row.action === 'auth.login_failed') {
      auth.failed_logins_1h += row.hour;
      auth.failed_logins_5m += row.recent ?? 0;
    } else if (row.action === 'auth.lockout') {
      auth.lockouts_1h += row.hour;
    } else if (row.action === 'auth.key_rejected' || row.action === 'auth.session_rejected' || row.action === 'auth.ip_denied') {
      // `auth.missing_credential` is left out: every anonymous page load would count as an attack.
      auth.rejected_credentials_1h += row.hour;
      auth.rejected_credentials_5m += row.recent ?? 0;
    }
  }
  return auth;
}
