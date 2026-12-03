import { describe, expect, it, vi } from 'vitest';
import { StreamTagFilter, extractTextToolCalls } from '@moonpie/harness/toolcall-text';
import type { ChatTool } from '../../src/api';
import type { ChatToolCallRecord } from '../../src/pages/chat/lib/model';
import { DEFAULT_SAMPLING, normalizeSampling, samplingChanges } from '../../src/pages/chat/lib/request';
import { describeParams, prepareCall, resolveToolName, wireArguments } from '../../src/pages/chat/lib/tool-repair';
import { MAX_REPAIR_RETRIES, MAX_TOOL_ROUNDS, WEB_TOOLS, expandAssistant, parseArgs, toolLoop } from '../../src/pages/chat/lib/tools';

const live = new AbortController().signal;
const IMAGE_TOOL: ChatTool = {
  type: 'function',
  function: {
    name: 'make_image',
    parameters: { type: 'object', properties: { prompt: { type: 'string' }, count: { type: 'integer' }, hd: { type: 'boolean' }, style: { type: 'string', enum: ['photo', 'line_art'] } }, required: ['prompt'] },
  },
};
const offered: ChatTool[] = [...WEB_TOOLS, IMAGE_TOOL];
const call = (name: string, args: string, extra: Partial<ChatToolCallRecord> = {}): ChatToolCallRecord => ({ id: `c_${name}`, name, arguments: args, ...extra });

describe('prepareCall', () => {
  it('passes clean calls through untouched', () => {
    const out = prepareCall(call('web_search', '{"query":"ovens"}'), offered);
    expect(out).toEqual({ ok: true, name: 'web_search', args: { query: 'ovens' }, arguments: '{"query":"ovens"}', fix: null });
  });

  it.each([
    ["{'query': 'ovens',}", 'single quotes and a trailing comma'],
    ['```json\n{"query": "ovens"}\n```', 'a code fence'],
    ['{query: "ovens"}', 'an unquoted key'],
    ['"{\\"query\\": \\"ovens\\"}"', 'double-encoded JSON'],
    ['Sure: {"query": "ovens"} hope that helps', 'prose around the JSON'],
  ])('repairs %s (%s)', (raw) => {
    const out = prepareCall(call('web_search', raw), offered);
    expect(out).toMatchObject({ ok: true, name: 'web_search', args: { query: 'ovens' }, arguments: '{"query":"ovens"}', fix: 'repaired' });
  });

  it('matches near-miss names and keys, and coerces near-miss values', () => {
    expect(prepareCall(call('functions.web_search', '{"query":"a"}'), offered)).toMatchObject({ ok: true, name: 'web_search', fix: 'renamed' });
    expect(prepareCall(call('Web-Fetch', '{"url":"https://a"}'), offered)).toMatchObject({ ok: true, name: 'web_fetch', fix: 'renamed' });
    expect(prepareCall(call('web_search', '{"Query":"a"}'), offered)).toMatchObject({ ok: true, args: { query: 'a' }, fix: 'repaired' });
    expect(prepareCall(call('make_image', '{"prompt":"cat","count":"3","hd":"yes","style":"Line Art"}'), offered)).toMatchObject({
      ok: true, args: { prompt: 'cat', count: 3, hd: true, style: 'line_art' }, fix: 'repaired',
    });
    expect(resolveToolName('shell', offered)).toBeNull();
  });

  it('tells the model exactly what to fix when the JSON cannot be read', () => {
    const out = prepareCall(call('web_search', '{"query" "ovens"}'), offered);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.message).toMatch(/^Invalid arguments for tool "web_search": they are not valid JSON \(Expected ':' after key "query"/);
    expect(out.message).toContain('Call web_search again with the arguments as one JSON object');
    expect(out.error).toMatch(/could not be read/);
  });

  it('refuses arguments that were cut off, with the expected shape and an example', () => {
    const out = prepareCall(call('web_fetch', '{"url": "https://exa'), offered);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.message).toContain('cut off');
    expect(out.message).toContain('Expected: {"url": string}');
    expect(out.message).toContain('for example {"url":"…"}');
    expect(out.error).toMatch(/cut off/);
  });

  it('names missing fields, wrong types and unknown tools', () => {
    const missing = prepareCall(call('web_search', '{}'), offered);
    expect(missing).toMatchObject({ ok: false });
    if (!missing.ok) expect(missing.message).toContain('"query" is missing');
    const wrong = prepareCall(call('make_image', '{"prompt":"cat","count":[1]}'), offered);
    if (!wrong.ok) expect(wrong.message).toContain('"count" must be integer, got an array');
    else throw new Error('should fail');
    const unknown = prepareCall(call('shell', '{"cmd":"ls"}'), offered);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.message).toContain('The tools are: web_search, web_fetch, make_image');
    const notObject = prepareCall(call('web_search', '[1,2]'), offered);
    expect(notObject.ok).toBe(false);
  });

  it('describes a schema in one line', () => {
    expect(describeParams(IMAGE_TOOL.function.parameters)).toBe('{"prompt": string, "count"?: integer, "hd"?: boolean, "style"?: "photo" | "line_art"}');
  });
});

describe('wireArguments and parseArgs', () => {
  it('always replays valid JSON', () => {
    expect(wireArguments('{"a":1}')).toBe('{"a":1}');
    expect(wireArguments("{'a': 1,}")).toBe('{"a":1}');
    expect(wireArguments('')).toBe('{}');
    expect(wireArguments('not json at all')).toBe('{}');
    const replay = expandAssistant({ content: 'x', rounds: [1], toolCalls: [call('web_search', "{'query': 'q'}", { round: 0, at: 1, result: 'r' })] }, true);
    expect(replay[0]).toMatchObject({ tool_calls: [{ function: { arguments: '{"query":"q"}' } }] });
  });
  it('reads near-JSON but refuses cut-off arguments', () => {
    expect(parseArgs("{'a': 1,}")).toEqual({ a: 1 });
    expect(parseArgs('{"a":')).toBeNull();
  });
});

describe('text-form tool calls (harness parsers, browser subpath)', () => {
  it('extracts <tool_call> and <function=…> forms', () => {
    const a = extractTextToolCalls('Let me check.\n<tool_call>{"name": "web_search", "arguments": {"query": "ovens"}}</tool_call>');
    expect(a.calls).toEqual([{ name: 'web_search', arguments: '{"query":"ovens"}' }]);
    expect(a.text).toBe('Let me check.');
    const b = extractTextToolCalls('<function=web_fetch><parameter=url>https://a</parameter></function>');
    expect(b.calls).toEqual([{ name: 'web_fetch', arguments: '{"url":"https://a"}' }]);
  });
  it('holds call markup back while it streams', () => {
    const f = new StreamTagFilter();
    const shown = ['Looking', ' it up.<tool', '_call>{"name":"web_search",', '"arguments":{"query":"x"}}</tool_call>'].map((d) => f.push(d).text).join('');
    expect(shown).toBe('Looking it up.');
    expect(f.flush().calls).toEqual([{ name: 'web_search', arguments: '{"query":"x"}' }]);
  });
});

describe('toolLoop repair retries and the round setting', () => {
  it('does not count a round whose calls were all malformed, up to the retry limit', async () => {
    const offeredFlags: boolean[] = [];
    const round = async (_n: number, offer: boolean) => { offeredFlags.push(offer); return { finish: 'tool_calls', calls: offer ? [call('web_search', '{')] : [] }; };
    const res = await toolLoop({ round, execute: async () => ({ malformed: true }), skip: vi.fn(), signal: live, maxRounds: 2 });
    expect(res.repairs).toBe(MAX_REPAIR_RETRIES);
    expect(offeredFlags).toEqual([...Array.from({ length: 2 + MAX_REPAIR_RETRIES }, () => true), false]);
    expect(res.limited).toBe(true);
  });
  it('counts a round when at least one call ran', async () => {
    let n = 0;
    const round = async (_r: number, offer: boolean) => ({ finish: 'tool_calls', calls: offer ? [call('a', '{'), call('b', '{}')] : [] });
    const res = await toolLoop({ round, execute: async (c) => (c.name === 'a' ? { malformed: true } : (n++, undefined)), skip: vi.fn(), signal: live, maxRounds: 3 });
    expect(res).toMatchObject({ rounds: 4, repairs: 0, limited: true });
    expect(n).toBe(3);
  });
  it('defaults to 8 rounds, kept in the sampling settings and clamped', () => {
    expect(MAX_TOOL_ROUNDS).toBe(8);
    expect(DEFAULT_SAMPLING.toolRounds).toBe(8);
    expect(normalizeSampling({}).toolRounds).toBe(8);
    expect(normalizeSampling({ toolRounds: 0 }).toolRounds).toBe(1);
    expect(normalizeSampling({ toolRounds: 99 }).toolRounds).toBe(24);
    expect(normalizeSampling({ toolRounds: 'lots' }).toolRounds).toBe(8);
    expect(normalizeSampling({ toolRounds: 3.6 }).toolRounds).toBe(4);
    expect(samplingChanges({ ...DEFAULT_SAMPLING, toolRounds: 12 })).toBe(1);
  });
});
