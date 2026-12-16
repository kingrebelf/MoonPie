/**
 * Keeps the web chat's saved conversations in step with the server's chat history (docs/CHAT-HISTORY.md).
 *
 * The browser copy (store.ts, localStorage) stays the working copy and the offline fallback: every change is made
 * there first and sent to the server shortly after; while the server cannot be reached the changes wait (their ids are
 * remembered in localStorage) and go out on the next successful sync. Conversations the server holds that are newer
 * come down; deletions made on another device remove the local copy.
 *
 * Chats that were already in the browser before syncing started are not uploaded on their own: the person is asked
 * once ("import my local chats"), and the ones they keep on this device stay there. Incognito chats are never sent:
 * they are skipped by the change tracking, refused by `push`, and the server refuses them too.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { CHAT_CONVERSATION_MAX_BYTES, type ChatConversationSummary } from '@moonpie/shared';
import { ApiError } from '../../../api';
import { historyApi, type HistoryApi } from './history-api';
import { compactForStorage, parseStore, upsertConversation, type ChatStoreData, type Conversation } from './model';
import { chatStore } from './store';

export const SYNC_KEY_PREFIX = 'moonpie.chat.sync.';
const SYNC_VERSION = 1;
/** Wait after the last change before sending it (an answer arriving changes the chat several times). */
export const PUSH_DELAY_MS = 1500;
/** How often to look for changes made on other devices while the page is open. */
export const PULL_EVERY_MS = 60_000;
/** Send at most this share of the server's per-conversation limit; bigger chats go without attachment payloads. */
const SEND_BUDGET = Math.floor(CHAT_CONVERSATION_MAX_BYTES * 0.85);

/** What this browser remembers about syncing, per user (localStorage `moonpie.chat.sync.<userId>`). */
export interface SyncState {
  v: number;
  /** The person answered the one-time "import my local chats" question (or there was nothing to ask about). */
  decided: boolean;
  /** Chats kept on this device only: never sent. */
  deviceOnly: string[];
  /** Server revision of each conversation as last seen or written here. */
  known: Record<string, number>;
  /** Changed here, not yet on the server. */
  dirty: string[];
  /** Re-added here after a deletion (an undo, an import): sent even over a newer copy or a deletion on the server. */
  forced: string[];
  /** Deleted here, not yet on the server. */
  deletes: string[];
}

export const emptySyncState = (): SyncState => ({ v: SYNC_VERSION, decided: false, deviceOnly: [], known: {}, dirty: [], forced: [], deletes: [] });

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 20_000) : []);

export function parseSyncState(raw: string | null): SyncState {
  if (!raw) return emptySyncState();
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    if (!v || typeof v !== 'object' || v['v'] !== SYNC_VERSION) return emptySyncState();
    const known: Record<string, number> = {};
    if (v['known'] && typeof v['known'] === 'object') {
      for (const [id, rev] of Object.entries(v['known'] as Record<string, unknown>)) if (typeof rev === 'number' && Number.isFinite(rev)) known[id] = rev;
    }
    return { v: SYNC_VERSION, decided: v['decided'] === true, deviceOnly: strings(v['deviceOnly']), known, dirty: strings(v['dirty']), forced: strings(v['forced']), deletes: strings(v['deletes']) };
  } catch {
    return emptySyncState();
  }
}

export interface SyncPlan {
  /** Take the server's copy. */
  fetch: string[];
  /** Send the local copy (`force` for the ones re-added here). */
  push: string[];
  /** Deleted on the server (or forgotten there after it was synced): drop the local copy. */
  removeLocal: string[];
  /** Local chats the server has never had and the person was not asked about yet. */
  candidates: string[];
}

/**
 * Decide what to do with each conversation, from the local list, the server's summaries and what this browser
 * remembers. `foreign`: ids another user synced or kept from this same browser, which are never sent as this user's.
 * Pure, so it is tested directly.
 */
export function planSync(local: readonly Conversation[], remote: readonly ChatConversationSummary[], st: SyncState, foreign: ReadonlySet<string> = new Set()): SyncPlan {
  const plan: SyncPlan = { fetch: [], push: [], removeLocal: [], candidates: [] };
  const mine = new Map(local.filter((c) => !c.incognito).map((c) => [c.id, c]));
  const dirty = new Set(st.dirty);
  const forced = new Set(st.forced);
  const deleting = new Set(st.deletes);
  const deviceOnly = new Set(st.deviceOnly);
  const seen = new Set<string>();
  for (const r of remote) {
    seen.add(r.id);
    if (deleting.has(r.id)) continue;
    const l = mine.get(r.id);
    if (!l || deviceOnly.has(r.id) || foreign.has(r.id)) {
      if (!l && !r.deleted) plan.fetch.push(r.id);
      continue;
    }
    const known = st.known[r.id];
    if (r.deleted) {
      if (forced.has(r.id) || l.updatedAt > r.updated_at) plan.push.push(r.id);
      else plan.removeLocal.push(r.id);
    } else if (known === undefined || r.rev > known) {
      if (forced.has(r.id) || l.updatedAt > r.updated_at) plan.push.push(r.id);
      else plan.fetch.push(r.id);
    } else if (dirty.has(r.id) || forced.has(r.id)) {
      plan.push.push(r.id);
    }
  }
  for (const l of mine.values()) {
    if (seen.has(l.id) || deviceOnly.has(l.id) || foreign.has(l.id)) continue;
    if (dirty.has(l.id) || forced.has(l.id)) plan.push.push(l.id);
    else if (st.known[l.id] !== undefined) plan.removeLocal.push(l.id);
    else if (st.decided) plan.push.push(l.id);
    else plan.candidates.push(l.id);
  }
  return plan;
}

/** The server's copy, keeping attachment payloads this browser still holds and the server copy left out. */
export function mergeRemote(remote: Conversation, local: Conversation | undefined): Conversation {
  if (!local) return remote;
  const payloads = new Map<string, { dataUrl?: string; text?: string }>();
  for (const m of local.messages) for (const a of m.attachments ?? []) if (a.dataUrl || a.text !== undefined) payloads.set(a.id, { dataUrl: a.dataUrl, text: a.text });
  if (payloads.size === 0) return remote;
  const messages = remote.messages.map((m) => {
    if (!m.attachments?.some((a) => a.dropped && payloads.has(a.id))) return m;
    return {
      ...m,
      attachments: m.attachments.map((a) => {
        const p = a.dropped ? payloads.get(a.id) : undefined;
        if (!p) return a;
        const { dropped: _dropped, ...rest } = a;
        return { ...rest, ...(p.dataUrl ? { dataUrl: p.dataUrl } : {}), ...(p.text !== undefined ? { text: p.text } : {}) };
      }),
    };
  });
  return { ...remote, messages };
}

/** The copy that is sent: never an incognito chat; a too-large one without its attachment payloads. */
export function forUpload(conv: Conversation): Conversation | null {
  if (conv.incognito) return null;
  const size = new Blob([JSON.stringify(conv)]).size;
  if (size <= SEND_BUDGET) return conv;
  const smaller = compactForStorage({ version: 1, conversations: [conv] }, Math.floor(SEND_BUDGET / 2), Math.floor(SEND_BUDGET / 4)).data.conversations[0] ?? conv;
  if (new Blob([JSON.stringify(smaller)]).size <= SEND_BUDGET) return smaller;
  return compactForStorage({ version: 1, conversations: [conv] }, 0).data.conversations[0] ?? null;
}

export type SyncPhase = 'off' | 'idle' | 'syncing' | 'offline' | 'error';

export interface SyncStatus {
  phase: SyncPhase;
  /** Epoch ms of the last complete sync. */
  lastSyncAt: number | null;
  /** Plain-English problem, for `error` and `off` (a server without chat history). */
  message: string | null;
  /** Local chats waiting for the "import my local chats" answer. */
  importable: number;
  /** Chats kept on this device only. */
  deviceOnly: string[];
  /** Changes waiting to be sent. */
  pending: number;
  usage: { bytes: number; count: number; max_bytes: number; max_count: number } | null;
  /** Chats another user of this browser synced or kept here: the chat list hides them from this user. */
  foreign: string[];
}

const INITIAL: SyncStatus = { phase: 'off', lastSyncAt: null, message: null, importable: 0, deviceOnly: [], pending: 0, usage: null, foreign: [] };

interface ChatSource {
  get(): ChatStoreData;
  set(next: ChatStoreData): void;
  subscribe(fn: () => void): () => void;
}

export interface HistorySyncOptions {
  userId: string;
  api?: HistoryApi;
  store?: ChatSource;
  storage?: Storage | null;
  /** Timers; tests pass fakes. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

const savedMap = (d: ChatStoreData): Map<string, Conversation> => new Map(d.conversations.filter((c) => !c.incognito).map((c) => [c.id, c]));

export class HistorySync {
  private readonly api: HistoryApi;
  private readonly store: ChatSource;
  private readonly storage: Storage | null;
  private readonly key: string;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;
  private st: SyncState;
  private status: SyncStatus = INITIAL;
  private readonly listeners = new Set<() => void>();
  private prev: Map<string, Conversation>;
  private applying = false;
  private running: Promise<void> | null = null;
  private again = false;
  private pushTimer: unknown = null;
  private pullTimer: unknown = null;
  private unsub: (() => void) | null = null;
  private stopped = true;
  private candidates: string[] = [];

  constructor(private readonly opts: HistorySyncOptions) {
    this.api = opts.api ?? historyApi;
    this.store = opts.store ?? chatStore;
    this.storage = opts.storage === undefined ? defaultStorage() : opts.storage;
    this.key = SYNC_KEY_PREFIX + opts.userId;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
    this.st = parseSyncState(this.read(this.key));
    this.prev = savedMap(this.store.get());
  }

  // ------------------------------------------------------------ status for React

  getStatus = (): SyncStatus => this.status;
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  private setStatus(patch: Partial<SyncStatus>): void {
    this.status = { ...this.status, pending: this.st.dirty.length + this.st.deletes.length, deviceOnly: [...this.st.deviceOnly], ...patch };
    for (const fn of [...this.listeners]) fn();
  }

  // ------------------------------------------------------------ lifecycle

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.prev = savedMap(this.store.get());
    this.unsub = this.store.subscribe(() => this.onStoreChange());
    this.setStatus({ phase: 'syncing', foreign: [...this.foreign()] });
    void this.sync();
    this.schedulePull();
  }

  stop(): void {
    this.stopped = true;
    this.unsub?.();
    this.unsub = null;
    if (this.pushTimer) this.clearTimer(this.pushTimer);
    if (this.pullTimer) this.clearTimer(this.pullTimer);
    this.pushTimer = this.pullTimer = null;
    this.save();
  }

  private schedulePull(): void {
    if (this.stopped) return;
    this.pullTimer = this.setTimer(() => {
      this.pullTimer = null;
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') void this.sync();
      this.schedulePull();
    }, PULL_EVERY_MS);
  }

  /** Sync now (focus, coming back online, a click on the status). */
  syncNow(): Promise<void> {
    return this.sync();
  }

  // ------------------------------------------------------------ the one-time import question

  /** Upload the local chats the server does not have (the ones asked about, and any kept on this device). */
  importLocal(): Promise<void> {
    const ids = new Set([...this.candidates, ...this.st.deviceOnly]);
    this.st.decided = true;
    this.st.deviceOnly = [];
    this.st.dirty = [...new Set([...this.st.dirty, ...ids])];
    this.candidates = [];
    this.save();
    this.setStatus({ importable: 0 });
    return this.sync();
  }

  /** Keep the local chats asked about on this device only. New chats are still saved to the server. */
  keepLocal(): void {
    this.st.decided = true;
    this.st.deviceOnly = [...new Set([...this.st.deviceOnly, ...this.candidates])];
    this.candidates = [];
    this.save();
    this.setStatus({ importable: 0 });
  }

  /** Upload one chat that was kept on this device. */
  upload(id: string): Promise<void> {
    this.st.deviceOnly = this.st.deviceOnly.filter((x) => x !== id);
    this.markDirty(id, true);
    return this.sync();
  }

  // ------------------------------------------------------------ change tracking

  private onStoreChange(): void {
    const next = savedMap(this.store.get());
    if (this.applying) {
      this.prev = next;
      return;
    }
    let changed = false;
    for (const [id, conv] of next) {
      const before = this.prev.get(id);
      if (before === conv) continue;
      if (this.st.deviceOnly.includes(id)) continue;
      this.markDirty(id, before === undefined, false);
      changed = true;
    }
    for (const id of this.prev.keys()) {
      if (next.has(id)) continue;
      changed = true;
      this.st.dirty = this.st.dirty.filter((x) => x !== id);
      this.st.forced = this.st.forced.filter((x) => x !== id);
      this.st.deviceOnly = this.st.deviceOnly.filter((x) => x !== id);
      this.candidates = this.candidates.filter((x) => x !== id);
      if (this.st.known[id] !== undefined && !this.st.deletes.includes(id)) this.st.deletes.push(id);
    }
    this.prev = next;
    if (!changed) return;
    this.save();
    this.setStatus({ importable: this.candidates.length });
    if (this.pushTimer) this.clearTimer(this.pushTimer);
    this.pushTimer = this.setTimer(() => {
      this.pushTimer = null;
      void this.sync();
    }, PUSH_DELAY_MS);
  }

  private markDirty(id: string, force: boolean, save = true): void {
    if (!this.st.dirty.includes(id)) this.st.dirty.push(id);
    if (force && !this.st.forced.includes(id)) this.st.forced.push(id);
    // A chat re-added here is no longer waiting to be deleted.
    if (this.st.deletes.includes(id)) this.st.deletes = this.st.deletes.filter((x) => x !== id);
    if (save) this.save();
  }

  // ------------------------------------------------------------ the sync itself

  private sync(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        await this.once();
      } while (this.again && !this.stopped);
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async once(): Promise<void> {
    if (this.stopped) return;
    this.setStatus({ phase: 'syncing' });
    try {
      if (this.st.deletes.length) {
        const ids = [...this.st.deletes];
        for (let i = 0; i < ids.length; i += 500) await this.api.remove(ids.slice(i, i + 500));
        this.st.deletes = this.st.deletes.filter((id) => !ids.includes(id));
        for (const id of ids) delete this.st.known[id];
        this.save();
      }
      const all = await this.api.list();
      // Live mode keeps its calls in the same history (ids `live_...`, @moonpie/ui/live calls.ts): not chats.
      const list = { ...all, conversations: all.conversations.filter((c) => !c.id.startsWith('live_')) };
      const foreign = this.foreign();
      const plan = planSync(this.store.get().conversations, list.conversations, this.st, foreign);
      const byId = new Map(list.conversations.map((r) => [r.id, r]));
      for (const r of list.conversations) if (r.deleted) this.st.known[r.id] = r.rev;
      if (plan.removeLocal.length) {
        const gone = new Set(plan.removeLocal);
        this.apply((d) => ({ ...d, conversations: d.conversations.filter((c) => c.incognito || !gone.has(c.id)) }));
        for (const id of gone) {
          delete this.st.known[id];
          this.st.dirty = this.st.dirty.filter((x) => x !== id);
        }
      }
      for (const id of plan.fetch) await this.fetchOne(id, byId.get(id)?.rev);
      for (const id of plan.push) await this.pushOne(id);
      this.candidates = plan.candidates;
      if (!this.st.decided && plan.candidates.length === 0) this.st.decided = true;
      this.save();
      this.setStatus({ phase: 'idle', lastSyncAt: Date.now(), message: null, importable: this.st.decided ? 0 : plan.candidates.length, usage: list.usage, foreign: [...foreign] });
    } catch (e) {
      this.save();
      if (e instanceof ApiError && e.isNetwork) this.setStatus({ phase: 'offline', message: 'The server cannot be reached. Chats are kept in this browser and sent when it is back.' });
      else if (e instanceof ApiError && (e.status === 404 || e.status === 405) && e.code !== 'conflict') this.setStatus({ phase: 'off', message: 'This server does not keep chat history yet. Chats stay in this browser.' });
      else if (e instanceof ApiError && e.status === 401) this.setStatus({ phase: 'off', message: 'Sign in again to save chats on the server.' });
      else this.setStatus({ phase: 'error', message: e instanceof Error ? e.message : 'Chat history could not be synced.' });
    }
  }

  private apply(fn: (d: ChatStoreData) => ChatStoreData): void {
    this.applying = true;
    try {
      this.store.set(fn(this.store.get()));
    } finally {
      this.applying = false;
      this.prev = savedMap(this.store.get());
    }
  }

  private async fetchOne(id: string, rev: number | undefined): Promise<void> {
    let answer;
    try {
      answer = await this.api.get(id);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        // Deleted on the server meanwhile.
        this.apply((d) => ({ ...d, conversations: d.conversations.filter((c) => c.incognito || c.id !== id) }));
        delete this.st.known[id];
        return;
      }
      throw e;
    }
    let remote: Conversation | undefined;
    try {
      remote = parseStore([answer.conversation]).conversations[0];
    } catch {
      remote = undefined;
    }
    if (!remote || remote.id !== id) return;
    const local = this.store.get().conversations.find((c) => c.id === id);
    if (local?.incognito) return;
    this.apply((d) => upsertConversation(d, mergeRemote(remote, local)));
    this.st.known[id] = answer.summary.rev ?? rev ?? 0;
    this.st.dirty = this.st.dirty.filter((x) => x !== id);
    this.st.forced = this.st.forced.filter((x) => x !== id);
  }

  private async pushOne(id: string): Promise<void> {
    const conv = this.store.get().conversations.find((c) => c.id === id);
    const done = (): void => {
      this.st.dirty = this.st.dirty.filter((x) => x !== id);
      this.st.forced = this.st.forced.filter((x) => x !== id);
    };
    if (!conv || conv.incognito || this.st.deviceOnly.includes(id)) {
      done();
      return;
    }
    const body = forUpload(conv);
    if (!body) {
      done();
      return;
    }
    try {
      const { summary } = await this.api.put(body, this.st.forced.includes(id));
      this.st.known[id] = summary.rev;
      const now = this.store.get().conversations.find((c) => c.id === id);
      if (!now) {
        // Deleted here while it was being sent (it was not known yet, so no deletion was queued): delete it there too,
        // or the next sync would bring it back.
        done();
        if (!this.st.deletes.includes(id)) this.st.deletes.push(id);
        this.again = true;
      } else if (now === conv) done();
      // Changed again while it was being sent: leave it dirty for the next round.
      else this.again = true;
    } catch (e) {
      if (e instanceof ApiError && e.code === 'conflict') {
        done();
        await this.fetchOne(id, undefined);
        return;
      }
      if (e instanceof ApiError && (e.status === 413 || e.status === 400)) {
        // This one cannot be stored (too large, over the quota): keep it in this browser and say so.
        done();
        this.st.deviceOnly = [...new Set([...this.st.deviceOnly, id])];
        this.setStatus({ message: `"${conv.title}" stays in this browser: ${e.message}` });
        return;
      }
      throw e;
    }
  }

  // ------------------------------------------------------------ storage

  /** Ids another user of this browser synced or kept here: never uploaded as this user's. */
  private foreign(): Set<string> {
    const out = new Set<string>();
    const s = this.storage;
    if (!s) return out;
    try {
      for (let i = 0; i < s.length; i++) {
        const k = s.key(i);
        if (!k || !k.startsWith(SYNC_KEY_PREFIX) || k === this.key) continue;
        const other = parseSyncState(s.getItem(k));
        for (const id of Object.keys(other.known)) out.add(id);
        for (const id of other.deviceOnly) out.add(id);
      }
    } catch {
      /* storage unavailable */
    }
    return out;
  }

  private read(key: string): string | null {
    try {
      return this.storage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  }

  private save(): void {
    try {
      this.storage?.setItem(this.key, JSON.stringify(this.st));
    } catch {
      /* storage full or unavailable: the next sync works it out again from the server's list */
    }
  }

  /** For tests. */
  get state(): SyncState {
    return this.st;
  }
}

// ---------------------------------------------------------------- React

const OFF_SUBSCRIBE = (): (() => void) => () => {};
const OFF_STATUS = (): SyncStatus => INITIAL;

/**
 * Run the sync for the signed-in user while the chat page is open. `userId` null (signed out, or a role without
 * chat) turns it off. Returns the live instance (null when off).
 */
export function useHistorySync(userId: string | null): HistorySync | null {
  const [sync, setSync] = useState<HistorySync | null>(null);
  useEffect(() => {
    if (!userId) return;
    const instance = new HistorySync({ userId });
    instance.start();
    setSync(instance);
    const onOnline = (): void => void instance.syncNow();
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') void instance.syncNow();
    };
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisible);
      // Changes still waiting are sent now; whatever does not make it goes on the next visit.
      void instance.syncNow().finally(() => instance.stop());
      setSync((s) => (s === instance ? null : s));
    };
  }, [userId]);
  return userId ? sync : null;
}

/** The status of a sync instance, for rendering. */
export function useSyncStatus(sync: HistorySync | null): SyncStatus {
  return useSyncExternalStore(sync ? sync.subscribe : OFF_SUBSCRIBE, sync ? sync.getStatus : OFF_STATUS, OFF_STATUS);
}
