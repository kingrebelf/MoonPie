/**
 * Past-session recall (docs/MEMORY-RECALL.md): the agent searches the verbatim text of earlier sessions, including
 * the parts that were compacted away, with the memory tool's `recall` action.
 *
 * The harness defines what is searched (`sessionChunks`: user and assistant text and one-line summaries of tool
 * calls; never tool output) and the interface a host provides (`SessionRecall`). Hosts decide which sessions may be
 * searched: the server keeps an SQLite FTS5 index and allows only the caller's own, non-incognito sessions of the
 * project; the desktop uses `FileSessionRecall`, an in-memory BM25 index built lazily from the session files.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import type { SessionMeta, SessionRecord } from '../session/store.js';
import { messageText, type TranscriptMessage } from '../types.js';
import { clip } from '../util/truncate.js';
import { Bm25Index } from './bm25.js';
import { fuseWithEmbeddings, type EmbeddingSearch } from './embeddings.js';
import { searchTerms, snippetFor } from './search.js';

export interface SessionRecallHit {
  sessionId: string;
  /** Session title as it is now. */
  title: string;
  /** When the message was written (ISO 8601). */
  date: string;
  role: 'user' | 'assistant';
  /** A piece of the message around the match. */
  snippet: string;
  /** Higher is better; only comparable within one search. */
  score: number;
  /** Where a person can open the session (a web path on the server); absent when there is none. */
  link?: string;
}

/** What the host gives the agent to search past sessions with. */
export interface SessionRecall {
  search(query: string, options: { limit: number; signal?: AbortSignal }): Promise<SessionRecallHit[]>;
}

/** One searchable piece of a session: part of one message. */
export interface RecallChunk {
  /** Line number of the message record in the session file, then the part of a long message. */
  seq: number;
  part: number;
  ts: number;
  role: 'user' | 'assistant';
  text: string;
}

/** Longest chunk; a longer message is split. */
export const RECALL_CHUNK_CHARS = 1500;
/** At most this much of one message is indexed. */
const MAX_MESSAGE_CHARS = 12_000;

/** The searchable text of one transcript message, or '' when there is none (tool output, synthetic notes). */
export function recallText(message: TranscriptMessage): { role: 'user' | 'assistant'; text: string } | null {
  if (message.role === 'user') {
    if (message.meta?.synthetic) return null;
    const text = messageText(message.content).trim();
    return text ? { role: 'user', text } : null;
  }
  if (message.role === 'assistant') {
    const parts: string[] = [];
    const text = (message.content ?? '').trim();
    if (text) parts.push(text);
    for (const tc of message.tool_calls ?? []) parts.push(`[called ${tc.function.name}(${clip(tc.function.arguments.replace(/\s+/g, ' '), 200)})]`);
    return parts.length ? { role: 'assistant', text: parts.join('\n') } : null;
  }
  return null;
}

function split(text: string): string[] {
  const t = text.slice(0, MAX_MESSAGE_CHARS);
  if (t.length <= RECALL_CHUNK_CHARS) return [t];
  const out: string[] = [];
  for (let i = 0; i < t.length; i += RECALL_CHUNK_CHARS - 150) {
    out.push(t.slice(i, i + RECALL_CHUNK_CHARS));
    if (i + RECALL_CHUNK_CHARS >= t.length) break;
  }
  return out;
}

/**
 * The chunks of a session file's text (JSONL), starting at line `fromLine` (for incremental indexing).
 * Every `message` record is used, so text that a later compaction replaced is still found; `compaction` records are
 * skipped (they repeat kept messages and hold the summary). Also returns the session's meta as it stands.
 */
export function sessionChunks(raw: string, fromLine = 0): { meta: SessionMeta | null; chunks: RecallChunk[]; lines: number } {
  let meta: SessionMeta | null = null;
  const chunks: RecallChunk[] = [];
  const lines = raw.split('\n');
  // A last line without a newline may still be being written: leave it for the next pass.
  const complete = lines.length - 1;
  for (let i = 0; i < complete; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    let rec: SessionRecord;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec?.type === 'meta') meta = { ...rec.meta };
    else if (rec?.type === 'meta_update' && meta && rec.patch) Object.assign(meta, rec.patch, { id: meta.id });
    else if (rec?.type === 'message' && i >= fromLine && rec.message) {
      const r = recallText(rec.message);
      if (!r) continue;
      split(r.text).forEach((text, part) => chunks.push({ seq: i, part, ts: typeof rec.ts === 'number' ? rec.ts : 0, role: r.role, text }));
    }
  }
  return { meta, chunks, lines: complete };
}

export interface FileSessionRecallOptions {
  /** The session store directory (`<id>.jsonl` files). */
  dir: string;
  /** Which sessions may be searched (by their meta), e.g. the same workspace. Default: all. */
  include?: (meta: SessionMeta) => boolean;
  /** Ids never searched (incognito sessions never have files, but a host may know others). */
  exclude?: (id: string) => boolean;
  /** Most session files read; the most recently changed first. Default 500. */
  maxSessions?: number;
  /** Optional embedding rerank of the keyword hits (MEM-03 step 2). */
  embeddings?: EmbeddingSearch;
}

interface FileState {
  size: number;
  mtimeMs: number;
  lines: number;
  /** Hash of the file as it was indexed: an append keeps it as the prefix, a rewrite does not. */
  hash: string;
  meta: SessionMeta | null;
  keys: string[];
}

interface ChunkInfo {
  sessionId: string;
  ts: number;
  role: 'user' | 'assistant';
  text: string;
}

/**
 * Recall over a directory of session files, indexed in memory on first use and brought up to date on each search:
 * appended lines are added, changed (rewritten) files are read again and deleted files drop out. Nothing is written
 * to disk. Used by the desktop app; one instance may serve every agent of a store.
 */
export class FileSessionRecall implements SessionRecall {
  private readonly index = new Bm25Index<string>({ weights: [1] });
  private readonly chunks = new Map<string, ChunkInfo>();
  private readonly files = new Map<string, FileState>();
  private refreshing: Promise<void> | null = null;

  constructor(private readonly options: FileSessionRecallOptions) {}

  /** A view of the same index limited to some sessions (an agent's workspace), sharing the work of indexing. */
  scoped(include: (meta: SessionMeta) => boolean): SessionRecall {
    return { search: (query, options) => this.searchWhere(query, options, include) };
  }

  search(query: string, options: { limit: number; signal?: AbortSignal }): Promise<SessionRecallHit[]> {
    return this.searchWhere(query, options, () => true);
  }

  /** Bring the index up to date with the files. Concurrent calls share one pass. */
  refresh(): Promise<void> {
    this.refreshing ??= this.doRefresh().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private dropSession(id: string): void {
    const state = this.files.get(id);
    for (const key of state?.keys ?? []) {
      this.index.remove(key);
      this.chunks.delete(key);
    }
    this.files.delete(id);
  }

  private async doRefresh(): Promise<void> {
    let names: string[];
    try {
      names = (await fs.readdir(this.options.dir)).filter((n) => n.endsWith('.jsonl'));
    } catch {
      names = [];
    }
    const present = new Set<string>();
    const stats: { id: string; size: number; mtimeMs: number }[] = [];
    for (const name of names) {
      const id = name.slice(0, -6);
      if (this.options.exclude?.(id)) continue;
      try {
        const st = await fs.stat(nodePath.join(this.options.dir, name));
        if (st.isFile()) stats.push({ id, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        /* gone meanwhile */
      }
    }
    stats.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const s of stats.slice(0, this.options.maxSessions ?? 500)) present.add(s.id);
    for (const id of [...this.files.keys()]) if (!present.has(id)) this.dropSession(id);
    for (const s of stats) {
      if (!present.has(s.id)) continue;
      const prev = this.files.get(s.id);
      if (prev && prev.size === s.size && prev.mtimeMs === s.mtimeMs) continue;
      let raw: string;
      try {
        raw = await fs.readFile(nodePath.join(this.options.dir, `${s.id}.jsonl`), 'utf8');
      } catch {
        this.dropSession(s.id);
        continue;
      }
      // Appended to: index the new lines only. Rewritten (edit or delete of an exchange): start over.
      const appended = prev !== undefined && raw.length > 0 && Buffer.byteLength(raw) > prev.size && hashOf(Buffer.from(raw).subarray(0, prev.size)) === prev.hash;
      if (!appended) this.dropSession(s.id);
      const from = appended ? prev!.lines : 0;
      const { meta, chunks, lines } = sessionChunks(raw, from);
      const keys = appended ? [...prev!.keys] : [];
      for (const c of chunks) {
        const key = `${s.id}:${c.seq}:${c.part}`;
        this.index.add(key, [c.text]);
        this.chunks.set(key, { sessionId: s.id, ts: c.ts, role: c.role, text: c.text });
        keys.push(key);
      }
      const bytes = Buffer.from(raw);
      this.files.set(s.id, { size: bytes.length, mtimeMs: s.mtimeMs, lines, meta, keys, hash: hashOf(bytes) });
    }
  }

  private async searchWhere(query: string, options: { limit: number; signal?: AbortSignal }, include: (meta: SessionMeta) => boolean): Promise<SessionRecallHit[]> {
    const terms = searchTerms(query);
    if (terms.length === 0) return [];
    await this.refresh();
    options.signal?.throwIfAborted();
    const allowed = new Map<string, boolean>();
    const ok = (sessionId: string): boolean => {
      let v = allowed.get(sessionId);
      if (v === undefined) {
        const meta = this.files.get(sessionId)?.meta;
        v = !!meta && include(meta) && (this.options.include ? this.options.include(meta) : true);
        allowed.set(sessionId, v);
      }
      return v;
    };
    const scored = this.index.score(terms, (key) => ok(this.chunks.get(key)?.sessionId ?? ''));
    return rankRecall(
      await rerankRecall(query, scored.map((h) => ({ ...h, chunk: this.chunks.get(h.key)! })), this.options.embeddings, options.signal),
      terms,
      options.limit,
      (id) => this.files.get(id)?.meta?.title ?? id,
    );
  }
}

/**
 * With embeddings, rescore the best keyword hits of a recall search by `bm25 / max + weight * cosine` (only those:
 * chunks have no stored vectors, so a chunk with none of the words is not found). Without, or on failure, unchanged.
 */
export async function rerankRecall<T extends { score: number; chunk: { text: string } }>(query: string, scored: T[], embeddings: EmbeddingSearch | undefined, signal?: AbortSignal, top = 100): Promise<T[]> {
  if (!embeddings || scored.length === 0) return scored;
  const best = [...scored].sort((a, b) => b.score - a.score).slice(0, top);
  try {
    const fused = await fuseWithEmbeddings(query, best.map((h) => ({ score: h.score, text: h.chunk.text })), embeddings, signal);
    return best.map((h, i) => ({ ...h, score: fused[i] ?? 0 }));
  } catch {
    return scored;
  }
}

const hashOf = (b: Uint8Array): string => createHash('sha1').update(b).digest('hex');

/** Order scored chunks, prefer every word, keep at most two hits per session, and make snippets. */
export function rankRecall(
  scored: { score: number; matched: string[]; chunk: { sessionId: string; ts: number; role: 'user' | 'assistant'; text: string } }[],
  terms: string[],
  limit: number,
  titleOf: (sessionId: string) => string,
  linkOf?: (sessionId: string) => string | undefined,
): SessionRecallHit[] {
  const ranked = scored
    .map((h) => ({ ...h, score: h.score * (0.5 + 0.5 * (h.matched.length / terms.length)) }))
    .sort((a, b) => b.score - a.score || b.chunk.ts - a.chunk.ts);
  const perSession = new Map<string, number>();
  const out: SessionRecallHit[] = [];
  for (const h of ranked) {
    const n = perSession.get(h.chunk.sessionId) ?? 0;
    if (n >= 2) continue;
    perSession.set(h.chunk.sessionId, n + 1);
    const link = linkOf?.(h.chunk.sessionId);
    out.push({
      sessionId: h.chunk.sessionId,
      title: titleOf(h.chunk.sessionId),
      date: new Date(h.chunk.ts || 0).toISOString(),
      role: h.chunk.role,
      snippet: snippetFor(h.chunk.text, h.matched, 300) || clip(h.chunk.text.replace(/\s+/g, ' '), 300),
      score: Math.round(h.score * 1000) / 1000,
      ...(link ? { link } : {}),
    });
    if (out.length >= limit) break;
  }
  return out;
}
