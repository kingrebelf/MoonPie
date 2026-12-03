import { join } from 'node:path';
import pino, { type Logger } from 'pino';
import type { Paths } from './config/paths.js';
import { currentRequestId } from './util/request-context.js';

/** Paths removed from every log line, wherever they appear in the logged object. */
export const REDACT_PATHS = [
  'authorization', 'cookie', 'password', 'new_password', 'current_password', 'token', 'secret', 'key', 'plaintext', 'api_key', 'csrf', 'totp',
  '*.authorization', '*.cookie', '*.password', '*.new_password', '*.current_password', '*.token', '*.secret', '*.key', '*.plaintext',
  '*.api_key', '*.csrf', '*.totp', '*.headers.authorization', '*.headers.cookie', '*.headers["x-api-key"]', 'headers.authorization',
  'headers.cookie', 'headers["x-api-key"]', 'env.TUNNEL_TOKEN', '*.env.TUNNEL_TOKEN',
];

/** One recent warning or error the server logged, as the watchdog keeps it for incident excerpts. */
export interface RecentLogLine {
  time: number;
  level: number;
  msg: string;
  /** A few non-secret fields of the line (request_id, model, service, alert, error, status). */
  fields: Record<string, string | number>;
}

const RECENT_MAX = 600;
const RECENT_FIELDS = ['request_id', 'model', 'service', 'alert', 'state', 'error', 'status', 'route', 'job', 'download', 'collector', 'failures', 'reason'];
const recentLines: RecentLogLine[] = [];
let recentErrors = 0;

/** Warnings and errors logged lately, oldest first (at most 600), for incident excerpts; and the error count. */
export function recentLog(): { lines: readonly RecentLogLine[]; errors: number } {
  return { lines: recentLines, errors: recentErrors };
}

function remember(level: number, args: unknown[]): void {
  const [first, second] = args;
  const obj = first && typeof first === 'object' && !(first instanceof Error) ? (first as Record<string, unknown>) : null;
  const msg = typeof first === 'string' ? first : typeof second === 'string' ? second : first instanceof Error ? first.message : '';
  const fields: Record<string, string | number> = {};
  if (obj) {
    for (const key of RECENT_FIELDS) {
      const value = obj[key];
      if (typeof value === 'string') fields[key] = value.slice(0, 400);
      else if (typeof value === 'number') fields[key] = value;
    }
    const err = obj.err;
    if (err instanceof Error && !fields.error) fields.error = err.message.slice(0, 400);
  }
  const id = obj?.request_id ?? currentRequestId();
  if (typeof id === 'string') fields.request_id = id;
  recentLines.push({ time: Date.now() / 1000, level, msg: msg.slice(0, 400), fields });
  if (recentLines.length > RECENT_MAX) recentLines.splice(0, recentLines.length - RECENT_MAX);
  if (level >= 50) recentErrors += 1;
}

export interface LogOptions {
  level: string;
  /** `stdout`, `file` (logs/server.log) or `silent`. */
  destination: 'stdout' | 'file' | 'silent';
}

export function createLogger(paths: Paths, options: LogOptions): Logger {
  const config = {
    level: options.destination === 'silent' ? 'silent' : options.level,
    base: { service: 'moonpie-server' },
    redact: { paths: REDACT_PATHS, censor: '[redacted]' },
    timestamp: pino.stdTimeFunctions.isoTime,
    // Every line written while serving a request (or running a job) names it, so a request can be followed from the
    // gateway through the pool to the worker (util/request-context.ts). A line that sets its own keeps it.
    hooks: {
      logMethod(this: Logger, args: Parameters<pino.LogFn>, method: pino.LogFn, level: number) {
        if (level >= 40) {
          try {
            remember(level, args as unknown[]);
          } catch {
            // never let bookkeeping break logging
          }
        }
        return method.apply(this, args);
      },
    },
    mixin: (merge: object) => {
      if ('request_id' in merge) return {};
      const id = currentRequestId();
      return id ? { request_id: id } : {};
    },
  };
  if (options.destination === 'file') return pino(config, pino.destination({ dest: join(paths.logs, 'server.log'), mkdir: true, sync: false }));
  return pino(config);
}
