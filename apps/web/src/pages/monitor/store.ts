// Monitor page plumbing: selector subscriptions over the app's one live monitor stream, the metric catalogue, the
// page-wide time range, and one data hook that serves every chart either from the live ring or from
// `/api/monitor/series` (batched: every chart of the page shares a request per time window).
import { createContext, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { createColorMap } from '@moonpie/ui/charts';
import { formatBytes, formatDuration, formatMb, formatNumber, formatSeconds, formatTokPerSec, formatWatts } from '@moonpie/ui';
import { api, getMonitorState, metricOfKey, seedMonitorHistory, shareStructure, subscribeMonitor, useMonitorKeepAlive } from '../../api';
import type { MetricDef, MonitorCatalogue, MonitorSection, MonitorSeriesResponse, MonitorSnapshot, MonitorState } from '../../api';

/** What an unknown reading looks like everywhere on the page (the server sends `null` for "I do not know"). */
export const DASH = '—';

/** Format `v` with `f`, or a dash when the server did not know the value. */
export function orDash<T>(v: T | null | undefined, f: (v: T) => string): string {
  return v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v)) ? DASH : f(v);
}

/** Server times are epoch seconds; the formatters and charts take milliseconds. */
export const ms = (seconds: number): number => seconds * 1000;

// ------------------------------------------------------------------ colours

/** One colour per model id for the whole page. Seeded from the first snapshot so the order is the server's order. */
export const colorFor = createColorMap();
let seeded = false;
function seedColors(s: MonitorSnapshot): void {
  if (seeded) return;
  seeded = true;
  for (const q of s.queues) colorFor(q.model);
  for (const r of s.pool.replicas) colorFor(r.model);
}

export const GPU_COLORS = ['var(--mp-series-1)', 'var(--mp-series-3)', 'var(--mp-series-5)', 'var(--mp-series-6)', 'var(--mp-series-2)', 'var(--mp-series-4)', 'var(--mp-series-7)', 'var(--mp-series-8)'];
export const gpuColor = (i: number): string => GPU_COLORS[i % GPU_COLORS.length] as string;

// ------------------------------------------------------------------ selector subscriptions

/** False inside a panel that is scrolled out of view: its live subscriptions hold their last value, so it costs nothing per frame. */
export const LiveContext = createContext(true);

/** True while the surrounding panel is on screen. Use it to stop polling for panels nobody is looking at. */
export const useLive = (): boolean => useContext(LiveContext);

/**
 * Subscribe to a slice of the live monitor. The component re-renders only when the selected value changes, so return a
 * primitive or a whole section (sections a frame did not carry keep their identity).
 * Off screen (see `LiveContext`) the last value is kept; the fresh one is read as soon as the panel scrolls back in.
 */
export function useMon<T>(selector: (m: MonitorState) => T): T {
  const visible = useContext(LiveContext);
  const sel = useRef(selector);
  sel.current = selector;
  const last = useRef<{ v: T } | null>(null);
  const get = (): T => {
    if (visible || !last.current) last.current = { v: sel.current(getMonitorState()) };
    return last.current.v;
  };
  return useSyncExternalStore(subscribeMonitor, get, get);
}

/** One top-level section of the snapshot (`gpus`, `pool`, …), or null before the first snapshot. */
export function useSection<K extends MonitorSection>(name: K): MonitorSnapshot[K] | null {
  return useMon((m) => (m.snapshot ? m.snapshot[name] : null));
}

export const getMonitor = getMonitorState;
export const onMonitor = subscribeMonitor;

// ------------------------------------------------------------------ catalogue

export interface Catalogue {
  loaded: boolean;
  failed: boolean;
  defs: ReadonlyMap<string, MetricDef>;
  raw: MonitorCatalogue | null;
}
const NO_DEFS: ReadonlyMap<string, MetricDef> = new Map();
let catalogueDefs: ReadonlyMap<string, MetricDef> | null = null;
let catalogue: Catalogue = { loaded: false, failed: false, defs: NO_DEFS, raw: null };
let catalogueLoading: Promise<void> | null = null;
let catalogueAt = 0;
const catalogueListeners = new Set<() => void>();
const subscribeCatalogue = (fn: () => void): (() => void) => {
  catalogueListeners.add(fn);
  return () => catalogueListeners.delete(fn);
};

/** Fetch the catalogue unless a fresh copy is here (it only changes when a module registers a metric source). */
function loadCatalogue(maxAgeMs = 300_000): void {
  if (catalogueLoading || (catalogue.loaded && Date.now() - catalogueAt < maxAgeMs)) return;
  catalogueLoading = api.monitor
    .catalogue()
    .then(
      (raw) => {
        const defs = new Map(raw.metrics.map((m) => [m.name, m]));
        catalogueDefs = defs;
        catalogueAt = Date.now();
        catalogue = { loaded: true, failed: false, defs, raw };
        flushSeries();
      },
      () => {
        if (!catalogue.loaded) catalogue = { ...catalogue, failed: true };
      },
    )
    .finally(() => {
      catalogueLoading = null;
      for (const fn of [...catalogueListeners]) fn();
    });
}

/** `GET /api/monitor/catalogue`: which metrics this server records, with unit and description. One copy for the page. */
export function useCatalogue(): Catalogue {
  return useSyncExternalStore(subscribeCatalogue, () => catalogue, () => catalogue);
}

/** A y-axis / tooltip formatter for a catalogue unit. */
export function unitFormat(unit: string | undefined): (v: number) => string {
  switch (unit) {
    case '%': return (v) => `${Math.round(v)}%`;
    case 'MiB': return (v) => formatMb(v, v >= 10_240 ? 0 : 1);
    case '°C': return (v) => `${Math.round(v)}°`;
    case 'W': return (v) => formatWatts(v);
    case 'B/s': return (v) => `${formatBytes(v)}/s`;
    case 'tok/s': return (v) => formatTokPerSec(v);
    case 'ms': return (v) => formatDuration(v);
    case 's': return (v) => formatSeconds(v);
    case 'ratio': return (v) => `${Math.round(v * 100)}%`;
    case 'load': return (v) => v.toFixed(1);
    default: return (v) => formatNumber(v, v < 10 ? 1 : 0);
  }
}

// ------------------------------------------------------------------ time range

export const RANGES = [
  { id: 'live', label: 'Live', long: 'Live, last 10 minutes', ms: 600_000, refreshMs: 0 },
  { id: '1h', label: '1h', long: 'Last hour', ms: 3_600_000, refreshMs: 30_000 },
  { id: '6h', label: '6h', long: 'Last 6 hours', ms: 21_600_000, refreshMs: 60_000 },
  { id: '24h', label: '24h', long: 'Last 24 hours', ms: 86_400_000, refreshMs: 300_000 },
  { id: '7d', label: '7d', long: 'Last 7 days', ms: 604_800_000, refreshMs: 900_000 },
  { id: '30d', label: '30d', long: 'Last 30 days', ms: 2_592_000_000, refreshMs: 1_800_000 },
] as const;
export type RangeId = (typeof RANGES)[number]['id'];
export const rangeMeta = (id: RangeId) => RANGES.find((r) => r.id === id) ?? RANGES[0];
export const LIVE_WINDOW_MS = RANGES[0].ms;

export interface Zoom {
  from: number;
  to: number;
}
export interface RangeState {
  range: RangeId;
  /** Brushed sub-range while not live (epoch ms). */
  zoom: Zoom | null;
  setZoom: (z: Zoom | null) => void;
  /** End of the window for non-live ranges (epoch ms), snapped to the range's refresh period so every chart shares one request. */
  anchor: number;
}
export const RangeContext = createContext<RangeState>({ range: 'live', zoom: null, setZoom: () => {}, anchor: 0 });
export const useRange = (): RangeState => useContext(RangeContext);

/** The window a non-live range (or a zoom) asks the server for, in epoch SECONDS, with about 300 buckets. */
export function seriesWindow(r: RangeState): { from: number; to: number; step: number; key: string } | null {
  if (r.range === 'live') return null;
  const to = Math.floor((r.zoom ? r.zoom.to : r.anchor) / 1000);
  const from = Math.floor((r.zoom ? r.zoom.from : r.anchor - rangeMeta(r.range).ms) / 1000);
  const step = Math.max(5, Math.round((to - from) / 300));
  return { from, to: Math.max(to, from + step), step, key: `${from}:${to}:${step}` };
}

// ------------------------------------------------------------------ series cache (one request per window)

export interface MetricLine {
  /** `gpu.temp_c{gpu=0}`: the server's series key. */
  key: string;
  metric: string;
  labels: Record<string, string>;
  label: string;
  /** Aligned with the data's `times`; a missing reading is NaN. */
  data: ArrayLike<number>;
}

interface WindowEntry {
  from: number;
  to: number;
  step: number;
  /** Metric → its answer. A metric with no stored sample has an entry with no lines. */
  done: Map<string, { times: Float64Array; stepS: number; lines: MetricLine[] }>;
  wanted: Set<string>;
  inflight: Set<string>;
  failed: Set<string>;
  controllers: Set<AbortController>;
  version: number;
  used: number;
}

const windows = new Map<string, WindowEntry>();
const seriesListeners = new Set<() => void>();
let seriesVersion = 0;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let useCounter = 0;
/** Number of `/api/monitor/series` requests sent since the page loaded (for the perf script and tests). */
export const seriesStats = { requests: 0 };
const MAX_WINDOWS = 6;
/** The server takes at most 16 metrics in one series request. */
const SERIES_BATCH = 16;

const subscribeSeries = (fn: () => void): (() => void) => {
  seriesListeners.add(fn);
  return () => seriesListeners.delete(fn);
};
const notifySeries = (): void => {
  seriesVersion++;
  for (const fn of [...seriesListeners]) fn();
};

export function labelOfLine(metric: string, labels: Record<string, string>): string {
  if (labels['gpu'] !== undefined) return `GPU ${labels['gpu']}`;
  if (labels['socket'] !== undefined) return `CPU ${labels['socket']}`;
  const first = Object.values(labels)[0];
  if (first !== undefined) return first;
  return catalogueDefs?.get(metric)?.description ?? metric;
}

function entryFor(w: { from: number; to: number; step: number; key: string }): WindowEntry {
  let e = windows.get(w.key);
  if (!e) {
    e = { from: w.from, to: w.to, step: w.step, done: new Map(), wanted: new Set(), inflight: new Set(), failed: new Set(), controllers: new Set(), version: 0, used: 0 };
    windows.set(w.key, e);
    if (windows.size > MAX_WINDOWS) {
      const oldest = [...windows.entries()].sort((a, b) => a[1].used - b[1].used)[0];
      if (oldest && oldest[1] !== e) {
        for (const c of oldest[1].controllers) c.abort();
        windows.delete(oldest[0]);
      }
    }
  }
  e.used = ++useCounter;
  return e;
}

/** Ask for metrics of a window. Requests made in the same moment (every chart of the page mounts together) become ONE request. */
function wantSeries(e: WindowEntry, metrics: readonly string[]): void {
  let added = false;
  for (const m of metrics) {
    if (e.done.has(m) || e.inflight.has(m) || e.failed.has(m) || e.wanted.has(m)) continue;
    e.wanted.add(m);
    added = true;
  }
  if (added && !flushTimer) flushTimer = setTimeout(flushSeries, 25);
}

function flushSeries(): void {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  const defs = catalogueDefs;
  // The server refuses a request that names a metric it does not have, so nothing is sent before the catalogue is known.
  if (!defs) return;
  for (const [key, e] of windows) {
    if (e.wanted.size === 0) continue;
    const all = [...e.wanted].filter((m) => defs.has(m));
    for (const m of e.wanted) if (!defs.has(m)) e.failed.add(m);
    e.wanted.clear();
    for (let i = 0; i < all.length; i += SERIES_BATCH) fetchSeries(key, e, all.slice(i, i + SERIES_BATCH));
  }
}

/**
 * Stored samples are sparser than a fine step (fast metrics every 5 to 6 s, slow ones every 30 s), which would leave
 * empty buckets between two real samples. Carry a value forward across at most one storage interval; anything longer
 * is a real gap (the server was down, the sensor was missing) and stays a gap.
 */
function bridgeCadence(values: readonly (number | null)[], metric: string, stepS: number): Float32Array {
  const def = catalogueDefs?.get(metric);
  const c = catalogue.raw?.cadence;
  const everyS = def?.cadence === 'slow' ? (c?.slow_store_interval_s ?? 30) : Math.max(c?.store_interval_s ?? 5, 6);
  const maxFill = Math.max(0, Math.ceil((everyS * 1.6) / Math.max(1, stepS)) - 1);
  const out = new Float32Array(values.length);
  let last = NaN;
  let run = 0;
  for (let i = 0; i < out.length; i++) {
    const v = values[i];
    if (v !== null && v !== undefined) {
      last = v;
      run = 0;
      out[i] = v;
    } else out[i] = ++run <= maxFill ? last : NaN;
  }
  return out;
}

function fetchSeries(key: string, e: WindowEntry, list: string[]): void {
  for (const m of list) e.inflight.add(m);
  const controller = new AbortController();
  e.controllers.add(controller);
  seriesStats.requests++;
  api.monitor
    .series({ metric: list.join(','), from: e.from, to: e.to, step: e.step }, { signal: controller.signal })
    .then(
      (d) => {
        const times = Float64Array.from(d.times, (t) => t * 1000);
        for (const m of list) e.done.set(m, { times, stepS: d.step_s, lines: [] });
        for (const line of d.series) {
          const data = bridgeCadence(line.avg, line.metric, d.step_s);
          e.done.get(line.metric)?.lines.push({ key: line.key, metric: line.metric, labels: line.labels, label: labelOfLine(line.metric, line.labels), data });
        }
      },
      () => {
        if (!controller.signal.aborted) for (const m of list) e.failed.add(m);
      },
    )
    .finally(() => {
      e.controllers.delete(controller);
      for (const m of list) e.inflight.delete(m);
      e.version++;
      if (windows.get(key) === e) notifySeries();
    });
}

/** Drop failed answers so the next render asks again (the Retry button of a failed chart). */
export function retrySeries(): void {
  for (const e of windows.values()) e.failed.clear();
  notifySeries();
}

// ------------------------------------------------------------------ live backfill

/** Metrics the live charts draw. Their last ten minutes are fetched once when the page opens, so "Live" starts full. */
const LIVE_BACKFILL = [
  'gpu.util_pct', 'gpu.vram_used_mb', 'gpu.temp_c', 'gpu.power_w', 'gpu.fan_pct', 'host.cpu_pct', 'host.load1', 'host.ram_used_mb', 'host.net_rx_bps', 'host.net_tx_bps',
  'host.disk_read_bps', 'host.disk_write_bps', 'power.total_w', 'power.wall_w', 'power.gpus_w', 'power.cpu_w', 'power.dram_w', 'power.other_w', 'llm.tokens_in_per_s',
  'llm.tokens_out_per_s', 'llm.slots_busy', 'llm.ttft_ms_p50', 'llm.ttft_ms_p95', 'llm.requests_per_min', 'llm.errors_per_min', 'queue.waiting', 'queue.running', 'fleet.tokens_per_s',
];
let backfilled = false;

/** Mount once at the top of the page: keeps the stream open, seeds colours, and backfills the live ring once. */
export function useMonitorPage(): Catalogue {
  useMonitorKeepAlive();
  const cat = useCatalogue();
  useEffect(() => {
    loadCatalogue();
    const id = setInterval(() => {
      if (!document.hidden) loadCatalogue();
    }, 300_000);
    return () => clearInterval(id);
  }, []);
  const hasData = useMon((m) => !!m.snapshot);
  useEffect(() => {
    const s = getMonitorState().snapshot;
    if (s) seedColors(s);
    if (!hasData || !cat.loaded || backfilled) return;
    backfilled = true;
    const metrics = LIVE_BACKFILL.filter((m) => cat.defs.has(m));
    // One absolute window for every batch, so their bucket times are identical and they merge into one seed.
    const to = Math.floor(s?.time ?? Date.now() / 1000);
    const from = to - LIVE_WINDOW_MS / 1000;
    const batches: Promise<MonitorSeriesResponse>[] = [];
    for (let i = 0; i < metrics.length; i += SERIES_BATCH) {
      seriesStats.requests++;
      batches.push(api.monitor.series({ metric: metrics.slice(i, i + SERIES_BATCH).join(','), from, to, step: 5 }));
    }
    Promise.all(batches).then(
      (parts) => {
        const first = parts[0];
        if (!first) return;
        const series = parts.flatMap((p) => (p.times.length === first.times.length ? p.series : []));
        seedMonitorHistory({ ...first, series: series.map((l) => ({ ...l, avg: Array.from(bridgeCadence(l.avg, l.metric, first.step_s), (v) => (Number.isFinite(v) ? v : null)) })) });
      },
      () => {
        backfilled = false;
      },
    );
  }, [hasData, cat.loaded, cat.defs]);
  return cat;
}

// ------------------------------------------------------------------ metric data

export interface MetricData {
  /** Epoch ms, aligned with every line. */
  times: ArrayLike<number>;
  lines: MetricLine[];
  /** Changes whenever the data does (the arrays of the live ring are reused). */
  version: number;
  live: boolean;
  loading: boolean;
  failed: boolean;
  /** Requested metrics the server's catalogue does not have. */
  missing: string[];
  /** Unit of the first requested metric that the catalogue knows. */
  unit: string | undefined;
  /** Visible window, epoch ms (0 while live: the chart scrolls). */
  from: number;
  to: number;
  stepS: number;
}

const EMPTY: number[] = [];
const NO_LINES: MetricLine[] = [];

function parseLabels(key: string): Record<string, string> {
  const i = key.indexOf('{');
  const out: Record<string, string> = {};
  if (i < 0) return out;
  for (const pair of key.slice(i + 1, -1).split(',')) {
    const eq = pair.indexOf('=');
    if (eq > 0) out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

/**
 * One or more catalogue metrics for the page's current range. Live: the in-memory ring of the stream. Otherwise the
 * stored series of the window (kept on screen while the next window loads). Metrics the catalogue lacks are reported
 * in `missing` and never requested.
 */
export function useMetric(metric: string | readonly string[], opts: { enabled?: boolean } = {}): MetricData {
  const rangeState = useRange();
  const cat = useCatalogue();
  const enabled = opts.enabled !== false;
  const metricKey = typeof metric === 'string' ? metric : metric.join(',');
  const metrics = useMemo(() => metricKey.split(','), [metricKey]);
  const live = rangeState.range === 'live';
  const win = useMemo(() => seriesWindow(rangeState), [rangeState]);
  // Live: follow the ring's version (held while the panel is off screen). Ranged: follow the series cache.
  const liveVersion = useMon((m) => (live && enabled ? m.history.version : -1));
  const rangedVersion = useSyncExternalStore(subscribeSeries, () => (live ? 0 : seriesVersion), () => 0);
  const missing = useMemo(() => (cat.loaded ? metrics.filter((m) => !cat.defs.has(m)) : []), [cat.loaded, cat.defs, metrics]);
  const unit = metrics.map((m) => cat.defs.get(m)?.unit).find((u) => u !== undefined);

  useEffect(() => {
    if (live || !enabled || !win) return;
    wantSeries(entryFor(win), metrics);
  }, [live, enabled, win, metrics, rangedVersion]);

  const lastGood = useRef<{ times: ArrayLike<number>; lines: MetricLine[]; stepS: number } | null>(null);
  const liveLines = useRef<{ sig: string; lines: MetricLine[] }>({ sig: '', lines: NO_LINES });

  if (live) {
    lastGood.current = null;
    const h = getMonitorState().history;
    if (!enabled || liveVersion < 0) return { times: EMPTY, lines: NO_LINES, version: 0, live: true, loading: false, failed: false, missing, unit, from: 0, to: 0, stepS: 2 };
    const keys: string[] = [];
    for (const m of metrics) for (const k of h.keys(m)) keys.push(k);
    const lines = keys.map((key): MetricLine => {
      const labels = parseLabels(key);
      const m = metricOfKey(key);
      return { key, metric: m, labels, label: labelOfLine(m, labels), data: h.get(key) ?? EMPTY };
    });
    liveLines.current = { sig: keys.join('|'), lines };
    return { times: h.times, lines, version: liveVersion, live: true, loading: h.length === 0, failed: false, missing, unit, from: 0, to: 0, stepS: 2 };
  }

  const e = win ? windows.get(win.key) : undefined;
  let ranged: { times: ArrayLike<number>; lines: MetricLine[]; stepS: number } | null = null;
  let pending = false;
  let failed = false;
  if (e) {
    const parts = metrics.filter((m) => !missing.includes(m)).map((m) => e.done.get(m));
    pending = parts.some((p) => !p) && !metrics.some((m) => e.failed.has(m));
    failed = metrics.some((m) => e.failed.has(m) && cat.defs.has(m));
    const first = parts.find((p) => p);
    if (first && !pending) ranged = { times: first.times, stepS: first.stepS, lines: parts.flatMap((p) => (p && p.times.length === first.times.length ? p.lines : [])) };
  } else pending = cat.loaded ? metrics.length > missing.length : true;
  if (ranged) lastGood.current = ranged;
  const shown = ranged ?? lastGood.current;
  return {
    times: shown?.times ?? EMPTY,
    lines: shown?.lines ?? NO_LINES,
    version: (e?.version ?? 0) * 1000 + rangedVersion,
    live: false,
    loading: !shown && pending,
    failed: !shown && failed,
    missing,
    unit,
    from: win ? win.from * 1000 : 0,
    to: win ? win.to * 1000 : 0,
    stepS: shown?.stepS ?? win?.step ?? 60,
  };
}

/** Sum of every line of a metric (total VRAM, total queue depth) as one array, rebuilt only when the data changes. */
export function useSummed(d: MetricData): number[] {
  const buf = useRef<{ v: number; n: number; arr: number[] }>({ v: -1, n: -1, arr: [] });
  const b = buf.current;
  if (b.v !== d.version || b.n !== d.times.length) {
    b.v = d.version;
    b.n = d.times.length;
    b.arr.length = 0;
    for (let i = 0; i < d.times.length; i++) {
      let s = 0;
      let any = false;
      for (const l of d.lines) {
        const v = l.data[i] as number;
        if (Number.isFinite(v)) {
          s += v;
          any = true;
        }
      }
      b.arr.push(any ? s : NaN);
    }
  }
  return b.arr;
}

export const lineOf = (d: MetricData, key: string): ArrayLike<number> => d.lines.find((l) => l.key === key)?.data ?? EMPTY;

/** True when at least one sample of the line is a real reading. */
export function hasReadings(data: ArrayLike<number>): boolean {
  for (let i = data.length - 1; i >= 0; i--) if (Number.isFinite(data[i] as number)) return true;
  return false;
}

/**
 * The latest answer of a polled route, with every part that did not change replaced by the object from the previous
 * answer. A poll that returns the same rows keeps the same reference, so tables and memoised views do not re-render;
 * and while a new query loads (another range), the last answer stays on screen.
 */
export function useStable<T>(data: T | undefined): T | undefined {
  const ref = useRef<T | undefined>(undefined);
  if (data !== undefined && data !== ref.current) ref.current = ref.current === undefined ? data : shareStructure(ref.current, structuredCloneIfFrozen(data));
  return ref.current;
}

/** `shareStructure` writes shared parts into `next`; query results are plain JSON, so that is safe. */
function structuredCloneIfFrozen<T>(v: T): T {
  return Object.isFrozen(v) ? (JSON.parse(JSON.stringify(v)) as T) : v;
}
