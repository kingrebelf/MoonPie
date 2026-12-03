/**
 * Audio the chat made that the server did not keep as a job (an older server answers `/v1/audio/speech` without an
 * `X-MoonPie-Job` header). A `blob:` link dies with the tab, so such audio is kept in this browser's IndexedDB and
 * the message stores `local:speech/<id>`, which `resolveLocalMedia` turns back into a playable link after a reload.
 * Without IndexedDB (private windows, tests) the old behaviour stays: a `blob:` link for this visit only.
 */
const DB = 'moonpie-chat-media';
const STORE = 'blobs';
export const LOCAL_PREFIX = 'local:speech/';
/** Oldest entries beyond this many are dropped, so the store cannot grow without bound. */
export const LOCAL_MAX_ITEMS = 200;

export interface BlobStore {
  put(id: string, blob: Blob): Promise<void>;
  get(id: string): Promise<Blob | null>;
  keys(): Promise<string[]>;
  remove(id: string): Promise<void>;
}

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IndexedDB request failed'));
  });
}

let opened: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error ?? new Error('IndexedDB is not available'));
  });
  opened.catch(() => { opened = null; });
  return opened;
}

const idbStore: BlobStore = {
  async put(id, blob) {
    const tx = (await db()).transaction(STORE, 'readwrite');
    await request(tx.objectStore(STORE).put(blob, id));
  },
  async get(id) {
    const value = await request((await db()).transaction(STORE).objectStore(STORE).get(id));
    return value instanceof Blob ? value : null;
  },
  async keys() {
    return (await request((await db()).transaction(STORE).objectStore(STORE).getAllKeys())).map(String);
  },
  async remove(id) {
    await request((await db()).transaction(STORE, 'readwrite').objectStore(STORE).delete(id));
  },
};

let store: BlobStore | null = typeof indexedDB === 'undefined' ? null : idbStore;

/** For tests: replace (or remove, with null) the backing store. */
export function setLocalMediaStore(next: BlobStore | null): void {
  store = next;
}

/**
 * Keep `blob` in this browser. Returns `local:speech/<id>`, or a `blob:` link for this visit when it cannot be kept
 * or must not be (`incognito`).
 * Ids sort by time, so the oldest go first when the store is full.
 */
export async function keepLocalMedia(blob: Blob, opts: { incognito?: boolean } = {}): Promise<{ url: string; kept: boolean }> {
  // Audio of an incognito chat is never written to IndexedDB.
  if (store && !opts.incognito) {
    const id = `${Date.now().toString(36).padStart(10, '0')}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      await store.put(id, blob);
      const keys = (await store.keys()).sort();
      for (const old of keys.slice(0, Math.max(0, keys.length - LOCAL_MAX_ITEMS))) await store.remove(old);
      return { url: `${LOCAL_PREFIX}${id}`, kept: true };
    } catch {
      /* quota or a blocked database: fall through */
    }
  }
  return { url: typeof URL.createObjectURL === 'function' ? URL.createObjectURL(blob) : '', kept: false };
}

/** Remove every kept clip (signing out: the store is shared by everyone who uses this browser). Never throws. */
export async function clearLocalMedia(): Promise<void> {
  if (!store) return;
  try {
    for (const id of await store.keys()) await store.remove(id);
  } catch {
    /* a blocked or missing database holds nothing to remove */
  }
}

export const isLocalMedia = (url: string): boolean => url.startsWith(LOCAL_PREFIX);

/** The blob behind a `local:speech/<id>` link, or an error that says it is gone. */
export async function readLocalMedia(url: string): Promise<Blob> {
  const blob = store ? await store.get(url.slice(LOCAL_PREFIX.length)).catch(() => null) : null;
  if (!blob) throw new Error('This audio was kept only in this browser and is no longer here (site data was cleared, or it is another browser).');
  return blob;
}
