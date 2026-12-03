/**
 * Mock thermals, fans and quiet hours (`/api/thermal*`), for the machine this was built for: an HPE ML350 Gen9 with
 * four passively cooled Tesla V100-PCIE-32GB, eight chassis fans iLO 4 drives on its own, and the root helper
 * `moonpie-thermal` holding GPU 1 back because it runs warm. The config section `thermal` lives here (`thermalStore`),
 * so `PATCH /api/settings` (routes-admin) and these routes see the same object.
 * Who may call what is decided in `index.ts`: `monitor:read` to look, `admin` to act.
 *
 * `?mockThermal=missing` shows a server without the helper; `?mockThermal=reboot` lets the helper allow a reboot.
 */
import {
  BIOS_THERMAL_LABELS, BIOS_THERMAL_VALUES, THERMAL_PROFILES, THERMAL_REBOOT_PHRASE, ThermalConfigSchema, effectiveCap, nextQuietHoursChange, quietHoursActive, resolveThermalProfile,
} from '../types';
import type {
  BiosThermalValue, ThermalAction, ThermalConfig, ThermalHelperGpu, ThermalHelperLimits, ThermalHelperProfile, ThermalOverride, ThermalProfileName, ThermalStatus,
} from '../types';
import { err, json } from './router';
import type { MockFlags, Router } from './router';
import { worldSeconds } from './routes-auth';
import { mockState, recordAudit } from './state';

const ZONE = ((): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
})();

/** The helper's command-line limits on this machine. */
export const MOCK_THERMAL_LIMITS: ThermalHelperLimits = { min_w: 100, max_w: 250, max_total_w: 740, restore_w: 185, failsafe_w: 150, min_target_c: 60, max_target_c: 83, allow_reboot: false };

/** Knobs for tests and for the `?mockThermal=` flag. */
export const thermalMock: { helper: ThermalStatus['helper']['status']; helperAllowsReboot: boolean } = { helper: 'ok', helperAllowsReboot: false };

function seedConfig(): ThermalConfig {
  return ThermalConfigSchema.parse({ quiet_hours: { enabled: true, start: '23:00', end: '07:00' } });
}

/** The `thermal` config section, shared with `PATCH /api/settings` in routes-admin. */
export const thermalStore: { config: ThermalConfig } = { config: seedConfig() };

/** Validate a `thermal` patch merged onto the current section: the new section, or `thermal.x: reason` issues. */
export function mergeThermal(merged: unknown): { ok: true; config: ThermalConfig } | { ok: false; issues: string[] } {
  const r = ThermalConfigSchema.safeParse(merged ?? {});
  if (r.success) return { ok: true, config: r.data };
  return { ok: false, issues: r.error.issues.map((i) => `thermal.${i.path.join('.')}: ${i.message}`) };
}

interface GpuSeed { name: string; util: number; temp: number | 'hot'; mem: number; idle: boolean }
const GPUS: GpuSeed[] = [
  { name: 'Tesla V100-PCIE-32GB', util: 88, temp: 72, mem: 75, idle: false },
  { name: 'Tesla V100-PCIE-32GB', util: 97, temp: 'hot', mem: 81, idle: false },
  { name: 'Tesla V100-PCIE-32GB', util: 0, temp: 41, mem: 43, idle: true },
  { name: 'Tesla V100-PCIE-32GB', util: 45, temp: 66, mem: 69, idle: false },
];
const UUIDS = ['GPU-3f6a1c2e-8b1d-4c55-9e0a-71d2c4b8a901', 'GPU-a90b77d4-5e21-4f0b-b3c8-0c6d1f9e2a13', 'GPU-5c2e8f10-9a34-4d7e-8b61-2f0e3a4c5d26', 'GPU-e1d4b2a7-6c58-4a9f-a0b3-8d7c6e5f4b38'];

const FANS = Array.from({ length: 8 }, (_, i) => ({ name: `Fan ${i + 1}`, pct: 37.24, status: 'OK' }));
const BMC_TEMPS: { name: string; temp_c: number }[] = [
  { name: '01-Inlet Ambient', temp_c: 23 }, { name: '02-CPU 1', temp_c: 40 }, { name: '03-CPU 2', temp_c: 40 },
  { name: '36-Sys Exhaust', temp_c: 30 }, { name: '37-Sys Exhaust 2', temp_c: 32 }, { name: '38-PCI 1 Zone', temp_c: 31 }, { name: '39-PCI 2 Zone', temp_c: 34 }, { name: '40-PCI 3 Zone', temp_c: 33 },
];

const isProfile = (v: unknown): v is ThermalProfileName => typeof v === 'string' && (THERMAL_PROFILES as readonly string[]).includes(v);
const isBios = (v: unknown): v is BiosThermalValue => typeof v === 'string' && (BIOS_THERMAL_VALUES as readonly string[]).includes(v);

export function registerThermal(router: Router, world: unknown, flags: MockFlags): void {
  const now = (): number => worldSeconds(world);
  thermalStore.config = seedConfig();
  const flag = ((): string | null => {
    try {
      return new URLSearchParams(globalThis.location?.search ?? '').get('mockThermal');
    } catch {
      return null;
    }
  })();
  thermalMock.helper = flag === 'missing' ? 'missing' : 'ok';
  thermalMock.helperAllowsReboot = flag === 'reboot';
  const cfg = (): ThermalConfig => thermalStore.config;
  const limits = (): ThermalHelperLimits => ({ ...MOCK_THERMAL_LIMITS, allow_reboot: thermalMock.helperAllowsReboot });

  let override: (ThermalOverride & { quietAtSet: boolean }) | null = null;
  let bios: { current: BiosThermalValue; pending: BiosThermalValue | null; read_at: number } = { current: 'IncreasedCooling', pending: null, read_at: now() - 3 * 3600 - 420 };
  let seq = 0;
  const actions: ThermalAction[] = [];
  const push = (a: Omit<ThermalAction, 'seq'>): void => {
    actions.unshift({ ...a, seq: ++seq });
    if (actions.length > 200) actions.length = 200;
  };

  const resolved = (): { name: ThermalProfileName; source: 'setting' | 'quiet_hours' | 'override' } => {
    const ms = now() * 1000;
    // An override "until the next quiet-hours change" ends when quiet hours start or stop.
    if (override && override.until === null && quietHoursActive(cfg().quiet_hours, ms, ZONE) !== override.quietAtSet) override = null;
    if (override && override.until !== null && override.until <= now()) override = null;
    return resolveThermalProfile(cfg(), ms, override, ZONE);
  };

  /** What each card may get: the profile cap, the helper's maximum, and the shared budget (idle cards give theirs up first). */
  const ceilings = (name: ThermalProfileName): number[] => {
    const cap = Math.min(effectiveCap(cfg().profiles[name], limits()), 250);
    const budget = Math.min(cfg().governor.power_budget_w, limits().max_total_w);
    if (cap * GPUS.length <= budget) return GPUS.map(() => cap);
    const idle = GPUS.filter((g) => g.idle).length;
    const busyShare = Math.min(cap, Math.floor((budget - idle * cfg().governor.min_power_w) / (GPUS.length - idle)));
    return GPUS.map((g) => (g.idle ? cfg().governor.min_power_w : busyShare));
  };

  const gpus = (): ThermalHelperGpu[] => {
    const { name } = resolved();
    const p = cfg().profiles[name];
    const ceil = ceilings(name);
    const t = now();
    return GPUS.map((g, i) => {
      const wobble = Math.round(Math.sin(t / 17 + i * 1.7) * 0.6);
      const ceiling = ceil[i] as number;
      const hot = g.temp === 'hot';
      const governed = cfg().governor.enabled;
      const temp = hot ? Math.round(p.target_c) + 1 : (g.temp as number) + wobble;
      const limit = hot && governed ? Math.max(cfg().governor.min_power_w, ceiling - 23) : ceiling;
      const power = g.idle ? 37 + wobble : Math.round(Math.min(limit, limit * (g.util / 100) + 18) * 10 - (hot ? 8 : 0)) / 10;
      return {
        index: i, uuid: UUIDS[i] as string, name: g.name, temp_c: temp, mem_temp_c: hot ? temp + 2 : g.mem + wobble, power_w: power, limit_w: limit, ceiling_w: ceiling,
        default_w: 250, hw_min_w: 100, hw_max_w: 250, util_pct: g.util, sm_clock_mhz: g.idle ? 135 : hot ? 1230 : 1380, sm_clock_max_mhz: 1380,
        state: !governed ? 'fixed' : g.idle ? 'idle' : hot ? 'limiting' : 'tracking',
        reasons: g.idle ? ['gpu_idle'] : hot ? ['sw_power_cap'] : [],
        thermal_throttled: false, over_target_s: hot && governed ? 140 + Math.round(t % 7) : 0, capped: hot && governed,
      };
    });
  };

  const seedActions = (): void => {
    if (flags.empty || thermalMock.helper !== 'ok') return;
    const t = now();
    const name = resolved().name;
    const c = ceilings(name)[1] as number;
    const target = cfg().profiles[name].target_c;
    // The last quiet-hours edge, so the timeline matches the profile in force.
    const qh = cfg().quiet_hours;
    const active = quietHoursActive(qh, t * 1000, ZONE);
    let edge: number | null = null;
    for (let m = 1; m <= 24 * 60; m += 1) {
      if (quietHoursActive(qh, (t - m * 60) * 1000, ZONE) !== active) {
        edge = Math.floor((t - (m - 1) * 60) / 60) * 60;
        break;
      }
    }
    if (edge !== null) {
      const p = cfg().profiles[active ? qh.profile : cfg().profile];
      push({
        time: edge, kind: 'profile', gpu: null, from_w: null, to_w: null, temp_c: null,
        message: active ? `Quiet hours started at ${qh.start}: switched to the ${qh.profile} profile (cap ${p.power_cap_w} W, target ${p.target_c} °C).` : `Quiet hours ended at ${qh.end}: back to the ${cfg().profile} profile (cap ${p.power_cap_w} W, target ${p.target_c} °C).`,
      });
    }
    const lim = (min: number, gpu: number, from: number, to: number, temp: number): void => {
      const down = to < from;
      push({
        time: t - min * 60, kind: 'limit', gpu, from_w: from, to_w: to, temp_c: temp,
        message: down ? `GPU ${gpu} at ${temp} °C, over its ${target} °C target: limit lowered.` : `GPU ${gpu} cooled to ${temp} °C: limit raised.`,
      });
    };
    lim(58, 1, c, c - 8, target + 1);
    lim(56, 1, c - 8, c - 16, target + 1);
    lim(53, 1, c - 16, c - 12, target - 2);
    lim(49, 3, c, c - 6, target);
    lim(47, 1, c - 12, c - 20, target + 1);
    lim(44, 3, c - 6, c - 2, target - 3);
    lim(41, 3, c - 2, c, target - 4);
    lim(37, 1, c - 20, c - 16, target - 2);
    lim(33, 0, c, c - 4, target);
    lim(30, 0, c - 4, c, target - 3);
    lim(24, 1, c - 16, c - 24, target + 2);
    lim(19, 1, c - 24, c - 20, target - 2);
    lim(12, 1, c - 20, c - 27, target + 1);
    lim(6, 1, c - 27, c - 23, target - 1);
    // Newest first, by time; numbered oldest first.
    actions.sort((a, b) => b.time - a.time);
    actions.forEach((a, i) => (a.seq = actions.length - i));
    seq = actions.length;
  };
  seedActions();

  const appliedProfile = (name: ThermalProfileName): ThermalHelperProfile => {
    const p = cfg().profiles[name];
    const g = cfg().governor;
    const l = limits();
    return {
      name, governor: g.enabled, power_cap_w: effectiveCap(p, l), target_c: Math.max(l.min_target_c, Math.min(l.max_target_c, p.target_c)), memory_target_c: p.memory_target_c,
      min_power_w: Math.max(l.min_w, g.min_power_w), power_budget_w: Math.min(l.max_total_w, g.power_budget_w), slew_down_w: g.slew_down_w, slew_up_w: g.slew_up_w, hysteresis_c: g.hysteresis_c,
    };
  };

  const status = (): ThermalStatus => {
    const c = cfg();
    const t = now();
    const { name, source } = resolved();
    const helperStatus: ThermalStatus['helper']['status'] = !c.enabled ? 'disabled' : thermalMock.helper;
    const live = helperStatus === 'ok';
    const qh = c.quiet_hours;
    const notes: Partial<Record<ThermalStatus['helper']['status'], string>> = {
      missing: `No helper state at ${c.helper.state_file}: moonpie-thermal is not installed or not running.`,
      disabled: 'thermal.enabled is off: Moon-Pie leaves the helper alone.',
    };
    return {
      enabled: c.enabled,
      time: t,
      helper: { status: helperStatus, note: notes[helperStatus] ?? null, version: live ? '1.0.0' : null, limits: live ? limits() : null, in_sync: live },
      profile: { active: name, source, setting: c.profile, override: override ? { profile: override.profile, until: override.until, set_at: override.set_at, set_by: override.set_by } : null, values: c.profiles[name], applied: live ? appliedProfile(name) : null },
      quiet_hours: { ...qh, active: quietHoursActive(qh, t * 1000, ZONE), next_change: ((n) => (n === null ? null : n / 1000))(nextQuietHoursChange(qh, t * 1000, ZONE)), zone: qh.timezone ?? ZONE },
      governor: { enabled: c.governor.enabled, status: !live ? 'unknown' : c.governor.enabled ? 'ok' : 'off', note: null, power_budget_w: Math.min(c.governor.power_budget_w, MOCK_THERMAL_LIMITS.max_total_w) },
      gpus: live ? gpus() : [],
      fans: { status: 'ok', units: FANS.map((f) => ({ ...f })), redundancy: 'Fully Redundant', time: t - 4 },
      bmc_temps: BMC_TEMPS.map((b) => ({ ...b })),
      actions: live ? actions.slice(0, 50) : [],
      bios: {
        status: live ? 'ok' : 'unavailable', current: live ? bios.current : null, pending: live ? bios.pending : null, allowed: [...BIOS_THERMAL_VALUES], read_at: live ? bios.read_at : null,
        note: live ? null : 'The helper reads and stages the BIOS fan profile; it is not running.',
        allow_reboot: c.bios.allow_reboot, helper_allows_reboot: live && thermalMock.helperAllowsReboot,
      },
      holding_batch: c.profiles[name].hold_batch,
      profiles: { ...c.profiles },
    };
  };

  const needHelper = (): Response | null => (status().helper.status === 'ok' ? null : err(503, 'upstream_error', 'the thermal helper did not do it: the moonpie-thermal helper is not running'));

  router.get('/api/thermal', () => json(status()));

  router.put('/api/thermal/override', (ctx) => {
    const profile = ctx.body['profile'];
    const minutes = ctx.body['minutes'];
    if (profile !== null && !isProfile(profile)) return err(400, 'invalid_request', 'profile: must be one of quiet, balanced, performance, or null', undefined, 'profile');
    if (minutes !== undefined && minutes !== null && (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes < 1 || minutes > 7 * 24 * 60)) {
      return err(400, 'invalid_request', 'minutes: must be between 1 and 10080, or null', undefined, 'minutes');
    }
    const before = resolved().name;
    const t = now();
    override = profile === null ? null : {
      profile, until: typeof minutes === 'number' ? Math.round(t + minutes * 60) : null, set_at: t, set_by: mockState.user?.username ?? null,
      quietAtSet: quietHoursActive(cfg().quiet_hours, t * 1000, ZONE),
    };
    const after = resolved();
    if (after.name !== before || profile !== null) {
      const p = cfg().profiles[after.name];
      push({
        time: t, kind: 'profile', gpu: null, from_w: null, to_w: null, temp_c: null,
        message: profile === null ? `Override cleared: back to the ${after.name} profile (cap ${p.power_cap_w} W, target ${p.target_c} °C).` : `Override by ${mockState.user?.username ?? 'the owner'}: ${after.name} profile (cap ${p.power_cap_w} W, target ${p.target_c} °C)${typeof minutes === 'number' ? ` for ${minutes} minutes` : ' until the next quiet-hours change'}.`,
      });
    }
    recordAudit('thermal.override', profile === null ? null : String(profile), { minutes: minutes ?? null });
    return json(status());
  });

  router.post('/api/thermal/bios/refresh', () => {
    const bad = needHelper();
    if (bad) return bad;
    bios = { ...bios, read_at: now() };
    return json(status());
  });

  router.post('/api/thermal/bios/stage', (ctx) => {
    const bad = needHelper();
    if (bad) return bad;
    const value = ctx.body['value'];
    if (!isBios(value)) return err(400, 'invalid_request', `value: must be one of ${BIOS_THERMAL_VALUES.join(', ')}`, undefined, 'value');
    if (ctx.body['acknowledge'] !== true) return err(400, 'invalid_request', 'acknowledge: must be true (the change applies at the next reboot and the fans get louder)', undefined, 'acknowledge');
    if (value === bios.current) {
      bios = { ...bios, pending: null };
    } else {
      bios = { ...bios, pending: value };
      push({ time: now(), kind: 'bios', gpu: null, from_w: null, to_w: null, temp_c: null, message: `Staged BIOS fan profile ${BIOS_THERMAL_LABELS[value]}; it applies at the next reboot.` });
    }
    recordAudit('thermal.bios.stage', value);
    return json(status());
  });

  router.delete('/api/thermal/bios/stage', () => {
    const bad = needHelper();
    if (bad) return bad;
    if (bios.pending) push({ time: now(), kind: 'bios', gpu: null, from_w: null, to_w: null, temp_c: null, message: `Withdrew the staged BIOS fan profile ${BIOS_THERMAL_LABELS[bios.pending]}.` });
    bios = { ...bios, pending: null };
    recordAudit('thermal.bios.withdraw', null);
    return json(status());
  });

  router.post('/api/thermal/reboot', (ctx) => {
    const s = status();
    if (!(s.bios.allow_reboot && s.bios.helper_allows_reboot)) {
      return err(403, 'forbidden', 'rebooting from Moon-Pie is off: turn on thermal.bios.allow_reboot and start the helper with --allow-reboot');
    }
    if (ctx.body['confirm'] !== THERMAL_REBOOT_PHRASE) return err(400, 'invalid_request', `confirm: type "${THERMAL_REBOOT_PHRASE}" exactly`, undefined, 'confirm');
    push({ time: now(), kind: 'bios', gpu: null, from_w: null, to_w: null, temp_c: null, message: `Reboot requested by ${mockState.user?.username ?? 'the owner'} to apply the BIOS fan profile.` });
    recordAudit('thermal.reboot', null);
    return json({ accepted: true }, 202);
  });
}
