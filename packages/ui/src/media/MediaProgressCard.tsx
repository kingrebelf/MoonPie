import clsx from 'clsx';
import { CircleStop } from 'lucide-react';
import { KindBadge } from '../icons/KindBadge';
import { MEDIA_TOOL_LABEL, badgeKind, progressFacts, stageLabel, toolKind } from './model';
import type { MediaProgressData } from './types';
import './cards.css';

export interface MediaProgressCardProps {
  data: MediaProgressData;
  /**
   * Cancel button. Called with the server job when the progress names one (`undefined` before submit). No button
   * without it, and none once the stage is `done`.
   */
  onCancel?: (jobId: string | undefined) => void;
  /** The cancel is being sent: the button shows it and is disabled. */
  cancelling?: boolean;
  /** Button text. Default "Cancel". */
  cancelLabel?: string;
  /** Heading. Default: the tool's label ("Generate image"). */
  title?: string;
  className?: string;
}

/** A media job on its way: stage, message, progress bar (indeterminate when unknown), place in queue, cancel. */
export function MediaProgressCard({ data, onCancel, cancelling = false, cancelLabel = 'Cancel', title, className }: MediaProgressCardProps) {
  const kind = toolKind(data.tool);
  const known = typeof data.progress === 'number' && data.stage !== 'queued' && data.stage !== 'submitting';
  const value = known ? Math.max(0, Math.min(1, data.progress as number)) : null;
  const facts = progressFacts(data);
  const done = data.stage === 'done';
  return (
    <div className={clsx('mp-mprog', `mp-mprog--${data.stage}`, className)} data-testid="media-progress" data-stage={data.stage} aria-live="polite">
      <KindBadge kind={badgeKind(kind)} size={26} title="" />
      <div className="mp-mprog__main">
        <div className="mp-mprog__row">
          <span className="mp-mprog__title">{title ?? MEDIA_TOOL_LABEL[data.tool] ?? data.tool}</span>
          <span className={clsx('mp-mprog__stage', !done && 'is-live')}>{stageLabel(data.stage)}</span>
          <span className="mp-mprog__grow" />
          {facts.length > 0 && <span className="mp-mprog__facts mp-num">{facts.join(' · ')}</span>}
        </div>
        {data.message && <p className="mp-mprog__msg">{data.message}</p>}
        <div
          className={clsx('mp-mprog__bar', value === null && !done && 'is-indet')}
          role="progressbar"
          aria-label={`${stageLabel(data.stage)}${value !== null ? '' : ', progress unknown'}`}
          aria-valuemin={0}
          aria-valuemax={100}
          {...(value !== null || done ? { 'aria-valuenow': Math.round((done ? 1 : (value as number)) * 100) } : {})}
        >
          <span style={{ transform: `scaleX(${done ? 1 : (value ?? 0.3)})` }} />
        </div>
      </div>
      {onCancel && !done && (
        <button type="button" className="mp-mprog__cancel" onClick={() => onCancel(data.job_id)} disabled={cancelling} aria-busy={cancelling || undefined}>
          <CircleStop size={14} aria-hidden /> {cancelling ? 'Cancelling…' : cancelLabel}
        </button>
      )}
    </div>
  );
}
