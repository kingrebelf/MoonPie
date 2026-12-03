import './charts.css';
import { useMemo, useRef, type CSSProperties } from 'react';
import { formatClock, formatDuration, formatTimeTick } from '../lib/format';
import { clamp, timeTicks } from './math';
import { ChartLegend, ChartTooltip, SrOnly, cx, useHoverTip, type LegendItem } from './shared';
import { createColorMap, useSize } from './theme';

export interface SwapSpan {
  /** GPU index the model occupied. */
  gpu: number;
  modelId: string;
  label: string;
  /** Epoch ms when the load began. */
  from: number;
  /** Epoch ms when the model left the GPU; null while it still holds it. */
  to: number | null;
  /** Time spent loading at the start of the span (drawn hatched). */
  loadMs?: number;
  /** Time spent unloading at the end of the span (drawn hatched). */
  unloadMs?: number;
  /** Why the swap happened ("queue pressure", "home model needed the card", …). */
  cause?: string;
  /** The replica was on a borrowed card. */
  borrowed?: boolean;
}

export interface SwapTimelineProps {
  gpus: { index: number; label?: string }[];
  spans: SwapSpan[];
  /** Visible range (epoch ms). `to` is also where the "now" marker sits when `live`. */
  from: number;
  to: number;
  /** Draw the moving "now" marker at `to`. */
  live?: boolean;
  colorFor?: (modelId: string) => string;
  rowHeight?: number;
  legend?: boolean;
  ariaLabel?: string;
  className?: string;
  style?: CSSProperties;
}

const fallbackColors = createColorMap();

/** GPU-swap Gantt: one row per GPU, bars show which model held the card, hatched ends show load / unload time. */
export function SwapTimeline({
  gpus,
  spans,
  from,
  to,
  live = true,
  colorFor = fallbackColors,
  rowHeight = 26,
  legend = true,
  ariaLabel,
  className,
  style,
}: SwapTimelineProps) {
  const { tip, show, hide, containerRef } = useHoverTip<SwapSpan>();
  const range = Math.max(1, to - from);
  const pct = (t: number) => clamp(((t - from) / range) * 100, 0, 100);
  const rowsRef = useRef<HTMLDivElement | null>(null);
  const { width } = useSize(rowsRef);
  const tickCount = clamp(Math.floor((width - 56) / 120), 2, 8);
  const { ticks, step } = useMemo(
    () => timeTicks(from, to, tickCount, new Date(to).getTimezoneOffset()),
    [from, to, tickCount],
  );
  const models = useMemo(() => {
    const seen = new Map<string, string>();
    for (const s of spans) if (!seen.has(s.modelId)) seen.set(s.modelId, s.label);
    return [...seen];
  }, [spans]);
  const items: LegendItem[] = [
    ...models.map(([id, label]) => ({ id, label, color: colorFor(id) })),
    { id: '__load', label: 'Loading / unloading', color: 'var(--mp-ink-3)', variant: 'hatch' as const },
  ];
  const h = tip?.data;
  return (
    <div className={cx('mp-ch-root mp-ch-swap', className)} style={style} ref={containerRef}>
      <div ref={rowsRef} className="mp-ch-swap-rows" role="img" aria-label={ariaLabel ?? 'Which model held each GPU over time'} onMouseLeave={hide}>
        {gpus.map((g) => (
          <div className="mp-ch-swap-row" key={g.index} style={{ height: rowHeight }}>
            <span className="mp-ch-swap-gpu">{g.label ?? `GPU ${g.index}`}</span>
            <div className="mp-ch-swap-track">
              {spans
                .filter((s) => s.gpu === g.index && (s.to ?? to) > from && s.from < to)
                .map((s, i) => {
                  const end = s.to ?? to;
                  const left = pct(s.from);
                  const width = Math.max(0.25, pct(end) - left);
                  const dur = Math.max(1, end - s.from);
                  const loadPct = s.loadMs ? clamp((s.loadMs / dur) * 100, 0, 100) : 0;
                  const unloadPct = s.unloadMs && s.to != null ? clamp((s.unloadMs / dur) * 100, 0, 100 - loadPct) : 0;
                  return (
                    <span
                      key={`${s.modelId}:${s.from}:${i}`}
                      className={cx('mp-ch-swap-bar', s.to == null && 'is-open', s.borrowed && 'is-borrowed', h && h !== s && 'is-dim')}
                      style={{ left: `${left}%`, width: `${width}%`, '--mp-ch-c': colorFor(s.modelId) } as CSSProperties}
                      onMouseMove={(e) => show(e, s)}
                    >
                      {loadPct > 0 && <span className="mp-ch-swap-phase" style={{ width: `${loadPct}%` }} />}
                      {width > 9 && <span className="mp-ch-swap-label">{s.label}</span>}
                      {unloadPct > 0 && <span className="mp-ch-swap-phase is-end" style={{ width: `${unloadPct}%` }} />}
                    </span>
                  );
                })}
            </div>
          </div>
        ))}
        <div className="mp-ch-swap-axis" aria-hidden>
          <span className="mp-ch-swap-gpu" />
          <div className="mp-ch-swap-track">
            {ticks.map((t) => {
              const p = pct(t);
              if (p < 4 || p > (width < 520 ? 84 : 93)) return null;
              return (
                <span key={t} className="mp-ch-swap-tick" style={{ left: `${p}%` }}>
                  {formatTimeTick(t, step)}
                </span>
              );
            })}
            {live && <span className="mp-ch-swap-nowlabel">now</span>}
          </div>
        </div>
        <div className="mp-ch-swap-overlay" aria-hidden>
          <span className="mp-ch-swap-gpu" />
          <div className="mp-ch-swap-track">
            {ticks.map((t) => {
              const p = pct(t);
              return p < 1 || p > 99 ? null : <span key={t} className="mp-ch-swap-gridline" style={{ left: `${p}%` }} />;
            })}
            {live && <span className="mp-ch-swap-now" />}
          </div>
        </div>
      </div>
      {legend && <ChartLegend items={items} compact />}
      <ChartTooltip
        x={tip?.x ?? 0}
        y={tip?.y ?? 0}
        visible={!!h}
        containerWidth={tip?.width}
        title={h ? `${h.label} · GPU ${h.gpu}` : undefined}
        rows={
          h
            ? [
                { label: 'From', value: formatClock(h.from), color: colorFor(h.modelId) },
                { label: 'To', value: h.to == null ? 'still loaded' : formatClock(h.to) },
                { label: 'Held for', value: formatDuration((h.to ?? to) - h.from) },
                ...(h.loadMs ? [{ label: 'Load', value: formatDuration(h.loadMs), color: 'var(--mp-ink-3)', variant: 'hatch' as const }] : []),
                ...(h.unloadMs && h.to != null ? [{ label: 'Unload', value: formatDuration(h.unloadMs), color: 'var(--mp-ink-3)', variant: 'hatch' as const }] : []),
                ...(h.borrowed ? [{ label: 'Card', value: 'borrowed' }] : []),
                ...(h.cause ? [{ label: 'Cause', value: h.cause }] : []),
              ]
            : undefined
        }
      />
      <SrOnly>
        <table>
          <caption>{ariaLabel ?? 'GPU swap timeline'}</caption>
          <tbody>
            {spans.slice(-24).map((s, i) => (
              <tr key={i}>
                <th scope="row">GPU {s.gpu}</th>
                <td>{s.label}</td>
                <td>{formatClock(s.from)}</td>
                <td>{s.to == null ? 'still loaded' : formatClock(s.to)}</td>
                <td>{s.cause ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </SrOnly>
    </div>
  );
}
