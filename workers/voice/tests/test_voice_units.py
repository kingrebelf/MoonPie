"""Unit tests of the voice worker's pure pieces (no GPU, no models): parameter mapping and clamping, Kokoro blending
math, the plan of parts from the server's markup segments, silence trimming, output encoding arguments, and the
speech op's schema in manifest.json.

Run: workers/.venv/bin/python -m pytest workers/voice/tests   (NumPy tests are skipped without NumPy; run them with
the voice environment's Python and PYTHONPATH pointing at a pytest install).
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
SPEECH = MANIFEST["ops"]["speech"]["job_schema"]
TTS = MANIFEST["ops"]["tts"]["job_schema"]


# ---- parameter mapping and clamping ---------------------------------------------------------------------------------

def test_speech_schema_defaults_keep_the_old_behaviour():
    spec = validate({"input": "Hello."}, SPEECH)
    assert spec["seed"] is None and spec["mix"] == [] and spec["segments"] == []
    assert spec["sample_rate"] == 24000 and spec["normalize"] is False and spec["trim_silence"] is False
    assert (spec["exaggeration"], spec["cfg"], spec["temperature"]) == (0.5, 0.5, 0.8)
    assert (spec["top_p"], spec["min_p"], spec["repetition_penalty"]) == (1.0, 0.05, None)
    assert spec["language_id"] == "" and validate({"input": "Hallo.", "engine": "chatterbox_mtl", "language_id": "de"}, SPEECH)["engine"] == "chatterbox_mtl"
    assert spec["language"] == "" and spec["loudness_lufs"] == -16


@pytest.mark.parametrize("field,value", [
    ("exaggeration", 1.6), ("cfg", -0.1), ("temperature", 0.0), ("top_p", 0.05), ("min_p", 0.6),
    ("repetition_penalty", 2.6), ("language_id", "xx"), ("engine", "indextts"), ("seed", -1), ("seed", 2 ** 31), ("sample_rate", 11025), ("language", "j"),
    ("loudness_lufs", -5), ("mix", [{"voice": "a", "weight": 1}] * 4),
    ("segments", [{"text": "x", "pause_ms": 6000}]), ("segments", [{"text": "x", "speed": 3}]),
])
def test_speech_schema_refuses_out_of_range(field, value):
    with pytest.raises(SpecError) as caught:
        validate({"input": "Hello.", field: value}, SPEECH)
    assert caught.value.field.startswith(field)


def test_tts_schema_takes_the_sampling_fields_with_defaults():
    spec = validate({"text": "Hi."}, TTS)
    assert spec["seed"] is None and spec["top_p"] == 1.0 and spec["min_p"] == 0.05 and spec["repetition_penalty"] is None


def test_clamp():
    assert W.clamp(3, 0.5, 2) == 2 and W.clamp(0.1, 0.5, 2) == 0.5 and W.clamp(1.25, 0.5, 2) == 1.25


def test_check_refuses_a_mix_on_chatterbox_and_a_sample_on_kokoro():
    worker = W.VoiceWorker.__new__(W.VoiceWorker)
    spec = validate({"input": "Hi.", "engine": "chatterbox", "mix": [{"voice": "af_heart", "weight": 1}]}, SPEECH)
    with pytest.raises(SpecError) as caught:
        worker.check("speech", spec)
    assert caught.value.field == "mix"
    spec = validate({"input": "Hi.", "engine": "kokoro", "sample": {"path": "/x.wav"}}, SPEECH)
    with pytest.raises(SpecError):
        worker.check("speech", spec)
    spec = validate({"input": "Hi.", "voice": "nova"}, SPEECH)
    assert worker.check("speech", spec)["voice"] == "af_nova"


# ---- blending -------------------------------------------------------------------------------------------------------

def test_mix_weights_normalise_merge_and_drop_zeros():
    shares = W.mix_weights([{"voice": "af_heart", "weight": 3}, {"voice": "am_michael", "weight": 1},
                            {"voice": "bf_emma", "weight": 0}])
    assert shares == [("af_heart", 0.75), ("am_michael", 0.25)]
    merged = W.mix_weights([{"voice": "af_heart", "weight": 1}, {"voice": "af_heart", "weight": 1}, {"voice": "am_echo", "weight": 2}])
    assert merged == [("af_heart", 0.5), ("am_echo", 0.5)]
    assert abs(sum(w for _, w in W.mix_weights([{"voice": "a", "weight": 0.3}, {"voice": "b", "weight": 0.3}, {"voice": "c", "weight": 0.3}])) - 1) < 1e-9


@pytest.mark.parametrize("mix", [[], [{"voice": "a", "weight": 0}], [{"voice": "a", "weight": -1}], [{"voice": "", "weight": 1}],
                                 [{"voice": v, "weight": 1} for v in "abcd"]])
def test_mix_weights_refuse(mix):
    with pytest.raises(SpecError):
        W.mix_weights(mix)


def test_blend_packs_is_the_weighted_mean():
    np = pytest.importorskip("numpy")
    a, b, c = np.ones((510, 1, 256)), np.zeros((510, 1, 256)), np.full((510, 1, 256), 4.0)
    out = W.blend_packs([a, b, c], [0.5, 0.25, 0.25])
    assert out.shape == (510, 1, 256) and np.allclose(out, 0.5 + 0 + 1.0)
    with pytest.raises(ValueError):
        W.blend_packs([a], [0.5, 0.5])


# ---- parts from markup segments -------------------------------------------------------------------------------------

def test_plan_parts_plain_text_is_the_old_split():
    spec = {"input": "One. Two.", "segments": [], "pad_ms": 160}
    assert W.plan_parts(spec) == [("One. Two.", 1.0, 0)]
    long = ("A sentence here. " * 120).strip()
    parts = W.plan_parts({"input": long, "segments": [], "pad_ms": 160})
    assert len(parts) > 1 and all(len(t) <= W.TTS_MAX_CHARS for t, _, _ in parts)
    assert [p for _, _, p in parts] == [160] * (len(parts) - 1) + [0]


def test_plan_parts_segments_speed_and_pauses():
    spec = {"input": "Hi there. Slow now. End.", "pad_ms": 160, "segments": [
        {"text": "", "speed": 1.0, "pause_ms": 300},
        {"text": "Hi there.", "speed": 1.0, "pause_ms": 800},
        {"text": "Slow now.", "speed": 0.7, "pause_ms": 0},
        {"text": "End.", "speed": 5, "pause_ms": 9000},
    ]}
    assert W.plan_parts(spec) == [("", 1.0, 300), ("Hi there.", 1.0, 800), ("Slow now.", 0.7, 0), ("End.", 2.0, 5000)]


def test_plan_parts_words_only_and_fallback():
    assert W.plan_parts({"input": "...", "segments": [{"text": "...", "speed": 1, "pause_ms": 0}], "pad_ms": 0}) == [("...", 1.0, 0)]


# ---- output ---------------------------------------------------------------------------------------------------------

def test_trim_silence_cuts_both_ends_and_keeps_a_margin():
    np = pytest.importorskip("numpy")
    sr = 24000
    speech = (np.sin(np.arange(sr) * 0.1) * 0.3).astype(np.float32)
    audio = np.concatenate([np.zeros(sr, np.float32), speech, np.zeros(sr // 2, np.float32)])
    out, cut = W.trim_silence(audio, sr)
    assert abs(len(out) - (sr + 2 * int(sr * 0.06))) <= sr // 100
    assert 1300 <= cut <= 1400
    silent = np.zeros(sr, np.float32)
    assert W.trim_silence(silent, sr) == (silent, 0)


def test_output_rate_and_encoder_args():
    assert W.output_rate("opus", 44100) == 48000 and W.output_rate("opus", 16000) == 16000 and W.output_rate("mp3", 44100) == 44100
    assert W.encoder_args("wav", 24000, False, -16) is None and W.encoder_args("pcm", 24000, False, -16) is None
    wav = W.encoder_args("wav", 48000, False, -16)
    assert wav == ["-ar", "48000", "-c:a", "pcm_s16le", "-f", "wav"]
    mp3 = W.encoder_args("mp3", 24000, True, -14)
    assert mp3[:4] == ["-af", "loudnorm=I=-14:TP=-1.5:LRA=11", "-ar", "24000"] and "libmp3lame" in mp3
    assert W.encoder_args("pcm", 24000, True, -50)[1] == "loudnorm=I=-30:TP=-1.5:LRA=11"
    assert W.encoder_args("opus", 22050, False, -16)[:2] == ["-ar", "48000"]


def test_mtl_languages_match_the_schema():
    assert sorted(W.MTL_LANGUAGES) == sorted(x for x in SPEECH["properties"]["language_id"]["enum"] if x)
    assert TTS["properties"]["engine"]["enum"] == ["kokoro", "chatterbox", "chatterbox_mtl"]


def test_tts_params_pick_each_models_repetition_default():
    worker = W.VoiceWorker.__new__(W.VoiceWorker)
    for engine, want in (("chatterbox", 1.2), ("chatterbox_mtl", 2.0), ("kokoro", 1.2)):
        spec = validate({"input": "Hi.", "engine": engine}, SPEECH)
        spec["sample"] = ""
        assert worker.tts_params(spec, None)["repetition_penalty"] == want
    spec = validate({"input": "Hi.", "engine": "chatterbox_mtl", "repetition_penalty": 1.3}, SPEECH)
    assert worker.tts_params(spec, None)["repetition_penalty"] == 1.3


# ---- parts shared out across replicas (split / help_dir) -----------------------------------------------------------

class FakeCtx:
    def __init__(self, root: Path):
        self.root = root
        self.outputs: list[str] = []

    def path(self, name: str) -> Path:
        target = self.root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        return target

    def add_output(self, name, kind, **extra):
        self.outputs.append(name)

    def stage(self, *args, **kwargs):
        pass

    def progress(self, *args, **kwargs):
        pass

    def check_cancelled(self):
        pass

    def preview(self, kind, data=None, **extra):
        self.previews = getattr(self, "previews", [])
        self.previews.append({"kind": kind, "data": data, **extra})


def fake_worker(spoken: list, delay: float = 0.0):
    """A voice worker whose engine writes each part as samples equal to its seed, and records what it spoke."""
    import time as _time

    import numpy as np
    worker = W.VoiceWorker.__new__(W.VoiceWorker)
    worker.kvoices = list(W.KOKORO_FALLBACK)

    def say(q, ctx):
        _time.sleep(delay)
        spoken.append(q["text"])
        q["voice_used"] = "chatterbox-default"
        return np.full(100, float(q["seed"] % 1000), dtype=np.float32)

    worker.say = say
    worker.before_say = lambda p, ctx: None
    return worker


TEXT = [{"text": f"Sentence number {n}.", "pause_ms": 0} for n in range(6)]


def speech_spec(**extra):
    spec = validate({"input": " ".join(s["text"] for s in TEXT), "engine": "chatterbox", "segments": TEXT, "seed": 7,
                     "response_format": "wav", **extra}, SPEECH)
    spec["sample"] = ""
    return spec


def test_schema_has_split_and_help_dir_off_by_default():
    spec = validate({"input": "Hi."}, SPEECH)
    assert spec["split"] is False and spec["help_dir"] is None


def test_chatterbox_parts_stay_under_its_length_limit():
    worker = W.VoiceWorker.__new__(W.VoiceWorker)
    assert worker.part_chars("chatterbox") == W.CHATTERBOX_PART_CHARS == 400
    assert worker.part_chars("kokoro") == W.TTS_MAX_CHARS
    long = " ".join(["This sentence has a few words in it."] * 30)
    assert all(len(text) <= 400 for text, _, _ in W.plan_parts({"input": long, "segments": []}, worker.part_chars("chatterbox")))


def test_claim_is_taken_once_and_not_in_a_missing_folder(tmp_path):
    assert W.claim_part(tmp_path, 3) is True
    assert W.claim_part(tmp_path, 3) is False
    assert W.claim_part(tmp_path / "gone", 0) is False


def test_shared_speech_matches_the_unshared_take(tmp_path):
    import numpy as np
    alone: list = []
    one = FakeCtx(tmp_path / "alone")
    result = fake_worker(alone).op_speech(speech_spec(), one)
    assert result["parts_from_other_gpus"] == 0
    # A helper that runs first takes every part (from the end); the main job then only joins them.
    main_ctx = FakeCtx(tmp_path / "main")
    shared = main_ctx.path("parts")
    shared.mkdir()
    helped: list = []
    out = fake_worker(helped).op_speech(speech_spec(help_dir=str(shared)), FakeCtx(tmp_path / "helper"))
    assert out["helper"] is True and out["parts_spoken"] == [0, 1, 2, 3, 4, 5]
    assert helped == [s["text"] for s in reversed(TEXT)]
    mine: list = []
    joined = fake_worker(mine).op_speech(speech_spec(split=True), main_ctx)
    assert mine == [] and joined["parts_from_other_gpus"] == 6 and joined["voice"] == "chatterbox-default"
    assert (one.root / "speech.wav").read_bytes() == (main_ctx.root / "speech.wav").read_bytes()
    assert not shared.exists()   # the parts folder is gone once the file is written
    assert np.isfinite(result["duration_s"])


def test_a_part_given_back_is_spoken_by_the_main_job(tmp_path):
    main_ctx = FakeCtx(tmp_path / "main")
    shared = main_ctx.path("parts")
    shared.mkdir()
    for i in range(6):
        assert W.claim_part(shared, i)
    import numpy as np
    for i in (0, 1, 2, 4):
        W.save_part(shared, i, np.full(100, float(7 + i), dtype=np.float32))
    (shared / "3.claim").unlink()   # a helper failed on part 3
    old = time_ago(shared / "5.claim", W.HELP_STALE_S + 5)   # and went quiet on part 5
    assert old
    mine: list = []
    joined = fake_worker(mine).op_speech(speech_spec(split=True), main_ctx)
    assert mine == ["Sentence number 3.", "Sentence number 5."] and joined["parts_from_other_gpus"] == 4
    alone = FakeCtx(tmp_path / "alone")
    fake_worker([]).op_speech(speech_spec(), alone)
    assert (alone.root / "speech.wav").read_bytes() == (main_ctx.root / "speech.wav").read_bytes()


def time_ago(path: Path, seconds: float) -> bool:
    import os
    import time as _time
    then = _time.time() - seconds
    os.utime(path, (then, then))
    return path.stat().st_mtime <= then + 1


def test_main_and_helpers_running_together_share_the_parts(tmp_path):
    import threading
    main_ctx = FakeCtx(tmp_path / "main")
    shared = main_ctx.path("parts")
    shared.mkdir()
    mine: list = []
    theirs: list = [[], []]
    results: dict = {}

    def helper(n):
        results[n] = fake_worker(theirs[n], delay=0.05).op_speech(speech_spec(help_dir=str(shared)), FakeCtx(tmp_path / f"h{n}"))

    threads = [threading.Thread(target=helper, args=(n,)) for n in range(2)]
    for thread in threads:
        thread.start()
    joined = fake_worker(mine, delay=0.05).op_speech(speech_spec(split=True), main_ctx)
    for thread in threads:
        thread.join()
    everyone = mine + theirs[0] + theirs[1]
    assert sorted(everyone) == sorted(s["text"] for s in TEXT)   # each part spoken exactly once
    assert mine and (theirs[0] or theirs[1])
    alone = FakeCtx(tmp_path / "alone")
    fake_worker([]).op_speech(speech_spec(), alone)
    assert (alone.root / "speech.wav").read_bytes() == (main_ctx.root / "speech.wav").read_bytes()
    assert joined["parts_from_other_gpus"] == len(theirs[0]) + len(theirs[1])


def test_kokoro_and_single_part_requests_are_never_shared(tmp_path):
    ctx = FakeCtx(tmp_path / "k")
    shared = ctx.path("parts")
    spoken: list = []
    spec = speech_spec(help_dir=str(shared))
    spec["segments"] = [TEXT[0]]
    assert fake_worker(spoken).op_speech(spec, FakeCtx(tmp_path / "h"))["parts_spoken"] == []
    assert spoken == []


# ---- streamed speech (stream_pcm, for stream_format "sse") -------------------------------------------------------

def test_schema_has_stream_pcm_off_by_default():
    assert validate({"input": "Hi."}, SPEECH)["stream_pcm"] is False


def test_streamed_parts_arrive_in_order_and_add_up_to_the_file(tmp_path):
    np = pytest.importorskip("numpy")
    segments = [{"text": "One.", "pause_ms": 300}, {"text": "", "pause_ms": 200}, {"text": "Two.", "pause_ms": 0}]
    spec = validate({"input": "One. Two.", "engine": "chatterbox", "segments": segments, "seed": 3, "response_format": "pcm",
                     "stream_pcm": True, "split": True}, SPEECH)
    spec["sample"] = ""
    ctx = FakeCtx(tmp_path / "s")
    spoken: list = []
    result = fake_worker(spoken).op_speech(spec, ctx)
    assert result["streamed"] is True and spoken == ["One.", "Two."]
    previews = ctx.previews
    assert [p["kind"] for p in previews] == ["audio"] * 3
    assert [p["part"] for p in previews] == [0, 1, 2] and all(p["parts"] == 3 and p["sample_rate"] == 24000 for p in previews)
    # A split request is not shared out while it streams: no parts folder was made.
    assert not (tmp_path / "s" / "parts").exists()
    # The pieces, joined, are the file (pcm: no loudness or trim here).
    assert b"".join(p["data"] for p in previews) == (tmp_path / "s" / "speech.pcm").read_bytes()
    assert len(previews[1]["data"]) == 24000 * 200 // 1000 * 2


def test_big_parts_stream_in_pieces():
    sent = []

    class Ctx:
        def preview(self, kind, data=None, **extra):
            sent.append((kind, len(data), extra["part"]))

    W.stream_parts(Ctx(), b"\0" * (W.STREAM_CHUNK_BYTES * 2 + 10), 4, 9)
    assert sent == [("audio", W.STREAM_CHUNK_BYTES, 4), ("audio", W.STREAM_CHUNK_BYTES, 4), ("audio", 10, 4)]
    W.stream_parts(Ctx(), b"", 5, 9)
    assert len(sent) == 3


def test_unstreamed_speech_sends_no_previews(tmp_path):
    pytest.importorskip("numpy")
    ctx = FakeCtx(tmp_path / "q")
    fake_worker([]).op_speech(speech_spec(), ctx)
    assert getattr(ctx, "previews", []) == []


# ---- Chatterbox copies (MOONPIE_VOICE_CHATTERBOX_ENGINES) ---------------------------------------------------------

@pytest.mark.parametrize("value,expected", [(None, 1), ("", 1), ("1", 1), ("3", 3), (" 2 ", 2), ("0", 1), ("-4", 1),
                                            ("99", W.MAX_CHATTERBOX_ENGINES), ("three", 1)])
def test_chatterbox_engine_count(value, expected):
    assert W.chatterbox_engine_count(value) == expected


def test_copies_raise_the_workers_job_slots(monkeypatch, tmp_path):
    monkeypatch.setenv("NUMBA_CACHE_DIR", str(tmp_path))
    monkeypatch.setenv("MOONPIE_VOICE_CHATTERBOX_ENGINES", "3")
    w = W.VoiceWorker()
    w.configure(None)
    assert w.cb_engines == 3
    assert w.capacity == 4   # one slot per copy, and one for Kokoro and listening
    monkeypatch.delenv("MOONPIE_VOICE_CHATTERBOX_ENGINES")
    w = W.VoiceWorker()
    w.configure(None)
    assert (w.cb_engines, w.capacity) == (1, MANIFEST["capacity"])


def test_manifest_declares_copies():
    copies = MANIFEST["copies"]
    assert copies["env"] == "MOONPIE_VOICE_CHATTERBOX_ENGINES"
    assert copies["max"] == W.MAX_CHATTERBOX_ENGINES
    assert copies["vram_mb_each"] > 0 and copies["host_ram_mb_each"] > 0
