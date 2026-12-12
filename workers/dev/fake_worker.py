#!/usr/bin/env python3
"""A GPU-free worker that speaks the full Moon-Pie worker protocol (workers/PROTOCOL.md).

For the scheduler team: start it, point the scheduler at it, and inject every failure a real model can produce.

    MOONPIE_WORKER_TOKEN=dev-token-0123456789 python workers/dev/fake_worker.py --port 9400 --load \
        --load-seconds 3 --capacity 2

Process-level knobs (flags): --load-seconds, --fail-load, --unload-seconds, --capacity, --vram-mb, --exit-on-unload,
--crash-after-jobs. Per-job knobs (spec): duration_s, steps, stages, files, preview, preview_kind, fail, fail_at_step, ignore_cancel.

Op `cutout` is `generate` standing in for the background-removal worker: with --valid-media every .png it writes is
RGBA with a transparent background (see cutout_png), so the server's "Send to 3D" accepts it.
"""
from __future__ import annotations

import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))

from moonpie_worker import Cancelled, JobError, SpecError, Worker, main  # noqa: E402
from moonpie_worker.errors import OutOfMemory  # noqa: E402


# ---- valid media (--valid-media) -----------------------------------------------------------------------------------
# With --valid-media the outputs are small, real files chosen by extension, so viewers (image, GLB, waveform, video)
# can be tested without a model. Without the flag the files are the filler bytes the scheduler tests expect.

_MP4_B64 = (
    "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAPVbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAB9AAAQAAAQAA"
    "AAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAA"
    "AwB0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAB9AAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAA"
    "AAAAAAAAAAAAAABAAAAAAKAAAABaAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAfQAAAQAAABAAAAAAJ4bWRpYQAAACBtZGhk"
    "AAAAAAAAAAAAAAAAAABAAAAAgABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAACI21p"
    "bmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAeNzdGJsAAAAw3N0c2QA"
    "AAAAAAAAAQAAALNhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAKAAWgBIAAAASAAAAAAAAAABFUxhdmM2Mi4xMS4xMDAgbGli"
    "eDI2NAAAAAAAAAAAAAAAGP//AAAAOWF2Y0MBZAAM/+EAG2dkAAyscgRCjfkwEQAAAwABAAADABAPFCmEYAEAB2joQ4MSyLD9+PgA"
    "AAAAEHBhc3AAAAABAAAAAQAAABRidHJ0AAAAAAAAW2AAAAAAAAAAGHN0dHMAAAAAAAAAAQAAABAAAAgAAAAAFHN0c3MAAAAAAAAA"
    "AQAAAAEAAABoY3R0cwAAAAAAAAALAAAAAQAAEAAAAAABAAAwAAAAAAEAABAAAAAAAQAAAAAAAAACAAAIAAAAAAEAAEgAAAAAAQAA"
    "IAAAAAADAAAAAAAAAAMAAAgAAAAAAQAAGAAAAAABAAAIAAAAABxzdHNjAAAAAAAAAAEAAAABAAAAEAAAAAEAAABUc3RzegAAAAAA"
    "AAAAAAAAEAAABwMAAALdAAABBwAAAJoAAAC8AAAArAAAAlQAAAFqAAAA0wAAAM8AAACvAAAAqwAAAM4AAADAAAAA3wAAAMgAAAAU"
    "c3RjbwAAAAAAAAABAAAEBQAAAGF1ZHRhAAAAWW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALGls"
    "c3QAAAAkqXRvbwAAABxkYXRhAAAAAQAAAABMYXZmNjIuMy4xMDAAAAAIZnJlZQAAFuBtZGF0AAACoQYF//+d3EXpvebZSLeWLNgg"
    "2SPu73gyNjQgLSBjb3JlIDE2NSAtIEguMjY0L01QRUctNCBBVkMgY29kZWMgLSBDb3B5bGVmdCAyMDAzLTIwMjUgLSBodHRwOi8v"
    "d3d3LnZpZGVvbGFuLm9yZy94MjY0Lmh0bWwgLSBvcHRpb25zOiBjYWJhYz0xIHJlZj0xNiBkZWJsb2NrPTE6MDowIGFuYWx5c2U9"
    "MHgzOjB4MTMzIG1lPXVtaCBzdWJtZT0xMCBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0xIG1lX3JhbmdlPTI0IGNo"
    "cm9tYV9tZT0xIHRyZWxsaXM9MiA4eDhkY3Q9MSBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29m"
    "ZnNldD0tMiB0aHJlYWRzPTMgbG9va2FoZWFkX3RocmVhZHM9MSBzbGljZWRfdGhyZWFkcz0wIG5yPTAgZGVjaW1hdGU9MSBpbnRl"
    "cmxhY2VkPTAgYmx1cmF5X2NvbXBhdD0wIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz04IGJfcHlyYW1pZD0yIGJfYWRhcHQ9"
    "MiBiX2JpYXM9MCBkaXJlY3Q9MyB3ZWlnaHRiPTEgb3Blbl9nb3A9MCB3ZWlnaHRwPTIga2V5aW50PTI1MCBrZXlpbnRfbWluPTgg"
    "c2NlbmVjdXQ9NDAgaW50cmFfcmVmcmVzaD0wIHJjX2xvb2thaGVhZD02MCByYz1jcmYgbWJ0cmVlPTEgY3JmPTM4LjAgcWNvbXA9"
    "MC42MCBxcG1pbj0wIHFwbWF4PTY5IHFwc3RlcD00IGlwX3JhdGlvPTEuNDAgYXE9MToxLjAwAIAAAARaZYiBAD/b5ZW9yAgN6Tdn"
    "rVz99SHcy5/9ztP8zZr4V6JedBa/kAj8H9c1mI4RGOpMUXDo+f6PaDfRmC8fZXIZcx2KWWGzXhVS803YBjrficyg7a6/QLSF6ACw"
    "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"
)
_JPEG_B64 = (
    "/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjExLjEwMAD/2wBDAAgYGBwYHCEhISEhISckJygoKCcnJycoKCgrKyszMzMr"
    "KysoKCsrMDAzMzc5NzQ0MzQ5OTw8PEhIRUVUVFdnZ3z/xACnAAADAAIDAQAAAAAAAAAAAAAABgUEBwMIAgEBAAIDAQEBAQAAAAAA"
    "AAAAAAYFBAcIAwEAAhAAAQMBBAcHAwIGAwEAAAAAAQACERIDBIEhURMxQUKxM8HRMmEiohShcVIV0lPi4WOCYrJD8DQRAAEDAQQH"
    "AwoGAgMBAAAAAAECEQADMSESBEEyURNxYYEFNPCxIhTBoXKRsoIz0XOzBlJC4dIVYiNT/8AAEQgAWgCgAwEiAAIRAAMRAP/aAAwD"
    "AQACEQMRAD8A1cda60LWbhO6AAMyScgPusmm3qp3xVwxTpq2R5yqFmQdeyKidWQzYXBplwHnGOhXAW6jVU+rxaqc6a6qZ007vF5J"
    "Zmc0qspyLnuBLsFMXv0CywcYZMqmpQC1C82Eh2JDRKdr2GDonhIIO8EZFZNhbW5JDDuk5NiBvJIgK1aGBYtEMcC4wT4KnS2T9tOe"
    "lctmZFs0w9xIMDjpdLoPclZU6dVPw5s/rtiyqVVQaa1KUktcSSLvOa/S91k4Nde6qZzirYyKdNURHnKx33m8sMOdGU7GEEHeCBBT"
    "D6dTqqfV4tXOdNdVM6acfJRLXIWDRDHNLjBPgqdLZJ0DTioySknUTadA2W8PDwZXk6SQ+FNgNgtJbDYLxbaOE9WN7vRf6X5gE+Fm"
    "QjaZEK982/TFe6rw2cRpmIjzlQbEzrmmHucWmAfHS4l0HuwV2RqtXHq8WrnOK6onTGK4rCH+2g2DVHx4RlQopSi6603XXuzXC0t/"
    "icTr/fWGDaefhs8xpBDYKG3++vMC08/DZ5DSSWwFNtRLbJgEO9Xp0VOyBPeiyENtWES70+nTS7MA9y+wU8L7tD+6NrP65Iw+czlv"
    "Wztx0WdIkaq2qpjOmra2mmJqqmmPOYRqraqmM6atraaYmqqaY85hPMt+PqafX49TJqp1lVM6ad3i8kS34+pp9fj1MmqnWVUzpp3e"
    "LyRz6dmNqtbDrGz/AOmtq+z/ALT3cI26H6/xst9vKILmvY4B2UiRsIIOwgjIj7JpunHh2rBvBAZYMikt1hLJksD3S0E6Y056VsS5"
    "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"
)


def _png_file(width: int, height: int, rows: bytes, rgba: bool) -> bytes:
    """An 8-bit truecolour PNG (colour type 6 when `rgba`, else 2) from filter-0 scanlines."""
    import struct
    import zlib

    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6 if rgba else 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(bytes(rows), 9)) + chunk(b"IEND", b""))


def _png(width: int, height: int, seed: int, cutout: bool = False) -> bytes:
    """A soft two-colour gradient with a moon disc; colours come from the seed. `cutout`: RGBA (colour type 6), the disc
    opaque (alpha 255) and everything else transparent (alpha 0), which is what the server's 3D input rules ask of a
    cut-out: some alpha under 250, some pixels above 204, sides from 32 to 4096."""

    def colour(n: int):
        return ((n * 97) % 200 + 40, (n * 57) % 180 + 50, (n * 31) % 160 + 80)

    a, b = colour(seed), colour(seed // 7 + 3)
    cx, cy, r = width * 0.62, height * 0.4, min(width, height) * 0.22
    rows = bytearray()
    for y in range(height):
        rows.append(0)
        t = y / max(1, height - 1)
        for x in range(width):
            u = (x / max(1, width - 1) + t) / 2
            px = [int(a[i] * (1 - u) + b[i] * u) for i in range(3)]
            d = ((x - cx) ** 2 + (y - cy) ** 2) ** 0.5
            if d < r:
                shade = 1 - 0.25 * (d / r)
                px = [int(236 * shade), int(226 * shade), int(196 * shade)]
            if cutout:
                px.append(255 if d < r else 0)
            rows.extend(px)
    return _png_file(width, height, bytes(rows), cutout)


def _png_pixels(raw: bytes, max_side: int = 512):
    """(width, height, RGB or RGBA bytes, channels) of a small plain PNG (8-bit truecolour, not interlaced), else None.
    Only what the standard library can do cheaply: anything else gets the synthetic cut-out instead."""
    import struct
    import zlib

    if raw[:8] != b"\x89PNG\r\n\x1a\n":
        return None
    at, header, data = 8, None, bytearray()
    try:
        while at + 8 <= len(raw):
            size, tag = struct.unpack(">I4s", raw[at:at + 8])
            body = raw[at + 8:at + 8 + size]
            if tag == b"IHDR":
                header = struct.unpack(">IIBBBBB", body)
            elif tag == b"IDAT":
                data += body
            elif tag == b"IEND":
                break
            at += 12 + size
        if header is None:
            return None
        width, height, depth, colour, _, _, interlace = header
        if depth != 8 or colour not in (2, 6) or interlace or not (1 <= width <= max_side and 1 <= height <= max_side):
            return None
        n = 4 if colour == 6 else 3
        stride = width * n
        flat = zlib.decompress(bytes(data))
        if len(flat) < (stride + 1) * height:
            return None
    except (struct.error, zlib.error):
        return None
    out, prev = bytearray(), bytes(stride)
    for y in range(height):
        start = y * (stride + 1)
        kind, line = flat[start], bytearray(flat[start + 1:start + 1 + stride])
        if kind == 1:
            for i in range(n, stride):
                line[i] = (line[i] + line[i - n]) & 255
        elif kind == 2:
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 255
        elif kind == 3:
            for i in range(stride):
                line[i] = (line[i] + (((line[i - n] if i >= n else 0) + prev[i]) >> 1)) & 255
        elif kind == 4:
            for i in range(stride):
                left, up, corner = (line[i - n] if i >= n else 0), prev[i], (prev[i - n] if i >= n else 0)
                p = left + up - corner
                pa, pb, pc = abs(p - left), abs(p - up), abs(p - corner)
                line[i] = (line[i] + (left if pa <= pb and pa <= pc else up if pb <= pc else corner)) & 255
        elif kind != 0:
            return None
        out += line
        prev = bytes(line)
    return width, height, bytes(out), n


def cutout_png(source: bytes | None, seed: int) -> bytes:
    """What the fake background removal writes: always an RGBA PNG (colour type 6) with a fully transparent background
    and a fully opaque subject. The subject is the middle of `source` (its own pixels inside a centred ellipse) when
    that is a small plain PNG of at least 32 x 32, and the seeded moon disc on 192 x 192 otherwise."""
    pixels = _png_pixels(source) if source else None
    if pixels is None or pixels[0] < 32 or pixels[1] < 32:
        return _png(192, 192, seed, cutout=True)
    width, height, data, n = pixels
    cx, cy, rx, ry = (width - 1) / 2, (height - 1) / 2, width * 0.4, height * 0.4
    rows = bytearray()
    for y in range(height):
        rows.append(0)
        for x in range(width):
            if ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1:
                at = (y * width + x) * n
                rows += data[at:at + 3] + b"\xff"
            else:
                rows += b"\0\0\0\0"
    return _png_file(width, height, bytes(rows), True)


def _wav(seconds: float, seed: int, rate: int = 16000) -> bytes:
    """Mono 16-bit PCM: a few decaying tones, so a waveform has a shape."""
    import math
    import struct

    n = int(seconds * rate)
    base = 180 + (seed % 9) * 40
    frames = bytearray()
    for i in range(n):
        t = i / rate
        beat = (t * 2.0) % 1.0
        env = math.exp(-5 * beat) * (0.35 + 0.65 * abs(math.sin(math.pi * t / max(seconds, 0.01))))
        v = env * (0.6 * math.sin(2 * math.pi * base * t) + 0.3 * math.sin(2 * math.pi * base * 1.5 * t) + 0.1 * math.sin(2 * math.pi * base * 3.02 * t))
        frames += struct.pack("<h", int(max(-1.0, min(1.0, v)) * 30000))
    data = bytes(frames)
    return (b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, rate, rate * 2, 2, 16)
            + b"data" + struct.pack("<I", len(data)) + data)


def _wav_peaks(path: Path, points: int = 600):
    import struct

    raw = path.read_bytes()
    at = raw.find(b"data")
    if raw[:4] != b"RIFF" or at < 0:
        return 0.0, []
    rate = struct.unpack("<I", raw[24:28])[0] or 16000
    pcm = raw[at + 8:]
    count = len(pcm) // 2
    if count == 0:
        return 0.0, []
    samples = struct.unpack("<%dh" % count, pcm[:count * 2])
    size = max(1, count // points)
    peaks = [round(max(abs(s) for s in samples[i:i + size]) / 32768, 4) for i in range(0, count, size)][:points]
    return count / rate, peaks


def _glb(seed: int) -> bytes:
    """A unit cube with per-vertex colours (positions, normals, COLOR_0, indices): valid glTF 2.0 binary."""
    import json
    import struct

    faces = [((0, 0, 1), (1, 0, 0), (0, 1, 0)), ((0, 0, -1), (-1, 0, 0), (0, 1, 0)), ((1, 0, 0), (0, 0, -1), (0, 1, 0)),
             ((-1, 0, 0), (0, 0, 1), (0, 1, 0)), ((0, 1, 0), (1, 0, 0), (0, 0, -1)), ((0, -1, 0), (1, 0, 0), (0, 0, 1))]
    pos, nor, col, idx = [], [], [], []
    for f, (n, u, v) in enumerate(faces):
        tint = [0.35 + 0.6 * (((seed + f * 3) * k) % 7) / 7 for k in (3, 5, 11)]
        for su, sv in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
            pos.append([0.5 * (n[i] + su * u[i] + sv * v[i]) for i in range(3)])
            nor.append(list(n))
            col.append(tint + [1.0])
        o = f * 4
        idx += [o, o + 1, o + 2, o, o + 2, o + 3]
    b_pos = b"".join(struct.pack("<3f", *p) for p in pos)
    b_nor = b"".join(struct.pack("<3f", *p) for p in nor)
    b_col = b"".join(struct.pack("<4f", *p) for p in col)
    b_idx = struct.pack("<%dH" % len(idx), *idx)
    blob = b_pos + b_nor + b_col + b_idx
    blob += b"\x00" * (-len(blob) % 4)
    doc = {
        "asset": {"version": "2.0", "generator": "moonpie fake worker"},
        "scene": 0, "scenes": [{"nodes": [0]}], "nodes": [{"mesh": 0, "name": "fake"}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0, "NORMAL": 1, "COLOR_0": 2}, "indices": 3, "material": 0}]}],
        "materials": [{"pbrMetallicRoughness": {"baseColorFactor": [1, 1, 1, 1], "metallicFactor": 0.1, "roughnessFactor": 0.7}}],
        "buffers": [{"byteLength": len(blob)}],
        "bufferViews": [
            {"buffer": 0, "byteOffset": 0, "byteLength": len(b_pos), "target": 34962},
            {"buffer": 0, "byteOffset": len(b_pos), "byteLength": len(b_nor), "target": 34962},
            {"buffer": 0, "byteOffset": len(b_pos) + len(b_nor), "byteLength": len(b_col), "target": 34962},
            {"buffer": 0, "byteOffset": len(b_pos) + len(b_nor) + len(b_col), "byteLength": len(b_idx), "target": 34963},
        ],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": 24, "type": "VEC3", "min": [-0.5, -0.5, -0.5], "max": [0.5, 0.5, 0.5]},
            {"bufferView": 1, "componentType": 5126, "count": 24, "type": "VEC3"},
            {"bufferView": 2, "componentType": 5126, "count": 24, "type": "VEC4"},
            {"bufferView": 3, "componentType": 5123, "count": 36, "type": "SCALAR"},
        ],
    }
    text = json.dumps(doc, separators=(",", ":")).encode()
    text += b" " * (-len(text) % 4)
    total = 12 + 8 + len(text) + 8 + len(blob)
    return (struct.pack("<4sII", b"glTF", 2, total) + struct.pack("<I4s", len(text), b"JSON") + text
            + struct.pack("<I4s", len(blob), b"BIN\x00") + blob)


def valid_media(name: str, seed: int, seconds: float = 3.0, kind: str | None = None):
    """Bytes of a small valid file for `name`'s extension, or None when the extension is not a media type we fake.
    A PNG of kind "cutout" has a transparent background (what the background-removal worker makes)."""
    import base64

    ext = Path(name).suffix.lower()
    if ext == ".png":
        return _png(192, 192, seed, cutout=kind == "cutout")
    if ext in (".jpg", ".jpeg"):
        return base64.b64decode(_JPEG_B64)
    if ext in (".wav", ".mp3", ".flac", ".ogg"):
        # Always WAV bytes: nothing here can encode the others, and browsers sniff the container and play it.
        return _wav(seconds, seed)
    if ext == ".glb":
        return _glb(seed)
    if ext == ".mp4":
        return base64.b64decode(_MP4_B64)
    return None


class FakeWorker(Worker):
    supports_park = True

    def __init__(self):
        super().__init__(Path(__file__).resolve().parent / "fake_manifest.json")
        self.loaded = False
        self.parked = False
        self.jobs_run = 0

    def add_arguments(self, parser) -> None:
        parser.add_argument("--load-seconds", type=float, default=0.5, help="how long load() takes")
        parser.add_argument("--park-load-seconds", type=float, default=0.05, help="how long load() takes when parked")
        parser.add_argument("--unload-seconds", type=float, default=0.0)
        parser.add_argument("--fail-load", default="", help="make load() fail with this message")
        parser.add_argument("--fail-load-times", type=int, default=-1, help="fail only the first N loads (-1: always)")
        parser.add_argument("--capacity", type=int, default=None, help="override the manifest's capacity")
        parser.add_argument("--vram-mb", type=int, default=0, help="VRAM this fake model pretends to hold (in /health details)")
        parser.add_argument("--exit-on-unload", action="store_true", help="behave like the video worker: /unload ends the process")
        parser.add_argument("--hard-exit", action="store_true", help="leave with os._exit like workers with slow teardown")
        parser.add_argument("--crash-after-jobs", type=int, default=0, help="die abruptly after this many finished jobs")
        parser.add_argument("--valid-media", action="store_true",
                            help="write small valid PNG / JPEG / WAV / GLB / MP4 files (by extension) instead of filler bytes, "
                                 "and answer the thumb and peaks CPU ops, so the web viewers can be tested")

    def configure(self, args) -> None:
        if args.capacity is not None:
            self.capacity = args.capacity
        self.unload_exits = bool(args.exit_on_unload)
        self.hard_exit = bool(args.hard_exit)
        self.load_failures_left = args.fail_load_times

    def load(self, options, report):
        a = self.args
        total = a.park_load_seconds if self.parked else float(options.get("seconds", a.load_seconds))
        for i in range(10):
            report(f"loading weights ({i + 1}/10)", i / 10)
            time.sleep(total / 10)
        if a.fail_load and self.load_failures_left != 0:
            self.load_failures_left -= 1
            raise RuntimeError(a.fail_load)
        self.loaded, self.parked = True, False
        return {"fake_vram_mb": a.vram_mb}

    def unload(self) -> None:
        time.sleep(self.args.unload_seconds)
        self.loaded = self.parked = False

    def park(self) -> None:
        time.sleep(self.args.unload_seconds)
        self.loaded, self.parked = False, True

    def health(self):
        return {"fake": True, "vram_mb": self.args.vram_mb if self.loaded else 0, "parked": self.parked,
                "jobs_run": self.jobs_run}

    def check(self, op, spec):
        if op in ("generate", "cutout"):
            for f in spec["files"]:
                if f["name"].startswith("/") or ".." in Path(f["name"]).parts:
                    raise SpecError("files[].name must be a relative path inside the output dir", field="files")
        return spec

    def run(self, job, ctx):
        spec = job.spec
        if job.op in ("stt", "tts", "speak", "prepare", "voices"):
            return self._avatar_op(job.op, spec, ctx)
        if job.op in ("check_sample", "finetune", "finetune_speech"):
            return self._voice_profile_op(job.op, spec, ctx)
        if job.op == "train_lora":
            return self._train_lora(spec, ctx)
        if job.op == "cpu":
            time.sleep(spec["duration_s"])
            if self.args.valid_media and spec["text"] in ("thumb", "peaks", "export"):
                return self._media_op(spec["text"], job, ctx)
            ctx.path("echo.txt").write_text(spec["text"], encoding="utf-8")
            ctx.add_output("echo.txt", "text")
            return {"op": "cpu", "length": len(spec["text"])}
        steps, fail, at = spec["steps"], spec["fail"], spec["fail_at_step"]
        stages = spec["stages"] or ["generating"]
        per_step = spec["duration_s"] / steps
        for i in range(steps):
            stage = stages[min(len(stages) - 1, i * len(stages) // steps)]
            if i == 0 or stage != stages[min(len(stages) - 1, (i - 1) * len(stages) // steps)]:
                ctx.stage(stage)
            if fail and i == at:
                self._fail(fail, ctx)
            if spec["ignore_cancel"]:
                time.sleep(per_step)
            else:
                ctx.sleep(per_step)  # raises Cancelled as soon as the job is cancelled
            ctx.progress((i + 1) / steps, f"step {i + 1} of {steps}", step=i + 1, steps=steps)
            if spec["preview"] and spec.get("preview_kind") == "audio":
                ctx.preview("audio", data=bytes([i % 256]) * 4800, sample_rate=24000, channels=1, format="s16le", part=i, parts=steps)
            elif spec["preview"]:
                ctx.preview("frame", data=bytes([i % 256]) * 64, index=i)
        if fail and at >= steps:
            self._fail(fail, ctx)
        for f in spec["files"]:
            target = ctx.path(f["name"])
            media = None
            if self.args.valid_media and job.op == "cutout" and Path(f["name"]).suffix.lower() == ".png":
                media = cutout_png(self._cutout_source(ctx), self._seed(spec, job))
            elif self.args.valid_media:
                media = valid_media(f["name"], self._seed(spec, job), kind=f.get("kind"))
            if media is not None:
                target.write_bytes(media)
                ctx.add_output(f["name"], f.get("kind"))
                continue
            with open(target, "wb") as fh:
                remaining = f["bytes"]
                block = (job.id.encode() + b"\n") * 64
                while remaining > 0:
                    fh.write(block[:remaining])
                    remaining -= len(block[:remaining])
            ctx.add_output(f["name"], f.get("kind"))
        # Variations in one pass: the extra seeds' files under batch/<n>/ (the server moves them to their own jobs).
        for n, extra in enumerate(spec.get("batch_seeds") or [], start=1):
            for f in spec["files"]:
                name = f"batch/{n}/{f['name']}"
                media = valid_media(f["name"], extra) if self.args.valid_media else None
                ctx.path(name).write_bytes(media if media is not None else (b"%d\n" % extra) * 16)
                ctx.add_output(name, f.get("kind"))
        self.jobs_run += 1
        if self.args.crash_after_jobs and self.jobs_run >= self.args.crash_after_jobs:
            os._exit(137)
        result = {"prompt": spec["prompt"], "seed": spec["seed"], "steps": steps, "fake": True}
        if spec.get("batch_seeds"):
            result["batch"] = [{"seed": seed} for seed in spec["batch_seeds"]]
        return result

    @staticmethod
    def _cutout_source(ctx) -> bytes | None:
        """The uploaded picture of a cut-out job, where the server keeps it (<input_dir>/inputs/source.png). A cut-out
        of a library image has no file there (the stand-in's spec does not carry the path): None."""
        if ctx.input_dir is None:
            return None
        source = Path(ctx.input_dir) / "inputs" / "source.png"
        try:
            return source.read_bytes() if source.is_file() and source.stat().st_size <= 4 * 1024 * 1024 else None
        except OSError:
            return None

    @staticmethod
    def _seed(spec, job) -> int:
        """Different prompts and jobs give different pictures and tones."""
        import zlib

        return zlib.crc32((str(spec.get("prompt", "")) + job.id).encode()) & 0xFFFF

    def _media_op(self, op: str, job, ctx):
        """The CPU ops the Studio pages call on a finished job, answered well enough for the viewers."""
        import zlib

        seed = zlib.crc32(job.id.encode()) & 0xFFFF
        if op == "thumb":
            ctx.path("thumb.jpg").write_bytes(valid_media("thumb.jpg", seed))
            ctx.add_output("thumb.jpg", "image")
            return {"op": op}
        if op == "export":
            # One op name serves the 3D export (wants a GLB first) and the sound export (looks for audio.<format>).
            ctx.path("export.glb").write_bytes(valid_media("export.glb", seed))
            ctx.add_output("export.glb", "model")
            for ext in ("mp3", "flac", "ogg", "wav"):
                # Not transcoded: WAV bytes under the asked name; browsers sniff the container and still play it.
                ctx.path(f"audio.{ext}").write_bytes(valid_media("audio.wav", seed))
                ctx.add_output(f"audio.{ext}", "audio")
            return {"op": op}
        # peaks: the fake sounds share one envelope (only the pitch differs), so a generated tone has the right shape
        source = ctx.path("peaks-source.wav")
        source.write_bytes(valid_media("audio.wav", seed))
        duration, peaks = _wav_peaks(source)
        return {"op": op, "duration": duration, "peaks": peaks}

    def _train_lora(self, spec, ctx):
        """Stand-in for the image worker's train_lora: records what it was given (spec.json), reports steps and loss,
        saves a checkpoint at sample_every and one preview per prompt at the end."""
        import json
        steps, every = int(spec["steps"]), int(spec.get("sample_every") or 0)
        ctx.path("spec.json").write_text(json.dumps(spec))
        ctx.add_output("spec.json", "text")
        samples = []
        for i in range(1, 5):
            step = steps * i // 4
            ctx.sleep(0.02)
            ctx.progress(0.1 + 0.2 * i, step=step, steps=steps, loss=round(0.5 - i * 0.05, 3), eta_s=4 - i)
            if every and i == 2:
                name = f"checkpoints/step-{every:05d}.safetensors"
                ctx.path(name).write_bytes(b"FAKE-LORA-CKPT")
                ctx.add_output(name, "lora", step=every)
        for index, prompt in enumerate(spec.get("sample_prompts") or []):
            file = f"samples/step-{steps:05d}-{index}.png"
            ctx.path(file).write_bytes(b"\x89PNG\r\n\x1a\nFAKE")
            ctx.add_output(file, "image", step=steps, prompt=prompt)
            ctx.preview("image", file=file, step=steps, prompt=prompt)
            samples.append({"step": steps, "prompt": prompt, "file": file})
        ctx.path("lora.safetensors").write_bytes(b"FAKE-LORA" * 64)
        ctx.add_output("lora.safetensors", "lora")
        return {"steps": steps, "final_loss": 0.31, "rank": spec.get("rank"), "trained_on": "base", "images": len(spec["images"]),
                "samples": samples, "fake": True}

    def _voice_profile_op(self, op: str, spec, ctx):
        """Stand-ins for the voice-profile ops. check_sample: the recording really converted (ffmpeg), so the server
        can join samples; the measurements are made up. finetune: progress, then a small model file."""
        import subprocess
        import wave

        if op == "finetune_speech":
            steps = int(spec.get("steps") or 120)
            for i in range(4):
                ctx.sleep(0.02)
                ctx.progress((i + 1) / 4, step=(i + 1) * steps // 4, steps=steps, loss=3.0 - i * 0.2)
            ctx.path("speech_adapter.safetensors").write_bytes(b"FAKE-SPEECH-ADAPTER" * 32)
            ctx.add_output("speech_adapter.safetensors", "model")
            return {"steps": steps, "final_loss": 2.4, "pieces": len(spec.get("samples") or []), "audio_seconds": 75.0,
                    "samples": len(spec.get("samples") or []), "fake": True}
        if op == "finetune":
            steps = int(spec.get("steps") or 600)
            for i in range(5):
                ctx.sleep(0.02)
                ctx.progress((i + 1) / 5, f"training step {(i + 1) * steps // 5} of {steps}", step=(i + 1) * steps // 5, steps=steps)
            ctx.path("voice_model.pth").write_bytes(b"FAKE-VOICE-MODEL" * 64)
            ctx.add_output("voice_model.pth", "model")
            return {"steps": steps, "audio_seconds": 90.0, "pieces": len(spec.get("samples") or []), "fake": True}
        kind = spec.get("kind") or "speech"
        rate = 44100 if kind == "singing" else 24000
        source = ctx.resolve_input(spec["audio"]["path"], "audio")
        head = source.read_bytes()[:4096]
        out = ctx.path("sample.wav")
        r = subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(source), "-ac", "1", "-ar", str(rate), "-c:a", "pcm_s16le",
                            str(out)], capture_output=True, timeout=120)
        if r.returncode or not out.exists():
            raise SpecError("audio: this file could not be read as audio", field="audio")
        with wave.open(str(out), "rb") as w:
            seconds = round(w.getnframes() / float(w.getframerate()), 2)
        ctx.add_output("sample.wav", "audio")
        bad = b"FAKE-BAD" in head
        issues = [{"code": "clipping", "level": "bad", "message": "The recording is distorted."}] if bad else []
        histogram = [[57, 1.0], [60, 2.0], [64, 2.0], [67, 1.0], [72, 0.5]] if kind == "singing" else [[50, 0.5], [52, 1.5], [55, 1.0]]
        return {"seconds": seconds, "sample_rate": rate, "kind": kind, "transcript": "fake transcript" if kind == "speech" else "la la",
                "language": "en", "wer": 0.0 if spec.get("expected_text") else None,
                "quality": {"score": 0.3 if bad else 0.9, "snr_db": 35.0, "noise_db": -60.0, "clipping": 0.01 if bad else 0.0,
                            "peak_db": -3.0, "loudness_db": -20.0, "seconds": seconds, "voiced_seconds": seconds,
                            "denoised": False, "trimmed_seconds": 0.0, "issues": issues},
                "pitch": {"median_hz": 260.0 if kind == "singing" else 140.0, "low_hz": 200.0, "high_hz": 500.0, "histogram": histogram}}

    def _avatar_op(self, op: str, spec, ctx):
        """Stand-ins for the voice and face workers' ops, enough to drive the server's avatar turn without a GPU.

        stt: audio that holds b"FAKE-STT:" (in its first 256 bytes) + JSON ({"text", "tone"}) + NUL answers that; anything else is silence.
        tts: 0.02 s of PCM per character (text containing FAIL-TTS fails); speak: a header, then one frame per 1/25 s
        (variant "fail" fails); prepare: writes prepared/<variant>/ into look_dir like the real worker.
        """
        import json

        if op == "voices":
            return {"kokoro": [{"id": "af_heart", "name": "Heart", "language": "English (US)", "gender": "female"},
                               {"id": "am_michael", "name": "Michael", "language": "English (US)", "gender": "male"}],
                    "source": "fallback", "openai": {"alloy": "af_alloy"}}
        if op == "stt":
            raw = ctx.read_blob(spec.get("audio"), 64 * 1024 * 1024, "audio")
            text, tone, segments, language = "", {}, [], spec.get("language", "")
            at = raw.find(b"FAKE-STT:", 0, 256)   # at the start, or after a media file's header
            if at >= 0:
                told = json.loads(raw[at + 9:].split(b"\0", 1)[0].decode("utf-8"))
                text, tone = told.get("text", ""), told.get("tone", {})
                segments = told.get("segments", [])
                language = language or told.get("language", "")   # the language "detected" when none was given
            # `segments` (the same words with their times) are passed on when the test audio tells them.
            return {"text": text, "language": language, "seconds": 0.01, "tone": tone, "segments": segments}
        if op == "tts":
            text = str(spec.get("text", ""))
            if "FAIL-TTS" in text:
                raise JobError("The expressive voice is still loading; try again in a few seconds", code="failed", http_status=503)
            ctx.sleep(float(spec.get("fake_seconds", 0.02)))
            samples = max(480, int(24000 * 0.02 * len(text)))
            pcm = bytes([len(text) % 251]) * (samples * 2)
            if spec.get("stream_pcm"):
                ctx.preview("audio", data=pcm, sample_rate=24000, channels=1, format="s16le")
            ctx.path("speech.wav").write_bytes(b"\0" * 44 + pcm)
            ctx.add_output("speech.wav", "audio")
            return {"sample_rate": 24000, "seconds": 0.02, "duration_s": samples / 24000, "samples": samples,
                    "engine": spec.get("engine", "kokoro"), "voice": spec.get("voice", "af_heart"),
                    "sample": spec.get("sample") or ""}
        if op == "speak":
            look = Path(str(spec.get("look_dir", "")))
            variant = str(spec.get("variant", "neutral"))
            if variant == "fail":
                raise JobError("No clear face was found.", code="failed", http_status=422)
            if not (look / "prepared" / variant / "meta.json").is_file():
                variant = "neutral"
            pcm = ctx.read_blob(spec.get("audio"), 32 * 1024 * 1024, "audio")
            sr = int(spec.get("sr", 24000))
            frames = max(1, round(len(pcm) / 2 / sr * 25))
            cycle = 150
            start = max(0, int(spec.get("start", 0))) % cycle
            ctx.preview("header", frames=frames, fps=25, start=start, cycle=cycle, variant=variant)
            for i in range(frames):
                ctx.sleep(float(spec.get("fake_frame_seconds", 0.004)))
                ctx.preview("frame", data=b"\xff\xd8\xff" + bytes([i % 256]) * 29, index=i)
            return {"frames": frames, "fps": 25, "start": start, "cycle": cycle, "variant": variant,
                    "audio_seconds": len(pcm) / 2 / sr, "seconds": 0.01, "first_frame_s": 0.0, "frames_per_second": 250.0}
        # prepare
        look = Path(str(spec.get("look_dir", "")))
        variant = str(spec.get("variant", "neutral"))
        if not look.is_dir():
            raise SpecError("Unknown look", http_status=404)
        sources = [p for p in look.iterdir() if p.name.startswith("source.") or p.name == "portrait.png"]
        if not sources:
            raise SpecError("This look has no source picture or clip", http_status=404)
        clip = any(p.suffix in (".mp4", ".mov", ".webm", ".mkv") for p in sources)
        if clip and variant != "neutral":
            raise SpecError("A look made from a clip has one expression", http_status=409)
        if any(p.name.startswith("source.noface") for p in sources):
            raise SpecError("No clear face was found. Use a front-facing picture or clip of one person.", http_status=422)
        ctx.stage("finding the face")
        ctx.sleep(float(spec.get("fake_seconds", 0.05)))
        target = look / "prepared" / variant
        target.mkdir(parents=True, exist_ok=True)
        meta = {"v": 4, "extra_margin": int(spec.get("extra_margin", 10)), "source": sources[0].name,
                "source_size": sources[0].stat().st_size, "frames": 150, "width": 640, "height": 640, "fps": 25,
                "variant": variant, "prepared_at": time.time()}
        (target / "idle.mp4").write_bytes(b"\0\0\0\x20ftypisom" + b"\0" * 64)
        (target / "poster.jpg").write_bytes(b"\xff\xd8\xff\xe0" + b"\0" * 64)
        (target / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
        return {**meta, "seconds": 0.05, "skipped": False, "prepared_dir": str(target), "still": not clip}

    @staticmethod
    def _fail(kind: str, ctx) -> None:
        if kind == "error":
            raise JobError("Injected failure", code="failed")
        if kind == "invalid":
            raise SpecError("Injected invalid spec", field="prompt")
        if kind == "oom":
            raise OutOfMemory("CUDA out of memory (injected)")
        if kind == "exception":
            raise RuntimeError("injected unexpected exception")
        if kind == "fatal":
            raise JobError("Injected fatal failure; the worker will exit", code="worker_fatal", retryable=True, fatal=True)
        if kind == "crash":
            os._exit(137)
        if kind == "hang":
            while True:
                time.sleep(3600)
        raise Cancelled()


if __name__ == "__main__":
    main(FakeWorker)
