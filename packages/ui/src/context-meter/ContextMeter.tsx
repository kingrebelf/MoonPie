/**
 * The context meter (chat composer, agent sessions, desktop sessions): a small ring with the percentage, and the
 * breakdown drawn in the session info panel. Numbers come from `contextView` (./usage.ts).
 */
import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import clsx from 'clsx';
import { Tooltip } from '../components/overlays';
import { CONTEXT_LEVEL_COLORS, contextAriaLabel, formatContextShare, formatContextTokens, type ContextView } from './usage';
import './context-meter.css';

export interface ContextMeterProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  /** Null: nothing known yet (no model, no window). */
  view: ContextView | null;
  /** Ring size in pixels. */
  size?: number;
  /** Hide the percentage next to the ring. */
  compact?: boolean;
  /** Where the tooltip goes (a meter in a page header wants `bottom`). */
  tipSide?: 'top' | 'bottom';
}

/** A ring and "30%"; the tooltip says "302.8K of 1M tokens". A button: clicking it shows the breakdown. */
export const ContextMeter = forwardRef<HTMLButtonElement, ContextMeterProps>(function ContextMeter({ view, size = 18, compact, tipSide = 'top', className, ...rest }, ref) {
  const fill = view?.fill ?? 0;
  const color = view ? CONTEXT_LEVEL_COLORS[view.level] : 'var(--mp-ink-4)';
  const r = 7;
  const c = 2 * Math.PI * r;
  const compactMark = view?.compactAt != null && view.limit > 0 ? view.compactAt / view.limit : null;
  const tip: ReactNode = view ? (
    <span className="mp-ctxm__tip">
      <strong>{formatContextTokens(view.used)} of {formatContextTokens(view.limit)} tokens</strong>
      <span>{view.measured ? 'Total counted by the server at the last reply; the split is estimated.' : 'Estimated: no reply yet.'}</span>
      {view.compactAt !== null && <span>Compacts at {formatContextTokens(view.compactAt)}.</span>}
      <span className="mp-ctxm__tiphint">Click for the breakdown.</span>
    </span>
  ) : 'Context use is shown once a model is chosen.';
  return (
    <Tooltip content={tip} side={tipSide}>
      <button
        ref={ref}
        type="button"
        className={clsx('mp-ctxm', view && `mp-ctxm--${view.level}`, className)}
        aria-label={view ? contextAriaLabel(view) : 'Context use unknown'}
        data-level={view?.level ?? 'none'}
        {...rest}
      >
        <svg viewBox="0 0 18 18" width={size} height={size} aria-hidden focusable="false" className="mp-ctxm__ring">
          <circle cx="9" cy="9" r={r} className="mp-ctxm__track" />
          <circle
            cx="9" cy="9" r={r} className="mp-ctxm__arc" style={{ stroke: color, strokeDasharray: `${c * fill} ${c}` }}
            transform="rotate(-90 9 9)"
          />
          {compactMark !== null && (
            <line
              x1="9" y1="0.6" x2="9" y2="3.4" className="mp-ctxm__mark"
              transform={`rotate(${compactMark * 360} 9 9)`}
            />
          )}
        </svg>
        {!compact && <span className="mp-ctxm__pct mp-num">{view ? formatContextShare(view.fill) : '–'}</span>}
      </button>
    </Tooltip>
  );
});
