# Memory: saving before compaction, recall of past sessions, facts that expire

Agents keep memories with the `memory` tool (see [MEMORY-SYNC.md](MEMORY-SYNC.md) for search, the index and sync,
[AGENTS.md](AGENTS.md#memory-instructions-and-skills) for where they live). This page covers what was added on top,
after ideas from the MemPalace project (whose one finding that held up was that searching the raw words of past
conversations recalls far better than summaries of them):

1. [Save before compaction](#save-before-compaction): the agent gets one turn to save what it learned before old
   messages are summarised away.
2. [Better search](#search-bm25-and-optional-embeddings): BM25 ranking, and optional embeddings.
3. [Facts that expire or are superseded](#facts-that-expire-or-are-superseded) instead of contradicting each other,
   and a warning before saving a near-duplicate.
4. [Recall of past sessions](#recall-of-past-sessions): the agent searches the verbatim text of earlier sessions.

## Save before compaction

When a conversation nears the model's context window, the oldest part is replaced by a summary. Anything the agent
learned there but never saved is then gone for later sessions. So, just before the summary is written, the model
gets one extra turn:

- it sees the part about to be compacted and the current memory index, and only the `memory` tool;
- it is told to save durable facts not already in memory (preferences, corrections, conventions, decisions), or to
  answer "nothing";
- at most 3 `write` or `update` calls are carried out, all in the default scope (project memory on the server and in
  a desktop workspace); global memory, deletes and anything else are ignored;
- the turn has a 90-second timeout; if it fails or times out, compaction goes on exactly as before.

It is skipped in plan mode, in ask mode (memory writes need approval there and this turn never prompts), in
incognito sessions, for sub-agents, and when the memory tool is off. The `context_compacted` event lists what was
saved in `memoriesSaved`.

Settings: `agents.memory.save_before_compaction` on the server, "Save before compacting" on the desktop Memory
screen (both on by default). In the harness: `AgentConfig.memorySaveBeforeCompaction` (`false`, or
`{ timeoutMs, maxWrites }`).

## Search: BM25 and optional embeddings

Memory search (the tool's `search` action, the Memory screens, `GET /api/agents/memory?q=`) ranks with BM25F over
four fields: name (weighted most), description, type and body. Compared with the old substring scoring, a rare word
counts more than one every memory has, and a word in a short memory counts more than the same word once in a long
one. A query word also matches longer words that start with it ("deploy" finds "deployment"); memories with every
query word are preferred, and the exact phrase still earns a bonus. The API and results are unchanged.

**Embeddings (optional, off by default).** Keywords miss synonyms: "database" does not find a memory about
PostgreSQL. Set `agents.memory.embeddings` to the id of a local embedding model that this server serves (a model
entry with `"embeddings": true`, reached at `/v1/embeddings` through the server's own gateway as the session's key;
no outside service). Memory search then embeds the query and every memory and ranks by

    score = bm25 / best_bm25 + weight * cosine

(`agents.memory.embeddings_weight`, default 0.6). A memory with none of the query words is kept when its cosine
similarity is at least 0.5. Vectors are cached in memory per model. Recall of past sessions re-ranks its best 100
keyword hits the same way (chunks have no stored vectors, so recall still needs at least one word in common). If
the model is not loaded or fails, search uses keywords alone.

Status: Moon-Pie does not ship an embedding model in its pool, and none is configured on the production server, so
this stays `off` until one is added. The desktop app has no embeddings setting.

## Facts that expire or are superseded

Two optional header fields:

```markdown
---
name: API port
description: The API listens on 8080
type: project
updated: 2026-11-01T10:00:00.000Z
valid_until: 2026-12-31T23:59:59.999Z
superseded_by: API port 9090
---
```

- `valid_until`: after this time the memory is **old**. The tool takes a date (`2026-12-31`, meaning the end of
  that day, UTC) or an ISO time; `""` removes it. The index line shows it: `(project, until 2026-12-31)`.
- `superseded_by`: the name of the memory that replaced this one. The memory stays, marked old, instead of being
  deleted, so its history is kept. Set it with `update`; the target must exist; `""` makes the memory current again.

Old memories are left out of the index in the system prompt, of `search` and of `list`; `search` and `list` with
`include_old: true` show them, marked `[old]`. Reading one by name still works.

**Near-duplicate warning.** When the tool `write`s a new memory whose name and description closely match a current
one (most of the words in common, and a score at least half of what the new memory would score against itself), it
is not saved; the answer lists the similar memories and asks the model to update that one, or to save the new one
with `save_anyway: true` and mark the old one `superseded_by` it. Rewriting a memory of the same name never warns.

Files without the two fields read and write exactly as before, and keep the same sync hash. Sync, the server API
(`valid_until`, `superseded_by` on items and on `PUT`: absent keeps what the memory has, `""` clears) and the
desktop app carry the fields. Import and export do not (an exported memory is exported as current).

## Recall of past sessions

The `memory` tool's `recall` action searches the words of earlier sessions:

```json
{ "action": "recall", "query": "which database for the ledger", "limit": 10 }
```

The answer lists the best passages with date, who said it (user or assistant), the session title, id and a link,
at most two per session. What is searched: user messages, assistant text and one-line summaries of tool calls
(`[called bash({"command":"npm test"})]`), including the parts that compaction later replaced (session files keep
every message). Tool output and synthetic messages (summaries, notes) are not searched. The current session is
included, so the agent can also look up what was said before its own compaction.

**On the server** the index is an SQLite FTS5 table in the server database (`agent_recall`, plus
`agent_recall_files` for what was indexed). It is brought up to date from the session files when a run ends and
before every search; only appended lines are read again. Access is strict:

- only sessions of the **same owner** (the same key, or the same user) in the **same project** are searched, even
  where the project is shared with other keys, and only while the session's credential can still see the project;
- incognito sessions are never indexed (they have no transcript);
- deleting a session, or a project (when the trash is purged), deletes its rows.

Setting `agents.memory.session_recall` (on by default). If the server's SQLite has no FTS5, recall is unavailable
and nothing else changes.

**On the desktop** the index is built in memory, lazily: the first `recall` reads the session files of this
computer, later ones read only what changed. Nothing is written to disk. Only sessions of the same environment and
folder are searched; incognito sessions have no file; deleted sessions drop out at the next search. Setting:
"Recall past sessions" on the Memory screen. With Auto-memory off the memory tool is off, and recall with it.

Recall is read-only, so it also works in incognito sessions (they can look back; they are never looked back at).
