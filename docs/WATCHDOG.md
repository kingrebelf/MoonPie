# Watchdog: health checks, incidents and notifications

The watchdog checks the server on a schedule and tells you when something is wrong, by email, webhook, push to your
phone, a linked chat, the desktop app and the web UI. Every alert says **what is wrong, since when, the likely cause
and what to do**, and you get a **resolved** follow-up when it is fixed. Each one is an incident on the
**Incidents** page (`/incidents`) with the log lines that go with it.

It exists because of 2026-11-29: from 19:56 UTC the public site answered Cloudflare 502 for about 20 minutes. Two bulk
model downloads (66 and 8 parallel connections) filled the 20 MB/s home line, cloudflared's QUIC connections to
Cloudflare timed out ("no recent network activity"), and requests stopped reaching the tunnel while Moon-Pie itself
stayed healthy. The same day a library model failed to load (cudaMalloc out of memory) and was marked unhealthy. The
monitor even raised an alert for that one, and nobody was told. Both incidents are replayed in
`apps/server/test/watchdog/replay.test.ts`.

Code: `apps/server/src/watchdog/` (the `watchdog` extension), types and routes in `packages/shared/src/watchdog.ts`,
settings in the `watchdog` section of `config.json`, help in `packages/shared/src/help/settings/watchdog.ts`.

## Checks

The watchdog's rules run inside the monitor's alert engine (`apps/server/src/monitor/alerts.ts`) beside the monitor's
own, so debounce, firing and resolution work the same for all of them: a rule fires once its condition has held for
`for_s`, and resolves once it has been absent for the same time (at least 10 s). The watchdog's probes run every
`watchdog.interval_s` (30 s); rules are evaluated on the monitor's slow tick (10 s) against the newest results.

| Rule | Severity | Fires when | Debounce |
|---|---|---|---|
| `public_unreachable` | critical | the public URL, fetched through the internet and Cloudflare, timed out or got a Cloudflare error page (502, 503, 504, 52x, 530) `public.failures` times in a row | 3 failed fetches (about 90 s) |
| `tunnel_degraded` | warning | cloudflared holds fewer than `tunnel.min_connections` edge (HA) connections, or its request errors plus log timeouts reach `tunnel.errors_per_min` | 60 s |
| `network_saturated` | warning | the internet interface receives (or sends, with `line_up_mb_s`) more than `network.saturation_pct` of the line; names the processes with the most internet connections, and whether they are Moon-Pie's | `network.for_s` (90 s) |
| `model_unhealthy` | critical | the pool marked a model unhealthy after failed loads, or an LLM replica failed for good; the reason is read from the model's own log (out of GPU memory, a damaged GGUF, a missing file, a taken port, the OOM killer) | none |
| `job_failures` | warning | the newest `jobs.failure_streak` generator jobs of one model failed, within `jobs.window_min` | none |
| `local_service_down` | critical | a listener does not answer its own `/health` on loopback | 30 s |
| `service_unhealthy` | warning | a supervised child fails its health check or waits to restart | 120 s |
| `db_errors` | critical | a small read and write to the database failed, or database errors were logged in 5 minutes | none |
| `db_slow` | warning | that read and write took longer than `db.slow_ms` | 60 s |
| `cert_expiry` | warning | a certificate expires within `expiry.warn_days`: the public address (from the edge), a locally managed tunnel's `cert.pem`, `expiry.cert_files` | none |
| `gpu_xid` | critical | the NVIDIA driver logged Xid errors in the last 30 minutes (`journalctl -k`; needs the systemd-journal or adm group, else the check switches itself off) | none |
| `ram_pressure` | warning | tasks stalled on memory more than 10 % of the last minute (`/proc/pressure/memory`) | 60 s |

The monitor's own rules are part of the same list and notify the same way: `tunnel_down`, `service_crash_loop`,
`gpu_temp_high`, `gpu_throttled`, `gpu_ecc_errors`, `gpu_vram_foreign`, `disk_low` (every mount in
`monitor.disks` and the data directory's), `ram_low`, `swap_full`, `queue_wait_high`, `schedule_failing`,
`auth_failures`, `sensor_stale`, `owner_no_recovery_email`, `owner_no_totp`, `recovery_flood`, `event_loop_stalled` ([OPERATIONS](OPERATIONS.md)). Thresholds of any rule can be
tuned or a rule switched off in `monitor.alerts.rules`.

**Likely cause.** When an incident opens, the watchdog looks at everything it measured. A tunnel alert while the line
was saturated in the last 10 minutes says so and names the process ("python3 hf download (pid 31337, 66
connections)"); a tunnel alert with cloudflared timeouts and a healthy Moon-Pie blames the line or the ISP; a
listener that does not answer locally blames Moon-Pie. A model or crash-loop alert quotes the line of the model's log
that explains it.

**Tokens never leave.** Log lines in excerpts and messages pass through a scrubber that removes anything that looks
like a token, key, password or bearer credential. The cloudflared token is never read; the watchdog reads cloudflared's
loopback metrics and its log only.

## Incidents

One incident per firing alert (`<rule>` or `<rule>:<instance>`, for example `disk_low:/mnt/models`). It keeps:
severity, title, the latest message, the likely cause and what to do, when it opened and resolved, who acknowledged
it, the log excerpts taken when it opened (the server's recent warnings and errors, cloudflared's log, the model's
log, the network's top talkers, the kernel's Xid lines) and the delivery log (each channel, event and result). The
request ids found in the excerpts are listed so a failed request can be followed through the logs.

Incidents are kept 90 days (at most 5000). Acknowledging one stops its reminders.

**Request ids.** Every HTTP request gets an id (`X-MoonPie-Request-Id`, `req_...`). Every server log line written while
serving it carries `request_id` (an `AsyncLocalStorage` context in `apps/server/src/util/request-context.ts`), calls to
model workers pass it on as `X-MoonPie-Request-Id` (a queued job passes its job id), and the worker logs it when it
accepts the job (`job ... accepted: op=... request_id=...`). One id leads from the gateway through the pool to the
worker's own log.

## Notifications

Channels (`watchdog.notify`), each with its own `min_severity`:

| Channel | What it needs |
|---|---|
| Web UI | nothing: open pages show a banner and a toast, and the browser can show a system notification if you allow it |
| Desktop app | nothing: the app listens to `GET /api/watchdog/events` and shows native notifications (switch in the app's Settings, Notifications) |
| Email | outgoing mail (Settings, Mail); goes to every owner's verified recovery email, or `email.to` |
| Webhooks | a public URL; `json` (a `WatchdogEvent`), `slack`, `discord` or `ntfy` (an ntfy topic URL, self-hosted or not) |
| Chat | a chat linked under Settings, Channels with notifications on |
| Push | nothing outside Moon-Pie: see [Push to your phone](#push-to-your-phone) |

A message looks like this:

```
[CRITICAL] Public address not reachable (strata.example.com)

What: https://strata.example.com/health failed 3 checks in a row: Cloudflare answered 502: the edge cannot reach this server through the tunnel
Since: 2026-11-29 19:59 UTC (4 min ago)
Likely cause: The internet line was saturated (99 % of capacity): Cloudflare's tunnel connections time out when the line is full. Most connections: python3 hf download (pid 31337, 66 connections); python3 fetch_weights.py (pid 31400, 8 connections).
What to do: Pause or cap the download that fills the line (Moon-Pie's own downloads are capped by settings.models.download_max_mb_s). ...
Server: strata.example.com
Details and logs: https://strata.example.com/incidents?id=inc_...
```

and later `[RESOLVED] Public address not reachable (strata.example.com)` with how long it lasted.

**Policy.**

- `min_severity` (default `warning`): info alerts stay on the Incidents page.
- `severity`: per-rule overrides, `{ "network_saturated": "critical" }`.
- Mutes: `muted` in the config for good, or the Mute buttons on the Incidents page (an hour, a day, until unmuted;
  `POST /api/watchdog/mutes`). A muted alert still opens an incident.
- `quiet_hours`: warnings are held and sent as one summary when quiet hours end; critical alerts still go out
  (`quiet_hours.critical`).
- `repeat_min` (120): a critical incident nobody acknowledged is sent again.
- `max_per_hour` (30) per channel: an alert storm is capped; what was cut shows in the delivery log.
- `digest`: a daily summary at `digest.hour`, "all clear" included, so silence is never ambiguous.
- Settings, Notifications has a **Send test** button per channel (`POST /api/watchdog/test`).

The monitor's older `monitor.alerts.webhook_url` still posts every transition as before.

## Push to your phone

Moon-Pie serves a private push topic compatible with the [ntfy](https://ntfy.sh) app's subscribe API, on its own
address, so phone notifications need no account and no third-party server:

1. Settings, Notifications: turn **Push** on (`watchdog.notify.push.enabled`) and open **Phone setup**. It shows the
   server URL (`<public URL>/ntfy`) and a long random topic name (`GET /api/watchdog/push`, owner only; kept sealed in
   `secrets/watchdog-push-topic`).
2. In the ntfy app (Android or iOS): Subscribe to topic, **Use another server**, paste the server URL, enter the topic.
3. Send a test from Settings, Notifications.

The topic name is the secret: anyone who has it can read the alerts. **New topic** (`POST /api/watchdog/push`) makes
another and cuts every old subscriber off. While push is off, `/ntfy/...` answers 404. Served routes:
`GET /ntfy/<topic>/json` (a JSON stream; `?poll=1` answers at once) and `GET /ntfy/<topic>/sse`, with `?since=all`,
a message id, epoch seconds or a duration (`10m`). Messages of the last 12 hours are kept in memory. Only `full`
listeners serve them, so they are reachable wherever the web UI is. On iOS, ntfy delivers instantly only through its
own relay for self-hosted servers; without it, messages arrive when the app polls.

## Download guard

Moon-Pie's own bulk downloads are capped so they cannot fill the line and take the tunnel down:

| Setting | Default | What it does |
|---|---|---|
| `settings.models.download_max_mb_s` | 5 | MB/s all model-library downloads may use together (`0`: no cap). The transfer pauses its socket for as long as each chunk costs, so the sender slows down. |
| `settings.models.download_max_connections` | 2 | Connections those downloads may hold together; also sets the parallelism of model workers' Hugging Face client (`HF_XET_NUM_CONCURRENT_RANGE_GETS`, `HF_HUB_ENABLE_HF_TRANSFER=0`, `HF_XET_HIGH_PERFORMANCE=0`). |

`GET /api/watchdog/bandwidth` reports the cap and the current rate. Downloads started outside Moon-Pie (an `hf
download` in a shell) are not capped by it; the `network_saturated` alert names them. To keep such tools polite,
set `HF_XET_HIGH_PERFORMANCE=0` and fewer workers, or rate-limit them (`trickle`, `wondershaper`).

## API

All routes are on `full` listeners. `monitor:read` reads, `admin` changes. Shapes in `packages/shared/src/watchdog.ts`;
the full list is in [API](API.md#watchdog).

## Settings

The whole `watchdog` section with defaults is in [CONFIGURATION](CONFIGURATION.md); every field has a help entry in
Settings, Notifications.
