/**
 * JSON Schema helpers for the settings forms. The schema is what `GET /api/settings/schema` serves (draft 2020-12,
 * generated from the server's zod `ConfigSchema`): every label, help text, default and limit on a settings form is
 * read from it here, so the forms cannot drift from the server.
 */

export interface SchemaNode {
  type?: string | string[];
  title?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  const?: unknown;
  anyOf?: SchemaNode[];
  /** A discriminated union (zod writes `z.discriminatedUnion` this way). */
  oneOf?: SchemaNode[];
  properties?: Record<string, SchemaNode>;
  required?: string[];
  additionalProperties?: SchemaNode | boolean;
  items?: SchemaNode | false;
  prefixItems?: SchemaNode[];
  propertyNames?: SchemaNode;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  pattern?: string;
  format?: string;
}

export type Path = readonly (string | number)[];

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export const same = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);
export const clone = <T,>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));
export const pathKey = (path: Path): string => path.join('.');

export function getAt(root: unknown, path: Path): unknown {
  let cur: unknown = root;
  for (const key of path) {
    if (Array.isArray(cur)) cur = cur[Number(key)];
    else if (isObj(cur)) cur = cur[String(key)];
    else return undefined;
  }
  return cur;
}

/** Set a value in place, creating objects on the way. `undefined` removes the key. */
export function setAt(root: unknown, path: Path, value: unknown): void {
  let cur: unknown = root;
  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i] as string | number;
    const container = cur as Record<string, unknown>;
    if (!isObj(container[key as string]) && !Array.isArray(container[key as string])) container[key as string] = typeof path[i + 1] === 'number' ? [] : {};
    cur = container[key as string];
  }
  const last = path[path.length - 1] as string | number;
  const container = cur as Record<string, unknown>;
  if (value === undefined && !Array.isArray(container)) delete container[last as string];
  else container[last as string] = value;
}

/** The schema of the value at `path` (object properties, record values, array items). */
export function schemaAt(root: SchemaNode | undefined, path: Path): SchemaNode | undefined {
  let cur = root;
  for (const key of path) {
    if (!cur) return undefined;
    const items = itemsOf(cur, Number(key));
    if (typeof key === 'number') cur = items;
    else if (cur.properties?.[key]) cur = cur.properties[key];
    else if (isObj(cur.additionalProperties)) cur = cur.additionalProperties;
    else if (items && /^\d+$/.test(key)) cur = items;
    else return undefined;
  }
  return cur ? plain(cur) : cur;
}

/** The schema of element `index` of an array schema: a tuple position (`prefixItems`), else `items`. */
export function itemsOf(s: SchemaNode, index = 0): SchemaNode | undefined {
  return s.prefixItems?.[index] ?? (s.items ? s.items : undefined);
}

/**
 * `anyOf: [X, {type: "null"}]` (how the server writes "X or not set") as X made nullable, so the rest of this file
 * sees one node with a type, limits and the outer description and default.
 */
export function plain(s: SchemaNode): SchemaNode {
  if (s.type !== undefined || !s.anyOf) return s;
  const rest = s.anyOf.filter((a) => !types(a).includes('null'));
  if (rest.length !== 1 || rest.length === s.anyOf.length) return s;
  const only = rest[0] as SchemaNode;
  const { anyOf: _gone, ...outer } = s;
  return { ...only, ...outer, type: [...types(only), 'null'] };
}

const MAX_SAFE = 9007199254740991;
export const types = (s: SchemaNode): string[] => (Array.isArray(s.type) ? s.type : s.type ? [s.type] : []);
export const nullable = (s: SchemaNode): boolean => types(s).includes('null') || (s.anyOf?.some((a) => types(a).includes('null')) ?? false);
export const maxOf = (s: SchemaNode): number | undefined => (s.maximum === undefined || s.maximum >= MAX_SAFE ? undefined : s.maximum);

/** `^studio:(images|3d|sound|video)$` → the four values it allows. Null when the pattern is anything else. */
function patternChoices(pattern: string): string[] | null {
  const m = /^\^([A-Za-z0-9:._-]*)\(([A-Za-z0-9:._|-]+)\)\$$/.exec(pattern);
  return m ? (m[2] as string).split('|').map((alt) => `${m[1]}${alt}`) : null;
}

/** The closed list of values a schema allows, when it has one: `enum`, or an `anyOf` of constants and simple patterns. */
export function choices(s: SchemaNode): string[] | null {
  if (s.enum && s.enum.every((v) => typeof v === 'string')) return s.enum as string[];
  if (!s.anyOf) return null;
  const out: string[] = [];
  for (const alt of s.anyOf) {
    if (types(alt).includes('null')) continue;
    if (typeof alt.const === 'string') out.push(alt.const);
    else if (alt.enum && alt.enum.every((v) => typeof v === 'string')) out.push(...(alt.enum as string[]));
    else if (alt.pattern && patternChoices(alt.pattern)) out.push(...(patternChoices(alt.pattern) as string[]));
    else return null;
  }
  return out.length ? out : null;
}

/** A closed list of numbers (`gpus_per_replica`: 0, 1 or 2), when the schema is one. */
export function numberChoices(s: SchemaNode): number[] | null {
  if (s.enum && s.enum.length > 0 && s.enum.every((v) => typeof v === 'number')) return s.enum as number[];
  const alts = s.anyOf?.filter((a) => !types(a).includes('null'));
  if (!alts || alts.length === 0 || !alts.every((a) => typeof a.const === 'number')) return null;
  return alts.map((a) => a.const as number);
}

export type Kind = 'boolean' | 'choice' | 'numchoice' | 'number' | 'string' | 'strings' | 'numbers' | 'rows' | 'tuples' | 'list' | 'record' | 'map' | 'group' | 'json';
const SCALARS: readonly Kind[] = ['boolean', 'choice', 'numchoice', 'number', 'string'];

/** Which control draws a schema node. `json` is left for values the schema leaves open (any JSON is valid there). */
export function kindOf(node: SchemaNode): Kind {
  const s = plain(node);
  if (choices(s)) return 'choice';
  if (numberChoices(s)) return 'numchoice';
  const t = types(s).filter((x) => x !== 'null');
  if (t.includes('boolean')) return 'boolean';
  if (t.includes('integer') || t.includes('number')) return 'number';
  if (t.includes('string')) return 'string';
  if (t.includes('array')) {
    const item = s.items ? s.items : undefined;
    const it = item ? types(item) : [];
    if (item && !choices(item) && it.includes('string')) return 'strings';
    if (it.includes('integer') || it.includes('number')) return 'numbers';
    if (it.includes('array') && item?.prefixItems?.every((p) => kindOf(p) === 'number')) return 'tuples';
    if (it.includes('object') && item?.properties) return Object.values(item.properties).every((p) => SCALARS.includes(kindOf(p))) ? 'rows' : 'list';
    return 'json';
  }
  if (t.includes('object')) {
    const props = Object.keys(s.properties ?? {});
    if (props.length > 0) return 'group';
    if (isObj(s.additionalProperties)) {
      const value = kindOf(s.additionalProperties);
      if (SCALARS.includes(value)) return 'record';
      if (value === 'group') return 'map';
    }
    return 'json';
  }
  return 'json';
}

const ACRONYMS = new Set(['ip', 'rpm', 'tpm', 'llm', 'cors', 'ttl', 'url', 'id', 'gpu', 'gpus', 'vram', 'ram', 'api', 'mcp', 'cpu', 'ui', 'ro', 'http', 'smi', 'kwh', 'tts', 'ctx', 'gguf', 'tmp']);
const UNITS: [suffix: RegExp, unit: string][] = [
  [/_ms$/, 'ms'], [/_s$/, 's'], [/_seconds$/, 's'], [/_mb$/, 'MiB'], [/_bytes$/, 'bytes'], [/_days$/, 'days'], [/_hours$/, 'h'], [/_h$/, 'h'], [/_pct$/, '%'], [/_percent$/, '%'],
  [/(^|_)rpm$/, '/ min'], [/_per_min$/, '/ min'], [/(^|_)tpm$/, 'tokens / min'], [/_per_kwh$/, '/ kWh'], [/_port(_base)?$/, ''], [/^port$/, ''],
];

/** The unit a field name carries (`heartbeat_s` → "s"). Units are part of the name by convention of the config. */
export function unitOf(key: string): string | undefined {
  for (const [re, unit] of UNITS) if (re.test(key)) return unit || undefined;
  return undefined;
}

/** A readable label from a config key: `ip_auth_failures_per_min` → "IP auth failures per min". */
export function labelOf(key: string, s?: SchemaNode): string {
  if (s?.title) return s.title;
  const bare = key.replace(/_(ms|s|mb|bytes|pct)$/, '');
  const words = bare.split(/[_\s]+/).filter(Boolean).map((w) => (ACRONYMS.has(w.toLowerCase()) ? w.toUpperCase().replace(/^GPUS$/, 'GPUs').replace(/^KWH$/, 'kWh') : w));
  const text = words.join(' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A large number of seconds, bytes or MiB in words, to sit beside the raw value. */
export function humanValue(value: unknown, unit: string | undefined): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (unit === 's' && value >= 120) {
    const d = value / 86_400;
    const h = value / 3600;
    const m = value / 60;
    const fmt = (n: number, word: string): string => `${Number.isInteger(n) ? n : n.toFixed(1)} ${word}${n === 1 ? '' : 's'}`;
    return d >= 1 ? fmt(d, 'day') : h >= 1 ? fmt(h, 'hour') : fmt(m, 'minute');
  }
  if (unit === 'bytes' && value >= 1024) {
    const mib = value / 1_048_576;
    return mib >= 1024 ? `${+(mib / 1024).toFixed(2)} GiB` : mib >= 1 ? `${+mib.toFixed(2)} MiB` : `${+(value / 1024).toFixed(1)} KiB`;
  }
  if (unit === 'MiB' && value >= 1024) return `${+(value / 1024).toFixed(2)} GiB`;
  return null;
}

export function showValue(v: unknown): string {
  if (v === undefined) return 'not set';
  if (v === null) return 'none';
  if (typeof v === 'string') return v === '' ? '(empty)' : v;
  if (typeof v === 'boolean') return v ? 'on' : 'off';
  if (Array.isArray(v) && v.every((x) => typeof x !== 'object')) return v.length ? v.join(', ') : '(empty list)';
  const text = JSON.stringify(v);
  return text.length > 80 ? `${text.slice(0, 77)}…` : text;
}

export interface Problem {
  path: string;
  message: string;
}

/** Check a value against its schema the way the server will: type, range, length, pattern, choices, required keys. */
export function validate(node: SchemaNode | undefined, value: unknown, path: Path = [], out: Problem[] = []): Problem[] {
  if (!node) return out;
  const s = plain(node);
  const where = pathKey(path);
  const add = (message: string): void => void out.push({ path: where, message });
  if (value === undefined) return out;
  if (value === null) {
    if (!nullable(s) && types(s).length > 0) add('must not be empty');
    return out;
  }
  const options = choices(s);
  if (options) {
    if (typeof value !== 'string' || !options.includes(value)) add(`must be one of ${options.join(', ')}`);
    return out;
  }
  const numbers = numberChoices(s);
  if (numbers) {
    if (typeof value !== 'number' || !numbers.includes(value)) add(`must be one of ${numbers.join(', ')}`);
    return out;
  }
  const t = types(s).filter((x) => x !== 'null');
  if (t.includes('integer') || t.includes('number')) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return add('must be a number'), out;
    if (t.includes('integer') && !t.includes('number') && !Number.isInteger(value)) add('must be a whole number');
    if (s.minimum !== undefined && value < s.minimum) add(`must be at least ${s.minimum}`);
    const max = maxOf(s);
    if (max !== undefined && value > max) add(`must be at most ${max}`);
    return out;
  }
  if (t.includes('boolean')) {
    if (typeof value !== 'boolean') add('must be on or off');
    return out;
  }
  if (t.includes('string')) {
    if (typeof value !== 'string') return add('must be text'), out;
    if (s.minLength !== undefined && value.length < s.minLength) add(s.minLength === 1 ? 'must not be empty' : `needs at least ${s.minLength} characters`);
    if (s.maxLength !== undefined && value.length > s.maxLength) add(`must be at most ${s.maxLength} characters`);
    if (s.pattern) {
      try {
        if (!new RegExp(s.pattern).test(value)) add(`must match ${s.pattern}`);
      } catch {
        /* a pattern JavaScript cannot compile: the server decides */
      }
    }
    if (s.format === 'uri' && !/^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(value)) add('must be a URL');
    return out;
  }
  if (t.includes('array')) {
    if (!Array.isArray(value)) return add('must be a list'), out;
    if (s.minItems !== undefined && value.length < s.minItems) add(`needs at least ${s.minItems} ${s.minItems === 1 ? 'entry' : 'entries'}`);
    if (s.maxItems !== undefined && value.length > s.maxItems) add(`takes at most ${s.maxItems} ${s.maxItems === 1 ? 'entry' : 'entries'}`);
    value.forEach((item, i) => validate(itemsOf(s, i), item, [...path, i], out));
    return out;
  }
  if (t.includes('object')) {
    if (!isObj(value)) return add('must be an object'), out;
    for (const key of s.required ?? []) if (value[key] === undefined || value[key] === '') out.push({ path: pathKey([...path, key]), message: 'is required' });
    for (const [key, child] of Object.entries(value)) {
      const sub = s.properties?.[key] ?? (isObj(s.additionalProperties) ? s.additionalProperties : undefined);
      if (sub) validate(sub, child, [...path, key], out);
    }
  }
  return out;
}

export interface Change {
  /** Dotted, for display. Keys can hold dots themselves (host names, model ids): use `keys` to address the value. */
  path: string;
  keys: Path;
  from: unknown;
  to: unknown;
}

/** Leaf-level differences: objects are walked, arrays and scalars compared whole. */
export function changesBetween(before: unknown, after: unknown, path: Path = [], out: Change[] = []): Change[] {
  if (same(before, after)) return out;
  if (isObj(before) && isObj(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) changesBetween(before[key], after[key], [...path, key], out);
    return out;
  }
  out.push({ path: pathKey(path), keys: path, from: before, to: after });
  return out;
}

/**
 * The body of `PATCH /api/settings` that turns `before` into `after`: a JSON Merge Patch (objects merge, arrays and
 * scalars replace, `null` removes a key). Keys that `after` dropped are sent as `null` and also listed in `removed`.
 */
export function patchBetween(before: unknown, after: unknown, path: Path = [], removed: string[] = []): { patch: unknown; removed: string[] } {
  if (!isObj(before) || !isObj(after)) return { patch: after, removed };
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(before)) {
    if (key in after && after[key] !== undefined) continue;
    removed.push(pathKey([...path, key]));
    patch[key] = null;
  }
  for (const [key, value] of Object.entries(after)) {
    if (value === undefined || same(before[key], value)) continue;
    patch[key] = patchBetween(before[key], value, [...path, key], removed).patch;
  }
  return { patch, removed };
}

/** A zod message in the words the forms use ("Too small: expected number to be >=50" → "must be at least 50"). */
function plainIssue(message: string): string {
  let m = /^Too small: expected (?:number|bigint|int) to be >=?\s*(-?[\d.]+)/.exec(message);
  if (m) return `must be at least ${m[1]}`;
  m = /^Too big: expected (?:number|bigint|int) to be <=?\s*(-?[\d.]+)/.exec(message);
  if (m) return `must be at most ${m[1]}`;
  m = /^Too small: expected (?:string|array) to have >=?\s*(\d+)/.exec(message);
  if (m) return m[1] === '1' ? 'must not be empty' : `needs at least ${m[1]}`;
  m = /^Too big: expected (?:string|array) to have <=?\s*(\d+)/.exec(message);
  if (m) return `takes at most ${m[1]}`;
  m = /^Invalid option: expected one of (.+)$/.exec(message);
  if (m) return `must be one of ${(m[1] as string).replace(/"/g, '').split('|').join(', ')}`;
  m = /^Invalid input: expected ([a-z]+), received ([a-z]+)/.exec(message);
  if (m) return m[2] === 'undefined' ? 'is required' : `must be ${/^[aeiou]/.test(m[1] as string) ? 'an' : 'a'} ${m[1]}`;
  if (/^Unrecognized key/.test(message)) return message.replace(/^Unrecognized keys?: /, 'has a key the server does not know: ');
  return message.charAt(0).toLowerCase() + message.slice(1);
}

/**
 * The fields a refused `PATCH /api/settings` names. The server answers 400 with
 * `config is not valid: <path>: <message>; <path>: <message>`; each pair becomes a problem on its field.
 * `rest` is whatever could not be tied to a path (shown as it is).
 */
export function serverIssues(message: string): { problems: Problem[]; rest: string } {
  const body = /^config is not valid:\s*(.*)$/is.exec(message)?.[1];
  if (body === undefined) return { problems: [], rest: message };
  const problems: Problem[] = [];
  const rest: string[] = [];
  for (const piece of body.split(/;\s+(?=[^\s:;]+: )/)) {
    const m = /^([^\s:;]+): (.+)$/s.exec(piece.trim());
    if (m) problems.push({ path: m[1] as string, message: plainIssue((m[2] as string).trim()) });
    else if (piece.trim()) rest.push(piece.trim());
  }
  return { problems, rest: rest.join('; ') };
}
