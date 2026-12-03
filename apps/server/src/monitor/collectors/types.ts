/** State of one collector, shown in `snapshot.health` and watched by the `sensor_stale` alert. */
export interface CollectorHealth {
  ok: boolean;
  /** Why a reading is missing or degraded; null when all is well. */
  note: string | null;
  lastOkAt: number | null;
}

/** Tracks a collector's health. `fail` never throws: a broken sensor is a note, not an exception. */
export class HealthTracker {
  private state: CollectorHealth = { ok: true, note: null, lastOkAt: null };

  ok(now: number, note: string | null = null): void {
    this.state = { ok: true, note, lastOkAt: now };
  }

  fail(note: string): void {
    this.state = { ok: false, note, lastOkAt: this.state.lastOkAt };
  }

  get(): CollectorHealth {
    return this.state;
  }
}

export function round(value: number, digits = 1): number {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

/** Nearest-rank percentile of an unsorted list; null when empty. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[rank] as number;
}
