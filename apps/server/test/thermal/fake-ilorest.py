#!/usr/bin/python3
"""A stand-in for HPE ilorest in the thermal tests: the BIOS lives in bios.json next to this script.

`rawget /redfish/v1/systems/1/bios/` (current) and `.../bios/settings/` (pending), `rawpatch <file>` (stages).
Output is shaped like the real tool's (a `[200] ...` status line, then JSON).
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
STATE = os.path.join(HERE, "bios.json")


def main(argv):
    with open(STATE, encoding="utf-8") as fh:
        bios = json.load(fh)
    with open(os.path.join(HERE, "ilorest-calls.log"), "a", encoding="utf-8") as fh:
        fh.write(json.dumps({"argv": argv, "cwd": os.getcwd()}) + "\n")
    if "rawget" in argv:
        path = argv[argv.index("rawget") + 1]
        value = bios["pending"] if path.endswith("/settings/") else bios["current"]
        print("[200] The operation completed successfully.")
        print(json.dumps({"@odata.type": "#HpBios.1.2.0.HpBios", "ThermalConfig": value, "FanFailPolicy": "Shutdown"}, indent=2))
        return 0
    if "rawpatch" in argv:
        with open(argv[argv.index("rawpatch") + 1], encoding="utf-8") as fh:
            patch = json.load(fh)
        (body,) = patch.values()
        bios["pending"] = body["ThermalConfig"]
        with open(STATE, "w", encoding="utf-8") as fh:
            json.dump(bios, fh)
        print("[200] The operation completed successfully.")
        return 0
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
