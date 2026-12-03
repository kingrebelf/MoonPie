/**
 * Thermals: profiles, quiet hours, the batch hold, and the bridge to the root helper `moonpie-thermal` (which owns the
 * GPU power limits and the BIOS fan profile). docs/OPERATIONS.md, "Thermals, fans and quiet hours".
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BIOS_THERMAL_VALUES,
  ThermalConfigSchema,
  nextQuietHoursChange,
  resolveThermalProfile,
  systemTimeZone,
  type BiosThermalValue,
  type PriorityClass,
  type ThermalAction,
  type ThermalConfig,
  type ThermalFan,
  type ThermalHelperLimits,
  type ThermalHelperProfile,
  type ThermalHelperState,
  type ThermalOverride,
  type ThermalProfileName,
  type ThermalStatus,
} from '@moonpie/shared';
import type { AppContext } from '../context.js';
import { readSetting, writeSetting } from '../monitor/lifetime.js';
import type { GpuThermal } from '../pool/types.js';
import { readHelperState, realProbe, socketTransport, type FileProbe, type HelperReply, type HelperRequest, type HelperTransport, type StateRead } from './helper.js';

const OVERRIDE_KEY = 'thermal.override';
/** The moonpie-sensors unit writes here; the monitor looks for `<home>/state/sensors.json` first. */
const SENSORS_UNIT_FILE = '/run/moonpie-sensors/sensors.json';
/** BMC temperatures worth showing beside the GPUs (HPE names: 01-Inlet Ambient, 02-CPU 1, 36-Sys Exhaust, 38-PCI 1 Zone ...). */
const BMC_INTEREST = /inlet|ambient|cpu|exhaust|pci \d+ zone/i;

export interface ThermalDeps {
  transport?: HelperTransport;
  probe?: FileProbe;
  /** Epoch milliseconds. */
  now?: () => number;
  readText?: (path: string) => Promise<string>;
  /** Time zone used when `quiet_hours.timezone` is null. */
  zone?: string;
  /** Owner of the helper's files; 0 except in tests. */
  rootUid?: number;
  /** Milliseconds between ticks; 0: no timer (tests call `tick`). */
  tickMs?: number;
}

/** Where the batch hold is applied: the LLM queue and the generator queue. */
export interface HoldTarget {
  setHold(held: ((cls: PriorityClass) => boolean) | null): void;
}

let warned: unknown = null;

/** The validated `config.thermal` section; an invalid edit keeps the defaults. */
export function thermalConfig(ctx: Pick<AppContext, 'config' | 'log'>): ThermalConfig {
  const raw: unknown = (ctx.config.value as Record<string, unknown>).thermal;
  const parsed = ThermalConfigSchema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  if (warned !== raw) {
    warned = raw;
    ctx.log.error({ issues: parsed.error.issues.slice(0, 5) }, 'config.thermal is invalid; using the defaults');
  }
  return ThermalConfigSchema.parse({});
}

/** The request for the helper: the active profile plus the governor tunables. */
export function helperProfile(cfg: ThermalConfig, name: ThermalProfileName): ThermalHelperProfile {
  const p = cfg.profiles[name];
  const g = cfg.governor;
  return {
    name, governor: g.enabled, power_cap_w: p.power_cap_w, target_c: p.target_c, memory_target_c: p.memory_target_c, min_power_w: g.min_power_w,
    power_budget_w: g.power_budget_w, slew_down_w: g.slew_down_w, slew_up_w: g.slew_up_w, hysteresis_c: g.hysteresis_c,
  };
}

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

/** What the helper will make of `p` (mirrors `validate_profile` in sensors/moonpie-thermal.py). */
export function clampProfile(p: ThermalHelperProfile, l: ThermalHelperLimits): ThermalHelperProfile {
  const min = Math.trunc(clamp(p.min_power_w, l.min_w, l.max_w));
  return {
    name: p.name, governor: p.governor,
    power_cap_w: Math.trunc(clamp(p.power_cap_w, Math.max(min, l.min_w), l.max_w)),
    target_c: clamp(p.target_c, l.min_target_c, l.max_target_c),
    memory_target_c: clamp(p.memory_target_c, l.min_target_c, 85),
    min_power_w: min,
    power_budget_w: Math.trunc(clamp(p.power_budget_w, l.min_w, l.max_total_w)),
    slew_down_w: clamp(p.slew_down_w, 1, 50),
    slew_up_w: clamp(p.slew_up_w, 1, 25),
    hysteresis_c: clamp(p.hysteresis_c, 0.5, 6),
  };
}

const PROFILE_FIELDS = ['name', 'governor', 'power_cap_w', 'target_c', 'memory_target_c', 'min_power_w', 'power_budget_w', 'slew_down_w', 'slew_up_w', 'hysteresis_c'] as const;
function sameProfile(a: ThermalHelperProfile | null | undefined, b: ThermalHelperProfile): boolean {
  return !!a && PROFILE_FIELDS.every((k) => (typeof b[k] === 'number' ? Math.abs((a[k] as number) - (b[k] as number)) < 1e-6 : a[k] === b[k]));
}

interface SensorsView {
  status: 'ok' | 'unavailable' | 'stale';
  units: ThermalFan[];
  redundancy: string | null;
  time: number | null;
  bmc: { name: string; temp_c: number }[];
}

/** Fans and BMC temperatures from a moonpie-sensors file (schema 1). Fans are read every minute; older than 3 min is stale. */
export function parseSensors(doc: unknown, nowS: number): SensorsView {
  const d = doc as { schema?: number; fans?: { status?: string; time?: number; units?: { name?: unknown; pct?: unknown; status?: unknown }[]; redundancy?: unknown }; temps?: { status?: string; units?: { name?: unknown; temp_c?: unknown }[] } } | null;
  const empty: SensorsView = { status: 'unavailable', units: [], redundancy: null, time: null, bmc: [] };
  if (!d || typeof d !== 'object' || d.schema !== 1) return empty;
  const fans = d.fans;
  const units: ThermalFan[] =
    fans?.status === 'ok' && Array.isArray(fans.units)
      ? fans.units.filter((u) => typeof u?.name === 'string').map((u) => ({ name: u.name as string, pct: typeof u.pct === 'number' ? u.pct : null, status: typeof u.status === 'string' ? u.status : null }))
      : [];
  const bmc = d.temps?.status === 'ok' && Array.isArray(d.temps.units)
    ? d.temps.units.filter((u) => typeof u?.name === 'string' && typeof u.temp_c === 'number' && BMC_INTEREST.test(u.name as string)).map((u) => ({ name: u.name as string, temp_c: u.temp_c as number }))
    : [];
  const time = typeof fans?.time === 'number' ? fans.time : null;
  const status: SensorsView['status'] = units.length === 0 ? 'unavailable' : time !== null && nowS - time > 180 ? 'stale' : 'ok';
  return { status, units, redundancy: typeof fans?.redundancy === 'string' ? fans.redundancy : null, time, bmc };
}

export class ThermalService {
  private readonly transport: HelperTransport;
  private readonly probe: FileProbe;
  private readonly nowMs: () => number;
  private readonly readText: (path: string) => Promise<string>;
  private readonly zone: string;
  private readonly rootUid: number;
  private timer: NodeJS.Timeout | null = null;
  private last: StateRead = { status: 'missing', note: 'not read yet', state: null };
  private sensors: SensorsView = { status: 'unavailable', units: [], redundancy: null, time: null, bmc: [] };
  private override: ThermalOverride | null;
  private lastSendAt = 0;
  private lastSendError: string | null = null;
  private seenOk = false;
  private holding = false;
  private activeName: ThermalProfileName | null = null;
  private readonly events: ThermalAction[] = [];
  private seq = 0;
  private ticking: Promise<void> | null = null;

  constructor(
    private readonly ctx: Pick<AppContext, 'config' | 'log' | 'db' | 'paths'>,
    private readonly holds: HoldTarget[] = [],
    deps: ThermalDeps = {},
  ) {
    this.probe = deps.probe ?? realProbe;
    this.transport = deps.transport ?? socketTransport(() => this.cfg().helper.socket, 5000, this.probe, deps.rootUid ?? 0);
    this.nowMs = deps.now ?? Date.now;
    this.readText = deps.readText ?? ((path) => readFile(path, 'utf8'));
    this.zone = deps.zone ?? systemTimeZone();
    this.rootUid = deps.rootUid ?? 0;
    this.override = readSetting<ThermalOverride>(ctx.db, OVERRIDE_KEY);
    if (deps.tickMs !== 0) this.tickMs = deps.tickMs ?? 5000;
  }

  private tickMs = 0;

  cfg(): ThermalConfig {
    return thermalConfig(this.ctx as AppContext);
  }

  start(): void {
    void this.tick();
    if (this.tickMs > 0) {
      this.timer = setInterval(() => void this.tick(), this.tickMs);
      this.timer.unref();
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.applyHold(false);
  }

  private note(kind: ThermalAction['kind'], message: string): void {
    this.seq += 1;
    this.events.push({ seq: -this.seq, time: this.nowMs() / 1000, kind, gpu: null, from_w: null, to_w: null, temp_c: null, message });
    if (this.events.length > 200) this.events.splice(0, this.events.length - 200);
    this.ctx.log.info({ thermal: kind }, message);
  }

  private liveOverride(nowMs: number): ThermalOverride | null {
    const o = this.override;
    if (!o) return null;
    if (o.until !== null && o.until * 1000 <= nowMs) {
      this.setOverrideRecord(null);
      this.note('profile', `the ${o.profile} override ended`);
      return null;
    }
    return o;
  }

  private setOverrideRecord(o: ThermalOverride | null): void {
    this.override = o;
    writeSetting(this.ctx.db, OVERRIDE_KEY, o, Math.floor(this.nowMs() / 1000));
  }

  /** The profile in force now and why. */
  active(nowMs = this.nowMs()): { name: ThermalProfileName; source: 'setting' | 'quiet_hours' | 'override' } {
    return resolveThermalProfile(this.cfg(), nowMs, this.liveOverride(nowMs), this.zone);
  }

  /** One pass: read the helper and the sensors, keep the helper on the active profile, apply the batch hold. */
  tick(): Promise<void> {
    this.ticking ??= this.doTick().finally(() => {
      this.ticking = null;
    });
    return this.ticking;
  }

  private async doTick(): Promise<void> {
    const cfg = this.cfg();
    const now = this.nowMs();
    this.last = await readHelperState(cfg.helper.state_file, this.probe, this.rootUid);
    if (this.last.state && now / 1000 - this.last.state.time > Math.max(15, 5 * this.last.state.interval_s)) {
      this.last = { status: 'error', note: `the helper's state is ${Math.round(now / 1000 - this.last.state.time)} s old`, state: this.last.state };
    }
    if (this.last.status === 'ok') this.seenOk = true;
    this.sensors = await this.readSensors(cfg);
    const active = this.active(now);
    if (this.activeName !== active.name) {
      if (this.activeName !== null) this.note('profile', `profile ${this.activeName} -> ${active.name} (${active.source === 'quiet_hours' ? 'quiet hours' : active.source})`);
      this.activeName = active.name;
    }
    this.applyHold(cfg.enabled && cfg.profiles[active.name].hold_batch);
    if (!cfg.enabled || this.last.status !== 'ok' || !this.last.state) return;
    if (this.inSync(cfg, active.name, this.last.state)) {
      this.lastSendError = null;
      return;
    }
    if (now - this.lastSendAt < 10_000) return;
    this.lastSendAt = now;
    try {
      const reply = await this.transport({ op: 'set_profile', profile: helperProfile(cfg, active.name) });
      this.lastSendError = reply.ok ? null : (reply.error ?? 'refused');
      if (!reply.ok) this.ctx.log.warn({ error: reply.error }, 'the thermal helper refused the profile');
    } catch (error) {
      this.lastSendError = error instanceof Error ? error.message : String(error);
    }
  }

  private inSync(cfg: ThermalConfig, name: ThermalProfileName, state: ThermalHelperState): boolean {
    if (!state.profile || state.profile.source === 'default') return false;
    return sameProfile(state.profile, clampProfile(helperProfile(cfg, name), state.limits));
  }

  private applyHold(hold: boolean): void {
    if (hold === this.holding) return;
    this.holding = hold;
    for (const target of this.holds) target.setHold(hold ? (cls) => cls === 'batch' : null);
    this.note('profile', hold ? 'batch work is held back while this profile is active' : 'batch work runs again');
  }

  private async readSensors(cfg: ThermalConfig): Promise<SensorsView> {
    const monitorFile = ((this.ctx.config.value as Record<string, unknown>).monitor as { sensors_file?: unknown } | undefined)?.sensors_file;
    const candidates = cfg.helper.sensors_file
      ? [cfg.helper.sensors_file]
      : typeof monitorFile === 'string' && monitorFile
        ? [monitorFile]
        : [join(this.ctx.paths.state, 'sensors.json'), SENSORS_UNIT_FILE];
    for (const path of candidates) {
      try {
        return parseSensors(JSON.parse(await this.readText(path)), this.nowMs() / 1000);
      } catch {
        // next candidate
      }
    }
    return { status: 'unavailable', units: [], redundancy: null, time: null, bmc: [] };
  }

  /** Temperature hints for the GPU pool (null margin: placement ignores temperatures). */
  gpuThermal(index: number): GpuThermal | undefined {
    if (!this.cfg().enabled || this.last.status !== 'ok') return undefined;
    const gpu = this.last.state?.gpus.find((g) => g.index === index);
    return gpu ? { tempC: gpu.temp_c, capped: gpu.capped || gpu.thermal_throttled } : undefined;
  }

  poolMarginC(): number | null {
    const cfg = this.cfg();
    return cfg.enabled && cfg.pool.prefer_cooler && this.last.status === 'ok' ? cfg.pool.cooler_margin_c : null;
  }

  helperState(): ThermalHelperState | null {
    return this.last.status === 'ok' ? this.last.state : null;
  }

  /** Whether the helper has been seen working since the server started (a later outage is then worth an alert). */
  helperWasSeen(): boolean {
    return this.seenOk;
  }

  helperStatus(): StateRead['status'] | 'stale' {
    return this.last.status;
  }

  sensorsView(): SensorsView {
    return this.sensors;
  }

  async setOverride(profile: ThermalProfileName | null, minutes: number | null, actor: string | null): Promise<void> {
    const now = this.nowMs();
    if (profile === null) {
      if (this.override) this.note('profile', `override cleared by ${actor ?? 'someone'}`);
      this.setOverrideRecord(null);
    } else {
      const until = minutes ? Math.floor(now / 1000) + Math.round(minutes * 60) : (() => {
        const next = nextQuietHoursChange(this.cfg().quiet_hours, now, this.zone);
        return next === null ? null : Math.floor(next / 1000);
      })();
      this.setOverrideRecord({ profile, until, set_at: Math.floor(now / 1000), set_by: actor });
      this.note('profile', `override: ${profile}${until ? ` until ${new Date(until * 1000).toISOString()}` : ''} (by ${actor ?? 'someone'})`);
    }
    this.lastSendAt = 0;
    await this.tick();
  }

  /** Send one request to the helper; a refusal or no helper becomes an Error. */
  async ask(request: HelperRequest): Promise<HelperReply> {
    const reply = await this.transport(request);
    if (!reply.ok) throw new Error(reply.error ?? 'the thermal helper refused');
    return reply;
  }

  status(): ThermalStatus {
    const cfg = this.cfg();
    const now = this.nowMs();
    const active = this.active(now);
    const state = this.helperState();
    const values = cfg.profiles[active.name];
    const helperStatus: ThermalStatus['helper']['status'] = !cfg.enabled ? 'disabled' : this.last.status === 'ok' ? 'ok' : this.last.status === 'error' && this.last.state ? 'stale' : this.last.status;
    const actions = [...(state?.actions ?? []), ...this.events].sort((a, b) => b.time - a.time).slice(0, 200);
    const bios = state?.bios ?? { status: 'unknown' as const, current: null, pending: null, allowed: [...BIOS_THERMAL_VALUES], read_at: null, note: 'the helper is not running' };
    return {
      enabled: cfg.enabled,
      time: now / 1000,
      helper: {
        status: helperStatus,
        note: this.last.note ?? this.lastSendError,
        version: this.last.state?.version ?? null,
        limits: this.last.state?.limits ?? null,
        in_sync: !!state && this.inSync(cfg, active.name, state),
      },
      profile: { active: active.name, source: active.source, setting: cfg.profile, override: this.liveOverride(now), values, applied: state?.profile ?? null },
      quiet_hours: { ...cfg.quiet_hours, active: active.source === 'quiet_hours', next_change: nextQuietHoursChange(cfg.quiet_hours, now, this.zone), zone: cfg.quiet_hours.timezone ?? this.zone },
      governor: { enabled: cfg.governor.enabled, status: state ? state.governor.status : 'unknown', note: state?.governor.note ?? null, power_budget_w: state ? Math.min(cfg.governor.power_budget_w, state.limits.max_total_w) : cfg.governor.power_budget_w },
      gpus: state?.gpus ?? [],
      fans: { status: this.sensors.status, units: this.sensors.units, redundancy: this.sensors.redundancy, time: this.sensors.time },
      bmc_temps: this.sensors.bmc,
      actions,
      bios: { ...bios, allow_reboot: cfg.bios.allow_reboot, helper_allows_reboot: state?.limits.allow_reboot ?? false },
      holding_batch: this.holding,
      profiles: cfg.profiles,
    };
  }
}

export const isBiosValue = (value: unknown): value is BiosThermalValue => (BIOS_THERMAL_VALUES as readonly unknown[]).includes(value);
