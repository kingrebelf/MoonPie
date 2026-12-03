import { request as httpRequest } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MonitorAlertsResponse, MonitorCatalogue, MonitorFrame, MonitorLifetime, MonitorRequestsResponse, MonitorSeriesResponse, MonitorSnapshot, MonitorSwitchesResponse, MonitorUsageResponse } from '@moonpie/shared';
import { monitorHooks } from '../../src/monitor/index.js';
import { CHAT, login, sleep, waitFor } from '../helpers.js';
import { startMonitorServer, type MonitorServer } from './helpers.js';

const PASSWORD = 'correct-horse-battery-1';

interface SseEvent {
  event: string | null;
  id: string | null;
  data: string | null;
  comment: boolean;
}

/** Open an SSE stream and collect parsed events. */
function openSse(port: number, path: string, key: string): { events: SseEvent[]; status: Promise<number>; headers: () => Record<string, unknown>; close(): void; bytes(): number } {
  const events: SseEvent[] = [];
  let buffer = '';
  let total = 0;
  let headers: Record<string, unknown> = {};
  let resolveStatus!: (status: number) => void;
  const status = new Promise<number>((resolve) => (resolveStatus = resolve));
  const req = httpRequest({ host: '127.0.0.1', port, path, headers: { authorization: `Bearer ${key}`, accept: 'text/event-stream' } }, (res) => {
    headers = res.headers;
    resolveStatus(res.statusCode ?? 0);
    res.on('data', (chunk: Buffer) => {
      total += chunk.length;
      buffer += chunk.toString('utf8');
      for (;;) {
        const end = buffer.indexOf('\n\n');
        if (end < 0) break;
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const parsed: SseEvent = { event: null, id: null, data: null, comment: false };
        for (const line of block.split('\n')) {
          if (line.startsWith(':')) parsed.comment = true;
          else if (line.startsWith('event: ')) parsed.event = line.slice(7);
          else if (line.startsWith('id: ')) parsed.id = line.slice(4);
          else if (line.startsWith('data: ')) parsed.data = line.slice(6);
        }
        events.push(parsed);
      }
    });
    res.on('error', () => undefined);
  });
  req.on('error', () => resolveStatus(0));
  req.end();
  return { events, status, headers: () => headers, close: () => req.destroy(), bytes: () => total };
}

let server: MonitorServer;
let monitorKey: string;
let llmKey: string;
let adminKey: string;

beforeAll(async () => {
  server = await startMonitorServer({ monitor: { alerts: { rules: { gpu_temp_high: { for_s: 0 } } } } });
  monitorKey = server.createKey({ name: 'grafana', scopes: ['monitor:read'] }).key;
  llmKey = server.createKey({ name: 'laptop', scopes: ['llm'] }).key;
  adminKey = server.createKey({ name: 'root', scopes: ['admin'] }).key;
  await server.app.ctx.users.create('owner', PASSWORD, 'owner');
  await server.app.ctx.users.create('viewer', PASSWORD, 'viewer');
  await waitFor(() => server.service.snapshot() !== null, 5000, 'the first sample');
});
afterAll(() => server.close());

describe('who may read the monitor', () => {
  const routes = ['/api/monitor/snapshot', '/api/monitor/series?metric=gpu.temp_c', '/api/monitor/catalogue', '/api/monitor/usage', '/api/monitor/requests', '/api/monitor/switches', '/api/monitor/lifetime', '/api/monitor/audit', '/api/monitor/alerts', '/metrics'];

  it('needs a credential, and a key needs monitor:read', async () => {
    for (const route of [...routes, '/api/monitor/stream']) {
      expect((await server.call(route)).status, route).toBe(401);
      const denied = await server.call(route, { key: llmKey });
      expect(denied.status, route).toBe(403);
      expect(denied.json.error.code).toBe('scope_denied');
    }
    for (const route of routes) expect((await server.call(route, { key: monitorKey })).status, route).toBe(200);
  });

  it('a viewer session can read everything; nobody can write', async () => {
    const viewer = await login(server as never, 'viewer', PASSWORD);
    for (const route of routes) expect((await server.call(route, { session: viewer })).status, route).toBe(200);
    expect((await server.call('/api/monitor/snapshot', { method: 'POST', session: viewer, body: {} })).status).toBe(404);
  });

  it('no monitor route exists on the public-api listener, /metrics included (ARCHITECTURE section 4)', async () => {
    for (const route of routes) expect((await server.call(route, { key: monitorKey, port: server.publicPort })).status, route).toBe(404);
    expect((await server.call('/api/monitor/stream', { key: adminKey, port: server.publicPort })).status).toBe(404);
    expect((await server.call('/metrics', { key: adminKey, port: server.publicPort })).status).toBe(404);
    expect((await server.call('/metrics', { key: monitorKey })).status).toBe(200);
    expect((await server.call('/metrics', { key: llmKey })).status).toBe(403);
  });
});

describe('snapshot', () => {
  it('holds every section, with real host numbers and the injected GPUs', async () => {
    await waitFor(() => (server.service.snapshot()?.host.cpu.util_pct ?? null) !== null, 5000, 'a CPU reading');
    const response = await server.call('/api/monitor/snapshot', { key: monitorKey });
    expect(response.headers['content-type']).toContain('application/json');
    const snapshot = response.json as MonitorSnapshot;
    expect(Object.keys(snapshot).sort()).toEqual(['alerts', 'auth', 'errors', 'fleet', 'generators', 'gpus', 'health', 'host', 'interval_s', 'llm', 'pool', 'power', 'queues', 'seq', 'services', 'time', 'tunnel']);
    expect(Math.abs(snapshot.time - Date.now() / 1000)).toBeLessThan(5);
    expect(snapshot.gpus.map((gpu) => [gpu.index, gpu.util_pct, gpu.temp_c, gpu.temp_slowdown_c, gpu.fan_pct])).toEqual([[0, 10, 50, 87, null], [1, 80, 61, 87, null]]);
    expect(snapshot.host.cpu.threads).toBeGreaterThan(0);
    expect(snapshot.host.ram.total_mb).toBeGreaterThan(1000);
    expect(snapshot.host.ram.used_mb).toBe((snapshot.host.ram.total_mb as number) - (snapshot.host.ram.available_mb as number));
    expect(snapshot.host.disks.length).toBeGreaterThan(0);
    expect(snapshot.host.disks[0]?.holds).toContain('home');
    expect(snapshot.host.processes[0]).toMatchObject({ key: 'moonpie-server', kind: 'server' });
    expect(snapshot.host.processes[0]?.rss_mb).toBeGreaterThan(20);
    // no sensors helper in the test: GPU board power only, and it says so
    expect(snapshot.power).toMatchObject({ basis: 'gpus', total_w: 210, gpus_w: 210, wall_w: null, cpu_w: null, currency: 'USD', price_per_kwh: 0.12 });
    expect(snapshot.power.sensors).toMatchObject({ present: false, stale: false });
    expect(snapshot.llm).toMatchObject({ state: 'idle', slots_total: 2, slots_busy: 0, rate_source: 'requests' });
    expect(snapshot.llm.replicas[0]).toMatchObject({ id: 'test-model@external', model: 'test-model', slots: null });
    expect(snapshot.queues).toEqual([expect.objectContaining({ model: 'test-model', kind: 'llm', waiting: 0, running: 0, capacity: 2 })]);
    expect(snapshot.pool).toMatchObject({ available: false, gpus: [], replicas: [] });
    expect(snapshot.fleet).toMatchObject({ available: false, sessions_running: 0 });
    expect(snapshot.tunnel).toMatchObject({ enabled: false, running: false, hostnames: [] });
    expect(snapshot.health.find((entry) => entry.collector === 'host')).toMatchObject({ ok: true });
    expect(snapshot.health.find((entry) => entry.collector === 'pool')?.note).toContain('no pool extension');
  });

  it('never carries key secrets, hashes or prompts', async () => {
    await server.call('/v1/chat/completions', { key: llmKey, body: { ...CHAT, messages: [{ role: 'user', content: 'the secret prompt xyzzy-42' }] } });
    await sleep(2500);
    for (const route of ['/api/monitor/snapshot', '/api/monitor/requests', '/api/monitor/usage', '/api/monitor/audit', '/metrics', '/api/monitor/lifetime']) {
      const body = (await server.call(route, { key: monitorKey })).text;
      for (const secret of [llmKey, llmKey.slice(12), monitorKey.slice(12), 'xyzzy-42', 'key_hash', 'password']) expect(body.includes(secret), `${route} leaks ${secret.slice(0, 8)}`).toBe(false);
    }
  });
});

describe('the audit log through monitor:read', () => {
  it('shows no targets and no client addresses; an admin sees them', async () => {
    server.app.ctx.audit.record({ action: 'test.audit_probe', actor: 'system', target: 'usr_secret_target', ip: '203.0.113.9' });
    const viewer = await login(server as never, 'viewer', PASSWORD, { ip: '192.0.2.64' });
    for (const credential of [{ key: monitorKey }, { session: viewer }]) {
      const seen = await server.call('/api/monitor/audit?action=test.audit_probe', credential);
      expect(seen.status).toBe(200);
      expect(seen.json.entries[0]).toMatchObject({ action: 'test.audit_probe', target: null, ip: null });
      expect(seen.text).not.toContain('usr_secret_target');
    }
    expect((await server.call('/api/monitor/audit?action=test.audit_probe', { key: adminKey })).json.entries[0]).toMatchObject({ target: 'usr_secret_target', ip: '203.0.113.9' });
  });
});

describe('stream', () => {
  it('several viewers share one sampler and all get the same frames', async () => {
    const readsBefore = server.gpu.reads;
    const seqBefore = server.service.snapshot()?.seq ?? 0;
    const framesBefore = server.service.stream.framesSerialised;
    const clients = [1, 2, 3, 4, 5].map(() => openSse(server.port, '/api/monitor/stream', monitorKey));
    expect(await clients[0]!.status).toBe(200);
    expect(String(clients[0]!.headers()['content-type'])).toContain('text/event-stream');
    expect(clients[0]!.headers()['cache-control']).toContain('no-cache');
    await waitFor(() => clients.every((client) => client.events.filter((event) => event.event === 'fast').length >= 3 && client.events.some((event) => event.event === 'slow')), 12_000, 'frames on every client');
    expect(server.service.stream.size).toBe(5);
    const ticks = (server.service.snapshot()?.seq ?? 0) - seqBefore;
    const reads = server.gpu.reads - readsBefore;
    // one collection per tick whatever the audience (snapshot requests may add a read or two)
    expect(reads).toBeLessThanOrEqual(ticks + 2);
    // each frame was serialised once, not once per client
    expect(server.service.stream.framesSerialised - framesBefore).toBeLessThanOrEqual(ticks * 2 + 2);

    for (const client of clients) {
      const named = client.events.filter((event) => event.event !== null);
      expect(named[0]?.event).toBe('snapshot');
      const first = JSON.parse(named[0]!.data!) as MonitorSnapshot;
      expect(first.gpus).toHaveLength(2);
      const fast = JSON.parse(client.events.find((event) => event.event === 'fast')!.data!) as MonitorFrame;
      expect(Object.keys(fast.sections).sort()).toEqual(['gpus', 'host', 'llm', 'power', 'queues']);
      expect(fast.seq).toBeGreaterThan(first.seq - 1);
      const slow = JSON.parse(client.events.find((event) => event.event === 'slow')!.data!) as MonitorFrame;
      expect(Object.keys(slow.sections).sort()).toEqual(['alerts', 'auth', 'errors', 'fleet', 'generators', 'health', 'pool', 'services', 'tunnel']);
      // applying frames to the snapshot reproduces the server's state
      const merged = { ...first, ...fast.sections, ...slow.sections };
      expect(Object.keys(merged).sort()).toEqual(Object.keys(first).sort());
    }
    // the same frame reaches everyone byte for byte
    const seqs = clients.map((client) => client.events.filter((event) => event.event === 'fast').map((event) => event.id));
    const shared = seqs[0]!.filter((id) => seqs.every((list) => list.includes(id)));
    expect(shared.length).toBeGreaterThanOrEqual(2);
    const payloads = clients.map((client) => client.events.find((event) => event.event === 'fast' && event.id === shared[0])?.data);
    expect(new Set(payloads).size).toBe(1);
    // ids increase by one tick at a time
    const ids = seqs[0]!.map(Number);
    expect(ids.every((id, index) => index === 0 || id === (ids[index - 1] as number) + 1)).toBe(true);

    for (const client of clients) client.close();
    await waitFor(() => server.service.stream.size === 0, 3000, 'clients to be dropped');
  });

  it('full mode sends whole snapshots as plain messages', async () => {
    const client = openSse(server.port, '/api/monitor/stream?full=1', monitorKey);
    await waitFor(() => client.events.filter((event) => event.data !== null).length >= 3, 8000, 'three snapshots');
    const messages = client.events.filter((event) => event.data !== null);
    expect(messages.every((event) => event.event === null)).toBe(true);
    const seqs = messages.map((event) => (JSON.parse(event.data!) as MonitorSnapshot).seq);
    expect(seqs[2]).toBeGreaterThan(seqs[0] as number);
    expect((JSON.parse(messages[2]!.data!) as MonitorSnapshot).host.cpu.threads).toBeGreaterThan(0);
    client.close();
  });

  it('a stalled client is skipped, not buffered, and gets a fresh snapshot when it drains', async () => {
    // Drive the hub directly with a response that refuses writes.
    const { StreamHub } = await import('../../src/monitor/stream.js');
    const written: string[] = [];
    let accept = true;
    const listeners = new Map<string, () => void>();
    const res = {
      writableEnded: false,
      destroyed: false,
      socket: null,
      writeHead: () => res,
      write: (text: string) => {
        written.push(text);
        return accept;
      },
      on: (event: string, listener: () => void) => {
        listeners.set(event, listener);
        return res;
      },
      end: () => {
        res.writableEnded = true;
      },
      destroy: () => {
        res.destroyed = true;
      },
    };
    let clock = 0;
    let version = 1;
    const hub = new StreamHub(() => JSON.stringify({ seq: version }), { now: () => clock, heartbeatMs: 300, maxBlockedMs: 600 });
    expect(hub.add(res as never, 'frames')).toBe(true);
    expect(written).toEqual(['retry: 3000\n\n', 'event: snapshot\ndata: {"seq":1}\n\n']);
    hub.publish('fast', 2, () => '{"f":2}');
    expect(written.at(-1)).toBe('id: 2\nevent: fast\ndata: {"f":2}\n\n');
    accept = false;
    hub.publish('fast', 3, () => '{"f":3}'); // this write reports a full buffer
    const count = written.length;
    let serialised = 0;
    for (let seq = 4; seq < 50; seq += 1) hub.publish('fast', seq, () => `{"f":${(serialised += 1)}}`);
    expect(written.length).toBe(count); // nothing queued for the blocked client
    expect(serialised).toBe(0); // and nothing serialised for nobody
    accept = true;
    version = 50;
    listeners.get('drain')?.();
    hub.publish('fast', 50, () => '{"f":50}');
    expect(written.at(-1)).toBe('event: snapshot\ndata: {"seq":50}\n\n');
    hub.publish('slow', 51, () => '{"s":51}');
    expect(written.at(-1)).toBe('id: 51\nevent: slow\ndata: {"s":51}\n\n');

    // heartbeat when idle
    clock = 400;
    await sleep(250);
    expect(written.at(-1)).toBe(': hb\n\n');
    // a client blocked for too long is disconnected
    accept = false;
    hub.publish('fast', 52, () => '{}');
    clock = 2000;
    await sleep(250);
    expect(res.destroyed).toBe(true);
    expect(hub.size).toBe(0);
    hub.close();
  });

  it('refuses clients beyond the limit', async () => {
    const { StreamHub } = await import('../../src/monitor/stream.js');
    const hub = new StreamHub(() => '{}', { maxClients: 1 });
    const res = (): unknown => ({ writableEnded: false, destroyed: false, socket: null, writeHead: () => undefined, write: () => true, on: () => undefined, end: () => undefined, destroy: () => undefined });
    expect(hub.add(res() as never, 'frames')).toBe(true);
    expect(hub.add(res() as never, 'frames')).toBe(false);
    hub.close();
  });
});

describe('series, catalogue and Prometheus over HTTP', () => {
  it('serves the catalogue with cadences and retention', async () => {
    const catalogue = (await server.call('/api/monitor/catalogue', { key: monitorKey })).json as MonitorCatalogue;
    expect(catalogue.metrics.length).toBeGreaterThan(60);
    expect(catalogue.metrics.find((metric) => metric.name === 'gpu.temp_c')).toEqual({ name: 'gpu.temp_c', unit: '°C', description: 'GPU core temperature', labels: ['gpu'], type: 'gauge', cadence: 'fast', source: 'monitor' });
    expect(catalogue.retention).toEqual({ raw_s: 86400, rollup_1m_s: 30 * 86400, rollup_1h_s: 365 * 86400 });
    expect(catalogue.cadence).toMatchObject({ fast_interval_s: 1, slow_interval_s: 2 });
  });

  it('returns stored samples as aligned series', async () => {
    await waitFor(() => server.service.store.counts().raw > 100, 8000, 'stored samples');
    const response = await server.call('/api/monitor/series?metric=gpu.temp_c,host.cpu_pct&from=-60&step=5', { key: monitorKey });
    expect(response.status).toBe(200);
    const series = response.json as MonitorSeriesResponse;
    expect(series).toMatchObject({ tier: 'raw', step_s: 5 });
    expect(series.series.map((line) => line.key)).toEqual(['gpu.temp_c{gpu=0}', 'gpu.temp_c{gpu=1}', 'host.cpu_pct']);
    for (const line of series.series) {
      expect(line.avg).toHaveLength(series.times.length);
      expect(line.last).toHaveLength(series.times.length);
    }
    const gpu1 = series.series[1]!;
    expect(gpu1.max.filter((value) => value !== null).every((value) => value === 61)).toBe(true);
    expect(gpu1.avg.some((value) => value === 61)).toBe(true);
    const filtered = (await server.call('/api/monitor/series?metric=gpu.temp_c&labels=gpu=0&from=-60', { key: monitorKey })).json as MonitorSeriesResponse;
    expect(filtered.series.map((line) => line.key)).toEqual(['gpu.temp_c{gpu=0}']);
  });

  it('rejects bad series queries with 400', async () => {
    const cases: [string, string][] = [
      ['', 'metric is required'],
      ['metric=nope.nothing', 'unknown metric'],
      ['metric=gpu.temp_c&from=yesterday', 'from and to'],
      ['metric=gpu.temp_c&from=-60&to=-120', 'to must be later'],
      ['metric=gpu.temp_c&step=fast', 'step must be'],
      ['metric=gpu.temp_c&step=0', 'step must be'],
      ['metric=gpu.temp_c&labels=gpu', 'labels must look like'],
      ['metric=gpu.temp_c&from=0', '400 days'],
    ];
    for (const [query, message] of cases) {
      const response = await server.call(`/api/monitor/series?${query}`, { key: monitorKey });
      expect(response.status, query).toBe(400);
      expect(response.json.error.message, query).toContain(message);
    }
    for (const route of ['/api/monitor/usage?range=2y', '/api/monitor/usage?group=planet', '/api/monitor/requests?limit=0', '/api/monitor/requests?limit=abc', '/api/monitor/requests?status=weird', '/api/monitor/requests?before=x', '/api/monitor/switches?since=soon', '/api/monitor/audit?before=x', '/api/monitor/audit?limit=99999']) {
      expect((await server.call(route, { key: monitorKey })).status, route).toBe(400);
    }
  });

  it('exposes Prometheus text with the current values', async () => {
    const response = await server.call('/metrics', { key: monitorKey });
    expect(response.headers['content-type']).toBe('text/plain; version=0.0.4; charset=utf-8');
    const lines = response.text.trimEnd().split('\n');
    const sample = /^[a-zA-Z_:][a-zA-Z0-9_:]*(\{[^}]*\})? -?[0-9.e+-]+$/;
    for (const line of lines) expect(line.startsWith('# HELP ') || line.startsWith('# TYPE ') || sample.test(line), line).toBe(true);
    expect(lines).toContain('moonpie_gpu_temp_c{gpu="1"} 61');
    expect(lines).toContain('moonpie_power_gpus_w 210');
    expect(lines).toContain('# TYPE moonpie_gpu_temp_c gauge');
    expect(lines.some((line) => line.startsWith('moonpie_build_info{version="'))).toBe(true);
    expect(lines.some((line) => line.startsWith('moonpie_http_requests_total{route="GET /api/monitor/snapshot",class="ok"}'))).toBe(true);
    expect(new Set(lines.filter((line) => !line.startsWith('#')).map((line) => line.slice(0, line.lastIndexOf(' ')))).size).toBe(lines.filter((line) => !line.startsWith('#')).length);
  });
});

describe('usage, requests, switches, lifetime, audit', () => {
  it('counts a chat request under its key, model and kind', async () => {
    const chat = await server.call('/v1/chat/completions', { key: llmKey, body: CHAT });
    expect(chat.status).toBe(200);
    const byKey = (await server.call('/api/monitor/usage?range=1h&group=key', { key: monitorKey })).json as MonitorUsageResponse;
    const row = byKey.rows.find((entry) => entry.label === 'laptop');
    expect(row).toMatchObject({ type: 'api_key', active: true, legacy: false });
    expect(row?.totals.requests).toBeGreaterThanOrEqual(1);
    expect(row?.totals.output_tokens).toBeGreaterThan(0);
    expect(row?.totals.generation_seconds).toBeGreaterThan(0);
    expect(row?.series).toHaveLength(60);
    expect(byKey.rows.some((entry) => entry.label === 'grafana' && entry.totals.requests === 0)).toBe(true);
    const byModel = (await server.call('/api/monitor/usage?range=24h&group=model', { key: monitorKey })).json as MonitorUsageResponse;
    expect(byModel.rows.find((entry) => entry.id === 'test-model')?.totals.requests).toBeGreaterThanOrEqual(1);
    const byKind = (await server.call('/api/monitor/usage?range=7d&group=kind', { key: monitorKey })).json as MonitorUsageResponse;
    expect(byKind.rows.map((entry) => entry.id)).toContain('llm');
  });

  it('lists recent requests with key names, pages them, and guards bodies', async () => {
    for (let i = 0; i < 3; i += 1) await server.call('/v1/chat/completions', { key: llmKey, body: CHAT });
    const page = (await server.call('/api/monitor/requests?limit=2', { key: monitorKey })).json as MonitorRequestsResponse;
    expect(page.requests).toHaveLength(2);
    expect(page.bodies_logged).toBe(false);
    expect(page.requests[0]).toMatchObject({ key_name: 'laptop', user_name: null, model: 'test-model', route: '/v1/chat/completions', status: 200, class: 'standard', stream: false });
    for (const field of ['time', 'queue_wait_ms', 'duration_ms', 'prompt_tokens', 'cached_tokens', 'output_tokens']) expect(typeof (page.requests[0] as unknown as Record<string, unknown>)[field], field).toBe('number');
    expect(page.requests[0]).not.toHaveProperty('client_ip');
    expect(page.requests[0]).not.toHaveProperty('request_body');
    expect(page.next_before).toBe(page.requests[1]?.time);
    const next = (await server.call(`/api/monitor/requests?limit=2&before=${page.next_before}`, { key: monitorKey })).json as MonitorRequestsResponse;
    expect(next.requests.every((row) => row.time < (page.next_before as number))).toBe(true);
    expect(page.totals.requests).toBeGreaterThanOrEqual(4);
    expect(((await server.call('/api/monitor/requests?status=error', { key: monitorKey })).json as MonitorRequestsResponse).requests).toEqual([]);
    expect(((await server.call('/api/monitor/requests?model=nope', { key: monitorKey })).json as MonitorRequestsResponse).requests).toEqual([]);
    // bodies: off in settings, so nobody gets them; and never without the admin scope
    const refused = await server.call('/api/monitor/requests?bodies=1', { key: adminKey });
    expect(refused.status).toBe(403);
    expect(refused.json.error.message).toContain('not stored');
    expect((await server.call('/api/monitor/requests?bodies=1', { key: monitorKey })).status).toBe(403);
  });

  it('reports switches with statistics', async () => {
    const insert = (time: number, model: string, action: string, ms: number): void => {
      server.app.ctx.db.run("INSERT INTO switches (time, model, replica, gpu, action, cause, duration_ms, ok) VALUES (?,?,?,1,?,'test',?,1)", time, model, `${model}@gpu1`, action, ms);
    };
    const now = Date.now() / 1000;
    insert(now - 100, 'flux', 'evict', 2000);
    insert(now - 80, 'video', 'load', 30000);
    const report = (await server.call('/api/monitor/switches?since=-1h', { key: monitorKey })).json as MonitorSwitchesResponse;
    expect(report.rows.map((row) => row.model)).toEqual(['video', 'flux']);
    expect(report.stats).toEqual([expect.objectContaining({ model: 'video', count: 1, avg_ms: 32000, unload_avg_ms: 2000, load_avg_ms: 30000, last_gpu: 1, last_cause: 'test' })]);
    await waitFor(async () => ((await server.call('/api/monitor/snapshot', { key: monitorKey })).json as MonitorSnapshot).pool.switches_last_hour === 2, 6000, 'switches in the snapshot');
  });

  it('reports lifetime totals with the editable price basis', async () => {
    await waitFor(async () => ((await server.call('/api/monitor/lifetime', { key: monitorKey })).json as MonitorLifetime).tokens.requests >= 4, 40_000, 'the ledger to fold');
    const lifetime = (await server.call('/api/monitor/lifetime', { key: monitorKey })).json as MonitorLifetime;
    expect(lifetime.tokens.total_tokens).toBe(lifetime.tokens.input_tokens + lifetime.tokens.cached_tokens + lifetime.tokens.output_tokens);
    expect(lifetime.tokens.output_tokens).toBeGreaterThan(0);
    expect(lifetime.prices).toMatchObject({ llm_input_per_m: 0.15, llm_cached_input_per_m: 0.016, llm_output_per_m: 0.47, image_each: 0.012, asset_3d_each: 0.1, sound_each: 0.02, video_per_second: 0.04, electricity_per_kwh: 0.12 });
    expect(lifetime.energy.kwh).toBeGreaterThanOrEqual(0);
    expect(lifetime.baseline).toBeNull();
    // the owner edits a price through settings: it applies at once
    const patched = await server.call('/api/settings', { method: 'PATCH', key: adminKey, body: { monitor: { prices: { llm_output_per_m: 47 }, price_per_kwh: 0.5 } } });
    expect(patched.status).toBe(200);
    const after = (await server.call('/api/monitor/lifetime', { key: monitorKey })).json as MonitorLifetime;
    expect(after.prices.llm_output_per_m).toBe(47);
    expect(after.savings.llm).toBeGreaterThanOrEqual(lifetime.savings.llm);
    await waitFor(() => server.service.snapshot()?.power.price_per_kwh === 0.5, 5000, 'the new electricity price');
  });

  it('shows the audit log and counts auth failures', async () => {
    for (let i = 0; i < 3; i += 1) await server.call('/api/auth/login', { body: { username: 'owner', password: 'wrong-password-123' } });
    await server.call('/api/monitor/snapshot', { key: 'mp_deadbeef_notakeynotakeynotakeynotakeynotakeynotakey1' });
    const audit = (await server.call('/api/monitor/audit?action=auth.&limit=50', { key: monitorKey })).json as { entries: { action: string; ok: boolean }[] };
    expect(audit.entries.filter((entry) => entry.action === 'auth.login_failed').length).toBeGreaterThanOrEqual(3);
    expect(audit.entries.some((entry) => entry.action === 'auth.key_rejected')).toBe(true);
    await waitFor(() => (server.service.snapshot()?.auth.failed_logins_5m ?? 0) >= 3 && (server.service.snapshot()?.auth.rejected_credentials_5m ?? 0) >= 1, 6000, 'auth counters');
    const snapshot = server.service.snapshot()!;
    expect(snapshot.auth.failed_logins_1h).toBeGreaterThanOrEqual(3);
    expect(snapshot.errors.by_route.some((entry) => entry.route === 'POST /api/auth/login' && entry.errors_4xx >= 3)).toBe(true);
    expect(snapshot.errors.requests_5m).toBeGreaterThan(10);
  });
});

describe('alerts end to end', () => {
  it('a hot GPU fires an alert in the snapshot, the stream and the alerts route, then resolves', async () => {
    const stream = openSse(server.port, '/api/monitor/stream', monitorKey);
    await stream.status;
    server.gpu.gpus[1]!.temp_c = 85;
    await waitFor(() => stream.events.some((event) => event.event === 'alert'), 8000, 'an alert event');
    const event = JSON.parse(stream.events.find((entry) => entry.event === 'alert')!.data!) as { alert: { id: string; state: string } };
    expect(event.alert).toMatchObject({ id: 'gpu_temp_high:1', state: 'firing', severity: 'warning', value: 85 });
    const snapshot = (await server.call('/api/monitor/snapshot', { key: monitorKey })).json as MonitorSnapshot;
    expect(snapshot.alerts.map((alert) => [alert.id, alert.state])).toContainEqual(['gpu_temp_high:1', 'firing']);
    const alerts = (await server.call('/api/monitor/alerts', { key: monitorKey })).json as MonitorAlertsResponse;
    expect(alerts.firing.map((alert) => alert.id)).toEqual(['gpu_temp_high:1']);
    expect(alerts.rules.map((rule) => rule.id)).toEqual(['gpu_temp_high', 'gpu_throttled', 'gpu_vram_foreign', 'gpu_ecc_errors', 'disk_low', 'ram_low', 'swap_full', 'service_crash_loop', 'queue_wait_high', 'tunnel_down', 'schedule_failing', 'auth_failures', 'owner_no_recovery_email', 'owner_no_totp', 'recovery_flood', 'sensor_stale', 'event_loop_stalled', 'security_owner_new_address', 'security_privileged_key', 'security_danger_setting', 'security_csrf_failures']);
    // Security rules are listed but off until `monitor.alerts.security` is on (SEC-F09).
    expect(alerts.rules.filter((rule) => rule.id.startsWith('security_')).every((rule) => !rule.enabled)).toBe(true);
    expect(alerts.rules[0]).toMatchObject({ threshold: 5, for_s: 0, enabled: true });
    expect(alerts.webhook_configured).toBe(false);
    expect((await server.call('/metrics', { key: monitorKey })).text).toContain('moonpie_alerts_firing 1');

    server.gpu.gpus[1]!.temp_c = 61;
    await waitFor(() => stream.events.filter((entry) => entry.event === 'alert').length >= 2, 20_000, 'the alert to resolve');
    const resolved = JSON.parse(stream.events.filter((entry) => entry.event === 'alert')[1]!.data!) as { alert: { state: string; resolved_at: number | null; fired_at: number } };
    expect(resolved.alert.state).toBe('resolved');
    expect(resolved.alert.resolved_at).toBeGreaterThan(resolved.alert.fired_at);
    const history = ((await server.call('/api/monitor/alerts', { key: monitorKey })).json as MonitorAlertsResponse).history;
    expect(history.slice(0, 2).map((alert) => alert.state)).toEqual(['resolved', 'firing']);
    stream.close();
  });
});

describe('plug-in points', () => {
  it('other modules publish metrics, the pool snapshot and fleet numbers through hooks', async () => {
    const hooks = monitorHooks(server.app.ctx);
    let tokens = 1000;
    hooks.registerSource({
      name: 'generators',
      metrics: [{ name: 'generators.vram_cache_mb', unit: 'MiB', description: 'Weights kept warm in RAM', labels: ['kind'], type: 'gauge', cadence: 'slow', source: 'generators' }],
      collect: () => [{ metric: 'generators.vram_cache_mb', labels: { kind: 'image' }, value: 4096 }, { metric: 'not.declared', value: 1 }],
    });
    hooks.registerSource({ name: 'broken', metrics: [], collect: () => { throw new Error('boom'); } });
    hooks.setAgentsProvider(() => ({ sessions_running: 3, sessions_waiting: 2, sessions_awaiting_permission: 1, sessions_total: 9, fleets_running: 1, tokens_total: (tokens += 500) }));
    hooks.setPoolProvider(() => ({
      time: Date.now() / 1000,
      gpus: [{ index: 1, name: 'Fake GPU', vram_total_mb: 32768, vram_used_mb: 9000, vram_reserved_mb: 0, draining: false, residents: ['flux@gpu1'] }],
      replicas: [{ id: 'flux@gpu1', model: 'flux', kind: 'image', gpus: [1], state: 'ready', borrowed: false, capacity: 1, busy: 1, loaded_at: 1, last_used_at: 2 }],
      llm_replicas: [], queues: [{ model: 'flux', waiting: 2, running: 1, oldest_wait_s: 12.34, waiting_reason: 'waiting for GPU 1: video busy (1 job)' }], llm_queues: [], leases: [],
      decisions: [{ time: 1, model: 'flux', gpu: 1, reason: 'waiting for GPU 1: video busy (1 job)' }], problems: [{ model: 'ghost', reason: 'no weights' }],
    }));
    await waitFor(() => server.service.snapshot()?.fleet.available === true && (server.service.snapshot()?.fleet.tokens_per_s ?? 0) > 0, 8000, 'fleet numbers');
    const snapshot = (await server.call('/api/monitor/snapshot', { key: monitorKey })).json as MonitorSnapshot;
    expect(snapshot.fleet).toMatchObject({ available: true, sessions_running: 3, sessions_waiting: 2, sessions_awaiting_permission: 1, sessions_total: 9 });
    expect(snapshot.pool).toMatchObject({ available: true, resident: { '1': ['flux'] } });
    expect(snapshot.pool.replicas[0]).toMatchObject({ id: 'flux@gpu1', kind: 'image' });
    expect(snapshot.gpus[1]?.resident_models).toEqual(['flux']);
    expect(snapshot.queues.find((queue) => queue.model === 'flux')).toMatchObject({ kind: 'image', waiting: 2, running: 1, capacity: 1, free_slots: 0, oldest_wait_s: 12.3, waiting_reason: 'waiting for GPU 1: video busy (1 job)' });
    expect(snapshot.pool.decisions).toEqual([{ time: 1, model: 'flux', gpu: 1, reason: 'waiting for GPU 1: video busy (1 job)' }]);
    expect(snapshot.pool.problems).toEqual([{ model: 'ghost', reason: 'no weights' }]);
    expect(snapshot.health.find((entry) => entry.collector === 'source:broken')).toMatchObject({ ok: false, note: 'boom' });
    expect(snapshot.health.find((entry) => entry.collector === 'source:generators')).toMatchObject({ ok: true });
    expect(snapshot.health.find((entry) => entry.collector === 'pool')?.note).toBeNull();
    const metrics = (await server.call('/metrics', { key: monitorKey })).text;
    expect(metrics).toContain('moonpie_generators_vram_cache_mb{kind="image"} 4096');
    expect(metrics).toContain('moonpie_queue_waiting{model="flux"} 2');
    expect(metrics).not.toContain('not_declared');
    const catalogue = (await server.call('/api/monitor/catalogue', { key: monitorKey })).json as MonitorCatalogue;
    expect(catalogue.metrics.find((metric) => metric.name === 'generators.vram_cache_mb')).toMatchObject({ source: 'generators', unit: 'MiB' });
    hooks.setPoolProvider(null);
  });
});
