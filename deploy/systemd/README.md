# systemd unit templates

`moonpie-setup` renders these into real unit files (step 8 of the wizard, or `moonpie-setup render-units --out DIR`).
It shows the result and a diff against what is installed, and installs only when you confirm.

| Template | Becomes | Use it when |
|---|---|---|
| `moonpie-server.user.service.tmpl` | `~/.config/systemd/user/moonpie-server.service` | Moon-Pie runs as your own user. Needs `loginctl enable-linger <user>` to start at boot. This is the default |
| `moonpie-server.system.service.tmpl` | `/etc/systemd/system/moonpie-server.service` | Moon-Pie runs as a dedicated user (`moonpie`). Stricter sandbox: read-only file system outside its data |

The optional root helper for wall power and CPU power has its own unit, `sensors/moonpie-sensors.service`
(see [sensors/README.md](../../sensors/README.md)).

## Placeholders

| Placeholder | Value |
|---|---|
| `{{USER}}`, `{{GROUP}}`, `{{USER_HOME}}` | the service user, its primary group and home directory |
| `{{HOME}}` | the data directory (`MOONPIE_HOME`) |
| `{{REPO}}` | the Moon-Pie checkout |
| `{{NODE}}` | absolute path of the `node` binary (22.5 or newer) |
| `{{PATH}}` | `PATH` for the service: the directory of `node`, then the system directories |
| `{{RW_PATHS}}` | system unit only: the data directory, the worker runtime directory, the Hugging Face cache, and any model directory outside them that a worker writes to |
| `{{PROTECT_HOME}}` | system unit only: `yes` when nothing Moon-Pie needs is under `/home`, else `read-only` |

## What the units do, and why

- **One unit, one process tree.** llama-server, the model workers and cloudflared are children of the server, never
  units of their own. `KillMode=mixed` sends SIGTERM to the server only, so it can drain requests and stop its
  children in order; after `TimeoutStopSec` systemd kills whatever is left in the control group. A GPU worker can
  not outlive the server and hold VRAM.
- **`OOMPolicy=continue`.** The video worker sets `oom_score_adj` to 1000 so the kernel kills it first when RAM runs
  out. With the default policy systemd would then stop the whole service.
- **`Restart=on-failure`** with a start limit (5 starts in 5 minutes), so a broken config does not loop for ever.
  The owner's "Restart server" in the web UI (off by default, `settings.server.allow_ui_restart`) relies on it: the
  server exits with code 75 and systemd starts it again. With `Restart=no` the UI offers only the command.
- **`NoNewPrivileges=yes`** in both. The agent sandbox (bubblewrap) was checked to work under it:
  `setpriv --no-new-privs bwrap --unshare-user --unshare-pid --ro-bind / / --dev /dev --proc /proc true`.
- **`ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`** only in the system unit. In a user unit they need a private
  user namespace, which gets in the way of the GPU device nodes and of nested bubblewrap.

## Optional: restart a frozen server (systemd watchdog)

The server measures its own event loop (the Monitor's `server.event_loop_delay_ms` and the `event_loop_stalled`
alert), but a loop that stays blocked cannot report anything. To have systemd restart it, add to `[Service]`:

```ini
WatchdogSec=60
NotifyAccess=all
```

With `WatchdogSec` set, systemd passes `WATCHDOG_USEC` and `NOTIFY_SOCKET`; the server then runs
`systemd-notify WATCHDOG=1` every half interval from its event loop (`apps/server/src/util/loop-watchdog.ts`). If
the loop is blocked for the whole interval, no ping arrives and systemd restarts the service (`Restart=on-failure`
covers a watchdog kill). `NotifyAccess=all` is needed because the ping comes from the short-lived `systemd-notify`
helper, not the main process. The templates leave this out: try it on your machine first (`systemctl show -p
WatchdogTimestamp moonpie-server` should move forward every half interval) and keep the interval well above the
longest legitimate pause (a start-up migration, a large backup) so the watchdog never kills a busy but healthy
server.

## Status

The templates render and pass `systemd-analyze verify` (run by the installer's tests where systemd is available).
They were **not** installed or started on the machine they were written on (a live server). After the first real
start, check `systemctl status moonpie-server` and the journal; if a sandbox setting blocks something, the journal
names the path or system call, and that one setting can be loosened.

Agent command limits (`MemoryMax`, `TasksMax`, `CPUQuota` per sandboxed command) need a systemd **user** session of
the service user. A user unit has one. A system unit with a dedicated user has one only when lingering is enabled
for that user (`loginctl enable-linger moonpie`); without it the sandbox still works but has no memory limit.
