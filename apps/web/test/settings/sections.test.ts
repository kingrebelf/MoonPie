/**
 * The settings forms against the schemas a real server serves for its extension sections (the capture the mock
 * answers with): every node gets a control that is not the JSON fallback unless the schema leaves the value open,
 * the server's 400 answer is tied to fields, and the help table only names settings that exist.
 */
import { describe, expect, it } from 'vitest';
import SECTIONS from '../../src/api/mock/section-schemas.json';
import { HELP_KEYS, helpAt } from '../../src/pages/settings/help';
import { isObj, itemsOf, kindOf, plain, schemaAt, serverIssues, validate, type SchemaNode } from '../../src/pages/settings/schema';
import { helpFor } from '@moonpie/shared/help';

const root: SchemaNode = { type: 'object', properties: SECTIONS as unknown as Record<string, SchemaNode> };

/** Every node of a schema with its config path (`*` for record keys and list items). */
function walk(node: SchemaNode, path: string[], out: { path: string[]; node: SchemaNode }[] = []): { path: string[]; node: SchemaNode }[] {
  const s = plain(node);
  out.push({ path, node: s });
  for (const [key, child] of Object.entries(s.properties ?? {})) walk(child, [...path, key], out);
  if (isObj(s.additionalProperties) && Object.keys(s.additionalProperties).length > 0) walk(s.additionalProperties as SchemaNode, [...path, '*'], out);
  const item = itemsOf(s);
  if (item && !item.prefixItems) walk(item, [...path, '*'], out);
  return out;
}

describe('schema-driven settings forms', () => {
  const nodes = walk(root, []).filter((n) => n.path.length > 0);

  it('covers the extension sections', () => {
    expect(Object.keys(SECTIONS)).toEqual(['pool', 'generators', 'monitor', 'agents', 'preload', 'thermal']);
    expect(nodes.length).toBeGreaterThan(150);
  });

  it('draws a real control for every node; raw JSON only where the schema leaves the value open', () => {
    const json = nodes.filter((n) => kindOf(n.node) === 'json').map((n) => n.path.join('.'));
    // `additionalProperties: {}`: any JSON is valid there (extra request fields, a worker's own options and run-time hints).
    for (const path of json) {
      const node = nodes.find((n) => n.path.join('.') === path)?.node as SchemaNode;
      expect(isObj(node.additionalProperties) && Object.keys(node.additionalProperties).length === 0, `${path} falls back to JSON but has a schema`).toBe(true);
    }
    expect(json).toContain('agents.sessions.extra_body');
    expect(json.length).toBeLessThanOrEqual(4);
  });

  it('picks the control by shape', () => {
    const kind = (...path: string[]): string => kindOf(schemaAt(root, path) as SchemaNode);
    expect(kind('pool', 'gpus')).toBe('rows');
    expect(kind('pool', 'externals')).toBe('rows');
    expect(kind('pool', 'models')).toBe('map');
    expect(kind('pool', 'models', 'image', 'gpus_per_replica')).toBe('numchoice');
    expect(kind('pool', 'models', 'image', 'pairs')).toBe('tuples');
    expect(kind('pool', 'models', 'image', 'home')).toBe('numbers');
    expect(kind('pool', 'models', 'image', 'spawn', 'env')).toBe('record');
    expect(kind('pool', 'load_retry')).toBe('group');
    expect(kind('monitor', 'price_per_kwh')).toBe('number');
    expect(kind('monitor', 'alerts', 'rules')).toBe('map');
    expect(kind('agents', 'sessions', 'key_max_mode')).toBe('record');
    expect(kind('agents', 'sessions', 'max_mode')).toBe('choice');
  });

  it('validates the way the server will', () => {
    const at = (value: unknown, ...path: string[]): string[] => validate(schemaAt(root, path), value, path).map((p) => `${p.path}: ${p.message}`);
    expect(at(1, 'pool', 'tick_ms')).toEqual(['pool.tick_ms: must be at least 50']);
    expect(at(3, 'pool', 'models', 'image', 'gpus_per_replica')).toEqual(['pool.models.image.gpus_per_replica: must be one of 0, 1, 2']);
    expect(at(null, 'monitor', 'price_per_kwh')).toEqual([]);
    expect(at(-1, 'monitor', 'price_per_kwh')).toEqual(['monitor.price_per_kwh: must be at least 0']);
    expect(at([{ index: 0 }], 'pool', 'gpus')).toEqual(['pool.gpus.0.vram_mb: is required']);
    expect(at([[0, 1, 2]], 'pool', 'models', 'video', 'pairs')).toEqual(['pool.models.video.pairs.0: takes at most 2 entries']);
  });

  it('ties a refused save to its fields', () => {
    const { problems, rest } = serverIssues('config is not valid: pool.tick_ms: Too small: expected number to be >=50; pool.load_retry.max_failures: Too small: expected number to be >=1; agents.sessions.max_mode: Invalid option: expected one of "ask"|"auto"|"bypass"; generators.max_attempts: Too big: expected number to be <=5');
    expect(problems).toEqual([
      { path: 'pool.tick_ms', message: 'must be at least 50' },
      { path: 'pool.load_retry.max_failures', message: 'must be at least 1' },
      { path: 'agents.sessions.max_mode', message: 'must be one of ask, auto, bypass' },
      { path: 'generators.max_attempts', message: 'must be at most 5' },
    ]);
    expect(rest).toBe('');
    expect(serverIssues('send a JSON object')).toEqual({ problems: [], rest: 'send a JSON object' });
    expect(serverIssues('config is not valid: listeners: 127.0.0.1:7700 is bound twice').problems).toEqual([{ path: 'listeners', message: '127.0.0.1:7700 is bound twice' }]);
  });

  it('has help for every described field, and no help for fields that do not exist', () => {
    for (const key of HELP_KEYS) expect(nodes.some((n) => n.path.join('.') === key), `help.ts names ${key}, which the server's schema does not have`).toBe(true);
    expect(helpAt(['pool', 'models', 'qwen3.8-27b', 'vram_mb'])).toMatch(/VRAM one replica needs/);
    expect(helpAt(['pool', 'load_retry', 'backoff_s'])).toMatch(/First retry delay/);
    expect(helpAt(['monitor', 'alerts', 'rules', 'gpu_hot', 'for_s'])).toMatch(/must hold this long/);
    expect(helpAt(['pool', 'nope'])).toBeUndefined();
    // A scalar setting without a word of explanation, in the schema or here, is a gap in the form.
    const scalar = new Set(['boolean', 'choice', 'numchoice', 'number', 'string', 'strings', 'numbers']);
    const bare = nodes.filter((n) => n.path[n.path.length - 1] !== '*').filter((n) => !n.path.includes('*') || n.path[0] === 'pool').filter((n) => scalar.has(kindOf(n.node)) && !n.node.description && !helpAt(n.path.map((p) => (p === '*' ? 'x' : p))) && !helpFor(n.path.map((p) => (p === '*' ? 'x' : p)))?.summary).map((n) => n.path.join('.'));
    expect(bare.filter((p) => !/^(pool\.gpus|pool\.externals|pool\.models\.\*\.(spawn|ops)|monitor\.prices|generators\.max_active|agents\.sessions\.(key_max_mode|context_windows)\.\*)/.test(p))).toEqual([]);
  });
});
