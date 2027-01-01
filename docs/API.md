# API reference

Every HTTP route of `moonpie-server`: method, path, the scope it needs and the listener profiles that expose it.
The route tables were produced from the server's own route registry (`ctx.routes.list()`), not copied from other
documents. The contract behind them is [ARCHITECTURE.md](ARCHITECTURE.md); request and response types live in
`packages/shared/src/`.

Contents:

- [Basics](#basics): base URL, credentials, listener profiles, headers, open streams, [OpenAPI document](#openapi-document), [MCP server](#mcp-server)
- [Errors](#errors)
- [LLM](#llm): models, chat, completions, responses, messages, embeddings
- [SDK examples](#sdk-examples): OpenAI and Anthropic SDKs
- [Decisions](#decisions)
- [Batches](#batches)
- [Web tools](#web-tools)
- [Generators](#generators): images, 3D, sound, video, voice, avatar, [translate](#translate) and [jobs](#jobs); training: [TRAINING.md](TRAINING.md)
- [Monitor](#monitor)
- [Pool admin](#pool-admin)
- [Model memory and preloading](#model-memory-and-preloading)
- [Auth, users and keys](#auth-users-and-keys)
- [Settings, models and LLM replicas](#settings-models-and-llm-replicas), [model downloads](#model-downloads)
- [System, services, tunnel, audit](#system-services-tunnel-audit), [desktop app downloads](#desktop-app-downloads)
- [Setup](#setup)
- [Projects, sessions, fleets, workspace](#projects-sessions-fleets-workspace)
- [Legacy compatibility](#legacy-compatibility)
- [What was verified](#what-was-verified)

## Basics

### Base URL

A default install listens on `http://127.0.0.1:7700` with the `full` profile. Behind a tunnel or a reverse proxy
the base URL is whatever hostname you mapped to a listener. The examples use:

```sh
export MOONPIE_URL=http://127.0.0.1:7700
export MOONPIE_API_KEY=mp_xxxxxxxx_...        # shown once when the key is created
```

### Credentials

| Credential | How it is sent | Where it works |
|---|---|---|
| API key | `Authorization: Bearer mp_<id8>_<secret>` or `x-api-key: mp_...` | Every listener |
| Owner session | Cookie `moonpie_session` set by `POST /api/auth/login`; state-changing requests also need `X-MoonPie-CSRF` | `full` listeners only |
| Setup token | `X-MoonPie-Setup-Token` | `POST /api/setup/*`, only until setup is complete. Needed from every caller, the machine itself included |

A session is accepted wherever a scope is required, with the scopes of its role: `owner` has all, `operator` all
but `admin`, `viewer` only `monitor:read`. A key with the `admin` scope passes every scope check.

Every route declares who may call it in the route registry, and the check runs before the handler and before the
request body is read: a request with no valid credential and a body over the limit answers 401, not 413.
`GET /api/auth/whoami` tells a client what its credential is and may do: see [Who am I](#who-am-i).

Scopes: `llm`, `images`, `3d`, `sound`, `video`, `avatar`, `voice`, `decisions`, `agents`, `projects`,
`monitor:read`, `keys:manage`, `admin`.

Create a key on the server machine (it is printed once):

```sh
apps/server/bin/moonpie-server create-key --name laptop --scopes llm,decisions
```

or through the API: see [Keys](#keys).

### Listener profiles

Each listener has a profile. A route exists only on the profiles it names; elsewhere it is a plain 404.

| Profile | Serves |
|---|---|
| `full` | Everything: web UI, admin API (`/api/*`), all `/v1/*` APIs, `/avatar/*` |
| `public-ui` | The web UI and every `full` route except the admin ones (settings, users, backups and restore, logs and audit, model files, tunnel, mail, `/metrics`, setup, and routes only `admin` or `downloads:publish` may call). The session cookie counts. See [SECURITY.md](SECURITY.md#listeners-and-profiles) |
| `public-api` | `/v1/*`, `/health` and `GET /api/auth/whoami`. No UI, no admin or monitor route, no `/metrics`, no other `/api/*` (except the agent routes when `agents.expose_public_api` is on) |
| `studio:images`, `studio:3d`, `studio:sound`, `studio:video` | The legacy routes of one old service at their old paths, and that studio's page with the routes it uses under `/api/studio/*`: see [Legacy compatibility](#legacy-compatibility) |

In the tables below the **Profiles** column uses `F` for `full`, `P` for `public-api`, `S` for the matching
`studio:*` listener.

A `Host` header can be mapped to a narrower profile with the `hosts` setting
([CONFIGURATION.md](CONFIGURATION.md#hosts)). Verified: with `"hosts": {"api.test": "public-api"}`,
`GET /api/keys` with `Host: api.test` answers 404 `no route GET /api/keys` while `GET /v1/models` works.

With `settings.network.host_check: "enforce"`, a request to a `full` or `public-ui` listener whose `Host` is not a
known name answers **421** `misdirected_request` before any route is matched ([SECURITY.md](SECURITY.md#listeners-and-profiles)).

### Moon-Pie headers

| Header | Direction | Meaning |
|---|---|---|
| `X-MoonPie-Request-Id` | response, every route | Id of the request (`req_` and 20 characters); quote it when reporting a problem. It is also the id in `GET /api/monitor/requests` |
| `request-id` | response, `/v1/messages*` paths | The same value under the name the Anthropic API uses. On every answer of those paths: success, stream, error, 404 |
| `X-MoonPie-Queue-Position` | response, generation routes | Position at admission. `0` means a slot was bound at once |
| `X-MoonPie-Priority` | request, generation routes | `interactive`, `standard` or `batch`. Can lower the class of this request; never raises it above the key's own class |
| `X-MoonPie-CSRF` | request, session only | The `csrf` value from login, on every non-GET request made with the cookie |
| `X-MoonPie-Setup-Token` | request, setup only | The one-time token: the contents of `secrets/setup-token` in the data directory |

While a **streaming** request waits in the queue the server sends SSE comment lines, one every
`settings.queue.heartbeat_s` seconds (default 10):

```
: queue 3
```

SSE clients ignore comment lines, so nothing has to change in a client; a client that wants a progress line can
read them.

Response headers of a verified call (`POST /v1/chat/completions`):

```
HTTP/1.1 200 OK
x-moonpie-request-id: req_kvzm12bxqqpvqwg12vjt
x-moonpie-queue-position: 0
X-Content-Type-Options: nosniff
X-Frame-Options: DENY
Referrer-Policy: no-referrer
Content-Security-Policy: default-src 'none'; frame-ancestors 'none'
Cache-Control: no-store
content-type: application/json; charset=utf-8
```

### Queueing and limits in one paragraph

Each model has one queue. Requests are ordered by class (`interactive` > `standard` > `batch`), then fairly across
keys. A request over its key's `max_concurrent` waits; it is not refused. `rpm`, `tpm`, `monthly_token_quota` and
`daily_job_quota` answer 429 with `Retry-After`. A full queue answers 503 `queue_full`; a request that waits
longer than `settings.queue.max_wait_s` for its class answers 503 `queue_timeout`. Closing the connection cancels
a queued or running request and frees the slot.

### Open streams

Event streams and WebSockets that a client may hold open for as long as it likes are counted. One API key or one
signed-in user may hold `settings.limits.streams_per_credential` of them at once (default 32), and one client
address `settings.limits.streams_per_ip` (default 64; an IPv6 client is counted by its /64), whatever the
credentials. 0 means unlimited. Both apply at once, without a restart.

One more is refused before the stream opens: **429** `rate_limited` with `Retry-After: 5`, in the error shape of
the route, with the message `too many streams are open with this credential (limit N); close one and try again` or
`too many streams are open from this address (limit N); close one and try again`. A WebSocket gets that as a plain
HTTP 429 answer instead of the 101 upgrade. The slot is given back when the stream closes, however it ends.

| Counted | Not counted |
|---|---|
| `GET /api/monitor/stream`, `GET /api/pool/events`, `GET /api/models/downloads/{id}/events`, `GET /api/sessions/{id}/events`, `GET /api/fleets/{id}/events`, `GET /v1/jobs/{id}/events` (also its copies on the studio listeners: `/v1/jobs/{id}/events` and `/api/studio/v1/jobs/{id}/events`), `WS /api/sessions/{id}/ws`, `WS /api/projects/{id}/workspace` | Streaming LLM requests (`stream: true` on the `/v1` generation routes) and avatar turn streams: the queue and the rate limits already bound them |

Status: taken from `apps/server/src/ratelimit/streams.ts` and the route registry; not run for this page.

### OpenAPI document

| Method | Path | What it does |
|---|---|---|
| GET | `/v1/openapi.json` | This API as an OpenAPI 3.1 document, for code generators and API tools. Any valid key or session. `?only=mine` leaves out what your credential may not call |

The document is built when you ask for it, from the routes the listener you asked actually serves (`full` or
`public-api`), so it is always complete. Each operation has its summary from the tables of this page, the request
and answer schemas the server checks against where there is one (the shared zod schemas, and for each installed
generator the `job_schema` of `GET /v1/capabilities`), the error shape of its dialect, and who may call it:
`security`, plus `x-moonpie-auth` with a `kind` (`public`, `session`, `setup`, `authenticated` or `scope`; a `scope`
operation also lists its `scopes` and the `roles` that have one of them). Streams carry `x-moonpie-stream`, model runs `x-moonpie-generation`. The web UI shows it as the **API
explorer** (`/api-explorer`, beside API docs): search, filter by method or section, read the fields, and run a route
with your session. Routes that change something ask you to confirm first. The old studio addresses keep their own
`/openapi.json` of the legacy routes.

```sh
curl -s $MOONPIE_URL/v1/openapi.json -H "Authorization: Bearer $MOONPIE_API_KEY" > moonpie-openapi.json
```

### MCP server

| Method | Path | What it does |
|---|---|---|
| POST | `/mcp` | The MCP server for coding agents (Streamable HTTP, stateless JSON-RPC): Moon-Pie's tools for the presented key. Any valid key or session; only straight to a `full` listener unless `settings.mcp.remote` is on. See [MCP.md](MCP.md) |
| GET | `/mcp` | 405: the server has no event stream |
| DELETE | `/mcp` | 405: the server keeps no sessions |

## Errors

The shape follows the dialect of the route.

| Dialect | Routes | Shape |
|---|---|---|
| OpenAI | `/v1/*` except the two below | `{"error": {"message", "type", "param", "code"}}` |
| Anthropic | `/v1/messages`, `/v1/messages/count_tokens` | `{"type": "error", "error": {"type", "message"}, "request_id": "req_..."}` |
| Moon-Pie | `/api/*`, the generator and job routes, `/metrics`, `/health` | `{"error": {"code", "message"}}` |
| Legacy | the legacy routes of a `studio:*` listener (its `/v1/*` paths and `/health`), and `/avatar/api/*` on `full` | `{"detail": "..."}` |

`code` (OpenAI and Moon-Pie shapes) is one of: `invalid_request`, `unauthorized`, `forbidden`, `scope_denied`,
`model_denied`, `ip_denied`, `csrf_failed`, `not_found`, `model_not_found`, `conflict`, `payload_too_large`,
`rate_limited`, `quota_exceeded`, `locked_out`, `queue_full`, `queue_timeout`, `model_unavailable`,
`model_loading`, `upstream_error`, `structured_output_failed`, `image_rejected`, `cancelled`, `not_implemented`, `setup_required`,
`password_change_required`, `totp_setup_required`, `incognito_disabled`, `incognito_unavailable`, `internal_error`. The list is `ERROR_CODES` in `packages/shared/src/errors.ts`.

The shape is the route's own for every error the route answers, the ones raised before the handler runs included
(401, 403, 413, 429). So a bad key on a legacy route is `401 {"detail": "Missing or invalid bearer token"}`, and on
`/avatar/api/*` `401 {"detail": "A valid API key with the avatar scope is required"}`. On a studio listener the
routes that are not legacy ones answer differently: `/api/studio/*`, `/docs` and `/openapi.json` use the Moon-Pie
shape, and a `/v1/...` path that is not registered there answers 404 in the OpenAI shape.

An Anthropic-shaped error carries the request id as a top-level `request_id` (the value of the `request-id` and
`X-MoonPie-Request-Id` headers). That holds for errors raised before the handler and for `error` events inside a
stream too. OpenAI- and Moon-Pie-shaped errors have no such field; use the header.

| Status | When | OpenAI `type` | Anthropic `type` |
|---|---|---|---|
| 400 | Invalid request | `invalid_request_error` | `invalid_request_error` |
| 401 | No credential, unknown, disabled or expired key, expired session | `authentication_error` | `authentication_error` |
| 403 | Missing scope, model not on the key's allow-list, address not on the key's `ip_allow`, CSRF failure, a session that must still change its handed-out password (`password_change_required`) | `permission_error` | `permission_error` |
| 404 | Unknown route, unknown model, an object the caller may not see | `not_found_error` | `not_found_error` |
| 409 | Conflict (for example an owner already exists, or a model download that is not at rest) | `invalid_request_error` | `invalid_request_error` |
| 413 | Body over the route's limit | `invalid_request_error` | `request_too_large` |
| 422 | A generator request with an invalid field (code `invalid_request`), as the old services answered. Also `image_rejected`: a picture that cannot be made into a 3D model (`POST /v1/images/{id}/to-3d`) | | |
| 429 | `rpm`, `tpm`, per-address rate, too many [open streams](#open-streams), a full generator queue, quota (`code` `rate_limited` or `quota_exceeded`), lockout. Carries `Retry-After` | `rate_limit_error` (`insufficient_quota` for a quota) | `rate_limit_error` |
| 502 | The model upstream failed (`upstream_error`), or a decision could not be parsed (`structured_output_failed`) | `server_error` | `api_error` |
| 503 | `queue_full`, `queue_timeout`, `model_unavailable`; `model_loading` (see below). Carries `Retry-After` | `server_error` | `overloaded_error` |
| 500 | Anything else (`internal_error`; no internals are leaked) | `server_error` | `api_error` |

**Cold models on synchronous routes.** A non-streaming LLM call or `POST /v1/audio/speech` whose model is still
loading after `settings.queue.loading_answer_s` (85 s) is answered before a proxy's timeout cuts it (Cloudflare:
524 after 100 s): `503`, `Retry-After: <s>`, and

```
{"error":{"code":"model_loading","message":"model loading, ~95 s: voice is being loaded; send the request again"},"loading":{"model":"voice","eta_s":95}}
```

(`loading` sits beside `error` in every shape; the estimate comes from the model's recent load times). The load goes
on; send the same request again after `Retry-After`. A repeated `/v1/audio/speech` request waits on the job the first
one started, so nothing is generated twice. A repeated LLM call (same key or user, model and body) takes over the
place in line the first one kept, instead of joining the back of the line; a place nobody comes back for within
2 minutes is dropped, so an abandoned client stops keeping the model loading. The web UI, the desktop app and the agents' media tools do this by
themselves (`packages/shared/src/model-loading.ts`). Streams are not affected: they stay open with `: queue N`
comments.

Verified examples:

```
$ curl -s $MOONPIE_URL/v1/chat/completions -H 'Content-Type: application/json' -d '{}'
{"error":{"message":"missing or wrong API key","type":"authentication_error","param":null,"code":"unauthorized"}}      # 401

$ curl -s $MOONPIE_URL/v1/chat/completions -H "Authorization: Bearer $MOONPIE_API_KEY" \
    -H 'Content-Type: application/json' -d '{"model":"nope","messages":[{"role":"user","content":"x"}]}'
{"error":{"message":"no model named \"nope\"; see GET /v1/models","type":"not_found_error","param":"model","code":"model_not_found"}}   # 404

$ curl -s $MOONPIE_URL/v1/messages -H 'x-api-key: bad' -H 'Content-Type: application/json' -d '{}'
{"type":"error","error":{"type":"authentication_error","message":"missing or wrong API key"},"request_id":"req_..."}      # 401

$ curl -s $MOONPIE_URL/api/keys -H "Authorization: Bearer $MOONPIE_API_KEY"       # a key without keys:manage
{"error":{"code":"scope_denied","message":"this API key does not have the keys:manage scope"}}     # 403

# second request within a minute on a key with rpm 1
HTTP/1.1 429 Too Many Requests
retry-after: 43
{"error":{"message":"this key is limited to 1 requests per minute","type":"rate_limit_error","param":null,"code":"rate_limited"}}
```

Once a stream has started the status is already 200, so an error arrives in the stream: `data: {"error": ...}`
followed by `data: [DONE]` on OpenAI routes, `event: error` on `/v1/messages` (with `request_id`), an `error`
event on `/v1/responses`.

Status: the examples above were recorded on an earlier build. The `request_id` in the `/v1/messages` example was
added by hand from `apps/server/src/http/errors.ts`; that call was not run again.

## LLM

Scope `llm`. Profiles `F`, `P`. Body limit `settings.limits.llm_body_bytes` (64 MiB by default).

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/models` | The enabled models with aliases, context length and capabilities |
| GET | `/v1/models/{id}` | One model; an alias resolves |
| POST | `/v1/chat/completions` | OpenAI chat. Streaming (SSE), tools, vision when the model has an `mmproj` |
| POST | `/v1/completions` | OpenAI text completion |
| POST | `/v1/embeddings` | Only for a model with `embeddings: true`; otherwise 400 |
| POST | `/v1/responses` | OpenAI Responses |
| POST | `/v1/messages` | Anthropic Messages. Ids, `ping` events and the `request-id` header: see [Messages](#messages-anthropic) |
| POST | `/v1/messages/count_tokens` | Anthropic token count; takes no slot when a replica is up |
| GET | `/v1/active-model` | No auth. Legacy shape. `F`, `P` |
| GET | `/health` | No auth. Legacy shape. `F`, `P` (a `studio:*` listener answers its own service's `/health` instead) |
| GET | `/api/health` | No auth. Same body. `F` only |

The `model` field: an id, an alias, `default`, or left out (the default model). A name that is not in the
registry gets 404 `model_not_found`, or the default model when `settings.llm.unknown_model` is `default`. The
response always carries the public id, whatever name the request used.

What the server changes in a request or response (everything else passes through to `llama-server` byte for
byte):

- `reasoning_effort` (and `reasoning.effort`) values `off`, `minimal`, `disabled`, `false` become `none`.
- Media URLs (`image_url`, `input_audio`, `input_video`, `audio_url`, `video_url`, an Anthropic `source` of type
  `url`) on a managed model: `data:` URIs and base64 pass; an `http`/`https` URL is fetched by Moon-Pie (public
  addresses only, 10 MiB per file, 8 files and 32 MiB per request) and sent as data, or refused when
  `settings.llm.remote_media` is `refuse`; any other scheme, and a private or loopback address, is 400
  `invalid_request` with `param` naming the field. [SECURITY.md](SECURITY.md#ssrf-guards).
- Anthropic `thinking: {"type": "disabled"}` becomes `chat_template_kwargs.enable_thinking = false`.
- Streaming requests always ask the upstream for usage so tokens can be recorded. If the client did not ask for
  `stream_options.include_usage`, the usage chunk is removed again.
- `/v1/messages` answers are corrected to the documented Anthropic shape where llama-server differs (ids, `usage`,
  `signature`) and get `ping` events: see [Messages](#messages-anthropic).

### Models

```
$ curl -s $MOONPIE_URL/v1/models -H "Authorization: Bearer $MOONPIE_API_KEY"
{"object":"list","data":[{"id":"small","object":"model","created":0,"owned_by":"moonpie","aliases":["small-latest"],
 "label":"small","context_length":32768,"capabilities":{"chat":true,"embeddings":false,"vision":false}}]}

$ curl -s $MOONPIE_URL/v1/active-model
{"name":"small","label":"small","backend":"external","since":1795445040.06,"healthy":true}

$ curl -s $MOONPIE_URL/health
{"status":"ok","service":"moonpie","model":"small","loaded":true,"max_context":32768,"images":false,"api_key":true}
```

### Chat completions

```
$ curl -s $MOONPIE_URL/v1/chat/completions \
    -H "Authorization: Bearer $MOONPIE_API_KEY" -H 'Content-Type: application/json' \
    -d '{"model":"small","reasoning_effort":"none","messages":[{"role":"user","content":"Say hello in three words."}],"max_tokens":32}'
{"choices":[{"finish_reason":"stop","index":0,"message":{"role":"assistant","content":"Hello, how are you?"}}],
 "created":1795445070,"model":"small","object":"chat.completion",
 "usage":{"completion_tokens":7,"prompt_tokens":18,"total_tokens":25,"prompt_tokens_details":{"cached_tokens":12}},
 "id":"chatcmpl-HJ2LqIxOLNmhMkO4wiyyO6TOEoJaiEDw","timings":{...}}
```

`timings` is llama-server's own block (tokens per second and so on); it is passed through. A thinking model
returns its reasoning in `message.reasoning_content`.

A request with no `max_tokens` (nor `max_completion_tokens`) gets `settings.llm.default_max_tokens`, 98,304 by
default, whatever engine runs the model ([CHAT-LONG.md](CHAT-LONG.md)).

Streaming:

```
$ curl -sN $MOONPIE_URL/v1/chat/completions \
    -H "Authorization: Bearer $MOONPIE_API_KEY" -H 'Content-Type: application/json' \
    -d '{"model":"default","stream":true,"messages":[{"role":"user","content":"Count to 3."}],"max_tokens":16}'
data: {"choices":[{"finish_reason":null,"index":0,"delta":{"role":"assistant","content":null}}],"created":1795445055,"id":"chatcmpl-...","model":"small","object":"chat.completion.chunk"}

data: {"choices":[{"finish_reason":null,"index":0,"delta":{"reasoning_content":"Thinking"}}],...}
...
data: [DONE]
```

Lower the priority of one request:

```sh
curl -s $MOONPIE_URL/v1/chat/completions -H "Authorization: Bearer $MOONPIE_API_KEY" \
  -H 'Content-Type: application/json' -H 'X-MoonPie-Priority: batch' \
  -d '{"model":"small","messages":[{"role":"user","content":"x"}],"max_tokens":1}'
```

### Completions and Responses

```
$ curl -s $MOONPIE_URL/v1/completions -H "Authorization: Bearer $MOONPIE_API_KEY" -H 'Content-Type: application/json' \
    -d '{"model":"small","prompt":"The capital of France is","max_tokens":4}'
{"choices":[{"text":" Paris, the capital","index":0,"logprobs":null,"finish_reason":"length"}],"model":"small","object":"text_completion","usage":{...}}

$ curl -s $MOONPIE_URL/v1/responses -H "Authorization: Bearer $MOONPIE_API_KEY" -H 'Content-Type: application/json' \
    -d '{"model":"small","input":"Say hi.","max_output_tokens":32,"reasoning":{"effort":"none"}}'
{"id":"resp_6bWGHwEhPVaHnPxCDq4EWjucaqjvkCAS","model":"small","object":"response","status":"completed",
 "output":[{"type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"Hi there! How can I help you today?", ...}]}],
 "usage":{"input_tokens":15,"output_tokens":11,"total_tokens":26,"input_tokens_details":{"cached_tokens":9}}}
```

### Messages (Anthropic)

```
$ curl -s $MOONPIE_URL/v1/messages \
    -H "x-api-key: $MOONPIE_API_KEY" -H 'anthropic-version: 2023-06-01' -H 'Content-Type: application/json' \
    -d '{"model":"small","max_tokens":32,"messages":[{"role":"user","content":"Say hi."}]}'
{"id":"msg_...","type":"message","role":"assistant",
 "content":[{"type":"thinking","thinking":"Thinking Process: ...","signature":""}],
 "model":"small","stop_reason":"max_tokens","stop_sequence":null,
 "usage":{"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"input_tokens":13,"output_tokens":32}}

$ curl -s $MOONPIE_URL/v1/messages/count_tokens -H "x-api-key: $MOONPIE_API_KEY" -H 'Content-Type: application/json' \
    -d '{"model":"small","messages":[{"role":"user","content":"Say hi."}]}'
{"input_tokens":13}
```

Status: this example was recorded on an earlier build, which passed llama-server's `chatcmpl-...` id through and had
no `cache_creation_input_tokens`. The two fields are shown here as the server writes them now
(`apps/server/src/llm/dialects.ts`); the call was not run again.

The body is llama-server's Anthropic-compatible output with the `model` field rewritten and three corrections, made
in the complete answer and in the stream (`message_start` and `content_block_start` are rewritten; every other
event passes untouched):

| Field | Value |
|---|---|
| Message `id` | `msg_...`, never llama-server's `chatcmpl-...` |
| Tool-use ids | `toolu_...` |
| `usage` | Always has `cache_creation_input_tokens` (0) beside `cache_read_input_tokens` |
| A thinking block | Always has a `signature` (empty) |

The request id is a different thing: `req_` and 20 characters, in the `request-id` and `X-MoonPie-Request-Id`
response headers of every answer on a `/v1/messages*` path, and as `request_id` in error bodies. Browsers may read
`request-id` across origins (it is in the CORS exposed headers).

A stream carries `ping` events as the Anthropic API sends them:

```
event: ping
data: {"type": "ping"}
```

One comes right after `message_start`, then one every `settings.llm.messages_ping_s` seconds (default 10; 0 = no
pings at all) for as long as the stream is open. That includes the wait in the queue, where the pings sit between
the `: queue N` comment lines, before `message_start`. The Anthropic SDKs drop pings by themselves. Other dialects
get none.

A full queue answers 503 `overloaded_error`, not Anthropic's 529.

## SDK examples

The official SDKs work unchanged: set the base URL and the key.

Status: the four SDK snippets below were not run here (the SDK packages are not installed on the test machine).
The HTTP calls they make are the ones verified with curl above.

OpenAI SDK, Python:

```python
import os
from openai import OpenAI

client = OpenAI(base_url=os.environ["MOONPIE_URL"] + "/v1", api_key=os.environ["MOONPIE_API_KEY"])

reply = client.chat.completions.create(
    model="default",
    messages=[{"role": "user", "content": "Say hello in three words."}],
)
print(reply.choices[0].message.content)

# Streaming, with the Moon-Pie headers
with client.chat.completions.with_streaming_response.create(
    model="default",
    messages=[{"role": "user", "content": "Count to 3."}],
    stream=True,
    extra_headers={"X-MoonPie-Priority": "batch"},
) as response:
    print(response.headers.get("x-moonpie-request-id"), response.headers.get("x-moonpie-queue-position"))
    for line in response.iter_lines():
        if line.startswith(": queue "):          # waiting; the number is the position
            print("queued at", line[8:])
        elif line.startswith("data: ") and line != "data: [DONE]":
            print(line[6:])
```

The plain `stream=True` iterator (`for chunk in client.chat.completions.create(..., stream=True)`) also works; it
skips the `: queue N` comment lines silently.

OpenAI SDK, Node:

```js
import OpenAI from 'openai';

const client = new OpenAI({ baseURL: `${process.env.MOONPIE_URL}/v1`, apiKey: process.env.MOONPIE_API_KEY });

const stream = await client.chat.completions.create({
  model: 'default',
  messages: [{ role: 'user', content: 'Count to 3.' }],
  stream: true,
});
for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta?.content ?? '');
```

Anthropic SDK, Python (the SDK appends `/v1/messages` itself, so the base URL has no `/v1`):

```python
import os
import anthropic

client = anthropic.Anthropic(base_url=os.environ["MOONPIE_URL"], api_key=os.environ["MOONPIE_API_KEY"])

message = client.messages.create(
    model="default",
    max_tokens=256,
    messages=[{"role": "user", "content": "Say hi."}],
)
print(message.content)

with client.messages.stream(model="default", max_tokens=256,
                            messages=[{"role": "user", "content": "Count to 3."}]) as stream:
    for text in stream.text_stream:
        print(text, end="")
```

Anthropic SDK, Node:

```js
import Anthropic from '@anthropic-ai/sdk';

const client = new Anthropic({ baseURL: process.env.MOONPIE_URL, apiKey: process.env.MOONPIE_API_KEY });
const message = await client.messages.create({
  model: 'default',
  max_tokens: 256,
  messages: [{ role: 'user', content: 'Say hi.' }],
});
console.log(message.content);
```

The Anthropic SDK sends the key in `x-api-key`; the server accepts that and `Authorization: Bearer` alike.

## Decisions

Scope `decisions`. Profiles `F`, `P`. OpenAI error shape. `/v1/systemone` is the same route under its old name.

| Method | Path |
|---|---|
| POST | `/v1/decide` |
| POST | `/v1/systemone` |

Request: `state` (text) and `questions`, a map of name to `{type, instructions, criteria}`:

| `type` | `criteria` | Answer |
|---|---|---|
| `choice` | map of option to description (or `null`) | `{type, choice, probabilities, confidence}` |
| `score` | ordered list of level descriptions, low to high | `{type, score, legend, probabilities, confidence}` |
| `noul` | optional `{"true": "...", "false": "..."}` | `{type, noul}` (a probability) |

`model` is optional. Budgets: 32,000 tokens for the state plus the longest question, 64,000 for everything; over
either is a 400 whose message starts with `max_tokens_exceeded:`.

```
$ curl -s $MOONPIE_URL/v1/decide -H "Authorization: Bearer $MOONPIE_API_KEY" -H 'Content-Type: application/json' -d '{
    "state": "The door is locked. The player holds the key.",
    "questions": {
      "action": {"type": "choice", "instructions": "What should the player do next?",
                 "criteria": {"unlock": "use the key on the door", "wait": "do nothing"}},
      "urgent": {"type": "noul", "instructions": "Is this urgent?"}
    }}'
{"model":"small","answers":{"action":{"type":"choice","choice":"unlock","probabilities":{"unlock":1,"wait":0},"confidence":1},
 "urgent":{"type":"noul","noul":0}},"usage":{"input_tokens":230,"output_tokens":93}}
```

## Decisions (OpenJev)

Scope `decisions`. Profiles `F`, `P`. A proxy to **OpenJev**, a separate Jev-compatible service on this machine
(`settings.decisions.url`, default `http://127.0.0.1:8090`) whose small encoder (Laya 1.0, a 421M ModernBERT)
answers typed questions about a text in about a tenth of a second. Request and answer are TypeSafe's Jev
`systemone` contract, unchanged; the questions work as in [Decisions](#decisions) above, but the encoder answers,
not the LLM. Not the same route as `/v1/decide` and `/v1/systemone`, which stay on the default LLM.

| Method | Path | |
|---|---|---|
| POST | `/v1/decisions` | One decision. OpenAI error shape |
| GET | `/v1/decisions/status` | OpenJev's health (`ok`, `degraded`, `down`), its models, the limits, the line in front of it. `?fresh=1` asks again instead of the 10 s cached answer |
| POST | `/v1/decisions/v1/systemone` | The same, for `typesafe-sdk`: Jev's error shape (`{"detail": {"error_type", "message"}}`), OpenJev's answers relayed as they are |
| GET | `/v1/decisions/v1/models` | `{"models": [...]}` for the SDK's `models.list()` |

Request: `state` (text, or any JSON) and `questions`, a map of name to `{type, instructions, criteria}`, as in
the table above; `model` is optional (default `jev-latest`). Other fields are passed on for OpenJev to accept or
refuse. Answers: `noul` is P(yes) and has no `confidence`; `choice` and `score` carry `probabilities` and
`confidence` = 1 - H(p)/ln K (1 certain, 0 uniform). A score's `legend` is an object keyed by level index.

Limits, checked before OpenJev sees the request (400 `invalid_request` naming the field): at most
`settings.decisions.max_questions` (32) questions, 255 options per choice, 10 levels per score, a body of
`settings.decisions.max_body_bytes` (256 KiB; 413 above). The encoder reads only the first ~1,024 tokens of the
state and cuts the rest silently. Moon-Pie sends at most `max_concurrent` (4) decisions to OpenJev at once and lets
`max_waiting` (64) wait; past that 503 `queue_full` with `Retry-After: 1`. Each decision is one row in the request
log (kind `decisions`, model `openjev/<model>`, the input tokens OpenJev counted) under the caller's key.

Errors: OpenJev down, 503 `model_unavailable` ("OpenJev is not reachable at http://127.0.0.1:8090 (ECONNREFUSED).
Is the service running? ..."); slower than `settings.decisions.timeout_s` (30), 504; OpenJev refusing the
request (an empty choice, say), 400 with its reason; `settings.decisions.enabled` false, 503. Headers on a
success: `X-MoonPie-Decisions-Ms` (OpenJev's time as Moon-Pie measured it), OpenJev's `X-Jev-Source`,
`X-Jev-Min-Confidence` and `Server-Timing` when it sends them. The caller's credential is never forwarded.

`GET /v1/capabilities` lists it as kind `decisions` (scope `decisions`, state `ready` or `failed` from the cached
status), and agent sessions whose owner holds the scope get a `decide` tool.

```
$ curl -s $MOONPIE_URL/v1/decisions -H "Authorization: Bearer $MOONPIE_API_KEY" -H 'Content-Type: application/json' -d '{
    "state": "Subject: charged TWICE for March?! ... If this is not refunded by Friday I am cancelling.",
    "questions": {
      "is_billing": {"type": "noul", "instructions": "Is this message about a payment, charge or invoice?"},
      "team": {"type": "choice", "instructions": "Which support team should handle this ticket?",
               "criteria": {"billing": "payments, charges, refunds, invoices", "technical": "bugs, errors, outages",
                            "account": "login, password, profile", "sales": "pricing, upgrades"}},
      "upset": {"type": "score", "instructions": "How upset is the customer?",
                "criteria": ["calm", "mildly annoyed", "angry", "furious, threatening to leave"]}
    }}'
{"model":"laya-1.0","answers":{
  "is_billing":{"type":"noul","noul":0.7979},
  "team":{"type":"choice","choice":"billing","probabilities":{"billing":0.85,"technical":0.05,"account":0.05,"sales":0.05},"confidence":0.58},
  "upset":{"type":"score","score":2.52,"legend":{"0":"calm","1":"mildly annoyed","2":"angry","3":"furious, threatening to leave"},
           "probabilities":{"0":0.01,"1":0.04,"2":0.39,"3":0.57},"confidence":0.39}},
 "usage":{"input_tokens":420,"output_tokens":0}}
```

(Run against the live OpenJev on 2026-11-24 with the full ticket of the Studio's triage example; numbers rounded.
Round trip through Moon-Pie about 90 to 150 ms.)

TypeSafe's Python SDK works unchanged with a Moon-Pie key:

```python
from typesafe_sdk import TypeSafeClient
client = TypeSafeClient(base_url=f"{MOONPIE_URL}/v1/decisions", api_key=MOONPIE_API_KEY)
r = client.system_one(state="...", questions={"is_billing": {"type": "noul", "instructions": "Is this about a charge?"}})
r.nouls["is_billing"].noul
```

(Checked with `typesafe-sdk` 0.7.5: `system_one`, `models.list()`, and a wrong key raising
`TypeSafeAuthenticationError`.) The Studio's Decisions tab is a playground for all of this:
[DECISIONS-STUDIO.md](DECISIONS-STUDIO.md).

## Incognito

`X-MoonPie-Incognito: <inc_ session id | 1>` on any request makes it incognito: the request record keeps only
accounting, generator jobs are kept in memory with their media apart (not in the library) and deleted when the
session ends. `GET /v1/incognito` reports the setting; `POST /v1/incognito/end` deletes a session's media. Batches,
schedules and saved voices answer 409 `incognito_unavailable`. Details and limits: [INCOGNITO.md](INCOGNITO.md).

## Batches

Scope `llm`. Profiles `F`, `P`. Many chat requests in one submission, run at the `batch` class into free slots.

| Method | Path | Notes |
|---|---|---|
| POST | `/v1/batches` | `{"requests": [{"custom_id", "body"}], "concurrency"?, "metadata"?}`. Each `body` is a chat-completions body; `stream` is not allowed. At most `settings.batches.max_items` |
| GET | `/v1/batches` | The caller's batches |
| GET | `/v1/batches/{id}` | Status and counts |
| GET | `/v1/batches/{id}/results` | One entry per request |
| POST | `/v1/batches/{id}/cancel` | Pending items are cancelled |

```
$ curl -s $MOONPIE_URL/v1/batches -H "Authorization: Bearer $MOONPIE_API_KEY" -H 'Content-Type: application/json' \
    -d '{"requests":[{"custom_id":"a","body":{"model":"small","messages":[{"role":"user","content":"1+1?"}],"max_tokens":8}}]}'
{"id":"batch_ti7q62z20112e3qj95p0","object":"batch","status":"running","endpoint":"/v1/chat/completions",
 "created_at":1795445071.55,"started_at":1795445071.551,"finished_at":null,"concurrency":4,
 "request_counts":{"total":1,"completed":0,"failed":0,"cancelled":0,"pending":1},"metadata":{}}

$ curl -s $MOONPIE_URL/v1/batches/batch_ti7q62z20112e3qj95p0/results -H "Authorization: Bearer $MOONPIE_API_KEY"
{"object":"list","data":[{"index":0,"custom_id":"a","status":"completed",
 "response":{"status_code":200,"body":{"choices":[...],"model":"small","usage":{...}}},"error":null}]}
```

Unfinished batches are resumed after a restart. Results are kept `settings.batches.result_retention_days` days.

## Web tools

Scope `agents`. Profiles `F`, `P`. Off unless `settings.web_tools.enabled` is true: otherwise 403
`web tools are turned off on this server (settings.web_tools.enabled)` (verified).

| Method | Path | Body | Answer |
|---|---|---|---|
| POST | `/v1/tools/web-search` | `{"query", "max_results"?: 1..25 (8)}` | `{"query", "provider", "results": [{"title", "url", "snippet"}]}` |
| POST | `/v1/tools/web-fetch` | `{"url", "format"?: "text" \| "raw"}` | The page as text (HTML is converted) or raw |

Fetches refuse private, loopback and link-local addresses: see [SECURITY.md](SECURITY.md#ssrf-guards).

Status: not run here with the tools enabled (that would send requests to the internet from the test server).

## Generators

Unified routes on `F` and `P`. Errors use the Moon-Pie shape. Each create call needs the scope of its kind. The
shared job routes need at least one generator scope (`images`, `3d`, `sound`, `video`, `avatar`, `voice`; without
any: 403 `scope_denied`) and show a key only its own jobs of the kinds its scopes cover.

Status: no generator example on this page was run. The test server has no GPU workers; a create call there
answers `503 {"error":{"code":"model_unavailable","message":"image is not available on this server"}}`, which was
verified, as were `GET /v1/jobs` (`{"total":0,"jobs":[]}`), `GET /v1/engines` and `GET /v1/avatars/state`. Request
fields below are read from `apps/server/src/generators/kinds.ts`; the limits come from each worker's
`manifest.json`.

### Capabilities

`GET /v1/capabilities` (`F`, `P`; any generator scope, else 403 `scope_denied`): which generators this server has
**installed** (registered in the pool) and what this credential may do with them. The harness media tools, the
desktop app's chip row and Studio, and the web chat build their tools and forms from it, so they offer only what is
installed and allowed. Kinds the credential may not use are listed with `allowed: false`. Contract:
`CapabilitiesResponse` in `packages/shared/src/media.ts`.

```jsonc
{
  "object": "capabilities",
  "scopes": ["images", "3d", "sound"],          // the credential's scopes
  "version": "0.1.0",
  "generators": [                               // order: image, cutout, upscale, 3d, sound, music, video, voice, avatar
    {
      "kind": "image", "title": "FLUX.2 Klein 4B", "scope": "images", "allowed": true, "model": "image",
      "state": "cold",                          // ready | loading | cold (installed, not loaded) | failed
      "wait_s": 40,                             // rough seconds before a job can start (0 when ready)
      "detail": "loads on first use, ~40 s", "gpus": 1, "run_s": 8, "licence": "Apache-2.0",
      "job_schema": { "type": "object", "required": ["prompt"], "properties": { "width": { "minimum": 256, "maximum": 1536, "default": 1024 } } },
      "defaults": { "width": 1024, "height": 1024, "steps": 4, "seed": 42, "variations": 1 },
      "limits": { "width": [256, 1536], "multiple_of": 16, "steps": [1, 12], "variations": [1, 4], "max_references": 4 }
    },
    { "kind": "3d", "engines": [{ "id": "trellis2", "label": "TRELLIS.2 (4B)", "model": "3d", "state": "cold", "wait_s": 90 }],
      "presets": { "fast": { "resolution": "512" }, "standard": { "resolution": "1024_cascade" }, "high": { "resolution": "1536_cascade" } },
      "limits": { "export_formats": ["glb", "gltf", "obj", "fbx", "stl", "ply", "usdz", "blend"] }, "...": "..." },
    { "kind": "sound", "engines": [{ "id": "moss", "...": "..." }, { "id": "sa3", "...": "..." }], "...": "..." },
    { "kind": "music", "scope": "sound", "model": "music-ace", "defaults": { "engine": "ace", "variations": 1 },
      "limits": { "seconds": [10, 600], "formats": ["wav", "flac", "mp3", "ogg"] },
      "engines": [
        { "id": "ace", "label": "ACE-Step 1.5 XL", "licence": "MIT", "commercial_use": true, "license_note": "MIT licence. Songs you make may be used commercially.", "limits": { "max_seconds": 600, "lyrics_required": false }, "...": "..." },
        { "id": "levo", "label": "LeVo 2", "commercial_use": false, "license_note": "Personal, research and education use only. ...", "limits": { "max_seconds": 270, "lyrics_required": true }, "...": "..." }
      ], "...": "..." },
    { "kind": "video", "gpus": 2, "state": "cold", "wait_s": 240, "detail": "loads on first use on 2 GPUs, ~4 min", "...": "..." },
    { "kind": "voice", "voices": ["af_heart", "..."], "...": "..." }
  ]
}
```

`sound` lists only the installed engines (`moss`, `sa3`), and `music` only the installed song engines (`ace`, `levo`,
with what each licence allows; ACE-Step is the default where installed). `music` offers formats other than WAV only
when the `sound` worker (which converts audio) is installed; `export_formats` is empty without the `3d-post` worker.
The wait and run times are estimates (per model, overridable with `load_estimate_s` / `run_estimate_s` in its
manifest). Verified by `apps/server/test/generators/media-tools.test.ts` and `capabilities-install.test.ts` against
the fake workers.

### Create

Every create call answers `202` with the job, plus `ids` and `jobs` when `variations` made several. Each variation is
its own job. With `generators.batch_variations` set for the image model (off by default), the variations of one
text-to-image request are made in one worker pass: the jobs keep their own ids, seeds and files, all finish
together, and each one's `metadata.batch` names the job that ran the pass (`{leader, size}`; the leader's also has
`joined`).

| Kind | Method and path | Scope | Main request fields |
|---|---|---|---|
| Image (FLUX.2 Klein 4B) | POST `/v1/images/generations` | `images` | `prompt`, `width`, `height` (multiples of 16), `seed`, `steps`, `variations`, `reference_images_base64`, `reference_image_ids`, `loras` (up to 3 `{id, scale?, step?}` [image LoRAs](TRAINING.md#image-loras), `GET /v1/images/loras`), `name` |
| Background removal | POST `/v1/images/cutout` | `images` | An image (base64, data URL or multipart file) |
| Upscale (Real-ESRGAN, optional) | POST `/v1/images/upscale` | `images` | `image_id` (a finished image or cutout, up to 4096 px) or `image` (an uploaded picture as base64 or a data URL, up to 64 MiB and 4096 px; the result has no parent), `scale` (more than 1, at most 8, default 4: 2 = 1024 to 2048, 8 = 1024 to 8192), `name` (default "<source name> (<scale>x)"). A new library image with `parent_id` the source and `params` `{scale, width, height, source_id, prompt}`; the long side is capped at 8192 px (a bigger ask is shrunk to fit). 503 when the `image-upscale` worker is not installed. See [Upscaling](UPSCALE.md) |
| 3D (TRELLIS.2, Pixal3D) | POST `/v1/assets` | `3d` | `image_base64` or `images_base64`, `engine` (`trellis2`, `pixal3d`), `mode` (`stochastic`, `multidiffusion`), `resolution` (`512`, `1024`, `1024_cascade`, `1536_cascade`), `seed`, `variations`, `params`, `name` |
| Sound (MOSS, Stable Audio 3) | POST `/v1/sounds` | `sound` | `prompt` (2 to 600 characters), `engine` (`moss`, `sa3`), `seconds` (0.5 to the engine's maximum: 30 for MOSS, 47 for Stable Audio 3), `steps`, `cfg_scale`, `seed`, `negative_prompt`, `variations`, `normalize`, `window_seconds` (MOSS only, 2 to 30, at least `seconds`: a shorter denoise window is faster; null = 30), `name` |
| Music (ACE-Step 1.5 XL, LeVo 2) | POST `/v1/music` | `sound` | `engine` (`ace`: MIT, commercial use allowed, up to 600 s; `levo`: personal, research and education use only, up to 270 s), `prompt` (style, up to 1000) and/or `lyrics` (up to 8000, section tags like `[Verse]`), `instrumental`, `vocal` (`auto`, `female`, `male`), singer controls `voice_range` (`auto`, `soprano`, `alto`, `tenor`, `baritone`, `bass`), `voice_tone` (up to 3 of `warm`, `bright`, `breathy`, `raspy`, `smooth`, `powerful`, `airy`, `husky`, `deep`, `gritty`), `delivery` (`auto`, `belting`, `soft`, `crooning`, `rap`, `falsetto`, `operatic`, `spoken word`) and `harmony` (`auto`, `solo`, `harmonies`, `choir`), which reach both engines as style words (the style text plus them stays within 1000 characters), `seconds` (10 to the engine's maximum, null = from the lyrics), `bpm` (40 to 220), `key`, `time_signature`, `quality` (`fast`, `high`), `style_strength`, `weirdness` (0 to 1), `negative_prompt`, `reference_audio` (base64) or `reference_job_id`, `stems`, `normalize`, `seed`, `variations` (default 2), `name`. `singer_voice` (a cloned voice of your voice library, with `voice_similarity` 0 to 1, `voice_pitch` `auto` or -12 to 12, `voice_quality`, `voice_key_match` for a [voice profile](#voice-profiles) with a range): when each take is done the server sings it again in that voice, as a second job derived from the take. Every job's `params` carry `license` and `commercial_use`. A song is a sound master: `/audio`, `/peaks` and `/clip` work on it; stems and timed lyrics are under `/files/`. See [Music](#music) |
| Sing a song in a library voice (Seed-VC) | POST `/v1/music/voice` | `sound` | `job_id` (a finished song of yours), `voice` (a cloned voice of your voice library), `similarity` (0 to 1, default 0.7), `pitch` (`auto`: whole octaves only, stays in key, or into a voice profile's range; or -12 to 12 semitones), `key_match` (voice profiles: `auto`, `octave`, `song`, `off`), `quality` (`fast`, `high`). The vocals are separated (or the song's own stems used), sung again in the voice and mixed back: a new song job derived from the first, with the first song's licence. Or, instead of `job_id`, upload the song as `song` (multipart file part, base64 or data URL; WAV, FLAC, MP3 or OGG, 3 s to 600 s, at most 90 MiB) with optional `filename`, `name` and `commercial_use`: see [Music](#music). Only use voices you have the right to use |
| Edit a song (ACE-Step 1.5 XL) | POST `/v1/music/edit` | `sound` | `job_id` (a finished song of yours), `mode`: `repaint` (make one part again: `start`, `end` in seconds, `end` null = the end of the song, at least 1 s), `cover` (the same structure in a new style or with new words) or `extend` (`extend_seconds` 5 to 240, default 30; `extend_side` `end` or `start`; the result stays at most 600 s). Optional: `prompt`, `lyrics` (the whole song's lyrics), `instrumental`, `vocal`, `bpm`, `key`, `time_signature` (all default to the song's own), `strength` (0 to 1, default 0.5: how far the result may move from the song), `quality` (`fast`, `high`), `style_strength`, `seed`, `variations` (1 to 4, default 1), `name` (default "<song> (repainted / cover / extended)"), `normalize`. Each take is a new song with `parent_id` the source and `params.edit` the mode; it keeps the source's licence (an edit of a LeVo song stays personal use only). Not available: stem extraction, adding single instruments (ACE's extract / lego / complete need the ACE-Step xl-base model, not installed) |
| Video (Wan 2.2 VACE-Fun) | POST `/v1/videos` | `video` | `prompt` (2 to 2000), `image`, `keyframes`, `references`, `aspect` (`auto`, `16:9`, `9:16`, `1:1`, `4:3`, `3:4`), `resolution` (`480p`, `720p`), `seconds` (1 to 5), `quality` (`fast`, `quality`), `seed`, `variations`, `negative_prompt`, `name` |
| Recast: a video with another character ([RECAST.md](RECAST.md)) | POST `/v1/videos/recast` | `video` | JSON or multipart. `video` (the source, up to 300 MB), `references` (1 to 4 pictures of the new character) and / or `avatar_profile`, `consent` (must be `true`), `prompt`, `negative_prompt`, `background` (`keep`, `new`), `resolution`, `quality` (`fast`, `quality`), `seed`, `mask_grow`, `audio` (`keep`, `none`), `voice` (a cloned voice of your library: the dialogue is spoken in it at the same timing), `voice_similarity`, `voice_pitch`, `name`. One `video` job whose `recast` field is its progress; the result is marked as AI-made. `GET /v1/videos/recast` says what is possible (limits, engine, whether the voice can be changed) |
| Render: a Blender scene with Cycles ([RENDER.md](RENDER.md)) | POST `/v1/renders` | `render` | JSON. `script` (Blender Python that builds the scene) and / or `blend` (a `.blend`, base64), `mode` (`still`, `animation`), `format` (still `png`, `jpg`, `exr`; animation `mp4`, `png`, `exr`), `frame`, `frame_start`, `frame_end`, `frame_step`, `width`, `height`, `samples`, `fps`, `gpus` (1 to the server's `max_gpus`), `preview`, `transparent`, `denoise`, `seed`, `name`. One `render` job (`rnd_…`): a still is cut into strips, an animation into runs of frames, rendered on up to `gpus` GPUs at once (never GPU 0 unless the owner allows it) and joined: `image.<format>` or `video.mp4` and `frames.zip`, `poster.jpg`, `scene.json`. The scene runs in a sandbox with no network. `GET /v1/renders` says what is possible |
| Voice | POST `/v1/audio/speech` | `voice` | OpenAI speech: `input`, `voice`, `response_format` (`mp3`, `opus`, `aac`, `flac`, `wav`, `pcm`). Answers with the audio, not a job; with `stream_format: "sse"` the audio comes as server-sent events while it is made ([below](#voice-studio)). Closing the connection cancels the work. OpenAI error shape. `GET /v1/audio/voices` lists the voices. Moon-Pie extras (engine, emotion, cloned and blended voices, output): [Voice studio](#voice-studio) |
| Speech to text | POST `/v1/audio/transcriptions` | `voice` | OpenAI transcription: multipart `file` (any audio ffmpeg reads, up to 25 MiB), `model` (accepted and ignored), `language` (Whisper code such as `en`; left out = detected), `response_format` (`json`, `text`, `verbose_json`). Answers with the text, not a job; nothing is kept. See [Speech to text](#speech-to-text) |
| Translate a clip or song | POST `/v1/jobs/{id}/translate` | `voice` or `sound` | `language` (from `GET /v1/jobs/{id}/translate`), optional `engine`, `mode` (`cover`, `fresh`), `text` (a reviewed translation), `strength`, `name`. A new job with `parent_id` the original: the text is translated by the pool's language model (transcribed first when there is none), then spoken in the same voice or sung with the same settings ([below](#translate), [TRANSLATE.md](TRANSLATE.md)) |
| Training (Unsloth, `workers/train`) | POST `/v1/training/runs` | `training` | A `TrainingRunRequest`: `name`, `method` (`sft`, `cpt`, `dpo`, `orpo`, `simpo`, `kto`, `grpo`, `distill`, `pretrain`), `base` (`hub` repo, an earlier `run`, or `scratch`), `adapter` (`qlora`, `lora`, `full`), `datasets` (ids of training datasets), `hyper`, `options`, `gpus` (`auto` or one index), `export`. Answers 201 with a `TrainingRun` (a job of kind `train`, id `tr_…`, holding one GPU while it trains). Datasets (upload, Hub import, synthesis by a teacher model, mix), metrics (JSON or server-sent events), logs, resume, samples, export to GGUF and the LLM library: [TRAINING.md](TRAINING.md#api-reference) |
| Dataset Library (Training studio) | GET `/v1/training/hub/curated`, `/v1/training/hub/datasets`; POST `/v1/training/datasets/download`, `/v1/training/datasets/new`, `/v1/training/datasets/{id}/images` | `training` | A browser of Hugging Face datasets (curated Unsloth, preference, reasoning, vision and image-generation collections first), downloads into the library at most `generators.training.download_connections` (2) at a time and `download_max_mb_s` (5 MB/s) in all, resumable; versions, splits, dedupe, filters and exports (JSON lines, Parquet, ShareGPT, ChatML, Alpaca, CSV, HF folder, diffusion LoRA kit, VLM set); a hand builder for rows; image datasets with captions, tags, trigger words, auto-captioning by a vision model of the LLM library, checks, buckets and crops, masks and control images: [TRAINING.md](TRAINING.md#dataset-library) |

Binary inputs: JSON with base64 or `data:` URLs, or `multipart/form-data` file parts (`name[]` or a repeated
name makes a list). The type is taken from the first bytes, never from the file name. Body limit for the upload
routes: 128 MiB.

Example (not run here):

```sh
curl -s $MOONPIE_URL/v1/images/generations \
  -H "Authorization: Bearer $MOONPIE_API_KEY" -H 'Content-Type: application/json' \
  -d '{"prompt": "a red apple on a wooden table", "width": 1024, "height": 1024}'
# 202 -> {"id": "img_...", "state": "queued", ...}

curl -sN $MOONPIE_URL/v1/jobs/img_.../events -H "Authorization: Bearer $MOONPIE_API_KEY"     # SSE: state, progress, done
curl -s  $MOONPIE_URL/v1/jobs/img_.../result -H "Authorization: Bearer $MOONPIE_API_KEY" -o apple.png
```

### Music

| Method | Path | Notes |
|---|---|---|
| POST | `/v1/music` | Songs or instrumentals (table above). Kind `music`, ids `mus_…` |
| GET | `/v1/music/engines` | `{"engines": [{id, label, model, state, wait_s, run_s, detail, license, commercial_use, license_note, max_seconds, sample_rate, channels}], "default"}`: the installed song models and what their licence allows |
| POST | `/v1/music/lyrics` | `{"idea"?, "style"?, "draft"?, "language"?, "length"?: "short" \| "normal" \| "long"}` → `{"title", "style", "lyrics", "model"}`. The server's language model writes (or finishes) lyrics with section tags. Needs the `llm` scope as well as `sound`; queued and accounted like a chat request |
| POST | `/v1/music/stems` | Split vocals and backing track. Send one of `job_id` (a finished song or sound of yours) or `audio` (an uploaded recording: base64, `data:` URL or a multipart file part; WAV, FLAC, MP3, OGG or M4A, up to 96 MB and 10 minutes; `filename` names the result), plus `quality` (`high` default: two passes averaged; `fast`: one), `normalize` (default false: the song keeps its level), `name`. Answers 202 with a new `music` job (`params.engine: "stems"`, `params.source`: `job` or `upload`, parent = the song) whose files are `audio.wav` (the song), `vocals.wav` and `instrumental.wav` (`vocals + instrumental = audio`). A song from this server keeps its licence; an upload is marked `commercial_use: false` (Moon-Pie cannot know its rights). 409 when the song is not finished or already has both stems (LeVo with `stems`, a voice swap, an earlier split); 422 for an instrumental; 404 for someone else's song; 503 when the voice-swap model (which holds the separator, htdemucs_ft, MIT) is not installed |
| POST | `/v1/music/edit` | Edit a finished song of yours (table above): `repaint` one part, make a `cover`, or `extend` it. Runs on ACE-Step's own audio-to-audio tasks (worker op `edit`, [workers/music-ace/README.md](../workers/music-ace/README.md)); 404 for a song that is not yours, 409 while it is not finished |
| POST | `/v1/music/covers` | `{"title"?, "style"?, "lyrics"?, "quality"?, "seed"?}` → 202 `{"cover_job_id", "state", "prompt", "prompt_by", "url", "status_url"}`: a draft cover before the song exists; send `cover_job_id` with `POST /v1/music` to use it. Needs `images` as well as `sound`. [Cover art](MUSIC.md) |
| GET | `/v1/music/covers/{id}` \| `/image` | That draft's state, and its picture once painted |
| GET | `/v1/music/{id}/cover` | The song's current cover (PNG), or `?version=`, `?size=32..2048` (JPEG), `?download=1`. 409 while it is being painted, 404 when the song has none |
| GET | `/v1/music/{id}/cover/versions` | `{"current", "pending", "url", "thumb_url", "versions_count", "versions": [{id, role, prompt, prompt_by, state, width, height, created_at, from, url, thumb_url}], "album"}` |
| POST | `/v1/music/{id}/cover` | `{"action": "upgrade" \| "new" \| "modify" \| "draft" \| "upload" \| "select", "instruction"?, "prompt"?, "image"?, "version"?, "quality"?, "seed"?}` → `{"cover", "songs", "job"}`. Painting needs `images` as well; 409 while a cover of the song is being painted. [Cover art](MUSIC.md#changing-a-cover) |
| GET, POST | `/v1/music/albums` | List your albums; create one: `{"title", "artist"?, "song_ids", "overlay"?, "cover_from"?, "paint"?}` |
| GET, PATCH, DELETE | `/v1/music/albums/{album}` | An album; change `title`, `artist`, `overlay`, `add`, `remove`; ungroup |
| POST | `/v1/music/albums/{album}/cover` | The song cover actions, for every song of the album |

```sh
# Make 0:30 to 0:45 of a song again, with new words for that part
curl -s $MOONPIE_URL/v1/music/edit -H "Authorization: Bearer $MOONPIE_API_KEY" -H 'Content-Type: application/json' \
  -d '{"job_id": "mus_...", "mode": "repaint", "start": 30, "end": 45, "lyrics": "[Verse]\n...the whole song, new lines here..."}'
# The same song as a bossa nova
curl -s $MOONPIE_URL/v1/music/edit -H "Authorization: Bearer $MOONPIE_API_KEY" -H 'Content-Type: application/json' \
  -d '{"job_id": "mus_...", "mode": "cover", "prompt": "bossa nova, nylon guitar, brushed drums", "strength": 0.6}'
# 45 more seconds after the end
curl -s $MOONPIE_URL/v1/music/edit -H "Authorization: Bearer $MOONPIE_API_KEY" -H 'Content-Type: application/json' \
  -d '{"job_id": "mus_...", "mode": "extend", "extend_seconds": 45}'
```

Licences: songs made with ACE-Step 1.5 XL (`engine: "ace"`, MIT) may be used commercially. LeVo 2 (`engine: "levo"`,
Tencent SongGeneration licence) may be used for personal, research and education purposes only, never commercially or
in production; its jobs carry `commercial_use: false` and the Studio marks them "Personal use only". The default for
requests without `engine` is `generators.music_engine` (`ace`).

Stems: LeVo 2 writes `vocals.wav` and `instrumental.wav` itself when the request has `stems: true`. ACE-Step has no
stems of its own, so for an ACE song with `stems: true` the server splits each take with the separator once it is done
(as `POST /v1/music/stems` would), as a second job next to the take. When the separator is not installed, `stems` is
ignored for ACE.

**Mix a song's stems.** `GET`, `PUT`, `DELETE /v1/music/{id}/mix` keep mixer settings with a song that has stems
(per stem level, mute, solo, balance, 3-band EQ; master level; limiter), and `POST /v1/music/{id}/mix/render` renders
them on the server (ffmpeg, no GPU) into a new take derived from the song. Fields, limits and errors:
[MUSIC-MIXER](MUSIC-MIXER.md#api). A song sung in another voice already has its new vocal matched to the original
vocal's level section by section, with a limiter on the master ([MUSIC-MIXER](MUSIC-MIXER.md)).

**Sing an uploaded song in a library voice.** `POST /v1/music/voice` also takes a song you bring instead of
`job_id`: send it as the multipart file field `song` (or `song` as base64 / a `data:` URL in JSON), with `voice` (a
cloned voice of your own library, the same rule as for your songs), optional `similarity`, `pitch`, `quality`, `name`
(the new song's title), `filename` (shown in the gallery) and `commercial_use`. The file must be WAV, FLAC, MP3 or OGG
(the type is read from its first bytes), at most 90 MiB and between 3 s and 600 s long; the length is read from the
file's headers, and when it cannot be read the worker's own 600 s limit applies. Sending both `job_id` and `song` is
a 422. The upload is stored with the job (`inputs/song.<ext>`) and deleted with it. The new song's `params` carry
`source: "upload"`, `source_filename`, `source_seconds`, `license: "user upload"` and `commercial_use: false`, unless
you send `commercial_use: true` to say you have the rights to use the recording commercially. Example (not run here):

```sh
curl -s $MOONPIE_URL/v1/music/voice -H "Authorization: Bearer $MOONPIE_API_KEY" \
  -F song=@demo.mp3 -F voice=v0123abcd -F quality=high
```

In the Studio: Music, "Sing my upload in a library voice".

**Cover art.** Songs get a draft cover within seconds of the request (the takes share it), at the lowest queue class,
unless `cover: false` or `generators.music_covers.auto` is off (`cover: true` asks for one anyway; `cover_quality`
picks `tiny`, `fast` or `better`; `cover_job_id` uses a draft made with `POST /v1/music/covers`). The job object's
`cover` says which version is on show. MP3, FLAC and M4A downloads (`/v1/jobs/{id}/audio?format=m4a` is for songs
only) carry the cover and title tags (`cover=0` leaves the picture out). Upgrades, edits, uploads and albums:
[MUSIC.md](MUSIC.md).

### Jobs

One job surface for every kind. Scope: any generator scope to call the routes; the scope of the job's kind to see
or change a job (a job of a kind the key has no scope for answers 404). Profiles `F`, `P`.

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/jobs?kind=&state=&q=&favorites=1&owner=&limit=&offset=` | Whose jobs: `owner=me\|all` ([below](#whose-jobs-a-list-shows)). `{"total", "jobs", "owner", "can_see_all"}`. `favorites=1` lists only starred jobs |
| GET | `/v1/jobs/{id}` | The job. A waiting job also shows `queue_position` and `waiting_reason` |
| PATCH | `/v1/jobs/{id}` | `{"name"?, "favorite"?}`, for every kind. `favorite` must be a boolean (422 otherwise) |
| GET | `/v1/jobs/{id}/events` | SSE: `state`, `progress`, `done`. Counts as an [open stream](#open-streams) |
| POST | `/v1/jobs/{id}/cancel` | Queued: leaves the queue. Running: the worker is told to stop |
| POST | `/v1/jobs/{id}/rerun` | The same job again, with its stored input files. Optional `{"seed"?: n \| "random", "prompt"?, "name"?}`. 202 and the new job ([below](#running-a-job-again)) |
| DELETE | `/v1/jobs/{id}` | Deletes the job and its files |
| GET | `/v1/jobs/{id}/result` | The main output file |
| GET | `/v1/jobs/{id}/files/{name}` | Any output file by name |
| GET | `/v1/jobs/{id}/thumb` | A small picture of the result, for every kind (table below). 404 `No thumbnail yet` when there is none |
| POST | `/v1/jobs/bulk-delete` | `{"ids": [...up to 500], "cancel_active"?}`: delete many jobs of any kind. `{"deleted", "not_found", "busy", "failed", "freed_bytes"}` |
| POST | `/v1/jobs/bulk-update` | `{"ids", "favorite"?, "add_tags"?, "remove_tags"?}`: star or tag many at once |
| POST | `/v1/jobs/bulk-download` | `{"ids": [...up to 300]}`: the finished ones as one zip, with `manifest.json` |
| POST | `/v1/jobs/{id}/callback/redeliver` | Send the job's [webhook](#webhook-when-a-job-finishes) again, from attempt 1. 409 when the job has no `callback_url`, has not finished, or a delivery is on its way |

The media library (a cross-kind listing with filters, collections and tags: `GET /v1/library`, `/v1/collections`)
and the bulk routes in full: [LIBRARY.md](LIBRARY.md).

#### Whose jobs a list shows

The routes that list generations take `owner=me|all`: `GET /v1/jobs`, `GET /v1/images`, `GET /v1/library`,
`GET /v1/library/summary`, `GET /v1/avatars/videos`, and the admin job queue (`GET /api/admin/queue` and its
`/events`). The filter runs on the server, so jobs of other accounts are not sent at all.

- `me`: the caller's own account. For a signed-in person that is what they made in the browser or the desktop app
  **and** with the API keys their account made (and the keys those made), so an agent's work with the owner's key
  counts as the owner's. The owner account also gets the jobs no account stands behind (imported outputs, work the
  server started itself). For a key no account stands behind, `me` is that key's own jobs.
- `all`: every account's jobs. Only the owner and admins (sessions or keys with the `admin` scope) get it; for anyone
  else `all` reads as `me`, as before (they only ever see their own). Any other value is a 400.
- **Default.** A signed-in session (the web app) that names neither gets **`me`**: this changed with "Only mine",
  before it an owner saw everyone's jobs. An **API key** that names neither keeps its old answer, so scripts, agents
  and older desktop apps see what they always saw: an admin key lists everyone's (`all`), any other key its own.
  The library's older `mine=1` still means `owner=me`.
- The answers say what they used: `"owner": "me" | "all"` and `"can_see_all": true | false` (whether `all` may be
  asked for). The legacy studio services (`/health`, `/v1/jobs` on the old studio ports) keep their old shape.

The web app's Studio galleries, Library and Job queue, and the desktop app's Studio gallery, have an **Only mine /
Everyone** switch for the owner and admins. Every page starts on Only mine; the choice is remembered per page and
per account (in the web app also in the account's preferences, `owner_view` of `/api/auth/preferences`, so it
follows the person to another browser; in the desktop app per server and key).

The job object (`JobView` in `packages/shared/src/generators.ts`, on top of `Job` in `contracts.ts`): `id`, `kind`,
`model`, `state`, `class`, `key_id`, `progress` (0 to 1), `message`, `params`, `outputs` (file names), `error`
(`{code, message}` or null), `created_at`, `started_at`, `finished_at`, and:

| Field | Meaning |
|---|---|
| `op` | The worker operation (`generate`, `cutout`, `speech`, `clip`, ...) |
| `files` | The output files: `[{name, kind, bytes, mime}]` |
| `metadata` | What the worker reported about the result (`width`, `height`, `duration`, `faces`, `seed`, ...) |
| `name` | The name given at creation or by `PATCH`, or null |
| `favorite` | Boolean. Starred in the library; set with `PATCH` |
| `has_thumb` | Boolean. Whether `thumb_url` can be fetched now |
| `parent_id` | The job this one was made from (a cutout or edit of an image, a clip of a sound), or null |
| `gpu`, `replica`, `attempts` | Where it ran and how many times it was tried |
| `queue_position`, `waiting_reason` | While `queued` or `loading`; null otherwise |
| `status_url`, `events_url` | Always |
| `result_url` | Once the job succeeded |
| `thumb_url` | Present when `has_thumb`, for every kind |
| `glb_url`, `geometry_url` | 3D |
| `audio_url`, `peaks_url` | Sound |
| `video_url`, `poster_url`, `last_frame_url` | Video |
| `callback` | Only on jobs submitted with `callback_url`: where its [webhook](#webhook-when-a-job-finishes) delivery stands |

#### Running a job again

`POST /v1/jobs/{id}/rerun` makes a new job with the same settings and the same inputs as an earlier one: the
uploaded pictures, video keyframes and references, a song's style reference, an image's library references. Nothing
is uploaded again; the new job gets its own copy of the uploads, so deleting either job never breaks the other.

- Body (all optional): `seed` (a whole number, or `"random"` for a new one), `prompt` (image, video, sound, music;
  422 for 3D and cutouts), `name`. Leave them out for an exact repeat.
- Who: only your own jobs (an admin: anyone's), of a kind your key has the scope for. Others answer 404.
- Kinds: image, cutout, 3D, sound, music, video. Voice, avatar, hidden helper jobs, jobs imported from the old
  studios, and jobs whose input files (or a library picture they used) were deleted answer 409 with
  `"fallback": "form"`: fill the form with the job's settings instead (the Studio does this by itself).
- The new job's record keeps `rerun_of` (the id it was made from) in its library fields.

In the web Studio and the desktop app, the gallery menu and the job drawer have **Run again** (the same seed) and
**Run with a new seed** (`"seed": "random"`). Next to them, **Send to** hands a finished result to another studio
without a download: a picture becomes a video's start frame, a new avatar look (`POST /v1/avatars/looks`) or a 3D
model, and a video's last frame (`last_frame_url`) starts the next clip.

Thumbnails by kind:

| Kind | `thumb_url` | What it is |
|---|---|---|
| Image, cutout | `/v1/images/{id}/thumb` | A 512 px JPEG |
| 3D | `/v1/jobs/{id}/thumb` | The saved render (JPEG). Exists after `PUT /v1/jobs/{id}/thumb`, or when the worker wrote one |
| Video | `/v1/jobs/{id}/thumb` | The poster frame (JPEG) |
| Sound | `/v1/jobs/{id}/thumb` | The waveform as an SVG, 240 x 80 (`image/svg+xml`) |

States: `queued` → `loading` → `running` → `succeeded` | `failed` | `cancelled`. `loading` means a replica of the
model is being loaded for the head of the queue.

Ids are prefixed by kind and followed by 20 characters: `img_` (image and cutout), `a3d_`, `snd_`, `vid_`,
`avt_`, `tts_`.

A job another key created answers 404, never 403. `daily_job_quota` is checked at creation (429
`quota_exceeded`). More than `generators.max_active` queued and running jobs of a kind answers 429 `rate_limited`
("the image queue is full; wait for a job to finish").

### Per-kind routes

All on `F`, `P`, with the scope of the kind.

| Kind | Routes |
|---|---|
| Images | GET `/v1/images?q=&favorites=&kind=&limit=&offset=` (library), DELETE `/v1/images` (`{"ids"}`), PATCH and DELETE `/v1/images/{id}`, GET `/v1/images/{id}/thumb`, GET `/v1/images/{id}/file?format=&width=&height=&quality=&filename=&download=`, POST `/v1/images/{id}/cutout`, POST `/v1/images/upscale` (`{image_id, scale}`), POST `/v1/images/{id}/derive`, POST `/v1/images/{id}/ascii`, POST `/v1/images/{id}/to-3d` (needs `3d` as well) |
| 3D | GET `/v1/engines`, GET `/v1/jobs/{id}/glb`, GET `/v1/jobs/{id}/geometry`, POST `/v1/jobs/{id}/preview`, POST `/v1/jobs/{id}/export/{fmt}`, GET `/v1/exports/{id}`, GET `/v1/exports/{id}/download`, POST `/v1/jobs/{id}/segment`, GET and DELETE `/v1/jobs/{id}/parts`, PUT `/v1/jobs/{id}/thumb` (save a render as the thumbnail: a raw image body, at most 400000 bytes), GET `/v1/jobs/{id}/input/{index}` |
| Sound | GET `/v1/jobs/{id}/audio?format=` (`wav`, `flac`, `mp3`, `ogg`; songs also `m4a`, with the cover embedded), POST `/v1/jobs/{id}/clip`, GET `/v1/jobs/{id}/peaks` |
| Video | GET `/v1/jobs/{id}/video`, GET `/v1/jobs/{id}/poster`, GET `/v1/jobs/{id}/last-frame`, GET `/v1/jobs/{id}/inputs/{name}`, POST `/v1/jobs/{id}/extend`, GET `/v1/jobs/{id}/sequence`, POST `/v1/videos/join` (see [VIDEO-EXTEND.md](VIDEO-EXTEND.md)) |

The sound routes (`/audio` in another format or with export options, `/clip`, `/peaks`) are ffmpeg and numpy work. They
run on the CPU worker `sound-post` when it is set up (no model, no GPU: an MP3 of a song is ready in about a second),
otherwise on the `sound` worker, which first loads its 15 GB GPU model. Songs, speech and sound effects all use them.

The web Studio's 3D workbench (export formats, PBR bakes, decimation, pivot and height, parts) is described in
[3D-WORKBENCH.md](3D-WORKBENCH.md). `GET /v1/engines` lists the export formats this server can write; Gaussian splats
are not listed, as no engine writes them.

Exports, previews, conversions and other derived files are jobs too. They are hidden from listings, do not count
against the daily quota and expire after `generators.retention.utility_hours`.

`POST /v1/images/{id}/derive` makes a new library image from one of yours, on the CPU, and answers **201** with the
finished job (`kind` `image`, its `parent_id` the source). Body, every field optional: `crop` (`[x, y, width, height]`
in source pixels, at least 8 each, inside the picture), `rotate` (degrees clockwise, a multiple of 90), `flip_x`,
`flip_y`, `width` / `height` (16 to 8192; a missing side follows the proportions), `name` (up to 80; default
"<source name> (edited)"). The steps run in that order: crop, rotate, flip, resize. The result is a PNG; fetch another
format with `/file?format=`. The Studio's image editor uses it ([Image editor](IMAGE-EDITOR.md)).

`POST /v1/images/{id}/ascii` redraws one of your pictures as photorealistic ASCII art, on the CPU, and answers **201**
with the finished new library image (`kind` `image`, `meta.kind` `ascii`, `parent_id` the source). Body, every field
optional: `columns` (characters across, 40 to 400, default 160; each character is 8 x 14 px, so 160 columns make a
1280 px wide picture and the rows follow the picture's shape), `palette` (`cyan`, the default, `green`, `amber`,
`white`, `paper` for dark characters on a light page, or `color` for the picture's own colours), `contrast` (1 to 3,
default 1.6: how hard edges inside a character are sharpened) and `name` (default "<source name> (ASCII)"). The
characters themselves are the job's `ascii.txt` (`GET /v1/jobs/{id}/files/ascii.txt`). See [ASCII art](ASCII-ART.md).

`POST /v1/jobs/{id}/clip` works on a finished sound **or song** of yours and saves a new library item of the same kind
(answer **201**, the finished job; its `parent_id` is the source, which is left as it was). Body: `start` and `end`
(seconds, required), `mode` (`keep`, the default, keeps start..end; `remove` cuts it out and joins the rest),
`fade_in` (0 to 10 s, default 0), `fade_out` (0 to 10 s, default 0.01, a tiny ramp that hides the click at the cut),
`gain_db` (-30 to 30, default 0: a volume change applied before the fades; the result is limited so it cannot go
past full scale) and `name` (up to 80 characters; default the source's name + " (cut)" or " (chopped)"). The selection
and what is left must each be at least 20 ms. When fades or a gain were given, the new job's `meta.clip` remembers
them beside `mode`, `start` and `end`. The Studio's **Trim & fade** editor (job drawer of a sound or song, and the
desktop viewer) uses this route.

**Compare grids** (image, sound, video): POST `/v1/sweeps` (`{"kind", "request", "axes"}`: one to two axes of
seeds, prompts, steps or guidance, at most 16 cells, one ordinary job per cell), GET `/v1/sweeps`, GET
`/v1/sweeps/{id}`, POST `/v1/sweeps/{id}/keep` (`{"keep": [ids]}`: delete the other cells), DELETE
`/v1/sweeps/{id}`. Cells run at the `standard` class at best and one caller may have at most 16 cells waiting. See
[COMPARE-GRIDS.md](COMPARE-GRIDS.md).

`POST /v1/images/{id}/to-3d` cuts the object out of an image and starts a 3D job from it. The caller needs the
`3d` scope beside `images`: otherwise 403 `scope_denied`. When the 3D input rules refuse the picture the answer is
**422** `{"error": {"code": "image_rejected", "message": "This picture cannot be made into a 3D model: <reason>"}}`.
The 503 `3D Studio is unavailable: ...` answer is as on the legacy route. (The legacy route on the `studio:images` listener
keeps the old 502 for a refused picture: see [Deliberate differences](#deliberate-differences).)

### Webhook when a job finishes

Instead of polling, a client can ask to be called when a job ends. Every create route of the unified surface takes two
optional fields beside its own: `POST /v1/images/generations`, `/v1/images/cutout`, `/v1/images/{id}/cutout`,
`/v1/images/{id}/to-3d`, `/v1/assets`, `/v1/sounds`, `/v1/music`, `/v1/music/voice`, `/v1/videos`, `/v1/videos/recast` and `/v1/renders` (JSON or
multipart), and the same routes below `/api/studio` on a single-studio page. Types: `JobCallbackRequest`, `JobCallbackView` and `JobCallbackPayload` in
`packages/shared/src/job-callbacks.ts`.

| Field | Meaning |
|---|---|
| `callback_url` | http or https URL, at most 2048 characters, without a user name or password. Where the summary is POSTed |
| `callback_secret` | Optional, 16 to 256 characters. Signs every delivery. Stored sealed with the server key and never shown again |

Both are checked before any job is made (422 `invalid_request` naming the field): a `callback_secret` without a
`callback_url`, another scheme, credentials in the URL, or an address written into the URL that is private or
loopback (`127.0.0.1`, `10.x`, `192.168.x`, `[::1]`, `localhost`). When a request makes several jobs (variations),
each job gets its own delivery. The fields are not echoed in `params`.

When the job reaches `succeeded`, `failed` or `cancelled`, the server POSTs:

```json
{
  "event": "job.finished",
  "delivery_id": "img_ab12….0",
  "attempt": 1,
  "sent_at": 1795000000,
  "job": {
    "id": "img_ab12…", "kind": "image", "model": "image", "op": "generate", "state": "succeeded",
    "name": null, "params": {"prompt": "a red apple"}, "outputs": ["image.png"], "error": null, "parent_id": null,
    "created_at": 1794999990, "started_at": 1794999991, "finished_at": 1794999999,
    "links": {"status_url": "https://ai.example.com/v1/jobs/img_ab12…", "result_url": "https://ai.example.com/v1/jobs/img_ab12…/result", "thumb_url": "…"}
  }
}
```

Links are absolute when `settings.mail.base_url` is set, paths otherwise. They need the job owner's key, as always.

Headers, as for [schedule webhooks](#schedules): `Content-Type: application/json`, `User-Agent: MoonPie-Jobs/1.0`,
`X-MoonPie-Event: job.finished`, `X-MoonPie-Delivery` (the `delivery_id`: the same for every attempt of one round, so
a receiver can drop duplicates), `X-MoonPie-Attempt`, `X-MoonPie-Timestamp` (epoch seconds) and, with a secret,
`X-MoonPie-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<body>">`. To check it, compute the same HMAC over the
raw body and compare in constant time; refuse timestamps more than a few minutes old.

Delivery rules:

- Any 2xx answer counts as delivered. Redirects are not followed (a 3xx fails the delivery).
- Network errors, timeouts (`generators.callbacks.timeout_s`, 10 s), and 408, 425, 429 and 5xx answers are retried:
  after `retry_base_s` (10 s), then four times longer each time (about 40 s, 2.7 min, 11 min; at most 6 hours, ±10%),
  until `max_attempts` (5) attempts are used. A longer `Retry-After` is respected.
- Other 4xx answers fail at once.
- Every attempt resolves the host again and refuses private, loopback and link-local answers (the server's
  [SSRF guard](SECURITY.md#ssrf-guards)), so a name that later points inside your network is not called. An admin may
  allow private and loopback targets with `generators.callbacks.allow_private` (Settings → Generators → Job
  webhooks); link-local (cloud metadata), multicast and `0.0.0.0` stay refused even then.
- Deliveries that were waiting when the server stopped carry on after it starts again.

The job object then carries `callback`:

| Field | Meaning |
|---|---|
| `url` | The URL without its query string (`?…` stands for one) |
| `has_secret` | Whether deliveries are signed |
| `status` | `pending` (job not finished), `delivering`, `retrying`, `delivered` or `failed` (given up) |
| `attempts`, `max_attempts` | Attempts made so far, and the limit |
| `last_attempt_at`, `next_attempt_at`, `delivered_at` | Epoch seconds, or null |
| `last_status`, `last_error` | HTTP status of the last answer (null without one) and why the last attempt failed |

`POST /v1/jobs/{id}/callback/redeliver` (the job's owner, or an admin) starts a new round: `attempts` goes back to 0
and `delivery_id` ends in the round number (`.1`, `.2`, …). It answers `{"id", "callback"}`. The Studio's job drawer
shows the same status and has a "Send again" button; a single-studio page has the same route below `/api/studio`
(its own studio's jobs only).

```bash
curl -s $MOONPIE_URL/v1/images/generations -H "Authorization: Bearer $MOONPIE_API_KEY" -H 'Content-Type: application/json' \
  -d '{"prompt": "a red apple", "callback_url": "https://hooks.example.com/moonpie", "callback_secret": "a-long-random-secret"}'
```

### Avatar

Scope `avatar`. `/v1/avatars/*` on `F`, `P`; the same routes under `/avatar/api/*` (for the legacy page) and
`GET /avatar/health` on `F` only.

| Method | Path (under `/v1/avatars`) | Notes |
|---|---|---|
| GET | `/schema`, `/state` | Options; power state, looks, the LLM in use |
| POST | `/power` | `{"on": true \| false}` |
| GET, POST | `/presets`; DELETE `/presets/{preset}` | Saved settings |
| POST | `/looks`; DELETE `/looks/{look}`; POST `/looks/{look}/prepare`; GET `/looks/{look}/poster`, `/looks/{look}/idle` | Faces |
| GET, POST | `/voices`; POST `/voices/from-call`; DELETE `/voices/{voice}` | Voices |
| POST | `/observe`, `/reset` | |
| POST | `/turn` | One conversation turn. The answer is the legacy binary frame stream. With `interpret` it translates instead of answering ([Interpreter](#interpreter)) |
| GET | `/interpret` | `/v1/avatars` only. `InterpretOptions`: the languages the Interpreter offers (`builtin`, `clone`, `fast` per language) and the estimated seconds per stage |
| | `/profiles*`, `/videos*` | The Avatar studio, below |

The avatar turns itself off after `generators.avatar.idle_off_s` seconds without a turn. One key or user may keep
`generators.avatar.max_looks_per_owner` looks (50) and `max_presets_per_owner` presets (100); past that, 409. A look
picture larger than 8192 px on a side, or whose size cannot be read, is refused (422). The server remembers
`max_call_sessions` conversations (64), at most 8 per key or user, forgetting the least recently used first.

#### Interpreter

A mode of the live avatar ([INTERPRETER](INTERPRETER.md)): the turn translates what was said instead of answering it.
Add `interpret` to `POST /v1/avatars/turn` (with `text` or `audio`, never `say`). Types:
`packages/shared/src/interpreter.ts`.

| Field of `interpret` | Values (default) | Meaning |
|---|---|---|
| `from`, `to` | language codes from `GET /v1/avatars/interpret` | The language you speak and the one the other person speaks. Must differ |
| `voice` | `builtin` (default), `mine` | `mine`: the cloned sample of `settings.sample` speaks `to` (Chatterbox, or Chatterbox Multilingual outside English). 422 without a sample |
| `speaker` | `me` (default), `them`, `auto` | Who said it. `auto`: the listening model detects the language; `to` means `them`, anything else `me` |
| `sentences` | true | Speak each sentence as soon as it is translated; false waits for the whole translation |
| `speak_back` | true | Say the other person's words aloud in `from` with a built-in voice; false sends captions only |

The stream is the turn's: `J user` carries `speaker`, `language`, `into` and `voice` (how it is spoken, or null),
`J text` the translation as it is written, then per sentence `J seg`, `A` and its `V` frames. A sentence of `them`
has `frames: 0` and no `V` frames: your face does not say the other person's words. `J done` has `timings`
(`heard`, `asked`, `thought`, `voiced`, `seen`, `done`, seconds since the request). Nothing of an interpreted turn
is remembered. 422 for an unknown or equal language pair, or a language no voice of the avatar speaks.

```
$ curl -s -X POST $MOONPIE_URL/v1/avatars/turn -H "Authorization: Bearer $MOONPIE_KEY" -H 'Content-Type: application/json' \
    -d '{"session":"demo-1","settings":{"look":"maya"},"text":"See you on Thursday.","interpret":{"from":"en","to":"es"}}' --output turn.bin
```

(Shapes from apps/server/test/generators/interpreter.test.ts, against the stand-in workers.)

#### Avatar studio: profiles and talking videos

Scope `avatar`, on `F`, `P`. Talking videos of a person made from their own footage; a user guide with measured speeds
is [AVATAR-STUDIO](AVATAR-STUDIO.md). Types: `packages/shared/src/avatar-studio.ts`. Profiles and videos are refused in
incognito (409 `incognito_unavailable`). A profile is its maker's (key or user); others get 404; admins see all.

| Method | Path | Notes |
|---|---|---|
| GET, POST | `/v1/avatars/profiles` | List; create `{name, consent: true, framing?: "half_body"\|"head", voice?, settings?}` (201). `consent` is required: "this is me, or the person agreed". At most 20 per owner |
| GET, PATCH, DELETE | `/v1/avatars/profiles/{id}` | `AvatarProfileView`: clips with their checks, `readiness`, `prepare`, `trainings`, `active_training`, poster / idle / portrait URLs. PATCH `{name?, framing?, voice?, settings?, active_training?}` (`active_training`: a finished training run of the profile, or null for the base model). DELETE removes the footage |
| POST | `/v1/avatars/profiles/{id}/clips` | One clip or picture, as the raw body (`Content-Type: video/mp4`, `video/webm`, `video/quicktime`, `image/jpeg`, ...) with `?name=&step=` (`talk`, `gestures`, `turns`, `expressions`, `idle`), or multipart field `file`. At most 1 GiB, 40 per profile; a raw body is written to disk as it arrives (multipart is read whole). A picture larger than 8192 px on a side, or whose size cannot be read from its header, is refused (422). 201 with the clip; its quality check runs at once (`analysis.state` queued → done, `verdict` good / ok / bad, `checks` with tips) |
| DELETE | `/v1/avatars/profiles/{id}/clips/{clip}` | |
| GET | `/v1/avatars/profiles/{id}/clips/{clip}/file` | The upload |
| POST | `/v1/avatars/profiles/{id}/prepare` | `{force?}`. Prepares the footage now (25 fps, scored segments, idle loop, portrait). Renders and training runs start it themselves when the footage changed; 202 `{job_id, profile}` |
| POST | `/v1/avatars/profiles/{id}/train` | `{steps: 50..20000 (800), lr?: 1e-7..1e-3 (1e-5), pixel_loss?: true}` (about 9 s per step on a V100). Fine-tunes the lip-sync model on the profile (needs 2 min of usable footage with sound; 409 otherwise). 202 with the job (`kind: avatar`); when it succeeds it becomes the profile's `active_training` |
| POST | `/v1/avatars/profiles/{id}/live-look` | `{source?: "idle" \| "portrait", force?}`. The profile as a look of the live avatar (made once per source, then reused): `{look, source, settings}`, where `settings` is what to merge into the live avatar's settings (`look`; for a cloned voice `engine: "chatterbox"` and `sample`, for a built-in voice `engine: "kokoro"` and `voice`). 409 until the profile is prepared |
| GET | `/v1/avatars/profiles/{id}/poster`, `/idle`, `/portrait` | The prepared poster (JPEG), idle loop (MP4) and portrait (PNG) |
| POST | `/v1/avatars/videos` | A talking video (202, job `kind: avatar`). Exactly one of `script` (spoken first with `voice` as a narration job; up to 20,000 characters, long scripts in parts), `audio` (base64 or data URL), `audio_job` (a finished speech or narration job). `profile` (required for `engine: "lipsync"`), or `portrait` (a picture) for `engine: "talk"` without a profile. Settings below; missing ones come from the profile's `settings`, then the defaults. `background_image` (picture) for `background: "replace"`. `speech`: extra fields of the speech request (speed, emotion, engine settings). `name` |
| GET | `/v1/avatars/videos` | `{total, videos}`, newest first; `?profile=` filters, `?limit=&offset=` |
| GET | `/v1/avatars/videos/{id}/translate` | What this video can be translated into: `TranslateOptions` (`kind: "video"`, `targets`: languages an installed engine speaks in the video's voice, `source_language` once transcribed) plus `voice` and `video_modes` (`relipsync`; `rerender` for a video made from a profile). `translatable: false` with `reason` when the video has no voice (send `voice`) |
| POST | `/v1/avatars/videos/{id}/translate/preview` | `{language, engine?, voice?}`: transcribes the video once (kept on it) and translates its lines to fit their times; nothing is made. `TranslatePreview` (`text`: one line per original line) plus `segments` |
| POST | `/v1/avatars/videos/{id}/translate` | `{language, mode?: "relipsync" (default) \| "rerender", engine?, voice?, text?, segments?, name?}`. 202 with the new video job ("<name> (<Language>)", `parent_id` the original, `params.translation`). Its preparer transcribes and translates when `text`/`segments` are not given, speaks each line (hidden speech jobs), then the worker lays them on the original timeline and lip-syncs the same video again (or remakes the profile's video). `text`: the reviewed translation, one line per original line keeps the timing. `segments`: `[{start, end, text}]`, at most 500, times in seconds with `0 <= start <= end <=` the video's length + 5 s, text 1 to 4096 characters (422 otherwise; the same rule applies to `text` once it is put on the lines). At most two lines are spoken at a time |
| GET | `/v1/avatars/videos/{id}`, `/video`, `/poster` | The job; the MP4 (`?download=1` as an attachment); the poster frame. Cancel and delete with `POST /v1/jobs/{id}/cancel` and `DELETE /v1/jobs/{id}` |

Video settings (`AvatarRenderSettings`):

| Field | Values (default) | Meaning |
|---|---|---|
| `engine` | `lipsync` (default), `talk` | `lipsync`: LatentSync 1.6 generates the mouth onto the person's own footage (instant; their real look, gestures and head motion). `talk`: InfiniteTalk (Wan 2.1 I2V 14B) makes head, face and body move, 480p before finishing |
| `source` | `footage` (default), `portrait` | `talk` only: video-to-video from the footage (keeps their gestures), or from the profile's portrait |
| `framing` | `auto`, `head`, `half_body` | Crop around the face: as recorded, a close-up, or half body |
| `aspect` | `source`, `16:9`, `9:16`, `1:1`, `4:5` | |
| `resolution` | 480, 720, 1080 (default), 1440, 2160 | Short side of the output |
| `fps` | 24, 25 (default), 30, 50, 60 | Made at 25, converted |
| `gesture`, `head_motion` | 0..1 (0.4) | `lipsync`: picks footage segments with that much hand and head movement; `talk`: said in the prompt |
| `eye_contact` | true | |
| `emotion` | `neutral`, `happy`, `excited`, `serious`, `calm`, `confident`, `sad`, `surprised` | `talk` engine prompt |
| `background` | `keep`, `replace`, `blur`, `green` | BiRefNet matting, smoothed over time; `replace` with `background_image` or `background_color` (`#RRGGBB`) |
| `face_restore`, `face_strength` | false, 0..1 (0.6) | GFPGAN 1.4 on the face, blended with the original by `face_strength` |
| `upscale` | true | Real-ESRGAN x2 when the output is larger than what the engine made |
| `quality` | `fast`, `standard`, `high` | Steps: lipsync 10 / 20 / 30, talk 4 / 6 / 8 |
| `lip_sync_strength` | 1..3 (1.5) | Audio guidance |
| `use_trained` | true | `lipsync`: use the profile's `active_training` |
| `prompt`, `seed` | `""`, random | `talk`: extra scene description |

The job's `metadata` holds `render_seconds`, `seconds_per_video_second`, `peak_vram_mb`, `width`, `height`, `fps`,
`seed` and per-stage `timings`; `params` the settings, `profile_id`, `script` (first 300 characters), `voice`,
`speech_job` and `trained_with`.

### Voice studio

Scope `voice`. On `F`, `P`. The expressive controls of `POST /v1/audio/speech` and the voice library. The library is
the avatar's voice store (`outputs/avatar/voices`): clones made on either side show up on both; the avatar's legacy
`/voices` routes keep their answers (`{id, name}`, clones only). Types: `packages/shared/src/voice.ts`. A user guide:
[VOICE-STUDIO](VOICE-STUDIO.md).

**Speech extras** (OpenAI clients leave them out; unknown fields are ignored). Out of range: 400 with `param`.

| Field | Range, default | Engine | What it really does |
|---|---|---|---|
| `voice` | built-in id, OpenAI name, `v…` clone, `b…` blend | | A clone the caller may not use is 404 |
| `engine` | `auto` (default), `kokoro`, `chatterbox`, `chatterbox_mtl`, `cosyvoice`, `indextts` | | `auto`: Chatterbox for a clone (CosyVoice 3 for a [voice profile](#voice-profiles) with transcripts when its worker is installed and `generators.voices.profiles.speech_engine` is `auto`), Kokoro otherwise. A clone may use any cloning engine (not `kokoro`); a blend only `kokoro`; `indextts` needs a clone (400 `param: voice`). `cosyvoice` and `indextts` run on their own pool models (`generators.voice_engines`, default `voice-cosyvoice`, `voice-indextts`): not installed is 503 `param: engine`. A control of another engine is 400 naming it (the Chatterbox dials are only recorded) |
| `preset` | `neutral`, `warm`, `calm`, `excited`, `serious`, `whisper`, `dramatic` | all | Defaults for the fields not sent (table in VOICE-STUDIO): every Chatterbox dial; everywhere speed, pitch, tone, gain; CosyVoice an `instruct`; IndexTTS-2 an `emotion` vector |
| `exaggeration` | 0..1.5, 0.5 | Chatterbox (both) | Emotion intensity (the model's `emotion_adv` conditioning) |
| `cfg_weight` (old name `cfg`) | 0..1, 0.5 | Chatterbox | Classifier-free guidance weight; lower = slower, looser |
| `temperature` | 0.05..1.5, 0.8 | Chatterbox | Sampling temperature of the speech tokens |
| `top_p`, `min_p`, `repetition_penalty` | 0.1..1 (1), 0..0.5 (0.05), 1..2.5 (1.2; Multilingual 2) | Chatterbox (both); `top_p` and `repetition_penalty` also IndexTTS-2 (0.8; 1..20, 10) | Token sampling filters |
| `language` (on `chatterbox_mtl`) | ar da de el en es fi fr he hi it ja ko ms nl no pl pt ru sv sw tr zh (`de-DE` accepted) | Chatterbox Multilingual | The language of the text (worker field `language_id`); other values 400 |
| `instruct` | text, at most 300 | CosyVoice | Its instruct mode: emotion, style, speed, volume, dialect ("Please speak very happily.", "请用广东话表达。"). Trained instructions work best |
| `emotion` | `{happy, angry, sad, afraid, disgusted, melancholic, surprised, calm}`, each 0..1 | IndexTTS-2 | The emotion vector (biased and capped to a sum of 0.8 by the worker, like IndexTTS-2's UI). Unknown labels 400 |
| `emotion_text` | text, at most 300 | IndexTTS-2 | A described emotion, turned into a vector by its Qwen-based emotion model (when `emotion` is not sent) |
| `emotion_voice` | `v…` clone id | IndexTTS-2 | Copies the emotion of that clone's recording (sent to the worker as `emotion_sample`) |
| `emotion_alpha`, `emotion_random` | 0..1 (1); false | IndexTTS-2 | Strength of the emotion; random emotion prototypes |
| `top_k`, `num_beams` | 1..100 (30); 1..5 (3) | IndexTTS-2 | GPT sampling |
| `seed` | 0..2147483647, random | both | Seeds the sampling; part *i* of a long text uses seed + *i*. The answer header `X-MoonPie-Seed` names it. Same seed and settings = the same Chatterbox take (measured: at most 1 LSB apart) |
| `speed` | 0.25..4 (clamped to 0.5..2), 1 | both | Kokoro: its own speed; Chatterbox: Rubber Band time-stretch afterwards |
| `language` | `a b e f h i p` or `en-us en-gb es fr hi it pt-br`, the voice's own | Kokoro | Pipeline language: accent and phonemiser |
| `mix` | 1..3 `{voice, weight}` | Kokoro | Weighted mean of the voices' style vectors (weights normalised) |
| `pitch`, `tone`, `gain` | -8..8 st, -1..1, 0.2..2 | both | After the engine: Rubber Band pitch (formants kept), high-shelf tilt at 1.5 kHz, volume with peak limit |
| `sample_rate` | 8000, 16000, 22050, 24000, 32000, 44100, 48000; 24000 | both | ffmpeg resample; Opus files are 48 kHz when the rate is not one Opus carries |
| `normalize`, `loudness_lufs` | false; -30..-10, -16 | both | One-pass ffmpeg `loudnorm`, true peak -1.5 dBTP |
| `trim_silence` | false | both | Cuts silence under -45 dBFS at both ends, 60 ms kept |
| `pad_ms` | 0..1500, 160 | both | Pause between the parts a long text is cut into |
| `markup` | true | both | Reads `[pause 500ms]`, `[speed 1.2]`, `*emphasis*`, `[word](/phonemes/)` (below) |
| `voice2`, `blend` | | Kokoro | The older two-voice blend, still accepted |

Speech markup, parsed by the server into pieces (text, speed factor, pause after) for the worker:
`[pause]` (500 ms), `[pause 300ms]`, `[pause 1.5s]`, `[break …]` (a number without unit is ms, at most 5 s);
`[speed 1.2]` until the next `[speed …]` (0.5..2; `[speed]` resets); `*word*` / `**words**` emphasis (a stress mark on
Kokoro English voices, `[word](2)` for its phonemiser; removed elsewhere); `[word](/phonemes/)` and `[word](+1)`
passed to Kokoro English (the word alone elsewhere); on CosyVoice `*word*` becomes `<strong>word</strong>` and its vocal
tags (`[breath]`, `[quick_breath]`, `[laughter]`, `[cough]`, `[sigh]`, `[noise]`, `[lipsmack]`, `<laughter>`) stay in the
text; any other `[word]` is dropped with a warning (kept in the job's `markup_warnings`). Text that is only tags is
400 (`param: input`).

`GET /v1/audio/voices` also lists `engines`: each engine's label, summary, languages, emotion control, licence,
`commercial_use` (`no` for IndexTTS-2), `licence_note`, the pool `model` and whether it is `available` (installed and
healthy) with a `reason`.

**Library routes** (Moon-Pie error shape):

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/audio/voices` | The OpenAI-style list (`data`: built-ins with `type: "builtin"`, `engine`; OpenAI names with `alias_of`) plus `library` (the caller's clones and blends, and shared ones), `limits`, `presets`, `params`, `languages`, `sample_rates` |
| POST | `/v1/audio/voices` | Clone. JSON `{name, description?, language?, tags?, consent: true, source?, audio}` (base64 or data URL), or `from_job: {job_id, start?, end?}` (a finished speech or sound job), or `from_call: {session}` (what the caller said to the avatar); or multipart with file field `file` and the same text fields. 201 with the entry and `warnings` |
| POST | `/v1/audio/voices/blends` | `{name, mix: [{voice, weight}] (2-3 Kokoro voices), language?, description?, tags?}`. 201 |
| GET, PATCH, DELETE | `/v1/audio/voices/{id}` | PATCH `name`, `description`, `language`, `tags`, `mix` (blends). Shared voices (no owner) only by an admin. DELETE answers `{id, object: "voice", deleted: true}` |
| GET | `/v1/audio/voices/{id}/sample` | The clone's cleaned reference WAV |
| GET | `/v1/audio/voices/{id}/preview` | A clone: its WAV. A built-in id (`af_heart`) or a blend: a short sentence spoken once (needs the voice model; then cached as MP3) |

Clone pipeline (ffmpeg, in the server, no GPU): `highpass=f=70`, silence removed at the start and every pause over
0.4 s shortened to 0.4 s, `loudnorm=I=-20`, mono 24 kHz 16-bit, at most `max_seconds` (20) kept. Under `min_seconds`
(5) of speech: 422 `param: audio` with the seconds found. Consent missing: 422 `param: consent`. Upload over
`max_upload_mb` (40): 413. Entry fields: `id`, `type` (`clone`, `blend`), `engine`, `name`, `description`, `language`,
`tags`, `owner` (`you`, `shared`, `other`), `created_at`, `updated_at`, `seconds`, `source` (`upload`, `recording`,
`call`, `job`, `legacy`), `consent` (`{given, at, by}`, null for older voices), `mix`, `sample_url`, `preview_url`.

A voice profile (below) is a clone too: its entry adds `profile` (`samples`, `kept`, `speech_seconds`,
`singing_seconds`, `sings`, `range` summary, `model` state), its `engine` is the one `auto` picks for it, and
`sample_url` is missing while it has no kept speech.

Ownership: the avatar's rule. A voice a key or user makes is theirs; others get 404 for it (also in speech); admins see
all (`owner: "other"`); voices without an owner (imported, made before owners) are shared. Abuse guard
(`generators.voices`): at most `max_per_owner` (30) voices kept (409) and `creates_per_hour` (20) new ones an hour per
owner (429 with `Retry-After`); the avatar's legacy routes count too. Audit actions `voice.create`, `voice.update`,
`voice.delete` (target: the voice id).

#### Voice profiles

A cloned voice made of many recordings instead of one: speech, and singing for songs. Each recording is checked and
cleaned by the voice worker; the kept ones are used together. Guide: [VOICE-PROFILES](VOICE-PROFILES.md). Types:
`packages/shared/src/voice-profile.ts`. The id is an ordinary `v…` clone id, so every route that takes a voice (speech,
narrations, the avatar, `singer_voice`) takes a profile, and a single-clip clone becomes a profile the first time a
recording is added (its clip is kept as the first sample, `task: "legacy"`).

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/audio/voices/guide` | The guided session: `steps` (`id`, `kind`, `task`, `title`, `instructions`, `text`, `seconds`, `optional`): 8 sentences to read, free talk, a scale low to high, three held notes, a verse; and `limits` |
| POST | `/v1/audio/voices/profiles` | `{name, consent: true, description?, language?, tags?}`: an empty profile (counts against `max_per_owner` and `creates_per_hour`). 201 with the profile |
| GET | `/v1/audio/voices/{id}/profile` | `samples`, `speech_seconds`, `singing_seconds`, `range`, `references` (`{speech, singing}`: sample ids, best first), `model`, `readiness` (`speech`: none/basic/good/great; `singing`: none/from_speech/basic/good/great; `can_train`; `advice`), `limits` |
| POST | `/v1/audio/voices/{id}/samples` | One recording: multipart field `file` (or JSON `audio`, base64 or data URL; or `from_job: {job_id, start?, end?}` of a speech, sound or music job) with `kind` (`speech` default, `singing`), `task` (`read`, `free`, `scale`, `sustain`, `verse`, `upload`), `expected_text` (the sentence read: the transcript's word error rate is reported), `source` (`upload`, `recording`), `denoise` (`auto` default, `on`, `off`), `keep` (overrides the default). 201 with the sample and `warnings`. Takes a few seconds (a hidden `check_sample` job on the voice worker, awaited); without the voice worker the recording is only trimmed and evened out (`status: "unchecked"`) |
| GET | `/v1/audio/voices/{id}/samples/{sid}/audio` | The cleaned WAV (speech 24 kHz, singing 44.1 kHz, mono) |
| PATCH | `/v1/audio/voices/{id}/samples/{sid}` | `keep` (true/false), `kind` (the file is converted to the other rate), `task` |
| DELETE | `/v1/audio/voices/{id}/samples/{sid}` | `{id, object: "voice.sample", deleted: true}` |
| POST | `/v1/audio/voices/{id}/train` | `{steps?: "auto" or 50..5000, use?: "all" (default) or "singing" or "speech"}`: a voice model, Seed-VC fine-tuned on the kept recordings (a job of kind `voice`, op `finetune` on the `music-voice` pool model). 202 `{job_id, status, voice, model}`. Needs `train_min_seconds` (60) of kept audio (422 `param: use`); one at a time per voice (409); 503 without the music-voice worker. With `target: "speech"`: the [speech model](VOICE-PROFILES.md#speech-models) instead (a Chatterbox LoRA, op `finetune_speech` on the `voice` pool model; `steps` "auto" or 20..5000; needs 60 s of kept speech), 202 `{job_id, status, voice, speech_model}` |
| DELETE | `/v1/audio/voices/{id}/model` | Forget the trained model (cancels a training that is running); `?target=speech` the speech model |
| POST | `/v1/audio/voices/scripts` | `{minutes?: 1..20 (5), style?: mixed\|conversation\|narration\|expressive, topic?, language?, model?}`: a reading script written by the chat model, `{lines: [{text, note}], seconds, model}` |

A sample: `id` (`s` + 8 hex), `kind`, `task`, `keep`, `seconds`, `transcript`, `language`, `expected_text`, `wer`,
`status` (`ready`, `unchecked`), `quality` (`score` 0..1, `snr_db`, `noise_db`, `clipping` (share of full-scale
samples), `peak_db`, `loudness_db`, `seconds`, `voiced_seconds`, `denoised`, `trimmed_seconds`, `issues`: `{code,
level: warn|bad, message}` with codes `too_short`, `too_long`, `clipping`, `noisy`, `quiet`, `silent`, `mismatch`,
`no_pitch`, `no_speech`), `pitch` (`median_hz`, `low_hz`, `high_hz`, `histogram`: `[midi, seconds]`), `source`,
`created_at`, `audio_url`. A sample with a `bad` issue is stored but not kept unless `keep: true` is sent.

`range`: `lowest_midi`/`highest_midi` (and `_note`, e.g. `B3`, `F#5`), `tessitura_low_midi`/`tessitura_high_midi` (the
15th to 85th percentile of the time sung), `center_midi`, `voice_type` (`bass`, `baritone`, `tenor`, `alto`,
`soprano`), `source` (`singing`, `speech`, `combined`), `estimated` (true when guessed from speech only),
`singing_seconds`, `speech_seconds`, `histogram`. `model`: `state` (`none`, `training`, `ready`, `failed`), `job_id`,
`trained_at`, `steps`, `audio_seconds`, `samples`, `stale` (recordings changed since), `error`, `used_for`
(`["singing"]`).

What the profile changes: speech requests send every kept speech recording (`references`, at most 40 clips / 300 s,
best first) to the engine: Chatterbox averages its two speaker embeddings over them and takes its prompt from the most
typical clip; CosyVoice clones zero-shot from the most typical clip of 3 to 15 s with its transcript and the mean
speaker embedding (the job's `params.references` counts them). Songs sung in the voice (`singer_voice`,
`/v1/music/voice`) use the sung reference (`<id>.sung.wav`, the best singing up to 25 s), the trained model with the
mean style of the sung clips when there is one, and the range: with `pitch: "auto"` the song's vocal line is moved to
sit in it (`voice_key_match` / `key_match`: `auto` = whole octaves when the line then fits, else the whole song moves
with the backing track transposed by Rubber Band; `octave`; `song`; `off`). A song asked for with a measured range
also gets that voice type as its singer words when `voice_range` / `vocal` are left on auto. Audit actions
`voice.sample.add`, `voice.sample.update`, `voice.sample.delete`, `voice.train`, `voice.model.delete`. Limits
(`generators.voices.profiles`): `max_samples` (60) per voice, `samples_per_hour` (120) per owner, `max_upload_mb`
(40). Incognito: adding recordings and training are refused (the profile is stored by design).

```sh
V=$(curl -s $MOONPIE_URL/v1/audio/voices/profiles -H "Authorization: Bearer $MOONPIE_API_KEY" -H 'Content-Type: application/json'   -d '{"name": "Me", "consent": true}' | jq -r .id)
curl -s $MOONPIE_URL/v1/audio/voices/$V/samples -H "Authorization: Bearer $MOONPIE_API_KEY"   -F kind=speech -F task=read -F "expected_text=The birch canoe slid on the smooth planks." -F file=@line1.wav
curl -s $MOONPIE_URL/v1/audio/voices/$V/samples -H "Authorization: Bearer $MOONPIE_API_KEY" -F kind=singing -F task=scale -F file=@scale.wav
curl -s $MOONPIE_URL/v1/audio/voices/$V/profile -H "Authorization: Bearer $MOONPIE_API_KEY" | jq '.range, .readiness'
curl -s $MOONPIE_URL/v1/audio/voices/$V/train -H "Authorization: Bearer $MOONPIE_API_KEY" -H 'Content-Type: application/json' -d '{}'   # 202 {"job_id": "tts_..."}
```

**Streamed speech** (`stream_format: "sse"` on `POST /v1/audio/speech`, OpenAI's event format). The answer is
`text/event-stream` (header `X-MoonPie-Job`). The voice worker sends each part of the text the moment it is spoken
(its speech op with `stream_pcm`), and the server encodes the parts into `response_format` on the fly with one ffmpeg
process, so the deltas joined together are one valid file (raw `pcm` at 24 kHz passes through untouched):

| Event (`event:` and `data.type`) | Data |
|---|---|
| `speech.audio.delta` | `audio` (base64 bytes of the file, in order), `format`, `sample_rate`, `part`, `parts` |
| `speech.audio.done` | `job_id`, `seed`, `duration_s`, `streamed` (false: the audio was sent whole at the end, e.g. no ffmpeg on the server), `usage` (`input_tokens` estimated as characters / 4) |
| `error` | `error: {message, type, code}` when the job fails after the stream opened |

A request with a mistake is answered 400 before the stream opens, as usual. Streamed parts skip loudness
normalisation and silence trimming (they need the whole take); the job's own file has them. The parts are spoken in
order by one replica (not shared out with `voice_split_helpers`). Comment lines (`: waiting`) keep the connection alive
while a model loads. To play as it comes, ask for `response_format: "pcm"` (mono 16-bit, 24 kHz).

**Scripts and long narrations** (`POST /v1/audio/narrations`, Moon-Pie shape, scope `voice`). One recording from a
text of up to 100,000 characters, or from a script where lines switch voices, made as a background job: 202 with the
job (`GET /v1/jobs/{id}`, `/events`, `/cancel`; the file is `result_url`). The body is a speech request (every field
above is a default for every speaker) plus:

| Field | Range, default | Notes |
|---|---|---|
| `input` | 1..100,000 characters | The text or the script. Speech markup works inside lines |
| `script` | false | true: read speaker switches. A line `[voice:Name]` (alone, or before words) switches to Name until the next switch; `[voice]` goes back to the narrator; a line starting `Name:` (1 to 4 capitalised words and a colon) is said by Name, and so are the lines after it; `Narrator:` is the narrator; lines starting `#` are notes. At most 12 speakers |
| `cast` | `{name: voice}` or `{name: {voice, ...settings}}` | The voice of each speaker (names compare case-insensitively): a built-in id, an OpenAI name, or one of the caller's `v…` clones / `b…` blends. An object also sets that speaker's own engine, preset, emotion, speed... (null clears a default). `Narrator` (or no entry) uses the top-level `voice`. Output fields (`response_format`, `sample_rate`, `normalize`, `loudness_lufs`, `trim_silence`) are for the whole recording only: 400 in a cast entry |
| `gap_ms` | 0..3000, 350 | Pause when the speaker changes and between paragraphs |
| `name` | at most 80 characters | Library name of the job |
| `response_format`, `sample_rate`, `normalize`, `loudness_lufs`, `trim_silence` | as above | Applied once, to the joined recording (trim: the very start and end) |

How it is made: lines of one speaker in a row are joined and cut at sentence ends into parts of at most 3,500
characters (at most 200 parts); each part is an ordinary speech job (hidden, `parent_id` = the narration, a WAV at
24 kHz), two in flight at a time, and a long Chatterbox part still shares its sentences across replicas
(`voice_split_helpers`); then the server joins them with the pauses and encodes the file (ffmpeg). Every speaker is
checked before anything is queued: a bad cast entry is 400 with `param: "cast.<Name>"` (or `cast.<Name>.<field>`), a
voice the caller may not use is 400 `param: "cast.<Name>"`, an engine that is not installed is 503. The job object
carries `narration`: `{script, speakers, parts: [{n, speaker, preview, characters, state, job_id}]}`, so a client can
show (and fetch, `GET /v1/jobs/{job_id}/result`) each part as it is spoken; the parts are deleted once the narration's
file is made. A part that fails fails the narration (the others are cancelled); cancelling the narration cancels its
parts. It counts once against a key's daily job quota; usage is the seconds of the joined file. Incognito works as for
any job.

```sh
curl -s $MOONPIE_URL/v1/audio/speech -H "Authorization: Bearer $MOONPIE_API_KEY" -H 'Content-Type: application/json' \
  -d '{"input": "A long paragraph...", "response_format": "pcm", "stream_format": "sse"}' -N   # speech.audio.delta ... speech.audio.done
curl -s $MOONPIE_URL/v1/audio/narrations -H "Authorization: Bearer $MOONPIE_API_KEY" -H 'Content-Type: application/json' \
  -d '{"input": "The rain stopped.\nAva: Did you hear that?\nBen: Hear what?", "script": true,
       "cast": {"Ava": "af_bella", "Ben": {"voice": "am_adam", "preset": "calm"}}, "voice": "bf_emma"}'   # 202 {"id": "tts_...", "narration": {...}}
```

```sh
curl -s $MOONPIE_URL/v1/audio/voices -H "Authorization: Bearer $MOONPIE_API_KEY" \
  -F name=Narrator -F consent=true -F file=@me.wav                 # 201 {"id": "v1a2b3c4d", "seconds": 14.2, ...}
curl -s $MOONPIE_URL/v1/audio/speech -H "Authorization: Bearer $MOONPIE_API_KEY" -H 'Content-Type: application/json' \
  -d '{"input": "Wait for it [pause 800ms] now!", "voice": "v1a2b3c4d", "preset": "dramatic", "seed": 7}' -o line.mp3 -D -
```

### Speech to text

`POST /v1/audio/transcriptions`, scope `voice`, on `F` and `P`. The OpenAI call, so OpenAI SDKs work with
`client.audio.transcriptions.create(...)`. It runs on the voice worker's listening model (faster-whisper
large-v3-turbo, the `stt` op that also turns channel voice notes into text), so it needs `generators.voice_model`
installed; otherwise 503 `model_unavailable`.

| Field | Meaning |
|---|---|
| `file` | The recording: a multipart file part (JSON callers may send base64 or a `data:` URL). Any audio ffmpeg can read (WebM, Ogg, MP3, M4A, WAV, FLAC). At most 25 MiB; larger is 413 |
| `model` | Accepted (`whisper-1`, ...) and ignored: the server's listening model is used |
| `language` | A Whisper language code (`en`, `fr`, ...). Left out, the language is detected. Not a known code: 400 with `param: "language"` |
| `response_format` | `json` (default): `{"text": "..."}`. `text`: the text alone, as `text/plain`. `verbose_json`: `task`, `language` (detected or given), `duration` (seconds of speech), `text`, `segments` (one segment for the whole clip; there are no word or segment timings), and `moonpie.tone` (how it was said: loudness, pitch, end rise). `srt` and `vtt` are refused with 400 |
| `prompt`, `temperature`, `timestamp_granularities` | Accepted and ignored |

The job is hidden and deleted as soon as the answer is sent: neither the recording nor the text stays on the server.
Closing the connection cancels it. Under 0.2 s of audio, or nothing but silence, answers an empty `text`. Errors are
OpenAI shaped. The web chat's mic button uses this route (dictation), and its speaker button reads an answer aloud
with `/v1/audio/speech` and deletes that speech job once the audio has arrived.

```sh
curl -s $MOONPIE_URL/v1/audio/transcriptions -H "Authorization: Bearer $MOONPIE_API_KEY" \
  -F file=@note.webm -F language=en                                 # {"text": "what is two plus two"}
```

### Translate

Scope `voice` (speech clips) or `sound` (songs): either opens the routes, and the job's own kind decides. On `F`, `P`.
A finished clip or song made again in another language, as a new job with `parent_id` the original (the original is
never changed). A guide, the language list of every model and the go-betweens: [TRANSLATE.md](TRANSLATE.md). Types:
`packages/shared/src/translate.ts`.

| Method | Path | What it does |
|---|---|---|
| GET | `/v1/translate/languages` | Every model's languages for translation (`models[]`: `id`, `kind` `speech` or `song`, `label`, `languages`, `language_names`, `clones`, `source`, `installed`) |
| POST | `/v1/translate/text` | The translation step alone (scope `voice`, `sound` or `avatar`; sent `text` or `segments` also need `llm`, a `job_id` does not): `{"language", "text" \| "segments" \| "job_id", "from"?, "kind"? (`speech`, `video`, `song`), "style"?}`. `segments` (`[{start, end, text, speaker?}]`, at most 2000) come back with the same timing, each line translated to fit its time. Answers `language`, `source_language`, `source_text`, `text`, `segments`, `lines` (songs), `model` |
| GET | `/v1/jobs/{id}/translate` | What this clip or song can become: `translatable` (false with a `reason` for an instrumental), `source_engine`, `source_language`, `source_text`, `targets[]` (`language`, `name`, `engine`, `engine_label`, `mode` for songs, `go_between`, `note`) and, for songs, `modes` (`cover`, `fresh`) |
| POST | `/v1/jobs/{id}/translate/preview` | `{"language", "engine"?, "mode"?}`: the translation to read and edit, nothing made: `source_text`, `text`, for songs `lines[]` (`tag`, or `sung`, `literal`, `syllables_source`, `syllables`), `target`, `model`. Waits for the language model (and a transcription when the clip has no text) |
| POST | `/v1/jobs/{id}/translate` | Make it: `language` (required), `engine`, `mode` (songs), `text` (the reviewed translation: made as given, no language model), `strength` (cover, 0 to 1, default 0.5), `name` (default "<name> (<Language>)"), `callback_url`. 202 with `jobs` like the create routes |

The new job is created at once (every check answers the request: engine installed, voice yours, quota), then
prepared (`message` "transcribing the original", "translating into Spanish"), then spoken or sung by its worker. Its
`params` carry `translated_from` and `translation` (`from`, `language`, `engine`, `go_between`, `note`, `model`, the
song `lines`). Errors: 404 for a job that is not yours, 409 while it is not finished, 422 with `param: "language"`
when nothing installed can do the language, 422 for an instrumental, an already-in-that-language request or a `text`
over 4096 (speech) / 8000 (lyrics) characters.

```sh
curl -s $MOONPIE_URL/v1/jobs/tts_abc/translate -H "Authorization: Bearer $MOONPIE_API_KEY"          # targets
curl -s $MOONPIE_URL/v1/jobs/tts_abc/translate -H "Authorization: Bearer $MOONPIE_API_KEY" \
  -H 'Content-Type: application/json' -d '{"language": "es"}'                                       # 202 {"jobs": [...]}
curl -s $MOONPIE_URL/v1/jobs/mus_abc/translate/preview -H "Authorization: Bearer $MOONPIE_API_KEY" \
  -H 'Content-Type: application/json' -d '{"language": "fr", "mode": "cover"}'                       # lyrics to edit
```

### Taste Test

Scope `llm`, `voice` or `sound` (any one opens the routes; a round needs the scope of what it tastes: `llm` for chat
models, `voice` for voice engines, `sound` for sound and song engines). On `F`, `P`. Blind tastings between models:
one prompt, two to four contestants, answers labelled A, B, C with the contestants hidden until the vote, and a
rating per account, task and contestant. Guide: [TASTE-TEST.md](TASTE-TEST.md). Types and the rating maths:
`packages/shared/src/taste.ts`.

| Method | Path | What it does |
|---|---|---|
| GET | `/v1/taste/contestants` | `?kind=chat\|speech\|sound\|music`: who can take part for this caller (`id`, `label`, `loaded`, `night_only`, `base`), with `max_contestants` |
| POST | `/v1/taste/rounds` | `{"prompt", "kind"? (default `chat`), "contestants"? (2 to 4 ids; absent: the server picks), "task"?}`. 202 with the round and `Location`; 409 with fewer than two usable contestants, 429 with too many rounds still being answered, 422 for an incognito request (a vote is stored) |
| GET | `/v1/taste/rounds` | `?state=waiting\|voted&limit=`: the caller's rounds, newest first, and `waiting` (rounds ready for a vote) |
| GET | `/v1/taste/rounds/{id}` | The round: `state` (`running`, `ready`, `voted`, `failed`), `task`, `origin` (`you`, `retaste`), `answers[]` (`label`, `state`, `text` or `media`; `contestant`, `contestant_label`, `seconds`, `tokens_per_s`, `delta`, `rating` are null until voted) |
| POST | `/v1/taste/rounds/{id}/vote` | `{"pick": "B" \| "tie", "task"?}`: needs two answers; 409 when voted already. Answers the round with the contestants revealed |
| POST | `/v1/taste/rounds/{id}/keep` | `{"label"}` after the vote: an audio answer becomes an ordinary Library job (`kept_job_id`) |
| GET | `/v1/taste/rounds/{id}/media/{label}` | The audio of an answer (speech, sound, music) |
| DELETE | `/v1/taste/rounds/{id}` | Delete the round and its audio that was not kept; ratings stay |
| GET | `/v1/taste/leaderboard` | `boards[]` per task (`task`, `kind`, `label`, `votes`, `rows[]` with `contestant`, `label`, `rating`, `rounds`, `wins`, `ties`, `losses`, `margin`, `confidence`), `votes`, `waiting` |
| POST | `/v1/taste/retaste` | `{"model", "prompts"?}`: replay the caller's voted prompts for a chat model against their favourites, in the `batch` class. 202 with `rounds`; 409 when nothing was voted on yet |

Chat contestants are asked through the gateway as the caller (their quota and class; `route` `/v1/taste/rounds` in the
request log). Voice, sound and song contestants are jobs of the caller, hidden from the Library until kept. 503 when
`generators.taste_test.enabled` is off.

```sh
curl -s $MOONPIE_URL/v1/taste/rounds -H "Authorization: Bearer $MOONPIE_API_KEY" \
  -H 'Content-Type: application/json' -d '{"prompt": "Open a ghost story in three sentences"}'      # 202 {"id": "tst_…"}
curl -s $MOONPIE_URL/v1/taste/rounds/tst_abc -H "Authorization: Bearer $MOONPIE_API_KEY"            # poll until "ready"
curl -s $MOONPIE_URL/v1/taste/rounds/tst_abc/vote -H "Authorization: Bearer $MOONPIE_API_KEY" \
  -H 'Content-Type: application/json' -d '{"pick": "B"}'                                            # names revealed
```

### Library Brain

Any generator scope (`images`, `3d`, `sound`, `video`, `avatar`, `voice`); each call reads the caller's own Library,
kind by kind as its scopes allow. On `F`, `P`. Search by description over descriptions and tags a model wrote in idle
moments, plus prompts, names, words and the caller's tags. Guide: [LIBRARY-BRAIN.md](LIBRARY-BRAIN.md). Types and the
pure logic: `packages/shared/src/library-brain.ts`.

| Method | Path | What it does |
|---|---|---|
| GET | `/v1/library/brain/status` | `enabled`, `mine`, `weekly_reel`, `total`, `looked`, `failed`, `state` (`indexing`, `idle`, `waiting`, `off`), `note`, `model`, `model_loaded`, `meaning`, `tags[]` (`tag`, `count`) |
| PATCH | `/v1/library/brain/prefs` | `{"mine"?: bool, "weekly_reel"?: bool}`: the account's own switches. Answers the status |
| GET | `/v1/library/brain/search` | `?q=&kind=&limit=` (limit 1 to 100, default 40): `results[]` (`job`: the Library job object with `tags` and `collections`; `item`; `why` `{kind, text}`; `score`), `total`, `kinds`, `mode` (`words`, or `meaning` with an embeddings model) |
| GET | `/v1/library/brain/items/{id}` | `state` (`waiting`, `looked`, `failed`), `description`, `description_by` (`model`, `you`), `source`, `auto_tags`, `heard`, `model`, `looked_at`, `error` |
| GET | `/v1/library/brain/items/{id}/similar` | `?limit=`: `results[]` like the search, `mode` |
| POST | `/v1/library/brain/items/{id}/look` | Look at it now (a `batch` request of the caller, whether or not the model is loaded). 409 when the account switched looking off, 502 when the model gave nothing |
| PUT, DELETE | `/v1/library/brain/items/{id}/description` | Write `{"description"}` (at most 1000 characters) or clear it; it is then the caller's and never overwritten |
| DELETE | `/v1/library/brain/items/{id}/tags/{tag}` | Remove a tag the indexer added (it is not added to this result again) |
| POST | `/v1/library/brain/items/{id}/tags/{tag}/keep` | Make it one of the caller's own tags |
| GET | `/v1/library/brain/suggestions` | `collections[]` (`key`, `tag`, `name`, `count`, `sample`), `duplicates[]` (`key`, `ids`, `jobs`), `duplicate_count`, `reel` |
| POST | `/v1/library/brain/suggestions/collection` | `{"tag", "name"?}`: 201 with the new collection (as `POST /v1/collections`) |
| POST | `/v1/library/brain/suggestions/dismiss` | `{"key"}` |
| POST | `/v1/library/brain/forget` | Delete every description and tag the indexer wrote for the caller's results: `{"forgotten": n}` |
| GET, POST | `/v1/library/brain/reel` | `state` (`none`, `making`, `ready`, `failed`), `made_at`, `items`, `seconds`, `available`, `error`. POST starts cutting one (202); 409 with fewer than two starred pictures or videos |
| GET | `/v1/library/brain/reel/video` | The reel (MP4); 404 when there is none |

Every route answers 409 to an incognito request (incognito results are never indexed) and 503 when
`generators.library_brain.enabled` is off or the server's SQLite has no FTS5.

```sh
curl -s "$MOONPIE_URL/v1/library/brain/search?q=blue%20robot%20with%20a%20watering%20can" \
  -H "Authorization: Bearer $MOONPIE_API_KEY"                                                       # results with "why"
```

### Cast

Scope `images` (an audition also needs `voice`, a written draft `llm`). On `F`, `P`. Characters with a look, a voice
and a short bio, used across the studios: guide and the character object in [CAST.md](CAST.md). Types:
`packages/shared/src/cast.ts`.

| Method | Path | What it does |
|---|---|---|
| GET | `/v1/cast` | The caller's characters and the shared ones: `{object: "list", data, limit}` |
| POST | `/v1/cast/draft` | `{"description", "style"?}`: a character sheet drafted from one sentence (nothing saved); `source` is `model` or `plain` |
| POST | `/v1/cast` | Create: `name`, `description`, `bio`, `traits[]`, `look`, `style`, `line`, `voice` (`{voice, engine?, preset?, speed?}`), `real_person`, `consent`, `shared`, `draw` (`"sheet"`, `"portrait"` or false). 201 |
| GET, PATCH, DELETE | `/v1/cast/{id}` | Read, change (also `pictures: {slot: image job id \| null}`) or delete a character |
| POST | `/v1/cast/{id}/duplicate` | A copy the caller owns. 201 |
| POST | `/v1/cast/{id}/pictures` | Draw pictures of the sheet: `{"slots"?: ["portrait", "side", "back", "full"]}`. 202 with `character` and `jobs` |
| GET | `/v1/cast/{id}/pictures/{slot}` | The picture (PNG) |
| POST | `/v1/cast/{id}/audition` | `{"text"?}`: the character speaks. 202 with a speech job |

Errors: 404 for a character that is neither the caller's nor shared, 403 when changing a shared one, 409 at the
limit (`generators.cast.max_per_owner`) or for a view before the portrait, 422 with `param` (`consent` when a real
person or a cloned voice lacks the right-to-use confirmation).

### Showrunner (films)

Scope `video` (narration also needs `voice`, score and sounds `sound`, pictures `images`, a written storyboard
`llm`). On `F`, `P`. A premise becomes a storyboard, then a narrated film: guide and the film object in
[SHOWRUNNER.md](SHOWRUNNER.md). Types: `packages/shared/src/showrunner.ts`.

| Method | Path | What it does |
|---|---|---|
| GET | `/v1/films` | The caller's films (summaries): `{object: "list", data, limit}` |
| POST | `/v1/films` | Create: `premise`, `title`, `length` (30, 60, 120), `style`, `score`, `mode` (`film`, `animatic`), `aspect`, `resolution`, `cast[]`, `narrator`, `pictures`. 201 with `status: "writing"` |
| GET, PATCH, DELETE | `/v1/films/{id}` | Read; change the storyboard (`shots`, `title`, `style`, `score`, `cast`, `narrator`, `mode`, `aspect`, `resolution`) or the timeline (`mix`, a shot's `hold`, `offset`, `take`); delete |
| POST | `/v1/films/{id}/storyboard` | Write the storyboard again (`premise`, `length`) |
| POST | `/v1/films/{id}/roll` | Make the film, now or at `start_at`. 202. Every job it starts runs in the `batch` class |
| POST | `/v1/films/{id}/cancel` | Stop; what was made is kept |
| POST | `/v1/films/{id}/assemble` | Cut the film again from what there is (ffmpeg, no GPU). 202 |
| POST | `/v1/films/{id}/shots/{shot}/picture`, `.../retake` | Draw the shot's picture again; film the shot again. 202 |
| GET | `/v1/films/{id}/shots/{shot}/picture`, `.../voice`, `.../sound`, `.../takes/{n}`, `/v1/films/{id}/music`, `/v1/films/{id}/subtitles` | The film's own copies of its parts |

`status` is `writing`, `storyboard`, `scheduled`, `filming`, `assembling`, `done`, `failed` or `cancelled`; poll
`GET /v1/films/{id}`. The finished film is `cut.job_id`, an ordinary `video` job (`GET /v1/jobs/{id}/video`). Errors:
404 for a film that is not the caller's, 409 for a storyboard change or a second roll while the film is made, 422 with
`param` for a bad field, 503 when moving shots are asked for and the video model is not installed.

### Foley and lyric videos

Two ways to make a new video from something you already have. Both answer 202 with a `video` job whose `parent_id`
is the source; the source is never changed. All on `F`, `P`.

| Method | Path | Scope | What it does |
|---|---|---|---|
| GET | `/v1/jobs/{id}/foley` | `video` | What can be done with this video: engines, the vision model, the kept proposal, its sounded versions, and the cue sheet of a sounded clip |
| POST | `/v1/jobs/{id}/foley/cues` | `video` | The vision model reads a few frames and proposes a cue sheet (`saw`, `cues`). Nothing is made; `"refresh": true` looks again |
| POST | `/v1/jobs/{id}/foley` | `video` and `sound` | Make the ticked `cues` with the sound engines and mix them under the clip. On a sounded clip, unchanged cues keep their sound: only cues marked `redo` or changed are made again ([FOLEY.md](FOLEY.md)) |
| GET | `/v1/music/{id}/lyric-video` | `sound` | What a song can become: styles, shapes, fonts, its timed `lines`, the sections of a music video, the videos already made |
| POST | `/v1/music/{id}/lyric-video/lines` | `sound` | Listen to a song without timed lyrics (faster-whisper) and keep the timed lines with it |
| POST | `/v1/music/{id}/lyric-video` | `sound` (a music video: `images` and `video` too) | Render a `karaoke`, `visualiser` or `music_video` video, `tall`, `square` or `wide` ([LYRIC-VIDEO.md](LYRIC-VIDEO.md)) |

## Monitor

Scope `monitor:read` (a signed-in user of any role has it). Profile `F` only, `/metrics` included: a `public-api`
listener serves no monitor route.

| Method | Path | Returns |
|---|---|---|
| GET | `/api/monitor/snapshot` | Everything current: `gpus`, `host`, `power`, `llm`, `queues`, `pool`, `generators`, `services`, `tunnel`, `fleet`, `auth`, `errors`, `alerts`, `health` |
| GET | `/api/monitor/stream` (`?full=1`) | SSE: `snapshot`, then `fast` and `slow` frames, `alert`. Counts as an [open stream](#open-streams) |
| GET | `/api/monitor/catalogue` | Every metric with unit, description and labels |
| GET | `/api/monitor/series?metric=a,b&labels=gpu=0&from=&to=&step=` | Time series. `from` / `to`: epoch seconds or relative (`-15m`, `-6h`, `-7d`); `step`: `30s`, `5m`, `1h` |
| GET | `/api/monitor/usage?range=1h\|24h\|7d\|30d&group=key\|model\|kind` | Usage totals and rows |
| GET | `/api/monitor/requests?limit=&before=&key_id=&model=&route=&class=&status=ok\|error&bodies=1` | The request log. `bodies=1` needs `admin` and `settings.logging.store_bodies` |
| GET | `/api/monitor/switches?since=&limit=` | Pool loads, unloads and evictions |
| GET | `/api/monitor/lifetime` | Lifetime tokens, jobs, energy and the savings estimate |
| GET | `/api/monitor/audit?limit=&before=&action=&actor=` | The audit log |
| GET | `/api/monitor/alerts` | `firing`, `history`, `rules`, `webhook_configured` |
| GET | `/api/monitor/storage` | `MonitorStorage`: `filesystems` (space, inodes, drives and RAID underneath, 14-day trend, and `usage`, what the last folder scan found), `drives` (model, type, temperature, busy time, rates), `scan`. Folder names and file paths (`usage.tree`, `usage.largest`) are null without `admin`. Starts a scan when the last one is older than `monitor.storage_scan_hours` |
| POST | `/api/monitor/storage/scan` | Needs `admin`. Starts a folder scan now (nothing happens when one is running) and answers as the GET does |
| GET | `/metrics` | Prometheus text 0.0.4 (`moonpie_*`) |

```
$ curl -s "$MOONPIE_URL/api/monitor/series?metric=host.cpu_pct&from=-5m&step=30s" -H "Authorization: Bearer $ADMIN_KEY"
{"from":1795444800,"to":1795445118.561,"step_s":30,"tier":"raw","times":[1795444800,1795444830,...],
 "series":[{"metric":"host.cpu_pct","labels":{},"key":"host.cpu_pct","unit":"%","avg":[null,...,4.14,4.34,5.025],"min":[...],"max":[...]}]}

$ curl -s "$MOONPIE_URL/api/monitor/requests?limit=1" -H "Authorization: Bearer $ADMIN_KEY"
{"requests":[{"id":"req_zm2qktip0haw9c4ejg50","time":1795445100.389,"key_id":"vgd7ecm8","user_id":null,"model":"small",
 "route":"/v1/decide","kind":"llm","class":"standard","status":200,"stream":false,"queue_wait_ms":1,"ttft_ms":198.969,
 "duration_ms":1645,"prompt_tokens":230,"cached_tokens":0,"output_tokens":93,"tokens_per_s":77.7,"finish_reason":"stop",
 "error":null,"replica":"small@external","batch_id":null,"key_name":"laptop","user_name":null}],
 "next_before":1795445100.389,"bodies_logged":false,"totals":{...}}

$ curl -s $MOONPIE_URL/metrics -H "Authorization: Bearer $ADMIN_KEY" | head -3
# HELP moonpie_host_cpu_pct CPU busy time, all threads (%)
# TYPE moonpie_host_cpu_pct gauge
moonpie_host_cpu_pct 13.9
```

The stream format and the metric catalogue are described in `apps/server/src/monitor/README.md`;
[OPERATIONS.md](OPERATIONS.md#reading-the-monitor) explains how to read them.

### Swarm sizing

| Route | Scope | Profiles | |
|---|---|---|---|
| `GET /api/llm/capacity` | `llm` | `full`, `public-api` | Per model: replicas, slots (total, busy, free), queue, how many replicas the pool could add now and at most, parallel sessions now and at most, context per slot and per request, KV settings, a status per GPU; plus the caller's swarm limit |
| `GET /api/llm/swarms` | `llm` | `full`, `public-api` | The caller's active swarms |

Request headers on generation routes: `X-MoonPie-Swarm: <id>` (1-64 of `A-Za-z0-9._:-`) and
`X-MoonPie-Swarm-Size: <n>` mark a request as part of a swarm; the pool scales the model out for the announced
sessions ahead of the queue ([SWARM.md](SWARM.md)). A malformed value answers 400. A request whose input is clearly
longer than the model takes per request answers 400 `context_length_exceeded` (or goes to the model's
`long_context_model`, with `X-MoonPie-Routed-Model` naming it); llama-server's own context refusal is mapped to the
same code. `/v1/models` entries have `max_context_length` beside `context_length`, and `engine`: what runs the model
(`llama.cpp`, `ninfer` or `external`; a LoRA model reports `llama.cpp`, its base model's engine).

Agents: `POST /api/projects/{id}/sessions` takes `type`, `swarm`, `orchestrator_model`, `worker_model`;
`POST /api/sessions/{id}/workers/{worker}/messages` (scope `agents`) writes to one worker of an orchestrator or
swarm session.

## Watchdog

Health checks, incidents and notifications ([WATCHDOG.md](WATCHDOG.md)). Profile `F` only. Types in
`packages/shared/src/watchdog.ts`.

| Method | Path | Auth | Returns |
|---|---|---|---|
| GET | `/api/watchdog/status` | `monitor:read` | `WatchdogStatus`: every check with its state (`ok`, `pending`, `firing`, `muted`, `off`), open incidents, quiet hours, channels with what keeps each from sending, mutes, and the probes (public URL, tunnel, network, database, certificates, Xid) |
| POST | `/api/watchdog/run` | `admin` | Probe now and evaluate the rules; answers the status |
| GET | `/api/watchdog/incidents?state=open\|resolved&limit=&before=` | `monitor:read` | `{ incidents, next_before }`, newest first, without excerpts |
| GET | `/api/watchdog/incidents/<id>` | `monitor:read` | One `WatchdogIncident`: cause, action, excerpts, request ids, deliveries |
| POST | `/api/watchdog/incidents/<id>/ack` | `admin` | Acknowledge: no more reminders |
| GET, POST | `/api/watchdog/mutes` | `monitor:read`, `admin` | The mutes; `POST {"id": "<rule or alert id>", "minutes": 60}` (`null`: until unmuted) |
| DELETE | `/api/watchdog/mutes/<id>` | `admin` | Unmute |
| POST | `/api/watchdog/test` | `admin` | `{"channel": "email"}` (or none for all): send a test; `{ results: { <channel>: "sent" \| "failed: ..." \| "skipped: ..." } }` |
| GET | `/api/watchdog/events` | `monitor:read` | SSE, `event: notification` with a `WatchdogEvent`; what the desktop app and the web UI listen to. Counts as an [open stream](#open-streams) |
| GET, POST | `/api/watchdog/push` | owner session | The push topic: `{ enabled, topic, server, url }`; `POST` makes a new topic |
| GET | `/api/watchdog/bandwidth` | `admin` | `BandwidthStatus`: the download cap, connections and current rate |
| GET | `/ntfy/<topic>/json`, `/ntfy/<topic>/sse` | the topic name | The push topic for the ntfy app (`?poll=1`, `?since=`); 404 while push is off or for any other name |

```
$ curl -s "$MOONPIE_URL/api/watchdog/incidents?limit=1" -H "Authorization: Bearer $ADMIN_KEY"
{"incidents":[{"id":"inc_4m1x...","alert_id":"public_unreachable:strata.example.com","rule":"public_unreachable",
 "severity":"critical","state":"resolved","title":"Public address not reachable",
 "message":"https://strata.example.com/health failed 3 checks in a row: Cloudflare answered 502: ...",
 "cause":"The internet line was saturated (99 % of capacity): ... python3 hf download (pid 31337, 66 connections) ...",
 "action":"Pause or cap the download that fills the line ...","opened_at":1795996770,"resolved_at":1795997790,
 "acknowledged_at":null,"acknowledged_by":null,"request_ids":[],"deliveries":[{"channel":"email","event":"firing",
 "at":1795996770,"result":"sent"}, ...],"details":{...}}],"next_before":1795996770}
```

The `json` webhook format posts the same `WatchdogEvent` the stream sends:
`{ event, time, host, severity, title, body, incident, link }`.

## Pool admin

Profile `F`. See [GPU-POOL.md](GPU-POOL.md) for what the scheduler does.

| Method | Path | Scope | Notes |
|---|---|---|---|
| GET | `/api/pool` | `monitor:read` | Snapshot: `gpus`, `replicas`, `llm_replicas`, `queues`, `llm_queues`, `leases`, `models`, `switches`, `decisions`, `decision_log`, `host`, `problems`, `tunables` |
| GET | `/api/pool/switches?limit=` | `monitor:read` | The switch log, newest first |
| GET | `/api/pool/events` | `monitor:read` | SSE: `snapshot`, then `switch`, `replica`, `decisions` |
| POST | `/api/pool/models/{id}/load` | `admin` | Pin: load and keep loaded. Clears an unhealthy mark |
| POST | `/api/pool/models/{id}/unload` | `admin` | Unpin and unload once idle |
| POST | `/api/pool/gpus/{n}/drain` | `admin` | Empty a GPU and place nothing there. Kept across restarts |
| POST | `/api/pool/gpus/{n}/resume` | `admin` | Undo a drain |
| PATCH | `/api/pool/models/{id}` | `admin` | A generator model: any field of `pool.models.<id>`. An LLM: `home`, `vram_mb`, `host_ram_mb`, `min_replicas`, `max_replicas`, `idle_ttl_s`, `eligible`, `priority` |
| PATCH | `/api/pool` | `admin` | The tunables, by their `config.pool` names: `tick_ms`, `min_residency_s`, `max_service_s`, `host_ram_reserve_mb`, `scale_in_idle_s`, `scale_out_wait_s`, `min_yield_idle_s`, `min_return_idle_s`, `warm_start_delay_s`, `wait_free_s`, `vram_slack_mb`, `park_ttl_s`, `load_retry` (`{max_failures, backoff_s, avoid_gpu_s, unhealthy_retry_s}`), and `externals`. Answers `{"ok", "tunables"}` |

All of them write `config.json`.

**Model install health** (owner/admin, profile `F`; they change nothing in `config.json`). Is each model worker
installed, and does its self-check pass? A self-check runs `<python> workers/<id>/worker.py --self-check
--allow-no-cuda` as a short child process with no GPU visible (`CUDA_VISIBLE_DEVICES=""`), at low CPU priority,
two at a time and stopped after 240 s. It imports the worker's libraries and looks for its files; it never loads a
model. Results are kept in memory until the server restarts. Types: `InstallHealthReport` in
`packages/shared/src/install-health.ts`.

| Method | Path | Scope | Notes |
|---|---|---|---|
| GET | `/api/pool/install-health` | `admin` | Every worker of the checkout (configured ones first, the optional extras last): `install` (Python, entry script, weight files found, `missing` in plain English, `download_bytes`, `installed`), `optional` with `adds`, `configured`, `enabled`, `running`, `last` (the last self-check). Runs nothing |
| POST | `/api/pool/install-health/check` | `admin` | Start the self-check of every worker whose Python and script are there. 202 with the report (`running: true` on the started ones); poll the GET |
| POST | `/api/pool/install-health/{id}/check` | `admin` | Run one worker's self-check and wait for it (up to 240 s); answers the worker's row. 400 for an id that is not `[a-z0-9-]`, 404 for an unknown worker. A second call while one runs joins it |

`last.outcome` is `pass` (exit code 0), `fail` (a required check failed: `checks[]` says which), `timeout`, or
`error` (the Python environment is missing, or the worker printed no report: `error` and `stderr_tail` say why).
A failed `cuda` check is expected and not required here: the check runs without a GPU on purpose.

`tunables` in `GET /api/pool` and in the answer of `PATCH /api/pool` has the snake_case names and the nesting of
`config.pool` (`PoolTunables` in `packages/shared/src/contracts.ts`), so what is read can be sent back:

```json
{"tick_ms": 1000, "min_residency_s": 60, "max_service_s": 300, "host_ram_reserve_mb": 4096, "scale_in_idle_s": 120,
 "scale_out_wait_s": 3, "min_yield_idle_s": 20, "min_return_idle_s": 300, "warm_start_delay_s": 60, "wait_free_s": 180, "vram_slack_mb": 256, "park_ttl_s": 1800,
 "load_retry": {"max_failures": 3, "backoff_s": 30, "avoid_gpu_s": 600, "unhealthy_retry_s": 1800}}
```

(The values are the defaults of the schema in `apps/server/src/pool/config.ts`; this is not a recorded answer.)

```
$ curl -s -X POST $MOONPIE_URL/api/pool/gpus/1/drain -H "Authorization: Bearer $ADMIN_KEY"
{"ok":true,"gpu":1,"draining":true}
$ curl -s -X POST $MOONPIE_URL/api/pool/gpus/1/resume -H "Authorization: Bearer $ADMIN_KEY"
{"ok":true,"gpu":1,"draining":false}
$ curl -s -X PATCH $MOONPIE_URL/api/pool -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' -d '{"max_service_s":240}'
# {"ok":true,"tunables":{...}} in the names above (not run again since the names changed)
$ curl -s -X POST $MOONPIE_URL/api/pool/models/image/load -H "Authorization: Bearer $ADMIN_KEY"     # no such model on the test server
{"error":{"code":"model_not_found","message":"the pool has no model named image"}}
```

### Admin job queue

Profile `F`, scope `admin`. Every generator job the server holds, across all users, and the owner's actions on them
(the web app's **Job queue** page). See [ADMIN-QUEUE.md](ADMIN-QUEUE.md) for the rules.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/admin/queue?owner=me\|all` | `jobs` (running first, then waiting in service order per model), `models`, `totals`, `generated_at`, `owner`, `can_see_all`. Incognito jobs have `label: null`. `owner` (default `me` for a session, `all` for an admin key; [whose jobs](#whose-jobs-a-list-shows)) narrows `jobs` and `totals`; `models` and `accounts` stay server-wide |
| GET | `/api/admin/queue/events?owner=me\|all` | SSE: `snapshot` at once, then on every change and at least every 5 s |
| POST | `/api/admin/queue/{id}/top` | First in its model's line (class becomes `interactive`). `{"ok", "id", "class", "position"}`; 409 when not waiting |
| POST | `/api/admin/queue/{id}/priority` | Body `{"class": "interactive" \| "standard" \| "batch"}`; same answer |
| POST | `/api/admin/queue/{id}/cancel` | Cancel one queued or running job. `{"results": [{"id", "ok", "state", "error"}]}` |
| POST | `/api/admin/queue/cancel` | Body `{"ids": [...]}`, 1 to 200; one result per distinct id |
| POST | `/api/admin/queue/cancel-waiting` | Body `{"model"?, "account"?, "key"?, "user"?, "undo_s"?}` (at least one filter; all given must match; `undo_s` 0 to 60, default 10). Every generator job still waiting that matches is cancelled when the Undo window ends (a job that started meanwhile is left alone). `{"batch", "ids", "cancel_at", "undo_s"}`; 404 when nothing waits. The jobs carry `cancel_at` in the snapshot meanwhile |
| POST | `/api/admin/queue/cancel-waiting/{batch}/undo` | Take it back inside the window: `{"batch", "undone": true, "ids"}`; 404 once it ran |

All four actions are audited (`queue.*`).

### Oven Window

Profile `F`, scope `monitor:read` (every signed-in role has it). The read-only view behind `/oven`
([OVEN-WINDOW](OVEN-WINDOW.md)). Types: `OvenView` in `packages/shared/src/oven.ts`. 404 while
`generators.oven.enabled` is off.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/oven` | `OvenView`: `gpus` (temperature, load, watts, `heat` 0..1, resident `models`, `jobs` running or loading there), `trays` (waiting jobs in queue order), `baking`, `waiting`, `power_w`, `pictures` (the owner's names-only setting) |
| GET | `/api/oven/events` | SSE: an `oven` event with the view at once, then again after every change of the pool or of a job (at most two a second) and every 5 s for the temperatures; `off` when an owner switches the window off |

The caller's own jobs carry `id`, `title` and `message`; jobs of other accounts have `mine: false` and none of the
three (and are left out with `generators.oven.show_others` off). Incognito and hidden jobs are never in the view.

## Pool scenes

Profile `F`, scope `admin` for every route. Named presets of which models stay loaded and which GPUs they prefer,
applied by hand or on a timetable; busy models are never cut off. The whole story: [POOL-SCENES.md](POOL-SCENES.md).
Shapes in `packages/shared/src/pool-scenes.ts`.

| Method | Path | Scope | Notes |
|---|---|---|---|
| GET | `/api/pool/scenes` | `admin` | `{scenes, active, pending, upcoming, restore, zone}` |
| POST | `/api/pool/scenes` | `admin` | Create: `{name, description?, icon?, keep_loaded?, prefer_gpus?, release_others?, timetable?}`. 201 |
| GET, PUT, DELETE | `/api/pool/scenes/{id}` | `admin` | Read, replace, delete |
| GET | `/api/pool/scenes/{id}/preview` | `admin` | The steps applying would take now. Changes nothing |
| POST | `/api/pool/scenes/{id}/apply` | `admin` | Apply now: pin, prefer GPUs, release others (idle now, busy once idle) |
| DELETE | `/api/pool/scenes/pending` | `admin` | Forget the unloads waiting for busy models |

## Model memory and preloading

Profile `F`. What the modes do, the RAM budget and the recommended settings: [OPERATIONS.md](OPERATIONS.md#model-memory-and-preloading).
Shapes: `PreloadStatus`, `PreloadPlan`, `PreloadApplyRequest` in `packages/shared/src/preload.ts`. The settings are
the `preload` section of `PATCH /api/settings`.

| Method | Path | Scope | Notes |
|---|---|---|---|
| GET | `/api/preload` | `monitor:read` | `PreloadStatus`: `ram` (total, available, processes, prompt caches, pinned, model page cache, other cache, other use, free, floor, reserve, headroom, pinnable, tmpfs free), `psi`, `paused_reason`, `pin_dir`, `pin_dir_ok`, `models[]` (setting, mode, rank, size, cached %, pinned, state, progress with MB/s and ETA, last warmed, disk, estimated cold and warm load seconds, files), `load_times[]`, `events[]` |
| POST | `/api/preload/plan` | `admin` | "Preload everything that fits": `{entries: [{id, current, proposed, reason, size_mb, rank}], totals}`. Changes nothing |
| POST | `/api/preload/apply` | `admin` | `{modes: {<id>: "off"\|"warm"\|"pin"\|"default"}, default_mode?, run?: true}`: writes `preload.models` (and `default_mode`), then starts the work. Answers the status |
| PATCH | `/api/preload/models/{id}` | `admin` | `{mode}`. Answers the model's status. 404 for an id that is not an LLM or generator model |
| POST | `/api/preload/models/{id}/run` | `admin` | Warm (or pin, when its mode is pin) now; 202 with the model's status |
| POST | `/api/preload/models/{id}/cancel` | `admin` | Stop that model's work (queued or running). Answers the model's status |
| POST | `/api/preload/cancel` | `admin` | Stop everything. Answers the status |

Every change is in the audit log (`preload.*`). From the integration test (`apps/server/test/preload/routes.test.ts`,
a test server with a 3 MiB fake model), shortened:

```
$ curl -s -X POST $MOONPIE_URL/api/preload/plan -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' -d '{}'
{"entries":[{"id":"tiny","label":"tiny","kind":"llm","rank":1,"size_mb":3,"current":"pin","proposed":"pin","reason":"fits the pin budget (... GB left after it)"}],
 "totals":{"pinned_mb":3,"warm_mb":0,"pin_budget_mb":...,"warm_budget_mb":...,"total_mb":...,"floor_mb":0,"headroom_mb":0,"used_mb":...}}
$ curl -s -X POST $MOONPIE_URL/api/preload/models/tiny/run -H "Authorization: Bearer $ADMIN_KEY"     # 202
$ curl -s -X PATCH $MOONPIE_URL/api/preload/models/tiny -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' -d '{"mode":"warm"}'
{"id":"tiny","setting":"warm","mode":"warm","pinned":false,...}
```

## Thermals

Profile `F`. What is possible on the hardware, the governor and the recommended settings:
[OPERATIONS.md](OPERATIONS.md#thermals-fans-and-quiet-hours). Shapes: `ThermalStatus`, `ThermalOverrideRequest`,
`ThermalBiosStageRequest`, `ThermalRebootRequest`, `THERMAL_ROUTES` in `packages/shared/src/thermal.ts`. Profiles,
quiet hours, governor tunables and the pool hints are the `thermal` section of `PATCH /api/settings`. Every write
goes to the root helper `moonpie-thermal`; when it is not running the BIOS routes answer 503 `upstream_error`.

| Method | Path | Scope | Notes |
|---|---|---|---|
| GET | `/api/thermal` | `monitor:read` | `ThermalStatus`: `helper` (`ok`, `missing`, `stale`, `untrusted`, `error`, `disabled`; its hard limits; `in_sync`), `profile` (active, source `setting`\|`quiet_hours`\|`override`, the override, values, what the helper applied), `quiet_hours` (with `active`, `next_change`, `zone`), `governor`, `gpus[]` (temperatures, power, limit and ceiling, state, throttle reasons, `capped`, `over_target_s`), `fans` (duty, status, redundancy), `bmc_temps[]` (inlet, CPUs, exhaust, PCI zones), `actions[]` (newest first: governor limit changes, profile changes, fail-safes, BIOS), `bios` (current, pending, allowed, `allow_reboot`, `helper_allows_reboot`), `holding_batch`, `profiles` |
| PUT | `/api/thermal/override` | `admin` | `{profile: "quiet"\|"balanced"\|"performance"\|null, minutes?: 1..10080\|null}`. Without minutes the override lasts until the next quiet-hours change (or until cleared when quiet hours are off); `null` clears it. Answers the status. Audited (`thermal.override`) |
| POST | `/api/thermal/bios/refresh` | `admin` | Ask the helper to read `ThermalConfig` again (about a minute through the iLO). Answers the status at once |
| POST | `/api/thermal/bios/stage` | `admin` | `{value: "OptimalCooling"\|"IncreasedCooling"\|"MaxCooling", acknowledge: true}`: the helper writes it to the BIOS pending settings; it applies at the next reboot. 202 with the status. Audited (`thermal.bios.stage`) |
| DELETE | `/api/thermal/bios/stage` | `admin` | Withdraw a staged value (writes the current value back). 202. Audited |
| POST | `/api/thermal/reboot` | `admin` | `{confirm: "reboot the server"}`. 400 for another phrase; 403 `forbidden` unless `thermal.bios.allow_reboot` is on and the helper runs with `--allow-reboot`; 409 `conflict` when no BIOS change is pending; else audited (`thermal.reboot`) and 202 `{accepted: true, pending}`. Refusals are audited as `thermal.reboot.refused` |

```
$ curl -s -X PUT $MOONPIE_URL/api/thermal/override -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
    -d '{"profile":"quiet","minutes":60}' | jq '.profile | {active, source}'
{ "active": "quiet", "source": "override" }
```

(From the route test against the real helper with stand-ins for `nvidia-smi` and `ilorest`, apps/server/test/thermal/routes.test.ts.)

Monitor metrics (`GET /api/monitor/catalogue`, source `thermal`): `thermal.limit_w{gpu}`, `thermal.ceiling_w{gpu}`,
`thermal.capped{gpu}`, `thermal.fan_pct{fan}`. Alert rules: `thermal_throttled_despite_governor`,
`thermal_gpu_over_target`, `fan_failed`, `thermal_helper_down`.

## Auth, users and keys

Profile `F` only, except `GET /api/auth/whoami`, which is also on `P`.

### Who am I

`GET /api/auth/whoami` answers any valid API key or session, whatever its scopes, with what the credential is and
may do. Profiles `F`, `P`. It never returns the secret, its hash, the CSRF token or the session id.

| Field | Meaning |
|---|---|
| `kind` | `key` or `session` |
| `id`, `name` | The key id (`<id8>`) and name, or the user id and username |
| `role` | `owner`, `operator` or `viewer`; null for a key |
| `scopes` | What it may call. `admin` implies every other scope |
| `priority` | The highest queue class its requests get |
| `models` | Model allow-list; empty = every model |
| `limits` | `{rpm, tpm, max_concurrent, monthly_token_quota, daily_job_quota}`; 0 = unlimited |
| `usage` | `{month_tokens, day_jobs}`: what counts against the quotas right now |
| `ip_allow`, `expires_at`, `legacy` | As on the key |
| `policy` | Caps the server puts on this credential beyond its scopes, by area. `policy.agents` (when the server runs agents): `max_mode`, `default_mode`, `max_turns`, `max_concurrent`, `max_projects`, `fleet_max_tasks`, `fleet_max_concurrency` |
| `server` | `{version, profile}`: the server reached and the listener profile the request arrived on |

Status: the fields are `WhoAmISchema` in `packages/shared/src/auth.ts`; the route was not run for this page.

### Sign-in

| Method | Path | Auth | Notes |
|---|---|---|---|
| POST | `/api/auth/login` | none | `{"username", "password", "totp"?, "backup_code"?, "passkey"?}`. Sets the session cookie; answers `{user, csrf, expires_at, account}`. With passkeys on and one registered for this host name: 401 `passkey_required` (or, with TOTP too, 401 `param: "totp"`) carrying `passkey: {challenge_id, options}` beside `error`; send the login again with `passkey: {challenge_id, response}` (the browser's `navigator.credentials.get` answer as JSON) |
| GET | `/api/auth/sessions` | session | `{sessions: [{id, user_id, created_at, expires_at, last_seen_at, ip, user_agent, current}], idle_s}`: the caller's sign-in sessions. `?all=1` (owners only, else 403): every user's, each with `username` |
| DELETE | `/api/auth/sessions/{id}` | session | End one session: your own, or (owners) anyone's; 404 otherwise. Ending the current one also clears the cookie |
| DELETE | `/api/auth/sessions` | session | End every other session of the caller. Answers `{ended}` |
| GET | `/api/auth/passkeys` | session | `{passkeys: [{id, name, rp_id, device_type, backed_up, created_at, last_used_at}], mode}` |
| POST | `/api/auth/passkeys/register/options` | session | `{"current_password", "totp"?, "backup_code"?}` → `{challenge_id, options}` for `navigator.credentials.create`. 403 while `settings.auth.passkeys` is `off` |
| POST | `/api/auth/passkeys/register` | session | `{"challenge_id", "name", "response"}` → the new passkey. 400 when it does not verify or the challenge expired (5 min) |
| DELETE | `/api/auth/passkeys/{id}` | session | `{"current_password", "totp"?, "backup_code"?}`: remove one of your passkeys |
| POST | `/api/auth/passkeys/login/options` | none | Passwordless only (`settings.auth.passkeys: "passwordless"`, else 403): `{challenge_id, options}`. Counts as a sign-in attempt of the address |
| POST | `/api/auth/passkeys/login` | none | `{"challenge_id", "response"}`: signs in like `/api/auth/login` for a role in `passkey_passwordless_roles`. 401 for anything that does not verify |
| POST | `/api/auth/logout` | session | |
| GET | `/api/auth/me` | session | The same `{user, csrf, expires_at, account}` |
| POST | `/api/auth/password` | session | `{"current_password", "new_password"}` (10 characters or more, not the current one). 204. Ends the user's other sessions and clears `must_change_password` |
| POST | `/api/auth/totp/setup` | session | `{"current_password"}` (403 `param: "current_password"` when wrong). Answers `{secret, otpauth_url}` to scan |
| POST | `/api/auth/totp/enable` | session | A 6-digit code confirms the setup. Answers `{"backup_codes": [10 codes]}`, shown this once |
| POST | `/api/auth/totp/disable` | session | Needs the password. Deletes the backup codes |
| POST | `/api/auth/totp/backup-codes` | session | `{"password"}`: ten new backup codes replace the old ones. 409 without two-factor |
| POST | `/api/auth/email` | session | `{"email"}`: send an 8-character code (`XXXX-XXXX`; typed in any case, the dash optional) and a link to the address. Answers `{sent_to, expires_at, resend_after_s}`. 409 when outgoing mail is not set up, 429 within the 60 s cooldown or over the limits, 502 `upstream_error` when the mail server refused (with its reason) |
| POST | `/api/auth/email/verify` | session | `{"code"}` or `{"token"}` (from the link): the address becomes the account's recovery email. Answers `{user, csrf, expires_at, account}`. 400 for a wrong, used or expired code |
| DELETE | `/api/auth/email` | session | `{"password"}`: remove the recovery email |
| POST | `/api/auth/email/skip` | session | Postpone the owner's "add a recovery email" step; allowed while outgoing mail is not set up or right after a send failed (409 otherwise) |
| POST | `/api/auth/recover` | none | `{"login"}` (user name or email; `username` / `email` work too). Always **202** `{"status": "accepted", "message"}`, whatever the account. Sends a recovery code when the account has a verified address |
| POST | `/api/auth/recover/complete` | none | `{"token"}` or `{"login", "code"}`, `"new_password"`, and with two-factor on also `"totp"` or `"backup_code"`. 204; every session of the user ends. 400 for any bad proof (one message), 401 `param: "second_factor"` when the second factor is missing or wrong |
| GET | `/api/auth/preferences` | session | `{"preferences": {...}}`: the signed-in user's own settings for the web UI (theme and the like). `{}` when none were saved |
| PUT | `/api/auth/preferences` | session | `{"preferences": {...}}` replaces them. The object is opaque to the server; at most 16 KiB of JSON (413 `payload_too_large` above). Any role |
| GET, PUT, DELETE | `/api/chat/conversations`, `/api/chat/conversations/{id}`, `POST /api/chat/conversations/delete` | session | The web chat's history, per user and never incognito: see [CHAT-HISTORY.md](CHAT-HISTORY.md) |
| GET | `/api/auth/users` | `admin` | `{users, usage}`: each user with `access` (priority, rank, limits, models, scopes) and `last_login_at`; `usage[<id>]` is `{month_tokens, day_jobs, running}` |
| POST | `/api/auth/users` | `admin` | `{"username", "password", "role": "owner" \| "operator" \| "viewer", "must_change_password"?}` (default true: the new user chooses their own password at first sign-in) |
| PATCH | `/api/auth/users/{id}` | `admin` | Any of `{"role", "disabled", "priority", "rank", "limits": {...}, "models", "scopes"}`. 409 when it would leave no enabled owner; owner accounts need a signed-in owner. See [ACCOUNTS.md](ACCOUNTS.md) |
| GET | `/api/auth/users/{id}/impact` | `admin` | What deleting would take: keys, active and finished jobs, agent sessions, schedules, webhooks, `last_owner` |
| POST | `/api/auth/users/{id}/password` | `admin` | `{"new_password", "must_change_password"?}` (default true). Ends the user's sessions |
| DELETE | `/api/auth/users/{id}` | `admin` | Optional `{"delete_keys": true}` (or `?delete_keys=true`). Its keys stop working either way; its waiting and running jobs are cancelled |

"session" routes need a signed-in user; an API key gets 403 there.

A user has, besides `id`, `username`, `role`, `totp_enabled`, `created_at`, `last_login_at` and `disabled`:
`must_change_password`, `email` (the verified recovery address or null), `email_verified_at` and
`backup_codes_left`. `account` says what the signed-in user still has to do:
`{"must_change_password", "totp_step": "none" | "due", "email_step": "none" | "due", "mail_configured"}`. While `must_change_password` is true a
session may call only `me`, `logout`, `password` and the `email` routes above; everything else answers 403
`password_change_required`. API keys are not affected. `email_step` is `due` for an owner without a verified
address while `settings.auth.require_owner_email` is on; it closes no route. `totp_step` is `due` while
`settings.auth.require_totp` (`off` | `owners` | `all`) covers the user and two-factor sign-in is off: until it is on, a
session may call only `me`, `logout`, `password`, `totp/setup` and `totp/enable`; everything else answers 403
`totp_setup_required`. API keys are not affected.

```
$ curl -s -c cookies.txt $MOONPIE_URL/api/auth/login -H 'Content-Type: application/json' \
    -d '{"username":"owner","password":"..."}'
{"user":{"id":"usr_9kwr9o53iaie","username":"owner","role":"owner","totp_enabled":false,"created_at":1795445033.458,
 "last_login_at":1795445102.283,"disabled":false,"must_change_password":false,"email":null,"email_verified_at":null,
 "backup_codes_left":0},"csrf":"<token>","expires_at":1796654702.283,
 "account":{"must_change_password":false,"totp_step":"none","email_step":"due","mail_configured":false}}

# later, a state-changing request with the cookie
curl -s -b cookies.txt -X POST $MOONPIE_URL/api/auth/logout -H "X-MoonPie-CSRF: <token>"
```

Sign-in is limited to 10 attempts a minute per address. A username locks for `settings.auth.lockout_s` after
`settings.auth.lockout_threshold` failures (429 `locked_out`). When TOTP is on and neither a code nor a backup code
is given, the answer is 401 with `param: "totp"`.

Email codes are valid 15 minutes, work once and die after 5 wrong tries; a resend waits 60 s; 5 verification codes
a user and 10 codes an address an hour; at most 3 recovery codes an account an hour and 6 a day (counted since its
last password change), and 30 wrong recovery codes an account a day. Password confirmations (password change, TOTP
setup, backup codes, the recovery email) are limited to 10 per user in 15 minutes. See
[SECURITY.md](SECURITY.md#recovery-email). The login example above is from an earlier build with the new fields
added from `UserSchema`; the account routes are exercised by `apps/server/test/integration/account-security.test.ts`.

### Mail

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/api/mail` | `admin` | `{enabled, configured, password_set, problems[], last, owners_without_email[]}`. Never the password |
| PUT | `/api/mail/password` | `admin` | `{"password"}`: stored sealed in `secrets/smtp-password`. Answers the status |
| DELETE | `/api/mail/password` | `admin` | Answers the status |
| POST | `/api/mail/test` | `admin` | `{"to"?}` (default: the caller's recovery email): send a test message. `{sent_to, message_id}`; 502 `upstream_error` with the mail server's reason |

The rest of the mail setup is `settings.mail` (`PATCH /api/settings`); see [CONFIGURATION.md](CONFIGURATION.md).

### Keys

Scope `keys:manage`. Owners and `admin` keys manage every key. Operators and plain `keys:manage` keys see and
change only the keys they created, and cannot grant a scope they do not hold (403 `scope_denied`).

| Method | Path | Notes |
|---|---|---|
| GET | `/api/keys` | `{"keys": [...]}`; never a secret |
| POST | `/api/keys` | Create. 201 `{"key": "<shown once>", "api_key": {...}}` |
| GET | `/api/keys/{id}` | |
| PATCH | `/api/keys/{id}` | Only the fields sent are changed |
| DELETE | `/api/keys/{id}` | 204 |
| POST | `/api/keys/{id}/rotate` | Same id, new secret. `{"key", "api_key"}` |
| GET | `/api/keys/{id}/usage?range=1h\|24h\|7d\|30d` | Totals, by model, and a time series |

Key fields:

| Field | Type | Default | Meaning |
|---|---|---|---|
| `name` | string, 1 to 64 | required | |
| `scopes` | list | required | At least one scope |
| `models` | list | `[]` | Allow-list of model ids; empty = all |
| `rpm`, `tpm` | integer | 0 | Requests / tokens per minute; 0 = unlimited |
| `max_concurrent` | integer | 0 | Running requests at once; more wait in the queue |
| `monthly_token_quota` | integer | 0 | Tokens per calendar month (UTC) |
| `daily_job_quota` | integer | 0 | Generator jobs per UTC day |
| `priority` | `interactive` \| `standard` \| `batch` | `standard` | The key's queue class |
| `ip_allow` | list of CIDR | `[]` | Empty = any address |
| `expires_at` | epoch seconds or null | null | |
| `enabled` | boolean | true | |
| `note` | string, up to 1000 | `""` | |

Read-only: `id`, `prefix` (`mp_<id8>`), `last_four`, `legacy`, `created_by`, `created_at`, `last_used_at`.

```
$ curl -s $MOONPIE_URL/api/keys -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
    -d '{"name":"ci-batch","scopes":["llm"],"priority":"batch","rpm":60,"max_concurrent":2,"monthly_token_quota":5000000}'
{"key":"mp_vg3g1oth_<43 characters, shown once>",
 "api_key":{"id":"vg3g1oth","prefix":"mp_vg3g1oth","last_four":"jTcg","name":"ci-batch","scopes":["llm"],"models":[],
  "rpm":60,"tpm":0,"max_concurrent":2,"monthly_token_quota":5000000,"daily_job_quota":0,"priority":"batch","ip_allow":[],
  "expires_at":null,"enabled":true,"legacy":false,"created_by":"key:9d4kcuj2","created_at":1795445102.305,"last_used_at":null,"note":""}}

$ curl -s -X POST  $MOONPIE_URL/api/keys/vg3g1oth/rotate -H "Authorization: Bearer $ADMIN_KEY"      # {"key": "...", "api_key": {...}}
$ curl -s -X PATCH $MOONPIE_URL/api/keys/vg3g1oth -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' -d '{"enabled":false}'
$ curl -s -X DELETE $MOONPIE_URL/api/keys/vg3g1oth -H "Authorization: Bearer $ADMIN_KEY"            # 204

$ curl -s "$MOONPIE_URL/api/keys/vgd7ecm8/usage?range=24h" -H "Authorization: Bearer $ADMIN_KEY"
{"key_id":"vgd7ecm8","range":"24h","since":1795359600,"until":1795446000,"bucket_seconds":1800,
 "totals":{"requests":9,"failed_requests":1,"prompt_tokens":301,"cached_tokens":21,"output_tokens":193,"jobs":0},
 "by_model":[{"model":"small","requests":9,"prompt_tokens":301,"cached_tokens":21,"output_tokens":193}],"series":[...]}
```

## Settings, models and LLM replicas

Profile `F`.

| Method | Path | Scope | Notes |
|---|---|---|---|
| GET | `/api/settings` | `admin` | `{"config", "restart_required", "revision"}`. `revision` changes with every write of config.json (any route, or an edit of the file) |
| PATCH | `/api/settings` | `admin` | A JSON Merge Patch (RFC 7396) of the config: objects merge, arrays replace, `null` removes the key (a removed setting falls back to its default; every nullable setting defaults to `null`). Optional `If-Match: "<revision>"`: when the config changed since that revision the answer is `409 conflict` with the current `{"config", "restart_required", "revision"}` as `settings` beside `error`, and nothing is written (`*` or no header: no check). Answers the new config, its revision and the sections that need a restart |
| GET | `/api/settings/schema` | `admin` | JSON Schema of the whole config (the core and the sections the extensions add: `pool`, `generators`, `monitor`, `agents`) and `restart_required_sections` |
| GET | `/api/models` | `admin` | The LLM registry: `{"models", "default_llm"}` |
| PUT | `/api/models/{id}` | `admin` | Add or replace an LLM entry (the body's `id` must match the path) |
| DELETE | `/api/models/{id}` | `admin` | Remove an entry |
| POST | `/api/models/{id}/verify` | `admin` | Check that the files of the entry exist |
| POST | `/api/models/{id}/checksum` | `admin` | `{"sha256"?}`. Hashes the entry's GGUF as a stream: `{file, size, sha256, matches}` |
| GET | `/api/llm` | `monitor:read` | `{"replicas", "queues"}` |
| POST | `/api/llm/models/{id}/start` | `admin` | Start a replica |
| POST | `/api/llm/replicas/{id}/stop` | `admin` | Stop a replica (ids look like `model@gpu0`, `model@cpu`, `model@external`) |

### Model downloads

Scope `admin`. Profile `F`. The server fetches a GGUF file for an LLM model into `models/llm/`. (Generator weights
are not downloaded this way.)

| Method | Path | Notes |
|---|---|---|
| POST | `/api/models/downloads` | `{"url", "filename"?, "sha256"?, "overwrite"?, "register"?}`. 202 with the download. `register: {"id", ...}` (fields of a managed model; `gguf` is filled in) adds the model to `models.llm` when the file is complete |
| GET | `/api/models/downloads` | `{"downloads": [...], "hf_token_configured": true \| false}`. Every unfinished download and the newest 50 finished ones; the list survives a restart |
| GET | `/api/models/downloads/{id}` | One download |
| POST | `/api/models/downloads/{id}/resume` | Run an `interrupted`, `failed` or `cancelled` download again under the same id. 202 with the download; 409 in any other state, or when the target file is now taken. The partial file is continued |
| GET | `/api/models/downloads/{id}/events` | SSE: `progress` (the download, at most 4 a second), then `done`. Counts as an [open stream](#open-streams) |
| DELETE | `/api/models/downloads/{id}` (`?keep_part=1`) | Queued or running: cancel it. At rest: forget it (a finished file stays). The partial file of an unfinished download is removed unless `keep_part=1` (or another download of that file is using it) |

A download (`ModelDownload` in `packages/shared/src/models.ts`):

| Field | Meaning |
|---|---|
| `state` | `queued`, `downloading`, `verifying`, `done`, `failed`, `cancelled`, `interrupted` |
| `bytes`, `total`, `speed_bps`, `eta_s` | Progress |
| `resumed_from` | Bytes that were already on disk when this run started |
| `queue_position` | While `queued` (`settings.models.max_concurrent_downloads` run at once) |
| `sha256`, `error` | The checksum asked for or computed; why it failed |
| `resumable` | Whether `resume` can go on from a partial file |
| `partial_bytes` | Size of the partial file on disk |

- `interrupted` means the server stopped, or died, while the download was queued or running. Nothing resumes by
  itself: `resume` is explicit, and it repeats every check of a new request.
- The source must be `https`, without credentials in the URL, on a host of `settings.models.download_hosts`; every
  redirect hop is checked the same way. The target is `models/llm/<filename>` (letters, digits, `.`, `-`, `_`, ending
  `.gguf`); an existing file is replaced only with `overwrite: true`.
- Gated and private Hugging Face repositories: put an access token in `secrets/hf-token` in the data directory (one
  line, mode 0600; read when a transfer starts, no restart). `hf_token_configured` says whether the server found
  one; the token itself is never returned. It is sent to `huggingface.co` only. A 401 or 403 from the hub fails the
  download with a message that names `secrets/hf-token`.
- A `sha256` mismatch fails the download and removes the file. A download that would leave less than
  `settings.models.disk_reserve_mb` free is refused before the first byte.

Details: `apps/server/README.md`, "Model downloads"; [SECURITY.md](SECURITY.md#ssrf-guards).

Status: taken from `apps/server/src/admin/model-download*.ts`; no download was run for this page (it would fetch
from the internet).

```
$ curl -s -X PATCH $MOONPIE_URL/api/settings -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
    -d '{"hosts":{"api.test":"public-api"}}'
{"config":{...},"restart_required":["hosts"]}

$ curl -s $MOONPIE_URL/api/llm -H "Authorization: Bearer $ADMIN_KEY"
{"replicas":[{"id":"small@external","model":"small","type":"external","gpu":null,"state":"ready","capacity":4,"busy":0,
  "healthy":true,"pid":null,"port":null,"started_at":1795445098.031,"load_s":0,"last_used_at":1795445102.033,"restarts":0,"last_error":null}],
 "queues":[{"model":"small","waiting":0,"running":0,"waiting_by_class":{"interactive":0,"standard":0,"batch":0},
  "capacity":4,"free_slots":4,"oldest_wait_s":0,"entries":[]}]}
```

### Model library

Scope `admin`. Profile `F`. Shapes: `packages/shared/src/library.ts` (zod schemas). Operations guide:
[OPERATIONS.md](OPERATIONS.md#models).

| Method | Path | Notes |
|---|---|---|
| GET | `/api/models/hardware` | The pool's view: GPUs (size, free now, residents), host RAM, free disk on the models directory, `split_allowed` (false: a replica runs on one GPU), the default context policy, `reserve_mb` |
| POST | `/api/models/fit` | `{"file_bytes", "extra_bytes"?, "meta"?, "quant"?, "ctx_per_slot"?, "parallel"?, "kv_type"?}` → a fit: `verdict` (`fits_one_gpu`, `fits_split`, `needs_cpu_offload`, `too_big`), `estimate` (weights, KV, recurrent, compute, extra, total in MiB), `gpus_needed`, `gpu`, `fits_now`, `summary` |
| GET | `/api/models/library` | `{"llm": [{model, is_default, replicas, file, meta, estimate_mb, fit, last_test, template_warning, family, maker (from the GGUF's base models and `general.organization`, else the family), draft_found}], "generators": [...read-only, with weight paths and `makers` (hub organisations of the makers of its models, from the worker manifest's `model_id` and downloads, the logo's first)], "default_llm", "models_dir"}` |
| GET | `/api/models/hub/search` | `?q=&sort=downloads\|trending\|recent\|likes&filter=gguf&author=&limit=` (1-100). Hugging Face's GGUF models with flags (vision, tools, uncensored, coding, reasoning, moe), family, `maker` (the hub organisation of the original maker, for its logo), parameter count and a rough `fit_hint`. Cached `hub_cache_ttl_s` |
| GET | `/api/models/hub/recommended` | `?use=general\|coding\|uncensored\|vision\|small\|reasoning`. The curated catalogue ranked for this server, each with the best variant that fits, a `reason`, a `split_option`, live downloads and sizes (`live: false` when the hub did not answer; `errors` lists why) |
| GET | `/api/models/hub/avatars/{name}` | The logo of a Hugging Face user or organisation (the model's maker in `maker`), as a PNG, JPEG, WebP or GIF of at most 512 KiB. The server fetches it (organisation avatar, then user avatar; the picture from `settings.models.logo_hosts`) and keeps it in `state/hub-logos/` for `logo_cache_days`, serving an old one while the hub cannot be reached. 404 when there is none (or it is an SVG, never served), or logos are off. `Cache-Control: private`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox` |
| GET | `/api/models/makers/{name}/logo` | **Any signed-in user** (the Studio's engine pickers). The same logo, for a known model maker only (the language-model families' and the generator models' makers, `anyKnownMaker` in `packages/shared/src/model-makers.ts`); any other name is 404 and never fetched |
| GET | `/api/models/hub/repo/{owner}/{name}` | Card summary, licence, `gated` and `gated_note`, base model, tags, flags, `meta` (from a Range read of one GGUF's header), `template` (`has_tools`, `warning`, `fixes`), `variants` (quant, files with sizes and `resolve` URLs, split parts grouped, bits per weight, quality tier and note, `fit`, `recommended`, `installed`), `mmproj`, `drafts` |
| GET | `/api/models/local/browse` | `?path=`. No path: the roots. A folder inside `settings.models.local_roots`: its folders and `.gguf` files with sizes and parsed headers. 403 outside the roots (symlinks resolved), for hidden paths |
| POST | `/api/models/local/scan` | Every GGUF under the roots (6 levels, 3000 folders, 8 s), grouped (split parts, projectors, drafts), with fits and `registered_as` |
| GET | `/api/models/uploads` | `{"uploads", "max_bytes", "chunk_bytes"}` |
| POST | `/api/models/uploads` | `{"filename", "size", "sha256"?, "overwrite"?}` → 201 with the upload (`id`, `chunk_bytes`). Refused over `upload_max_bytes` (413), without disk space (507), for an existing file (409) |
| PUT | `/api/models/uploads/{id}?offset=` | Raw body (`application/octet-stream`), at most `chunk_bytes`; this route alone takes bodies that large. `offset` must equal `received` (else 409 naming it). The first chunk must start with `GGUF`. The last one verifies the sha256 and header and moves the file to `models/llm/`: `state: complete` or `failed`. An empty body at `offset = size` finishes an upload whose verification a restart interrupted |
| GET | `/api/models/uploads/{id}` | Status (`received` survives a restart) |
| DELETE | `/api/models/uploads/{id}` | Cancel (the partial file is removed) or forget a finished one (its file stays) |
| POST | `/api/models/llm` | Register: `{"source": {"kind": "path", "path"} \| {"kind": "download", "id"} \| {"kind": "upload", "id"}, "id"?, "label"?, "aliases"?, "ctx_per_slot"?, "parallel"?, "kv_type"?, "home"?, "mmproj"?: "auto"\|path\|null, "draft"?: "auto"\|path\|null, "template"?: "auto"\|"none"\|"base"\|"chatml-tools", "template_repo"?, "link"?: "none"\|"symlink"\|"hardlink", "set_default"?, "enabled"?, "dry_run"?}` → 201 `{model, meta, fit, applied: "live", notes}` (200 with `applied: "dry_run"`) |
| PATCH | `/api/models/llm/{id}` | `label`, `aliases`, `enabled`, `ctx_per_slot`, `parallel`, `home`, `vram_mb`, `min_replicas`, `max_replicas`, `idle_ttl_s`, `kv_type`, `mmproj`, `draft`: "auto"\|path\|null, `draft_enabled`, `extra_args`, `reestimate` → `{model, applied: "live"\|"restart_needed", notes}`. A change to `draft` / `draft_enabled` reloads running replicas (they drain and stop) |
| DELETE | `/api/models/llm/{id}` | `?delete_file=1` also deletes the file, only inside the models directory (403 otherwise; 409 when another model uses it) |
| POST | `/api/models/llm/adapters` | A LoRA adapter GGUF as its own chat model on a managed base: `{"base", "gguf", "id"?, "label"?, "aliases"?, "scale"?, "link"?, "enabled"?}` → 201 `{model, applied: "live"\|"restart_needed", notes}`; 422 when it does not fit the base (architecture, tensor shapes) ([LORA.md](LORA.md)) |
| POST | `/api/models/llm/{id}/apply-adapters` | "Restart to apply": the base's replicas finish their requests, stop and load again with every adapter registered for it → 202 `{model, restarting, adapters, notes}` |
| POST | `/api/models/llm/{id}/default` | Make it `models.default_llm` |
| POST | `/api/models/llm/{id}/template` | `{"template": "base"\|"chatml-tools", "template_repo"?}`: write a tool-capable template to `models/templates/<id>.jinja` and set `--chat-template-file` |
| POST | `/api/models/llm/{id}/test` | 202: a test load on a GPU with room now (409 when none: it never evicts), a prompt and a tool-call probe, VRAM measured and written to `vram_mb`, then unloaded |
| GET | `/api/models/llm/{id}/test` | The last test: `state` (`queued`, `loading`, `testing`, `passed`, `failed`, `refused`), `load_s`, `tokens_per_s`, `reply`, `tool_call`, `vram_estimate_mb`, `vram_measured_mb`, `vram_applied_mb`, `steps` |

Status: every route was exercised by `apps/server/test/integration/model-library.test.ts` against a local fake
Hugging Face and the fake llama-server, and by the web E2E run (`apps/web/e2e/steps/models.mjs`). The search and
repository routes were also checked read-only against huggingface.co.

## System, services, tunnel, audit

Profile `F`.

| Method | Path | Scope | Notes |
|---|---|---|---|
| GET | `/api/system` | `monitor:read` | Version, Node version, uptime, data directory, schema version, listeners |
| GET | `/api/system/update-check` | `admin` | What the last update check found; never calls out. With `settings.updates` off: `{"current", "latest": null, "checked": false, "enabled": false, "run"}`. On: also `source` (`repo_url`, `branch`, `official`), `checkout` (`dir`, `commit`, `branch`, `dirty`), `latest_commit`, `behind`, `ahead`, `commits` (newest 30: `hash`, `subject`, `author`, `date`), `checked_at`, `error`, `can_update`, `blocked`, `can_restart` and `run` (the last update: `state`, `step`, `from`, `to`, `backup`, `restart`, `error`, `log`) |
| POST | `/api/system/update-check` | `admin` | Fetch the followed branch now (`settings.updates.repo_url`, `branch`) and answer like GET. 409 while updates are off. Audited (`system.update_check`) |
| POST | `/api/system/update` | owner session | Body `{"current_password", "totp"?, "backup_code"?, "restart"?}`. Built-in update: checks again, then a stored backup, `git merge --ff-only`, `npm install`, `npm run build`, and a restart when `restart` is not false and the server can restart itself. 403 while `settings.updates.enabled` is off or with a wrong password; 409 when nothing can be updated (`blocked` says why). Answers 202 with the status; poll GET for `run`. See [OPERATIONS.md](OPERATIONS.md#upgrades) |
| POST | `/api/system/backup` (`?include_secrets=1&include_metrics=1&include_projects=1&include_voices=1&include_favourites=1`) | `admin` | Answers a `.tar.gz`: always the database, `config.json` and a manifest. On request: `secrets/master.key`; `db/metrics.sqlite`; `projects/`, `agents/` and `skills/`; the voice library; the files of starred results |
| GET | `/api/system/backup/estimate` | `admin` | Size on disk of each part (database, config, metrics, projects, voices, starred results) before a backup is made |
| GET, POST | `/api/system/backups` | `admin` | Backups kept on the server: the list with the schedule state, or write one now. See [OPERATIONS.md](OPERATIONS.md#scheduled-backups) |
| GET, DELETE | `/api/system/backups/<name>` | `admin` | Download or delete a stored backup |
| POST | `/api/system/backups/<name>/restore` | `admin` | Stage a restore from a stored backup (same options as `/api/system/restore`) |
| POST | `/api/system/restore` (`?config=keep\|replace&projects=1&metrics=1`) | `admin` | Body = a backup archive (up to 512 MiB). Staged; applied at the next start. Always the database (and the master key when the archive has it). `config.json` only with `config=replace` (default `keep`), the project trees only with `projects=1`, the metrics only with `metrics=1`, missing voice library files only with `voices=1`, missing starred-result files only with `favourites=1`. Answers `{"restored", "skipped", "restart_required": true}` |
| GET | `/api/system/restore` | `admin` | `{"pending", "last_applied"}`: a restore that waits for the restart, and what the last one did |
| DELETE | `/api/system/restore` | `admin` | Cancel a waiting restore: `{"cancelled"}` |
| GET | `/api/system/restart` | owner session | What a restart would interrupt and whether this server can restart itself: `{"allowed", "blocked", "setting_on", "supervisor": {"kind", "unit", "scope", "restart_policy", "restarts_on_exit", "detail"}, "commands", "running": {"jobs", "llm_requests", "services", "agent_sessions"}, "pending": {"sections", "restore"}}`. API keys get 403 |
| POST | `/api/system/restart` | owner session | Body `{"current_password", "totp"?, "backup_code"?}`. Needs `settings.server.allow_ui_restart` (else 403) and a supervisor that restarts the server (else 409 with `commands`); the password check is rate-limited like other confirmations. Answers 202 `{"restarting": true, "exit_code": 75, "started_at"}`, then drains, stops its children and exits 75. See [OPERATIONS.md](OPERATIONS.md#restart-from-the-web-ui) |
| GET | `/api/system/downloads` | session | The desktop app installers: see [Desktop app downloads](#desktop-app-downloads) |
| GET | `/api/services` | `monitor:read` | Every supervised child (llama-server replicas, workers, cloudflared) |
| POST | `/api/services/{id}/restart` | `admin` | |
| GET | `/api/logs` | `admin` | `{"dir", "files"}`: every log in `logs/` (`id`, `source`, `size`, `modified_at`, `rotated`, the running `service`). See [OPERATIONS.md, Logs](OPERATIONS.md#logs) |
| GET | `/api/logs/{id}?lines=&bytes=&level=&rotation=&since=` | `admin` | The end of one log, redacted, each line with a `level`. `since` (the `offset` of the last answer) gives only newer lines: follow mode. `?q=&rotated=1&limit=` searches instead |
| GET | `/api/log-errors?since=&ids=&limit=` | `admin` | Every error line (with its traceback) of every log and rotated copy written since `since` (unix seconds), oldest first, the newest `limit` (≤ 1000) kept, at most 64 MB read: `{"since", "matches": [{"text", "level", "log_id", "rotation", "time"}], "truncated", "files_read", "files_skipped", "undated", "scanned_bytes"}`. A line without a time takes the time of the last line before it that had one |
| GET | `/api/logs/jobs/{job_id}` | `admin` | The worker log lines kept with a failed generator job: `{"job_id", "log_id", "lines", "captured_at", "source"}` |
| GET | `/api/tunnel` | `admin` | `{"enabled", "token_present", "service", "connections"}` |
| POST | `/api/tunnel/start`, `/api/tunnel/stop` | `admin` | Start needs `secrets/tunnel-token`; otherwise 409 |
| GET | `/api/tunnel/routes` | `admin` | The hostnames cloudflared reports (ingress is managed in the Cloudflare dashboard) |
| GET | `/api/audit?limit=&before=&action=&actor=&q=&since=&until=&ok=` | `admin` | `{"entries", "next_before"}`. `action` is a prefix; `q` words (all must match) are looked for in the action, target, actor, address and detail; `since`/`until` are unix seconds (`until` exclusive); `ok=1\|0` |
| GET | `/api/audit/export?action=&actor=&q=&since=&until=&ok=` | `admin` | Every matching entry as CSV (`id,time,actor,actor_label,action,target,ip,outcome,detail`), newest first, at most 100,000 (a last `# … left out` line says when more matched). A cell starting with `= + - @` is prefixed with `'`. Audited as `audit.export` |

```
$ curl -s $MOONPIE_URL/api/system -H "Authorization: Bearer $ADMIN_KEY"
{"name":"moonpie","version":"0.1.0","node":"v22.23.4","started_at":1795445097.932,"uptime_s":4.5,"home":"/path/to/moonpie-data",
 "schema_version":2,"setup_complete":true,"listeners":[{"name":"main","host":"127.0.0.1","port":7700,"profile":"full"}]}

$ curl -s -X POST $MOONPIE_URL/api/system/backup -H "Authorization: Bearer $ADMIN_KEY" -OJ
# saves moonpie-backup-2026-11-23-14-45-02.tar.gz (manifest.json, db/moonpie.sqlite, config.json)

$ curl -s -X POST $MOONPIE_URL/api/system/restore -H "Authorization: Bearer $ADMIN_KEY" \
    -H 'Content-Type: application/gzip' --data-binary @moonpie-backup-2026-11-23-14-45-02.tar.gz
{"restored":["db/moonpie.sqlite","config.json"],"restart_required":true}

$ curl -s "$MOONPIE_URL/api/audit?limit=1" -H "Authorization: Bearer $ADMIN_KEY"
{"entries":[{"id":16,"time":1795445103.428,"actor":"key:9d4kcuj2","actor_label":"admin","action":"system.restore","target":null,
  "ip":"127.0.0.1","ok":true,"detail":{"restored":["db/moonpie.sqlite","config.json"],"bytes":21344}}],"next_before":16}
```

The example above was recorded before the restore options existed: the answer now also has `skipped` (what the
archive holds but was left out, each with the option that includes it), and `config.json` is in `restored` only
with `config=replace`. An archive larger than 512 MiB (one with projects, usually) goes through
`moonpie-server backup` and `moonpie-server restore` on the machine. Backup and restore are described in
[OPERATIONS.md](OPERATIONS.md#backup-and-restore) and in `apps/server/README.md`, "Backup and restore".

### Desktop app downloads

Installers of the desktop app that an admin put in the directory `web.downloads_dir` names. Profile `F`.

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/api/system/downloads` | session (any role) | `{"configured", "artifacts": [{name, url, size_bytes, sha256, modified_at, platform, arch, format, version, variant}]}`. `configured` is false when `web.downloads_dir` is unset or missing |
| GET | `/downloads/{name}`, `/downloads/desktop/{name}` | none | The file, as `application/octet-stream` with `Content-Disposition`; one range, or several as `multipart/byteranges` (the app's differential update). 404 `no such download` for anything else. Every answer, 404 included, carries `Cache-Control: no-store` |
| GET | `/api/system/downloads/{name}` | admin or `downloads:publish` | `{name, file: {size, sha256} \| null, upload: {size, sha256, received} \| null, chunk_bytes}`: whether the file is published, and how far an upload got |
| PUT | `/api/system/downloads/{name}?offset=&size=&sha256=&keep=` | admin or `downloads:publish` | Publish a release file: raw body, at most 64 MiB per chunk, `offset` = what the server has (409 says where to go on). The last chunk checks the whole file's sha256 (422 and discarded on a mismatch) and renames it into place. `SHA256SUMS` is merged, not replaced; the newest `keep` (2) versions stay. Names: `Moon-Pie-<version>-<win\|mac\|linux>-<arch>[-setup\|-portable].<ext>[.blockmap]`, `latest*.yml`, `SHA256SUMS`. Audited (`downloads.publish`) |
| DELETE | `/api/system/downloads/{name}` | admin or `downloads:publish` | Remove a published file and its checksum line. Audited |
| GET | `/downloads/releases.json` | none | The desktop versions in the folder, newest first: `{"versions": [{version, files: [names]}]}` (blockmaps left out). The desktop app's "Reinstall the previous version" reads it |
| GET | `/downloads/releases/{version}/latest.yml`, `…/latest-linux.yml`, `…/latest-linux-arm64.yml` | none | An update feed for one kept version, written by the server from its files (Windows installers of both processors; the x86-64 or ARM64 AppImage): `version`, `files[{url, sha512, size}]`, `path`, `sha512`, `releaseDate`. 404 when that version has no such file. No Mac feed |
| GET | `/downloads/releases/{version}/{name}` | none | That version's file, the same bytes as `/downloads/{name}` (so the feed above can name files relative to itself). 404 when the name is not a release file of that version |
| GET | `/api/system/network` | admin | The reachability checks of Settings → Network (`NetworkReport`: `mode`, `public_ip`, `local_urls`, `public_urls`, `checks[{id, target, status, title, detail, fix}]`, `ok`, `summary`). Slow: DNS and HTTPS round trips |
| GET | `/api/system/setup-brief?full=` | owner session only (no key, not an operator) | The sanitised AI setup brief (`SetupBriefResponse`: `markdown`, `checklist[{id, status, title, detail, fix, ask_human}]`, `next_step`); `full=1` appends [AI-SETUP-BRIEF.md](AI-SETUP-BRIEF.md). Built from an allow-list: no key, token, password or TOTP secret. Same as `moonpie-server setup-brief`. Audited (`system.setup_brief`) |

Only regular files directly in the directory with a known package extension are listed or served: `.AppImage`,
`.deb`, `.rpm`, `.exe`, `.msi`, `.dmg`, `.pkg`, `.zip`, `.tar.gz`, `.tar.xz`. No sub-directories, no dot files.
The desktop app's update feed (`latest.yml`, `latest-mac.yml`, `latest-linux.yml`, `latest-linux-arm64.yml`, `*.blockmap`) and `SHA256SUMS`
are served too, but not listed, at the same path as the installers: the app's updater reads `<server>/downloads/latest*.yml`. `/downloads/desktop/` is an alias of the same folder (older app builds looked there).
`platform` (`linux`, `windows`, `macos`), `arch` (`x64`, `arm64`, `universal`), `variant` (Windows: `installer` or
`portable`) and `version` are read from whole words of the file name (`Moon-Pie-1.2.3-win-x64-setup.exe`) and are
null when it does not say. The files are public on purpose, like the web UI's own files: they carry no secret. There
is no upload route: `moonpie-setup update-desktop` (or an admin) puts the files into the directory.

Status: taken from `apps/server/src/admin/downloads.ts`; not run for this page.

## Setup

Profile `F`.

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/api/setup/status` | none | `{"setup_complete", "allowed", "token_required"}`. Always available, so the UI knows whether to show the wizard |
| POST | `/api/setup/owner` | setup | `{"username", "password"}`: create the owner. Answers like a login (`{user, csrf, expires_at, account}` and the session cookie). 409 when an owner exists. The owner chose this password, so it need not be changed |
| POST | `/api/setup/complete` | setup | Finish; the setup token is deleted. 409 before an owner exists |

"setup" means: the request carries the one-time setup token in `X-MoonPie-Setup-Token`. Every caller needs it, the
machine itself (a loopback peer) included, and an owner session does not replace it: being a program on the
machine is not being its owner. The token is the contents of `secrets/setup-token` in the data directory (mode
0600), written at the first start while setup is incomplete. The start log names the file, never the token.

| Case | Answer |
|---|---|
| No token, or a wrong one, on a POST | 403 `forbidden`: `setup needs the one-time setup token: send the contents of secrets/setup-token in the data directory as X-MoonPie-Setup-Token`. Audited (`auth.setup_rejected`) and counted as a failed credential of the address |
| After setup is complete | The two POST routes answer 404 |

`GET /api/setup/status` fields: `setup_complete`; `token_required` (true until setup is complete); `allowed` (true
only when this request carried the right token, so the UI can check a pasted token before it shows the form). A
wrong token sent to the status route is audited and counted the same way.

`moonpie-server create-owner` on the machine creates the owner in the database directly and needs no token.

## Projects, sessions, fleets, workspace

Profile `F`; also `P` when `agents.expose_public_api` is true. [AGENTS.md](AGENTS.md) explains these routes with
examples; this is the list.

| Method | Path | Scope |
|---|---|---|
| GET | `/api/agents/info` | `agents` |
| GET, POST | `/api/projects` (`?trash=1`) | `projects` |
| GET | `/api/projects/templates` | `projects` |
| GET, PATCH, DELETE | `/api/projects/{id}` | `projects` |
| POST | `/api/projects/{id}/restore` | `projects` |
| GET, PUT | `/api/projects/{id}/hooks` (`PUT` needs the right to manage the project; body `{"hooks": [...]}`; see [HOOKS.md](HOOKS.md)) | `projects` |
| GET | `/api/projects/{id}/tree?path=&depth=` | `projects` |
| GET, PUT, DELETE | `/api/projects/{id}/files/{path}` (`?raw=1`, `?recursive=1`; a JSON `PUT` `{"content", "encoding", "if_modified_at"}` with the `modified_at` the edit started from is refused with `409 conflict` (and `modified_at` of the current file, or `null` when it was deleted) instead of overwriting a newer copy) | `projects` |
| POST | `/api/projects/{id}/upload?path=` | `projects` |
| GET | `/api/projects/{id}/archive` (`?sessions=1`) | `projects` |
| GET | `/api/projects/{id}/egress` | `projects` |
| WebSocket | `/api/projects/{id}/workspace` | `projects` |
| POST | `/api/projects/{id}/workspace/rpc` | `projects` |
| GET, POST | `/api/projects/{id}/sessions` | `agents` |
| GET | `/api/sessions?project_id=&fleet_id=&archived=` | `agents` |
| GET, PATCH, DELETE | `/api/sessions/{id}` | `agents` |
| POST | `/api/sessions/{id}/messages` | `agents` |
| POST | `/api/sessions/{id}/interrupt` | `agents` |
| POST | `/api/sessions/{id}/permissions/{reqId}` | `agents` |
| POST | `/api/sessions/{id}/questions/{reqId}` | `agents` |
| GET | `/api/sessions/{id}/transcript` | `agents` |
| GET | `/api/sessions/{id}/context`: the context meter (tokens in context, their split, environment, MCP servers; see [Session context](#session-context)) | `agents` |
| GET | `/api/sessions/{id}/checkpoints` (the agent's saved file changes per turn; [AGENT-UNDO.md](AGENT-UNDO.md)) | `agents` |
| POST | `/api/sessions/{id}/checkpoints/revert` (`{turn_id}` or `{all: true}`, optional `skip_conflicts`; owner or admin) | `agents` |
| GET | `/api/sessions/{id}/events` (SSE; `Last-Event-ID` or `?after=N`; an [open stream](#open-streams)) | `agents` |
| WebSocket | `/api/sessions/{id}/ws` (`?after=N`) | `agents` |
| GET, POST | `/api/fleets` | `agents` |
| GET, DELETE | `/api/fleets/{id}` | `agents` |
| POST | `/api/fleets/{id}/cancel`, `/api/fleets/{id}/retry` | `agents` |
| GET | `/api/fleets/{id}/results` (`?format=jsonl&download=1`) | `agents` |
| GET | `/api/fleets/{id}/events` (SSE) | `agents` |
| GET | `/api/agents/memory` (`?content=1`, `?q=&limit=`): the caller's own global memory ([MEMORY-SYNC.md](MEMORY-SYNC.md)) | `agents` |
| GET, PUT, DELETE | `/api/agents/memory/item` (`?name=`; PUT takes `name` in the body) | `agents` |
| GET | `/api/agents/memory/export` (`?format=json\|markdown&download=1`): every memory as Moon-Pie JSON or Markdown ([MEMORY-IMPORT-EXPORT.md](MEMORY-IMPORT-EXPORT.md)) | `agents` |
| POST | `/api/agents/memory/import/preview`: read a Moon-Pie, ChatGPT, Claude, Gemini, JSON, Markdown or text import; duplicates flagged, nothing saved | `agents` |
| POST | `/api/agents/memory/import/extract`: the language model splits pasted text into memories (a preview) | `agents` |
| POST | `/api/agents/memory/import`: save the chosen memories (`on_conflict`: `rename`, `replace`, `skip`) | `agents` |

WebSocket auth: `Authorization: Bearer <key>` or `x-api-key`; where headers cannot be set (browsers), the
subprotocols `["moonpie", "moonpie-key.<key>"]`. A cookie-authenticated socket is accepted only when `Origin`
matches `Host`. The two WebSockets and the two event streams count as [open streams](#open-streams).

### Session context

`GET /api/sessions/{id}/context` is what the context meter and the session info panel draw (the web's agent
sessions, and the desktop app for sessions the server hosts). It makes no model call and does not load a session:
a session in memory reports its agent's own numbers; one that is not (`loaded: false`) reports only its window and
compaction point, and `used` is `null` (the last `usage` event of the session's stream carries the total then).
Shape: `AgentSessionContext` in `packages/shared/src/context-usage.ts`.

```json
{
  "session_id": "ses_…", "loaded": true, "model": "qwen3.8-27b",
  "used": 23590, "limit": 32768, "compact_at": 24576, "measured": true,
  "breakdown": [
    { "key": "messages", "tokens": 15912, "estimated": true },
    { "key": "system_tools", "tokens": 4310, "estimated": true },
    { "key": "mcp_tools", "tokens": 1218, "estimated": true },
    { "key": "system_prompt", "tokens": 1450, "estimated": true },
    { "key": "skills", "tokens": 210, "estimated": true },
    { "key": "instructions", "tokens": 380, "estimated": true },
    { "key": "memory", "tokens": 96, "estimated": true }
  ],
  "tools": [{ "name": "read", "source": "builtin", "server": null, "tokens": 182 }, { "name": "mcp__tiled__open_map", "source": "mcp", "server": "tiled", "tokens": 140 }],
  "instruction_files": [{ "path": "MOONPIE.md", "tokens": 380, "truncated": false }],
  "memory": { "tokens": 96, "entries": 3 },
  "skills": ["release-notes"],
  "environment": {
    "project": { "id": "prj_…", "name": "level-tools" }, "cwd": "/workspace",
    "git": { "branch": "main", "commit": "3f9c2a1…", "remote": "https://git.example.com/games/level-tools.git" },
    "sandbox": { "backend": "bubblewrap", "secure": true, "network": "egress" },
    "permission_mode": "auto", "max_mode": "auto"
  },
  "connectors": [{ "name": "tiled", "transport": "stdio", "enabled": true, "shared": false, "state": "connected", "tools": 6, "error": null }]
}
```

- `used` is the last model request's prompt plus completion tokens as the server counted them, plus an estimate for
  messages added since (`since_update` in `breakdown`). `measured: false`: no request yet, everything is estimated.
- `breakdown` splits `used` by text-length estimates (the system prompt without the instruction files, memory index
  and skills list it contains; tool definitions, built-in and MCP; messages), scaled so the parts add up to `used`.
  Every part is `estimated: true`; only the total is counted.
- `limit` is the window the agent works with (`agents.sessions.context_windows`, else the model's `ctx_per_slot`);
  above `compact_at` it compacts older messages into a summary (the harness's threshold, 0.75 of the window). Clients
  draw `limit - compact_at` as the "autocompact buffer".
- `connectors` lists the project's MCP servers this session's credential gets (all of them for the project's owner or
  an admin, switched-off ones included; enabled `shared` ones for a key the project is shared with), with their state
  while the session is loaded (`not_started` otherwise). Never their command, URL, env or headers; `error` only for
  those who manage the project.
- `git` is read from the project folder's `.git` (no git process); null when it is not a checkout. `remote` is the
  URL the project was cloned from, without credentials.

The web chat draws the same meter without this route (the chat is stateless on the server): the total is the last
answer's last round (`prompt_tokens + completion_tokens` of its final `usage`), the window is `max_context_length`
of `GET /v1/models`.

## Schedules

Scheduled agent tasks: a prompt an agent runs by itself at set times. Profile `F`; also `P` when
`agents.expose_public_api` is true. [SCHEDULES.md](SCHEDULES.md) explains triggers, policies and notifications with
examples; shapes are in `packages/shared/src/schedules.ts`. Owners and `admin` keys see every schedule, other
credentials their own.

| Method | Path | Scope |
|---|---|---|
| GET | `/api/schedules/info` | `agents` |
| GET, POST | `/api/schedules` | `agents` |
| POST | `/api/schedules/preview` (next N run times and a plain-English description of a timing) | `agents` |
| GET, PATCH, DELETE | `/api/schedules/{id}` | `agents` |
| POST | `/api/schedules/{id}/run` (run now, 202), `/api/schedules/{id}/pause`, `/api/schedules/{id}/resume` | `agents` |
| GET | `/api/schedules/{id}/runs?limit=&before=` | `agents` |
| GET, DELETE | `/api/schedules/{id}/runs/{runId}` | `agents` |
| POST | `/api/schedules/{id}/runs/{runId}/cancel` | `agents` |
| GET | `/api/schedules/events` (SSE: `hello`, `schedule`, `schedule_deleted`, `run`, `notification`; an [open stream](#open-streams)) | `agents` |
| GET | `/api/schedules/notifications?unread=1` | `agents` |
| POST | `/api/schedules/notifications/read` (`{ ids? }`) | `agents` |

Errors: a timing the server refuses (in the past, never runs, runs more often than `schedules.min_interval_s`)
is 400 `invalid_request` with `param: "trigger"`; over `schedules.max_per_owner` is 429 `quota_exceeded`; a
permission mode above the credential's cap is 403; cancelling a finished run or deleting an open one is 409.

## Incoming webhooks

Secret URLs an outside system (a website's server, a form service) POSTs to, to start an agent run or a generation
job set up in advance. Management routes: profile `F`, scope `agents`; owners and `admin` keys see every webhook, other
credentials their own. The inbound route needs no key (the token in the path is one), is on `F` and `P`, and answers
`404` while `webhooks.enabled` is off (the default). [WEBHOOKS.md](WEBHOOKS.md) explains placeholders, signatures,
answers and the delivery log; shapes are in `packages/shared/src/webhooks.ts`.

| Method | Path | Scope |
| --- | --- | --- |
| GET | `/api/webhooks/info` | `agents` |
| GET, POST | `/api/webhooks` | `agents` |
| GET, PATCH, DELETE | `/api/webhooks/{id}` | `agents` |
| POST | `/api/webhooks/{id}/rotate` | `agents` |
| POST | `/api/webhooks/{id}/disable` | `agents` |
| POST | `/api/webhooks/{id}/test` | `agents` |
| GET | `/api/webhooks/{id}/deliveries` | `agents` |
| POST | `/hooks/in/{token}` | none: the token, and a signature (`X-MoonPie-Signature: t=…,v1=…`) by default (`202`, `200` duplicate, `400`, `401`, `403`, `404`, `413`, `415`, `429`) |

## Pie Radio

Saved stations that play the caller's Library songs that fit a style, with host breaks and songs composed in the
background at `batch` class. Profile `F`, scope `sound`; a station is its owner's (an `admin` key may open any).
Everything but `info` answers `404` while `radio.enabled` is off. [PIE-RADIO.md](PIE-RADIO.md) explains what plays
and what is composed; shapes are in `packages/shared/src/radio.ts`.

| Method | Path | What it does |
| --- | --- | --- |
| GET | `/api/radio/info` | `RadioInfo`: presets, what this server can do (`can_compose`, `can_speak`, `can_jingle`, `compose_why_not`), voices, limits |
| GET, POST | `/api/radio/stations` | List (`{ stations }`) or create (`201`; body `RadioStationInput`: `name`, `style`, `vocals`, `new_share`, `jingle`, `color`, `host`) |
| GET, PATCH, DELETE | `/api/radio/stations/{id}` | One station; `PATCH` is a merge (a `host` object merges too) |
| GET | `/api/radio/stations/{id}/queue?listening=1` | `RadioQueue`: `now`, `next`, `composing`, `compose_note`, `library_matches`, `widened`. `listening=1` is the player's check-in: it keeps the station on air, and only a station on air composes |
| POST | `/api/radio/stations/{id}/next` | `{ item_id, reason: "ended" \| "skip" }`: the player finished or skipped the item that is `now`; a stale `item_id` changes nothing. Answers the queue |
| POST | `/api/radio/stations/{id}/vote` | `{ job_id, vote: "up" \| "down" \| null }`. Answers the queue |
| POST | `/api/radio/stations/{id}/request` | `{ text }` (2 to 200 characters): compose a song for this wish; it plays next when done. Answers the queue |
| GET | `/api/radio/stations/{id}/songs/{job}/audio` | A song of the queue (MP3 once its export is ready, the WAV until then; ranges supported) |
| GET | `/api/radio/stations/{id}/breaks/{job}/audio` | A host break (MP3) |
| GET | `/api/radio/stations/{id}/jingle` | The station's jingle (WAV); `404` until it is made |

Errors: invalid station fields are `400 invalid_request`; over `radio.max_stations` is `409`; a request while
composing is not possible (model missing, the hourly or daily cap reached, composing turned off) is `409` with the
reason in words; a bad `vote` or request text is `422`; somebody else's station or song is `404`.

## Daily Slice

Each caller's own briefing: settings, a preview, and the briefings made so far. Profile `F`, any valid key or
session (no scope); what a briefing contains follows the caller's scopes. Everything but `info` answers `404` while
`daily_slice.enabled` is off. [DAILY-SLICE.md](DAILY-SLICE.md) explains the sections, timing and delivery; shapes are
in `packages/shared/src/daily-slice.ts`.

| Method | Path | What it does |
| --- | --- | --- |
| GET | `/api/daily-slice/info` | `SliceInfo`: the caller's settings, `next_at`, which sections the account may use, `can_speak`, `can_video` (`video_why_not`), linked chats, voices, avatar profiles |
| PATCH | `/api/daily-slice/settings` | A merge of `SliceSettings` (`enabled`, `time` `HH:MM`, `days` 0 = Sunday, `timezone`, `sections`, `format` `voice` \| `video` \| `text`, `host_name`, `voice`, `avatar_profile`, `deliver_chat`, `deliver_email`). Answers `{ settings, next_at }` |
| GET | `/api/daily-slice/preview` | `{ lines, headline, script, window_from, window_to }`: the rundown if it went out now. Makes nothing |
| POST | `/api/daily-slice/run` | `{ send? }` (default true): make a briefing now (`201`, a `SliceEdition` with `status: "preparing"`); `409` while one is being made |
| GET | `/api/daily-slice/editions?limit=` | `{ editions }`, newest first |
| GET, DELETE | `/api/daily-slice/editions/{id}` | One `SliceEdition`: `status`, `lines`, `script`, `audio_url`, `video_url`, `video_state`, `delivery`, `delivered_at`, `error` |
| GET | `/api/daily-slice/editions/{id}/audio`, `/video` | The recording (MP3) and, for the video format, the video (MP4); `404` until there is one |

Errors: invalid settings are `400 invalid_request`; no day chosen, or the video format without a profile or where
video is not available, is `422` with the reason; an unknown avatar profile is `404`.

## Share links

Read-only links to one result or one collection for people without an account ([SHARE-SLICES.md](SHARE-SLICES.md),
with its security section). Off until `settings.shares.enabled`. Management routes: profile `F`, any of the scopes
`images`, `3d`, `sound`, `video`; a person sees their own links, owners and `admin` keys everyone's with `?all=1`.
The visitor routes need no key (the 256-bit token in the path is one), exist only where the web UI is served (`F`
and `public-ui`, never `P` or `S`), only read, and answer `404` to everything while sharing is off. Shapes are in
`packages/shared/src/shares.ts`.

| Method | Path | Scope |
| --- | --- | --- |
| GET | `/api/shares/info` | a generator scope |
| GET, POST | `/api/shares` (`{target_type, target_id, expires_in_days?, passcode?, allow_download?, title?}` → `201` with the link, shown once) | a generator scope |
| GET, PATCH, DELETE | `/api/shares/{id}` | a generator scope |
| POST | `/api/shares/{id}/rotate` | a generator scope |
| POST | `/api/shares/{id}/revoke` | a generator scope |
| GET | `/s/{token}` | none: the visitor's page |
| GET | `/api/share/{token}` (`?k=<ticket>`) | none: the token (`200`, `401` with `passcode_required`, `404`, `429`) |
| POST | `/api/share/{token}/unlock` (`{passcode}`) | none (`200` with a ticket, `401`, `404`, `429` `locked_out`) |
| GET | `/api/share/{token}/items/{item}/{what}` (`thumb`, `media`, `poster`, `cover`, `model`, `download`) | none: the token and, with a passcode, the ticket |

## Prop Shop

Packs of game-ready 3D props from one sentence ([PROP-SHOP.md](PROP-SHOP.md)). Profile `F`, scope `3d` (painting also
needs `images`, the planner `llm`). A pack belongs to the key or user that made it; owners and `admin` keys reach
every pack. Builds run in the `batch` class. Shapes are in `packages/shared/src/prop-shop.ts`.

| Method | Path | Scope |
| --- | --- | --- |
| GET | `/api/prop-shop/info` | `3d` |
| GET, POST | `/api/prop-shop/packs` (`{prompt, count?, style?, props?}` → `202`) | `3d` |
| GET, PATCH, DELETE | `/api/prop-shop/packs/{id}` | `3d` |
| POST | `/api/prop-shop/packs/{id}/restyle` (`{style}`) | `3d` |
| POST | `/api/prop-shop/packs/{id}/items` | `3d` |
| PATCH, DELETE | `/api/prop-shop/packs/{id}/items/{n}` | `3d` |
| POST | `/api/prop-shop/packs/{id}/items/{n}/reroll`, `…/rebuild` | `3d` |
| GET | `/api/prop-shop/packs/{id}/items/{n}/picture`, `…/model`, `/api/prop-shop/packs/{id}/reference` | `3d` |
| POST | `/api/prop-shop/packs/{id}/build` (`{preset?, formats?, material?, multiview?, start?}` → `202`) | `3d` |
| POST | `/api/prop-shop/packs/{id}/cancel` | `3d` |
| GET | `/api/prop-shop/packs/{id}/download` (a zip) | `3d` |

## Recipes

Saved chains of studio steps with one or two blanks, and their runs. Profiles `F` and `P`; any generator scope
(`images`, `3d`, `sound`, `video`, `voice`) opens the routes, and each step of a run still needs the scope of what it
makes (a Write step: `llm`). A credential sees its own recipes, shared ones and the built-in examples; `admin` sees
all and may share one. Runs are private to whoever started them. [RECIPES.md](RECIPES.md) explains the recipe file
and the runner; shapes are in `packages/shared/src/recipes.ts`.

| Method | Path | What |
| --- | --- | --- |
| GET, POST | `/v1/recipes` | List; save one (`{ recipe, shared? }`, 201; 422 says in words what cannot run) |
| POST | `/v1/recipes/import` | Save a recipe file as it was exported (201) |
| GET, PATCH, DELETE | `/v1/recipes/{id}` | One recipe; change it (`{ recipe?, shared? }`); delete it (its runs' results stay) |
| GET | `/v1/recipes/{id}/export` | The recipe document, as an attachment |
| GET | `/v1/recipes/from-job/{job}` | "How this was made": `{ chain, draft, notes }` for a finished job |
| GET, POST | `/v1/recipes/{id}/runs` | Its runs; start one (`{ inputs, priority? }`, 202; 403 when a step's scope is missing, 429 over 4 runs at once) |
| GET | `/v1/recipe-runs`, `/v1/recipe-runs/{id}` | The caller's runs; one run with every step's state, jobs and result |
| POST | `/v1/recipe-runs/{id}/cancel`, `/v1/recipe-runs/{id}/resume` | Stop a run; run a failed or cancelled one again from where it stopped |
| POST | `/v1/recipe-runs/{id}/steps/{step}/pick` | `{ job_id }`: choose one of the step's results (or swap it); the steps after it run again |
| POST | `/v1/recipe-runs/{id}/steps/{step}/redo` | Run one step again, and the steps that use it |

A run's `state` is `running`, `awaiting_pick`, `succeeded`, `failed` or `cancelled`; a step's is `waiting` (with
`waiting_reason`), `running`, `awaiting_pick`, `done`, `failed` or `cancelled`.

## Moonlight Shift

The wish list the idle GPUs work through at night, and the breakfast tray. Profiles `F` and `P`, any of `images`,
`3d`, `sound`, `video`; the last three rows are the owner's (`admin`, profile `F`). [MOONLIGHT.md](MOONLIGHT.md)
explains the night and its rails; shapes are in `packages/shared/src/moonlight.ts`.

| Method | Path | What |
| --- | --- | --- |
| GET | `/v1/moonlight` | The window, the shift's state and reason, the caller's wishes with estimates and their total |
| POST | `/v1/moonlight/wishes` | Leave a wish: `{ text, note?, request? }`; `request` is `{ type: "text" }`, `{ type: "job", kind, body }` (a studio request as its form made it) or `{ type: "recipe", recipe_id, inputs }` (201) |
| DELETE | `/v1/moonlight/wishes/{id}` | Take a wish off the list |
| POST | `/v1/moonlight/estimate` | What a wish would cost, without leaving it: `{ jobs, gpu_s, kwh, disk_mb, basis }` |
| GET | `/v1/moonlight/tray` | The caller's nights: wishes, results, top picks, verdicts, the collection, the expiry date |
| POST | `/v1/moonlight/tray/verdict` | `{ items: [{ job_id, verdict: "keep" \| "toss" \| "clear" }] }`; a tossed result is deleted now |
| POST | `/v1/moonlight/tray/finish` | `{ night }`: keep the top picks and what was kept, delete the rest |
| PUT | `/v1/moonlight/prefs` | `{ surprise_me }` for the caller's account |
| GET, PATCH | `/v1/moonlight/settings` | The `moonlight` config section; only the fields sent are changed (`admin`) |
| POST | `/v1/moonlight/run-now`, `/v1/moonlight/stop` | Start a shift now; end tonight's (`admin`) |

## Legacy compatibility

Moon-Pie replaces the Strata stack and the separate image, 3D, sound and video services. Existing clients keep
working when the cutover binds the old ports. The full story for users is
[MIGRATION-FROM-STRATA.md](MIGRATION-FROM-STRATA.md); this section is the route-level reference. What each old
service did and the test that checks Moon-Pie does the same is in
[apps/server/test/generators/CONFORMANCE.md](../apps/server/test/generators/CONFORMANCE.md).

### Old Strata routes

| Old route (Strata, ports 8080 / 8181 / 8182) | Moon-Pie | Notes |
|---|---|---|
| `POST /v1/chat/completions` | same | |
| `POST /v1/messages`, `/v1/messages/count_tokens` | same | |
| `POST /v1/responses` | same | |
| `POST /v1/decide`, `POST /v1/systemone` | same | Needs scope `decisions`. Uses constrained decoding; request and response shapes unchanged |
| `GET /v1/models` | same | Different entry fields: `context_length`, `capabilities`, `aliases` (the old `status`, `meta.n_ctx` and one extra entry per alias are gone) |
| `GET /models` (no `/v1`) | not provided | Use `/v1/models` |
| `GET /health`, `GET /api/health` | same | Same keys; `service` is `"moonpie"` |
| `GET /v1/active-model` | same | `backend` is `llama-server` or `external` |
| `GET` / `POST /v1/switch-model` | not provided | Every configured model is served at once; pick one with the `model` field |
| `POST /v1/load`, `/v1/unload`, `/load`, `/unload` | `POST /api/pool/models/{id}/load` \| `unload`, `POST /api/llm/models/{id}/start` | Scope `admin` |
| `GET /metrics` (JSON, primary key) | `GET /api/monitor/snapshot`; `GET /metrics` is Prometheus text | Scope `monitor:read`. `full` listeners only |
| `GET /gpu-status` | `GET /api/pool`, `GET /api/monitor/snapshot` | |
| `GET /api-keys`, `POST /api-keys`, `POST /api-keys/revoke` | `GET` / `POST /api/keys`, `PATCH` / `DELETE /api/keys/{id}` | Secrets are never listed |
| `GET /api-key-usage?range=` | `GET /api/keys/{id}/usage?range=`, `GET /api/monitor/usage` | |
| `GET` / `POST /asset-api-keys*` | `/api/keys` | One key system; a key carries the scopes `images`, `3d`, `sound`, `video` |
| `GET` / `POST /settings`, `/config` | `GET` / `PATCH /api/settings` | |
| `GET` / `POST /remote-access` | `GET /api/tunnel`, `POST /api/tunnel/start` \| `stop` | |
| `GET /status`, `/v1/status`, `/props`, `/slots`, `/mcp` | not provided | `GET /api/llm` shows replicas and queues |
| `POST /internal/gpu-pool/offload` \| `place` \| `stop` | not provided | No `/internal/*` route exists on any listener |
| Port 8086 CORS relay | not provided | Set `settings.cors.origins` instead; the API then answers browsers directly, with streaming |
| `/avatar/*` on 8080 | `/avatar/*` on `full` listeners, `/v1/avatars/*` | Needs scope `avatar` |
| `/decisions-api` (doc page) | not provided | This page |

Error shape: the old stack used `{"error": {"type", "message"}}` on every route. Moon-Pie uses the dialect of the
route (see [Errors](#errors)); on OpenAI routes the object has the old two fields plus `param` and `code`.

On a `full` or `studio:*` listener with the web UI, a GET of a path that is not a route, does not start with
`/api/` or `/v1/` and has no file extension gets the web UI's page (the SPA fallback), status 200, not a JSON 404.
An old client that polled a removed route such as `/status` or `/gpu-status` there sees HTML. A `public-api`
listener answers 404 `no route GET /status`.

### Old per-service studio routes

A `studio:<kind>` listener serves the old paths, request fields, answer shapes, status words and download routes
of one service, plus `GET /health` in that service's shape, `GET /docs` and `GET /openapi.json` (those three need
no key). Errors are `{"detail": "..."}`; a missing or bad key is `401 {"detail": "Missing or invalid bearer
token"}`. Every route of a studio listener needs that studio's scope: an `images` key gets 403 on the sound
listener. Session cookies are not read there.

| Old service (port) | Listener profile | Scope | Routes served |
|---|---|---|---|
| Image, FLUX (9181) | `studio:images` | `images` | `GET /health`, `GET /v1/models`, `POST /v1/images/generations`, `GET /v1/jobs/{id}`, `GET /v1/jobs/{id}/result`, `GET` / `DELETE /v1/images`, `PATCH` / `DELETE /v1/images/{id}`, `GET /v1/images/{id}/thumb`, `GET /v1/images/{id}/file`, `POST /v1/images/{id}/cutout` \| `derive` \| `to-3d` |
| 3D Studio (9180) | `studio:3d` | `3d` | `GET /health`, `GET /v1/models`, `GET /v1/engines`, `POST /v1/assets`, `GET /v1/jobs`, `GET` / `PATCH` / `DELETE /v1/jobs/{id}`, `GET /v1/jobs/{id}/glb` \| `geometry` \| `thumb` \| `input/{index}` \| `parts`, `PUT /v1/jobs/{id}/thumb`, `POST /v1/jobs/{id}/preview` \| `segment` \| `export/{fmt}`, `DELETE /v1/jobs/{id}/parts`, `GET /v1/exports/{id}`, `GET /v1/exports/{id}/download` |
| Sound (9183) | `studio:sound` | `sound` | `GET /health`, `GET /v1/models`, `POST /v1/sounds`, `GET /v1/jobs`, `GET` / `PATCH` / `DELETE /v1/jobs/{id}`, `GET /v1/jobs/{id}/audio` \| `peaks`, `POST /v1/jobs/{id}/clip` |
| Video (9185) | `studio:video` | `video` | `GET /health`, `GET /v1/models`, `POST /v1/videos`, `GET /v1/jobs`, `GET` / `PATCH` / `DELETE /v1/jobs/{id}`, `GET /v1/jobs/{id}/video` \| `poster` \| `last-frame` \| `inputs/{name}` |

New on every studio listener (the old services did not all have them): `POST /v1/jobs/{id}/cancel` and
`GET /v1/jobs/{id}/events`.

The legacy job objects are unchanged: they have none of the new fields of the unified job object (`favorite`,
`has_thumb`, `thumb_url`, `peaks_url`), and the legacy rename (`PATCH /v1/jobs/{id}` on 3D, sound, video) takes
`name` only.

### The studio page surface

A studio listener also serves that studio's page of the web UI at `/`. The page talks to these routes, which exist
on `studio:*` listeners only:

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/api/studio/info` | none | `{"kind", "title", "version"}`: which studio this listener is (`images`, `3d`, `sound`, `video`) |
| (as unified) | `/api/studio/v1/...` | that studio's scope | The unified routes of that studio's kind under the prefix `/api/studio`, with the unified job object and the Moon-Pie error shape |

Two rules:

- **Scope**: every `/api/studio/v1/*` route needs the scope of the studio (`images`, `3d`, `sound`, `video`), the
  shared job routes included. Another generator scope is not enough: 403 `scope_denied`.
- **Kind**: `/api/studio/v1/jobs*` lists and serves only the kinds of that studio (images: image and cutout; 3D;
  sound; video). A job of another kind is 404 there. `?kind=` can only narrow the list.

What each studio has under `/api/studio/v1`: the job routes (`/jobs`, `/jobs/{id}`, `/events`, `/cancel`,
`/result`, `/files/{name}`, `/thumb`) and

| Studio | Also |
|---|---|
| `images` | Every `/images...` route of the unified surface (`generations`, `cutout`, the library, `file`, `thumb`, `derive`, `ascii`, `to-3d`) |
| `3d` | `/assets`, `/engines`, `/exports/{id}`, `/exports/{id}/download`, `/jobs/{id}/glb` \| `geometry` \| `preview` \| `export/{fmt}` \| `segment` \| `parts` \| `input/{index}` |
| `sound` | `/sounds`, `/jobs/{id}/audio` \| `clip` \| `peaks` |
| `video` | `/videos`, `/jobs/{id}/video` \| `poster` \| `last-frame` \| `inputs/{name}` |

Auth is the API key (no session cookie on a studio listener). The legacy routes at `/v1/*` are not affected.

Not served: `/redoc`, the old `/ui/*` static paths, and every `/internal/*` route.

Status: the studio listeners were not exercised here (the test server binds one `full` listener on one port).
The tables are the route registry's content for each `studio:*` profile; the server's conformance tests are
`apps/server/test/generators/legacy.test.ts` and `followups.test.ts`.

### Legacy key prefixes

Old keys are imported by hash at cutover (`moonpie-server import-legacy-keys`), so the same key string keeps
working. They are flagged `legacy` in `/api/keys` and can be rotated into a normal `mp_` key.

| Old key | Scopes the cutover imports it with |
|---|---|
| The Strata primary key | `llm`, `decisions`, `avatar`, `monitor:read`. Not `admin`: admin work is done with the owner login |
| `strata_...` (active ones) | `llm`, `decisions`, `avatar` |
| `flux_...` and the old 64-hex key of the image service | `images`, `3d` (so "make 3D model" from an image keeps working) |
| `trellis_...` and the old 64-hex key of the 3D service | `3d` |
| `sfx_...` | `sound` |
| `vid_...` | `video` |

The server does not derive a scope from a prefix: the scopes are whatever the import file says
(`{plaintext, scopes, name}` per key). The table is a suggestion for writing that file. Imported keys are named
`legacy-<service>-<label>-<id>`.

### Deliberate differences

The complete list for API clients, service by service, with what a client must change, is in
[MIGRATION-FROM-STRATA.md](MIGRATION-FROM-STRATA.md). The main ones:

| Area | Old behaviour | Moon-Pie |
|---|---|---|
| Cancelled job | Video reported `status: "failed"`, `stage: "cancelled"`; other services had no cancel | Every kind can be cancelled. The unified job says `cancelled`. On the studio listeners a cancelled job is reported as the video API did: status `failed`, stage `cancelled`, error `Cancelled` |
| `/internal/*` | Unauthenticated on the public ports | Does not exist |
| Bad key and a large upload | not specified | The key is checked before the body is read: 401, not 413 |
| Job ids | UUIDs | `img_...`, `a3d_...`, `snd_...`, `vid_...`. Export ids are job ids |
| Job visibility | Every key of a service saw the whole library | A key sees its own jobs; `admin` sees all |
| Keys | One key file per service, stored and listed in plaintext | One key system, hashed, shown once, with scopes |
| `to-3d` | Looked up a 3D key by its label | The caller needs the `3d` scope too |
| `to-3d`, picture refused by the 3D input rules | 502 `{"detail": "3D Studio refused the image: ..."}` | The legacy route keeps that 502 and text. The unified route (and `/api/studio/v1/images/{id}/to-3d`) answers 422 `image_rejected` |
| Restart | Queues were in memory | Jobs are durable; a job that was running is run again once |
| Failed image jobs | Kept in memory only | Stored |
| Exports and derived files | Never deleted | Expire (`generators.retention.utility_hours`) |
| 3D input checks | Alpha and black-border rules at submit | The same rules at submit (`Image N: <reason>`), and `background_removed` in the 202 answer. The pixels are read with ffmpeg (`generators.ffmpeg`); without it the worker makes the same checks when the job runs, so such a picture then fails the job |
| Studio `/health` | Unhealthy when the model was not loaded | A model that is not loaded is healthy (`standby`); it loads on the first job |
| Validation errors | FastAPI's list of field errors | One sentence in `detail` |
| `model` field on LLM routes | Ignored: whichever model was active answered | Resolved; unknown names are 404 unless `settings.llm.unknown_model` is `default` |
| `/v1/decide` | Prompted and validated | llama-server `json_schema` constrained decoding; same request and response |
| Extra keys with another model active | `strata_` keys got 401 while DeepSeek or GLM ran | Keys work for every model on their allow-list |
| Rate limits | None | Per address, per key, global; and a cap on open event streams and WebSockets per key and per address |

## What was verified

Run against a throwaway server (`moonpie-server` 0.1.0, one `full` listener, one `external` LLM entry pointing at
a small local development model, a simulated GPU pool):

- Verified with the commands shown: `/health`, `/api/health`, `/v1/active-model`, `/v1/models`,
  `/v1/chat/completions` (plain, streaming, `reasoning_effort`, `X-MoonPie-Priority`), `/v1/completions`,
  `/v1/responses`, `/v1/messages`, `/v1/messages/count_tokens`, `/v1/embeddings` (the 400 for a model without
  embeddings), `/v1/decide`, `/v1/batches` (create, list, results), the error examples, the 429 with
  `Retry-After`, `/api/auth/login`, `/api/keys` (create, list, rotate, patch, usage, delete), `/api/settings`
  (patch), `/api/system`, `/api/system/update-check`, `/api/system/backup` and `/restore` (including the restart
  that applies it), `/api/services`, `/api/llm`, `/api/tunnel`, `/api/setup/status`, `/api/audit`, `/api/models`,
  `/api/pool` (snapshot, drain, resume, patch, switches), the monitor routes (`snapshot`, `stream`, `series`,
  `usage`, `requests`, `alerts`, `lifetime`, `/metrics`), the `hosts` mapping to `public-api`, and the agent
  routes shown in [AGENTS.md](AGENTS.md).
- Not run here: every generator create and download route (no GPU workers), the `studio:*` listeners, the web
  tools with the tools enabled, TOTP, user management, the tunnel start and stop, the two WebSockets, and the
  SDK snippets.
- Added later from the code and the route registry, and not run: `GET /api/auth/whoami`, the preferences routes,
  the model download routes, the desktop app downloads, the restore options and `GET` / `DELETE
  /api/system/restore`, the `/api/studio/*` surface, job thumbnails and favourites, `image_rejected`, the open
  stream cap, the setup token rule, the Anthropic `request_id`, `request-id` header, `msg_` ids and `ping` events,
  and the snake_case pool tunables. The server's tests cover them (`apps/server/test/`: `security/`,
  `generators/followups.test.ts`, `integration/anthropic-dialect.test.ts`, `integration/session.test.ts`,
  `integration/model-download-persist.test.ts`).
- The route tables were checked again against `ctx.routes.list()` of a server built with every extension: no
  route of the registry is missing from this page.
- The `: queue N` comment lines were not observed in these runs because no request had to wait; their format is
  from `apps/server/README.md` and `settings.queue.heartbeat_s`.
