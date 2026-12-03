import { memo, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { Cpu, MoreHorizontal, PauseCircle, PlayCircle, Settings2, ShieldAlert } from 'lucide-react';
import { ConfirmDialog, EmptyState, IconButton, IconGpu, IconSwap, Menu, OfflineSatellite, Stagger, StaggerItem, formatDuration, formatMb, useToast, type MenuEntry } from '@moonpie/ui';
import { GpuCard, HeatStrip, SwapTimeline, type GpuCardData, type GpuResidentSeg, type SwapSpan } from '@moonpie/ui/charts';
import { api, invalidateQueries, seriesKey, useQuery } from '../../api';
import type { MonitorGpu, MonitorSwitchRow, PoolGpu, PoolReplica, PoolSwitch } from '../../api';
import { useAuth } from '../../app/auth';
import { MetricChart, Panel, PanelState, Quiet } from './Panel';
import { colorFor, getMonitor, gpuColor, ms, orDash, rangeMeta, useLive, useMetric, useMon, useRange } from './store';
import { useSwitches } from './useSwitches';

const baseName = (path: string): string => path.split('/').pop() || path;

/** VRAM segments of one card: Moon-Pie's own models in their colours, everything else as one neutral "other software" block. */
export function vramSegments(g: MonitorGpu): GpuResidentSeg[] {
  const mine = new Map<string, number>();
  const foreign: { name: string; mb: number }[] = [];
  for (const p of g.processes) {
    if (p.owner === 'moonpie') {
      const id = p.model ?? p.service ?? baseName(p.name);
      mine.set(id, (mine.get(id) ?? 0) + p.vram_mb);
    } else foreign.push({ name: baseName(p.name), mb: p.vram_mb });
  }
  const segs: GpuResidentSeg[] = [...mine].map(([id, vram_mb]) => ({ id, label: id, vram_mb, state: 'ready' as const, kind: 'Moon-Pie' }));
  if (g.foreign_vram_mb > 0) {
    foreign.sort((a, b) => b.mb - a.mb);
    const names = [...new Set(foreign.map((f) => f.name))];
    segs.push({
      id: '__foreign', label: 'Other software', vram_mb: g.foreign_vram_mb, state: 'foreign', kind: 'Not started by Moon-Pie',
      note: names.length ? `${names.slice(0, 3).join(', ')}${names.length > 3 ? ` +${names.length - 3}` : ''}` : undefined,
    });
  }
  return segs;
}

function describe(g: MonitorGpu, pg: PoolGpu | undefined, replicas: readonly PoolReplica[]): { role: GpuCardData['role']; roleLabel: string; job: string } {
  const here = replicas.filter((r) => r.gpus.includes(g.index));
  const loading = here.find((r) => r.state === 'loading');
  const busy = here.filter((r) => r.busy > 0);
  const foreignBig = g.foreign_vram_mb >= 256;
  if (pg?.draining) return { role: 'draining', roleLabel: 'Draining', job: 'Drained: the scheduler places nothing new here' };
  if (loading) return { role: 'switching', roleLabel: 'Loading', job: `Loading ${loading.model}${loading.waiting_for?.length ? `, waiting for ${loading.waiting_for.join(', ')} to leave` : ''}` };
  if (here.some((r) => r.state === 'unloading' || r.state === 'draining')) return { role: 'switching', roleLabel: 'Switching', job: `${here.filter((r) => r.state !== 'ready').map((r) => r.model).join(', ')} is leaving` };
  if (busy.length) return { role: here.some((r) => r.borrowed) ? 'borrowed' : 'home', roleLabel: 'Working', job: busy.map((r) => `${r.model} · ${r.busy} of ${r.capacity} ${r.capacity === 1 ? 'job' : 'jobs'}`).join('  ·  ') };
  const models = [...new Set([...g.resident_models, ...here.map((r) => r.model)])];
  if (models.length) return { role: here.some((r) => r.borrowed) ? 'borrowed' : 'home', roleLabel: here.some((r) => r.borrowed) ? 'Borrowed' : 'Moon-Pie', job: `${models.join(', ')} loaded, waiting for work` };
  if (foreignBig) return { role: 'idle', roleLabel: 'Other software', job: `${formatMb(g.foreign_vram_mb)} held by software Moon-Pie did not start` };
  return { role: 'idle', roleLabel: 'Free', job: 'Empty, ready for work' };
}

const GpuTile = memo(function GpuTile({ index, admin, onDrain }: { index: number; admin: boolean; onDrain: (g: PoolGpu) => void }) {
  const g = useMon((m) => m.snapshot?.gpus.find((x) => x.index === index) ?? null);
  const pg = useMon((m) => (m.snapshot?.pool.available ? (m.snapshot.pool.gpus.find((x) => x.index === index) ?? null) : null));
  const replicas = useMon((m) => m.snapshot?.pool.replicas ?? null);
  const hv = useMon((m) => m.history.version);
  if (!g) return null;
  const h = getMonitor().history;
  const d = describe(g, pg ?? undefined, replicas ?? []);
  const data: GpuCardData = {
    index: g.index,
    name: g.name,
    role: d.role,
    roleLabel: d.roleLabel,
    util: g.util_pct,
    vramUsedMb: g.vram_used_mb,
    vramTotalMb: g.vram_total_mb,
    residents: vramSegments(g),
    tempC: g.temp_c,
    powerW: g.power_w,
    powerLimitW: g.power_limit_w,
    fanPct: g.fan_pct,
    throttled: g.throttled,
    throttleReason: g.throttle_reasons.filter((r) => r !== 'sw_power_cap').join(', ').replace(/_/g, ' '),
    job: d.job,
    history: {
      util: h.get(seriesKey('gpu.util_pct', 'gpu', index)),
      temp: h.get(seriesKey('gpu.temp_c', 'gpu', index)),
      power: h.get(seriesKey('gpu.power_w', 'gpu', index)),
      fan: g.fan_pct == null ? undefined : h.get(seriesKey('gpu.fan_pct', 'gpu', index)),
    },
    version: hv,
  };
  const items: MenuEntry[] = pg
    ? [
        { heading: `GPU ${g.index}` },
        pg.draining
          ? { id: 'resume', label: 'Resume this GPU', icon: <PlayCircle size={15} />, onSelect: () => onDrain(pg) }
          : { id: 'drain', label: 'Drain this GPU', icon: <PauseCircle size={15} />, hint: 'Finish jobs, place nothing new', onSelect: () => onDrain(pg) },
      ]
    : [];
  const ecc = g.ecc_uncorrected ?? 0;
  const procs = g.processes;
  return (
    <div className="mon-gpu" data-testid="monitor-gpu" data-gpu={g.index}>
      <GpuCard
        data={data}
        colorFor={colorFor}
        tempWarnC={g.temp_slowdown_c != null ? g.temp_slowdown_c - 9 : undefined}
        tempDangerC={g.temp_slowdown_c != null ? g.temp_slowdown_c - 3 : undefined}
        actions={
          admin && pg ? (
            <Menu label={`Actions for GPU ${g.index}`} items={items} trigger={<IconButton label={`Actions for GPU ${g.index}`} size="sm"><MoreHorizontal size={15} /></IconButton>} />
          ) : undefined
        }
      />
      <div className="mon-gpu__foot">
        <span title="PCIe link">
          <Cpu size={12} aria-hidden /> PCIe {g.pcie.gen == null ? 'link unknown' : `gen ${g.pcie.gen}${g.pcie.gen_max != null && g.pcie.gen < g.pcie.gen_max ? ` of ${g.pcie.gen_max}` : ''}`}
          {g.pcie.width != null && ` ×${g.pcie.width}`}
        </span>
        {ecc > 0 && (
          <span className="mon-bad" title="Uncorrected ECC memory errors since the driver loaded">
            <ShieldAlert size={12} aria-hidden /> {ecc} ECC
          </span>
        )}
        {g.fan_pct == null && <span title="The driver reports no fan for this card (passively cooled, chassis fans do the work)">no fan sensor</span>}
        <span className="mp-num" title={procs.length ? procs.map((p) => `${baseName(p.name)} (pid ${p.pid}) ${formatMb(p.vram_mb)}${p.owner === 'foreign' ? ' · not Moon-Pie' : ` · ${p.model ?? p.service ?? 'Moon-Pie'}`}`).join('\n') : 'No process holds memory on this card'}>
          {procs.length} {procs.length === 1 ? 'process' : 'processes'}
        </span>
      </div>
    </div>
  );
});

/** One card per GPU, with drain / resume for those who may run the pool. */
export function GpuCards() {
  const indexes = useMon((m) => m.snapshot?.gpus.map((g) => g.index).join(',') ?? null);
  const gpuNote = useMon((m) => m.snapshot?.health.find((h) => h.collector === 'gpu' && !h.ok)?.note ?? null);
  const { has } = useAuth();
  const toast = useToast();
  const admin = has('admin');
  const [target, setTarget] = useState<PoolGpu | null>(null);
  if (indexes === null) return null;
  const list = indexes === '' ? [] : indexes.split(',').map(Number);
  const run = async (): Promise<void> => {
    if (!target) return;
    try {
      if (target.draining) await api.pool.resumeGpu(target.index);
      else await api.pool.drainGpu(target.index);
      invalidateQueries('pool');
      toast.ok(target.draining ? `GPU ${target.index} is taking work again` : `GPU ${target.index} is draining`);
    } catch (e) {
      toast.error('That did not work', e instanceof Error ? e.message : String(e));
    }
  };
  if (list.length === 0) {
    return (
      <div className="mp-card mon-offline">
        <EmptyState
          compact
          illustration={<OfflineSatellite />}
          artWidth={170}
          title="No GPU readings"
          description={gpuNote ?? 'This server found no NVIDIA card (or GPU sampling is switched off in its config). Everything else on this page still works.'}
        />
      </div>
    );
  }
  return (
    <>
      <Stagger className="mon-gpus">
        {list.map((i) => (
          <StaggerItem key={i}>
            <GpuTile index={i} admin={admin} onDrain={setTarget} />
          </StaggerItem>
        ))}
      </Stagger>
      <ConfirmDialog
        open={!!target}
        onClose={() => setTarget(null)}
        onConfirm={run}
        title={target?.draining ? `Resume GPU ${target.index}?` : `Drain GPU ${target?.index}?`}
        description={
          target?.draining
            ? 'The scheduler may place models and jobs on this card again.'
            : 'Running jobs finish, then the card stays empty until you resume it. Models that live here move to other cards if there is room.'
        }
        confirmLabel={target?.draining ? 'Resume' : 'Drain'}
        danger={!target?.draining}
      />
    </>
  );
}

const Heat = memo(HeatStrip);
const pct = (v: number): string => `${Math.round(v)}%`;
const gpuLineColor = (_k: string, i: number): string => gpuColor(i);

function UtilHeat({ expanded }: { expanded: boolean }) {
  const util = useMetric('gpu.util_pct');
  const cols = util.live ? 60 : 120;
  const rows = useMemo(
    () => util.lines.map((l) => ({ id: l.key, label: l.label, values: l.data })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [util.version, util.lines.length, util.live],
  );
  if (util.missing.length) return <Quiet title="Not available on this server">It does not record GPU utilisation.</Quiet>;
  if (!util.lines.length) return util.loading ? <PanelState loading what="GPU history" /> : <Quiet title="No GPU utilisation readings">{util.failed ? 'The server did not answer.' : 'Nothing was recorded for this time.'}</Quiet>;
  return <Heat rows={rows} version={util.version} columns={expanded ? cols * 2 : cols} min={0} max={100} format={pct} cellHeight={expanded ? 26 : 16} ariaLabel="GPU utilisation per card over time" />;
}

/** Utilisation heat per card plus temperature lines. */
export function GpuHeatPanel({ order }: { order?: number }) {
  const { range } = useRange();
  const hottest = useMon((m) => {
    const t = m.snapshot?.gpus.map((g) => g.temp_c).filter((v): v is number => v != null) ?? [];
    return t.length ? Math.max(...t) : null;
  });
  const cards = useMon((m) => m.snapshot?.gpus.length ?? 0);
  return (
    <Panel
      icon={<IconGpu size={18} />}
      iconTone="mint" title="GPU utilisation and heat"
      subtitle={range === 'live' ? 'Last two minutes per card, then temperature' : `${rangeMeta(range).long}, per card`}
      value={cards ? <span title="Hottest card">{orDash(hottest, (v) => `${Math.round(v)}°C`)}</span> : undefined}
      span={4}
      order={order}
    >
      {(x) =>
        cards === 0 ? (
          <Quiet icon={<IconGpu size={18} />} title="No GPU on this server">There is nothing to chart here.</Quiet>
        ) : (
          <div className="mon-stack">
            <UtilHeat expanded={x} />
            <MetricChart metrics="gpu.temp_c" colorOf={gpuLineColor} yFloor={60} height={x ? 320 : 132} ariaLabel="GPU temperature per card" emptyHint="The driver reports no temperature." />
          </div>
        )
      }
    </Panel>
  );
}

/**
 * Turn the switch log plus the replicas loaded right now into "who held which card when". Times in, epoch SECONDS (the
 * server's unit; a row's `time` is when the action finished); spans out, epoch ms (what the chart takes).
 */
export function buildSpans(switches: readonly PoolSwitch[], replicas: readonly PoolReplica[], fromS: number, nowS: number): SwapSpan[] {
  const asc = [...switches].sort((a, b) => a.time - b.time || a.id - b.id);
  const spans: SwapSpan[] = [];
  const open = new Map<string, SwapSpan>();
  const k = (gpu: number, model: string): string => `${gpu}|${model}`;
  for (const sw of asc) {
    if (!sw.ok || sw.gpu == null) continue;
    const key = k(sw.gpu, sw.model);
    const dur = sw.duration_ms ?? 0;
    if (sw.action === 'load') {
      const begin = ms(sw.time) - dur;
      const prev = open.get(key);
      if (prev) prev.to = begin;
      const span: SwapSpan = { gpu: sw.gpu, modelId: sw.model, label: sw.model, from: begin, to: null, loadMs: dur, cause: sw.cause };
      spans.push(span);
      open.set(key, span);
    } else {
      const end = ms(sw.time);
      const cur = open.get(key);
      if (cur) {
        cur.to = end;
        cur.unloadMs = dur;
        open.delete(key);
      } else {
        // It was loaded before the log starts.
        spans.push({ gpu: sw.gpu, modelId: sw.model, label: sw.model, from: ms(fromS), to: end, unloadMs: dur, cause: sw.cause });
      }
    }
  }
  const held = new Set<string>();
  for (const r of replicas) for (const gpu of r.gpus) held.add(k(gpu, r.model));
  // A load with no unload in the log is still there only if a replica really holds the card now.
  for (const [key, span] of open) {
    if (held.has(key)) continue;
    const next = spans.filter((x) => x.gpu === span.gpu && x.from > span.from).sort((a, b) => a.from - b.from)[0];
    span.to = next ? next.from : Math.min(ms(nowS), span.from + (span.loadMs ?? 0) + 60_000);
  }
  for (const r of replicas) {
    for (const gpu of r.gpus) {
      const cur = open.get(k(gpu, r.model));
      if (cur) cur.borrowed = r.borrowed;
      else spans.push({ gpu, modelId: r.model, label: r.model, from: ms(Math.max(fromS, r.loaded_at ?? r.since ?? fromS)), to: null, borrowed: r.borrowed, cause: r.cause });
    }
  }
  return spans.filter((x) => (x.to ?? ms(nowS)) > ms(fromS));
}

/** Which model held which card over the window. */
export function SwapPanel({ order }: { order?: number }) {
  const { range, zoom } = useRange();
  const live = useLive();
  const log = useSwitches(live);
  const pool = useMon((m) => m.snapshot?.pool ?? null);
  // Language model replicas the server runs on a card hold it too (they are the core's, not the pool's, so they are not in `pool.replicas`).
  const llmHeld = useMon((m) => m.snapshot?.llm.replicas.filter((r) => r.gpu != null).map((r) => `${r.model}@${r.gpu}`).join(',') ?? '');
  const gpuCount = useMon((m) => Math.max(m.snapshot?.gpus.length ?? 0, m.snapshot?.pool.gpus.length ?? 0));
  // The timeline moves slowly: a ten second step keeps it out of the per-frame path.
  const nowS = useMon((m) => (m.snapshot ? Math.floor(m.snapshot.time / 10) * 10 : 0)) || Math.floor(Date.now() / 1000);
  const spanS = (range === 'live' ? 3_600_000 : rangeMeta(range).ms) / 1000;
  const fromS = zoom && range !== 'live' ? zoom.from / 1000 : nowS - spanS;
  const toS = zoom && range !== 'live' ? zoom.to / 1000 : nowS;
  const spans = useMemo(() => {
    if (!pool) return [];
    const merged = new Map<number, PoolSwitch | MonitorSwitchRow>();
    for (const sw of log.data?.rows ?? []) merged.set(sw.id, sw);
    for (const sw of pool.recent_switches) merged.set(sw.id, sw);
    const held: PoolReplica[] = llmHeld
      ? llmHeld.split(',').map((pair) => {
          const at = pair.lastIndexOf('@');
          const model = pair.slice(0, at);
          return { id: pair, model, kind: 'llm', gpus: [Number(pair.slice(at + 1))], state: 'ready', borrowed: false, capacity: 1, busy: 0, loaded_at: null, last_used_at: null };
        })
      : [];
    return buildSpans([...merged.values()], [...pool.replicas, ...held], fromS, nowS);
  }, [pool, log.data, fromS, nowS, llmHeld]);
  const last = pool?.recent_switches[0];
  const failed = pool?.failed_switches_last_hour ?? 0;
  return (
    <Panel
      id="swaps"
      icon={<IconSwap size={18} />}
      iconTone="orchid" title="GPU swap timeline"
      subtitle={`Which model held which card, ${range === 'live' ? 'last hour' : rangeMeta(range).long.toLowerCase()}. Hatched ends are loads and unloads.`}
      value={
        pool ? (
          <span className="mon-panel__value--sm">
            {pool.switches_last_hour} {pool.switches_last_hour === 1 ? 'switch' : 'switches'} this hour{failed ? ` · ${failed} failed` : ''}
            {last?.duration_ms != null ? ` · last ${formatDuration(last.duration_ms)}` : ''}
          </span>
        ) : undefined
      }
      tone={failed ? 'rose' : undefined}
      span={8}
      order={order}
    >
      {(x) =>
        !pool ? (
          <PanelState loading what="swap history" />
        ) : !pool.available ? (
          <Quiet icon={<IconSwap size={18} />} title="No GPU scheduler on this server">Models are not moved between cards here, so there is nothing to draw.</Quiet>
        ) : spans.length === 0 ? (
          <Quiet icon={<IconSwap size={18} />} title="No model has been loaded in this window">A bar appears here when the scheduler puts a model on a card.</Quiet>
        ) : (
          <div data-testid="monitor-swap-timeline" data-spans={spans.length}><SwapTimeline gpus={Array.from({ length: gpuCount }, (_, index) => ({ index }))} spans={spans} from={ms(fromS)} to={ms(toS)} live={toS === nowS} colorFor={colorFor} rowHeight={x ? 48 : 40} /></div>
        )
      }
    </Panel>
  );
}

export function PoolLink() {
  const { has } = useAuth();
  if (!has('admin')) return null;
  return (
    <Link to="/settings/pool" className="mon-link">
      <Settings2 size={13} aria-hidden /> Pool settings
    </Link>
  );
}
