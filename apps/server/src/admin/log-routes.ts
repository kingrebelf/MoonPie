import { LOG_LEVELS, LOG_ROUTES, type JobLogExcerpt, type LogErrors, type LogFileList, type LogLevel, type LogLine, type LogSearch, type LogTail } from '@moonpie/shared';
import type { AppContext } from '../context.js';
import { ApiError } from '../http/errors.js';
import { ADMIN_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { param, query } from './helpers.js';
import { errorsSince, jobExcerpt, listLogs, LogError, redactLine, searchLog, statedLevel, tailLog } from './logs.js';

const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** What `generators/log-excerpt.ts` keeps in `params.meta.log_excerpt` of a failed job. */
export interface StoredExcerpt {
  log_id: string | null;
  lines: LogLine[];
  captured_at: number;
}

function int(rc: RouteContext, name: string): number | undefined {
  const raw = query(rc, name);
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new ApiError(400, 'invalid_request', `${name} must be a number of 0 or more`);
  return value;
}

function level(rc: RouteContext): LogLevel | undefined {
  const raw = query(rc, 'level');
  if (raw === undefined || raw === '' || raw === 'all') return undefined;
  if (!(LOG_LEVELS as readonly string[]).includes(raw)) throw new ApiError(400, 'invalid_request', `level must be one of ${LOG_LEVELS.join(', ')}`);
  return raw as LogLevel;
}

function fault(error: unknown): never {
  if (error instanceof LogError) throw new ApiError(error.code === 'not_found' ? 404 : 400, error.code, error.message);
  throw error;
}

/** A stored excerpt, checked: anything malformed in the database is dropped, every line redacted again. */
export function storedExcerpt(value: unknown): StoredExcerpt | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<StoredExcerpt>;
  if (!Array.isArray(raw.lines)) return null;
  const lines = raw.lines
    .filter((line): line is LogLine => !!line && typeof (line as LogLine).text === 'string')
    .slice(-200)
    .map((line) => ({ text: redactLine(line.text), level: (LOG_LEVELS as readonly string[]).includes(line.level) ? line.level : statedLevel(line.text) ?? 'plain' }));
  return { log_id: typeof raw.log_id === 'string' ? raw.log_id : null, lines, captured_at: typeof raw.captured_at === 'number' ? raw.captured_at : 0 };
}

/**
 * The admin log viewer (docs/OPERATIONS.md "Logs"): list `$MOONPIE_HOME/logs`, tail, follow or search one file, and
 * the worker log lines kept with a failed generator job. Owner only (`admin`), on the full listener only: logs hold
 * prompts, paths and other people's work.
 */
export function logRoutes(ctx: AppContext): RouteDef[] {
  const admin = { scope: 'admin' } as const;
  const dir = ctx.paths.logs;
  return [
    {
      method: 'GET',
      path: LOG_ROUTES.logs,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (): Promise<LogFileList> => ({ dir, files: await listLogs(dir, ctx.supervisor.list()) }),
    },
    {
      // "All errors since…" (UI-F09): every error line of every log since a time, not only what one tail holds.
      method: 'GET',
      path: LOG_ROUTES.errors,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc): Promise<LogErrors> => {
        const since = int(rc, 'since');
        if (since === undefined) throw new ApiError(400, 'invalid_request', 'since: unix seconds, required');
        const ids = (query(rc, 'ids') ?? '').split(',').map((id) => id.trim()).filter(Boolean);
        if (ids.length > 50) throw new ApiError(400, 'invalid_request', 'ids: at most 50 logs');
        return errorsSince(dir, { since, ids, limit: int(rc, 'limit') });
      },
    },
    {
      method: 'GET',
      path: LOG_ROUTES.jobLog,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc): Promise<JobLogExcerpt> => {
        const id = param(rc, 'id');
        if (!JOB_ID.test(id)) throw new ApiError(404, 'not_found', 'Unknown job id');
        const row = ctx.db.get<{ id: string; model: string; state: string; replica: string | null; params: string }>('SELECT id, model, state, replica, params FROM jobs WHERE id = ?', id);
        if (!row) throw new ApiError(404, 'not_found', 'Unknown job id');
        let meta: Record<string, unknown> = {};
        try {
          meta = ((JSON.parse(row.params) as { meta?: Record<string, unknown> }).meta ?? {}) as Record<string, unknown>;
        } catch {
          // A broken params column has no excerpt.
        }
        const stored = storedExcerpt(meta.log_excerpt);
        if (stored) return { job_id: id, log_id: stored.log_id, lines: stored.lines, captured_at: stored.captured_at, source: 'stored' };
        // Failed before excerpts were kept (or while the capture was still waiting): read the worker log now.
        if (row.state !== 'failed') return { job_id: id, log_id: null, lines: [], captured_at: null, source: 'none' };
        const live = await jobExcerpt(dir, { id, model: row.model, replica: row.replica, companion: typeof meta.worker === 'string' ? meta.worker : null }).catch(() => null);
        if (!live) return { job_id: id, log_id: null, lines: [], captured_at: null, source: 'none' };
        return { job_id: id, log_id: live.log_id, lines: live.lines, captured_at: Date.now() / 1000, source: 'live' };
      },
    },
    {
      method: 'GET',
      path: LOG_ROUTES.log,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc): Promise<LogTail | LogSearch> => {
        const id = param(rc, 'id');
        const q = query(rc, 'q');
        try {
          if (q !== undefined && q !== '') {
            return await searchLog(dir, id, { query: q, level: level(rc), rotated: query(rc, 'rotated') === '1' || query(rc, 'rotated') === 'true', limit: int(rc, 'limit') });
          }
          return await tailLog(dir, id, { rotation: int(rc, 'rotation'), lines: int(rc, 'lines'), bytes: int(rc, 'bytes'), since: int(rc, 'since'), level: level(rc) });
        } catch (error) {
          fault(error);
        }
      },
    },
  ];
}
