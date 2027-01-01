import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { AnimatePresence, motion } from 'motion/react';
import { Activity, BellRing, Brain, Cable, HardDrive, Pause, Play, RefreshCw, Server, ZoomOut } from 'lucide-react';
import { type ToneValue, Badge, Button, Callout, EmptyScene, EmptyState, IconGpu, IconOrbit, IconQueue, IconTile, Kbd, Segmented, Skeleton, Tooltip, formatClock, formatDateTime } from '@moonpie/ui';
import { setMonitorPaused, useConnection } from '../../api';
import { useAuth } from '../../app/auth';
import { Page } from '../../components/Page';
import { GpuCards, GpuHeatPanel, PoolLink, SwapPanel } from './GpuSection';
import { CpuPanel, DiskPanel, MemoryPanel, NetworkPanel, PowerPanel } from './HostPanels';
import { GeneratorsPanel, LlmQualityPanel, ModelStatePanel, QueuesPanel, SchedulerPanel, SlotsPanel, ThroughputPanel } from './LlmPanels';
import { AlertsPanel, AuditPanel, FleetPanel, HealthPanel, SecurityPanel, ServicesPanel, SwarmPanel, TunnelPanel } from './OpsPanels';
import { StoragePanel } from './StoragePanel';
import { SchedulesPanel } from './SchedulesPanel';
import { Overview } from './Overview';
import { LifetimePanel, RequestsPanel, SwitchTablePanel, UsagePanel } from './UsagePanels';
import { PreloadPanel } from './PreloadPanel';
import { ThermalPanel } from './ThermalPanel';
import { Live } from './Panel';
import { RANGES, RangeContext, getMonitor, ms, onMonitor, rangeMeta, useMon, useMonitorPage, type RangeId, type RangeState, type Zoom } from './store';
import './monitor.css';

const SECTIONS = [
  { id: 'overview', label: 'Overview' },
  { id: 'gpus', label: 'GPUs' },
  { id: 'llm', label: 'Language model' },
  { id: 'queues', label: 'Queues' },
  { id: 'power', label: 'Power' },
  { id: 'host', label: 'Host' },
  { id: 'storage', label: 'Storage' },
  { id: 'usage', label: 'Usage' },
  { id: 'requests', label: 'Requests' },
  { id: 'savings', label: 'Savings' },
  { id: 'alerts', label: 'Alerts' },
  { id: 'services', label: 'Services' },
] as const;

const RANGE_OPTS = RANGES.map((r) => ({ value: r.id, label: r.label, title: r.long }));

/** Section links with a scroll spy. */
function SectionNav() {
  const [active, setActive] = useState<string>('overview');
  useEffect(() => {
    const seen = new Map<string, number>();
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) seen.set(e.target.id, e.isIntersecting ? e.boundingClientRect.top : Infinity);
        // The section nearest the top of the viewport wins.
        let best: string | null = null;
        let bestTop = Infinity;
        for (const s of SECTIONS) {
          const top = seen.get(s.id);
          if (top !== undefined && top !== Infinity && Math.abs(top) < bestTop) {
            best = s.id;
            bestTop = Math.abs(top);
          }
        }
        if (best) setActive(best);
      },
      { rootMargin: '-110px 0px -55% 0px', threshold: [0, 0.01] },
    );
    const attach = (): void => {
      for (const s of SECTIONS) {
        const el = document.getElementById(s.id);
        if (el) io.observe(el);
      }
    };
    attach();
    const late = window.setTimeout(attach, 1500);
    return () => {
      window.clearTimeout(late);
      io.disconnect();
    };
  }, []);
  const go = (id: string): void => {
    const el = document.getElementById(id);
    if (!el) return;
    setActive(id);
    el.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
  };
  return (
    <nav className="mon-nav" aria-label="Monitor sections">
      {SECTIONS.map((s) => (
        <button key={s.id} type="button" className="mon-nav__item" aria-current={active === s.id ? 'true' : undefined} onClick={() => go(s.id)}>
          {active === s.id && <motion.span layoutId="mon-nav-pill" className="mon-nav__pill" transition={{ type: 'spring', stiffness: 480, damping: 38 }} />}
          <span>{s.label}</span>
        </button>
      ))}
    </nav>
  );
}

/** "Last updated" clock. A leaf, so the 1 Hz tick re-renders only this. */
function LastUpdated() {
  const time = useMon((m) => (m.snapshot ? ms(Math.floor(m.snapshot.time)) : null));
  const interval = useMon((m) => m.snapshot?.interval_s ?? null);
  const paused = useMon((m) => m.paused);
  const status = useMon((m) => m.status);
  const state = paused ? 'paused' : status;
  return (
    <div className="mon-clock" data-testid="monitor-clock" data-state={state} title={time ? `Last sample ${formatDateTime(time)}${interval ? `, one every ${interval} s` : ''}` : undefined}>
      <span className="mon-clock__dot" aria-hidden />
      <span className="mon-clock__label">{paused ? 'Paused at' : status === 'live' ? 'Updated' : 'Last heard'}</span>
      <time className="mp-num">{time ? formatClock(time, { seconds: true }) : '--:--:--'}</time>
    </div>
  );
}

/**
 * Feeds system load into CSS variables for the page glow, without a React render. The variables are set on the glow element
 * itself: on an ancestor they would inherit into every node and force a whole-page style recalculation each second.
 */
function useLoadGlow(ref: React.RefObject<HTMLDivElement | null>): void {
  useEffect(() => {
    let seen: unknown = null;
    const last = ['', ''];
    const apply = (): void => {
      const gpus = getMonitor().snapshot?.gpus;
      const el = ref.current;
      if (!gpus || !el || gpus === seen) return;
      seen = gpus;
      const util = gpus.length ? gpus.reduce((a, g) => a + (g.util_pct ?? 0), 0) / gpus.length / 100 : 0;
      const hot = Math.max(0, Math.min(1, (Math.max(0, ...gpus.map((g) => g.temp_c ?? 0)) - 55) / 35));
      // Two decimals: the glow only repaints when the load really moves.
      const a = util.toFixed(2);
      const b = hot.toFixed(2);
      if (a !== last[0]) el.style.setProperty('--mon-load', (last[0] = a));
      if (b !== last[1]) el.style.setProperty('--mon-heat', (last[1] = b));
    };
    apply();
    return onMonitor(apply);
  }, [ref]);
}

function SectionHead({ id, eyebrow, title, icon, tone = 'violet', children }: { id?: string; eyebrow: string; title: string; icon?: ReactNode; tone?: ToneValue; children?: ReactNode }) {
  return (
    <div className="mon-sec" id={id}>
      <div className="mon-sec__lead">
        {icon && <IconTile icon={icon} tone={tone} size="lg" />}
        <div>
          <div className="mp-eyebrow">{eyebrow}</div>
          <h2 className="mon-sec__title mp-display">{title}</h2>
        </div>
      </div>
      <span className="mon-sec__rule" aria-hidden />
      {children && <div className="mon-sec__actions">{children}</div>}
    </div>
  );
}

function LoadingBoard() {
  return (
    <div className="mon-loading" aria-busy="true" aria-label="Loading the monitor">
      <div className="mon-overview">
        {Array.from({ length: 7 }, (_, i) => (
          <div key={i} className={clsx('mon-tile mon-tile--skel', i === 0 && 'mon-tile--hero', i === 0 && 'mon-overview__hero')}>
            <Skeleton width={90} height={11} />
            <Skeleton width={i === 0 ? 180 : 80} height={i === 0 ? 40 : 28} />
            <Skeleton width="70%" height={10} />
            <Skeleton height={i === 0 ? 50 : 30} radius={8} />
          </div>
        ))}
      </div>
      <div className="mon-gpus">
        {Array.from({ length: 4 }, (_, i) => (
          <div key={i} className="mon-panel mp-card mon-skelcard">
            <div className="mp-row">
              <Skeleton width={34} height={34} radius={10} />
              <div className="mp-grow mp-col" style={{ gap: 6 }}>
                <Skeleton width="50%" height={12} />
                <Skeleton width="70%" height={9} />
              </div>
            </div>
            <Skeleton height={64} radius={12} />
            <Skeleton height={18} radius={6} />
            <Skeleton height={44} radius={8} />
          </div>
        ))}
      </div>
      <div className="mon-grid">
        <div className="mon-panel mp-card mon-span-8 mon-skelcard"><Skeleton width={180} height={14} /><Skeleton height={200} radius={12} /></div>
        <div className="mon-panel mp-card mon-span-4 mon-skelcard"><Skeleton width={140} height={14} /><Skeleton height={200} radius={12} /></div>
      </div>
    </div>
  );
}

function OfflineBoard() {
  const conn = useConnection();
  const [, force] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => force((n) => n + 1), 1000);
    return () => window.clearInterval(id);
  }, []);
  const wait = conn.nextRetryAt ? Math.max(0, Math.ceil((conn.nextRetryAt - Date.now()) / 1000)) : null;
  return (
    <div className="mon-offline mp-card">
      <EmptyState
        illustration={<EmptyScene name="offline" />}
        artWidth={300}
        title="The monitor has lost contact"
        description={
          <>
            Nothing has arrived from the server yet, so there is nothing to draw. The page keeps trying on its own
            {wait != null && wait > 0 ? <>, next attempt in <b className="mp-num">{wait}s</b></> : null}.
            {conn.lastError && <span className="mon-offline__err">{conn.lastError}</span>}
          </>
        }
        action={
          <Button variant="primary" icon={<RefreshCw size={15} />} onClick={conn.retry}>
            Try again now
          </Button>
        }
      />
    </div>
  );
}

function StaleNotice() {
  const conn = useConnection();
  const time = useMon((m) => (m.snapshot ? ms(Math.floor(m.snapshot.time)) : null));
  return (
    <motion.div initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }}>
      <Callout
        tone="warn"
        title={conn.status === 'offline' ? 'Offline: these numbers are stale' : 'Reconnecting: these numbers may be stale'}
        action={<Button size="sm" icon={<RefreshCw size={13} />} onClick={conn.retry}>Retry</Button>}
      >
        The last sample arrived at {time ? formatClock(time, { seconds: true }) : 'an unknown time'}. Everything below is dimmed until live data is back.
      </Callout>
    </motion.div>
  );
}

function Board({ viewer }: { viewer: boolean }) {
  let o = 0;
  return (
    <>
      <Live block><Overview /></Live>

      <SectionHead id="gpus" eyebrow="Pool" title="GPUs" icon={<IconGpu size={22} />} tone="mint">
        <PoolLink />
      </SectionHead>
      <Live block><GpuCards /></Live>
      <div className="mon-grid">
        <Live span={8}><SwapPanel order={o++} /></Live>
        <Live span={4}><GpuHeatPanel order={o++} /></Live>
        <Live span={12}><ThermalPanel order={o++} /></Live>
      </div>

      <SectionHead id="llm" eyebrow="Inference" title="Language model" icon={<Brain size={22} />} tone="violet" />
      <div className="mon-grid">
        <Live span={4}><ModelStatePanel order={o++} /></Live>
        <Live span={8}><ThroughputPanel order={o++} /></Live>
        <Live span={6}><SlotsPanel order={o++} /></Live>
        <Live span={6}><LlmQualityPanel order={o++} /></Live>
      </div>

      <SectionHead id="queues" eyebrow="Work in flight" title="Queues, agents and traffic" icon={<IconQueue size={22} />} tone="gold" />
      <div className="mon-grid">
        <Live span={8}><QueuesPanel order={o++} /></Live>
        <div className="mon-colstack mon-span-4">
          <Live><FleetPanel order={o++} /></Live>
          <Live><SwarmPanel order={o++} /></Live>
          <Live><NetworkPanel order={o++} /></Live>
        </div>
        <Live span={6}><GeneratorsPanel order={o++} /></Live>
        <Live span={6}><SchedulerPanel order={o++} /></Live>
        <Live span={6}><SchedulesPanel order={o++} /></Live>
      </div>

      <SectionHead id="power" eyebrow="Machine" title="Power and host" icon={<Server size={22} />} tone="ice" />
      <div className="mon-grid">
        <Live span={8}><PowerPanel order={o++} /></Live>
        <Live span={4}><CpuPanel order={o++} /></Live>
        <Live span={8}><MemoryPanel order={o++} /></Live>
        <Live span={4}><DiskPanel order={o++} /></Live>
        <Live span={12}><PreloadPanel order={o++} /></Live>
      </div>

      <SectionHead id="storage" eyebrow="Disks" title="Storage" icon={<HardDrive size={22} />} tone="ice" />
      <div className="mon-grid">
        <Live span={12}><StoragePanel order={o++} /></Live>
      </div>

      <SectionHead id="usage" eyebrow="Accounting" title="Usage and requests" icon={<Activity size={22} />} tone="orchid" />
      <div className="mon-grid">
        <Live span={12}><UsagePanel order={o++} /></Live>
        <Live span={12}><RequestsPanel order={o++} /></Live>
        <Live span={12}><SwitchTablePanel order={o++} /></Live>
        <Live span={12}><LifetimePanel order={o++} /></Live>
      </div>

      <SectionHead id="alerts" eyebrow="Watch" title="Alerts and health" icon={<BellRing size={22} />} tone="rose" />
      <div className="mon-grid">
        <Live span={6}><AlertsPanel order={o++} /></Live>
        <Live span={6}><HealthPanel order={o++} /></Live>
      </div>

      <SectionHead id="services" eyebrow="Plumbing" title="Services, security and network" icon={<Cable size={22} />} tone="neutral" />
      <div className="mon-grid">
        <Live span={12}><ServicesPanel order={o++} /></Live>
        <Live span={6}><SecurityPanel order={o++} /></Live>
        <Live span={6}><TunnelPanel order={o++} /></Live>
        <Live span={12}><AuditPanel order={o++} /></Live>
      </div>
      {viewer && <p className="mon-viewer-note">You are signed in as a viewer: this page is read-only and it is the only one you can open.</p>}
    </>
  );
}

export default function MonitorPage() {
  const { role } = useAuth();
  useMonitorPage();
  const hasData = useMon((m) => !!m.snapshot);
  const status = useMon((m) => m.status);
  const paused = useMon((m) => m.paused);
  const hostname = useMon((m) => m.snapshot?.host.hostname ?? null);
  const interval = useMon((m) => m.snapshot?.interval_s ?? null);
  const [range, setRangeRaw] = useState<RangeId>('live');
  const [zoom, setZoom] = useState<Zoom | null>(null);
  const [anchor, setAnchor] = useState(() => Date.now());
  const root = useRef<HTMLDivElement>(null);
  useLoadGlow(root);

  const setRange = useCallback((r: RangeId) => {
    setZoom(null);
    setAnchor(Date.now());
    setRangeRaw(r);
  }, []);

  // A stored range moves forward at its own pace (30 s for the last hour, 15 min for a week): one batched request
  // each time, for every chart on the page. It holds still while the user looks at a brushed window or has paused.
  useEffect(() => {
    if (range === 'live' || zoom || paused) return;
    const every = rangeMeta(range).refreshMs;
    const id = window.setInterval(() => {
      if (!document.hidden) setAnchor(Date.now());
    }, every);
    return () => window.clearInterval(id);
  }, [range, zoom, paused]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (document.querySelector('[role="dialog"]')) return;
      if (e.key === 'p' || e.key === 'P') {
        e.preventDefault();
        setMonitorPaused(!getMonitor().paused);
      } else if (e.key === 'f' || e.key === 'F') {
        const panel = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[data-panel]') ?? document.querySelector<HTMLElement>('[data-panel]:hover');
        const btn = panel?.querySelector<HTMLButtonElement>('[data-expand]');
        if (btn) {
          e.preventDefault();
          btn.click();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const ctx: RangeState = useMemo(() => ({ range, zoom, setZoom, anchor }), [range, zoom, anchor]);
  const stale = hasData && status !== 'live';
  const offline = !hasData && status !== 'live';

  return (
    <Page
      width="wide"
      className="mon-page"
      eyebrow={hostname ? `Live from ${hostname}` : 'Live telemetry'}
      title="Monitor"
      icon={<IconOrbit size={26} />}
      description={`Every GPU, queue, token and watt on this machine${interval ? `, one sample every ${interval} seconds` : ''}.`}
      actions={
        <div className="mon-headact">
          {role && <Badge tone={role === 'owner' ? 'gold' : role === 'operator' ? 'accent' : 'neutral'} icon={<IconGpu size={13} />}>{role === 'viewer' ? 'Read-only view' : `Signed in as ${role}`}</Badge>}
          <LastUpdated />
        </div>
      }
    >
      <RangeContext.Provider value={ctx}>
        <div className={clsx('mon', stale && 'mon--stale', paused && 'mon--paused')}>
          <div ref={root} className="mon-aura" aria-hidden />
          <div className="mon-bar">
            <SectionNav />
            <div className="mon-bar__controls">
              <AnimatePresence>
                {zoom && (
                  <motion.div key="z" initial={{ opacity: 0, scale: 0.9 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.9 }}>
                    <Button size="sm" variant="outline" icon={<ZoomOut size={13} />} onClick={() => setZoom(null)} title={`${formatDateTime(zoom.from)} to ${formatDateTime(zoom.to)}`}>
                      Reset zoom
                    </Button>
                  </motion.div>
                )}
              </AnimatePresence>
              <Segmented size="sm" aria-label="Time range" value={range} onChange={setRange} options={RANGE_OPTS} />
              <Tooltip content={<>{paused ? 'Resume live updates' : 'Freeze the page'} <Kbd>P</Kbd></>}>
                <Button size="sm" data-testid="monitor-pause" variant={paused ? 'gold' : 'default'} aria-pressed={paused} icon={paused ? <Play size={13} /> : <Pause size={13} />} onClick={() => setMonitorPaused(!paused)}>
                  {paused ? 'Resume' : 'Pause'}
                </Button>
              </Tooltip>
            </div>
          </div>
          {range !== 'live' && (
            <p className="mon-rangehint">
              Charts show <b>{rangeMeta(range).long.toLowerCase()}</b>{zoom ? ', zoomed' : ''}. Drag across any chart to zoom in, double-click to zoom back out. Tiles, cards and gauges stay live.
            </p>
          )}
          <AnimatePresence>{stale && <StaleNotice key="stale" />}</AnimatePresence>
          <div className="mon-body">{hasData ? <Board viewer={role === 'viewer'} /> : offline ? <OfflineBoard /> : <LoadingBoard />}</div>
          <p className="mon-keys">
            <Kbd>P</Kbd> pause or resume · <Kbd>F</Kbd> expand the focused panel · <Kbd>Esc</Kbd> close
          </p>
        </div>
      </RangeContext.Provider>
    </Page>
  );
}
