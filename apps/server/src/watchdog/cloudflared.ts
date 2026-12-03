import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

/** Sum of every series of each metric in Prometheus text (labels are ignored). */
export function parsePrometheus(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+(\S+)/.exec(line);
    if (!match) continue;
    const value = Number(match[3]);
    if (!Number.isFinite(value)) continue;
    out.set(match[1] as string, (out.get(match[1] as string) ?? 0) + value);
  }
  return out;
}

export interface CloudflaredLogLine {
  /** Epoch seconds from the line's own timestamp (the time it was read when it has none). */
  time: number;
  level: 'ERR' | 'WRN' | 'INF' | 'DBG' | null;
  text: string;
}

/** Lines that mean the tunnel's link to the edge stalled (a saturated or dropped line, not an origin error). */
export const TIMEOUT_RE = /no recent network activity|timeout: |failed to dial|connection refused by edge|Unable to establish connection/i;
/** Lines that mean a request could not be handed to the origin (Moon-Pie) at all. */
export const ORIGIN_RE = /originService=.*(connection refused|no such host|dial tcp)|Unable to reach the origin service/i;

/** Parse one cloudflared log line: `2026-11-29T20:10:01Z ERR ...`. */
export function parseCloudflaredLine(line: string, fallback: number): CloudflaredLogLine {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)\s+(ERR|WRN|INF|DBG)\s/.exec(line);
  if (!match) return { time: fallback, level: null, text: line };
  const time = Date.parse(match[1] as string) / 1000;
  return { time: Number.isFinite(time) ? time : fallback, level: match[2] as CloudflaredLogLine['level'], text: line };
}

/**
 * Follows a log file: each `read()` returns the lines appended since the last one (the first call starts at the last
 * 64 KiB). A file that shrank (rotated or truncated) is read from its start. Reads at most 4 MiB per call.
 */
export class LogTail {
  private offset: number | null = null;
  private carry = '';

  constructor(private readonly file: () => string) {}

  read(): string[] {
    let fd: number;
    try {
      fd = openSync(this.file(), 'r');
    } catch {
      this.offset = null;
      return [];
    }
    try {
      const size = fstatSync(fd).size;
      if (this.offset === null) this.offset = Math.max(0, size - 65536);
      if (size < this.offset) {
        this.offset = 0;
        this.carry = '';
      }
      const length = Math.min(size - this.offset, 4 * 1024 * 1024);
      if (length <= 0) return [];
      const buffer = Buffer.alloc(length);
      const read = readSync(fd, buffer, 0, length, this.offset);
      this.offset += read;
      const text = this.carry + buffer.subarray(0, read).toString('utf8');
      const lines = text.split('\n');
      this.carry = lines.pop() ?? '';
      return lines.filter((line) => line.length > 0);
    } finally {
      closeSync(fd);
    }
  }
}

/** The last `count` lines of a file (reads at most the last 256 KiB). */
export function tailFile(file: string, count: number): string[] {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return [];
  }
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, 256 * 1024);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split('\n').filter((line) => line.length > 0);
    if (size > length) lines.shift();
    return lines.slice(-count);
  } finally {
    closeSync(fd);
  }
}

/** Remove anything that looks like a credential before a log line leaves the server (excerpts go into emails). */
export function scrubLine(line: string): string {
  return line
    .replace(/((?:token|secret|password|authorization|api[_-]?key|bearer)["'=:\s]+)[^\s"',&]+/gi, '$1[redacted]')
    .replace(/\bey[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.?[A-Za-z0-9_-]*/g, '[redacted]')
    .replace(/\b(?:mp_|sk-)[A-Za-z0-9_-]{16,}/g, '[redacted]')
    .slice(0, 600);
}
