/** Pure helpers of the Incidents page and the live alerts: words, tones, durations, the notification body and browser alerts. */
import type { WatchdogCheck, WatchdogEvent, WatchdogIncident, WatchdogMute, WatchdogSeverity } from '@moonpie/shared';

export type IncidentLike = Pick<WatchdogIncident, 'rule' | 'alert_id' | 'opened_at' | 'resolved_at' | 'state'>;
export type BadgeTone = 'danger' | 'warn' | 'info' | 'ok' | 'neutral';

export const SEVERITY_WORDS: Record<WatchdogSeverity, string> = { critical: 'Critical', warning: 'Warning', info: 'Info' };
export const CHECK_STATE_WORDS: Record<WatchdogCheck['state'], string> = { ok: 'OK', pending: 'Watching', firing: 'Firing', muted: 'Muted', off: 'Off' };

export function severityTone(s: WatchdogSeverity): BadgeTone {
  return s === 'critical' ? 'danger' : s === 'warning' ? 'warn' : 'info';
}

/** The colour of a check's badge: its severity while it fires, amber while it debounces, green when fine. */
export function checkTone(c: Pick<WatchdogCheck, 'state' | 'severity'>): BadgeTone {
  if (c.state === 'firing') return severityTone(c.severity);
  if (c.state === 'pending') return 'warn';
  if (c.state === 'ok') return 'ok';
  return 'neutral';
}

/** What the alert is about beyond its rule: `public_down:strata.example.com` → `strata.example.com`. */
export function instanceOf(i: Pick<WatchdogIncident, 'rule' | 'alert_id'>): string | null {
  return i.alert_id.length > i.rule.length + 1 && i.alert_id.startsWith(`${i.rule}:`) ? i.alert_id.slice(i.rule.length + 1) : null;
}

/** A span of seconds in plain words: 45 s, 21 min, 3 h 5 min, 2 d 4 h. */
export function spanText(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`;
}

/** 19:57 (epoch seconds, local time). */
export function clockText(epochS: number): string {
  const d = new Date(epochS * 1000);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** "since 19:57, 21 min" while open; "lasted 21 min" once resolved. `now` in epoch seconds. */
export function timeText(i: IncidentLike, now: number): string {
  if (i.state === 'resolved' && i.resolved_at !== null) return `lasted ${spanText(i.resolved_at - i.opened_at)}`;
  return `since ${clockText(i.opened_at)}, ${spanText(now - i.opened_at)}`;
}

/** The four parts of a notification body (`What:`, `Since:`, `Likely cause:`, `What to do:`); missing ones are null. */
export function parseBody(body: string): { what: string | null; since: string | null; cause: string | null; action: string | null } {
  const out = { what: null as string | null, since: null as string | null, cause: null as string | null, action: null as string | null };
  for (const line of body.split('\n')) {
    const m = /^(What|Since|Likely cause|What to do|Resolved):\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    const key = m[1] === 'What' || m[1] === 'Resolved' ? 'what' : m[1] === 'Since' ? 'since' : m[1] === 'Likely cause' ? 'cause' : 'action';
    out[key] ??= m[2] ?? '';
  }
  return out;
}

/** The mute choices of a check: an hour, a day, or until unmuted. */
export const MUTE_CHOICES: readonly { minutes: number | null; label: string }[] = [
  { minutes: 60, label: '1 h' },
  { minutes: 24 * 60, label: '24 h' },
  { minutes: null, label: 'Until unmuted' },
];

/** The mute that covers a check (its rule, or one of its instances), if any. */
export function muteFor(rule: string, mutes: readonly WatchdogMute[]): WatchdogMute | null {
  return mutes.find((m) => m.id === rule) ?? mutes.find((m) => m.id.startsWith(`${rule}:`)) ?? null;
}

export function muteUntilText(m: Pick<WatchdogMute, 'until'>, now: number): string {
  return m.until === null ? 'until unmuted' : `for ${spanText(m.until - now)} more`;
}

/** Bytes per second as MB/s: 2.3 MB/s, 19.7 MB/s, 0 MB/s. */
export function mbps(bps: number | null | undefined): string {
  if (bps === null || bps === undefined || !Number.isFinite(bps)) return '–';
  const v = bps / 1e6;
  return `${v >= 10 ? Math.round(v) : Number(v.toFixed(1))} MB/s`;
}

/** What the app shell does with a live notification: a warning toast, a quiet "resolved" one, a test, or nothing. */
export function alertKind(e: Pick<WatchdogEvent, 'event' | 'severity'>): 'alert' | 'resolved' | 'test' | null {
  if ((e.event === 'firing' || e.event === 'reminder') && (e.severity === 'warning' || e.severity === 'critical')) return 'alert';
  if (e.event === 'resolved') return 'resolved';
  if (e.event === 'test') return 'test';
  return null;
}

/** The in-app path of a notification's incident (`/incidents?id=inc_…`); only same-app paths are followed. */
export function incidentLink(e: Pick<WatchdogEvent, 'link' | 'incident'>): string {
  if (typeof e.link === 'string' && e.link.startsWith('/') && !e.link.startsWith('//')) return e.link;
  return e.incident ? `/incidents?id=${encodeURIComponent(e.incident.id)}` : '/incidents';
}

/* ---------------- browser notifications (per device) ---------------- */

export const BROWSER_ALERTS_KEY = 'moonpie.watchdog.browserAlerts';

export function readBrowserAlerts(): boolean {
  try {
    return globalThis.localStorage?.getItem(BROWSER_ALERTS_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeBrowserAlerts(on: boolean): void {
  try {
    if (on) globalThis.localStorage?.setItem(BROWSER_ALERTS_KEY, '1');
    else globalThis.localStorage?.removeItem(BROWSER_ALERTS_KEY);
  } catch {
    /* storage blocked: the switch just does not stick */
  }
}

/** Inside the Moon-Pie desktop app, which shows native notifications itself (its preload exposes `window.moonpie`). */
export function isDesktopApp(): boolean {
  const w = globalThis as { moonpie?: { invoke?: unknown } };
  return typeof w.moonpie === 'object' && w.moonpie !== null && typeof w.moonpie.invoke === 'function';
}

/** `default`, `granted`, `denied`, or `unsupported` (no Notification API, or the desktop app). */
export function browserAlertPermission(): NotificationPermission | 'unsupported' {
  if (isDesktopApp() || typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission;
}
