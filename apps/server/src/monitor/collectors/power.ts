import { readFileSync, statSync } from 'node:fs';
import type { MonitorPower } from '@moonpie/shared';
import type { GpuReading } from './gpu.js';
import { HealthTracker, round, type CollectorHealth } from './types.js';

/** Reads a small JSON file; null when it is absent or not JSON. */
export type JsonReader = (file: string) => unknown | null;

const parsed = new Map<string, { mtimeMs: number; size: number; doc: unknown }>();

/** Parses the file again only when it changed: the sampler asks every tick, the writer writes every few seconds. */
export const readJsonFile: JsonReader = (file) => {
  try {
    const stat = statSync(file);
    const cached = parsed.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.doc;
    const doc = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    parsed.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, doc });
    return doc;
  } catch {
    parsed.delete(file);
    return null;
  }
};

function rec(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function wattsMap(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, inner] of Object.entries(rec(value) ?? {})) {
    const watts = num(rec(inner)?.watts ?? inner);
    if (watts !== null) out[key] = round(watts, 1);
  }
  return out;
}

const sum = (map: Record<string, number>): number | null => (Object.keys(map).length ? round(Object.values(map).reduce((a, b) => a + b, 0), 1) : null);

/** What the server needs from a sensors file, whichever program wrote it. */
export interface SensorsReading {
  time: number;
  wall: { watts: number; avg_w: number | null; min_w: number | null; max_w: number | null; period_s: number | null; source: string } | null;
  cpu_packages_w: Record<string, number>;
  dram_sockets_w: Record<string, number>;
  rapl_source: string | null;
  psus: MonitorPower['psus'];
  fans: MonitorPower['fans'];
  bmc_temps: NonNullable<MonitorPower['bmc_temps']>;
}

/**
 * `state/sensors.json` as written by `sensors/moonpie-sensors.py` (schema 1). Each source carries its own status and
 * time; a source that is not `ok`, or older than `staleS`, is dropped on its own.
 */
export function parseSensorsFile(doc: unknown, now: number, staleS: number): SensorsReading | null {
  const root = rec(doc);
  const time = num(root?.time);
  if (!root || time === null || root.schema !== 1 || now - time > staleS) return null;
  const fresh = (section: Record<string, unknown> | null, maxAge = staleS): boolean => !!section && section.status === 'ok' && now - (num(section.time) ?? time) <= maxAge;
  const wall = rec(root.wall);
  const rapl = rec(root.rapl);
  const psus = rec(root.psus);
  const fans = rec(root.fans);
  const temps = rec(root.temps);
  // PSU and fan readings come from a slow IPMI cycle (about once a minute), so they may be older.
  const slowAge = Math.max(staleS, 180);
  const wallW = fresh(wall) ? num(wall?.watts) : null;
  return {
    time,
    wall: wallW === null ? null : { watts: wallW, avg_w: num(wall?.avg_w), min_w: num(wall?.min_w), max_w: num(wall?.max_w), period_s: num(wall?.period_s), source: String(wall?.source ?? 'wall power meter') },
    cpu_packages_w: fresh(rapl) ? wattsMap(rapl?.packages) : {},
    dram_sockets_w: fresh(rapl) ? wattsMap(rapl?.dram) : {},
    rapl_source: fresh(rapl) ? String(rapl?.source ?? 'Intel RAPL') : null,
    psus: fresh(psus, slowAge) && Array.isArray(psus?.units)
      ? psus.units.map(rec).filter((unit): unit is Record<string, unknown> => !!unit && num(unit.output_w) !== null).map((unit) => ({ psu: num(unit.psu) ?? 0, output_w: num(unit.output_w) as number, status: String(unit.status ?? '') }))
      : [],
    fans: fresh(fans, slowAge) && Array.isArray(fans?.units)
      ? fans.units.map(rec).filter((unit): unit is Record<string, unknown> => !!unit).map((unit) => ({ name: String(unit.name ?? 'fan'), pct: num(unit.pct), rpm: num(unit.rpm) }))
      : [],
    // Temperature records are the slowest BMC read (the helper may also skip them: `--no-temps`). A reading outside
    // what a board sensor can show is a BMC glitch, not a temperature.
    bmc_temps: fresh(temps, slowAge) && Array.isArray(temps?.units)
      ? temps.units
          .map(rec)
          .filter((unit): unit is Record<string, unknown> => !!unit && typeof unit.name === 'string' && unit.name.length > 0 && num(unit.temp_c) !== null && (unit.temp_c as number) > -60 && (unit.temp_c as number) < 200)
          .slice(0, 64)
          .map((unit) => ({ name: (unit.name as string).slice(0, 64), temp_c: round(unit.temp_c as number, 1) }))
      : [],
  };
}

/** The legacy `/var/lib/ai3d-power/power.json` (written by the old stack's power service): only its `now` object is used. */
export function parseLegacyPowerFile(doc: unknown, now: number, staleS: number): SensorsReading | null {
  const current = rec(rec(doc)?.now);
  const time = num(current?.time);
  if (!current || time === null || now - time > staleS) return null;
  const sources = rec(current.sources);
  const wallW = num(current.wall_w);
  const packages = wattsMap(current.cpu_packages_w);
  return {
    time,
    wall: wallW === null ? null : { watts: wallW, avg_w: num(current.wall_avg_w), min_w: num(current.wall_min_w), max_w: num(current.wall_max_w), period_s: num(current.wall_period_s), source: String(sources?.wall ?? 'IPMI DCMI') },
    cpu_packages_w: packages,
    dram_sockets_w: wattsMap(current.dram_sockets_w),
    rapl_source: Object.keys(packages).length ? 'Intel RAPL counters (legacy power monitor)' : null,
    psus: Array.isArray(current.psus)
      ? current.psus.map(rec).filter((unit): unit is Record<string, unknown> => !!unit && num(unit.output_w) !== null).map((unit) => ({ psu: num(unit.psu) ?? 0, output_w: num(unit.output_w) as number, status: String(unit.status ?? '') }))
      : [],
    fans: [],
    bmc_temps: [],
  };
}

export interface EnergyState {
  kwh: number;
  since: number;
  /** UTC day (`YYYY-MM-DD`) that `day_kwh` belongs to. */
  day: string;
  day_kwh: number;
}

export interface PowerOptions {
  sensorsFile: string;
  /** Read when `sensorsFile` does not exist (the path the systemd unit writes to). */
  fallbackSensorsFile?: string | null;
  legacyFile: string | null;
  staleS: number;
  pricePerKwh: number;
  currency: string;
}

/**
 * Wall, CPU and DRAM power come from the sensors helper's JSON (it needs root; this server does not). Without it
 * the total is the sum of GPU board power, and `basis` says so. Energy is integrated here from the best total.
 */
export class PowerCollector {
  private readonly tracker = new HealthTracker();
  private lastIntegration: number | null = null;
  private sensorsSeen = false;

  constructor(
    private options: PowerOptions,
    private energy: EnergyState,
    private readonly readJson: JsonReader = readJsonFile,
  ) {}

  configure(options: PowerOptions): void {
    this.options = options;
  }

  energyState(): EnergyState {
    return this.energy;
  }

  /** Add an imported baseline (the legacy ledger) to the running total. */
  setEnergy(state: EnergyState): void {
    this.energy = state;
  }

  collect(now: number, gpus: readonly GpuReading[], maxGapS: number): MonitorPower {
    const { options } = this;
    let file = options.sensorsFile;
    let doc = this.readJson(file);
    if (doc === null && options.fallbackSensorsFile) {
      doc = this.readJson(options.fallbackSensorsFile);
      if (doc !== null) file = options.fallbackSensorsFile;
    }
    let reading = doc === null ? null : parseSensorsFile(doc, now, options.staleS);
    const present = doc !== null;
    const fileTime = present ? num(rec(doc)?.time) : null;
    let note: string | null = null;
    if (present) this.sensorsSeen = true;
    if (!reading && options.legacyFile) {
      reading = parseLegacyPowerFile(this.readJson(options.legacyFile), now, options.staleS);
      if (reading) note = 'using the legacy power file';
    }
    const stale = present && !reading;
    if (reading) this.tracker.ok(now, note);
    else if (stale) this.tracker.fail(`sensors file is stale (${fileTime === null ? 'unreadable' : `${Math.round(now - fileTime)} s old`})`);
    else if (this.sensorsSeen) this.tracker.fail('sensors file disappeared');
    else this.tracker.ok(now, 'no sensors helper: power is GPU board power only');

    const gpuWatts = gpus.map((gpu) => gpu.power_w).filter((watts): watts is number => watts !== null);
    const gpusW = gpuWatts.length ? round(gpuWatts.reduce((a, b) => a + b, 0), 1) : null;
    const limits = gpus.map((gpu) => gpu.power_limit_w).filter((watts): watts is number => watts !== null);
    const cpuW = reading ? sum(reading.cpu_packages_w) : null;
    const dramW = reading ? sum(reading.dram_sockets_w) : null;
    const wallW = reading?.wall?.watts ?? null;
    let total: number | null = null;
    let basis: MonitorPower['basis'] = 'none';
    if (wallW !== null) {
      total = wallW;
      basis = 'wall';
    } else if (cpuW !== null) {
      total = round((gpusW ?? 0) + cpuW + (dramW ?? 0), 1);
      basis = 'components';
    } else if (gpusW !== null) {
      total = gpusW;
      basis = 'gpus';
    }
    this.integrate(now, total, maxGapS);
    return {
      total_w: total,
      basis,
      wall_w: wallW,
      wall_avg_w: reading?.wall?.avg_w ?? null,
      wall_min_w: reading?.wall?.min_w ?? null,
      wall_max_w: reading?.wall?.max_w ?? null,
      wall_period_s: reading?.wall?.period_s ?? null,
      gpus_w: gpusW,
      cpu_w: cpuW,
      dram_w: dramW,
      other_w: wallW === null ? null : round(wallW - (gpusW ?? 0) - (cpuW ?? 0) - (dramW ?? 0), 1),
      cpu_packages_w: reading?.cpu_packages_w ?? {},
      dram_sockets_w: reading?.dram_sockets_w ?? {},
      gpu_power_limit_w: limits.length ? round(limits.reduce((a, b) => a + b, 0), 1) : null,
      psus: reading?.psus ?? [],
      fans: reading?.fans ?? [],
      bmc_temps: reading?.bmc_temps ?? [],
      sources: {
        wall: reading?.wall?.source ?? null,
        cpu: cpuW === null ? null : reading?.rapl_source ?? null,
        dram: dramW === null ? null : reading?.rapl_source ?? null,
        gpu: gpusW === null ? null : 'nvidia-smi board power',
      },
      sensors: { file, present, age_s: fileTime === null ? null : round(Math.max(0, now - fileTime), 1), stale },
      price_per_kwh: options.pricePerKwh,
      currency: options.currency,
      cost_per_hour: total === null ? null : round((total / 1000) * options.pricePerKwh, 4),
      energy_kwh: round(this.energy.kwh, 4),
      energy_since: this.energy.since,
      energy_today_kwh: round(this.energy.day_kwh, 4),
    };
  }

  /** kWh += W x s / 3.6e6. A gap longer than `maxGapS` (server stopped, sampler stalled) is not counted. */
  private integrate(now: number, watts: number | null, maxGapS: number): void {
    const last = this.lastIntegration;
    this.lastIntegration = now;
    const day = new Date(now * 1000).toISOString().slice(0, 10);
    if (day !== this.energy.day) this.energy = { ...this.energy, day, day_kwh: 0 };
    if (last === null || watts === null) return;
    const dt = now - last;
    if (dt <= 0 || dt > maxGapS) return;
    const kwh = (watts * dt) / 3.6e6;
    this.energy.kwh += kwh;
    this.energy.day_kwh += kwh;
  }

  health(): CollectorHealth {
    return this.tracker.get();
  }
}
