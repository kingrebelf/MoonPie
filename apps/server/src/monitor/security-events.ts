/**
 * SEC-F09: alerts for security events. The audit log already records every one of them; this feed watches what is
 * written to it (in this process) and keeps the recent ones in memory, and the alert rules below turn them into
 * Monitor alerts, so they reach the alert webhook, the watchdog's notifications and the Monitor page like any other.
 * Off until `monitor.alerts.security` is true (each rule can also be switched on or off in `monitor.alerts.rules`).
 * A flood of recovery requests already has its own rule, `recovery_flood` (on by default, from the database).
 */
import type { AuditInput } from '../auth/audit.js';
import { principalLabel } from '../auth/principal.js';
import type { AlertRule, Finding } from './alerts.js';

export interface SecurityEvent {
  kind: 'owner_new_address' | 'privileged_key' | 'danger_setting' | 'csrf_failed';
  /** Seconds since the epoch. */
  at: number;
  /** Separates alerts of one rule (an address, a key id); counted events have none. */
  instance?: string;
  message: string;
}

/** Scopes whose grant is worth an alert: everything, and publishing installers people download. */
const PRIVILEGED_SCOPES = ['admin', 'downloads:publish'];
const KEEP = 2000;

export class SecurityEventFeed {
  private events: SecurityEvent[] = [];

  /** Classify one audit entry. Never throws: the audit write must not fail because of an alert. */
  note(input: AuditInput, now = Date.now() / 1000): void {
    try {
      const event = classify(input, now);
      if (!event) return;
      this.events.push(event);
      if (this.events.length > KEEP) this.events = this.events.slice(-KEEP / 2);
    } catch {
      // ignored
    }
  }

  recent(kind: SecurityEvent['kind'], windowS: number, now: number): SecurityEvent[] {
    return this.events.filter((event) => event.kind === kind && now - event.at <= windowS && event.at <= now + 1);
  }

  clear(): void {
    this.events = [];
  }
}

function actorName(input: AuditInput): string {
  if (input.actor === 'system') return 'the command line';
  return input.actor ? principalLabel(input.actor) ?? 'someone' : 'someone';
}

function classify(input: AuditInput, now: number): SecurityEvent | null {
  const detail = input.detail ?? {};
  const ok = input.ok !== false;
  switch (input.action) {
    case 'auth.login': {
      if (!ok || detail.new_address !== true || detail.role !== 'owner') return null;
      return { kind: 'owner_new_address', at: now, instance: input.ip ?? 'unknown', message: `owner ${actorName(input)} signed in from ${input.ip ?? 'an unknown address'}, an address not used before` };
    }
    case 'key.create':
    case 'key.update': {
      const scopes = Array.isArray(detail.scopes) ? detail.scopes.filter((scope): scope is string => typeof scope === 'string') : [];
      const privileged = scopes.filter((scope) => PRIVILEGED_SCOPES.includes(scope));
      if (!ok || privileged.length === 0) return null;
      const verb = input.action === 'key.create' ? 'created' : 'gave';
      return { kind: 'privileged_key', at: now, instance: input.target ?? undefined, message: `${actorName(input)} ${verb} API key ${input.target ?? '?'}${input.action === 'key.update' ? ' the scope' : ' with the scope'} ${privileged.join(' and ')}` };
    }
    case 'settings.update': {
      const danger = Array.isArray(detail.danger) ? detail.danger.filter((path): path is string => typeof path === 'string') : [];
      if (!ok || danger.length === 0) return null;
      return { kind: 'danger_setting', at: now, instance: danger.join(','), message: `${actorName(input)} turned on dangerous setting${danger.length > 1 ? 's' : ''}: ${danger.slice(0, 5).join(', ')}` };
    }
    case 'auth.csrf_failed':
      return { kind: 'csrf_failed', at: now, message: 'request refused for a missing or wrong CSRF token' };
    default:
      return null;
  }
}

/** The process-wide feed (one server per process), fed by `AuditLog.record`. */
export const securityEvents = new SecurityEventFeed();

/** One alert per event, for as long as the event is recent (`window_s`), then it resolves by itself. */
function eventRule(id: string, kind: SecurityEvent['kind'], title: string, description: string, windowS: number): AlertRule {
  return {
    id,
    group: 'security',
    severity: 'warning',
    title,
    description: `${description} The alert stays up for ${Math.round(windowS / 60)} minutes after the event; the audit log (Settings → Audit) has the details.`,
    for_s: 0,
    threshold: null,
    unit: null,
    evaluate: ({ now }) => {
      const findings = new Map<string, Finding>();
      for (const event of securityEvents.recent(kind, windowS, now)) findings.set(event.instance ?? '', { instance: event.instance?.slice(0, 120), message: event.message });
      return [...findings.values()];
    },
  };
}

/** An alert when the number of events in the window reaches the threshold. */
function countRule(id: string, kind: SecurityEvent['kind'], title: string, description: string, windowS: number, threshold: number, what: string): AlertRule {
  return {
    id,
    group: 'security',
    severity: 'warning',
    title,
    description,
    for_s: 0,
    threshold,
    unit: `per ${Math.round(windowS / 60)} min`,
    evaluate: ({ now, threshold: limit }) => {
      const count = securityEvents.recent(kind, windowS, now).length;
      return count >= limit ? [{ value: count, message: `${count} ${what} in the last ${Math.round(windowS / 60)} minutes` }] : [];
    },
  };
}

export const SECURITY_RULES: AlertRule[] = [
  eventRule('security_owner_new_address', 'owner_new_address', 'Owner signed in from a new address', 'An owner account signed in from an address it had not signed in from before (the sign-in throttle keeps the last 8 per user).', 900),
  eventRule('security_privileged_key', 'privileged_key', 'Powerful API key created', 'An API key was created, or changed, with the `admin` or `downloads:publish` scope.', 900),
  eventRule('security_danger_setting', 'danger_setting', 'Dangerous setting turned on', 'A settings change turned on a setting the help marks as dangerous (the same list the settings page asks to confirm).', 900),
  countRule('security_csrf_failures', 'csrf_failed', 'Repeated CSRF failures', 'Requests with a session cookie but without the right CSRF token reached the threshold in 10 minutes: a page on another site may be trying to act with a signed-in browser.', 600, 10, 'requests refused for a missing or wrong CSRF token'),
];
