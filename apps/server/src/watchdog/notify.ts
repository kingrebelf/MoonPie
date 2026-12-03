import { hostname } from 'node:os';
import type { WatchdogChannelStatus, WatchdogConfig, WatchdogEvent, WatchdogIncident, WatchdogNotifyEvent, WatchdogSeverity } from '@moonpie/shared';
import { channelHooks } from '../channels/hooks.js';
import type { AppContext } from '../context.js';
import type { MailContent } from '../mail/message.js';
import { randomId } from '../util/crypto.js';
import { errorMessage } from '../util/misc.js';
import { guardedFetch, type GuardedFetchOptions, type GuardedResponse } from '../util/ssrf.js';
import type { EventStreams, PushTopic } from './push.js';
import type { IncidentStore } from './store.js';

const RANK: Record<WatchdogSeverity, number> = { info: 0, warning: 1, critical: 2 };
export const atLeast = (severity: WatchdogSeverity, floor: WatchdogSeverity): boolean => RANK[severity] >= RANK[floor];

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] as string);

/** `2026-11-29 19:56 UTC`. */
export function when(epoch: number): string {
  return `${new Date(epoch * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

export function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 90) return `${s} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  if (s < 172800) return `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`;
  return `${Math.round(s / 86400)} days`;
}

/** Minutes since midnight, server local time. */
const minutesOf = (clock: string): number => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));

/** Is `epoch` inside quiet hours (which may span midnight)? */
export function inQuietHours(quiet: WatchdogConfig['notify']['quiet_hours'], epoch: number): boolean {
  if (!quiet.enabled) return false;
  const date = new Date(epoch * 1000);
  const now = date.getHours() * 60 + date.getMinutes();
  const start = minutesOf(quiet.start);
  const end = minutesOf(quiet.end);
  if (start === end) return false;
  return start < end ? now >= start && now < end : now >= start || now < end;
}

/** Subject line: `[CRITICAL] Public address not reachable (strata.example.com)`, `[RESOLVED] ...`. */
export function headline(incident: Pick<WatchdogIncident, 'severity' | 'title' | 'alert_id' | 'rule'>, event: WatchdogNotifyEvent): string {
  const instance = incident.alert_id.length > incident.rule.length ? ` (${incident.alert_id.slice(incident.rule.length + 1)})` : '';
  const tag = event === 'resolved' ? 'RESOLVED' : event === 'reminder' ? `STILL ${incident.severity.toUpperCase()}` : incident.severity.toUpperCase();
  return `[${tag}] ${incident.title}${instance}`.slice(0, 200);
}

/** The plain-text body: what is wrong, since when, the likely cause, what to do. */
export function bodyText(incident: WatchdogIncident, event: WatchdogNotifyEvent, now: number, server: string, link: string): string {
  const lines: string[] = [];
  if (event === 'resolved') {
    lines.push(`Resolved: ${incident.message}`);
    lines.push(`It lasted ${duration((incident.resolved_at ?? now) - incident.opened_at)}: ${when(incident.opened_at)} to ${when(incident.resolved_at ?? now)}.`);
  } else {
    lines.push(`What: ${incident.message}`);
    lines.push(`Since: ${when(incident.opened_at)} (${duration(now - incident.opened_at)} ago)`);
    if (incident.cause) lines.push(`Likely cause: ${incident.cause}`);
    if (incident.action) lines.push(`What to do: ${incident.action}`);
  }
  lines.push(`Server: ${server}`);
  lines.push(`Details and logs: ${link}`);
  return lines.join('\n');
}

export interface NotifierDeps {
  ctx: AppContext;
  store: IncidentStore;
  config: () => WatchdogConfig;
  now: () => number;
  events: EventStreams<WatchdogEvent & { id: string }>;
  push: PushTopic;
  /** Test hooks: never set from request data. */
  fetch?: (url: string, options: GuardedFetchOptions) => Promise<GuardedResponse>;
}

/** Sends incidents to the channels the owner set up (`watchdog.notify`). Never throws. */
export class Notifier {
  private readonly fetch: NonNullable<NotifierDeps['fetch']>;
  private readonly inFlight = new Set<Promise<unknown>>();
  private lastDigestDay: string | null = null;
  private wasQuiet = false;

  constructor(private readonly deps: NotifierDeps) {
    this.fetch = deps.fetch ?? guardedFetch;
  }

  private get cfg(): WatchdogConfig['notify'] {
    return this.deps.config().notify;
  }

  server(): string {
    const base = this.deps.ctx.config.settings.mail.base_url.trim().replace(/\/+$/, '');
    return base.replace(/^https?:\/\//, '') || hostname();
  }

  link(incident: { id: string } | null): string {
    const base = this.deps.ctx.config.settings.mail.base_url.trim().replace(/\/+$/, '');
    const path = incident ? `/incidents?id=${encodeURIComponent(incident.id)}` : '/incidents';
    return base ? `${base}${path}` : path;
  }

  isMuted(incident: Pick<WatchdogIncident, 'rule' | 'alert_id'>): boolean {
    if (this.cfg.muted.includes(incident.rule) || this.cfg.muted.includes(incident.alert_id)) return true;
    return this.deps.store.mutes(this.deps.now()).some((mute) => mute.id === incident.rule || mute.id === incident.alert_id);
  }

  quietNow(): boolean {
    return inQuietHours(this.cfg.quiet_hours, this.deps.now());
  }

  /** Owners' verified emails, or `watchdog.notify.email.to`. */
  recipients(): string[] {
    if (this.cfg.email.to.length) return this.cfg.email.to;
    return this.deps.ctx.users.list().filter((user) => user.role === 'owner' && !user.disabled && user.email).map((user) => user.email as string);
  }

  channels(): WatchdogChannelStatus[] {
    const cfg = this.cfg;
    const { ctx, store } = this.deps;
    const mailProblems = ctx.mailer.problems();
    const recipients = this.recipients();
    return [
      { channel: 'web', enabled: true, ready: true, problems: [], last: store.lastDelivery('web') },
      { channel: 'desktop', enabled: cfg.desktop.enabled, ready: true, problems: [], last: store.lastDelivery('desktop') },
      {
        channel: 'email',
        enabled: cfg.email.enabled,
        ready: mailProblems.length === 0 && recipients.length > 0,
        problems: [...mailProblems, ...(recipients.length ? [] : ['no recipient: no owner has a verified recovery email and watchdog.notify.email.to is empty'])],
        last: store.lastDelivery('email'),
      },
      { channel: 'webhook', enabled: cfg.webhooks.length > 0, ready: cfg.webhooks.length > 0, problems: cfg.webhooks.length ? [] : ['no webhook URL in watchdog.notify.webhooks'], last: store.lastDelivery('webhook') },
      { channel: 'chat', enabled: cfg.chat.enabled, ready: true, problems: [], last: store.lastDelivery('chat') },
      { channel: 'push', enabled: cfg.push.enabled, ready: cfg.push.enabled, problems: cfg.push.enabled ? [] : ['the push topic is off (watchdog.notify.push.enabled)'], last: store.lastDelivery('push') },
    ];
  }

  private event(incident: WatchdogIncident | null, event: WatchdogNotifyEvent, title: string, body: string, severity: WatchdogSeverity): WatchdogEvent & { id: string; desktop: boolean } {
    const { excerpts: _excerpts, deliveries: _deliveries, ...visible } = incident ?? ({} as WatchdogIncident);
    return {
      id: randomId(12),
      event,
      time: this.deps.now(),
      host: this.server(),
      severity,
      title,
      body,
      incident: incident ? visible : null,
      link: incident ? `/incidents?id=${encodeURIComponent(incident.id)}` : '/incidents',
      desktop: this.cfg.desktop.enabled && atLeast(severity, this.cfg.desktop.min_severity) && atLeast(severity, this.cfg.min_severity),
    };
  }

  private record(incident: WatchdogIncident | null, channel: string, event: WatchdogNotifyEvent, result: string): void {
    try {
      this.deps.store.addDelivery(incident?.id ?? null, { channel, event, at: this.deps.now(), result });
    } catch (error) {
      this.deps.ctx.log.warn({ error: errorMessage(error) }, 'watchdog: could not record a delivery');
    }
  }

  /** The per-channel hourly cap: true when one more may go out. */
  private underCap(channel: string): boolean {
    return this.deps.store.sentSince(channel, this.deps.now() - 3600) < this.cfg.max_per_hour;
  }

  /** Tell the owner about one incident event, on every channel that wants it. */
  async notify(incident: WatchdogIncident, event: 'firing' | 'resolved' | 'reminder'): Promise<void> {
    const cfg = this.cfg;
    const now = this.deps.now();
    if (event === 'resolved' && !cfg.send_resolved) return;
    const title = headline(incident, event);
    const body = bodyText(incident, event, now, this.server(), this.link(incident));
    const item = this.event(incident, event, title, body, incident.severity);
    const muted = this.isMuted(incident);
    const held = this.quietNow() && !(incident.severity === 'critical' && cfg.quiet_hours.critical);
    // The web UI always hears about it (it shows muted incidents as muted); desktop apps only when it is not muted
    // or held for quiet hours (`item.desktop` already applies the severity floors and the channel switch).
    const desktop = item.desktop && !muted && !held;
    this.deps.events.publish({ ...item, desktop });
    this.record(incident, 'web', event, 'sent');
    if (muted) {
      this.record(incident, 'all', event, 'skipped: muted');
      return;
    }
    if (!atLeast(incident.severity, cfg.min_severity)) {
      this.record(incident, 'all', event, `skipped: below watchdog.notify.min_severity (${cfg.min_severity})`);
      return;
    }
    if (desktop) this.record(incident, 'desktop', event, 'sent');
    if (held) {
      this.deps.store.hold(incident.id, event, now);
      this.record(incident, 'all', event, 'held: quiet hours');
      return;
    }
    await this.send(incident, event, title, body, incident.severity);
    this.deps.store.notified(incident.id, now);
  }

  /** Every outside channel: email, webhooks, chat, push. Results go to the incident's delivery log. */
  private async send(incident: WatchdogIncident | null, event: WatchdogNotifyEvent, title: string, body: string, severity: WatchdogSeverity, only?: string): Promise<Record<string, string>> {
    const cfg = this.cfg;
    const results: Record<string, string> = {};
    const jobs: Promise<void>[] = [];
    const want = (channel: string, enabled: boolean, floor: WatchdogSeverity): boolean => {
      if (only && only !== channel) return false;
      if (!enabled) {
        if (only) results[channel] = 'skipped: switched off';
        return false;
      }
      if (!only && !atLeast(severity, floor)) return false;
      if (event !== 'test' && !this.underCap(channel)) {
        results[channel] = `skipped: more than ${cfg.max_per_hour} this hour (watchdog.notify.max_per_hour)`;
        this.record(incident, channel, event, results[channel] as string);
        return false;
      }
      return true;
    };
    const finish = (channel: string, result: string): void => {
      results[channel] = result;
      this.record(incident, channel, event, result);
    };
    if (want('email', cfg.email.enabled, cfg.email.min_severity)) {
      jobs.push(
        (async () => {
          const recipients = this.recipients();
          if (!this.deps.ctx.mailer.configured()) return finish('email', 'skipped: outgoing mail is not set up (Settings → Mail)');
          if (!recipients.length) return finish('email', 'skipped: no recipient (no owner with a verified email, watchdog.notify.email.to empty)');
          const failures: string[] = [];
          for (const to of recipients) {
            try {
              await this.deps.ctx.mailer.send(to, mailOf(title, body, incident));
            } catch (error) {
              failures.push(errorMessage(error));
            }
          }
          finish('email', failures.length ? `failed: ${failures[0]}` : 'sent');
        })(),
      );
    }
    cfg.webhooks.forEach((hook, index) => {
      const name = cfg.webhooks.length > 1 ? `webhook#${index + 1}` : 'webhook';
      if (!want(only === 'webhook' ? 'webhook' : name, true, hook.min_severity)) return;
      jobs.push(
        this.postWebhook(hook, title, body, severity, event, incident)
          .then(() => finish(name, 'sent'))
          .catch((error: unknown) => finish(name, `failed: ${errorMessage(error)}`)),
      );
    });
    if (want('chat', cfg.chat.enabled, cfg.chat.min_severity)) {
      jobs.push(
        (async () => {
          let sent = 0;
          const level = event === 'resolved' ? 'success' : severity === 'info' ? 'info' : 'failure';
          for (const owner of this.deps.ctx.users.list().filter((user) => user.role === 'owner' && !user.disabled)) {
            sent += await channelHooks(this.deps.ctx).notify(`user:${owner.id}`, { title, text: body, level });
          }
          finish('chat', sent > 0 ? 'sent' : 'skipped: no linked chat with notifications on');
        })().catch((error: unknown) => finish('chat', `failed: ${errorMessage(error)}`)),
      );
    }
    if (want('push', cfg.push.enabled, cfg.push.min_severity)) {
      const item = this.event(incident, event, title, body, severity);
      const base = this.deps.ctx.config.settings.mail.base_url.trim().replace(/\/+$/, '');
      this.deps.push.publish(item, base ? this.link(incident) : null, this.deps.now());
      finish('push', this.deps.push.streams.size > 0 ? 'sent' : 'sent (no phone subscribed right now; it gets it on its next poll)');
    }
    const job = Promise.all(jobs);
    this.inFlight.add(job);
    try {
      await job;
    } finally {
      this.inFlight.delete(job);
    }
    return results;
  }

  private async postWebhook(hook: WatchdogConfig['notify']['webhooks'][number], title: string, body: string, severity: WatchdogSeverity, event: WatchdogNotifyEvent, incident: WatchdogIncident | null): Promise<void> {
    let payload: string;
    const headers: Record<string, string> = { 'user-agent': 'MoonPie-Watchdog/1.0' };
    if (hook.format === 'slack') {
      payload = JSON.stringify({ text: `*${title}*\n${body}` });
      headers['content-type'] = 'application/json';
    } else if (hook.format === 'discord') {
      payload = JSON.stringify({ content: `**${title}**\n${body}`.slice(0, 1990) });
      headers['content-type'] = 'application/json';
    } else if (hook.format === 'ntfy') {
      payload = body;
      headers['content-type'] = 'text/plain; charset=utf-8';
      // Header values must be plain ASCII.
      headers.title = title.replace(/[^\x20-\x7e]/g, '-');
      headers.priority = String(event === 'resolved' ? 3 : { critical: 5, warning: 4, info: 3 }[severity]);
      headers.tags = event === 'resolved' ? 'white_check_mark' : severity === 'critical' ? 'rotating_light' : 'warning';
    } else {
      payload = JSON.stringify(this.event(incident, event, title, body, severity));
      headers['content-type'] = 'application/json';
    }
    const response = await this.fetch(hook.url, { method: 'POST', headers, body: payload, maxBytes: 4096, timeoutMs: 10_000, maxRedirects: 2 });
    if (response.status >= 400) throw new Error(`answered ${response.status}`);
  }

  /** Reminders, the end of quiet hours and the daily digest; called every probe round. */
  async housekeeping(): Promise<void> {
    const cfg = this.cfg;
    const now = this.deps.now();
    // Reminders for critical incidents nobody acknowledged.
    if (cfg.repeat_min > 0) {
      for (const incident of this.deps.store.openIncidents()) {
        if (incident.severity !== 'critical' || incident.acknowledged_at !== null) continue;
        const last = incident.last_notified_at ?? incident.opened_at;
        if (now - last >= cfg.repeat_min * 60) await this.notify(incident, 'reminder');
      }
    }
    const quiet = this.quietNow();
    if (this.wasQuiet && !quiet) await this.flushHeld();
    else if (!quiet && this.deps.store.heldCount() > 0) await this.flushHeld();
    this.wasQuiet = quiet;
    if (cfg.digest.enabled) {
      const date = new Date(now * 1000);
      const day = `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
      if (date.getHours() === cfg.digest.hour && this.lastDigestDay !== day) {
        this.lastDigestDay = day;
        await this.digest();
      }
    }
  }

  /** Quiet hours ended: one summary of what was held, per channel. */
  async flushHeld(): Promise<void> {
    const held = this.deps.store.takeHeld();
    if (!held.length) return;
    const ids = [...new Set(held.map((entry) => entry.incident_id))];
    const incidents = ids.map((id) => this.deps.store.get(id)).filter((incident): incident is WatchdogIncident => incident !== null);
    if (!incidents.length) return;
    const worst = incidents.reduce<WatchdogSeverity>((top, incident) => (RANK[incident.severity] > RANK[top] ? incident.severity : top), 'info');
    const title = `${incidents.length} alert${incidents.length === 1 ? '' : 's'} during quiet hours`;
    const body = [...incidents.map((incident) => `- ${incident.state === 'open' ? 'OPEN' : 'resolved'}: ${headline(incident, 'firing')}; ${incident.message} (${when(incident.opened_at)}${incident.resolved_at ? `, lasted ${duration(incident.resolved_at - incident.opened_at)}` : ''})`), '', `Details: ${this.link(null)}`].join('\n');
    await this.send(null, 'held', title, body, worst);
  }

  /** The daily summary of the last 24 hours. */
  async digest(): Promise<Record<string, string>> {
    const now = this.deps.now();
    const incidents = this.deps.store.list({ since: now - 86400, limit: 200 });
    const open = incidents.filter((incident) => incident.state === 'open');
    const title = `Moon-Pie daily health: ${open.length ? `${open.length} open incident${open.length === 1 ? '' : 's'}` : 'all clear'}, ${incidents.length} in 24 h`;
    const body = incidents.length
      ? [...incidents.map((incident) => `- ${incident.severity.toUpperCase()} ${incident.title}${incident.alert_id.includes(':') ? ` (${incident.alert_id.split(':').slice(1).join(':')})` : ''}: ${incident.state === 'open' ? `open since ${when(incident.opened_at)}` : `${when(incident.opened_at)}, lasted ${duration((incident.resolved_at ?? now) - incident.opened_at)}`}`), '', `Details: ${this.link(null)}`].join('\n')
      : 'No incidents in the last 24 hours.';
    this.deps.events.publish(this.event(null, 'digest', title, body, open.length ? 'warning' : 'info'));
    return this.send(null, 'digest', title, body, 'critical');
  }

  /** Settings → Notifications → "Send a test": one message on one channel, or all of them. */
  async test(channel?: string): Promise<Record<string, string>> {
    const title = '[TEST] Moon-Pie watchdog notifications work';
    const body = `This is a test from ${this.server()} at ${when(this.deps.now())}. Real alerts say what is wrong, since when, the likely cause and what to do.`;
    const item = this.event(null, 'test', title, body, 'warning');
    const results: Record<string, string> = {};
    if (!channel || channel === 'web' || channel === 'desktop') {
      this.deps.events.publish({ ...item, desktop: true });
      results.web = 'sent';
      results.desktop = `sent to ${this.deps.events.size} open stream(s)`;
    }
    if (channel !== 'web' && channel !== 'desktop') Object.assign(results, await this.send(null, 'test', title, body, 'critical', channel));
    return results;
  }

  /** Wait for deliveries in flight (shutdown, tests). */
  async settle(timeoutMs = 5000): Promise<void> {
    await Promise.race([Promise.allSettled([...this.inFlight]), new Promise((resolve) => setTimeout(resolve, timeoutMs).unref())]);
  }
}

function mailOf(title: string, body: string, incident: WatchdogIncident | null): MailContent {
  const excerpt = incident?.excerpts.find((entry) => entry.lines.length)?.lines.slice(-12) ?? [];
  const text = [body, ...(excerpt.length ? ['', 'Log excerpt:', ...excerpt] : []), '', 'You get this because Moon-Pie\'s watchdog emails alerts (Settings → Notifications).'].join('\n');
  const html =
    `<h2 style="font-family:sans-serif;font-size:16px">${escapeHtml(title)}</h2>` +
    `<pre style="white-space:pre-wrap;font-family:sans-serif;font-size:14px">${escapeHtml(body)}</pre>` +
    (excerpt.length ? `<p style="font-family:sans-serif"><b>Log excerpt</b></p><pre style="white-space:pre-wrap;font-size:12px;background:#f4f4f4;padding:8px">${escapeHtml(excerpt.join('\n'))}</pre>` : '') +
    '<p style="color:#777;font-size:12px;font-family:sans-serif">You get this because Moon-Pie\'s watchdog emails alerts (Settings → Notifications).</p>';
  return { subject: title, text, html };
}
