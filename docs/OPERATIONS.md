# Operations

Day-to-day running of a Moon-Pie server: start and stop, logs, health, backup, upgrades, models, the GPU pool,
the monitor, alerts, and what to do when something fails.

Conventions used here:

```sh
export MOONPIE_HOME=~/moonpie-data            # the data directory (this is the default)
export MOONPIE_URL=http://127.0.0.1:7700      # a `full` listener
export ADMIN_KEY=mp_...                       # a key with the admin scope, or use the web UI as owner
```

Status: the `moonpie-server` commands shown with output (`doctor`, `backup`, `restore`, `migrate`, `--help`)
were run on a throwaway data directory for this revision, without starting a server. The HTTP examples are from
an earlier run against a test server unless a section says it was traced from the code. The
`moonpie-setup` commands (`doctor`, `upgrade`, `add-model`, `render-units`, `uninstall`) were run against a throwaway
install; see [INSTALL.md](INSTALL.md#what-was-and-was-not-tested). No systemd unit was installed or started on the
machine this was written on, so the `systemctl` lines are as the unit templates in
[deploy/systemd](../deploy/systemd/README.md) define them, not as observed.

## Start, stop, restart

### As a service

The main unit is `moonpie-server.service`: a systemd **user** unit of the service account (with linger, so it
runs without a login), or a system unit with a dedicated `moonpie` user. Templates: `deploy/systemd/`.

```sh
systemctl --user status  moonpie-server
systemctl --user restart moonpie-server
systemctl --user stop    moonpie-server
systemctl --user start   moonpie-server
```

For a system unit drop `--user` and use `sudo`.

The optional root helper for wall power and CPU energy is `moonpie-sensors.service` (`sudo systemctl status
moonpie-sensors`); see `sensors/README.md`. The server works without it.

### By hand

```sh
apps/server/bin/moonpie-server --home $MOONPIE_HOME start              # log to stdout
apps/server/bin/moonpie-server --home $MOONPIE_HOME start --log file   # log to $MOONPIE_HOME/logs/server.log
```

Stop with Ctrl-C or `SIGTERM`. The server then drains requests, stops its children (`llama-server` replicas,
model workers, `cloudflared`) and closes the database. In the test run a `SIGTERM` to an idle server completed in
under three seconds; with models loaded, allow for each worker's shutdown grace.

Do not `kill -9` the server unless it hangs: its children would be left running. If that happens, the next start
finds them by pid and start time (`state/`) and kills them before starting new ones.

### Restart from the web UI

Off by default. With `settings.server.allow_ui_restart` on (Settings → Services, "The whole server"), a signed-in
owner can restart the server from the web UI: **Restart server…** there, or **Restart now…** on the "The server needs
a restart" and "A restore is waiting for a restart" notices. The dialog lists what a restart interrupts (running and
waiting jobs, language-model requests, loaded models and workers, agent sessions mid-run), asks for the password
(and an authenticator code with two-factor on), and then shows "Restarting…" until `/health` answers again and the
page reloads. API keys cannot do it; it is audited as `system.restart` (`system.restart_refused` when the server
could not).

The server does not restart itself: it drains requests, stops its children like on `SIGTERM`, and exits with code
75. It offers this only when something will start it again, which it checks without changing anything:

- a systemd unit whose `Restart=` is `on-failure` or `always` (the shipped units have `Restart=on-failure`),
  read with `systemctl [--user] show <unit>`; or
- any other supervisor, when the server runs with `MOONPIE_RESTART_ON_EXIT=1` in its environment.

Started by hand, or under a unit with `Restart=no`, the dialog shows the commands above instead. Each restart counts
towards the units' start limit (5 starts in 300 s): after that systemd leaves the server stopped until it is
started on the machine.

### What a restart does to work in progress

| Work | After a restart |
|---|---|
| LLM requests in flight | Cut off; the client sees a closed connection and should retry |
| Batches (`/v1/batches`) | Unfinished batches resume |
| Generator jobs, queued | Queued again |
| Generator job that was running | Run again from the start once (same seed), then `failed` with `interrupted` if it has used its attempts |
| Agent session mid-run | `interrupted`; continues from its transcript on the next message |
| Fleet tasks | Queued ones are queued again; running ones become `interrupted` and are not re-run by themselves (`POST /api/fleets/{id}/retry`) |
| Sign-in lockouts and rate-limit counters | Cleared (they are in memory) |
| Drained GPUs, pinned models | Kept (`pool.drained`, `pool.pinned`) |

### Other commands

`moonpie-server help` lists every command; `moonpie-server <command> --help` shows one. Every command takes
`--home <dir>` (default `$MOONPIE_HOME`, then `~/moonpie-data`).

| Command | What it does |
|---|---|
| `start [--log stdout\|file]` | Run the server |
| `migrate` | Create or upgrade the database, print the schema version, exit |
| `create-owner --username U [--password-stdin] [--[no-]must-change-password]` | Create the owner and finish setup; password from stdin, `$MOONPIE_OWNER_PASSWORD`, or a prompt. A password from stdin or the environment must be replaced at first sign-in (default; a typed one need not) |
| `revoke-access [--sessions [--username U]] [--keys]` | [Break-glass](#break-glass): end web sessions and/or disable every API key |
| `reset-password --username U [--password-stdin] [--keep-totp]` | [Locked out?](#locked-out): a new password to be changed at the next sign-in; two-factor off; sessions ended |
| `mail-password [--password-stdin] [--remove]`, `mail-test --to A` | Store the SMTP password (sealed in `secrets/smtp-password`); send a test email. See [Outgoing mail](#outgoing-mail) |
| `create-key --name N --scopes a,b [...]` | Create an API key; the key goes to stdout once, its description to stderr. Limits: `--priority`, `--models`, `--rpm`, `--tpm`, `--max-concurrent`, `--monthly-token-quota`, `--daily-job-quota`, `--ip-allow`, `--expires-in-days`, `--note` |
| `backup --out F [...]`, `restore --file F [...]` | [Backup and restore](#backup-and-restore) |
| `doctor [--json] [--workers]` | [Inspect the installation](#doctor) (`--workers`: also run each model worker's self-check) |
| `import-legacy-keys`, `import-legacy-usage`, `import-legacy-outputs`, `import-legacy-lifetime` | [Importing from the old stack](#importing-from-the-old-stack) |

Exit code: 0 on success, 1 on any error (the message goes to stderr); `doctor` also uses 2. An unknown command
or option exits 1 with a pointer to `--help`.

Every command except `doctor` and `help` opens the data directory the way the server does: it creates missing
directories, applies pending database migrations, and applies a [staged restore](#restore). `create-owner`,
`create-key`, `reset-password` and the importers write to the database directly, not through the server.

### Doctor

`moonpie-server doctor` is read-only: it creates no directory, database, key or config file, applies no
migration and no staged restore, and binds no port (it tests a listener port by connecting to it). It is safe
beside a running server and on a data directory that does not exist yet.

What it checks:

| Check | `FAIL` when | `WARN` when |
|---|---|---|
| Node.js | Older than 22.5 | |
| Data directory | Not readable and writable | It does not exist yet |
| `config.json` | Not valid (the issues are listed) | Missing (defaults apply) |
| Staged restore | | A `*.restore` file is waiting for the next start |
| `secrets/`, `secrets/master.key` | Mode is not 700 / 600; the key is not 32 bytes; the key is missing although a database exists | Missing on a new directory |
| Database | Cannot be read; schema newer than this server | Missing; schema older (the migration runs at the next start) |
| Owner account, first-run setup | | No owner; setup not complete |
| Each listener | | The port is in use (fine if the server is running); the host is `0.0.0.0` or `::` |
| Web UI | `web.dir` has no `index.html` | `web.dir` is not set |
| LLM models | A managed model's `llama-server` binary, GGUF, mmproj or draft model is missing | None configured; an external model does not answer `/health` |
| Tunnel (when enabled) | `cloudflared` binary or `secrets/tunnel-token` missing | The metrics port is in use |
| Model workers | An enabled worker in `pool.models` lacks its Python environment, its script or a required weight file; with `--workers`, its self-check fails | With `--workers`, an installed optional extra fails its self-check |

Model workers: by default the doctor only looks at the disk for each enabled worker (and lists the optional
extras, CosyVoice, IndexTTS-2, Stable Audio 3, LeVo and Seed-VC, with what each still needs). `doctor --workers`
also runs every enabled worker's self-check, the same check as **Models → Health** ([Model install
health](#model-install-health)): CPU only, two at a time, at most 4 minutes each.

Exit code: **0** nothing is wrong (warnings allowed), **1** at least one `FAIL`, **2** the data directory is not
initialised yet (no database to inspect, nothing failed). `--json` prints `{home, findings: [{level, what,
detail}], initialised, exitCode}`.

Output on a new data directory after `migrate` (the path is shortened):

```
 ok   Node.js 22.5 or newer: v22.23.4
 ok   data directory: /tmp/.../home1
 ok   config.json is valid
 ok   secrets/ is private: mode 700
 ok   secrets/master.key is private: mode 600
 ok   database: schema version 5
WARN  owner account: none yet: run create-owner or open the setup page
WARN  first-run setup: not complete: /api/setup/* is open to whoever holds the setup token (secrets/setup-token)
 ok   listener main 127.0.0.1:7705 (full): free
WARN  web UI: web.dir is not set; the API works, no UI is served
WARN  LLM models: none configured

no problems found (4 warning(s))
```

On a directory that does not exist it prints `not initialised yet: no database to inspect (exit code 2)` and
exits 2.

## Logs

| What | Where |
|---|---|
| The server, as a user unit | `$MOONPIE_HOME/logs/server.log` (the installed unit starts it with `--log file`); the journal (`journalctl --user -u moonpie-server -f`) has start, stop and crash messages |
| The server, started with `--log file` | `$MOONPIE_HOME/logs/server.log` (JSON lines) |
| Each child (one per `llama-server` replica, worker, `cloudflared`) | `$MOONPIE_HOME/logs/<id>.log`, rotated at 20 MB, 5 files kept |
| Requests | `GET /api/monitor/requests` (the web UI's request log). No prompts unless `settings.logging.store_bodies` is on |
| Admin actions and auth failures | `GET /api/audit` (Settings → Audit log: search, date range, CSV of every match via `GET /api/audit/export`) |
| GPU switches | `GET /api/pool/switches` |
| Agent sessions | `<project>/.moonpie/sessions/<session>.jsonl` (transcript) and `<session>.events.jsonl` |

`GET /api/services` lists every child with its state, restarts and `log_file`. Change the log level without a
restart: `PATCH /api/settings` with `{"settings": {"logging": {"level": "debug"}}}`.

Secrets are redacted from the server log and scrubbed from child logs.

### Reading logs in the web UI

The owner has a **Logs** page (left menu, under Manage; also a **Log** button next to each service in Settings →
Services, and **Server logs** on the desktop app's Server screen). It shows every file in `$MOONPIE_HOME/logs`:

- **Pick a file** on the left. An icon shows what wrote it (server, worker, language model, tunnel); a green dot means
  its service runs now, a red dot that it failed.
- **Follow** (on by default) adds new lines every two seconds and keeps the view at the bottom. Scroll up to read
  in peace; **End** jumps back down. A rotated file starts over by itself.
- **Level**: All, Info and up, Warnings and up, or Errors only. Errors are red, warnings amber. A Python traceback
  takes the level of the line it belongs to, so "Errors" shows the whole traceback.
- **Search** finds lines in the last 16 MB of the file, or in the older rotated files too ("Older files too").
- **Copy** and **Save** take the lines on screen.
- **All errors since…** (top right) lists every error line, with its traceback, of every log and its rotated copies
  since a time (the last hour, 6 or 24 hours, 7 days, or a time you pick), oldest first, each with its log and time.
  **Save** writes them to a text file. Lines without a time of their own take the time of the line before them.

Limits, so a huge log cannot hurt the server: a read takes at most 2 MB and 5000 lines, a search at most 64 MB over
all files and 1000 matches, a line is cut at 2000 characters. Only file names made of letters, digits, `.`, `_` and
`-` are opened, never a link or anything outside `logs/`. Before any line leaves the server, anything that looks like
a key, token, password, cookie or credentials in a URL becomes `[redacted]` (and a search matches the redacted text,
so it cannot be used to guess a secret). The same routes are in [API.md](API.md) (`/api/logs`, `admin` only, on the
full listener only).

### Worker log lines on a failed job

When an image, 3D, sound, music, video, voice or avatar job fails, the server waits a moment and keeps up to 40 lines
of that worker's log with the job: the line that names the job, the traceback after it and what came just before.
Without a line naming the job, the last error is used. The owner sees them in the job's details in the Studio
("Worker log", with a link to the whole log searched for the job); other people never do. Jobs that failed before
this existed get the lines read on demand from the current log (marked "read now", since the log went on). Incognito
jobs are skipped.

## Health checks

| Check | Command | Healthy answer |
|---|---|---|
| The server answers | `curl -s $MOONPIE_URL/health` | `{"status":"ok","service":"moonpie","model":"...","loaded":true,...}` |
| Version and uptime | `curl -s $MOONPIE_URL/api/system -H "Authorization: Bearer $ADMIN_KEY"` | `version`, `uptime_s`, `listeners` |
| LLM replicas and queues | `curl -s $MOONPIE_URL/api/llm -H ...` | every replica `"state":"ready","healthy":true` |
| Children | `curl -s $MOONPIE_URL/api/services -H ...` | no child in state `failed` |
| GPU pool | `curl -s $MOONPIE_URL/api/pool -H ...` | no unhealthy model; `problems` empty |
| Alerts | `curl -s $MOONPIE_URL/api/monitor/alerts -H ...` | `"firing": []` |
| Tunnel | `curl -s $MOONPIE_URL/api/tunnel -H ...` | `connections` above 0 when enabled |
| End to end | A one-token chat completion with a real key | 200 |
| Installation | `moonpie-server doctor`, `moonpie-setup doctor` | `no problems found` |

`/health` needs no key and is the right target for an uptime probe. On a `studio:*` listener `/health` has the
shape of the old service.

For Prometheus, scrape `GET /metrics` with a key that has `monitor:read`.

## Backup and restore

### What a backup holds

`moonpie-server backup --out F` and `POST /api/system/backup` (scope `admin`) write the same gzip tar. Both are
safe while the server runs.

| Entry | Content | Included |
|---|---|---|
| `manifest.json` | App, version, database schema version, time, and which optional parts are inside | Always |
| `db/moonpie.sqlite` | A consistent copy of the main database (`VACUUM INTO`): users, password hashes, API key hashes, usage, request log, jobs table, batches, audit log, switches, agent projects and sessions (the rows) | Always |
| `config.json` | The settings | Always |
| `secrets/master.key` | The key that seals TOTP secrets and MCP credentials in the database | `--include-secrets` / `?include_secrets=1` |
| `db/metrics.sqlite` | The monitor's samples and rollups (the charts). Copied through a second read-only connection | `--include-metrics` / `?include_metrics=1` |
| `projects/`, `agents/`, `skills/` | Agent workspaces with their transcripts, per-owner memory and saved rules, global skills. Regular files and directories only; links are left out. Can be many gigabytes | `--include-projects` / `?include_projects=1` |
| `outputs/avatar/voices/` | The voice library: cloned voices (reference recordings) and Kokoro blends, with their settings. Usually a few megabytes | `--include-voices` / `?include_voices=1` |
| `outputs/<kind>/<job>/` of starred results | The files of every studio result someone starred (images, songs, sounds, videos, 3D). Only starred ones; the manifest says how many | `--include-favourites` / `?include_favourites=1` |

**Never** in a backup: model weights (`models/`), generated files other than the voice library and starred
results (the rest of `outputs/`, and never `outputs/incognito/`), logs, `state/`, and every secret
other than the master key (the tunnel token, upstream tokens, `secrets/hf-token`, the setup token). Copy what
you need of those with your normal file backup:

```sh
rsync -a --exclude models --exclude logs --exclude state --exclude db $MOONPIE_HOME/ backup-host:/backups/moonpie-data/
```

(`db/` is left out of the file copy because copying a live SQLite file can give a torn copy. The backup command
is the safe way to copy the databases.)

Project files are read while the archive is written. A file an agent is writing at that moment may be captured
half-written: stop running agents first for an exact copy.

Without the master key, a restore on another machine cannot read sealed values: users must set up TOTP again and
project MCP secrets must be entered again. Passwords and API keys keep working. An archive made with
`--include-secrets` must be guarded like the key itself.

### Take a backup

```sh
moonpie-server backup --out /backups/moonpie-$(date +%F).tar.gz
moonpie-server backup --out /backups/full.tar.gz --include-secrets --include-metrics --include-projects
```

`--out` is required and must not exist. The file is written with mode 600. Output of a run on a new data
directory, and the archive's content:

```
wrote /tmp/.../b1.tar.gz (4138 bytes; master key not included, metrics not included, projects not included)

$ tar tzf b1.tar.gz
manifest.json
db/moonpie.sqlite
config.json
```

Over HTTP:

```sh
curl -s -X POST "$MOONPIE_URL/api/system/backup?include_metrics=1" -H "Authorization: Bearer $ADMIN_KEY" -OJ
# -> moonpie-backup-<date>-<time>.tar.gz
```

For a schedule, let the server do it ([Scheduled backups](#scheduled-backups)), or put one of these in a cron job
or a systemd timer and move the file off the machine.

Before choosing the large parts, `GET /api/system/backup/estimate` (scope `admin`) says what each one weighs on
disk: database, config, monitor history, projects, the voice library (with the number of voices) and the starred
results (with their number). Settings → Backup shows the same figures beside each switch. Generated media is
already compressed, so the archive comes out about as large as the figures add up to.

### Scheduled backups

The server can write backups by itself and keep a number of them. The settings are in the `backups` section of
`config.json` (Settings → Backup, "Backup schedule"):

| Setting | Meaning | Default |
|---|---|---|
| `schedule` | `off`, `daily` or `weekly` | `off` |
| `hour` | Hour of the day, server local time (0 to 23) | `3` |
| `weekday` | Day of a weekly backup: 0 = Sunday ... 6 = Saturday | `0` |
| `keep` | Scheduled backups to keep; older scheduled ones are deleted after each new one | `7` |
| `dir` | Folder to write to (absolute path); `null` = `backups/` in the data directory | `null` |
| `include_secrets`, `include_metrics`, `include_projects`, `include_voices`, `include_favourites` | What goes in, as for a download | all `false` |
| `encrypt_to` | age public keys (`age1…`) every archive is encrypted to; see [Encrypted backups](#encrypted-backups) | `[]` |

How it behaves:

- The server checks once a minute. Turning the schedule on (or changing its hour or day) never starts a backup
  straight away: the first one comes at the next chosen hour. A backup missed while the server was down is made
  shortly after it starts again.
- Files are named `moonpie-backup-<UTC time>-scheduled.tar.gz`, written as `*.partial` first and renamed when
  complete, with mode 600 in a folder with mode 700. A backup is not started with less than 512 MB free on that disk.
  A `*.partial` file left by a backup cut short (a crash, or a stop) is deleted when the server next starts.
- Only scheduled backups are pruned to `keep`. Backups made with "Back up to the server now"
  (`POST /api/system/backups`) are never deleted automatically.
- The folder may not be inside `projects/`, `agents/`, `skills/`, `outputs/`, `db/` or `secrets/` (a backup would
  copy itself); a settings save that tries is refused. A folder on another disk is better: a backup on the same disk does not survive that disk.
- The master key goes in only with `include_secrets`, exactly as in a download; nothing else of `secrets/` ever
  does. Each run is audited (`system.backup_scheduled`, actor `system`); a failure is also logged and shown on the
  page with its reason. The last run is remembered in `state/backups.json`.

Settings → Backup lists the backups in the folder with their size, date and what is inside, and has buttons to
download, delete, or restore from one without uploading it. The same over HTTP (scope `admin`):

| Call | Does |
|---|---|
| `GET /api/system/backups` | The folder, the backups (newest first), free space, the next scheduled run and the last result |
| `POST /api/system/backups` | Write one now. Body: any of `include_secrets`, `include_metrics`, `include_projects`, `include_voices`, `include_favourites` (missing = the schedule's choice). One at a time (409 while one runs) |
| `GET /api/system/backups/<name>` | Download it |
| `DELETE /api/system/backups/<name>` | Delete it |
| `POST /api/system/backups/<name>/restore` | Stage a restore from it; same query options and answer as `POST /api/system/restore`, no size limit |

Only file names of the form `moonpie-backup-<time>[-scheduled].tar.gz[.age]` are listed, downloaded or deleted.

To restore one on the machine instead: `moonpie-server restore --file <dir>/<name>`, then restart (see below).

### Encrypted backups

With `backups.encrypt_to` set, every archive (scheduled, "Back up to the server now", downloads, and
`moonpie-server backup` unless `--plain`) is encrypted in the standard [age](https://age-encryption.org) format to
each public key listed, and its name ends in `.tar.gz.age`. The server only ever holds the public keys: it cannot
open the archives it wrote, so a copied backup folder, a synced drive or a lost download reveals nothing, even with
`include_secrets` on. Empty (the default): archives are written unencrypted, as before.

1. On **another computer** (not the server), install age and make a key pair: `age-keygen -o moonpie-backup.key`. It
   prints the public key (`age1…`). Make a second one for a spare copy kept offline (paper, a USB stick in a drawer).
2. Put the public keys in Settings → Backup, "Encrypt to", or in `config.json`:
   `"backups": { "encrypt_to": ["age1…", "age1…"] }`. A mistyped key is refused when the settings are saved.
3. Keep the `.key` files off the server and never put them in the data directory. Lose every one and the encrypted
   backups can never be opened.
4. Test once: download a backup and open it, `age -d -i moonpie-backup.key -o test.tar.gz moonpie-backup-….tar.gz.age`.

To restore, decrypt on your computer (as in step 4, or with `moonpie-server backup-decrypt --identity <key file>
--in <file.age> --out <file.tar.gz>`) and restore the `.tar.gz` from Settings → Backup. On the machine,
`moonpie-server restore --file <file.age> --identity <key file>` reads it directly (the key file is read, not
copied); remove the key file from the machine afterwards. The web page and `POST /api/system/restore` refuse an
encrypted archive with 400, and so does "Restore" on an encrypted stored backup. The list still shows what each
archive holds from a small `<name>.manifest.json` written beside it (no secrets: version, date and which parts are in).

### Restore

A restore is **staged**, then applied when the data directory is next opened, because a live database cannot be
swapped.

```sh
moonpie-server restore --file /backups/full.tar.gz                     # database (and master key, if inside)
moonpie-server restore --file /backups/full.tar.gz --config replace --projects --metrics
systemctl --user restart moonpie-server
```

| Option (CLI / HTTP query) | Effect | Default |
|---|---|---|
| (always) | The main database, and the master key when the archive has one | |
| `--config keep\|replace` / `config=keep\|replace` | `keep` leaves `config.json` alone. `replace` stages the archive's config. If `config.json` is changed again before the restart, the live file wins and the archive's copy is set aside as `config.json.restore-skipped-<time>` | `keep` |
| `--projects` / `projects=1` | Replace `projects/`, `agents/` and `skills/` with the archive's (each tree only if the archive has entries for it) | off |
| `--metrics` / `metrics=1` | Replace `db/metrics.sqlite` | off |
| `--voices` / `voices=1` | Add the archive's voice library files that are missing here. A voice that exists is never overwritten | off |
| `--favourites` / `favourites=1` | Add the archive's starred-result files that are missing here. Existing files are kept | off |

Output of the first command above on a test directory:

```
staged: db/moonpie.sqlite, secrets/master.key
left out: config.json (config=replace)
It takes effect at the next start of the server (the replaced files are kept as *.before-restore-<time>).
```

Over HTTP the body is the archive, up to 512 MB (use the CLI for larger ones):

```sh
curl -s -X POST "$MOONPIE_URL/api/system/restore?config=replace" -H "Authorization: Bearer $ADMIN_KEY" \
  -H 'Content-Type: application/gzip' --data-binary @moonpie-backup.tar.gz
# {"restored":[...],"skipped":[...],"restart_required":true}
```

`GET /api/system/restore` shows a waiting restore (`pending`) and what the last one did (`last_applied`).
`DELETE /api/system/restore` cancels a waiting one. The HTTP calls were not run for this revision.

What happens:

1. The archive is checked: the manifest must come first and say `moonpie`, the database must be a SQLite file,
   the schema must not be newer than the server's, the archive must fit on the disk (512 MB are kept free), and
   with `config=replace` the config must be valid. A refused archive leaves nothing staged. Entries are extracted
   only below `projects/`, `agents/` and `skills/`, `outputs/avatar/voices/` (flat) and
   `outputs/<library folder>/<job id>/`; `..`, absolute paths, `outputs/incognito/` and links are ignored, and
   media files never get execute bits.
2. The files are written beside the live ones: `db/moonpie.sqlite.restore`, `db/metrics.sqlite.restore`,
   `secrets/master.key.restore`, `config.json.restore`, `projects.restore/`, `outputs.restore/` and so on, plus
   `db/restore-pending.json`. A new restore replaces an earlier staged one. `doctor` warns about staged files.
3. When the data directory is next opened they are swapped in (`outputs.restore/` is merged instead: only
   files that are missing are added). The files they replace are kept beside them as
   `<name>.before-restore-<time>`. What was applied and what was skipped is written to
   `db/restore-applied.json`.

Step 3 runs at the next server start **and in any `moonpie-server` command other than `doctor` and `help`**
(seen in the test run: a second `restore` applied the first one). Between staging a restore and restarting a
running server, do not run `backup`, `create-key`, `migrate` or an importer: the command would swap the database
file under the running server. Stage, then restart.

A restore replaces the **whole** database: keys created, jobs run and usage recorded after the backup are gone.
To undo a restore, stop the server and rename the `before-restore` files back. `before-restore` copies are not
removed automatically; delete them when you no longer need them.

To restore onto an empty machine: install Moon-Pie, run `moonpie-server restore --file ... --config replace`
(add `--projects` and `--metrics` if the archive has them), then start the server. The owner and keys are the
ones from the backup. Check the paths in the restored `config.json` if the machine differs.

## The metrics database

The monitor's history (raw samples, 1-minute and 1-hour rollups) is in its own file, `db/metrics.sqlite`, not in
the main database.

- **Own schema version** (`PRAGMA user_version`, currently 1), separate from the main database's (currently 5).
  `moonpie-server migrate` and `doctor` report the main database's version only.
- **Own writer.** Samples are written by a worker thread on its own connection, so a slow disk delays the next
  metric batch and nothing else. If the thread cannot be started or fails, samples are written on the main
  thread and a warning is logged. If the writer falls about half a minute behind, new batches are dropped rather
  than queued.
- **Expendable.** It holds charts only. Usage, cost and lifetime totals are in the main database. It is not in a
  backup unless you ask (`--include-metrics`). With the server stopped you may delete `db/metrics.sqlite` (and
  its `-wal` and `-shm` files); the next start creates an empty one. A file that cannot be opened is set aside as
  `metrics.sqlite.corrupt-<time>` and a new one is started; a file with a newer schema stops the start instead.
- **Retention**: `monitor.retention.raw_hours` (24), `rollup_1m_days` (30), `rollup_1h_days` (365).

**Carry-over from older versions.** Before the split, the same three tables (`metric_samples`,
`metric_rollup_1m`, `metric_rollup_1h`) lived in the main database. After an upgrade the server moves their rows
to `db/metrics.sqlite` in the background, in small batches: hour rollups first, then minute rollups, then raw
samples. Rows already in the new file win, so a crash in the middle repeats a batch harmlessly. Main-database
migration 5 drops those tables when they are empty; a table that still had rows is dropped by the carry-over
the moment it has moved the last one (checked again at each start). After that the main database has no
`metric_*` tables. The main database file does not shrink by itself after the rows have left; the space is
reused. Restoring an older backup brings the old tables back, and they are carried over again.

## Importing from the old stack

Four commands bring data of the stack Moon-Pie replaces into a data directory. They are meant for the cutover
([MIGRATION-FROM-STRATA.md](MIGRATION-FROM-STRATA.md)) and can all be repeated. None of them was run for this
page; the table is from the code (`apps/server/src/cli.ts` and the modules it names).

| Command | Writes | Run twice |
|---|---|---|
| `import-legacy-keys --file F` (`-` = stdin) | API keys, stored by hash, marked legacy. Input: a JSON array of `{plaintext, scopes, name}`. Plaintext keys are never stored or printed | A key whose hash is already present is skipped |
| `import-legacy-usage --strata-usage F --generator-usage F` | Rows in `usage_events` with their original times, so the monitor's usage tables keep their history | Each row carries a reference to its source line; lines already imported are counted as `duplicates` and skipped |
| `import-legacy-outputs --dry-run \| --apply` | Jobs for the old image, 3D, sound and video libraries and the avatar's looks, voices and presets | Ids are derived from the old ids; what is already registered is skipped |
| `import-legacy-lifetime --ledger F` | The baseline of `GET /api/monitor/lifetime` (tokens, requests, energy, generator totals) | **Replaces** the earlier baseline, so nothing is counted twice |

The first three only add. `import-legacy-lifetime` overwrites one stored value. None deletes anything, and none
changes the old stack's files.

**`import-legacy-usage`**

- At least one of the two files is required. `--dry-run` counts and writes nothing; `--json` prints the counts.
- `--key-map` accepts three forms: the word `auto`; a JSON object `{"<old key id>": "<Moon-Pie key id or
  name>"}`; or the path of a file that holds such an object. `auto` matches the names `import-legacy-keys` gave
  the keys: the old id `primary` to `legacy-strata-primary`, any other id to the one legacy key whose name ends
  in `-<first six letters and digits of the old id>` (no match, or more than one, is no match).
- Rows of unmapped keys, and every generator row (the old generator log has no key), go to the bucket `legacy`.
  A later run with a map moves bucket rows of that source to their keys (`remapped` in the result).
- `--llm-model <id>` is recorded as the model of the LLM rows; the old log has none.
- Rows older than `settings.logging.retention_days` are skipped (`too_old`).
- Imported rows never count against a key's quota or rate limit, and are left out of the lifetime totals (the
  baseline holds those).

**`import-legacy-outputs`**

- Exactly one of `--dry-run` (count only) and `--apply` is required.
- `--root <dir>` is the old outputs directory (it holds `images`, `3d`, `sound`, `video`). The built-in default
  is the path of the machine this was written for; pass your own. `--avatar-data <dir>` defaults to
  `<root>/../avatar/data`; `none` skips the avatar. `--kinds images,3d,sound,video,avatar` narrows the run.
- Ownership: the owner account by default, `--owner <username>` for another user, or `--key-id <id>` for an API
  key (its Studio pages then list the items). `--apply` without any owner account fails.
- Old files are never moved, changed or deleted. Each is hard-linked into the job's directory under `outputs/`;
  across file systems it is referenced by a symbolic link instead (`--link auto`, the default; `hard` or
  `symlink` force one). Symlinked files stay where they were, so do not delete the old directory then.
- Timestamps, names, favourites, prompts and seeds are kept. No usage events are written (the usage log is
  imported separately).

**`import-legacy-lifetime`**

- `--ledger <file>` (required) is the old `lifetime.json`. Generator totals come from `--power <file>`
  (`power.json`), or, without it, are summed from `--generator-usage <file>`. `--json` prints what was stored.
- Run it once the old services have stopped, so the totals are final.

## Upgrades

### From the web UI (built-in updates from GitHub)

Off by default. Turn on **Settings → About → Updates → Update settings → Enabled** (`settings.updates.enabled`)
on a server that runs from a git clone (the quick start makes one). It follows the official repository,
`https://github.com/kingrebelf/MoonPie.git`, branch `main`. To follow a fork instead, put its address in
`settings.updates.repo_url` (https://, ssh:// or `git@host:owner/repo.git`; no passwords or tokens in the address)
and its branch in `settings.updates.branch`. The fork must share Moon-Pie's history: updates only move forward.

- **Check now** (or every `check_every_hours`, 24 by default) fetches the branch into a private ref
  (`refs/moonpie-update/latest`) and shows how many commits behind the server is, with their titles. A check
  changes no file the server runs.
- **Update now…** (signed-in owner, password asked; audited as `system.update`) checks again, then:
  1. writes a stored backup (database and config) to the backups folder;
  2. `git merge --ff-only` to the new commit (refused if the checkout has local changes or commits the branch lacks);
  3. `npm install` and `npm run build`;
  4. restarts on the new code when **Restart from the web UI** (`settings.server.allow_ui_restart`) is on and a
     supervisor starts the server again; otherwise the new code runs after the next restart. The database migrates
     at start.

  If `npm install` or the build fails, the checkout goes back to the old commit (`git reset --keep`) and is built
  again, so the server keeps running the old version. Each update's output is in `<MOONPIE_HOME>/logs/update-<time>.log`
  and the last run in `state/update-last.json`. Python worker environments are not rebuilt (see below).

Leave it off on servers deployed another way (release folders, packages, containers): there the CLI or your own
deploy steps update the code.

### With the installer

```sh
moonpie-setup upgrade --dry-run    # show what it would do
moonpie-setup upgrade              # backup, git pull --ff-only, npm install, build, migrate
moonpie-setup upgrade --restart    # the same, then ask before restarting the service
```

The backup goes to `<MOONPIE_HOME>/backups/upgrade-<time>/`: `config.json`, `install/` and a consistent copy of the
database (`VACUUM INTO`, safe while the server runs). Secrets are not copied. The upgrade stops before pulling if
the checkout has local changes. Without `--restart` the new code is built but the old server keeps running until
you restart it.

### By hand

Run the [release gate](#the-release-gate) on the new code first if you can.

```sh
apps/server/bin/moonpie-server --home $MOONPIE_HOME backup --out before-upgrade.tar.gz      # 1. backup
systemctl --user stop moonpie-server                                                         # 2. stop
git -C /path/to/Moon-pie pull                                                                # 3. new code
cd /path/to/Moon-pie && npm install && npm run build                                         # 4. build (shared, harness, server, web)
apps/server/bin/moonpie-server --home $MOONPIE_HOME migrate                                  # 5. database
apps/server/bin/moonpie-server --home $MOONPIE_HOME doctor                                   # 6. check
systemctl --user start moonpie-server                                                        # 7. start
curl -s $MOONPIE_URL/api/system -H "Authorization: Bearer $ADMIN_KEY"                        # 8. version
```

Database migrations only go forward. To go back to an older version, restore the backup from step 1 with the old
code checked out. `GET /api/system/update-check` does not contact anything; with `settings.updates` off (the
default) the server never calls out for updates.

Python workers have their own environments (`workers/<id>/requirements*.txt`); an upgrade that changes those is
called out in the release notes. `moonpie-setup upgrade` does not rebuild worker environments: rebuild the one
that changed by hand (`moonpie-setup doctor` prints the build commands of an environment that is missing).

## Adding a model

[MODELS.md](MODELS.md) lists the models the installer knows; `moonpie-setup add-model` downloads one and writes
the config for you. By hand:

### An LLM

An LLM is a config entry plus a GGUF file. No code change, no restart.

1. Put the file under `$MOONPIE_HOME/models/llm/`, by hand or with a [model download](#model-downloads).
2. Add the entry:

```sh
curl -s -X PUT $MOONPIE_URL/api/models/my-model -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' -d '{
  "id": "my-model", "type": "llama-server",
  "gguf": "/home/me/moonpie-data/models/llm/my-model-Q4_K_M.gguf",
  "ctx_per_slot": 16384, "parallel": 2,
  "home": [0], "vram_mb": 12000,
  "min_replicas": 0, "max_replicas": 1, "idle_ttl_s": 900
}'
curl -s -X POST $MOONPIE_URL/api/models/my-model/verify -H "Authorization: Bearer $ADMIN_KEY"    # do the files exist?
```

3. Call it: `"model": "my-model"` in a chat request. With `min_replicas: 0` it loads on the first request.

Notes: `vram_mb` is what the scheduler reserves, so measure it (`nvidia-smi` after a load) and add headroom for
the context. `llama-server` is started with a context of `ctx_per_slot x parallel`. Two LLMs with the same home
GPU that do not fit together swap on demand. To make it the default, set `models.default_llm`. An already running
OpenAI-compatible server is added with `"type": "external"`, `url`, `slots` and `upstream_model`. Every field:
[CONFIGURATION.md](CONFIGURATION.md#models).

Each managed replica listens on a loopback port from `settings.llm.port_base` (7300 and up) and takes a key of its
own, made at start and known only to the server: a tool that called that port directly (a benchmark script, an
old `curl` to `127.0.0.1:7300/v1/chat/completions`) now gets 401. Call the gateway instead
(`$MOONPIE_URL/v1/chat/completions` with an API key); `GET /health` of a replica still answers without a key.

### A generator model

A generator is a worker folder (`workers/<id>/` with `manifest.json`), its Python environment and weights, plus
an entry in `pool.models`:

```sh
curl -s -X PATCH $MOONPIE_URL/api/settings -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
  -d '{"pool": {"models": {"image": {"enabled": true, "home": [2], "eligible": [2, 1, 3, 0], "park": true}}}}'
```

Every field not given comes from the worker's manifest. Check the result in `GET /api/pool` (`models`, and
`problems` if the manifest or interpreter could not be found). The model loads on its first job, or at once with
`POST /api/pool/models/image/load`. Writing a new worker: [DEVELOPMENT.md](DEVELOPMENT.md#adding-a-worker).

### Model downloads

The server can fetch a GGUF file for an LLM itself (scope `admin`, `full` listeners). Generator weights are not
covered. This section is from the code and the server README; the calls were not run for this page.

```sh
curl -s -X POST $MOONPIE_URL/api/models/downloads -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
  -d '{"url": "https://huggingface.co/<org>/<repo>/resolve/main/<file>.gguf", "sha256": "<optional>"}'      # 202
curl -s $MOONPIE_URL/api/models/downloads -H "Authorization: Bearer $ADMIN_KEY"                             # the list
curl -s -X POST $MOONPIE_URL/api/models/downloads/<id>/resume -H "Authorization: Bearer $ADMIN_KEY"         # go on
curl -s -X DELETE $MOONPIE_URL/api/models/downloads/<id> -H "Authorization: Bearer $ADMIN_KEY"              # cancel / forget
```

- **Where it goes**: `models/llm/<filename>`. Data is written to `<filename>.part` and renamed when complete and
  verified. Only https URLs of hosts on `settings.models.download_hosts`.
- **The state file**: the list is kept in `$MOONPIE_HOME/state/model-downloads.json` (mode 600), rewritten when a
  download changes state. It survives a restart.
- **After a restart or a crash**: a download that was queued or running is listed as `interrupted` with
  `resumable: true` and `partial_bytes`. **Nothing resumes by itself.** `POST .../{id}/resume` continues the
  partial file (HTTP `Range` with `If-Range`; if the server answers with the whole file, it starts over). Resume
  also works for `failed` and `cancelled` downloads and answers 409 in any other state.
- **Cancel and forget**: `DELETE` on an unfinished download removes its partial file unless `?keep_part=1`. A
  finished file always stays.
- **Gated or private Hugging Face repositories**: write an access token to `$MOONPIE_HOME/secrets/hf-token` (one
  line, mode 600). No restart: the file is read when a transfer starts. The token is sent only to
  `https://huggingface.co`, never to the CDN a link redirects to. It is never logged or returned
  (`hf_token_configured` in the list is a boolean) and it is not in a backup. A 401 or 403 from the hub fails the
  download with a message that names `secrets/hf-token`.
- Limits: `settings.models.max_concurrent_downloads` (1; more wait in line), `disk_reserve_mb` (4096).

## Models

The model library (Settings → Model library, or **Models** in the main navigation; owners only) finds GGUF models on
Hugging Face, judges whether they fit this server, downloads them, adds files that are already on the server or on
your computer, and registers them as language models. Everything it does is also an API (`/api/models/*`, scope
`admin`, [API.md](API.md#model-library)), so the desktop app's Server panel or a script can do the same with an API
key that has `admin`.

### Tabs

| Tab | What it does |
|---|---|
| **Discover** | Each model shows the logo of its original maker (Qwen, Meta, Google, OpenAI ...), not of whoever uploaded the GGUF: a quant such as `unsloth/Qwen3.8-27B-GGUF` shows Qwen, with the uploader's logo small in the corner. The maker comes from the repository's base model and a hand-checked list of model families (`packages/shared/src/model-makers.ts`). The server fetches the logos from Hugging Face and caches them ([Model makers' logos](SECURITY.md#model-makers-logos)); without a logo, or while the server is offline, the family's initials show. The **Installed** cards show the same logo; for a local GGUF the maker comes from the file itself (`general.base_model.*.repo_url`, `general.organization`, `general.basename`) and the model's family. Recommendations for this server ("for your 4 × 32 GB server") from a curated list, ranked by what fits; a search of Hugging Face's GGUF models with filters (fits my server, vision, tools, uncensored, coding, size) and sorting. A result opens its **repository page**: the model card, licence and gated notice, every quantisation with size, bits per weight, a short quality note and the fit for this server, a quant ladder and a VRAM gauge, the context and slot count it is judged at, the vision projector and the drafters (MTP, DFlash, DSpark, EAGLE, draft models: the preferred one is ticked to download with the model, a list picks another when there are several), and the chat-template warning |
| **Installed** | Every LLM with where it is loaded, the VRAM estimate against the measured figure, the last test load, the **Speculative decoding** switch (see below), the default star, edit, checksum and remove (optionally deleting its file, only inside the models directory). Generator models are listed read-only with where their weights are, each with its maker's logo and its category (image, 3D, sound, music, video, voice) small in the corner: FLUX.2 shows Black Forest Labs, TRELLIS.2 Microsoft, Kokoro hexgrad. The maker comes from the worker manifest's Hugging Face repositories (`model_id`, else the first download; re-uploads such as `linoyts/Wan2.2-...` map to the original maker) and a hand-checked table by worker and engine id (`GENERATOR_WORKER_MAKERS`, `ENGINE_MAKERS` in `packages/shared/src/model-makers.ts`); a test keeps the two in step. The same logos are on **GPU pool**, the pool's scenes, **Models → Health** and the Studio's engine pickers (3D, sound, songs, speech). A worker without a maker on the hub (3D post-processing, which runs Blender) keeps its category icon. Users who are not admins see the logos of known makers too (`GET /api/models/makers/{name}/logo`) |
| **Downloads** | The transfers (progress, cancel, resume) and **Ready to add**: once a model's files are in (all split parts, the projector and the draft it was downloaded with) one click adds it |
| **Add from file** | **From the server**: a folder browser over the allowed roots and a scan of all of them, grouping split files and projectors. **From this computer**: drag and drop, uploaded in chunks with pause, resume and cancel |
| **Health** | Is each model worker installed, and does its self-check pass? See [Model install health](#model-install-health) |

### Model install health

**Models → Health** (owners and admins; the desktop app's Server panel has a **Model health** button that opens it)
answers two questions for every model worker: is it installed, and does it work?

- **Installed** is read from the disk, instantly: the worker's Python environment, its script, and the weight
  files and tools its manifest (`workers/<id>/manifest.json`) lists. What is missing is listed in plain words,
  with the path where it was looked for.
- **Run check** (one worker) or **Check everything** runs the worker's own self-check
  (`<python> workers/<id>/worker.py --self-check --allow-no-cuda`). It imports the worker's libraries, checks its
  files, tools and settings, and reports each check with a tick or a cross. It runs as a short separate process on
  the CPU only: no GPU is visible to it and no model is loaded, so it is safe while people are generating. It runs
  at low priority, two at a time, and is stopped after 4 minutes. A failed `cuda` line is expected there.

The page has three groups: **Models in use** (enabled in `pool.models`; a problem here means those jobs fail),
**Optional extras** (CosyVoice 3, IndexTTS-2, Stable Audio 3 SFX, LeVo 2, Seed-VC: Moon-Pie works without them;
each card says what it adds and what is still needed, and points at the worker's README for the setup steps) and
the other workers of the checkout. Results are kept until the server restarts.

The same from a shell: `moonpie-server doctor --workers` ([Doctor](#doctor)). The API is in
[API.md](API.md#pool-admin).

### Hardware and the fit estimate

`GET /api/models/hardware` is the pool's view: every GPU with its size, what is free for a new model now and its
residents, host RAM, free disk on the models directory, and the default context policy
(`settings.models.default_ctx_per_slot` 32768 × `default_parallel` 4, KV cache `default_kv_type` f16). The library
never probes the GPUs itself. A replica runs on one GPU (`split_allowed: false`): a model that needs several cards
together is shown as such, with the advice to pick a smaller quant or context.

The estimate (`packages/shared/src/fit.ts`, where the formula is written out):

```
weights   = (file bytes - token_embd bytes) / MiB          llama.cpp keeps the input embedding in host RAM
kv        = ctx_total x kv_layers x n_head_kv x (key_length + value_length) x bytes per element (f16 2, q8_0 34/32, q4_0 18/32)
            hybrid models (Qwen3.5+): only every full_attention_interval-th layer; sliding-window layers hold window + 512 tokens per slot
recurrent = parallel x recurrent layers x (ssm_inner x ssm_state + conv state) x 4      hybrid models only
compute   = 256 + 512 x vocab x 4 / MiB + 512 x n_embd x 32 / MiB                      CUDA context, logits, one layer's activations
extra     = mmproj + draft files x 1.1            the draft only while speculative decoding is on (draft.enabled)
```

The verdict: `fits_one_gpu` when the total plus 3 % fits one GPU's size minus `settings.models.gpu_reserve_mb`
(512), `fits_split` (needs N GPUs), `needs_cpu_offload` (GPUs plus 80 % of free host RAM hold it), `too_big`.
A new model gets `vram_mb` = the estimate + 3 %, rounded up to 256 MiB.

Calibration on this machine (Tesla V100 32 GB, f16 KV, 4 slots × 32768): Qwen3.8-27B Q4_K_M (18.97 GB) is estimated
at 27,024 MiB against about 27,000 MiB measured (+0.1 %). The OBLITERATED Q4_K_M (16.81 GB) is estimated at
24,902 MiB, 25,879 MiB with its vision projector; its measurement was given only as "similar", so the error there
is between -4 % and -8 %. The **test load** measures the real figure.

### Test load

`Test load` (or `POST /api/models/llm/{id}/test`) starts a replica on a GPU that has `vram_mb` free right now (home
GPUs first). It never evicts anything: with no room it is refused and says so. It sends a short prompt and a
tool-call probe (`tool_choice: "required"`) straight to the replica, reports load time, tokens per second, whether a
tool call came back, and the VRAM the GPU reading grew by; that measurement (+5 %, rounded up to 256 MiB) becomes
the model's `vram_mb`. A replica the test started is unloaded afterwards; an already loaded one is used as it is.

### Chat templates without tools

Some GGUFs ship a chat template that cannot render tools (the OBLITERATED Qwen3.8 GGUFs have a 506-character
ChatML template). Agents and function calling then fail quietly. The library reads `tokenizer.chat_template` (from
the hub's metadata, or the file's header) and warns when it does not mention `tools`. Registering such a file adds
a template with tools by itself (`template: "auto"`): the base model's (fetched from Hugging Face:
`chat_template.jinja`, `tokenizer_config.json` or a GGUF of it) or, failing that, a known-good ChatML template with
the `<tool_call>` format. The file is stored as `models/templates/<id>.jinja` and set with
`extra_args: ["--chat-template-file", <file>]`. Installed models get the same fix with one click
(`POST /api/models/llm/{id}/template`).

### Register, edit, remove

`POST /api/models/llm` registers a GGUF from a finished download, a finished upload or a path inside the allowed
roots. It reads the header and fills in: the id (from the file name), the label, `ctx_per_slot` (the default,
lowered to the model's trained context), `parallel`, `kv_cache_type`, `native_ctx`, the home GPU (where it fits),
`vram_mb` from the estimate, a vision projector beside the file (`mmproj*.gguf` sharing the name, or the only one in
its folder), a drafter (see below) and the template fix. `dry_run: true`
answers what would be written. The config store writes `config.json`, and the pool picks the model up at once; an
edit to a model with a running replica applies when it next loads (the answer says `restart_needed`).
`DELETE /api/models/llm/{id}` removes the entry; `?delete_file=1` also deletes its file, and only when the path
is inside the models directory (a symlink there is removed, not its target).

### Speculative decoding (drafters)

A drafter is a small model or head that guesses tokens ahead for the main model, which checks them in one step:
faster replies, the same answers, some VRAM (the file plus its own KV cache). Whenever one is available it is used:

- **Found by name or folder** (`packages/shared/src/quant.ts`, `roleOf` and `draftSpecTypeOf`): `mtp` or `nextn` →
  `draft-mtp`, `dflash` (`DFlash2`) → `draft-dflash`, `dspark` → `draft-dspark`, `eagle` (`eagle3`) → `draft-eagle3`,
  `draft` or any file in a `drafter/`, `draft/`, `drafts/` or `MTP/` folder → `draft-simple` (or `draft-mtp` for `MTP/`).
  The same rule runs in the hub listing, the local scan, registration and the web UI.
- **Where**: beside the model, in a sub-folder (`MTP/`), or in a sibling folder of the model's folder, as on the
  model drives here: `<Family>/<Model>/{model,drafter,vision}/` (`vision/`, `vision-audio/` and `mmproj/` are searched
  for the projector the same way).
- **Which one** when there are several: MTP first (the kind measured here, docs/benchmarks/context-memory.md), then
  DFlash, DSpark, EAGLE, other drafts; then the name closest to the model's, then Q8_0. The repository page has a
  list to pick another.
- **Downloaded by default**: the repository page ticks the drafter whenever the repository has one; untick it to skip.
- **Wired in by default**: registering with `draft` left out (or `"auto"`) attaches the drafter it finds, with
  `draft.enabled: true`.
- **On or off**: the Installed tab's **Speculative decoding** switch (`PATCH /api/models/llm/{id}` with
  `draft_enabled`) sets `models.llm[].draft.enabled`. Off: llama-server starts without any `--spec-*` / `-ctkd` flags,
  `vram_mb` and the fit estimate drop the drafter, and the file stays configured. A model with no draft entry but a
  drafter beside it shows the switch off, and turning it on attaches that drafter (`draft: "auto"`). Changing it
  reloads the model: running replicas finish their requests and stop, and the model loads again with the new flags.

### Add from a folder on the server

The library reads only `settings.models.local_roots` (default: `$MOONPIE_HOME/models` and `~/models` of the
service user). Paths are resolved (symlinks followed) and must stay inside a root; hidden files and folders are
never shown; `/`, `/etc`, `/proc`, `/sys`, `/dev`, `/boot`, `/root`, `/run`, `/usr`, `/var/lib` and the like are
refused as roots. The scan is breadth first, at most 6 levels, 3000 folders and 8 seconds. A file outside
`models/llm` can be registered where it is, or with a symlink or hard link into `models/llm` (`link`).

### Upload from this computer

The browser sends the file in chunks (`settings.models.upload_chunk_bytes`, 64 MiB): `POST /api/models/uploads`,
then `PUT /api/models/uploads/{id}?offset=` per chunk. **Behind Cloudflare** a request body may be at most 100 MB on
the free plans, so keep the chunk below that (the setting's maximum is 256 MiB for direct connections). Only this
route accepts bodies that large; every other route keeps its own limit. The server writes to
`models/llm/.uploads/<id>.part`, checks the first bytes for the GGUF magic, keeps a sha256 as the chunks arrive,
refuses an upload larger than `upload_max_bytes` (200 GiB) or one that would eat into `disk_reserve_mb`, reads the
header when the last byte is in and renames the file into `models/llm/`. The upload survives a reload of the page
(choose the same file again: it goes on from what the server has) and a restart of the server (the part file is cut
back to the length its record names, and the hash is rebuilt).

### Hugging Face

The library talks to `https://huggingface.co/api/*` only (file reads may follow redirects to
`settings.models.download_hosts`), through the same SSRF guard as downloads, with the token of
`secrets/hf-token` sent to `huggingface.co` only. Answers are cached `hub_cache_ttl_s` (600 s) and the server asks
at most `hub_requests_per_min` (60) times a minute. A repository page reads the first 2 MiB of one GGUF with a
`Range` request for the architecture numbers.

### The recommended catalogue

`apps/server/src/models/catalogue.json` lists good GGUF families by use (`general`, `coding`, `uncensored`,
`vision`, `small`, `reasoning`). Each entry: `repo`, `title`, `family`, `uses`, `blurb`, `current_default` (one of
the server's defaults), `params`, `arch` (the header numbers the estimate needs, so the list works without reading
headers), `fallback_sizes` (a few variants' sizes for when the hub cannot be reached) and optionally
`template_repo` (whose template to use when the model's has no tools). Adding a model is adding an entry; check the
repo exists and copy `arch` from its header. Live data from the hub (sizes of every variant, downloads, flags)
replaces the fallback when it can be fetched. Ranking: the best quant (most bits, up to Q8) that fits one GPU at
the default context, then quality, popularity and the use asked for; a model that fits only across several GPUs
says so; on a small card the context drops to 1 × 8k before a model is called too big.

Contents (checked against huggingface.co on 2026-11-24): unsloth/Qwen3.8-27B-GGUF and
OBLITERATUS/Qwen3.8-27B-OBLITERATED (the two defaults), huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF,
unsloth/Qwen3.6-35B-A3B-GGUF, HauhauCS/Qwen3.6-35B-A3B-Uncensored-HauhauCS-Aggressive, unsloth/gemma-4-26B-A4B-it-GGUF,
unsloth/gemma-4-12b-it-GGUF, google/gemma-4-E4B-it-qat-q4_0-gguf, unsloth/Devstral-Small-2-24B-Instruct-2512-GGUF,
unsloth/GLM-4.7-Flash-GGUF, unsloth/gpt-oss-20b-GGUF, ggml-org/gpt-oss-120b-GGUF, unsloth/Mistral-Small-3.2-24B-Instruct-2506-GGUF,
unsloth/Phi-4-mini-instruct-GGUF, unsloth/Llama-3.2-3B-Instruct-GGUF.

## The GPU pool

[GPU-POOL.md](GPU-POOL.md) explains the scheduling rules. The operator's tools:

| Task | Command |
|---|---|
| See everything | `curl -s $MOONPIE_URL/api/pool -H "Authorization: Bearer $ADMIN_KEY"` |
| Why is a job waiting? | `decisions[]` and `queues[].waiting_reason` in that snapshot; `waiting_reason` on the job |
| Drain a GPU (maintenance, a faulty card, lending it to something else) | `curl -s -X POST $MOONPIE_URL/api/pool/gpus/2/drain -H ...` → `{"ok":true,"gpu":2,"draining":true}` |
| Put it back | `curl -s -X POST $MOONPIE_URL/api/pool/gpus/2/resume -H ...` |
| Pin a model (keep it loaded) | `curl -s -X POST $MOONPIE_URL/api/pool/models/image/load -H ...` |
| Unpin and unload when idle | `curl -s -X POST $MOONPIE_URL/api/pool/models/image/unload -H ...` |
| Change a tunable | `PATCH $MOONPIE_URL/api/pool` with the whole `tunables` object from `GET /api/pool` (and your `externals`), edited. Do not send one key alone: see [GPU-POOL.md](GPU-POOL.md#tunables) |
| Change a model's placement | `curl -s -X PATCH $MOONPIE_URL/api/pool/models/image -H ... -d '{"home": [1]}'` |
| Switch history | `curl -s "$MOONPIE_URL/api/pool/switches?limit=50" -H ...` |

Draining: replicas on the GPU finish their running jobs, take no new ones and are unloaded when idle; nothing is
placed there until you resume. The drain survives restarts. Wait until `gpus[n].residents` is empty before you
touch the card.

Something else needs VRAM for good (another service on the same machine): declare it in `pool.externals` so the
scheduler reserves the space instead of discovering it as "foreign" use.

### Pool scenes

A scene is a named preset of which models stay loaded and which GPUs they prefer ("Music session", "Agent day").
Make and apply them in **Settings > GPU pool > Scenes** (owner only); the desktop app's Server screen can apply them
too. Applying shows a preview first and never interrupts work: idle models it releases unload at once, busy ones
unload when their jobs finish, and always-on services are left alone. A scene can also apply itself on a weekly
timetable (like the thermal quiet hours) and, with an end time, put the pool back as it was. Scenes live in the
database, not `config.json`. Details and the API: [POOL-SCENES.md](POOL-SCENES.md).

| Task | Command |
|---|---|
| List scenes, the one in force, queued unloads | `curl -s $MOONPIE_URL/api/pool/scenes -H "Authorization: Bearer $ADMIN_KEY"` |
| See what a scene would do | `curl -s $MOONPIE_URL/api/pool/scenes/music-session/preview -H ...` |
| Apply it | `curl -s -X POST $MOONPIE_URL/api/pool/scenes/music-session/apply -H ...` |

### Always-on services the pool moves (OpenJev)

An external reservation pins a GPU for ever. A program that only needs *some* GPU can instead be run by the pool as
a **service**: a worker with `min_replicas` 1, no home GPU, `idle_ttl_s` 0 and `placement: "most_free"`. The pool
starts it on the eligible GPU with the most VRAM left, keeps it there, and when a bigger model needs that card (an LLM
replica that fills a whole GPU, a starving generator, an admin drain) it stops the service and starts it again on the
emptiest other GPU. It shows on the monitor and in `GET /api/pool` like any model (`kind: "decisions"`).

The `openjev` worker (`workers/openjev/`) does this for the OpenJev decision server. It is an adapter: on load it
starts `python -m openjev` from the OpenJev checkout's own `.venv` with `CUDA_VISIBLE_DEVICES` set by the pool and
`OPENJEV_PORT=8082`, waits for its `/health`, and watches it (exit or three failed health checks: the worker exits,
the pool records a crash and places it again). Clients keep using `http://127.0.0.1:8082`; the Jev router and
`settings.decisions.url` need no change. Because the port is fixed there is one replica, and a move is stop-then-start:
requests during a move (about 10 to 20 s) fail. A restart of `moonpie-server` restarts OpenJev too.

Setup, once:

1. Point the roots at the checkout and its Hugging Face cache, in `workers/paths.local.json` (or `pool.paths`):
   `"MOONPIE_OPENJEV_HOME": "/home/you/openjev"`, `"MOONPIE_OPENJEV_HF_HOME": "/home/you/.cache/huggingface"`.
   The worker runs as the server user, which needs read access there only (`HF_HUB_OFFLINE=1`: nothing is written).
2. Stop any other OpenJev on port 8082 (for example `sudo systemctl disable --now openjev.service`): the worker waits
   60 s for the port, then the load fails.
3. Remove an `openjev` entry from `pool.externals`, and add `"openjev": {"enabled": true}` to `pool.models`
   (optionally `eligible`, `vram_mb`). Check with `moonpie-server doctor`, restart.

Moving it by hand: drain the GPU it is on (`POST /api/pool/gpus/{n}/drain`); it moves to the emptiest other eligible
GPU within seconds. Resume the GPU afterwards: the service does not move back by itself (drain the other GPU to send
it back). `POST /api/pool/models/openjev/unload` restarts it in place or elsewhere. Worker log:
`$MOONPIE_HOME/logs/worker-openjev-gpu<N>.log`.

Rolling back to the systemd unit: set `pool.models.openjev.enabled` to false (or remove it), restart Moon-Pie (the
pool stops its copy), then enable your OpenJev unit again (`sudo systemctl enable --now openjev.service`) and put the external reservation back.

## Model memory and preloading

A model load reads its weights from disk. On a slow disk that dominates: the 19 GB default model loaded in 141 s
from a hard disk (`/mnt/hdd` on the test machine) and in about 15 s with its pages already in RAM. Moon-Pie can keep model files
in RAM ahead of time. Settings → Memory ("Preload models into RAM") does it; the code is `apps/server/src/preload/`,
the settings are the [`preload` section](CONFIGURATION.md#preload), the routes are in
[API.md](API.md#model-memory-and-preloading).

### Modes

| Mode | What happens | Costs | Guarantee |
|---|---|---|---|
| **Off** | The model loads from disk when it is needed | Nothing | None |
| **Keep warm** | Its files are read once, front to back, into the Linux page cache, and read again every `rewarm_interval_s` when the kernel dropped pages (below `rewarm_below_pct`) | No reserved memory: page cache is given back by the kernel the moment a process needs RAM | None: a busy machine evicts it, and the next check re-reads it |
| **Pin** | A copy of the files in a RAM directory (`pin.dir`, default `/dev/shm/moonpie-preload/`, tmpfs) that the model loads from instead of the disk file | RAM equal to the files, counted in the RAM budget the pool sees | Stays in RAM until it is released; released lowest priority first when the pool needs the RAM (`pin.when_tight`) |

The global default is `preload.default_mode`; each model can override it (`preload.models.<id>.mode`, or the select
in the Memory table). A model added later (model library, config edit) follows the default and is preloaded about two
seconds after it appears. "Preload" in a row runs one model now; "Cancel" stops it.

Which files: a language model's `gguf`, `mmproj` and `draft.model`; a generator's weight files listed in its worker
manifest (`.safetensors`, `.bin`, `.pt`, `.pth`, `.gguf`, ...; folders in the manifest are skipped, because the video
manifest names source folders it only reads to build its fp8 cache). `preload.models.<id>.paths` lists exactly what
to take instead.

Models that run from RAM come first. When a model whose host RAM need is at least a quarter of all RAM starts loading
(DeepSeek V4.1 with its Engram table, `host_ram_mb` 160000 of 251 GB), the preloader steps aside: it cancels its
queue, and hands the page cache of other models' warm files back to the kernel (`dd iflag=nocache count=0`, which
advises `POSIX_FADV_DONTNEED`; the files on disk are untouched, and pinned copies stay). Files the model reads itself
(its split shards, `--ple`/`--shard` files, and hard links of them) are kept. While it is loaded, the automatic passes
(server start, periodic check, settings change) are skipped and a warm in progress pauses; "Preload" by hand starts,
but waits (up to 5 minutes). Warming resumes once the model unloads, or, with `preload.resume_after_heavy_s` set,
that long after it unloaded (default 0), so its pages are still in RAM if it comes back soon; a model the pool holds
back for host RAM ends that wait. Whether DeepSeek's files fit in RAM next to the rest is still to be measured; until
then leave it at 0.

Why: such a model maps its CPU weights and reads them on every prompt. Pages warmed earlier count as in active use
and outlive the model's own, which are read once per prompt, so the kernel evicted the model's pages first.
Measured with DeepSeek V4.1: prompts read at 0.5-1.2 tokens/s with the other models warm, and at 29-39 tokens/s after
their cache was released (writing stayed at 12.6-13 tokens/s).

### Why Pin is a tmpfs copy (and not mlock)

Two ways to guarantee residency were weighed:

- **mlock the disk files** (`vmtouch -l` style, a helper that maps each file and locks it). No path changes, no
  copy. But locking needs `RLIMIT_MEMLOCK` or `CAP_IPC_LOCK`: on this machine the limit is 8 MiB, for the shell and
  for the `moonpie-server` user unit (`LimitMEMLOCK=8388608`), and a user unit cannot raise it; it would take root
  (`/etc/security/limits.conf`, `DefaultLimitMEMLOCK`) and a helper process that must stay alive for the lock to
  hold. Not available without changing the system.
- **A copy on tmpfs** (chosen). No privileges, survives a server restart (not a reboot), visible and auditable as
  plain files with an index. llama-server maps its GGUF (`mmap`), so a replica started from the copy maps the tmpfs
  pages themselves: the copy and the running model share the same RAM; nothing is held twice. The cost is the copy
  step, a path change on the command line, and a stale-copy check, all handled here.

So Pin is for llama-server models: `-m`, `--mmproj` and `--spec-draft-model` are given the copy's path when the copy
is current, and the disk path otherwise (automatic fallback). "Current" means the copy is complete and the disk
file's size, modification time and inode are the ones recorded when it was copied (`index.json` in the pin
directory, with the sha256 taken while copying; `pin.verify_sha_on_start` re-hashes at start). Generator workers
read fixed paths from their manifests and copy their weights into their own process memory (and the video worker
pins host memory of its own), so a tmpfs copy would be a second copy beside the process: for them Pin means Keep
warm, and parking (`pool.models.<id>.park`) keeps a loaded generator's weights in RAM already.

A replica that is already running keeps the file it started from; the copy is used from the next start (a swap, a
restart, a scale-out).

### The RAM budget

One budget for the pool and the preloader (`apps/server/src/pool/ram.ts`):

- The pool starts a model only when `MemAvailable - promised - need >= pool.host_ram_reserve_mb`, where `need` is
  the model's `host_ram_mb` plus its `cache_ram_mb` (LLM prompt cache), and `promised` is what loading replicas and
  the prompt caches of live replicas may still take.
- Pinned copies are tmpfs (shared memory), which `MemAvailable` already leaves out: the pool sees them without any
  extra bookkeeping. Warm pages are reclaimable and count as available: they never block a load.
- The preloader pins only within `total - in use - promised - max(floor, reserve) - headroom`, where the floor is
  `max(floor.min_free_mb, floor.min_free_pct % of total)` and the headroom (`process_headroom_mb`, automatic by
  default) is the largest RAM need of a model that is not running (the video worker's 62 GB here), so pins never
  stand in the way of the next load. Pins are also capped by the tmpfs free space and `pin.max_mb`.
- Warm files need only `max(floor, reserve)` free: a file is not started when reading it would take MemAvailable
  below the floor, and warming pauses while RAM is below the floor or memory PSI (`/proc/pressure/memory`, `some
  avg10`) is above `psi.max_some_avg10`. A pause longer than five minutes gives up until the next check.
- When the pool holds a model back for host RAM (its waiting reason starts with `host RAM`), or free RAM falls below
  the floor, the preloader releases pinned copies (`pin.when_tight: release_lowest`): lowest priority first, never
  a copy a loading replica is reading, a running model's copy last (deleting a file a process maps frees nothing
  until it exits), only as many as needed. A released model is kept warm and not pinned again for 10 minutes. Every
  release is in the audit log (`preload.release`) and in the Memory page's events.

### Priority and the planner

Priority, most important first: the models in `preload.order`, then the default LLM, the other LLMs by recent use,
the resident generators (with a home GPU) by recent use, the other generators by recent use.

"Preload everything that fits" (`POST /api/preload/plan`) walks that order: a model that may be pinned is pinned
while the pin budget lasts, otherwise kept warm while the warm budget (above the floor) lasts, otherwise off. It
shows the proposal with the RAM it leaves; nothing changes until Apply (`POST /api/preload/apply`).

### Disks

Reads are sequential, in `throttle.chunk_mb` chunks, at most `throttle.mb_per_s` per stream (or
`throttle.device_mb_per_s` for a path prefix), one file at a time by default (`max_streams: 1`), never two streams on
one physical disk, with `pause_ms` between files. A path under `throttle.exclusive_paths` is never read while any
other stream runs: list volumes that misbehave under parallel reads there (on the test machine, two HPE Smart Array volumes,
`/mnt/raid-a` and `/mnt/raid-b` below, which reset under sustained parallel I/O). Measured read speeds per disk are kept (`state/preload.json`) and used for the cold
load estimates.

### Start, stop, cleanup

At start the preloader checks the pin directory: copies whose disk file changed, copies of models no longer pinned
and files it does not know (an interrupted copy's `.partial`) are deleted; current copies are kept, so a restart does
not copy again. The first pass runs `start_delay_s` after the start (`on_start`), then every `rewarm_interval_s`. The
pool's own cleanup of `/dev/shm/moonpie-*` at boot leaves `moonpie-preload` alone. The directory is created only when
something is pinned. To remove every copy by hand: set every model to Off (or `preload.enabled: false`), or stop the
server and delete `/dev/shm/moonpie-preload`.

### What you see

- **Settings → Memory**: the RAM bar (model processes, LLM prompt caches, pinned copies, model files in the page cache,
  other cache, other use, free; the floor, the pool reserve and the headroom marked), and per model: size, disk
  (mount, device, HDD or SSD), mode, cached %, pinned, state with progress, speed and ETA, last warmed, estimated load
  time from disk and from RAM.
- **Models → Installed**: a badge per model ("Pinned", "Warm 87%", "Warming 42%").
- **Monitor → Model memory**: the RAM breakdown and the recent loads with their time and whether the files were
  pinned, warm, partly cached or cold when the load began. Metrics `preload.pinned_mb`, `preload.model_cache_mb`,
  `preload.cached_pct{model}`.
- Audit log: `preload.apply`, `preload.model.mode`, `preload.model.run`, `preload.model.cancel`, `preload.cancel`,
  `preload.pin`, `preload.warm`, `preload.release`, `preload.cleanup`.

A real check on the test machine (the preloader's own code, Keep warm, cap 200 MB/s): a 1.63 GB GGUF on `/` (an
SSD) went from 0 % to 100 % cached (mincore) in 11 s at 150 to 205 MB/s, one stream.

### Recommended settings for the test machine

Host: 251 GiB RAM; `/dev/shm` tmpfs 126 GiB; about 85 GiB in use with the two default-model replicas running. Model
files (sizes from the disk; the generators' weights are on `/`, an SSD):

| Model | Files | Disk | Proposed | Cold load (estimate or measured) | From RAM |
|---|---|---|---|---|---|
| `qwen3.8-27b` | 19.0 GB GGUF + 1.7 GB MTP draft | `/mnt/hdd` (HDD) and `/` | **Pin** | 141 s measured | about 15 s measured |
| `video` | 49.6 GB (fp8 experts, UMT5, VAE, LoRAs) | `/`, LoRAs on `/mnt/hdd` | Warm | about 115 s of reading | about 40 s of reading |
| `3d` | 17.9 GB | `/` | Warm | about 40 s | about 14 s |
| `image` | 16.0 GB | `/` | Warm | about 36 s | about 12 s |
| `sound` | 11.2 GB | `/` | Warm | about 25 s | about 9 s |
| `voice`, `avatar`, `sound-sa3`, `cutout` | 5.1, 5.1, 3.5, 0.4 GB | `/` | Warm | under 12 s each | a few s |

(Generator estimates count the reading only; CUDA start-up and moving weights to the GPU come on top.)

Expected RAM: about 21 GB pinned (tmpfs; when the default model's replicas restart from the copy, they map these
pages and the HDD file's page cache is no longer needed) plus about 109 GB of page cache for the warm generators,
reclaimable. That is about 130 GB on top of what runs now, leaving roughly 35 GB free, above the 25 GB floor. When
the video worker starts (62 GB of its own) the kernel takes page cache back from the warm files; warming pauses at
the floor and re-reads after the video worker has gone. The pin budget with the automatic headroom (62 GB for video)
is about 80 GB, so the 21 GB pin never stands in the way of a video load.

The exact settings to apply to production (**not applied**; they need a release that contains the preloader, since
an older server drops an unknown `preload` section when it rewrites `config.json`). Through the UI (Settings →
Memory) or with the admin API:

```sh
curl -s -X PATCH "$MOONPIE_URL/api/settings" -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' -d '{
  "preload": {
    "enabled": true,
    "default_mode": "warm",
    "models": { "qwen3.8-27b": { "mode": "pin" } },
    "order": ["qwen3.8-27b", "image", "3d", "cutout", "sound", "sound-sa3", "voice", "avatar", "video"],
    "on_start": true,
    "start_delay_s": 120,
    "floor": { "min_free_mb": 24576, "min_free_pct": 10 },
    "pin": { "dir": "/dev/shm/moonpie-preload", "when_tight": "release_lowest" },
    "throttle": {
      "mb_per_s": 400,
      "max_streams": 1,
      "device_mb_per_s": { "/mnt/hdd": 150 },
      "exclusive_paths": ["/mnt/raid-a", "/mnt/raid-b"]
    },
    "psi": { "enabled": true, "max_some_avg10": 5 }
  }
}'
```

`qwen3.8-27b-uncensored` (and any other LLM) follows `default_mode: warm`; pin it too only if you use it often and
the plan shows room. Afterwards, restart the default model's replicas once (or let the next swap do it) so they load
from the copy. To go back: `"default_mode": "off"` and `"models": {}`, which releases the copy at the next check.

## Thermals, fans and quiet hours

The four Tesla V100s in the ML350 Gen9 have no fans of their own: they are cooled by the chassis fans only. The
iLO drives those fans and has no sensor in the PCIe slots (`ipmitool sdr type Temperature` lists `25-PCI 1` to
`33-PCI 9` as `Disabled`), so the fans follow the CPUs, the memory and the board, never the GPUs. Under a long job a
card climbs to about 83 °C, where the driver slows it down (`nvidia-smi -q -d PERFORMANCE` shows the "SW Thermal
Slowdown" counters: on 2026-11-24 GPU 1 had spent about 78 minutes in it since the driver loaded, GPU 0 about 24).
Moon-Pie closes that loop from the GPU side, and lets you choose how much heat and noise you accept.

### What can and cannot be controlled on this server

Checked read-only on 2026-11-24 (iLO 4 firmware 2.82, `ipmitool mc info`; HPE ilorest 4.2 over the local CHIF
channel). Outputs are kept in [sensors/fixtures](../sensors/fixtures/README.md).

| Control | Possible? | Evidence |
|---|---|---|
| Set a fan's speed live | **No** (stock iLO 4) | Redfish `/redfish/v1/Chassis/1/Thermal/` answers `Allow: GET, HEAD` (readings only: eight fans at about 37 %, no settable minimum). HP documents no IPMI OEM fan command for Gen9, and the iLO 4 web and SSH interfaces show fans read-only. |
| Community-patched iLO 4 firmware with SSH `fan` commands | Exists, unsupported, risky | Replaces HPE's signed firmware; a bad flash can leave the iLO (and the fan control it does) dead. Not used, not recommended. |
| The BIOS fan profile `ThermalConfig` | **Yes, at the next reboot** | BIOS attribute registry `HpBiosAttributeRegistryP92.1.1.40`: `OptimalCooling`, `IncreasedCooling`, `MaxCooling`. The BIOS settings resource allows `PATCH`; a change is pending until the machine restarts. |
| Each GPU's power limit | **Yes, live** | `nvidia-smi -pl` / NVML. The driver allows it to CAP_SYS_ADMIN only (`NV_IS_SUSER()` in `nv-linux.h`), so a root helper does it. |

The BIOS fan profile is already **Increased cooling**: `ilorest get ThermalConfig --select Bios.` reports
`ThermalConfig=IncreasedCooling`, the pending settings hold the same value and `ilorest pending` reports no pending
changes. So the change staged on 26 October (`~/ilorest-hpe/patch.json`, previous value `OptimalCooling`) has been
applied by a reboot since; the fans at about 37 % are what Increased cooling gives at this load. (The `ilorest`
package installed from Ubuntu, 7.0, cannot talk to this iLO: its CHIF library is missing. The HPE 4.2 build in
`~/ilorest-hpe/x/` works when run next to its `ilorest_chif.so`.)

### The thermal governor

`moonpie-thermal` ([sensors/moonpie-thermal.py](../sensors/moonpie-thermal.py), unit `moonpie-thermal.service`) is a
small root helper, hardened like `moonpie-sensors`: one capability (CAP_SYS_ADMIN), no network, a read-only file
system except `/run/moonpie-thermal` and `/var/lib/moonpie-thermal`, and only the NVIDIA and iLO devices. Every
2 seconds it reads each card's core and memory temperature, draw and limit, and per card:

- predicts the temperature 30 s ahead from the slope of the last 30 s (only a clear rise counts), and compares it
  with the profile's target (and the memory target);
- above the target, lowers the power limit (PI controller, at most `slew_down_w` per tick, starting from the actual
  draw when the limit is far above it); in the band from target minus `hysteresis_c` to the target, holds it; below
  the band, raises it slowly (at most `slew_up_w` per tick);
- keeps it within [`min_power_w`, ceiling]. The ceiling is the profile's power cap, the card's hardware range, the
  helper's own `--max-w`, and a share of the GPU power budget: the sum of all four limits never exceeds
  `power_budget_w` (and never the helper's `--max-total-w`, 740 W = the 4 x 185 W the cards were capped to after
  the power supply fault on 27 October). When the caps do not fit the budget, idle cards keep 130 W and busy ones
  share the rest, so Performance lets one or two busy cards go above 185 W while the total stays the same.

Fail-safes: a card that cannot be read twice in a row is set to `--failsafe-w` (150 W) or left lower; when the
helper stops for any reason every card goes back to `--restore-w` (185 W, what `gpu-power-cap.service` sets at
boot), and the unit runs `--restore-only` after the process has gone, even after a crash or SIGKILL. Requests from
Moon-Pie are clamped to the helper's command line, which only root can change: a compromised server can pick a
profile, not exceed 250 W per card or 740 W in total.

Moon-Pie talks to it through `/run/moonpie-thermal/control.sock` (the helper checks the caller's uid: root and the
server's user only) and reads `/run/moonpie-thermal/state.json` only when it and its directory are owned by root and
not writable by anyone else.

Do not enable the old `gpu-thermal-governor.service` (`/usr/local/sbin/gpu-thermal-governor.py`): the new unit
conflicts with it, and its exit handler sets every card to 250 W, above the 185 W cap the power supplies need.

**Simulation** (sensors/test_moonpie_thermal.py): a first-order model of a passive V100 in this case (0.26 °C/W,
time constant 90 s, an effective inlet of 35 °C, so 185 W settles near 83 °C like the real cards do) with a job that
would draw 250 W, target 78 °C:

| | Peak | Settled | Limit | In thermal slowdown |
|---|---|---|---|---|
| Fixed 250 W (no governor) | 83 °C | cycling 81-83 °C | 250 W | 60 % of the time |
| Governor | 77.4 °C | 77.4 °C | 163 W, steady | never |

Varying the model by a factor of two (time constant 45 to 180 s, 0.22 to 0.32 °C/W) the peak stays at or below
79.0 °C, the card never reaches its slowdown and the limit settles without hunting. The real cards will differ: the
first live run under load (below) is the real tuning test.

### Profiles and quiet hours

| Profile | Power cap per card | Target (core / memory) | Use |
|---|---|---|---|
| Quiet | 145 W | 74 / 80 °C | Nights, or when you are near the server. Less heat, slower jobs |
| Balanced | 185 W | 78 / 82 °C | Default: today's caps, now with the governor |
| Performance | 250 W | 80 / 83 °C | A job you want done fast. More heat and noise; the 740 W budget still holds |

Quiet hours (`thermal.quiet_hours`) switch to a profile every day between `start` and `end` (in `timezone`, or the
server's), using the same time-zone arithmetic as scheduled tasks; a window that crosses midnight belongs to the day
it starts on. A manual override (Settings → Thermals and fans, or `PUT /api/thermal/override`) beats quiet hours
until it ends. With `hold_batch` on, a profile also holds back queued work of the `batch` class (the batch API,
scheduled agent runs) while it is active; it starts when the profile changes, within the class's 24-hour wait.

Profiles only change how much heat the GPUs make. They do not change the chassis fans: the iLO still decides those
from the CPUs and the board, which run cooler when the GPUs do.

### The GPU pool and alerts

When the pool may choose between GPUs at the same cost it avoids a card the governor is holding back and prefers
one at least `thermal.pool.cooler_margin_c` (8 °C) cooler than the model's usual choice. It never evicts or moves work
for temperature. Four alert rules come with the thermal module (see [Alerts](#alerts)): `thermal_throttled_despite_governor`,
`thermal_gpu_over_target`, `fan_failed` and `thermal_helper_down`. `fan_failed` needs moonpie-sensors 1.1, which keeps a failed fan
in its list with the BMC's status and reports the redundancy. With 1.0, installed today, a failed fan simply
vanishes from the list, so until the sensors script is reinstalled the rule only catches a fan that reads 0 %.

### The BIOS fan profile

Settings → Thermals and fans shows the current and pending `ThermalConfig`. Staging a change asks you to confirm that
it applies at the next reboot and that Increased and Maximum cooling are louder all day and all night; the helper
then runs `ilorest rawpatch` for exactly that one attribute. A staged change can be withdrawn until the reboot.
Moon-Pie never reboots by itself. "Reboot now" exists only when `thermal.bios.allow_reboot` is on **and** the helper
was started with `--allow-reboot`, and needs the typed phrase "reboot the server"; it is audited before it is sent.

### Recommended settings for this server

```json
{ "thermal": { "profile": "balanced", "quiet_hours": { "enabled": true, "start": "23:00", "end": "07:00", "profile": "quiet" },
               "governor": { "enabled": true, "power_budget_w": 740 } } }
```

Keep the BIOS on Increased cooling. Consider Maximum cooling only if, after a week with the governor, the cards are
held well below 185 W during the day and the noise does not matter; never for a server in a bedroom. Turn
`profiles.quiet.hold_batch` on if nightly batch work keeps the room warm.

### Installing the helper (needs the owner)

```sh
sudo install -D -m 0755 sensors/moonpie-thermal.py /usr/local/lib/moonpie/moonpie-thermal.py
sudo install -m 0644 sensors/moonpie-thermal.service /etc/systemd/system/moonpie-thermal.service   # check --allow-user
# The HPE ilorest build and its CHIF library, side by side (for the BIOS fan profile only):
sudo install -D -m 0755 ~/ilorest-hpe/x/usr/sbin/ilorest /usr/local/lib/moonpie/ilorest/ilorest
sudo install -m 0644 ~/ilorest-hpe/x/usr/lib/x86_64-linux-gnu/ilorest_chif.so /usr/local/lib/moonpie/ilorest/
sudo systemctl daemon-reload && sudo systemctl enable --now moonpie-thermal
systemctl status moonpie-thermal; cat /run/moonpie-thermal/state.json
```

The sandbox as a whole (device list, system call filter, CAP_SYS_ADMIN with `nvidia-smi -pl`, ilorest under
`ProtectSystem=strict`) has not been run yet; if a write fails, the journal names the setting to loosen.

## Reading the monitor

The web UI's monitor page and `GET /api/monitor/snapshot` show the same data. The snapshot's sections, and what
to look at:

| Section | Shows | Look for |
|---|---|---|
| `gpus` | Per GPU: utilisation, VRAM used and total, temperature, power, fan, throttle flags, foreign VRAM, resident models | Temperature near the slowdown point; `throttled`; VRAM that no model of yours explains (`vram_foreign_mb`) |
| `host` | CPU, load, RAM breakdown (used, available, cache, pinned, used by Moon-Pie), swap, disks, network, temperatures | `ram_available_mb` (video needs a lot); disk space on the mounts that hold models and outputs |
| `power` | Wall, GPU, CPU and DRAM power, energy, cost per hour. `basis` says what the total is made of (`gpus` only without the sensors helper) | Draw against the power cap |
| `llm` | Tokens per second in and out, time to first token (p50, p95), busy slots, context fill, prompt cache hit ratio, requests and errors per minute, replicas | TTFT climbing; `slots_busy` equal to `slots_total` for long; errors per minute |
| `queues` | Per model: waiting, running, oldest wait, wait percentiles (LLM) | `oldest_wait_s` growing |
| `pool` | Replicas, switches per hour, models waiting, models unhealthy | Many switches per hour (thrashing); any unhealthy model |
| `generators` | Active and running jobs by kind | |
| `services` | Every child: state, restarts | Restarts climbing |
| `tunnel` | Running, edge connections, hostnames | `connections: 0` |
| `fleet` | Agent sessions running and waiting, tokens per second | |
| `auth` | Failed sign-ins, rejected credentials, rate-limit hits in 5 minutes | Spikes |
| `errors` | Requests and errors by route in 5 minutes | |
| `alerts` | What is firing | |
| `health` | One line per collector: is its data fresh | A collector that is not `ok` |

History: `GET /api/monitor/series?metric=gpu.temp_c&labels=gpu=0&from=-6h&step=5m`. Raw samples are kept 24
hours, 1-minute rollups 30 days, 1-hour rollups a year. `GET /api/monitor/catalogue` lists every metric.

Key metrics for a dashboard or Prometheus: `gpu.util_pct`, `gpu.vram_used_mb`, `gpu.temp_c`, `gpu.power_w`,
`host.ram_available_mb`, `host.disk_used_pct`, `llm.tokens_out_per_s`, `llm.ttft_ms_p95`, `llm.slots_busy`,
`queue.waiting`, `queue.oldest_wait_s`, `pool.switches_per_hour`, `pool.models_unhealthy`, `services.restarts`,
`tunnel.up`, `alerts.firing`. In Prometheus text they are named `moonpie_<metric with dots as underscores>`.

Usage and cost: `GET /api/monitor/usage?range=7d&group=key` (who used what), `GET /api/monitor/lifetime`
(lifetime tokens, jobs, energy and the estimate of what the same work would have cost on hosted APIs; the price
basis is `monitor.prices`).

GPU sampling uses read-only `nvidia-smi` queries. Set `monitor.nvidia_smi` to `""` to turn it off; this needs a
restart (see [Known problems](#known-problems)).

## Alerts

Rules are evaluated on every slow tick (10 s). An alert fires once its condition has held for the rule's `for_s`
and resolves when the condition has been clear for a short time. See them in the UI, in
`GET /api/monitor/alerts` (`firing`, `history`, `rules`) and as `alert` events on the monitor stream. Set
`monitor.alerts.webhook_url` to get a POST per transition (`{"event": "firing" | "resolved", "time", "host",
"alert"}`; public http(s) URLs only).

To be **told** about alerts (email, phone push, a chat, a webhook, the desktop app), with the likely cause and what to
do, and to see every incident with its log lines on the Incidents page, set up the watchdog: [WATCHDOG.md](WATCHDOG.md).
It also adds checks of its own: the public address through Cloudflare, tunnel connections, a saturated internet line,
models that fail to load, jobs that keep failing, the database, certificates and GPU Xid errors.

Tune or switch off a rule:

```sh
curl -s -X PATCH $MOONPIE_URL/api/settings -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
  -d '{"monitor": {"alerts": {"rules": {"gpu_temp_high": {"threshold": 8, "for_s": 60}, "swap_full": {"enabled": false}}}}}'
```

| Rule | Severity | Fires when (default threshold, `for_s`) | What to do |
|---|---|---|---|
| `gpu_temp_high` | warning | A GPU is within 5 °C of its slowdown temperature (87 °C assumed if unknown) for 30 s | Check fans and airflow (`gpus[].fan_pct`, the chassis fans in `power.fans`). Lower the load or the power cap. Drain the card if it keeps climbing |
| `gpu_throttled` | critical | The driver reports a thermal or hardware slowdown for 10 s | The card is already slowed. Treat as above, now. Jobs on it run slow, not wrong |
| `gpu_vram_foreign` | warning | VRAM use above 95 % and a foreign process holds 256 MiB or more of it, for 60 s | Something outside Moon-Pie uses the card (`nvidia-smi` shows the process). Stop it, or declare it in `pool.externals` so the scheduler plans around it |
| `gpu_ecc_errors` | critical | Uncorrected ECC errors above 0 | Hardware fault. Drain the GPU (`POST /api/pool/gpus/{n}/drain`), check `nvidia-smi -q`, plan a replacement |
| `disk_low` | warning | A watched mount has less than 10 % free for 60 s | The message names the mount and what it holds. Delete old outputs (or set `generators.retention.succeeded_days`), empty `projects-trash/`, move models |
| `ram_low` | warning | Available RAM below 5 % of total for 30 s | Find the user in `host` and `process.rss_mb`. Parked models hold RAM: lower `pool.park_ttl_s` or turn `park` off for some. Video needs 62 GB |
| `swap_full` | warning | Swap above 95 % for 120 s (swap areas under 1 GiB are ignored) | Usually follows `ram_low`. Same remedies |
| `service_crash_loop` | critical | A child restarted 3 times in 10 minutes, or has failed | Read its log: the Logs page of the web UI, or `$MOONPIE_HOME/logs/<id>.log` (the id is in the alert). Fix the cause, then `POST /api/services/{id}/restart` or, for a model, `POST /api/pool/models/{id}/load` |
| `queue_wait_high` | warning | The oldest waiting request of a model is older than 120 s, for 30 s | Look at `GET /api/pool` for the reason. Too little capacity: raise `max_replicas`, lower per-key `max_concurrent`, or move batch work to the `batch` class |
| `tunnel_down` | critical | The tunnel is enabled and cloudflared is not running, has no edge connection, or a hostname failed its reachability check, for 60 s | See [Tunnel down](#tunnel-down) |
| `auth_failures` | warning | 20 failed sign-ins plus rejected keys and sessions in 5 minutes | `GET /api/audit` shows who and from where. A misconfigured client, or someone guessing. Lockout and per-address limits are already acting; block the address at the firewall or tunnel if it persists |
| `owner_no_recovery_email` | warning | An owner has no verified recovery email while `settings.auth.require_owner_email` is on | Set up [outgoing mail](#outgoing-mail), then add the address under Settings → Account (or at the next sign-in). Until then a forgotten password needs `moonpie-server reset-password` on the machine |
| `owner_no_totp` | warning | An enabled owner has no two-factor sign-in while a `full` listener is published (`settings.network.public_urls` is not empty) | Turn it on under Settings → Account; consider `settings.auth.require_totp: "owners"`, or map the public hostname to `public-api` / `studio:*` only ([SECURITY](SECURITY.md#what-the-tunnel-can-reach)) |
| `recovery_flood` | warning | An account reached the daily ceiling of recovery codes (6 in 24 hours without a password change); one finding per account id | Nothing more is sent to it for the day. `GET /api/audit?action=auth.recover_requested` shows the addresses; block them at the firewall or tunnel if it goes on |
| `sensor_stale` | warning | A collector has had no fresh data for 60 s | The message names the collector. `gpu`: is `nvidia-smi` working? `power`: is `moonpie-sensors` running (`systemctl status moonpie-sensors`)? |
| `event_loop_stalled` | critical | The server's event loop was blocked for more than 2 s in the last 10 minutes: every request, sign-in and stream waited | The server log has a line "the event loop was blocked" with `stall_ms` and the time; the requests and agent tool calls of that moment are the suspects (a slow regular expression, a very large body). Report it as a bug with the log lines. To have systemd restart a server that stays frozen, see `deploy/systemd/README.md` (watchdog) |
| `security_owner_new_address` | warning | Security alerts on (`monitor.alerts.security`): an owner signed in from an address not among their last 8; shown for 15 minutes | Was it the owner (new network, phone)? If not: [break-glass](#break-glass) |
| `security_privileged_key` | warning | Security alerts on: an API key was created, or changed, with `admin` or `downloads:publish`; shown for 15 minutes | Check the key under Settings → Keys and who made it in `GET /api/audit?action=key.`; delete it if nobody meant it |
| `security_danger_setting` | warning | Security alerts on: a settings change turned on a setting marked dangerous; shown for 15 minutes | `GET /api/audit?action=settings.update` names who and which; undo it if unexpected |
| `security_csrf_failures` | warning | Security alerts on: 10 or more requests refused for a missing or wrong CSRF token in 10 minutes | A page on another site may be trying to act through a signed-in browser, or an old tab or script is broken. `GET /api/audit?action=auth.csrf_failed` shows the addresses |
| `thermal_throttled_despite_governor` | critical | A GPU reports a thermal slowdown while the thermal governor runs, for 20 s | The governor reached its lowest limit or the room is too hot. Lower the profile, check the chassis fans, consider a louder BIOS fan profile. See [Thermals](#thermals-fans-and-quiet-hours) |
| `thermal_gpu_over_target` | warning | A GPU is more than 1 °C over the active profile's target for 5 minutes | As above, earlier. Raise `governor.min_power_w` only if you prefer the card's own slowdown |
| `fan_failed` | critical | The BMC reports a fan that is not OK, at 0 %, or the fans are no longer fully redundant | The GPUs depend on the chassis fans: drain the GPUs (`POST /api/pool/gpus/{n}/drain`) or switch to the quiet profile, and replace the fan. `ipmitool sdr type Fan` shows which |
| `thermal_helper_down` | warning | `moonpie-thermal` was running and its state is gone, old or untrusted, for 60 s | `systemctl status moonpie-thermal`. The cards are back at 185 W meanwhile; nothing guards temperatures |

## Break-glass

When an account, a key or the machine may be in someone else's hands. Do the steps in order; each is audited.

1. **Cut outside access.** Stop the tunnel: Settings → Network → Stop, `POST /api/tunnel/stop` with an admin key from
   the machine, or (server unresponsive) stop the service: `systemctl --user stop moonpie-server`. Without a
   tunnel only this machine and your LAN can reach the listeners.
2. **End every session and disable every key**, from the machine (works with the server running or stopped):

   ```sh
   moonpie-server revoke-access --sessions --keys
   # or only one user's sessions:  moonpie-server revoke-access --sessions --username alice
   ```

   Disabled keys stay listed; turn on or rotate (Settings → Keys → Rotate) the ones you still need, one by one.
3. **Passwords and second factors.** `moonpie-server reset-password --username <owner>` for every owner (turns
   TOTP off unless `--keep-totp`; enrol a new authenticator afterwards), then let other users reset theirs. Remove
   passkeys you do not recognise under Settings → Account → Passkeys.
4. **Rotate the tunnel token**: in the Cloudflare dashboard (Zero Trust → Networks → Tunnels → your tunnel →
   Refresh token, or delete and recreate the tunnel), then store the new one with `moonpie-setup network` (or
   write it to `secrets/tunnel-token`, mode 0600) and start the tunnel again. A locally managed tunnel
   (`settings.tunnel.config_file`): `cloudflared tunnel delete` / `create` and a new credentials file.
5. **Rotate the SMTP password** at your mail provider, then `moonpie-server mail-password` (or Settings → Mail).
6. **The master key** (`secrets/master.key`) seals the TOTP secrets, the SMTP password, project MCP server
   settings, webhook signing secrets, job callback secrets and the watchdog push topic, and keys the hashes of
   backup codes and email codes; API key and session hashes do not depend on it. If the data directory itself was
   copied: take a backup, stop the server, move `secrets/master.key` away, start it (a new key is made), then set
   again what it sealed: every user's TOTP and backup codes (`reset-password`, then enrol again), the SMTP password,
   webhook secrets (rotate each webhook), MCP server settings of projects, the watchdog push topic. Rotate
   upstream API keys (`secrets/upstream-*`) and the Hugging Face token (`secrets/hf-token`) at their providers.
   Backups made with `include_secrets=1` contain the old key: treat them as exposed.
7. **Read the audit log** (`GET /api/audit`, Settings → Audit, or table `audit_log` in `db/moonpie.sqlite`, read
   only). Look for: `auth.login` with `new_address`, `auth.login_failed` and `auth.lockout` bursts by address,
   `key.create` / `key.update` with `admin` or `downloads:publish`, `settings.update` with `danger`,
   `auth.passkey_register`, `auth.totp_disable`, `auth.email_verified` (a changed recovery address),
   `system.backup` with secrets, `system.restore`, `cli.*` entries you did not run, `auth.csrf_failed`. The server
   log (`logs/server.log`) has the request lines with addresses.
8. **Check what runs**: Settings → Schedules, webhooks, agent projects with `bypass`, MCP servers, `ss -ltnp` for
   listeners, and `crontab -l` / `systemctl --user list-units` for anything outside Moon-Pie.
9. Bring access back one piece at a time: tunnel, then keys, with [security alerts](#alerts)
   (`monitor.alerts.security`) and `settings.auth.new_address_notice` on.

## Common failures

### A model is unhealthy, or will not load

Symptoms: 503 `model_unavailable` with a reason; jobs fail with the reason; `GET /api/pool` shows the model's
health; alert `service_crash_loop` may fire.

1. Read the reason: `GET /api/pool` → `models[]` (health) and `decisions[]`.
2. Read the child's log: `$MOONPIE_HOME/logs/<id>.log` (`GET /api/services` gives the exact `log_file`).
3. Usual causes: a weight file is missing or the path is wrong (`moonpie-server doctor`,
   `POST /api/models/{id}/verify`); the Python environment of the worker is missing a package
   (**Models → Health → Run check**, or `<python_env>/bin/python workers/<id>/worker.py --self-check`); not enough VRAM because something foreign
   holds it (`gpus[].vram_foreign_mb`); `vram_mb` set too low, so two models were placed together and one ran
   out of memory; not enough host RAM.
4. After the fix: `POST /api/pool/models/{id}/load` clears the unhealthy mark and loads it. Without that the
   pool retries by itself after `pool.load_retry.unhealthy_retry_s` (30 minutes).

While a model backs off after a failed load, its jobs show `retrying <model> in N s after a failed load` and it
avoids the GPU of the failure for `pool.load_retry.avoid_gpu_s` (10 minutes).

### 503 `queue_full` and `queue_timeout`

`queue_full`: more than `settings.queue.max_length` (512) requests wait for one model. `queue_timeout`: a request
waited longer than `settings.queue.max_wait_s` for its class (300 s interactive, 900 s standard, a day for
batch).

Look at `GET /api/llm` (`queues[]`: waiting by class, free slots, the entries) and `GET /api/pool`
(`waiting_reason`). Either the model is not running (see above), or there is more traffic than slots: raise
`max_replicas` or `parallel`, give heavy clients a `max_concurrent`, or send bulk work through `/v1/batches`.

### 429s

Read the message; it names the limit.

| Message says | Limit | Where to change it |
|---|---|---|
| `this key is limited to N requests per minute` | The key's `rpm` (or `tpm`) | `PATCH /api/keys/{id}` |
| A quota | `monthly_token_quota` or `daily_job_quota` | `PATCH /api/keys/{id}`; the monthly quota resets at the start of the month (UTC), the daily one at 00:00 UTC |
| `the image queue is full` | `generators.max_active` | `PATCH /api/settings` |
| `too many requests from this address`, `too many failed credentials from this address` | `settings.limits.ip_rpm`, `settings.limits.ip_auth_failures_per_min` | `PATCH /api/settings` |
| `the server is at its global request limit` | `settings.limits.global_rpm` | `PATCH /api/settings` |
| Too many sign-in attempts / the account is locked | Sign-in throttle, lockout | Wait `settings.auth.lockout_s`; a restart clears lockouts |
| `too many streams are open with this credential (limit N); close one and try again` | `settings.limits.streams_per_credential` (32) | `PATCH /api/settings`; see below |
| `too many streams are open from this address (limit N); close one and try again` | `settings.limits.streams_per_ip` (64) | `PATCH /api/settings`; see below |

`Retry-After` says how long to wait. Behind a tunnel or proxy every client must appear with its own address:
the server believes `CF-Connecting-IP` / `X-Forwarded-For` only from a loopback peer. If all clients share one
address (a proxy that does not forward it), the per-address limit hits everyone at once.

**A 429 when opening a stream.** Long-lived connections are counted: the monitor stream, pool events, model
download events, session and fleet events, job events, and the two WebSockets (agent session, project
workspace). One API key or signed-in user may hold `settings.limits.streams_per_credential` of them open (32),
one client address `settings.limits.streams_per_ip` (64; an IPv6 /64 counts as one address). The refusal comes
before the stream opens: 429 `rate_limited` with `Retry-After: 5`; for a WebSocket it is a plain HTTP 429
instead of the upgrade. It does not mean too many requests: it means too many streams are **open**. Usual
causes: a client that reconnects without closing the old stream, many browser tabs or desktop windows under one
sign-in, many users behind one address. Close streams, or raise the setting (`0` = unlimited). Both settings
apply at once. LLM streaming responses and avatar turn streams are not counted.

### Tunnel down

1. `curl -s $MOONPIE_URL/api/tunnel -H "Authorization: Bearer $ADMIN_KEY"` → `enabled`, `token_present`,
   `service` (the child's state), `connections`.
2. `token_present: false`: write the tunnel token to `$MOONPIE_HOME/secrets/tunnel-token` (mode 600), then
   `POST /api/tunnel/start`.
3. The child is failing: read `$MOONPIE_HOME/logs/cloudflared.log` (the id is in `GET /api/services`). Is the
   `cloudflared` binary found (`settings.tunnel.binary`)? Is the machine online?
4. Running with `connections: 0`: an outage between the machine and Cloudflare; it reconnects by itself.
5. Connected, but a hostname does not answer: the ingress rules are managed in the Cloudflare dashboard, not
   here. `GET /api/tunnel/routes` shows what cloudflared was told. Each hostname must point at the port of the
   right listener.

The tunnel is a child of the server, not of a model: loading or unloading models never touches it.

### Sandbox unavailable

Symptoms: agents have no `bash` tool; commands are refused with a message that says how to fix it; creating a
project from git answers 503. `GET /api/agents/info` shows `"backend": "unavailable"`.

Fix: install bubblewrap (`sudo apt install bubblewrap`) and make sure unprivileged user namespaces work (on
Ubuntu 24.04 and later the packaged AppArmor profile for `bwrap` provides this). Restart is not needed for new
sessions, but the probe runs once per configuration, so restart the server if the state does not change. For
network `egress` the sandbox also needs `/usr/bin/python3`; for memory limits, a systemd user session
(`"cgroup_limits": true` in the info). Do not reach for `agents.allow_unsandboxed`: it removes all isolation.

### A worker crashed

The job is run again on a fresh worker, `generators.max_attempts` (2) times in all, then fails with
`worker_crashed`. The crash counts as a load failure for back-off. Read `$MOONPIE_HOME/logs/<id>.log`. Out of
memory on the GPU: check what else was on the card (`GET /api/pool/switches` around that time) and the model's
`vram_mb`. Killed by the kernel for host RAM: `dmesg`, `host.ram_available_mb`, `pool.host_ram_reserve_mb`.

### Disk full

Alert `disk_low` comes first. Where space goes:

| Directory | Grows with | Remedy |
|---|---|---|
| `outputs/` | Every generated file; succeeded jobs are kept for ever by default | `generators.retention.succeeded_days`; delete jobs (`DELETE /v1/jobs/{id}`, `DELETE /v1/images`) |
| `projects/`, `projects-trash/` | Agent workspaces; deleted ones stay `agents.projects.trash_retention_days` (7) | Delete projects; quotas per project |
| `db/` | Request log and usage (`moonpie.sqlite`), metrics (`metrics.sqlite`), `*.before-restore-*` copies | `settings.logging.retention_days`, `monitor.retention.*`; delete old `before-restore` files |
| `logs/` | Bounded: 20 MB x 5 per child | |
| `models/` | Weights | Remove models you do not serve |

A full disk makes the database fail writes: free space first, then restart.

### The RAM gate blocks video

Symptom: a video job stays `queued` with `waiting_reason` `host RAM: only N MiB available; video needs 62000 MiB
(plus 4096 MiB kept free)`.

The video worker pins its weights in host RAM. The scheduler will not start it unless available RAM minus its
need stays above `pool.host_ram_reserve_mb`. Ways out, in order of preference:

1. Wait: parked models release their RAM after `pool.park_ttl_s`.
   Pinned model copies (`/dev/shm/moonpie-preload`) are released for it on their own unless
   `preload.pin.when_tight` is `keep` ([Model memory and preloading](#model-memory-and-preloading)).
2. Free RAM now: unpin and unload models you do not need (`POST /api/pool/models/{id}/unload`), or lower
   `park_ttl_s`.
3. Turn `park` off for big models on a host with little RAM.
4. Lower `host_ram_reserve_mb` only if you know what else runs on the host. Too low and the kernel's OOM killer
   picks a victim.

### Requests fail with 502

`upstream_error`: the model server answered with an error or went away. For a managed model, read its child log.
For an `external` model the server assumes the upstream is healthy: a dead upstream shows up only as 502 on
requests, not in `/api/llm`. Check the upstream itself.

### The web UI shows the setup page again, or setup cannot be reached

`GET /api/setup/status` answers `{setup_complete, allowed, token_required}`. While setup is not complete, every
setup call needs the one-time **setup token** in the header `X-MoonPie-Setup-Token`, from every client, the
machine itself included; an owner session does not replace it. The token is the content of
`$MOONPIE_HOME/secrets/setup-token` (mode 600). The file is created at the first start, is never written to the
log (the start log names its path), and is removed when setup completes. Without the right token the answer is
403 with a message that names the file; after setup the setup routes answer 404.

```sh
cat $MOONPIE_HOME/secrets/setup-token      # paste it into the setup page
```

On a headless machine skip the page: `moonpie-server create-owner --username owner` creates the owner and
completes setup without the token.

### Locked out?

Work down this list; each step needs less than the one after it.

1. **Forgot the password, a recovery email is verified.** On the sign-in page choose *Forgot password?*, enter the
   user name or the address, and enter the 8-character code from the email (`XXXX-XXXX`, any case) (or open its link) with a new password. If
   the account has two-step sign-in, the page also asks for a code from the authenticator app or one of the backup
   codes: the mailbox alone never resets such an account. The answer to the first step is the same whether or not
   the account exists; if no email arrives within a few minutes, check the spam folder, then
   `GET /api/mail` (`last.error`) or the audit log (`auth.recover_requested`, `auth.recover_code_sent`) as another
   owner or with an admin key.
2. **Lost the authenticator, still know the password.** Sign in and, at the code step, choose *Use a backup code
   instead*. Then turn two-factor off and on again under Settings → Account (new secret, new backup codes).
3. **Locked out after too many wrong passwords** (429 `locked_out`): wait `settings.auth.lockout_s` (15 minutes),
   or sign in from an address you have signed in from before (it is counted on its own). A restart clears the
   counters.
4. **Nothing left** (no password, no recovery email, or two-step sign-in with neither the app nor a backup code):
   on the machine, as the service user,

   ```sh
   moonpie-server reset-password --username owner      # asks for a new password twice
   ```

   It sets that password (to be replaced at the next sign-in), turns two-factor sign-in and its backup codes off
   (`--keep-totp` leaves them), ends every session of the user, voids pending email codes and writes
   `cli.reset_password` to the audit log. The running server sees the change at once; there is nothing to restart.
   Then sign in, choose your own password, and turn two-factor on again.

An owner may also set a new password for another user under Settings → Security (`POST
/api/auth/users/:id/password`); that user must change it at their next sign-in.

### Outgoing mail

Recovery and verification codes go out by email. Set it up under Settings → Mail (or in `settings.mail` and with
`moonpie-server mail-password`), then press *Send test email* (or run `moonpie-server mail-test --to you@example.com`).

The Mail page has a step-by-step guide for Gmail, Microsoft 365 and other providers, with links to the provider's
pages (for Gmail: 2-Step Verification, then myaccount.google.com/apppasswords, which Google no longer lists on its
Security page), a button that fills `base_url` with the address the page is open at, and what the common errors mean.

| Provider | `host` | `port` / `secure` | `username` / `from` | Password |
|---|---|---|---|---|
| Gmail | `smtp.gmail.com` | 587 / `starttls` (or 465 / `tls`) | the Gmail address; `from` must be it or one of its aliases | an *app password* (needs 2-Step Verification; myaccount.google.com/apppasswords). The normal password does not work |
| Microsoft 365 | `smtp.office365.com` | 587 / `starttls` | the mailbox address; `from` must be it (or an address it may send as) | the mailbox password, or an app password with MFA. *Authenticated SMTP* must be enabled for the mailbox (Microsoft 365 admin center → user → Mail → Manage email apps), and security defaults may block it |
| Your own server or relay | its name | 587 / `starttls`, 465 / `tls`, or 25 / `none` (same machine only) | as the server wants; empty `username` = no AUTH | as the server wants |

Set `base_url` to the address people open Moon-Pie at (`https://ai.example.com`): links in emails point there, and
without it recovery emails carry only the code. `GET /api/mail` (or the Mail page) shows what is missing and the
SMTP server's reason for the last failure. While mail is not set up, owners can postpone the recovery-email step,
and the Monitor shows `owner_no_recovery_email`.

## The release gate

`scripts/release-check.sh` is the one command that says whether a checkout is fit to deploy. It builds every
package, type-checks every package, checks the syntax of shell, JavaScript, Python and JSON files, runs the
documentation checks, validates the production config, and runs every test suite. Details and the step list:
[DEVELOPMENT.md](DEVELOPMENT.md#the-release-gate).

- It starts and stops no service, needs no network, loads no model and uses no GPU. The whole run takes about
  ten minutes by the script's own estimate.
- Its build steps rewrite the `dist` directories in place. A server that runs from the same checkout serves
  those files; `--skip build` leaves them alone (and then writes no marker).
- Exit code 0: everything passed. 1: something failed. 2: wrong usage.
- **The tests-green marker.** After a full run in which every step passed, it writes
  `$MOONPIE_HOME/install/tests-green`: two lines, the git commit and a hash of the source tree (the output of
  `scripts/tree-fingerprint.sh`). It is not written with `--only`, `--skip` or `--no-marker`, or
  if the tree changed during the run. If a run fails and the marker on disk vouches for exactly this code, the
  marker is removed.
- **A deployment preflight can check it.** A deploy script can run `scripts/tree-fingerprint.sh` on the code it
  is about to switch to and compare both lines with the marker: a missing marker, or one written for other code,
  means the gate has not passed for that code.

The gate was not run for this page.

## Known problems

Found while writing this page; they are code issues, not operator errors.

- Changing `monitor.nvidia_smi` through `PATCH /api/settings` does not stop or restart the running `nvidia-smi`
  loops: the collector is built once at start. Restart the server after changing it.
- `PATCH /api/pool` and `PATCH /api/pool/models/{id}` write schema defaults for the fields a request leaves
  out ([GPU-POOL.md](GPU-POOL.md#tunables)).
- A staged restore is applied by any `moonpie-server` command that opens the data directory, not only by a
  server start ([Restore](#restore)).
- An interrupted model download does not resume by itself after a restart.
- An external LLM upstream that is down is not shown as unhealthy.
