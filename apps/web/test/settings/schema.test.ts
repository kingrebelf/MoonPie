import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ConfigSchema } from '@moonpie/shared';
import { changesBetween, choices, humanValue, kindOf, labelOf, patchBetween, schemaAt, unitOf, validate, type SchemaNode } from '../../src/pages/settings/schema';

// The same document `GET /api/settings/schema` serves.
const schema = z.toJSONSchema(ConfigSchema, { io: 'input', unrepresentable: 'any' }) as SchemaNode;
const at = (...path: (string | number)[]): SchemaNode => schemaAt(schema, path) as SchemaNode;

describe('settings schema helpers', () => {
  it('finds the schema of a path, through arrays and records', () => {
    expect(at('settings', 'queue', 'heartbeat_s')).toMatchObject({ type: 'number', minimum: 1, default: 10 });
    expect(at('listeners', 0, 'port')).toMatchObject({ type: 'integer', minimum: 1, maximum: 65535 });
    expect(choices(at('hosts', 'api.example.com'))).toEqual(['full', 'public-api', 'public-ui', 'studio:images', 'studio:3d', 'studio:sound', 'studio:video']);
    expect(schemaAt(schema, ['settings', 'nope'])).toBeUndefined();
  });
  it('picks a control for every kind of field in the real config schema', () => {
    expect(kindOf(at('settings', 'web_tools', 'enabled'))).toBe('boolean');
    expect(kindOf(at('settings', 'auth', 'cookie_secure'))).toBe('choice');
    expect(kindOf(at('settings', 'queue', 'max_length'))).toBe('number');
    expect(kindOf(at('settings', 'llm', 'binary'))).toBe('string');
    expect(kindOf(at('web', 'dir'))).toBe('string');
    expect(kindOf(at('settings', 'cors', 'origins'))).toBe('strings');
    expect(kindOf(at('listeners'))).toBe('rows');
    expect(kindOf(at('hosts'))).toBe('record');
    expect(kindOf(at('settings', 'queue', 'max_wait_s'))).toBe('group');
    expect(kindOf(at('generators'))).toBe('json');
    expect(kindOf(at('models', 'llm'))).toBe('json');
  });
  it('reads labels and units from field names', () => {
    expect([labelOf('heartbeat_s'), unitOf('heartbeat_s')]).toEqual(['Heartbeat', 's']);
    expect(labelOf('ip_auth_failures_per_min')).toBe('IP auth failures per min');
    expect([labelOf('session_ttl_s'), labelOf('llm_body_bytes'), unitOf('llm_body_bytes'), unitOf('ip_rpm')]).toEqual(['Session TTL', 'LLM body', 'bytes', '/ min']);
    expect(humanValue(1209600, 's')).toBe('14 days');
    expect(humanValue(67108864, 'bytes')).toBe('64 MiB');
    expect(humanValue(10, 's')).toBeNull();
  });
  it('validates like the server: range, type, choices, required', () => {
    expect(validate(at('settings', 'queue', 'heartbeat_s'), 0)).toEqual([{ path: '', message: 'must be at least 1' }]);
    expect(validate(at('settings', 'queue', 'max_length'), 1.5)[0]?.message).toBe('must be a whole number');
    expect(validate(at('settings', 'auth', 'cookie_secure'), 'maybe')[0]?.message).toContain('must be one of');
    expect(validate(at('listeners'), [{ name: '', host: '127.0.0.1', port: 70000, profile: 'full' }], ['listeners']).map((p) => p.path).sort()).toEqual(['listeners.0.name', 'listeners.0.name', 'listeners.0.port'].sort());
    expect(validate(at('listeners'), [], ['listeners'])[0]?.message).toBe('needs at least 1 entry');
    expect(validate(schema, ConfigSchema.parse({}))).toEqual([]);
  });
  it('turns a draft into the deep-partial PATCH body and lists what changed', () => {
    const before = ConfigSchema.parse({ hosts: { 'a.example.com': 'full' } });
    const after = structuredClone(before);
    after.settings.queue.heartbeat_s = 12;
    after.settings.cors.origins = ['https://x.example'];
    after.hosts['b.example.com'] = 'public-api';
    expect(patchBetween(before, after)).toEqual({ patch: { hosts: { 'b.example.com': 'public-api' }, settings: { queue: { heartbeat_s: 12 }, cors: { origins: ['https://x.example'] } } }, removed: [] });
    expect(changesBetween(before, after).map((c) => [c.path, c.from, c.to])).toEqual([
      ['hosts.b.example.com', undefined, 'public-api'], ['settings.queue.heartbeat_s', 10, 12], ['settings.cors.origins', [], ['https://x.example']],
    ]);
    expect(changesBetween(before, after)[0]?.keys).toEqual(['hosts', 'b.example.com']);
    delete after.hosts['a.example.com'];
    expect(patchBetween(before, after).removed).toEqual(['hosts.a.example.com']);
  });
});
