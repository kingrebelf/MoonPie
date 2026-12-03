"""Safe ffmpeg invocation for workers that hand user data to ffmpeg or Blender.

ffmpeg picks a demuxer by probing the content, and some demuxers (DASH, HLS, concat, ...) open further URLs named
inside the file: an uploaded "audio" file that is really an MPD makes ffmpeg fetch arbitrary http(s) URLs or local
files. So every ffmpeg command on user data gets, before each `-i`:

- `-protocol_whitelist file,pipe,fd`: nothing but local files, pipes and inherited descriptors (ffmpeg 8 opens `-` through `fd`) may be opened, nested opens included;
- `-format_whitelist <AUDIO, VIDEO and IMAGE demuxers>`: playlist and script demuxers are refused even when probed;

and, where the input is a file, an explicit `-f` from the sniffed first bytes (`input_format`).

Children never get the worker's token: `child_env()` is the worker's environment without `MOONPIE_WORKER_TOKEN`.
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any

PROTOCOL_WHITELIST = "file,pipe,fd"
#: Demuxers ffmpeg may use on any input. No dash, hls, concat, webm_dash_manifest, tee, data, ...
FORMAT_WHITELIST = ",".join([
    "wav", "mp3", "flac", "ogg", "mov", "mp4", "m4a", "matroska", "webm", "aac",
    "s16le", "f32le", "rawvideo",
    "image2", "image2pipe", "png_pipe", "jpeg_pipe", "webp_pipe", "gif", "gif_pipe", "bmp_pipe", "tiff_pipe",
])
INPUT_GUARD = ["-protocol_whitelist", PROTOCOL_WHITELIST, "-format_whitelist", FORMAT_WHITELIST]

#: Environment names a child process must not inherit.
SECRET_ENV = ("MOONPIE_WORKER_TOKEN",)


def child_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    """This process's environment minus the worker token (for ffmpeg, ffprobe, Blender and other helpers)."""
    env = {k: v for k, v in os.environ.items() if k not in SECRET_ENV}
    if extra:
        env.update(extra)
    return env


def guard(cmd: list[str]) -> list[str]:
    """`cmd` (an ffmpeg or ffprobe command line) with INPUT_GUARD before every `-i` (ffprobe: before the input)."""
    out: list[str] = []
    program = Path(str(cmd[0])).name if cmd else ""
    for index, arg in enumerate(cmd):
        if arg == "-i" and index + 1 < len(cmd):
            out += INPUT_GUARD
        out.append(arg)
    if program.startswith("ffprobe") and "-i" not in cmd and len(cmd) > 1:
        # ffprobe takes the input as its last positional argument.
        out = out[:-1] + INPUT_GUARD + out[-1:]
    return out


def _ascii(data: bytes, start: int, end: int) -> str:
    return data[start:end].decode("latin-1")


_MPEG_BITRATES = {
    # (version is MPEG-1, layer) -> kbit/s by index
    (True, 1): [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
    (True, 2): [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
    (True, 3): [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
    (False, 1): [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
    (False, 2): [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
    (False, 3): [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
}
_MPEG_RATES = {3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000]}


def mpeg_frame_length(data: bytes, offset: int) -> int | None:
    """Length of the MPEG audio frame whose header is at `offset`; 0 for a valid free-format header; None if invalid."""
    if offset + 4 > len(data):
        return None
    b1, b2 = data[offset + 1], data[offset + 2]
    if data[offset] != 0xFF or (b1 & 0xE0) != 0xE0:
        return None
    version = (b1 >> 3) & 3
    layer_bits = (b1 >> 1) & 3
    bitrate_index = b2 >> 4
    rate_index = (b2 >> 2) & 3
    if version == 1 or layer_bits == 0 or bitrate_index == 15 or rate_index == 3:
        return None
    layer = 4 - layer_bits
    mpeg1 = version == 3
    bitrate = _MPEG_BITRATES[(mpeg1, layer)][bitrate_index] * 1000
    rate = _MPEG_RATES[version][rate_index]
    padding = (b2 >> 1) & 1
    if bitrate == 0:
        return 0
    if layer == 1:
        return (12 * bitrate // rate + padding) * 4
    if layer == 3 and not mpeg1:
        return 72 * bitrate // rate + padding
    return 144 * bitrate // rate + padding


def is_mp3(data: bytes) -> bool:
    """An MPEG audio stream: optional ID3v2 tag(s), then a valid frame header (not "ID3" followed by anything)."""
    offset = 0
    while _ascii(data, offset, offset + 3) == "ID3" and offset + 10 <= len(data):
        size = 0
        for b in data[offset + 6:offset + 10]:
            if b & 0x80:
                return False
            size = (size << 7) | b
        offset += 10 + size + (10 if data[offset + 5] & 0x10 else 0)
    # Some encoders pad after the tag.
    limit = min(len(data), offset + 4096)
    while offset < limit and data[offset] == 0:
        offset += 1
    return mpeg_frame_length(data, offset) is not None


def is_adts(data: bytes) -> bool:
    return len(data) >= 7 and data[0] == 0xFF and (data[1] & 0xF6) == 0xF0


def sniff(data: bytes) -> tuple[str, str] | None:
    """(family, ffmpeg demuxer) from the first bytes, or None: never from a file name or a declared type."""
    if len(data) < 12:
        return None
    if data[0] == 0x89 and _ascii(data, 1, 4) == "PNG":
        return "image", "png_pipe"
    if data[:3] == b"\xff\xd8\xff":
        return "image", "jpeg_pipe"
    if _ascii(data, 0, 4) == "RIFF" and _ascii(data, 8, 12) == "WEBP":
        return "image", "webp_pipe"
    if _ascii(data, 0, 4) == "GIF8":
        return "image", "gif"
    if _ascii(data, 0, 2) == "BM":
        return "image", "bmp_pipe"
    if data[:4] in (b"II*\0", b"MM\0*"):
        return "image", "tiff_pipe"
    if _ascii(data, 0, 4) == "RIFF" and _ascii(data, 8, 12) == "WAVE":
        return "audio", "wav"
    if _ascii(data, 0, 4) == "fLaC":
        return "audio", "flac"
    if _ascii(data, 0, 4) == "OggS":
        return "audio", "ogg"
    if _ascii(data, 4, 8) == "ftyp":
        return ("audio" if _ascii(data, 8, 12) == "M4A " else "video"), "mov"
    if data[:4] == b"\x1a\x45\xdf\xa3":
        return "video", "matroska"
    if is_adts(data):
        return "audio", "aac"
    if is_mp3(data):
        return "audio", "mp3"
    return None


def input_format(data: bytes, families: tuple[str, ...] = ("audio", "video")) -> list[str] | None:
    """`["-f", <demuxer>]` for bytes of one of `families`; None when they are not a known media file."""
    kind = sniff(data)
    if kind is None or kind[0] not in families:
        return None
    return ["-f", kind[1]]


def file_input_format(path: str | os.PathLike, families: tuple[str, ...] = ("audio", "video", "image")) -> list[str] | None:
    """input_format() of a file on disk (reads enough of its head to get past an ID3 tag)."""
    with open(path, "rb") as f:
        head = f.read(16)
        if head[:3] == b"ID3":
            f.seek(0)
            head = f.read(8 * 1024 * 1024)
        else:
            head += f.read(64 * 1024)
    return input_format(head, families)


def decode_audio_file(path: str | os.PathLike, timeout: float = 300) -> tuple[Any, int]:
    """A file libsndfile cannot read (M4A, WebM, ...) -> (float32 array (frames, channels), rate), through a guarded
    ffmpeg with the demuxer taken from the first bytes. Stands in for librosa/audioread, whose ffmpeg backend lets
    ffmpeg probe the file (and so follow a playlist). Raises ValueError when the file is not readable audio."""
    import json
    import subprocess

    import numpy as np

    demuxer = file_input_format(path, ("audio", "video"))
    if demuxer is None:
        raise ValueError("not a known audio or video file")
    probe = subprocess.run(guard(["ffprobe", "-v", "error", *demuxer, "-select_streams", "a:0", "-show_entries",
                                  "stream=channels,sample_rate", "-of", "json", str(path)]),
                           capture_output=True, text=True, timeout=60, env=child_env())
    try:
        stream = json.loads(probe.stdout)["streams"][0]
        channels, rate = int(stream["channels"]), int(stream["sample_rate"])
    except (ValueError, KeyError, IndexError, TypeError) as exc:
        raise ValueError("no audio stream") from exc
    if not (1 <= channels <= 8 and 1000 <= rate <= 384000):
        raise ValueError("unsupported audio layout")
    r = subprocess.run(guard(["ffmpeg", "-v", "error", "-nostdin", *demuxer, "-i", str(path), "-vn", "-f", "f32le",
                              "-ac", str(channels), "-ar", str(rate), "pipe:1"]),
                       capture_output=True, timeout=timeout, env=child_env())
    if r.returncode or not r.stdout:
        raise ValueError("ffmpeg could not decode it")
    data = np.frombuffer(r.stdout[: len(r.stdout) // (4 * channels) * 4 * channels], dtype=np.float32)
    return data.reshape(-1, channels).copy(), rate
