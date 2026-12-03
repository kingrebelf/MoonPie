import type { MonitorErrors } from '@moonpie/shared';
import type { RouteDef } from '../../http/registry.js';

interface Counts {
  requests: number;
  e4: number;
  e5: number;
  r429: number;
}

const zero = (): Counts => ({ requests: 0, e4: 0, e5: 0, r429: 0 });

/**
 * Counts finished requests per route and status class. The server core has no response hook for extensions, so the
 * monitor wraps each registered handler and reads the status when the response closes. Requests rejected before a
 * handler runs (bad credentials, IP rate limit) never reach a handler: those are counted from the audit log and by
 * `RateLimitCounter`.
 */
export class RouteStats {
  /** minute (epoch / 60) -> route -> counts. Six minutes are kept. */
  private readonly minutes = new Map<number, Map<string, Counts>>();
  readonly totals = new Map<string, Counts>();
  private wrapped = new WeakSet<RouteDef>();

  constructor(private readonly now: () => number = () => Date.now() / 1000) {}

  record(route: string, status: number): void {
    const minute = Math.floor(this.now() / 60);
    let bucket = this.minutes.get(minute);
    if (!bucket) {
      bucket = new Map();
      this.minutes.set(minute, bucket);
      for (const key of this.minutes.keys()) if (key < minute - 6) this.minutes.delete(key);
    }
    for (const map of [bucket, this.totals]) {
      const counts = map.get(route) ?? zero();
      counts.requests += 1;
      if (status === 429) counts.r429 += 1;
      if (status >= 500) counts.e5 += 1;
      else if (status >= 400) counts.e4 += 1;
      map.set(route, counts);
    }
  }

  /** Wrap every route's handler once. The wrapper adds one listener and changes nothing about the response. */
  instrument(defs: readonly RouteDef[], skip: (def: RouteDef) => boolean = () => false): void {
    for (const def of defs) {
      if (this.wrapped.has(def) || skip(def)) continue;
      this.wrapped.add(def);
      const inner = def.handler;
      const route = `${def.method} ${def.path}`;
      def.handler = (rc) => {
        try {
          rc.reply.raw.once('close', () => this.record(route, rc.reply.raw.statusCode));
        } catch {
          // Counting must never break a request.
        }
        return inner(rc);
      };
    }
  }

  /** The last five whole minutes plus the current one. */
  window(): { errors: MonitorErrors; rateLimited: number } {
    const merged = new Map<string, Counts>();
    const minute = Math.floor(this.now() / 60);
    for (const [key, bucket] of this.minutes) {
      if (key < minute - 5) continue;
      for (const [route, counts] of bucket) {
        const sum = merged.get(route) ?? zero();
        sum.requests += counts.requests;
        sum.e4 += counts.e4;
        sum.e5 += counts.e5;
        sum.r429 += counts.r429;
        merged.set(route, sum);
      }
    }
    let requests = 0;
    let errors = 0;
    let rateLimited = 0;
    const byRoute: MonitorErrors['by_route'] = [];
    for (const [route, counts] of merged) {
      requests += counts.requests;
      errors += counts.e4 + counts.e5;
      rateLimited += counts.r429;
      if (counts.e4 + counts.e5 > 0) byRoute.push({ route, requests: counts.requests, errors_4xx: counts.e4, errors_5xx: counts.e5 });
    }
    byRoute.sort((a, b) => b.errors_5xx - a.errors_5xx || b.errors_4xx - a.errors_4xx);
    return { errors: { by_route: byRoute.slice(0, 20), requests_5m: requests, errors_5m: errors }, rateLimited };
  }
}

/**
 * Counts 429s thrown by the rate limiter (per IP, per key, global). Those are thrown before a route handler runs, so
 * `RouteStats` cannot see them. The limiter's check methods are wrapped in place; behaviour is unchanged.
 */
export class RateLimitCounter {
  total = 0;
  private readonly minutes = new Map<number, number>();

  constructor(private readonly now: () => number = () => Date.now() / 1000) {}

  hit(): void {
    this.total += 1;
    const minute = Math.floor(this.now() / 60);
    this.minutes.set(minute, (this.minutes.get(minute) ?? 0) + 1);
    for (const key of this.minutes.keys()) if (key < minute - 6) this.minutes.delete(key);
  }

  last5m(): number {
    const minute = Math.floor(this.now() / 60);
    let sum = 0;
    for (const [key, count] of this.minutes) if (key >= minute - 5) sum += count;
    return sum;
  }

  /** Wrap `checkIp`, `checkKey` and `checkGlobal` of a limiter object. Returns a function that undoes it. */
  instrument(limits: object): () => void {
    const target = limits as Record<string, unknown>;
    const restore: (() => void)[] = [];
    for (const name of ['checkIp', 'checkKey', 'checkGlobal']) {
      const original = target[name];
      if (typeof original !== 'function') continue;
      const counter = this;
      target[name] = function wrapped(this: unknown, ...args: unknown[]): unknown {
        try {
          return (original as (...a: unknown[]) => unknown).apply(this, args);
        } catch (error) {
          if ((error as { status?: number } | null)?.status === 429) counter.hit();
          throw error;
        }
      };
      const own = Object.hasOwn(target, name);
      restore.push(() => {
        if (own) target[name] = original;
        else delete target[name];
      });
    }
    return () => restore.forEach((undo) => undo());
  }
}
