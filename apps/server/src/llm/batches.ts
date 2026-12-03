import { BatchCreateSchema, type Batch, type BatchResult, type Settings } from '@moonpie/shared';
import type { Logger } from 'pino';
import type { KeyStore } from '../auth/keys.js';
import type { Principal } from '../auth/principal.js';
import type { UserStore } from '../auth/users.js';
import type { Database } from '../db/database.js';
import { ApiError, toApiError } from '../http/errors.js';
import { randomId } from '../util/crypto.js';
import { isRecord, nowS } from '../util/misc.js';
import type { LlmGateway } from './gateway.js';

interface BatchRow {
  id: string;
  key_id: string | null;
  user_id: string | null;
  status: Batch['status'];
  concurrency: number;
  total: number;
  metadata: string;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  [key: string]: unknown;
}

interface ItemRow {
  batch_id: string;
  idx: number;
  custom_id: string | null;
  status: BatchResult['status'];
  body: string;
  status_code: number | null;
  response: string | null;
  error_code: string | null;
  error_message: string | null;
  [key: string]: unknown;
}

interface ActiveBatch {
  aborts: Set<AbortController>;
  running: number;
  cancelled: boolean;
}

/**
 * `/v1/batches`: many chat-completion requests in one submission. Items run at `batch` class through the same
 * queue as everything else, so they only take slots nothing more urgent wants. Every state change is written to
 * the database first: after a restart, unfinished batches pick up where they stopped.
 */
export class BatchRunner {
  private readonly active = new Map<string, ActiveBatch>();
  private gateway: LlmGateway | null = null;
  private stopped = false;

  constructor(
    private readonly db: Database,
    private readonly keys: KeyStore,
    private readonly users: UserStore,
    private readonly settings: () => Settings,
    private readonly log: Logger,
  ) {}

  /** The gateway is built after the runner (it needs the full context), so it is attached here. */
  attach(gateway: LlmGateway): void {
    this.gateway = gateway;
  }

  private toBatch(row: BatchRow): Batch {
    const counts = { completed: 0, failed: 0, cancelled: 0, pending: 0 };
    const rows = this.db.all<{ status: string; n: number }>('SELECT status, COUNT(*) AS n FROM batch_items WHERE batch_id = ? GROUP BY status', row.id);
    for (const { status, n } of rows) {
      if (status === 'completed' || status === 'failed' || status === 'cancelled') counts[status] = n;
      else counts.pending += n;
    }
    return {
      id: row.id,
      object: 'batch',
      status: row.status,
      endpoint: '/v1/chat/completions',
      created_at: row.created_at,
      started_at: row.started_at,
      finished_at: row.finished_at,
      concurrency: row.concurrency,
      request_counts: { total: row.total, ...counts },
      metadata: JSON.parse(row.metadata) as Record<string, string>,
    };
  }

  private ownedRow(id: string, principal: Principal): BatchRow {
    const row = this.db.get<BatchRow>('SELECT * FROM batches WHERE id = ?', id);
    const owner = principal.kind === 'key' ? row?.key_id === principal.key.id : row?.user_id === principal.user.id;
    const admin = principal.kind === 'key' ? principal.key.scopes.includes('admin') : principal.user.role === 'owner';
    // Another key's batch looks exactly like a missing one.
    if (!row || (!owner && !admin)) throw new ApiError(404, 'not_found', `no batch ${id}`);
    return row;
  }

  create(principal: Principal, input: unknown): Batch {
    const gateway = this.requireGateway();
    const parsed = BatchCreateSchema.safeParse(input);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new ApiError(400, 'invalid_request', `${issue?.path.join('.') || 'body'}: ${issue?.message ?? 'invalid'}`);
    }
    const settings = this.settings().batches;
    const { requests, metadata } = parsed.data;
    if (requests.length > settings.max_items) {
      throw new ApiError(400, 'invalid_request', `a batch may hold at most ${settings.max_items} requests (got ${requests.length})`);
    }
    requests.forEach((item, index) => {
      if (!Array.isArray(item.body.messages)) throw new ApiError(400, 'invalid_request', `requests.${index}.body.messages: an array of chat messages`);
      if (item.body.stream === true) throw new ApiError(400, 'invalid_request', `requests.${index}.body.stream: batch requests cannot stream`);
      // Fails the whole submission early for an unknown or forbidden model, or an exhausted quota.
      gateway.admit(principal, item.body.model, 'batch');
    });
    const id = `batch_${randomId(20)}`;
    const concurrency = Math.min(parsed.data.concurrency ?? settings.max_concurrency, settings.max_concurrency);
    this.db.transaction(() => {
      this.db.run(
        'INSERT INTO batches (id, key_id, user_id, status, concurrency, total, metadata, created_at) VALUES (?,?,?,?,?,?,?,?)',
        id,
        principal.kind === 'key' ? principal.key.id : null,
        principal.kind === 'session' ? principal.user.id : null,
        'queued',
        concurrency,
        requests.length,
        JSON.stringify(metadata),
        nowS(),
      );
      requests.forEach((item, index) => {
        this.db.run(
          "INSERT INTO batch_items (batch_id, idx, custom_id, status, body) VALUES (?,?,?,'pending',?)",
          id,
          index,
          item.custom_id ?? null,
          JSON.stringify(item.body),
        );
      });
    });
    this.pump(id);
    return this.get(principal, id);
  }

  get(principal: Principal, id: string): Batch {
    return this.toBatch(this.ownedRow(id, principal));
  }

  list(principal: Principal, limit = 100): Batch[] {
    const rows =
      principal.kind === 'key'
        ? this.db.all<BatchRow>('SELECT * FROM batches WHERE key_id = ? ORDER BY created_at DESC LIMIT ?', principal.key.id, limit)
        : this.db.all<BatchRow>('SELECT * FROM batches WHERE user_id = ? ORDER BY created_at DESC LIMIT ?', principal.user.id, limit);
    return rows.map((row) => this.toBatch(row));
  }

  results(principal: Principal, id: string): BatchResult[] {
    this.ownedRow(id, principal);
    return this.db.all<ItemRow>('SELECT * FROM batch_items WHERE batch_id = ? ORDER BY idx', id).map((item) => ({
      index: item.idx,
      custom_id: item.custom_id,
      status: item.status,
      response: item.status_code === null ? null : { status_code: item.status_code, body: item.response ? (JSON.parse(item.response) as unknown) : null },
      error: item.error_code ? { code: item.error_code, message: item.error_message ?? '' } : null,
    }));
  }

  cancel(principal: Principal, id: string): Batch {
    const row = this.ownedRow(id, principal);
    if (row.status === 'queued' || row.status === 'running') {
      this.db.transaction(() => {
        this.db.run("UPDATE batches SET status = 'cancelling' WHERE id = ?", id);
        this.db.run("UPDATE batch_items SET status = 'cancelled', finished_at = ? WHERE batch_id = ? AND status = 'pending'", nowS(), id);
      });
      const active = this.active.get(id);
      if (active) {
        active.cancelled = true;
        for (const abort of active.aborts) abort.abort();
      }
      this.settle(id);
    }
    return this.get(principal, id);
  }

  /** Continue batches a previous run left unfinished. Items that were mid-flight are run again. */
  resume(): number {
    const rows = this.db.all<BatchRow>("SELECT * FROM batches WHERE status IN ('queued','running','cancelling')");
    for (const row of rows) {
      if (row.status === 'cancelling') {
        this.db.run("UPDATE batch_items SET status = 'cancelled', finished_at = ? WHERE batch_id = ? AND status IN ('pending','running')", nowS(), row.id);
        this.settle(row.id);
        continue;
      }
      this.db.run("UPDATE batch_items SET status = 'pending', started_at = NULL WHERE batch_id = ? AND status = 'running'", row.id);
      this.pump(row.id);
    }
    return rows.length;
  }

  private requireGateway(): LlmGateway {
    if (!this.gateway) throw new Error('BatchRunner used before attach()');
    return this.gateway;
  }

  /** The principal a batch runs as, re-read for every item so a disabled key stops its batch. */
  private principalFor(row: BatchRow): Principal {
    if (row.key_id) {
      const key = this.keys.get(row.key_id);
      if (!key || !this.keys.usable(key)) {
        throw new ApiError(401, 'unauthorized', 'the API key that submitted this batch is no longer valid');
      }
      return { kind: 'key', key: this.keys.cap(key) };
    }
    const user = row.user_id ? this.users.get(row.user_id) : null;
    if (!user || user.disabled) throw new ApiError(401, 'unauthorized', 'the user who submitted this batch no longer exists');
    return { kind: 'session', user, sessionHash: '', csrf: '', expiresAt: 0 };
  }

  /** Start pending items until the batch's concurrency cap is reached. */
  private pump(id: string): void {
    if (this.stopped) return;
    const row = this.db.get<BatchRow>('SELECT * FROM batches WHERE id = ?', id);
    if (!row || (row.status !== 'queued' && row.status !== 'running')) return;
    let active = this.active.get(id);
    if (!active) {
      active = { aborts: new Set(), running: 0, cancelled: false };
      this.active.set(id, active);
    }
    while (active.running < row.concurrency && !active.cancelled) {
      const item = this.db.get<ItemRow>("SELECT * FROM batch_items WHERE batch_id = ? AND status = 'pending' ORDER BY idx LIMIT 1", id);
      if (!item) break;
      if (row.status === 'queued') {
        this.db.run("UPDATE batches SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'", nowS(), id);
        row.status = 'running';
      }
      this.db.run("UPDATE batch_items SET status = 'running', started_at = ? WHERE batch_id = ? AND idx = ?", nowS(), id, item.idx);
      active.running += 1;
      void this.runItem(row, item, active);
    }
    this.settle(id);
  }

  private async runItem(row: BatchRow, item: ItemRow, active: ActiveBatch): Promise<void> {
    const gateway = this.requireGateway();
    const abort = new AbortController();
    active.aborts.add(abort);
    try {
      const body: unknown = JSON.parse(item.body);
      if (!isRecord(body)) throw new ApiError(400, 'invalid_request', 'the request body is not an object');
      const principal = this.principalFor(row);
      const admission = gateway.admit(principal, body.model, 'batch');
      const result = await gateway.runJson({
        admission,
        requestId: `req_${randomId(20)}`,
        route: '/v1/batches',
        kind: 'chat',
        body,
        clientIp: null,
        batchId: row.id,
        signal: abort.signal,
      });
      this.db.run(
        "UPDATE batch_items SET status = 'completed', status_code = 200, response = ?, finished_at = ? WHERE batch_id = ? AND idx = ?",
        JSON.stringify(result.body),
        nowS(),
        row.id,
        item.idx,
      );
    } catch (error) {
      if (this.stopped) return; // Shutdown: the item stays `running` in the database and is rerun on resume.
      const fault = toApiError(error);
      const status = fault.code === 'cancelled' || active.cancelled ? 'cancelled' : 'failed';
      this.db.run(
        'UPDATE batch_items SET status = ?, status_code = ?, error_code = ?, error_message = ?, finished_at = ? WHERE batch_id = ? AND idx = ?',
        status,
        status === 'cancelled' ? null : fault.status,
        fault.code,
        fault.message,
        nowS(),
        row.id,
        item.idx,
      );
    } finally {
      active.aborts.delete(abort);
      active.running -= 1;
      if (!this.stopped) {
        this.pump(row.id);
        this.settle(row.id);
      }
    }
  }

  /** Close the batch once no item is pending or running. */
  private settle(id: string): void {
    const open = this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM batch_items WHERE batch_id = ? AND status IN ('pending','running')", id)?.n ?? 0;
    const active = this.active.get(id);
    if (open > 0 || (active && active.running > 0)) return;
    const row = this.db.get<BatchRow>('SELECT * FROM batches WHERE id = ?', id);
    if (!row || row.status === 'completed' || row.status === 'cancelled' || row.status === 'failed') return;
    const done = this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM batch_items WHERE batch_id = ? AND status = 'completed'", id)?.n ?? 0;
    const status: Batch['status'] = row.status === 'cancelling' ? 'cancelled' : done === 0 ? 'failed' : 'completed';
    this.db.run('UPDATE batches SET status = ?, finished_at = ? WHERE id = ?', status, nowS(), id);
    this.active.delete(id);
    this.log.info({ batch: id, status, total: row.total }, 'batch finished');
  }

  /** Remove finished batches older than the retention period. */
  prune(): number {
    const horizon = nowS() - this.settings().batches.result_retention_days * 86400;
    return this.db.run("DELETE FROM batches WHERE finished_at IS NOT NULL AND finished_at < ? AND status IN ('completed','cancelled','failed')", horizon).changes;
  }

  /** Shutdown: abort running items without marking them, so `resume()` reruns them after the restart. */
  stop(): void {
    this.stopped = true;
    for (const active of this.active.values()) {
      for (const abort of active.aborts) abort.abort();
    }
  }
}
