"""Unit tests of the music-ace worker without a GPU or ACE-Step: schema, parameter mapping, key / time-signature parsing,
the plan handed to the engine, and whole jobs through Worker.run() with a fake engine (outputs, metadata, stages,
cancellation, park / unload).

Run: ${MOONPIE_MUSIC_ENVS}/music-ace/bin/python -m pytest workers/music-ace/tests
(needs numpy + soundfile; any interpreter with those and pytest works).
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

np = pytest.importorskip("numpy")
sf = pytest.importorskip("soundfile")

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "common"))

import worker as W  # noqa: E402
from moonpie_worker import Cancelled, JobError, SpecError  # noqa: E402
from moonpie_worker.context import Job, JobContext  # noqa: E402
from moonpie_worker.schema import validate  # noqa: E402

MANIFEST = json.loads((HERE / "manifest.json").read_text())
SCHEMA = MANIFEST["ops"]["generate"]["job_schema"]


# ---- manifest contract ----------------------------------------------------------------------------------------------

def test_manifest_contract():
    m = MANIFEST
    assert (m["id"], m["kind"], m["title"], m["license"]) == ("music-ace", "music", "ACE-Step 1.5 XL", "MIT")
    assert m["commercial_use"] is True and m["license_note"] == "MIT. Songs you make may be used commercially."
    assert m["python_env"] == "${MOONPIE_MUSIC_ENVS}/music-ace"
    assert all(p["path"].startswith("${MOONPIE_MUSIC_") for p in m["model_paths"])
    env = m["spawn"]["env"]
    assert env["HF_HUB_OFFLINE"] == "1" and env["TORCHDYNAMO_DISABLE"] == "1" and env["CUDA_DEVICE_ORDER"] == "PCI_BUS_ID"
    assert (m["eligible_gpus_default"], m["home_gpu_default"], m["max_replicas"], m["capacity"]) == ([1, 2, 3], 1, 1, 1)
    assert (m["idle_ttl_s"], m["priority"], m["supports_park"]) == (300, 2, True)
    assert m["engine"] == {"id": "ace", "label": "ACE-Step 1.5 XL", "license": "MIT", "max_seconds": 600,
                           "sample_rate": 48000, "channels": 2}
    assert m["ops"]["generate"]["requires_model"] is True and SCHEMA["additionalProperties"] is False
    for key in ("vram_mb", "vram_peak_mb", "host_ram_mb"):
        assert isinstance(m[key], int) and m[key] > 0
    assert m["vram_peak_mb"] >= m["vram_mb"]
    for d in m["downloads"]:
        assert d["repo"] and d["revision"] and (d["size_bytes"] or d["repo"].startswith("git:"))


def test_schema_defaults():
    spec = validate({}, SCHEMA)
    assert spec == {"prompt": "", "lyrics": "", "instrumental": False, "negative_prompt": "", "vocal": "auto",
                    "seconds": None, "seed": None, "bpm": None, "key": None, "time_signature": None,
                    "quality": "high", "style_strength": 0.5, "weirdness": 0.5, "reference_audio": None,
                    "stems": False, "normalize": True, "singer": "", "language": None}


@pytest.mark.parametrize("field,value", [
    ("prompt", "x" * 1001), ("lyrics", "x" * 8001), ("negative_prompt", "x" * 301), ("vocal", "choir"),
    ("seconds", 9.9), ("seconds", 601), ("seed", -1), ("seed", 2 ** 31), ("bpm", 39), ("bpm", 221), ("bpm", 120.5),
    ("key", "x" * 25), ("time_signature", "123456789"), ("quality", "medium"), ("style_strength", 1.1),
    ("weirdness", -0.1), ("instrumental", "yes"), ("stems", 1), ("normalize", None), ("reference_audio", ""),
    ("extra", 1),
])
def test_schema_refuses(field, value):
    with pytest.raises(SpecError) as caught:
        validate({field: value}, SCHEMA)
    assert caught.value.field.startswith(field)


def test_schema_accepts_blob_forms_and_nulls():
    for ref in ("UklGRg==", {"path": "ref.wav"}, {"base64": "UklGRg=="}, None):
        assert validate({"reference_audio": ref}, SCHEMA)["reference_audio"] == ref
    spec = validate({"seconds": 60, "bpm": 120.0, "seed": 7, "key": None, "time_signature": None}, SCHEMA)
    assert spec["bpm"] == 120 and isinstance(spec["bpm"], int)


# ---- mapping --------------------------------------------------------------------------------------------------------

def test_style_strength_mapping():
    assert [W.guidance_for(s, "high") for s in (0, 0.5, 1)] == [3.0, 7.0, 11.0]
    assert [W.guidance_for(s, "fast") for s in (0, 0.5, 1)] == [1.0, 1.0, 1.0]
    assert [W.lm_cfg_for(s) for s in (0, 0.5, 1)] == [1.5, 2.0, 2.5]


def test_weirdness_mapping():
    assert W.sampling_for(0) == (0.6, 0.8) and W.sampling_for(0.5) == (0.85, 0.9) and W.sampling_for(1) == (1.1, 1.0)


@pytest.mark.parametrize("text,expected", [
    ("C major", "C major"), ("c", "C major"), ("F# minor", "F# minor"), ("f#m", "F# minor"), ("Am", "A minor"),
    ("Bb maj", "Bb major"), ("E♭ minor", "Eb minor"), ("G-minor", "G minor"), ("  D  min ", "D minor"),
    ("H major", None), ("C dorian", None), ("", None), (None, None),
])
def test_normalize_key(text, expected):
    assert W.normalize_key(text) == expected


def test_time_signatures():
    assert [W.normalize_time_signature(t) for t in ("4/4", "3/4", "6/8", "2/4", " 4 / 4 ", "4")] == ["4", "3", "6", "2", "4", "4"]
    assert [W.normalize_time_signature(t) for t in ("5/4", "7/8", "12/8", None)] == [None, None, None, None]
    assert [W.time_signature_label(v) for v in ("4", 3, "6", "", None, "N/A")] == ["4/4", "3/4", "6/8", None, None, None]


def test_caption_folds_vocal_choice():
    assert W.build_caption("dreamy synth pop", "female", False) == "dreamy synth pop, female vocals"
    assert W.build_caption("dreamy synth pop", "male", False) == "dreamy synth pop, male vocals"
    assert W.build_caption("dreamy synth pop", "auto", False) == "dreamy synth pop"
    assert W.build_caption("jazz with female vocals", "female", False) == "jazz with female vocals"
    assert W.build_caption("lofi beat", "female", True) == "lofi beat, instrumental, no vocals"
    assert W.build_caption("", "male", False) == "male vocals"


def spec_of(**fields):
    return W.MusicAceWorker.check(None, "generate", validate(fields, SCHEMA))


def test_plan_high_and_fast():
    plan = W.build_plan(spec_of(prompt="rock", lyrics="[Verse]\nla la", quality="high", style_strength=1), 5)
    assert (plan["dit"], plan["steps"], plan["shift"], plan["guidance_scale"]) == ("acestep-v15-xl-sft", 50, 1.0, 11.0)
    assert plan["seed"] == 5 and plan["lyrics"] == "[Verse]\nla la" and not plan["write_lyrics"] and plan["ignored"] == []
    plan = W.build_plan(spec_of(prompt="rock", lyrics="x", quality="fast"), 5)
    assert (plan["dit"], plan["steps"], plan["shift"], plan["guidance_scale"]) == ("acestep-v15-xl-turbo", 8, 3.0, 1.0)


def test_plan_ignored_fields():
    plan = W.build_plan(spec_of(prompt="ambient", lyrics="words", instrumental=True, vocal="male", stems=True,
                                key="H dorian", time_signature="7/8"), 1)
    assert plan["lyrics"] == "[Instrumental]" and plan["instrumental"] is True
    assert sorted(plan["ignored"]) == ["key", "lyrics", "stems", "time_signature", "vocal"]
    assert plan["key"] is None and plan["time_signature"] is None


def test_plan_writes_lyrics_when_empty():
    plan = W.build_plan(spec_of(prompt="sad country ballad"), 1)
    assert plan["write_lyrics"] is True and plan["lyrics"] == ""
    assert W.build_plan(spec_of(prompt="x", instrumental=True), 1)["write_lyrics"] is False


def test_plan_passes_metadata():
    plan = W.build_plan(spec_of(bpm=128, key="f#m", time_signature="6/8", seconds=90, negative_prompt=" metal ",
                                weirdness=0), 3)
    assert (plan["bpm"], plan["key"], plan["time_signature"], plan["seconds"]) == (128, "F# minor", "6", 90.0)
    assert plan["negative_prompt"] == "metal" and (plan["temperature"], plan["top_p"]) == (0.6, 0.8)


def test_peak_normalize_and_stats():
    x = np.array([[0.25, -0.5], [0.1, 0.0]])
    y = W.peak_normalize(x)
    assert abs(np.abs(y).max() - 10 ** (-1 / 20)) < 1e-9
    assert W.peak_normalize(np.zeros((4, 2))).max() == 0
    assert W.audio_stats(np.zeros((0, 2)))["peak"] == 0.0


# ---- whole jobs with a fake engine ----------------------------------------------------------------------------------

class FakeEngine:
    def __init__(self, ckpt):
        self.ckpt = ckpt
        self.parked = False
        self.lm_name = "fake-lm"
        self.swaps = 0
        self.swap_seconds = 0.0
        self.calls = []
        self.closed = False

    def load(self, options, report):
        report("loading", 0.5)
        self.options = options
        return self.describe()

    def describe(self):
        return {"lm": self.lm_name, "active": "high"}

    def park(self):
        self.parked = True

    def unpark(self):
        self.parked = False

    def close(self):
        self.closed = True

    def generate(self, plan, hooks, reference_path):
        self.calls.append((plan, reference_path, Path(reference_path).read_bytes() if reference_path else None))
        hooks.stage("planning", 0.02)
        hooks.stage("composing", 0.45)
        for step in range(plan["steps"]):
            if hooks.cancelled():
                raise Cancelled()
            hooks.progress(0.45 + 0.4 * (step + 1) / plan["steps"], f"step {step + 1} of {plan['steps']}")
            if getattr(self, "cancel_at", None) == step:
                self.ctx.request_cancel()
        hooks.stage("rendering", 0.86)
        seconds = plan["seconds"] or 12.0
        t = np.arange(int(seconds * 48000)) / 48000
        audio = np.stack([0.3 * np.sin(2 * np.pi * 220 * t), 0.2 * np.sin(2 * np.pi * 330 * t)], axis=1)
        return {"audio": audio.astype(np.float32), "sample_rate": 48000, "lyrics": plan["lyrics"] or "[Verse]\nmade up",
                "lyrics_generated": plan["write_lyrics"], "instrumental": plan["instrumental"],
                "lrc": None if plan["instrumental"] else "[00:01.00]made up\n",
                "used": {"bpm": plan["bpm"] or 96, "key": plan["key"] or "D minor",
                         "time_signature": plan["time_signature"] or "4", "duration": seconds, "caption": plan["caption"],
                         "language": "en"},
                "timings": {"generate": 1.5}, "peak_vram_mb": 1234}


@pytest.fixture
def worker(monkeypatch, tmp_path):
    monkeypatch.setattr(W.MusicAceWorker, "engine_factory", FakeEngine)
    w = W.MusicAceWorker()
    w.load({}, lambda *a, **k: None)
    return w


def run_job(worker, tmp_path, cancel_at=None, **fields):
    events = []
    spec = worker.validate("generate", fields)
    job = Job(id="mus_1", op="generate", spec=spec, output_dir=tmp_path / "out", input_dir=tmp_path)
    job.output_dir.mkdir(exist_ok=True)
    ctx = JobContext(job, events.append, read_roots=[tmp_path])
    worker.engine.ctx = ctx
    worker.engine.cancel_at = cancel_at
    meta = worker.run(job, ctx)
    return meta, ctx, events


def test_job_writes_24bit_stereo_master_and_lrc(worker, tmp_path):
    meta, ctx, events = run_job(worker, tmp_path, prompt="synth pop", lyrics="[Verse]\nhello", seconds=20, seed=42,
                                vocal="female", quality="fast", bpm=120)
    names = [f["name"] for f in ctx.files()]
    assert names == ["audio.wav", "lyrics.lrc"]
    info = sf.info(str(tmp_path / "out" / "audio.wav"))
    assert (info.subtype, info.channels, info.samplerate) == ("PCM_24", 2, 48000)
    assert abs(info.duration - 20) < 0.01
    data, _ = sf.read(str(tmp_path / "out" / "audio.wav"))
    assert abs(np.abs(data).max() - 10 ** (-1 / 20)) < 1e-3
    assert (tmp_path / "out" / "lyrics.lrc").read_text().startswith("[00:01.00]")
    for key in ("engine", "model", "quality", "prompt", "lyrics", "instrumental", "vocal", "seed", "seconds", "duration",
                "bpm", "key", "time_signature", "style_strength", "weirdness", "guidance_scale", "steps", "temperature",
                "sample_rate", "channels", "license", "commercial_use", "ignored", "peak_vram_mb", "timings"):
        assert key in meta, key
    assert meta["engine"] == "ace" and meta["model"] == "acestep-v15-xl-turbo" and meta["seed"] == 42
    assert meta["caption"] == "synth pop, female vocals" and meta["time_signature"] == "4/4" and meta["key"] == "D minor"
    assert meta["commercial_use"] is True and meta["license"] == "MIT" and meta["ignored"] == []
    assert meta["duration"] == 20.0 and meta["channels"] == 2 and meta["steps"] == 8
    stages = [e["stage"] for e in events if e["type"] == "stage"]
    assert stages == ["planning", "composing", "rendering"]
    assert any(e["type"] == "progress" and e.get("message") == "step 8 of 8" for e in events)


def test_job_draws_a_seed_and_reports_lm_choices(worker, tmp_path):
    meta, _, _ = run_job(worker, tmp_path, prompt="folk", lyrics="la")
    assert 0 <= meta["seed"] < 2 ** 31 and meta["quality"] == "high" and meta["guidance_scale"] == 7.0
    assert meta["seconds"] == 12.0 and meta["seconds_requested"] is None and meta["bpm"] == 96


def test_instrumental_job_has_no_lrc_and_lists_ignored(worker, tmp_path):
    meta, ctx, _ = run_job(worker, tmp_path, prompt="ambient", lyrics="ignored words", instrumental=True, stems=True,
                           normalize=False, seconds=10)
    assert [f["name"] for f in ctx.files()] == ["audio.wav"]
    assert meta["instrumental"] is True and sorted(meta["ignored"]) == ["lyrics", "stems"]
    data, _ = sf.read(str(tmp_path / "out" / "audio.wav"))
    assert abs(np.abs(data).max() - 0.3) < 1e-3  # not normalised


def test_reference_audio_is_passed_as_a_temp_file_and_removed(worker, tmp_path):
    ref = tmp_path / "ref.wav"
    sf.write(str(ref), np.zeros((4800, 2)), 48000)
    run_job(worker, tmp_path, prompt="x", lyrics="y", reference_audio={"path": "ref.wav"}, seconds=10)
    plan, path, raw = worker.engine.calls[-1]
    assert raw == ref.read_bytes() and path.endswith(".wav") and not Path(path).exists()


def test_reference_outside_roots_is_refused(worker, tmp_path):
    with pytest.raises(SpecError):
        run_job(worker, tmp_path, prompt="x", reference_audio={"path": "/etc/hostname"})


def test_cancel_between_steps(worker, tmp_path):
    with pytest.raises(Cancelled):
        run_job(worker, tmp_path, cancel_at=2, prompt="x", lyrics="y", seconds=10)
    assert not (tmp_path / "out" / "audio.wav").exists()


def test_invalid_audio_fails(worker, tmp_path, monkeypatch):
    original = worker.engine.generate

    def nan_generate(plan, hooks, ref):
        out = original(plan, hooks, ref)
        out["audio"][0, 0] = np.nan
        return out

    monkeypatch.setattr(worker.engine, "generate", nan_generate)
    with pytest.raises(JobError) as caught:
        run_job(worker, tmp_path, prompt="x", lyrics="y", seconds=10)
    assert caught.value.code == "failed"


def test_engine_exception_becomes_failed_or_oom(worker, tmp_path, monkeypatch):
    def boom(plan, hooks, ref):
        raise RuntimeError("CUDA out of memory. Tried to allocate 2 GiB")

    monkeypatch.setattr(worker.engine, "generate", boom)
    with pytest.raises(JobError) as caught:
        run_job(worker, tmp_path, prompt="x")
    assert caught.value.code == "out_of_memory"


def test_park_unpark_and_unload(worker):
    worker.park()
    assert worker.engine.parked and worker.health()["parked"] is True
    worker.load({}, lambda *a, **k: None)
    assert not worker.engine.parked
    engine = worker.engine
    worker.unload()
    assert worker.engine is None and engine.closed


def test_unknown_load_option(monkeypatch):
    monkeypatch.setattr(W.MusicAceWorker, "engine_factory", FakeEngine)
    w = W.MusicAceWorker()
    with pytest.raises(JobError):
        w.load({"bogus": 1}, lambda *a, **k: None)


def test_parked_worker_refuses_jobs(worker, tmp_path):
    worker.park()
    with pytest.raises(JobError) as caught:
        run_job(worker, tmp_path, prompt="x")
    assert "not loaded" in caught.value.message


def test_audio_suffix_sniffing():
    assert W._audio_suffix(b"RIFF....WAVE") == ".wav" and W._audio_suffix(b"fLaC....") == ".flac"
    assert W._audio_suffix(b"ID3\x04....") == ".mp3" and W._audio_suffix(b"OggS....") == ".ogg"
    assert W._audio_suffix(b"\x00\x00\x00\x20ftypM4A ") == ".m4a"


# ---- fp16 helpers (CPU, tiny modules) -------------------------------------------------------------------------------

def test_keep_submodules_fp32_casts_at_the_boundary():
    torch = pytest.importorskip("torch")

    class Tiny(torch.nn.Module):
        def __init__(self):
            super().__init__()
            self.encoder = torch.nn.Linear(4, 4)
            self.decoder = torch.nn.Linear(4, 4)

    model = Tiny().half()
    assert W.keep_submodules_fp32(model, ("encoder", "missing")) == ["encoder"]
    assert model.encoder.weight.dtype == torch.float32 and model.decoder.weight.dtype == torch.float16
    seen = {}
    model.encoder.register_forward_hook(lambda m, i, o: seen.update(dtype=i[0].dtype))
    out = model.encoder(torch.ones(2, 4, dtype=torch.float16))
    assert seen["dtype"] == torch.float32 and out.dtype == torch.float16
    assert W.keep_submodules_fp32(model, ("encoder",)) == []  # idempotent


# ---- VRAM pre-flight ------------------------------------------------------------------------------------------------

def test_preflight_need_is_measured_not_aces():
    # ACE's own check wanted ~5.0 GB for 270 s and 10.5 GB for 600 s; songs peak ~2 GB above the loaded model.
    assert W.preflight_need_gb(None) == pytest.approx(2.1)
    assert W.preflight_need_gb(30) == pytest.approx(2.1)
    assert W.preflight_need_gb(270) == pytest.approx(2.45)
    assert W.preflight_need_gb(600) == pytest.approx(3.0)
    assert W.preflight_need_gb(600, batch=2) == pytest.approx(4.0)


def test_measured_preflight_passes_with_3_5_gb_and_refuses_below(monkeypatch):
    import types as _t
    gpu = _t.ModuleType("acestep.gpu_config")
    free = {"gb": 3.5}
    gpu.get_effective_free_vram_gb = lambda: free["gb"]
    monkeypatch.setitem(sys.modules, "acestep", _t.ModuleType("acestep"))
    monkeypatch.setitem(sys.modules, "acestep.gpu_config", gpu)
    assert W._measured_preflight(None, 1, 270.0, 7.0) is None  # the 2026-11-27 failure case now runs
    free["gb"] = 1.0
    out = W._measured_preflight(None, 1, 270.0, 7.0)
    assert out["success"] is False and out["audios"] == [] and "need ~2.5 GB, only 1.0 GB" in out["error"]


# ---- singer words kept through the LM's caption rewrite ------------------------------------------------------------

def test_keep_singer_adds_back_only_dropped_words():
    cap = "A warm male vocal over acoustic guitar."
    assert W.keep_singer(cap, "") == cap
    assert W.keep_singer(cap, "tenor voice, raspy, belting vocals") == \
        "A warm male vocal over acoustic guitar. Vocals: tenor voice, raspy, belting vocals."
    assert W.keep_singer("Raspy tenor voice, belting vocals", "tenor voice, raspy, belting vocals") == \
        "Raspy tenor voice, belting vocals"
    assert W.keep_singer("", "choir backing vocals") == "choir backing vocals"


def test_plan_carries_singer_but_not_for_instrumentals():
    spec = validate({"prompt": "rock", "lyrics": "[Verse]\nla", "singer": "tenor voice"}, SCHEMA)
    assert W.build_plan(spec, 1)["singer"] == "tenor voice"
    spec = validate({"prompt": "rock", "instrumental": True, "singer": "tenor voice"}, SCHEMA)
    assert W.build_plan(spec, 1)["singer"] == ""


def test_singer_wrapper_edits_lm_metadata_and_is_undone():
    class LLM:
        def generate_with_stop_condition(self, **kw):
            return {"success": True, "metadata": {"caption": "A warm male vocal."}, "audio_codes": ""}
    eng = W.AceEngine.__new__(W.AceEngine)
    eng.llm_handler = LLM()
    undo = eng._keep_singer_words("raspy, choir backing vocals")
    out = eng.llm_handler.generate_with_stop_condition()
    assert out["metadata"]["caption"] == "A warm male vocal. Vocals: raspy, choir backing vocals."
    undo()
    assert "generate_with_stop_condition" not in eng.llm_handler.__dict__
    assert eng._keep_singer_words("")() is None


def test_plan_carries_the_lyric_language_of_a_translation():
    spec = validate({"prompt": "pop", "lyrics": "[Verse]\nhola luna", "language": "es"}, SCHEMA)
    assert W.build_plan(spec, 1)["language"] == "es"
    assert W.build_plan(validate({"prompt": "pop", "lyrics": "[Verse]\nla"}, SCHEMA), 1)["language"] is None
    spec = validate({"prompt": "pop", "instrumental": True, "language": "es"}, SCHEMA)
    assert W.build_plan(spec, 1)["language"] is None
    with pytest.raises(SpecError):
        validate({"prompt": "pop", "lyrics": "la", "language": "klingon"}, SCHEMA)


def test_edit_params_tell_the_dit_the_lyric_language():
    edit = MANIFEST["ops"]["edit"]["job_schema"]
    spec = validate({"mode": "cover", "source_audio": {"path": "/x.wav"}, "lyrics": "[Verse]\nbonjour", "language": "fr"}, edit)
    plan = W.build_edit_plan(spec, 3, 60.0)
    assert plan["language"] == "fr"
    assert W.edit_params(plan, "/x.wav", plan["lyrics"])["vocal_language"] == "fr"
    plain = W.build_edit_plan(validate({"mode": "cover", "source_audio": {"path": "/x.wav"}, "lyrics": "la la"}, edit), 3, 60.0)
    assert W.edit_params(plain, "/x.wav", "la la")["vocal_language"] == "unknown"
