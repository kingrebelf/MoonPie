# Agents and projects on the server

Moon-Pie can run coding agents on the server itself. An agent works in a **project** (a directory on the
server), talks to the model through the same queue as every other request, and runs its commands inside a
sandbox. This page explains the pieces and shows the HTTP calls. The desktop app uses exactly these routes.

Sources: `apps/server/src/agents/`, `packages/shared/src/agents.ts` (the request and response shapes) and
`packages/harness/README.md` (the agent engine). The route list is in
[API.md](API.md#projects-sessions-fleets-workspace); settings are in
[CONFIGURATION.md](CONFIGURATION.md#agents).

To run an agent task by itself at set times (once, every few minutes, daily, weekly, monthly, cron), see
[SCHEDULES.md](SCHEDULES.md).

All examples on this page were run against a test server with a small local model and the bubblewrap sandbox;
the outputs shown are real, shortened where marked with `...`.

```sh
export MOONPIE_URL=http://127.0.0.1:7700
export KEY=mp_...        # a key with the scopes llm, agents, projects
```

```sh
apps/server/bin/moonpie-server create-key --name agent --scopes llm,agents,projects --max-concurrent 2
```

## Swarm and orchestrator sessions

`POST /api/projects/{id}/sessions` also takes `type: "orchestrator"` (a coordinator that talks with you and runs
worker sessions), `swarm: { mode: "auto" | "always", max_sessions }` (split big tasks over parallel workers),
`orchestrator_model` and `worker_model`. Worker events arrive in the session's stream as `worker_event`,
`worker_updated`, `orchestrator_message` and the like; worker approvals join `pending_permissions`; and
`POST /api/sessions/{id}/workers/{worker}/messages` `{ "text": ... }` writes to one worker. See [SWARM.md](SWARM.md).

```sh
curl -s -X POST $MOONPIE_URL/api/projects/$PROJECT/sessions -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"type": "orchestrator", "worker_model": "qwen3.8-27b", "prompt": "Write tests for the three modules in src/"}'
```

## The pieces

| Piece | What it is |
|---|---|
| **Project** | A named workspace directory under `$MOONPIE_HOME/projects/<id>/`. Empty, from a built-in template, or cloned from a public https git URL |
| **Session** | One agent conversation bound to a project. The agent loop (`@moonpie/harness`) runs inside the server |
| **Fleet** | Many sessions started together with a concurrency limit, for batch work |
| **Workspace** | A remote-control endpoint of a project: the desktop app runs the agent loop on your computer while its file and command tools act on the server project |
| **Sandbox** | Where every command of an agent runs: bubblewrap, with the project directory as the only writable place |

Scopes: `projects` for the project and file routes and the workspace; `agents` for sessions, fleets and
`/api/agents/info`. The agent's model calls also need the key to be allowed to use the model (`llm` scope,
`models` allow-list).

These routes are on `full` listeners. They are also on `public-api` listeners only when
`agents.expose_public_api` is true (needs a restart).

## What this server offers

```
$ curl -s $MOONPIE_URL/api/agents/info -H "Authorization: Bearer $KEY"
{"sandbox":{"backend":"bubblewrap","secure":true,"exec_available":true,"cgroup_limits":true,"network_modes":["none","egress"],
  "detail":"bubblewrap: commands see a read-only system and the project directory only; own pid, ipc, uts and user namespaces; outbound HTTP(S) to public addresses only, through the guarded proxy; rlimits and cgroup quotas."},
 "policy":{"max_mode":"auto","default_mode":"ask","max_turns":0,"max_concurrent":4,"max_projects":20,
  "project_max_bytes":1073741824,"project_max_files":20000,"max_file_bytes":52428800,"fleet_max_tasks":200,
  "fleet_max_concurrency":8,"git_clone":true,"web_tools":false},
 "tools":["bash","bash_output","kill_bash","read","write","edit","multi_edit","glob","grep","ls","todo_write","memory","skill","agent","batch","ask_user"],
 "templates":[{"id":"blank",...},{"id":"node-script",...},{"id":"python-script",...}],
 "running":{"mine":0,"server":0}}
```

Read this first: it tells you whether commands can run (`exec_available`), whether the sandbox is the secure one
(`secure`), the highest permission mode this key may use (`policy.max_mode`), and which tools an agent gets.

## Projects

### Create

Body: `name`, and optionally `description`, `template` **or** `git: {url, shallow?, branch?}`, `network`
(`none`, `egress`, `host`), `shared_with` (key ids).

```
$ curl -s $MOONPIE_URL/api/projects -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
    -d '{"name":"demo","template":"node-script","network":"none"}'
{"id":"prj_d5uibj9em1p4djkt","name":"demo","description":"","origin":{"type":"template","template":"node-script"},
 "created_by":"key:3716muzi","created_at":1795445132.098,"updated_at":1795445132.098,"owner":"key:3716muzi","shared_with":[],
 "network":"none","size_bytes":854,"file_count":7,"over_quota":false,"quota":{"max_bytes":1073741824,"max_files":20000},
 "session_count":0,"mcp_servers":[],"deleted_at":null}                                                    # 201
```

Templates: `blank` (a `MOONPIE.md` for project instructions), `node-script`, `python-script`
(`GET /api/projects/templates`).

From git: `{"name": "repo", "git": {"url": "https://github.com/owner/repo"}}`. Only `https://` URLs of public
hosts, without credentials; the clone runs inside the sandbox behind the egress proxy; shallow by default.
`agents.projects.git.allowed_hosts` can restrict the hosts. Without a working sandbox a clone answers 503.

Status: the git path was not run for this page.

### Who sees a project

A project belongs to the key (or signed-in user) that created it. `shared_with` lists other key ids that may use
it. Owner sessions and keys with `admin` see everything. A project you may not see answers **404**, never 403.
Taking a key out of `shared_with` cuts it off at once: its sessions in the project answer 404 (their event streams
and WebSockets close), a run it had going is interrupted ("the project is no longer shared with this credential"),
queued fleet tasks fail and `POST /api/fleets/{id}/retry` answers 403.
(A key without the `projects` scope gets 403 `scope_denied` before that check; verified.)

### Files

```
$ curl -s "$MOONPIE_URL/api/projects/prj_d5uibj9em1p4djkt/tree" -H "Authorization: Bearer $KEY"
{"path":"","name":"","type":"dir","size":0,"modified_at":...,"children":[
  {"path":".moonpie","name":".moonpie","type":"dir",...,"children":[{"path":".moonpie/sessions",...}]},
  {"path":".gitignore","name":".gitignore","type":"file","size":14,...},
  {"path":"MOONPIE.md","name":"MOONPIE.md","type":"file","size":316,...}, ...]}

$ curl -s -X PUT "$MOONPIE_URL/api/projects/prj_d5uibj9em1p4djkt/files/notes/todo.txt" \
    -H "Authorization: Bearer $KEY" -H 'Content-Type: text/plain' --data-binary 'buy milk'
{"path":"notes/todo.txt","size":8,"created":true}                                                         # 201

$ curl -s "$MOONPIE_URL/api/projects/prj_d5uibj9em1p4djkt/files/notes/todo.txt" -H "Authorization: Bearer $KEY"
{"path":"notes/todo.txt","size":8,"binary":false,"encoding":"utf8","content":"buy milk","truncated":false,
 "language":"text","modified_at":1795445132.2173789}
```

| Call | Notes |
|---|---|
| `GET .../tree?path=&depth=` | Default depth 2 |
| `GET .../files/{path}` | JSON with the content; `?raw=1` streams the bytes as a download. Text over `agents.projects.max_inline_bytes` comes back `truncated` |
| `PUT .../files/{path}` | Raw body, or JSON `{content, encoding}` with `Content-Type: application/json`. Parent directories are created. 201 when the file is new |
| `DELETE .../files/{path}` | `?recursive=1` for a directory |
| `POST .../upload?path=` | Body = a zip, extracted below `path` |
| `GET .../archive` | The project as a zip (no links; no session logs unless `?sessions=1`), streamed; at most `max_bytes` (and 1 GB) of files, 413 above; one archive per credential at a time (429 with `Retry-After`) |

Paths cannot leave the project: `..`, absolute paths and symlinks that point outside are refused.
`.moonpie/sessions` (transcripts) cannot be written through the API.

Quotas per project: `agents.projects.max_bytes` (1 GiB), `max_files` (20,000), `max_file_bytes` (50 MiB per
file); `max_per_key` projects per key (20). A project over its quota shows `over_quota: true`; writes and
commands are refused until files are removed.

### Change, delete, restore

`PATCH /api/projects/{id}` takes `name`, `description`, `shared_with`, `network`, `mcp_servers`. Only the owner
or an admin may patch or delete. `DELETE` moves the project to the trash, where it stays
`agents.projects.trash_retention_days` (7); `GET /api/projects?trash=1` lists the trash and
`POST /api/projects/{id}/restore` brings a project back.

## Sessions

A session is one conversation with an agent in one project.

### Start one

Body, all optional: `title`, `model` (default: the server's default model), `permission_mode`, `system_prompt`
(appended to the agent's own), `tools` (an allow-list of tool names), `max_turns`, `max_tokens` (per model
response), `token_budget` (for the whole session), `prompt` (the first message; the run starts at once).

```
$ curl -s "$MOONPIE_URL/api/projects/prj_d5uibj9em1p4djkt/sessions" -H "Authorization: Bearer $KEY" \
    -H 'Content-Type: application/json' \
    -d '{"title":"first","permission_mode":"auto","max_turns":6,"prompt":"Create a file hello.txt containing the word hi, then stop."}'
{"id":"ses_fy7j8lsigl1qali04d","project_id":"prj_d5uibj9em1p4djkt","state":"running","model":"small","title":"first",
 "fleet_id":null,"owner":"key:3716muzi","permission_mode":"auto","archived":false,"message_count":0,
 "usage":{"prompt_tokens":0,"completion_tokens":0,"cached_tokens":0,"total_tokens":0,"requests":0},"turns":0,"tool_calls":0,
 "error":null,"last_seq":2,"loaded":true,"pending_permissions":[],"pending_questions":[],
 "sandbox":{"backend":"bubblewrap","secure":true,"network":"none"},
 "options":{"system_prompt":null,"tools":null,"max_turns":6,"max_tokens":null,"token_budget":null}}       # 201
```

A few seconds later:

```
$ curl -s $MOONPIE_URL/api/sessions/ses_fy7j8lsigl1qali04d -H "Authorization: Bearer $KEY"
{..., "state":"finished","turns":2,"tool_calls":1,
 "usage":{"prompt_tokens":7893,"completion_tokens":98,"cached_tokens":3876,"total_tokens":7991,"requests":2}, "last_seq":76, ...}
```

and `hello.txt` is in the project tree.

### States

```
idle → queued → running ⇄ awaiting_permission | awaiting_input → finished | failed | interrupted
```

`queued` means the session waits for an agent slot (see [Limits](#limits)). `awaiting_permission` and
`awaiting_input` mean it waits for you: the open requests are in `pending_permissions` and `pending_questions`.

### Talk to it

```
$ curl -s "$MOONPIE_URL/api/sessions/ses_fy7j8lsigl1qali04d/messages" -H "Authorization: Bearer $KEY" \
    -H 'Content-Type: application/json' -d '{"text":"Now run: ls -la"}'
{"delivery":"started","session":{...,"state":"running",...}}                                             # 202
```

A message to a session that is not running starts a run (`"delivery": "started"`). A message to a running
session **steers** it (`"steered"`): the agent sees it at its next step. Images: `images: [{mime_type, data}]`
(base64, up to 8).

| Call | Use |
|---|---|
| `POST /api/sessions/{id}/interrupt` | Stop the current run |
| `PATCH /api/sessions/{id}` | `{title?, archived?, permission_mode?}` |
| `DELETE /api/sessions/{id}` | Delete the session and its transcript |
| `GET /api/sessions/{id}/transcript` | `{session, messages, todos}` |
| `GET /api/sessions/{id}/context` | The context meter: tokens in context and their estimated split, the compaction point, environment, MCP servers ([API.md](API.md#session-context)) |
| `GET /api/sessions/{id}/checkpoints` | The turns whose file changes can be reverted |
| `POST /api/sessions/{id}/checkpoints/revert` | `{turn_id}` or `{all: true}`: undo the agent's file edits ([AGENT-UNDO.md](AGENT-UNDO.md)) |
| `GET /api/sessions?project_id=&fleet_id=&archived=` | Your sessions (admins: all) |

In the web UI and the desktop app, the ring beside a session's stats (by the composer on the desktop) is the
**context meter**: how full the agent's context window is, turning amber close to the compaction point and red at
it. Clicking it opens the **session info panel** on Context: a Claude-style breakdown (messages, system tools, MCP
tools, system prompt, skills, instruction files, memory, autocompact buffer, free space), plus Environment (project,
folder, git branch, sandbox, mode and its cap, model), Connectors (the project's MCP servers and their state) and
Outputs (files the agent wrote or edited, and media it made; click to open). The panel hides with its header button
or Ctrl+. (Cmd+. on a Mac), each section folds on its own, and both are remembered per user.

**Find in this session** (Ctrl+F or the search button in the header; web and desktop): every word you type must be in
a turn for it to match; Enter and Shift+Enter jump between matching turns, the others are dimmed (or hidden with
*Only matching*). Narrow it to your messages, the answers or tool calls, to one tool, or to turns that touched one
file. Ctrl+F again inside the find field opens the browser's own find. The web chat has the same bar (Ctrl+F, or
*Find in this chat* in the chat menu).

Anyone who can see a project can read its sessions. Only a session's owner (or an admin) can message, interrupt,
approve, rename or delete it, because its model calls are charged to that owner. The same goes for **Revert this
turn**, which puts back the files a turn changed and deletes the ones it created, and refuses (changing nothing)
when a file changed since; see [AGENT-UNDO.md](AGENT-UNDO.md).

## Events and streaming

`GET /api/sessions/{id}/events` is a server-sent event stream. Each message has `id: <seq>`, `event: <kind>` and
a JSON `data` line:

```
: connected
event: session
data: {"seq":5,"time":1795445132332,"session_id":"ses_fy7j8lsigl1qali04d","kind":"session","session":{...}}

id: 6
event: agent
data: {"seq":6,"time":1795445132902,"session_id":"ses_...","kind":"agent","event":{"id":"evt_...","seq":4,"ts":1795445132902,"agentId":"agt_...","type":"...", ...}}
...
id: 75
event: run
data: {"seq":75,"time":1795445135220,"session_id":"ses_...","kind":"run","run":{"status":"completed",
       "final_text":"Created hello.txt containing \"hi\".","turns":2,"usage":{...},"error":null}}
```

| `event` | Meaning |
|---|---|
| `session` | The session object changed (state, pending approvals, title). The first message of every subscription is a snapshot of it with no `id`, so it never moves your cursor |
| `agent` | A raw agent event in `event`. Its `type` is one of the harness events |
| `run` | A run ended: `status`, `final_text`, `turns`, `usage`, `error` |

Agent event types seen in the run above (counts from a replay of that session): `user_message` 1, `turn_started`
2, `status_changed` 6, `queue_position` 2, `thinking_delta` 48, `text_delta` 7, `usage` 2, `message_done` 2,
`tool_call_started` 1, `tool_call_finished` 1. The full list with payloads (`permission_requested`, `ask_user`,
`todo_updated`, `context_compacted`, `subagent_started`, `mcp_status`, `error`, ...) is in
`packages/harness/README.md`, "Events".

**Reconnecting.** `seq` only increases. Send `Last-Event-ID: N` (browsers do this by themselves) or `?after=N` to
get everything after `N`:

- While the session is loaded in memory, the replay includes text and thinking deltas (the last
  `agents.sessions.event_buffer` events).
- After the session was unloaded, or after a server restart, the replay comes from the session's event log, which
  holds everything except `text_delta`, `thinking_delta` and `tool_call_progress`. `message_done` carries the
  full text, so nothing is lost.
- `?after=0` replays the whole session, as far as the log still holds it.
- The log is bounded (see [The event log](#the-event-log)). If your cursor is older than the oldest event kept,
  the first `session` snapshot carries `replay_truncated_through: N`: events up to `N` are gone, and the replay
  starts with the oldest event that is left. Treat it as "reload the transcript" (`GET
  /api/sessions/{id}/transcript`), then follow the stream.

After a crash `seq` jumps to the next multiple of 1,000,000 so an id is never used twice.

**WebSocket.** `WS /api/sessions/{id}/ws` (`?after=N`) sends the same objects as JSON frames and accepts
commands: `{op: "message" | "interrupt" | "permission" | "question" | "ping", ref?, ...}`, each answered by
`{kind: "ack", ref, ok, error?}`. Auth as for HTTP, or the subprotocols `["moonpie", "moonpie-key.<key>"]` where
headers cannot be set.

**Revoked credentials.** An open event stream or WebSocket re-checks its credential on every frame it receives
and every 15 seconds: when the key was deleted, disabled or expired, a key above it was revoked, its scope was
removed, the login session ended or the session is no longer visible to it, the stream ends (a WebSocket closes
with code `4401`). The remote workspace also re-reads the mode cap, so a cap lowered below `auto` stops commands
on an open socket at once.

Status: the WebSocket was not exercised for this page.

**Stream caps.** An open event stream or WebSocket takes a slot. One API key or signed-in user may hold
`settings.limits.streams_per_credential` (32) open at once, one client address `settings.limits.streams_per_ip`
(64; an IPv6 /64 counts as one address); `0` means unlimited, and both apply without a restart. Counted here:
`GET /api/sessions/{id}/events`, `GET /api/fleets/{id}/events`, `WS /api/sessions/{id}/ws` and
`WS /api/projects/{id}/workspace` (other streams of the server, such as the monitor's, share the same count).
Over the cap the stream is refused before it opens:

```
HTTP/1.1 429
Retry-After: 5
{"error":{"code":"rate_limited","message":"too many streams are open with this credential (limit 32); close one and try again"}}
```

(The shape is from the code, `apps/server/src/ratelimit/streams.ts`; it was not captured from a run. The
per-address message reads `too many streams are open from this address (limit 64); close one and try again`.)
A WebSocket gets this as a plain HTTP 429 answer instead of the upgrade. The slot is given back when the
connection closes. A client that follows many sessions should close streams it no longer shows, or follow a
fleet through its single `GET /api/fleets/{id}/events` stream instead of one stream per task.

## Permission modes and caps

| Mode | What the agent may do without asking |
|---|---|
| `plan` | Only look: read inside the project, search, and run read-only commands. Edits, other commands and MCP tools that change data are refused. The agent ends with a plan for you to approve; approving switches the session to `auto` or `ask`. See [Plan mode](PLAN-MODE.md) |
| `ask` | Read inside the project, and run read-only commands that stay in it (`ls`, `git status`, `grep`). Every write, other command and network action asks first |
| `auto` | Also edit files in the project and run commands the shell classifier rates as safe or confined to the workspace (builds, tests). Still asks for anything destructive, privileged, network-facing, outside the project, or unknown |
| `bypass` | Never asks. Deny rules (`agents.sessions.deny_rules`: by default writing git hooks, git config and `.moonpie/`) still apply |

The classifier is a convenience for reducing prompts, not a security boundary. On the server the boundary is the
sandbox.

**Caps.** Modes are ordered `plan` < `ask` < `auto` < `bypass`. `agents.sessions.max_mode` (default `auto`) is the highest mode any credential may use;
`agents.sessions.key_max_mode` sets a cap per key id (it wins in either direction). A session without a mode
gets `agents.sessions.default_mode` (`ask`). A request above the cap is refused, not lowered (but a cap lowered
after a session or fleet was made lowers that session's mode when its next run starts):

```
$ curl -s "$MOONPIE_URL/api/projects/prj_d5uibj9em1p4djkt/sessions" -H "Authorization: Bearer $KEY" \
    -H 'Content-Type: application/json' -d '{"permission_mode":"bypass"}'
{"error":{"code":"forbidden","message":"permission mode \"bypass\" is not allowed for this credential; the highest it may use is \"auto\" (agents.sessions.max_mode / key_max_mode)"}}     # 403
```

So `bypass` exists only where the owner configured it:

```json
"agents": { "sessions": { "key_max_mode": { "3716muzi": "bypass" } } }
```

**Approvals.** When the agent needs permission the session goes to `awaiting_permission`, a
`permission_requested` event carries `requestId`, the tool, a summary and a suggested rule, and the request is
listed in `pending_permissions`. Answer it:

```sh
curl -s "$MOONPIE_URL/api/sessions/$SID/permissions/$REQ" -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' -d '{"decision": "allow_once"}'
```

`decision` is `allow_once`, `allow_always` or `deny`. With `allow_always`, `scope` (`session` or `persistent`)
and `rule` (for example `bash(npm test:*)`) say what to remember; persistent rules are saved per owner, never
shared between keys. With `deny`, `feedback` is passed to the model.

`rule` must be the request's `suggested_rule` or a narrowing of it for the same tool (`bash(git status:*)` →
`bash(git status --short)`, `edit(src/**)` → `edit(src/lib/**)`, `web_fetch(domain:example.com)` →
`web_fetch(domain:api.example.com)`). Anything else (`*`, a bare `bash`, `mcp__*`, another tool, a wider pattern),
a request without a suggested rule, and `schedule_task` (which always asks) is allowed once and nothing is saved;
the session gets an `error` event that says so. Saved rules never let `schedule_task` through; only the admin's own
configured rules can.

The `memory` tool's `write`, `update` and `delete` ask in `ask` mode like any other change, and run without asking
in `auto`. Deny and ask rules for paths match the path as written and the path it really leads to (through
symlinks, including a directory link for a file that does not exist yet); either one is enough.

A question from the agent (`ask_user`) works the same way: state `awaiting_input`, then
`POST /api/sessions/{id}/questions/{reqId}` with `{"answer": "...", "cancelled"?: true}`.

A plan in plan mode arrives the same way, as a pending question with `"kind": "plan"` whose `question` is the
plan in Markdown. Answer `approve:auto` or `approve:ask` (optionally followed by a newline and your edited plan),
or `revise` followed by a newline and what should change. Details: [Plan mode](PLAN-MODE.md).

A run that waits longer than `agents.sessions.awaiting_timeout_s` (1 hour) for an approval or an answer is
interrupted, so it cannot hold an agent slot for ever.

Status: the approval and question routes were not exercised for this page (the test runs used `auto` mode and
needed no approval).

## Tools

A server-side agent gets the harness's built-in tools, except `computer`, which is never available on the
server.

| Tool | What it does | On the server |
|---|---|---|
| `bash`, `bash_output`, `kill_bash` | Run a command, read a background process's output, stop it | Inside the sandbox. Offered only when commands can run |
| `read`, `write`, `edit`, `multi_edit`, `glob`, `grep`, `ls` | File work | In the server process, confined to the project. They never run commands |
| `web_fetch`, `web_search` | Fetch a public page; search | Only when `settings.web_tools.enabled` is true. Backed by the server's guarded fetch and search provider |
| `todo_write` | The agent's task list (`todo_updated` events; `todos` in the transcript) | |
| `memory` | Read and write memories | See below |
| `skill` | Load a skill's instructions | See below |
| `agent`, `batch` | Run one or several sub-agents and collect their reports | Sub-agents share the session's permissions and count as its model calls |
| `ask_user` | Ask you a question | Not given to fleet tasks |
| `notify_me` | Message you on your linked chat apps | See [Notifications and schedules from agents](#notifications-and-schedules-from-agents) |
| `schedule_task` | Draft a scheduled task (always needs your approval) | Not given to fleet tasks, scheduled runs or sub-agents |
| `run_recipe`, `list_recipes` | Run one of your [recipes](RECIPES.md) with its blank filled in and wait for it; list them | Server sessions only. Uses your scopes, quota and queue class; off by default for webhook-started runs |
| `ask_frontier_agent` | Hand a task to Claude Code, Codex or Antigravity running on the server with the owner's own subscription | Only for credentials that may use the [frontier CLIs](FRONTIER-CLIS.md); Gemini refuses it on a personal plan |
| `mcp__<server>__<tool>` | Tools of the project's MCP servers | See below |

`tools` on a session is an allow-list: `{"tools": ["read", "grep", "ls"]}` gives a read-only agent.

### Notifications and schedules from agents

Agents can tell you when something is done and set up work for later.

**`notify_me`** sends a short message (`text`, optional `title`, `level`: `info`, `success` or `failure`) to the chat
apps linked to the session's owner (Telegram, Discord, Slack, Matrix; see [CHANNELS.md](CHANNELS.md)). A session that
runs as a key with no chat of its own reaches the chats of the user who made the key, as scheduled tasks do, unless
`channels.notify_key_creator` is off.

- In `ask` mode it asks first; in `auto` mode it is allowed (it only ever reaches your own chats).
- One session may send at most 10 messages, its sub-agents included, so a looping model cannot flood your phone.
- With no linked chat (or the channels module off) nothing is sent and the agent is told so.
- Every message is in the audit log as `channel.notify` with `via: "agent"` and the session id.
- Incognito sessions never get the tool.

**`schedule_task`** drafts a scheduled task ([SCHEDULES.md](SCHEDULES.md)): a name, the prompt to run, and the timing
as simple fields (`when`: `once` with `at`, `interval` with `every` and `unit`, `daily` with `times` and optional
`days`, `weekly` with `days` and `times`, `monthly` with `day_of_month` and `times`, or `cron`), plus optional
`timezone`, `max_runs`, `notify` (`always` by default) and `permission_mode` (`ask` or `auto`).

- It **always asks you**, in `ask` and in `auto` mode, and "Always allow" is not offered. Only `bypass` mode or an
  allow rule you wrote yourself (`schedule_task` or `schedule_task(<name>)`) lets it through without a prompt. A deny
  rule `schedule_task` turns it off.
- The approval prompt and the tool card show the plan in plain English: "Every weekday at 09:00 (UTC)", where it
  runs, when you will hear about it, and the prompt.
- On the server the schedule is created as the session's owner, in the session's project, with its model and tool
  allow-list, through the same checks as `POST /api/schedules` (quota, minimum interval, model and mode caps). Its
  permission mode is at most the session's current one and never `bypass`. Audited as `schedule.create` with
  `via: "agent"`.
- Fleet tasks, scheduled runs and sub-agents never get the tool: a scheduled run cannot schedule more runs.
- With `schedules.enabled` off the tool answers that scheduling is off.
`agent` and `batch` can hand a task to a named **sub-agent profile** (`profile`): the built-ins `reviewer`
(read-only), `researcher` (web, read-only) and `coder`, plus the ones in `agents.sessions.profiles`. A profile has its
own model, tool allow-list, permission cap, instructions and turn limit, and only ever narrows what the session has.
`GET /api/agents/info` lists them as `agent_profiles`. See [AGENT-PROFILES.md](AGENT-PROFILES.md).

### Media tools

Sessions also get the **media tools** when the server has generators installed and the session's owner key holds
their scopes (`images`, `3d`, `sound`, `video`, `voice`, `render`). Which tools exist, and the ranges and choices in their
schemas, come from [`GET /v1/capabilities`](API.md#capabilities): nothing is offered that is not installed or not
allowed. The same tools run in the desktop app (over HTTP with its key) and in the harness CLI.

| Tool | Makes | Main arguments |
|---|---|---|
| `list_media_capabilities` | What is installed, loaded or cold, and the limits | |
| `generate_image` | PNGs in `media/image/` | `prompt`, `aspect` (1:1, 16:9, 9:16, 4:3, 3:4, 3:2, 2:3), `size` (small 768 / medium 1024 / large 1536), `steps`, `seed`, `variations` (1-4), `references` (up to 4 paths or job ids), `name` |
| `edit_image` | An edited copy in `media/image/` | `image`, `prompt`, `references`; keeps the size unless `aspect`/`size` are given |
| `remove_background` | A transparent PNG in `media/cutout/` | `image` |
| `upscale_image` | A 2x/4x/8x bigger PNG in `media/image/` (Real-ESRGAN, long side up to 8192 px, sources up to 4096 px, transparency kept), or at `output` | `image`, `scale` (2, 4 default, 8), `output` (a workspace path to write to, e.g. for batches of textures), `name` |
| `image_to_3d` | A GLB in `media/3d/` (+ `formats`: obj, fbx, stl, ...) | `image` (cut out first when it has no transparency), `quality` (fast, standard, high), `engine` (when Pixal3D is installed), `seed` |
| `generate_sound` | WAV/MP3/OGG/FLAC in `media/sound/` | `prompt`, `seconds`, `engine` (when both MOSS and Stable Audio 3 are installed), `format`, `variations`, `negative_prompt` |
| `generate_music` | Songs (WAV, or FLAC/MP3/OGG when the sound model is installed) in `media/music/`, with the engine's licence in the result | `prompt` (style), `lyrics` (with `[Verse]`/`[Chorus]` tags), `instrumental`, `engine` (`ace` = ACE-Step 1.5 XL, MIT, commercial use OK, up to 600 s, the default; `levo` = LeVo 2, personal/research/education use only, up to 270 s, needs lyrics), `vocal`, `seconds`, `bpm`, `key`, `time_signature`, `reference` (an audio path or `snd_`/`mus_` job id), `format`, `variations`, `seed`; with the voice-swap model also `singer_voice` (a cloned voice of the owner's library, by id or name), `voice_similarity` (0-1), `voice_pitch` (`auto` or -12..12), `voice_quality` (fast, high) |
| `voice_swap` | The song sung again in a cloned voice, in `media/music/`, with the first song's licence | `song` (the `mus_` job id of a finished song), `voice` (a cloned voice, id or name), `similarity`, `pitch`, `quality`, `format`, `name` |
| `generate_speech` | MP3/WAV/... in `media/speech/` | `text`, `voice` (a built-in id like `af_heart`, or a voice of the owner's library by id or name), `format`, `speed`, `engine` (kokoro, chatterbox, chatterbox_mtl, cosyvoice, indextts) |
| `list_voices` | Nothing (text only): the owner's voice library (clones, blends) and the built-in voices by language | `show` (all, library, builtin), `language` |
| `generate_video` | MP4 + poster in `media/video/` | `prompt`, `image` (start frame), `keyframes`, `references`, `aspect`, `resolution` (480p, 720p), `seconds` (1-5), `quality` (fast, quality) |
| `add_sound_to_video` | The clip with sound, as a new MP4 in `media/video/` (the original clip is unchanged) | `video` (the `vid_` job id of a finished video), `cues` (optional: your own `{description, start, end, engine?, gain_db?}`; without them the server looks at the clip and uses the cues it proposes), `name`. Needs the `video` and `sound` scopes. [FOLEY.md](FOLEY.md) |
| `render_scene` | A picture (`image.png`, `.jpg` or `.exr`), or `video.mp4` and `frames.zip`, in `media/render/` | `script` or `script_file` (Blender Python that builds the scene), `blend_file`, `mode` (still, animation), `format`, `frame`, `frame_start`, `frame_end`, `width`, `height`, `samples`, `fps`, `gpus` (1 to the server's maximum), `preview`, `transparent`, `seed`. Needs the `render` scope. [RENDER.md](RENDER.md) |
| `decide` | Nothing (text only): yes/no, pick-one and score answers about a text from OpenJev (`POST /v1/decisions`, scope `decisions`), in about 0.1 s | `state`, `questions` (`{name: {type, instructions, criteria}}`, up to 32) |

Inputs are workspace paths or job ids of earlier results. How they behave:

- **Permissions**: each is a `write` for the permission engine (it writes into the workspace; it also uses the
  server). In `ask` mode the prompt says what will be made and roughly how long it takes, e.g. *Generate a 5 s 480p
  video: 'a moon pie …' (~8 min on 2 GPUs, model loads first)*; `auto` allows them inside the workspace.
- **Long jobs**: the tool submits, follows the job (`tool_call_progress` with `data: MediaProgressData`: stage,
  progress, queue position, "Loading the video model on 2 GPUs, ~4 min"), and cancels the server job when the run is
  interrupted. A failed job is an error result with the server's reason.
- **Results**: the files are written through the session's environment (on the server: the sandbox's file layer and
  the project quota). The result text lists paths, sizes and job ids; image results are also attached as pictures
  for models with vision. `tool_call_finished.meta.media` (`MediaResultMeta`) is what the web and desktop cards show.
- **Accounting**: on the server the tools call the generators in process as the session's owner: the same scopes,
  daily job quota, `max_active`, queue class (fleets `batch`) and usage records as the HTTP routes.
- **Settings**: the built-in skill `media-studio` teaches the model to choose drafts or finals from the request,
  aspect by use, sound length by kind, and the chains (picture → cut-out → 3D → GLB, + a matching sound).

- **Voices and singing**: an agent can use the same voices as the Studio. `list_voices` shows the owner's voice
  library (only their own voices and shared ones, never another user's) and the built-in voices. `generate_speech`
  takes a library voice by id or by its name ("read it in Grandad's voice"); a cloned voice is spoken by Chatterbox
  unless another cloning engine is asked for, and an engine that cannot speak the voice is refused before anything
  is sent. When the server has the voice-swap model (Seed-VC), `generate_music` with `singer_voice` first makes the
  song, then sings each take again in that cloned voice (`POST /v1/music/voice`) and saves both; if the second step
  fails the song is kept and the result says why. `voice_swap` does the second step on any finished song of the
  owner's. A sung song keeps the licence of the song it came from; only use voices you have the right to use.

`tools` (the allow-list) applies to the media tools too.

## Memory, instructions and skills

- **Project instructions**: `MOONPIE.md` in the project (falling back to `AGENTS.md`, then `CLAUDE.md`) is put
  into the agent's system prompt. The templates create one. Write there what every session should know: how to
  build, what not to touch.
- **Memory** is plain Markdown files with a small header (`name`, `description`, `type`). Project memory lives in
  the project at `.moonpie/memory/`; global memory lives per owner under `$MOONPIE_HOME/agents/owners/<key or
  user>/` and is never shared between keys. The index of both is given to the agent at the start of each run
  (most relevant first when it is too long); the `memory` tool lists, searches, reads and changes them. The owner's
  global memory is also reachable over `/api/agents/memory*`, which the desktop app uses to sync its own global
  memory: [MEMORY-SYNC.md](MEMORY-SYNC.md). The web app's Memory page shows and edits it, the web chat sends it with
  ordinary chats, and it can be exported or imported from ChatGPT, Claude and others:
  [MEMORY-IMPORT-EXPORT.md](MEMORY-IMPORT-EXPORT.md).
- **Memory and recall** (`agents.memory`): before compaction the agent gets one memory-only turn to save what it
  learned; memories can carry `valid_until` and `superseded_by` and are then left out of the index once old; the
  tool warns before saving a near-duplicate; and its `recall` action searches the words of the owner's own past
  sessions of the project (an SQLite FTS5 index; never other keys' or incognito sessions). Optional embedding
  search is off by default. See [MEMORY-RECALL.md](MEMORY-RECALL.md).
- **Skills** are folders with a `SKILL.md` (frontmatter `name`, `description`; the body is the instructions).
  Sources, later ones overriding earlier ones by name: the harness's built-in skills (`code-review`,
  `git-commit`, `debug-systematically`), global skills in `$MOONPIE_HOME/skills/` (for every server-side agent),
  project skills in `<project>/.moonpie/skills/`. A project skill never replaces a built-in (or host) skill of the
  same name: it arrives with a clone or a zip, so it is skipped and the session shows a warning
  (`skill_shadowed`). Names and descriptions are listed to the agent; the `skill` tool loads one.
- **Global memory** goes into the system prompt of every later session of its owner, so the `memory` tool's
  writes with `scope: "global"` ask in `auto` mode too (only `bypass` or an allow rule `memory(global)` skips the
  question), and the tool keeps the same limits as the memory API (name, description, size, count).

Note: inside the sandbox `.moonpie` is read-only for commands, so project memory and skills are changed through
the `memory` tool and the file API, not by shell commands.

## MCP servers

Set them on the project:

```sh
curl -s -X PATCH "$MOONPIE_URL/api/projects/$PROJECT" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{
  "mcp_servers": [
    {"name": "files", "transport": "stdio", "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]},
    {"name": "tracker", "transport": "http", "url": "https://mcp.example.com/mcp", "headers": {"authorization": "Bearer ..."}}
  ]}'
```

- A **stdio** server is started inside the project's sandbox, with the project directory as its working
  directory and none of the server process's environment, and not at all when there is no secure sandbox. It
  runs its command without a prompt, so it does not start for a credential whose mode cap is below `auto`, and
  such a credential may not add or change one (403); it may keep or remove the ones there are. The project's
  quota covers it: it gets the file-size limit of a command, it is stopped when a measurement finds the project
  over quota, and it does not start in a project over quota. A server that does not start is reported by an
  `mcp_status` event with `state: "failed"` and the reason.
- An **http** server's URL must resolve to a public address.
- `env` and `headers` values are sealed with the server's master key and read back as `***`.
- Limits: `agents.mcp.max_servers_per_project` (8); `agents.mcp.allow_stdio` and `allow_http` switch each kind
  off.
- Tools appear as `mcp__<server>__<tool>`. A tool the server marks read-only is treated as a read; all others
  ask for approval in `ask` and `auto` mode unless a rule allows them. A session's `tools` allow-list picks MCP
  tools too, by name or glob (`mcp__tracker__*`); the others are switched off for that session.
- The servers run with the owner's `env` and `headers`, so they start only for sessions of the project's owner
  or an admin. For sessions of keys the project is shared with, a server starts only with `"shared": true`
  (default `false`). Those keys see only each server's `name`, `transport`, `enabled` and `shared`.

Status: MCP was not exercised for this page.

## The sandbox

Every command of a server-side agent, every background process, every stdio MCP server, `git clone`, and every
command of the remote workspace goes through one sandbox (`apps/server/src/agents/sandbox.ts`). File tools do
not run commands: they act in the server process, confined to the project.

Which sandbox a server has (`sandbox.backend` in `GET /api/agents/info`):

| Backend | When | What it gives |
|---|---|---|
| `bubblewrap` | `bwrap` is installed and can create a user namespace. The server checks this with a real probe | Everything below. `secure: true` |
| `unavailable` | No working bubblewrap, and `agents.allow_unsandboxed` is false (the default) | Commands are refused with a message that says how to fix it; agents get no `bash` tool; file tools still work; a git clone answers 503 |
| `restricted` | No working bubblewrap (or `agents.sandbox.backend: "restricted"`) **and** `agents.allow_unsandboxed: true` | A working directory, resource limits and the permission modes. No isolation. `secure: false`, and `detail` starts with `INSECURE` |

From the agent's point of view, a command in the bubblewrap sandbox runs on a small Linux machine that contains
the system's programs and the project, and nothing else.

| Inside the sandbox | |
|---|---|
| The project directory | Read-write, at its real path. `.moonpie/` inside it is read-only |
| `/usr`, `/bin`, `/lib*` | The host's programs, read-only. The server's Node.js is at `/opt/moonpie/node` (`agents.sandbox.bind_node`); extra toolchains outside `/usr` can be added read-only with `agents.sandbox.extra_ro_binds` |
| `/etc` | A minimal one: TLS certificates, the linker cache, a `passwd` and `group` with the one user |
| `/dev` | The standard nodes only. No GPU devices, no disks |
| `/tmp` and the home directory (`/home/agent`) | Private, empty for every command, capped at `limits.tmp_mb` (512 MiB). Nothing survives there between commands: keep files in the project |
| The user | `agent`, uid 1000, no privileges, no `sudo` |
| Processes | Its own process, IPC and hostname namespaces: host processes are not visible. The command dies with the server |
| The environment | Cleared; only what the sandbox sets |
| The rest of the server | Not there: no data directory, no secrets, no other projects, no home of the server user |

Network, chosen per project (`network`; default `agents.sandbox.default_network` = `egress`):

| Mode | What works |
|---|---|
| `none` | No network at all (an empty network namespace) |
| `egress` | Outbound HTTP and HTTPS to public addresses, through the server's egress proxy. `curl`, `npm`, `pip`, `git` over https work. Programs that ignore the proxy variables have no network |
| `host` | The host's network, loopback included. Only if the owner set `agents.sandbox.allow_host_network`; otherwise 403 |

**The egress proxy** (`apps/server/src/agents/egress-proxy.ts`). A sandbox with `egress` still has an empty
network namespace. The server's proxy is reached over a unix socket mounted into the sandbox at `/run/moonpie`;
a small relay inside the sandbox listens on its own `127.0.0.1:3128`, and `HTTP_PROXY` / `HTTPS_PROXY` point
there. The proxy accepts `CONNECT` (for TLS) and plain HTTP requests, resolves the name itself, and connects
only to public addresses on ports 80 and 443, pinned to the address it checked (so `git clone` of an https URL
with another port, or SSH, SMTP and database ports, do not work through it). The server's loopback services (the admin API,
`llama-server`, the model workers), the LAN, link-local and cloud metadata addresses are refused, whether
addressed directly or through the proxy. The relay needs `/usr/bin/python3` on the host: without it a project
that asks for `egress` gets `none`, and `GET /api/agents/info` lists only the modes the server can give
(`network_modes`) and says so in `detail`.

Each project's sandboxes get a proxy socket of their own, so the proxy counts traffic per project: connections,
refusals, bytes out and in, and the last refused host names, in memory since the server started
(`GET /api/projects/{id}/egress`, scope `projects`, for anyone who can see the project). The owner can narrow
where data may go with `agents.sandbox.egress_hosts`: null (default) = any public host; a list = only those host
names (`*.example.com` for subdomains), everything else answered 403 by the proxy, counted and logged. A typical
list: `["registry.npmjs.org", "pypi.org", "files.pythonhosted.org", "github.com", "*.github.com",
"*.githubusercontent.com"]`.

**Seccomp** (`agents.sandbox.seccomp`, off by default). On, bubblewrap loads a system-call filter
(`apps/server/src/agents/seccomp.ts`, hand-written classic BPF, x86_64 and arm64) into every sandbox: ptrace and
process_vm_*, mount and the new mount API, pivot_root, keyrings, bpf, userfaultfd, perf_event_open, io_uring,
kernel modules, kexec, open_by_handle_at, swap, reboot, setting the clock, setns, and `clone`/`unshare` with
`CLONE_NEWUSER` fail with EPERM; `clone3` answers ENOSYS (libc falls back to `clone`); 32-bit and x32 calls are
refused. `node`, `python3`, `git`, `npm` and `pip` are unaffected; gdb, strace, rootless containers and 32-bit
binaries stop working. `/api/agents/info` `detail` ends with "a seccomp filter" when it is loaded.

Limits per command (`agents.sandbox.limits`): 600 s wall clock (also the cap on a tool's own timeout), 3600 s
per background process and 8 background processes, 900 CPU seconds, 256 processes, 4096 open files, files up to
1024 MiB (and never more than the project's remaining quota), no core dumps. With a systemd user session each
command also runs in a transient scope with 4096 MiB of memory and 400 % CPU (`"cgroup_limits": true` in
`/api/agents/info`); without one there is **no memory limit**.

Disk: the project quotas are exact for writes through the API and the file tools. Commands are bounded by the
file-size limit and by a measurement every `agents.projects.quota_check_interval_s` (10 s): a project found over
quota has its running commands killed, and new commands and writes are refused until files are removed. Between
two measurements a command can overshoot.

Not provided: a separate OS user per project (the sandbox maps the server user), disk quotas enforced by the
kernel, traffic limits on the egress proxy (it counts, it does not throttle). The seccomp filter is opt-in
(`agents.sandbox.seccomp`).

If bubblewrap does not work on the machine, see
[OPERATIONS.md](OPERATIONS.md#sandbox-unavailable) for the fix and [SECURITY.md](SECURITY.md#the-agent-sandbox)
for what the sandbox does and does not protect against. The server's tests for these claims are in
`apps/server/test/agents/sandbox.test.ts`; they were not run for this page.

## Fleets

A fleet runs many tasks, each as an ordinary session, a few at a time.

Give the tasks in one of three ways: `tasks: [{prompt, label?}]`, `prompts: ["...", "..."]`, or a `template`
with `{{input}}` (or `{{name}}` placeholders) plus `inputs`. Give the workspace in one of two ways: `project_id`
(all tasks share one project) or `project_per_task: {template? | git?, name_prefix?, network?}` (a fresh project
each). Also: `name`, `concurrency` (default 2), `model`, `permission_mode`, `system_prompt`, `tools`,
`max_turns`, `max_tokens`, `token_budget`.

```
$ curl -s $MOONPIE_URL/api/fleets -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{
    "name": "greetings",
    "project_per_task": {"template": "blank", "name_prefix": "greet"},
    "concurrency": 2, "permission_mode": "auto",
    "template": "Write the word {{input}} into out.txt, then stop.",
    "inputs": ["alpha", "beta", "gamma"]}'
{"id":"flt_510f7bxea7bvmn1g","project_id":null,"concurrency":2,"sessions":[],"created_at":1795445191.239,
 "counts":{"queued":3,"running":0,"finished":0,"failed":0,"awaiting_permission":0,"cancelled":0,"interrupted":0},
 "name":"greetings","owner":"key:3716muzi","model":"small","permission_mode":"auto","state":"running","finished_at":null,
 "totals":{...},
 "tasks":[{"id":"tsk_1a6ame1rh7utnw","index":0,"label":"Write the word alpha into out.txt, then stop.","prompt":"...",
   "state":"queued","session_id":null,"project_id":null,"activity":"Queued (#1)","queue_position":1,"attempts":0, ...}, ...]}   # 201
```

Twenty seconds later `GET /api/fleets/flt_510f7bxea7bvmn1g` showed `"state":"done"` with
`"counts":{"finished":3,...}`.

```
$ curl -s $MOONPIE_URL/api/fleets/flt_510f7bxea7bvmn1g/results -H "Authorization: Bearer $KEY"
{"fleet_id":"flt_510f7bxea7bvmn1g","state":"done","results":[
  {"task_id":"tsk_1a6ame1rh7utnw","index":0,"label":"...","prompt":"...","state":"done","session_id":"ses_yxpemiu0gvskau8n6s",
   "project_id":"prj_u1h9v86n8t0mz06b","text":"Done. The word \"alpha\" has been written to out.txt.","error":null,
   "usage":{"prompt_tokens":11519,"completion_tokens":156,"cached_tokens":7472,"total_tokens":11675,"requests":3}, ...}, ...]}
```

| Call | Use |
|---|---|
| `GET /api/fleets`, `GET /api/fleets/{id}` | List; one fleet with every task (`state`, `activity`, `queue_position`, `result_preview`) |
| `GET /api/fleets/{id}/events` | SSE: the whole fleet object, at most 4 times a second, ending when the fleet does. Counts against the [stream caps](#events-and-streaming) |
| `GET /api/fleets/{id}/results` | Full final text per task. `?format=jsonl&download=1` for a file |
| `POST /api/fleets/{id}/cancel` | Stop queued and running tasks |
| `POST /api/fleets/{id}/retry` | Run failed, cancelled and interrupted tasks again, each in a new session |
| `DELETE /api/fleets/{id}` | Remove the fleet |

Things to know:

- Every task is a normal session with `fleet_id` set. Watch one with the session routes; its transcript and
  accounting are those of a session.
- Fleet model calls ask for the `batch` queue class (never above the key's own), so interactive traffic goes
  first.
- Fleet agents have no `ask_user` tool: nobody is there to answer. In `ask` mode their approval requests still
  wait; the fleet shows them under `awaiting_permission` and you answer through the session routes. For
  unattended work use `auto`.
- After a server restart, queued tasks are queued again. A task that was running becomes `interrupted` and is
  **not** re-run by itself, because it may already have changed files. `retry` is explicit.
- Limits: `agents.fleets.max_tasks` (200), `max_concurrency` (8), kept `retention_days` (30).

## Limits

| Limit | Setting | Default |
|---|---|---|
| Agents running at once on the server (sessions and fleet tasks together) | `agents.sessions.max_concurrent` | 16 |
| Agents running at once per key or user | `agents.sessions.max_concurrent_per_key` | 4 |
| Turns per run | `max_turns` on the session, capped by `agents.sessions.max_turns` | 0 = no limit, no cap (both settings) |
| Tokens per model response | `max_tokens` on the session | the model's |
| Tokens for the whole session | `token_budget` on the session | none |
| Sessions kept per project | `agents.sessions.max_per_project` | 500 |
| Waiting for an approval or answer | `agents.sessions.awaiting_timeout_s` | 3600 s |
| Idle session kept in memory | `agents.sessions.idle_unload_s` | 600 s |

A run over a concurrency cap is `queued` until a slot is free.

On top of these, every model call of an agent goes through the LLM gateway as the session's owner, exactly like
a `POST /v1/chat/completions` from that key: the model allow-list, `rpm`, `tpm`, `max_concurrent`, the monthly
token quota, the queue at the key's class with fair queueing, the request log and token accounting. The key is
looked up again on every call, so disabling or deleting a key stops its agents at their next model call. Usage
shows up under that key in `GET /api/keys/{id}/usage` and the monitor.

Context: the agent compacts its conversation when it nears the model's context window. For a managed model the
window is `ctx_per_slot`. For an `external` model set `agents.sessions.context_windows` (`{"<model id>":
16384}`), otherwise 32,768 is assumed; a wrong value makes compaction come too late or too early. Before it
summarises, the agent may save memories in one extra turn (`agents.memory.save_before_compaction`,
[MEMORY-RECALL.md](MEMORY-RECALL.md#save-before-compaction)).

After a restart, a session that was mid-run is `interrupted` and continues from its transcript on the next
message.

## The remote workspace and the desktop app

The desktop app ([DESKTOP.md](DESKTOP.md)) uses the same API with a key that has `llm`, `agents` and `projects`.
It can work with a server project in two ways:

1. **The server runs the agent.** The app creates a session with the routes above, follows
   `GET /api/sessions/{id}/events`, and sends messages and approvals. The app can be closed; the run goes on.
2. **The app runs the agent, the server holds the files.** The agent loop runs on your computer. Its file and
   command tools act on the server project through `WS /api/projects/{id}/workspace` (or
   `POST /api/projects/{id}/workspace/rpc`, the same protocol as HTTP with newline-delimited JSON). Commands run
   in the same sandbox as a server-side agent's. Files need scope `projects`; commands (`exec`, `bg_spawn`, and
   `bg_list`, `bg_read`, `bg_kill`) also need `agents`, and are refused (`EEXECDENIED`, `info.execEnabled: false`)
   for a credential whose agent mode is capped at `ask`: the server cannot see approvals given in the app. An
   `exec` keeps at most 2,000,000 characters of each stream (`maxOutputChars`, default 1,000,000; a value that is
   not a positive number means the default); `cwd` must be a string and `timeoutMs` a number (`EINVAL`). `agents.workspace.enabled` turns the endpoint
   off; `max_connections_per_project` (8) limits the sockets. The WebSocket also counts against the
   [stream caps](#events-and-streaming): over the cap the upgrade is answered with HTTP 429.

The protocol is the harness's remote-workspace protocol, version 1: `packages/harness/README.md`, "Remote
workspace protocol".

Status: the workspace endpoint was not exercised for this page. The server's tests cover it
(`apps/server/test/agents/workspace.test.ts`).

## Where the data is

| Path | Content |
|---|---|
| `$MOONPIE_HOME/projects/<id>/` | The workspace |
| `.../<id>/.moonpie/sessions/<session>.jsonl` | Transcript of each session |
| `.../<id>/.moonpie/sessions/<session>.events.jsonl`, `<session>.events.<first>-<last>.jsonl`, `<session>.events.meta.json` | Event log of each session: the active file, sealed segments, and the pruning marker |
| `.../<id>/.moonpie/memory/`, `.moonpie/skills/` | Project memory and skills |
| `$MOONPIE_HOME/projects-trash/<id>/` | Deleted projects until purged |
| `$MOONPIE_HOME/skills/` | Skills for every server-side agent |
| `$MOONPIE_HOME/agents/owners/<key or user>/` | Per-owner global memory and saved "always allow" rules |
| Database tables `agent_projects`, `agent_sessions`, `agent_fleets`, `agent_fleet_tasks` | The rows |

Project files are not part of a backup unless it is made with `--include-projects`
([OPERATIONS.md](OPERATIONS.md#backup-and-restore)).

### The event log

Each session's events are appended to `<session>.events.jsonl`, except `text_delta`, `thinking_delta` and
`tool_call_progress` (`message_done` carries the full text). The log is kept in **segments** so that it stays
bounded and a replay reads only what it needs:

- When the active file reaches `agents.sessions.event_log.segment_bytes` (1 MiB; minimum 4096) it is **sealed**:
  renamed to `<session>.events.<first>-<last>.jsonl`, where `<first>` and `<last>` are the first and last `seq`
  inside. The name is the index; a replay from a cursor opens only the segments that can hold later events.
- At most `agents.sessions.event_log.max_segments` (32) sealed segments are kept. Older ones are deleted, and
  `<session>.events.meta.json` records `{"pruned_through": N}`, the last `seq` that was deleted. `0` keeps every
  segment.
- A subscriber whose cursor is older than `pruned_through` gets `replay_truncated_through: N` on its first
  `session` snapshot, then the events that are left.
- A log written before segments existed is one active file; it is read as it is and sealed like any other.
- Both settings are read when a segment is sealed, so a change applies to running sessions.

With the defaults a session keeps about 32 MiB of events plus the active file. The transcript
(`<session>.jsonl`) is separate and is not pruned by this.
