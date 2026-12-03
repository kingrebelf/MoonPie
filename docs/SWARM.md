# Swarm and orchestrator sessions

Agentic work that spreads itself over many parallel sessions and as many GPUs as the work needs, plus the context
memory settings that decide how much a 32 GB card holds. Three things work together:

1. **Swarm mode** (one-shot): a planner splits a task into subtasks, workers run them in parallel, an integrator
   checks the result and answers. Small or step-by-step tasks run as one agent, and the session says so.
2. **Orchestrator sessions** (conversational): a coordinator talks with you, starts workers, passes what one
   worker needs from another, keeps shared notes, and reports in plain words. It never edits files itself.
3. **The server side**: a capacity endpoint clients size a swarm by, a swarm hint that makes the GPU pool scale the
   model out ahead of the queue, and per-model context-memory settings (KV cache type, unified KV, host-RAM prompt
   cache, a long-context model to route long requests to).

Code: `packages/harness/src/swarm/` (planner, `WorkerHub`, `Swarm`, `OrchestratorSession`, locks, worktrees),
`apps/server/src/llm/swarm.ts` (tracker), `apps/server/src/llm/command.ts` (context flags),
`apps/server/src/pool/decide.ts` (pre-warming), `apps/desktop/src/main/teams.ts` and
`apps/desktop/src/renderer/screens/sessions/TeamView.tsx` (the app). Measurements:
[benchmarks/context-memory.md](benchmarks/context-memory.md).

## How a swarm decides

```
task ──► planner ──► split? ──no──► one agent (the session's own; "one agent is enough: <reason>")
                       │yes
                       ▼
              plan (JSON, validated, repaired)        workers at once = min(owner limit, server capacity,
                       │                                                   widest layer of the plan, budget)
                       ▼
     DAG of subtasks ──► AgentPool ──► worker 1 … worker N   (same system prompt + same shared prefix first)
                       │                 │ write locks, or one git worktree each
                       ▼                 ▼
                  integrator: review, resolve conflicts, run the tests, write the answer
```

- **Planning pass.** One model call returns one JSON object: `split`, `reason`, `shared_context`, `subtasks[]`
  (`id`, `title`, `goal`, `context`, `reads`, `writes`, `depends_on`, `size`) and `integration`. The planner is told
  to split only when parts can really run at the same time on different files, and not to split small tasks,
  questions, single-file edits or sequential work. `always` mode asks it to split whenever possible.
- **Validation and repair.** Ids must be unique, dependencies must exist and form a DAG (no cycle), a split needs at
  least two subtasks, and two subtasks that may run at the same time (no path between them in the DAG) must not
  declare overlapping write scopes (`src/**` overlaps `src/x.ts`). Problems are sent back in words the model can act
  on ("t1 and t2 can run at the same time but both write src/x.ts; give that file to one of them, or make one depend
  on the other"); two repairs, then the task runs as one agent. Small-model leniency: snake or camel case keys,
  comma-separated strings for lists, code fences, chatter around the JSON.
- **Execution.** Ready subtasks (all dependencies settled) start at once through an `AgentPool`; a dependant's brief
  includes the reports of what it depends on. Concurrency is `min(owner's parallel sessions, the server's
  `parallel_max` for the model capped by the key's swarm limit, the widest DAG layer, the agent budget)`.
- **Shared prefix.** Every worker gets the same system prompt and a first message that starts with the same text
  (task, shared context, list of parts) and only then its own part. llama-server's prompt cache (in VRAM, then in
  host RAM, see below) reuses that prefix instead of recomputing it for each worker. With worktree isolation the
  working directory differs, so the cached part ends at the environment section of the system prompt.
- **Write isolation.** *Locks* (default): workers share the folder; `write`, `edit` and `multi_edit` take a
  per-file lock the first time a worker writes a file and keep it until the worker finishes. A worker that wants a
  file another holds waits up to 90 s, then gets "src/x.ts is being edited by worker api right now. Work on your
  other files first and try again later, or leave this change to api and describe it in your report." Declared
  write scopes are advisory (`warn`; `strict` refuses). `bash` is not locked, so commands that rewrite many files
  are discouraged in the worker prompt. *Worktrees*: each worker gets `git worktree add` under
  `.git/moonpie-swarm/<id>/trees/<worker>` from the current state of the main tree (`git stash create`, so
  uncommitted tracked changes are included, untracked files are not), works there, and its change comes back as a
  patch applied to the main tree when it finishes (so dependants start from it). A patch that does not apply is
  kept under `.git/moonpie-swarm/<id>/` and handed to the integrator. Worktrees and branches are removed at the
  end. Works for local, SSH and server-project environments (`CwdEnvironment` re-roots the same connection).
- **Integrator.** A full agent in the main tree gets the task, the plan's check, every worker's report, the
  conflicts and what did not finish; it reviews, fixes, runs the project's tests, and writes the final answer,
  which joins the session's transcript (`Agent.recordExchange`).
- **Budget and cancellation.** `maxAgents` (workers in all), `maxTokens` (every model call of the swarm),
  `maxWallMs`. Reaching one, or Stop, aborts the planner, every worker and the integrator; the swarm ends with
  `budget` or `cancelled`, and worktrees are cleaned up.

## Orchestrator sessions

A session of type `orchestrator`. The coordinator is an agent with a different system prompt and only these tools:
`start_worker`, `message_worker`, `wait_workers`, `worker_report`, `control_worker` (stop or retry), `notes`
(shared project notes), the read-only `read`, `glob`, `grep`, `ls`, plus `todo_write` and `ask_user`. It has no
write or exec tools. Its prompt is a short loop: **plan** (todo list; one worker for small or step-by-step work),
**brief** (self-contained task: goal, files, facts, what to report), **check** (wait, read summaries, relay what
one worker needs from another, retry failures), **answer** the user.

- Workers are ordinary agents with every tool, each with its own context and transcript (persisted as a harness
  session `<session>-<worker>`). The coordinator only ever sees compact summaries (`api [done] <title>`, the
  report clipped to 1500 characters, the files it holds), never a worker transcript: its context stays small,
  which is what lets a small model coordinate.
- A worker's `ask_user` goes to the coordinator (`question`), which answers with `message_worker` (`answer`).
  Messages to a running worker steer it; to a finished one they start its next run with the same transcript.
- You can write to any worker directly from its tab. The worker gets it as a user message, and the coordinator gets
  a note on its next turn ("The user wrote to worker docs directly: ...").
- **Separate models.** `orchestrator_model` (the coordinator) and `worker_model` (workers) are chosen per session
  and default from Settings; `start_worker` may name another allowed model for one worker. All calls go through
  the server queue under your key with the same accounting; swarm pre-warming applies to the worker model.
- **Small-model fallbacks.** Tool arguments are repaired and validated by the harness (lenient JSON, aliases such
  as `brief`/`prompt` for `task`, a worker named by number); worker names resolve case-insensitively. If the
  coordinator still cannot drive its tools (the harness ends the run with `tool_loop` or `empty_response`, or three
  invalid calls start nothing), the session falls back to an **autopilot**: the planner plans, workers run, and
  the coordinator's transcript gets a summary answer. The coordinator's turns per message are capped (40).
- **Persistence.** The coordinator's transcript is the session's; workers, notes (with history) and the message log
  are saved next to it (`<session>.orchestrator.json`). After a restart the workers are back (a run that was going
  is marked interrupted; message the worker to continue it).

Every piece of text that passes between parties is a first-class event, `orchestrator_message`
`{ messageId, from, to, kind, text, tokens, recipientMessageIndex? }` with `kind` one of `brief`, `relay`,
`summary`, `question`, `answer`, `user_direct`, `note` (a worker reading the notes). Other events:
`worker_updated` (a worker snapshot), `worker_event` (a worker's own harness event, unchanged), `worker_context`
(its system prompt, the shared prefix and its brief), `notes_updated`, and for swarms `swarm_started`,
`swarm_decision`, `swarm_capacity`, `swarm_lock`, `swarm_merge`, `swarm_finished`. The desktop app persists them in
the session's event log, so the tabs, the traffic and the context views come back exactly after a restart.

## What the owner controls

**Server** (`config.json`, applies at once):

```jsonc
"pool": {
  "swarm": {
    "enabled": true,                // off: swarm headers are ignored (requests still run)
    "gpus": null,                   // GPUs swarms may scale onto; null = every GPU the model is eligible for
    "max_sessions_per_key": 16,     // what one key may announce across its swarms (X-MoonPie-Swarm-Size is capped)
    "per_key": { "<key id>": 32 },  // per-key overrides
    "idle_s": 90                    // a swarm that sent nothing for this long is over
  }
}
```

The model's own `max_replicas` and `pool.llm.<id>.eligible` still bound the scale-out. On the reference machine
the 27B model needs 30000 MiB per replica, so GPU 3 (OpenJev reserves 6400 MiB) cannot hold it: swarms use
GPUs 0, 1 and 2, i.e. up to 12 sessions at 4 per GPU, while generators have no work there.

**Desktop app**, Settings → Swarm mode: Off / Auto / Always; parallel sessions (empty = what the server reports,
at most 16); GPUs to use (caps a swarm at that many replicas' worth of slots; empty = as needed); isolation (file
locks or git worktrees); budget (agents, tokens, minutes); default orchestrator and worker models. Each session has
a Default / Off / Auto / Always switch above its composer and a badge in its header.

**Server-side sessions**: `POST /api/projects/{id}/sessions` takes `type: "orchestrator"`,
`swarm: { mode, max_sessions }`, `orchestrator_model`, `worker_model` (models are checked against the key's
allow-list; `max_sessions` is capped by `pool.swarm`). `POST /api/sessions/{id}/workers/{worker}/messages`
`{ text }` writes to one worker. Worker approvals appear in the session's `pending_permissions` (summary prefixed
with the worker) and are answered with the usual permissions route.

## Server: capacity and pre-warming

`GET /api/llm/capacity` (scope `llm`; `full` and `public-api` listeners) answers, per model the key may use:
`replicas`, `replicas_starting`, `slots_per_replica`, `slots_total`/`busy`/`free`, `queued`, `can_add_now` (free
cards, or cards whose residents are idle and would be unloaded), `can_add_max` (also counting cards that are busy
now), `max_replicas`, `parallel_now`, `parallel_max`, `ctx_per_slot`, `max_request_ctx`, `kv_cache_type`,
`kv_unified`, `cache_ram_mb`, and `gpus[]` with a status per card (`resident`, `free`, `busy`, `not_allowed`,
`draining`, `too_small`) and the reason; plus `swarm: { enabled, max_sessions, gpus }` for the caller.
`GET /api/llm/swarms` lists the caller's active swarms.

Requests with `X-MoonPie-Swarm: <id>` (1-64 of `A-Za-z0-9._:-`) and optionally `X-MoonPie-Swarm-Size: N` belong
to a swarm. The tracker adds up the announced sessions of live swarms per model (each capped by what its key may
still announce) and the pool treats that as demand **ahead of the queue**: while the live and loading replicas
have fewer slots than the swarm wants, the model gets a `scale` want limited to the swarm GPUs. The scale rules
are the existing ones: free VRAM, or idle residents with nothing queued (a generator's home is usable while its
model is idle); never a busy replica, never a GPU a starving model waits for, `min_residency_s` hysteresis. Borrowed
swarm replicas are drained the moment their card's home model has a job, as any borrower is. While the swarm lasts,
its replicas do not scale in (`scale_in_idle_s` waits for the swarm to end). Fair queueing is unchanged: every
request still queues under its key, so a swarm is one key's traffic and cannot starve other users. The pool
snapshot (`GET /api/pool`) has `swarms[]` (id, model, size, active/running, requests, tokens, tokens/s over the last
minute, replicas wanted, GPUs in use), shown in the web monitor's **Swarms** panel (with the combined tokens/s of
all swarms and how many sessions are generating) and on the desktop board. The desktop app also shows a live
combined rate in the session header while two or more agents generate (see [DESKTOP.md](DESKTOP.md)).

## Context memory

Measured on one V100 32 GB with the production 27B Q4_K_M, its MTP draft and the vision projector (the full table
and the exact commands are in [benchmarks/context-memory.md](benchmarks/context-memory.md)). The model is a
hybrid: 16 of its 64 layers have attention with 4 KV heads of 256, so f16 KV costs about 64 KiB per token; its
native context is 262144 (GGUF `qwen35.context_length`), so no rope scaling is needed up to that.

| Setting | Chosen default | Why |
|---|---|---|
| `kv_cache_type` | `f16` | q8_0 halves KV memory (128k: 28.6 GB instead of 31.5 GB), answers were identical, but generation is about 45% slower on a V100 (23 vs 42 tok/s single stream, 36 vs 66 tok/s over 4 streams): the quantized flash-attention path is slow on this card. Use q8_0 only for a long-context entry |
| `kv_unified` | `false` | Same speed as split caches, and one request may use up to the whole cache, but when the slots together outgrow it llama-server fails requests ("Context size has been exceeded", measured). Split caches guarantee every slot its `ctx_per_slot`, which is what a swarm of 4 sessions per GPU needs |
| `ctx_per_slot` × `parallel` | 32768 × 4 (unchanged) | f16 at 131072 total already fills 31.5 of 32 GB with the projector and the draft |
| `cache_ram_mb` | 16384 per replica | A long prefix re-sent after its slot was reused comes back from host RAM in 7.8 s instead of 96 s of recompute (30k tokens). An entry is ~2.7 GB at 30k tokens and ~0.3 GB at 8k, so the llama.cpp default 8 GiB holds only three long prefixes; 16 GiB per replica is 48 GiB for three replicas, which leaves room for video's 62 GB in the host-RAM gate |
| `long_context_model` | unset | Requests longer than a model takes per request are refused with 400 `context_length_exceeded` (estimated before queueing, and llama-server's own refusal is mapped to the same code); with this set they go to that model instead |
| `--no-kv-offload` | not offered | KV in host RAM: 9.4 tok/s single stream and 3.7 tok/s per stream at 4 (vs 46 and 17): too slow to be useful |

The pool counts `cache_ram_mb` of every live replica against `host_ram_reserve_mb` (`ModelSpec.hostRamGrowMb`), so
the prompt caches of all replicas plus the other models' RAM never push the host below the reserve.

A long-context entry the owner may add (same weights, one slot, the whole card for one request):

```jsonc
{ "id": "qwen3.8-27b-long", "type": "llama-server", "label": "Qwen3.8 27B (long context)",
  "binary": "...same as qwen3.8-27b...", "gguf": "...same...", "draft": { "...same..." },
  "parallel": 1, "ctx_per_slot": 131072, "kv_cache_type": "f16", "home": [0], "vram_mb": 30000, "host_ram_mb": 8000,
  "cache_ram_mb": 16384, "min_replicas": 0, "max_replicas": 1, "idle_ttl_s": 600, "native_ctx": 262144 }
```

and on the standard model `"long_context_model": "qwen3.8-27b-long"`. It loads on demand (8 s from page cache),
takes one 128k request at full f16 speed, and leaves after 10 idle minutes.

## Demonstration on the production server

Harness CLI (`moonpie-agent`) against the live `qwen3.8-27b` (thinking off, `--permission-mode bypass`, a fresh git
repository each time), on 24 November 2026. The server ran the previous release, so its pool scaled out on queue
depth only (the pre-warming above was not deployed yet); the pool was sampled every 3 s.

| Task | Mode | Wall time | Workers | Tests at the end | Pool |
|---|---|---|---|---|---|
| 4 modules + index/README (5 parts, the 5th depends on the others) | one agent | 165 s | 1 | 39 pass | 1 replica |
| same | `--swarm always` | 410 s | 5 + integrator | 45 pass | 1 replica, 4/4 slots busy (no queue, so no scale-out) |
| 8 independent modules | one agent | 650 s | 1 | 61 pass | 1 replica |
| same | `--swarm always --max-parallel 8` | **380 s** (1.7× faster) | 8 + integrator | 94 pass | queue 4 deep after 30 s → second replica on GPU 1 loaded in 9 s, 8/8 slots busy over GPUs 0 and 1; the card went back to a user's request for the uncensored model 90 s after the swarm |
| 3 shape modules with a shared convention | `--orchestrator` (coordinator + workers) | 248 s | 3 + a check worker | 23 pass | 1 replica |

What it shows: for a small task, one agent is faster: four workers share one replica's four slots (each stream
slower), each worker explores the repository again, and the dependent part and the integrator add a serial tail. A
task with eight independent parts, enough to fill two replicas, finished 1.7× faster. With this release the pool
starts the second replica when the swarm starts instead of after the queue forms, and `auto` mode leaves the small
case to one agent. In the orchestrator run the coordinator wrote the shared convention ("negative length"
RangeError) to the notes before briefing, each worker read it, and the coordinator started a fourth worker to run the
whole test suite before answering.

## Limits and known gaps

- Pre-warming needs the client to send the swarm headers; the harness does for every worker (`X-MoonPie-Swarm` =
  the swarm id, size = its concurrency). A server without the capacity endpoint (older versions) is treated as
  "capacity unknown": the owner's limit applies.
- `bash` writes are not covered by file locks; use worktrees when workers run formatters or code generators.
- Untracked files in the main tree are not visible in worktrees.
- The web Agents page offers the team choice when starting a session; a session with workers shows a tab strip
  (coordinator, one tab per worker with a live status dot and unread count, messages). A worker tab shows that
  worker's conversation with its tool cards and the brief it got, and writes to it directly
  (`POST /api/sessions/{id}/workers/{worker}/messages`). The board, notes and full context views are in the
  desktop app.
