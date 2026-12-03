import type { SliceFormat, SliceLine, SliceSettings } from '@moonpie/shared';
import type { Database } from '../db/database.js';

/**
 * Tables of Daily Slice, created here (idempotently) like the schedules module's, so the core migrations stay
 * untouched. `slice_schema` records the version so later changes can migrate.
 */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS slice_schema (version INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS slice_settings (
    owner TEXT PRIMARY KEY,
    key_id TEXT,
    user_id TEXT,
    settings TEXT NOT NULL,
    next_at REAL,
    updated_at REAL NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS slice_settings_due ON slice_settings(next_at);
  CREATE TABLE IF NOT EXISTS slice_editions (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    key_id TEXT,
    user_id TEXT,
    created_at REAL NOT NULL,
    deliver_at REAL NOT NULL,
    window_from REAL NOT NULL,
    window_to REAL NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL,
    format TEXT NOT NULL,
    host_name TEXT NOT NULL DEFAULT '',
    headline TEXT NOT NULL DEFAULT '',
    lines TEXT NOT NULL DEFAULT '[]',
    script TEXT NOT NULL DEFAULT '',
    audio_job TEXT,
    video_job TEXT,
    video_state TEXT NOT NULL DEFAULT 'none',
    send INTEGER NOT NULL DEFAULT 1,
    delivery TEXT NOT NULL DEFAULT '{}',
    delivered_at REAL,
    error TEXT
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS slice_editions_owner ON slice_editions(owner, created_at);
  CREATE INDEX IF NOT EXISTS slice_editions_open ON slice_editions(status, delivered_at);
`;

export interface SettingsRow {
  owner: string;
  key_id: string | null;
  user_id: string | null;
  settings: SliceSettings;
  /** Epoch seconds of the next delivery; null while off. */
  next_at: number | null;
  updated_at: number;
}

export interface EditionRow {
  id: string;
  owner: string;
  key_id: string | null;
  user_id: string | null;
  created_at: number;
  deliver_at: number;
  window_from: number;
  window_to: number;
  reason: 'scheduled' | 'manual';
  status: 'preparing' | 'ready' | 'failed';
  format: SliceFormat;
  host_name: string;
  headline: string;
  lines: SliceLine[];
  script: string;
  audio_job: string | null;
  video_job: string | null;
  video_state: 'none' | 'rendering' | 'ready' | 'failed';
  /** Send it to chats / email when due (a manual run may only be for the page). */
  send: boolean;
  delivery: Record<string, string>;
  delivered_at: number | null;
  error: string | null;
}

type Raw = Record<string, unknown>;

const edition = (raw: Raw): EditionRow => ({
  ...(raw as unknown as EditionRow),
  lines: JSON.parse(String(raw.lines)) as SliceLine[],
  delivery: JSON.parse(String(raw.delivery)) as Record<string, string>,
  send: raw.send === 1,
});

export class SliceStore {
  constructor(private readonly db: Database) {
    db.exec(SCHEMA);
    if (!db.get('SELECT version FROM slice_schema LIMIT 1')) db.run('INSERT INTO slice_schema (version) VALUES (1)');
  }

  // ---- settings ----

  settings(owner: string): SettingsRow | null {
    const raw = this.db.get<Raw>('SELECT * FROM slice_settings WHERE owner = ?', owner);
    return raw ? { ...(raw as unknown as SettingsRow), settings: JSON.parse(String(raw.settings)) as SliceSettings } : null;
  }

  saveSettings(row: SettingsRow): void {
    this.db.run(
      'INSERT INTO slice_settings (owner, key_id, user_id, settings, next_at, updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(owner) DO UPDATE SET key_id = excluded.key_id, user_id = excluded.user_id, settings = excluded.settings, next_at = excluded.next_at, updated_at = excluded.updated_at',
      row.owner, row.key_id, row.user_id, JSON.stringify(row.settings), row.next_at, row.updated_at,
    );
  }

  /** Owners whose next briefing is due at or before `before` (epoch seconds). */
  due(before: number): SettingsRow[] {
    return this.db.all<Raw>('SELECT * FROM slice_settings WHERE next_at IS NOT NULL AND next_at <= ? ORDER BY next_at', before).map((raw) => ({ ...(raw as unknown as SettingsRow), settings: JSON.parse(String(raw.settings)) as SliceSettings }));
  }

  /** Move an owner's `next_at` on, but only if it still is `from`: two ticks cannot both take the same slot. */
  claim(owner: string, from: number, to: number | null): boolean {
    return this.db.run('UPDATE slice_settings SET next_at = ? WHERE owner = ? AND next_at = ?', to, owner, from).changes === 1;
  }

  // ---- editions ----

  insert(row: EditionRow): void {
    this.db.run(
      'INSERT INTO slice_editions (id, owner, key_id, user_id, created_at, deliver_at, window_from, window_to, reason, status, format, host_name, headline, lines, script, audio_job, video_job, video_state, send, delivery, delivered_at, error) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      row.id, row.owner, row.key_id, row.user_id, row.created_at, row.deliver_at, row.window_from, row.window_to, row.reason, row.status, row.format, row.host_name, row.headline, JSON.stringify(row.lines), row.script,
      row.audio_job, row.video_job, row.video_state, row.send ? 1 : 0, JSON.stringify(row.delivery), row.delivered_at, row.error,
    );
  }

  save(row: EditionRow): void {
    this.db.run(
      'UPDATE slice_editions SET status = ?, headline = ?, lines = ?, script = ?, audio_job = ?, video_job = ?, video_state = ?, delivery = ?, delivered_at = ?, error = ?, window_from = ?, window_to = ? WHERE id = ?',
      row.status, row.headline, JSON.stringify(row.lines), row.script, row.audio_job, row.video_job, row.video_state, JSON.stringify(row.delivery), row.delivered_at, row.error, row.window_from, row.window_to, row.id,
    );
  }

  get(id: string): EditionRow | null {
    const raw = this.db.get<Raw>('SELECT * FROM slice_editions WHERE id = ?', id);
    return raw ? edition(raw) : null;
  }

  list(owner: string, limit: number): EditionRow[] {
    return this.db.all<Raw>('SELECT * FROM slice_editions WHERE owner = ? ORDER BY created_at DESC, id DESC LIMIT ?', owner, limit).map(edition);
  }

  /** The newest edition that has content, for the start of the next one's window. */
  lastWindowEnd(owner: string): number | null {
    return this.db.get<{ at: number | null }>("SELECT MAX(window_to) AS at FROM slice_editions WHERE owner = ? AND status != 'failed' AND reason = 'scheduled'", owner)?.at ?? null;
  }

  /** Editions that still need work: being prepared, waiting to be sent, or with a video still rendering. */
  open(): EditionRow[] {
    return this.db.all<Raw>("SELECT * FROM slice_editions WHERE status = 'preparing' OR (status = 'ready' AND send = 1 AND delivered_at IS NULL) OR video_state = 'rendering' ORDER BY created_at").map(edition);
  }

  /** Editions of `owner` beyond the newest `keep`. */
  beyond(owner: string, keep: number): EditionRow[] {
    return this.db.all<Raw>('SELECT * FROM slice_editions WHERE owner = ? ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?', owner, keep).map(edition);
  }

  remove(id: string): void {
    this.db.run('DELETE FROM slice_editions WHERE id = ?', id);
  }
}
