import { describe, expect, it } from 'vitest';
import { parseLenientJson, parseToolArguments } from '../src/llm/json-repair.js';
import { StreamTagFilter, extractTextToolCalls } from '../src/llm/toolcall-text.js';

describe('parseLenientJson', () => {
  it('parses strict JSON without marking it repaired', () => {
    const r = parseLenientJson('{"a": 1, "b": [true, null, "x"]}');
    expect(r).toMatchObject({ ok: true, repaired: false, truncated: false, value: { a: 1, b: [true, null, 'x'] } });
  });

  it('treats an empty string as an empty object', () => {
    expect(parseLenientJson('  ').value).toEqual({});
  });

  it.each([
    ['trailing comma', '{"a": 1, "b": 2,}', { a: 1, b: 2 }],
    ['single quotes', "{'path': 'a.txt', 'n': 3}", { path: 'a.txt', n: 3 }],
    ['unquoted keys', '{path: "a.txt", limit: 10}', { path: 'a.txt', limit: 10 }],
    ['python literals', '{"a": True, "b": False, "c": None}', { a: true, b: false, c: null }],
    ['code fence', '```json\n{"a": 1}\n```', { a: 1 }],
    ['leading prose', 'Here are the arguments: {"a": 1}', { a: 1 }],
    ['comments', '{"a": 1, // one\n "b": 2 /* two */}', { a: 1, b: 2 }],
    ['raw newline in string', '{"content": "line1\nline2"}', { content: 'line1\nline2' }],
    ['raw tab in string', '{"content": "a\tb"}', { content: 'a\tb' }],
    ['missing closing brace', '{"a": {"b": [1, 2', { a: { b: [1, 2] } }],
    ['unterminated string', '{"command": "ls -la', { command: 'ls -la' }],
    ['array trailing comma', '[1, 2, 3,]', [1, 2, 3]],
    ['nested quotes escaped', '{"a": "say \\"hi\\""}', { a: 'say "hi"' }],
    ['windows path with bad escapes', '{"path": "C:\\Users\\me\\file.txt"}', { path: 'C:\\Users\\me\\file.txt' }],
    ['equals instead of colon', '{"a" = 1}', { a: 1 }],
    ['smart quotes', '{\u201ca\u201d: \u201cb\u201d}', { a: 'b' }],
    ['unicode escape', '{"a": "\\u00e9"}', { a: 'é' }],
    ['negative and float numbers', '{a: -1.5, b: 2e3}', { a: -1.5, b: 2000 }],
  ])('repairs %s', (_name, input, expected) => {
    const r = parseLenientJson(input);
    expect(r.ok).toBe(true);
    expect(r.value).toEqual(expected);
  });

  it('flags truncated input', () => {
    expect(parseLenientJson('{"content": "abc').truncated).toBe(true);
    expect(parseLenientJson('{"a": 1}').truncated).toBe(false);
    expect(parseLenientJson('{"a": tru').value).toEqual({ a: true });
  });

  it('fails on input with no JSON value', () => {
    expect(parseLenientJson('hello there').ok).toBe(false);
  });
});

describe('parseToolArguments', () => {
  it('unwraps double-encoded JSON', () => {
    const r = parseToolArguments('"{\\"path\\": \\"a.txt\\"}"');
    expect(r).toMatchObject({ ok: true, value: { path: 'a.txt' }, repaired: true });
  });

  it('rejects arrays and scalars with a clear message', () => {
    const a = parseToolArguments('[1,2]');
    expect(a.ok).toBe(false);
    if (!a.ok) expect(a.error).toMatch(/JSON object.*array/);
    expect(parseToolArguments('42').ok).toBe(false);
  });

  it('accepts empty and null as no arguments', () => {
    expect(parseToolArguments('')).toMatchObject({ ok: true, value: {} });
    expect(parseToolArguments('null')).toMatchObject({ ok: true, value: {} });
  });
});

describe('extractTextToolCalls', () => {
  it('extracts a JSON tool_call block and removes it from the text', () => {
    const r = extractTextToolCalls('Let me look.\n<tool_call>\n{"name": "read", "arguments": {"path": "a.txt"}}\n</tool_call>');
    expect(r.calls).toEqual([{ name: 'read', arguments: '{"path":"a.txt"}' }]);
    expect(r.text).toBe('Let me look.');
  });

  it('extracts several calls and tolerates a missing closing tag', () => {
    const r = extractTextToolCalls('<tool_call>{"name":"ls","arguments":{}}</tool_call><tool_call>{"name":"read","arguments":{"path":"x"}}');
    expect(r.calls.map((c) => c.name)).toEqual(['ls', 'read']);
  });

  it('understands the function/parameter XML form', () => {
    const r = extractTextToolCalls('<tool_call>\n<function=bash>\n<parameter=command>\nls -la\n</parameter>\n<parameter=timeout_ms>\n5000\n</parameter>\n</function>\n</tool_call>');
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.name).toBe('bash');
    expect(JSON.parse(r.calls[0]!.arguments)).toEqual({ command: 'ls -la', timeout_ms: '5000' });
  });

  it('accepts alternative key names and string-encoded arguments', () => {
    const r = extractTextToolCalls('<tool_call>{"tool": "grep", "parameters": "{\\"pattern\\": \\"x\\"}"}</tool_call>');
    expect(r.calls).toEqual([{ name: 'grep', arguments: '{"pattern":"x"}' }]);
  });

  it('leaves unparseable blocks in the text', () => {
    const r = extractTextToolCalls('<tool_call>not json at all</tool_call>');
    expect(r.calls).toHaveLength(0);
    expect(r.text).toContain('not json at all');
  });

  it('returns text untouched when there is no markup', () => {
    expect(extractTextToolCalls('plain answer')).toEqual({ calls: [], text: 'plain answer' });
  });
});

describe('StreamTagFilter', () => {
  const feed = (chunks: string[]) => {
    const f = new StreamTagFilter();
    let text = '';
    let thinking = '';
    for (const c of chunks) {
      const o = f.push(c);
      text += o.text;
      thinking += o.thinking;
    }
    const end = f.flush();
    return { text: text + end.text, thinking: thinking + end.thinking, calls: end.calls };
  };

  it('passes plain text through unchanged, even when split mid-word', () => {
    expect(feed(['Hel', 'lo <b', '>world</b> a < b']).text).toBe('Hello <b>world</b> a < b');
  });

  it('routes think blocks to thinking, across chunk boundaries', () => {
    const r = feed(['<thi', 'nk>plan', 'ning</th', 'ink>\nAnswer']);
    expect(r.thinking).toBe('planning');
    expect(r.text).toBe('Answer');
  });

  it('hides tool_call markup from visible text and returns the calls', () => {
    const r = feed(['I will read it. <tool', '_call>{"name":"read","argu', 'ments":{"path":"a"}}</tool_call>']);
    expect(r.text.trim()).toBe('I will read it.');
    expect(r.calls).toEqual([{ name: 'read', arguments: '{"path":"a"}' }]);
  });

  it('releases held text that turned out not to be a tag', () => {
    expect(feed(['a <tool', 'box> b']).text).toBe('a <toolbox> b');
  });
});
