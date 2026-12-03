"""Recast: turn source frames + person masks + pose frames into the control video and mask VACE reads.

Nothing here touches torch or the GPU (Pillow and numpy only), so it is tested on a CPU.

What VACE sees per frame (WanVACEPipeline: `video` and `mask`; white in the mask = generate, black = keep):

- background `keep` (replacement): outside the grown person mask the frame is the source frame and the mask is black,
  so the scene, the camera move and the lighting stay; inside it the frame is the pose skeleton on black and the mask
  is white, so the model paints the new character there, moving as the skeleton does.
- background `new`: every pixel is generated; the frame is the pose skeleton alone.
- the first `carry` frames of a piece are the last frames of the piece before it, kept whole (mask black). That is
  what makes a long video one continuous take: each 5 s piece starts from where the previous one ended.

Why a pose skeleton and not depth: VACE (and the VACE-Fun A14B checkpoint used here) was trained on pose, depth,
scribble, optical flow, grey and layout guides. Depth pins down the silhouette of the ORIGINAL body, clothes and hair
included, which is exactly what a recast replaces. An OpenPose-style skeleton (body, hands, face points; DWPose
output drawn the standard way) carries the movement, the hands and the mouth shape, and leaves the body's outline to
the reference pictures.
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Callable

from moonpie_worker.errors import SpecError

DEFAULT_PROMPT = "The person from the reference picture, same movements, natural lighting, realistic video."
MAX_REFERENCES = 4
MAX_CARRY = 16
MIN_FRAMES, MAX_FRAMES = 17, 81
QUALITY = {"fast": 4, "quality": 8}
BACKGROUNDS = ("keep", "new")


def valid_frames(n: int) -> bool:
    return MIN_FRAMES <= n <= MAX_FRAMES and (n - 1) % 4 == 0


def precheck(spec: dict[str, Any]) -> None:
    """What can be refused before the job runs."""
    plan(spec)
    if len(spec.get("references") or []) > MAX_REFERENCES:
        raise SpecError(f"A recast takes at most {MAX_REFERENCES} reference pictures", field="references")


def plan(spec: dict[str, Any]) -> dict[str, Any]:
    """The numbers of one piece, checked."""
    width, height = int(spec["width"]), int(spec["height"])
    if width % 16 or height % 16 or not 64 <= width <= 1280 or not 64 <= height <= 1280:
        raise SpecError("width and height must be multiples of 16 between 64 and 1280", field="width")
    num_frames = int(spec["num_frames"])
    if not valid_frames(num_frames):
        raise SpecError("num_frames must be 4k+1 between 17 and 81", field="num_frames")
    carry = list(spec.get("carry") or [])
    if len(carry) > MAX_CARRY or len(carry) >= num_frames:
        raise SpecError(f"carry holds at most {MAX_CARRY} frames and fewer than num_frames", field="carry")
    background = spec.get("background") or "keep"
    if background not in BACKGROUNDS:
        raise SpecError("background must be keep or new", field="background")
    if background == "keep" and not spec.get("mask_dir"):
        raise SpecError("background keep needs mask_dir (the person masks)", field="mask_dir")
    start = int(spec.get("start") or 0)
    if start < 0:
        raise SpecError("start must not be negative", field="start")
    steps = int(spec.get("steps") or QUALITY[spec.get("quality") or "quality"])
    grow = float(spec.get("mask_grow") if spec.get("mask_grow") is not None else 0.04)
    if not 0.0 <= grow <= 0.25:
        raise SpecError("mask_grow must be between 0 and 0.25", field="mask_grow")
    tail = int(spec.get("tail") or 0)
    if not 0 <= tail <= MAX_CARRY:
        raise SpecError(f"tail must be between 0 and {MAX_CARRY}", field="tail")
    return {"width": width, "height": height, "num_frames": num_frames, "start": start, "carry": len(carry),
            "background": background, "steps": steps, "mask_grow": grow, "tail": tail}


def grow_mask(mask, pixels: int):
    """Binary person mask (PIL L) grown by `pixels` in every direction. A new character rarely has the old one's
    outline (hair, clothes, build), so the model gets room around it."""
    from PIL import Image, ImageFilter
    hard = mask.point(lambda v: 255 if v >= 128 else 0)
    if pixels <= 0:
        return hard
    # MaxFilter is O(size^2) per pixel: grow on a 4x smaller copy, then scale back up and re-threshold.
    small = hard.resize((max(1, hard.width // 4), max(1, hard.height // 4)), Image.BILINEAR)
    small = small.point(lambda v: 255 if v > 0 else 0)
    size = max(3, (pixels // 4) * 2 + 1)
    small = small.filter(ImageFilter.MaxFilter(size))
    back = small.resize(hard.size, Image.BILINEAR).point(lambda v: 255 if v >= 64 else 0)
    from PIL import ImageChops
    return ImageChops.lighter(back, hard)


def temporal_union(masks: list):
    """Each mask joined with its neighbours in time: a mask that flickers for one frame would make the model repaint
    and keep the same pixels in turn."""
    from PIL import ImageChops
    out = []
    for i, mask in enumerate(masks):
        joined = mask
        for j in (i - 1, i + 1):
            if 0 <= j < len(masks):
                joined = ImageChops.lighter(joined, masks[j])
        out.append(joined)
    return out


def _open(path: Path, mode: str, size: tuple[int, int]):
    from PIL import Image
    img = Image.open(path).convert(mode)
    return img if img.size == size else img.resize(size, Image.LANCZOS)


def compose(spec: dict[str, Any], numbers: dict[str, Any], video_dir: Path, mask_dir: Path,
            resolve: Callable[[str, str], Path], check: Callable[[], None] | None = None) -> dict[str, Any]:
    """Write <video_dir>/<i:05d>.png and <mask_dir>/<i:05d>.png for the piece. `resolve(path, label)` confines every
    input path (the worker passes ctx.resolve_input). Source, mask and pose frames are named <index:05d>.png by their
    index in the whole video; the piece covers start .. start + num_frames - 1."""
    from PIL import Image
    width, height, count, start = numbers["width"], numbers["height"], numbers["num_frames"], numbers["start"]
    size = (width, height)
    video_dir, mask_dir = Path(video_dir), Path(mask_dir)
    video_dir.mkdir(parents=True, exist_ok=True)
    mask_dir.mkdir(parents=True, exist_ok=True)
    carry = [resolve(str(item["path"] if isinstance(item, dict) else item), f"carry frame {n + 1}")
             for n, item in enumerate(spec.get("carry") or [])]
    keep_scene = numbers["background"] == "keep"
    grow = round(numbers["mask_grow"] * max(width, height))

    def frame(folder_key: str, index: int, label: str) -> Path:
        return resolve(os.path.join(str(spec[folder_key]), f"{index:05d}.png"), f"{label} {index}")

    masks = []
    if keep_scene:
        for i in range(count):
            masks.append(grow_mask(_open(frame("mask_dir", start + i, "mask frame"), "L", size), grow))
        masks = temporal_union(masks)
    black = Image.new("L", size, 0)
    white = Image.new("L", size, 255)
    covered = 0.0
    for i in range(count):
        if check is not None and i % 16 == 0:
            check()
        if i < len(carry):
            control, mask = _open(carry[i], "RGB", size), black
        else:
            pose = _open(frame("pose_dir", start + i, "pose frame"), "RGB", size)
            if keep_scene:
                mask = masks[i]
                control = Image.composite(pose, _open(frame("frames_dir", start + i, "source frame"), "RGB", size), mask)
                covered += sum(mask.histogram()[128:]) / float(width * height)
            else:
                control, mask = pose, white
                covered += 1.0
        control.save(video_dir / f"{i:05d}.png", compress_level=1)
        mask.save(mask_dir / f"{i:05d}.png", compress_level=1)
    generated = max(1, count - len(carry))
    return {"video_dir": video_dir, "mask_dir": mask_dir, "carried": len(carry),
            "masked_fraction": round(covered / generated, 4)}
