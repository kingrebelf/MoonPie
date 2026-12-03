import { parseLenientJson } from './json-repair.js';

export interface TextToolCall {
  name: string;
  /** JSON string of the arguments. */
  arguments: string;
}

/**
 * Extract tool calls that a model wrote as text instead of using the
 * structured `tool_calls` field. Supported forms:
 *
 *   <tool_call>{"name": "read", "arguments": {"path": "a.txt"}}</tool_call>
 *   <tool_call><function=read><parameter=path>a.txt</parameter></function></tool_call>
 *   <function=read>{"path": "a.txt"}</function>
 *
 * Returns the remaining text with the call markup removed.
 */
export function extractTextToolCalls(text: string): { calls: TextToolCall[]; text: string } {
  const calls: TextToolCall[] = [];
  if (!text || (!text.includes('<tool_call') && !text.includes('<function='))) return { calls, text };

  let rest = text.replace(/<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/g, (whole, inner: string) => {
    const call = parseCallBody(inner);
    if (call) {
      calls.push(call);
      return '';
    }
    return whole;
  });
  rest = rest.replace(/<function=([\w.-]+)>([\s\S]*?)(?:<\/function>|$)/g, (whole, name: string, inner: string) => {
    const call = parseFunctionForm(name, inner);
    if (call) {
      calls.push(call);
      return '';
    }
    return whole;
  });
  return { calls, text: rest.replace(/\n{3,}/g, '\n\n').trim() };
}

function parseCallBody(inner: string): TextToolCall | null {
  const body = inner.trim();
  const fn = /^<function=([\w.-]+)>([\s\S]*?)(?:<\/function>)?$/.exec(body);
  if (fn) return parseFunctionForm(fn[1]!, fn[2]!);
  const parsed = parseLenientJson(body);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) return null;
  const obj = parsed.value as Record<string, unknown>;
  const fnObj = obj.function && typeof obj.function === 'object' ? (obj.function as Record<string, unknown>) : undefined;
  const name = (obj.name ?? obj.tool ?? obj.tool_name ?? fnObj?.name ?? (typeof obj.function === 'string' ? obj.function : undefined)) as unknown;
  if (typeof name !== 'string' || !name) return null;
  let args: unknown = obj.arguments ?? obj.parameters ?? obj.args ?? obj.input ?? fnObj?.arguments ?? {};
  if (typeof args === 'string') {
    const inner2 = parseLenientJson(args);
    args = inner2.ok ? inner2.value : {};
  }
  return { name, arguments: JSON.stringify(args ?? {}) };
}

function parseFunctionForm(name: string, inner: string): TextToolCall | null {
  const params: Record<string, unknown> = {};
  let found = false;
  const re = /<parameter=([\w.-]+)>\n?([\s\S]*?)\n?<\/parameter>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(inner))) {
    found = true;
    const raw = m[2]!;
    params[m[1]!] = coerceParam(raw);
  }
  if (!found) {
    const body = inner.trim();
    if (body === '') return { name, arguments: '{}' };
    const parsed = parseLenientJson(body);
    if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) return null;
    return { name, arguments: JSON.stringify(parsed.value) };
  }
  return { name, arguments: JSON.stringify(params) };
}

function coerceParam(raw: string): unknown {
  const t = raw.trim();
  if (/^[\[{]/.test(t)) {
    try {
      return JSON.parse(t);
    } catch {
      return raw;
    }
  }
  return raw;
}

/**
 * Streaming filter that separates visible text from `<think>` blocks and hides
 * `<tool_call>` / `<function=` markup while it streams. Feed it content deltas;
 * it returns what is safe to show now.
 */
export class StreamTagFilter {
  private mode: 'text' | 'think' | 'call' = 'text';
  /** Drop newlines that directly follow a closed think block, even across chunks. */
  private trimNewlines = false;
  private pending = '';
  /** Everything received, for post-hoc tool-call extraction. */
  raw = '';

  private static readonly OPENERS = ['<think>', '<tool_call>', '<function='];

  push(delta: string): { text: string; thinking: string } {
    this.raw += delta;
    this.pending += delta;
    let text = '';
    let thinking = '';
    for (;;) {
      if (this.mode === 'text') {
        if (this.trimNewlines) {
          this.pending = this.pending.replace(/^[\r\n]+/, '');
          if (this.pending === '') break;
          this.trimNewlines = false;
        }
        const idx = this.findOpener();
        if (idx.at === -1) {
          const hold = this.partialOpenerSuffix();
          text += this.pending.slice(0, this.pending.length - hold);
          this.pending = this.pending.slice(this.pending.length - hold);
          break;
        }
        text += this.pending.slice(0, idx.at);
        this.pending = this.pending.slice(idx.at + (idx.tag === '<think>' ? idx.tag.length : 0));
        this.mode = idx.tag === '<think>' ? 'think' : 'call';
        if (this.mode === 'call') break; // hold everything until flush
      } else if (this.mode === 'think') {
        const end = this.pending.indexOf('</think>');
        if (end === -1) {
          const hold = suffixPrefixLen(this.pending, '</think>');
          thinking += this.pending.slice(0, this.pending.length - hold);
          this.pending = this.pending.slice(this.pending.length - hold);
          break;
        }
        thinking += this.pending.slice(0, end);
        this.pending = this.pending.slice(end + '</think>'.length);
        this.mode = 'text';
        this.trimNewlines = true;
      } else {
        break; // call markup is held back until the stream ends
      }
    }
    return { text, thinking };
  }

  /** Call at end of stream. Returns any held-back text that turned out not to be markup. */
  flush(): { text: string; thinking: string; calls: TextToolCall[] } {
    const pending = this.pending;
    this.pending = '';
    const mode = this.mode;
    this.mode = 'text';
    if (mode === 'call') {
      const { calls, text } = extractTextToolCalls(pending);
      return { text, thinking: '', calls };
    }
    if (mode === 'think') return { text: '', thinking: pending, calls: [] };
    return { text: pending, thinking: '', calls: [] };
  }

  private findOpener(): { at: number; tag: string } {
    let best = { at: -1, tag: '' };
    for (const tag of StreamTagFilter.OPENERS) {
      const at = this.pending.indexOf(tag);
      if (at !== -1 && (best.at === -1 || at < best.at)) best = { at, tag };
    }
    return best;
  }

  private partialOpenerSuffix(): number {
    let max = 0;
    for (const tag of StreamTagFilter.OPENERS) max = Math.max(max, suffixPrefixLen(this.pending, tag));
    return max;
  }
}

/** Length of the longest suffix of `s` that is a proper prefix of `tag`. */
function suffixPrefixLen(s: string, tag: string): number {
  const max = Math.min(s.length, tag.length - 1);
  for (let n = max; n > 0; n--) {
    if (s.endsWith(tag.slice(0, n))) return n;
  }
  return 0;
}
