#!/usr/bin/env python3
"""Make Live mode's face sprites from the expression sheets.

Input: packages/ui/assets-src/live-faces/<id>.jpg (and <id>-2.jpg, 16 more expressions), 4x4 sheets per character drawn by ChatGPT image (the same real
person in 16 expressions, in this order, row by row):
  neutral, listening, blink, "ah" / "oo", "ee", mid-word, smile / laugh, smirk, surprised, thinking /
  sad, angry, excited, side-eye.

Output: packages/ui/src/live/faces/<id>.webp, the same 4x4 grid cropped to head and shoulders (width/height 0.82, the
live face's shape) with every cell resized and shifted so the head is the size it is in the neutral cell and sits
where it does there (the sheets draw the head a few percent larger or smaller from cell to cell and their eye lines
wander by a few pixels, which would make the face swell and jump when the animation switches cells).

Run: python3 scripts/gen-live-faces.py
"""
import json
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / 'packages/ui/assets-src/live-faces'
OUT = ROOT / 'packages/ui/src/live/faces'
CELL_W, CELL_H = 240, 292  # 0.82
ASPECT = CELL_W / CELL_H
MAX_SHIFT = 30  # source pixels
ZOOM = 0.84  # share of the cell's height kept
TOP = 0.0  # where the crop starts (share of the cell's height)
BLACK = 0.12  # toned grey that becomes black
MID = 0.55
BLUR = 14  # px: what counts as broad tone
DETAIL = 2.4  # how much stronger the small things get  # the face's middle grey lands here after toning


def gray(a: np.ndarray) -> np.ndarray:
    return a[..., 0] * 0.299 + a[..., 1] * 0.587 + a[..., 2] * 0.114


def shift_to(ref: np.ndarray, img: np.ndarray) -> tuple[int, int]:
    """How far `img` must move (dy, dx) to line up with `ref`: phase correlation on the top of the head and the eyes
    (the mouth and brows change between expressions; hair, forehead and eye sockets mostly do not)."""
    h, w = ref.shape
    top = slice(0, int(h * 0.55))
    a = ref[top] - ref[top].mean()
    b = img[top] - img[top].mean()
    win = np.outer(np.hanning(a.shape[0]), np.hanning(a.shape[1]))
    fa, fb = np.fft.fft2(a * win), np.fft.fft2(b * win)
    r = fa * np.conj(fb)
    r /= np.abs(r) + 1e-9
    c = np.abs(np.fft.ifft2(r))
    dy, dx = np.unravel_index(np.argmax(c), c.shape)
    if dy > c.shape[0] // 2:
        dy -= c.shape[0]
    if dx > c.shape[1] // 2:
        dx -= c.shape[1]
    return int(np.clip(dy, -MAX_SHIFT, MAX_SHIFT)), int(np.clip(dx, -MAX_SHIFT, MAX_SHIFT))


SCALES = [round(0.90 + 0.01 * i, 2) for i in range(21)]  # 0.90 .. 1.10


def scaled(img: np.ndarray, scale: float) -> np.ndarray:
    """`img` (grey or RGB) made `scale` times as large about its middle, on a canvas of the same size; the room that
    opens up round a smaller picture is filled with the picture's own edge colour (the background)."""
    if scale == 1:
        return img
    h, w = img.shape[:2]
    cx, cy = w / 2, h / 2
    # PIL's affine maps output to input coordinates.
    coeffs = (1 / scale, 0, cx - cx / scale, 0, 1 / scale, cy - cy / scale)
    if img.ndim == 2:
        fill = float(np.median(np.concatenate([img[:4].ravel(), img[:, :4].ravel(), img[:, -4:].ravel()])))
        return np.asarray(Image.fromarray(img.astype(np.float32), 'F').transform((w, h), Image.AFFINE, coeffs, Image.BICUBIC, fillcolor=fill), dtype=np.float32)
    bg = np.median(np.concatenate([img[:6].reshape(-1, 3), img[:, :6].reshape(-1, 3), img[:, -6:].reshape(-1, 3)]), axis=0)
    pic = Image.fromarray(np.clip(img, 0, 255).astype(np.uint8)).transform((w, h), Image.AFFINE, coeffs, Image.BICUBIC, fillcolor=tuple(int(v) for v in bg))
    return np.asarray(pic, dtype=np.float32)


def fit(ref: np.ndarray, img: np.ndarray) -> float:
    """How alike the top of the head and the eyes are (1: the same), as normalised correlation."""
    h = ref.shape[0]
    a = ref[: int(h * 0.55)]
    b = img[: int(h * 0.55)]
    a = a - a.mean()
    b = b - b.mean()
    return float((a * b).sum() / (np.sqrt((a * a).sum() * (b * b).sum()) + 1e-9))


def moved(img: np.ndarray, dy: int, dx: int) -> np.ndarray:
    out = np.empty_like(img)
    out[:] = np.median(img[:4])
    h, w = img.shape
    ys, yd = (slice(0, h - dy), slice(dy, h)) if dy >= 0 else (slice(-dy, h), slice(0, h + dy))
    xs, xd = (slice(0, w - dx), slice(dx, w)) if dx >= 0 else (slice(-dx, w), slice(0, w + dx))
    out[yd, xd] = img[ys, xs]
    return out


def align_to(ref: np.ndarray, img: np.ndarray) -> tuple[float, int, int]:
    """The size and the move (scale, dy, dx) that put the head in `img` where it is in `ref`. The sheets draw the same
    person a few percent larger or smaller from cell to cell; with a move alone the face swells and shrinks whenever
    the expression changes. A different size is only taken when it clearly fits better than the size as drawn."""
    best = (1.0, *shift_to(ref, img))
    plain = fit(ref, moved(img, best[1], best[2]))
    top = plain
    for s in SCALES:
        if s == 1:
            continue
        g = scaled(img, s)
        dy, dx = shift_to(ref, g)
        f = fit(ref, moved(g, dy, dx))
        if f > top:
            top, best = f, (s, dy, dx)
    return best if top > plain + 0.01 else (1.0, *shift_to(ref, img))


def tone(img: Image.Image) -> Image.Image:
    """Make the photos read well as ASCII, like a printed engraving: lift the face's broad tones to `MID` (dark and
    light skin alike) while making the small things (eyes, brows, lips, wrinkles, glasses) much stronger, and keep the
    background black."""
    a = np.asarray(img, dtype=np.float32) / 255
    lum = np.clip(gray(a * 255) / 255, 1e-4, 1)
    face = lum[lum > 0.12]
    med = float(np.median(face)) if face.size else 0.4
    g = np.log(MID) / np.log(max(0.05, min(0.95, med)))
    lum_img = Image.fromarray((lum * 255).astype(np.uint8))
    base = np.asarray(lum_img.filter(ImageFilter.GaussianBlur(BLUR)), dtype=np.float32) / 255
    detail = lum - base
    toned = np.clip(base, 1e-4, 1) ** g + detail * DETAIL
    # A black point a little above the background, so it stays empty in the ASCII.
    toned = np.clip((toned - BLACK) / (1 - BLACK), 0, 1)
    ratio = toned / lum
    out = np.clip(a * ratio[..., None], 0, 1)
    pic = Image.fromarray((out * 255).astype(np.uint8))
    return pic.filter(ImageFilter.UnsharpMask(radius=1.2, percent=50, threshold=2))


def find_regions(sprite: np.ndarray) -> dict:
    """Where the mouth and the eyes are, as ellipses in a cell (0..1): from what changes between the neutral photo and
    the mouth photos ("ah", "oo", "ee") and the blink photo. The live face blends only these parts for talking and
    blinking, so the rest of the face holds still and the motion is continuous."""
    def cell(i: int) -> np.ndarray:
        r, c = divmod(i, 4)
        return gray(sprite[r * CELL_H:(r + 1) * CELL_H, c * CELL_W:(c + 1) * CELL_W])

    def blur(a: np.ndarray, k: int = 9) -> np.ndarray:
        img = Image.fromarray(np.clip(a, 0, 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(k))
        return np.asarray(img, dtype=np.float32)

    def centre(diff: np.ndarray, y_from: float, y_to: float) -> tuple[float, float]:
        # Only the middle of the face: the rest differs between photos mostly because the head moved a little.
        d = blur(diff)
        d[: int(CELL_H * y_from)] = 0
        d[int(CELL_H * y_to):] = 0
        d[:, : int(CELL_W * 0.28)] = 0
        d[:, int(CELL_W * 0.72):] = 0
        m = d > d.max() * 0.6
        ys, xs = np.nonzero(m)
        w = d[m]
        return float((xs * w).sum() / w.sum()) / CELL_W, float((ys * w).sum() / w.sum()) / CELL_H

    neutral = cell(0)
    mx, my = centre(sum(np.abs(cell(i) - neutral) for i in (3, 4, 5, 6)), 0.55, 0.92)
    ex, ey = centre(np.abs(cell(2) - neutral), 0.25, 0.55)
    # Sizes of a face this big in the cell: the mouth with room for the open jaw below it, the eyes as a wide band.
    m = {'x': round(mx, 3), 'y': round(my + 0.02, 3), 'rx': 0.2, 'ry': 0.15}
    e = {'x': round(ex, 3), 'y': round(ey, 3), 'rx': 0.3, 'ry': 0.085}
    return {'mouth': m, 'eyes': e}


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    regions: dict = {}
    for src in sorted(s for s in SRC.glob('*.jpg') if not s.stem.endswith('-2')):
        # The first sheet, then the second sheet of 16 more expressions when there is one (same person, same order of
        # cells as FRAME in packages/ui/src/live/photo.ts).
        cells = []
        for path in [src, SRC / f'{src.stem}-2.jpg']:
            if not path.exists():
                continue
            sheet = Image.open(path).convert('RGB')
            cw, ch = sheet.width / 4, sheet.height / 4
            cells += [np.asarray(sheet.crop((round(c * cw), round(r * ch), round((c + 1) * cw), round((r + 1) * ch))), dtype=np.float32) for r in range(4) for c in range(4)]
        h = min(c.shape[0] for c in cells)
        w = min(c.shape[1] for c in cells)
        cells = [c[:h, :w] for c in cells]
        ref = gray(cells[0])
        # Crop: head and a little shoulder, centred, at the live face's shape (the sheets leave a lot of room around
        # the head; a face that fills the frame reads far better as ASCII). Cells are padded with the background so a
        # shifted cell never shows an edge.
        crop_h = round(h * ZOOM)
        crop_w = min(w, round(crop_h * ASPECT))
        x0 = (w - crop_w) // 2
        y0 = round(h * TOP)
        pad = MAX_SHIFT
        out = Image.new('RGB', (CELL_W * 4, CELL_H * (len(cells) // 4)))
        shifts = []
        for i, cell in enumerate(cells):
            scale, dy, dx = (1.0, 0, 0) if i == 0 else align_to(ref, gray(cell))
            shifts.append((scale, dy, dx))
            cell = scaled(cell, scale)
            bg = np.median(np.concatenate([cell[:6].reshape(-1, 3), cell[:, :6].reshape(-1, 3), cell[:, -6:].reshape(-1, 3)]), axis=0)
            padded = np.empty((h + 2 * pad, w + 2 * pad, 3), dtype=np.float32)
            padded[:] = bg
            padded[pad:pad + h, pad:pad + w] = cell
            # Moving the image by (dy, dx) is the same as moving the crop window by (-dy, -dx).
            y, x = pad + y0 - dy, pad + x0 - dx
            piece = Image.fromarray(padded[y:y + crop_h, x:x + crop_w].astype(np.uint8)).resize((CELL_W, CELL_H), Image.LANCZOS)
            out.paste(piece, ((i % 4) * CELL_W, (i // 4) * CELL_H))
        out = tone(out)
        regions[src.stem] = find_regions(np.asarray(out, dtype=np.float32))
        dest = OUT / f'{src.stem}.webp'
        out.save(dest, 'WEBP', quality=76, method=6)
        print(f'{dest.relative_to(ROOT)}  {dest.stat().st_size // 1024} KB  {regions[src.stem]}')
        print('  sizes:', ' '.join(f'{sc:.2f}' for sc, _, _ in shifts))
    lines = [f'  {k}: {json.dumps(v).replace(chr(34), "")},' for k, v in sorted(regions.items())]
    (OUT / 'regions.ts').write_text(
        "// Made by scripts/gen-live-faces.py: where the mouth and eyes are in each character's photos (ellipses, 0..1 of a cell).\n"
        "import type { FaceRegions } from '../photo';\n\n"
        'export const FACE_REGIONS: Record<string, FaceRegions> = {\n' + '\n'.join(lines) + '\n};\n')


if __name__ == '__main__':
    main()
