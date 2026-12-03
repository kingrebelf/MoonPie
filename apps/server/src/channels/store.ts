import type {
  ChannelAllow, ChannelBotInfo, ChannelMode, ChannelOptions, ChannelPlatform, ChannelScope,
} from '@moonpie/shared';
import type { Secrets } from '../config/secrets.js';
import type { Database, Row } from '../db/database.js';
import { randomId } from '../util/crypto.js';
import { nowS } from '../util/misc.js';

/**
 * Tables of the channels module. Created here (`CREATE TABLE IF NOT EXISTS`, version in `channel_schema`) like the
 * agents module does, so this module does not take a slot in the core's migration list.
 */
const SCHEMA_VERSION = 1;
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS channel_schema (version INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS channel_connectors (
    id TEXT PRIMARY KEY,
    platform TEXT NOT NULL,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    owner_only INTEGER NOT NULL DEFAULT 1,
    options TEXT NOT NULL DEFAULT '{}',
    allow TEXT NOT NULL DEFAULT '{}',
    token_sealed TEXT,
    app_token_sealed TEXT,
    webhook_secret_sealed TEXT,
    bot TEXT,
    state TEXT NOT NULL DEFAULT '{}',
    created_by TEXT,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
  );
  CREATE TABLE IF NOT EXISTS channel_identities (
    id TEXT PRIMARY KEY,
    connector_id TEXT NOT NULL,
    platform_user_id TEXT NOT NULL,
    platform_name TEXT NOT NULL DEFAULT '',
    acts_kind TEXT NOT NULL,
    acts_id TEXT NOT NULL,
    scopes TEXT NOT NULL,
    max_mode TEXT NOT NULL,
    messages_per_minute INTEGER NOT NULL,
    notify INTEGER NOT NULL DEFAULT 1,
    enabled INTEGER NOT NULL DEFAULT 1,
    dm_chat_id TEXT,
    created_by TEXT,
    created_at REAL NOT NULL,
    last_seen_at REAL,
    UNIQUE (connector_id, platform_user_id)
  );
  CREATE TABLE IF NOT EXISTS channel_link_codes (
    code_mac TEXT PRIMARY KEY,
    connector_id TEXT,
    acts_kind TEXT NOT NULL,
    acts_id TEXT NOT NULL,
    scopes TEXT,
    max_mode TEXT,
    created_by TEXT NOT NULL,
    created_at REAL NOT NULL,
    expires_at REAL NOT NULL
  );
  CREATE TABLE IF NOT EXISTS channel_chats (
    connector_id TEXT NOT NULL,
    chat_key TEXT NOT NULL,
    identity_id TEXT,
    session_id TEXT,
    model TEXT,
    mode TEXT,
    listing TEXT,
    last_activity REAL,
    PRIMARY KEY (connector_id, chat_key)
  );
  CREATE TABLE IF NOT EXISTS channel_messages (
    connector_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    created_at REAL NOT NULL,
    PRIMARY KEY (connector_id, chat_id, message_id)
  );
  CREATE TABLE IF NOT EXISTS channel_session_notes (
    session_id TEXT PRIMARY KEY,
    summary TEXT NOT NULL,
    updated_at REAL NOT NULL
  );
`;

export interface ConnectorRow {
  id: string;
  platform: ChannelPlatform;
  name: string;
  enabled: boolean;
  owner_only: boolean;
  options: ChannelOptions;
  allow: ChannelAllow;
  token: string | null;
  app_token: string | null;
  webhook_secret: string | null;
  bot: ChannelBotInfo | null;
  /** Small persistent state of the connector (Telegram's update offset, Matrix's sync token). */
  state: Record<string, unknown>;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

export interface IdentityRow {
  id: string;
  connector_id: string;
  platform_user_id: string;
  platform_name: string;
  acts_kind: 'user' | 'key';
  acts_id: string;
  scopes: ChannelScope[];
  max_mode: ChannelMode;
  messages_per_minute: number;
  notify: boolean;
  enabled: boolean;
  dm_chat_id: string | null;
  created_by: string | null;
  created_at: number;
  last_seen_at: number | null;
}

export interface LinkCodeRow {
  code_mac: string;
  connector_id: string | null;
  acts_kind: 'user' | 'key';
  acts_id: string;
  scopes: ChannelScope[] | null;
  max_mode: ChannelMode | null;
  created_by: string;
  created_at: number;
  expires_at: number;
}

export interface ChatRow {
  connector_id: string;
  chat_key: string;
  identity_id: string | null;
  session_id: string | null;
  model: string | null;
  mode: string | null;
  /** The numbered list `/sessions` showed last (for `/switch 2`). */
  listing: string[];
  last_activity: number | null;
}

function json<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || !value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

const str = (value: unknown): string => (typeof value === 'string' ? value : String(value ?? ''));
const strOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const numOrNull = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

export class ChannelStore {
  constructor(private readonly db: Database, private readonly secrets: Secrets) {
    db.exec(SCHEMA);
    if (!db.get('SELECT version FROM channel_schema')) db.run('INSERT INTO channel_schema (version) VALUES (?)', SCHEMA_VERSION);
  }

  private open(value: unknown): string | null {
    if (typeof value !== 'string' || !value) return null;
    try {
      return this.secrets.open(value);
    } catch {
      return null;
    }
  }

  // ---- connectors ----

  private connectorOf(row: Row): ConnectorRow {
    return {
      id: str(row.id),
      platform: str(row.platform) as ChannelPlatform,
      name: str(row.name),
      enabled: Number(row.enabled) === 1,
      owner_only: Number(row.owner_only) === 1,
      options: json<ChannelOptions>(row.options, {}),
      allow: { user_ids: [], chat_ids: [], guild_ids: [], ...json<Partial<ChannelAllow>>(row.allow, {}) },
      token: this.open(row.token_sealed),
      app_token: this.open(row.app_token_sealed),
      webhook_secret: this.open(row.webhook_secret_sealed),
      bot: json<ChannelBotInfo | null>(row.bot, null),
      state: json<Record<string, unknown>>(row.state, {}),
      created_by: strOrNull(row.created_by),
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
    };
  }

  insertConnector(input: Omit<ConnectorRow, 'id' | 'created_at' | 'updated_at' | 'state' | 'webhook_secret'>): ConnectorRow {
    const id = `chn_${randomId(14)}`;
    const now = nowS();
    this.db.run(
      `INSERT INTO channel_connectors (id, platform, name, enabled, owner_only, options, allow, token_sealed, app_token_sealed, webhook_secret_sealed, bot, state, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?)`,
      id, input.platform, input.name, input.enabled ? 1 : 0, input.owner_only ? 1 : 0, JSON.stringify(input.options), JSON.stringify(input.allow),
      input.token ? this.secrets.seal(input.token) : null, input.app_token ? this.secrets.seal(input.app_token) : null,
      this.secrets.seal(randomId(32)), input.bot ? JSON.stringify(input.bot) : null, input.created_by, now, now,
    );
    return this.getConnector(id) as ConnectorRow;
  }

  getConnector(id: string): ConnectorRow | null {
    const row = this.db.get('SELECT * FROM channel_connectors WHERE id = ?', id);
    return row ? this.connectorOf(row) : null;
  }

  listConnectors(): ConnectorRow[] {
    return this.db.all('SELECT * FROM channel_connectors ORDER BY created_at').map((row) => this.connectorOf(row));
  }

  updateConnector(id: string, patch: Partial<Pick<ConnectorRow, 'name' | 'enabled' | 'owner_only' | 'options' | 'allow' | 'token' | 'app_token' | 'bot'>>): void {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    const set = (column: string, value: string | number | null): void => {
      sets.push(`${column} = ?`);
      values.push(value);
    };
    if (patch.name !== undefined) set('name', patch.name);
    if (patch.enabled !== undefined) set('enabled', patch.enabled ? 1 : 0);
    if (patch.owner_only !== undefined) set('owner_only', patch.owner_only ? 1 : 0);
    if (patch.options !== undefined) set('options', JSON.stringify(patch.options));
    if (patch.allow !== undefined) set('allow', JSON.stringify(patch.allow));
    if (patch.token !== undefined) set('token_sealed', patch.token ? this.secrets.seal(patch.token) : null);
    if (patch.app_token !== undefined) set('app_token_sealed', patch.app_token ? this.secrets.seal(patch.app_token) : null);
    if (patch.bot !== undefined) set('bot', patch.bot ? JSON.stringify(patch.bot) : null);
    if (sets.length === 0) return;
    set('updated_at', nowS());
    this.db.run(`UPDATE channel_connectors SET ${sets.join(', ')} WHERE id = ?`, ...values, id);
  }

  saveConnectorState(id: string, state: Record<string, unknown>): void {
    this.db.run('UPDATE channel_connectors SET state = ? WHERE id = ?', JSON.stringify(state), id);
  }

  deleteConnector(id: string): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM channel_connectors WHERE id = ?', id);
      this.db.run('DELETE FROM channel_identities WHERE connector_id = ?', id);
      this.db.run('DELETE FROM channel_chats WHERE connector_id = ?', id);
      this.db.run('DELETE FROM channel_messages WHERE connector_id = ?', id);
      this.db.run('DELETE FROM channel_link_codes WHERE connector_id = ?', id);
    });
  }

  // ---- identities ----

  private identityOf(row: Row): IdentityRow {
    return {
      id: str(row.id),
      connector_id: str(row.connector_id),
      platform_user_id: str(row.platform_user_id),
      platform_name: str(row.platform_name),
      acts_kind: str(row.acts_kind) === 'key' ? 'key' : 'user',
      acts_id: str(row.acts_id),
      scopes: json<ChannelScope[]>(row.scopes, []),
      max_mode: str(row.max_mode) as ChannelMode,
      messages_per_minute: Number(row.messages_per_minute),
      notify: Number(row.notify) === 1,
      enabled: Number(row.enabled) === 1,
      dm_chat_id: strOrNull(row.dm_chat_id),
      created_by: strOrNull(row.created_by),
      created_at: Number(row.created_at),
      last_seen_at: numOrNull(row.last_seen_at),
    };
  }

  /** Link (or re-link) a platform user. A second link of the same user replaces the first. */
  upsertIdentity(input: Omit<IdentityRow, 'id' | 'created_at' | 'last_seen_at'>): IdentityRow {
    const existing = this.identityFor(input.connector_id, input.platform_user_id);
    const id = existing?.id ?? `cid_${randomId(14)}`;
    const now = nowS();
    this.db.run(
      `INSERT INTO channel_identities (id, connector_id, platform_user_id, platform_name, acts_kind, acts_id, scopes, max_mode, messages_per_minute, notify, enabled, dm_chat_id, created_by, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (connector_id, platform_user_id) DO UPDATE SET platform_name = excluded.platform_name, acts_kind = excluded.acts_kind,
         acts_id = excluded.acts_id, scopes = excluded.scopes, max_mode = excluded.max_mode, messages_per_minute = excluded.messages_per_minute,
         notify = excluded.notify, enabled = excluded.enabled, dm_chat_id = excluded.dm_chat_id, created_by = excluded.created_by, created_at = excluded.created_at`,
      id, input.connector_id, input.platform_user_id, input.platform_name, input.acts_kind, input.acts_id, JSON.stringify(input.scopes), input.max_mode,
      input.messages_per_minute, input.notify ? 1 : 0, input.enabled ? 1 : 0, input.dm_chat_id, input.created_by, now, now,
    );
    return this.getIdentity(id) as IdentityRow;
  }

  getIdentity(id: string): IdentityRow | null {
    const row = this.db.get('SELECT * FROM channel_identities WHERE id = ?', id);
    return row ? this.identityOf(row) : null;
  }

  identityFor(connectorId: string, platformUserId: string): IdentityRow | null {
    const row = this.db.get('SELECT * FROM channel_identities WHERE connector_id = ? AND platform_user_id = ?', connectorId, platformUserId);
    return row ? this.identityOf(row) : null;
  }

  listIdentities(filter: { connector_id?: string; acts_kind?: 'user' | 'key'; acts_id?: string } = {}): IdentityRow[] {
    const where: string[] = [];
    const values: string[] = [];
    if (filter.connector_id) {
      where.push('connector_id = ?');
      values.push(filter.connector_id);
    }
    if (filter.acts_kind) {
      where.push('acts_kind = ?');
      values.push(filter.acts_kind);
    }
    if (filter.acts_id) {
      where.push('acts_id = ?');
      values.push(filter.acts_id);
    }
    const sql = `SELECT * FROM channel_identities${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at`;
    return this.db.all(sql, ...values).map((row) => this.identityOf(row));
  }

  countIdentities(connectorId: string): number {
    return Number(this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM channel_identities WHERE connector_id = ?', connectorId)?.n ?? 0);
  }

  updateIdentity(id: string, patch: Partial<Pick<IdentityRow, 'scopes' | 'max_mode' | 'messages_per_minute' | 'notify' | 'enabled' | 'dm_chat_id' | 'platform_name' | 'last_seen_at'>>): void {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    const set = (column: string, value: string | number | null): void => {
      sets.push(`${column} = ?`);
      values.push(value);
    };
    if (patch.scopes !== undefined) set('scopes', JSON.stringify(patch.scopes));
    if (patch.max_mode !== undefined) set('max_mode', patch.max_mode);
    if (patch.messages_per_minute !== undefined) set('messages_per_minute', patch.messages_per_minute);
    if (patch.notify !== undefined) set('notify', patch.notify ? 1 : 0);
    if (patch.enabled !== undefined) set('enabled', patch.enabled ? 1 : 0);
    if (patch.dm_chat_id !== undefined) set('dm_chat_id', patch.dm_chat_id);
    if (patch.platform_name !== undefined) set('platform_name', patch.platform_name);
    if (patch.last_seen_at !== undefined) set('last_seen_at', patch.last_seen_at);
    if (sets.length === 0) return;
    this.db.run(`UPDATE channel_identities SET ${sets.join(', ')} WHERE id = ?`, ...values, id);
  }

  deleteIdentity(id: string): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM channel_identities WHERE id = ?', id);
      this.db.run('UPDATE channel_chats SET identity_id = NULL, session_id = NULL WHERE identity_id = ?', id);
    });
  }

  // ---- link codes ----

  insertLinkCode(row: LinkCodeRow): void {
    this.db.run('DELETE FROM channel_link_codes WHERE expires_at < ?', nowS());
    this.db.run(
      'INSERT INTO channel_link_codes (code_mac, connector_id, acts_kind, acts_id, scopes, max_mode, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      row.code_mac, row.connector_id, row.acts_kind, row.acts_id, row.scopes ? JSON.stringify(row.scopes) : null, row.max_mode, row.created_by, row.created_at, row.expires_at,
    );
  }

  /** Take a code: it is deleted whatever happens next (single use). Expired codes come back null. */
  takeLinkCode(codeMac: string): LinkCodeRow | null {
    return this.db.transaction(() => {
      const row = this.db.get('SELECT * FROM channel_link_codes WHERE code_mac = ?', codeMac);
      if (!row) return null;
      this.db.run('DELETE FROM channel_link_codes WHERE code_mac = ?', codeMac);
      if (Number(row.expires_at) < nowS()) return null;
      return {
        code_mac: str(row.code_mac),
        connector_id: strOrNull(row.connector_id),
        acts_kind: str(row.acts_kind) === 'key' ? 'key' : 'user',
        acts_id: str(row.acts_id),
        scopes: json<ChannelScope[] | null>(row.scopes, null),
        max_mode: (strOrNull(row.max_mode) as ChannelMode | null) ?? null,
        created_by: str(row.created_by),
        created_at: Number(row.created_at),
        expires_at: Number(row.expires_at),
      };
    });
  }

  codeExists(codeMac: string): boolean {
    return Boolean(this.db.get('SELECT 1 AS x FROM channel_link_codes WHERE code_mac = ?', codeMac));
  }

  // ---- chats ----

  chat(connectorId: string, chatKey: string): ChatRow {
    const row = this.db.get('SELECT * FROM channel_chats WHERE connector_id = ? AND chat_key = ?', connectorId, chatKey);
    if (!row) return { connector_id: connectorId, chat_key: chatKey, identity_id: null, session_id: null, model: null, mode: null, listing: [], last_activity: null };
    return {
      connector_id: str(row.connector_id),
      chat_key: str(row.chat_key),
      identity_id: strOrNull(row.identity_id),
      session_id: strOrNull(row.session_id),
      model: strOrNull(row.model),
      mode: strOrNull(row.mode),
      listing: json<string[]>(row.listing, []),
      last_activity: numOrNull(row.last_activity),
    };
  }

  saveChat(chat: ChatRow): void {
    this.db.run(
      `INSERT INTO channel_chats (connector_id, chat_key, identity_id, session_id, model, mode, listing, last_activity) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (connector_id, chat_key) DO UPDATE SET identity_id = excluded.identity_id, session_id = excluded.session_id, model = excluded.model,
         mode = excluded.mode, listing = excluded.listing, last_activity = excluded.last_activity`,
      chat.connector_id, chat.chat_key, chat.identity_id, chat.session_id, chat.model, chat.mode, JSON.stringify(chat.listing), chat.last_activity,
    );
  }

  /** Chats whose current session is this one (for notifications of a finished run). */
  chatsOfSession(sessionId: string): ChatRow[] {
    return this.db.all('SELECT connector_id, chat_key FROM channel_chats WHERE session_id = ?', sessionId).map((row) => this.chat(str(row.connector_id), str(row.chat_key)));
  }

  // ---- message → session map (a reply to a message pins its session) ----

  mapMessage(connectorId: string, chatId: string, messageId: string, sessionId: string): void {
    this.db.run(
      'INSERT OR REPLACE INTO channel_messages (connector_id, chat_id, message_id, session_id, created_at) VALUES (?, ?, ?, ?, ?)',
      connectorId, chatId, messageId, sessionId, nowS(),
    );
  }

  sessionOfMessage(connectorId: string, chatId: string, messageId: string): string | null {
    const row = this.db.get<{ session_id: string }>('SELECT session_id FROM channel_messages WHERE connector_id = ? AND chat_id = ? AND message_id = ?', connectorId, chatId, messageId);
    return row?.session_id ?? null;
  }

  pruneMessages(olderThan: number): number {
    return this.db.run('DELETE FROM channel_messages WHERE created_at < ?', olderThan).changes;
  }

  // ---- what the router knows about a session: the end of its last answer ----

  setSessionNote(sessionId: string, summary: string): void {
    this.db.run('INSERT OR REPLACE INTO channel_session_notes (session_id, summary, updated_at) VALUES (?, ?, ?)', sessionId, summary.slice(0, 400), nowS());
  }

  sessionNote(sessionId: string): string | null {
    return this.db.get<{ summary: string }>('SELECT summary FROM channel_session_notes WHERE session_id = ?', sessionId)?.summary ?? null;
  }
}
