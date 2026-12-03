/**
 * Mock health watchdog (`/api/watchdog/*`): checks, incidents, mutes, test notifications, the push topic, the
 * download bandwidth guard and the live notification stream. The incidents mirror a real outage: the public address
 * went down because `python3 hf download` saturated the line with 66 connections, and a model failed to load with
 * cudaMalloc out of memory. The config section `watchdog` lives here (`watchdogStore`), so `PATCH /api/settings`
 * (routes-admin) and these routes see the same object. Who may call what is decided in `index.ts`.
 */
import { WatchdogConfigSchema } from '../types';
import type {
  BandwidthStatus, WatchdogChannelStatus, WatchdogCheck, WatchdogConfig, WatchdogEvent, WatchdogIncident, WatchdogMute, WatchdogNotifyEvent, WatchdogStatus,
} from '../types';
import { N, S, err, json, notFound, sse } from './router';
import type { Router } from './router';
import { worldSeconds } from './routes-auth';
import { mockState, recordAudit } from './state';

function seedConfig(): WatchdogConfig {
  return WatchdogConfigSchema.parse({ notify: { email: { enabled: true }, quiet_hours: { enabled: true } } });
}

/** The `watchdog` config section, shared with `PATCH /api/settings` in routes-admin. */
export const watchdogStore: { config: WatchdogConfig } = { config: seedConfig() };

/** Validate a `watchdog` patch merged onto the current section: the new section, or `watchdog.x: reason` issues. */
export function mergeWatchdog(merged: unknown): { ok: true; config: WatchdogConfig } | { ok: false; issues: string[] } {
  const r = WatchdogConfigSchema.safeParse(merged ?? {});
  if (r.success) return { ok: true, config: r.data };
  return { ok: false, issues: r.error.issues.map((i) => `watchdog.${i.path.join('.')}: ${i.message}`) };
}

/** The download guard as `settings.models` says (routes-admin keeps it current). */
export const bandwidthMock: { limitMbS: number; maxConnections: number } = { limitMbS: 5, maxConnections: 2 };

const HOST = 'strata.example.com';

/** The incidents of the mock, opened relative to `now` (epoch seconds). Newest first. */
export function seedIncidents(now: number): WatchdogIncident[] {
  const loadAt = now - 25 * 60;
  const publicAt = now - 3 * 3600 - 17 * 60;
  const publicEnd = publicAt + 21 * 60;
  const certAt = now - 2 * 86400 - 5 * 3600;
  const clock = (t: number): string => new Date(t * 1000).toISOString().slice(11, 19);
  return [
    {
      id: 'inc_mock0002load',
      alert_id: 'model_load_failed:deepseek-v4.1-flash',
      rule: 'model_load_failed',
      severity: 'warning',
      state: 'open',
      title: 'A model failed to load',
      message: 'deepseek-v4.1-flash did not start on GPU 2: cudaMalloc failed (out of memory).',
      cause: 'GPU 2 had 1.1 GiB free when the model asked for 14.6 GiB: flux-dev (image worker) was holding 29.8 GiB of it.',
      action: 'Unload the image worker on GPU 2 (Monitor → GPU 2 → Unload), or give the model a GPU with more free memory in Settings → Model library. Lower ctx_size if it must share the card.',
      opened_at: loadAt,
      resolved_at: null,
      acknowledged_at: null,
      acknowledged_by: null,
      request_ids: ['req_8f2c1a9d4e7b', 'req_8f2c1a9d4e7c'],
      excerpts: [
        {
          source: 'llama-deepseek-v4.1-flash.log',
          lines: [
            `${clock(loadAt - 4)} llama_model_load: loading model from /mnt/models/llm/deepseek-v4.1-flash-Q4_K_M.gguf`,
            `${clock(loadAt - 3)} llama_model_load: offloading 61 repeating layers to GPU`,
            `${clock(loadAt - 2)} ggml_backend_cuda_buffer_type_alloc_buffer: allocating 14952.31 MiB on device 2: cudaMalloc failed: out of memory`,
            `${clock(loadAt - 2)} llama_model_load: error loading model: unable to allocate CUDA2 buffer`,
            `${clock(loadAt - 1)} main: error: unable to load model`,
          ],
        },
        {
          source: 'server.log',
          lines: [
            `${clock(loadAt - 5)} INFO  pool: starting deepseek-v4.1-flash on gpu 2 (request req_8f2c1a9d4e7b)`,
            `${clock(loadAt)} ERROR pool: deepseek-v4.1-flash exited with code 1 during load (req_8f2c1a9d4e7b)`,
            `${clock(loadAt + 1)} WARN  gateway: 503 model_unavailable for req_8f2c1a9d4e7c`,
          ],
        },
      ],
      deliveries: [
        { channel: 'web', event: 'firing', at: loadAt + 31, result: 'sent' },
        { channel: 'desktop', event: 'firing', at: loadAt + 31, result: 'sent' },
        { channel: 'email', event: 'firing', at: loadAt + 31, result: 'failed: outgoing mail is not set up' },
      ],
      details: { model: 'deepseek-v4.1-flash', gpu: 2, needed_mib: 14952, free_mib: 1126 },
    },
    {
      id: 'inc_mock0001public',
      alert_id: `public_down:${HOST}`,
      rule: 'public_down',
      severity: 'critical',
      state: 'resolved',
      title: 'Public address not reachable',
      message: `https://${HOST}/health failed 3 times in a row (timeout after 10 s).`,
      cause: 'The internet line was saturated: 19.7 MB/s down of 20 MB/s (98%) for 4 min. Most connections: python3 hf download (pid 41822, 66 connections), not Moon-Pie. cloudflared lost 3 of its 4 edge connections.',
      action: 'Stop or slow the download (hf download --max-workers 2), or set a bandwidth limit on it. Moon-Pie\'s own downloads stay under the download guard in Settings → Model library.',
      opened_at: publicAt,
      resolved_at: publicEnd,
      acknowledged_at: publicAt + 6 * 60,
      acknowledged_by: 'owner',
      request_ids: ['req_4b1e0c7a9f21'],
      excerpts: [
        {
          source: 'cloudflared.log',
          lines: [
            `${clock(publicAt - 40)} WRN Connection terminated error="timeout: no recent network activity" connIndex=1`,
            `${clock(publicAt - 22)} ERR Failed to serve tunnel connection error="context canceled" connIndex=3`,
            `${clock(publicAt - 9)} ERR Request failed error="Incoming request ended abruptly: context canceled" connIndex=0 dest=https://${HOST}/health`,
            `${clock(publicAt)} INF Retrying connection in up to 4s connIndex=1`,
          ],
        },
        {
          source: 'server.log',
          lines: [
            `${clock(publicAt - 30)} WARN watchdog: network rx 19.7 MB/s (98% of 20 MB/s), top: python3 hf download pid 41822 (66 connections)`,
            `${clock(publicAt)} ERROR watchdog: public https://${HOST}/health failed 3 times (timeout) req_4b1e0c7a9f21`,
          ],
        },
      ],
      deliveries: [
        { channel: 'web', event: 'firing', at: publicAt + 2, result: 'sent' },
        { channel: 'desktop', event: 'firing', at: publicAt + 2, result: 'sent' },
        { channel: 'push', event: 'firing', at: publicAt + 2, result: 'skipped: push is off' },
        { channel: 'web', event: 'resolved', at: publicEnd + 1, result: 'sent' },
      ],
      details: { url: `https://${HOST}/health`, rx_pct: 98, top: [{ pid: 41822, name: 'python3 hf download', connections: 66, moonpie: false }] },
    },
    {
      id: 'inc_mock0000cert',
      alert_id: 'cert_expiry:cloudflared cert.pem',
      rule: 'cert_expiry',
      severity: 'warning',
      state: 'resolved',
      title: 'A certificate expires soon',
      message: 'cloudflared cert.pem expires in 12 days.',
      cause: 'The Cloudflare origin certificate was issued a year ago.',
      action: 'Run cloudflared tunnel login again on the server, or replace cert.pem.',
      opened_at: certAt,
      resolved_at: certAt + 3 * 3600,
      acknowledged_at: null,
      acknowledged_by: null,
      request_ids: [],
      excerpts: [],
      deliveries: [{ channel: 'web', event: 'firing', at: certAt + 1, result: 'sent' }],
      details: {},
    },
  ];
}

const CHECKS: Omit<WatchdogCheck, 'state' | 'message'>[] = [
  { rule: 'public_down', title: 'Public address', severity: 'critical' },
  { rule: 'tunnel_degraded', title: 'Cloudflare tunnel', severity: 'warning' },
  { rule: 'line_saturated', title: 'Internet line', severity: 'warning' },
  { rule: 'model_load_failed', title: 'Model loads', severity: 'warning' },
  { rule: 'job_failure_streak', title: 'Generator jobs', severity: 'warning' },
  { rule: 'db_slow', title: 'Database', severity: 'critical' },
  { rule: 'cert_expiry', title: 'Certificates', severity: 'warning' },
  { rule: 'gpu_xid', title: 'GPU errors (Xid)', severity: 'critical' },
];

export function registerWatchdog(router: Router, world: unknown): void {
  const now = (): number => worldSeconds(world);
  watchdogStore.config = seedConfig();
  bandwidthMock.limitMbS = 5;
  bandwidthMock.maxConnections = 2;
  const incidents = seedIncidents(now());
  let mutes: WatchdogMute[] = [];
  let topic = 'mp-7Kq2v9XhTz4R';
  let lastRun = now() - 12;
  const listeners = new Set<(e: WatchdogEvent) => void>();
  const cfg = (): WatchdogConfig => watchdogStore.config;

  const activeMutes = (): WatchdogMute[] => {
    mutes = mutes.filter((m) => m.until === null || m.until > now());
    return mutes;
  };
  const isMuted = (rule: string): boolean => cfg().notify.muted.includes(rule) || activeMutes().some((m) => m.id === rule || m.id.startsWith(`${rule}:`));

  const checks = (): WatchdogCheck[] =>
    CHECKS.map((c) => {
      const open = incidents.find((i) => i.rule === c.rule && i.state === 'open');
      const severity = cfg().notify.severity[c.rule] ?? c.severity;
      if (!cfg().enabled) return { ...c, severity, state: 'off', message: null };
      if (c.rule === 'gpu_xid') return { ...c, severity, state: 'off', message: 'The service user may not read the kernel log.' };
      if (isMuted(c.rule)) return { ...c, severity, state: 'muted', message: open?.message ?? null };
      if (open) return { ...c, severity, state: 'firing', message: open.message };
      return { ...c, severity, state: 'ok', message: null };
    });

  const channels = (): WatchdogChannelStatus[] => {
    const n = cfg().notify;
    const last = (channel: string) => {
      const d = incidents.flatMap((i) => i.deliveries).filter((x) => x.channel === channel).sort((a, b) => b.at - a.at)[0];
      return d ? { at: d.at, result: d.result } : null;
    };
    return [
      { channel: 'web', enabled: true, ready: true, problems: [], last: last('web') },
      { channel: 'desktop', enabled: n.desktop.enabled, ready: true, problems: [], last: last('desktop') },
      { channel: 'email', enabled: n.email.enabled, ready: false, problems: ['outgoing mail is not set up'], last: last('email') },
      { channel: 'webhook', enabled: n.webhooks.length > 0, ready: n.webhooks.length > 0, problems: n.webhooks.length ? [] : ['no webhook is set'], last: null },
      { channel: 'chat', enabled: n.chat.enabled, ready: false, problems: n.chat.enabled ? ['no owner has a linked chat with notifications on'] : [], last: null },
      { channel: 'push', enabled: n.push.enabled, ready: n.push.enabled, problems: [], last: last('push') },
    ];
  };

  const status = (): WatchdogStatus => {
    const t = now();
    return {
      enabled: cfg().enabled,
      last_run_at: lastRun,
      checks: checks(),
      open_incidents: incidents.filter((i) => i.state === 'open').length,
      quiet_now: false,
      channels: channels(),
      mutes: activeMutes(),
      probes: {
        public: [{ url: `https://${HOST}/health`, ok: true, status: 200, ms: 184, failures_in_row: 0, checked_at: lastRun, error: null }],
        tunnel: { metrics_ok: true, ha_connections: 4, errors_per_min: 0.2, timeouts_per_min: 0, last_error: null },
        network: {
          interface: 'eno1', rx_bps: 2_340_000 + Math.round(Math.sin(t / 13) * 300_000), tx_bps: 410_000, line_down_bps: cfg().network.line_down_mb_s * 1e6, rx_pct: 11.7,
          top: [
            { pid: 41822, name: 'python3 hf download', connections: 8, moonpie: false },
            { pid: 2211, name: 'node moonpie-server', connections: 14, moonpie: true },
            { pid: 1893, name: 'cloudflared', connections: 4, moonpie: true },
          ],
        },
        db: { ok: true, ms: 3, errors_5m: 0, last_error: null },
        certs: [
          { source: `https://${HOST}`, subject: `CN=${HOST}`, expires_at: t + 71 * 86400, days_left: 71 },
          { source: 'cloudflared cert.pem', subject: 'CN=Cloudflare Origin', expires_at: t + 353 * 86400, days_left: 353 },
        ],
        xid: [],
      },
    };
  };

  const emit = (event: WatchdogNotifyEvent, inc: WatchdogIncident | null, title: string, body: string): void => {
    const { excerpts: _e, deliveries: _d, ...summary } = inc ?? ({} as WatchdogIncident);
    const e: WatchdogEvent = {
      event, time: now(), host: HOST, severity: inc?.severity ?? 'info', title, body, incident: inc ? summary : null,
      link: inc ? `/incidents?id=${encodeURIComponent(inc.id)}` : '/incidents', desktop: cfg().notify.desktop.enabled,
    };
    for (const l of listeners) l(e);
  };

  router.get('/api/watchdog/status', () => json(status()));
  router.post('/api/watchdog/run', () => {
    lastRun = now();
    return json(status());
  });
  router.get('/api/watchdog/incidents', (ctx) => {
    const state = ctx.query.get('state');
    if (state !== null && state !== 'open' && state !== 'resolved') return err(400, 'invalid_request', 'state: open or resolved');
    const limit = Math.min(200, Math.max(1, N(ctx.query.get('limit'), 50)));
    const before = ctx.query.get('before') === null ? null : N(ctx.query.get('before'), Number.POSITIVE_INFINITY);
    const list = incidents
      .filter((i) => (state === null || i.state === state) && (before === null || i.opened_at < before))
      .sort((a, b) => b.opened_at - a.opened_at)
      .slice(0, limit);
    return json({ incidents: list.map(({ excerpts: _x, ...rest }) => rest), next_before: list.length === limit ? (list.at(-1)?.opened_at ?? null) : null });
  });
  router.get('/api/watchdog/incidents/:id', (ctx) => {
    const inc = incidents.find((i) => i.id === ctx.params['id']);
    return inc ? json(inc) : notFound('no such incident');
  });
  router.post('/api/watchdog/incidents/:id/ack', (ctx) => {
    const inc = incidents.find((i) => i.id === ctx.params['id']);
    if (!inc) return notFound('no such incident');
    inc.acknowledged_at = now();
    inc.acknowledged_by = mockState.user?.username ?? 'owner';
    recordAudit('watchdog.ack', inc.id);
    return json(inc);
  });
  router.get('/api/watchdog/mutes', () => json({ mutes: activeMutes() }));
  router.post('/api/watchdog/mutes', (ctx) => {
    const id = S(ctx.body['id']).trim();
    const minutes = ctx.body['minutes'];
    if (!id || id.length > 200) return err(400, 'invalid_request', 'id: a rule or alert id');
    if (minutes !== null && (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > 525600)) return err(400, 'invalid_request', 'minutes: a whole number of minutes, or null');
    const t = now();
    mutes = [...activeMutes().filter((m) => m.id !== id), { id, until: minutes === null ? null : t + minutes * 60, by: mockState.user?.username ?? 'owner', created_at: t }];
    recordAudit('watchdog.mute', id, { minutes });
    return json({ mutes: activeMutes() });
  });
  router.delete('/api/watchdog/mutes/:id', (ctx) => {
    const id = ctx.params['id'] ?? '';
    if (!activeMutes().some((m) => m.id === id)) return notFound('not muted');
    mutes = mutes.filter((m) => m.id !== id);
    recordAudit('watchdog.unmute', id);
    return json({ mutes: activeMutes() });
  });
  router.post('/api/watchdog/test', (ctx) => {
    const only = S(ctx.body['channel']);
    const all = channels();
    if (only && !all.some((c) => c.channel === only)) return err(400, 'invalid_request', 'channel: web, desktop, email, webhook, chat or push');
    const results: Record<string, string> = {};
    for (const c of all) {
      if (only ? c.channel !== only : !c.enabled) continue;
      results[c.channel] = !c.enabled ? `skipped: ${c.channel} is off` : !c.ready ? `failed: ${c.problems[0] ?? 'not ready'}` : c.channel === 'desktop' ? 'sent to 1 desktop app' : 'sent';
    }
    recordAudit('watchdog.test', only || 'all');
    if (!only || only === 'web') emit('test', null, 'Test notification from Moon-Pie', 'What: this is a test.\nWhat to do: nothing. Notifications reach this browser.');
    return json({ results });
  });
  router.get('/api/watchdog/push', () => {
    if (mockState.user?.role !== 'owner') return err(403, 'forbidden', 'only a signed-in owner can see the push topic');
    const base = globalThis.location?.origin ?? `https://${HOST}`;
    return json({ enabled: cfg().notify.push.enabled, topic, server: `${base}/ntfy`, url: `${base}/ntfy/${topic}` });
  });
  router.post('/api/watchdog/push', () => {
    if (mockState.user?.role !== 'owner') return err(403, 'forbidden', 'only a signed-in owner can change the push topic');
    topic = `mp-${Math.random().toString(36).slice(2, 14)}`;
    recordAudit('watchdog.push_topic_rotated');
    const base = globalThis.location?.origin ?? `https://${HOST}`;
    return json({ enabled: cfg().notify.push.enabled, topic, server: `${base}/ntfy`, url: `${base}/ntfy/${topic}` });
  });
  router.get('/api/watchdog/bandwidth', () => {
    const limit = bandwidthMock.limitMbS * 1e6;
    const current = limit === 0 ? 0 : Math.round(limit * (0.6 + Math.abs(Math.sin(now() / 11)) * 0.35));
    return json({ limit_bps: limit, max_connections: bandwidthMock.maxConnections, current_bps: current, active: 1 } satisfies BandwidthStatus);
  });
  router.get('/api/watchdog/events', (ctx) =>
    sse(ctx, async (sink, onClose) => {
      const send = (e: WatchdogEvent): void => sink.send(e, 'notification');
      listeners.add(send);
      onClose(() => listeners.delete(send));
      sink.comment('watchdog');
      // A reminder of the open incident a little later, so the live alert can be seen in the demo.
      await sink.sleep(45_000);
      const open = incidents.find((i) => i.state === 'open');
      if (open && !sink.closed && !isMuted(open.rule)) {
        emit('reminder', open, `[STILL ${open.severity.toUpperCase()}] ${open.title} (deepseek-v4.1-flash)`, `What: ${open.message}\nSince: 25 min ago\nLikely cause: ${open.cause ?? ''}\nWhat to do: ${open.action ?? ''}`);
      }
      while (!sink.closed) {
        await sink.sleep(25_000);
        sink.comment('keepalive');
      }
    }),
  );
}
