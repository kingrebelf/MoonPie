import type { Settings } from '@moonpie/shared';
import { ApiError } from '../http/errors.js';
import { rateSubject } from '../util/cidr.js';

/** How long a refused client is told to wait: a slot frees when a stream closes, not when a window rolls. */
const RETRY_AFTER_S = 5;

/**
 * Bounds the long-lived connections (server-sent event streams and WebSockets) a caller holds open at once: per
 * credential (`key:<id>`, `user:<id>`) and per client address (an IPv6 /64 counts as one, as in the rate limits).
 * Requests are bounded by rates; a stream costs a socket, a subscription and a heartbeat for as long as the client
 * likes, so it is bounded by count. Limits are read from live settings on every call; 0 means unlimited.
 *
 * HTTP routes do not call this: they set `stream: true` on their `RouteDef` and the HTTP front takes the slot
 * after authentication and gives it back when the response closes. Upgrade handlers call `acquire` themselves and
 * release on the socket's `close`.
 */
export class StreamLimiter {
  private readonly open = new Map<string, number>();

  constructor(private readonly settings: () => Settings) {}

  /**
   * Take one slot for `credential` (null: a caller without one, counted by address only) from `address`, or throw
   * the 429 to answer with. Returns the release function; calling it more than once is harmless.
   */
  acquire(credential: string | null, address: string): () => void {
    const limits = this.settings().limits;
    const ip = `ip:${rateSubject(address)}`;
    if (credential && limits.streams_per_credential > 0 && this.count(credential) >= limits.streams_per_credential) {
      throw new ApiError(429, 'rate_limited', `too many streams are open with this credential (limit ${limits.streams_per_credential}); close one and try again`, { retryAfterS: RETRY_AFTER_S });
    }
    if (limits.streams_per_ip > 0 && this.count(ip) >= limits.streams_per_ip) {
      throw new ApiError(429, 'rate_limited', `too many streams are open from this address (limit ${limits.streams_per_ip}); close one and try again`, { retryAfterS: RETRY_AFTER_S });
    }
    const subjects = credential ? [credential, ip] : [ip];
    for (const subject of subjects) this.open.set(subject, this.count(subject) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const subject of subjects) {
        const left = this.count(subject) - 1;
        if (left > 0) this.open.set(subject, left);
        else this.open.delete(subject);
      }
    };
  }

  /** Streams open for one subject: `key:<id>`, `user:<id>` or `ip:<address or /64>`. */
  count(subject: string): number {
    return this.open.get(subject) ?? 0;
  }

  /** Open streams by subject, for diagnostics. A stream with a credential appears under both of its subjects. */
  snapshot(): Record<string, number> {
    return Object.fromEntries(this.open);
  }
}
