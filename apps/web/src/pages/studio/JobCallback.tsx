import { useEffect, useState, type ReactNode } from 'react';
import { motion } from 'motion/react';
import { CircleCheck, CircleX, Clock, Hourglass, KeyRound, RefreshCw, Send, Webhook } from 'lucide-react';
import type { JobCallbackStatus, JobCallbackView } from '@moonpie/shared';
import { Badge, Button, formatDateTime, formatRelativeTime, useToast, type Tone } from '@moonpie/ui';
import { api } from '../../api';
import { ms } from './util';
import type { Job } from './util';
import './jobCallback.css';

/** The job object with its webhook status (present only on jobs submitted with `callback_url`). */
type WithCallback = Job & { callback?: JobCallbackView | null };

const LOOK: Record<JobCallbackStatus, { label: string; tone: Tone; icon: ReactNode; hint: string }> = {
  pending: { label: 'Waiting for the job', tone: 'neutral', icon: <Hourglass size={13} />, hint: 'The webhook is sent when the job finishes.' },
  delivering: { label: 'Sending', tone: 'info', icon: <Send size={13} />, hint: 'A delivery is on its way now.' },
  retrying: { label: 'Will retry', tone: 'warn', icon: <RefreshCw size={13} />, hint: 'The last try did not get through; the server tries again by itself.' },
  delivered: { label: 'Delivered', tone: 'ok', icon: <CircleCheck size={13} />, hint: 'The receiver answered with success.' },
  failed: { label: 'Gave up', tone: 'danger', icon: <CircleX size={13} />, hint: 'No more automatic tries. Fix the receiver, then send it again.' },
};

/** One dot per attempt: green for the one that got through, red for failed ones, grey for those still allowed. */
function AttemptDots({ cb }: { cb: JobCallbackView }) {
  const total = Math.max(cb.max_attempts, cb.attempts);
  return (
    <span className="st-cb__dots" role="img" aria-label={`${cb.attempts} of ${cb.max_attempts} attempts used`}>
      {Array.from({ length: total }, (_, i) => {
        const used = i < cb.attempts;
        const last = i === cb.attempts - 1;
        const state = !used ? 'todo' : last && cb.status === 'delivered' ? 'ok' : last && cb.status === 'delivering' ? 'now' : 'bad';
        return <motion.span key={i} className={`st-cb__dot is-${state}`} initial={{ scale: 0.4, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={{ delay: 0.04 * i }} />;
      })}
    </span>
  );
}

/**
 * The "Webhook" section of the job drawer: where the job's `callback_url` delivery stands, with "Send again" for its
 * owner. Renders nothing for jobs submitted without a callback.
 */
export function JobCallbackSection({ job, canWrite }: { job: Job; canWrite: boolean }) {
  const toast = useToast();
  const fromJob = (job as WithCallback).callback ?? null;
  // The answer of "Send again" until the next poll brings a newer status.
  const [local, setLocal] = useState<JobCallbackView | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => setLocal(null), [fromJob?.status, fromJob?.attempts, job.id]);
  const cb = local ?? fromJob;
  if (!cb) return null;
  const look = LOOK[cb.status];
  const finished = job.state === 'succeeded' || job.state === 'failed' || job.state === 'cancelled';
  const canResend = canWrite && finished && (cb.status === 'failed' || cb.status === 'delivered');

  const resend = async () => {
    setBusy(true);
    try {
      const answer = await api.jobs.redeliverCallback(job.id);
      setLocal(answer.callback);
      toast.toast({ title: 'Webhook queued', description: 'It is sent again now, from the first attempt.', tone: 'ok' });
    } catch (error) {
      toast.toast({ title: 'Could not send it again', description: error instanceof Error ? error.message : String(error), tone: 'danger' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="st-dr__sec" aria-label="Webhook">
      <h5 className="mp-eyebrow">Webhook</h5>
      <div className={`st-cb is-${cb.status}`}>
        <span className="st-cb__icon" aria-hidden>
          <Webhook size={20} />
          {cb.status === 'delivering' && <span className="st-cb__ping" />}
        </span>
        <div className="mp-grow st-cb__body">
          <div className="st-cb__row">
            <Badge size="sm" tone={look.tone} icon={look.icon} title={look.hint}>{look.label}</Badge>
            {cb.has_secret && (
              <span className="st-cb__signed" title="Every delivery carries an X-MoonPie-Signature made with your secret">
                <KeyRound size={12} aria-hidden /> Signed
              </span>
            )}
            <span className="mp-grow" />
            <AttemptDots cb={cb} />
          </div>
          <code className="st-cb__url mp-truncate" title={cb.url}>{cb.url}</code>
          <small className="st-cb__note">
            {cb.status === 'delivered' && cb.delivered_at !== null
              ? <>Got through {formatRelativeTime(ms(cb.delivered_at))}{cb.last_status ? ` (HTTP ${cb.last_status})` : ''}{cb.attempts > 1 ? ` on try ${cb.attempts}` : ''}.</>
              : cb.status === 'retrying' && cb.next_attempt_at !== null
                ? <><Clock size={11} aria-hidden /> Next try {formatRelativeTime(ms(cb.next_attempt_at))} · {cb.attempts} of {cb.max_attempts} used.</>
                : look.hint}
          </small>
          {cb.last_error && cb.status !== 'delivered' && <small className="st-cb__error" title={cb.last_attempt_at ? `Last try ${formatDateTime(ms(cb.last_attempt_at))}` : undefined}>{cb.last_error}</small>}
        </div>
        {canResend && (
          <Button size="sm" variant="outline" icon={<RefreshCw size={13} />} loading={busy} onClick={() => void resend()} title="Start the delivery again from the first attempt">
            Send again
          </Button>
        )}
      </div>
    </section>
  );
}
