"""Unit tests of the music-levo worker without a GPU or weights: the job schema, lyric conversion to LeVo's structure
format, the style description, the parameter mappings, and a full run() through a fake engine (outputs, metadata,
progress stages, cancellation, the WAV licence comment).

Run: <music-levo env>/bin/python -m pytest workers/music-levo/tests -q
(the planning tests also run under workers/.venv; the run() tests need numpy + soundfile and are skipped without them)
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
from moonpie_worker.context import Job, JobContext  # noqa: E402
from moonpie_worker.errors import Cancelled  # noqa: E402
from moonpie_worker.schema import validate  # noqa: E402

MANIFEST = json.loads((HERE / "manifest.json").read_text())
SCHEMA = MANIFEST["ops"]["generate"]["job_schema"]
LYRICS = "[Verse]\nWalking down the road, I'm alone\nStars are shining bright!\n\n[Chorus]\nSing it loud, sing it now\nWe are home tonight\n"


def spec(**kw):
    return validate({"lyrics": LYRICS, **kw}, SCHEMA)


# ---- manifest -------------------------------------------------------------------------------------------------------

def test_manifest_contract():
    m = MANIFEST
    assert m["id"] == "music-levo" and m["kind"] == "music" and m["title"] == "LeVo 2 (SongGeneration v2)"
    assert m["license"] == "Tencent SongGeneration licence (non-commercial)" and m["commercial_use"] is False
    assert m["license_note"] == "Personal, research and education use only. Not for commercial or production use (Tencent licence)."
    assert m["python_env"] == "${MOONPIE_MUSIC_ENVS}/music-levo"
    assert all(p["path"].startswith(("${MOONPIE_MUSIC_MODELS}/levo2/", "${MOONPIE_RUNTIME}/src/SongGeneration/")) for p in m["model_paths"])
    env = m["spawn"]["env"]
    assert env["HF_HUB_OFFLINE"] == "1" and env["TORCHDYNAMO_DISABLE"] == "1" and env["CUDA_DEVICE_ORDER"] == "PCI_BUS_ID"
    assert (m["eligible_gpus_default"], m["home_gpu_default"], m["max_replicas"], m["capacity"]) == ([1, 2, 3], 2, 1, 1)
    assert (m["idle_ttl_s"], m["priority"], m["supports_park"]) == (300, 2, True)
    assert m["engine"]["id"] == "levo" and m["engine"]["max_seconds"] == 270 and m["engine"]["sample_rate"] == 48000
    assert m["ops"]["generate"]["requires_model"] is True and SCHEMA["additionalProperties"] is False
    for d in m["downloads"]:
        assert d["repo"] and d["revision"]


def test_schema_defaults():
    s = validate({}, SCHEMA)
    assert s == {"prompt": "", "lyrics": "", "instrumental": False, "negative_prompt": "", "vocal": "auto", "seconds": None,
                 "seed": None, "bpm": None, "key": None, "time_signature": None, "quality": "high", "style_strength": 0.5,
                 "weirdness": 0.5, "reference_audio": None, "stems": False, "normalize": True}


@pytest.mark.parametrize("field,value", [
    ("prompt", "x" * 1001), ("lyrics", "x" * 8001), ("negative_prompt", "x" * 301), ("vocal", "choir"),
    ("seconds", 9), ("seconds", 271), ("seed", -1), ("seed", 2 ** 31), ("bpm", 39), ("bpm", 221), ("key", "k" * 25),
    ("time_signature", "123456789"), ("quality", "ultra"), ("style_strength", 1.1), ("weirdness", -0.1),
    ("reference_audio", 5), ("stems", "yes"), ("unknown", 1),
])
def test_schema_refuses(field, value):
    with pytest.raises(SpecError) as caught:
        validate({field: value}, SCHEMA)
    assert caught.value.field.startswith(field)


def test_schema_accepts_blob_forms():
    for ref in ("UklGRg==", {"path": "ref.wav"}, {"base64": "UklGRg=="}, None):
        assert validate({"reference_audio": ref}, SCHEMA)["reference_audio"] == ref


# ---- lyrics ---------------------------------------------------------------------------------------------------------

def test_convert_english_suno_style():
    lyric, info = W.convert_lyrics("[Intro]\n\n" + LYRICS + "\n[Instrumental]\n[Outro]")
    assert lyric == ("[intro-short] ; [verse] Walking down the road I'm alone. Stars are shining bright. ; "
                     "[chorus] Sing it loud sing it now. We are home tonight. ; [inst-short] ; [outro-short]")
    assert info["sections"] == ["[intro-short]", "[verse]", "[chorus]", "[inst-short]", "[outro-short]"]
    assert not info["cjk"]


def test_convert_chinese_has_no_final_period_and_half_width():
    lyric, info = W.convert_lyrics("[Verse]\n雪花舞动在无尽的天际，\n情缘如同雪花般轻轻逝去。\n[Chorus]\n我怀抱着守护这片梦境！")
    assert lyric == "[verse] 雪花舞动在无尽的天际.情缘如同雪花般轻轻逝去 ; [chorus] 我怀抱着守护这片梦境"
    assert info["cjk"]


def test_convert_accepts_levo_format_unchanged():
    src = "[intro-medium] ; [verse] Trails wind through the forest. Trees stand tall. ; [chorus] Forest is home. ; [outro-medium]"
    assert W.convert_lyrics(src)[0] == src


@pytest.mark.parametrize("tag,want", [
    ("[Verse 2]", "[verse]"), ("[Pre-Chorus]", "[verse]"), ("[Hook]", "[chorus]"), ("[Chorus x2]", "[chorus]"),
    ("[Bridge]", "[bridge]"), ("[Intro]", "[intro-short]"), ("[Intro (long)]", "[intro-long]"), ("[intro-medium]", "[intro-medium]"),
    ("[Outro]", "[outro-short]"), ("[End]", "[outro-short]"), ("[Instrumental]", "[inst-short]"), ("[Guitar Solo]", "[inst-short]"),
    ("[Interlude medium]", "[inst-medium]"), ("[inst_long]", "[inst-long]"), ("[Banana]", None),
])
def test_map_section_tag(tag, want):
    assert W.map_section_tag(tag) == want


def test_convert_validation():
    with pytest.raises(SpecError) as caught:
        W.convert_lyrics("   ")
    assert caught.value.field == "lyrics"
    with pytest.raises(SpecError) as caught:
        W.convert_lyrics("[Intro]\n[Outro]")
    assert "at least one" in caught.value.message
    with pytest.raises(SpecError) as caught:
        W.convert_lyrics("[Verse]\nhello\n[Kazoo break]\nla")
    assert "unknown section" in caught.value.message
    lyric, info = W.convert_lyrics("just some words\nand more\n[Intro]\nsoft piano\n[Chorus]\n")
    assert lyric == "[verse] just some words. and more. ; [intro-short]"
    assert len(info["notes"]) == 3  # untagged text, words in [intro], empty chorus


def test_clean_line_punctuation():
    assert W.clean_lyric_line("  “Hello,” she said… can’t stop!!  ") == "Hello she said. can't stop"
    assert W.clean_lyric_line("(ooh) yeah -- 'quoted' rock'n'roll") == "ooh yeah -- quoted rock'n'roll"
    assert W.clean_lyric_line("...") == ""


# ---- description and mappings ---------------------------------------------------------------------------------------

def test_description():
    assert W.build_description("Pop, Happy\npiano and drums.", "female", 120, False) == "female, pop, happy, piano and drums, the bpm is 120."
    assert W.build_description("male, rock", "female", None, False) == "male, rock."  # the prompt's own gender wins
    assert W.build_description("", "auto", None, False) is None
    assert W.build_description("", "male", None, True) is None  # no vocal tag for pure music
    assert W.levo_description("pop.", False) == "[Musicality-very-high], pop."
    assert W.levo_description(None, False) == "[Musicality-very-high], ."
    assert W.levo_description("ambient.", True) == "[Musicality-very-high], [Pure-Music], ambient."
    assert W.levo_description(None, True) == "."


def test_mappings_keep_upstream_defaults_at_half():
    assert W.cfg_for(0.5) == 1.5 and W.cfg_for(0) == 1.0 and W.cfg_for(1) == 2.5
    assert W.sampling_for(0.5) == (0.9, 50) and W.sampling_for(0) == (0.6, 17) and W.sampling_for(1) == (1.2, 150)
    assert W.DIFFUSION_STEPS == {"high": 10, "fast": 5}


def test_plan_ignored_fields():
    plan = W.plan_job(spec(negative_prompt="no drums", key="C minor", time_signature="3/4", prompt="pop", bpm=90))
    assert plan["ignored"] == ["negative_prompt", "key", "time_signature"]
    assert plan["levo_description"] == "[Musicality-very-high], pop, the bpm is 90." and plan["cap_seconds"] == 270
    plan = W.plan_job(validate({"instrumental": True, "lyrics": "[Verse]\nla", "vocal": "male", "stems": True,
                                "prompt": "lofi", "seconds": 60}, SCHEMA))
    assert plan["ignored"] == ["lyrics", "vocal", "stems"] and plan["gen_type"] == "bgm" and plan["lyric"] == "."
    assert plan["stems"] is False and plan["cap_seconds"] == 60.0
    plan = W.plan_job(spec(prompt="pop", vocal="female", reference_audio={"path": "r.wav"}))
    assert plan["description"] is None and plan["ignored"] == ["prompt", "vocal"] and plan["use_reference"]


def test_safe_eval_replaces_omegaconf_eval():
    assert W.safe_eval("10*25+2") == 252
    for bad in ("__import__('os')", "open('x')", "[1]", "'a'*3"):
        with pytest.raises(Exception):
            W.safe_eval(bad)


def test_check_rejects_bad_lyrics_before_the_job_starts():
    worker = W.LevoWorker.__new__(W.LevoWorker)
    with pytest.raises(SpecError):
        worker.check("generate", validate({"prompt": "pop"}, SCHEMA))
    out = worker.check("generate", validate({"instrumental": True, "key": "  ", "prompt": " pop "}, SCHEMA))
    assert out["key"] is None and out["prompt"] == "pop"


def test_segments_for():
    assert W.LevoEngine.segments_for(25 * 30, False) == 1      # under 40 s: one window
    assert W.LevoEngine.segments_for(25 * 70, False) == 2
    assert W.LevoEngine.segments_for(25 * 270, False) == 9


# ---- run() with a fake engine ---------------------------------------------------------------------------------------

try:
    import numpy as np
    import soundfile as sf
    import torch
except ImportError:  # the shared workers/.venv has none of them: run these with the music-levo env
    np = sf = torch = None
needs_env = pytest.mark.skipif(torch is None, reason="needs numpy, soundfile and torch (music-levo env)")


class FakeEngine:
    """Stands in for LevoEngine: tokens end at `end_seconds` (EOS) unless the cap is shorter."""

    def __init__(self, end_seconds=40.0):
        self.end_seconds = end_seconds
        self.calls = []
        self.prompt_tok = None

    def token_counts(self, lyric, description):
        return len(lyric.split()), len(description.split())

    def compose(self, plan, reference, step):
        frames = int(min(self.end_seconds, plan["cap_seconds"]) * W.FRAME_RATE)
        total = int(plan["cap_seconds"] * W.FRAME_RATE) + W.CODEBOOK_DELAY
        for i in range(0, frames + W.CODEBOOK_DELAY, 50):
            step(i, total)
        self.calls.append(("compose", plan["temperature"], plan["top_k"], plan["cfg"]))
        return torch.zeros(1, 3, frames, dtype=torch.long), frames + W.CODEBOOK_DELAY

    def render(self, tokens, gen_type, steps, reference, segment):
        segment(0)
        n = int(tokens.shape[-1] / W.FRAME_RATE * 48000)
        t = np.arange(n) / 48000
        amp = {"mixed": 0.5, "vocal": 0.3, "bgm": 0.4}[gen_type]
        wave = (amp * np.sin(2 * np.pi * 440 * t)).astype(np.float32)
        self.calls.append(("render", gen_type, steps))
        return torch.from_numpy(np.stack([wave, wave]))


def make_worker(engine):
    worker = W.LevoWorker()
    worker.engine = engine
    return worker


def run_job(worker, tmp_path, cancel_at=None, **kw):
    events = []
    job = Job(id="j1", op="generate", spec=worker.validate("generate", {"lyrics": LYRICS, **kw}), output_dir=tmp_path)
    ctx = JobContext(job, events.append)
    if cancel_at is not None:
        orig = ctx.progress

        def progress(fraction, message=None, **extra):
            if extra.get("step", 0) >= cancel_at:
                ctx.request_cancel()
            orig(fraction, message, **extra)
        ctx.progress = progress
    meta = worker.run(job, ctx)
    return meta, events, ctx


@pytest.fixture
def no_cuda(monkeypatch):
    monkeypatch.setattr(torch.cuda, "reset_peak_memory_stats", lambda *a, **k: None)
    monkeypatch.setattr(torch.cuda, "max_memory_allocated", lambda *a, **k: 123 << 20)
    monkeypatch.setattr(torch.cuda, "max_memory_reserved", lambda *a, **k: 456 << 20)
    monkeypatch.setattr(torch.cuda, "empty_cache", lambda *a, **k: None)


@needs_env
@pytest.mark.usefixtures("no_cuda")
def test_run_song_writes_24bit_wav_with_licence_and_metadata(tmp_path):
    engine = FakeEngine(end_seconds=40)
    meta, events, ctx = run_job(make_worker(engine), tmp_path, prompt="pop", seed=7, weirdness=1, style_strength=0)
    info = sf.info(str(tmp_path / "audio.wav"))
    assert info.subtype == "PCM_24" and info.samplerate == 48000 and info.channels == 2
    assert abs(info.duration - 40) < 0.01
    with sf.SoundFile(str(tmp_path / "audio.wav")) as f:
        assert "non-commercial" in (f.comment or "")
    data, _ = sf.read(str(tmp_path / "audio.wav"))
    assert abs(np.abs(data).max() - 10 ** (-1 / 20)) < 1e-3
    assert [f["name"] for f in ctx.files()] == ["audio.wav"]
    assert meta["seed"] == 7 and meta["commercial_use"] is False and meta["truncated"] is False
    assert (meta["cfg"], meta["temperature"], meta["top_k"]) == (1.0, 1.2, 150)
    assert meta["duration"] == 40.0 and meta["seconds"] is None and meta["sample_rate"] == 48000 and meta["channels"] == 2
    assert meta["peak_vram_mb"] == 123 and meta["license"] == MANIFEST["license"] and meta["ignored"] == []
    for key in MANIFEST["ops"]["generate"]["result_metadata"]:
        assert key in meta, key
    stages = [e["stage"] for e in events if e["type"] == "stage"]
    assert stages == ["planning", "composing", "rendering"]
    assert engine.calls[-1] == ("render", "mixed", 10)


@needs_env
@pytest.mark.usefixtures("no_cuda")
def test_run_stems_share_one_gain_and_cap_truncates_with_fade(tmp_path):
    engine = FakeEngine(end_seconds=100)
    meta, _, ctx = run_job(make_worker(engine), tmp_path, stems=True, seconds=30, quality="fast")
    assert [f["name"] for f in ctx.files()] == ["audio.wav", "vocals.wav", "instrumental.wav"]
    assert [c[1] for c in engine.calls if c[0] == "render"] == ["mixed", "vocal", "bgm"]
    assert engine.calls[-1][2] == 5
    mix, _ = sf.read(str(tmp_path / "audio.wav"))
    voc, _ = sf.read(str(tmp_path / "vocals.wav"))
    assert abs(len(mix) / 48000 - 30) < 0.01 and meta["truncated"] is True
    assert abs(np.abs(voc).max() / np.abs(mix[: 48000 * 20]).max() - 0.6) < 0.01  # balance kept (0.3 / 0.5)
    assert np.abs(mix[-10:]).max() < 0.01  # faded out


@needs_env
@pytest.mark.usefixtures("no_cuda")
def test_run_instrumental_uses_bgm_and_random_seed(tmp_path):
    engine = FakeEngine(end_seconds=20)
    meta, _, ctx = run_job(make_worker(engine), tmp_path, instrumental=True, stems=True, lyrics="")
    assert [f["name"] for f in ctx.files()] == ["audio.wav"] and meta["ignored"] == ["stems"]
    assert engine.calls[-1] == ("render", "bgm", 10) and 0 <= meta["seed"] < 2 ** 31


@needs_env
@pytest.mark.usefixtures("no_cuda")
def test_run_cancel_between_lm_steps(tmp_path, monkeypatch):
    worker = make_worker(FakeEngine(end_seconds=200))
    monkeypatch.setattr(W, "PROGRESS_INTERVAL_S", 0.0)  # every LM step reports progress
    with pytest.raises(Cancelled):
        run_job(worker, tmp_path, cancel_at=300)
    assert not (tmp_path / "audio.wav").exists()


@needs_env
@pytest.mark.usefixtures("no_cuda")
def test_run_refuses_too_many_tokens(tmp_path):
    class Long(FakeEngine):
        def token_counts(self, lyric, description):
            return 601, 10
    with pytest.raises(SpecError) as caught:
        run_job(make_worker(Long()), tmp_path)
    assert caught.value.field == "lyrics"


@needs_env
@pytest.mark.usefixtures("no_cuda")
def test_run_not_loaded(tmp_path):
    worker = make_worker(None)
    with pytest.raises(W.JobError):
        run_job(worker, tmp_path)
