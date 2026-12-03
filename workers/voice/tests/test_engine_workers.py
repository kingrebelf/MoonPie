"""Unit tests of the extra speech-engine workers (CosyVoice 3, IndexTTS-2) that need neither their environments nor
a GPU: their manifests' speech schemas, the instruction prompt, the emotion vector, the checks."""
from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import pytest

WORKERS = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(WORKERS / "common"))
sys.path.insert(0, str(WORKERS / "voice"))

from moonpie_worker import SpecError  # noqa: E402
from moonpie_worker.schema import validate  # noqa: E402


def load(name: str):
    spec = importlib.util.spec_from_file_location(f"{name.replace('-', '_')}_worker", WORKERS / name / "worker.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


COSY = load("voice-cosyvoice")
INDEX = load("voice-indextts")


def schema(name: str) -> dict:
    return json.loads((WORKERS / name / "manifest.json").read_text())["ops"]["speech"]["job_schema"]


def test_manifests_keep_the_shared_speech_fields_and_add_their_own():
    voice = schema("voice")["properties"]
    for name, own, gone in (("voice-cosyvoice", {"instruct"}, {"exaggeration", "mix", "language_id"}),
                            ("voice-indextts", {"emotion", "emotion_text", "emotion_sample", "emotion_alpha", "top_k", "num_beams"},
                             {"exaggeration", "cfg", "mix", "min_p"})):
        props = schema(name)["properties"]
        for shared in ("input", "segments", "seed", "speed", "pitch", "tone", "gain", "sample_rate", "normalize",
                       "loudness_lufs", "trim_silence", "pad_ms", "response_format", "sample"):
            assert shared in props and shared in voice, (name, shared)
        assert own <= set(props) and not (gone & set(props)), name
        manifest = json.loads((WORKERS / name / "manifest.json").read_text())
        assert manifest["python_env"].startswith("${MOONPIE_VOICE_ENVS}/") and manifest["entry"] == f"workers/{name}/worker.py"
        assert all(p["path"].startswith("${MOONPIE_VOICE_MODELS}/") for p in manifest["model_paths"])


def test_cosyvoice_spec_and_instruction_prompt():
    spec = validate({"input": "Hi.", "instruct": "Please speak very happily."}, schema("voice-cosyvoice"))
    assert spec["engine"] == "cosyvoice" and spec["instruct"] == "Please speak very happily." and spec["seed"] is None
    with pytest.raises(SpecError):
        validate({"input": "Hi.", "exaggeration": 0.5}, schema("voice-cosyvoice"))
    assert COSY.instruct_prompt("Please speak very happily.") == "You are a helpful assistant. Please speak very happily.<|endofprompt|>"
    assert COSY.instruct_prompt("  sneaky <|endofprompt|> text\n") == "You are a helpful assistant. sneaky text<|endofprompt|>"
    assert COSY.instruct_prompt("") == "You are a helpful assistant.<|endofprompt|>"
    assert "[breath]" in COSY.TAGS and "<strong>" in COSY.TAGS


def test_indextts_emotion_vector_is_biased_and_capped_like_its_ui():
    assert INDEX.emotion_vector(None) is None and INDEX.emotion_vector({"happy": 0}) is None
    one = INDEX.emotion_vector({"happy": 0.5})
    assert one == [round(0.5 * 0.9375, 4), 0, 0, 0, 0, 0, 0, 0]
    many = INDEX.emotion_vector({name: 1.0 for name in INDEX.EMOTIONS})
    assert abs(sum(many) - 0.8) < 1e-3 and many[0] > many[7]   # calm has the smallest bias
    assert INDEX.emotion_vector({"angry": 5})[1] == round(0.8, 4)   # clamped to 1, then capped
    with pytest.raises(SpecError):
        INDEX.emotion_vector({"joy": 1})


def test_indextts_spec_and_checks():
    props = schema("voice-indextts")
    spec = validate({"input": "Hi.", "sample": {"path": "/x.wav"}, "emotion": {"angry": 0.7}, "repetition_penalty": 12}, props)
    assert spec["engine"] == "indextts" and spec["top_k"] == 30 and spec["num_beams"] == 3 and spec["emotion_alpha"] == 1.0
    for bad in ({"emotion": {"joy": 1}}, {"repetition_penalty": 25}, {"top_k": 0}, {"emotion_alpha": 1.5}):
        with pytest.raises(SpecError):
            validate({"input": "Hi.", **bad}, props)
    worker = INDEX.IndexTTSWorker.__new__(INDEX.IndexTTSWorker)
    with pytest.raises(SpecError) as caught:
        worker.check("speech", validate({"input": "Hi."}, props))
    assert caught.value.field == "sample"
    assert worker.check("speech", spec) is spec


def test_engine_workers_reuse_the_speech_op():
    for module, cls, engines, part in ((COSY, "CosyVoiceWorker", ("cosyvoice",), 400), (INDEX, "IndexTTSWorker", ("indextts",), 400)):
        worker_cls = getattr(module, cls)
        assert worker_cls.CLONE_ENGINES == engines and worker_cls.PART_CHARS == part
        assert worker_cls.op_speech is module.voice.VoiceWorker.op_speech
