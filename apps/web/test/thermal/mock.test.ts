/**
 * Thermals, fans and quiet hours: the mock routes through the real client (status shape, override round trip, BIOS
 * stage and withdraw, the reboot gate), who may call what, and the settings section and Monitor panel rendered from a status.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BIOS_THERMAL_VALUES, THERMAL_PROFILES, THERMAL_REBOOT_PHRASE, ThermalConfigSchema } from '@moonpie/shared';
import type { ThermalStatus } from '@moonpie/shared';
import { api } from '../../src/api/client';
import { installMock, routeNeed } from '../../src/api/mock';
import { thermalMock, thermalStore } from '../../src/api/mock/routes-thermal';
import { mockState } from '../../src/api/mock/state';
import { stopWorld } from '../../src/api/mock/world';
import { settingsSectionsFor } from '../../src/app/nav';
import { sectionOf } from '../../src/pages/settings/draft';
import { ThermalView } from '../../src/pages/settings/sections/ThermalSection';
import { ThermalPanelBody } from '../../src/pages/monitor/ThermalPanel';

const noop = (): void => undefined;
const yes = async (): Promise<boolean> => true;
const view = (status: ThermalStatus, adminOnly: string | false): string =>
  renderToStaticMarkup(createElement(ThermalView, { status, adminOnly, busy: null, onUse: noop, onClear: noop, onRefresh: noop, onStage: yes, onWithdraw: noop, onReboot: yes }));

describe('the thermal mock routes', () => {
  beforeAll(() => installMock());
  afterAll(() => stopWorld());

  it('answers GET /api/thermal with this machine: four V100s, eight fans, BMC temperatures, the BIOS profile', async () => {
    const s = await api.thermal.status();
    expect(s.helper.status).toBe('ok');
    expect(s.helper.limits).toMatchObject({ min_w: 100, max_w: 250, max_total_w: 740, restore_w: 185, failsafe_w: 150, min_target_c: 60, max_target_c: 83 });
    expect(s.gpus.map((g) => g.index)).toEqual([0, 1, 2, 3]);
    for (const g of s.gpus) expect(g.name).toBe('Tesla V100-PCIE-32GB');
    const held = s.gpus.filter((g) => g.capped);
    expect(held.map((g) => g.index)).toEqual([1]);
    expect(held[0]?.state).toBe('limiting');
    expect(held[0]?.over_target_s).toBeGreaterThan(0);
    expect(s.fans.units.map((f) => f.name)).toEqual(['Fan 1', 'Fan 2', 'Fan 3', 'Fan 4', 'Fan 5', 'Fan 6', 'Fan 7', 'Fan 8']);
    expect(s.fans.units.every((f) => f.pct === 37.24)).toBe(true);
    expect(s.fans.redundancy).toBe('Fully Redundant');
    expect(s.bmc_temps).toContainEqual({ name: '01-Inlet Ambient', temp_c: 23 });
    expect(s.bmc_temps).toContainEqual({ name: '36-Sys Exhaust', temp_c: 30 });
    expect(s.bios).toMatchObject({ status: 'ok', current: 'IncreasedCooling', pending: null, allow_reboot: false, helper_allows_reboot: false });
    expect(s.bios.allowed).toEqual([...BIOS_THERMAL_VALUES]);
    expect(Object.keys(s.profiles)).toEqual([...THERMAL_PROFILES]);
    expect(s.quiet_hours).toMatchObject({ enabled: true, start: '23:00', end: '07:00' });
    expect(s.quiet_hours.next_change).not.toBeNull();
    // About fifteen governor actions, newest first, one of them the quiet-hours profile change.
    expect(s.actions.length).toBeGreaterThanOrEqual(14);
    expect(s.actions.some((a) => a.kind === 'profile' && /Quiet hours/.test(a.message))).toBe(true);
    const times = s.actions.map((a) => a.time);
    expect([...times].sort((a, b) => b - a)).toEqual(times);
    // The balanced profile holds GPU 1 at 162 W of its 185 W ceiling.
    if (s.profile.active === 'balanced') expect(held[0]).toMatchObject({ limit_w: 162, ceiling_w: 185 });
  });

  it('round-trips an override: set for 60 minutes, then cleared', async () => {
    const before = await api.thermal.status();
    const s = await api.thermal.override({ profile: 'performance', minutes: 60 });
    expect(s.profile).toMatchObject({ active: 'performance', source: 'override' });
    expect(s.profile.override?.profile).toBe('performance');
    expect((s.profile.override?.until ?? 0) - s.time).toBeCloseTo(3600, -1);
    expect(s.actions[0]?.kind).toBe('profile');
    // Three busy cards share the 740 W budget, the idle one keeps the minimum.
    expect(s.gpus.find((g) => g.index === 2)?.ceiling_w).toBe(110);
    expect(s.gpus.find((g) => g.index === 0)?.ceiling_w).toBe(210);
    const edge = await api.thermal.override({ profile: 'quiet', minutes: null });
    expect(edge.profile.override).toMatchObject({ profile: 'quiet', until: null });
    const cleared = await api.thermal.override({ profile: null });
    expect(cleared.profile.override).toBeNull();
    expect(cleared.profile.active).toBe(before.profile.active);
    await expect(api.thermal.override({ profile: 'loud' as never })).rejects.toMatchObject({ status: 400 });
    await expect(api.thermal.override({ profile: 'quiet', minutes: 0 })).rejects.toMatchObject({ status: 400 });
  });

  it('stages a BIOS fan profile with acknowledgement, and withdraws it', async () => {
    const staged = await api.thermal.biosStage('MaxCooling');
    expect(staged.bios).toMatchObject({ current: 'IncreasedCooling', pending: 'MaxCooling' });
    expect(staged.actions[0]).toMatchObject({ kind: 'bios' });
    const refreshed = await api.thermal.biosRefresh();
    expect(refreshed.bios.pending).toBe('MaxCooling');
    const withdrawn = await api.thermal.biosWithdraw();
    expect(withdrawn.bios.pending).toBeNull();
    // Without the acknowledgement, and with a value the BIOS does not know, it is refused.
    const raw = async (body: unknown): Promise<Response> => fetch('/api/thermal/bios/stage', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect((await raw({ value: 'MaxCooling' })).status).toBe(400);
    expect((await raw({ value: 'Silent', acknowledge: true })).status).toBe(400);
  });

  it('refuses a reboot unless both the setting and the helper allow it, and a wrong phrase', async () => {
    await expect(api.thermal.reboot(THERMAL_REBOOT_PHRASE)).rejects.toMatchObject({ status: 403, code: 'forbidden' });
    // The setting alone is not enough.
    await api.settings.patch({ thermal: { bios: { allow_reboot: true } } });
    expect(thermalStore.config.bios.allow_reboot).toBe(true);
    await expect(api.thermal.reboot(THERMAL_REBOOT_PHRASE)).rejects.toMatchObject({ status: 403, code: 'forbidden' });
    thermalMock.helperAllowsReboot = true;
    try {
      const s = await api.thermal.status();
      expect(s.bios).toMatchObject({ allow_reboot: true, helper_allows_reboot: true });
      await expect(api.thermal.reboot('reboot the server please')).rejects.toMatchObject({ status: 400 });
      await expect(api.thermal.reboot('Reboot the server')).rejects.toMatchObject({ status: 400 });
      await expect(api.thermal.reboot(THERMAL_REBOOT_PHRASE)).resolves.toEqual({ accepted: true });
    } finally {
      thermalMock.helperAllowsReboot = false;
      thermalStore.config = ThermalConfigSchema.parse({ ...thermalStore.config, bios: { allow_reboot: false } });
    }
  });

  it('keeps the thermal config section with the rest of the settings, validated', async () => {
    const got = await api.settings.get();
    expect((got.config as unknown as { thermal: { profile: string } }).thermal.profile).toBe('balanced');
    await expect(api.settings.patch({ thermal: { profiles: { quiet: { target_c: 95 } } } })).rejects.toMatchObject({ status: 400 });
    const saved = await api.settings.patch({ thermal: { quiet_hours: { start: '22:30' } } });
    expect((saved.config as unknown as { thermal: { quiet_hours: { start: string; end: string } } }).thermal.quiet_hours).toMatchObject({ start: '22:30', end: '07:00' });
    expect((await api.thermal.status()).quiet_hours.start).toBe('22:30');
    await api.settings.patch({ thermal: { quiet_hours: { start: '23:00' } } });
    expect(sectionOf('thermal.governor.slew_up_w')).toBe('thermal');
  });

  it('lets an operator look and refuses every change', async () => {
    expect(routeNeed('GET', '/api/thermal')).toBe('monitor:read');
    for (const [m, p] of [['PUT', '/api/thermal/override'], ['POST', '/api/thermal/bios/refresh'], ['POST', '/api/thermal/bios/stage'], ['DELETE', '/api/thermal/bios/stage'], ['POST', '/api/thermal/reboot']] as const) {
      expect(routeNeed(m, p)).toBe('admin');
    }
    expect(settingsSectionsFor('operator').some((s) => s.id === 'thermal')).toBe(true);
    expect(settingsSectionsFor('viewer').some((s) => s.id === 'thermal')).toBe(false);
    const owner = mockState.user;
    mockState.user = owner ? { ...owner, role: 'operator' } : owner;
    try {
      expect((await api.thermal.status()).gpus.length).toBe(4);
      await expect(api.thermal.override({ profile: 'quiet', minutes: 60 })).rejects.toMatchObject({ status: 403, code: 'scope_denied' });
      await expect(api.thermal.biosStage('MaxCooling')).rejects.toMatchObject({ status: 403, code: 'scope_denied' });
    } finally {
      mockState.user = owner;
    }
  });
});

describe('the thermal views', () => {
  beforeAll(() => installMock());
  afterAll(() => stopWorld());

  it('renders the settings section from a status: explainer, profiles with the performance risk, GPUs, fans, BIOS', async () => {
    const s = await api.thermal.status();
    const html = view(s, false);
    expect(html).toContain('data-testid="thermal-can-cannot"');
    expect(html).toContain('iLO 4 on this Gen9 does not let anything set the fan speed');
    for (const p of THERMAL_PROFILES) expect(html).toContain(`data-testid="thermal-profile-${p}"`);
    expect(html).toContain('data-testid="thermal-risk-performance"');
    expect(html).toMatch(/Raises heat and noise/);
    expect(html).toContain('data-testid="thermal-gpu-1"');
    expect(html).toMatch(/data-testid="thermal-gpu-1"[^>]*data-state="limiting"/);
    expect(html).toContain('data-testid="thermal-fans"');
    expect(html).toContain('Fully Redundant');
    expect(html).toContain('data-testid="thermal-bios-current">Increased cooling<');
    expect(html).not.toContain('data-testid="thermal-bios-withdraw"');
    expect(html).not.toContain('data-testid="thermal-reboot"');
    expect(html).not.toContain('data-testid="thermal-helper-problem"');
    expect(html).not.toMatch(/—/);
  });

  it('shows Withdraw with a pending change, and Reboot now only when both allow it', async () => {
    const s = await api.thermal.status();
    const pending: ThermalStatus = { ...s, bios: { ...s.bios, pending: 'MaxCooling' } };
    const html = view(pending, false);
    expect(html).toContain('data-testid="thermal-bios-withdraw"');
    expect(html).toContain('data-testid="thermal-reboot-off"');
    expect(html).not.toContain('data-testid="thermal-reboot"');
    const allowed = view({ ...pending, bios: { ...pending.bios, allow_reboot: true, helper_allows_reboot: true } }, false);
    expect(allowed).toContain('data-testid="thermal-reboot"');
    // Read-only: every control is disabled.
    const ro = view(pending, 'Only the owner can change this.');
    const buttons = ro.match(/<button[^>]*data-testid="thermal-(use|bios)[^"]*"[^>]*>/g) ?? [];
    expect(buttons.length).toBeGreaterThan(3);
    for (const b of buttons) expect(b).toContain('disabled');
  });

  it('explains a missing helper plainly', async () => {
    const s = await api.thermal.status();
    const missing: ThermalStatus = { ...s, helper: { ...s.helper, status: 'missing', limits: null, version: null, note: null, in_sync: false }, gpus: [], actions: [] };
    const html = view(missing, false);
    expect(html).toContain('data-status="missing"');
    expect(html).toContain('The moonpie-thermal helper is not installed yet; profiles are saved but nothing is applied.');
  });

  it('renders the Monitor panel with GPUs, fans, BMC temperatures, the profile and the timeline', async () => {
    const s = await api.thermal.status();
    const html = renderToStaticMarkup(createElement(ThermalPanelBody, { status: s }));
    expect(html).toContain('data-testid="monitor-thermal-profile"');
    expect(html).toContain('data-testid="thermal-gpus"');
    expect(html).toContain('data-testid="thermal-bmc"');
    expect(html).toContain('data-testid="thermal-timeline"');
    expect((html.match(/data-kind="/g) ?? []).length).toBe(Math.min(12, s.actions.length));
    expect(html).toContain('Inlet');
  });

  it('hides the panel data when the helper is missing (via the flag knob)', async () => {
    thermalMock.helper = 'missing';
    try {
      const s = await api.thermal.status();
      expect(s.helper.status).toBe('missing');
      expect(s.gpus).toEqual([]);
      expect(s.bios.status).toBe('unavailable');
      await expect(api.thermal.biosRefresh()).rejects.toMatchObject({ status: 503 });
    } finally {
      thermalMock.helper = 'ok';
    }
  });
});
