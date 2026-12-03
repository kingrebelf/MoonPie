#!/usr/bin/python3
"""A stand-in for nvidia-smi in the thermal tests: GPUs live in gpus.json next to this script.

Answers the one query moonpie-thermal makes (CSV, no header, no units) and `-i N -pl W`, which it writes back.
"""
import json
import os
import sys

STATE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "gpus.json")


def load():
    with open(STATE, encoding="utf-8") as fh:
        return json.load(fh)


def main(argv):
    gpus = load()
    if "-pl" in argv:
        index = int(argv[argv.index("-i") + 1])
        watts = float(argv[argv.index("-pl") + 1])
        if not 100 <= watts <= 250:
            print(f"Provided power limit {watts:.2f} W is not a valid power limit", file=sys.stderr)
            return 2
        gpus[index]["limit"] = watts
        gpus[index].setdefault("writes", []).append(watts)
        tmp = STATE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(gpus, fh)
        os.replace(tmp, STATE)
        print(f"Power limit for GPU 00000000:0{index}:00.0 was set to {watts:.2f} W from 185.00 W.")
        return 0
    if any(a.startswith("--query-gpu=") for a in argv):
        for i, g in enumerate(gpus):
            print(", ".join([
                str(i), f"GPU-fake-{i}", "Tesla V100-PCIE-32GB", str(g["temp"]), str(g["temp"] - 2), f"{min(g['draw'], g['limit']):.2f}",
                f"{g['limit']:.2f}", "250.00", "100.00", "250.00", str(g["util"]), g.get("reasons", "0x0000000000000000"), "1380", "1380",
            ]))
        return 0
    print("unsupported", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
