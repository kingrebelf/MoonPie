/**
 * The OpenAPI document of this server (`GET /v1/openapi.json`, docs/API.md "OpenAPI document") as the explorer page
 * uses it: flat operations, grouped by tag, filtered, with example bodies made from the schemas. No dependency: the
 * document is small and only the parts below are read.
 */
import type { Scope } from '../../api';

export const OPENAPI_PATH = '/v1/openapi.json';

export type HttpVerb = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export const VERBS: readonly HttpVerb[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

export type JsonSchema = {
  $ref?: string;
  type?: string | string[];
  title?: string;
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  const?: unknown;
  default?: unknown;
  examples?: unknown[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  allOf?: JsonSchema[];
  additionalProperties?: boolean | JsonSchema;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  maxItems?: number;
  format?: string;
  [key: string]: unknown;
};

export interface OpenApiParameter { name: string; in: 'path' | 'query' | 'header' | 'cookie'; required?: boolean; description?: string; schema?: JsonSchema; 'x-moonpie-wildcard'?: boolean }
export interface OpenApiMedia { schema?: JsonSchema }
export interface MoonPieAuth { kind: 'public' | 'session' | 'setup' | 'authenticated' | 'scope'; scopes?: Scope[]; roles?: string[] }

export interface OpenApiOperation {
  operationId: string;
  summary?: string;
  description?: string;
  tags?: string[];
  parameters?: OpenApiParameter[];
  requestBody?: { required?: boolean; content: Record<string, OpenApiMedia> };
  responses?: Record<string, { $ref?: string; description?: string; content?: Record<string, OpenApiMedia> }>;
  'x-moonpie-auth'?: MoonPieAuth;
  'x-moonpie-stream'?: boolean;
  'x-moonpie-generation'?: boolean;
  'x-moonpie-dialect'?: string;
  'x-moonpie-body-limit'?: number;
  'x-moonpie-generator'?: { kind: string; title: string; model: string; state: string; licence: string | null };
}

export interface OpenApiDoc {
  openapi: string;
  info: { title: string; version: string; description?: string };
  tags?: { name: string; description?: string }[];
  paths: Record<string, Partial<Record<Lowercase<HttpVerb>, OpenApiOperation>>>;
  components?: { schemas?: Record<string, JsonSchema> };
  'x-moonpie-profile'?: string;
}

export interface ExplorerOp {
  /** `GET /v1/jobs/{id}`: unique, used as the anchor. */
  key: string;
  method: HttpVerb;
  path: string;
  tag: string;
  summary: string;
  description: string;
  op: OpenApiOperation;
}

export interface TagGroup { tag: string; description: string; ops: ExplorerOp[] }

/** Every operation of the document, in path order. */
export function listOperations(doc: OpenApiDoc): ExplorerOp[] {
  const out: ExplorerOp[] = [];
  for (const [path, item] of Object.entries(doc.paths ?? {})) {
    for (const method of VERBS) {
      const op = item[method.toLowerCase() as Lowercase<HttpVerb>];
      if (!op) continue;
      out.push({ key: `${method} ${path}`, method, path, tag: op.tags?.[0] ?? 'Other', summary: op.summary ?? '', description: op.description ?? '', op });
    }
  }
  return out;
}

/** Operations by tag, in the document's tag order (tags it does not list go last, by name). */
export function groupByTag(ops: readonly ExplorerOp[], doc: OpenApiDoc): TagGroup[] {
  const described = new Map((doc.tags ?? []).map((tag, index) => [tag.name, { index, description: tag.description ?? '' }]));
  const groups = new Map<string, ExplorerOp[]>();
  for (const op of ops) groups.set(op.tag, [...(groups.get(op.tag) ?? []), op]);
  return [...groups.entries()]
    .map(([tag, list]) => ({ tag, description: described.get(tag)?.description ?? '', ops: list }))
    .sort((a, b) => (described.get(a.tag)?.index ?? 1e6) - (described.get(b.tag)?.index ?? 1e6) || a.tag.localeCompare(b.tag));
}

export interface Caller {
  has(scope: Scope): boolean;
  /** Signed in with a browser session (the explorer always is; a key is not). */
  session: boolean;
}

/** Could this caller run the operation (ownership checks in the handler aside)? */
export function canCall(op: OpenApiOperation, caller: Caller): boolean {
  const auth = op['x-moonpie-auth'];
  if (!auth) return true;
  switch (auth.kind) {
    case 'public':
    case 'authenticated':
      return true;
    case 'session':
      return caller.session;
    case 'setup':
      return false;
    case 'scope':
      return (auth.scopes ?? []).some((scope) => caller.has(scope));
  }
}

export interface OpFilter {
  query?: string;
  verbs?: ReadonlySet<HttpVerb>;
  tag?: string | null;
  caller?: Caller | null;
}

/** Search by path, summary, description, tag and operation id; all words must match. */
export function filterOperations(ops: readonly ExplorerOp[], filter: OpFilter): ExplorerOp[] {
  const words = (filter.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  return ops.filter((op) => {
    if (filter.verbs && filter.verbs.size > 0 && !filter.verbs.has(op.method)) return false;
    if (filter.tag && op.tag !== filter.tag) return false;
    if (filter.caller && !canCall(op.op, filter.caller)) return false;
    if (words.length === 0) return true;
    const hay = `${op.method} ${op.path} ${op.summary} ${op.description} ${op.tag} ${op.op.operationId}`.toLowerCase();
    return words.every((word) => hay.includes(word));
  });
}

export function verbCounts(ops: readonly ExplorerOp[]): Record<HttpVerb, number> {
  const counts = { GET: 0, POST: 0, PUT: 0, PATCH: 0, DELETE: 0 } as Record<HttpVerb, number>;
  for (const op of ops) counts[op.method] += 1;
  return counts;
}

/** Follow `#/components/schemas/<name>` references (guarded against loops). */
export function resolveSchema(schema: JsonSchema | undefined, doc: OpenApiDoc, seen: ReadonlySet<string> = new Set()): JsonSchema {
  if (!schema) return {};
  const ref = schema.$ref;
  if (!ref) return schema;
  if (seen.has(ref)) return { description: `(see ${ref.split('/').pop() ?? ref})` };
  const name = ref.replace('#/components/schemas/', '');
  const target = doc.components?.schemas?.[name];
  return target ? resolveSchema(target, doc, new Set([...seen, ref])) : {};
}

/** The name of a referenced schema (`ApiKeyCreate`), or null for an inline one. */
export function schemaName(schema: JsonSchema | undefined): string | null {
  return schema?.$ref ? (schema.$ref.split('/').pop() ?? null) : null;
}

/** The JSON request body schema of an operation, if it takes one. */
export function requestSchema(op: OpenApiOperation): JsonSchema | null {
  return op.requestBody?.content['application/json']?.schema ?? null;
}

/** The first type of a schema that is not `null`. */
export function mainType(schema: JsonSchema): string | undefined {
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  return types.find((type) => type !== 'null') ?? types[0] ?? (schema.properties ? 'object' : undefined);
}

/**
 * A body to start from: defaults, then the first enum value, for the required fields (and the fields with a default).
 * Strings the schema says nothing about stay empty, for the user to fill.
 */
export function exampleFor(schema: JsonSchema | undefined, doc: OpenApiDoc, depth = 0): unknown {
  const s = resolveSchema(schema, doc);
  if (s.default !== undefined) return s.default;
  if (Array.isArray(s.examples) && s.examples.length) return s.examples[0];
  if (s.const !== undefined) return s.const;
  if (Array.isArray(s.enum) && s.enum.length) return s.enum[0];
  const variants = s.anyOf ?? s.oneOf;
  if (variants?.length) return exampleFor(variants.find((variant) => mainType(resolveSchema(variant, doc)) !== 'null') ?? variants[0], doc, depth);
  if (s.allOf?.length) return Object.assign({}, ...s.allOf.map((part) => exampleFor(part, doc, depth) as object));
  switch (mainType(s)) {
    case 'object': {
      if (depth > 4) return {};
      const out: Record<string, unknown> = {};
      const required = new Set(s.required ?? []);
      for (const [name, prop] of Object.entries(s.properties ?? {})) {
        const resolved = resolveSchema(prop, doc);
        if (required.has(name) || resolved.default !== undefined) out[name] = exampleFor(prop, doc, depth + 1);
      }
      return out;
    }
    case 'array':
      return [];
    case 'integer':
    case 'number':
      return typeof s.minimum === 'number' ? s.minimum : 0;
    case 'boolean':
      return false;
    case 'null':
      return null;
    case 'string':
      return '';
    default:
      return null;
  }
}

/** Path parameters filled in, each encoded; a wildcard keeps its slashes. */
export function fillPath(path: string, values: Record<string, string>, wildcards: ReadonlySet<string> = new Set()): string {
  return path.replace(/\{([^}]+)\}/g, (_, name: string) => {
    const value = values[name] ?? '';
    return wildcards.has(name) ? value.split('/').map(encodeURIComponent).join('/') : encodeURIComponent(value);
  });
}

export function pathParams(op: OpenApiOperation): OpenApiParameter[] {
  return (op.parameters ?? []).filter((param) => param.in === 'path');
}

export function queryParams(op: OpenApiOperation): OpenApiParameter[] {
  return (op.parameters ?? []).filter((param) => param.in === 'query');
}

/** Parameters still empty. */
export function missingParams(op: OpenApiOperation, values: Record<string, string>): string[] {
  return pathParams(op).filter((param) => !(values[param.name] ?? '').trim()).map((param) => param.name);
}

/** The call as curl, with the key read from the environment. */
export function curlFor(method: HttpVerb, url: string, op: OpenApiOperation, body: string | null): string {
  const lines = [`curl -s${op['x-moonpie-stream'] ? 'N' : ''}${method === 'GET' ? '' : ` -X ${method}`} "${url}"`];
  if (op['x-moonpie-auth']?.kind !== 'public') lines.push('  -H "Authorization: Bearer $MOONPIE_API_KEY"');
  if (body !== null && body.trim()) {
    let payload = body.trim();
    try {
      payload = JSON.stringify(JSON.parse(body));
    } catch {
      /* keep what is in the editor */
    }
    lines.push('  -H "Content-Type: application/json"', `  -d '${payload.replace(/'/g, `'\\''`)}'`);
  }
  return lines.join(' \\\n');
}

/** Who may call, in plain words. */
export function authLabel(op: OpenApiOperation): string {
  const auth = op['x-moonpie-auth'];
  switch (auth?.kind) {
    case 'public':
      return 'Open';
    case 'session':
      return 'Signed-in session';
    case 'setup':
      return 'Setup token';
    case 'authenticated':
      return 'Any key';
    case 'scope':
      return (auth.scopes ?? []).join(' or ');
    default:
      return 'Key';
  }
}

/** The same, short enough for a chip: `images +3`. */
export function authChip(op: OpenApiOperation): string {
  const scopes = op['x-moonpie-auth']?.kind === 'scope' ? (op['x-moonpie-auth'].scopes ?? []) : [];
  return scopes.length > 2 ? `${scopes[0]} +${scopes.length - 1}` : authLabel(op);
}

/** Changes something on the server: the runner asks first. */
export function isWrite(method: HttpVerb): boolean {
  return method !== 'GET';
}

/** A schema's one-line type: `string`, `integer 1-12`, `"a" | "b"`, `array of string`, `ApiKey`. */
export function typeLabel(schema: JsonSchema | undefined, doc: OpenApiDoc): string {
  const name = schemaName(schema);
  const s = resolveSchema(schema, doc);
  if (Array.isArray(s.enum)) return s.enum.slice(0, 6).map((value) => JSON.stringify(value)).join(' | ') + (s.enum.length > 6 ? ' | …' : '');
  if (s.const !== undefined) return JSON.stringify(s.const);
  const variants = s.anyOf ?? s.oneOf;
  if (variants?.length) return variants.map((variant) => typeLabel(variant, doc)).join(' or ');
  const types = Array.isArray(s.type) ? s.type : s.type ? [s.type] : [];
  let label = types.length ? types.join(' or ') : name ?? (s.properties ? 'object' : 'any');
  if (mainType(s) === 'array' && s.items) label = `array of ${typeLabel(s.items, doc)}`;
  const range = typeof s.minimum === 'number' || typeof s.maximum === 'number' ? ` ${s.minimum ?? '…'}–${s.maximum ?? '…'}` : '';
  const length = typeof s.maxLength === 'number' ? ` ≤${s.maxLength} chars` : '';
  return `${name && mainType(s) === 'object' ? name : label}${range}${length}`;
}
