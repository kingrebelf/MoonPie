import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentPermissionRequest, AgentSession, Project, Schedule } from '@moonpie/shared';
import { channelHooks, type ChannelNotification } from '../../src/channels/hooks.js';
import { agentScheduleHooks, cappedMode } from '../../src/agents/notify-schedule.js';
import { isAgentTurn, script, startFakeLlm, waitFor, type FakeLlm, type RecordedRequest } from '../agents/helpers.js';
import { TestClock, startScheduleServer, type ScheduleServer } from './helpers.js';

/**
 * The agents' `notify_me` and `schedule_task` tools in server sessions (packages/harness/src/tools/notify-schedule.ts,
 * apps/server/src/agents/notify-schedule.ts): through the real server, the agents and schedules modules and a fake LLM.
 */
describe('agent tools: notify_me and schedule_task', () => {
  let llm: FakeLlm;
  let server: ScheduleServer;
  let key: string;
  let keyId: string;
  let project: Project;
  const sent: { owner: string; message: ChannelNotification }[] = [];
  const clock = new TestClock(Date.parse('2026-11-24T10:00:30Z'));
  const api = (path: string, options: Parameters<ScheduleServer['call']>[1] = {}) => server.call(path, { key, ...options });
  const getSession = async (id: string): Promise<AgentSession> => (await api(`/api/sessions/${id}`)).json as AgentSession;
  const settled = (id: string) =>
    waitFor(async () => {
      const session = await getSession(id);
      return ['finished', 'failed', 'interrupted'].includes(session.state) ? session : null;
    }, 20_000, `session ${id} to settle`);
  const toolNames = (request: RecordedRequest) => (request.body.tools ?? []).map((tool) => tool.function.name);
  const toolText = (request: RecordedRequest) => request.body.messages.filter((m) => m.role === 'tool').map((m) => String(m.content)).join('\n');

  beforeAll(async () => {
    llm = await startFakeLlm();
    server = await startScheduleServer({ llmUrl: llm.url, test: { clock } });
    const made = server.createKey({ name: 'notify-schedule' });
    key = made.key;
    keyId = made.api_key.id;
    project = (await api('/api/projects', { body: { name: 'agent-tools' } })).json as Project;
    // A stand-in for the channels module: one linked chat for this key.
    channelHooks(server.app.ctx).attach({
      notify: async (owner, message) => (sent.push({ owner, message }), owner === `key:${keyId}` ? 1 : 0),
      services: () => [],
    });
  });

  afterAll(async () => {
    await server.close();
    await llm.close();
  });

  it('caps the scheduled mode at the session mode and never above auto', () => {
    expect(cappedMode('auto', 'ask')).toBe('ask');
    expect(cappedMode('auto', 'auto')).toBe('auto');
    expect(cappedMode('auto', 'bypass')).toBe('auto');
    expect(cappedMode('ask', 'bypass')).toBe('ask');
  });

  it('notify_me reaches the owner\'s chats without a prompt in auto mode, and is audited', async () => {
    llm.responder = script([{ toolCalls: [{ name: 'notify_me', arguments: { title: 'Build', text: 'The build is green.', level: 'success' } }] }, (request) => ({ content: `notify said: ${toolText(request)}` })]);
    const session = (await api(`/api/projects/${project.id}/sessions`, { body: { permission_mode: 'auto', prompt: 'Tell me when the build is done.' } })).json as AgentSession;
    const done = await settled(session.id);
    expect(done.state).toBe('finished');
    expect(sent).toEqual([{ owner: `key:${keyId}`, message: { title: 'Build', text: 'The build is green.', level: 'success' } }]);
    const last = llm.requests.filter(isAgentTurn).at(-1)!;
    expect(toolText(last)).toContain('Sent to 1 chat.');
    const audit = server.app.ctx.db.all<{ action: string; detail: string }>("SELECT action, detail FROM audit_log WHERE action = 'channel.notify'");
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0]!.detail)).toMatchObject({ delivered: 1, via: 'agent', session: session.id });
  });

  it('schedule_task waits for approval even in auto mode, then creates a server schedule in the session\'s project', async () => {
    llm.responder = script([
      { toolCalls: [{ name: 'schedule_task', arguments: { name: 'Morning digest', prompt: 'Summarise new issues.', when: 'daily', times: ['09:00'], days: [1, 2, 3, 4, 5], timezone: 'UTC' } }] },
      (request) => ({ content: `done: ${toolText(request)}` }),
    ]);
    const session = (await api(`/api/projects/${project.id}/sessions`, { body: { permission_mode: 'auto', tools: ['read', 'notify_me', 'schedule_task'], prompt: 'Every weekday morning, summarise new issues.' } })).json as AgentSession;
    const waiting = await waitFor(async () => {
      const s = await getSession(session.id);
      return s.state === 'awaiting_permission' ? s : null;
    }, 20_000, 'the approval prompt');
    const pending = waiting.pending_permissions[0] as AgentPermissionRequest;
    expect(pending).toMatchObject({ tool: 'schedule_task', suggested_rule: null });
    expect(pending.summary).toContain('Every weekday at 09:00 (UTC)');
    expect(((await api('/api/schedules')).json.schedules as Schedule[])).toHaveLength(0);

    expect((await api(`/api/sessions/${session.id}/permissions/${pending.id}`, { body: { decision: 'allow_once' } })).json).toEqual({ resolved: true });
    await settled(session.id);
    const schedules = (await api('/api/schedules')).json.schedules as Schedule[];
    expect(schedules).toHaveLength(1);
    const made = schedules[0]!;
    expect(made).toMatchObject({
      name: 'Morning digest',
      owner: `key:${keyId}`,
      summary: 'Every weekday at 09:00 (UTC)',
      task: { prompt: 'Summarise new issues.', project: { mode: 'existing', project_id: project.id }, permission_mode: 'auto', tools: ['read', 'notify_me'] },
      notify: { on: 'always', in_app: true },
    });
    expect(made.description).toContain(session.id);
    const last = llm.requests.filter(isAgentTurn).at(-1)!;
    expect(toolText(last)).toMatch(/Scheduled "Morning digest" \(sch_\w+\) on the server/);
  });

  it('a denial creates nothing, and an ask-mode session schedules in ask mode', async () => {
    const before = ((await api('/api/schedules')).json.schedules as Schedule[]).length;
    llm.responder = script([{ toolCalls: [{ name: 'schedule_task', arguments: { name: 'Nope', prompt: 'x', when: 'interval', every: 2, unit: 'hours' } }] }, { content: 'ok' }]);
    const session = (await api(`/api/projects/${project.id}/sessions`, { body: { permission_mode: 'ask', prompt: 'later' } })).json as AgentSession;
    const waiting = await waitFor(async () => {
      const s = await getSession(session.id);
      return s.state === 'awaiting_permission' ? s : null;
    }, 20_000, 'the approval prompt');
    await api(`/api/sessions/${session.id}/permissions/${(waiting.pending_permissions[0] as AgentPermissionRequest).id}`, { body: { decision: 'deny' } });
    await settled(session.id);
    expect(((await api('/api/schedules')).json.schedules as Schedule[]).length).toBe(before);

    llm.responder = script([{ toolCalls: [{ name: 'schedule_task', arguments: { name: 'Ask mode', prompt: 'x', when: 'interval', every: 2, unit: 'hours' } }] }, { content: 'ok' }]);
    const second = (await api(`/api/projects/${project.id}/sessions`, { body: { permission_mode: 'ask', prompt: 'later' } })).json as AgentSession;
    const prompt = await waitFor(async () => {
      const s = await getSession(second.id);
      return s.state === 'awaiting_permission' ? s : null;
    }, 20_000, 'the approval prompt');
    await api(`/api/sessions/${second.id}/permissions/${(prompt.pending_permissions[0] as AgentPermissionRequest).id}`, { body: { decision: 'allow_once' } });
    await settled(second.id);
    const made = ((await api('/api/schedules')).json.schedules as Schedule[]).find((s) => s.name === 'Ask mode');
    expect(made?.task.permission_mode).toBe('ask');
  });

  it('a scheduled run cannot schedule more runs, and with schedules off the tool says so', async () => {
    const schedule = ((await api('/api/schedules')).json.schedules as Schedule[]).find((s) => s.name === 'Morning digest')!;
    const seen: string[][] = [];
    llm.responder = (request) => {
      if (!isAgentTurn(request)) return { content: 'title' };
      seen.push(toolNames(request));
      return { content: 'Nothing new.' };
    };
    await api(`/api/schedules/${schedule.id}/run`, { method: 'POST' });
    await waitFor(async () => {
      const runs = (await api(`/api/schedules/${schedule.id}/runs`)).json.runs as { status: string }[];
      return runs.some((r) => r.status === 'succeeded') ? true : null;
    }, 20_000, 'the manual run');
    expect(seen.length).toBeGreaterThan(0);
    for (const names of seen) {
      expect(names).toContain('notify_me');
      expect(names).not.toContain('schedule_task');
    }

    const hooks = agentScheduleHooks(server.app.ctx);
    const impl = hooks.get();
    hooks.attach(null);
    try {
      llm.responder = script([{ toolCalls: [{ name: 'schedule_task', arguments: { name: 'Off', prompt: 'x', when: 'interval', every: 2, unit: 'hours' } }] }, (request) => ({ content: toolText(request) })]);
      const session = (await api(`/api/projects/${project.id}/sessions`, { body: { permission_mode: 'auto', prompt: 'later' } })).json as AgentSession;
      const prompt = await waitFor(async () => {
        const s = await getSession(session.id);
        return s.state === 'awaiting_permission' ? s : null;
      }, 20_000, 'the approval prompt');
      await api(`/api/sessions/${session.id}/permissions/${(prompt.pending_permissions[0] as AgentPermissionRequest).id}`, { body: { decision: 'allow_once' } });
      const done = await settled(session.id);
      expect(done.state).toBe('finished');
      expect(toolText(llm.requests.filter(isAgentTurn).at(-1)!)).toMatch(/No place to store a schedule/);
    } finally {
      hooks.attach(impl);
    }
  });
});
