import './charts.css';
import { type CSSProperties, type ReactNode } from 'react';
import { AnimatePresence, LayoutGroup, motion, useReducedMotionConfig } from 'motion/react';
import { formatSeconds } from '../lib/format';
import { cx } from './shared';
import { seriesColor } from './theme';

export type QueueStage = 'queued' | 'loading' | 'running' | 'done';
export type QueueClass = 'interactive' | 'standard' | 'batch';

export interface QueueLaneJob {
  id: string;
  stage: QueueStage;
  priority: QueueClass;
  /** Tooltip text, for example the key name or route. */
  label?: string;
  waitS?: number;
  /** 0..1 for running jobs. */
  progress?: number;
}

export interface QueueLane {
  id: string;
  label: string;
  /** Lane colour (the model's colour). */
  color?: string;
  icon?: ReactNode;
  jobs: QueueLaneJob[];
  /** Waiting jobs; defaults to the count of `queued` jobs. */
  depth?: number;
  /** Running jobs; defaults to the count of `running` jobs. */
  running?: number;
  oldestWaitS?: number;
  /** Concurrent capacity across replicas (shown as "3/4"). */
  capacity?: number;
  /** Free text after the stats, for example "2 replicas". */
  note?: ReactNode;
}

export interface QueueLanesProps {
  lanes: QueueLane[];
  /** Maximum chips drawn per stage before collapsing into "+N". */
  maxChips?: number;
  /** Show the class legend (shape + letter, not colour alone). */
  legend?: boolean;
  /**
   * Animate chips between stages (default). Pass false when the chips are counts rather than identified jobs: there is
   * no job to follow from one stage to the next, and the layout measuring would run on every update for nothing.
   */
  animate?: boolean;
  className?: string;
  style?: CSSProperties;
}

const CLASS_LETTER: Record<QueueClass, string> = { interactive: 'I', standard: 'S', batch: 'B' };
const CLASS_LABEL: Record<QueueClass, string> = { interactive: 'Interactive', standard: 'Standard', batch: 'Batch' };
const STAGES: { id: Exclude<QueueStage, 'done'>; label: string }[] = [
  { id: 'queued', label: 'Waiting' },
  { id: 'loading', label: 'Loading' },
  { id: 'running', label: 'Running' },
];

/**
 * Queue lanes: one lane per model, job chips flowing waiting → loading → running → done. Chips keep their identity
 * (layout animation), so a job visibly moves between stages. Priority class is encoded by shape and letter.
 */
export function QueueLanes({ lanes, maxChips = 14, legend = true, animate = true, className, style }: QueueLanesProps) {
  const reduced = (useReducedMotionConfig() ?? false) || !animate;
  return (
    <div className={cx('mp-ch-root mp-ch-lanes', className)} style={style}>
      <div className="mp-ch-lanes-head" aria-hidden>
        <span />
        {STAGES.map((s) => (
          <span key={s.id} className={`mp-ch-lanes-col mp-ch-lanes-col--${s.id}`}>
            {s.label}
          </span>
        ))}
      </div>
      {lanes.map((lane, li) => {
        const color = lane.color ?? seriesColor(li);
        const depth = lane.depth ?? lane.jobs.filter((j) => j.stage === 'queued').length;
        const running = lane.running ?? lane.jobs.filter((j) => j.stage === 'running').length;
        const quiet = lane.jobs.length === 0 && depth === 0 && running === 0;
        return (
          <section
            key={lane.id}
            className={cx('mp-ch-lane', quiet && 'is-quiet')}
            style={{ '--mp-ch-c': color } as CSSProperties}
            aria-label={`${lane.label} queue: ${depth} waiting, ${running} running${lane.oldestWaitS ? `, oldest wait ${formatSeconds(lane.oldestWaitS)}` : ''}`}
          >
            <div className="mp-ch-lane-info">
              <span className="mp-ch-lane-name">
                {lane.icon && <span className="mp-ch-lane-icon">{lane.icon}</span>}
                <span className="mp-ch-lane-label" title={lane.label}>{lane.label}</span>
              </span>
              <span className="mp-ch-lane-stats">
                <span><b>{depth}</b> waiting</span>
                <span>
                  <b>{running}{lane.capacity != null ? `/${lane.capacity}` : ''}</b> running
                </span>
                {lane.oldestWaitS != null && lane.oldestWaitS > 0 && <span>oldest <b>{formatSeconds(lane.oldestWaitS)}</b></span>}
                {lane.note}
              </span>
            </div>
            <LayoutGroup id={`lane-${lane.id}`}>
              {STAGES.map((stage) => {
                const jobs = lane.jobs.filter((j) => j.stage === stage.id);
                const cap = stage.id === 'loading' ? Math.max(3, Math.floor(maxChips / 3)) : maxChips;
                const shown = jobs.slice(0, cap);
                const extra = (stage.id === 'queued' ? Math.max(depth, jobs.length) : jobs.length) - shown.length;
                return (
                  <div key={stage.id} className={`mp-ch-lane-stage mp-ch-lane-stage--${stage.id}`}>
                    <AnimatePresence initial={false} mode="popLayout">
                      {shown.map((j) => (
                        <motion.span
                          key={j.id}
                          layout={!reduced}
                          layoutId={reduced ? undefined : `${lane.id}:${j.id}`}
                          initial={reduced ? false : { opacity: 0, scale: 0.4 }}
                          animate={{ opacity: 1, scale: 1 }}
                          exit={!animate ? undefined : reduced ? { opacity: 0 } : { opacity: 0, scale: 0.4, x: stage.id === 'running' ? 18 : 0 }}
                          transition={{ type: 'spring', stiffness: 420, damping: 34, mass: 0.7 }}
                          className={cx('mp-ch-job', `mp-ch-job--${j.priority}`, `is-${j.stage}`)}
                          title={`${j.label ?? j.id} · ${CLASS_LABEL[j.priority]}${j.waitS != null ? ` · waited ${formatSeconds(j.waitS)}` : ''}${j.progress != null ? ` · ${Math.round(j.progress * 100)}%` : ''}`}
                          style={j.progress != null ? ({ '--mp-ch-p': j.progress.toFixed(3) } as CSSProperties) : undefined}
                        >
                          <span className="mp-ch-job-letter" aria-hidden>{CLASS_LETTER[j.priority]}</span>
                        </motion.span>
                      ))}
                    </AnimatePresence>
                    {extra > 0 && <span className="mp-ch-job-more">+{extra}</span>}
                  </div>
                );
              })}
            </LayoutGroup>
          </section>
        );
      })}
      {legend && (
        <div className="mp-ch-lanes-legend" aria-label="Priority classes">
          {(Object.keys(CLASS_LETTER) as QueueClass[]).map((c) => (
            <span key={c} className="mp-ch-lanes-legend-item">
              <span className={cx('mp-ch-job', `mp-ch-job--${c}`, 'is-legend')} aria-hidden>
                <span className="mp-ch-job-letter">{CLASS_LETTER[c]}</span>
              </span>
              {CLASS_LABEL[c]}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
