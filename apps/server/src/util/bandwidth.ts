import type { BandwidthStatus } from '@moonpie/shared';

/**
 * One budget for all of Moon-Pie's own bulk downloads (model library, Hugging Face): at most `bps` bytes per second
 * together, so a big download never fills the home line and starves the Cloudflare tunnel (the 2026-11-29 outage).
 *
 * A reservation bucket: `reserve(bytes)` books the bytes and answers how long (ms) the caller should pause before it
 * reads more. Readers pause their stream for that long, which backs TCP off at the sender. No timers of its own.
 */
export class BandwidthGuard {
  /** When (ms) the bytes booked so far have been "paid for" at the current rate. */
  private paidUntil = 0;
  private readonly recent: { at: number; bytes: number }[] = [];
  private active = 0;

  constructor(
    private readonly limits: () => { bps: number; connections: number },
    private readonly now: () => number = Date.now,
  ) {}

  /** Pause (ms) owed after taking `bytes`. 0 when there is no cap. */
  reserve(bytes: number): number {
    const at = this.now();
    this.recent.push({ at, bytes });
    while (this.recent.length && at - (this.recent[0] as { at: number }).at > 5000) this.recent.shift();
    const { bps } = this.limits();
    if (!bps || bps <= 0) return 0;
    // Idle time is not banked beyond a quarter second of burst.
    this.paidUntil = Math.max(this.paidUntil, at - 250) + (bytes / bps) * 1000;
    return Math.max(0, Math.round(this.paidUntil - at));
  }

  /** A download starts holding a connection; call the returned function when it ends. */
  hold(): () => void {
    this.active += 1;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.active -= 1;
    };
  }

  /** Connections still free under the cap. */
  freeConnections(): number {
    return Math.max(0, this.limits().connections - this.active);
  }

  status(): BandwidthStatus {
    const at = this.now();
    const window = this.recent.filter((entry) => at - entry.at <= 5000);
    const bytes = window.reduce((sum, entry) => sum + entry.bytes, 0);
    const { bps, connections } = this.limits();
    return { limit_bps: bps, max_connections: connections, current_bps: Math.round(bytes / 5), active: this.active };
  }
}

/** `settings.models.download_max_mb_s` in bytes per second (MB = 10^6 bytes, as line speeds are quoted). */
export function bandwidthLimits(models: { download_max_mb_s: number; download_max_connections: number }): { bps: number; connections: number } {
  return { bps: Math.round(models.download_max_mb_s * 1_000_000), connections: models.download_max_connections };
}

/** Hugging Face client settings for worker processes: few parallel range requests, no hf_transfer. */
export function hfDownloadEnv(models: { download_max_connections: number }): Record<string, string> {
  const n = String(Math.max(1, models.download_max_connections));
  return {
    HF_HUB_ENABLE_HF_TRANSFER: '0',
    HF_XET_HIGH_PERFORMANCE: '0',
    HF_XET_NUM_CONCURRENT_RANGE_GETS: n,
    HF_XET_MAX_CONCURRENT_DOWNLOADS: n,
    HF_HUB_DOWNLOAD_MAX_WORKERS: n,
  };
}

const guards = new WeakMap<object, BandwidthGuard>();

/** The one guard of a server (keyed by its config store), shared by every downloader and reported by the watchdog. */
export function bandwidthGuard(config: { settings: { models: { download_max_mb_s: number; download_max_connections: number } } }): BandwidthGuard {
  let guard = guards.get(config);
  if (!guard) {
    guard = new BandwidthGuard(() => bandwidthLimits(config.settings.models));
    guards.set(config, guard);
  }
  return guard;
}
