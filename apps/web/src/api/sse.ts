/**
 * Server-sent events parser (WHATWG rules) over a byte stream.
 * Unlike `EventSource` it surfaces comment lines, because the server sends `: queue <position>` while a request waits.
 */

export interface SseMessage {
  /** Event name; `message` when the server sent none. */
  event: string;
  /** `data:` lines joined with `\n`. Empty for a comment-only message. */
  data: string;
  /** Last event id seen on the stream, or null. */
  id: string | null;
  /** Set (and `data` empty) when this entry is a comment line; the text after the colon, trimmed. */
  comment: string | null;
}

/** Push-style decoder: feed text in any chunking, get complete messages back. */
export class SseDecoder {
  private buf = '';
  private dataLines: string[] = [];
  private event = '';
  private lastId: string | null = null;
  private sawCR = false;
  private first = true;
  /** Last `retry:` value in ms, if the server sent one. */
  retry: number | null = null;

  push(chunk: string): SseMessage[] {
    const out: SseMessage[] = [];
    if (!chunk) return out;
    if (this.first) {
      this.first = false;
      if (chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1);
    }
    let start = 0;
    // A CR that ended the previous chunk may be the first half of CRLF.
    if (this.sawCR && chunk.charCodeAt(0) === 10) start = 1;
    this.sawCR = false;
    const n = chunk.length;
    let lineStart = start;
    for (let i = start; i < n; i++) {
      const c = chunk.charCodeAt(i);
      if (c !== 10 && c !== 13) continue;
      this.line(this.buf + chunk.slice(lineStart, i), out);
      this.buf = '';
      if (c === 13) {
        if (i + 1 < n) {
          if (chunk.charCodeAt(i + 1) === 10) i++;
        } else this.sawCR = true;
      }
      lineStart = i + 1;
    }
    if (lineStart < n) this.buf += chunk.slice(lineStart);
    return out;
  }

  /** End of stream: an unterminated last line is processed, but an undispatched event is dropped (per spec). */
  end(): SseMessage[] {
    const out: SseMessage[] = [];
    if (this.buf) {
      const rest = this.buf;
      this.buf = '';
      if (rest.startsWith(':')) this.line(rest, out);
    }
    this.dataLines = [];
    this.event = '';
    return out;
  }

  private line(line: string, out: SseMessage[]): void {
    if (line === '') {
      if (this.dataLines.length > 0) {
        out.push({ event: this.event || 'message', data: this.dataLines.join('\n'), id: this.lastId, comment: null });
      }
      this.dataLines = [];
      this.event = '';
      return;
    }
    if (line.charCodeAt(0) === 58 /* : */) {
      out.push({ event: 'comment', data: '', id: this.lastId, comment: line.slice(1).trim() });
      return;
    }
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.charCodeAt(0) === 32) value = value.slice(1);
    switch (field) {
      case 'data':
        this.dataLines.push(value);
        break;
      case 'event':
        this.event = value;
        break;
      case 'id':
        if (!value.includes('\0')) this.lastId = value;
        break;
      case 'retry':
        if (/^\d+$/.test(value)) this.retry = Number(value);
        break;
      default:
        break;
    }
  }
}

/**
 * Parse an SSE byte stream. Stops (and cancels the stream) when the consumer breaks out of the loop
 * or `signal` aborts; an abort rejects with the signal's reason (an `AbortError`).
 */
export async function* parseSSE(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<SseMessage, void, void> {
  const reader = stream.getReader();
  const text = new TextDecoder('utf-8');
  const decoder = new SseDecoder();
  const onAbort = (): void => {
    reader.cancel(signal?.reason).catch(() => undefined);
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    for (;;) {
      if (signal?.aborted) throw abortReason(signal);
      const { done, value } = await reader.read();
      if (signal?.aborted) throw abortReason(signal);
      if (done) break;
      if (value && value.byteLength > 0) {
        const messages = decoder.push(text.decode(value, { stream: true }));
        for (const m of messages) yield m;
      }
    }
    const tail = decoder.push(text.decode());
    for (const m of tail) yield m;
    for (const m of decoder.end()) yield m;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.cancel().catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {
      /* a read may still be pending after cancel; the lock goes with the stream */
    }
  }
}

function abortReason(signal: AbortSignal): unknown {
  const r: unknown = signal.reason;
  if (r instanceof Error) return r;
  const e = new Error('The operation was aborted.');
  e.name = 'AbortError';
  return e;
}

/** `: queue 3` → 3. Null for any other comment. */
export function queuePositionFromComment(comment: string | null): number | null {
  if (comment === null) return null;
  const m = /^queue\s+(\d+)/.exec(comment);
  return m ? Number(m[1]) : null;
}
