"""The pose arithmetic and the video_prep op of the cutout worker, without a GPU or the model files.

Needs numpy and cv2 (the worker's env); skipped elsewhere. With the env of the cutout worker:
  CUDA_VISIBLE_DEVICES= $MOONPIE_RUNTIME/envs/trellis2/bin/python -m pytest workers/cutout/tests
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

np = pytest.importorskip("numpy")
cv2 = pytest.importorskip("cv2")

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "common"))

import pose  # noqa: E402


def test_letterbox_keeps_the_aspect_and_pads_grey():
    image = np.full((240, 480, 3), 200, dtype=np.uint8)
    blob, ratio = pose.letterbox(image)
    assert blob.shape == (3, 640, 640) and blob.dtype == np.float32
    assert ratio == pytest.approx(640 / 480)
    assert blob[0, 100, 100] == 200 and blob[0, 400, 100] == 114  # picture on top, grey below


def raw_with(cx, cy, w, h, score, cell=0, cls=0):
    """A raw YOLOX output with one confident box, written the way the head emits it (grid offsets, log sizes)."""
    raw = np.zeros((8400, 85), dtype=np.float32)
    raw[:, 2:4] = -10
    stride, n = 8, 80
    gx, gy = cell % n, cell // n
    raw[cell, 0], raw[cell, 1] = cx / stride - gx, cy / stride - gy
    raw[cell, 2], raw[cell, 3] = np.log(w / stride), np.log(h / stride)
    raw[cell, 4], raw[cell, 5 + cls] = 1.0, score
    return raw


def test_person_boxes_are_decoded_and_scaled_back():
    boxes = pose.persons(raw_with(320, 240, 100, 200, 0.9), ratio=0.5)
    assert boxes.shape == (1, 5)
    assert boxes[0, :4].tolist() == pytest.approx([540, 280, 740, 680], abs=0.5)  # (320±50, 240±100) / 0.5
    assert boxes[0, 4] == pytest.approx(0.9)
    assert pose.persons(raw_with(320, 240, 100, 200, 0.2), 1.0).shape == (0, 5)      # too unsure
    assert pose.persons(raw_with(320, 240, 100, 200, 0.9, cls=3), 1.0).shape == (0, 5)  # not a person


def test_overlapping_boxes_are_merged():
    boxes = np.array([[0, 0, 100, 100], [5, 5, 105, 105], [300, 300, 400, 400]], dtype=np.float32)
    assert pose.nms(boxes, np.array([0.9, 0.8, 0.7])) == [0, 2]


def test_pose_points_map_back_to_the_picture():
    center, scale = pose.box_center_scale(np.array([100, 50, 300, 450], dtype=np.float32))
    assert scale[0] / scale[1] == pytest.approx(pose.POSE_W / pose.POSE_H)
    assert center.tolist() == [200, 250]
    sx = np.zeros((133, pose.POSE_W * 2), dtype=np.float32)
    sy = np.zeros((133, pose.POSE_H * 2), dtype=np.float32)
    sx[:, pose.POSE_W] = 1.0   # the middle of the crop
    sy[:, pose.POSE_H] = 0.8
    sx[7] = 0                  # a point the model did not find
    points, scores = pose.decode_simcc(sx, sy, center, scale)
    assert points[0].tolist() == pytest.approx([200, 250], abs=0.01)
    assert scores[0] == pytest.approx(0.8) and scores[7] == 0
    crop = pose.crop_person(np.zeros((500, 400, 3), dtype=np.uint8), center, scale)
    assert crop.shape == (3, pose.POSE_H, pose.POSE_W)


def test_openpose_order_and_neck():
    points = np.stack([np.arange(133), np.arange(133)], 1).astype(np.float32)
    scores = np.ones(133, dtype=np.float32)
    out, out_scores = pose.to_openpose(points, scores)
    assert out.shape == (134, 2)
    assert out[0, 0] == 0            # nose
    assert out[1, 0] == 5.5          # neck: between the shoulders (COCO 5 and 6)
    assert [out[i, 0] for i in (2, 3, 4, 5, 6, 7)] == [6, 8, 10, 5, 7, 9]         # R arm, L arm
    assert [out[i, 0] for i in (8, 9, 10, 11, 12, 13)] == [12, 14, 16, 11, 13, 15]  # R leg, L leg
    assert [out[i, 0] for i in (14, 15, 16, 17)] == [2, 1, 4, 3]                   # eyes, ears
    assert out[18, 0] == 17 and out[133, 0] == 132                                # feet .. right hand shifted by one
    scores[5] = 0.1
    assert pose.to_openpose(points, scores)[1][1] == 0  # no neck without both shoulders


def person(width=256, height=256):
    points = np.zeros((134, 2), dtype=np.float32)
    scores = np.zeros(134, dtype=np.float32)
    body = {0: (128, 40), 1: (128, 80), 2: (90, 80), 3: (70, 130), 4: (60, 180), 5: (166, 80), 6: (186, 130), 7: (196, 180)}
    for i, xy in body.items():
        points[i], scores[i] = xy, 0.9
    for i in range(24, 92):
        points[i], scores[i] = (110 + (i - 24) % 12 * 3, 30 + (i - 24) // 12 * 3), 0.9
    for i in range(21):
        points[92 + i], scores[92 + i] = (196 + i, 180 + i), 0.9
    return points, scores


def test_the_pose_picture():
    points, scores = person()
    picture = pose.draw_pose(256, 256, [(points, scores)])
    assert picture.shape == (256, 256, 3) and picture.dtype == np.uint8
    assert picture[5, 5].tolist() == [0, 0, 0]                       # black background
    assert picture[80, 128].tolist() == pose.BODY_COLORS[1]          # the neck dot, full colour
    arm = picture[105, 80]                                           # on the right upper arm: its limb colour, dimmed
    assert arm.tolist() == [int(c * 0.6) for c in pose.BODY_COLORS[2]]
    assert (picture == 255).all(2).sum() > 60                        # white face dots
    plain = pose.draw_pose(256, 256, [(points, scores)], hands=False, face=False)
    assert (plain == 255).all(2).sum() == 0 and plain[180, 196].tolist() != [0, 0, 255]
    assert picture[180, 196].tolist() == [0, 0, 255]                 # a hand joint
    assert pose.draw_pose(64, 64, []).sum() == 0
    assert pose.summary(points, scores) == {"body": 8, "face": 68, "hands": 21}


def test_the_same_person_is_followed():
    boxes = np.array([[0, 0, 50, 50, 0.9], [100, 100, 400, 400, 0.8]], dtype=np.float32)
    assert pose.follow(boxes, None) == 1                                  # the largest at first
    assert pose.follow(boxes, np.array([2, 2, 52, 52])) == 0              # then whoever overlaps the last choice
    assert pose.follow(boxes, np.array([900, 900, 950, 950])) == 1        # nobody does: the largest again
    assert pose.follow(boxes[:0], None) is None
    assert pose.box_region(640, 480, np.array([100, 100, 200, 300])) == (64, 64, 236, 336)
    assert pose.box_region(640, 480, np.array([0, 0, 640, 480])) == (0, 0, 640, 480)


def test_the_face_square():
    points, scores = person()
    box = pose.face_box(points, scores, 256, 256)
    assert box is not None
    left, top, right, bottom = box
    assert right - left == bottom - top                         # a square
    assert left <= 110 and right >= 143 and top <= 30 and bottom >= 45  # around every face point
    assert left >= 0 and top >= 0 and right <= 256 and bottom <= 256
    scores[24:80] = 0
    assert pose.face_box(points, scores, 256, 256) is None      # too little of a face


# ---------------------------------------------------------------------------------------------- the op, with fakes
class FakeModels:
    device = "cpu"

    def detect(self, bgr):
        return np.array([[20, 10, 44, 54, 0.95], [50, 40, 60, 50, 0.6]], dtype=np.float32)

    def keypoints(self, bgr, boxes):
        points, scores = person()
        return [(points * 0.25, scores) for _ in boxes]  # the 256 px test person, in a 64 px frame


class FakeCtx:
    def __init__(self, out: Path):
        self.out, self.files, self.stages = out, [], []

    def path(self, name):
        target = self.out / name
        target.parent.mkdir(parents=True, exist_ok=True)
        return target

    def resolve_input(self, value, label="input"):
        path = Path(value)
        assert path.is_file(), label
        return path

    def check_cancelled(self):
        pass

    def stage(self, name, progress=None, **extra):
        self.stages.append((name, progress))

    def add_output(self, name, kind=None, **meta):
        assert (self.out / name).is_file()
        self.files.append(name)

    def log(self, *a, **k):
        pass


def test_video_prep_writes_a_pose_and_a_mask_per_frame(tmp_path):
    pytest.importorskip("torch")
    image = pytest.importorskip("PIL.Image")
    try:
        import worker
    except Exception as exc:  # noqa: BLE001 - needs the worker runtime (starlette, uvicorn)
        pytest.skip(f"worker.py not importable here: {exc}")
    frames = tmp_path / "frames"
    frames.mkdir()
    for i in range(4, 10):
        image.new("RGB", (64, 64), (30, 60, 90)).save(frames / f"{i:05d}.png")
    w = worker.CutoutWorker()
    w.model, w.parked = object(), False
    w._pose_models = lambda ctx: FakeModels()
    w._masks = lambda images: [image.new("L", im.size, 255) for im in images]  # "everything is foreground"
    ctx = FakeCtx(tmp_path / "out")
    job = type("Job", (), {"op": "video_prep", "spec": {"frames_dir": str(frames), "start": 4, "count": 6}, "id": "j"})()
    meta = w.run(job, ctx)
    assert meta["count"] == 6 and meta["frames_with_person"] == 6 and meta["start"] == 4
    assert sorted(p.name for p in (tmp_path / "out" / "pose").iterdir()) == [f"{i:05d}.png" for i in range(4, 10)]
    mask = image.open(tmp_path / "out" / "mask" / "00004.png")
    # BiRefNet said "all foreground", but the mask is limited to the padded box of the person followed.
    assert mask.getpixel((30, 30)) == 255 and mask.getpixel((62, 2)) == 0
    picture = image.open(tmp_path / "out" / "pose" / "00009.png")
    assert picture.size == (64, 64) and picture.getextrema() != ((0, 0), (0, 0), (0, 0))
    data = json.loads((tmp_path / "out" / "prep.json").read_text())
    assert [f["frame"] for f in data["frames"]] == list(range(4, 10)) and data["frames"][0]["people"] == 2
    assert ctx.files == ["prep.json", "preview.jpg"]
    assert ctx.stages[-1][1] == pytest.approx(0.95)
    with pytest.raises(Exception):
        w.run(type("Job", (), {"op": "video_prep", "spec": {"frames_dir": str(frames), "start": 0, "count": 2}, "id": "j"})(), ctx)
    # Face clips for an animation model: one 512 x 512 picture per frame.
    ctx2 = FakeCtx(tmp_path / "out2")
    meta2 = w.run(type("Job", (), {"op": "video_prep", "spec": {"frames_dir": str(frames), "start": 4, "count": 2, "mask": False, "face": False, "face_crops": True}, "id": "j"})(), ctx2)
    assert meta2["face_dir"] and meta2["mask_dir"] is None
    face = image.open(tmp_path / "out2" / "face" / "00005.png")
    assert face.size == (512, 512) and face.getextrema()[0] == (30, 30)  # a crop of the (plain) frame, not black
    assert list((tmp_path / "out2" / "mask").iterdir()) == []
