/**
 * The health watchdog (docs/WATCHDOG.md): checks that run on a schedule beside the monitor's alert rules, incidents
 * with log excerpts, and notifications by email, webhook, push (ntfy-compatible topic served by Moon-Pie itself),
 * linked chats, the web UI and the desktop app. The `watchdog` section of `config.json`, its routes and shapes.
 */
import { z } from 'zod';

export const WATCHDOG_SEVERITIES = ['info', 'warning', 'critical'] as const;
export type WatchdogSeverity = (typeof WATCHDOG_SEVERITIES)[number];
export const WATCHDOG_WEBHOOK_FORMATS = ['json', 'slack', 'discord', 'ntfy'] as const;
export type WatchdogWebhookFormat = (typeof WATCHDOG_WEBHOOK_FORMATS)[number];

const severity = z.enum(WATCHDOG_SEVERITIES);
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM, 24-hour');

export const WatchdogConfigSchema = z.object({
  enabled: z.boolean().default(true).describe('Run the watchdog checks and send notifications. Off: the monitor\'s own alerts still show in the web UI.'),
  interval_s: z.number().int().min(10).max(600).default(30).describe('Seconds between watchdog probes (public URL, cloudflared, network, database, certificates, jobs).'),
  public: z
    .object({
      enabled: z.boolean().default(true).describe('Fetch the public address through Cloudflare, end to end, while the tunnel is enabled.'),
      urls: z.array(z.url()).default([]).describe('Public URLs to fetch. Empty: every tunnel hostname with `path`.'),
      path: z.string().default('/health').describe('Path fetched on each tunnel hostname when `urls` is empty.'),
      timeout_s: z.number().int().min(2).max(60).default(10).describe('Seconds one public fetch may take.'),
      failures: z.number().int().min(1).max(20).default(3).describe('Failed fetches in a row before the public address counts as down.'),
    })
    .prefault({}),
  tunnel: z
    .object({
      min_connections: z.number().int().min(0).max(8).default(2).describe('Fewer cloudflared edge (HA) connections than this is a warning. 0 is always critical.'),
      errors_per_min: z.number().min(0).default(20).describe('cloudflared request errors (metrics, plus timeouts in its log) per minute that count as a problem.'),
      log_file: z.string().nullable().default(null).describe('cloudflared log to read. Default: logs/cloudflared.log in the data directory.'),
    })
    .prefault({}),
  network: z
    .object({
      enabled: z.boolean().default(true).describe('Watch the internet interface for saturation.'),
      interface: z.string().nullable().default(null).describe('Network interface to watch. Default: the one with the default route.'),
      line_down_mb_s: z.number().min(0.1).default(20).describe('Download capacity of the internet line, in MB/s (megabytes). 20 MB/s is about 160 Mbit/s.'),
      line_up_mb_s: z.number().min(0.1).nullable().default(null).describe('Upload capacity of the internet line, in MB/s. Null: upload is not judged.'),
      saturation_pct: z.number().min(10).max(100).default(85).describe('Throughput above this share of the line counts as saturated.'),
      for_s: z.number().int().min(0).max(3600).default(90).describe('Seconds the line must stay saturated before the alert fires.'),
    })
    .prefault({}),
  jobs: z
    .object({
      failure_streak: z.number().int().min(1).max(100).default(3).describe('Generator jobs of one model that failed in a row (within `window_min`) before it is reported.'),
      window_min: z.number().int().min(1).max(1440).default(30).describe('Minutes of job history looked at for failure streaks.'),
    })
    .prefault({}),
  gpu: z
    .object({
      xid: z.boolean().default(true).describe('Read NVIDIA Xid errors from the kernel log (journalctl -k) when the service user may.'),
    })
    .prefault({}),
  db: z
    .object({
      slow_ms: z.number().int().min(50).default(2000).describe('A database probe slower than this (ms) counts as a problem.'),
    })
    .prefault({}),
  expiry: z
    .object({
      warn_days: z.number().int().min(1).max(365).default(14).describe('Warn this many days before a certificate expires (public TLS, listener TLS, cloudflared cert.pem).'),
      cert_files: z.array(z.string()).default([]).describe('Extra PEM certificate files whose expiry is watched.'),
    })
    .prefault({}),
  excerpt_lines: z.number().int().min(0).max(400).default(40).describe('Log lines kept with each incident.'),
  notify: z
    .object({
      min_severity: severity.default('warning').describe('Least severe alert that is sent anywhere outside the web UI.'),
      send_resolved: z.boolean().default(true).describe('Send a follow-up when an incident resolves.'),
      repeat_min: z.number().int().min(0).max(10080).default(120).describe('Minutes between reminders of a critical incident that is still open. 0: never remind.'),
      severity: z.record(z.string(), severity).default({}).describe('Per-check severity overrides: { "<rule id>": "info" | "warning" | "critical" }.'),
      muted: z.array(z.string()).default([]).describe('Rule ids (or alert ids such as `disk_low:/mnt/models`) that never notify. Temporary mutes are set from the Incidents page.'),
      max_per_hour: z.number().int().min(1).max(1000).default(30).describe('Notifications one channel may send per hour; more are folded into the digest.'),
      quiet_hours: z
        .object({
          enabled: z.boolean().default(false).describe('Hold notifications during quiet hours; they go out in one message when quiet hours end.'),
          start: clock.default('23:00').describe('Start of quiet hours (server local time, HH:MM).'),
          end: clock.default('07:00').describe('End of quiet hours (server local time, HH:MM).'),
          critical: z.boolean().default(true).describe('Critical alerts still go out during quiet hours.'),
        })
        .prefault({}),
      digest: z
        .object({
          enabled: z.boolean().default(false).describe('Send a daily summary of the last 24 hours of incidents.'),
          hour: z.number().int().min(0).max(23).default(8).describe('Hour of the day (server local time) the digest is sent.'),
        })
        .prefault({}),
      email: z
        .object({
          enabled: z.boolean().default(false).describe('Email alerts through outgoing mail (Settings → Mail).'),
          to: z.array(z.string().regex(/^[^\s@<>]+@[^\s@<>]+$/, 'an email address')).default([]).describe('Addresses to email. Empty: the verified recovery email of every owner.'),
          min_severity: severity.default('warning').describe('Least severe alert emailed.'),
        })
        .prefault({}),
      webhooks: z
        .array(
          z.object({
            url: z.url().describe('Public http(s) URL the alert is POSTed to.'),
            format: z.enum(WATCHDOG_WEBHOOK_FORMATS).default('json').describe('Body shape: `json` (Moon-Pie\'s own), `slack` and `discord` (incoming-webhook text), `ntfy` (an ntfy topic URL).'),
            min_severity: severity.default('warning').describe('Least severe alert sent to this webhook.'),
          }),
        )
        .default([])
        .describe('Outgoing webhooks for alerts. `monitor.alerts.webhook_url` still works beside these.'),
      chat: z
        .object({
          enabled: z.boolean().default(false).describe('Send alerts to the owners\' linked chats (Telegram, Discord, Slack, Matrix) that have notifications on.'),
          min_severity: severity.default('warning').describe('Least severe alert sent to chats.'),
        })
        .prefault({}),
      push: z
        .object({
          enabled: z.boolean().default(false).describe('Serve a private ntfy-compatible push topic at /ntfy/<topic> for the ntfy phone app. No account anywhere; the topic name is the secret.'),
          min_severity: severity.default('warning').describe('Least severe alert pushed.'),
        })
        .prefault({}),
      desktop: z
        .object({
          enabled: z.boolean().default(true).describe('Desktop apps connected to this server show alerts as system notifications.'),
          min_severity: severity.default('warning').describe('Least severe alert the desktop app shows.'),
        })
        .prefault({}),
    })
    .prefault({}),
});
export type WatchdogConfig = z.infer<typeof WatchdogConfigSchema>;

export const WATCHDOG_ROUTES = {
  /** `GET` (monitor:read): `WatchdogStatus`. */
  status: '/api/watchdog/status',
  /** `POST` (admin): run every probe now and evaluate -> `WatchdogStatus`. */
  run: '/api/watchdog/run',
  /** `GET` (monitor:read): `WatchdogIncidentList`; `?state=open|resolved&limit=&before=`. */
  incidents: '/api/watchdog/incidents',
  /** `GET` (monitor:read): one `WatchdogIncident` with its log excerpts and notifications. */
  incident: '/api/watchdog/incidents/:id',
  /** `POST` (admin): acknowledge -> `WatchdogIncident`; no more reminders for it. */
  ack: '/api/watchdog/incidents/:id/ack',
  /** `POST` (admin) `{ id, minutes }`: mute a rule or alert id; `minutes: null` until unmuted. `GET`: the list. */
  mutes: '/api/watchdog/mutes',
  /** `DELETE` (admin): unmute. */
  mute: '/api/watchdog/mutes/:id',
  /** `POST` (admin) `{ channel? }`: send a test notification -> `WatchdogTestResult`. */
  test: '/api/watchdog/test',
  /** `GET` (monitor:read): SSE of `WatchdogEvent`s (`event: notification`), what the desktop app listens to. */
  events: '/api/watchdog/events',
  /** `GET` (owner session): the push topic URL. `POST`: make a new topic (the old one stops). */
  push: '/api/watchdog/push',
  /** `GET` (admin): `BandwidthStatus`, what Moon-Pie's own downloads may use and use now. */
  bandwidth: '/api/watchdog/bandwidth',
} as const;

export function watchdogIncidentPath(id: string, ack = false): string {
  return (ack ? WATCHDOG_ROUTES.ack : WATCHDOG_ROUTES.incident).replace(':id', encodeURIComponent(id));
}
export function watchdogMutePath(id: string): string {
  return WATCHDOG_ROUTES.mute.replace(':id', encodeURIComponent(id));
}

export type WatchdogNotifyEvent = 'firing' | 'resolved' | 'reminder' | 'digest' | 'test' | 'held';

export interface WatchdogExcerpt {
  /** `server.log`, `cloudflared.log`, a worker's log file name, or `journal`. */
  source: string;
  lines: string[];
}

export interface WatchdogDelivery {
  channel: string;
  event: WatchdogNotifyEvent;
  at: number;
  /** `sent`, `failed: <why>`, `skipped: <why>`, `held: quiet hours`. */
  result: string;
}

export interface WatchdogIncident {
  id: string;
  /** The alert it belongs to: `<rule>` or `<rule>:<instance>`. */
  alert_id: string;
  rule: string;
  severity: WatchdogSeverity;
  state: 'open' | 'resolved';
  title: string;
  /** What is wrong, in one line (the latest reading while open). */
  message: string;
  /** Most likely cause, from what the checks saw. */
  cause: string | null;
  /** What to do about it. */
  action: string | null;
  opened_at: number;
  resolved_at: number | null;
  acknowledged_at: number | null;
  acknowledged_by: string | null;
  /** Request ids seen in the excerpts (gateway -> pool -> worker). */
  request_ids: string[];
  excerpts: WatchdogExcerpt[];
  deliveries: WatchdogDelivery[];
  details: Record<string, unknown>;
}

export interface WatchdogIncidentList {
  incidents: Omit<WatchdogIncident, 'excerpts'>[];
  next_before: number | null;
}

export interface WatchdogMute {
  id: string;
  /** Epoch seconds; null: until unmuted. */
  until: number | null;
  by: string;
  created_at: number;
}

export interface WatchdogCheck {
  rule: string;
  title: string;
  severity: WatchdogSeverity;
  /** `ok`, `pending` (seen, debouncing), `firing`, `muted` or `off`. */
  state: 'ok' | 'pending' | 'firing' | 'muted' | 'off';
  message: string | null;
  /** Alert ids of this rule firing or pending now (`disk_low:/mnt/models`): mute one of them to mute only it. */
  alert_ids?: string[];
}

/** `GET` / `POST /api/watchdog/push` (owner session). `server` and `url` are null until `settings.mail.base_url` is set. */
export interface WatchdogPushInfo {
  enabled: boolean;
  topic: string;
  server: string | null;
  url: string | null;
}

/** `GET`, `POST /api/watchdog/mutes` and `DELETE /api/watchdog/mutes/:id`. */
export interface WatchdogMuteList {
  mutes: WatchdogMute[];
}

export interface WatchdogChannelStatus {
  channel: 'web' | 'email' | 'webhook' | 'chat' | 'push' | 'desktop';
  enabled: boolean;
  ready: boolean;
  /** Why it cannot send (mail not set up, no owner email); empty when ready. */
  problems: string[];
  last: { at: number; result: string } | null;
}

export interface WatchdogNetworkProbe {
  interface: string | null;
  rx_bps: number | null;
  tx_bps: number | null;
  line_down_bps: number;
  rx_pct: number | null;
  /** Processes with the most internet connections, when the line is busy. */
  top: { pid: number; name: string; connections: number; moonpie: boolean }[];
}

export interface WatchdogTunnelProbe {
  metrics_ok: boolean;
  ha_connections: number | null;
  errors_per_min: number | null;
  timeouts_per_min: number | null;
  last_error: string | null;
}

export interface WatchdogPublicProbe {
  url: string;
  ok: boolean | null;
  status: number | null;
  ms: number | null;
  failures_in_row: number;
  checked_at: number | null;
  error: string | null;
}

export interface WatchdogStatus {
  enabled: boolean;
  last_run_at: number | null;
  checks: WatchdogCheck[];
  open_incidents: number;
  quiet_now: boolean;
  channels: WatchdogChannelStatus[];
  mutes: WatchdogMute[];
  probes: {
    public: WatchdogPublicProbe[];
    tunnel: WatchdogTunnelProbe | null;
    network: WatchdogNetworkProbe | null;
    db: { ok: boolean; ms: number | null; errors_5m: number; last_error: string | null };
    certs: { source: string; subject: string | null; expires_at: number; days_left: number }[];
    xid: { gpu: string | null; code: number; at: number; line: string }[];
  };
}

/** `event: notification` of `GET /api/watchdog/events`, and the body of the `json` webhook format. */
export interface WatchdogEvent {
  event: WatchdogNotifyEvent;
  time: number;
  host: string;
  severity: WatchdogSeverity;
  title: string;
  /** Plain text: what is wrong, since when, the likely cause and what to do. */
  body: string;
  incident: Omit<WatchdogIncident, 'excerpts' | 'deliveries'> | null;
  /** Path of the incident in the web UI. */
  link: string;
  /** Stream event id. */
  id?: string;
  /** The desktop app should show it as a system notification (watchdog.notify.desktop, mutes, severity floors). */
  desktop?: boolean;
}

export interface WatchdogTestResult {
  results: Record<string, string>;
}

export interface BandwidthStatus {
  /** Bytes per second Moon-Pie's own downloads may use together; 0 = no cap. */
  limit_bps: number;
  /** Connections Moon-Pie's own downloads may hold together (model library, Hub, worker installs). */
  max_connections: number;
  /** Bytes per second Moon-Pie's downloads are getting right now. */
  current_bps: number;
  active: number;
}
