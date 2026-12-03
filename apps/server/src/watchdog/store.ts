import type { WatchdogDelivery, WatchdogExcerpt, WatchdogIncident, WatchdogMute, WatchdogNotifyEvent, WatchdogSeverity } from '@moonpie/shared';
import type { Database, Row } from '../db/database.js';

type Param = Parameters<Database['run']>[1];
import { randomId } from '../util/crypto.js';

/**
 * Tables of the watchdog. Created here (`CREATE TABLE IF NOT EXISTS`, version in `watchdog_schema`) like the channels
 * module's, so the core migrations stay untouched.
 */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS watchdog_schema (version INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS watchdog_incidents (
    id TEXT PRIMARY KEY,
    alert_id TEXT NOT NULL,
    rule TEXT NOT NULL,
    severity TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open','resolved')),
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    cause TEXT,
    action TEXT,
    opened_at REAL NOT NULL,
    resolved_at REAL,
    acknowledged_at REAL,
    acknowledged_by TEXT,
    last_notified_at REAL,
    request_ids TEXT NOT NULL DEFAULT '[]',
    details TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS watchdog_incidents_opened ON watchdog_incidents(opened_at);
  CREATE INDEX IF NOT EXISTS watchdog_incidents_open ON watchdog_incidents(state, alert_id);
  CREATE TABLE IF NOT EXISTS watchdog_excerpts (
    incident_id TEXT NOT NULL,
    source TEXT NOT NULL,
    lines TEXT NOT NULL,
    PRIMARY KEY (incident_id, source)
  );
  CREATE TABLE IF NOT EXISTS watchdog_deliveries (
    incident_id TEXT,
    channel TEXT NOT NULL,
    event TEXT NOT NULL,
    at REAL NOT NULL,
    result TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS watchdog_deliveries_incident ON watchdog_deliveries(incident_id, at);
  CREATE INDEX IF NOT EXISTS watchdog_deliveries_at ON watchdog_deliveries(at);
  CREATE TABLE IF NOT EXISTS watchdog_mutes (
    id TEXT PRIMARY KEY,
    until REAL,
    by TEXT NOT NULL,
    created_at REAL NOT NULL
  );
  CREATE TABLE IF NOT EXISTS watchdog_held (
    incident_id TEXT NOT NULL,
    event TEXT NOT NULL,
    at REAL NOT NULL
  );
`;

/** Incidents older than this are pruned (with their excerpts and deliveries). */
const KEEP_DAYS = 90;
const KEEP_MAX = 5000;

type IncidentRow = Row & {
  id: string; alert_id: string; rule: string; severity: string; state: string; title: string; message: string; cause: string | null; action: string | null;
  opened_at: number; resolved_at: number | null; acknowledged_at: number | null; acknowledged_by: string | null; last_notified_at: number | null;
  request_ids: string; details: string;
};

const parse = <T>(text: string, fallback: T): T => {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};

export class IncidentStore {
  constructor(private readonly db: Database) {
    db.exec(SCHEMA);
    if (!db.get('SELECT version FROM watchdog_schema')) db.run('INSERT INTO watchdog_schema (version) VALUES (1)');
  }

  private toIncident(row: IncidentRow, withExcerpts: boolean): WatchdogIncident {
    return {
      id: row.id,
      alert_id: row.alert_id,
      rule: row.rule,
      severity: row.severity as WatchdogSeverity,
      state: row.state as WatchdogIncident['state'],
      title: row.title,
      message: row.message,
      cause: row.cause,
      action: row.action,
      opened_at: row.opened_at,
      resolved_at: row.resolved_at,
      acknowledged_at: row.acknowledged_at,
      acknowledged_by: row.acknowledged_by,
      request_ids: parse<string[]>(row.request_ids, []),
      details: parse<Record<string, unknown>>(row.details, {}),
      excerpts: withExcerpts ? this.excerpts(row.id) : [],
      deliveries: this.deliveries(row.id),
    };
  }

  open(input: { alert_id: string; rule: string; severity: WatchdogSeverity; title: string; message: string; cause: string | null; action: string | null; opened_at: number; details: Record<string, unknown> }): WatchdogIncident {
    const id = `inc_${randomId(16)}`;
    this.db.run(
      `INSERT INTO watchdog_incidents (id, alert_id, rule, severity, state, title, message, cause, action, opened_at, details) VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?)`,
      id, input.alert_id, input.rule, input.severity, input.title, input.message, input.cause, input.action, input.opened_at, JSON.stringify(input.details),
    );
    return this.get(id) as WatchdogIncident;
  }

  openFor(alertId: string): WatchdogIncident | null {
    const row = this.db.get<IncidentRow>(`SELECT * FROM watchdog_incidents WHERE state = 'open' AND alert_id = ? ORDER BY opened_at DESC LIMIT 1`, alertId);
    return row ? this.toIncident(row, false) : null;
  }

  update(id: string, patch: Partial<{ message: string; cause: string | null; action: string | null; severity: WatchdogSeverity; details: Record<string, unknown>; request_ids: string[] }>): void {
    const sets: string[] = [];
    const values: Param[] = [];
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      sets.push(`${key} = ?`);
      values.push(key === 'details' || key === 'request_ids' ? JSON.stringify(value) : (value as Param));
    }
    if (sets.length) this.db.run(`UPDATE watchdog_incidents SET ${sets.join(', ')} WHERE id = ?`, ...values, id);
  }

  resolve(id: string, at: number): void {
    this.db.run(`UPDATE watchdog_incidents SET state = 'resolved', resolved_at = ? WHERE id = ? AND state = 'open'`, at, id);
  }

  acknowledge(id: string, by: string, at: number): void {
    this.db.run('UPDATE watchdog_incidents SET acknowledged_at = ?, acknowledged_by = ? WHERE id = ?', at, by, id);
  }

  notified(id: string, at: number): void {
    this.db.run('UPDATE watchdog_incidents SET last_notified_at = ? WHERE id = ?', at, id);
  }

  get(id: string): WatchdogIncident | null {
    const row = this.db.get<IncidentRow>('SELECT * FROM watchdog_incidents WHERE id = ?', id);
    return row ? this.toIncident(row, true) : null;
  }

  list(options: { state?: 'open' | 'resolved'; limit: number; before?: number; since?: number }): WatchdogIncident[] {
    const where: string[] = [];
    const values: Param[] = [];
    if (options.state) {
      where.push('state = ?');
      values.push(options.state);
    }
    if (options.before !== undefined) {
      where.push('opened_at < ?');
      values.push(options.before);
    }
    if (options.since !== undefined) {
      where.push('(opened_at >= ? OR resolved_at >= ? OR state = \'open\')');
      values.push(options.since, options.since);
    }
    const rows = this.db.all<IncidentRow>(`SELECT * FROM watchdog_incidents ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY opened_at DESC LIMIT ?`, ...values, options.limit);
    return rows.map((row) => this.toIncident(row, false));
  }

  /** Open incidents with when each was last notified, for reminders. */
  openIncidents(): (WatchdogIncident & { last_notified_at: number | null })[] {
    return this.db.all<IncidentRow>(`SELECT * FROM watchdog_incidents WHERE state = 'open' ORDER BY opened_at`).map((row) => ({ ...this.toIncident(row, false), last_notified_at: row.last_notified_at }));
  }

  countOpen(): number {
    return (this.db.get<Row & { n: number }>(`SELECT count(*) AS n FROM watchdog_incidents WHERE state = 'open'`)?.n ?? 0);
  }

  setExcerpts(id: string, excerpts: WatchdogExcerpt[]): void {
    for (const excerpt of excerpts) {
      if (!excerpt.lines.length) continue;
      this.db.run('INSERT OR REPLACE INTO watchdog_excerpts (incident_id, source, lines) VALUES (?, ?, ?)', id, excerpt.source, JSON.stringify(excerpt.lines));
    }
  }

  excerpts(id: string): WatchdogExcerpt[] {
    return this.db.all<Row & { source: string; lines: string }>('SELECT source, lines FROM watchdog_excerpts WHERE incident_id = ? ORDER BY source', id).map((row) => ({ source: row.source, lines: parse<string[]>(row.lines, []) }));
  }

  addDelivery(incidentId: string | null, delivery: WatchdogDelivery): void {
    this.db.run('INSERT INTO watchdog_deliveries (incident_id, channel, event, at, result) VALUES (?, ?, ?, ?, ?)', incidentId, delivery.channel, delivery.event, delivery.at, delivery.result.slice(0, 500));
  }

  deliveries(id: string): WatchdogDelivery[] {
    return this.db.all<Row & WatchdogDelivery>('SELECT channel, event, at, result FROM watchdog_deliveries WHERE incident_id = ? ORDER BY at', id).map((row) => ({ channel: row.channel, event: row.event as WatchdogNotifyEvent, at: row.at, result: row.result }));
  }

  /** Notifications sent on a channel since `since` (for the per-channel hourly cap). */
  sentSince(channel: string, since: number): number {
    return this.db.get<Row & { n: number }>(`SELECT count(*) AS n FROM watchdog_deliveries WHERE channel = ? AND at >= ? AND result = 'sent'`, channel, since)?.n ?? 0;
  }

  lastDelivery(channel: string): { at: number; result: string } | null {
    return this.db.get<Row & { at: number; result: string }>('SELECT at, result FROM watchdog_deliveries WHERE channel = ? ORDER BY at DESC LIMIT 1', channel) ?? null;
  }

  hold(incidentId: string, event: WatchdogNotifyEvent, at: number): void {
    this.db.run('INSERT INTO watchdog_held (incident_id, event, at) VALUES (?, ?, ?)', incidentId, event, at);
  }

  /** Take every held notification (quiet hours ended). */
  takeHeld(): { incident_id: string; event: WatchdogNotifyEvent; at: number }[] {
    return this.db.transaction(() => {
      const rows = this.db.all<Row & { incident_id: string; event: WatchdogNotifyEvent; at: number }>('SELECT incident_id, event, at FROM watchdog_held ORDER BY at');
      this.db.run('DELETE FROM watchdog_held');
      return rows.map((row) => ({ incident_id: row.incident_id, event: row.event, at: row.at }));
    });
  }

  heldCount(): number {
    return this.db.get<Row & { n: number }>('SELECT count(*) AS n FROM watchdog_held')?.n ?? 0;
  }

  mutes(now: number): WatchdogMute[] {
    this.db.run('DELETE FROM watchdog_mutes WHERE until IS NOT NULL AND until <= ?', now);
    return this.db.all<Row & WatchdogMute>('SELECT id, until, by, created_at FROM watchdog_mutes ORDER BY created_at DESC').map((row) => ({ id: row.id, until: row.until, by: row.by, created_at: row.created_at }));
  }

  mute(id: string, until: number | null, by: string, now: number): void {
    this.db.run('INSERT OR REPLACE INTO watchdog_mutes (id, until, by, created_at) VALUES (?, ?, ?, ?)', id, until, by, now);
  }

  unmute(id: string): boolean {
    return this.db.run('DELETE FROM watchdog_mutes WHERE id = ?', id).changes > 0;
  }

  prune(now: number): void {
    const cutoff = now - KEEP_DAYS * 86400;
    const extra = this.db.get<Row & { opened_at: number }>('SELECT opened_at FROM watchdog_incidents ORDER BY opened_at DESC LIMIT 1 OFFSET ?', KEEP_MAX);
    const limit = Math.max(cutoff, extra ? extra.opened_at + 1e-6 : 0);
    this.db.transaction(() => {
      const old = `SELECT id FROM watchdog_incidents WHERE state = 'resolved' AND opened_at < ${Number(limit)}`;
      this.db.run(`DELETE FROM watchdog_excerpts WHERE incident_id IN (${old})`);
      this.db.run(`DELETE FROM watchdog_deliveries WHERE incident_id IN (${old}) OR (incident_id IS NULL AND at < ?)`, cutoff);
      this.db.run(`DELETE FROM watchdog_incidents WHERE id IN (${old})`);
    });
  }
}
