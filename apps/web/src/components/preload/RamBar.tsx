/**
 * Where the host RAM goes, as one stacked bar (`PreloadRam`): processes, KV caches, pinned copies, model page cache,
 * other cache, other used and free, with markers for what preloading keeps free (floor, pool reserve, headroom).
 * Used by Settings → Memory, its plan dialog, and the Monitor's "Model memory" panel.
 */
import clsx from 'clsx';
import type { PreloadRam } from '@moonpie/shared';
import { gb, ramMarkers, ramSegments } from './logic';
import './preload.css';

export function RamBar({ ram, compact, legend = true, label = 'Host RAM', className, testId }: { ram: PreloadRam; compact?: boolean; legend?: boolean; label?: string; className?: string; testId?: string }) {
  const segs = ramSegments(ram);
  const markers = ramMarkers(ram);
  const used = segs.filter((s) => !s.empty).reduce((a, s) => a + s.mb, 0);
  return (
    <div className={clsx('pl-ram', compact && 'pl-ram--compact', className)} data-testid={testId ?? 'ram-bar'}>
      <div className="pl-ram__track" role="img" aria-label={`${label}: ${segs.filter((s) => s.mb > 0).map((s) => `${s.label} ${gb(s.mb)}`).join(', ')}; total ${gb(ram.total_mb)}`}>
        {segs.map((s) => s.pct > 0 && (
          <span
            key={s.id} className={clsx('pl-ram__seg', s.empty && 'pl-ram__seg--empty')} data-seg={s.id}
            style={{ width: `${s.pct}%`, background: s.empty ? undefined : s.color }} title={`${s.label}: ${gb(s.mb)} (${s.hint})`}
          />
        ))}
        {markers.map((m) => (
          <span key={m.id} className={clsx('pl-ram__marker', `pl-ram__marker--${m.id}`)} style={{ left: `${m.at}%` }} title={`${m.label}: ${gb(m.mb)} kept free`} data-marker={m.id} />
        ))}
      </div>
      {markers.length > 0 && (
        <div className="pl-ram__kept" aria-hidden={!legend}>
          <span className="pl-ram__keptbar" style={{ left: `${markers[markers.length - 1]?.at ?? 100}%` }} />
          <span className="pl-ram__keptlabel mp-num">kept free: {markers.map((m) => `${m.label.toLowerCase()} ${gb(m.mb)}`).join(' + ')}</span>
        </div>
      )}
      {legend && (
        <ul className="pl-ram__legend">
          {segs.map((s) => (
            <li key={s.id} title={s.hint}>
              <i className={clsx('pl-ram__swatch', s.empty && 'pl-ram__swatch--empty')} style={s.empty ? undefined : { background: s.color }} aria-hidden />
              <span>{s.label}</span>
              <b className="mp-num">{gb(s.mb)}</b>
            </li>
          ))}
          <li className="pl-ram__total"><span>Used</span><b className="mp-num">{gb(used)} of {gb(ram.total_mb, 0)}</b></li>
        </ul>
      )}
    </div>
  );
}

/** A model's share in RAM as a small bar with the percentage. Gold when pinned. */
export function CachedBar({ pct, pinned }: { pct: number | null; pinned?: boolean }) {
  const v = pinned ? 100 : pct;
  return (
    <span className="pl-cached" title={v == null ? 'Cannot be measured' : `${Math.round(v)}% in RAM`}>
      <span className="pl-cached__bar" aria-hidden><span className={clsx('pl-cached__fill', pinned && 'pl-cached__fill--pinned')} style={{ width: `${v ?? 0}%` }} /></span>
      <b className="mp-num">{v == null ? '—' : `${Math.round(v)}%`}</b>
    </span>
  );
}
