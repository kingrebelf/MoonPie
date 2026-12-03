import {
  CHAT_CONVERSATION_MAX_BYTES, CHAT_HISTORY_ROUTES, CHAT_HISTORY_USER_MAX_BYTES, CHAT_HISTORY_USER_MAX_COUNT, CHAT_TOMBSTONE_TTL_S,
  ChatBulkDeleteSchema, ChatConversationIdSchema, ChatConversationPutSchema,
  type ChatConversationList, type ChatConversationOne, type ChatConversationSummary,
} from '@moonpie/shared';
import { parseBody, param } from '../admin/helpers.js';
import { principalAllows, type SessionPrincipal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import type { Database } from '../db/database.js';
import { ApiError } from '../http/errors.js';
import { ADMIN_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { nowS } from '../util/misc.js';

interface Row {
  id: string;
  title: string;
  pinned: number;
  messages: number;
  bytes: number;
  deleted: number;
  rev: number;
  created_at: number;
  updated_at: number;
}

/** Rows per user (chats plus deletion markers) past which no marker is added for an id the server never stored. */
const CHAT_TOMBSTONE_MAX_ROWS = CHAT_HISTORY_USER_MAX_COUNT * 4;

const SUMMARY_COLUMNS = 'id, title, pinned, messages, bytes, deleted, rev, created_at, updated_at';

function summaryOf(row: Row): ChatConversationSummary {
  return { id: row.id, title: row.title, pinned: row.pinned === 1, created_at: row.created_at, updated_at: row.updated_at, messages: row.messages, bytes: row.bytes, deleted: row.deleted === 1, rev: row.rev };
}

export interface PutResult {
  ok: boolean;
  summary: ChatConversationSummary;
}

/**
 * The web chat's conversations, stored per user (docs/CHAT-HISTORY.md). Every method takes the owner's user id and
 * touches only that user's rows: there is no way to name another user's conversation.
 */
export class ChatHistoryStore {
  constructor(private readonly db: Database) {}

  /** Summaries, newest first, with deletions younger than the tombstone time (older ones are purged here). */
  list(userId: string, now: number = nowS()): ChatConversationList {
    this.db.run('DELETE FROM chat_conversations WHERE user_id = ? AND deleted = 1 AND stored_at < ?', userId, now - CHAT_TOMBSTONE_TTL_S);
    const rows = this.db.all<Row & Record<string, unknown>>(`SELECT ${SUMMARY_COLUMNS} FROM chat_conversations WHERE user_id = ? ORDER BY updated_at DESC`, userId);
    const usage = this.usage(userId);
    return { conversations: rows.map(summaryOf), usage: { ...usage, max_bytes: CHAT_HISTORY_USER_MAX_BYTES, max_count: CHAT_HISTORY_USER_MAX_COUNT } };
  }

  usage(userId: string): { bytes: number; count: number } {
    const row = this.db.get<{ bytes: number | null; count: number }>('SELECT SUM(bytes) AS bytes, COUNT(*) AS count FROM chat_conversations WHERE user_id = ? AND deleted = 0', userId);
    return { bytes: row?.bytes ?? 0, count: row?.count ?? 0 };
  }

  get(userId: string, id: string): ChatConversationOne | null {
    const row = this.db.get<Row & { data: string } & Record<string, unknown>>(`SELECT ${SUMMARY_COLUMNS}, data FROM chat_conversations WHERE user_id = ? AND id = ? AND deleted = 0`, userId, id);
    if (!row) return null;
    let conversation: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(row.data);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) conversation = parsed as Record<string, unknown>;
    } catch {
      /* an unreadable row reads as empty */
    }
    return { conversation, summary: summaryOf(row) };
  }

  /**
   * Store a conversation. A stored copy (or deletion) with a later `updatedAt` wins unless `force`: then the answer is
   * `ok: false` with the stored summary. Throws 413 for a conversation or a total over the limits.
   */
  put(userId: string, conversation: Record<string, unknown> & { id: string; title: string; pinned?: boolean; createdAt: number; updatedAt: number; messages: unknown[] }, force = false, now: number = nowS()): PutResult {
    const data = JSON.stringify(conversation);
    const bytes = Buffer.byteLength(data);
    if (bytes > CHAT_CONVERSATION_MAX_BYTES) {
      throw new ApiError(413, 'payload_too_large', `a stored conversation is limited to ${CHAT_CONVERSATION_MAX_BYTES} bytes of JSON; leave large attachments out`);
    }
    return this.db.transaction(() => {
      const existing = this.db.get<Row & Record<string, unknown>>(`SELECT ${SUMMARY_COLUMNS} FROM chat_conversations WHERE user_id = ? AND id = ?`, userId, conversation.id);
      if (existing && !force && existing.updated_at > conversation.updatedAt) return { ok: false, summary: summaryOf(existing) };
      const usage = this.usage(userId);
      const live = existing && existing.deleted === 0;
      if (!live && usage.count >= CHAT_HISTORY_USER_MAX_COUNT) {
        throw new ApiError(413, 'quota_exceeded', `you can keep at most ${CHAT_HISTORY_USER_MAX_COUNT} chats on the server; delete some first`);
      }
      if (usage.bytes - (live ? existing.bytes : 0) + bytes > CHAT_HISTORY_USER_MAX_BYTES) {
        throw new ApiError(413, 'quota_exceeded', `your saved chats would pass ${Math.round(CHAT_HISTORY_USER_MAX_BYTES / 1048576)} MB on the server; delete some first`);
      }
      const row: Row = {
        id: conversation.id,
        title: conversation.title.slice(0, 400),
        pinned: conversation.pinned === true ? 1 : 0,
        messages: conversation.messages.length,
        bytes,
        deleted: 0,
        rev: (existing?.rev ?? 0) + 1,
        created_at: conversation.createdAt,
        updated_at: conversation.updatedAt,
      };
      this.db.run(
        `INSERT INTO chat_conversations (user_id, id, title, pinned, messages, bytes, data, deleted, rev, created_at, updated_at, stored_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
         ON CONFLICT(user_id, id) DO UPDATE SET title = excluded.title, pinned = excluded.pinned, messages = excluded.messages, bytes = excluded.bytes,
           data = excluded.data, deleted = 0, rev = excluded.rev, created_at = excluded.created_at, updated_at = excluded.updated_at, stored_at = excluded.stored_at`,
        userId, row.id, row.title, row.pinned, row.messages, row.bytes, data, row.rev, row.created_at, row.updated_at, now,
      );
      return { ok: true, summary: summaryOf(row) };
    });
  }

  /**
   * Delete conversations, leaving a tombstone (time `deletedAt`, epoch ms) so other devices drop theirs too. Ids that
   * do not exist get a tombstone as well (another device may still hold them). Returns how many live ones went.
   */
  delete(userId: string, ids: readonly string[], deletedAt: number = Date.now(), now: number = nowS()): number {
    return this.db.transaction(() => {
      let deleted = 0;
      let rows = this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM chat_conversations WHERE user_id = ?', userId)?.n ?? 0;
      for (const id of new Set(ids)) {
        const existing = this.db.get<{ deleted: number }>('SELECT deleted FROM chat_conversations WHERE user_id = ? AND id = ?', userId, id);
        if (existing && existing.deleted === 0) deleted += 1;
        // Markers for ids never stored here are a courtesy for other devices; they cannot grow the table without end.
        if (!existing && rows >= CHAT_TOMBSTONE_MAX_ROWS) continue;
        if (!existing) rows += 1;
        this.db.run(
          `INSERT INTO chat_conversations (user_id, id, title, pinned, messages, bytes, data, deleted, rev, created_at, updated_at, stored_at)
           VALUES (?, ?, '', 0, 0, 0, '', 1, 1, ?, ?, ?)
           ON CONFLICT(user_id, id) DO UPDATE SET title = '', pinned = 0, messages = 0, bytes = 0, data = '', deleted = 1, rev = chat_conversations.rev + 1,
             updated_at = MAX(chat_conversations.updated_at, excluded.updated_at), stored_at = excluded.stored_at`,
          userId, id, deletedAt, deletedAt, now,
        );
      }
      return deleted;
    });
  }
}

/** The signed-in user, who must be allowed to chat (`llm`): viewers have no chat to keep. */
function chatUser(rc: RouteContext): SessionPrincipal {
  const principal = rc.principal;
  if (!principal || principal.kind !== 'session') throw new ApiError(403, 'forbidden', 'chat history needs a signed-in user, not an API key');
  if (!principalAllows(principal, 'llm')) throw new ApiError(403, 'scope_denied', 'your role cannot use chat, so it has no chat history');
  return principal;
}

/** Incognito chats are never stored: a request carrying an incognito session is refused before anything is written. */
function refuseIncognito(rc: RouteContext): void {
  if (rc.incognito) throw new ApiError(400, 'invalid_request', 'incognito chats are never stored on the server');
}

function idParam(rc: RouteContext): string {
  const id = param(rc, 'id');
  if (!ChatConversationIdSchema.safeParse(id).success) throw new ApiError(400, 'invalid_request', 'not a conversation id');
  return id;
}

/** `/api/chat/conversations*`: the signed-in user's own chat history (owner UI profile, session only). */
export function chatHistoryRoutes(ctx: AppContext, store: ChatHistoryStore = new ChatHistoryStore(ctx.db)): RouteDef[] {
  return [
    {
      method: 'GET',
      path: CHAT_HISTORY_ROUTES.list,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      handler: (rc): ChatConversationList => store.list(chatUser(rc).user.id),
    },
    {
      method: 'GET',
      path: CHAT_HISTORY_ROUTES.one,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      handler: (rc): ChatConversationOne => {
        const found = store.get(chatUser(rc).user.id, idParam(rc));
        if (!found) throw new ApiError(404, 'not_found', 'no such conversation');
        return found;
      },
    },
    {
      method: 'PUT',
      path: CHAT_HISTORY_ROUTES.one,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      bodyLimit: CHAT_CONVERSATION_MAX_BYTES * 2,
      handler: (rc) => {
        const user = chatUser(rc).user;
        refuseIncognito(rc);
        const id = idParam(rc);
        const body = parseBody(ChatConversationPutSchema, rc.req.body);
        if (body.conversation.id !== id) throw new ApiError(400, 'invalid_request', 'conversation.id must match the path');
        if (body.conversation.incognito !== undefined && body.conversation.incognito !== null && body.conversation.incognito !== false) {
          throw new ApiError(400, 'invalid_request', 'incognito chats are never stored on the server');
        }
        const result = store.put(user.id, body.conversation, body.force === true);
        if (!result.ok) throw new ApiError(409, 'conflict', 'the server holds a newer copy of this conversation', { extra: { summary: result.summary } });
        return { summary: result.summary };
      },
    },
    {
      method: 'DELETE',
      path: CHAT_HISTORY_ROUTES.one,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      handler: (rc) => {
        const user = chatUser(rc).user;
        const deleted = store.delete(user.id, [idParam(rc)]);
        return { deleted };
      },
    },
    {
      method: 'POST',
      path: CHAT_HISTORY_ROUTES.bulkDelete,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      handler: (rc) => {
        const user = chatUser(rc).user;
        const { ids } = parseBody(ChatBulkDeleteSchema, rc.req.body);
        return { deleted: store.delete(user.id, ids) };
      },
    },
  ];
}
