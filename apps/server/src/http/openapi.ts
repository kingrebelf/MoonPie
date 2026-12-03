import { z } from 'zod';
import {
  AnthropicErrorSchema, HEADER_CSRF, HEADER_SETUP_TOKEN, MoonPieErrorSchema, OpenAIErrorSchema, ROLE_SCOPES, SESSION_COOKIE, scopesAllow,
  type CapabilityEntry, type Dialect, type Profile,
} from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import { principalScopes } from '../auth/principal.js';
import type { AppContext, ServerExtension } from '../context.js';
import { apiReferenceDocs, routeKey, type RouteDoc } from './openapi-docs.js';
import { KIND_CREATE_ROUTES, NAMED_SCHEMAS, ROUTE_META, TAG_DESCRIPTIONS, TAG_RULES, type RouteMeta } from './openapi-meta.js';
import { API_PROFILES, routeScopes, type RouteDef } from './registry.js';

/**
 * `GET /v1/openapi.json`: an OpenAPI 3.1 document of the routes the listener that answers actually serves, built at
 * request time from the route registry (so a route added by any module is in it), with
 * - summaries from the route tables of docs/API.md,
 * - request and answer schemas from the shared zod schemas (openapi-meta.ts),
 * - the create request of each installed generator from `GET /v1/capabilities` (`job_schema`),
 * - who may call each operation: `security` plus `x-moonpie-auth` (`kind`: `public`, `session`, `setup`,
 *   `authenticated` or `scope`, with its `scopes` and `roles`).
 * Any valid key or session may read it. `?only=mine` leaves out the operations the credential may not call.
 */

export const OPENAPI_PATH = '/v1/openapi.json';

export interface OpenApiOptions {
  version: string;
  profile: Profile;
  /** Summaries by `routeKey`; default: docs/API.md. */
  docs?: Map<string, RouteDoc>;
  /** The installed generators (`GET /v1/capabilities`), for the create request bodies. */
  generators?: readonly CapabilityEntry[];
  /** Keep only what this credential may call. */
  only?: Principal | null;
}

type Json = Record<string, unknown>;

const ERROR_SCHEMAS: Record<Dialect, { name: string; schema: z.ZodType }> = {
  moonpie: { name: 'MoonPieError', schema: MoonPieErrorSchema },
  openai: { name: 'OpenAIError', schema: OpenAIErrorSchema },
  anthropic: { name: 'AnthropicError', schema: AnthropicErrorSchema },
};

const SCHEMA_NAMES = new Map<z.ZodType, string>(Object.entries(NAMED_SCHEMAS).map(([name, schema]) => [schema, name]));
const converted = new WeakMap<z.ZodType, Json>();

/** JSON Schema (draft 2020-12, what OpenAPI 3.1 uses) of a request or answer, as the client sends or reads it. */
export function jsonSchemaOf(schema: z.ZodType): Json {
  const hit = converted.get(schema);
  if (hit) return hit;
  let out: Json;
  try {
    const { $schema: _dialect, ...body } = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any', cycles: 'ref', reused: 'inline' }) as Json;
    out = body;
  } catch {
    out = {};
  }
  converted.set(schema, out);
  return out;
}

/** `/v1/jobs/:id/files/*` → `/v1/jobs/{id}/files/{path}` and the parameter names, in order. */
export function openApiPath(path: string): { path: string; params: { name: string; wildcard: boolean }[] } {
  const params: { name: string; wildcard: boolean }[] = [];
  const segments = path.split('/').map((segment) => {
    if (segment === '*') {
      const name = params.some((param) => param.name === 'path') ? 'wildcard' : 'path';
      params.push({ name, wildcard: true });
      return `{${name}}`;
    }
    return segment.replace(/:([A-Za-z0-9_]+)(\([^)]*\))?/g, (_, name: string) => {
      params.push({ name, wildcard: false });
      return `{${name}}`;
    });
  });
  return { path: segments.join('/'), params };
}

/** `GET /v1/jobs/:id/events` → `getV1JobsByIdEvents`. */
export function operationId(method: string, path: string): string {
  const words = path
    .split('/')
    .filter(Boolean)
    .flatMap((segment) => (segment === '*' ? ['wildcard'] : segment.startsWith(':') ? ['by', segment.slice(1)] : segment.split(/[^A-Za-z0-9]+/)))
    .filter(Boolean);
  return [method.toLowerCase(), ...words.map((word) => word[0]?.toUpperCase() + word.slice(1))].join('');
}

export function tagOf(path: string): string {
  for (const [pattern, tag] of TAG_RULES) if (pattern.test(path)) return tag;
  const first = path.split('/').filter((segment) => segment && segment !== 'api' && segment !== 'v1')[0] ?? 'Other';
  return first[0]?.toUpperCase() + first.slice(1);
}

/** The route as a person would say it when docs/API.md has no row for it: `GET /v1/jobs/:id/peaks` → "Jobs: peaks". */
function fallbackSummary(method: string, path: string): string {
  const words = path.split('/').filter((segment) => segment && segment !== 'api' && segment !== 'v1' && !segment.startsWith(':') && segment !== '*');
  if (words.length === 0) return `${method} ${path}`;
  const [head, ...rest] = words.map((word) => word.replace(/[-_]/g, ' '));
  const lead = (head ?? '')[0]?.toUpperCase() + (head ?? '').slice(1);
  return rest.length ? `${lead}: ${rest.join(' ')}` : lead;
}

/** May this credential call the route at all (not counting ownership checks in the handler)? */
export function principalMayCall(principal: Principal, def: RouteDef): boolean {
  if (def.auth === 'public' || def.auth === 'authenticated') return true;
  if (def.auth === 'session') return principal.kind === 'session';
  if (def.auth === 'setup') return false;
  const scopes = routeScopes(def.auth) ?? [];
  const granted = principalScopes(principal);
  return scopes.some((scope) => scopesAllow(granted, scope));
}

function security(def: RouteDef): { security: Json[]; auth: Json; line: string } {
  if (def.auth === 'public') return { security: [], auth: { kind: 'public' }, line: 'No credential needed.' };
  if (def.auth === 'setup') return { security: [{ setupToken: [] }], auth: { kind: 'setup' }, line: 'First-run setup only: send the one-time setup token.' };
  if (def.auth === 'session') return { security: [{ session: [] }], auth: { kind: 'session' }, line: 'A signed-in browser session (not an API key).' };
  const both = [{ bearer: [] }, { session: [] }];
  if (def.auth === 'authenticated') return { security: both, auth: { kind: 'authenticated' }, line: 'Any valid API key or session.' };
  const scopes = routeScopes(def.auth) ?? [];
  const roles = (Object.keys(ROLE_SCOPES) as (keyof typeof ROLE_SCOPES)[]).filter((role) => scopes.some((scope) => scopesAllow(ROLE_SCOPES[role], scope)));
  const line = scopes.length === 1 ? `Needs the \`${scopes[0]}\` scope.` : `Needs one of the scopes ${scopes.map((scope) => `\`${scope}\``).join(', ')}.`;
  return { security: both, auth: { kind: 'scope', scopes: [...scopes], roles }, line };
}

function pascal(text: string): string {
  return text
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => (/^\d/.test(word) ? `K${word}` : word[0]?.toUpperCase() + word.slice(1)))
    .join('');
}

/** Build the document for the routes of one profile. */
export function buildOpenApi(routes: readonly RouteDef[], options: OpenApiOptions): Json {
  const docs = options.docs ?? apiReferenceDocs();
  const schemas: Record<string, Json> = {};
  const paths: Record<string, Record<string, Json>> = {};
  const tags = new Map<string, number>();
  const usedIds = new Set<string>();
  const usedDialects = new Set<Dialect>();

  // Named zod schemas go to components once; others are inlined. `$defs` (recursive shapes) are lifted beside them.
  const ref = (schema: z.ZodType): Json => {
    const name = SCHEMA_NAMES.get(schema);
    const body = jsonSchemaOf(schema);
    const lift = (owner: string, value: Json): Json => {
      const { $defs, ...rest } = value as Json & { $defs?: Record<string, Json> };
      if (!$defs) return rest;
      for (const [defName, def] of Object.entries($defs)) schemas[`${owner}_${defName}`] = def;
      return JSON.parse(JSON.stringify(rest).replaceAll('"#/$defs/', `"#/components/schemas/${owner}_`)) as Json;
    };
    if (!name) return lift('Inline', body);
    schemas[name] ??= lift(name, body);
    return { $ref: `#/components/schemas/${name}` };
  };

  const generatorFor = new Map<string, CapabilityEntry>();
  for (const entry of options.generators ?? []) {
    const key = KIND_CREATE_ROUTES[entry.kind];
    if (key && entry.job_schema && Object.keys(entry.job_schema).length > 0) generatorFor.set(key, entry);
  }

  const sorted = [...routes].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  for (const def of sorted) {
    if (options.only && !principalMayCall(options.only, def)) continue;
    const key = `${def.method} ${def.path}`;
    const meta: RouteMeta = ROUTE_META[key] ?? {};
    const doc = docs.get(routeKey(def.method, def.path));
    const { path, params } = openApiPath(def.path);
    const tag = tagOf(def.path);
    tags.set(tag, (tags.get(tag) ?? 0) + 1);
    const auth = security(def);
    const dialect: Dialect = def.dialect ?? 'moonpie';

    let id = operationId(def.method, def.path);
    for (let n = 2; usedIds.has(id); n += 1) id = `${operationId(def.method, def.path)}${n}`;
    usedIds.add(id);

    const parameters: Json[] = params.map((param) => ({
      name: param.name,
      in: 'path',
      required: true,
      schema: { type: 'string' },
      ...(param.wildcard ? { description: 'The rest of the path; may contain `/`.', 'x-moonpie-wildcard': true } : {}),
    }));
    for (const name of doc?.query ?? []) parameters.push({ name, in: 'query', required: false, schema: { type: 'string' } });
    if (def.auth === 'session' && def.method !== 'GET') parameters.push({ name: HEADER_CSRF, in: 'header', required: true, schema: { type: 'string' }, description: 'The `csrf` value of the session (from sign-in or `GET /api/auth/me`).' });

    const generator = generatorFor.get(key);
    let requestBody: Json | undefined;
    if (meta.body) requestBody = { required: true, content: { 'application/json': { schema: ref(meta.body) } } };
    else if (generator) {
      const name = `${pascal(generator.kind)}JobRequest`;
      schemas[name] = { title: `${generator.title} request`, ...generator.job_schema };
      requestBody = {
        required: true,
        content: { 'application/json': { schema: { $ref: `#/components/schemas/${name}` } }, ...(def.bodyLimit ? { 'multipart/form-data': { schema: { type: 'object' } } } : {}) },
      };
    }

    const status = String(meta.status ?? (generator && generator.kind !== 'voice' ? 202 : 200));
    const success: Json = { description: status === '204' ? 'Done; no body.' : status === '202' ? 'Accepted: the job, queued.' : 'Success.' };
    if (def.stream) success.content = { 'text/event-stream': { schema: { type: 'string', description: 'Server-sent events.' } } };
    else if (meta.response) success.content = { 'application/json': { schema: ref(meta.response) } };
    else if (generator?.kind === 'voice') success.content = { 'audio/*': { schema: { type: 'string', format: 'binary' } } };
    const responses: Json = { [status]: success };
    if (!def.renderError) {
      usedDialects.add(dialect);
      const error = { $ref: `#/components/responses/${ERROR_SCHEMAS[dialect].name}` };
      if (def.auth !== 'public') {
        responses['401'] = error;
        responses['403'] = error;
      }
      if (def.generation || def.stream) responses['429'] = error;
      responses.default = error;
    }

    const summary = meta.summary ?? (doc?.summary || fallbackSummary(def.method, def.path));
    const description = [doc && doc.description !== summary ? doc.description : '', auth.line].filter(Boolean).join('\n\n');
    const operation: Json = {
      operationId: id,
      summary,
      description,
      tags: [tag],
      security: auth.security,
      ...(parameters.length ? { parameters } : {}),
      ...(requestBody ? { requestBody } : {}),
      responses,
      'x-moonpie-auth': auth.auth,
      ...(def.dialect && def.dialect !== 'moonpie' ? { 'x-moonpie-dialect': def.dialect } : {}),
      ...(def.stream ? { 'x-moonpie-stream': true } : {}),
      ...(def.generation ? { 'x-moonpie-generation': true } : {}),
      ...(typeof def.bodyLimit === 'number' ? { 'x-moonpie-body-limit': def.bodyLimit } : {}),
      ...(generator ? { 'x-moonpie-generator': { kind: generator.kind, title: generator.title, model: generator.model, state: generator.state, licence: generator.licence ?? null } } : {}),
    };
    (paths[path] ??= {})[def.method.toLowerCase()] = operation;
  }

  const responses: Record<string, Json> = {};
  for (const dialect of usedDialects) {
    const { name, schema } = ERROR_SCHEMAS[dialect];
    schemas[name] = jsonSchemaOf(schema);
    responses[name] = { description: 'An error.', content: { 'application/json': { schema: { $ref: `#/components/schemas/${name}` } } } };
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'Moon-Pie API',
      version: options.version,
      description:
        'The routes this listener serves. Send `Authorization: Bearer <key>` (or use a signed-in browser session). Jobs are asynchronous: create one, follow `/v1/jobs/{id}/events` or poll `/v1/jobs/{id}`, then fetch the result. The full guide is docs/API.md.',
      license: { name: 'MIT', identifier: 'MIT' },
    },
    servers: [{ url: '/', description: 'This server' }],
    tags: [...tags.keys()].sort().map((name) => ({ name, ...(TAG_DESCRIPTIONS[name] ? { description: TAG_DESCRIPTIONS[name] } : {}), 'x-moonpie-operations': tags.get(name) })),
    paths,
    components: {
      securitySchemes: {
        bearer: { type: 'http', scheme: 'bearer', description: 'An API key (`mp_...`), made under Keys.' },
        session: { type: 'apiKey', in: 'cookie', name: SESSION_COOKIE, description: `A signed-in browser session. Requests that change something also send the \`${HEADER_CSRF}\` header.` },
        setupToken: { type: 'apiKey', in: 'header', name: HEADER_SETUP_TOKEN, description: 'The one-time setup token, until setup is complete.' },
      },
      schemas,
      responses,
    },
    'x-moonpie-profile': options.profile,
  };
}

/** The generators extension's capabilities, without importing it (the core does not depend on its modules). */
function generatorsOf(extensions: readonly ServerExtension[], principal: Principal): CapabilityEntry[] {
  for (const extension of extensions) {
    const capabilities = (extension as { capabilities?: { build?: (who: Principal) => { generators: CapabilityEntry[] } } | null }).capabilities;
    if (capabilities?.build) {
      try {
        return capabilities.build(principal).generators.filter((entry) => entry.allowed);
      } catch {
        return [];
      }
    }
  }
  return [];
}

export function openapiRoutes(ctx: AppContext, extensions: readonly ServerExtension[] = []): RouteDef[] {
  return [
    {
      method: 'GET',
      path: OPENAPI_PATH,
      profiles: API_PROFILES,
      auth: 'authenticated',
      handler: (rc) => {
        const principal = rc.principal as Principal;
        const only = (rc.req.query as Record<string, unknown> | undefined)?.only === 'mine';
        void rc.reply.header('Cache-Control', 'no-store');
        return buildOpenApi(ctx.routes.forProfile(rc.profile), { version: ctx.version, profile: rc.profile, generators: generatorsOf(extensions, principal), only: only ? principal : null });
      },
    },
  ];
}

