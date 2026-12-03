/** The admin log viewer (`apps/server/src/admin/log-routes.ts`): the files in `$MOONPIE_HOME/logs` and failed-job excerpts. */
import { LOG_ROUTES } from '@moonpie/shared';
import type { JobLogExcerpt, LogErrors, LogFileList, LogLevel, LogSearch, LogTail } from '@moonpie/shared';
import { get, path } from './core';
import type { CallOptions } from './core';

export interface LogTailQuery {
  /** Most lines (server cap 5000). */
  lines?: number;
  /** Follow: only what was written after this byte offset (`LogTail.offset` of the previous answer). */
  since?: number;
  /** Lines at this level or above. */
  level?: LogLevel;
  /** 0 = the live file, 1.. = rotated copies. */
  rotation?: number;
}

export interface LogSearchQuery {
  q: string;
  level?: LogLevel;
  /** Search the rotated copies too. */
  rotated?: boolean;
  limit?: number;
}

const defined = (query: Record<string, string | number | undefined>): Record<string, string | number> =>
  Object.fromEntries(Object.entries(query).filter((entry): entry is [string, string | number] => entry[1] !== undefined));

export const logs = {
  list: (o?: CallOptions) => get<LogFileList>(LOG_ROUTES.logs, o),
  tail: (id: string, query: LogTailQuery = {}, o?: CallOptions) =>
    get<LogTail>(path(LOG_ROUTES.log, { id }), o, defined({ lines: query.lines, since: query.since, level: query.level, rotation: query.rotation })),
  search: (id: string, query: LogSearchQuery, o?: CallOptions) =>
    get<LogSearch>(path(LOG_ROUTES.log, { id }), o, defined({ q: query.q, level: query.level, rotated: query.rotated ? 1 : undefined, limit: query.limit })),
  /** Every error line of every log (or of `ids`) since a time (unix seconds), oldest first. */
  errors: (since: number, query: { ids?: readonly string[]; limit?: number } = {}, o?: CallOptions) =>
    get<LogErrors>(LOG_ROUTES.errors, o, defined({ since: Math.floor(since), ids: query.ids?.length ? query.ids.join(',') : undefined, limit: query.limit })),
  /** The worker log lines kept with a failed job (owner only). */
  job: (jobId: string, o?: CallOptions) => get<JobLogExcerpt>(path(LOG_ROUTES.jobLog, { id: jobId }), o),
};
