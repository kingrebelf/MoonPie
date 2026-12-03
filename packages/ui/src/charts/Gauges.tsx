import './charts.css';
import { type CSSProperties, type ReactNode } from 'react';
import { arcPath, clamp, polar } from './math';
import { cx } from './shared';

export interface RadialGaugeProps {
  value: number | null | undefined;
  min?: number;
  max?: number;
  /** Text in the centre; defaults to the rounded value. */
  display?: ReactNode;
  unit?: string;
  label?: ReactNode;
  size?: number;
  thickness?: number;
  /** Arc colour when no threshold is crossed. */
  color?: string;
  /** Values at or above these switch the arc to the warning / danger status colour. */
  warnAt?: number;
  dangerAt?: number;
  /** Number of tick marks around the arc (0 = none). */
  ticks?: number;
  ariaLabel?: string;
  className?: string;
  style?: CSSProperties;
}

const START = -135;
const SWEEP = 270;

/** 270° radial gauge. The value arc animates with a CSS transition on stroke-dasharray. */
export function RadialGauge({
  value,
  min = 0,
  max = 100,
  display,
  unit,
  label,
  size = 120,
  thickness = 9,
  color = 'var(--mp-series-1)',
  warnAt,
  dangerAt,
  ticks = 0,
  ariaLabel,
  className,
  style,
}: RadialGaugeProps) {
  const has = typeof value === 'number' && Number.isFinite(value);
  const v = has ? (value as number) : min;
  const ratio = clamp((v - min) / (max - min || 1), 0, 1);
  const level = has && dangerAt != null && v >= dangerAt ? 'danger' : has && warnAt != null && v >= warnAt ? 'warn' : 'normal';
  const arcColor = level === 'danger' ? 'var(--mp-danger)' : level === 'warn' ? 'var(--mp-warn)' : color;
  const c = 50;
  const rad = 50 - thickness / 2 - (ticks ? 5 : 1);
  const d = arcPath(c, c, rad, START, START + SWEEP);
  const text = display ?? (has ? Math.round(v).toString() : '–');
  const mark = (at: number, cls: string) => {
    const deg = START + clamp((at - min) / (max - min || 1), 0, 1) * SWEEP;
    const [x0, y0] = polar(c, c, rad - thickness / 2 - 1.5, deg);
    const [x1, y1] = polar(c, c, rad + thickness / 2 + 1.5, deg);
    return <line key={cls} x1={x0} y1={y0} x2={x1} y2={y1} className={cls} />;
  };
  return (
    <div
      className={cx('mp-ch-gauge', `is-${level}`, className)}
      style={{ width: size, height: size, '--mp-ch-c': arcColor, ...style } as CSSProperties}
      // A meter needs a value: with no reading yet it is a picture that says so.
      {...(has
        ? { role: 'meter', 'aria-valuemin': min, 'aria-valuemax': max, 'aria-valuenow': v, 'aria-valuetext': `${typeof text === 'string' ? text : Math.round(v)}${unit ? ` ${unit}` : ''}${level !== 'normal' ? ` (${level === 'danger' ? 'critical' : 'warning'})` : ''}` }
        : { role: 'img' })}
      aria-label={has ? (ariaLabel ?? (typeof label === 'string' ? label : undefined)) : `${ariaLabel ?? (typeof label === 'string' ? label : 'Gauge')}: no data`}
    >
      <svg viewBox="0 0 100 100" width={size} height={size} aria-hidden focusable="false">
        {ticks > 0 &&
          Array.from({ length: ticks + 1 }, (_, i) => {
            const deg = START + (i / ticks) * SWEEP;
            const [x0, y0] = polar(c, c, 49, deg);
            const [x1, y1] = polar(c, c, i % 5 === 0 ? 45.5 : 47, deg);
            return <line key={i} x1={x0} y1={y0} x2={x1} y2={y1} className="mp-ch-gauge-tick" />;
          })}
        <path d={d} className="mp-ch-gauge-track" strokeWidth={thickness} pathLength={100} />
        <path
          d={d}
          className="mp-ch-gauge-arc"
          strokeWidth={thickness}
          pathLength={100}
          strokeDasharray={`${(ratio * 100).toFixed(2)} 100`}
        />
        {warnAt != null && mark(warnAt, 'mp-ch-gauge-mark')}
        {dangerAt != null && mark(dangerAt, 'mp-ch-gauge-mark is-danger')}
      </svg>
      <div className="mp-ch-gauge-center">
        <span className="mp-ch-gauge-value">
          {text}
          {unit && <span className="mp-ch-gauge-unit">{unit}</span>}
        </span>
        {label != null && <span className="mp-ch-gauge-label">{label}</span>}
      </div>
    </div>
  );
}

export interface ProgressRingProps {
  /** 0..1. Omit (or null) for an indeterminate spinner. */
  value?: number | null;
  size?: number;
  thickness?: number;
  color?: string;
  /** Content in the centre (for example a percent). */
  children?: ReactNode;
  ariaLabel?: string;
  className?: string;
  style?: CSSProperties;
}

/** Small circular progress: determinate with a value, a rotating arc without. */
export function ProgressRing({
  value,
  size = 20,
  thickness = 2.5,
  color = 'var(--mp-accent)',
  children,
  ariaLabel = 'Progress',
  className,
  style,
}: ProgressRingProps) {
  const det = typeof value === 'number' && Number.isFinite(value);
  const ratio = det ? clamp(value as number, 0, 1) : 0.28;
  const rad = 50 - (thickness / size) * 50;
  const sw = (thickness / size) * 100;
  return (
    <span
      className={cx('mp-ch-ring', !det && 'is-indeterminate', className)}
      style={{ width: size, height: size, '--mp-ch-c': color, ...style } as CSSProperties}
      role="progressbar"
      aria-label={ariaLabel}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={det ? Math.round(ratio * 100) : undefined}
    >
      <svg viewBox="0 0 100 100" width={size} height={size} aria-hidden focusable="false">
        <circle cx="50" cy="50" r={rad} className="mp-ch-ring-track" strokeWidth={sw} />
        <circle
          cx="50"
          cy="50"
          r={rad}
          className="mp-ch-ring-arc"
          strokeWidth={sw}
          pathLength={100}
          strokeDasharray={`${(ratio * 100).toFixed(2)} 100`}
        />
      </svg>
      {children != null && <span className="mp-ch-ring-center">{children}</span>}
    </span>
  );
}
