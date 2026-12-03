"""The fake worker's `cutout` op: with --valid-media it writes a PNG with a real alpha channel (transparent background,
opaque subject), which is what the server's "Send to 3D" needs from background removal (apps/server generators/media.ts:
lowest alpha under 250, some alpha above 204, sides from 32 to 4096)."""
from __future__ import annotations

import shutil
import struct
import subprocess
import sys
import zlib
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "dev"))

import fake_worker  # noqa: E402


def read_png(raw: bytes):
    """(width, height, colour type, rows of pixel tuples) of a PNG whose scanlines all use filter 0 (what the fake writes)."""
    assert raw[:8] == b"\x89PNG\r\n\x1a\n"
    at, header, data = 8, None, b""
    while at < len(raw):
        size, tag = struct.unpack(">I4s", raw[at:at + 8])
        body = raw[at + 8:at + 8 + size]
        assert struct.unpack(">I", raw[at + 8 + size:at + 12 + size])[0] == zlib.crc32(tag + body) & 0xFFFFFFFF, tag
        if tag == b"IHDR":
            header = struct.unpack(">IIBBBBB", body)
        elif tag == b"IDAT":
            data += body
        at += 12 + size
    width, height, depth, colour, compression, filtering, interlace = header
    assert (depth, compression, filtering, interlace) == (8, 0, 0, 0)
    n = {2: 3, 6: 4}[colour]
    flat = zlib.decompress(data)
    assert len(flat) == height * (1 + width * n)
    rows = []
    for y in range(height):
        line = flat[y * (1 + width * n):(y + 1) * (1 + width * n)]
        assert line[0] == 0
        rows.append([tuple(line[1 + x * n:1 + (x + 1) * n]) for x in range(width)])
    return width, height, colour, rows


def filtered_png(width: int, height: int, pixel, channels: int = 3) -> bytes:
    """A PNG whose scanlines cycle through all five filter types (None, Sub, Up, Average, Paeth)."""
    stride = width * channels
    lines = [bytes(v for x in range(width) for v in pixel(x, y)) for y in range(height)]
    flat, prev = bytearray(), bytes(stride)
    for y, line in enumerate(lines):
        kind = y % 5
        flat.append(kind)
        for i in range(stride):
            left = line[i - channels] if i >= channels else 0
            up = prev[i]
            corner = prev[i - channels] if i >= channels else 0
            p = left + up - corner
            pa, pb, pc = abs(p - left), abs(p - up), abs(p - corner)
            paeth = left if pa <= pb and pa <= pc else up if pb <= pc else corner
            flat.append((line[i] - (0, left, up, (left + up) >> 1, paeth)[kind]) & 255)
        prev = line

    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    half = len(flat) // 2  # two IDAT chunks, like real encoders write
    packed = zlib.compress(bytes(flat))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6 if channels == 4 else 2, 0, 0, 0))
            + chunk(b"IDAT", packed[:half]) + chunk(b"IDAT", packed[half:]) + chunk(b"IEND", b""))


def source_pixel(x: int, y: int):
    return ((x * 3 + y) % 256, (x + y * 5) % 256, (x * y) % 256)


def assert_meets_the_3d_input_rules(width: int, height: int, colour: int, rows) -> None:
    assert colour == 6  # RGBA
    assert 32 <= width <= 4096 and 32 <= height <= 4096
    alphas = [px[3] for row in rows for px in row]
    assert min(alphas) == 0 < 250  # "has transparency" for to-3d, so no second cut-out and no black-background rule
    assert max(alphas) == 255 > 204  # visible object pixels
    assert set(alphas) == {0, 255}
    for corner in (rows[0][0], rows[0][-1], rows[-1][0], rows[-1][-1]):
        assert corner[3] == 0  # the background reaches every corner
    opaque = alphas.count(255)
    assert 0.05 < opaque / len(alphas) < 0.9


@pytest.fixture
def media_worker(start_worker):
    return start_worker("--valid-media")


def test_cutout_op_writes_rgba_with_a_transparent_background_and_an_opaque_subject(media_worker, tmp_path):
    # The file is not marked kind "cutout": the op name alone decides (the web e2e server's config names no kind).
    events = media_worker.run("cut-1", tmp_path, {"duration_s": 0.05, "steps": 1, "files": [{"name": "image.png"}]}, op="cutout")
    final = events[-1]
    assert final["type"] == "result" and final["ok"] is True, final
    assert [f["name"] for f in final["files"]] == ["image.png"] and final["files"][0]["mime"] == "image/png"
    raw = (tmp_path / "cut-1" / "image.png").read_bytes()
    width, height, colour, rows = read_png(raw)
    assert (width, height) == (192, 192)
    assert_meets_the_3d_input_rules(width, height, colour, rows)
    # deterministic: the same job id and prompt give the same bytes
    assert fake_worker.cutout_png(None, fake_worker.FakeWorker._seed({"prompt": ""}, type("J", (), {"id": "cut-1"}))) == raw


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg is what the server decodes with; not installed here")
def test_cutout_png_decodes_as_rgba_the_way_the_server_reads_it(media_worker, tmp_path):
    media_worker.run("cut-ff", tmp_path, {"duration_s": 0.05, "steps": 1, "files": [{"name": "image.png"}]}, op="cutout")
    out = subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-i", str(tmp_path / "cut-ff" / "image.png"), "-f", "rawvideo",
                          "-pix_fmt", "rgba", "-"], capture_output=True, timeout=60, check=True).stdout
    assert len(out) == 192 * 192 * 4
    alphas = out[3::4]
    assert min(alphas) == 0 and max(alphas) == 255
    probe = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=pix_fmt", "-of",
                            "csv=p=0", str(tmp_path / "cut-ff" / "image.png")], capture_output=True, text=True, timeout=60)
    if probe.returncode == 0:
        assert probe.stdout.strip() == "rgba"


def test_cutout_of_an_uploaded_png_keeps_its_pixels_inside_the_subject(media_worker, tmp_path):
    job_dir = tmp_path / "cut-up"  # the server gives the job directory as input_dir and keeps the upload in inputs/
    (job_dir / "inputs").mkdir(parents=True)
    (job_dir / "inputs" / "source.png").write_bytes(filtered_png(80, 60, source_pixel))
    events = media_worker.run("cut-up", tmp_path, {"duration_s": 0.05, "steps": 1, "files": [{"name": "image.png"}]},
                              op="cutout", input_dir=str(job_dir))
    assert events[-1]["type"] == "result", events[-1]
    width, height, colour, rows = read_png((job_dir / "image.png").read_bytes())
    assert (width, height) == (80, 60)
    assert_meets_the_3d_input_rules(width, height, colour, rows)
    for y in range(height):
        for x in range(width):
            assert rows[y][x] in ((*source_pixel(x, y), 255), (0, 0, 0, 0)), (x, y)
    assert rows[30][40] == (*source_pixel(40, 30), 255)


@pytest.mark.parametrize("source", [b"not a picture", filtered_png(16, 16, source_pixel), filtered_png(600, 40, source_pixel)])
def test_cutout_falls_back_to_the_synthetic_subject(source):
    # undecodable, under 32 px (the 3D rules would refuse it) and over the cheap-decode limit
    width, height, colour, rows = read_png(fake_worker.cutout_png(source, 5))
    assert (width, height) == (192, 192)
    assert_meets_the_3d_input_rules(width, height, colour, rows)


@pytest.mark.parametrize("channels", [3, 4])
def test_png_pixels_reads_every_filter_type(channels):
    def pixel(x, y):
        return source_pixel(x, y) + ((x * 7 + y * 11) % 256,) * (channels - 3)

    width, height, data, n = fake_worker._png_pixels(filtered_png(37, 23, pixel, channels))
    assert (width, height, n) == (37, 23, channels)
    assert data == bytes(v for y in range(23) for x in range(37) for v in pixel(x, y))


def test_other_ops_and_filler_mode_are_unchanged(media_worker, start_worker, tmp_path):
    # generate: a plain picture stays opaque RGB unless the file says kind "cutout"
    media_worker.run("gen-1", tmp_path, {"duration_s": 0.05, "steps": 1, "files": [{"name": "image.png"}, {"name": "cut.png", "kind": "cutout"}]})
    assert read_png((tmp_path / "gen-1" / "image.png").read_bytes())[2] == 2
    assert_meets_the_3d_input_rules(*read_png((tmp_path / "gen-1" / "cut.png").read_bytes()))
    # without --valid-media the cutout op writes the filler bytes the scheduler tests count
    plain = start_worker()
    final = plain.run("cut-filler", tmp_path, {"duration_s": 0.05, "steps": 1, "files": [{"name": "image.png", "bytes": 300}]}, op="cutout")[-1]
    assert final["type"] == "result" and (tmp_path / "cut-filler" / "image.png").stat().st_size == 300
    # and the same path rule as generate
    r = plain.client.post("/run", json={"job_id": "bad", "output_dir": str(tmp_path / "bad"), "op": "cutout", "spec": {"files": [{"name": "../x.png"}]}})
    assert r.status_code == 422 and r.json()["error"]["field"] == "files"
