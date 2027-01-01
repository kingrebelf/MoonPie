import { hostname } from 'node:os';
import { join } from 'node:path';
import {
  MONITOR_FAST_SECTIONS,
  MONITOR_SLOW_SECTIONS,
  type MetricDef,
  type MonitorAlert,
  type MonitorCatalogue,
  type MonitorCollectorHealth,
  type MonitorFrame,
  type MonitorGpu,
  type MonitorProcessGroup,
  type MonitorSnapshot,
  type PoolSnapshot,
} from '@moonpie/shared';
import type { AppContext } from '../context.js';
import type { Database } from '../db/database.js';
import { errorMessage } from '../util/misc.js';
import { guardedFetch } from '../util/ssrf.js';
import { AlertEngine, DEFAULT_RULES } from './alerts.js';
import { loopWatchdog } from '../util/loop-watchdog.js';
import { BUILTIN_METRICS, flattenSnapshot } from './catalogue.js';
import { electricityPrice, parseMonitorConfig, pricesOf, type MonitorConfig } from './config.js';
import { NvidiaSmiCollector, type GpuCollector, type GpuSnapshot } from './collectors/gpu.js';
import { ProcHostCollector, ProcessTable, realProcFs, type HostCollector, type ProcFs } from './collectors/host.js';
import {
  FleetWatcher,
  TunnelWatcher,
  authSection,
  generatorsSection,
  llmSection,
  poolSection,
  queueSection,
  readPool,
  recentJobWaits,
  recentRequests,
  scrapeTargets,
  servicesSection,
  type GuardedFetch,
  type RecentRequests,
} from './collectors/internals.js';
import { LlamaScraper, fetchText, type TextFetcher } from './collectors/llama.js';
import { PowerCollector, readJsonFile, type EnergyState, type JsonReader, type PowerOptions } from './collectors/power.js';
import { RateLimitCounter, RouteStats } from './collectors/routes-stats.js';
import type { CollectorHealth } from './collectors/types.js';
import { runCommand, singleFlight, spawnLines } from './exec.js';
import type { MetricPoint, MonitorHooks } from './hooks.js';
import { ENERGY_KEY, foldLifetime, readSetting, writeSetting } from './lifetime.js';
import { LegacyMetricsCarryOver, directSink, openMetricsDbOrReset, writerSink } from './metrics-db.js';
import { MetricsWriter } from './metrics-writer.js';
import { MetricStore, sampleRows } from './store.js';
import { StorageService, runScanProcess, type ScanRunner } from './storage/service.js';
import { StreamHub } from './stream.js';

const ALERTS_KEY = 'monitor.alerts';
/** Metric batches the writer thread may have outstanding before new ones are dropped (about half a minute of them). */
const MAX_WRITER_BACKLOG = 8;
/** Where `sensors/moonpie-sensors.service` writes. */
const SENSORS_UNIT_FILE = '/run/moonpie-sensors/sensors.json';

/** Everything the service reaches outside the process. Tests replace any of these. */
export interface MonitorDeps {
  gpu?: GpuCollector;
  host?: HostCollector;
  procfs?: ProcFs;
  readJson?: JsonReader;
  fetchText?: TextFetcher;
  guardedFetch?: GuardedFetch;
  /**
   * False: write samples on the event loop's own connection instead of the writer thread (what the server falls back
   * to by itself when the thread cannot start). Default true.
   */
  metricsThread?: boolean;
  /** Runs a folder scan (the Storage section). Default: a separate low-priority process. */
  storageScan?: ScanRunner;
  /** Epoch seconds. */
  now?: () => number;
  /** False: no timers; the test calls `tick()` itself. */
  autoTick?: boolean;
}

/**
 * The sampler: one loop that collects, builds the snapshot, feeds the stream, stores samples and evaluates alerts.
 * Collection happens once per tick however many clients watch.
 */
export class MonitorService {
  readonly store: MetricStore;
  /** The monitor's own SQLite file; nothing but metric samples, rollups and their watermarks. */
  readonly metricsDb: Database;
  readonly alerts: AlertEngine;
  readonly stream: StreamHub;
  readonly routeStats: RouteStats;
  readonly rateLimits: RateLimitCounter;
  /** Disks, file systems and what fills them (`/api/monitor/storage`). */
  readonly storage: StorageService;

  private readonly gpu: GpuCollector;
  private readonly host: HostCollector;
  private readonly procfs: ProcFs;
  private readonly processes: ProcessTable;
  private readonly power: PowerCollector;
  private readonly scraper: LlamaScraper;
  private readonly tunnel: TunnelWatcher;
  private readonly fleet = new FleetWatcher();
  private readonly now: () => number;
  private readonly guarded: GuardedFetch;

  private cfg: MonitorConfig;
  private current: MonitorSnapshot | null = null;
  private currentJson: { seq: number; json: string } | null = null;
  private latestPoints: MetricPoint[] = [];
  private sourcePoints: MetricPoint[] = [];
  private diskPoints: MetricPoint[] = [];
  private sourceHealth = new Map<string, CollectorHealth>();
  private storageHealth: CollectorHealth = { ok: true, note: null, lastOkAt: null };
  private poolSnapshot: PoolSnapshot | null = null;
  private slow: Pick<MonitorSnapshot, (typeof MONITOR_SLOW_SECTIONS)[number]> | null = null;
  private recent: RecentRequests = { waits: new Map(), ttfts: [], uncached: [], requests: 0, errors: 0, prompt: 0, cached: 0, output: 0, recentPrompt: 0, recentOutput: 0 };
  private jobWaits = new Map<string, number[]>();
  private processGroups: MonitorProcessGroup[] = [];
  private rssByPid = new Map<number, number>();
  private roots = new Map<number, { service: string; model: string | null; kind: MonitorProcessGroup['kind'] }>();

  private seq = 0;
  private timer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private running = false;
  private ticking = false;
  private intervalS: number;
  private last = { slow: 0, store: 0, slowStore: 0, rollup: 0, prune: 0, lifetime: 0, energy: 0, rare: 0, scan: 0 };
  private cpu = { usage: process.cpuUsage(), time: 0 };
  private self = { tick_ms: 0, cpu_pct: null as number | null, skipped: 0 };
  private webhooksInFlight = 0;
  private pruneBacklog = false;
  private restoreLimits: (() => void) | null = null;
  private readonly onConfigChange = (): void => this.reconfigure();

  constructor(
    private readonly ctx: AppContext,
    private readonly hooks: MonitorHooks,
    deps: MonitorDeps = {},
  ) {
    this.now = deps.now ?? (() => Date.now() / 1000);
    this.cfg = this.readConfig();
    this.intervalS = this.cfg.idle_interval_s;
    this.procfs = deps.procfs ?? realProcFs;
    this.gpu = deps.gpu ?? new NvidiaSmiCollector({ binary: this.cfg.nvidia_smi, spawn: spawnLines, run: singleFlight(runCommand), now: this.now });
    this.host = deps.host ?? new ProcHostCollector(this.procfs);
    this.processes = new ProcessTable(this.procfs);
    this.scraper = new LlamaScraper(deps.fetchText ?? fetchText);
    this.guarded = deps.guardedFetch ?? guardedFetch;
    this.tunnel = new TunnelWatcher(ctx, this.guarded);
    this.metricsDb = openMetricsDbOrReset(ctx.paths.metricsDbFile, (reason, movedTo) => ctx.log.error({ file: ctx.paths.metricsDbFile, reason, moved_to: movedTo }, 'the metrics database could not be opened; starting a new one'));
    this.store = new MetricStore(this.metricsDb, this.retention());
    const start = this.now();
    this.constructedAt = start;
    this.carry = new LegacyMetricsCarryOver(ctx.db, this.metricsDb);
    this.safe('carry_over', () => this.carry.prepare(start));
    // From here on the event loop only reads this file; every write goes through the thread.
    if (deps.metricsThread !== false) {
      this.writer = new MetricsWriter(ctx.paths.metricsDbFile, (error) => {
        this.writer = null;
        this.carry.setSink(directSink(this.metricsDb));
        ctx.log.warn({ error: errorMessage(error) }, 'the metrics writer thread is not available; samples are written on the main thread');
      });
      this.carry.setSink(writerSink(this.writer));
    }
    this.storage = new StorageService({
      fs: this.procfs,
      stateDir: ctx.paths.state,
      now: this.now,
      everyHours: () => this.cfg.storage_scan_hours,
      watched: () => this.watchedPaths(),
      history: (days) => this.diskHistory(days),
      run: deps.storageScan ?? runScanProcess,
      warn: (error, message) => ctx.log.warn({ error: errorMessage(error) }, message),
    });
    const energy = readSetting<EnergyState>(ctx.db, ENERGY_KEY) ?? { kwh: 0, since: start, day: new Date(start * 1000).toISOString().slice(0, 10), day_kwh: 0 };
    this.power = new PowerCollector(this.powerOptions(), energy, deps.readJson ?? readJsonFile);
    this.alerts = new AlertEngine(() => (this.hooks.alertRules.length ? [...DEFAULT_RULES, ...this.hooks.alertRules] : DEFAULT_RULES), readSetting<MonitorAlert[]>(ctx.db, ALERTS_KEY) ?? []);
    this.alerts.onTransition((alert) => this.onAlert(alert));
    this.hooks.monitor = { engine: this.alerts, alertsConfig: () => this.cfg.alerts, tick: () => this.tick(), snapshot: () => this.current };
    this.stream = new StreamHub(() => this.snapshotJson());
    this.stream.onCount(() => this.onViewersChanged());
    this.routeStats = new RouteStats(this.now);
    this.rateLimits = new RateLimitCounter(this.now);
    if (deps.autoTick === false) this.autoTick = false;
  }

  private autoTick = true;
  private readonly carry: LegacyMetricsCarryOver;
  /** The thread that writes samples; null when it is switched off or has failed (then `store` writes in place). */
  private writer: MetricsWriter | null = null;
  private droppedBatches = 0;
  private carryTimer: NodeJS.Timeout | null = null;
  private readonly constructedAt: number;
  private carried = 0;

  /**
   * Samples and rollups an older version kept in the main database are moved to the metrics file in the background:
   * about 20 ms of work, then a pause, until the old tables are empty. Charts show the old history as it arrives.
   */
  private carryOver(): void {
    if (this.carry.done || !this.running) return;
    this.carryTimer = setTimeout(() => {
      this.carryTimer = null;
      if (!this.running) return;
      this.carry.step(this.now(), 20).then(
        (result) => {
          this.carried += result.moved;
          if (!result.done) return this.carryOver();
          if (this.carried > 0) this.ctx.log.info({ rows: this.carried }, 'moved stored metrics from the main database to db/metrics.sqlite');
        },
        (error: unknown) => {
          if (!this.running) return;
          this.ctx.log.warn({ error: errorMessage(error) }, 'moving stored metrics to db/metrics.sqlite failed; trying again in a minute');
          this.carryTimer = setTimeout(() => this.carryOver(), 60_000);
          this.carryTimer.unref();
        },
      );
    }, 80);
    this.carryTimer.unref();
  }

  /** Where samples are written: the writer thread, or (switched off, or after it failed) the event loop itself. */
  storageMode(): 'thread' | 'inline' {
    return this.writer?.alive ? 'thread' : 'inline';
  }

  /** True once nothing is left to move from the main database's old metric tables. */
  carryOverDone(): boolean {
    return this.carry.done;
  }

  // ---- configuration ------------------------------------------------------------------------------------------

  private readConfig(): MonitorConfig {
    const { config, error } = parseMonitorConfig(this.ctx.config.value.monitor);
    if (error) this.ctx.log.warn({ error }, 'invalid monitor config; using defaults');
    return config;
  }

  config(): MonitorConfig {
    return this.cfg;
  }

  private retention(): { rawS: number; minuteS: number; hourS: number } {
    const r = this.cfg.retention;
    return { rawS: r.raw_hours * 3600, minuteS: r.rollup_1m_days * 86400, hourS: r.rollup_1h_days * 86400 };
  }

  private powerOptions(): PowerOptions {
    return {
      sensorsFile: this.cfg.sensors_file ?? join(this.ctx.paths.state, 'sensors.json'),
      fallbackSensorsFile: this.cfg.sensors_file ? null : SENSORS_UNIT_FILE,
      legacyFile: this.cfg.legacy_power_file,
      staleS: this.cfg.sensors_stale_s,
      pricePerKwh: electricityPrice(this.cfg),
      currency: pricesOf(this.cfg).currency,
    };
  }

  private gpuIntervals(): { fast: number; power: number; apps: number } {
    const watched = this.intervalS === this.cfg.fast_interval_s && this.stream.size > 0;
    return { fast: this.intervalS, power: watched ? Math.min(this.cfg.gpu_power_interval_s, this.cfg.gpu_power_watched_interval_s) : this.cfg.gpu_power_interval_s, apps: this.cfg.slow_interval_s };
  }

  private reconfigure(): void {
    const before = this.cfg;
    this.cfg = this.readConfig();
    this.store.setRetention(this.retention());
    this.power.configure(this.powerOptions());
    this.host.setWatchedPaths(this.watchedPaths());
    // The collector keeps its own copy of the binary: without this a new `monitor.nvidia_smi` waited for a restart.
    if (this.cfg.nvidia_smi !== before.nvidia_smi) this.gpu.setBinary?.(this.cfg.nvidia_smi);
    if (!this.running) return;
    if (!this.cfg.enabled) {
      // Switched off: stop sampling now, not at the next restart. The routes keep serving what is stored.
      if (before.enabled) {
        this.gpu.stop();
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
      }
      return;
    }
    this.gpu.start(this.gpuIntervals());
    this.applyInterval();
    if (!before.enabled) this.schedule(200);
  }

  /** Paths whose mounts are worth watching: the data directory's parts, model files, and what config adds. */
  private diskHistory(days: number): { mount: string; points: { time: number; pct: number }[] }[] {
    const now = this.now();
    const { times, series } = this.store.series({ metrics: ['host.disk_used_pct'], from: now - days * 86_400, to: now, step: 6 * 3600 }, this.metricDefs(), now);
    return series.map((line) => ({
      mount: line.labels.mount ?? '',
      points: times.flatMap((time, index) => {
        const pct = line.avg[index];
        return pct === null || pct === undefined ? [] : [{ time, pct }];
      }),
    }));
  }

  private watchedPaths(): Record<string, string> {
    const { paths } = this.ctx;
    const watched: Record<string, string> = { home: paths.home, db: paths.db, models: paths.models, outputs: paths.outputs, projects: paths.projects, logs: paths.logs };
    for (const model of this.ctx.models.all()) if (model.type === 'llama-server') watched[`model:${model.id}`] = model.gguf;
    this.cfg.disks.forEach((path) => (watched[path] = path));
    return watched;
  }

  catalogue(): MonitorCatalogue {
    const c = this.cfg;
    return {
      metrics: this.metricDefs(),
      cadence: { fast_interval_s: c.fast_interval_s, idle_interval_s: c.idle_interval_s, slow_interval_s: c.slow_interval_s, store_interval_s: c.store_interval_s, slow_store_interval_s: c.slow_store_interval_s },
      retention: { raw_s: c.retention.raw_hours * 3600, rollup_1m_s: c.retention.rollup_1m_days * 86400, rollup_1h_s: c.retention.rollup_1h_days * 86400 },
    };
  }

  metricDefs(): MetricDef[] {
    const names = new Set(BUILTIN_METRICS.map((def) => def.name));
    const extra = this.hooks.sources.flatMap((source) => source.metrics.map((def) => ({ ...def, source: source.name }))).filter((def) => !names.has(def.name));
    return [...BUILTIN_METRICS, ...extra];
  }

  // ---- lifecycle ----------------------------------------------------------------------------------------------

  /** Count requests and rate-limit hits. Call once every extension has registered its routes. */
  instrument(): void {
    this.routeStats.instrument(this.ctx.routes.list(), (def) => def.path === '/api/monitor/stream');
    this.restoreLimits ??= this.rateLimits.instrument(this.ctx.limits);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.host.setWatchedPaths(this.watchedPaths());
    this.ctx.config.on('change', this.onConfigChange);
    this.carryOver();
    if (!this.cfg.enabled) return;
    this.gpu.start(this.gpuIntervals());
    if (this.autoTick) this.schedule(200);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.ctx.config.off('change', this.onConfigChange);
    if (this.timer) clearTimeout(this.timer);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.carryTimer) clearTimeout(this.carryTimer);
    this.timer = null;
    this.idleTimer = null;
    this.carryTimer = null;
    this.gpu.stop();
    this.storage.stop();
    this.stream.close();
    this.restoreLimits?.();
    this.restoreLimits = null;
    for (let waited = 0; this.ticking && waited < 40; waited += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    const now = this.now();
    try {
      writeSetting(this.ctx.db, ENERGY_KEY, this.power.energyState(), now);
    } catch {
      // the database may already be closing
    }
    const writer = this.writer;
    this.writer = null;
    try {
      if (writer?.alive) {
        // Whatever was sent is written first (requests run in order); a disk that does not answer costs 5 s at most.
        if (this.rollupsAllowed(now)) void writer.rollup(now).catch(() => undefined);
        void writer.checkpoint().catch(() => undefined);
        await writer.close(5000);
      } else {
        if (this.rollupsAllowed(now)) this.store.rollup(now);
        // Fold the WAL into the file, so a file-level copy of a stopped server's db/ directory is complete.
        this.metricsDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      }
    } catch {
      // a rollup that did not happen is repeated at the next start
    }
    try {
      this.metricsDb.close();
    } catch {
      // already closed
    }
  }

  private schedule(delayMs: number): void {
    if (!this.running || !this.autoTick) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      const started = Date.now();
      void this.tick().finally(() => this.schedule(Math.max(100, this.intervalS * 1000 - (Date.now() - started))));
    }, delayMs);
    this.timer.unref();
  }

  /** Sample faster while someone watches. Going back to the idle pace waits a little, so a page reload does not restart nvidia-smi twice. */
  private onViewersChanged(): void {
    if (!this.running) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.stream.size > 0) this.applyInterval();
    else {
      this.idleTimer = setTimeout(() => this.applyInterval(), 5000);
      this.idleTimer.unref();
    }
  }

  private applyInterval(): void {
    const wanted = this.stream.size > 0 ? this.cfg.fast_interval_s : this.cfg.idle_interval_s;
    const changed = wanted !== this.intervalS;
    this.intervalS = wanted;
    if (!this.cfg.enabled) return;
    this.gpu.start(this.gpuIntervals());
    if (changed) this.schedule(Math.min(1000, wanted * 1000));
  }

  // ---- reading ------------------------------------------------------------------------------------------------

  snapshot(): MonitorSnapshot | null {
    return this.current;
  }

  /** The snapshot, taking one sample first when there is none yet (or the sampler is switched off). */
  async freshSnapshot(): Promise<MonitorSnapshot | null> {
    const stale = !this.current || this.now() - this.current.time > Math.max(30, this.intervalS * 4);
    if (stale) await this.tick();
    return this.current;
  }

  snapshotJson(): string | null {
    if (!this.current) return null;
    if (this.currentJson?.seq !== this.current.seq) this.currentJson = { seq: this.current.seq, json: JSON.stringify(this.current) };
    return this.currentJson.json;
  }

  /** Latest value of every stored metric, for `/metrics`. */
  points(): MetricPoint[] {
    return this.latestPoints;
  }

  energy(): EnergyState {
    return this.power.energyState();
  }

  selfStats(): { tick_ms: number; cpu_pct: number | null; skipped: number; viewers: number; interval_s: number } {
    return { ...this.self, viewers: this.stream.size, interval_s: this.intervalS };
  }

  // ---- the tick -----------------------------------------------------------------------------------------------

  /** One sampling round. A round still running when the next is due is not started again. */
  async tick(): Promise<void> {
    if (this.ticking) {
      this.self.skipped += 1;
      return;
    }
    this.ticking = true;
    const started = performance.now();
    try {
      await this.sample();
    } catch (error) {
      this.ctx.log.error({ err: error }, 'monitor tick failed');
    } finally {
      this.self.tick_ms = Math.round((performance.now() - started) * 10) / 10;
      this.ticking = false;
    }
  }

  private async sample(): Promise<void> {
    const now = this.now();
    const cfg = this.cfg;
    const { ctx } = this;
    const slowDue = this.slow === null || now - this.last.slow >= cfg.slow_interval_s - 0.25;

    const gpuSnapshot = this.gpu.read(now);
    const host = this.host.collect(now);
    // Replica counters are polled every tick while something is happening (a viewer, a busy slot, a queue), and
    // only on slow ticks while the server sits idle.
    if (slowDue || this.stream.size > 0 || this.llmActive()) {
      try {
        await this.scraper.poll(scrapeTargets(ctx), now, Math.min(1500, this.intervalS * 500));
      } catch {
        // unreachable upstreams simply have no stats
      }
    }
    if (slowDue) await this.sampleSlow(now, cfg);
    const slow = this.slow as NonNullable<MonitorService['slow']>;

    const power = this.power.collect(now, gpuSnapshot.gpus, Math.max(30, this.intervalS * 4));
    host.processes = this.processGroups;
    host.ram.moonpie_mb = this.processGroups.reduce((sum, group) => sum + group.rss_mb, 0);
    host.ram.other_mb = host.ram.used_mb === null ? null : Math.max(0, host.ram.used_mb - host.ram.moonpie_mb);

    const fastSections = {
      gpus: this.composeGpus(gpuSnapshot, slow.pool.resident),
      host,
      power,
      llm: llmSection(ctx, this.scraper, this.recent),
      queues: queueSection(ctx, this.poolSnapshot, this.recent, this.jobWaits),
    };
    const base = { time: now, seq: (this.seq += 1), interval_s: this.intervalS, ...fastSections, ...slow };
    if (slowDue) {
      base.health = this.collectHealth();
      base.alerts = this.alerts.evaluate(base, cfg.alerts, now);
      this.slow = { ...slow, health: base.health, alerts: base.alerts };
    }
    this.current = base;

    const frame = (sections: readonly (keyof MonitorSnapshot)[]) => (): string => {
      const out: MonitorFrame = { time: now, seq: base.seq, interval_s: this.intervalS, sections: {} };
      for (const key of sections) (out.sections as Record<string, unknown>)[key] = base[key];
      return JSON.stringify(out);
    };
    this.stream.publish('fast', base.seq, frame(MONITOR_FAST_SECTIONS));
    if (slowDue) this.stream.publish('slow', base.seq, frame(MONITOR_SLOW_SECTIONS));

    this.persist(base, now, cfg, slowDue);
    this.housekeeping(now);
  }

  private llmActive(): boolean {
    if (this.ctx.replicas.listReplicas().some((replica) => replica.busy > 0)) return true;
    return (this.current?.llm.queued ?? 0) > 0 || (this.current?.llm.tokens_out_per_s ?? 0) > 0 || (this.current?.llm.tokens_in_per_s ?? 0) > 0;
  }

  private async sampleSlow(now: number, cfg: MonitorConfig): Promise<void> {
    const { ctx } = this;
    this.last.slow = now;
    // ECC counters come from a short one-shot command; it updates the cache when it finishes.
    if (now - this.last.rare >= 300) {
      this.last.rare = now;
      void this.gpu.refreshRare(now).catch(() => undefined);
    }
    this.host.refreshSlow(now);
    this.safe('requests', () => (this.recent = recentRequests(ctx, now)));
    this.safe('job_waits', () => (this.jobWaits = recentJobWaits(ctx, now)));
    this.poolSnapshot = await readPool(ctx, this.hooks);
    this.refreshProcesses(now, cfg);

    const cpu = process.cpuUsage(this.cpu.usage);
    if (this.cpu.time > 0 && now > this.cpu.time) this.self.cpu_pct = Math.round(((cpu.user + cpu.system) / 1e6 / (now - this.cpu.time)) * 1000) / 10;
    this.cpu = { usage: process.cpuUsage(), time: now };

    const window = this.routeStats.window();
    const previous = this.slow;
    this.slow = {
      pool: this.safe('pool', () => poolSection(ctx, this.poolSnapshot, now)) ?? previous?.pool ?? { available: false, gpus: [], replicas: [], resident: {}, recent_switches: [], switches_last_hour: 0, failed_switches_last_hour: 0, decisions: [], unhealthy_models: [], problems: [] },
      generators: this.safe('generators', () => generatorsSection(ctx, now)) ?? previous?.generators ?? { by_kind: [], active: 0 },
      services: this.safe('services', () => [...servicesSection(ctx, (pid) => this.rssByPid.get(pid) ?? null, now), ...[...this.hooks.services.values()].flatMap((provider) => provider())]) ?? previous?.services ?? [],
      tunnel: await this.tunnel.collect(now, cfg.tunnel_check).catch(() => previous?.tunnel ?? { enabled: false, running: false, connections: null, restarts: 0, uptime_s: null, hostnames: [] }),
      fleet: this.fleet.collect(this.hooks, now),
      auth: this.safe('auth', () => authSection(ctx, now, { last5m: this.rateLimits.last5m() + window.rateLimited, total: this.rateLimits.total })) ?? previous?.auth ?? {
        failed_logins_5m: 0, failed_logins_1h: 0, lockouts_1h: 0, rejected_credentials_5m: 0, rejected_credentials_1h: 0, rate_limit_hits_5m: 0, rate_limit_hits_total: 0, active_sessions: 0,
      },
      errors: window.errors,
      alerts: previous?.alerts ?? [],
      health: previous?.health ?? [],
    };
    await this.collectSources(now);
  }

  /** Run a database-backed collector; a failure is logged once per kind and yields undefined. */
  private readonly failed = new Set<string>();
  private safe<T>(name: string, fn: () => T): T | undefined {
    try {
      const value = fn();
      this.failed.delete(name);
      return value;
    } catch (error) {
      if (!this.failed.has(name)) this.ctx.log.warn({ collector: name, error: errorMessage(error) }, 'monitor collector failed');
      this.failed.add(name);
      return undefined;
    }
  }

  private refreshProcesses(now: number, cfg: MonitorConfig): void {
    const { ctx } = this;
    const replicaModel = new Map(ctx.replicas.listReplicas().map((replica) => [replica.id, replica.model]));
    const roots = new Map<number, { service: string; model: string | null; kind: MonitorProcessGroup['kind'] }>();
    roots.set(process.pid, { service: 'moonpie-server', model: null, kind: 'server' });
    for (const service of ctx.supervisor.list()) {
      if (service.pid === null) continue;
      const model = replicaModel.get(service.id) ?? this.poolSnapshot?.replicas.find((replica) => replica.id === service.id)?.model ?? (service.id.includes('@') ? (service.id.split('@')[0] as string) : null);
      const kind: MonitorProcessGroup['kind'] = service.kind === 'tunnel' ? 'tunnel' : replicaModel.has(service.id) || service.kind === 'llm' ? 'llm' : model ? 'worker' : 'other';
      roots.set(service.pid, { service: service.id, model, kind });
    }
    this.roots = roots;
    const rootSet = new Set(roots.keys());
    // A full walk of /proc costs tens of milliseconds; it is only needed to find children of children.
    if (roots.size > 1 && now - this.last.scan >= cfg.process_scan_interval_s) {
      this.last.scan = now;
      this.processes.scan(rootSet);
    }
    const usage = this.processes.usage(rootSet, now);
    const residentGpus = new Map<string, Set<number>>();
    for (const [gpu, models] of Object.entries(this.slow?.pool.resident ?? {})) for (const model of models) residentGpus.set(model, (residentGpus.get(model) ?? new Set()).add(Number(gpu)));
    const groups = new Map<string, MonitorProcessGroup>();
    this.rssByPid = new Map();
    for (const [pid, root] of roots) {
      const use = usage.get(pid);
      if (!use) continue;
      this.rssByPid.set(pid, use.rss_mb);
      const key = root.model ?? root.service;
      const group = groups.get(key) ?? { key, kind: root.kind, services: [], processes: 0, rss_mb: 0, pinned_mb: 0, cpu_pct: null, gpus: [...(residentGpus.get(key) ?? [])].sort() };
      group.services.push(root.service);
      group.processes += use.processes;
      group.rss_mb += use.rss_mb;
      group.pinned_mb += use.pinned_mb;
      if (use.cpu_pct !== null) group.cpu_pct = Math.round(((group.cpu_pct ?? 0) + use.cpu_pct) * 10) / 10;
      groups.set(key, group);
    }
    this.processGroups = [...groups.values()].sort((a, b) => b.rss_mb - a.rss_mb);
  }

  private composeGpus(snapshot: GpuSnapshot, resident: Record<string, string[]>): MonitorGpu[] {
    const rootSet = new Set(this.roots.keys());
    return snapshot.gpus.map((gpu, position) => {
      const processes = snapshot.apps
        .filter((app) => app.gpu_uuid === gpu.uuid)
        .map((app) => {
          const root = this.processes.ownerOf(app.pid, rootSet, snapshot.gpus[0]?.sampled_at);
          const owner = root === null ? null : this.roots.get(root) ?? null;
          return { pid: app.pid, name: app.name, vram_mb: app.vram_mb, owner: owner ? ('moonpie' as const) : ('foreign' as const), service: owner?.service ?? null, model: owner?.model ?? null };
        })
        .sort((a, b) => b.vram_mb - a.vram_mb);
      const ecc = snapshot.ecc.get(gpu.index);
      return {
        ...gpu,
        temp_slowdown_c: snapshot.slowdown[position] ?? null,
        ecc_uncorrected: ecc?.uncorrected ?? null,
        ecc_corrected: ecc?.corrected ?? null,
        processes,
        foreign_vram_mb: processes.filter((entry) => entry.owner === 'foreign').reduce((sum, entry) => sum + entry.vram_mb, 0),
        resident_models: resident[String(gpu.index)] ?? [],
      };
    });
  }

  private async collectSources(now: number): Promise<void> {
    const points: MetricPoint[] = [];
    for (const source of this.hooks.sources) {
      const allowed = new Set(source.metrics.map((def) => def.name));
      try {
        const collected = await source.collect(now);
        for (const point of collected) if (allowed.has(point.metric) && Number.isFinite(point.value)) points.push(point);
        this.sourceHealth.set(source.name, { ok: true, note: null, lastOkAt: now });
      } catch (error) {
        const before = this.sourceHealth.get(source.name);
        if (before?.ok !== false) this.ctx.log.warn({ source: source.name, error: errorMessage(error) }, 'metric source failed');
        this.sourceHealth.set(source.name, { ok: false, note: errorMessage(error).slice(0, 200), lastOkAt: before?.lastOkAt ?? null });
      }
    }
    this.sourcePoints = points;
  }

  private collectHealth(): MonitorCollectorHealth[] {
    const entry = (collector: string, health: CollectorHealth): MonitorCollectorHealth => ({ collector, ok: health.ok, note: health.note, last_ok_at: health.lastOkAt });
    const now = this.now();
    const out = [
      entry('gpu', this.gpu.health()),
      entry('host', this.host.health()),
      entry('power', this.power.health()),
      entry('pool', { ok: true, note: this.poolSnapshot ? null : 'no pool extension: LLM replicas and queues only', lastOkAt: now }),
      entry('agents', { ok: true, note: this.hooks.agents ? null : 'no agents module yet', lastOkAt: now }),
      entry('storage', this.storageHealth),
    ];
    for (const name of this.failed) out.push(entry(name, { ok: false, note: 'query failed; see the server log', lastOkAt: null }));
    for (const [name, health] of this.sourceHealth) out.push(entry(`source:${name}`, health));
    return out;
  }

  private persist(snapshot: MonitorSnapshot, now: number, cfg: MonitorConfig, slowDue: boolean): void {
    const { fast, slow } = flattenSnapshot(snapshot);
    slow.push({ metric: 'monitor.tick_ms', value: this.self.tick_ms });
    if (this.self.cpu_pct !== null) slow.push({ metric: 'monitor.cpu_pct', value: this.self.cpu_pct });
    slow.push({ metric: 'server.rss_mb', value: Math.round(process.memoryUsage.rss() / 1048576) });
    if (slowDue) {
      const loopDelay = loopWatchdog.takeMaxDelayMs();
      if (loopDelay !== null) slow.push({ metric: 'server.event_loop_delay_ms', value: loopDelay });
    }
    if (slowDue) this.safe('storage_points', () => (this.diskPoints = this.storage.points(snapshot.host.disks)));
    slow.push(...this.diskPoints);
    slow.push(...this.sourcePoints);
    this.latestPoints = [...fast, ...slow];
    const batch: MetricPoint[] = [];
    if (now - this.last.store >= cfg.store_interval_s - 0.25) {
      this.last.store = now;
      batch.push(...fast);
    }
    if (slowDue && now - this.last.slowStore >= cfg.slow_store_interval_s - 0.25) {
      this.last.slowStore = now;
      batch.push(...slow);
    }
    if (batch.length === 0) return;
    const failed = (error: unknown): void => {
      this.storageHealth = { ok: false, note: `cannot store samples: ${errorMessage(error).slice(0, 160)}`, lastOkAt: this.storageHealth.lastOkAt };
    };
    const writer = this.writer;
    if (writer?.alive) {
      // The disk is slower than the sampler: shed batches (a gap in the charts) rather than queue them in memory.
      if (writer.backlog >= MAX_WRITER_BACKLOG) {
        this.droppedBatches += 1;
        this.storageHealth = { ok: false, note: `the disk is not keeping up with metric writes: ${this.droppedBatches} batch(es) dropped`, lastOkAt: this.storageHealth.lastOkAt };
        return;
      }
      writer.insert(now, sampleRows(batch)).then(() => {
        this.droppedBatches = 0;
        this.storageHealth = { ok: true, note: null, lastOkAt: now };
      }, failed);
      return;
    }
    try {
      this.store.insert(now, batch);
      this.storageHealth = { ok: true, note: null, lastOkAt: now };
    } catch (error) {
      failed(error);
    }
  }

  /** Roll up and prune: in the writer thread when there is one. A failure is logged once per kind, as `safe` does. */
  private maintain(kind: 'rollup' | 'prune', now: number): void {
    const writer = this.writer;
    if (!writer?.alive) {
      if (kind === 'rollup') this.safe('rollup', () => this.store.rollup(now));
      else this.safe('prune', () => (this.pruneBacklog = this.store.prune(now, 1800).more));
      return;
    }
    // One of each at a time: a rollup still waiting for the disk is not asked for again.
    if (this.maintaining.has(kind)) return;
    this.maintaining.add(kind);
    const task = kind === 'rollup' ? writer.rollup(now).then(() => undefined) : writer.prune(now, this.store.retentionNow, 1800).then((result) => void (this.pruneBacklog = result.more));
    task
      .then(
        () => this.failed.delete(kind),
        (error: unknown) => {
          if (!this.running) return;
          if (!this.failed.has(kind)) this.ctx.log.warn({ collector: kind, error: errorMessage(error) }, 'monitor collector failed');
          this.failed.add(kind);
        },
      )
      .finally(() => this.maintaining.delete(kind));
  }

  private readonly maintaining = new Set<string>();

  /**
   * Rollups wait while old rows are still arriving from the main database: an hour folded from half of its minutes
   * would stay wrong. Not for ever, though: if the carry-over cannot finish, rollups go on after a quarter of an hour
   * (raw samples are pruned after a day, rolled up or not).
   */
  private rollupsAllowed(now: number): boolean {
    return this.carry.done || now - this.constructedAt > 900;
  }

  private housekeeping(now: number): void {
    const due = (key: keyof MonitorService['last'], everyS: number): boolean => {
      if (now - this.last[key] < everyS) return false;
      this.last[key] = now;
      return true;
    };
    if (this.rollupsAllowed(now) && due('rollup', 60)) this.maintain('rollup', now);
    // Half an hour of the oldest raw data per call; while there is a backlog, the next call comes a minute later.
    if (due('prune', this.pruneBacklog ? 60 : 600)) this.maintain('prune', now);
    if (due('lifetime', 30)) this.safe('lifetime', () => foldLifetime(this.ctx.db, now));
    if (due('energy', 60)) this.safe('energy', () => writeSetting(this.ctx.db, ENERGY_KEY, this.power.energyState(), now));
  }

  // ---- alerts -------------------------------------------------------------------------------------------------

  private onAlert(alert: MonitorAlert): void {
    const now = this.now();
    this.safe('alerts', () => writeSetting(this.ctx.db, ALERTS_KEY, this.alerts.allHistory().slice(0, 200), now));
    this.ctx.log[alert.state === 'firing' && alert.severity === 'critical' ? 'error' : 'warn']({ alert: alert.id, state: alert.state, severity: alert.severity }, alert.message);
    this.stream.publish('alert', this.seq, () => JSON.stringify({ time: now, alert }));
    for (const listener of this.hooks.alertListeners) {
      try {
        listener(alert);
      } catch (error) {
        this.ctx.log.warn({ error: errorMessage(error) }, 'an alert listener failed');
      }
    }
    const url = this.cfg.alerts.webhook_url;
    if (!url || this.webhooksInFlight >= 4) return;
    this.webhooksInFlight += 1;
    // The URL comes from settings; `guardedFetch` refuses private, loopback and link-local targets.
    this.guarded(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'MoonPie-Monitor/1.0' },
      body: JSON.stringify({ event: alert.state, time: now, host: hostname(), alert }),
      maxBytes: 4096,
      timeoutMs: 5000,
      maxRedirects: 2,
    })
      .then((response) => {
        if (response.status >= 400) this.ctx.log.warn({ status: response.status }, 'alert webhook answered with an error');
      })
      .catch((error: unknown) => this.ctx.log.warn({ error: errorMessage(error) }, 'alert webhook failed'))
      .finally(() => (this.webhooksInFlight -= 1));
  }
}
