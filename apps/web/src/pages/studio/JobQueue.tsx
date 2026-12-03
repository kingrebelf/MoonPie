import { AnimatePresence, motion } from 'motion/react';
import { X } from 'lucide-react';
import { IconGpu, IconQueue, IconTile, JobStateTag, KindIcon, Meter, Tooltip, formatRelativeTime } from '@moonpie/ui';
import { ProgressRing } from '@moonpie/ui/charts';
import { activityOf, ms, titleOf } from './util';
import type { Job } from './util';
import { CoverArt, coverOf } from './song-cover';

export interface JobQueueProps {
  jobs: Job[];
  fresh: ReadonlySet<string>;
  color: string;
  canCancel: boolean;
  onOpen: (job: Job) => void;
  onCancel: (job: Job) => void;
  noun: string;
}

const STATE_LABEL: Record<string, string> = { queued: 'Queued', loading: 'Loading model', running: 'Running' };

function QueueCard({ job, fresh, color, canCancel, onOpen, onCancel }: { job: Job; fresh: boolean; color: string; canCancel: boolean; onOpen: (job: Job) => void; onCancel: (job: Job) => void }) {
  const pct = Math.round(Math.max(0, Math.min(1, job.progress)) * 100);
  const running = job.state === 'running';
  const title = titleOf(job);
  const activity = activityOf(job);
  return (
    <motion.li
      layout
      layoutId={`st-job-${job.id}`}
      className={`st-qcard st-qcard--${job.state}`}
      data-testid="job-card"
      data-job-id={job.id}
      data-state={job.state}
      data-progress={pct}
      initial={fresh ? { opacity: 0, y: -18, scale: 0.92 } : { opacity: 0 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, scale: 0.9, transition: { duration: 0.18 } }}
      transition={{ type: 'spring', stiffness: 380, damping: 32 }}
    >
      <button type="button" className="st-qcard__main" onClick={() => onOpen(job)} aria-label={`${title}: ${STATE_LABEL[job.state] ?? job.state}. Open details`}>
        {job.kind === 'music' && coverOf(job) && <CoverArt job={job} size={46} />}
        <span className="st-qcard__ring">
          {running ? (
            <ProgressRing value={pct / 100} size={46} thickness={4} color={color} ariaLabel={`${title} progress`}>
              <span className="st-qcard__pct mp-num">{pct}</span>
            </ProgressRing>
          ) : job.state === 'queued' ? (
            <span className="st-qcard__pos mp-num" title="Position in the queue"><small>#</small>{job.queue_position ?? '—'}</span>
          ) : (
            <ProgressRing size={46} thickness={4} color="var(--mp-gold)" ariaLabel="Loading model" />
          )}
        </span>
        <span className="st-qcard__text">
          <span className="st-qcard__name">
            <KindIcon kind={job.kind} size="xs" />
            <span className="mp-truncate">{title}</span>
          </span>
          <span className="st-qcard__step" data-testid="job-activity" aria-live="polite" title={activity}>{activity}</span>
          <span className="st-qcard__meta">
            <JobStateTag state={job.state} size="sm">{STATE_LABEL[job.state] ?? job.state}</JobStateTag>
            {job.gpu !== null && <span className="st-qcard__gpu mp-num" title={job.replica ?? undefined}><IconGpu size={12} /> GPU {job.gpu}</span>}
            {job.attempts > 1 && <span className="mp-num" title="The worker stopped and the job was started again">try {job.attempts}</span>}
            <span>{formatRelativeTime(ms(job.created_at))}</span>
          </span>
        </span>
      </button>
      {canCancel && (
        <Tooltip content="Cancel">
          <button type="button" data-testid="job-cancel" className="st-qcard__cancel" aria-label={`Cancel ${title}`} onClick={() => onCancel(job)}>
            <X size={14} aria-hidden />
          </button>
        </Tooltip>
      )}
      <div className="st-qcard__bar">
        {running ? <Meter value={pct / 100} color={color} label="Progress" /> : <Meter color={job.state === 'loading' ? 'var(--mp-gold)' : 'var(--mp-line-3)'} label={STATE_LABEL[job.state] ?? 'Waiting'} />}
        {running && <span className="st-shimmer" aria-hidden />}
      </div>
    </motion.li>
  );
}

/** The strip of jobs that are queued, loading or running. Finished ones leave here and land in the gallery. */
export function JobQueue({ jobs, fresh, color, canCancel, onOpen, onCancel, noun }: JobQueueProps) {
  const order = [...jobs].sort((a, b) => rank(a) - rank(b) || a.created_at - b.created_at);
  const running = jobs.filter((j) => j.state === 'running').length;
  return (
    <section className={`st-queue${jobs.length === 0 ? ' is-empty' : ''}`} aria-label="Job queue">
      <header className="st-queue__head">
        <IconTile icon={<IconQueue size={15} />} size="sm" tone="gold" variant={jobs.length ? 'solid' : 'soft'} />
        <h2>In the oven</h2>
        {jobs.length > 0 ? (
          <span className="st-queue__count mp-num">
            {running} running · {jobs.length - running} waiting
          </span>
        ) : (
          <span className="st-queue__idle">Nothing baking. A new {noun} shows up here with live progress.</span>
        )}
      </header>
      {jobs.length > 0 && (
        <ul className="st-queue__list">
          <AnimatePresence initial={false} mode="popLayout">
            {order.map((j) => (
              <QueueCard key={j.id} job={j} fresh={fresh.has(j.id)} color={color} canCancel={canCancel} onOpen={onOpen} onCancel={onCancel} />
            ))}
          </AnimatePresence>
        </ul>
      )}
    </section>
  );
}

function rank(j: Job): number {
  return j.state === 'running' ? 0 : j.state === 'loading' ? 1 : 2;
}
