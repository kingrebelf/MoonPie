/**
 * Splits a byte stream into server-sent events without altering a byte. An event is everything up to and including
 * its blank-line terminator (`\n\n` or `\r\n\r\n`); `flush()` returns a trailing partial event.
 */
export class SseSplitter {
  private pending: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Buffer[] {
    this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
    const events: Buffer[] = [];
    let start = 0;
    for (;;) {
      const lf = this.pending.indexOf('\n\n', start);
      const crlf = this.pending.indexOf('\r\n\r\n', start);
      let end: number;
      if (lf < 0 && crlf < 0) break;
      if (crlf >= 0 && (lf < 0 || crlf < lf)) end = crlf + 4;
      else end = lf + 2;
      events.push(this.pending.subarray(start, end));
      start = end;
    }
    this.pending = start === 0 ? this.pending : Buffer.from(this.pending.subarray(start));
    return events;
  }

  flush(): Buffer | null {
    if (this.pending.length === 0) return null;
    const rest = this.pending;
    this.pending = Buffer.alloc(0);
    return rest;
  }
}

export interface ParsedSseEvent {
  event: string | null;
  /** Joined `data:` lines, or null for a comment-only event. */
  data: string | null;
}

export function parseSseEvent(raw: Buffer): ParsedSseEvent {
  let event: string | null = null;
  const data: string[] = [];
  for (const line of raw.toString('utf8').split(/\r?\n/)) {
    if (line.startsWith('data:')) data.push(line.slice(line[5] === ' ' ? 6 : 5));
    else if (line.startsWith('event:')) event = line.slice(6).trim();
  }
  return { event, data: data.length ? data.join('\n') : null };
}

export function sseEvent(data: unknown, event?: string): string {
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  return `${event ? `event: ${event}\n` : ''}data: ${payload}\n\n`;
}
