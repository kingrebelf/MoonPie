import { beforeAll, describe, expect, it, vi } from 'vitest';
import { CHAT_STORE_KEY, appendMessage, chatStoreKey, newConversation, upsertConversation, type ChatMsg } from '../../src/pages/chat/lib/model';
import { keepLocalMedia, setLocalMediaStore, type BlobStore } from '../../src/pages/chat/lib/local-media';

/** A Storage in memory. */
class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number { return this.map.size; }
  clear(): void { this.map.clear(); }
  getItem(key: string): string | null { return this.map.get(key) ?? null; }
  key(i: number): string | null { return [...this.map.keys()][i] ?? null; }
  removeItem(key: string): void { this.map.delete(key); }
  setItem(key: string, value: string): void { this.map.set(key, String(value)); }
}

const msg = (content: string): ChatMsg => ({ id: `m_${Math.random().toString(36).slice(2)}`, role: 'user', content, createdAt: Date.now() });

let storage: MemoryStorage;
let store: typeof import('../../src/pages/chat/lib/store');

beforeAll(async () => {
  storage = new MemoryStorage();
  // A chat list saved before chats were kept per user.
  const legacy = { version: 1, conversations: [appendMessage(newConversation(), msg('the old shared chat'))] };
  storage.setItem(CHAT_STORE_KEY, JSON.stringify(legacy));
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('sessionStorage', new MemoryStorage());
  store = await import('../../src/pages/chat/lib/store');
});

describe('saved chats are kept per user', () => {
  it('shows nothing and saves nothing before a user is bound', () => {
    expect(store.chatStore.get().conversations).toEqual([]);
    store.updateChats((d) => upsertConversation(d, appendMessage(newConversation(), msg('nobody'))));
    store.flushChats();
    expect([...Array(storage.length).keys()].map((i) => storage.key(i))).toEqual([CHAT_STORE_KEY]);
  });

  it('gives the old shared list to the first user only, then removes it', () => {
    store.bindChatUser('alice');
    expect(JSON.stringify(store.chatStore.get())).toContain('the old shared chat');
    expect(storage.getItem(CHAT_STORE_KEY)).toBeNull();
    expect(storage.getItem(chatStoreKey('alice'))).toContain('the old shared chat');
    store.updateChats((d) => upsertConversation(d, appendMessage(newConversation(), msg('alice private'))));
    store.flushChats();
    expect(storage.getItem(chatStoreKey('alice'))).toContain('alice private');

    store.bindChatUser('bob');
    expect(store.chatStore.get().conversations).toEqual([]);
    store.updateChats((d) => upsertConversation(d, appendMessage(newConversation(), msg('bob private'))));
    store.flushChats();
    expect(storage.getItem(chatStoreKey('bob'))).toContain('bob private');
    expect(storage.getItem(chatStoreKey('bob'))).not.toContain('alice');
    expect(storage.getItem(chatStoreKey('bob'))).not.toContain('the old shared chat');

    store.bindChatUser('alice');
    expect(JSON.stringify(store.chatStore.get())).toContain('alice private');
    expect(JSON.stringify(store.chatStore.get())).not.toContain('bob private');
  });

  it('signing out saves pending edits, empties the store and removes the kept audio', async () => {
    const map = new Map<string, Blob>();
    const blobs: BlobStore = { put: async (id, b) => void map.set(id, b), get: async (id) => map.get(id) ?? null, keys: async () => [...map.keys()], remove: async (id) => void map.delete(id) };
    setLocalMediaStore(blobs);
    expect((await keepLocalMedia(new Blob(['a']))).kept).toBe(true);
    store.updateChats((d) => upsertConversation(d, appendMessage(newConversation(), msg('pending at sign-out'))));
    await store.signOutChats();
    expect(store.chatStore.get().conversations).toEqual([]);
    expect(map.size).toBe(0);
    expect(storage.getItem(chatStoreKey('alice'))).toContain('pending at sign-out');
    setLocalMediaStore(null);
  });
});
