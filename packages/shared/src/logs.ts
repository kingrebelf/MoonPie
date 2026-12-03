/**
 * Log viewer contracts: the files under `$MOONPIE_HOME/logs` (the server's own log and one per supervised child),
 * read through admin-only routes, and the excerpt of a worker log kept on a failed generator job.
 */

/** The admin routes of the log viewer. Kept apart from `ROUTES` so the log viewer can ship on its own. */
export const LOG_ROUTES = {
  /** `GET`: every log file, newest first. */
  logs: '/api/logs',
  /** `GET`: the end of one log (`?lines=&bytes=&level=`), what was added since `?since=<offset>` (follow), or a search (`?q=`). */
  log: '/api/logs/:id',
  /** `GET`: the worker log lines kept with a failed job. */
  jobLog: '/api/logs/jobs/:id',
  /** `GET ?since=<unix s>&ids=a,b&limit=`: every error line of every log since a time (`LogErrors`). */
  errors: '/api/log-errors',
} as const;

/** A line's level, as far as it can be told from its text. `plain`: no level marker (a progress bar, a print). */
export type LogLevel = 'error' | 'warn' | 'info' | 'debug' | 'plain';
export const LOG_LEVELS: readonly LogLevel[] = ['error', 'warn', 'info', 'debug', 'plain'];

/** Hard limits of the log routes (the server clamps anything larger). */
export const LOG_LIMITS = {
  /** Most bytes one tail or follow request reads. */
  maxBytes: 2 * 1024 * 1024,
  /** Most lines one tail returns. */
  maxLines: 5000,
  /** Longest line kept; longer ones end in `…`. */
  maxLineChars: 2000,
  /** Most matches a search returns. */
  maxMatches: 1000,
  /** Longest search text. */
  maxQuery: 200,
  /** Lines kept with a failed job. */
  excerptLines: 40,
} as const;

export interface LogFileInfo {
  /** The name without `.log` (`server`, `worker-image-gpu0`, `llm-qwen-gpu1`, `cloudflared`). */
  id: string;
  /** What wrote it: `server`, `worker`, `llm`, `tunnel` or `other`. */
  source: 'server' | 'worker' | 'llm' | 'tunnel' | 'other';
  size: number;
  modified_at: number;
  /** Older rotated files (`<id>.log.1` is the newest of them). */
  rotated: { index: number; size: number; modified_at: number }[];
  /** The supervised service writing it, when it runs now. */
  service: { id: string; kind: string; state: string } | null;
}

export interface LogFileList {
  dir: string;
  files: LogFileInfo[];
}

export interface LogLine {
  text: string;
  level: LogLevel;
}

/** `GET /api/logs/:id` without `q`: the end of the file, or what came after `since`. */
export interface LogTail {
  id: string;
  /** Rotation read (0 = the live file). */
  rotation: number;
  size: number;
  /** Pass this back as `since` to get only newer lines (follow mode). */
  offset: number;
  /** The file was rotated or truncated since `since`: these lines are a fresh tail, not a continuation. */
  reset: boolean;
  /** Older lines exist before the first one returned. */
  truncated: boolean;
  lines: LogLine[];
}

export interface LogSearchMatch extends LogLine {
  /** 0 = the live file, 1.. = rotated copies. */
  rotation: number;
}

/** `GET /api/logs/:id?q=`: matching lines, oldest first, the newest `limit` kept. */
export interface LogSearch {
  id: string;
  query: string;
  matches: LogSearchMatch[];
  /** More matched than were returned. */
  truncated: boolean;
  scanned_bytes: number;
}

/** One error line of `GET /api/log-errors`. */
export interface LogErrorLine extends LogLine {
  log_id: string;
  /** 0 = the live file, 1.. = rotated copies. */
  rotation: number;
  /** Unix seconds: stated on the line, or on the last line before it that stated one (a traceback). */
  time: number;
}

/** `GET /api/log-errors?since=`: every error since a time, over all logs, oldest first (the newest `limit` kept). */
export interface LogErrors {
  since: number;
  matches: LogErrorLine[];
  /** More matched than were returned, or some files were not read (the 64 MB budget). */
  truncated: boolean;
  files_read: number;
  files_skipped: number;
  /** Error lines with no time before them in their file: left out. */
  undated: number;
  scanned_bytes: number;
}

/** The worker log lines kept with a failed job (`GET /api/logs/jobs/:id`). */
export interface JobLogExcerpt {
  job_id: string;
  /** The log file the lines came from, or null when none was found. */
  log_id: string | null;
  lines: LogLine[];
  /** When they were read. */
  captured_at: number | null;
  /** `stored`: read when the job failed; `live`: read now, from a log that has gone on since. */
  source: 'stored' | 'live' | 'none';
}
