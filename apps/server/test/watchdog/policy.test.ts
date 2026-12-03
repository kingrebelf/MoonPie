/**
 * Who gets told what, and when: mutes, severity floors, quiet hours, the hourly cap, reminders and acknowledgement,
 * the digest, the test route and the push topic over HTTP. Alerts come from a switchable rule in the monitor's engine.
 */
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AlertSeverity, MonitorSnapshot } from '@moonpie/shared';
import { createApp, type App } from '../../src/app.js';
import { FakeGpuCollector } from '../../src/monitor/collectors/gpu.js';
import { monitorHooks } from '../../src/monitor/hooks.js';
import { createMonitorExtension } from '../../src/monitor/index.js';
import { createWatchdogExtension, type WatchdogService } from '../../src/watchdog/index.js';
import { freePort, rawRequest, tempHome } from '../helpers.js';

const snapshot = { gpus: [], host: { disks: [], ram: { total_mb: 1, available_mb: 1, swap_used_mb: 0, swap_total_mb: 0 } }, services: [], queues: [], tunnel: { enabled: false, running: false, connections: null, restarts: 0, uptime_s: null, hostnames: [] }, fleet: {}, auth: { failed_logins_5m: 0, rejected_credentials_5m: 0 }, health: [], pool: { unhealthy_models: [] } } as unknown as Omit<MonitorSnapshot, 'alerts'>;

describe('watchdog notification policy', () => {
  let app: App;
  let home: string;
  let port: number;
  let watchdog: WatchdogService;
  let key: string;
  let now = Date.parse('2026-11-30T12:00:00Z') / 1000;
  const posted: string[] = [];
  const firing = new Map<string, AlertSeverity>();

  const evaluate = async (): Promise<void> => {
    const hooks = monitorHooks(app.ctx);
    hooks.monitor?.engine.evaluate(snapshot, hooks.monitor.alertsConfig(), now);
    await watchdog.settle();
  };
  const fire = async (id: string, severity: AlertSeverity): Promise<void> => {
    firing.set(id, severity);
    await evaluate();
  };
  const clear = async (id: string): Promise<void> => {
    firing.delete(id);
    now += 15;
    await evaluate();
  };
  const patchConfig = (watchdogSection: Record<string, unknown>): void => {
    app.ctx.config.replace({ ...(app.ctx.config.value as Record<string, unknown>), watchdog: watchdogSection });
  };

  beforeAll(async () => {
    home = tempHome();
    port = await freePort();
    writeFileSync(join(home, 'config.json'), JSON.stringify({
      listeners: [{ name: 'main', host: '127.0.0.1', port, profile: 'full' }],
      monitor: { nvidia_smi: '', sensors_file: join(home, 'state', 'sensors.json') },
      settings: { auth: { require_owner_email: false }, mail: { base_url: 'https://pie.example.com' } },
    }));
    const extension = createWatchdogExtension({
      timers: false,
      now: () => now,
      probes: { fetchPublic: async () => 200, fetchLocal: async () => ({ status: 200, text: '' }), journal: async () => '', peerCert: async () => null, procfs: { read: () => null, list: () => [], link: () => null } },
      notifier: {
        fetch: async (_url, options) => {
          posted.push(String(options.body));
          return { status: 204, headers: {}, body: Buffer.alloc(0) } as never;
        },
      },
    });
    app = await createApp({ home, log: { destination: 'silent' }, extensions: [createMonitorExtension({ gpu: new FakeGpuCollector(), autoTick: false, metricsThread: false }), extension] });
    app.ctx.setup.complete();
    await app.start();
    watchdog = extension.service() as WatchdogService;
    // Three switchable checks, one per severity.
    for (const severity of ['info', 'warning', 'critical'] as const) {
      monitorHooks(app.ctx).registerAlertRule({
        id: `test_${severity}`, severity, title: `Test ${severity}`, description: 'test', for_s: 0, threshold: null, unit: null,
        evaluate: () => [...firing.entries()].filter(([, level]) => level === severity).map(([id]) => ({ instance: id, message: `${id} is broken` })),
      });
    }
    key = app.ctx.keys.create({ name: 'admin', scopes: ['admin'] }, 'system').key;
  });

  afterAll(async () => {
    await app?.stop();
    rmSync(home, { recursive: true, force: true });
  });

  beforeEach(() => {
    posted.length = 0;
    now += 7200;
    patchConfig({ notify: { webhooks: [{ url: 'https://hooks.example.com/x', format: 'json', min_severity: 'info' }], repeat_min: 0 } });
  });

  it('sends warnings, not info, by default; the web UI still hears about both', async () => {
    const events: string[] = [];
    const original = watchdog.events.publish.bind(watchdog.events);
    watchdog.events.publish = (item) => {
      events.push(item.title);
      original(item);
    };
    await fire('a', 'info');
    await fire('b', 'warning');
    expect(posted.map((body) => JSON.parse(body).title)).toEqual(['[WARNING] Test warning (b)']);
    expect(events).toEqual(['[INFO] Test info (a)', '[WARNING] Test warning (b)']);
    watchdog.events.publish = original;
    await clear('a');
    await clear('b');
    expect(posted.map((body) => JSON.parse(body).title)).toContain('[RESOLVED] Test warning (b)');
  });

  it('honours a per-check severity override and a mute', async () => {
    patchConfig({ notify: { webhooks: [{ url: 'https://hooks.example.com/x', format: 'json' }], severity: { test_info: 'critical' }, repeat_min: 0 } });
    await fire('c', 'info');
    expect(posted.map((body) => JSON.parse(body).title)).toEqual(['[CRITICAL] Test info (c)']);
    await clear('c');
    posted.length = 0;
    const muted = await rawRequest(port, '/api/watchdog/mutes', { method: 'POST', key, body: { id: 'test_warning', minutes: 30 } });
    expect(muted.status).toBe(200);
    await fire('d', 'warning');
    expect(posted).toEqual([]);
    const incident = watchdog.store.openFor('test_warning:d');
    expect(watchdog.store.get(incident!.id)?.deliveries.map((entry) => entry.result)).toContain('skipped: muted');
    await clear('d');
    expect((await rawRequest(port, '/api/watchdog/mutes/test_warning', { method: 'DELETE', key })).status).toBe(200);
  });

  it('holds warnings during quiet hours, lets critical through, and sends one summary after', async () => {
    const hour = new Date(now * 1000).getHours();
    const pad = (h: number): string => `${String((h + 24) % 24).padStart(2, '0')}:00`;
    patchConfig({ notify: { webhooks: [{ url: 'https://hooks.example.com/x', format: 'json' }], quiet_hours: { enabled: true, start: pad(hour), end: pad(hour + 1) }, repeat_min: 0 } });
    await fire('e', 'warning');
    await fire('f', 'critical');
    expect(posted.map((body) => JSON.parse(body).title)).toEqual(['[CRITICAL] Test critical (f)']);
    expect(watchdog.store.heldCount()).toBe(1);
    // Quiet hours over.
    now += 3600;
    await watchdog.notifier.housekeeping();
    expect(posted.map((body) => JSON.parse(body).title)).toContain('1 alert during quiet hours');
    expect(posted.at(-1)).toContain('Test warning (e)');
    await clear('e');
    await clear('f');
  });

  it('reminds about an open critical incident until someone acknowledges it', async () => {
    patchConfig({ notify: { webhooks: [{ url: 'https://hooks.example.com/x', format: 'json' }], repeat_min: 60 } });
    await fire('g', 'critical');
    now += 3700;
    await watchdog.notifier.housekeeping();
    expect(posted.map((body) => JSON.parse(body).title)).toEqual(['[CRITICAL] Test critical (g)', '[STILL CRITICAL] Test critical (g)']);
    const id = watchdog.store.openFor('test_critical:g')!.id;
    expect((await rawRequest(port, `/api/watchdog/incidents/${id}/ack`, { method: 'POST', key })).json.acknowledged_by).toMatch(/^key:/);
    now += 3700;
    await watchdog.notifier.housekeeping();
    expect(posted).toHaveLength(2);
    await clear('g');
  });

  it('caps each channel per hour', async () => {
    patchConfig({ notify: { webhooks: [{ url: 'https://hooks.example.com/x', format: 'json' }], max_per_hour: 2, send_resolved: false, repeat_min: 0 } });
    for (const id of ['h1', 'h2', 'h3']) await fire(id, 'warning');
    expect(posted).toHaveLength(2);
    const third = watchdog.store.openFor('test_warning:h3')!;
    expect(watchdog.store.get(third.id)?.deliveries.find((entry) => entry.channel === 'webhook')?.result).toMatch(/more than 2 this hour/);
    for (const id of ['h1', 'h2', 'h3']) firing.delete(id);
    now += 15;
    await evaluate();
  });

  it('sends a digest of the last day', async () => {
    const results = await watchdog.notifier.digest();
    expect(results.webhook).toBe('sent');
    expect(JSON.parse(posted.at(-1) as string).title).toMatch(/^Moon-Pie daily health: all clear, \d+ in 24 h$/);
  });

  it('sends a test on request, and reports channels that are not set up', async () => {
    const response = await rawRequest(port, '/api/watchdog/test', { method: 'POST', key, body: {} });
    expect(response.status).toBe(200);
    expect(response.json.results).toMatchObject({ web: 'sent', webhook: 'sent' });
    const email = await rawRequest(port, '/api/watchdog/test', { method: 'POST', key, body: { channel: 'email' } });
    expect(email.json.results.email).toBe('skipped: switched off');
    const status = await rawRequest(port, '/api/watchdog/status', { key });
    expect(status.json.channels.find((entry: { channel: string }) => entry.channel === 'email').problems.join(' ')).toMatch(/outgoing mail is switched off/);
  });

  it('serves the push topic to the ntfy app only while it is on, and only under its secret name', async () => {
    const name = watchdog.push.matches('x') ? 'x' : (() => {
      // What GET /api/watchdog/push makes for an owner on first use.
      const topic = `mptest${Date.now()}`;
      app.ctx.secrets.write('watchdog-push-topic', app.ctx.secrets.seal(topic));
      return topic;
    })();
    expect((await rawRequest(port, `/ntfy/${name}/json?poll=1&since=all`)).status).toBe(404);
    patchConfig({ notify: { push: { enabled: true }, repeat_min: 0 } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The topic name is cached for 10 s: give the service a fresh read.
    (watchdog.push as unknown as { topicName: () => string }).topicName = () => name;
    await fire('p', 'warning');
    const poll = await rawRequest(port, `/ntfy/${name}/json?poll=1&since=all`);
    expect(poll.status).toBe(200);
    const messages = poll.text.trim().split('\n').map((line) => JSON.parse(line));
    expect(messages.at(-1)).toMatchObject({ event: 'message', title: '[WARNING] Test warning (p)', priority: 4, click: expect.stringMatching(/^https:\/\/pie\.example\.com\/incidents\?id=inc_/) });
    expect((await rawRequest(port, `/ntfy/${name}x/json?poll=1&since=all`)).status).toBe(404);
    await clear('p');
  });
});
