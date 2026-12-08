# @moonpie/server

The Moon-Pie server core: listeners and profiles, auth, rate limits, the queue, the LLM router, batches, usage
accounting, the child supervisor and the admin API. The contract it implements is `docs/ARCHITECTURE.md`
(sections 2 to 8, 12 and 13); the types of that contract live in `packages/shared`.

Built on the core as extensions (see [Plugging in](#plugging-in)): the GPU pool ([The pool](#the-pool-srcpool)), the
generator APIs ([Generators](#generators-srcgenerators)), the monitor sampler, and server-side agents and projects.

## Run it

```sh
npm install                                  # at the repo root
npm run build -w @moonpie/shared -w @moonpie/server

export MOONPIE_HOME=~/moonpie-data           # default when unset
apps/server/bin/moonpie-server doctor        # inspects node, config, database, secrets, binaries, model files; changes nothing
apps/server/bin/moonpie-server create-owner --username owner     # prompts for a password; finishes setup
apps/server/bin/moonpie-server create-key --name laptop --scopes llm,decisions    # prints the key once
apps/server/bin/moonpie-server start         # listeners from config.json (default 127.0.0.1:7700, profile full)
```

A first start with no `config.json` writes one with every default. Without `create-owner`, open the web UI and
paste the one-time token from `secrets/setup-token` (0600; the start log names the file, never the token). Every
`/api/setup/*` mutation needs it in `X-MoonPie-Setup-Token`, from the machine itself too; `GET /api/setup/status`
is public and answers `{setup_complete, allowed, token_required}`. The token file is removed when setup completes.

Tests: `npm test -w @moonpie/server` (vitest; integration tests boot real servers on ports 7710 to 7799 against the
fake llama-server in `test/fake-llama.mjs` and, for the pool and generators, `workers/dev/fake_worker.py` on ports
9500 to 9599 with a simulated 4-GPU machine; they need `workers/.venv`). Type check: `npm run typecheck -w @moonpie/server`.

## CLI

| Command | What it does |
|---|---|
| `start [--log stdout\|file]` | Run the server. SIGINT / SIGTERM drain requests, stop children, close the database |
| `migrate` | Create or upgrade the database, print its schema version, then exit |
| `create-owner --username U [--password-stdin] [--must-change-password \| --no-must-change-password]` | Create the owner (password from stdin, `$MOONPIE_OWNER_PASSWORD`, or a prompt) and mark setup complete. A password from stdin or the environment was made by a script, so by default the owner must choose their own at first sign-in; one typed at the prompt was chosen by the owner, so not. The two flags decide it either way |
| `revoke-access [--sessions [--username U]] [--keys]` | Break-glass ([OPERATIONS.md](../../docs/OPERATIONS.md#break-glass)): end every web session (or one user's) and/or disable every enabled API key, straight in the database; works with the server running or stopped. Audited (`cli.revoke_access`) |
| `reset-password --username U [--password-stdin] [--keep-totp]` | The last way back into an account: sets a new password (prompted twice, or from stdin) that must be changed at the next sign-in, turns two-factor sign-in and its backup codes off (`--keep-totp` leaves them), ends every session of the user, voids pending email codes, and is audited (`cli.reset_password`). Only someone who can run commands as the service user can use it |
| `mail-password [--password-stdin] [--remove]` | Store the SMTP password for outgoing mail, sealed with the master key, in `secrets/smtp-password` (prompted, or from stdin), or remove it. The rest of the mail setup is `settings.mail` |
| `mail-test --to A` | Send a test email with the current `settings.mail`; exit code 1 with the SMTP server's reason when it cannot be sent |
| `publish-desktop --dir D [--keep N]` | Publish desktop app builds from a folder into `web.downloads_dir` (served at `/downloads`): release names only, atomic replace, `SHA256SUMS` merged, the newest N versions kept (default 2). The same rules as `PUT /api/system/downloads/{name}` |
| `create-key --name N --scopes a,b [--priority …] [--models …] [--rpm …] [--tpm …] [--max-concurrent …] [--monthly-token-quota …] [--daily-job-quota …] [--ip-allow …] [--expires-in-days …] [--note …]` | Create an API key. The key goes to stdout, the description to stderr |
| `import-legacy-keys --file F` | Import keys of the old stack. `F` is a JSON array of `{plaintext, scopes, name}`, or `-` for stdin. Only hashes are stored; nothing of the plaintext is printed or logged; safe to run twice |
| `import-legacy-outputs --dry-run \| --apply` | Register the legacy output libraries (`ai3d/outputs/{images,3d,sound,video}`, the avatar's looks, voices and presets) as jobs and library entries of one owner (`--owner <user>` or `--key-id <id>`; default: the owner account). Original timestamps and metadata are kept; files are hard-linked (symbolic links across file systems), never moved, changed or deleted; safe to run twice. `--root`, `--avatar-data`, `--kinds`, `--link` |
| `import-legacy-usage --strata-usage F --generator-usage F [--key-map auto\|JSON\|file] [--llm-model ID] [--dry-run] [--json]` | Import the old stack's usage history into `usage_events`, so the Monitor's 1h / 24h / 7d / 30d usage tables keep their history. See [Usage history import](#usage-history-import) |
| `import-legacy-lifetime --ledger F [--power F] [--generator-usage F] [--json]` | Take the old stack's lifetime totals (tokens and energy from `lifetime.json`; image, 3D, sound and video totals from `power.json` or, without it, summed from the generator `usage.jsonl`) as the baseline of `GET /api/monitor/lifetime`. Replaces any earlier baseline, so it is safe to run twice |
| `backup-decrypt --identity K --in F.age --out F` | Decrypt an archive written while `backups.encrypt_to` was set, with the owner's age identity file (kept off the server). Same as `age -d -i K` |
| `backup --out F [--include-secrets] [--include-metrics] [--include-projects]` | Write a backup archive (0600). The same archive as `POST /api/system/backup`, without a size limit |
| `restore --file F [--config keep\|replace] [--projects] [--metrics]` | Stage an archive of any size; it is applied at the next start |
| `doctor [--json] [--workers]` | Inspect the installation and report. **Read-only**: it creates no directory, database, key or config, applies no migration and no staged restore, and binds no port (it connects to see whether one is in use). It looks for each enabled model worker's Python, script and weight files; `--workers` also runs each one's self-check (CPU only, no GPU visible, no model loaded). Exit code 0: nothing wrong (warnings allowed); 1: at least one `FAIL`; 2: the data directory is not initialised yet |
| `setup-brief [--full] [--json] [--out <file>]` | A sanitised brief of this install for an AI assistant: version, listeners (probed on loopback), network mode, tunnel and its routing, `hosts`, cookie/CORS, desktop downloads, bots, owner and key hygiene, the doctor, a ✔/✘ checklist and the next step. **Read-only**; built from an allow-list, so it holds no key, token, password, TOTP or SMTP secret. `--full` appends [docs/AI-SETUP-BRIEF.md](../../docs/AI-SETUP-BRIEF.md). Also `GET /api/system/setup-brief` (owner session only) and Settings → Network |
| `help [command]` | The overview, or the help of one command |

Every command takes `--home <dir>` (default `$MOONPIE_HOME`, then `~/moonpie-data`), before or after the command.
`moonpie-server --help` (or `-h`) prints the overview and every command's options and exits 0; `<command> --help`
prints that command's alone, without running it; `--version` (`-v`) prints the version. A bare `moonpie-server`
prints the overview and exits 1. An unknown command, an unknown option, or an option that belongs to another command
is refused with exit code 1 and a pointer to `--help`, before anything is opened or written. Exit code: 0 on success, 1
on any error (the message is on stderr), and what `doctor` documents for itself.

The commands, their help and the option parser come from one table (`COMMANDS` in `src/cli.ts`; `src/index.ts` is only
the entry point), and `test/unit/cli.test.ts` holds `--help` and this section against it.

## Data directory

```
config.json            settings (below); written atomically, re-read when edited on disk
secrets/               0700: master.key (0600, AES-256-GCM key for values sealed in the database),
                       tunnel-token, setup-token (until setup completes), upstream tokens,
                       hf-token (optional: a Hugging Face token for gated model downloads)
db/moonpie.sqlite      users, sessions, api_keys, requests, usage_events, batches, audit_log, switches,
                       jobs (for the generators)
db/metrics.sqlite      the monitor's metric_samples, metric_rollup_1m, metric_rollup_1h (own file and schema version,
                       `src/monitor/metrics-db.ts`; safe to delete while the server is stopped: only charts are lost)
logs/                  server.log (with --log file) and one rotated log per child (20 MB x 5)
state/                 pid files of children (used to clean up leftovers after a crash), model-downloads.json
                       (the list of model downloads, kept across restarts)
```

## Config reference

`config.json` is validated against `ConfigSchema` (`packages/shared/src/config.ts`), which holds every default and
description; `GET /api/settings/schema` serves it as JSON Schema. `listeners`, `hosts` and `web` need a restart;
everything else applies at once, whether changed through `PATCH /api/settings` or by editing the file.

```jsonc
{
  "listeners": [
    { "name": "main",   "host": "127.0.0.1", "port": 7700, "profile": "full" },
    { "name": "public", "host": "127.0.0.1", "port": 8182, "profile": "public-api" }
    // profile: "full" | "public-api" | "studio:images" | "studio:3d" | "studio:sound" | "studio:video"
  ],
  "hosts": { "api.example.com": "public-api" },   // Host header -> profile; only narrows a "full" listener
  "web": { "dir": "/path/to/apps/web/dist" },      // served on "full" listeners with SPA fallback; null = no UI
  "models": {
    "default_llm": "qwen3.8-27b",                  // what "default" and a missing model resolve to
    "llm": [
      { "id": "qwen3.8-27b", "type": "llama-server", "aliases": ["qwen3.8-flash-next"],
        "binary": "/opt/llama.cpp/build/bin/llama-server",       // default: settings.llm.binary
        "gguf": "/models/llm/Qwen3.8-27B-Q4_K_M.gguf",
        "mmproj": "/models/llm/mmproj.gguf",                      // optional: vision
        "draft": { "model": "/models/llm/mtp.gguf", "spec_type": "draft-mtp", "n_max": 5 },   // optional
        "ctx_per_slot": 32768, "parallel": 4,                     // llama-server gets -c 131072 -np 4
        "home": [0], "gpu_layers": 999, "vram_mb": 22000,         // home [] = CPU only
        "min_replicas": 1, "max_replicas": 3, "idle_ttl_s": 900,
        "extra_args": ["--reasoning-format", "deepseek"], "load_timeout_s": 600,
        // Context memory (docs/SWARM.md): -ctk/-ctv (and -ctkd/-ctvd for a draft), --kv-unified, -c, --cache-ram
        "kv_cache_type": "f16", "kv_unified": false, "ctx_total": null, "cache_ram_mb": 16384,
        "long_context_model": null, "native_ctx": 262144 },
      { "id": "small", "type": "external", "url": "http://127.0.0.1:18500", "slots": 4,
        "upstream_model": "name-the-upstream-uses", "api_key_secret": "upstream-token" }      // never started or stopped
    ]
  },
  "pool": { "gpus": [{ "index": 0, "vram_mb": 32768 }] },         // see "The pool" for the whole section
  "generators": {},                                               // see "Generators"
  "monitor": {}, "agents": {},                                    // open sections for the other teams
  "settings": {
    "limits":  { "ip_rpm": 600, "ip_auth_failures_per_min": 30, "global_rpm": 0, "body_bytes": 1048576, "llm_body_bytes": 67108864,
                 "streams_per_credential": 32, "streams_per_ip": 64 },   // open SSE streams + WebSockets; 0 = unlimited
    "queue":   { "max_length": 512, "max_wait_s": { "interactive": 300, "standard": 900, "batch": 86400 },
                 "aging_s": { "interactive": 0, "standard": 60, "batch": 300 }, "heartbeat_s": 10 },
    "auth":    { "session_ttl_s": 1209600, "lockout_threshold": 8, "lockout_s": 900, "cookie_secure": "auto",
                 "require_owner_email": true },                  // ask owners for a verified recovery email at sign-in
    "mail":    { "enabled": false, "host": "smtp.gmail.com", "port": 587, "secure": "starttls",   // starttls | tls | none
                 "username": "me@gmail.com", "from": "Moon-Pie <me@gmail.com>", "reply_to": "",
                 "base_url": "https://ai.example.com",           // for links in emails; empty = codes only in recovery mail
                 "allow_invalid_cert": false, "timeout_s": 20 }, // password: secrets/smtp-password (sealed), never here
    "cors":    { "origins": [] },                                 // empty = same origin only
    "logging": { "level": "info", "store_bodies": false, "body_max_bytes": 262144, "retention_days": 400 },
    "llm":     { "binary": "llama-server", "port_base": 7300, "autostart": true, "min_residency_s": 60,
                 "upstream_idle_timeout_s": 600, "unknown_model": "reject",
                 "messages_ping_s": 10 },
    "batches": { "max_items": 1000, "max_concurrency": 4, "result_retention_days": 30 },
    "web_tools": { "enabled": false, "search_provider": "duckduckgo", "max_fetch_bytes": 2000000, "timeout_s": 20 },
    "models":  { "download_hosts": ["huggingface.co", "cdn-lfs.huggingface.co", "*.hf.co"], "max_concurrent_downloads": 1, "disk_reserve_mb": 4096 },
    "tunnel":  { "enabled": false, "binary": "cloudflared", "metrics_port": 20241 }
  }
}
```

Ports: managed llama-server replicas take the next free loopback port from `settings.llm.port_base` (7300) up, model
workers from `pool.worker_port_base` (9300, 200 ports), and cloudflared's metrics server binds
`settings.tunnel.metrics_port` (20241, cloudflared's usual port). Both defaults are outside 7700 to 7799, which the
staging listener and the tests use. Another cloudflared on the same machine (the old stack's, until cutover) holds
20241 already: give a staging server with its own tunnel a different `metrics_port`; `doctor` warns when the port is
taken.

`settings.llm.unknown_model: "default"` serves a request that names an unknown model with the default model. The old
stack ignored the `model` field, so set this at cutover if existing clients send arbitrary names.

## HTTP surface

Routes and their paths are in `packages/shared/src/routes.ts` (`ROUTES`). Every route is declared in a `RouteDef`
with the profiles that expose it; a listener builds its router only from the routes of its profile, so an admin
route cannot be reached through a `public-api` or `studio:*` listener at all (it is a 404 there).

| Area | Routes | Auth |
|---|---|---|
| LLM | `/v1/models`, `/v1/chat/completions`, `/v1/completions`, `/v1/embeddings`, `/v1/responses`, `/v1/messages`, `/v1/messages/count_tokens`, `/v1/batches*` | scope `llm` |
| Decisions | `/v1/decide`, `/v1/systemone` | scope `decisions` |
| Agent helpers | `/v1/tools/web-search`, `/v1/tools/web-fetch` | scope `agents` |
| Legacy | `/health`, `/api/health`, `/v1/active-model` (`/health` on `studio:*` listeners is the legacy service's own, see Generators) | none |
| Monitor | `/api/monitor/*`, `GET /metrics` (Prometheus text). `full` listeners only: a `public-api` listener serves no monitor route, `/metrics` included (ARCHITECTURE section 4) | scope `monitor:read` |
| Who am I | `GET /api/auth/whoami` (on `full` and `public-api`): the credential in use, as `WhoAmI`: `kind`, `id`, `name`, `role`, `scopes`, `priority`, `models`, `limits`, `usage`, `ip_allow`, `expires_at`, `legacy`, `policy.<area>` (caps an extension puts on the credential; `policy.agents.max_mode`), `server`. Never the secret | any valid key or session |
| Account | `POST /api/auth/password`, `POST`/`DELETE /api/auth/email`, `POST /api/auth/email/verify`, `POST /api/auth/email/skip`, `POST /api/auth/totp/backup-codes`; signed out: `POST /api/auth/recover` (always 202), `POST /api/auth/recover/complete` | session; the two recovery routes are public |
| Mail | `GET /api/mail` (status, never the password), `PUT`/`DELETE /api/mail/password`, `POST /api/mail/test` | `admin` |
| Admin | `/api/auth/*`, `/api/keys*`, `/api/settings*`, `/api/models*`, `/api/llm*`, `/api/audit`, `/api/system*`, `/api/services*`, `/api/tunnel*`, `/api/setup/*` | session or scope (`admin`, `keys:manage`, `monitor:read`) |

A session is accepted wherever a scope is required, with the scopes of its role (`ROLE_SCOPES`): owner all,
operator everything but `admin`, viewer `monitor:read`. Session cookies are only read on `full` listeners.

Moon-Pie extensions on generation routes: request header `X-MoonPie-Priority` (can lower the class, never raise it
above the key's), response header `X-MoonPie-Queue-Position` (0 = a slot was bound at once), `: queue N` SSE
comments while a streaming request waits, and `X-MoonPie-Request-Id` on every response.

### What the router does to a request

Verified against llama-server build b10507:

- The `model` field is resolved (id, alias, `default`), replaced by the upstream's name, and rewritten back to the
  public id in the response. Streams pass through byte for byte apart from that one field.
- Streaming chat and completions always ask the upstream for `stream_options.include_usage` so usage can be
  recorded. If the client did not ask, the usage chunk is removed and `timings` are put back on the final chunk,
  which is exactly what llama-server sends without the option.
- `/v1/messages` answers in the documented Anthropic shape. llama-server differs in three places, which the router
  corrects in the complete answer and in the stream (`message_start` and `content_block_start` are re-serialized,
  every other event passes untouched): the id is `msg_…` (not `chatcmpl-…`), tool-use ids are `toolu_…`, and
  `usage` always has `cache_creation_input_tokens` (0) beside `cache_read_input_tokens`; a thinking block always has
  a `signature` (empty). `type`, `role`, `stop_reason` (`end_turn`, `max_tokens`, `stop_sequence`, `tool_use`),
  `stop_sequence` and the token counts were already right. A full queue answers 503 `overloaded_error`, not 529.
- `/v1/messages` streams carry `ping` events (`event: ping`, `data: {"type": "ping"}`) as the Anthropic API sends
  them: one right after `message_start`, and one every `settings.llm.messages_ping_s` seconds (10; 0 = none at all)
  for as long as the stream is open, the wait in line included (there they sit between the `: queue N` comments,
  before `message_start`; the Anthropic SDKs drop pings before any event handling). A ping is only ever written
  between two whole events. Other dialects get none.
- Every response on a `/v1/messages*` path (success, stream, error, 404) has a `request-id` header with the same
  value as `X-MoonPie-Request-Id`, and Anthropic-shaped error bodies carry it as a top-level `request_id`
  (`{"type":"error","error":{…},"request_id":"req_…"}`): errors raised before the handler (auth, rate limit, body
  limit, unknown path, the 503 while the server restarts) and `error` events inside a stream included. OpenAI- and
  Moon-Pie-shaped errors are unchanged. The id is the `id` of the request's row in the request log.
- Usage comes from `usage` / `timings` (chat, completions), `message_start` + `message_delta` (Anthropic) or
  `response.completed` (Responses). A stream that is cut short is charged one token per output event.
- `reasoning_effort` values `off | minimal | disabled | false` (and `reasoning.effort`) become `none` on chat.
  Anthropic `thinking: {"type": "disabled"}` becomes `chat_template_kwargs.enable_thinking = false`, because
  llama-server's `/v1/messages` ignores the Anthropic switch.
- Upstream errors are re-shaped into the dialect of the route. Once a stream has started, errors arrive in-stream
  (`data: {"error": …}` + `[DONE]`, Anthropic `event: error`, or a Responses `error` event).
- `/v1/messages/count_tokens` does not take a slot when a replica is up.

### Model downloads

`admin` scope, `full` listeners only (`src/admin/model-download.ts`, `model-download-routes.ts`).

| Route | |
|---|---|
| `POST /api/models/downloads` | `{url, filename?, sha256?, overwrite?, register?}` -> 202 `ModelDownload`. `register: {id, ...}` (fields of a managed model; `gguf` is filled in) adds the model to `models.llm` when the file is complete |
| `GET /api/models/downloads` | `{downloads: ModelDownload[], hf_token_configured}`. The list survives a restart (every unfinished download and the newest 50 finished ones) |
| `GET /api/models/downloads/{id}` | State: `queued \| downloading \| verifying \| done \| failed \| cancelled \| interrupted`, `bytes`, `total`, `speed_bps`, `eta_s`, `resumed_from`, `queue_position`, `sha256`, `error`, `resumable`, `partial_bytes` |
| `POST /api/models/downloads/{id}/resume` | Run an `interrupted`, `failed` or `cancelled` download again under the same id -> 202 `ModelDownload` (409 in any other state, or when the target is now taken). The partial file is continued |
| `GET /api/models/downloads/{id}/events` | SSE: `progress` (a `ModelDownload`, at most 4 a second), then `done` |
| `DELETE /api/models/downloads/{id}` (`?keep_part=1`) | Cancel a queued or running download (the partial file is removed unless `keep_part`); forget one at rest (a `done` file stays; the partial file of an interrupted, failed or cancelled one is removed unless `keep_part` or another download of that file is using it) |
| `POST /api/models/{id}/checksum` | `{sha256?}` -> `{file, size, sha256, matches}` for a registered model's GGUF, hashed as a stream |

Settings (`settings.models`): `download_hosts` (default `huggingface.co`, its `cdn-lfs*` hosts and `*.hf.co`),
`max_concurrent_downloads` (1; more wait in line, at most 20), `disk_reserve_mb` (4096).

- **Source**: https only, no credentials in the URL, host on `download_hosts`. Every redirect hop is checked against
  the same list, resolved, required to be a public address and pinned to it, so neither a redirect nor DNS can point
  the server at loopback, the LAN or a metadata address.
- **Destination**: `models/llm/<filename>` only. The name is taken as given or refused (letters, digits, `.`, `-`, `_`,
  ending `.gguf`); an existing file is never replaced without `overwrite: true`. Data goes to `<filename>.part` and is
  renamed when complete and verified.
- **Resume**: a `.part` of the same URL continues with `Range` and `If-Range` (ETag kept in `<filename>.part.json`); a
  200 answer restarts the file. A dropped connection is retried four times; after that, after a cancel with
  `keep_part`, or after a server restart, `POST …/{id}/resume` (or the same request again, as a new download) goes on
  from the partial file.
- **Across restarts**: the list is in `state/model-downloads.json` (0600; rewritten when a download changes state, not
  per chunk). A download that was queued or running when the server stopped, or died, is listed as `interrupted`
  (`resumable: true`, `partial_bytes` = what is on disk). Nothing runs again by itself: resume is explicit, and it
  repeats every check of a new request (allow-list, target file, `register`).
- **Gated and private Hugging Face repositories**: put an access token in `secrets/hf-token` (one line, mode 0600; no
  restart needed, it is read when a transfer starts). It is sent as `Authorization: Bearer` to `https://huggingface.co`
  only, decided per redirect hop, so the CDN a `resolve` link redirects to never receives it, and neither does any
  other allow-listed host. It is never logged, never returned (`hf_token_configured` is a boolean), never written to
  the list, the part file or the audit log, and it is not in a backup. A 401 or 403 from the hub fails the download
  with a message that names `secrets/hf-token`. A token file readable by other users is used, with a warning in the
  log; one that is not a single token on one line is ignored, with a warning.
- **Integrity and disk**: `sha256` covers the whole file (resumed part included); a mismatch fails the download and
  removes the file. Refused before the first byte when the announced size plus the reserve does not fit; stopped and
  removed when the stream runs past the announced size.
- Every request, resume, cancel and outcome is in the audit log (`model.download*`).

## Plugging in

Everything another team needs is exported from `src/app.ts` (the package entry). The single place to wire an
extension in is `src/extensions.ts`.

### 1. Register an extension

```ts
// src/generators/index.ts
import type { ServerExtension } from '../app.js';
import { API_PROFILES } from '../app.js';

export const generators: ServerExtension = {
  name: 'generators',
  register(ctx) {                       // before listeners are built: add routes here
    ctx.routes.add({
      method: 'POST', path: '/v1/images/generations',
      profiles: API_PROFILES,           // ['full', 'public-api']; ADMIN_PROFILES = ['full']; or ['studio:images'], ['studio:*']
      auth: { scope: 'images' },        // 'public' | 'session' | 'setup' | 'authenticated' | { scope } | { anyScope }
      dialect: 'moonpie',               // error shape: 'moonpie' (default) | 'openai' | 'anthropic'
      bodyLimit: 32 * 1024 * 1024,      // bytes; default settings.limits.body_bytes; non-JSON bodies arrive as a Buffer
      generation: true,                 // counts against settings.limits.global_rpm
      stream: true,                     // a long-lived event stream: takes a slot of settings.limits.streams_per_*
      handler: async (rc) => ({ id: 'img_…' }),   // return JSON, a Buffer, or undefined (204); throw ApiError
    });
  },
  start(ctx) {},                        // after listeners are up
  stop(ctx) {},                         // on shutdown, before children are stopped
};
```

then add it to the list in `src/extensions.ts`. `rc` (`RouteContext`) carries `req`, `reply` (Fastify),
`principal` (`{kind:'key', key}` or `{kind:'session', user, …}`), `client` (`ip`, `peerLoopback`, `forwarded`,
`https`), `requestId`, `profile` and `listener`. Auth, scope checks, CSRF, IP and key rate limits, body limits,
security headers, CORS and error rendering are done before and after the handler: handlers do not repeat them.
For a stream, call `rc.reply.hijack()` and write to `rc.reply.raw`; a subscription a client may hold open for as
long as it likes (server-sent events) also sets `stream: true`, and the HTTP front then refuses it with 429 before
the handler runs when the credential or the address already holds its limit, and frees the slot when the response
closes. WebSockets: `ctx.routes.addUpgrade({ prefix, profiles, handler(req, socket, head, profile) })` (the handler
authenticates; use `authorize` from `src/auth/guard.ts` or check a key with `ctx.keys.verify`), and takes its slot
itself: `const release = ctx.streams.acquire(principalActor(principal), ip); socket.once('close', release)`.

Rules the registry enforces: a route must name its profiles, `/internal/*` cannot be registered, and the same
method and path cannot be registered twice for one profile (the same path on different profiles is fine, which is
how `studio:*` adapters reuse old paths). A route with `overrides: true` takes its method and path over, on the
profiles it names, from a route registered earlier (the studios' `/health` replaces the server's own there).

Three more things a route or an extension can declare:

- `auth: { anyScope: ['images', '3d', ...] }` for a route several scopes may use (the credential must hold one of
  them; the handler narrows by what it serves), and `auth: 'authenticated'` for any valid key or session.
- `renderError: (error) => ({ status?, body, headers? })` on a route: its own shape for every error the route answers,
  the ones raised before the handler runs (401, 403, 413, 429) included. With these two a surface that speaks another
  API's error format, or that serves several scopes, can declare its real `auth` rule instead of registering `public`
  and authenticating in the handler. That matters for uploads: for a `public` route the server reads at most
  `settings.limits.body_bytes` from a caller that shows no valid credential, whatever the route's own limit.
- `configSchema: { section, schema }` on the extension: the zod schema of its config section. A change that makes
  the section invalid is then refused by `PATCH /api/settings` (and an invalid edit of the file is ignored), and
  `GET /api/settings/schema` describes the section. `ctx.credentialPolicies.set('<area>', (principal) => ({...}))`
  adds the extension's caps for a credential to `GET /api/auth/whoami`.

### 2. What the context gives you (`AppContext`, `src/context.ts`)

| Field | Use |
|---|---|
| `config` (`ConfigStore`) | `config.value` (whole config), `config.settings`, `config.patch()`, event `change`. Your section (`pool`, `generators`, `monitor`, `agents`) is an open object: validate it with your own zod schema |
| `db` (`Database`) | `run / get / all / transaction`. Tables for you already exist: `jobs`, `switches` (the `metric_*` tables of migration 2 are gone again: metrics live in `db/metrics.sqlite`. Migration 5 drops them where they are empty; where an older version left rows, those are moved over in the background after the start and each table is dropped when the move has emptied it, never before). New tables: append a migration to `src/db/migrations.ts` (never edit an existing entry) |
| `supervisor` (`Supervisor`) | `add(ChildSpec)` → `SupervisedChild` (`start()`, `stop()`, `restart()`, `status()`, events `state`, `healthy`, `unhealthy`, `exit`); `get`, `list`, `remove`, `stopAll`. Children run in their own process group with a minimal environment, log to `logs/<id>.log`, are health-checked, restarted with backoff and killed as a group. They appear in `/api/services` |
| `replicas` (`ReplicaControl`) | `ensureReplica(modelId, gpu, cause?)`, `stopReplica(id, {drain, cause})`, `setDraining(id, bool)`, `listReplicas()`, `freeSlots(modelId)`, `capacity(modelId)`; events `capacity`, `occupancy`, `state`, `failed` |
| `queue` (`QueueManager`) | `demand(modelId)`, `snapshot(modelIds)`, event `demand` (`DemandSignal`). For non-LLM models create your own `new QueueManager(yourSlotSource, () => ctx.config.settings)`: the class only needs a `SlotSource` (`tryAcquire`, `freeSlots`, `capacity`) |
| `llm` (`LlmGateway`) | `admit(principal, model, priority?)` then `runJson({admission, requestId, route, kind, body, clientIp, signal})` (a JSON answer) or `runStream({...the same})` (resolves with `{requestId, queuePosition, headers, body: ReadableStream<Uint8Array>, finished}`: the SSE bytes of the HTTP route): an in-process, queued, accounted LLM call. Apply `limits.checkKey` / `limits.checkGlobal` first, as the HTTP layer does before a handler |
| `usage` (`UsageRecorder`) | `recordEvent({key_id, kind, model, jobs, units, …})` for generator jobs; `dayJobs(keyId)` to enforce `daily_job_quota`; `monthTokens`, `keyUsage`, `listRequests` |
| `keys`, `users`, `sessions`, `audit`, `limits`, `secrets`, `models`, `tunnel`, `log`, `paths` | as named. `audit.record({action, actor, target, ip, detail})` for every admin action you add |

### 3. Per team

**Pool** (`src/pool/`): implement `SchedulerPolicy` (`src/llm/policy.ts`) and return it from `schedulerPolicy()` in
`src/extensions.ts`:

```ts
interface SchedulerPolicy {
  start(host: SchedulerHost): void | Promise<void>;   // host: { replicas, models, config(), demand(modelId), log() }
  onDemand(signal: DemandSignal): void;               // queue changed, or once a second while requests wait
  onConfigChange?(): void;
  stop(): void | Promise<void>;
}
```

The router and queue never start or stop a replica: they emit demand, the policy calls
`replicas.ensureReplica(modelId, gpu)` / `stopReplica(id, {drain: true, cause: 'evict: …'})`. Replica ids are
`<model>@gpu<N>`, `<model>@cpu` or `<model>@external`. Loads and unloads are written to `switches` by the replica
manager; write your own rows for non-LLM models. The built-in `DefaultSchedulerPolicy` (min replicas on the home
GPU, start on demand, swap when two LLMs do not fit `pool.gpus[].vram_mb`, idle TTL) is the reference. Register
`/api/pool/*` in your extension; the snapshot shapes are `PoolSnapshot` etc. in `packages/shared/src/contracts.ts`.

**Generators** (`src/generators/`): register `/v1/images/…`, `/v1/jobs*` on `API_PROFILES` and the legacy surfaces
on `['studio:<kind>']`. Persist jobs in the `jobs` table (`Job`, `JobState`, `JOB_ID_PREFIX` in shared). Before
accepting a job check `key.daily_job_quota` against `ctx.usage.dayJobs(key.id)`, and report every job with
`ctx.usage.recordEvent({ jobs: 1, … })`.

**Monitor** (`src/monitor/`): write samples to its own database (`ctx.paths.metricsDbFile`, opened by `openMetricsDb`: WAL, `synchronous = NORMAL`, a checkpoint every 4000 pages, its own `PRAGMA user_version` chain in `METRICS_MIGRATIONS`). Inserts, rollups and pruning run in a worker thread (`MetricsWriter`, `src/monitor/metrics-writer.ts`) so that a commit waiting for the disk never blocks requests; the event loop keeps a second connection for reading charts. If the thread cannot start the monitor writes on that connection and logs a warning; when the disk falls more than 8 batches behind, batches are dropped and `snapshot.health` (`storage`) says so. Read `ctx.replicas.listReplicas()`,
`ctx.queue.snapshot()`, `ctx.supervisor.list()`, `ctx.usage.listRequests()`, `ctx.audit.list()`,
`ctx.tunnel.status()`, and the `requests` / `usage_events` / `switches` tables. Register `/api/monitor/*` with
`auth: { scope: 'monitor:read' }` on `ADMIN_PROFILES`.

**Agents** (`src/agents/`): implemented; see [Agents and projects](#agents-and-projects-srcagents) below.

## The pool (`src/pool/`)

One scheduler owns every GPU (ARCHITECTURE section 8). It is the `SchedulerPolicy` of the LLM replica manager and the
supervisor of the generator workers (`workers/PROTOCOL.md`), wired in `src/extensions.ts`.

| File | What |
|---|---|
| `types.ts` | The plain-data model of a decision: `ModelSpec`, `GpuState`, `ReplicaState`, `Demand`, `PoolState`, `Action`, `Tunables` |
| `decide.ts` | **The decision function**: pure `decide(state, now, tunables) -> { actions, decisions, contested }` |
| `scheduler.ts` | The executor: observes GPUs, replicas and queues, calls `decide`, starts / loads / parks / stops workers, drives LLM replicas through `ReplicaControl`, records switches, hands out worker slots (`SlotSource` of the generator queue), cleans up orphans |
| `registry.ts` | Model registry from `models.llm[]` + `pool.models` (each backed by a worker `manifest.json`) + `pool.externals` |
| `probe.ts` | `GpuProbe`: `NvidiaSmiProbe` (read-only `nvidia-smi` queries) and `FakeGpuProbe` (tests, `pool.simulate`) |
| `worker.ts` | Worker protocol client (`/health`, `/load`, `/run` NDJSON, `/cancel`, `/unload`) |
| `config.ts` | `config.pool` schema with every default |
| `index.ts` | `createPool()`, `/api/pool/*` |

### How it decides

Every tick (`pool.tick_ms`, and at once when a queue or a replica changes):

1. Replicas that must go (model removed from the config, GPU drained by an admin) are drained and unloaded when idle.
   A replica that was drained for another model is handed over the moment its jobs are done.
2. Idle borrowed replicas past their `idle_ttl_s`, and extra LLM replicas idle for `scale_in_idle_s`, are unloaded.
3. Models that need a replica are listed: **starving** (jobs waiting, no replica), **min** (below `min_replicas`, or
   pinned by an admin), **scale** (queue deeper than free slots for `scale_out_wait_s`, below `max_replicas`).
   Starving first, by class (`interactive` > `standard` > `batch`), then longest wait, then `priority`.
4. For each, a GPU from the model's `eligible` list (home first):
   - **free VRAM**: `total - reservations - foreign use >= need` (`vram_mb`, or `vram_mb_by_gpu[gpu]`);
   - else **evict idle residents**: borrowed first, then lowest priority, then least recently used, only as many as
     needed. A resident with no queue may always go; one with jobs queued only for the home model of that GPU, a
     higher class, or after rotation is due. A model's `min_replicas` on its home GPU yields at once to another model
     that is also at home there (the LLM model swap), and takes turns with any other waiting model as a last resort
     (see "Small machines" below);
   - else, for a starving model, **drain busy residents** (they finish their jobs, get no new ones, then hand over):
     a borrowed replica on the waiting model's home GPU, a resident serving a lower class, or a resident that kept a
     contested GPU for `max_service_s` (**rotation**: a long queue of one kind cannot hold a card forever).
   Taking back a home GPU from idle borrowers costs the same as free VRAM, so the pool drifts back home.
5. Never: evict a busy replica, exceed a GPU's VRAM, touch an `external` reservation, act on a GPU that is mid-switch,
   place on a draining GPU or on one the model avoids after a failed load, start a model when
   `MemAvailable - host_ram_mb < host_ram_reserve_mb`. A fresh replica is not evicted for `min_residency_s` unless a
   higher class waits or it has nothing left to do. A GPU a starving model is blocked on is kept for it (no other model
   scales out onto it).
6. Two-GPU models (`gpus_per_replica: 2`, `pairs: [[primary, partner]]`): the pair when both cards can be had; one
   card (solo) once a job has waited `solo_after_s`. One process, `CUDA_VISIBLE_DEVICES=<primary>,<partner>`.
7. **Per-job GPU constraints**: a waiting job that none of its model's replicas can run (see "Per-job GPU
   constraints") makes the model want a replica on a GPU that suits the job, exactly as if it had none; at
   `max_replicas` the replica moves instead (at once when idle with nothing else to do, drained after `max_service_s`).
8. Whatever still waits gets a reason in words (`waiting for GPU 2: image busy (2 jobs)`), shown in `GET /api/pool`
   (`decisions`, `queues[].waiting_reason`) and on the waiting job (`waiting_reason`).

#### Small machines: taking turns with the LLM's minimum replica

On a machine with one GPU (or fewer GPUs than model families) the generators have no home GPU of their own: their
manifests name cards that do not exist, so they are "borrowed" wherever they run, and the only card they may use is
the one the LLM keeps its `min_replicas` on. No `home: [0]` workaround is needed: the minimum replica takes turns.

- A model with jobs and no replica may take the home GPU of another model's minimum replica when it has **no cheaper
  option** (free VRAM, an idle resident to evict, a busy one it may drain: all of those are tried first, on every
  eligible GPU). So on the 4-GPU machine the LLM on GPU 0 is touched only when nothing else can be had.
- The minimum replica yields when it has been **idle for `min_yield_idle_s`** (20 s; not the moment it is idle: an
  agent between two model calls looks idle), or, busy or with a queue, by **rotation after `max_service_s`** (it is
  drained: running requests finish). A higher class takes it from a lower-class queue at once. It never yields inside
  its own `min_residency_s`, never to a `min` or `scale` request of another model, and never when an admin pinned it.
- It comes back: with no LLM request waiting, once the visitor is idle with nothing queued, past its residency and
  unused for `min_return_idle_s` (300 s; per model `return_idle_s`; a `split_gpus` model its `idle_ttl_s`) (that is what `min_replicas: 1` means; set `min_replicas: 0` to load the LLM on demand only). With a
  request waiting, the home model takes its card back after the visitor's running job, but not inside the visitor's
  first `min_residency_s` while the visitor still has work (a higher class does not wait for that).
- Result on one GPU under a generator flood and a trickle of LLM requests: turns of at least `min_residency_s` each,
  an LLM request waits at most one generator turn, a generator job at most one rotation, and the number of switches
  is bounded by the residency (`test/pool/decide.test.ts`, "small machines"; `test/pool/soak.test.ts`, "one GPU" and
  "two GPUs").

#### Per-job GPU constraints

A job may need more from its GPU than its model does. The legacy pool did not run a large 3D PBR bake on GPU 3, where
OpenJEV stays resident: a bake may use GPU 3 only while `target_faces x (texture_size / 4096)^2 <= 125000`
(the legacy 3D studio's rule; TRELLIS reserves 22000 MiB there instead of 24000 on GPU 1 and 30000 elsewhere).
The general mechanism:

```ts
interface SlotConstraint {            // src/queue/manager.ts; `GpuConstraint` in src/pool/types.ts
  exclude_gpus?: number[];            // GPUs the job must not run on
  vram_mb?: number;                   // VRAM the job needs on its GPU in all, when above the model's reservation there
  min_free_vram_mb?: number;          // VRAM that must be unreserved on the GPU beside the loaded model
}
```

- **Declared per op** in the worker manifest (`ops.<op>.gpu`) or in `config.pool.models.<id>.ops.<op>.gpu` (which
  replaces the manifest's entry for that op): the three fields above, applying to every job of the op, plus
  `rules: [{ over, exclude_gpus?, vram_mb?, min_free_vram_mb? }]`, each applying when the job's **cost** is above
  `over`. The cost is a number the generators compute for the op; for `bake` it is
  `target_faces * (texture_size / 4096) ** 2`. The 3D worker's existing `scheduler_rules.gpu3_pbr_budget` is read as
  `ops.bake.gpu.rules = [{ over: 125000, exclude_gpus: [3] }]` when the op declares no `gpu` of its own.
- **Resolved** by `PoolScheduler.constraintFor(modelId, op, cost?)` (undefined when the op has none), and **carried**
  by the queue: `pool.queue.acquire({ ..., constraint })`. A job is only bound to a replica whose GPUs satisfy its
  constraint (`tryAcquire(modelId, constraint)`), and a constrained job that no free replica satisfies does not
  hold up the jobs behind it.
- **Scheduling**: rule 7 above. Placement for such a job counts the job's own needs
  (`max(model need, vram_mb) + min_free_vram_mb`), so the replica lands where the job can run. The waiting reason says
  why (`a waiting 3d job cannot run on GPU 3 (it must not use GPU 3); 3d moves when it is idle, or in 212 s`), and a
  constraint no GPU of the machine satisfies is reported as such instead of moving anything.
- The headroom of `min_free_vram_mb` is checked, not reserved: a small model placed on the same GPU later can use it
  up, and the job then waits for another replica like any job its replica cannot run.

Load failure: the half-loaded worker is killed, the GPU is avoided by that model for `load_retry.avoid_gpu_s`, the
model backs off (`backoff_s`, doubling), and whoever was evicted is brought back by the next decision (rollback).
After `max_failures` in a row the model is **unhealthy**: its queue fails with the reason, new jobs get 503 with it,
`GET /api/pool` shows it; `POST /api/pool/models/{id}/load` (or `unhealthy_retry_s`) clears it. The same holds for
LLM models: a request waiting for a load that fails **stays queued** while the scheduler retries (another GPU, or the
same one after the back-off) and is answered with 503 `model_unavailable` and the reason only when the model is
declared unhealthy; a request for an unhealthy LLM is refused at once (`SchedulerPolicy.retriesFailedLoads`,
`SchedulerHost.failQueue`; with the built-in `DefaultSchedulerPolicy` a failed start still answers 503 at once). A worker that dies
under a ready replica is removed at once, its job is run again (`generators.max_attempts`), and the death counts as a
failure with back-off but no avoid.

Foreign VRAM: per-process usage from `nvidia-smi --query-compute-apps`; anything that is not one of the scheduler's
live replicas (by process group) is unavailable, minus declared `externals`. Without a process list:
`used - all reservations`. After an unload the scheduler waits up to `wait_free_s` for the memory to really be free.

Parking (`pool.models.<id>.park: true`, workers with `supports_park`): an evicted model keeps its process with the
weights in host RAM (`/unload` mode `park`) and reloads in seconds; ended after `park_ttl_s`.

Orphans: every child the scheduler starts is recorded in `state/pool-children.json` with its pid and process start
time. At boot, a recorded pid whose start time still matches is killed as a group (SIGTERM, then SIGKILL), and
`/dev/shm/moonpie-*` files of this user are removed.

Every load, unload, eviction and rotation is a row of `switches` (`action`, `cause`, `gpu`, `duration_ms`, `ok`,
`detail`: `gpus`, `from`, `unload_ms`, `load_ms`, `error`, `parked`). LLM rows are written by the replica manager with
the cause the scheduler gives it.

### Admin routes (`full` listeners)

| Route | Scope | |
|---|---|---|
| `GET /api/pool` | `monitor:read` | `PoolSnapshot`: `gpus` (residents, reservations, free, foreign, avoid), `replicas` (state, jobs, since, `drain_for`, `waiting_for`), `queues` (by class, oldest wait, `waiting_reason`), `leases`, `models` (with health), `switches`, `decisions`, `decision_log`, `host`, `problems`, `tunables` (`PoolTunables`: the snake_case names and nesting of `config.pool`, exactly what `PATCH /api/pool` takes, so what is read can be sent back) |
| `GET /api/pool/switches?limit=` | `monitor:read` | the switch log, newest first |
| `GET /api/pool/events` | `monitor:read` | SSE: `snapshot`, then `switch`, `replica`, `decisions` |
| `POST /api/pool/models/{id}/load` | `admin` | pin: load and keep; clears an unhealthy mark |
| `POST /api/pool/models/{id}/unload` | `admin` | unpin and unload once idle |
| `POST /api/pool/gpus/{n}/drain` \| `resume` | `admin` | empty a GPU and place nothing there; kept across restarts |
| `PATCH /api/pool/models/{id}` | `admin` | any field of `pool.models.<id>` (`ops` included); for an LLM: `home, vram_mb, host_ram_mb, min_replicas, max_replicas, idle_ttl_s, eligible, priority` |
| `PATCH /api/pool` | `admin` | the tunables below: `tick_ms`, `min_residency_s`, `max_service_s`, `host_ram_reserve_mb`, `scale_in_idle_s`, `scale_out_wait_s`, `min_yield_idle_s`, `min_return_idle_s`, `warm_start_delay_s`, `wait_free_s`, `vram_slack_mb`, `park_ttl_s`, `load_retry`, `externals`. Answers `{ ok, tunables }` in the same names |

All of them write `config.json`; in process the scheduler is an `EventEmitter` (`switch`, `replica`, `lost`,
`decisions`, `unhealthy`) and the monitor reads `snapshot()` through `monitorHooks(ctx).setPoolProvider`.

### Model memory (`src/preload/`)

The preloader keeps model files in RAM beside the pool (OPERATIONS.md, "Model memory and preloading"; config
section `preload`, schema `PreloadConfigSchema` in `packages/shared/src/preload.ts`; routes `/api/preload/*`).

| File | What |
|---|---|
| `service.ts` | `PreloadService`: status, plan, apply, the work queue (warm = read through into the page cache; pin = copy to tmpfs), re-warm timer, release of pinned copies when the pool waits for host RAM or RAM is below the floor, load timeline |
| `budget.ts` | Pure rules: priority order, floor, pin / warm budget, the "what fits" planner, release order, load estimates |
| `io.ts` | `StreamGate` (one stream per disk, `exclusive_paths` read alone, `max_streams`), throttled `readThrough` / `copyThrough` |
| `pins.ts` | `PinStore` (copies + `index.json`, stale check by size / mtime / inode, cleanup) and `preloadedPath()`, which `llm/command.ts` uses for `-m`, `--mmproj` and the draft |
| `system.ts` | `/proc/meminfo`, memory PSI, mountinfo and `/sys` disk lookup, `mincore` through `fincore` (Python fallback) |
| `models.ts` | Which files a model loads: LLM gguf / mmproj / draft; a generator's weight files from its manifest |
| `index.ts` | The extension, the routes, the monitor source (`preload.*` metrics) |

The host-RAM gate of `decide.ts` and the preloader's budget both use `src/pool/ram.ts`. Pinned copies are tmpfs, so
`MemAvailable` (and with it the gate) already leaves them out; the preloader watches the pool's decisions and frees
copies when a model waits with a `host RAM` reason. The pool's boot cleanup of `/dev/shm/moonpie-*` skips
`moonpie-preload`, which the preloader checks itself. Tests: `test/preload/` (planner, throttling, PSI and mount
parsing, path mapping and fallback, release order, and an HTTP test that starts a replica from a pinned copy).

### `config.pool`

```jsonc
{
  "enabled": true,                 // false: only LLM replicas are placed, no generator worker is started
  "gpus": [{ "index": 0, "vram_mb": 32768, "name": "Tesla V100" }],   // fills in for GPUs nvidia-smi does not report; THE machine with simulate. `name` is optional (shown in the UI)
  "simulate": false,               // true: no nvidia-smi, `gpus` is the inventory (development)
  "nvidia_smi": "nvidia-smi",
  "tick_ms": 1000, "probe_ttl_ms": 2000,
  "min_residency_s": 60,           // hysteresis
  "max_service_s": 300,            // rotation
  "host_ram_reserve_mb": 4096,
  "scale_in_idle_s": 120, "scale_out_wait_s": 3,          // LLM elasticity
  "min_yield_idle_s": 20,          // a minimum replica (the LLM at home) yields to a waiting model after this long idle
  "min_return_idle_s": 300,        // ...and a visitor keeps its card this long after its last use before the home model returns
  "warm_start_delay_s": 60,        // models with "warm_start": true load on their free home GPU this long after start
  "wait_free_s": 180, "vram_slack_mb": 256,
  "load_retry": { "max_failures": 3, "backoff_s": 30, "avoid_gpu_s": 600, "unhealthy_retry_s": 1800 },
  "park_ttl_s": 1800,
  "worker_port_base": 9300,        // 100 ports; a two-GPU worker also uses port + 100 for its ranks
  "workers_dir": "/path/to/Moon-pie/workers",             // default: this checkout
  "externals": [{ "id": "openjev", "gpu": 3, "vram_mb": 4600 }],   // never started or stopped; VRAM reserved
  "llm": { "qwen3.8-27b": { "eligible": [0, 1, 2], "priority": 60 } },   // where an LLM may add replicas
  "models": {                      // generator models by worker id; every field defaults to the worker's manifest
    "image": { "enabled": true, "home": [2], "eligible": [2, 1, 3, 0], "vram_mb": 22500, "vram_mb_by_gpu": {},
               "host_ram_mb": 20000, "min_replicas": 0, "max_replicas": 1, "idle_ttl_s": 0, "priority": 90,
               "capacity": 1, "park": true, "load_timeout_s": 1800,
               "spawn": { "cmd": "/env/bin/python", "args": [], "env": {}, "cwd": null }, "load_options": {} },
    "3d":    { "ops": { "bake": { "gpu": { "rules": [{ "over": 125000, "exclude_gpus": [3] }] } } } },   // per-job GPU constraints
    "video": { "pairs": [[2, 1]], "solo_after_s": 180 }
  },
  "drained": [], "pinned": []      // written by the admin routes
}
```

`priority`: higher wins a tie and is evicted later (manifests carry the legacy `MODEL_PRIORITY`, lower wins, and are
converted: `100 - 10 x legacy`; LLM models: `60 + models.llm[].priority`). `home`: a manifest's home GPU is a home
only for models without an idle TTL; `video`, `avatar` and `voice` have none and always borrow.
`dev_spec` on a model replaces the worker spec (development: lets `workers/dev/fake_worker.py` play any model).

## Generators (`src/generators/`)

| File | What |
|---|---|
| `jobs.ts` | `JobService`: the durable job system on the `jobs` table (create, queue, run, events, cancel, delete, list, quota, recovery, retention) |
| `kinds.ts` | Request -> job per kind (the legacy request fields and limits), validated against the worker manifest's `job_schema` |
| `api.ts` | Every operation once, with the unified or the legacy answer shape |
| `routes.ts` | Route tables: `unifiedRoutes` (`full`, `public-api`), `legacyRoutes(studio)` (`studio:<kind>`), `/docs`, `/openapi.json` |
| `avatar.ts`, `avatar-settings.ts` | Avatar: a port of the legacy `avatar_api.py` (power, looks, voices, presets, the camera glance, the token-streamed turn as the TLV stream) and of `avatar_settings.py` (schema, prompts, presets, verbatim); `/avatar/api/*` and `/v1/avatars/*` |
| `media.ts` | ffmpeg helpers: pixel checks of 3D inputs, look posters, voice samples |
| `import-legacy.ts` | `import-legacy-outputs`: the legacy output libraries as jobs |
| `capabilities.ts` | `GET /v1/capabilities`: installed generators with schemas, defaults, limits, state (ready / loading / cold + a wait estimate) and whether the caller's scopes allow each; the media tools build themselves from it |
| `schema.ts`, `uploads.ts`, `files.ts` | JSON-schema subset validator; base64 / data-URL / multipart inputs with type sniffing; file responses with ranges; `config.generators` |

### Jobs

`queued -> loading -> running -> succeeded | failed | cancelled`. A job is a row of `jobs` and a directory
`outputs/<images|3d|sound|video|avatar|voice>/<id>/` (uploads in `inputs/`). Ids: `img_`, `a3d_`, `snd_`, `vid_`,
`avt_`, `tts_` + 20 characters.

- **Queue**: the pool's generator `QueueManager`, one queue per model, the key's class (`X-MoonPie-Priority` may lower
  it) and the same per-key fair queueing and `max_concurrent` as LLM requests. `loading` = a replica of the model is
  being loaded for the head of the queue. A waiting job shows `queue_position` and `waiting_reason`.
- **Run**: `POST /run` on the leased worker; `progress` / `stage` events update the job (row written at most once a
  second) and fan out to `GET /v1/jobs/{id}/events` (SSE `state`, `progress`, `done`).
- **Cancel**: queued: leaves the queue. Running: `POST /cancel/{job}`; if the worker has not stopped after
  `cancel_grace_s` the stream is cut, the job is cancelled, and a worker still busy with it is recycled.
- **Worker death**: the job is run again on a fresh worker, `max_attempts` times in all, then fails with
  `worker_crashed`. Model errors (`out_of_memory`, `failed`, `invalid_spec`) fail the job with the worker's message.
- **Restart**: queued jobs are queued again. A job that was running is run again from the start (same seed, the
  worker rewrites its outputs) unless it has used its attempts; then it fails with `interrupted`.
- **Quota**: `daily_job_quota` counts finished jobs of the UTC day plus the key's unfinished ones; over it: 429
  `quota_exceeded` with `Retry-After`. Derived jobs (below) do not count. `max_active` per kind answers 429 like the
  legacy "queue is full".
- **Visibility**: a key sees its own jobs, a signed-in user theirs, `admin` everything; anything else is a 404. One
  job surface serves several scopes: a key needs the scope of the job's kind (`images`, `3d`, `sound`, `video`,
  `avatar`, `voice`).
- **Usage**: one `usage_events` row per finished job (`kind`, `model`, `jobs: 1`, `units`: seconds of audio / video,
  else 1, `failed`).
- **Derived jobs**: thumbnails, format conversions, exports, previews, bakes, peaks run as hidden jobs
  (`meta.hidden`, `meta.parent_id`, cached by `meta.cache_key`). CPU ops (`requires_model: false`) run on any live or
  parked process of the model without taking a slot; if none is up they queue like any job.
- **Retention** (`config.generators.retention`): `succeeded_days` (0 = keep, the library), `failed_days` (7),
  `utility_hours` (24, derived jobs: the legacy Studio never deleted its exports), swept every `sweep_interval_s`.

### Routes

Unified, on `full` and `public-api` (errors `{ "error": { "code", "message" } }`):

| | |
|---|---|
| Create (202, the job + `ids` + `jobs`) | `POST /v1/images/generations`, `POST /v1/images/cutout`, `POST /v1/assets`, `POST /v1/sounds`, `POST /v1/videos`; `POST /v1/audio/speech` answers with the audio (OpenAI; `response_format` mp3, opus, aac, flac, wav, pcm; `stream_format: "sse"` is refused with 400), `GET /v1/audio/voices` lists the voices |
| Jobs | `GET /v1/jobs?kind=&state=&q=&favorites=1&limit=&offset=`, `GET|PATCH|DELETE /v1/jobs/{id}` (`PATCH`: `name`, `favorite`, every kind), `GET /v1/jobs/{id}/events`, `POST /v1/jobs/{id}/cancel`, `GET /v1/jobs/{id}/result`, `GET /v1/jobs/{id}/files/{name}`, `GET /v1/jobs/{id}/thumb` (every kind; 404 `No thumbnail yet`) |
| Images | `GET|DELETE /v1/images`, `PATCH|DELETE /v1/images/{id}`, `GET …/thumb`, `GET …/file?format=&width=&height=&quality=&filename=&download=`, `POST …/cutout`, `POST …/derive`, `POST …/to-3d` |
| 3D | `GET /v1/engines`, `GET /v1/jobs/{id}/glb`, `/geometry`, `POST …/preview`, `POST …/export/{fmt}`, `GET /v1/exports/{id}`, `GET /v1/exports/{id}/download`, `POST …/segment`, `GET|DELETE …/parts`, `PUT …/thumb` (save a render as the thumbnail), `GET …/input/{n}` |
| Sound | `GET /v1/jobs/{id}/audio?format=&…`, `POST …/clip`, `GET …/peaks` |
| Video | `GET /v1/jobs/{id}/video`, `/poster`, `/last-frame`, `/inputs/{name}` |
| Avatar | `/v1/avatars/{schema,state,power,presets,looks,voices,turn,reset,observe}` (and the legacy paths under `/avatar/api/*`, `/avatar/health` on `full`) |

Inputs: JSON with base64 or `data:` URLs (the legacy fields), or `multipart/form-data` (file parts; `name[]` or a
repeated name makes a list). The type comes from the first bytes, never from the name; sizes and pixel limits are the
legacy ones. Files are answered with their media type, `Content-Disposition`, `nosniff`, and byte ranges.

The unified job object (`JobView`, `packages/shared/src/generators.ts`) has `favorite`, `has_thumb` and, when
`has_thumb`, `thumb_url` for every kind: images and cutouts `/v1/images/{id}/thumb` (512 px JPEG); 3D
`/v1/jobs/{id}/thumb` (the saved render, after `PUT …/thumb` or when the worker wrote `thumb.jpg`); video the poster
(JPEG); sound an SVG waveform (240 x 80). Sounds also have `peaks_url`. The legacy job objects have none of these,
and the legacy rename takes `name` only.

`POST /v1/images/{id}/to-3d`, picture refused by the 3D input rules: the unified route answers 422 `image_rejected`
(`This picture cannot be made into a 3D model: <reason>`); the legacy studio route keeps the old 502
`{"detail": "3D Studio refused the image: …"}`. 503 `3D Studio is unavailable: …` on both.

`studio:<kind>` listeners: the legacy paths, request fields, answer shapes, status words (`queued`, `running`,
`succeeded`, `failed`) and download routes of the old service, plus `GET /health` in its shape, `GET /docs` and
`GET /openapi.json`. Errors are `{"detail": "..."}`; a bad or missing key is `401 {"detail": "Missing or invalid
bearer token"}`. `test/generators/legacy.test.ts` is the table-driven conformance test.

The studio's page (the web UI's `studio.html`, at `/` of a studio listener) uses `GET /api/studio/info` (public:
`{kind, title, version}`) and the unified routes of that studio's kind under `/api/studio/v1/*`, with the unified
shapes and errors. Every one of them needs that studio's scope (an `images` key gets 403 `scope_denied` on the sound
listener), and `/api/studio/v1/jobs*` lists and serves only that studio's kinds (images: image and cutout); a job of
another kind is 404 there, and `?kind=` can only narrow.

Parity with the legacy services is tracked behaviour by behaviour in `test/generators/CONFORMANCE.md` (legacy
route / field / rule, the Moon-Pie equivalent, the test that proves it, and its status). Deliberate differences:

- No `/internal/*` route exists on any listener (they were unauthenticated on the public ports).
- Job ids are `img_…`, `a3d_…`, `snd_…`, `vid_…`, not UUIDs. Export ids are job ids.
- A key sees only its own jobs (every key of a legacy service saw the whole library).
- Keys are Moon-Pie keys with the scope of the service (`images`, `3d`, `sound`, `video`); the avatar needs `avatar`.
  `to-3d` needs the caller to hold `3d` too (the old service looked up a 3D key by its label).
- Jobs survive a restart; failed image jobs are stored; exports and other derived files expire; failed jobs expire
  after `retention.failed_days`.
- Every studio has `POST /v1/jobs/{id}/cancel` and `GET /v1/jobs/{id}/events` (only video could cancel). On the
  studio listeners a cancelled job is reported as the legacy video API did: status `failed`, stage `cancelled`,
  error `Cancelled` (the legacy pages and clients poll "until succeeded or failed"); the unified job says `cancelled`.
- `/health` reports a model that is not loaded as healthy (`standby`; it loads on the first job), since the pool
  loads on demand. A video job that waits for host RAM waits (stage `Host RAM: only N MiB available; the video
  worker needs M MiB`) instead of failing.
- Validation errors are one sentence in `detail`, not FastAPI's list of field errors; a bad reference image is
  refused at submit (the image service failed the job).
- Avatar: conversation memory, the pending glance and the kept call audio are private to the caller, and looks,
  voices and presets a caller adds are theirs (built-in and imported ones are shared). Power, the look being
  prepared and the frame-rate hint are global: there is one avatar GPU unit.

3D input pictures get the legacy checks at submit (transparency with visible pixels, or a black background connected
to the border; `Image N: <reason>` otherwise) and the 202 answer carries `background_removed`. The pixels are read
with ffmpeg (`config.generators.ffmpeg`); without it the worker makes the same checks when the job runs.

GPU constraints per job: when a job is queued the generators ask the pool for the constraint of its op
(`PoolScheduler.constraintFor(model, op, cost)`) and pass it to the queue as `constraint`; a job may add its own in
`meta.gpu`. The 3D PBR bake carries its cost, `faces * (texture_size / 4096)^2`, in `meta.gpu_cost`, so the pool's
rule for the `bake` op (the legacy GPU 3 budget of 125000) keeps big bakes off GPU 3.

Usage: one `usage_events` row per finished job (`jobs: 1`; `units`: 1 per picture / asset, seconds of audio for
sound and voice, seconds of footage for video; `failed`). 3D exports, PBR bakes and sound exports are recorded with
`jobs: 0` (they are usage, not assets, and do not count against the daily job quota); an avatar turn is one `avatar`
event with the seconds spoken. `POST /v1/audio/speech` runs on the avatar's voice process while the avatar is on.

Route declarations: no generator route authenticates in its handler. Every route of one kind declares its scope
(`auth: { scope }`). The shared `/v1/jobs*` surface serves six scopes and declares
`auth: { anyScope: [images, 3d, sound, video, avatar, voice] }`; the handler narrows by the job's kind. The
`studio:*` and `/avatar/api` surfaces declare their scope and a `renderError`, so every error there, the 401, 403,
413 and 429 raised before the handler included, is FastAPI's `{"detail"}` shape (`/avatar/api/*`: 401 `A valid API
key with the avatar scope is required`). Auth runs before the body is read.

### `config.generators`

```jsonc
{
  "max_attempts": 2, "cancel_grace_s": 30,
  "max_active": { "image": 12, "3d": 8 },
  "retention": { "succeeded_days": 0, "failed_days": 7, "utility_hours": 24, "sweep_interval_s": 3600 },
  "studio_3d_url": "/",                 // `studio_url` in the legacy to-3d answer
  "ffmpeg": "ffmpeg",                   // pixel checks of 3D inputs, avatar look posters and voice samples
  "avatar": { "idle_off_s": 900, "llm_model": null },
  "voice_model": "voice"                // model serving /v1/audio/speech
}
```

## Agents and projects (`src/agents/`)

Projects, server-side agent sessions, fleets and the remote workspace (ARCHITECTURE section 11). The wire contract
(request schemas, response shapes, the event stream) is `packages/shared/src/agents.ts`; the agent engine is
`@moonpie/harness`. Wired in `src/extensions.ts` as `agentsExtension()`.

| File | What it is |
|---|---|
| `index.ts` | The extension: builds the services, registers routes and upgrades, recovery at start, shutdown |
| `routes.ts` | Every HTTP route, SSE, the two WebSockets, the per-project workspace registry |
| `projects.ts`, `templates.ts`, `zip.ts` | Project CRUD, templates, `git clone`, quotas, trash, the file API, zip export and upload |
| `safe-fs.ts` | File operations confined to a project that a concurrently swapped symlink cannot redirect |
| `sandbox.ts`, `egress-proxy.ts` | The `Sandbox` abstraction (bubblewrap, restricted, unavailable) and the guarded proxy for sandbox egress |
| `environment.ts` | `SandboxedEnvironment`: the harness `Environment` every server-side tool goes through |
| `sessions.ts`, `llm-transport.ts` | Session lifecycle, the event log, agent slots; the in-process transport to the LLM gateway |
| `fleets.ts` | Fleets on the harness `AgentPool` |
| `media.ts` | The media tools for server-side sessions: `InProcessMediaProvider` runs the generators' jobs as the session's owner (scopes, daily quota, queue class, accounting); outputs are written through the session's environment |
| `workspace.ts` | Host side of the harness remote-workspace protocol on top of `SandboxedEnvironment` |
| `store.ts`, `config.ts` | Tables (`agent_projects`, `agent_sessions`, `agent_fleets`, `agent_fleet_tasks`) and `config.agents` |

Data: `projects/<id>/` (the workspace; `.moonpie/sessions/` inside holds transcripts `<session>.jsonl` and event
logs `<session>.events.jsonl`), `projects-trash/<id>/` (deleted projects until purged), `skills/` (global skills),
`agents/owners/<key or user>/` (per-owner global memory and saved "always allow" rules), `state/agents/` (proxy
socket, generated passwd/group for sandboxes). The tables are created by the module itself (`CREATE TABLE IF NOT
EXISTS`, version in `agent_schema`), not in `src/db/migrations.ts`.

### Routes

On `full` listeners; also on `public-api` listeners when `agents.expose_public_api` is true (restart needed).
A session cookie is accepted wherever a scope is, as everywhere else.

| Route | Scope | Notes |
|---|---|---|
| `GET /api/agents/info` | `agents` | Sandbox state, policy caps for this credential, tools, templates, running counts |
| `GET /api/projects` (`?trash=1`), `POST /api/projects` | `projects` | Create: `{name, description?, template? \| git?: {url, shallow?, branch?}, network?, shared_with?}` |
| `GET /api/projects/templates` | `projects` | `blank`, `node-script`, `python-script` |
| `GET \| PATCH \| DELETE /api/projects/{id}` | `projects` | Patch and delete: owner or admin. Delete moves to the trash |
| `POST /api/projects/{id}/restore` | `projects` | Owner or admin, until the trash is purged |
| `GET /api/projects/{id}/tree?path=&depth=` | `projects` | `FileNode` tree (default depth 2) |
| `GET /api/projects/{id}/files/{path}` | `projects` | `FileContent` JSON; `?raw=1` streams the bytes as an attachment |
| `PUT /api/projects/{id}/files/{path}` | `projects` | Raw body, or JSON `{content, encoding}` with `Content-Type: application/json`. 201 when created |
| `DELETE /api/projects/{id}/files/{path}` (`?recursive=1`) | `projects` | |
| `POST /api/projects/{id}/upload?path=` | `projects` | Body = a zip; extracted below `path` |
| `GET /api/projects/{id}/archive` | `projects` | The project as a zip (no links, no session logs unless `?sessions=1`) |
| `WS /api/projects/{id}/workspace`, `POST /api/projects/{id}/workspace/rpc` | `projects` | Harness remote-workspace protocol v1 (WebSocket and HTTP-NDJSON mappings) |
| `POST \| GET /api/projects/{id}/sessions` | `agents` | Create: `{title?, model?, permission_mode?, system_prompt?, tools?, max_turns?, max_tokens?, token_budget?, prompt?}` |
| `GET /api/sessions` (`?project_id=&fleet_id=&archived=`) | `agents` | Own sessions; admins see all |
| `GET \| PATCH \| DELETE /api/sessions/{id}` | `agents` | Patch: `{title?, archived?, permission_mode?}` |
| `POST /api/sessions/{id}/messages` | `agents` | `{text, images?}` → 202 `{delivery: "started" \| "steered", session}` |
| `POST /api/sessions/{id}/interrupt` | `agents` | |
| `POST /api/sessions/{id}/permissions/{reqId}` | `agents` | `{decision: allow_once \| allow_always \| deny, scope?, rule?, feedback?}` |
| `POST /api/sessions/{id}/questions/{reqId}` | `agents` | Answer to an `ask_user`: `{answer, cancelled?}` |
| `GET /api/sessions/{id}/events` | `agents` | SSE; `Last-Event-ID` (or `?after=N`) replays; see below |
| `WS /api/sessions/{id}/ws` (`?after=N`) | `agents` | The same events as JSON frames, plus commands |
| `GET /api/sessions/{id}/transcript` | `agents` | Messages and todos |
| `POST \| GET /api/fleets`, `GET \| DELETE /api/fleets/{id}` | `agents` | |
| `POST /api/fleets/{id}/cancel`, `POST /api/fleets/{id}/retry` | `agents` | Retry runs failed, cancelled and interrupted tasks again |
| `GET /api/fleets/{id}/results` (`?format=jsonl&download=1`) | `agents` | |
| `GET /api/fleets/{id}/events` | `agents` | SSE: the whole `Fleet`, at most 4 per second, ends when the fleet does |

Who sees what: a project belongs to the key (or user) that created it; `shared_with` lists key ids that may also
use it; owner sessions and keys with `admin` see everything. A project that is not visible answers 404, never 403.
Anyone who can see a project can read its sessions; only a session's owner (or an admin) can message, interrupt,
approve, rename or delete it, because its model calls are charged to that owner.

WebSocket auth: `Authorization: Bearer <key>` / `x-api-key`, or, where headers cannot be set (browsers), the
subprotocols `["moonpie", "moonpie-key.<key>"]`. A cookie-authenticated socket is accepted only when `Origin`
matches `Host` (cross-site WebSocket hijacking).

### Events

`GET /api/sessions/{id}/events` sends `id: <seq>`, `event: <kind>`, `data: <AgentStreamEvent>`:

- `session`: the `AgentSession` changed (state, pending approvals, title). The first message of every subscription
  is a `session` snapshot (`"snapshot": true`) with no SSE `id`, so it never moves the client's cursor.
- `agent`: a raw harness event in `event` (`text_delta`, `tool_call_started`, `permission_requested`, ...; the
  payloads are documented in `packages/harness/README.md`, "Events").
- `run`: a run ended (`status`, `final_text`, `turns`, `usage`, `error`).

`seq` only increases. Everything except `text_delta`, `thinking_delta` and `tool_call_progress` is appended to the
session's event log; a loaded session also keeps the last `agents.sessions.event_buffer` events in memory, deltas
included. `Last-Event-ID: N` therefore replays everything after `N` while the session is in memory, and everything
but deltas from the log otherwise (after an unload or a restart; `message_done` carries the full text). After a
crash `seq` skips to the next multiple of 1,000,000 so an id is never issued twice. The WebSocket sends the same
objects and accepts `{op: "message" | "interrupt" | "permission" | "question" | "ping", ref?, ...}`, each answered
by `{kind: "ack", ref, ok, error?}`.

The event log is kept in bounded pieces. `<session>.events.jsonl` is the active file; when it reaches
`agents.sessions.event_log.segment_bytes` (1 MiB) it is sealed as `<session>.events.<first seq>-<last seq>.jsonl`
(the name is the index), and at most `event_log.max_segments` (32; 0 = all) sealed segments are kept. A replay opens
only the segments that can hold events after the cursor. When the oldest segments have been deleted,
`<session>.events.meta.json` records `pruned_through`; a subscriber whose cursor is older than that gets
`replay_truncated_through: N` on its `session` snapshot and then everything that is left (the transcript still
holds the whole conversation). A log written by an older version is read as the active file and sealed at its
next append.

### Sessions

A session is a harness `Agent` with a `SandboxedEnvironment` on the project directory and a harness session file
under `.moonpie/sessions/`. States: `idle → queued → running ⇄ awaiting_permission | awaiting_input → finished |
failed | interrupted`. A message to a running session steers it; to any other session it starts a run.

- **Model calls** go through the gateway in process (`llm-transport.ts` hands the harness' `LlmClient` a `fetch`
  that calls `LlmGateway.admit` and then `runStream` / `runJson`, the gateway's entries for in-process callers; the
  HTTP route writes the same stream to a socket). Compared with looping back over HTTP there is no credential to mint or leak,
  and the request takes the same path as `POST /v1/chat/completions`: model allow-list, monthly quota, the queue at
  the key's class with fair queueing and `max_concurrent`, streaming, the request record and token accounting; the
  key's rpm/tpm and the global rate are applied the same way. The principal is looked up again on every call, so a
  disabled, deleted or expired key stops its agents at their next model call. Fleet tasks ask for the `batch`
  class (never above the key's own).
- **Permission modes** `ask`, `auto`, `bypass` are the harness' modes. `agents.sessions.max_mode` (default `auto`)
  caps what any credential may use; `agents.sessions.key_max_mode` sets a cap per key id. A request above the cap
  is refused with 403, not lowered. `bypass` therefore exists only where the owner configured it. `PATCH
  /api/sessions/{id}` with `permission_mode` applies to the running agent at once, for a fleet task as well (its
  agent is reached through the fleet's pool), under the same cap.
- **Tools**: the harness' built-in tools except `computer` (never available on the server). `bash`, `bash_output`
  and `kill_bash` exist only when commands can run (see the sandbox). `web_fetch` is replaced by one backed by the
  server's guarded fetch and `web_search` by the server's search provider; both exist only when
  `settings.web_tools.enabled` is true. `tools` on a session is an allow-list. Memory and skills are on: global
  skills in `$MOONPIE_HOME/skills`, project skills and memory in the project's `.moonpie/`, global memory and
  saved rules per owner (never shared between keys).
- **MCP**: `PATCH /api/projects/{id}` with `mcp_servers`. A stdio server is started inside the project sandbox
  (and not at all without the bubblewrap backend); an http server's URL must resolve to a public address.
  `env` and `headers` values are sealed with the master key and read back as `***`.
- **Limits**: `max_turns` (capped by `agents.sessions.max_turns`), `max_tokens` per response, `token_budget` for
  the whole session. `agents.sessions.max_concurrent` agents run at once on the server and
  `max_concurrent_per_key` per owner, sessions and fleet tasks together; a run over a cap is `queued`. A run that
  waits longer than `awaiting_timeout_s` for an approval or an answer is interrupted, so it cannot hold a slot for
  ever.
- **Memory**: a session with no run for `agents.sessions.idle_unload_s` is unloaded (agent, MCP servers and
  background processes are stopped). The next message or subscription loads it from its transcript.
- **Restart**: transcripts, event logs and rows persist. A session that was mid-run is `interrupted` after a
  restart and continues from its transcript on the next message; the harness repairs a transcript that ended
  between a tool call and its result.

### Fleets

`POST /api/fleets` takes `tasks: [{prompt, label?}]`, or `prompts: string[]`, or `template` (`{{name}}` /
`{{input}}` placeholders) with `inputs`; plus `concurrency`, `model`, `permission_mode`, and either `project_id`
(all tasks share it) or `project_per_task: {template? | git?, name_prefix?, network?}` (a fresh project each).
One harness `AgentPool` per fleet gives it its queue and concurrency; every task is an ordinary session
(`fleet_id` set), so its events, approvals, transcript and accounting are those of a session. Fleet agents do not
get the `ask_user` tool (nobody is there to answer; a question would block the task for ever) and no title request
is made for them. In `ask` mode their approval requests still wait: they show up as `awaiting_permission` on the
fleet and are answered through the session routes.

Restart policy: on start, tasks that were still `queued` are queued again; a task that was running becomes
`interrupted` and is **not** re-run by itself (it may already have changed files). `POST /retry` runs
interrupted, failed and cancelled tasks again, each in a new session (and a new project when projects are per task).

### The sandbox

Every command of a server-side agent, every background process, every stdio MCP server, `git clone`, and every
exec of the remote workspace goes through one `Sandbox`. File tools do not run commands at all: they act in the
server process through `SafeFs`, confined to the project.

| Backend | When | What it gives |
|---|---|---|
| `bubblewrap` | `bwrap` is installed and can create a user namespace (checked by a real probe at start) | See below |
| `restricted` | No working bubblewrap **and** `agents.allow_unsandboxed: true` | Nothing but a working directory, rlimits and the permission engine. Reported as `secure: false`, `detail: "INSECURE: ..."` in `GET /api/agents/info` and in every session's `sandbox` field |
| `unavailable` | No working bubblewrap and `allow_unsandboxed` is false (the default) | Commands are refused with a message that says how to fix it; the bash tools are not offered; file tools still work; `git clone` answers 503 |

Requirements for the secure backend: Linux, `bubblewrap` (`apt install bubblewrap`), unprivileged user namespaces
(on Ubuntu 24.04+ the packaged AppArmor profile for bwrap provides this). Optional: `/usr/bin/python3` (the relay
for network `egress`), a systemd user session (cgroup quotas).

What a bubblewrap sandbox is (each claim has a test in `test/agents/sandbox.test.ts`):

- **File system**: `/usr` (and `/bin`, `/lib*`) read-only; a minimal `/etc` (TLS certificates, linker cache, a
  synthetic `passwd`/`group` with one user `agent`); a fresh `/dev` with the standard nodes only (no
  `/dev/nvidia*`, no disks); private tmpfs `/tmp` and `/home/agent`, empty for every command and capped at
  `limits.tmp_mb`; the project directory read-write at its real path, with `.moonpie` inside it read-only; the
  server's Node.js read-only at `/opt/moonpie/node`; `sandbox.extra_ro_binds` read-only. Nothing else of the host:
  not `$MOONPIE_HOME` (secrets, database, other projects), not the server user's home, not `/proc` of the host.
- **Namespaces**: user (the server user appears as uid 1000 `agent`, with no capabilities outside), pid, ipc, uts,
  cgroup, and net unless the project's network is `host`. `--die-with-parent`, `--new-session`, cleared environment.
- **Network**, per project (`network`, default `agents.sandbox.default_network` = `egress`):
  - `none`: an empty network namespace.
  - `egress`: an empty network namespace plus the server's proxy, reached over a unix socket mounted into the
    sandbox and a small relay on the sandbox's own `127.0.0.1:3128` (`HTTP_PROXY` / `HTTPS_PROXY` are set). The
    proxy resolves the name itself and connects only to public addresses, pinned to the address it checked.
    Loopback services of the host (the admin API, llama-server, model workers), the LAN and link-local addresses
    are unreachable, directly and through the proxy. Programs that ignore the proxy variables have no network.
  - `host`: the host's network namespace, loopback included. Only when `agents.sandbox.allow_host_network` is
    true; a project that asks for it otherwise gets 403.

  bubblewrap alone can only choose between "no network" and "the host's network": it cannot give a sandbox the
  internet without the host's loopback. The proxy is what makes `egress` both useful and safe; without
  `python3` in `/usr/bin` there is no relay and `egress` falls back to `none`.
- **Limits**: wall clock per command (`limits.exec_timeout_s`, also the cap on a tool's own timeout) and per
  background process; rlimits set inside the namespace: processes (`max_processes`, counted per user namespace, so
  it contains a fork bomb without touching the server's own processes), open files, CPU seconds per process,
  file size (the smaller of `max_file_mb` and the project's remaining quota), no core dumps. With a systemd user
  session each command also runs in a transient scope with `MemoryMax`, `TasksMax` and `CPUQuota`
  (`cgroup_limits: true` in `/api/agents/info`); without one there is **no memory limit**.
- **Disk**: the byte and file quotas are enforced exactly on writes through the API and the file tools. Commands
  are bounded by the file-size rlimit and by a periodic measurement (`projects.quota_check_interval_s`, 10 s): a
  project found over quota has its running commands killed and new commands and writes refused until files are
  removed. Between two measurements a command can overshoot; a hard bound would need file-system quotas.

Not provided: a separate OS user per project (the sandbox maps the server user), kernel-enforced disk quotas,
traffic limits on the egress proxy (it counts traffic per project; `agents.sandbox.egress_hosts` restricts where it
connects). The seccomp filter is opt-in: `agents.sandbox.seccomp`.

### Security: threats, controls, tests

The adversary is the agent itself (a prompt-injected or simply wrong model), with whatever permission mode it has.
Tests are in `apps/server/test/agents/`.

| Threat | Control | Test |
|---|---|---|
| Read the server's secrets (`secrets/master.key`, the database) | `$MOONPIE_HOME` is not mounted in the sandbox; file tools are confined by `SafeFs`; the sandbox gets none of the server's environment | `sandbox.test.ts`: "cannot read the master key, the database or anything else under MOONPIE_HOME", "cannot see the home directory or the environment of the server user"; `projects.test.ts`: "rejects path traversal in every form" |
| Leave the project through the file tools: `..`, absolute paths, symlinks, or a symlink swapped in by a running command between check and open | `SafeFs` canonicalises, pins the parent directory by descriptor, verifies where the descriptor points and opens the last component with `O_NOFOLLOW` | `sandbox.test.ts`: "file tools cannot be redirected by a symlink a command swaps in" (a command flips a link to the secrets directory for 4 s while the file tool reads: 0 leaks), "file tools refuse a link that leaves the project"; `unit.test.ts`: `SafeFs` |
| Write outside the project | Only the project is mounted read-write | `sandbox.test.ts`: "cannot write outside the project" |
| Tamper with transcripts and event logs the server later reads, or plant a link where the server writes | `.moonpie` is read-only in the sandbox and cannot be renamed; `.moonpie/sessions` is refused by `SafeFs` and by uploads; a non-directory `.moonpie` from a clone is replaced before use | `sandbox.test.ts`: "cannot change or replace the server-managed .moonpie directory"; `projects.test.ts`: "does not let the API touch the server-managed session directory", "clones a repository inside the sandbox" (hostile `.moonpie` link) |
| Read or change another key's project | Other projects are not mounted; the API answers 404 for projects that are not visible | `sandbox.test.ts`: "cannot see another key's project"; `projects.test.ts`: "keys see their own projects, admins see all, and other keys get 404"; `sessions.test.ts`: "hides sessions from other keys" |
| Reach loopback services (admin API, llama-server, workers), the LAN or cloud metadata | Own network namespace; the egress proxy connects to public addresses only | `sandbox.test.ts`: `network "egress": host loopback services are unreachable, directly and through the proxy`, `network "none"`, `network "host" is refused unless the owner turned it on` |
| Use server-side fetches for SSRF (`web_fetch`, `git clone`, MCP) | `web_fetch` is the server's guarded fetch; clone URLs must be https, without credentials, resolve to public addresses, and the clone itself runs sandboxed behind the proxy | `sessions.test.ts`: "serves web_fetch through the server's guarded fetch"; `projects.test.ts`: "refuses URLs that are not https, carry credentials, or point at private addresses" |
| Use the GPU | `/dev` is a fresh devtmpfs with standard nodes only | `sandbox.test.ts`: "has no GPU" |
| Fork bomb, runaway processes | `RLIMIT_NPROC` in the user namespace (+ `TasksMax`), wall clock, pid namespace torn down with the command | `sandbox.test.ts`: "contains a fork bomb" (runs `:(){ :\|:& };:`), "enforces the wall-clock limit", "limits the number of background processes" |
| Exhaust memory | cgroup `MemoryMax` when a systemd user scope is available | `sandbox.test.ts`: "enforces the memory limit when cgroup quotas are available" |
| Exhaust disk | File-size rlimit from the remaining quota, capped `/tmp`, quotas on API writes, periodic check that kills and blocks | `sandbox.test.ts`: "caps the size of a file by the remaining quota", "caps the private /tmp", "refuses commands and writes while the project is over its quota"; `workspace.test.ts`: "stops a command that fills the project past its quota"; `projects.test.ts`: quota tests, zip bomb |
| See or signal host processes | pid namespace, own `/proc` | `sandbox.test.ts`: "lives in its own pid namespace" |
| Escalate its own permissions (use `bypass`, or tools it was not given) | Mode cap per key, enforced at create and patch; tool allow-list; `computer` never registered | `sessions.test.ts`: "caps the permission mode per key", "offers the model only the tools on the allow-list" |
| Spend another key's tokens, or keep running after its key is revoked | Model calls are admitted as the session's owner on every call; only the owner controls a session | `sessions.test.ts`: "accounts every model call to the key", "enforces the monthly token quota", "hides sessions from other keys" |
| Run without any sandbox | Refused unless `agents.allow_unsandboxed`; never a silent fallback | `sandbox.test.ts`: "without a sandbox"; `sessions.test.ts`: "agent sessions without a sandbox" |
| A stdio MCP server as a way around the sandbox | It is started inside the sandbox | `sessions.test.ts`: "runs a project's stdio MCP server inside the sandbox" |

Residual risks: a kernel or bubblewrap vulnerability (the seccomp filter that narrows the syscall surface is
opt-in, `agents.sandbox.seccomp`);
data exfiltration to the public internet in `egress` mode (by design: use `none` for projects that hold anything
sensitive); memory exhaustion where no systemd user session exists; disk overshoot between two quota checks;
`restricted` mode protects nothing.

### `config.agents`

Validated by `AgentsConfigSchema` (`packages/shared/src/agents.ts`), which holds every default. Applies at once
unless noted. (The task brief called the switch `settings.agents.allow_unsandboxed`; `settings` is a closed schema
owned by the core, so it lives in this section as `agents.allow_unsandboxed`.)

```jsonc
"agents": {
  "enabled": true,
  "expose_public_api": false,            // also serve these routes on public-api listeners (restart)
  "allow_unsandboxed": false,            // without bubblewrap: run commands unconfined (INSECURE) instead of refusing
  "sandbox": {
    "backend": "auto",                   // auto | bubblewrap | restricted
    "bwrap_path": "bwrap",
    "default_network": "egress",         // none | egress | host
    "allow_host_network": false,
    "extra_ro_binds": [],                // toolchains outside /usr, mounted read-only at the same path
    "bind_node": true,
    "cgroup": "auto",                    // auto | off
    "limits": { "exec_timeout_s": 600, "background_timeout_s": 3600, "background_max": 8, "cpu_seconds": 900,
                "max_processes": 256, "open_files": 4096, "max_file_mb": 1024, "memory_mb": 4096,
                "cpu_percent": 400, "tmp_mb": 512 }
  },
  "projects": { "max_per_key": 20, "max_bytes": 1073741824, "max_files": 20000, "max_file_bytes": 52428800,
                "max_inline_bytes": 2097152, "trash_retention_days": 7, "quota_check_interval_s": 10,
                "git": { "enabled": true, "timeout_s": 180, "allowed_hosts": [] } },
  "sessions": { "max_mode": "auto", "key_max_mode": { "<key id>": "bypass" }, "default_mode": "ask",
                "default_max_turns": 2000, "max_turns": 5000, "max_concurrent": 16, "max_concurrent_per_key": 4,
                "max_per_project": 500, "idle_unload_s": 600, "awaiting_timeout_s": 3600, "event_buffer": 4000,
                "event_log": { "segment_bytes": 1048576, "max_segments": 32 },   // per session: about 33 MiB at most
                "default_context_window": 32768, "context_windows": { "<model id>": 16384 },
                "extra_body": {} },    // merged into every model request an agent makes
  "fleets": { "max_tasks": 200, "max_concurrency": 8, "retention_days": 30 },
  "workspace": { "enabled": true, "max_connections_per_project": 8 },
  "mcp": { "allow_stdio": true, "allow_http": true, "max_servers_per_project": 8 }
}
```

A model's context window is `ctx_per_slot` for managed models; external models need
`agents.sessions.context_windows`, or the default of 32768 is assumed (set it: a wrong value makes the harness
compact too late or too early). Sandbox settings are probed once per configuration: a change applies to sessions
loaded after it.

### Tests

`test/agents/`: `unit.test.ts`, `sandbox.test.ts` (real bubblewrap), `projects.test.ts` (real `git clone` through
the proxy), `sessions.test.ts`, `fleets.test.ts` and `workspace.test.ts` (the harness' scripted fake LLM behind the
real gateway; a real `ws` client and the harness `RemoteEnvironment`), `live.test.ts` (a real model on
`MOONPIE_DEV_MODEL_URL`, default `http://127.0.0.1:18500`; skipped when it is not running). Test servers bind
7740 to 7749. Tests that need bubblewrap skip themselves where it cannot run.

## Channels (`src/channels/`)

Chat connectors: Telegram (Bot API long polling, optional webhook), Discord (own gateway client + REST), Slack
(Socket Mode) and Matrix (`/sync`). Wired in `src/extensions.ts` after the agents and generators extensions, which
it drives in process. Guide, commands, routing and the threat table: [docs/CHANNELS.md](../../docs/CHANNELS.md).

| File | What it is |
|---|---|
| `index.ts` | The extension: `config.channels` schema, the connector factory, the router's gateway call, hooks |
| `connector.ts` | The `Connector` interface every platform implements, `ConnectorRunner` (reconnect with backoff, status), pacing, token scrubbing |
| `telegram.ts`, `discord.ts`, `slack.ts`, `matrix.ts` | One platform each |
| `service.ts` | `ChannelService`: allow-lists, linking, rate limits, routing, the relay of a session to a chat (`SessionFollow`), notifications |
| `router.ts` | The session router (model step with tools, validation, plain-rule fallback) |
| `commands.ts` | The chat commands |
| `bridge.ts` | The agents module in process, with the same visibility and mode caps as its routes |
| `media.ts` | `/image`, `/sound`, `/video`, `/say` and voice-note transcription on the generators' job system |
| `inprocess.ts` | Calls JSON routes of optional modules (schedules) as a credential, with the route's scope rule |
| `routes.ts`, `store.ts`, `format.ts`, `hooks.ts` | `/api/channels*`, the `channel_*` tables (created by the module), text rendering and splitting, `channelHooks(ctx).notify` for other modules |

Tests: `test/channels/` (fake Telegram, Discord, Slack and Matrix servers; the harness' scripted LLM; the fake
voice and image workers for voice notes and media). `npx vite-node test/channels/ui.e2e.ts -- <web dist> <shots>`
runs a Playwright check of Settings → Channels. Test servers bind 7712 to 7719.

## Security notes

- **Keys**: `mp_<id8>_<43 random chars>`. Only `sha256(key)` is stored; the key is returned once by create and
  rotate. Lookups and comparisons are constant-time. Legacy keys are imported by hash and flagged `legacy`.
- **Passwords**: scrypt (N=32768, r=8, p=1), per-user salt. Unknown usernames cost the same scrypt as known ones.
  Sessions are random 256-bit ids stored hashed; the cookie is `HttpOnly; SameSite=Strict` (and `Secure` over the
  tunnel). State-changing requests made with the cookie need `X-MoonPie-CSRF`. TOTP is RFC 6238, the secret is
  sealed with the master key, and a code is accepted once.
- **Handed-out passwords**: a password someone else chose (`create-owner` from stdin or the environment, an admin
  creating a user or resetting a password, `reset-password`) sets `must_change_password`. Until the user chooses
  their own, a session may only call `GET /api/auth/me`, `POST /api/auth/logout`, `POST /api/auth/password` and the
  recovery-email routes; everything else answers 403 `password_change_required`. API keys are not affected. The
  change refuses the same password and ends the user's other sessions. The owner made in the browser wizard chose
  their password and is not asked.
- **Recovery email and account recovery**: a user may add one verified address (`POST /api/auth/email`, then the
  8-character code (`XXXX-XXXX`, 40 bits) or the link). Codes are random, valid 15 minutes, used once, void after 5 wrong tries, replaced by a
  resend (60 s cooldown) and stored only as a keyed hash (HMAC under a key derived from the master key); 5 codes a
  user and 10 an address per hour. `POST /api/auth/recover` answers 202 with the same body whatever the account,
  sends at most 3 codes an account per hour, and never records the login it was given. `POST
  /api/auth/recover/complete` takes the email proof and a new password, and when the account has two-factor sign-in
  it also takes a current TOTP code or a backup code: the mailbox alone never resets such an account. It ends every
  session and mails a notice. Owners without a verified address are asked to add one at sign-in
  (`settings.auth.require_owner_email`); the step can be postponed only while outgoing mail is not set up (or a send
  failed), and the Monitor raises `owner_no_recovery_email` meanwhile. Recovery emails carry a link only when
  `settings.mail.base_url` is set (a link built from a request's `Host` could point anywhere).
- **Backup codes**: ten single-use codes at TOTP enrolment (`POST /api/auth/totp/enable` returns them once; `POST
  /api/auth/totp/backup-codes` with the password replaces them), stored as keyed hashes. One stands in for the
  authenticator at sign-in (`backup_code`) and in recovery. Turning TOTP off deletes them.
- **Outgoing mail**: `src/mail/smtp.ts` is a small SMTP client of its own (no dependency): implicit TLS, or
  STARTTLS that is required once asked for (a server that does not offer it is refused, not spoken to in clear),
  TLS 1.2 or later with the certificate verified unless `settings.mail.allow_invalid_cert`, AUTH PLAIN or LOGIN, a
  timeout on the connection and every reply. The SMTP password lives sealed in `secrets/smtp-password` and is never
  returned by the API. No address, code or message body is logged or audited.
- **Throttling**: 10 sign-in attempts a minute per address and 240 for the whole server (each costs a scrypt),
  account lockout after `settings.auth.lockout_threshold` failures, a per-address request rate and
  failed-credential rate before auth, per-key rpm / tpm / concurrency / monthly quota, and a global generation
  rate. An IPv6 client is counted by its /64. The lockout is per username, except that an address the user has
  signed in from before is counted on its own: failures from elsewhere cannot lock the owner out of their usual
  address, and that address's own failures still lock it.
- **Key management**: a key with `keys:manage` (not `admin`) sees and changes only the keys it created, cannot grant
  a scope it lacks, and cannot hand out more than it has: no higher queue class, no looser rate, concurrency or
  quota, no model or address outside its own, no later expiry.
- **Request bodies**: the route's limit is enforced on the bytes as they arrive (a body without `Content-Length` is
  cut at the limit, not buffered and then measured); a body that stops arriving for 60 s is dropped. The credential
  is checked before the body is read and before the `Content-Length` check: no valid credential and a body over the
  limit is 401, not 413. A `public` route reads at most the default limit from a caller without a valid credential.
- **`admin` is the machine**: an `admin` key or an owner session can set the binary and arguments of a model or a
  worker (`models.llm[].binary`, `pool.models.*.spawn`), which is command execution as the service user. Give the
  scope only to whom you would give a shell.
- **Client address**: `CF-Connecting-IP` and `X-Forwarded-For` are believed only when the TCP peer is loopback.
  First-run setup does not depend on the address at all: every `/api/setup/*` mutation needs the one-time setup
  token, from a loopback peer too, so neither the tunnel nor another program on the machine can claim a fresh
  server. Refused attempts are audited (`auth.setup_rejected`) and count as failed credentials of the address.
- **Open streams**: event streams and WebSockets are bounded per credential and per address
  (`settings.limits.streams_per_credential`, `streams_per_ip`; 429 `rate_limited` with `Retry-After: 5`).
- **Profiles**: admin routes exist only on `full` listeners. `/internal/*` cannot be registered at all.
- **Secrets in output**: the logger redacts credential fields, the audit log drops them, children get tokens
  through their environment (never argv) and their logs are scrubbed of them. Request and response bodies are not
  stored unless `settings.logging.store_bodies` is on.
- **Children**: own process group, environment reduced to `PATH`, `HOME`, `LANG`, `LC_ALL`, `TMPDIR`,
  `LD_LIBRARY_PATH`, `USER` plus what the spec names. A CPU-only replica gets `CUDA_VISIBLE_DEVICES=""`.
- **Server-side fetches** (`/v1/tools/*`): http and https only, no credentials in URLs, every DNS answer must be
  public, the connection is pinned to the checked address, and each redirect hop is checked again.
- **Headers**: `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, a strict CSP on the UI and
  `default-src 'none'` on API responses, `Cross-Origin-Resource-Policy: same-origin`, HSTS behind HTTPS. CORS is an
  allow-list; cross-origin requests never get credentials.
- **Tunnel**: `/api/tunnel/routes` and the health check only ever ask the server's own cloudflared; starting the
  tunnel is refused (409) when something else already listens on `settings.tunnel.metrics_port`, because that
  other process would answer the health check in our child's place.
- **Audit log** entries are kept `settings.logging.retention_days`, like request records.
- **Backups** hold password and key hashes; treat them as sensitive. See [Backup and restore](#backup-and-restore).

## Backup and restore

`POST /api/system/backup` (or `moonpie-server backup --out F`) streams a gzip tar: a consistent copy of the database
(`VACUUM INTO`, safe while the server runs), `config.json` and a manifest. Everything else is opt-in:

| Query flag (CLI flag) | Adds | Default |
|---|---|---|
| `include_secrets=1` (`--include-secrets`) | `secrets/master.key`. Needed to read sealed values (TOTP secrets, MCP credentials) on another machine; guard the archive like the key | off |
| `include_metrics=1` (`--include-metrics`) | `db/metrics.sqlite` (the monitor's charts; a second read-only connection copies it, the sampler is not blocked) | off |
| `include_projects=1` (`--include-projects`) | `projects/`, `agents/` (per-owner memory and saved rules) and `skills/`. Regular files and directories only: links are left out, because a link can point anywhere on the host. Files are read while the archive is sent, so stop running agents first for an exact copy | off |

`POST /api/system/restore` (body = the archive, up to 512 MB; `moonpie-server restore --file F` for any size) checks
the archive and **stages** it; nothing live changes until the next start, where the staged files are swapped in and
the replaced ones kept beside them as `*.before-restore-<time>`. What a restore replaces is explicit, with safe
defaults:

| Option | Effect | Default |
|---|---|---|
| (always) | The database, and the master key when the archive has it (sealed values in the database need it) | |
| `config=keep` \| `config=replace` (`--config`) | `keep` leaves `config.json` alone. `replace` stages the archive's config; if `config.json` is changed again before the restart (the UI, the wizard, an editor), the live file wins and the archive's copy is set aside as `config.json.restore-skipped-<time>` | `keep` |
| `projects=1` (`--projects`) | Replace `projects/`, `agents/` and `skills/` | off |
| `metrics=1` (`--metrics`) | Replace `db/metrics.sqlite` | off |

The answer lists what was staged (`restored`) and what the archive holds but was left out (`skipped`, each with the
option that includes it). `GET /api/system/restore` shows a waiting restore (`pending`) and what the last one did
(`last_applied`, with anything it skipped); `DELETE /api/system/restore` cancels a waiting one. A refused archive
(not a backup, a newer schema, not a SQLite file, larger than the free disk) leaves nothing staged. Entries are
extracted only below the three project trees; `..`, absolute paths, links and anything else are ignored.

## Usage history import

`moonpie-server import-legacy-usage --strata-usage <api-usage.jsonl> --generator-usage <usage.jsonl>` writes the old
stack's usage history into `usage_events` with the original times, so the Monitor's usage tables are not empty after
the cutover (the formats are shown by the samples in `apps/server/test/unit/legacy-usage.test.ts`).

- LLM rows: kind `chat`, `cached_tokens` and `output_tokens` as logged (the old log never held fresh input tokens),
  model from `--llm-model` or none.
- Generator rows: kind `image` / `3d` / `sound` / `video`, `jobs: 1`, the image count or seconds of video in `units`,
  the generation time in `duration_s`. Rows of the old dashboard's own LLM log and of unknown services are skipped.
- Attribution: `--key-map auto` matches the old key ids to the keys `import-legacy-keys` created (by the names it
  gave them: `legacy-strata-primary`, `legacy-strata-<label>-<first 6 of the old id>`); `--key-map '{"<old id>":
  "<key id or name>"}'` (or a file) maps by hand. Rows of unmapped keys, and every generator row (the old log has no
  key), go to the bucket `legacy`, shown as "Before Moon-Pie (imported history)". A later run with a map moves
  bucket rows to their keys.
- Idempotent: each row carries `import_ref` (source, hash of the line, which copy of that line), unique in the table;
  a second run adds only new lines. `--dry-run` counts and writes nothing.
- Imported rows never count against a key's quota or rate and are left out of the lifetime ledger (its baseline,
  `importLegacyLifetime`, already holds those totals).

From code (the cutover script): `import { openCore, importLegacyUsage } from 'apps/server/dist/app.js'`, then
`importLegacyUsage(core.db, { strataUsageFile, generatorUsageFile, keyMap: 'auto', retentionDays })`, which returns
the counts (`LegacyUsageImportResult`).

## Known gaps

- Model downloads fetch GGUF files for LLM models only (not generator weights). The only credential is a Hugging
  Face token for `huggingface.co`; other hosts are fetched without one. An interrupted download is not resumed by
  itself after a restart.
- `/api/system/update-check` reports the running version only (the server does not call out).
- External replicas are assumed healthy; a dead upstream shows up as 502 on requests, not in `/api/llm`.
- Login lockouts and rate-limit counters are in memory: a restart clears them.
- `/v1/decide` uses llama-server's `json_schema` constrained decoding, where the old stack prompted and validated;
  the request checks, prompt, schema, normalisation and response shape are the same.
- Agents: the seccomp filter is opt-in (`agents.sandbox.seccomp`) and there is no per-project OS user in the
  sandbox; no memory limit without a systemd user session; disk quotas for commands are enforced by periodic
  measurement, not by the kernel; the egress proxy counts traffic per project but does not limit it; an http MCP server's address is checked when it is started, not on every request; `git clone`
  cannot use credentials (public repositories only); glob and grep in server projects use the harness' JavaScript
  implementations, not ripgrep; a session's event log is bounded by deleting its oldest segments (a cursor older
  than that is told `replay_truncated_through`), it is not summarised.
