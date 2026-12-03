"""Inputs of a Wan 2.2 Animate recast, from the folders a recast already has (Pillow only; tested on a CPU).

WanAnimatePipeline (diffusers) takes, for the whole video at once:
  pose_video        the motion guide (OpenPose-style pictures; the cutout worker's video_prep writes them)
  face_video        512 x 512 crops of the person's face (video_prep with face_crops), which carry the expression
  background_video  replacement mode: the source frames with the person blacked out
  mask_video        replacement mode: white where the new character is painted, black where the source is kept
and one picture of the new character. It cuts the video into segments itself and carries frames over between them.
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Callable

from moonpie_worker.errors import SpecError

MODES = ("replace", "animate")
MAX_FRAMES = 4096
DEFAULT_PROMPT = "The person from the reference picture, same movements, natural lighting, realistic video."


def plan(spec: dict[str, Any]) -> dict[str, Any]:
    width, height = int(spec["width"]), int(spec["height"])
    if width % 16 or height % 16 or not 64 <= width <= 1280 or not 64 <= height <= 1280:
        raise SpecError("width and height must be multiples of 16 between 64 and 1280", field="width")
    count = int(spec["count"])
    if not 1 <= count <= MAX_FRAMES:
        raise SpecError(f"count must be between 1 and {MAX_FRAMES}", field="count")
    mode = spec.get("mode") or "replace"
    if mode not in MODES:
        raise SpecError("mode must be replace or animate", field="mode")
    if mode == "replace" and not spec.get("mask_dir"):
        raise SpecError("mode replace needs mask_dir (the person masks)", field="mask_dir")
    segment = int(spec.get("segment_frames") or 77)
    if not 17 <= segment <= 81 or (segment - 1) % 4:
        raise SpecError("segment_frames must be 4k+1 between 17 and 81", field="segment_frames")
    carry = int(spec.get("carry_frames") or 5)
    if carry not in (1, 5):
        raise SpecError("carry_frames must be 1 or 5", field="carry_frames")
    grow = float(spec.get("mask_grow") if spec.get("mask_grow") is not None else 0.04)
    if not 0.0 <= grow <= 0.25:
        raise SpecError("mask_grow must be between 0 and 0.25", field="mask_grow")
    return {"width": width, "height": height, "count": count, "start": int(spec.get("start") or 0), "mode": mode,
            "segment_frames": segment, "carry_frames": carry, "mask_grow": grow, "steps": int(spec.get("steps") or 20)}


def _open(path: Path, mode: str, size: tuple[int, int]):
    from PIL import Image
    img = Image.open(path).convert(mode)
    return img if img.size == size else img.resize(size, Image.LANCZOS)


def build(spec: dict[str, Any], numbers: dict[str, Any], resolve: Callable[[str, str], Path],
          grow_mask: Callable[[Any, int], Any], check: Callable[[], None] | None = None) -> dict[str, list]:
    """The four frame lists (PIL images). `resolve` confines every path; `grow_mask` is recast_inputs.grow_mask."""
    from PIL import Image
    size = (numbers["width"], numbers["height"])
    start, count = numbers["start"], numbers["count"]
    replace = numbers["mode"] == "replace"
    grow = round(numbers["mask_grow"] * max(size))
    black = Image.new("RGB", size, (0, 0, 0))

    def frame(key: str, index: int, label: str) -> Path:
        return resolve(os.path.join(str(spec[key]), f"{index:05d}.png"), f"{label} {index}")

    pose, face, background, mask = [], [], [], []
    for i in range(count):
        if check is not None and i % 16 == 0:
            check()
        g = start + i
        pose.append(_open(frame("pose_dir", g, "pose frame"), "RGB", size))
        face.append(_open(frame("face_dir", g, "face frame"), "RGB", (512, 512)))
        if replace:
            m = grow_mask(_open(frame("mask_dir", g, "mask frame"), "L", size), grow)
            mask.append(m)
            background.append(Image.composite(black, _open(frame("frames_dir", g, "source frame"), "RGB", size), m))
    return {"pose": pose, "face": face, "background": background if replace else None, "mask": mask if replace else None}
