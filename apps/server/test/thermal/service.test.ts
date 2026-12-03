/**
 * The thermal service without a helper process: trust checks on the helper's files, profile resolution (setting,
 * quiet hours, override), keeping the helper in sync, the batch hold, the sensors file, and the alert rules.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_THERMAL_PROFILES, ThermalConfigSchema, nextQuietHoursChange, quietHoursActive, resolveThermalProfile,
  type PriorityClass, type ThermalHelperGpu, type ThermalHelperState,
} from '@moonpie/shared';
import { ConfigStore } from '../../src/config/store.js';
import { Database } from '../../src/db/database.js';
import { thermalAlertRules } from '../../src/thermal/alerts.js';
import type { FileProbe, HelperReply, HelperRequest } from '../../src/thermal/helper.js';
import { readHelperState, untrustedReason } from '../../src/thermal/helper.js';
import { ThermalService, clampProfile, helperProfile, parseSensors } from '../../src/thermal/service.js';

const FIXTURES = resolve(import.meta.dirname, '../../../../sensors/fixtures');
const ZONE = 'America/Chicago';
/** 2026-11-24 14:00 in Chicago (UTC-6). */
const AFTERNOON = Date.UTC(2026, 10, 24, 20, 0);
/** 2026-11-24 23:30 in Chicago. */
const NIGHT = Date.UTC(2026, 10, 25, 5, 30);

function gpu(index: number, over: Partial<ThermalHelperGpu> = {}): ThermalHelperGpu {
  return {
    index, uuid: `GPU-${index}`, name: 'Tesla V100-PCIE-32GB', temp_c: 60, mem_temp_c: 58, power_w: 120, limit_w: 185, ceiling_w: 185, default_w: 250, hw_min_w: 100, hw_max_w: 250,
    util_pct: 90, sm_clock_mhz: 1380, sm_clock_max_mhz: 1380, state: 'tracking', reasons: [], thermal_throttled: false, over_target_s: 0, capped: false, ...over,
  };
}

function helperState(nowS: number, over: Partial<ThermalHelperState> = {}): ThermalHelperState {
  return {
    schema: 1, helper: 'moonpie-thermal', version: '1.0', time: nowS, started: nowS - 100, interval_s: 2,
    limits: { min_w: 100, max_w: 250, max_total_w: 740, restore_w: 185, failsafe_w: 150, min_target_c: 60, max_target_c: 83, allow_reboot: false },
    profile: { name: 'balanced', governor: true, power_cap_w: 185, target_c: 78, memory_target_c: 82, min_power_w: 110, power_budget_w: 740, slew_down_w: 12, slew_up_w: 4, hysteresis_c: 2, source: 'default', received_at: null },
    governor: { status: 'ok', note: null },
    gpus: [gpu(0), gpu(1), gpu(2), gpu(3)],
    actions: [{ seq: 1, time: nowS - 50, kind: 'start', gpu: null, from_w: null, to_w: null, temp_c: null, message: 'moonpie-thermal 1.0 started' }],
    bios: { status: 'ok', current: 'IncreasedCooling', pending: null, allowed: ['OptimalCooling', 'IncreasedCooling', 'MaxCooling'], read_at: nowS - 60, note: null },
    ...over,
  };
}

/** An in-memory helper: answers like moonpie-thermal.py and "writes" its state file. */
class FakeHelper {
  state: ThermalHelperState;
  requests: HelperRequest[] = [];
  mode = 0o644;
  uid = 0;
  constructor(private readonly clock: () => number) {
    this.state = helperState(clock() / 1000);
  }
  probe(path: string): FileProbe {
    return {
      lstat: async (p) => (p === path ? { uid: this.uid, mode: this.mode, isFile: true, isDir: false, isSocket: false } : p === '/run/moonpie-thermal' ? { uid: 0, mode: 0o755, isFile: false, isDir: true, isSocket: false } : null),
      read: async () => JSON.stringify({ ...this.state, time: this.clock() / 1000 }),
    };
  }
  transport = async (request: HelperRequest): Promise<HelperReply> => {
    this.requests.push(request);
    if (request.op === 'set_profile') {
      const p = clampProfile(request.profile, this.state.limits);
      this.state.profile = { ...p, source: 'request', received_at: this.clock() / 1000 };
      return { ok: true, profile: p };
    }
    return { ok: true };
  };
}

class Hold {
  held: ((cls: PriorityClass) => boolean) | null = null;
  calls = 0;
  setHold(fn: ((cls: PriorityClass) => boolean) | null): void {
    this.held = fn;
    this.calls += 1;
  }
}

describe('quiet hours', () => {
  const qh = ThermalConfigSchema.parse({ quiet_hours: { enabled: true, start: '23:00', end: '07:00', timezone: ZONE } }).quiet_hours;

  it('is a window across midnight in the configured zone', () => {
    expect(quietHoursActive(qh, AFTERNOON)).toBe(false);
    expect(quietHoursActive(qh, NIGHT)).toBe(true);
    expect(quietHoursActive(qh, Date.UTC(2026, 10, 25, 12, 59))).toBe(true); // 06:59
    expect(quietHoursActive(qh, Date.UTC(2026, 10, 25, 13, 0))).toBe(false); // 07:00
    expect(quietHoursActive({ ...qh, enabled: false }, NIGHT)).toBe(false);
  });

  it('belongs to the day it starts on', () => {
    // Only Tuesdays: Tuesday 23:30 and Wednesday 06:00 are quiet, Wednesday 23:30 is not.
    const tue = { ...qh, days: [2] };
    expect(quietHoursActive(tue, NIGHT)).toBe(true);
    expect(quietHoursActive(tue, Date.UTC(2026, 10, 25, 12, 0))).toBe(true);
    expect(quietHoursActive(tue, Date.UTC(2026, 10, 26, 5, 30))).toBe(false);
  });

  it('finds the next change', () => {
    expect(nextQuietHoursChange(qh, AFTERNOON)).toBe(Date.UTC(2026, 10, 25, 5, 0));
    expect(nextQuietHoursChange(qh, NIGHT)).toBe(Date.UTC(2026, 10, 25, 13, 0));
    expect(nextQuietHoursChange({ ...qh, enabled: false }, NIGHT)).toBeNull();
  });

  it('an override beats quiet hours, which beat the setting', () => {
    const cfg = ThermalConfigSchema.parse({ profile: 'balanced', quiet_hours: { enabled: true, timezone: ZONE } });
    expect(resolveThermalProfile(cfg, AFTERNOON, null)).toEqual({ name: 'balanced', source: 'setting' });
    expect(resolveThermalProfile(cfg, NIGHT, null)).toEqual({ name: 'quiet', source: 'quiet_hours' });
    const override = { profile: 'performance' as const, until: NIGHT / 1000 + 60, set_at: 0, set_by: null };
    expect(resolveThermalProfile(cfg, NIGHT, override)).toEqual({ name: 'performance', source: 'override' });
    expect(resolveThermalProfile(cfg, NIGHT + 120_000, override)).toEqual({ name: 'quiet', source: 'quiet_hours' });
  });
});

describe('the helper files', () => {
  it('trusts only root-owned files nobody else can write', async () => {
    const probe = (file: { uid: number; mode: number }, dir = { uid: 0, mode: 0o755 }): FileProbe => ({
      lstat: async (p) => (p.endsWith('.json') ? { ...file, isFile: true, isDir: false, isSocket: false } : { ...dir, isFile: false, isDir: true, isSocket: false }),
      read: async () => '{}',
    });
    expect(await untrustedReason('/run/x/state.json', 'file', probe({ uid: 0, mode: 0o100644 }))).toBeNull();
    expect(await untrustedReason('/run/x/state.json', 'file', probe({ uid: 1001, mode: 0o100644 }))).toMatch(/not owned by root/);
    expect(await untrustedReason('/run/x/state.json', 'file', probe({ uid: 0, mode: 0o100666 }))).toMatch(/writable/);
    expect(await untrustedReason('/run/x/state.json', 'file', probe({ uid: 0, mode: 0o100644 }, { uid: 0, mode: 0o777 }))).toMatch(/writable/);
    expect(await untrustedReason('/run/x/state.json', 'file', probe({ uid: 0, mode: 0o100644 }, { uid: 1001, mode: 0o755 }))).toMatch(/not owned by root/);
    expect((await readHelperState('/run/x/state.json', probe({ uid: 1001, mode: 0o100644 }))).status).toBe('untrusted');
    expect((await readHelperState('/run/x/state.json', probe({ uid: 0, mode: 0o100644 }))).status).toBe('error'); // not a state document
  });

  it('reports a missing helper plainly', async () => {
    const read = await readHelperState('/nonexistent/moonpie-thermal/state.json');
    expect(read.status).toBe('missing');
    expect(read.note).toMatch(/not installed or not running/);
  });

  it('reads fans and BMC temperatures from the sensors file of this machine', () => {
    const doc = JSON.parse(readFileSync(join(FIXTURES, 'moonpie-sensors.json'), 'utf8')) as { time: number };
    const view = parseSensors(doc, doc.time + 5);
    expect(view.status).toBe('ok');
    expect(view.units.length).toBe(8);
    expect(view.units[0]).toMatchObject({ name: 'Fan 1' });
    expect(view.bmc.map((t) => t.name)).toEqual(expect.arrayContaining(['01-Inlet Ambient', '02-CPU 1', '03-CPU 2', '36-Sys Exhaust']));
    expect(view.bmc.some((t) => /DIMM|P\/S/.test(t.name))).toBe(false);
    expect(parseSensors(doc, doc.time + 600).status).toBe('stale');
    expect(parseSensors({ schema: 2 }, 0).status).toBe('unavailable');
  });
});

describe('ThermalService', () => {
  let home: string;
  let config: ConfigStore;
  let db: Database;
  let now: number;
  let helper: FakeHelper;
  let llmHold: Hold;
  let genHold: Hold;
  const STATE = '/run/moonpie-thermal/state.json';

  const make = (thermal: Record<string, unknown> = {}): ThermalService => {
    config.patch({ thermal: { quiet_hours: { timezone: ZONE }, ...thermal, helper: { state_file: STATE, sensors_file: join(FIXTURES, 'moonpie-sensors.json') } } });
    const ctx = { config, db, log: { info() {}, warn() {}, error() {} } as never, paths: { state: home } as never };
    return new ThermalService(ctx, [llmHold, genHold], { transport: helper.transport, probe: helper.probe(STATE), now: () => now, zone: ZONE, tickMs: 0, readText: async (p) => readFileSync(p, 'utf8') });
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'moonpie-thermal-'));
    config = new ConfigStore(join(home, 'config.json'));
    db = new Database(join(home, 'moonpie.db'));
    db.migrate();
    now = AFTERNOON;
    helper = new FakeHelper(() => now);
    llmHold = new Hold();
    genHold = new Hold();
  });
  afterEach(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  it('sends the configured profile, then leaves an in-sync helper alone', async () => {
    const svc = make();
    await svc.tick();
    expect(helper.requests).toEqual([{ op: 'set_profile', profile: helperProfile(svc.cfg(), 'balanced') }]);
    now += 5000;
    await svc.tick();
    expect(helper.requests.length).toBe(1);
    const status = svc.status();
    expect(status.helper).toMatchObject({ status: 'ok', in_sync: true, version: '1.0' });
    expect(status.profile).toMatchObject({ active: 'balanced', source: 'setting' });
    expect(status.gpus.length).toBe(4);
    expect(status.fans.units.length).toBe(8);
    expect(status.bios).toMatchObject({ current: 'IncreasedCooling', pending: null, allow_reboot: false, helper_allows_reboot: false });
  });

  it('switches to the quiet profile in quiet hours and back in the morning', async () => {
    const svc = make({ quiet_hours: { enabled: true, start: '23:00', end: '07:00', timezone: ZONE } });
    await svc.tick();
    now = NIGHT;
    await svc.tick();
    const last = helper.requests.at(-1) as { profile: { name: string; power_cap_w: number; target_c: number } };
    expect(last.profile).toMatchObject({ name: 'quiet', power_cap_w: DEFAULT_THERMAL_PROFILES.quiet.power_cap_w, target_c: DEFAULT_THERMAL_PROFILES.quiet.target_c });
    expect(svc.status().quiet_hours).toMatchObject({ active: true, next_change: Date.UTC(2026, 10, 25, 13, 0) });
    now = Date.UTC(2026, 10, 25, 13, 1);
    await svc.tick();
    expect((helper.requests.at(-1) as { profile: { name: string } }).profile.name).toBe('balanced');
    expect(svc.status().actions.some((a) => /quiet -> balanced/.test(a.message))).toBe(true);
  });

  it('an override lasts its minutes, survives a restart, and can be cleared', async () => {
    const svc = make({ quiet_hours: { enabled: true, timezone: ZONE } });
    await svc.tick();
    await svc.setOverride('performance', 60, 'user:owner');
    expect(svc.status().profile).toMatchObject({ active: 'performance', source: 'override' });
    expect((helper.requests.at(-1) as { profile: { name: string } }).profile.name).toBe('performance');
    const again = make({ quiet_hours: { enabled: true, timezone: ZONE } });
    expect(again.status().profile.override?.profile).toBe('performance');
    now += 61 * 60_000;
    expect(again.status().profile).toMatchObject({ active: 'balanced', source: 'setting', override: null });
    await again.setOverride('quiet', null, null);
    // Without minutes it lasts until the next quiet-hours change (tonight at 23:00).
    expect(again.status().profile.override?.until).toBe(Date.UTC(2026, 10, 25, 5, 0) / 1000);
    await again.setOverride(null, null, null);
    expect(again.status().profile.source).toBe('setting');
  });

  it('holds batch work only while a profile with hold_batch is active', async () => {
    const svc = make({ quiet_hours: { enabled: true, timezone: ZONE }, profiles: { quiet: { hold_batch: true } } });
    await svc.tick();
    expect(llmHold.held).toBeNull();
    now = NIGHT;
    await svc.tick();
    expect(llmHold.held?.('batch')).toBe(true);
    expect(llmHold.held?.('standard')).toBe(false);
    expect(genHold.held?.('batch')).toBe(true);
    expect(svc.status().holding_batch).toBe(true);
    now = Date.UTC(2026, 10, 25, 13, 5);
    await svc.tick();
    expect(llmHold.held).toBeNull();
    expect(genHold.held).toBeNull();
  });

  it('does nothing to the helper when disabled, and ignores an untrusted state file', async () => {
    const off = make({ enabled: false });
    await off.tick();
    expect(helper.requests).toEqual([]);
    expect(off.status().helper.status).toBe('disabled');
    const on = make({ enabled: true });
    helper.mode = 0o100666;
    await on.tick();
    expect(helper.requests).toEqual([]);
    expect(on.status().helper.status).toBe('untrusted');
    expect(on.gpuThermal(0)).toBeUndefined();
    expect(on.poolMarginC()).toBeNull();
  });

  it('gives the pool temperatures and the governor\'s caps', async () => {
    helper.state.gpus[1] = gpu(1, { temp_c: 79, capped: true, state: 'limiting', limit_w: 162 });
    const svc = make();
    await svc.tick();
    expect(svc.gpuThermal(1)).toEqual({ tempC: 79, capped: true });
    expect(svc.gpuThermal(0)).toEqual({ tempC: 60, capped: false });
    expect(svc.poolMarginC()).toBe(8);
  });

  it('raises the thermal alerts', async () => {
    const svc = make();
    const rules = Object.fromEntries(thermalAlertRules(svc).map((r) => [r.id, r]));
    const ev = (id: string, threshold = 1) => rules[id]!.evaluate({ snapshot: {} as never, threshold, now: now / 1000, memory: new Map() });
    await svc.tick();
    expect(ev('thermal_throttled_despite_governor')).toEqual([]);
    helper.state.gpus[2] = gpu(2, { temp_c: 84, thermal_throttled: true, reasons: ['sw_thermal_slowdown'], limit_w: 110 });
    helper.state.profile = { ...(helper.state.profile as NonNullable<ThermalHelperState['profile']>), target_c: 78 };
    await svc.tick();
    expect(ev('thermal_throttled_despite_governor')).toEqual([expect.objectContaining({ instance: '2' })]);
    expect(ev('thermal_gpu_over_target').map((f) => f.instance)).toEqual(['2']);
    expect(ev('fan_failed')).toEqual([]);
    expect(ev('thermal_helper_down')).toEqual([]);
    helper.mode = 0o100666;
    await svc.tick();
    expect(ev('thermal_helper_down')[0]?.message).toMatch(/not owned by root or is writable/);
  });

  it('reports a failed fan and lost redundancy', () => {
    const doc = JSON.parse(readFileSync(join(FIXTURES, 'moonpie-sensors.json'), 'utf8')) as { time: number; fans: { units: { name: string; pct: number | null; status?: string }[]; redundancy?: string } };
    // Synthetic: fan 3 failed (what moonpie-sensors 1.1 reports), redundancy lost.
    doc.fans.units[2] = { ...doc.fans.units[2]!, pct: 0, status: 'cr' };
    doc.fans.redundancy = 'Redundancy Lost';
    const view = parseSensors(doc, doc.time);
    const svc = { sensorsView: () => view } as unknown as ThermalService;
    const rule = thermalAlertRules(svc).find((r) => r.id === 'fan_failed')!;
    const found = rule.evaluate({ snapshot: {} as never, threshold: 0, now: 0, memory: new Map() });
    expect(found.map((f) => f.instance)).toEqual(['Fan 3', 'redundancy']);
  });
});
