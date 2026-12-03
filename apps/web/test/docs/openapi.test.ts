import { describe, expect, it } from 'vitest';
import { ROLE_SCOPES, scopesAllow } from '@moonpie/shared';
import { mockOpenApi } from '../../src/api/mock/routes-openapi';
import {
  authChip, authLabel, canCall, curlFor, exampleFor, fillPath, filterOperations, groupByTag, listOperations, missingParams, resolveSchema, typeLabel, verbCounts,
  type Caller, type OpenApiDoc,
} from '../../src/pages/docs/openapi';

const doc = mockOpenApi() as unknown as OpenApiDoc;
const ops = listOperations(doc);
const role = (name: keyof typeof ROLE_SCOPES): Caller => ({ has: (scope) => scopesAllow(ROLE_SCOPES[name], scope), session: true });
const find = (key: string) => {
  const op = ops.find((o) => o.key === key);
  if (!op) throw new Error(`no ${key}`);
  return op;
};

describe('the OpenAPI document as the explorer reads it', () => {
  it('lists every operation once, with method, path and tag', () => {
    expect(ops.length).toBeGreaterThan(20);
    expect(new Set(ops.map((o) => o.key)).size).toBe(ops.length);
    expect(find('GET /v1/jobs/{id}').tag).toBe('Generators');
    const counts = verbCounts(ops);
    expect(counts.GET + counts.POST + counts.PUT + counts.PATCH + counts.DELETE).toBe(ops.length);
  });

  it('groups by tag in the order of the document', () => {
    const groups = groupByTag(ops, doc);
    expect(groups.map((g) => g.tag)).toEqual((doc.tags ?? []).map((t) => t.name).filter((name) => groups.some((g) => g.tag === name)));
    expect(groups[0]?.description).toMatch(/server/);
  });

  it('filters by words, method, tag and what the caller may run', () => {
    expect(filterOperations(ops, { query: 'jobs events' }).map((o) => o.key)).toEqual(['GET /v1/jobs/{id}/events']);
    expect(filterOperations(ops, { verbs: new Set(['DELETE']) }).every((o) => o.method === 'DELETE')).toBe(true);
    expect(filterOperations(ops, { tag: 'Keys' }).every((o) => o.tag === 'Keys')).toBe(true);
    const viewer = filterOperations(ops, { caller: role('viewer') });
    expect(viewer.some((o) => o.path === '/api/settings')).toBe(false);
    expect(viewer.some((o) => o.path === '/health')).toBe(true);
    expect(filterOperations(ops, { caller: role('owner') }).length).toBe(ops.length);
  });

  it('says who may call', () => {
    expect(canCall(find('GET /api/settings').op, role('viewer'))).toBe(false);
    expect(canCall(find('GET /api/auth/me').op, { has: () => false, session: true })).toBe(true);
    expect(canCall(find('GET /api/auth/me').op, { has: () => true, session: false })).toBe(false);
    expect(authLabel(find('GET /health').op)).toBe('Open');
    expect(authLabel(find('GET /v1/jobs').op)).toBe('images or 3d or sound or video');
    expect(authChip(find('GET /v1/jobs').op)).toBe('images +3');
    expect(authChip(find('GET /api/keys').op)).toBe('keys:manage');
  });

  it('starts a body from the schema: required fields and defaults', () => {
    const body = exampleFor({ $ref: '#/components/schemas/ImageJobRequest' }, doc) as Record<string, unknown>;
    expect(body).toMatchObject({ prompt: '', width: 1024, height: 1024, steps: 4 });
    expect(exampleFor({ $ref: '#/components/schemas/ApiKeyCreate' }, doc)).toEqual({ name: '', scopes: [], rpm: 0, priority: 'standard', note: '' });
    expect(exampleFor({ anyOf: [{ type: 'null' }, { type: 'integer', minimum: 3 }] }, doc)).toBe(3);
    expect(exampleFor({ type: 'string', enum: ['a', 'b'] }, doc)).toBe('a');
  });

  it('resolves references and names types', () => {
    expect(resolveSchema({ $ref: '#/components/schemas/ChatRequest' }, doc).required).toEqual(['model', 'messages']);
    expect(resolveSchema({ $ref: '#/components/schemas/Nope' }, doc)).toEqual({});
    expect(typeLabel({ type: 'integer', minimum: 1, maximum: 12 }, doc)).toBe('integer 1–12');
    expect(typeLabel({ type: 'array', items: { type: 'string' } }, doc)).toBe('array of string');
    expect(typeLabel({ enum: ['x', 'y'] }, doc)).toBe('"x" | "y"');
    expect(typeLabel({ $ref: '#/components/schemas/ApiKeyCreate' }, doc)).toBe('ApiKeyCreate');
  });

  it('fills path parameters safely and says which are missing', () => {
    const op = find('GET /v1/jobs/{id}').op;
    expect(missingParams(op, {})).toEqual(['id']);
    expect(missingParams(op, { id: 'img_1' })).toEqual([]);
    expect(fillPath('/v1/jobs/{id}', { id: '../x y' })).toBe('/v1/jobs/..%2Fx%20y');
    expect(fillPath('/api/projects/{id}/files/{path}', { id: 'p1', path: 'src/a b.ts' }, new Set(['path']))).toBe('/api/projects/p1/files/src/a%20b.ts');
  });

  it('writes the call as curl with the key from the environment', () => {
    const curl = curlFor('DELETE', 'http://h/v1/jobs/j1', find('DELETE /v1/jobs/{id}').op, null);
    expect(curl).toContain('-X DELETE "http://h/v1/jobs/j1"');
    expect(curl).toContain('$MOONPIE_API_KEY');
    expect(curlFor('GET', 'http://h/health', find('GET /health').op, null)).toBe('curl -s "http://h/health"');
    const post = curlFor('POST', 'http://h/api/keys', find('POST /api/keys').op, '{"name": "it\'s"}');
    expect(post).toContain(`-d '{"name":"it'\\''s"}'`);
    expect(curlFor('GET', 'http://h/v1/jobs/j/events', find('GET /v1/jobs/{id}/events').op, null)).toMatch(/^curl -sN /);
  });
});
