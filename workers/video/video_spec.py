"""Pure request handling of the video worker: the legacy public VideoRequest rules (ai3d/video/video_api.py).

Nothing here touches torch or the GPU. Ported 1:1 from video_api.py: SIZES, QUALITY, the num_frames formula, the
`auto` aspect rule, keyframe position parsing, decode_image (12 MiB, min 64 px) and the mode naming.
"""
from __future__ import annotations

import base64
import binascii
import io
from typing import Any

from moonpie_worker.errors import SpecError

MODEL_LABEL = "Wan 2.2 VACE-Fun A14B"
FPS = 16  # Wan 2.2 A14B native frame rate
MAX_IMAGE_BYTES = 12 * 2**20
SIZES = {  # (width, height); multiples of 16
    "480p": {"16:9": (832, 480), "9:16": (480, 832), "1:1": (640, 640), "4:3": (720, 544), "3:4": (544, 720)},
    "720p": {"16:9": (1280, 720), "9:16": (720, 1280), "1:1": (960, 960), "4:3": (1088, 816), "3:4": (816, 1088)},
}
QUALITY = {"fast": 4, "quality": 8}


def nearest_aspect(width: int, height: int) -> str:
    ratio = width / height
    ratios = {"16:9": 16 / 9, "9:16": 9 / 16, "1:1": 1.0, "4:3": 4 / 3, "3:4": 3 / 4}
    return min(ratios, key=lambda a: abs(ratios[a] - ratio))


def frame_index(position: str | float, frames: int) -> int:
    named = {"start": 0.0, "first": 0.0, "middle": 0.5, "mid": 0.5, "end": 1.0, "last": 1.0}
    if isinstance(position, str):
        if position.lower() in named:
            position = named[position.lower()]
        else:
            try:
                position = float(position)
            except ValueError as exc:
                raise SpecError("Keyframe position must be start, middle, end or a number 0-1", field="keyframes") from exc
    if not 0.0 <= float(position) <= 1.0:  # also rejects NaN
        raise SpecError("Keyframe position must be between 0 and 1", field="keyframes")
    return int(round(float(position) * (frames - 1)))


def num_frames_for(seconds: float) -> int:
    """Clip length in frames: 4k+1 (the VAE's temporal stride), 17..81."""
    return max(17, min(81, int(round(seconds * FPS / 4)) * 4 + 1))


def steps_for(spec: dict[str, Any]) -> int:
    return spec.get("steps") or QUALITY[spec["quality"]]


def inline_bytes(data: str, label: str) -> bytes:
    """A base64 string or data: URL -> bytes, as lenient as the legacy API (b64decode validate=False)."""
    if "," in data[:100] and data.startswith("data:"):
        data = data.split(",", 1)[1]
    try:
        raw = base64.b64decode(data, validate=False)
    except (binascii.Error, ValueError) as exc:
        raise SpecError(f"{label} is not valid base64") from exc
    if len(raw) > MAX_IMAGE_BYTES:
        raise SpecError(f"{label} is larger than 12 MB", http_status=413)
    return raw


def open_image(raw: bytes, label: str):
    from PIL import Image, UnidentifiedImageError
    if len(raw) > MAX_IMAGE_BYTES:
        raise SpecError(f"{label} is larger than 12 MB", http_status=413)
    try:
        img = Image.open(io.BytesIO(raw))
        img.load()
    except (UnidentifiedImageError, OSError, ValueError, SyntaxError) as exc:
        raise SpecError(f"{label} is not a readable image") from exc
    except Image.DecompressionBombError as exc:
        raise SpecError(f"{label} is not a readable image") from exc
    if img.width < 64 or img.height < 64:
        raise SpecError(f"{label} is too small (min 64 px)")
    return img


def is_path_ref(ref: Any) -> bool:
    return isinstance(ref, dict) and "path" in ref


def load_inline(ref: Any, label: str):
    """Decode an inline blob reference (string, data URL or {"base64": ...}). Path references need the job context."""
    if isinstance(ref, dict) and "base64" in ref:
        ref = ref["base64"]
    if not isinstance(ref, str):
        raise SpecError(f"{label} must be base64 text, a data: URL or {{\"path\": ...}}")
    return open_image(inline_bytes(ref, label), label)


def entries(spec: dict[str, Any]) -> tuple[list[tuple[Any, Any, str]], list[tuple[Any, str, str]]]:
    """(keyframes, references) as (blob ref, position | role, label). `image` becomes the first keyframe at start."""
    keyframes = [(k["image"], k.get("position", "start")) for k in spec.get("keyframes") or []]
    if spec.get("image"):
        keyframes.insert(0, (spec["image"], "start"))
    keys = [(ref, pos, f"Keyframe {n + 1}") for n, (ref, pos) in enumerate(keyframes)]
    refs = [(r["image"], r.get("role", "subject"), f"Reference {n + 1}") for n, r in enumerate(spec.get("references") or [])]
    return keys, refs


def mode_for(positions: list[Any], has_refs: bool, num_frames: int) -> str:
    """text | image (one keyframe at frame 0) | keyframes | references | keyframes+references."""
    images = bool(positions)
    mode = "references" if has_refs and not images \
        else "keyframes" if len(positions) > 1 or (images and frame_index(positions[0], num_frames) != 0) \
        else "image" if images else "text"
    if has_refs and images:
        mode = "keyframes+references"
    return mode


def derive(spec: dict[str, Any], images: list[tuple[Any, Any]], refs: list[tuple[Any, str]]) -> dict[str, Any]:
    """Everything the legacy API derived from a request. images = [(PIL image, position)], refs = [(PIL image, role)]."""
    aspect = spec["aspect"]
    if aspect == "auto":
        first = images[0][0] if images else (refs[0][0] if refs and refs[0][1] == "scene" else None)
        aspect = nearest_aspect(first.width, first.height) if first is not None else "16:9"
    width, height = SIZES[spec["resolution"]][aspect]
    num_frames = num_frames_for(spec["seconds"])
    steps = steps_for(spec)
    mode = mode_for([p for _i, p in images], bool(refs), num_frames)
    return {"mode": mode, "width": width, "height": height, "aspect": aspect, "resolution": spec["resolution"],
            "num_frames": num_frames, "fps": FPS, "seconds": round(num_frames / FPS, 2), "quality": spec["quality"],
            "steps": steps, "guidance": spec["guidance"], "conditioning_scale": spec["conditioning_scale"]}


def precheck(spec: dict[str, Any]) -> None:
    """What can be verified before the job runs (the legacy API answered 422/413 at POST time): inline images are
    decoded and measured, every keyframe position is parsed. Path references are checked when the job runs."""
    keys, refs = entries(spec)
    for ref, _pos, label in keys:
        if not is_path_ref(ref):
            load_inline(ref, label)
    for ref, _role, label in refs:
        if not is_path_ref(ref):
            load_inline(ref, label)
    frames = num_frames_for(spec["seconds"])
    for _ref, pos, _label in keys:
        frame_index(pos, frames)
