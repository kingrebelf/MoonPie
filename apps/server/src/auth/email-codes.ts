import { randomInt } from 'node:crypto';
import { EMAIL_CODE_ALPHABET, EMAIL_CODE_LENGTH, EMAIL_CODE_TTL_MIN } from '@moonpie/shared';
import type { Secrets } from '../config/secrets.js';
import type { Database } from '../db/database.js';
import { randomId, randomToken } from '../util/crypto.js';
import { nowS } from '../util/misc.js';

export type CodePurpose = 'email_verify' | 'recovery';

interface CodeRow {
  id: string;
  user_id: string;
  purpose: CodePurpose;
  email: string;
  code_hash: string;
  token_hash: string;
  attempts: number;
  created_at: number;
  expires_at: number;
  used_at: number | null;
  [key: string]: unknown;
}

export interface IssuedCode {
  id: string;
  /** Eight symbols of `EMAIL_CODE_ALPHABET` (40 bits), for typing; mails show it as `XXXX-XXXX`. */
  code: string;
  /** For the link. */
  token: string;
  expiresAt: number;
}

export interface ActiveCode {
  id: string;
  userId: string;
  email: string;
  expiresAt: number;
}

export type CodeCheck = { ok: true; code: ActiveCode } | { ok: false; reason: 'none' | 'wrong' | 'expired' | 'used' | 'too_many_attempts' };

/** A code to type: `EMAIL_CODE_LENGTH` symbols of `EMAIL_CODE_ALPHABET`, uniformly random (32 symbols: no bias). */
export function randomCode(): string {
  let code = '';
  for (let i = 0; i < EMAIL_CODE_LENGTH; i += 1) code += EMAIL_CODE_ALPHABET[randomInt(0, EMAIL_CODE_ALPHABET.length)];
  return code;
}

/**
 * One-time codes sent by email: an 8-character code to type (`randomCode`) and a long token for the link, valid `EMAIL_CODE_TTL_MIN`
 * minutes, used once. Only keyed hashes are stored (`Secrets.mac`). A new code for the same user and purpose
 * replaces the older ones, and a code takes `MAX_ATTEMPTS` wrong guesses before it is void.
 */
export class EmailCodes {
  static readonly TTL_S = EMAIL_CODE_TTL_MIN * 60;
  static readonly MAX_ATTEMPTS = 5;

  constructor(
    private readonly db: Database,
    private readonly secrets: Secrets,
  ) {}

  issue(userId: string, purpose: CodePurpose, email: string): IssuedCode {
    const code = randomCode();
    const token = randomToken(32);
    const id = `ac_${randomId(16)}`;
    const now = nowS();
    const expiresAt = now + EmailCodes.TTL_S;
    this.db.transaction(() => {
      // Only the newest code of a kind is live: a resend voids the one before it.
      this.db.run('UPDATE auth_codes SET used_at = ? WHERE user_id = ? AND purpose = ? AND used_at IS NULL', now, userId, purpose);
      this.db.run(
        'INSERT INTO auth_codes (id, user_id, purpose, email, code_hash, token_hash, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)',
        id, userId, purpose, email, this.secrets.mac(`${id}:${code}`), this.secrets.mac(`token:${token}`), now, expiresAt,
      );
    });
    return { id, code, token, expiresAt };
  }

  /** When the user was last sent a code of this kind (epoch seconds), or null. */
  lastIssuedAt(userId: string, purpose: CodePurpose): number | null {
    return this.db.get<{ t: number | null }>('SELECT MAX(created_at) AS t FROM auth_codes WHERE user_id = ? AND purpose = ?', userId, purpose)?.t ?? null;
  }

  /** Codes of this kind sent to the user since `sinceS`. */
  countSince(userId: string, purpose: CodePurpose, sinceS: number): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM auth_codes WHERE user_id = ? AND purpose = ? AND created_at >= ?', userId, purpose, sinceS)?.n ?? 0;
  }

  /**
   * Wrong guesses (and wrong second factors) counted against this user's codes of this kind created since `sinceS`.
   * Kept in the database, so a restart does not reset it.
   */
  failuresSince(userId: string, purpose: CodePurpose, sinceS: number): number {
    return this.db.get<{ n: number | null }>('SELECT SUM(attempts) AS n FROM auth_codes WHERE user_id = ? AND purpose = ? AND created_at >= ?', userId, purpose, sinceS)?.n ?? 0;
  }

  /** The pending address (email_verify) of the user's live code, if any. */
  pending(userId: string, purpose: CodePurpose): ActiveCode | null {
    const row = this.db.get<CodeRow>('SELECT * FROM auth_codes WHERE user_id = ? AND purpose = ? AND used_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 1', userId, purpose, nowS());
    return row ? { id: row.id, userId: row.user_id, email: row.email, expiresAt: row.expires_at } : null;
  }

  /**
   * Check the typed code (canonical form, `normalizeEmailCode`) against the user's live code of this kind. A wrong guess counts against the code; the
   * code is not used up here (`consume` does that once everything else the step needs is right).
   */
  checkCode(userId: string, purpose: CodePurpose, code: string): CodeCheck {
    const row = this.db.get<CodeRow>('SELECT * FROM auth_codes WHERE user_id = ? AND purpose = ? ORDER BY created_at DESC LIMIT 1', userId, purpose);
    if (!row) return { ok: false, reason: 'none' };
    const state = this.state(row);
    if (state) return { ok: false, reason: state };
    if (this.secrets.mac(`${row.id}:${code}`) !== row.code_hash) {
      this.db.run('UPDATE auth_codes SET attempts = attempts + 1 WHERE id = ?', row.id);
      return { ok: false, reason: row.attempts + 1 >= EmailCodes.MAX_ATTEMPTS ? 'too_many_attempts' : 'wrong' };
    }
    return { ok: true, code: { id: row.id, userId: row.user_id, email: row.email, expiresAt: row.expires_at } };
  }

  /** Check the link token. The token itself names the user and the kind. */
  checkToken(purpose: CodePurpose, token: string): CodeCheck {
    const row = this.db.get<CodeRow>('SELECT * FROM auth_codes WHERE token_hash = ? AND purpose = ?', this.secrets.mac(`token:${token}`), purpose);
    if (!row) return { ok: false, reason: 'none' };
    const state = this.state(row);
    if (state) return { ok: false, reason: state };
    return { ok: true, code: { id: row.id, userId: row.user_id, email: row.email, expiresAt: row.expires_at } };
  }

  /** Count a failed step taken with a code that was itself right (a wrong second factor in recovery). */
  strike(id: string): void {
    this.db.run('UPDATE auth_codes SET attempts = attempts + 1 WHERE id = ?', id);
  }

  /** Use a code up. False when it was used (or voided) in the meantime. */
  consume(id: string): boolean {
    return this.db.run('UPDATE auth_codes SET used_at = ? WHERE id = ? AND used_at IS NULL', nowS(), id).changes === 1;
  }

  /** Void every live code of a user (a password reset, a removed address). */
  voidAll(userId: string, purpose?: CodePurpose): void {
    if (purpose) this.db.run('UPDATE auth_codes SET used_at = ? WHERE user_id = ? AND purpose = ? AND used_at IS NULL', nowS(), userId, purpose);
    else this.db.run('UPDATE auth_codes SET used_at = ? WHERE user_id = ? AND used_at IS NULL', nowS(), userId);
  }

  /** Forget codes older than a day. */
  prune(): number {
    return this.db.run('DELETE FROM auth_codes WHERE expires_at < ?', nowS() - 86_400).changes;
  }

  private state(row: CodeRow): 'used' | 'expired' | 'too_many_attempts' | null {
    if (row.used_at !== null) return 'used';
    if (row.expires_at <= nowS()) return 'expired';
    if (row.attempts >= EmailCodes.MAX_ATTEMPTS) return 'too_many_attempts';
    return null;
  }
}
