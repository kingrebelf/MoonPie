"""Unit tests of the music-ace `edit` op (repaint, cover, extend) without a GPU or ACE-Step: the schema, the region
and strength mapping, the GenerationParams handed to ACE, and whole edit jobs through Worker.run() with a fake engine.

Run: workers/.venv/bin/python -m pytest workers/music-ace/tests
(the GenerationParams check needs ACE-Step: run it in the music-ace env, or set MOONPIE_ACE_STEP_SRC)
"""
from __future__ import annotations

import ast
import importlib.util
import json
import os
import sys
from pathlib import Path

import pytest

np = pytest.importorskip("numpy")
sf = pytest.importorskip("soundfile")

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "common"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import worker as W  # noqa: E402
from moonpie_worker import SpecError  # noqa: E402
from moonpie_worker.context import Job, JobContext  # noqa: E402
from moonpie_worker.schema import validate  # noqa: E402
from test_music_ace_units import FakeEngine  # noqa: E402

MANIFEST = json.loads((HERE / "manifest.json").read_text())
SCHEMA = MANIFEST["ops"]["edit"]["job_schema"]
SRC = {"path": "song.wav"}


def edit_spec(**fields):
    fields.setdefault("source_audio", SRC)
    return W.MusicAceWorker.check(None, "edit", validate(fields, SCHEMA))


# ---- manifest / schema ----------------------------------------------------------------------------------------------

def test_edit_op_contract():
    op = MANIFEST["ops"]["edit"]
    assert op["requires_model"] is True and SCHEMA["additionalProperties"] is False
    assert SCHEMA["required"] == ["mode", "source_audio"]
    assert SCHEMA["properties"]["mode"]["enum"] == list(W.EDIT_MODES)
    assert [o["name"] for o in op["outputs"]] == ["audio.wav", "lyrics.lrc"]
    for key in ("mode", "start", "end", "extend_seconds", "strength", "source_seconds"):
        assert key in op["result_metadata"]


def test_edit_schema_defaults():
    spec = validate({"mode": "cover", "source_audio": SRC}, SCHEMA)
    assert spec == {"mode": "cover", "source_audio": SRC, "prompt": "", "lyrics": "", "instrumental": False,
                    "vocal": "auto", "start": None, "end": None, "extend_seconds": None, "extend_side": "end",
                    "strength": 0.5, "seed": None, "bpm": None, "key": None, "time_signature": None,
                    "quality": "high", "style_strength": 0.5, "normalize": True, "language": None}


@pytest.mark.parametrize("field,value", [
    ("mode", "lego"), ("mode", "extract"), ("start", -1), ("end", 601), ("extend_seconds", 4), ("extend_seconds", 241),
    ("extend_side", "middle"), ("strength", 1.5), ("quality", "medium"), ("weirdness", 0.5), ("reference_audio", None),
])
def test_edit_schema_refuses(field, value):
    with pytest.raises(SpecError) as caught:
        validate({"mode": "repaint", "source_audio": SRC, field: value}, SCHEMA)
    assert caught.value.field.startswith(field)


def test_edit_schema_needs_mode_and_source():
    with pytest.raises(SpecError):
        validate({"mode": "cover"}, SCHEMA)
    with pytest.raises(SpecError):
        validate({"source_audio": SRC}, SCHEMA)


def test_check_refuses_a_too_short_stretch():
    with pytest.raises(SpecError) as caught:
        edit_spec(mode="repaint", start=10, end=10.5)
    assert caught.value.field == "end"
    assert edit_spec(mode="repaint", start=10, end=11)["end"] == 11


# ---- mapping --------------------------------------------------------------------------------------------------------

def test_cover_strengths():
    assert W.cover_strengths(0) == (1.0, 0.3)
    assert W.cover_strengths(0.5) == (0.7, 0.15)
    assert W.cover_strengths(1) == (0.4, 0.0)
    assert W.cover_strengths(7) == (0.4, 0.0)


def test_region_repaint():
    assert W.edit_region(edit_spec(mode="repaint", start=12, end=30), 120.0) == (12.0, 30.0, 120.0)
    # null end = the end of the song; an end a hair past the end is the end
    assert W.edit_region(edit_spec(mode="repaint", start=100), 120.0) == (100.0, 120.0, 120.0)
    assert W.edit_region(edit_spec(mode="repaint", start=100, end=120.2), 120.0) == (100.0, 120.0, 120.0)
    with pytest.raises(SpecError, match="past the end"):
        W.edit_region(edit_spec(mode="repaint", start=130, end=140), 120.0)
    with pytest.raises(SpecError, match="at least 1 s"):
        W.edit_region(edit_spec(mode="repaint", start=119.5, end=125), 120.0)
    with pytest.raises(SpecError, match="end is required"):
        W.edit_region(edit_spec(mode="repaint", start=5), None)
    # unknown length but an explicit stretch: let ACE take it
    assert W.edit_region(edit_spec(mode="repaint", start=5, end=9), None) == (5.0, 9.0, None)


def test_region_extend():
    assert W.edit_region(edit_spec(mode="extend"), 100.0) == (100.0, 130.0, 130.0)
    assert W.edit_region(edit_spec(mode="extend", extend_seconds=60), 100.0) == (100.0, 160.0, 160.0)
    assert W.edit_region(edit_spec(mode="extend", extend_seconds=20, extend_side="start"), 100.0) == (-20.0, 0.0, 120.0)
    with pytest.raises(SpecError, match="most is 600"):
        W.edit_region(edit_spec(mode="extend", extend_seconds=120), 500.0)
    with pytest.raises(SpecError, match="could not be read"):
        W.edit_region(edit_spec(mode="extend"), None)


def test_region_cover():
    assert W.edit_region(edit_spec(mode="cover", start=3, end=9), 90.0) == (None, None, 90.0)


def test_edit_plan_repaint_and_ignored():
    plan = W.build_edit_plan(edit_spec(mode="repaint", start=10, end=20, extend_seconds=30, prompt="rock",
                                       lyrics="[Verse]\nla", quality="fast", strength=0.8, key="F#m"), 7, 60.0)
    assert (plan["task"], plan["mode"], plan["repaint_start"], plan["repaint_end"]) == ("repaint", "repaint", 10.0, 20.0)
    assert (plan["dit"], plan["steps"], plan["strength"], plan["seed"]) == ("acestep-v15-xl-turbo", 8, 0.8, 7)
    assert plan["key"] == "F# minor" and plan["write_lyrics"] is False and plan["seconds"] == 60.0
    assert plan["ignored"] == ["extend_seconds"]
    assert (plan["audio_cover_strength"], plan["cover_noise_strength"]) == (1.0, 0.0)


def test_edit_plan_cover_and_extend():
    plan = W.build_edit_plan(edit_spec(mode="cover", prompt="jazz", start=1, instrumental=True, lyrics="x"), 1, 90.0)
    assert plan["task"] == "cover" and plan["lyrics"] == "[Instrumental]"
    assert (plan["audio_cover_strength"], plan["cover_noise_strength"]) == (0.7, 0.15)
    assert sorted(plan["ignored"]) == ["lyrics", "start"]
    assert plan["caption"] == "jazz, instrumental, no vocals"
    plan = W.build_edit_plan(edit_spec(mode="extend", extend_seconds=45), 1, 90.0)
    assert (plan["task"], plan["repaint_start"], plan["repaint_end"]) == ("repaint", 90.0, 135.0)
    assert (plan["extend_seconds"], plan["extend_side"], plan["seconds"]) == (45.0, "end", 135.0)


def test_edit_params_go_down_aces_dit_only_path():
    plan = W.build_edit_plan(edit_spec(mode="repaint", start=4, end=8, prompt="pop", lyrics="la", bpm=100), 3, 30.0)
    kw = W.edit_params(plan, "/x/song.wav", "la")
    assert kw["task_type"] == "repaint" and kw["src_audio"] == "/x/song.wav" and kw["duration"] == -1.0
    assert kw["thinking"] is False and not any(kw[k] for k in ("use_cot_metas", "use_cot_caption", "use_cot_language"))
    assert (kw["repainting_start"], kw["repainting_end"], kw["repaint_mode"], kw["repaint_strength"]) == (4.0, 8.0, "balanced", 0.5)
    assert kw["instruction"].startswith("Repaint") and kw["bpm"] == 100 and kw["reference_audio"] is None
    cover = W.edit_params(W.build_edit_plan(edit_spec(mode="cover"), 3, 30.0), "/x/song.wav", "")
    assert cover["task_type"] == "cover" and "repainting_start" not in cover and cover["instrumental"] is True
    assert cover["lyrics"] == "[Instrumental]" and cover["instruction"].startswith("Generate audio semantic tokens")


def _ace_inference() -> Path:
    """ACE-Step's `acestep/inference.py`: under $MOONPIE_ACE_STEP_SRC (the ACE-Step-1.5 checkout) when set, else the
    `acestep` package the running Python can find (the music-ace env), found without importing it."""
    root = os.environ.get("MOONPIE_ACE_STEP_SRC")
    if root:
        return Path(root) / "acestep" / "inference.py"
    spec = importlib.util.find_spec("acestep")
    return Path(spec.origin).parent / "inference.py" if spec and spec.origin else Path("/nonexistent")


ACE_INFERENCE = _ace_inference()


@pytest.mark.skipif(not ACE_INFERENCE.is_file(), reason="ACE-Step source not found (set MOONPIE_ACE_STEP_SRC)")
def test_edit_params_are_real_generation_params_fields():
    """Every keyword we pass exists on the installed ACE's GenerationParams dataclass (read from its source)."""
    tree = ast.parse(ACE_INFERENCE.read_text())
    cls = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == "GenerationParams")
    fields = {n.target.id for n in cls.body if isinstance(n, ast.AnnAssign) and isinstance(n.target, ast.Name)}
    for mode in W.EDIT_MODES:
        plan = W.build_edit_plan(edit_spec(mode=mode, start=0, end=5), 1, 30.0)
        assert set(W.edit_params(plan, "/s.wav", "la")) <= fields
    constants = (ACE_INFERENCE.parent / "constants.py").read_text()
    assert 'TASK_TYPES_TURBO = ["text2music", "repaint", "cover", "cover-nofsq"]' in constants
    for text in W.EDIT_INSTRUCTIONS.values():
        assert text in constants


# ---- whole edit jobs with a fake engine -----------------------------------------------------------------------------

class EditEngine(FakeEngine):
    def generate(self, plan, hooks, reference_path, source_path=None):
        self.sources = getattr(self, "sources", []) + [(source_path, Path(source_path).exists() if source_path else False)]
        if plan.get("seconds") is None and source_path:
            plan = {**plan, "seconds": 12.0}
        return super().generate(plan, hooks, reference_path)


@pytest.fixture
def worker(monkeypatch):
    monkeypatch.setattr(W.MusicAceWorker, "engine_factory", EditEngine)
    w = W.MusicAceWorker()
    w.load({}, lambda *a, **k: None)
    return w


def song(tmp_path, seconds=20.0, name="song.wav"):
    path = tmp_path / name
    sf.write(str(path), np.zeros((int(seconds * 48000), 2)), 48000, subtype="PCM_24")
    return path


def run_edit(worker, tmp_path, **fields):
    events = []
    fields.setdefault("source_audio", SRC)
    spec = worker.validate("edit", fields)
    job = Job(id="mus_e", op="edit", spec=spec, output_dir=tmp_path / "out", input_dir=tmp_path)
    job.output_dir.mkdir(exist_ok=True)
    ctx = JobContext(job, events.append, read_roots=[tmp_path])
    worker.engine.ctx = ctx
    worker.engine.cancel_at = None
    return worker.run(job, ctx), ctx, events


def test_repaint_job_reads_the_source_in_place(worker, tmp_path):
    src = song(tmp_path, 20)
    meta, ctx, events = run_edit(worker, tmp_path, mode="repaint", start=5, end=9, prompt="rock", lyrics="[Verse]\nla",
                                 seed=11, quality="fast")
    plan, _ref, _raw = worker.engine.calls[-1]
    assert worker.engine.sources[-1] == (str(src.resolve()), True)
    assert (plan["task"], plan["repaint_start"], plan["repaint_end"]) == ("repaint", 5.0, 9.0)
    assert [f["name"] for f in ctx.files()] == ["audio.wav", "lyrics.lrc"]
    assert abs(sf.info(str(tmp_path / "out" / "audio.wav")).duration - 20) < 0.01
    assert meta["mode"] == "repaint" and meta["task_type"] == "repaint" and meta["source_seconds"] == 20.0
    assert (meta["start"], meta["end"], meta["strength"], meta["seed"]) == (5.0, 9.0, 0.5, 11)
    assert "weirdness" not in meta and "lm" not in meta and meta["commercial_use"] is True
    assert [e["stage"] for e in events if e["type"] == "stage"] == ["planning", "composing", "rendering"]
    assert src.exists()  # the source is never removed


def test_extend_job_is_longer(worker, tmp_path):
    song(tmp_path, 20)
    meta, _, _ = run_edit(worker, tmp_path, mode="extend", extend_seconds=10, prompt="pop", instrumental=True)
    assert (meta["mode"], meta["task_type"], meta["extend_seconds"], meta["extend_side"]) == ("extend", "repaint", 10.0, "end")
    assert meta["duration"] == 30.0 and meta["start"] is None


def test_cover_job_from_inline_audio_uses_a_temp_file(worker, tmp_path):
    import base64
    raw = song(tmp_path, 15, name="up.wav").read_bytes()
    meta, _, _ = run_edit(worker, tmp_path, mode="cover", prompt="bossa nova", strength=1,
                          source_audio=base64.b64encode(raw).decode())
    path, existed = worker.engine.sources[-1]
    assert existed and path.endswith("source.wav") and not Path(path).exists()
    assert (meta["audio_cover_strength"], meta["cover_noise_strength"]) == (0.4, 0.0)


def test_source_outside_the_roots_is_refused(worker, tmp_path):
    with pytest.raises(SpecError):
        run_edit(worker, tmp_path, mode="cover", source_audio={"path": "/etc/hostname"})


def test_extending_past_600_s_is_refused(worker, tmp_path, monkeypatch):
    song(tmp_path, 2)
    monkeypatch.setattr(W, "audio_seconds", lambda path: 590.0)
    with pytest.raises(SpecError, match="most is 600"):
        run_edit(worker, tmp_path, mode="extend", extend_seconds=30)
    assert not worker.engine.calls


def test_audio_seconds(tmp_path):
    assert W.audio_seconds(str(song(tmp_path, 3))) == 3.0
    (tmp_path / "junk.wav").write_bytes(b"nope")
    assert W.audio_seconds(str(tmp_path / "junk.wav")) is None
