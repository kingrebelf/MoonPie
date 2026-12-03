import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentCheckpointList, AgentRevertReport, AgentSession, Project } from '@moonpie/shared';
import { projectPath } from '../../src/agents/checkpoints.js';
import { script, startAgentServer, startFakeLlm, waitFor, type AgentServer, type FakeLlm } from './helpers.js';

describe('undo for agent file edits (checkpoints API)', () => {
  let llm: FakeLlm;
  let server: AgentServer;
  let key: string;
  let other: string;
  let project: Project;

  const api = (path: string, options: Parameters<AgentServer['call']>[1] = {}) => server.call(path, { key, ...options });
  const file = (name: string) => join(server.home, 'projects', project.id, name);
  const settled = (id: string) =>
    waitFor(async () => {
      const session = (await api(`/api/sessions/${id}`)).json as AgentSession;
      return ['finished', 'failed', 'interrupted'].includes(session.state) ? session : null;
    }, 20_000, `session ${id} to settle`);
  const copies = (sessionId: string) => join(server.home, 'projects', project.id, '.moonpie', 'sessions', `${sessionId}.checkpoints`);

  beforeAll(async () => {
    llm = await startFakeLlm();
    server = await startAgentServer({ llmUrl: llm.url, slots: 4 });
    key = server.createKey({ name: 'owner' }).key;
    other = server.createKey({ name: 'other' }).key;
    project = (await api('/api/projects', { body: { name: 'Undo', template: 'blank' } })).json as Project;
  });
  afterAll(async () => {
    await server.close();
    await llm.close();
  });

  it('lists the turns of a session and reverts one; owners only', async () => {
    writeFileSync(file('keep.txt'), 'original\n');
    llm.responder = script([
      { toolCalls: [{ name: 'write', arguments: { path: 'keep.txt', content: 'changed by agent\n' } }] },
      { toolCalls: [{ name: 'write', arguments: { path: 'made.txt', content: 'new\n' } }] },
      { content: 'done' },
    ]);
    const session = (await api(`/api/projects/${project.id}/sessions`, { body: { permission_mode: 'auto' } })).json as AgentSession;
    expect((await api(`/api/sessions/${session.id}/messages`, { body: { text: 'change things' } })).status).toBe(202);
    await settled(session.id);
    expect(readFileSync(file('keep.txt'), 'utf8')).toBe('changed by agent\n');

    const list = (await api(`/api/sessions/${session.id}/checkpoints`)).json as AgentCheckpointList;
    expect(list.enabled).toBe(true);
    expect(list.turns).toHaveLength(1);
    const turn = list.turns[0]!;
    expect(turn).toMatchObject({ prompt: 'change things', reverted: false, pruned: false });
    expect(turn.files).toEqual([
      { path: 'keep.txt', created: false, revertible: true },
      { path: 'made.txt', created: true, revertible: true },
    ]);

    // Another key cannot see, let alone revert, this session.
    expect((await server.call(`/api/sessions/${session.id}/checkpoints`, { key: other })).status).toBe(404);
    expect((await server.call(`/api/sessions/${session.id}/checkpoints/revert`, { key: other, body: { turn_id: turn.id } })).status).toBe(404);
    // Validation.
    expect((await api(`/api/sessions/${session.id}/checkpoints/revert`, { body: {} })).status).toBe(400);
    expect((await api(`/api/sessions/${session.id}/checkpoints/revert`, { body: { turn_id: '../x' } })).status).toBe(400);
    expect((await api(`/api/sessions/${session.id}/checkpoints/revert`, { body: { turn_id: 'cp_zzzzzzzzzz' } })).status).toBe(404);

    // A change by someone else makes the revert refuse, with a reason.
    writeFileSync(file('made.txt'), 'edited by the user\n');
    const refused = (await api(`/api/sessions/${session.id}/checkpoints/revert`, { body: { turn_id: turn.id } })).json as AgentRevertReport;
    expect(refused).toMatchObject({ ok: false, refused: true, restored: [], conflicts: [{ path: 'made.txt', reason: 'changed' }] });
    expect(readFileSync(file('keep.txt'), 'utf8')).toBe('changed by agent\n');

    const partial = (await api(`/api/sessions/${session.id}/checkpoints/revert`, { body: { turn_id: turn.id, skip_conflicts: true } })).json as AgentRevertReport;
    expect(partial).toMatchObject({ refused: false, restored: ['keep.txt'], deleted: [] });
    expect(readFileSync(file('keep.txt'), 'utf8')).toBe('original\n');
    expect(readFileSync(file('made.txt'), 'utf8')).toBe('edited by the user\n');

    const again = await api(`/api/sessions/${session.id}/checkpoints/revert`, { body: { turn_id: turn.id } });
    expect(again.status).toBe(409);
    expect(((await api(`/api/sessions/${session.id}/checkpoints`)).json as AgentCheckpointList).turns[0]!.reverted).toBe(true);

    // The next run tells the model what went back.
    llm.responder = script([{ content: 'noted' }]);
    await api(`/api/sessions/${session.id}/messages`, { body: { text: 'carry on' } });
    await settled(session.id);
    const last = llm.requests[llm.requests.length - 1]!;
    expect(last.lastUser).toContain('reverted the file changes');
    expect(last.lastUser).toContain('carry on');

    // Deleting the session deletes its copies.
    expect(existsSync(copies(session.id))).toBe(true);
    expect((await api(`/api/sessions/${session.id}`, { method: 'DELETE' })).status).toBe(200);
    expect(existsSync(copies(session.id))).toBe(false);
  });

  it('reverts every turn at once with all: true', async () => {
    writeFileSync(file('multi.txt'), 'v0');
    // Steps count the assistant turns of the whole conversation, so one script covers both runs.
    llm.responder = script([
      { toolCalls: [{ name: 'write', arguments: { path: 'multi.txt', content: 'v1' } }] },
      { content: 'one' },
      { toolCalls: [{ name: 'edit', arguments: { path: 'multi.txt', old_string: 'v1', new_string: 'v2' } }] },
      { content: 'two' },
    ]);
    const session = (await api(`/api/projects/${project.id}/sessions`, { body: { permission_mode: 'auto' } })).json as AgentSession;
    await api(`/api/sessions/${session.id}/messages`, { body: { text: 'first' } });
    await settled(session.id);
    await api(`/api/sessions/${session.id}/messages`, { body: { text: 'second' } });
    await settled(session.id);
    expect(readFileSync(file('multi.txt'), 'utf8')).toBe('v2');

    const report = (await api(`/api/sessions/${session.id}/checkpoints/revert`, { body: { all: true } })).json as AgentRevertReport;
    expect(report).toMatchObject({ ok: true, restored: ['multi.txt'] });
    expect(report.turn_ids).toHaveLength(2);
    expect(readFileSync(file('multi.txt'), 'utf8')).toBe('v0');
    expect((await api(`/api/sessions/${session.id}/checkpoints/revert`, { body: { all: true } })).status).toBe(409);
  });

  it('an incognito session keeps nothing', async () => {
    const created = await api(`/api/projects/${project.id}/sessions`, { body: { incognito: true } });
    if (created.status !== 201) return; // incognito sessions may be off in this configuration
    const session = created.json as AgentSession;
    const list = (await api(`/api/sessions/${session.id}/checkpoints`)).json as AgentCheckpointList;
    expect(list).toEqual({ enabled: false, turns: [] });
    expect((await api(`/api/sessions/${session.id}/checkpoints/revert`, { body: { all: true } })).status).toBe(409);
  });

  it('shows paths relative to the project folder', () => {
    expect(projectPath('/p/proj', '/p/proj/a/b.txt')).toBe('a/b.txt');
    expect(projectPath('/p/proj', '/elsewhere/x')).toBe('/elsewhere/x');
  });
});
