"""What "Extend this clip" relies on in the video worker (docs/VIDEO-EXTEND.md), without a GPU or the model.

The server sends the last frame (or the last few frames) of a clip as keyframes at positions i / (num_frames - 1).
These tests pin down that those positions land on frames 0, 1, 2, ... exactly, and that build_inputs keeps every
such frame (mask 0) and generates the rest (mask 1): that is how the model continues smoothly from several frames.

Run: workers/.venv/bin/python -m pytest workers/video/tests   (the build_inputs test is skipped without Pillow).
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "common"))

import video_spec as vspec  # noqa: E402


@pytest.mark.parametrize("seconds", [1.0, 2.0, 3.0, 4.0, 5.0])
@pytest.mark.parametrize("overlap", [1, 2, 3, 4, 5])
def test_extend_positions_land_on_consecutive_frames(seconds, overlap):
    frames = vspec.num_frames_for(seconds)
    positions = [i / (frames - 1) for i in range(overlap)]
    assert [vspec.frame_index(p, frames) for p in positions] == list(range(overlap))
    # The same positions sent as strings (some clients do) give the same frames.
    assert [vspec.frame_index(str(p), frames) for p in positions] == list(range(overlap))


def test_several_leading_keyframes_name_the_mode_keyframes():
    frames = vspec.num_frames_for(5.0)
    assert vspec.mode_for([0.0], False, frames) == "image"
    assert vspec.mode_for([i / (frames - 1) for i in range(4)], False, frames) == "keyframes"


def test_build_inputs_keeps_the_trailing_frames_and_generates_the_rest(tmp_path):
    image = pytest.importorskip("PIL.Image")
    try:
        import video_engine as engine
    except Exception as exc:  # noqa: BLE001 - the engine needs the worker's paths; skip where they are missing
        pytest.skip(f"video_engine not importable here: {exc}")
    width, height, frames = 64, 48, 17
    keyframes = {}
    for i in range(3):
        path = tmp_path / f"k{i}.png"
        image.new("RGB", (width, height), (40 * (i + 1), 10, 10)).save(path)
        keyframes[i] = str(path)
    video, mask, refs = engine.build_inputs({"width": width, "height": height, "num_frames": frames, "keyframes": keyframes})
    assert refs is None
    assert len(video) == len(mask) == frames
    for i in range(frames):
        kept = mask[i].getextrema() == (0, 0)
        assert kept == (i < 3), f"frame {i}"
    # The kept frames are the pictures given, in order; the others are the grey "generate here" frame.
    assert [video[i].getpixel((0, 0))[0] for i in range(3)] == [40, 80, 120]
    assert video[3].getpixel((0, 0)) == (127, 127, 127)
