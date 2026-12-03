import { WEBHOOK_LIMITS } from '@moonpie/shared';
import { rateSubject } from '../util/cidr.js';

/**
 * Signed calls a webhook has already taken (docs/WEBHOOKS.md, "Replays"). A signature proves who sent a call, not that
 * it is new: a `moonpie-v1` call can be sent again inside its 5-minute window, and a `sha256-body` call at any time.
 * So each accepted signature is remembered (by a fingerprint of it, never the signature itself) for as long as it
 * would be accepted, and a second call with it starts nothing.
 *
 * A fingerprint is *claimed* when its call passes the signature check, before anything starts, so two copies sent at
 * once cannot both get through; it is *released* when the call ends up not accepted (rate limit, bad JSON, the action
 * could not start), so the sender's honest retry still works. Kept in memory: a restart forgets it (see the docs).
 */
export class SeenSignatures {
  /** Per webhook: fingerprint → when it may be forgotten (epoch ms) and the delivery it started. Insertion ordered. */
  private readonly seen = new Map<string, Map<string, { until: number; deliveryId: string | null }>>();

  constructor(private readonly max: number = WEBHOOK_LIMITS.maxRememberedSignatures) {}

  /** Null when the fingerprint is new (it is now claimed); otherwise the earlier call's delivery (null while pending). */
  claim(webhookId: string, fingerprint: string, rememberS: number, now: number = Date.now()): { deliveryId: string | null } | null {
    let entries = this.seen.get(webhookId);
    if (!entries) {
      entries = new Map();
      this.seen.set(webhookId, entries);
    }
    const known = entries.get(fingerprint);
    if (known && known.until > now) return { deliveryId: known.deliveryId };
    if (known) entries.delete(fingerprint);
    this.sweep(entries, now);
    entries.set(fingerprint, { until: now + rememberS * 1000, deliveryId: null });
    return null;
  }

  /** The claimed call was accepted as this delivery. */
  accept(webhookId: string, fingerprint: string, deliveryId: string): void {
    const entry = this.seen.get(webhookId)?.get(fingerprint);
    if (entry) entry.deliveryId = deliveryId;
  }

  /** The claimed call was not accepted: the same signed call may come again. */
  release(webhookId: string, fingerprint: string): void {
    this.seen.get(webhookId)?.delete(fingerprint);
  }

  forget(webhookId: string): void {
    this.seen.delete(webhookId);
  }

  size(webhookId: string): number {
    return this.seen.get(webhookId)?.size ?? 0;
  }

  private sweep(entries: Map<string, { until: number }>, now: number): void {
    // Oldest first: drop what has expired, then the oldest beyond the cap.
    for (const [fingerprint, entry] of entries) {
      if (entry.until > now && entries.size < this.max) break;
      entries.delete(fingerprint);
    }
  }
}

/**
 * How many refused calls are written to a webhook's delivery log: `perMin` a minute for the webhook, and `perIpMin`
 * a minute from one address (an IPv6 /64 counts as one). A caller spamming bad signatures cannot fill the log; the
 * next refusal that is logged says how many were not.
 */
export class RefusalBudget {
  private readonly windows = new Map<string, { start: number; count: number }>();
  private readonly skipped = new Map<string, number>();

  constructor(
    private readonly perMin: number = WEBHOOK_LIMITS.refusalsLoggedPerMin,
    private readonly perIpMin: number = WEBHOOK_LIMITS.refusalsLoggedPerMinPerIp,
  ) {}

  /** True when this refusal may be logged. `skipped` is how many were not logged since the last one that was. */
  take(webhookId: string, ip: string | null, now: number = Date.now()): { log: boolean; skipped: number } {
    if (this.windows.size > 50_000) this.prune(now);
    const hook = this.window(webhookId, now);
    const byIp = this.window(`${webhookId}|${ip ? rateSubject(ip) : '-'}`, now);
    if (hook.count >= this.perMin || byIp.count >= this.perIpMin) {
      this.skipped.set(webhookId, (this.skipped.get(webhookId) ?? 0) + 1);
      return { log: false, skipped: 0 };
    }
    hook.count += 1;
    byIp.count += 1;
    const skipped = this.skipped.get(webhookId) ?? 0;
    this.skipped.delete(webhookId);
    return { log: true, skipped };
  }

  forget(webhookId: string): void {
    for (const key of this.windows.keys()) if (key === webhookId || key.startsWith(`${webhookId}|`)) this.windows.delete(key);
    this.skipped.delete(webhookId);
  }

  private window(key: string, now: number): { start: number; count: number } {
    let window = this.windows.get(key);
    if (!window || window.start <= now - 60_000) {
      window = { start: now, count: 0 };
      this.windows.set(key, window);
    }
    return window;
  }

  private prune(now: number): void {
    for (const [key, window] of this.windows) if (window.start <= now - 60_000) this.windows.delete(key);
  }
}
