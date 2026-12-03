import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createHmac } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MonitorSchedules, Project, Schedule, ScheduleCreate, ScheduleRun, ScheduleStreamEvent } from '@moonpie/shared';
import { decodeMessage, startFakeSmtp, type FakeSmtp } from '../fake-smtp.mjs';
import { isAgentTurn, startFakeLlm, waitFor, type FakeLlm } from '../agents/helpers.js';
import { channelHooks, type ChannelNotification } from '../../src/channels/hooks.js';
import { monitorHooks } from '../../src/monitor/hooks.js';
import { RunnerLock } from '../../src/schedules/lock.js';
import { schedulePort, startScheduleServer, type ScheduleServer } from './helpers.js';

interface Hook {
  server: Server;
  url: string;
  received: { headers: IncomingMessage['headers']; body: string }[];
}

async function startHook(): Promise<Hook> {
  const port = await schedulePort();
  const received: Hook['received'] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    req.on('end', () => {
      received.push({ headers: req.headers, body });
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${port}/hook`, received };
}

/** A minimal SSE reader for `/api/schedules/events`. */
function openEvents(port: number, key: string): { events: ScheduleStreamEvent[]; close(): void } {
  const controller = new AbortController();
  const events: ScheduleStreamEvent[] = [];
  void (async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/schedules/events`, { headers: { authorization: `Bearer ${key}` }, signal: controller.signal });
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let at: number;
        while ((at = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          const data = block.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
          if (data) events.push(JSON.parse(data) as ScheduleStreamEvent);
        }
      }
    } catch {
      // closed
    }
  })();
  return { events, close: () => controller.abort() };
}

describe('schedules API', () => {
  let llm: FakeLlm;
  let smtp: FakeSmtp;
  let hook: Hook;
  let server: ScheduleServer;
  let key: string;
  let otherKey: string;
  let adminKey: string;
  let project: Project;
  let userId: string;

  const api = (path: string, options: Parameters<ScheduleServer['call']>[1] = {}) => server.call(path, { key, ...options });
  const base = (overrides: Partial<ScheduleCreate> = {}): ScheduleCreate => ({
    name: 'Daily report',
    trigger: { type: 'daily', times: ['09:00'] },
    timezone: 'UTC',
    task: { prompt: 'Write the daily report', project: { mode: 'existing', project_id: project.id } },
    ...overrides,
  });

  beforeAll(async () => {
    llm = await startFakeLlm();
    llm.responder = (request) => (isAgentTurn(request) ? { content: 'The report is ready: all systems nominal.', usage: { prompt_tokens: 40, completion_tokens: 8 } } : { content: 'title' });
    smtp = await startFakeSmtp({ port: await schedulePort(), tls: 'none', auth: null });
    hook = await startHook();
    server = await startScheduleServer({
      llmUrl: llm.url,
      schedules: { max_per_owner: 5, min_interval_s: 300 },
      settings: { mail: { enabled: true, host: '127.0.0.1', port: smtp.port, secure: 'none', from: 'Moon-Pie <moonpie@example.test>', base_url: 'https://ai.example.test' } },
      test: { webhook: { allowAddresses: ['127.0.0.1'] } },
    });
    const user = await server.app.ctx.users.create('scheduler', 'a-long-enough-password-1', 'operator', {});
    userId = user.id;
    server.app.ctx.users.setVerifiedEmail(userId, 'owner@example.test');
    key = server.createKey({ name: 'mine' }, `user:${userId}`).key;
    otherKey = server.createKey({ name: 'other' }).key;
    adminKey = server.createKey({ name: 'admin', scopes: ['admin', 'agents', 'projects', 'llm'] }).key;
    project = (await api('/api/projects', { body: { name: 'reports' } })).json as Project;
  });

  afterAll(async () => {
    await server.close();
    await smtp.close();
    await new Promise((resolve) => hook.server.close(resolve));
    await llm.close();
  });

  it('needs a credential with the agents scope', async () => {
    expect((await server.call('/api/schedules')).status).toBe(401);
    const noScope = server.createKey({ name: 'llm only', scopes: ['llm'] }).key;
    expect((await server.call('/api/schedules', { key: noScope })).status).toBe(403);
    const info = (await api('/api/schedules/info')).json;
    expect(info).toMatchObject({ enabled: true, limits: { min_interval_s: 300, max_schedules: 5 }, runner: 'leader', mail_configured: true });
    expect(info.modes).toContain('single');
  });

  it('validates timing, task and policy', async () => {
    const cases: [Partial<ScheduleCreate>, number, RegExp][] = [
      [{ trigger: { type: 'daily', times: ['25:00'] } }, 400, /HH:MM/],
      [{ trigger: { type: 'interval', every: 1, unit: 'minutes' } }, 400, /1 minute apart.*5 minutes/],
      [{ trigger: { type: 'once', at: '2020-01-01T00:00' } }, 400, /in the past/],
      [{ trigger: { type: 'cron', expression: '0 0 30 2 *' } }, 400, /never runs/],
      [{ timezone: 'Nowhere/Land' }, 400, /time zone/],
      [{ window: { start: '2027-02-01', end: '2027-01-01' } }, 400, /ends before it starts/],
      [{ task: { prompt: 'x', project: { mode: 'existing', project_id: 'prj_doesnotexist000' } } }, 404, /project/],
      [{ task: { prompt: 'x', project: { mode: 'fresh' }, session: 'continue' } }, 400, /existing project/],
      [{ task: { prompt: 'x', project: { mode: 'fresh' }, permission_mode: 'bypass' } }, 403, /bypass/],
      [{ task: { prompt: 'x', project: { mode: 'fresh' }, model: 'no-such-model' } }, 404, /model/],
      [{ task: { prompt: 'x', project: { mode: 'fresh' }, tools: ['teleport'] } }, 400, /unknown tool/],
    ];
    for (const [overrides, status, message] of cases) {
      const response = await api('/api/schedules', { body: base(overrides) });
      expect(response.status, JSON.stringify(overrides)).toBe(status);
      expect(response.json.error.message, JSON.stringify(overrides)).toMatch(message);
    }
    const timing = await api('/api/schedules', { body: base({ trigger: { type: 'interval', every: 1, unit: 'minutes' } }) });
    expect(timing.json.error.param).toBe('trigger');
  });

  it('previews next times with a description', async () => {
    const response = await api('/api/schedules/preview', {
      body: { trigger: { type: 'daily', times: ['17:30', '09:00'], weekdays: [1, 2, 3, 4, 5] }, timezone: 'America/Denver', count: 3, from: Date.parse('2026-11-28T12:00Z') / 1000 },
    });
    expect(response.status).toBe(200);
    expect(response.json.description).toBe('Every weekday at 09:00 and 17:30 (America/Denver)');
    expect(response.json.times.map((time: { local: string }) => time.local)).toEqual(['2026-11-30T09:00', '2026-11-30T17:30', '2026-12-01T09:00']);
    const bad = await api('/api/schedules/preview', { body: { trigger: { type: 'interval', every: 1, unit: 'minutes' }, count: 2 } });
    expect(bad.json.issues[0]).toMatch(/5 minutes/);
    expect((await api('/api/schedules/preview', { body: { trigger: { type: 'bogus' } } })).status).toBe(400);
  });

  it('creates, reads, updates, pauses, resumes and deletes; owners are isolated; changes are audited', async () => {
    const created = await api('/api/schedules', { body: base({ notify: { on: 'always', webhook: { url: hook.url, secret: 'a-very-secret-value' } } }) });
    expect(created.status).toBe(201);
    const schedule = created.json as Schedule;
    expect(schedule).toMatchObject({ status: 'active', summary: 'Every day at 09:00 (UTC)', task: { permission_mode: 'auto', session: 'new' }, policies: { priority: 'batch' } });
    expect(schedule.notify.webhook).toEqual({ url: hook.url, has_secret: true });
    expect(JSON.stringify(schedule)).not.toContain('a-very-secret-value');
    expect(schedule.next_run_at).toBeGreaterThan(Date.now() / 1000);

    // Another key sees nothing; an admin key sees it.
    expect((await server.call(`/api/schedules/${schedule.id}`, { key: otherKey })).status).toBe(404);
    expect((await server.call('/api/schedules', { key: otherKey })).json.schedules).toHaveLength(0);
    expect((await server.call('/api/schedules', { key: adminKey })).json.schedules.map((item: Schedule) => item.id)).toContain(schedule.id);

    const renamed = await api(`/api/schedules/${schedule.id}`, { method: 'PATCH', body: { name: 'Morning report', trigger: { type: 'weekly', days: [1], times: ['08:00'] } } });
    expect(renamed.json).toMatchObject({ name: 'Morning report', summary: 'Every Monday at 08:00 (UTC)' });
    expect(renamed.json.notify.webhook.has_secret).toBe(true);

    const paused = await api(`/api/schedules/${schedule.id}/pause`, { method: 'POST' });
    expect(paused.json).toMatchObject({ enabled: false, status: 'paused', next_run_at: null });
    const resumed = await api(`/api/schedules/${schedule.id}/resume`, { method: 'POST' });
    expect(resumed.json).toMatchObject({ enabled: true, status: 'active' });
    expect(resumed.json.next_run_at).not.toBeNull();

    expect((await api(`/api/schedules/${schedule.id}`, { method: 'DELETE' })).json).toEqual({ deleted: true });
    expect((await api(`/api/schedules/${schedule.id}`)).status).toBe(404);
    const actions = server.app.ctx.db.all<{ action: string }>("SELECT action FROM audit_log WHERE target = ? AND action LIKE 'schedule.%' ORDER BY id", schedule.id).map((row) => row.action);
    expect(actions).toEqual(['schedule.create', 'schedule.update', 'schedule.pause', 'schedule.resume', 'schedule.delete']);
  });

  it('caps schedules per owner', async () => {
    const limited = server.createKey({ name: 'limited' }).key;
    const own = (await server.call('/api/projects', { key: limited, body: { name: 'limited' } })).json as Project;
    for (let i = 0; i < 5; i += 1) {
      expect((await server.call('/api/schedules', { key: limited, body: base({ name: `n${i}`, task: { prompt: 'p', project: { mode: 'existing', project_id: own.id } } }) })).status).toBe(201);
    }
    const over = await server.call('/api/schedules', { key: limited, body: base({ task: { prompt: 'p', project: { mode: 'existing', project_id: own.id } } }) });
    expect(over.status).toBe(429);
    expect(over.json.error.code).toBe('quota_exceeded');
  });

  it('tells the owner\'s linked chats through the channels hooks when a run finishes', async () => {
    const sent: { owner: string; message: ChannelNotification }[] = [];
    const hooks = channelHooks(server.app.ctx);
    hooks.attach({ notify: async (owner, message) => (sent.push({ owner, message }), owner.startsWith('user:') ? 1 : 0), services: () => [] });
    try {
      const schedule = (await api('/api/schedules', { body: base({ name: 'Chat me', notify: { on: 'always', in_app: false } }) })).json as Schedule;
      const started = await api(`/api/schedules/${schedule.id}/run`, { method: 'POST' });
      expect(started.status).toBe(202);
      const runId = (started.json as ScheduleRun).id;
      const run = await waitFor(async () => {
        const current = (await api(`/api/schedules/${schedule.id}/runs/${runId}`)).json as ScheduleRun;
        return current.status === 'succeeded' && current.notifications.chat ? current : null;
      }, 20_000, 'the run to succeed and notify the chat');
      expect(run.notifications).toEqual({ chat: 'sent' });
      // The schedule belongs to the key; with no chat linked to the key, the chats of the user who made it get it.
      expect(sent.map((item) => item.owner)).toEqual([schedule.owner, `user:${userId}`]);
      expect(sent[1]?.message).toMatchObject({ title: '"Chat me" succeeded', level: 'success' });
      expect(sent[0]?.message.text).toContain('all systems nominal');
    } finally {
      hooks.attach(null);
    }
  });

  it('runs now through an agent session, notifies in app, by email and by signed webhook, and streams it', async () => {
    const stream = openEvents(server.port, key);
    await waitFor(() => stream.events.some((event) => event.kind === 'hello'), 5000, 'hello');
    const schedule = (await api('/api/schedules', { body: base({ name: 'Notify me', notify: { on: 'always', email: true, webhook: { url: hook.url, secret: 'hook-secret-123' } } }) })).json as Schedule;
    const started = await api(`/api/schedules/${schedule.id}/run`, { method: 'POST' });
    expect(started.status).toBe(202);
    const runId = (started.json as ScheduleRun).id;
    const run = await waitFor(async () => {
      const current = (await api(`/api/schedules/${schedule.id}/runs/${runId}`)).json as ScheduleRun;
      return current.status === 'succeeded' && current.notifications.webhook ? current : null;
    }, 20_000, 'the run to succeed and notify');
    expect(run).toMatchObject({ reason: 'manual', final_text: 'The report is ready: all systems nominal.', project_id: project.id, error: null });
    expect(run.usage?.total_tokens).toBeGreaterThan(0);
    expect(run.links.session).toBe(`/agents/sessions/${run.session_id}`);
    // No chat is linked (the channels module is not even installed here), so chat delivery is skipped.
    expect(run.notifications).toEqual({ in_app: 'sent', chat: 'skipped: no linked chat', email: 'sent', webhook: 'sent' });

    // The session is an ordinary one with its transcript.
    const transcript = (await api(`/api/sessions/${run.session_id}/transcript`)).json;
    expect(JSON.stringify(transcript.messages)).toContain('Write the daily report');

    // Email to the verified address of the user who made the key.
    const mail = await smtp.waitForMessage((message) => message.to.includes('owner@example.test'), 10_000);
    const decoded = decodeMessage(mail.data);
    expect(decoded.subject).toBe('Done: scheduled task "Notify me" succeeded');
    expect(decoded.text).toContain('all systems nominal');
    expect(decoded.text).toContain(`https://ai.example.test/agents/schedules/${schedule.id}?run=${runId}`);

    // Webhook with a verifiable HMAC.
    const delivery = hook.received.find((item) => item.headers['x-moonpie-delivery'] === runId);
    expect(delivery).toBeDefined();
    const timestamp = String(delivery?.headers['x-moonpie-timestamp']);
    const expected = `sha256=${createHmac('sha256', 'hook-secret-123').update(`${timestamp}.${delivery?.body}`).digest('hex')}`;
    expect(delivery?.headers['x-moonpie-signature']).toBe(expected);
    expect(JSON.parse(delivery?.body ?? '{}')).toMatchObject({ event: 'schedule.run.finished', schedule: { id: schedule.id }, run: { id: runId, status: 'succeeded' } });

    // In-app feed.
    const feed = (await api('/api/schedules/notifications')).json;
    expect(feed.unread).toBeGreaterThan(0);
    expect(feed.notifications[0]).toMatchObject({ schedule_id: schedule.id, run_id: runId, level: 'success', title: '"Notify me" succeeded' });
    expect((await api('/api/schedules/notifications/read', { body: {} })).json).toMatchObject({ unread: 0 });
    expect((await server.call('/api/schedules/notifications', { key: otherKey })).json.notifications).toHaveLength(0);

    // Live updates: the run went queued -> running -> succeeded on the stream; another key's stream saw nothing.
    await waitFor(() => stream.events.some((event) => event.kind === 'notification'), 5000, 'the notification event');
    const statuses = stream.events.filter((event): event is ScheduleStreamEvent & { kind: 'run' } => event.kind === 'run' && event.run.id === runId).map((event) => event.run.status);
    expect(statuses).toEqual(expect.arrayContaining(['queued', 'running', 'succeeded']));
    stream.close();

    // History, cleanup.
    const runs = (await api(`/api/schedules/${schedule.id}/runs`)).json;
    expect(runs.runs.map((item: ScheduleRun) => item.id)).toEqual([runId]);
    expect((await api(`/api/schedules/${schedule.id}/runs/${runId}`, { method: 'DELETE' })).json).toEqual({ deleted: true });
    expect((await api(`/api/schedules/${schedule.id}/runs`)).json.runs).toHaveLength(0);
    expect((await server.call(`/api/schedules/${schedule.id}/runs`, { key: otherKey })).status).toBe(404);
  });

  it('cancels a running run and reports failures to the monitor', async () => {
    llm.responder = (request) => (isAgentTurn(request) ? { content: 'slow', delayMs: 4000 } : { content: 'title' });
    const schedule = (await api('/api/schedules', { body: base({ name: 'Slow one', notify: { on: 'never' } }) })).json as Schedule;
    const run = (await api(`/api/schedules/${schedule.id}/run`, { method: 'POST' })).json as ScheduleRun;
    await waitFor(async () => ((await api(`/api/schedules/${schedule.id}/runs/${run.id}`)).json as ScheduleRun).session_id, 10_000, 'the session to start');
    const cancelled = await api(`/api/schedules/${schedule.id}/runs/${run.id}/cancel`, { method: 'POST' });
    expect(cancelled.status).toBe(200);
    const final = await waitFor(async () => {
      const current = (await api(`/api/schedules/${schedule.id}/runs/${run.id}`)).json as ScheduleRun;
      return current.status !== 'running' ? current : null;
    }, 15_000, 'the cancel');
    expect(final.status).toBe('cancelled');
    expect((await api(`/api/schedules/${schedule.id}/runs/${run.id}/cancel`, { method: 'POST' })).status).toBe(409);

    llm.responder = (request) => (isAgentTurn(request) ? { status: 400 } : { content: 'title' });
    for (let i = 0; i < 3; i += 1) {
      const failing = (await api(`/api/schedules/${schedule.id}/run`, { method: 'POST' })).json as ScheduleRun;
      await waitFor(async () => ((await api(`/api/schedules/${schedule.id}/runs/${failing.id}`)).json as ScheduleRun).status === 'failed', 15_000, 'a failure');
    }
    expect(((await api(`/api/schedules/${schedule.id}`)).json as Schedule).failure_streak).toBe(3);
    const panel = monitorHooks(server.app.ctx).schedules?.() as MonitorSchedules;
    expect(panel.failing.find((item) => item.id === schedule.id)?.failure_streak).toBe(3);
    expect(panel.failures.length).toBeGreaterThan(0);
    expect(panel.upcoming.length).toBeGreaterThanOrEqual(0);
    llm.responder = (request) => (isAgentTurn(request) ? { content: 'The report is ready: all systems nominal.' } : { content: 'title' });
  });

  it('runs a swarm-mode task through the session run path when the agents API offers it', async () => {
    const info = (await api('/api/schedules/info')).json;
    if (!info.modes.includes('swarm')) return;
    const schedule = (await api('/api/schedules', { body: base({ name: 'Swarm', task: { prompt: 'Write the daily report', project: { mode: 'existing', project_id: project.id }, agent_mode: 'swarm', agent_options: { swarm_mode: 'auto', max_sessions: 2 } }, notify: { on: 'never' } }) })).json as Schedule;
    expect(schedule.task.agent_mode).toBe('swarm');
    const startedAt = Date.now() / 1000 - 1;
    const run = (await api(`/api/schedules/${schedule.id}/run`, { method: 'POST' })).json as ScheduleRun;
    const final = await waitFor(async () => {
      const current = (await api(`/api/schedules/${schedule.id}/runs/${run.id}`)).json as ScheduleRun;
      return current.status !== 'queued' && current.status !== 'running' ? current : null;
    }, 30_000, 'the swarm run');
    expect(final.status, final.error ?? '').toBe('succeeded');
    expect(final.session_id).toMatch(/^ses_/);
    expect(final.final_text.length).toBeGreaterThan(0);
    // The coordinator's and the workers' model calls were queued at the schedule's class (`batch`), not the key's.
    const classes = await waitFor(() => {
      const rows = server.app.ctx.db.all<{ class: string }>("SELECT DISTINCT class FROM requests WHERE kind = 'llm' AND time >= ?", startedAt).map((row) => row.class);
      return rows.length > 0 ? rows : null;
    }, 5000, 'the logged model calls');
    expect(classes).toEqual(['batch']);
  });

  it('keeps one runner per data directory', () => {
    const file = `${server.home}/state/schedules/test.lock`;
    // Held by another live process (pid 1) on this host: standby.
    writeFileSync(file, `1@${hostname()}\n`);
    expect(new RunnerLock(file).acquire()).toBe(false);
    // Left by a process that is gone: taken over.
    writeFileSync(file, `999999999@${hostname()}\n`);
    const lock = new RunnerLock(file);
    expect(lock.acquire()).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(`${process.pid}@${hostname()}\n`);
    lock.release();
    expect(existsSync(file)).toBe(false);
  });
});
