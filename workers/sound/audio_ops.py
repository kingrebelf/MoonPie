"""CPU-side audio operations of the legacy Sound API (sfx_api.py): the ffmpeg export `render`, `clip` and `peaks`.

They work on a "master": the 24-bit PCM WAV both engines store (MOSS: mono 48 kHz, Stable Audio 3: stereo 44.1 kHz), so
they run in a process that never loaded a model. Only numpy, soundfile and the ffmpeg binary are needed.

Ported 1:1 from the legacy ai3d/sfx/sfx_api.py:
  write_wav       :148-150
  safe_filename   :396-398
  render          :401-444   (filter order, codecs, 120 s timeout, error text)
  clip_sound      :600-641
  get_peaks       :644-654
"""
from __future__ import annotations

import os
import subprocess
import sys
import uuid
from pathlib import Path
from typing import Any, Callable

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))
from moonpie_worker.media import INPUT_GUARD, child_env, file_input_format  # noqa: E402

FORMATS = {"wav": "audio/wav", "flac": "audio/flac", "mp3": "audio/mpeg", "ogg": "audio/ogg"}
CODECS = {"wav": ["-c:a", "pcm_s24le"], "flac": ["-c:a", "flac"], "mp3": ["-c:a", "libmp3lame", "-q:a", "0"],
          "ogg": ["-c:a", "libvorbis", "-q:a", "8"]}
FFMPEG_TIMEOUT_S = 120


class AudioOpError(Exception):
    """A user-facing failure; `status` is the HTTP status the legacy API answered with."""

    def __init__(self, message: str, status: int = 422, field: str | None = None):
        super().__init__(message)
        self.message = message
        self.status = status
        self.field = field


def write_wav(path: Path, samples, rate: int) -> None:
    """24-bit PCM WAV; samples are (n,) for mono or (n, channels). Written to a temp name, then renamed."""
    import numpy as np
    import soundfile as sf
    path = Path(path)
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.part")
    try:
        sf.write(str(tmp), np.clip(samples, -1.0, 1.0), rate, subtype="PCM_24", format="WAV")
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def master_info(path: Path) -> dict[str, Any]:
    """What the legacy job record held about a master: sample_rate, channels and duration rounded to 2 decimals."""
    import soundfile as sf
    try:
        info = sf.info(str(path))
    except Exception as exc:  # noqa: BLE001 - libsndfile raises several types
        raise AudioOpError("source is not a readable audio file", 422, "source") from exc
    return {"sample_rate": int(info.samplerate), "channels": int(info.channels), "frames": int(info.frames),
            "duration": round(info.frames / info.samplerate, 2)}


def safe_filename(name: str | None) -> str:
    cleaned = "".join("_" if (c in '\\/:*?"<>|' or ord(c) < 32) else c for c in (name or "").strip()).strip(" .")
    return cleaned[:80]


def build_export_args(source: Path, out: Path, opts: dict[str, Any], duration: float) -> list[str]:
    """The exact ffmpeg command line of the legacy `render` (sfx_api.py:407-437).

    `duration` is the job record's duration: round(frames / rate, 2), NOT the exact length. The legacy code compared
    trims against that rounded figure, so it is kept to produce the same atrim arguments.
    """
    fmt = opts.get("format", "wav")
    if fmt not in FORMATS:
        raise AudioOpError("Format must be wav, flac, mp3 or ogg", 422, "format")
    duration = float(duration or 0)
    trim_end = opts.get("trim_end")
    trim_start = float(opts.get("trim_start") or 0.0)
    end = min(trim_end, duration) if trim_end else duration
    start = min(trim_start, max(0.0, end - 0.05))
    length = max(0.05, end - start)
    filters = []
    if start > 0 or end < duration:
        filters.append(f"atrim=start={start:.3f}:end={end:.3f},asetpts=PTS-STARTPTS")
    gain_db = opts.get("gain_db") or 0.0
    if gain_db:
        filters.append(f"volume={gain_db}dB")
    fade_in = opts.get("fade_in") or 0.0
    if fade_in:
        filters.append(f"afade=t=in:st=0:d={min(fade_in, length):.3f}")
    fade_out = opts.get("fade_out") or 0.0
    if fade_out:
        d = min(fade_out, length)
        filters.append(f"afade=t=out:st={max(0.0, length - d):.3f}:d={d:.3f}")
    if opts.get("normalize"):
        filters.append("dynaudnorm=f=150:g=3:p=0.95")
    # The demuxer comes from the first bytes (masters are WAV) and only local files may be opened.
    demuxer = file_input_format(source, ("audio",)) if Path(source).is_file() else ["-f", "wav"]
    if demuxer is None:
        raise AudioOpError("Audio file could not be read", 422, "source")
    args = ["ffmpeg", "-v", "error", "-y", *INPUT_GUARD, *demuxer, "-i", str(source)]
    if filters:
        args += ["-af", ",".join(filters)]
    if opts.get("sample_rate"):
        args += ["-ar", str(int(opts["sample_rate"]))]
    channels = "stereo" if opts.get("stereo") else opts.get("channels", "auto")
    if channels == "mono":
        args += ["-ac", "1"]
    elif channels == "stereo":
        args += ["-ac", "2"]
    return args + CODECS[fmt] + [str(out)]


def export(source: Path, target: Path, opts: dict[str, Any], on_process: Callable[[Any], None] | None = None) -> dict[str, Any]:
    """Run the legacy export. `target` must end in .<format>. on_process(proc) lets the caller kill ffmpeg on cancel."""
    fmt = opts.get("format", "wav")
    if fmt not in FORMATS:
        raise AudioOpError("Format must be wav, flac, mp3 or ogg", 422, "format")
    source, target = Path(source), Path(target)
    if not source.is_file():
        raise AudioOpError("Audio file is gone", 404, "source")
    info = master_info(source)
    # ffmpeg picks the muxer from the extension, so the temp file keeps it (legacy: .render-<hex>.<fmt>).
    tmp = target.with_name(f".render-{uuid.uuid4().hex}.{fmt}")
    args = build_export_args(source, tmp, opts, info["duration"])
    try:
        proc = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                env=child_env())
        if on_process is not None:
            on_process(proc)
        try:
            _, stderr = proc.communicate(timeout=FFMPEG_TIMEOUT_S)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.communicate()
            raise AudioOpError(f"ffmpeg failed: timed out after {FFMPEG_TIMEOUT_S} s", 500)
        if proc.returncode != 0:
            raise AudioOpError(f"ffmpeg failed: {stderr.decode(errors='replace')[:200]}", 500)
        os.replace(tmp, target)
    finally:
        tmp.unlink(missing_ok=True)
    stem = safe_filename(opts.get("filename"))
    result: dict[str, Any] = {"format": fmt, "mime": FORMATS[fmt], "bytes": target.stat().st_size,
                              "filename": f"{stem}.{fmt}" if stem else None,
                              "source_sample_rate": info["sample_rate"], "source_channels": info["channels"],
                              "source_duration": info["duration"], "ffmpeg_args": args[:-1] + [target.name]}
    try:
        import soundfile as sf
        out = sf.info(str(target))
        result.update(sample_rate=int(out.samplerate), channels=int(out.channels),
                      duration=round(out.frames / out.samplerate, 2))
    except Exception:  # noqa: BLE001 - older libsndfile builds cannot read mp3; the file itself is fine
        result.update(sample_rate=int(opts["sample_rate"]) if opts.get("sample_rate") else info["sample_rate"],
                      channels=None, duration=None)
    return result


def clip(source: Path, target: Path, mode: str, start: float, end: float, fade_in: float = 0.0,
         fade_out: float = 0.01, gain_db: float = 0.0) -> dict[str, Any]:
    """Save a cut of a master as a new 24-bit WAV (sfx_api.py:607-634). keep: only start..end; remove: cut it out and
    join the rest with a 10 ms crossfade. `gain_db` (Moon-Pie addition, for the Studio's trim and fade editor) changes
    the volume before the fades; the result is limited to +-1 like every master."""
    import numpy as np
    import soundfile as sf
    source = Path(source)
    if not source.is_file():
        raise AudioOpError("This sound is not ready yet", 409, "source")
    try:
        samples, rate = sf.read(str(source), dtype="float64", always_2d=True)
    except Exception as exc:  # noqa: BLE001
        raise AudioOpError("source is not a readable audio file", 422, "source") from exc
    total = len(samples)
    a = int(round(max(0.0, min(start, end)) * rate))
    b = min(total, int(round(max(start, end) * rate)))
    if b - a < int(0.02 * rate):
        raise AudioOpError("The selection is too short", 422)
    if mode == "keep":
        out = samples[a:b].copy()
    elif mode == "remove":
        before, after = samples[:a], samples[b:]
        if len(before) + len(after) < int(0.02 * rate):
            raise AudioOpError("Nothing would be left", 422)
        join = min(int(0.01 * rate), len(before), len(after))  # 10 ms crossfade hides the splice
        if join:
            ramp = np.linspace(0.0, 1.0, join)[:, None]
            mixed = before[-join:] * (1 - ramp) + after[:join] * ramp
            out = np.concatenate([before[:-join], mixed, after[join:]])
        else:
            out = np.concatenate([before, after])
    else:
        raise AudioOpError("mode must be keep or remove", 422, "mode")
    if gain_db:
        out *= 10.0 ** (float(gain_db) / 20.0)
    n_in, n_out = min(int(fade_in * rate), len(out)), min(int(fade_out * rate), len(out))
    if n_in:
        out[:n_in] *= np.linspace(0.0, 1.0, n_in)[:, None]
    if n_out:
        out[-n_out:] *= np.linspace(1.0, 0.0, n_out)[:, None]
    write_wav(Path(target), out, int(rate))
    duration = round(len(out) / rate, 2)
    return {"sample_rate": int(rate), "channels": int(out.shape[1]), "duration": duration, "seconds": duration,
            "clip": {"mode": mode, "start": start, "end": end, **({"gain_db": gain_db} if gain_db else {})}}


def peaks(source: Path, points: int = 600) -> dict[str, Any]:
    """Waveform overview (sfx_api.py:650-654): `points` is clamped to 50..2000, values are per-chunk absolute peaks."""
    import numpy as np
    import soundfile as sf
    source = Path(source)
    if not source.is_file():
        raise AudioOpError("This sound is not ready yet", 409, "source")
    try:
        values, rate = sf.read(str(source), dtype="float32", always_2d=True)
    except Exception as exc:  # noqa: BLE001
        raise AudioOpError("source is not a readable audio file", 422, "source") from exc
    duration = round(len(values) / rate, 2)
    values = np.abs(values).max(axis=1)
    points = max(50, min(int(points), 2000))
    chunks = np.array_split(values, points)
    return {"duration": duration, "peaks": [round(float(np.abs(c).max()) if len(c) else 0.0, 4) for c in chunks],
            "points": points, "sample_rate": int(rate)}
