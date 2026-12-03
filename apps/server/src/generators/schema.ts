import { isRecord } from '../util/misc.js';

/**
 * Validator for the JSON Schema subset the worker manifests use (workers/PROTOCOL.md section 9): `type` (also a
 * list), `enum`, `const`, `minimum`, `maximum`, `exclusiveMinimum`, `multipleOf`, `minLength`, `maxLength`,
 * `pattern`, `items`, `minItems`, `maxItems`, `properties`, `required`, `additionalProperties`, `default`, `anyOf`.
 * Defaults are filled in, so the server validates with the same schema and limits the worker publishes.
 */
export type JsonSchema = Record<string, unknown>;

export class SchemaError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = 'SchemaError';
  }
}

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function matchesType(value: unknown, type: string): boolean {
  const actual = typeOf(value);
  return actual === type || (type === 'number' && actual === 'integer');
}

/** Validate `value` against `schema`; returns the value with defaults applied. Throws `SchemaError` naming the field. */
export function validate(schema: JsonSchema, value: unknown, path = ''): unknown {
  const where = path || 'value';
  if (Array.isArray(schema.anyOf)) {
    let first: SchemaError | null = null;
    for (const option of schema.anyOf as JsonSchema[]) {
      try {
        return validate(option, value, path);
      } catch (error) {
        if (!(error instanceof SchemaError)) throw error;
        first ??= error;
      }
    }
    throw new SchemaError(first?.field ?? where, `${where} does not match any allowed form`);
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string];
    if (!types.some((type) => matchesType(value, type))) throw new SchemaError(where, `${where} must be ${types.join(' or ')}`);
  }
  if ('const' in schema && value !== schema.const) throw new SchemaError(where, `${where} must be ${JSON.stringify(schema.const)}`);
  if (Array.isArray(schema.enum) && !(schema.enum as unknown[]).includes(value)) {
    throw new SchemaError(where, `${where} must be one of ${(schema.enum as unknown[]).map((entry) => JSON.stringify(entry)).join(', ')}`);
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) throw new SchemaError(where, `${where} must be at least ${schema.minimum}`);
    if (typeof schema.maximum === 'number' && value > schema.maximum) throw new SchemaError(where, `${where} must be at most ${schema.maximum}`);
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) throw new SchemaError(where, `${where} must be greater than ${schema.exclusiveMinimum}`);
    if (typeof schema.multipleOf === 'number' && Math.abs(value / schema.multipleOf - Math.round(value / schema.multipleOf)) > 1e-9) {
      throw new SchemaError(where, `${where} must be a multiple of ${schema.multipleOf}`);
    }
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) throw new SchemaError(where, `${where} must be at least ${schema.minLength} character${schema.minLength === 1 ? '' : 's'}`);
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) throw new SchemaError(where, `${where} must be at most ${schema.maxLength} characters`);
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) throw new SchemaError(where, `${where} has an invalid format`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) throw new SchemaError(where, `${where} needs at least ${schema.minItems} item${schema.minItems === 1 ? '' : 's'}`);
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) throw new SchemaError(where, `${where} takes at most ${schema.maxItems} items`);
    if (isRecord(schema.items)) return value.map((item, index) => validate(schema.items as JsonSchema, item, `${path}[${index}]`));
    return value;
  }
  if (isRecord(value)) {
    const properties = isRecord(schema.properties) ? (schema.properties as Record<string, JsonSchema>) : {};
    const out: Record<string, unknown> = {};
    for (const name of (schema.required as string[] | undefined) ?? []) {
      if (value[name] === undefined) throw new SchemaError(path ? `${path}.${name}` : name, `${path ? `${path}.${name}` : name} is required`);
    }
    for (const [name, entry] of Object.entries(value)) {
      const child = path ? `${path}.${name}` : name;
      const property = properties[name];
      if (property) out[name] = validate(property, entry, child);
      else if (schema.additionalProperties === false) throw new SchemaError(child, `unknown field ${child}`);
      else if (isRecord(schema.additionalProperties)) out[name] = validate(schema.additionalProperties as JsonSchema, entry, child);
      else out[name] = entry;
    }
    for (const [name, property] of Object.entries(properties)) {
      if (out[name] === undefined && 'default' in property) out[name] = structuredClone(property.default);
    }
    return out;
  }
  return value;
}
