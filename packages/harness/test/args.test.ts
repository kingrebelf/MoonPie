import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { coerceToSchema, describeSchema, prepareArgs, toolParameters } from '../src/tools/args.js';
import { BUILTIN_TOOLS, ToolRegistry, bashTool, computerTool, createDefaultRegistry, defineTool, editTool, grepTool, readTool, todoWriteTool } from '../src/tools/index.js';

describe('toolParameters', () => {
  it('produces plain JSON schema without $schema or additionalProperties', () => {
    const p = toolParameters(readTool);
    expect(p.type).toBe('object');
    expect(p.required).toEqual(['path']);
    expect(JSON.stringify(p)).not.toMatch(/\$schema|additionalProperties/);
  });

  it('never emits constructs llama.cpp grammars reject (prefixItems, boolean schemas)', () => {
    for (const tool of BUILTIN_TOOLS) {
      const json = JSON.stringify(toolParameters(tool));
      expect(json, tool.name).not.toMatch(/prefixItems/);
      expect(json, tool.name).not.toMatch(/"items":(false|true)/);
    }
    const coord = (toolParameters(computerTool).properties as any).coordinate;
    expect(coord).toMatchObject({ type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 });
  });

  it('keeps every built-in description short', () => {
    for (const tool of BUILTIN_TOOLS) expect(tool.description.length, tool.name).toBeLessThan(420);
  });

  it('every built-in tool has a risk and a summary', () => {
    const risks = new Set(['read', 'write', 'exec', 'network', 'computer']);
    for (const tool of BUILTIN_TOOLS) {
      expect(typeof tool.summarize).toBe('function');
      const risk = typeof tool.risk === 'function' ? tool.risk({ action: 'list' }) : tool.risk;
      expect(risks.has(risk), tool.name).toBe(true);
    }
  });
});

describe('prepareArgs', () => {
  it('accepts valid arguments', () => {
    const r = prepareArgs(readTool, '{"path": "a.txt", "limit": 5}');
    expect(r).toMatchObject({ ok: true, args: { path: 'a.txt', limit: 5 }, repaired: false });
  });

  it('repairs malformed JSON and reports that it did', () => {
    const r = prepareArgs(readTool, "{path: 'a.txt',}");
    expect(r).toMatchObject({ ok: true, args: { path: 'a.txt' }, repaired: true });
    if (r.ok) expect(JSON.parse(r.normalizedJson)).toEqual({ path: 'a.txt' });
  });

  it('maps common alias names to the real argument', () => {
    expect(prepareArgs(readTool, '{"file_path": "a.txt"}')).toMatchObject({ ok: true, args: { path: 'a.txt' } });
    expect(prepareArgs(bashTool, '{"cmd": "ls"}')).toMatchObject({ ok: true, args: { command: 'ls' } });
    expect(prepareArgs(editTool, '{"filePath": "a", "oldString": "x", "newString": "y"}')).toMatchObject({ ok: true, args: { path: 'a', old_string: 'x', new_string: 'y' } });
  });

  it('coerces strings to numbers and booleans', () => {
    const r = prepareArgs(grepTool, '{"pattern": "x", "ignore_case": "true", "context": "2", "limit": "10"}');
    expect(r).toMatchObject({ ok: true, args: { pattern: 'x', ignore_case: true, context: 2, limit: 10 } });
  });

  it('drops null for optional fields', () => {
    expect(prepareArgs(readTool, '{"path": "a", "offset": null, "limit": null}')).toMatchObject({ ok: true, args: { path: 'a' } });
  });

  it('strips unknown keys instead of failing', () => {
    const r = prepareArgs(readTool, '{"path": "a", "explanation": "because"}');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.args).toEqual({ path: 'a' });
  });

  it('gives a precise corrective error for a missing required field', () => {
    const r = prepareArgs(editTool, '{"path": "a.txt", "new_string": "y"}');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.kind).toBe('schema');
      expect(r.error).toContain('Invalid arguments for tool "edit"');
      expect(r.error).toContain('old_string: required but missing');
      expect(r.error).toContain('Expected arguments: {"path": string, "old_string": string, "new_string": string, "replace_all"?: boolean}');
      expect(r.error).toContain('call the tool again');
    }
  });

  it('gives a precise error for a wrong type and a bad enum value', () => {
    const r = prepareArgs(grepTool, '{"pattern": 5, "output_mode": "everything", "context": "many"}');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toMatch(/output_mode/);
      expect(r.error).toMatch(/context/);
    }
  });

  it('reports unparseable JSON as a json error with the expected shape', () => {
    const r = prepareArgs(readTool, 'path equals a.txt');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.kind).toBe('json');
      expect(r.error).toContain('not valid JSON');
      expect(r.error).toContain('"path": string');
      expect(r.normalizedJson).toBe('{}');
    }
  });

  it('accepts a JSON-encoded array where an array is expected', () => {
    const r = prepareArgs(todoWriteTool, JSON.stringify({ todos: JSON.stringify([{ content: 'a', status: 'pending' }]) }));
    expect(r).toMatchObject({ ok: true, args: { todos: [{ content: 'a', status: 'pending' }] } });
  });

  it('normalises todo status spellings and plain strings', () => {
    const r = prepareArgs(todoWriteTool, JSON.stringify({ todos: [{ task: 'a', status: 'Done' }, { content: 'b', status: 'in-progress' }, 'c'] }));
    expect(r.ok).toBe(true);
    if (r.ok) expect((r.args as any).todos.map((t: any) => [t.content, t.status])).toEqual([['a', 'completed'], ['b', 'in_progress'], ['c', 'pending']]);
  });

  it('validates JSON-schema-only tools by required fields', () => {
    const tool = { name: 'mcp__x__y', description: 'd', parameters: { type: 'object', properties: { q: { type: 'string' }, n: { type: 'integer' } }, required: ['q'] }, risk: 'read' as const, summarize: () => 'x', execute: async () => ({ content: '' }) };
    expect(prepareArgs(tool, '{"n": "3"}')).toMatchObject({ ok: false });
    expect(prepareArgs(tool, '{"q": "a", "n": "3"}')).toMatchObject({ ok: true, args: { q: 'a', n: 3 } });
  });
});

describe('coerceToSchema / describeSchema', () => {
  it('matches enum values case-insensitively', () => {
    expect(coerceToSchema('Files', { type: 'string', enum: ['content', 'files'] })).toBe('files');
  });
  it('wraps a single string into an array of strings', () => {
    expect(coerceToSchema('a', { type: 'array', items: { type: 'string' } })).toEqual(['a']);
  });
  it('leaves values it cannot fix alone', () => {
    expect(coerceToSchema('abc', { type: 'number' })).toBe('abc');
  });
  it('describes nested schemas compactly', () => {
    const tool = defineTool({ name: 't', description: 'd', schema: z.object({ a: z.string(), b: z.array(z.object({ c: z.number().optional() })).optional() }), risk: 'read', summarize: () => '', execute: async () => ({ content: '' }) });
    expect(describeSchema(toolParameters(tool))).toBe('{"a": string, "b"?: {"c"?: number}[]}');
  });
});

describe('ToolRegistry', () => {
  it('enables, disables and resolves tools tolerantly', () => {
    const r = createDefaultRegistry({ disabled: ['bash'] });
    expect(r.get('bash')).toBeUndefined();
    expect(r.has('bash')).toBe(true);
    expect(r.toOpenAITools().some((t) => t.function.name === 'bash')).toBe(false);
    r.enable('bash');
    expect(r.resolve('Bash')?.name).toBe('bash');
    expect(r.resolve('multi-edit')?.name).toBe('multi_edit');
    expect(r.resolve('TodoWrite')?.name).toBe('todo_write');
    expect(r.resolve('nonexistent')).toBeUndefined();
  });

  it('suggests close names', () => {
    const r = createDefaultRegistry();
    expect(r.suggest('read_file')).toContain('read');
    expect(r.suggest('greb')).toContain('grep');
  });

  it('lets a host register and remove its own tools, and clones independently', () => {
    const r = new ToolRegistry();
    const custom = defineTool({ name: 'deploy', description: 'Deploy', schema: z.object({ target: z.string() }), risk: 'exec', summarize: (a) => `Deploy ${a.target}`, execute: async () => ({ content: 'ok' }) });
    r.register(custom);
    const copy = r.clone();
    copy.disable('deploy');
    expect(r.isEnabled('deploy')).toBe(true);
    expect(copy.isEnabled('deploy')).toBe(false);
    expect(r.unregister('deploy')).toBe(true);
    expect(r.list()).toHaveLength(0);
    expect(() => r.register({ ...custom, name: 'bad name' })).toThrow();
  });
});
