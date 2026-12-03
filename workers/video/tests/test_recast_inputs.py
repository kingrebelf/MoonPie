"""The control video of a recast piece (recast_inputs.compose and engine.build_inputs), without a GPU.

Run: workers/.venv/bin/python -m pytest workers/video/tests   (skipped without Pillow)
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "common"))

import recast_inputs  # noqa: E402
from moonpie_worker.errors import SpecError  # noqa: E402

W, H, N = 64, 64, 17
SOURCE, POSE = (10, 120, 200), (255, 0, 0)


def base(**extra):
    return {"frames_dir": "/f", "pose_dir": "/p", "mask_dir": "/m", "width": W, "height": H, "num_frames": N,
            "guidance": 1.0, "conditioning_scale": 1.0, **extra}


def test_plan_checks_the_numbers():
    numbers = recast_inputs.plan(base(start=64, carry=[{"path": "/a"}] * 5, tail=5))
    assert numbers == {"width": W, "height": H, "num_frames": N, "start": 64, "carry": 5, "background": "keep",
                       "steps": 8, "mask_grow": 0.04, "tail": 5}
    assert recast_inputs.plan(base(quality="fast"))["steps"] == 4
    for bad in (dict(num_frames=18), dict(num_frames=85), dict(width=70), dict(background="blur"),
                dict(carry=[{"path": "/a"}] * 17), dict(mask_grow=0.5), dict(tail=17), dict(mask_dir=None)):
        with pytest.raises(SpecError):
            recast_inputs.plan(base(**bad))
    assert recast_inputs.plan(base(mask_dir=None, background="new"))["background"] == "new"
    with pytest.raises(SpecError):
        recast_inputs.precheck(base(references=[{"image": "x"}] * 5))


@pytest.fixture()
def clip(tmp_path):
    image = pytest.importorskip("PIL.Image")
    draw = pytest.importorskip("PIL.ImageDraw")
    for name in ("frames", "pose", "mask", "carry"):
        (tmp_path / name).mkdir()
    for i in range(40):
        image.new("RGB", (W, H), SOURCE).save(tmp_path / "frames" / f"{i:05d}.png")
        image.new("RGB", (W, H), POSE).save(tmp_path / "pose" / f"{i:05d}.png")
        mask = image.new("L", (W, H), 0)
        draw.Draw(mask).rectangle([24, 12, 39, 35], fill=255)  # the "person": a box in the middle
        mask.save(tmp_path / "mask" / f"{i:05d}.png")
    for i in range(3):
        image.new("RGB", (W, H), (0, 50 + i, 0)).save(tmp_path / "carry" / f"{i:02d}.png")
    return tmp_path


def spec_for(clip, **extra):
    return base(**{"frames_dir": str(clip / "frames"), "pose_dir": str(clip / "pose"), "mask_dir": str(clip / "mask"), **extra})


def test_keep_background_repaints_only_the_person(clip):
    from PIL import Image
    spec = spec_for(clip, start=10, mask_grow=0.0)
    seen = []

    def resolve(path, label):
        seen.append(path)
        return Path(path)

    made = recast_inputs.compose(spec, recast_inputs.plan(spec), clip / "out" / "control", clip / "out" / "mask", resolve)
    assert made["carried"] == 0 and 0.08 < made["masked_fraction"] < 0.11
    assert any(path.endswith("frames/00010.png") for path in seen) and any(path.endswith("pose/00026.png") for path in seen)
    assert not any(path.endswith("00009.png") or path.endswith("00027.png") for path in seen)  # exactly this piece
    for i in (0, 8, 16):
        control = Image.open(clip / "out" / "control" / f"{i:05d}.png")
        mask = Image.open(clip / "out" / "mask" / f"{i:05d}.png")
        assert control.size == (W, H) and mask.mode == "L"
        assert control.getpixel((2, 2)) == SOURCE and mask.getpixel((2, 2)) == 0      # scene kept
        assert control.getpixel((32, 24)) == POSE and mask.getpixel((32, 24)) == 255  # person repainted from the pose
    assert not (clip / "out" / "control" / f"{N:05d}.png").exists()


def test_the_mask_is_grown(clip):
    from PIL import Image
    tight = spec_for(clip, mask_grow=0.0)
    wide = spec_for(clip, mask_grow=0.15)
    a = recast_inputs.compose(tight, recast_inputs.plan(tight), clip / "a" / "c", clip / "a" / "m", lambda p, _l: Path(p))
    b = recast_inputs.compose(wide, recast_inputs.plan(wide), clip / "b" / "c", clip / "b" / "m", lambda p, _l: Path(p))
    assert b["masked_fraction"] > a["masked_fraction"] * 1.5
    grown = Image.open(clip / "b" / "m" / "00000.png")
    assert grown.getpixel((20, 24)) == 255 and grown.getpixel((1, 1)) == 0  # wider, but not the whole frame
    assert grown.getpixel((32, 24)) == 255


def test_carried_frames_are_kept_whole(clip):
    from PIL import Image
    carry = [{"path": str(clip / "carry" / f"{i:02d}.png")} for i in range(3)]
    spec = spec_for(clip, carry=carry)
    made = recast_inputs.compose(spec, recast_inputs.plan(spec), clip / "o" / "c", clip / "o" / "m", lambda p, _l: Path(p))
    assert made["carried"] == 3
    for i in range(3):
        assert Image.open(clip / "o" / "c" / f"{i:05d}.png").getpixel((32, 24)) == (0, 50 + i, 0)
        assert Image.open(clip / "o" / "m" / f"{i:05d}.png").getextrema() == (0, 0)
    assert Image.open(clip / "o" / "m" / "00003.png").getpixel((32, 24)) == 255


def test_new_background_generates_everything_from_the_pose(clip):
    from PIL import Image
    spec = spec_for(clip, background="new", mask_dir=None)
    made = recast_inputs.compose(spec, recast_inputs.plan(spec), clip / "n" / "c", clip / "n" / "m", lambda p, _l: Path(p))
    assert made["masked_fraction"] == 1.0
    assert Image.open(clip / "n" / "c" / "00005.png").getpixel((2, 2)) == POSE
    assert Image.open(clip / "n" / "m" / "00005.png").getextrema() == (255, 255)


def test_a_mask_that_flickers_is_joined_with_its_neighbours():
    image = pytest.importorskip("PIL.Image")
    blank, full = image.new("L", (8, 8), 0), image.new("L", (8, 8), 255)
    joined = recast_inputs.temporal_union([full, blank, blank, full])
    assert [m.getpixel((0, 0)) for m in joined] == [255, 255, 255, 255]
    assert [m.getpixel((0, 0)) for m in recast_inputs.temporal_union([blank, blank, full, blank, blank])] == [0, 255, 255, 255, 0]


def test_cancellation_is_checked(clip):
    spec = spec_for(clip)

    def stop():
        raise RuntimeError("cancelled")

    with pytest.raises(RuntimeError):
        recast_inputs.compose(spec, recast_inputs.plan(spec), clip / "x" / "c", clip / "x" / "m", lambda p, _l: Path(p), stop)


def test_the_engine_reads_a_prepared_control_video(clip):
    pytest.importorskip("PIL.Image")
    try:
        import video_engine as engine
    except Exception as exc:  # noqa: BLE001
        pytest.skip(f"video_engine not importable here: {exc}")
    spec = spec_for(clip, mask_grow=0.0)
    made = recast_inputs.compose(spec, recast_inputs.plan(spec), clip / "e" / "c", clip / "e" / "m", lambda p, _l: Path(p))
    video, mask, refs = engine.build_inputs({"width": W, "height": H, "num_frames": N, "keyframes": {}, "references": [],
                                             "control": {"video_dir": str(made["video_dir"]), "mask_dir": str(made["mask_dir"])}})
    assert refs is None and len(video) == len(mask) == N
    assert video[4].getpixel((32, 24)) == POSE and mask[4].getpixel((32, 24)) == 255 and mask[4].getpixel((1, 1)) == 0
