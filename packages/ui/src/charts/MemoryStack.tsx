import './charts.css';
import { type CSSProperties } from 'react';
import { formatMb } from '../lib/format';
import { ChartLegend, ChartTooltip, SrOnly, cx, useHoverTip, type LegendItem } from './shared';
import { createColorMap } from './theme';

export interface MemoryModelUse {
  id: string;
  label: string;
  /** Locked (pinned) pages, MiB. */
  pinned_mb: number;
  /** Other process memory (RSS minus pinned), MiB. */
  rss_mb: number;
  /** Page cache attributed to this model's weights, MiB. */
  cache_mb: number;
  /** Where it runs, for the tooltip ("GPU 0", "CPU"). */
  where?: string;
}

export interface MemoryStackProps {
  models: MemoryModelUse[];
  /** Memory used by everything that is not a model, MiB. */
  otherMb?: number;
  /** Page cache not attributed to a model, MiB. */
  pageCacheMb?: number;
  freeMb?: number;
  /** Installed RAM; defaults to the sum of the parts. */
  totalMb?: number;
  swapUsedMb?: number;
  colorFor?: (modelId: string) => string;
  legend?: boolean;
  ariaLabel?: string;
  className?: string;
  style?: CSSProperties;
}

type Hover =
  | { kind: 'model'; m: MemoryModelUse; layer?: 'pinned' | 'rss' | 'cache' }
  | { kind: 'other' | 'cache' | 'free'; mb: number };

const LAYERS = [
  { key: 'pinned', field: 'pinned_mb', label: 'Pinned', variant: 'solid' },
  { key: 'rss', field: 'rss_mb', label: 'Process', variant: 'soft' },
  { key: 'cache', field: 'cache_mb', label: 'Page cache', variant: 'hatch' },
] as const;

const fallbackColors = createColorMap();

/**
 * Host memory as a two-level icicle: the top row splits RAM by owner (each model, other processes, shared page
 * cache, free); under each model its memory splits into pinned / process / page cache, told apart by texture.
 */
export function MemoryStack({
  models,
  otherMb = 0,
  pageCacheMb = 0,
  freeMb = 0,
  totalMb,
  swapUsedMb,
  colorFor = fallbackColors,
  legend = true,
  ariaLabel,
  className,
  style,
}: MemoryStackProps) {
  const { tip, show, hide, containerRef } = useHoverTip<Hover>();
  const sizes = models.map((m) => Math.max(0, m.pinned_mb) + Math.max(0, m.rss_mb) + Math.max(0, m.cache_mb));
  const modelSum = sizes.reduce((a, b) => a + b, 0);
  const sum = modelSum + otherMb + pageCacheMb + freeMb;
  const total = Math.max(totalMb ?? sum, sum, 1);
  const grow = (mb: number) => Math.max(mb / total, mb > 0 ? 0.008 : 0) * 1000;
  const h = tip?.data;

  const items: LegendItem[] = [
    ...LAYERS.map((l) => ({ id: l.key, label: l.label, color: 'var(--mp-ink-2)', variant: l.variant })),
    { id: 'other', label: 'Other processes', color: 'var(--mp-series-other)', value: formatMb(otherMb) },
    { id: 'free', label: 'Free', color: 'var(--mp-ink-4)', variant: 'soft', value: formatMb(freeMb) },
  ];

  const label =
    (ariaLabel ?? 'Host memory by model') +
    ': ' +
    models.map((m, i) => `${m.label} ${formatMb(sizes[i] ?? 0)}`).join(', ') +
    `, other ${formatMb(otherMb)}, shared page cache ${formatMb(pageCacheMb)}, free ${formatMb(freeMb)} of ${formatMb(total)}`;

  return (
    <div className={cx('mp-ch-root mp-ch-mem', className)} style={style} ref={containerRef}>
      <div className="mp-ch-mem-icicle" role="img" aria-label={label} onMouseLeave={hide}>
        {models.map((m, i) => {
          const size = sizes[i] ?? 0;
          if (size <= 0) return null;
          const share = size / total;
          return (
            <div
              key={m.id}
              className={cx('mp-ch-mem-col', h && !(h.kind === 'model' && h.m.id === m.id) && 'is-dim')}
              style={{ flexGrow: grow(size), '--mp-ch-c': colorFor(m.id) } as CSSProperties}
            >
              <div className="mp-ch-mem-top" onMouseMove={(e) => show(e, { kind: 'model', m })}>
                {share > 0.07 && (
                  <>
                    <span className="mp-ch-mem-name">{m.label}</span>
                    {share > 0.12 && <span className="mp-ch-mem-size">{formatMb(size)}</span>}
                  </>
                )}
              </div>
              <div className="mp-ch-mem-layers">
                {LAYERS.map((l) => {
                  const v = Math.max(0, m[l.field]);
                  if (v <= 0) return null;
                  return (
                    <span
                      key={l.key}
                      className={`mp-ch-mem-layer mp-ch-mem-layer--${l.variant}`}
                      style={{ flexGrow: (v / size) * 1000 }}
                      onMouseMove={(e) => show(e, { kind: 'model', m, layer: l.key })}
                    />
                  );
                })}
              </div>
            </div>
          );
        })}
        {otherMb > 0 && (
          <div className={cx('mp-ch-mem-col is-other', h && h.kind !== 'other' && 'is-dim')} style={{ flexGrow: grow(otherMb) }} onMouseMove={(e) => show(e, { kind: 'other', mb: otherMb })}>
            <div className="mp-ch-mem-top">{otherMb / total > 0.07 && <span className="mp-ch-mem-name">Other</span>}</div>
            <div className="mp-ch-mem-layers"><span className="mp-ch-mem-layer mp-ch-mem-layer--soft" style={{ flexGrow: 1 }} /></div>
          </div>
        )}
        {pageCacheMb > 0 && (
          <div className={cx('mp-ch-mem-col is-cache', h && h.kind !== 'cache' && 'is-dim')} style={{ flexGrow: grow(pageCacheMb) }} onMouseMove={(e) => show(e, { kind: 'cache', mb: pageCacheMb })}>
            <div className="mp-ch-mem-top">{pageCacheMb / total > 0.09 && <span className="mp-ch-mem-name">Page cache</span>}</div>
            <div className="mp-ch-mem-layers"><span className="mp-ch-mem-layer mp-ch-mem-layer--hatch" style={{ flexGrow: 1 }} /></div>
          </div>
        )}
        {freeMb > 0 && (
          <div className={cx('mp-ch-mem-col is-free', h && h.kind !== 'free' && 'is-dim')} style={{ flexGrow: grow(freeMb) }} onMouseMove={(e) => show(e, { kind: 'free', mb: freeMb })}>
            <div className="mp-ch-mem-top">{freeMb / total > 0.06 && <span className="mp-ch-mem-name">Free</span>}</div>
            <div className="mp-ch-mem-layers" />
          </div>
        )}
      </div>
      {legend && (
        <div className="mp-ch-mem-legend">
          <ChartLegend items={items} compact />
          <span className="mp-ch-mem-total">
            {formatMb(total - freeMb)} used of {formatMb(total)}
            {swapUsedMb != null && swapUsedMb > 0 ? ` · swap ${formatMb(swapUsedMb)}` : ''}
          </span>
        </div>
      )}
      <ChartTooltip
        x={tip?.x ?? 0}
        y={tip?.y ?? 0}
        visible={!!h}
        containerWidth={tip?.width}
        title={h ? (h.kind === 'model' ? h.m.label : h.kind === 'other' ? 'Other processes' : h.kind === 'cache' ? 'Shared page cache' : 'Free') : undefined}
        rows={
          !h
            ? undefined
            : h.kind === 'model'
              ? [
                  ...LAYERS.map((l) => ({
                    label: l.label,
                    value: formatMb(h.m[l.field]),
                    color: colorFor(h.m.id),
                    variant: l.variant,
                    emphasis: h.layer === l.key,
                  })),
                  { label: 'Total', value: formatMb(h.m.pinned_mb + h.m.rss_mb + h.m.cache_mb) },
                  ...(h.m.where ? [{ label: 'Runs on', value: h.m.where }] : []),
                ]
              : [
                  { label: 'Size', value: formatMb(h.mb) },
                  { label: 'Share', value: `${((h.mb / total) * 100).toFixed(1)}%` },
                ]
        }
      />
      <SrOnly>
        <table>
          <caption>{ariaLabel ?? 'Host memory by model'}</caption>
          <thead>
            <tr><th>Model</th><th>Pinned</th><th>Process</th><th>Page cache</th></tr>
          </thead>
          <tbody>
            {models.map((m) => (
              <tr key={m.id}>
                <th scope="row">{m.label}</th>
                <td>{formatMb(m.pinned_mb)}</td>
                <td>{formatMb(m.rss_mb)}</td>
                <td>{formatMb(m.cache_mb)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </SrOnly>
    </div>
  );
}
