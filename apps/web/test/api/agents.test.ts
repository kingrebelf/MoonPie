/** Behaviour of the mock agent host: the scripted agent, permissions, steering, interrupts and fleets. */
import { describe, expect, test } from 'vitest';
import type { AgentSession, AgentStreamEvent, AgentTranscript, FileContent, Fleet, FleetResult, Project } from '../../src/api/types';
import { harness } from '../contract/harness';
import type { Harness } from '../contract/harness';

const tick = (h: Harness, n: number): void => {
  for (let i = 0; i < n; i++) h.world.tick(1);
};
const session = (h: Harness, id: string): Promise<AgentSession> => h.json<AgentSession>(`/api/sessions/${id}`);
async function replay(h: Harness, id: string, after = 0): Promise<AgentStreamEvent[]> {
  const s = await session(h, id);
  const messages = await h.sse(`/api/sessions/${id}/events?after=${after}`, s.last_seq - after + 2);
  return messages.filter((m) => m.comment === null).map((m) => JSON.parse(m.data) as AgentStreamEvent);
}
const types = (events: AgentStreamEvent[]): string[] => events.map((ev) => (ev.kind === 'agent' ? ev.event.type : ev.kind));
/** Tick until the session leaves `running`, answering nothing. */
async function settle(h: Harness, id: string, max = 400): Promise<AgentSession> {
  let s = await session(h, id);
  for (let i = 0; i < max && (s.state === 'running' || s.state === 'queued'); i++) {
    tick(h, 1);
    s = await session(h, id);
  }
  return s;
}

function checkFleet(f: Fleet): void {
  const queued = f.tasks.filter((t) => t.state === 'queued').map((t) => t.queue_position);
  expect(queued).toEqual(queued.map((_, i) => i + 1));
  for (const t of f.tasks) if (t.state !== 'queued') expect(t.queue_position).toBeNull();
  const active = f.tasks.filter((t) => t.state === 'running' || t.state === 'awaiting_permission').length;
  expect(active).toBeLessThanOrEqual(f.concurrency);
  expect(Object.values(f.counts).reduce((a, b) => a + b, 0)).toBe(f.tasks.length);
  expect(f.counts.finished).toBe(f.tasks.filter((t) => t.state === 'done').length);
  expect(f.sessions).toEqual(f.tasks.flatMap((t) => (t.session_id ? [t.session_id] : [])));
  expect(f.totals.total_tokens).toBe(f.tasks.reduce((n, t) => n + t.usage.total_tokens, 0));
  expect(f.state === 'running').toBe(f.counts.queued + f.counts.running + f.counts.awaiting_permission > 0);
}

describe('mock agents: sessions', () => {
  test('a run in ask mode follows the real event order and waits for approval', async () => {
    const h = harness();
    const project = await h.json<Project>('/api/projects', { body: { name: 'order', template: 'node-script' }, status: 201 });
    const created = await h.json<AgentSession>(`/api/projects/${project.id}/sessions`, { body: { prompt: 'Tidy up the greeting.', permission_mode: 'ask' }, status: 201 });
    expect(created.state).toBe('running');
    const waiting = await settle(h, created.id);
    expect(waiting.state).toBe('awaiting_permission');
    expect(waiting.pending_permissions).toHaveLength(1);
    const req = waiting.pending_permissions[0];
    expect(req?.tool).toBe('edit');
    expect(req?.suggested_rule).toBe('edit(**)');

    const events = await replay(h, created.id);
    const seen = types(events.slice(1)).filter((t) => t !== 'thinking_delta' && t !== 'text_delta');
    expect(seen.slice(0, 6)).toEqual(['session', 'user_message', 'turn_started', 'status_changed', 'queue_position', 'status_changed']);
    const at = (type: string, from = 0): number => seen.indexOf(type, from);
    expect(at('usage')).toBeLessThan(at('message_done'));
    expect(at('message_done')).toBeLessThan(at('tool_call_started'));
    expect(at('tool_call_started')).toBeLessThan(at('tool_call_finished'));
    expect(seen.slice(-4)).toEqual(['status_changed', 'session', 'permission_requested', 'session']);
    // Deltas of a message add up to what `message_done` carries.
    const done = events.find((ev) => ev.kind === 'agent' && ev.event.type === 'message_done');
    const message = done?.kind === 'agent' ? (done.event['message'] as { content: string | null; reasoning_content?: string }) : null;
    const messageId = done?.kind === 'agent' ? done.event['messageId'] : '';
    const joined = (type: string): string => events.flatMap((ev) => (ev.kind === 'agent' && ev.event.type === type && ev.event['messageId'] === messageId ? [String(ev.event['text'])] : [])).join('');
    expect(joined('thinking_delta')).toBe(message?.reasoning_content ?? '');
    expect(joined('text_delta')).toBe(message?.content ?? '');

    // Nothing moves while it waits.
    tick(h, 20);
    expect((await session(h, created.id)).last_seq).toBe(waiting.last_seq);

    // "Allow always" adds the rule: the next edit does not ask, the bash command (another rule) does.
    await h.json(`/api/sessions/${created.id}/permissions/${req?.id}`, { body: { decision: 'allow_always' } });
    const next = await settle(h, created.id);
    expect(next.state).toBe('awaiting_permission');
    expect(next.pending_permissions[0]?.tool).toBe('bash');
    const later = await replay(h, created.id, waiting.last_seq);
    const resolved = later.find((ev) => ev.kind === 'agent' && ev.event.type === 'permission_resolved');
    expect(resolved?.kind === 'agent' && resolved.event).toMatchObject({ decision: 'allow_always', scope: 'session', rule: 'edit(**)' });
    const finished = later.find((ev) => ev.kind === 'agent' && ev.event.type === 'tool_call_finished' && ev.event['name'] === 'edit');
    expect(finished?.kind === 'agent' && String((finished.event['meta'] as { diff: string }).diff)).toContain('+// checked');

    // Deny: the tool ends as denied and the run goes on to its end.
    await h.json(`/api/sessions/${created.id}/permissions/${next.pending_permissions[0]?.id}`, { body: { decision: 'deny', feedback: 'no commands today' } });
    const end = await settle(h, created.id);
    expect(end.state).toBe('finished');
    expect(end.pending_permissions).toHaveLength(0);
    const tail = await replay(h, created.id, next.last_seq);
    const denied = tail.find((ev) => ev.kind === 'agent' && ev.event.type === 'tool_call_finished');
    expect(denied?.kind === 'agent' && denied.event).toMatchObject({ name: 'bash', ok: false, outcome: 'denied' });
    expect(types(tail).slice(-3)).toEqual(['status_changed', 'run', 'session']);
    const run = tail.find((ev) => ev.kind === 'run');
    expect(run?.kind === 'run' && run.run.status).toBe('completed');

    // The transcript holds the same conversation, and the edit really changed the file.
    const transcript = await h.json<AgentTranscript>(`/api/sessions/${created.id}/transcript`);
    expect(transcript.messages).toHaveLength(end.message_count);
    expect(transcript.messages[0]).toMatchObject({ role: 'user', content: 'Tidy up the greeting.' });
    expect(transcript.todos.every((t) => t.status === 'completed')).toBe(true);
    const calls = transcript.messages.flatMap((m) => (Array.isArray(m['tool_calls']) ? (m['tool_calls'] as { id: string }[]).map((c) => c.id) : []));
    const results = transcript.messages.flatMap((m) => (m['role'] === 'tool' ? [m['tool_call_id']] : []));
    expect(results).toEqual(calls);
    const file = await h.json<FileContent>(`/api/projects/${project.id}/files/index.mjs`);
    expect(file.content).toContain('// checked: inputs are validated before use');
    expect(end.title).toBe('Tidy up the greeting.');
  });

  test('auto mode asks only for the dangerous command', async () => {
    const h = harness();
    const s = await h.json<AgentSession>('/api/projects/prj_level_tools/sessions', { body: { prompt: 'Clean the build output and build again.', permission_mode: 'auto' }, status: 201 });
    const waiting = await settle(h, s.id);
    expect(waiting.state).toBe('awaiting_permission');
    expect(waiting.pending_permissions[0]).toMatchObject({ tool: 'bash', dangerous: true, suggested_rule: null, risk: 'exec' });
    expect(waiting.tool_calls).toBeGreaterThan(3);
  });

  test('a message to a busy session is steered in at the next turn', async () => {
    const h = harness();
    const s = await h.json<AgentSession>('/api/projects/prj_scratch/sessions', { body: { prompt: 'Summarise the notes.', permission_mode: 'auto' }, status: 201 });
    tick(h, 2);
    const sent = await h.json<{ delivery: string }>(`/api/sessions/${s.id}/messages`, { body: { text: 'Keep it under ten lines.' }, status: 202 });
    expect(sent.delivery).toBe('steered');
    const end = await settle(h, s.id);
    expect(end.state).toBe('finished');
    const users = (await replay(h, s.id)).flatMap((ev) => (ev.kind === 'agent' && ev.event.type === 'user_message' ? [ev.event] : []));
    expect(users.map((u) => [u['text'], u['steered']])).toEqual([['Summarise the notes.', false], ['Keep it under ten lines.', true]]);
    const transcript = await h.json<AgentTranscript>(`/api/sessions/${s.id}/transcript`);
    expect(transcript.messages.find((m) => m['content'] === 'Keep it under ten lines.')?.['meta']).toMatchObject({ synthetic: 'steer' });
    // Idle again: the next message starts a run.
    expect((await h.json<{ delivery: string }>(`/api/sessions/${s.id}/messages`, { body: { text: 'Thanks. One more pass.' }, status: 202 })).delivery).toBe('started');
  });

  test('interrupt cuts the message short and ends the run as aborted', async () => {
    const h = harness();
    const s = await h.json<AgentSession>('/api/projects/prj_scratch/sessions', { body: { prompt: 'Summarise the notes.', permission_mode: 'auto' }, status: 201 });
    tick(h, 2);
    const res = await h.json<{ interrupted: boolean; session: AgentSession }>(`/api/sessions/${s.id}/interrupt`, { method: 'POST' });
    expect(res.interrupted).toBe(true);
    expect(res.session).toMatchObject({ state: 'interrupted', error: 'interrupted by the user' });
    const events = await replay(h, s.id);
    const done = events.find((ev) => ev.kind === 'agent' && ev.event.type === 'message_done');
    expect(done?.kind === 'agent' && done.event).toMatchObject({ interrupted: true, finishReason: null });
    const run = events.find((ev) => ev.kind === 'run');
    expect(run?.kind === 'run' && run.run).toMatchObject({ status: 'aborted', error: null });
    tick(h, 30);
    expect((await session(h, s.id)).last_seq).toBe(res.session.last_seq);
    // Interrupting a session that waits for approval drops the request.
    const waiting = await h.json<{ session: AgentSession }>('/api/sessions/ses_demopermission/interrupt', { method: 'POST' });
    expect(waiting.session.pending_permissions).toHaveLength(0);
    expect(waiting.session.state).toBe('interrupted');
  });

  test('a question holds the run until it is answered', async () => {
    const h = harness();
    const s = await session(h, 'ses_demoquestion');
    expect(s.state).toBe('awaiting_input');
    expect(s.pending_questions[0]).toMatchObject({ options: ['Parquet', 'JSON lines', 'Both'], allow_multiple: false });
    tick(h, 15);
    expect((await session(h, s.id)).state).toBe('awaiting_input');
    await h.json(`/api/sessions/${s.id}/questions/${s.pending_questions[0]?.id}`, { body: { answer: 'Parquet' } });
    const end = await settle(h, s.id);
    expect(end.state).toBe('finished');
    const tail = await replay(h, s.id, s.last_seq);
    expect(types(tail)).toContain('ask_user_resolved');
    const answered = tail.find((ev) => ev.kind === 'agent' && ev.event.type === 'tool_call_finished');
    expect(answered?.kind === 'agent' && answered.event['output']).toBe('User answered: Parquet');
  });

  test('a live subscriber gets the snapshot, then only new events', async () => {
    const h = harness();
    const before = await session(h, 'ses_demorunning');
    expect(before.state).toBe('running');
    const res = await h.call('GET', '/api/sessions/ses_demorunning/events');
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let text = '';
    for (let i = 0; i < 6; i++) {
      tick(h, 1);
      const chunk = await reader.read();
      if (chunk.value) text += decoder.decode(chunk.value, { stream: true });
    }
    await reader.cancel();
    const events = text.split('\n\n').flatMap((block) => block.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)) as AgentStreamEvent));
    expect(events[0]).toMatchObject({ kind: 'session', snapshot: true, seq: before.last_seq });
    expect(events.length).toBeGreaterThan(1);
    expect(events.slice(1).every((ev) => ev.seq > before.last_seq && !('snapshot' in ev && ev.snapshot))).toBe(true);
  });

  test('the demo session keeps working and its transcript stays bounded', async () => {
    const h = harness();
    tick(h, 900);
    const s = await session(h, 'ses_demorunning');
    expect(s.usage.requests).toBeGreaterThan(20);
    const transcript = await h.json<AgentTranscript>('/api/sessions/ses_demorunning/transcript');
    expect(transcript.messages.length).toBeLessThan(90);
    expect(h.world.fleet.sessions_active).toBeGreaterThan(0);
  });

  test('seeded sessions: failed, interrupted, idle, archived and shared', async () => {
    const h = harness();
    expect(await session(h, 'ses_demofailed')).toMatchObject({ state: 'failed', error: 'the model server answered HTTP 503 three times in a row: no slot became free' });
    expect(await session(h, 'ses_demointerrupted')).toMatchObject({ state: 'interrupted', error: 'interrupted by the user' });
    expect(await session(h, 'ses_demoidle')).toMatchObject({ state: 'idle', message_count: 0, last_seq: 0 });
    expect(await session(h, 'ses_demoarchived')).toMatchObject({ state: 'finished', archived: true });
    const shared = await session(h, 'ses_demoshared');
    expect(shared).toMatchObject({ state: 'awaiting_permission', owner: 'key:k7f3a9c2' });
    const mine = await session(h, 'ses_demofinished');
    expect(mine.owner).toMatch(/^user:/);
    expect(mine.created_at).toBeLessThan(h.world.now / 1000);
    expect(mine.created_at).toBeGreaterThan(h.world.now / 1000 - 4 * 3600);
  });
});

describe('mock agents: fleets', () => {
  test('the running fleet keeps contiguous queue positions and respects concurrency', async () => {
    const h = harness();
    const before = await h.json<Fleet>('/api/fleets/flt_demorunning');
    expect(before.tasks).toHaveLength(12);
    expect(before.counts).toMatchObject({ queued: 4, finished: 3, failed: 1, awaiting_permission: 1, running: 3 });
    expect(before.tasks.find((t) => t.state === 'failed')?.error).toContain('HTTP 503');
    checkFleet(before);
    for (let i = 0; i < 200; i++) {
      tick(h, 1);
      if (i % 20 === 0) checkFleet(await h.json<Fleet>('/api/fleets/flt_demorunning'));
    }
    const after = await h.json<Fleet>('/api/fleets/flt_demorunning');
    checkFleet(after);
    expect(after.totals.completion_tokens).toBeGreaterThan(before.totals.completion_tokens);
    expect(after.counts.finished).toBeGreaterThan(before.counts.finished);
    // The task that waits for approval holds its slot until someone answers through its session.
    const waiting = after.tasks.find((t) => t.state === 'awaiting_permission');
    expect(waiting).toBeDefined();
    const s = await session(h, waiting?.session_id ?? '');
    expect(s.fleet_id).toBe('flt_demorunning');
    await h.json(`/api/sessions/${s.id}/permissions/${s.pending_permissions[0]?.id}`, { body: { decision: 'allow_once' } });
    tick(h, 2);
    expect((await h.json<Fleet>('/api/fleets/flt_demorunning')).tasks[waiting?.index ?? 0]?.state).not.toBe('awaiting_permission');
    expect(h.world.fleet.fleets_running).toBe(1);
  });

  test('a created fleet runs to done; every task has a session and a result', async () => {
    const h = harness();
    const created = await h.json<Fleet>('/api/fleets', { body: { project_per_task: { template: 'blank' }, name: 'Five', permission_mode: 'auto', concurrency: 2, prompts: ['a', 'b', 'c', 'd', 'e'] }, status: 201 });
    expect(created.tasks).toHaveLength(5);
    let f = created;
    for (let i = 0; i < 1500 && f.state === 'running'; i++) {
      tick(h, 1);
      if (i % 5 === 0) {
        f = await h.json<Fleet>(`/api/fleets/${created.id}`);
        checkFleet(f);
        // A risky task would wait for ever: approve it like a person would.
        for (const t of f.tasks.filter((x) => x.state === 'awaiting_permission')) {
          const s = await session(h, t.session_id ?? '');
          await h.json(`/api/sessions/${s.id}/permissions/${s.pending_permissions[0]?.id}`, { body: { decision: 'allow_once' } });
        }
      }
    }
    expect(f.state).toBe('done');
    expect(f.finished_at).not.toBeNull();
    expect(new Set(f.tasks.map((t) => t.project_id)).size).toBe(5);
    const s = await session(h, f.tasks[0]?.session_id ?? '');
    expect(s).toMatchObject({ fleet_id: created.id, title: 'a' });
    const project = await h.json<Project>(`/api/projects/${f.tasks[0]?.project_id}`);
    expect(project.name).toBe('Five #1');
    const { results } = await h.json<{ results: FleetResult[] }>(`/api/fleets/${created.id}/results`);
    for (const r of results) {
      expect(r.duration_ms).not.toBeNull();
      if (r.state === 'done') expect(r.text.length).toBeGreaterThan(20);
      else expect(r.error).not.toBeNull();
    }
    expect((await h.call('POST', `/api/fleets/${created.id}/retry`)).status).toBe(f.counts.failed > 0 ? 200 : 409);
  });

  test('retry runs failed tasks again in new sessions; cancel stops the rest', async () => {
    const h = harness();
    const done = await h.json<Fleet>('/api/fleets/flt_demodone');
    expect(done.counts).toMatchObject({ finished: 3, failed: 1 });
    const failed = done.tasks.find((t) => t.state === 'failed');
    const retried = await h.json<Fleet>('/api/fleets/flt_demodone/retry', { method: 'POST' });
    expect(retried.state).toBe('running');
    const task = retried.tasks[failed?.index ?? 0];
    expect(task).toMatchObject({ state: 'running', attempts: 2, error: null });
    expect(task?.session_id).not.toBe(failed?.session_id);
    let f = retried;
    for (let i = 0; i < 300 && f.state === 'running'; i++) {
      tick(h, 1);
      f = await h.json<Fleet>('/api/fleets/flt_demodone');
    }
    expect(f.state).toBe('done');
    expect(f.counts).toMatchObject({ finished: 4, failed: 0 });

    const cancelled = await h.json<Fleet>('/api/fleets/flt_demorunning/cancel', { method: 'POST' });
    expect(cancelled.state).toBe('cancelled');
    expect(cancelled.counts).toMatchObject({ queued: 0, running: 0, awaiting_permission: 0, cancelled: 8, finished: 3, failed: 1 });
    checkFleet(cancelled);
    expect((await session(h, cancelled.tasks[4]?.session_id ?? '')).error).toBe('the fleet was cancelled');
    const seeded = await h.json<Fleet>('/api/fleets/flt_democancelled');
    expect(seeded.counts).toMatchObject({ finished: 2, cancelled: 3 });
  });
});
