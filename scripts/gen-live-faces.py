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


FEATHER = 22  # source pixels over which a cell's top and bottom fade into the background
MAX_TURN = 22.0  # degrees: the most a head is turned upright


def upright(ref: np.ndarray, img: np.ndarray) -> tuple[np.ndarray, float]:
    """How to turn, size and move `img` (RGB) as a whole so its head sits as the head in `ref` does: the 3x3 map from a
    point of `ref` to the same point of `img`, and the turn (degrees) taken out. The sheets tilt the head differently from photo to photo ("listening" leans, "thinking" tips
    back). An in-between of two tilts made by moving points looks like a face being squeezed, because only the middle of
    the face is moved and the outline is not; so every photo gets the neutral photo's pose, and the live face tilts
    its head itself, as a whole. Found from where the stiff parts of the head (forehead, eye sockets, nose, ears) are
    in both photos, twice over."""
    import cv2
    h, w = ref.shape[:2]
    ys, xs = np.mgrid[0:h, 0:w].astype(np.float32)
    # The stiff part of the head: from the hairline to just under the nose.
    v = ys / h
    u = np.abs(xs / w - 0.5)
    stiff = (v > 0.12) & (v < 0.62) & (u < 0.36)
    out = img
    turn, size = 0.0, 1.0
    total = np.eye(3)
    a = cv2.GaussianBlur(np.clip(gray(ref), 0, 255).astype(np.uint8), (0, 0), 1.5)
    for _ in range(3):
        b = cv2.GaussianBlur(np.clip(gray(out), 0, 255).astype(np.uint8), (0, 0), 1.5)
        dis = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_MEDIUM)
        fwd = dis.calc(a, b, None)
        bwd = dis.calc(b, a, None)
        back = cv2.remap(bwd, xs + fwd[..., 0], ys + fwd[..., 1], cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
        ok = stiff & (np.sqrt(((fwd + back) ** 2).sum(-1)) < 1.5)
        ok[::, ::] &= (np.indices((h, w)).sum(0) % 3 == 0)
        if ok.sum() < 200:
            break
        src = np.stack([xs[ok], ys[ok]], 1)
        dst = src + fwd[ok]
        m, _ = cv2.estimateAffinePartial2D(src, dst, method=cv2.RANSAC, ransacReprojThreshold=2.0)
        if m is None:
            break
        s = float(np.hypot(m[0, 0], m[1, 0]))
        ang = float(np.degrees(np.arctan2(m[1, 0], m[0, 0])))
        if abs(ang) < 0.15 and abs(s - 1) < 0.004 and abs(m[0, 2]) + abs(m[1, 2]) < 0.6:
            break
        if abs(turn + ang) > MAX_TURN or not 0.88 < size * s < 1.12:
            break
        turn += ang
        size *= s
        # m maps a point of `ref` to the same point of the photo as it is now: read the photo there.
        total = total @ np.vstack([m, [0, 0, 1]])
        out = cv2.warpAffine(img, total[:2], (w, h), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REPLICATE)
    return total, turn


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


FLOW_W, FLOW_H = 60, 73  # the grid a flow is kept on (a quarter of a cell each way)
FLOW_MAX = 24.0  # px: the largest move kept


def face_window() -> np.ndarray:
    """1 over the face, fading to 0 toward the cell's edges: hair ends, ears, shoulders and background are never moved
    (there the in-betweens are a plain soft dissolve), so nothing swims round the head."""
    ys, xs = np.mgrid[0:CELL_H, 0:CELL_W].astype(np.float32)
    dx = (xs / CELL_W - 0.5) / 0.44
    dy = (ys / CELL_H - 0.56) / 0.50
    r = np.sqrt(dx * dx + dy * dy)
    edge = np.minimum(np.minimum(xs, CELL_W - 1 - xs), np.minimum(ys, CELL_H - 1 - ys))
    return np.clip((1.0 - r) / 0.3, 0, 1) * np.clip((edge - 4) / 26, 0, 1)


def flow_between(ref: np.ndarray, img: np.ndarray) -> tuple[np.ndarray, float]:
    """Where each point of `ref` is in `img`: (H, W, 2) of (dx, dy) so that ref(x) looks like img(x + flow), and how
    much of the face it could follow (0..1). Dense optical flow both ways; where going there and back does not come
    home (a mouth that opens, an eye that shuts: things with no counterpart) the flow is taken from its surroundings."""
    try:
        import cv2
    except ImportError as e:  # pragma: no cover
        raise SystemExit('gen-live-faces.py needs OpenCV for the in-between frames: pip install opencv-python-headless') from e
    a = cv2.GaussianBlur(np.clip(ref, 0, 255).astype(np.uint8), (0, 0), 1.2)
    b = cv2.GaussianBlur(np.clip(img, 0, 255).astype(np.uint8), (0, 0), 1.2)
    dis = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_MEDIUM)
    dis.setFinestScale(1)
    fwd = dis.calc(a, b, None)
    bwd = dis.calc(b, a, None)
    ys, xs = np.mgrid[0:CELL_H, 0:CELL_W].astype(np.float32)
    back = cv2.remap(bwd, xs + fwd[..., 0], ys + fwd[..., 1], cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
    err = np.sqrt(((fwd + back) ** 2).sum(-1))
    mag = np.sqrt((fwd ** 2).sum(-1))
    conf = np.exp(-(err / 2.5) ** 2) * (mag < FLOW_MAX)
    win = face_window()
    # Confidence-weighted smoothing: unsure places take the movement of the sure places round them.
    k = (0, 0)
    num = cv2.GaussianBlur(fwd * conf[..., None], k, 6)
    den = cv2.GaussianBlur(conf, k, 6)
    smooth = num / np.maximum(den, 1e-3)[..., None]
    smooth = cv2.GaussianBlur(smooth, k, 2.5)
    trust = np.clip(den / 0.25, 0, 1)
    flow = smooth * (win * trust)[..., None]
    quality = float((conf * win).sum() / max(win.sum(), 1e-6))
    return flow.astype(np.float32), quality


def lids(neutral: np.ndarray, blink: np.ndarray, eyes: dict) -> list:
    """The two eyes as boxes (0..1 of a cell): where the lid starts (the top of the open eye) and where the lashes
    rest when shut, from what differs between the open-eyed and the blinking photo."""
    def blur(a: np.ndarray, k: float) -> np.ndarray:
        return np.asarray(Image.fromarray(np.clip(a, 0, 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(k)), dtype=np.float32)
    d = blur(np.abs(blink - neutral), 2)
    y0, y1 = int(CELL_H * (eyes['y'] - 0.09)), int(CELL_H * (eyes['y'] + 0.09))
    out = []
    cx = int(CELL_W * eyes['x'])
    for xa, xb in ((int(CELL_W * (eyes['x'] - 0.3)), cx - 4), (cx + 4, int(CELL_W * (eyes['x'] + 0.3)))):
        part = d[y0:y1, xa:xb]
        if part.size == 0 or part.max() < 8:
            continue
        m = part > part.max() * 0.45
        ys, xs = np.nonzero(m)
        w = part[m]
        ex = float((xs * w).sum() / w.sum()) + xa
        top, bottom = float(np.percentile(ys, 8)) + y0, float(np.percentile(ys, 92)) + y0
        half = max(14.0, float(np.percentile(xs, 95) - np.percentile(xs, 5)) / 2 + 6)
        out.append({'x': round(ex / CELL_W, 3), 'rx': round(half / CELL_W, 3), 'top': round(top / CELL_H, 3), 'lash': round(max(bottom, top + 5) / CELL_H, 3)})
    return out


def flows(sprite: np.ndarray, name: str) -> tuple[Image.Image, list, list]:
    """The flow from the neutral photo to every other photo of a character, as one picture (red: dx, green: dy, each
    around 128 and scaled per cell) on a coarse grid, the scale of each cell (px per 127), and how well each could be
    followed."""
    import cv2
    n = sprite.shape[0] // CELL_H * 4
    def cell(i: int) -> np.ndarray:
        r, c = divmod(i, 4)
        return gray(sprite[r * CELL_H:(r + 1) * CELL_H, c * CELL_W:(c + 1) * CELL_W])
    ref = cell(0)
    atlas = np.full((FLOW_H * (n // 4), FLOW_W * 4, 3), 128, dtype=np.uint8)
    atlas[..., 2] = 0
    scales, quality = [0.0], [1.0]
    for i in range(1, n):
        f, q = flow_between(ref, cell(i))
        small = cv2.resize(f, (FLOW_W, FLOW_H), interpolation=cv2.INTER_AREA)
        scale = max(1.0, float(np.abs(small).max()))
        r, c = divmod(i, 4)
        enc = np.clip(np.round(small / scale * 127 + 128), 1, 255).astype(np.uint8)
        atlas[r * FLOW_H:(r + 1) * FLOW_H, c * FLOW_W:(c + 1) * FLOW_W, :2] = enc
        scales.append(round(scale, 3))
        quality.append(round(q, 2))
    return Image.fromarray(atlas), scales, quality


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    regions: dict = {}
    flow_info: dict = {}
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
        turns = [0.0]
        for i, cell in enumerate(cells):
            scale, dy, dx = (1.0, 0, 0) if i == 0 else align_to(ref, gray(cell))
            shifts.append((scale, dy, dx))
            cell = scaled(cell, scale)
            bg = np.median(np.concatenate([cell[:6].reshape(-1, 3), cell[:, :6].reshape(-1, 3), cell[:, -6:].reshape(-1, 3)]), axis=0)
            padded = np.empty((h + 2 * pad, w + 2 * pad, 3), dtype=np.float32)
            padded[:] = bg
            # Where a sheet cuts the top of the hair or the shoulders at the cell's edge, a moved or turned photo would
            # show that cut as a straight line: the cell's top and bottom fade into the background instead.
            ramp = np.ones(h, dtype=np.float32)
            ramp[:FEATHER] = np.linspace(0, 1, FEATHER) ** 0.7
            ramp[-FEATHER:] = np.linspace(1, 0, FEATHER) ** 0.7
            padded[pad:pad + h, pad:pad + w] = bg + (cell - bg) * ramp[:, None, None]
            # Moving the image by (dy, dx) is the same as moving the crop window by (-dy, -dx).
            y, x = pad + y0 - dy, pad + x0 - dx
            piece = Image.fromarray(padded[y:y + crop_h, x:x + crop_w].astype(np.uint8)).resize((CELL_W, CELL_H), Image.LANCZOS)
            if i == 0:
                first = np.asarray(piece, dtype=np.float32)
            else:
                import cv2
                m, turn = upright(first, np.asarray(piece, dtype=np.float32))
                turns.append(turn)
                if turn or not np.allclose(m, np.eye(3)):
                    # Cut the cell again from the sheet itself, turned: the room round the head in the sheet fills
                    # the corners, so no edge of the photo ever shows. In the crop's own pixels the map is the same
                    # turn with the move scaled up.
                    k = CELL_W / crop_w
                    big = np.array([[m[0, 0], m[0, 1], m[0, 2] / k + x], [m[1, 0], m[1, 1], m[1, 2] / k + y]])
                    cut = cv2.warpAffine(padded, big, (crop_w, crop_h), flags=cv2.INTER_CUBIC | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_CONSTANT, borderValue=tuple(float(c) for c in bg))
                    piece = Image.fromarray(np.clip(cut, 0, 255).astype(np.uint8)).resize((CELL_W, CELL_H), Image.LANCZOS)
            out.paste(piece, ((i % 4) * CELL_W, (i // 4) * CELL_H))
        out = tone(out)
        arr = np.asarray(out, dtype=np.float32)
        regions[src.stem] = find_regions(arr)
        regions[src.stem]['lids'] = lids(gray(arr[:CELL_H, :CELL_W]), gray(arr[:CELL_H, 2 * CELL_W:3 * CELL_W]), regions[src.stem]['eyes'])
        atlas, scales, quality = flows(arr, src.stem)
        atlas.save(OUT / f'{src.stem}.flow.png', optimize=True)
        flow_info[src.stem] = {'scale': scales, 'quality': quality}
        print('  flow quality:', ' '.join(f'{q:.2f}' for q in quality), f' {(OUT / (src.stem + ".flow.png")).stat().st_size // 1024} KB')
        dest = OUT / f'{src.stem}.webp'
        out.save(dest, 'WEBP', quality=76, method=6)
        print(f'{dest.relative_to(ROOT)}  {dest.stat().st_size // 1024} KB  {regions[src.stem]}')
        print('  sizes:', ' '.join(f'{sc:.2f}' for sc, _, _ in shifts))
        print('  turned upright by (degrees):', ' '.join(f'{a:+.1f}' for a in turns))
    lines = [f'  {k}: {json.dumps(v).replace(chr(34), "")},' for k, v in sorted(regions.items())]
    (OUT / 'regions.ts').write_text(
        "// Made by scripts/gen-live-faces.py: where the mouth and eyes are in each character's photos (ellipses, 0..1 of a cell).\n"
        "import type { FaceRegions } from '../photo';\n\n"
        'export const FACE_REGIONS: Record<string, FaceRegions> = {\n' + '\n'.join(lines) + '\n};\n')
    flines = [f'  {k}: {json.dumps(v).replace(chr(34), "")},' for k, v in sorted(flow_info.items())]
    (OUT / 'flows.ts').write_text(
        "// Made by scripts/gen-live-faces.py: how each character's photos map onto the neutral one (see ../morph.ts).\n"
        "// `scale`: px (of a 240 x 292 cell) per 127 in <id>.flow.png, per cell; `quality`: how much of the face the flow\n"
        "// could follow (low: that photo's in-betweens are mostly a dissolve).\n"
        f'export const FLOW_GRID = {{ w: {FLOW_W}, h: {FLOW_H} }} as const;\n\n'
        'export const FACE_FLOWS: Record<string, { scale: number[]; quality: number[] }> = {\n' + '\n'.join(flines) + '\n};\n')


if __name__ == '__main__':
    main()
