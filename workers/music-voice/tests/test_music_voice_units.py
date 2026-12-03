"""Unit tests of the music-voice worker without a GPU or Seed-VC: manifest contract, schema, parameter mapping, pitch
choice, chunking / crossfade, gate / loudness / mix, path refusal and whole jobs through Worker.run() with a fake engine
(outputs, metadata, stages, stems, cancellation, park / unload).

Run: ${MOONPIE_MUSIC_ENVS}/music-voice/bin/python -m pytest workers/music-voice/tests
(needs numpy, scipy + soundfile; any interpreter with those and pytest works).
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import pytest

np = pytest.importorskip("numpy")
sf = pytest.importorskip("soundfile")
pytest.importorskip("scipy")

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "common"))

import worker as W  # noqa: E402
from moonpie_worker import Cancelled, JobError, SpecError  # noqa: E402
from moonpie_worker.context import Job, JobContext  # noqa: E402
from moonpie_worker.schema import validate  # noqa: E402

MANIFEST = json.loads((HERE / "manifest.json").read_text())
SCHEMA = MANIFEST["ops"]["convert"]["job_schema"]


# ---- manifest contract ----------------------------------------------------------------------------------------------

def test_manifest_contract():
    m = MANIFEST
    assert (m["id"], m["kind"], m["license"], m["default_op"]) == ("music-voice", "music", "GPL-3.0", "convert")
    assert m["commercial_use"] is True and "GPL-3.0" in m["license_note"] and m["license_note"] == W.LICENSE_NOTE
    assert m["python_env"] == "${MOONPIE_MUSIC_ENVS}/music-voice"
    assert all(p["path"].startswith("${MOONPIE_MUSIC_") for p in m["model_paths"])
    env = m["spawn"]["env"]
    assert env["HF_HUB_OFFLINE"] == "1" and env["TORCHDYNAMO_DISABLE"] == "1" and env["CUDA_DEVICE_ORDER"] == "PCI_BUS_ID"
    assert env["MUSIC_VOICE_MODELS"] == "${MOONPIE_MUSIC_MODELS}/seed-vc"
    assert env["SEEDVC_SRC"] == "${MOONPIE_MUSIC_ENVS}/../src/seed-vc"
    assert (m["eligible_gpus_default"], m["max_replicas"], m["capacity"], m["supports_park"]) == ([1, 2, 3], 1, 1, True)
    assert m["engine"] == {k: W.ENGINE[k] for k in m["engine"]}
    assert m["ops"]["convert"]["requires_model"] is True and SCHEMA["additionalProperties"] is False
    for key in ("vram_mb", "vram_peak_mb", "host_ram_mb"):
        assert isinstance(m[key], int) and m[key] > 0
    assert m["vram_mb"] >= m["vram_peak_mb"] > 0  # the pool places by vram_mb only: it must cover the measured peak
    for d in m["downloads"]:
        assert d["repo"] and d["revision"] and d["license"] and (d["size_bytes"] or d["repo"].startswith("git:"))
    names = [o["name"] for o in m["ops"]["convert"]["outputs"]]
    assert names == ["audio.wav", "vocals.wav", "instrumental.wav"] == [o["name"] for o in m["outputs"]]
    assert set(W.LICENSES.values()) <= {"GPL-3.0", "Apache-2.0", "MIT"}


def test_schema_defaults_and_required():
    spec = validate({"song_path": "song.wav", "voice_path": "v.wav"}, SCHEMA)
    assert spec == {"song_path": "song.wav", "voice_path": "v.wav", "vocals_path": None, "instrumental_path": None,
                    "pitch": "auto", "similarity": 0.7, "quality": "high", "seed": None, "normalize": True,
                    "reference_kind": "speech", "source_kind": "singing", "style_paths": [], "checkpoint_path": None,
                    "singer_range": None,
                    "key_match": "auto"}
    for missing in ("song_path", "voice_path"):
        fields = {"song_path": "a.wav", "voice_path": "b.wav"}
        del fields[missing]
        with pytest.raises(SpecError):
            validate(fields, SCHEMA)


@pytest.mark.parametrize("field,value", [
    ("song_path", ""), ("voice_path", 3), ("vocals_path", ""), ("pitch", 13), ("pitch", -13), ("pitch", "up"),
    ("pitch", 1.5), ("similarity", 1.1), ("similarity", -0.1), ("quality", "medium"), ("seed", -1), ("seed", 2 ** 31),
    ("normalize", None), ("extra", 1),
])
def test_schema_refuses(field, value):
    with pytest.raises(SpecError):
        validate({"song_path": "a.wav", "voice_path": "b.wav", field: value}, SCHEMA)


def test_schema_accepts_pitch_forms():
    for pitch in ("auto", -12, 0, 7, 12, 3.0):
        assert validate({"song_path": "a", "voice_path": "b", "pitch": pitch}, SCHEMA)["pitch"] == (
            pitch if pitch == "auto" else int(pitch))


def test_stems_go_together():
    w = W.MusicVoiceWorker.__new__(W.MusicVoiceWorker)
    with pytest.raises(SpecError):
        W.MusicVoiceWorker.check(w, "convert", validate({"song_path": "a", "voice_path": "b", "vocals_path": "v"}, SCHEMA))


# ---- mapping --------------------------------------------------------------------------------------------------------

def test_similarity_and_quality_mapping():
    assert [W.cfg_for(s) for s in (0, 0.35, 0.7, 1)] == [0.0, 0.35, 0.7, 1.0]
    assert (W.steps_for("fast"), W.steps_for("high")) == (10, 30)


@pytest.mark.parametrize("src,ref,expected", [
    (311.0, 115.6, -12),   # ACE female vocal -> male speaking voice (measured: estimate -13.1)
    (180.0, 115.0, 0),     # male song -> male voice
    (140.0, 220.0, 12),    # low male song -> female voice
    (356.7, 101.3, -12),   # never more than one octave
    (900.0, 80.0, -12),
    (261.8, 116.0, 0),     # live 2026-11-27: LeVo alto line -> male voice stays (was dropped an octave into bass)
    (247.7, 116.0, 0),     # live: ACE male tenor line -> male voice stays
    (440.0, 116.0, -12),   # a soprano line still comes down for a low male voice
    (120.0, 210.0, 12),    # a low male line goes up for a female voice
])
def test_auto_pitch_is_whole_octaves(src, ref, expected):
    out = W.resolve_pitch("auto", src, ref)
    assert out["mode"] == "auto" and out["semitones"] == expected and out["semitones"] % 12 == 0
    assert out["estimate"] == pytest.approx(W.semitones(ref, src) + W.SPEECH_TO_SINGING_SEMITONES, abs=0.01)


@pytest.mark.parametrize("src,ref,sung,expected", [
    (110.0, 110.0, False, 0),    # same pitch: dialogue stays where it is (a song would be compared +7 st)
    (110.0, 220.0, False, 12),   # a male line spoken by a female voice: up an octave
    (220.0, 110.0, False, -12),
    (120.0, 160.0, False, 5),    # whole semitones, not octaves: there is no band to stay in key with
    (100.0, 800.0, False, 12),   # never more than an octave
    (110.0, 165.0, True, 0),     # a sung reference sits ~7 st above that person's speech
])
def test_auto_pitch_for_dialogue_compares_speech_with_speech(src, ref, sung, expected):
    out = W.resolve_pitch("auto", src, ref, sung, True)
    assert out["mode"] == "auto-speech" and out["semitones"] == expected
    assert W.resolve_pitch(3, src, ref, sung, True) == {"mode": "manual", "semitones": 3, "estimate": None}
    # Songs are untouched by the new argument's default.
    assert W.resolve_pitch("auto", src, ref, sung) == W.resolve_pitch("auto", src, ref, sung, False)


def test_manual_pitch_and_missing_f0():
    assert W.resolve_pitch(5, 300.0, 100.0) == {"mode": "manual", "semitones": 5, "estimate": None}
    assert W.resolve_pitch("auto", None, 100.0)["semitones"] == 0
    assert W.resolve_pitch("auto", 200.0, 0.0)["semitones"] == 0


def test_shift_f0_and_voiced_median():
    f0 = np.array([0, 100, 200, 0, 400], dtype=np.float32)
    assert np.allclose(W.shift_f0(f0, 12), [0, 200, 400, 0, 800])
    assert np.allclose(W.shift_f0(f0, 0), f0)
    assert W.voiced_median(np.r_[np.zeros(50), np.full(20, 220.0)]) == pytest.approx(220.0)
    assert W.voiced_median(np.r_[np.zeros(50), np.full(5, 220.0)]) is None


# ---- chunking / crossfade -------------------------------------------------------------------------------------------

def test_chunk_windows_cover_with_overlap():
    spans = W.chunk_windows(2000, 903, 16)
    assert spans[0] == (0, 903) and spans[-1][1] == 2000
    for (a0, a1), (b0, b1) in zip(spans, spans[1:]):
        assert b0 == a1 - 16 and b1 - b0 <= 903
    assert W.chunk_windows(500, 903, 16) == [(0, 500)]
    assert W.chunk_windows(0, 903, 16) == []
    # a 600 s song with a 25 s reference: 30 - 25 = 5 s windows, still finite and covering
    total = int(600 * W.SR / W.HOP)
    spans = W.chunk_windows(total, W.CONTEXT_FRAMES - int(25 * W.SR / W.HOP), W.OVERLAP_FRAMES)
    assert spans[-1][1] == total and len(spans) < 200


def test_crossfade_join_length_and_continuity():
    hop, ov = 4, 16 * 4
    spans = W.chunk_windows(300, 100, 16)
    signal = np.sin(np.arange(300 * hop) / 30.0).astype(np.float32)
    chunks = [signal[a * hop:b * hop] for a, b in spans]
    out = W.crossfade_join(chunks, ov)
    assert len(out) == 300 * hop
    assert np.allclose(out, signal, atol=1e-5)  # identical overlaps: cos^2 + sin^2 = 1, seamless
    assert len(W.crossfade_join([], ov)) == 0


def test_crossfade_blends_different_chunks():
    a, b = np.ones(100, dtype=np.float32), np.zeros(100, dtype=np.float32)
    out = W.crossfade_join([a, b], 20)
    assert len(out) == 180 and out[79] == pytest.approx(1.0) and out[99] == pytest.approx(0.0, abs=1e-6)
    assert np.all(np.diff(out[80:100]) <= 1e-7)  # monotonic fade


def test_whisper_windows_like_upstream():
    assert W.whisper_windows(16000 * 20) == [(0, 16000 * 20, 0)]
    wins = W.whisper_windows(16000 * 70)
    assert wins[0] == (0, 480000, 0)
    assert wins[1] == (480000 - 80000, 480000 - 80000 + 480000, 250)
    assert wins[-1][1] == 16000 * 70
    kept = sum((e - s) // 320 + 1 - k for s, e, k in wins)
    assert abs(kept - 16000 * 70 // 320) <= len(wins)


def test_context_windows_keep_every_sample_once():
    wins = W.context_windows(16000 * 75, 480000, 16000)
    assert [(k0, k1) for _, _, k0, k1 in wins] == [(0, 480000), (480000, 960000), (960000, 1200000)]
    assert wins[1][:2] == (480000 - 16000, 960000 + 16000) and wins[0][0] == 0 and wins[-1][1] == 1200000


# ---- gate / loudness / mix ------------------------------------------------------------------------------------------

def tone(seconds, rate=48000, amp=0.3, hz=220.0):
    t = np.arange(int(seconds * rate)) / rate
    return (amp * np.sin(2 * np.pi * hz * t)).astype(np.float32)


def test_activity_mask_closes_on_silence():
    rate = 48000
    x = np.concatenate([np.zeros(rate), tone(1, rate), np.zeros(rate)])
    gate = W.activity_mask(x, rate)
    assert gate.shape == x.shape and gate[: rate // 2].max() < 0.01 and gate[-rate // 2:].max() < 0.01
    assert gate[int(1.2 * rate): int(1.8 * rate)].min() > 0.99
    assert W.activity_mask(np.zeros(0), rate).size == 0


def test_loudness_gain_matches_rms():
    rate = 48000
    original, converted = tone(2, rate, 0.2), tone(2, rate, 0.4)
    mask = np.ones(len(original), dtype=np.float32)
    gain = W.loudness_gain(converted, original, mask)
    assert gain == pytest.approx(0.5, rel=1e-3)
    assert W.loudness_gain(tone(2, rate, 1.0), tone(2, rate, 0.0001), mask) == pytest.approx(10 ** (-12 / 20))
    assert W.loudness_gain(np.zeros(100), original[:100], mask[:100]) == 1.0


def test_mix_down_normalises_and_keeps_stems_summing():
    rate = 48000
    inst = np.stack([tone(1, rate, 0.5), tone(1, rate, 0.4)], axis=1)
    voc = tone(1, rate, 0.5, 330.0)
    mix, v, i, gain = W.mix_down(inst, voc, normalize=True)
    assert abs(np.abs(mix).max() - 10 ** (-1 / 20)) < 1e-6
    assert np.allclose(v + i, mix, atol=1e-6) and v.shape == i.shape == mix.shape == (rate, 2)
    quiet = inst * 0.1
    mix2, _, _, g2 = W.mix_down(quiet, voc * 0.1, normalize=False)
    assert g2 == 1.0 and np.abs(mix2).max() < 0.2           # not normalised, untouched
    loud = inst * 3
    mix3, _, _, g3 = W.mix_down(loud, voc * 3, normalize=False)
    assert g3 < 1.0 and abs(np.abs(mix3).max() - 10 ** (-1 / 20)) < 1e-6  # clip guard


def test_resample_and_fit():
    x = tone(1, 44100)
    y = W.resample(x, 44100, 48000)
    assert len(y) == 48000 and W.resample(x, 44100, 44100) is not None
    assert W.fit_length(np.ones(5), 8).tolist() == [1, 1, 1, 1, 1, 0, 0, 0]
    assert W.to_stereo(np.ones(4)).shape == (4, 2) and W.to_mono(np.ones((4, 2))).shape == (4,)


def test_reference_preparation():
    rate = 24000
    x = np.concatenate([np.zeros(rate), tone(30, rate, 1.0), np.zeros(rate)])
    ref = W.prepare_reference(x, rate)
    assert len(ref) == int(W.REF_MAX_SECONDS * W.SR) and np.abs(ref).max() <= 0.95 + 1e-6
    assert np.abs(ref[:100]).max() > 0  # leading silence trimmed
    with pytest.raises(SpecError):
        W.prepare_reference(np.concatenate([np.zeros(rate), tone(0.5, rate)]), rate)
    with pytest.raises(SpecError):
        W.prepare_reference(np.zeros(rate * 5), rate)


# ---- whole jobs with a fake engine ----------------------------------------------------------------------------------

class FakeEngine:
    def __init__(self, models, source):
        self.parked = False
        self.closed = False
        self.calls = []

    def load(self, options, report):
        report("loading", 0.5)
        return self.describe()

    def describe(self):
        return {"separator": "fake"}

    def park(self):
        self.parked = True

    def unpark(self):
        self.parked = False

    def close(self):
        self.closed = True

    def begin_job(self):
        pass

    def end_job(self):
        return 2345

    def separate(self, song44, shifts, hooks, seed):
        self.calls.append(("separate", song44.shape, shifts))
        hooks.progress(0.2, "separating segment 1 of 1")
        return np.ascontiguousarray(song44 * 0.5, dtype=np.float32)

    def convert(self, vocal44, ref44, plan, hooks):
        self.calls.append(("convert", vocal44.shape, ref44.shape, dict(plan)))
        for step in range(plan["steps"]):
            if hooks.cancelled():
                raise Cancelled()
            hooks.progress(0.35 + 0.55 * (step + 1) / plan["steps"], f"diffusion step {step + 1} of {plan['steps']}")
            if getattr(self, "cancel_at", None) == step:
                self.ctx.request_cancel()
        pitch = W.resolve_pitch(plan["pitch"], 311.0, 115.0)
        return {"audio": (vocal44 * 2.0).astype(np.float32), "pitch": pitch, "source_median_hz": 311.0,
                "reference_median_hz": 115.0, "chunks": 3, "window_frames": 903, "reference_seconds": 2.0,
                "timings": {"features": 0.1}}


def song_file(path, seconds=3.0, rate=48000):
    voc = np.concatenate([np.zeros(int(rate * 0.5)), tone(seconds - 0.5, rate, 0.3, 330.0)])
    inst = tone(seconds, rate, 0.2, 110.0)
    sf.write(str(path), np.stack([inst + voc, inst + voc], axis=1), rate, subtype="PCM_24")
    return path


@pytest.fixture
def worker(monkeypatch):
    monkeypatch.setattr(W.MusicVoiceWorker, "engine_factory", FakeEngine)
    w = W.MusicVoiceWorker()
    w.load({}, lambda *a, **k: None)
    return w


@pytest.fixture
def files(tmp_path):
    song_file(tmp_path / "song.wav")
    sf.write(str(tmp_path / "voice.wav"), tone(3, 24000, 0.5, 120.0), 24000)
    return tmp_path


def run_job(worker, tmp_path, cancel_at=None, **fields):
    events = []
    fields.setdefault("song_path", "song.wav")
    fields.setdefault("voice_path", "voice.wav")
    spec = worker.validate("convert", fields)
    job = Job(id="mus_1", op="convert", spec=spec, output_dir=tmp_path / "out", input_dir=tmp_path)
    job.output_dir.mkdir(exist_ok=True)
    ctx = JobContext(job, events.append, read_roots=[tmp_path])
    worker.engine.ctx = ctx
    worker.engine.cancel_at = cancel_at
    meta = worker.run(job, ctx)
    return meta, ctx, events


def test_job_separates_converts_and_mixes(worker, files):
    meta, ctx, events = run_job(worker, files, quality="fast", seed=42)
    assert [f["name"] for f in ctx.files()] == ["audio.wav", "vocals.wav", "instrumental.wav"]
    out = files / "out"
    audio, rate = sf.read(str(out / "audio.wav"))
    vocals, _ = sf.read(str(out / "vocals.wav"))
    inst, _ = sf.read(str(out / "instrumental.wav"))
    info = sf.info(str(out / "audio.wav"))
    assert (info.subtype, info.channels, info.samplerate) == ("PCM_24", 2, 48000) and abs(info.duration - 3.0) < 1e-3
    assert abs(np.abs(audio).max() - 10 ** (-1 / 20)) < 1e-3
    assert np.allclose(vocals + inst, audio, atol=1e-4)
    assert [e["stage"] for e in events if e["type"] == "stage"] == ["separating", "converting", "mixing"]
    assert any(e["type"] == "progress" and e.get("message") == "diffusion step 10 of 10" for e in events)
    kind, shape, shifts = worker.engine.calls[0]
    assert kind == "separate" and shape == (int(3.0 * 44100), 2) and shifts == 1
    _, vshape, rshape, plan = worker.engine.calls[1]
    assert vshape == (int(3.0 * 44100),) and plan["steps"] == 10 and plan["cfg_rate"] == 0.7 and plan["seed"] == 42
    for key in ("engine", "quality", "steps", "seed", "pitch_shift", "seconds", "duration", "sample_rate", "license",
                "licenses", "commercial_use", "peak_vram_mb", "timings", "chunks", "vocal_gain_db"):
        assert key in meta, key
    assert meta["pitch_shift"] == -12 and meta["pitch_mode"] == "auto" and meta["pitch_note"] is None
    assert meta["separated"] is True and meta["peak_vram_mb"] == 2345 and meta["duration"] == 3.0
    assert meta["commercial_use"] is True and meta["license"] == "GPL-3.0"
    assert 0.5 < meta["sung_fraction"] < 1.0


def test_job_with_stems_skips_separation(worker, files):
    rate = 44100
    sf.write(str(files / "vocals.wav"), np.stack([tone(2, rate)] * 2, axis=1), rate)
    sf.write(str(files / "instrumental.wav"), tone(2, rate, 0.2, 110.0), rate)
    meta, ctx, events = run_job(worker, files, vocals_path="vocals.wav", instrumental_path="instrumental.wav",
                                quality="high", pitch=5, normalize=False)
    assert [c[0] for c in worker.engine.calls] == ["convert"]
    assert meta["separated"] is False and meta["sample_rate"] == 44100 and meta["steps"] == 30
    assert meta["pitch_shift"] == 5 and meta["pitch_mode"] == "manual" and "out of key" in meta["pitch_note"]
    assert [e["stage"] for e in events if e["type"] == "stage"] == ["separating", "converting", "mixing"]


def test_stems_of_different_length_are_refused(worker, files):
    sf.write(str(files / "vocals.wav"), tone(2, 44100), 44100)
    sf.write(str(files / "instrumental.wav"), tone(3, 44100), 44100)
    with pytest.raises(SpecError):
        run_job(worker, files, vocals_path="vocals.wav", instrumental_path="instrumental.wav")


@pytest.mark.parametrize("field", ["song_path", "voice_path"])
def test_paths_outside_roots_are_refused(worker, files, field):
    with pytest.raises(SpecError) as caught:
        run_job(worker, files, **{field: "/etc/hostname"})
    assert "outside" in caught.value.message
    with pytest.raises(SpecError):
        run_job(worker, files, **{field: "../../../../etc/passwd"})
    with pytest.raises(SpecError) as caught:
        run_job(worker, files, **{field: "missing.wav"})
    assert caught.value.http_status == 404


def test_stem_path_outside_roots_is_refused(worker, files):
    with pytest.raises(SpecError):
        run_job(worker, files, vocals_path="/etc/hostname", instrumental_path="song.wav")


def test_not_audio_is_refused(worker, files):
    (files / "notes.wav").write_text("hello")
    with pytest.raises(SpecError):
        run_job(worker, files, song_path="notes.wav")


def test_too_long_song_is_refused(worker, files, monkeypatch):
    monkeypatch.setattr(W, "MAX_SONG_SECONDS", 1.0)
    with pytest.raises(SpecError):
        run_job(worker, files)


def test_cancel_between_steps(worker, files):
    with pytest.raises(Cancelled):
        run_job(worker, files, cancel_at=2, quality="fast")
    assert not (files / "out" / "audio.wav").exists()


def test_engine_exception_becomes_failed_or_oom(worker, files, monkeypatch):
    def boom(*args):
        raise RuntimeError("CUDA out of memory. Tried to allocate 2 GiB")

    monkeypatch.setattr(worker.engine, "convert", boom)
    with pytest.raises(JobError) as caught:
        run_job(worker, files)
    assert caught.value.code == "out_of_memory"


def test_invalid_audio_fails(worker, files, monkeypatch):
    original = worker.engine.convert

    def nan_convert(*args):
        out = original(*args)
        out["audio"][10] = np.nan
        return out

    monkeypatch.setattr(worker.engine, "convert", nan_convert)
    with pytest.raises(JobError) as caught:
        run_job(worker, files)
    assert caught.value.code == "failed"


def test_park_unpark_and_unload(worker):
    worker.park()
    assert worker.engine.parked and worker.health()["parked"] is True
    worker.load({}, lambda *a, **k: None)
    assert not worker.engine.parked
    engine = worker.engine
    worker.unload()
    assert worker.engine is None and engine.closed


def test_unknown_load_option(monkeypatch):
    monkeypatch.setattr(W.MusicVoiceWorker, "engine_factory", FakeEngine)
    with pytest.raises(JobError):
        W.MusicVoiceWorker().load({"bogus": 1}, lambda *a, **k: None)


def test_parked_worker_refuses_jobs(worker, files):
    worker.park()
    with pytest.raises(JobError) as caught:
        run_job(worker, files)
    assert "not loaded" in caught.value.message


def test_dac_stub_and_weights_only_loads():
    W._install_dac_stub()
    from dac.nn.quantize import VectorQuantize  # noqa: F401 - the stub imports, building it fails loudly
    with pytest.raises(RuntimeError):
        VectorQuantize(1, 2, 3)
    torch = pytest.importorskip("torch")
    seen = {}
    original = torch.load
    try:
        torch.load = lambda *a, **k: seen.update(k)
        with W.weights_only_loads():
            torch.load("x", weights_only=False)
    finally:
        torch.load = original
    assert seen["weights_only"] is True and torch.load is original


def test_semitones():
    assert W.semitones(440.0, 220.0) == pytest.approx(12.0) and math.isclose(W.semitones(220.0, 220.0), 0.0)
