import type { User } from '@moonpie/shared';
import type { Database } from '../db/database.js';
import { constantTimeEqual, randomToken, sha256Hex } from '../util/crypto.js';
import { nowS } from '../util/misc.js';

interface SessionRow {
  id_hash: string;
  user_id: string;
  csrf: string;
  created_at: number;
  expires_at: number;
  last_seen_at: number;
  ip: string | null;
  user_agent: string | null;
  [key: string]: unknown;
}

export interface SessionRecord {
  hash: string;
  userId: string;
  csrf: string;
  expiresAt: number;
}

/** A session as `GET /api/auth/sessions` shows it: never the cookie, nor the hash the database looks it up by. */
export interface SessionListing {
  /** Public handle of the session (a hash of its stored hash), for `DELETE /api/auth/sessions/{id}`. */
  id: string;
  user_id: string;
  created_at: number;
  expires_at: number;
  last_seen_at: number;
  ip: string | null;
  user_agent: string | null;
}

/** The shortest idle limit honoured: activity is written at most once a minute, so less would end live sessions. */
export const MIN_SESSION_IDLE_S = 300;

/** The public handle of a stored session: derived from its hash, so it can be shown without being a credential. */
export function sessionPublicId(hash: string): string {
  return sha256Hex(`session-public-id:${hash}`).slice(0, 24);
}

/** Server-side sessions. The cookie holds a random id; the database holds only its sha256. */
export class SessionStore {
  /** `idleS`: seconds without a request after which a session ends (SEC-F03); 0 = no idle limit. */
  constructor(
    private readonly db: Database,
    private readonly idleS: () => number = () => 0,
  ) {}

  create(user: User, ttlS: number, ip: string | null, userAgent: string | null): { id: string; record: SessionRecord } {
    const id = randomToken(32);
    const record: SessionRecord = { hash: sha256Hex(id), userId: user.id, csrf: randomToken(24), expiresAt: nowS() + ttlS };
    this.db.run(
      'INSERT INTO sessions (id_hash, user_id, csrf, created_at, expires_at, last_seen_at, ip, user_agent) VALUES (?,?,?,?,?,?,?,?)',
      record.hash,
      user.id,
      record.csrf,
      nowS(),
      record.expiresAt,
      nowS(),
      ip,
      userAgent?.slice(0, 300) ?? null,
    );
    return { id, record };
  }

  private idleLimit(): number {
    const idle = this.idleS();
    return idle > 0 ? Math.max(MIN_SESSION_IDLE_S, idle) : 0;
  }

  /** Look up a cookie value. Expired and idle sessions are removed and reported as missing. */
  find(id: string): SessionRecord | null {
    const hash = sha256Hex(id);
    const row = this.db.get<SessionRow>('SELECT * FROM sessions WHERE id_hash = ?', hash);
    if (!row || !constantTimeEqual(row.id_hash, hash)) return null;
    const now = nowS();
    const idle = this.idleLimit();
    if (row.expires_at <= now || (idle > 0 && now - row.last_seen_at > idle)) {
      this.db.run('DELETE FROM sessions WHERE id_hash = ?', hash);
      return null;
    }
    if (now - row.last_seen_at > 60) this.db.run('UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?', now, hash);
    return { hash, userId: row.user_id, csrf: row.csrf, expiresAt: row.expires_at };
  }

  destroy(hash: string): void {
    this.db.run('DELETE FROM sessions WHERE id_hash = ?', hash);
  }

  /** End every session of a user, optionally keeping one (the session that changed the password). */
  destroyForUser(userId: string, exceptHash?: string): void {
    this.db.run('DELETE FROM sessions WHERE user_id = ? AND id_hash != ?', userId, exceptHash ?? '');
  }

  /** End every session of every user (break-glass, docs/OPERATIONS.md). Returns how many ended. */
  destroyAll(): number {
    return this.db.run('DELETE FROM sessions').changes;
  }

  /** Live sessions of one user, or of everyone (`userId` null), most recently used first. */
  list(userId: string | null): (SessionListing & { hash: string })[] {
    const now = nowS();
    const idle = this.idleLimit();
    const rows = userId === null
      ? this.db.all<SessionRow>('SELECT * FROM sessions WHERE expires_at > ? ORDER BY last_seen_at DESC LIMIT 1000', now)
      : this.db.all<SessionRow>('SELECT * FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY last_seen_at DESC LIMIT 1000', userId, now);
    return rows
      .filter((row) => !(idle > 0 && now - row.last_seen_at > idle))
      .map((row) => ({
        hash: row.id_hash,
        id: sessionPublicId(row.id_hash),
        user_id: row.user_id,
        created_at: row.created_at,
        expires_at: row.expires_at,
        last_seen_at: row.last_seen_at,
        ip: row.ip,
        user_agent: row.user_agent,
      }));
  }

  prune(): number {
    const removed = this.db.run('DELETE FROM sessions WHERE expires_at <= ?', nowS()).changes;
    const idle = this.idleLimit();
    return removed + (idle > 0 ? this.db.run('DELETE FROM sessions WHERE last_seen_at < ?', nowS() - idle).changes : 0);
  }
}
