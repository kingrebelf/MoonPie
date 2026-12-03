import './charts.css';
import { type CSSProperties, type ReactNode } from 'react';
import { Fan, Thermometer, TriangleAlert, Zap } from 'lucide-react';
import { formatMb, mbToGb } from '../lib/format';
import { RadialGauge } from './Gauges';
import { clamp } from './math';
import { ChartTooltip, cx, useHoverTip } from './shared';
import { Sparkline } from './Sparkline';
import { createColorMap } from './theme';

export type GpuRole = 'home' | 'borrowed' | 'switching' | 'draining' | 'idle';

export interface GpuResidentSeg {
  /** Model id (drives the colour through `colorFor`). */
  id: string;
  label: string;
  vram_mb: number;
  /** Model kind label shown in the tooltip (LLM, image, …). */
  kind?: string;
  /** `foreign`: memory held by software that is not Moon-Pie's (drawn neutral and hatched, never in a model colour). */
  state?: 'ready' | 'loading' | 'busy' | 'draining' | 'external' | 'foreign';
  /** Extra tooltip line, for example the process names behind a `foreign` segment. */
  note?: string;
}

export interface GpuCardData {
  index: number;
  name: string;
  role: GpuRole;
  /** Short text for the role chip, for example "Home · LLM" or "Helping LLM". Defaults from `role`. */
  roleLabel?: string;
  /** 0..100; null when the driver did not report it (shown as a dash). */
  util: number | null;
  vramUsedMb: number | null;
  vramTotalMb: number | null;
  residents: GpuResidentSeg[];
  tempC?: number | null;
  powerW?: number | null;
  powerLimitW?: number | null;
  fanPct?: number | null;
  throttled?: boolean;
  throttleReason?: string;
  /** What the card is doing right now, for example "qwen3.8-27b · 3 of 4 slots". */
  job?: ReactNode;
  history?: { util?: ArrayLike<number>; temp?: ArrayLike<number>; power?: ArrayLike<number>; fan?: ArrayLike<number> };
  /** Redraw key for histories mutated in place. */
  version?: number;
}

export interface GpuCardProps {
  data: GpuCardData;
  /** Colour for a resident model id. Must be stable per model across every chart on the page. */
  colorFor?: (modelId: string) => string;
  /** Temperatures at or above these flag the temperature meter. */
  tempWarnC?: number;
  tempDangerC?: number;
  /** Extra controls in the header (drain button, menu). */
  actions?: ReactNode;
  onClick?: () => void;
  className?: string;
  style?: CSSProperties;
}

const ROLE_TEXT: Record<GpuRole, string> = {
  home: 'Home',
  borrowed: 'Borrowed',
  switching: 'Switching',
  draining: 'Draining',
  idle: 'Idle',
};

const fallbackColors = createColorMap();

/** Per-GPU card: utilisation, VRAM segmented by resident model, temperature, power, fan, throttle warning. */
export function GpuCard({
  data,
  colorFor = fallbackColors,
  tempWarnC = 78,
  tempDangerC = 86,
  actions,
  onClick,
  className,
  style,
}: GpuCardProps) {
  const { tip, show, hide, containerRef } = useHoverTip<string>();
  const util = data.util == null ? null : clamp(data.util, 0, 100);
  const resident = data.residents.reduce((a, r) => a + Math.max(0, r.vram_mb), 0);
  const usedMb = data.vramUsedMb ?? resident;
  const total = Math.max(1, data.vramTotalMb ?? Math.max(usedMb, resident));
  const other = Math.max(0, usedMb - resident);
  const free = Math.max(0, total - Math.max(usedMb, resident));
  const neutral = (r: GpuResidentSeg): boolean => r.state === 'external' || r.state === 'foreign';
  const tempLevel =
    data.tempC != null && data.tempC >= tempDangerC ? 'danger' : data.tempC != null && data.tempC >= tempWarnC ? 'warn' : 'normal';
  const powerRatio = data.powerW != null && data.powerLimitW ? clamp(data.powerW / data.powerLimitW, 0, 1) : null;
  const hovered = data.residents.find((r) => r.id === tip?.data);
  const v = data.version;

  return (
    <article
      ref={containerRef}
      className={cx('mp-ch-root mp-ch-gpu', `is-${data.role}`, data.throttled && 'is-throttled', onClick && 'is-clickable', className)}
      style={{ '--mp-ch-util': ((util ?? 0) / 100).toFixed(3), ...style } as CSSProperties}
      aria-label={`GPU ${data.index}, ${data.name}, ${util == null ? 'utilisation unknown' : `${Math.round(util)}% utilisation`}, ${data.vramUsedMb == null ? 'VRAM use unknown' : `${formatMb(data.vramUsedMb)} of ${formatMb(total)} VRAM used`}`}
      onClick={onClick}
    >
      <span className="mp-ch-gpu-glow" aria-hidden />
      <header className="mp-ch-gpu-head">
        <span className="mp-ch-gpu-index" aria-hidden>
          {data.index}
        </span>
        <div className="mp-ch-gpu-names">
          <span className="mp-ch-gpu-title">GPU {data.index}</span>
          <span className="mp-ch-gpu-name" title={data.name}>
            {data.name}
          </span>
        </div>
        <span className={cx('mp-ch-chip', `mp-ch-chip--${data.role}`)}>
          <span className="mp-ch-chip-dot" aria-hidden />
          {data.roleLabel ?? ROLE_TEXT[data.role]}
        </span>
        {actions}
      </header>

      <div className="mp-ch-gpu-main">
        <RadialGauge value={util} size={84} thickness={8} unit="%" label="util" color="var(--mp-accent)" ariaLabel={`GPU ${data.index} utilisation`} />
        <div className="mp-ch-gpu-trend">
          {data.throttled && (
            <div className="mp-ch-gpu-alert" role="status">
              <TriangleAlert size={12} aria-hidden />
              <span>Throttling{data.throttleReason ? ` · ${data.throttleReason}` : ''}</span>
            </div>
          )}
          <Sparkline data={data.history?.util ?? []} version={v} min={0} max={100} height={44} color="var(--mp-accent)" />
          <div className="mp-ch-gpu-job" title={typeof data.job === 'string' ? data.job : undefined}>
            {data.job ?? <span className="mp-ch-muted">No job running</span>}
          </div>
        </div>
      </div>

      <div className="mp-ch-gpu-vram">
        <div className="mp-ch-gpu-row">
          <span className="mp-ch-gpu-k">VRAM</span>
          <span className="mp-ch-gpu-v">
            <b>{data.vramUsedMb == null ? '—' : mbToGb(data.vramUsedMb)}</b> / {data.vramTotalMb == null ? '—' : mbToGb(total, 0)} GiB
          </span>
        </div>
        <div className="mp-ch-vram" onMouseLeave={hide} role="img" aria-label={
          data.residents.length
            ? 'VRAM by model: ' + data.residents.map((r) => `${r.label} ${formatMb(r.vram_mb)}`).join(', ') + `, free ${formatMb(free)}`
            : `VRAM free ${formatMb(free)}`
        }>
          {data.residents.map((r) => {
            const share = r.vram_mb / total;
            return (
              <span
                key={r.id}
                className={cx('mp-ch-vram-seg', r.state && `is-${r.state}`, r.state === 'foreign' && 'is-other', tip && tip.data !== r.id && 'is-dim')}
                style={{ flexGrow: Math.max(share, 0.012) * 1000, '--mp-ch-c': neutral(r) ? 'var(--mp-series-other)' : colorFor(r.id) } as CSSProperties}
                onMouseMove={(e) => show(e, r.id)}
              >
                {share > 0.2 && <span className="mp-ch-vram-label">{r.label}</span>}
              </span>
            );
          })}
          {other > total * 0.01 && <span className="mp-ch-vram-seg is-other" style={{ flexGrow: (other / total) * 1000 }} title={`Other processes · ${formatMb(other)}`} />}
          {free > total * 0.004 && <span className="mp-ch-vram-free" style={{ flexGrow: (free / total) * 1000 }} />}
        </div>
        <ul className="mp-ch-gpu-residents">
          {data.residents.map((r) => (
            <li key={r.id}>
              <span className="mp-ch-swatch" style={{ '--mp-ch-c': neutral(r) ? 'var(--mp-series-other)' : colorFor(r.id) } as CSSProperties} aria-hidden />
              <span className="mp-ch-gpu-res-label" title={r.note}>{r.label}</span>
              <span className="mp-ch-gpu-res-val">{mbToGb(r.vram_mb)} G</span>
            </li>
          ))}
          {data.residents.length === 0 && <li className="mp-ch-muted">Nothing loaded</li>}
        </ul>
      </div>

      <div className="mp-ch-gpu-meters">
        <Meter
          icon={<Thermometer size={13} aria-hidden />}
          label="Temp"
          value={data.tempC != null ? `${Math.round(data.tempC)}°` : '–'}
          ratio={data.tempC != null ? clamp((data.tempC - 25) / 70, 0, 1) : null}
          level={tempLevel}
          spark={data.history?.temp}
          version={v}
        />
        <Meter
          icon={<Zap size={13} aria-hidden />}
          label="Power"
          value={data.powerW != null ? `${Math.round(data.powerW)}` : '–'}
          suffix={data.powerLimitW ? `/${Math.round(data.powerLimitW)} W` : 'W'}
          ratio={powerRatio}
          level={powerRatio != null && powerRatio >= 0.97 ? 'warn' : 'normal'}
          spark={data.history?.power}
          version={v}
        />
        <Meter
          icon={<Fan size={13} aria-hidden className={cx('mp-ch-fan', (data.fanPct ?? 0) > 5 && 'is-spinning')} style={{ '--mp-ch-fan': `${(2.2 - clamp((data.fanPct ?? 0) / 100, 0, 1) * 1.8).toFixed(2)}s` } as CSSProperties} />}
          label="Fan"
          value={data.fanPct != null ? `${Math.round(data.fanPct)}` : '–'}
          suffix="%"
          ratio={data.fanPct != null ? clamp(data.fanPct / 100, 0, 1) : null}
          level="normal"
          spark={data.history?.fan}
          version={v}
        />
      </div>

      <ChartTooltip
        x={tip?.x ?? 0}
        y={tip?.y ?? 0}
        visible={!!hovered}
        containerWidth={tip?.width}
        title={hovered?.label}
        rows={
          hovered
            ? [
                { label: 'VRAM', value: formatMb(hovered.vram_mb), color: neutral(hovered) ? 'var(--mp-series-other)' : colorFor(hovered.id) },
                { label: 'Share', value: `${((hovered.vram_mb / total) * 100).toFixed(0)}%` },
                ...(hovered.kind ? [{ label: 'Kind', value: hovered.kind }] : []),
                ...(hovered.state ? [{ label: 'State', value: hovered.state === 'foreign' ? 'not Moon-Pie' : hovered.state }] : []),
                ...(hovered.note ? [{ label: 'Held by', value: hovered.note }] : []),
              ]
            : undefined
        }
      />
    </article>
  );
}

function Meter({
  icon,
  label,
  value,
  suffix,
  ratio,
  level,
  spark,
  version,
}: {
  icon: ReactNode;
  label: string;
  value: string;
  suffix?: string;
  ratio: number | null;
  level: 'normal' | 'warn' | 'danger';
  spark?: ArrayLike<number>;
  version?: number;
}) {
  const color = level === 'danger' ? 'var(--mp-danger)' : level === 'warn' ? 'var(--mp-warn)' : 'var(--mp-ink-3)';
  return (
    <div className={cx('mp-ch-meter', `is-${level}`)} style={{ '--mp-ch-c': color } as CSSProperties}>
      <div className="mp-ch-meter-top">
        <span className="mp-ch-meter-icon">{icon}</span>
        <span className="mp-ch-meter-label">{label}</span>
        {level !== 'normal' && <TriangleAlert size={11} className="mp-ch-meter-warn" aria-label={level === 'danger' ? 'critical' : 'warning'} />}
      </div>
      <div className="mp-ch-meter-val">
        <b>{value}</b>
        {suffix && <span>{suffix}</span>}
      </div>
      {spark && spark.length > 1 ? (
        <Sparkline data={spark} version={version} height={18} color={color} area={false} dot={false} strokeWidth={1.4} />
      ) : (
        <span className="mp-ch-meter-bar" aria-hidden>
          <span style={{ transform: `scaleX(${ratio ?? 0})` }} />
        </span>
      )}
    </div>
  );
}
