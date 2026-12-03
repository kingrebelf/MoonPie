"""ffmpeg / OpenCV helpers: probe, normalise, audio, silences, the driving video of a timeline, mux and join."""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path
from typing import Callable, Iterable, Sequence

from moonpie_worker.media import FORMAT_WHITELIST, PROTOCOL_WHITELIST, child_env, file_input_format, guard

from .plan import FPS, Piece

FFMPEG = os.environ.get("MOONPIE_FFMPEG", "ffmpeg")
FFPROBE = os.environ.get("MOONPIE_FFPROBE", "ffprobe")
THREADS = os.environ.get("MOONPIE_AVATAR_FFMPEG_THREADS", "8")


class MediaError(RuntimeError):
    pass


#: The one demuxer list of our own concat listings (`concat`): the parts it names are files this worker made.
CONCAT_GUARD = ["-protocol_whitelist", PROTOCOL_WHITELIST, "-format_whitelist", "concat," + FORMAT_WHITELIST]


def _sniffed(path: str) -> list[str]:
    try:
        fmt = file_input_format(path)
    except OSError as exc:
        raise MediaError(f"{Path(path).name} could not be read") from exc
    if fmt is None:
        raise MediaError(f"{Path(path).name} is not a supported audio, video or picture file")
    return fmt


def guarded(args: Sequence[str]) -> list[str]:
    """An ffmpeg/ffprobe command line made safe for user files (docs/SECURITY.md, "ffmpeg on user data"): every file
    input without its own `-f` gets the demuxer its first bytes show (refused when they show none), then the protocol
    and demuxer whitelists go before every input. A command that sets `-format_whitelist` itself (the concat listing)
    keeps it. Other programs pass unchanged."""
    cmd = [str(a) for a in args]
    program = Path(cmd[0]).name if cmd else ""
    if not program.startswith(("ffmpeg", "ffprobe")):
        return cmd
    out: list[str] = []
    since_input = 0  # where the options of the next input start
    for index, arg in enumerate(cmd):
        if arg == "-i" and index + 1 < len(cmd) and index > 0 and cmd[index - 1] != "-i":
            target = cmd[index + 1]
            has_format = "-f" in cmd[since_input:index]
            if not has_format and target not in ("-", "pipe:", "pipe:0") and not target.startswith(("pipe:", "fd:")):
                out += _sniffed(target)
        out.append(arg)
        if index > 0 and cmd[index - 1] == "-i":
            since_input = index + 1
    if program.startswith("ffprobe") and "-i" not in cmd and len(cmd) > 1 and "-f" not in cmd:
        out = out[:-1] + _sniffed(out[-1]) + out[-1:]
    return out if "-format_whitelist" in out else guard(out)


def run(args: Sequence[str], timeout: float = 3600, cancelled: Callable[[], bool] | None = None) -> str:
    """Run ffmpeg/ffprobe (guarded, without the worker token); raise MediaError with the last stderr line on failure.
    Killed when `cancelled()`."""
    proc = subprocess.Popen(guarded(args), stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL, text=True,
                            env=child_env())
    try:
        if cancelled is None:
            out, err = proc.communicate(timeout=timeout)
        else:
            waited = 0.0
            while True:
                try:
                    out, err = proc.communicate(timeout=1.0)
                    break
                except subprocess.TimeoutExpired:
                    waited += 1.0
                    if cancelled() or waited > timeout:
                        proc.kill()
                        proc.communicate()
                        raise MediaError("cancelled" if cancelled() else "ffmpeg took too long")
    except subprocess.TimeoutExpired as exc:
        proc.kill()
        proc.communicate()
        raise MediaError("ffmpeg took too long") from exc
    if proc.returncode != 0:
        lines = [line for line in (err or "").strip().splitlines() if line.strip()]
        raise MediaError(lines[-1] if lines else f"{args[0]} failed ({proc.returncode})")
    return out + (err or "")


def probe(path: str | Path) -> dict:
    out = run([FFPROBE, "-v", "error", "-print_format", "json", "-show_streams", "-show_format", str(path)], timeout=60)
    data = json.loads(out[: out.rfind("}") + 1])
    video = next((s for s in data.get("streams", []) if s.get("codec_type") == "video"), None)
    audio = next((s for s in data.get("streams", []) if s.get("codec_type") == "audio"), None)
    fps = 0.0
    if video:
        rate = video.get("avg_frame_rate") or video.get("r_frame_rate") or "0/1"
        num, _, den = rate.partition("/")
        try:
            fps = float(num) / float(den or 1) if float(den or 1) else 0.0
        except ValueError:
            fps = 0.0
    duration = float(data.get("format", {}).get("duration") or (video or audio or {}).get("duration") or 0.0)
    rotation = 0
    if video:
        for side in video.get("side_data_list", []) or []:
            if "rotation" in side:
                rotation = int(side["rotation"])
        rotation = int((video.get("tags") or {}).get("rotate", rotation))
    width, height = (int(video["width"]), int(video["height"])) if video else (0, 0)
    if abs(rotation) in (90, 270):
        width, height = height, width
    return {"width": width, "height": height, "fps": fps, "duration": duration, "has_video": video is not None,
            "has_audio": audio is not None, "codec": (video or {}).get("codec_name"), "audio_codec": (audio or {}).get("codec_name")}


def mean_volume(path: str | Path) -> float | None:
    """Mean volume of the audio track in dBFS, or None when there is no audio."""
    try:
        out = run([FFMPEG, "-hide_banner", "-nostdin", "-i", str(path), "-vn", "-af", "volumedetect", "-f", "null", "-"], timeout=600)
    except MediaError:
        return None
    match = re.search(r"mean_volume:\s*(-?[\d.]+) dB", out)
    return float(match.group(1)) if match else None


def silences(path: str | Path, noise_db: float = -35.0, min_s: float = 0.25) -> list[tuple[float, float]]:
    out = run([FFMPEG, "-hide_banner", "-nostdin", "-i", str(path), "-af", f"silencedetect=noise={noise_db}dB:d={min_s}", "-f", "null", "-"], timeout=600)
    starts = [float(x) for x in re.findall(r"silence_start: (-?[\d.]+)", out)]
    ends = [float(x) for x in re.findall(r"silence_end: (-?[\d.]+)", out)]
    return [(max(0.0, a), b) for a, b in zip(starts, ends)]


def normalize_clip(src: str | Path, dst: str | Path, max_side: int = 1920, fps: int = FPS,
                   cancelled: Callable[[], bool] | None = None) -> None:
    """Constant 25 fps, even size, long side at most `max_side`, H.264 (CRF 14) + AAC; rotation applied."""
    vf = (f"scale='if(gt(iw,ih),min({max_side},iw),-2)':'if(gt(iw,ih),-2,min({max_side},ih))':flags=lanczos,"
          f"fps={fps},format=yuv420p")
    run([FFMPEG, "-y", "-v", "error", "-nostdin", "-i", str(src), "-vf", vf, "-c:v", "libx264", "-preset", "fast", "-crf", "14",
         "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "1", "-movflags", "+faststart", "-threads", THREADS, str(dst)],
        cancelled=cancelled)


def extract_audio(src: str | Path, dst: str | Path, sr: int = 16000, start: float | None = None, end: float | None = None) -> None:
    args = [FFMPEG, "-y", "-v", "error", "-nostdin"]
    if start is not None:
        args += ["-ss", f"{start:.3f}"]
    args += ["-i", str(src)]
    if end is not None:
        args += ["-t", f"{(end - (start or 0.0)):.3f}"]
    args += ["-vn", "-ac", "1", "-ar", str(sr), "-c:a", "pcm_s16le", str(dst)]
    run(args)


def audio_seconds(path: str | Path) -> float:
    return float(probe(path)["duration"])


def mux(video: str | Path, audio: str | Path, dst: str | Path, crf: int = 16, fps: float | None = None,
        cancelled: Callable[[], bool] | None = None) -> None:
    """Video + audio, cut to the shorter (the audio decides the length), H.264 + AAC, faststart."""
    vf = ["-vf", f"fps={fps}"] if fps else []
    run([FFMPEG, "-y", "-v", "error", "-nostdin", "-i", str(video), "-i", str(audio), "-map", "0:v:0", "-map", "1:a:0",
         *vf, "-c:v", "libx264", "-preset", "medium", "-crf", str(crf), "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k",
         "-shortest", "-movflags", "+faststart", "-threads", THREADS, str(dst)], cancelled=cancelled)


def concat(parts: Sequence[str | Path], dst: str | Path, cancelled: Callable[[], bool] | None = None) -> None:
    """Join clips of the same size and frame rate (re-encoded, so the joins are exact)."""
    if len(parts) == 1:
        shutil.copyfile(parts[0], dst)
        return
    listing = Path(dst).with_suffix(".txt")
    listing.write_text("".join(f"file '{Path(p).resolve()}'\n" for p in parts), encoding="utf-8")
    try:
        run([FFMPEG, "-y", "-v", "error", "-nostdin", *CONCAT_GUARD, "-f", "concat", "-safe", "0", "-i", str(listing), "-c:v", "libx264",
             "-preset", "medium", "-crf", "14", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart",
             "-threads", THREADS, str(dst)], cancelled=cancelled)
    finally:
        listing.unlink(missing_ok=True)


def poster(src: str | Path, dst: str | Path, at: float = 0.0) -> None:
    run([FFMPEG, "-y", "-v", "error", "-nostdin", "-ss", f"{at:.3f}", "-i", str(src), "-frames:v", "1", "-q:v", "3", str(dst)], timeout=120)


class FrameWriter:
    """Raw BGR frames into an H.264 file through an ffmpeg pipe."""

    def __init__(self, path: str | Path, width: int, height: int, fps: float = FPS, crf: int = 14, audio: str | Path | None = None):
        args = [FFMPEG, "-y", "-v", "error", "-nostdin", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{width}x{height}",
                "-r", str(fps), "-i", "-"]
        if audio:
            args += ["-i", str(audio), "-map", "0:v:0", "-map", "1:a:0", "-c:a", "aac", "-b:a", "192k", "-shortest"]
        args += ["-c:v", "libx264", "-preset", "medium", "-crf", str(crf), "-pix_fmt", "yuv420p", "-movflags", "+faststart",
                 "-threads", THREADS, str(path)]
        self.proc = subprocess.Popen(guarded(args), stdin=subprocess.PIPE, stderr=subprocess.PIPE, env=child_env())
        self.size = (width, height)
        self.count = 0

    def write(self, frame) -> None:
        if frame.shape[1] != self.size[0] or frame.shape[0] != self.size[1]:
            raise MediaError(f"frame size {frame.shape[1]}x{frame.shape[0]} != {self.size[0]}x{self.size[1]}")
        assert self.proc.stdin is not None
        self.proc.stdin.write(frame.tobytes())
        self.count += 1

    def close(self) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.close()
        err = self.proc.stderr.read().decode(errors="replace") if self.proc.stderr else ""
        if self.proc.wait() != 0:
            raise MediaError(err.strip().splitlines()[-1] if err.strip() else "ffmpeg failed")

    def abort(self) -> None:
        try:
            self.proc.kill()
        finally:
            self.proc.wait()


def read_frames(path: str | Path, start: int, end: int):
    """Frames [start, end) of a constant-frame-rate clip as BGR arrays."""
    import cv2
    cap = cv2.VideoCapture(str(path))
    cap.set(cv2.CAP_PROP_POS_FRAMES, start)
    frames = []
    for _ in range(end - start):
        ok, frame = cap.read()
        if not ok:
            break
        frames.append(frame)
    cap.release()
    if not frames:
        raise MediaError(f"no frames read from {Path(path).name} at {start}")
    while len(frames) < end - start:  # a clip a frame shorter than its index said: hold the last frame
        frames.append(frames[-1])
    return frames


def write_timeline(pieces: Iterable[Piece], clips: dict[str, str], dst: str | Path, size: tuple[int, int] | None = None,
                   fps: float = FPS, cancelled: Callable[[], bool] | None = None,
                   transform: Callable | None = None) -> int:
    """Render a driving timeline (plan.driving_timeline) to a silent video; cross-fades blend the overlapping frames.

    `transform(frame) -> frame` crops/scales each frame (framing). Returns the number of frames written.
    """
    import cv2
    writer: FrameWriter | None = None
    tail: list = []  # the last frames written to the buffer, kept back for the next piece's fade-in
    written = 0
    try:
        for piece in pieces:
            if cancelled and cancelled():
                raise MediaError("cancelled")
            frames = read_frames(clips[piece.clip], piece.start, piece.end)
            if piece.reverse:
                frames.reverse()
            if transform is not None:
                frames = [transform(f) for f in frames]
            if writer is None:
                h, w = frames[0].shape[:2]
                if size:
                    w, h = size
                writer = FrameWriter(dst, w, h, fps)
            if size:
                frames = [f if (f.shape[1], f.shape[0]) == size else cv2.resize(f, size, interpolation=cv2.INTER_AREA) for f in frames]
            fade = min(piece.fade_in, len(tail), len(frames))
            if fade:
                # Blend the held-back tail of the previous piece into the head of this one.
                for i in range(fade):
                    a = (i + 1) / (fade + 1)
                    frames[i] = cv2.addWeighted(tail[len(tail) - fade + i], 1 - a, frames[i], a, 0)
                for f in tail[: len(tail) - fade]:
                    writer.write(f)
                    written += 1
            else:
                for f in tail:
                    writer.write(f)
                    written += 1
            hold = min(8, len(frames))
            for f in frames[: len(frames) - hold]:
                writer.write(f)
                written += 1
            tail = frames[len(frames) - hold:]
        if writer is not None:
            for f in tail:
                writer.write(f)
                written += 1
            writer.close()
            writer = None
    except BaseException:
        if writer is not None:
            writer.abort()
        raise
    return written


def compose_parts(parts: Sequence[tuple[str, float, float]], dst: str | Path, total: float, sr: int = 16000) -> None:
    """Lay audio files on one timeline: (path, start seconds, tempo factor) each; mono WAV at `sr`, `total` long."""
    import numpy as np
    import soundfile as sf
    buf = np.zeros(int(round(total * sr)) + sr // 10, dtype=np.float32)
    for path, start, speed in parts:
        tempo = ["-af", f"atempo={speed:.4f}"] if abs(speed - 1.0) > 1e-3 else []
        raw = run_bytes([FFMPEG, "-v", "error", "-nostdin", "-i", str(path), *tempo, "-ac", "1", "-ar", str(sr), "-f", "f32le", "-"])
        clip = np.frombuffer(raw, dtype=np.float32)
        at = int(round(start * sr))
        end = min(len(buf), at + len(clip))
        if end > at:
            buf[at:end] += clip[: end - at]
    peak = float(np.abs(buf).max()) if len(buf) else 0.0
    if peak > 0.99:
        buf *= 0.99 / peak
    sf.write(str(dst), buf, sr, subtype="PCM_16")


def run_bytes(args: Sequence[str], timeout: float = 600) -> bytes:
    proc = subprocess.run(guarded(args), stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL, timeout=timeout,
                          env=child_env())
    if proc.returncode != 0:
        lines = [line for line in proc.stderr.decode(errors="replace").strip().splitlines() if line.strip()]
        raise MediaError(lines[-1] if lines else "ffmpeg failed")
    return proc.stdout
