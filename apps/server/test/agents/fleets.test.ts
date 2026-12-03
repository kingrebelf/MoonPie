import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentSession, AgentTranscript, Fleet, FleetResult, Project } from '@moonpie/shared';
import { isAgentTurn, sleep, startAgentServer, startFakeLlm, stepOf, waitFor, type AgentServer, type FakeLlm, type RecordedRequest, type ScriptedResponse } from './helpers.js';

/** The first user message of a request: the task prompt. */
function taskOf(request: RecordedRequest): string {
  return String(request.body.messages.find((message) => message.role === 'user')?.content ?? '');
}

/** Each task writes `result.txt` with its own number, then answers. */
function writer(options: { delayMs?: number; fail?: (prompt: string) => boolean } = {}): (request: RecordedRequest) => ScriptedResponse {
  return (request) => {
    if (!isAgentTurn(request)) return { content: 'title' };
    const prompt = taskOf(request);
    const number = /task (\d+)/i.exec(prompt)?.[1] ?? '?';
    if (options.fail?.(prompt)) return { status: 400, delayMs: 20 };
    if (stepOf(request) === 0) return { delayMs: options.delayMs ?? 0, toolCalls: [{ name: 'write', arguments: { path: 'result.txt', content: `result of task ${number}` } }] };
    return { content: `Task ${number} is done.`, usage: { prompt_tokens: 50, completion_tokens: 10 } };
  };
}

describe('fleets', () => {
  let llm: FakeLlm;
  let server: AgentServer;
  let key: string;
  let keyId: string;

  const api = (path: string, options: Parameters<AgentServer['call']>[1] = {}) => server.call(path, { key, ...options });
  const getFleet = async (id: string): Promise<Fleet> => (await api(`/api/fleets/${id}`)).json as Fleet;
  const finished = (id: string, timeout = 30_000) =>
    waitFor(async () => {
      const fleet = await getFleet(id);
      return fleet.state !== 'running' ? fleet : null;
    }, timeout, `fleet ${id} to finish`);

  beforeAll(async () => {
    llm = await startFakeLlm();
    server = await startAgentServer({
      llmUrl: llm.url,
      slots: 16,
      agents: { sessions: { max_concurrent: 8, max_concurrent_per_key: 4 }, fleets: { max_tasks: 12, max_concurrency: 4 }, projects: { max_per_key: 40 } },
    });
    const created = server.createKey({ name: 'fleet-owner', priority: 'interactive' });
    key = created.key;
    keyId = created.api_key.id;
  });
  afterAll(async () => {
    await server.close();
    await llm.close();
  });

  it('validates the request', async () => {
    const project = (await api('/api/projects', { body: { name: 'validate' } })).json as Project;
    for (const body of [
      { prompts: ['a'] },
      { project_id: project.id, project_per_task: {}, prompts: ['a'] },
      { project_id: project.id },
      { project_id: project.id, prompts: ['a'], tasks: [{ prompt: 'b' }] },
      { project_id: project.id, template: 'do {{input}}' },
      { project_id: project.id, prompts: Array.from({ length: 13 }, (_, index) => `task ${index}`) },
      { project_id: project.id, prompts: ['a'], permission_mode: 'bypass' },
      { project_id: 'prj_doesnotexist0000', prompts: ['a'] },
      { project_id: project.id, prompts: ['a'], model: 'nope' },
    ]) {
      const response = await api('/api/fleets', { body });
      expect([400, 403, 404], JSON.stringify(body)).toContain(response.status);
    }
    expect((await api('/api/fleets')).json.fleets).toHaveLength(0);
  });

  it('runs 6 tasks, 3 at a time, each in a fresh project from a template', async () => {
    llm.responder = writer({ delayMs: 250 });
    llm.maxActive = 0;
    const response = await api('/api/fleets', {
      body: {
        name: 'Six writers',
        concurrency: 3,
        permission_mode: 'auto',
        project_per_task: { template: 'python-script', name_prefix: 'writer' },
        tasks: Array.from({ length: 6 }, (_, index) => ({ prompt: `This is task ${index + 1}: write result.txt`, label: `Writer ${index + 1}` })),
      },
    });
    expect(response.status, response.text).toBe(201);
    const created = response.json as Fleet;
    expect(created).toMatchObject({ name: 'Six writers', concurrency: 3, state: 'running', project_id: null, permission_mode: 'auto', model: 'test-model', owner: `key:${keyId}` });
    expect(created.tasks).toHaveLength(6);
    expect(created.tasks.every((task) => task.state === 'queued' || task.state === 'running')).toBe(true);

    let maxRunning = 0;
    let sawQueued = false;
    const done = await waitFor(async () => {
      const fleet = await getFleet(created.id);
      maxRunning = Math.max(maxRunning, fleet.counts.running + fleet.counts.awaiting_permission);
      if (fleet.counts.queued > 0 && fleet.counts.running > 0) sawQueued = true;
      return fleet.state !== 'running' ? fleet : null;
    }, 40_000, 'the fleet to finish');

    expect(done.state).toBe('done');
    expect(done.counts).toEqual({ queued: 0, running: 0, finished: 6, failed: 0, awaiting_permission: 0, cancelled: 0, interrupted: 0 });
    expect(maxRunning).toBeLessThanOrEqual(3);
    expect(maxRunning).toBeGreaterThanOrEqual(2);
    expect(sawQueued).toBe(true);
    expect(llm.maxActive).toBeLessThanOrEqual(3);
    expect(done.finished_at).toBeGreaterThan(done.created_at);
    expect(done.sessions).toHaveLength(6);
    expect(done.totals.total_tokens).toBeGreaterThan(0);
    expect(done.totals.tool_calls).toBe(6);

    // Six different projects, each made from the template, each with its own result.
    const projectIds = new Set(done.tasks.map((task) => task.project_id));
    expect(projectIds.size).toBe(6);
    for (const task of done.tasks) {
      const dir = join(server.home, 'projects', task.project_id as string);
      expect(readFileSync(join(dir, 'result.txt'), 'utf8')).toBe(`result of task ${task.index + 1}`);
      expect(existsSync(join(dir, 'main.py'))).toBe(true);
      expect(task).toMatchObject({ state: 'done', attempts: 1, error: null, label: `Writer ${task.index + 1}`, result_preview: `Task ${task.index + 1} is done.` });
      expect(task.usage.total_tokens).toBeGreaterThan(0);
    }
    const projects = (await api('/api/projects')).json.projects as Project[];
    expect(projects.filter((project) => project.name.startsWith('writer #')).length).toBe(6);

    // Every task is an ordinary session.
    const sessions = (await api(`/api/sessions?fleet_id=${created.id}`)).json.sessions as AgentSession[];
    expect(sessions).toHaveLength(6);
    expect(sessions.every((session) => session.fleet_id === created.id && session.state === 'finished' && !session.loaded)).toBe(true);
    const transcript = (await api(`/api/sessions/${done.tasks[2]?.session_id}/transcript`)).json as AgentTranscript;
    expect(transcript.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);

    // Results, as JSON and as a JSONL download.
    const results = (await api(`/api/fleets/${created.id}/results`)).json as { state: string; results: FleetResult[] };
    expect(results.state).toBe('done');
    expect(results.results.map((result) => result.text)).toEqual([1, 2, 3, 4, 5, 6].map((n) => `Task ${n} is done.`));
    expect(results.results.every((result) => (result.duration_ms ?? 0) > 0)).toBe(true);
    const jsonl = await api(`/api/fleets/${created.id}/results?format=jsonl&download=1`);
    expect(jsonl.headers['content-disposition']).toContain('attachment');
    expect(jsonl.text.trim().split('\n').map((line) => (JSON.parse(line) as FleetResult).index)).toEqual([0, 1, 2, 3, 4, 5]);

    // Nobody answers questions in a fleet: the agents are not given the tool that asks them.
    const offered = (llm.requests.at(-1)?.body.tools ?? []).map((tool) => tool.function.name);
    expect(offered).toContain('write');
    expect(offered).not.toContain('ask_user');
    expect(offered).not.toContain('computer');

    // Fleet model calls are queued at the batch class and accounted to the key.
    const rows = server.app.ctx.db.all<{ class: string; n: number }>('SELECT class, COUNT(*) AS n FROM requests WHERE key_id = ? GROUP BY class', keyId);
    expect(rows).toEqual([{ class: 'batch', n: 12 }]);
  }, 60_000);

  it('fills a prompt template with inputs and runs them in one shared project', async () => {
    llm.responder = (request) => (isAgentTurn(request) ? { content: `echo: ${taskOf(request)}` } : { content: 'title' });
    const project = (await api('/api/projects', { body: { name: 'shared' } })).json as Project;
    const created = (await api('/api/fleets', {
      body: { project_id: project.id, concurrency: 2, template: 'Translate "{{word}}" to {{lang}} ({{missing}})', inputs: [{ word: 'cat', lang: 'French' }, { word: 'dog', lang: 'German' }] },
    })).json as Fleet;
    const done = await finished(created.id);
    expect(done.project_id).toBe(project.id);
    expect(done.tasks.map((task) => task.prompt)).toEqual(['Translate "cat" to French ({{missing}})', 'Translate "dog" to German ({{missing}})']);
    expect(done.tasks.every((task) => task.project_id === project.id && task.state === 'done')).toBe(true);
    const strings = (await api('/api/fleets', { body: { project_id: project.id, template: 'Say {{input}}', inputs: ['one', 'two', 'three'] } })).json as Fleet;
    const said = await finished(strings.id);
    expect((await api(`/api/fleets/${said.id}/results`)).json.results.map((result: FleetResult) => result.text)).toEqual(['echo: Say one', 'echo: Say two', 'echo: Say three']);
  });

  it('never runs more agents for one key than its cap, across fleets and sessions', async () => {
    llm.responder = (request) => (isAgentTurn(request) ? { content: 'slow', delayMs: 400 } : { content: 'title' });
    llm.maxActive = 0;
    const project = (await api('/api/projects', { body: { name: 'capped' } })).json as Project;
    server.app.ctx.config.patch({ agents: { sessions: { max_concurrent_per_key: 2 } } });
    try {
      const a = (await api('/api/fleets', { body: { project_id: project.id, concurrency: 4, prompts: ['task 1', 'task 2', 'task 3', 'task 4'] } })).json as Fleet;
      const b = (await api('/api/fleets', { body: { project_id: project.id, concurrency: 4, prompts: ['task 5', 'task 6', 'task 7'] } })).json as Fleet;
      let maxSlots = 0;
      let sawWaiting = false;
      await waitFor(async () => {
        maxSlots = Math.max(maxSlots, server.services.slots.running(`key:${keyId}`));
        const fleet = await getFleet(a.id);
        if (fleet.tasks.some((task) => task.activity === 'Waiting for an agent slot')) sawWaiting = true;
        return fleet.state !== 'running' && (await getFleet(b.id)).state !== 'running';
      }, 40_000, 'both fleets');
      expect(maxSlots).toBe(2);
      expect(llm.maxActive).toBeLessThanOrEqual(2);
      expect(sawWaiting).toBe(true);
      expect((await getFleet(a.id)).counts.finished).toBe(4);
      expect((await getFleet(b.id)).counts.finished).toBe(3);
    } finally {
      server.app.ctx.config.patch({ agents: { sessions: { max_concurrent_per_key: 4 } } });
    }
  }, 60_000);

  it('cancels a fleet: running agents stop, queued tasks never start', async () => {
    llm.responder = (request) => (isAgentTurn(request) ? { content: 'working on it', hang: true } : { content: 'title' });
    const project = (await api('/api/projects', { body: { name: 'cancel' } })).json as Project;
    const created = (await api('/api/fleets', { body: { project_id: project.id, concurrency: 2, prompts: ['task 1', 'task 2', 'task 3', 'task 4', 'task 5'] } })).json as Fleet;
    await waitFor(async () => (await getFleet(created.id)).counts.running === 2, 10_000, 'two running');
    const during = await getFleet(created.id);
    expect(during.counts).toMatchObject({ running: 2, queued: 3 });
    expect(during.tasks.filter((task) => task.state === 'queued').map((task) => task.queue_position).sort()).toEqual([1, 2, 3]);
    const cancelled = await api(`/api/fleets/${created.id}/cancel`, { body: {} });
    expect(cancelled.status).toBe(200);
    const done = await finished(created.id);
    expect(done.state).toBe('cancelled');
    expect(done.counts).toMatchObject({ cancelled: 5, running: 0, queued: 0 });
    expect(done.sessions).toHaveLength(2);
    const sessions = (await api(`/api/sessions?fleet_id=${created.id}`)).json.sessions as AgentSession[];
    expect(sessions.every((session) => session.state === 'interrupted')).toBe(true);
    expect(server.services.slots.running()).toBe(0);
    expect((await api(`/api/fleets/${created.id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await api(`/api/fleets/${created.id}`)).status).toBe(404);
  }, 40_000);

  it('retries failed tasks, each in a new session', async () => {
    let failing = true;
    llm.responder = writer({ fail: (prompt) => failing && /task [24]\b/.test(prompt) });
    const project = (await api('/api/projects', { body: { name: 'retry' } })).json as Project;
    const created = (await api('/api/fleets', { body: { project_id: project.id, permission_mode: 'auto', concurrency: 2, prompts: ['task 1', 'task 2', 'task 3', 'task 4'] } })).json as Fleet;
    const first = await finished(created.id);
    expect(first.state).toBe('done');
    expect(first.counts).toMatchObject({ finished: 2, failed: 2 });
    const failed = first.tasks.filter((task) => task.state === 'failed');
    expect(failed.map((task) => task.index)).toEqual([1, 3]);
    expect(failed[0]?.error).toContain('400');
    const oldSessions = failed.map((task) => task.session_id);

    failing = false;
    const retried = await api(`/api/fleets/${created.id}/retry`, { body: {} });
    expect(retried.status).toBe(200);
    expect((retried.json as Fleet).state).toBe('running');
    const second = await finished(created.id);
    expect(second.counts).toMatchObject({ finished: 4, failed: 0 });
    for (const task of second.tasks.filter((entry) => entry.index === 1 || entry.index === 3)) {
      expect(task.attempts).toBe(2);
      expect(oldSessions).not.toContain(task.session_id);
    }
    expect((await api(`/api/fleets/${created.id}/retry`, { body: {} })).status).toBe(409);
  }, 40_000);

  it('surfaces approval requests of fleet agents; they are answered through the session routes', async () => {
    llm.responder = writer();
    const project = (await api('/api/projects', { body: { name: 'ask-fleet' } })).json as Project;
    const created = (await api('/api/fleets', { body: { project_id: project.id, permission_mode: 'ask', concurrency: 1, prompts: ['task 1 needs approval'] } })).json as Fleet;
    const waiting = await waitFor(async () => {
      const fleet = await getFleet(created.id);
      return fleet.counts.awaiting_permission === 1 ? fleet : null;
    }, 15_000, 'the approval request');
    expect(waiting.tasks[0]?.activity).toContain('Needs approval');
    const session = (await api(`/api/sessions/${waiting.tasks[0]?.session_id}`)).json as AgentSession;
    expect(session.state).toBe('awaiting_permission');
    expect(session.pending_permissions[0]).toMatchObject({ tool: 'write' });
    await api(`/api/sessions/${session.id}/permissions/${session.pending_permissions[0]?.id}`, { body: { decision: 'allow_once' } });
    const done = await finished(created.id);
    expect(done.counts.finished).toBe(1);
    expect(readFileSync(join(server.home, 'projects', project.id, 'result.txt'), 'utf8')).toBe('result of task 1');
  }, 30_000);

  it('a permission_mode change on a running fleet task reaches its agent, within the key cap', async () => {
    // Two writes per task: in `ask` both need approval; after the switch to `auto` the second must not.
    llm.responder = (request) => {
      if (!isAgentTurn(request)) return { content: 'title' };
      const step = stepOf(request);
      return step < 2 ? { toolCalls: [{ name: 'write', arguments: { path: `f${step}.txt`, content: `file ${step}` } }] } : { content: 'both written' };
    };
    const project = (await api('/api/projects', { body: { name: 'mode-fleet' } })).json as Project;
    const created = (await api('/api/fleets', { body: { project_id: project.id, permission_mode: 'ask', concurrency: 1, prompts: ['task 1 writes twice'] } })).json as Fleet;
    const waiting = await waitFor(async () => {
      const fleet = await getFleet(created.id);
      return fleet.counts.awaiting_permission === 1 ? fleet : null;
    }, 15_000, 'the first approval request');
    const sessionId = waiting.tasks[0]?.session_id as string;
    // Above the cap: refused, and the agent keeps asking.
    expect((await api(`/api/sessions/${sessionId}`, { method: 'PATCH', body: { permission_mode: 'bypass' } })).status).toBe(403);
    const patched = await api(`/api/sessions/${sessionId}`, { method: 'PATCH', body: { permission_mode: 'auto' } });
    expect(patched.status).toBe(200);
    expect((patched.json as AgentSession).permission_mode).toBe('auto');
    const session = (await api(`/api/sessions/${sessionId}`)).json as AgentSession;
    await api(`/api/sessions/${sessionId}/permissions/${session.pending_permissions[0]?.id}`, { body: { decision: 'allow_once' } });
    const done = await finished(created.id);
    expect(done.counts.finished).toBe(1);
    expect(readFileSync(join(server.home, 'projects', project.id, 'f1.txt'), 'utf8')).toBe('file 1');
    // Exactly one approval was ever asked for, and the harness reported the mode change.
    const events = readFileSync(join(server.home, 'projects', project.id, '.moonpie', 'sessions', `${sessionId}.events.jsonl`), 'utf8');
    expect(events.match(/"type":"permission_requested"/g)).toHaveLength(1);
    expect(events).toContain('"type":"permission_mode_changed","mode":"auto"');
    expect(((await api(`/api/sessions/${sessionId}`)).json as AgentSession).permission_mode).toBe('auto');
  }, 30_000);

  it('streams fleet updates over SSE until the fleet is done', async () => {
    llm.responder = writer({ delayMs: 150 });
    const project = (await api('/api/projects', { body: { name: 'sse-fleet' } })).json as Project;
    const created = (await api('/api/fleets', { body: { project_id: project.id, permission_mode: 'auto', concurrency: 1, prompts: ['task 1', 'task 2'] } })).json as Fleet;
    const response = await fetch(`${server.base}/api/fleets/${created.id}/events`, { headers: { authorization: `Bearer ${key}` } });
    expect(response.status).toBe(200);
    const text = await response.text(); // the server ends the stream when the fleet is done
    const updates = text.split('\n\n').filter((block) => block.includes('event: fleet')).map((block) => (JSON.parse(block.split('data: ')[1] as string) as { fleet: Fleet }).fleet);
    expect(updates.length).toBeGreaterThanOrEqual(3);
    expect(updates[0]?.state).toBe('running');
    expect(updates.at(-1)).toMatchObject({ state: 'done', counts: { finished: 2 } });
    expect(updates.some((update) => update.counts.running === 1 && update.counts.queued === 1)).toBe(true);
  }, 30_000);

  it('keeps fleets private to their owner', async () => {
    const stranger = server.createKey({ name: 'stranger' }).key;
    const mine = ((await api('/api/fleets')).json.fleets as Fleet[])[0] as Fleet;
    expect((await server.call('/api/fleets', { key: stranger })).json.fleets).toHaveLength(0);
    for (const [path, options] of [[`/api/fleets/${mine.id}`, {}], [`/api/fleets/${mine.id}/results`, {}], [`/api/fleets/${mine.id}/cancel`, { body: {} }], [`/api/fleets/${mine.id}/retry`, { body: {} }], [`/api/fleets/${mine.id}`, { method: 'DELETE' }]] as const) {
      expect((await server.call(path, { key: stranger, ...options })).status, path).toBe(404);
    }
    const admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
    expect(((await server.call('/api/fleets', { key: admin })).json.fleets as Fleet[]).some((fleet) => fleet.id === mine.id)).toBe(true);
    const llmOnly = server.createKey({ name: 'llm', scopes: ['llm'] }).key;
    expect((await server.call('/api/fleets', { key: llmOnly })).status).toBe(403);
  });

  it('makes per-task projects only for a credential with the projects scope', async () => {
    const agentsOnly = server.createKey({ name: 'agents only', scopes: ['agents', 'llm'] }).key;
    const before = server.app.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM agent_projects')?.n;
    const refused = await server.call('/api/fleets', { key: agentsOnly, body: { tasks: [{ prompt: 'hello' }], project_per_task: { name_prefix: 'x' } } });
    expect(refused.status).toBe(403);
    expect(refused.json.error).toMatchObject({ code: 'scope_denied' });
    expect(refused.json.error.message).toMatch(/projects scope/);
    expect(server.app.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM agent_projects')?.n).toBe(before);
  });

  it('reports to the monitor', async () => {
    const stats = server.extension.fleetStats();
    expect(stats.sessions_total).toBeGreaterThan(10);
    expect(stats.tokens_total).toBeGreaterThan(0);
    expect(stats).toMatchObject({ sessions_running: 0, fleets_running: 0, sessions_awaiting_permission: 0 });
  });
});

describe('fleets across a server restart', () => {
  it('re-queues tasks that had not started and marks the one that was running as interrupted', async () => {
    const llm = await startFakeLlm();
    const server = await startAgentServer({ llmUrl: llm.url });
    try {
      const key = server.createKey().key;
      const project = (await server.call('/api/projects', { key, body: { name: 'restart-fleet' } })).json as Project;
      llm.responder = (request) => (!isAgentTurn(request) ? { content: 'title' } : /task 1\b/.test(taskOf(request)) ? { content: 'stuck', hang: true } : writer()(request));
      const created = (await server.call('/api/fleets', { key, body: { project_id: project.id, permission_mode: 'auto', concurrency: 1, prompts: ['task 1', 'task 2', 'task 3'] } })).json as Fleet;
      await waitFor(async () => ((await server.call(`/api/fleets/${created.id}`, { key })).json as Fleet).counts.running === 1, 10_000, 'task 1 to run');
      await sleep(200);

      await server.restart();

      // After the restart task 1 is not re-run by itself; tasks 2 and 3 run to the end.
      llm.responder = writer();
      const done = await waitFor(async () => {
        const fleet = (await server.call(`/api/fleets/${created.id}`, { key })).json as Fleet;
        return fleet.state !== 'running' ? fleet : null;
      }, 30_000, 'the fleet to finish after the restart');
      expect(done.state).toBe('done');
      expect(done.tasks.map((task) => task.state)).toEqual(['interrupted', 'done', 'done']);
      expect(done.tasks[0]?.error).toMatch(/stopped|restarted/);
      expect(done.tasks[0]?.attempts).toBe(1);
      const first = (await server.call(`/api/sessions/${done.tasks[0]?.session_id}`, { key })).json as AgentSession;
      expect(first.state).toBe('interrupted');

      const retried = await server.call(`/api/fleets/${created.id}/retry`, { key, body: {} });
      expect(retried.status).toBe(200);
      const final = await waitFor(async () => {
        const fleet = (await server.call(`/api/fleets/${created.id}`, { key })).json as Fleet;
        return fleet.state !== 'running' ? fleet : null;
      }, 30_000);
      expect(final.tasks.map((task) => task.state)).toEqual(['done', 'done', 'done']);
      expect(final.tasks[0]?.attempts).toBe(2);
    } finally {
      await server.close();
      await llm.close();
    }
  }, 90_000);
});
