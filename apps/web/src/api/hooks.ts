/** Tiny React data hooks with no dependencies beyond React, plus the shared monitor subscription. */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { api } from './client';
import { isAbortError, retryDelayMs } from './http';
import type { MonitorAlert, MonitorSeriesResponse, MonitorSnapshot } from './types';
import type { MonitorStreamEvent } from './endpoints/monitor';

// ---------------------------------------------------------------- tiny store

interface Store<S> {
  get(): S;
  set(next: S): void;
  subscribe(fn: () => void): () => void;
}

function createStore<S>(initial: S): Store<S> {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set(next) {
      if (Object.is(next, state)) return;
      state = next;
      for (const fn of [...listeners]) fn();
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

const isHidden = (): boolean => typeof document !== 'undefined' && document.hidden;

// ---------------------------------------------------------------- useQuery

export interface QueryState<T> {
  data: T | undefined;
  error: Error | null;
  /** True during the first load (no data yet). */
  loading: boolean;
  /** True whenever a request is in flight, including background refreshes. */
  fetching: boolean;
  updatedAt: number;
}

export interface QueryResult<T> extends QueryState<T> {
  refetch(): Promise<void>;
}

export interface QueryOptions {
  /** Poll this often. Polling pauses while the tab is hidden and resumes (with one fetch) when it shows again. */
  refreshMs?: number;
  /** Set false to hold the query (for example until an id is known). Default true. */
  enabled?: boolean;
}

export type QueryKey = string | readonly unknown[];

interface QueryEntry {
  store: Store<QueryState<unknown>>;
  promise: Promise<void> | null;
  controller: AbortController | null;
  subscribers: number;
  gc: ReturnType<typeof setTimeout> | null;
  fn: ((signal: AbortSignal) => Promise<unknown>) | null;
  /** When the last fetch of this key started (0: never). Subscribers share it, so a key is polled once per period however many components use it. */
  startedAt: number;
  /**
   * Set when a refetch or invalidation asked for fresh data while a request that started before it was in flight:
   * that answer may predate the write that caused the ask, so one more request runs when it settles.
   */
  stale: Promise<void> | null;
}

const queries = new Map<string, QueryEntry>();
const EMPTY: QueryState<unknown> = { data: undefined, error: null, loading: false, fetching: false, updatedAt: 0 };

const keyOf = (key: QueryKey): string => (typeof key === 'string' ? key : JSON.stringify(key));

function entryFor(k: string): QueryEntry {
  let e = queries.get(k);
  if (!e) {
    e = { store: createStore(EMPTY), promise: null, controller: null, subscribers: 0, gc: null, fn: null, startedAt: 0, stale: null };
    queries.set(k, e);
  }
  return e;
}

/**
 * Run the entry's fetch, or join the one already in flight (this is the de-duplication by key). `fresh` (a refetch or
 * an invalidation, typically right after a write) does not join a request that started before it: it runs exactly
 * one more request after that one settles, shared by every fresh ask made meanwhile. Mounts and polls still join.
 */
function runQuery(e: QueryEntry, fresh = false): Promise<void> {
  if (e.promise) {
    if (!fresh) return e.promise;
    if (!e.stale) {
      const inFlight = e.promise;
      const follow: Promise<void> = inFlight.then(() => {
        if (e.stale !== follow) return;
        e.stale = null;
        return runQuery(e);
      });
      e.stale = follow;
    }
    return e.stale;
  }
  const fn = e.fn;
  if (!fn) return Promise.resolve();
  const controller = new AbortController();
  e.controller = controller;
  e.startedAt = Date.now();
  const before = e.store.get();
  e.store.set({ ...before, fetching: true, loading: before.data === undefined });
  const p = fn(controller.signal)
    .then(
      (data) => {
        e.store.set({ data, error: null, loading: false, fetching: false, updatedAt: Date.now() });
      },
      (err: unknown) => {
        const cur = e.store.get();
        if (isAbortError(err)) e.store.set({ ...cur, loading: false, fetching: false });
        else e.store.set({ ...cur, error: err instanceof Error ? err : new Error(String(err)), loading: false, fetching: false });
      },
    )
    .finally(() => {
      if (e.promise === p) {
        e.promise = null;
        e.controller = null;
      }
    });
  e.promise = p;
  return p;
}

/** For tests only: the cache entry of a key and the runner, without mounting a component. */
export const queryInternals = { entryFor: (key: QueryKey) => entryFor(keyOf(key)), runQuery };

/** A component joining a key that is already in use reuses an answer younger than this. */
const MOUNT_SHARE_MS = 10_000;
/** A poll is skipped when the key was fetched within this fraction of the subscriber's period. */
const POLL_SHARE = 0.9;

/**
 * Fetch and cache by key. Components that use the same key share one request, one result and one polling rhythm.
 * `fn` receives an AbortSignal that fires when the last subscriber of the key goes away.
 */
export function useQuery<T>(key: QueryKey, fn: (signal: AbortSignal) => Promise<T>, opts: QueryOptions = {}): QueryResult<T> {
  const k = keyOf(key);
  const enabled = opts.enabled !== false;
  const refreshMs = opts.refreshMs;
  const entry = entryFor(k);
  const fnRef = useRef(fn);
  fnRef.current = fn;

  const state = useSyncExternalStore(entry.store.subscribe, entry.store.get, entry.store.get) as QueryState<T>;

  useEffect(() => {
    if (!enabled) return;
    const e = entryFor(k);
    e.subscribers++;
    if (e.gc) {
      clearTimeout(e.gc);
      e.gc = null;
    }
    e.fn = (signal) => fnRef.current(signal);
    // A second component mounting with the same key a moment after the first shares its answer instead of asking again.
    // A component that joins a key others are already showing shares their answer when it is recent, instead of
    // asking again. A key nobody else holds is always fetched: coming back to a page shows fresh data.
    if (!(e.subscribers > 1 && e.store.get().data !== undefined && Date.now() - e.startedAt < MOUNT_SHARE_MS)) void runQuery(e);

    let timer: ReturnType<typeof setInterval> | null = null;
    let onVisible: (() => void) | null = null;
    if (refreshMs && refreshMs > 0) {
      timer = setInterval(() => {
        // Every subscriber has a timer; whichever fires first polls, the others see a fresh fetch and stand down.
        if (!isHidden() && Date.now() - e.startedAt >= refreshMs * POLL_SHARE) void runQuery(e);
      }, refreshMs);
      if (typeof document !== 'undefined') {
        onVisible = () => {
          if (!document.hidden && Date.now() - e.store.get().updatedAt >= refreshMs) void runQuery(e);
        };
        document.addEventListener('visibilitychange', onVisible);
      }
    }
    return () => {
      if (timer) clearInterval(timer);
      if (onVisible) document.removeEventListener('visibilitychange', onVisible);
      e.subscribers--;
      if (e.subscribers <= 0) {
        e.controller?.abort();
        // Forget the aborted request at once, so a remount in the same tick (StrictMode) starts a fresh one instead of joining it.
        e.promise = null;
        e.controller = null;
        e.stale = null;
        // Keep the result for a while so a quick return to the page shows data at once.
        e.gc = setTimeout(() => {
          if (e.subscribers <= 0 && queries.get(k) === e) queries.delete(k);
        }, 60_000);
      }
    };
  }, [k, enabled, refreshMs]);

  const refetch = useCallback((): Promise<void> => {
    const e = entryFor(k);
    e.fn = (signal) => fnRef.current(signal);
    return runQuery(e, true);
  }, [k]);

  return useMemo(() => ({ ...state, loading: state.loading || (enabled && state.data === undefined && state.error === null), refetch }), [state, enabled, refetch]);
}

/** Refetch every mounted query whose key matches (a prefix string or a predicate), and drop unmounted ones. */
export function invalidateQueries(match: string | ((key: string) => boolean)): void {
  const test = typeof match === 'string' ? (key: string) => key.includes(match) : match;
  for (const [key, e] of queries) {
    if (!test(key)) continue;
    if (e.subscribers > 0) void runQuery(e, true);
    else queries.delete(key);
  }
}

/** Put a value in the cache (for example the answer of a mutation), without a request. */
export function setQueryData<T>(key: QueryKey, data: T): void {
  entryFor(keyOf(key)).store.set({ data, error: null, loading: false, fetching: false, updatedAt: Date.now() });
}

// ---------------------------------------------------------------- useMutation

export interface MutationResult<A extends unknown[], R> {
  mutate(...args: A): Promise<R>;
  loading: boolean;
  error: Error | null;
  data: R | undefined;
  reset(): void;
}

/** Wrap a write. `mutate` rejects with the error as well as exposing it, so callers may `await` or just read `error`. */
export function useMutation<A extends unknown[], R>(fn: (...args: A) => Promise<R>): MutationResult<A, R> {
  const [state, setState] = useState<{ loading: boolean; error: Error | null; data: R | undefined }>({ loading: false, error: null, data: undefined });
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const alive = useRef(true);
  const calls = useRef(0);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const mutate = useCallback(async (...args: A): Promise<R> => {
    const call = ++calls.current;
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const data = await fnRef.current(...args);
      if (alive.current && call === calls.current) setState({ loading: false, error: null, data });
      return data;
    } catch (e) {
      const error = e instanceof Error ? e : new Error(String(e));
      if (alive.current && call === calls.current) setState((s) => ({ ...s, loading: false, error }));
      throw error;
    }
  }, []);
  const reset = useCallback(() => setState({ loading: false, error: null, data: undefined }), []);
  return { mutate, reset, ...state };
}

// ---------------------------------------------------------------- useStream

export type StreamStatus = 'idle' | 'connecting' | 'open' | 'closed' | 'error';

export interface StreamResult<T> {
  /** Latest value the stream produced. */
  value: T | undefined;
  status: StreamStatus;
  error: Error | null;
}

/**
 * Subscribe to an async iterator for as long as the component is mounted and `deps` are unchanged.
 * Return `null` from the factory to stay idle. The signal aborts on unmount or when `deps` change.
 * Pass `onValue` to see every value (for example to fold deltas); `value` only keeps the latest.
 */
export function useStream<T>(
  factory: (signal: AbortSignal) => AsyncIterable<T> | null,
  deps: readonly unknown[],
  onValue?: (value: T) => void,
): StreamResult<T> {
  const [state, setState] = useState<StreamResult<T>>({ value: undefined, status: 'idle', error: null });
  const factoryRef = useRef(factory);
  factoryRef.current = factory;
  const onValueRef = useRef(onValue);
  onValueRef.current = onValue;

  useEffect(() => {
    const controller = new AbortController();
    const iterable = factoryRef.current(controller.signal);
    if (!iterable) {
      setState({ value: undefined, status: 'idle', error: null });
      return;
    }
    setState({ value: undefined, status: 'connecting', error: null });
    void (async () => {
      try {
        for await (const value of iterable) {
          if (controller.signal.aborted) return;
          onValueRef.current?.(value);
          setState({ value, status: 'open', error: null });
        }
        if (!controller.signal.aborted) setState((s) => ({ ...s, status: 'closed' }));
      } catch (e) {
        if (controller.signal.aborted || isAbortError(e)) return;
        setState((s) => ({ ...s, status: 'error', error: e instanceof Error ? e : new Error(String(e)) }));
      }
    })();
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return state;
}

// ---------------------------------------------------------------- connection

export type ConnectionStatus = 'live' | 'reconnecting' | 'offline';

export interface ConnectionState {
  status: ConnectionStatus;
  /** When the status last changed. */
  since: number;
  /** Failed attempts in a row. */
  attempts: number;
  lastError: string | null;
  /** When the next attempt is due, while not live. */
  nextRetryAt: number | null;
}

/** Health of the live link to the server (driven by the monitor stream). For the offline / reconnect banner. */
export const connection = createStore<ConnectionState>({ status: 'live', since: Date.now(), attempts: 0, lastError: null, nextRetryAt: null });

function setConnection(patch: Partial<ConnectionState>): void {
  const cur = connection.get();
  const next = { ...cur, ...patch };
  if (patch.status !== undefined && patch.status !== cur.status) next.since = Date.now();
  connection.set(next);
}

export function useConnection(): ConnectionState & { retry(): void } {
  const state = useSyncExternalStore(connection.subscribe, connection.get, connection.get);
  return useMemo(() => ({ ...state, retry: retryMonitorNow }), [state]);
}

// ---------------------------------------------------------------- monitor

/** Samples kept in memory for the live charts: half an hour at one frame every two seconds. */
export const MONITOR_HISTORY_CAPACITY = 900;

/**
 * Rolling history of the live stream, oldest first. One series per catalogue key (`gpu.temp_c{gpu=0}`, `host.cpu_pct`),
 * the same keys `/api/monitor/series` answers with, so a chart can read either source.
 *
 * Every series lines up with `times`. A reading the server did not have is `NaN` (a gap), never 0. The buffers are
 * reused and written in place: `version` goes up with every sample, so memoise on that, not on array identity.
 * Bounded: `capacity` samples per series, and a series nobody wrote for a whole window is dropped.
 */
export class MonitorHistory {
  readonly capacity: number;
  length = 0;
  version = 0;
  private start = 0;
  private timeBuf: Float64Array;
  private bufs = new Map<string, Float32Array>();
  private lastWrite = new Map<string, number>();
  private pushes = 0;
  private views = new Map<string, Float32Array>();
  private timeView: Float64Array | null = null;
  private byMetric = new Map<string, string[]>();

  constructor(capacity = MONITOR_HISTORY_CAPACITY) {
    this.capacity = Math.max(2, capacity);
    this.timeBuf = new Float64Array(this.capacity * 2);
  }

  /** Epoch MILLISECONDS of each sample (what the charts take). A view; do not keep it across samples. */
  get times(): Float64Array {
    if (!this.timeView) this.timeView = this.timeBuf.subarray(this.start, this.start + this.length);
    return this.timeView;
  }

  /** The samples of one series key, aligned with `times`; `undefined` when the key was never seen. */
  get(key: string): Float32Array | undefined {
    let v = this.views.get(key);
    if (v) return v;
    const b = this.bufs.get(key);
    if (!b) return undefined;
    v = b.subarray(this.start, this.start + this.length);
    this.views.set(key, v);
    return v;
  }

  /** Every series key of a metric (`gpu.temp_c` → `gpu.temp_c{gpu=0}`, …), in first-seen order. */
  keys(metric: string): readonly string[] {
    return this.byMetric.get(metric) ?? NO_KEYS;
  }

  /** Newest value of a series, or NaN. */
  last(key: string): number {
    const b = this.bufs.get(key);
    return b && this.length ? (b[this.start + this.length - 1] as number) : NaN;
  }

  private buffer(key: string): Float32Array {
    let b = this.bufs.get(key);
    if (!b) {
      b = new Float32Array(this.capacity * 2).fill(NaN);
      this.bufs.set(key, b);
      const metric = metricOfKey(key);
      const list = this.byMetric.get(metric);
      if (list) list.push(key);
      else this.byMetric.set(metric, [key]);
    }
    return b;
  }

  /** Append one sample: `timeMs`, then `put(key, value)` for every reading that exists. */
  push(timeMs: number, fill: (put: (key: string, value: number | null | undefined) => void) => void): void {
    const cap = this.capacity;
    if (this.length === cap) this.start++;
    else this.length++;
    if (this.start + this.length > cap * 2) {
      // Slide everything back to the front: once per `capacity` samples.
      const s = this.start;
      this.timeBuf.copyWithin(0, s, s + this.length - 1);
      for (const b of this.bufs.values()) b.copyWithin(0, s, s + this.length - 1);
      this.start = 0;
    }
    const at = this.start + this.length - 1;
    this.timeBuf[at] = timeMs;
    for (const b of this.bufs.values()) b[at] = NaN;
    const n = ++this.pushes;
    fill((key, value) => {
      if (value === null || value === undefined || !Number.isFinite(value)) return;
      this.buffer(key)[at] = value;
      this.lastWrite.set(key, n);
    });
    if (n % 64 === 0) this.prune(n);
    this.touch();
  }

  private prune(n: number): void {
    for (const [key, last] of this.lastWrite) {
      if (n - last <= this.capacity) continue;
      this.lastWrite.delete(key);
      this.bufs.delete(key);
      const metric = metricOfKey(key);
      const list = this.byMetric.get(metric)?.filter((k) => k !== key) ?? [];
      if (list.length) this.byMetric.set(metric, list);
      else this.byMetric.delete(metric);
    }
  }

  private touch(): void {
    this.views.clear();
    this.timeView = null;
    this.version++;
  }

  /**
   * Put stored samples in front of the live ones (the minutes before this page opened), so a live chart starts full.
   * Only samples older than the first live sample are taken, and only as many as still fit.
   */
  seed(d: MonitorSeriesResponse): void {
    const first = this.length ? (this.timeBuf[this.start] as number) : Infinity;
    const stepMs = d.step_s * 1000;
    let n = 0;
    while (n < d.times.length && (d.times[n] as number) * 1000 + stepMs <= first) n++;
    const room = this.capacity - this.length;
    const take = Math.min(n, room);
    if (take <= 0) return;
    const skip = n - take;
    const total = take + this.length;
    const time = new Float64Array(this.capacity * 2);
    for (let i = 0; i < take; i++) time[i] = ((d.times[skip + i] as number) + d.step_s / 2) * 1000;
    time.set(this.timeBuf.subarray(this.start, this.start + this.length), take);
    for (const line of d.series) this.buffer(line.key);
    const lines = new Map(d.series.map((l) => [l.key, l]));
    for (const [key, old] of this.bufs) {
      const b = new Float32Array(this.capacity * 2).fill(NaN);
      const src = lines.get(key)?.avg;
      if (src) for (let i = 0; i < take; i++) b[i] = src[skip + i] ?? NaN;
      b.set(old.subarray(this.start, this.start + this.length), take);
      this.bufs.set(key, b);
      if (src && !this.lastWrite.has(key)) this.lastWrite.set(key, this.pushes);
    }
    this.timeBuf = time;
    this.start = 0;
    this.length = total;
    this.touch();
  }

  /** An independent copy (what the page shows while paused). */
  clone(): MonitorHistory {
    const c = new MonitorHistory(this.capacity);
    c.length = this.length;
    c.version = this.version;
    c.start = this.start;
    c.pushes = this.pushes;
    c.timeBuf = this.timeBuf.slice();
    for (const [k, b] of this.bufs) c.bufs.set(k, b.slice());
    for (const [k, v] of this.byMetric) c.byMetric.set(k, v.slice());
    for (const [k, v] of this.lastWrite) c.lastWrite.set(k, v);
    return c;
  }
}

const NO_KEYS: readonly string[] = [];

export const metricOfKey = (key: string): string => {
  const i = key.indexOf('{');
  return i < 0 ? key : key.slice(0, i);
};

/** `gpu.temp_c{gpu=0}`: the key the server's series route uses (one label; values cleaned the same way). */
export function seriesKey(metric: string, label?: string, value?: string | number): string {
  return label === undefined ? metric : `${metric}{${label}=${String(value).replace(/[,=\n"\\]/g, '_').slice(0, 120)}}`;
}

export function createMonitorHistory(capacity = MONITOR_HISTORY_CAPACITY): MonitorHistory {
  return new MonitorHistory(capacity);
}

/**
 * Append the readings of one snapshot under the catalogue's metric names (the mapping the server uses when it stores
 * samples). `null` readings are skipped, which leaves a gap. Exported for tests.
 */
export function appendMonitorSample(h: MonitorHistory, s: MonitorSnapshot): MonitorHistory {
  h.push(s.time * 1000, (put) => {
    for (const g of s.gpus) {
      const i = g.index;
      put(seriesKey('gpu.util_pct', 'gpu', i), g.util_pct);
      put(seriesKey('gpu.vram_used_mb', 'gpu', i), g.vram_used_mb);
      put(seriesKey('gpu.vram_foreign_mb', 'gpu', i), g.foreign_vram_mb);
      put(seriesKey('gpu.temp_c', 'gpu', i), g.temp_c);
      put(seriesKey('gpu.power_w', 'gpu', i), g.power_w);
      put(seriesKey('gpu.fan_pct', 'gpu', i), g.fan_pct);
    }
    const { cpu, ram } = s.host;
    put('host.cpu_pct', cpu.util_pct);
    put('host.iowait_pct', cpu.iowait_pct);
    put('host.load1', cpu.load?.[0]);
    for (const k of cpu.sockets) put(seriesKey('host.cpu_socket_pct', 'socket', k.socket), k.util_pct);
    put('host.ram_used_mb', ram.used_mb);
    put('host.ram_available_mb', ram.available_mb);
    put('host.ram_cache_mb', ram.page_cache_mb);
    put('host.ram_moonpie_mb', ram.moonpie_mb);
    put('host.net_rx_bps', s.host.net.rx_bps);
    put('host.net_tx_bps', s.host.net.tx_bps);
    put('host.disk_read_bps', s.host.io.read_bps);
    put('host.disk_write_bps', s.host.io.write_bps);
    const p = s.power;
    put('power.total_w', p.total_w);
    put('power.wall_w', p.wall_w);
    put('power.gpus_w', p.gpus_w);
    put('power.cpu_w', p.cpu_w);
    put('power.dram_w', p.dram_w);
    put('power.other_w', p.other_w);
    const l = s.llm;
    put('llm.tokens_in_per_s', l.tokens_in_per_s);
    put('llm.tokens_out_per_s', l.tokens_out_per_s);
    put('llm.slots_busy', l.slots_busy);
    put('llm.slots_total', l.slots_total);
    put('llm.context_fill', l.context_fill);
    put('llm.ttft_ms_p50', l.ttft_ms_p50);
    put('llm.ttft_ms_p95', l.ttft_ms_p95);
    put('llm.cache_hit_ratio', l.cache_hit_ratio);
    put('llm.requests_per_min', l.requests_per_min);
    put('llm.errors_per_min', l.errors_per_min);
    for (const q of s.queues) {
      put(seriesKey('queue.waiting', 'model', q.model), q.waiting);
      put(seriesKey('queue.running', 'model', q.model), q.running);
    }
    put('generators.active', s.generators.active);
    if (s.fleet.available) put('fleet.tokens_per_s', s.fleet.tokens_per_s);
    put('http.requests_5m', s.errors.requests_5m);
    put('http.errors_5m', s.errors.errors_5m);
  });
  return h;
}

/** One alert changed state: replace it in the list (firing first, then resolved, newest first), as the server orders them. */
export function mergeMonitorAlert(alerts: readonly MonitorAlert[], alert: MonitorAlert): MonitorAlert[] {
  const rest = alerts.filter((a) => a.id !== alert.id);
  const firing = rest.filter((a) => a.state === 'firing');
  const resolved = rest.filter((a) => a.state !== 'firing');
  return alert.state === 'firing' ? [alert, ...firing, ...resolved] : [...firing, alert, ...resolved];
}

/** `next`, but with every part that equals the same part of `prev` replaced by the object from `prev`. */
export function shareStructure<T>(prev: unknown, next: T): T {
  if (Object.is(prev, next)) return next;
  if (typeof prev !== 'object' || typeof next !== 'object' || prev === null || next === null) return next;
  if (Array.isArray(next)) {
    if (!Array.isArray(prev)) return next;
    let same = prev.length === next.length;
    for (let i = 0; i < next.length; i++) {
      const v = shareStructure(prev[i], next[i] as unknown);
      if (v !== prev[i]) same = false;
      next[i] = v;
    }
    return same ? (prev as unknown as T) : next;
  }
  if (Array.isArray(prev)) return next;
  const a = prev as Record<string, unknown>;
  const b = next as Record<string, unknown>;
  const keys = Object.keys(b);
  let same = keys.length === Object.keys(a).length;
  for (const k of keys) {
    const v = shareStructure(a[k], b[k]);
    if (v !== a[k] || !(k in a)) same = false;
    b[k] = v;
  }
  return same ? (prev as T) : next;
}

/**
 * Fold one stream message into the snapshot. A `fast` or `slow` frame replaces only the sections it carries, so every
 * other section keeps its object identity and the panels that read it do not re-render. Exported for tests.
 */
export function applyMonitorEvent(prev: MonitorSnapshot | null, ev: MonitorStreamEvent): MonitorSnapshot | null {
  if (ev.event === 'snapshot') return ev.data;
  if (!prev) return prev;
  if (ev.event === 'fast' || ev.event === 'slow') {
    const f = ev.data;
    const next: MonitorSnapshot = { ...prev, time: f.time, seq: f.seq, interval_s: f.interval_s };
    const from = prev as unknown as Record<string, unknown>;
    const to = next as unknown as Record<string, unknown>;
    // A section that arrives with the same content as before keeps the old object (an idle LLM, an empty queue list).
    for (const [name, value] of Object.entries(f.sections)) to[name] = shareStructure(from[name], value);
    return next;
  }
  if (ev.event === 'alert') return { ...prev, alerts: mergeMonitorAlert(prev.alerts, ev.data.alert) };
  return prev;
}

export interface MonitorState {
  /** Sections a frame did not carry keep their identity from one state to the next. */
  snapshot: MonitorSnapshot | null;
  /** Mutated in place; watch `history.version`. */
  history: MonitorHistory;
  status: ConnectionStatus;
  paused: boolean;
}

const liveHistory = createMonitorHistory();
let liveSnapshot: MonitorSnapshot | null = null;
let frozen: { snapshot: MonitorSnapshot | null; history: MonitorHistory } | null = null;
const monitorStore = createStore<MonitorState>({ snapshot: null, history: liveHistory, status: 'live', paused: false });

let monitorUsers = 0;
let monitorController: AbortController | null = null;
let monitorStop: ReturnType<typeof setTimeout> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryWake: (() => void) | null = null;

const BACKOFF_MS = [1000, 2000, 4000, 8000, 15000];
/** No frame for this long means the stream is stuck, even if the socket looks open (the server sends one every 2 to 5 s). */
const STALL_MS = 20_000;

function publish(): void {
  const status = connection.get().status;
  const paused = frozen !== null;
  // A fresh wrapper object each time, so subscribers run although the history is written in place.
  monitorStore.set({ snapshot: frozen ? frozen.snapshot : liveSnapshot, history: frozen ? frozen.history : liveHistory, status, paused });
}

/**
 * Profiling: set `window.__monPerf = []` and every stream message appends `{ event, ms }`, where `ms` runs from the
 * message's arrival to the end of React's synchronous re-render of the panels that subscribed to what changed.
 */
interface MonitorPerfSample {
  event: string;
  ms: number;
}
const perfSink = (): MonitorPerfSample[] | undefined => (typeof window === 'undefined' ? undefined : (window as unknown as { __monPerf?: MonitorPerfSample[] }).__monPerf);

function onMonitorEvent(ev: MonitorStreamEvent): void {
  const sink = perfSink();
  const started = sink ? performance.now() : 0;
  const next = applyMonitorEvent(liveSnapshot, ev);
  if (next !== liveSnapshot) {
    liveSnapshot = next;
    if (next && (ev.event === 'snapshot' || ev.event === 'fast')) appendMonitorSample(liveHistory, next);
  }
  if (connection.get().status !== 'live') setConnection({ status: 'live', attempts: 0, lastError: null, nextRetryAt: null });
  if (!frozen) publish();
  if (sink) {
    // React flushes store updates in a microtask queued during `publish`; this one runs right after it.
    queueMicrotask(() => {
      if (sink.length < 100_000) sink.push({ event: ev.event, ms: performance.now() - started });
    });
  }
}

async function monitorLoop(controller: AbortController): Promise<void> {
  const signal = controller.signal;
  let attempts = 0;
  while (!signal.aborted) {
    const attempt = new AbortController();
    const forward = (): void => attempt.abort();
    signal.addEventListener('abort', forward, { once: true });
    let stall: ReturnType<typeof setTimeout> | null = null;
    const arm = (): void => {
      if (stall) clearTimeout(stall);
      stall = setTimeout(() => attempt.abort(), STALL_MS);
    };
    let message = 'The live connection closed.';
    let failure: unknown = null;
    try {
      arm();
      for await (const ev of api.monitor.stream({ signal: attempt.signal })) {
        arm();
        attempts = 0;
        onMonitorEvent(ev);
      }
    } catch (e) {
      if (signal.aborted) break;
      failure = e;
      message = isAbortError(e) ? 'No data from the server for a while.' : e instanceof Error ? e.message : String(e);
    } finally {
      if (stall) clearTimeout(stall);
      signal.removeEventListener('abort', forward);
      // A stream that ended on its own may still hold the connection: make sure it is released before the next try.
      attempt.abort();
    }
    if (signal.aborted) break;
    attempts++;
    const delay = retryDelayMs(failure, BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)] as number);
    setConnection({ status: attempts >= 3 ? 'offline' : 'reconnecting', attempts, lastError: message, nextRetryAt: Date.now() + delay });
    publish();
    await new Promise<void>((resolve) => {
      retryWake = resolve;
      retryTimer = setTimeout(resolve, delay);
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    retryWake = null;
  }
}

/** Skip the backoff wait and try the monitor stream again now. */
export function retryMonitorNow(): void {
  retryWake?.();
}

function acquireMonitor(): () => void {
  monitorUsers++;
  if (monitorStop) {
    clearTimeout(monitorStop);
    monitorStop = null;
  }
  if (!monitorController) {
    monitorController = new AbortController();
    void monitorLoop(monitorController);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    monitorUsers--;
    if (monitorUsers > 0) return;
    // Survive a route change: only drop the stream if nobody subscribes again shortly.
    monitorStop = setTimeout(() => {
      monitorStop = null;
      if (monitorUsers > 0) return;
      monitorController?.abort();
      monitorController = null;
    }, 4000);
  };
}

/** While paused the page keeps what it showed; frames keep arriving underneath, so resuming shows no gap. */
export function setMonitorPaused(paused: boolean): void {
  if (paused === (frozen !== null)) return;
  frozen = paused ? { snapshot: liveSnapshot, history: liveHistory.clone() } : null;
  publish();
}

/** Put stored samples in front of the live history (see `MonitorHistory.seed`). */
export function seedMonitorHistory(d: MonitorSeriesResponse): void {
  liveHistory.seed(d);
  if (!frozen) publish();
}

/** The current state without subscribing (for event handlers and imperative drawing). */
export const getMonitorState = (): MonitorState => monitorStore.get();

/** Run `fn` after every change of the shared monitor state. Does not open the stream: pair it with `useMonitorKeepAlive`. */
export const subscribeMonitor = (fn: () => void): (() => void) => monitorStore.subscribe(fn);

export interface MonitorResult extends MonitorState {
  setPaused(paused: boolean): void;
}

/**
 * The shared live monitor: one stream for the whole app however many components call this.
 * This hook re-renders its caller on EVERY frame; a component that shows one part should use `useMonitorValue`.
 */
export function useMonitor(): MonitorResult {
  const state = useSyncExternalStore(monitorStore.subscribe, monitorStore.get, monitorStore.get);
  useEffect(() => acquireMonitor(), []);
  return useMemo(() => ({ ...state, setPaused: setMonitorPaused }), [state]);
}

/**
 * Subscribe to one value derived from the live monitor. The caller re-renders only when the selected value changes
 * (`Object.is`), so select a primitive or a whole section: `useMonitorValue((m) => m.snapshot?.pool ?? null)`.
 * Sections a frame did not carry keep their identity (a `fast` frame replaces gpus, host, power, llm and queues only).
 */
export function useMonitorValue<T>(selector: (m: MonitorState) => T): T {
  const sel = useRef(selector);
  sel.current = selector;
  const get = useCallback((): T => sel.current(monitorStore.get()), []);
  useEffect(() => acquireMonitor(), []);
  return useSyncExternalStore(monitorStore.subscribe, get, get);
}

/** Keep the monitor stream (and so the connection banner) alive without reading it. Mount once in the app shell. */
export function useMonitorKeepAlive(): void {
  useEffect(() => acquireMonitor(), []);
}
