import type { CSSProperties, ReactElement, ReactNode } from 'react';
import clsx from 'clsx';
import { ArrowDownRight, ArrowRight, ArrowUpRight } from 'lucide-react';
import { IconTile, type IconLike } from './IconTile';
import { toneStyle, type ToneValue } from './tones';
import './visual.css';

export interface StatTrend {
  direction: 'up' | 'down' | 'flat';
  /** e.g. "+12% this week". */
  label: ReactNode;
  /** Whether this direction is good news (green) or bad (red). Default: up is good. */
  good?: boolean;
}

export interface StatTileProps {
  label: ReactNode;
  value: ReactNode;
  unit?: ReactNode;
  sub?: ReactNode;
  icon?: IconLike | ReactNode;
  tone?: ToneValue;
  trend?: StatTrend;
  /** A soft glow of the tone in the corner. Default true. */
  glow?: boolean;
  /** Extra content under the value (a sparkline, a meter). */
  children?: ReactNode;
  onClick?: () => void;
  className?: string;
  style?: CSSProperties;
  'data-testid'?: string;
}

const TREND_ICON = { up: ArrowUpRight, down: ArrowDownRight, flat: ArrowRight } as const;

/** A number with an icon tile and a label: dashboards, overview rows, summaries. */
export function StatTile({ label, value, unit, sub, icon, tone = 'violet', trend, glow = true, children, onClick, className, style, 'data-testid': testId }: StatTileProps): ReactElement {
  const good = trend ? (trend.good ?? trend.direction !== 'down') : true;
  const TrendIcon = trend ? TREND_ICON[trend.direction] : null;
  const body = (
    <>
      <div className="mp-stattile__head">
        {icon != null && <IconTile icon={icon} tone={tone} size="sm" />}
        <span className="mp-stattile__label">{label}</span>
      </div>
      <div className="mp-stattile__value">
        {value}
        {unit != null && <span className="mp-stattile__unit">{unit}</span>}
      </div>
      {(sub != null || trend) && (
        <div className="mp-stattile__foot">
          {trend && TrendIcon && (
            <span className={clsx('mp-stattile__trend', trend.direction !== 'flat' && (good ? 'mp-stattile__trend--good' : 'mp-stattile__trend--bad'))}>
              <TrendIcon size={13} aria-hidden />
              {trend.label}
            </span>
          )}
          {sub != null && <span className="mp-stattile__sub">{sub}</span>}
        </div>
      )}
      {children}
    </>
  );
  const cls = clsx('mp-stattile', glow && 'mp-stattile--glow', onClick && 'mp-stattile--button', className);
  return onClick ? (
    <button type="button" className={cls} style={toneStyle(tone, style)} onClick={onClick} data-testid={testId}>
      {body}
    </button>
  ) : (
    <div className={cls} style={toneStyle(tone, style)} data-testid={testId}>
      {body}
    </div>
  );
}
