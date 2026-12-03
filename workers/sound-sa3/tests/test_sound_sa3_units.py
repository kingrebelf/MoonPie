"""Unit tests of the sound-sa3 worker without a GPU or weights: the length cap of the job schema and of /health.

Run: workers/.venv/bin/python -m pytest workers/sound-sa3/tests -q
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "common"))

import worker as W  # noqa: E402
from moonpie_worker import SpecError  # noqa: E402
from moonpie_worker.schema import validate  # noqa: E402

MANIFEST = json.loads((HERE / "manifest.json").read_text())
SCHEMA = MANIFEST["ops"]["generate"]["job_schema"]


def test_length_cap_is_the_engines_own_47_seconds():
    assert MANIFEST["engine"]["max_seconds"] == 47
    assert MANIFEST["engine_max_seconds"] == 47
    assert SCHEMA["properties"]["seconds"]["maximum"] == 47
    assert W.API_MAX_SECONDS == 47 == W.ENGINE["max_seconds"]
    assert validate({"prompt": "long rumble", "seconds": 47}, SCHEMA)["seconds"] == 47
    assert validate({"prompt": "long rumble", "seconds": 31.5}, SCHEMA)["seconds"] == 31.5
    with pytest.raises(SpecError):
        validate({"prompt": "too long", "seconds": 47.5}, SCHEMA)


def test_health_reports_the_cap_without_a_model():
    health = W.StableAudioWorker().health()
    assert health["max_seconds"] == 47 and health["engine_max_seconds"] == 47
    assert health["engine"] == "sa3" and health["parked"] is False


def test_moss_window_is_accepted_and_ignored():
    # One request body fits both engines: window_seconds (a MOSS setting) passes validation here.
    assert validate({"prompt": "door creak", "window_seconds": 8}, SCHEMA)["window_seconds"] == 8
