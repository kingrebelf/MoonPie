/** The pure helpers of the thermal views: bars, words, durations, the override body and the helper banner. */
import { describe, expect, it } from 'vitest';
import type { ThermalStatus } from '@moonpie/shared';
import {
  OVERRIDE_CHOICES, PROFILE_WORDS, STATE_WORDS, bmcName, canOfferReboot, daysText, durationText, fanAverage, groupBmcTemps, helperProblem, isThermalReason, overrideBody,
  overrideUntilText, powerBar, reasonLabel, sortActions, tempPct, tempTone, wattsText,
} from '../../src/components/thermal/logic';

describe('thermal bars', () => {
  it('puts draw, limit and ceiling on a 0..hardware-maximum bar', () => {
    expect(powerBar({ power_w: 161, limit_w: 162, ceiling_w: 185, hw_max_w: 250 })).toEqual({ max: 250, power: 64.4, limit: 64.8, ceiling: 74 });
    expect(powerBar({ power_w: null, limit_w: null, ceiling_w: null, hw_max_w: 250 })).toEqual({ max: 250, power: null, limit: null, ceiling: null });
    // Without a hardware maximum the largest known number is the end of the bar, and nothing passes 100%.
    expect(powerBar({ power_w: 300, limit_w: 200, ceiling_w: 150, hw_max_w: null })).toMatchObject({ max: 300, power: 100 });
  });

  it('places temperatures on a 30..90 °C scale and colours them against the target', () => {
    expect(tempPct(30)).toBe(0);
    expect(tempPct(60)).toBe(50);
    expect(tempPct(95)).toBe(100);
    expect(tempPct(null)).toBeNull();
    expect(tempTone(70, 78)).toBe('ok');
    expect(tempTone(75, 78)).toBe('warn');
    expect(tempTone(78, 78)).toBe('warn');
    expect(tempTone(79, 78)).toBe('danger');
    expect(tempTone(null, 78)).toBe('neutral');
  });
});

describe('thermal words', () => {
  it('says durations plainly', () => {
    expect(durationText(45)).toBe('45 s');
    expect(durationText(140)).toBe('2 min 20 s');
    expect(durationText(120)).toBe('2 min');
    expect(durationText(3900)).toBe('1 h 5 min');
    expect(durationText(-3)).toBe('0 s');
  });

  it('names clock reasons and spots the thermal ones', () => {
    expect(reasonLabel('sw_power_cap')).toBe('Power limit');
    expect(reasonLabel('hw_thermal_slowdown')).toBe('Hardware thermal slowdown');
    expect(reasonLabel('some_new_reason')).toBe('some new reason');
    expect(isThermalReason('sw_thermal_slowdown')).toBe(true);
    expect(isThermalReason('hw_thermal_slowdown')).toBe(true);
    expect(isThermalReason('sw_power_cap')).toBe(false);
  });

  it('has words for every state and profile, without em dashes', () => {
    for (const w of [...Object.values(STATE_WORDS).flatMap((s) => [s.label, s.title]), ...Object.values(PROFILE_WORDS).flatMap((p) => [p.label, p.blurb, p.risk ?? ''])]) expect(w).not.toMatch(/—/);
    expect(PROFILE_WORDS.performance.risk).toMatch(/heat and noise/);
  });

  it('describes days, BMC names, fan averages and watt changes', () => {
    expect(daysText([0, 1, 2, 3, 4, 5, 6])).toBe('every day');
    expect(daysText([5, 1, 2, 3, 4])).toBe('weekdays');
    expect(daysText([6, 0])).toBe('weekends');
    expect(daysText([1, 3])).toBe('Mon, Wed');
    expect(bmcName('01-Inlet Ambient')).toBe('Inlet Ambient');
    expect(fanAverage([{ name: 'Fan 1', pct: 37.24, status: 'OK' }, { name: 'Fan 2', pct: 40, status: 'OK' }, { name: 'Fan 3', pct: null, status: null }])).toBe(38.6);
    expect(fanAverage([])).toBeNull();
    expect(wattsText({ from_w: 185, to_w: 177 })).toBe('185 → 177 W');
    expect(wattsText({ from_w: null, to_w: 150 })).toBe('150 W');
    expect(wattsText({ from_w: null, to_w: null })).toBeNull();
  });

  it('groups BMC temperatures into inlet, CPU, exhaust and the rest', () => {
    const g = groupBmcTemps([{ name: '01-Inlet Ambient', temp_c: 23 }, { name: '02-CPU 1', temp_c: 40 }, { name: '03-CPU 2', temp_c: 40 }, { name: '36-Sys Exhaust', temp_c: 30 }, { name: '38-PCI 1 Zone', temp_c: 31 }]);
    expect(g.inlet.map((t) => t.name)).toEqual(['01-Inlet Ambient']);
    expect(g.cpu.map((t) => t.name)).toEqual(['02-CPU 1', '03-CPU 2']);
    expect(g.exhaust.map((t) => t.name)).toEqual(['36-Sys Exhaust']);
    expect(g.other.map((t) => t.name)).toEqual(['38-PCI 1 Zone']);
  });

  it('sorts actions newest first', () => {
    const a = (seq: number, time: number) => ({ seq, time, kind: 'limit' as const, gpu: 1, from_w: 1, to_w: 2, temp_c: 70, message: '' });
    expect(sortActions([a(1, 10), a(3, 30), a(2, 30)]).map((x) => x.seq)).toEqual([3, 2, 1]);
  });
});

describe('the override and the reboot gate', () => {
  it('builds the PUT /api/thermal/override body', () => {
    expect(OVERRIDE_CHOICES.map((c) => c.value)).toEqual(['60', '180', 'edge']);
    expect(overrideBody('performance', '60')).toEqual({ profile: 'performance', minutes: 60 });
    expect(overrideBody('quiet', '180')).toEqual({ profile: 'quiet', minutes: 180 });
    expect(overrideBody('quiet', 'edge')).toEqual({ profile: 'quiet', minutes: null });
    expect(overrideBody(null, '60')).toEqual({ profile: null });
    expect(overrideUntilText({ profile: 'quiet', until: null, set_at: 0, set_by: null }, () => 'x')).toBe('until quiet hours change');
    expect(overrideUntilText({ profile: 'quiet', until: 3600, set_at: 0, set_by: null }, (ms) => `t${ms}`)).toBe('until t3600000');
  });

  it('offers Reboot now only when the setting and the helper allow it and something is pending', () => {
    const bios = (over: Partial<ThermalStatus['bios']>): Pick<ThermalStatus, 'bios'> => ({ bios: { status: 'ok', current: 'IncreasedCooling', pending: 'MaxCooling', allowed: [], read_at: null, note: null, allow_reboot: true, helper_allows_reboot: true, ...over } });
    expect(canOfferReboot(bios({}))).toBe(true);
    expect(canOfferReboot(bios({ pending: null }))).toBe(false);
    expect(canOfferReboot(bios({ allow_reboot: false }))).toBe(false);
    expect(canOfferReboot(bios({ helper_allows_reboot: false }))).toBe(false);
  });

  it('explains each helper state, and says nothing when all is well', () => {
    const h = (status: ThermalStatus['helper']['status'], in_sync = true) => helperProblem({ enabled: true, helper: { status, note: null, version: null, limits: null, in_sync } });
    expect(h('ok')).toBeNull();
    expect(h('ok', false)?.tone).toBe('info');
    expect(h('missing')?.text).toBe('The moonpie-thermal helper is not installed yet; profiles are saved but nothing is applied.');
    expect(h('stale')?.tone).toBe('warn');
    expect(h('untrusted')?.tone).toBe('danger');
    expect(h('disabled')?.title).toBe('Thermal control is off');
    expect(h('error')?.tone).toBe('danger');
  });
});
