export interface TruncateResult {
  text: string;
  truncated: boolean;
  omittedChars: number;
}

/**
 * Keep the head and tail of an oversized string and say how much was dropped.
 * The cut prefers line boundaries so the model does not see half lines.
 */
export function truncateMiddle(text: string, maxChars: number, opts: { headRatio?: number; hint?: string } = {}): TruncateResult {
  if (maxChars <= 0 || text.length <= maxChars) return { text, truncated: false, omittedChars: 0 };
  const headRatio = Math.min(0.9, Math.max(0.1, opts.headRatio ?? 0.6));
  const budget = Math.max(40, maxChars - 160);
  let headLen = Math.floor(budget * headRatio);
  let tailLen = budget - headLen;

  const headNl = text.lastIndexOf('\n', headLen);
  if (headNl > headLen * 0.6) headLen = headNl + 1;
  const tailStartRaw = text.length - tailLen;
  const tailNl = text.indexOf('\n', tailStartRaw);
  let tailStart = tailStartRaw;
  if (tailNl !== -1 && tailNl - tailStartRaw < tailLen * 0.4) tailStart = tailNl + 1;
  tailLen = text.length - tailStart;

  const omitted = text.length - headLen - tailLen;
  if (omitted <= 0) return { text, truncated: false, omittedChars: 0 };
  const omittedLines = countLines(text.slice(headLen, tailStart));
  const hint = opts.hint ? ` ${opts.hint}` : '';
  const head = text.slice(0, headLen);
  const note = `${head.endsWith('\n') || head === '' ? '' : '\n'}[... ${omitted} characters (${omittedLines} lines) omitted.${hint} ...]\n`;
  return { text: head + note + text.slice(tailStart), truncated: true, omittedChars: omitted };
}

function countLines(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++;
  return n + (s.length > 0 && !s.endsWith('\n') ? 1 : 0);
}

/** Truncate a single line for display. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - 1)) + '…';
}

/** Rough token estimate. Local tokenizers average ~3.5 chars per token on code. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}

/** Bounded text accumulator that keeps the head and the tail of a stream. */
export class HeadTailBuffer {
  private head = '';
  private tail = '';
  private dropped = 0;
  constructor(private readonly maxChars: number) {}

  push(chunk: string): void {
    const headCap = Math.floor(this.maxChars / 2);
    if (this.head.length < headCap) {
      const take = headCap - this.head.length;
      this.head += chunk.slice(0, take);
      chunk = chunk.slice(take);
    }
    if (!chunk) return;
    this.tail += chunk;
    const tailCap = this.maxChars - headCap;
    if (this.tail.length > tailCap * 2) {
      this.dropped += this.tail.length - tailCap;
      this.tail = this.tail.slice(-tailCap);
    }
  }

  get length(): number {
    return this.head.length + this.tail.length + this.dropped;
  }

  toString(): string {
    const tailCap = this.maxChars - Math.floor(this.maxChars / 2);
    let tail = this.tail;
    let dropped = this.dropped;
    if (tail.length > tailCap) {
      dropped += tail.length - tailCap;
      tail = tail.slice(-tailCap);
    }
    if (dropped === 0) return this.head + tail;
    return `${this.head}\n[... ${dropped} characters omitted ...]\n${tail}`;
  }
}
