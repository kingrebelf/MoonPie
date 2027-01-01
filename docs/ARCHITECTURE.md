# Moon-Pie architecture

Moon-Pie is one project that replaces the Strata web stack, the separate image / 3D / sound / video / avatar
services, the GPU pool, and the ad-hoc launchers on a GPU server. It also ships a desktop agent app that uses the
server through API keys.

This file is the contract every part of the codebase is built against. If code and this file disagree, fix one of
them in the same change.

## 1. Layout

```
packages/shared     Types, zod schemas and constants shared by server, web and desktop (the API contract in code)
packages/harness    Agent engine: loop, tools, permissions, memory, skills, MCP, environments, orchestrator
packages/ui         Design system: tokens, logo, icons, charts, motion, shared React components
apps/server         The gateway and control plane (Node 22, Fastify, SQLite via node:sqlite)
apps/web            Web UI (React + Vite), served by apps/server
apps/desktop        Electron desktop agent app (Linux + Windows)
workers/            Python model workers (image, cutout, 3d, sound, video, avatar, voice), one folder each
installer/          install.sh bootstrap + guided wizard (terminal and browser)
deploy/             systemd unit templates
docs/               Documentation
```

Languages: TypeScript everywhere except model inference, which stays in Python because the model libraries are
Python. The server never imports torch; it supervises worker processes over loopback HTTP.

## 2. Processes

| Process | What it is | Runs as |
|---|---|---|
| `moonpie-server` | Gateway, auth, queue, GPU scheduler, worker supervisor, monitor, agent host, web UI | service user |
| `llama-server` (N) | One per LLM replica, spawned by the scheduler, loopback only | child of server |
| model workers | One per loaded generator model, spawned by the scheduler, loopback only | child of server |
| `moonpie-sensors` | Small root helper: wall power (IPMI), RAPL, fan/thermal data. Writes a JSON file. Optional | root |
| `cloudflared` | Tunnel. Supervised by `moonpie-server` (or its own unit) — never a child of a model | service user |

Everything except the listeners named in config binds to `127.0.0.1`.

## 3. Data directory

`MOONPIE_HOME` (default `~/moonpie-data`):

```
config.json          Non-secret settings (listeners, models, pool, paths). Written by the wizard and the admin UI
secrets/             0700. master.key (32 random bytes), tunnel token, setup-token (until setup completes),
                     hf-token (optional), anything encrypted at rest
db/moonpie.sqlite    Keys, usage, requests, jobs, projects, sessions, audit log, settings
db/metrics.sqlite    The monitor's samples and rollups, in a file of their own (expendable; optional in backups)
models/              llm/*.gguf and generator weights (or symlinks to them)
outputs/<kind>/      Generated files: images, 3d, sound, video, avatar, voice
projects/<id>/       Server-side agent workspaces (`.moonpie/` inside: sessions, memory, skills of the project)
projects-trash/      Deleted projects, until the retention period ends
skills/              Skills available to every server-side agent
agents/              Per-owner agent data (global memory, saved permission rules)
logs/                Rotated logs, one per child process
state/               Pid files, pool snapshot, sensor JSON, model-downloads.json
```

## 4. Listeners and profiles

One server process, several listeners. Each listener has a profile that decides what it serves:

| Profile | Serves |
|---|---|
| `full` | Web UI, admin API, all `/v1` APIs |
| `public-api` | Only `/v1/*`, `/health` and `GET /api/auth/whoami` (what the presented key may do). No UI, no admin, no monitor, no `/metrics`, no internal routes |
| `studio:<kind>` | The legacy single-service surface for `images`, `3d`, `sound` or `video`: that studio page at `/`, `/docs`, `/openapi.json`, `/health` in that service's shape, and the legacy routes of that service at their old paths |

Staging uses one `full` listener on `127.0.0.1:7700`. After cutover the same process also binds the ports the
existing tunnel already targets (8080 `full`, 8182 `public-api`, 9181 / 9180 / 9183 / 9185 `studio:*`), so no
tunnel route has to change. Requests may also be mapped to a profile by `Host` header (config `hosts`).

Requests that arrive through the tunnel are identified by `CF-Connecting-IP`, believed only from a peer in
`settings.network.trusted_proxies` (default: the server's own cloudflared, verified by process on Linux). `/internal/*` does not exist on any listener; internal calls use in-process functions or a unix socket.

## 5. Auth

Two kinds of credential.

**Owner session.** Username + password (scrypt, per-user salt), optional TOTP. Sets an `HttpOnly`,
`SameSite=Strict` cookie holding a random session id (hashed in the DB). State-changing requests from a session
must carry `X-MoonPie-CSRF` matching the session's CSRF token. Login is rate limited and locks out after repeated
failures. Roles: `owner` (everything), `operator` (monitor, queues, keys they created), `viewer` (monitor only).
A password someone else chose (`create-owner` from stdin or the environment, an admin, `reset-password`) sets
`must_change_password`: until the user picks their own, a session reaches only `me`, logout, the password change and
the recovery-email routes (403 `password_change_required` elsewhere; keys unaffected). Each user may verify one
recovery email (8-character code or link, 15 minutes, single use, stored as keyed hashes); `POST /api/auth/recover`
(always 202) and `/recover/complete` reset a forgotten password with that email proof plus, when TOTP is on, a TOTP
code or one of ten single-use backup codes. Owners without a verified address are asked for one at sign-in
(`settings.auth.require_owner_email`). Outgoing mail is `settings.mail` with the password sealed in
`secrets/smtp-password`, sent by a small SMTP client of the server's own (`src/mail/`).

**API key.** `Authorization: Bearer mp_<id8>_<secret>` or `x-api-key`. Only `sha256(key)` is stored; the full key
is shown once at creation. Fields: `name`, `scopes[]`, `models[]` (allow-list, empty = all), `rpm`, `tpm`,
`max_concurrent`, `monthly_token_quota`, `daily_job_quota`, `priority` (`interactive` | `standard` | `batch`),
`ip_allow[]` (CIDR), `expires_at`, `enabled`, `created_by`, `last_used_at`, `note`. The key's id is the `<id8>`
part; rotating a key keeps the id and replaces the secret. A limit of 0 means unlimited.

Scopes: `llm`, `images`, `3d`, `sound`, `video`, `avatar`, `voice`, `decisions`, `agents`, `projects`,
`monitor:read`, `keys:manage`, `admin`.

Legacy keys (`strata_…`, `flux_…`, `trellis_…`, `sfx_…`, `vid_…`, and the old primary key) are imported by hash at
cutover with the scopes they had, so existing clients keep working. They are flagged `legacy` and can be rotated.

Every route declares who may call it in the route registry (`public`, `session`, `setup`, `authenticated`,
`{ scope }` or `{ anyScope }`, any one of several scopes); no handler authenticates by itself. The check runs before
the request body is read.

Errors use the dialect of the route: OpenAI shape on OpenAI routes, Anthropic shape on `/v1/messages` (with the
request id as a top-level `request_id`), `{ "error": { "code", "message" } }` on Moon-Pie routes, and
`{ "detail" }` on the legacy studio routes and `/avatar/api/*`. That holds for errors raised before the handler
too. 401 unknown key, 403 scope/model/IP, 429 rate, quota or too many open streams (with `Retry-After`), 503 queue
full.

Every admin action and every auth failure goes to the audit log (who, what, from where, when; never secrets).

## 6. LLM API

Models (ids are stable, aliases resolve to them):

| id | Weights | Aliases |
|---|---|---|
| `qwen3.8-27b` (default) | Qwen3.8-27B Q4_K_M | `default`, `qwen3.8-27b-standard`, `qwen3.8-flash-next-iq3_s`, `qwen3.8-flash-next` |
| `qwen3.8-27b-uncensored` | Qwen3.8-27B OBLITERATED Q4_K_M | `qwen3.8-27b-obliterated`, `qwen3.8-27b-abliterated` |

The list is data (`config.models.llm[]`): adding a model is a config entry plus a GGUF path, with no code change.

Routes (scope `llm` unless noted):

- `GET /v1/models`, `GET /v1/models/{id}`
- `POST /v1/chat/completions` (OpenAI; streaming SSE; tools; vision when the model has an mmproj)
- `POST /v1/completions`, `POST /v1/embeddings` (when enabled for the model)
- `POST /v1/responses` (OpenAI Responses)
- `POST /v1/messages`, `POST /v1/messages/count_tokens` (Anthropic)
- `POST /v1/decide`, `POST /v1/systemone` (scope `decisions`; same request/response as the legacy Decisions API)
- `POST /v1/batches`, `GET /v1/batches`, `GET /v1/batches/{id}`, `GET /v1/batches/{id}/results`,
  `POST /v1/batches/{id}/cancel` — many requests in one submission, run at `batch` priority into free slots
- `POST /v1/tools/web-search`, `POST /v1/tools/web-fetch` (scope `agents`; server-side helpers for agents)
- `GET /v1/active-model`, `GET /health`, `GET /api/health` (no auth; legacy shapes kept)

Swarm sizing (scope `llm`): `GET /api/llm/capacity` (replicas, slots, what the pool could add, context per slot) and
`GET /api/llm/swarms`; request headers `X-MoonPie-Swarm` / `X-MoonPie-Swarm-Size` let the pool pre-warm replicas
for a swarm ahead of the queue ([SWARM.md](SWARM.md)).

Moon-Pie extensions on generation routes: request header `X-MoonPie-Priority` (cannot exceed the key's class),
response header `X-MoonPie-Queue-Position` at admission (0 = running at once), SSE comment lines
`: queue <position>` while a streaming request waits, and `X-MoonPie-Request-Id` (`req_…`) on every response.
`/v1/messages*` answers carry the same id as `request-id`, message ids are `msg_…`, and a stream gets Anthropic
`ping` events every `settings.llm.messages_ping_s` seconds.

A model entry is either `type: "llama-server"` (started and stopped by the server) or `type: "external"` (an
OpenAI-compatible upstream URL with N slots that is already running). A request naming a model that is not in the
list gets 404, or the default model when `settings.llm.unknown_model` is `default` (the old stack ignored the
field).

## 7. Queue

One logical queue per model, shared by every route that needs that model.

- **Classes**: `interactive` > `standard` > `batch`. Within a class, weighted fair queueing across API keys so one
  key cannot starve the rest. Waiting requests age upward so `batch` is never starved forever.
- **Limits**: per-key `max_concurrent`, `rpm`, `tpm`; global max queue length and max wait per class. A request over
  its key's `max_concurrent` waits in the queue (it is not refused); `rpm`, `tpm` and quotas answer 429.
- **Cancellation**: a client disconnect cancels the queued or running request and frees the slot.
- **Accounting**: every request records key, model, route, class, queue wait, time to first token, prompt tokens
  (fresh and cached), output tokens, tokens/s, duration, finish reason, error. Prompts are not stored unless the
  owner turns on request logging.

## 8. GPU scheduler (the pool)

One scheduler owns every GPU. A **model** is anything that needs VRAM:

```
{ id, kind: 'llm'|'image'|'cutout'|'3d'|'sound'|'video'|'avatar'|'voice'|'external',
  home: number[]            // home GPUs, in order; a replica anywhere else is "borrowed"
  eligible: number[]        // every GPU it may use, in order of preference (home first)
  vram_mb, vram_mb_by_gpu, host_ram_mb,
  gpus_per_replica: 0|1|2   // 0 = CPU worker; video uses a pair (pairs: [[primary, partner]]) when it can,
  solo_after_s,             //   and one GPU after a job has waited this long
  min_replicas, max_replicas,
  idle_ttl_s,               // unload a borrowed replica after this long idle (0 = keep until the GPU is needed)
  priority,                 // tie-break when two models want the same GPU (higher wins)
  capacity,                 // concurrent jobs per replica (LLM: parallel slots)
  spawn: { cmd, args, env, cwd }, external?: true }
```

LLM models come from `config.models.llm[]`, generator models from `config.pool.models` (each backed by its worker's
`manifest.json`, which supplies every default), external reservations from `config.pool.externals`.

Rules:

1. A job is admitted to the queue of its model, then assigned to a replica with free capacity.
2. If none has capacity and the model may grow, the scheduler looks for a GPU: enough free VRAM first, otherwise
   one whose residents are idle and lower priority (they are unloaded, least recently used first).
3. A replica on a borrowed GPU is evicted as soon as that GPU's home model has a job waiting, after its current
   jobs finish (or immediately when idle).
4. **LLM elasticity**: the LLM keeps `min_replicas` on its home GPU and adds replicas on idle GPUs while its queue
   is deeper than its free slots, up to `max_replicas`. Extra replicas go back when the queue drains or a home
   model needs the card. This is how many agents run at once without starving image, 3D, sound or video work.
5. **Hysteresis**: a freshly loaded replica cannot be evicted for `min_residency_s` unless a higher class is
   waiting (or it has nothing left to do), so the pool does not thrash.
5a. **Rotation**: a model that keeps a GPU busy while another model has jobs and no replica gives the GPU up after
   `max_service_s`: it is drained (its running jobs finish) and the longest-waiting model gets the card. A GPU such a
   model waits for is not given to another model's scale-out meanwhile.
   A model's minimum replica on its home GPU takes part in this as a last resort: when a waiting model has no other
   card (a one-GPU machine, where the generators have no home), the minimum replica yields once it has been idle for
   `min_yield_idle_s` or, busy, after `max_service_s`, and comes back when the visitor has been unused for
   `min_return_idle_s` (or its own `return_idle_s`) or when its own requests wait (after the visitor's `min_residency_s`). An admin's pin never yields.
5b. **Admission**: free VRAM is the GPU's size minus the scheduler's reservations minus what foreign processes use;
   a model is not started when host RAM would fall below the reserve; after a failed load the model avoids that GPU
   for a while, backs off, and is marked unhealthy (with the reason) after repeated failures. Requests and jobs
   waiting for the model stay queued across those retries and fail only when it is declared unhealthy.
   Host RAM is one budget (`apps/server/src/pool/ram.ts`): model processes, LLM prompt caches (`cache_ram_mb`),
   the reserve, and pinned model copies of the preloader (`apps/server/src/preload/`, config `preload`), which keeps
   model files warm in the page cache or as tmpfs copies llama-server loads from, and releases those copies lowest
   priority first when a load needs the RAM (OPERATIONS.md, "Model memory and preloading").
5c. **Per-job constraints**: a job may declare `exclude_gpus`, `vram_mb` (what it needs on its GPU in all) and
   `min_free_vram_mb` (unreserved VRAM beside the model), per op from the worker manifest (`ops.<op>.gpu`) or
   `config.pool.models.<id>.ops`. It is only bound to a replica that satisfies them; if none does, the model gets a
   replica on a GPU that does (or moves there at `max_replicas`). The legacy rule "no large 3D PBR bake on GPU 3" is
   one such declaration.
6. `external` models (for example the OpenJev encoders) are never started or stopped; their VRAM is reserved.
7. Every load, unload and eviction is logged with its cause and duration (`switches` table).
8. Children are started in their own process group, health-checked, restarted with backoff, and killed as a group.

Admin routes: `GET /api/pool` (snapshot: GPUs, replicas, queues, leases, models and their health, recent switches,
why each waiting model waits), `GET /api/pool/switches`, `GET /api/pool/events` (SSE) with `monitor:read`;
`POST /api/pool/models/{id}/load|unload` (pin / unpin), `POST /api/pool/gpus/{n}/drain|resume`,
`PATCH /api/pool/models/{id}`, `PATCH /api/pool` (tunables) with `admin`. Changes are written to `config.pool`.
Tunables have the snake_case names of `config.pool` in both directions (`GET /api/pool` reports what `PATCH` takes).

The decision is a pure function, `decide(state, now, tunables) -> actions` (`apps/server/src/pool/decide.ts`); the
executor around it observes and acts. `apps/server/README.md`, "The pool", has the rules in full.

## 9. Generator APIs

Unified routes on `full` and `public-api` listeners; each returns a job and all share one job surface.

| Kind | Create | Scope |
|---|---|---|
| Image (FLUX.2 Klein 4B) | `POST /v1/images/generations` | `images` |
| Background removal | `POST /v1/images/cutout` | `images` |
| 3D (TRELLIS.2) | `POST /v1/assets` | `3d` |
| Sound (MOSS-SoundEffect, Stable Audio 3) | `POST /v1/sounds` | `sound` |
| Video (Wan 2.2 VACE-Fun) | `POST /v1/videos` | `video` |
| Avatar | `POST /v1/avatars/*` | `avatar` |
| Voice | `POST /v1/audio/speech` | `voice` |
| Speech to text | `POST /v1/audio/transcriptions` | `voice` |

Jobs: `GET /v1/jobs` (`?favorites=1` for the starred ones), `GET /v1/jobs/{id}`, `PATCH /v1/jobs/{id}` (`name`,
`favorite`, for every kind), `GET /v1/jobs/{id}/events` (SSE progress), `POST /v1/jobs/{id}/cancel`,
`DELETE /v1/jobs/{id}`, `GET /v1/jobs/{id}/thumb` (a small picture of the result for every kind: image, 3D render,
video poster, sound waveform), and result routes per kind (`/result`, `/files/{name}`, `/glb`, `/geometry`,
`/audio?format=`, `/video`, `/poster`, `/last-frame`). The job object says `favorite`, `has_thumb` and, when there
is one, `thumb_url`. Job ids are globally unique, prefixed by kind (`img_`, `a3d_`, `snd_`, `vid_`, `avt_`,
`tts_`). The shared job routes accept a credential that holds any generator scope (`anyScope`).
States: `queued` → `loading` → `running` → `succeeded` | `failed` | `cancelled`.

Jobs are durable (the `jobs` table): queued jobs survive a restart, a job that was running is run again once, and a
job whose worker died is retried on a fresh worker before it fails. A key sees its own jobs (`admin` sees all) and
needs the scope of the job's kind. `daily_job_quota` is enforced at creation. `POST /v1/audio/speech` is the OpenAI
call: it answers with the audio, not a job. The operations the legacy services had beyond create and download (image
library, derive and cutout of an image, 3D preview / export / parts, sound clip / peaks, video inputs) exist on the
unified surface at the same paths as on the studios. Derived files (exports, previews, conversions) are jobs too, hidden
from listings, and expire (`config.generators.retention`).

The avatar is served under `/v1/avatars/*` and, for the legacy page, under `/avatar/*` on `full` listeners; its turn
stream is the legacy binary frame stream. It needs the `avatar` scope.

`studio:<kind>` listeners expose the legacy route names and field names of the old per-service APIs exactly, as
listed in `apps/server/test/generators/CONFORMANCE.md`. They are thin adapters over the unified job system. Every route of a studio listener
needs that studio's scope, declared in the registry; errors there are `{ "detail" }`. The studio's page at `/`
uses `GET /api/studio/info` (public) and the unified routes of that studio's kind under `/api/studio/v1/*`: these
need that studio's scope too, and their job routes list and serve only that studio's kinds. There are no
unauthenticated `/internal/*` routes. A cancelled job is reported there as the legacy video API reported it (status `failed`, stage
`cancelled`, error `Cancelled`), because the legacy pages and clients poll until `succeeded` or `failed`; the unified
job object says `cancelled`. Job ids are the prefixed ids above, not UUIDs, and a key sees only its own jobs. The
full list is in `apps/server/README.md`, "Generators", and the behaviour-by-behaviour comparison in
`apps/server/test/generators/CONFORMANCE.md`.

Worker protocol (server ↔ Python worker, loopback only, shared secret header `X-MoonPie-Worker-Token`): `GET /health`,
`POST /load`, `POST /run` (returns when done; progress via `GET /progress/{job}` or chunked JSON lines),
`POST /cancel/{job}`, `POST /unload`. Workers write results into `outputs/<kind>/<job>/` and return file names.
`workers/PROTOCOL.md` is the full contract.

## 10. Monitor

A sampler records, every 2–5 s: per GPU (utilisation, VRAM, temperature, power, fan, throttle flags, processes,
resident models), host (CPU per core group, load, RAM breakdown, swap, page cache, disk space and I/O, network),
power (wall, CPU, DRAM, GPUs, cost; PSUs, fans and board temperatures from the BMC), LLM (tokens/s in and out, time to first token, slot use, context fill, prompt
cache hits), every queue, LLM and generator (depth, wait percentiles, running), pool switches, service health, tunnel state, agent fleet.

Storage: raw samples for 24 h, 1-minute rollups for 30 days, 1-hour rollups for a year, in `db/metrics.sqlite` (its
own file and schema version, written by a worker thread on its own connection, so a metric write never takes the
main database's write lock, never grows its WAL and never makes the event loop wait for the disk); usage events kept
400 days in the main database. The main database has no metric tables: the ones an older version created are
dropped by a migration when they are empty, and where they still hold rows those are moved over in the background
after the start and each table is dropped once it is empty.

Routes (session, or key with `monitor:read`): `GET /api/monitor/snapshot`, `GET /api/monitor/stream` (SSE),
`GET /api/monitor/series?metric=&from=&to=&step=`, `GET /api/monitor/usage?range=&group=key|model|kind`,
`GET /api/monitor/requests`, `GET /api/monitor/switches`, `GET /api/monitor/lifetime`, `GET /api/monitor/storage`, `POST /api/monitor/storage/scan` (admin), `GET /api/monitor/audit`,
`GET /metrics` (Prometheus text, key with `monitor:read`). All of them, `/metrics` included, exist on `full`
listeners only.

## 11. Agents and projects on the server

- **Project** = a named workspace directory under `projects/` (empty, from a built-in template, or cloned from a
  public https git URL). It belongs to the key or user that created it; `shared_with` lists other key ids; owners
  and `admin` keys see all. Quotas: projects per key, bytes and files per project. Deleting moves it to
  `projects-trash/` for a retention period.
- **Session** = one agent conversation bound to a project, run by `@moonpie/harness` inside the server. Its model
  calls go through the LLM gateway in process, as the session's owner: queued, fair-queued and accounted exactly
  like that key's API traffic (section 7). Permission modes `ask`, `auto`, `bypass`; server policy caps the mode
  per key (default cap `auto`). Transcript and event log live in the project's `.moonpie/sessions/`.
- **Fleet / batch** = many sessions started together with a concurrency limit (the harness `AgentPool`); their
  model calls queue at the `batch` class. After a restart, queued tasks are queued again and tasks that were
  running are marked `interrupted` (retry is explicit).
- **Sandbox**: every command of a server-side agent (and of the remote workspace, stdio MCP servers and `git
  clone`) runs inside `bubblewrap`: a read-only system, the project directory as the only writable host path, no
  view of `MOONPIE_HOME`, own user, pid, ipc, uts and network namespaces, no GPU devices, rlimits and (with a
  systemd user session) cgroup quotas. The sandbox maps the server user to an unprivileged uid inside a user
  namespace; it is not a separate OS account. Network per project: `none`, `egress` (default: public addresses
  only, through the server's guarded proxy; never the host's loopback) or `host` (owner opt-in). Without a working
  bubblewrap, command execution is refused unless the owner sets `agents.allow_unsandboxed` (insecure, labelled as
  such in the API). File tools never run commands: they act in the server process, confined to the project.
- Routes (scope `projects`): `GET|POST /api/projects`, `GET /api/projects/templates`,
  `GET|PATCH|DELETE /api/projects/{id}`, `POST /api/projects/{id}/restore`, `GET /api/projects/{id}/tree`,
  `GET|PUT|DELETE /api/projects/{id}/files/*`, `POST /api/projects/{id}/upload`, `GET /api/projects/{id}/archive`.
- Routes (scope `agents`): `GET /api/agents/info`, `GET|POST /api/projects/{id}/sessions`, `GET /api/sessions`,
  `GET|PATCH|DELETE /api/sessions/{id}`, `POST /api/sessions/{id}/messages` (starts a run, or steers the running
  one), `POST /api/sessions/{id}/interrupt`, `POST /api/sessions/{id}/permissions/{reqId}`,
  `POST /api/sessions/{id}/questions/{reqId}`, `GET /api/sessions/{id}/transcript`,
  `GET /api/sessions/{id}/events` (SSE with `Last-Event-ID` replay from the persisted log) and
  `WS /api/sessions/{id}/ws`, `GET|POST /api/fleets`, `GET|DELETE /api/fleets/{id}`,
  `POST /api/fleets/{id}/cancel|retry`, `GET /api/fleets/{id}/results`, `GET /api/fleets/{id}/events` (SSE).
- `WS /api/projects/{id}/workspace` (and `POST /api/projects/{id}/workspace/rpc`, the HTTP-NDJSON mapping) speaks
  the harness remote-workspace protocol, so the desktop app can run an agent locally while its tools act on a
  server project, with commands in the same sandbox (scope `projects`).

All of these accept an API key with scope `agents` / `projects`, which is how the desktop app uses them. They are
served on `full` listeners, and on `public-api` listeners only when `agents.expose_public_api` is set (an
exception to the `/v1`-only rule of section 4, off by default). Shapes: `packages/shared/src/agents.ts`. Details,
configuration and the threat table: `apps/server/README.md`, "Agents and projects".

**Channels** (`apps/server/src/channels/`, [CHANNELS.md](CHANNELS.md)): chat connectors (Telegram, Discord, Slack,
Matrix) that drive sessions in process. Connections are outbound only (Telegram's optional webhook excepted). A
chat account is linked to a user or key with a one-time code and acts with that credential, narrowed by the link's
scopes, mode ceiling (`auto` unless `channels.allow_bypass`) and rate. Routes `/api/channels*` on `full` listeners.

**Share links** (`apps/server/src/shares/`, [SHARE-SLICES.md](SHARE-SLICES.md)): read-only links to one result or
one collection for people without an account. Off until `settings.shares.enabled`. The owner's routes
(`/api/shares*`) are on `full` listeners. The visitor's routes (`/s/:token`, `/api/share/:token*`) are `public`
routes on `full` and `public-ui` listeners only: the 256-bit token (stored as a hash) is the credential, they only
read, files are read as the link's owner, and a visitor never makes a GPU model load. Table `shares`, created by
the module.

**Prop Shop** (`apps/server/src/propshop/`, [PROP-SHOP.md](PROP-SHOP.md)): packs of 3D props. One driver per pack
plans (one LLM call), paints concepts, and builds the approved ones (cut-out, 3D, workbench export) as ordinary
generator jobs of the pack's owner; the build asks for the `batch` class. Routes `/api/prop-shop/*` on `full`
listeners, scope `3d`. Table `prop_packs`, created by the module; exported files under `outputs/prop-packs/`.

## 12. Admin API (session or `admin` scope)

`/api/auth/*` (login, logout, me, whoami, password, totp and backup codes, recovery email, recover, users and an
admin password reset), `/api/mail` (status, the write-only SMTP password, a test message), `/api/keys` (CRUD, rotate, usage), `/api/settings` (get,
patch, schema; the patch is a JSON Merge Patch where `null` removes a key, and an `If-Match` with the `revision` of
the last read makes a save over a newer config a 409 instead of an overwrite), `/api/models` (registry, verify, checksum; `/api/models/downloads`: fetch a GGUF from an allow-listed
https host, with a list that survives restarts, explicit resume of an interrupted download, and an optional Hugging
Face token in `secrets/hf-token` for gated repositories; the model library: hardware profile, fit estimate, Hugging Face search and repository pages, recommendations, adding GGUFs from server folders or resumable uploads, register / edit / remove and test loads, see OPERATIONS.md "Models"), `/api/llm` (LLM replicas and queues; start and stop a
replica), `/api/pool/*`, `/api/preload/*` (model memory: status, plan, apply, per-model mode, run, cancel), `/api/tunnel` (status, start, stop, routes), `/api/services` (health of every child,
restart one), `/api/audit`, `/api/system` (version, update check, backup, restore; the master key, the metrics and
the project trees are in a backup only on request, and a restore replaces the config and the project trees only on
request), `/api/setup/*` (first-run
wizard; only reachable until setup completes, and only with the one-time setup token in
`X-MoonPie-Setup-Token`, from every caller, the machine itself included; the token is in `secrets/setup-token` and
the installer prints it; `GET /api/setup/status` is public and stays, so the UI can tell whether to show the
wizard). `/api/auth/preferences` holds a signed-in user's own UI settings. `GET /api/system/downloads` lists the
desktop app installers in `web.downloads_dir`, served at `/downloads/*` without a credential.

A session is accepted wherever a scope is required, with the scopes of its role: `owner` all, `operator` all but
`admin`, `viewer` `monitor:read`. Keys with `keys:manage` (and operators) see and change only the keys they
created, and cannot grant a scope they do not hold; a key cannot hand out more than it has itself (class, limits,
models, addresses, expiry). Session cookies are read on `full` listeners only.

`GET /api/auth/whoami` answers any valid key or session with what it is and may do (id, name, scopes, limits,
priority, model allow-list, policy caps; never the secret), on `full` and `public-api` listeners, so a client does
not have to probe routes.

`GET /api/settings/schema` is the JSON Schema of the whole config: the core's sections and the ones the extensions
contribute (`pool`, `generators`, `monitor`, `agents`). A change that makes any section invalid is refused.

## 13. Security baseline

- Secrets never appear in logs, API responses, the audit log, or the repo. Keys are stored hashed.
- Strict security headers on every response. CSP on the UI: `default-src 'self'; script-src 'self'; style-src 'self'
  'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self'
  blob:; worker-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`. On API
  paths and `public-api` listeners: `default-src 'none'; frame-ancestors 'none'`. CORS is an explicit allow-list
  (default: same origin only).
- The credential is checked before the body is read. Body size limits per route, enforced while the body arrives; a
  caller without a valid credential never gets more than the default limit read.
- Long-lived event streams and WebSockets are capped per credential and per address
  (`settings.limits.streams_per_credential`, `streams_per_ip`); one more answers 429 before the stream opens. Upload type sniffing; output files served with `Content-Disposition` and `nosniff`.
- Server-side fetches (web tools, model downloads) refuse private, loopback and link-local addresses.
- Child processes get a minimal environment; workers cannot reach the admin API.
- Rate limits exist at three levels: per IP before auth (IPv6 by /64), per key, and global.
- First-run setup needs the one-time setup token from every caller; a loopback peer is not trusted for it.
- The `admin` scope can configure the commands the server runs (model binaries, worker commands): it is equivalent
  to a shell as the service user.
- The installer offers a firewall profile and warns about services bound to `0.0.0.0`.

## 14. Desktop app

Electron shell around `@moonpie/harness`. The agent loop runs on the user's machine; only LLM calls (and optional
server projects) go to the server, authenticated by an API key. Environments: this computer, any SSH host, or a
server project. Permission modes: `ask`, `auto`, `bypass`. Full tool suite including computer control, memory,
skills, MCP servers, sub-agents and a fleet board for batches. See `apps/desktop/README.md`.
