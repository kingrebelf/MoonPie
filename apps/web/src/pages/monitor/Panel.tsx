import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import clsx from 'clsx';
import { Maximize2 } from 'lucide-react';
import { DataTable, Dialog, EmptyState, IconButton, IconTile, OfflineSatellite, Skeleton, type ToneValue } from '@moonpie/ui';
import { TimeSeries, type TimeSeriesProps } from '@moonpie/ui/charts';
import { LIVE_WINDOW_MS, LiveContext, hasReadings, retrySeries, unitFormat, useMetric, useRange, type MetricData } from './store';

/**
 * A grid cell that knows whether it is on screen. Panels inside read live data only while it is (or nearly is) visible,
 * so a one-second sample re-renders the handful of panels in view instead of the whole board.
 */
export function Live({ span, block, className, children }: { span?: PanelProps['span']; block?: boolean; className?: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    // Every panel stays live for its first few samples, so charts below the fold settle (fonts, backfill) before they freeze.
    const born = performance.now();
    let timer = 0;
    const io = new IntersectionObserver(
      (entries) => {
        const on = entries[entries.length - 1]?.isIntersecting ?? true;
        window.clearTimeout(timer);
        const wait = on ? 0 : Math.max(0, WARM_MS - (performance.now() - born));
        if (wait > 0) timer = window.setTimeout(() => setVisible(false), wait);
        else setVisible(on);
      },
      { rootMargin: '80px 0px' },
    );
    io.observe(el);
    return () => {
      window.clearTimeout(timer);
      io.disconnect();
    };
  }, []);
  return (
    <div ref={ref} className={clsx('mon-cell', block && 'mon-cell--block', span && `mon-span-${span}`, className)} data-offscreen={visible ? undefined : ''}>
      <LiveContext.Provider value={visible}>{children}</LiveContext.Provider>
    </div>
  );
}

const WARM_MS = 3000;

export interface PanelProps {
  id?: string;
  icon?: ReactNode;
  title: string;
  subtitle?: ReactNode;
  /** Headline value at the right of the header. */
  value?: ReactNode;
  actions?: ReactNode;
  /** Grid columns out of 12 on desktop. */
  span?: 3 | 4 | 5 | 6 | 7 | 8 | 12;
  /** Accent wash behind the header. */
  tone?: 'violet' | 'gold' | 'ok' | 'info' | 'rose';
  /** Colour of the icon tile (a visual kit tone). Default: the panel's `tone`, else violet. */
  iconTone?: ToneValue;
  expandable?: boolean;
  className?: string;
  /** Reveal order. */
  order?: number;
  /** Content, or a function of `expanded` so charts can grow in the full-screen view. */
  children: ReactNode | ((expanded: boolean) => ReactNode);
}

const slug = (title: string): string => title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** Glass panel with a consistent header and an expand-to-full-screen view. Press `f` while a panel has focus to expand it. */
export function Panel({ id, icon, iconTone, title, subtitle, value, actions, span = 6, tone, expandable = true, className, order = 0, children }: PanelProps) {
  const [open, setOpen] = useState(false);
  const render = (expanded: boolean): ReactNode => (typeof children === 'function' ? children(expanded) : children);
  return (
    <section
      id={id}
      className={clsx('mon-panel', 'mp-card', `mon-span-${span}`, tone && `mon-panel--${tone}`, className)}
      style={{ '--mon-i': order } as CSSProperties}
      tabIndex={0}
      data-panel={id ?? slug(title)}
      data-testid={`monitor-panel-${id ?? slug(title)}`}
      aria-label={title}
    >
      <header className="mon-panel__head">
        {icon && <IconTile icon={icon} tone={iconTone ?? tone ?? 'violet'} size="md" className="mon-panel__icon" />}
        <div className="mon-panel__titles">
          <h3 className="mon-panel__title">{title}</h3>
          {subtitle && <p className="mon-panel__sub">{subtitle}</p>}
        </div>
        {value != null && <div className="mon-panel__value mp-num">{value}</div>}
        {(actions || expandable) && (
          <div className="mon-panel__actions">
            {actions}
            {expandable && (
              <IconButton label={`Expand ${title}`} size="sm" data-expand onClick={() => setOpen(true)} className="mon-panel__expand">
                <Maximize2 size={14} />
              </IconButton>
            )}
          </div>
        )}
      </header>
      <div className="mon-panel__body">{render(false)}</div>
      {expandable && (
        <Dialog open={open} onClose={() => setOpen(false)} full title={title} description={subtitle} className="mon-dialog">
          {open && <div className="mon-expanded" data-testid="monitor-expanded">{render(true)}</div>}
        </Dialog>
      )}
    </section>
  );
}

/** Loading and failed states for panels that read a polled endpoint. */
export function PanelState({ loading, error, rows = 4, what }: { loading?: boolean; error?: Error | null; rows?: number; what: string }) {
  if (error && !loading) {
    return (
      <EmptyState
        compact
        illustration={<OfflineSatellite />}
        artWidth={150}
        title={`No ${what} right now`}
        description={error.message && error.message !== 'x' ? `${error.message} This fills in again as soon as the server answers.` : 'The server did not answer. This fills in again as soon as the connection is back.'}
      />
    );
  }
  return (
    <div className="mon-skel" aria-busy="true" aria-label={`Loading ${what}`}>
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} height={i === 0 ? 22 : 14} width={`${92 - ((i * 17) % 40)}%`} />
      ))}
    </div>
  );
}

/** A quiet one-line state inside a panel: nothing to show, on purpose (a sensor this machine lacks, a feature that is off). */
export function Quiet({ icon, tone = 'neutral', title, children }: { icon?: ReactNode; tone?: ToneValue; title: string; children?: ReactNode }) {
  return (
    <div className="mon-quiet">
      {icon && <IconTile icon={icon} tone={tone} size="md" className="mon-quiet__icon" />}
      <div>
        <div className="mon-quiet__t">{title}</div>
        {children && <div className="mon-quiet__d">{children}</div>}
      </div>
    </div>
  );
}

export interface MetricChartProps extends Omit<TimeSeriesProps, 'series' | 'times' | 'version' | 'live' | 'from' | 'to' | 'brush' | 'onBrush' | 'selection' | 'length'> {
  /** Catalogue metric names (`gpu.temp_c`, or several). The chart subscribes to its own data, so its panel does not re-render per frame. */
  metrics?: string | readonly string[];
  /** Data fetched by the caller instead (when the panel needs the same series for something else). */
  data?: MetricData;
  /** Which lines to draw, in order, with colours. Omit to draw every line of the metrics. */
  pick?: readonly { key: string; label?: string; color?: string }[];
  /** Colour for lines not listed in `pick`. */
  colorOf?: (key: string, index: number) => string | undefined;
  /** What to say when the metric exists but has no reading (for example "No wall-power meter on this machine"). */
  emptyHint?: string;
}

function ChartNote({ height, title, hint, action }: { height: number; title: string; hint?: ReactNode; action?: ReactNode }) {
  return (
    <div className="mon-chart-empty" style={{ height }} role="note">
      <div className="mon-chart-empty__in">
        <span className="mon-chart-empty__t">{title}</span>
        {hint && <span className="mon-chart-empty__h">{hint}</span>}
        {action}
      </div>
    </div>
  );
}

function MetricChartView({ data, pick, colorOf, height = 160, emptyHint, yFormat, ...rest }: Omit<MetricChartProps, 'metrics' | 'data'> & { data: MetricData }) {
  const { setZoom, zoom } = useRange();
  const fmt = useMemo(() => yFormat ?? unitFormat(data.unit), [yFormat, data.unit]);
  if (data.missing.length > 0 && data.lines.length === 0) {
    return <ChartNote height={height} title="Not available on this server" hint={<>It does not record <code>{data.missing.join(', ')}</code>.</>} />;
  }
  if (data.failed) {
    return <ChartNote height={height} title="Could not load this range" hint="The server did not answer." action={<button type="button" className="mon-chart-empty__btn" onClick={retrySeries}>Try again</button>} />;
  }
  if (data.loading) return <Skeleton height={height} radius={12} />;
  const lines = pick
    ? pick.flatMap((p) => {
        const l = data.lines.find((x) => x.key === p.key);
        return l && hasReadings(l.data) ? [{ id: l.key, label: p.label ?? l.label, color: p.color, data: l.data }] : [];
      })
    : data.lines.flatMap((l, i) => (hasReadings(l.data) ? [{ id: l.key, label: l.label, color: colorOf?.(l.key, i), data: l.data }] : []));
  if (lines.length === 0) {
    return <ChartNote height={height} title={data.live ? 'No readings yet' : 'No readings in this range'} hint={emptyHint ?? (data.live ? 'Samples appear here as they arrive.' : 'Nothing was recorded for this time.')} />;
  }
  return (
    <TimeSeries
      {...rest}
      yFormat={fmt}
      height={height}
      series={lines}
      times={data.times}
      length={data.times.length}
      version={data.version}
      live={data.live}
      windowMs={LIVE_WINDOW_MS}
      from={data.live ? undefined : data.from}
      to={data.live ? undefined : data.to}
      brush={!data.live}
      onBrush={data.live ? undefined : setZoom}
      selection={null}
      smooth={false}
      key={data.live ? 'live' : `r${zoom ? 1 : 0}`}
    />
  );
}

function MetricChartOwn({ metrics, ...rest }: Omit<MetricChartProps, 'data'> & { metrics: string | readonly string[] }) {
  const data = useMetric(metrics);
  return <MetricChartView data={data} {...rest} />;
}

/**
 * A TimeSeries bound to the page range: scrolls live, or shows the stored range with brush-to-zoom. Titles and units
 * come from the server's catalogue; a metric the catalogue lacks shows "not available on this server", and a metric
 * without readings (a missing sensor) says so instead of drawing a flat zero line.
 */
export const MetricChart = memo(
  function MetricChart({ metrics, data, ...rest }: MetricChartProps) {
    if (data) return <MetricChartView data={data} {...rest} />;
    return <MetricChartOwn metrics={metrics ?? []} {...rest} />;
  },
  // `metrics` is usually written inline (`['a', 'b']`): compare it by content so the panel around the chart can
  // re-render every frame without re-rendering the chart, which follows its own data.
  (a, b) => {
    const ka = Object.keys(a) as (keyof MetricChartProps)[];
    if (ka.length !== Object.keys(b).length) return false;
    for (const k of ka) {
      if (k === 'metrics') {
        if (String(a.metrics) !== String(b.metrics)) return false;
      } else if (!Object.is(a[k], b[k])) return false;
    }
    return true;
  },
);

/** Label over value, used in the dense stat rows. */
export function Kv({ label, children, hint }: { label: ReactNode; children: ReactNode; hint?: ReactNode }) {
  return (
    <div className="mon-kv">
      <span className="mon-kv__k">{label}</span>
      <span className="mon-kv__v mp-num">{children}</span>
      {hint && <span className="mon-kv__h">{hint}</span>}
    </div>
  );
}

/**
 * `DataTable` that re-renders only when what it shows changes. Panels re-render often (a poll starting and ending,
 * a live value in their header); a table of forty requests should not. `rowKey` is compared as "the same function
 * written again" (it is pure), `initialSort` by value; `columns` and `rows` must be stable (useMemo, `useStable`).
 */
export const Table = memo(DataTable, (a, b) => {
  const ka = Object.keys(a) as (keyof typeof a)[];
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) {
    if (k === 'rowKey') continue;
    if (k === 'initialSort') {
      if (a.initialSort?.id !== b.initialSort?.id || a.initialSort?.dir !== b.initialSort?.dir) return false;
    } else if (!Object.is(a[k], b[k])) return false;
  }
  return true;
}) as typeof DataTable;
