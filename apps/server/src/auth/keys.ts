import {
  ApiKeyCreateSchema, ApiKeyUpdateSchema, LegacyKeyImportItemSchema,
  type ApiKey, type ApiKeyCreate, type ApiKeyUpdate, type LegacyKeyImportItem, type PriorityClass, type Scope,
} from '@moonpie/shared';
import type { Database } from '../db/database.js';
import { ApiError } from '../http/errors.js';
import { parseCidr } from '../util/cidr.js';
import { constantTimeEqual, randomId, randomToken, sha256Hex } from '../util/crypto.js';
import { nowS } from '../util/misc.js';

interface KeyRow {
  id: string;
  key_hash: string;
  prefix: string;
  last_four: string;
  name: string;
  scopes: string;
  models: string;
  rpm: number;
  tpm: number;
  max_concurrent: number;
  monthly_token_quota: number;
  daily_job_quota: number;
  priority: PriorityClass;
  ip_allow: string;
  expires_at: number | null;
  enabled: number;
  legacy: number;
  created_by: string | null;
  created_at: number;
  last_used_at: number | null;
  note: string;
  [key: string]: unknown;
}

function toKey(row: KeyRow): ApiKey {
  return {
    id: row.id,
    prefix: row.prefix,
    last_four: row.last_four,
    name: row.name,
    scopes: JSON.parse(row.scopes) as Scope[],
    models: JSON.parse(row.models) as string[],
    rpm: row.rpm,
    tpm: row.tpm,
    max_concurrent: row.max_concurrent,
    monthly_token_quota: row.monthly_token_quota,
    daily_job_quota: row.daily_job_quota,
    priority: row.priority,
    ip_allow: JSON.parse(row.ip_allow) as string[],
    expires_at: row.expires_at,
    enabled: row.enabled === 1,
    legacy: row.legacy === 1,
    created_by: row.created_by,
    created_at: row.created_at,
    last_used_at: row.last_used_at,
    note: row.note,
  };
}

export const KEY_PREFIX = 'mp_';

/** `mp_<id8>_<secret>`: the id is public (it names the key in the UI), the secret is 32 random bytes. */
export function formatKey(id: string, secret: string): string {
  return `${KEY_PREFIX}${id}_${secret}`;
}

export function hashKey(plaintext: string): string {
  return sha256Hex(plaintext);
}

/** Display prefix of a legacy key: its family tag (`strata_`, `flux_`, …) and nothing of the secret. */
function legacyPrefix(plaintext: string): string {
  const match = /^[a-z0-9]{2,8}_/.exec(plaintext);
  return match ? match[0] : 'legacy';
}

function checkCidrs(entries: readonly string[]): void {
  for (const entry of entries) {
    if (!parseCidr(entry)) throw new ApiError(400, 'invalid_request', `ip_allow: "${entry}" is not an IPv4 or IPv6 address or CIDR range`);
  }
}

export type KeyLookup =
  | { ok: true; key: ApiKey }
  | { ok: false; reason: 'unknown' | 'disabled' | 'expired' | 'parent_revoked' | 'creator_removed' | 'creator_disabled'; keyId: string | null };

/** How far up a chain of keys made by keys is followed (a chain is never longer in practice). */
const MAX_PARENT_DEPTH = 16;

export interface LegacyImportResult {
  imported: { id: string; name: string }[];
  /** Names whose key was already present (matched by hash). */
  skipped: string[];
}

/** API keys. Only `sha256(key)` is stored; the plaintext exists in memory just long enough to hand it to the caller. */
export class KeyStore {
  private readonly lastUsedWrite = new Map<string, number>();
  /**
   * The key as its account allows it (docs/ACCOUNTS.md; `Accounts.capKey`). Every place that turns a stored key into
   * the credential a request or background job acts as goes through this. Unset (tests without accounts): unchanged.
   */
  cap: (key: ApiKey) => ApiKey = (key) => key;

  constructor(private readonly db: Database) {}

  list(createdBy?: string): ApiKey[] {
    const rows = createdBy
      ? this.db.all<KeyRow>('SELECT * FROM api_keys WHERE created_by = ? ORDER BY created_at DESC', createdBy)
      : this.db.all<KeyRow>('SELECT * FROM api_keys ORDER BY created_at DESC');
    return rows.map((row) => this.withParent(toKey(row)));
  }

  get(id: string): ApiKey | null {
    const row = this.db.get<KeyRow>('SELECT * FROM api_keys WHERE id = ?', id);
    return row ? this.withParent(toKey(row)) : null;
  }

  /** A key made by a key says whether the keys above it still stand (`parent_active`), so the UI can tell why it fails. */
  private withParent(key: ApiKey): ApiKey {
    return key.created_by?.startsWith('key:') ? { ...key, parent_active: this.parentActive(key.created_by) } : key;
  }

  create(input: ApiKeyCreate, createdBy: string | null): { key: string; api_key: ApiKey } {
    const data = ApiKeyCreateSchema.parse(input);
    checkCidrs(data.ip_allow);
    const id = randomId(8);
    const plaintext = formatKey(id, randomToken(32));
    this.db.run(
      `INSERT INTO api_keys (id, key_hash, prefix, last_four, name, scopes, models, rpm, tpm, max_concurrent, monthly_token_quota,
         daily_job_quota, priority, ip_allow, expires_at, enabled, legacy, created_by, created_at, note)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?)`,
      id,
      hashKey(plaintext),
      `${KEY_PREFIX}${id}`,
      plaintext.slice(-4),
      data.name,
      JSON.stringify(data.scopes),
      JSON.stringify(data.models),
      data.rpm,
      data.tpm,
      data.max_concurrent,
      data.monthly_token_quota,
      data.daily_job_quota,
      data.priority,
      JSON.stringify(data.ip_allow),
      data.expires_at,
      data.enabled ? 1 : 0,
      createdBy,
      nowS(),
      data.note,
    );
    return { key: plaintext, api_key: this.get(id) as ApiKey };
  }

  update(id: string, input: ApiKeyUpdate): ApiKey {
    const current = this.get(id);
    if (!current) throw new ApiError(404, 'not_found', 'no such API key');
    const patch = ApiKeyUpdateSchema.parse(input);
    if (patch.ip_allow) checkCidrs(patch.ip_allow);
    const next = { ...current, ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) } as ApiKey;
    this.db.run(
      `UPDATE api_keys SET name=?, scopes=?, models=?, rpm=?, tpm=?, max_concurrent=?, monthly_token_quota=?, daily_job_quota=?,
         priority=?, ip_allow=?, expires_at=?, enabled=?, note=? WHERE id=?`,
      next.name,
      JSON.stringify(next.scopes),
      JSON.stringify(next.models),
      next.rpm,
      next.tpm,
      next.max_concurrent,
      next.monthly_token_quota,
      next.daily_job_quota,
      next.priority,
      JSON.stringify(next.ip_allow),
      next.expires_at,
      next.enabled ? 1 : 0,
      next.note,
      id,
    );
    return this.get(id) as ApiKey;
  }

  delete(id: string): void {
    if (this.db.run('DELETE FROM api_keys WHERE id = ?', id).changes === 0) throw new ApiError(404, 'not_found', 'no such API key');
  }

  /** New secret, same id and settings. The old key stops working at once; a legacy key becomes a normal one. */
  rotate(id: string): { key: string; api_key: ApiKey } {
    if (!this.get(id)) throw new ApiError(404, 'not_found', 'no such API key');
    const plaintext = formatKey(id, randomToken(32));
    this.db.run(
      'UPDATE api_keys SET key_hash = ?, prefix = ?, last_four = ?, legacy = 0 WHERE id = ?',
      hashKey(plaintext),
      `${KEY_PREFIX}${id}`,
      plaintext.slice(-4),
      id,
    );
    return { key: plaintext, api_key: this.get(id) as ApiKey };
  }

  /** Resolve a presented key. Does not check scope, model or IP: those depend on the request. */
  verify(plaintext: string): KeyLookup {
    const hash = hashKey(plaintext);
    const row = this.db.get<KeyRow>('SELECT * FROM api_keys WHERE key_hash = ?', hash);
    if (!row || !constantTimeEqual(row.key_hash, hash)) return { ok: false, reason: 'unknown', keyId: null };
    if (row.enabled !== 1) return { ok: false, reason: 'disabled', keyId: row.id };
    if (row.expires_at !== null && row.expires_at <= nowS()) return { ok: false, reason: 'expired', keyId: row.id };
    const chain = this.chainState(row.created_by);
    if (chain !== 'ok') return { ok: false, reason: chain, keyId: row.id };
    return { ok: true, key: toKey(row) };
  }

  /** Would this key be accepted now: enabled, not expired, and every key above it too? For work that runs as a key later. */
  usable(key: Pick<ApiKey, 'enabled' | 'expires_at' | 'created_by'>): boolean {
    return key.enabled && (key.expires_at === null || key.expires_at > nowS()) && this.parentActive(key.created_by);
  }

  /**
   * A key made by another key (`created_by = key:<id>`, a `keys:manage` key handing out keys) lives only as long as
   * that key does: when it is disabled, expires or is deleted, everything it made stops working too, all the way down.
   * Otherwise revoking a leaked key would leave the keys it minted behind. Keys made by people are not affected.
   */
  parentActive(createdBy: string | null): boolean {
    return this.chainState(createdBy) === 'ok';
  }

  /**
   * Follow `created_by` up to the person (or `system`) at the top. `parent_revoked`: a key on the way is disabled,
   * expired or gone. `creator_removed`: the user at the top was deleted, so the keys they made (and the keys those
   * made) stop working with the account instead of outliving it. `creator_disabled`: that account is disabled.
   */
  /**
   * The user account at the top of a key's `created_by` chain (the person who made it, or who made the key that made
   * it), or null: a key made by the CLI, imported at cutover, or by `system`. Their account's limits hold the key.
   */
  rootUserId(createdBy: string | null): string | null {
    let parent = createdBy;
    for (let depth = 0; parent?.startsWith('key:'); depth += 1) {
      if (depth >= MAX_PARENT_DEPTH) return null;
      parent = this.db.get<{ created_by: string | null }>('SELECT created_by FROM api_keys WHERE id = ?', parent.slice(4))?.created_by ?? null;
    }
    return parent?.startsWith('user:') ? parent.slice(5) : null;
  }

  /** Every key an account made, and the keys those made (by id). */
  idsOfAccount(userId: string): string[] {
    return this.db
      .all<{ id: string }>(
        `WITH RECURSIVE owned(id, depth) AS (
           SELECT id, 0 FROM api_keys WHERE created_by = ?
           UNION ALL
           SELECT k.id, owned.depth + 1 FROM api_keys k JOIN owned ON k.created_by = 'key:' || owned.id WHERE owned.depth < ${MAX_PARENT_DEPTH}
         ) SELECT DISTINCT id FROM owned`,
        `user:${userId}`,
      )
      .map((row) => row.id);
  }

  private chainState(createdBy: string | null): 'ok' | 'parent_revoked' | 'creator_removed' | 'creator_disabled' {
    let parent = createdBy;
    const now = nowS();
    for (let depth = 0; parent?.startsWith('key:'); depth += 1) {
      if (depth >= MAX_PARENT_DEPTH) return 'parent_revoked';
      const row = this.db.get<Pick<KeyRow, 'enabled' | 'expires_at' | 'created_by'>>('SELECT enabled, expires_at, created_by FROM api_keys WHERE id = ?', parent.slice(4));
      if (!row || row.enabled !== 1 || (row.expires_at !== null && row.expires_at <= now)) return 'parent_revoked';
      parent = row.created_by;
    }
    if (parent?.startsWith('user:')) {
      const user = this.db.get<{ disabled: number }>('SELECT disabled FROM users WHERE id = ?', parent.slice(5));
      if (!user) return 'creator_removed';
      // A disabled account's keys rest with it, and work again when it is enabled.
      if (user.disabled === 1) return 'creator_disabled';
    }
    return 'ok';
  }

  /** Record use, at most one write per key per minute. */
  touch(id: string): void {
    const now = nowS();
    if (now - (this.lastUsedWrite.get(id) ?? 0) < 60) return;
    this.lastUsedWrite.set(id, now);
    this.db.run('UPDATE api_keys SET last_used_at = ? WHERE id = ?', now, id);
  }

  /**
   * Import keys of the stack being replaced so existing clients keep working. Each plaintext is hashed and dropped:
   * it is not stored, returned, or logged. Re-running the import is safe (a key already present is skipped).
   */
  importLegacy(items: readonly LegacyKeyImportItem[]): LegacyImportResult {
    const result: LegacyImportResult = { imported: [], skipped: [] };
    this.db.transaction(() => {
      for (const raw of items) {
        const item = LegacyKeyImportItemSchema.parse(raw);
        const hash = hashKey(item.plaintext);
        if (this.db.get('SELECT 1 FROM api_keys WHERE key_hash = ?', hash)) {
          result.skipped.push(item.name);
          continue;
        }
        const id = randomId(8);
        this.db.run(
          `INSERT INTO api_keys (id, key_hash, prefix, last_four, name, scopes, legacy, created_by, created_at, note)
           VALUES (?,?,?,?,?,?,1,'system',?,?)`,
          id,
          hash,
          legacyPrefix(item.plaintext),
          item.plaintext.slice(-4),
          item.name,
          JSON.stringify(item.scopes),
          nowS(),
          'Imported at cutover. Rotate to replace it with a Moon-Pie key.',
        );
        result.imported.push({ id, name: item.name });
      }
    });
    return result;
  }
}
