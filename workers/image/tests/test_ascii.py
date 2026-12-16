"""Photorealistic ASCII art (op `ascii`, ascii_art.py): CPU only, no model.

Run: workers/.venv/bin/python -m pytest workers/image/tests
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
import pytest
from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "common"))

import ascii_art as A  # noqa: E402
import worker as W  # noqa: E402
from moonpie_worker import SpecError  # noqa: E402
from moonpie_worker.schema import validate  # noqa: E402

SCHEMA = json.loads((HERE / "manifest.json").read_text())["ops"]["ascii"]["job_schema"]


class Ctx:
    def __init__(self, root: Path, source: Path):
        self.root, self.source, self.outputs = root, source, []

    def path(self, name):
        return self.root / name

    def add_output(self, name, kind=None, **meta):
        self.outputs.append({"name": name, "kind": kind, **meta})

    def resolve_input(self, path, _label):
        return self.source


def face(size=(256, 320)):
    """A light oval on black with two dark eyes: enough shape to tell good matching from plain brightness."""
    image = Image.new("RGB", size, (0, 0, 0))
    draw = ImageDraw.Draw(image)
    w, h = size
    draw.ellipse((w * 0.2, h * 0.15, w * 0.8, h * 0.9), fill=(220, 200, 180))
    for x in (0.38, 0.62):
        draw.ellipse((w * x - 12, h * 0.42 - 8, w * x + 12, h * 0.42 + 8), fill=(20, 20, 30))
    return image


def test_atlas_has_every_printable_character():
    chars, cov, vec = A.load_glyphs()
    assert chars == "".join(chr(c) for c in range(32, 127))
    assert cov.shape == (95, 14, 8) and vec.shape == (95, 6)
    assert cov[0].max() == 0          # the space is empty
    assert np.allclose(vec.max(axis=0), 1.0)


def test_render_size_text_and_background():
    picture, text, cols, rows = A.render(face(), columns=80)
    assert (cols, rows) == (80, round(80 * 320 / 256 * 8 / 14))
    assert picture.size == (cols * 8, rows * 14)
    lines = text.splitlines()
    assert len(lines) == rows and all(len(line) == cols for line in lines)
    # Black stays background (spaces), the bright oval is drawn with characters.
    assert lines[0].strip() == ""
    assert lines[rows // 2][cols // 2] != " "
    bg = np.array(A.PALETTES["cyan"][0])
    assert np.abs(np.asarray(picture)[0, 0] - bg).max() <= 1


def test_columns_are_clamped_and_palettes_differ():
    _, _, cols, _ = A.render(face(), columns=5)
    assert cols == A.MIN_COLUMNS
    cyan = np.asarray(A.render(face(), 60, "cyan")[0])
    paper = np.asarray(A.render(face(), 60, "paper")[0])
    assert cyan.mean() < 80 < paper.mean()
    with pytest.raises(ValueError):
        A.render(face(), 60, "pink")


def test_shape_matching_draws_edges_with_slanted_characters():
    # A bright diagonal half-plane: the boundary cells should get slashes or similar, not only block characters.
    image = Image.new("L", (320, 320), 0)
    ImageDraw.Draw(image).polygon([(0, 320), (320, 0), (320, 320)], fill=255)
    _, text, _, _ = A.render(image, columns=40)
    assert any(c in text for c in "/_.,'`")


def test_op_writes_png_and_text(tmp_path):
    source = tmp_path / "in.png"
    face().save(source)
    ctx = Ctx(tmp_path, source)
    spec = validate({"source": {"path": str(source)}, "columns": 64}, SCHEMA)
    assert spec["palette"] == "cyan" and spec["contrast"] == 1.6
    w = W.ImageWorker()
    assert w.check("ascii", spec) is spec
    result = w.op_ascii(spec, ctx)
    assert [o["name"] for o in ctx.outputs] == ["image.png", "ascii.txt"]
    assert result["kind"] == "ascii" and result["columns"] == 64
    with Image.open(tmp_path / "image.png") as made:
        assert made.size == (result["width"], result["height"])
    assert (tmp_path / "ascii.txt").read_text().count("\n") == result["rows"]
    with pytest.raises(SpecError):
        w.check("ascii", {**spec, "palette": "pink"})
