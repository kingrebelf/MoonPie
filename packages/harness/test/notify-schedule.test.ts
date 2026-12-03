import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent, type AgentConfig } from '../src/agent/agent.js';
import { LocalEnvironment } from '../src/env/local.js';
import type { PermissionRequest } from '../src/events.js';
import { PermissionEngine } from '../src/permissions/engine.js';
import {
  NOTIFY_LIMIT_PER_SESSION, createServerNotifier, draftTrigger, notifyMeTool, prepareArgs, scheduleTaskTool,
  type Notifier, type NotifyMessage, type ScheduleDraft, type Scheduler,
} from '../src/tools/index.js';
import { makeCtx } from './helpers/ctx.js';
import { FakeLlmServer, toolResults } from './helpers/fake-llm.js';
import { tmpDir } from './helpers/tmp.js';

const envs: LocalEnvironment[] = [];
afterEach(async () => {
  for (const e of envs.splice(0)) await e.dispose();
});

async function env(): Promise<LocalEnvironment> {
  const e = new LocalEnvironment({ cwd: await tmpDir('mp-notify-') });
  envs.push(e);
  return e;
}

function fakeNotifier(delivered = 1): Notifier & { sent: NotifyMessage[] } {
  const sent: NotifyMessage[] = [];
  return { sent, notify: async (m) => (sent.push(m), delivered) };
}

function fakeScheduler(places: ('server' | 'local')[] = ['server']): Scheduler & { drafts: ScheduleDraft[] } {
  const drafts: ScheduleDraft[] = [];
  return {
    drafts,
    places: () => places,
    create: async (d) => (drafts.push(d), { id: 'sch_1', name: d.name, where: d.where, description: 'Every day at 09:00 (UTC)', next_run_at: 1_800_000_000, link: '/agents/schedules/sch_1' }),
  };
}

const services = (extra: Record<string, unknown>) => ({ services: { todos: { get: () => [], set: () => {} }, ...extra } });

describe('notify_me', () => {
  it('sends through the notifier and reports how many chats got it', async () => {
    const n = fakeNotifier(2);
    const res = await notifyMeTool.execute({ text: 'Build finished', title: 'Done', level: 'success' }, makeCtx(await env(), services({ notifier: n })));
    expect(res).toMatchObject({ content: 'Sent to 2 chats.', meta: { delivered: 2 } });
    expect(n.sent).toEqual([{ title: 'Done', text: 'Build finished', level: 'success' }]);
  });

  it('says so when no chat is linked, and when nothing can send', async () => {
    const e = await env();
    expect((await notifyMeTool.execute({ text: 'x' }, makeCtx(e, services({ notifier: fakeNotifier(0) })))).content).toMatch(/no linked chat/);
    expect(await notifyMeTool.execute({ text: 'x' }, makeCtx(e))).toMatchObject({ isError: true });
    expect(await notifyMeTool.execute({ text: 'x' }, makeCtx(e, services({ notifier: fakeNotifier(), incognito: true })))).toMatchObject({ isError: true, content: expect.stringMatching(/incognito/) });
  });

  it('stops a looping model after the per-agent limit', async () => {
    const n = fakeNotifier();
    const ctx = makeCtx(await env(), services({ notifier: n }));
    for (let i = 0; i < NOTIFY_LIMIT_PER_SESSION; i++) expect((await notifyMeTool.execute({ text: `#${i}` }, ctx)).isError).toBeFalsy();
    expect(await notifyMeTool.execute({ text: 'again' }, ctx)).toMatchObject({ isError: true });
    expect(n.sent).toHaveLength(NOTIFY_LIMIT_PER_SESSION);
  });

  it('turns a notifier error into a tool error', async () => {
    const res = await notifyMeTool.execute({ text: 'x' }, makeCtx(await env(), services({ notifier: { notify: async () => { throw new Error('boom'); } } })));
    expect(res).toMatchObject({ isError: true, content: expect.stringMatching(/boom/) });
  });
});

describe('createServerNotifier', () => {
  it('posts to /api/channels/notify with the key and no redirects', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ delivered: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const n = createServerNotifier({ serverBaseUrl: 'https://moon.example/v1/', apiKey: 'k-test', fetch: fetchImpl });
    expect(await n.notify({ text: 'hi', level: 'info' }, {})).toBe(1);
    expect(calls[0]!.url).toBe('https://moon.example/api/channels/notify');
    expect(calls[0]!.init.redirect).toBe('error');
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer k-test');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ text: 'hi', level: 'info' });
  });

  it('explains a missing channels module and a refused key', async () => {
    const answer = (status: number) => (async () => new Response('{}', { status })) as unknown as typeof fetch;
    await expect(createServerNotifier({ serverBaseUrl: 'http://s', fetch: answer(404) }).notify({ text: 'x', level: 'info' }, {})).rejects.toThrow(/no chat channels/);
    await expect(createServerNotifier({ serverBaseUrl: 'http://s', fetch: answer(403) }).notify({ text: 'x', level: 'info' }, {})).rejects.toThrow(/agents scope/);
  });
});

describe('schedule_task', () => {
  const base = { name: 'Digest', prompt: 'Summarise the news' };

  it('turns the flat arguments into real triggers', () => {
    expect(draftTrigger({ ...base, when: 'once', at: '2030-01-02T09:00' })).toEqual({ ok: true, trigger: { type: 'once', at: '2030-01-02T09:00' } });
    expect(draftTrigger({ ...base, when: 'interval', every: 2, unit: 'hours' })).toMatchObject({ ok: true, trigger: { type: 'interval', every: 2, unit: 'hours' } });
    expect(draftTrigger({ ...base, when: 'daily', times: ['09:00'], days: [1, 2, 3, 4, 5] })).toMatchObject({ ok: true, trigger: { type: 'daily', weekdays: [1, 2, 3, 4, 5] } });
    expect(draftTrigger({ ...base, when: 'weekly', days: [1], times: ['10:00'] })).toMatchObject({ ok: true, trigger: { type: 'weekly', days: [1] } });
    expect(draftTrigger({ ...base, when: 'monthly', day_of_month: 'last', times: ['18:00'] })).toMatchObject({ ok: true, trigger: { type: 'monthly', on: { day: 'last' } } });
    expect(draftTrigger({ ...base, when: 'cron', cron: '*/15 9-17 * * MON-FRI' })).toMatchObject({ ok: true, trigger: { type: 'cron' } });
  });

  it('refuses incomplete or invalid timing before anything is asked', () => {
    expect(draftTrigger({ ...base, when: 'once' })).toMatchObject({ ok: false, error: expect.stringMatching(/needs "at"/) });
    expect(draftTrigger({ ...base, when: 'cron', cron: 'nonsense' })).toMatchObject({ ok: false });
    expect(draftTrigger({ ...base, when: 'daily', times: ['09:00'], timezone: 'Mars/Olympus' })).toMatchObject({ ok: false, error: expect.stringMatching(/time zone/) });
    const r = prepareArgs(scheduleTaskTool, JSON.stringify({ ...base, when: 'weekly', times: ['10:00'] }));
    expect(r.ok).toBe(false);
    expect(prepareArgs(scheduleTaskTool, JSON.stringify({ title: 'x', task: 'y', schedule: 'daily', times: ['07:30'] }))).toMatchObject({ ok: true, args: { name: 'x', prompt: 'y', when: 'daily' } });
  });

  it('describes the plan in plain English for the approval prompt', () => {
    const text = scheduleTaskTool.summarize({ ...base, when: 'daily', times: ['09:00', '17:30'], days: [1, 2, 3, 4, 5], where: 'server' } as never, { cwd: '/' });
    expect(text).toBe('Schedule "Digest": Every weekday at 09:00 and 17:30 on the server — Summarise the news');
  });

  it('hands the host a checked draft with safe defaults', async () => {
    const s = fakeScheduler(['local', 'server']);
    const res = await scheduleTaskTool.execute({ ...base, when: 'daily', times: ['09:00'] }, makeCtx(await env(), services({ scheduler: s })));
    expect(res.isError).toBeFalsy();
    expect(res.content).toMatch(/Scheduled "Digest" \(sch_1\) in the desktop app/);
    expect(s.drafts[0]).toEqual({ name: 'Digest', prompt: 'Summarise the news', trigger: { type: 'daily', times: ['09:00'] }, where: 'local', notify: 'always', permission_mode: 'auto' });
  });

  it('refuses a place the host does not offer, incognito, and a missing scheduler', async () => {
    const e = await env();
    expect(await scheduleTaskTool.execute({ ...base, when: 'daily', times: ['09:00'], where: 'local' }, makeCtx(e, services({ scheduler: fakeScheduler(['server']) })))).toMatchObject({ isError: true, content: expect.stringMatching(/"server"/) });
    expect(await scheduleTaskTool.execute({ ...base, when: 'daily', times: ['09:00'] }, makeCtx(e, services({ scheduler: fakeScheduler(), incognito: true })))).toMatchObject({ isError: true });
    expect(await scheduleTaskTool.execute({ ...base, when: 'daily', times: ['09:00'] }, makeCtx(e))).toMatchObject({ isError: true });
  });
});

describe('permissions', () => {
  const engine = (mode: 'ask' | 'auto' | 'bypass', extra: Partial<ConstructorParameters<typeof PermissionEngine>[0]> = {}) => new PermissionEngine({ mode, workspaceRoots: ['/w'], os: 'linux', home: '/home/u', ...extra });
  const notify = { tool: 'notify_me', risk: 'network' as const, key: 'owner' };
  const schedule = { tool: 'schedule_task', risk: 'exec' as const, key: 'Digest' };

  it('notify_me asks in ask mode and is allowed in auto mode unless turned off', () => {
    expect(engine('ask').check(notify)).toMatchObject({ behavior: 'ask', suggestedRule: 'notify_me(owner)' });
    expect(engine('auto').check(notify)).toMatchObject({ behavior: 'allow' });
    expect(engine('auto', { autoApproveNotify: false }).check(notify)).toMatchObject({ behavior: 'ask' });
    expect(engine('auto', { rules: { deny: ['notify_me'] } }).check(notify)).toMatchObject({ behavior: 'deny' });
  });

  it('schedule_task always asks (ask and auto) and never offers "always allow"', () => {
    expect(engine('ask').check(schedule)).toMatchObject({ behavior: 'ask', suggestedRule: null, reason: expect.stringMatching(/scheduled task/) });
    expect(engine('auto').check(schedule)).toMatchObject({ behavior: 'ask', suggestedRule: null });
    expect(engine('bypass').check(schedule)).toMatchObject({ behavior: 'allow' });
    expect(engine('auto', { rules: { allow: ['schedule_task'] } }).check(schedule)).toMatchObject({ behavior: 'allow' });
    expect(engine('bypass', { rules: { deny: ['schedule_task'] } }).check(schedule)).toMatchObject({ behavior: 'deny' });
  });
});

describe('agent wiring', () => {
  let server: FakeLlmServer;
  beforeEach(async () => {
    server = await new FakeLlmServer().start();
  });
  afterEach(async () => {
    await server.close();
  });

  async function agent(config: Partial<AgentConfig>): Promise<Agent> {
    return new Agent({ llm: { baseUrl: server.url, model: 'fake', retry: { maxRetries: 1, baseDelayMs: 5 } }, env: await env(), memory: false, skills: false, contextWindow: 32_000, ...config });
  }
  const toolNames = (i: number) => ((server.requests[i]!.body.tools ?? []) as { function: { name: string } }[]).map((t) => t.function.name);

  it('hides both tools without services and in incognito', async () => {
    server.enqueue({ content: 'ok' }, { content: 'ok' });
    await (await agent({ permissionMode: 'bypass' })).run('hi');
    expect(toolNames(0)).not.toContain('notify_me');
    expect(toolNames(0)).not.toContain('schedule_task');
    await (await agent({ permissionMode: 'bypass', notifier: fakeNotifier(), scheduler: fakeScheduler(), incognito: true })).run('hi');
    expect(toolNames(1)).not.toContain('notify_me');
    expect(toolNames(1)).not.toContain('schedule_task');
  });

  it('asks before scheduling in ask mode; a denial creates nothing', async () => {
    const s = fakeScheduler();
    const asked: PermissionRequest[] = [];
    server.enqueue({ toolCalls: [{ name: 'schedule_task', arguments: { name: 'Digest', prompt: 'p', when: 'daily', times: ['09:00'] } }] }, { content: 'Not scheduled.' });
    const a = await agent({ permissionMode: 'ask', scheduler: s, notifier: fakeNotifier(), onPermissionRequest: (req) => (asked.push(req), { decision: 'deny' }) });
    await a.run('remind me daily');
    expect(toolNames(0)).toEqual(expect.arrayContaining(['notify_me', 'schedule_task']));
    expect(asked).toHaveLength(1);
    expect(asked[0]!.summary).toMatch(/Every day at 09:00/);
    expect(s.drafts).toHaveLength(0);
  });

  it('creates the schedule once approved', async () => {
    const s = fakeScheduler();
    server.enqueue({ toolCalls: [{ name: 'schedule_task', arguments: { name: 'Digest', prompt: 'p', when: 'interval', every: 30, unit: 'minutes' } }] }, { content: 'Scheduled.' });
    const a = await agent({ permissionMode: 'auto', scheduler: s, onPermissionRequest: () => ({ decision: 'allow_once' }) });
    await a.run('every half hour');
    expect(s.drafts).toHaveLength(1);
    expect(toolResults(server.requests[1]!)[0]!.content).toMatch(/Scheduled "Digest"/);
  });
});

describe('notify_me limit is per session (SEC-26)', () => {
  it('an 11th message across a parent and its sub-agents is refused', async () => {
    const n = fakeNotifier();
    const e = await env();
    const shared = new Map<string, unknown>();
    const parent = makeCtx(e, { ...services({ notifier: n }), sessionState: shared } as never);
    const child = makeCtx(e, { ...services({ notifier: n }), sessionState: shared } as never);
    for (let i = 0; i < NOTIFY_LIMIT_PER_SESSION; i++) expect((await notifyMeTool.execute({ text: `#${i}` }, i % 2 ? child : parent)).isError).toBeFalsy();
    expect(await notifyMeTool.execute({ text: 'again' }, child)).toMatchObject({ isError: true });
    expect(n.sent).toHaveLength(NOTIFY_LIMIT_PER_SESSION);
  });
});
