#!/usr/bin/env python3
"""moonpie-thermal: the GPU thermal governor of Moon-Pie (a small root helper).

The chassis fans of an HPE ML350 Gen9 are driven by iLO, which has no sensor in the PCIe slots: the fans never react
to GPU temperature, and iLO 4 offers no supported way to set a fan speed live. What *can* be set live is each GPU's
power limit (NVML, `nvidia-smi -pl`; the NVIDIA driver allows it to CAP_SYS_ADMIN only). This helper closes the loop
from that side:

  * every `--interval` seconds it reads each GPU's core and memory temperature, power draw and limit;
  * a per-GPU PI controller lowers the power limit as the card approaches the profile's target temperature and raises
    it again, slowly, once the card is cooler than the target minus a hysteresis band;
  * limits stay within [min, ceiling], where the ceiling is the profile's power cap, the card's hardware range, the
    helper's own hard maximum (`--max-w`) and a share of the GPU power budget (`--max-total-w`): the sum of all limits
    never exceeds the budget, so the power supplies are never asked for more than the old fixed 185 W caps allowed;
  * fail-safe: when a card cannot be read it gets `--failsafe-w`; when the helper exits (signal or error), every card
    is put back to `--restore-w` (the same 185 W `gpu-power-cap.service` sets at boot). The unit file also runs
    `--restore-only` after the process has gone, whatever the reason.

It also reads and stages (never applies, never reboots unless started with `--allow-reboot` *and* asked to) the HPE
BIOS option `ThermalConfig`, the only fan control this server has, through `ilorest` against the local iLO.

Moon-Pie talks to it through a Unix socket (`--socket`): one JSON object per line in, one per line out. The caller's
user id is checked with SO_PEERCRED: root and the users named by `--allow-user` only. State is published to a
world-readable JSON file (`--state`) written atomically. Every request is validated and clamped to the limits given on
this command line, which only root can change: Moon-Pie can choose *within* them, never beyond.

Standard library only; Python 3.9 or newer. No network, no shell, fixed argument lists, a fixed environment.
"""
from __future__ import annotations

import argparse
import json
import os
import pwd
import queue
import re
import selectors
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path

VERSION = "1.0"
SCHEMA = 1
PROFILE_NAMES = ("quiet", "balanced", "performance")
# Exactly the values of the HPE Gen9 BIOS attribute registry (HpBiosAttributeRegistryP92.1.1.40) for ThermalConfig.
BIOS_VALUES = ("OptimalCooling", "IncreasedCooling", "MaxCooling")
BIOS_CURRENT_PATH = "/redfish/v1/systems/1/bios/"
BIOS_SETTINGS_PATH = "/redfish/v1/systems/1/bios/settings/"
CHILD_ENV = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C", "LANG": "C", "HOME": "/nonexistent"}
MAX_REQUEST = 16 * 1024

# --------------------------------------------------------------------------------------------------- nvidia-smi
QUERY_FIELDS = (
    "index", "uuid", "name", "temperature.gpu", "temperature.memory", "power.draw", "enforced.power.limit",
    "power.default_limit", "power.min_limit", "power.max_limit", "utilization.gpu", "clocks_event_reasons.active",
    "clocks.sm", "clocks.max.sm",
)
REASON_BITS = (
    (0x1, "gpu_idle"),
    (0x2, "applications_clocks_setting"),
    (0x4, "sw_power_cap"),
    (0x8, "hw_slowdown"),
    (0x10, "sync_boost"),
    (0x20, "sw_thermal_slowdown"),
    (0x40, "hw_thermal_slowdown"),
    (0x80, "hw_power_brake_slowdown"),
    (0x100, "display_clock_setting"),
)
THERMAL_REASONS = ("sw_thermal_slowdown", "hw_thermal_slowdown")


def run(cmd: list[str], timeout: float, cwd: str | None = None) -> tuple[str, str | None]:
    """Run a command without a shell. Returns (stdout, error); never raises."""
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False, env=CHILD_ENV, stdin=subprocess.DEVNULL, cwd=cwd)
    except FileNotFoundError:
        return "", "not installed"
    except subprocess.TimeoutExpired:
        return "", f"timed out after {timeout:g} s"
    except OSError as error:
        return "", str(error)
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout).strip().splitlines()
        return proc.stdout, (detail[-1][:300] if detail else f"exit {proc.returncode}")
    return proc.stdout, None


def _num(text: str) -> float | None:
    text = text.strip()
    if not text or text.startswith("[") or text in ("N/A", "Not Supported", "[N/A]"):
        return None
    try:
        return float(text)
    except ValueError:
        return None


def decode_reasons(text: str) -> list[str]:
    try:
        mask = int(text.strip(), 16)
    except ValueError:
        return []
    return [name for bit, name in REASON_BITS if mask & bit]


def parse_smi(text: str) -> list[dict]:
    """`nvidia-smi --query-gpu=<QUERY_FIELDS> --format=csv,noheader,nounits` -> one dict per GPU."""
    gpus = []
    for line in text.splitlines():
        cols = [c.strip() for c in line.split(",")]
        if len(cols) != len(QUERY_FIELDS) or not cols[0].isdigit():
            continue
        row = dict(zip(QUERY_FIELDS, cols))
        gpus.append({
            "index": int(row["index"]),
            "uuid": row["uuid"],
            "name": row["name"],
            "temp_c": _num(row["temperature.gpu"]),
            "mem_temp_c": _num(row["temperature.memory"]),
            "power_w": _num(row["power.draw"]),
            "limit_w": _num(row["enforced.power.limit"]),
            "default_w": _num(row["power.default_limit"]),
            "hw_min_w": _num(row["power.min_limit"]),
            "hw_max_w": _num(row["power.max_limit"]),
            "util_pct": _num(row["utilization.gpu"]),
            "reasons": decode_reasons(row["clocks_event_reasons.active"]),
            "sm_clock_mhz": _num(row["clocks.sm"]),
            "sm_clock_max_mhz": _num(row["clocks.max.sm"]),
        })
    return gpus


class NvidiaSmi:
    """Reads and power-limit writes through `nvidia-smi`. Replaced by a fake in the tests."""

    def __init__(self, binary: str):
        self.binary = binary

    def read(self) -> tuple[list[dict], str | None]:
        text, error = run([self.binary, f"--query-gpu={','.join(QUERY_FIELDS)}", "--format=csv,noheader,nounits"], 15.0)
        gpus = parse_smi(text)
        if not gpus:
            return [], error or "nvidia-smi listed no GPU"
        return gpus, None

    def set_limit(self, index: int, watts: int) -> str | None:
        _, error = run([self.binary, "-i", str(int(index)), "-pl", str(int(watts))], 15.0)
        return error


# ----------------------------------------------------------------------------------------------------- ilorest
def strip_ilorest(text: str) -> str:
    """Drop ilorest's status lines (`[200] The operation completed successfully.`, `Discovering data...Done`)."""
    lines = [ln for ln in text.splitlines() if not re.match(r"^\s*(\[\d{3}\]|Discovering data|iLOrest :|Copyright|-{10,})", ln)]
    return "\n".join(lines).strip()


def parse_ilorest_json(text: str) -> dict | None:
    body = strip_ilorest(text)
    start = body.find("{")
    if start < 0:
        return None
    try:
        doc = json.loads(body[start:])
    except ValueError:
        return None
    return doc if isinstance(doc, dict) else None


def parse_ilorest_get(text: str, attribute: str) -> str | None:
    """`ilorest get ThermalConfig --select Bios.` prints `ThermalConfig=IncreasedCooling`."""
    match = re.search(rf"^\s*{re.escape(attribute)}=(\S+)\s*$", text, re.M)
    return match.group(1) if match else None


class Ilorest:
    """Exactly one BIOS setting, ThermalConfig, through `ilorest` and the local iLO (CHIF). Nothing else."""

    def __init__(self, binary: str | None, workdir: str):
        self.binary = binary
        self.workdir = workdir

    def _base(self) -> list[str]:
        return [str(self.binary), "--nologo", "--cache-dir", os.path.join(self.workdir, "cache"), "--logdir", os.path.join(self.workdir, "logs")]

    def _cwd(self) -> str | None:
        # The HPE build looks for ilorest_chif.so in the current directory: run next to the binary.
        return os.path.dirname(str(self.binary)) or None

    def read(self) -> dict:
        """-> {current, pending, error}."""
        if not self.binary:
            return {"current": None, "pending": None, "error": "ilorest is not installed"}
        out_cur, err_cur = run([*self._base(), "rawget", BIOS_CURRENT_PATH], 180.0, cwd=self._cwd())
        cur = parse_ilorest_json(out_cur)
        if err_cur or not cur or "ThermalConfig" not in cur:
            return {"current": None, "pending": None, "error": err_cur or "no ThermalConfig in the BIOS answer"}
        out_set, err_set = run([*self._base(), "rawget", BIOS_SETTINGS_PATH], 180.0, cwd=self._cwd())
        pend = parse_ilorest_json(out_set)
        current = str(cur["ThermalConfig"])
        if err_set or not pend:
            return {"current": current, "pending": None, "error": err_set or "the pending BIOS settings could not be read"}
        staged = pend.get("ThermalConfig")
        return {"current": current, "pending": str(staged) if staged is not None and staged != current else None, "error": None}

    def stage(self, value: str) -> str | None:
        if value not in BIOS_VALUES:
            return f"{value!r} is not a ThermalConfig value"
        if not self.binary:
            return "ilorest is not installed"
        patch = os.path.join(self.workdir, "thermalconfig-patch.json")
        _write_private(patch, json.dumps({BIOS_SETTINGS_PATH: {"ThermalConfig": value}}))
        _, error = run([*self._base(), "rawpatch", patch], 180.0, cwd=self._cwd())
        return error


def _write_private(path: str, text: str) -> None:
    tmp = f"{path}.{os.getpid()}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        os.write(fd, text.encode())
    finally:
        os.close(fd)
    os.replace(tmp, path)


def write_atomic(path: str, doc: dict, mode: int = 0o644) -> None:
    tmp = f"{path}.{os.getpid()}.tmp"
    try:
        os.unlink(tmp)
    except FileNotFoundError:
        pass
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    try:
        os.write(fd, (json.dumps(doc, separators=(",", ":")) + "\n").encode())
        os.fchmod(fd, mode)
    finally:
        os.close(fd)
    os.replace(tmp, path)


# ------------------------------------------------------------------------------------------------------ limits
class Limits:
    """The helper's hard limits: its command line, which only root controls. Every request is clamped to them."""

    def __init__(self, min_w=100, max_w=250, max_total_w=740, restore_w=185, failsafe_w=150, min_target_c=60.0, max_target_c=83.0, allow_reboot=False):
        self.min_w = int(min_w)
        self.max_w = int(max_w)
        self.max_total_w = int(max_total_w)
        self.restore_w = int(restore_w)
        self.failsafe_w = int(failsafe_w)
        self.min_target_c = float(min_target_c)
        self.max_target_c = float(max_target_c)
        self.allow_reboot = bool(allow_reboot)
        if not (self.min_w <= self.failsafe_w <= self.max_w and self.min_w <= self.restore_w <= self.max_w):
            raise ValueError("need min_w <= failsafe_w, restore_w <= max_w")
        if self.min_target_c > self.max_target_c:
            raise ValueError("need min_target_c <= max_target_c")

    def as_dict(self) -> dict:
        return {
            "min_w": self.min_w, "max_w": self.max_w, "max_total_w": self.max_total_w, "restore_w": self.restore_w, "failsafe_w": self.failsafe_w,
            "min_target_c": self.min_target_c, "max_target_c": self.max_target_c, "allow_reboot": self.allow_reboot,
        }


PROFILE_KEYS = {
    "name": str, "governor": bool, "power_cap_w": (int, float), "target_c": (int, float), "memory_target_c": (int, float),
    "min_power_w": (int, float), "power_budget_w": (int, float), "slew_down_w": (int, float), "slew_up_w": (int, float), "hysteresis_c": (int, float),
}


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def validate_profile(raw: object, limits: Limits) -> dict:
    """A request's profile -> a profile within `limits`. Raises ValueError for anything malformed."""
    if not isinstance(raw, dict):
        raise ValueError("profile must be an object")
    unknown = set(raw) - set(PROFILE_KEYS)
    if unknown:
        raise ValueError(f"unknown profile fields: {', '.join(sorted(unknown))}")
    missing = set(PROFILE_KEYS) - set(raw)
    if missing:
        raise ValueError(f"missing profile fields: {', '.join(sorted(missing))}")
    for key, kind in PROFILE_KEYS.items():
        value = raw[key]
        if kind is bool:
            if not isinstance(value, bool):
                raise ValueError(f"{key} must be true or false")
        elif isinstance(value, bool) or not isinstance(value, kind):
            raise ValueError(f"{key} has the wrong type")
        if kind is not str and kind is not bool and (value != value or abs(value) > 1e6):
            raise ValueError(f"{key} is out of range")
    if raw["name"] not in PROFILE_NAMES:
        raise ValueError("unknown profile name")
    min_power = int(_clamp(raw["min_power_w"], limits.min_w, limits.max_w))
    return {
        "name": raw["name"],
        "governor": raw["governor"],
        "power_cap_w": int(_clamp(raw["power_cap_w"], max(min_power, limits.min_w), limits.max_w)),
        "target_c": float(_clamp(raw["target_c"], limits.min_target_c, limits.max_target_c)),
        "memory_target_c": float(_clamp(raw["memory_target_c"], limits.min_target_c, 85.0)),
        "min_power_w": min_power,
        "power_budget_w": int(_clamp(raw["power_budget_w"], limits.min_w, limits.max_total_w)),
        "slew_down_w": float(_clamp(raw["slew_down_w"], 1, 50)),
        "slew_up_w": float(_clamp(raw["slew_up_w"], 1, 25)),
        "hysteresis_c": float(_clamp(raw["hysteresis_c"], 0.5, 6)),
    }


def default_profile(limits: Limits) -> dict:
    """What the helper governs with before Moon-Pie has said anything: today's caps, target 78 °C."""
    return validate_profile({
        "name": "balanced", "governor": True, "power_cap_w": limits.restore_w, "target_c": min(78.0, limits.max_target_c), "memory_target_c": 82.0,
        "min_power_w": max(110, limits.min_w), "power_budget_w": limits.max_total_w, "slew_down_w": 12, "slew_up_w": 4, "hysteresis_c": 2,
    }, limits)


# ---------------------------------------------------------------------------------------------------- governor
class Governor:
    """Per-GPU PI controllers on temperature, a shared power budget, slew limits and fail-safes. Pure: no I/O.

    `step(readings, now)` returns the new limit of every GPU it wants changed; the caller applies them in the order
    given (decreases first, so the sum of limits never exceeds the budget even between two writes).

    The controller works in velocity form on the error e = max(T - target, Tmem - memory_target):
        dP = -(Kp * (e - e_prev) + Ki * dt * e')
    where e' is e above the target and (e + hysteresis) below the band, and 0 inside it; dP is never positive while
    the card is hot nor negative while it is cool, then limited to the slew rates and clamped to [min, ceiling].
    Kp and Ki come from an IMC tuning of a first-order model of a passively cooled V100 in this case
    (about 0.26 °C per watt, time constant about 90 s) for a closed-loop time constant of about 60 s.
    """

    KP = 10.0         # W per °C of change in (predicted) error
    KI = 0.15         # W per °C per second
    LOOKAHEAD_S = 30.0  # how far ahead a rising temperature is extrapolated
    SLOPE_WINDOW_S = 30.0  # the slope is a least-squares fit over this window (readings are whole degrees)
    SLOPE_DEADBAND = 0.02  # °C/s (1.2 °C a minute): slower rises are not extrapolated
    IDLE_UTIL = 5.0   # %: below this and below IDLE_POWER the card is idle
    IDLE_POWER = 70.0
    IDLE_SHARE_W = 130  # what an idle card keeps when the budget must be shared
    FAIL_AFTER = 2      # consecutive failed reads of a card before it gets the fail-safe limit
    LOG_STEP_W = 5.0    # a limit change is logged once it has moved this far since the last logged value

    def __init__(self, limits: Limits, profile: dict):
        self.limits = limits
        self.profile = profile
        self.ctl: dict[int, dict] = {}

    def set_profile(self, profile: dict) -> None:
        self.profile = profile

    # -- allocation -------------------------------------------------------------------------------------------
    def card_cap(self, gpu: dict) -> int:
        hw_min = gpu.get("hw_min_w") or self.limits.min_w
        hw_max = gpu.get("hw_max_w") or self.limits.max_w
        low = max(self.limits.min_w, hw_min, self.profile["min_power_w"])
        return int(_clamp(self.profile["power_cap_w"], low, min(self.limits.max_w, hw_max)))

    def card_floor(self, gpu: dict) -> int:
        hw_min = gpu.get("hw_min_w") or self.limits.min_w
        return int(max(self.limits.min_w, hw_min, min(self.profile["min_power_w"], self.card_cap(gpu))))

    def is_idle(self, gpu: dict) -> bool:
        util = gpu.get("util_pct")
        power = gpu.get("power_w")
        return util is not None and power is not None and util < self.IDLE_UTIL and power < self.IDLE_POWER

    def allocate(self, gpus: list[dict]) -> dict[int, int]:
        """Each card's ceiling: its cap while the caps fit the budget; else idle cards keep a modest share and busy
        cards split the rest evenly (water-filling), never below their floor."""
        budget = min(self.profile["power_budget_w"], self.limits.max_total_w)
        caps = {g["index"]: self.card_cap(g) for g in gpus}
        floors = {g["index"]: self.card_floor(g) for g in gpus}
        if sum(caps.values()) <= budget:
            return caps
        demand = {g["index"]: (min(caps[g["index"]], max(floors[g["index"]], self.IDLE_SHARE_W)) if self.is_idle(g) else caps[g["index"]]) for g in gpus}
        alloc = dict(floors)
        left = budget - sum(alloc.values())
        if left <= 0:
            return alloc
        # Water-fill the rest up to each card's demand.
        open_ = [i for i in alloc if demand[i] > alloc[i]]
        while left > 0.5 and open_:
            share = left / len(open_)
            for i in list(open_):
                give = min(share, demand[i] - alloc[i])
                alloc[i] += give
                left -= give
                if demand[i] - alloc[i] <= 0.01:
                    open_.remove(i)
        return {i: int(v) for i, v in alloc.items()}

    # -- control ----------------------------------------------------------------------------------------------
    def _state(self, index: int, limit: float | None) -> dict:
        c = self.ctl.get(index)
        if c is None:
            c = {"limit": limit, "written": None if limit is None else int(limit), "e_prev": None, "over_since": None, "state": "tracking", "fails": 0, "logged": limit, "capped": False}
            self.ctl[index] = c
        return c

    def error(self, gpu: dict, c: dict | None = None, dt: float = 2.0) -> float | None:
        """Predicted temperature minus target, the worse of core and memory. The prediction looks LOOKAHEAD_S ahead
        along a smoothed slope, so the governor starts acting while a card is still heating towards the target
        (a passive card under a sudden full load gains several degrees a minute) instead of after it overshot."""
        t = gpu.get("temp_c")
        if t is None:
            return None
        tm = gpu.get("mem_temp_c")
        worst = max(t - self.profile["target_c"], (tm - self.profile["memory_target_c"]) if tm is not None else -1e9)
        if c is None:
            return worst
        hist = c.setdefault("hist", [])
        now = (hist[-1][0] + dt) if hist else 0.0
        hist.append((now, worst))
        del hist[: max(0, len(hist) - 1 - int(self.SLOPE_WINDOW_S / max(dt, 0.5)))]
        c["slope"] = _slope(hist)
        # Only a clear rise is extrapolated (a 1 °C step of the integer reading is not), and a cooling card is judged by
        # what it is, so limits come back slowly.
        return worst + self.LOOKAHEAD_S * max(0.0, c["slope"] - self.SLOPE_DEADBAND)

    def step(self, gpus: list[dict], now: float, dt: float, failed: set[int] | None = None) -> tuple[list[tuple[int, int, str]], list[dict]]:
        """-> (changes [(gpu, new_limit, why)] decreases first, events to log)."""
        failed = failed or set()
        events: list[dict] = []
        ceilings = self.allocate(gpus)
        wanted: dict[int, tuple[float, str]] = {}
        p = self.profile
        for gpu in gpus:
            i = gpu["index"]
            current = gpu.get("limit_w")
            c = self._state(i, current)
            if c["limit"] is None:
                c["limit"] = current if current is not None else self.limits.restore_w
            ceiling = ceilings[i]
            floor = self.card_floor(gpu)
            e = self.error(gpu, c, dt)
            if i in failed or e is None:
                c["fails"] += 1
                if c["fails"] >= self.FAIL_AFTER:
                    # Conservative: never above the fail-safe limit, and never higher than where the card already is.
                    target = min(self.limits.failsafe_w, ceiling, float(c["limit"]))
                    if c["state"] != "failsafe":
                        events.append({"kind": "failsafe", "gpu": i, "from_w": c["limit"], "to_w": target, "temp_c": gpu.get("temp_c"), "message": f"GPU {i} could not be read; holding it at {target} W"})
                    c["state"] = "failsafe"
                    wanted[i] = (target, "failsafe")
                continue
            if c["fails"] and c["state"] == "failsafe":
                events.append({"kind": "limit", "gpu": i, "from_w": c["limit"], "to_w": c["limit"], "temp_c": gpu.get("temp_c"), "message": f"GPU {i} can be read again; the governor takes over"})
            c["fails"] = 0
            t = gpu.get("temp_c")
            measured = self.error(gpu)
            c["over_since"] = (c["over_since"] or now) if measured is not None and measured > 0 else None
            limit = float(c["limit"])
            if not p["governor"]:
                c["state"] = "fixed"
                c["capped"] = False
                c["e_prev"] = e
                wanted[i] = (ceiling, "fixed cap")
                continue
            idle = self.is_idle(gpu)
            hyst = p["hysteresis_c"]
            e_prev = c["e_prev"] if c["e_prev"] is not None else e
            c["e_prev"] = e
            if e > 0:
                if idle:
                    # A cap does nothing on an idle card; keep it ready for the next job.
                    c["state"] = "idle"
                    new = limit
                else:
                    draw = gpu.get("power_w")
                    # A limit far above the real draw does nothing: start cutting from where the card actually is.
                    if draw is not None and limit > draw + 15:
                        limit = draw + 15
                    # Well over the target (a card that was already hot), the integral acts harder: 1x at 1 °C over,
                    # 6x at 6 °C over, still bounded by the step-down slew rate.
                    boost = 1.0 + max(0.0, e - 1.0)
                    d = -(self.KP * (e - e_prev) + self.KI * boost * dt * e)
                    d = min(0.0, max(-p["slew_down_w"], d))
                    new = limit + d
                    c["state"] = "limiting"
            elif e < -hyst:
                d = -(self.KP * (e - e_prev) + self.KI * dt * (e + hyst))
                if idle:
                    d = max(d, p["slew_up_w"])  # an idle, cool card goes back to its ceiling at the slew rate
                d = max(0.0, min(p["slew_up_w"], d))
                new = limit + d
                c["state"] = "idle" if idle else ("recovering" if new < ceiling - 0.5 else "tracking")
            else:
                new = limit
                c["state"] = "idle" if idle else "holding"
            new = _clamp(new, floor, ceiling)
            c["capped"] = (not idle) and new < ceiling - 1 and (e > -hyst - 1)
            if c["state"] == "holding" and new >= ceiling - 0.5:
                c["state"] = "tracking"
            wanted[i] = (new, c["state"])
        # Apply: decreases first, then increases only as far as the budget allows. The controller keeps fractional
        # watts internally; the driver gets whole watts rounded down, so the written sum never exceeds the budget.
        budget = min(p["power_budget_w"], self.limits.max_total_w)
        current = {g["index"]: float(self.ctl[g["index"]]["limit"]) for g in gpus}
        changes: list[tuple[int, int, str]] = []
        for i in sorted(wanted, key=lambda k: wanted[k][0] - current[k]):
            new, why = wanted[i]
            if new > current[i]:
                headroom = budget - sum(current.values())
                new = min(new, current[i] + max(0.0, headroom))
            c = self.ctl[i]
            c["limit"] = new
            current[i] = new
            whole = int(new)
            if c.get("written") is None:
                c["written"] = int(next((g.get("limit_w") for g in gpus if g["index"] == i), whole) or whole)
            if whole == c["written"]:
                continue
            changes.append((i, whole, why))
            c["written"] = whole
            if why != "failsafe" and (c["logged"] is None or abs(whole - c["logged"]) >= self.LOG_STEP_W):
                gpu = next(g for g in gpus if g["index"] == i)
                events.append({
                    "kind": "limit", "gpu": i, "from_w": c["logged"], "to_w": whole, "temp_c": gpu.get("temp_c"),
                    "message": f"GPU {i} at {_fmt(gpu.get('temp_c'))} °C: limit {_fmt(c['logged'])} -> {whole} W ({why})",
                })
                c["logged"] = whole
        return changes, events

    def over_target_s(self, index: int, now: float) -> float:
        c = self.ctl.get(index)
        return 0.0 if not c or not c["over_since"] else max(0.0, now - c["over_since"])


def _slope(points: list[tuple[float, float]]) -> float:
    """Least-squares slope of (time, value) points; 0 for fewer than three."""
    n = len(points)
    if n < 3:
        return 0.0
    mt = sum(p[0] for p in points) / n
    mv = sum(p[1] for p in points) / n
    den = sum((p[0] - mt) ** 2 for p in points)
    return 0.0 if den == 0 else sum((p[0] - mt) * (p[1] - mv) for p in points) / den


def _fmt(value) -> str:
    return "?" if value is None else f"{value:.0f}"


# ------------------------------------------------------------------------------------------------------ helper
def peer_uid(conn: socket.socket) -> int | None:
    try:
        creds = conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
    except OSError:
        return None
    _pid, uid, _gid = struct.unpack("3i", creds)
    return uid


class Helper:
    def __init__(self, args: argparse.Namespace, smi=None, ilo=None, clock=time.time):
        self.args = args
        self.clock = clock
        self.limits = Limits(args.min_w, args.max_w, args.max_total_w, args.restore_w, args.failsafe_w, args.min_target_c, args.max_target_c, args.allow_reboot)
        self.smi = smi or NvidiaSmi(args.nvidia_smi)
        self.ilo = ilo or Ilorest(args.ilorest, args.workdir)
        self.started = clock()
        self.profile, self.profile_source, self.profile_at = self._load_profile()
        self.gov = Governor(self.limits, self.profile)
        self.gpus: list[dict] = []
        self.status = {"status": "ok", "note": None}
        self.actions: list[dict] = []
        self.seq = 0
        self.touched: set[int] = set()
        self.bios = {"status": "unknown", "current": None, "pending": None, "allowed": list(BIOS_VALUES), "read_at": None, "note": None}
        self.bios_jobs: queue.Queue = queue.Queue()
        self.bios_lock = threading.Lock()
        self.reboot_requested = False
        self.allowed_uids = {0, *self._uids(args.allow_user)}
        self.last_tick = None
        self.stopping = False

    # -- persistence --------------------------------------------------------------------------------------------
    @staticmethod
    def _uids(names: list[str]) -> set[int]:
        out = set()
        for name in names or []:
            try:
                out.add(int(name) if name.isdigit() else pwd.getpwnam(name).pw_uid)
            except KeyError:
                print(f"moonpie-thermal: unknown user {name!r} in --allow-user", file=sys.stderr)
        return out

    def _profile_file(self) -> str:
        return os.path.join(self.args.workdir, "profile.json")

    def _load_profile(self) -> tuple[dict, str, float | None]:
        try:
            with open(self._profile_file(), encoding="utf-8") as fh:
                saved = json.load(fh)
            return validate_profile(saved.get("profile"), self.limits), "persisted", saved.get("received_at")
        except (OSError, ValueError, AttributeError):
            return default_profile(self.limits), "default", None

    def _save_profile(self) -> None:
        try:
            _write_private(self._profile_file(), json.dumps({"profile": self.profile, "received_at": self.profile_at}))
        except OSError as error:
            print(f"moonpie-thermal: could not save the profile: {error}", file=sys.stderr)

    # -- events -------------------------------------------------------------------------------------------------
    def log(self, kind: str, message: str, gpu=None, from_w=None, to_w=None, temp_c=None) -> None:
        self.seq += 1
        self.actions.append({"seq": self.seq, "time": round(self.clock(), 3), "kind": kind, "gpu": gpu, "from_w": from_w, "to_w": to_w, "temp_c": temp_c, "message": message})
        del self.actions[:-300]
        print(f"moonpie-thermal: {message}", flush=True)

    # -- the governor tick --------------------------------------------------------------------------------------
    def tick(self) -> None:
        now = self.clock()
        dt = self.args.interval if self.last_tick is None else max(0.5, min(30.0, now - self.last_tick))
        self.last_tick = now
        gpus, error = self.smi.read()
        if error and not gpus:
            self.status = {"status": "error", "note": f"nvidia-smi: {error}"}
            # Without a reading of any card, put every card we know to the fail-safe limit (once per failure run).
            failed = {g["index"] for g in self.gpus}
            stale = [{**g, "temp_c": None} for g in self.gpus]
            if stale:
                changes, events = self.gov.step(stale, now, dt, failed)
                self._apply(changes, events)
            return
        self.gpus = gpus
        failed = {g["index"] for g in gpus if g.get("temp_c") is None}
        changes, events = self.gov.step(gpus, now, dt, failed)
        self._apply(changes, events)
        bad = [g["index"] for g in gpus if self.gov.ctl.get(g["index"], {}).get("state") == "failsafe"]
        self.status = {"status": "failsafe", "note": f"GPU {', '.join(map(str, bad))} could not be read"} if bad else {"status": "ok" if self.profile["governor"] else "off", "note": None}

    def _apply(self, changes, events) -> None:
        for event in events:
            self.log(event["kind"], event["message"], event.get("gpu"), event.get("from_w"), event.get("to_w"), event.get("temp_c"))
        for index, watts, _why in changes:
            error = self.smi.set_limit(index, watts)
            self.touched.add(index)
            if error:
                self.log("error", f"GPU {index}: setting {watts} W failed: {error}", index, None, watts)
            else:
                for g in self.gpus:
                    if g["index"] == index:
                        g["limit_w"] = float(watts)

    def restore(self, reason: str) -> None:
        """Every card back to --restore-w (the boot-time cap)."""
        gpus = self.gpus
        if not gpus:
            gpus, _ = self.smi.read()
        for gpu in gpus or []:
            error = self.smi.set_limit(gpu["index"], self.limits.restore_w)
            if error:
                print(f"moonpie-thermal: restoring GPU {gpu['index']} failed: {error}", file=sys.stderr, flush=True)
        self.log("restore", f"{reason}: every GPU back to {self.limits.restore_w} W", None, None, self.limits.restore_w)

    # -- requests -----------------------------------------------------------------------------------------------
    def handle(self, raw: bytes, uid: int | None) -> dict:
        if uid is None or uid not in self.allowed_uids:
            return {"ok": False, "error": "not allowed"}
        try:
            request = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return {"ok": False, "error": "send one JSON object per line"}
        if not isinstance(request, dict) or not isinstance(request.get("op"), str):
            return {"ok": False, "error": "a request needs an op"}
        op = request["op"]
        if op == "status":
            return {"ok": True, "state": self.state()}
        if op == "set_profile":
            try:
                profile = validate_profile(request.get("profile"), self.limits)
            except ValueError as error:
                return {"ok": False, "error": str(error)}
            if profile != self.profile:
                old = self.profile
                self.profile = profile
                self.gov.set_profile(profile)
                self.log("profile", f"profile {old['name']} -> {profile['name']}: cap {profile['power_cap_w']} W, target {profile['target_c']:.0f} °C, governor {'on' if profile['governor'] else 'off'}")
            self.profile_source = "request"
            self.profile_at = self.clock()
            self._save_profile()
            return {"ok": True, "profile": self.profile}
        if op == "bios_read":
            self.bios_jobs.put(("read", None))
            return {"ok": True, "queued": True}
        if op == "bios_stage":
            value = request.get("value")
            if value not in BIOS_VALUES:
                return {"ok": False, "error": f"value must be one of {', '.join(BIOS_VALUES)}"}
            self.bios_jobs.put(("stage", value))
            return {"ok": True, "queued": True}
        if op == "bios_unstage":
            with self.bios_lock:
                current = self.bios.get("current")
            if current not in BIOS_VALUES:
                return {"ok": False, "error": "the current BIOS value is not known yet; read it first"}
            self.bios_jobs.put(("stage", current))
            return {"ok": True, "queued": True}
        if op == "reboot":
            if not self.limits.allow_reboot:
                return {"ok": False, "error": "this helper was not started with --allow-reboot"}
            if request.get("confirm") != "reboot":
                return {"ok": False, "error": "confirm must be \"reboot\""}
            with self.bios_lock:
                pending = self.bios.get("pending")
            if not pending:
                return {"ok": False, "error": "no BIOS change is pending; nothing to apply"}
            self.log("bios", f"reboot requested to apply ThermalConfig={pending}")
            self.reboot_requested = True
            return {"ok": True, "rebooting": True}
        return {"ok": False, "error": f"unknown op {op!r}"}

    # -- BIOS worker (ilorest takes tens of seconds; never on the governor's thread) -------------------------------
    def bios_worker(self) -> None:
        while not self.stopping:
            try:
                job, value = self.bios_jobs.get(timeout=1.0)
            except queue.Empty:
                continue
            with self.bios_lock:
                self.bios["status"] = "busy"
            if job == "stage":
                error = self.ilo.stage(value)
                if error:
                    self.log("error", f"staging ThermalConfig={value} failed: {error}")
                else:
                    self.log("bios", f"staged ThermalConfig={value}; it applies at the next reboot")
            result = self.ilo.read()
            with self.bios_lock:
                self.bios.update({
                    "status": "error" if result["error"] and not result["current"] else ("unavailable" if result["error"] == "ilorest is not installed" else "ok"),
                    "current": result["current"] or self.bios.get("current"),
                    "pending": result["pending"],
                    "read_at": round(self.clock(), 3),
                    "note": result["error"],
                })

    # -- state --------------------------------------------------------------------------------------------------
    def state(self) -> dict:
        now = self.clock()
        ceilings = self.gov.allocate(self.gpus) if self.gpus else {}
        gpus = []
        for g in self.gpus:
            c = self.gov.ctl.get(g["index"], {})
            reasons = g.get("reasons") or []
            gpus.append({
                "index": g["index"], "uuid": g["uuid"], "name": g["name"], "temp_c": g.get("temp_c"), "mem_temp_c": g.get("mem_temp_c"),
                "power_w": g.get("power_w"), "limit_w": g.get("limit_w"), "ceiling_w": ceilings.get(g["index"]), "default_w": g.get("default_w"),
                "hw_min_w": g.get("hw_min_w"), "hw_max_w": g.get("hw_max_w"), "util_pct": g.get("util_pct"),
                "sm_clock_mhz": g.get("sm_clock_mhz"), "sm_clock_max_mhz": g.get("sm_clock_max_mhz"),
                "state": c.get("state", "tracking"), "reasons": reasons, "thermal_throttled": any(r in THERMAL_REASONS for r in reasons),
                "over_target_s": round(self.gov.over_target_s(g["index"], now), 1), "capped": bool(c.get("capped")),
            })
        with self.bios_lock:
            bios = dict(self.bios)
        return {
            "schema": SCHEMA, "helper": "moonpie-thermal", "version": VERSION, "time": round(now, 3), "started": round(self.started, 3),
            "interval_s": self.args.interval, "limits": self.limits.as_dict(),
            "profile": {**self.profile, "source": self.profile_source, "received_at": self.profile_at},
            "governor": dict(self.status), "gpus": gpus, "actions": self.actions[-200:], "bios": bios,
        }

    def publish(self) -> None:
        try:
            write_atomic(self.args.state, self.state())
        except OSError as error:
            print(f"moonpie-thermal: could not write {self.args.state}: {error}", file=sys.stderr, flush=True)


def serve(helper: Helper, args: argparse.Namespace) -> int:
    sel = selectors.DefaultSelector()
    try:
        os.unlink(args.socket)
    except FileNotFoundError:
        pass
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(args.socket)
    # Anyone may connect; the peer's uid decides (SO_PEERCRED), so no group setup is needed.
    os.chmod(args.socket, 0o666)
    server.listen(8)
    server.setblocking(False)
    sel.register(server, selectors.EVENT_READ, "accept")
    buffers: dict[socket.socket, tuple[bytearray, float]] = {}

    stop = {"now": False}

    def on_signal(signum, _frame):
        stop["now"] = True

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)
    worker = threading.Thread(target=helper.bios_worker, name="bios", daemon=True)
    worker.start()
    if args.bios_read_at_start:
        helper.bios_jobs.put(("read", None))
    helper.log("start", f"moonpie-thermal {VERSION} started: profile {helper.profile['name']} ({helper.profile_source}), cap {helper.profile['power_cap_w']} W, target {helper.profile['target_c']:.0f} °C")
    next_tick = time.monotonic()
    code = 0
    try:
        while not stop["now"]:
            now = time.monotonic()
            if now >= next_tick:
                helper.tick()
                helper.publish()
                next_tick = now + args.interval
            if helper.reboot_requested:
                helper.restore("reboot")
                helper.publish()
                run(["/usr/bin/systemctl", "reboot"], 30.0)
                helper.reboot_requested = False
            for key, _ in sel.select(timeout=max(0.05, min(1.0, next_tick - time.monotonic()))):
                if key.data == "accept":
                    try:
                        conn, _ = server.accept()
                    except OSError:
                        continue
                    conn.setblocking(False)
                    buffers[conn] = (bytearray(), time.monotonic())
                    sel.register(conn, selectors.EVENT_READ, "conn")
                    continue
                conn = key.fileobj
                buf, since = buffers[conn]
                try:
                    chunk = conn.recv(4096)
                except OSError:
                    chunk = b""
                done = not chunk
                buf.extend(chunk)
                if b"\n" in buf or len(buf) > MAX_REQUEST or done:
                    line = bytes(buf.split(b"\n", 1)[0])
                    if len(buf) > MAX_REQUEST:
                        reply = {"ok": False, "error": "request too large"}
                    elif line.strip():
                        reply = helper.handle(line, peer_uid(conn))
                    else:
                        reply = None
                    if reply is not None:
                        try:
                            conn.setblocking(True)
                            conn.settimeout(2.0)
                            conn.sendall((json.dumps(reply, separators=(",", ":")) + "\n").encode())
                        except OSError:
                            pass
                    sel.unregister(conn)
                    buffers.pop(conn, None)
                    conn.close()
            # Drop connections that sent nothing useful for 5 s.
            for conn, (_buf, since) in list(buffers.items()):
                if time.monotonic() - since > 5:
                    sel.unregister(conn)
                    buffers.pop(conn, None)
                    conn.close()
    except Exception as error:  # noqa: BLE001 - the fail-safe below must run whatever happened
        print(f"moonpie-thermal: stopping after an error: {error!r}", file=sys.stderr, flush=True)
        code = 1
    finally:
        helper.stopping = True
        helper.restore("helper stopping")
        helper.status = {"status": "off", "note": "the helper has stopped; every GPU is back at its configured cap"}
        helper.publish()
        try:
            os.unlink(args.socket)
        except OSError:
            pass
    return code


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Moon-Pie GPU thermal governor (root helper)")
    p.add_argument("--socket", default="/run/moonpie-thermal/control.sock")
    p.add_argument("--state", default="/run/moonpie-thermal/state.json")
    p.add_argument("--workdir", default="/var/lib/moonpie-thermal", help="persisted profile and ilorest cache/logs")
    p.add_argument("--interval", type=float, default=2.0, help="seconds between governor ticks (default 2)")
    p.add_argument("--allow-user", action="append", default=[], help="user (name or uid) allowed on the socket besides root; repeatable")
    p.add_argument("--nvidia-smi", default="/usr/bin/nvidia-smi")
    p.add_argument("--ilorest", default=None, help="HPE ilorest binary (its ilorest_chif.so must sit beside it); none: BIOS profile unavailable")
    p.add_argument("--bios-read-at-start", action="store_true", help="read ThermalConfig once at start (takes about a minute)")
    p.add_argument("--min-w", type=int, default=100)
    p.add_argument("--max-w", type=int, default=250)
    p.add_argument("--max-total-w", type=int, default=740, help="hard maximum of the sum of all GPU limits")
    p.add_argument("--restore-w", type=int, default=185, help="limit every GPU gets when the helper stops")
    p.add_argument("--failsafe-w", type=int, default=150, help="limit of a GPU that cannot be read")
    p.add_argument("--min-target-c", type=float, default=60.0)
    p.add_argument("--max-target-c", type=float, default=83.0)
    p.add_argument("--allow-reboot", action="store_true", help="honour an explicit reboot request (to apply a staged BIOS change)")
    p.add_argument("--restore-only", action="store_true", help="set every GPU to --restore-w and exit (ExecStopPost)")
    p.add_argument("--once", action="store_true", help="read once, print the state, change nothing, exit")
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.restore_only:
        smi = NvidiaSmi(args.nvidia_smi)
        gpus, error = smi.read()
        if error:
            print(f"moonpie-thermal: {error}", file=sys.stderr)
        bad = 0
        for gpu in gpus:
            if smi.set_limit(gpu["index"], args.restore_w):
                bad += 1
        return 1 if bad or error else 0
    os.makedirs(args.workdir, mode=0o700, exist_ok=True)
    for sub in ("cache", "logs"):
        os.makedirs(os.path.join(args.workdir, sub), mode=0o700, exist_ok=True)
    helper = Helper(args)
    if args.once:
        gpus, error = helper.smi.read()
        helper.gpus = gpus
        if error:
            helper.status = {"status": "error", "note": error}
        print(json.dumps(helper.state(), indent=2))
        return 0 if not error else 1
    return serve(helper, args)


if __name__ == "__main__":
    sys.exit(main())
