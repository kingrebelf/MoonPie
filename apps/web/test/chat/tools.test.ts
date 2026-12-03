import { describe, expect, it, vi } from 'vitest';
import type { ChatToolCallRecord } from '../../src/pages/chat/lib/model';
import { DEFAULT_SAMPLING, buildChatRequest, effectiveSystemPrompt } from '../../src/pages/chat/lib/request';
import {
  MAX_TOOL_ROUNDS, TOOL_RESULT_LIMIT, WEB_TOOLS, clip, expandAssistant, formatFetch, formatSearch, parseArgs, runTool, toolLoop, type ToolBackend,
} from '../../src/pages/chat/lib/tools';
import { toolAccess } from '../../src/pages/chat/lib/capabilities';

const live = new AbortController().signal;
const backend = (over: Partial<ToolBackend> = {}): ToolBackend => ({
  search: async (query) => ({ query, provider: 'test', results: [{ title: 'Ovens', url: 'https://example.com/ovens', snippet: 'About ovens.' }] }),
  fetch: async (url) => ({ url, status: 200, content_type: 'text/html; charset=utf-8', truncated: false, text: 'Page text' }),
  ...over,
});
const call = (name: string, args: unknown, extra: Partial<ChatToolCallRecord> = {}): ChatToolCallRecord => ({ id: `call_${name}`, name, arguments: typeof args === 'string' ? args : JSON.stringify(args), ...extra });

describe('tool definitions and formatting', () => {
  it('offers exactly web_search and web_fetch as OpenAI functions', () => {
    expect(WEB_TOOLS.map((t) => t.function.name)).toEqual(['web_search', 'web_fetch']);
    for (const t of WEB_TOOLS) expect(t.type).toBe('function');
  });
  it('clips long results and says how much was left out', () => {
    const long = 'x'.repeat(TOOL_RESULT_LIMIT + 1234);
    const out = clip(long);
    expect(out.startsWith('x'.repeat(TOOL_RESULT_LIMIT))).toBe(true);
    expect(out).toContain('1,234 more characters');
    expect(clip('short')).toBe('short');
  });
  it('formats search results as a numbered list and a fetch with its status line', () => {
    expect(formatSearch({ query: 'q', provider: 'p', results: [{ title: 'A', url: 'https://a', snippet: 's' }, { title: 'B', url: 'https://b', snippet: '' }] })).toBe('1. A\n   https://a\n   s\n2. B\n   https://b');
    expect(formatSearch({ query: 'q', provider: 'p', results: [] })).toBe('No results for "q".');
    expect(formatFetch({ url: 'https://a', status: 200, content_type: 'text/html; charset=utf-8', truncated: true, text: ' body \n' })).toBe('https://a (HTTP 200, text/html, cut short by the server)\n\nbody');
  });
  it('parses arguments, refusing anything that is not a JSON object', () => {
    expect(parseArgs('{"a":1}')).toEqual({ a: 1 });
    expect(parseArgs('')).toEqual({});
    expect(parseArgs('[1]')).toBeNull();
    expect(parseArgs('{"a":')).toBeNull();
  });
});

describe('runTool', () => {
  it('runs a search and a fetch through the backend', async () => {
    const b = backend();
    expect((await runTool(call('web_search', { query: ' ovens ' }), b, live)).result).toContain('1. Ovens');
    const fetched = await runTool(call('web_fetch', { url: 'https://example.com/a' }), b, live);
    expect(fetched.error).toBeUndefined();
    expect(fetched.result).toContain('Page text');
  });
  it('turns a failure into a result the model can read, never a throw', async () => {
    const b = backend({ fetch: async () => { throw new Error('refused to fetch: loopback address'); } });
    const out = await runTool(call('web_fetch', { url: 'http://127.0.0.1/health' }), b, live);
    expect(out.error).toBe('refused to fetch: loopback address');
    expect(JSON.parse(out.result)).toEqual({ error: 'refused to fetch: loopback address' });
  });
  it('rejects bad arguments and unknown tools without calling the backend', async () => {
    const search = vi.fn();
    const fetch = vi.fn();
    const b = { search, fetch } as unknown as ToolBackend;
    expect((await runTool(call('web_search', {}), b, live)).error).toMatch(/query/);
    expect((await runTool(call('web_fetch', { url: 'file:///etc/passwd' }), b, live)).error).toMatch(/http/);
    expect((await runTool(call('web_fetch', '{"url":'), b, live)).error).toMatch(/JSON/);
    expect((await runTool(call('shell', { cmd: 'ls' }), b, live)).error).toMatch(/no tool named "shell"/);
    expect(search).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it('rethrows when the run was stopped', async () => {
    const ctrl = new AbortController();
    const b = backend({ search: async () => { ctrl.abort(); throw new Error('aborted'); } });
    await expect(runTool(call('web_search', { query: 'x' }), b, ctrl.signal)).rejects.toThrow('aborted');
  });
});

describe('toolLoop', () => {
  it('ends after one round when the model calls no tool', async () => {
    const round = vi.fn(async () => ({ finish: 'stop', calls: [] }));
    const res = await toolLoop({ round, execute: vi.fn(), skip: vi.fn(), signal: live });
    expect(res).toEqual({ rounds: 1, finish: 'stop', limited: false, repairs: 0 });
    expect(round).toHaveBeenCalledWith(0, true);
  });
  it('runs the calls of a round in order, then asks the model again', async () => {
    const order: string[] = [];
    const round = vi.fn(async (n: number) => (n === 0 ? { finish: 'tool_calls', calls: [call('web_search', { query: 'a' }, { id: 'c1' }), call('web_fetch', { url: 'https://a' }, { id: 'c2' })] } : { finish: 'stop', calls: [] }));
    const res = await toolLoop({ round, execute: async (c) => { order.push(c.id); }, skip: vi.fn(), signal: live });
    expect(order).toEqual(['c1', 'c2']);
    expect(res).toEqual({ rounds: 2, finish: 'stop', limited: false, repairs: 0 });
  });
  it('is bounded: after the limit one more round runs with tools switched off', async () => {
    const offered: boolean[] = [];
    const round = async (_n: number, offer: boolean) => { offered.push(offer); return { finish: offer ? 'tool_calls' : 'stop', calls: offer ? [call('web_search', { query: 'again' })] : [] }; };
    const execute = vi.fn(async () => {});
    const res = await toolLoop({ round, execute, skip: vi.fn(), signal: live });
    expect(offered).toEqual([...Array.from({ length: MAX_TOOL_ROUNDS }, () => true), false]);
    expect(execute).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS);
    expect(res).toEqual({ rounds: MAX_TOOL_ROUNDS + 1, finish: 'stop', limited: true, repairs: 0 });
  });
  it('skips calls beyond the per-round limit with a reason', async () => {
    const calls = Array.from({ length: 6 }, (_, i) => call('web_search', { query: `q${i}` }, { id: `c${i}` }));
    const round = async (n: number) => (n === 0 ? { finish: 'tool_calls', calls } : { finish: 'stop', calls: [] });
    const execute = vi.fn(async () => {});
    const skip = vi.fn();
    await toolLoop({ round, execute, skip, signal: live, maxCallsPerRound: 4 });
    expect(execute).toHaveBeenCalledTimes(4);
    expect(skip.mock.calls.map((c) => (c[0] as ChatToolCallRecord).id)).toEqual(['c4', 'c5']);
    expect(skip.mock.calls[0]?.[2]).toMatch(/Only 4 tool calls/);
  });
  it('stops between calls when aborted and does not ask the model again', async () => {
    const ctrl = new AbortController();
    const round = vi.fn(async () => ({ finish: 'tool_calls', calls: [call('web_search', { query: 'a' }, { id: 'c1' }), call('web_search', { query: 'b' }, { id: 'c2' })] }));
    const execute = vi.fn(async () => { ctrl.abort(); });
    await toolLoop({ round, execute, skip: vi.fn(), signal: ctrl.signal });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(round).toHaveBeenCalledTimes(1);
  });
  it('lets a transport error of a round reach the caller', async () => {
    await expect(toolLoop({ round: async () => { throw new Error('boom'); }, execute: vi.fn(), skip: vi.fn(), signal: live })).rejects.toThrow('boom');
  });
});

describe('replaying an answer that used tools', () => {
  const answer = {
    content: 'Let me look.The page says ok.',
    rounds: [12],
    toolCalls: [call('web_fetch', { url: 'https://a' }, { id: 'c1', round: 0, at: 12, result: 'https://a (HTTP 200, text/plain)\n\nok' })],
  };
  it('expands to assistant(tool_calls) → tool → assistant when tools are on', () => {
    expect(expandAssistant(answer, true)).toEqual([
      { role: 'assistant', content: 'Let me look.', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'web_fetch', arguments: '{"url":"https://a"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'https://a (HTTP 200, text/plain)\n\nok' },
      { role: 'assistant', content: 'The page says ok.' },
    ]);
  });
  it('is plain text when tools are off, and when a call never got a result', () => {
    expect(expandAssistant(answer, false)).toEqual([{ role: 'assistant', content: 'Let me look.The page says ok.' }]);
    const stopped = { content: 'Let me look.', rounds: [12], toolCalls: [call('web_fetch', { url: 'https://a' }, { id: 'c1', round: 0 })] };
    expect(expandAssistant(stopped, true)).toEqual([{ role: 'assistant', content: 'Let me look.' }]);
    expect(expandAssistant({ content: '  ' }, true)).toEqual([]);
  });
  it('uses null content for a round that only called a tool', () => {
    const silent = { content: 'Done.', rounds: [0], toolCalls: [call('web_search', { query: 'q' }, { id: 'c1', round: 0, at: 0, result: 'r' })] };
    const out = expandAssistant(silent, true);
    expect(out[0]).toMatchObject({ role: 'assistant', content: null });
    expect(out[2]).toEqual({ role: 'assistant', content: 'Done.' });
  });
  it('builds a request that offers the tools, replays history and appends the rounds in progress', () => {
    const messages = [
      { id: 'u1', role: 'user' as const, content: 'read https://a', createdAt: 1 },
      { id: 'a1', role: 'assistant' as const, createdAt: 2, ...answer },
      { id: 'u2', role: 'user' as const, content: 'and now?', createdAt: 3 },
    ];
    const pending = [{ role: 'assistant' as const, content: null, tool_calls: [{ id: 'c9', type: 'function' as const, function: { name: 'web_search', arguments: '{"query":"x"}' } }] }, { role: 'tool' as const, tool_call_id: 'c9', content: 'r' }];
    const req = buildChatRequest({ model: 'm', messages, sampling: DEFAULT_SAMPLING, vision: false, tools: true, pending });
    expect(req.tools).toBe(WEB_TOOLS);
    expect(req.tool_choice).toBe('auto');
    expect(req.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'user', 'assistant', 'tool']);
    expect(buildChatRequest({ model: 'm', messages, sampling: DEFAULT_SAMPLING, vision: false, tools: true, noMoreTools: true }).tool_choice).toBe('none');
    const plain = buildChatRequest({ model: 'm', messages, sampling: DEFAULT_SAMPLING, vision: false });
    expect(plain.tools).toBeUndefined();
    expect(plain.tool_choice).toBeUndefined();
    expect(plain.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
  });
});

describe('per-conversation system prompt', () => {
  it('replaces the default when set, falls back when blank', () => {
    const sampling = { ...DEFAULT_SAMPLING, systemPrompt: 'Default.' };
    expect(effectiveSystemPrompt(sampling, 'Mine.')).toBe('Mine.');
    expect(effectiveSystemPrompt(sampling, '  ')).toBe('Default.');
    expect(effectiveSystemPrompt(sampling, undefined)).toBe('Default.');
    const msgs = [{ id: 'u', role: 'user' as const, content: 'hi', createdAt: 1 }];
    expect(buildChatRequest({ model: 'm', messages: msgs, sampling, vision: false, systemPrompt: 'Mine.' }).messages[0]).toEqual({ role: 'system', content: 'Mine.' });
    expect(buildChatRequest({ model: 'm', messages: msgs, sampling: DEFAULT_SAMPLING, vision: false }).messages[0]?.role).toBe('user');
  });
});

describe('toolAccess', () => {
  const info = (web_tools: boolean) => ({ policy: { web_tools } }) as never;
  it('needs the agents scope (or admin) and the server switch', () => {
    expect(toolAccess(['llm', 'monitor:read'], info(true))).toMatchObject({ allowed: false, usable: false });
    expect(toolAccess(['llm', 'agents'], info(true))).toMatchObject({ allowed: true, enabled: true, usable: true, reason: null });
    expect(toolAccess(['admin'], info(true)).usable).toBe(true);
    const off = toolAccess(['agents'], info(false));
    expect(off).toMatchObject({ allowed: true, enabled: false, usable: false });
    expect(off.reason).toMatch(/turned off on this server/);
    expect(toolAccess(null, null).allowed).toBe(false);
    expect(toolAccess(['agents'], null).usable).toBe(false);
  });
});
