import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHAT_CONVERSATION_MAX_BYTES, CHAT_HISTORY_USER_MAX_COUNT, CHAT_TOMBSTONE_TTL_S, newIncognitoSessionId } from '@moonpie/shared';
import { ChatHistoryStore } from '../../src/chat/history.js';
import { login, startTestServer, type TestServer } from '../helpers.js';

const conv = (id: string, updatedAt: number, extra: Record<string, unknown> = {}) => ({
  id,
  title: `Chat ${id}`,
  createdAt: 1_000,
  updatedAt,
  messages: [{ id: 'm1', role: 'user', content: 'hello', createdAt: 1_000 }],
  ...extra,
});

/** Web chat history on the server (docs/CHAT-HISTORY.md): per user, session only, never incognito. */
describe('chat history', () => {
  let server: TestServer;
  let alice: { cookie: string; csrf: string };
  let bob: { cookie: string; csrf: string };
  let owner: { cookie: string; csrf: string };
  let viewer: { cookie: string; csrf: string };

  beforeAll(async () => {
    server = await startTestServer();
    await server.app.ctx.users.create('owner', 'owner-password-1', 'owner');
    await server.app.ctx.users.create('alice', 'alice-password-1', 'operator');
    await server.app.ctx.users.create('bob', 'bob-password-1', 'operator');
    await server.app.ctx.users.create('viewer', 'viewer-password-1', 'viewer');
    owner = await login(server, 'owner', 'owner-password-1');
    alice = await login(server, 'alice', 'alice-password-1');
    bob = await login(server, 'bob', 'bob-password-1');
    viewer = await login(server, 'viewer', 'viewer-password-1');
  });
  afterAll(async () => {
    await server.close();
  });

  it('stores, lists, reads and replaces a conversation for its owner only', async () => {
    const put = await server.call('/api/chat/conversations/c_one', { method: 'PUT', session: alice, body: { conversation: conv('c_one', 2_000, { pinned: true, tools: true }) } });
    expect(put.status).toBe(200);
    expect(put.json.summary).toMatchObject({ id: 'c_one', title: 'Chat c_one', pinned: true, messages: 1, deleted: false, updated_at: 2_000, rev: 1 });
    // A rename keeps updatedAt but still moves the revision on, so other devices fetch it.
    const renamed = await server.call('/api/chat/conversations/c_one', { method: 'PUT', session: alice, body: { conversation: conv('c_one', 2_000, { pinned: true, tools: true, title: 'Renamed' }) } });
    expect(renamed.json.summary).toMatchObject({ title: 'Renamed', rev: 2 });

    const list = await server.call('/api/chat/conversations', { session: alice });
    expect(list.status).toBe(200);
    expect(list.json.conversations.map((c: { id: string }) => c.id)).toEqual(['c_one']);
    expect(list.json.usage.count).toBe(1);

    const one = await server.call('/api/chat/conversations/c_one', { session: alice });
    expect(one.json.conversation).toMatchObject({ id: 'c_one', tools: true, messages: [{ content: 'hello' }] });

    // Bob, and the owner (an admin), see nothing of Alice's.
    expect((await server.call('/api/chat/conversations', { session: bob })).json.conversations).toEqual([]);
    expect((await server.call('/api/chat/conversations/c_one', { session: owner })).status).toBe(404);
    // Bob may use the same id: it is his own row.
    expect((await server.call('/api/chat/conversations/c_one', { method: 'PUT', session: bob, body: { conversation: conv('c_one', 9_000, { title: 'Bob' }) } })).status).toBe(200);
    expect((await server.call('/api/chat/conversations/c_one', { session: alice })).json.conversation.title).toBe('Renamed');
    // Bob deleting "c_one" deletes his, not Alice's.
    await server.call('/api/chat/conversations/c_one', { method: 'DELETE', session: bob });
    expect((await server.call('/api/chat/conversations/c_one', { session: alice })).status).toBe(200);
  });

  it('keeps the newer copy unless asked to force', async () => {
    await server.call('/api/chat/conversations/c_two', { method: 'PUT', session: alice, body: { conversation: conv('c_two', 5_000) } });
    const older = await server.call('/api/chat/conversations/c_two', { method: 'PUT', session: alice, body: { conversation: conv('c_two', 4_000, { title: 'old' }) } });
    expect(older.status).toBe(409);
    expect(older.json.error.code).toBe('conflict');
    expect(older.json.summary).toMatchObject({ id: 'c_two', updated_at: 5_000 });
    const forced = await server.call('/api/chat/conversations/c_two', { method: 'PUT', session: alice, body: { conversation: conv('c_two', 4_000, { title: 'old' }), force: true } });
    expect(forced.status).toBe(200);
    expect((await server.call('/api/chat/conversations/c_two', { session: alice })).json.conversation.title).toBe('old');
  });

  it('remembers deletions for other devices, deletes in bulk, and lets a newer edit bring one back', async () => {
    for (const id of ['c_a', 'c_b', 'c_c']) await server.call(`/api/chat/conversations/${id}`, { method: 'PUT', session: alice, body: { conversation: conv(id, 3_000) } });
    const bulk = await server.call('/api/chat/conversations/delete', { method: 'POST', session: alice, body: { ids: ['c_a', 'c_b', 'c_missing'] } });
    expect(bulk.json).toEqual({ deleted: 2 });
    const list = (await server.call('/api/chat/conversations', { session: alice })).json.conversations as { id: string; deleted: boolean; title: string }[];
    expect(list.find((c) => c.id === 'c_a')).toMatchObject({ deleted: true, title: '', rev: 2 });
    expect(list.find((c) => c.id === 'c_missing')).toMatchObject({ deleted: true });
    expect(list.find((c) => c.id === 'c_c')).toMatchObject({ deleted: false });
    expect((await server.call('/api/chat/conversations/c_a', { session: alice })).status).toBe(404);
    // An old copy from a device that missed the deletion does not bring it back...
    expect((await server.call('/api/chat/conversations/c_a', { method: 'PUT', session: alice, body: { conversation: conv('c_a', 3_000) } })).status).toBe(409);
    // ...an edit made after it does.
    expect((await server.call('/api/chat/conversations/c_a', { method: 'PUT', session: alice, body: { conversation: conv('c_a', Date.now() + 60_000) } })).status).toBe(200);
    expect((await server.call('/api/chat/conversations/delete', { method: 'POST', session: alice, body: { ids: [] } })).status).toBe(400);
  });

  it('never stores incognito chats', async () => {
    const flagged = await server.call('/api/chat/conversations/c_inc', { method: 'PUT', session: alice, body: { conversation: conv('c_inc', 1_000, { incognito: newIncognitoSessionId() }) } });
    expect(flagged.status).toBe(400);
    const header = await server.call('/api/chat/conversations/c_inc2', { method: 'PUT', session: alice, headers: { 'x-moonpie-incognito': newIncognitoSessionId() }, body: { conversation: conv('c_inc2', 1_000) } });
    expect(header.status).toBeGreaterThanOrEqual(400);
    expect(server.app.ctx.db.get("SELECT 1 FROM chat_conversations WHERE id IN ('c_inc', 'c_inc2')")).toBeUndefined();
  });

  it('checks who is asking and what is sent', async () => {
    expect((await server.call('/api/chat/conversations')).status).toBe(401);
    expect((await server.call('/api/chat/conversations', { key: server.createKey({ scopes: ['admin'] }).key })).status).toBe(403);
    expect((await server.call('/api/chat/conversations', { session: viewer })).status).toBe(403);
    expect((await server.call('/api/chat/conversations/c_x', { method: 'PUT', session: { cookie: alice.cookie }, body: { conversation: conv('c_x', 1) } })).json.error.code).toBe('csrf_failed');
    expect((await server.call('/api/chat/conversations/c_x', { method: 'PUT', session: alice, body: { conversation: conv('c_y', 1) } })).status).toBe(400);
    expect((await server.call('/api/chat/conversations/bad%20id', { session: alice })).status).toBe(400);
    expect((await server.call('/api/chat/conversations/c_x', { method: 'PUT', session: alice, body: { conversation: { id: 'c_x' } } })).status).toBe(400);
    const big = await server.call('/api/chat/conversations/c_big', { method: 'PUT', session: alice, body: { conversation: conv('c_big', 1, { blob: 'x'.repeat(CHAT_CONVERSATION_MAX_BYTES) }) } });
    expect(big.status).toBe(413);
  });

  it('drops a user\'s chats with the user', async () => {
    const temp = await server.app.ctx.users.create('temp', 'temp-password-1', 'operator');
    const session = await login(server, 'temp', 'temp-password-1');
    await server.call('/api/chat/conversations/c_t', { method: 'PUT', session, body: { conversation: conv('c_t', 1) } });
    expect(server.app.ctx.db.get('SELECT 1 FROM chat_conversations WHERE user_id = ?', temp.id)).toBeDefined();
    server.app.ctx.users.delete(temp.id);
    expect(server.app.ctx.db.get('SELECT 1 FROM chat_conversations WHERE user_id = ?', temp.id)).toBeUndefined();
  });

  it('forgets old deletions', () => {
    const store = new ChatHistoryStore(server.app.ctx.db);
    const user = server.app.ctx.users.list().find((u) => u.username === 'bob')!;
    store.delete(user.id, ['c_old'], 1, 1_000);
    expect(store.list(user.id, 1_000 + 10).conversations.some((c) => c.id === 'c_old')).toBe(true);
    expect(store.list(user.id, 1_000 + CHAT_TOMBSTONE_TTL_S + 10).conversations.some((c) => c.id === 'c_old')).toBe(false);
  });

  it('does not let deletion markers for unknown ids grow without end', async () => {
    const temp = await server.app.ctx.users.create('marker', 'marker-password-1', 'operator');
    const db = server.app.ctx.db;
    const cap = CHAT_HISTORY_USER_MAX_COUNT * 4;
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO chat_conversations (user_id, id, deleted, created_at, updated_at, stored_at) SELECT ?, 'c_m' || i, 1, 1, 1, 1 FROM n`,
      cap, temp.id,
    );
    const store = new ChatHistoryStore(db);
    store.delete(temp.id, ['c_new', 'c_m1']);
    expect(db.get('SELECT 1 FROM chat_conversations WHERE user_id = ? AND id = ?', temp.id, 'c_new')).toBeUndefined();
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM chat_conversations WHERE user_id = ?', temp.id)?.n).toBe(cap);
    server.app.ctx.users.delete(temp.id);
  });
});
