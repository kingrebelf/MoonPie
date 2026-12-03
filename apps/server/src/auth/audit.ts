import type { AuditEntry } from '@moonpie/shared';
import type { Database } from '../db/database.js';
import { securityEvents } from '../monitor/security-events.js';
import { nowS } from '../util/misc.js';
import { principalActor, principalLabel, type Principal } from './principal.js';

export interface AuditInput {
  action: string;
  /** A Principal, or `system` for the CLI and background work. */
  actor: Principal | 'system' | null;
  target?: string | null;
  ip?: string | null;
  ok?: boolean;
  /** Free-form context. Callers must never put credentials here; known secret-looking fields are dropped anyway. */
  detail?: Record<string, unknown>;
}

const SECRET_FIELD = /pass(word)?|secret|token|plaintext|authorization|cookie|^key$|api[_-]?key|csrf/i;

/** Drop fields that look like credentials, at any depth. A second line of defence, not the first. */
export function scrubDetail(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => scrubDetail(item, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [name, inner] of Object.entries(value)) {
      out[name] = SECRET_FIELD.test(name) ? '[redacted]' : scrubDetail(inner, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 500) return `${value.slice(0, 500)}…`;
  return value;
}

interface AuditRow {
  id: number;
  time: number;
  actor: string;
  actor_label: string | null;
  action: string;
  target: string | null;
  ip: string | null;
  ok: number;
  detail: string;
  [key: string]: unknown;
}

/** Who did what, from where, when. Every admin action and every auth failure lands here. */
export class AuditLog {
  constructor(private readonly db: Database) {}

  record(input: AuditInput): void {
    const actor = input.actor === 'system' ? 'system' : principalActor(input.actor);
    const label = input.actor === 'system' ? null : principalLabel(input.actor);
    this.db.run(
      'INSERT INTO audit_log (time, actor, actor_label, action, target, ip, ok, detail) VALUES (?,?,?,?,?,?,?,?)',
      nowS(),
      actor,
      label,
      input.action,
      input.target ?? null,
      input.ip ?? null,
      input.ok === false ? 0 : 1,
      JSON.stringify(scrubDetail(input.detail ?? {})),
    );
    securityEvents.note(input);
  }

  /** Delete entries older than `days`. Auth failures are written by anyone who can reach a listener, so the log must not grow for ever. */
  prune(days: number): number {
    return this.db.run('DELETE FROM audit_log WHERE time < ?', nowS() - days * 86400).changes;
  }

  list(options: AuditFilter & { limit?: number; before?: number } = {}): { entries: AuditEntry[]; next_before: number | null } {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
    const { where, params } = auditWhere(options);
    if (options.before) {
      where.push('id < ?');
      params.push(options.before);
    }
    const rows = this.db.all<AuditRow>(
      `SELECT * FROM audit_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
      ...params,
      limit,
    );
    const entries = rows.map(entryOf);
    const last = entries[entries.length - 1];
    return { entries, next_before: entries.length === limit && last ? last.id : null };
  }

  /**
   * Every entry that matches `filter`, newest first, as CSV lines (the header first), read in pages so a long log is
   * never held in memory at once. At most `max` entries; the last line says so when more matched.
   */
  *csv(filter: AuditFilter, max = AUDIT_EXPORT_MAX): Generator<string> {
    yield `${AUDIT_CSV_HEAD.join(',')}\n`;
    let before: number | undefined;
    let sent = 0;
    while (sent < max) {
      const { where, params } = auditWhere(filter);
      if (before !== undefined) {
        where.push('id < ?');
        params.push(before);
      }
      const page = Math.min(1000, max - sent);
      const rows = this.db.all<AuditRow>(`SELECT * FROM audit_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`, ...params, page);
      if (rows.length === 0) return;
      for (const row of rows) yield `${auditCsvRow(entryOf(row))}\n`;
      sent += rows.length;
      before = rows[rows.length - 1]?.id;
      if (rows.length < page) return;
    }
    const { where, params } = auditWhere(filter);
    if (before !== undefined) {
      where.push('id < ?');
      params.push(before);
    }
    const more = this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM audit_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`, ...params)?.n ?? 0;
    if (more > 0) yield `# ${more} older matching entries were left out (at most ${max} per export): narrow the dates\n`;
  }
}

/** Most entries one CSV export holds. */
export const AUDIT_EXPORT_MAX = 100_000;

/** The filters of `GET /api/audit` and `GET /api/audit/export`. */
export interface AuditFilter {
  /** Action prefix (`auth.`). */
  action?: string;
  /** Exact actor (`user:<id>`, `key:<id>`, `system`, `anonymous`). */
  actor?: string;
  /** Words to find in the action, target, actor name, address or detail (case-insensitive, all must match). */
  q?: string;
  /** Unix seconds, inclusive. */
  since?: number;
  /** Unix seconds, exclusive. */
  until?: number;
  /** Only successful (`true`) or failed (`false`) entries. */
  ok?: boolean;
}

/** SQL `WHERE` parts for a filter. LIKE wildcards in the search words are taken literally. */
export function auditWhere(filter: AuditFilter): { where: string[]; params: (string | number)[] } {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (filter.action) {
    where.push("action LIKE ? ESCAPE '\\'");
    params.push(`${likeEscape(filter.action)}%`);
  }
  if (filter.actor) {
    where.push('actor = ?');
    params.push(filter.actor);
  }
  if (filter.since !== undefined) {
    where.push('time >= ?');
    params.push(filter.since);
  }
  if (filter.until !== undefined) {
    where.push('time < ?');
    params.push(filter.until);
  }
  if (filter.ok !== undefined) {
    where.push('ok = ?');
    params.push(filter.ok ? 1 : 0);
  }
  for (const word of (filter.q ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 8)) {
    const like = `%${likeEscape(word.toLowerCase())}%`;
    where.push("(lower(action) LIKE ? ESCAPE '\\' OR lower(coalesce(target, '')) LIKE ? ESCAPE '\\' OR lower(coalesce(actor_label, '')) LIKE ? ESCAPE '\\' OR lower(actor) LIKE ? ESCAPE '\\' OR coalesce(ip, '') LIKE ? ESCAPE '\\' OR lower(detail) LIKE ? ESCAPE '\\')");
    params.push(like, like, like, like, like, like);
  }
  return { where, params };
}

function likeEscape(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function entryOf(row: AuditRow): AuditEntry {
  return {
    id: row.id,
    time: row.time,
    actor: row.actor,
    actor_label: row.actor_label,
    action: row.action,
    target: row.target,
    ip: row.ip,
    ok: row.ok === 1,
    detail: JSON.parse(row.detail) as Record<string, unknown>,
  };
}

export const AUDIT_CSV_HEAD = ['id', 'time', 'actor', 'actor_label', 'action', 'target', 'ip', 'outcome', 'detail'] as const;

/** One CSV line. A cell that starts like a formula is prefixed with `'`, so a spreadsheet does not run it. */
export function auditCsvRow(e: AuditEntry): string {
  const cell = (value: string): string => {
    const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return [String(e.id), new Date(e.time * 1000).toISOString(), e.actor, e.actor_label ?? '', e.action, e.target ?? '', e.ip ?? '', e.ok ? 'ok' : 'failed', JSON.stringify(e.detail)].map(cell).join(',');
}
