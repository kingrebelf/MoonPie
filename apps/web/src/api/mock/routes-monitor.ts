/**
 * Mock monitor routes (ARCHITECTURE section 10), answering as `apps/server/src/monitor/routes.ts` does: the same
 * paths, query parameters, status codes and shapes (`packages/shared/src/monitor.ts`), fed by the simulation.
 * `/api/monitor/audit` is registered in routes-admin with `/api/audit` (one audit log for the whole mock).
 */
import type {
  MetricDef, MonitorAlertsResponse, MonitorCatalogue, MonitorFrame, MonitorLifetime, MonitorRequestsResponse, MonitorSeriesLine, MonitorSeriesResponse, MonitorSeriesTier, MonitorSnapshot,
  MonitorSwitchRow, MonitorSwitchStats, MonitorSwitchesResponse, MonitorUsageGroup, MonitorUsageResponse, MonitorUsageRow, UsageRange,
} from '../types';
import { MONITOR_FAST_SECTIONS, MONITOR_SLOW_SECTIONS, MONITOR_USAGE_GROUPS, USAGE_RANGES } from '../types';
import { err, json, sse, text } from './router';
import type { MockFlags, Router } from './router';
import { addCounts, emptyCounts, keyProfile, kindProfile, monitorUsageSeries } from './usage';
import type { UsageProfile } from './usage';
import { registerStorage } from './storage';
import { FAST_EVERY, HISTORY_DAYS, MOCK_METRICS, SESSION_KEY, SLOW_EVERY } from './world';
import type { World } from './world';

const bad = (message: string): Response => err(400, 'invalid_request', message);
const r2 = (v: number): number => Math.round(v * 100) / 100;

// ------------------------------------------------------------------ catalogue and series

export function catalogue(): MonitorCatalogue {
  return {
    metrics: MOCK_METRICS as MetricDef[],
    cadence: { fast_interval_s: FAST_EVERY, idle_interval_s: 5, slow_interval_s: SLOW_EVERY, store_interval_s: 5, slow_store_interval_s: 30 },
    retention: { raw_s: 86_400, rollup_1m_s: 30 * 86_400, rollup_1h_s: 365 * 86_400 },
  };
}

/** `from` / `to`: epoch seconds, epoch ms, or relative to now (`-15m`, `-6h`, `-7d`). Null when it is none of these. */
export function parseTime(v: string | null, nowS: number): number | null {
  if (v === null || v === '') return null;
  const rel = /^-(\d+(?:\.\d+)?)([smhd])$/.exec(v);
  if (rel) return nowS - Number(rel[1]) * { s: 1, m: 60, h: 3600, d: 86_400 }[rel[2] as 's' | 'm' | 'h' | 'd'];
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return n > 1e11 ? n / 1000 : n;
}

/** `step`: seconds, or `30s`, `5m`, `1h`. */
function parseStep(v: string | null): number | null | undefined {
  if (v === null || v === '') return undefined;
  const m = /^(\d+(?:\.\d+)?)([smh])?$/.exec(v);
  if (!m) return null;
  return Number(m[1]) * { s: 1, m: 60, h: 3600 }[(m[2] ?? 's') as 's' | 'm' | 'h'];
}

export interface SeriesQueryIn {
  metrics: string[];
  labels?: Record<string, string>;
  from: number;
  to: number;
  step?: number;
}

/** The stored series of some metrics, as the real store answers: tier by step and range, at most 2000 buckets, null where nothing was stored. */
export function series(world: World, q: SeriesQueryIn): MonitorSeriesResponse {
  const nowS = world.now / 1000;
  const span = q.to - q.from;
  let step = q.step ?? Math.max(1, Math.ceil(span / 240));
  const tier: MonitorSeriesTier = step < 60 && q.from >= nowS - 86_400 ? 'raw' : step < 3600 && q.from >= nowS - 30 * 86_400 ? '1m' : '1h';
  const resolution = tier === 'raw' ? 1 : tier === '1m' ? 60 : 3600;
  step = Math.ceil(step / resolution) * resolution;
  if (span / step > 2000) step = Math.ceil(span / 2000 / resolution) * resolution;
  const origin = Math.floor(q.from / step) * step;
  const buckets = Math.ceil((q.to - origin) / step);
  const times = Array.from({ length: buckets }, (_, i) => origin + i * step);
  const lines: MonitorSeriesLine[] = [];
  for (const metric of q.metrics) {
    const def = MOCK_METRICS.find((m) => m.name === metric);
    const digits = def?.unit === 'ratio' ? 1000 : 10;
    for (const k of world.seriesKeys(metric)) {
      if (Object.entries(q.labels ?? {}).some(([name, value]) => k.labels[name] !== value)) continue;
      const avg = times.map((t) => {
        const v = world.seriesValue(k.key, t * 1000, step * 1000);
        return v === null ? null : Math.round(v * digits) / digits;
      });
      if (avg.every((v) => v === null)) continue;
      // The simulation keeps one value per second: within a bucket the spread is small, so min, max and last follow the mean.
      lines.push({ metric, labels: k.labels, key: k.key, unit: def?.unit ?? '', avg, min: avg, max: avg, last: avg });
    }
  }
  return { from: q.from, to: q.to, step_s: step, tier, times, series: lines };
}

// ------------------------------------------------------------------ usage, switches, lifetime

const KIND_LABEL: Record<string, string> = { llm: 'llm', image: 'image', cutout: 'cutout', '3d': '3d', sound: 'sound', video: 'video', avatar: 'avatar', voice: 'voice' };

export function usage(world: World, range: UsageRange, group: MonitorUsageGroup, empty: boolean): MonitorUsageResponse {
  const rows: MonitorUsageRow[] = [];
  const totals = emptyCounts();
  const frame = monitorUsageSeries('frame', kindProfile('external'), range, world.now);
  const add = (id: string, label: string, type: MonitorUsageRow['type'], profile: UsageProfile, extra: Partial<MonitorUsageRow> = {}, other: 'cutouts' | 'speech' = 'speech'): void => {
    const u = monitorUsageSeries(id, profile, range, world.now, other);
    if (u.totals.requests === 0) return;
    addCounts(totals, u.totals);
    rows.push({ id, label, type, ...extra, totals: u.totals, series: u.series });
  };
  if (!empty) {
    if (group === 'key') {
      for (const k of world.keyRefs) add(k.id, k.name, 'api_key', keyProfile(k), { active: k.weight > 0 || !k.legacy, legacy: k.legacy !== undefined, last_four: k.id.slice(-4) });
      add(SESSION_KEY.id, 'session', 'session', { llm_requests: 14, images: 2, assets_3d: 0.4, sounds: 0.6, videos: 0.05, other_jobs: 0.2 });
      // Usage imported from the old stack that no key here could be matched to; only the longer ranges reach back to it.
      if (range === '7d' || range === '30d') add('legacy', 'Before Moon-Pie (imported history)', 'api_key', { llm_requests: 9, images: 1.2, assets_3d: 0.2, sounds: 0.3, videos: 0.02, other_jobs: 0 }, { active: false, legacy: true, last_four: '' });
    } else if (group === 'model') {
      for (const m of world.models) {
        if (m.external) continue;
        const share = m.id === 'qwen3.8-27b-uncensored' ? 0.15 : m.id === 'stable-audio-3' ? 0.12 : m.kind === 'llm' || m.kind === 'sound' ? 0.86 : 1;
        add(m.id, m.id, 'model', kindProfile(m.kind, share), {}, m.kind === 'cutout' ? 'cutouts' : 'speech');
      }
    } else {
      for (const kind of ['llm', 'image', 'cutout', '3d', 'sound', 'video', 'avatar', 'voice'] as const) add(kind, KIND_LABEL[kind] ?? kind, 'kind', kindProfile(kind), {}, kind === 'cutout' ? 'cutouts' : 'speech');
    }
  }
  return { range, group, since: frame.since, until: frame.until, bucket_seconds: frame.bucket_seconds, totals, rows };
}

/** Per-model switch-over statistics, as `apps/server/src/monitor/switches.ts` computes them: a load plus the unloads and evictions that ended on the same GPU within five minutes before it began. */
export function switchStats(rows: readonly MonitorSwitchRow[]): MonitorSwitchStats[] {
  const asc = [...rows].sort((a, b) => a.time - b.time || a.id - b.id);
  const acc = new Map<string, { whole: number[]; load: number[]; unload: number[]; failed: number; last: MonitorSwitchRow; lastMs: number | null }>();
  for (const row of asc) {
    if (row.action !== 'load') continue;
    let a = acc.get(row.model);
    if (!a) {
      a = { whole: [], load: [], unload: [], failed: 0, last: row, lastMs: null };
      acc.set(row.model, a);
    }
    a.last = row;
    if (!row.ok) {
      a.failed++;
      continue;
    }
    const loadMs = row.duration_ms ?? 0;
    const began = row.time - loadMs / 1000;
    let roomMs = 0;
    for (const other of asc) {
      if (other.action === 'load' || other.gpu !== row.gpu || other.time > began + 0.5 || other.time < began - 300) continue;
      roomMs += other.duration_ms ?? 0;
    }
    a.load.push(loadMs);
    if (roomMs > 0) a.unload.push(roomMs);
    a.whole.push(loadMs + roomMs);
    a.lastMs = loadMs + roomMs;
  }
  const avg = (xs: number[]): number | null => (xs.length ? Math.round(xs.reduce((p, c) => p + c, 0) / xs.length) : null);
  return [...acc.entries()].map(([model, a]) => ({
    model, count: a.whole.length + a.failed, failed: a.failed, last_at: a.last.time, last_gpu: a.last.gpu, last_cause: a.last.cause, last_ms: a.lastMs, avg_ms: avg(a.whole),
    fastest_ms: a.whole.length ? Math.min(...a.whole) : null, slowest_ms: a.whole.length ? Math.max(...a.whole) : null, unload_avg_ms: avg(a.unload), load_avg_ms: avg(a.load),
  }));
}

export function lifetime(world: World, empty = false): MonitorLifetime {
  const DAY = 86_400_000;
  const since = Math.floor((world.startedAt - 212 * DAY) / DAY) * DAY;
  const exact = world.startedAt - HISTORY_DAYS * DAY;
  const hours = empty ? 0 : (world.startedAt - since) / 3_600_000;
  const t = world.totals;
  const live = (prefix: string): number => (empty ? 0 : world.requests.reduce((n, r) => n + (r.route.startsWith(prefix) && r.status === 200 ? 1 : 0), 0));
  const input = Math.round(hours * 610_000) + (empty ? 0 : t.prompt_tokens - t.cached_tokens);
  const cached = Math.round(hours * 1_480_000) + (empty ? 0 : t.cached_tokens);
  const output = Math.round(hours * 196_000) + (empty ? 0 : t.output_tokens);
  const g = {
    images: Math.round(hours * 61) + live('/v1/images/generations'), cutouts: Math.round(hours * 6.5) + live('/v1/images/cutout'), assets_3d: Math.round(hours * 14.2) + live('/v1/assets'),
    sounds: Math.round(hours * 22.5) + live('/v1/sounds'), videos: Math.round(hours * 1.7) + live('/v1/videos'), speech: Math.round(hours * 3.1) + live('/v1/audio'),
  };
  const prices = {
    currency: world.currency, llm_model: 'Qwen3.8-Flash (Alibaba Model Studio)', llm_input_per_m: 0.15, llm_cached_input_per_m: 0.016, llm_output_per_m: 0.47,
    image_each: 0.012, image_basis: 'FLUX.2 [dev] on fal.ai, ~1 MP', asset_3d_each: 0.1, asset_3d_basis: 'TRELLIS.2 hosted APIs (~$0.10 per model)', sound_each: 0.02,
    sound_basis: 'rough estimate for a hosted SFX clip', video_per_second: 0.04, video_basis: 'Wan 2.2 A14B on fal.ai, 480p', electricity_per_kwh: world.pricePerKwh,
  };
  const video_seconds = g.videos * 5;
  const jobs = g.images + g.cutouts + g.assets_3d + g.sounds + g.videos + g.speech;
  const savings = {
    llm: r2((input * prices.llm_input_per_m + cached * prices.llm_cached_input_per_m + output * prices.llm_output_per_m) / 1e6),
    images: r2(g.images * prices.image_each), assets_3d: r2(g.assets_3d * prices.asset_3d_each), sounds: r2(g.sounds * prices.sound_each), video: r2(video_seconds * prices.video_per_second), total: 0,
  };
  savings.total = r2(savings.llm + savings.images + savings.assets_3d + savings.sounds + savings.video);
  const kwh = empty ? 0 : hours * 0.655 + world.energyKwh;
  const baselineTokens = Math.round(((exact - since) / 3_600_000) * 2_286_000);
  return {
    tokens: { input_tokens: input, cached_tokens: cached, output_tokens: output, total_tokens: input + cached + output, requests: Math.round(hours * 780) + (empty ? 0 : t.requests), since: (empty ? world.now : since) / 1000, exact_since: (empty ? world.now : exact) / 1000 },
    generators: { ...g, video_seconds, jobs, failed: Math.round(jobs * 0.014), generation_seconds: Math.round(g.images * 6.2 + g.assets_3d * 36 + g.sounds * 8.5 + g.videos * 148 + (g.cutouts + g.speech) * 3), first: empty ? null : since / 1000 },
    savings,
    energy: { kwh: Math.round(kwh * 10) / 10, since: (empty ? world.now : since) / 1000, cost: r2(kwh * world.pricePerKwh) },
    prices,
    baseline: empty ? null : { imported_at: exact / 1000, source: 'legacy ledger (lifetime.json)', tokens: baselineTokens, requests: Math.round(((exact - since) / 3_600_000) * 780), energy_kwh: Math.round(((exact - since) / 3_600_000) * 0.655) },
  };
}

// ------------------------------------------------------------------ prometheus

function prometheus(world: World): string {
  const s = world.snapshot();
  const out: string[] = [];
  const metric = (name: string, help: string, type: string, rows: [string, number | null][]): void => {
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    for (const [labels, v] of rows) if (v !== null) out.push(`${name}${labels} ${v}`);
  };
  const g = (f: (x: (typeof s.gpus)[number]) => number | null): [string, number | null][] => s.gpus.map((x) => [`{gpu="${x.index}"}`, f(x)]);
  metric('moonpie_build_info', 'Build of this server.', 'gauge', [['{version="mock"}', 1]]);
  metric('moonpie_gpu_util_pct', 'GPU utilisation', 'gauge', g((x) => x.util_pct));
  metric('moonpie_gpu_vram_used_mb', 'GPU memory in use', 'gauge', g((x) => x.vram_used_mb));
  metric('moonpie_gpu_temp_c', 'GPU core temperature', 'gauge', g((x) => x.temp_c));
  metric('moonpie_gpu_power_w', 'GPU board power draw', 'gauge', g((x) => x.power_w));
  metric('moonpie_power_total_w', 'Best available system power', 'gauge', [['', s.power.total_w]]);
  metric('moonpie_llm_tokens_out_per_s', 'Tokens generated per second, all replicas', 'gauge', [['', s.llm.tokens_out_per_s]]);
  metric('moonpie_llm_slots_busy', 'LLM slots bound to a request', 'gauge', [['', s.llm.slots_busy]]);
  metric('moonpie_llm_slots_total', 'LLM slots on ready replicas', 'gauge', [['', s.llm.slots_total]]);
  metric('moonpie_queue_waiting', 'Requests waiting for a slot', 'gauge', s.queues.map((q) => [`{model="${q.model}"}`, q.waiting]));
  metric('moonpie_queue_running', 'Requests holding a slot', 'gauge', s.queues.map((q) => [`{model="${q.model}"}`, q.running]));
  metric('moonpie_http_requests_total', 'Requests since the server started.', 'counter', [['{route="/v1/chat/completions",class="2xx"}', world.totals.requests]]);
  return out.join('\n') + '\n';
}

// ------------------------------------------------------------------ routes

const pick = <K extends keyof MonitorSnapshot>(s: MonitorSnapshot, keys: readonly K[]): Pick<MonitorSnapshot, K> => {
  const out = {} as Pick<MonitorSnapshot, K>;
  for (const k of keys) out[k] = s[k];
  return out;
};

export function registerMonitor(router: Router, world: World, flags: MockFlags): void {
  const nowS = (): number => world.now / 1000;

  router.get('/api/monitor/snapshot', () => json(world.snapshot()));

  // The real stream: a whole snapshot, then `fast` frames every tick and `slow` frames every slow tick (each replacing
  // whole sections), and one `alert` per alert that changes state. `?full=1` sends a whole snapshot per tick instead.
  router.get('/api/monitor/stream', (ctx) => {
    if (flags.offline) return err(503, 'unavailable', 'The monitor is not available (mockOffline).');
    const full = ctx.query.get('full') === '1';
    return sse(ctx, (sink, onClose) => {
      if (full) sink.raw(JSON.stringify(world.snapshot()));
      else sink.send(world.snapshot(), 'snapshot');
      let n = 0;
      onClose(
        world.onTick(() => {
          n++;
          if (n % FAST_EVERY !== 0) return;
          const s = world.snapshot();
          if (full) return sink.raw(JSON.stringify(s));
          const head = { time: s.time, seq: s.seq, interval_s: s.interval_s };
          const fast: MonitorFrame = { ...head, sections: pick(s, MONITOR_FAST_SECTIONS) };
          sink.send(fast, 'fast');
          if (n % SLOW_EVERY === 0) {
            const slow: MonitorFrame = { ...head, sections: pick(s, MONITOR_SLOW_SECTIONS) };
            sink.send(slow, 'slow');
          }
        }),
      );
      if (!full) onClose(world.onAlert((alert) => sink.send({ time: nowS(), alert }, 'alert')));
    });
  });

  router.get('/api/monitor/catalogue', () => json(catalogue()));

  router.get('/api/monitor/series', (ctx) => {
    const metrics = (ctx.query.get('metric') ?? '').split(',').map((m) => m.trim()).filter(Boolean);
    if (metrics.length === 0) return bad('metric is required (one name or several, comma separated)');
    if (metrics.length > 16) return bad('at most 16 metrics per request');
    for (const m of metrics) if (!MOCK_METRICS.some((d) => d.name === m)) return bad(`unknown metric: ${m}`);
    const labels: Record<string, string> = {};
    for (const pair of (ctx.query.get('labels') ?? '').split(',')) {
      const eq = pair.indexOf('=');
      if (eq > 0) labels[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
    const to = ctx.query.has('to') ? parseTime(ctx.query.get('to'), nowS()) : nowS();
    const from = ctx.query.has('from') ? parseTime(ctx.query.get('from'), nowS()) : (to ?? nowS()) - 3600;
    if (from === null || to === null) return bad('from and to must be numbers (epoch seconds)');
    if (to <= from) return bad('to must be later than from');
    if (to - from > 400 * 86_400) return bad('the range may not exceed 400 days');
    const step = parseStep(ctx.query.get('step'));
    if (step === null || (step !== undefined && step < 1)) return bad('step must be at least 1 second');
    return json(series(world, { metrics, labels, from, to, ...(step === undefined ? {} : { step }) }));
  });

  router.get('/api/monitor/usage', (ctx) => {
    const range = ctx.query.get('range') ?? '24h';
    const group = ctx.query.get('group') ?? 'key';
    if (!(USAGE_RANGES as readonly string[]).includes(range)) return bad('range must be 1h, 24h, 7d or 30d');
    if (!(MONITOR_USAGE_GROUPS as readonly string[]).includes(group)) return bad('group must be key, model or kind');
    return json(usage(world, range as UsageRange, group as MonitorUsageGroup, flags.empty));
  });

  router.get('/api/monitor/requests', (ctx) => {
    const limitRaw = Number(ctx.query.get('limit') ?? 50);
    if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 500) return bad('limit must be between 1 and 500');
    const before = ctx.query.get('before');
    if (before !== null && !Number.isFinite(Number(before))) return bad('before must be a time in epoch seconds');
    const status = ctx.query.get('status');
    if (status !== null && status !== 'ok' && status !== 'error') return bad('status must be ok or error');
    // The mock never stores bodies, so asking for them is refused the way the real server refuses it with logging off.
    if (ctx.query.get('bodies') === '1') return err(403, 'forbidden', 'request bodies are not stored (settings.logging.store_bodies is off)');
    const key = ctx.query.get('key_id');
    const model = ctx.query.get('model');
    const route = ctx.query.get('route');
    const cls = ctx.query.get('class');
    const all = flags.empty ? [] : world.requestRows();
    const rows = all.filter(
      (r) =>
        (before === null || r.time < Number(before)) && (!key || r.key_id === key) && (!model || r.model === model) && (!route || r.route === route) && (!cls || r.class === cls) &&
        (status === null || (status === 'error' ? r.status >= 400 : r.status < 400)),
    );
    const page = rows.slice(0, limitRaw);
    const t = world.totals;
    const body: MonitorRequestsResponse = {
      requests: page,
      next_before: rows.length > limitRaw ? (page[page.length - 1]?.time ?? null) : null,
      bodies_logged: false,
      totals: flags.empty
        ? { since: null, requests: 0, failed: 0, input_tokens: 0, cached_tokens: 0, output_tokens: 0 }
        : { since: t.since / 1000, requests: t.requests, failed: t.failed, input_tokens: t.prompt_tokens - t.cached_tokens, cached_tokens: t.cached_tokens, output_tokens: t.output_tokens },
    };
    return json(body);
  });

  router.get('/api/monitor/switches', (ctx) => {
    const since = parseTime(ctx.query.get('since') ?? '-30d', nowS());
    if (since === null) return bad('since must be epoch seconds or relative like -7d');
    const limit = Number(ctx.query.get('limit') ?? 200);
    if (!Number.isInteger(limit) || limit < 1 || limit > 2000) return bad('limit must be between 1 and 2000');
    const all = flags.empty ? [] : world.switchRows(2000, since);
    const body: MonitorSwitchesResponse = { since, stats: switchStats(all), rows: all.slice(0, limit), failed: all.reduce((n, r) => n + (r.ok ? 0 : 1), 0) };
    return json(body);
  });

  registerStorage(router, world, flags);

  router.get('/api/monitor/lifetime', () => json(lifetime(world, flags.empty)));

  router.get('/api/monitor/alerts', () => {
    const body: MonitorAlertsResponse = { firing: world.alerts.filter((a) => a.state === 'firing'), history: world.alertHistory.slice(0, 500), rules: world.alertRules(), webhook_configured: false };
    return json(body);
  });

  router.get('/metrics', () => text(prometheus(world), 'text/plain; version=0.0.4; charset=utf-8'));
}
