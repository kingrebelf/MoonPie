# Monitor

The monitoring subsystem of `moonpie-server` (ARCHITECTURE section 10): a sampler, sample storage with rollups,
alerts, the `/api/monitor/*` routes and Prometheus `/metrics`. It is a `ServerExtension`
(`createMonitorExtension()` in `index.ts`, wired in `src/extensions.ts`). The JSON it serves is typed in
`packages/shared/src/monitor.ts`.

```
index.ts               the extension, and what other modules import
service.ts             the sampler loop: collect, build the snapshot, stream, store, alert
collectors/gpu.ts      nvidia-smi (one long-running loop process, plus short queries)
storage/               drives, file systems, and the folder scan (its own process)
collectors/host.ts     /proc and /sys: CPU, RAM, disks, network, temperatures, process trees
collectors/power.ts    the sensors helper's JSON, the GPU-only fallback, energy and cost
collectors/llama.ts    llama-server /metrics and /slots
collectors/internals.ts  LLM, queues, pool, generators, services, tunnel, fleet, auth
collectors/routes-stats.ts  requests and errors by route, rate-limit hits
store.ts               raw samples, 1-minute and 1-hour rollups, retention, series queries
catalogue.ts           the metric catalogue and the snapshot-to-samples mapping
alerts.ts              rules and the firing / resolved state machine
usage.ts switches.ts lifetime.ts   the report routes
prometheus.ts stream.ts routes.ts config.ts hooks.ts exec.ts
```

The root helper for wall and CPU power is separate: `sensors/` at the top of the repo.

## How a tick works

One loop. Every tick it reads the collectors, builds a `MonitorSnapshot`, sends frames to the stream, and (on
their own schedules) stores samples, evaluates alerts and does housekeeping. A tick that is still running when the
next is due is skipped, never doubled.

| What | Default | Setting (`config.monitor`) |
|---|---|---|
| Tick while someone watches `/api/monitor/stream` | 2 s | `fast_interval_s` |
| Tick while nobody watches | 5 s | `idle_interval_s` |
| Slow collections: per-process VRAM, process memory, disks, services, tunnel, pool, generators, auth, errors, alerts, other modules' metrics | 10 s | `slow_interval_s` |
| Store fast metrics | 5 s | `store_interval_s` |
| Store slow metrics | 30 s | `slow_store_interval_s` |
| GPU power draw | 5 s | `gpu_power_interval_s` |
| llama-server `/metrics` and `/slots` | every tick while a viewer is connected, a slot is busy or a request waits; else every slow tick | |
| hwmon temperatures | 30 s | fixed |
| Walk all of `/proc` for children of children (only when there are supervised children) | 30 s | `process_scan_interval_s` |
| ECC counters | 60 s | fixed |
| Rollups | 60 s | fixed |
| Lifetime ledger | 30 s, and on every `GET /api/monitor/lifetime` | fixed |
| Energy total saved | 60 s, and at shutdown | fixed |
| Retention pruning | 10 min | fixed |
| Tunnel hostnames from cloudflared | 60 s while the tunnel runs | fixed |
| Tunnel reachability check (off by default) | 5 min | `tunnel_check.enabled`, `.interval_s`, `.path` |

Viewers do not multiply work: the sampler runs once per tick however many clients watch, and each frame is
serialised once and written to all of them. The only thing viewers change is the tick interval (2 s instead of
5 s), and stored samples stay at `store_interval_s` either way, so the database grows at the same rate.

Every collector fails soft. A missing `nvidia-smi`, a hung driver, an unreadable `/proc` file, a stale sensors
file or a replica that does not answer becomes a `null` value and an entry in `snapshot.health`, never an
exception. One-shot subprocess calls have a 6 s timeout and the same command is never run twice at once; the
sensors file is parsed only when its modification time changes.

### Collectors

**GPU.** Three `nvidia-smi … --format=csv,noheader,nounits -lms <interval>` processes run for the life of the
server, each restarted with a growing delay (2 s to 60 s) if it dies:

| Loop | Fields | Interval |
|---|---|---|
| fast | utilisation, memory used and total, temperature, power limit, fan, `clocks_throttle_reasons.active`, PCIe link | the tick (2 s or 5 s) |
| power | `power.draw` | `gpu_power_interval_s` (5 s) |
| processes | `--query-compute-apps`: pid, name, memory | `slow_interval_s` (10 s) |

Power has its own loop because that one field costs about 3 ms of kernel time per GPU on this driver, six times
all the other fields together; a new `nvidia-smi` process per sample would cost several times more again.
`throttle_reasons` are decoded to names; `throttled` is true for `hw_slowdown`, `sw_thermal_slowdown`,
`hw_thermal_slowdown` and `hw_power_brake_slowdown`, not for the ordinary `sw_power_cap`. Each GPU process is
traced up its parent chain to a supervised child (`owner: "moonpie"`, with its service and model) or marked
`foreign`. ECC counters are read by a short one-shot query once a minute (about 40 ms of kernel time). Slowdown
thresholds come from `nvidia-smi -q -d TEMPERATURE`, once. On a host without NVIDIA cards set
`monitor.nvidia_smi` to `""`; otherwise the missing binary is reported as a stale sensor.

**Host.** `/proc/stat` (total, per socket, iowait), `/proc/loadavg`, `/proc/meminfo` (used = total − available;
page cache = Cached + Buffers − Shmem; shared; pinned; swap), `/proc/diskstats` and `/proc/net/dev` (rates
between two readings; partitions and virtual devices are not double counted), `statfs` on the mount of every
watched path (the data directory's parts, each LLM's GGUF, and `monitor.disks`), hwmon temperatures, uptime.
Memory of Moon-Pie's own processes is grouped by model: anonymous memory of every process in the tree plus the
largest file/shm mapping, so worker ranks that map the same weights are counted once (the legacy monitor used
Pss for this, which costs a page-table walk per read).

**Storage section.** `storage/volumes.ts` lists every mounted file system once (`/proc/self/mountinfo`, `statfs`) with
the drives under it (`/sys/class/block`: partitions, LVM, software RAID), at most every two seconds and only when
asked. One that is mounted in several places is listed at `/`, else where all of it is mounted, else at its shortest
path. A network drive is asked for its space only when it is a watched path, because `statfs` on a dead one never
returns. What fills each file system comes from a folder scan, `storage/scan-child.ts`: a separate process, so a busy
disk never holds up the event loop or its file threads. It calls `lstat` on one entry at a time at idle CPU and disk
priority, rests 60 ms after every 40 ms of work, and 300 or 1000 ms while `/proc/pressure/io` shows programs waiting
for the disks. It never opens a file, skips network drives, and stops after two hours. Opening the page starts one
when the last is older than `storage_scan_hours` (24; 0: only the button); a page refresh never does. The result is
kept in `state/storage-scan.json` (mode 600). Mounts that are not watched are stored as `host.disk_used_pct` too, for
the history, but raise no `disk_low` alert.

**Power.** Reads `state/sensors.json` (then `/run/moonpie-sensors/sensors.json`) written by `moonpie-sensors`.
`total_w` is the wall reading when there is one, else GPUs + CPU + DRAM, else GPU board power alone;
`power.basis` (`wall` | `components` | `gpus` | `none`) says which. Energy is integrated from `total_w` each tick
(a gap longer than four ticks is not counted) and priced with `price_per_kwh` (default
`prices.electricity_per_kwh`, 0.12) in `prices.currency`. `legacy_power_file` can point at the old
`/var/lib/ai3d-power/power.json` for the time before cutover.

**LLM.** Slots, replicas and queue depth come from the core (`ctx.replicas`, `ctx.queue`). Token rates, context
fill and the cache hit ratio come from each replica's llama-server `/metrics` and `/slots` (counter deltas, so a
generation shows while it runs); when an upstream has neither, rates fall back to the `requests` table and
`llm.rate_source` says `requests`. TTFT and queue-wait percentiles cover requests of the last 5 minutes.

**Everything else.** Pool: the pool extension's snapshot (below) plus the `switches` table. Generators: the
`jobs` table. Services: `ctx.supervisor.list()` with memory. Tunnel: `ctx.tunnel.status()` and `.routes()`.
Auth: the audit log (`auth.login_failed`, `auth.lockout`, rejected keys and sessions) and 429s. Errors by route:
every registered handler is wrapped once at start to count responses by status when they close; the LLM stream
route included.

## Storage

Tables `metric_samples`, `metric_rollup_1m`, `metric_rollup_1h` of the core schema. The monitor adds one nullable
column, `last`, to the two rollup tables when it first opens a database (`MetricStore.ensureSchema`).

| Tier | Resolution | Kept | Holds |
|---|---|---|---|
| raw | 5 s (fast metrics), 30 s (slow) | 24 h (`retention.raw_hours`) | value |
| 1 minute | 60 s | 30 days (`retention.rollup_1m_days`) | count, sum, min, max, last |
| 1 hour | 3600 s | 365 days (`retention.rollup_1h_days`) | count, sum, min, max, last |

A batch of samples is one transaction of multi-row inserts. Rollups run once a minute for every complete minute
(and hour) since the last one, so they catch up after downtime; the watermarks are in the `settings` table
(`monitor.rollup_1m_until`, `monitor.rollup_1h_until`). Usage events and request records are kept by the core
(`settings.logging.retention_days`, 400); lifetime totals survive that pruning in their own ledger
(`settings` key `monitor.lifetime`).

`GET /api/monitor/series` picks the tier from the step and the range: raw for steps under a minute while the
range starts inside the raw retention, 1-minute rollups for steps under an hour inside theirs, else 1-hour
rollups. The step is rounded up to the tier's resolution and raised so a response never exceeds 2000 points;
without `step` it aims at about 240 points. The newest part of a rollup tier (not rolled up yet) is filled from
the finer tier, so a chart reaches the present.

## Routes

On `full` listeners, for a session of any role or a key with `monitor:read`. `/metrics` is also on `public-api`
listeners (key with `monitor:read`).

| Route | Returns (type in `@moonpie/shared`) |
|---|---|
| `GET /api/monitor/snapshot` | `MonitorSnapshot`: everything current |
| `GET /api/monitor/stream` | SSE, see below |
| `GET /api/monitor/catalogue` | `MonitorCatalogue`: every metric with unit, description, labels; cadences; retention |
| `GET /api/monitor/series?metric=a,b&labels=gpu=0&from=&to=&step=` | `MonitorSeriesResponse`. `from` / `to`: epoch seconds, epoch ms, or relative (`-15m`, `-6h`, `-7d`); default the last hour. `step`: seconds or `30s`, `5m`, `1h` |
| `GET /api/monitor/usage?range=1h\|24h\|7d\|30d&group=key\|model\|kind` | `MonitorUsageResponse` |
| `GET /api/monitor/requests?limit=&before=&key_id=&model=&route=&class=&status=ok\|error&bodies=1` | `MonitorRequestsResponse` |
| `GET /api/monitor/switches?since=&limit=` | `MonitorSwitchesResponse` |
| `GET /api/monitor/lifetime` | `MonitorLifetime` |
| `GET /api/monitor/audit?limit=&before=&action=&actor=` | `MonitorAuditResponse` |
| `GET /api/monitor/storage`, `POST /api/monitor/storage/scan` (`admin`) | `MonitorStorage`, see Storage section below |
| `GET /api/monitor/alerts` | `MonitorAlertsResponse`: firing, history (last 500 transitions), rules |
| `GET /metrics` | Prometheus text 0.0.4 |

Nothing here returns a key, a key hash or a prompt. `requests` omits client addresses and bodies; with `bodies=1`
it returns stored bodies only to a principal with the `admin` scope and only when
`settings.logging.store_bodies` is on (otherwise 403).

### Stream

```
retry: 3000

event: snapshot                       first message, and again after a client fell behind
data: <MonitorSnapshot>

id: 1042
event: fast                           every tick (2 s while watched)
data: {"time":…,"seq":1042,"interval_s":2,"sections":{"gpus":[…],"host":{…},"power":{…},"llm":{…},"queues":[…]}}

id: 1045
event: slow                           every slow tick (10 s)
data: {"time":…,"seq":1045,"interval_s":2,"sections":{"pool":{…},"generators":{…},"services":[…],"tunnel":{…},"fleet":{…},"auth":{…},"errors":{…},"alerts":[…],"health":[…]}}

event: alert                          one alert changed state
data: {"time":…,"alert":{…}}

: hb                                  comment, when nothing was sent for 15 s
```

A frame's `sections` replace the snapshot's top-level keys of the same name:
`snapshot = { ...snapshot, ...frame.sections, time: frame.time, seq: frame.seq, interval_s: frame.interval_s }`.
`?full=1` sends a whole `MonitorSnapshot` as a plain `data:` message every tick instead, for clients that do not
want to merge.

Backpressure: when a client's socket buffer is full it is skipped (nothing is queued for it); once it drains it
gets a fresh `snapshot`. A client blocked for 30 s is disconnected. At most 64 streams are open; the 65th gets
503. A stream opened with a session ends when that session expires.

## Metric catalogue

`GET /api/monitor/catalogue` is the source of truth; this is what the monitor itself records. Prometheus names are
`moonpie_` + the name with dots as underscores (`gpu.temp_c` → `moonpie_gpu_temp_c{gpu="0"}`).

Fast (stored every 5 s):

| Metric | Unit | Labels |
|---|---|---|
| `gpu.util_pct`, `gpu.vram_used_mb`, `gpu.temp_c`, `gpu.power_w`, `gpu.fan_pct`, `gpu.throttled` | %, MiB, °C, W, %, bool | `gpu` |
| `host.cpu_pct`, `host.iowait_pct`, `host.load1` | %, %, load | |
| `host.cpu_socket_pct` | % | `socket` |
| `host.ram_used_mb`, `host.ram_available_mb`, `host.ram_cache_mb` | MiB | |
| `host.net_rx_bps`, `host.net_tx_bps`, `host.disk_read_bps`, `host.disk_write_bps` | B/s | |
| `power.total_w`, `power.wall_w`, `power.gpus_w`, `power.cpu_w`, `power.dram_w`, `power.other_w` | W | |
| `llm.tokens_in_per_s`, `llm.tokens_out_per_s`, `llm.slots_busy`, `llm.context_fill` | tok/s, tok/s, slots, ratio | |
| `queue.waiting`, `queue.running` | requests | `model` |

Slow (stored every 30 s):

| Metric | Unit | Labels |
|---|---|---|
| `gpu.vram_foreign_mb`, `gpu.ecc_uncorrected` (counter) | MiB, errors | `gpu` |
| `host.ram_shared_mb`, `host.ram_pinned_mb`, `host.ram_moonpie_mb`, `host.swap_used_mb` | MiB | |
| `host.disk_used_pct` | % | `mount` |
| `host.temp_c` | °C | `socket` |
| `process.rss_mb` | MiB | `group` (model id, or `moonpie-server`) |
| `power.cost_per_hour`, `power.energy_kwh` (counter) | currency/h, kWh | |
| `llm.slots_total`, `llm.ttft_ms_p50`, `llm.ttft_ms_p95`, `llm.cache_hit_ratio`, `llm.prompt_uncached_tokens_p90`, `llm.requests_per_min`, `llm.errors_per_min` | | |
| `queue.oldest_wait_s`, `queue.wait_ms_p50`, `queue.wait_ms_p95` | s, ms, ms | `model` |
| `pool.replicas`, `pool.switches_per_hour`; `pool.models_waiting`, `pool.models_unhealthy` (with the pool extension) | | |
| `generators.active`; `generators.running` | jobs | —; `kind` |
| `services.running`, `services.unhealthy`, `services.restarts` (counter) | | |
| `tunnel.up`, `tunnel.connections` (only while the tunnel is enabled) | bool, connections | |
| `fleet.sessions_running`, `fleet.sessions_waiting`, `fleet.tokens_per_s` (only with an agents provider) | | |
| `auth.failed_logins_5m`, `auth.rejected_credentials_5m`, `auth.rate_limit_hits_5m` | events | |
| `http.requests_5m`, `http.errors_5m` | requests | |
| `alerts.firing` | alerts | |
| `monitor.tick_ms`, `monitor.cpu_pct`, `server.rss_mb` | ms, % of one core (whole server process), MiB | |
| `server.event_loop_delay_ms` | ms | longest event-loop delay since the previous slow tick |

A reading that is `null` stores no sample (a gap in the chart), never a zero. `/metrics` adds
`moonpie_build_info`, `moonpie_start_time_seconds`, `moonpie_http_requests_total{route,class}` and
`moonpie_auth_rate_limit_hits_total`.

## Alerts

A rule fires once its condition has held for `for_s`, and resolves once the condition has been absent for the
same time (at least 10 s). Each finding is its own alert (`gpu_temp_high:2`, `disk_low:/mnt/models`). Firing
alerts and those resolved in the last hour are in `snapshot.alerts`; every transition is an `alert` stream
event, a log line, and an entry in the history (`GET /api/monitor/alerts`, the last 200 survive a restart).

| Rule | Severity | Fires when | Threshold | `for_s` |
|---|---|---|---|---|
| `gpu_temp_high` | warning | a GPU is within the threshold of its slowdown temperature (87 °C assumed if unknown) | 5 °C | 30 |
| `gpu_throttled` | critical | the driver reports a thermal or hardware slowdown | | 10 |
| `gpu_vram_foreign` | warning | VRAM use above the threshold and a foreign process holds 256 MiB or more of it | 95 % | 60 |
| `gpu_ecc_errors` | critical | uncorrected ECC errors above the threshold | 0 | 0 |
| `disk_low` | warning | a watched mount has less free space than the threshold | 10 % | 60 |
| `ram_low` | warning | available RAM below the threshold | 5 % of total | 30 |
| `swap_full` | warning | swap use above the threshold; swap areas under 1 GiB are ignored | 95 % | 120 |
| `service_crash_loop` | critical | a child restarted the threshold number of times in 10 minutes, or has failed | 3 | 0 |
| `queue_wait_high` | warning | the oldest waiting request of a model is older than the threshold | 120 s | 30 |
| `tunnel_down` | critical | the tunnel is enabled and cloudflared is not running, has no edge connection, or a hostname failed its reachability check | | 60 |
| `auth_failures` | warning | failed sign-ins plus rejected keys and sessions in 5 minutes reach the threshold | 20 | 0 |
| `sensor_stale` | warning | a collector has no fresh data | | 60 |
| `event_loop_stalled` | critical | the server's event loop was blocked longer than the threshold in the last 10 minutes (every request waited) | 2000 ms | 0 |

Tune or switch off per rule, and add a webhook:

```jsonc
"monitor": {
  "alerts": {
    "enabled": true,
    "webhook_url": "https://hooks.example.com/moonpie",          // POST per transition; public http(s) only
    "rules": { "gpu_temp_high": { "threshold": 8, "for_s": 60 }, "swap_full": { "enabled": false } }
  }
}
```

The webhook body is `{"event": "firing" | "resolved", "time", "host", "alert": MonitorAlert}`. It goes through the
core's `guardedFetch`: a URL that resolves to a private, loopback or link-local address is refused (and logged),
redirects are checked hop by hop, and at most four posts are in flight.

## Usage, switches, lifetime

**Usage** reads `usage_events` for tokens and counts, and `requests` / `jobs` for generation time. The
convention for generator events (`ctx.usage.recordEvent`): `kind` is the job kind (`image`, `cutout`, `3d`,
`sound`, `video`, `voice`, `avatar`), `jobs: 1`, and `units` is the number of images for `image` and the seconds
of footage for `video` (an `image` event without units counts as one image). LLM requests have `kind: "llm"` and
`jobs: 0`. Ranges and buckets are the legacy ones: `1h` = 60 × 60 s, `24h` = 48 × 30 min, `7d` = 42 × 4 h,
`30d` = 30 × 1 day. Requests made from the web UI without a key are the row `session`.

**Switches.** One row of statistics per model that was loaded. A switch-over is the load plus the unloads and
evictions that ended on the same GPU within 5 minutes before the load began; `count`, `last_ms`, `avg_ms`,
`fastest_ms`, `slowest_ms` are over whole switch-overs, `unload_avg_ms` and `load_avg_ms` over their parts.

**Lifetime.** Totals since the ledger began, plus an optional baseline from the old stack. Savings use the
legacy formula with the prices in `monitor.prices` (editable through `PATCH /api/settings`; they apply at once):

```
llm    = input/1e6 × llm_input_per_m + cached/1e6 × llm_cached_input_per_m + output/1e6 × llm_output_per_m
images = images × image_each        assets_3d = assets_3d × asset_3d_each
sounds = sounds × sound_each        video     = video_seconds × video_per_second
energy.cost = kWh × electricity_per_kwh        (shown beside the savings, not subtracted)
```

Defaults: 0.15 / 0.016 / 0.47 per million tokens, 0.012 per image, 0.10 per 3D asset, 0.02 per sound, 0.04 per
second of video, 0.12 per kWh, all USD.

The cutover script imports the old ledger once, after the old services have stopped:

```ts
import { openCore } from '@moonpie/server';                       // dist/app.js
import { importLegacyLifetime } from '@moonpie/server/dist/monitor/index.js';

const core = openCore(process.env.MOONPIE_HOME);
importLegacyLifetime(core.db, {
  ledgerFile: '/var/lib/ai3d-power/lifetime.json',                // tokens (baseline + live), energy_kwh
  powerFile: '/var/lib/ai3d-power/power.json',                    // lifetime.generators: images, 3D, sounds, video
  // or generatorUsageFile: '/srv/legacy/dashboard/state/usage.jsonl'
});
core.db.close();
```

It replaces any earlier baseline, so running it twice counts nothing twice. Copy
`<legacy runtime root>/state/savings-prices.json` into `monitor.prices` if the owner edited it.

## For other modules

```ts
import { monitorHooks } from '../monitor/index.js';
```

`monitorHooks(ctx)` works from any extension's `register` or `start`, in any order, and is harmless when the
monitor is not installed.

**Publish metrics.** Declare them, return current values. `collect` runs every slow tick (10 s); it must be quick.
A throw is caught and shown in `snapshot.health` as `source:<name>`. Points whose metric is not declared are
dropped. Declared metrics appear in the catalogue, in `/api/monitor/series` and in `/metrics` with no other work.

```ts
monitorHooks(ctx).registerSource({
  name: 'generators',
  metrics: [{ name: 'generators.warm_cache_mb', unit: 'MiB', description: 'Weights kept warm in RAM', labels: ['kind'], type: 'gauge', cadence: 'slow', source: 'generators' }],
  collect: () => [{ metric: 'generators.warm_cache_mb', labels: { kind: 'video' }, value: 43900 }],
});
```

**Pool.** The pool extension already does this in its `register`:
`monitorHooks(ctx).setPoolProvider(() => scheduler.snapshot())`. From that `PoolSnapshot` the monitor takes GPUs,
replicas, generator queues (with the scheduler's `waiting_reason`), current `decisions`, unhealthy models and
registration `problems`; switches come from the `switches` table. Without a provider the monitor calls the registered `GET /api/pool` handler in-process and
uses its answer if it has that shape; without either it shows LLM replicas and queues from the core only
(`pool.available: false`). Model workers registered with `ctx.supervisor` get memory, restarts and GPU process
attribution automatically; name a child after its replica id (`<model>@gpu<N>`) and it is grouped under the model.

**Alert transitions.** `monitorHooks(ctx).onAlert((alert) => ...)` is called on every firing and resolved
transition, after the monitor's own handling (log line, stream event, webhook). `monitorHooks(ctx).monitor` gives the
running engine (`engine.firing()`, `engine.pending()`, `engine.describe(...)`), its settings, `tick()` and the current
snapshot. The watchdog (`src/watchdog/`, docs/WATCHDOG.md) registers its rules with `registerAlertRule` and turns
transitions into incidents and notifications this way.

**Agents.** The provider the agents module will implement:

```ts
monitorHooks(ctx).setAgentsProvider(() => ({
  sessions_running, sessions_waiting, sessions_awaiting_permission, sessions_total, fleets_running, tokens_total,
}));
```

`fleet.tokens_per_s` is derived from the change in `tokens_total`. Until a provider is set, `fleet.available` is
false and every count is 0.

**Generators.** Nothing to call: write `jobs` rows and `usage_events` as the server README says and they show up
in `snapshot.generators`, the usage table and lifetime totals. Put the unit count in `units` as described above.

## Config reference

`config.monitor` (schema with defaults in `config.ts`; an invalid section is logged and the defaults are used):

```jsonc
"monitor": {
  "enabled": true,
  "fast_interval_s": 2, "idle_interval_s": 5, "slow_interval_s": 10,
  "store_interval_s": 5, "slow_store_interval_s": 30, "gpu_power_interval_s": 5, "process_scan_interval_s": 30,
  "retention": { "raw_hours": 24, "rollup_1m_days": 30, "rollup_1h_days": 365 },
  "nvidia_smi": "nvidia-smi",                 // "" disables GPU sampling
  "sensors_file": null,                       // default: state/sensors.json, then /run/moonpie-sensors/sensors.json
  "sensors_stale_s": 30,
  "legacy_power_file": null,                  // "/var/lib/ai3d-power/power.json" before cutover
  "storage_scan_hours": 24,                   // age at which opening the page starts a new folder scan; 0: button only
  "disks": [],                                // extra paths whose mounts are watched
  "price_per_kwh": null,                      // default: prices.electricity_per_kwh
  "prices": { "currency": "USD", "llm_input_per_m": 0.15, "llm_cached_input_per_m": 0.016, "llm_output_per_m": 0.47,
              "image_each": 0.012, "asset_3d_each": 0.1, "sound_each": 0.02, "video_per_second": 0.04,
              "electricity_per_kwh": 0.12, "llm_model": "…", "image_basis": "…", "asset_3d_basis": "…", "sound_basis": "…", "video_basis": "…" },
  "tunnel_check": { "enabled": false, "interval_s": 300, "path": "/health" },
  "alerts": { "enabled": true, "webhook_url": null, "rules": {} }
}
```

## Measured on the 4 x V100 host

Live run of the sampler alone (temp data directory, port 7765, real `nvidia-smi` and `/proc`, the legacy
`power.json` as power source, a llama-server polled as an external replica), on the production machine while it
was serving other work (load average about 4):

| | Server process | `nvidia-smi` loops | One-shot children | Total, % of one core |
|---|---|---|---|---|
| Nobody watching (5 s ticks, 5 min) | 0.34 | 0.35 | 0.02 | **0.70** |
| Three stream viewers (2 s ticks, 170 s) | 0.59 | 0.59 | 0.00 | 1.18 |

The floor is the NVIDIA driver, not the sampler: on these cards one `power.draw` read costs about 3 ms of kernel
time per GPU (12 ms per sample of four), and `clocks_throttle_reasons` another 3 ms per sample. That is why power
has its own loop at 10 s (5 s while watched) and ECC is read every 5 minutes. For comparison, the legacy monitor
started a new `nvidia-smi` every 5 s, which alone is about 84 ms per sample (1.7 % of a core). A tick takes 6 to
7 ms of wall time; the server process holds about 85 MiB.

The stream sent each of three viewers the same bytes: 3.8 kB/s (a fast frame is about 7 kB with sixteen GPU
processes listed, a slow frame 1.3 kB).

Agreement with the system tools at the same moment: VRAM per GPU identical to `nvidia-smi`, temperatures within
1 °C, GPU power within the sampling difference (282.3 W against 283.3 W in the legacy monitor), wall / CPU / DRAM
power identical to the legacy `power.json` (562 / 87.5 / 25.1 W), RAM total 257773 MiB against 257772 from
`free -m`, available within 0.4 % (sampled seconds apart), load averages identical.

Storage, at the default cadence (89 series in the benchmark: 48 fast, 41 slow; 82 on the live run, which had one
model and no children). Measured on the root disk (ext4) while other workloads were reading 150 MB/s from it:

| | |
|---|---|
| Rows written | 9.6 rows/s raw (830,000 a day), 128,000 minute rows a day, 2,100 hour rows a day |
| CPU for all writes and rollups | 4.0 ms per 5 s = 0.08 % of one core |
| One batch (one transaction), wall time | median 2.3 ms; 95th percentile 83 ms and worst 2.0 s when a WAL checkpoint had to wait for the busy disk |
| One minute's rollup, wall time | median 7.7 ms, 95th percentile 97 ms |
| Pruning | 54 ms per step (30 minutes of raw data) |
| Series query | last 5 min at 5 s, 8 metrics (20 lines): 9 ms; last hour at 15 s, 3 metrics (9 lines): 55 ms; last 12 h, auto step (1-minute tier): 24 ms |

Database growth: about 80 MB on the first day (67 MB of raw samples, which then stay flat at 24 h; 13 MB of
minute rollups; 0.3 MB of hour rollups). After that 13 MB a day until day 30 (about 460 MB), then 0.3 MB a day
until a year is full (about 570 MB), then flat. A raw row costs about 80 bytes and a rollup row about 100,
because the core schema keeps a second index on `time` in each table.

`node:sqlite` is synchronous: the rare long write above blocks the whole server for that long. It is the
checkpoint's fsync waiting on a contended disk, not CPU. Keeping the data directory on a disk that is not shared
with model loading avoids it.

## Known gaps

- GPU power is read every 10 s while nobody watches (5 s while someone does), not every 2 to 5 s: one read costs
  12 ms of kernel time on this hardware. `gpu_power_interval_s: 5` restores 5 s for about 0.12 % of a core. Energy
  is unaffected when the sensors helper is installed, because it is integrated from wall power.
- With 2 s ticks, fast metrics are stored every third tick (6 s), not every 5 s.
- Xid errors are not collected (they are only in the kernel log, which needs root). ECC counters are.
- Requests rejected before a handler runs (bad credentials, per-IP rate limit) are not in `errors.by_route`; they
  are counted in `auth.*` from the audit log and the rate limiter. A response hook in the core would make this
  exact and remove the handler wrapping.
- Queue-wait percentiles exist for LLM queues only; generator queues report depth and oldest wait from the pool.
- Per-slot key names are not shown: the core does not expose which request holds which llama-server slot.
- The reachability check sees the tunnel from this server's own network path, which may differ from a client's.
- BMC temperatures written by the sensors helper are not in the snapshot yet (hwmon temperatures are).
