"""Voice profiles in the music-voice worker, without a GPU: moving a song into a singer's range (key_shift, plan_key,
the backing transposed with Rubber Band), the convert schema's profile fields, cutting recordings into training
pieces, reading finetune.py's progress, and a convert job whose plan moves the whole song.

Run: ${MOONPIE_MUSIC_ENVS}/music-voice/bin/python -m pytest workers/music-voice/tests
"""
from __future__ import annotations

import json
import shutil
import sys
from pathlib import Path

import pytest

np = pytest.importorskip("numpy")
sf = pytest.importorskip("soundfile")
pytest.importorskip("scipy")

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "common"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import worker as W  # noqa: E402
from moonpie_worker.schema import validate  # noqa: E402
import test_music_voice_units as U  # noqa: E402

MANIFEST = json.loads((HERE / "manifest.json").read_text())
SINGER = {"lowest_midi": 53, "highest_midi": 72, "center_midi": 62.0}   # F3..C5, an alto


def test_key_shift_centres_the_line_in_the_range():
    # A line sung around C3-G3 (48-55) for an alto: up an octave, or 10 semitones (the middles meet; of two equally
    # good shifts the smaller wins).
    assert W.key_shift((48, 55), SINGER, octaves=True) == 12
    assert W.key_shift((48, 55), SINGER) == 10
    # Already in range: no change.
    assert W.key_shift((58, 66), SINGER) == 0
    # Same rule as the shared TypeScript keyShift (packages/shared voice-profile.ts): spot values.
    assert W.key_shift((65, 79), SINGER) == -10


def test_plan_key_modes():
    assert W.plan_key("off", (48, 55), SINGER) == {"mode": "none", "semitones": 0, "backing": False}
    assert W.plan_key("auto", None, SINGER)["mode"] == "none"
    # An octave up fits (60-67 inside 53-72): the band keeps its key.
    assert W.plan_key("auto", (48, 55), SINGER) == {"mode": "octave", "semitones": 12, "backing": False}
    # A wide line that does not fit by octaves: the whole song moves, backing included.
    wide = W.plan_key("auto", (63, 79), SINGER)
    assert wide["mode"] == "song" and wide["backing"] is True and wide["semitones"] < 0
    assert W.plan_key("octave", (63, 79), SINGER)["backing"] is False
    assert W.plan_key("song", (48, 55), SINGER) == {"mode": "song", "semitones": 10, "backing": True}


def test_vocal_tessitura_ignores_unvoiced_frames():
    f0 = np.array([np.nan] * 50 + [220.0] * 70 + [440.0] * 30)
    low, high = W.vocal_tessitura(f0)
    assert round(low) == 57 and round(high) == 69
    assert W.vocal_tessitura(np.array([np.nan] * 100)) is None


def test_transpose_moves_the_pitch_and_keeps_the_length():
    if not shutil.which("ffmpeg"):
        pytest.skip("no ffmpeg")
    rate = 44100
    t = np.arange(rate) / rate
    x = np.stack([0.3 * np.sin(2 * np.pi * 220 * t)] * 2, axis=1).astype(np.float32)
    y = W.transpose(x, rate, 12)
    assert y.shape == x.shape
    spectrum = np.abs(np.fft.rfft(y[rate // 4: 3 * rate // 4, 0]))
    peak = np.argmax(spectrum) * rate / (rate // 2)
    assert abs(peak - 440) < 10
    assert W.transpose(x, rate, 0) is not None and np.array_equal(W.transpose(x, rate, 0), x)


def test_convert_schema_profile_fields():
    schema = MANIFEST["ops"]["convert"]["job_schema"]
    spec = validate({"song_path": "s.wav", "voice_path": "v.wav"}, schema)
    assert spec["key_match"] == "auto" and spec["style_paths"] == [] and spec["checkpoint_path"] is None
    assert spec["singer_range"] is None and spec["reference_kind"] == "speech"
    full = validate({"song_path": "s.wav", "voice_path": "v.wav", "singer_range": SINGER, "key_match": "song",
                     "reference_kind": "singing", "style_paths": ["a.wav"], "checkpoint_path": "m.pth"}, schema)
    assert full["singer_range"]["center_midi"] == 62.0
    with pytest.raises(Exception):
        validate({"song_path": "s.wav", "voice_path": "v.wav", "key_match": "loud"}, schema)


def test_finetune_schema():
    schema = MANIFEST["ops"]["finetune"]["job_schema"]
    spec = validate({"samples": [{"path": "/a.wav"}]}, schema)
    assert spec["steps"] is None and spec["batch_size"] == 2 and spec["samples"][0]["kind"] == "singing"
    assert (W.auto_steps(13, 2), W.auto_steps(3, 2), W.auto_steps(60, 2), W.auto_steps(400, 1)) == (130, 100, 600, 1500)
    assert [o["name"] for o in MANIFEST["ops"]["finetune"]["outputs"]] == ["voice_model.pth"]


def test_split_pieces_cuts_at_quiet_points():
    rate = 1000
    loud = np.ones(rate * 60, dtype=np.float32) * 0.5
    loud[rate * 22: rate * 22 + 100] = 0.0           # a breath at 22 s
    pieces = W.split_pieces(loud, rate)
    assert pieces[0] == (0, rate * 22)
    assert all(b - a <= 25 * rate for a, b in pieces) and pieces[-1][1] == len(loud)
    assert W.split_pieces(np.ones(rate // 2, dtype=np.float32), rate) == []   # under 1 s


def test_parse_progress():
    assert W.parse_progress('{"step": 11, "steps": 600, "loss": 0.5}') == {"step": 11, "steps": 600, "loss": 0.5}
    assert W.parse_progress('epoch 1, step 10, loss: 0.5') is None
    assert W.parse_progress(' 71%|#######{"step": 41, "steps": 600}')["step"] == 41
    assert W.parse_progress('{"step": ') is None


class KeyEngine(U.FakeEngine):
    """A fake engine whose plan moves the whole song up 3 semitones (as a singer range would)."""

    def convert(self, vocal44, ref44, plan, hooks):
        out = super().convert(vocal44, ref44, plan, hooks)
        out["key"] = {"mode": "song", "semitones": 3, "backing": True}
        out["pitch"] = {"mode": "range-song", "semitones": 3, "estimate": None}
        return out


def test_convert_job_with_a_singer_range_moves_the_backing(monkeypatch, tmp_path):
    if not shutil.which("ffmpeg"):
        pytest.skip("no ffmpeg")
    monkeypatch.setattr(W.MusicVoiceWorker, "engine_factory", KeyEngine)
    w = W.MusicVoiceWorker()
    w.load({}, lambda *a, **k: None)
    U.song_file(tmp_path / "song.wav")
    sf.write(str(tmp_path / "voice.wav"), U.tone(3, 44100, 0.5, 300.0), 44100)
    sf.write(str(tmp_path / "style.wav"), U.tone(3, 44100, 0.5, 320.0), 44100)
    meta, ctx, events = U.run_job(w, tmp_path, quality="fast", seed=1, singer_range=SINGER, key_match="auto",
                                  reference_kind="singing", style_paths=["style.wav"])
    _, _, _, plan = w.engine.calls[-1]
    assert plan["singer_range"] == SINGER and plan["reference_sung"] is True and len(plan["style_clips"]) == 1
    assert meta["key_mode"] == "song" and meta["backing_shift"] == 3 and meta["pitch_note"] is None
    assert meta["style_clips"] == 1 and meta["reference_kind"] == "singing" and meta["voice_model"] is False
    assert "transposing the backing track" in [e["stage"] for e in events if e["type"] == "stage"]


# ---- level matching and the limiter -----------------------------------------------------------------------------

def test_section_gains_follow_the_original_section_by_section():
    rate = 1000
    t = np.arange(rate * 12) / rate
    tone_ = np.sin(2 * np.pi * 50 * t)
    original = np.concatenate([0.1 * tone_[: rate * 6], 0.4 * tone_[rate * 6:]])   # quiet verse, loud chorus
    converted = 0.2 * tone_                                                          # the clone sings flat
    mask = np.ones_like(original)
    curve, whole_db, (low, high) = W.section_gains(converted, original, mask, rate)
    out = converted * curve
    rms = lambda x: float(np.sqrt(np.mean(x ** 2)))  # noqa: E731
    assert abs(20 * np.log10(rms(out[rate: rate * 4]) / rms(original[rate: rate * 4]))) < 1.0
    assert abs(20 * np.log10(rms(out[rate * 8: rate * 11]) / rms(original[rate * 8: rate * 11]))) < 1.0
    assert low < 0 < high and abs(whole_db) < 6


def test_section_gains_stay_near_the_song_gain_and_skip_silence():
    rate = 1000
    t = np.arange(rate * 9) / rate
    original = 0.3 * np.sin(2 * np.pi * 50 * t)
    converted = original.copy()
    converted[rate * 3: rate * 6] *= 0.001                    # a dropout in the clone: no +60 dB boost
    mask = np.ones_like(original)
    curve, whole_db, (low, high) = W.section_gains(converted, original, mask, rate)
    assert 20 * np.log10(curve.max()) <= whole_db + 10.01 and high <= 12
    silent = np.zeros_like(original)
    flat, db, _ = W.section_gains(converted, original, silent, rate)
    assert np.allclose(flat, flat[0])


def test_limiter_holds_the_ceiling_and_leaves_quiet_mixes_alone():
    rate = 8000
    t = np.arange(rate * 2) / rate
    quiet = np.stack([0.3 * np.sin(2 * np.pi * 220 * t)] * 2, axis=1)
    assert np.allclose(W.limiter_gain(quiet, rate), 1.0)
    loud = quiet.copy()
    loud[rate: rate + 400] *= 5.0                              # a 50 ms shout over 0 dBFS
    gain = W.limiter_gain(loud, rate, ceiling_db=-1.0)[:, None]
    assert np.abs(loud * gain).max() <= 10 ** (-1 / 20) + 1e-6
    assert gain[: rate // 2].min() > 0.999                     # far from the peak: untouched
    mix, voc, inst, g, deepest = W.mix_down_limited(loud * 0.5, loud * 0.5, rate, normalize=False)
    assert np.abs(mix).max() <= 10 ** (-1 / 20) + 1e-6 and deepest < -5
    assert np.allclose(voc + inst, mix, atol=1e-6)
