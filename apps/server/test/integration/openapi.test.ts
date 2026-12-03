import { rmSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CapabilityEntry, Profile } from '@moonpie/shared';
import { createApp, type App } from '../../src/app.js';
import { extensions } from '../../src/extensions.js';
import { apiReferenceDocs, parseRouteDocs, routeKey } from '../../src/http/openapi-docs.js';
import { ROUTE_META } from '../../src/http/openapi-meta.js';
import { buildOpenApi, openApiPath, operationId, OPENAPI_PATH } from '../../src/http/openapi.js';
import type { RouteDef } from '../../src/http/registry.js';
import { tempHome } from '../helpers.js';
import { startFullServer, type FullServer } from '../security/full-server.js';

type Doc = { paths: Record<string, Record<string, Record<string, any>>>; components: { schemas: Record<string, unknown>; responses: Record<string, unknown> }; tags: { name: string }[] }; // eslint-disable-line @typescript-eslint/no-explicit-any

const API: Profile[] = ['full', 'public-api'];

/** Every `$ref` in the document points at something that exists. */
function danglingRefs(doc: Doc): string[] {
  const missing: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if (key === '$ref' && typeof child === 'string') {
          const [, , section, name] = child.split('/');
          const bucket = section === 'schemas' ? doc.components.schemas : section === 'responses' ? doc.components.responses : undefined;
          if (!bucket || !name || !(name in bucket)) missing.push(child);
        } else walk(child);
      }
    }
  };
  walk(doc);
  return missing;
}

function operations(doc: Doc): { method: string; path: string; op: Record<string, any> }[] { // eslint-disable-line @typescript-eslint/no-explicit-any
  return Object.entries(doc.paths).flatMap(([path, methods]) => Object.entries(methods).map(([method, op]) => ({ method: method.toUpperCase(), path, op })));
}

describe('the OpenAPI document of the real server', () => {
  let server: FullServer;
  beforeAll(async () => {
    server = await startFullServer();
  });
  afterAll(async () => {
    await server.close();
  });

  it('needs a credential', async () => {
    const res = await server.call('full', OPENAPI_PATH);
    expect(res.status).toBe(401);
  });

  it.each(API)('lists every route the %s listener serves, each once, with valid references', async (profile) => {
    const key = server.createKey({ name: 'reader', scopes: ['llm'] }).key;
    const res = await server.call(profile, OPENAPI_PATH, { key });
    expect(res.status).toBe(200);
    const doc = res.json as Doc;
    expect(res.json.openapi).toBe('3.1.0');
    expect(res.json['x-moonpie-profile']).toBe(profile);
    const listed = new Set(operations(doc).map(({ method, path }) => `${method} ${path}`));
    const served = server.app.ctx.routes.forProfile(profile).map((def) => `${def.method} ${openApiPath(def.path).path}`);
    expect(served.length).toBeGreaterThan(50);
    expect(served.filter((route) => !listed.has(route))).toEqual([]);
    expect(listed.size).toBe(new Set(served).size);
    expect(danglingRefs(doc)).toEqual([]);
    const ids = operations(doc).map(({ op }) => op.operationId as string);
    expect(new Set(ids).size).toBe(ids.length);
    for (const { path, op } of operations(doc)) {
      expect(op.summary, path).toBeTruthy();
      const declared = new Set(((op.parameters ?? []) as { name: string; in: string }[]).filter((param) => param.in === 'path').map((param) => param.name));
      for (const name of path.match(/\{([^}]+)\}/g) ?? []) expect(declared.has(name.slice(1, -1)), `${path} ${name}`).toBe(true);
    }
    // A route the public-api listener does not serve is not in its document.
    if (profile === 'public-api') expect(doc.paths['/api/settings']).toBeUndefined();
  });

  it('says who may call each operation, from the route table', async () => {
    const key = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
    const doc = (await server.call('full', OPENAPI_PATH, { key })).json as Doc;
    expect(doc.paths['/health']?.get?.security).toEqual([]);
    expect(doc.paths['/health']?.get?.['x-moonpie-auth']).toEqual({ kind: 'public' });
    expect(doc.paths['/api/keys']?.post?.['x-moonpie-auth']).toMatchObject({ kind: 'scope', scopes: ['keys:manage'] });
    expect(doc.paths['/api/auth/me']?.get?.security).toEqual([{ session: [] }]);
    expect(doc.paths['/v1/jobs/{id}/events']?.get?.['x-moonpie-stream']).toBe(true);
    expect(doc.paths['/v1/jobs/{id}/events']?.get?.responses['200'].content).toHaveProperty('text/event-stream');
    // Request bodies from the shared zod schemas.
    expect(doc.paths['/api/keys']?.post?.requestBody.content['application/json'].schema).toEqual({ $ref: '#/components/schemas/ApiKeyCreate' });
    expect(doc.components.schemas.ApiKeyCreate).toMatchObject({ type: 'object', properties: { name: { type: 'string' } } });
    // OpenAI routes answer OpenAI errors.
    expect(doc.paths['/v1/chat/completions']?.post?.responses.default).toEqual({ $ref: '#/components/responses/OpenAIError' });
  });

  it('?only=mine leaves out what the credential cannot call', async () => {
    const key = server.createKey({ name: 'images only', scopes: ['images'] }).key;
    const doc = (await server.call('full', `${OPENAPI_PATH}?only=mine`, { key })).json as Doc;
    expect(doc.paths['/v1/images/generations']?.post).toBeDefined();
    expect(doc.paths['/v1/chat/completions']).toBeUndefined();
    expect(doc.paths['/api/keys']).toBeUndefined();
    expect(doc.paths['/health']?.get).toBeDefined();
  });
});

describe('every module of moonpie-server start', () => {
  let app: App;
  let home: string;
  let routes: readonly RouteDef[];
  beforeAll(async () => {
    home = tempHome();
    const all = extensions();
    app = await createApp({ home, log: { destination: 'silent' }, extensions: all });
    // Register only: nothing starts, no worker or probe runs.
    for (const extension of all) await extension.register(app.ctx);
    routes = app.ctx.routes.list();
  });
  afterAll(async () => {
    app.ctx.db.close();
    rmSync(home, { recursive: true, force: true });
  });

  it.each(API)('has every route of %s in the document', (profile) => {
    const doc = buildOpenApi(app.ctx.routes.forProfile(profile), { version: 'test', profile }) as Doc;
    const listed = new Set(operations(doc).map(({ method, path }) => `${method} ${path}`));
    const missing = app.ctx.routes.forProfile(profile).filter((def) => !listed.has(`${def.method} ${openApiPath(def.path).path}`));
    expect(missing.map((def) => `${def.method} ${def.path}`)).toEqual([]);
    expect(danglingRefs(doc)).toEqual([]);
  });

  it('describes only routes that exist (openapi-meta.ts keys)', () => {
    const registered = new Set(routes.map((def) => `${def.method} ${def.path}`));
    expect(Object.keys(ROUTE_META).filter((key) => !registered.has(key))).toEqual([]);
  });

  it('finds a row of docs/API.md for most routes', () => {
    const docs = apiReferenceDocs();
    const served = app.ctx.routes.forProfile('full');
    const described = served.filter((def) => docs.has(routeKey(def.method, def.path)));
    expect(described.length / served.length).toBeGreaterThan(0.6);
    const doc = buildOpenApi(served, { version: 'test', profile: 'full' }) as Doc;
    expect(doc.paths['/v1/jobs/{id}']?.get?.summary).toMatch(/^The job/);
    expect(doc.paths['/v1/jobs']?.get?.parameters.map((param: { name: string }) => param.name)).toEqual(expect.arrayContaining(['kind', 'state', 'limit']));
  });
});

describe('the document builder', () => {
  const route = (method: RouteDef['method'], path: string, extra: Partial<RouteDef> = {}): RouteDef => ({ method, path, profiles: ['full'], auth: { scope: 'images' }, handler: () => null, ...extra });

  it('turns Fastify paths into OpenAPI paths and stable operation ids', () => {
    expect(openApiPath('/v1/jobs/:id/files/*')).toEqual({ path: '/v1/jobs/{id}/files/{path}', params: [{ name: 'id', wildcard: false }, { name: 'path', wildcard: true }] });
    expect(operationId('GET', '/v1/jobs/:id/events')).toBe('getV1JobsByIdEvents');
    expect(operationId('POST', '/v1/messages/count_tokens')).toBe('postV1MessagesCountTokens');
  });

  it('uses the installed generators as create request bodies', () => {
    const image = { kind: 'image', title: 'FLUX.2 Klein 4B', scope: 'images', allowed: true, model: 'image', state: 'ready', wait_s: 0, detail: '', gpus: 1, run_s: 1, job_schema: { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string' } } }, defaults: {}, limits: {} } as CapabilityEntry;
    const doc = buildOpenApi([route('POST', '/v1/images/generations', { generation: true, bodyLimit: 1024 })], { version: '1', profile: 'full', docs: new Map(), generators: [image] }) as Doc;
    const op = doc.paths['/v1/images/generations']?.post;
    expect(op?.requestBody.content['application/json'].schema).toEqual({ $ref: '#/components/schemas/ImageJobRequest' });
    expect(doc.components.schemas.ImageJobRequest).toMatchObject({ required: ['prompt'] });
    expect(op?.responses['202']).toBeDefined();
    expect(op?.responses['429']).toBeDefined();
    expect(op?.['x-moonpie-generator']).toMatchObject({ kind: 'image', title: 'FLUX.2 Klein 4B' });
  });

  it('reads summaries and query names from the reference tables', () => {
    const docs = parseRouteDocs([
      '| Method | Path | What |',
      '|---|---|---|',
      '| GET | `/v1/jobs?kind=&state=&limit=` | Own jobs (`admin` sees all). `{"total", "jobs"}` |',
      '| POST | `/api/pool/models/{id}/load` | `admin` | Pin: load and keep loaded. Clears an unhealthy mark |',
      '| GET, PATCH, DELETE | `/v1/audio/voices/{id}` | One voice |',
      '| Image (FLUX) | POST `/v1/images/generations` | `images` | `prompt`, `width` |',
      '| `GET /api/llm/capacity` | `llm` | `full` | Per model: replicas and slots |',
      '```',
      '| GET | `/not/a/route` | inside a code block |',
      '```',
    ].join('\n'));
    expect(docs.get(routeKey('GET', '/v1/jobs'))).toMatchObject({ summary: 'Own jobs (admin sees all)', query: ['kind', 'state', 'limit'] });
    expect(docs.get(routeKey('POST', '/api/pool/models/:id/load'))?.summary).toBe('Pin: load and keep loaded');
    expect(docs.get(routeKey('PATCH', '/v1/audio/voices/:id'))?.summary).toBe('One voice');
    expect(docs.get(routeKey('POST', '/v1/images/generations'))?.summary).toBe('Image (FLUX)');
    expect(docs.get(routeKey('GET', '/api/llm/capacity'))?.summary).toBe('Per model: replicas and slots');
    expect(docs.has(routeKey('GET', '/not/a/route'))).toBe(false);
  });
});
