import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ExecutionContext, ExecutionOutcome, RunnerClock, ScheduleCreateSchema } from '@moonpie/shared';
import { ScheduleCreateSchema as CreateSchema } from '@moonpie/shared';
import { emptyUsage, type RunResult } from '@moonpie/harness';
import type { z } from 'zod';
import { LocalSchedules, notifyLevel, type LocalScheduleRecord, type NativeNotice } from '../src/main/schedules';
import { outcomeOf, scheduledAgentConfig, sessionExecutor, type ScheduledSessionHost } from '../src/main/schedules-exec';
import { scheduleHandlers } from '../src/main/schedules-ipc';
import { scheduleError, scheduleStreamChange, serverSchedules, watchServerSchedules } from '../src/main/server-schedules';
import { api, CHANNELS, parseRequest } from '../src/shared/api';
import { scheduleChannels } from '../src/shared/schedules-api';

/** A simulated clock: timers fire only when the test advances time (as in the server's runner tests). */
class FakeClock implements RunnerClock {
  private seq = 0;
  private timers: { at: number; id: number; fn: () => void }[] = [];
  constructor(public t: number) {}
  now(): number {
    return this.t;
  }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.timers.push({ at: this.t + Math.max(0, ms), id, fn });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((timer) => timer.id !== handle);
  }
  async advance(ms: number): Promise<void> {
    const end = this.t + ms;
    for (;;) {
      await flush();
      const due = this.timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.timers = this.timers.filter((timer) => timer !== due);
      this.t = Math.max(this.t, due.at);
      due.fn();
    }
    this.t = end;
    await flush();
  }
}
const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

const T0 = Date.parse('2026-06-01T10:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;

type Exec = (context: ExecutionContext, schedule: LocalScheduleRecord) => Promise<ExecutionOutcome>;

function createInput(patch: Partial<z.input<typeof ScheduleCreateSchema>> = {}): z.output<typeof ScheduleCreateSchema> {
  return CreateSchema.parse({
    name: 'Digest',
    trigger: { type: 'interval', every: 1, unit: 'hours', anchor: '2026-06-01T11:00' },
    timezone: 'UTC',
    task: { prompt: 'Write the digest.', project: { mode: 'existing', project_id: 'local' } },
    ...patch,
  });
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mp-sched-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function open(clock: FakeClock, execute: Exec, notices: NativeNotice[] = []) {
  let ids = 0;
  return LocalSchedules.open({
    dataDir: dir,
    clock,
    execute: (context, schedule) => execute(context, schedule),
    notify: (n) => (notices.push(n), true),
    newId: () => `id_${String(++ids).padStart(3, '0')}_${clock.now()}`,
  });
}

const succeed: Exec = async (context) => {
  context.update({ session_id: `ses_${context.run.id}` });
  return { status: 'succeeded', final_text: 'all done', turns: 2, usage: null };
};

describe('local schedules', () => {
  it('persists schedules and runs and reads them back', async () => {
    const clock = new FakeClock(T0);
    const a = await open(clock, succeed);
    a.start();
    const created = a.create({ schedule: createInput(), env: { kind: 'local', cwd: '/tmp/work' }, serverId: 'srv1' });
    expect(created.status).toBe('active');
    expect(created.next_run_at).toBe(Date.parse('2026-06-01T11:00:00Z') / 1000);
    expect(created.local).toMatchObject({ env: { kind: 'local', cwd: '/tmp/work' }, serverId: 'srv1' });
    expect(created.summary).toMatch(/hour/i);
    await clock.advance(HOUR);
    await a.stop();

    const raw = JSON.parse(await readFile(join(dir, 'schedules.json'), 'utf8'));
    expect(raw.v).toBe(1);
    expect(raw.schedules).toHaveLength(1);
    expect(raw.runs).toHaveLength(1);

    const b = await open(clock, succeed);
    const [again] = b.list();
    expect(again).toMatchObject({ id: created.id, name: 'Digest', run_count: 1, last_run: { status: 'succeeded' }, task: { prompt: 'Write the digest.', permission_mode: 'auto' } });
    expect(b.runs(created.id).runs[0]).toMatchObject({ status: 'succeeded', session_id: expect.stringMatching(/^ses_/), final_text: 'all done', links: { session: expect.stringMatching(/^ses_/) } });
  });

  it('refuses bad timing in words, bypass without confirmation, and swarm modes', async () => {
    const clock = new FakeClock(T0);
    const s = await open(clock, succeed);
    const env = { kind: 'local' as const, cwd: '/tmp' };
    expect(() => s.create({ schedule: createInput({ trigger: { type: 'once', at: '2026-05-01T09:00' } }), env, serverId: null })).toThrow(/in the past/);
    expect(() => s.create({ schedule: createInput({ trigger: { type: 'cron', expression: '* * * * *' } }), env, serverId: null })).not.toThrow();
    expect(() => s.create({ schedule: createInput({ task: { prompt: 'x', project: { mode: 'existing', project_id: 'local' }, permission_mode: 'bypass' } }), env, serverId: null })).toThrow(/confirmation/);
    expect(() => s.create({ schedule: createInput({ task: { prompt: 'x', project: { mode: 'existing', project_id: 'local' }, agent_mode: 'swarm' } }), env, serverId: null })).toThrow(/one agent/);
    try {
      s.create({ schedule: createInput({ trigger: { type: 'once', at: '2026-05-01T09:00' } }), env, serverId: null });
    } catch (err) {
      expect((err as { code: string }).code).toBe('invalid_request');
    }
  });

  it('runs through the executor on time and notifies per the rule', async () => {
    const clock = new FakeClock(T0);
    const notices: NativeNotice[] = [];
    const s = await open(clock, async (context) => {
      context.update({ session_id: 'ses_1' });
      return context.run.reason === 'manual' ? { status: 'failed', error: 'tests failed' } : { status: 'succeeded', final_text: 'ok' };
    }, notices);
    s.start();
    const sch = s.create({ schedule: createInput({ notify: { on: 'failure' } }), env: { kind: 'local', cwd: '/w' }, serverId: null });
    await clock.advance(HOUR);
    expect(s.runs(sch.id).runs.map((r) => [r.reason, r.status])).toEqual([['scheduled', 'succeeded']]);
    expect(notices).toHaveLength(0);

    s.runNow(sch.id);
    await clock.advance(1000);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ level: 'failure', scheduleId: sch.id, title: 'Digest failed', body: 'tests failed', sessionId: 'ses_1' });
    const list = s.notificationList();
    expect(list.unread).toBe(1);
    expect(list.notifications[0]).toMatchObject({ level: 'failure', schedule_id: sch.id });
    expect(s.runs(sch.id).runs[0]!.notifications).toEqual({ in_app: 'sent', desktop: 'sent' });
    expect(s.markRead()).toEqual({ marked: 1, unread: 0 });
    expect(s.get(sch.id).failure_streak).toBe(1);
    await s.stop();
  });

  it('skips a run that falls due while the last one still runs (overlap "skip")', async () => {
    const clock = new FakeClock(T0);
    const s = await open(clock, () => new Promise(() => {}));
    s.start();
    const sch = s.create({ schedule: createInput({ trigger: { type: 'interval', every: 1, unit: 'minutes', anchor: '2026-06-01T10:01' }, policies: { timeout_s: 3600 } }), env: { kind: 'local', cwd: '/w' }, serverId: null });
    await clock.advance(2 * MIN);
    const runs = s.runs(sch.id).runs;
    expect(runs.map((r) => r.status)).toEqual(['skipped', 'running']);
    expect(runs[0]!.error).toMatch(/still going/);
    expect(s.keepAlive()).toBe(true);
    expect(s.ownsSession('nope')).toBe(false);
  });

  it('handles runs missed while the app was closed and records interrupted ones', async () => {
    const clock = new FakeClock(T0);
    let hang = true;
    const exec: Exec = (context) => (hang ? new Promise((resolve) => context.signal.addEventListener('abort', () => resolve({ status: 'cancelled' }))) : succeed(context, {} as LocalScheduleRecord));
    const a = await open(clock, exec);
    a.start();
    const sch = a.create({ schedule: createInput({ policies: { missed: 'run_once' } }), env: { kind: 'local', cwd: '/w' }, serverId: null });
    await clock.advance(HOUR);
    expect(a.runs(sch.id).runs[0]!.status).toBe('running');
    await a.stop();
    const interrupted = a.runs(sch.id).runs[0]!;
    expect(interrupted.status).toBe('failed');
    expect(interrupted.error).toBe('interrupted: the app closed during the run');

    // Five hours later the app starts again: one catch-up run for the missed ones (policy "run_once").
    clock.t += 5 * HOUR;
    hang = false;
    const b = await open(clock, exec);
    b.start();
    await clock.advance(1000);
    const runs = b.runs(sch.id).runs;
    const missed = runs.filter((r) => r.reason === 'missed');
    expect(missed).toHaveLength(1);
    expect(missed[0]!.status).toBe('succeeded');
    expect(b.get(sch.id).next_run_at).toBeGreaterThan(clock.now() / 1000);
    await b.stop();
  });

  it('pauses, resumes, edits the timing and deletes', async () => {
    const clock = new FakeClock(T0);
    const s = await open(clock, succeed);
    s.start();
    const sch = s.create({ schedule: createInput(), env: { kind: 'local', cwd: '/w' }, serverId: null });
    expect(s.pause(sch.id)).toMatchObject({ status: 'paused', next_run_at: null, enabled: false });
    expect(s.keepAlive()).toBe(false);
    await clock.advance(2 * HOUR);
    expect(s.runs(sch.id).runs).toHaveLength(0);
    expect(s.resume(sch.id).status).toBe('active');
    const edited = s.update(sch.id, { patch: { trigger: { type: 'daily', times: ['18:30'] }, name: 'Evening' } });
    expect(edited).toMatchObject({ name: 'Evening', next_run_at: Date.parse('2026-06-01T18:30:00Z') / 1000 });
    expect(s.preview({ trigger: { type: 'daily', times: ['09:00', '17:00'] }, timezone: 'UTC', count: 3 }).times).toHaveLength(3);
    s.remove(sch.id);
    expect(s.list()).toHaveLength(0);
    expect(() => s.get(sch.id)).toThrow(/no longer exists/);
    await s.stop();
  });

  it('decides notifications from the rule and the status', () => {
    expect(notifyLevel('failure', 'failed')).toBe('failure');
    expect(notifyLevel('failure', 'timed_out')).toBe('failure');
    expect(notifyLevel('failure', 'succeeded')).toBeNull();
    expect(notifyLevel('success', 'succeeded')).toBe('success');
    expect(notifyLevel('success', 'failed')).toBeNull();
    expect(notifyLevel('always', 'succeeded')).toBe('success');
    expect(notifyLevel('always', 'cancelled')).toBeNull();
    expect(notifyLevel('never', 'failed')).toBeNull();
  });
});

describe('scheduled session executor', () => {
  const result = (patch: Partial<RunResult> = {}): RunResult => ({ status: 'completed', finalText: 'done', turns: 3, usage: emptyUsage(), ...patch });

  function fakeHost(answer: () => RunResult, overBudget = false) {
    const created: Parameters<ScheduledSessionHost['create']>[0][] = [];
    const sent: { id: string; text: string; tokenBudget?: number }[] = [];
    let n = 0;
    const host: ScheduledSessionHost = {
      hasLocal: (id) => id.startsWith('s'),
      create: async (input) => {
        created.push(input);
        return { id: `s${++n}` } as never;
      },
      runScheduled: async (id, text, options) => {
        sent.push({ id, text, ...(options.tokenBudget ? { tokenBudget: options.tokenBudget } : {}) });
        return { result: answer(), usage: { ...emptyUsage(), totalTokens: 42 }, overBudget };
      },
    };
    return { host, created, sent };
  }

  const schedule = (patch: Partial<LocalScheduleRecord['task']> = {}, session_id: string | null = null): LocalScheduleRecord =>
    ({
      id: 'sch_1', name: 'Digest', env: { kind: 'ssh', hostId: 'h1', cwd: '/srv' }, serverId: 'srv', session_id,
      task: { prompt: 'Do it', project: { mode: 'existing', project_id: 'local' }, permission_mode: 'ask', session: 'new', agent_mode: 'single', max_turns: 7, tools: ['read_file'], token_budget: 500, ...patch },
    }) as LocalScheduleRecord;

  const context = (): ExecutionContext & { patches: unknown[] } => {
    const patches: unknown[] = [];
    return { run: { id: 'run_1', reason: 'scheduled', scheduled_for: T0 / 1000, queued_at: T0 / 1000 } as never, schedule: {} as never, signal: new AbortController().signal, update: (p) => patches.push(p), patches };
  };

  it('starts a normal session with the schedule limits and the prompt', async () => {
    const { host, created, sent } = fakeHost(() => result());
    const ctx = context();
    const out = await sessionExecutor(host)(ctx, schedule(), { setScheduleSession: () => {} });
    expect(created[0]).toMatchObject({ env: { kind: 'ssh', hostId: 'h1', cwd: '/srv' }, serverId: 'srv', permissionMode: 'ask', scheduled: { scheduleId: 'sch_1', maxTurns: 7, tools: ['read_file'] } });
    expect(created[0]!.title).toMatch(/^Digest · /);
    expect(sent).toEqual([{ id: 's1', text: 'Do it', tokenBudget: 500 }]);
    expect(ctx.patches).toEqual([{ session_id: 's1' }]);
    expect(out).toMatchObject({ status: 'succeeded', final_text: 'done', turns: 3, session_id: 's1', usage: { total_tokens: 42 } });
  });

  it('keeps one session with "continue" and maps failures', async () => {
    const { host, created } = fakeHost(() => result({ status: 'error', error: { code: 'x', message: 'model down' } }));
    let kept: string | null = null;
    const exec = sessionExecutor(host);
    const first = await exec(context(), schedule({ session: 'continue' }), { setScheduleSession: (id) => (kept = id) });
    expect(kept).toBe('s1');
    expect(first).toMatchObject({ status: 'failed', error: 'model down' });
    await exec(context(), schedule({ session: 'continue' }, 's1'), { setScheduleSession: () => {} });
    expect(created).toHaveLength(1);
  });

  it('reports a spent token budget and an interrupted run', () => {
    expect(outcomeOf(result(), emptyUsage(), true, 100)).toMatchObject({ status: 'failed', error: expect.stringMatching(/token budget of 100/) });
    expect(outcomeOf(result({ status: 'aborted' }), emptyUsage(), false, undefined).status).toBe('cancelled');
    expect(outcomeOf(result({ status: 'max_turns' }), emptyUsage(), false, undefined).status).toBe('failed');
  });

  it('turns a tool allow-list into disabled tools', () => {
    const config = scheduledAgentConfig({ disabledTools: ['memory'], maxTurns: 50 } as never, { scheduleId: 's', tools: ['read', 'bash'], maxTurns: 5, systemPrompt: 'Be brief.' });
    expect(config.maxTurns).toBe(5);
    expect(config.disabledTools).toContain('memory');
    expect(config.disabledTools).toContain('write');
    expect(config.disabledTools).not.toContain('read');
    expect(config.appendSystemPrompt).toBe('Be brief.');
    // An unanswered approval or question in a scheduled run gives up after an hour, like a server session.
    expect(config.interactionTimeoutMs).toBe(60 * 60 * 1000);
    expect(scheduledAgentConfig({ interactionTimeoutMs: 5000 } as never, { scheduleId: 's' }).interactionTimeoutMs).toBe(5000);
    expect(scheduledAgentConfig({ maxTurns: 50 } as never, undefined)).toEqual({ maxTurns: 50 });
  });
});

describe('schedule IPC and the server client', () => {
  it('has every schedule channel in the contract, validated', () => {
    for (const name of Object.keys(scheduleChannels)) expect(CHANNELS).toContain(name);
    expect(() => parseRequest('schedules.list', { target: { where: 'local' } })).not.toThrow();
    expect(() => parseRequest('schedules.list', { target: { where: 'server' } })).toThrow();
    const parsed = api['schedules.create'].schema.parse({ target: { where: 'local' }, env: { kind: 'local', cwd: '/w' }, schedule: { name: 'x', trigger: { type: 'cron', expression: '0 9 * * 1-5' }, task: { prompt: 'p', project: { mode: 'existing', project_id: 'local' } } } });
    expect(parsed.schedule.policies.overlap).toBe('skip');
    expect(parsed.schedule.notify.on).toBe('failure');
    expect(() => api['schedules.create'].schema.parse({ target: { where: 'local' }, env: { kind: 'project', serverId: 'a', projectId: 'b', projectName: 'c' }, schedule: parsed.schedule })).toThrow();
    expect(() => api['schedules.create'].schema.parse({ target: { where: 'local' }, schedule: { ...parsed.schedule, trigger: { type: 'cron', expression: 'nope' } } })).toThrow();
  });

  it('routes local calls to the app and server calls to the server', async () => {
    const calls: string[] = [];
    const fakeServer = new Proxy({}, { get: (_t, prop) => async (...args: unknown[]) => (calls.push(`${String(prop)}:${JSON.stringify(args)}`), prop === 'list' ? { schedules: [] } : {}) });
    const local = { list: () => [{ id: 'l1' }], info: () => ({ owned: 1 }) } as never;
    const h = scheduleHandlers({ local: () => local, auth: () => ({ url: 'http://x', apiKey: null }), followServerSession: async () => 'app-ses', server: () => fakeServer as never });
    expect(await h['schedules.list']({ target: { where: 'local' } } as never, {} as never)).toEqual({ schedules: [{ id: 'l1' }] });
    expect(await h['schedules.list']({ target: { where: 'server', serverId: 's' } } as never, {} as never)).toEqual({ schedules: [] });
    await h['schedules.pause']({ target: { where: 'server', serverId: 's' }, id: 'sch_9' } as never, {} as never);
    expect(calls).toContain('pause:["sch_9"]');
    expect(await h['schedules.openSession']({ target: { where: 'local' }, sessionId: 'abc' } as never, {} as never)).toEqual({ sessionId: 'abc' });
    expect(await h['schedules.openSession']({ target: { where: 'server', serverId: 's' }, sessionId: 'abc', projectId: 'p' } as never, {} as never)).toEqual({ sessionId: 'app-ses' });
    expect(() => h['schedules.create']({ target: { where: 'local' }, schedule: {} } as never, {} as never)).toThrow(/Pick where/);
  });

  it('calls /api/schedules with the right methods and keeps the server error code', async () => {
    const seen: { method: string; url: string; body: unknown; auth: string | null }[] = [];
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      seen.push({ method: init?.method ?? 'GET', url, body: init?.body ? JSON.parse(String(init.body)) : null, auth: new Headers(init?.headers).get('authorization') });
      if (url.endsWith('/api/schedules') && init?.method === 'POST') return reply(400, { error: { code: 'invalid_request', message: 'that time is in the past', param: 'trigger' } });
      if (url.includes('/runs?')) return reply(200, { runs: [], next_before: null });
      if (url.endsWith('/run')) return reply(429, { error: { code: 'quota_exceeded', message: 'too many' } });
      return reply(200, { schedules: [{ id: 'a' }] });
    }) as typeof fetch;
    const c = serverSchedules({ url: 'http://127.0.0.1:7781', apiKey: 'mp_abcd1234_secret' }, fetchImpl);
    expect(await c.list()).toEqual({ schedules: [{ id: 'a' }] });
    await expect(c.create({ name: 'x', trigger: { type: 'once', at: '2020-01-01T00:00' }, task: { prompt: 'p', project: { mode: 'existing', project_id: 'p1' } } })).rejects.toMatchObject({ code: 'invalid_request', message: 'that time is in the past' });
    await expect(c.runNow('sch 1')).rejects.toMatchObject({ code: 'quota_exceeded' });
    await c.runs('sch_1', { limit: 20, before: 123 });
    await c.markRead(['n1']);
    await c.pause('sch_1');
    expect(seen.map((s) => `${s.method} ${s.url.replace('http://127.0.0.1:7781', '')}`)).toEqual([
      'GET /api/schedules',
      'POST /api/schedules',
      'POST /api/schedules/sch%201/run',
      'GET /api/schedules/sch_1/runs?limit=20&before=123',
      'POST /api/schedules/notifications/read',
      'POST /api/schedules/sch_1/pause',
    ]);
    expect(seen[0]!.auth).toBe('Bearer mp_abcd1234_secret');
    expect(seen[4]!.body).toEqual({ ids: ['n1'] });
    expect(scheduleError(new TypeError('fetch failed'))).toMatchObject({ code: 'network' });
  });
});

describe('server schedule events (desktop follows SSE instead of polling)', () => {
  it('turns stream frames into changes', () => {
    expect(scheduleStreamChange(JSON.stringify({ kind: 'hello', time: 1 }))).toBeNull();
    expect(scheduleStreamChange(JSON.stringify({ kind: 'schedule', schedule: { id: 'sch_1' } }))).toEqual({ scheduleId: 'sch_1' });
    expect(scheduleStreamChange(JSON.stringify({ kind: 'schedule_deleted', id: 'sch_2' }))).toEqual({ scheduleId: 'sch_2' });
    expect(scheduleStreamChange(JSON.stringify({ kind: 'run', run: { id: 'run_1', schedule_id: 'sch_1' } }))).toEqual({ scheduleId: 'sch_1', runId: 'run_1' });
    expect(scheduleStreamChange('not json')).toBeNull();
  });

  it('follows /api/schedules/events with the key, reports changes, and stops on 403', async () => {
    const seen: { url: string; auth: string | null }[] = [];
    let calls = 0;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), auth: new Headers(init?.headers).get('authorization') });
      calls++;
      if (calls > 1) return new Response('', { status: 403 });
      const body = 'data: {"kind":"hello","time":1}\n\ndata: {"kind":"run","run":{"id":"r1","schedule_id":"s1"}}\n\n';
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;
    const changes: unknown[] = [];
    const states: string[] = [];
    await new Promise<void>((resolve) => {
      watchServerSchedules({ url: 'http://srv', apiKey: 'mp_k' }, { onChange: (c) => changes.push(c), onState: (s) => { states.push(s); if (s === 'closed') resolve(); } }, fetchImpl);
    });
    expect(seen[0]).toEqual({ url: 'http://srv/api/schedules/events', auth: 'Bearer mp_k' });
    expect(changes).toEqual([{}, { scheduleId: 's1', runId: 'r1' }]);
    expect(states).toEqual(['open', 'retrying', 'closed']);
  }, 10_000);

  it('schedules.watch watches one server at a time and emits with its id', async () => {
    const opened: string[] = [];
    let closed = 0;
    const emitted: unknown[] = [];
    const h = scheduleHandlers({
      local: () => ({}) as never, auth: (id) => ({ url: `http://${id}`, apiKey: null }), followServerSession: async () => '',
      emit: (e) => emitted.push(e),
      watch: (auth, handlers) => { opened.push(auth.url); handlers.onChange({ scheduleId: 'x' }); return { close: () => void closed++ }; },
    });
    await h['schedules.watch']({ serverId: 'a' } as never, {} as never);
    await h['schedules.watch']({ serverId: 'a' } as never, {} as never);
    await h['schedules.watch']({ serverId: 'b' } as never, {} as never);
    await h['schedules.watch']({ serverId: null } as never, {} as never);
    expect(opened).toEqual(['http://a', 'http://b']);
    expect(closed).toBe(2);
    expect(emitted[0]).toEqual({ type: 'schedules.changed', serverId: 'a', scheduleId: 'x' });
  });
});
