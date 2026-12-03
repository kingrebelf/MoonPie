/**
 * Versions of a session's conversation: edit a sent message, regenerate an answer, switch between the versions,
 * delete an exchange (docs/DESKTOP.md, "Edit, regenerate and versions"). The same idea as the web chat's branches
 * (apps/web/src/pages/chat/lib/model.ts `forkAt` / `switchBranch`), applied to a harness session: the stored
 * transcript (model messages) and the replay log (harness events) are cut at the same user message, and the part
 * after the cut is kept aside as another version.
 *
 * A fork is keyed by the id of the stored message the versions follow (`ROOT_VERSION` before the first message).
 * `tails[active]` is null: that version is the one in the session. Everything here is pure; reading and writing the
 * files happens in main/branches.ts.
 */
export const ROOT_VERSION = 'root';
/** At most this many versions are kept after one message; the oldest set-aside version goes first. */
export const MAX_VERSIONS = 20;

/** The parts of a stored model message this module looks at. */
export interface MessageLike {
  role: string;
  content?: unknown;
  meta?: Record<string, unknown> | undefined;
}

/** The parts of a harness event this module looks at. */
export interface EventLike {
  type: string;
  agentId?: string;
  rootAgentId?: string;
  messageId?: string;
}

export interface VersionTail<M = unknown, E = unknown> {
  messages: M[];
  events: E[];
}

export interface VersionFork<M = unknown, E = unknown> {
  active: number;
  tails: (VersionTail<M, E> | null)[];
}

export interface VersionsData<M = unknown, E = unknown> {
  v: 1;
  forks: Record<string, VersionFork<M, E>>;
}

export const emptyVersions = <M, E>(): VersionsData<M, E> => ({ v: 1, forks: {} });

/** What the renderer needs to draw the version switchers and the message toolbars. */
export interface SessionVersions {
  /** Edit, regenerate, versions and delete work in this session (a local, ordinary, idle-able session). */
  enabled: boolean;
  /** Why they do not, in plain words, when `enabled` is false. */
  reason: string | null;
  /** First message id of a version on screen -> its fork. Only forks with more than one version are listed. */
  branches: Record<string, { key: string; index: number; count: number }>;
  /** Ids of the transcript messages still held in the stored conversation (not summarised away by compaction). */
  messageIds: string[];
}

/* --------------------------------------------------------------- messages */

export function idOf(m: MessageLike | undefined): string | null {
  const id = m?.meta?.id;
  return typeof id === 'string' && id ? id : null;
}

/** A user message the person typed (a steering message too), not a compaction summary or another synthetic one. */
export function isTypedUser(m: MessageLike): boolean {
  if (m.role !== 'user') return false;
  const syn = m.meta?.synthetic;
  return !syn || syn === 'steer';
}

export function indexOfMessage(messages: readonly MessageLike[], id: string): number {
  return messages.findIndex((m) => idOf(m) === id);
}

/** The key of the fork that starts at message `index`. */
export function keyAt(messages: readonly MessageLike[], index: number): string {
  if (index <= 0) return ROOT_VERSION;
  return idOf(messages[index - 1]) ?? `#${index}`;
}

/** Where the versions of fork `key` start in `messages`; -1 when that fork is not on the version on screen. */
export function startOf(messages: readonly MessageLike[], key: string): number {
  if (key === ROOT_VERSION) return 0;
  if (key.startsWith('#')) {
    const n = Number(key.slice(1));
    return Number.isInteger(n) && n > 0 && n <= messages.length && !idOf(messages[n - 1]) ? n : -1;
  }
  const i = indexOfMessage(messages, key);
  return i < 0 ? -1 : i + 1;
}

/**
 * The user message a regenerate starts again from: the last typed, non-steering user message at or before `index`.
 * -1 when there is none (the conversation before it was summarised away).
 */
export function turnStart(messages: readonly MessageLike[], index: number): number {
  for (let i = Math.min(index, messages.length - 1); i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === 'user' && !m.meta?.synthetic) return i;
    if (m.role === 'user' && m.meta?.synthetic === 'summary') return -1;
  }
  return -1;
}

/** One exchange: from the turn's user message up to (not including) the next typed, non-steering user message. */
export function exchangeRange(messages: readonly MessageLike[], index: number): [number, number] | null {
  const start = turnStart(messages, index);
  if (start < 0) return null;
  let end = start + 1;
  while (end < messages.length && !(messages[end]!.role === 'user' && !messages[end]!.meta?.synthetic)) end++;
  return [start, end];
}

/** Text and images of a stored user message, to send it again. */
export function inputOf(m: MessageLike): { text: string; images: { mimeType: string; data: string }[] } {
  if (typeof m.content === 'string') return { text: m.content, images: [] };
  const parts = Array.isArray(m.content) ? (m.content as { type?: string; text?: string; image_url?: { url?: string } }[]) : [];
  const text = parts
    .filter((p) => p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n');
  const images: { mimeType: string; data: string }[] = [];
  for (const p of parts) {
    const url = p.type === 'image_url' ? p.image_url?.url : undefined;
    const match = typeof url === 'string' ? /^data:([\w.+/-]+);base64,(.*)$/s.exec(url) : null;
    if (match) images.push({ mimeType: match[1]!, data: match[2]! });
  }
  return { text, images };
}

/* ----------------------------------------------------------------- events */

/**
 * Index of the event that begins message `id` in the replay log (its `user_message`, or the first event of an
 * assistant message), counting only the root agent's events. -1 when the log does not hold it.
 */
export function eventIndexOf(events: readonly EventLike[], id: string): number {
  return events.findIndex((e) => e.messageId === id && (e.agentId === undefined || e.agentId === e.rootAgentId) && (e.type === 'user_message' || e.type === 'message_done' || e.type === 'text_delta' || e.type === 'thinking_delta'));
}

/* --------------------------------------------------------------- versions */

/** A set-aside tail worth keeping: it holds something the person said or the model answered. */
export function worthKeeping(tail: VersionTail<MessageLike>): boolean {
  return tail.messages.some((m) => isTypedUser(m) || m.role === 'assistant');
}

/**
 * Set the current tail of fork `key` aside as a version and make room for a new one (the web chat's `forkAt`).
 * The new version is the active one; it is filled by whatever the session does next.
 */
export function setAside<M extends MessageLike, E>(data: VersionsData<M, E>, key: string, tail: VersionTail<M, E>): VersionsData<M, E> {
  if (!worthKeeping(tail)) return data;
  const old = data.forks[key] ?? { active: 0, tails: [null] };
  let tails: (VersionTail<M, E> | null)[] = old.tails.map((t, n) => (n === old.active ? tail : t));
  tails.push(null);
  // Too many versions: drop the oldest one (never the new one).
  while (tails.length > MAX_VERSIONS) tails = tails.slice(1);
  return { ...data, forks: { ...data.forks, [key]: { active: tails.length - 1, tails } } };
}

/** Swap version `index` of fork `key` in for the current tail (the web chat's `switchBranch`). */
export function swapIn<M, E>(data: VersionsData<M, E>, key: string, index: number, current: VersionTail<M, E>): { data: VersionsData<M, E>; incoming: VersionTail<M, E> } | null {
  const fork = data.forks[key];
  if (!fork || index === fork.active || index < 0 || index >= fork.tails.length) return null;
  const incoming = fork.tails[index] ?? { messages: [], events: [] };
  const tails = fork.tails.map((t, n) => (n === fork.active ? current : n === index ? null : t));
  return { data: { ...data, forks: { ...data.forks, [key]: { active: index, tails } } }, incoming };
}

/**
 * The new version of fork `key` stayed empty (the run could not start): remove it and bring the version before it
 * back, so nothing is stranded behind a switcher that cannot be shown (the web chat's `settleForks`).
 */
export function dropEmptyActive<M, E>(data: VersionsData<M, E>, key: string): { data: VersionsData<M, E>; incoming: VersionTail<M, E> } | null {
  const fork = data.forks[key];
  if (!fork) return null;
  const tails = fork.tails.filter((_, n) => n !== fork.active);
  const back = Math.max(0, Math.min(fork.active - 1, tails.length - 1));
  const incoming = tails[back];
  if (!incoming) return null;
  const forks = { ...data.forks };
  if (tails.length <= 1) delete forks[key];
  else forks[key] = { active: back, tails: tails.map((t, n) => (n === back ? null : t)) };
  return { data: { ...data, forks }, incoming };
}

/** Forks whose key no longer exists anywhere (the message they followed was deleted) are dropped. */
export function dropForks<M, E>(data: VersionsData<M, E>, removedIds: ReadonlySet<string>): VersionsData<M, E> {
  const forks = Object.fromEntries(Object.entries(data.forks).filter(([key]) => !removedIds.has(key)));
  return Object.keys(forks).length === Object.keys(data.forks).length ? data : { ...data, forks };
}

/** The switchers to draw: first message id of each fork on screen with more than one version. */
export function branchesOnScreen(data: VersionsData, messages: readonly MessageLike[]): SessionVersions['branches'] {
  const out: SessionVersions['branches'] = {};
  for (const [key, fork] of Object.entries(data.forks)) {
    if (fork.tails.length < 2) continue;
    const at = startOf(messages, key);
    const first = at >= 0 ? idOf(messages[at]) : null;
    if (first) out[first] = { key, index: fork.active, count: fork.tails.length };
  }
  return out;
}

/** Parse a versions file, dropping anything malformed. */
export function parseVersions<M, E>(raw: unknown): VersionsData<M, E> {
  const out = emptyVersions<M, E>();
  const forks = (raw as { forks?: unknown } | null)?.forks;
  if (!forks || typeof forks !== 'object') return out;
  for (const [key, f] of Object.entries(forks as Record<string, unknown>)) {
    const fork = f as { active?: unknown; tails?: unknown };
    if (!Array.isArray(fork.tails) || typeof fork.active !== 'number' || fork.active < 0 || fork.active >= fork.tails.length) continue;
    if (fork.tails[fork.active] !== null) continue;
    const tails = fork.tails.map((t) => (t && typeof t === 'object' && Array.isArray((t as VersionTail).messages) && Array.isArray((t as VersionTail).events) ? (t as VersionTail<M, E>) : null));
    if (tails.some((t, n) => t === null && n !== fork.active)) continue;
    out.forks[key] = { active: fork.active, tails };
  }
  return out;
}
