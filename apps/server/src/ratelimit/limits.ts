import type { ApiKey, Settings, UserLimits } from '@moonpie/shared';
import { ApiError } from '../http/errors.js';
import { rateSubject } from '../util/cidr.js';
import { SlidingWindowLimiter } from './limiter.js';

/**
 * The three rate-limit levels of ARCHITECTURE section 13: per IP before auth, per key, and global.
 * Limits are read from live settings on every call, so edits apply at once.
 */
export class RateLimits {
  private readonly ip = new SlidingWindowLimiter();
  private readonly authFailures = new SlidingWindowLimiter();
  private readonly keyRequests = new SlidingWindowLimiter();
  private readonly keyTokens = new SlidingWindowLimiter();
  private readonly global = new SlidingWindowLimiter();
  private readonly accountRequests = new SlidingWindowLimiter();
  private readonly accountTokens = new SlidingWindowLimiter();
  private readonly pruneTimer: NodeJS.Timeout;

  constructor(private readonly settings: () => Settings) {
    this.pruneTimer = setInterval(() => this.prune(), 120_000);
    this.pruneTimer.unref();
  }

  /** Level 1: every request, before any credential is looked at. */
  checkIp(address: string): void {
    const ip = rateSubject(address);
    const limits = this.settings().limits;
    if (this.authFailures.usage(ip) >= limits.ip_auth_failures_per_min) {
      throw new ApiError(429, 'rate_limited', 'too many failed credentials from this address; wait and try again', { retryAfterS: 60 });
    }
    const decision = this.ip.take(ip, limits.ip_rpm);
    if (!decision.allowed) {
      throw new ApiError(429, 'rate_limited', 'too many requests from this address', { retryAfterS: decision.retryAfterS });
    }
  }

  noteAuthFailure(address: string): void {
    this.authFailures.add(rateSubject(address), 1);
  }

  /** Level 2: the key's own requests per minute and tokens per minute. */
  checkKey(key: ApiKey): void {
    const requests = this.keyRequests.take(key.id, key.rpm);
    if (!requests.allowed) {
      throw new ApiError(429, 'rate_limited', `this key is limited to ${key.rpm} requests per minute`, { retryAfterS: requests.retryAfterS });
    }
    const tokens = this.keyTokens.check(key.id, key.tpm);
    if (!tokens.allowed) {
      throw new ApiError(429, 'rate_limited', `this key is limited to ${key.tpm} tokens per minute`, { retryAfterS: tokens.retryAfterS });
    }
  }

  /** Tokens are known only when a request ends; they count against the minute they were reported in. */
  noteTokens(keyId: string, tokens: number): void {
    if (tokens > 0) this.keyTokens.add(keyId, tokens);
  }

  /**
   * An account's own limits (docs/ACCOUNTS.md): its generation requests per minute and tokens per minute, counted over
   * its web sessions and every key it made together. Checked on generation routes only (the UI's own reads are free).
   */
  checkAccount(userId: string, limits: Pick<UserLimits, 'rpm' | 'tpm'>): void {
    if (limits.rpm <= 0 && limits.tpm <= 0) return;
    const requests = this.accountRequests.take(userId, limits.rpm);
    if (!requests.allowed) {
      throw new ApiError(429, 'rate_limited', `your account is limited to ${limits.rpm} requests per minute`, { retryAfterS: requests.retryAfterS });
    }
    const tokens = this.accountTokens.check(userId, limits.tpm);
    if (!tokens.allowed) {
      throw new ApiError(429, 'rate_limited', `your account is limited to ${limits.tpm} tokens per minute`, { retryAfterS: tokens.retryAfterS });
    }
  }

  noteAccountTokens(userId: string, tokens: number): void {
    if (tokens > 0) this.accountTokens.add(userId, tokens);
  }

  /** Level 3: all generation requests together. */
  checkGlobal(): void {
    const decision = this.global.take('all', this.settings().limits.global_rpm);
    if (!decision.allowed) {
      throw new ApiError(429, 'rate_limited', 'the server is at its global request limit', { retryAfterS: decision.retryAfterS });
    }
  }

  private prune(): void {
    for (const limiter of [this.ip, this.authFailures, this.keyRequests, this.keyTokens, this.global, this.accountRequests, this.accountTokens]) limiter.prune();
  }

  close(): void {
    clearInterval(this.pruneTimer);
  }
}
