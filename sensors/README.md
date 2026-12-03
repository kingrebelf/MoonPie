# moonpie-sensors

The optional root helper of the Moon-Pie monitor. It replaces the legacy `ai3d-power-monitor.service`
(`power_monitor.py`), keeping only the part that needs root: reading the wall power meter and the CPU energy
counters. Everything else the old script did (GPU sampling, host memory, switch statistics, the lifetime ledger)
now lives in `moonpie-server`, which runs unprivileged.

Without this helper the server still works: it reports GPU board power only and says so
(`power.basis: "gpus"` in the snapshot).

## What it reads

| Source | How | Every |
|---|---|---|
| Wall power (AC input), plus the BMC's own average, minimum and maximum | `ipmitool dcmi power reading` | sample (5 s) |
| CPU package and DRAM power per socket | `/sys/class/powercap/intel-rapl:*/energy_uj`, with counter wrap handled through `max_energy_range_uj` | sample (5 s) |
| Per-PSU output | `ipmitool sdr type "Power Supply"` | 12 samples (60 s) |
| Chassis fans | `ipmitool sdr type Fan` | 12 samples |
| Board temperatures | `ipmitool sdr type Temperature` | 12 samples |

The three sensor-record reads take 4 to 9 seconds each on the HPE iLO this was written on (18 s together), so
they run in a background thread and never delay the power loop. A second slow read is never started while one is
still running.

Each source fails on its own. No `ipmitool`, no BMC, an AMD CPU, a permission error: that source gets
`"status": "unavailable"` or `"error"` with a note, and the others carry on. After three failed power readings in a
row the BMC is asked less often (every 60 s rising to 5 min), so a host without a working BMC costs nothing.

## The file

One JSON document, written to a temporary file in the same directory and renamed over the target, so a reader
never sees half of it. Mode 0644; nothing in it is secret. This is real output from the 4 x V100 host
(`--once`, trimmed to two fans and three temperatures):

```json
{
  "schema": 1,
  "helper": "moonpie-sensors",
  "version": "1.0",
  "time": 1795423199.9992313,
  "started": 1795423180.7770383,
  "interval_s": 5.0,
  "wall": {
    "status": "ok", "source": "BMC power meter (IPMI DCMI, AC input)", "note": null, "time": 1795423199.9983063,
    "watts": 459, "min_w": 351, "max_w": 566, "avg_w": 402, "period_s": 300
  },
  "rapl": {
    "status": "ok", "source": "Intel RAPL energy counters (powercap)", "note": null, "time": 1795423199.9992018,
    "packages": { "0": { "watts": 56.3, "energy_j": 61.8 }, "1": { "watts": 58.7, "energy_j": 64.4 } },
    "dram":     { "0": { "watts": 14.6, "energy_j": 16.0 }, "1": { "watts": 13.6, "energy_j": 15.0 } },
    "cpu_w": 115.0, "dram_w": 28.2
  },
  "psus": {
    "status": "ok", "source": "BMC sensor records (Power Supply)", "note": null, "time": 1795423184.6184962,
    "units": [ { "psu": 1, "output_w": 6.0, "status": "ok" }, { "psu": 2, "output_w": 255.0, "status": "ok" } ]
  },
  "fans": {
    "status": "ok", "source": "BMC sensor records (Fan)", "note": null, "time": 1795423193.2225528,
    "units": [ { "name": "Fan 1", "pct": 36.85, "rpm": null }, { "name": "Fan 2", "pct": 36.85, "rpm": null } ]
  },
  "temps": {
    "status": "ok", "source": "BMC sensor records (Temperature)", "note": null, "time": 1795423198.8021364,
    "units": [ { "name": "01-Inlet Ambient", "temp_c": 22.0 }, { "name": "02-CPU 1", "temp_c": 40.0 }, { "name": "03-CPU 2", "temp_c": 40.0 } ]
  },
  "energy": { "wall_kwh": 0.0, "since": 1795423180.7770383 }
}
```

Field notes:

- `status` is `ok`, `unavailable` (the source does not exist on this machine) or `error` (it exists but the read
  failed; `note` says why). Every section has its own `time`: the server drops a section older than
  `monitor.sensors_stale_s` (30 s; three minutes for PSUs and fans) and ignores the whole file once its top-level
  `time` is that old.
- `rapl.packages` and `rapl.dram` are keyed by socket. `watts` is the average since the previous sample (null on
  the very first one); `energy_j` is joules counted since the helper started.
- `energy.wall_kwh` is wall energy since the helper started. It is not kept across restarts: the lifetime energy
  ledger belongs to the server.
- The server reads `wall`, `rapl`, `psus` and `fans` today; the thermal module (Settings → Thermals and fans) reads
  `fans` and `temps`.
- Since 1.1 each fan has `status` (`ok`, the BMC's code such as `cr` or `nr`, or `absent`) and `fans.redundancy`
  holds the BMC's redundancy text (`Fully Redundant` on this iLO). 1.0 dropped a fan whose record was not `ok`, so a
  dead fan simply disappeared; the `fan_failed` alert needs 1.1 to see it (reinstall the script, restart the unit).

## Run it by hand

```sh
sudo python3 -I sensors/moonpie-sensors.py --once --output /tmp/moonpie-sensors-test/sensors.json   # one sample (about 20 s)
sudo python3 -I sensors/moonpie-sensors.py --output /run/moonpie-sensors/sensors.json                # loop
```

| Flag | Meaning |
|---|---|
| `--output FILE` | where to write (default `/run/moonpie-sensors/sensors.json`, or `$MOONPIE_SENSORS_OUTPUT`). The directory must exist |
| `--interval S` | seconds between samples (default 5) |
| `--slow-every N` | read PSUs, fans and temperatures every N samples (default 12) |
| `--once` | take one complete sample (two counter reads one second apart, and all slow sensors), write it, exit |
| `--no-ipmi`, `--no-rapl`, `--no-temps` | leave a source out |
| `--ipmitool PATH` | use this `ipmitool` instead of the one in `/usr/sbin:/usr/bin:/sbin:/bin` |

It needs Python 3.9 or newer and nothing outside the standard library.

## Install as a service

`moonpie-sensors.service` is a template; the installer does this (nothing here was installed on the live host):

```sh
sudo install -D -m 0755 sensors/moonpie-sensors.py /usr/local/lib/moonpie/moonpie-sensors.py
sudo install -D -m 0644 sensors/README.md          /usr/local/lib/moonpie/README.md
sudo install -m 0644 sensors/moonpie-sensors.service /etc/systemd/system/moonpie-sensors.service
sudo systemctl daemon-reload && sudo systemctl enable --now moonpie-sensors
```

The unit writes to `/run/moonpie-sensors/sensors.json`. The server looks for `<MOONPIE_HOME>/state/sensors.json`
first and then for that path, so no server setting is needed; `monitor.sensors_file` names another place.

At cutover, stop and disable `ai3d-power-monitor.service` first: two readers of the BMC are harmless but pointless.

### Why it runs as root, and what it cannot do

`/dev/ipmi0` and the RAPL `energy_uj` files are readable by root only (the latter since the PLATYPUS fix), so the
process has uid 0. That is all it has:

| Setting | Effect |
|---|---|
| `CapabilityBoundingSet=` (empty), `NoNewPrivileges=yes` | no capability at all: it reads those files as their owner, not through a privilege |
| `ProtectSystem=strict`, `ReadWritePaths=/run/moonpie-sensors`, `RuntimeDirectory=moonpie-sensors` | the whole file system is read-only except its own tmpfs directory |
| `ProtectHome=yes`, `PrivateTmp=yes` | no home directories, a private `/tmp` |
| `PrivateNetwork=yes`, `RestrictAddressFamilies=AF_UNIX`, `IPAddressDeny=any` | no network: the BMC is reached through the local device, never over LAN |
| `DevicePolicy=closed`, `DeviceAllow=char-ipmidev rw` | the only device node is the IPMI one |
| `SystemCallFilter=@system-service` minus `@privileged @resources`, `MemoryDenyWriteExecute=yes`, `RestrictNamespaces=yes`, `LockPersonality=yes` | a narrow system call surface |
| `ProtectKernelModules`, `ProtectKernelLogs`, `ProtectKernelTunables`, `ProtectControlGroups`, `ProtectClock`, `ProtectHostname`, `ProtectProc=invisible` | no kernel knobs, no view of other processes |
| `MemoryMax=64M`, `TasksMax=16`, `Nice=10` | it cannot grow or get in the way |
| `python3 -I` | isolated mode: no `PYTHON*` variables, no user site-packages, the script's directory is not on the module path |

In the script itself: `ipmitool` is run without a shell, with a fixed argument list, a fixed environment and a
timeout; the temporary file is opened with `O_EXCL | O_NOFOLLOW`; there is no network code and no input other than
its command line.

What was checked on the live host, and what was not: the script was run once as root with every capability dropped
(`capsh --drop=all --caps=`) and read the wall meter, RAPL, PSUs, fans and temperatures, which is where the sample
above comes from. The unit file passes `systemd-analyze verify`. The unit was not started, so the sandbox settings
as a set (in particular `DeviceAllow=char-ipmidev` and the system call filter with `ipmitool`) are untested: run
`systemctl status moonpie-sensors` and look at the file after installing, and loosen the one setting the journal
names if a read fails.

# moonpie-thermal

The GPU thermal governor: a sibling root helper that sets each GPU's power limit from its temperature (the feedback
loop the chassis fans do not have on the ML350 Gen9), and reads and stages the BIOS fan profile `ThermalConfig`.
What it does, why, and how it was simulated: [docs/OPERATIONS.md](../docs/OPERATIONS.md#thermals-fans-and-quiet-hours).

| File | |
|---|---|
| `moonpie-thermal.py` | the helper (standard library only, Python 3.9+) |
| `moonpie-thermal.service` | the unit template: root with CAP_SYS_ADMIN only, no network, NVIDIA and iLO devices only |
| `test_moonpie_thermal.py` | governor against a simulated thermal plant, fail-safes, requests, parsers |
| `fixtures/` | outputs captured read-only on the 4 x V100 host (see its README) |

```sh
nice -n 19 python3 -I sensors/test_moonpie_thermal.py              # the tests (about 2 s)
python3 -I sensors/moonpie-thermal.py --once --workdir /tmp/mpt     # read the GPUs once and print the state; changes nothing
```

| Flag | Meaning |
|---|---|
| `--socket`, `--state`, `--workdir` | control socket, state file (world-readable, atomic), persisted profile and ilorest cache |
| `--allow-user NAME` | a user besides root allowed on the socket (the user `moonpie-server` runs as); repeatable |
| `--interval S` | seconds between governor ticks (2) |
| `--min-w`, `--max-w` | hard per-card range (100, 250) |
| `--max-total-w` | hard maximum of the sum of all limits (740 = 4 x 185 W) |
| `--restore-w` | every card gets this when the helper stops (185, as `gpu-power-cap.service`) |
| `--failsafe-w` | a card that cannot be read gets this, or stays lower (150) |
| `--min-target-c`, `--max-target-c` | range of the target temperature (60, 83) |
| `--ilorest PATH` | the HPE ilorest binary, with `ilorest_chif.so` beside it; without it the BIOS profile is unavailable |
| `--bios-read-at-start` | read `ThermalConfig` once at start (about a minute) |
| `--allow-reboot` | honour an explicit, confirmed reboot request to apply a staged BIOS change. Off by default |
| `--restore-only` | set every card to `--restore-w` and exit (the unit's `ExecStopPost`) |
| `--once` | read once, print the state, exit; changes nothing |

Protocol: one JSON object per line on the socket, one answer per line. `{"op":"status"}`,
`{"op":"set_profile","profile":{name, governor, power_cap_w, target_c, memory_target_c, min_power_w, power_budget_w,
slew_down_w, slew_up_w, hysteresis_c}}` (all fields required, unknown ones refused, values clamped to the flags
above), `{"op":"bios_read"}`, `{"op":"bios_stage","value":"OptimalCooling"|"IncreasedCooling"|"MaxCooling"}`,
`{"op":"bios_unstage"}`, `{"op":"reboot","confirm":"reboot"}` (only with `--allow-reboot` and a pending change).
The caller's uid is checked with SO_PEERCRED.

Not done on the live host: the unit has not been installed or started, and no power limit has been changed by it.
`--once` was run as an ordinary user (it only reads).
