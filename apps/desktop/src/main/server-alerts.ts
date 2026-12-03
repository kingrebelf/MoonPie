/**
 * Server health alerts (the server's watchdog, docs/WATCHDOG.md) as native notifications.
 *
 * For each server profile whose key may read the monitor (`monitor:read` or `admin`), one stream of
 * `GET /api/watchdog/events` (SSE, `event: notification`) stays open while the app runs. Events the server marks
 * `desktop: true` (it already applied the owner's severity floor, mutes and channel switch) become a system
 * notification; clicking one opens the incident in the server's web UI in the default browser. The stream reconnects
 * with backoff (2 s → 60 s), gives up on 401/403/404 until the profile changes, and closes when the profile is removed,
 * Settings → Notifications → "Server health alerts" is turned off or the app quits.
 *
 * At most a few alerts per minute and server are shown; the rest are summed up in one "N more alerts" notification.
 * No Electron here: everything is injected, so tests drive it with fakes.
 */
import { WATCHDOG_ROUTES, type WatchdogEvent, type WatchdogNotifyEvent, type WatchdogSeverity, type WatchdogStatus } from '@moonpie/shared';
import type { ServerProfile } from '../shared/types.js';
import { readSse, type ServerAuth } from './server-api.js';

/** Events that may become a notification (`desktop: true` decides). */
const SHOWN_EVENTS = new Set<WatchdogNotifyEvent>(['firing', 'reminder', 'resolved', 'test', 'held', 'digest']);
const BACKOFF_MIN_MS = 2_000;
const BACKOFF_MAX_MS = 60_000;
/** The server sends `: hb` every 25 s; a stream silent for this long is dead and is opened again. */
const IDLE_MS = 75_000;
const STATUS_TIMEOUT_MS = 12_000;
/** Open incidents are counted again this often while a stream is open (a resolve may not be notified). */
const STATUS_EVERY_MS = 5 * 60_000;
const BODY_MAX = 240;

/* ------------------------------------------------------------------ pure parts */

/** A `notification` frame's data as a `WatchdogEvent`, or null when it is not one. */
export function parseWatchdogEvent(data: string): WatchdogEvent | null {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const e = value as Partial<WatchdogEvent>;
  if (typeof e.event !== 'string' || typeof e.title !== 'string' || !e.title.trim()) return null;
  return {
    ...(e as WatchdogEvent),
    severity: e.severity === 'critical' || e.severity === 'warning' ? e.severity : 'info',
    body: typeof e.body === 'string' ? e.body : '',
    link: typeof e.link === 'string' ? e.link : '',
  };
}

/** The server wants desktop apps to show it, and it is a kind of event a notification is made for. */
export function shouldShowAlert(e: WatchdogEvent): boolean {
  return e.desktop === true && SHOWN_EVENTS.has(e.event);
}

/** The id an event is de-duplicated by: the stream's `id:`, the event's own id, or what it is about. */
export function alertKey(e: WatchdogEvent, streamId: string | null): string {
  if (streamId) return streamId;
  if (typeof e.id === 'string' && e.id) return e.id;
  return `${e.event}:${e.incident?.id ?? e.title}:${e.time ?? ''}`;
}

/**
 * The notification text: the "What", "Likely cause" and "What to do" lines of the event body (the first lines
 * when it has none of them), each shortened, together at most `max` characters.
 */
export function alertBody(body: string, max = BODY_MAX): string {
  const lines = body.split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const wanted = lines.filter((l) => /^(what|likely cause|what to do)\s*:/i.test(l));
  const picked = (wanted.length ? wanted : lines).slice(0, 3).map((l) => cut(l, 120));
  let out = '';
  for (const line of picked) {
    const next = out ? `${out}\n${line}` : line;
    if (next.length > max) {
      // The rest of the room, when it is enough to say something.
      const room = out ? max - out.length - 1 : max;
      if (room >= 30) out = out ? `${out}\n${cut(line, room)}` : cut(line, room);
      break;
    }
    out = next;
  }
  return out;
}

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Where a click on an alert goes: the web path `link` on the same server, as an absolute http(s) URL. Null for
 * anything else (another host, a scheme, `//host`, credentials, a path that climbs out of the server's base path):
 * an alert never opens an arbitrary link.
 */
export function incidentUrl(serverUrl: string, link: unknown): string | null {
  let base: URL;
  try {
    base = new URL(serverUrl);
  } catch {
    return null;
  }
  if ((base.protocol !== 'http:' && base.protocol !== 'https:') || base.username || base.password) return null;
  if (typeof link !== 'string' || !link.startsWith('/') || link.startsWith('//') || /[\\\s\u0000-\u001f\u007f]/.test(link)) return null;
  const prefix = base.pathname.replace(/\/+$/, '');
  let url: URL;
  try {
    url = new URL(`${prefix}${link}`, base.origin);
  } catch {
    return null;
  }
  if (url.origin !== base.origin || url.username || url.password) return null;
  if (prefix && url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) return null;
  return url.toString();
}

/** The key may follow the watchdog stream: `monitor:read` or `admin`, or scopes not learned yet (the server decides). */
export function canWatch(profile: Pick<ServerProfile, 'hasKey' | 'scopes'>): boolean {
  if (!profile.hasKey) return false;
  return profile.scopes.length === 0 || profile.scopes.includes('monitor:read') || profile.scopes.includes('admin');
}

/** Next wait before reconnecting: 2 s, 4 s, ... up to 60 s. `attempt` counts from 1. */
export function backoffMs(attempt: number): number {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** Math.max(0, Math.min(attempt - 1, 10)));
}

/**
 * De-duplication and rate limit for one server: an id is shown once; at most `limit` notifications in any
 * `windowMs`; the alerts held back are counted for one summary once a slot is free again.
 */
export class AlertGate {
  private readonly seen = new Set<string>();
  private readonly order: string[] = [];
  private shown: number[] = [];
  private held = 0;

  constructor(
    private readonly limit = 5,
    private readonly windowMs = 60_000,
    private readonly remember = 500,
  ) {}

  /** `show` (and counted), `duplicate` (seen before) or `held` (over the limit; counted for the summary). */
  offer(key: string, now: number): 'show' | 'duplicate' | 'held' {
    if (this.seen.has(key)) return 'duplicate';
    this.seen.add(key);
    this.order.push(key);
    if (this.order.length > this.remember) this.seen.delete(this.order.shift()!);
    if (!this.hasRoom(now)) {
      this.held++;
      return 'held';
    }
    this.shown.push(now);
    return 'show';
  }

  /** Milliseconds until the held alerts may be summed up, or null when none are held. */
  summaryDelay(now: number): number | null {
    if (!this.held) return null;
    if (this.hasRoom(now)) return 0;
    return Math.max(0, this.shown[0]! + this.windowMs - now);
  }

  /** The number of held alerts to sum up now (a slot is taken for the summary), or 0 when there is no room yet. */
  takeSummary(now: number): number {
    if (!this.held || !this.hasRoom(now)) return 0;
    const n = this.held;
    this.held = 0;
    this.shown.push(now);
    return n;
  }

  private hasRoom(now: number): boolean {
    this.shown = this.shown.filter((t) => now - t < this.windowMs);
    return this.shown.length < this.limit;
  }
}

/* ------------------------------------------------------------------ the service */

export interface AlertNotice {
  title: string;
  body: string;
  severity: WatchdogSeverity;
  /** Critical alerts make a sound; resolves, digests and info do not. */
  silent: boolean;
  /** Absolute http(s) URL on the alert's server (already checked). */
  url: string;
}

/** Open incidents per server, for the tray. */
export interface IncidentCount {
  serverId: string;
  serverName: string;
  count: number;
  url: string;
}

export interface ServerAlertsDeps {
  servers(): ServerProfile[];
  /** URL and key of a profile; throws when it is gone or the key cannot be read. */
  auth(serverId: string): ServerAuth;
  /** Settings → Notifications → "Server health alerts". */
  enabled(): boolean;
  /** Show a native notification; a click opens `url`. */
  notify(notice: AlertNotice): void;
  /** Open incidents changed (tray tooltip and menu). */
  onIncidents?(counts: IncidentCount[]): void;
  log(level: 'info' | 'warn' | 'error', message: string, extra?: unknown): void;
  fetch?: typeof fetch;
  now?: () => number;
}

interface Watcher {
  signature: string;
  controller: AbortController;
}

export class ServerAlerts {
  private readonly watchers = new Map<string, Watcher>();
  /** Kept across reconnects and profile edits, so an event seen once is never shown again. */
  private readonly gates = new Map<string, AlertGate>();
  private readonly summaryTimers = new Map<string, NodeJS.Timeout>();
  private readonly incidents = new Map<string, IncidentCount>();
  private stopped = false;

  constructor(private readonly deps: ServerAlertsDeps) {}

  private get fetchImpl(): typeof fetch {
    return this.deps.fetch ?? fetch;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Open, close or reopen streams to match the profiles and the setting. Call at start and on every settings change. */
  sync(): void {
    if (this.stopped) return;
    const wanted = new Map<string, string>();
    if (this.deps.enabled()) {
      for (const p of this.deps.servers()) if (canWatch(p)) wanted.set(p.id, [p.url, p.keyTail ?? '', p.scopes.join(',')].join('|'));
    }
    for (const [id, w] of this.watchers) {
      if (wanted.get(id) !== w.signature) this.close(id);
    }
    for (const [id, signature] of wanted) {
      if (!this.watchers.has(id)) this.open(id, signature);
    }
    for (const id of [...this.gates.keys()]) if (!this.deps.servers().some((p) => p.id === id)) this.gates.delete(id);
  }

  /** Close every stream (the app is quitting). */
  stop(): void {
    this.stopped = true;
    for (const id of [...this.watchers.keys()]) this.close(id);
  }

  /** Servers with a stream open now (tests, diagnostics). */
  watching(): string[] {
    return [...this.watchers.keys()];
  }

  private close(id: string): void {
    const w = this.watchers.get(id);
    if (w) w.controller.abort();
    this.watchers.delete(id);
    const t = this.summaryTimers.get(id);
    if (t) clearTimeout(t);
    this.summaryTimers.delete(id);
    if (this.incidents.delete(id)) this.reportIncidents();
  }

  private profile(id: string): ServerProfile | null {
    return this.deps.servers().find((p) => p.id === id) ?? null;
  }

  private open(id: string, signature: string): void {
    const controller = new AbortController();
    this.watchers.set(id, { signature, controller });
    void this.run(id, controller.signal);
  }

  private async run(id: string, signal: AbortSignal): Promise<void> {
    let attempt = 0;
    let lastId: string | null = null;
    while (!signal.aborted) {
      // Each connection has its own abort: a silent (dead) stream is dropped and opened again.
      const conn = new AbortController();
      const onAbort = () => conn.abort();
      signal.addEventListener('abort', onAbort, { once: true });
      let idle: NodeJS.Timeout | null = null;
      const touch = () => {
        if (idle) clearTimeout(idle);
        idle = setTimeout(() => conn.abort(), IDLE_MS);
      };
      let statusTimer: NodeJS.Timeout | null = null;
      try {
        const auth = this.deps.auth(id);
        touch();
        const res: Response = await this.fetchImpl(`${auth.url}${WATCHDOG_ROUTES.events}`, {
          headers: { accept: 'text/event-stream', ...(auth.apiKey ? { authorization: `Bearer ${auth.apiKey}` } : {}), ...(lastId ? { 'last-event-id': lastId } : {}) },
          signal: conn.signal,
          redirect: 'error',
        });
        if (!res.ok || !res.body) {
          if (res.status === 401 || res.status === 403 || res.status === 404) {
            const why = res.status === 404 ? 'the server has no health watchdog (it may be older than this app)' : 'the key may not read the monitor (monitor:read)';
            this.deps.log('info', `server alerts: not following ${this.name(id)}: HTTP ${res.status}, ${why}`);
            // Stays closed until the profile changes (sync() then opens a new stream).
            await res.body?.cancel().catch(() => {});
            break;
          }
          throw new Error(`HTTP ${res.status}`);
        }
        if (attempt > 0) this.deps.log('info', `server alerts: following ${this.name(id)} again`);
        attempt = 0;
        void this.refreshIncidents(id, auth);
        statusTimer = setInterval(() => void this.refreshIncidents(id, auth), STATUS_EVERY_MS);
        const body: ReadableStream<Uint8Array> = res.body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, out) {
              touch();
              out.enqueue(chunk);
            },
          }),
        );
        for await (const frame of readSse(body)) {
          if (frame.id) lastId = frame.id;
          if (frame.event !== 'notification') continue;
          const event = parseWatchdogEvent(frame.data);
          if (!event) continue;
          if (event.event === 'firing' || event.event === 'resolved') void this.refreshIncidents(id, auth);
          this.handle(id, event, frame.id);
        }
        if (signal.aborted) break;
        throw new Error('the stream ended');
      } catch (err) {
        if (signal.aborted) break;
        attempt++;
        // One line when it first goes away, not one per retry.
        if (attempt === 1) this.deps.log('warn', `server alerts: lost ${this.name(id)}, retrying`, err instanceof Error ? err : String(err));
      } finally {
        if (idle) clearTimeout(idle);
        if (statusTimer) clearInterval(statusTimer);
        signal.removeEventListener('abort', onAbort);
        conn.abort();
      }
      if (signal.aborted) break;
      await sleep(backoffMs(attempt), signal);
    }
  }

  private name(id: string): string {
    return this.profile(id)?.name ?? id;
  }

  private gate(id: string): AlertGate {
    let g = this.gates.get(id);
    if (!g) this.gates.set(id, (g = new AlertGate()));
    return g;
  }

  /** One event of a server's stream: shown, skipped as a duplicate, or held for the summary. */
  handle(id: string, event: WatchdogEvent, streamId: string | null): void {
    if (!shouldShowAlert(event) || !this.deps.enabled()) return;
    const profile = this.profile(id);
    if (!profile) return;
    const verdict = this.gate(id).offer(alertKey(event, streamId), this.now());
    if (verdict === 'duplicate') return;
    if (verdict === 'held') {
      this.scheduleSummary(id);
      return;
    }
    const several = this.deps.servers().filter(canWatch).length > 1;
    const quiet = event.severity !== 'critical' && (event.severity === 'info' || event.event === 'resolved' || event.event === 'digest');
    this.deps.notify({
      title: several ? `${event.title} (${profile.name})` : event.title,
      body: alertBody(event.body) || profile.name,
      severity: event.severity,
      silent: quiet,
      url: incidentUrl(profile.url, event.link) ?? incidentUrl(profile.url, '/incidents') ?? profile.url,
    });
  }

  private scheduleSummary(id: string): void {
    if (this.summaryTimers.has(id)) return;
    const delay = this.gate(id).summaryDelay(this.now());
    if (delay === null) return;
    const timer = setTimeout(() => {
      this.summaryTimers.delete(id);
      const profile = this.profile(id);
      const n = this.gate(id).takeSummary(this.now());
      if (n > 0 && profile && this.deps.enabled() && this.watchers.has(id)) {
        this.deps.notify({
          title: `${n} more alert${n === 1 ? '' : 's'} from ${profile.name}`,
          body: 'Open the Incidents page to see them all.',
          severity: 'warning',
          silent: true,
          url: incidentUrl(profile.url, '/incidents') ?? profile.url,
        });
      } else if (n === 0 && this.gate(id).summaryDelay(this.now()) !== null) this.scheduleSummary(id);
    }, delay + 50);
    timer.unref?.();
    this.summaryTimers.set(id, timer);
  }

  /** Count open incidents (`GET /api/watchdog/status`) for the tray. Failures keep the last count. */
  private async refreshIncidents(id: string, auth: ServerAuth): Promise<void> {
    try {
      const res: Response = await this.fetchImpl(`${auth.url}${WATCHDOG_ROUTES.status}`, {
        headers: { accept: 'application/json', ...(auth.apiKey ? { authorization: `Bearer ${auth.apiKey}` } : {}) },
        signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
        redirect: 'error',
      });
      if (!res.ok) return;
      const status = (await res.json()) as Partial<WatchdogStatus>;
      const profile = this.profile(id);
      if (!profile || !this.watchers.has(id) || typeof status.open_incidents !== 'number') return;
      const prev = this.incidents.get(id);
      const next: IncidentCount = { serverId: id, serverName: profile.name, count: status.open_incidents, url: incidentUrl(profile.url, '/incidents') ?? profile.url };
      if (prev && prev.count === next.count && prev.serverName === next.serverName) return;
      this.incidents.set(id, next);
      this.reportIncidents();
    } catch {
      /* the tray keeps the last count */
    }
  }

  private reportIncidents(): void {
    this.deps.onIncidents?.([...this.incidents.values()]);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/** The tray line for open incidents, or null when there are none: "1 open incident on Home". */
export function incidentLine(counts: IncidentCount[]): string | null {
  const open = counts.filter((c) => c.count > 0);
  if (!open.length) return null;
  const total = open.reduce((n, c) => n + c.count, 0);
  const where = open.length === 1 ? ` on ${open[0]!.serverName}` : ` on ${open.length} servers`;
  return `${total} open incident${total === 1 ? '' : 's'}${where}`;
}
