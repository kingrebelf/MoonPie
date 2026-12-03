"""Input image preparation of the 3D Studio, ported unchanged from ai3d/studio/services/studio_api.py
(`decode_image`, lines 132-175). Only the first step differs: the bytes arrive already decoded (blob reference) instead
of as a base64 string.

Rules: at most 16 MiB; PNG/JPEG/WebP/BMP/GIF/TIFF; EXIF-transposed; sides 32..4096 px. An image with any alpha < 255 is
kept as is (it must have some alpha > 204): background_method "existing_alpha". Otherwise near-black pixels (max channel
<= 24) connected to the border become transparent, needing >= 35% black border pixels and >= 32 removed pixels:
"pure_black_border". Anything else is refused.
"""
from __future__ import annotations

import base64
import binascii
import io
from typing import Any

MAX_IMAGE_BYTES = 16 * 1024 * 1024
MAX_IMAGE_SIDE = 4096
BLACK_BACKGROUND_THRESHOLD = 24
SUPPORTED_IMAGE_FORMATS = {"PNG", "JPEG", "WEBP", "BMP", "GIF", "TIFF"}


def decode_base64(value: str) -> bytes:
    encoded = value.split(",", 1)[1] if value.startswith("data:") and "," in value else value
    try:
        return base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("Image data is not valid base64") from exc


def decode_image(raw: bytes) -> tuple[Any, dict[str, Any]]:
    """bytes -> (RGBA PIL image, {"background_method": ...}); raises ValueError with the legacy message."""
    import numpy as np
    from PIL import Image, ImageOps
    from scipy import ndimage

    if not raw or len(raw) > MAX_IMAGE_BYTES:
        raise ValueError("Each image must be between 1 byte and 16 MiB")
    try:
        with Image.open(io.BytesIO(raw)) as source:
            image_format = (source.format or "").upper()
            if image_format not in SUPPORTED_IMAGE_FORMATS:
                raise ValueError("Use a PNG, JPEG, WebP, BMP, GIF, or TIFF image")
            source.seek(0)
            source.load()
            image = ImageOps.exif_transpose(source)
            if max(image.size) > MAX_IMAGE_SIDE:
                raise ValueError(f"Image sides must be at most {MAX_IMAGE_SIDE} pixels")
            if image.width < 32 or image.height < 32:
                raise ValueError("Image sides must be at least 32 pixels")
            rgba = image.convert("RGBA")
            alpha = np.asarray(rgba.getchannel("A"))
            if int(alpha.min()) < 255:
                if not np.any(alpha > 204):
                    raise ValueError("The transparency mask contains no visible object pixels")
                return rgba.copy(), {"background_method": "existing_alpha"}
            rgb = np.asarray(rgba.convert("RGB"))
            black = np.max(rgb, axis=2) <= BLACK_BACKGROUND_THRESHOLD
            border = np.concatenate((black[0, :], black[-1, :], black[:, 0], black[:, -1]))
            if float(border.mean()) < 0.35:
                raise ValueError("An image has no transparency and no solid black background. Upload a cut-out PNG with transparency or a solid black background.")
            seeds = np.zeros(black.shape, dtype=bool)
            seeds[0, :], seeds[-1, :], seeds[:, 0], seeds[:, -1] = black[0, :], black[-1, :], black[:, 0], black[:, -1]
            background = ndimage.binary_propagation(seeds, structure=np.ones((3, 3), dtype=bool), mask=black)
            if int(background.sum()) < 32:
                raise ValueError("No removable black background was found at the image edges")
            out = np.empty((image.height, image.width, 4), dtype=np.uint8)
            out[:, :, :3] = rgb
            out[:, :, 3] = np.where(background, 0, 255).astype(np.uint8)
            return Image.fromarray(out, "RGBA"), {"background_method": "pure_black_border"}
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError("An image could not be decoded. Use a supported PNG, JPEG, WebP, BMP, GIF, or TIFF image.") from exc
