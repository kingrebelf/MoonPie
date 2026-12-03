/**
 * Mock of the server's chat history (the real routes live in apps/server/src/chat/history.ts, docs/CHAT-HISTORY.md):
 *   GET    /api/chat/conversations          -> { conversations: [summary…], usage }
 *   GET    /api/chat/conversations/:id      -> { conversation, summary }
 *   PUT    /api/chat/conversations/:id      body { conversation, force? } -> { summary } (409 when the stored copy is newer)
 *   DELETE /api/chat/conversations/:id      -> { deleted }
 *   POST   /api/chat/conversations/delete   body { ids } -> { deleted }
 * Per signed-in user, in memory; incognito chats are refused. Register with `registerChatHistory(router)`.
 */
import { CHAT_CONVERSATION_MAX_BYTES, CHAT_HISTORY_USER_MAX_BYTES, CHAT_HISTORY_USER_MAX_COUNT, type ChatConversationSummary } from '@moonpie/shared';
import { err, json, type Router } from './router';
import { mockState } from './state';

interface Row {
  summary: ChatConversationSummary;
  data: Record<string, unknown> | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const ID = /^[A-Za-z0-9_-]{1,80}$/;

export function registerChatHistory(router: Router): void {
  const byUser = new Map<string, Map<string, Row>>();
  const rowsOf = (): Map<string, Row> | null => {
    const user = mockState.user;
    if (!user) return null;
    let rows = byUser.get(user.id);
    if (!rows) byUser.set(user.id, (rows = new Map()));
    return rows;
  };
  const signedOut = () => err(401, 'unauthorized', 'your session has expired; sign in again');
  const remove = (rows: Map<string, Row>, ids: string[]): number => {
    let deleted = 0;
    for (const id of new Set(ids)) {
      const row = rows.get(id);
      if (row && !row.summary.deleted) deleted++;
      const now = Date.now();
      rows.set(id, { data: null, summary: { id, title: '', pinned: false, created_at: row?.summary.created_at ?? now, updated_at: Math.max(row?.summary.updated_at ?? 0, now), messages: 0, bytes: 0, deleted: true, rev: (row?.summary.rev ?? 0) + 1 } });
    }
    return deleted;
  };

  router.get('/api/chat/conversations', () => {
    const rows = rowsOf();
    if (!rows) return signedOut();
    const live = [...rows.values()].filter((r) => !r.summary.deleted);
    return json({
      conversations: [...rows.values()].map((r) => r.summary).sort((a, b) => b.updated_at - a.updated_at),
      usage: { bytes: live.reduce((n, r) => n + r.summary.bytes, 0), count: live.length, max_bytes: CHAT_HISTORY_USER_MAX_BYTES, max_count: CHAT_HISTORY_USER_MAX_COUNT },
    });
  });

  router.get('/api/chat/conversations/:id', (ctx) => {
    const rows = rowsOf();
    if (!rows) return signedOut();
    const row = rows.get(ctx.params['id'] ?? '');
    if (!row || !row.data) return err(404, 'not_found', 'no such conversation');
    return json({ conversation: row.data, summary: row.summary });
  });

  router.put('/api/chat/conversations/:id', (ctx) => {
    const rows = rowsOf();
    if (!rows) return signedOut();
    const id = ctx.params['id'] ?? '';
    const conv = ctx.body.conversation;
    if (!ID.test(id) || !isRecord(conv) || conv.id !== id || !Array.isArray(conv.messages) || typeof conv.updatedAt !== 'number') return err(400, 'invalid_request', 'conversation: invalid');
    if (conv.incognito || ctx.headers.get('x-moonpie-incognito')?.startsWith('inc_')) return err(400, 'invalid_request', 'incognito chats are never stored on the server');
    const bytes = new TextEncoder().encode(JSON.stringify(conv)).length;
    if (bytes > CHAT_CONVERSATION_MAX_BYTES) return err(413, 'payload_too_large', 'too large');
    const existing = rows.get(id);
    if (existing && ctx.body.force !== true && existing.summary.updated_at > conv.updatedAt) return json({ error: { code: 'conflict', message: 'the server holds a newer copy of this conversation' }, summary: existing.summary }, 409);
    const summary: ChatConversationSummary = {
      id, title: typeof conv.title === 'string' ? conv.title : '', pinned: conv.pinned === true, created_at: typeof conv.createdAt === 'number' ? conv.createdAt : conv.updatedAt,
      updated_at: conv.updatedAt, messages: conv.messages.length, bytes, deleted: false, rev: (existing?.summary.rev ?? 0) + 1,
    };
    rows.set(id, { summary, data: conv });
    return json({ summary });
  });

  router.delete('/api/chat/conversations/:id', (ctx) => {
    const rows = rowsOf();
    if (!rows) return signedOut();
    return json({ deleted: remove(rows, [ctx.params['id'] ?? '']) });
  });

  router.post('/api/chat/conversations/delete', (ctx) => {
    const rows = rowsOf();
    if (!rows) return signedOut();
    const ids = Array.isArray(ctx.body.ids) ? ctx.body.ids.filter((x): x is string => typeof x === 'string' && ID.test(x)) : [];
    if (ids.length === 0) return err(400, 'invalid_request', 'ids: give at least one');
    return json({ deleted: remove(rows, ids) });
  });
}
