/**
 * Pure helpers for the thermal views (Settings → Thermals and fans, Monitor → Thermals): words for states and reasons,
 * bar positions, durations and the override request. No React here, so tests can call them directly.
 */
import type {
  ThermalAction, ThermalFan, ThermalGpuState, ThermalHelperGpu, ThermalOverride, ThermalOverrideRequest, ThermalProfileName, ThermalProfileSource, ThermalStatus,
} from '../../api';

export type Tone = 'neutral' | 'ok' | 'warn' | 'danger' | 'info' | 'accent' | 'gold';

/** How often the views read `GET /api/thermal`. */
export const THERMAL_POLL_MS = 5000;

export const PROFILE_WORDS: Record<ThermalProfileName, { label: string; blurb: string; risk: string | null; tone: Tone }> = {
  quiet: { label: 'Quiet', blurb: 'Lower power caps: less heat, so the room stays quieter. Jobs take longer.', risk: null, tone: 'info' },
  balanced: { label: 'Balanced', blurb: 'The everyday profile: the usual power cap, with the governor guarding the temperature.', risk: null, tone: 'ok' },
  performance: { label: 'Performance', blurb: 'Each card may draw up to its maximum while it is cool. Fastest.', risk: 'Raises heat and noise. The shared power budget still applies.', tone: 'gold' },
};

export const SOURCE_WORDS: Record<ThermalProfileSource, string> = {
  setting: 'from the settings',
  quiet_hours: 'from quiet hours',
  override: 'override',
};

export const STATE_WORDS: Record<ThermalGpuState, { label: string; tone: Tone; title: string }> = {
  idle: { label: 'Idle', tone: 'neutral', title: 'Not busy; the governor has nothing to do.' },
  tracking: { label: 'Tracking', tone: 'ok', title: 'Below its target: running at its ceiling, watched.' },
  holding: { label: 'Holding', tone: 'info', title: 'Just below its target: the limit is held still.' },
  limiting: { label: 'Limiting', tone: 'warn', title: 'At or over its target: the governor is lowering its power limit.' },
  recovering: { label: 'Recovering', tone: 'info', title: 'Cooled down: the limit is coming back up slowly.' },
  failsafe: { label: 'Failsafe', tone: 'danger', title: 'The helper lost track of the card and set a safe fixed limit.' },
  fixed: { label: 'Fixed', tone: 'neutral', title: 'The governor is off: the card runs at the profile\'s fixed power cap.' },
  error: { label: 'Error', tone: 'danger', title: 'The helper could not read or set this card.' },
};

const REASON_WORDS: Record<string, string> = {
  gpu_idle: 'Idle',
  sw_power_cap: 'Power limit',
  hw_slowdown: 'Hardware slowdown',
  sw_thermal_slowdown: 'Thermal slowdown',
  hw_thermal_slowdown: 'Hardware thermal slowdown',
  hw_power_brake_slowdown: 'Power brake',
  applications_clocks_setting: 'Application clocks',
  sync_boost: 'Sync boost',
  display_clock_setting: 'Display clocks',
};

/** A clock-event reason that means heat. */
export const isThermalReason = (reason: string): boolean => /thermal/.test(reason);
export const reasonLabel = (reason: string): string => REASON_WORDS[reason] ?? reason.replace(/_/g, ' ');

/** "45 s", "2 min 20 s", "1 h 5 min". */
export function durationText(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m} min ${s % 60} s` : `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

const clampPct = (v: number): number => Math.max(0, Math.min(100, v));

/**
 * Where the power limit, the ceiling and the draw sit on a 0..max bar, in percent. `max` is the card's hardware
 * maximum (250 W on a V100) or, failing that, the largest number known.
 */
export function powerBar(g: Pick<ThermalHelperGpu, 'power_w' | 'limit_w' | 'ceiling_w' | 'hw_max_w'>): { max: number; power: number | null; limit: number | null; ceiling: number | null } {
  const max = g.hw_max_w ?? Math.max(g.ceiling_w ?? 0, g.limit_w ?? 0, g.power_w ?? 0, 1);
  const pct = (v: number | null): number | null => (v == null ? null : Math.round(clampPct((v / max) * 100) * 10) / 10);
  return { max, power: pct(g.power_w), limit: pct(g.limit_w), ceiling: pct(g.ceiling_w) };
}

/** The temperature scale of the thermometer bars: 30 to 90 °C. */
export const TEMP_SCALE = { min: 30, max: 90 } as const;
export function tempPct(temp: number | null): number | null {
  if (temp == null) return null;
  return Math.round(clampPct(((temp - TEMP_SCALE.min) / (TEMP_SCALE.max - TEMP_SCALE.min)) * 100) * 10) / 10;
}

/** How a temperature stands against its target: under, near (within 3 °C) or over. */
export function tempTone(temp: number | null, target: number): 'ok' | 'warn' | 'danger' | 'neutral' {
  if (temp == null) return 'neutral';
  if (temp > target) return 'danger';
  if (temp >= target - 3) return 'warn';
  return 'ok';
}

/** Override durations offered next to "Use now". `edge`: until the next quiet-hours change. */
export type OverrideChoice = '60' | '180' | 'edge';
export const OVERRIDE_CHOICES: { value: OverrideChoice; label: string }[] = [
  { value: '60', label: 'For 1 hour' },
  { value: '180', label: 'For 3 hours' },
  { value: 'edge', label: 'Until quiet hours change' },
];

/** The `PUT /api/thermal/override` body for a profile (or `null` to clear) and a duration choice. */
export function overrideBody(profile: ThermalProfileName | null, choice: OverrideChoice): ThermalOverrideRequest {
  if (profile === null) return { profile: null };
  return { profile, minutes: choice === 'edge' ? null : Number(choice) };
}

/** "until 01:30" or "until quiet hours change" (times in the browser's clock). */
export function overrideUntilText(o: ThermalOverride, clock: (ms: number) => string): string {
  return o.until === null ? 'until quiet hours change' : `until ${clock(o.until * 1000)}`;
}

/** Day numbers to words: "every day", "weekdays", "Mon, Wed, Fri". */
export function daysText(days: readonly number[]): string {
  const set = [...new Set(days)].sort((a, b) => a - b);
  if (set.length === 7) return 'every day';
  if (set.join() === '1,2,3,4,5') return 'weekdays';
  if (set.join() === '0,6') return 'weekends';
  const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return set.map((d) => names[d] ?? String(d)).join(', ');
}

/** BMC temperatures sorted into the groups the views show. Names are iLO's ("01-Inlet Ambient", "02-CPU 1", "36-Sys Exhaust"). */
export function groupBmcTemps(temps: readonly { name: string; temp_c: number }[]): { inlet: { name: string; temp_c: number }[]; cpu: { name: string; temp_c: number }[]; exhaust: { name: string; temp_c: number }[]; other: { name: string; temp_c: number }[] } {
  const out = { inlet: [] as { name: string; temp_c: number }[], cpu: [] as { name: string; temp_c: number }[], exhaust: [] as { name: string; temp_c: number }[], other: [] as { name: string; temp_c: number }[] };
  for (const t of temps) {
    const n = t.name.toLowerCase();
    if (/inlet|ambient/.test(n)) out.inlet.push(t);
    else if (/\bcpu\b/.test(n)) out.cpu.push(t);
    else if (/exhaust/.test(n)) out.exhaust.push(t);
    else out.other.push(t);
  }
  return out;
}

/** "01-Inlet Ambient" → "Inlet Ambient". */
export const bmcName = (name: string): string => name.replace(/^\d+-/, '');

/** Mean fan duty in percent, or null when no fan reports one. */
export function fanAverage(fans: readonly ThermalFan[]): number | null {
  const vals = fans.map((f) => f.pct).filter((v): v is number => v != null);
  if (vals.length === 0) return null;
  return Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10;
}

/** "185 → 177 W" for a limit change, or null when the action is not about watts. */
export function wattsText(a: Pick<ThermalAction, 'from_w' | 'to_w'>): string | null {
  if (a.from_w == null && a.to_w == null) return null;
  if (a.from_w == null) return `${a.to_w} W`;
  if (a.to_w == null) return `${a.from_w} W`;
  return `${a.from_w} → ${a.to_w} W`;
}

/** Newest first. */
export const sortActions = (actions: readonly ThermalAction[]): ThermalAction[] => [...actions].sort((a, b) => b.time - a.time || b.seq - a.seq);

/** Why nothing is applied, in plain words, or null when the helper is fine. */
export function helperProblem(s: Pick<ThermalStatus, 'helper' | 'enabled'>): { title: string; text: string; tone: 'info' | 'warn' | 'danger' } | null {
  const note = s.helper.note ? ` ${s.helper.note}` : '';
  switch (s.helper.status) {
    case 'ok':
      return s.helper.in_sync ? null : { title: 'The helper has not caught up yet', text: 'The helper is running but still has an older profile. It picks up the new one within a few seconds.', tone: 'info' };
    case 'missing':
      return { title: 'The thermal helper is not installed', text: `The moonpie-thermal helper is not installed yet; profiles are saved but nothing is applied.${note}`, tone: 'warn' };
    case 'stale':
      return { title: 'The thermal helper stopped reporting', text: `Its state file is old, so the numbers below may be out of date and new profiles may not be applied.${note}`, tone: 'warn' };
    case 'untrusted':
      return { title: 'The thermal helper\'s state is not trusted', text: `Its state file has the wrong owner or permissions, so Moon-Pie ignores it. Nothing is applied until that is fixed.${note}`, tone: 'danger' };
    case 'disabled':
      return { title: 'Thermal control is off', text: 'Moon-Pie does not send profiles to the helper. Turn on "enabled" below to use profiles and quiet hours.', tone: 'info' };
    default:
      return { title: 'The thermal helper reported an error', text: `Profiles are saved, but they may not be applied.${note}`, tone: 'danger' };
  }
}

/** "Reboot now" is offered only when both the setting and the helper allow it and a change is pending. */
export const canOfferReboot = (s: Pick<ThermalStatus, 'bios'>): boolean => s.bios.allow_reboot && s.bios.helper_allows_reboot && s.bios.pending != null;

/** Every GPU at or over its target right now. */
export const hotGpus = (s: Pick<ThermalStatus, 'gpus' | 'profile'>): ThermalHelperGpu[] => s.gpus.filter((g) => g.temp_c != null && g.temp_c > s.profile.values.target_c);
