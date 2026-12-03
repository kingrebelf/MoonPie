import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentSession, AgentStreamEvent, Project } from '@moonpie/shared';
import { startAgentServer, startFakeLlm, waitFor, type AgentServer, type FakeLlm, type RecordedRequest, type ScriptedResponse } from './helpers.js';

const isCoordinator = (r: RecordedRequest) => r.system.includes('coordinator of a small team');
const toolCount = (r: RecordedRequest) => r.body.messages.filter((m) => m.role === 'tool').length;
const firstUser = (r: RecordedRequest) => String(r.body.messages.find((m) => m.role === 'user')?.content ?? '');

describe('orchestrator and swarm sessions on the server', () => {
  let llm: FakeLlm;
  let server: AgentServer;
  let key: string;
  let project: Project;
  const api = (path: string, options: Parameters<AgentServer['call']>[1] = {}) => server.call(path, { key, ...options });
  const settled = (id: string) =>
    waitFor(async () => {
      const session = (await api(`/api/sessions/${id}`)).json as AgentSession;
      return ['finished', 'failed', 'interrupted'].includes(session.state) ? session : null;
    }, 20_000, `session ${id} to settle`);

  beforeAll(async () => {
    llm = await startFakeLlm();
    server = await startAgentServer({ llmUrl: llm.url, slots: 8, agents: { sessions: { max_concurrent: 6, max_concurrent_per_key: 4, idle_unload_s: 3600, max_mode: 'auto', default_mode: 'auto' } } });
    key = server.createKey({ name: 'team', priority: 'standard' }).key;
    project = (await api('/api/projects', { body: { name: 'Team', template: 'blank' } })).json as Project;
  });
  afterAll(async () => {
    await server.close();
    await llm.close();
  });

  it('runs an orchestrator session: the coordinator starts a worker, waits, and answers; worker traffic is in the event log', async () => {
    llm.responder = (r): ScriptedResponse => {
      if (r.system.includes('You write short titles')) return { content: 'Team title' };
      if (isCoordinator(r)) {
        const n = toolCount(r);
        if (n === 0) return { toolCalls: [{ id: 'c1', name: 'start_worker', arguments: { name: 'docs', task: 'write NOTES.md with one line' } }] };
        if (n === 1) return { toolCalls: [{ id: 'c2', name: 'wait_workers', arguments: { seconds: 10 } }] };
        return { content: 'The docs worker wrote NOTES.md.' };
      }
      if (/worker docs/.test(firstUser(r)) && toolCount(r) === 0) return { toolCalls: [{ id: 'w1', name: 'write', arguments: { path: 'NOTES.md', content: 'hello\n' } }] };
      return { content: 'docs: wrote NOTES.md' };
    };
    const created = await api(`/api/projects/${project.id}/sessions`, { body: { type: 'orchestrator', prompt: 'Write the notes', worker_model: 'test-model' } });
    expect(created.status, created.text).toBe(201);
    const session = created.json as AgentSession;
    expect(session.options).toMatchObject({ type: 'orchestrator', worker_model: 'test-model' });
    const done = await settled(session.id);
    expect(done.state).toBe('finished');
    const file = await api(`/api/projects/${project.id}/files/NOTES.md`);
    expect(file.text).toContain('hello');
    const transcript = (await api(`/api/sessions/${session.id}/transcript`)).json as { messages: { role: string; content: unknown }[] };
    expect(JSON.stringify(transcript.messages)).toContain('The docs worker wrote NOTES.md.');
  });

  it('runs a swarm session that the planner keeps as one agent, and refuses a worker model the key may not use', async () => {
    llm.responder = (r): ScriptedResponse => {
      if (r.system.includes('You split software')) return { content: '{"split": false, "reason": "one small file"}' };
      if (r.system.includes('You write short titles')) return { content: 'Title' };
      return { content: 'single agent did it' };
    };
    const created = await api(`/api/projects/${project.id}/sessions`, { body: { swarm: { mode: 'auto', max_sessions: 40 }, prompt: 'Fix the typo' } });
    expect(created.status, created.text).toBe(201);
    const session = created.json as AgentSession;
    expect(session.options.swarm).toEqual({ mode: 'auto', max_sessions: 16 });
    const done = await settled(session.id);
    expect(done.state).toBe('finished');
    const bad = await api(`/api/projects/${project.id}/sessions`, { body: { type: 'orchestrator', worker_model: 'no-such-model' } });
    expect(bad.status).toBe(404);
  });
});

export type { AgentStreamEvent };
