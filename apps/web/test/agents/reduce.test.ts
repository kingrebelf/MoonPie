import { describe, expect, test } from 'vitest';
import type { AgentHarnessEvent, AgentSession, AgentStreamEvent, AgentTranscript } from '../../src/api';
import {
  applyEvent, applyEvents, emptyTranscript, groupItems, seedTranscript, shownStatus, summarizeTool, touchedFiles,
  type AssistantItem, type Item, type ToolItem, type Transcript,
} from '../../src/pages/agents/lib/reduce';
import capture from './fixtures/real-session.json';

/** A real session recorded from the dev server: ask mode, a `write` (allowed once), a `bash` (allowed always), a final answer. */
const first = capture.first as unknown as AgentStreamEvent[];
const second = capture.second as unknown as AgentStreamEvent[];
const transcript = capture.transcript as unknown as AgentTranscript;
const all = [...first, ...second];
const isDelta = (ev: AgentStreamEvent): boolean => ev.kind === 'agent' && ['text_delta', 'thinking_delta', 'tool_call_progress'].includes(ev.event.type);

const tools = (t: Transcript): ToolItem[] => t.items.filter((i): i is ToolItem => i.kind === 'tool');
const assistants = (t: Transcript): AssistantItem[] => t.items.filter((i): i is AssistantItem => i.kind === 'assistant');
const shape = (items: readonly Item[]): string[] => items.map((i) => (i.kind === 'tool' ? `tool:${i.name}:${i.status}` : i.kind));
/** Everything a reader sees, without the timing that only live deltas can measure. */
const visible = (t: Transcript): unknown => t.items.map((i) => (i.kind === 'assistant' ? { ...i, thinkingMs: null, thinkingFrom: null } : i.kind === 'tool' ? { ...i, live: '' } : i));

let seq = 1000;
const session = (patch: Partial<AgentSession> = {}): AgentSession => ({ ...transcript.session, ...patch });
function agent(type: string, fields: Record<string, unknown> = {}, at?: number): AgentStreamEvent {
  const n = at ?? ++seq;
  const event = { type, id: `evt_${n}`, seq: n, ts: 1_795_000_000_000 + n, agentId: 'agt_root', rootAgentId: 'agt_root', sessionId: 'ses_x', ...fields } as AgentHarnessEvent;
  return { kind: 'agent', seq: n, time: event.ts, session_id: 'ses_x', event };
}

describe('real capture, events only', () => {
  test('the first connection builds the thinking, the tool card and the pending state', () => {
    const t = applyEvents(emptyTranscript(), first);
    expect(shape(t.items)).toEqual(['user', 'assistant', 'tool:write:awaiting']);
    expect(t.session?.state).toBe('awaiting_permission');
    expect(t.session?.pending_permissions).toHaveLength(1);
    const thought = assistants(t)[0] as AssistantItem;
    expect(thought.done).toBe(true);
    expect(thought.thinking.startsWith('The user wants me to create a file called hello.mjs')).toBe(true);
    expect(thought.thinking.match(/The user wants/g)).toHaveLength(1);
    expect(thought.thinkingMs).toBeGreaterThan(0);
    expect(tools(t)[0]).toMatchObject({ name: 'write', summary: 'Write hello.mjs (1 line)', risk: 'write', args: { path: 'hello.mjs' } });
    expect(t.context).toEqual({ tokens: 4063, window: 16384 });
    expect(t.cursor).toBe(105);
  });

  test('the whole run: approvals, outputs, the answer, the run summary', () => {
    const t = applyEvents(emptyTranscript(), all);
    expect(shape(t.items)).toEqual(['user', 'assistant', 'tool:write:ok', 'assistant', 'tool:bash:ok', 'assistant']);
    const [write, bash] = tools(t) as [ToolItem, ToolItem];
    expect(write.decision).toEqual({ decision: 'allow_once', scope: null, rule: null, feedback: null });
    expect(write.diff).toContain('+console.log(2 + 3);');
    expect(bash.decision).toEqual({ decision: 'allow_always', scope: 'session', rule: 'bash(node:*)', feedback: null });
    expect(bash).toMatchObject({ output: '5', live: '5\n', exitCode: 0, durationMs: 1328 });
    const answer = assistants(t)[2] as AssistantItem;
    expect(answer.text).toContain('Created `hello.mjs`');
    expect(answer.text.match(/Created `hello\.mjs`/g)).toHaveLength(1);
    expect(t.session?.state).toBe('finished');
    expect(t.run).toMatchObject({ status: 'completed', turns: 3 });
    expect(t.streamingId).toBeNull();
    expect(t.cursor).toBe(214);
  });

  test('applying the same events again changes nothing', () => {
    const once = applyEvents(emptyTranscript(), all);
    const twice = applyEvents(once, all);
    expect(twice.items).toEqual(once.items);
    expect(twice.cursor).toBe(once.cursor);
    expect(twice.session?.state).toBe('finished');
  });

  test('a replay from the log (no deltas) shows the same conversation as the live stream', () => {
    const live = applyEvents(emptyTranscript(), all);
    const replay = applyEvents(emptyTranscript(), all.filter((ev) => !isDelta(ev)));
    expect(visible(replay)).toEqual(visible(live));
  });

  test('a reconnect in the middle of a message does not duplicate text', () => {
    // Drop at the 40th event, reconnect with `after = cursor`: the server replays from the cursor.
    const before = applyEvents(emptyTranscript(), all.slice(0, 40));
    const resumed = applyEvents(before, all.filter((ev) => ev.kind === 'session' || ev.seq > before.cursor));
    expect(visible(resumed)).toEqual(visible(applyEvents(emptyTranscript(), all)));
    // Even a server that replays too much (from the start) cannot double the text.
    expect(visible(applyEvents(before, all))).toEqual(visible(resumed));
  });

  test('replayed session rows never move the state backwards past the snapshot', () => {
    const snapshot = first[0] as AgentStreamEvent;
    expect(snapshot.kind === 'session' && snapshot.snapshot).toBe(true);
    let t = applyEvent(emptyTranscript(), snapshot);
    expect(t.session?.state).toBe('awaiting_permission');
    expect(t.cursor).toBe(0);
    for (const ev of first.slice(1)) {
      t = applyEvent(t, ev);
      expect(t.session?.state).toBe('awaiting_permission');
    }
  });
});

describe('real capture, seeded from the transcript', () => {
  test('the transcript alone gives every message and tool result', () => {
    const t = seedTranscript(transcript);
    expect(shape(t.items)).toEqual(['user', 'assistant', 'tool:write:ok', 'assistant', 'tool:bash:ok', 'assistant']);
    expect(tools(t)[1]).toMatchObject({ name: 'bash', output: '5', summary: 'Run: node hello.mjs', durationMs: null, diff: null });
    expect(t.seedSeq).toBe(214);
  });

  test('replaying the log over the seed enriches the cards and adds nothing', () => {
    const seeded = seedTranscript(transcript);
    const t = applyEvents(seeded, all);
    expect(shape(t.items)).toEqual(shape(seeded.items));
    expect(t.items.map((i) => i.id)).toEqual(seeded.items.map((i) => i.id));
    const [write, bash] = tools(t) as [ToolItem, ToolItem];
    expect(write.summary).toBe('Write hello.mjs (1 line)');
    expect(write.diff).toContain('+console.log(2 + 3);');
    expect(bash).toMatchObject({ durationMs: 1328, exitCode: 0, decision: { decision: 'allow_always', rule: 'bash(node:*)' } });
    expect(assistants(t).map((a) => a.text)).toEqual(assistants(seeded).map((a) => a.text));
    expect(t.context).toEqual({ tokens: 4184, window: 16384 });
  });

  test('both paths agree on the conversation', () => {
    const seeded = applyEvents(seedTranscript(transcript), all);
    const pure = applyEvents(emptyTranscript(), all);
    expect(seeded.items.map((i) => [i.kind, i.id])).toEqual(pure.items.map((i) => [i.kind, i.id]));
    expect(assistants(seeded).map((a) => [a.text, a.thinking])).toEqual(assistants(pure).map((a) => [a.text, a.thinking]));
    expect(tools(seeded).map((x) => [x.status, x.output, x.diff])).toEqual(tools(pure).map((x) => [x.status, x.output, x.diff]));
  });

  test('a transcript taken mid-run: the message being written is built from the deltas, then finished once', () => {
    // The transcript as it was while the last answer was streaming: without the final assistant message.
    const mid: AgentTranscript = { ...transcript, session: session({ state: 'running', last_seq: 180 }), messages: transcript.messages.slice(0, -1) };
    let t = applyEvents(seedTranscript(mid), all.filter((ev) => ev.seq <= 180 && !(ev.kind === 'session' && ev.snapshot)));
    const draft = assistants(t).at(-1) as AssistantItem;
    expect(draft.done).toBe(false);
    expect(t.streamingId).toBe(draft.id);
    expect(shape(t.items).slice(0, 5)).toEqual(['user', 'assistant', 'tool:write:ok', 'assistant', 'tool:bash:ok']);
    t = applyEvents(t, all.filter((ev) => ev.seq > 180 && !(ev.kind === 'session' && ev.snapshot)));
    expect(visible(t)).toEqual(visible(applyEvents(seedTranscript(transcript), all)));
    expect(t.streamingId).toBeNull();
  });

  test('history events for messages the transcript no longer has (compacted) are not resurrected', () => {
    // Keep only the last answer, as after a compaction.
    const compacted: AgentTranscript = {
      ...transcript,
      messages: [{ role: 'user', content: 'Summary of the earlier work.', meta: { id: 'm_summary', ts: 1, synthetic: 'summary' } }, ...transcript.messages.slice(-1)],
    };
    const t = applyEvents(seedTranscript(compacted), all);
    expect(shape(t.items)).toEqual(['notice', 'assistant']);
    expect(t.items[0]).toMatchObject({ kind: 'notice', title: 'Earlier conversation summarised' });
  });

  test('synthetic messages: steers are shown, nudges are not', () => {
    const t = seedTranscript({
      session: session(),
      todos: [{ id: '1', content: 'Read the code', status: 'completed' }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Look at this' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }], meta: { id: 'm1', ts: 5 } },
        { role: 'user', content: '[Your last response was empty.]', meta: { synthetic: 'nudge' } },
        { role: 'user', content: 'Also update the README', meta: { id: 'm2', synthetic: 'steer' } },
        { role: 'assistant', content: 'Stopped here', meta: { id: 'a1', interrupted: true } },
        { role: 'tool', tool_call_id: 'orphan', name: 'bash', content: '[No result was recorded]', meta: { isError: true, synthetic: 'interrupt' } },
      ],
    });
    expect(shape(t.items)).toEqual(['user', 'user', 'assistant', 'tool:bash:error']);
    expect(t.items[0]).toMatchObject({ text: 'Look at this', images: 1, steered: false });
    expect(t.items[1]).toMatchObject({ text: 'Also update the README', steered: true });
    expect(t.items[2]).toMatchObject({ interrupted: true });
    expect(t.todos).toHaveLength(1);
  });
});

describe('harness events', () => {
  const start = (): Transcript => applyEvents(emptyTranscript(), [
    { kind: 'session', seq: 1, time: 0, session_id: 'ses_x', session: session({ state: 'running', last_seq: 1 }), snapshot: true },
    agent('user_message', { messageId: 'm1', text: 'Do the thing', imageCount: 0, steered: false }),
  ]);
  const call = (id: string, name: string, args: Record<string, unknown>): AgentStreamEvent =>
    agent('message_done', { messageId: `msg_${id}`, message: { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finishReason: 'tool_calls', interrupted: false });

  test('a tool card exists as soon as the model asks for the call', () => {
    const t = applyEvent(start(), call('c1', 'bash', { command: 'npm test' }));
    expect(tools(t)[0]).toMatchObject({ id: 'c1', status: 'pending', summary: 'Run: npm test' });
    expect(groupItems(t.items).map((b) => b.kind)).toEqual(['user', 'agent']);
  });

  test('deny: the card ends as denied with the feedback', () => {
    const t = applyEvents(start(), [
      call('c1', 'bash', { command: 'rm -rf dist' }),
      agent('tool_call_started', { toolCallId: 'c1', name: 'bash', args: { command: 'rm -rf dist' }, summary: 'Run: rm -rf dist', risk: 'exec' }),
      agent('permission_requested', { requestId: 'p1', toolCallId: 'c1', tool: 'bash', risk: 'exec', summary: 'Run: rm -rf dist', reason: 'Deletes files.', dangerous: true, suggestedRule: null, args: {} }),
      agent('permission_resolved', { requestId: 'p1', toolCallId: 'c1', decision: 'deny', feedback: 'Keep dist' }),
      agent('tool_call_finished', { toolCallId: 'c1', name: 'bash', ok: false, output: 'Permission denied by the user: Keep dist', imageCount: 0, durationMs: 4000, outcome: 'denied' }),
    ]);
    expect(tools(t)[0]).toMatchObject({ status: 'denied', outcome: 'denied', decision: { decision: 'deny', feedback: 'Keep dist' } });
  });

  test('progress accumulates while running and stops after the result', () => {
    let t = applyEvents(start(), [
      call('c1', 'bash', { command: 'npm test' }),
      agent('tool_call_started', { toolCallId: 'c1', name: 'bash', args: { command: 'npm test' }, summary: 'Run: npm test', risk: 'exec' }),
      agent('tool_call_progress', { toolCallId: 'c1', stream: 'stdout', chunk: 'one\n' }),
      agent('tool_call_progress', { toolCallId: 'c1', stream: 'stderr', chunk: 'two\n' }),
    ]);
    expect(tools(t)[0]).toMatchObject({ status: 'running', live: 'one\ntwo\n', output: null });
    t = applyEvents(t, [
      agent('tool_call_finished', { toolCallId: 'c1', name: 'bash', ok: false, output: 'one\ntwo\n[exit code 1]', imageCount: 0, durationMs: 900, outcome: 'error', meta: { exitCode: 1 } }),
      agent('tool_call_progress', { toolCallId: 'c1', stream: 'stdout', chunk: 'late' }),
    ]);
    expect(tools(t)[0]).toMatchObject({ status: 'error', exitCode: 1, live: 'one\ntwo\n' });
  });

  test('ask_user: the question and its answer live on the tool card', () => {
    let t = applyEvents(start(), [
      call('q1', 'ask_user', { question: 'Which database?' }),
      agent('tool_call_started', { toolCallId: 'q1', name: 'ask_user', args: { question: 'Which database?' }, summary: 'Ask: Which database?', risk: 'read' }),
      agent('ask_user', { requestId: 'ask_1', toolCallId: 'q1', question: 'Which database?', options: ['SQLite', 'Postgres'], allowMultiple: false }),
    ]);
    expect(tools(t)[0]).toMatchObject({ status: 'awaiting', question: { requestId: 'ask_1', options: ['SQLite', 'Postgres'], answer: null } });
    t = applyEvent(t, agent('ask_user_resolved', { requestId: 'ask_1', toolCallId: 'q1', answer: 'SQLite', cancelled: false }));
    expect(tools(t)[0]).toMatchObject({ status: 'running', question: { answer: 'SQLite', cancelled: false, options: ['SQLite', 'Postgres'] } });
  });

  test('todos, queue position, retries and the context fill', () => {
    let t = applyEvents(start(), [
      agent('queue_position', { position: 3, source: 'server' }),
      agent('llm_retry', { attempt: 2, delayMs: 1500, reason: 'HTTP 503' }),
      agent('todo_updated', { todos: [{ id: 'a', content: 'Read', status: 'completed' }, { id: 'b', content: 'Write', status: 'in_progress' }, { id: 'c', content: 'Test', status: 'weird' }] }),
      agent('usage', { last: {}, total: {}, totalWithSubagents: {}, contextTokens: 9000, contextWindow: 16384 }),
    ]);
    expect(t.queue).toBe(3);
    expect(t.retry).toEqual({ attempt: 2, delayMs: 1500, reason: 'HTTP 503' });
    expect(t.todos.map((x) => x.status)).toEqual(['completed', 'in_progress', 'pending']);
    expect(t.context).toEqual({ tokens: 9000, window: 16384 });
    t = applyEvents(t, [agent('queue_position', { position: 0, source: 'server' }), agent('turn_started', { turn: 2 })]);
    expect(t.queue).toBeNull();
    expect(t.retry).toBeNull();
  });

  test('an interrupted message keeps its partial text', () => {
    const t = applyEvents(start(), [
      agent('text_delta', { messageId: 'msg_1', text: 'Half an ans' }),
      agent('message_done', { messageId: 'msg_1', message: { role: 'assistant', content: 'Half an ans' }, finishReason: null, interrupted: true }),
      agent('status_changed', { status: 'aborted', previous: 'streaming' }),
    ]);
    expect(assistants(t)[0]).toMatchObject({ text: 'Half an ans', done: true, interrupted: true });
    expect(t.streamingId).toBeNull();
  });

  test('sub-agent events stay inside the card of the tool that started it', () => {
    const child = (type: string, fields: Record<string, unknown>): AgentStreamEvent => agent(type, { agentId: 'agt_child', parentAgentId: 'agt_root', ...fields });
    let t = applyEvents(start(), [
      call('s1', 'agent', { description: 'Survey the tests', prompt: 'List what is covered' }),
      agent('tool_call_started', { toolCallId: 's1', name: 'agent', args: {}, summary: 'Sub-agent: Survey the tests', risk: 'read' }),
      agent('subagent_started', { subagentId: 'agt_child', toolCallId: 's1', description: 'Survey the tests', prompt: 'List what is covered', depth: 1 }),
      child('text_delta', { messageId: 'msg_child', text: 'child text' }),
      child('message_done', { messageId: 'msg_child', message: { role: 'assistant', content: 'child text', tool_calls: [{ id: 'cc', type: 'function', function: { name: 'grep', arguments: '{}' } }] }, finishReason: 'tool_calls', interrupted: false }),
      child('tool_call_started', { toolCallId: 'cc', name: 'grep', args: {}, summary: 'Search: test(', risk: 'read' }),
    ]);
    expect(shape(t.items)).toEqual(['user', 'assistant', 'tool:agent:running']);
    expect(tools(t)[0]?.subagent).toMatchObject({ status: 'running', activity: 'Search: test(', toolCalls: 1 });
    t = applyEvent(t, agent('subagent_finished', { subagentId: 'agt_child', toolCallId: 's1', ok: true, status: 'completed', report: 'Twelve tests.', usage: {}, durationMs: 4200 }));
    expect(tools(t)[0]?.subagent).toMatchObject({ status: 'ok', report: 'Twelve tests.', durationMs: 4200, toolCalls: 1 });
  });

  test('compaction and errors become notices, once', () => {
    const t0 = start();
    const compacted = agent('context_compacted', { reason: 'threshold', beforeTokens: 15000, afterTokens: 4000, removedMessages: 12, summary: 'Did A and B.' });
    const failed = agent('error', { message: 'The model returned HTTP 500', code: 'llm_error', fatal: true });
    const t = applyEvents(t0, [compacted, failed, compacted, failed]);
    expect(t.items.filter((i) => i.kind === 'notice')).toHaveLength(2);
    expect(t.items.at(-1)).toMatchObject({ tone: 'danger', title: 'The run failed', text: 'The model returned HTTP 500' });
  });

  test('a steered message appears when the agent picks it up', () => {
    const t = applyEvent(start(), agent('user_message', { messageId: 'undefined', text: 'Use tabs', imageCount: 0, steered: true }));
    expect(t.items.at(-1)).toMatchObject({ kind: 'user', text: 'Use tabs', steered: true });
    expect(t.items.at(-1)?.id).not.toBe('undefined');
  });
});

describe('derived views', () => {
  test('a card that never finished reads as stopped once the session is idle', () => {
    const tool = tools(applyEvents(emptyTranscript(), first))[0] as ToolItem;
    expect(shownStatus(tool, true)).toBe('awaiting');
    expect(shownStatus(tool, false)).toBe('aborted');
  });

  test('files touched are relative to the project', () => {
    const t = applyEvents(emptyTranscript(), all);
    expect(touchedFiles(t.items)).toEqual({ files: [{ path: 'hello.mjs', read: 0, edit: 0, write: 1 }], tools: [['write', 1], ['bash', 1]] });
    const abs = touchedFiles([{ ...(tools(t)[0] as ToolItem), name: 'read', args: { path: '/srv/moonpie/projects/prj_9f3dxgy8kpwacrrl/src/a.ts' } }]);
    expect(abs.files[0]?.path).toBe('src/a.ts');
  });

  test('summaries for calls read back without one', () => {
    expect(summarizeTool('edit', { path: 'src/a.ts' })).toBe('Edit src/a.ts');
    expect(summarizeTool('grep', { pattern: 'TODO' })).toBe('Search: TODO');
    expect(summarizeTool('mystery', {})).toBe('mystery');
  });
});

describe('project paths', () => {
  test('the sandbox directory is removed from paths and from sentences', async () => {
    const { projectPath } = await import('../../src/pages/agents/lib/reduce');
    expect(projectPath('/srv/moonpie/projects/prj_9f3dxgy8kpwacrrl/src/a.ts')).toBe('src/a.ts');
    expect(projectPath('Writes /srv/moonpie/projects/prj_9f3dxgy8kpwacrrl/hello.mjs.')).toBe('Writes hello.mjs.');
    expect(projectPath('Created /srv/moonpie/projects/prj_9f3dxgy8kpwacrrl/hello.mjs (1 lines, 20 bytes).')).toBe('Created hello.mjs (1 lines, 20 bytes).');
    expect(projectPath('Runs a command: runs code with node.')).toBe('Runs a command: runs code with node.');
    expect(projectPath('./src/a.ts')).toBe('src/a.ts');
    expect(projectPath('cd /tmp && ls')).toBe('cd /tmp && ls');
  });
});

describe('groupItems keeps unchanged turns (UI-21)', () => {
  test('a streamed frame only replaces the block it touched', () => {
    const user = (id: string) => ({ kind: 'user', id, text: 'hi' }) as unknown as Parameters<typeof groupItems>[0][number];
    const asst = (id: string, text: string, done: boolean) => ({ kind: 'assistant', id, text, thinking: '', done }) as unknown as Parameters<typeof groupItems>[0][number];
    const first = [user('u1'), asst('a1', 'one', true), user('u2'), asst('a2', 'tw', false)];
    const before = groupItems(first);
    const next = [first[0]!, first[1]!, first[2]!, asst('a2', 'two', false)];
    const after = groupItems(next, before);
    expect(after[1]).toBe(before[1]);
    expect(after[3]).not.toBe(before[3]);
    expect(after.map((b) => b.id)).toEqual(before.map((b) => b.id));
    // Without the previous result every block is new (the old behaviour).
    expect(groupItems(next)[1]).not.toBe(before[1]);
  });
});
