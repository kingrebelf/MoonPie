"""Tests of dataset_tools.py (the Dataset Library CPU subprocess): image records (pHash, sharpness, corrupt files),
ingest of folders and zips (captions, mask pairing, zip-slip refusal), convert of an HF-style parquet, render
(diffusion / vlm / hf / images_zip), table (parquet / hf) and probe. ingest / convert / render / table run through the
real stdin/stdout protocol in a subprocess.

Run: <train env>/bin/python -m pytest workers/train/tests/test_dataset_tools.py -q
"""
from __future__ import annotations

import io
import json
import subprocess
import sys
import zipfile
from pathlib import Path

import numpy as np
import pytest
from PIL import Image, ImageFilter

import dataset_tools as T

SCRIPT = Path(__file__).resolve().parents[1] / "dataset_tools.py"


def run_tool(cmd: str, spec: dict, expect_ok: bool = True) -> dict:
    p = subprocess.run([sys.executable, str(SCRIPT), cmd], input=json.dumps(spec), capture_output=True, text=True,
                       timeout=300)
    lines = [json.loads(line) for line in p.stdout.splitlines() if line.strip()]  # every stdout line is JSON
    assert lines, p.stderr
    final = lines[-1]
    for line in lines[:-1]:
        assert set(line) == {"progress", "total", "detail"}
    if expect_ok:
        assert p.returncode == 0, (final, p.stderr)
        return final["result"]
    assert p.returncode == 1 and "error" in final
    return final


# ---- image fixtures -------------------------------------------------------------------------------------------------

def gradient(w=256, h=192) -> Image.Image:
    x = np.linspace(0, 255, w)[None, :].repeat(h, 0)
    y = np.linspace(0, 255, h)[:, None].repeat(w, 1)
    return Image.fromarray(np.stack([x, y, 255 - x], -1).astype(np.uint8), "RGB")


def noisy(w=256, h=256, seed=0) -> Image.Image:
    rng = np.random.default_rng(seed)
    return Image.fromarray(rng.integers(0, 256, (h, w, 3), dtype=np.uint8), "RGB")


def shapes(seed=1) -> Image.Image:
    rng = np.random.default_rng(seed)
    a = np.zeros((256, 256, 3), np.uint8)
    for _ in range(12):
        x, y = rng.integers(0, 200, 2)
        a[y:y + rng.integers(20, 60), x:x + rng.integers(20, 60)] = rng.integers(0, 256, 3)
    return Image.fromarray(a, "RGB")


def save(im: Image.Image, path: Path, fmt=None) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    im.save(path, fmt)
    return path


def png_bytes(im: Image.Image) -> bytes:
    b = io.BytesIO()
    im.save(b, "PNG")
    return b.getvalue()


# ---- image metrics --------------------------------------------------------------------------------------------------

def test_phash_near_duplicate_and_different():
    a = shapes(1)
    near = a.resize((180, 180), Image.LANCZOS).resize((256, 256), Image.LANCZOS)
    other = gradient(256, 256)
    ha, hn, ho = T.phash(a), T.phash(near), T.phash(other)
    assert len(ha) == 16 and int(ha, 16) >= 0
    assert T.hamming(ha, hn) <= 4
    assert T.hamming(ha, ho) > 10


def test_sharpness_sharp_vs_blurred():
    sharp = noisy()
    blurred = sharp.filter(ImageFilter.GaussianBlur(4))
    assert T.sharpness(sharp) > 10 * T.sharpness(blurred)


def test_store_record_formats_and_corrupt(tmp_path):
    store = T.ImageStore((tmp_path / "img").resolve(), (tmp_path / "th").resolve())
    (tmp_path / "img").mkdir()
    (tmp_path / "th").mkdir()
    jb = io.BytesIO()
    gradient(640, 480).save(jb, "JPEG", quality=90)
    rec = store.store(jb.getvalue(), "a.jpg")
    assert rec["corrupt"] is False and rec["file"].endswith(".jpg") and (rec["width"], rec["height"]) == (640, 480)
    assert (tmp_path / "img" / rec["file"]).read_bytes() == jb.getvalue()  # jpg bytes kept as-is
    th = Image.open(tmp_path / "th" / f"{rec['sha256']}.webp")
    assert max(th.size) == 320
    med = Image.open(tmp_path / "th" / f"{rec['sha256']}.m.jpg")
    assert med.format == "JPEG" and med.mode == "RGB" and med.size == (640, 480)  # no upscaling
    big = store.store(png_bytes(gradient(2000, 1000)), "big.png")
    assert Image.open(tmp_path / "th" / f"{big['sha256']}.m.jpg").size == (1024, 512)
    gb = io.BytesIO()
    gradient(50, 40).convert("P").save(gb, "GIF")
    g = store.store(gb.getvalue(), "b.gif")
    assert g["file"].endswith(".png") and Image.open(tmp_path / "img" / g["file"]).format == "PNG"
    bad = store.store(jb.getvalue()[:1500], "trunc.jpg")
    assert bad["corrupt"] is True and bad["error"] and "file" not in bad


def test_exif_orientation_reports_transposed_size(tmp_path):
    im = gradient(300, 100)
    exif = Image.Exif()
    exif[0x0112] = 6  # rotate 90
    b = io.BytesIO()
    im.save(b, "JPEG", exif=exif.tobytes())
    (tmp_path / "i").mkdir()
    (tmp_path / "t").mkdir()
    rec = T.ImageStore((tmp_path / "i").resolve(), (tmp_path / "t").resolve()).store(b.getvalue(), "r.jpg")
    assert (rec["width"], rec["height"]) == (100, 300)
    assert (tmp_path / "i" / rec["file"]).read_bytes() == b.getvalue()


# ---- ingest ---------------------------------------------------------------------------------------------------------

def test_ingest_folder_with_captions(tmp_path):
    src = tmp_path / "src"
    a = save(gradient(), src / "set" / "a.png")
    (src / "set" / "a.txt").write_text("a gradient\n")
    b = save(noisy(seed=3), src / "set" / "b.jpg")
    (src / "set" / "b.json").write_text(json.dumps({"caption": "noise", "tags": ["x", "y"]}))
    j = io.BytesIO()
    noisy(seed=4).save(j, "JPEG")
    bad = src / "set" / "c.jpg"
    bad.write_bytes(j.getvalue()[:800])
    files = [{"path": str(p), "name": f"set/{p.name}"}
             for p in (a, src / "set" / "a.txt", b, src / "set" / "b.json", bad)]
    out = tmp_path / "lib" / "items.jsonl"
    res = run_tool("ingest", {"files": files, "images_dir": str(tmp_path / "lib" / "images"),
                              "thumbs_dir": str(tmp_path / "lib" / "thumbs"), "out": str(out)})
    assert (res["images"], res["corrupt"], res["captions"]) == (2, 1, 2)
    recs = [json.loads(line) for line in out.read_text().splitlines()]
    assert [r["name"] for r in recs] == ["set/a.png", "set/b.jpg", "set/c.jpg"]
    assert recs[0]["caption"] == "a gradient" and recs[0]["file"].endswith(".png")
    assert recs[1]["caption"] == "noise" and recs[1]["tags"] == ["x", "y"]
    assert recs[2]["corrupt"] is True and "file" not in recs[2]
    for r in recs[:2]:
        assert (tmp_path / "lib" / "images" / r["file"]).is_file()
        assert (tmp_path / "lib" / "thumbs" / f"{r['sha256']}.webp").is_file()
        assert (tmp_path / "lib" / "thumbs" / f"{r['sha256']}.m.jpg").is_file()
        assert len(r["phash"]) == 16 and r["sharpness"] >= 0


def test_ingest_zip_captions_masks_and_slip(tmp_path):
    zpath = tmp_path / "up.zip"
    with zipfile.ZipFile(zpath, "w") as zf:
        zf.writestr("photos/cat.png", png_bytes(shapes(2)))
        zf.writestr("photos/cat.txt", "a cat")
        zf.writestr("photos/cat_mask.png", png_bytes(Image.new("L", (256, 256), 255)))
        zf.writestr("photos/dog.png", png_bytes(shapes(5)))
        zf.writestr("photos/masks/dog.png", png_bytes(Image.new("L", (256, 256), 128)))
        zf.writestr("photos/control/dog.png", png_bytes(gradient(256, 256)))
        zf.writestr("photos/lonely_mask.png", png_bytes(gradient(64, 64)))
        zf.writestr("../evil.png", png_bytes(gradient(32, 32)))
        zf.writestr("/abs.png", png_bytes(gradient(32, 32)))
        info = zipfile.ZipInfo("link.png")
        info.external_attr = (0o120777) << 16
        zf.writestr(info, "/etc/passwd")
        zf.writestr("readme.md", "hello")
    out = tmp_path / "lib" / "items.jsonl"
    res = run_tool("ingest", {"files": [{"path": str(zpath), "name": "up.zip"}],
                              "images_dir": str(tmp_path / "lib" / "images"),
                              "thumbs_dir": str(tmp_path / "lib" / "thumbs"), "out": str(out)})
    recs = {r["name"]: r for r in map(json.loads, out.read_text().splitlines())}
    assert set(recs) == {"photos/cat.png", "photos/dog.png", "photos/lonely_mask.png"}
    assert recs["photos/cat.png"]["caption"] == "a cat"
    assert recs["photos/cat.png"]["mask"]["width"] == 256
    assert recs["photos/dog.png"]["mask"]["file"].endswith(".png")
    assert recs["photos/dog.png"]["control"]["sha256"]
    for role, base in (("mask", "photos/cat.png"), ("control", "photos/dog.png")):
        assert (tmp_path / "lib" / "thumbs" / f"{recs[base][role]['sha256']}.m.jpg").is_file()
    assert res["images"] == 3 and res["captions"] == 1
    errs = {s["name"]: s["error"] for s in res["skipped"]}
    assert any("evil" in k and ".." in v for k, v in errs.items())
    assert any("abs.png" in k and "absolute" in v for k, v in errs.items())
    assert any("link.png" in k and "symlink" in v for k, v in errs.items())
    assert any("readme.md" in k for k in errs)
    assert not (tmp_path / "evil.png").exists() and not (tmp_path / "lib" / "evil.png").exists()


def test_zip_member_ratio_refused(tmp_path):
    zpath = tmp_path / "bomb.zip"
    with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("big.bmp", b"\0" * (5 * 1024 * 1024))
    with zipfile.ZipFile(zpath) as zf:
        ok, bad = T.safe_zip_members(zf)
        assert not ok and "ratio" in bad[0][1]
        info = zf.infolist()[0]
        info.file_size = 10  # lie about the size: the streaming reader still counts real bytes
        with pytest.raises(Exception):
            T.read_zip_member(zf, info)


def test_bad_spec_is_an_error_line(tmp_path):
    err = run_tool("ingest", {"files": [], "images_dir": "relative", "thumbs_dir": str(tmp_path),
                              "out": str(tmp_path / "o.jsonl")}, expect_ok=False)
    assert "absolute" in err["error"]


# ---- convert --------------------------------------------------------------------------------------------------------

def test_convert_parquet_hf_images(tmp_path):
    import pyarrow as pa
    import pyarrow.parquet as pq
    imgs = [png_bytes(shapes(i)) for i in range(5)]
    imgs[3] = b"not an image"
    t = pa.table({
        "image": pa.array([{"bytes": b, "path": f"im{i}.png"} for i, b in enumerate(imgs)],
                          type=pa.struct([("bytes", pa.binary()), ("path", pa.string())])),
        "text": [f"caption {i}" for i in range(5)],
        "blob": [b"\x00\x01"] * 5,
    })
    src = tmp_path / "train.parquet"
    pq.write_table(t, src)
    out = tmp_path / "ds"
    res = run_tool("convert", {"files": [str(src)], "kind": "parquet", "out_rows": str(out / "data.jsonl"),
                               "out_images": str(out / "images.jsonl"), "images_dir": str(out / "images"),
                               "thumbs_dir": str(out / "thumbs"), "max_rows": 4})
    assert res["rows"] == 4 and res["columns"] == ["image", "text", "blob"] and res["image_columns"] == ["image"]
    assert res["images"] == 3 and res["corrupt"] == 1
    rows = [json.loads(line) for line in (out / "data.jsonl").read_text().splitlines()]
    assert len(rows) == 4 and rows[0]["text"] == "caption 0" and rows[0]["blob"] == "<bytes>"
    assert rows[0]["image"]["_image"].endswith(".png") and (out / "images" / rows[0]["image"]["_image"]).is_file()
    assert rows[3]["image"]["_image"] is None
    irecs = [json.loads(line) for line in (out / "images.jsonl").read_text().splitlines()]
    assert all((out / "thumbs" / f"{r['sha256']}.m.jpg").is_file() for r in irecs)
    assert [(r["row"], r["column"]) for r in irecs] == [(0, "image"), (1, "image"), (2, "image")]


def test_convert_jsonl_and_csv(tmp_path):
    j = tmp_path / "a.jsonl"
    j.write_text('{"q": "hi", "a": 1}\n\n{"q": "yo", "extra": [1, 2]}\n')
    c = tmp_path / "b.csv"
    c.write_text("q,a\nx,1\ny,2\n")
    for kind, f, n in (("jsonl", j, 2), ("csv", c, 2)):
        res = run_tool("convert", {"files": [str(f)], "kind": kind, "out_rows": str(tmp_path / kind / "d.jsonl"),
                                   "out_images": str(tmp_path / kind / "i.jsonl"),
                                   "images_dir": str(tmp_path / kind / "img"),
                                   "thumbs_dir": str(tmp_path / kind / "th"), "max_rows": 0})
        assert res["rows"] == n and res["images"] == 0 and "q" in res["columns"]


# ---- render ---------------------------------------------------------------------------------------------------------

@pytest.fixture()
def library(tmp_path):
    images = tmp_path / "images"
    thumbs = tmp_path / "thumbs"
    images.mkdir()
    thumbs.mkdir()
    store = T.ImageStore(images.resolve(), thumbs.resolve())
    a = store.store(png_bytes(gradient(800, 600)), "a.png")
    jb = io.BytesIO()
    noisy(400, 400).save(jb, "JPEG")
    b = store.store(jb.getvalue(), "b.jpg")
    m = store.store(png_bytes(Image.new("L", (800, 600), 200)), "a_mask.png")
    items = [
        {"id": "1", "name": "sub/a pic!.png", "file": a["file"], "width": 800, "height": 600, "caption": "grad",
         "tags": ["g"], "crop": {"x": 100, "y": 50, "w": 400, "h": 400}, "bucket": {"w": 512, "h": 512},
         "mask": m["file"], "control": a["file"], "split": "train", "extra": {}},
        {"id": "2", "name": "b.jpg", "file": b["file"], "width": 400, "height": 400, "caption": "noise", "tags": [],
         "crop": None, "bucket": None, "mask": None, "control": None, "split": "val",
         "extra": {"question": "What is it?", "answer": "static"}},
        {"id": "3", "name": "a pic?.png", "file": a["file"], "width": 800, "height": 600, "caption": "dup name",
         "tags": [], "crop": None, "bucket": None, "mask": None, "control": None, "split": "train",
         "extra": {"messages": [{"role": "user", "content": "<image> what?"},
                                {"role": "assistant", "content": "a gradient"}]}},
    ]
    p = tmp_path / "items.jsonl"
    p.write_text("".join(json.dumps(i) + "\n" for i in items))
    return tmp_path, p


def render(tmp, items, layout):
    out = tmp / "exports" / f"{layout}.zip"
    res = run_tool("render", {"items": str(items), "images_dir": str(tmp / "images"), "out_zip": str(out),
                              "layout": layout, "resolution": 512, "instruction": "Describe this image.",
                              "name": "Test set"})
    assert res["file"] == str(out) and res["bytes"] == out.stat().st_size and res["items"] == 3
    assert not Path(str(out) + ".part").exists()
    return zipfile.ZipFile(out)


def test_render_diffusion(library):
    tmp, items = library
    zf = render(tmp, items, "diffusion")
    names = set(zf.namelist())
    assert {"images/a_pic.png", "images/a_pic.txt", "masks/a_pic.png", "control/a_pic.png", "images/b.png",
            "images/a_pic_2.png", "metadata.jsonl", "dataset.toml", "README.md"} <= names
    assert Image.open(io.BytesIO(zf.read("images/a_pic.png"))).size == (512, 512)
    mask = Image.open(io.BytesIO(zf.read("masks/a_pic.png")))
    assert mask.size == (512, 512) and mask.mode == "L"
    b = Image.open(io.BytesIO(zf.read("images/b.png")))
    assert b.size == (512, 512) and b.mode == "RGB"  # 400x400 -> area ~512^2, multiple of 64
    w, h = Image.open(io.BytesIO(zf.read("images/a_pic_2.png"))).size
    assert w % 64 == 0 and h % 64 == 0 and abs(w * h - 512 * 512) / (512 * 512) < 0.15
    meta = [json.loads(line) for line in zf.read("metadata.jsonl").decode().splitlines()]
    assert meta[0] == {"file_name": "images/a_pic.png", "text": "grad"}
    assert zf.read("images/a_pic.txt").decode() == "grad"
    toml = zf.read("dataset.toml").decode()
    assert "enable_bucket = true" in toml and 'image_dir = "images"' in toml and "resolution = 512" in toml
    assert zf.getinfo("images/a_pic.png").compress_type == zipfile.ZIP_STORED


def test_render_vlm(library):
    tmp, items = library
    zf = render(tmp, items, "vlm")
    train = [json.loads(line) for line in zf.read("train.jsonl").decode().splitlines()]
    val = [json.loads(line) for line in zf.read("val.jsonl").decode().splitlines()]
    assert "test.jsonl" not in zf.namelist()
    assert train[0]["images"] == ["images/a_pic.png"] and "images/a_pic.png" in zf.namelist()
    assert train[0]["messages"][0]["content"][1]["text"] == "Describe this image."
    assert train[0]["messages"][1]["content"][0]["text"] == "grad"
    assert val[0]["images"] == ["images/b.jpg"]
    assert val[0]["messages"][0]["content"][1]["text"] == "What is it?"
    assert val[0]["messages"][1]["content"][0]["text"] == "static"
    custom = train[1]["messages"][0]["content"]
    assert custom[0] == {"type": "image", "image": "images/a_pic_2.png"} and custom[1]["text"] == "what?"
    assert zf.read("images/b.jpg")[:2] == b"\xff\xd8"


def test_render_hf_and_images_zip(library):
    import pyarrow.parquet as pq
    tmp, items = library
    zf = render(tmp, items, "hf")
    assert {"data/train.parquet", "data/val.parquet", "README.md"} <= set(zf.namelist())
    t = pq.read_table(io.BytesIO(zf.read("data/train.parquet")))
    assert t.column_names == ["image", "text", "tags"] and t.num_rows == 2
    assert b"huggingface" in t.schema.metadata
    assert json.loads(t.schema.metadata[b"huggingface"])["info"]["features"]["image"]["_type"] == "Image"
    row = t.to_pylist()[0]
    assert row["text"] == "grad" and row["tags"] == ["g"] and row["image"]["path"] == "a_pic.png"
    assert Image.open(io.BytesIO(row["image"]["bytes"])).size == (800, 600)
    assert "data/train.parquet" in zf.read("README.md").decode()
    zf2 = render(tmp, items, "images_zip")
    assert {"a_pic.png", "a_pic.txt", "b.jpg", "b.txt", "a_pic_2.png"} <= set(zf2.namelist())


# ---- table ----------------------------------------------------------------------------------------------------------

def test_table_parquet_and_hf(tmp_path):
    import pyarrow.parquet as pq
    rows = tmp_path / "rows.jsonl"
    rows.write_text("".join(json.dumps(r) + "\n" for r in [
        {"q": "a", "n": 1, "meta": {"k": 1}, "mixed": 1},
        {"q": "b", "n": 2, "meta": {"k": 2}, "mixed": "two", "late": [1, 2]},
    ]))
    res = run_tool("table", {"rows": str(rows), "out": str(tmp_path / "o" / "x.parquet"), "layout": "parquet",
                             "name": "t"})
    assert res["rows"] == 2 and res["bytes"] > 0
    t = pq.read_table(res["file"])
    assert t.column_names == ["q", "n", "meta", "mixed", "late"]
    assert t.column("mixed").to_pylist() == ["1", "two"]  # mixed types fall back to strings
    assert t.column("meta").to_pylist() == [{"k": 1}, {"k": 2}]
    val = tmp_path / "val.jsonl"
    val.write_text('{"q": "c"}\n')
    res = run_tool("table", {"rows": str(rows), "out": str(tmp_path / "o" / "x.zip"), "layout": "hf",
                             "splits": {"train": str(rows), "val": str(val)}, "name": "t"})
    assert res["rows"] == 3
    zf = zipfile.ZipFile(res["file"])
    assert {"data/train.parquet", "data/val.parquet", "README.md"} == set(zf.namelist())
    card = zf.read("README.md").decode()
    assert card.startswith("---\nconfigs:") and "path: data/val.parquet" in card
    assert pq.read_table(io.BytesIO(zf.read("data/val.parquet"))).num_rows == 1


# ---- probe ----------------------------------------------------------------------------------------------------------

def test_probe(tmp_path):
    a = save(shapes(1), tmp_path / "a.png")
    bad = tmp_path / "b.png"
    bad.write_bytes(b"\x89PNG broken")
    res = run_tool("probe", {"files": [{"path": str(a), "name": "a.png"}, {"path": str(bad), "name": "b.png"}]})
    good, broken = res["images"]
    assert good["corrupt"] is False and good["phash"] == T.phash(shapes(1)) and good["width"] == 256
    assert broken["corrupt"] is True and broken["error"]
    res = T.cmd_probe({"dir": str(tmp_path), "names": ["a.png"]}, lambda *a, **k: None)
    assert res["images"][0]["name"] == "a.png"
    with pytest.raises(T.ToolError):
        T.cmd_probe({"dir": str(tmp_path), "names": ["../a.png"]}, lambda *a, **k: None)


# ---- medium ---------------------------------------------------------------------------------------------------------

def test_medium_recreates_missing(tmp_path):
    images, thumbs = tmp_path / "images", tmp_path / "thumbs"
    images.mkdir()
    thumbs.mkdir()
    store = T.ImageStore(images.resolve(), thumbs.resolve())
    a = store.store(png_bytes(gradient(1500, 1200)), "a.png")
    b = store.store(png_bytes(shapes(3)), "b.png")
    (thumbs / f"{a['sha256']}.m.jpg").unlink()
    res = run_tool("medium", {"dir": str(images), "thumbs_dir": str(thumbs), "files": [a["file"], b["file"]]})
    assert res == {"made": 1}
    med = Image.open(thumbs / f"{a['sha256']}.m.jpg")
    assert med.size == (1024, 819) and med.mode == "RGB"
    res = run_tool("medium", {"dir": str(images), "thumbs_dir": str(thumbs), "files": ["0" * 64 + ".png"]})
    assert res["made"] == 0 and res["errors"][0]["error"]
    err = run_tool("medium", {"dir": str(images), "thumbs_dir": str(thumbs), "files": ["../x.png"]}, expect_ok=False)
    assert "bad stored file name" in err["error"]
