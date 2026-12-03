import { closeSync, createReadStream, createWriteStream, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync, type WriteStream } from 'node:fs';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { ApiError } from '../../http/errors.js';
import { isRecord } from '../../util/misc.js';

/**
 * Reading the JSON-lines files of datasets and runs (`data.jsonl`, `metrics.jsonl`, `samples.jsonl`) and the
 * checkpoint folders a run leaves. Bad lines are skipped, never fatal: the worker may be writing the last one.
 */

/** Call `each` for every parsed object line of a JSONL file, in order; stop when it returns false. */
export async function eachJsonl(file: string, each: (row: Record<string, unknown>, index: number) => boolean | void): Promise<void> {
  if (!existsSync(file)) return;
  const lines = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  let index = 0;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(row)) continue;
      const go = each(row, index);
      index += 1;
      if (go === false) break;
    }
  } finally {
    lines.close();
  }
}

/** {@link eachJsonl} with an async callback, awaited before the next line is read (for writing as it goes). */
export async function eachJsonlAsync(file: string, each: (row: Record<string, unknown>, index: number) => Promise<boolean | void>): Promise<void> {
  if (!existsSync(file)) return;
  const lines = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  let index = 0;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(row)) continue;
      const go = await each(row, index);
      index += 1;
      if (go === false) break;
    }
  } finally {
    lines.close();
  }
}

/**
 * A file written line by line (with back-pressure), never held whole in memory, that refuses to grow past `rows`
 * lines or `bytes` bytes (413 `what is larger than ...`). The caller closes it, or destroys it on failure.
 */
export class CappedLines {
  rows = 0;
  bytes = 0;
  private readonly stream: WriteStream;

  constructor(path: string, private readonly limits: { rows: number; bytes: number; what: string }) {
    this.stream = createWriteStream(path, { mode: 0o640 });
  }

  async write(line: string): Promise<void> {
    const size = Buffer.byteLength(line) + 1;
    if (this.rows + 1 > this.limits.rows) throw new ApiError(413, 'payload_too_large', `${this.limits.what} would have more than ${this.limits.rows} rows`);
    if (this.bytes + size > this.limits.bytes) throw new ApiError(413, 'payload_too_large', `${this.limits.what} would be larger than ${Math.round(this.limits.bytes / 1024 / 1024)} MB`);
    this.rows += 1;
    this.bytes += size;
    if (!this.stream.write(`${line}\n`)) await once(this.stream, 'drain');
  }

  async close(): Promise<void> {
    this.stream.end();
    await finished(this.stream);
  }

  destroy(): void {
    this.stream.destroy();
  }
}

/** Rows `offset .. offset + limit` of a JSONL file and how many object rows it holds in all. */
export async function jsonlPage(file: string, offset: number, limit: number): Promise<{ total: number; rows: Record<string, unknown>[] }> {
  const rows: Record<string, unknown>[] = [];
  let total = 0;
  await eachJsonl(file, (row, index) => {
    total = index + 1;
    if (index >= offset && rows.length < limit) rows.push(row);
  });
  return { total, rows };
}

/** Parse every object line of a small JSONL file at once (metrics, samples). */
export function readJsonlSync(file: string): Record<string, unknown>[] {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out: Record<string, unknown>[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as unknown;
      if (isRecord(row)) out.push(row);
    } catch {
      // a line being written, or garbage: skipped
    }
  }
  return out;
}

export function readJsonFile(file: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** The last `bytes` of a file as text (the first, partial line dropped when the file is longer). */
export function tailText(file: string, bytes = 64 * 1024): string {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return '';
  }
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer.toString('utf8');
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } finally {
    closeSync(fd);
  }
}

/** The last `count` lines of a text file. */
export function tailLines(file: string, count: number): string[] {
  const lines = tailText(file, Math.max(64 * 1024, count * 400)).split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.slice(-count);
}

/**
 * Follows a growing JSONL file from a byte offset: `read()` returns the complete new lines since the last call. The
 * metrics stream uses it to push points as the worker appends them.
 */
export class JsonlTail {
  private offset = 0;
  private partial = '';

  constructor(private readonly file: string) {}

  read(): Record<string, unknown>[] {
    let fd: number;
    try {
      fd = openSync(this.file, 'r');
    } catch {
      return [];
    }
    let text = '';
    try {
      const size = fstatSync(fd).size;
      if (size < this.offset) {
        // Rewritten from the start (a resumed run may rewrite its file): read it again.
        this.offset = 0;
        this.partial = '';
      }
      if (size === this.offset) return [];
      const buffer = Buffer.alloc(size - this.offset);
      readSync(fd, buffer, 0, buffer.length, this.offset);
      this.offset = size;
      text = this.partial + buffer.toString('utf8');
    } finally {
      closeSync(fd);
    }
    const lines = text.split('\n');
    this.partial = lines.pop() ?? '';
    const out: Record<string, unknown>[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as unknown;
        if (isRecord(row)) out.push(row);
      } catch {
        // skipped
      }
    }
    return out;
  }
}

export const CHECKPOINT_NAME = /^checkpoint-(\d+)$/;

/**
 * Checkpoint folders of a run (`checkpoint-<step>`, Hugging Face Trainer style), in `<dir>/checkpoints/` or directly in
 * the run folder, oldest first, with their modification time.
 */
export function checkpointDirs(runDir: string): { step: number; path: string; at: number }[] {
  const found = new Map<number, { step: number; path: string; at: number }>();
  for (const parent of [join(runDir, 'checkpoints'), runDir]) {
    let names: string[];
    try {
      names = readdirSync(parent);
    } catch {
      continue;
    }
    for (const name of names) {
      const match = CHECKPOINT_NAME.exec(name);
      if (!match) continue;
      const path = join(parent, name);
      try {
        const stat = statSync(path);
        if (!stat.isDirectory()) continue;
        const step = Number(match[1]);
        if (!found.has(step)) found.set(step, { step, path, at: stat.mtimeMs / 1000 });
      } catch {
        // gone meanwhile
      }
    }
  }
  return [...found.values()].sort((a, b) => a.step - b.step);
}

/** The newest checkpoint of a run folder, or null. */
export function latestCheckpoint(runDir: string): { step: number; path: string } | null {
  return checkpointDirs(runDir).at(-1) ?? null;
}
