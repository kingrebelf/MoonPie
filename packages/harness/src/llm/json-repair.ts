/**
 * Lenient JSON parsing for tool-call arguments produced by local models.
 *
 * `parseLenientJson` accepts strict JSON and, failing that, a tolerant grammar:
 * code fences, leading/trailing prose, single-quoted strings, unquoted keys,
 * trailing commas, Python literals, raw newlines in strings, comments, and
 * input cut off mid-value (missing closing quotes/brackets).
 */

export interface LenientParseResult {
  ok: boolean;
  value?: unknown;
  /** True when the input was not valid JSON and had to be repaired. */
  repaired: boolean;
  /** True when the input ended before the value was complete. */
  truncated: boolean;
  error?: string;
}

export function parseLenientJson(input: string): LenientParseResult {
  const raw = input ?? '';
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: true, value: {}, repaired: false, truncated: false };
  try {
    return { ok: true, value: JSON.parse(trimmed), repaired: false, truncated: false };
  } catch {
    // fall through to the tolerant parser
  }
  let text = stripFences(trimmed);
  const start = firstValueStart(text);
  if (start === -1) return { ok: false, repaired: false, truncated: false, error: 'No JSON value found' };
  text = text.slice(start);
  try {
    const p = new Parser(text);
    const value = p.parseValue();
    return { ok: true, value, repaired: true, truncated: p.truncated };
  } catch (err) {
    return { ok: false, repaired: false, truncated: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Parse tool-call arguments into an object. Handles double-encoded JSON (a JSON
 * string containing JSON) and returns a precise error otherwise.
 */
export function parseToolArguments(input: string): { ok: true; value: Record<string, unknown>; repaired: boolean; truncated: boolean } | { ok: false; error: string } {
  let res = parseLenientJson(input);
  if (!res.ok) return { ok: false, error: res.error ?? 'Invalid JSON' };
  let value = res.value;
  let repaired = res.repaired;
  for (let i = 0; i < 2 && typeof value === 'string'; i++) {
    const inner = parseLenientJson(value);
    if (!inner.ok || typeof inner.value !== 'object' || inner.value === null) break;
    value = inner.value;
    repaired = true;
    res = { ...res, truncated: res.truncated || inner.truncated };
  }
  if (value === null || value === undefined) return { ok: true, value: {}, repaired: true, truncated: false };
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: `Arguments must be a JSON object, got ${Array.isArray(value) ? 'an array' : typeof value}` };
  }
  return { ok: true, value: value as Record<string, unknown>, repaired, truncated: res.truncated };
}

function stripFences(text: string): string {
  const fence = /^```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)\n?```\s*$/.exec(text);
  return fence ? fence[1]!.trim() : text;
}

function firstValueStart(text: string): number {
  const obj = text.indexOf('{');
  const arr = text.indexOf('[');
  if (obj === -1 && arr === -1) {
    // Allow bare scalars / strings.
    return /^["'\-\dtfnTFN]/.test(text) ? 0 : -1;
  }
  if (obj === -1) return arr;
  if (arr === -1) return obj;
  return Math.min(obj, arr);
}

class Parser {
  private i = 0;
  truncated = false;
  constructor(private readonly s: string) {}

  parseValue(): unknown {
    this.ws();
    if (this.i >= this.s.length) {
      this.truncated = true;
      return null;
    }
    const c = this.s[this.i]!;
    if (c === '{') return this.parseObject();
    if (c === '[') return this.parseArray();
    if (c === '"' || c === "'" || c === '`' || c === '\u201c' || c === '\u201d') return this.parseString();
    return this.parseBare();
  }

  private ws(): void {
    for (;;) {
      const c = this.s[this.i];
      if (c === ' ' || c === '\n' || c === '\r' || c === '\t' || c === '\u00a0') {
        this.i++;
      } else if (c === '/' && this.s[this.i + 1] === '/') {
        while (this.i < this.s.length && this.s[this.i] !== '\n') this.i++;
      } else if (c === '/' && this.s[this.i + 1] === '*') {
        const end = this.s.indexOf('*/', this.i + 2);
        this.i = end === -1 ? this.s.length : end + 2;
      } else {
        return;
      }
    }
  }

  private parseObject(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    this.i++; // {
    for (;;) {
      this.ws();
      if (this.i >= this.s.length) {
        this.truncated = true;
        return out;
      }
      const c = this.s[this.i]!;
      if (c === '}') {
        this.i++;
        return out;
      }
      if (c === ',') {
        this.i++;
        continue;
      }
      let key: string;
      if (c === '"' || c === "'" || c === '`' || c === '\u201c') {
        key = this.parseString();
      } else {
        const m = /^[A-Za-z_$][\w$.-]*/.exec(this.s.slice(this.i));
        if (!m) throw new Error(`Unexpected character '${c}' at position ${this.i} (expected a key)`);
        key = m[0];
        this.i += key.length;
      }
      this.ws();
      if (this.i >= this.s.length) {
        this.truncated = true;
        return out;
      }
      if (this.s[this.i] === ':' || this.s[this.i] === '=') {
        this.i++;
        if (this.s[this.i] === '>') this.i++; // tolerate =>
      } else {
        throw new Error(`Expected ':' after key "${key}" at position ${this.i}`);
      }
      out[key] = this.parseValue();
    }
  }

  private parseArray(): unknown[] {
    const out: unknown[] = [];
    this.i++; // [
    for (;;) {
      this.ws();
      if (this.i >= this.s.length) {
        this.truncated = true;
        return out;
      }
      const c = this.s[this.i]!;
      if (c === ']') {
        this.i++;
        return out;
      }
      if (c === ',') {
        this.i++;
        continue;
      }
      out.push(this.parseValue());
    }
  }

  private parseString(): string {
    const start = this.i;
    const first = this.parseStringWith(false);
    if (!this.sawBadEscape) return first;
    // An escape JSON does not define (e.g. "C:\Users", "\d+") means the model wrote raw
    // backslashes; re-read the string keeping every backslash literal.
    this.i = start;
    return this.parseStringWith(true);
  }

  private sawBadEscape = false;

  private parseStringWith(rawBackslashes: boolean): string {
    this.sawBadEscape = false;
    let quote = this.s[this.i]!;
    if (quote === '\u201c') quote = '\u201d';
    this.i++;
    let out = '';
    for (;;) {
      if (this.i >= this.s.length) {
        this.truncated = true;
        return out;
      }
      const c = this.s[this.i]!;
      if (c === quote) {
        this.i++;
        return out;
      }
      if (c === '\\') {
        const n = this.s[this.i + 1];
        this.i += 2;
        if (rawBackslashes && n !== undefined) {
          out += n === quote || n === '\\' ? n : '\\' + n;
          continue;
        }
        switch (n) {
          case 'n': out += '\n'; break;
          case 't': out += '\t'; break;
          case 'r': out += '\r'; break;
          case 'b': out += '\b'; break;
          case 'f': out += '\f'; break;
          case '/': out += '/'; break;
          case '\\': out += '\\'; break;
          case '"': out += '"'; break;
          case "'": out += "'"; break;
          case 'u': {
            const hex = this.s.slice(this.i, this.i + 4);
            if (/^[0-9a-fA-F]{4}$/.test(hex)) {
              out += String.fromCharCode(parseInt(hex, 16));
              this.i += 4;
            } else {
              out += '\\u';
            }
            break;
          }
          case undefined:
            this.truncated = true;
            return out;
          default:
            this.sawBadEscape = true;
            out += '\\' + n;
        }
        continue;
      }
      out += c; // raw newlines and tabs are accepted
      this.i++;
    }
  }

  private parseBare(): unknown {
    const m = /^[^,\]}\n\r]*/.exec(this.s.slice(this.i));
    let raw = m ? m[0] : '';
    // A comment may follow a bare value: `2 /* two */` or `2 // two`.
    const comment = raw.search(/\/\*|\s\/\//);
    if (comment !== -1) raw = raw.slice(0, comment);
    const token = raw.trim();
    if (token === '') throw new Error(`Unexpected character '${this.s[this.i]}' at position ${this.i}`);
    this.i += raw.length;
    switch (token) {
      case 'true':
      case 'True':
      case 'TRUE':
        return true;
      case 'false':
      case 'False':
      case 'FALSE':
        return false;
      case 'null':
      case 'None':
      case 'nil':
      case 'undefined':
      case 'NULL':
        return null;
    }
    if (/^[-+]?(\d+\.?\d*([eE][-+]?\d+)?|\.\d+)$/.test(token)) return Number(token);
    // Incomplete literal at end of input, e.g. `tru`.
    if (this.i >= this.s.length && /^(t|tr|tru|f|fa|fal|fals|n|nu|nul)$/.test(token)) {
      this.truncated = true;
      return token.startsWith('t') ? true : token.startsWith('f') ? false : null;
    }
    return token; // unquoted string
  }
}
