export interface LimitDecision {
  allowed: boolean;
  /** Seconds until the request would be allowed (0 when allowed). */
  retryAfterS: number;
  /** Estimated use in the current window, after this decision. */
  used: number;
}

interface Window {
  /** Index of the current fixed window. */
  index: number;
  current: number;
  previous: number;
}

/**
 * Sliding-window counter: the previous fixed window is weighted by how much of it still overlaps the sliding
 * window. O(1) memory per subject, and no burst of 2x at a window boundary.
 */
export class SlidingWindowLimiter {
  private readonly windows = new Map<string, Window>();

  /** `maxSubjects` bounds the memory a flood of distinct subjects (addresses) can take. */
  constructor(
    readonly windowMs: number = 60_000,
    readonly maxSubjects = 200_000,
  ) {}

  /** Subjects currently tracked. */
  get size(): number {
    return this.windows.size;
  }

  private roll(subject: string, now: number): Window {
    const index = Math.floor(now / this.windowMs);
    let window = this.windows.get(subject);
    if (!window) {
      if (this.windows.size >= this.maxSubjects) {
        // Idle subjects go first; if every subject is live, the oldest entries go (a Map iterates in insertion order).
        this.prune(now);
        for (const stale of this.windows.keys()) {
          if (this.windows.size < this.maxSubjects) break;
          this.windows.delete(stale);
        }
      }
      window = { index, current: 0, previous: 0 };
      this.windows.set(subject, window);
    } else if (window.index !== index) {
      window.previous = window.index === index - 1 ? window.current : 0;
      window.current = 0;
      window.index = index;
    }
    return window;
  }

  private estimate(window: Window, now: number): number {
    const elapsed = (now % this.windowMs) / this.windowMs;
    return window.previous * (1 - elapsed) + window.current;
  }

  /** Current estimated use, without changing it. */
  usage(subject: string, now = Date.now()): number {
    return this.estimate(this.roll(subject, now), now);
  }

  /** Count `cost` against `limit` if it fits. `limit` 0 means unlimited. */
  take(subject: string, limit: number, cost = 1, now = Date.now()): LimitDecision {
    const window = this.roll(subject, now);
    const used = this.estimate(window, now);
    if (limit > 0 && used + cost > limit) return { allowed: false, retryAfterS: this.retryAfter(window, limit, cost, now), used };
    window.current += cost;
    return { allowed: true, retryAfterS: 0, used: used + cost };
  }

  /** Would `cost` fit? Does not count it. Used for token limits, where the cost is only known afterwards. */
  check(subject: string, limit: number, cost = 0, now = Date.now()): LimitDecision {
    const window = this.roll(subject, now);
    const used = this.estimate(window, now);
    if (limit > 0 && used + cost >= limit && used > 0) return { allowed: false, retryAfterS: this.retryAfter(window, limit, cost, now), used };
    return { allowed: true, retryAfterS: 0, used };
  }

  /** Count use unconditionally (tokens spent, failures seen). */
  add(subject: string, cost: number, now = Date.now()): void {
    this.roll(subject, now).current += cost;
  }

  private retryAfter(window: Window, limit: number, cost: number, now: number): number {
    const intoWindow = now % this.windowMs;
    const untilRoll = this.windowMs - intoWindow;
    // Within this window, use only falls as the previous window's weight decays.
    if (window.previous > 0 && window.current + cost <= limit) {
      const neededWeight = (limit - cost - window.current) / window.previous;
      const at = (1 - neededWeight) * this.windowMs;
      if (at > intoWindow && at <= this.windowMs) return Math.max(1, Math.ceil((at - intoWindow) / 1000));
    }
    return Math.max(1, Math.ceil(untilRoll / 1000));
  }

  /** Forget subjects idle for two windows. */
  prune(now = Date.now()): void {
    const index = Math.floor(now / this.windowMs);
    for (const [subject, window] of this.windows) {
      if (window.index < index - 1) this.windows.delete(subject);
    }
  }

  reset(subject: string): void {
    this.windows.delete(subject);
  }
}
