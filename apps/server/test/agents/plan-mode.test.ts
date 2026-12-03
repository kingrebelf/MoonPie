import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { formatPlanAnswer, type AgentSession, type Project } from '@moonpie/shared';
import { script, startAgentServer, startFakeLlm, waitFor, type AgentServer, type FakeLlm, type RecordedRequest } from './helpers.js';

const toolResults = (request: RecordedRequest): string =>
  request.body.messages.filter((message) => message.role === 'tool').map((message) => String(message.content)).join('\n---\n');

describe('plan mode in server sessions', () => {
  let llm: FakeLlm;
  let server: AgentServer;
  let key: string;
  let keyId: string;
  let project: Project;

  const api = (path: string, options: Parameters<AgentServer['call']>[1] = {}) => server.call(path, { key, ...options });
  const getSession = async (id: string): Promise<AgentSession> => (await api(`/api/sessions/${id}`)).json as AgentSession;
  const waitingPlan = (id: string) =>
    waitFor(async () => {
      const current = await getSession(id);
      return current.state === 'awaiting_input' && current.pending_questions[0] ? current : null;
    }, 20_000, 'the plan to be presented');
  const settled = (id: string) =>
    waitFor(async () => {
      const current = await getSession(id);
      return ['finished', 'failed', 'interrupted'].includes(current.state) ? current : null;
    }, 20_000, `session ${id} to settle`);

  beforeAll(async () => {
    llm = await startFakeLlm();
    server = await startAgentServer({ llmUrl: llm.url, slots: 4, agents: { sessions: { max_concurrent: 4, idle_unload_s: 3600 } } });
    const created = server.createKey({ name: 'planner', priority: 'standard' });
    key = created.key;
    keyId = created.api_key.id;
    project = (await api('/api/projects', { body: { name: 'Plans', template: 'blank' } })).json as Project;
  });
  afterAll(async () => {
    await server.close();
    await llm.close();
  });

  it('is read-only, presents the plan as a pending question and runs it once approved', async () => {
    const seen: string[] = [];
    llm.responder = script([
      { toolCalls: [{ name: 'write', arguments: { path: 'early.txt', content: 'x' } }] },
      (request) => {
        seen.push(toolResults(request));
        return { toolCalls: [{ name: 'exit_plan', arguments: { plan: '# Plan\n1. Write done.txt' } }] };
      },
      (request) => {
        seen.push(toolResults(request));
        return { toolCalls: [{ name: 'write', arguments: { path: 'done.txt', content: 'ok' } }] };
      },
      { content: 'Finished.' },
    ]);
    const created = await api(`/api/projects/${project.id}/sessions`, { body: { permission_mode: 'plan' } });
    expect(created.status, created.text).toBe(201);
    const session = created.json as AgentSession;
    expect(session.permission_mode).toBe('plan');
    await api(`/api/sessions/${session.id}/messages`, { body: { text: 'make done.txt' } });

    const waiting = await waitingPlan(session.id);
    const question = waiting.pending_questions[0]!;
    expect(question).toMatchObject({ kind: 'plan', question: '# Plan\n1. Write done.txt' });
    expect(seen[0]).toMatch(/Plan mode is read-only/);

    const answer = await api(`/api/sessions/${session.id}/questions/${question.id}`, { body: { answer: formatPlanAnswer({ decision: 'approve', mode: 'auto', editedPlan: null }) } });
    expect(answer.status, answer.text).toBe(200);
    const done = await settled(session.id);
    expect(done.state).toBe('finished');
    expect(done.permission_mode).toBe('auto');
    expect(seen[1]).toMatch(/permission mode is now auto/);
    const root = join(server.home, 'projects', project.id);
    expect(existsSync(join(root, 'early.txt'))).toBe(false);
    expect(existsSync(join(root, 'done.txt'))).toBe(true);
  });

  it('never switches higher than the credential may use', async () => {
    server.app.ctx.config.patch({ agents: { sessions: { key_max_mode: { [keyId]: 'ask' } } } });
    try {
      llm.responder = script([
        { toolCalls: [{ name: 'exit_plan', arguments: { plan: 'p' } }] },
        { content: 'ok' },
      ]);
      const session = (await api(`/api/projects/${project.id}/sessions`, { body: { permission_mode: 'plan' } })).json as AgentSession;
      await api(`/api/sessions/${session.id}/messages`, { body: { text: 'plan' } });
      const waiting = await waitingPlan(session.id);
      await api(`/api/sessions/${session.id}/questions/${waiting.pending_questions[0]!.id}`, { body: { answer: formatPlanAnswer({ decision: 'approve', mode: 'auto', editedPlan: null }) } });
      const done = await settled(session.id);
      expect(done.permission_mode).toBe('ask');
    } finally {
      server.app.ctx.config.patch({ agents: { sessions: { key_max_mode: {} } } });
    }
  });
});
