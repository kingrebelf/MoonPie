import { describe, expect, it } from 'vitest';
import type { HarnessEvent } from '@moonpie/harness';
import { touchRecent, transcriptsToEvict } from '../src/renderer/lib/transcript-cache';
import { activityLine, applyEvent, applyEvents, emptyTranscript, isBusy, isEphemeral, settleTranscript, type AssistantItem, type ToolItem, type Transcript } from '../src/shared/transcript';

let seq = 0;
function ev(payload: Record<string, unknown>, agentId = 'root', parent?: string): HarnessEvent {
  seq++;
  return { id: `e${seq}`, seq, ts: 1000 + seq * 100, agentId, rootAgentId: 'root', ...(parent ? { parentAgentId: parent } : {}), ...payload } as unknown as HarnessEvent;
}
const usage = { promptTokens: 10, completionTokens: 5, cachedTokens: 0, totalTokens: 15, requests: 1 };
const tool = (t: Transcript, id: string) => t.items.find((i) => i.kind === 'tool' && i.id === id) as ToolItem;
const freeze = <T>(o: T): T => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) freeze(v);
  }
  return o;
};

describe('transcript reducer', () => {
  it('streams thinking and text into one assistant message', () => {
    let t = applyEvents(emptyTranscript(), [
      ev({ type: 'user_message', messageId: 'u1', text: 'hi', imageCount: 0, steered: false }),
      ev({ type: 'status_changed', status: 'thinking', previous: 'idle' }),
      ev({ type: 'thinking_delta', messageId: 'm1', text: 'let me ' }),
      ev({ type: 'thinking_delta', messageId: 'm1', text: 'think' }),
      ev({ type: 'text_delta', messageId: 'm1', text: 'Hel' }),
      ev({ type: 'text_delta', messageId: 'm1', text: 'lo' }),
    ]);
    const a = t.items[1] as AssistantItem;
    expect(a).toMatchObject({ kind: 'assistant', text: 'Hello', thinking: 'let me think', streaming: true });
    expect(a.thinkingMs).toBe(200);
    t = applyEvent(t, ev({ type: 'message_done', messageId: 'm1', message: { role: 'assistant', content: 'Hello' }, finishReason: 'stop', interrupted: false }));
    expect(t.items[1]).toMatchObject({ streaming: false, text: 'Hello', finishReason: 'stop' });
    expect(t.rootAgentId).toBe('root');
    expect(t.items).toHaveLength(2);
  });

  it('builds the message from message_done alone (replay) and drops pure tool-call messages', () => {
    let t = applyEvent(emptyTranscript(), ev({ type: 'message_done', messageId: 'm1', message: { role: 'assistant', content: 'From log', reasoning_content: 'why' }, finishReason: null, interrupted: true }));
    expect(t.items[0]).toMatchObject({ text: 'From log', thinking: 'why', interrupted: true, thinkingMs: null });
    t = applyEvent(t, ev({ type: 'message_done', messageId: 'm2', message: { role: 'assistant', content: null, tool_calls: [] }, finishReason: 'tool_calls', interrupted: false }));
    expect(t.items).toHaveLength(1);
  });

  it('tracks a tool through start, progress and finish', () => {
    let t = applyEvents(emptyTranscript(), [
      ev({ type: 'tool_call_started', toolCallId: 'c1', name: 'bash', args: { command: 'ls' }, summary: 'Run: ls', risk: 'exec' }),
      ev({ type: 'tool_call_progress', toolCallId: 'c1', stream: 'stdout', chunk: 'a\n' }),
      ev({ type: 'tool_call_progress', toolCallId: 'c1', stream: 'stderr', chunk: 'b\n' }),
      ev({ type: 'tool_call_progress', toolCallId: 'nope', stream: 'stdout', chunk: 'x' }),
    ]);
    expect(tool(t, 'c1')).toMatchObject({ state: 'running', live: 'a\nb\n', name: 'bash' });
    t = applyEvent(t, ev({ type: 'tool_call_finished', toolCallId: 'c1', name: 'bash', ok: true, output: 'a\nb', imageCount: 0, durationMs: 12, outcome: 'ok', meta: { exitCode: 0 } }));
    expect(tool(t, 'c1')).toMatchObject({ state: 'ok', output: 'a\nb', durationMs: 12, meta: { exitCode: 0 } });
    t = applyEvent(t, ev({ type: 'tool_call_finished', toolCallId: 'c9', name: 'grep', ok: false, output: 'bad', imageCount: 0, durationMs: 1, outcome: 'invalid_args' }));
    expect(tool(t, 'c9')).toMatchObject({ state: 'invalid_args', name: 'grep' });
  });

  it('caps live output', () => {
    let t = applyEvent(emptyTranscript(), ev({ type: 'tool_call_started', toolCallId: 'c1', name: 'bash', args: {}, summary: '', risk: 'exec' }));
    for (let i = 0; i < 5; i++) t = applyEvent(t, ev({ type: 'tool_call_progress', toolCallId: 'c1', stream: 'stdout', chunk: 'x'.repeat(30_000) + String(i) }));
    expect(tool(t, 'c1').live.length).toBe(80_000);
    expect(tool(t, 'c1').live.endsWith('4')).toBe(true);
  });

  const perm = (id: string, call: string) => ({ type: 'permission_requested', requestId: id, toolCallId: call, tool: 'write', risk: 'write', summary: 'Write a.txt', reason: 'ask mode', dangerous: false, suggestedRule: 'write(a.txt)', args: { path: 'a.txt' } });

  it('handles a permission request before the tool starts', () => {
    let t = applyEvent(emptyTranscript(), ev(perm('p1', 'c1')));
    expect(tool(t, 'c1')).toMatchObject({ state: 'pending', name: 'write', summary: 'Write a.txt' });
    expect(t.pendingPermissions.map((p) => p.requestId)).toEqual(['p1']);
    t = applyEvent(t, ev({ type: 'permission_resolved', requestId: 'p1', toolCallId: 'c1', decision: 'allow_always', scope: 'session', rule: 'write(a.txt)' }));
    expect(tool(t, 'c1').permission).toMatchObject({ decision: 'allow_always', rule: 'write(a.txt)' });
    expect(t.pendingPermissions).toEqual([]);
    t = applyEvent(t, ev({ type: 'tool_call_started', toolCallId: 'c1', name: 'write', args: { path: 'a.txt' }, summary: 'Write a.txt', risk: 'write' }));
    expect(tool(t, 'c1').state).toBe('running');
    expect(t.items.filter((i) => i.kind === 'tool')).toHaveLength(1);
  });

  it('handles a permission request after the tool started, and a denial', () => {
    let t = applyEvents(emptyTranscript(), [ev({ type: 'tool_call_started', toolCallId: 'c1', name: 'write', args: {}, summary: 's', risk: 'write' }), ev(perm('p1', 'c1'))]);
    expect(tool(t, 'c1').state).toBe('running');
    t = applyEvent(t, ev({ type: 'permission_resolved', requestId: 'p1', toolCallId: 'c1', decision: 'deny', feedback: 'no' }));
    expect(tool(t, 'c1').permission).toMatchObject({ decision: 'deny', feedback: 'no' });
    let d = applyEvent(emptyTranscript(), ev(perm('p2', 'c2')));
    d = applyEvent(d, ev({ type: 'permission_resolved', requestId: 'p2', toolCallId: 'c2', decision: 'deny' }));
    expect(tool(d, 'c2').state).toBe('denied');
  });

  it('tracks ask_user', () => {
    let t = applyEvent(emptyTranscript(), ev({ type: 'ask_user', requestId: 'q1', toolCallId: 'c1', question: 'Which?', options: ['a', 'b'], allowMultiple: false }));
    expect(t.pendingQuestion?.requestId).toBe('q1');
    expect(tool(t, 'c1').question).toMatchObject({ question: 'Which?', answered: false });
    t = applyEvent(t, ev({ type: 'ask_user_resolved', requestId: 'q1', toolCallId: 'c1', answer: 'a', cancelled: false }));
    expect(t.pendingQuestion).toBeNull();
    expect(tool(t, 'c1').question).toMatchObject({ answer: 'a', answered: true });
  });

  it('keeps the profile and model a sub-agent runs with', () => {
    const t = applyEvents(emptyTranscript(), [
      ev({ type: 'tool_call_started', toolCallId: 'c1', name: 'agent', args: { prompt: 'p', profile: 'reviewer' }, summary: 'Sub-agent', risk: 'read' }),
      ev({ type: 'subagent_started', subagentId: 'sub1', toolCallId: 'c1', description: 'Review', prompt: 'p', depth: 1, profile: 'reviewer', model: 'small' }),
      ev({ type: 'subagent_started', subagentId: 'sub2', toolCallId: 'c1', description: 'Plain', prompt: 'q', depth: 1 }),
    ]);
    const [reviewer, plain] = tool(t, 'c1').subagents;
    expect(reviewer).toMatchObject({ id: 'sub1', profile: 'reviewer', model: 'small' });
    expect(plain).not.toHaveProperty('profile');
  });

  it('nests sub-agents, and sub-sub-agents, inside the tool call that spawned them', () => {
    let t = applyEvents(emptyTranscript(), [
      ev({ type: 'tool_call_started', toolCallId: 'c1', name: 'agent', args: { prompt: 'p' }, summary: 'Sub-agent', risk: 'read' }),
      ev({ type: 'subagent_started', subagentId: 'sub1', toolCallId: 'c1', description: 'Child', prompt: 'p', depth: 1 }),
      ev({ type: 'text_delta', messageId: 'sm1', text: 'child says' }, 'sub1', 'root'),
      ev({ type: 'tool_call_started', toolCallId: 'sc1', name: 'agent', args: {}, summary: '', risk: 'read' }, 'sub1', 'root'),
      ev({ type: 'subagent_started', subagentId: 'sub2', toolCallId: 'sc1', description: 'Grandchild', prompt: 'q', depth: 2 }, 'sub1', 'root'),
      ev({ type: 'text_delta', messageId: 'gm1', text: 'deep' }, 'sub2', 'sub1'),
      ev(perm('gp', 'gc1'), 'sub2', 'sub1'),
    ]);
    expect(t.items).toHaveLength(1);
    const child = tool(t, 'c1').subagents[0]!;
    expect(child).toMatchObject({ id: 'sub1', description: 'Child', done: false });
    expect((child.transcript.items[0] as AssistantItem).text).toBe('child says');
    const grand = tool(child.transcript, 'sc1').subagents[0]!;
    expect((grand.transcript.items[0] as AssistantItem).text).toBe('deep');
    expect(grand.transcript.pendingPermissions).toHaveLength(1);
    expect(Object.keys(t.subs).sort()).toEqual(['sub1', 'sub2']);
    expect(t.lastSeq).toBeLessThan(seq);

    t = applyEvent(t, ev({ type: 'subagent_finished', subagentId: 'sub2', toolCallId: 'sc1', ok: true, status: 'completed', report: 'done deep', usage, durationMs: 5 }, 'sub1', 'root'));
    t = applyEvent(t, ev({ type: 'subagent_finished', subagentId: 'sub1', toolCallId: 'c1', ok: false, status: 'error', report: 'failed', usage, durationMs: 9 }));
    const child2 = tool(t, 'c1').subagents[0]!;
    expect(child2).toMatchObject({ done: true, ok: false, status: 'error', report: 'failed' });
    expect(tool(child2.transcript, 'sc1').subagents[0]).toMatchObject({ done: true, ok: true, report: 'done deep' });
    expect(tool(child2.transcript, 'sc1').subagents[0]!.transcript.pendingPermissions).toEqual([]);
  });

  it('ignores events of unknown sub-agents', () => {
    const t0 = applyEvent(emptyTranscript(), ev({ type: 'turn_started', turn: 1 }));
    const t1 = applyEvent(t0, ev({ type: 'text_delta', messageId: 'x', text: 'ghost' }, 'ghost', 'root'));
    expect(t1.items).toEqual([]);
  });

  it('records status, usage, queue, retry, todos, title, mode, compaction and errors', () => {
    let t = applyEvents(emptyTranscript(), [
      ev({ type: 'permission_mode_changed', mode: 'ask' }),
      ev({ type: 'status_changed', status: 'thinking', previous: 'idle' }),
      ev({ type: 'queue_position', position: 3, source: 'server' }),
      ev({ type: 'llm_retry', attempt: 2, delayMs: 500, reason: 'HTTP 503' }),
    ]);
    expect(t).toMatchObject({ queuePosition: 3, queueSource: 'server', retry: { attempt: 2 }, mode: 'ask', status: 'thinking' });
    expect(activityLine(t)).toMatch(/queue position 3/);
    expect(t.items).toHaveLength(0);
    t = applyEvent(t, ev({ type: 'text_delta', messageId: 'm', text: 'x' }));
    expect(t.queuePosition).toBeNull();
    expect(t.retry).toBeNull();
    t = applyEvents(t, [
      ev({ type: 'queue_position', position: 0, source: 'server' }),
      ev({ type: 'usage', last: usage, total: usage, totalWithSubagents: usage, contextTokens: 900, contextWindow: 16384 }),
      ev({ type: 'todo_updated', todos: [{ id: '1', content: 'a', status: 'pending' }] }),
      ev({ type: 'session_title', title: 'Nice title' }),
      ev({ type: 'turn_started', turn: 4 }),
      ev({ type: 'permission_mode_changed', mode: 'bypass' }),
      ev({ type: 'context_compacted', reason: 'threshold', beforeTokens: 12000, afterTokens: 3000, removedMessages: 14, summary: 's' }),
      ev({ type: 'error', message: 'boom', code: 'http', fatal: true }),
    ]);
    expect(t).toMatchObject({ queuePosition: null, contextTokens: 3000, contextWindow: 16384, title: 'Nice title', turn: 4, mode: 'bypass', compactions: 1 });
    expect(t.todos).toHaveLength(1);
    const notices = t.items.filter((i) => i.kind === 'notice');
    expect(notices.map((n) => (n as { icon: string }).icon)).toEqual(['mode', 'compact', 'error']);
    expect(notices[1]).toMatchObject({ title: 'Conversation compacted', detail: expect.stringContaining('12k → 3.0k tokens') });
    expect(notices[2]).toMatchObject({ tone: 'danger', detail: 'boom (http)' });
  });

  it('follows a new root agent id after a resume', () => {
    let t = applyEvent(emptyTranscript(), ev({ type: 'turn_started', turn: 1 }));
    const e = { ...ev({ type: 'text_delta', messageId: 'm', text: 'again' }), agentId: 'root2', rootAgentId: 'root2' } as HarnessEvent;
    t = applyEvent(t, e);
    expect(t.rootAgentId).toBe('root2');
    expect((t.items[0] as AssistantItem).text).toBe('again');
  });

  it('never mutates its input', () => {
    let t = freeze(emptyTranscript());
    const events = [
      ev({ type: 'user_message', messageId: 'u', text: 'x', imageCount: 0, steered: true }),
      ev({ type: 'text_delta', messageId: 'm', text: 'a' }),
      ev({ type: 'tool_call_started', toolCallId: 'c1', name: 'agent', args: {}, summary: '', risk: 'read' }),
      ev({ type: 'subagent_started', subagentId: 's', toolCallId: 'c1', description: 'd', prompt: 'p', depth: 1 }),
      ev({ type: 'text_delta', messageId: 'sm', text: 'b' }, 's', 'root'),
      ev(perm('p', 'c2')),
      ev({ type: 'tool_call_progress', toolCallId: 'c1', stream: 'stdout', chunk: 'z' }),
      ev({ type: 'subagent_finished', subagentId: 's', toolCallId: 'c1', ok: true, status: 'completed', report: 'r', usage, durationMs: 1 }),
      ev({ type: 'tool_call_finished', toolCallId: 'c1', name: 'agent', ok: true, output: 'r', imageCount: 0, durationMs: 1, outcome: 'ok' }),
    ];
    for (const e of events) t = freeze(applyEvent(t, freeze(e)));
    expect(() => freeze(settleTranscript(t))).not.toThrow();
    expect(t.items.length).toBeGreaterThan(3);
  });

  it('settles an interrupted transcript', () => {
    const t = applyEvents(emptyTranscript(), [
      ev({ type: 'status_changed', status: 'running_tools', previous: 'thinking' }),
      ev({ type: 'text_delta', messageId: 'm', text: 'partial' }),
      ev({ type: 'tool_call_started', toolCallId: 'c1', name: 'bash', args: {}, summary: '', risk: 'exec' }),
      ev({ type: 'tool_call_started', toolCallId: 'c2', name: 'agent', args: {}, summary: '', risk: 'read' }),
      ev({ type: 'subagent_started', subagentId: 's', toolCallId: 'c2', description: 'd', prompt: 'p', depth: 1 }),
      ev({ type: 'tool_call_started', toolCallId: 'sc', name: 'bash', args: {}, summary: '', risk: 'exec' }, 's', 'root'),
      ev(perm('p', 'c3')),
      ev({ type: 'ask_user', requestId: 'q', toolCallId: 'c4', question: '?', options: [], allowMultiple: false }),
      ev({ type: 'queue_position', position: 2, source: 'server' }),
    ]);
    const s = settleTranscript(t);
    expect(s.status).toBe('aborted');
    expect(s.items[0]).toMatchObject({ streaming: false, interrupted: true });
    expect(tool(s, 'c1').state).toBe('interrupted');
    expect(tool(s, 'c2').subagents[0]).toMatchObject({ done: true, ok: false });
    expect(tool(tool(s, 'c2').subagents[0]!.transcript, 'sc').state).toBe('interrupted');
    expect(tool(s, 'c3').permission?.decision).toBe('deny');
    expect(tool(s, 'c4').question).toMatchObject({ answered: true, cancelled: true });
    expect(s).toMatchObject({ pendingPermissions: [], pendingQuestion: null, queuePosition: null });
    expect(settleTranscript(s)).toBe(s);
    const done = applyEvent(emptyTranscript(), ev({ type: 'status_changed', status: 'done', previous: 'streaming' }));
    expect(settleTranscript(done)).toBe(done);
  });

  it('classifies events and statuses', () => {
    expect(isEphemeral(ev({ type: 'text_delta', messageId: 'm', text: 'x' }))).toBe(true);
    expect(isEphemeral(ev({ type: 'tool_call_progress', toolCallId: 'c', stream: 'stdout', chunk: '' }))).toBe(true);
    expect(isEphemeral(ev({ type: 'message_done', messageId: 'm', message: { role: 'assistant', content: '' }, finishReason: null, interrupted: false }))).toBe(false);
    expect(isEphemeral(ev({ type: 'permission_requested' }))).toBe(false);
    expect(isBusy('running_tools')).toBe(true);
    expect(isBusy('done')).toBe(false);
    expect(activityLine(emptyTranscript())).toBe('');
  });
});

// UI-21: the desktop keeps only the most recently opened transcripts (never the one on screen or a running one).
describe('transcript cache', () => {
  it('drops the least recently opened beyond the limit, except protected ones', () => {
    let recent: string[] = [];
    for (const id of ['a', 'b', 'c', 'd']) recent = touchRecent(recent, id);
    recent = touchRecent(recent, 'a');
    expect(recent).toEqual(['a', 'd', 'c', 'b']);
    expect(transcriptsToEvict(recent, ['a', 'b', 'c', 'd'], new Set(), 2)).toEqual(['c', 'b']);
    expect(transcriptsToEvict(recent, ['a', 'b', 'c', 'd'], new Set(['b']), 2)).toEqual(['c']);
    expect(transcriptsToEvict(recent, ['a', 'b'], new Set(), 8)).toEqual([]);
  });
});
