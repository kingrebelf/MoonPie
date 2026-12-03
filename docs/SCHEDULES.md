# Scheduled agent tasks

A **schedule** runs an agent task by itself at set times: once, every few minutes, several times a day, on some
weekdays, monthly, or on a cron expression. Each run is an ordinary agent session (see [AGENTS.md](AGENTS.md)) with
its own transcript, so you can open any run and read what the agent did.

Schedules live in two places:

- **Server schedules** run on the Moon-Pie server, in a server project, around the clock. Create them in the web UI
  (Agents → Schedules), in the desktop app (Schedules, with a server selected) or with the API below.
- **Local schedules** run inside the desktop app, on "This computer" or an SSH environment, **only while the app is
  open** (see [Local schedules](#local-schedules-desktop-app)).

Both use the same trigger engine and the same runner code (`packages/shared/src/schedules-engine.ts` and
`schedules-runner.ts`), so a schedule's times and policies mean exactly the same thing in either place.

## Concepts

| Term | Meaning |
| --- | --- |
| Trigger | When it runs: `once`, `interval`, `daily` ("times a day"), `weekly`, `monthly` or `cron`. |
| Time zone | IANA name (`America/Denver`, `Europe/Berlin`, `UTC`). Wall-clock times are in this zone. Default: the server's zone (the computer's for local schedules). |
| Window | Optional start and end (wall clock in the zone). Nothing runs outside it. A date alone means its midnight for the start and the end of that day for the end. |
| Max runs | Optional: stop after this many timed runs ("run now" does not count). |
| Jitter | Optional: start each run up to N seconds late, at random but always the same for a given schedule and time, so many schedules on the hour do not all start at once. |
| Task | The prompt and where it runs: project, model, permission mode, tools, limits, new or continued session, agent mode. |
| Policies | What happens on overlap, after downtime, on failure and when a run takes too long; the queue class. |
| Notifications | In app, by email and by webhook, on success, failure, always or never. |
| Run | One execution: `queued`, `running`, `succeeded`, `failed`, `timed_out`, `cancelled` or `skipped`, with its session, tokens, the final answer (up to 8000 characters) and an error. |

Every schedule shows its timing in plain English, for example
`Every weekday at 09:00 and 17:30 (America/Denver)`, and the editor shows the next 5 run times as you type.

## Triggers

All examples are request bodies of `POST /api/schedules` (only the timing part).

### Once

```json
{ "trigger": { "type": "once", "at": "2026-12-01T09:00" }, "timezone": "America/Denver" }
```

"Once, on Tue 1 Dec 2026 at 09:00 (America/Denver)". A time in the past is refused.

### Every N minutes, hours or days (`interval`)

```json
{ "trigger": { "type": "interval", "every": 15, "unit": "minutes" } }
{ "trigger": { "type": "interval", "every": 2, "unit": "hours", "anchor": "2026-12-01T08:00" } }
{ "trigger": { "type": "interval", "every": 30, "unit": "minutes", "between": { "start": "09:00", "end": "17:00" }, "weekdays": [1, 2, 3, 4, 5] } }
{ "trigger": { "type": "interval", "every": 3, "unit": "days", "anchor": "2026-12-01T07:30" } }
```

Runs fall on `anchor + k × every`. Without an anchor the server uses the next whole minute after the schedule is
created (and stores it, so the grid never moves). For minutes and hours you may limit runs to a time window of the
day (`between`, inclusive; `22:00`-`06:00` spans midnight) and to weekdays (0 = Sunday ... 6 = Saturday, of the run
time itself). Minutes and hours are **exact elapsed time**: a DST change does not shift them. Days keep the anchor's
time of day on the wall clock.

### Times a day (`daily`)

```json
{ "trigger": { "type": "daily", "times": ["09:00", "17:30"], "weekdays": [1, 2, 3, 4, 5] } }
```

"Every weekday at 09:00 and 17:30". Leave out `weekdays` for every day. Up to 96 times a day.

### Weekly

```json
{ "trigger": { "type": "weekly", "days": [1, 4], "times": ["10:00"] } }
```

"Every Monday and Thursday at 10:00".

### Monthly

```json
{ "trigger": { "type": "monthly", "on": { "day": 1 }, "times": ["09:00"] } }
{ "trigger": { "type": "monthly", "on": { "day": "last" }, "times": ["18:00"] } }
{ "trigger": { "type": "monthly", "on": { "nth": 1, "weekday": 1 }, "times": ["09:00"] } }
{ "trigger": { "type": "monthly", "on": { "nth": "last", "weekday": 5 }, "times": ["16:00"], "months": [3, 6, 9, 12] } }
```

A day past the end of a short month (the 31st in April) runs on that month's last day, leap years included. A
"fifth Friday" skips months that have none. `months` limits the months (1-12).

### Cron

```json
{ "trigger": { "type": "cron", "expression": "*/15 9-17 * * MON-FRI" } }
```

Five fields: minute, hour, day of month, month, day of week. Supported: `*`, `?`, lists `1,15`, ranges `1-5`, steps
`*/15`, `8-18/2`, `5/10`, month names `JAN`-`DEC`, day names `SUN`-`SAT` (0 and 7 are Sunday), a wrapping day
range `FRI-MON`, `L` and `L-3` (last and third-last day of the month), `5L` / `FRIL` (last Friday), `MON#2` (second
Monday), and `@yearly`, `@monthly`, `@weekly`, `@daily`, `@midnight`, `@hourly`. When both day fields are
restricted a date matches if either matches (Vixie cron). Seconds and `W` are not supported. An expression that can
never match (`0 0 30 2 *`) is refused. The engine is written for Moon-Pie (no dependency) because it must run
unchanged in the server, the browser and the desktop app; its tests cover the syntax above.

### Time zones and DST

- A wall-clock time that happens twice when the clocks go back runs **once**, at the first occurrence. Exception:
  a cron expression whose hour field is `*` runs in both occurrences (like Vixie cron).
- A wall-clock time that does not exist when the clocks go forward runs at the **shifted** time (02:30 becomes
  03:30), unless that instant is already a run, in which case it is not doubled.
- Every N minutes/hours is unaffected by DST.
- Time-zone rules come from the runtime's tz database (Node's ICU on the server, the browser or Electron in the
  apps). When governments change rules (for example Alberta's move to permanent UTC-6 in tzdata 2026e) times follow
  the database of the process that runs the schedule.

## The task

```json
{
  "prompt": "Summarise yesterday's error log and open an issue for anything new.",
  "project": { "mode": "existing", "project_id": "prj_..." },
  "model": "qwen",
  "permission_mode": "auto",
  "tools": ["read", "grep", "bash"],
  "max_turns": 40,
  "token_budget": 200000,
  "session": "new",
  "agent_mode": "single"
}
```

- `project`: an existing project (`mode: "existing"`), or a **fresh project every run** (`mode: "fresh"`, empty, from a
  `template` or cloned from a public `git` URL, with `network` and `name_prefix`). `keep` (default 10) is how many of
  the schedule's fresh projects are kept; older ones go to the trash.
- `permission_mode`: default `auto`. `ask` is allowed, but approvals wait in the session (the inbox) and a run that
  waits too long hits its timeout. `bypass` only if the credential's policy allows it (`agents.sessions.max_mode`,
  `key_max_mode`). The mode, model and tools are checked when the schedule is saved **and** again at every run, so a
  key that loses a permission stops its schedules from doing more than it may.
- `session`: `new` (a new session every run, titled "Name · Tue 1 Dec 2026, 09:00") or `continue` (keep talking in the
  same session, which needs an existing project; a run is refused while that session is busy).
- `agent_mode`: `single` (default), or `swarm` / `orchestrator` when the server's agents API offers them
  (`GET /api/schedules/info` → `modes`; see [SWARM.md](SWARM.md)). `agent_options` passes `max_sessions`,
  `swarm_mode` (`auto` | `always`), `worker_model` and `orchestrator_model` through.

A scheduled run runs **as the schedule's owner** (the key or user that created it) through the same machinery as a
session started by hand: model admission, permission caps, the sandbox, agent slots
(`agents.sessions.max_concurrent*`), the LLM queue and usage accounting. A `single` run is driven like a fleet task,
so its model calls queue at the schedule's `priority` class (default `batch`); swarm and orchestrator runs use the
session's own run path and the credential's queue class.

## Policies

| Field | Values | Default | Meaning |
| --- | --- | --- | --- |
| `overlap` | `skip`, `queue`, `parallel` | `skip` | A run falls due while the last is still queued or running: record it as skipped, queue it (at most one waiting), or run in parallel up to `max_parallel`. |
| `max_parallel` | 1-16 | 2 | With `parallel`. |
| `missed` | `skip`, `run_once`, `run_all` | `run_once` | Runs that fell due while the server (or the app) was not running: record one skipped entry, run the latest once, or run each (up to `missed_cap`, the most recent ones) one after another. |
| `missed_cap` | 1-100 | 5 | With `run_all`. |
| `retries` | 0-10 | 0 | Extra attempts after a failure or a timeout. |
| `retry_backoff_s` | 5-3600 | 60 | Wait before the first retry; doubles each time, at most an hour. |
| `timeout_s` | 30-604800 | 3600 | Wall-clock limit of one run, waiting for an agent slot included. The agent is stopped and the run is `timed_out`. |
| `priority` | `batch`, `standard` | `batch` | Queue class of the agent's model calls; `batch` never starves people using the server. |

A run that is late by less than `schedules.missed_grace_s` (120 s) still counts as on time. "Run now" always queues
a run, whatever the overlap policy (a schedule's runs still go one at a time, or up to `max_parallel`). A run that
stops at its turn limit counts as failed. Pausing a schedule cancels its queued runs; deleting it also stops a
running one. `failure_streak` counts final failures in a row (after retries) and resets on a success.

## Notifications

```json
{ "notify": { "on": "failure", "in_app": true, "email": true, "webhook": { "url": "https://hooks.example.com/moonpie", "secret": "a-long-random-secret" } } }
```

- `on`: `never`, `failure` (failed or timed out; the default), `success`, `always`.
- **In app**: the notification feed (`GET /api/schedules/notifications`, the bell on the Schedules page, the desktop
  app's list) and the event stream.
- **Email**: to the owner's verified recovery email (for a key: the user who created the key), when outgoing mail is
  set up (`settings.mail`). Never to other addresses.
- **Webhook**: `POST` of JSON to a public http(s) URL through the server's SSRF guard (private, loopback and
  link-local addresses are refused; no redirects). Headers: `X-MoonPie-Event: schedule.run.finished`,
  `X-MoonPie-Delivery: <run id>`, `X-MoonPie-Timestamp: <unix seconds>`, and with a secret
  `X-MoonPie-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<body>">`. The secret is write-only (sealed with the
  master key; answers say `has_secret`). Verify:

  ```js
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(`${req.headers['x-moonpie-timestamp']}.${rawBody}`).digest('hex');
  ```

Each message carries the run's status, error, the start of the final answer and a link to the run (absolute when
`settings.mail.base_url` is set). Each run records what happened per channel in `notifications`
(`sent`, `failed: <why>`, `skipped: <why>`).

## Limits and settings (`config.schedules`)

| Setting | Default | |
| --- | --- | --- |
| `enabled` | `true` | Off: routes answer 404 and nothing runs. |
| `max_per_owner` | 50 | Schedules per key or user (owners and admin keys are exempt). 0 = unlimited. Over it: 429 `quota_exceeded`. |
| `min_interval_s` | 60 | Shortest gap between two runs of one schedule. Shorter timings are refused (400, `param: "trigger"`). |
| `max_concurrent_runs` | 4 | Scheduled runs at once on the whole server, on top of the agents' own caps. |
| `missed_grace_s` | 120 | Lateness that still counts as on time. |
| `history_per_schedule` | 500 | Finished runs kept per schedule. |
| `notifications_per_owner` | 500 | In-app notifications kept per owner. |
| `max_preview` | 50 | Most times `POST /api/schedules/preview` returns. |
| `webhook_timeout_s` | 10 | |

## How the server runs schedules

- One timer: the runner sleeps until the earliest due time (at most an hour) and wakes early when a schedule is
  created, edited or resumed, or when a run ends. There is no polling.
- **One runner per data directory**: the runner takes `state/schedules/runner.lock` (`pid@host`, created
  exclusively). A second process on the same data directory stays on standby (`GET /api/schedules/info` →
  `runner: "standby"`) and takes over when the lock's process is gone.
- **Restarts**: next run times are stored. At start, runs left `running` by the previous process are recorded as
  `failed` ("interrupted: the server stopped during the run") and retried per policy; due schedules apply the
  missed-run policy. Shutdown does the same for runs in progress.
- Storage: tables `schedules`, `schedule_runs` and `schedule_notifications` in the server database, created by the
  module itself. Every change is in the audit log (`schedule.create`, `.update`, `.pause`, `.resume`, `.delete`,
  `.run`, `.run_cancel`, `.run_delete`).
- **Monitor**: the "Scheduled tasks" panel (upcoming in the next 24 h, running, failures of the last 24 h) comes from
  `snapshot.fleet.schedules`; the alert rule `schedule_failing` fires when a schedule failed at least 3 times in a row
  (threshold configurable like every rule).

## API

Scope `agents`. Owners and `admin` keys see every schedule; other credentials only their own (others' ids answer
404). Shapes: `packages/shared/src/schedules.ts`. Routes are listed in [API.md](API.md#schedules).

| Route | |
| --- | --- |
| `GET /api/schedules/info` | Limits, server time zone, available agent modes, the caller's highest permission mode, mail status, runner state. |
| `GET /api/schedules` | `{ schedules }` |
| `POST /api/schedules` | Create (201). |
| `GET` / `PATCH` / `DELETE /api/schedules/{id}` | `PATCH` takes any top-level field; `task`, `policies` and `notify` replace their whole object; a webhook `secret` left out is kept, `null` removes it. |
| `POST /api/schedules/preview` | `{ trigger, timezone?, window?, max_runs?, jitter_s?, count?, from?, seed? }` → `{ description, times: [{ at, fires_at, local, label }], issues, min_gap_s }`. |
| `POST /api/schedules/{id}/run` | Run now (202, the queued run). |
| `POST /api/schedules/{id}/pause`, `/resume` | |
| `GET /api/schedules/{id}/runs?limit=50&before=` | Newest first; `next_before` pages. |
| `GET` / `DELETE /api/schedules/{id}/runs/{runId}` | A run (with `links.session`, the transcript page) / delete a finished run. |
| `POST /api/schedules/{id}/runs/{runId}/cancel` | Cancel a queued or running run. |
| `GET /api/schedules/events` | SSE: `hello` first, then `schedule`, `schedule_deleted`, `run`, `notification` (data = `ScheduleStreamEvent`). The stream re-checks its credential every 15 s and ends once the key is deleted, disabled or expired or loses `agents`. |
| `GET /api/schedules/notifications?unread=1` | `{ notifications, unread }` |
| `POST /api/schedules/notifications/read` | `{ ids? }` (all when left out) → `{ marked, unread }` |

```bash
curl -s "$MOONPIE/api/schedules" -H "Authorization: Bearer $KEY" -H 'content-type: application/json' -d '{
  "name": "Nightly dependency check",
  "trigger": { "type": "daily", "times": ["02:00"] },
  "timezone": "Europe/Berlin",
  "task": { "prompt": "Check for outdated dependencies and write a summary to REPORT.md.", "project": { "mode": "existing", "project_id": "prj_..." } },
  "policies": { "retries": 1 },
  "notify": { "on": "always", "email": true }
}'
```

## Local schedules (desktop app)

The desktop app's **Schedules** screen has a place selector: "This computer" (and SSH environments) or a server.

- Server: the screen uses the API above; the schedule runs on the server whether or not the app is open.
- This computer / SSH: the schedule is stored in the app's data directory (`schedules.json`) and runs **inside the
  app, only while it is open**. While a local schedule is active, closing the window hides the app to the tray
  instead of quitting. At the next launch, runs missed while the app was closed are handled by the schedule's
  missed-run policy ("fell due while the app was closed"); runs cut short by quitting are recorded as interrupted and
  retried per policy.
- A local run is a normal desktop session (visible under Sessions) started with the prompt, using the chosen
  environment, models server, model, permission mode (approvals appear in the usual approval prompts), tool
  allow-list, max turns and token budget. In ask mode, an approval or question nobody answers within 1 hour is
  denied (or cancelled), like on the server, and the agent finishes without it instead of waiting for the run's
  timeout.
- Notifications: the in-app list and a native notification (click opens the schedule). Email and webhooks are for
  server schedules only. Local schedules support `agent_mode: "single"`.
- **Chat apps**: like server schedules, a local schedule's result is also sent to the chats linked to its server
  (`POST /api/channels/notify` with that server profile's key; needs the `agents` scope). Turn it off in Settings →
  Notifications → "Chat apps". The run records `chat: sent`, `skipped: no linked chat`, `skipped: turned off in
  Settings` or `failed: <why>`.

## Schedules drafted by agents

An agent can draft a schedule itself with the `schedule_task` tool (see
[AGENTS.md](AGENTS.md#notifications-and-schedules-from-agents)), for example after "check the build every morning at
8 and tell me if it is red". It **always needs your approval** (in `ask` and `auto` mode); the prompt shows the timing
in plain English, where it runs and when you will hear about it.

- In a server session it becomes a server schedule in the session's project, owned by the session's credential.
- In the desktop app a session on a folder or SSH host makes a **local** schedule there; a session on a server project
  makes a **server** schedule in that project.
- The task runs with the session's model and at most the session's permission mode (never `bypass`). Notifications
  default to `always`, so you hear about every run in the app and on your linked chats.
- Scheduled runs, fleet tasks and sub-agents cannot draft schedules, so a schedule never multiplies itself.
- Agents can also just message you with `notify_me`; a scheduled run may use it to tell you something specific.

See [DESKTOP.md](DESKTOP.md) for the app itself.

## Running a recipe on a schedule

A schedule's task can name a [recipe](RECIPES.md) instead of giving an agent a prompt:
`"task": { "prompt": "Bake the nightly poster", "project": { "mode": "fresh" }, "recipe": { "id": "rcp_…", "inputs": {
"input": "today's special" } } }`. No agent session and no project are used (`prompt` is only a note); the run is
started as the schedule's owner in the schedule's queue class (`batch` by default), "pick one" steps take the first
result, and the run's steps and job ids are the schedule run's final text. "Schedule" on a recipe's page makes one.
