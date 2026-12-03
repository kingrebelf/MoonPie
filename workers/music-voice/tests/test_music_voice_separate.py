"""The `separate` op (vocals + backing track stems) without a GPU: manifest contract, schema, the stem arithmetic and
whole jobs through Worker.run() with the fake engine of test_music_voice_units (outputs sum to the song, stages,
metadata, path refusal, cancellation, errors).

Run: workers/.venv/bin/python -m pytest workers/music-voice/tests
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

np = pytest.importorskip("numpy")
sf = pytest.importorskip("soundfile")
pytest.importorskip("scipy")

sys.path.insert(0, str(Path(__file__).resolve().parent))

from test_music_voice_units import MANIFEST, FakeEngine, W, song_file, tone  # noqa: E402
from moonpie_worker import Cancelled, JobError, SpecError  # noqa: E402
from moonpie_worker.context import Job, JobContext  # noqa: E402
from moonpie_worker.schema import validate  # noqa: E402

SCHEMA = MANIFEST["ops"]["separate"]["job_schema"]


# ---- manifest / schema ----------------------------------------------------------------------------------------------

def test_manifest_has_separate_op():
    op = MANIFEST["ops"]["separate"]
    assert op["requires_model"] is True and SCHEMA["additionalProperties"] is False
    assert [o["name"] for o in op["outputs"]] == ["audio.wav", "vocals.wav", "instrumental.wav"]
    assert MANIFEST["default_op"] == "convert"  # the voice swap stays the default
    for key in ("vocals_found", "vocal_level_db", "demucs_shifts", "license_note"):
        assert key in op["result_metadata"]


def test_schema_defaults():
    assert validate({"song_path": "a.wav"}, SCHEMA) == {"song_path": "a.wav", "quality": "high", "seed": None,
                                                       "normalize": False}


@pytest.mark.parametrize("fields", [
    {}, {"song_path": ""}, {"song_path": "a", "quality": "medium"}, {"song_path": "a", "seed": -1},
    {"song_path": "a", "voice_path": "b"}, {"song_path": "a", "normalize": "yes"},
])
def test_schema_refuses(fields):
    with pytest.raises(SpecError):
        validate(fields, SCHEMA)


def test_check_does_not_apply_convert_rules():
    w = W.MusicVoiceWorker.__new__(W.MusicVoiceWorker)
    spec = validate({"song_path": "a"}, SCHEMA)
    assert W.MusicVoiceWorker.check(w, "separate", spec) is spec


# ---- arithmetic -----------------------------------------------------------------------------------------------------

def test_split_stems_sums_to_the_song():
    rate = 8000
    song = np.stack([tone(1, rate, 0.4, 220.0), tone(1, rate, 0.3, 330.0)], axis=1)
    vocals = song[:, 0] * 0.5  # mono estimate, shorter than the song
    mix, voc, inst, gain = W.split_stems(song, vocals[:-100], normalize=False)
    assert gain == 1.0 and mix.shape == voc.shape == inst.shape == (rate, 2)
    assert np.allclose(mix, song, atol=1e-6) and np.allclose(voc + inst, mix, atol=1e-6)
    mix, voc, inst, gain = W.split_stems(song, vocals, normalize=True)
    assert abs(np.abs(mix).max() - 10 ** (-1 / 20)) < 1e-6 and np.allclose(voc + inst, mix, atol=1e-6)


def test_split_stems_pulls_down_a_clipping_song():
    song = np.full((100, 2), 1.5, dtype=np.float32)
    mix, _, _, gain = W.split_stems(song, song * 0.2, normalize=False)
    assert gain < 1.0 and np.abs(mix).max() <= 1.0


# ---- whole jobs -----------------------------------------------------------------------------------------------------

@pytest.fixture
def worker(monkeypatch):
    monkeypatch.setattr(W.MusicVoiceWorker, "engine_factory", FakeEngine)
    w = W.MusicVoiceWorker()
    w.load({}, lambda *a, **k: None)
    return w


@pytest.fixture
def files(tmp_path):
    song_file(tmp_path / "song.wav")
    return tmp_path


def run_separate(worker, tmp_path, **fields):
    events = []
    fields.setdefault("song_path", "song.wav")
    spec = worker.validate("separate", fields)
    job = Job(id="mus_2", op="separate", spec=spec, output_dir=tmp_path / "out", input_dir=tmp_path)
    job.output_dir.mkdir(exist_ok=True)
    ctx = JobContext(job, events.append, read_roots=[tmp_path])
    worker.engine.ctx = ctx
    return worker.run(job, ctx), ctx, events


def test_separate_writes_two_stems_that_sum_to_the_song(worker, files):
    meta, ctx, events = run_separate(worker, files, quality="fast", seed=7)
    assert [f["name"] for f in ctx.files()] == ["audio.wav", "vocals.wav", "instrumental.wav"]
    out = files / "out"
    song, _ = sf.read(str(files / "song.wav"))
    audio, rate = sf.read(str(out / "audio.wav"))
    vocals, _ = sf.read(str(out / "vocals.wav"))
    inst, _ = sf.read(str(out / "instrumental.wav"))
    assert rate == 48000 and audio.shape == song.shape
    assert np.allclose(audio, song, atol=1e-4)  # normalize off: the song's own level
    assert np.allclose(vocals + inst, audio, atol=1e-4)
    # The fake separator returns half the song as "vocals".
    assert np.allclose(vocals, song * 0.5, atol=2e-3)
    assert [c[0] for c in worker.engine.calls] == ["separate"]  # no voice conversion
    assert worker.engine.calls[0][2] == 1  # fast = one shift
    assert [e["stage"] for e in events if e["type"] == "stage"] == ["separating", "mixing"]
    assert meta["engine"] == "htdemucs_ft" and meta["seed"] == 7 and meta["demucs_shifts"] == 1
    assert meta["vocals_found"] is True and meta["peak_vram_mb"] == 2345 and meta["duration"] == 3.0
    assert meta["commercial_use"] is True and meta["license"] == "MIT" and meta["channels_in"] == 2
    assert set(MANIFEST["ops"]["separate"]["result_metadata"]) == set(meta)


def test_high_quality_uses_two_shifts_and_normalize(worker, files):
    meta, _, _ = run_separate(worker, files, normalize=True)
    assert worker.engine.calls[0][2] == 2 and meta["quality"] == "high"
    audio, _ = sf.read(str(files / "out" / "audio.wav"))
    assert abs(np.abs(audio).max() - 10 ** (-1 / 20)) < 1e-3


def test_mono_upload_and_instrumental_report(worker, files, monkeypatch):
    sf.write(str(files / "mono.wav"), tone(2, 22050, 0.3, 110.0), 22050)
    monkeypatch.setattr(worker.engine, "separate", lambda song44, shifts, hooks, seed: np.zeros_like(song44))
    meta, _, _ = run_separate(worker, files, song_path="mono.wav")
    assert meta["channels_in"] == 1 and meta["sample_rate"] == 22050 and meta["vocals_found"] is False
    assert sf.info(str(files / "out" / "vocals.wav")).channels == 2


def test_separate_refuses_paths_outside_roots(worker, files):
    with pytest.raises(SpecError):
        run_separate(worker, files, song_path="/etc/hostname")
    with pytest.raises(SpecError):
        run_separate(worker, files, song_path="../../../../etc/passwd")


def test_separate_refuses_short_and_bad_audio(worker, files):
    sf.write(str(files / "short.wav"), tone(0.5, 16000), 16000)
    with pytest.raises(SpecError):
        run_separate(worker, files, song_path="short.wav")
    (files / "notes.wav").write_text("hello")
    with pytest.raises(SpecError):
        run_separate(worker, files, song_path="notes.wav")


def test_separate_cancel_and_errors(worker, files, monkeypatch):
    def cancelled(song44, shifts, hooks, seed):
        raise W._StopRequested("cancelled")

    monkeypatch.setattr(worker.engine, "separate", cancelled)
    with pytest.raises(Cancelled):
        run_separate(worker, files)
    assert not (files / "out" / "vocals.wav").exists()

    def oom(*args):
        raise RuntimeError("CUDA out of memory. Tried to allocate 1 GiB")

    monkeypatch.setattr(worker.engine, "separate", oom)
    with pytest.raises(JobError) as caught:
        run_separate(worker, files)
    assert caught.value.code == "out_of_memory"

    monkeypatch.setattr(worker.engine, "separate", lambda song44, *a: np.full_like(song44, np.nan))
    with pytest.raises(JobError) as caught:
        run_separate(worker, files)
    assert caught.value.code == "failed"


def test_parked_worker_refuses_separation(worker, files):
    worker.park()
    with pytest.raises(JobError):
        run_separate(worker, files)
