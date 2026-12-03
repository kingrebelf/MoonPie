import type { MetricDef, MonitorSeriesLine, MonitorSeriesResponse, MonitorSeriesTier } from '@moonpie/shared';
import type { Database, Param, Row } from '../db/database.js';
import { decodeLabels, encodeLabels } from './catalogue.js';
import type { MetricPoint } from './hooks.js';
import { WATERMARK_1H, WATERMARK_1M, insertSamples, pruneMetrics, readWatermark, rollupMetrics, type Retention, type SampleRow } from './metrics-writer.js';

export type { Retention } from './metrics-writer.js';

/** Points as the writer stores them: metric, canonical label text, value. */
export function sampleRows(points: readonly MetricPoint[]): SampleRow[] {
  return points.map((point) => [point.metric, encodeLabels(point.labels), point.value] as const);
}

export const DEFAULT_RETENTION: Retention = { rawS: 24 * 3600, minuteS: 30 * 86400, hourS: 365 * 86400 };

export class SeriesError extends Error {}

export interface SeriesQuery {
  metrics: string[];
  /** Only series whose labels include all of these. */
  labels?: Record<string, string>;
  from: number;
  to: number;
  /** Seconds per point; chosen automatically (about 240 points) when absent. */
  step?: number;
}

const MAX_POINTS = 2000;

/**
 * Storage for metric samples: raw rows (24 h), 1-minute rollups (30 days) and 1-hour rollups (a year), each with
 * count, sum, min, max and last. It lives in its own SQLite file (`db/metrics.sqlite`, schema in `metrics-db.ts`).
 * Every method takes `now` so tests can run a year in a second.
 */
export class MetricStore {
  /** `db` is the metrics database (`openMetricsDb`), not the server's main one. */
  constructor(
    private readonly db: Database,
    private retention: Retention = DEFAULT_RETENTION,
  ) {}

  setRetention(retention: Retention): void {
    this.retention = retention;
  }

  get retentionNow(): Retention {
    return this.retention;
  }

  /**
   * Store one batch of points taken at `time`, in a single transaction, on this connection. The running server sends
   * its batches to the writer thread instead (`MetricsWriter`); this is the same SQL for tests and for the fallback.
   */
  insert(time: number, points: readonly MetricPoint[]): void {
    insertSamples(this.db.raw, time, sampleRows(points));
  }

  private watermark(key: string): number | null {
    return readWatermark(this.db.raw, key);
  }

  /** See `rollupMetrics`. */
  rollup(now: number): { minutes: number; hours: number } {
    return rollupMetrics(this.db.raw, now);
  }

  /** See `pruneMetrics`. */
  prune(now: number, maxSpanS = Infinity): { raw: number; minute: number; hour: number; more: boolean } {
    return pruneMetrics(this.db.raw, now, this.retention, maxSpanS);
  }

  /**
   * The label sets a metric has in a table. A recursive "skip scan" over the primary key: one index seek per label
   * set, however many rows there are.
   */
  private labelSets(table: string, metric: string): string[] {
    return this.db
      .all<{ labels: string }>(
        `WITH RECURSIVE l(labels) AS (
           SELECT MIN(labels) FROM ${table} WHERE metric = ?1
           UNION ALL
           SELECT (SELECT MIN(labels) FROM ${table} WHERE metric = ?1 AND labels > l.labels) FROM l WHERE l.labels IS NOT NULL
         ) SELECT labels FROM l WHERE labels IS NOT NULL`,
        metric,
      )
      .map((row) => row.labels);
  }

  counts(): { raw: number; minute: number; hour: number } {
    const n = (table: string): number => this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)?.n ?? 0;
    return { raw: n('metric_samples'), minute: n('metric_rollup_1m'), hour: n('metric_rollup_1h') };
  }

  /**
   * Pick the tier and step for a range. Raw samples serve steps under a minute while the range is inside the raw
   * retention; 1-minute rollups serve steps under an hour inside theirs; everything else comes from 1-hour rollups.
   */
  plan(query: { from: number; to: number; step?: number }, now: number): { tier: MonitorSeriesTier; step: number } {
    const range = query.to - query.from;
    let step = Math.max(1, query.step ?? range / 240, range / MAX_POINTS);
    const slack = 120;
    let tier: MonitorSeriesTier;
    if (step < 60 && query.from >= now - this.retention.rawS - slack) tier = 'raw';
    else if (step < 3600 && query.from >= now - this.retention.minuteS - slack) tier = '1m';
    else tier = '1h';
    const unit = tier === 'raw' ? 1 : tier === '1m' ? 60 : 3600;
    step = Math.max(unit, Math.ceil(step / unit) * unit);
    return { tier, step };
  }

  /** Downsampled series for charts. Throws `SeriesError` for input a client got wrong. */
  series(query: SeriesQuery, catalogue: readonly MetricDef[], now: number): MonitorSeriesResponse {
    if (query.metrics.length === 0) throw new SeriesError('metric is required');
    if (query.metrics.length > 16) throw new SeriesError('at most 16 metrics per request');
    const defs = new Map(catalogue.map((def) => [def.name, def]));
    for (const metric of query.metrics) if (!defs.has(metric)) throw new SeriesError(`unknown metric: ${metric}`);
    if (!Number.isFinite(query.from) || !Number.isFinite(query.to)) throw new SeriesError('from and to must be numbers (epoch seconds)');
    if (query.to <= query.from) throw new SeriesError('to must be later than from');
    if (query.to - query.from > 400 * 86400) throw new SeriesError('the range may not exceed 400 days');
    if (query.step !== undefined && (!Number.isFinite(query.step) || query.step < 1)) throw new SeriesError('step must be at least 1 second');

    const { tier, step } = this.plan(query, now);
    const origin = Math.floor(query.from / step) * step;
    const buckets = Math.ceil((query.to - origin) / step);
    const times = Array.from({ length: buckets }, (_, index) => origin + index * step);

    // The newest part of a rollup tier is not rolled up yet: take that tail from the finer tier.
    const minuteMark = this.watermark(WATERMARK_1M) ?? -Infinity;
    const hourMark = this.watermark(WATERMARK_1H) ?? -Infinity;
    const segments: { table: string; from: number; to: number; raw: boolean }[] = [];
    if (tier === 'raw') segments.push({ table: 'metric_samples', from: query.from, to: query.to, raw: true });
    else {
      const minuteFrom = tier === '1h' ? Math.max(query.from, hourMark) : query.from;
      if (tier === '1h') segments.push({ table: 'metric_rollup_1h', from: query.from, to: Math.min(query.to, hourMark), raw: false });
      segments.push({ table: 'metric_rollup_1m', from: minuteFrom, to: Math.min(query.to, minuteMark), raw: false });
      segments.push({ table: 'metric_samples', from: Math.max(minuteFrom, minuteMark), to: query.to, raw: true });
    }

    const lines = new Map<string, MonitorSeriesLine & { count: number[]; sum: number[] }>();
    const lineFor = (metric: string, labelText: string): MonitorSeriesLine & { count: number[]; sum: number[] } => {
      const key = labelText ? `${metric}{${labelText}}` : metric;
      let line = lines.get(key);
      if (line) return line;
      const blank = (): (number | null)[] => new Array<number | null>(buckets).fill(null);
      line = { metric, labels: decodeLabels(labelText), key, unit: defs.get(metric)?.unit ?? '', avg: blank(), min: blank(), max: blank(), last: blank(), count: new Array<number>(buckets).fill(0), sum: new Array<number>(buckets).fill(0) };
      lines.set(key, line);
      return line;
    };
    const wanted = (labelText: string): boolean => {
      const labels = decodeLabels(labelText);
      return Object.entries(query.labels ?? {}).every(([name, value]) => labels[name] === value);
    };
    for (const segment of segments) {
      if (!(segment.to > segment.from)) continue;
      const cols = segment.raw ? 'COUNT(*) AS c, SUM(value) AS s, MIN(value) AS mn, MAX(value) AS mx' : 'SUM(count) AS c, SUM(sum) AS s, MIN(min) AS mn, MAX(max) AS mx';
      // One series at a time: (metric, labels, time) is the primary key, so each is a single range of it.
      const where = `FROM ${segment.table} WHERE metric = ? AND labels = ? AND time >= ? AND time < ? GROUP BY b`;
      for (const metric of query.metrics) {
        for (const labelText of this.labelSets(segment.table, metric)) {
          if (!wanted(labelText)) continue;
          const params: Param[] = [origin, step, metric, labelText, segment.from, segment.to];
          const rows = this.db.all<Row & { b: number; c: number; s: number; mn: number; mx: number }>(`SELECT CAST((time - ?) / ? AS INTEGER) AS b, ${cols} ${where}`, ...params);
          if (rows.length === 0) continue;
          const line = lineFor(metric, labelText);
          for (const row of rows) {
            if (row.b < 0 || row.b >= buckets) continue;
            line.count[row.b] = (line.count[row.b] as number) + row.c;
            line.sum[row.b] = (line.sum[row.b] as number) + row.s;
            const min = line.min[row.b];
            const max = line.max[row.b];
            line.min[row.b] = min === null || min === undefined ? row.mn : Math.min(min, row.mn);
            line.max[row.b] = max === null || max === undefined ? row.mx : Math.max(max, row.mx);
          }
          // SQLite takes a bare column from the row that holds the single MAX(): the newest value of each bucket.
          // Segments run oldest tier first, so a later segment's value for the same bucket is the newer one.
          for (const row of this.db.all<Row & { b: number; v: number | null }>(
            `SELECT CAST((time - ?) / ? AS INTEGER) AS b, MAX(time) AS t, ${segment.raw ? 'value' : 'last'} AS v ${where}`,
            ...params,
          )) {
            if (row.b >= 0 && row.b < buckets && row.v !== null) line.last[row.b] = row.v;
          }
        }
      }
    }
    const series = [...lines.values()]
      .sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }))
      .map(({ count, sum, ...line }) => {
        for (let index = 0; index < buckets; index += 1) {
          const n = count[index] as number;
          if (n > 0) line.avg[index] = Math.round(((sum[index] as number) / n) * 1000) / 1000;
        }
        return line;
      });
    return { from: origin, to: query.to, step_s: step, tier, times, series };
  }
}
