import type { Settings } from '@moonpie/shared';
import type { Database } from '../db/database.js';
import { SlidingWindowLimiter } from '../ratelimit/limiter.js';
import { rateSubject } from '../util/cidr.js';
import { nowS } from '../util/misc.js';

interface Failures {
  count: number;
  lockedUntil: number;
  lastFailure: number;
}

/** Where the addresses a user signed in from are kept, so they are still known after a restart. */
export interface KnownAddressStore {
  /** The user's addresses (rate subjects), most recent last; null when there is no such user. */
  load(username: string): string[] | null;
  /** Note a successful sign-in from `subject`, keeping the user's most recent `keep`. */
  remember(username: string, subject: string, keep: number): void;
}

/** `login_known_addresses` in the database, keyed by user id (a deleted user takes its rows along). */
export function knownAddressesIn(db: Database): KnownAddressStore {
  const userId = (username: string): string | null => db.get<{ id: string }>('SELECT id FROM users WHERE username = ? COLLATE NOCASE', username)?.id ?? null;
  return {
    load(username) {
      const id = userId(username);
      if (!id) return null;
      return db.all<{ subject: string }>('SELECT subject FROM login_known_addresses WHERE user_id = ? ORDER BY last_at ASC', id).map((row) => row.subject);
    },
    remember(username, subject, keep) {
      const id = userId(username);
      if (!id) return;
      db.transaction(() => {
        db.run('INSERT INTO login_known_addresses (user_id, subject, last_at) VALUES (?, ?, ?) ON CONFLICT(user_id, subject) DO UPDATE SET last_at = excluded.last_at', id, subject, nowS());
        db.run('DELETE FROM login_known_addresses WHERE user_id = ? AND subject NOT IN (SELECT subject FROM login_known_addresses WHERE user_id = ? ORDER BY last_at DESC LIMIT ?)', id, id, keep);
      });
    },
  };
}

/**
 * Login protection: an attempt rate per address and for the whole server, and a lockout per username after repeated
 * failures.
 *
 * A plain per-username lockout lets anyone who knows (or guesses) the owner's username keep the owner out for good
 * with a handful of wrong passwords every few minutes. So an address the user has signed in from before is counted
 * on its own: failures from elsewhere do not lock it out, and its own failures lock only itself. The known addresses are kept in
 * the database (`KnownAddressStore`) when one is given, so a restart does not hand the lockout back to a stranger;
 * the failure counters stay in memory.
 */
export class LoginThrottle {
  private readonly attempts = new SlidingWindowLimiter(60_000);
  private readonly allAttempts = new SlidingWindowLimiter(60_000);
  private readonly failures = new Map<string, Failures>();
  /** Per username: addresses a sign-in succeeded from, most recent last. */
  private readonly known = new Map<string, string[]>();
  /** Login attempts per minute from one address. */
  static readonly ATTEMPTS_PER_MINUTE = 10;
  /**
   * Login attempts per minute from all addresses together. Every attempt costs one scrypt (32 MiB, a thread of the
   * pool for about 100 ms): without a ceiling a spread-out flood would stall file and DNS work for everyone.
   */
  static readonly SERVER_ATTEMPTS_PER_MINUTE = 240;
  static readonly KNOWN_ADDRESSES = 8;

  constructor(
    private readonly settings: () => Settings,
    private readonly store: KnownAddressStore | null = null,
  ) {}

  /** The user's known addresses, read from the store the first time (only for users that exist: no cache of guesses). */
  private knownOf(name: string): string[] | undefined {
    const cached = this.known.get(name);
    if (cached || !this.store) return cached;
    let loaded: string[] | null = null;
    try {
      loaded = this.store.load(name);
    } catch {
      // Without the table (an old database in a tool) the address is simply not known.
    }
    if (!loaded) return undefined;
    const addresses = loaded.slice(-LoginThrottle.KNOWN_ADDRESSES);
    this.known.set(name, addresses);
    return addresses;
  }

  /**
   * Has the user signed in from this address before (SEC-F03 notice, SEC-F09 alert)? Null when no address is known
   * for the user at all (a first sign-in, or an account older than the list), so a first sign-in is not "new".
   */
  knownAddress(username: string, ip: string): boolean | null {
    const known = this.knownOf(username.toLowerCase());
    if (!known || known.length === 0) return null;
    return known.includes(rateSubject(ip));
  }

  /** Seconds to wait, or 0 when this address may try now. Counts the attempt. */
  attemptDelay(ip: string, now = Date.now()): number {
    const decision = this.attempts.take(rateSubject(ip), LoginThrottle.ATTEMPTS_PER_MINUTE, 1, now);
    if (!decision.allowed) return decision.retryAfterS;
    const all = this.allAttempts.take('all', LoginThrottle.SERVER_ATTEMPTS_PER_MINUTE, 1, now);
    return all.allowed ? 0 : all.retryAfterS;
  }

  /** The counter a (username, address) pair falls under: its own when the address is known for the user, else the shared one. */
  private bucket(username: string, ip: string | undefined): string {
    const name = username.toLowerCase();
    const subject = ip === undefined ? null : rateSubject(ip);
    return subject !== null && this.knownOf(name)?.includes(subject) ? `${name}\n${subject}` : name;
  }

  /** Seconds the username stays locked for this address, or 0. */
  lockedFor(username: string, ip?: string, now = Date.now()): number {
    const entry = this.failures.get(this.bucket(username, ip));
    if (!entry || entry.lockedUntil <= now) return 0;
    return Math.ceil((entry.lockedUntil - now) / 1000);
  }

  /** Record a failed login. Returns true when this failure locked the account (for this address). */
  fail(username: string, ip?: string, now = Date.now()): boolean {
    const { lockout_threshold: threshold, lockout_s: lockoutS } = this.settings().auth;
    const name = this.bucket(username, ip);
    let entry = this.failures.get(name);
    // Failures older than the lockout period no longer count toward the threshold.
    if (!entry || now - entry.lastFailure > lockoutS * 1000) entry = { count: 0, lockedUntil: 0, lastFailure: now };
    entry.count += 1;
    entry.lastFailure = now;
    const locked = entry.count >= threshold;
    if (locked) {
      entry.lockedUntil = now + lockoutS * 1000;
      entry.count = 0;
    }
    this.failures.set(name, entry);
    if (this.failures.size > 10_000) this.prune(now);
    return locked;
  }

  succeed(username: string, ip?: string): void {
    const name = username.toLowerCase();
    this.failures.delete(this.bucket(username, ip));
    if (ip === undefined) {
      this.failures.delete(name);
      return;
    }
    const subject = rateSubject(ip);
    const addresses = (this.knownOf(name) ?? []).filter((address) => address !== subject);
    addresses.push(subject);
    this.known.set(name, addresses.slice(-LoginThrottle.KNOWN_ADDRESSES));
    try {
      this.store?.remember(name, subject, LoginThrottle.KNOWN_ADDRESSES);
    } catch {
      // A failed write costs only the memory across a restart; never the sign-in.
    }
    // Usernames are few (they must exist to succeed), so this map stays small; cap it anyway.
    if (this.known.size > 10_000) this.known.delete(this.known.keys().next().value as string);
  }

  private prune(now: number): void {
    const horizon = this.settings().auth.lockout_s * 1000;
    for (const [name, entry] of this.failures) {
      if (entry.lockedUntil <= now && now - entry.lastFailure > horizon) this.failures.delete(name);
    }
    // Still full of live entries (a flood of distinct usernames): drop the oldest.
    for (const name of this.failures.keys()) {
      if (this.failures.size <= 10_000) break;
      this.failures.delete(name);
    }
  }
}
