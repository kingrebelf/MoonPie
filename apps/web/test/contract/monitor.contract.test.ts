/**
 * Every mock route of the Monitor area (`/api/monitor/*`, `/metrics`, `/api/pool*`), checked against the real contract
 * with the zod mirrors of `schemas/monitor.ts`. With `MOONPIE_LIVE_URL` set, the last block runs the same schemas
 * against a real server (read-only routes; see `live.ts`).
 */
import { describe, expect, test } from 'vitest';
import type { z } from 'zod';
import { MONITOR_FAST_SECTIONS, MONITOR_SLOW_SECTIONS, ROLE_SCOPES } from '@moonpie/shared';
import { applyMonitorEvent } from '../../src/api/hooks';
import type { MonitorStreamEvent } from '../../src/api/endpoints/monitor';
import { guard } from '../../src/api/mock';
import { parseSSE } from '../../src/api/sse';
import type { SseMessage } from '../../src/api/sse';
import type { MonitorSnapshot } from '../../src/api/types';
import { conforms, harness, mockState } from './harness';
import type { Harness } from './harness';
import { LIVE_URL, liveEnabled, liveSession } from './live';
import {
  ErrorSchema, MonitorAlertEventSchema, MonitorAlertsResponseSchema, MonitorAuditResponseSchema, MonitorCatalogueSchema, MonitorFrameSchema, MonitorLifetimeSchema, MonitorRequestsResponseSchema,
  MonitorSeriesResponseSchema, MonitorSnapshotSchema, MonitorStorageSchema, MonitorSwitchesResponseSchema, MonitorUsageResponseSchema, PoolGpuActionSchema, PoolLoadSchema, PoolModelPatchedSchema, PoolReplicaSchema,
  PoolSnapshotSchema, PoolSwitchSchema, PoolTunablesPatchedSchema, PoolUnloadSchema,
} from './schemas/monitor';
import { z as zod } from 'zod';

/** A mock server that has run for a while, so queues, switches and requests exist. */
function busy(ticks = 600, flags: Parameters<typeof harness>[0] = {}): Harness {
  const h = harness(flags);
  for (let i = 0; i < ticks; i++) h.world.tick(1);
  return h;
}

/** Open an SSE route, let the world run `ticks` seconds, then read the first `limit` messages. */
async function stream(h: Harness, path: string, ticks: number, limit: number, before?: () => void): Promise<SseMessage[]> {
  const controller = new AbortController();
  const res = await h.call('GET', path);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
  // The stream's producer starts in a microtask.
  await Promise.resolve();
  await Promise.resolve();
  before?.();
  for (let i = 0; i < ticks; i++) h.world.tick(1);
  const out: SseMessage[] = [];
  if (!res.body) return out;
  for await (const msg of parseSSE(res.body, controller.signal)) {
    out.push(msg);
    if (out.length >= limit) break;
  }
  controller.abort();
  return out;
}

const bad = async (h: Harness, path: string, status = 400): Promise<z.output<typeof ErrorSchema>['error']> => conforms(ErrorSchema, await h.json(path, { status }), path).error;

describe('monitor contract: snapshot and stream', () => {
  test('GET /api/monitor/snapshot', async () => {
    const h = busy();
    const s = conforms(MonitorSnapshotSchema, await h.json('/api/monitor/snapshot'), 'snapshot');
    expect(s.gpus).toHaveLength(4);
    expect(s.queues.length).toBeGreaterThan(5);
    expect(s.interval_s).toBe(2);
    expect(s.power.basis).toBe('wall');
    // Fresh server too (nothing has happened yet).
    conforms(MonitorSnapshotSchema, await harness().json('/api/monitor/snapshot'), 'fresh snapshot');
  });

  test('GET /api/monitor/stream: snapshot, then fast and slow frames that fold into a valid snapshot', async () => {
    const h = busy(300);
    const messages = await stream(h, '/api/monitor/stream', 20, 13);
    expect(messages.map((m) => m.event)).toEqual(['snapshot', 'fast', 'fast', 'fast', 'fast', 'fast', 'slow', 'fast', 'fast', 'fast', 'fast', 'fast', 'slow']);
    let snap: MonitorSnapshot | null = null;
    let lastSeq = -1;
    for (const m of messages) {
      const data: unknown = JSON.parse(m.data);
      if (m.event === 'snapshot') conforms(MonitorSnapshotSchema, data, 'stream snapshot');
      else {
        const frame = conforms(MonitorFrameSchema, data, `${m.event} frame`);
        expect(Object.keys(frame.sections).sort()).toEqual([...(m.event === 'fast' ? MONITOR_FAST_SECTIONS : MONITOR_SLOW_SECTIONS)].sort());
        expect(frame.seq).toBeGreaterThanOrEqual(lastSeq);
        lastSeq = frame.seq;
      }
      snap = applyMonitorEvent(snap, { event: m.event, data } as MonitorStreamEvent);
      conforms(MonitorSnapshotSchema, snap, `snapshot after ${m.event}`);
    }
    // After the last frames the folded snapshot is the server's own.
    expect(snap).toEqual(JSON.parse(JSON.stringify(h.world.snapshot())));
  });

  test('GET /api/monitor/stream: an alert event per state change', async () => {
    const h = busy(60);
    const hot = h.world.gpus[1];
    if (!hot) throw new Error('no GPU 1');
    const controller = new AbortController();
    const res = await h.call('GET', '/api/monitor/stream');
    await Promise.resolve();
    await Promise.resolve();
    for (let i = 0; i < 40; i++) {
      // Hot enough for the warning (82 °C), below the slowdown that would also fire `gpu_throttled`.
      hot.temp = 83.6;
      hot.throttled = false;
      h.world.tick(1);
    }
    let alert: z.output<typeof MonitorAlertEventSchema> | null = null;
    if (!res.body) throw new Error('no body');
    for await (const m of parseSSE(res.body, controller.signal)) {
      if (m.event !== 'alert') continue;
      alert = conforms(MonitorAlertEventSchema, JSON.parse(m.data), 'alert event');
      break;
    }
    controller.abort();
    expect(alert?.alert).toMatchObject({ id: 'gpu_temp_high:1', rule: 'gpu_temp_high', state: 'firing', severity: 'warning', resolved_at: null });
    const listed = conforms(MonitorAlertsResponseSchema, await h.json('/api/monitor/alerts'), 'alerts');
    expect(listed.firing.map((a) => a.id)).toContain('gpu_temp_high:1');
    expect(listed.history[0]?.id).toBe('gpu_temp_high:1');
  });

  test('GET /api/monitor/stream?full=1 sends a whole snapshot per tick as a plain message', async () => {
    const h = busy(30);
    const messages = await stream(h, '/api/monitor/stream?full=1', 6, 3);
    for (const m of messages) {
      expect(m.event).toBe('message');
      conforms(MonitorSnapshotSchema, JSON.parse(m.data), 'full stream message');
    }
  });

  test('the stream is refused when the mock is offline', async () => {
    const h = harness({ offline: true });
    expect((await bad(h, '/api/monitor/stream', 503)).code).toBe('unavailable');
  });
});

describe('monitor contract: catalogue and series', () => {
  test('GET /api/monitor/catalogue', async () => {
    const h = harness();
    const c = conforms(MonitorCatalogueSchema, await h.json('/api/monitor/catalogue'), 'catalogue');
    expect(new Set(c.metrics.map((m) => m.name)).size).toBe(c.metrics.length);
    for (const name of ['gpu.util_pct', 'gpu.vram_used_mb', 'power.total_w', 'llm.tokens_out_per_s', 'queue.waiting', 'host.cpu_pct']) expect(c.metrics.map((m) => m.name)).toContain(name);
    expect(c.metrics.find((m) => m.name === 'gpu.vram_used_mb')).toMatchObject({ unit: 'MiB', labels: ['gpu'], cadence: 'fast' });
  });

  test('GET /api/monitor/series: every catalogue metric, batched, with the units of the catalogue', async () => {
    const h = busy(900);
    const c = conforms(MonitorCatalogueSchema, await h.json('/api/monitor/catalogue'), 'catalogue');
    const names = c.metrics.map((m) => m.name);
    for (let i = 0; i < names.length; i += 16) {
      const batch = names.slice(i, i + 16);
      const r = conforms(MonitorSeriesResponseSchema, await h.json(`/api/monitor/series?metric=${batch.join(',')}&from=-10m&step=10`), 'series');
      expect(r.tier).toBe('raw');
      expect(r.step_s).toBe(10);
      expect(new Set(r.series.map((s) => s.metric))).toEqual(new Set(batch));
      for (const line of r.series) {
        const def = c.metrics.find((m) => m.name === line.metric);
        expect(line.unit).toBe(def?.unit);
        expect(Object.keys(line.labels)).toEqual(def?.labels);
        expect(line.key).toBe(def?.labels.length ? `${line.metric}{${def.labels[0]}=${line.labels[def.labels[0] as string]}}` : line.metric);
        for (const arr of [line.avg, line.min, line.max, line.last]) expect(arr).toHaveLength(r.times.length);
      }
    }
  });

  test('GET /api/monitor/series: ranges, steps, label filters and time formats', async () => {
    const h = busy(120);
    const nowS = h.world.now / 1000;
    const get = async (q: string) => conforms(MonitorSeriesResponseSchema, await h.json(`/api/monitor/series?${q}`), q);
    const hour = await get('metric=gpu.temp_c');
    expect(hour.to - hour.from).toBeCloseTo(3600, 0);
    expect(hour.series).toHaveLength(4);
    expect((await get('metric=gpu.temp_c&labels=gpu=2&from=-15m')).series.map((s) => s.labels)).toEqual([{ gpu: '2' }]);
    expect((await get('metric=host.cpu_pct&from=-6h&step=5m')).step_s).toBe(300);
    expect((await get('metric=host.cpu_pct&from=-6h&step=5m')).tier).toBe('1m');
    expect((await get('metric=host.cpu_pct&from=-30d&step=2h')).tier).toBe('1h');
    expect((await get(`metric=host.cpu_pct&from=${nowS - 600}&to=${nowS}&step=30s`)).times.length).toBeLessThanOrEqual(21);
    // Epoch milliseconds are accepted too.
    expect((await get(`metric=host.cpu_pct&from=${(nowS - 600) * 1000}&to=${nowS * 1000}`)).from).toBeCloseTo(nowS - 600, 0);
    // Never more than 2000 buckets, whatever the step.
    expect((await get('metric=host.cpu_pct&from=-7d&step=60')).times.length).toBeLessThanOrEqual(2001);
    // A future bucket has no sample: null, not zero.
    const ahead = await get(`metric=power.total_w&from=${nowS - 60}&to=${nowS + 60}&step=10`);
    expect(ahead.series[0]?.avg.at(-1)).toBeNull();
  });

  test('GET /api/monitor/series: bad requests are 400 invalid_request, as on the server', async () => {
    const h = harness();
    expect(await bad(h, '/api/monitor/series?metric=nope.x')).toEqual({ code: 'invalid_request', message: 'unknown metric: nope.x' });
    expect((await bad(h, '/api/monitor/series')).code).toBe('invalid_request');
    expect((await bad(h, `/api/monitor/series?metric=${Array.from({ length: 17 }, () => 'gpu.temp_c').join(',')}`)).message).toBe('at most 16 metrics per request');
    expect((await bad(h, '/api/monitor/series?metric=gpu.temp_c&from=-1m&to=-2m')).message).toBe('to must be later than from');
    expect((await bad(h, '/api/monitor/series?metric=gpu.temp_c&from=yesterday')).code).toBe('invalid_request');
    expect((await bad(h, '/api/monitor/series?metric=gpu.temp_c&step=0')).message).toBe('step must be at least 1 second');
  });
});

describe('monitor contract: usage, requests, switches, lifetime, alerts, audit', () => {
  test('GET /api/monitor/usage for every range and grouping', async () => {
    const h = busy(60);
    for (const range of ['1h', '24h', '7d', '30d']) {
      for (const group of ['key', 'model', 'kind']) {
        const u = conforms(MonitorUsageResponseSchema, await h.json(`/api/monitor/usage?range=${range}&group=${group}`), `usage ${range} ${group}`);
        expect(u.range).toBe(range);
        expect(u.group).toBe(group);
        expect(u.rows.length).toBeGreaterThan(0);
        const types = new Set(u.rows.map((r) => r.type));
        expect([...types].every((t) => (group === 'key' ? t === 'api_key' || t === 'session' : t === group))).toBe(true);
      }
    }
    const def = conforms(MonitorUsageResponseSchema, await h.json('/api/monitor/usage'), 'usage defaults');
    expect([def.range, def.group]).toEqual(['24h', 'key']);
    expect((await bad(h, '/api/monitor/usage?range=2h')).code).toBe('invalid_request');
    expect((await bad(h, '/api/monitor/usage?group=user')).code).toBe('invalid_request');
    const empty = conforms(MonitorUsageResponseSchema, await harness({ empty: true }).json('/api/monitor/usage'), 'empty usage');
    expect(empty.rows).toEqual([]);
    expect(empty.totals.requests).toBe(0);
  });

  test('GET /api/monitor/requests: filters, paging with before, and bodies', async () => {
    const h = busy(900);
    const first = conforms(MonitorRequestsResponseSchema, await h.json('/api/monitor/requests?limit=20'), 'requests');
    expect(first.requests).toHaveLength(20);
    expect(first.next_before).toBe(first.requests[19]?.time);
    expect(first.bodies_logged).toBe(false);
    expect(first.requests.every((r) => !('request_body' in r) && !('client_ip' in r))).toBe(true);
    const second = conforms(MonitorRequestsResponseSchema, await h.json(`/api/monitor/requests?limit=20&before=${first.next_before}`), 'requests page 2');
    expect(second.requests[0]?.time).toBeLessThan(first.next_before as number);
    expect(second.requests.some((r) => first.requests.some((x) => x.id === r.id))).toBe(false);
    const model = first.requests.find((r) => r.model)?.model ?? '';
    const byModel = conforms(MonitorRequestsResponseSchema, await h.json(`/api/monitor/requests?model=${model}&limit=500`), 'requests by model');
    expect(byModel.requests.every((r) => r.model === model)).toBe(true);
    expect(conforms(MonitorRequestsResponseSchema, await h.json('/api/monitor/requests?status=error&limit=500'), 'failed requests').requests.every((r) => r.status >= 400)).toBe(true);
    expect(conforms(MonitorRequestsResponseSchema, await h.json('/api/monitor/requests?status=ok&class=batch&route=/v1/chat/completions'), 'ok batch').requests.every((r) => r.status < 400 && r.class === 'batch' && r.route === '/v1/chat/completions')).toBe(true);
    const key = first.requests.find((r) => r.key_id)?.key_id ?? '';
    expect(conforms(MonitorRequestsResponseSchema, await h.json(`/api/monitor/requests?key_id=${key}`), 'requests by key').requests.every((r) => r.key_id === key)).toBe(true);
    expect((await bad(h, '/api/monitor/requests?bodies=1', 403)).code).toBe('forbidden');
    expect((await bad(h, '/api/monitor/requests?status=slow')).message).toBe('status must be ok or error');
    expect((await bad(h, '/api/monitor/requests?limit=9999')).code).toBe('invalid_request');
    expect((await bad(h, '/api/monitor/requests?before=soon')).code).toBe('invalid_request');
    const empty = conforms(MonitorRequestsResponseSchema, await harness({ empty: true }).json('/api/monitor/requests'), 'empty requests');
    expect(empty).toMatchObject({ requests: [], next_before: null, totals: { since: null, requests: 0 } });
  });

  test('GET /api/monitor/switches', async () => {
    const h = busy(2400);
    const s = conforms(MonitorSwitchesResponseSchema, await h.json('/api/monitor/switches?limit=500'), 'switches');
    expect(s.rows.length).toBeGreaterThan(0);
    expect(s.stats.length).toBeGreaterThan(0);
    expect(s.stats.every((x) => s.rows.some((r) => r.model === x.model && r.action === 'load'))).toBe(true);
    expect(conforms(MonitorSwitchesResponseSchema, await h.json('/api/monitor/switches?limit=1&since=-10m'), 'switches limit').rows.length).toBeLessThanOrEqual(1);
    expect((await bad(h, '/api/monitor/switches?since=recently')).code).toBe('invalid_request');
    expect((await bad(h, '/api/monitor/switches?limit=0')).code).toBe('invalid_request');
    expect(conforms(MonitorSwitchesResponseSchema, await harness({ empty: true }).json('/api/monitor/switches'), 'empty switches')).toMatchObject({ stats: [], rows: [], failed: 0 });
  });

  test('GET /api/monitor/lifetime', async () => {
    const l = conforms(MonitorLifetimeSchema, await busy(120).json('/api/monitor/lifetime'), 'lifetime');
    expect(l.tokens.total_tokens).toBeGreaterThan(0);
    expect(l.baseline).not.toBeNull();
    const empty = conforms(MonitorLifetimeSchema, await harness({ empty: true }).json('/api/monitor/lifetime'), 'empty lifetime');
    expect(empty).toMatchObject({ tokens: { total_tokens: 0, requests: 0 }, savings: { total: 0 }, baseline: null });
  });

  test('GET /api/monitor/storage and POST .../scan', async () => {
    const h = busy(10);
    const s = conforms(MonitorStorageSchema, await h.json('/api/monitor/storage'), 'storage');
    for (const fs of s.filesystems) {
      expect(fs.used_bytes + fs.free_bytes + fs.reserved_bytes).toBeCloseTo(fs.total_bytes, -2);
      expect(s.drives.map((d) => d.name)).toEqual(expect.arrayContaining(fs.drives));
    }
    const scanning = conforms(MonitorStorageSchema, await (await h.call('POST', '/api/monitor/storage/scan')).json(), 'scan');
    expect(scanning.scan.running).toBe(true);
    expect(conforms(MonitorStorageSchema, await harness({ role: 'viewer' }).json('/api/monitor/storage'), 'viewer').filesystems.every((fs) => fs.usage?.tree === null && fs.usage.largest === null)).toBe(true);
    expect(conforms(MonitorStorageSchema, await harness({ empty: true }).json('/api/monitor/storage'), 'never scanned').filesystems[0]?.usage).toBeNull();
  });

  test('GET /api/monitor/alerts', async () => {
    const a = conforms(MonitorAlertsResponseSchema, await harness().json('/api/monitor/alerts'), 'alerts');
    expect(a.firing).toEqual([]);
    expect(a.rules.map((r) => r.id)).toContain('gpu_temp_high');
  });

  test('GET /api/monitor/audit', async () => {
    const h = busy(10);
    await h.call('POST', '/api/pool/gpus/1/drain');
    const page = conforms(MonitorAuditResponseSchema, await h.json('/api/monitor/audit?limit=5'), 'audit');
    expect(page.entries[0]).toMatchObject({ action: 'pool.gpu.drain', target: '1', ok: true });
    expect(page.entries.length).toBeLessThanOrEqual(5);
  });

  test('GET /metrics is Prometheus text', async () => {
    const res = await busy(10).call('GET', '/metrics');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/);
    const body = await res.text();
    expect(body).toMatch(/^# HELP moonpie_/m);
    expect(body).toMatch(/^moonpie_gpu_temp_c\{gpu="0"\} \d/m);
    for (const line of body.split('\n')) if (line && !line.startsWith('#')) expect(line).toMatch(/^[a-z_]+(\{[^}]*\})? -?[\d.e+-]+$/);
  });
});

describe('pool contract', () => {
  test('GET /api/pool and /api/pool/switches', async () => {
    const h = busy(1800);
    const p = conforms(PoolSnapshotSchema, await h.json('/api/pool'), 'pool snapshot');
    expect(p.gpus).toHaveLength(4);
    expect(p.llm_replicas.length).toBeGreaterThan(0);
    expect(p.models?.every((m) => m.kind !== 'llm')).toBe(true);
    conforms(PoolSnapshotSchema, await harness().json('/api/pool'), 'fresh pool snapshot');
    const sw = conforms(zod.strictObject({ switches: zod.array(PoolSwitchSchema) }), await h.json('/api/pool/switches?limit=5'), 'pool switches');
    expect(sw.switches.length).toBeGreaterThan(0);
    expect(sw.switches.length).toBeLessThanOrEqual(5);
  });

  test('GET /api/pool/events: snapshot, then switch, replica and decisions events', async () => {
    const h = busy(30);
    const messages = await stream(h, '/api/pool/events', 400, 6, () => h.world.submit({ model_id: 'wan22-vace-fun', route: '/v1/videos', duration_s: 20 }));
    expect(messages[0]?.event).toBe('snapshot');
    conforms(PoolSnapshotSchema, JSON.parse(messages[0]?.data ?? 'null'), 'events snapshot');
    const seen = new Set<string>();
    for (const m of messages.slice(1)) {
      seen.add(m.event);
      const data: unknown = JSON.parse(m.data);
      if (m.event === 'switch') conforms(PoolSwitchSchema, data, 'switch event');
      else if (m.event === 'replica') conforms(PoolReplicaSchema, data, 'replica event');
      else expect(m.event).toBe('decisions');
    }
    expect(seen.has('replica') || seen.has('switch')).toBe(true);
  });

  test('admin actions answer as the server does and move the pool', async () => {
    const h = busy(120);
    expect(conforms(PoolGpuActionSchema, await h.json('/api/pool/gpus/2/drain', { method: 'POST' }), 'drain')).toEqual({ ok: true, gpu: 2, draining: true });
    expect(conforms(PoolSnapshotSchema, await h.json('/api/pool'), 'pool').gpus[2]?.draining).toBe(true);
    expect(conforms(PoolGpuActionSchema, await h.json('/api/pool/gpus/2/resume', { method: 'POST' }), 'resume')).toEqual({ ok: true, gpu: 2, draining: false });
    expect(conforms(ErrorSchema, await h.json('/api/pool/gpus/9/drain', { method: 'POST', status: 404 }), 'no such GPU').error.code).toBe('not_found');

    expect(conforms(PoolLoadSchema, await h.json('/api/pool/models/stable-audio-3/load', { method: 'POST' }), 'load')).toEqual({ ok: true, model: 'stable-audio-3', pinned: true });
    expect(conforms(PoolSnapshotSchema, await h.json('/api/pool'), 'pool').models?.find((m) => m.id === 'stable-audio-3')?.pinned).toBe(true);
    for (let i = 0; i < 60; i++) h.world.tick(1);
    const unload = conforms(PoolUnloadSchema, await h.json('/api/pool/models/stable-audio-3/unload', { method: 'POST' }), 'unload');
    expect(unload).toMatchObject({ ok: true, model: 'stable-audio-3', pinned: false });
    expect(conforms(ErrorSchema, await h.json('/api/pool/models/nope/load', { method: 'POST', status: 404 }), 'unknown model').error.code).toBe('not_found');
    expect(conforms(ErrorSchema, await h.json('/api/pool/models/openjev-encoder/unload', { method: 'POST', status: 404 }), 'foreign software is not a pool model').error.code).toBe('not_found');

    const patched = conforms(PoolModelPatchedSchema, await h.json('/api/pool/models/trellis2', { method: 'PATCH', body: { idle_ttl_s: 90, priority: 70, home: [1, 2] } }), 'patch model');
    expect(patched.model).toMatchObject({ id: 'trellis2', idle_ttl_s: 90, priority: 70, home: [1, 2] });
    // An LLM is patched through the same route; it is not one of the pool's own models, so `model` is null.
    expect(conforms(PoolModelPatchedSchema, await h.json('/api/pool/models/qwen3.8-27b', { method: 'PATCH', body: { priority: 90 } }), 'patch llm').model).toBeNull();
    expect(conforms(ErrorSchema, await h.json('/api/pool/models/trellis2', { method: 'PATCH', body: { capacity: 0 }, status: 400 }), 'bad capacity').error).toMatchObject({ code: 'invalid_request', param: 'capacity' });
    expect(conforms(ErrorSchema, await h.json('/api/pool/models/trellis2', { method: 'PATCH', body: { colour: 'red' }, status: 400 }), 'unknown field').error.code).toBe('invalid_request');

    const tun = conforms(PoolTunablesPatchedSchema, await h.json('/api/pool', { method: 'PATCH', body: { min_residency_s: 45, load_retry: { backoff_s: 10 } } }), 'patch tunables');
    expect(tun.tunables.min_residency_s).toBe(45);
    expect(tun.tunables.load_retry).toMatchObject({ backoff_s: 10, max_failures: 3 });
    // What is read can be sent back unchanged.
    conforms(PoolTunablesPatchedSchema, await h.json('/api/pool', { method: 'PATCH', body: tun.tunables }), 'tunables round trip');
    expect(conforms(ErrorSchema, await h.json('/api/pool', { method: 'PATCH', body: { speed: 11 }, status: 400 }), 'unknown tunable').error.code).toBe('invalid_request');

    const audit = conforms(MonitorAuditResponseSchema, await h.json('/api/monitor/audit?limit=20'), 'audit after actions');
    expect(audit.entries.map((e) => e.action)).toEqual(expect.arrayContaining(['pool.gpu.drain', 'pool.gpu.resume', 'pool.model.load', 'pool.model.unload', 'pool.model.update', 'pool.update']));
  });
});

describe('monitor and pool: who may call what', () => {
  const READS = ['/api/monitor/snapshot', '/api/monitor/stream', '/api/monitor/catalogue', '/api/monitor/series', '/api/monitor/usage', '/api/monitor/requests', '/api/monitor/switches', '/api/monitor/lifetime', '/api/monitor/audit', '/api/monitor/alerts', '/api/monitor/storage', '/metrics', '/api/pool', '/api/pool/switches', '/api/pool/events'];
  const WRITES: [string, string][] = [['POST', '/api/monitor/storage/scan'], ['POST', '/api/pool/models/trellis2/load'], ['POST', '/api/pool/models/trellis2/unload'], ['POST', '/api/pool/gpus/0/drain'], ['POST', '/api/pool/gpus/0/resume'], ['PATCH', '/api/pool/models/trellis2'], ['PATCH', '/api/pool']];

  test('every role reads the monitor; only a role with `admin` runs the pool', () => {
    harness();
    const user = { id: 'usr_x', username: 'x', totp_enabled: false, created_at: 1, last_login_at: null, disabled: false, must_change_password: false, email: null, email_verified_at: null, backup_codes_left: 0 };
    for (const role of ['owner', 'operator', 'viewer'] as const) {
      mockState.user = { ...user, role };
      for (const path of READS) expect(guard('GET', path), `${role} GET ${path}`).toBeNull();
      const admin = (ROLE_SCOPES[role] as readonly string[]).some((s) => s === 'admin' || s === '*');
      for (const [method, path] of WRITES) {
        const res = guard(method, path);
        expect(res === null, `${role} ${method} ${path}`).toBe(admin || role === 'owner');
        if (res) expect(res.status).toBe(403);
      }
    }
    mockState.user = null;
    expect(guard('GET', '/api/monitor/snapshot')?.status).toBe(401);
  });
});

describe.runIf(liveEnabled)(`monitor contract against ${LIVE_URL}`, () => {
  test('read routes of a real server parse with the same schemas', async () => {
    const live = await liveSession();
    conforms(MonitorSnapshotSchema, await live.json('/api/monitor/snapshot'), 'live snapshot');
    const c = conforms(MonitorCatalogueSchema, await live.json('/api/monitor/catalogue'), 'live catalogue');
    const names = c.metrics.map((m) => m.name);
    for (let i = 0; i < names.length; i += 16) conforms(MonitorSeriesResponseSchema, await live.json(`/api/monitor/series?metric=${names.slice(i, i + 16).join(',')}&from=-10m&step=10`), 'live series');
    for (const group of ['key', 'model', 'kind']) conforms(MonitorUsageResponseSchema, await live.json(`/api/monitor/usage?range=24h&group=${group}`), `live usage ${group}`);
    conforms(MonitorRequestsResponseSchema, await live.json('/api/monitor/requests?limit=50'), 'live requests');
    conforms(MonitorSwitchesResponseSchema, await live.json('/api/monitor/switches'), 'live switches');
    conforms(MonitorLifetimeSchema, await live.json('/api/monitor/lifetime'), 'live lifetime');
    conforms(MonitorStorageSchema, await live.json('/api/monitor/storage'), 'live storage');
    conforms(MonitorAlertsResponseSchema, await live.json('/api/monitor/alerts'), 'live alerts');
    conforms(MonitorAuditResponseSchema, await live.json('/api/monitor/audit?limit=20'), 'live audit');
    conforms(PoolSnapshotSchema, await live.json('/api/pool'), 'live pool');
    conforms(zod.strictObject({ switches: zod.array(PoolSwitchSchema) }), await live.json('/api/pool/switches'), 'live pool switches');
    expect(conforms(ErrorSchema, await live.json('/api/monitor/series?metric=nope.x', { status: 400 }), 'live unknown metric').error).toEqual({ code: 'invalid_request', message: 'unknown metric: nope.x' });
  });

  test('the live stream sends a snapshot, then frames that fold into a valid snapshot', async () => {
    const live = await liveSession();
    const controller = new AbortController();
    const res = await live.call('GET', '/api/monitor/stream');
    expect(res.status).toBe(200);
    let snap: MonitorSnapshot | null = null;
    const seen: string[] = [];
    if (!res.body) throw new Error('no body');
    for await (const m of parseSSE(res.body, controller.signal)) {
      if (m.comment !== null || m.data === '') continue;
      const data: unknown = JSON.parse(m.data);
      if (m.event === 'snapshot') conforms(MonitorSnapshotSchema, data, 'live stream snapshot');
      else if (m.event === 'fast' || m.event === 'slow') conforms(MonitorFrameSchema, data, `live ${m.event} frame`);
      else if (m.event === 'alert') conforms(MonitorAlertEventSchema, data, 'live alert');
      seen.push(m.event);
      snap = applyMonitorEvent(snap, { event: m.event, data } as MonitorStreamEvent);
      conforms(MonitorSnapshotSchema, snap, `live snapshot after ${m.event}`);
      if (seen.filter((e) => e === 'fast').length >= 3 && seen.includes('slow')) break;
    }
    controller.abort();
    expect(seen[0]).toBe('snapshot');
  }, 40_000);
});
