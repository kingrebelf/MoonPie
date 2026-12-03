"""Variations in one pass (spec batch_seeds) of the image worker, with torch and the pipeline stubbed out: no GPU, no
model. Checks what the server relies on (generators/batch.ts): one pipeline call with one generator per seed, the
job's own image at image.png, variation n at batch/<n>/image.png, and nothing changed without batch_seeds.

Run: workers/.venv/bin/python -m pytest workers/image/tests
"""
from __future__ import annotations

import contextlib
import json
import sys
import types
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "common"))

import worker as W  # noqa: E402
from moonpie_worker import SpecError  # noqa: E402
from moonpie_worker.schema import validate  # noqa: E402

SCHEMA = json.loads((HERE / "manifest.json").read_text())["ops"]["generate"]["job_schema"]


class Generator:
    def __init__(self, device):
        self.device, self.seed = device, None

    def manual_seed(self, seed):
        self.seed = seed
        return self


def fake_torch():
    cuda = types.SimpleNamespace(reset_peak_memory_stats=lambda *_: None, synchronize=lambda *_: None,
                                 max_memory_allocated=lambda *_: 3 * 1024**3)
    return types.SimpleNamespace(Generator=Generator, inference_mode=contextlib.nullcontext, cuda=cuda)


class Picture:
    width, height = 64, 48

    def __init__(self, seed):
        self.seed = seed

    def save(self, path):
        Path(path).write_text(f"picture {self.seed}")


class Pipeline:
    def __init__(self):
        self.calls = []

    def __call__(self, **kwargs):
        self.calls.append(kwargs)
        gens = kwargs["generator"] if isinstance(kwargs["generator"], list) else [kwargs["generator"]]
        assert len(gens) == kwargs["num_images_per_prompt"]
        return types.SimpleNamespace(images=[Picture(gen.seed) for gen in gens])


class Ctx:
    cancelled = False

    def __init__(self, root: Path):
        self.root, self.outputs = root, []

    def path(self, name):
        target = self.root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        return target

    def add_output(self, name, kind=None, **meta):
        self.outputs.append({"name": name, "kind": kind, **meta})

    def stage(self, *_):
        pass

    def progress(self, *_ , **__):
        pass

    def check_cancelled(self):
        pass


@pytest.fixture()
def worker(monkeypatch):
    monkeypatch.setitem(sys.modules, "torch", fake_torch())
    w = W.ImageWorker()
    w.pipeline, w.on_gpu = Pipeline(), True
    return w


def test_schema_leaves_a_plain_spec_as_it_was():
    assert "batch_seeds" not in validate({"prompt": "x"}, SCHEMA)


def test_without_batch_seeds_nothing_changes(worker, tmp_path):
    ctx = Ctx(tmp_path)
    spec = validate({"prompt": "a cat", "seed": 7}, SCHEMA)
    result = worker.op_generate(spec, ctx)
    call = worker.pipeline.calls[0]
    assert isinstance(call["generator"], Generator) and call["num_images_per_prompt"] == 1
    assert [o["name"] for o in ctx.outputs] == ["image.png"]
    assert "batch" not in result and result["seed"] == 7
    assert not (tmp_path / "batch").exists()


def test_batch_seeds_make_every_variation_in_one_call(worker, tmp_path):
    ctx = Ctx(tmp_path)
    spec = validate({"prompt": "a cat", "seed": 7, "batch_seeds": [8, 9]}, SCHEMA)
    result = worker.op_generate(spec, ctx)
    assert len(worker.pipeline.calls) == 1
    call = worker.pipeline.calls[0]
    assert [g.seed for g in call["generator"]] == [7, 8, 9] and call["num_images_per_prompt"] == 3
    assert [o["name"] for o in ctx.outputs] == ["image.png", "batch/1/image.png", "batch/2/image.png"]
    assert (tmp_path / "image.png").read_text() == "picture 7"
    assert (tmp_path / "batch" / "2" / "image.png").read_text() == "picture 9"
    assert result["seed"] == 7
    assert result["batch"] == [{"seed": 8, "file": "batch/1/image.png"}, {"seed": 9, "file": "batch/2/image.png"}]


def test_batch_seeds_are_refused_for_edits_and_above_the_maximum(worker):
    with pytest.raises(SpecError):
        worker.check("generate", validate({"prompt": "x", "batch_seeds": [1], "reference_images": ["aGVsbG8="]}, SCHEMA))
    with pytest.raises(Exception):
        validate({"prompt": "x", "batch_seeds": [1, 2, 3, 4]}, SCHEMA)
