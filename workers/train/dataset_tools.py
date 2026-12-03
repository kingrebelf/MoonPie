"""Dataset Library tools for the Training studio: a CPU-only subprocess run by the Moon-Pie server.

Usage: ``python dataset_tools.py <command>`` with ONE JSON object (the spec) on stdin.

stdout carries JSON lines only:
  * progress lines ``{"progress": done, "total": n, "detail": "..."}`` (throttled to about 4 per second);
  * exactly one final line, ``{"result": {...}}`` on success (exit code 0), or ``{"error": "message"}`` on failure
    (exit code 1).
Anything else (warnings, tracebacks) goes to stderr.

Commands (all paths in specs are absolute; every file written is checked to lie inside the output dirs of the spec):
  ingest   {files:[{path,name}], images_dir, thumbs_dir, out}        images / captions / sidecars / zips -> items.jsonl
  convert  {files:[...], kind, out_rows, out_images, images_dir, thumbs_dir, max_rows}
                                                                      parquet / jsonl / json / csv -> rows + images
  render   {items, images_dir, out_zip, layout, resolution, instruction, name}
                                                                      image dataset export (diffusion|vlm|images_zip|hf)
  table    {rows, out, layout, splits?, name}                         text dataset export (parquet|hf)
  probe    {files:[{path,name}]} or {dir, names:[...]}               image metadata without storing anything
  medium   {dir, thumbs_dir, files:["<sha>.<ext>", ...]}              (re)create missing medium copies -> {made}

Image record (ingest / convert): the image is stored content-addressed as ``images_dir/<sha256>.<ext>`` (jpg / png /
webp bytes kept as-is, anything else converted to png from the EXIF-transposed first frame) with a 320 px webp
thumbnail ``thumbs_dir/<sha256>.webp`` and a medium copy ``thumbs_dir/<sha256>.m.jpg`` (RGB, longest side 1024, no
upscaling, JPEG quality 88; what gets sent to a vision model for captioning), and described as
``{name, file, sha256, width, height, bytes, phash, sharpness, corrupt: false}`` (width/height after EXIF transpose,
bytes = size of the stored file, phash = 64-bit DCT hash as 16 hex chars, sharpness = variance of a 3x3 Laplacian on a
grey copy with longest side 512). Unreadable files give ``{name, corrupt: true, error}`` and store nothing.

Only the standard library, PIL and numpy are imported at start; pyarrow is imported by the commands that need it.
"""
from __future__ import annotations

import csv
import datetime as _dt
import decimal
import hashlib
import io
import json
import math
import os
import posixpath
import re
import sys
import time
import zipfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = 200_000_000

# stdout is reserved for the protocol: anything a library prints goes to stderr instead.
_OUT = sys.stdout
sys.stdout = sys.stderr

IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff"}
CAPTION_EXTS = {".txt", ".caption"}
MAX_FILE_BYTES = 100 * 1024 * 1024
MAX_SIDECAR_BYTES = 4 * 1024 * 1024
MAX_ZIP_MEMBERS = 20000
MAX_ZIP_RATIO = 200
ZIP_RATIO_MIN_BYTES = 1024 * 1024  # the ratio check applies once a member has produced this many bytes
MAX_SKIPPED = 200
THUMB_SIDE = 320
MEDIUM_SIDE = 1024
MEDIUM_QUALITY = 88
SHARP_SIDE = 512
KEEP_FORMATS = {"JPEG": "jpg", "MPO": "jpg", "PNG": "png", "WEBP": "webp"}
MASK_DIRS = {"masks", "mask"}
CONTROL_DIRS = {"control", "controls", "conditioning"}


class ToolError(Exception):
    """A user-facing failure: becomes the final {"error": ...} line."""


# ---- protocol -----------------------------------------------------------------------------------------------------

def emit(obj: dict) -> None:
    _OUT.write(json.dumps(obj, ensure_ascii=False) + "\n")
    _OUT.flush()


class Progress:
    """Throttled progress lines (at most ~4 per second, the last one always goes out when forced)."""

    def __init__(self, interval: float = 0.25):
        self.interval = interval
        self.last = 0.0

    def __call__(self, done: int, total: int, detail: str = "", force: bool = False) -> None:
        now = time.monotonic()
        if not force and now - self.last < self.interval:
            return
        self.last = now
        emit({"progress": int(done), "total": int(total), "detail": str(detail)[:200]})


# ---- spec / path helpers ------------------------------------------------------------------------------------------

def _req(spec: dict, key: str, kind=str):
    if key not in spec or spec[key] is None:
        raise ToolError(f"spec is missing '{key}'")
    val = spec[key]
    if not isinstance(val, kind):
        raise ToolError(f"spec field '{key}' has the wrong type")
    return val


def _abs(value, what: str) -> Path:
    if not isinstance(value, str) or not value or not os.path.isabs(value):
        raise ToolError(f"{what} must be an absolute path")
    return Path(value)


def _out_dir(spec: dict, key: str) -> Path:
    d = _abs(_req(spec, key), key).resolve()
    d.mkdir(parents=True, exist_ok=True)
    return d


def _inside(path: Path, root: Path) -> Path:
    """Resolve ``path`` and require it to lie inside ``root`` (already resolved)."""
    p = Path(path).resolve()
    if p != root and root not in p.parents:
        raise ToolError(f"refusing to write outside the output folder: {p}")
    return p


def _out_file(spec: dict, key: str) -> Path:
    """An output file path from the spec: its parent is the output dir, the file must stay inside it."""
    p = _abs(_req(spec, key), key)
    parent = p.parent.resolve()
    parent.mkdir(parents=True, exist_ok=True)
    return _inside(parent / p.name, parent)


def _write_atomic(path: Path, data: bytes, root: Path) -> None:
    path = _inside(path, root)
    tmp = _inside(path.with_name(f".{path.name}.{os.getpid()}.tmp"), root)
    with open(tmp, "wb") as fh:
        fh.write(data)
    os.replace(tmp, path)


def _plain_name(name: str) -> str:
    """A stored file name from a spec (``<sha>.<ext>``): no folders, no dot names."""
    if not isinstance(name, str) or not name or "/" in name or "\\" in name or name.startswith(".") or "\0" in name:
        raise ToolError(f"bad stored file name: {name!r}")
    return name


def _ext(name: str) -> str:
    return posixpath.splitext(name)[1].lower()


# ---- image analysis -----------------------------------------------------------------------------------------------

_DCT_CACHE: dict = {}


def _dct_matrix(n: int = 32) -> np.ndarray:
    if n not in _DCT_CACHE:
        k = np.arange(n)[:, None]
        i = np.arange(n)[None, :]
        m = np.sqrt(2.0 / n) * np.cos(np.pi * (2 * i + 1) * k / (2 * n))
        m[0, :] = np.sqrt(1.0 / n)
        _DCT_CACHE[n] = m
    return _DCT_CACHE[n]


def _to_rgb(im: Image.Image) -> Image.Image:
    """Flatten any PIL mode to RGB (alpha composited on white, high bit depths scaled)."""
    if im.mode in ("I", "I;16", "I;16B", "I;16L", "F"):
        a = np.asarray(im, dtype=np.float64)
        lo, hi = float(np.nanmin(a)) if a.size else 0.0, float(np.nanmax(a)) if a.size else 1.0
        a = (a - lo) / (hi - lo) * 255.0 if hi > lo else np.zeros_like(a)
        return Image.fromarray(np.nan_to_num(a).clip(0, 255).astype(np.uint8), "L").convert("RGB")
    if im.mode == "P" and "transparency" in im.info:
        im = im.convert("RGBA")
    if im.mode in ("RGBA", "LA", "PA", "RGBa", "La"):
        im = im.convert("RGBA")
        bg = Image.new("RGBA", im.size, (255, 255, 255, 255))
        return Image.alpha_composite(bg, im).convert("RGB")
    return im if im.mode == "RGB" else im.convert("RGB")


def _png_ready(im: Image.Image) -> Image.Image:
    if im.mode in ("1", "L", "LA", "RGB", "RGBA", "I;16"):
        return im
    if im.mode in ("P", "PA"):
        return im.convert("RGBA") if ("transparency" in im.info or im.mode == "PA") else im.convert("RGB")
    if "A" in im.getbands():
        return im.convert("RGBA")
    return _to_rgb(im)


def phash(im: Image.Image) -> str:
    """64-bit DCT perceptual hash: grey 32x32, 2D DCT, top-left 8x8 compared to its median."""
    g = _to_rgb(im).convert("L").resize((32, 32), Image.LANCZOS)
    a = np.asarray(g, dtype=np.float64)
    d = _dct_matrix(32)
    low = (d @ a @ d.T)[:8, :8]
    bits = (low > np.median(low)).flatten()
    value = 0
    for b in bits:
        value = (value << 1) | int(b)
    return f"{value:016x}"


def hamming(a: str, b: str) -> int:
    return bin(int(a, 16) ^ int(b, 16)).count("1")


def sharpness(im: Image.Image) -> float:
    """Variance of a 3x3 Laplacian on a grey copy whose longest side is 512."""
    g = _to_rgb(im).convert("L")
    w, h = g.size
    s = SHARP_SIDE / max(w, h)
    nw, nh = max(1, round(w * s)), max(1, round(h * s))
    if (nw, nh) != (w, h):
        g = g.resize((nw, nh), Image.LANCZOS)
    a = np.asarray(g, dtype=np.float64)
    if a.shape[0] < 3 or a.shape[1] < 3:
        return 0.0
    lap = a[:-2, 1:-1] + a[2:, 1:-1] + a[1:-1, :-2] + a[1:-1, 2:] - 4.0 * a[1:-1, 1:-1]
    return round(float(lap.var()), 4)


def open_image(data: bytes) -> Image.Image:
    """Open + verify, then reopen + load (first frame). Raises on anything unreadable."""
    with Image.open(io.BytesIO(data)) as probe_im:
        probe_im.verify()
    im = Image.open(io.BytesIO(data))
    im.load()
    return im


def analyse(data: bytes) -> tuple:
    """-> (image as loaded, EXIF-transposed image, metadata dict)."""
    im = open_image(data)
    shown = ImageOps.exif_transpose(im)
    if shown is None:  # very old PIL returned None for in_place; be safe
        shown = im
    meta = {"width": shown.width, "height": shown.height, "phash": phash(shown), "sharpness": sharpness(shown)}
    return im, shown, meta


def _err_text(exc: BaseException) -> str:
    msg = str(exc).strip() or exc.__class__.__name__
    return msg[:300]


class ImageStore:
    """Content-addressed image storage with thumbnails."""

    def __init__(self, images_dir: Path, thumbs_dir: Path):
        self.images_dir = images_dir
        self.thumbs_dir = thumbs_dir

    def store(self, data: bytes, name: str) -> dict:
        if len(data) > MAX_FILE_BYTES:
            return {"name": name, "corrupt": True, "error": "file is larger than 100 MB"}
        try:
            im, shown, meta = analyse(data)
            fmt = (im.format or "").upper()
            ext = KEEP_FORMATS.get(fmt)
            if ext:
                stored = data
            else:
                buf = io.BytesIO()
                _png_ready(shown).save(buf, "PNG", optimize=False)
                stored, ext = buf.getvalue(), "png"
            sha = hashlib.sha256(stored).hexdigest()
            fname = f"{sha}.{ext}"
            target = _inside(self.images_dir / fname, self.images_dir)
            if not target.exists():
                _write_atomic(target, stored, self.images_dir)
            thumb = _inside(self.thumbs_dir / f"{sha}.webp", self.thumbs_dir)
            if not thumb.exists():
                t = shown.copy()
                if "A" in t.getbands() or (t.mode == "P" and "transparency" in t.info):
                    t = t.convert("RGBA")
                else:
                    t = _to_rgb(t)
                t.thumbnail((THUMB_SIDE, THUMB_SIDE), Image.LANCZOS)
                buf = io.BytesIO()
                t.save(buf, "WEBP", quality=80)
                _write_atomic(thumb, buf.getvalue(), self.thumbs_dir)
            write_medium(shown, sha, self.thumbs_dir)
        except ToolError:
            raise
        except Exception as exc:  # noqa: BLE001 - any decoder failure means a corrupt image
            return {"name": name, "corrupt": True, "error": _err_text(exc)}
        return {"name": name, "file": fname, "sha256": sha, "width": meta["width"], "height": meta["height"],
                "bytes": len(stored), "phash": meta["phash"], "sharpness": meta["sharpness"], "corrupt": False}


def medium_bytes(shown: Image.Image) -> bytes:
    """RGB JPEG (quality 88) of the EXIF-transposed image, longest side at most 1024 (never upscaled)."""
    m = _to_rgb(shown)
    if max(m.size) > MEDIUM_SIDE:
        m = m.copy()
        m.thumbnail((MEDIUM_SIDE, MEDIUM_SIDE), Image.LANCZOS)
    buf = io.BytesIO()
    m.save(buf, "JPEG", quality=MEDIUM_QUALITY)
    return buf.getvalue()


def write_medium(shown: Image.Image, sha: str, thumbs_dir: Path) -> bool:
    """Write ``thumbs_dir/<sha>.m.jpg`` unless it exists. -> True when written."""
    target = _inside(thumbs_dir / f"{sha}.m.jpg", thumbs_dir)
    if target.exists():
        return False
    _write_atomic(target, medium_bytes(shown), thumbs_dir)
    return True


def probe_bytes(data: bytes, name: str) -> dict:
    if len(data) > MAX_FILE_BYTES:
        return {"name": name, "corrupt": True, "error": "file is larger than 100 MB"}
    try:
        _, _, meta = analyse(data)
    except Exception as exc:  # noqa: BLE001
        return {"name": name, "corrupt": True, "error": _err_text(exc)}
    return {"name": name, **meta, "corrupt": False}


def _read_file(path: Path, limit: int = MAX_FILE_BYTES) -> bytes:
    size = path.stat().st_size
    if size > limit:
        raise ValueError(f"file is larger than {limit // (1024 * 1024)} MB")
    with open(path, "rb") as fh:
        return fh.read(limit + 1)


# ---- zip safety ---------------------------------------------------------------------------------------------------

class ZipRefused(Exception):
    pass


def zip_member_problem(info: zipfile.ZipInfo) -> str | None:
    """Why a member must not be read, or None. Names are never used as filesystem paths anyway."""
    name = info.filename
    if "\\" in name or "\0" in name or "\\" in getattr(info, "orig_filename", ""):
        return "member name contains a backslash"
    if name.startswith("/") or re.match(r"^[A-Za-z]:", name):
        return "member has an absolute path"
    if ".." in name.split("/"):
        return "member path contains '..'"
    mode = (info.external_attr >> 16) & 0o170000
    if mode == 0o120000:
        return "member is a symlink"
    if info.flag_bits & 0x1:
        return "member is encrypted"
    if info.file_size > MAX_FILE_BYTES:
        return "member is larger than 100 MB"
    if info.file_size > ZIP_RATIO_MIN_BYTES and info.file_size > MAX_ZIP_RATIO * max(info.compress_size, 1):
        return "member compression ratio is above 200:1"
    return None


def safe_zip_members(zf: zipfile.ZipFile) -> tuple:
    """-> (readable file members, [(name, error)]). Directories are dropped silently."""
    ok, bad = [], []
    infos = zf.infolist()
    for i, info in enumerate(infos):
        if i >= MAX_ZIP_MEMBERS:
            bad.append((f"({len(infos) - MAX_ZIP_MEMBERS} more members)", f"zip has more than {MAX_ZIP_MEMBERS} members"))
            break
        if info.is_dir():
            continue
        problem = zip_member_problem(info)
        if problem:
            bad.append((info.filename, problem))
        else:
            ok.append(info)
    return ok, bad


def read_zip_member(zf: zipfile.ZipFile, info: zipfile.ZipInfo, limit: int = MAX_FILE_BYTES) -> bytes:
    """Stream a member, counting the bytes really produced (declared sizes are not trusted)."""
    buf = bytearray()
    budget = MAX_ZIP_RATIO * max(info.compress_size, 1)
    with zf.open(info) as fh:
        while True:
            chunk = fh.read(1 << 20)
            if not chunk:
                break
            buf += chunk
            if len(buf) > limit:
                raise ZipRefused(f"member decompresses to more than {limit // (1024 * 1024)} MB")
            if len(buf) > ZIP_RATIO_MIN_BYTES and len(buf) > budget:
                raise ZipRefused("member compression ratio is above 200:1")
    return bytes(buf)


# ---- ingest -------------------------------------------------------------------------------------------------------

def _pair_role(name: str):
    """-> (role, base folder, base stem) with role in {None, 'mask', 'control'}."""
    folder, base = posixpath.split(name)
    stem = posixpath.splitext(base)[0]
    low = stem.lower()
    parent = posixpath.basename(folder).lower()
    for role, suffix, dirs in (("mask", "_mask", MASK_DIRS), ("control", "_control", CONTROL_DIRS)):
        if parent in dirs:
            s = stem[: -len(suffix)] if low.endswith(suffix) else stem
            return role, posixpath.dirname(folder), s
        if low.endswith(suffix) and len(stem) > len(suffix):
            return role, folder, stem[: -len(suffix)]
    return None, folder, stem


def _key(folder: str, stem: str) -> tuple:
    return folder, stem


def _norm_name(name: str) -> str:
    name = name.replace("\\", "/").strip("/")
    return re.sub(r"/+", "/", name)


def _tags_list(value) -> list:
    if isinstance(value, str):
        return [t.strip() for t in value.split(",") if t.strip()]
    if isinstance(value, list):
        return [str(t).strip() for t in value if str(t).strip()]
    return []


def _decode_text(data: bytes) -> str:
    for enc in ("utf-8-sig", "utf-16"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode("latin-1")


def cmd_ingest(spec: dict, progress: Progress) -> dict:
    files = _req(spec, "files", list)
    images_dir, thumbs_dir = _out_dir(spec, "images_dir"), _out_dir(spec, "thumbs_dir")
    out = _out_file(spec, "out")
    store = ImageStore(images_dir, thumbs_dir)

    skipped: list = []

    def skip(name: str, error: str) -> None:
        if len(skipped) < MAX_SKIPPED:
            skipped.append({"name": name, "error": error})

    images: list = []        # {"name", "src": (kind, ...)}
    captions: dict = {}      # key -> caption text
    caption_names: dict = {}
    sidecars: dict = {}      # key -> {"caption"?, "tags"?}
    zips: list = []

    def add_entry(name: str, src: tuple, size_hint: int) -> None:
        ext = _ext(name)
        base = posixpath.basename(name)
        if base.startswith("._") or name.startswith("__MACOSX/") or base in (".DS_Store", "Thumbs.db"):
            return
        folder, stem = posixpath.dirname(name), posixpath.splitext(base)[0]
        if ext in IMAGE_EXTS:
            images.append({"name": name, "src": src})
            return
        if ext in CAPTION_EXTS or ext == ".json":
            if size_hint > MAX_SIDECAR_BYTES:
                skip(name, "text file is larger than 4 MB")
                return
            try:
                text = _decode_text(_load_src(src, MAX_SIDECAR_BYTES))
            except Exception as exc:  # noqa: BLE001
                skip(name, _err_text(exc))
                return
            if ext == ".json":
                try:
                    obj = json.loads(text)
                except ValueError as exc:
                    skip(name, f"bad JSON sidecar: {_err_text(exc)}")
                    return
                if not isinstance(obj, dict):
                    skip(name, "JSON sidecar is not an object")
                    return
                side = {}
                cap = obj.get("caption", obj.get("text"))
                if isinstance(cap, str) and cap.strip():
                    side["caption"] = cap.strip()
                if "tags" in obj:
                    side["tags"] = _tags_list(obj["tags"])
                sidecars[_key(folder, stem)] = side
            else:
                captions[_key(folder, stem)] = text.strip()
                caption_names[_key(folder, stem)] = name
            return
        skip(name, "unsupported file type")

    # 1. list everything (zips are opened and their members listed, never extracted)
    for i, f in enumerate(files):
        if not isinstance(f, dict):
            raise ToolError("each entry of 'files' must be an object {path, name}")
        path = _abs(f.get("path"), "files[].path")
        name = _norm_name(str(f.get("name") or path.name))
        if not path.is_file():
            skip(name, "file not found")
            continue
        size = path.stat().st_size
        if _ext(name) == ".zip" or (_ext(name) == "" and zipfile.is_zipfile(path)):
            try:
                zf = zipfile.ZipFile(path)
            except (zipfile.BadZipFile, OSError) as exc:
                skip(name, f"bad zip: {_err_text(exc)}")
                continue
            zips.append(zf)
            ok, bad = safe_zip_members(zf)
            for mname, err in bad:
                skip(f"{name}:{mname}", err)
            for info in ok:
                mname = _norm_name(info.filename)
                if _ext(mname) == ".zip":
                    skip(f"{name}:{mname}", "nested zips are not supported")
                    continue
                add_entry(mname, ("zip", zf, info), info.file_size)
        else:
            add_entry(name, ("file", path), size)
        progress(i + 1, len(files), f"listing {name}")

    try:
        # 2. store every image (input order)
        recs: list = []
        total = len(images)
        for i, ent in enumerate(images):
            try:
                data = _load_src(ent["src"], MAX_FILE_BYTES)
            except Exception as exc:  # noqa: BLE001
                rec = {"name": ent["name"], "corrupt": True, "error": _err_text(exc)}
            else:
                rec = store.store(data, ent["name"])
                del data
            recs.append(rec)
            progress(i + 1, total, ent["name"])
    finally:
        for zf in zips:
            zf.close()

    # 3. pair masks / controls with their base image, captions / sidecars with images
    by_key: dict = {}
    roles = []
    for idx, ent in enumerate(images):
        role, bfolder, bstem = _pair_role(ent["name"])
        roles.append((role, bfolder, bstem))
        if role is None:
            folder, base = posixpath.split(ent["name"])
            by_key.setdefault(_key(folder, posixpath.splitext(base)[0]), idx)
    attached = set()
    for idx, (role, bfolder, bstem) in enumerate(roles):
        if role is None or recs[idx].get("corrupt"):
            continue
        base_idx = by_key.get(_key(bfolder, bstem))
        if base_idx is None or recs[base_idx].get("corrupt") or role in recs[base_idx]:
            continue
        r = recs[idx]
        recs[base_idx][role] = {"file": r["file"], "sha256": r["sha256"], "width": r["width"], "height": r["height"]}
        attached.add(idx)

    used_caps = set()
    n_ok = n_bad = n_cap = 0
    tmp = _inside(out.with_name(out.name + ".part"), out.parent)
    with open(tmp, "w", encoding="utf-8") as fh:
        for idx, rec in enumerate(recs):
            if idx in attached:
                continue
            if rec.get("corrupt"):
                n_bad += 1
                skip(rec["name"], rec.get("error", "corrupt"))
            else:
                n_ok += 1
                folder, base = posixpath.split(images[idx]["name"])
                k = _key(folder, posixpath.splitext(base)[0])
                side = sidecars.get(k, {})
                cap = captions.get(k) or side.get("caption")
                if cap:
                    rec["caption"] = cap
                    n_cap += 1
                    used_caps.add(k)
                if side.get("tags"):
                    rec["tags"] = side["tags"]
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
    os.replace(tmp, out)
    for k, cname in caption_names.items():
        if k not in used_caps:
            skip(cname, "caption without a matching image")
    progress(total, total, "done", force=True)
    return {"images": n_ok, "corrupt": n_bad, "captions": n_cap, "skipped": skipped}


def _load_src(src: tuple, limit: int) -> bytes:
    if src[0] == "file":
        return _read_file(src[1], limit)
    _, zf, info = src
    return read_zip_member(zf, info, limit)


# ---- convert ------------------------------------------------------------------------------------------------------

def jsonable(v):
    """Make a cell JSON-serialisable: bytes -> "<bytes>", dates -> ISO text, Decimal -> str, numpy -> python."""
    if v is None or isinstance(v, (bool, str)):
        return v
    if isinstance(v, int):
        return v
    if isinstance(v, float):
        return v if math.isfinite(v) else None
    if isinstance(v, (bytes, bytearray, memoryview)):
        return "<bytes>"
    if isinstance(v, dict):
        return {str(k): jsonable(x) for k, x in v.items()}
    if isinstance(v, (list, tuple, set)):
        return [jsonable(x) for x in v]
    if isinstance(v, np.ndarray):
        return jsonable(v.tolist())
    if isinstance(v, np.generic):
        return jsonable(v.item())
    if isinstance(v, (_dt.datetime, _dt.date, _dt.time)):
        return v.isoformat()
    if isinstance(v, decimal.Decimal):
        return str(v)
    return str(v)


def _is_image_struct(t) -> bool:
    import pyarrow as pa
    if not pa.types.is_struct(t):
        return False
    names = {t.field(i).name for i in range(t.num_fields)}
    return bool(names & {"bytes", "path"}) and names <= {"bytes", "path"}


def _image_columns(schema) -> dict:
    """-> {column: 'single'|'list'} for HF Image-like columns."""
    import pyarrow as pa
    cols = {}
    hf_images = set()
    meta = schema.metadata or {}
    try:
        feats = json.loads(meta.get(b"huggingface", b"{}")).get("info", {}).get("features", {})
        hf_images = {k for k, v in feats.items() if isinstance(v, dict) and v.get("_type") == "Image"}
    except (ValueError, AttributeError):
        pass
    for field in schema:
        t = field.type
        if _is_image_struct(t):
            cols[field.name] = "single"
        elif (pa.types.is_list(t) or pa.types.is_large_list(t)) and _is_image_struct(t.value_type):
            cols[field.name] = "list"
        elif field.name in hf_images and pa.types.is_struct(t):
            cols[field.name] = "single"
    return cols


def cmd_convert(spec: dict, progress: Progress) -> dict:
    files = _req(spec, "files", list)
    kind = _req(spec, "kind")
    if kind not in ("parquet", "jsonl", "json", "csv"):
        raise ToolError(f"unknown kind '{kind}'")
    out_rows, out_images = _out_file(spec, "out_rows"), _out_file(spec, "out_images")
    images_dir, thumbs_dir = _out_dir(spec, "images_dir"), _out_dir(spec, "thumbs_dir")
    store = ImageStore(images_dir, thumbs_dir)
    max_rows = int(spec.get("max_rows") or 0)
    paths = [_abs(f, "files[]") for f in files]
    for p in paths:
        if not p.is_file():
            raise ToolError(f"file not found: {p}")

    columns: list = []
    seen_cols = set()
    image_cols: list = []
    n_rows = n_images = n_corrupt = 0

    total = 0
    if kind == "parquet":
        import pyarrow.parquet as pq
        for p in paths:
            try:
                total += pq.ParquetFile(p).metadata.num_rows
            except Exception as exc:  # noqa: BLE001
                raise ToolError(f"{p.name}: not a readable parquet file ({_err_text(exc)})") from exc
        if max_rows:
            total = min(total, max_rows)
    else:
        total = max_rows

    def store_cell(cell, row_idx: int, col: str, base_dir: Path, img_fh):
        nonlocal n_images, n_corrupt
        if not isinstance(cell, dict):
            return None
        data, path = cell.get("bytes"), cell.get("path")
        name = posixpath.basename(str(path)) if path else f"{col}_{row_idx}"
        try:
            if data is None and path:
                src = Path(path) if os.path.isabs(path) else base_dir / path
                src = src.resolve()
                if base_dir not in src.parents:
                    raise ValueError("image path points outside the dataset folder")
                data = _read_file(src)
            if data is None:
                return None
            rec = store.store(bytes(data), name)
        except Exception as exc:  # noqa: BLE001
            rec = {"name": name, "corrupt": True, "error": _err_text(exc)}
        if rec.get("corrupt"):
            n_corrupt += 1
            return {"_image": None, "error": rec.get("error")}
        n_images += 1
        rec["row"], rec["column"] = row_idx, col
        img_fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
        return {"_image": rec["file"]}

    def rows_of(p: Path):
        """Yield (row dict, image column map) per row."""
        if kind == "parquet":
            import pyarrow.parquet as pq
            pf = pq.ParquetFile(p)
            icols = _image_columns(pf.schema_arrow)
            for name in pf.schema_arrow.names:
                yield ("col", name, name in icols)
            for batch in pf.iter_batches(batch_size=512):
                for row in batch.to_pylist():
                    yield ("row", row, icols)
        elif kind == "jsonl":
            with open(p, encoding="utf-8-sig") as fh:
                for ln, line in enumerate(fh, 1):
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        obj = json.loads(line)
                    except ValueError as exc:
                        raise ToolError(f"{p.name} line {ln}: bad JSON ({_err_text(exc)})") from exc
                    yield ("row", obj if isinstance(obj, dict) else {"value": obj}, {})
        elif kind == "json":
            with open(p, encoding="utf-8-sig") as fh:
                try:
                    obj = json.load(fh)
                except ValueError as exc:
                    raise ToolError(f"{p.name}: bad JSON ({_err_text(exc)})") from exc
            if isinstance(obj, dict):
                lists = [v for v in obj.values() if isinstance(v, list)]
                if "data" in obj and isinstance(obj["data"], list):
                    obj = obj["data"]
                elif "rows" in obj and isinstance(obj["rows"], list):
                    obj = obj["rows"]
                elif lists and all(isinstance(v, list) and len(v) == len(lists[0]) for v in obj.values()):
                    keys = list(obj.keys())
                    obj = [dict(zip(keys, vals)) for vals in zip(*obj.values())]
                else:
                    obj = [obj]
            if not isinstance(obj, list):
                raise ToolError(f"{p.name}: expected a list of rows")
            for r in obj:
                yield ("row", r if isinstance(r, dict) else {"value": r}, {})
        else:
            csv.field_size_limit(min(sys.maxsize, 2 ** 31 - 1))
            with open(p, encoding="utf-8-sig", newline="") as fh:
                sample = fh.read(65536)
                fh.seek(0)
                try:
                    dialect = csv.Sniffer().sniff(sample, delimiters=",;\t|")
                except csv.Error:
                    dialect = csv.excel
                for r in csv.DictReader(fh, dialect=dialect):
                    yield ("row", {str(k): v for k, v in r.items() if k is not None}, {})

    tmp_rows = _inside(out_rows.with_name(out_rows.name + ".part"), out_rows.parent)
    tmp_imgs = _inside(out_images.with_name(out_images.name + ".part"), out_images.parent)
    done = False
    with open(tmp_rows, "w", encoding="utf-8") as rows_fh, open(tmp_imgs, "w", encoding="utf-8") as img_fh:
        for p in paths:
            base_dir = p.parent.resolve()
            for item in rows_of(p):
                if item[0] == "col":
                    _, name, is_img = item
                    if name not in seen_cols:
                        seen_cols.add(name)
                        columns.append(name)
                    if is_img and name not in image_cols:
                        image_cols.append(name)
                    continue
                _, row, icols = item
                out = {}
                for k, v in row.items():
                    k = str(k)
                    if k not in seen_cols:
                        seen_cols.add(k)
                        columns.append(k)
                    mode = icols.get(k)
                    if mode == "single":
                        out[k] = store_cell(v, n_rows, k, base_dir, img_fh)
                    elif mode == "list":
                        out[k] = None if v is None else [store_cell(c, n_rows, k, base_dir, img_fh) for c in v]
                    else:
                        out[k] = jsonable(v)
                rows_fh.write(json.dumps(out, ensure_ascii=False) + "\n")
                n_rows += 1
                if n_rows % 1000 == 0:
                    progress(n_rows, total, f"{n_rows} rows", force=True)
                if max_rows and n_rows >= max_rows:
                    done = True
                    break
            if done:
                break
    os.replace(tmp_rows, out_rows)
    os.replace(tmp_imgs, out_images)
    progress(n_rows, total or n_rows, "done", force=True)
    return {"rows": n_rows, "columns": columns, "image_columns": image_cols, "images": n_images,
            "corrupt": n_corrupt}


# ---- render -------------------------------------------------------------------------------------------------------

class StemNamer:
    """Sanitised unique stems (ascii letters, digits, _ and -; max 60 chars; case-insensitively unique)."""

    def __init__(self):
        self.used = set()

    def __call__(self, name: str) -> str:
        base = posixpath.splitext(posixpath.basename(str(name or "").replace("\\", "/")))[0]
        base = re.sub(r"[^A-Za-z0-9_-]+", "_", base).strip("_-")[:60] or "image"
        stem, n = base, 1
        while stem.lower() in self.used:
            n += 1
            suffix = f"_{n}"
            stem = base[: 60 - len(suffix)] + suffix
        self.used.add(stem.lower())
        return stem


def _read_items(path: Path) -> list:
    items = []
    with open(path, encoding="utf-8") as fh:
        for ln, line in enumerate(fh, 1):
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except ValueError as exc:
                raise ToolError(f"items line {ln}: bad JSON ({_err_text(exc)})") from exc
            if isinstance(obj, dict):
                items.append(obj)
    return items


def _area_size(w: int, h: int, resolution: int) -> tuple:
    s = resolution / math.sqrt(max(1, w * h))
    return max(64, int(round(w * s / 64)) * 64), max(64, int(round(h * s / 64)) * 64)


def _transform(im: Image.Image, crop, bucket, resolution: int, ref_size=None) -> Image.Image:
    """Crop (in EXIF-transposed coordinates) then resize to the bucket (cover + centre crop) or to ~resolution²."""
    if ref_size and im.size != tuple(ref_size):
        im = im.resize(tuple(ref_size), Image.LANCZOS)
    if isinstance(crop, dict):
        x, y = int(round(crop.get("x", 0))), int(round(crop.get("y", 0)))
        w, h = int(round(crop.get("w", im.width))), int(round(crop.get("h", im.height)))
        x0, y0 = max(0, min(x, im.width - 1)), max(0, min(y, im.height - 1))
        x1, y1 = max(x0 + 1, min(x + w, im.width)), max(y0 + 1, min(y + h, im.height))
        im = im.crop((x0, y0, x1, y1))
    if isinstance(bucket, dict) and bucket.get("w") and bucket.get("h"):
        size = (int(bucket["w"]), int(bucket["h"]))
    else:
        size = _area_size(im.width, im.height, resolution)
    if im.size != size:
        im = ImageOps.fit(im, size, Image.LANCZOS)
    return im


def _png_bytes(im: Image.Image) -> bytes:
    buf = io.BytesIO()
    im.save(buf, "PNG")
    return buf.getvalue()


def _load_stored(images_dir: Path, fname: str) -> Path:
    p = _inside(images_dir / _plain_name(fname), images_dir)  # reading: same confinement to images_dir
    if not p.is_file():
        raise ValueError(f"stored image {fname} is missing")
    return p


def _open_transposed(p: Path) -> Image.Image:
    im = Image.open(p)
    im.load()
    return ImageOps.exif_transpose(im)


def _toml_str(s: str) -> str:
    return json.dumps(s, ensure_ascii=False)


def _vlm_messages(extra: dict, img: str, instruction: str, caption: str) -> list:
    msgs = extra.get("messages")
    if isinstance(msgs, list) and msgs:
        msgs = json.loads(json.dumps(msgs))
        found = False
        for m in msgs:
            if not isinstance(m, dict):
                continue
            c = m.get("content")
            if isinstance(c, list):
                for part in c:
                    if isinstance(part, dict) and part.get("type") == "image":
                        part["image"] = img
                        found = True
            elif isinstance(c, str) and "<image>" in c:
                text = c.replace("<image>", "").strip()
                m["content"] = [{"type": "image", "image": img}] + ([{"type": "text", "text": text}] if text else [])
                found = True
        if not found:
            for m in msgs:
                if isinstance(m, dict) and m.get("role") == "user":
                    c = m.get("content")
                    parts = c if isinstance(c, list) else [{"type": "text", "text": str(c or "")}]
                    m["content"] = [{"type": "image", "image": img}] + parts
                    break
        return msgs
    question = extra.get("question") if isinstance(extra.get("question"), str) else instruction
    answer = extra.get("answer") if isinstance(extra.get("answer"), str) else caption
    return [{"role": "user", "content": [{"type": "image", "image": img}, {"type": "text", "text": question}]},
            {"role": "assistant", "content": [{"type": "text", "text": answer}]}]


HF_IMAGE_FEATURES = ('{"info": {"features": {"image": {"_type": "Image"}, "text": {"dtype": "string", "_type": "Value"}, '
                     '"tags": {"feature": {"dtype": "string", "_type": "Value"}, "_type": "Sequence"}}}}')


def _hf_card(name: str, splits: list, extra: str = "") -> str:
    lines = ["---", "configs:", "- config_name: default", "  data_files:"]
    for s in splits:
        lines += [f"  - split: {s}", f"    path: data/{s}.parquet"]
    lines += ["---", "", f"# {name}", "", "Exported from the Moon-Pie Dataset Library.", ""]
    if extra:
        lines += [extra, ""]
    lines += ["Load it with `datasets.load_dataset(\"parquet\", data_dir=\"data\")` or push the folder to the Hub.", ""]
    return "\n".join(lines)


SPLITS = ("train", "val", "test")


def cmd_render(spec: dict, progress: Progress) -> dict:
    items_path = _abs(_req(spec, "items"), "items")
    images_dir = _abs(_req(spec, "images_dir"), "images_dir").resolve()
    out_zip = _out_file(spec, "out_zip")
    layout = _req(spec, "layout")
    if layout not in ("diffusion", "vlm", "images_zip", "hf"):
        raise ToolError(f"unknown layout '{layout}'")
    resolution = int(spec.get("resolution") or 1024)
    if not 64 <= resolution <= 8192:
        raise ToolError("resolution must be between 64 and 8192")
    instruction = str(spec.get("instruction") or "Describe this image.")
    name = str(spec.get("name") or "dataset")
    items = _read_items(items_path)
    namer = StemNamer()
    skipped: list = []
    n_done = 0
    part = _inside(out_zip.with_name(out_zip.name + ".part"), out_zip.parent)
    tmp_parquets: list = []
    try:
        with zipfile.ZipFile(part, "w", zipfile.ZIP_DEFLATED) as zf:
            def put_text(arc: str, text: str) -> None:
                zf.writestr(arc, text.encode("utf-8"), compress_type=zipfile.ZIP_DEFLATED)

            def put_bin(arc: str, data: bytes) -> None:
                zf.writestr(arc, data, compress_type=zipfile.ZIP_STORED)

            meta_lines: list = []
            split_rows: dict = {s: [] for s in SPLITS}
            hf_writers: dict = {}

            def hf_write(split: str, row: dict) -> None:
                import pyarrow as pa
                import pyarrow.parquet as pq
                if split not in hf_writers:
                    schema = pa.schema([("image", pa.struct([("bytes", pa.binary()), ("path", pa.string())])),
                                        ("text", pa.string()), ("tags", pa.list_(pa.string()))],
                                       metadata={b"huggingface": HF_IMAGE_FEATURES.encode()})
                    tmp = _inside(out_zip.with_name(f".{out_zip.name}.{split}.parquet.tmp"), out_zip.parent)
                    tmp_parquets.append(tmp)
                    hf_writers[split] = [pq.ParquetWriter(tmp, schema), schema, [], tmp]
                w = hf_writers[split]
                w[2].append(row)
                if len(w[2]) >= 64:
                    w[0].write_table(pa.Table.from_pylist(w[2], schema=w[1]))
                    w[2] = []

            for i, it in enumerate(items):
                label = str(it.get("name") or it.get("file") or f"item {i}")
                try:
                    src = _load_stored(images_dir, it.get("file"))
                    stem = namer(it.get("name") or it.get("file"))
                    caption = str(it.get("caption") or "")
                    split = it.get("split") if it.get("split") in SPLITS else "train"
                    ext = src.suffix.lower().lstrip(".") or "png"
                    if layout == "diffusion":
                        base = _open_transposed(src)
                        ref = base.size
                        img = _transform(_to_rgb(base), it.get("crop"), it.get("bucket"), resolution)
                        put_bin(f"images/{stem}.png", _png_bytes(img))
                        put_text(f"images/{stem}.txt", caption)
                        meta_lines.append(json.dumps({"file_name": f"images/{stem}.png", "text": caption},
                                                     ensure_ascii=False))
                        if it.get("mask"):
                            m = _open_transposed(_load_stored(images_dir, it["mask"]))
                            m = m.convert("L") if m.mode != "L" else m
                            m = _transform(m, it.get("crop"), it.get("bucket"), resolution, ref_size=ref)
                            if m.size != img.size:
                                m = m.resize(img.size, Image.LANCZOS)
                            put_bin(f"masks/{stem}.png", _png_bytes(m))
                        if it.get("control"):
                            c = _to_rgb(_open_transposed(_load_stored(images_dir, it["control"])))
                            c = _transform(c, it.get("crop"), it.get("bucket"), resolution, ref_size=ref)
                            if c.size != img.size:
                                c = c.resize(img.size, Image.LANCZOS)
                            put_bin(f"control/{stem}.png", _png_bytes(c))
                    elif layout == "vlm":
                        arc = f"images/{stem}.{ext}"
                        put_bin(arc, src.read_bytes())
                        extra = it.get("extra") if isinstance(it.get("extra"), dict) else {}
                        split_rows[split].append(json.dumps(
                            {"messages": _vlm_messages(extra, arc, instruction, caption), "images": [arc]},
                            ensure_ascii=False))
                    elif layout == "images_zip":
                        put_bin(f"{stem}.{ext}", src.read_bytes())
                        put_text(f"{stem}.txt", caption)
                    else:
                        tags = [str(t) for t in it.get("tags") or [] if t is not None]
                        hf_write(split, {"image": {"bytes": src.read_bytes(), "path": f"{stem}.{ext}"},
                                         "text": caption, "tags": tags})
                    n_done += 1
                except ToolError:
                    raise
                except Exception as exc:  # noqa: BLE001
                    if len(skipped) < MAX_SKIPPED:
                        skipped.append({"name": label, "error": _err_text(exc)})
                progress(i + 1, len(items), label)

            if layout == "diffusion":
                put_text("metadata.jsonl", "".join(line + "\n" for line in meta_lines))
                put_text("dataset.toml", "\n".join([
                    "# kohya-ss/sd-scripts dataset config (--dataset_config dataset.toml).",
                    "# image_dir is relative to the working directory: run from the unzipped folder or make it absolute.",
                    "[general]", "enable_bucket = true", 'caption_extension = ".txt"', "shuffle_caption = false",
                    "keep_tokens = 0", "", "[[datasets]]", f"resolution = {resolution}", "batch_size = 1",
                    "enable_bucket = true", "bucket_no_upscale = true", "", "  [[datasets.subsets]]",
                    '  image_dir = "images"', '  caption_extension = ".txt"', "  num_repeats = 1", ""]))
                put_text("README.md", "\n".join([
                    f"# {name}", "", "Diffusion training set exported from the Moon-Pie Dataset Library.", "",
                    "- `images/<name>.png` + `images/<name>.txt`: image and caption (kohya / sd-scripts style).",
                    "- `metadata.jsonl`: the same pairs for the diffusers `imagefolder` loader.",
                    "- `dataset.toml`: sd-scripts dataset config (`--dataset_config dataset.toml`).",
                    "- `masks/`, `control/` (when present): masks (grey) and control images with the same crop and size.",
                    f"Images are cropped and resized to their buckets (about {resolution}x{resolution} pixels of area "
                    "when no bucket was set). Every split is included.", ""]))
            elif layout == "vlm":
                present = []
                for s in SPLITS:
                    if split_rows[s]:
                        present.append(s)
                        put_text(f"{s}.jsonl", "".join(line + "\n" for line in split_rows[s]))
                put_text("README.md", "\n".join([
                    f"# {name}", "", "Vision-language fine-tuning set (Unsloth / TRL vision format) exported from the "
                    "Moon-Pie Dataset Library.", "",
                    f"- {', '.join(f'`{s}.jsonl`' for s in present) or 'no rows'}: one conversation per line "
                    "(`messages` with an image part, plus `images`).",
                    "- `images/`: the original image files referenced by relative path.", ""]))
            elif layout == "images_zip":
                pass
            else:
                import pyarrow as pa
                present = []
                for s in SPLITS:
                    if s not in hf_writers:
                        continue
                    writer, schema, rows, tmp = hf_writers[s]
                    if rows:
                        writer.write_table(pa.Table.from_pylist(rows, schema=schema))
                    writer.close()
                    zf.write(tmp, f"data/{s}.parquet", compress_type=zipfile.ZIP_STORED)
                    present.append(s)
                put_text("README.md", _hf_card(name, present, "Columns: `image` (Image), `text` (caption), "
                                                              "`tags` (list of strings)."))
        os.replace(part, out_zip)
    finally:
        for t in tmp_parquets:
            try:
                t.unlink()
            except OSError:
                pass
        if part.exists():
            part.unlink()
    progress(len(items), len(items), "done", force=True)
    result = {"file": str(out_zip), "bytes": out_zip.stat().st_size, "items": n_done}
    if skipped:
        result["skipped"] = skipped
    return result


# ---- table --------------------------------------------------------------------------------------------------------

def _read_jsonl_rows(path: Path) -> list:
    rows = []
    with open(path, encoding="utf-8-sig") as fh:
        for ln, line in enumerate(fh, 1):
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except ValueError as exc:
                raise ToolError(f"{path.name} line {ln}: bad JSON ({_err_text(exc)})") from exc
            rows.append(obj if isinstance(obj, dict) else {"value": obj})
    return rows


def rows_to_table(rows: list):
    """Arrow table from dict rows (union of keys); columns that do not infer get JSON-encoded as strings."""
    import pyarrow as pa
    keys: list = []
    seen = set()
    for r in rows:
        for k in r:
            if k not in seen:
                seen.add(k)
                keys.append(k)
    arrays = {}
    for k in keys:
        vals = [r.get(k) for r in rows]
        try:
            arrays[k] = pa.array(vals)
        except (pa.ArrowInvalid, pa.ArrowTypeError, TypeError, ValueError, OverflowError):
            arrays[k] = pa.array([None if v is None else v if isinstance(v, str)
                                  else json.dumps(v, ensure_ascii=False) for v in vals], type=pa.string())
    return pa.table(arrays) if arrays else pa.table({})


def cmd_table(spec: dict, progress: Progress) -> dict:
    import pyarrow.parquet as pq
    layout = _req(spec, "layout")
    if layout not in ("parquet", "hf"):
        raise ToolError(f"unknown layout '{layout}'")
    out = _out_file(spec, "out")
    name = str(spec.get("name") or "dataset")
    part = _inside(out.with_name(out.name + ".part"), out.parent)
    tmps: list = []
    try:
        if layout == "parquet":
            rows = _read_jsonl_rows(_abs(_req(spec, "rows"), "rows"))
            progress(0, len(rows), "building table", force=True)
            pq.write_table(rows_to_table(rows), part)
            n = len(rows)
        else:
            splits = spec.get("splits")
            if splits:
                if not isinstance(splits, dict):
                    raise ToolError("'splits' must be an object {split: path}")
                sources = {}
                for s, p in splits.items():
                    if not re.fullmatch(r"[A-Za-z0-9_-]{1,40}", str(s)):
                        raise ToolError(f"bad split name {s!r}")
                    sources[str(s)] = _abs(p, f"splits.{s}")
            else:
                sources = {"train": _abs(_req(spec, "rows"), "rows")}
            n = 0
            with zipfile.ZipFile(part, "w", zipfile.ZIP_DEFLATED) as zf:
                for i, (s, src) in enumerate(sources.items()):
                    rows = _read_jsonl_rows(src)
                    tmp = _inside(out.with_name(f".{out.name}.{s}.parquet.tmp"), out.parent)
                    tmps.append(tmp)
                    pq.write_table(rows_to_table(rows), tmp)
                    zf.write(tmp, f"data/{s}.parquet", compress_type=zipfile.ZIP_STORED)
                    n += len(rows)
                    progress(i + 1, len(sources), s, force=True)
                zf.writestr("README.md", _hf_card(name, list(sources)))
        os.replace(part, out)
    finally:
        for t in tmps:
            try:
                t.unlink()
            except OSError:
                pass
        if part.exists():
            part.unlink()
    return {"file": str(out), "bytes": out.stat().st_size, "rows": n}


# ---- probe --------------------------------------------------------------------------------------------------------

def cmd_probe(spec: dict, progress: Progress) -> dict:
    targets = []
    if spec.get("files") is not None:
        for f in _req(spec, "files", list):
            if not isinstance(f, dict):
                raise ToolError("each entry of 'files' must be an object {path, name}")
            p = _abs(f.get("path"), "files[].path")
            targets.append((p, str(f.get("name") or p.name)))
    elif spec.get("dir") is not None:
        d = _abs(_req(spec, "dir"), "dir").resolve()
        for n in _req(spec, "names", list):
            targets.append((_inside(d / _plain_name(n), d), n))
    else:
        raise ToolError("spec needs 'files' or 'dir' + 'names'")
    out = []
    for i, (p, name) in enumerate(targets):
        try:
            data = _read_file(p)
        except Exception as exc:  # noqa: BLE001
            out.append({"name": name, "corrupt": True, "error": _err_text(exc)})
        else:
            out.append(probe_bytes(data, name))
        progress(i + 1, len(targets), name)
    progress(len(targets), len(targets), "done", force=True)
    return {"images": out}


# ---- medium -------------------------------------------------------------------------------------------------------

def cmd_medium(spec: dict, progress: Progress) -> dict:
    """(Re)create missing ``<sha>.m.jpg`` medium copies for stored images."""
    images_dir = _abs(_req(spec, "dir"), "dir").resolve()
    thumbs_dir = _out_dir(spec, "thumbs_dir")
    files = _req(spec, "files", list)
    made = 0
    errors: list = []
    for i, f in enumerate(files):
        fname = _plain_name(f)
        sha = fname.split(".", 1)[0]
        try:
            if not (thumbs_dir / f"{sha}.m.jpg").exists():
                src = _load_stored(images_dir, fname)
                shown = ImageOps.exif_transpose(open_image(_read_file(src)))
                if write_medium(shown, sha, thumbs_dir):
                    made += 1
        except ToolError:
            raise
        except Exception as exc:  # noqa: BLE001
            if len(errors) < MAX_SKIPPED:
                errors.append({"name": fname, "error": _err_text(exc)})
        progress(i + 1, len(files), fname)
    progress(len(files), len(files), "done", force=True)
    result = {"made": made}
    if errors:
        result["errors"] = errors
    return result


# ---- main ---------------------------------------------------------------------------------------------------------

COMMANDS = {"ingest": cmd_ingest, "convert": cmd_convert, "render": cmd_render, "table": cmd_table,
            "probe": cmd_probe, "medium": cmd_medium}


def main(argv: list) -> int:
    if len(argv) != 2 or argv[1] not in COMMANDS:
        emit({"error": f"usage: dataset_tools.py <{'|'.join(COMMANDS)}> (spec as JSON on stdin)"})
        return 1
    try:
        raw = sys.stdin.read()
        try:
            spec = json.loads(raw)
        except ValueError as exc:
            raise ToolError(f"spec is not valid JSON: {_err_text(exc)}") from exc
        if not isinstance(spec, dict):
            raise ToolError("spec must be a JSON object")
        result = COMMANDS[argv[1]](spec, Progress())
    except ToolError as exc:
        emit({"error": str(exc)})
        return 1
    except MemoryError:
        emit({"error": "out of memory"})
        return 1
    except Exception as exc:  # noqa: BLE001
        import traceback
        traceback.print_exc(file=sys.stderr)
        emit({"error": f"{argv[1]} failed: {exc.__class__.__name__}: {_err_text(exc)}"})
        return 1
    emit({"result": result})
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
