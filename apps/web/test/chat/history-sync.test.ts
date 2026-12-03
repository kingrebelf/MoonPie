import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { ChatConversationSummary } from '@moonpie/shared';
import { ApiError } from '../../src/api/http';
import type { HistoryApi } from '../../src/pages/chat/lib/history-api';
import { emptyStore, newConversation, type ChatStoreData, type Conversation } from '../../src/pages/chat/lib/model';

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number { return this.map.size; }
  clear(): void { this.map.clear(); }
  getItem(key: string): string | null { return this.map.get(key) ?? null; }
  key(i: number): string | null { return [...this.map.keys()][i] ?? null; }
  removeItem(key: string): void { this.map.delete(key); }
  setItem(key: string, value: string): void { this.map.set(key, String(value)); }
}

let mod: typeof import('../../src/pages/chat/lib/history-sync');
beforeAll(async () => {
  vi.stubGlobal('localStorage', new MemoryStorage());
  mod = await import('../../src/pages/chat/lib/history-sync');
});

function source(initial: ChatStoreData = emptyStore()) {
  let state = initial;
  const fns = new Set<() => void>();
  return {
    get: () => state,
    set(next: ChatStoreData) { state = next; for (const fn of [...fns]) fn(); },
    subscribe(fn: () => void) { fns.add(fn); return () => fns.delete(fn); },
  };
}

/** The server, in memory, with the same rules as apps/server/src/chat/history.ts. */
function fakeServer() {
  const rows = new Map<string, { summary: ChatConversationSummary; data: Record<string, unknown> | null }>();
  const calls: string[] = [];
  let offline = false;
  const net = () => { if (offline) throw new ApiError({ status: 0, code: 'network', message: 'The server could not be reached.' }); };
  const api: HistoryApi = {
    async list() {
      net(); calls.push('list');
      return { conversations: [...rows.values()].map((r) => r.summary), usage: { bytes: 0, count: rows.size, max_bytes: 1, max_count: 1 } };
    },
    async get(id) {
      net(); calls.push(`get ${id}`);
      const r = rows.get(id);
      if (!r?.data) throw new ApiError({ status: 404, code: 'not_found', message: 'no such conversation' });
      return { conversation: r.data, summary: r.summary };
    },
    async put(conv, force) {
      net(); calls.push(`put ${conv.id}${force ? ' force' : ''}`);
      const c = conv;
      if (c.incognito) throw new ApiError({ status: 400, code: 'invalid_request', message: 'incognito chats are never stored on the server' });
      const have = rows.get(c.id);
      if (have && !force && have.summary.updated_at > c.updatedAt) throw new ApiError({ status: 409, code: 'conflict', message: 'newer' });
      const summary: ChatConversationSummary = { id: c.id, title: c.title, pinned: !!c.pinned, created_at: c.createdAt, updated_at: c.updatedAt, messages: c.messages.length, bytes: 10, deleted: false, rev: (have?.summary.rev ?? 0) + 1 };
      rows.set(c.id, { summary, data: JSON.parse(JSON.stringify(c)) });
      return { summary };
    },
    async remove(ids) {
      net(); calls.push(`delete ${ids.join(',')}`);
      for (const id of ids) {
        const have = rows.get(id);
        rows.set(id, { data: null, summary: { id, title: '', pinned: false, created_at: 0, updated_at: Math.max(have?.summary.updated_at ?? 0, Date.now()), messages: 0, bytes: 0, deleted: true, rev: (have?.summary.rev ?? 0) + 1 } });
      }
      return { deleted: ids.length };
    },
  };
  return { api, rows, calls, setOffline: (v: boolean) => { offline = v; } };
}

const chat = (id: string, updatedAt: number, extra: Partial<Conversation> = {}): Conversation => ({ ...newConversation(updatedAt), id, title: `Chat ${id}`, updatedAt, messages: [{ id: `m_${id}`, role: 'user', content: `hello ${id}`, createdAt: updatedAt }], ...extra });

/** A sync with manual timers. */
function setup(initial: Conversation[] = [], server = fakeServer(), storage: Storage = new MemoryStorage(), userId = 'u1') {
  const store = source({ version: 1, conversations: initial });
  const timers: (() => void)[] = [];
  const sync = new mod.HistorySync({ userId, api: server.api, store, storage, setTimer: (fn) => { timers.push(fn); return fn; }, clearTimer: (t) => { const i = timers.indexOf(t as () => void); if (i >= 0) timers.splice(i, 1); } });
  return { sync, store, server, storage, timers };
}

describe('planSync', () => {
  const st = () => mod.emptySyncState();
  const sum = (id: string, rev: number, updated: number, deleted = false): ChatConversationSummary => ({ id, title: id, pinned: false, created_at: 0, updated_at: updated, messages: 1, bytes: 1, deleted, rev });

  it('fetches what is new on the server, pushes what is new here, and asks about old local chats', () => {
    const plan = mod.planSync([chat('local', 5)], [sum('remote', 1, 5)], st());
    expect(plan).toEqual({ fetch: ['remote'], push: [], removeLocal: [], candidates: ['local'] });
    expect(mod.planSync([chat('local', 5)], [], { ...st(), decided: true }).push).toEqual(['local']);
  });

  it('follows a deletion on another device unless the chat was edited here afterwards', () => {
    expect(mod.planSync([chat('a', 5)], [sum('a', 2, 9, true)], { ...st(), known: { a: 1 } }).removeLocal).toEqual(['a']);
    expect(mod.planSync([chat('a', 10)], [sum('a', 2, 9, true)], { ...st(), known: { a: 1 }, dirty: ['a'] }).push).toEqual(['a']);
    // Forgotten on the server after it was synced (the deletion aged out): gone here too.
    expect(mod.planSync([chat('a', 5)], [], { ...st(), known: { a: 1 } }).removeLocal).toEqual(['a']);
  });

  it('takes a newer revision (a rename elsewhere keeps updatedAt) and pushes local edits on the same one', () => {
    expect(mod.planSync([chat('a', 5)], [sum('a', 3, 5)], { ...st(), known: { a: 2 } }).fetch).toEqual(['a']);
    expect(mod.planSync([chat('a', 6)], [sum('a', 2, 5)], { ...st(), known: { a: 2 }, dirty: ['a'] }).push).toEqual(['a']);
    expect(mod.planSync([chat('a', 5)], [sum('a', 2, 5)], { ...st(), known: { a: 2 } })).toEqual({ fetch: [], push: [], removeLocal: [], candidates: [] });
  });

  it('never touches incognito chats, device-only chats or another user\'s chats', () => {
    const plan = mod.planSync([chat('inc', 5, { incognito: 'inc_abc' }), chat('dev', 5), chat('other', 5)], [], { ...st(), decided: true, deviceOnly: ['dev'] }, new Set(['other']));
    expect(plan).toEqual({ fetch: [], push: [], removeLocal: [], candidates: [] });
  });
});

describe('HistorySync', () => {
  it('asks once about local chats; uploading them sends each, and new chats go up on their own', async () => {
    const { sync, store, server, timers } = setup([chat('old1', 1), chat('old2', 2)]);
    sync.start();
    await sync.syncNow();
    expect(sync.getStatus()).toMatchObject({ phase: 'idle', importable: 2 });
    expect(server.calls.filter((c) => c.startsWith('put'))).toEqual([]);
    await sync.importLocal();
    expect([...server.rows.keys()].sort()).toEqual(['old1', 'old2']);
    expect(sync.getStatus().importable).toBe(0);

    store.set({ ...store.get(), conversations: [chat('new', 3), ...store.get().conversations] });
    expect(timers.length).toBeGreaterThan(0);
    timers.splice(0).forEach((fn) => fn());
    await sync.syncNow();
    expect(server.rows.get('new')?.summary.deleted).toBe(false);
    sync.stop();
  });

  it('keeps chats on this device when asked, and still uploads new ones', async () => {
    const { sync, store, server } = setup([chat('old', 1)]);
    sync.start();
    await sync.syncNow();
    sync.keepLocal();
    store.set({ ...store.get(), conversations: [chat('new', 3), ...store.get().conversations] });
    await sync.syncNow();
    expect([...server.rows.keys()]).toEqual(['new']);
    expect(sync.getStatus().deviceOnly).toEqual(['old']);
    // Edits to a device-only chat stay here.
    store.set({ ...store.get(), conversations: store.get().conversations.map((c) => (c.id === 'old' ? { ...c, title: 'renamed' } : c)) });
    await sync.syncNow();
    expect(server.rows.has('old')).toBe(false);
    // Until the person uploads it.
    await sync.upload('old');
    expect(server.rows.get('old')?.data).toMatchObject({ title: 'renamed' });
    sync.stop();
  });

  it('never sends an incognito chat', async () => {
    const { sync, store, server } = setup();
    sync.start();
    await sync.syncNow();
    store.set({ ...store.get(), conversations: [chat('secret', 5, { incognito: 'inc_secret' }), chat('plain', 5)] });
    await sync.syncNow();
    expect([...server.rows.keys()]).toEqual(['plain']);
    expect(server.calls.some((c) => c.includes('secret'))).toBe(false);
    expect(mod.forUpload(chat('x', 1, { incognito: 'inc_x' }))).toBeNull();
    sync.stop();
  });

  it('brings down chats from another device and drops ones deleted there', async () => {
    const server = fakeServer();
    await server.api.put(chat('elsewhere', 7));
    await server.api.put(chat('gone', 7));
    const { sync, store } = setup([], server);
    sync.start();
    await sync.syncNow();
    expect(store.get().conversations.map((c) => c.id).sort()).toEqual(['elsewhere', 'gone']);
    await server.api.remove(['gone']);
    await server.api.put({ ...chat('elsewhere', 7), title: 'Renamed elsewhere' });
    await sync.syncNow();
    expect(store.get().conversations.map((c) => c.title)).toEqual(['Renamed elsewhere']);
    sync.stop();
  });

  it('works offline: changes and deletions wait in the browser and go out when the server is back', async () => {
    const server = fakeServer();
    const storage = new MemoryStorage();
    const first = setup([], server, storage);
    first.sync.start();
    await first.sync.syncNow();
    first.store.set({ ...first.store.get(), conversations: [chat('a', 1), chat('b', 1)] });
    await first.sync.syncNow();
    server.setOffline(true);
    first.store.set({ ...first.store.get(), conversations: [{ ...chat('a', 2), title: 'edited offline' }] });
    await first.sync.syncNow();
    expect(first.sync.getStatus().phase).toBe('offline');
    expect(first.sync.getStatus().pending).toBe(2);
    first.sync.stop();

    // A reload later, back online: the remembered changes are sent.
    server.setOffline(false);
    const again = setup(first.store.get().conversations, server, storage);
    again.sync.start();
    await again.sync.syncNow();
    expect(server.rows.get('b')?.summary.deleted).toBe(true);
    expect(server.rows.get('a')?.data).toMatchObject({ title: 'edited offline' });
    expect(again.sync.getStatus()).toMatchObject({ phase: 'idle', pending: 0 });
    again.sync.stop();
  });

  it('bulk deletes go in one call, and an undo brings the chats back on the server', async () => {
    const { sync, store, server } = setup();
    sync.start();
    await sync.syncNow();
    const three = [chat('x', 1), chat('y', 1), chat('z', 1)];
    store.set({ ...store.get(), conversations: three });
    await sync.syncNow();
    store.set({ ...store.get(), conversations: [] });
    await sync.syncNow();
    expect(server.calls).toContain('delete x,y,z');
    expect([...server.rows.values()].every((r) => r.summary.deleted)).toBe(true);
    // Undo: the same objects come back, with their old updatedAt.
    store.set({ ...store.get(), conversations: three });
    await sync.syncNow();
    expect([...server.rows.values()].every((r) => !r.summary.deleted)).toBe(true);
    expect(store.get().conversations).toHaveLength(3);
    sync.stop();
  });

  it('deletes on the server a new chat that was deleted here while it was being sent', async () => {
    const server = fakeServer();
    const { sync, store } = setup([], server);
    sync.start();
    await sync.syncNow();
    const put = server.api.put.bind(server.api);
    server.api.put = async (conv, force) => {
      const answer = await put(conv, force);
      store.set({ ...store.get(), conversations: [] });
      return answer;
    };
    store.set({ ...store.get(), conversations: [chat('n', 1)] });
    await sync.syncNow();
    expect(server.rows.get('n')?.summary.deleted).toBe(true);
    expect(store.get().conversations).toHaveLength(0);
    sync.stop();
  });

  it('takes the server copy on a conflict', async () => {
    const server = fakeServer();
    const { sync, store } = setup([], server);
    sync.start();
    await sync.syncNow();
    store.set({ ...store.get(), conversations: [chat('c', 5)] });
    await sync.syncNow();
    // Another device wrote a newer copy; this one edits its older copy before seeing it.
    await server.api.put({ ...chat('c', 50), title: 'newer elsewhere' });
    store.set({ ...store.get(), conversations: [{ ...chat('c', 6), title: 'older here' }] });
    await sync.syncNow();
    expect(store.get().conversations[0]?.title).toBe('newer elsewhere');
    sync.stop();
  });

  it('does not offer another user\'s chats from the same browser', async () => {
    const storage = new MemoryStorage();
    const server1 = fakeServer();
    const alice = setup([], server1, storage, 'alice');
    alice.sync.start();
    await alice.sync.syncNow();
    alice.store.set({ ...alice.store.get(), conversations: [chat('alices', 1)] });
    await alice.sync.syncNow();
    alice.sync.stop();
    const bob = setup(alice.store.get().conversations, fakeServer(), storage, 'bob');
    bob.sync.start();
    await bob.sync.syncNow();
    expect(bob.sync.getStatus().importable).toBe(0);
    expect(bob.sync.getStatus().foreign).toEqual(['alices']);
    expect(bob.server.rows.size).toBe(0);
    bob.sync.stop();
  });

  it('says so when the server has no chat history', async () => {
    const server = fakeServer();
    server.api.list = async () => { throw new ApiError({ status: 404, code: 'not_found', message: 'not found' }); };
    const { sync } = setup([chat('a', 1)], server);
    sync.start();
    await sync.syncNow();
    expect(sync.getStatus().phase).toBe('off');
    sync.stop();
  });

  it('keeps attachment payloads this browser holds when the server copy left them out', () => {
    const local = chat('a', 1, { messages: [{ id: 'm', role: 'user', content: 'see', createdAt: 1, attachments: [{ id: 'att', kind: 'image', name: 'p.png', size: 3, dataUrl: 'data:image/png;base64,AAAA' }] }] });
    const remote = chat('a', 2, { messages: [{ id: 'm', role: 'user', content: 'see', createdAt: 1, attachments: [{ id: 'att', kind: 'image', name: 'p.png', size: 3, dropped: true }] }] });
    expect(mod.mergeRemote(remote, local).messages[0]?.attachments?.[0]).toMatchObject({ dataUrl: 'data:image/png;base64,AAAA' });
    expect(mod.mergeRemote(remote, local).messages[0]?.attachments?.[0]?.dropped).toBeUndefined();
  });
});
