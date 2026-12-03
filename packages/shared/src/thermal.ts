import { z } from 'zod';
import { isValidTimeZone, parseHhmm, systemTimeZone, zonedParts, MINUTE_MS } from './schedules-time.js';

/**
 * Thermals, fans and quiet hours (docs/OPERATIONS.md, "Thermals, fans and quiet hours"). Config section `thermal`,
 * routes `/api/thermal*`.
 *
 * What exists on the hardware this was built for (HPE ProLiant ML350 Gen9, iLO 4 2.82, 4 x passively cooled V100):
 *   - The chassis fans are driven by iLO alone. iLO has no sensor in the PCIe slots, so the fans never react to GPU
 *     temperature, and there is no supported way to set a fan duty live (Redfish `Thermal` allows GET and HEAD only).
 *   - What *can* be set live is each GPU's power limit (NVML / `nvidia-smi -pl`, root). The thermal governor of the
 *     root helper `moonpie-thermal` closes that loop: it lowers a card's limit as it nears the target temperature and
 *     raises it again as it cools. That is the feedback loop the fans do not have.
 *   - The only fan control is the BIOS option `ThermalConfig` (Optimal / Increased / Maximum cooling). It applies at
 *     the next reboot. Moon-Pie can stage it; it never reboots by itself.
 *
 * Profiles set the power caps and the governor's target. Quiet hours switch to a profile on a daily window.
 */

export const THERMAL_PROFILES = ['quiet', 'balanced', 'performance'] as const;
export type ThermalProfileName = (typeof THERMAL_PROFILES)[number];

/** The values of the HPE Gen9 BIOS attribute `ThermalConfig`, exactly as the BIOS attribute registry names them. */
export const BIOS_THERMAL_VALUES = ['OptimalCooling', 'IncreasedCooling', 'MaxCooling'] as const;
export type BiosThermalValue = (typeof BIOS_THERMAL_VALUES)[number];
export const BIOS_THERMAL_LABELS: Readonly<Record<BiosThermalValue, string>> = {
  OptimalCooling: 'Optimal cooling',
  IncreasedCooling: 'Increased cooling',
  MaxCooling: 'Maximum cooling',
};

/** The words the owner types to confirm a reboot from the app (`POST /api/thermal/reboot`). */
export const THERMAL_REBOOT_PHRASE = 'reboot the server';

const hhmm = z.string().refine((value) => parseHhmm(value) !== null, 'use HH:MM (24-hour)');

export const ThermalProfileSchema = z.object({
  /** Power limit per GPU, watts. The governor never sets a card above it (nor above the helper's hard maximum). */
  power_cap_w: z.number().int().min(100).max(300).describe('Power limit per GPU in watts. The governor never goes above it (nor above the helper\'s hard maximum).'),
  /** GPU core temperature the governor holds the cards below. The V100 slows itself down at 83 °C. */
  target_c: z.number().min(60).max(83).describe('GPU core temperature (°C) the governor holds each card at or below. The V100 starts slowing itself down at about 83 °C.'),
  /** HBM temperature limit (the V100's memory is rated to 85 °C). */
  memory_target_c: z.number().min(60).max(85).default(82).describe('GPU memory (HBM) temperature (°C) the governor also keeps below. Rated maximum 85 °C.'),
  /** Hold back `batch` class work (batch API, scheduled agent runs) while this profile is active. */
  hold_batch: z.boolean().default(false).describe('Hold back queued work of the `batch` class (the batch API, scheduled agent runs) while this profile is active. Interactive and standard requests still run.'),
});
export type ThermalProfile = z.infer<typeof ThermalProfileSchema>;

export const DEFAULT_THERMAL_PROFILES: Readonly<Record<ThermalProfileName, ThermalProfile>> = {
  quiet: { power_cap_w: 145, target_c: 74, memory_target_c: 80, hold_batch: false },
  balanced: { power_cap_w: 185, target_c: 78, memory_target_c: 82, hold_batch: false },
  performance: { power_cap_w: 250, target_c: 80, memory_target_c: 83, hold_batch: false },
};

const profileWithDefaults = (name: ThermalProfileName) => {
  const d = DEFAULT_THERMAL_PROFILES[name];
  const s = ThermalProfileSchema.shape;
  return z
    .object({
      power_cap_w: z.number().int().min(100).max(300).default(d.power_cap_w).describe(s.power_cap_w.description ?? ''),
      target_c: z.number().min(60).max(83).default(d.target_c).describe(s.target_c.description ?? ''),
      memory_target_c: z.number().min(60).max(85).default(d.memory_target_c).describe(s.memory_target_c.description ?? ''),
      hold_batch: z.boolean().default(d.hold_batch).describe(s.hold_batch.description ?? ''),
    })
    .prefault({})
    .describe(`The ${name} profile.`);
};

export const QuietHoursSchema = z.object({
  enabled: z.boolean().default(false).describe('Switch to the quiet-hours profile every day between `start` and `end`.'),
  start: hhmm.default('23:00').describe('Local time quiet hours begin (HH:MM, 24-hour).'),
  end: hhmm.default('07:00').describe('Local time quiet hours end (HH:MM). Earlier than `start` means the next morning.'),
  /** Days the window *starts* on, 0 = Sunday. A window that crosses midnight ends on the next day. */
  days: z.array(z.number().int().min(0).max(6)).min(1).default([0, 1, 2, 3, 4, 5, 6]).describe('Days (0 = Sunday ... 6 = Saturday) on which quiet hours start. A window that crosses midnight ends the next morning.'),
  timezone: z.string().refine(isValidTimeZone, 'unknown time zone').nullable().default(null).describe('IANA time zone of `start` and `end`. Null: the server\'s own.'),
  profile: z.enum(THERMAL_PROFILES).default('quiet').describe('The profile used during quiet hours.'),
});
export type QuietHours = z.infer<typeof QuietHoursSchema>;

export const ThermalConfigSchema = z.object({
  enabled: z.boolean().default(true).describe('Send profiles to the root helper `moonpie-thermal` and show its state. Off: Moon-Pie leaves the helper alone (it keeps the last profile it was given).'),
  profile: z.enum(THERMAL_PROFILES).default('balanced').describe('The profile in use outside quiet hours: `quiet`, `balanced` or `performance`.'),
  profiles: z
    .object({ quiet: profileWithDefaults('quiet'), balanced: profileWithDefaults('balanced'), performance: profileWithDefaults('performance') })
    .prefault({})
    .describe('Power cap, target temperatures and batch hold of each profile.'),
  quiet_hours: QuietHoursSchema.prefault({}).describe('A daily window that switches to a quieter profile.'),
  governor: z
    .object({
      enabled: z.boolean().default(true).describe('Adjust each GPU\'s power limit to hold it at the profile\'s target temperature. Off: the cards run at the profile\'s fixed power cap.'),
      power_budget_w: z.number().int().min(100).max(2000).default(740).describe('Most power the GPUs may be allowed together (sum of all limits), watts. The helper also has its own hard maximum, which wins.'),
      min_power_w: z.number().int().min(100).max(250).default(110).describe('The governor never lowers a GPU below this, watts.'),
      slew_down_w: z.number().int().min(1).max(50).default(12).describe('Largest step down per governor tick (2 s), watts.'),
      slew_up_w: z.number().int().min(1).max(25).default(4).describe('Largest step up per governor tick (2 s), watts. Slow on purpose: heat builds up slowly.'),
      hysteresis_c: z.number().min(0.5).max(6).default(2).describe('Width of the band below the target (°C) in which the governor holds the limit still, so it does not hunt.'),
    })
    .prefault({})
    .describe('The GPU thermal governor of the root helper.'),
  pool: z
    .object({
      prefer_cooler: z.boolean().default(true).describe('When the GPU pool can choose between GPUs, prefer the cooler one and avoid cards the governor is holding back.'),
      cooler_margin_c: z.number().min(1).max(30).default(8).describe('How much cooler (°C) another GPU must be before it is preferred over the model\'s usual order.'),
    })
    .prefault({})
    .describe('How temperatures steer the GPU pool.'),
  bios: z
    .object({
      allow_reboot: z.boolean().default(false).describe('Show and allow "Reboot now" (typed confirmation) to apply a staged BIOS fan profile. The helper must also have been started with --allow-reboot.'),
    })
    .prefault({})
    .describe('The BIOS fan profile (ThermalConfig).'),
  helper: z
    .object({
      socket: z.string().default('/run/moonpie-thermal/control.sock').describe('Unix socket of the root helper `moonpie-thermal`.'),
      state_file: z.string().default('/run/moonpie-thermal/state.json').describe('State file the helper writes (root-owned, checked before it is read).'),
      sensors_file: z.string().nullable().default(null).describe('The moonpie-sensors JSON (fans, BMC temperatures). Null: `monitor.sensors_file`, then <MOONPIE_HOME>/state/sensors.json, then /run/moonpie-sensors/sensors.json.'),
    })
    .prefault({})
    .describe('Where the root helper and the sensors file are.'),
});
export type ThermalConfig = z.infer<typeof ThermalConfigSchema>;

/* ------------------------------------------------------------------ quiet hours ------------------------------------------------------------------ */

/** Whether `nowMs` falls in the quiet-hours window. Pure; uses the schedules engine's time-zone arithmetic. */
export function quietHoursActive(qh: QuietHours, nowMs: number, defaultZone: string = systemTimeZone()): boolean {
  if (!qh.enabled) return false;
  const start = parseHhmm(qh.start);
  const end = parseHhmm(qh.end);
  if (start === null || end === null || start === end) return false;
  const p = zonedParts(nowMs, qh.timezone ?? defaultZone);
  const minute = p.hour * 60 + p.minute;
  const days = new Set(qh.days);
  if (start < end) return days.has(p.weekday) && minute >= start && minute < end;
  // Crosses midnight: the evening part belongs to today, the morning part to yesterday's window.
  if (minute >= start) return days.has(p.weekday);
  if (minute < end) return days.has((p.weekday + 6) % 7);
  return false;
}

/** The next instant (epoch ms, to the minute) at which `quietHoursActive` changes, within 8 days; null if never. */
export function nextQuietHoursChange(qh: QuietHours, nowMs: number, defaultZone: string = systemTimeZone()): number | null {
  if (!qh.enabled) return null;
  const now = quietHoursActive(qh, nowMs, defaultZone);
  // Minute steps are cheap enough (11 520 at most) and immune to DST edge cases.
  let t = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  for (let i = 0; i < 8 * 24 * 60; i += 1, t += MINUTE_MS) if (quietHoursActive(qh, t, defaultZone) !== now) return t;
  return null;
}

export type ThermalProfileSource = 'setting' | 'quiet_hours' | 'override';

export interface ThermalOverride {
  profile: ThermalProfileName;
  /** Epoch seconds the override ends, or null for "until I change it" (then it ends at the next quiet-hours edge). */
  until: number | null;
  set_at: number;
  set_by: string | null;
}

/** Which profile is in force: a live override beats quiet hours, which beat the configured profile. */
export function resolveThermalProfile(cfg: Pick<ThermalConfig, 'profile' | 'quiet_hours'>, nowMs: number, override: ThermalOverride | null, defaultZone?: string): { name: ThermalProfileName; source: ThermalProfileSource } {
  if (override && (override.until === null || override.until * 1000 > nowMs)) return { name: override.profile, source: 'override' };
  if (quietHoursActive(cfg.quiet_hours, nowMs, defaultZone)) return { name: cfg.quiet_hours.profile, source: 'quiet_hours' };
  return { name: cfg.profile, source: 'setting' };
}

/* ------------------------------------------------------------------ the helper's protocol ------------------------------------------------------------------ */

/** What the server asks the helper to apply (`{"op":"set_profile","profile":…}`). The helper clamps it to its own hard limits. */
export interface ThermalHelperProfile {
  name: ThermalProfileName;
  governor: boolean;
  power_cap_w: number;
  target_c: number;
  memory_target_c: number;
  min_power_w: number;
  power_budget_w: number;
  slew_down_w: number;
  slew_up_w: number;
  hysteresis_c: number;
}

/** The helper's root-only limits (its command line); requests are clamped to them. */
export interface ThermalHelperLimits {
  min_w: number;
  max_w: number;
  max_total_w: number;
  restore_w: number;
  failsafe_w: number;
  min_target_c: number;
  max_target_c: number;
  allow_reboot: boolean;
}

export type ThermalGpuState = 'idle' | 'tracking' | 'holding' | 'limiting' | 'recovering' | 'failsafe' | 'fixed' | 'error';

export interface ThermalHelperGpu {
  index: number;
  uuid: string;
  name: string;
  temp_c: number | null;
  mem_temp_c: number | null;
  power_w: number | null;
  /** The limit the driver enforces now. */
  limit_w: number | null;
  /** The most the governor may give this card right now (profile cap, shared power budget, hardware maximum). */
  ceiling_w: number | null;
  default_w: number | null;
  hw_min_w: number | null;
  hw_max_w: number | null;
  util_pct: number | null;
  sm_clock_mhz: number | null;
  sm_clock_max_mhz: number | null;
  state: ThermalGpuState;
  /** Decoded `clocks_event_reasons.active`. */
  reasons: string[];
  /** The driver is slowing the card for heat (`sw_thermal_slowdown` or `hw_thermal_slowdown`). */
  thermal_throttled: boolean;
  /** Seconds the card has been above its target without a break (0 when below). */
  over_target_s: number;
  /** The governor is holding this card below its ceiling because of temperature. */
  capped: boolean;
}

export type ThermalActionKind = 'limit' | 'profile' | 'failsafe' | 'restore' | 'bios' | 'error' | 'start' | 'stop';

export interface ThermalAction {
  seq: number;
  time: number;
  kind: ThermalActionKind;
  gpu: number | null;
  from_w: number | null;
  to_w: number | null;
  temp_c: number | null;
  message: string;
}

export interface ThermalBiosState {
  status: 'ok' | 'unknown' | 'unavailable' | 'error' | 'busy';
  current: BiosThermalValue | string | null;
  /** A staged value that applies at the next reboot, or null when nothing is pending. */
  pending: BiosThermalValue | string | null;
  allowed: string[];
  read_at: number | null;
  note: string | null;
}

/** `state.json` of the helper (schema 1). */
export interface ThermalHelperState {
  schema: 1;
  helper: 'moonpie-thermal';
  version: string;
  time: number;
  started: number;
  interval_s: number;
  limits: ThermalHelperLimits;
  profile: (ThermalHelperProfile & { source: 'request' | 'persisted' | 'default'; received_at: number | null }) | null;
  governor: { status: 'ok' | 'error' | 'failsafe' | 'off'; note: string | null };
  gpus: ThermalHelperGpu[];
  actions: ThermalAction[];
  bios: ThermalBiosState;
}

/* ------------------------------------------------------------------ the API ------------------------------------------------------------------ */

export interface ThermalFan {
  name: string;
  pct: number | null;
  status: string | null;
}

/** `GET /api/thermal`. */
export interface ThermalStatus {
  enabled: boolean;
  time: number;
  helper: {
    /** `ok`: fresh state; `missing`: no helper installed; `stale`: the state file is old; `untrusted`: wrong owner or mode; `error`. */
    status: 'ok' | 'missing' | 'stale' | 'untrusted' | 'error' | 'disabled';
    note: string | null;
    version: string | null;
    limits: ThermalHelperLimits | null;
    /** Whether the helper's applied profile matches what Moon-Pie wants. */
    in_sync: boolean;
  };
  profile: {
    active: ThermalProfileName;
    source: ThermalProfileSource;
    setting: ThermalProfileName;
    override: ThermalOverride | null;
    values: ThermalProfile;
    /** What the helper reports applied (clamped to its limits), when it answers. */
    applied: ThermalHelperProfile | null;
  };
  quiet_hours: QuietHours & { active: boolean; next_change: number | null; zone: string };
  governor: { enabled: boolean; status: 'ok' | 'error' | 'failsafe' | 'off' | 'unknown'; note: string | null; power_budget_w: number };
  gpus: ThermalHelperGpu[];
  fans: { status: 'ok' | 'unavailable' | 'stale'; units: ThermalFan[]; redundancy: string | null; time: number | null };
  /** BMC temperatures of interest: inlet/ambient, CPUs, exhaust, PCI zones. */
  bmc_temps: { name: string; temp_c: number }[];
  actions: ThermalAction[];
  bios: ThermalBiosState & { allow_reboot: boolean; helper_allows_reboot: boolean };
  /** Batch work is being held back by the active profile. */
  holding_batch: boolean;
  profiles: Record<ThermalProfileName, ThermalProfile>;
}

export interface ThermalOverrideRequest {
  /** A profile to use now, or null to drop the override and follow the setting and quiet hours again. */
  profile: ThermalProfileName | null;
  /** Minutes the override lasts; omitted or null: until the next quiet-hours change. */
  minutes?: number | null;
}

export interface ThermalBiosStageRequest {
  value: BiosThermalValue;
  /** Must be true: the owner has read that the change applies at the next reboot and that the fans get louder. */
  acknowledge: true;
}

export interface ThermalRebootRequest {
  /** Exactly `THERMAL_REBOOT_PHRASE`. */
  confirm: string;
}

/** The routes of the thermal module. */
export const THERMAL_ROUTES = {
  /** `GET` (monitor:read): `ThermalStatus`. */
  status: '/api/thermal',
  /** `PUT` (admin): `ThermalOverrideRequest` -> `ThermalStatus`. */
  override: '/api/thermal/override',
  /** `POST` (admin): ask the helper to read the BIOS profile again -> `ThermalStatus`. */
  biosRefresh: '/api/thermal/bios/refresh',
  /** `POST` (admin): `ThermalBiosStageRequest` -> `ThermalStatus`; `DELETE` (admin): withdraw a staged change. */
  biosStage: '/api/thermal/bios/stage',
  /** `POST` (admin): `ThermalRebootRequest` -> 202. Refused unless `thermal.bios.allow_reboot` and the helper allow it. */
  reboot: '/api/thermal/reboot',
} as const;

/** How many watts a profile allows per card once the helper's limits and the hardware maximum are applied. */
export function effectiveCap(profile: Pick<ThermalProfile, 'power_cap_w'>, limits: Pick<ThermalHelperLimits, 'max_w' | 'min_w'> | null): number {
  if (!limits) return profile.power_cap_w;
  return Math.max(limits.min_w, Math.min(limits.max_w, profile.power_cap_w));
}
