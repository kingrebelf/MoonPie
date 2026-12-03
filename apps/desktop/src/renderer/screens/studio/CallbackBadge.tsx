/**
 * A small webhook mark on a gallery tile: shown only for jobs submitted with `callback_url` (docs/API.md "Webhook when
 * a job finishes"), coloured by where the delivery stands, with the details in a tooltip.
 */
import { Webhook } from 'lucide-react';
import type { JobCallbackStatus, JobCallbackView } from '@moonpie/shared';
import { Tooltip } from '@moonpie/ui';
import { formatRelativeTime } from '@moonpie/ui/format';
import type { JobView } from '../../../shared/media';

const WORDS: Record<JobCallbackStatus, string> = {
  pending: 'Webhook waits for the job to finish',
  delivering: 'Webhook is being sent',
  retrying: 'Webhook did not get through yet; it is retried',
  delivered: 'Webhook delivered',
  failed: 'Webhook gave up',
};

export function callbackSummary(cb: JobCallbackView): string {
  const parts = [WORDS[cb.status]];
  if (cb.status === 'delivered' && cb.delivered_at) parts.push(formatRelativeTime(cb.delivered_at * 1000));
  if (cb.status === 'retrying' && cb.next_attempt_at) parts.push(`next try ${formatRelativeTime(cb.next_attempt_at * 1000)}`);
  parts.push(`${cb.attempts} of ${cb.max_attempts} tries`);
  if (cb.last_error && cb.status !== 'delivered') parts.push(cb.last_error);
  return `${parts.join(' · ')}. ${cb.url}`;
}

export function CallbackBadge({ job }: { job: JobView }) {
  const cb = (job as JobView & { callback?: JobCallbackView | null }).callback;
  if (!cb) return null;
  return (
    <Tooltip content={callbackSummary(cb)}>
      <span className={`sd-hook is-${cb.status}`} data-testid="studio-tile-webhook" aria-label={WORDS[cb.status]} role="img">
        <Webhook size={13} aria-hidden />
      </span>
    </Tooltip>
  );
}
