"""Tests of the root helpers: the GPU thermal governor against a simulated thermal plant, the fail-safes, request
validation, and the parsers against outputs captured on the ML350 Gen9 (sensors/fixtures/).

Run:  nice -n 19 python3 -I -m unittest discover -s sensors -p 'test_*.py' -v
(or:  python3 -I sensors/test_moonpie_thermal.py)
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import math
import os
import random
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
FIX = HERE / "fixtures"


def load(name: str, file: str):
    spec = importlib.util.spec_from_file_location(name, HERE / file)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


T = load("moonpie_thermal", "moonpie-thermal.py")
S = load("moonpie_sensors", "moonpie-sensors.py")


# ------------------------------------------------------------------------------------------------ the plant
class Card:
    """First-order thermal model of a passively cooled Tesla V100 in this chassis.

    dT/dt = (T_inlet_eff + R * P - T) / tau. R and the effective inlet are chosen so that 185 W settles at about 83 °C
    (what the owner sees today under load) and 250 W would settle near 100 °C: the card then slows itself down at
    83 °C, modelled by cutting its draw to 55 % until it is back under 81 °C. Memory runs 2 °C below the core.
    """

    def __init__(self, index: int, ambient: float = 35.0, R: float = 0.26, tau: float = 90.0, temp: float | None = None):
        self.index = index
        self.ambient = ambient
        self.R = R
        self.tau = tau
        self.temp = ambient + 10 if temp is None else temp
        self.limit = 185.0
        self.demand = 0.0  # what the job would draw without a limit (W); 0: idle
        self.throttling = False
        self.work = 0.0     # integral of draw: a proxy for work done

    @property
    def draw(self) -> float:
        if self.demand <= 0:
            return 45.0
        p = min(self.limit, self.demand)
        return p * 0.55 if self.throttling else p

    def advance(self, dt: float) -> None:
        steps = max(1, int(dt / 0.25))
        h = dt / steps
        for _ in range(steps):
            if self.temp >= 83.0:
                self.throttling = True
            elif self.temp < 81.0:
                self.throttling = False
            p = self.draw
            self.work += (p if self.demand > 0 else 0) * h
            self.temp += (self.ambient + self.R * p - self.temp) / self.tau * h

    def reading(self) -> dict:
        reasons = ["sw_thermal_slowdown"] if self.throttling else []
        if self.demand > 0 and not self.throttling and self.demand > self.limit:
            reasons.append("sw_power_cap")
        return {
            "index": self.index, "uuid": f"GPU-sim-{self.index}", "name": "Tesla V100-PCIE-32GB (simulated)",
            "temp_c": float(round(self.temp)), "mem_temp_c": float(round(self.temp - 2)), "power_w": round(self.draw, 2),
            "limit_w": float(int(self.limit)), "default_w": 250.0, "hw_min_w": 100.0, "hw_max_w": 250.0,
            "util_pct": 100.0 if self.demand > 0 else 0.0, "reasons": reasons, "sm_clock_mhz": 1380.0, "sm_clock_max_mhz": 1380.0,
        }


class FakeSmi:
    def __init__(self, cards: list[Card]):
        self.cards = {c.index: c for c in cards}
        self.writes: list[tuple[int, int]] = []
        self.fail_read = False
        self.blind: set[int] = set()

    def read(self):
        if self.fail_read:
            return [], "simulated nvidia-smi failure"
        out = []
        for c in self.cards.values():
            r = c.reading()
            if c.index in self.blind:
                r["temp_c"] = None
                r["mem_temp_c"] = None
            out.append(r)
        return out, None

    def set_limit(self, index: int, watts: int):
        self.writes.append((index, watts))
        self.cards[index].limit = float(watts)
        return None


def profile(**over) -> dict:
    base = {"name": "performance", "governor": True, "power_cap_w": 250, "target_c": 78, "memory_target_c": 82, "min_power_w": 110,
            "power_budget_w": 740, "slew_down_w": 12, "slew_up_w": 4, "hysteresis_c": 2}
    base.update(over)
    return T.validate_profile(base, T.Limits())


def simulate(cards: list[Card], prof: dict, seconds: float, dt: float = 2.0, on_tick=None, gov=None):
    """Run governor + plant; returns (governor, history rows)."""
    limits = T.Limits()
    gov = gov or T.Governor(limits, prof)
    smi = FakeSmi(cards)
    hist = []
    t = 0.0
    while t < seconds:
        if on_tick:
            on_tick(t, cards, smi)
        readings, error = smi.read()
        failed = {r["index"] for r in readings if r["temp_c"] is None}
        before = {c.index: c.limit for c in cards}
        changes, _events = gov.step(readings, t, dt, failed)
        for i, w, _why in changes:
            smi.set_limit(i, w)
        hist.append({"t": t, "temps": {c.index: c.temp for c in cards}, "limits": {c.index: c.limit for c in cards}, "before": before,
                     "changes": changes, "ceilings": gov.allocate(readings), "throttling": {c.index: c.throttling for c in cards}})
        for c in cards:
            c.advance(dt)
        t += dt
    return gov, hist


def reversals(series: list[float]) -> int:
    signs = [math.copysign(1, b - a) for a, b in zip(series, series[1:]) if abs(b - a) >= 1]
    return sum(1 for a, b in zip(signs, signs[1:]) if a != b)


# ------------------------------------------------------------------------------------------------ governor
class GovernorPlantTest(unittest.TestCase):
    def test_holds_the_target_without_oscillation(self):
        card = Card(0)
        card.demand = 250
        card.limit = 250
        _, hist = simulate([card], profile(), 40 * 60)
        temps = [h["temps"][0] for h in hist]
        limits = [h["limits"][0] for h in hist]
        settled = hist[len(hist) // 3:]  # after ~13 minutes
        st = [h["temps"][0] for h in settled]
        sl = [h["limits"][0] for h in settled]
        print(f"\n  plant: peak {max(temps):.1f} °C, settled {min(st):.1f}-{max(st):.1f} °C at {min(sl):.0f}-{max(sl):.0f} W, "
              f"limit reversals after settling: {reversals(sl)}, throttled ticks: {sum(h['throttling'][0] for h in hist)}")
        self.assertLess(max(temps), 80.5, "overshoot beyond target + 2.5 °C")
        self.assertFalse(any(h["throttling"][0] for h in hist), "the card reached its own thermal slowdown")
        self.assertGreaterEqual(min(st), 74.5)
        self.assertLessEqual(max(st), 79.0)
        self.assertLessEqual(max(sl) - min(sl), 12, "the settled limit wanders")
        self.assertLessEqual(reversals(sl), 6, "the limit hunts up and down")
        # Physics check: holding 78 °C at an effective 35 °C inlet needs about (78-35)/0.26 = 165 W.
        self.assertAlmostEqual(sum(sl) / len(sl), 162, delta=10)

    def test_without_the_governor_the_card_reaches_its_own_slowdown(self):
        hot = Card(0)
        hot.demand = hot.limit = 250
        _, fixed = simulate([hot], profile(governor=False), 40 * 60)
        governed = Card(1)
        governed.demand = governed.limit = 250
        _, gov = simulate([governed], profile(), 40 * 60)
        share = sum(h["throttling"][0] for h in fixed) / len(fixed)
        print(f"\n  fixed 250 W: in thermal slowdown {share:.0%} of the time; governed: {sum(h['throttling'][1] for h in gov)} ticks")
        self.assertGreater(share, 0.3)
        self.assertEqual(sum(h["throttling"][1] for h in gov), 0)

    def test_balanced_at_185_w_reaches_slowdown_without_governor_but_not_with(self):
        # Today's situation: 185 W fixed caps settle around 83 °C, the governor holds 78 °C instead.
        fixed = Card(0)
        fixed.demand = 250
        _, h1 = simulate([fixed], profile(name="balanced", power_cap_w=185, governor=False), 60 * 60)
        gov = Card(1)
        gov.demand = 250
        _, h2 = simulate([gov], profile(name="balanced", power_cap_w=185), 60 * 60)
        self.assertGreaterEqual(max(h["temps"][0] for h in h1), 81.5)
        self.assertLess(max(h["temps"][1] for h in h2), 80.0)

    def test_ambient_step_is_followed(self):
        card = Card(0)
        card.demand = card.limit = 250

        def warm_room(t, cards, _smi):
            if t >= 20 * 60:
                cards[0].ambient = 42.0  # the room warms by 7 °C

        _, hist = simulate([card], profile(), 50 * 60, on_tick=warm_room)
        late = hist[int(len(hist) * 0.8):]
        self.assertLess(max(h["temps"][0] for h in hist), 81.0)
        self.assertLess(sum(h["limits"][0] for h in late) / len(late), 145)
        self.assertFalse(any(h["throttling"][0] for h in hist))

    def test_slew_rates_and_bounds(self):
        cards = [Card(i, temp=40 + 8 * i) for i in range(4)]
        rng = random.Random(7)

        def jobs(t, cs, _smi):
            if int(t) % 120 == 0:
                for c in cs:
                    c.demand = rng.choice([0, 250, 250, 180])

        prof = profile()
        _, hist = simulate(cards, prof, 60 * 60, on_tick=jobs)
        for h in hist:
            for i, w, why in h["changes"]:
                before = h["before"][i]
                ceiling = h["ceilings"][i]
                self.assertGreaterEqual(w, 110 - 1e-9, f"below min at t={h['t']}")
                self.assertLessEqual(w, min(250, ceiling), f"above ceiling at t={h['t']}")
                if w > before:
                    self.assertLessEqual(w - before, prof["slew_up_w"] + 1, f"GPU {i} rose {before}->{w} at t={h['t']}")

    def test_power_budget_is_never_exceeded(self):
        cards = [Card(i) for i in range(4)]
        for c in cards:
            c.limit = 185
        rng = random.Random(3)

        def jobs(t, cs, _smi):
            if int(t) % 30 == 0:
                for c in cs:
                    c.demand = rng.choice([0, 250])

        _, hist = simulate(cards, profile(), 45 * 60, on_tick=jobs)
        worst = max(sum(h["limits"].values()) for h in hist)
        self.assertLessEqual(worst, 740)
        # With one card busy and the others idle, the busy one gets more than today's 185 W.
        one = [Card(i) for i in range(4)]
        for c in one:
            c.limit = 185
        one[0].demand = 250
        one[0].temp = 45
        _, h2 = simulate(one, profile(), 60)
        self.assertGreater(h2[-1]["ceilings"][0], 185)
        self.assertLessEqual(sum(h2[-1]["ceilings"].values()), 740)

    def test_robust_to_the_plant_model(self):
        """The real card is not this model: vary its thermal resistance and time constant by a factor of two."""
        for tau in (45, 90, 180):
            for R in (0.22, 0.26, 0.32):
                card = Card(0, R=R, tau=tau)
                card.demand = card.limit = 250
                _, hist = simulate([card], profile(), 60 * 60)
                settled = [h["limits"][0] for h in hist[len(hist) // 2:]]
                with self.subTest(tau=tau, R=R):
                    self.assertLess(max(h["temps"][0] for h in hist), 80.5)
                    self.assertFalse(any(h["throttling"][0] for h in hist))
                    self.assertLessEqual(reversals(settled), 4)

    def test_profile_cap_is_respected_when_cool(self):
        card = Card(0, ambient=20, R=0.15)
        card.demand = 250
        card.limit = 185
        _, hist = simulate([card], profile(name="quiet", power_cap_w=145, target_c=74), 20 * 60)
        self.assertEqual(max(h["limits"][0] for h in hist[5:]), 145)


class FailSafeTest(unittest.TestCase):
    def make(self, cards, **args):
        ns = T.parse_args(["--workdir", tempfile.mkdtemp(prefix="mpt-"), "--state", os.path.join(tempfile.mkdtemp(), "state.json"), *sum((["--" + k.replace("_", "-"), str(v)] for k, v in args.items()), [])])
        smi = FakeSmi(cards)
        clock = {"t": 1000.0}
        helper = T.Helper(ns, smi=smi, ilo=FakeIlo(), clock=lambda: clock["t"])
        return helper, smi, clock

    def test_unreadable_card_gets_the_failsafe_limit(self):
        cards = [Card(i) for i in range(2)]
        for c in cards:
            c.demand = 250
        helper, smi, clock = self.make(cards)
        helper.tick()
        smi.blind = {1}
        helper.tick()
        helper.tick()
        self.assertEqual(cards[1].limit, 150)
        self.assertEqual(helper.status["status"], "failsafe")
        self.assertTrue(any(a["kind"] == "failsafe" and a["gpu"] == 1 for a in helper.actions))
        smi.blind = set()
        helper.tick()
        self.assertEqual(helper.status["status"], "ok")

    def test_failsafe_never_raises_a_card(self):
        cards = [Card(0)]
        cards[0].limit = 120
        helper, smi, _ = self.make(cards)
        helper.tick()
        before = cards[0].limit
        smi.fail_read = True
        helper.tick()
        helper.tick()
        self.assertLessEqual(cards[0].limit, before)
        self.assertLessEqual(cards[0].limit, 150)
        self.assertEqual(helper.status["status"], "error")

    def test_restore_on_exit_uses_the_configured_cap_not_250(self):
        cards = [Card(i) for i in range(4)]
        for c in cards:
            c.limit = 132
        helper, smi, _ = self.make(cards)
        helper.tick()
        helper.restore("helper stopping")
        self.assertEqual({c.limit for c in cards}, {185.0})
        self.assertEqual(helper.actions[-1]["kind"], "restore")

    def test_profile_survives_a_restart(self):
        workdir = tempfile.mkdtemp(prefix="mpt-")
        args = T.parse_args(["--workdir", workdir, "--allow-user", str(os.getuid())])
        h1 = T.Helper(args, smi=FakeSmi([Card(0)]), ilo=FakeIlo())
        self.assertEqual(h1.profile_source, "default")
        reply = h1.handle(json.dumps({"op": "set_profile", "profile": dict(profile(name="quiet", power_cap_w=145, target_c=74))}).encode(), os.getuid())
        self.assertTrue(reply["ok"], reply)
        h2 = T.Helper(args, smi=FakeSmi([Card(0)]), ilo=FakeIlo())
        self.assertEqual(h2.profile_source, "persisted")
        self.assertEqual(h2.profile["name"], "quiet")
        self.assertEqual(h2.profile["power_cap_w"], 145)


class FakeIlo:
    def __init__(self):
        self.current = "IncreasedCooling"
        self.pending = None
        self.staged = []

    def read(self):
        return {"current": self.current, "pending": self.pending, "error": None}

    def stage(self, value):
        self.staged.append(value)
        self.pending = None if value == self.current else value
        return None


class RequestTest(unittest.TestCase):
    def setUp(self):
        args = T.parse_args(["--workdir", tempfile.mkdtemp(prefix="mpt-"), "--allow-user", "4242"])
        self.ilo = FakeIlo()
        self.h = T.Helper(args, smi=FakeSmi([Card(0)]), ilo=self.ilo)

    def ask(self, obj, uid=4242):
        return self.h.handle(json.dumps(obj).encode(), uid)

    def test_only_allowed_users(self):
        self.assertEqual(self.ask({"op": "status"}, uid=1234), {"ok": False, "error": "not allowed"})
        self.assertTrue(self.ask({"op": "status"}, uid=0)["ok"])
        self.assertTrue(self.ask({"op": "status"})["ok"])
        self.assertFalse(self.h.handle(b"{not json", 4242)["ok"])
        self.assertFalse(self.ask({"op": "format_disk"})["ok"])

    def test_profile_is_clamped_to_the_root_limits(self):
        raw = {"name": "performance", "governor": True, "power_cap_w": 400, "target_c": 95, "memory_target_c": 99, "min_power_w": 20,
               "power_budget_w": 2000, "slew_down_w": 500, "slew_up_w": 500, "hysteresis_c": 0}
        reply = self.ask({"op": "set_profile", "profile": raw})
        self.assertTrue(reply["ok"], reply)
        p = reply["profile"]
        self.assertEqual((p["power_cap_w"], p["target_c"], p["memory_target_c"], p["min_power_w"], p["power_budget_w"]), (250, 83.0, 85.0, 100, 740))
        self.assertEqual((p["slew_down_w"], p["slew_up_w"], p["hysteresis_c"]), (50.0, 25.0, 0.5))

    def test_malformed_profiles_are_refused(self):
        good = dict(profile())
        for bad in ({**good, "extra": 1}, {k: v for k, v in good.items() if k != "target_c"}, {**good, "governor": "yes"}, {**good, "power_cap_w": True},
                    {**good, "name": "turbo"}, {**good, "target_c": float("nan")}, "x"):
            self.assertFalse(self.ask({"op": "set_profile", "profile": bad})["ok"], bad)

    def test_bios_requests(self):
        self.assertFalse(self.ask({"op": "bios_stage", "value": "FullSpeedAlways"})["ok"])
        self.assertTrue(self.ask({"op": "bios_stage", "value": "MaxCooling"})["ok"])
        self.assertEqual(self.h.bios_jobs.get_nowait(), ("stage", "MaxCooling"))
        # Withdrawing needs the current value first.
        self.assertFalse(self.ask({"op": "bios_unstage"})["ok"])

    def test_reboot_needs_the_flag_confirmation_and_a_pending_change(self):
        self.assertIn("--allow-reboot", self.ask({"op": "reboot", "confirm": "reboot"})["error"])
        self.h.limits.allow_reboot = True
        self.assertFalse(self.ask({"op": "reboot", "confirm": "yes"})["ok"])
        self.assertIn("nothing to apply", self.ask({"op": "reboot", "confirm": "reboot"})["error"])
        self.h.bios["pending"] = "MaxCooling"
        self.assertTrue(self.ask({"op": "reboot", "confirm": "reboot"})["ok"])
        self.assertTrue(self.h.reboot_requested)

    def test_bios_worker_stages_and_reads_back(self):
        import threading
        self.ask({"op": "bios_stage", "value": "MaxCooling"})
        t = threading.Thread(target=self.h.bios_worker)
        t.start()
        for _ in range(50):
            if self.h.bios["pending"] == "MaxCooling":
                break
            import time
            time.sleep(0.05)
        self.h.stopping = True
        t.join()
        self.assertEqual(self.h.bios["current"], "IncreasedCooling")
        self.assertEqual(self.h.bios["pending"], "MaxCooling")
        self.assertEqual(self.ilo.staged, ["MaxCooling"])

    def test_state_document_shape(self):
        self.h.tick()
        state = self.h.state()
        self.assertEqual(state["schema"], 1)
        self.assertEqual(state["helper"], "moonpie-thermal")
        self.assertEqual(set(state["limits"]), {"min_w", "max_w", "max_total_w", "restore_w", "failsafe_w", "min_target_c", "max_target_c", "allow_reboot"})
        gpu = state["gpus"][0]
        for key in ("index", "temp_c", "mem_temp_c", "power_w", "limit_w", "ceiling_w", "state", "reasons", "thermal_throttled", "over_target_s", "capped"):
            self.assertIn(key, gpu)
        out = os.path.join(tempfile.mkdtemp(), "state.json")
        T.write_atomic(out, state)
        self.assertEqual(os.stat(out).st_mode & 0o777, 0o644)
        self.assertEqual(json.loads(Path(out).read_text())["helper"], "moonpie-thermal")


class SocketTest(unittest.TestCase):
    def test_peer_uid_over_a_real_socket(self):
        import socket
        a, b = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            self.assertEqual(T.peer_uid(a), os.getuid())
        finally:
            a.close()
            b.close()


# ------------------------------------------------------------------------------------------------ parsers
class ParserTest(unittest.TestCase):
    def test_nvidia_smi_query_from_this_machine(self):
        gpus = T.parse_smi((FIX / "nvidia-smi-thermal-query.csv").read_text())
        self.assertEqual([g["index"] for g in gpus], [0, 1, 2, 3])
        g = gpus[0]
        self.assertEqual(g["uuid"], "GPU-00000000-0000-0000-0000-000000000000")
        self.assertEqual((g["limit_w"], g["default_w"], g["hw_min_w"], g["hw_max_w"]), (185.0, 250.0, 100.0, 250.0))
        self.assertEqual(g["reasons"], [])
        self.assertIsInstance(g["temp_c"], float)

    def test_a_hot_throttling_row(self):
        # Synthetic: the captured row with a hot card, SW thermal slowdown (0x20) and SW power cap (0x4) active.
        row = (FIX / "nvidia-smi-thermal-query.csv").read_text().splitlines()[1].split(", ")
        row[3], row[4], row[5], row[11] = "84", "86", "176.20", "0x0000000000000024"
        g = T.parse_smi(", ".join(row))[0]
        self.assertEqual(g["reasons"], ["sw_power_cap", "sw_thermal_slowdown"])
        self.assertEqual(g["temp_c"], 84.0)

    def test_missing_values(self):
        row = (FIX / "nvidia-smi-thermal-query.csv").read_text().splitlines()[0].split(", ")
        row[4] = "[N/A]"
        row[3] = "[Unknown Error]"
        g = T.parse_smi(", ".join(row))[0]
        self.assertIsNone(g["mem_temp_c"])
        self.assertIsNone(g["temp_c"])
        self.assertEqual(T.parse_smi("No devices were found\n"), [])

    def test_ilorest_outputs(self):
        self.assertEqual(T.parse_ilorest_get((FIX / "ilorest-get-bios-thermalconfig.txt").read_text(), "ThermalConfig"), "IncreasedCooling")
        cur = T.parse_ilorest_json((FIX / "ilorest-rawget-bios.txt").read_text())
        pend = T.parse_ilorest_json((FIX / "ilorest-rawget-bios-settings.txt").read_text())
        self.assertEqual((cur["ThermalConfig"], pend["ThermalConfig"]), ("IncreasedCooling", "IncreasedCooling"))
        thermal = T.parse_ilorest_json((FIX / "ilorest-rawget-thermal.txt").read_text())
        self.assertEqual(len(thermal["Fans"]), 8)
        self.assertEqual(thermal["Fans"][0]["Units"], "Percent")
        self.assertIn("No pending changes found", (FIX / "ilorest-pending.txt").read_text())
        self.assertIsNone(T.parse_ilorest_json("[400] bad request"))

    def test_ilorest_read_compares_current_and_pending(self):
        cur_txt = (FIX / "ilorest-rawget-bios.txt").read_text()
        # Synthetic: the settings object with MaxCooling staged.
        pend_txt = (FIX / "ilorest-rawget-bios-settings.txt").read_text().replace('"IncreasedCooling"', '"MaxCooling"')
        calls = []

        def fake_run(cmd, timeout, cwd=None):
            calls.append((cmd, cwd))
            return (cur_txt if cmd[-1] == T.BIOS_CURRENT_PATH else pend_txt), None

        real = T.run
        T.run = fake_run
        try:
            ilo = T.Ilorest("/usr/local/lib/moonpie/ilorest/ilorest", "/var/lib/moonpie-thermal")
            self.assertEqual(ilo.read(), {"current": "IncreasedCooling", "pending": "MaxCooling", "error": None})
            self.assertEqual(calls[0][1], "/usr/local/lib/moonpie/ilorest")
            self.assertIn("--cache-dir", calls[0][0])
            self.assertIsNotNone(ilo.stage("TurboFans"))
        finally:
            T.run = real

    def test_fans_from_this_machine_and_a_failed_fan(self):
        text = (FIX / "ipmitool-sdr-fan.txt").read_text()
        units, redundancy = S.parse_fans(text)
        self.assertEqual(len(units), 8)
        first = float(__import__("re").search(r"^Fan 1 DutyCycle.*\| ([\d.]+) percent", text, __import__("re").M).group(1))
        self.assertEqual(units[0], {"name": "Fan 1", "pct": first, "rpm": None, "status": "ok"})
        self.assertTrue(all(u["status"] == "ok" and u["pct"] is not None for u in units))
        self.assertEqual(redundancy, "Fully Redundant")
        # Synthetic: fan 3 failed and redundancy lost.
        broken = __import__("re").sub(r"^Fan 3            \| 37h \| ok  \| 29.3 \| [\d.]+ percent, Transition to Running", "Fan 3            | 37h | cr  | 29.3 | 0 percent, Transition to Off Line", text, flags=__import__("re").M)
        self.assertNotEqual(broken, text)
        broken = broken.replace("Fully Redundant", "Redundancy Lost")
        units, redundancy = S.parse_fans(broken)
        fan3 = next(u for u in units if u["name"] == "Fan 3")
        self.assertEqual(fan3["status"], "cr")
        self.assertEqual(redundancy, "Redundancy Lost")
        self.assertEqual(len(units), 8)

    def test_bmc_temperatures_show_the_pci_slots_are_blind(self):
        text = (FIX / "ipmitool-sdr-temperature.txt").read_text()
        self.assertRegex(text, r"25-PCI 1\s+\|\s*1Bh\s*\|\s*ns\s*\|.*Disabled")
        self.assertIn("01-Inlet Ambient", text)

    def test_the_performance_capture_shows_past_thermal_slowdown(self):
        text = (FIX / "nvidia-smi-performance.txt").read_text()
        counters = [int(x) for x in __import__("re").findall(r"SW Thermal Slowdown\s+:\s+(\d+) us", text)]
        self.assertEqual(len(counters), 4)
        # GPU 0 about 24 minutes, GPU 1 about 78 minutes, GPU 3 a few seconds, GPU 2 never, since the driver loaded.
        self.assertEqual(sum(1 for c in counters if c > 0), 3)
        self.assertGreater(max(counters), 60 * 60 * 1_000_000)


if __name__ == "__main__":
    unittest.main(verbosity=2)
