import './charts.css';
import { useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { formatNumber } from '../lib/format';
import { clamp, niceMax, niceTicks } from './math';
import { ChartLegend, ChartTooltip, SrOnly, cx, useHoverTip, type LegendItem } from './shared';
import { seriesColor, useSize } from './theme';

/* ------------------------------------------------------------ StackedBars */

export interface StackedBarsSeries {
  id: string;
  label: string;
  color?: string;
  /** One value per category. */
  data: readonly number[];
}

export interface StackedBarsProps {
  categories: readonly string[];
  series: StackedBarsSeries[];
  height?: number;
  yFormat?: (v: number) => string;
  unit?: string;
  yMax?: number;
  legend?: boolean;
  /** Show at most this many x labels (evenly thinned). */
  maxLabels?: number;
  ariaLabel?: string;
  className?: string;
  style?: CSSProperties;
}

const BM = { l: 44, r: 6, t: 8, b: 22 };

function topRounded(x: number, y: number, w: number, h: number, r: number): string {
  const rr = Math.min(r, w / 2, h);
  return `M${x} ${y + h}V${y + rr}Q${x} ${y} ${x + rr} ${y}H${x + w - rr}Q${x + w} ${y} ${x + w} ${y + rr}V${y + h}Z`;
}

/** Vertical stacked bars: categories on x, series stacked. 2px surface gaps, 4px rounded tops, column tooltip. */
export function StackedBars({
  categories,
  series,
  height = 200,
  yFormat,
  unit,
  yMax,
  legend = series.length >= 2,
  maxLabels,
  ariaLabel,
  className,
  style,
}: StackedBarsProps) {
  const plotRef = useRef<HTMLDivElement | null>(null);
  const { width } = useSize(plotRef);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const { tip, show, hide, containerRef } = useHoverTip<number>();
  const fmt = (v: number) => (yFormat ? yFormat(v) : formatNumber(v) + (unit ? ` ${unit}` : ''));

  const shown = series.map((s, i) => ({ s, color: s.color ?? seriesColor(i) })).filter(({ s }) => !hidden.has(s.id));
  const totals = categories.map((_, c) => shown.reduce((a, { s }) => a + Math.max(0, s.data[c] ?? 0), 0));
  const top = yMax ?? niceMax(Math.max(...totals, 0) * 1.05 || 1, 4);
  const pw = Math.max(0, width - BM.l - BM.r);
  const ph = height - BM.t - BM.b;
  const band = categories.length ? pw / categories.length : 0;
  const bw = clamp(band * 0.68, 2, 28);
  const y = (v: number) => BM.t + ph - (v / top) * ph;
  const ticks = niceTicks(0, top, 4);
  const every = Math.max(1, Math.ceil(categories.length / (maxLabels ?? Math.max(2, Math.floor(pw / 64)))));
  const gap = band > 8 ? 2 : 1;

  const items: LegendItem[] = series.map((s, i) => ({
    id: s.id,
    label: s.label,
    color: s.color ?? seriesColor(i),
    hidden: hidden.has(s.id),
  }));
  const toggle = (id: string) =>
    setHidden((h) => {
      const n = new Set(h);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const hc = tip?.data;
  return (
    <div className={cx('mp-ch-root mp-ch-bars', className)} style={style} ref={containerRef}>
      {legend && <ChartLegend items={items} onToggle={toggle} compact />}
      <div ref={plotRef} className="mp-ch-bars-plot" style={{ height }} role="img" aria-label={ariaLabel ?? 'Stacked bar chart'}>
        {width > 0 && (
          <svg width={width} height={height} aria-hidden focusable="false" onMouseLeave={hide}>
            {ticks.map((t) => (
              <g key={t}>
                <line x1={BM.l} x2={BM.l + pw} y1={Math.round(y(t)) + 0.5} y2={Math.round(y(t)) + 0.5} className="mp-ch-grid" />
                <text x={BM.l - 8} y={y(t)} className="mp-ch-axis-text" textAnchor="end" dominantBaseline="middle">
                  {fmt(t)}
                </text>
              </g>
            ))}
            {categories.map((cat, c) => {
              const x = BM.l + c * band + (band - bw) / 2;
              let acc = 0;
              const last = shown.reduce((li, { s }, i) => ((s.data[c] ?? 0) > 0 ? i : li), -1);
              return (
                <g key={c} className={cx('mp-ch-bars-col', hc != null && hc !== c && 'is-dim')}>
                  {shown.map(({ s, color }, i) => {
                    const v = Math.max(0, s.data[c] ?? 0);
                    if (v <= 0) return null;
                    const y1 = y(acc + v);
                    const h = Math.max(1, y(acc) - y1 - (acc > 0 ? gap : 0));
                    acc += v;
                    return i === last ? (
                      <path key={s.id} d={topRounded(x, y1, bw, h, 4)} fill={color} />
                    ) : (
                      <rect key={s.id} x={x} y={y1} width={bw} height={h} fill={color} />
                    );
                  })}
                  {c % every === 0 && (
                    <text x={BM.l + c * band + band / 2} y={height - 6} className="mp-ch-axis-text" textAnchor="middle">
                      {cat}
                    </text>
                  )}
                  <rect
                    x={BM.l + c * band}
                    y={BM.t}
                    width={band}
                    height={ph}
                    fill="transparent"
                    onMouseMove={(e) => show(e, c)}
                  />
                </g>
              );
            })}
          </svg>
        )}
      </div>
      <ChartTooltip
        x={tip?.x ?? 0}
        y={tip?.y ?? 0}
        visible={hc != null}
        containerWidth={tip?.width}
        title={hc != null ? categories[hc] : undefined}
        rows={
          hc != null
            ? [
                ...shown.map(({ s, color }) => ({ label: s.label, value: fmt(s.data[hc] ?? 0), color })),
                ...(shown.length > 1 ? [{ label: 'Total', value: fmt(totals[hc] ?? 0), emphasis: true }] : []),
              ]
            : undefined
        }
      />
      <SrOnly>
        <table>
          <caption>{ariaLabel ?? 'Stacked bar chart'}</caption>
          <thead>
            <tr>
              <th scope="col">Category</th>
              {series.map((s) => (
                <th key={s.id} scope="col">{s.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {categories.map((cat, c) => (
              <tr key={c}>
                <th scope="row">{cat}</th>
                {series.map((s) => (
                  <td key={s.id}>{fmt(s.data[c] ?? 0)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </SrOnly>
    </div>
  );
}

/* ------------------------------------------------------------- StackedBar */

export interface BarSegment {
  id: string;
  label: string;
  value: number;
  color?: string;
  /** Secondary encoding: `soft` = lighter fill, `hatch` = diagonal texture, `empty` = free space. */
  variant?: 'solid' | 'soft' | 'hatch' | 'empty';
  /** Extra line in the tooltip. */
  detail?: string;
}

export interface StackedBarProps {
  segments: BarSegment[];
  /** Total the bar represents. Defaults to the sum of segment values. */
  total?: number;
  height?: number;
  format?: (v: number) => string;
  /** Legend with values under the bar. */
  legend?: boolean | 'inline';
  /** Write the label inside segments that are wide enough. */
  labels?: boolean;
  /** Minimum share (0..1) a non-zero segment occupies, so slivers stay visible. */
  minShare?: number;
  ariaLabel?: string;
  className?: string;
  style?: CSSProperties;
  /** Rendered at the right end of the legend row (for example "of 251 GiB"). */
  legendExtra?: ReactNode;
}

/**
 * One horizontal segmented bar (power breakdown, RAM by model, VRAM by resident). Segment widths transition
 * smoothly; segments keep their identity by `id` so colours never jump.
 */
export function StackedBar({
  segments,
  total,
  height = 14,
  format = (v) => formatNumber(v),
  legend = true,
  labels = false,
  minShare = 0.006,
  ariaLabel,
  className,
  style,
  legendExtra,
}: StackedBarProps) {
  const { tip, show, hide, containerRef } = useHoverTip<string>();
  const sum = segments.reduce((a, s) => a + Math.max(0, s.value), 0);
  const tot = Math.max(total ?? sum, sum, 1e-9);
  const withColor = useMemo(
    () => {
      let slot = 0;
      return segments.map((s) => ({
        ...s,
        color: s.color ?? (s.variant === 'empty' ? 'var(--mp-ink-4)' : seriesColor(slot++)),
      }));
    },
    [segments],
  );
  const rest = tot - sum;
  const hovered = withColor.find((s) => s.id === tip?.data);
  const items: LegendItem[] = withColor.map((s) => ({
    id: s.id,
    label: s.label,
    color: s.color,
    value: format(s.value),
    variant: s.variant === 'empty' ? 'soft' : s.variant === 'hatch' ? 'hatch' : s.variant === 'soft' ? 'soft' : 'solid',
  }));
  return (
    <div className={cx('mp-ch-root mp-ch-sbar', className)} style={style} ref={containerRef}>
      <div
        className="mp-ch-sbar-track"
        style={{ height }}
        role="img"
        aria-label={(ariaLabel ? `${ariaLabel}: ` : '') + withColor.map((s) => `${s.label} ${format(s.value)}`).join(', ')}
        onMouseLeave={hide}
      >
        {withColor.map((s) => {
          const share = s.value > 0 ? Math.max(s.value / tot, minShare) : 0;
          return (
            <span
              key={s.id}
              className={cx('mp-ch-sbar-seg', `mp-ch-sbar-seg--${s.variant ?? 'solid'}`, tip && tip.data !== s.id && 'is-dim')}
              style={{ flexGrow: share * 1000, '--mp-ch-c': s.color } as CSSProperties}
              onMouseMove={(e) => show(e, s.id)}
            >
              {labels && share > 0.12 && <span className="mp-ch-sbar-label">{s.label}</span>}
            </span>
          );
        })}
        {rest > tot * 0.001 && <span className="mp-ch-sbar-rest" style={{ flexGrow: (rest / tot) * 1000 }} />}
      </div>
      {legend && (
        <div className="mp-ch-sbar-legend">
          <ChartLegend items={items} compact />
          {legendExtra != null && <span className="mp-ch-sbar-extra">{legendExtra}</span>}
        </div>
      )}
      <ChartTooltip
        x={tip?.x ?? 0}
        y={(tip?.y ?? 0) + 4}
        visible={!!hovered}
        containerWidth={tip?.width}
        title={hovered?.label}
        rows={
          hovered
            ? [
                { label: 'Value', value: format(hovered.value), color: hovered.color },
                { label: 'Share', value: `${((hovered.value / tot) * 100).toFixed(1)}%` },
                ...(hovered.detail ? [{ label: '', value: hovered.detail }] : []),
              ]
            : undefined
        }
      />
    </div>
  );
}

/* -------------------------------------------------------------- HeatStrip */

export interface HeatStripRow {
  id: string;
  label: string;
  values: ArrayLike<number>;
}

export interface HeatStripProps {
  rows: HeatStripRow[];
  /** Optional label per column (for the tooltip), for example a clock time. */
  columnLabels?: readonly string[];
  /** Use only the last `columns` samples of each row. */
  columns?: number;
  version?: number;
  min?: number;
  max?: number;
  format?: (v: number) => string;
  cellHeight?: number;
  /** Show the low → high scale. */
  legend?: boolean;
  ariaLabel?: string;
  className?: string;
  style?: CSSProperties;
}

/** Colour for a 0..1 intensity on the sequential ramp (one hue, light → dark, gold at the top). */
export function heatColor(t: number): string {
  const x = clamp(t, 0, 1) * 4;
  const i = Math.min(3, Math.floor(x));
  const f = Math.round((x - i) * 100);
  if (f <= 0) return `var(--mp-heat-${i})`;
  if (f >= 100) return `var(--mp-heat-${i + 1})`;
  return `color-mix(in oklab, var(--mp-heat-${i}), var(--mp-heat-${i + 1}) ${f}%)`;
}

/** Heat strip: one row per entity, cells over time on the sequential ramp. */
export function HeatStrip({
  rows,
  columnLabels,
  columns = 60,
  version,
  min = 0,
  max = 100,
  format = (v) => formatNumber(v),
  cellHeight = 16,
  legend = true,
  ariaLabel,
  className,
  style,
}: HeatStripProps) {
  const { tip, show, hide, containerRef } = useHoverTip<{ row: number; col: number; value: number }>();
  const grid = useMemo(
    () =>
      rows.map((r) => {
        const n = r.values.length;
        const start = Math.max(0, n - columns);
        const cells: number[] = [];
        for (let i = start; i < n; i++) cells.push(r.values[i] as number);
        return { ...r, cells, start };
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, columns, version],
  );
  const d = tip?.data;
  const hr = d ? grid[d.row] : undefined;
  return (
    <div className={cx('mp-ch-root mp-ch-heat', className)} style={style} ref={containerRef}>
      <div className="mp-ch-heat-grid" role="img" aria-label={ariaLabel ?? 'Heat strip'} onMouseLeave={hide}>
        {grid.map((r, ri) => (
          <div className="mp-ch-heat-row" key={r.id}>
            <span className="mp-ch-heat-label">{r.label}</span>
            <div className="mp-ch-heat-cells" style={{ height: cellHeight }}>
              {r.cells.map((v, ci) => (
                <span
                  key={ci}
                  className="mp-ch-heat-cell"
                  style={{ background: Number.isFinite(v) ? heatColor((v - min) / (max - min || 1)) : 'transparent' }}
                  onMouseMove={(e) => show(e, { row: ri, col: ci, value: v })}
                />
              ))}
            </div>
          </div>
        ))}
      </div>
      {legend && (
        <div className="mp-ch-heat-scale" aria-hidden>
          <span>{format(min)}</span>
          <span className="mp-ch-heat-ramp" />
          <span>{format(max)}</span>
        </div>
      )}
      <ChartTooltip
        x={tip?.x ?? 0}
        y={tip?.y ?? 0}
        visible={!!d}
        containerWidth={tip?.width}
        title={d && hr ? (columnLabels?.[hr.start + d.col] ?? hr.label) : undefined}
        rows={d && hr ? [{ label: hr.label, value: format(d.value), color: heatColor((d.value - min) / (max - min || 1)) }] : undefined}
      />
      <SrOnly>
        {grid.map((r) => {
          const lastV = r.cells[r.cells.length - 1];
          return <span key={r.id}>{`${r.label}: latest ${lastV != null ? format(lastV) : 'no data'}. `}</span>;
        })}
      </SrOnly>
    </div>
  );
}
