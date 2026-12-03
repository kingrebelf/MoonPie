/**
 * "Translate…" on the desktop (docs/TRANSLATE.md): the shared dialog of `@moonpie/ui/translate` over the Studio's
 * IPC (`studio.translate*`, main/studio.ts), which calls the active server with the key.
 */
import { TranslateDialog, type TranslateHost } from '@moonpie/ui/translate';
import type { JobView } from '../../../shared/media';
import { call, errorMessage } from '../../lib/ipc';

const host: TranslateHost = {
  options: (jobId) => call('studio.translateOptions', { jobId }),
  preview: (jobId, body) => call('studio.translatePreview', { jobId, ...body }),
  translate: (jobId, body) => call('studio.translate', { jobId, ...body }),
};

/** A finished speech clip, or a finished song that has words. */
export function canTranslate(job: Pick<JobView, 'kind' | 'state' | 'params'>): boolean {
  if (job.state !== 'succeeded') return false;
  if (job.kind === 'voice') return true;
  return job.kind === 'music' && (job.params as Record<string, unknown> | undefined)?.['instrumental'] !== true;
}

export function TranslateJobDialog({ job, onClose, onMade }: { job: JobView | null; onClose: () => void; onMade: (jobs: JobView[]) => void }) {
  return (
    <TranslateDialog
      job={job ? { id: job.id, name: job.name ?? null, kind: job.kind } : null}
      host={host}
      onClose={onClose}
      onMade={(jobs) => onMade(jobs as JobView[])}
      errorText={errorMessage}
    />
  );
}
