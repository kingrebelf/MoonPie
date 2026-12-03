import type { WebhookAction, WebhookDelivery, WebhookDeliveryStatus, WebhookSignatureScheme } from '@moonpie/shared';
import type { Database } from '../db/database.js';

/** Tables of migration 10 (src/db/migrations.ts). */

export interface WebhookRow {
  id: string;
  owner: string;
  key_id: string | null;
  user_id: string | null;
  name: string;
  description: string;
  enabled: boolean;
  token_hash: string;
  token_hint: string;
  signature_scheme: WebhookSignatureScheme | null;
  signature_header: string | null;
  /** Sealed with the server's master key. */
  signature_secret: string | null;
  ip_allow: string[];
  action: WebhookAction;
  rate_per_min: number;
  max_active: number;
  delivery_count: number;
  created_at: number;
  updated_at: number;
}

export interface DeliveryRow extends WebhookDelivery {
  fresh_project: boolean;
}

type Raw = Record<string, unknown>;

const str = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value === '') return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function toWebhook(raw: Raw): WebhookRow {
  return {
    id: String(raw.id),
    owner: String(raw.owner),
    key_id: str(raw.key_id),
    user_id: str(raw.user_id),
    name: String(raw.name),
    description: String(raw.description ?? ''),
    enabled: Number(raw.enabled) === 1,
    token_hash: String(raw.token_hash),
    token_hint: String(raw.token_hint),
    signature_scheme: raw.signature_header ? ((str(raw.signature_scheme) ?? 'moonpie-v1') as WebhookSignatureScheme) : null,
    signature_header: str(raw.signature_header),
    signature_secret: str(raw.signature_secret),
    ip_allow: parseJson<string[]>(raw.ip_allow, []),
    action: parseJson<WebhookAction>(raw.action, { type: 'job', kind: 'image', params: {} }),
    rate_per_min: Number(raw.rate_per_min),
    max_active: Number(raw.max_active),
    delivery_count: Number(raw.delivery_count),
    created_at: Number(raw.created_at),
    updated_at: Number(raw.updated_at),
  };
}

function toDelivery(raw: Raw): DeliveryRow {
  return {
    id: String(raw.id),
    webhook_id: String(raw.webhook_id),
    received_at: Number(raw.received_at),
    finished_at: raw.finished_at === null || raw.finished_at === undefined ? null : Number(raw.finished_at),
    status: String(raw.status) as WebhookDeliveryStatus,
    http_status: Number(raw.http_status),
    test: Number(raw.test) === 1,
    session_id: str(raw.session_id),
    project_id: str(raw.project_id),
    fresh_project: Number(raw.fresh_project) === 1,
    job_ids: parseJson<string[]>(raw.job_ids, []),
    body_excerpt: String(raw.body_excerpt ?? ''),
    error: str(raw.error),
    client_ip: str(raw.client_ip),
    idempotency_key: str(raw.idempotency_key),
  };
}

export class WebhookStore {
  constructor(private readonly db: Database) {}

  insert(row: WebhookRow): void {
    this.db.run(
      `INSERT INTO webhooks (id, owner, key_id, user_id, name, description, enabled, token_hash, token_hint, signature_scheme, signature_header, signature_secret,
        ip_allow, action, rate_per_min, max_active, delivery_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id, row.owner, row.key_id, row.user_id, row.name, row.description, row.enabled ? 1 : 0, row.token_hash, row.token_hint, row.signature_scheme,
      row.signature_header, row.signature_secret, JSON.stringify(row.ip_allow), JSON.stringify(row.action), row.rate_per_min, row.max_active, row.delivery_count,
      row.created_at, row.updated_at,
    );
  }

  save(row: WebhookRow): void {
    this.db.run(
      `UPDATE webhooks SET name = ?, description = ?, enabled = ?, token_hash = ?, token_hint = ?, signature_scheme = ?, signature_header = ?,
        signature_secret = ?, ip_allow = ?, action = ?, rate_per_min = ?, max_active = ?, updated_at = ? WHERE id = ?`,
      row.name, row.description, row.enabled ? 1 : 0, row.token_hash, row.token_hint, row.signature_scheme, row.signature_header, row.signature_secret,
      JSON.stringify(row.ip_allow), JSON.stringify(row.action), row.rate_per_min, row.max_active, row.updated_at, row.id,
    );
  }

  get(id: string): WebhookRow | null {
    const raw = this.db.get('SELECT * FROM webhooks WHERE id = ?', id);
    return raw ? toWebhook(raw) : null;
  }

  byTokenHash(hash: string): WebhookRow | null {
    const raw = this.db.get('SELECT * FROM webhooks WHERE token_hash = ?', hash);
    return raw ? toWebhook(raw) : null;
  }

  list(owner?: string): WebhookRow[] {
    const rows = owner ? this.db.all('SELECT * FROM webhooks WHERE owner = ? ORDER BY created_at', owner) : this.db.all('SELECT * FROM webhooks ORDER BY created_at');
    return rows.map(toWebhook);
  }

  count(owner: string): number {
    return Number(this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM webhooks WHERE owner = ?', owner)?.n ?? 0);
  }

  delete(id: string): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM webhook_deliveries WHERE webhook_id = ?', id);
      this.db.run('DELETE FROM webhooks WHERE id = ?', id);
    });
  }

  // ---- deliveries ----

  insertDelivery(row: DeliveryRow): void {
    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO webhook_deliveries (id, webhook_id, received_at, finished_at, status, http_status, test, session_id, project_id, fresh_project, job_ids,
          body_excerpt, error, client_ip, idempotency_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.id, row.webhook_id, row.received_at, row.finished_at, row.status, row.http_status, row.test ? 1 : 0, row.session_id, row.project_id,
        row.fresh_project ? 1 : 0, JSON.stringify(row.job_ids), row.body_excerpt, row.error, row.client_ip, row.idempotency_key,
      );
      this.db.run('UPDATE webhooks SET delivery_count = delivery_count + 1 WHERE id = ?', row.webhook_id);
    });
  }

  updateDelivery(id: string, patch: Partial<Pick<DeliveryRow, 'status' | 'http_status' | 'finished_at' | 'session_id' | 'project_id' | 'fresh_project' | 'job_ids' | 'error' | 'idempotency_key'>>): void {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    for (const [key, value] of Object.entries(patch)) {
      sets.push(`${key} = ?`);
      values.push(key === 'job_ids' ? JSON.stringify(value) : typeof value === 'boolean' ? (value ? 1 : 0) : (value as string | number | null));
    }
    if (sets.length) this.db.run(`UPDATE webhook_deliveries SET ${sets.join(', ')} WHERE id = ?`, ...values, id);
  }

  getDelivery(id: string): DeliveryRow | null {
    const raw = this.db.get('SELECT * FROM webhook_deliveries WHERE id = ?', id);
    return raw ? toDelivery(raw) : null;
  }

  deliveries(webhookId: string, limit: number, before?: number): DeliveryRow[] {
    const rows = before !== undefined
      ? this.db.all('SELECT * FROM webhook_deliveries WHERE webhook_id = ? AND received_at < ? ORDER BY received_at DESC LIMIT ?', webhookId, before, limit)
      : this.db.all('SELECT * FROM webhook_deliveries WHERE webhook_id = ? ORDER BY received_at DESC LIMIT ?', webhookId, limit);
    return rows.map(toDelivery);
  }

  /** The accepted delivery that carried this idempotency key, if it is still in the log. */
  byIdempotencyKey(webhookId: string, key: string): DeliveryRow | null {
    const raw = this.db.get('SELECT * FROM webhook_deliveries WHERE webhook_id = ? AND idempotency_key = ?', webhookId, key);
    return raw ? toDelivery(raw) : null;
  }

  /** Deliveries whose jobs may still be queued or running. */
  startedJobs(webhookId: string): DeliveryRow[] {
    return this.db.all(`SELECT * FROM webhook_deliveries WHERE webhook_id = ? AND status = 'started'`, webhookId).map(toDelivery);
  }

  lastDelivery(webhookId: string): DeliveryRow | null {
    return this.deliveries(webhookId, 1)[0] ?? null;
  }

  /** Fresh projects made by this webhook's runs, newest first. */
  freshProjects(webhookId: string): string[] {
    return this.db
      .all<{ project_id: string }>('SELECT project_id FROM webhook_deliveries WHERE webhook_id = ? AND fresh_project = 1 AND project_id IS NOT NULL ORDER BY received_at DESC', webhookId)
      .map((row) => row.project_id);
  }

  /**
   * Keep the newest `keep` refused entries and, separately, the newest `keep` other entries of a webhook. Refusals are
   * counted apart so a flood of bad calls can never push accepted deliveries (and their idempotency keys) out.
   */
  prune(webhookId: string, keep: number): void {
    this.db.transaction(() => {
      this.db.run(
        `DELETE FROM webhook_deliveries WHERE webhook_id = ? AND status = 'refused' AND id NOT IN
          (SELECT id FROM webhook_deliveries WHERE webhook_id = ? AND status = 'refused' ORDER BY received_at DESC LIMIT ?)`,
        webhookId, webhookId, keep,
      );
      this.db.run(
        `DELETE FROM webhook_deliveries WHERE webhook_id = ? AND status NOT IN ('queued', 'running', 'refused') AND id NOT IN
          (SELECT id FROM webhook_deliveries WHERE webhook_id = ? AND status != 'refused' ORDER BY received_at DESC LIMIT ?)`,
        webhookId, webhookId, keep,
      );
    });
  }

  /** At start: runs a stopped process left behind cannot finish. */
  failUnfinished(reason: string, at: number): number {
    return this.db.run(`UPDATE webhook_deliveries SET status = 'failed', error = ?, finished_at = ? WHERE status IN ('queued', 'running')`, reason, at).changes;
  }
}
