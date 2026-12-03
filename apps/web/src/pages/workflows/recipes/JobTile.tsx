/** A job by id as a small tile: its picture (image, video poster, 3D preview), or a player for sound and speech. */
import { KindBadge, Skeleton } from '@moonpie/ui';
import { api, useQuery } from '../../../api';
import { JobAudio, JobThumb } from '../../studio/media';
import { isActive, titleOf } from '../../studio/util';
import type { Job } from '../../studio/util';

export function useJob(id: string | null | undefined): Job | null {
  const q = useQuery(['wf-job', id ?? ''], (signal) => (id ? api.jobs.get(id, { signal }) : Promise.resolve(null)), { refreshMs: 2500, enabled: !!id });
  const job = (q.data ?? null) as Job | null;
  return job;
}

const AUDIO = new Set(['sound', 'music', 'voice']);

export function JobTile({ id, className, onOpen }: { id: string; className?: string; onOpen?: (job: Job) => void }) {
  const job = useJob(id);
  if (!job) return <div className={`wfj ${className ?? ''}`}><Skeleton height="100%" radius={10} /></div>;
  const audio = AUDIO.has(job.kind);
  // A 3D model has a picture only once its preview was saved; a video has its poster.
  const picture = job.thumb_url ?? (job.kind === 'image' || job.kind === 'cutout' ? job.result_url : null);
  return (
    <div className={`wfj wfj--${job.kind === '3d' ? 'model' : job.kind} ${className ?? ''}`} data-state={job.state} title={titleOf(job)}>
      {isActive(job) ? (
        <div className="wfj__busy"><span className="wfj__bar" style={{ width: `${Math.round((job.progress ?? 0) * 100)}%` }} /><span>{job.state === 'queued' ? 'In line' : `${Math.round((job.progress ?? 0) * 100)}%`}</span></div>
      ) : job.state !== 'succeeded' ? (
        <div className="wfj__busy"><span>{job.state}</span></div>
      ) : audio ? (
        <JobAudio job={job} compact />
      ) : !picture ? (
        <div className="wfj__kind"><KindBadge kind={job.kind} size={26} title="" /><span>{job.kind === '3d' ? '3D model' : job.kind}</span></div>
      ) : onOpen ? (
        <button type="button" className="wfj__open" onClick={() => onOpen(job)} aria-label={`Open ${titleOf(job)}`}><JobThumb job={job} /></button>
      ) : (
        <JobThumb job={job} />
      )}
    </div>
  );
}
