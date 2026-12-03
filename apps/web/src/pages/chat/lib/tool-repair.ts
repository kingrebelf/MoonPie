/**
 * Tool-call repair for the browser tool loop, built on the agent harness's own parsers
 * (`@moonpie/harness/json-repair` and `@moonpie/harness/toolcall-text`, which have no Node dependencies).
 *
 * Local models often get tool calls slightly wrong: single quotes, trailing commas, a code fence around the JSON,
 * arguments cut off at the end, a tool name written as `functions.web_search`, or the whole call written as text
 * (`<tool_call>{…}</tool_call>`, `<function=web_search>…</function>`) instead of in the `tool_calls` field.
 * `prepareCall` turns what the model sent into clean JSON arguments, or into a precise message that tells the model
 * exactly what to fix so it can call the tool again.
 *
 * Pure: no DOM, no React, no API import.
 */
import { parseToolArguments } from '@moonpie/harness/json-repair';
import type { ChatTool } from '../../../api';
import type { ChatToolFix } from './model';

type Schema = Record<string, unknown>;

export type PreparedCall =
  | { ok: true; name: string; arguments: string; args: Record<string, unknown>; fix: ChatToolFix | null }
  | {
      ok: false;
      /** The full message the model reads as the tool result: what was wrong and what to send instead. */
      message: string;
      /** One short sentence for the person (shown on the tool card). */
      error: string;
    };

const canon = (s: string): string => s.toLowerCase().replace(/[_\-\s.]/g, '');

function typeOf(schema: Schema | undefined): string | undefined {
  if (!schema) return undefined;
  const t = schema['type'];
  if (typeof t === 'string') return t;
  if (Array.isArray(t)) return t.find((x) => x !== 'null') as string | undefined;
  if (Array.isArray(schema['enum'])) return typeof schema['enum'][0];
  return undefined;
}

const propsOf = (schema: Schema | undefined): Record<string, Schema> => {
  const p = schema?.['properties'];
  return p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, Schema>) : {};
};
const requiredOf = (schema: Schema | undefined): string[] => {
  const r = schema?.['required'];
  return Array.isArray(r) ? r.filter((k): k is string => typeof k === 'string') : [];
};

/** A one-line signature such as `{"query": string, "max_results"?: integer}`, for the corrective message. */
export function describeParams(schema: Schema | undefined, depth = 0): string {
  if (!schema) return '{}';
  if (Array.isArray(schema['enum'])) return schema['enum'].map((e) => JSON.stringify(e)).join(' | ');
  const type = typeOf(schema);
  if (type === 'object' || (!type && schema['properties'])) {
    if (depth > 2) return 'object';
    const req = requiredOf(schema);
    const parts = Object.entries(propsOf(schema)).map(([k, v]) => `"${k}"${req.includes(k) ? '' : '?'}: ${describeParams(v, depth + 1)}`);
    return `{${parts.join(', ')}}`;
  }
  if (type === 'array') {
    const items = schema['items'];
    return `${items && typeof items === 'object' ? describeParams(items as Schema, depth + 1) : 'any'}[]`;
  }
  return type ?? 'any';
}

/** A filled-in example of the arguments, using each required field's description as a hint. */
function exampleArgs(schema: Schema | undefined): string {
  const out: Record<string, unknown> = {};
  const props = propsOf(schema);
  for (const k of requiredOf(schema)) {
    const t = typeOf(props[k]);
    out[k] = t === 'number' || t === 'integer' ? 1 : t === 'boolean' ? true : t === 'array' ? [] : t === 'object' ? {} : '…';
  }
  return JSON.stringify(out);
}

/** Near-miss values the schema can take as they are meant: "3" for a number, "true" for a boolean, 42 for a string. */
function coerce(value: unknown, schema: Schema | undefined): unknown {
  const type = typeOf(schema);
  if (Array.isArray(schema?.['enum']) && typeof value === 'string' && !schema['enum'].includes(value)) {
    const hit = schema['enum'].find((e) => typeof e === 'string' && canon(e) === canon(value));
    if (hit !== undefined) return hit;
  }
  if ((type === 'number' || type === 'integer') && typeof value === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(value)) return Number(value);
  if (type === 'boolean' && typeof value === 'string') {
    if (/^(true|yes)$/i.test(value.trim())) return true;
    if (/^(false|no)$/i.test(value.trim())) return false;
  }
  if (type === 'string' && (typeof value === 'number' || typeof value === 'boolean')) return String(value);
  return value;
}

function matches(value: unknown, schema: Schema | undefined): boolean {
  const type = typeOf(schema);
  switch (type) {
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'array': return Array.isArray(value);
    case 'object': return typeof value === 'object' && value !== null && !Array.isArray(value);
    default: return true;
  }
}

/** The offered tool a name refers to: exact, then without a `functions.` prefix, then ignoring case and separators. */
export function resolveToolName(name: string, offered: readonly ChatTool[]): string | null {
  const names = offered.map((t) => t.function.name);
  if (names.includes(name)) return name;
  const bare = name.trim().replace(/^(functions?|tools?)[.:/]/i, '');
  if (names.includes(bare)) return bare;
  return names.find((n) => canon(n) === canon(bare)) ?? null;
}

/**
 * Check one call against the offered tools. On success the name and arguments are the clean versions to run (and to
 * replay to the server, which needs valid JSON); `fix` says what had to be repaired, if anything.
 */
export function prepareCall(call: { name: string; arguments: string }, offered: readonly ChatTool[]): PreparedCall {
  const names = offered.map((t) => t.function.name);
  const name = resolveToolName(call.name, offered);
  if (!name) {
    return {
      ok: false,
      error: `The model asked for a tool named "${call.name}", which does not exist. It was told the right names.`,
      message: `There is no tool named "${call.name}". The tools are: ${names.join(', ')}. Call one of them by its exact name.`,
    };
  }
  const tool = offered.find((t) => t.function.name === name);
  const schema = tool?.function.parameters as Schema | undefined;
  const signature = describeParams(schema);
  const example = exampleArgs(schema);
  const again = `Call ${name} again with the arguments as one JSON object, for example ${example}. Expected: ${signature}.`;

  const parsed = parseToolArguments(call.arguments ?? '');
  if (!parsed.ok) {
    return {
      ok: false,
      error: 'The model sent arguments that could not be read. It was asked to send them again.',
      message: `Invalid arguments for tool "${name}": they are not valid JSON (${parsed.error}). ${again}`,
    };
  }
  if (parsed.truncated) {
    return {
      ok: false,
      error: 'The model’s arguments were cut off. It was asked to send them again.',
      message: `Invalid arguments for tool "${name}": the JSON was cut off before it ended (a closing quote or bracket is missing). Send the complete arguments. ${again}`,
    };
  }

  let fix: ChatToolFix | null = name !== call.name ? 'renamed' : parsed.repaired ? 'repaired' : null;
  const props = propsOf(schema);
  const known = Object.keys(props);
  const value: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed.value)) {
    // A key spelled differently (Query, max-results) is mapped onto the real one.
    const target = known.includes(k) ? k : (known.find((x) => canon(x) === canon(k)) ?? k);
    if (target !== k) fix ??= 'repaired';
    if (target in value) continue;
    const c = coerce(v, props[target]);
    if (c !== v) fix ??= 'repaired';
    value[target] = c;
  }

  const problems: string[] = [];
  for (const k of requiredOf(schema)) {
    const v = value[k];
    if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) problems.push(`"${k}" is missing`);
  }
  for (const [k, v] of Object.entries(value)) {
    if (!(k in props) || v === null || v === undefined) continue;
    if (!matches(v, props[k])) problems.push(`"${k}" must be ${describeParams(props[k])}, got ${Array.isArray(v) ? 'an array' : typeof v}`);
  }
  if (problems.length > 0) {
    return {
      ok: false,
      error: `The model’s arguments were incomplete (${problems[0]}). It was asked to fix them.`,
      message: `Invalid arguments for tool "${name}": ${problems.join('; ')}. ${again}`,
    };
  }
  return { ok: true, name, args: value, arguments: JSON.stringify(value), fix };
}

/**
 * Arguments as they are sent back to the server in a replayed transcript. The chat template parses them, so they must
 * be valid JSON: repaired when possible, else an empty object.
 */
export function wireArguments(raw: string | undefined): string {
  const text = (raw ?? '').trim();
  if (!text) return '{}';
  try {
    const v = JSON.parse(text) as unknown;
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) return text;
  } catch {
    /* repaired below */
  }
  const parsed = parseToolArguments(text);
  return parsed.ok ? JSON.stringify(parsed.value) : '{}';
}
