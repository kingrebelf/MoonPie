import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentSession, AgentSessionContext, Project } from '@moonpie/shared';
import { script, startAgentServer, startFakeLlm, waitFor, type AgentServer, type FakeLlm } from './helpers.js';

describe('GET /api/sessions/{id}/context (the context meter)', () => {
  let llm: FakeLlm;
  let server: AgentServer;
  let key: string;
  let other: string;
  let project: Project;

  const api = (path: string, options: Parameters<AgentServer['call']>[1] = {}) => server.call(path, { key, ...options });
  const context = async (id: string, as = key): Promise<AgentSessionContext> => {
    const response = await server.call(`/api/sessions/${id}/context`, { key: as });
    expect(response.status, response.text).toBe(200);
    return response.json as AgentSessionContext;
  };

  beforeAll(async () => {
    llm = await startFakeLlm();
    server = await startAgentServer({ llmUrl: llm.url, agents: { sessions: { idle_unload_s: 3600, context_windows: { 'test-model': 40_000 } } } });
    key = server.createKey({ name: 'meter' }).key;
    other = server.createKey({ name: 'stranger' }).key;
    project = (await api('/api/projects', { body: { name: 'Meter', template: 'blank' } })).json as Project;
    const patched = await api(`/api/projects/${project.id}`, {
      method: 'PATCH',
      body: { mcp_servers: [{ name: 'tracker', transport: 'http', url: 'https://tracker.example.com/mcp', headers: { Authorization: 'Bearer very-secret' }, enabled: false }] },
    });
    expect(patched.status, patched.text).toBe(200);
    const dir = server.services.projects.dir(project.id);
    writeFileSync(join(dir, 'MOONPIE.md'), 'Use tabs, never spaces.\n'.repeat(40));
    mkdirSync(join(dir, '.git', 'refs', 'heads', 'feat'), { recursive: true });
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/feat/meter\n');
    writeFileSync(join(dir, '.git', 'refs', 'heads', 'feat', 'meter'), `${'a1'.repeat(20)}\n`);
  });
  afterAll(async () => {
    await server.close();
    await llm.close();
  });

  it('reports the window and compaction point of an unloaded session, then the measured split once it ran', async () => {
    const session = (await api(`/api/projects/${project.id}/sessions`, { body: {} })).json as AgentSession;
    const cold = await context(session.id);
    expect(cold).toMatchObject({ session_id: session.id, loaded: false, used: null, limit: 40_000, compact_at: 30_000, measured: false, breakdown: [] });
    expect(cold.environment).toMatchObject({ project: { id: project.id, name: 'Meter' }, git: { branch: 'feat/meter', commit: 'a1'.repeat(20), remote: null }, permission_mode: 'ask' });
    // MCP servers: name, transport and switches only; never the URL or the headers.
    expect(cold.connectors).toEqual([{ name: 'tracker', transport: 'http', enabled: false, shared: false, state: 'disabled', tools: 0, error: null }]);
    expect(JSON.stringify(cold)).not.toMatch(/very-secret|tracker\.example/);

    llm.responder = script([{ content: 'Done.', usage: { prompt_tokens: 6000, completion_tokens: 25 } }]);
    await api(`/api/sessions/${session.id}/messages`, { body: { text: 'Say done' } });
    await waitFor(async () => ['finished', 'failed'].includes(((await api(`/api/sessions/${session.id}`)).json as AgentSession).state), 20_000, 'the run to end');

    const warm = await context(session.id);
    expect(warm.loaded).toBe(true);
    expect(warm.measured).toBe(true);
    expect(warm.used).toBe(6025);
    expect(warm.breakdown.reduce((n, part) => n + part.tokens, 0)).toBe(6025);
    expect(warm.breakdown.every((part) => part.estimated)).toBe(true);
    expect(warm.breakdown.find((part) => part.key === 'instructions')?.tokens).toBeGreaterThan(0);
    expect(warm.instruction_files).toEqual([expect.objectContaining({ path: 'MOONPIE.md', truncated: false })]);
    expect(warm.tools.some((tool) => tool.name === 'read' && tool.source === 'builtin' && tool.server === null)).toBe(true);
    expect(warm.environment.cwd).toBeTruthy();
  });

  it('is not shown to a key that cannot see the session', async () => {
    const session = (await api(`/api/projects/${project.id}/sessions`, { body: {} })).json as AgentSession;
    expect((await server.call(`/api/sessions/${session.id}/context`, { key: other })).status).toBe(404);
  });
});
