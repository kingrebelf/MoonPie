"""Unit tests of the sound worker's `clip` op as the Studio's trim and fade editor uses it: the schema (gain_db and its
range), the spec handed to audio_ops.clip, and, where numpy + soundfile are installed, the audio itself (gain before
the fades, limiting to +-1, keep / remove lengths). No model, no GPU.

Run: workers/.venv/bin/python -m pytest workers/sound/tests
(the audio checks are skipped in an interpreter without numpy / soundfile, such as the plain test venv).
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "common"))

import audio_ops  # noqa: E402
import worker as W  # noqa: E402
from moonpie_worker import SpecError  # noqa: E402
from moonpie_worker.context import Job, JobContext  # noqa: E402

MANIFEST = json.loads((HERE / "manifest.json").read_text())
CLIP = MANIFEST["ops"]["clip"]["job_schema"]


# ---- schema ---------------------------------------------------------------------------------------------------------

def test_manifest_clip_schema_has_gain():
    gain = CLIP["properties"]["gain_db"]
    assert (gain["type"], gain["minimum"], gain["maximum"], gain["default"]) == ("number", -30, 30, 0.0)
    assert CLIP["additionalProperties"] is False


def test_validate_fills_defaults_and_checks_range():
    w = W.SoundWorker()
    spec = w.validate("clip", {"source": {"path": "/x.wav"}, "start": 0.5, "end": 2.0})
    assert (spec["mode"], spec["fade_in"], spec["fade_out"], spec["gain_db"]) == ("keep", 0.0, 0.01, 0.0)
    assert w.validate("clip", {"source": {"path": "/x.wav"}, "start": 0, "end": 1, "gain_db": -6.5})["gain_db"] == -6.5
    for bad in (31, -31, "loud"):
        with pytest.raises(SpecError):
            w.validate("clip", {"source": {"path": "/x.wav"}, "start": 0, "end": 1, "gain_db": bad})
    with pytest.raises(SpecError):
        w.validate("clip", {"source": {"path": "/x.wav"}, "start": 0, "end": 1, "mode": "reverse"})


# ---- the op hands the edit settings to audio_ops.clip ---------------------------------------------------------------

def _run(tmp_path, **fields):
    w = W.SoundWorker()
    src = tmp_path / "master.wav"
    if not src.exists():
        src.write_bytes(b"RIFF")
    spec = w.validate("clip", {"source": {"path": str(src)}, **fields})
    job = Job(id="snd_1", op="clip", spec=spec, output_dir=tmp_path / "out", input_dir=tmp_path)
    job.output_dir.mkdir(exist_ok=True)
    ctx = JobContext(job, lambda _e: None, read_roots=[tmp_path])
    return w.run(job, ctx), ctx


def test_clip_passes_fades_and_gain(monkeypatch, tmp_path):
    seen = {}

    def fake_clip(source, target, mode, start, end, fade_in=0.0, fade_out=0.01, gain_db=0.0):
        seen.update(source=Path(source).name, mode=mode, start=start, end=end, fade_in=fade_in, fade_out=fade_out, gain_db=gain_db)
        Path(target).write_bytes(b"RIFF")
        return {"duration": end - start, "clip": {"mode": mode, "start": start, "end": end}}

    monkeypatch.setattr(audio_ops, "clip", fake_clip)
    meta, ctx = _run(tmp_path, start=1.0, end=3.0, fade_in=0.25, fade_out=0.5, gain_db=-4.0)
    assert seen == {"source": "master.wav", "mode": "keep", "start": 1.0, "end": 3.0, "fade_in": 0.25, "fade_out": 0.5, "gain_db": -4.0}
    assert [f["name"] for f in ctx.files()] == ["audio.wav"]
    assert meta["duration"] == 2.0
    # Without a gain the op asks what it always did.
    _run(tmp_path, start=0.0, end=1.0)
    assert seen["gain_db"] == 0.0


# ---- the audio itself (needs numpy + soundfile) ---------------------------------------------------------------------

def _tone(path: Path, seconds=2.0, rate=8000, amp=0.25):
    np = pytest.importorskip("numpy")
    sf = pytest.importorskip("soundfile")
    t = np.arange(int(seconds * rate)) / rate
    sf.write(str(path), (amp * np.sign(np.sin(2 * np.pi * 50 * t)))[:, None], rate, subtype="PCM_24")
    return np, sf


def test_gain_and_fades_on_real_audio(tmp_path):
    np, sf = _tone(tmp_path / "a.wav")
    meta = audio_ops.clip(tmp_path / "a.wav", tmp_path / "b.wav", "keep", 0.5, 1.5, fade_in=0.1, fade_out=0.1, gain_db=6.0)
    out, rate = sf.read(str(tmp_path / "b.wav"))
    assert abs(len(out) / rate - 1.0) < 0.01 and meta["clip"]["gain_db"] == 6.0
    middle = np.abs(out[int(0.4 * rate):int(0.6 * rate)]).max()
    assert abs(middle - 0.25 * 10 ** (6 / 20)) < 0.01
    assert abs(out[0]) < 0.01 and abs(out[-1]) < 0.02  # faded at both ends


def test_big_gain_is_limited(tmp_path):
    np, sf = _tone(tmp_path / "a.wav", amp=0.5)
    audio_ops.clip(tmp_path / "a.wav", tmp_path / "b.wav", "remove", 0.5, 1.0, fade_in=0, fade_out=0, gain_db=30.0)
    out, rate = sf.read(str(tmp_path / "b.wav"))
    assert np.abs(out).max() <= 1.0 and abs(len(out) / rate - 1.5) < 0.02
