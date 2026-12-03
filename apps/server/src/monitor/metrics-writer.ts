/**
 * Everything that WRITES metric samples: the SQL (insert, rollup, prune), and a worker thread that runs it on its
 * own connection to `db/metrics.sqlite`.
 *
 * Why a thread: `node:sqlite` is synchronous. A batch is normally a couple of milliseconds, but the commit that
 * triggers a WAL checkpoint waits for the disk (`fsync`), and on a busy disk that was measured in seconds. On the
 * server's event loop that would freeze every request for as long; in the worker it delays nothing but the next
 * metric batch. The main thread keeps its own connection for reading (charts); under WAL a reader never waits for the
 * writer.
 *
 * This file is also the worker's entry point (it is loaded a second time, inside the thread). It must therefore stay
 * self-contained: `node:` imports only, type-only imports of anything else, and no TypeScript syntax that needs
 * compiling (enums, parameter properties), so Node can run the source directly under the test runner.
 */
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { chmodSync, statSync } from 'node:fs';

export interface Retention {
  rawS: number;
  minuteS: number;
  hourS: number;
}

/** One sample: metric name, canonical label text (`encodeLabels`), value. */
export type SampleRow = readonly [metric: string, labels: string, value: number];
/** One rollup row being carried over: time, metric, labels, count, sum, min, max, last. */
export type RollupRow = readonly [time: number, metric: string, labels: string, count: number, sum: number, min: number, max: number, last: number | null];

export const WATERMARK_1M = 'monitor.rollup_1m_until';
export const WATERMARK_1H = 'monitor.rollup_1h_until';

/**
 * Settings of a metrics connection. The data is expendable compared with the main database, so the aim is short,
 * predictable writes:
 * - WAL + `synchronous = NORMAL`: a commit is an append with no fsync; only a checkpoint syncs.
 * - `wal_autocheckpoint = 4000` pages (about 16 MB): several minutes of samples between checkpoints instead of one
 *   every few batches; `journal_size_limit` keeps the WAL file from staying large after a burst.
 */
export const METRICS_PRAGMAS =
  'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA wal_autocheckpoint = 4000; PRAGMA journal_size_limit = 67108864; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000;';
/** The reading connection on the event loop gives up quickly instead of freezing the server; the writer may wait. */
export const READER_BUSY_MS = 250;
export const WRITER_BUSY_MS = 10_000;

const INSERT_CHUNK = 40;
const statements = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

function prepared(db: DatabaseSync, sql: string): StatementSync {
  let cache = statements.get(db);
  if (!cache) {
    cache = new Map();
    statements.set(db, cache);
  }
  let statement = cache.get(sql);
  if (!statement) {
    statement = db.prepare(sql);
    cache.set(sql, statement);
  }
  return statement;
}

function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // the BEGIN itself may have failed
    }
    throw error;
  }
}

function watermark(db: DatabaseSync, key: string): number | null {
  const row = prepared(db, 'SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
  const value = row ? Number(row.value) : NaN;
  return Number.isFinite(value) ? value : null;
}

function setMeta(db: DatabaseSync, key: string, value: string, now: number): void {
  prepared(db, 'INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(key, value, now);
}

export function readWatermark(db: DatabaseSync, key: string): number | null {
  return watermark(db, key);
}

/** Store one batch of samples taken at `time`, in a single transaction. `ignore`: keep rows that already exist. */
export function insertSamples(db: DatabaseSync, time: number | null, rows: readonly (SampleRow | readonly [time: number, metric: string, labels: string, value: number])[], ignore = false): void {
  if (rows.length === 0) return;
  transaction(db, () => {
    for (let offset = 0; offset < rows.length; offset += INSERT_CHUNK) {
      const chunk = rows.slice(offset, offset + INSERT_CHUNK);
      const sql = `INSERT OR ${ignore ? 'IGNORE' : 'REPLACE'} INTO metric_samples (time, metric, labels, value) VALUES ${chunk.map(() => '(?,?,?,?)').join(',')}`;
      const params: SQLInputValue[] = [];
      for (const row of chunk) {
        if (time === null) params.push(row[0] as number, row[1] as string, row[2] as string, row[3] as number);
        else params.push(time, row[0] as string, row[1] as string, row[2] as number);
      }
      prepared(db, sql).run(...params);
    }
  });
}

/** Rollup rows of an older layout: rows already present win. */
export function insertRollups(db: DatabaseSync, table: 'metric_rollup_1m' | 'metric_rollup_1h', rows: readonly RollupRow[]): void {
  if (rows.length === 0) return;
  const statement = prepared(db, `INSERT OR IGNORE INTO ${table} (time, metric, labels, count, sum, min, max, last) VALUES (?,?,?,?,?,?,?,?)`);
  transaction(db, () => {
    for (const row of rows) statement.run(...(row as unknown as SQLInputValue[]));
  });
}

/** The tiers whose time index was dropped (OPT-12): rollups and pruning reach them through the primary key only. */
type SeriesTable = 'metric_samples' | 'metric_rollup_1m' | 'metric_rollup_1h';

/**
 * The distinct (metric, labels) of a table, by skip-scanning its primary key (metric, labels, time): a few hundred
 * index seeks, no scan of the rows. The same walk `MetricStore.labelSets` does for one metric.
 */
export function seriesOf(db: DatabaseSync, table: SeriesTable): { metric: string; labels: string }[] {
  return prepared(
    db,
    `WITH RECURSIVE m(metric) AS (
       SELECT MIN(metric) FROM ${table}
       UNION ALL
       SELECT (SELECT MIN(metric) FROM ${table} WHERE metric > m.metric) FROM m WHERE m.metric IS NOT NULL
     ), s(metric, labels) AS (
       SELECT metric, (SELECT MIN(labels) FROM ${table} WHERE metric = m.metric) FROM m WHERE m.metric IS NOT NULL
       UNION ALL
       SELECT s.metric, (SELECT MIN(labels) FROM ${table} WHERE metric = s.metric AND labels > s.labels) FROM s WHERE s.labels IS NOT NULL
     ) SELECT metric, labels FROM s WHERE labels IS NOT NULL`,
  ).all() as { metric: string; labels: string }[];
}

/** The oldest time in a table, as the smallest of each series' first time (primary-key seeks). */
function oldest(db: DatabaseSync, table: SeriesTable, series = seriesOf(db, table)): number | null {
  const first = prepared(db, `SELECT MIN(time) AS t FROM ${table} WHERE metric = ? AND labels = ?`);
  let min: number | null = null;
  for (const { metric, labels } of series) {
    const t = (first.get(metric, labels) as { t: number | null } | undefined)?.t;
    if (typeof t === 'number' && (min === null || t < min)) min = t;
  }
  return min;
}

/**
 * Fold every complete minute of raw samples into `metric_rollup_1m`, and every complete hour of those into
 * `metric_rollup_1h`. Idempotent, and it catches up after downtime from where it stopped. Each series is one range
 * of the primary key; the tables carry no time index (OPT-12).
 */
export function rollupMetrics(db: DatabaseSync, now: number): { minutes: number; hours: number } {
  const minuteEnd = Math.floor(now / 60) * 60;
  const rawSeries = seriesOf(db, 'metric_samples');
  let minuteFrom = watermark(db, WATERMARK_1M);
  if (minuteFrom === null) {
    const first = oldest(db, 'metric_samples', rawSeries);
    minuteFrom = first === null ? minuteEnd : Math.floor(first / 60) * 60;
  }
  let minutes = 0;
  if (minuteEnd > minuteFrom) {
    const from = minuteFrom;
    const fold = prepared(
      db,
      `INSERT OR REPLACE INTO metric_rollup_1m (time, metric, labels, count, sum, min, max, last)
       SELECT CAST(time / 60 AS INTEGER) * 60 AS bucket, metric, labels, COUNT(*), SUM(value), MIN(value), MAX(value), NULL
       FROM metric_samples WHERE metric = ? AND labels = ? AND time >= ? AND time < ? GROUP BY bucket`,
    );
    const last = prepared(
      db,
      `UPDATE metric_rollup_1m SET last = (
         SELECT value FROM metric_samples s
         WHERE s.metric = metric_rollup_1m.metric AND s.labels = metric_rollup_1m.labels
           AND s.time >= metric_rollup_1m.time AND s.time < metric_rollup_1m.time + 60
         ORDER BY s.time DESC LIMIT 1)
       WHERE metric = ? AND labels = ? AND time >= ? AND time < ?`,
    );
    transaction(db, () => {
      for (const { metric, labels } of rawSeries) {
        minutes += Number(fold.run(metric, labels, from, minuteEnd).changes);
        last.run(metric, labels, from, minuteEnd);
      }
      setMeta(db, WATERMARK_1M, String(minuteEnd), now);
    });
  }
  const hourEnd = Math.floor(minuteEnd / 3600) * 3600;
  let hourFrom = watermark(db, WATERMARK_1H);
  const minuteSeries = hourFrom === null || hourEnd > hourFrom ? seriesOf(db, 'metric_rollup_1m') : [];
  if (hourFrom === null) {
    const first = oldest(db, 'metric_rollup_1m', minuteSeries);
    hourFrom = first === null ? hourEnd : Math.floor(first / 3600) * 3600;
  }
  let hours = 0;
  if (hourEnd > hourFrom) {
    const from = hourFrom;
    const fold = prepared(
      db,
      `INSERT OR REPLACE INTO metric_rollup_1h (time, metric, labels, count, sum, min, max, last)
       SELECT CAST(time / 3600 AS INTEGER) * 3600 AS bucket, metric, labels, SUM(count), SUM(sum), MIN(min), MAX(max), NULL
       FROM metric_rollup_1m WHERE metric = ? AND labels = ? AND time >= ? AND time < ? GROUP BY bucket`,
    );
    const last = prepared(
      db,
      `UPDATE metric_rollup_1h SET last = (
         SELECT m.last FROM metric_rollup_1m m
         WHERE m.metric = metric_rollup_1h.metric AND m.labels = metric_rollup_1h.labels
           AND m.time >= metric_rollup_1h.time AND m.time < metric_rollup_1h.time + 3600
         ORDER BY m.time DESC LIMIT 1)
       WHERE metric = ? AND labels = ? AND time >= ? AND time < ?`,
    );
    transaction(db, () => {
      for (const { metric, labels } of minuteSeries) {
        hours += Number(fold.run(metric, labels, from, hourEnd).changes);
        last.run(metric, labels, from, hourEnd);
      }
      setMeta(db, WATERMARK_1H, String(hourEnd), now);
    });
  }
  return { minutes, hours };
}

/**
 * Delete what is older than each tier's retention. Roll up first, or unrolled raw samples are lost.
 * `maxSpanS` bounds one call to that much of the oldest raw data (and sixty times as much of the minute rollups),
 * so catching up after a long stop is spread over several calls instead of one long pause; a result with
 * `more: true` says another call is due. Deletes go series by series through the primary key (OPT-12).
 */
export function pruneMetrics(db: DatabaseSync, now: number, retention: Retention, maxSpanS = Infinity): { raw: number; minute: number; hour: number; more: boolean } {
  let more = false;
  const cut = (table: SeriesTable, horizon: number, span: number): number => {
    const series = seriesOf(db, table);
    let limit = horizon;
    if (Number.isFinite(span)) {
      const first = oldest(db, table, series);
      if (first === null || first >= horizon) return 0;
      if (first + span < horizon) {
        limit = first + span;
        more = true;
      }
    }
    const remove = prepared(db, `DELETE FROM ${table} WHERE metric = ? AND labels = ? AND time < ?`);
    let removed = 0;
    transaction(db, () => {
      for (const { metric, labels } of series) removed += Number(remove.run(metric, labels, limit).changes);
    });
    return removed;
  };
  const raw = cut('metric_samples', now - retention.rawS, maxSpanS);
  const minute = cut('metric_rollup_1m', now - retention.minuteS, maxSpanS * 60);
  const hour = cut('metric_rollup_1h', now - retention.hourS, Infinity);
  return { raw, minute, hour, more };
}

// ---- the worker ---------------------------------------------------------------------------------------------------

type WriterRequest =
  | { op: 'insert'; time: number; rows: SampleRow[] }
  | { op: 'carry_samples'; rows: (readonly [number, string, string, number])[] }
  | { op: 'carry_rollups'; table: 'metric_rollup_1m' | 'metric_rollup_1h'; rows: RollupRow[] }
  | { op: 'rollup'; now: number }
  | { op: 'prune'; now: number; retention: Retention; maxSpanS: number }
  | { op: 'meta'; key: string; value: string; now: number }
  | { op: 'checkpoint' }
  | { op: 'close' };

interface WriterReply {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

const WORKER_MARK = 'moonpie-metrics-writer';

function execute(db: DatabaseSync, request: WriterRequest): unknown {
  switch (request.op) {
    case 'insert':
      return insertSamples(db, request.time, request.rows);
    case 'carry_samples':
      return insertSamples(db, null, request.rows, true);
    case 'carry_rollups':
      return insertRollups(db, request.table, request.rows);
    case 'rollup':
      return rollupMetrics(db, request.now);
    case 'prune':
      return pruneMetrics(db, request.now, request.retention, request.maxSpanS);
    case 'meta':
      return setMeta(db, request.key, request.value, request.now);
    case 'checkpoint':
      // Fold the WAL into the file, so a file-level copy of a stopped server's db/ directory is complete.
      return db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    case 'close':
      return undefined;
  }
}

const data = workerData as { mark?: string; file?: string } | null;
if (!isMainThread && parentPort && data?.mark === WORKER_MARK && typeof data.file === 'string') {
  const port = parentPort;
  const db = new DatabaseSync(data.file);
  // 0600 whatever the umask (as db/database.ts makePrivate; this file imports nothing of the server: it runs as a
  // thread from its own source in the tests).
  try {
    if (statSync(data.file).mode & 0o077) chmodSync(data.file, 0o600);
  } catch {
    // reported by doctor
  }
  db.exec(`${METRICS_PRAGMAS} PRAGMA busy_timeout = ${WRITER_BUSY_MS};`);
  port.on('message', (message: { id: number; request: WriterRequest }) => {
    let reply: WriterReply;
    try {
      reply = { id: message.id, ok: true, result: execute(db, message.request) };
    } catch (error) {
      reply = { id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (message.request.op === 'close') {
      try {
        db.close();
      } catch {
        // nothing to do about it
      }
    }
    port.postMessage(reply);
    if (message.request.op === 'close') port.close();
  });
  port.postMessage({ id: 0, ok: true, result: 'ready' } satisfies WriterReply);
}

/**
 * The main thread's handle on the writer thread. Every call returns a promise; the event loop never waits for the
 * disk. Requests run in the order they were sent. `backlog` is how many are waiting or running: the caller sheds
 * load with it (a stalled disk must not turn into an ever-growing queue of batches in memory).
 */
export class MetricsWriter {
  private worker: Worker | null;
  private nextId = 1;
  private readonly waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private failure: Error | null = null;
  private readonly readyPromise: Promise<void>;

  constructor(file: string, onFailure: (error: Error) => void = () => undefined) {
    let ready!: () => void;
    let notReady!: (error: Error) => void;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      ready = resolve;
      notReady = reject;
    });
    // Rejections are observed by whoever awaits `ready()`; without this an unawaited failure would be "unhandled".
    this.readyPromise.catch(() => undefined);
    const fail = (error: Error): void => {
      if (this.failure) return;
      this.failure = error;
      this.worker = null;
      notReady(error);
      for (const entry of this.waiting.values()) entry.reject(error);
      this.waiting.clear();
      onFailure(error);
    };
    const worker = new Worker(new URL(import.meta.url), { workerData: { mark: WORKER_MARK, file }, name: 'moonpie-metrics-writer' });
    this.worker = worker;
    worker.on('message', (reply: WriterReply) => {
      if (reply.id === 0) return ready();
      const entry = this.waiting.get(reply.id);
      if (!entry) return;
      this.waiting.delete(reply.id);
      if (reply.ok) entry.resolve(reply.result);
      else entry.reject(new Error(reply.error ?? 'metrics writer error'));
    });
    worker.on('error', (error) => fail(error instanceof Error ? error : new Error(String(error))));
    worker.on('exit', (code) => {
      if (!this.closed) fail(new Error(`the metrics writer thread stopped (exit code ${code})`));
    });
    worker.unref();
  }

  private closed = false;

  /** Resolves once the thread has opened the database; rejects when it could not start. */
  ready(): Promise<void> {
    return this.readyPromise;
  }

  /** False once the thread has died or was closed: the caller falls back to writing on its own connection. */
  get alive(): boolean {
    return this.worker !== null && !this.closed;
  }

  /** Requests sent and not yet answered. */
  get backlog(): number {
    return this.waiting.size;
  }

  private send<T>(request: WriterRequest): Promise<T> {
    const worker = this.worker;
    if (!worker || this.closed) return Promise.reject(this.failure ?? new Error('the metrics writer is closed'));
    const id = (this.nextId += 1);
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve: resolve as (value: unknown) => void, reject });
      worker.postMessage({ id, request });
    });
  }

  insert(time: number, rows: SampleRow[]): Promise<void> {
    return this.send({ op: 'insert', time, rows });
  }

  carrySamples(rows: (readonly [number, string, string, number])[]): Promise<void> {
    return this.send({ op: 'carry_samples', rows });
  }

  carryRollups(table: 'metric_rollup_1m' | 'metric_rollup_1h', rows: RollupRow[]): Promise<void> {
    return this.send({ op: 'carry_rollups', table, rows });
  }

  rollup(now: number): Promise<{ minutes: number; hours: number }> {
    return this.send({ op: 'rollup', now });
  }

  prune(now: number, retention: Retention, maxSpanS: number): Promise<{ raw: number; minute: number; hour: number; more: boolean }> {
    return this.send({ op: 'prune', now, retention, maxSpanS });
  }

  setMeta(key: string, value: string, now: number): Promise<void> {
    return this.send({ op: 'meta', key, value, now });
  }

  checkpoint(): Promise<void> {
    return this.send({ op: 'checkpoint' });
  }

  /** Finish what was sent, close the connection and end the thread. Gives up (and kills the thread) after `timeoutMs`. */
  async close(timeoutMs = 5000): Promise<void> {
    const worker = this.worker;
    if (!worker || this.closed) return;
    // The thread does not keep the process alive on its own; while it finishes its last writes it must.
    worker.ref();
    const done = this.send<void>({ op: 'close' }).catch(() => undefined);
    this.closed = true;
    let timer: NodeJS.Timeout | null = null;
    await Promise.race([done, new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
    if (timer) clearTimeout(timer);
    this.worker = null;
    await worker.terminate().catch(() => undefined);
    for (const entry of this.waiting.values()) entry.reject(new Error('the metrics writer was closed'));
    this.waiting.clear();
  }
}
