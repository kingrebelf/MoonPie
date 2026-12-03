"""SEC-11: the timed parts of a video translation are checked before anything is read or allocated."""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import pytest

from moonpie_worker import SpecError

HERE = Path(__file__).resolve().parents[1]


def _worker():
    spec = importlib.util.spec_from_file_location("avatar_video_worker_under_test", HERE / "worker.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


W = _worker()


def test_valid_parts_pass():
    assert W.check_audio_parts([{"path": "a.wav", "start": 0, "end": 1.5}, {"path": "b.wav", "start": 2, "end": 2}], 600) == [
        ("a.wav", 0.0, 1.5), ("b.wav", 2.0, 2.0)]


@pytest.mark.parametrize("parts", [
    [],
    "a.wav",
    [{"path": "a.wav", "start": 0}],
    [{"path": "a.wav", "start": "x", "end": 1}],
    [{"path": "a.wav", "start": 2, "end": 1}],
    [{"path": "a.wav", "start": -1, "end": 1}],
    [{"path": "a.wav", "start": 0, "end": float("inf")}],
    [{"path": "a.wav", "start": float("nan"), "end": 1}],
    [{"start": 0, "end": 1}],
])
def test_bad_parts_are_refused(parts):
    with pytest.raises(SpecError):
        W.check_audio_parts(parts, 600)


def test_a_part_past_the_limit_is_refused_without_allocating(monkeypatch):
    # end: 300000 s would have asked compose_parts for about 19 GB of float32 samples.
    import av_lib.media as M

    def boom(*_args, **_kwargs):
        raise AssertionError("compose_parts must not run")

    monkeypatch.setattr(M, "compose_parts", boom)
    with pytest.raises(SpecError) as raised:
        W.check_audio_parts([{"path": "a.wav", "start": 0, "end": 300000}], 600)
    assert raised.value.http_status == 413


def test_too_many_parts():
    with pytest.raises(SpecError):
        W.check_audio_parts([{"path": "a.wav", "start": 0, "end": 1}] * (W.MAX_AUDIO_PARTS + 1), 600)
