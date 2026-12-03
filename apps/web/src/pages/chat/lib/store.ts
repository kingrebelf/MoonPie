/**
 * The conversation store: an in-memory copy with full attachments, mirrored (compacted) to localStorage under the
 * signed-in user's own key (`moonpie.chat.v1.<userId>`, see `bindChatUser`), so people who share a browser do not
 * see each other's chats. Until a user is bound the store is empty and nothing is saved. Incognito
 * chats (`Conversation.incognito`) are in the in-memory copy only: they are left out of every save, kept out of what
 * other tabs write, and their sessions are ended on the server when the tab closes.
 */
import { useSyncExternalStore } from 'react';
import { guardUnload } from '../../../api';
import { CHAT_STORE_KEY, chatStoreKey, compactForStorage, emptyStore, parseStore, type ChatStoreData, type Conversation } from './model';
import { clearLocalMedia } from './local-media';
import { DEFAULT_SAMPLING, SAMPLING_KEY, normalizeSampling, type Sampling } from './request';

interface Listenable<S> {
  get(): S;
  set(next: S): void;
  subscribe(fn: () => void): () => void;
}

function atom<S>(initial: S, onChange?: (s: S) => void): Listenable<S> {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set(next) {
      if (Object.is(next, state)) return;
      state = next;
      onChange?.(next);
      for (const fn of [...listeners]) fn();
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** The user whose chats are in the store, or null (nobody signed in yet, or signed out). */
let boundUser: string | null = null;
const currentKey = (): string | null => (boundUser ? chatStoreKey(boundUser) : null);

/**
 * The chats of `userId`. The old shared list (`moonpie.chat.v1`, from before chats were kept per user) is taken over
 * by the first user who opens the chat in this browser when they have none of their own yet, and removed, so no
 * one else sees it.
 */
function loadChats(userId: string | null = boundUser): ChatStoreData {
  if (!userId) return emptyStore();
  const key = chatStoreKey(userId);
  let raw = read(key);
  const legacy = read(CHAT_STORE_KEY);
  if (legacy !== null) {
    if (raw === null) {
      raw = legacy;
      try {
        localStorage.setItem(key, legacy);
      } catch {
        /* storage full or unavailable: the copy in memory still works */
      }
    }
    try {
      localStorage.removeItem(CHAT_STORE_KEY);
    } catch {
      /* storage unavailable */
    }
  }
  if (!raw) return emptyStore();
  try {
    return parseStore(raw);
  } catch {
    return emptyStore();
  }
}

/** Set when the last save had to leave attachment payloads out (shown once as a toast by the page). */
export const storageNotice = atom<{ dropped: number; failed: boolean } | null>(null);

let saveTimer: ReturnType<typeof setTimeout> | null = null;
/** The saved chats as last written (or read): a change to incognito chats alone writes nothing. */
let lastSaved: readonly Conversation[] | null = null;
const savedPart = (data: ChatStoreData): Conversation[] => data.conversations.filter((c) => !c.incognito);
const sameList = (a: readonly Conversation[], b: readonly Conversation[]): boolean => a.length === b.length && a.every((c, i) => c === b[i]);

function persist(data: ChatStoreData): void {
  const key = currentKey();
  if (!key) return;
  const saved = savedPart(data);
  if (lastSaved && sameList(saved, lastSaved)) return;
  lastSaved = saved;
  data = { ...data, conversations: saved };
  let dropped = 0;
  try {
    const c = compactForStorage(data);
    dropped = c.dropped;
    localStorage.setItem(key, JSON.stringify(c.data));
  } catch {
    // Quota: try again without any attachment payloads, then give up quietly (the session copy still works).
    try {
      const c = compactForStorage(data, 0);
      dropped = c.dropped;
      localStorage.setItem(key, JSON.stringify(c.data));
    } catch {
      lastSaved = null;
      storageNotice.set({ dropped, failed: true });
      return;
    }
  }
  const prev = storageNotice.get();
  if (dropped > (prev?.dropped ?? 0)) storageNotice.set({ dropped, failed: false });
}

function schedule(data: ChatStoreData): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    persist(data);
  }, 250);
}

const initial = emptyStore();
lastSaved = initial.conversations;
export const chatStore = atom<ChatStoreData>(initial, schedule);

/** Write pending changes now (page hide, tests). */
export function flushChats(): void {
  if (!saveTimer) return;
  clearTimeout(saveTimer);
  saveTimer = null;
  persist(chatStore.get());
}

/**
 * Show and save the chats of `userId` (null: nobody's). The chat page calls it with the signed-in user before it
 * reads the store; a change of user first saves what the previous one had pending, under their own key.
 */
export function bindChatUser(userId: string | null): void {
  if (userId === boundUser) return;
  flushChats();
  boundUser = userId;
  const next = loadChats(userId);
  lastSaved = next.conversations;
  chatStore.set(next);
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
}

/**
 * Signing out: save what is pending for this user, empty the store, and remove the audio this browser kept for the
 * chat (IndexedDB), so the next person to sign in here sees none of it.
 */
export async function signOutChats(): Promise<void> {
  bindChatUser(null);
  await clearLocalMedia();
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushChats);
  // Another tab changed the list: take its copy unless this tab has unsaved edits.
  window.addEventListener('storage', (e) => {
    if (!currentKey() || e.key !== currentKey() || saveTimer) return;
    const next = loadChats();
    // Keep attachment payloads this tab still holds in memory.
    const mine = new Map(chatStore.get().conversations.map((c) => [c.id, c]));
    const merged = next.conversations.filter((c) => !c.incognito).map((c) => { const m = mine.get(c.id); return m && !m.incognito && m.updatedAt >= c.updatedAt ? m : c; });
    lastSaved = merged;
    // This tab's incognito chats are its own: another tab never sees them and never replaces them.
    const incognito = chatStore.get().conversations.filter((c) => c.incognito);
    chatStore.set({ ...next, conversations: [...incognito, ...merged] });
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  });
  // Closing or reloading the tab loses incognito chats that have messages: ask first.
  guardUnload(() => chatStore.get().conversations.some((c) => c.incognito && c.messages.length > 0));
}

export function updateChats(fn: (d: ChatStoreData) => ChatStoreData): void {
  chatStore.set(fn(chatStore.get()));
}

export function useChats(): ChatStoreData {
  return useSyncExternalStore(chatStore.subscribe, chatStore.get, chatStore.get);
}

// ---------------------------------------------------------------- sampling + model choice

function loadSampling(): Sampling {
  const raw = read(SAMPLING_KEY);
  if (!raw) return DEFAULT_SAMPLING;
  try {
    return normalizeSampling(JSON.parse(raw));
  } catch {
    return DEFAULT_SAMPLING;
  }
}

export const samplingStore = atom<Sampling>(loadSampling(), (s) => {
  try {
    localStorage.setItem(SAMPLING_KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
});

export function useSampling(): Sampling {
  return useSyncExternalStore(samplingStore.subscribe, samplingStore.get, samplingStore.get);
}

const MODEL_KEY = 'moonpie.chat.model';
export const modelChoice = atom<string | null>(read(MODEL_KEY), (id) => {
  try {
    if (id) localStorage.setItem(MODEL_KEY, id);
    else localStorage.removeItem(MODEL_KEY);
  } catch {
    /* storage unavailable */
  }
});

export function useModelChoice(): string | null {
  return useSyncExternalStore(modelChoice.subscribe, modelChoice.get, modelChoice.get);
}
