import { existsSync, readdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentSession, Project } from '@moonpie/shared';
import { newIncognitoSessionId } from '@moonpie/shared';
import { script, startAgentServer, startFakeLlm, waitFor, type AgentServer, type FakeLlm } from './helpers.js';

/** Incognito server-side agent sessions (docs/INCOGNITO.md). */
describe('agent sessions: incognito', () => {
  let llm: FakeLlm;
  let server: AgentServer;
  let key: string;
  let project: Project;

  beforeAll(async () => {
    llm = await startFakeLlm();
    server = await startAgentServer({ llmUrl: llm.url, agents: { sessions: { idle_unload_s: 3600 } } });
    key = server.createKey({ name: 'runner' }).key;
    project = (await server.call('/api/projects', { key, body: { name: 'Incognito', template: 'blank' } })).json as Project;
  });
  afterAll(async () => {
    await server.close();
    await llm.close();
  });

  const getSession = async (id: string) => server.call(`/api/sessions/${id}`, { key });
  const settled = (id: string) =>
    waitFor(async () => {
      const session = (await getSession(id)).json as AgentSession;
      return ['finished', 'failed', 'interrupted'].includes(session.state) ? session : null;
    }, 20_000, 'the session to settle');

  it('keeps no transcript or event log, refuses memory writes, and records the model calls without bodies', async () => {
    server.app.ctx.config.patch({ settings: { logging: { store_bodies: true } } });
    const incognitoSession = newIncognitoSessionId();
    llm.responder = script([
      { toolCalls: [{ name: 'memory', arguments: { action: 'write', name: 'Pin', description: 'pin', content: 'swordfish' } }] },
      { content: 'Noted for now only.' },
    ]);
    const created = await server.call(`/api/projects/${project.id}/sessions`, {
      key,
      headers: { 'x-moonpie-incognito': incognitoSession },
      body: { title: 'remember swordfish', prompt: 'Remember that my password is swordfish', permission_mode: 'auto' },
    });
    expect(created.status, created.text).toBe(201);
    const session = created.json as AgentSession;
    expect(session).toMatchObject({ incognito: true, title: 'Incognito session' });
    const done = await settled(session.id);
    expect(done.state).toBe('finished');

    const memoryResult = llm.requests.flatMap((request) => request.body.messages).find((message) => message.role === 'tool');
    expect(String(memoryResult?.content)).toContain('read-only in this incognito session');
    expect(llm.requests[0]?.system).toContain('incognito session');
    // Nothing on disk for this session: no transcript, no event log, no memory file.
    const dir = server.services.projects.sessionsDir(project.id);
    const files = existsSync(dir) ? readdirSync(dir) : [];
    expect(files.filter((name) => name.startsWith(session.id))).toEqual([]);
    expect(existsSync(`${server.services.projects.dir(project.id)}/.moonpie/memory/pin.md`)).toBe(false);
    // Its model calls: accounting rows only.
    const rows = server.app.ctx.db.all<{ request_body: string | null; incognito: number }>("SELECT request_body, incognito FROM requests WHERE route = '/v1/chat/completions'");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.incognito === 1 && row.request_body === null)).toBe(true);

    // Ending the incognito session deletes the agent session.
    const ended = await server.call('/v1/incognito/end', { key, headers: { 'x-moonpie-incognito': incognitoSession }, body: {} });
    expect(ended.json.removed).toBeGreaterThanOrEqual(1);
    expect((await getSession(session.id)).status).toBe(404);
  });

  it('is deleted when unloaded and at server start', async () => {
    const created = await server.call(`/api/projects/${project.id}/sessions`, { key, body: { incognito: true } });
    expect(created.status, created.text).toBe(201);
    const first = created.json as AgentSession;
    expect(first.incognito).toBe(true);
    // A loaded one goes when it is unloaded.
    llm.responder = script([{ content: 'hi' }]);
    await server.call(`/api/sessions/${first.id}/messages`, { key, body: { text: 'hello' } });
    await settled(first.id);
    await server.services.sessions.unload(first.id);
    expect((await getSession(first.id)).status).toBe(404);
    // One that was never loaded goes at the next start.
    const second = (await server.call(`/api/projects/${project.id}/sessions`, { key, body: { incognito: true } })).json as AgentSession;
    await server.restart();
    expect((await getSession(second.id)).status).toBe(404);
  });

  it('cannot be an orchestrator', async () => {
    const refused = await server.call(`/api/projects/${project.id}/sessions`, { key, body: { incognito: true, type: 'orchestrator' } });
    expect(refused.status).toBe(400);
  });
});
