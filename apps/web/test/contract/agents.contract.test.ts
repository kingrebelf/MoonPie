/** Every mock route of the agents area, checked against the real contract (`packages/shared/src/agents.ts`). */
import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import type { AgentSession, AgentSessionContext, AgentStreamEvent, Fleet, Project } from '@moonpie/shared';
import { conforms, harness } from './harness';
import type { Harness } from './harness';
import {
  AgentSessionSchema, AgentStreamEventSchema, AgentTranscriptSchema, AgentsInfoSchema, ErrorSchema, FileContentSchema, FileNodeFlatSchema, FileNodeSchema, FileWriteResultSchema, FleetResultSchema,
  FleetSchema, FleetStreamEventSchema, ProjectSchema, ProjectTemplateInfoSchema, SessionMessageResultSchema, StrictStreamEventSchema, StrictTranscriptSchema, UploadResultSchema,
} from './schemas/agents';
import type { HarnessEventType } from './schemas/agents';
import real from '../agents/fixtures/real-session.json';

const SEEDED_SESSIONS = ['ses_demofinished', 'ses_demorunning', 'ses_demopermission', 'ses_demoquestion', 'ses_demointerrupted', 'ses_demofailed', 'ses_demoidle', 'ses_demoarchived', 'ses_demoshared'];

/** Everything a session has published so far, snapshot first. */
async function replay(h: Harness, id: string): Promise<AgentStreamEvent[]> {
  const session = await h.json<AgentSession>(`/api/sessions/${id}`);
  const messages = await h.sse(`/api/sessions/${id}/events?after=0`, session.last_seq + 2);
  return messages.filter((m) => m.comment === null).map((m) => JSON.parse(m.data) as AgentStreamEvent);
}
const tick = (h: Harness, n: number): void => {
  for (let i = 0; i < n; i++) h.world.tick(1);
};

describe('agents contract: info, projects and files', () => {
  test('GET /api/agents/info', async () => {
    const h = harness();
    const info = conforms(AgentsInfoSchema, await h.json('/api/agents/info'), 'agents info');
    expect(info.templates.map((t) => t.id)).toEqual(['blank', 'node-script', 'python-script']);
    expect(info.running.server).toBeGreaterThan(0);
  });

  test('projects: list, templates, create, get, patch, trash, restore', async () => {
    const h = harness();
    const list = conforms(z.strictObject({ projects: z.array(ProjectSchema) }), await h.json('/api/projects'), 'project list');
    expect(list.projects.length).toBeGreaterThanOrEqual(6);
    expect(list.projects.every((p) => p.deleted_at === null)).toBe(true);
    expect(list.projects.some((p) => p.over_quota)).toBe(true);
    expect(list.projects.some((p) => p.mcp_servers.length > 0)).toBe(true);
    expect(new Set(list.projects.map((p) => p.origin.type))).toEqual(new Set(['empty', 'template', 'git']));
    const trash = conforms(z.strictObject({ projects: z.array(ProjectSchema) }), await h.json('/api/projects?trash=1'), 'trash list');
    expect(trash.projects.length).toBe(1);
    expect(trash.projects[0]?.deleted_at).not.toBeNull();
    conforms(z.strictObject({ templates: z.array(ProjectTemplateInfoSchema) }), await h.json('/api/projects/templates'), 'templates');

    const created = conforms(ProjectSchema, await h.json('/api/projects', { body: { name: 'contract', template: 'node-script' }, status: 201 }), 'created project');
    expect(created.origin).toEqual({ type: 'template', template: 'node-script' });
    expect(created.file_count).toBe(5);
    conforms(ProjectSchema, await h.json('/api/projects', { body: { name: 'cloned', git: { url: 'https://git.example.com/a/b.git' } }, status: 201 }), 'cloned project');
    conforms(ErrorSchema, await h.json('/api/projects', { body: { name: '' }, status: 400 }), 'invalid create');
    conforms(ErrorSchema, await h.json('/api/projects', { body: { name: 'x', template: 'nope' }, status: 400 }), 'unknown template');
    conforms(ProjectSchema, await h.json(`/api/projects/${created.id}`), 'project');
    const patched = conforms(ProjectSchema, await h.json(`/api/projects/${created.id}`, { method: 'PATCH', body: { name: 'renamed', network: 'none', shared_with: ['k7f3a9c2'], mcp_servers: [{ name: 'fs', transport: 'stdio', command: 'npx', env: { TOKEN: 'secret' } }] } }), 'patched project');
    expect(patched.name).toBe('renamed');
    expect(patched.mcp_servers[0]?.env).toEqual({ TOKEN: '***' });
    conforms(ErrorSchema, await h.json('/api/projects/prj_nope', { status: 404 }), 'missing project');

    expect(await h.json(`/api/projects/${created.id}`, { method: 'DELETE' })).toEqual({ deleted: true, purge_after_days: 7 });
    conforms(ErrorSchema, await h.json(`/api/projects/${created.id}`, { status: 404 }), 'trashed project');
    conforms(ProjectSchema, await h.json(`/api/projects/${created.id}?trash=1`), 'trashed project with ?trash=1');
    const restored = conforms(ProjectSchema, await h.json(`/api/projects/${created.id}/restore`, { method: 'POST' }), 'restored project');
    expect(restored.deleted_at).toBeNull();
  });

  test('files: tree, content, raw, write, delete, upload, archive', async () => {
    const h = harness();
    const root = conforms(FileNodeSchema, await h.json('/api/projects/prj_inventory/tree'), 'tree');
    const { children: _children, ...flat } = root;
    conforms(FileNodeFlatSchema, flat, 'tree root');
    expect(root.path).toBe('');
    const src = root.children?.find((n) => n.name === 'src');
    expect(src?.type).toBe('dir');
    expect(src?.children?.some((n) => n.path === 'src/server.ts')).toBe(true);
    // Default depth is 2: the third level is listed without children.
    expect(src?.children?.find((n) => n.name === 'routes')?.children).toBeUndefined();
    const deeper = conforms(FileNodeSchema, await h.json('/api/projects/prj_inventory/tree?path=src/routes&depth=1'), 'subtree');
    expect(deeper.children?.map((n) => n.path)).toContain('src/routes/items.ts');
    expect(conforms(FileNodeSchema, await h.json('/api/projects/prj_inventory/tree?depth=0'), 'depth 0').children).toBeUndefined();
    conforms(ErrorSchema, await h.json('/api/projects/prj_inventory/tree?path=nope', { status: 404 }), 'missing dir');

    const file = conforms(FileContentSchema, await h.json('/api/projects/prj_inventory/files/src/server.ts'), 'file');
    expect(file.language).toBe('ts');
    expect(file.content).toContain('buildServer');
    conforms(ErrorSchema, await h.json('/api/projects/prj_inventory/files/nope.txt', { status: 404 }), 'missing file');
    const raw = await h.call('GET', '/api/projects/prj_inventory/files/src/server.ts?raw=1');
    expect(raw.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(raw.headers.get('Content-Disposition')).toContain('server.ts');
    expect(await raw.text()).toBe(file.content);

    const made = conforms(FileWriteResultSchema, await h.json('/api/projects/prj_inventory/files/docs/new/note.md', { method: 'PUT', body: { content: '# hi\n' }, status: 201 }), 'file created');
    expect(made).toEqual({ path: 'docs/new/note.md', size: 5, created: true });
    expect(conforms(FileWriteResultSchema, await h.json('/api/projects/prj_inventory/files/docs/new/note.md', { method: 'PUT', body: { content: 'x' } }), 'file overwritten').created).toBe(false);
    conforms(ErrorSchema, await h.json('/api/projects/prj_inventory/files/docs/new/note.md', { method: 'PUT', body: { content: 5 }, status: 400 }), 'invalid write');
    conforms(ErrorSchema, await h.json('/api/projects/prj_inventory/files/docs', { method: 'DELETE', status: 409 }), 'non-empty directory');
    expect(await h.json('/api/projects/prj_inventory/files/docs/new/note.md', { method: 'DELETE' })).toEqual({ deleted: true });
    expect(await h.json('/api/projects/prj_inventory/files/docs?recursive=1', { method: 'DELETE' })).toEqual({ deleted: true });
    conforms(ErrorSchema, await h.json('/api/projects/prj_inventory/files/docs/api.md', { method: 'DELETE', status: 404 }), 'deleted file');

    conforms(UploadResultSchema, await h.json('/api/projects/prj_inventory/upload?path=incoming', { method: 'POST' }), 'upload');
    const archive = await h.call('GET', '/api/projects/prj_inventory/archive');
    expect(archive.status).toBe(200);
    expect(archive.headers.get('Content-Type')).toBe('application/zip');
    expect(new Uint8Array(await archive.arrayBuffer()).slice(0, 2)).toEqual(new Uint8Array([0x50, 0x4b]));
  });
});

describe('agents contract: sessions', () => {
  test('lists, rows and transcripts of every seeded state', async () => {
    const h = harness();
    const all = conforms(z.strictObject({ sessions: z.array(AgentSessionSchema) }), await h.json('/api/sessions'), 'session list');
    const states = new Set(all.sessions.map((s) => s.state));
    for (const state of ['idle', 'running', 'awaiting_permission', 'awaiting_input', 'interrupted', 'finished', 'failed'] as const) expect(states, state).toContain(state);
    conforms(z.strictObject({ sessions: z.array(AgentSessionSchema) }), await h.json('/api/projects/prj_inventory/sessions'), 'project sessions');
    const archived = conforms(z.strictObject({ sessions: z.array(AgentSessionSchema) }), await h.json('/api/sessions?archived=1'), 'archived');
    expect(archived.sessions.map((s) => s.id)).toEqual(['ses_demoarchived']);
    const fleetOnly = conforms(z.strictObject({ sessions: z.array(AgentSessionSchema) }), await h.json('/api/sessions?fleet_id=flt_demorunning&project_id=prj_inventory'), 'fleet sessions');
    expect(fleetOnly.sessions.length).toBe(8);
    conforms(ErrorSchema, await h.json('/api/sessions?project_id=prj_nope', { status: 404 }), 'sessions of a missing project');
    for (const id of SEEDED_SESSIONS) {
      conforms(AgentSessionSchema, await h.json(`/api/sessions/${id}`), id);
      const transcript = await h.json(`/api/sessions/${id}/transcript`);
      conforms(AgentTranscriptSchema, transcript, `${id} transcript`);
      conforms(StrictTranscriptSchema, transcript, `${id} transcript messages`);
    }
    conforms(ErrorSchema, await h.json('/api/sessions/ses_nope', { status: 404 }), 'missing session');
    conforms(ErrorSchema, await h.json('/api/sessions/ses_nope/transcript', { status: 404 }), 'missing transcript');
  });

  test('the context meter of a session (GET /api/sessions/{id}/context)', async () => {
    const h = harness();
    const ctx = (await h.json('/api/sessions/ses_demofailed/context')) as AgentSessionContext;
    expect(Object.keys(ctx).sort()).toEqual(['breakdown', 'compact_at', 'connectors', 'environment', 'instruction_files', 'limit', 'loaded', 'measured', 'memory', 'model', 'session_id', 'skills', 'tools', 'used'].sort());
    expect(ctx.breakdown.reduce((n, p) => n + p.tokens, 0)).toBe(ctx.used);
    expect(ctx.compact_at).toBeLessThan(ctx.limit);
    expect(ctx.environment.git?.branch).toBe('main');
    // Connector rows never carry the server's command, URL, env or headers.
    expect(ctx.connectors.map((c) => Object.keys(c).sort())).toEqual(ctx.connectors.map(() => ['enabled', 'error', 'name', 'shared', 'state', 'tools', 'transport']));
    conforms(ErrorSchema, await h.json('/api/sessions/ses_nope/context', { status: 404 }), 'missing session context');
  });

  test('every event of every seeded session is a real envelope around a real harness event', async () => {
    const h = harness();
    tick(h, 40);
    const seen = new Set<string>();
    for (const id of SEEDED_SESSIONS) {
      const events = await replay(h, id);
      expect(events[0]?.kind).toBe('session');
      expect(events[0] && 'snapshot' in events[0] && events[0].snapshot).toBe(true);
      let last = 0;
      events.forEach((ev, i) => {
        conforms(AgentStreamEventSchema, ev, `${id} event ${i}`);
        conforms(StrictStreamEventSchema, ev, `${id} event ${i} (${ev.kind === 'agent' ? ev.event.type : ev.kind})`);
        if (i > 0) {
          expect(ev.seq).toBeGreaterThan(last);
          last = ev.seq;
        }
        if (ev.kind === 'agent') seen.add(ev.event.type);
        else if (ev.kind === 'session' && i > 0) expect(ev.session.last_seq).toBe(ev.seq);
      });
    }
    const expected: HarnessEventType[] = [
      'status_changed', 'user_message', 'turn_started', 'text_delta', 'thinking_delta', 'message_done', 'tool_call_started', 'tool_call_progress', 'tool_call_finished', 'permission_requested',
      'permission_resolved', 'ask_user', 'todo_updated', 'usage', 'queue_position', 'llm_retry', 'subagent_started', 'subagent_finished', 'session_title', 'error',
    ];
    for (const type of expected) expect(seen, type).toContain(type);
  });

  test('the SSE framing: event name, id on everything but the snapshot, ?after= replay', async () => {
    const h = harness();
    const session = await h.json<AgentSession>('/api/sessions/ses_demofinished');
    const messages = (await h.sse(`/api/sessions/ses_demofinished/events?after=${session.last_seq - 3}`, 5)).filter((m) => m.comment === null);
    expect(messages.map((m) => m.event)).toEqual(['session', 'agent', 'run', 'session']);
    expect(messages[0]?.id).toBeNull();
    expect(messages.slice(1).map((m) => Number(m.id))).toEqual([session.last_seq - 2, session.last_seq - 1, session.last_seq]);
    const res = await h.call('GET', '/api/sessions/ses_demofinished/events', undefined, { 'last-event-id': String(session.last_seq - 1) });
    expect(res.headers.get('Content-Type')).toContain('text/event-stream');
    await res.body?.cancel();
    conforms(ErrorSchema, await h.json('/api/sessions/ses_nope/events', { status: 404 }), 'missing stream');
  });

  test('create, message, interrupt, permission, question, patch, delete', async () => {
    const h = harness();
    const idle = conforms(AgentSessionSchema, await h.json('/api/projects/prj_scratch/sessions', { body: {}, status: 201 }), 'idle session');
    expect(idle.state).toBe('idle');
    expect(idle.permission_mode).toBe('ask');
    const started = conforms(AgentSessionSchema, await h.json('/api/projects/prj_scratch/sessions', { body: { prompt: 'Tidy the notes.', permission_mode: 'auto', title: 'Tidy' }, status: 201 }), 'started session');
    expect(started.state).toBe('running');
    conforms(ErrorSchema, await h.json('/api/projects/prj_scratch/sessions', { body: { permission_mode: 'bypass' }, status: 403 }), 'mode above the cap');
    conforms(ErrorSchema, await h.json('/api/projects/prj_scratch/sessions', { body: { max_turns: 0 }, status: 400 }), 'invalid session');
    conforms(ErrorSchema, await h.json('/api/projects/prj_nope/sessions', { body: {}, status: 404 }), 'session in a missing project');

    const first = conforms(SessionMessageResultSchema, await h.json(`/api/sessions/${idle.id}/messages`, { body: { text: 'Hello.' }, status: 202 }), 'message to an idle session');
    expect(first.delivery).toBe('started');
    const second = conforms(SessionMessageResultSchema, await h.json(`/api/sessions/${idle.id}/messages`, { body: { text: 'Also this.' }, status: 202 }), 'message to a busy session');
    expect(second.delivery).toBe('steered');
    conforms(ErrorSchema, await h.json(`/api/sessions/${idle.id}/messages`, { body: { text: '' }, status: 400 }), 'empty message');
    const stopped = conforms(z.strictObject({ interrupted: z.boolean(), session: AgentSessionSchema }), await h.json(`/api/sessions/${idle.id}/interrupt`, { method: 'POST' }), 'interrupt');
    expect(stopped.interrupted).toBe(true);
    expect(stopped.session.state).toBe('interrupted');
    expect(conforms(z.strictObject({ interrupted: z.boolean(), session: AgentSessionSchema }), await h.json(`/api/sessions/${idle.id}/interrupt`, { method: 'POST' }), 'second interrupt').interrupted).toBe(false);

    const waiting = await h.json<AgentSession>('/api/sessions/ses_demopermission');
    const req = waiting.pending_permissions[0]?.id ?? '';
    conforms(ErrorSchema, await h.json(`/api/sessions/${waiting.id}/permissions/perm_nope`, { body: { decision: 'allow_once' }, status: 404 }), 'unknown permission');
    conforms(ErrorSchema, await h.json(`/api/sessions/${waiting.id}/permissions/${req}`, { body: { decision: 'maybe' }, status: 400 }), 'invalid decision');
    expect(await h.json(`/api/sessions/${waiting.id}/permissions/${req}`, { body: { decision: 'allow_always', scope: 'session' } })).toEqual({ resolved: true });
    const asking = await h.json<AgentSession>('/api/sessions/ses_demoquestion');
    const question = asking.pending_questions[0]?.id ?? '';
    conforms(ErrorSchema, await h.json(`/api/sessions/${asking.id}/questions/ask_nope`, { body: { answer: 'x' }, status: 404 }), 'unknown question');
    expect(await h.json(`/api/sessions/${asking.id}/questions/${question}`, { body: { answer: ['Parquet'] } })).toEqual({ resolved: true });

    const patched = conforms(AgentSessionSchema, await h.json(`/api/sessions/${idle.id}`, { method: 'PATCH', body: { title: 'Renamed', archived: true, permission_mode: 'auto' } }), 'patched session');
    expect([patched.title, patched.archived, patched.permission_mode]).toEqual(['Renamed', true, 'auto']);
    conforms(ErrorSchema, await h.json(`/api/sessions/${idle.id}`, { method: 'PATCH', body: { permission_mode: 'bypass' }, status: 403 }), 'patch above the cap');
    expect(await h.json(`/api/sessions/${idle.id}`, { method: 'DELETE' })).toEqual({ deleted: true });
    conforms(ErrorSchema, await h.json(`/api/sessions/${idle.id}`, { status: 404 }), 'deleted session');
  });

  test('the real capture matches the same schemas', () => {
    const events = [...real.first, ...real.second];
    expect(events.length).toBeGreaterThan(150);
    events.forEach((ev, i) => {
      conforms(AgentStreamEventSchema, ev, `real event ${i}`);
      conforms(StrictStreamEventSchema, ev, `real event ${i}`);
    });
    conforms(AgentTranscriptSchema, real.transcript, 'real transcript');
    conforms(StrictTranscriptSchema, real.transcript, 'real transcript messages');
  });
});

describe('agents contract: fleets', () => {
  test('list, get, create (three task forms), cancel, retry, results, delete, events', async () => {
    const h = harness();
    const list = conforms(z.strictObject({ fleets: z.array(FleetSchema) }), await h.json('/api/fleets'), 'fleet list');
    expect(list.fleets.map((f) => f.state).sort()).toEqual(['cancelled', 'done', 'running']);
    const running = conforms(FleetSchema, await h.json('/api/fleets/flt_demorunning'), 'fleet');
    expect(running.tasks).toHaveLength(12);
    expect(conforms(FleetSchema, await h.json('/api/fleets/flt_demodone'), 'done fleet').project_id).toBeNull();
    conforms(ErrorSchema, await h.json('/api/fleets/flt_nope', { status: 404 }), 'missing fleet');

    const byPrompts = conforms(FleetSchema, await h.json('/api/fleets', { body: { project_id: 'prj_scratch', prompts: ['a', 'b', 'c'], concurrency: 2, permission_mode: 'auto' }, status: 201 }), 'fleet from prompts');
    expect(byPrompts.counts).toMatchObject({ running: 2, queued: 1 });
    const byTasks = conforms(FleetSchema, await h.json('/api/fleets', { body: { name: 'Named', project_per_task: { template: 'blank', name_prefix: 'box' }, tasks: [{ prompt: 'one', label: 'First' }, { prompt: 'two' }], concurrency: 1 }, status: 201 }), 'fleet from tasks');
    expect(byTasks.project_id).toBeNull();
    expect(byTasks.tasks.map((t) => t.label)).toEqual(['First', 'two']);
    const byTemplate = conforms(FleetSchema, await h.json('/api/fleets', { body: { project_id: 'prj_scratch', template: 'Review {{file}} for {{input}}', inputs: [{ file: 'a.ts' }, 'typos'], permission_mode: 'auto' }, status: 201 }), 'fleet from a template');
    expect(byTemplate.tasks.map((t) => t.prompt)).toEqual(['Review a.ts for {{input}}', 'Review {{file}} for typos']);
    conforms(ErrorSchema, await h.json('/api/fleets', { body: { prompts: ['x'] }, status: 400 }), 'fleet without a project');
    conforms(ErrorSchema, await h.json('/api/fleets', { body: { project_id: 'prj_nope', prompts: ['x'] }, status: 404 }), 'fleet in a missing project');
    conforms(ErrorSchema, await h.json('/api/fleets', { body: { project_id: 'prj_scratch', prompts: ['x'], permission_mode: 'bypass' }, status: 403 }), 'fleet above the cap');

    const stream = (await h.sse(`/api/fleets/${byPrompts.id}/events`, 2)).filter((m) => m.comment === null);
    expect(stream[0]?.event).toBe('fleet');
    conforms(FleetStreamEventSchema, JSON.parse(stream[0]?.data ?? '{}'), 'fleet stream event');

    conforms(ErrorSchema, await h.json(`/api/fleets/${byPrompts.id}`, { method: 'DELETE', status: 409 }), 'delete a running fleet');
    const cancelled = conforms(FleetSchema, await h.json(`/api/fleets/${byPrompts.id}/cancel`, { method: 'POST' }), 'cancelled fleet');
    expect(cancelled.state).toBe('cancelled');
    expect(cancelled.counts.cancelled).toBe(3);
    // A finished fleet's stream sends the fleet once and ends.
    const ended = await h.sse(`/api/fleets/${byPrompts.id}/events`, 10);
    expect(ended.filter((m) => m.comment === null)).toHaveLength(1);
    const results = conforms(z.strictObject({ fleet_id: z.string(), state: z.enum(['running', 'done', 'cancelled']), results: z.array(FleetResultSchema) }), await h.json(`/api/fleets/${byPrompts.id}/results`), 'results');
    expect(results.results).toHaveLength(3);
    const jsonl = await h.call('GET', '/api/fleets/flt_demodone/results?format=jsonl&download=1');
    expect(jsonl.headers.get('Content-Type')).toContain('application/x-ndjson');
    expect(jsonl.headers.get('Content-Disposition')).toContain('flt_demodone-results.jsonl');
    const lines = (await jsonl.text()).trim().split('\n');
    expect(lines).toHaveLength(4);
    lines.forEach((line, i) => conforms(FleetResultSchema, JSON.parse(line), `result line ${i}`));

    const retried = conforms(FleetSchema, await h.json(`/api/fleets/${byPrompts.id}/retry`, { method: 'POST' }), 'retried fleet');
    expect(retried.state).toBe('running');
    await h.json(`/api/fleets/${byTemplate.id}/cancel`, { method: 'POST' });
    expect(await h.json(`/api/fleets/${byTemplate.id}`, { method: 'DELETE' })).toEqual({ deleted: true });
    conforms(ErrorSchema, await h.json(`/api/fleets/${byTemplate.id}`, { status: 404 }), 'deleted fleet');
    for (const path of ['/cancel', '/retry']) conforms(ErrorSchema, await h.json(`/api/fleets/flt_nope${path}`, { method: 'POST', status: 404 }), `missing fleet ${path}`);
    for (const path of ['/results', '/events']) conforms(ErrorSchema, await h.json(`/api/fleets/flt_nope${path}`, { status: 404 }), `missing fleet ${path}`);
  });

  test('a fleet in flight keeps matching the contract while it runs', async () => {
    const h = harness();
    for (let i = 0; i < 12; i++) {
      tick(h, 10);
      conforms(FleetSchema, await h.json<Fleet>('/api/fleets/flt_demorunning'), `fleet after ${(i + 1) * 10} s`);
    }
    const projects = await h.json<{ projects: Project[] }>('/api/projects');
    projects.projects.forEach((p) => conforms(ProjectSchema, p, p.id));
  });
});

describe('agents contract: roles', () => {
  test('a viewer gets 403 scope_denied on every route, reads included', async () => {
    const h = harness({ role: 'viewer' });
    const routes: [string, string, 'projects' | 'agents'][] = [
      ['GET', '/api/agents/info', 'agents'], ['GET', '/api/projects', 'projects'], ['GET', '/api/projects/templates', 'projects'], ['POST', '/api/projects', 'projects'], ['GET', '/api/projects/prj_inventory', 'projects'],
      ['PATCH', '/api/projects/prj_inventory', 'projects'], ['DELETE', '/api/projects/prj_inventory', 'projects'], ['POST', '/api/projects/prj_inventory/restore', 'projects'], ['GET', '/api/projects/prj_inventory/tree', 'projects'],
      ['GET', '/api/projects/prj_inventory/files/README.md', 'projects'], ['PUT', '/api/projects/prj_inventory/files/README.md', 'projects'], ['DELETE', '/api/projects/prj_inventory/files/README.md', 'projects'],
      ['POST', '/api/projects/prj_inventory/upload', 'projects'], ['GET', '/api/projects/prj_inventory/archive', 'projects'], ['GET', '/api/projects/prj_inventory/sessions', 'agents'], ['POST', '/api/projects/prj_inventory/sessions', 'agents'],
      ['GET', '/api/sessions', 'agents'], ['GET', '/api/sessions/ses_demofinished', 'agents'], ['PATCH', '/api/sessions/ses_demofinished', 'agents'], ['DELETE', '/api/sessions/ses_demofinished', 'agents'],
      ['POST', '/api/sessions/ses_demofinished/messages', 'agents'], ['POST', '/api/sessions/ses_demofinished/interrupt', 'agents'], ['POST', '/api/sessions/ses_demofinished/permissions/x', 'agents'],
      ['POST', '/api/sessions/ses_demofinished/questions/x', 'agents'], ['GET', '/api/sessions/ses_demofinished/transcript', 'agents'], ['GET', '/api/sessions/ses_demofinished/events', 'agents'], ['GET', '/api/fleets', 'agents'],
      ['POST', '/api/fleets', 'agents'], ['GET', '/api/fleets/flt_demorunning', 'agents'], ['DELETE', '/api/fleets/flt_demorunning', 'agents'], ['POST', '/api/fleets/flt_demorunning/cancel', 'agents'],
      ['POST', '/api/fleets/flt_demorunning/retry', 'agents'], ['GET', '/api/fleets/flt_demorunning/results', 'agents'], ['GET', '/api/fleets/flt_demorunning/events', 'agents'],
    ];
    for (const [method, path, scope] of routes) {
      const res = await h.call(method, path, method === 'GET' || method === 'DELETE' ? undefined : {});
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(conforms(ErrorSchema, await res.json(), `${method} ${path}`).error).toEqual({ code: 'scope_denied', message: `your role does not have the ${scope} scope` });
    }
  });

  test('an operator may not control a session of another owner; the owner role may', async () => {
    const operator = harness({ role: 'operator' });
    const shared = conforms(AgentSessionSchema, await operator.json('/api/sessions/ses_demoshared'), 'shared session');
    expect(shared.owner).toBe('key:k7f3a9c2');
    for (const [method, path] of [['POST', '/messages'], ['POST', '/interrupt'], ['POST', `/permissions/${shared.pending_permissions[0]?.id}`], ['PATCH', ''], ['DELETE', '']] as const) {
      const res = await operator.call(method, `/api/sessions/ses_demoshared${path}`, { text: 'hi', decision: 'allow_once' });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(conforms(ErrorSchema, await res.json(), path).error.code).toBe('forbidden');
    }
    conforms(AgentTranscriptSchema, await operator.json('/api/sessions/ses_demoshared/transcript'), 'shared transcript');
    const owner = harness();
    const again = await owner.json<AgentSession>('/api/sessions/ses_demoshared');
    expect(await owner.json(`/api/sessions/ses_demoshared/permissions/${again.pending_permissions[0]?.id}`, { body: { decision: 'deny', feedback: 'not now' } })).toEqual({ resolved: true });
  });

  test('the empty flag seeds nothing, but info and templates still answer', async () => {
    const h = harness({ empty: true });
    expect(await h.json('/api/projects')).toEqual({ projects: [] });
    expect(await h.json('/api/projects?trash=1')).toEqual({ projects: [] });
    expect(await h.json('/api/sessions')).toEqual({ sessions: [] });
    expect(await h.json('/api/fleets')).toEqual({ fleets: [] });
    expect(conforms(AgentsInfoSchema, await h.json('/api/agents/info'), 'info').running).toEqual({ mine: 0, server: 0 });
    expect(conforms(z.strictObject({ templates: z.array(ProjectTemplateInfoSchema) }), await h.json('/api/projects/templates'), 'templates').templates).toHaveLength(3);
  });
});
