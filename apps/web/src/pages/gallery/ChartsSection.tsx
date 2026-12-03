import { useEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play } from 'lucide-react';
import { Button, IconGpu, IconMemory, IconPower, IconQueue, IconSwap, IconTokens, StatusPill, formatMb, formatTokPerSec, formatWatts } from '@moonpie/ui';
import {
  ChartFrame, ChartLegend, ChartTooltip, GpuCard, HeatStrip, MemoryStack, ProgressRing, QueueLanes, RadialGauge, Sparkline, StackedBar,
  StackedBars, SwapTimeline, TimeSeries, createColorMap, seriesColor,
  type GpuCardData, type LegendItem, type QueueLane, type SwapSpan, type TimeRange,
} from '@moonpie/ui/charts';
import { Cell, SpecGrid, Specimen, Sub, useInView } from './kit';

/*
 * Local fake telemetry. This is the one place in the app where that is right: the gallery shows the chart kit on
 * its own, with no server. A seeded generator keeps every visit identical; it ticks at 1 Hz and stops while the
 * section is off screen or the tab is hidden.
 */
const MODELS = ['qwen', 'qwen-unc', 'trellis', 'flux', 'moss', 'wan', 'openjev'] as const;
const LABEL: Record<string, string> = { qwen: 'Qwen3.8 Standard', 'qwen-unc': 'Qwen3.8 Uncensored', trellis: 'TRELLIS.2', flux: 'FLUX.2 Klein', moss: 'MOSS-SFX', wan: 'Wan 2.2', openjev: 'OpenJev' };
const N = 600;

function makeRnd(seed: number): () => number {
  let s = seed >>> 0;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
}

interface Hist {
  version: number;
  times: number[];
  out: number[];
  inn: number[];
  wall: number[];
  gpuw: number[];
  cpuw: number[];
  q: number[];
  gpus: { util: number[]; temp: number[]; power: number[]; fan: number[] }[];
}

function pushSample(h: Hist, t: number, rnd: () => number): void {
  const k = t / 1000;
  const burst = Math.max(0, Math.sin(k / 37) + Math.sin(k / 11) * 0.5);
  h.times.push(t);
  h.out.push(90 + burst * 110 + rnd() * 25);
  h.inn.push(300 + burst * 900 + rnd() * 200);
  let gw = 0;
  h.gpus.forEach((g, i) => {
    const u = Math.min(100, Math.max(0, 35 + Math.sin(k / (19 + i * 7) + i) * 40 + burst * 20 + rnd() * 12));
    g.util.push(u);
    g.temp.push(48 + u * 0.36 + i * 1.5);
    g.power.push(45 + u * 1.35);
    g.fan.push(30 + u * 0.55);
    gw += 45 + u * 1.35;
  });
  const cpu = 95 + burst * 40 + rnd() * 8;
  h.gpuw.push(gw);
  h.cpuw.push(cpu);
  h.wall.push(gw + cpu + 110 + rnd() * 10);
  h.q.push(Math.round(burst * 9 + rnd() * 2));
  if (h.times.length > N) {
    for (const a of [h.times, h.out, h.inn, h.wall, h.gpuw, h.cpuw, h.q]) a.shift();
    for (const g of h.gpus) {
      g.util.shift();
      g.temp.shift();
      g.power.shift();
      g.fan.shift();
    }
  }
  h.version++;
}

function makeHist(rnd: () => number): Hist {
  const h: Hist = { version: 0, times: [], out: [], inn: [], wall: [], gpuw: [], cpuw: [], q: [], gpus: [0, 1, 2, 3].map(() => ({ util: [], temp: [], power: [], fan: [] })) };
  const now = Date.now();
  for (let i = N; i > 0; i--) pushSample(h, now - i * 1000, rnd);
  return h;
}

const PRIORITIES = ['interactive', 'standard', 'standard', 'batch'] as const;
function stepLanes(lanes: QueueLane[], rnd: () => number, nextId: () => string): QueueLane[] {
  return lanes.map((l, li) => {
    let jobs = l.jobs.map((j) => ({ ...j }));
    jobs = jobs.filter((j) => !(j.stage === 'running' && rnd() < 0.3));
    const cap = l.capacity ?? 1;
    for (const j of jobs) if (j.stage === 'loading' && rnd() < 0.6) j.stage = 'running';
    const busy = () => jobs.filter((j) => j.stage !== 'queued').length;
    for (const j of jobs) {
      if (j.stage !== 'queued') continue;
      if (busy() < cap) j.stage = li % 2 ? 'loading' : 'running';
      else j.waitS = (j.waitS ?? 0) + 1;
    }
    const rate = [0.9, 0.35, 0.3, 0.2, 0.05][li] ?? 0.2;
    while (rnd() < rate && jobs.length < 30) {
      jobs.push({ id: nextId(), stage: 'queued', priority: PRIORITIES[Math.floor(rnd() * 4)] ?? 'standard', waitS: 0, label: `key-${Math.floor(rnd() * 6)}` });
    }
    const queued = jobs.filter((j) => j.stage === 'queued');
    return { ...l, jobs, oldestWaitS: queued.reduce((m, j) => Math.max(m, j.waitS ?? 0), 0) };
  });
}

const last = (a: number[]): number => a[a.length - 1] ?? 0;
const HOURS = Array.from({ length: 24 }, (_, i) => `${String(i).padStart(2, '0')}:00`);

export default function ChartsSection() {
  const [ref, inView] = useInView<HTMLDivElement>('200px');
  const [paused, setPaused] = useState(false);
  const [, setTick] = useState(0);
  const [sel, setSel] = useState<TimeRange | null>(null);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());

  const sim = useRef<{ rnd: () => number; h: Hist; jid: number } | null>(null);
  if (!sim.current) {
    const rnd = makeRnd(7);
    sim.current = { rnd, h: makeHist(rnd), jid: 0 };
  }
  const { h, rnd } = sim.current;
  const colorFor = useMemo(() => createColorMap(MODELS), []);
  const [lanes, setLanes] = useState<QueueLane[]>(() => {
    const base: QueueLane[] = [
      { id: 'qwen', label: 'qwen3.8-27b', color: colorFor('qwen'), jobs: [], capacity: 8, note: <span>2 replicas</span> },
      { id: 'flux', label: 'FLUX.2 Klein', color: colorFor('flux'), jobs: [], capacity: 1 },
      { id: 'trellis', label: 'TRELLIS.2', color: colorFor('trellis'), jobs: [], capacity: 1 },
      { id: 'moss', label: 'MOSS-SoundEffect', color: colorFor('moss'), jobs: [], capacity: 2 },
      { id: 'wan', label: 'Wan 2.2 video', color: colorFor('wan'), jobs: [], capacity: 1 },
    ];
    // Warm the lanes up so the first paint already has traffic.
    let l = base;
    const s = sim.current!;
    for (let i = 0; i < 12; i++) l = stepLanes(l, s.rnd, () => `j${s.jid++}`);
    return l;
  });

  const running = inView && !paused;
  useEffect(() => {
    if (!running) return;
    const step = () => {
      if (document.hidden) return;
      const s = sim.current;
      if (!s) return;
      // Backfill the seconds missed while paused or off screen so the lines never show a straight gap.
      const now = Date.now();
      let t = Math.max(s.h.times[s.h.times.length - 1] ?? now - 1000, now - N * 1000);
      while (t + 1000 <= now) pushSample(s.h, (t += 1000), s.rnd);
      setLanes((l) => stepLanes(l, s.rnd, () => `j${s.jid++}`));
      setTick((t) => t + 1);
    };
    const id = window.setInterval(step, 1000);
    return () => window.clearInterval(id);
  }, [running]);

  const now = Date.now();
  const gpus: GpuCardData[] = h.gpus.map((g, i) => ({
    index: i,
    name: 'Tesla V100-SXM2 32GB',
    role: (['home', 'home', 'borrowed', 'switching'] as const)[i] ?? 'idle',
    roleLabel: ['Home · LLM', 'Home · 3D', 'Helping LLM', 'Switching'][i],
    util: last(g.util),
    vramUsedMb: [24800, 15600, 27100, 20100][i] ?? 0,
    vramTotalMb: 32768,
    residents: [
      [{ id: 'qwen', label: LABEL.qwen ?? '', vram_mb: 23900, kind: 'LLM', state: 'busy' as const }],
      [{ id: 'trellis', label: LABEL.trellis ?? '', vram_mb: 15200, kind: '3D', state: 'ready' as const }],
      [{ id: 'flux', label: LABEL.flux ?? '', vram_mb: 9800, kind: 'image', state: 'ready' as const }, { id: 'qwen', label: LABEL.qwen ?? '', vram_mb: 16900, kind: 'LLM', state: 'busy' as const }],
      [{ id: 'qwen-unc', label: LABEL['qwen-unc'] ?? '', vram_mb: 12400, kind: 'LLM', state: 'loading' as const }, { id: 'moss', label: LABEL.moss ?? '', vram_mb: 5200, kind: 'sound', state: 'ready' as const }, { id: 'openjev', label: 'OpenJev', vram_mb: 2500, state: 'external' as const }],
    ][i] ?? [],
    tempC: i === 2 ? 87 : last(g.temp),
    powerW: last(g.power),
    powerLimitW: 185,
    fanPct: i === 2 ? 100 : last(g.fan),
    throttled: i === 2,
    throttleReason: 'thermal',
    job: ['qwen3.8-27b · 3 of 4 slots · 142 tok/s', 'a3d_9f2c · sampling 61%', 'qwen3.8-27b replica 2 · 4 of 4 slots', 'Loading qwen3.8-27b-uncensored…'][i],
    history: g,
    version: h.version,
  }));
  const extraGpus: GpuCardData[] = [
    { index: 4, name: 'Tesla V100-SXM2 32GB', role: 'draining', util: 22, vramUsedMb: 9800, vramTotalMb: 32768, residents: [{ id: 'flux', label: LABEL.flux ?? '', vram_mb: 9800, kind: 'image', state: 'draining' }], tempC: 58, powerW: 96, powerLimitW: 185, fanPct: 41, job: 'Finishing 1 image job before the swap' },
    { index: 5, name: 'Tesla V100-SXM2 32GB', role: 'idle', util: 0, vramUsedMb: 310, vramTotalMb: 32768, residents: [], tempC: 34, powerW: 41, powerLimitW: 185, fanPct: 22 },
  ];

  const spans = useMemo<SwapSpan[]>(() => {
    const t = Date.now();
    const m = 60_000;
    const L = (id: string) => LABEL[id] ?? id;
    return [
      { gpu: 0, modelId: 'qwen', label: L('qwen'), from: t - 70 * m, to: null, loadMs: 40_000 },
      { gpu: 1, modelId: 'trellis', label: L('trellis'), from: t - 70 * m, to: t - 31 * m, unloadMs: 30_000 },
      { gpu: 1, modelId: 'wan', label: L('wan'), from: t - 30.5 * m, to: t - 14 * m, loadMs: 150_000, unloadMs: 40_000, cause: 'video job vid_31aa needed a pair', borrowed: true },
      { gpu: 1, modelId: 'trellis', label: L('trellis'), from: t - 13 * m, to: null, loadMs: 90_000, cause: 'home model returned' },
      { gpu: 2, modelId: 'flux', label: L('flux'), from: t - 70 * m, to: t - 31 * m },
      { gpu: 2, modelId: 'wan', label: L('wan'), from: t - 30.5 * m, to: t - 14 * m, loadMs: 150_000, unloadMs: 40_000, cause: 'video job vid_31aa needed a pair', borrowed: true },
      { gpu: 2, modelId: 'flux', label: L('flux'), from: t - 13.2 * m, to: null, loadMs: 50_000 },
      { gpu: 2, modelId: 'qwen', label: L('qwen'), from: t - 8 * m, to: null, loadMs: 45_000, cause: 'LLM queue deeper than free slots', borrowed: true },
      { gpu: 3, modelId: 'qwen-unc', label: L('qwen-unc'), from: t - 70 * m, to: t - 44 * m },
      { gpu: 3, modelId: 'moss', label: L('moss'), from: t - 52 * m, to: null, loadMs: 20_000 },
      { gpu: 3, modelId: 'qwen', label: L('qwen'), from: t - 43 * m, to: t - 22 * m, loadMs: 45_000, unloadMs: 15_000, borrowed: true, cause: 'LLM queue deeper than free slots' },
      { gpu: 3, modelId: 'qwen-unc', label: L('qwen-unc'), from: t - 1.5 * m, to: null, loadMs: 80_000, cause: 'request for qwen3.8-27b-uncensored' },
    ];
  }, []);
  const usage = useMemo(() => {
    const r = makeRnd(41);
    return ['Desktop app', 'CI batch', 'Game tools', 'Web chat'].map((label, s) => ({ id: label, label, data: HOURS.map((_, i) => Math.round((Math.sin(i / 3 + s) + 1.3) * (60 - s * 11) * 1000 * (0.6 + r() * 0.8))) }));
  }, []);

  const legendItems: LegendItem[] = MODELS.slice(0, 5).map((m, i) => ({ id: m, label: LABEL[m] ?? m, color: colorFor(m), value: formatMb([40800, 12400, 15200, 9800, 5200][i] ?? 0), hidden: hidden.has(m) }));
  const toggle = (id: string) => setHidden((s) => {
    const n = new Set(s);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    return n;
  });

  return (
    <div ref={ref} className="gal-charts">
      <Sub title="Live feed" note={running ? 'Ticking once a second' : paused ? 'Paused by you' : 'Paused while off screen'}>
        <StatusPill status={running ? 'live' : 'paused'} size="sm" />
        <Button size="sm" aria-pressed={paused} icon={paused ? <Play size={13} aria-hidden /> : <Pause size={13} aria-hidden />} onClick={() => setPaused((p) => !p)}>
          {paused ? 'Resume' : 'Pause'}
        </Button>
      </Sub>

      <div className="gal-chartgrid">
        <ChartFrame className="gal-c8" title="TimeSeries · area, live, brush" subtitle="Output tokens per second. Drag to select a range, double-click to clear" icon={<IconTokens size={18} />} value={formatTokPerSec(last(h.out))} onExpand={() => {}}>
          <TimeSeries live={running} windowMs={180_000} times={h.times} version={h.version} mode="area" unit="tok/s" height={220}
            series={[{ id: 'out', label: 'Output', data: h.out }]} ariaLabel="LLM output tokens per second" brush onBrush={setSel} selection={sel} />
        </ChartFrame>
        <ChartFrame className="gal-c4" title="RadialGauge · ProgressRing · Sparkline" subtitle="Thresholds switch the arc to a status colour">
          <div className="gal-gauges">
            <RadialGauge value={last(h.gpus[0]?.util ?? [])} unit="%" label="GPU load" size={120} ticks={20} />
            <RadialGauge value={84} unit="°" label="Hottest" size={96} warnAt={78} dangerAt={86} min={20} max={100} color="var(--mp-series-3)" />
            <RadialGauge value={93} unit="%" label="Context" size={96} warnAt={75} dangerAt={90} />
          </div>
          <div className="gal-rings">
            <Cell label="indeterminate"><ProgressRing /></Cell>
            <Cell label="35%"><ProgressRing value={0.35} size={28} /></Cell>
            <Cell label="with label"><ProgressRing value={0.72} size={44} thickness={4}>72</ProgressRing></Cell>
            <div className="gal-kpi">
              <span className="mp-eyebrow">Queue depth</span>
              <b className="mp-num">{last(h.q)}</b>
              <Sparkline data={h.q} version={h.version} color="var(--mp-series-6)" height={30} area dot pulse ariaLabel="Queue depth, last ten minutes" />
            </div>
          </div>
        </ChartFrame>

        <ChartFrame className="gal-c6" title="TimeSeries · line" subtitle="Wall, GPUs and CPU power; one y axis, always" icon={<IconPower size={18} />} value={formatWatts(last(h.wall))}>
          <TimeSeries live={running} windowMs={300_000} times={h.times} version={h.version} mode="line" yFormat={formatWatts} height={170}
            series={[{ id: 'wall', label: 'Wall', data: h.wall, color: 'var(--mp-series-6)' }, { id: 'gpus', label: 'GPUs', data: h.gpuw, color: 'var(--mp-series-1)' }, { id: 'cpu', label: 'CPU', data: h.cpuw, color: 'var(--mp-series-3)' }]} ariaLabel="Power draw in watts" />
          <div className="gal-vgap" />
          <StackedBar format={formatWatts} labels height={18} ariaLabel="Power breakdown" segments={[
            { id: 'g', label: 'GPUs', value: last(h.gpuw), color: 'var(--mp-series-1)' },
            { id: 'c', label: 'CPU', value: last(h.cpuw), color: 'var(--mp-series-3)' },
            { id: 'd', label: 'DRAM', value: 38, color: 'var(--mp-series-5)' },
            { id: 'o', label: 'Other', value: 72, color: 'var(--mp-series-other)' },
          ]} />
        </ChartFrame>
        <ChartFrame className="gal-c6" title="TimeSeries · stacked · HeatStrip" subtitle="GPU utilisation, last two minutes and last 60 seconds per card" icon={<IconGpu size={18} />}>
          <TimeSeries live={running} windowMs={120_000} times={h.times} version={h.version} mode="stacked" height={170} unit="%"
            series={h.gpus.map((g, i) => ({ id: `g${i}`, label: `GPU ${i}`, data: g.util }))} ariaLabel="GPU utilisation, stacked" />
          <div className="gal-vgap" />
          <HeatStrip rows={h.gpus.map((g, i) => ({ id: `g${i}`, label: `GPU ${i}`, values: g.util }))} version={h.version} columns={60} format={(v) => `${Math.round(v)}%`} ariaLabel="GPU utilisation heat" />
        </ChartFrame>

      </div>

      <Sub title="GpuCard" note="Home (0, 1), borrowed and throttled at 87 °C (2), switching with a loading model and an external tenant (3), draining (4), idle and empty (5)" />
      <div className="gal-chartgrid">
        {[...gpus, ...extraGpus].map((g) => (
          <div className="gal-c4 gal-gpu" key={g.index}>
            <GpuCard data={g} colorFor={colorFor} />
          </div>
        ))}
      </div>

      <Sub title="Queues, memory and history" />
      <div className="gal-chartgrid">
        <ChartFrame className="gal-c7" title="QueueLanes" subtitle="Jobs flow waiting, loading, running. Class is a shape and a letter, never colour alone" icon={<IconQueue size={18} />}>
          <QueueLanes lanes={lanes} />
        </ChartFrame>
        <ChartFrame className="gal-c5" title="MemoryStack · StackedBar" subtitle="Host memory by model: pinned, process and page cache" icon={<IconMemory size={18} />}>
          <MemoryStack colorFor={colorFor} totalMb={257_000} otherMb={14_200} pageCacheMb={41_000} freeMb={66_000} swapUsedMb={512}
            models={[
              { id: 'qwen', label: LABEL.qwen ?? '', pinned_mb: 17_800, rss_mb: 6_200, cache_mb: 16_900, where: 'GPU 0, GPU 2' },
              { id: 'qwen-unc', label: LABEL['qwen-unc'] ?? '', pinned_mb: 0, rss_mb: 4_100, cache_mb: 16_900, where: 'GPU 3' },
              { id: 'wan', label: LABEL.wan ?? '', pinned_mb: 0, rss_mb: 2_000, cache_mb: 28_000 },
              { id: 'trellis', label: LABEL.trellis ?? '', pinned_mb: 4_000, rss_mb: 11_300, cache_mb: 9_000, where: 'GPU 1' },
              { id: 'flux', label: LABEL.flux ?? '', pinned_mb: 2_000, rss_mb: 7_400, cache_mb: 8_100, where: 'GPU 2' },
              { id: 'moss', label: LABEL.moss ?? '', pinned_mb: 0, rss_mb: 3_300, cache_mb: 2_800, where: 'GPU 3' },
            ]} />
          <div className="gal-vgap" />
          <StackedBar ariaLabel="VRAM by model" format={(v) => formatMb(v)} total={131072} legendExtra="of 128 GiB"
            segments={MODELS.slice(0, 5).map((m, i) => ({ id: m, label: LABEL[m] ?? m, value: [40800, 12400, 15200, 9800, 5200][i] ?? 0, color: colorFor(m) }))} />
        </ChartFrame>

        <ChartFrame className="gal-c12" title="SwapTimeline" subtitle="Which model held which card over the last 70 minutes. Hatching marks a borrowed card" icon={<IconSwap size={18} />}>
          <SwapTimeline gpus={[0, 1, 2, 3].map((index) => ({ index }))} spans={spans} from={now - 70 * 60_000} to={now} live={running} colorFor={colorFor} />
        </ChartFrame>
        <ChartFrame className="gal-c12" title="StackedBars" subtitle="Tokens per hour by API key, last 24 hours">
          <StackedBars categories={HOURS} series={usage} height={220} ariaLabel="Tokens per hour by API key" />
        </ChartFrame>
      </div>

      <Sub title="Chart furniture" />
      <SpecGrid min={320}>
        <Specimen name="ChartLegend" note="toggle buttons · values in ink, never in the series colour" span={2} layout="stack">
          <ChartLegend items={legendItems} onToggle={toggle} />
          <ChartLegend compact align="between" items={[
            { id: 'solid', label: 'Solid', color: seriesColor(0) },
            { id: 'soft', label: 'Soft', color: seriesColor(0), variant: 'soft' },
            { id: 'hatch', label: 'Hatch', color: seriesColor(0), variant: 'hatch' },
            { id: 'line', label: 'Line', color: seriesColor(0), variant: 'line' },
          ]} />
        </Specimen>
        <Specimen name="ChartTooltip" note="pinned open for the specimen" layout="flush">
          <div className="mp-ch-root gal-tipstage">
            <ChartTooltip x={16} y={134} visible title="14:32:08" rows={[
              { label: 'Output', value: '142 tok/s', color: seriesColor(0), emphasis: true },
              { label: 'Input', value: '1.2k tok/s', color: seriesColor(2) },
              { label: 'Borrowed', value: 'GPU 2', color: seriesColor(4), variant: 'hatch' },
            ]} />
          </div>
        </Specimen>
        <Specimen name="Sparkline" note="line, area, dot, min and max" span={2} layout="stack">
          <div className="gal-sparks">
            <Cell label="line"><Sparkline data={h.out} version={h.version} height={36} ariaLabel="Output tokens" /></Cell>
            <Cell label="area · dot · pulse"><Sparkline data={h.gpus[1]?.util ?? []} version={h.version} height={36} area dot pulse color="var(--mp-series-5)" ariaLabel="GPU 1 load" /></Cell>
            <Cell label="fixed 0 to 100"><Sparkline data={h.gpus[3]?.util ?? []} version={h.version} height={36} min={0} max={100} area color="var(--mp-series-4)" maxPoints={90} ariaLabel="GPU 3 load" /></Cell>
          </div>
        </Specimen>
        <Specimen name="seriesColor(i) · createColorMap()" note="slot order is fixed" layout="stack">
          <div className="gal-slots">
            {Array.from({ length: 9 }, (_, i) => (
              <span key={i} style={{ background: seriesColor(i) }} title={i < 8 ? `seriesColor(${i})` : 'Other'}><i className="mp-num">{i < 8 ? i + 1 : '+'}</i></span>
            ))}
          </div>
          <p className="gal-usage">A model keeps its slot on every chart of a page. Give <code>createColorMap</code> the known ids up front; a ninth entity folds into Other.</p>
        </Specimen>
      </SpecGrid>
    </div>
  );
}
