"""The stable-diffusion.cpp image worker with a stand-in sd-cli (a Python script that prints sd-cli's progress bar and
writes a PNG): no GPU, no model. Checks the command line, progress, batch variations, the OOM message and that a
forbidden flag in load_options is refused.

Run: workers/.venv/bin/python -m pytest workers/image-sdcpp/tests
"""
from __future__ import annotations

import json
import os
import sys
import types
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "common"))

import worker as W  # noqa: E402
from moonpie_worker.schema import validate  # noqa: E402

SCHEMA = json.loads((HERE / "manifest.json").read_text())["ops"]["generate"]["job_schema"]

FAKE = """#!{python}
import sys
from PIL import Image
args = sys.argv[1:]
open({log!r}, "a").write(" ".join(args) + "\\n")
if "fail-oom" in args:
    print("ggml_vulkan: Device memory allocation of size 123 failed: ErrorOutOfDeviceMemory")
    sys.exit(1)
steps = int(args[args.index("--steps") + 1])
for i in range(1, steps + 1):
    sys.stdout.write("\\r  |=====>   | %d/%d - 1.00s/it" % (i, steps))
    sys.stdout.flush()
print()
w, h = int(args[args.index("-W") + 1]), int(args[args.index("-H") + 1])
Image.new("RGB", (w, h), (int(args[args.index("-s") + 1]) % 256, 0, 0)).save(args[args.index("-o") + 1])
"""


class Ctx:
    cancelled = False

    def __init__(self, root: Path):
        self.root, self.outputs, self.events = root, [], []
        self.job = types.SimpleNamespace(id="img_1")

    def path(self, name):
        target = (self.root / name).resolve()
        target.parent.mkdir(parents=True, exist_ok=True)
        return target

    def add_output(self, name, kind=None, **meta):
        self.outputs.append({"name": name, "kind": kind, **meta})

    def stage(self, *args):
        self.events.append(("stage", args))

    def progress(self, value, **extra):
        self.events.append(("progress", value, extra))

    def on_cancel(self, hook):
        pass

    def check_cancelled(self):
        pass


@pytest.fixture()
def worker(tmp_path, monkeypatch):
    log = tmp_path / "calls.log"
    fake = tmp_path / "sd-cli"
    fake.write_text(FAKE.format(python=sys.executable, log=str(log)))
    fake.chmod(0o755)
    for name in ("SDCPP_DIFFUSION_MODEL", "SDCPP_LLM", "SDCPP_VAE"):
        file = tmp_path / f"{name}.gguf"
        file.write_bytes(b"x")
        monkeypatch.setenv(name, str(file))
    monkeypatch.setenv("SDCPP_BIN", str(fake))
    w = W.SdcppImageWorker()
    w.load({"clip_on_cpu": True}, lambda *_: None)
    w.log = log
    return w


def spec(**extra):
    return validate({"prompt": "a red fox", "width": 256, "height": 256, **extra}, SCHEMA)


def test_generate_with_batch(worker, tmp_path):
    ctx = Ctx(tmp_path / "out")
    result = worker.op_generate(spec(seed=7, batch_seeds=[8, 9]), ctx)
    assert [o["name"] for o in ctx.outputs] == ["image.png", "batch/1/image.png", "batch/2/image.png"]
    assert result["seed"] == 7 and result["batch"] == [{"seed": 8, "file": "batch/1/image.png"}, {"seed": 9, "file": "batch/2/image.png"}]
    assert result["width"] == 256 and result["backend"] == "stable-diffusion.cpp"
    calls = worker.log.read_text().splitlines()
    assert len(calls) == 3
    assert "--clip-on-cpu" in calls[0] and "--vae-tiling" in calls[0] and "--cfg-scale 1.0" in calls[0] and "-s 7" in calls[0]
    progress = [e[1] for e in ctx.events if e[0] == "progress"]
    assert progress and progress == sorted(progress) and progress[-1] == pytest.approx(0.95)
    assert not list((tmp_path / "out").glob(".refs-*"))


def test_out_of_memory(worker, tmp_path):
    worker.options["extra_args"] = ["fail-oom"]
    with pytest.raises(W.JobError) as caught:
        worker.op_generate(spec(), Ctx(tmp_path / "out"))
    assert caught.value.code == "out_of_memory"


def test_load_refuses_paths_in_extra_args(worker):
    with pytest.raises(RuntimeError, match="may not set -o"):
        worker.load({"extra_args": ["-o", "/etc/passwd"]}, lambda *_: None)


def test_load_names_missing_files(tmp_path, monkeypatch):
    monkeypatch.setenv("SDCPP_BIN", str(tmp_path / "nope"))
    with pytest.raises(RuntimeError, match="sd-cli"):
        W.SdcppImageWorker().load({}, lambda *_: None)
