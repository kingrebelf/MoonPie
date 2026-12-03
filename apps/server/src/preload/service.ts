import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  PreloadConfigSchema,
  type Config,
  type PreloadConfig,
  type PreloadFile,
  type PreloadLoadTime,
  type PreloadMode,
  type PreloadModeSetting,
  type PreloadModelStatus,
  type PreloadPlan,
  type PreloadProgress,
  type PreloadRam,
  type PreloadState,
  type PreloadStatus,
} from '@moonpie/shared';
import { committedRamMb, modelRamNeedMb, ramShortfallMb } from '../pool/ram.js';
import type { ModelSpec } from '../pool/types.js';
import { computeBudget, defaultDiskMbPerS, estimateLoadS, floorMb, planFit, rankModels, releaseOrder, type Budget, type PlanModel } from './budget.js';
import { StreamGate, copyThrough, sha256File, readThrough } from './io.js';
import { modelFilesOnDisk, type PreloadModelDef } from './models.js';
import { PinStore, setActivePinStore } from './pins.js';
import { diskOf, dropPageCache, fincoreProbe, inodeOf, processAnonMb, ramFs, readMeminfo, readPsi, type CacheProbe, type DiskInfo, type MemInfo, type Psi } from './system.js';

/** What the preloader needs from the rest of the server (the pool scheduler in production, a fake in tests). */
export interface PreloadHost {
  config(): Config;
  /** The models it can act on (LLMs and generators). */
  models(cfg: PreloadConfig): PreloadModelDef[];
  /** The pool's view of a model (host RAM need), if registered. */
  spec(id: string): Pick<ModelSpec, 'hostRamMb' | 'hostRamGrowMb'> | undefined;
  /** Live replicas: model, state, pid, last use. */
  replicas(): { id: string; model: string; state: 'loading' | 'ready' | 'draining' | 'unloading' | 'failed'; pid: number | null; lastUsedAt: number | null }[];
  /** Models the pool is holding back for lack of host RAM right now. */
  waitingForRam(): string[];
  /** `pool.host_ram_reserve_mb`. */
  reserveMb(): number;
  /** Ask the pool to decide again (RAM was freed). */
  schedule(): void;
  /** Write the `preload` config section. */
  patchConfig(patch: Record<string, unknown>): void;
  audit(action: string, target: string | null, detail?: Record<string, unknown>): void;
  log: { info(obj: object, msg?: string): void; warn(obj: object, msg?: string): void };
}

export interface PreloadDeps {
  stateFile: string | null;
  probe?: CacheProbe;
  meminfo?: () => MemInfo | null;
  psi?: () => Psi | null;
  disk?: (path: string) => DiskInfo;
  /** Is the pin directory in RAM, and how much room is left (tests point it at a plain directory). */
  ramFs?: (dir: string) => { ok: boolean; freeMb: number | null; sizeMb: number | null };
  now?: () => number;
  /** Hand a file's page cache back to the kernel; resolves true when it did (tests record the calls). */
  dropCache?: (path: string) => Promise<boolean>;
}

interface FileInfo {
  path: string;
  size: number;
  mtimeMs: number;
  missing: boolean;
  disk: DiskInfo;
  cached: number | null;
}

interface Job {
  model: string;
  mode: 'warm' | 'pin';
  reason: string;
  abort: AbortController;
  state: PreloadState;
  progress: PreloadProgress | null;
}

interface Persisted {
  last_warmed: Record<string, number>;
  last_used: Record<string, number>;
  disk_mb_per_s: Record<string, number>;
  load_times: PreloadLoadTime[];
  events: { time: number; message: string }[];
}

const MB = 2 ** 20;
const LOAD_TIMES_KEPT = 100;
const EVENTS_KEPT = 60;
/** A model whose copy was released for lack of RAM is not pinned again for this long. */
const RELEASE_HOLD_S = 600;
/** A stream paused this long (floor, pressure) gives up until the next pass. */
const MAX_PAUSE_MS = 5 * 60_000;

/**
 * A model whose host RAM need is at least this share of all RAM (DeepSeek V4.1 with its Engram table: 160 GB of
 * 251) runs from the page cache: its CPU weights are mmap'd, and every prompt reads them. Re-warming other models
 * while it is loaded pushes those pages out, the model faults them back in from disk, and the next pass re-warms the
 * others again: prompts slowed from 20 to 0.5 tokens/s. Automatic passes skip while such a model is loading or
 * running, and a warm in progress pauses. Asking for a model by hand (Settings) still warms it.
 */
const HEAVY_HOST_RAM_SHARE = 0.25;
const AUTOMATIC_REASONS = new Set(['server start', 'periodic check', 'settings changed']);

export function readPreloadConfig(raw: unknown): PreloadConfig {
  const parsed = PreloadConfigSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : PreloadConfigSchema.parse({});
}

/** The mode in force for a model. */
export function effectiveMode(cfg: PreloadConfig, def: Pick<PreloadModelDef, 'id' | 'pinSupported'>): { setting: PreloadModeSetting; mode: PreloadMode } {
  const setting = cfg.models[def.id]?.mode ?? 'default';
  if (!cfg.enabled) return { setting, mode: 'off' };
  let mode: PreloadMode = setting === 'default' ? cfg.default_mode : setting;
  if (mode === 'pin' && !def.pinSupported) mode = 'warm';
  return { setting, mode };
}

/**
 * The preloader: keeps model files warm in the page cache or pinned as RAM copies, within the RAM budget, and gives
 * pinned RAM back when the pool needs it. docs/OPERATIONS.md, "Model memory and preloading".
 */
export class PreloadService extends EventEmitter {
  private readonly pins: PinStore;
  private readonly gate: StreamGate;
  private readonly probe: CacheProbe;
  private readonly meminfo: () => MemInfo | null;
  private readonly psi: () => Psi | null;
  private readonly disk: (path: string) => DiskInfo;
  private readonly now: () => number;
  private readonly ramFs: (dir: string) => { ok: boolean; freeMb: number | null; sizeMb: number | null };
  private readonly files = new Map<string, FileInfo>();
  private filesAt = 0;
  private readonly queue: Job[] = [];
  private readonly running = new Map<string, Job>();
  private readonly finished = new Map<string, { state: PreloadState; error: string | null }>();
  private readonly releasedAt = new Map<string, number>();
  /** `.partial` files of copies in progress (cleanup leaves them alone). */
  private readonly copying = new Set<string>();
  private readonly loadStarts = new Map<string, { model: string; at: number; cachedPct: number | null; pinned: boolean }>();
  private persisted: Persisted = { last_warmed: {}, last_used: {}, disk_mb_per_s: {}, load_times: [], events: [] };
  private runners = 0;
  private pausedReason: string | null = null;
  /** The model that runs from RAM the preloader last stepped aside for (null: none live). */
  private yieldedTo: string | null = null;
  /** The model that runs from RAM seen last, and when it left (`resume_after_heavy_s`). */
  private heavySeen: string | null = null;
  private heavyLeft: { model: string; at: number } | null = null;
  private timers: NodeJS.Timeout[] = [];
  private stopped = false;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(private readonly host: PreloadHost, private readonly deps: PreloadDeps) {
    super();
    const cfg = this.cfg();
    this.pins = new PinStore(cfg.pin.dir);
    this.gate = new StreamGate({ maxStreams: () => this.cfg().throttle.max_streams, exclusive: () => this.cfg().throttle.exclusive_paths });
    this.probe = deps.probe ?? fincoreProbe;
    this.meminfo = deps.meminfo ?? (() => readMeminfo());
    this.psi = deps.psi ?? (() => readPsi());
    this.disk = deps.disk ?? ((path) => diskOf(path));
    this.now = deps.now ?? (() => Date.now() / 1000);
    this.ramFs = deps.ramFs ?? ramFs;
    this.loadState();
  }

  cfg(): PreloadConfig {
    return readPreloadConfig((this.host.config() as unknown as { preload?: unknown }).preload);
  }

  get pinStore(): PinStore {
    return this.pins;
  }

  // ---- lifecycle ------------------------------------------------------------------------------------------

  /** Begin: the RAM copies become visible to llama-server command lines; the first pass runs after `start_delay_s`. */
  start(): void {
    this.stopped = false;
    setActivePinStore(this.pins);
    const cfg = this.cfg();
    // The pin directory is created by the first pin, not here: a server that never pins leaves /dev/shm alone.
    const after = (seconds: number, fn: () => void): void => {
      const timer = setTimeout(fn, seconds * 1000);
      timer.unref();
      this.timers.push(timer);
    };
    // Stale copies go at once; the work waits until the server has been up a while.
    void this.cleanupPins(true);
    if (cfg.on_start) after(cfg.start_delay_s, () => void this.reconcile('server start'));
    const tick = setInterval(() => void this.relieve(), 5000);
    tick.unref();
    this.timers.push(tick);
    const rewarm = (): void => {
      if (this.stopped) return;
      void this.reconcile('periodic check');
      after(this.cfg().rewarm_interval_s, rewarm);
    };
    after(Math.max(cfg.start_delay_s, 0) + cfg.rewarm_interval_s, rewarm);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
    this.cancelAll('server stopping');
    this.flushState();
    // Pinned copies stay: the next start finds them and checks them. llama-server command lines fall back to disk.
    setActivePinStore(null);
  }

  /** The config changed (a model was added, a mode was set): clean up and do what the new settings ask, soon. */
  onConfigChange(): void {
    const timer = setTimeout(() => void this.reconcile('settings changed'), 1500);
    timer.unref();
    this.timers.push(timer);
  }

  // ---- what we know ---------------------------------------------------------------------------------------

  private defs(): PreloadModelDef[] {
    return this.host.models(this.cfg());
  }

  private async refreshFiles(force = false): Promise<void> {
    if (!force && this.now() - this.filesAt < 10) return;
    const paths = new Set(this.defs().flatMap((def) => def.files));
    for (const path of paths) {
      let size = 0;
      let mtimeMs = 0;
      let missing = false;
      try {
        const stats = statSync(path);
        size = stats.size;
        mtimeMs = stats.mtimeMs;
      } catch {
        missing = true;
      }
      const old = this.files.get(path);
      this.files.set(path, { path, size, mtimeMs, missing, disk: old?.disk ?? this.disk(path), cached: old?.cached ?? null });
    }
    for (const path of [...this.files.keys()]) if (!paths.has(path)) this.files.delete(path);
    const present = [...this.files.values()].filter((file) => !file.missing).map((file) => file.path);
    try {
      const cached = await this.probe(present);
      for (const [path, bytes] of cached) {
        const file = this.files.get(path);
        if (file) file.cached = bytes === null ? null : Math.min(bytes, file.size);
      }
    } catch {
      // Unknown stays unknown.
    }
    this.filesAt = this.now();
  }

  private fileInfo(path: string): FileInfo {
    return this.files.get(path) ?? { path, size: 0, mtimeMs: 0, missing: true, disk: { device: null, mount: null, fstype: null, rotational: null }, cached: null };
  }

  private modelBytes(def: PreloadModelDef): { size: number; cached: number | null } {
    let size = 0;
    let cached: number | null = 0;
    for (const path of def.files) {
      const file = this.fileInfo(path);
      size += file.size;
      const inRam = this.pins.resolve(path) ? file.size : file.cached;
      cached = cached === null || inRam === null ? null : cached + inRam;
    }
    return { size, cached };
  }

  private isPinned(def: PreloadModelDef): boolean {
    return def.files.length > 0 && def.files.every((path) => this.pins.resolve(path) !== null);
  }

  private headroomMb(cfg: PreloadConfig, defs: PreloadModelDef[]): number {
    if (cfg.process_headroom_mb !== null) return cfg.process_headroom_mb;
    const live = new Set(this.host.replicas().filter((replica) => replica.state !== 'failed').map((replica) => replica.model));
    let most = 0;
    for (const def of defs) {
      if (live.has(def.id)) continue;
      const spec = this.host.spec(def.id);
      if (spec) most = Math.max(most, modelRamNeedMb(spec));
    }
    return most;
  }

  private committedMb(): number {
    const models: Record<string, Pick<ModelSpec, 'hostRamMb' | 'hostRamGrowMb'> | undefined> = {};
    const replicas = this.host.replicas();
    for (const replica of replicas) models[replica.model] = this.host.spec(replica.model);
    return committedRamMb(replicas, models);
  }

  private budget(mem: MemInfo, cfg: PreloadConfig, defs: PreloadModelDef[]): { budget: Budget; floor: number; headroom: number; tmpfsFree: number | null } {
    const floor = floorMb(mem.totalMb, cfg.floor);
    const headroom = this.headroomMb(cfg, defs);
    const fs = this.ramFs(existsSync(this.pins.dir) ? this.pins.dir : dirname(this.pins.dir));
    const pinnedMb = Math.round(this.pins.pinnedBytes() / MB);
    const budget = computeBudget({
      totalMb: mem.totalMb,
      availableMb: mem.availableMb,
      pinnedMb,
      floorMb: floor,
      reserveMb: this.host.reserveMb(),
      headroomMb: headroom,
      committedMb: this.committedMb(),
      tmpfsFreeMb: fs.freeMb,
      pinMaxMb: cfg.pin.max_mb,
    });
    return { budget, floor, headroom, tmpfsFree: fs.freeMb };
  }

  private diskRate(disk: DiskInfo): number {
    return (disk.device && this.persisted.disk_mb_per_s[disk.device]) || defaultDiskMbPerS(disk.rotational);
  }

  private rateCap(path: string, cfg: PreloadConfig): number {
    let best: string | null = null;
    for (const prefix of Object.keys(cfg.throttle.device_mb_per_s)) {
      if ((path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`)) && (!best || prefix.length > best.length)) best = prefix;
    }
    return best ? (cfg.throttle.device_mb_per_s[best] as number) : cfg.throttle.mb_per_s;
  }

  // ---- status ---------------------------------------------------------------------------------------------

  async status(): Promise<PreloadStatus> {
    await this.refreshFiles();
    const cfg = this.cfg();
    const defs = this.defs();
    const mem = this.meminfo() ?? { totalMb: 0, availableMb: 0, freeMb: 0, cachedMb: 0, shmemMb: 0 };
    const { budget, floor, headroom, tmpfsFree } = this.budget(mem, cfg, defs);
    const replicas = this.host.replicas();
    const ranked = rankModels(defs.map((def) => ({ ...def, lastUsedAt: this.lastUsed(def.id) })), cfg.order);
    const rank = new Map(ranked.map((def, index) => [def.id, index + 1]));

    let modelCache = 0;
    const models: PreloadModelStatus[] = defs.map((def) => {
      const { setting, mode } = effectiveMode(cfg, def);
      const { size, cached } = this.modelBytes(def);
      const pinnedBytes = this.pins.pinnedBytes(def.id);
      const files: PreloadFile[] = def.files.map((path) => {
        const file = this.fileInfo(path);
        const pinned = this.pins.resolve(path);
        if (!pinned && file.cached) modelCache += file.cached;
        return { path, size_bytes: file.size, cached_bytes: pinned ? file.size : file.cached, device: file.disk.device, mount: file.disk.mount, rotational: file.disk.rotational, pinned_path: pinned, ...(file.missing ? { missing: true } : {}) };
      });
      const main = def.files.map((path) => this.fileInfo(path)).sort((a, b) => b.size - a.size)[0];
      const disk = main?.disk ?? { device: null, mount: null, fstype: null, rotational: null };
      const job = this.running.get(def.id) ?? this.queue.find((entry) => entry.model === def.id);
      const done = this.finished.get(def.id);
      const mine = replicas.filter((replica) => replica.model === def.id);
      return {
        id: def.id,
        label: def.label,
        kind: def.kind,
        setting,
        mode,
        pin_supported: def.pinSupported,
        rank: rank.get(def.id) ?? defs.length,
        size_bytes: size,
        cached_bytes: cached,
        cached_pct: cached === null || size === 0 ? null : Math.round((cached / size) * 1000) / 10,
        pinned: this.isPinned(def),
        pinned_bytes: pinnedBytes,
        state: job ? job.state : (done?.state ?? 'idle'),
        progress: job?.progress ?? null,
        last_warmed_at: this.persisted.last_warmed[def.id] ?? null,
        last_error: job ? null : (done?.error ?? null),
        disk: { device: disk.device, mount: disk.mount, rotational: disk.rotational },
        est_load_s: { cold: estimateLoadS(size, this.diskRate(disk)), warm: estimateLoadS(size, cfg.ram_read_mb_per_s) },
        loading: mine.some((replica) => replica.state === 'loading'),
        running: mine.some((replica) => replica.state === 'ready' || replica.state === 'draining'),
        last_used_at: this.lastUsed(def.id),
        files,
      };
    });
    models.sort((a, b) => a.rank - b.rank);

    const pinnedMb = Math.round(this.pins.pinnedBytes() / MB);
    const pids = replicas.map((replica) => replica.pid).filter((pid): pid is number => typeof pid === 'number' && pid > 0);
    const processes = processAnonMb(pids);
    const kv = Math.min(mem.freeMb, this.committedMb());
    const modelCacheMb = Math.round(modelCache / MB);
    const otherCache = Math.max(0, mem.cachedMb - pinnedMb - modelCacheMb);
    const ram: PreloadRam = {
      total_mb: mem.totalMb,
      available_mb: mem.availableMb,
      free_mb: Math.max(0, mem.freeMb - kv),
      processes_mb: processes,
      kv_cache_mb: kv,
      pinned_mb: pinnedMb,
      model_cache_mb: modelCacheMb,
      other_cache_mb: otherCache,
      other_used_mb: Math.max(0, mem.totalMb - mem.freeMb - mem.cachedMb - processes),
      floor_mb: floor,
      reserve_mb: this.host.reserveMb(),
      headroom_mb: headroom,
      pinnable_mb: budget.pinnableMb,
      tmpfs_free_mb: tmpfsFree,
    };
    const exists = existsSync(this.pins.dir);
    const fs = this.ramFs(exists ? this.pins.dir : dirname(this.pins.dir));
    return {
      enabled: cfg.enabled,
      default_mode: cfg.default_mode,
      time: this.now(),
      ram,
      psi: this.psi(),
      paused_reason: this.pausedReason,
      pin_dir: this.pins.dir,
      pin_dir_ok: fs.ok && !this.pins.problem,
      pin_dir_problem: this.pins.problem ?? (fs.sizeMb !== null && !fs.ok ? `${this.pins.dir} is not on tmpfs: a copy there would not be in RAM` : fs.sizeMb === null ? `${exists ? this.pins.dir : dirname(this.pins.dir)} cannot be read` : null),
      models,
      load_times: [...this.persisted.load_times].reverse(),
      events: [...this.persisted.events].reverse(),
    };
  }

  private lastUsed(id: string): number | null {
    let latest = this.persisted.last_used[id] ?? null;
    for (const replica of this.host.replicas()) if (replica.model === id && replica.lastUsedAt && (!latest || replica.lastUsedAt > latest)) latest = replica.lastUsedAt;
    return latest;
  }

  // ---- planner --------------------------------------------------------------------------------------------

  /** "Preload everything that fits": a proposal, not applied. Pins already held count as available to the plan. */
  async plan(): Promise<PreloadPlan> {
    await this.refreshFiles(true);
    const cfg = this.cfg();
    const defs = this.defs();
    const mem = this.meminfo() ?? { totalMb: 0, availableMb: 0, freeMb: 0, cachedMb: 0, shmemMb: 0 };
    const { budget, floor, headroom } = this.budget(mem, cfg, defs);
    const models: PlanModel[] = defs.map((def) => ({
      ...def,
      lastUsedAt: this.lastUsed(def.id),
      sizeMb: this.modelBytes(def).size / MB,
      current: effectiveMode(cfg, def).mode,
    }));
    return planFit(models, cfg.order, budget, { totalMb: mem.totalMb, floorMb: floor, headroomMb: headroom });
  }

  // ---- changes --------------------------------------------------------------------------------------------

  setModes(modes: Record<string, PreloadModeSetting>, defaultMode?: PreloadMode): void {
    const cfg = this.cfg();
    const models: Record<string, unknown> = { ...cfg.models };
    for (const [id, mode] of Object.entries(modes)) models[id] = { ...(cfg.models[id] ?? {}), mode };
    this.host.patchConfig({ models, ...(defaultMode ? { default_mode: defaultMode } : {}) });
    for (const [id, mode] of Object.entries(modes)) if (mode !== 'default') this.releasedAt.delete(id);
  }

  /** Warm or pin one model now, whatever the timers say. */
  run(id: string, reason: string): boolean {
    const def = this.defs().find((entry) => entry.id === id);
    if (!def) return false;
    const { mode } = effectiveMode(this.cfg(), def);
    this.releasedAt.delete(id);
    this.enqueue(id, mode === 'pin' ? 'pin' : 'warm', reason);
    return true;
  }

  cancel(id: string, why = 'cancelled'): boolean {
    let found = false;
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (this.queue[i]?.model === id) {
        this.queue.splice(i, 1);
        found = true;
      }
    }
    const job = this.running.get(id);
    if (job) {
      job.abort.abort(new Error(why));
      found = true;
    }
    if (found) this.finished.set(id, { state: 'cancelled', error: null });
    return found;
  }

  cancelAll(why = 'cancelled'): number {
    const ids = new Set([...this.queue.map((job) => job.model), ...this.running.keys()]);
    for (const id of ids) this.cancel(id, why);
    return ids.size;
  }

  // ---- the work -------------------------------------------------------------------------------------------

  private enqueue(model: string, mode: 'warm' | 'pin', reason: string): void {
    if (this.running.get(model)?.mode === mode || this.queue.some((job) => job.model === model && job.mode === mode)) return;
    this.queue.push({ model, mode, reason, abort: new AbortController(), state: 'queued', progress: null });
    this.finished.delete(model);
    this.pump();
  }

  private pump(): void {
    const cfg = this.cfg();
    while (this.runners < cfg.throttle.max_streams && this.queue.length) {
      this.runners++;
      void this.runner().finally(() => {
        this.runners--;
      });
    }
  }

  private async runner(): Promise<void> {
    for (;;) {
      if (this.stopped) return;
      const job = this.queue.shift();
      if (!job) return;
      this.running.set(job.model, job);
      try {
        await this.runJob(job);
        if (job.state !== 'paused') this.finished.set(job.model, { state: 'done', error: null });
        else this.finished.set(job.model, { state: 'paused', error: this.pausedReason });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const cancelled = job.abort.signal.aborted;
        this.finished.set(job.model, { state: cancelled ? 'cancelled' : 'error', error: cancelled ? null : message });
        if (!cancelled) this.note(`${job.model}: ${job.mode === 'pin' ? 'pinning' : 'warming'} failed: ${message}`);
      } finally {
        this.running.delete(job.model);
        this.filesAt = 0;
        this.emit('change');
      }
      const pause = this.cfg().throttle.pause_ms;
      if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause).unref());
    }
  }

  /** A live replica of a model that serves its weights from the page cache, and why warming must wait for it. */
  private heavyReplica(totalMb: number): string | null {
    return this.heavyModel(totalMb)?.reason ?? null;
  }

  private heavyModel(totalMb: number): { model: string; reason: string } | null {
    for (const replica of this.host.replicas()) {
      if (replica.state !== 'loading' && replica.state !== 'ready') continue;
      const spec = this.host.spec(replica.model);
      if (spec && spec.hostRamMb > 0 && spec.hostRamMb >= totalMb * HEAVY_HOST_RAM_SHARE) {
        return { model: replica.model, reason: `${replica.model} is ${replica.state === 'loading' ? 'loading' : 'running'} from RAM (${(spec.hostRamMb / 1024).toFixed(0)} GB); warming other models would push its weights out` };
      }
    }
    return null;
  }

  /**
   * A model that runs from RAM just appeared: stop warming, and hand the page cache other models' warm files hold
   * back to the kernel (their disk files are untouched; they warm again once the model is gone). Without this the
   * pages warmed earlier stay "active" and the new model's pages, read once per prompt, are evicted first: DeepSeek
   * V4.1 read prompts at 1 token/s, and at 29-39 once the others were dropped. Files the model itself uses (its split
   * shards and `--ple`/`--shard` files, hard links included) are kept.
   */
  private async yieldTo(model: string): Promise<void> {
    this.cancelAll(`${model} runs from RAM`);
    const own = new Set<string>();
    for (const path of modelFilesOnDisk(this.host.config(), model, this.defs().find((def) => def.id === model)?.files ?? [])) {
      const id = inodeOf(path);
      if (id) own.add(id);
    }
    const drop = (this.deps.dropCache ?? dropPageCache);
    let files = 0;
    for (const def of this.defs()) {
      if (def.id === model || this.isPinned(def)) continue;
      for (const path of def.files) {
        const id = inodeOf(path);
        if (!id || own.has(id)) continue;
        if (await drop(path)) files++;
      }
    }
    this.note(`${model} runs from RAM: warming paused, the page cache of ${files} other model file(s) released`);
    this.filesAt = 0;
    this.emit('change');
  }

  /** Follow the model that runs from RAM: note when it leaves. */
  private trackHeavy(model: string | null): void {
    if (model) this.heavyLeft = null;
    else if (this.heavySeen) this.heavyLeft = { model: this.heavySeen, at: this.now() };
    this.heavySeen = model;
  }

  /**
   * Why automatic warming still waits after a model that runs from RAM unloaded (`resume_after_heavy_s`), or null.
   * Its pages stay for a quick return; a model the pool holds back for host RAM ends the wait.
   */
  private heavyHold(cfg: PreloadConfig): string | null {
    const left = this.heavyLeft;
    if (!left || cfg.resume_after_heavy_s <= 0) return null;
    const remaining = left.at + cfg.resume_after_heavy_s - this.now();
    if (remaining <= 0 || this.host.waitingForRam().length > 0) {
      this.heavyLeft = null;
      return null;
    }
    return `${left.model} ran from RAM until recently; automatic warming waits ${cfg.resume_after_heavy_s} s after it left (resume_after_heavy_s) so its pages stay for a quick return`;
  }

  private pauseFor(cfg: PreloadConfig, floor: number): string | null {
    const heavyMem = this.meminfo();
    const heavy = heavyMem ? this.heavyReplica(heavyMem.totalMb) : null;
    if (heavy) return heavy;
    const psi = cfg.psi.enabled ? this.psi() : null;
    if (psi && psi.some_avg10 > cfg.psi.max_some_avg10) return `memory pressure: PSI some avg10 ${psi.some_avg10.toFixed(1)}% is above ${cfg.psi.max_some_avg10}%`;
    const mem = this.meminfo();
    if (mem && mem.availableMb < floor) return `free RAM ${(mem.availableMb / 1024).toFixed(1)} GB is below the floor of ${(floor / 1024).toFixed(1)} GB`;
    return null;
  }

  private async runJob(job: Job): Promise<void> {
    const def = this.defs().find((entry) => entry.id === job.model);
    if (!def) throw new Error('the model is no longer configured');
    await this.refreshFiles(true);
    const cfg = this.cfg();
    const mem = this.meminfo();
    if (!mem) throw new Error('cannot read /proc/meminfo');
    const floor = floorMb(mem.totalMb, cfg.floor);
    const pin = job.mode === 'pin';
    // What still needs reading.
    const todo = def.files.filter((path) => {
      const file = this.fileInfo(path);
      if (file.missing) return false;
      if (pin) return this.pins.resolve(path) === null;
      return file.cached === null || file.cached < file.size * Math.min(0.995, cfg.rewarm_below_pct / 100) || job.reason.startsWith('on demand');
    });
    const missing = def.files.filter((path) => this.fileInfo(path).missing);
    if (missing.length) this.note(`${def.id}: ${missing.length} file(s) not found (${missing.map((path) => basename(path)).join(', ')})`);
    const total = todo.reduce((sum, path) => sum + this.fileInfo(path).size, 0);
    if (pin) {
      const { budget } = this.budget(mem, cfg, this.defs());
      const ownPinned = this.pins.pinnedBytes(def.id);
      if (this.pins.ensureDir()) throw new Error(this.pins.problem ?? 'pin directory unusable');
      if (!this.ramFs(this.pins.dir).ok) throw new Error(`${this.pins.dir} is not on tmpfs`);
      if (total / MB > budget.pinnableMb) {
        // Does not fit: keep it warm instead, and say why.
        this.note(`${def.id}: not pinned, ${(total / 2 ** 30).toFixed(1)} GB does not fit the pin budget (${(budget.pinnableMb / 1024).toFixed(1)} GB left); kept warm instead`);
        job.mode = 'warm';
        void ownPinned;
        return this.runJob(job);
      }
    }
    const started = this.now();
    let doneBefore = 0;
    job.state = pin ? 'pinning' : 'warming';
    job.progress = { done_bytes: 0, total_bytes: total, file: null, mb_per_s: 0, eta_s: null, started_at: started };
    this.emit('change');
    for (const path of todo) {
      const file = this.fileInfo(path);
      const notCached = file.size - (file.cached ?? 0);
      // Never start a file that would take RAM below the floor (warm) or that the floor cannot afford (pin).
      const now = this.meminfo();
      if (now && now.availableMb - notCached / MB < floor && !pin) {
        this.pausedReason = `${def.id}: ${basename(path)} would take free RAM below the floor; skipped until there is room`;
        this.note(this.pausedReason);
        job.state = 'paused';
        return;
      }
      const real = file.disk;
      const release = await this.gate.acquire({ device: real.device ?? real.mount, path }, job.abort.signal);
      let pausedSince: number | null = null;
      const fileStart = Date.now();
      const cachedAtStart = file.cached ?? 0;
      try {
        job.progress.file = path;
        const options = {
          chunkBytes: cfg.throttle.chunk_mb * MB,
          mbPerS: this.rateCap(path, cfg),
          signal: job.abort.signal,
          onProgress: (bytes: number) => {
            const progress = job.progress as PreloadProgress;
            progress.done_bytes = doneBefore + bytes;
            const elapsed = Math.max(0.001, this.now() - started);
            progress.mb_per_s = Math.round((progress.done_bytes / 1e6 / elapsed) * 10) / 10;
            progress.eta_s = progress.mb_per_s > 0 ? Math.round((total - progress.done_bytes) / 1e6 / progress.mb_per_s) : null;
          },
          pauseReason: () => {
            const reason = this.pauseFor(cfg, floor);
            if (reason && pausedSince !== null && Date.now() - pausedSince > MAX_PAUSE_MS) job.abort.abort(new Error(`paused too long: ${reason}`));
            return reason;
          },
          onPause: (reason: string | null) => {
            this.pausedReason = reason ? `${def.id}: ${reason}` : null;
            pausedSince = reason ? Date.now() : null;
            job.state = reason ? 'paused' : pin ? 'pinning' : 'warming';
            if (reason) this.note(`${def.id}: paused, ${reason}`);
            this.emit('change');
          },
        };
        if (pin) {
          let before;
          try {
            before = statSync(path);
          } catch {
            continue;
          }
          this.pins.prepareModelDir(def.id);
          const copy = this.pins.copyPathFor(def.id, path);
          this.copying.add(`${copy}.partial`);
          let result;
          try {
            result = await copyThrough(path, copy, options);
          } finally {
            this.copying.delete(`${copy}.partial`);
          }
          const after = statSync(path);
          if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || result.bytes !== before.size) {
            this.pins.drop(path);
            throw new Error(`${basename(path)} changed while it was copied`);
          }
          this.pins.record({ model: def.id, source: path, copy, size: before.size, mtime_ms: before.mtimeMs, ino: before.ino, sha256: result.sha256, copied_at: this.now() });
          this.learnRate(real, result.bytes, result.ms, cachedAtStart, file.size, options.mbPerS);
        } else {
          const result = await readThrough(path, options);
          this.learnRate(real, result.bytes, result.ms, cachedAtStart, file.size, options.mbPerS);
        }
      } finally {
        release();
        void fileStart;
      }
      doneBefore += file.size;
      if (cfg.throttle.pause_ms > 0) await new Promise((resolve) => setTimeout(resolve, cfg.throttle.pause_ms).unref());
    }
    this.pausedReason = null;
    job.state = 'done';
    this.persisted.last_warmed[def.id] = this.now();
    this.note(`${def.id}: ${pin ? 'pinned' : 'warm'} (${(total / 2 ** 30).toFixed(1)} GB read, ${job.reason})`);
    this.host.audit(pin ? 'preload.pin' : 'preload.warm', def.id, { bytes: total, reason: job.reason });
    this.saveSoon();
  }

  /** Remember how fast a disk reads, from a file that was mostly not cached (a real disk read). */
  private learnRate(disk: DiskInfo, bytes: number, ms: number, cachedAtStart: number, size: number, cap: number): void {
    if (!disk.device || bytes < 256 * MB || cachedAtStart > size * 0.1) return;
    const observed = bytes / 1e6 / (ms / 1000);
    // A read held back by the throttle says only that the disk is at least that fast.
    const rate = observed >= cap * 0.9 ? Math.max(observed, defaultDiskMbPerS(disk.rotational)) : observed;
    this.persisted.disk_mb_per_s[disk.device] = Math.round(rate);
  }

  // ---- reconcile: make reality match the settings -----------------------------------------------------------

  private async cleanupPins(atStart: boolean): Promise<void> {
    const cfg = this.cfg();
    const defs = this.defs();
    const wanted = new Map<string, Set<string>>();
    for (const def of defs) if (effectiveMode(cfg, def).mode === 'pin') wanted.set(def.id, new Set(def.files));
    const loading = new Set(this.host.replicas().filter((replica) => replica.state === 'loading').map((replica) => replica.model));
    const removed = this.pins.cleanup((entry) => loading.has(entry.model) || (wanted.get(entry.model)?.has(entry.source) ?? false), this.copying);
    for (const message of removed) this.note(`removed pinned copy ${message}`);
    if (removed.length) this.host.audit('preload.cleanup', null, { removed });
    if (atStart && cfg.pin.verify_sha_on_start) {
      for (const entry of this.pins.entries()) {
        try {
          if ((await sha256File(entry.copy)) !== entry.sha256) {
            this.pins.drop(entry.source);
            this.note(`${entry.model}: pinned copy of ${basename(entry.source)} failed its hash check and was removed`);
          }
        } catch {
          this.pins.drop(entry.source);
        }
      }
    }
  }

  /** Bring every model to its mode: pin, warm what was evicted, release copies no longer wanted. */
  async reconcile(reason: string): Promise<void> {
    if (this.stopped) return;
    await this.cleanupPins(false);
    await this.refreshFiles(true);
    const cfg = this.cfg();
    if (!cfg.enabled) return;
    const mem = AUTOMATIC_REASONS.has(reason) ? this.meminfo() : null;
    const heavyNow = mem ? this.heavyModel(mem.totalMb) : null;
    if (mem) this.trackHeavy(heavyNow?.model ?? null);
    const heavy = heavyNow?.reason ?? (AUTOMATIC_REASONS.has(reason) ? this.heavyHold(cfg) : null);
    if (heavy) {
      if (this.pausedReason !== heavy) this.note(`${reason} skipped: ${heavy}`);
      this.pausedReason = heavy;
      this.emit('change');
      return;
    }
    if (this.queue.length === 0 && this.running.size === 0) this.pausedReason = null;
    const defs = rankModels(this.defs().map((def) => ({ ...def, lastUsedAt: this.lastUsed(def.id) })), cfg.order);
    for (const def of defs) {
      const { mode } = effectiveMode(cfg, def);
      if (mode === 'off') continue;
      const held = this.releasedAt.get(def.id);
      if (mode === 'pin' && !(held && this.now() - held < RELEASE_HOLD_S)) {
        if (!this.isPinned(def)) this.enqueue(def.id, 'pin', reason);
        continue;
      }
      const behind = def.files.some((path) => {
        const file = this.fileInfo(path);
        return !file.missing && file.cached !== null && file.size - file.cached > Math.min(64 * MB, file.size * 0.05) && file.cached < file.size * (cfg.rewarm_below_pct / 100);
      });
      if (behind) this.enqueue(def.id, 'warm', reason);
    }
  }

  // ---- when RAM gets tight ----------------------------------------------------------------------------------

  /**
   * Every few seconds: when the pool holds a model back for lack of host RAM, or free RAM is below the floor,
   * release pinned copies lowest priority first (`pin.when_tight: release_lowest`). Never a copy a loading model reads.
   */
  async relieve(): Promise<string[]> {
    this.trackReplicas();
    const heavyMem = this.meminfo();
    const heavy = heavyMem ? this.heavyModel(heavyMem.totalMb)?.model ?? null : null;
    if (heavyMem) this.trackHeavy(heavy);
    if (heavy !== this.yieldedTo) {
      this.yieldedTo = heavy;
      if (heavy && this.cfg().enabled) await this.yieldTo(heavy);
    }
    const cfg = this.cfg();
    if (cfg.pin.when_tight !== 'release_lowest' || this.pins.entries().length === 0) return [];
    const mem = this.meminfo();
    if (!mem) return [];
    const replicas = this.host.replicas();
    const floor = floorMb(mem.totalMb, cfg.floor);
    let need = 0;
    const protect = new Set<string>();
    const why: string[] = [];
    const reserve = this.host.reserveMb();
    const admissible = mem.availableMb - this.committedMb();
    for (const model of this.host.waitingForRam()) {
      const spec = this.host.spec(model);
      if (!spec) continue;
      const shortfall = ramShortfallMb(admissible, spec, reserve);
      if (shortfall > 0) {
        need = Math.max(need, shortfall);
        protect.add(model);
        why.push(`${model} needs ${shortfall} MiB more to start`);
      }
    }
    if (mem.availableMb < floor) {
      need = Math.max(need, floor - mem.availableMb);
      why.push(`free RAM is below the floor`);
    }
    if (need <= 0) return [];
    const defs = this.defs();
    const ranked = rankModels(defs.map((def) => ({ ...def, lastUsedAt: this.lastUsed(def.id) })), cfg.order);
    const rank = new Map(ranked.map((def, index) => [def.id, index + 1]));
    const pinnedModels = [...new Set(this.pins.entries().map((entry) => entry.model))];
    const order = releaseOrder(
      pinnedModels.map((id) => ({
        id,
        rank: rank.get(id) ?? 1e6,
        sizeMb: this.pins.pinnedBytes(id) / MB,
        loading: replicas.some((replica) => replica.model === id && replica.state === 'loading'),
        running: replicas.some((replica) => replica.model === id && (replica.state === 'ready' || replica.state === 'draining')),
      })),
      need,
      protect,
    );
    for (const id of order) {
      const freed = this.pins.dropModel(id);
      this.releasedAt.set(id, this.now());
      this.cancel(id, 'released for RAM');
      const message = `released the pinned copy of ${id} (${(freed / 2 ** 30).toFixed(1)} GB): ${why.join('; ')}`;
      this.note(message);
      this.host.audit('preload.release', id, { bytes: freed, reason: why.join('; ') });
      this.host.log.warn({ model: id, bytes: freed }, message);
    }
    if (order.length) this.host.schedule();
    return order;
  }

  // ---- load timeline ----------------------------------------------------------------------------------------

  private trackReplicas(): void {
    const replicas = this.host.replicas();
    const seen = new Set<string>();
    for (const replica of replicas) {
      seen.add(replica.id);
      if (replica.lastUsedAt) this.persisted.last_used[replica.model] = Math.max(this.persisted.last_used[replica.model] ?? 0, replica.lastUsedAt);
      const start = this.loadStarts.get(replica.id);
      if (replica.state === 'loading' && !start) this.noteLoadStart(replica.id, replica.model);
      else if (start && replica.state !== 'loading') {
        this.loadStarts.delete(replica.id);
        this.recordLoad(start, replica.state === 'ready' || replica.state === 'draining');
      }
    }
    for (const [id, start] of this.loadStarts) {
      if (!seen.has(id)) {
        this.loadStarts.delete(id);
        this.recordLoad(start, false);
      }
    }
  }

  /** Called on a replica event as well as on the tick, so short loads are caught. */
  onReplica(replica: { id: string; model: string; state: string }): void {
    if (replica.state === 'loading' && !this.loadStarts.has(replica.id)) this.noteLoadStart(replica.id, replica.model);
    else if (replica.state !== 'loading') {
      const start = this.loadStarts.get(replica.id);
      if (start) {
        this.loadStarts.delete(replica.id);
        this.recordLoad(start, replica.state === 'ready');
      }
    }
  }

  private noteLoadStart(replicaId: string, model: string): void {
    const def = this.defs().find((entry) => entry.id === model);
    const entry = { model, at: this.now(), cachedPct: null as number | null, pinned: def ? this.isPinned(def) : false };
    this.loadStarts.set(replicaId, entry);
    if (def && !entry.pinned) {
      // The share in RAM when the load began (mincore does not fault anything in).
      void this.probe(def.files)
        .then((cached) => {
          let size = 0;
          let inRam = 0;
          for (const path of def.files) {
            const file = this.fileInfo(path);
            size += file.size;
            inRam += Math.min(file.size, cached.get(path) ?? 0);
          }
          entry.cachedPct = size ? Math.round((inRam / size) * 1000) / 10 : null;
        })
        .catch(() => undefined);
    } else if (entry.pinned) entry.cachedPct = 100;
  }

  private recordLoad(start: { model: string; at: number; cachedPct: number | null; pinned: boolean }, ok: boolean): void {
    const seconds = Math.round((this.now() - start.at) * 10) / 10;
    const pct = start.cachedPct;
    const source: PreloadLoadTime['source'] = start.pinned ? 'pinned' : pct === null ? 'unknown' : pct >= 90 ? 'warm' : pct >= 20 ? 'partial' : 'cold';
    this.persisted.load_times.push({ time: this.now(), model: start.model, seconds, cached_pct: pct, source, ok });
    if (this.persisted.load_times.length > LOAD_TIMES_KEPT) this.persisted.load_times.splice(0, this.persisted.load_times.length - LOAD_TIMES_KEPT);
    this.saveSoon();
  }

  // ---- notes and state --------------------------------------------------------------------------------------

  private note(message: string): void {
    this.persisted.events.push({ time: this.now(), message });
    if (this.persisted.events.length > EVENTS_KEPT) this.persisted.events.splice(0, this.persisted.events.length - EVENTS_KEPT);
    this.host.log.info({ preload: true }, message);
    this.saveSoon();
  }

  private loadState(): void {
    if (!this.deps.stateFile) return;
    try {
      const parsed = JSON.parse(readFileSync(this.deps.stateFile, 'utf8')) as Partial<Persisted>;
      this.persisted = {
        last_warmed: parsed.last_warmed ?? {},
        last_used: parsed.last_used ?? {},
        disk_mb_per_s: parsed.disk_mb_per_s ?? {},
        load_times: Array.isArray(parsed.load_times) ? parsed.load_times.slice(-LOAD_TIMES_KEPT) : [],
        events: Array.isArray(parsed.events) ? parsed.events.slice(-EVENTS_KEPT) : [],
      };
    } catch {
      // First start.
    }
  }

  private saveSoon(): void {
    if (!this.deps.stateFile || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flushState();
    }, 2000);
    this.saveTimer.unref();
  }

  flushState(): void {
    if (!this.deps.stateFile) return;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    try {
      const tmp = `${this.deps.stateFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.persisted), { mode: 0o600 });
      renameSync(tmp, this.deps.stateFile);
    } catch (error) {
      this.host.log.warn({ error: error instanceof Error ? error.message : String(error) }, 'could not save the preload state');
    }
  }
}

export const PRELOAD_STATE_FILE = 'preload.json';
export const preloadStateFile = (stateDir: string): string => join(stateDir, PRELOAD_STATE_FILE);
