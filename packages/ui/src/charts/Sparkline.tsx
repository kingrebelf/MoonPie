import './charts.css';
import { useId, useMemo, type CSSProperties } from 'react';
import { extent, monotonePath } from './math';
import { cx } from './shared';

export interface SparklineProps {
  data: ArrayLike<number>;
  /** Use only the last `length` valid samples of an over-allocated array. */
  length?: number;
  /** Redraw key for arrays mutated in place. */
  version?: number;
  color?: string;
  height?: number;
  /** CSS width; defaults to 100% of the parent. */
  width?: number | string;
  min?: number;
  max?: number;
  /** Gradient fill under the line. */
  area?: boolean;
  /** Dot on the newest sample, with a soft pulse. */
  dot?: boolean;
  pulse?: boolean;
  strokeWidth?: number;
  /** Maximum points drawn (older samples are dropped). */
  maxPoints?: number;
  ariaLabel?: string;
  className?: string;
  style?: CSSProperties;
}

const VB_W = 100;

/**
 * Tiny trend line. The SVG stretches to its box (no ResizeObserver, no measuring), strokes stay crisp via
 * non-scaling-stroke, and the end dot is an HTML element so it never distorts.
 */
export function Sparkline({
  data,
  length,
  version,
  color = 'var(--mp-series-1)',
  height = 32,
  width = '100%',
  min,
  max,
  area = true,
  dot = true,
  pulse = true,
  strokeWidth = 1.75,
  maxPoints = 120,
  ariaLabel,
  className,
  style,
}: SparklineProps) {
  const id = useId().replace(/:/g, '');
  const n = Math.min(length ?? data.length, data.length);

  const geo = useMemo(() => {
    const start = Math.max(0, n - maxPoints);
    const vals: number[] = [];
    for (let i = start; i < n; i++) {
      const v = data[i] as number;
      // A missing sample is skipped (the line bridges it); it is never drawn as zero.
      if (Number.isFinite(v)) vals.push(v);
    }
    if (vals.length < 2) return null;
    const [lo0, hi0] = extent(vals);
    const lo = min ?? Math.min(lo0, hi0 === lo0 ? lo0 - 1 : lo0);
    let hi = max ?? hi0;
    if (hi <= lo) hi = lo + 1;
    const pad = 3;
    const h = height - pad * 2;
    const pts = vals.map((v, i): [number, number] => [
      (i / (vals.length - 1)) * VB_W,
      pad + h - ((Math.min(Math.max(v, lo), hi) - lo) / (hi - lo)) * h,
    ]);
    const line = monotonePath(pts);
    const last = pts[pts.length - 1] as [number, number];
    return { line, fill: `${line}L${VB_W} ${height}L0 ${height}Z`, lastY: last[1] };
    // `version` is the redraw key for in-place mutation
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, n, version, min, max, height, maxPoints]);

  return (
    <span
      className={cx('mp-ch-spark', className)}
      style={{ height, width, '--mp-ch-c': color, ...style } as CSSProperties}
      role={ariaLabel ? 'img' : undefined}
      aria-label={ariaLabel}
      aria-hidden={ariaLabel ? undefined : true}
    >
      {geo && (
        <>
          <svg viewBox={`0 0 ${VB_W} ${height}`} preserveAspectRatio="none" width="100%" height={height} focusable="false">
            {area && (
              <>
                <defs>
                  <linearGradient id={`sg${id}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0" stopColor="var(--mp-ch-c)" stopOpacity="0.32" />
                    <stop offset="1" stopColor="var(--mp-ch-c)" stopOpacity="0" />
                  </linearGradient>
                </defs>
                <path d={geo.fill} fill={`url(#sg${id})`} />
              </>
            )}
            <path
              d={geo.line}
              fill="none"
              stroke="var(--mp-ch-c)"
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          </svg>
          {dot && (
            <span className={cx('mp-ch-spark-dot', pulse && 'is-pulsing')} style={{ top: geo.lastY }} />
          )}
        </>
      )}
    </span>
  );
}
