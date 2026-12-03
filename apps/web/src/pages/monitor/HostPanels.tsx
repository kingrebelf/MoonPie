import { useMemo } from 'react';
import { ArrowDown, ArrowUp, Cpu, Fan, HardDrive, Network, PlugZap, Thermometer } from 'lucide-react';
import { IconMemory, IconPower, Meter, formatBytes, formatCurrency, formatMb, formatNumber, formatSeconds, formatTemp, formatWatts } from '@moonpie/ui';
import { MemoryStack, StackedBar, StackedBars, type BarSegment } from '@moonpie/ui/charts';
import type { MonitorPower } from '../../api';
import { Kv, MetricChart, Panel, Quiet } from './Panel';
import { POWER_BASIS } from './Overview';
import { DASH, colorFor, hasReadings, lineOf, orDash, rangeMeta, useMetric, useMon, useRange, useSection } from './store';

const rate = (v: number): string => `${formatBytes(v)}/s`;
const loadFmt = (v: number): string => v.toFixed(1);
const kwhFmt = (v: number): string => (v < 0.1 ? v.toFixed(3) : v < 10 ? v.toFixed(2) : v.toFixed(1));
const gbFmt = (v: number): string => (v >= 1000 ? `${(v / 1000).toFixed(v >= 10_000 ? 0 : 1)} TB` : `${v >= 100 ? Math.round(v) : v.toFixed(1)} GB`);

// ------------------------------------------------------------------ power

const POWER_PICK = [
  { key: 'power.total_w', label: 'Total', color: 'var(--mp-series-6)' },
  { key: 'power.gpus_w', label: 'GPUs', color: 'var(--mp-series-1)' },
  { key: 'power.cpu_w', label: 'CPU', color: 'var(--mp-series-3)' },
  { key: 'power.dram_w', label: 'Memory', color: 'var(--mp-series-5)' },
  { key: 'power.other_w', label: 'Other', color: 'var(--mp-series-other)' },
] as const;
const POWER_METRICS = ['power.total_w', 'power.gpus_w', 'power.cpu_w', 'power.dram_w', 'power.other_w'] as const;

function clock(t: number, withDay: boolean): string {
  const d = new Date(t);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return withDay ? `${d.toLocaleDateString('en-US', { weekday: 'short' })} ${hm}` : hm;
}

/** What the server could and could not measure, as one honest sentence. */
function basisSentence(p: MonitorPower): string {
  if (p.basis === 'wall') return `Measured at the wall${p.sources.wall ? ` (${p.sources.wall})` : ''}.`;
  if (p.basis === 'components') return 'No wall-power meter: the total is GPUs + CPU + memory, so fans, drives and power-supply losses are not in it.';
  if (p.basis === 'gpus') return 'GPUs only: this machine has no wall-power meter and no CPU power sensor, so the total is the GPU boards alone. The real draw at the wall is higher.';
  return 'This machine reports no power reading at all.';
}

/** Energy per bar, from the stored power series of the page range (average watts of a bucket times its length). */
function EnergyBars({ expanded, price, currency }: { expanded: boolean; price: number; currency: string }) {
  const d = useMetric('power.total_w');
  const { range } = useRange();
  const energy = useMemo(() => {
    const w = lineOf(d, 'power.total_w');
    const n = d.times.length;
    if (d.live || n < 2 || !hasReadings(w)) return null;
    const bars = Math.min(24, n);
    const per = Math.ceil(n / bars);
    const cats: string[] = [];
    const kwh: number[] = [];
    let total = 0;
    for (let b = 0; b * per < n; b++) {
      let e = 0;
      for (let i = b * per; i < Math.min(n, (b + 1) * per); i++) {
        const v = w[i] as number;
        if (Number.isFinite(v)) e += (v * d.stepS) / 3_600_000;
      }
      cats.push(clock(d.times[b * per] as number, d.to - d.from > 86_400_000));
      kwh.push(e);
      total += e;
    }
    return { cats, kwh, total };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d.version, d.live, d.times.length]);
  if (d.live || !energy) return null;
  return (
    <div>
      <div className="mon-subhead mon-subhead--row">
        <span>Energy in kWh · {rangeMeta(range).long.toLowerCase()}</span>
        <b className="mp-num">{kwhFmt(energy.total)} kWh · {formatCurrency(energy.total * price, currency)}</b>
      </div>
      <StackedBars categories={energy.cats} series={[{ id: 'kwh', label: 'Energy', color: 'var(--mp-series-6)', data: energy.kwh }]} height={expanded ? 220 : 96} yFormat={kwhFmt} legend={false} maxLabels={expanded ? 12 : 6} ariaLabel="Energy used per period" />
    </div>
  );
}

/** Power: the best total the server has, what it is made of, and energy and cost. */
export function PowerPanel({ order }: { order?: number }) {
  const p = useSection('power');
  const gpus = useSection('gpus');
  const { range } = useRange();
  if (!p) return null;
  const b = POWER_BASIS[p.basis] ?? POWER_BASIS['none']!;
  const cur = p.currency;
  const parts: [string, string, number | null, string, string?][] = [
    ['gpus', 'GPUs', p.gpus_w, 'var(--mp-series-1)', (gpus ?? []).map((g) => `GPU ${g.index} ${orDash(g.power_w, formatWatts)}`).join(' · ')],
    ['cpu', 'CPU', p.cpu_w, 'var(--mp-series-3)'],
    ['dram', 'Memory', p.dram_w, 'var(--mp-series-5)'],
    ['other', 'Other', p.other_w, 'var(--mp-series-other)', 'Fans, drives, board and PSU losses'],
  ];
  const segs: BarSegment[] = parts.flatMap(([id, label, value, color, detail]) => (value == null ? [] : [{ id, label, value, color, ...(detail ? { detail } : {}) }]));
  const unknown = parts.filter(([, , v]) => v == null).map(([, label]) => label);
  const known = segs.reduce((a, s) => a + s.value, 0);
  const psuMax = Math.max(1, ...p.psus.map((x) => x.output_w));
  return (
    <Panel
      icon={<IconPower size={18} />}
      iconTone="gold" title="Power"
      subtitle={`${b.label}, ${b.note.replace(/^GPUs only: /, '')} · ${rangeMeta(range).long.toLowerCase()}`}
      value={p.total_w == null ? <span title="No power reading">{DASH}</span> : <>{Math.round(p.total_w)} <small>W {p.basis === 'wall' ? 'at the wall' : p.basis === 'gpus' ? 'GPUs only' : 'estimated'}</small></>}
      span={8}
      tone="gold"
      order={order}
    >
      {(x) => (
        <div className="mon-power">
          <div className="mon-power__main">
            <p className="mon-basis" data-basis={p.basis}>
              <PlugZap size={14} aria-hidden /> <span>{basisSentence(p)}</span>
            </p>
            {segs.length > 0 && <StackedBar segments={segs} total={Math.max(p.total_w ?? 0, known)} format={formatWatts} labels height={20} ariaLabel="Where the measured power goes right now" />}
            {unknown.length > 0 && segs.length > 0 && <p className="mon-small mp-muted">Not measured here: {unknown.join(', ')}.</p>}
            <MetricChart metrics={POWER_METRICS} pick={POWER_PICK} mode="line" yMin={0} height={x ? 360 : 200} ariaLabel="Power over time" emptyHint="This machine has no power sensor the server can read." />
            <EnergyBars expanded={x} price={p.price_per_kwh} currency={cur} />
          </div>
          <aside className="mon-power__side">
            <div className="mon-kvgrid">
              {p.basis === 'wall' && <Kv label={`Average, ${orDash(p.wall_period_s, formatSeconds)}`}>{orDash(p.wall_avg_w, formatWatts)}</Kv>}
              {p.basis === 'wall' && <Kv label="Lowest / highest">{orDash(p.wall_min_w, formatWatts)} / {orDash(p.wall_max_w, formatWatts)}</Kv>}
              <Kv label="GPU power" hint={p.gpu_power_limit_w != null ? `limit ${formatWatts(p.gpu_power_limit_w)}` : undefined}>{orDash(p.gpus_w, formatWatts)}</Kv>
              <Kv label="Price per kWh">{formatCurrency(p.price_per_kwh, cur)}</Kv>
              <Kv label="Cost per hour">{orDash(p.cost_per_hour, (v) => formatCurrency(v, cur))}</Kv>
              <Kv label="At this rate, a day">{orDash(p.cost_per_hour, (v) => formatCurrency(v * 24, cur))}</Kv>
              <Kv label="Energy today">{kwhFmt(p.energy_today_kwh)} kWh</Kv>
              <Kv label="Since this server counts" hint={formatCurrency(p.energy_kwh * p.price_per_kwh, cur)}>{kwhFmt(p.energy_kwh)} kWh</Kv>
            </div>
            <div className="mon-psus">
              <div className="mon-subhead">Power supplies and fans</div>
              {p.psus.map((u) => (
                <div key={u.psu} className="mon-psu" title={u.status}>
                  <PlugZap size={14} aria-hidden />
                  <span className="mon-psu__name mp-truncate">PSU {u.psu}</span>
                  <span className="mon-psu__bar" aria-hidden><i style={{ transform: `scaleX(${u.output_w / psuMax})` }} /></span>
                  <span className="mp-num">{formatWatts(u.output_w)}</span>
                </div>
              ))}
              {p.fans.map((f) => (
                <div key={f.name} className="mon-psu">
                  <Fan size={14} aria-hidden />
                  <span className="mon-psu__name mp-truncate">{f.name}</span>
                  <span className="mon-psu__bar" aria-hidden><i style={{ transform: `scaleX(${(f.pct ?? 0) / 100})` }} /></span>
                  <span className="mp-num">{f.rpm != null ? `${formatNumber(f.rpm, 0)} rpm` : orDash(f.pct, (v) => `${Math.round(v)}%`)}</span>
                </div>
              ))}
              {(p.bmc_temps ?? []).length > 0 && (
                <p className="mp-muted mon-small mon-temps">
                  <Thermometer size={12} aria-hidden /> Board sensors: {(p.bmc_temps ?? []).map((t) => `${t.name} ${formatTemp(t.temp_c)}`).join(' · ')}
                </p>
              )}
              {p.psus.length === 0 && p.fans.length === 0 && (
                <p className="mp-muted mon-small">
                  {p.sensors.present
                    ? p.sensors.stale ? `The sensors helper has not written for ${orDash(p.sensors.age_s, formatSeconds)}.` : 'The sensors helper reports no power supply or chassis fan.'
                    : 'Not reported: the sensors helper (moonpie-sensors) is not installed, so there is no wall, PSU or chassis-fan reading.'}
                </p>
              )}
            </div>
          </aside>
        </div>
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ memory

const RAM_PICK = [
  { key: 'host.ram_used_mb', label: 'Used', color: 'var(--mp-series-1)' },
  { key: 'host.ram_cache_mb', label: 'Page cache', color: 'var(--mp-series-5)' },
] as const;

/** Host RAM: Moon-Pie's own processes by model, everything else, page cache and free. */
export function MemoryPanel({ order }: { order?: number }) {
  const r = useMon((m) => m.snapshot?.host.ram ?? null);
  const procs = useMon((m) => m.snapshot?.host.processes ?? null);
  if (!r) return null;
  const full = r.total_mb && r.used_mb != null ? r.used_mb / r.total_mb : 0;
  const swapFull = r.swap_total_mb ? (r.swap_used_mb ?? 0) / r.swap_total_mb : 0;
  return (
    <Panel
      id="host"
      icon={<IconMemory size={18} />}
      iconTone="ice" title="Host memory"
      subtitle="Moon-Pie's own processes, everything else on the machine, page cache and free"
      value={<>{orDash(r.used_mb, (v) => formatMb(v))} <small>of {orDash(r.total_mb, (v) => formatMb(v, 0))}</small></>}
      span={8}
      tone={full > 0.92 ? 'rose' : undefined}
      order={order}
    >
      {(x) => (
        <div className="mon-stack">
          {r.total_mb == null ? (
            <Quiet icon={<IconMemory size={18} />} title="No memory reading">The server could not read /proc/meminfo.</Quiet>
          ) : (
            <MemoryStack
              colorFor={colorFor}
              totalMb={r.total_mb}
              otherMb={r.other_mb ?? undefined}
              pageCacheMb={r.page_cache_mb ?? undefined}
              freeMb={r.free_mb ?? undefined}
              swapUsedMb={r.swap_used_mb ?? undefined}
              models={(procs ?? []).map((g) => ({
                id: g.key, label: g.key === 'moonpie-server' ? 'Moon-Pie server' : g.key, pinned_mb: Math.min(g.pinned_mb, g.rss_mb), rss_mb: Math.max(0, g.rss_mb - g.pinned_mb), cache_mb: 0,
                where: g.gpus.length ? `GPU ${g.gpus.join(', ')}` : `${g.processes} ${g.processes === 1 ? 'process' : 'processes'}`,
              }))}
            />
          )}
          <div className="mon-mem">
            <div className="mon-kvgrid mon-kvgrid--4">
              <Kv label="Available">{orDash(r.available_mb, (v) => formatMb(v))}</Kv>
              <Kv label="Moon-Pie" hint={r.other_mb != null ? `other software ${formatMb(r.other_mb)}` : undefined}>{formatMb(r.moonpie_mb)}</Kv>
              <Kv label="Page cache" hint={r.shared_mb != null ? `shared ${formatMb(r.shared_mb)}` : undefined}>{orDash(r.page_cache_mb, (v) => formatMb(v))}</Kv>
              <Kv label="Swap" hint={r.swap_total_mb ? `of ${formatMb(r.swap_total_mb, 0)}${swapFull > 0.95 ? ' · full' : ''}` : r.swap_total_mb === 0 ? 'no swap' : undefined}>{orDash(r.swap_used_mb, (v) => formatMb(v))}</Kv>
            </div>
            <MetricChart metrics={['host.ram_used_mb', 'host.ram_cache_mb']} pick={RAM_PICK} mode="line" yMin={0} yMax={r.total_mb ?? undefined} height={x ? 260 : 92} ariaLabel="Host memory in use over time" />
          </div>
        </div>
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ CPU

const CPU_PICK = [
  { key: 'host.cpu_pct', label: 'Busy', color: 'var(--mp-series-3)' },
  { key: 'host.iowait_pct', label: 'Waiting for disk', color: 'var(--mp-series-4)' },
] as const;
const LOAD_PICK = [{ key: 'host.load1', label: 'Load (1 min)', color: 'var(--mp-series-6)' }] as const;

export function CpuPanel({ order }: { order?: number }) {
  const c = useMon((m) => m.snapshot?.host.cpu ?? null);
  const temps = useMon((m) => m.snapshot?.host.temps ?? null);
  if (!c) return null;
  const hot = (temps ?? []).slice(0, 3);
  return (
    <Panel
      icon={<Cpu size={17} />}
      iconTone="ice" title="CPU and load"
      subtitle={<span title={c.model}>{c.cores} cores, {c.threads} threads{c.sockets.length > 1 ? `, ${c.sockets.length} sockets` : ''}</span>}
      value={c.util_pct == null ? <span>{DASH}</span> : <>{Math.round(c.util_pct)}<small>%</small></>}
      span={4}
      order={order}
    >
      {(x) => (
        <div className="mon-stack mon-stack--tight">
          <div className="mon-load" aria-label="Load averages">
            {(['1 min', '5 min', '15 min'] as const).map((l, i) => {
              const v = c.load ? (c.load[i] as number) : null;
              return (
                <div key={l} className="mon-load__chip" data-hot={(v != null && v > c.threads) || undefined}>
                  <b className="mp-num">{orDash(v, (n) => n.toFixed(2))}</b>
                  <span>{l}</span>
                </div>
              );
            })}
          </div>
          <div className="mon-groups">
            {c.sockets.map((g) => (
              <div key={g.socket} className="mon-group">
                <span className="mon-group__name mp-truncate">
                  CPU {g.socket} <span className="mp-muted">· {g.threads} threads</span>
                </span>
                <span className="mp-num mon-group__val">
                  {orDash(g.util_pct, (v) => `${Math.round(v)}%`)}
                  <span className="mp-muted"> · {orDash(g.temp_c, formatTemp)}</span>
                </span>
                <Meter value={(g.util_pct ?? 0) / 100} label={`CPU ${g.socket} utilisation`} color={(g.util_pct ?? 0) > 90 ? 'var(--mp-warn)' : 'var(--mp-series-3)'} />
              </div>
            ))}
          </div>
          <MetricChart metrics={['host.cpu_pct', 'host.iowait_pct']} pick={CPU_PICK} mode="line" yMin={0} yFloor={25} height={x ? 260 : 96} ariaLabel="CPU utilisation over time" />
          <div>
            <div className="mon-subhead">Load, 1 minute average</div>
            <MetricChart metrics="host.load1" pick={LOAD_PICK} mode="line" yFormat={loadFmt} yMin={0} yFloor={4} height={x ? 220 : 84} legend={false} ariaLabel="One minute load average over time" />
          </div>
          {hot.length > 0 && (
            <p className="mon-small mp-muted mon-temps">
              <Thermometer size={12} aria-hidden /> Hottest sensors: {hot.map((t) => `${t.chip} ${t.label} ${formatTemp(t.temp_c)}`).join(' · ')}
            </p>
          )}
        </div>
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ disk

const DISK_PICK = [
  { key: 'host.disk_read_bps', label: 'Read', color: 'var(--mp-series-3)' },
  { key: 'host.disk_write_bps', label: 'Write', color: 'var(--mp-series-4)' },
] as const;

export function DiskPanel({ order }: { order?: number }) {
  const disks = useMon((m) => m.snapshot?.host.disks ?? null);
  const io = useMon((m) => m.snapshot?.host.io ?? null);
  if (!disks) return null;
  return (
    <Panel
      icon={<HardDrive size={17} />}
      iconTone="neutral" title="Disks"
      subtitle="Space on the mounts Moon-Pie uses, and reads and writes of all disks"
      value={<span className="mon-panel__value--sm">{orDash(io?.read_bps, rate)} read</span>}
      span={4}
      order={order}
    >
      {(x) => (
        <div className="mon-stack mon-stack--tight">
          <div className="mon-groups">
            {disks.map((d) => {
              const f = d.used_pct / 100;
              return (
                <div key={d.mount} className="mon-group" title={`${d.device} (${d.fs}) mounted at ${d.mount}${d.holds.length ? `. Holds: ${d.holds.join(', ')}` : ''}`}>
                  <span className="mon-group__name mp-truncate">
                    <span className="mp-mono">{d.mount}</span> <span className="mp-muted">{d.holds.slice(0, 3).join(', ')}{d.holds.length > 3 ? ` +${d.holds.length - 3}` : ''}</span>
                  </span>
                  <span className="mp-num mon-group__val">
                    {gbFmt(d.used_gb)} <span className="mp-muted">of {gbFmt(d.total_gb)} · {Math.round(d.used_pct)}%</span>
                  </span>
                  <Meter value={f} label={`${d.mount} space used`} color={f > 0.9 ? 'var(--mp-danger)' : f > 0.8 ? 'var(--mp-warn)' : 'var(--mp-series-5)'} />
                  {(d.read_bps != null || d.write_bps != null) && (
                    <span className="mon-group__io mp-num">
                      <ArrowDown size={11} aria-hidden /> {orDash(d.read_bps, rate)} read <ArrowUp size={11} aria-hidden /> {orDash(d.write_bps, rate)} write
                    </span>
                  )}
                </div>
              );
            })}
            {disks.length === 0 && <Quiet icon={<HardDrive size={16} />} title="No watched mount">The server found no disk to report.</Quiet>}
          </div>
          <div>
            <div className="mon-subhead mon-subhead--row">
              <span>All disks</span>
              <b className="mp-num">{orDash(io?.write_bps, rate)} write</b>
            </div>
            <MetricChart metrics={['host.disk_read_bps', 'host.disk_write_bps']} pick={DISK_PICK} mode="line" yMin={0} yFloor={1_048_576} height={x ? 300 : 84} ariaLabel="Disk reads and writes over time" />
          </div>
        </div>
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ network

const NET_PICK = [
  { key: 'host.net_rx_bps', label: 'Received', color: 'var(--mp-series-5)' },
  { key: 'host.net_tx_bps', label: 'Sent', color: 'var(--mp-series-1)' },
] as const;

export function NetworkPanel({ order }: { order?: number }) {
  const n = useMon((m) => m.snapshot?.host.net ?? null);
  if (!n) return null;
  return (
    <Panel icon={<Network size={17} />} iconTone="ice" title="Network" subtitle={n.interfaces.length ? `Traffic on ${n.interfaces.map((i) => i.name).join(', ')}` : "Traffic on the host's network cards"} span={4} order={order}>
      {(x) => (
        <div className="mon-stack mon-stack--tight">
          <div className="mon-net">
            <div className="mon-net__dir mon-net__dir--rx">
              <span className="mon-net__icon" aria-hidden><ArrowDown size={16} /></span>
              <div>
                <b className="mp-num">{n.rx_bps == null ? DASH : rate(n.rx_bps)}</b>
                <span>received</span>
              </div>
            </div>
            <div className="mon-net__dir mon-net__dir--tx">
              <span className="mon-net__icon" aria-hidden><ArrowUp size={16} /></span>
              <div>
                <b className="mp-num">{n.tx_bps == null ? DASH : rate(n.tx_bps)}</b>
                <span>sent</span>
              </div>
            </div>
          </div>
          <MetricChart metrics={['host.net_rx_bps', 'host.net_tx_bps']} pick={NET_PICK} mode="area" yMin={0} yFloor={102_400} height={x ? 360 : 150} ariaLabel="Network traffic over time" />
        </div>
      )}
    </Panel>
  );
}
