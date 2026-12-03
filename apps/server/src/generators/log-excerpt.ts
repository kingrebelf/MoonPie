import type { JobEvent } from '@moonpie/shared';
import type { AppContext } from '../context.js';
import { jobExcerpt } from '../admin/logs.js';
import type { StoredExcerpt } from '../admin/log-routes.js';
import { errorMessage, nowS } from '../util/misc.js';
import type { JobService } from './jobs.js';

/**
 * When a generator job fails, keep the last relevant lines of its worker's log with the job (`params.meta.log_excerpt`,
 * which no job view shows): the owner reads them in the job details through `GET /api/logs/jobs/:id` (admin only),
 * even after the log has rotated or moved on to other jobs.
 *
 * The read waits a moment, because the worker's stderr can reach its log just after the error event reached the
 * server. Incognito jobs are skipped: nothing of them may outlive their session.
 */
export function captureFailedJobLogs(ctx: AppContext, jobs: JobService, delayMs = 750): () => void {
  const timers = new Set<NodeJS.Timeout>();
  const onEvent = (_id: string, event: JobEvent): void => {
    if (event.type !== 'done' || event.job.state !== 'failed') return;
    const id = event.job.id;
    if (jobs.isIncognito(id)) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      void capture(id);
    }, delayMs);
    timer.unref();
    timers.add(timer);
  };
  const capture = async (id: string): Promise<void> => {
    try {
      const record = jobs.get(id);
      if (!record || record.state !== 'failed' || jobs.isIncognito(id)) return;
      const companion = typeof record.params.meta.worker === 'string' ? record.params.meta.worker : null;
      const found = await jobExcerpt(ctx.paths.logs, { id, model: record.model, replica: record.replica, companion });
      if (!found) return;
      const fresh = jobs.get(id);
      if (!fresh || fresh.state !== 'failed') return;
      const excerpt: StoredExcerpt = { log_id: found.log_id, lines: found.lines, captured_at: nowS() };
      jobs.patchMeta(fresh, { log_excerpt: excerpt });
    } catch (error) {
      ctx.log.warn({ job: id, error: errorMessage(error) }, 'could not keep the worker log lines of a failed job');
    }
  };
  jobs.on('event', onEvent);
  return () => {
    jobs.off('event', onEvent);
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  };
}
