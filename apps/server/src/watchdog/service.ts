import type { MonitorAlert, MonitorSnapshot, WatchdogCheck, WatchdogConfig, WatchdogExcerpt, WatchdogIncident, WatchdogSeverity, WatchdogStatus } from '@moonpie/shared';
import type { AppContext } from '../context.js';
import { recentLog, type RecentLogLine } from '../logging.js';
import type { AlertEngine, AlertRule } from '../monitor/alerts.js';
import type { MonitorConfig } from '../monitor/config.js';
import { errorMessage } from '../util/misc.js';
import { scrubLine } from './cloudflared.js';
import { Notifier, type NotifierDeps } from './notify.js';
import { WatchdogProbes, type ProbeDeps } from './probes.js';
import { eventStreams, PushTopic } from './push.js';
import { advise, watchdogRules } from './rules.js';
import { IncidentStore } from './store.js';

const LEVEL_NAME: Record<number, string> = { 10: 'TRACE', 20: 'DEBUG', 30: 'INFO', 40: 'WARN', 50: 'ERROR', 60: 'FATAL' };
const REQUEST_ID = /\breq_[A-Za-z0-9]{20}\b/g;
/** Rules whose excerpts include the cloudflared log. */
const TUNNEL_RULES = new Set(['public_unreachable', 'tunnel_down', 'tunnel_degraded', 'network_saturated']);
/** Rules whose excerpts include a model's or service's own log. */
const MODEL_RULES = new Set(['model_unhealthy', 'service_crash_loop', 'service_unhealthy']);

export function formatLogLine(line: RecentLogLine): string {
  const fields = Object.entries(line.fields).map(([key, value]) => `${key}=${typeof value === 'string' && /\s/.test(value) ? JSON.stringify(value) : value}`).join(' ');
  return scrubLine(`${new Date(line.time * 1000).toISOString().slice(0, 19)}Z ${LEVEL_NAME[line.level] ?? line.level} ${line.msg}${fields ? ` ${fields}` : ''}`);
}

export interface WatchdogServiceOptions {
  ctx: AppContext;
  config: () => WatchdogConfig;
  /** The monitor's alert engine, its settings and current snapshot; null while the monitor is not running. */
  monitor: () => { engine: AlertEngine; alertsConfig: () => MonitorConfig['alerts']; tick: () => Promise<void>; snapshot: () => MonitorSnapshot | null } | null;
  /** The push topic's name (secrets/watchdog-push-topic), or null before one was made. */
  topic: () => string | null;
  probes?: ProbeDeps;
  notifier?: Pick<NotifierDeps, 'fetch'>;
  now?: () => number;
}

/**
 * The watchdog: probes on a timer, rules the monitor's alert engine evaluates (so debounce and resolution work the
 * same as for every other alert), an incident per firing alert with its likely cause, what to do and log excerpts,
 * and notifications through `Notifier`.
 */
export class WatchdogService {
  readonly probes: WatchdogProbes;
  readonly store: IncidentStore;
  readonly notifier: Notifier;
  readonly events = eventStreams();
  readonly push: PushTopic;
  readonly rules: AlertRule[];
  readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  private lastPrune = 0;
  private readonly pending = new Set<Promise<unknown>>();

  constructor(private readonly options: WatchdogServiceOptions) {
    const { ctx } = options;
    this.now = options.now ?? options.probes?.now ?? (() => Date.now() / 1000);
    this.store = new IncidentStore(ctx.db);
    this.probes = new WatchdogProbes(ctx, options.config, () => options.monitor()?.snapshot() ?? null, { now: this.now, ...options.probes });
    this.push = new PushTopic(options.topic);
    this.notifier = new Notifier({ ctx, store: this.store, config: options.config, now: this.now, events: this.events, push: this.push, ...options.notifier });
    this.rules = watchdogRules(this.probes, options.config);
  }

  start(): void {
    const loop = (): void => {
      const interval = Math.max(10, this.options.config().interval_s) * 1000;
      this.timer = setTimeout(() => {
        void this.round().finally(() => {
          if (this.timer) loop();
        });
      }, interval);
      this.timer.unref();
    };
    // The first round soon after start, so the status page has numbers.
    this.timer = setTimeout(() => void this.round().finally(loop), 3000);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await Promise.race([Promise.allSettled([...this.pending]), new Promise((resolve) => setTimeout(resolve, 5000).unref())]);
    await this.notifier.settle();
    this.events.close();
    this.push.close();
  }

  /** One probe round, then reminders, quiet-hour summaries and the digest. */
  async round(): Promise<void> {
    if (!this.options.config().enabled) return;
    await this.probes.run();
    try {
      await this.notifier.housekeeping();
    } catch (error) {
      this.options.ctx.log.warn({ error: errorMessage(error) }, 'watchdog housekeeping failed');
    }
    const now = this.now();
    if (now - this.lastPrune > 86400) {
      this.lastPrune = now;
      try {
        this.store.prune(now);
      } catch {
        // next time
      }
    }
  }

  /** `POST /api/watchdog/run`: probe now and have the monitor evaluate its rules right away. */
  async runNow(): Promise<WatchdogStatus> {
    await this.probes.run();
    await this.options.monitor()?.tick();
    return this.status();
  }

  private track<T>(promise: Promise<T>): void {
    this.pending.add(promise);
    void promise.finally(() => this.pending.delete(promise));
  }

  /** Wait for incident notifications in flight (tests). */
  async settle(): Promise<void> {
    await Promise.allSettled([...this.pending]);
    await this.notifier.settle();
  }

  severityOf(alert: Pick<MonitorAlert, 'rule' | 'severity'>): WatchdogSeverity {
    return this.options.config().notify.severity[alert.rule] ?? alert.severity;
  }

  /** An alert changed state: open or update its incident, or resolve it; then notify. */
  onAlert(alert: MonitorAlert): void {
    if (!this.options.config().enabled) return;
    try {
      const now = this.now();
      const snapshot = this.probes.seen ?? this.options.monitor()?.snapshot() ?? null;
      if (alert.state === 'firing') {
        const existing = this.store.openFor(alert.id);
        if (existing) {
          this.store.update(existing.id, { message: alert.message });
          return;
        }
        const advice = advise(alert, this.probes, snapshot, now);
        const incident = this.store.open({
          alert_id: alert.id,
          rule: alert.rule,
          severity: this.severityOf(alert),
          title: alert.title,
          message: alert.message,
          cause: advice.cause,
          action: advice.action,
          opened_at: alert.fired_at || now,
          details: { value: alert.value, threshold: alert.threshold, ...advice.details },
        });
        const excerpts = this.excerpts(incident, now);
        this.store.setExcerpts(incident.id, excerpts);
        this.store.update(incident.id, { request_ids: requestIds(excerpts) });
        this.track(this.notifier.notify(this.store.get(incident.id) as WatchdogIncident, 'firing'));
      } else {
        const incident = this.store.openFor(alert.id);
        if (!incident) return;
        this.store.resolve(incident.id, alert.resolved_at ?? now);
        // What the log said around the recovery (cloudflared re-registering its connections, a model loading).
        if (TUNNEL_RULES.has(alert.rule)) this.store.setExcerpts(incident.id, [{ source: 'cloudflared.log (recovery)', lines: this.cloudflaredExcerpt(Math.max(incident.opened_at, now - 300), now, 15) }]);
        this.track(this.notifier.notify(this.store.get(incident.id) as WatchdogIncident, 'resolved'));
      }
    } catch (error) {
      this.options.ctx.log.warn({ error: errorMessage(error), alert: alert.id }, 'watchdog could not record an incident');
    }
  }

  private cloudflaredExcerpt(from: number, to: number, count: number): string[] {
    const lines = this.probes.cloudflaredLines.filter((line) => line.time >= from && line.time <= to + 1);
    // Errors and warnings first; the connection lines (Registered / Retrying) say when it came back.
    const relevant = lines.filter((line) => line.level === 'ERR' || line.level === 'WRN' || /Registered tunnel connection|Retrying|Unregistered/i.test(line.text));
    return (relevant.length ? relevant : lines).slice(-count).map((line) => scrubLine(line.text));
  }

  /** Log lines that go with an incident: the server's own, plus cloudflared's, the model's, jobs', the kernel's. */
  excerpts(incident: WatchdogIncident, now: number): WatchdogExcerpt[] {
    const limit = this.options.config().excerpt_lines;
    if (limit === 0) return [];
    const instance = incident.alert_id.length > incident.rule.length ? incident.alert_id.slice(incident.rule.length + 1) : null;
    const out: WatchdogExcerpt[] = [];
    const from = incident.opened_at - 900;
    const server = recentLog().lines.filter((line) => line.time >= from && line.time <= now + 1);
    const related = instance ? server.filter((line) => `${line.msg} ${Object.values(line.fields).join(' ')}`.includes(instance)) : [];
    const pick = related.length ? related : server;
    if (pick.length) out.push({ source: 'server.log', lines: pick.slice(-limit).map(formatLogLine) });
    if (TUNNEL_RULES.has(incident.rule)) {
      const lines = this.cloudflaredExcerpt(from, now, limit);
      if (lines.length) out.push({ source: 'cloudflared.log', lines });
    }
    if (incident.rule === 'network_saturated' || TUNNEL_RULES.has(incident.rule)) {
      const network = this.probes.network;
      const top = network?.top.length ? network.top : this.probes.lastSaturation?.top ?? [];
      if (network || top.length) {
        out.push({
          source: 'network',
          lines: [
            `${network?.interface ?? '?'}: receiving ${network?.rx_bps !== null && network?.rx_bps !== undefined ? (network.rx_bps / 1e6).toFixed(1) : '?'} MB/s (${network?.rx_pct ?? '?'} % of ${(network?.line_down_bps ?? 0) / 1e6} MB/s), sending ${network?.tx_bps !== null && network?.tx_bps !== undefined ? (network.tx_bps / 1e6).toFixed(1) : '?'} MB/s`,
            ...top.map((owner) => `pid ${owner.pid} ${owner.name}: ${owner.connections} internet connections${owner.moonpie ? ' (Moon-Pie)' : ''}`),
          ],
        });
      }
    }
    if (MODEL_RULES.has(incident.rule) && instance) {
      const model = incident.rule === 'model_unhealthy' ? instance : instance.startsWith('llm-') ? instance.slice(4).replace(/-gpu[\d-]+$/, '') : instance.replace(/^worker-/, '').replace(/-(gpu[\d-]+|cpu)$/, '');
      const known = this.probes.modelCauses.get(model);
      const file = known?.log_file ?? this.probes.logFileOf(model);
      const tail = known?.tail ?? [];
      if (tail.length && file) out.push({ source: file.split('/').pop() as string, lines: tail.slice(-limit) });
    }
    if (incident.rule === 'job_failures' && instance) {
      const streak = this.probes.jobStreaks.find((entry) => entry.model === instance);
      if (streak?.last_error) out.push({ source: 'jobs', lines: [`${streak.streak} ${streak.kind} jobs of ${streak.model} failed in a row; last error: ${streak.last_error}`] });
    }
    if (incident.rule === 'gpu_xid') out.push({ source: 'journal', lines: this.probes.xid.map((event) => `${new Date(event.at * 1000).toISOString().slice(0, 19)}Z ${event.line}`).slice(-limit) });
    return out;
  }

  status(): WatchdogStatus {
    const cfg = this.options.config();
    const monitor = this.options.monitor();
    const now = this.now();
    const checks: WatchdogCheck[] = [];
    if (monitor) {
      const firing = new Map(monitor.engine.firing().map((alert) => [alert.rule, alert]));
      const pending = new Map(monitor.engine.pending().map((alert) => [alert.rule, alert]));
      for (const rule of monitor.engine.describe(monitor.alertsConfig())) {
        const muted = this.notifier.isMuted({ rule: rule.id, alert_id: rule.id });
        const hit = firing.get(rule.id) ?? pending.get(rule.id);
        checks.push({
          rule: rule.id,
          title: rule.title,
          severity: cfg.notify.severity[rule.id] ?? rule.severity,
          state: !rule.enabled ? 'off' : firing.has(rule.id) ? 'firing' : pending.has(rule.id) ? 'pending' : muted ? 'muted' : 'ok',
          message: hit?.message ?? null,
          alert_ids: [...monitor.engine.firing(), ...monitor.engine.pending()].filter((alert) => alert.rule === rule.id).map((alert) => alert.id),
        });
      }
    }
    return {
      enabled: cfg.enabled,
      last_run_at: this.probes.lastRunAt,
      checks,
      open_incidents: this.store.countOpen(),
      quiet_now: this.notifier.quietNow(),
      channels: this.notifier.channels(),
      mutes: this.store.mutes(now),
      probes: {
        public: this.probes.public,
        tunnel: this.probes.tunnel,
        network: this.probes.network,
        db: this.probes.db,
        certs: this.probes.certs,
        xid: this.probes.xid,
      },
    };
  }
}

function requestIds(excerpts: WatchdogExcerpt[]): string[] {
  const ids = new Set<string>();
  for (const excerpt of excerpts) for (const line of excerpt.lines) for (const match of line.matchAll(REQUEST_ID)) ids.add(match[0]);
  return [...ids].slice(0, 20);
}
