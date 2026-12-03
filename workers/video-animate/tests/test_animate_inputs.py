"""The inputs of a Wan 2.2 Animate recast (animate_inputs.py), without a GPU or the model.

Run with the video env (Pillow): CUDA_VISIBLE_DEVICES= $MOONPIE_RUNTIME/envs/video/bin/python -m pytest workers/video-animate/tests
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "video"))
sys.path.insert(0, str(HERE.parent / "common"))

import animate_inputs  # noqa: E402
from moonpie_worker import schema  # noqa: E402
from moonpie_worker.errors import SpecError  # noqa: E402

W, H = 64, 64
MANIFEST = json.loads((HERE / "manifest.json").read_text())


def base(**extra):
    return {"frames_dir": "/f", "pose_dir": "/p", "face_dir": "/c", "mask_dir": "/m", "count": 20, "width": W, "height": H,
            "reference": {"path": "/r.png"}, **extra}


def test_the_manifest_schema_takes_the_spec_and_its_defaults():
    op = MANIFEST["ops"]["recast"]
    spec = schema.validate(base(), op["job_schema"])
    assert spec["mode"] == "replace" and spec["segment_frames"] == 77 and spec["carry_frames"] == 5 and spec["steps"] is None
    assert animate_inputs.plan(spec) == {"width": W, "height": H, "count": 20, "start": 0, "mode": "replace",
                                         "segment_frames": 77, "carry_frames": 5, "mask_grow": 0.04, "steps": 20}
    with pytest.raises(Exception):
        schema.validate({**base(), "surprise": 1}, op["job_schema"])
    assert MANIFEST["id"] == "video-animate" and MANIFEST["unload_exits"] is True and MANIFEST["gpus_per_replica"] == 1


def test_plan_refuses_what_the_pipeline_cannot_take():
    for bad in (dict(width=70), dict(count=0), dict(mode="swap"), dict(mask_dir=None), dict(segment_frames=78),
                dict(carry_frames=3), dict(mask_grow=0.9)):
        with pytest.raises(SpecError):
            animate_inputs.plan(base(**bad))
    assert animate_inputs.plan(base(mode="animate", mask_dir=None, steps=12))["steps"] == 12


def test_replacement_blacks_the_person_out_of_the_background(tmp_path):
    image = pytest.importorskip("PIL.Image")
    draw = pytest.importorskip("PIL.ImageDraw")
    import recast_inputs
    for name in ("frames", "pose", "mask", "face"):
        (tmp_path / name).mkdir()
    for i in range(3, 9):
        image.new("RGB", (W, H), (10, 120, 200)).save(tmp_path / "frames" / f"{i:05d}.png")
        image.new("RGB", (W, H), (255, 0, 0)).save(tmp_path / "pose" / f"{i:05d}.png")
        image.new("RGB", (512, 512), (5, 6, 7)).save(tmp_path / "face" / f"{i:05d}.png")
        mask = image.new("L", (W, H), 0)
        draw.Draw(mask).rectangle([24, 12, 39, 35], fill=255)
        mask.save(tmp_path / "mask" / f"{i:05d}.png")
    spec = base(frames_dir=str(tmp_path / "frames"), pose_dir=str(tmp_path / "pose"), mask_dir=str(tmp_path / "mask"),
                face_dir=str(tmp_path / "face"), start=3, count=6, mask_grow=0.0)
    made = animate_inputs.build(spec, animate_inputs.plan(spec), lambda path, _label: Path(path), recast_inputs.grow_mask)
    assert [len(made[key]) for key in ("pose", "face", "background", "mask")] == [6, 6, 6, 6]
    assert made["face"][0].size == (512, 512) and made["pose"][0].getpixel((1, 1)) == (255, 0, 0)
    assert made["background"][2].getpixel((2, 2)) == (10, 120, 200)   # the scene stays
    assert made["background"][2].getpixel((32, 24)) == (0, 0, 0)      # the person is blacked out
    assert made["mask"][2].getpixel((32, 24)) == 255 and made["mask"][2].getpixel((2, 2)) == 0  # white = painted new
    alone = animate_inputs.build({**spec, "mode": "animate"}, animate_inputs.plan({**spec, "mode": "animate"}),
                                 lambda path, _label: Path(path), recast_inputs.grow_mask)
    assert alone["background"] is None and alone["mask"] is None and len(alone["pose"]) == 6
