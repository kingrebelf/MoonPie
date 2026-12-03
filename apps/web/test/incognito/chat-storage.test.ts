import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { HEADER_INCOGNITO } from '@moonpie/shared';
import { CHAT_STORE_KEY, chatStoreKey, appendMessage, branchConversation, compactForStorage, newConversation, upsertConversation, type ChatMsg, type Conversation } from '../../src/pages/chat/lib/model';
import { keepLocalMedia, setLocalMediaStore, type BlobStore } from '../../src/pages/chat/lib/local-media';
import { runMediaTool } from '../../src/pages/chat/lib/media-tools';
import { mockCapabilities } from '../../src/api/mock/routes-capabilities';

/** A Storage in memory, so writes can be watched. */
class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number { return this.map.size; }
  clear(): void { this.map.clear(); }
  getItem(key: string): string | null { return this.map.get(key) ?? null; }
  key(i: number): string | null { return [...this.map.keys()][i] ?? null; }
  removeItem(key: string): void { this.map.delete(key); }
  setItem(key: string, value: string): void { this.map.set(key, String(value)); }
}

const SECRET = 'my incognito secret: the launch code is 4242';
const msg = (content: string): ChatMsg => ({ id: `m_${Math.random().toString(36).slice(2)}`, role: 'user', content, createdAt: Date.now() });

function memoryBlobs(): BlobStore & { puts: number } {
  const map = new Map<string, Blob>();
  const s = {
    puts: 0,
    put: async (id: string, blob: Blob) => { s.puts++; map.set(id, blob); },
    get: async (id: string) => map.get(id) ?? null,
    keys: async () => [...map.keys()],
    remove: async (id: string) => void map.delete(id),
  };
  return s;
}

let storage: MemoryStorage;
let store: typeof import('../../src/pages/chat/lib/store');

beforeAll(async () => {
  storage = new MemoryStorage();
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('sessionStorage', new MemoryStorage());
  // The store reads localStorage when it is first imported.
  store = await import('../../src/pages/chat/lib/store');
  store.bindChatUser('u_incognito');
});

afterEach(() => {
  vi.restoreAllMocks();
  setLocalMediaStore(null);
});

describe('an incognito chat is never written to the browser', () => {
  it('is left out of localStorage while an ordinary chat is saved', () => {
    // A real browser's Storage too, where there is one (Node has none unless asked for).
    const setItem = typeof Storage === 'undefined' ? null : vi.spyOn(Storage.prototype, 'setItem');
    const own = vi.spyOn(storage, 'setItem');
    const sessionSet = vi.spyOn(sessionStorage, 'setItem');

    const secret: Conversation = { ...appendMessage({ ...newConversation(), incognito: 'inc_chatsessiontest00001' }, msg(SECRET)) };
    store.updateChats((d) => upsertConversation(d, secret));
    store.flushChats();
    // Only incognito changed: nothing at all is written.
    expect(own).not.toHaveBeenCalled();
    if (setItem) expect(setItem).not.toHaveBeenCalled();

    // An ordinary chat is saved; the incognito one is not in what is written.
    const plain = appendMessage(newConversation(), msg('an ordinary question'));
    store.updateChats((d) => upsertConversation(d, plain));
    store.flushChats();
    expect(own).toHaveBeenCalled();
    const written = storage.getItem(chatStoreKey('u_incognito')) ?? '';
    expect(storage.getItem(CHAT_STORE_KEY)).toBeNull();
    expect(written).toContain('an ordinary question');
    expect(written).not.toContain(SECRET);
    expect(written).not.toContain('inc_chatsessiontest00001');
    expect(written).not.toContain(secret.title);

    // More messages in the incognito chat write nothing more.
    own.mockClear();
    store.updateChats((d) => upsertConversation(d, appendMessage(d.conversations.find((c) => c.id === secret.id) as Conversation, msg(`${SECRET} again`))));
    store.flushChats();
    expect(own).not.toHaveBeenCalled();
    expect(sessionSet).not.toHaveBeenCalled();
    // In memory it is there for this tab.
    expect(store.chatStore.get().conversations.some((c) => c.id === secret.id && c.messages.length === 2)).toBe(true);
  });

  it('compaction drops incognito chats, and a branch of one stays incognito', () => {
    const inc = appendMessage({ ...newConversation(), incognito: 'inc_branchsession0000001' }, msg(SECRET));
    const out = compactForStorage({ version: 1, conversations: [inc, appendMessage(newConversation(), msg('kept'))] });
    expect(out.data.conversations).toHaveLength(1);
    expect(JSON.stringify(out.data)).not.toContain(SECRET);
    expect(branchConversation(inc, inc.messages[0]?.id ?? '')?.incognito).toBe('inc_branchsession0000001');
  });

  it('speech of an incognito chat is not put in IndexedDB, and the request carries the session', async () => {
    const blobs = memoryBlobs();
    setLocalMediaStore(blobs);
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:incognito', revokeObjectURL: () => undefined }));
    expect(await keepLocalMedia(new Blob(['x']), { incognito: true })).toEqual({ url: 'blob:incognito', kept: false });
    expect(blobs.puts).toBe(0);
    // An ordinary chat still keeps it.
    expect((await keepLocalMedia(new Blob(['y']))).kept).toBe(true);
    expect(blobs.puts).toBe(1);

    const seen: Headers[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      seen.push(new Headers(init.headers));
      return new Response(new Blob(['RIFF'], { type: 'audio/wav' }), { status: 200, headers: { 'content-type': 'audio/wav' } });
    });
    const out = await runMediaTool({ name: 'generate_speech', arguments: '{"input":"hello"}' }, { caps: mockCapabilities(['voice']), signal: new AbortController().signal, pollMs: 1, incognito: 'inc_speechsession0000001' });
    expect(out.media?.files[0]?.abs_path).toBe('blob:incognito');
    expect(blobs.puts).toBe(1);
    expect(seen[0]?.get(HEADER_INCOGNITO)).toBe('inc_speechsession0000001');
  });
});
