import { existsSync, renameSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Database, type Row } from '../db/database.js';
import { dropEmptyLegacyMetricTables } from '../db/migrations.js';
import { METRICS_PRAGMAS, READER_BUSY_MS, WATERMARK_1H, WATERMARK_1M, insertRollups, insertSamples, type MetricsWriter, type RollupRow } from './metrics-writer.js';

/**
 * Versioned schema of `db/metrics.sqlite` (`PRAGMA user_version`), separate from the main database's chain in
 * `src/db/migrations.ts`. Entry N-1 moves the file from version N-1 to N. Never edit a released entry: append.
 *
 * The monitor has its own file so that its writes (a batch every few seconds, a rollup every minute, pruning) never
 * take the write lock of the main database or grow its WAL: a request that records its usage is never queued behind
 * a metric batch, and a checkpoint of the main database never has metric pages to flush.
 */
export const METRICS_MIGRATIONS: readonly string[] = [
  // 1: raw samples (24 h), 1-minute rollups (30 d), 1-hour rollups (1 y), each rollup with the last value of its bucket.
  `
  CREATE TABLE metric_samples (
    time REAL NOT NULL,
    metric TEXT NOT NULL,
    labels TEXT NOT NULL DEFAULT '',
    value REAL NOT NULL,
    PRIMARY KEY (metric, labels, time)
  ) WITHOUT ROWID;
  CREATE INDEX metric_samples_time ON metric_samples(time);

  CREATE TABLE metric_rollup_1m (
    time INTEGER NOT NULL,
    metric TEXT NOT NULL,
    labels TEXT NOT NULL DEFAULT '',
    count INTEGER NOT NULL,
    sum REAL NOT NULL,
    min REAL NOT NULL,
    max REAL NOT NULL,
    last REAL,
    PRIMARY KEY (metric, labels, time)
  ) WITHOUT ROWID;
  CREATE INDEX metric_rollup_1m_time ON metric_rollup_1m(time);

  CREATE TABLE metric_rollup_1h (
    time INTEGER NOT NULL,
    metric TEXT NOT NULL,
    labels TEXT NOT NULL DEFAULT '',
    count INTEGER NOT NULL,
    sum REAL NOT NULL,
    min REAL NOT NULL,
    max REAL NOT NULL,
    last REAL,
    PRIMARY KEY (metric, labels, time)
  ) WITHOUT ROWID;
  CREATE INDEX metric_rollup_1h_time ON metric_rollup_1h(time);

  -- Rollup watermarks, and when the carry-over from the main database last finished.
  CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at REAL NOT NULL
  );
  `,
];

/** Apply every metrics migration newer than the file's version. Returns the versions applied. */
export function migrateMetrics(db: Database): number[] {
  const applied: number[] = [];
  const current = db.schemaVersion();
  const latest = METRICS_MIGRATIONS.length;
  if (current > latest) throw new Error(`metrics database schema version ${current} is newer than this server understands (${latest}); upgrade the server`);
  for (let version = current + 1; version <= latest; version += 1) {
    db.transaction(() => {
      db.exec(METRICS_MIGRATIONS[version - 1] as string);
      db.exec(`PRAGMA user_version = ${version}`);
    });
    applied.push(version);
  }
  return applied;
}

/**
 * The time indexes of the raw and minute tiers are not used any more: rollups and pruning go series by series through
 * the primary key (OPT-12), and charts always did. They were 43 % of the file. Dropped here rather than by a schema
 * version so that an older server, after a rollback, still opens the file (it only reads more slowly). The pages are
 * reused by new rows; `VACUUM` gives them back to the disk.
 */
export const DROPPED_TIME_INDEXES = ['metric_samples_time', 'metric_rollup_1m_time'] as const;

export function dropTimeIndexes(db: Database): void {
  for (const index of DROPPED_TIME_INDEXES) db.exec(`DROP INDEX IF EXISTS ${index}`);
}

/** Open (and create or upgrade) the metrics database. `:memory:` gives tests a private one. */
export function openMetricsDb(file: string): Database {
  const db = new Database(file);
  try {
    // Database() set busy_timeout for the main database's needs; this connection is the event loop's reader.
    db.exec(`${METRICS_PRAGMAS} PRAGMA busy_timeout = ${READER_BUSY_MS};`);
    migrateMetrics(db);
    dropTimeIndexes(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/**
 * Open the metrics database; a file that cannot be opened or upgraded (truncated, not a database) is set aside as
 * `<file>.corrupt-<time>` and a new one is started, because losing charts must never keep the server from starting.
 * `onReset` is told why.
 */
export function openMetricsDbOrReset(file: string, onReset: (reason: string, movedTo: string | null) => void): Database {
  try {
    return openMetricsDb(file);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // A newer schema is not corruption: refuse, as the main database does.
    if (/newer than this server understands/.test(reason) || file === ':memory:') throw error;
    let movedTo: string | null = null;
    try {
      const target = `${file}.corrupt-${Date.now()}`;
      if (existsSync(file)) {
        renameSync(file, target);
        movedTo = target;
      }
      for (const suffix of ['-wal', '-shm']) rmSync(`${file}${suffix}`, { force: true });
    } catch {
      movedTo = null;
    }
    onReset(reason, movedTo);
    return openMetricsDb(file);
  }
}

/**
 * A consistent copy of a metrics database into a new file, through a second, read-only connection. Safe while the
 * server is writing: under WAL a reader sees one snapshot and never blocks the writer (and is never blocked by it).
 * The copy is a plain single-file database (no `-wal`), ready to be put back as `db/metrics.sqlite`.
 */
export function backupMetricsDb(sourceFile: string, targetFile: string): void {
  const source = new DatabaseSync(sourceFile, { readOnly: true });
  try {
    source.exec('PRAGMA busy_timeout = 5000;');
    source.prepare('VACUUM INTO ?').run(targetFile);
  } finally {
    source.close();
  }
}

const CARRY_STATE = 'carry_over';
const CARRY_TABLES = ['metric_rollup_1h', 'metric_rollup_1m', 'metric_samples'] as const;
const LEGACY_WATERMARKS = [WATERMARK_1M, WATERMARK_1H] as const;

export interface CarryOverResult {
  /** Rows moved by this call. */
  moved: number;
  /** True once nothing is left in the main database's metric tables. */
  done: boolean;
}

/** Where carried rows are written: the writer thread in the running server, the connection itself otherwise. */
export interface CarrySink {
  samples(rows: (readonly [number, string, string, number])[]): void | Promise<void>;
  rollups(table: 'metric_rollup_1m' | 'metric_rollup_1h', rows: RollupRow[]): void | Promise<void>;
  setMeta(key: string, value: string, now: number): void | Promise<void>;
}

export function directSink(metrics: Database): CarrySink {
  return {
    samples: (rows) => insertSamples(metrics.raw, null, rows, true),
    rollups: (table, rows) => insertRollups(metrics.raw, table, rows),
    setMeta: (key, value, now) => {
      metrics.run('INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', key, value, now);
    },
  };
}

export function writerSink(writer: MetricsWriter): CarrySink {
  return { samples: (rows) => writer.carrySamples(rows), rollups: (table, rows) => writer.carryRollups(table, rows), setMeta: (key, value, now) => writer.setMeta(key, value, now) };
}

/**
 * Before the monitor had its own file, samples and rollups lived in the main database (`metric_samples`,
 * `metric_rollup_1m`, `metric_rollup_1h`, created by migration 2; the `last` column of the rollups was added by the
 * monitor itself on some installs and is absent on others). This moves them over, a bounded batch at a time, and
 * then drops those tables. A plain schema migration cannot do the drop for such a database: it runs when the file
 * is opened, before a single row has been carried. So migration 5 only drops tables that are already empty, and a
 * table that still had rows is dropped here, when its last batch is gone (or at the next start, if the server died
 * in between): in both places a table is dropped only when it is empty.
 *
 * The order is hour rollups, minute rollups, raw samples: the long history first, since raw samples are also covered
 * by the minute rollups. Rows already present in the metrics database win (`INSERT OR IGNORE`), so a crash between
 * the copy and the delete of a batch repeats that batch harmlessly.
 */
export class LegacyMetricsCarryOver {
  private finished: boolean;
  private tableIndex = 0;
  private readonly hasLast = new Map<string, boolean>();
  private sink: CarrySink;

  constructor(
    private readonly main: Database,
    private readonly metrics: Database,
    private readonly batchRows = 4000,
    sink?: CarrySink,
  ) {
    this.sink = sink ?? directSink(metrics);
    // Looked at afresh at every start (three index probes) rather than remembered: a restored backup of an older
    // main database brings its metric tables back, and they are carried over like the first time.
    this.finished = CARRY_TABLES.every((table) => !this.legacyTable(table) || this.main.get(`SELECT 1 AS x FROM ${table} LIMIT 1`) === undefined);
    // Emptied by an earlier run that did not get to the drop.
    if (this.finished) this.dropLegacyTables();
  }

  /** Remove the emptied tables from the main database. Failing (a locked database) is harmless: the next start retries. */
  private dropLegacyTables(): void {
    try {
      this.main.transaction(() => dropEmptyLegacyMetricTables(this.main));
    } catch {
      // Empty tables that stay a little longer cost nothing.
    }
  }

  get done(): boolean {
    return this.finished;
  }

  setSink(sink: CarrySink): void {
    this.sink = sink;
  }

  private legacyTable(table: string): boolean {
    return this.main.all<{ name: string }>(`PRAGMA table_info(${table})`).length > 0;
  }

  /**
   * What must happen before the first rollup in the new file: take over the rollup watermarks, and the raw samples
   * newer than the minute watermark (at most what one minute of sampling wrote, unless the server crashed), so the
   * minute that was open when the old layout stopped is rolled up like any other. Cheap and synchronous, on the
   * metrics connection itself: call once at start, before the writer thread exists.
   */
  prepare(now: number): void {
    if (this.finished) return;
    const direct = directSink(this.metrics);
    for (const key of LEGACY_WATERMARKS) {
      const old = this.main.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', key);
      const mine = this.metrics.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', key);
      if (old && !mine && Number.isFinite(Number(old.value))) void direct.setMeta(key, old.value, now);
    }
    if (!this.legacyTable('metric_samples')) return;
    const mark = Number(this.metrics.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', LEGACY_WATERMARKS[0])?.value);
    if (!Number.isFinite(mark)) return;
    const rows = this.main.all<Row & { time: number; metric: string; labels: string; value: number }>('SELECT time, metric, labels, value FROM metric_samples WHERE time >= ? ORDER BY time LIMIT 50000', mark);
    if (rows.length > 0) void direct.samples(rows.map((row) => [row.time, row.metric, row.labels, row.value] as const));
  }

  /**
   * Move batches until `budgetMs` is used up or nothing is left. Reading and deleting in the main database happens
   * here, a few milliseconds per batch; the writing happens wherever the sink does it.
   */
  async step(now: number, budgetMs = 20): Promise<CarryOverResult> {
    if (this.finished) return { moved: 0, done: true };
    const deadline = performance.now() + budgetMs;
    let moved = 0;
    while (this.tableIndex < CARRY_TABLES.length) {
      const table = CARRY_TABLES[this.tableIndex] as (typeof CARRY_TABLES)[number];
      const n = await this.moveBatch(table);
      moved += n;
      if (n < this.batchRows) this.tableIndex += 1;
      if (performance.now() >= deadline) break;
    }
    if (this.tableIndex >= CARRY_TABLES.length) {
      this.finished = true;
      this.tableIndex = 0;
      await this.sink.setMeta(CARRY_STATE, 'done', now);
      this.main.run(`DELETE FROM settings WHERE key IN (${LEGACY_WATERMARKS.map(() => '?').join(',')})`, ...LEGACY_WATERMARKS);
      this.dropLegacyTables();
    }
    return { moved, done: this.finished };
  }

  private async moveBatch(table: (typeof CARRY_TABLES)[number]): Promise<number> {
    if (!this.legacyTable(table)) return 0;
    let withLast = this.hasLast.get(table);
    if (withLast === undefined) {
      withLast = table !== 'metric_samples' && this.main.all<{ name: string }>(`PRAGMA table_info(${table})`).some((column) => column.name === 'last');
      this.hasLast.set(table, withLast);
    }
    const columns = table === 'metric_samples' ? 'time, metric, labels, value' : `time, metric, labels, count, sum, min, max, ${withLast ? 'last' : 'NULL AS last'}`;
    // Primary-key order: the batch is one contiguous range of the table, deleted with one range condition.
    const rows = this.main.all<Row>(`SELECT ${columns} FROM ${table} ORDER BY metric, labels, time LIMIT ?`, this.batchRows);
    if (rows.length === 0) return 0;
    if (table === 'metric_samples') await this.sink.samples(rows.map((row) => [row.time as number, row.metric as string, row.labels as string, row.value as number] as const));
    else {
      await this.sink.rollups(
        table,
        rows.map((row) => [row.time as number, row.metric as string, row.labels as string, row.count as number, row.sum as number, row.min as number, row.max as number, (row.last as number | null) ?? null] as const),
      );
    }
    // Only after the copy is committed. A crash in between leaves the batch in both files; the next run repeats it.
    const lastRow = rows[rows.length - 1] as Row;
    this.main.run(`DELETE FROM ${table} WHERE (metric, labels, time) <= (?, ?, ?)`, lastRow.metric as string, lastRow.labels as string, lastRow.time as number);
    return rows.length;
  }
}
