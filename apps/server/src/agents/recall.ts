/**
 * Recall of past sessions on the server (MEM-02, docs/MEMORY-RECALL.md): an SQLite FTS5 index of the message chunks
 * of every non-incognito session transcript, in the server database (one index per data directory).
 *
 * Indexing is incremental and lazy: before a search, each session that may be searched is brought up to date from
 * its JSONL file (only appended lines are read again; a rewritten file is indexed from scratch). Deleting a session
 * or a project deletes its rows (`AgentStore.deleteSession` / `deleteProject`).
 *
 * Who may search what is decided by the caller (`SessionManager.recallFor`): only sessions of the same owner in the
 * same project, never incognito ones. This class only searches the session ids it is given.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { foldText, rankRecall, rerankRecall, searchTerms, sessionChunks, type EmbeddingSearch, type SessionRecallHit } from '@moonpie/harness';
import type { Database } from '../db/database.js';
import { nowS } from '../util/misc.js';

const SCHEMA = `
  CREATE VIRTUAL TABLE IF NOT EXISTS agent_recall USING fts5(
    text, session_id UNINDEXED, chunk UNINDEXED, role UNINDEXED, ts UNINDEXED,
    tokenize = 'unicode61 remove_diacritics 2'
  );
  CREATE TABLE IF NOT EXISTS agent_recall_files (
    session_id TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    mtime REAL NOT NULL,
    lines INTEGER NOT NULL,
    hash TEXT NOT NULL,
    indexed_at REAL NOT NULL
  );
`;

export interface RecallSession {
  id: string;
  /** The session's transcript file (`<sessions dir>/<id>.jsonl`). */
  file: string;
  title: string;
  /** Incognito sessions are never indexed (they have no file either). */
  incognito: boolean;
}

const hashOf = (b: Uint8Array): string => createHash('sha1').update(b).digest('hex');

export class RecallIndex {
  /** False when this SQLite has no FTS5: recall is then unavailable, nothing else changes. */
  readonly available: boolean;
  private readonly syncing = new Map<string, Promise<void>>();

  constructor(private readonly db: Database) {
    let ok = true;
    try {
      db.exec(SCHEMA);
    } catch {
      ok = false;
    }
    this.available = ok;
  }

  removeSession(id: string): void {
    if (!this.available) return;
    this.db.transaction(() => {
      this.db.run('DELETE FROM agent_recall WHERE session_id = ?', id);
      this.db.run('DELETE FROM agent_recall_files WHERE session_id = ?', id);
    });
  }

  /** How many chunks are indexed for a session (tests, diagnostics). */
  count(sessionId: string): number {
    if (!this.available) return 0;
    return Number(this.db.get<{ n: number }>('SELECT count(*) AS n FROM agent_recall WHERE session_id = ?', sessionId)?.n ?? 0);
  }

  /** Bring one session's rows up to date with its file. One pass per session at a time. */
  sync(session: RecallSession): Promise<void> {
    if (!this.available) return Promise.resolve();
    const running = this.syncing.get(session.id);
    if (running) return running;
    const run = this.doSync(session).finally(() => this.syncing.delete(session.id));
    this.syncing.set(session.id, run);
    return run;
  }

  private async doSync(session: RecallSession): Promise<void> {
    if (session.incognito) {
      this.removeSession(session.id);
      return;
    }
    let size: number;
    let mtime: number;
    try {
      const st = await fs.stat(session.file);
      size = st.size;
      mtime = st.mtimeMs;
    } catch {
      this.removeSession(session.id);
      return;
    }
    const prev = this.db.get<{ size: number; mtime: number; lines: number; hash: string }>('SELECT size, mtime, lines, hash FROM agent_recall_files WHERE session_id = ?', session.id);
    if (prev && Number(prev.size) === size && Number(prev.mtime) === mtime) return;
    let bytes: Buffer;
    try {
      bytes = await fs.readFile(session.file);
    } catch {
      this.removeSession(session.id);
      return;
    }
    const prevSize = prev ? Number(prev.size) : 0;
    const appended = !!prev && bytes.length > prevSize && hashOf(bytes.subarray(0, prevSize)) === prev.hash;
    const { chunks, lines } = sessionChunks(bytes.toString('utf8'), appended ? Number(prev!.lines) : 0);
    this.db.transaction(() => {
      // Deleted while the file was being read: its rows must not come back.
      if (!this.db.get('SELECT 1 AS x FROM agent_sessions WHERE id = ?', session.id)) {
        this.db.run('DELETE FROM agent_recall WHERE session_id = ?', session.id);
        this.db.run('DELETE FROM agent_recall_files WHERE session_id = ?', session.id);
        return;
      }
      if (!appended) this.db.run('DELETE FROM agent_recall WHERE session_id = ?', session.id);
      for (const c of chunks) this.db.run('INSERT INTO agent_recall (text, session_id, chunk, role, ts) VALUES (?, ?, ?, ?, ?)', c.text, session.id, `${c.seq}:${c.part}`, c.role, c.ts);
      this.db.run(
        'INSERT INTO agent_recall_files (session_id, size, mtime, lines, hash, indexed_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET size = excluded.size, mtime = excluded.mtime, lines = excluded.lines, hash = excluded.hash, indexed_at = excluded.indexed_at',
        session.id, bytes.length, mtime, lines, hashOf(bytes), nowS(),
      );
    });
  }

  /**
   * Search the given sessions (and only those): each is brought up to date first. BM25 from FTS5, every query word
   * also matching longer words that start with it, then the harness's ranking (coverage, at most two hits a session).
   */
  async search(query: string, sessions: readonly RecallSession[], options: { limit: number; linkOf?: (id: string) => string | undefined; embeddings?: EmbeddingSearch }): Promise<SessionRecallHit[]> {
    const terms = searchTerms(query);
    if (!this.available || terms.length === 0 || sessions.length === 0) return [];
    for (const s of sessions) await this.sync(s);
    const searchable = sessions.filter((s) => !s.incognito);
    if (searchable.length === 0) return [];
    // Each word as a quoted prefix token: no FTS5 syntax from the query reaches the parser.
    const match = terms.map((t) => `"${t.replace(/"/g, '')}"*`).join(' OR ');
    const rows = this.db.all<{ text: string; session_id: string; role: string; ts: number; score: number }>(
      `SELECT text, session_id, role, ts, bm25(agent_recall) AS score FROM agent_recall
         WHERE agent_recall MATCH ? AND session_id IN (SELECT value FROM json_each(?))
         ORDER BY score LIMIT ?`,
      match, JSON.stringify(searchable.map((s) => s.id)), Math.max(50, options.limit * 10),
    );
    const titles = new Map(searchable.map((s) => [s.id, s.title]));
    const scored = rows.map((r) => {
      const words = new Set(foldText(r.text).split(/[^a-z0-9_]+/));
      const matched = terms.filter((t) => words.has(t) || [...words].some((w) => w.startsWith(t)));
      return {
        // FTS5's bm25() is lower-is-better; the harness ranks higher-is-better.
        score: -Number(r.score),
        matched: matched.length ? matched : terms.slice(0, 1),
        chunk: { sessionId: r.session_id, ts: Number(r.ts), role: (r.role === 'assistant' ? 'assistant' : 'user') as 'user' | 'assistant', text: r.text },
      };
    });
    return rankRecall(await rerankRecall(query, scored, options.embeddings), terms, options.limit, (id) => titles.get(id) ?? id, options.linkOf);
  }
}
