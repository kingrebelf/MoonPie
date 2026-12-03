/**
 * Replays the two incidents of 2026-11-29 through the real monitor alert engine and the watchdog, and checks that the
 * right alerts fire, say why and what to do, reach the channels, and resolve:
 *
 *  1. 19:55-20:16 UTC: bulk model downloads (66 + 8 connections) fill the 20 MB/s home line, cloudflared's QUIC
 *     connections time out ("no recent network activity"), and the public site answers Cloudflare 502 while Moon-Pie
 *     itself stays healthy on its listeners.
 *  2. A library model (DeepSeek V4.1) fails to load with cudaMalloc out of memory and is marked unhealthy.
 *
 * Nothing here touches the network or the machine: /proc, cloudflared's metrics and log, the public fetch, the clock and
 * the webhook are fakes. Mail goes to the fake SMTP server.
 */
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MonitorSnapshot, WatchdogEvent, WatchdogIncident } from '@moonpie/shared';
import { createApp, type App } from '../../src/app.js';
import { FakeGpuCollector } from '../../src/monitor/collectors/gpu.js';
import { monitorHooks } from '../../src/monitor/hooks.js';
import { createMonitorExtension } from '../../src/monitor/index.js';
import { createWatchdogExtension, type WatchdogService } from '../../src/watchdog/index.js';
import type { NetProcFs } from '../../src/watchdog/net.js';
import { startFakeSmtp, type FakeSmtp } from '../fake-smtp.mjs';
import { freePort, rawRequest, tempHome } from '../helpers.js';

const T0 = Date.parse('2026-11-29T19:50:00Z') / 1000;
const at = (clock: string): number => Date.parse(`2026-11-29T${clock}Z`) / 1000;

/** The world the fakes report, changed as the replay goes. */
const world = {
  now: T0,
  rxBps: 600_000,
  publicStatus: 200 as number | 'timeout',
  ha: 4,
  requestErrors: 16,
  downloads: [] as { pid: number; cmd: string[]; connections: number }[],
  rx: 10_000_000_000,
};

/** A fake /proc: one interface (eth0) and the processes holding internet connections. */
function fakeProc(): NetProcFs {
  const inode = (pid: number, n: number): string => String(pid * 1000 + n);
  return {
    read(path) {
      if (path === '/proc/net/route') return 'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\nlo\t0000007F\t00000000\t0001\t0\t0\t0\t000000FF\neth0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\n';
      if (path === '/proc/net/dev') return `Inter-|   Receive\n face |bytes packets errs drop fifo frame compressed multicast|bytes\n  eth0: ${Math.round(world.rx)} 0 0 0 0 0 0 0 5000000 0 0 0 0 0 0 0\n`;
      if (path === '/proc/net/tcp') {
        const rows = world.downloads.flatMap((download) => Array.from({ length: download.connections }, (_, n) => `   ${n}: 0201A8C0:9C40 22A2D068:01BB 01 00000000:00000000 00:00000000 00000000  1001        0 ${inode(download.pid, n)} 1`));
        // Moon-Pie's own listener talking to localhost: never counted.
        rows.push('   99: 0100007F:1F90 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1001        0 424242 1');
        return `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n${rows.join('\n')}\n`;
      }
      if (path === '/proc/pressure/memory') return 'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n';
      const stat = /^\/proc\/(\d+)\/stat$/.exec(path);
      if (stat) return `${stat[1]} (proc) S 1 0 0`;
      const cmd = /^\/proc\/(\d+)\/cmdline$/.exec(path);
      if (cmd) return world.downloads.find((download) => download.pid === Number(cmd[1]))?.cmd.join('\0') ?? null;
      const comm = /^\/proc\/(\d+)\/comm$/.exec(path);
      if (comm) return 'proc\n';
      return null;
    },
    list(path) {
      if (path === '/proc') return ['1', ...world.downloads.map((download) => String(download.pid))];
      const fd = /^\/proc\/(\d+)\/fd$/.exec(path);
      if (fd) return Array.from({ length: world.downloads.find((download) => download.pid === Number(fd[1]))?.connections ?? 0 }, (_, n) => String(n + 3));
      return [];
    },
    link(path) {
      const match = /^\/proc\/(\d+)\/fd\/(\d+)$/.exec(path);
      return match ? `socket:[${inode(Number(match[1]), Number(match[2]) - 3)}]` : null;
    },
  };
}

/** What the monitor itself would have seen: everything healthy except what the incident changes. */
function snapshot(overrides: { connections?: number; unhealthy?: MonitorSnapshot['pool']['unhealthy_models']; services?: MonitorSnapshot['services'] } = {}): Omit<MonitorSnapshot, 'alerts'> {
  return {
    time: world.now,
    seq: 1,
    interval_s: 5,
    gpus: [],
    host: { disks: [], ram: { total_mb: 257_000, available_mb: 200_000, swap_used_mb: 0, swap_total_mb: 0 } },
    services: overrides.services ?? [],
    queues: [],
    tunnel: { enabled: true, running: true, connections: overrides.connections ?? world.ha, restarts: 0, uptime_s: 3600, hostnames: [{ hostname: 'strata.example.com', service: 'http://127.0.0.1:8080', reachable: null, status: null, checked_at: null }] },
    fleet: {},
    auth: { failed_logins_5m: 0, rejected_credentials_5m: 0, owners_without_recovery_email: 0 },
    health: [],
    pool: { available: true, unhealthy_models: overrides.unhealthy ?? [], problems: [] },
  } as unknown as Omit<MonitorSnapshot, 'alerts'>;
}

/** Real lines of logs/cloudflared.log from the outage (client addresses removed). */
const OUTAGE_LINES = [
  '2026-11-29T19:57:04Z WRN Serve tunnel error error="accept stream listener error: failed to accept QUIC stream: timeout: no recent network activity" connIndex=1 event=0',
  '2026-11-29T19:57:04Z WRN Connection terminated error="accept stream listener error: failed to accept QUIC stream: timeout: no recent network activity" connIndex=1',
  '2026-11-29T19:57:04Z INF Retrying connection in up to 2s connIndex=1 event=0',
  '2026-11-29T19:57:20Z ERR Request failed error="Incoming request ended abruptly: context canceled" connIndex=1 dest=https://strata.example.com/v1/capabilities event=0 type=http',
  '2026-11-29T19:58:10Z ERR Connection terminated error="datagram manager error: timeout: no recent network activity" connIndex=3',
  '2026-11-29T19:58:10Z WRN Serve tunnel error error="datagram manager error: timeout: no recent network activity" connIndex=2 event=0',
  '2026-11-29T19:58:11Z ERR Request failed error="timeout: no recent network activity" connIndex=1 dest=https://strata.example.com/api/monitor/stream event=0 type=http',
];
const RECOVERY_LINES = [
  '2026-11-29T20:16:05Z INF Registered tunnel connection connIndex=0 connection=00000000-0000-4000-8000-000000000001 event=0 location=sea06 protocol=quic',
  '2026-11-29T20:16:06Z INF Registered tunnel connection connIndex=1 connection=00000000-0000-4000-8000-000000000002 event=0 location=sea07 protocol=quic',
];

describe('watchdog replay of 2026-11-29', () => {
  let app: App;
  let home: string;
  let port: number;
  let smtp: FakeSmtp;
  let watchdog: WatchdogService;
  let cfLog: string;
  const webhooks: { url: string; body: string }[] = [];
  const events: WatchdogEvent[] = [];

  /** One monitor slow tick (every 10 s) and, every 30 s, a watchdog probe round first. */
  async function step(until: number, shape: () => Omit<MonitorSnapshot, 'alerts'> = () => snapshot()): Promise<void> {
    const hooks = monitorHooks(app.ctx);
    while (world.now < until) {
      world.now += 10;
      world.rx += world.rxBps * 10;
      if (Math.round(world.now - T0) % 30 === 0) {
        world.requestErrors += world.publicStatus === 200 ? 0 : 40;
        await watchdog.round();
      }
      hooks.monitor?.engine.evaluate(shape(), hooks.monitor.alertsConfig(), world.now);
    }
    await watchdog.settle();
  }

  const incident = (alertId: string): WatchdogIncident | undefined => {
    const row = watchdog.store.list({ limit: 200 }).find((entry) => entry.alert_id === alertId);
    return row ? (watchdog.store.get(row.id) as WatchdogIncident) : undefined;
  };

  beforeAll(async () => {
    home = tempHome();
    port = await freePort();
    smtp = await startFakeSmtp({ tls: 'none', auth: null });
    mkdirSync(join(home, 'logs'), { recursive: true });
    cfLog = join(home, 'logs', 'cloudflared.log');
    writeFileSync(cfLog, '2026-11-29T19:40:00Z INF Registered tunnel connection connIndex=0 event=0 location=sea09 protocol=quic\n');
    // The model's own log, as llama-server wrote it when the load failed.
    writeFileSync(join(home, 'logs', 'llm-deepseek-v4.1-flash-gpu0-1-2-3.log'), [
      'load_tensors: loading model tensors, this can take a while... (mmap = true)',
      '6.11.121.923 E ggml_backend_cuda_buffer_type_alloc_buffer: allocating 3284.50 MiB on device 0: cudaMalloc failed: out of memory',
      '6.11.121.930 E alloc_tensor_range: failed to allocate CUDA0 buffer of size 3444080640',
      'llama_model_load: error loading model: unable to allocate CUDA0 buffer',
    ].join('\n'));
    writeFileSync(join(home, 'config.json'), JSON.stringify({
      listeners: [{ name: 'main', host: '127.0.0.1', port, profile: 'full' }],
      monitor: { nvidia_smi: '', sensors_file: join(home, 'state', 'sensors.json') },
      settings: {
        auth: { require_owner_email: false },
        tunnel: { enabled: true, binary: '/bin/false', metrics_port: 7778 },
        mail: { enabled: true, host: '127.0.0.1', port: smtp.port, secure: 'none', from: 'moonpie@example.com', base_url: 'https://strata.example.com' },
      },
      watchdog: {
        public: { urls: ['https://strata.example.com/health'] },
        network: { line_down_mb_s: 20 },
        notify: {
          email: { enabled: true, to: ['owner@example.com'] },
          webhooks: [{ url: 'https://hooks.example.com/moonpie', format: 'slack' }],
          push: { enabled: true },
          repeat_min: 0,
        },
      },
    }));
    const extension = createWatchdogExtension({
      timers: false,
      now: () => world.now,
      probes: {
        procfs: fakeProc(),
        selfPid: 4242,
        cloudflaredLog: cfLog,
        journal: async () => '',
        peerCert: async () => null,
        fetchPublic: async () => {
          if (world.publicStatus === 'timeout') throw new Error('timed out after 10000 ms');
          return world.publicStatus;
        },
        fetchLocal: async (url) => {
          if (url.endsWith('/metrics')) {
            return { status: 200, text: `# HELP x\ncloudflared_tunnel_ha_connections ${world.ha}\ncloudflared_tunnel_request_errors ${world.requestErrors}\ncloudflared_tunnel_total_requests 4000\n` };
          }
          return { status: 200, text: '{"status":"ok"}' };
        },
      },
      notifier: {
        fetch: async (url, options) => {
          webhooks.push({ url, body: String(options.body) });
          return { status: 200, headers: {}, body: Buffer.from('ok') } as never;
        },
      },
    });
    app = await createApp({ home, log: { destination: 'silent' }, extensions: [createMonitorExtension({ gpu: new FakeGpuCollector(), autoTick: false, metricsThread: false }), extension] });
    app.ctx.setup.complete();
    await app.start();
    watchdog = extension.service() as WatchdogService;
    watchdog.events.publish = ((original) => (item) => {
      events.push(item);
      original(item);
    })(watchdog.events.publish.bind(watchdog.events));
  });

  afterAll(async () => {
    await app?.stop();
    await smtp?.close();
    rmSync(home, { recursive: true, force: true });
  });

  it('is quiet while everything is healthy', async () => {
    await step(at('19:55:00'));
    expect(watchdog.store.list({ limit: 10 })).toEqual([]);
    expect(watchdog.status().probes.public[0]).toMatchObject({ ok: true, status: 200 });
  });

  it('does not page for a 10-second spike or one failed fetch', async () => {
    world.rxBps = 19_800_000;
    world.publicStatus = 502;
    await step(at('19:55:30'));
    world.rxBps = 600_000;
    world.publicStatus = 200;
    await step(at('19:56:00'));
    expect(watchdog.store.list({ limit: 10 })).toEqual([]);
  });

  it('names the downloads that fill the line', async () => {
    world.rxBps = 19_800_000;
    world.downloads = [
      { pid: 31337, cmd: ['/usr/bin/python3', '/home/user/.local/bin/hf', 'download', 'unsloth/DeepSeek-V4.1-GGUF'], connections: 66 },
      { pid: 31400, cmd: ['/usr/bin/python3', 'fetch_weights.py'], connections: 8 },
    ];
    await step(at('19:58:00'));
    const saturated = incident('network_saturated:down');
    expect(saturated?.state).toBe('open');
    expect(saturated?.severity).toBe('warning');
    expect(saturated?.message).toMatch(/eth0 is receiving 19\.8 MB\/s, 99 % of the 20 MB\/s line/);
    expect(saturated?.message).toContain('python3 hf download (pid 31337, 66)');
    expect(saturated?.cause).toMatch(/pid 31337.*66.*not part of Moon-Pie/);
    expect(saturated?.action).toMatch(/download_max_mb_s/);
    expect(saturated?.excerpts.find((entry) => entry.source === 'network')?.lines.join('\n')).toMatch(/pid 31400 .*fetch_weights\.py: 8 internet connections/);
  });

  it('reports the tunnel loss with the saturated line as its cause', async () => {
    world.publicStatus = 502;
    world.ha = 0;
    appendFileSync(cfLog, `${OUTAGE_LINES.join('\n')}\n`);
    await step(at('20:00:00'), () => snapshot({ connections: world.ha }));
    const outage = incident('public_unreachable:strata.example.com');
    expect(outage?.state).toBe('open');
    expect(outage?.severity).toBe('critical');
    expect(outage?.message).toMatch(/failed 3 checks in a row: Cloudflare answered 502/);
    expect(outage?.cause).toMatch(/internet line was saturated .*python3 hf download \(pid 31337, 66 connections\)/);
    expect(outage?.action).toMatch(/Pause or cap the download/);
    const cloudflared = outage?.excerpts.find((entry) => entry.source === 'cloudflared.log')?.lines ?? [];
    expect(cloudflared.some((line) => line.includes('no recent network activity'))).toBe(true);
    // The monitor's own rule fires too, with the same reasoning.
    const down = incident('tunnel_down');
    expect(down?.state).toBe('open');
    expect(down?.cause).toMatch(/saturated/);
    // Debounced: fired once, at the third failed fetch (19:58:30, 19:59:00, 19:59:30), not on the first.
    expect(outage?.opened_at).toBe(at('19:59:30'));
  });

  it('sent it everywhere the owner asked, saying what, since when, why and what to do', async () => {
    const firing = events.filter((event) => event.event === 'firing' && event.incident?.rule === 'public_unreachable');
    expect(firing).toHaveLength(1);
    expect(firing[0]?.title).toBe('[CRITICAL] Public address not reachable (strata.example.com)');
    expect(firing[0]?.body).toMatch(/^What: .*\nSince: 2026-11-29 19:59 UTC .*\nLikely cause: .*saturated.*\nWhat to do: .*\nServer: strata\.example\.com\nDetails and logs: https:\/\/strata\.example\.com\/incidents\?id=inc_/);
    expect(firing[0]?.desktop).toBe(true);
    const slack = webhooks.filter((hook) => hook.body.includes('Public address not reachable'));
    expect(slack.length).toBeGreaterThanOrEqual(1);
    expect(JSON.parse(slack[0]?.body as string).text).toMatch(/^\*\[CRITICAL\] Public address not reachable/);
    const mail = await smtp.waitForMessage((message) => message.data.includes('Public address not reachable'));
    expect(mail.to).toEqual(['owner@example.com']);
    expect(mail.data).toMatch(/Likely cause/);
    const push = watchdog.push.since('all', world.now).filter((message) => message.title?.includes('Public address'));
    expect(push[0]).toMatchObject({ event: 'message', priority: 5, tags: ['rotating_light'] });
    const outage = incident('public_unreachable:strata.example.com');
    expect(outage?.deliveries.map((entry) => `${entry.channel}:${entry.event}:${entry.result}`)).toEqual(expect.arrayContaining(['web:firing:sent', 'desktop:firing:sent', 'email:firing:sent', 'webhook:firing:sent', 'push:firing:sent (no phone subscribed right now; it gets it on its next poll)']));
  });

  it('does not repeat an open incident on every tick', async () => {
    await step(at('20:16:00'), () => snapshot({ connections: world.ha }));
    expect(events.filter((event) => event.event === 'firing' && event.incident?.rule === 'public_unreachable')).toHaveLength(1);
    expect(watchdog.store.list({ state: 'open', limit: 50 }).map((entry) => entry.alert_id).sort()).toEqual(['network_saturated:down', 'public_unreachable:strata.example.com', 'tunnel_degraded:errors', 'tunnel_down']);
  });

  it('resolves everything once the downloads stop and the tunnel reconnects', async () => {
    world.downloads = [];
    world.rxBps = 900_000;
    world.publicStatus = 200;
    world.ha = 4;
    appendFileSync(cfLog, `${RECOVERY_LINES.join('\n')}\n`);
    await step(at('20:25:00'), () => snapshot({ connections: world.ha }));
    expect(watchdog.store.list({ state: 'open', limit: 50 })).toEqual([]);
    const outage = incident('public_unreachable:strata.example.com') as WatchdogIncident;
    expect(outage.state).toBe('resolved');
    expect(outage.resolved_at! - outage.opened_at).toBeGreaterThan(15 * 60);
    expect(outage.excerpts.find((entry) => entry.source === 'cloudflared.log (recovery)')?.lines.join('\n')).toMatch(/Registered tunnel connection/);
    const resolved = events.find((event) => event.event === 'resolved' && event.incident?.rule === 'public_unreachable');
    expect(resolved?.title).toBe('[RESOLVED] Public address not reachable (strata.example.com)');
    expect(resolved?.body).toMatch(/^Resolved: .*\nIt lasted (1[5-9]|2\d) min: 2026-11-29 19:59 UTC to 2026-11-29 20:1\d UTC\./);
    await smtp.waitForMessage((message) => message.data.includes('[RESOLVED] Public address not reachable'));
    expect(webhooks.some((hook) => hook.body.includes('[RESOLVED] Internet line saturated'))).toBe(true);
  });

  it('reports a model that fails to load with cudaMalloc out of memory, and its recovery', async () => {
    const reason = 'deepseek-v4.1-flash could not be started: llama-server did not stay up; see logs/llm-deepseek-v4.1-flash-gpu0-1-2-3.log';
    const failing = (): Omit<MonitorSnapshot, 'alerts'> => snapshot({
      unhealthy: [{ model: 'deepseek-v4.1-flash', reason, failures: 3 }],
      services: [{ id: 'llm-deepseek-v4.1-flash-gpu0-1-2-3', kind: 'llm', state: 'failed', healthy: false, pid: null, started_at: null, restarts: 3, last_exit: { code: 1, signal: null, at: world.now }, uptime_s: null, rss_mb: null, model: 'deepseek-v4.1-flash' }],
    });
    await step(at('20:26:00'), failing);
    const model = incident('model_unhealthy:deepseek-v4.1-flash') as WatchdogIncident;
    expect(model.state).toBe('open');
    expect(model.severity).toBe('critical');
    expect(model.message).toMatch(/deepseek-v4\.1-flash cannot be served \(3 failed loads\): .*cudaMalloc failed: out of memory/);
    expect(model.cause).toBe('Not enough free GPU memory to load it (cudaMalloc out of memory).');
    expect(model.action).toMatch(/Free VRAM/);
    expect(model.excerpts.find((entry) => entry.source === 'llm-deepseek-v4.1-flash-gpu0-1-2-3.log')?.lines.join('\n')).toMatch(/allocating 3284\.50 MiB on device 0/);
    // The crash-loop alert of the same replica gets the same explanation.
    const crash = incident('service_crash_loop:llm-deepseek-v4.1-flash-gpu0-1-2-3') as WatchdogIncident;
    expect(crash.cause).toMatch(/cudaMalloc/);
    expect(events.some((event) => event.event === 'firing' && event.title === '[CRITICAL] A model failed to load (deepseek-v4.1-flash)')).toBe(true);
    await smtp.waitForMessage((message) => message.data.includes('A model failed to load'));

    await step(at('20:27:00'));
    expect(incident('model_unhealthy:deepseek-v4.1-flash')?.state).toBe('resolved');
    expect(events.some((event) => event.event === 'resolved' && event.title === '[RESOLVED] A model failed to load (deepseek-v4.1-flash)')).toBe(true);
  });

  it('serves the incident timeline over the API', async () => {
    const key = app.ctx.keys.create({ name: 'watch', scopes: ['admin'] }, 'system').key;
    const list = await rawRequest(port, '/api/watchdog/incidents?limit=20', { headers: { authorization: `Bearer ${key}` } });
    expect(list.status).toBe(200);
    const body = list.json as { incidents: WatchdogIncident[] };
    expect(body.incidents.map((entry) => entry.rule)).toEqual(expect.arrayContaining(['public_unreachable', 'network_saturated', 'model_unhealthy']));
    const one = await rawRequest(port, `/api/watchdog/incidents/${body.incidents[0]?.id}`, { headers: { authorization: `Bearer ${key}` } });
    expect((one.json as WatchdogIncident).excerpts.length).toBeGreaterThan(0);
    const status = await rawRequest(port, '/api/watchdog/status', { headers: { authorization: `Bearer ${key}` } });
    expect((status.json as { checks: { rule: string }[] }).checks.map((check) => check.rule)).toEqual(expect.arrayContaining(['public_unreachable', 'network_saturated', 'model_unhealthy', 'tunnel_down', 'disk_low']));
  });
});
