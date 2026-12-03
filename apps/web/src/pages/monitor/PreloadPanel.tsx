/**
 * Monitor → "Model memory": where the RAM goes, what each model has in RAM, and how long recent loads took and from
 * where (`GET /api/preload`, `monitor:read`). Hidden when the server has no preload routes or the request fails.
 */
import clsx from 'clsx';
import { MemoryStick, Pin } from 'lucide-react';
import { Badge, formatClock } from '@moonpie/ui';
import type { PreloadLoadTime, PreloadStatus } from '../../api';
import { MODE_WORDS, STATE_WORDS, bytesToMb, gb, isBusy, progressPct, secondsText } from '../../components/preload/logic';
import { CachedBar, RamBar } from '../../components/preload/RamBar';
import { usePreloadStatus } from '../../components/preload/usePreload';
import { Panel } from './Panel';
import './preload-panel.css';

const SOURCE_WORDS: Record<PreloadLoadTime['source'], { label: string; tone: 'gold' | 'ok' | 'warn' | 'neutral' | 'info' }> = {
  pinned: { label: 'Pinned', tone: 'gold' },
  warm: { label: 'Warm', tone: 'ok' },
  partial: { label: 'Partly warm', tone: 'warn' },
  cold: { label: 'Cold', tone: 'neutral' },
  unknown: { label: 'Unknown', tone: 'info' },
};

export function LoadTimes({ times, labelOf }: { times: PreloadLoadTime[]; labelOf: (id: string) => string }) {
  const rows = [...times].sort((a, b) => b.time - a.time).slice(0, 10);
  if (rows.length === 0) return <p className="mon-pl__empty">No model has loaded since the server started.</p>;
  const max = Math.max(...rows.map((r) => r.seconds), 1);
  return (
    <ul className="mon-pl__loads" data-testid="preload-load-times">
      {rows.map((r, i) => {
        const src = SOURCE_WORDS[r.source] ?? SOURCE_WORDS.unknown;
        return (
          <li key={`${r.time}-${r.model}-${i}`} className={clsx(!r.ok && 'mon-pl__load--bad')}>
            <span className="mp-num mp-muted mon-pl__when">{formatClock(r.time * 1000)}</span>
            <span className="mp-truncate mon-pl__model" title={r.model}>{labelOf(r.model)}</span>
            <span className="mon-pl__bar" aria-hidden><span className={`mon-pl__fill mon-pl__fill--${r.source}`} style={{ width: `${Math.max(2, (r.seconds / max) * 100)}%` }} /></span>
            <b className="mp-num mon-pl__secs">{secondsText(r.seconds)}</b>
            <Badge size="sm" tone={r.ok ? src.tone : 'danger'}>{r.ok ? src.label : 'Failed'}</Badge>
          </li>
        );
      })}
    </ul>
  );
}

export function PreloadPanelBody({ status, expanded }: { status: PreloadStatus; expanded?: boolean }) {
  const labelOf = (id: string): string => status.models.find((m) => m.id === id)?.label ?? id;
  const models = [...status.models].sort((a, b) => a.rank - b.rank);
  return (
    <div className="mon-pl">
      <RamBar ram={status.ram} compact={!expanded} testId="monitor-ram-bar" />
      <div className="mon-pl__cols">
        <div className="mon-pl__col">
          <span className="mp-eyebrow">Models in RAM</span>
          <ul className="mon-pl__models" data-testid="preload-models">
            {models.map((m) => {
              const pct = progressPct(m);
              return (
                <li key={m.id}>
                  <span className="mp-truncate mon-pl__model" title={`${m.id} · ${gb(bytesToMb(m.size_bytes))}`}>{m.label}</span>
                  <CachedBar pct={m.cached_pct} pinned={m.pinned} />
                  <span className="mon-pl__tag">
                    {m.pinned ? <Badge size="sm" tone="gold" icon={<Pin size={10} />}>Pinned</Badge>
                      : isBusy(m.state) ? <Badge size="sm" tone="info" dot pulse>{STATE_WORDS[m.state]}{pct != null ? ` ${Math.round(pct)}%` : ''}</Badge>
                      : <span className="mp-muted">{MODE_WORDS[m.mode].short}</span>}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
        <div className="mon-pl__col">
          <span className="mp-eyebrow">Recent loads</span>
          <LoadTimes times={status.load_times} labelOf={labelOf} />
        </div>
      </div>
    </div>
  );
}

export function PreloadPanel({ order }: { order?: number }) {
  const q = usePreloadStatus({ slow: true });
  const s = q.data;
  if (!s) return null;
  const pinned = s.models.filter((m) => m.pinned).length;
  const warm = s.models.filter((m) => !m.pinned && m.mode !== 'off' && (m.cached_pct ?? 0) > 0).length;
  return (
    <Panel
      id="model-memory" icon={<MemoryStick size={18} />} iconTone="ice" title="Model memory" span={12} order={order}
      subtitle={s.paused_reason ? `Waiting: ${s.paused_reason}` : 'Model files kept in RAM so loads read memory instead of the disk'}
      value={<>{pinned} pinned · {warm} warm <small>{gb(s.ram.pinned_mb + s.ram.model_cache_mb)} in RAM</small></>}
      tone={s.paused_reason ? 'gold' : undefined}
    >
      {(x) => <PreloadPanelBody status={s} expanded={x} />}
    </Panel>
  );
}
