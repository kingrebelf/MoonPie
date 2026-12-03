import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import type { TodoItem, TranscriptMessage, Usage } from '../types.js';
import { emptyUsage } from '../types.js';
import { newId } from '../util/ids.js';
import { checkpointDirFor } from '../checkpoints/store.js';

export interface SessionMeta {
  id: string;
  title: string;
  /** True once the title came from the model or the user rather than the first prompt. */
  titleFinal?: boolean;
  cwd: string;
  envId: string;
  model: string;
  createdAt: number;
  updatedAt: number;
  usage: Usage;
  /** Session this one was forked from. */
  parentId?: string;
  messageCount: number;
}

export type SessionRecord =
  | { type: 'meta'; v: 1; meta: SessionMeta }
  | { type: 'message'; ts: number; message: TranscriptMessage }
  /** Context was compacted: `messages` replaces the whole transcript so far. */
  | { type: 'compaction'; ts: number; messages: TranscriptMessage[] }
  | { type: 'meta_update'; ts: number; patch: Partial<SessionMeta> }
  | { type: 'todos'; ts: number; todos: TodoItem[] };

export interface LoadedSession {
  meta: SessionMeta;
  /** Transcript as the model should see it on resume (after compactions). */
  messages: TranscriptMessage[];
  todos: TodoItem[];
  /** Lines that could not be parsed (e.g. a write cut short by a crash). */
  corruptLines: number;
}

export interface SessionStoreOptions {
  /** fsync after every append. Slower; survives power loss, not just process crashes. Default false. */
  fsync?: boolean;
}

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

/**
 * Append-only writer for one session file. With an empty `filePath` it writes nothing: an incognito session
 * (`SessionStore.ephemeral`) keeps its meta in memory and leaves no file.
 */
export class SessionHandle {
  private queue: Promise<void> = Promise.resolve();
  private needsNewline: boolean;
  private lastError: unknown = null;
  constructor(
    readonly meta: SessionMeta,
    readonly filePath: string,
    private readonly fsync: boolean,
    needsNewline = false,
  ) {
    this.needsNewline = needsNewline;
  }

  get id(): string {
    return this.meta.id;
  }

  /** True for a handle that writes nothing (an incognito session). */
  get ephemeral(): boolean {
    return this.filePath === '';
  }

  private append(record: SessionRecord): Promise<void> {
    const file = this.filePath;
    if (file === '') return Promise.resolve();
    const run = this.queue.then(async () => {
      // One write per record keeps appends atomic enough that a crash loses at most the last line.
      const line = `${this.needsNewline ? '\n' : ''}${JSON.stringify(record)}\n`;
      this.needsNewline = false;
      await fs.appendFile(file, line, { encoding: 'utf8', flush: this.fsync });
    });
    this.queue = run.catch((err) => {
      this.lastError = err;
    });
    return run;
  }

  appendMessage(message: TranscriptMessage): Promise<void> {
    this.meta.messageCount++;
    this.meta.updatedAt = Date.now();
    return this.append({ type: 'message', ts: Date.now(), message });
  }

  appendCompaction(messages: TranscriptMessage[]): Promise<void> {
    this.meta.messageCount = messages.length;
    return this.append({ type: 'compaction', ts: Date.now(), messages });
  }

  setTodos(todos: TodoItem[]): Promise<void> {
    return this.append({ type: 'todos', ts: Date.now(), todos });
  }

  updateMeta(patch: Partial<Omit<SessionMeta, 'id'>>): Promise<void> {
    Object.assign(this.meta, patch, { updatedAt: Date.now() });
    return this.append({ type: 'meta_update', ts: Date.now(), patch: { ...patch, updatedAt: this.meta.updatedAt } });
  }

  /** Wait for queued writes. Rejects if any write failed since the last flush. */
  async flush(): Promise<void> {
    await this.queue;
    if (this.lastError) {
      const err = this.lastError;
      this.lastError = null;
      throw err;
    }
  }
}

/** JSONL session persistence: one file per session under `dir`. */
export class SessionStore {
  constructor(
    readonly dir: string,
    private readonly options: SessionStoreOptions = {},
  ) {}

  private file(id: string): string {
    if (!ID_RE.test(id)) throw new Error(`Invalid session id "${id}"`);
    return nodePath.join(this.dir, `${id}.jsonl`);
  }

  /**
   * A session that is never written anywhere (incognito): the handle keeps its meta in memory, every append is a
   * no-op, and nothing of it exists on disk. It cannot be resumed, forked or listed.
   */
  static ephemeral(init: { cwd: string; envId: string; model: string; title?: string; id?: string }): SessionHandle {
    const now = Date.now();
    const meta: SessionMeta = {
      id: init.id ?? newId('ses'),
      title: init.title ?? 'Incognito session',
      titleFinal: true,
      cwd: init.cwd,
      envId: init.envId,
      model: init.model,
      createdAt: now,
      updatedAt: now,
      usage: emptyUsage(),
      messageCount: 0,
    };
    return new SessionHandle(meta, '', false);
  }

  async create(init: { cwd: string; envId: string; model: string; title?: string; id?: string; parentId?: string }): Promise<SessionHandle> {
    await fs.mkdir(this.dir, { recursive: true });
    const now = Date.now();
    const meta: SessionMeta = {
      id: init.id ?? newId('ses'),
      title: init.title ?? 'New session',
      cwd: init.cwd,
      envId: init.envId,
      model: init.model,
      createdAt: now,
      updatedAt: now,
      usage: emptyUsage(),
      messageCount: 0,
      ...(init.parentId ? { parentId: init.parentId } : {}),
    };
    const path = this.file(meta.id);
    await fs.writeFile(path, JSON.stringify({ type: 'meta', v: 1, meta } satisfies SessionRecord) + '\n', { flag: 'wx' });
    return new SessionHandle(meta, path, !!this.options.fsync);
  }

  async exists(id: string): Promise<boolean> {
    try {
      await fs.access(this.file(id));
      return true;
    } catch {
      return false;
    }
  }

  /** Read a session without opening it for writing. */
  async load(id: string): Promise<LoadedSession> {
    const raw = await fs.readFile(this.file(id), 'utf8');
    return parseSession(raw, id);
  }

  /** Load a session and return a handle that appends to it. */
  async resume(id: string): Promise<{ handle: SessionHandle; session: LoadedSession }> {
    const path = this.file(id);
    const raw = await fs.readFile(path, 'utf8');
    const session = parseSession(raw, id);
    const handle = new SessionHandle(session.meta, path, !!this.options.fsync, raw.length > 0 && !raw.endsWith('\n'));
    return { handle, session };
  }

  /** All sessions, most recently updated first. Unreadable files are skipped. */
  async list(): Promise<SessionMeta[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.dir);
    } catch {
      return [];
    }
    const metas: SessionMeta[] = [];
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      try {
        metas.push((await this.load(name.slice(0, -6))).meta);
      } catch {
        // skip corrupt or foreign files
      }
    }
    return metas.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Copy a session (optionally only its first `upToMessage` messages) into a new one. */
  async fork(id: string, options: { title?: string; upToMessage?: number } = {}): Promise<SessionHandle> {
    const source = await this.load(id);
    const messages = options.upToMessage !== undefined ? cutAtSafeBoundary(source.messages, options.upToMessage) : source.messages;
    const handle = await this.create({ cwd: source.meta.cwd, envId: source.meta.envId, model: source.meta.model, title: options.title ?? `${source.meta.title} (fork)`, parentId: id });
    if (messages.length > 0) await handle.appendCompaction(messages);
    if (source.todos.length > 0 && options.upToMessage === undefined) await handle.setTodos(source.todos);
    await handle.updateMeta({ titleFinal: source.meta.titleFinal, messageCount: messages.length });
    await handle.flush();
    return handle;
  }

  async rename(id: string, title: string): Promise<void> {
    const { handle } = await this.resume(id);
    await handle.updateMeta({ title: title.trim() || 'Untitled', titleFinal: true });
    await handle.flush();
  }

  async delete(id: string): Promise<boolean> {
    // The session's undo copies (docs/AGENT-UNDO.md) go with it.
    await fs.rm(checkpointDirFor(this.file(id)), { recursive: true, force: true }).catch(() => undefined);
    try {
      await fs.unlink(this.file(id));
      return true;
    } catch {
      return false;
    }
  }
}

/** Never cut between an assistant tool call and its results. */
function cutAtSafeBoundary(messages: TranscriptMessage[], count: number): TranscriptMessage[] {
  let n = Math.max(0, Math.min(count, messages.length));
  while (n > 0 && n < messages.length && messages[n]!.role === 'tool') n++;
  const cut = messages.slice(0, n);
  // Drop a trailing assistant message whose tool calls have no results.
  const last = cut[cut.length - 1];
  if (last?.role === 'assistant' && last.tool_calls?.length) cut.pop();
  return cut;
}

export function parseSession(raw: string, idHint: string): LoadedSession {
  let meta: SessionMeta | null = null;
  let messages: TranscriptMessage[] = [];
  let todos: TodoItem[] = [];
  let corruptLines = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let rec: SessionRecord;
    try {
      rec = JSON.parse(line);
    } catch {
      corruptLines++;
      continue;
    }
    switch (rec?.type) {
      case 'meta':
        meta = { ...rec.meta, usage: { ...emptyUsage(), ...(rec.meta.usage ?? {}) } };
        break;
      case 'message':
        if (rec.message && typeof rec.message.role === 'string') messages.push(rec.message);
        break;
      case 'compaction':
        if (Array.isArray(rec.messages)) messages = [...rec.messages];
        break;
      case 'meta_update':
        if (meta && rec.patch) Object.assign(meta, rec.patch, { id: meta.id });
        break;
      case 'todos':
        if (Array.isArray(rec.todos)) todos = rec.todos;
        break;
      default:
        corruptLines++;
    }
  }
  if (!meta) throw new Error(`Session ${idHint} has no metadata record`);
  messages = repairTranscript(messages);
  meta.messageCount = messages.length;
  return { meta, messages, todos, corruptLines };
}

/**
 * Make a transcript valid for the chat API after a crash: every assistant tool
 * call needs a tool result, and tool results need a preceding call.
 */
export function repairTranscript(messages: TranscriptMessage[]): TranscriptMessage[] {
  const out: TranscriptMessage[] = [];
  let pending: { id: string; name: string }[] = [];
  const closePending = () => {
    for (const p of pending) {
      out.push({ role: 'tool', tool_call_id: p.id, name: p.name, content: '[No result was recorded for this tool call: the session ended before it finished.]', meta: { isError: true, synthetic: 'interrupt' } });
    }
    pending = [];
  };
  for (const m of messages) {
    if (m.role === 'tool') {
      const i = pending.findIndex((p) => p.id === m.tool_call_id);
      if (i === -1) continue; // orphan result
      pending.splice(i, 1);
      out.push(m);
      continue;
    }
    closePending();
    out.push(m);
    if (m.role === 'assistant' && m.tool_calls?.length) pending = m.tool_calls.map((tc) => ({ id: tc.id, name: tc.function.name }));
  }
  closePending();
  return out;
}
