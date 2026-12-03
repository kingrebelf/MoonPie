import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { MonitorSeriesResponse, MonitorSnapshot } from '@moonpie/shared';
import { Database } from '../../src/db/database.js';
import { MIGRATIONS } from '../../src/db/migrations.js';
import { BUILTIN_METRICS } from '../../src/monitor/catalogue.js';
import { queueSection, recentJobWaits, generatorsSection } from '../../src/monitor/collectors/internals.js';
import { LegacyMetricsCarryOver, METRICS_MIGRATIONS, backupMetricsDb, openMetricsDb, openMetricsDbOrReset } from '../../src/monitor/metrics-db.js';
import type { MetricPoint } from '../../src/monitor/hooks.js';
import { MetricsWriter } from '../../src/monitor/metrics-writer.js';
import { MetricStore } from '../../src/monitor/store.js';
import { waitFor } from '../helpers.js';
import { legacyMainDb, legacyMetricTables, memoryDb, metricsMemoryDb, restoreLegacyMetricTables, startMonitorServer, type MonitorServer } from './helpers.js';

const T0 = 1_800_000_000 - (1_800_000_000 % 3600);
const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'moonpie-metrics-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('the metrics database', () => {
  it('has its own versioned schema, with the last column, and its own connection settings', () => {
    const dir = tempDir();
    const db = openMetricsDb(join(dir, 'metrics.sqlite'));
    expect(db.schemaVersion()).toBe(METRICS_MIGRATIONS.length);
    for (const table of ['metric_rollup_1m', 'metric_rollup_1h']) {
      expect(db.all<{ name: string }>(`PRAGMA table_info(${table})`).map((column) => column.name)).toEqual(['time', 'metric', 'labels', 'count', 'sum', 'min', 'max', 'last']);
    }
    expect(db.get<{ journal_mode: string }>('PRAGMA journal_mode')?.journal_mode).toBe('wal');
    expect(db.get<{ synchronous: number }>('PRAGMA synchronous')?.synchronous).toBe(1); // NORMAL
    expect(db.get<{ wal_autocheckpoint: number }>('PRAGMA wal_autocheckpoint')?.wal_autocheckpoint).toBe(4000);
    expect(db.get<{ timeout: number }>('PRAGMA busy_timeout')?.timeout).toBe(250);
    // none of the server's tables: this file can be thrown away without losing keys, usage or jobs
    expect(db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((row) => row.name)).toEqual(['meta', 'metric_rollup_1h', 'metric_rollup_1m', 'metric_samples']);
    db.close();
    // opening again applies nothing
    const again = openMetricsDb(join(dir, 'metrics.sqlite'));
    expect(again.schemaVersion()).toBe(METRICS_MIGRATIONS.length);
    again.exec(`PRAGMA user_version = ${METRICS_MIGRATIONS.length + 1}`);
    again.close();
    expect(() => openMetricsDb(join(dir, 'metrics.sqlite'))).toThrow('newer than this server understands');
  });

  it('sets a file that is not a database aside and starts a new one', () => {
    const dir = tempDir();
    const file = join(dir, 'metrics.sqlite');
    writeFileSync(file, 'this is not a database, it is a text file that is long enough to be read as a header.'.repeat(4));
    const reasons: string[] = [];
    const db = openMetricsDbOrReset(file, (reason, movedTo) => reasons.push(`${reason} -> ${movedTo ? 'moved' : 'not moved'}`));
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain('moved');
    expect(db.schemaVersion()).toBe(METRICS_MIGRATIONS.length);
    expect(readdirSync(dir).some((name) => name.startsWith('metrics.sqlite.corrupt-'))).toBe(true);
    db.close();
  });

  it('copies consistently through a second read-only connection while the writer has uncommitted and unflushed data', () => {
    const dir = tempDir();
    const file = join(dir, 'metrics.sqlite');
    const db = openMetricsDb(file);
    const store = new MetricStore(db);
    for (let t = T0; t < T0 + 600; t += 5) store.insert(t, [{ metric: 'gpu.temp_c', labels: { gpu: 0 }, value: 50 }]);
    store.rollup(T0 + 600);
    const copy = join(dir, 'copy.sqlite');
    // The writer is in the middle of a transaction: the copy holds what was committed, and the writer is not blocked.
    db.exec('BEGIN IMMEDIATE');
    db.run("INSERT INTO metric_samples (time, metric, labels, value) VALUES (?, 'gpu.temp_c', 'gpu=0', 99)", T0 + 600);
    backupMetricsDb(file, copy);
    db.exec('COMMIT');
    expect(existsSync(`${copy}-wal`)).toBe(false);
    const restored = openMetricsDb(copy);
    expect(new MetricStore(restored).counts()).toEqual({ raw: 120, minute: 10, hour: 0 });
    expect(restored.get<{ value: string }>("SELECT value FROM meta WHERE key = 'monitor.rollup_1m_until'")?.value).toBe(String(T0 + 600));
    restored.close();
    expect(store.counts().raw).toBe(121);
    db.close();
  });
});

describe('rollups and pruning without time indexes (OPT-12)', () => {
  it('drops the raw and minute time indexes, and still rolls up and prunes every series exactly', () => {
    const dir = tempDir();
    const file = join(dir, 'metrics.sqlite');
    const db = openMetricsDb(file);
    const indexes = (): string[] => db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex%' ORDER BY name").map((row) => row.name);
    expect(indexes()).toEqual(['metric_rollup_1h_time']);
    const store = new MetricStore(db);
    // Three series, one of which stops early (as a GPU that went away).
    for (let t = T0; t < T0 + 7200; t += 10) {
      const points: MetricPoint[] = [{ metric: 'gpu.temp_c', labels: { gpu: 0 }, value: 40 + (t % 60) / 10 }, { metric: 'host.cpu_pct', labels: {}, value: 5 }];
      if (t < T0 + 1800) points.push({ metric: 'gpu.temp_c', labels: { gpu: 1 }, value: 70 });
      store.insert(t, points);
    }
    expect(store.rollup(T0 + 7200)).toEqual({ minutes: 120 + 120 + 30, hours: 2 + 2 + 1 });
    const minute = db.get<{ count: number; sum: number; min: number; max: number; last: number }>("SELECT count, sum, min, max, last FROM metric_rollup_1m WHERE metric = 'gpu.temp_c' AND labels = 'gpu=0' AND time = ?", T0 + 60);
    expect(minute).toEqual({ count: 6, sum: 6 * 40 + 15, min: 40, max: 45, last: 45 });
    expect(db.get<{ count: number; last: number }>("SELECT count, last FROM metric_rollup_1h WHERE metric = 'gpu.temp_c' AND labels = 'gpu=1' AND time = ?", T0)).toEqual({ count: 180, last: 70 });
    // Pruning: everything raw before T0 + 3600 goes, series by series, and the plan is a primary-key search.
    const detail = db.all<{ detail: string }>("EXPLAIN QUERY PLAN DELETE FROM metric_samples WHERE metric = ? AND labels = ? AND time < ?", 'gpu.temp_c', 'gpu=0', 1).map((row) => row.detail).join(' ');
    expect(detail).toMatch(/SEARCH metric_samples USING PRIMARY KEY/);
    const result = store.prune(T0 + 3600 + 86400, 900);
    expect(result).toMatchObject({ raw: 90 + 90 + 90, more: true });
    const left = store.prune(T0 + 3600 + 86400, Infinity);
    expect(left).toMatchObject({ raw: 270 + 270 + 90, minute: 0, more: false });
    expect(store.counts().raw).toBe(360 + 360);
    db.close();
    // An older file with the indexes loses them when it is opened again; nothing else changes.
    const old = new Database(join(dir, 'old.sqlite'));
    old.exec(METRICS_MIGRATIONS[0] as string);
    old.exec(`PRAGMA user_version = ${METRICS_MIGRATIONS.length}`);
    old.close();
    const reopened = openMetricsDb(join(dir, 'old.sqlite'));
    expect(reopened.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '%_time'").map((row) => row.name)).toEqual(['metric_rollup_1h_time']);
    reopened.close();
  });
});

describe('the writer thread', () => {
  it('writes, rolls up and prunes off the event loop, in order', async () => {
    const dir = tempDir();
    const file = join(dir, 'metrics.sqlite');
    const reader = openMetricsDb(file);
    const store = new MetricStore(reader);
    const writer = new MetricsWriter(file);
    await writer.ready();
    expect(writer.alive).toBe(true);
    const sends: Promise<unknown>[] = [];
    for (let t = T0; t < T0 + 120; t += 5) sends.push(writer.insert(t, [['gpu.temp_c', 'gpu=0', 50], ['host.cpu_pct', '', 3]]));
    expect(writer.backlog).toBe(24);
    const rolled = writer.rollup(T0 + 120);
    await Promise.all(sends);
    expect(await rolled).toEqual({ minutes: 4, hours: 0 });
    expect(store.counts()).toEqual({ raw: 48, minute: 4, hour: 0 }); // the reading connection sees what the thread committed
    expect(await writer.prune(T0 + 120 + 86400, { rawS: 86400, minuteS: 30 * 86400, hourS: 365 * 86400 }, Infinity)).toMatchObject({ raw: 48, more: false });
    expect(writer.backlog).toBe(0);
    await writer.checkpoint();
    await writer.close();
    expect(writer.alive).toBe(false);
    await expect(writer.insert(T0, [['x', '', 1]])).rejects.toThrow('closed');
    reader.close();
  });

  it('a write that has to wait for the file does not hold up the event loop', async () => {
    const dir = tempDir();
    const file = join(dir, 'metrics.sqlite');
    const other = openMetricsDb(file);
    const writer = new MetricsWriter(file);
    await writer.ready();
    // Another connection holds the write lock, as a slow disk holds a commit: the thread waits, this thread does not.
    other.exec('BEGIN IMMEDIATE');
    let settled = false;
    const insert = writer.insert(T0, [['gpu.temp_c', 'gpu=0', 50]]).then(() => (settled = true));
    let beats = 0;
    const started = performance.now();
    while (performance.now() - started < 400) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      beats += 1;
    }
    expect(settled).toBe(false);
    expect(beats).toBeGreaterThan(15); // timers kept firing all along
    other.exec('COMMIT');
    await insert;
    expect(other.get<{ n: number }>('SELECT COUNT(*) AS n FROM metric_samples')?.n).toBe(1);
    await writer.close();
    other.close();
  });

  it('reports a thread that cannot open the file, once, and fails what was sent', async () => {
    const failures: string[] = [];
    const writer = new MetricsWriter(join(tempDir(), 'no-such-directory', 'metrics.sqlite'), (error) => failures.push(error.message));
    const sent = writer.insert(T0, [['x', '', 1]]);
    await expect(writer.ready()).rejects.toThrow();
    await expect(sent).rejects.toThrow();
    expect(failures).toHaveLength(1);
    expect(writer.alive).toBe(false);
    await writer.close(); // nothing left to close
  });
});

describe('carrying stored metrics over from the main database', () => {
  /** A main database as an older server left it: samples and rollups inside, watermarks in `settings`. */
  function legacyMain(withLast: boolean): Database {
    const main = legacyMainDb();
    if (withLast) for (const table of ['metric_rollup_1m', 'metric_rollup_1h']) main.exec(`ALTER TABLE ${table} ADD COLUMN last REAL`);
    main.transaction(() => {
      for (let hour = 0; hour < 48; hour += 1) {
        for (const labels of ['gpu=0', 'gpu=1']) {
          main.run(`INSERT INTO metric_rollup_1h (time, metric, labels, count, sum, min, max${withLast ? ', last' : ''}) VALUES (?, 'gpu.temp_c', ?, 60, 3000, 40, 60${withLast ? ', 55' : ''})`, T0 + hour * 3600, labels);
        }
      }
      for (let minute = 0; minute < 300; minute += 1) {
        main.run(`INSERT INTO metric_rollup_1m (time, metric, labels, count, sum, min, max${withLast ? ', last' : ''}) VALUES (?, 'gpu.temp_c', 'gpu=0', 12, 600, 45, 55${withLast ? ', 51' : ''})`, T0 + 46 * 3600 + minute * 60);
      }
      // raw samples up to 90 s past the minute watermark: the last minute was never rolled up
      for (let t = T0 + 50 * 3600; t < T0 + 51 * 3600 + 90; t += 5) main.run("INSERT INTO metric_samples (time, metric, labels, value) VALUES (?, 'gpu.temp_c', 'gpu=0', 47)", t);
      main.run("INSERT INTO settings (key, value, updated_at) VALUES ('monitor.rollup_1m_until', ?, 0), ('monitor.rollup_1h_until', ?, 0)", String(T0 + 51 * 3600), String(T0 + 48 * 3600));
    });
    return main;
  }
  const NOW = T0 + 51 * 3600 + 120;
  const count = (db: Database, table: string): number => db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)?.n ?? 0;

  for (const withLast of [true, false]) {
    it(`moves everything in bounded batches and empties the old tables (${withLast ? 'with' : 'without'} the ad hoc last column)`, async () => {
      const main = legacyMain(withLast);
      const metrics = metricsMemoryDb();
      const carry = new LegacyMetricsCarryOver(main, metrics, 100);
      expect(carry.done).toBe(false);
      carry.prepare(NOW);
      // the watermarks came along, and so did the samples of the minute that was still open
      expect(metrics.get<{ value: string }>("SELECT value FROM meta WHERE key = 'monitor.rollup_1m_until'")?.value).toBe(String(T0 + 51 * 3600));
      expect(count(metrics, 'metric_samples')).toBe(18);
      const store = new MetricStore(metrics);
      expect(store.rollup(NOW).minutes).toBe(2); // 90 s of samples past the old watermark: one full minute and a half

      // a zero budget still moves one batch per call, and never more
      let calls = 0;
      let moved = 0;
      for (;;) {
        const result = await carry.step(NOW, 0);
        calls += 1;
        expect(result.moved).toBeLessThanOrEqual(100);
        moved += result.moved;
        if (result.done) break;
        expect(calls).toBeLessThan(100);
      }
      expect(moved).toBe(96 + 300 + 738);
      expect(calls).toBeGreaterThan(10);
      // emptied, the old tables are gone from the main database
      expect(legacyMetricTables(main)).toEqual([]);
      expect(main.get("SELECT 1 AS x FROM settings WHERE key LIKE 'monitor.rollup%'")).toBeUndefined();
      expect([count(metrics, 'metric_rollup_1h'), count(metrics, 'metric_rollup_1m'), count(metrics, 'metric_samples')]).toEqual([96, 302, 738]);
      expect(metrics.get<{ last: number | null }>('SELECT last FROM metric_rollup_1h LIMIT 1')?.last).toBe(withLast ? 55 : null);

      // the history is served from the new file
      const series = store.series({ metrics: ['gpu.temp_c'], labels: { gpu: '1' }, from: T0, to: T0 + 48 * 3600, step: 3600 }, BUILTIN_METRICS, NOW);
      expect(series.tier).toBe('1h');
      expect(series.series[0]?.avg.filter((value) => value === 50)).toHaveLength(48);

      // nothing left: a new carry-over on the same files is done from the start
      const again = new LegacyMetricsCarryOver(main, metrics);
      expect(again.done).toBe(true);
      expect(await again.step(NOW)).toEqual({ moved: 0, done: true });
      // ...until old rows come back (a restored backup of an older main database)
      restoreLegacyMetricTables(main);
      main.run("INSERT INTO metric_samples (time, metric, labels, value) VALUES (1, 'host.cpu_pct', '', 1)");
      expect(main.migrate()).toEqual(Array.from({ length: MIGRATIONS.length - 4 }, (_, index) => index + 5));
      const restored = new LegacyMetricsCarryOver(main, metrics);
      expect(restored.done).toBe(false);
      expect(await restored.step(NOW)).toEqual({ moved: 1, done: true });
      expect(legacyMetricTables(main)).toEqual([]);
    });
  }

  it('drops the old tables by migration when they are empty, and never while rows are still to be carried', async () => {
    // A new database: created by migration 2, gone again by migration 5.
    const fresh = memoryDb();
    expect(fresh.schemaVersion()).toBe(MIGRATIONS.length);
    expect(legacyMetricTables(fresh)).toEqual([]);
    // An upgraded database whose metrics were carried over by an earlier version: the empty tables go at the migration.
    const emptied = legacyMainDb();
    expect(legacyMetricTables(emptied)).toEqual(['metric_rollup_1h', 'metric_rollup_1m', 'metric_samples']);
    emptied.migrate();
    expect(legacyMetricTables(emptied)).toEqual([]);
    expect(new LegacyMetricsCarryOver(emptied, metricsMemoryDb()).done).toBe(true);

    // An upgraded database that still holds the only copy of its metrics: the migration must not touch them.
    const main = legacyMain(false);
    main.migrate();
    expect(main.schemaVersion()).toBe(MIGRATIONS.length);
    expect([count(main, 'metric_rollup_1h'), count(main, 'metric_rollup_1m'), count(main, 'metric_samples')]).toEqual([96, 300, 738]);
    // (migrating again, as every start does, changes nothing either)
    expect(main.migrate()).toEqual([]);
    const metrics = metricsMemoryDb();
    const carry = new LegacyMetricsCarryOver(main, metrics, 100);
    carry.prepare(NOW);
    // Part-way: whatever is not carried yet is still there, in tables that still exist; nothing was lost.
    for (let i = 0; i < 3; i += 1) expect((await carry.step(NOW, 0)).done).toBe(false);
    expect(legacyMetricTables(main)).toEqual(['metric_rollup_1h', 'metric_rollup_1m', 'metric_samples']);
    expect(count(main, 'metric_rollup_1h') + count(metrics, 'metric_rollup_1h')).toBeGreaterThanOrEqual(96);
    expect([count(main, 'metric_rollup_1h'), count(main, 'metric_rollup_1m')]).toEqual([0, 100]);
    expect(count(main, 'metric_samples')).toBe(738);
    // A restart in the middle: the new carry-over goes on, and still drops nothing that has rows.
    const resumed = new LegacyMetricsCarryOver(main, metrics, 100);
    expect(resumed.done).toBe(false);
    expect(legacyMetricTables(main)).toHaveLength(3);
    while (!(await resumed.step(NOW, 50)).done);
    expect([count(metrics, 'metric_rollup_1h'), count(metrics, 'metric_rollup_1m'), count(metrics, 'metric_samples')]).toEqual([96, 300, 738]);
    expect(legacyMetricTables(main)).toEqual([]);
    expect(metrics.get<{ value: string }>("SELECT value FROM meta WHERE key = 'carry_over'")?.value).toBe('done');
    // The rest of the main database is as it was.
    expect(main.get<{ n: number }>('SELECT COUNT(*) AS n FROM settings')?.n).toBe(0);
    expect(main.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('jobs', 'switches', 'usage_events')")).toHaveLength(3);
  });

  it('drops tables that an interrupted run emptied but did not get to remove', () => {
    const main = legacyMainDb();
    main.exec(`PRAGMA user_version = ${MIGRATIONS.length}`); // migrated while rows were still there, then emptied, then killed
    expect(legacyMetricTables(main)).toHaveLength(3);
    expect(new LegacyMetricsCarryOver(main, metricsMemoryDb()).done).toBe(true);
    expect(legacyMetricTables(main)).toEqual([]);
  });

  it('repeats a batch that was copied but not deleted without duplicating or overwriting', async () => {
    const main = legacyMain(true);
    const metrics = metricsMemoryDb();
    // as if the server died between the copy and the delete, and newer data was then written for the same bucket
    metrics.run("INSERT INTO metric_rollup_1h (time, metric, labels, count, sum, min, max, last) VALUES (?, 'gpu.temp_c', 'gpu=0', 1, 1, 1, 1, 1)", T0);
    const carry = new LegacyMetricsCarryOver(main, metrics);
    while (!(await carry.step(NOW, 50)).done);
    expect(count(metrics, 'metric_rollup_1h')).toBe(96);
    expect(metrics.get<{ count: number }>("SELECT count FROM metric_rollup_1h WHERE time = ? AND labels = 'gpu=0'", T0)?.count).toBe(1);
  });

  it('a main database without the old tables is simply done', async () => {
    const main = new Database(':memory:');
    main.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at REAL NOT NULL)');
    const carry = new LegacyMetricsCarryOver(main, metricsMemoryDb());
    carry.prepare(NOW);
    expect(await carry.step(NOW)).toEqual({ moved: 0, done: true });
  });
});

describe('generator queue waits', () => {
  const NOW = 1_800_000_000;
  function jobRow(db: Database, id: string, kind: string, model: string, state: string, created: number, started: number | null, finished: number | null = null): void {
    db.run('INSERT INTO jobs (id, kind, model, state, created_at, started_at, finished_at) VALUES (?,?,?,?,?,?,?)', id, kind, model, state, created, started, finished);
  }

  it('gives pool queues wait percentiles from jobs that started in the last five minutes', () => {
    const db = memoryDb();
    jobRow(db, 'img_1', 'image', 'image', 'succeeded', NOW - 100, NOW - 98, NOW - 90); // waited 2 s
    jobRow(db, 'img_2', 'image', 'image', 'running', NOW - 60, NOW - 20); // waited 40 s (the model had to load)
    jobRow(db, 'img_3', 'image', 'image', 'failed', NOW - 50, NOW - 44, NOW - 43); // waited 6 s
    jobRow(db, 'img_4', 'image', 'image', 'queued', NOW - 30, null); // still waiting: not a finished wait
    jobRow(db, 'img_5', 'image', 'image', 'succeeded', NOW - 4000, NOW - 3990, NOW - 3900); // started before the window
    jobRow(db, 'vid_1', 'video', 'video', 'succeeded', NOW - 290, NOW - 110, NOW - 10); // waited 180 s
    const waits = recentJobWaits({ db }, NOW);
    expect([...(waits.get('image') ?? [])].sort((a, b) => a - b)).toEqual([2000, 6000, 40000]);
    expect(waits.get('video')).toEqual([180000]);

    const queue = { snapshot: () => [{ model: 'llm-a', waiting: 0, running: 0, waiting_by_class: { interactive: 0, standard: 0, batch: 0 }, capacity: 1, free_slots: 1, oldest_wait_s: 0 }] };
    const models = { list: () => [{ id: 'llm-a' }] };
    const pool = {
      decisions: [],
      replicas: [{ model: 'image', kind: 'image', capacity: 1, busy: 1 }],
      queues: [
        { model: 'llm-a', waiting: 0, running: 0, oldest_wait_s: 0 },
        { model: 'image', waiting: 1, running: 1, oldest_wait_s: 30, waiting_reason: 'waiting for GPU 2' },
        { model: 'video', waiting: 0, running: 0, oldest_wait_s: 0 },
        { model: 'sound', waiting: 0, running: 0, oldest_wait_s: 0 },
      ],
    };
    const recent = { waits: new Map([['llm-a', [10, 20, 30]]]), ttfts: [], uncached: [], requests: 0, errors: 0, prompt: 0, cached: 0, output: 0, recentPrompt: 0, recentOutput: 0 };
    const queues = queueSection({ queue, models } as never, pool as never, recent, waits);
    const by = (model: string) => queues.find((entry) => entry.model === model);
    expect(by('llm-a')).toMatchObject({ kind: 'llm', wait_ms_p50: 20, wait_ms_p95: 30 });
    expect(by('image')).toMatchObject({ kind: 'image', waiting: 1, wait_ms_p50: 6000, wait_ms_p95: 40000, waiting_reason: 'waiting for GPU 2' });
    expect(by('video')).toMatchObject({ wait_ms_p50: 180000, wait_ms_p95: 180000 });
    expect(by('sound')).toMatchObject({ wait_ms_p50: null, wait_ms_p95: null });
    // without job waits (no generator ran) the percentiles are unknown, not zero
    expect(queueSection({ queue, models } as never, pool as never, recent).find((entry) => entry.model === 'image')).toMatchObject({ wait_ms_p50: null, wait_ms_p95: null });
  });

  it('reports the submission-to-start wait per kind over the last day', () => {
    const db = memoryDb();
    jobRow(db, 'img_1', 'image', 'image', 'succeeded', NOW - 5000, NOW - 4990, NOW - 4980);
    jobRow(db, 'img_2', 'image', 'image', 'succeeded', NOW - 4000, NOW - 3970, NOW - 3960);
    jobRow(db, 'img_3', 'image', 'image', 'running', NOW - 100, NOW - 40);
    jobRow(db, 'img_4', 'image', 'image', 'cancelled', NOW - 90, null, NOW - 80); // cancelled while queued: never started
    jobRow(db, 'snd_1', 'sound', 'sound', 'queued', NOW - 10, null);
    const section = generatorsSection({ db }, NOW);
    expect(section.by_kind.find((row) => row.kind === 'image')).toMatchObject({ running: 1, succeeded_24h: 2, cancelled_24h: 1, queue_wait_s_p50: 30, queue_wait_s_p95: 60, duration_s_p50: 10 });
    expect(section.by_kind.find((row) => row.kind === 'sound')).toMatchObject({ queued: 1, queue_wait_s_p50: null, queue_wait_s_p95: null });
  });
});

describe('a running server', () => {
  let server: MonitorServer | null = null;
  afterEach(async () => {
    await server?.close();
    server = null;
  });

  it('stores samples in db/metrics.sqlite and never in the main database, and moves old ones over', async () => {
    server = await startMonitorServer();
    const { ctx } = server.app;
    const admin = server.createKey({ scopes: ['admin'] }).key;
    expect(ctx.paths.metricsDbFile).toBe(join(server.home, 'db', 'metrics.sqlite'));
    await waitFor(() => server!.service.store.counts().raw > 20, 8000, 'stored samples');
    expect(existsSync(ctx.paths.metricsDbFile)).toBe(true);
    expect(legacyMetricTables(ctx.db)).toEqual([]);
    expect(ctx.db.get("SELECT 1 AS x FROM settings WHERE key LIKE 'monitor.rollup%'")).toBeUndefined();
    expect(server.service.carryOverDone()).toBe(true);
    expect(server.service.storageMode()).toBe('thread');
    const snapshot = (await server.call('/api/monitor/snapshot', { key: admin })).json as MonitorSnapshot;
    expect(snapshot.health.find((entry) => entry.collector === 'storage')).toMatchObject({ ok: true });
    const t = Date.now() / 1000;
    const series = (await server.call(`/api/monitor/series?metric=gpu.temp_c&from=${t - 60}&to=${t + 5}&step=1`, { key: admin })).json as MonitorSeriesResponse;
    expect(series.series.map((line) => line.key)).toEqual(['gpu.temp_c{gpu=0}', 'gpu.temp_c{gpu=1}']);

    // Restart on a data directory whose main database still holds metrics of an older version.
    const home = server.home;
    await server.app.stop();
    const main = new Database(join(home, 'db', 'moonpie.sqlite'));
    restoreLegacyMetricTables(main);
    const old = Math.floor(t / 3600) * 3600 - 5 * 3600;
    main.transaction(() => {
      for (let hour = 0; hour < 3; hour += 1) main.run("INSERT INTO metric_rollup_1h (time, metric, labels, count, sum, min, max) VALUES (?, 'gpu.temp_c', 'gpu=7', 10, 420, 40, 44)", old + hour * 3600);
      for (let i = 0; i < 9000; i += 1) main.run("INSERT INTO metric_samples (time, metric, labels, value) VALUES (?, 'host.cpu_pct', '', 5)", old + i);
    });
    main.close();
    // the metrics file of a stopped server is complete on its own (checkpointed): a file copy is a backup
    const copy = openMetricsDb(join(home, 'db', 'metrics.sqlite'));
    const before = new MetricStore(copy).counts();
    copy.close();
    expect(before.raw).toBeGreaterThan(20);

    const { createApp } = await import('../../src/app.js');
    const { createMonitorExtension, monitorService } = await import('../../src/monitor/index.js');
    const app = await createApp({ home, log: { destination: 'silent' }, extensions: [createMonitorExtension({ gpu: server.gpu })] });
    server.app = app;
    // Opening migrated the schema again; the rows that only exist here made migration 5 leave the tables alone.
    expect(app.ctx.db.schemaVersion()).toBe(MIGRATIONS.length);
    await app.start();
    const service = monitorService(app.ctx)!;
    await waitFor(() => service.carryOverDone(), 10_000, 'the carry-over');
    await waitFor(() => legacyMetricTables(app.ctx.db).length === 0, 2000, 'the old tables to be dropped');
    expect(service.store.counts().raw).toBeGreaterThanOrEqual(before.raw + 9000);
    expect(service.metricsDb.get<{ n: number }>("SELECT COUNT(*) AS n FROM metric_rollup_1h WHERE labels = 'gpu=7'")?.n).toBe(3);
  }, 40_000);

  it('writes on its own connection when the writer thread is switched off', async () => {
    server = await startMonitorServer({ deps: { metricsThread: false } });
    expect(server.service.storageMode()).toBe('inline');
    await waitFor(() => server!.service.store.counts().raw > 20, 8000, 'stored samples');
    expect(legacyMetricTables(server.app.ctx.db)).toEqual([]);
  });

  it('applies monitor.nvidia_smi and monitor.enabled without a restart', async () => {
    server = await startMonitorServer();
    const { gpu, service } = server;
    expect(gpu.binaries).toEqual([]);
    server.app.ctx.config.patch({ monitor: { nvidia_smi: '/opt/nvidia/bin/nvidia-smi' } });
    expect(gpu.binaries).toEqual(['/opt/nvidia/bin/nvidia-smi']);
    expect(service.config().nvidia_smi).toBe('/opt/nvidia/bin/nvidia-smi');
    server.app.ctx.config.patch({ monitor: { idle_interval_s: 2 } }); // another change: the binary is not set again
    expect(gpu.binaries).toHaveLength(1);
    server.app.ctx.config.patch({ monitor: { nvidia_smi: '' } });
    expect(gpu.binaries).toEqual(['/opt/nvidia/bin/nvidia-smi', '']);

    const stops = gpu.stops;
    server.app.ctx.config.patch({ monitor: { enabled: false } });
    expect(gpu.stops).toBe(stops + 1);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const reads = gpu.reads;
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(gpu.reads).toBe(reads); // the sampler really stopped
    const starts = gpu.starts;
    server.app.ctx.config.patch({ monitor: { enabled: true } });
    expect(gpu.starts).toBeGreaterThan(starts);
    await waitFor(() => gpu.reads > reads, 5000, 'sampling to resume');
  }, 20_000);
});
