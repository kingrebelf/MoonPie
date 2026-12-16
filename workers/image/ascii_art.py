"""Photorealistic ASCII art: a picture redrawn with printable ASCII characters (the image worker's `ascii` op).

Each character cell is matched by *shape*, not only by brightness: the cell is sampled in a 2 x 3 grid and the
character whose own 2 x 3 coverage is nearest is drawn, so edges (a jaw line, the rim of an eye, a strand of hair)
follow the picture. The cell's brightness then sets the ink's brightness on a dark background, which is what makes
the result read as a photograph from a distance and as text up close.

The browser draws the live avatar's ASCII feel with the same rules (packages/ui/src/ascii/ascii-art.ts) and the
same character atlas (ascii_glyphs.json, written by scripts/gen-ascii-glyphs.py).
"""
from __future__ import annotations

import base64
import json
from functools import lru_cache
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
GX, GY = 2, 3                 # the sampling grid inside one character cell (the shape vector)
GLOW = 0.16                   # a faint wash of the cell's colour behind the character: readable when shown small
MIN_COLUMNS, MAX_COLUMNS, DEFAULT_COLUMNS = 40, 400, 160
MIN_CONTRAST, MAX_CONTRAST, DEFAULT_CONTRAST = 1.0, 3.0, 1.6

# name: (background, ink); ink None draws every character in the picture's own colour.
PALETTES: dict[str, tuple[tuple[int, int, int], tuple[int, int, int] | None]] = {
    "cyan": ((10, 21, 40), (128, 255, 236)),
    "green": ((3, 12, 6), (96, 255, 140)),
    "amber": ((16, 9, 2), (255, 186, 72)),
    "white": ((0, 0, 0), (240, 240, 240)),
    "paper": ((246, 242, 232), (22, 22, 28)),
    "color": ((6, 6, 10), None),
}
LIGHT_PALETTES = {"paper"}    # dark characters on a light page: the picture's dark parts get the dense characters


@lru_cache(maxsize=2)
def load_glyphs(path: str | None = None) -> tuple[str, np.ndarray, np.ndarray]:
    """The characters, their coverage (n, h, w) in 0..1 and their shape vectors (n, 6), each region on its own scale."""
    atlas = json.loads(Path(path or HERE / "ascii_glyphs.json").read_text(encoding="utf-8"))
    w, h, chars = atlas["width"], atlas["height"], atlas["chars"]
    cov = np.frombuffer(base64.b64decode(atlas["coverage"]), dtype=np.uint8).reshape(len(chars), h, w).astype(np.float32) / 255.0
    vec = np.zeros((len(chars), GY * GX), np.float32)
    for gy in range(GY):
        for gx in range(GX):
            y0, y1 = round(gy * h / GY), round((gy + 1) * h / GY)
            x0, x1 = round(gx * w / GX), round((gx + 1) * w / GX)
            vec[:, gy * GX + gx] = cov[:, y0:y1, x0:x1].mean(axis=(1, 2))
    vec /= np.maximum(vec.max(axis=0, keepdims=True), 1e-6)
    return chars, cov, vec


def grid_size(width: int, height: int, columns: int, cell_w: int = 8, cell_h: int = 14) -> tuple[int, int]:
    """Columns and rows for a picture: characters are taller than wide, so there are fewer rows than columns."""
    columns = max(MIN_COLUMNS, min(int(columns), MAX_COLUMNS))
    rows = max(8, round(columns * (height / max(width, 1)) * (cell_w / cell_h)))
    return columns, rows


def render(image, columns: int = DEFAULT_COLUMNS, palette: str = "cyan", contrast: float = DEFAULT_CONTRAST):
    """A PIL image as ASCII art. Returns (RGB PIL image of columns*8 x rows*14 px, the text, columns, rows)."""
    from PIL import Image
    chars, cov, vec = load_glyphs()
    _, ch, cw = cov.shape
    if palette not in PALETTES:
        raise ValueError(f"palette must be one of {', '.join(PALETTES)}")
    contrast = max(MIN_CONTRAST, min(float(contrast), MAX_CONTRAST))
    rgba = image.convert("RGBA")
    base = Image.new("RGBA", rgba.size, (0, 0, 0, 255))   # see-through parts are background
    base.alpha_composite(rgba)
    rgb = base.convert("RGB")
    cols, rows = grid_size(rgb.width, rgb.height, columns, cw, ch)
    small = np.asarray(rgb.resize((cols * GX, rows * GY), Image.LANCZOS), dtype=np.float32) / 255.0
    lum = small[..., 0] * 0.2126 + small[..., 1] * 0.7152 + small[..., 2] * 0.0722
    # Auto levels: the darkest 1 % becomes black and the brightest 1 % full, so a flat picture still reads.
    # A flat picture (one grey) keeps its own brightness rather than being stretched to black.
    lo, hi = np.percentile(lum, 1), np.percentile(lum, 99)
    if hi - lo < 0.05:
        lo, hi = 0.0, 1.0
    lum = np.clip((lum - lo) / (hi - lo), 0.0, 1.0)
    if palette in LIGHT_PALETTES:
        lum = 1.0 - lum
    cells = lum.reshape(rows, GY, cols, GX).transpose(0, 2, 1, 3).reshape(rows * cols, GY * GX)
    # Sharpen the shape inside each cell: every region is pushed away from the cell's brightest one.
    peak = cells.max(axis=1, keepdims=True)
    want = (cells / np.maximum(peak, 1e-6)) ** contrast * peak
    # Nearest character by shape (squared distance; |want|^2 is the same for every character), in chunks.
    pick = np.empty(want.shape[0], np.int32)
    norms = (vec ** 2).sum(axis=1)
    for start in range(0, want.shape[0], 8192):
        part = want[start:start + 8192]
        pick[start:start + 8192] = (norms[None, :] - 2.0 * part @ vec.T).argmin(axis=1)
    pick = pick.reshape(rows, cols)
    mean = cells.mean(axis=1).reshape(rows, cols)
    bg_rgb, ink = PALETTES[palette]
    bg = np.array(bg_rgb, np.float32)
    level = np.clip(0.22 + 0.95 * mean ** 0.75, 0.0, 1.0)
    if ink is None:
        colour = small.reshape(rows, GY, cols, GX, 3).mean(axis=(1, 3))
        colour = colour / np.maximum(colour.max(axis=-1, keepdims=True), 1e-3) * level[..., None] * 255.0
    else:
        colour = bg + (np.array(ink, np.float32) - bg) * level[..., None]
    paint = np.repeat(np.repeat(colour, ch, axis=0), cw, axis=1)
    alpha = cov[pick].transpose(0, 2, 1, 3).reshape(rows * ch, cols * cw)[..., None]
    glow = GLOW * np.repeat(np.repeat(mean, ch, axis=0), cw, axis=1)[..., None]
    under = bg + (paint - bg) * glow
    out = under + (paint - under) * alpha
    picture = Image.fromarray(np.clip(out + 0.5, 0, 255).astype(np.uint8), "RGB")
    text = "\n".join("".join(chars[i] for i in row) for row in pick.tolist()) + "\n"
    return picture, text, cols, rows
