import { z } from 'zod';
import { parseLenientJson, parseToolArguments } from '../llm/json-repair.js';
import type { Tool } from './types.js';

type JsonSchema = Record<string, any>;

const schemaCache = new WeakMap<object, JsonSchema>();

/** JSON schema for a tool's arguments, suitable for the `tools` request field. */
export function toolParameters(tool: Tool): JsonSchema {
  if (tool.parameters) return tool.parameters;
  if (!tool.schema) return { type: 'object', properties: {} };
  let cached = schemaCache.get(tool.schema);
  if (!cached) {
    const raw = z.toJSONSchema(tool.schema, { io: 'input', unrepresentable: 'any' }) as JsonSchema;
    cached = simplifySchema(raw);
    schemaCache.set(tool.schema, cached);
  }
  return cached;
}

/** Strip noise that costs tokens and confuses small models. */
function simplifySchema(schema: JsonSchema): JsonSchema {
  if (Array.isArray(schema)) return schema.map(simplifySchema) as unknown as JsonSchema;
  if (!schema || typeof schema !== 'object') return schema;
  const out: JsonSchema = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === '$schema' || k === 'additionalProperties') continue;
    // Tuples: grammar-based servers (llama.cpp) reject `prefixItems` / `items: false`.
    if (k === 'prefixItems') continue;
    if (k === 'items' && (v === false || v === true)) continue;
    out[k] = v && typeof v === 'object' ? simplifySchema(v) : v;
  }
  if (Array.isArray(schema.prefixItems) && schema.prefixItems.length > 0 && out.items === undefined) {
    const kinds = new Set(schema.prefixItems.map((p: JsonSchema) => JSON.stringify(p)));
    out.items = kinds.size === 1 ? simplifySchema(schema.prefixItems[0]) : {};
    out.minItems ??= schema.prefixItems.length;
    out.maxItems ??= schema.prefixItems.length;
  }
  return out;
}

function typeOf(schema: JsonSchema | undefined): string | undefined {
  if (!schema) return undefined;
  if (typeof schema.type === 'string') return schema.type;
  if (Array.isArray(schema.type)) return schema.type.find((t: string) => t !== 'null');
  if (Array.isArray(schema.enum)) return typeof schema.enum[0];
  const alt = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(alt)) return typeOf(alt.find((s: JsonSchema) => s.type !== 'null'));
  return undefined;
}

/**
 * Coerce near-miss values to what the schema expects: numeric strings to
 * numbers, "true"/"false" to booleans, JSON-encoded strings to arrays/objects,
 * wrong-case enum values, and null for optional fields.
 */
export function coerceToSchema(value: unknown, schema: JsonSchema | undefined): unknown {
  if (!schema) return value;
  const alt = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(alt) && !schema.type) {
    const nonNull = alt.filter((s: JsonSchema) => s.type !== 'null');
    if (nonNull.length === 1) return coerceToSchema(value, nonNull[0]);
    return value;
  }
  const type = typeOf(schema);
  if (Array.isArray(schema.enum) && typeof value === 'string' && !schema.enum.includes(value)) {
    const norm = (s: string) => s.toLowerCase().replace(/[\s-]+/g, '_');
    const hit = schema.enum.find((e: unknown) => typeof e === 'string' && norm(e) === norm(value));
    if (hit !== undefined) return hit;
  }
  switch (type) {
    case 'number':
    case 'integer':
      if (typeof value === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(value)) return Number(value);
      return value;
    case 'boolean':
      if (typeof value === 'string') {
        if (/^(true|yes|1)$/i.test(value.trim())) return true;
        if (/^(false|no|0)$/i.test(value.trim())) return false;
      }
      if (value === 1) return true;
      if (value === 0) return false;
      return value;
    case 'string':
      if (typeof value === 'number' || typeof value === 'boolean') return String(value);
      return value;
    case 'array': {
      let arr = value;
      if (typeof arr === 'string') {
        const t = arr.trim();
        if (t.startsWith('[')) {
          const parsed = parseLenientJson(t);
          if (parsed.ok && Array.isArray(parsed.value)) arr = parsed.value;
        } else if (typeOf(schema.items) === 'string') {
          arr = [arr];
        }
      } else if (arr && typeof arr === 'object' && !Array.isArray(arr) && typeOf(schema.items) === 'object') {
        arr = [arr]; // a single object where a list of objects was expected
      }
      if (Array.isArray(arr) && schema.items) return arr.map((v) => coerceToSchema(v, schema.items));
      return arr;
    }
    case 'object': {
      let obj = value;
      if (typeof obj === 'string' && obj.trim().startsWith('{')) {
        const parsed = parseLenientJson(obj);
        if (parsed.ok && parsed.value && typeof parsed.value === 'object') obj = parsed.value;
      }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
      const props: Record<string, JsonSchema> = schema.properties ?? {};
      const required: string[] = Array.isArray(schema.required) ? schema.required : [];
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
        if ((v === null || v === undefined) && !required.includes(k)) continue;
        out[k] = k in props ? coerceToSchema(v, props[k]) : v;
      }
      return out;
    }
    default:
      return value;
  }
}

/** Compact one-line signature such as `{"path": string, "limit"?: integer}`. */
export function describeSchema(schema: JsonSchema, depth = 0): string {
  const type = typeOf(schema);
  if (Array.isArray(schema.enum)) return schema.enum.map((e: unknown) => JSON.stringify(e)).join(' | ');
  if (type === 'object' && schema.properties) {
    if (depth > 2) return 'object';
    const required: string[] = Array.isArray(schema.required) ? schema.required : [];
    const parts = Object.entries(schema.properties as Record<string, JsonSchema>).map(([k, v]) => `"${k}"${required.includes(k) ? '' : '?'}: ${describeSchema(v, depth + 1)}`);
    return `{${parts.join(', ')}}`;
  }
  if (type === 'array') return `${schema.items ? describeSchema(schema.items, depth + 1) : 'any'}[]`;
  return type ?? 'any';
}

export type PreparedArgs =
  | { ok: true; args: Record<string, unknown>; repaired: boolean; truncated: boolean; normalizedJson: string }
  | { ok: false; error: string; kind: 'json' | 'schema'; normalizedJson: string };

/**
 * Turn the raw argument string from the model into validated arguments, or a
 * precise corrective message the model can act on.
 */
export function prepareArgs(tool: Tool, rawArguments: string): PreparedArgs {
  const params = toolParameters(tool);
  const signature = describeSchema(params);
  const parsed = parseToolArguments(rawArguments);
  if (!parsed.ok) {
    return {
      ok: false,
      kind: 'json',
      normalizedJson: '{}',
      error:
        `Invalid arguments for tool "${tool.name}": the arguments were not valid JSON (${parsed.error}).\n` +
        `Expected a JSON object: ${signature}\nCall the tool again with valid JSON arguments.`,
    };
  }
  let value: Record<string, unknown> = { ...parsed.value };
  // Map keys the schema does not know onto real ones: first by spelling
  // (filePath -> file_path), then through the tool's alias table (file_path -> path).
  const known = Object.keys((params.properties as Record<string, unknown>) ?? {});
  const canon = (s: string) => s.toLowerCase().replace(/[_\-\s]/g, '');
  const aliases = Object.entries(tool.aliases ?? {});
  for (const key of Object.keys(value)) {
    if (known.includes(key)) continue;
    const target =
      known.find((k) => canon(k) === canon(key)) ??
      aliases.find(([from]) => from === key)?.[1] ??
      aliases.find(([from]) => canon(from) === canon(key))?.[1];
    if (target && !(target in value)) {
      value[target] = value[key];
      delete value[key];
    }
  }
  value = coerceToSchema(value, params) as Record<string, unknown>;
  const normalizedJson = safeStringify(value);

  if (tool.schema) {
    const result = tool.schema.safeParse(value);
    if (!result.success) {
      const issues = result.error.issues.slice(0, 8).map((issue) => `- ${formatIssue(issue, value)}`);
      return {
        ok: false,
        kind: 'schema',
        normalizedJson,
        error: `Invalid arguments for tool "${tool.name}":\n${issues.join('\n')}\nExpected arguments: ${signature}\nFix the arguments and call the tool again.`,
      };
    }
    return { ok: true, args: result.data as Record<string, unknown>, repaired: parsed.repaired, truncated: parsed.truncated, normalizedJson };
  }
  // JSON-schema-only tools (MCP): check required fields; the server validates the rest.
  const required: string[] = Array.isArray(params.required) ? params.required : [];
  const missing = required.filter((k) => !(k in value));
  if (missing.length > 0) {
    return {
      ok: false,
      kind: 'schema',
      normalizedJson,
      error: `Invalid arguments for tool "${tool.name}":\n${missing.map((m) => `- ${m}: required but missing`).join('\n')}\nExpected arguments: ${signature}\nFix the arguments and call the tool again.`,
    };
  }
  return { ok: true, args: value, repaired: parsed.repaired, truncated: parsed.truncated, normalizedJson };
}

function formatIssue(issue: z.core.$ZodIssue, value: unknown): string {
  const path = issue.path.length ? issue.path.map(String).join('.') : '(arguments)';
  let current: unknown = value;
  for (const key of issue.path) current = current && typeof current === 'object' ? (current as Record<PropertyKey, unknown>)[key as PropertyKey] : undefined;
  if (issue.code === 'invalid_type' && current === undefined) return `${path}: required but missing`;
  if (issue.code === 'unrecognized_keys') return `${path}: unknown keys ${(issue as { keys?: string[] }).keys?.join(', ')}`;
  return `${path}: ${issue.message}`;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '{}';
  } catch {
    return '{}';
  }
}
