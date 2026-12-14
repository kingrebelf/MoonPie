"""Upscale worker on the CPU: pass planning, sizes, seamless tiling, the RRDBNet layout, a whole job.

A tiny random RRDBNet stands in for the real one (same code, fewer blocks), so no checkpoint is needed. When
UPSCALE_TEST_CHECKPOINTS names a folder with the released RealESRGAN_x4plus.pth / x2plus.pth, they are loaded too
(strict: every layer name must match).

Run: workers/.venv/bin/python -m pytest workers/image-upscale/tests   (needs torch, numpy, Pillow)
"""
from __future__ import annotations

import json
import os
import sys
import types
from pathlib import Path

import pytest

torch = pytest.importorskip("torch")
np = pytest.importorskip("numpy")
Image = pytest.importorskip("PIL.Image")

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "common"))

import rrdbnet  # noqa: E402
import worker as W  # noqa: E402
from moonpie_worker import Cancelled, SpecError  # noqa: E402
from moonpie_worker.schema import validate  # noqa: E402

SCHEMA = json.loads((HERE / "manifest.json").read_text())["ops"]["upscale"]["job_schema"]


def tiny(scale: int) -> rrdbnet.RRDBNet:
    torch.manual_seed(scale)
    net = rrdbnet.RRDBNet(scale=scale, num_feat=8, num_block=1, num_grow_ch=4).eval()
    with torch.no_grad():
        # Small weights keep the output inside 0..1 most of the time, so clamping does not hide differences.
        for p in net.parameters():
            p.mul_(0.3)
    return net


# ---------------------------------------------------------------------------------------------- planning
@pytest.mark.parametrize("scale, have, expected", [
    (8, {2, 4}, [4, 2]),
    (4, {2, 4}, [4]),
    (2, {2, 4}, [2]),
    (3, {2, 4}, [4]),
    (6, {2, 4}, [4, 2]),
    (1.5, {2, 4}, [2]),
    (8, {4}, [4]),          # no 2x network: Lanczos does the last 2x
    (2, {4}, [4]),
    (16, {2, 4}, [4, 4]),
])
def test_plan_passes(scale, have, expected):
    assert W.plan_passes(scale, have) == expected


def test_target_size_caps_the_long_side():
    assert W.target_size(1024, 1024, 8) == (8192, 8192, 8)
    assert W.target_size(1536, 1024, 8, 8192)[:2] == (8192, 5461)
    assert W.target_size(1024, 768, 4) == (4096, 3072, 4)


def test_tiles_cover_the_picture_once():
    covered = np.zeros((700, 1030), dtype=int)
    for x0, y0, x1, y1 in W.tiles(1030, 700, 512):
        covered[y0:y1, x0:x1] += 1
    assert (covered == 1).all()


# ---------------------------------------------------------------------------------------------- network
@pytest.mark.parametrize("factor", [4, 2])
def test_tiled_matches_whole(factor):
    """Tiles with enough context give the same picture as one pass over the whole thing (no seams)."""
    net = tiny(factor)
    torch.manual_seed(0)
    picture = torch.rand(3, 37, 50)
    whole = W.run_tiled(net, picture, factor, "cpu", torch.float32, tile=1000, pad=0)
    # Receptive field of the 1-block test net is well under 16 px, so a 16 px pad makes tiles exact.
    tiled = W.run_tiled(net, picture, factor, "cpu", torch.float32, tile=16, pad=16)
    assert tiled.shape == (3, 37 * factor, 50 * factor)
    assert (whole.int() - tiled.int()).abs().max() <= 1


def test_odd_tiles_for_the_2x_network():
    net = tiny(2)
    out = W.run_tiled(net, torch.rand(3, 9, 13), 2, "cpu", torch.float32, tile=5, pad=2)
    assert out.shape == (3, 18, 26)


def test_layer_names_match_real_esrgan():
    keys = set(rrdbnet.RRDBNet(scale=4).state_dict())
    assert {"conv_first.weight", "body.22.rdb3.conv5.bias", "conv_body.weight", "conv_up1.weight", "conv_up2.weight",
            "conv_hr.weight", "conv_last.bias"} <= keys
    assert rrdbnet.RRDBNet(scale=2).conv_first.in_channels == 12
    assert len(keys) == 2 * (1 + 23 * 3 * 5 + 5)


@pytest.mark.skipif(not os.environ.get("UPSCALE_TEST_CHECKPOINTS"), reason="UPSCALE_TEST_CHECKPOINTS not set")
@pytest.mark.parametrize("factor", [4, 2])
def test_released_checkpoints_load(factor):
    path = Path(os.environ["UPSCALE_TEST_CHECKPOINTS"]) / W.CHECKPOINTS[factor]
    net = rrdbnet.load_checkpoint(str(path), factor)
    out = W.run_tiled(net, torch.rand(3, 24, 24), factor, "cpu", torch.float32, tile=16)
    assert out.shape == (3, 24 * factor, 24 * factor)


# ---------------------------------------------------------------------------------------------- a whole job
class Ctx:
    def __init__(self, tmp: Path):
        self.dir, self.cancelled, self.outputs, self.stages = tmp, False, [], []

    def stage(self, name, progress=None, **_):
        self.stages.append(name)

    def progress(self, *_args, **_):
        pass

    def check_cancelled(self):
        if self.cancelled:
            raise Cancelled()

    def path(self, name):
        return self.dir / name

    def add_output(self, name, kind=None, **meta):
        self.outputs.append((name, meta))

    def resolve_input(self, value, _label="input"):
        return Path(value)


def worker_with_tiny_nets() -> W.UpscaleWorker:
    worker = W.UpscaleWorker()
    worker.nets = {4: tiny(4), 2: tiny(2)}
    worker.on_gpu, worker.device, worker.dtype = True, "cpu", torch.float32
    return worker


def test_upscale_job_8x_with_transparency(tmp_path):
    source = tmp_path / "in.png"
    picture = Image.new("RGBA", (24, 16), (200, 40, 40, 255))
    picture.putpixel((0, 0), (0, 0, 0, 0))
    picture.save(source)
    ctx = Ctx(tmp_path)
    spec = validate({"source": {"path": str(source)}, "scale": 8}, SCHEMA)
    result = worker_with_tiny_nets().op_upscale(W.UpscaleWorker.check(None, "upscale", spec), ctx)
    assert result["width"] == 192 and result["height"] == 128 and result["passes"] == ["4x", "2x"]
    assert result["has_alpha"] is True
    with Image.open(tmp_path / "image.png") as out:
        assert out.size == (192, 128) and out.mode == "RGBA"
        assert out.getpixel((0, 0))[3] < 128 and out.getpixel((100, 100))[3] == 255
    assert ctx.outputs == [("image.png", {"width": 192, "height": 128})]


def test_upscale_job_respects_the_size_cap(tmp_path, monkeypatch):
    monkeypatch.setattr(W, "MAX_SIDE", 64)
    source = tmp_path / "in.png"
    Image.new("RGB", (40, 20), (10, 120, 200)).save(source)
    result = worker_with_tiny_nets().op_upscale({"source": {"path": str(source)}, "scale": 8}, Ctx(tmp_path))
    assert (result["width"], result["height"]) == (64, 32) and result["passes"] == ["2x"]


def test_upscale_refuses_a_picture_already_at_the_cap(tmp_path, monkeypatch):
    monkeypatch.setattr(W, "MAX_SIDE", 40)
    source = tmp_path / "in.png"
    Image.new("RGB", (40, 20)).save(source)
    with pytest.raises(SpecError):
        worker_with_tiny_nets().op_upscale({"source": {"path": str(source)}, "scale": 2}, Ctx(tmp_path))


def test_cancel_between_tiles(tmp_path, monkeypatch):
    monkeypatch.setattr(W, "TILE", 8)
    source = tmp_path / "in.png"
    Image.new("RGB", (32, 32)).save(source)
    ctx = Ctx(tmp_path)
    ctx.cancelled = True
    with pytest.raises(Cancelled):
        worker_with_tiny_nets().op_upscale({"source": {"path": str(source)}, "scale": 4}, ctx)


def test_scale_must_be_more_than_one():
    with pytest.raises(SpecError):
        W.UpscaleWorker.check(None, "upscale", {"source": {"path": "x"}, "scale": 1})
