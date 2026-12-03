import type { MonitorGpu } from '@moonpie/shared';
import type { CommandRunner, LineProcess, LineSpawner } from '../exec.js';
import { HealthTracker, type CollectorHealth } from './types.js';

/**
 * Fields of the fast query, in order. `clocks_throttle_reasons.active` is a bit mask. All of them are cheap to read;
 * `power.draw` is not (about 3 ms of kernel time per GPU on this driver, six times everything else together), so it
 * has its own, slower loop.
 */
export const GPU_QUERY_FIELDS = [
  'index',
  'uuid',
  'name',
  'utilization.gpu',
  'memory.used',
  'memory.total',
  'temperature.gpu',
  'power.limit',
  'fan.speed',
  'clocks_throttle_reasons.active',
  'pcie.link.gen.current',
  'pcie.link.gen.max',
  'pcie.link.width.current',
] as const;

/** ECC counters cost about 40 ms of kernel time per read on this driver, so they are read once a minute. */
export const GPU_ECC_FIELDS = ['index', 'ecc.errors.uncorrected.volatile.total', 'ecc.errors.corrected.volatile.total'] as const;
export const GPU_APPS_FIELDS = ['gpu_uuid', 'pid', 'process_name', 'used_memory'] as const;

/** Bits of `clocks_throttle_reasons.active` (nvml.h, nvmlClocksThrottleReason*). */
const THROTTLE_BITS: readonly [number, string][] = [
  [0x1, 'gpu_idle'],
  [0x2, 'applications_clocks_setting'],
  [0x4, 'sw_power_cap'],
  [0x8, 'hw_slowdown'],
  [0x10, 'sync_boost'],
  [0x20, 'sw_thermal_slowdown'],
  [0x40, 'hw_thermal_slowdown'],
  [0x80, 'hw_power_brake_slowdown'],
  [0x100, 'display_clock_setting'],
];
/** Reasons that mean the card is being held back by heat or a hardware fault. */
const SLOWDOWN_REASONS = new Set(['hw_slowdown', 'sw_thermal_slowdown', 'hw_thermal_slowdown', 'hw_power_brake_slowdown']);

export function decodeThrottle(mask: string): { reasons: string[]; throttled: boolean } {
  const value = Number.parseInt(mask.trim().replace(/^0x/i, ''), 16);
  if (!Number.isFinite(value)) return { reasons: [], throttled: false };
  // `gpu_idle` only says the clocks are low because nothing runs: not a reason anyone needs to see.
  const reasons = THROTTLE_BITS.filter(([bit, name]) => (value & bit) !== 0 && name !== 'gpu_idle').map(([, name]) => name);
  return { reasons, throttled: reasons.some((reason) => SLOWDOWN_REASONS.has(reason)) };
}

/** A CSV cell as a number; `[N/A]`, `N/A`, `[Not Supported]` and anything else unreadable become null. */
export function cell(value: string | undefined): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.startsWith('[') || /^n\/a$/i.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export type GpuReading = Omit<MonitorGpu, 'processes' | 'foreign_vram_mb' | 'resident_models' | 'temp_slowdown_c' | 'ecc_uncorrected' | 'ecc_corrected'>;

export const GPU_POWER_FIELDS = ['index', 'power.draw'] as const;

/** One line of the power loop: `index, watts`. */
export function parseGpuPowerLine(line: string): { index: number; power_w: number | null } | null {
  const cells = line.split(',');
  if (cells.length !== 2) return null;
  const index = cell(cells[0]);
  return index === null || !Number.isInteger(index) ? null : { index, power_w: cell(cells[1]) };
}

/** One line of `nvidia-smi --query-gpu=<GPU_QUERY_FIELDS> --format=csv,noheader,nounits`; null when it is not one. */
export function parseGpuLine(line: string, now: number): GpuReading | null {
  const cells = line.split(',').map((part) => part.trim());
  if (cells.length !== GPU_QUERY_FIELDS.length) return null;
  const index = cell(cells[0]);
  if (index === null || !Number.isInteger(index)) return null;
  const throttle = decodeThrottle(cells[9] ?? '');
  return {
    index,
    uuid: cells[1] ?? '',
    name: cells[2] ?? '',
    util_pct: cell(cells[3]),
    vram_used_mb: cell(cells[4]),
    vram_total_mb: cell(cells[5]),
    temp_c: cell(cells[6]),
    power_w: null,
    power_limit_w: cell(cells[7]),
    fan_pct: cell(cells[8]),
    throttled: throttle.throttled,
    throttle_reasons: throttle.reasons,
    pcie: { gen: cell(cells[10]), gen_max: cell(cells[11]), width: cell(cells[12]) },
    sampled_at: now,
  };
}

export interface GpuApp {
  gpu_uuid: string;
  pid: number;
  name: string;
  vram_mb: number;
}

/** `nvidia-smi --query-compute-apps=gpu_uuid,pid,process_name,used_memory --format=csv,noheader,nounits`. */
export function parseGpuApps(text: string): GpuApp[] {
  const apps: GpuApp[] = [];
  for (const line of text.split('\n')) {
    const cells = line.split(',').map((part) => part.trim());
    if (cells.length < 4) continue;
    const pid = cell(cells[1]);
    if (pid === null) continue;
    // A process name may itself hold a comma: everything between the pid and the last cell is the name.
    apps.push({ gpu_uuid: cells[0] ?? '', pid, name: cells.slice(2, -1).join(', '), vram_mb: cell(cells[cells.length - 1]) ?? 0 });
  }
  return apps;
}

export function parseGpuEcc(text: string): Map<number, { uncorrected: number | null; corrected: number | null }> {
  const out = new Map<number, { uncorrected: number | null; corrected: number | null }>();
  for (const line of text.split('\n')) {
    const cells = line.split(',');
    const index = cell(cells[0]);
    if (index === null || cells.length < 3) continue;
    out.set(index, { uncorrected: cell(cells[1]), corrected: cell(cells[2]) });
  }
  return out;
}

/** Slowdown thresholds from `nvidia-smi -q -d TEMPERATURE`, in GPU order. */
export function parseSlowdownTemps(text: string): (number | null)[] {
  const out: (number | null)[] = [];
  for (const block of text.split(/\nGPU [0-9A-Fa-f:.]+\n/).slice(1)) {
    const match = /GPU Slowdown Temp\s*:\s*(\d+(?:\.\d+)?)\s*C/.exec(block);
    out.push(match ? Number(match[1]) : null);
  }
  return out;
}

export interface GpuSnapshot {
  gpus: GpuReading[];
  apps: GpuApp[];
  ecc: Map<number, { uncorrected: number | null; corrected: number | null }>;
  slowdown: (number | null)[];
}

export interface GpuIntervals {
  /** Seconds between readings of everything but power. */
  fast: number;
  /** Seconds between power readings. */
  power: number;
  /** Seconds between per-process memory readings. */
  apps: number;
}

export interface GpuCollector {
  /** Begin sampling. Calling it again applies new intervals (only the loops whose interval changed restart). */
  start(intervals: GpuIntervals): void;
  /** Latest readings; `gpus` is empty when there is no fresh data. Never throws. */
  read(now: number): GpuSnapshot;
  /** ECC counters and thresholds (about once a minute). */
  refreshRare(now: number): Promise<void>;
  health(): CollectorHealth;
  stop(): void;
  /** Use another nvidia-smi binary from now on (`monitor.nvidia_smi` changed); empty switches GPU sampling off. */
  setBinary?(binary: string): void;
}

export interface NvidiaSmiOptions {
  binary: string;
  spawn: LineSpawner;
  run: CommandRunner;
  now?: () => number;
  /** Delay before restarting a dead nvidia-smi loop; doubles up to `maxRestartMs`. */
  restartMs?: number;
  maxRestartMs?: number;
}

/** One long-running `nvidia-smi … -lms N`, restarted with a growing delay when it dies. */
class Loop {
  private proc: LineProcess | null = null;
  private timer: NodeJS.Timeout | null = null;
  private generation = 0;
  private delay: number;
  private intervalS = 0;
  lastExit: string | null = null;

  constructor(
    private readonly options: NvidiaSmiOptions,
    private readonly args: string[],
    private readonly onLine: (line: string) => void,
  ) {
    this.delay = options.restartMs ?? 2000;
  }

  start(intervalS: number): void {
    if (this.proc && intervalS === this.intervalS) return;
    this.intervalS = intervalS;
    this.launch();
  }

  private launch(): void {
    const generation = (this.generation += 1);
    this.proc?.stop();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.proc = this.options.spawn(this.options.binary, [...this.args, '-lms', String(Math.round(this.intervalS * 1000))], {
      onLine: (line) => {
        if (generation !== this.generation) return;
        this.lastExit = null;
        this.delay = this.options.restartMs ?? 2000;
        this.onLine(line);
      },
      onExit: (reason) => {
        if (generation !== this.generation) return;
        this.lastExit = reason;
        this.proc = null;
        this.timer = setTimeout(() => this.launch(), this.delay);
        this.timer.unref();
        this.delay = Math.min(this.delay * 2, this.options.maxRestartMs ?? 60_000);
      },
    });
  }

  stop(): void {
    this.generation += 1;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.proc?.stop();
    this.proc = null;
  }
}

/**
 * Three long-running `nvidia-smi` loops (a new process per sample would cost several times more): the cheap fields
 * at the tick interval, power draw on its own slower loop, and per-process memory. ECC counters come from a short
 * query once a minute. A missing binary, a hung driver or garbage output all end as "no data" with a health note.
 */
export class NvidiaSmiCollector implements GpuCollector {
  private readonly tracker = new HealthTracker();
  private readonly latest = new Map<number, GpuReading>();
  private readonly power = new Map<number, { watts: number | null; at: number }>();
  private apps: GpuApp[] = [];
  private appsAt = 0;
  private ecc = new Map<number, { uncorrected: number | null; corrected: number | null }>();
  private slowdown: (number | null)[] = [];
  private slowdownRead = false;
  private intervals: GpuIntervals = { fast: 5, power: 5, apps: 10 };
  private stopped = true;
  /** `start` was called and `stop` was not: what `setBinary` restores after swapping the binary. */
  private wanted = false;
  private readonly now: () => number;
  private readonly loops: { fast: Loop; power: Loop; apps: Loop };
  private readonly options: NvidiaSmiOptions;

  constructor(options: NvidiaSmiOptions) {
    // A private copy: the loops read `binary` from it every time they launch, and `setBinary` changes it.
    this.options = options = { ...options };
    this.now = options.now ?? (() => Date.now() / 1000);
    const format = '--format=csv,noheader,nounits';
    this.loops = {
      fast: new Loop(options, [`--query-gpu=${GPU_QUERY_FIELDS.join(',')}`, format], (line) => {
        const reading = parseGpuLine(line, this.now());
        if (reading) this.latest.set(reading.index, reading);
      }),
      power: new Loop(options, [`--query-gpu=${GPU_POWER_FIELDS.join(',')}`, format], (line) => {
        const reading = parseGpuPowerLine(line);
        if (reading) this.power.set(reading.index, { watts: reading.power_w, at: this.now() });
      }),
      apps: new Loop(options, [`--query-compute-apps=${GPU_APPS_FIELDS.join(',')}`, format], (line) => {
        // Each round prints its rows in one burst and nothing in between: a line after a pause begins a new round.
        const now = this.now();
        const rows = parseGpuApps(line);
        if (rows.length === 0) return;
        this.apps = now - this.appsAt > 1 ? rows : [...this.apps, ...rows];
        this.appsAt = now;
      }),
    };
  }

  start(intervals: GpuIntervals): void {
    this.wanted = true;
    this.intervals = intervals;
    if (!this.options.binary) return;
    this.stopped = false;
    this.loops.fast.start(intervals.fast);
    this.loops.power.start(intervals.power);
    this.loops.apps.start(intervals.apps);
  }

  read(now: number): GpuSnapshot {
    if (!this.options.binary) {
      // Switched off on purpose (a host without NVIDIA cards): a note, not a failure, so no alert.
      this.tracker.ok(now, 'GPU sampling is disabled (monitor.nvidia_smi is empty)');
      return { gpus: [], apps: [], ecc: this.ecc, slowdown: [] };
    }
    const maxAge = Math.max(this.intervals.fast * 3, 10);
    const powerAge = Math.max(this.intervals.power * 3, 10);
    const gpus = [...this.latest.values()]
      .filter((gpu) => now - gpu.sampled_at <= maxAge)
      .sort((a, b) => a.index - b.index)
      .map((gpu) => {
        const power = this.power.get(gpu.index);
        return { ...gpu, power_w: power && now - power.at <= powerAge ? power.watts : null };
      });
    const exit = this.loops.fast.lastExit;
    if (gpus.length > 0) this.tracker.ok(now, this.loops.power.lastExit ? `power loop: nvidia-smi ${this.loops.power.lastExit}` : null);
    else if (exit) this.tracker.fail(`nvidia-smi ${exit}`);
    else this.tracker.fail(this.latest.size ? `no GPU reading for ${Math.round(maxAge)} s` : 'waiting for the first GPU reading');
    // A round with no process prints nothing at all: no rows for a few rounds means no processes.
    if (this.apps.length && now - this.appsAt > Math.max(this.intervals.apps * 2.5, 10)) this.apps = [];
    return { gpus, apps: gpus.length ? this.apps : [], ecc: this.ecc, slowdown: this.slowdown };
  }

  async refreshRare(_now?: number): Promise<void> {
    if (!this.options.binary || this.stopped) return;
    const ecc = await this.options.run(this.options.binary, [`--query-gpu=${GPU_ECC_FIELDS.join(',')}`, '--format=csv,noheader,nounits'], 6000);
    if (ecc.ok) this.ecc = parseGpuEcc(ecc.stdout);
    if (!this.slowdownRead) {
      const temps = await this.options.run(this.options.binary, ['-q', '-d', 'TEMPERATURE'], 6000);
      if (temps.ok) {
        this.slowdown = parseSlowdownTemps(temps.stdout);
        this.slowdownRead = true;
      }
    }
  }

  health(): CollectorHealth {
    return this.tracker.get();
  }

  stop(): void {
    this.stopped = true;
    this.wanted = false;
    for (const loop of Object.values(this.loops)) loop.stop();
  }

  /**
   * Swap the binary while running: the loops of the old one are stopped, what they read is dropped (readings of
   * another binary may describe other cards), and the loops start again with the new one when sampling was on.
   */
  setBinary(binary: string): void {
    if (binary === this.options.binary) return;
    const wanted = this.wanted;
    for (const loop of Object.values(this.loops)) loop.stop();
    this.stopped = true;
    this.options.binary = binary;
    this.latest.clear();
    this.power.clear();
    this.apps = [];
    this.appsAt = 0;
    this.ecc = new Map();
    this.slowdown = [];
    this.slowdownRead = false;
    this.tracker.fail(binary ? 'waiting for the first GPU reading' : 'GPU sampling is disabled (monitor.nvidia_smi is empty)');
    if (wanted) this.start(this.intervals);
  }
}

/** Test double: readings are whatever the test sets. */
export class FakeGpuCollector implements GpuCollector {
  gpus: GpuReading[] = [];
  apps: GpuApp[] = [];
  ecc = new Map<number, { uncorrected: number | null; corrected: number | null }>();
  slowdown: (number | null)[] = [];
  healthState: CollectorHealth = { ok: true, note: null, lastOkAt: null };
  intervals: GpuIntervals | null = null;
  starts = 0;
  reads = 0;
  stops = 0;
  /** Every binary `setBinary` was given, in order. */
  binaries: string[] = [];

  start(intervals: GpuIntervals): void {
    this.intervals = intervals;
    this.starts += 1;
  }

  read(now: number): GpuSnapshot {
    this.reads += 1;
    return { gpus: this.gpus.map((gpu) => ({ ...gpu, sampled_at: now })), apps: this.apps, ecc: this.ecc, slowdown: this.slowdown };
  }

  async refreshRare(): Promise<void> {}

  health(): CollectorHealth {
    return this.healthState;
  }

  stop(): void {
    this.stops += 1;
  }

  setBinary(binary: string): void {
    this.binaries.push(binary);
  }
}

export function fakeGpu(index: number, overrides: Partial<GpuReading> = {}): GpuReading {
  return {
    index,
    uuid: `GPU-fake-${index}`,
    name: 'Fake GPU',
    util_pct: 10,
    vram_used_mb: 1000,
    vram_total_mb: 32768,
    temp_c: 50,
    power_w: 60,
    power_limit_w: 185,
    fan_pct: null,
    throttled: false,
    throttle_reasons: [],
    pcie: { gen: 3, gen_max: 3, width: 16 },
    sampled_at: 0,
    ...overrides,
  };
}
