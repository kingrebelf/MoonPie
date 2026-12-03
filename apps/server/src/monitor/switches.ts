import type { MonitorSwitchRow, MonitorSwitchStats, MonitorSwitchesResponse } from '@moonpie/shared';
import type { Database, Row } from '../db/database.js';

/** An unload or eviction counts toward a load when it ended within this long before the load began, on the same GPU. */
const PAIR_WINDOW_S = 300;

const avg = (values: number[]): number | null => (values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : null);

/**
 * Switch-over statistics per model that was loaded. A switch-over is the load plus whatever had to be unloaded or
 * evicted on the same GPU to make room for it. `rows` must be oldest first.
 */
export function switchStats(rows: readonly MonitorSwitchRow[]): MonitorSwitchStats[] {
  const perModel = new Map<string, { loads: number[]; unloads: number[]; totals: number[]; failed: number; last: MonitorSwitchRow; lastTotal: number | null }>();
  /** Unloads and evictions per GPU not yet attributed to a load. */
  const pending = new Map<number | null, MonitorSwitchRow[]>();
  for (const row of rows) {
    if (row.action !== 'load') {
      if (row.ok) pending.set(row.gpu, [...(pending.get(row.gpu) ?? []), row]);
      continue;
    }
    const entry = perModel.get(row.model) ?? { loads: [], unloads: [], totals: [], failed: 0, last: row, lastTotal: null };
    perModel.set(row.model, entry);
    entry.last = row;
    const loadStart = row.time - (row.duration_ms ?? 0) / 1000;
    const freed = (pending.get(row.gpu) ?? []).filter((unload) => unload.time <= row.time && unload.time >= loadStart - PAIR_WINDOW_S && unload.model !== row.model);
    pending.delete(row.gpu);
    if (!row.ok) {
      entry.failed += 1;
      entry.lastTotal = null;
      continue;
    }
    if (row.duration_ms === null) continue;
    const unloadMs = freed.reduce((sum, unload) => sum + (unload.duration_ms ?? 0), 0);
    entry.loads.push(row.duration_ms);
    if (freed.length) entry.unloads.push(unloadMs);
    entry.totals.push(row.duration_ms + unloadMs);
    entry.lastTotal = row.duration_ms + unloadMs;
  }
  return [...perModel.entries()]
    .map(([model, entry]) => ({
      model,
      count: entry.totals.length,
      failed: entry.failed,
      last_at: entry.last.time,
      last_gpu: entry.last.gpu,
      last_cause: entry.last.cause,
      last_ms: entry.lastTotal === null ? null : Math.round(entry.lastTotal),
      avg_ms: avg(entry.totals),
      fastest_ms: entry.totals.length ? Math.round(Math.min(...entry.totals)) : null,
      slowest_ms: entry.totals.length ? Math.round(Math.max(...entry.totals)) : null,
      unload_avg_ms: avg(entry.unloads),
      load_avg_ms: avg(entry.loads),
    }))
    .sort((a, b) => b.last_at - a.last_at);
}

export function switchesReport(db: Database, options: { since: number; limit: number }): MonitorSwitchesResponse {
  const rows = db
    .all<Row & { id: number; time: number; model: string; replica: string | null; gpu: number | null; action: MonitorSwitchRow['action']; cause: string; duration_ms: number | null; ok: number }>(
      'SELECT id, time, model, replica, gpu, action, cause, duration_ms, ok FROM switches WHERE time >= ? ORDER BY id DESC LIMIT 20000',
      options.since,
    )
    .map((row) => ({ ...row, ok: row.ok === 1 }));
  const oldestFirst = [...rows].reverse();
  return { since: options.since, stats: switchStats(oldestFirst), rows: rows.slice(0, options.limit), failed: rows.filter((row) => !row.ok).length };
}
