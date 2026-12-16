#!/usr/bin/env python3
"""Make Live mode's face sprites from the expression sheets.

Input: packages/ui/assets-src/live-faces/<id>.jpg, one 4x4 sheet per character drawn by ChatGPT image (the same real
person in 16 expressions, in this order, row by row):
  neutral, listening, blink, "ah" / "oo", "ee", mid-word, smile / laugh, smirk, surprised, thinking /
  sad, angry, excited, side-eye.

Output: packages/ui/src/live/faces/<id>.webp, the same 4x4 grid cropped to head and shoulders (width/height 0.82, the
live face's shape) with every cell shifted so the face sits where it does in the neutral cell (the sheets' eye lines
wander by a few pixels, which would make the face jump when the animation switches cells).

Run: python3 scripts/gen-live-faces.py
"""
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


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    for src in sorted(SRC.glob('*.jpg')):
        sheet = Image.open(src).convert('RGB')
        cw, ch = sheet.width / 4, sheet.height / 4
        cells = [np.asarray(sheet.crop((round(c * cw), round(r * ch), round((c + 1) * cw), round((r + 1) * ch))), dtype=np.float32) for r in range(4) for c in range(4)]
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
        out = Image.new('RGB', (CELL_W * 4, CELL_H * 4))
        shifts = []
        for i, cell in enumerate(cells):
            dy, dx = (0, 0) if i == 0 else shift_to(ref, gray(cell))
            shifts.append((dy, dx))
            bg = np.median(np.concatenate([cell[:6].reshape(-1, 3), cell[:, :6].reshape(-1, 3), cell[:, -6:].reshape(-1, 3)]), axis=0)
            padded = np.empty((h + 2 * pad, w + 2 * pad, 3), dtype=np.float32)
            padded[:] = bg
            padded[pad:pad + h, pad:pad + w] = cell
            # Moving the image by (dy, dx) is the same as moving the crop window by (-dy, -dx).
            y, x = pad + y0 - dy, pad + x0 - dx
            piece = Image.fromarray(padded[y:y + crop_h, x:x + crop_w].astype(np.uint8)).resize((CELL_W, CELL_H), Image.LANCZOS)
            out.paste(piece, ((i % 4) * CELL_W, (i // 4) * CELL_H))
        out = tone(out)
        dest = OUT / f'{src.stem}.webp'
        out.save(dest, 'WEBP', quality=82, method=6)
        print(f'{dest.relative_to(ROOT)}  {dest.stat().st_size // 1024} KB  shifts {shifts}')


if __name__ == '__main__':
    main()
