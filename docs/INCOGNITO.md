# Incognito mode

Incognito is a chat, a studio session or an agent session that leaves nothing behind once it ends: no prompts or
answers in the request log, no client address, no transcript, no agent memories, and no images, sounds, voices,
videos or 3D models in the library. It is available in the web app (Chat and every Studio page) and in the desktop
app (agent sessions and the Studio), and to any API client through one header.

This page says exactly what is and is not kept, and what incognito cannot hide.

- [Using it](#using-it)
- [What is kept](#what-is-kept)
- [For API clients](#for-api-clients)
- [Settings](#settings)
- [What incognito does not hide](#what-incognito-does-not-hide)
- [Design notes](#design-notes)

## Using it

**Web app.**

- **Chat:** "New incognito chat" in the chat list, the incognito icon in the header, the chat menu, or
  **Ctrl/⌘+Shift+L**. The conversation lives in this tab's memory only, under "Incognito · this tab only". It is
  gone when you reload or close the tab, and the browser asks first while it has content. Deleting it, or closing
  the tab, ends its server session, which deletes the media it made.
- **Studio (Images, 3D, Sound, Voice, Video, Avatar):** the Incognito switch in the studio header. While it is on,
  the gallery shows only what you made in this incognito session. A banner says when the results are deleted.
  Turning the switch off asks first, then deletes them. Saving a voice clone or blend, or saving an avatar look,
  voice or character, is not available in incognito: these are kept by design.
- A dark incognito badge is shown in the chat header and the studio header the whole time.

**Desktop app.**

- **Sessions:** "New incognito session" under New session, the command palette, or **Ctrl/Cmd+Shift+N**. The
  session runs in its own temporary folder (you can point it at another folder from the place picker). Nothing of
  it is written to the session index, the replay log or the transcript files. Memory is read-only. Its approvals
  are not logged, "allow always" lasts for the session only, and notifications don't contain your text. Fork,
  export, pin, archive, scheduling and swarms are off for it.
  - **Ending it:** "Close and discard" ends it. So does closing the window or quitting the app, which asks first.
    Ending it deletes the temporary folder and tells the server to delete the session's media.
  - **Server sessions:** a session started on the server (Places → Start a session on the server) has its own
    Incognito switch.
- **Studio:** the Incognito switch in the Studio header. Downloads go to a temporary folder instead of your
  Downloads folder. Turning it off, closing the window or quitting deletes that folder and ends the session on the
  server.
- Temporary folders are under the system temp directory (`moonpie-incognito-<pid>-<random>/`, owner-only). Any
  left by an earlier run that crashed are deleted at the next start.

## What is kept

### Server

| Where | Ordinary request | Incognito request |
|---|---|---|
| `requests` table (Monitor request log) | time, key, user, model, route, class, timings, token counts, status, error, **client address**, and **prompt and answer** when `settings.logging.store_bodies` is on | time, key, user, model, route, class, timings, token counts, status, error and `incognito = 1`. No bodies, whatever `store_bodies` says. No client address. |
| `usage_events` (quotas, usage charts) | one row per request or job: counts only | the same: counts only, so quotas and rate limits still apply |
| Server log (`logs/server.log`) | the `debug` request line holds the client address; error lines hold the URL | the request line says `incognito: true` and has no address; error lines have the path without the query string. No log line holds a prompt, ordinary or incognito. |
| Audit log | admin actions and auth failures, with the address | unchanged. The audit log is about security events, such as a refused model or a wrong key. It never holds prompts. |
| Generator jobs (`jobs` table) | a row with the parameters, prompt included | **no row**. The job exists in server memory only. |
| Generated media (`outputs/<kind>/<id>/`) | kept until the retention policy removes it; listed in the library and the gallery | stored under `outputs/incognito/<kind>/<id>/`. Never listed in the library. Served only to the key or user that made it. Deleted when its incognito session ends, after `settings.incognito.media_ttl_s` (1 hour by default), or when the server starts again. |
| Speech (`/v1/audio/speech`) | a voice job like any other | an incognito voice job, as above |
| Avatar | conversation history in memory; steps as hidden jobs | the same memory-only history; its steps and model calls are incognito |
| Agent sessions on the server | a row, a transcript (`<project>/.moonpie/sessions/<id>.jsonl`) and an event log | a row with the title "Incognito session". No transcript file and no event log: events stay in memory. Memory is read-only and its model calls are incognito. The session is deleted when it is unloaded (idle, or the server stops), when its incognito session ends, and at the next start. |
| Batches, schedules, saved voices and blends, avatar presets, looks and voices | stored | refused with 409 `incognito_unavailable`: they exist to be kept |
| Monitor metrics | GPU, queue and job-time telemetry | GPU and queue telemetry as for any work. Incognito jobs are not in the per-job timing charts, because those are read from the `jobs` table. |
| Backups | the database (request records, job rows) and optionally the project trees | there are no incognito rows to back up apart from accounting. The `outputs/` directory is never part of a backup. |

### Web app (browser storage)

| Where | Ordinary | Incognito |
|---|---|---|
| Chat list (`localStorage`, `moonpie.chat.*`) | every conversation, attachments compacted | not written. Incognito chats are left out of every save, are not shared with other tabs, and are left out of "Export all". |
| Chat history on the server ([CHAT-HISTORY.md](CHAT-HISTORY.md)) | every saved conversation of the user | never sent. The sync skips incognito chats, and the server refuses a conversation marked incognito or a request carrying an incognito session. |
| Your memories ([MEMORY-IMPORT-EXPORT.md](MEMORY-IMPORT-EXPORT.md)) | sent with each chat message (unless "Use my memories" is off) | never sent. An incognito request may preview an import but not save one. |
| Speech audio without a job id (IndexedDB `moonpie-chat-media`) | kept so it plays after a reload | not written. A `blob:` link that dies with the tab. |
| Studio gallery | server library | the server's listing of this incognito session. Nothing is stored in the browser. |
| Preferences (sampling, model choice, theme, sidebar) | kept | kept: they hold no content |
| Browser history | `/chat/<id>` URLs | the URL of an incognito chat is still an id in the history, with no content |

### Desktop app

| Where | Ordinary session | Incognito session |
|---|---|---|
| `session-index.json` | metadata and title of every session | not written; the session is in memory only |
| `events/<id>.jsonl` replay log | every event, prompts included | kept in memory, cleared on close |
| `sessions/<id>.jsonl` transcript | the full transcript | none; no title is generated from the prompt |
| `logs/permissions.jsonl` | every approval with its command | not written for incognito sessions |
| Agent memory (`.moonpie/memory`, global memory, the Memory screen) | the agent may write | read-only: writes are refused, and the model is told so |
| Saved "allow always" rules | saved | session only |
| Recent folders, last open session | updated | not updated |
| Notifications | title and summary text | generic text only |
| Studio downloads | Downloads or a folder you pick | the incognito temp folder, deleted when you leave incognito |
| File-link copies of remote files | `<temp>/Moon-Pie files` | the session's temp folder |

## For API clients

Send the header on every request that belongs to the incognito session:

```
X-MoonPie-Incognito: inc_8hT2...      an incognito session id you choose (8 to 64 of A-Z a-z 0-9 _ -)
X-MoonPie-Incognito: 1                incognito, without a session (media goes after the TTL)
X-MoonPie-Incognito: 0                ordinary (the same as leaving it out)
```

`newIncognitoSessionId()` in `@moonpie/shared` makes an id. The id only groups your own incognito media. It is not a
credential: the server serves, lists and deletes incognito media only for the key or user that made it.

- **LLM routes** (`/v1/chat/completions`, `/v1/completions`, `/v1/messages`, `/v1/embeddings`, `/v1/decide`,
  `/v1/decisions`): the record keeps only accounting, as described above.
- **Generator routes** (`/v1/images/generations`, `/v1/assets`, `/v1/sounds`, `/v1/videos`, `/v1/audio/speech`,
  the avatar): jobs are incognito. Work derived from an incognito job is incognito too, in the same session. That
  covers thumbnails, conversions, cutouts, exports and bakes.
- **Listing:** `GET /v1/jobs` and `GET /v1/images` *with* the header list only that incognito session's jobs. Without
  the header they list the library, which never contains incognito jobs. `GET /v1/jobs/{id}` and the file routes
  work for the owner with or without the header. Incognito job objects carry `"incognito": true` and `"expires_at"`
  (epoch seconds).
- **Agent sessions:** `POST /api/projects/{id}/sessions` with `"incognito": true`, or with the header. Orchestrator
  sessions and swarms cannot be incognito.
- `GET /v1/incognito` answers `{"enabled", "media_ttl_s", "jobs"}` for the caller.
- `POST /v1/incognito/end` with the header, or with the body `{"session": "inc_..."}`, deletes everything of that
  incognito session: media, jobs still running (they are cancelled first) and agent sessions. `{"all": true}` ends
  all of the caller's incognito sessions. On a `studio:*` listener the same routes are under `/api/studio/v1/`.
- **Errors:**
  - 400 `invalid_request`: the header value is not valid.
  - 403 `incognito_disabled`: the owner turned incognito off. The request is refused rather than quietly recorded.
  - 409 `incognito_unavailable`: the request would store something by design (a batch, a schedule, a saved voice).

```bash
S=$(node -e "import('@moonpie/shared').then(m => console.log(m.newIncognitoSessionId()))")
curl -s https://ai.example.com/v1/images/generations -H "Authorization: Bearer $KEY" \
  -H "X-MoonPie-Incognito: $S" -H 'Content-Type: application/json' -d '{"prompt": "a quiet harbour"}'
curl -s https://ai.example.com/v1/incognito/end -H "Authorization: Bearer $KEY" -H "X-MoonPie-Incognito: $S" -X POST
```

## Settings

| Setting | Default | |
|---|---|---|
| `settings.incognito.enabled` | `true` | Off: requests asking for incognito are refused (403), never recorded in full. |
| `settings.incognito.media_ttl_s` | `3600` | Longest an incognito result is kept when its session is not ended. It is checked every minute. |

Both apply without a restart and are in Settings → Logging → Incognito ([CONFIGURATION](CONFIGURATION.md)).

## What incognito does not hide

Incognito means "not kept by Moon-Pie after the session". It is not anonymity, and it does not hide anything from
whoever runs the server or the network in between.

- **The server owner and the machine.**
  - While a request runs, its prompt is in the server's memory, in the model's KV cache on the GPU, and in the
    worker processes.
  - Anyone with access to the machine can watch it live: a debugger, `/proc`, a modified server.
  - GPU memory is not wiped after a request.
  - The operating system may write memory to swap, or into a crash dump or core file.
  - Incognito media sits on the server disk until it is deleted. A deleted file can still be recovered from the disk
    unless the disk is encrypted, because deletion does not overwrite it.
- **Who made the request.**
  - The request record still says which key or user made a request, when, with which model and how many tokens:
    quotas and rate limits need it.
  - The audit log still records security events, such as a refused key or model, with the address.
- **The network.**
  - Cloudflare, a reverse proxy, Tailscale or anything else in front of the server sees the traffic and may log it:
    addresses, times, sizes, and the content where TLS ends at the proxy (Cloudflare Tunnel terminates TLS at
    Cloudflare).
  - A `debug` log level on a proxy is outside Moon-Pie's control.
- **Upstreams.** A model that is an `external` URL, a web search (DuckDuckGo) or a web fetch made by an agent goes
  to other services, which keep what they keep.
- **What the agent does.**
  - Files an incognito agent writes stay where it wrote them: the project directory on the server, or a folder you
    chose in the desktop app (only the desktop app's own temp folder is deleted).
  - Commands it runs can do anything their sandbox allows.
  - MCP servers receive what they are sent.
- **Your device.**
  - The browser's own history, the screen, the clipboard, downloads you save, browser extensions and the OS (swap,
    hibernation) are outside the app.
  - A browser or app that is killed rather than closed cannot end its session. The server then deletes the media
    after `media_ttl_s`, and the desktop app deletes its temp folder at the next start.
- **Older servers.** A server from before this feature ignores the header and keeps everything. The web studio
  checks `GET /v1/incognito` before it turns incognito on and stays off when the route is missing; other clients
  should do the same.

## Design notes

- **Accounting row, not memory-only counts.** Incognito requests keep a `requests` row and a `usage_events` row
  with counts only. Monthly token quotas and daily job quotas are computed from `usage_events`, rpm/tpm limits from
  in-memory windows. Counts kept only in memory would let a key escape its quota through incognito (or by
  restarting the server), and would leave the owner's usage charts wrong. The row holds no text a person wrote and
  no address. The `incognito` column (migration 7) lets the Monitor show it.
- **Incognito jobs have no database row.** Even a temporary row would put the prompt into SQLite and its WAL, and
  possibly into a backup taken at that moment. The job lives in `JobService`'s memory and its files under
  `outputs/incognito/`. That directory is removed at every start, because nothing can reach those files once the
  process that knew them is gone.
- **One flag, carried by context.** The HTTP front reads the header into `RouteContext.incognito` and runs the
  handler inside an `AsyncLocalStorage` scope. Code far from the route therefore records incognito without each
  layer passing it on: the avatar's turn, in-process speech, a cutout made on the way to a 3D model. Server-side
  agents carry it explicitly on their gateway and media calls.
- **Harness.** `AgentConfig.incognito` is what both the server's and the desktop's agents use:
  - the memory tool refuses write, update and delete with a clear message (it can still list and read);
  - a transcript handle that would write a file is swapped for `SessionStore.ephemeral`, which writes nothing;
  - no title is made from the prompt;
  - "always allow" answers stay session-scoped;
  - the model is told it is in an incognito session.
