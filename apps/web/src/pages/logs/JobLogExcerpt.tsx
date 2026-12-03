import { Link } from 'react-router';
import { ExternalLink, ScrollText } from 'lucide-react';
import { Badge, Skeleton, formatRelativeTime } from '@moonpie/ui';
import { api, useQuery } from '../../api';
import { useOptionalAuth } from '../../app/auth';
import { LogLines } from './lines';

/**
 * The last worker log lines of a failed job, for the owner (`GET /api/logs/jobs/:id`, `admin`). Draws nothing for
 * anyone else, outside the signed-in app (the focused studio page), or when no log line was found.
 */
export function JobLogExcerpt({ jobId }: { jobId: string }) {
  const auth = useOptionalAuth();
  const isOwner = !!auth?.has('admin');
  const q = useQuery(['job-log', jobId], (signal) => api.logs.job(jobId, { signal }), { enabled: isOwner });
  if (!isOwner) return null;
  if (!q.data) return q.error ? null : <Skeleton height={80} radius={12} />;
  const excerpt = q.data;
  if (!excerpt.lines.length) return null;
  return (
    <section className="st-dr__sec lg-excerpt" data-testid="job-log-excerpt">
      <div className="lg-excerpt__head">
        <h5 className="mp-eyebrow"><ScrollText size={13} aria-hidden /> Worker log</h5>
        <Badge size="sm" tone={excerpt.source === 'stored' ? 'neutral' : 'warn'} title={excerpt.source === 'stored' ? 'Read from the log when the job failed' : 'Read now: the log went on after the job failed, so some lines may belong to later work'}>
          {excerpt.source === 'stored' ? `kept ${excerpt.captured_at ? formatRelativeTime(excerpt.captured_at * 1000) : ''}` : 'read now'}
        </Badge>
        <span className="mp-grow" />
        {excerpt.log_id && (
          <Link className="mp-btn mp-btn--ghost mp-btn--sm" to={`/logs/${encodeURIComponent(excerpt.log_id)}?q=${encodeURIComponent(jobId)}`} title="Open the whole log, searched for this job">
            <ExternalLink size={13} aria-hidden /> {excerpt.log_id}
          </Link>
        )}
      </div>
      <p className="mp-dim" style={{ margin: 0, fontSize: 'var(--mp-text-xs)' }}>Only you (the owner) see this. Secrets are removed.</p>
      <div className="lg-box">
        <LogLines lines={excerpt.lines} numbered={false} label={`Worker log lines of ${jobId}`} />
      </div>
    </section>
  );
}
