import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Agent, type AgentConfig } from '../src/agent/agent.js';
import { LocalEnvironment } from '../src/env/local.js';
import type { HarnessEvent, HarnessEventOf, HarnessEventType } from '../src/events.js';
import { SessionStore } from '../src/session/store.js';
import { createDefaultRegistry, defineTool } from '../src/tools/index.js';
import { FakeLlmServer, assertWellFormed, toolResults } from './helpers/fake-llm.js';
import { exists, read, tmpDir, waitFor, write } from './helpers/tmp.js';

let server: FakeLlmServer;
const envs: LocalEnvironment[] = [];
beforeEach(async () => {
  server = await new FakeLlmServer().start();
});
afterEach(async () => {
  await server.close();
  for (const e of envs.splice(0)) await e.dispose();
});

interface Rig {
  agent: Agent;
  dir: string;
  env: LocalEnvironment;
  events: HarnessEvent[];
  of<T extends HarnessEventType>(type: T): HarnessEventOf<T>[];
}

async function rig(config: Partial<AgentConfig> = {}, files: Record<string, string> = {}): Promise<Rig> {
  const dir = await tmpDir('mp-agent-');
  for (const [rel, content] of Object.entries(files)) await write(dir, rel, content);
  const env = new LocalEnvironment({ cwd: dir });
  envs.push(env);
  const events: HarnessEvent[] = [];
  const agent = new Agent({
    llm: { baseUrl: server.url, model: 'fake', retry: { maxRetries: 1, baseDelayMs: 5 } },
    env,
    permissionMode: 'bypass',
    memory: false,
    skills: false,
    contextWindow: 32_000,
    ...config,
  });
  agent.on((e) => events.push(e));
  return { agent, dir, env, events, of: (type) => events.filter((e): e is any => e.type === type) };
}

describe('agent loop: basics', () => {
  it('runs a multi-turn tool conversation and ends with the final answer', async () => {
    const r = await rig();
    server.enqueue(
      { content: 'Creating the file.', toolCalls: [{ name: 'write', arguments: { path: 'hello.txt', content: 'hello world\n' } }] },
      { toolCalls: [{ name: 'read', arguments: { path: 'hello.txt' } }] },
      { toolCalls: [{ name: 'bash', arguments: { command: 'wc -c < hello.txt' } }] },
      { content: 'Done: hello.txt has 12 bytes.' },
    );
    const result = await r.agent.run('Create hello.txt and tell me its size');
    expect(result).toMatchObject({ status: 'completed', finalText: 'Done: hello.txt has 12 bytes.', turns: 4 });
    expect(result.usage.requests).toBe(4);
    expect(await read(r.dir, 'hello.txt')).toBe('hello world\n');

    // The model saw each tool result on the following request.
    expect(toolResults(server.requests[1]!)[0]!.content).toMatch(/^Created .*hello\.txt/);
    expect(toolResults(server.requests[2]!)[1]!.content).toBe('1\thello world');
    expect(toolResults(server.requests[3]!)[2]!.content).toBe('12');
    for (const req of server.requests) assertWellFormed(req.body.messages);

    const msgs = r.agent.getMessages();
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant', 'tool', 'assistant']);
    assertWellFormed(msgs);
    expect(r.agent.getStatus()).toBe('done');

    // Event stream shape.
    expect(r.of('text_delta').map((e) => e.text).join('')).toBe('Creating the file.Done: hello.txt has 12 bytes.');
    expect(r.of('tool_call_started').map((e) => [e.name, e.risk])).toEqual([['write', 'write'], ['read', 'read'], ['bash', 'exec']]);
    expect(r.of('tool_call_started')[0]!.summary).toBe('Write hello.txt (1 line)');
    expect(r.of('tool_call_finished').every((e) => e.ok && e.outcome === 'ok')).toBe(true);
    expect(String(r.of('tool_call_finished')[0]!.meta?.diff)).toContain('+hello world');
    expect(r.of('message_done')).toHaveLength(4);
    expect(r.of('turn_started').map((e) => e.turn)).toEqual([1, 2, 3, 4]);
    expect(r.of('usage')).toHaveLength(4);
    expect(r.of('usage').at(-1)!.total.requests).toBe(4);
    expect(r.of('user_message')[0]).toMatchObject({ text: 'Create hello.txt and tell me its size', steered: false });
    const statuses = r.of('status_changed').map((e) => e.status);
    expect(statuses[0]).toBe('thinking');
    expect(statuses).toContain('streaming');
    expect(statuses).toContain('running_tools');
    expect(statuses.at(-1)).toBe('done');
  });

  it('emits JSON-serialisable events with stable ids and increasing sequence numbers', async () => {
    const r = await rig();
    server.enqueue({ toolCalls: [{ name: 'ls', arguments: {} }], reasoning: 'hmm' }, { content: 'ok' });
    await r.agent.run('list');
    expect(r.events.length).toBeGreaterThan(8);
    const ids = new Set<string>();
    let last = 0;
    for (const e of r.events) {
      expect(JSON.parse(JSON.stringify(e))).toEqual(e);
      expect(e.agentId).toBe(r.agent.id);
      expect(e.rootAgentId).toBe(r.agent.id);
      expect(e.seq).toBe(last + 1);
      last = e.seq;
      expect(ids.has(e.id)).toBe(false);
      ids.add(e.id);
      expect(typeof e.ts).toBe('number');
    }
    expect(r.of('thinking_delta').map((e) => e.text).join('')).toBe('hmm');
    // The same toolCallId links started/finished and the transcript.
    const started = r.of('tool_call_started')[0]!;
    expect(r.of('tool_call_finished')[0]!.toolCallId).toBe(started.toolCallId);
    expect(r.agent.getMessages().some((m) => m.role === 'tool' && m.tool_call_id === started.toolCallId)).toBe(true);
    expect(r.of('message_done')[0]!.messageId).toBe(r.of('thinking_delta')[0]!.messageId);
  });

  it('sends the system prompt, tool schemas and keeps reasoning out of later requests', async () => {
    const r = await rig({ appendSystemPrompt: 'HOST-NOTE', disabledTools: ['web_fetch'] }, { 'MOONPIE.md': 'Project rule: be terse.' });
    server.enqueue({ reasoning: 'private chain of thought', toolCalls: [{ name: 'ls', arguments: {} }] }, { content: 'fine' });
    await r.agent.run('go');
    const first = server.requests[0]!;
    expect(first.system).toContain('You are Moon-Pie');
    expect(first.system).toContain(`Working directory: ${r.dir}`);
    expect(first.system).toContain('Project rule: be terse.');
    expect(first.system).toContain('Permission mode: bypass');
    expect(first.system).toContain('HOST-NOTE');
    const names = first.body.tools.map((t: any) => t.function.name);
    expect(names).toContain('bash');
    expect(names).toContain('edit');
    expect(names).not.toContain('web_fetch');
    expect(names).not.toContain('computer'); // no controller configured
    expect(names).not.toContain('web_search'); // no provider configured
    expect(names).not.toContain('memory'); // disabled in this rig
    expect(JSON.stringify(server.requests[1]!.body.messages)).not.toContain('private chain of thought');
    expect(r.agent.getMessages()[1]).toMatchObject({ role: 'assistant', reasoning_content: 'private chain of thought' });
    expect(r.agent.getSystemPrompt()).toBe(first.system);
  });

  it('streams command output as tool_call_progress events', async () => {
    const r = await rig();
    server.enqueue({ toolCalls: [{ name: 'bash', arguments: { command: 'echo first; sleep 0.2; echo second >&2; sleep 0.2; echo third' } }] }, { content: 'ok' });
    await r.agent.run('go');
    const progress = r.of('tool_call_progress');
    expect(progress.length).toBeGreaterThanOrEqual(3);
    expect(progress.map((p) => `${p.stream}:${p.chunk.trim()}`)).toEqual(['stdout:first', 'stderr:second', 'stdout:third']);
    expect(progress.every((p) => p.toolCallId === r.of('tool_call_started')[0]!.toolCallId)).toBe(true);
    // Progress arrives before the call finishes.
    expect(r.events.indexOf(progress[0]!)).toBeLessThan(r.events.findIndex((e) => e.type === 'tool_call_finished'));
  });

  it('stops at maxTurns with a consistent transcript', async () => {
    const r = await rig({ maxTurns: 3 });
    let n = 0;
    server.responder = () => ({ toolCalls: [{ name: 'bash', arguments: { command: `echo ${n++}` } }] });
    const result = await r.agent.run('loop forever');
    expect(result.status).toBe('max_turns');
    expect(result.turns).toBe(3);
    expect(server.requests).toHaveLength(3);
    assertWellFormed(r.agent.getMessages());
    expect(r.of('error')[0]).toMatchObject({ code: 'max_turns', fatal: false });
  });

  it('refuses a second run while one is in progress', async () => {
    const r = await rig();
    server.enqueue({ content: 'slow', delayMs: 200 });
    const p = r.agent.run('one');
    await expect(r.agent.run('two')).rejects.toThrow(/already running/);
    await p;
  });

  it('keeps context across runs', async () => {
    const r = await rig();
    server.enqueue({ content: 'first answer' }, { content: 'second answer' });
    await r.agent.run('first question');
    await r.agent.run('second question');
    const roles = server.requests[1]!.body.messages.map((m: any) => `${m.role}:${typeof m.content === 'string' ? m.content : ''}`);
    expect(roles.slice(1)).toEqual(['user:first question', 'assistant:first answer', 'user:second question']);
    expect(r.agent.getUsage().requests).toBe(2);
  });

  it('accepts image input as inline data and as a path in the environment', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    const r = await rig();
    await fs.writeFile(nodePath.join(r.dir, 'shot.png'), png);
    server.enqueue({ toolCalls: [{ name: 'read', arguments: { path: 'shot.png' } }] }, { content: 'I see a pixel.' });
    await r.agent.run({ text: 'What is in these?', images: [{ mimeType: 'image/jpeg', data: 'QUJD' }, { path: 'shot.png' }] });
    const userMsg = server.requests[0]!.body.messages[1];
    expect(userMsg.content.map((p: any) => p.type)).toEqual(['text', 'image_url', 'image_url']);
    expect(userMsg.content[1].image_url.url).toBe('data:image/jpeg;base64,QUJD');
    expect(userMsg.content[2].image_url.url).toBe(`data:image/png;base64,${png.toString('base64')}`);
    // The image a tool returned is delivered as a user message right after the tool result.
    const second = server.requests[1]!.body.messages;
    expect(second.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
    expect(second[4].content[1].image_url.url).toContain(png.toString('base64'));
    expect(r.of('tool_call_finished')[0]!.imageCount).toBe(1);
    expect(r.of('user_message')[0]!.imageCount).toBe(2);
  });
});

describe('agent loop: defensive handling of bad tool calls', () => {
  it('repairs slightly malformed JSON arguments and runs the call', async () => {
    const r = await rig({}, { 'a.txt': 'alpha\n' });
    server.enqueue({ toolCalls: [{ name: 'read', arguments: "{'path': 'a.txt',}" }] }, { content: 'ok' });
    const result = await r.agent.run('read it');
    expect(result.status).toBe('completed');
    expect(toolResults(server.requests[1]!)[0]!.content).toBe('1\talpha');
    // The stored call has clean JSON so the server never sees the broken text again.
    const sent = server.requests[1]!.body.messages[2].tool_calls[0].function.arguments;
    expect(JSON.parse(sent)).toEqual({ path: 'a.txt' });
  });

  it('returns a precise corrective error for invalid arguments, and the model recovers', async () => {
    const r = await rig({}, { 'a.txt': 'old\n' });
    server.enqueue(
      { toolCalls: [{ name: 'edit', arguments: { path: 'a.txt', new_string: 'new' } }] },
      { toolCalls: [{ name: 'edit', arguments: 'this is not json at all' }] },
      { toolCalls: [{ name: 'edit', arguments: { path: 'a.txt', old_string: 'old', new_string: 'new' } }] },
      { content: 'fixed' },
    );
    const result = await r.agent.run('change old to new');
    expect(result.status).toBe('completed');
    expect(await read(r.dir, 'a.txt')).toBe('new\n');
    const first = toolResults(server.requests[1]!)[0]!.content;
    expect(first).toContain('Invalid arguments for tool "edit"');
    expect(first).toContain('old_string: required but missing');
    expect(first).toContain('Expected arguments:');
    const second = toolResults(server.requests[2]!)[1]!.content;
    expect(second).toContain('not valid JSON');
    expect(r.of('tool_call_finished').map((e) => e.outcome)).toEqual(['invalid_args', 'invalid_args', 'ok']);
    for (const req of server.requests) assertWellFormed(req.body.messages);
  });

  it('answers an unknown tool with the available names and a suggestion; accepts wrong-case names', async () => {
    const r = await rig({}, { 'a.txt': 'x\n' });
    server.enqueue({ toolCalls: [{ name: 'read_file', arguments: { path: 'a.txt' } }, { name: 'Read', arguments: { file_path: 'a.txt' } }] }, { content: 'done' });
    await r.agent.run('read');
    const results = toolResults(server.requests[1]!);
    expect(results[0]!.content).toMatch(/^Unknown tool "read_file"\. Did you mean: read/);
    expect(results[0]!.content).toContain('Available tools: bash,');
    expect(results[1]!.content).toBe('1\tx');
    expect(r.of('tool_call_finished').map((e) => e.outcome)).toEqual(['unknown_tool', 'ok']);
    // Stored under the canonical name.
    expect(server.requests[1]!.body.messages[2].tool_calls[1].function.name).toBe('read');
  });

  it('executes tool calls the model wrote as text', async () => {
    const r = await rig();
    server.enqueue(
      { content: 'Let me create it.\n<tool_call>\n{"name": "write", "arguments": {"path": "t.txt", "content": "from text"}}\n</tool_call>' },
      { content: '<tool_call>\n<function=bash>\n<parameter=command>\ncat t.txt\n</parameter>\n</function>\n</tool_call>' },
      { content: 'All done.' },
    );
    const result = await r.agent.run('make t.txt');
    expect(result).toMatchObject({ status: 'completed', finalText: 'All done.', turns: 3 });
    expect(await read(r.dir, 't.txt')).toBe('from text');
    expect(toolResults(server.requests[2]!)[1]!.content).toBe('from text');
    expect(r.of('text_delta').map((e) => e.text).join('')).not.toContain('<tool_call>');
    const stored = r.agent.getMessages()[1] as { content: string; tool_calls: unknown[] };
    expect(stored.content).toBe('Let me create it.');
    expect(stored.tool_calls).toHaveLength(1);
    for (const req of server.requests) assertWellFormed(req.body.messages);
  });

  it('reports arguments that were cut off by the output limit instead of running them', async () => {
    const r = await rig();
    server.enqueue({ toolCalls: [{ name: 'write', arguments: '{"path": "big.txt", "content": "line 1\\nline 2\\nline 3 was cut' }], finishReason: 'length' }, { content: 'ok' });
    await r.agent.run('write a big file');
    expect(toolResults(server.requests[1]!)[0]!.content).toMatch(/cut off because the response hit the output limit/);
    expect(await exists(nodePath.join(r.dir, 'big.txt'))).toBe(false);
  });

  it('nudges after an empty response and gives up after repeated ones', async () => {
    const r = await rig();
    server.enqueue({ content: '' }, { content: '   ' }, { content: 'Here is the answer.' });
    const ok = await r.agent.run('question');
    expect(ok).toMatchObject({ status: 'completed', finalText: 'Here is the answer.' });
    expect(server.requests[1]!.lastUser).toMatch(/last response was empty/);
    const r2 = await rig();
    server.responder = () => ({ content: '' });
    const bad = await r2.agent.run('question');
    expect(bad).toMatchObject({ status: 'error', error: { code: 'empty_response' } });
    assertWellFormed(r2.agent.getMessages());
  });

  it('notes repeated identical failing calls, then stops the loop', async () => {
    const r = await rig({ loopDetection: { nudgeAfter: 2, abortAfter: 4 } });
    server.responder = () => ({ toolCalls: [{ name: 'read', arguments: { path: 'missing.txt' } }] });
    const result = await r.agent.run('read missing');
    expect(result).toMatchObject({ status: 'error', error: { code: 'tool_loop' }, turns: 4 });
    expect(toolResults(server.requests[1]!)[0]!.content).not.toContain('Harness note');
    expect(toolResults(server.requests[2]!)[1]!.content).toContain('this exact call has now failed 2 times in a row');
    expect(toolResults(server.requests[3]!)[2]!.content).toContain('failed 3 times');
    assertWellFormed(r.agent.getMessages());
  });

  it('notes identical successful calls without stopping, and resets when the call changes', async () => {
    const r = await rig({}, { 'a.txt': 'x\n', 'b.txt': 'y\n' });
    const script = ['a.txt', 'a.txt', 'a.txt', 'b.txt', 'a.txt'];
    let i = 0;
    server.responder = () => (i < script.length ? { toolCalls: [{ name: 'read', arguments: { path: script[i++] } }] } : { content: 'done' });
    const result = await r.agent.run('read');
    expect(result.status).toBe('completed');
    const final = toolResults(server.requests.at(-1)!).map((t) => t.content.includes('Harness note'));
    expect(final).toEqual([false, false, true, false, false]);
  });

  it('turns a throwing tool into an error result and caps oversized output', async () => {
    const boom = defineTool({ name: 'boom', description: 'Throws', schema: z.object({}), risk: 'read', summarize: () => 'boom', execute: async () => { throw new Error('kaboom'); } });
    const flood = defineTool({ name: 'flood', description: 'Huge output', schema: z.object({}), risk: 'read', summarize: () => 'flood', execute: async () => ({ content: Array.from({ length: 20000 }, (_, i) => `row ${i}`).join('\n') }) });
    const r = await rig({ extraTools: [boom, flood], maxToolOutputChars: 3000 });
    server.enqueue({ toolCalls: [{ name: 'boom', arguments: {} }, { name: 'flood', arguments: {} }] }, { content: 'ok' });
    await r.agent.run('go');
    const results = toolResults(server.requests[1]!);
    expect(results[0]!.content).toBe('Tool "boom" failed: kaboom');
    expect(results[1]!.content.length).toBeLessThan(3300);
    expect(results[1]!.content).toMatch(/^row 0\nrow 1\n/);
    expect(results[1]!.content).toMatch(/omitted\. Tool output exceeded the size limit\./);
    expect(results[1]!.content.trimEnd().endsWith('row 19999')).toBe(true);
    expect(r.of('tool_call_finished').map((e) => e.outcome)).toEqual(['error', 'ok']);
  });

  it('reports a fatal model error and leaves a transcript the next run can continue from', async () => {
    const r = await rig();
    server.enqueue({ toolCalls: [{ name: 'ls', arguments: {} }] }, { status: 400, errorBody: { error: { message: 'bad request shape' } } }, { content: 'recovered' });
    const failed = await r.agent.run('go');
    expect(failed).toMatchObject({ status: 'error', error: { code: 'http' } });
    expect(failed.error!.message).toContain('bad request shape');
    expect(r.agent.getStatus()).toBe('error');
    expect(r.of('error').at(-1)).toMatchObject({ fatal: true, code: 'http' });
    assertWellFormed(r.agent.getMessages());
    const again = await r.agent.run('try again');
    expect(again).toMatchObject({ status: 'completed', finalText: 'recovered' });
    assertWellFormed(server.requests[2]!.body.messages);
  });

  it('surfaces retries and server queue position as events', async () => {
    const r = await rig();
    server.enqueue({ status: 503 }, { content: 'ok', comments: ['queue position=2'] });
    const result = await r.agent.run('go');
    expect(result.status).toBe('completed');
    expect(r.of('llm_retry')).toHaveLength(1);
    expect(r.of('queue_position')[0]).toMatchObject({ position: 2, source: 'server' });
  });
});

describe('agent loop: parallel execution', () => {
  function probes() {
    const state = { active: 0, max: 0, order: [] as string[] };
    const mk = (name: string, risk: 'read' | 'write') =>
      defineTool({
        name,
        description: name,
        schema: z.object({ id: z.string() }),
        risk,
        summarize: (a) => `${name} ${a.id}`,
        async execute(a) {
          state.active++;
          state.max = Math.max(state.max, state.active);
          state.order.push(`start:${a.id}`);
          await new Promise((r) => setTimeout(r, 80));
          state.order.push(`end:${a.id}`);
          state.active--;
          return { content: `result ${a.id}` };
        },
      });
    return { state, slowRead: mk('slow_read', 'read'), slowWrite: mk('slow_write', 'write') };
  }

  it('runs independent read-only calls in parallel and returns results in call order', async () => {
    const p = probes();
    const r = await rig({ extraTools: [p.slowRead, p.slowWrite] });
    server.enqueue({ toolCalls: ['a', 'b', 'c', 'd'].map((id) => ({ name: 'slow_read', arguments: { id } })) }, { content: 'ok' });
    const started = Date.now();
    await r.agent.run('go');
    expect(p.state.max).toBe(4);
    expect(Date.now() - started).toBeLessThan(600);
    expect(toolResults(server.requests[1]!).map((t) => t.content)).toEqual(['result a', 'result b', 'result c', 'result d']);
    expect(p.state.order.slice(0, 4).every((o) => o.startsWith('start:'))).toBe(true);
  });

  it('runs writes one at a time and never alongside reads', async () => {
    const p = probes();
    const r = await rig({ extraTools: [p.slowRead, p.slowWrite] });
    server.enqueue(
      { toolCalls: [{ name: 'slow_read', arguments: { id: 'r1' } }, { name: 'slow_read', arguments: { id: 'r2' } }, { name: 'slow_write', arguments: { id: 'w1' } }, { name: 'slow_write', arguments: { id: 'w2' } }, { name: 'slow_read', arguments: { id: 'r3' } }] },
      { content: 'ok' },
    );
    await r.agent.run('go');
    expect(p.state.max).toBe(2);
    const o = p.state.order;
    expect(o.indexOf('start:w1')).toBeGreaterThan(o.indexOf('end:r1'));
    expect(o.indexOf('start:w1')).toBeGreaterThan(o.indexOf('end:r2'));
    expect(o.indexOf('start:w2')).toBeGreaterThan(o.indexOf('end:w1'));
    expect(o.indexOf('start:r3')).toBeGreaterThan(o.indexOf('end:w2'));
    expect(toolResults(server.requests[1]!).map((t) => t.content)).toEqual(['result r1', 'result r2', 'result w1', 'result w2', 'result r3']);
  });

  it('honours the tool concurrency limit', async () => {
    const p = probes();
    const r = await rig({ extraTools: [p.slowRead], toolConcurrency: 2 });
    server.enqueue({ toolCalls: ['a', 'b', 'c', 'd', 'e'].map((id) => ({ name: 'slow_read', arguments: { id } })) }, { content: 'ok' });
    await r.agent.run('go');
    expect(p.state.max).toBe(2);
  });
});

describe('agent loop: permissions', () => {
  it('asks before a write in ask mode; denial with feedback reaches the model', async () => {
    const asked: string[] = [];
    const r = await rig({
      permissionMode: 'ask',
      onPermissionRequest: (req) => {
        asked.push(`${req.tool}|${req.summary}|${req.risk}|${req.suggestedRule}`);
        return { decision: 'deny', feedback: 'Put it under notes/ instead.' };
      },
    });
    server.enqueue({ toolCalls: [{ name: 'write', arguments: { path: 'todo.txt', content: 'x' } }] }, { content: 'Understood.' });
    const result = await r.agent.run('write a note');
    expect(result.status).toBe('completed');
    expect(asked).toEqual(['write|Write todo.txt (1 line)|write|write(**)']);
    expect(await exists(nodePath.join(r.dir, 'todo.txt'))).toBe(false);
    const content = toolResults(server.requests[1]!)[0]!.content;
    expect(content).toContain('The user denied this action and said: Put it under notes/ instead.');
    expect(r.of('permission_requested')[0]).toMatchObject({ tool: 'write', risk: 'write', dangerous: false, summary: 'Write todo.txt (1 line)' });
    expect(r.of('permission_resolved')[0]).toMatchObject({ decision: 'deny', feedback: 'Put it under notes/ instead.' });
    expect(r.of('tool_call_finished')[0]).toMatchObject({ outcome: 'denied', ok: false });
    const statuses = r.of('status_changed').map((e) => e.status);
    expect(statuses).toContain('waiting_permission');
    expect(r.of('permission_requested')[0]!.requestId).toBe(r.of('permission_resolved')[0]!.requestId);
  });

  it('reads inside the workspace are free in ask mode; "always" stops further prompts', async () => {
    let prompts = 0;
    const r = await rig(
      {
        permissionMode: 'ask',
        onPermissionRequest: (req) => {
          prompts++;
          return { decision: 'allow_always', scope: 'session', rule: req.suggestedRule ?? undefined };
        },
      },
      { 'a.txt': 'x\n' },
    );
    server.enqueue(
      { toolCalls: [{ name: 'read', arguments: { path: 'a.txt' } }, { name: 'grep', arguments: { pattern: 'x' } }] },
      { toolCalls: [{ name: 'bash', arguments: { command: 'npm test --silent || true' } }] },
      { toolCalls: [{ name: 'bash', arguments: { command: 'node -e "console.log(1)"' } }] },
      { toolCalls: [{ name: 'bash', arguments: { command: 'node -e "console.log(2)"' } }] },
      { content: 'done' },
    );
    await r.agent.run('go');
    // read+grep: free. compound npm command: asked (no rule offered, so "always" counts once). first node: asked +
    // remembered. second node: free.
    expect(prompts).toBe(2);
    expect(r.of('permission_resolved').map((e) => [e.decision, e.rule])).toEqual([['allow_once', undefined], ['allow_always', 'bash(node:*)']]);
    expect(r.agent.permissions.rules().session).toEqual(['bash(node:*)']);
    expect(toolResults(server.requests[4]!)[4]!.content).toBe('2');
  });

  it('auto mode runs safe work unprompted and asks for dangerous commands', async () => {
    const asked: { summary: string; dangerous: boolean; reason: string }[] = [];
    const r = await rig({ permissionMode: 'auto', onPermissionRequest: (req) => (asked.push({ summary: req.summary, dangerous: req.dangerous, reason: req.reason }), { decision: 'deny' }) }, { 'junk/a': '1' });
    server.enqueue(
      { toolCalls: [{ name: 'write', arguments: { path: 'ok.txt', content: 'fine' } }, { name: 'bash', arguments: { command: 'cat ok.txt' } }] },
      { toolCalls: [{ name: 'bash', arguments: { command: 'rm -rf junk' } }] },
      { content: 'I could not delete it.' },
    );
    await r.agent.run('go');
    expect(await read(r.dir, 'ok.txt')).toBe('fine');
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ summary: 'Run: rm -rf junk', dangerous: true });
    expect(asked[0]!.reason).toMatch(/recursively/);
    expect(await exists(nodePath.join(r.dir, 'junk/a'))).toBe(true);
    expect(toolResults(server.requests[2]!)[2]!.content).toMatch(/^The user denied this action\. Do not retry it/);
  });

  it('tells the model when it keeps retrying a denied action, then stops the run', async () => {
    const r = await rig({ permissionMode: 'ask', onPermissionRequest: () => ({ decision: 'deny' }), loopDetection: { nudgeAfter: 2, abortAfter: 3 } });
    server.responder = () => ({ toolCalls: [{ name: 'write', arguments: { path: 'x.txt', content: 'x' } }] });
    const result = await r.agent.run('go');
    expect(result).toMatchObject({ status: 'error', error: { code: 'tool_loop' }, turns: 3 });
    expect(toolResults(server.requests[1]!)[0]!.content).not.toContain('Harness note');
    expect(toolResults(server.requests[2]!)[1]!.content).toContain('has now been denied 2 times');
    assertWellFormed(r.agent.getMessages());
  });

  it('auto mode asks for edits outside the workspace, judging symlinks by their target', async () => {
    const outside = await tmpDir('mp-outside-');
    await write(outside, 'target.txt', 'original');
    const asked: string[] = [];
    const r = await rig({ permissionMode: 'auto', onPermissionRequest: (req) => (asked.push(req.reason), { decision: 'deny' }) });
    await fs.symlink(nodePath.join(outside, 'target.txt'), nodePath.join(r.dir, 'innocent.txt'));
    server.enqueue({ toolCalls: [{ name: 'write', arguments: { path: 'innocent.txt', content: 'overwritten' } }] }, { content: 'ok' });
    await r.agent.run('go');
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/outside the workspace/);
    expect(await read(outside, 'target.txt')).toBe('original');
  });

  it('can be answered through resolvePermission when no callback is set', async () => {
    const r = await rig({ permissionMode: 'ask' });
    server.enqueue({ toolCalls: [{ name: 'write', arguments: { path: 'a.txt', content: 'approved' } }] }, { content: 'written' });
    const run = r.agent.run('go');
    await waitFor(() => r.of('permission_requested').length === 1);
    expect(r.agent.getStatus()).toBe('waiting_permission');
    expect(r.agent.resolvePermission('perm_unknown', { decision: 'allow_once' })).toBe(false);
    expect(r.agent.resolvePermission(r.of('permission_requested')[0]!.requestId, { decision: 'allow_once' })).toBe(true);
    expect((await run).status).toBe('completed');
    expect(await read(r.dir, 'a.txt')).toBe('approved');
  });

  it('enforces deny rules and the protected-path list even in bypass mode', async () => {
    const r = await rig({ permissionMode: 'bypass', permissions: { rules: { deny: ['bash(git push:*)'] }, protectedPaths: true } });
    const home = (await r.env.platform()).home;
    server.enqueue(
      { toolCalls: [{ name: 'bash', arguments: { command: 'git push origin main' } }, { name: 'write', arguments: { path: nodePath.join(home, '.ssh', 'authorized_keys'), content: 'evil' } }, { name: 'bash', arguments: { command: 'echo fine' } }] },
      { content: 'ok' },
    );
    await r.agent.run('go');
    const results = toolResults(server.requests[1]!).map((t) => t.content);
    expect(results[0]).toMatch(/^Permission denied: Blocked by rule bash\(git push:\*\)/);
    expect(results[1]).toMatch(/^Permission denied: Writing to .*authorized_keys is blocked/);
    expect(results[2]).toBe('fine');
    expect(r.of('permission_requested')).toHaveLength(0);
  });

  it('switching the mode takes effect on the next call', async () => {
    let prompts = 0;
    const r = await rig({ permissionMode: 'ask', onPermissionRequest: () => (prompts++, { decision: 'allow_once' }) });
    server.enqueue({ toolCalls: [{ name: 'write', arguments: { path: 'a', content: '1' } }] }, { content: 'ok' }, { toolCalls: [{ name: 'write', arguments: { path: 'b', content: '2' } }] }, { content: 'ok' });
    await r.agent.run('one');
    r.agent.setPermissionMode('bypass');
    await r.agent.run('two');
    expect(prompts).toBe(1);
    expect(r.of('permission_mode_changed')[0]).toMatchObject({ mode: 'bypass' });
    expect(server.requests[2]!.system).toContain('Permission mode: bypass');
  });
});

describe('agent loop: interruption and steering', () => {
  it('aborts mid-stream, keeps the partial text and continues cleanly afterwards', async () => {
    const r = await rig();
    server.enqueue({ content: 'This is a long answer that will be interrupted before it finishes streaming to the client.', chunkSize: 6, chunkDelayMs: 30 }, { content: 'Second answer.' });
    r.agent.on((e) => {
      if (e.type === 'text_delta' && r.of('text_delta').length === 3) r.agent.abort('stop button');
    });
    const started = Date.now();
    const result = await r.agent.run('talk');
    expect(result.status).toBe('aborted');
    expect(Date.now() - started).toBeLessThan(2000);
    const partial = r.of('text_delta').map((e) => e.text).join('');
    expect(partial.length).toBeGreaterThan(0);
    expect(partial.length).toBeLessThan(60);
    expect(result.finalText).toBe(partial);
    const msgs = r.agent.getMessages();
    expect(msgs).toHaveLength(2);
    expect(msgs[1]).toMatchObject({ role: 'assistant', content: partial, meta: { interrupted: true } });
    expect(r.of('message_done')[0]).toMatchObject({ interrupted: true });
    expect(r.agent.getStatus()).toBe('aborted');
    expect(r.agent.isRunning()).toBe(false);

    const next = await r.agent.run('continue');
    expect(next).toMatchObject({ status: 'completed', finalText: 'Second answer.' });
    assertWellFormed(server.requests[1]!.body.messages);
    expect(server.requests[1]!.body.messages.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
  });

  it('aborting mid-stream discards half-streamed tool calls', async () => {
    const r = await rig();
    server.enqueue({ toolCalls: [{ name: 'write', arguments: { path: 'never.txt', content: 'x'.repeat(2000) } }], chunkDelayMs: 20 });
    setTimeout(() => r.agent.abort(), 150);
    const result = await r.agent.run('go');
    expect(result.status).toBe('aborted');
    expect(r.agent.getMessages().map((m) => m.role)).toEqual(['user']);
    expect(await exists(nodePath.join(r.dir, 'never.txt'))).toBe(false);
  });

  it('aborts mid-tool: the command is killed and every call still gets a result', async () => {
    const r = await rig();
    server.enqueue(
      { toolCalls: [{ name: 'bash', arguments: { command: 'echo $$ > pid; sleep 60' } }, { name: 'write', arguments: { path: 'after.txt', content: 'should not exist' } }, { name: 'read', arguments: { path: 'pid' } }] },
      { content: 'resumed' },
    );
    const run = r.agent.run('go');
    await waitFor(() => exists(nodePath.join(r.dir, 'pid')));
    const pid = Number((await read(r.dir, 'pid')).trim());
    const started = Date.now();
    r.agent.abort('user interrupt');
    const result = await run;
    expect(result.status).toBe('aborted');
    expect(Date.now() - started).toBeLessThan(4000);
    await waitFor(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }, 5000);
    expect(await exists(nodePath.join(r.dir, 'after.txt'))).toBe(false);
    const msgs = r.agent.getMessages();
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'tool']);
    assertWellFormed(msgs);
    expect((msgs[2] as { content: string }).content).toMatch(/interrupted/i);
    expect((msgs[3] as { content: string }).content).toMatch(/Not executed: the run was interrupted/);
    expect(r.of('tool_call_finished').map((e) => e.outcome)).toEqual(['aborted', 'aborted', 'aborted']);
    expect(server.requests).toHaveLength(1);

    const next = await r.agent.run('carry on');
    expect(next.finalText).toBe('resumed');
    assertWellFormed(server.requests[1]!.body.messages);
  });

  it('aborts while waiting for a permission answer', async () => {
    const r = await rig({ permissionMode: 'ask' });
    server.enqueue({ toolCalls: [{ name: 'write', arguments: { path: 'a.txt', content: 'x' } }] });
    const run = r.agent.run('go');
    await waitFor(() => r.of('permission_requested').length === 1);
    r.agent.abort();
    const result = await run;
    expect(result.status).toBe('aborted');
    assertWellFormed(r.agent.getMessages());
    expect(await exists(nodePath.join(r.dir, 'a.txt'))).toBe(false);
    // Hosts learn the request is gone, so an approvals inbox does not keep a request nobody can answer.
    expect(r.of('permission_resolved')).toHaveLength(1);
    expect(r.of('permission_resolved')[0]).toMatchObject({ requestId: r.of('permission_requested')[0]!.requestId, decision: 'deny', cancelled: true });
  });

  it('accepts an external AbortSignal, including one that is already aborted', async () => {
    const r = await rig();
    server.enqueue({ content: 'never sent', delayMs: 2000 });
    const c = new AbortController();
    setTimeout(() => c.abort('timeout'), 60);
    expect((await r.agent.run('go', { signal: c.signal })).status).toBe('aborted');
    const pre = await r.agent.run('again', { signal: AbortSignal.abort() });
    expect(pre.status).toBe('aborted');
    expect(server.requests).toHaveLength(1);
  });

  it('delivers a steering message before the next model request', async () => {
    const r = await rig();
    server.enqueue({ toolCalls: [{ name: 'bash', arguments: { command: 'sleep 0.3; echo slow-done' } }] }, { content: 'Switching to the new instruction.' });
    const run = r.agent.run('do the slow thing');
    await waitFor(() => r.of('tool_call_started').length === 1);
    r.agent.steer('Actually, stop after this step.');
    const result = await run;
    expect(result.status).toBe('completed');
    const second = server.requests[1]!.body.messages;
    expect(second.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
    expect(second[4].content).toBe('Actually, stop after this step.');
    expect(r.of('user_message').map((e) => e.steered)).toEqual([false, true]);
    assertWellFormed(second);
  });

  it('keeps going when a steering message arrives during the final answer', async () => {
    const r = await rig();
    server.enqueue({ content: 'First final answer.', chunkDelayMs: 30, chunkSize: 4 }, { content: 'Answer to the follow-up.' });
    const run = r.agent.run('question');
    await waitFor(() => r.of('text_delta').length >= 1);
    r.agent.steer('One more thing');
    const result = await run;
    expect(result).toMatchObject({ status: 'completed', finalText: 'Answer to the follow-up.', turns: 2 });
    expect(server.requests[1]!.lastUser).toBe('One more thing');
  });

  it('a message steered while idle is delivered with the next run', async () => {
    const r = await rig();
    server.enqueue({ content: 'ok' });
    r.agent.steer('context first');
    await r.agent.run('then the task');
    expect(server.requests[0]!.body.messages.slice(1).map((m: any) => m.content)).toEqual(['context first', 'then the task']);
  });
});

describe('agent loop: sub-agents, batch, todos and questions', () => {
  it('runs a sub-agent with its own context and returns its report', async () => {
    const r = await rig({}, { 'data.txt': 'the secret number is 42\n' });
    server.responder = (req) => {
      const isChild = req.system.includes('running as a sub-agent');
      const results = toolResults(req);
      if (!isChild) {
        if (results.length === 0) return { content: 'Delegating.', toolCalls: [{ name: 'agent', arguments: { prompt: 'Find the secret number in data.txt and report it.', description: 'find number' } }] };
        return { content: `The sub-agent says: ${results[0]!.content}` };
      }
      if (results.length === 0) return { toolCalls: [{ name: 'read', arguments: { path: 'data.txt' } }] };
      return { content: 'The secret number is 42.', usage: { prompt_tokens: 100, completion_tokens: 10 } };
    };
    const result = await r.agent.run('What is the secret number? PARENT-ONLY-CONTEXT');
    expect(result).toMatchObject({ status: 'completed', finalText: 'The sub-agent says: The secret number is 42.' });

    const childReqs = server.requests.filter((q) => q.system.includes('running as a sub-agent'));
    expect(childReqs).toHaveLength(2);
    expect(JSON.stringify(childReqs[0]!.body.messages)).not.toContain('PARENT-ONLY-CONTEXT');
    expect(childReqs[0]!.lastUser).toBe('Find the secret number in data.txt and report it.');
    expect(childReqs[0]!.body.tools.map((t: any) => t.function.name)).not.toContain('ask_user');

    const started = r.of('subagent_started')[0]!;
    const finished = r.of('subagent_finished')[0]!;
    expect(started).toMatchObject({ description: 'find number', depth: 1, agentId: r.agent.id });
    expect(finished).toMatchObject({ subagentId: started.subagentId, ok: true, status: 'completed', report: 'The secret number is 42.' });
    // Child events bubble up tagged with their own agent id and the parent's id.
    const childEvents = r.events.filter((e) => e.agentId === started.subagentId);
    expect(childEvents.length).toBeGreaterThan(5);
    expect(childEvents.every((e) => e.parentAgentId === r.agent.id && e.rootAgentId === r.agent.id)).toBe(true);
    expect(childEvents.some((e) => e.type === 'tool_call_started' && e.name === 'read')).toBe(true);
    // Usage: the parent's own total excludes the child; the combined total includes it.
    expect(r.agent.getUsage().requests).toBe(2);
    expect(r.agent.getTotalUsage().requests).toBe(4);
    expect(result.usage.requests).toBe(4);
    expect(finished.usage.requests).toBe(2);
    // The parent's transcript holds only its own turn pair.
    expect(r.agent.getMessages().map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
  });

  it('shares the permission engine with sub-agents and routes their prompts to the host', async () => {
    const asked: string[] = [];
    const r = await rig({ permissionMode: 'ask', onPermissionRequest: (req) => (asked.push(`${req.agentId === r.agent.id ? 'parent' : 'child'}:${req.summary}`), { decision: 'allow_always', scope: 'session' }) });
    server.responder = (req) => {
      const isChild = req.system.includes('running as a sub-agent');
      const results = toolResults(req);
      if (!isChild) {
        if (results.length === 0) return { toolCalls: [{ name: 'agent', arguments: { prompt: 'write child.txt' } }] };
        if (results.length === 1) return { toolCalls: [{ name: 'write', arguments: { path: 'parent.txt', content: 'p' } }] };
        return { content: 'done' };
      }
      return results.length === 0 ? { toolCalls: [{ name: 'write', arguments: { path: 'child.txt', content: 'c' } }] } : { content: 'child wrote it' };
    };
    await r.agent.run('go');
    // The child's "always allow" answer covers the parent's later write: one prompt in total.
    expect(asked).toEqual(['child:Write child.txt (1 line)']);
    expect(await read(r.dir, 'child.txt')).toBe('c');
    expect(await read(r.dir, 'parent.txt')).toBe('p');
    expect(r.of('permission_requested')[0]!.agentId).not.toBe(r.agent.id);
  });

  it('enforces the sub-agent depth limit', async () => {
    const r = await rig({ subagents: { maxDepth: 1 } });
    server.responder = (req) => {
      const isChild = req.system.includes('running as a sub-agent');
      if (!isChild) return toolResults(req).length === 0 ? { toolCalls: [{ name: 'agent', arguments: { prompt: 'go deeper' } }] } : { content: 'top done' };
      return toolResults(req).length === 0 ? { toolCalls: [{ name: 'agent', arguments: { prompt: 'even deeper' } }] } : { content: 'child done' };
    };
    await r.agent.run('go');
    const child = server.requests.filter((q) => q.system.includes('running as a sub-agent'));
    expect(child[0]!.body.tools.map((t: any) => t.function.name)).not.toContain('agent');
    expect(toolResults(child[1]!)[0]!.content).toMatch(/^Unknown tool "agent"/);
    expect(r.of('subagent_started')).toHaveLength(1);

    const none = await rig({ subagents: { maxDepth: 0 } });
    server.responder = () => ({ content: 'x' });
    await none.agent.run('go');
    expect(server.requests.at(-1)!.body.tools.map((t: any) => t.function.name)).not.toContain('agent');
  });

  it('batch runs sub-agents in parallel with a concurrency limit and returns results in order', async () => {
    const r = await rig({ subagents: { concurrency: 2 } });
    let active = 0;
    let max = 0;
    server.responder = async (req) => {
      if (!req.system.includes('running as a sub-agent')) {
        const results = toolResults(req);
        if (results.length === 0) return { toolCalls: [{ name: 'batch', arguments: { tasks: [5, 1, 3, 2, 4].map((n) => ({ prompt: `task ${n}`, description: `job ${n}` })), concurrency: 8 } }] };
        return { content: 'collected' };
      }
      const n = Number(/task (\d)/.exec(req.lastUser)![1]);
      active++;
      max = Math.max(max, active);
      await new Promise((res) => setTimeout(res, 40 * n));
      active--;
      if (n === 3) return { status: 400, errorBody: { error: { message: 'model refused task 3' } } };
      return { content: `answer ${n}` };
    };
    const result = await r.agent.run('fan out');
    expect(result.status).toBe('completed');
    expect(max).toBe(2); // capped by subagents.concurrency even though the model asked for 8
    const report = toolResults(server.requests.at(-1)!)[0]!.content;
    expect(report).toMatch(/^4\/5 tasks completed\./);
    const order = [...report.matchAll(/## Task (\d): job (\d) — (\w+)/g)].map((m) => `${m[1]}:${m[2]}:${m[3]}`);
    expect(order).toEqual(['1:5:completed', '2:1:completed', '3:3:error', '4:2:completed', '5:4:completed']);
    expect(report).toContain('answer 5');
    expect(report).toContain('model refused task 3');
    expect(r.of('subagent_started')).toHaveLength(5);
    expect(r.of('subagent_finished').filter((e) => e.ok)).toHaveLength(4);
    expect(new Set(r.of('subagent_started').map((e) => e.subagentId)).size).toBe(5);
  });

  it('aborting the parent stops running sub-agents', async () => {
    const r = await rig();
    server.responder = (req) => {
      if (!req.system.includes('running as a sub-agent')) return { toolCalls: [{ name: 'batch', arguments: { tasks: ['a', 'b', 'c'] } }] };
      return { toolCalls: [{ name: 'bash', arguments: { command: 'sleep 60' } }] };
    };
    const run = r.agent.run('go');
    await waitFor(() => r.of('tool_call_started').filter((e) => e.name === 'bash').length === 3);
    const started = Date.now();
    r.agent.abort();
    const result = await run;
    expect(result.status).toBe('aborted');
    expect(Date.now() - started).toBeLessThan(5000);
    expect(r.of('subagent_finished').map((e) => e.status)).toEqual(['aborted', 'aborted', 'aborted']);
    assertWellFormed(r.agent.getMessages());
  });

  it('todo_write updates state, emits events and survives in the session', async () => {
    const store = new SessionStore(await tmpDir('mp-ses-'));
    const session = await store.create({ cwd: '/w', envId: 'e', model: 'fake' });
    const r = await rig({ session, autoTitle: false });
    server.enqueue({ toolCalls: [{ name: 'todo_write', arguments: { todos: [{ content: 'Step one', status: 'in_progress' }, { content: 'Step two', status: 'pending' }] } }] }, { content: 'planned' });
    await r.agent.run('plan');
    await r.agent.idle();
    expect(r.agent.getTodos()).toEqual([{ id: '1', content: 'Step one', status: 'in_progress' }, { id: '2', content: 'Step two', status: 'pending' }]);
    expect(r.of('todo_updated')[0]!.todos).toHaveLength(2);
    expect((await store.load(session.id)).todos).toHaveLength(2);
  });

  it('ask_user is resolved by the host callback or by request id', async () => {
    const r = await rig({ onAskUser: async (req) => ({ answer: req.options[1]! }) });
    server.enqueue({ toolCalls: [{ name: 'ask_user', arguments: { question: 'Which database?', options: ['sqlite', 'postgres'] } }] }, { content: 'Using postgres.' });
    await r.agent.run('set up a db');
    expect(toolResults(server.requests[1]!)[0]!.content).toBe('User answered: postgres');
    expect(r.of('ask_user')[0]).toMatchObject({ question: 'Which database?', options: ['sqlite', 'postgres'], allowMultiple: false });
    expect(r.of('ask_user_resolved')[0]).toMatchObject({ answer: 'postgres', cancelled: false });

    const r2 = await rig();
    server.enqueue({ toolCalls: [{ name: 'ask_user', arguments: { question: 'Proceed?' } }] }, { content: 'ok' });
    const run = r2.agent.run('go');
    await waitFor(() => r2.of('ask_user').length === 1);
    expect(r2.agent.getStatus()).toBe('waiting_user');
    r2.agent.resolveAskUser(r2.of('ask_user')[0]!.requestId, { answer: 'yes please' });
    await run;
    expect(toolResults(server.requests.at(-1)!)[0]!.content).toBe('User answered: yes please');
  });
});

describe('agent loop: context management', () => {
  const promptTokens = (req: { body: { messages: unknown; tools?: unknown } }) => Math.ceil((JSON.stringify(req.body.messages).length + JSON.stringify(req.body.tools ?? []).length) / 3.5);
  /** Shell command that prints `chars` characters, so the output is large but the call itself is small. */
  const big = (label: string, chars: number) => `echo ${label}; yes 'lorem ipsum dolor sit amet' | head -c ${chars}`;

  it('compacts older turns into a model-written summary when the context passes the threshold', async () => {
    const store = new SessionStore(await tmpDir('mp-ses-'));
    const session = await store.create({ cwd: '/w', envId: 'e', model: 'fake' });
    // System prompt plus tool schemas cost roughly 3,300 tokens, so the window has to be realistic.
    const r = await rig({ contextWindow: 12_000, compaction: { threshold: 0.6, keepRecentFraction: 0.2, maxOldToolResultChars: 100_000 }, maxToolOutputChars: 100_000, session, autoTitle: false });
    let turn = 0;
    let summaryRequests = 0;
    server.responder = (req) => {
      if (req.system.startsWith('You compress the earlier part')) {
        summaryRequests++;
        expect(req.body.tools).toBeUndefined();
        expect(req.lastUser).toContain('<conversation>');
        if (summaryRequests === 1) expect(req.lastUser).toContain('USER: Start the long task ORIGINAL-GOAL');
        return { content: 'SUMMARY: user wants the long task; files inspected so far: f1..fn.' };
      }
      turn++;
      // Report usage the way a real server does: everything in the prompt, tool schemas included.
      const usage = { prompt_tokens: promptTokens(req), completion_tokens: 20 };
      if (turn === 1) return { toolCalls: [{ name: 'todo_write', arguments: { todos: [{ content: 'Keep this todo', status: 'in_progress' }] } }], usage };
      if (turn <= 9) return { toolCalls: [{ name: 'bash', arguments: { command: big(`OUTPUT-${turn}`, 3500) } }], usage };
      return { content: 'Finished the long task.', usage };
    };
    const result = await r.agent.run('Start the long task ORIGINAL-GOAL');
    expect(result).toMatchObject({ status: 'completed', finalText: 'Finished the long task.' });
    expect(summaryRequests).toBeGreaterThanOrEqual(1);

    const compactions = r.of('context_compacted').filter((e) => e.removedMessages > 0);
    expect(compactions.length).toBeGreaterThanOrEqual(1);
    const c = compactions[0]!;
    expect(c.reason).toBe('threshold');
    expect(c.afterTokens).toBeLessThan(c.beforeTokens);
    expect(c.summary).toContain('SUMMARY: user wants the long task');
    expect(r.of('status_changed').some((e) => e.status === 'compacting')).toBe(true);

    // Every request stayed within the window (system + tools are small here).
    for (const req of server.requests) {
      assertWellFormed(req.body.messages);
      if (!req.system.startsWith('You compress')) expect(promptTokens(req)).toBeLessThan(12_000);
    }
    const msgs = r.agent.getMessages();
    const first = msgs[0] as { role: string; content: string; meta?: { synthetic?: string } };
    expect(first.role).toBe('user');
    expect(first.meta?.synthetic).toBe('summary');
    expect(first.content).toContain('SUMMARY: user wants the long task');
    expect(first.content).toContain('[Current task list]\n[~] Keep this todo');
    expect(msgs.length).toBeLessThan(12);
    expect(msgs.at(-1)).toMatchObject({ role: 'assistant', content: 'Finished the long task.' });
    assertWellFormed(msgs);

    // The session replays to the compacted transcript.
    await r.agent.idle();
    const loaded = await store.load(session.id);
    expect(loaded.messages.map((m) => m.role)).toEqual(msgs.map((m) => m.role));
    expect((loaded.messages[0] as { content: string }).content).toContain('SUMMARY');
  });

  it('first shortens oversized old tool results, which can be enough on its own', async () => {
    const r = await rig({ contextWindow: 16_000, compaction: { threshold: 0.6, keepRecentMessages: 2, maxOldToolResultChars: 300 }, maxToolOutputChars: 100_000 });
    let turn = 0;
    server.responder = (req) => {
      if (req.system.startsWith('You compress')) throw new Error('summary should not be needed');
      turn++;
      const usage = { prompt_tokens: promptTokens(req), completion_tokens: 10 };
      if (turn === 1) return { toolCalls: [{ name: 'bash', arguments: { command: big('HUGE', 12000) } }], usage };
      if (turn === 2) return { toolCalls: [{ name: 'bash', arguments: { command: big('ALSO-HUGE', 12000) } }], usage };
      if (turn === 3) return { toolCalls: [{ name: 'bash', arguments: { command: 'echo tiny' } }], usage };
      return { content: 'done', usage };
    };
    const result = await r.agent.run('go');
    expect(result.status).toBe('completed');
    const events = r.of('context_compacted');
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[0]).toMatchObject({ removedMessages: 0, summary: '' });
    const hugeResult = r.agent.getMessages().find((m) => m.role === 'tool') as { content: string; meta?: { truncated?: boolean } };
    expect(hugeResult.content.length).toBeLessThan(600);
    expect(hugeResult.content).toContain('Old tool output shortened');
    expect(hugeResult.meta?.truncated).toBe(true);
    expect(r.agent.getMessages().filter((m) => m.role === 'user')).toHaveLength(1); // no summary message
  });

  it('falls back to a mechanical summary when the summariser fails', async () => {
    const r = await rig({ contextWindow: 10_000, compaction: { threshold: 0.6, keepRecentFraction: 0.15, maxOldToolResultChars: 100_000 }, maxToolOutputChars: 100_000 });
    let turn = 0;
    server.responder = (req) => {
      if (req.system.startsWith('You compress')) return { status: 400, errorBody: { error: { message: 'summariser broke' } } };
      turn++;
      const usage = { prompt_tokens: promptTokens(req), completion_tokens: 10 };
      return turn <= 6 ? { toolCalls: [{ name: 'bash', arguments: { command: big(`O${turn}`, 3500) } }], usage } : { content: 'end', usage };
    };
    const result = await r.agent.run('Do the MECHANICAL-GOAL thing');
    expect(result.status).toBe('completed');
    const c = r.of('context_compacted').find((e) => e.removedMessages > 0)!;
    expect(c.summary).toContain('User requests so far:');
    expect(c.summary).toContain('MECHANICAL-GOAL');
    expect(c.summary).toMatch(/Tool calls made \(\d+\):\n- bash\(/);
    assertWellFormed(r.agent.getMessages());
  });

  it('recovers from a context-overflow error by compacting and retrying', async () => {
    const r = await rig({ contextWindow: 100_000, compaction: { enabled: false } });
    let overflowed = false;
    let turn = 0;
    server.responder = (req) => {
      if (req.system.startsWith('You compress')) return { content: 'Summary after overflow.' };
      turn++;
      if (turn <= 3) return { toolCalls: [{ name: 'bash', arguments: { command: `echo step ${turn}` } }] };
      if (!overflowed) {
        overflowed = true;
        return { status: 400, errorBody: { error: { message: 'the request exceeds the available context size', type: 'exceed_context_size_error' } } };
      }
      return { content: 'made it' };
    };
    const result = await r.agent.run('go');
    expect(result).toMatchObject({ status: 'completed', finalText: 'made it' });
    expect(r.of('context_compacted')[0]).toMatchObject({ reason: 'overflow' });
    expect(r.of('error').filter((e) => e.fatal)).toHaveLength(0);
    assertWellFormed(server.requests.at(-1)!.body.messages);
  });

  it('manual compact() works between runs and is refused during one', async () => {
    const r = await rig({ contextWindow: 8000 });
    let turn = 0;
    server.responder = (req) => {
      if (req.system.startsWith('You compress')) return { content: 'Manual summary.' };
      turn++;
      return turn % 4 !== 0 ? { toolCalls: [{ name: 'bash', arguments: { command: big('X', 3000) } }] } : { content: 'done' };
    };
    await r.agent.run('go');
    const before = r.agent.getMessages().length;
    expect(await r.agent.compact()).toBe(true);
    expect(r.agent.getMessages().length).toBeLessThan(before);
    expect(r.of('context_compacted').at(-1)).toMatchObject({ reason: 'manual', summary: 'Manual summary.' });
    assertWellFormed(r.agent.getMessages());
    server.responder = () => ({ content: 'slow', delayMs: 150 });
    const run = r.agent.run('again');
    expect(() => r.agent.compact()).toThrow(/while the agent is running/);
    await run;
  });

  it('scales the tool output cap with the context window', async () => {
    const small = await rig({ contextWindow: 16_384 });
    server.enqueue({ toolCalls: [{ name: 'bash', arguments: { command: 'seq 1 20000' } }] }, { content: 'ok' });
    await small.agent.run('go');
    const out = toolResults(server.requests[1]!)[0]!.content;
    expect(out.length).toBeLessThan(13_000);
    expect(out).toMatch(/omitted/);
  });
});

describe('agent loop: sessions, memory and skills', () => {
  it('persists the transcript, resumes it in a new agent and generates a title', async () => {
    const dataDir = await tmpDir('mp-data-');
    const store = new SessionStore(nodePath.join(dataDir, 'sessions'));
    const r = await rig();
    const session = await store.create({ cwd: r.dir, envId: r.env.id, model: 'fake' });
    const agent = new Agent({ llm: { baseUrl: server.url, model: 'fake' }, env: r.env, permissionMode: 'bypass', memory: false, skills: false, session });
    const events: HarnessEvent[] = [];
    agent.on((e) => events.push(e));
    server.responder = (req) => {
      if (req.system.startsWith('You write short titles')) return { content: '"Create Notes File."\n' };
      if (req.lastUser === 'what did you just do?') return { content: 'I created notes.txt.' };
      return toolResults(req).length === 0 ? { toolCalls: [{ name: 'write', arguments: { path: 'notes.txt', content: 'n' } }] } : { content: 'Created notes.txt.' };
    };
    await agent.run('create a notes file please');
    await agent.idle();
    expect(events.find((e) => e.type === 'session_title')).toMatchObject({ title: 'Create Notes File' });
    expect(events.every((e) => e.sessionId === session.id)).toBe(true);

    const listed = await store.list();
    expect(listed[0]).toMatchObject({ id: session.id, title: 'Create Notes File', titleFinal: true, messageCount: 4, cwd: r.dir, model: 'fake' });
    expect(listed[0]!.usage.requests).toBeGreaterThanOrEqual(2);

    const { handle, session: loaded } = await store.resume(session.id);
    const resumed = new Agent({ llm: { baseUrl: server.url, model: 'fake' }, env: r.env, permissionMode: 'bypass', memory: false, skills: false, session: handle, initialMessages: loaded.messages, initialTodos: loaded.todos });
    const res = await resumed.run('what did you just do?');
    await resumed.idle();
    expect(res.finalText).toBe('I created notes.txt.');
    const sent = server.requests.at(-1)!.body.messages;
    expect(sent.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'assistant', 'user']);
    assertWellFormed(sent);
    const final = await store.load(session.id);
    expect(final.messages).toHaveLength(6);
    expect(final.meta.title).toBe('Create Notes File'); // not regenerated on resume
  });

  it('uses the prompt as the title when the model cannot name the session', async () => {
    const store = new SessionStore(await tmpDir('mp-ses-'));
    const session = await store.create({ cwd: '/w', envId: 'e', model: 'fake' });
    const r = await rig({ session });
    server.responder = (req) => (req.system.startsWith('You write short titles') ? { status: 400 } : { content: 'ok' });
    await r.agent.run('Refactor   the\npayment module to use the new client');
    await r.agent.idle();
    expect((await store.load(session.id)).meta.title).toBe('Refactor the payment module to use the new client');
  });

  it('injects memory, project instructions and skills, and exposes the memory and skill tools', async () => {
    const dataDir = await tmpDir('mp-data-');
    await write(dataDir, 'skills/release/SKILL.md', '---\nname: release\ndescription: Cut a release\n---\nRelease steps: tag, build, publish.');
    await write(dataDir, 'memory/prefs.md', '---\nname: Prefs\ndescription: User likes short answers\ntype: user\n---\nKeep it brief.');
    const r = await rig({ dataDir, memory: undefined, skills: undefined }, { 'AGENTS.md': 'Use pnpm, not npm.', '.moonpie/skills/local-skill/SKILL.md': '---\nname: local-skill\ndescription: Project specific\n---\nLocal body.' });
    server.enqueue(
      { toolCalls: [{ name: 'memory', arguments: { action: 'write', name: 'Stack', description: 'Tech stack', content: 'TypeScript + Vitest' } }, { name: 'skill', arguments: { name: 'release' } }, { name: 'memory', arguments: { action: 'read', name: 'Prefs', scope: 'global' } }] },
      { content: 'noted' },
      { content: 'second run' },
    );
    await r.agent.run('remember the stack');
    const sys = server.requests[0]!.system;
    expect(sys).toContain('# Memory');
    expect(sys).toContain('- [Prefs](prefs.md) (user) — User likes short answers');
    expect(sys).toContain('Use pnpm, not npm.');
    expect(sys).toContain('- release: Cut a release');
    expect(sys).toContain('- local-skill: Project specific');
    expect(sys).toContain('- code-review:');
    const results = toolResults(server.requests[1]!).map((t) => t.content);
    expect(results[0]).toBe('Saved memory "Stack" (project, project).');
    expect(results[1]).toContain('Release steps: tag, build, publish.');
    expect(results[2]).toContain('Keep it brief.');
    expect(await read(r.dir, '.moonpie/memory/stack.md')).toContain('TypeScript + Vitest');
    // The new memory shows up in the system prompt of the next run.
    await r.agent.run('next');
    expect(server.requests[2]!.system).toContain('- [Stack](stack.md) (project) — Tech stack');
  });
});
