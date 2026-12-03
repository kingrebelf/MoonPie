"""Voice profiles in the voice worker: the recording checks (sample_check.py), the check_sample and speech schemas, and
the choice of the prompt clip for multi-reference cloning (multiref.py). No GPU and no models; the pitch tracker test
needs librosa and is skipped without it.

Run: <voice env python> -m pytest workers/voice/tests/test_voice_profiles.py
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

np = pytest.importorskip("numpy")

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "common"))

import multiref  # noqa: E402
import sample_check as sc  # noqa: E402
from moonpie_worker.schema import validate  # noqa: E402

MANIFEST = json.loads((HERE / "manifest.json").read_text())
RATE = 24000


def tone(seconds, freq=220.0, amp=0.3, rate=RATE):
    t = np.arange(int(seconds * rate)) / rate
    return (amp * np.sin(2 * np.pi * freq * t)).astype(np.float32)


def silence(seconds, rate=RATE, noise=0.0):
    rng = np.random.default_rng(1)
    return (noise * rng.standard_normal(int(seconds * rate))).astype(np.float32)


def test_check_sample_schema_defaults():
    spec = validate({"audio": {"path": "/x.wav"}, "kind": "singing"}, MANIFEST["ops"]["check_sample"]["job_schema"])
    assert spec["denoise"] == "auto" and spec["expected_text"] is None and spec["start"] is None
    with pytest.raises(Exception):
        validate({"audio": {"path": "/x.wav"}, "kind": "humming"}, MANIFEST["ops"]["check_sample"]["job_schema"])


def test_speech_schema_takes_references():
    spec = validate({"input": "Hi.", "engine": "chatterbox", "references": [{"path": "/a.wav", "text": "hello"}, {"path": "/b.wav"}]},
                    MANIFEST["ops"]["speech"]["job_schema"])
    assert [r["path"] for r in spec["references"]] == ["/a.wav", "/b.wav"]
    assert validate({"input": "Hi."}, MANIFEST["ops"]["speech"]["job_schema"])["references"] == []


def test_clipping_counts_runs_not_single_peaks():
    x = tone(1.0)
    x[100] = 1.0
    assert sc.clipping_fraction(x) == 0.0
    x[200:260] = 1.0
    assert sc.clipping_fraction(x) == pytest.approx(59 / len(x))


def test_noise_and_signal_measures_the_gap():
    x = np.concatenate([silence(1.0, noise=0.001), tone(2.0, amp=0.3), silence(1.0, noise=0.001)])
    noise, signal = sc.noise_and_signal(x, RATE)
    assert signal - noise > 40
    noisy = x + silence(len(x) / RATE, noise=0.03)
    n2, s2 = sc.noise_and_signal(noisy, RATE)
    assert s2 - n2 < 25


def test_trim_cuts_the_ends_and_long_speech_pauses_only():
    x = np.concatenate([silence(1.0), tone(1.0), silence(2.0), tone(1.0), silence(1.0)])
    speech = sc.apply_spans(x, sc.trim_plan(x, RATE, speech=True), RATE)
    sung = sc.apply_spans(x, sc.trim_plan(x, RATE, speech=False), RATE)
    # Speech: ends cut to 0.15 s, the 2 s pause shortened to 0.35 s.
    assert 2.5 <= len(speech) / RATE <= 2.8
    # Singing keeps its rest.
    assert 4.1 <= len(sung) / RATE <= 4.4


def test_denoise_decision_and_filter():
    assert sc.should_denoise("auto", 12.0, -45.0) and not sc.should_denoise("auto", 45.0, -70.0)
    assert sc.should_denoise("on", 60.0, -90.0) and not sc.should_denoise("off", 5.0, -20.0)
    assert sc.denoise_filter(12.0, -45.0) == "afftdn=nr=24:nf=-45:tn=1"
    assert sc.denoise_filter(None, -10.0) == "afftdn=nr=12:nf=-20:tn=1"
    assert sc.clean_filters("singing", None).startswith("highpass=f=50,loudnorm")


def test_wer():
    assert sc.wer("The birch canoe slid on the smooth planks.", "the birch canoe slid on the smooth planks") == 0.0
    assert sc.wer("one two three four", "one two four") == 0.25


def test_assess_flags_problems_in_plain_words():
    ok, issues = sc.assess(kind="speech", seconds=6.0, voiced_seconds=5.0, clipping=0.0, peak_db=-3.0, snr=40.0,
                           denoised=False, transcript="hello there", word_error=0.0, pitch=None)
    assert ok == 1.0 and issues == []
    score, issues = sc.assess(kind="speech", seconds=6.0, voiced_seconds=5.0, clipping=0.01, peak_db=0.0, snr=8.0,
                              denoised=True, transcript="hello", word_error=0.6, pitch=None)
    codes = {i["code"]: i["level"] for i in issues}
    assert codes == {"clipping": "bad", "noisy": "bad", "mismatch": "warn"} and score < 0.2
    _, issues = sc.assess(kind="singing", seconds=5.0, voiced_seconds=5.0, clipping=0.0, peak_db=-6.0, snr=35.0,
                          denoised=False, transcript="", word_error=None, pitch=None)
    assert [i["code"] for i in issues] == ["no_pitch"]
    score, issues = sc.assess(kind="speech", seconds=0.2, voiced_seconds=0.1, clipping=0, peak_db=-60, snr=None,
                              denoised=False, transcript=None, word_error=None, pitch=None)
    assert score == 0.0 and issues[0]["code"] == "silent"


def test_pitch_summary_histogram():
    f0 = np.array([220.0] * 50 + [np.nan] * 10 + [440.0] * 20 + [261.63] * 2)
    out = sc.pitch_summary(f0, 0.02)
    notes = dict((m, s) for m, s in out["histogram"])
    assert notes == {57: 1.0, 69: 0.4}   # 2 frames of C4 = 0.04 s, under the 0.05 s floor
    assert out["median_hz"] == 220.0 and out["voiced_seconds"] == pytest.approx(1.44)


def test_pitch_track_finds_a_sung_note():
    pytest.importorskip("librosa")
    x16 = tone(1.5, freq=330.0, rate=16000)
    f0, frame = sc.pitch_track(x16, "singing")
    summary = sc.pitch_summary(sc.median_smooth(f0), frame)
    assert summary is not None and abs(summary["median_hz"] - 330.0) < 5
    assert max(summary["histogram"], key=lambda e: e[1])[0] == 64   # E4


def test_central_index_prefers_a_typical_long_clip():
    rng = np.random.default_rng(0)
    base = rng.standard_normal(16)
    embeds = [base + 0.05 * rng.standard_normal(16) for _ in range(4)] + [5 * rng.standard_normal(16)]
    assert multiref.central_index(embeds, [5, 6, 5, 5, 9]) in {0, 1, 2, 3}   # never the odd one out
    assert multiref.central_index(embeds, [2, 2, 2, 2, 9]) == 4              # the only clip long enough for a prompt
    assert multiref.central_index(embeds, [1, 1, 1, 1, 1]) == 0              # none long enough: the first


def test_references_key_changes_with_the_files(tmp_path):
    a, b = tmp_path / "a.wav", tmp_path / "b.wav"
    a.write_bytes(b"x" * 100)
    b.write_bytes(b"y" * 100)
    k1 = multiref.references_key([str(a), str(b)])
    assert k1 == multiref.references_key([str(a), str(b)]) and k1 != multiref.references_key([str(b), str(a)])
    b.write_bytes(b"y" * 120)
    assert multiref.references_key([str(a), str(b)]) != k1
