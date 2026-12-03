#!/usr/bin/env python3
"""moonpie-sensors: the small root helper of the Moon-Pie monitor.

It reads what only root can read and writes it to one world-readable JSON file that `moonpie-server` picks up:

  * wall power from the BMC's power meter (`ipmitool dcmi power reading`: AC input, plus the BMC's own
    average / minimum / maximum over its sampling period);
  * CPU package and DRAM power from the Intel RAPL energy counters under /sys/class/powercap (counter wrap handled);
  * per-PSU output, chassis fans and board temperatures from the BMC sensor records, on a slower cycle because
    reading them takes seconds.

Standard library only. No network, no arguments that reach a shell, nothing secret in the output. A source that is
missing or broken is reported with a status and a note; it never stops the others.

Usage:
  moonpie-sensors.py --output /run/moonpie-sensors/sensors.json            # run forever
  moonpie-sensors.py --once --output /tmp/sensors.json                     # one sample, then exit
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

VERSION = "1.1"
SCHEMA = 1
RAPL_ROOT = Path("/sys/class/powercap")
# A minimal, fixed environment for ipmitool: nothing inherited decides which binary runs or what it prints.
CHILD_ENV = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C", "LANG": "C"}


def run(cmd: list[str], timeout: float) -> tuple[str, str | None]:
    """Run a command without a shell. Returns (stdout, error); never raises."""
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False, env=CHILD_ENV, stdin=subprocess.DEVNULL)
    except FileNotFoundError:
        return "", "not installed"
    except subprocess.TimeoutExpired:
        return "", f"timed out after {timeout:g} s"
    except OSError as error:
        return "", str(error)
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout).strip().splitlines()
        return proc.stdout, (detail[0][:200] if detail else f"exit {proc.returncode}")
    return proc.stdout, None


def section(status: str, source: str, note: str | None = None, **fields) -> dict:
    return {"status": status, "source": source, "note": note, "time": time.time(), **fields}


# ---------------------------------------------------------------------------------------------------- wall power
DCMI_FIELDS = (
    ("watts", r"Instantaneous power reading:\s+(\d+)"),
    ("min_w", r"Minimum during sampling period:\s+(\d+)"),
    ("max_w", r"Maximum during sampling period:\s+(\d+)"),
    ("avg_w", r"Average power reading over sample period:\s+(\d+)"),
    ("period_s", r"Sampling period:\s+0*(\d+) Seconds"),
)


def parse_dcmi(text: str) -> dict:
    out = {}
    for key, pattern in DCMI_FIELDS:
        match = re.search(pattern, text)
        if match:
            out[key] = int(match.group(1))
    return out


def parse_fans(text: str) -> tuple[list[dict], str | None]:
    """`ipmitool sdr type Fan` -> fan units and the redundancy text ("Fully Redundant" on HPE iLO).

    Each unit has `status`: `ok`, the BMC's status code (`cr`, `nr`, `ns`, ...) when the fan's own record is not ok,
    or `absent` when its presence record says so. A failed fan therefore stays in the list instead of disappearing.
    """
    units: dict[str, dict] = {}
    redundancy = None
    for line in text.splitlines():
        cols = [c.strip() for c in line.split("|")]
        if len(cols) < 5:
            continue
        if cols[0] == "Fans":
            redundancy = cols[4] or None
            continue
        name = re.sub(r"\s+(DutyCycle|Presence)$", "", cols[0])
        is_presence = cols[0].endswith("Presence")
        is_base = name == cols[0]
        if is_presence:
            if name in units or re.match(r"Fan\s*\d+$", name):
                unit = units.setdefault(name, {"name": name, "pct": None, "rpm": None, "status": "ok"})
                if "absent" in cols[4].lower():
                    unit["status"] = "absent"
            continue
        if cols[2] != "ok":
            if is_base and re.match(r"Fan\s*\d+$", name):
                unit = units.setdefault(name, {"name": name, "pct": None, "rpm": None, "status": "ok"})
                unit["status"] = cols[2]
            continue
        pct = re.match(r"(\d+(?:\.\d+)?) percent", cols[4])
        rpm = re.match(r"(\d+(?:\.\d+)?) RPM", cols[4])
        if pct or rpm:
            unit = units.setdefault(name, {"name": name, "pct": None, "rpm": None, "status": "ok"})
            if pct:
                unit["pct"] = float(pct.group(1))
            if rpm:
                unit["rpm"] = float(rpm.group(1))
    return list(units.values()), redundancy


class Ipmi:
    """All BMC reads. After repeated failures a command is tried less often, so a host without a BMC costs nothing."""

    SOURCE = "BMC power meter (IPMI DCMI, AC input)"

    def __init__(self, binary: str | None):
        self.binary = binary
        self.failures = 0
        self.skip_until = 0.0

    def available(self) -> bool:
        return bool(self.binary)

    def wall(self) -> dict:
        if not self.binary:
            return section("unavailable", self.SOURCE, "ipmitool is not installed")
        if time.monotonic() < self.skip_until:
            return section("error", self.SOURCE, "backing off after repeated failures")
        text, error = run([self.binary, "dcmi", "power", "reading"], 8.0)
        fields = parse_dcmi(text)
        if error or "watts" not in fields:
            self.failures += 1
            if self.failures >= 3:
                self.skip_until = time.monotonic() + min(300.0, 20.0 * self.failures)
            return section("error", self.SOURCE, error or "no power reading in the answer (DCMI power not supported?)")
        self.failures = 0
        return section("ok", self.SOURCE, **fields)

    def psus(self) -> dict:
        source = "BMC sensor records (Power Supply)"
        text, error = run([self.binary, "sdr", "type", "Power Supply"], 20.0)
        units = []
        for line in text.splitlines():
            match = re.match(r"\s*PS\s*(\d+) Output\s*\|[^|]*\|\s*(\w+)\s*\|[^|]*\|\s*(\d+(?:\.\d+)?) Watts", line)
            if match:
                units.append({"psu": int(match.group(1)), "output_w": float(match.group(3)), "status": match.group(2)})
        if not units:
            return section("error" if error else "unavailable", source, error or "no PSU output sensors", units=[])
        return section("ok", source, units=units)

    def fans(self) -> dict:
        source = "BMC sensor records (Fan)"
        text, error = run([self.binary, "sdr", "type", "Fan"], 20.0)
        units, redundancy = parse_fans(text)
        if not units:
            return section("error" if error else "unavailable", source, error or "no fan sensors", units=[])
        return section("ok", source, units=units, redundancy=redundancy)

    def temps(self) -> dict:
        source = "BMC sensor records (Temperature)"
        text, error = run([self.binary, "sdr", "type", "Temperature"], 30.0)
        units = []
        for line in text.splitlines():
            cols = [c.strip() for c in line.split("|")]
            match = re.match(r"(-?\d+(?:\.\d+)?) degrees C", cols[4]) if len(cols) >= 5 else None
            if match and cols[2] == "ok":
                units.append({"name": cols[0], "temp_c": float(match.group(1))})
        if not units:
            return section("error" if error else "unavailable", source, error or "no temperature sensors", units=[])
        return section("ok", source, units=units)


# ---------------------------------------------------------------------------------------------------------- RAPL
class Rapl:
    """Intel RAPL zones: `intel-rapl:N` is a package, `intel-rapl:N:M` a sub-zone (`dram`, `core`, `uncore`)."""

    SOURCE = "Intel RAPL energy counters (powercap)"

    def __init__(self, root: Path = RAPL_ROOT):
        self.zones = []
        self.note = None
        for zone in sorted(root.glob("intel-rapl:*")):
            try:
                name = (zone / "name").read_text().strip()
                span = int((zone / "max_energy_range_uj").read_text())
            except (OSError, ValueError):
                continue
            parts = zone.name.split(":")
            if not name.startswith("package") and name != "dram":
                continue  # core / uncore are parts of the package already counted
            self.zones.append({"file": zone / "energy_uj", "kind": "package" if name.startswith("package") else "dram",
                               "socket": parts[1], "span": span, "last": None, "joules": 0.0})
        if not self.zones:
            self.note = "no intel-rapl zones under /sys/class/powercap (not an Intel CPU, or the module is not loaded)"

    def read(self) -> dict:
        if not self.zones:
            return section("unavailable", self.SOURCE, self.note, packages={}, dram={}, cpu_w=None, dram_w=None)
        now = time.monotonic()
        out = {"package": {}, "dram": {}}
        denied = 0
        for zone in self.zones:
            try:
                energy = int(zone["file"].read_text())
            except PermissionError:
                denied += 1
                continue
            except (OSError, ValueError):
                continue
            watts = None
            if zone["last"] is not None and now > zone["last"][0]:
                delta = energy - zone["last"][1]
                if delta < 0:  # the counter wrapped at max_energy_range_uj
                    delta += zone["span"]
                zone["joules"] += delta / 1e6
                watts = round(delta / 1e6 / (now - zone["last"][0]), 1)
            zone["last"] = (now, energy)
            out[zone["kind"]][zone["socket"]] = {"watts": watts, "energy_j": round(zone["joules"], 1)}
        if denied == len(self.zones):
            return section("error", self.SOURCE, "permission denied reading energy_uj (run as root)", packages={}, dram={}, cpu_w=None, dram_w=None)

        def total(zones: dict):
            values = [z["watts"] for z in zones.values() if z["watts"] is not None]
            return round(sum(values), 1) if values else None

        return section("ok", self.SOURCE, packages=out["package"], dram=out["dram"], cpu_w=total(out["package"]), dram_w=total(out["dram"]))


# -------------------------------------------------------------------------------------------------------- output
def write_atomic(path: Path, doc: dict) -> None:
    """Write beside the target and rename over it, so a reader never sees half a file.
    The temp file is created with O_EXCL | O_NOFOLLOW: a symlink planted in the directory is not followed."""
    data = json.dumps(doc, separators=(",", ":")).encode("utf-8")
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    try:
        os.unlink(tmp)
    except FileNotFoundError:
        pass
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
    try:
        os.write(fd, data)
        os.fchmod(fd, 0o644)
    finally:
        os.close(fd)
    os.replace(tmp, path)


class Sampler:
    def __init__(self, args: argparse.Namespace):
        self.args = args
        binary = None if args.no_ipmi else (args.ipmitool if args.ipmitool and os.path.exists(args.ipmitool) else shutil.which(args.ipmitool or "ipmitool", path=CHILD_ENV["PATH"]))
        self.ipmi = Ipmi(binary)
        self.rapl = None if args.no_rapl else Rapl()
        self.started = time.time()
        self.slow = {"psus": None, "fans": None, "temps": None}
        self.slow_thread: threading.Thread | None = None
        self.energy_kwh = 0.0
        self.last_wall: tuple[float, float] | None = None

    def read_slow(self) -> None:
        """PSU, fan and temperature records take several seconds: read them apart from the power loop."""
        if not self.ipmi.available():
            note = "IPMI disabled" if self.args.no_ipmi else "ipmitool is not installed"
            self.slow = {key: section("unavailable", "BMC sensor records", note, units=[]) for key in self.slow}
            return
        self.slow["psus"] = self.ipmi.psus()
        self.slow["fans"] = self.ipmi.fans()
        if not self.args.no_temps:
            self.slow["temps"] = self.ipmi.temps()
        else:
            self.slow["temps"] = section("unavailable", "BMC sensor records (Temperature)", "disabled with --no-temps", units=[])

    def start_slow(self) -> None:
        if self.slow_thread and self.slow_thread.is_alive():
            return  # the previous slow read is still running: never two at once
        self.slow_thread = threading.Thread(target=self.read_slow, name="slow-sensors", daemon=True)
        self.slow_thread.start()

    def sample(self) -> dict:
        wall = self.ipmi.wall() if not self.args.no_ipmi else section("unavailable", Ipmi.SOURCE, "IPMI disabled with --no-ipmi")
        rapl = self.rapl.read() if self.rapl else section("unavailable", Rapl.SOURCE, "RAPL disabled with --no-rapl", packages={}, dram={}, cpu_w=None, dram_w=None)
        now = time.monotonic()
        if wall["status"] == "ok":
            if self.last_wall and 0 < now - self.last_wall[0] <= self.args.interval * 4:
                self.energy_kwh += self.last_wall[1] * (now - self.last_wall[0]) / 3.6e6
            self.last_wall = (now, float(wall["watts"]))
        else:
            self.last_wall = None
        empty = section("unavailable", "BMC sensor records", "not read yet", units=[])
        return {
            "schema": SCHEMA,
            "helper": "moonpie-sensors",
            "version": VERSION,
            "time": time.time(),
            "started": self.started,
            "interval_s": self.args.interval,
            "wall": wall,
            "rapl": rapl,
            "psus": self.slow["psus"] or empty,
            "fans": self.slow["fans"] or empty,
            "temps": self.slow["temps"] or empty,
            # Wall energy since this helper started (not kept across restarts; the server keeps the ledger).
            "energy": {"wall_kwh": round(self.energy_kwh, 6), "since": self.started},
        }


def main() -> int:
    parser = argparse.ArgumentParser(description="Write wall power, RAPL power and BMC sensor readings to a JSON file.")
    parser.add_argument("--output", default=os.environ.get("MOONPIE_SENSORS_OUTPUT", "/run/moonpie-sensors/sensors.json"), help="file to write (default: %(default)s)")
    parser.add_argument("--interval", type=float, default=5.0, help="seconds between samples (default: 5)")
    parser.add_argument("--slow-every", type=int, default=12, help="read PSUs, fans and temperatures every N samples (default: 12)")
    parser.add_argument("--once", action="store_true", help="take one complete sample, write it, and exit")
    parser.add_argument("--ipmitool", default=None, help="path of ipmitool (default: searched in /usr/sbin:/usr/bin:/sbin:/bin)")
    parser.add_argument("--no-ipmi", action="store_true", help="do not use the BMC at all")
    parser.add_argument("--no-rapl", action="store_true", help="do not read RAPL counters")
    parser.add_argument("--no-temps", action="store_true", help="skip BMC temperature records (the slowest read)")
    parser.add_argument("--version", action="version", version=f"moonpie-sensors {VERSION}")
    args = parser.parse_args()
    if not 1.0 <= args.interval <= 3600.0:
        parser.error("--interval must be between 1 and 3600 seconds")
    if args.slow_every < 1:
        parser.error("--slow-every must be at least 1")
    output = Path(args.output)
    if not output.parent.is_dir():
        print(f"moonpie-sensors: the directory {output.parent} does not exist", file=sys.stderr)
        return 2

    sampler = Sampler(args)
    if args.once:
        # Power needs two counter readings: take them a second apart, and wait for the slow sensors.
        sampler.read_slow()
        sampler.sample()
        time.sleep(1.0)
        write_atomic(output, sampler.sample())
        return 0

    stop = threading.Event()
    for signum in (signal.SIGTERM, signal.SIGINT):
        signal.signal(signum, lambda *_: stop.set())
    tick = 0
    failures = 0
    while not stop.is_set():
        began = time.monotonic()
        if tick % args.slow_every == 0:
            sampler.start_slow()
        try:
            write_atomic(output, sampler.sample())
            failures = 0
        except OSError as error:
            failures += 1
            if failures in (1, 10, 100):
                print(f"moonpie-sensors: cannot write {output}: {error}", file=sys.stderr)
        tick += 1
        stop.wait(max(0.5, args.interval - (time.monotonic() - began)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
