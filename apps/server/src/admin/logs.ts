import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { LOG_LIMITS, type LogErrors, type LogFileInfo, type LogLevel, type LogLine, type LogSearch, type LogTail } from '@moonpie/shared';

/**
 * Reading `$MOONPIE_HOME/logs` for the admin log viewer. Every read is bounded (bytes and lines), every name is checked
 * against a strict pattern and opened without following links, and every line is redacted before it leaves the server:
 * the supervisor already scrubs the tokens it hands a child, this catches what a child prints by itself.
 */

/** A log id: the file name without `.log`. No separators, no `..`, nothing hidden. */
const LOG_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ROTATED = /^(.+)\.log(?:\.([1-9][0-9]?))?$/;
const MAX_ROTATION = 20;
/** Most bytes one search reads over all files. */
const SEARCH_BUDGET = 64 * 1024 * 1024;

export class LogError extends Error {
  constructor(
    readonly code: 'not_found' | 'invalid_request',
    message: string,
  ) {
    super(message);
  }
}

export function validLogId(id: string): boolean {
  return LOG_ID.test(id) && !id.includes('..');
}

/** The path of a log file, or a `LogError` when the id or rotation is not allowed. */
export function logPath(dir: string, id: string, rotation = 0): string {
  if (!validLogId(id)) throw new LogError('invalid_request', 'not a log name');
  if (!Number.isInteger(rotation) || rotation < 0 || rotation > MAX_ROTATION) throw new LogError('invalid_request', 'rotation must be 0 to 20');
  return join(dir, `${id}.log${rotation ? `.${rotation}` : ''}`);
}

// ---- redaction ----------------------------------------------------------------------------------------------

const KNOWN_TOKENS: RegExp[] = [
  /\bmp_[a-z0-9]{4,}_[A-Za-z0-9_-]{8,}/g, // Moon-Pie API keys
  /\b(?:sk|pk|rk)-(?:[A-Za-z0-9]+-)*[A-Za-z0-9_-]{16,}/g, // OpenAI / Anthropic style
  /\bhf_[A-Za-z0-9]{16,}/g, // Hugging Face
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT
  /\b\d{6,}:[A-Za-z0-9_-]{30,}/g, // Telegram bot token
];
// An optional prefix catches environment-style names (`MOONPIE_ADMIN_TOKEN=`, `DB_PASSWORD=`, `OPENAI_API_KEY=`).
const NAMED_SECRET = /\b((?:[A-Za-z0-9]+[_-])*(?:x-)?(?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret(?:[_-]?key)?|password|passwd|pwd|authorization|cookie|session|csrf|bearer)["']?)(\s*[=:]\s*["']?|\s+)(?:bearer\s+|basic\s+)?([^\s"',;&]+)/gi;
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi;
const LONG_WORD = /[A-Za-z0-9_+=-]{32,}/g;

/** A long word that looks random (a token) rather than a name (`Qwen3-Coder-30B-A3B-Instruct-Q4_K_M`). */
function looksRandom(word: string): boolean {
  if (/^[0-9a-f]{32,}$/i.test(word)) return true; // hex secrets (and, harmlessly, checksums)
  if (!/[0-9]/.test(word) || !/[a-z]/.test(word) || !/[A-Z]/.test(word)) return false;
  const parts = word.split(/[-_.+=]/).filter(Boolean);
  // Names are short words joined by separators; a token has at least one long random run.
  if (parts.length >= 3 && parts.every((part) => part.length <= 12)) return false;
  return new Set(word).size >= 16;
}

/** Remove anything that looks like a key, token, password or credentials in a URL. */
export function redactLine(line: string): string {
  let out = line;
  for (const pattern of KNOWN_TOKENS) out = out.replace(pattern, '[redacted]');
  out = out.replace(URL_CREDENTIALS, '$1[redacted]@');
  out = out.replace(NAMED_SECRET, (match, name: string, sep: string, value: string) => {
    if (value === '[redacted]' || /^(?:none|null|undefined|false|true|\*+|<[^>]*>|\$\{?[A-Z_]+\}?)$/i.test(value)) return match;
    // `token 12 of 40` and similar prose: a bare space separator needs a value that looks like a secret.
    if (/^\s+$/.test(sep) && !/^bearer$/i.test(name) && !(value.length >= 16 && /[0-9]/.test(value) && /[A-Za-z]/.test(value))) return match;
    return `${name}${sep}[redacted]`;
  });
  return out.replace(LONG_WORD, (word) => (looksRandom(word) ? '[redacted]' : word));
}

// ---- levels ---------------------------------------------------------------------------------------------------

const PINO_LEVEL = /^\{.*?"level":\s*(\d+)/;
/** A line that starts a new log record (timestamped, a supervisor note, a JSON record, a bare level tag). */
const RECORD_START = /^(?:\d{4}-\d{2}-\d{2}[ T]\d|\[moonpie |\{"|\[?(?:INFO|WARN(?:ING)?|ERROR|DEBUG|CRITICAL|FATAL)\b|[IWEDF]\d{4} |\w{3} \d{1,2} \d{2}:)/;

export function startsRecord(line: string): boolean {
  return RECORD_START.test(line);
}

/** The level a line states, or null when it states none (then it continues the previous record). */
export function statedLevel(line: string): LogLevel | null {
  const pino = PINO_LEVEL.exec(line);
  if (pino) {
    const n = Number(pino[1]);
    return n >= 50 ? 'error' : n >= 40 ? 'warn' : n >= 30 ? 'info' : 'debug';
  }
  if (/\b(?:CRITICAL|FATAL|ERROR|PANIC)\b|\bTraceback \(most recent call last\)|\b[A-Z]\w*(?:Error|Exception):|\b(?:error|fatal|panic):|\bCUDA out of memory\b|\bKilled\b|\bSegmentation fault\b/.test(line)) return 'error';
  if (/\bWARN(?:ING)?\b|\b[A-Z]\w*Warning:|\bwarning:/.test(line)) return 'warn';
  if (/\bINFO\b|^\[moonpie /.test(line)) return 'info';
  if (/\b(?:DEBUG|TRACE)\b/.test(line)) return 'debug';
  return null;
}

/** Level of every line: a line without a marker that does not start a record inherits the one before (tracebacks). */
export function classify(texts: string[]): LogLine[] {
  let previous: LogLevel = 'plain';
  return texts.map((text) => {
    const stated = statedLevel(text);
    const level = stated ?? (startsRecord(text) || text.trim() === '' ? 'plain' : previous);
    previous = stated ?? (startsRecord(text) ? 'plain' : previous);
    return { text, level };
  });
}

const RANK: Record<LogLevel, number> = { debug: 0, plain: 1, info: 2, warn: 3, error: 4 };
/** Lines at `min` or above (`plain` lines count as above `debug` and below `info`). */
export function atLeast(line: LogLine, min: LogLevel | undefined): boolean {
  return !min || RANK[line.level] >= RANK[min];
}

// ---- reading -------------------------------------------------------------------------------------------------

/** One display line from a raw line: the last frame of a `\r` progress bar, no colour codes, capped, redacted. */
export function cleanLine(raw: string): string {
  let text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
  if (text.includes('\r')) text = text.split('\r').filter((part) => part.trim() !== '').pop() ?? '';
  // eslint-disable-next-line no-control-regex
  text = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  if (text.length > LOG_LIMITS.maxLineChars) text = `${text.slice(0, LOG_LIMITS.maxLineChars)}…`;
  return redactLine(text);
}

interface Chunk {
  size: number;
  /** Byte offset of the first byte read. */
  start: number;
  /** Byte offset just past the last complete line returned. */
  end: number;
  lines: string[];
}

/** Open for reading, refusing links and anything that is not a regular file. */
async function openLog(file: string): Promise<{ handle: Awaited<ReturnType<typeof open>>; size: number }> {
  let info;
  try {
    info = await lstat(file);
  } catch {
    throw new LogError('not_found', 'no such log');
  }
  if (!info.isFile()) throw new LogError('not_found', 'no such log');
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const stat = await handle.stat();
  return { handle, size: stat.size };
}

/** Read `[from, to)` and split it into whole lines. A partial first line is dropped unless `from` is 0. */
async function readRange(file: string, from: number | 'tail', maxBytes: number): Promise<Chunk> {
  const { handle, size } = await openLog(file);
  try {
    const start = from === 'tail' ? Math.max(0, size - maxBytes) : Math.min(from, size);
    const length = Math.min(maxBytes, size - start);
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const { bytesRead } = await handle.read(buffer, read, length - read, start + read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    let body = buffer.subarray(0, read);
    let skip = 0;
    if (from === 'tail' && start > 0) {
      const newline = body.indexOf(10);
      skip = newline < 0 ? body.length : newline + 1;
      body = body.subarray(skip);
    }
    // Only whole lines: a line still being written comes with the next request. At the very end of a tail
    // read the unterminated last line is shown (a crashed process may never finish it).
    const lastNewline = body.lastIndexOf(10);
    const atEnd = start + skip + body.length >= size;
    let keep = from === 'tail' && atEnd ? body.length : lastNewline + 1;
    // One line longer than the whole read: hand it over in pieces rather than stall a follow on it.
    if (keep === 0 && read === maxBytes) keep = body.length;
    const text = body.subarray(0, keep).toString('utf8');
    const lines = text.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    return { size, start: start + skip, end: start + skip + keep, lines };
  } finally {
    await handle.close();
  }
}

export interface TailOptions {
  rotation?: number;
  lines?: number;
  bytes?: number;
  /** Follow: only what was written after this byte offset. */
  since?: number;
  level?: LogLevel;
}

export async function tailLog(dir: string, id: string, options: TailOptions = {}): Promise<LogTail> {
  const rotation = options.rotation ?? 0;
  const file = logPath(dir, id, rotation);
  const maxLines = clamp(options.lines ?? 500, 1, LOG_LIMITS.maxLines);
  const maxBytes = clamp(options.bytes ?? 256 * 1024, 1024, LOG_LIMITS.maxBytes);
  let reset = false;
  let chunk: Chunk;
  if (options.since !== undefined) {
    chunk = await readRange(file, Math.max(0, options.since), maxBytes);
    if (options.since > chunk.size) {
      // Rotated or truncated: start over from the end of the new file.
      reset = true;
      chunk = await readRange(file, 'tail', maxBytes);
    }
  } else chunk = await readRange(file, 'tail', maxBytes);
  const all = classify(chunk.lines.map(cleanLine));
  const filtered = all.filter((line) => atLeast(line, options.level));
  const lines = filtered.slice(-maxLines);
  return {
    id,
    rotation,
    size: chunk.size,
    // A follow read that hit the byte cap resumes where it stopped; a tail resumes at the end it read.
    offset: chunk.end,
    reset,
    truncated: filtered.length > lines.length || (options.since === undefined || reset ? chunk.start > 0 : chunk.end < chunk.size),
    lines,
  };
}

export interface SearchOptions {
  query: string;
  level?: LogLevel;
  /** Also search the rotated copies. */
  rotated?: boolean;
  limit?: number;
  /** Bytes read from the end of each file (default 16 MB). */
  bytesPerFile?: number;
}

export async function searchLog(dir: string, id: string, options: SearchOptions): Promise<LogSearch> {
  const query = options.query.trim();
  if (!query) throw new LogError('invalid_request', 'q is empty');
  if (query.length > LOG_LIMITS.maxQuery) throw new LogError('invalid_request', `q is longer than ${LOG_LIMITS.maxQuery} characters`);
  const needle = query.toLowerCase();
  const limit = clamp(options.limit ?? 200, 1, LOG_LIMITS.maxMatches);
  const perFile = clamp(options.bytesPerFile ?? 16 * 1024 * 1024, 1024, 16 * 1024 * 1024);
  logPath(dir, id); // validate before touching the disk
  const rotations = [0];
  if (options.rotated) {
    for (let rotation = 1; rotation <= MAX_ROTATION; rotation += 1) {
      try {
        if ((await lstat(logPath(dir, id, rotation))).isFile()) rotations.push(rotation);
      } catch {
        break;
      }
    }
  }
  // Newest file first, until enough matched or 64 MB were read; the answer lists them oldest first.
  const perRotation: LogSearch['matches'][] = [];
  let kept = 0;
  let total = 0;
  let scanned = 0;
  let found = false;
  for (const rotation of rotations) {
    if (kept >= limit || scanned >= SEARCH_BUDGET) {
      // Unread older files may match too.
      if (found) total += 1;
      break;
    }
    let chunk: Chunk;
    try {
      chunk = await readRange(logPath(dir, id, rotation), 'tail', Math.min(perFile, SEARCH_BUDGET - scanned));
    } catch (error) {
      if (error instanceof LogError && error.code === 'not_found') continue;
      throw error;
    }
    found = true;
    scanned += chunk.end - chunk.start;
    const here: LogSearch['matches'] = [];
    for (const line of classify(chunk.lines.map(cleanLine))) {
      // Matched after redaction, so a search cannot confirm a secret's value either.
      if (!line.text.toLowerCase().includes(needle) || !atLeast(line, options.level)) continue;
      total += 1;
      here.push({ ...line, rotation });
    }
    const room = limit - kept;
    const take = here.slice(-room);
    kept += take.length;
    perRotation.push(take);
  }
  const matches = perRotation.reverse().flat();
  if (!found) throw new LogError('not_found', 'no such log');
  return { id, query, matches, truncated: total > matches.length, scanned_bytes: scanned };
}

// ---- every error since a time, over all logs (UI-F09) ---------------------------------------------------------

const PINO_TIME = /"time":\s*(?:"([^"]+)"|(\d{10,}))/;
const MOONPIE_MARK = /^\[moonpie (\d{4}-\d{2}-\d{2}T[^\]]+)\]/;
const LEADING_STAMP = /^\[?(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:[.,](\d{1,6}))?(Z|[+-]\d{2}:?\d{2})?/;

/**
 * The time a line states (unix seconds), or null. Pino JSON (`"time"`), the supervisor's `[moonpie <ISO>]` marks and a
 * leading date and time (Python logging, cloudflared); a time without a zone is the server's local time.
 */
export function lineTime(text: string): number | null {
  if (text.startsWith('{')) {
    const pino = PINO_TIME.exec(text);
    if (pino) {
      const value = pino[1] !== undefined ? Date.parse(pino[1]) : Number(pino[2]);
      if (Number.isFinite(value)) return value / 1000;
    }
  }
  const mark = MOONPIE_MARK.exec(text);
  if (mark) {
    const value = Date.parse(mark[1] as string);
    if (Number.isFinite(value)) return value / 1000;
  }
  const lead = LEADING_STAMP.exec(text);
  if (lead) {
    const ms = (lead[3] ?? '0').padEnd(3, '0').slice(0, 3);
    const zone = lead[4] ? (lead[4] === 'Z' ? 'Z' : lead[4].replace(/^([+-]\d{2})(\d{2})$/, '$1:$2')) : '';
    const value = Date.parse(`${lead[1]}T${lead[2]}.${ms}${zone}`);
    if (Number.isFinite(value)) return value / 1000;
  }
  return null;
}

export interface ErrorsOptions {
  /** Unix seconds. */
  since: number;
  /** Most lines returned (the newest are kept). */
  limit?: number;
  /** Only these logs (ids); all when empty. */
  ids?: readonly string[];
}

/**
 * Every error line (with the traceback lines that belong to it) written since `since`, over every log and its rotated
 * copies modified since then, newest files first, until 64 MB were read. A line without a time of its own takes the
 * time of the last line before it that had one; lines before any time are counted in `undated`, not returned.
 */
export async function errorsSince(dir: string, options: ErrorsOptions): Promise<LogErrors> {
  const since = options.since;
  const limit = clamp(options.limit ?? 1000, 1, LOG_LIMITS.maxMatches);
  const wanted = options.ids?.length ? new Set(options.ids) : null;
  const files = (await listLogs(dir)).filter((file) => !wanted || wanted.has(file.id));
  // Each copy that was written to since then, newest first.
  const copies = files
    .flatMap((file) => [{ id: file.id, rotation: 0, modified: file.modified_at, size: file.size }, ...file.rotated.map((r) => ({ id: file.id, rotation: r.index, modified: r.modified_at, size: r.size }))])
    .filter((copy) => copy.modified >= since && copy.size > 0)
    .sort((a, b) => b.modified - a.modified);
  const found: LogErrors['matches'] = [];
  let scanned = 0;
  let undated = 0;
  let skipped = 0;
  let read = 0;
  for (const copy of copies) {
    if (scanned >= SEARCH_BUDGET) {
      skipped += 1;
      continue;
    }
    let chunk: Chunk;
    try {
      chunk = await readRange(logPath(dir, copy.id, copy.rotation), 'tail', Math.min(16 * 1024 * 1024, SEARCH_BUDGET - scanned));
    } catch {
      continue;
    }
    read += 1;
    scanned += chunk.end - chunk.start;
    let time: number | null = null;
    for (const line of classify(chunk.lines.map(cleanLine))) {
      time = lineTime(line.text) ?? time;
      if (line.level !== 'error' || line.text.trim() === '') continue;
      if (time === null) {
        undated += 1;
        continue;
      }
      if (time < since) continue;
      found.push({ ...line, log_id: copy.id, rotation: copy.rotation, time });
    }
  }
  // Oldest first, like a log; the newest `limit` are kept. Lines of one file keep their order (a traceback).
  const sorted = found.map((m, i) => ({ m, i })).sort((a, b) => (a.m.time as number) - (b.m.time as number) || a.i - b.i).map(({ m }) => m);
  const matches = sorted.slice(-limit);
  return { since, matches, truncated: sorted.length > matches.length || skipped > 0, files_read: read, files_skipped: skipped, undated, scanned_bytes: scanned };
}

function sourceOf(id: string): LogFileInfo['source'] {
  if (id === 'server') return 'server';
  if (id.startsWith('worker-')) return 'worker';
  if (id.startsWith('llm-')) return 'llm';
  if (id === 'cloudflared' || id.startsWith('tunnel')) return 'tunnel';
  return 'other';
}

/** Every log in `dir` with its rotated copies, newest first. Links and non-files are left out. */
export async function listLogs(dir: string, services: { id: string; kind: string; state: string }[] = []): Promise<LogFileInfo[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const byId = new Map<string, LogFileInfo>();
  const live = new Map(services.map((service) => [service.id, service]));
  for (const name of names) {
    const match = ROTATED.exec(name);
    if (!match || !validLogId(match[1] as string)) continue;
    const id = match[1] as string;
    const rotation = match[2] ? Number(match[2]) : 0;
    if (rotation > MAX_ROTATION) continue;
    let info;
    try {
      info = await lstat(join(dir, name));
    } catch {
      continue;
    }
    if (!info.isFile()) continue;
    const entry = byId.get(id) ?? { id, source: sourceOf(id), size: 0, modified_at: 0, rotated: [], service: null };
    if (rotation === 0) {
      entry.size = info.size;
      entry.modified_at = info.mtimeMs / 1000;
    } else entry.rotated.push({ index: rotation, size: info.size, modified_at: info.mtimeMs / 1000 });
    const service = live.get(id);
    entry.service = service ? { id: service.id, kind: service.kind, state: service.state } : null;
    byId.set(id, entry);
  }
  const files = [...byId.values()];
  for (const file of files) {
    file.rotated.sort((a, b) => a.index - b.index);
    if (file.modified_at === 0) file.modified_at = Math.max(0, ...file.rotated.map((r) => r.modified_at));
  }
  return files.sort((a, b) => b.modified_at - a.modified_at || a.id.localeCompare(b.id));
}

// ---- excerpts of failed jobs ----------------------------------------------------------------------------------

/**
 * The lines of a worker log that explain a failed job, at most `max`: the last record that names the job (or, when
 * none does, the last error) with the traceback that follows it, and the lines just before it.
 */
export function relevantExcerpt(lines: LogLine[], jobId: string, max: number = LOG_LIMITS.excerptLines): LogLine[] {
  const shown = lines.filter((line) => line.text.trim() !== '');
  if (shown.length === 0) return [];
  let anchor = -1;
  for (let index = shown.length - 1; index >= 0 && anchor < 0; index -= 1) if ((shown[index] as LogLine).text.includes(jobId)) anchor = index;
  if (anchor < 0) {
    for (let index = shown.length - 1; index >= 0; index -= 1) {
      const line = shown[index] as LogLine;
      if (line.level === 'error' && (startsRecord(line.text) || statedLevel(line.text) === 'error')) {
        anchor = index;
        // Back to the start of that record (`Traceback` heads the block of a Python error).
        while (anchor > 0 && !startsRecord((shown[anchor] as LogLine).text) && (shown[anchor - 1] as LogLine).level === 'error') anchor -= 1;
        break;
      }
    }
  }
  if (anchor < 0) return shown.slice(-max);
  // The record and what continues it (a traceback), up to three quarters of the room.
  let end = anchor + 1;
  while (end < shown.length && end - anchor < Math.ceil(max * 0.75) && !startsRecord((shown[end] as LogLine).text)) end += 1;
  // A traceback printed as its own records right after (`ERROR ... Traceback`) belongs to it too.
  while (end < shown.length && end - anchor < Math.ceil(max * 0.75) && (shown[end] as LogLine).level === 'error') end += 1;
  // The lines before it (what the worker did on the way there) fill the rest.
  return shown.slice(Math.max(0, end - max), end);
}

/** The ids of the logs that may hold a job's worker output, best guess first. */
export function workerLogCandidates(model: string, replica: string | null, companion: string | null): { exact: string[]; prefixes: string[] } {
  const safe = (value: string): string => value.replace(/[^A-Za-z0-9._-]/g, '-');
  const exact: string[] = [];
  const prefixes: string[] = [];
  const gpus = replica ? /@(?:gpu([0-9+]+)|(cpu))$/.exec(replica) : null;
  const place = gpus ? (gpus[2] ? 'cpu' : `gpu${(gpus[1] as string).split('+').join('-')}`) : null;
  for (const worker of companion ? [model, companion] : [model]) {
    if (place) exact.push(`worker-${safe(worker)}-${place}`);
    prefixes.push(`worker-${safe(worker)}-`);
  }
  return { exact, prefixes };
}

/** Read the excerpt for a failed job from its worker's log(s). Null when no log of the worker exists. */
export async function jobExcerpt(dir: string, job: { id: string; model: string; replica: string | null; companion?: string | null }): Promise<{ log_id: string; lines: LogLine[] } | null> {
  const { exact, prefixes } = workerLogCandidates(job.model, job.replica, job.companion ?? null);
  const files = await listLogs(dir);
  const ids = new Set(files.map((file) => file.id));
  const candidates = [
    ...exact.filter((id) => ids.has(id)),
    // No replica (a CPU op, or the job never got one): the most recently written log of the worker.
    ...files.filter((file) => prefixes.some((prefix) => file.id.startsWith(prefix)) && !exact.includes(file.id)).map((file) => file.id),
  ];
  let fallback: { log_id: string; lines: LogLine[] } | null = null;
  for (const id of candidates.slice(0, 4)) {
    let tail: LogTail;
    try {
      tail = await tailLog(dir, id, { bytes: 512 * 1024, lines: LOG_LIMITS.maxLines });
    } catch {
      continue;
    }
    const lines = relevantExcerpt(tail.lines, job.id);
    if (tail.lines.some((line) => line.text.includes(job.id))) return { log_id: id, lines };
    fallback ??= { log_id: id, lines };
  }
  return fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : min;
}
