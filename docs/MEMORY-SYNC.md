# Memory search and memory sync

Agents keep memories: small Markdown notes with a name, a one-line description and a type (`user`, `feedback`,
`project`, `reference`). This page covers three things built on top of them: searching memories, how a large memory
index is cut down, and keeping the desktop app's global memory the same as a server's.

Where memories live: [AGENTS.md](AGENTS.md#memory-instructions-and-skills) (server sessions) and
[DESKTOP.md](DESKTOP.md#memory) (the desktop app). Import, export and memory in the web chat:
[MEMORY-IMPORT-EXPORT.md](MEMORY-IMPORT-EXPORT.md).

## Search

The `memory` tool has a `search` action:

```json
{ "action": "search", "query": "how do I deploy", "scope": "global", "limit": 10 }
```

It looks for the words of the query in names, descriptions, types and bodies (accents and case do not matter,
common words like "the" and "how" are skipped) and answers the best matches first, each with a short piece of the
text around the first match. Ranking is BM25: a word in the name counts most, then the description, then the body;
rare words count more than common ones and a short memory more than a long one; a query word also matches longer
words starting with it. Memories that have every word beat ones that have some, and the exact phrase earns a bonus.
Leave out `scope` to search both scopes. Search is read-only, so it also works in incognito sessions. Old memories
(superseded or past `valid_until`) are found only with `include_old: true`.

No index is kept: it reads the files, which is quick for the few hundred memories a folder holds. Optional
embedding search, recall of past sessions and facts that expire: [MEMORY-RECALL.md](MEMORY-RECALL.md).

The desktop app's Memory screen uses the same search: type two or more letters in the search box and the list
shows what was found in the text too, best first, with the matching sentence and a small bar for how good the match
is.

## A large memory index

At the start of every run the agent gets the index of its memories (`MEMORY.md`, one line per memory). Each scope's
index is limited to 6000 characters. Before, a longer index was simply cut off at the end. Now, when it is too long,
the lines are ranked and the best ones are kept:

1. memories that share words with the user's first message in the session (marked `[relevant]`),
2. then `feedback` and `user` memories (corrections and preferences matter most),
3. then the most recently updated.

The last line says how many were left out and tells the agent to use `search`. The ranking is done once per
session (from its first message), so the system prompt does not change between turns.

Every memory now carries an `updated` time in its header, written whenever it changes. Files written by hand
without one still work; they count as oldest.

## Sync between the desktop app and a server

The desktop app's **global** memory (on your computer) and a server's **per-owner** memory (the global memory every
session you start on that server reads, kept per API key or user) were separate. They can now be kept the same.

In the desktop app: Memory, scope Global, card "Sync with a server". Pick the server, then **Sync now**. Turn on
**Automatically** to sync when the app starts and every 15 minutes. The card shows when the last sync ran and what
it did (sent, received, deleted, conflicts).

What a sync does, memory by memory (memories are matched by name):

| Situation | Result |
|---|---|
| New on one side | Copied to the other |
| Changed on one side only | The change is copied to the other |
| Deleted on one side, unchanged on the other | Deleted on the other too |
| Deleted on one side, edited on the other | The edit wins and is copied back |
| Changed on both sides (or different on both at the first sync) | Conflict: the newest version keeps the name on both sides; the other is kept as `<name> (conflict, <side> <date>)` on both sides (a long name is shortened in the copy, ending in `…`) |
| Refused by the other side (for example a name over 120 characters or a description over 500 on the server) | Left as it is on both sides and listed as "not synced" on the card; the rest of the sync goes ahead and the next sync tries it again |

Nothing is lost on a conflict: read both, keep what you want, delete the copy. The app remembers, per server and per
key, what each memory looked like after the last sync (a content hash, never the key) in
`harness/memory-sync.json` in its data folder. If that file is lost, the next sync treats every difference as a
conflict and keeps both.

Only global memory syncs. Project memory already lives with the project.

### Server API

All routes need the `agents` scope and act only on the caller's own memory; there is no way to name another owner.
An incognito request may read but not change memory.

| Method | Path | What |
|---|---|---|
| GET | `/api/agents/memory` | `{ items: [{ name, description, type, file, updated, valid_until?, superseded_by?, hash }] }`; `?content=1` adds `content` |
| GET | `/api/agents/memory?q=<words>&limit=20` | `{ query, hits: [{ name, description, type, file, updated, score, matched, snippet }] }` |
| GET | `/api/agents/memory/item?name=<name>` | One memory with `content`; 404 when missing |
| PUT | `/api/agents/memory/item` | Body `{ name, description?, type?, content, updated?, valid_until?, superseded_by? }`: create or replace. `updated` keeps a given time (sync uses it; at most a day in the future). `valid_until` / `superseded_by` ([MEMORY-RECALL.md](MEMORY-RECALL.md#facts-that-expire-or-are-superseded)): absent keeps what the memory has, `""` clears |
| DELETE | `/api/agents/memory/item?name=<name>` | `{ deleted: true }`; 404 when missing |

Limits: name 120 characters (no control characters), description 500, content 200,000 characters, 2000 memories
per owner. The name is turned into a safe file name, so `../x` becomes `x.md` inside the owner's folder.

The files are in `$MOONPIE_HOME/agents/owners/<owner>/memory/`, the folder the owner's sessions already use.

## Mass delete in the desktop app

In the Memory screen, the select button (the list-with-ticks icon next to the search box) switches the list to
select mode: tick memories, or "All shown" (which respects the search and the type filter), then **Delete**. One
confirmation covers all of them. With sync on, the next sync removes them from the server too.
