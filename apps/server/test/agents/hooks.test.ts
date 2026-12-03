import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentSession, Project, ProjectHooks } from '@moonpie/shared';
import { ProjectHooksStore } from '../../src/agents/project-hooks.js';
import { script, startAgentServer, startFakeLlm, waitFor, type AgentServer, type FakeLlm } from './helpers.js';

describe('project hooks', () => {
  let llm: FakeLlm;
  let server: AgentServer;
  let alice: string;
  let bob: string;
  let admin: string;
  let project: Project;

  beforeAll(async () => {
    llm = await startFakeLlm();
    server = await startAgentServer({ llmUrl: llm.url });
    alice = server.createKey({ name: 'alice' }).key;
    bob = server.createKey({ name: 'bob' }).key;
    admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
    project = (await server.call('/api/projects', { key: alice, body: { name: 'Hooks', template: 'blank' } })).json as Project;
  });
  afterAll(async () => {
    await server.close();
    await llm.close();
  });

  const hooksUrl = () => `/api/projects/${project.id}/hooks`;

  it('starts empty, and only people who may manage the project change the hooks', async () => {
    const empty = await server.call(hooksUrl(), { key: alice });
    expect(empty.status, empty.text).toBe(200);
    expect(empty.json).toMatchObject({ project_id: project.id, hooks: [], updated_at: null });

    const body = { hooks: [{ name: 'Tests', event: 'run_end', command: 'true' }] };
    expect((await server.call(hooksUrl(), { key: bob })).status).toBe(404);
    expect((await server.call(hooksUrl(), { key: bob, method: 'PUT', body })).status).toBe(404);

    const saved = await server.call(hooksUrl(), { key: alice, method: 'PUT', body });
    expect(saved.status, saved.text).toBe(200);
    expect((saved.json as ProjectHooks).hooks).toEqual(body.hooks);
    expect((saved.json as ProjectHooks).updated_at).toBeGreaterThan(0);

    const byAdmin = await server.call(hooksUrl(), { key: admin });
    expect((byAdmin.json as ProjectHooks).hooks).toHaveLength(1);
  });

  it('validates the hooks', async () => {
    for (const hooks of [[{ event: 'nope', command: 'x' }], [{ event: 'run_end', command: '' }], [{ event: 'run_end', command: 'x', timeoutSec: 9999 }], 'x']) {
      const res = await server.call(hooksUrl(), { key: alice, method: 'PUT', body: { hooks } });
      expect(res.status, JSON.stringify(hooks)).toBe(400);
    }
  });

  it('keeps the hooks outside the project directory, where agents and clones cannot change them', async () => {
    const file = join(server.home, 'agents', 'project-hooks', `${project.id}.json`);
    expect(existsSync(file)).toBe(true);
    expect(existsSync(join(server.home, 'projects', project.id, '.moonpie', 'hooks.json'))).toBe(false);
    const store = new ProjectHooksStore(server.home);
    expect(store.forRun(project.id)).toHaveLength(1);
    expect(() => store.get('../../etc')).toThrow();
    // An empty list removes the file.
    await server.call(hooksUrl(), { key: alice, method: 'PUT', body: { hooks: [] } });
    expect(existsSync(file)).toBe(false);
  });

  it('runs the hooks in the session sandbox when commands are available', async () => {
    const execAvailable = server.services.sandbox().info.exec_available;
    await server.call(hooksUrl(), {
      key: alice,
      method: 'PUT',
      body: {
        hooks: [
          { name: 'Context', event: 'session_start', command: 'echo HOOK-CONTEXT-42' },
          { name: 'Marker', event: 'run_end', command: 'echo done > hook-ran.txt', feedback: 'never' },
          { name: 'Off', event: 'session_start', command: 'echo SHOULD-NOT-APPEAR', enabled: false },
        ],
      },
    });
    llm.responder = script([{ content: 'All done.' }]);
    const session = (await server.call(`/api/projects/${project.id}/sessions`, { key: alice, body: { permission_mode: 'auto' } })).json as AgentSession;
    await server.call(`/api/sessions/${session.id}/messages`, { key: alice, body: { text: 'hi' } });
    await waitFor(async () => {
      const s = (await server.call(`/api/sessions/${session.id}`, { key: alice })).json as AgentSession;
      return ['finished', 'failed', 'interrupted'].includes(s.state) ? s : null;
    }, 20_000);
    const agentTurn = llm.requests.filter((r) => Array.isArray(r.body.tools)).at(-1)!;
    expect(agentTurn.system).not.toContain('SHOULD-NOT-APPEAR');
    const marker = join(server.home, 'projects', project.id, 'hook-ran.txt');
    if (execAvailable) {
      expect(agentTurn.system).toContain('HOOK-CONTEXT-42');
      expect(readFileSync(marker, 'utf8').trim()).toBe('done');
    } else {
      // No command execution on this server: the bash tool is off, so hooks are skipped too.
      expect(agentTurn.system).not.toContain('HOOK-CONTEXT-42');
      expect(existsSync(marker)).toBe(false);
    }
  });
});
