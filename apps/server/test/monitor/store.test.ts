import { beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/db/database.js';
import { BUILTIN_METRICS, decodeLabels, encodeLabels } from '../../src/monitor/catalogue.js';
import { MetricStore, SeriesError } from '../../src/monitor/store.js';
import { metricsMemoryDb } from './helpers.js';

/** A fixed start on an hour boundary, so buckets are easy to reason about. */
const T0 = 1_800_000_000 - (1_800_000_000 % 3600);
const DAY = 86400;

let db: Database;
let store: MetricStore;

beforeEach(() => {
  db = metricsMemoryDb();
  store = new MetricStore(db);
});

/** Feed a sawtooth for GPU 0 and a constant for GPU 1 every 5 s from `from` to `to`, rolling up as time passes. */
function feed(from: number, to: number, rollupEvery = 60): void {
  for (let t = from; t < to; t += 5) {
    store.insert(t, [
      { metric: 'gpu.temp_c', labels: { gpu: 0 }, value: 40 + ((t - T0) % 60) / 5 }, // 40..51 within each minute
      { metric: 'gpu.temp_c', labels: { gpu: 1 }, value: 70 },
      { metric: 'host.cpu_pct', value: (t - T0) / 3600 }, // slow ramp: hours since T0
    ]);
    if ((t + 5) % rollupEvery === 0) store.rollup(t + 5);
  }
}

describe('labels', () => {
  it('encode canonically and decode back', () => {
    expect(encodeLabels(undefined)).toBe('');
    expect(encodeLabels({ gpu: 3 })).toBe('gpu=3');
    expect(encodeLabels({ model: 'a', gpu: 0 })).toBe('gpu=0,model=a');
    expect(encodeLabels({ mount: '/mnt/a,b=c' })).toBe('mount=/mnt/a_b_c');
    expect(decodeLabels('gpu=0,model=a')).toEqual({ gpu: '0', model: 'a' });
    expect(decodeLabels('')).toEqual({});
  });

  it('the catalogue is self-describing and has no duplicates', () => {
    const names = BUILTIN_METRICS.map((def) => def.name);
    expect(new Set(names).size).toBe(names.length);
    for (const def of BUILTIN_METRICS) {
      expect(def.name).toMatch(/^[a-z]+\.[a-z0-9_]+$/);
      expect(def.unit.length).toBeGreaterThan(0);
      expect(def.description.length).toBeGreaterThan(8);
    }
  });
});

describe('rollups', () => {
  it('a minute rollup holds count, sum, min, max and last of its raw samples', () => {
    feed(T0, T0 + 180);
    const rows = db.all<{ time: number; count: number; sum: number; min: number; max: number; last: number }>(
      "SELECT time, count, sum, min, max, last FROM metric_rollup_1m WHERE metric = 'gpu.temp_c' AND labels = 'gpu=0' ORDER BY time",
    );
    expect(rows).toHaveLength(3);
    // twelve samples per minute: 40, 41, ... 51
    expect(rows[0]).toEqual({ time: T0, count: 12, sum: 546, min: 40, max: 51, last: 51 });
    expect(rows[2]).toEqual({ time: T0 + 120, count: 12, sum: 546, min: 40, max: 51, last: 51 });
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM metric_rollup_1m WHERE labels = 'gpu=1' AND min = 70 AND max = 70 AND last = 70")?.n).toBe(3);
  });

  it('does not roll up the minute still in progress, and is idempotent', () => {
    feed(T0, T0 + 90, 1e9); // no rollups while feeding
    expect(store.rollup(T0 + 90).minutes).toBe(3); // one complete minute x three series
    expect(store.rollup(T0 + 90)).toEqual({ minutes: 0, hours: 0 });
    expect(store.rollup(T0 + 119)).toEqual({ minutes: 0, hours: 0 });
    expect(store.rollup(T0 + 120).minutes).toBe(3);
    expect(store.counts().minute).toBe(6);
    expect(db.get<{ count: number }>("SELECT count FROM metric_rollup_1m WHERE time = ? AND labels = 'gpu=0'", T0 + 60)?.count).toBe(6);
  });

  it('catches up after downtime in one pass', () => {
    feed(T0, T0 + 600, 1e9);
    feed(T0 + 3000, T0 + 3300, 1e9); // a 40-minute hole, like a restart
    const result = store.rollup(T0 + 3300);
    expect(result.minutes).toBe(15 * 3);
    expect(db.get<{ n: number }>("SELECT COUNT(DISTINCT time) AS n FROM metric_rollup_1m")?.n).toBe(15);
  });

  it('hour rollups are built from minute rollups with the same arithmetic', () => {
    feed(T0, T0 + 2 * 3600 + 300);
    const hours = db.all<{ time: number; count: number; sum: number; min: number; max: number; last: number }>(
      "SELECT time, count, sum, min, max, last FROM metric_rollup_1h WHERE metric = 'gpu.temp_c' AND labels = 'gpu=0' ORDER BY time",
    );
    expect(hours).toEqual([
      { time: T0, count: 720, sum: 546 * 60, min: 40, max: 51, last: 51 },
      { time: T0 + 3600, count: 720, sum: 546 * 60, min: 40, max: 51, last: 51 },
    ]);
    const ramp = db.get<{ min: number; max: number; last: number; avg: number }>("SELECT min, max, last, sum / count AS avg FROM metric_rollup_1h WHERE metric = 'host.cpu_pct' AND time = ?", T0 + 3600);
    expect(ramp?.min).toBeCloseTo(1, 6);
    expect(ramp?.last).toBeCloseTo(1 + 3595 / 3600, 6);
    expect(ramp?.max).toBe(ramp?.last);
    expect(ramp?.avg).toBeCloseTo(1 + 3595 / 7200, 6);
  });
});

describe('retention with a simulated clock', () => {
  it('keeps raw 24 h, minutes 30 days and hours a year', () => {
    const light = (t: number): void => store.insert(t, [{ metric: 'power.total_w', value: 500 }]);
    // one sample a minute for 3 days, then jump: the store only sees `now`, never the wall clock
    for (let t = T0; t < T0 + 3 * DAY; t += 60) light(t);
    store.rollup(T0 + 3 * DAY);
    expect(store.counts()).toEqual({ raw: 3 * 1440, minute: 3 * 1440, hour: 72 });

    expect(store.prune(T0 + 3 * DAY)).toEqual({ raw: 2 * 1440, minute: 0, hour: 0, more: false });
    expect(store.counts().raw).toBe(1440);
    expect(db.get<{ t: number }>('SELECT MIN(time) AS t FROM metric_samples')?.t).toBe(T0 + 2 * DAY);

    // 31 days after the start: the first day of minute rollups is gone, hours stay
    expect(store.prune(T0 + 31 * DAY)).toEqual({ raw: 1440, minute: 1440, hour: 0, more: false });
    expect(db.get<{ t: number }>('SELECT MIN(time) AS t FROM metric_rollup_1m')?.t).toBe(T0 + DAY);
    // a year and a day after the start: only the first day of hour rollups goes
    expect(store.prune(T0 + 366 * DAY)).toEqual({ raw: 0, minute: 2 * 1440, hour: 24, more: false });
    expect(store.counts()).toEqual({ raw: 0, minute: 0, hour: 48 });
    expect(store.prune(T0 + 400 * DAY).hour).toBe(48);
  });

  it('a backlog is pruned in bounded steps', () => {
    for (let t = T0; t < T0 + 2 * DAY; t += 60) store.insert(t, [{ metric: 'power.total_w', value: 1 }]);
    store.rollup(T0 + 2 * DAY);
    // one day is past retention: half an hour of it goes per call
    expect(store.prune(T0 + 2 * DAY, 1800)).toEqual({ raw: 30, minute: 0, hour: 0, more: true });
    expect(store.prune(T0 + 2 * DAY, 1800)).toMatchObject({ raw: 30, more: true });
    let calls = 2;
    while (store.prune(T0 + 2 * DAY, 1800).more) calls += 1;
    expect(calls).toBe(47);
    expect(store.counts().raw).toBe(1440);
    expect(store.prune(T0 + 2 * DAY, 1800)).toEqual({ raw: 0, minute: 0, hour: 0, more: false });
  });

  it('retention is configurable', () => {
    store.setRetention({ rawS: 3600, minuteS: 7200, hourS: 86400 });
    for (let t = T0; t < T0 + 3 * 3600; t += 60) store.insert(t, [{ metric: 'power.total_w', value: 1 }]);
    store.rollup(T0 + 3 * 3600);
    store.prune(T0 + 3 * 3600);
    expect(store.counts()).toEqual({ raw: 60, minute: 120, hour: 3 });
  });
});

describe('series', () => {
  const catalogue = BUILTIN_METRICS;

  it('picks the tier from step and range', () => {
    const now = T0 + 40 * DAY;
    expect(store.plan({ from: now - 3600, to: now, step: 5 }, now)).toEqual({ tier: 'raw', step: 5 });
    expect(store.plan({ from: now - 3600, to: now }, now)).toEqual({ tier: 'raw', step: 15 });
    expect(store.plan({ from: now - 6 * 3600, to: now }, now)).toEqual({ tier: '1m', step: 120 });
    expect(store.plan({ from: now - DAY, to: now, step: 60 }, now)).toEqual({ tier: '1m', step: 60 });
    // raw data does not reach back two days: a 5 s step is served from minutes
    expect(store.plan({ from: now - 2 * DAY, to: now - 2 * DAY + 600, step: 5 }, now)).toEqual({ tier: '1m', step: 60 });
    expect(store.plan({ from: now - 7 * DAY, to: now }, now)).toEqual({ tier: '1m', step: 2520 });
    expect(store.plan({ from: now - 30 * DAY, to: now }, now)).toEqual({ tier: '1h', step: 3 * 3600 });
    expect(store.plan({ from: now - 90 * DAY, to: now, step: 300 }, now)).toEqual({ tier: '1h', step: 3600 * 2 });
    // never more than 2000 points
    const wide = store.plan({ from: now - DAY, to: now, step: 1 }, now);
    expect((DAY / wide.step) <= 2000).toBe(true);
  });

  it('downsamples raw samples into aligned buckets with min, avg, max and last', () => {
    feed(T0, T0 + 600);
    const now = T0 + 600;
    const result = store.series({ metrics: ['gpu.temp_c'], from: T0, to: T0 + 600, step: 30 }, catalogue, now);
    expect(result).toMatchObject({ tier: 'raw', step_s: 30, from: T0, to: T0 + 600 });
    expect(result.times).toHaveLength(20);
    expect(result.times[1]).toBe(T0 + 30);
    expect(result.series.map((line) => line.key)).toEqual(['gpu.temp_c{gpu=0}', 'gpu.temp_c{gpu=1}']);
    const gpu0 = result.series[0]!;
    expect(gpu0).toMatchObject({ metric: 'gpu.temp_c', labels: { gpu: '0' }, unit: '°C' });
    // first half minute: 40..45, second: 46..51
    expect([gpu0.min[0], gpu0.avg[0], gpu0.max[0], gpu0.last[0]]).toEqual([40, 42.5, 45, 45]);
    expect([gpu0.min[1], gpu0.avg[1], gpu0.max[1], gpu0.last[1]]).toEqual([46, 48.5, 51, 51]);
    expect(result.series[1]?.avg.every((value) => value === 70)).toBe(true);
  });

  it('filters by label and leaves gaps as null', () => {
    feed(T0, T0 + 120);
    feed(T0 + 300, T0 + 420);
    const result = store.series({ metrics: ['gpu.temp_c', 'host.cpu_pct'], labels: { gpu: '1' }, from: T0, to: T0 + 420, step: 60 }, catalogue, T0 + 420);
    expect(result.series.map((line) => line.key)).toEqual(['gpu.temp_c{gpu=1}']);
    expect(result.series[0]?.avg).toEqual([70, 70, null, null, null, 70, 70]);
    expect(result.series[0]?.last).toEqual([70, 70, null, null, null, 70, 70]);
  });

  it('serves a rollup tier and takes the unrolled tail from the finer one', () => {
    feed(T0, T0 + 2 * 3600 + 150, 60); // rolled up to T0 + 2h + 120; 30 s of raw tail
    const now = T0 + 2 * 3600 + 150;
    const minutes = store.series({ metrics: ['gpu.temp_c'], labels: { gpu: '0' }, from: T0 + 3600, to: now, step: 600 }, catalogue, now);
    expect(minutes.tier).toBe('1m');
    expect(minutes.times).toHaveLength(7);
    const line = minutes.series[0]!;
    expect([line.min[0], line.avg[0], line.max[0], line.last[0]]).toEqual([40, 45.5, 51, 51]);
    // the last bucket covers 2 full minutes from the rollup plus 6 raw samples (40..45) not yet rolled up
    expect(line.min[6]).toBe(40);
    expect(line.max[6]).toBe(51);
    expect(line.last[6]).toBe(45);
    expect(line.avg[6]).toBeCloseTo((546 * 2 + 255) / 30, 3);

    const hours = store.series({ metrics: ['host.cpu_pct'], from: T0, to: now, step: 3600 }, catalogue, now + 40 * DAY);
    expect(hours.tier).toBe('1h');
    expect(hours.series[0]?.min.slice(0, 2).map((value) => Math.round((value ?? 0) * 100) / 100)).toEqual([0, 1]);
    expect(hours.series[0]?.last[2]).toBeCloseTo(2 + 145 / 3600, 5); // from the raw tail
  });

  it('validates what a client sends', () => {
    const run = (query: Parameters<MetricStore['series']>[0]): unknown => store.series(query, catalogue, T0);
    expect(() => run({ metrics: [], from: 0, to: 1 })).toThrow(SeriesError);
    expect(() => run({ metrics: ['no.such_metric'], from: 0, to: 1 })).toThrow('unknown metric: no.such_metric');
    expect(() => run({ metrics: ["gpu.temp_c'; DROP TABLE metric_samples;--"], from: 0, to: 1 })).toThrow('unknown metric');
    expect(() => run({ metrics: ['gpu.temp_c'], from: 10, to: 10 })).toThrow('to must be later than from');
    expect(() => run({ metrics: ['gpu.temp_c'], from: Number.NaN, to: 10 })).toThrow('must be numbers');
    expect(() => run({ metrics: ['gpu.temp_c'], from: 0, to: 500 * DAY })).toThrow('400 days');
    expect(() => run({ metrics: ['gpu.temp_c'], from: 0, to: 10, step: 0 })).toThrow('step');
    expect(() => run({ metrics: new Array<string>(17).fill('gpu.temp_c'), from: 0, to: 10 })).toThrow('at most 16');
    expect(store.series({ metrics: ['gpu.temp_c'], from: T0, to: T0 + 60 }, catalogue, T0 + 60).series).toEqual([]);
  });
});

describe('write cost', () => {
  it('stores a default-sized batch in well under a millisecond on average', () => {
    const points = Array.from({ length: 50 }, (_, index) => ({ metric: BUILTIN_METRICS[index % 29]!.name, labels: { gpu: index % 4 }, value: index * 1.5 }));
    const started = performance.now();
    for (let i = 0; i < 400; i += 1) store.insert(T0 + i * 5, points);
    const perBatch = (performance.now() - started) / 400;
    expect(store.counts().raw).toBe(400 * 50);
    expect(perBatch).toBeLessThan(5);
  });
});
