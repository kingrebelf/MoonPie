import type { MonitorUsageBucket, MonitorUsageCounts, MonitorUsageGroup, MonitorUsageResponse, MonitorUsageRow, UsageRange } from '@moonpie/shared';
import type { Database, Row } from '../db/database.js';
import { LEGACY_USAGE_BUCKET } from '../usage/legacy-import.js';

/** Same ranges and buckets as the legacy "API key and generator usage" panel (of the old Strata dashboard). */
export const USAGE_RANGE_BUCKETS: Record<UsageRange, { buckets: number; seconds: number }> = {
  '1h': { buckets: 60, seconds: 60 },
  '24h': { buckets: 48, seconds: 1800 },
  '7d': { buckets: 42, seconds: 14400 },
  '30d': { buckets: 30, seconds: 86400 },
};

export const zeroCounts = (): MonitorUsageCounts => ({
  requests: 0,
  failed: 0,
  input_tokens: 0,
  cached_tokens: 0,
  output_tokens: 0,
  images: 0,
  cutouts: 0,
  assets_3d: 0,
  sounds: 0,
  videos: 0,
  video_seconds: 0,
  speech: 0,
  jobs: 0,
  generation_seconds: 0,
});

/**
 * What a group of `usage_events` rows of one kind adds. Generators report `jobs: 1` per job and put the
 * kind-specific quantity in `units`: images made for `image`, seconds of footage for `video`.
 * `counted` is `EVENT_COUNTED_SQL` summed: the units of each event, or its jobs when it reported no units.
 */
export const EVENT_COUNTED_SQL = 'SUM(CASE WHEN units > 0 THEN units WHEN failed = 0 THEN jobs ELSE 0 END)';

export function addEvent(into: MonitorUsageCounts, kind: string, row: { n: number; failed: number; prompt: number; cached: number; output: number; jobs: number; units: number; counted: number }): void {
  into.failed += row.failed;
  into.input_tokens += row.prompt;
  into.cached_tokens += row.cached;
  into.output_tokens += row.output;
  into.jobs += row.jobs;
  into.requests += row.n;
  const done = Math.max(0, row.jobs - row.failed);
  switch (kind) {
    case 'image':
      into.images += row.counted;
      break;
    case 'cutout':
      into.cutouts += done;
      break;
    case '3d':
      into.assets_3d += done;
      break;
    case 'sound':
      into.sounds += done;
      break;
    case 'video':
      into.videos += done;
      into.video_seconds += row.units;
      break;
    case 'voice':
    case 'avatar':
      into.speech += done;
      break;
    default:
      break;
  }
}

function addCounts(into: MonitorUsageCounts, from: MonitorUsageCounts): void {
  for (const key of Object.keys(into) as (keyof MonitorUsageCounts)[]) into[key] += from[key];
}

function roundCounts<T extends MonitorUsageCounts>(counts: T): T {
  counts.video_seconds = Math.round(counts.video_seconds * 100) / 100;
  counts.generation_seconds = Math.round(counts.generation_seconds * 100) / 100;
  return counts;
}

const GROUP_COLUMN: Record<MonitorUsageGroup, string> = { key: "COALESCE(key_id, 'session')", model: "COALESCE(model, 'unknown')", kind: 'kind' };

/**
 * The usage table: one row per key, model or kind, with totals and time buckets. Tokens and counts come from
 * `usage_events`; generation time from `requests` (LLM) and `jobs` (generators), which hold the durations.
 */
export function usageReport(db: Database, range: UsageRange, group: MonitorUsageGroup, now: number): MonitorUsageResponse {
  const { buckets, seconds } = USAGE_RANGE_BUCKETS[range];
  const end = Math.floor(now / seconds) * seconds;
  const since = end - (buckets - 1) * seconds;
  const until = end + seconds;
  const column = GROUP_COLUMN[group];
  const rows = new Map<string, { totals: MonitorUsageCounts; byBucket: Map<number, MonitorUsageCounts> }>();
  const target = (id: string, bucket: number): MonitorUsageCounts => {
    let row = rows.get(id);
    if (!row) {
      row = { totals: zeroCounts(), byBucket: new Map() };
      rows.set(id, row);
    }
    let counts = row.byBucket.get(bucket);
    if (!counts) {
      counts = zeroCounts();
      row.byBucket.set(bucket, counts);
    }
    return counts;
  };

  for (const row of db.all<Row & { g: string; kind: string; b: number; n: number; failed: number; prompt: number; cached: number; output: number; jobs: number; units: number; counted: number }>(
    `SELECT ${column} AS g, kind, CAST(time / ? AS INTEGER) * ? AS b, COUNT(*) AS n, SUM(failed) AS failed, SUM(prompt_tokens) AS prompt,
            SUM(cached_tokens) AS cached, SUM(output_tokens) AS output, SUM(jobs) AS jobs, SUM(units) AS units, ${EVENT_COUNTED_SQL} AS counted
     FROM usage_events WHERE time >= ? AND time < ? GROUP BY g, kind, b`,
    seconds,
    seconds,
    since,
    until,
  )) {
    addEvent(target(row.g, row.b), row.kind, row);
  }
  for (const row of db.all<Row & { g: string; b: number; s: number | null }>(
    `SELECT ${column} AS g, CAST(time / ? AS INTEGER) * ? AS b, SUM(duration_ms) / 1000.0 AS s FROM requests WHERE time >= ? AND time < ? GROUP BY g, b`,
    seconds,
    seconds,
    since,
    until,
  )) {
    target(row.g, row.b).generation_seconds += row.s ?? 0;
  }
  for (const row of db.all<Row & { g: string; b: number; s: number | null }>(
    `SELECT ${column} AS g, CAST(finished_at / ? AS INTEGER) * ? AS b, SUM(finished_at - started_at) AS s
     FROM jobs WHERE finished_at >= ? AND finished_at < ? AND started_at IS NOT NULL GROUP BY g, b`,
    seconds,
    seconds,
    since,
    until,
  )) {
    target(row.g, row.b).generation_seconds += row.s ?? 0;
  }
  // Imported history (import-legacy-usage) has no `requests` or `jobs` row: its generation time is on the event.
  for (const row of db.all<Row & { g: string; b: number; s: number | null }>(
    `SELECT ${column} AS g, CAST(time / ? AS INTEGER) * ? AS b, SUM(duration_s) AS s FROM usage_events
     WHERE time >= ? AND time < ? AND import_ref IS NOT NULL AND duration_s > 0 GROUP BY g, b`,
    seconds,
    seconds,
    since,
    until,
  )) {
    target(row.g, row.b).generation_seconds += row.s ?? 0;
  }

  // Every key gets a row, used or not, as the legacy table listed every key.
  const keys = group === 'key'
    ? db.all<Row & { id: string; name: string; enabled: number; legacy: number; last_four: string; created_at: number }>('SELECT id, name, enabled, legacy, last_four, created_at FROM api_keys ORDER BY created_at DESC')
    : [];
  const keyById = new Map(keys.map((key) => [key.id, key]));
  for (const key of keys) if (!rows.has(key.id)) rows.set(key.id, { totals: zeroCounts(), byBucket: new Map() });

  const grand = zeroCounts();
  const out: MonitorUsageRow[] = [];
  for (const [id, row] of rows) {
    const series: MonitorUsageBucket[] = [];
    for (let time = since; time < until; time += seconds) {
      const counts = row.byBucket.get(time) ?? zeroCounts();
      addCounts(row.totals, counts);
      series.push(roundCounts({ time, ...counts }));
    }
    addCounts(grand, row.totals);
    const key = keyById.get(id);
    const base = { id, totals: roundCounts(row.totals), series };
    if (group === 'key') {
      if (id === 'session') out.push({ ...base, label: 'Web UI sessions', type: 'session' });
      else if (id === LEGACY_USAGE_BUCKET && !key) out.push({ ...base, label: 'Before Moon-Pie (imported history)', type: 'api_key', active: false, legacy: true, last_four: '' });
      else out.push({ ...base, label: key?.name ?? 'Deleted key', type: 'api_key', active: key ? key.enabled === 1 : false, legacy: key ? key.legacy === 1 : false, last_four: key?.last_four ?? '' });
    } else out.push({ ...base, label: id, type: group });
  }
  const weight = (row: MonitorUsageRow): number => row.totals.requests + row.totals.jobs;
  out.sort((a, b) => weight(b) - weight(a) || a.label.localeCompare(b.label));
  return { range, group, since, until, bucket_seconds: seconds, totals: roundCounts(grand), rows: out };
}
