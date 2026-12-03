import type { Database } from '../db/database.js';

/**
 * The `shares` table. Created here (`CREATE TABLE IF NOT EXISTS`), like the watchdog's and the channels' tables, so
 * the core migrations stay untouched. `token_hash` is the SHA-256 of the link's token, which is shown once and never
 * stored; `passcode_hash` is a scrypt hash. `owner` is `user:<id>` or `key:<id>`.
 */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS shares (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    key_id TEXT,
    user_id TEXT,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    token_hash TEXT NOT NULL UNIQUE,
    token_hint TEXT NOT NULL,
    passcode_hash TEXT,
    allow_download INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    expires_at REAL,
    revoked_at REAL,
    view_count INTEGER NOT NULL DEFAULT 0,
    last_viewed_at REAL,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS shares_owner ON shares(owner, created_at);
  CREATE INDEX IF NOT EXISTS shares_target ON shares(target_type, target_id);
`;

export interface ShareRow {
  id: string;
  owner: string;
  key_id: string | null;
  user_id: string | null;
  target_type: 'job' | 'collection';
  target_id: string;
  title: string;
  token_hash: string;
  token_hint: string;
  passcode_hash: string | null;
  allow_download: boolean;
  enabled: boolean;
  expires_at: number | null;
  revoked_at: number | null;
  view_count: number;
  last_viewed_at: number | null;
  created_at: number;
  updated_at: number;
}

type Raw = Record<string, unknown>;
const str = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const num = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

function toRow(raw: Raw): ShareRow {
  return {
    id: String(raw.id),
    owner: String(raw.owner),
    key_id: str(raw.key_id),
    user_id: str(raw.user_id),
    target_type: raw.target_type === 'collection' ? 'collection' : 'job',
    target_id: String(raw.target_id),
    title: String(raw.title ?? ''),
    token_hash: String(raw.token_hash),
    token_hint: String(raw.token_hint),
    passcode_hash: str(raw.passcode_hash),
    allow_download: Number(raw.allow_download) === 1,
    enabled: Number(raw.enabled) === 1,
    expires_at: num(raw.expires_at),
    revoked_at: num(raw.revoked_at),
    view_count: Number(raw.view_count),
    last_viewed_at: num(raw.last_viewed_at),
    created_at: Number(raw.created_at),
    updated_at: Number(raw.updated_at),
  };
}

export class ShareStore {
  constructor(private readonly db: Database) {
    db.exec(SCHEMA);
  }

  insert(row: ShareRow): void {
    this.db.run(
      `INSERT INTO shares (id, owner, key_id, user_id, target_type, target_id, title, token_hash, token_hint, passcode_hash, allow_download, enabled,
        expires_at, revoked_at, view_count, last_viewed_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      row.id, row.owner, row.key_id, row.user_id, row.target_type, row.target_id, row.title, row.token_hash, row.token_hint, row.passcode_hash,
      row.allow_download ? 1 : 0, row.enabled ? 1 : 0, row.expires_at, row.revoked_at, row.view_count, row.last_viewed_at, row.created_at, row.updated_at,
    );
  }

  save(row: ShareRow): void {
    this.db.run(
      `UPDATE shares SET title = ?, token_hash = ?, token_hint = ?, passcode_hash = ?, allow_download = ?, enabled = ?, expires_at = ?, revoked_at = ?,
        updated_at = ? WHERE id = ?`,
      row.title, row.token_hash, row.token_hint, row.passcode_hash, row.allow_download ? 1 : 0, row.enabled ? 1 : 0, row.expires_at, row.revoked_at,
      row.updated_at, row.id,
    );
  }

  get(id: string): ShareRow | null {
    const raw = this.db.get('SELECT * FROM shares WHERE id = ?', id);
    return raw ? toRow(raw) : null;
  }

  byTokenHash(hash: string): ShareRow | null {
    const raw = this.db.get('SELECT * FROM shares WHERE token_hash = ?', hash);
    return raw ? toRow(raw) : null;
  }

  /** Shares of one owner (or of everybody when `owner` is null), newest first. */
  list(owner: string | null, target?: { type: string; id: string }): ShareRow[] {
    const where: string[] = [];
    const args: string[] = [];
    if (owner !== null) {
      where.push('owner = ?');
      args.push(owner);
    }
    if (target) {
      where.push('target_type = ? AND target_id = ?');
      args.push(target.type, target.id);
    }
    return this.db.all(`SELECT * FROM shares ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT 2000`, ...args).map(toRow);
  }

  /** Links of an owner that still work or could work again (not revoked, not expired). */
  countLive(owner: string, now: number): number {
    return Number(this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM shares WHERE owner = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)', owner, now)?.n ?? 0);
  }

  viewed(id: string, now: number): void {
    this.db.run('UPDATE shares SET view_count = view_count + 1, last_viewed_at = ? WHERE id = ?', now, id);
  }

  remove(id: string): void {
    this.db.run('DELETE FROM shares WHERE id = ?', id);
  }
}
