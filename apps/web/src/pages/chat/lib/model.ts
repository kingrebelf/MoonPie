/** Chat data model and pure helpers: conversations, storage compaction, export/import, grouping. No DOM, no React. */
import type { MediaProgressData, MediaResultMeta } from '@moonpie/shared';
import { mediaResultOf } from '../../agents/lib/media';

/**
 * The browser's saved chats before they were kept per user: one list for everyone who signed in on this browser.
 * Read once, by the first user who opens the chat here (it becomes theirs), then removed.
 */
export const CHAT_STORE_KEY = 'moonpie.chat.v1';
/** The saved chats of one user in this browser (localStorage). */
export function chatStoreKey(userId: string): string {
  return `${CHAT_STORE_KEY}.${userId}`;
}
export const CHAT_STORE_VERSION = 1;
/** Characters of attachment payload (image data URLs + file text) kept in localStorage across all conversations. */
export const ATTACHMENT_BUDGET = 2_400_000;
/** One attachment larger than this is never persisted. */
export const ATTACHMENT_ITEM_BUDGET = 700_000;
export const TEXT_FILE_LIMIT = 512 * 1024;
export const IMAGE_FILE_LIMIT = 20 * 1024 * 1024;

export interface ChatAttachment {
  id: string;
  kind: 'image' | 'text';
  name: string;
  /** Bytes of the original file. */
  size: number;
  mime?: string;
  /** Image as a data URL. Missing when it was dropped from storage. */
  dataUrl?: string;
  /** Text file content. Missing when it was dropped from storage. */
  text?: string;
  /** True when the payload was too large to keep in the browser; the message still shows a note. */
  dropped?: boolean;
}

/**
 * What the browser had to repair before running a call (see `tool-repair.ts`): `repaired` = the arguments were not
 * clean JSON or used a near-miss key or value, `renamed` = the tool name was close but not exact, `text` = the model
 * wrote the call as text (`<tool_call>…`) instead of in the `tool_calls` field.
 */
export type ChatToolFix = 'repaired' | 'renamed' | 'text';
const TOOL_FIXES: readonly ChatToolFix[] = ['repaired', 'renamed', 'text'];

export interface ChatToolCallRecord {
  id: string;
  name: string;
  arguments: string;
  /** Characters of answer text written before this call (where its card sits in the answer). */
  at?: number;
  /** Which model round of the answer made the call (0-based). Set by the client-side tool loop. */
  round?: number;
  /** What the tool answered, as the model saw it (clipped). Missing when the call was never run. */
  result?: string;
  /** Why the tool failed; the model was told the same. */
  error?: string;
  /** Milliseconds the tool took. */
  ms?: number;
  /** A media tool's result (job ids and the files to show). */
  media?: MediaResultMeta;
  /** A media tool's latest progress while it runs (not stored). */
  progress?: MediaProgressData;
  /** Set when the call had to be repaired before it could run. */
  fix?: ChatToolFix;
}

export interface ChatStats {
  /** Completion tokens, thinking included (server count when it arrived, else a client estimate: see `estimated`). */
  tokens: number;
  /** True when `tokens` was estimated from the text because the server's count never arrived (a stopped answer). */
  estimated?: boolean;
  /** Prompt tokens of the request, the cached part included. */
  promptTokens?: number;
  /** Prompt tokens the server took from the slot's cache. */
  cachedTokens?: number;
  /**
   * Tokens in the model's context after this answer: the last round's prompt plus its completion, as the server
   * counted them (`promptTokens` adds up every tool round, so it is not the context size). The context meter's total.
   */
  contextTokens?: number;
  /** Tokens per second: the model's own rate when the server reported it, else timed on the client from the first token. */
  tokPerSec: number | null;
  /** Milliseconds from send to the first token of any kind. */
  ttftMs: number | null;
  /** Milliseconds spent thinking before the answer began. */
  thinkingMs: number | null;
  /** Milliseconds waited in the queue. */
  queuedMs?: number;
  stopped?: boolean;
  finish?: string | null;
}

export interface ChatMsg {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: number;
  attachments?: ChatAttachment[];
  reasoning?: string;
  toolCalls?: ChatToolCallRecord[];
  /**
   * With the tool loop one answer is several model rounds. `rounds[i]` is the length of `content` when round `i`
   * ended with tool calls; the text after the last entry is the final answer. Used to replay the exchange.
   */
  rounds?: number[];
  stats?: ChatStats;
  /** Model id that answered. */
  model?: string;
  error?: string;
  /** Epoch milliseconds before which a retry will be refused again (from `Retry-After`). */
  retryAt?: number;
  /**
   * Automatic compaction: the messages before this one (and any earlier summary) were summarised when the chat grew
   * past the compaction point. From here on the model gets this summary instead of them; the screen still shows them.
   */
  summary?: ChatSummary;
}

export interface ChatSummary {
  text: string;
  /** Messages it stands for (before this one, back to the previous summary). */
  replaced: number;
  /** Context tokens the chat had when it was compacted. */
  fromTokens?: number;
  /** Tokens of the summary, as the server counted them. */
  tokens?: number;
  at: number;
}

export const SUMMARY_LIMIT = 400_000;

export interface Conversation {
  id: string;
  title: string;
  /** True once the person renamed it; auto-titling stops. */
  titleEdited?: boolean;
  pinned?: boolean;
  createdAt: number;
  updatedAt: number;
  /** The branch being shown. Other branches wait in `forks`. */
  messages: ChatMsg[];
  /** Instructions for this chat only. When set it replaces the default system prompt of the sampling settings. */
  systemPrompt?: string;
  /** Web tools (search, fetch) are offered to the model in this chat. Off unless turned on. */
  tools?: boolean;
  /** Media tools (images, 3D, sound, speech, video) are offered in this chat. Off unless turned on. */
  mediaTools?: boolean;
  /**
   * Incognito session of this chat (`inc_...`). An incognito chat lives in this tab's memory only: it is never written
   * to localStorage or IndexedDB, never shared with other tabs, and every request it makes carries the session, so
   * the server keeps no prompt or answer and deletes its media when the session ends.
   */
  incognito?: string;
  /**
   * Alternative continuations. Keyed by the id of the message they follow (`ROOT_FORK` for the very first message).
   * `tails[active]` is null: that branch is the one in `messages`.
   */
  forks?: Record<string, ChatFork>;
}

export interface ChatFork {
  active: number;
  tails: (ChatMsg[] | null)[];
}

export const ROOT_FORK = 'root';
export const SYSTEM_PROMPT_LIMIT = 32_000;

export interface ChatStoreData {
  version: number;
  conversations: Conversation[];
}

export const emptyStore = (): ChatStoreData => ({ version: CHAT_STORE_VERSION, conversations: [] });

let seq = 0;
export function newId(prefix: string): string {
  seq = (seq + 1) % 1_000_000;
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}${seq.toString(36)}${rand}`;
}

/** A short title from the first thing the person said. */
export function titleFrom(text: string, fallback = 'New chat'): string {
  const line = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#`>~]/g, '')
    // Emphasis marks go; a star or underscore inside a word or a sum (17*3, snake_case) stays.
    .replace(/(?<!\w)[*_]+|[*_]+(?!\w)/g, '')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return fallback;
  if (line.length <= 52) return line;
  const cut = line.slice(0, 52);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > 24 ? cut.slice(0, sp) : cut).replace(/[\s,.;:!?-]+$/, '')}…`;
}

export function newConversation(now: number = Date.now()): Conversation {
  return { id: newId('c'), title: 'New chat', createdAt: now, updatedAt: now, messages: [] };
}

// ---------------------------------------------------------------- immutable updates

export function upsertConversation(data: ChatStoreData, conv: Conversation): ChatStoreData {
  const i = data.conversations.findIndex((c) => c.id === conv.id);
  const conversations = i < 0 ? [conv, ...data.conversations] : data.conversations.map((c) => (c.id === conv.id ? conv : c));
  return { ...data, conversations };
}

export function updateConversation(data: ChatStoreData, id: string, fn: (c: Conversation) => Conversation): ChatStoreData {
  return { ...data, conversations: data.conversations.map((c) => (c.id === id ? fn(c) : c)) };
}

/** The store without its incognito chats: what may be saved, exported or shown among the saved chats. */
export function withoutIncognito(data: ChatStoreData): ChatStoreData {
  return { ...data, conversations: data.conversations.filter((c) => !c.incognito) };
}

export function removeConversation(data: ChatStoreData, id: string): ChatStoreData {
  return { ...data, conversations: data.conversations.filter((c) => c.id !== id) };
}

export function appendMessage(conv: Conversation, msg: ChatMsg, now: number = Date.now()): Conversation {
  const messages = [...conv.messages, msg];
  const firstUser = messages.find((m) => m.role === 'user');
  const title = conv.titleEdited || !firstUser ? conv.title : titleFrom(firstUser.content || firstUser.attachments?.[0]?.name || '');
  return { ...conv, messages, title, updatedAt: now };
}

/** Everything before the message with this id (used by edit and regenerate). */
export function truncateBefore(conv: Conversation, messageId: string, now: number = Date.now()): Conversation {
  const i = conv.messages.findIndex((m) => m.id === messageId);
  if (i < 0) return conv;
  return { ...conv, messages: conv.messages.slice(0, i), updatedAt: now };
}

export function deleteMessage(conv: Conversation, messageId: string, now: number = Date.now()): Conversation {
  const next: Conversation = { ...conv, messages: conv.messages.filter((m) => m.id !== messageId), updatedAt: now };
  // Branches that continued from the deleted message have nothing to hang from any more.
  if (conv.forks?.[messageId]) {
    const { [messageId]: _gone, ...rest } = conv.forks;
    if (Object.keys(rest).length) next.forks = rest;
    else delete next.forks;
  }
  return next;
}

// ---------------------------------------------------------------- branches

const forkKey = (conv: Conversation, index: number): string => (index <= 0 ? ROOT_FORK : (conv.messages[index - 1]?.id ?? ROOT_FORK));
const worthKeeping = (tail: readonly ChatMsg[]): boolean => tail.some((m) => m.role === 'user' || m.content.trim() !== '' || (m.toolCalls?.length ?? 0) > 0);

/**
 * Start a new branch at the message with this id: it and everything after it are set aside (still reachable with
 * `switchBranch`) and the conversation ends just before it. A tail that holds nothing but a failed answer is dropped.
 */
export function forkAt(conv: Conversation, messageId: string, now: number = Date.now()): Conversation {
  const i = conv.messages.findIndex((m) => m.id === messageId);
  if (i < 0) return conv;
  const tail = conv.messages.slice(i);
  const head = conv.messages.slice(0, i);
  if (!worthKeeping(tail)) return { ...conv, messages: head, updatedAt: now };
  const key = forkKey(conv, i);
  const old = conv.forks?.[key] ?? { active: 0, tails: [null] };
  const tails = old.tails.map((t, n) => (n === old.active ? tail : t));
  tails.push(null);
  return { ...conv, messages: head, forks: { ...conv.forks, [key]: { active: tails.length - 1, tails } }, updatedAt: now };
}

/** Show branch `index` of the fork after `key` (a message id or `ROOT_FORK`). */
export function switchBranch(conv: Conversation, key: string, index: number, now: number = Date.now()): Conversation {
  const fork = conv.forks?.[key];
  if (!fork || index === fork.active || index < 0 || index >= fork.tails.length) return conv;
  const at = key === ROOT_FORK ? 0 : conv.messages.findIndex((m) => m.id === key) + 1;
  if (key !== ROOT_FORK && at === 0) return conv;
  const incoming = fork.tails[index] ?? [];
  const tails = fork.tails.map((t, n) => (n === fork.active ? conv.messages.slice(at) : n === index ? null : t));
  const messages = [...conv.messages.slice(0, at), ...incoming];
  // An automatic title follows the first question of the branch on screen.
  const firstUser = messages.find((m) => m.role === 'user');
  const title = conv.titleEdited || !firstUser ? conv.title : titleFrom(firstUser.content || firstUser.attachments?.[0]?.name || '');
  return { ...conv, messages, title, forks: { ...conv.forks, [key]: { active: index, tails } }, updatedAt: now };
}

export interface BranchInfo {
  key: string;
  /** 0-based index of the branch on screen. */
  index: number;
  count: number;
}

/** The fork this message is the first message of, when there is more than one branch there. */
export function branchInfo(conv: Pick<Conversation, 'messages' | 'forks'>, messageId: string): BranchInfo | null {
  if (!conv.forks) return null;
  const i = conv.messages.findIndex((m) => m.id === messageId);
  if (i < 0) return null;
  const key = i === 0 ? ROOT_FORK : (conv.messages[i - 1]?.id ?? ROOT_FORK);
  const fork = conv.forks[key];
  return fork && fork.tails.length > 1 ? { key, index: fork.active, count: fork.tails.length } : null;
}

/**
 * Tidy up after a run: a branch that ended up empty (the new answer was stopped before it said anything, or failed
 * to start) is removed and the branch before it comes back, so nothing is stranded behind an invisible fork.
 */
export function settleForks(conv: Conversation): Conversation {
  if (!conv.forks) return conv;
  let out = conv;
  for (const [key, fork] of Object.entries(conv.forks)) {
    const at = key === ROOT_FORK ? 0 : out.messages.findIndex((m) => m.id === key) + 1;
    if (key !== ROOT_FORK && at === 0) continue; // the fork is on a branch that is not shown
    if (out.messages.length > at) continue;
    const tails = fork.tails.filter((_, n) => n !== fork.active);
    const back = Math.max(0, fork.active - 1);
    const restored = tails[back] ?? [];
    const forks = { ...out.forks };
    if (tails.length <= 1) delete forks[key];
    else forks[key] = { active: back, tails: tails.map((t, n) => (n === back ? null : t)) };
    out = { ...out, messages: [...out.messages.slice(0, at), ...restored] };
    if (Object.keys(forks).length) out.forks = forks;
    else delete out.forks;
  }
  return out;
}

/** A new conversation holding the branch on screen up to and including this message. */
export function branchConversation(conv: Conversation, messageId: string, now: number = Date.now()): Conversation | null {
  const i = conv.messages.findIndex((m) => m.id === messageId);
  if (i < 0) return null;
  const copy: Conversation = {
    id: newId('c'), title: `${conv.title.replace(/ \(branch\)$/, '')} (branch)`.slice(0, 200), titleEdited: true, createdAt: now, updatedAt: now,
    messages: conv.messages.slice(0, i + 1).map((m) => ({ ...m, id: newId('m') })),
  };
  if (conv.systemPrompt) copy.systemPrompt = conv.systemPrompt;
  if (conv.tools) copy.tools = true;
  if (conv.mediaTools) copy.mediaTools = true;
  // A branch of an incognito chat stays in the same incognito session.
  if (conv.incognito) copy.incognito = conv.incognito;
  return copy;
}

/** Every message of a conversation, the branches that are not on screen included. */
export function allMessages(conv: Conversation): ChatMsg[] {
  const out = [...conv.messages];
  for (const fork of Object.values(conv.forks ?? {})) for (const tail of fork.tails) if (tail) out.push(...tail);
  return out;
}

// ---------------------------------------------------------------- list helpers

export interface ConversationGroup {
  id: 'pinned' | 'today' | 'week' | 'earlier';
  label: string;
  items: Conversation[];
}

function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Pinned first, then today, the last 7 days, and everything older. Newest first inside each group. */
export function groupConversations(list: readonly Conversation[], now: number = Date.now()): ConversationGroup[] {
  const sorted = [...list].sort((a, b) => b.updatedAt - a.updatedAt);
  const today = startOfDay(now);
  const week = today - 6 * 86_400_000;
  const groups: ConversationGroup[] = [
    { id: 'pinned', label: 'Pinned', items: [] },
    { id: 'today', label: 'Today', items: [] },
    { id: 'week', label: 'Last 7 days', items: [] },
    { id: 'earlier', label: 'Earlier', items: [] },
  ];
  for (const c of sorted) {
    const g = c.pinned ? groups[0] : c.updatedAt >= today ? groups[1] : c.updatedAt >= week ? groups[2] : groups[3];
    g?.items.push(c);
  }
  return groups.filter((g) => g.items.length > 0);
}

/** Case-insensitive search over titles and message text (every branch). Every word must appear somewhere. */
export function searchConversations(list: readonly Conversation[], query: string): Conversation[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...list];
  const words = q.split(/\s+/);
  return list.filter((c) => {
    const hay = `${c.title}\n${allMessages(c).map((m) => m.content).join('\n')}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

export interface SearchSnippet {
  before: string;
  match: string;
  after: string;
}

/** Where the first search word appears in the messages of a conversation, with a little text around it. */
export function searchSnippet(conv: Conversation, query: string, radius = 36): SearchSnippet | null {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  for (const m of allMessages(conv)) {
    const text = m.content.replace(/\s+/g, ' ');
    const low = text.toLowerCase();
    for (const w of words) {
      const at = low.indexOf(w);
      if (at < 0) continue;
      const from = Math.max(0, at - radius);
      return { before: `${from > 0 ? '…' : ''}${text.slice(from, at)}`, match: text.slice(at, at + w.length), after: text.slice(at + w.length, at + w.length + radius * 2) };
    }
  }
  return null;
}

/** A one-line preview of the last message. */
export function previewOf(conv: Conversation): string {
  const last = conv.messages[conv.messages.length - 1];
  if (!last) return 'No messages yet';
  const text = last.content.replace(/```[\s\S]*?```/g, ' code ').replace(/[#*_`>|]/g, '').replace(/\s+/g, ' ').trim();
  if (text) return text.slice(0, 90);
  if (last.attachments?.length) return last.attachments.map((a) => a.name).join(', ');
  return last.error ? 'No answer' : '…';
}

// ---------------------------------------------------------------- storage

const payloadSize = (a: ChatAttachment): number => (a.dataUrl?.length ?? 0) + (a.text?.length ?? 0);

export interface CompactResult {
  data: ChatStoreData;
  /** Attachments whose payload was left out. */
  dropped: number;
}

/**
 * Copy of the store that fits the browser: attachment payloads are kept newest-first until `budget` characters
 * are used, the rest are marked `dropped` (name and size stay so the transcript can say what was there).
 */
export function compactForStorage(data: ChatStoreData, budget: number = ATTACHMENT_BUDGET, itemBudget: number = ATTACHMENT_ITEM_BUDGET): CompactResult {
  // Incognito chats are never stored.
  if (data.conversations.some((c) => c.incognito)) data = withoutIncognito(data);
  let left = budget;
  let dropped = 0;
  const order = [...data.conversations].sort((a, b) => b.updatedAt - a.updatedAt).map((c) => c.id);
  const out = new Map<string, Conversation>();
  for (const id of order) {
    const conv = data.conversations.find((c) => c.id === id);
    if (!conv) continue;
    // Walk messages newest first so the latest attachments win the budget.
    const messages = [...conv.messages];
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (!m?.attachments?.length) continue;
      const attachments = m.attachments.map((a): ChatAttachment => {
        const size = payloadSize(a);
        if (size === 0) return a;
        if (size <= itemBudget && size <= left) {
          left -= size;
          return a;
        }
        dropped++;
        const { dataUrl: _d, text: _t, ...rest } = a;
        return { ...rest, dropped: true };
      });
      messages[i] = { ...m, attachments };
    }
    out.set(id, { ...conv, messages });
  }
  return { data: { version: CHAT_STORE_VERSION, conversations: data.conversations.map((c) => out.get(c.id) ?? c) }, dropped };
}

// ---------------------------------------------------------------- validation (import and load)

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number): string | null => (typeof v === 'string' ? v.slice(0, max) : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function parseAttachment(v: unknown): ChatAttachment | null {
  if (!isObj(v)) return null;
  const kind = v['kind'];
  const name = str(v['name'], 240);
  if ((kind !== 'image' && kind !== 'text') || !name) return null;
  const a: ChatAttachment = { id: str(v['id'], 80) ?? newId('a'), kind, name, size: Math.max(0, num(v['size']) ?? 0) };
  const mime = str(v['mime'], 120);
  if (mime) a.mime = mime;
  const dataUrl = str(v['dataUrl'], 30_000_000);
  // Only inline images: a data URL of an image type. Anything else (http:, javascript:, …) is refused.
  if (kind === 'image' && dataUrl && /^data:image\/(png|jpe?g|gif|webp|avif|bmp);base64,[A-Za-z0-9+/=]+$/.test(dataUrl)) a.dataUrl = dataUrl;
  const text = str(v['text'], TEXT_FILE_LIMIT * 2);
  if (kind === 'text' && text !== null) a.text = text;
  if (v['dropped'] === true || (a.dataUrl === undefined && a.text === undefined)) a.dropped = true;
  return a;
}

function parseStats(v: unknown): ChatStats | undefined {
  if (!isObj(v)) return undefined;
  const s: ChatStats = { tokens: Math.max(0, num(v['tokens']) ?? 0), tokPerSec: num(v['tokPerSec']), ttftMs: num(v['ttftMs']), thinkingMs: num(v['thinkingMs']) };
  if (v['estimated'] === true) s.estimated = true;
  const p = num(v['promptTokens']);
  if (p !== null) s.promptTokens = p;
  const c = num(v['cachedTokens']);
  if (c !== null) s.cachedTokens = c;
  const ctx = num(v['contextTokens']);
  if (ctx !== null && ctx >= 0) s.contextTokens = ctx;
  const q = num(v['queuedMs']);
  if (q !== null) s.queuedMs = q;
  if (v['stopped'] === true) s.stopped = true;
  const f = str(v['finish'], 40);
  if (f) s.finish = f;
  return s;
}

function parseMessage(v: unknown): ChatMsg | null {
  if (!isObj(v)) return null;
  const role = v['role'];
  const content = str(v['content'], 2_000_000);
  if ((role !== 'user' && role !== 'assistant') || content === null) return null;
  const m: ChatMsg = { id: str(v['id'], 80) ?? newId('m'), role, content, createdAt: num(v['createdAt']) ?? Date.now() };
  if (Array.isArray(v['attachments'])) {
    const list = v['attachments'].map(parseAttachment).filter((a): a is ChatAttachment => a !== null).slice(0, 24);
    if (list.length) m.attachments = list;
  }
  const reasoning = str(v['reasoning'], 2_000_000);
  if (reasoning) m.reasoning = reasoning;
  if (Array.isArray(v['toolCalls'])) {
    const calls: ChatToolCallRecord[] = [];
    for (const t of v['toolCalls'].slice(0, 64)) {
      if (!isObj(t)) continue;
      const name = str(t['name'], 200);
      if (!name) continue;
      const call: ChatToolCallRecord = { id: str(t['id'], 120) ?? newId('call'), name, arguments: str(t['arguments'], 200_000) ?? '' };
      const at = num(t['at']);
      if (at !== null && at >= 0) call.at = Math.floor(at);
      const round = num(t['round']);
      if (round !== null && round >= 0) call.round = Math.floor(round);
      const result = str(t['result'], 200_000);
      if (result !== null) call.result = result;
      const failure = str(t['error'], 4000);
      if (failure) call.error = failure;
      const took = num(t['ms']);
      if (took !== null && took >= 0) call.ms = took;
      const media = mediaResultOf(t['media']);
      if (media) call.media = media;
      if (TOOL_FIXES.includes(t['fix'] as ChatToolFix)) call.fix = t['fix'] as ChatToolFix;
      calls.push(call);
    }
    if (calls.length) m.toolCalls = calls;
  }
  if (Array.isArray(v['rounds'])) {
    const rounds = v['rounds'].map(num).filter((n): n is number => n !== null && n >= 0).slice(0, 32).map(Math.floor);
    if (rounds.length) m.rounds = rounds;
  }
  const stats = parseStats(v['stats']);
  if (stats) m.stats = stats;
  const model = str(v['model'], 200);
  if (model) m.model = model;
  const error = str(v['error'], 2000);
  if (error) m.error = error;
  const retryAt = num(v['retryAt']);
  if (error && retryAt !== null) m.retryAt = retryAt;
  const sum = v['summary'];
  if (isObj(sum)) {
    const text = str(sum['text'], SUMMARY_LIMIT);
    if (text && text.trim()) {
      const summary: ChatSummary = { text, replaced: Math.max(0, Math.floor(num(sum['replaced']) ?? 0)), at: num(sum['at']) ?? m.createdAt };
      const from = num(sum['fromTokens']);
      if (from !== null && from >= 0) summary.fromTokens = Math.floor(from);
      const tokens = num(sum['tokens']);
      if (tokens !== null && tokens >= 0) summary.tokens = Math.floor(tokens);
      m.summary = summary;
    }
  }
  return m;
}

function parseConversation(v: unknown): Conversation | null {
  if (!isObj(v) || !Array.isArray(v['messages'])) return null;
  const messages = v['messages'].map(parseMessage).filter((m): m is ChatMsg => m !== null);
  const now = Date.now();
  const createdAt = num(v['createdAt']) ?? messages[0]?.createdAt ?? now;
  const firstUser = messages.find((m) => m.role === 'user');
  const c: Conversation = {
    id: str(v['id'], 80) ?? newId('c'),
    title: (str(v['title'], 200) ?? '').trim() || titleFrom(firstUser?.content ?? ''),
    createdAt,
    updatedAt: num(v['updatedAt']) ?? messages[messages.length - 1]?.createdAt ?? createdAt,
    messages,
  };
  if (v['titleEdited'] === true) c.titleEdited = true;
  if (v['pinned'] === true) c.pinned = true;
  const system = str(v['systemPrompt'], SYSTEM_PROMPT_LIMIT);
  if (system && system.trim()) c.systemPrompt = system;
  if (v['tools'] === true) c.tools = true;
  if (v['mediaTools'] === true) c.mediaTools = true;
  if (isObj(v['forks'])) {
    const forks: Record<string, ChatFork> = {};
    for (const [key, raw] of Object.entries(v['forks']).slice(0, 400)) {
      if (!isObj(raw) || !Array.isArray(raw['tails'])) continue;
      const tails = raw['tails'].slice(0, 64).map((t) => (Array.isArray(t) ? t.map(parseMessage).filter((m): m is ChatMsg => m !== null) : null));
      // Exactly one slot is the branch on screen.
      let active = num(raw['active']) ?? tails.indexOf(null);
      if (active < 0 || active >= tails.length || tails[active] !== null) active = tails.indexOf(null);
      if (active < 0 || tails.length < 2) continue;
      forks[key.slice(0, 80)] = { active, tails: tails.map((t, n) => (n === active ? null : (t ?? []))) };
    }
    if (Object.keys(forks).length) c.forks = forks;
  }
  return c;
}

/** Read stored or imported JSON. Throws a readable Error when it is not a chat export. Unknown fields are ignored. */
export function parseStore(json: unknown): ChatStoreData {
  let v = json;
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v) as unknown;
    } catch {
      throw new Error('That file is not valid JSON.');
    }
  }
  // Accept a whole export, a bare list of conversations, or one conversation.
  let list: unknown;
  if (Array.isArray(v)) list = v;
  else if (isObj(v) && Array.isArray(v['conversations'])) list = v['conversations'];
  else if (isObj(v) && Array.isArray(v['messages'])) list = [v];
  else throw new Error('That file does not look like a Moon-Pie chat export.');
  const conversations = (list as unknown[]).map(parseConversation).filter((c): c is Conversation => c !== null);
  if ((list as unknown[]).length > 0 && conversations.length === 0) throw new Error('No conversations could be read from that file.');
  return { version: CHAT_STORE_VERSION, conversations };
}

export interface MergeResult {
  data: ChatStoreData;
  added: number;
  skipped: number;
}

/** Add imported conversations. One with the same id and the same or older `updatedAt` is skipped; a newer one replaces. */
export function mergeImport(current: ChatStoreData, incoming: ChatStoreData): MergeResult {
  const byId = new Map(current.conversations.map((c) => [c.id, c]));
  let added = 0;
  let skipped = 0;
  for (const c of incoming.conversations) {
    const have = byId.get(c.id);
    if (have && have.updatedAt >= c.updatedAt) {
      skipped++;
      continue;
    }
    byId.set(c.id, c);
    added++;
  }
  return { data: { version: CHAT_STORE_VERSION, conversations: [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt) }, added, skipped };
}

// ---------------------------------------------------------------- export

const pad = (n: number): string => String(n).padStart(2, '0');

/** `moonpie-chat-YYYY-MM-DD-HH-MM.md` (local time). */
export function exportFileName(ext: 'md' | 'json', at: Date = new Date()): string {
  const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}-${pad(at.getHours())}-${pad(at.getMinutes())}`;
  return ext === 'md' ? `moonpie-chat-${stamp}.md` : `moonpie-chats-${stamp}.json`;
}

/** A fence longer than any run of backticks inside the text. */
export function fenceFor(text: string): string {
  let longest = 2;
  for (const m of text.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return '`'.repeat(longest + 1);
}

export function conversationToMarkdown(conv: Conversation, opts: { modelLabel?: (id: string) => string; includeThinking?: boolean } = {}): string {
  const out: string[] = [`# ${conv.title}`, '', `_Moon-Pie chat, ${new Date(conv.createdAt).toISOString().slice(0, 16).replace('T', ' ')} UTC_`, ''];
  if (conv.systemPrompt?.trim()) out.push('## Instructions', '', conv.systemPrompt.trim(), '');
  for (const m of conv.messages) {
    if (m.role === 'user') {
      out.push('## You', '');
      if (m.content.trim()) out.push(m.content.trim(), '');
      for (const a of m.attachments ?? []) {
        if (a.kind === 'image') out.push(`_Image: ${a.name}_`, '');
        else if (a.text !== undefined) {
          const f = fenceFor(a.text);
          out.push(`File: ${a.name}`, f, a.text.replace(/\n$/, ''), f, '');
        } else out.push(`_File: ${a.name} (content not kept)_`, '');
      }
    } else {
      const label = m.model ? (opts.modelLabel?.(m.model) ?? m.model) : '';
      out.push(label ? `## Moon-Pie (${label})` : '## Moon-Pie', '');
      if (opts.includeThinking && m.reasoning?.trim()) {
        out.push('<details><summary>Thinking</summary>', '', m.reasoning.trim(), '', '</details>', '');
      }
      for (const t of m.toolCalls ?? []) {
        out.push(`> Tool call: \`${t.name}\` ${t.arguments ? `\`${t.arguments.replace(/`/g, "'")}\`` : ''}`.trimEnd());
        if (t.error) out.push(`> Failed: ${t.error.replace(/\s+/g, ' ').slice(0, 300)}`);
        out.push('');
      }
      if (m.content.trim()) out.push(m.content.trim(), '');
      if (m.error) out.push(`> Error: ${m.error}`, '');
      if (m.stats) out.push(`_${statsLine(m.stats, m.toolCalls?.length ?? 0).join(' · ')}_`, '');
    }
  }
  return `${out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

/** Everything as JSON. Attachment payloads are included (the file is the backup). */
export function storeToJson(data: ChatStoreData, at: Date = new Date()): string {
  return JSON.stringify({ app: 'moon-pie', kind: 'chat-export', version: CHAT_STORE_VERSION, exported_at: at.toISOString(), conversations: data.conversations }, null, 2);
}

/**
 * The parts of the per-answer footer: `38 in (34 cached) · 125 out · 93.7 tok/s · first token 0.4 s · waited 3 s`.
 * Without the server's usage (a stopped answer) it is `~120 tokens · … · stopped`.
 */
export function statsLine(s: ChatStats, toolCalls = 0): string[] {
  const n = (v: number): string => v.toLocaleString('en-US');
  const parts: string[] = [];
  if (s.promptTokens !== undefined) {
    parts.push(`${n(s.promptTokens)} in${s.cachedTokens ? ` (${n(s.cachedTokens)} cached)` : ''}`);
    parts.push(`${s.estimated ? '~' : ''}${n(s.tokens)} out`);
  } else parts.push(`${s.estimated ? '~' : ''}${n(s.tokens)} ${s.tokens === 1 ? 'token' : 'tokens'}`);
  if (s.tokPerSec !== null && s.tokPerSec > 0) parts.push(`${s.tokPerSec >= 100 ? Math.round(s.tokPerSec) : s.tokPerSec.toFixed(1)} tok/s`);
  if (s.stopped) parts.push('stopped');
  else if (s.finish === 'length') parts.push('hit the token limit');
  if (s.ttftMs !== null) parts.push(`first token ${(s.ttftMs / 1000).toFixed(s.ttftMs < 10_000 ? 1 : 0)} s`);
  if (s.queuedMs !== undefined && s.queuedMs >= 500) parts.push(`waited ${(s.queuedMs / 1000).toFixed(s.queuedMs < 10_000 ? 1 : 0)} s`);
  if (toolCalls > 0) parts.push(`${toolCalls} tool ${toolCalls === 1 ? 'call' : 'calls'}`);
  return parts;
}
