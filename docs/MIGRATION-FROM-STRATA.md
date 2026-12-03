# Migrating from Strata and the ai3d services

For people who used the old stack: the Strata LLM server and web UI, the Decisions API, and the separate image,
3D, sound, video and avatar services. Moon-Pie replaces all of them with one server. This page says what stays
the same, what changed, what was fixed on purpose, and what is not carried over.

The route-by-route tables are in [API.md](API.md#legacy-compatibility); what each old service did, and the test
that checks Moon-Pie does the same, is in [CONFORMANCE.md](../apps/server/test/generators/CONFORMANCE.md).

## Migrating a Strata install, step by step

1. **Install Moon-Pie beside the old stack** ([INSTALL.md](INSTALL.md)). Reuse the model files and Python
   environments that are already on disk: choose "use files already on this machine" for the LLM, and point the
   workers at the existing environments with `workers/paths.local.json` (or `pool.paths` in `config.json`; see
   [workers/README.md](../workers/README.md#path-roots)). Nothing is downloaded or rebuilt.
2. **Listeners on the old ports.** Add listeners in `config.json` on the loopback ports your tunnel or proxy
   already targets (the table [below](#hostnames-and-ports)), so no route has to change. Keep them off while the
   old stack still holds the ports.
3. **Keys.** Write the old keys into a JSON file (`[{"plaintext", "scopes", "name"}]`, scopes as in
   [Keys](#keys)) and run `moonpie-server import-legacy-keys --file keys.json`. Only hashes are stored; delete the
   file afterwards.
4. **Switch over.** Wait until the old queues are empty, stop and disable the old units (do not delete them), and
   start `moonpie-server`. Check `/health` and one request per service through the public hostnames.
5. **History (optional).** `moonpie-server import-legacy-lifetime --ledger lifetime.json` keeps the lifetime
   counters going; `import-legacy-usage` loads per-key usage; `import-legacy-outputs --dry-run`, then `--apply`,
   registers the old image, 3D, sound, video and avatar libraries. See [What is not migrated](#what-is-not-migrated).
6. **Going back** is starting the old units again after stopping `moonpie-server`: nothing of the old stack was
   changed.

## In one minute

- **API clients**: keep your base URL and your key. Chat, messages, responses, decide and the four studio APIs
  answer at the same hostnames and paths. Every deliberate difference is one row in
  [Behaviour differences for API clients](#behaviour-differences-for-api-clients). The ones most clients notice:
  job ids are no longer UUIDs, a key sees only its own jobs, an unknown `model` name can be refused, some old
  Strata routes are gone, and rate limits now exist.
- **Web UI users**: there is one web UI with one login (username and password, optional TOTP) instead of pasting
  the primary key into the page. Keys are managed there. Chat history from the old UI lived in your browser and
  is not moved.
- **Operators**: one service (`moonpie-server`) instead of about fifteen units and launcher scripts; one config
  file; one key store; one scheduler for all GPUs. See [OPERATIONS.md](OPERATIONS.md).

## What stays the same

### Hostnames and ports

After the switch the Moon-Pie process binds the loopback ports the existing tunnel already targets, so no
tunnel route has to change:

| Port | Old owner | Moon-Pie listener profile | Public hostname rule |
|---|---|---|---|
| 8182 | Strata's public `/v1` gateway | `public-api` | the main hostname, paths under `/v1` |
| 8080 | Model switch + Strata web UI | `full` | the main hostname, everything else |
| 9181 | Image API and studio | `studio:images` | the images hostname |
| 9180 | 3D Studio | `studio:3d` | the 3D hostname |
| 9183 | Sound API and studio | `studio:sound` | the sound hostname |
| 9185 | Video API and studio | `studio:video` | the video hostname |

The avatar keeps its place under `/avatar/` on the main hostname.

Everything binds to `127.0.0.1`. That is a change for port 8080, which the old stack bound to `0.0.0.0` (see
[What was fixed](#what-was-fixed-on-purpose)).

### Routes

| Surface | Same paths, same request and response fields |
|---|---|
| OpenAI | `POST /v1/chat/completions` (streaming, tools, vision, `reasoning_content`, `timings`), `POST /v1/responses`, `GET /v1/models` |
| Anthropic | `POST /v1/messages`, `POST /v1/messages/count_tokens` |
| Decisions | `POST /v1/decide`, `POST /v1/systemone`: same `state` / `questions` request, same `answers` / `usage` response, same 32,000 and 64,000 token budgets |
| Health | `GET /health`, `GET /api/health`, `GET /v1/active-model`: same keys |
| Image studio API | `POST /v1/images/generations`, `/v1/jobs/{id}`, `/v1/jobs/{id}/result`, the `/v1/images` library, `thumb`, `file`, `cutout`, `derive`, `to-3d` |
| 3D studio API | `POST /v1/assets`, `/v1/jobs`, `glb`, `geometry`, `preview`, `export/{fmt}`, `/v1/exports/{id}`, `segment`, `parts`, `thumb`, `input/{i}`, `/v1/engines` |
| Sound API | `POST /v1/sounds`, `/v1/jobs`, `audio?format=`, `clip`, `peaks` |
| Video API | `POST /v1/videos`, `/v1/jobs`, `cancel`, `video`, `poster`, `last-frame`, `inputs/{name}` |
| Avatar | `/avatar/api/*` with the same binary turn stream |

On the studio hostnames the old field names, status words (`queued`, `running`, `succeeded`, `failed`), limits
(prompt lengths, image sizes, 12 active image jobs, 8 active 3D jobs), error sentences and error shape
(`{"detail": "..."}`) are kept. The same operations also exist once, for all kinds, on the unified API at `/v1/*`
of the main hostname, with Moon-Pie job objects and `{"error": {"code", "message"}}` errors. The behaviour-by-
behaviour comparison with the old services, with the test that proves each row, is
[CONFORMANCE.md](../apps/server/test/generators/CONFORMANCE.md).

Reasoning controls behave as before: `reasoning_effort` of `none`, `off`, `minimal`, `disabled` or `false` turns
thinking off.

### Keys

Existing key strings keep working. At migration they are imported **by hash**: Moon-Pie never stores the old
plaintext. Each imported key gets the scopes that match what it could do before:

| Old key | Scopes after import |
|---|---|
| Strata primary key | `llm`, `decisions`, `avatar`, `monitor:read` |
| `strata_...` keys (active ones) | `llm`, `decisions`, `avatar` |
| `flux_...` keys and the old 64-hex image key | `images`, `3d` |
| `trellis_...` keys and the old 64-hex 3D key | `3d` |
| `sfx_...` keys | `sound` |
| `vid_...` keys | `video` |

They show up in the key list as `legacy-<service>-<label>-<id>`, flagged `legacy`. Revoked `strata_` keys are not
imported.

The server does not derive a scope from a key's prefix: the scopes are whatever the import file says, and this
table is the suggested mapping. What the scopes mean for
a client is in [Keys and authentication](#keys-and-authentication).

## Behaviour differences for API clients

Every deliberate difference a client of the old stack can observe, one row each: what the old stack did, what
Moon-Pie does now, and what the client has to change. "Nothing" means an existing client keeps working. "Not
specified" means what the old stack did is not known; it was not guessed.

Each row was checked against the server code (`apps/server/src/llm/`, `apps/server/src/generators/`,
`apps/server/src/http/`, `packages/shared/src/errors.ts`) and, for the generator services, against
[CONFORMANCE.md](../apps/server/test/generators/CONFORMANCE.md): every row there that is not marked identical is
listed here. None of the outputs was produced for this page; bodies are quoted from the code.

"Unified" means the routes at `/v1/*` of the main hostname (`full` and `public-api` listeners). "Studio listener"
means a `studio:<kind>` listener, the old hostname of one service.

### LLM

Old: Strata on ports 8080 / 8181 / 8182, or llama-server behind the model switch while DeepSeek or GLM ran.

| Topic | Old behaviour | Moon-Pie now | What a client must change |
|---|---|---|---|
| Unknown `model` name | The field was not used for routing. Whichever model was active answered, whatever the name | The name is resolved: an id, an alias, `default`, or left out (the default model). Any other name is 404 `model_not_found` (`no model named "..."; see GET /v1/models`), unless the server sets `settings.llm.unknown_model` to `default`; then the default model answers. The shipped default is `reject`; a migrated install may set `default` for old clients | Send an id from `GET /v1/models`, or `default`, or leave the field out. Do not rely on that setting |
| `model` in the response | Echoed only when the request used an alias | Always the public id of the model that answered | Nothing |
| Model ids | `qwen3.8-flash-next-iq3_s` (API) and `qwen3.8-flash-next` (switch) disagreed | One id per model (`qwen3.8-27b`, `qwen3.8-27b-uncensored`). The old names are aliases | Nothing. Use the new id when convenient |
| A model the key may not use | Not possible: every key could use the active model | A key with a `models` allow-list gets 403 `model_denied` for other models | Nothing for imported keys (no allow-list) |
| `GET /v1/models` entries | `id`, `object`, `status.value` (`loaded` / `unloaded`), `meta.n_ctx`, `architecture`, `aliases`, plus one extra entry per alias with `alias_of`. An empty list while no model was loaded | `id`, `object`, `created` (0), `owned_by` (`moonpie`), `aliases`, `label`, `context_length`, `capabilities` (`chat`, `embeddings`, `vision`). One entry per model, no alias entries, no `status` or `meta`. Lists every enabled model the key may use, loaded or not | Read `context_length` instead of `meta.n_ctx`. Do not expect alias entries or `status` |
| `GET /models` (no `/v1`) | Same answer as `/v1/models` | Not a route | Use `/v1/models` |
| `GET` / `POST /v1/switch-model` | Listed the models; switched the one running model (primary key) | Not a route. Every configured model is served at once | Pick the model with the `model` field |
| `POST /v1/load`, `/v1/unload`, `/load`, `/unload` | Loaded or unloaded the model (primary key) | Not routes. Models load on demand. Admin: `POST /api/pool/models/{id}/load` or `unload` | Stop calling them |
| `GET /status`, `/v1/status`, `/props`, `/slots`, `/v1/vram`, `/mcp` | Live status, llama.cpp-style properties and slots (primary key) | Not routes. `GET /api/llm` (scope `monitor:read`, `full` listeners) shows replicas and queues | Stop calling them |
| `GET /metrics` | JSON for the old Monitor (primary key); Prometheus text only with `Accept: text/plain` or `?format=prometheus` | Prometheus text only. Scope `monitor:read`. Only on `full` listeners: not on the public `/v1` endpoint and not on studio listeners. The old JSON is replaced by `GET /api/monitor/snapshot` | Scrape it as Prometheus text, or read `/api/monitor/snapshot` |
| `GET /gpu-status` | GPU and queue JSON (primary key) | Not a route. `GET /api/pool`, `GET /api/monitor/snapshot` | Use the new routes |
| `/api-keys`, `/api-keys/revoke`, `/api-key-usage`, `/asset-api-keys*` | Key management with the primary key; tokens returned in clear | Not routes. `GET` / `POST /api/keys`, `PATCH` / `DELETE /api/keys/{id}`, `POST /api/keys/{id}/rotate`, `GET /api/keys/{id}/usage` (scope `keys:manage`). A secret is returned once, at creation or rotation | Use `/api/keys`. Store the key when it is shown |
| `/settings`, `/config`, `/remote-access` | Strata settings and the tunnel switch | Not routes. `GET` / `PATCH /api/settings`; `GET /api/tunnel`, `POST /api/tunnel/start` or `stop` (scope `admin`) | Use the new routes |
| `GET /decisions-api` | A documentation page | Not served | Read [API.md](API.md) |
| CORS relay on port 8086 | A relay for LAN browsers. It forwarded only `Authorization` and `Content-Type`, so `x-api-key` was dropped, and it broke streaming | Gone. The API answers browsers itself according to `settings.cors.origins` (a list of origins, or `*`; never with cookies) | Point browser apps at the API itself |
| What a removed route answers | The old answer | A path under `/v1/` or `/api/`, and any path on the public `/v1` endpoint: 404 with `no route <METHOD> <path>`. On a `full` listener a `GET` of another path without a file extension (`/status`, `/props`, `/gpu-status`) is answered with the web UI page (status 200) when the web UI is installed, not with JSON | Do not probe the removed routes; a 200 there is an HTML page |
| Error body | `{"error": {"type", "message"}}` on every route | By route. OpenAI routes (`/v1/*` except the two below): `{"error": {"message", "type", "param", "code"}}`. `/v1/messages` and `/v1/messages/count_tokens`: `{"type": "error", "error": {"type", "message"}, "request_id"}`. `/api/*`, `/health`, `/metrics`: `{"error": {"code", "message"}}` | Clients that read `error.message` are unaffected. A client that matched `error.type` must check the new values (for example `not_found_error`, `rate_limit_error`, `server_error`) |
| 401 text | `missing or wrong API key` on Strata; `a valid API key is required` on the switch | `missing or wrong API key`; `this API key is disabled`; `this API key has expired` | Nothing |
| 403 for an extra key on an admin route | `{"error": {"type": "forbidden", "message": "This action needs the primary Strata API key."}}` | 403 `scope_denied`, with the missing scope in the message. The imported primary key is not `admin` either | Use a key with the scope the route needs |
| `/v1/messages`: ids | Strata: `msg_<24 hex>`. With a llama model active the request was proxied as it was (llama-server's own body) | `msg_...` for the message and `toolu_...` for tool-use ids, in the complete answer and in the stream. `usage` always has `cache_creation_input_tokens` (0) beside `cache_read_input_tokens`; a thinking block always has `signature` (empty) | Nothing. Send the `toolu_...` id back in `tool_result` as received |
| `/v1/messages`: `ping` events | None. `: keep-alive` comment lines | `event: ping` with `data: {"type": "ping"}` right after `message_start` and every `settings.llm.messages_ping_s` seconds (default 10; 0 turns them off), also while the request waits in the queue | Ignore unknown event types, as the Anthropic SDKs do |
| `/v1/messages`: request id | None | Response header `request-id` on every `/v1/messages*` response, with the same value as `X-MoonPie-Request-Id`. Error bodies and in-stream `error` events carry it as top-level `request_id` | Nothing. Quote it when reporting a problem |
| `/v1/messages`: overload | 503 `{"error": {"type": "server_error", ...}}` | 503 with `error.type` `overloaded_error` (queue full, queue timeout, model unavailable). Never 529 | Treat 503 `overloaded_error` as "retry later" |
| Too many requests at once | One generation at a time. The others waited without a visible position, up to 1800 s for a GPU. 503 `server_error` while the GPU was busy or the engine started. No rate limits | One queue per model. A request over its key's `max_concurrent` waits; it is not refused. 429 only for `rpm`, `tpm`, a quota, the per-address rate, the global rate or a lockout. 503 `queue_full` when `settings.queue.max_length` requests (512) already wait for the model (`Retry-After: 5`); 503 `queue_timeout` when no slot came free within `settings.queue.max_wait_s` for the class (300 s `interactive`, 900 s `standard`, 86400 s `batch`; `Retry-After: 10`) | Retry 503 after `Retry-After`. Do not treat a long wait as an error |
| Seeing the wait | Not visible | Response header `X-MoonPie-Queue-Position` (0 = a slot was bound at once). A waiting stream gets `: queue N` comment lines every `settings.queue.heartbeat_s` seconds (10) | Make sure the SSE parser ignores comment lines (the standard requires it) |
| Priority | None | Request header `X-MoonPie-Priority` (`interactive`, `standard`, `batch`) can lower the class of one request, never raise it above the key's class. Another value is 400 | Optional |
| Rate limits | None anywhere | 429 `rate_limited` with `Retry-After`: per address before authentication (`settings.limits.ip_rpm`, default 600 a minute), per key (`rpm`, `tpm`), global on generation routes (off by default), and after repeated failed credentials from one address (`Retry-After: 60`). 429 `quota_exceeded` for a key's `monthly_token_quota` | Honour `Retry-After`. Imported keys start with no per-key limits |
| While the model was being switched | 503 for every request until the new model was up | No switching. A model that is not loaded is loaded for the request, which waits in the queue meanwhile | Nothing |
| `reasoning_effort` | `none`, `off`, `minimal`, `disabled`, `false` turned thinking off; `high`, `xhigh`, `max`, `maximum` became `xhigh` | The five "off" words (also in `reasoning.effort`) become `none` on chat completions. Every other value is passed to llama-server as sent | Send a value llama-server accepts |
| Anthropic `thinking` | `{"type": "disabled"}` turned thinking off; `{"type": "enabled", "budget_tokens": N}` was mapped to an effort | `{"type": "disabled"}` becomes `chat_template_kwargs.enable_thinking = false`. Everything else is passed to llama-server as sent | Nothing for `disabled` |
| `strata_mcp`, `strata_prefix`, `experimental_speed_projection` | Strata request fields (`strata_mcp` ran MCP tools from Strata's own page) | Removed from the request before it reaches the model. The chat API runs no MCP tools | Stop sending them. MCP servers belong to agent projects ([AGENTS.md](AGENTS.md)) |
| Other request and response fields | Strata's own engine built the answers | Requests and responses pass through llama-server unchanged, apart from the `model` field, the usage chunk of a stream (asked for by the server, removed again if the client did not ask) and the rows above | Check anything that depended on a detail of Strata's own output |
| `POST /v1/decide`, `/v1/systemone` | Any key. Prompted, then validated. `model` ignored | Scope `decisions`. Constrained decoding with a JSON schema; one retry; 502 `structured_output_failed` if both answers are unusable. Same request, response and token budgets. `model` still ignored: the default model answers | Nothing with an imported `strata_` or primary key (they get `decisions`) |
| `GET /health`, `/api/health` | `service`: `strata` (or `llama.cpp`). `status`: `ok` on Strata | Same keys. `service` is `moonpie`. `status` is `ok` when the default model has a healthy replica, else `loading`. Describes the default model | Do not match `service` against the old names |
| `GET /v1/active-model` | `backend`: `strata` or `llama` | Same keys. `backend` is `llama-server` or `external`. Describes the default model | Do not match `backend` against the old names |
| Key header | `Authorization: Bearer` or `x-api-key` on Strata | The same two, on every listener | Nothing |
| Extra keys while another model ran | `strata_` keys got 401 on port 8080 and with a llama model active | Keys work for every model, on every listener | Nothing |

New LLM routes with no old counterpart: `POST /v1/completions`, `POST /v1/embeddings`, `GET /v1/models/{id}`,
`/v1/batches*`. Every response carries `X-MoonPie-Request-Id`.

### Keys and authentication

Old: one plaintext store for Strata keys and one JSON file per asset service.

| Topic | Old behaviour | Moon-Pie now | What a client must change |
|---|---|---|---|
| Existing key strings | Stored and listed in plaintext | Imported by hash at migration; the same string keeps working. Listed as `legacy-<service>-<label>-<id>`, flagged `legacy`. The secret can never be shown again | Nothing. Rotate into an `mp_` key when convenient |
| What an imported key may do | Fixed by the service whose store held it | Fixed scopes given at import (the suggested defaults): primary Strata key `llm`, `decisions`, `avatar`, `monitor:read`; active `strata_...` keys `llm`, `decisions`, `avatar`; `flux_...` and the old 64-hex image key `images`, `3d`; `trellis_...` and the old 64-hex 3D key `3d`; `sfx_...` `sound`; `vid_...` `video`. No imported key has `voice`, `agents`, `projects`, `keys:manage` or `admin` | For anything else, ask the owner for a key with that scope |
| The primary Strata key | Full control: key management, settings, switching, the Monitor | Not `admin`. It can call the LLM, decisions and avatar APIs and read the monitor. Admin work is done with the owner login or an `admin` key | Tools that managed the server with the primary key need the owner login or an `admin` key |
| Revoked `strata_` keys, the two obsolete single-key files | Inactive | Not imported | Nothing |
| A key of one service on another service | Unknown there: 401 | A valid key without the route's scope: 403 `scope_denied`. One key may carry several scopes | Nothing, unless the client told the two cases apart by status |
| Who can do admin work | The holder of the primary key | The owner session (password, optional TOTP) or a key with `admin`. Admin routes exist only on `full` listeners | Use the web UI or an `admin` key |
| Key limits | None | A key can have `rpm`, `tpm`, `max_concurrent`, `monthly_token_quota`, `daily_job_quota`, a model allow-list, an address allow-list (403 `ip_denied`) and an expiry. Imported keys have none of them | Nothing |
| Avatar key | Any key Strata accepted | A key or session with the `avatar` scope (see [Avatar](#avatar)) | Imported Strata keys have it |

### All generator services

Old: the image (9181), 3D (9180), sound (9183) and video (9185) services, each with its own key file.
These rows hold for all four, on the studio listeners and on the unified routes unless a row says otherwise.

| Topic | Old behaviour | Moon-Pie now | What a client must change |
|---|---|---|---|
| Job id format | Lower-case UUID4. A malformed id was 404 | A prefix by kind plus 20 characters: `img_` (image and cutout), `a3d_`, `snd_`, `vid_`, `avt_`, `tts_`. Export ids are job ids. Items brought in by `import-legacy-outputs` have the prefix plus the 32 hex digits of their old UUID | Treat ids as opaque strings. Do not validate them as UUIDs. Old ids and download URLs do not exist on the new server |
| Whose jobs a key sees | Every key of a service saw the whole library of that service | A key sees and changes only the jobs it created. A job of another key is 404, never 403. A key with `admin` sees all | Use one key per application, or an `admin` key for a tool that must see everything |
| Scope on a studio listener | Any active key of that service | Every `/v1/*` route of a `studio:<kind>` listener needs that kind's scope (`images`, `3d`, `sound`, `video`). A key without it gets 403 `{"detail": "..."}` naming the scope. The job routes there serve only that studio's kinds; a job of another kind is 404 | Nothing for imported keys on their own service |
| Key header | `Authorization: Bearer` only | `Authorization: Bearer` or `x-api-key` | Nothing |
| 401 on a studio listener | `{"detail": "Missing or invalid bearer token"}` | The same body | Nothing |
| Refusals before the handler on a studio listener | Not specified, except the 401 above | 401, 403, 413 and 429 raised before the route's handler runs (bad key, missing scope, body too large, rate limit, stream limit) are `{"detail": "<sentence>"}` too | Nothing |
| Anonymous request with an oversized body | Not specified | The credential is checked before the body is read and before its size is checked: 401, not 413 | Nothing |
| Validation errors (422) | FastAPI's list: `{"detail": [{"loc", "msg", "type"}]}` | Status 422 with one sentence: `{"detail": "..."}` | Do not parse the old list shape |
| Error body on the unified routes | No such routes | `{"error": {"code", "message"}}`; an invalid field is 422 `invalid_request` with the old sentence | New clients only |
| Unknown path on a studio listener | Not specified | A path under `/v1/` that is not a route: 404 `no route <METHOD> <path>` in the OpenAI error shape, not `{"detail"}`. A `GET` of another path without a file extension gets the studio page | Nothing |
| `/internal/*` | `offload`, `place`, `execute`, `jobs/{id}` on the public ports, without a key | No `/internal/*` route exists on any listener. The server refuses to register one | Nothing should have called them |
| `/redoc`, `/ui/*` | Served | Not served. `GET /docs` is a plain table of the routes and `GET /openapi.json` lists paths and methods without schemas | Do not generate a client from `/openapi.json` |
| CORS | No CORS headers; same-origin only | `settings.cors.origins` applies on every listener | Nothing |
| Cancel | Video only. Image, 3D and sound had no cancel route | `POST /v1/jobs/{id}/cancel` on every studio listener and on the unified routes. 409 `Only queued or running jobs can be cancelled` | Optional |
| Status of a cancelled job | Video: `status: "failed"`, `stage: "cancelled"`, `error: "Cancelled"` | Studio listeners, every kind: the same three values, so a client that polls "until succeeded or failed" still ends. Unified routes: state `cancelled` | Studio clients: nothing. Unified clients: handle `cancelled` |
| Progress | Polling only | Polling still works. `GET /v1/jobs/{id}/events` (SSE: `state`, `progress`, `done`) on every studio listener and on the unified routes | Optional |
| Restart | Queues were in memory. Image: queued and running jobs were lost, failed jobs too. Sound and video: a stored job still `queued` or `running` became `failed` with `The service restarted before this finished` | Jobs are rows in the database. Queued jobs are queued again. A job that was running is run again from the start with the same seed, unless it had already used `generators.max_attempts` (2) tries; then it fails with code `interrupted`. A job whose key was deleted or disabled fails instead | Keep polling the same id after a restart |
| Worker crash during a job | Not specified in general (3D: the job failed) | The job is run again on a fresh worker, `generators.max_attempts` times in all, then fails with `worker_crashed` | Nothing |
| Failed jobs | Image: memory only, gone after a restart. Sound and video: stored | Stored for every kind, then deleted after `generators.retention.failed_days` (7), cancelled ones too | Read the error soon |
| Derived files | Thumbnails, converted files and 3D exports were never deleted | Exports, previews, conversions, bakes, thumbnails and peaks are hidden jobs that expire after `generators.retention.utility_hours` (24). They are made again on the next request. Finished jobs of the library are kept (`succeeded_days` 0) | Download an export when it is ready; do not keep its URL for days |
| Queue full | Image: 429 `Generation queue is full; poll an existing job` at 12 active. 3D: 429 `The 3D queue is full; wait for a job to finish` at 8 active | The same sentences and limits (`generators.max_active`), now with `Retry-After: 5`. On the unified routes the code is `rate_limited` | Nothing |
| Daily job quota | None | A key with `daily_job_quota` gets 429 `quota_exceeded` with `Retry-After` until 00:00 UTC. Derived jobs do not count | Nothing for imported keys (no quota) |
| Rate limits | Not specified beyond the queue-full 429 | The per-address, per-key and global limits of the [LLM](#llm) table apply to these routes too, with 429 and `Retry-After`. On a studio listener the body is `{"detail": "..."}` | Honour `Retry-After` |
| Open event streams | No event streams | At most `settings.limits.streams_per_credential` (32) event streams and WebSockets open per key or user and `settings.limits.streams_per_ip` (64) per address (IPv6: per /64); 0 turns a limit off. The next one is refused before it opens: 429 `rate_limited`, `Retry-After: 5`, `too many streams are open with this credential (limit N); close one and try again` or `... from this address ...`. `GET /v1/jobs/{id}/events` counts. LLM streaming requests and avatar turns do not | Close event streams you no longer read. Poll when you watch many jobs |
| Waiting for a GPU | Each service had its own in-memory queue in front of the GPU pool | One queue per model with the key's class, fair queueing across keys and the key's `max_concurrent`, as for LLM requests. `X-MoonPie-Priority` can lower the class | Nothing |
| Studio `GET /health` | Per service. A model that was not on a GPU could make the service report not ready (sound: `ok` only with an engine `ready`); image: not specified | Same shape per service. A model that is installed but not loaded (`standby`) is healthy: it loads on the first job. Not installed or failed is not healthy | Do not use `/health` to tell whether a model is in VRAM |
| Usage records | Per service, in a shared file; some jobs were never recorded | One usage event per job in the database, charged to the key | Nothing |

### Images

Old: the FLUX image service. Listener `studio:images`, scope `images`.

| Topic | Old behaviour | Moon-Pie now | What a client must change |
|---|---|---|---|
| A bad reference image | The job was accepted and then failed (`A reference image is not valid base64`, `Each reference image must be between 1 byte and 16 MiB`, `A reference image could not be decoded`) | The same sentences as 422 at submit; no job is created | Handle 422 on `POST /v1/images/generations` |
| Largest `seed` | 2^63 - 1 | 2^53 - 1 | Send seeds below 2^53 |
| `DELETE /v1/images` with a malformed id | 422 `Image ids must be UUIDs` | 422 `Image ids must be job ids` | Nothing |
| `POST /v1/images/{id}/to-3d`: which key | The image service used a 3D key it found by its label ("Image Studio") | The caller's own key needs the `3d` scope as well as `images`. Without it: 403 (`this API key does not have the 3d scope, which making a 3D model needs`). Imported image keys get `3d` with the suggested scopes | Nothing with an imported image key. New keys: ask for `images` and `3d` |
| `to-3d`: picture refused by the 3D input rules | 502 `{"detail": "3D Studio refused the image: ..."}` | Studio listener: the same, 502 `{"detail": "3D Studio refused the image: {\"detail\":\"Image 1: <reason>\"}"}`. Unified route: 422 `{"error": {"code": "image_rejected", "message": "This picture cannot be made into a 3D model: <reason>"}}` | Studio clients: nothing. Unified clients: treat 422 `image_rejected` as a problem with the picture, not as a server fault |
| `to-3d`: `studio_url` in the answer | A hard-coded URL of the old 3D hostname | The setting `generators.studio_3d_url` (set it to the old URL to keep it) | Nothing |
| `GET /health` | `ok`, `model`, `visible_gpu`, `gpu`, `queued` | The same keys plus `model_state` | Nothing |
| Failed jobs in the library | Gone after a restart | Kept until `failed_days` | Nothing |
| Usage detail | Pixel and reference-image counts were recorded | One event per picture; pixel and reference counts are not recorded | Nothing |

New on this service: `POST /v1/jobs/{id}/cancel`, `GET /v1/jobs/{id}/events`; on the unified routes also
`POST /v1/images/cutout` for a picture that is not in the library.

### 3D

Old: 3D Studio. Listener `studio:3d`, scope `3d`.

| Topic | Old behaviour | Moon-Pie now | What a client must change |
|---|---|---|---|
| Input picture checks | Decoded and checked at submit: 422 `Image N: <reason>`; `background_removed` in the 202 answer | The same checks, sentences and 202 field at submit, when the server has ffmpeg (`generators.ffmpeg`). Without ffmpeg the worker applies the same rules when the job runs: the picture then fails the job, and `background_removed` is `false` in the 202 | Nothing on a server with ffmpeg. Otherwise check the job result as well |
| Export interrupted by a restart | Failed with `Export interrupted by server restart; please retry` | An export is a durable job: it is run again after the restart | Keep polling `GET /v1/exports/{id}` |
| Export ids | UUIDs | Job ids (`a3d_...`) | Treat as opaque |
| Old export files | Never deleted | Expire after `utility_hours`; a later download answers 404 `Export file is no longer available` or `Unknown export` | Download when ready, or export again |
| Request body of `POST /v1/assets` | JSON with base64 | JSON with base64, or `multipart/form-data` file parts | Nothing |
| Usage | Pixal3D generations were not recorded | Every generation is recorded; exports and bakes are recorded without counting as jobs | Nothing |

New on this service: `POST /v1/jobs/{id}/cancel`, `GET /v1/jobs/{id}/events`.

### Sound

Old: Sound Studio. Listener `studio:sound`, scope `sound`.

| Topic | Old behaviour | Moon-Pie now | What a client must change |
|---|---|---|---|
| `GET /v1/jobs/{id}/audio` with `gain_db` or a fade out of range | 500 from the model class | 422 (`gain_db` -30 to 30, `fade_in` and `fade_out` 0 to 10) | Nothing |
| `GET /health`: engine `state` | `loading`, `ready`, `failed`, `offline`. `ok` when an engine was `ready` | An engine that is installed but not loaded is reported as `ready` (it accepts jobs). `ok` when an engine is `ready` or `loading`. Each engine also has `loaded` and `gpu` | Read `loaded` to know whether the model is on a GPU |
| Cancel | No route | `POST /v1/jobs/{id}/cancel` | Optional |
| Usage | One row per sound | One event per sound, with the seconds of audio | Nothing |

New on this service: `POST /v1/jobs/{id}/cancel`, `GET /v1/jobs/{id}/events`.

### Video

Old: Video Studio. Listener `studio:video`, scope `video`.

| Topic | Old behaviour | Moon-Pie now | What a client must change |
|---|---|---|---|
| Cancelled job | `status: "failed"`, `stage: "cancelled"`, `error: "Cancelled"` | The same on the studio listener. State `cancelled` on the unified routes | See [All generator services](#all-generator-services) |
| Model not installed | 503 `The video model is still being installed (n of m weight files present). Try again later.` | 503 `video is not available on this server`. The worker answers the old sentence when files are missing at load | Do not parse the file count |
| Not enough host RAM for the worker | The job failed with `Host RAM: only N MiB available; the video worker needs M MiB` | The job waits, with that sentence as its `stage`, and runs when the RAM is there | Do not treat the sentence as a failure while `status` is `queued` |
| `GET /health`: `install` | `installed`, `files_present`, `files_needed` as real file counts | `installed` is real; `files_present` and `files_needed` are 1 and 1 (0 and 1 when not installed) | Read `installed` only |
| `GET /health`: `model_state`, `worker` | `model_state`: the worker's state, `installing`, `standby` or `queue unavailable`. `worker`: the worker's own health | `model_state`: `ready`, `loading`, `standby`, `failed` or `installing`. `worker` is always `null`. `queue_available` is always `true` | Do not read `worker` |

New on this service: `GET /v1/jobs/{id}/events`.

### Avatar

Old: the avatar service behind `/avatar/` on port 8080. Now `/avatar/api/*` and
`GET /avatar/health` on `full` listeners, and the same routes at `/v1/avatars/*` on `full` and `public-api`.

| Topic | Old behaviour | Moon-Pie now | What a client must change |
|---|---|---|---|
| Who may call | Any key Strata accepted, checked by asking Strata's `/v1/models` | A key or a signed-in user with the `avatar` scope, checked by the server itself | Imported Strata keys have `avatar`. Other keys need the scope |
| 401 | `{"detail": "A valid Strata API key is required"}` | `{"detail": "A valid API key with the avatar scope is required"}` | Do not match the old sentence |
| Valid key without the scope | Not possible | 403 `{"detail": "..."}` naming the scope | Ask for the `avatar` scope |
| 503 while Strata was down or loading | `The Strata model is not ready yet`, `Strata is not reachable, so the key cannot be checked` | These two answers do not exist: the key check does not need the LLM | Nothing |
| Error shape | `{"detail": "..."}` | `/avatar/api/*`: `{"detail": "..."}`, including 401, 403, 413 and 429 raised before the handler. `/v1/avatars/*`: `{"error": {"code", "message"}}` | Nothing on `/avatar/api/*` |
| Conversation memory, the pending camera glance, the kept call audio | Keyed by the page's `session` id only: any key that knew the id could read, reset or clone it | Keyed by caller and `session` id | Use the same key for a whole conversation |
| Looks, voices and presets | Shared by every key | Built-in ones are shared. One a caller adds belongs to that caller (admins see all). The list shapes are unchanged | Add them with the key that will use them |
| `power.workers` | The health answers of the face and voice workers | `{face, voice}`, each `{state, gpus}` of the replica | Do not read worker internals from it |
| `state.llm.name` | The Strata model name | The Moon-Pie model id | Do not match the old name |
| The avatar's LLM calls | A second HTTP request to Strata with the caller's key | Run inside the server as the caller: queued and counted on the caller's key, so its model allow-list and monthly token quota apply | Nothing |
| Waiting for the LLM before a turn | Until the LLM had nothing in flight, at most 20 s | Until nothing is in flight, or a slot is free and nobody is queued. The same on a one-slot model | Nothing |
| `GET /avatar/`, `/avatar/ui/*` | The old page | The page is part of the Moon-Pie web UI | Nothing |

### Voice

Old: Kokoro (port 8880), Chatterbox (8890) and Speaches speech-to-text (8000), bound to loopback, started by
hand, without a key, and not running when the old stack was inspected. Speech was
otherwise only available inside the avatar.

| Topic | Old behaviour | Moon-Pie now | What a client must change |
|---|---|---|---|
| Text to speech | OpenAI-style speech on the loopback ports of Kokoro and Chatterbox, no key. Request details: not specified | `POST /v1/audio/speech` on `full` and `public-api` listeners, scope `voice`. The OpenAI call: `input` (at most 4096 characters), `voice`, `response_format` (`mp3` default, `opus`, `aac`, `flac`, `wav`, `pcm`), `speed` 0.25 to 4; `model` and `instructions` are accepted and ignored. The answer is the audio, with header `X-MoonPie-Job` | Use the new base URL and a key with `voice`. No imported key has that scope |
| Errors | Not specified | OpenAI shape, 400 with `param` for a bad field; 502 or 503 when the voice model fails or is unavailable | Nothing |
| `stream_format` | Not specified | `audio` (default): the whole file in one answer. `sse`: refused with 400, `param: "stream_format"`; the worker writes whole files | Do not ask for `sse` |
| Client goes away | Not specified | Closing the connection cancels the speech job | Nothing |
| Voice list | Not specified | `GET /v1/audio/voices`: `{object: "list", data, default, openai, response_formats, source}`. The OpenAI voice names are mapped to Kokoro voices | Optional |
| While the avatar is on | A separate engine process | The request runs on the avatar's voice process; no second copy of the model is loaded | Nothing |
| Speech to text | Speaches `POST /v1/audio/transcriptions` on port 8000 | Not provided as an API. The avatar transcribes its own turns | Keep your own speech-to-text service |

## What changed for people who managed the server

| Topic | Before | Now |
|---|---|---|
| Key management | Strata's About and Assets tabs, signed in by pasting the primary key. One store for Strata keys, one JSON file per asset service. Tokens shown and copyable at any time | One key system: the web UI's Keys page or `/api/keys`. A key is shown **once**, at creation or rotation. Scopes, limits, expiry, IP allow-list and usage per key |
| Seeing a key again | `GET /api-keys` returned every token, including the primary key | Not possible: only hashes are stored. Lost key = rotate |
| Admin access | Holding the primary key | The owner login (password, optional TOTP), or a key with the `admin` scope. The imported primary key is **not** admin with the suggested scopes (give it `admin` in the import file if you want that) |
| Asset keys | A key of one service did not work on another; keys were created only by Strata | A key carries any set of scopes: `images`, `3d`, `sound`, `video`, `avatar`, `voice` |
| Model switching | One model at a time. `POST /v1/switch-model` stopped Strata and started DeepSeek V4 Flash or GLM 5.3 Flash on llama-server; the public `/v1` endpoint was down meanwhile and extra keys stopped working | No switching. Every configured LLM is served at once; the client picks with `model`. Two models that share a home GPU and do not fit together swap on demand |
| DeepSeek V4 Flash, GLM 5.3 Flash | Selectable in the UI | Not in the default configuration. To serve one, add a `models.llm[]` entry with its GGUF ([OPERATIONS.md](OPERATIONS.md#adding-a-model)); it is then available alongside the default model |
| Usage accounting | Per key: only cache-reused prompt tokens and output tokens, 90 days. Generator usage in another file. Lost detail on restart | Every request: key, model, route, class, queue wait, time to first token, fresh and cached prompt tokens, output tokens, duration. Every generator job. 400 days. `GET /api/keys/{id}/usage`, `GET /api/monitor/usage` |
| Monitor | Strata's Monitor tab, fed by the pool, a root power script and two usage files | Built in: `/api/monitor/*`, alerts, Prometheus `/metrics`. Only wall and CPU power need the small root helper `moonpie-sensors` |
| GPU scheduling | A separate pool service plus logic in Strata; home models as long-lived services; borrowed clone workers | One scheduler ([GPU-POOL.md](GPU-POOL.md)). Same homes, VRAM needs, video pair and RAM gate, as data in `config.pool`; plus class priorities, rotation, LLM elasticity and a reason for every wait |
| Settings | A run config, `boot.env`, launcher scripts, unit files, hard-coded values | `config.json` ([CONFIGURATION.md](CONFIGURATION.md)), changeable live |
| Tunnel | Started by the Strata process; went down with it | A child of `moonpie-server`, independent of any model |
| Services | About fifteen user and system units | `moonpie-server.service`, optionally `moonpie-sensors.service` |
| Remote access switch | `POST /remote-access` | `POST /api/tunnel/start` / `stop` |
| Routes removed | `/v1/switch-model`, `/v1/load`, `/v1/unload`, `/v1/vram`, `/slots`, `/props`, `/status`, `/gpu-status`, `/api-keys*`, `/asset-api-keys*`, `/settings`, `/config`, `/remote-access`, `/mcp`, JSON `/metrics` | Their replacements are in [API.md](API.md#old-strata-routes) |

## What was fixed on purpose

These were findings in the old stack. Moon-Pie does not reproduce them.

### In the Strata LLM server

| # | Finding | In Moon-Pie |
|---|---|---|
| 1 | Unauthenticated `/internal/gpu-pool/*` reachable from the LAN through ports 8080 and 8086; the LLM could be unloaded without a key | No `/internal/*` route can be registered on any listener. Pool control is `POST /api/pool/...` with the `admin` scope. Listeners bind to loopback |
| 2 | If the pool service was down, concurrent requests reached one engine without a lock | The queue and the scheduler are in the server process; there is no second service to lose |
| 3 | Keys stored and returned in plaintext, including the primary key | Hashes only; shown once |
| 4 | Per-key usage counted only cached prompt tokens and output tokens | Fresh and cached prompt tokens, output tokens and requests are recorded per request |
| 5 | Extra keys failed on the model switch and while another model ran; the switch read the key only at start | One key store, checked on every request, for every model |
| 6 | Port 8182 had two owners; the public endpoint was down whenever a llama model was active | 8182 is always the `public-api` listener |
| 7 | The CORS relay broke streaming and dropped `x-api-key` | No relay; CORS is a setting |
| 8 | With a llama model active there was no GPU status, key usage, key management or accounting | The same features for every model |
| 9 | Boot always started one model; stop left the switch running; a 182 MB log never rotated | One unit starts and stops everything; child logs rotate at 20 MB x 5 |
| 10 | Hard-coded GPU roles, file paths, hostnames and "all 4" GPU text | Configuration; any number of GPUs |
| 11 | Disagreeing model ids and labels; a documented 409 that was never sent | One id per model, aliases for the old names |
| 12 | The monitor depended on four external pieces | Built in |
| 13 | The run config's host and port were overridden by a launcher; running the wrong script collided | One config, one entry point; `moonpie-server doctor` checks that listener ports are free |

### In the image, 3D, sound and video services

| Finding | In Moon-Pie |
|---|---|
| `/internal/*` unauthenticated on the public image, video and sound ports | Gone |
| Failed image jobs kept in memory only; the job table never pruned | Jobs are rows in the database, failed ones included; retention is a setting |
| Library orphans: thousands of cache files without a job | Derived files are jobs that expire (`generators.retention.utility_hours`) |
| Video cancel reported as `failed`; no cancel for image and sound | Every kind can be cancelled. The unified job says `cancelled`. The studio listeners keep the old video wording (`failed`, stage `cancelled`, error `Cancelled`) for every kind, because old clients poll until `succeeded` or `failed` |
| `to-3d` found its 3D key by a label and hard-coded the 3D hostname | The caller's own key needs `images` and `3d`; the studio URL is the setting `generators.studio_3d_url` |
| Image usage rows written into another user's home; the image service depended on another user's Python environment | Usage is in the database; each worker declares its environment in its manifest |
| The image service refused to start except on one GPU model, with a hard-coded GPU number in the error | Placement is the scheduler's job; workers run where they are put |
| Video jobs stored absolute input paths | Inputs live in the job's own directory |
| A legacy 64-hex token still active among the image keys | Imported like the others and flagged `legacy`; rotate it |
| Queues in memory: any restart lost them | Jobs are durable; queued jobs survive a restart, a running one is run again once |
| Stale documentation, dead code, a retired unit still installed, an ignored environment variable, an operator-precedence slip in the power monitor | Not carried over: the workers were ported file by file (each `workers/<id>/README.md` has a ported-from map) and the power monitor was rewritten as `sensors/` |

Kept as they were, because clients may rely on them: the image default seed (42), the API default engine `moss`,
and the differing `download` defaults of the video and image file routes. The sound API's 30-second cap for both
engines was kept at first and lifted in 2026-11: Stable Audio 3 now goes to its own 47 s (MOSS stays at 30 s), so
a request that used to work still works.

These were checked in `apps/server/src/generators/kinds.ts` and `api.ts`.
`apps/server/test/generators/legacy.test.ts` is the conformance test for the studio surfaces.

### Around the old stack

| Finding | In Moon-Pie |
|---|---|
| The tunnel was a child of the LLM server: stopping Strata took down the image, 3D, sound and video hostnames too | The tunnel is supervised by `moonpie-server` and independent of models |
| No host firewall; SSH accepted passwords; services on `0.0.0.0` | Every listener is loopback by default; the installer offers a firewall profile and warns about `0.0.0.0` binds. The firewall and SSH settings themselves are the operator's: see the [hardening checklist](SECURITY.md#hardening-checklist) |
| Services that existed only because a desktop session was logged in (no linger) | A user unit with linger, or a system unit |
| Unmanaged processes holding VRAM (experiments, other programs' encoders) | Seen as foreign VRAM and planned around; permanent ones are declared in `pool.externals`, which Moon-Pie never starts or stops |

Not addressed by Moon-Pie, because they are outside it: other services on the machine, stale tunnel hostnames,
swap and thermal settings.

## What is not migrated

| Old data | Status |
|---|---|
| Image library, 3D assets, sound and video libraries (`~/ai3d/outputs`) | Not imported automatically. The owner can register them with `moonpie-server import-legacy-outputs --dry-run` and then `--apply`: each file is hard-linked (or symlinked across file systems) into a job that belongs to one owner; the old files are not touched. The new id is the kind's prefix plus the 32 hex digits of the old UUID, so old job ids and download URLs still stop working. The importer does not cover old 3D exports. Status: not run on the real data (CONFORMANCE.md, staging check 21) |
| Avatar looks, voices and presets | Not imported automatically. `import-legacy-outputs --avatar-data <dir>` registers them: built-in looks stay shared, everything else belongs to the owner named at import. Status: not run on the real data |
| Per-key usage history (`api-usage.jsonl`), generator usage rows | Not imported automatically, so usage starts from zero. `moonpie-server import-legacy-usage` loads both files (`apps/server/README.md`, "Usage history import") |
| Lifetime totals (tokens, jobs, energy, savings) | `moonpie-server import-legacy-lifetime` takes them as the Monitor's baseline, so the lifetime counters continue |
| GPU switch history | Not imported |
| API keys | Imported by hash (above). Revoked keys and the two obsolete single-key files are not |
| Chat history of the old web UI | It lived in the browser (`localStorage`); nothing on the server to move |
| Avatar conversations | Were in memory only |
| Queued jobs at the moment of the switch | Lost: the old queues were in memory. Wait until they are empty before you stop the old stack |
| Shared sampling defaults and UI settings of Strata | Not imported. Set defaults per model with `extra_args`, or send them per request |
| DeepSeek and GLM launchers | Not migrated; add the models as config entries if you want them |
| Other programs on the machine | Not part of Moon-Pie. They keep running or not as before |

Moon-Pie deletes nothing of the old stack. Stop and disable the old units rather than removing them, so starting
them again takes you back. Remove the old keys, outputs and configuration only once you are sure.

## Checklist for an API client

1. Keep the base URL and the key. Make one call and check for 200.
2. Send a real model id from `GET /v1/models`, or `default`, or no `model` at all.
3. If you parse `/v1/models`, read `context_length`; expect no alias entries.
4. Stop calling the removed routes (`/models`, `/v1/switch-model`, `/v1/load`, `/v1/unload`, `/status`, `/props`,
   `/slots`, `/gpu-status`, `/api-keys*`, JSON `/metrics`, port 8086).
5. Handle 429 (honour `Retry-After`) and 503 `queue_full` / `queue_timeout` (retry later). On `/v1/messages` the
   503 has the type `overloaded_error`.
6. Let your SSE parser ignore comment lines (`: queue N`) and, on `/v1/messages`, `ping` events.
7. Stop validating job ids as UUIDs.
8. If you list jobs or images, expect only your own key's.
9. On the studio hostnames a cancelled job is still `failed` with stage `cancelled`. On the unified `/v1` routes
   handle the state `cancelled`.
10. Do not parse validation errors as a list: `detail` is one sentence.
11. Close job event streams you no longer read (32 per key, 64 per address by default).
12. For `to-3d`, the avatar and speech, check that your key has the scope: `3d`, `avatar`, `voice`.
13. When convenient, ask the owner to rotate your legacy key into an `mp_` key with the scopes and limits you
    need.

Status: this page was written from the server code and CONFORMANCE.md. No request was sent to a server for it:
bodies and sentences are quoted from the code.
