import type { AlertSeverity, MonitorAlert, MonitorAlertRule, MonitorSnapshot } from '@moonpie/shared';
import type { MonitorConfig } from './config.js';
import { loopWatchdog } from '../util/loop-watchdog.js';
import { SECURITY_RULES } from './security-events.js';

/** One thing a rule found wrong right now. `instance` separates several findings of one rule (a GPU, a mount). */
export interface Finding {
  instance?: string;
  message: string;
  value?: number | null;
}

export interface RuleContext {
  snapshot: Omit<MonitorSnapshot, 'alerts'>;
  threshold: number;
  now: number;
  /** Scratch space that belongs to this rule in this engine, kept between evaluations. */
  memory: Map<string, unknown>;
}

export interface AlertRule {
  id: string;
  /** `security` (SEC-F09): off unless `monitor.alerts.security` is on, or the rule is switched on by its override. */
  group?: 'security';
  severity: AlertSeverity;
  title: string;
  description: string;
  /** Seconds the condition must hold before the alert fires (and stay clear before it resolves). */
  for_s: number;
  threshold: number | null;
  unit: string | null;
  evaluate(ctx: RuleContext): Finding[];
}

/** Is a rule on: alerts on, not switched off by its override, and a security rule only when security alerts are on. */
export function ruleEnabled(rule: Pick<AlertRule, 'id' | 'group'>, config: MonitorConfig['alerts']): boolean {
  const override = config.rules[rule.id];
  if (!config.enabled || override?.enabled === false) return false;
  if (rule.group === 'security') return config.security === true || override?.enabled === true;
  return true;
}

const pct = (part: number, whole: number): number => (whole > 0 ? (part / whole) * 100 : 0);

export const DEFAULT_RULES: AlertRule[] = [
  {
    id: 'gpu_temp_high',
    severity: 'warning',
    title: 'GPU temperature near the slowdown threshold',
    description: 'A GPU is within the threshold (°C) of the temperature at which the driver slows it down (87 °C is assumed when the driver reports none).',
    for_s: 30,
    threshold: 5,
    unit: '°C below slowdown',
    evaluate: ({ snapshot, threshold }) =>
      snapshot.gpus
        .filter((gpu) => gpu.temp_c !== null && gpu.temp_c >= (gpu.temp_slowdown_c ?? 87) - threshold)
        .map((gpu) => ({ instance: String(gpu.index), value: gpu.temp_c, message: `GPU ${gpu.index} is at ${gpu.temp_c} °C; it slows down at ${gpu.temp_slowdown_c ?? 87} °C` })),
  },
  {
    id: 'gpu_throttled',
    severity: 'critical',
    title: 'GPU is being slowed down',
    description: 'The driver reports a thermal or hardware slowdown (not the ordinary power cap).',
    for_s: 10,
    threshold: null,
    unit: null,
    evaluate: ({ snapshot }) =>
      snapshot.gpus.filter((gpu) => gpu.throttled).map((gpu) => ({ instance: String(gpu.index), value: gpu.temp_c, message: `GPU ${gpu.index} is throttled: ${gpu.throttle_reasons.join(', ')}` })),
  },
  {
    id: 'gpu_vram_foreign',
    severity: 'warning',
    title: 'GPU memory nearly full with a foreign process on it',
    description: 'VRAM use is above the threshold (%) and a process that Moon-Pie did not start holds at least 256 MiB of it.',
    for_s: 60,
    threshold: 95,
    unit: '%',
    evaluate: ({ snapshot, threshold }) =>
      snapshot.gpus
        .filter((gpu) => gpu.vram_used_mb !== null && gpu.vram_total_mb !== null && pct(gpu.vram_used_mb, gpu.vram_total_mb) >= threshold && gpu.foreign_vram_mb >= 256)
        .map((gpu) => ({ instance: String(gpu.index), value: Math.round(pct(gpu.vram_used_mb as number, gpu.vram_total_mb as number)), message: `GPU ${gpu.index} is ${Math.round(pct(gpu.vram_used_mb as number, gpu.vram_total_mb as number))} % full; ${gpu.foreign_vram_mb} MiB belongs to processes outside Moon-Pie` })),
  },
  {
    id: 'gpu_ecc_errors',
    severity: 'critical',
    title: 'GPU memory errors',
    description: 'A GPU reports uncorrected ECC errors since the driver loaded.',
    for_s: 0,
    threshold: 0,
    unit: 'errors',
    evaluate: ({ snapshot, threshold }) =>
      snapshot.gpus.filter((gpu) => (gpu.ecc_uncorrected ?? 0) > threshold).map((gpu) => ({ instance: String(gpu.index), value: gpu.ecc_uncorrected, message: `GPU ${gpu.index} has ${gpu.ecc_uncorrected} uncorrected ECC errors` })),
  },
  {
    id: 'disk_low',
    severity: 'warning',
    title: 'Disk space low',
    description: 'A watched mount has less free space than the threshold (%).',
    for_s: 60,
    threshold: 10,
    unit: '% free',
    evaluate: ({ snapshot, threshold }) =>
      snapshot.host.disks
        .filter((disk) => 100 - disk.used_pct < threshold)
        .map((disk) => ({ instance: disk.mount, value: Math.round((100 - disk.used_pct) * 10) / 10, message: `${disk.mount} has ${disk.free_gb} GB free (${(100 - disk.used_pct).toFixed(1)} %); it holds ${disk.holds.join(', ')}` })),
  },
  {
    id: 'ram_low',
    severity: 'warning',
    title: 'RAM nearly exhausted',
    description: 'Available RAM is below the threshold (% of total). With little or no swap the next step is the OOM killer.',
    for_s: 30,
    threshold: 5,
    unit: '% available',
    evaluate: ({ snapshot, threshold }) => {
      const { available_mb: available, total_mb: total } = snapshot.host.ram;
      if (available === null || total === null || pct(available, total) >= threshold) return [];
      return [{ value: Math.round(pct(available, total) * 10) / 10, message: `${available} MiB of ${total} MiB RAM is available (${pct(available, total).toFixed(1)} %)` }];
    },
  },
  {
    id: 'swap_full',
    severity: 'warning',
    title: 'Swap is full',
    description: 'Swap use is above the threshold (%). Swap areas under 1 GiB are ignored: they are always full and say nothing.',
    for_s: 120,
    threshold: 95,
    unit: '%',
    evaluate: ({ snapshot, threshold }) => {
      const { swap_used_mb: used, swap_total_mb: total } = snapshot.host.ram;
      if (used === null || total === null || total < 1024 || pct(used, total) < threshold) return [];
      return [{ value: Math.round(pct(used, total)), message: `${used} MiB of ${total} MiB swap is in use` }];
    },
  },
  {
    id: 'service_crash_loop',
    severity: 'critical',
    title: 'A service keeps crashing',
    description: 'A supervised child restarted at least the threshold number of times within 10 minutes, or has given up.',
    for_s: 0,
    threshold: 3,
    unit: 'restarts in 10 min',
    evaluate(ctx) {
      // Restart counts seen per service, to tell a crash loop from one restart long ago.
      const history = ctx.memory as Map<string, { time: number; restarts: number }[]>;
      const findings: Finding[] = [];
      const seen = new Set<string>();
      for (const service of ctx.snapshot.services) {
        seen.add(service.id);
        const points = (history.get(service.id) ?? []).filter((point) => ctx.now - point.time <= 600);
        points.push({ time: ctx.now, restarts: service.restarts });
        history.set(service.id, points);
        const recent = service.restarts - (points[0] as { restarts: number }).restarts;
        if (service.state === 'failed') findings.push({ instance: service.id, value: service.restarts, message: `${service.id} has failed and is no longer being restarted` });
        else if (recent >= ctx.threshold) findings.push({ instance: service.id, value: recent, message: `${service.id} restarted ${recent} times in the last 10 minutes` });
      }
      for (const id of history.keys()) if (!seen.has(id)) history.delete(id);
      return findings;
    },
  },
  {
    id: 'queue_wait_high',
    severity: 'warning',
    title: 'Requests are waiting a long time',
    description: 'The oldest request in a model\'s queue has waited longer than the threshold (seconds).',
    for_s: 30,
    threshold: 120,
    unit: 's',
    evaluate: ({ snapshot, threshold }) =>
      snapshot.queues
        .filter((queue) => queue.waiting > 0 && queue.oldest_wait_s > threshold)
        .map((queue) => ({ instance: queue.model, value: Math.round(queue.oldest_wait_s), message: `${queue.waiting} request(s) wait for ${queue.model}; the oldest for ${Math.round(queue.oldest_wait_s)} s` })),
  },
  {
    id: 'tunnel_down',
    severity: 'critical',
    title: 'Tunnel is down',
    description: 'The tunnel is enabled but cloudflared is not running or has no edge connection.',
    for_s: 60,
    threshold: null,
    unit: null,
    evaluate: ({ snapshot }) => {
      const { tunnel } = snapshot;
      if (!tunnel.enabled) return [];
      if (!tunnel.running) return [{ message: 'cloudflared is not running' }];
      if (tunnel.connections === 0) return [{ value: 0, message: 'cloudflared has no connection to the edge' }];
      const dead = tunnel.hostnames.filter((entry) => entry.reachable === false);
      return dead.length ? [{ value: dead.length, message: `not reachable from outside: ${dead.map((entry) => entry.hostname).join(', ')}` }] : [];
    },
  },
  {
    id: 'schedule_failing',
    severity: 'warning',
    title: 'A scheduled task keeps failing',
    description: 'A schedule\'s runs failed (or timed out) at least the threshold number of times in a row, retries included.',
    for_s: 0,
    threshold: 3,
    unit: 'failures in a row',
    evaluate: ({ snapshot, threshold }) =>
      (snapshot.fleet.schedules?.failing ?? [])
        .filter((schedule) => schedule.failure_streak >= threshold)
        .map((schedule) => ({
          instance: schedule.id,
          value: schedule.failure_streak,
          message: `"${schedule.name}" failed ${schedule.failure_streak} times in a row${schedule.last_error ? `; last: ${schedule.last_error.slice(0, 200)}` : ''}`,
        })),
  },
  {
    id: 'auth_failures',
    severity: 'warning',
    title: 'Repeated authentication failures',
    description: 'Failed sign-ins plus rejected keys and sessions in the last 5 minutes reached the threshold.',
    for_s: 0,
    threshold: 20,
    unit: 'failures in 5 min',
    evaluate: ({ snapshot, threshold }) => {
      const failures = snapshot.auth.failed_logins_5m + snapshot.auth.rejected_credentials_5m;
      return failures >= threshold ? [{ value: failures, message: `${failures} authentication failures in the last 5 minutes (${snapshot.auth.failed_logins_5m} sign-ins, ${snapshot.auth.rejected_credentials_5m} keys or sessions)` }] : [];
    },
  },
  {
    id: 'owner_no_recovery_email',
    severity: 'warning',
    title: 'An owner has no recovery email',
    description: 'An owner account has no verified recovery email (settings.auth.require_owner_email is on), so a forgotten password can only be reset on the machine with moonpie-server reset-password. Add one under Settings → Account; set up outgoing mail under Settings → Mail first if it is missing.',
    for_s: 0,
    threshold: null,
    unit: null,
    evaluate: ({ snapshot }) => {
      const count = snapshot.auth.owners_without_recovery_email ?? 0;
      return count > 0 ? [{ value: count, message: `${count === 1 ? 'an owner has' : `${count} owners have`} no verified recovery email: account recovery then needs a shell on the server` }] : [];
    },
  },
  {
    id: 'owner_no_totp',
    severity: 'warning',
    title: 'An owner without two-factor sign-in is reachable from the internet',
    description: 'A listener with the full profile is published (settings.network.public_urls) and an owner account has no two-factor sign-in, so one password stands between the internet and the admin API. Turn it on under Settings → Account (and consider settings.auth.require_totp: owners), or map the public hostname to a narrower listener.',
    for_s: 0,
    threshold: null,
    unit: null,
    evaluate: ({ snapshot }) => {
      const count = snapshot.auth.owners_without_totp ?? 0;
      return count > 0 ? [{ value: count, message: `${count === 1 ? 'an owner has' : `${count} owners have`} no two-factor sign-in while the full listener is public` }] : [];
    },
  },
  {
    id: 'recovery_flood',
    severity: 'warning',
    title: 'Someone keeps asking for recovery codes',
    description: 'An account reached the daily ceiling of recovery codes (6 in 24 hours, without a password change since). Nothing more is sent to it until the day is over. Repeated requests are a guessing attempt; the audit log (auth.recover_requested) shows the addresses.',
    for_s: 0,
    threshold: null,
    unit: null,
    evaluate: ({ snapshot }) =>
      (snapshot.auth.recovery_floods ?? []).map((account) => ({ instance: account, message: `account ${account} reached the daily ceiling of recovery codes: someone keeps asking for them` })),
  },
  {
    id: 'sensor_stale',
    severity: 'warning',
    title: 'A sensor stopped reporting',
    description: 'A collector has no fresh data (nvidia-smi died, the sensors file went stale, /proc unreadable).',
    for_s: 60,
    threshold: null,
    unit: null,
    evaluate: ({ snapshot }) => snapshot.health.filter((entry) => !entry.ok).map((entry) => ({ instance: entry.collector, message: `${entry.collector}: ${entry.note ?? 'no data'}` })),
  },
  {
    id: 'event_loop_stalled',
    severity: 'critical',
    title: 'The server stopped answering for a while',
    description: 'The server\'s event loop was blocked for longer than the threshold (ms) in the last 10 minutes: every request, sign-in and stream waited. The server log names each stall ("the event loop was blocked").',
    for_s: 0,
    threshold: 2000,
    unit: 'ms',
    evaluate: ({ threshold, now }) => {
      const stall = loopWatchdog.recentStall(threshold, 600_000, now * 1000);
      return stall ? [{ value: stall.ms, message: `the server was blocked for ${(stall.ms / 1000).toFixed(1)} s at ${new Date(stall.at).toISOString()}` }] : [];
    },
  },
  ...SECURITY_RULES,
];

interface Tracked {
  alert: MonitorAlert;
  /** When the condition was first seen (before firing) or last seen (while firing). */
  pendingSince: number;
  lastSeen: number;
  firing: boolean;
}

export type AlertListener = (alert: MonitorAlert) => void;

/**
 * Evaluates the rules against each snapshot. An alert fires once its condition has held for the rule's `for_s`, and
 * resolves once the condition has been absent for the same time (at least 10 s), so a value hovering at a threshold
 * does not flap.
 */
export class AlertEngine {
  private readonly tracked = new Map<string, Tracked>();
  private history: MonitorAlert[] = [];
  private readonly listeners = new Set<AlertListener>();
  private readonly memory = new Map<string, Map<string, unknown>>();

  private readonly ruleSource: () => AlertRule[];

  /** `rules` may be a function: rules other modules register later (`MonitorHooks.registerAlertRule`) are then seen. */
  constructor(rules: AlertRule[] | (() => AlertRule[]) = DEFAULT_RULES, history: MonitorAlert[] = []) {
    this.ruleSource = typeof rules === 'function' ? rules : () => rules;
    this.history = history.slice(0, 500);
    // An alert that was firing when the server stopped is restored as firing; the next evaluation settles it.
    for (const alert of [...this.history].reverse()) {
      if (alert.state === 'firing') this.tracked.set(alert.id, { alert: { ...alert }, pendingSince: alert.fired_at, lastSeen: alert.fired_at, firing: true });
      else this.tracked.delete(alert.id);
    }
  }

  private get rules(): AlertRule[] {
    return this.ruleSource();
  }

  onTransition(listener: AlertListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  describe(config: MonitorConfig['alerts']): MonitorAlertRule[] {
    return this.rules.map((rule) => {
      const override = config.rules[rule.id];
      return {
        id: rule.id,
        severity: rule.severity,
        title: rule.title,
        description: rule.description,
        enabled: ruleEnabled(rule, config),
        for_s: override?.for_s ?? rule.for_s,
        threshold: rule.threshold === null ? null : override?.threshold ?? rule.threshold,
        unit: rule.unit,
      };
    });
  }

  evaluate(snapshot: Omit<MonitorSnapshot, 'alerts'>, config: MonitorConfig['alerts'], now: number): MonitorAlert[] {
    const present = new Set<string>();
    for (const rule of this.rules) {
      const override = config.rules[rule.id];
      if (!ruleEnabled(rule, config)) continue;
      const threshold = override?.threshold ?? rule.threshold ?? 0;
      const forS = override?.for_s ?? rule.for_s;
      let findings: Finding[];
      try {
        let memory = this.memory.get(rule.id);
        if (!memory) {
          memory = new Map();
          this.memory.set(rule.id, memory);
        }
        findings = rule.evaluate({ snapshot, threshold, now, memory });
      } catch {
        findings = [];
      }
      for (const finding of findings) {
        const id = finding.instance ? `${rule.id}:${finding.instance}` : rule.id;
        present.add(id);
        let entry = this.tracked.get(id);
        if (!entry) {
          entry = {
            alert: { id, rule: rule.id, severity: rule.severity, state: 'firing', title: rule.title, message: finding.message, value: finding.value ?? null, threshold: rule.threshold === null ? null : threshold, fired_at: now, resolved_at: null },
            pendingSince: now,
            lastSeen: now,
            firing: false,
          };
          this.tracked.set(id, entry);
        }
        entry.lastSeen = now;
        entry.alert.message = finding.message;
        entry.alert.value = finding.value ?? null;
        if (!entry.firing && now - entry.pendingSince >= forS) {
          entry.firing = true;
          entry.alert.fired_at = now;
          this.transition({ ...entry.alert });
        }
      }
    }
    for (const [id, entry] of this.tracked) {
      if (present.has(id)) continue;
      const rule = this.rules.find((candidate) => candidate.id === entry.alert.rule);
      const clearS = Math.max(10, config.rules[entry.alert.rule]?.for_s ?? rule?.for_s ?? 0);
      if (!entry.firing) this.tracked.delete(id);
      else if (now - entry.lastSeen >= clearS || !rule || !ruleEnabled(rule, config)) {
        this.tracked.delete(id);
        this.transition({ ...entry.alert, state: 'resolved', resolved_at: now });
      }
    }
    return this.current(now);
  }

  private transition(alert: MonitorAlert): void {
    this.history.unshift(alert);
    if (this.history.length > 500) this.history.length = 500;
    for (const listener of this.listeners) {
      try {
        listener(alert);
      } catch {
        // a listener's failure is its own
      }
    }
  }

  firing(): MonitorAlert[] {
    const order: Record<AlertSeverity, number> = { critical: 0, warning: 1, info: 2 };
    return [...this.tracked.values()].filter((entry) => entry.firing).map((entry) => ({ ...entry.alert })).sort((a, b) => order[a.severity] - order[b.severity] || a.fired_at - b.fired_at);
  }

  /** Firing alerts, then those resolved within the last hour (newest first). */
  current(now: number): MonitorAlert[] {
    const firingIds = new Set(this.firing().map((alert) => alert.id));
    const resolved: MonitorAlert[] = [];
    const seen = new Set<string>();
    for (const alert of this.history) {
      if (alert.state !== 'resolved' || firingIds.has(alert.id) || seen.has(alert.id)) continue;
      if (alert.resolved_at !== null && now - alert.resolved_at <= 3600) {
        resolved.push(alert);
        seen.add(alert.id);
      }
    }
    return [...this.firing(), ...resolved];
  }

  /** Alerts whose condition is present but has not held for `for_s` yet (debouncing). */
  pending(): MonitorAlert[] {
    return [...this.tracked.values()].filter((entry) => !entry.firing).map((entry) => ({ ...entry.alert }));
  }

  allHistory(): MonitorAlert[] {
    return this.history;
  }
}
