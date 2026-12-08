#!/usr/bin/env python3
"""Moon-Pie worker `music-ace` (acestep.cpp variant): ACE-Step 1.5 songs through acestep.cpp's `ace-server`.

A drop-in for workers/music-ace on GPUs the PyTorch XL worker cannot use (8 GB Maxwell Tesla M10). Same worker id,
same ops (`generate`, `edit`), same job schemas, same outputs (`audio.wav`, 24-bit PCM stereo 48 kHz) and the same
result metadata keys, so `POST /v1/music`, `/v1/music/edit` and the Studio's music pages work unchanged.

This worker does not run the model itself. It is an adapter, like workers/openjev:

- `load()` starts `ace-server` (GGUF: turbo Q8 DiT, 5Hz LM 1.7B Q8, Qwen3 embedding, VAE) as a child process on the
  GPU the pool chose (`CUDA_VISIBLE_DEVICES` is inherited, `CUDA_DEVICE_ORDER=PCI_BUS_ID` forced), on a free
  loopback port, waits for its `/health`, then warms it up with a 10 s song so every module is resident.
- `run()` maps the job spec onto ace-server's asynchronous API (`POST /lm`, `POST /synth`, poll `GET /job`), turns
  the server's own log lines (its stderr, read by this process) into progress events, and writes `audio.wav` with
  ffmpeg (peak -1 dBFS, 24-bit). Cancel = ace-server's own job cancel.
- `unload()` stops the child and waits until nvidia-smi shows its memory gone.

Standard library only (plus moonpie_worker's starlette + uvicorn): no torch, no numpy. VRAM figures come from
nvidia-smi. See README.md for the mapping and for what the original worker does that this one cannot.
"""
from __future__ import annotations

import http.client
import json
import logging
import math
import os
import random
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from collections import deque
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))

from moonpie_worker import Cancelled, Check, JobError, SpecError, Worker, main  # noqa: E402
from moonpie_worker import media, sysutil  # noqa: E402
from moonpie_worker.errors import OutOfMemory  # noqa: E402

log = logging.getLogger("moonpie.music-acecpp")


def _env_float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, "") or default)
    except ValueError:
        return default


# ---------------------------------------------------------------------------------------------------------- settings
ACE_SERVER = os.environ.get("ACECPP_SERVER", "/data/acestep.cpp/build/ace-server")
ACE_MODELS = os.environ.get("ACECPP_MODELS", "/data/bench-m10/models/music-server")
ACE_CODEC = os.environ.get("ACECPP_CODEC") or str(Path(ACE_SERVER).with_name("neural-codec"))
ACE_SOURCE = os.environ.get("ACECPP_SOURCE", "/data/acestep.cpp")  # only for the self-check's Maxwell patch check
# Config A' of /data/bench-m10/music/REPORT.md: everything resident, small VAE tiles (the default tile runs out of
# memory next to the resident models on 8 GB). ACECPP_ARGS replaces this list (shell words).
DEFAULT_ARGS = ["--max-seq", "4096", "--keep-loaded", "--vae-chunk", "320", "--vae-overlap", "64"]
MAX_SEQ = int(_env_float("ACECPP_MAX_SEQ", 4096))
# Longest song made (seconds). Longer requests are clamped (generate) or refused (edit). See README "Length".
MAX_SECONDS = _env_float("ACECPP_MAX_SECONDS", 240.0)
MIN_SECONDS = 10.0
STOP_GRACE_S = _env_float("ACECPP_STOP_GRACE_S", 15.0)
POLL_S = 0.25
VAE_TILE_S = _env_float("ACECPP_VAE_TILE_S", 3.8)  # progress estimate only

ENGINE = {"id": "ace", "label": "ACE-Step 1.5 turbo (acestep.cpp)", "license": "MIT", "max_seconds": int(MAX_SECONDS),
          "sample_rate": 48000, "channels": 2}
LICENSE_NOTE = "MIT. Songs you make may be used commercially."
TURBO = {"steps": 8, "shift": 3.0, "guidance_scale": 1.0}
LYRICS_LANGUAGE = os.environ.get("MUSIC_ACE_LYRICS_LANGUAGE", "en")
MAX_REFERENCE_BYTES = 64 * 1024 * 1024
MAX_SOURCE_BYTES = 256 * 1024 * 1024
REFERENCE_SECONDS = 30.0   # the reference is cut to its middle 30 s (the VAE encodes all of it)
PEAK_DBFS = -1.0
SILENT_DBFS = -60.0        # a take whose peak stays below this is reported as failed, not delivered
EDIT_MIN_REGION = 1.0
EXTEND_DEFAULT_SECONDS = 30.0
_PRIVATE_ENV = ("MOONPIE_WORKER_TOKEN", "MOONPIE_PARENT_PID")


# ---------------------------------------------------------------------------------------------------------- mapping
# Pure functions, the same rules as workers/music-ace/worker.py where the engine allows it.

def lm_cfg_for(style_strength: float) -> float:
    """5Hz-LM CFG scale: 1.5 + s (0.5 -> 2.0 = ACE default)."""
    return round(1.5 + float(style_strength), 3)


def sampling_for(weirdness: float) -> tuple[float, float]:
    """LM (temperature, top_p): 0 -> (0.6, 0.8), 0.5 -> (0.85, 0.9) = ACE defaults, 1 -> (1.1, 1.0)."""
    w = float(weirdness)
    return round(0.6 + 0.5 * w, 3), round(0.8 + 0.2 * w, 3)


_KEY = re.compile(r"^\s*([A-Ga-g])\s*([#b♯♭]?)\s*(major|minor|maj|min|m|M)?\s*$")


def normalize_key(text: str | None) -> str | None:
    if text is None or not text.strip():
        return None
    match = _KEY.match(text.replace("-", " "))
    if not match:
        return None
    note, acc, mode = match.groups()
    acc = {"♯": "#", "♭": "b"}.get(acc, acc)
    mode = "minor" if mode in ("minor", "min", "m") else "major"
    return f"{note.upper()}{acc} {mode}"


_TIME_SIGNATURES = {"2/4": "2", "3/4": "3", "4/4": "4", "6/8": "6", "2": "2", "3": "3", "4": "4", "6": "6"}
_TIME_LABEL = {"2": "2/4", "3": "3/4", "4": "4/4", "6": "6/8"}


def normalize_time_signature(text: str | None) -> str | None:
    if text is None:
        return None
    return _TIME_SIGNATURES.get(text.strip().replace(" ", ""))


def time_signature_label(value: Any) -> str | None:
    if value in (None, "", "N/A"):
        return None
    text = str(value).strip()
    return _TIME_LABEL.get(text, text)


def build_caption(prompt: str, vocal: str, instrumental: bool) -> str:
    caption = prompt.strip()
    if instrumental:
        extra = "instrumental, no vocals"
    elif vocal == "female":
        extra = "female vocals"
    elif vocal == "male":
        extra = "male vocals"
    else:
        extra = ""
    if extra and extra.split(",")[0] not in caption.lower():
        caption = f"{caption}, {extra}" if caption else extra
    return caption


def keep_singer(caption: str, singer: str) -> str:
    """Add back the singer words the LM's rewritten caption dropped (as music-ace does)."""
    singer = (singer or "").strip()
    if not singer:
        return caption
    low = (caption or "").lower()
    missing = [w.strip() for w in singer.split(",") if w.strip() and w.strip().lower() not in low]
    if not missing:
        return caption
    lead = (caption or "").strip().rstrip(".")
    return f"{lead}. Vocals: {', '.join(missing)}." if lead else ", ".join(missing)


def lyric_language(spec: dict[str, Any], instrumental: bool) -> str | None:
    language = spec.get("language")
    return language if isinstance(language, str) and language and not instrumental else None


_STOPWORDS = {
    "en": "the and you i to a my me is in of it on your we that for with all be love are this so can",
    "es": "el la que de y en los mi tu me no es un una por con las se te lo del",
    "fr": "le la les de et je tu un une est que pas des dans mon ma moi toi pour sur",
    "de": "der die das und ich du nicht ein eine ist mit mich dich mein dein wir auf zu",
    "it": "il la che di e non un una per sono mi ti con del io tu ma come",
    "pt": "o a que de e não um uma eu você meu minha com do da em os as se",
    "nl": "de het een en ik je niet van is in op dat mijn met we zijn",
}
_STOP = {lang: set(words.split()) for lang, words in _STOPWORDS.items()}


def guess_language(lyrics: str) -> str | None:
    """A lyric language from the text itself, for jobs with language null. The 5Hz LM's own detection in
    acestep.cpp is unreliable (it answered "ar" for plain English lyrics), and the bench saw it write Czech when
    nothing was pinned, so a language is always passed. Scripts decide first, then stopwords among the Latin-script
    languages; None when unsure (the LM detects it)."""
    text = re.sub(r"\[[^\]]*\]", " ", lyrics or "")
    counts = {"hangul": 0, "kana": 0, "han": 0, "cyrillic": 0, "arabic": 0, "latin": 0}
    for ch in text:
        o = ord(ch)
        if 0xAC00 <= o <= 0xD7AF:
            counts["hangul"] += 1
        elif 0x3040 <= o <= 0x30FF:
            counts["kana"] += 1
        elif 0x4E00 <= o <= 0x9FFF:
            counts["han"] += 1
        elif 0x0400 <= o <= 0x04FF:
            counts["cyrillic"] += 1
        elif 0x0600 <= o <= 0x06FF:
            counts["arabic"] += 1
        elif ch.isalpha() and o < 0x250:
            counts["latin"] += 1
    total = sum(counts.values())
    if total < 10:
        return None
    if counts["hangul"] > 0.3 * total:
        return "ko"
    if counts["kana"] > 0.1 * total:
        return "ja"
    if counts["han"] > 0.3 * total:
        return "zh"
    if counts["cyrillic"] > 0.5 * total:
        return None if re.search(r"[іїєґ]", text.lower()) else "ru"
    if counts["arabic"] > 0.5 * total:
        return "ar"
    if counts["latin"] < 0.8 * total:
        return None
    words = re.findall(r"[a-zà-ÿ']+", text.lower())
    scores = {lang: sum(1 for w in words if w in stop) for lang, stop in _STOP.items()}
    best = max(scores, key=scores.get)
    ranked = sorted(scores.values(), reverse=True)
    if ranked[0] < 2 or ranked[0] < 1.3 * ranked[1]:
        return None
    return best


def est_tokens(text: str) -> int:
    """A deliberately high token estimate for the LM's KV budget (Qwen BPE is ~3.5-4 chars per token in English)."""
    return len(text or "") // 3 + 1


def seconds_budget(caption: str, lyrics: str, write_lyrics: bool) -> float:
    """Longest song whose LM pass fits ace-server's KV cache (--max-seq): prompt + CoT + 5 codes per second + 100
    must stay below it, or ace-server exits (`[LM-Batch] FATAL: kv_len > max_seq`)."""
    prompt = est_tokens(caption) + (700 if write_lyrics else est_tokens(lyrics)) + 400
    return max(0.0, (MAX_SEQ - 256 - prompt - 100) / 5.0)


def build_plan(spec: dict[str, Any], seed: int) -> dict[str, Any]:
    ignored: list[str] = []
    notes: list[str] = []
    instrumental = bool(spec["instrumental"])
    lyrics = spec["lyrics"].strip()
    if instrumental and lyrics:
        ignored.append("lyrics")
    if instrumental and spec["vocal"] != "auto":
        ignored.append("vocal")
    key = normalize_key(spec.get("key"))
    if spec.get("key") and key is None:
        ignored.append("key")
    ts = normalize_time_signature(spec.get("time_signature"))
    if spec.get("time_signature") and ts is None:
        ignored.append("time_signature")
    if spec.get("stems"):
        ignored.append("stems")
    if spec["quality"] == "high":
        # Only the turbo DiT fits next to the LM on 8 GB (the 50-step base/sft DiT would be ~2.5x slower and does not
        # stay resident): both qualities run turbo, 8 steps.
        ignored.append("quality")
    write_lyrics = not instrumental and not lyrics
    caption = build_caption(spec["prompt"], spec["vocal"], instrumental)
    temperature, top_p = sampling_for(spec["weirdness"])
    requested = float(spec["seconds"]) if spec.get("seconds") is not None else None
    budget = seconds_budget(caption, lyrics, write_lyrics)
    limit = min(MAX_SECONDS, math.floor(budget))
    if limit < MIN_SECONDS:
        raise SpecError("The lyrics are too long for this engine (its language model's context holds about "
                        f"{MAX_SEQ} tokens of prompt and song together); shorten them", field="lyrics")
    seconds = requested
    if requested is not None and requested > limit:
        seconds = float(limit)
        notes.append(f"seconds clamped from {requested:g} to {limit:g} (the most this engine makes"
                     + (" with lyrics this long" if limit < MAX_SECONDS else "") + ")")
    language = lyric_language(spec, instrumental)
    guessed = None
    if language is None and lyrics and not instrumental:
        guessed = guess_language(lyrics)
        if guessed:
            language = guessed
            notes.append(f"lyric language {guessed} guessed from the lyrics (language was null)")
    return {
        "quality": spec["quality"], "steps": TURBO["steps"], "shift": TURBO["shift"],
        "guidance_scale": TURBO["guidance_scale"], "lm_cfg_scale": lm_cfg_for(spec["style_strength"]),
        "temperature": temperature, "top_p": top_p, "caption": caption,
        "singer": "" if instrumental else (spec.get("singer") or "").strip(),
        "lyrics": "[Instrumental]" if instrumental else lyrics, "write_lyrics": write_lyrics,
        "instrumental": instrumental, "negative_prompt": spec["negative_prompt"].strip(),
        "seconds": seconds, "seconds_requested": requested, "seconds_limit": float(limit),
        "bpm": spec.get("bpm"), "key": key, "time_signature": ts, "seed": int(seed),
        "ignored": ignored, "notes": notes, "task": "text2music", "language": language,
        "language_guessed": guessed,
    }


def cover_strengths(strength: float) -> tuple[float, float]:
    s = min(1.0, max(0.0, float(strength)))
    return round(1.0 - 0.6 * s, 3), round(0.3 * (1.0 - s), 3)


def edit_region(spec: dict[str, Any], source_seconds: float | None) -> tuple[float | None, float | None, float | None]:
    """(repaint start, repaint end, length of the result). The result may be at most MAX_SECONDS long."""
    mode = spec["mode"]
    if source_seconds is None:
        raise SpecError("The length of the source song could not be read", field="source_audio")
    if mode in ("cover", "repaint") and source_seconds > MAX_SECONDS + 0.5:
        raise SpecError(f"The song is {source_seconds:.0f} s long; this engine edits songs of at most "
                        f"{MAX_SECONDS:.0f} s", field="source_audio")
    if mode == "cover":
        return None, None, source_seconds
    if mode == "repaint":
        start = float(spec.get("start") or 0.0)
        end = spec.get("end")
        end = source_seconds if end is None else min(float(end), source_seconds)
        if start >= source_seconds:
            raise SpecError(f"start is past the end of the song ({source_seconds:.1f} s)", field="start")
        if end - start < EDIT_MIN_REGION:
            raise SpecError(f"The stretch to repaint must be at least {EDIT_MIN_REGION:.0f} s long (end after start)",
                            field="end")
        return round(start, 3), round(end, 3), source_seconds
    extra = float(spec.get("extend_seconds") or EXTEND_DEFAULT_SECONDS)
    total = source_seconds + extra
    if total > MAX_SECONDS + 0.5:
        raise SpecError(f"The extended song would be {total:.0f} s long; this engine makes at most {MAX_SECONDS:.0f} s "
                        f"(add at most {max(0, MAX_SECONDS - source_seconds):.0f} s)", field="extend_seconds")
    if spec.get("extend_side", "end") == "start":
        return -round(extra, 3), 0.0, round(total, 3)
    return round(source_seconds, 3), round(total, 3), round(total, 3)


def build_edit_plan(spec: dict[str, Any], seed: int, source_seconds: float | None) -> dict[str, Any]:
    mode = spec["mode"]
    ignored: list[str] = []
    instrumental = bool(spec["instrumental"])
    lyrics = spec["lyrics"].strip()
    if instrumental and lyrics:
        ignored.append("lyrics")
    if instrumental and spec["vocal"] != "auto":
        ignored.append("vocal")
    key = normalize_key(spec.get("key"))
    if spec.get("key") and key is None:
        ignored.append("key")
    ts = normalize_time_signature(spec.get("time_signature"))
    if spec.get("time_signature") and ts is None:
        ignored.append("time_signature")
    if mode != "repaint":
        ignored += [f for f in ("start", "end") if spec.get(f) is not None]
    if mode != "extend" and spec.get("extend_seconds") is not None:
        ignored.append("extend_seconds")
    if mode != "cover":
        ignored.append("strength")  # ace-server has no repaint strength (ACE's repaint_mode / repaint_strength)
    if spec["quality"] == "high":
        ignored.append("quality")
    start, end, total = edit_region(spec, source_seconds)
    strength = float(spec["strength"])
    language = lyric_language(spec, instrumental)
    notes: list[str] = []
    if language is None and lyrics and not instrumental:
        language = guess_language(lyrics)
        if language:
            notes.append(f"lyric language {language} guessed from the lyrics (language was null)")
    cover, noise = cover_strengths(strength) if mode == "cover" else (1.0, 0.0)
    return {
        "quality": spec["quality"], "steps": TURBO["steps"], "shift": TURBO["shift"],
        "guidance_scale": TURBO["guidance_scale"], "caption": build_caption(spec["prompt"], spec["vocal"], instrumental),
        "lyrics": "[Instrumental]" if instrumental or not lyrics else lyrics, "instrumental": instrumental or not lyrics,
        "seconds": total, "bpm": spec.get("bpm"), "key": key, "time_signature": ts, "seed": int(seed),
        "ignored": ignored, "notes": notes, "language": language,
        "task": "cover" if mode == "cover" else "repaint", "mode": mode, "source_seconds": source_seconds,
        "repaint_start": start, "repaint_end": end, "strength": strength,
        "audio_cover_strength": cover, "cover_noise_strength": noise,
        "extend_seconds": round(total - source_seconds, 3) if mode == "extend" else None,
        "extend_side": spec.get("extend_side", "end") if mode == "extend" else None,
    }


def ace_common(plan: dict[str, Any], dit: str) -> dict[str, Any]:
    """Request fields shared by every /lm and /synth call of a plan."""
    req: dict[str, Any] = {"caption": plan["caption"] or "music", "lyrics": plan["lyrics"], "seed": plan["seed"],
                           "synth_model": dit, "inference_steps": plan["steps"], "guidance_scale": plan["guidance_scale"],
                           "shift": plan["shift"], "output_format": "wav32"}
    if plan.get("bpm"):
        req["bpm"] = int(plan["bpm"])
    if plan.get("key"):
        req["keyscale"] = plan["key"]
    if plan.get("time_signature"):
        req["timesignature"] = plan["time_signature"]
    if plan.get("language"):
        req["vocal_language"] = plan["language"]
    return req


# ---------------------------------------------------------------------------------------------------------- helpers
class LogTap:
    """The child's stderr: every line goes on to this worker's log; while a job listens, also into its queue."""

    def __init__(self, stream):
        self.stream = stream
        self.lock = threading.Lock()
        self.queue: deque[str] | None = None
        self.tail: deque[str] = deque(maxlen=40)
        self.thread = threading.Thread(target=self._read, name="ace-server-log", daemon=True)
        self.thread.start()

    def _read(self) -> None:
        for raw in iter(self.stream.readline, b""):
            line = raw.decode("utf-8", "replace").rstrip("\n")
            try:
                sys.stderr.write("[ace-server] " + line + "\n")
            except Exception:  # noqa: BLE001
                pass
            with self.lock:
                self.tail.append(line)
                if self.queue is not None:
                    self.queue.append(line)

    def listen(self) -> deque[str]:
        with self.lock:
            self.queue = deque(maxlen=20000)
            return self.queue

    def stop_listening(self) -> None:
        with self.lock:
            self.queue = None

    def drain(self, queue: deque[str]) -> list[str]:
        with self.lock:
            out = list(queue)
            queue.clear()
        return out

    def last_lines(self, n: int = 8) -> list[str]:
        with self.lock:
            return list(self.tail)[-n:]


class Progress:
    """Turns ace-server log lines into stage / progress events and timings."""

    LM_P1 = re.compile(r"^\[LM-Phase1\] Step (\d+)")
    LM_P2 = re.compile(r"^\[LM-Phase2\] Step (\d+), \d+ active, (\d+) total codes")
    LM_DUR = re.compile(r"^duration:\s*([\d.]+)")
    LM_TOTAL = re.compile(r"^\[Ace-LM\] Total (\d+)ms")
    DIT_STEP = re.compile(r"^\[DiT\] Step (\d+)/(\d+)")
    DIT_TOTAL = re.compile(r"^\[DiT-Generate\] Total: ([\d.]+) ms")
    VAE_START = re.compile(r"^\[VAE\] Tiled decode: (\d+) tiles")
    VAE_TOTAL = re.compile(r"^\[VAE-Decode Batch0\] Decode: ([\d.]+) ms")
    ENC_SRC = re.compile(r"^\[Encode-Src\] Encoded: .*?([\d.]+) ms")
    FATAL = re.compile(r"FATAL|ERROR|out of memory|cudaMalloc failed|failed to allocate", re.I)

    def __init__(self, ctx, seconds: float | None, write_lyrics: bool, lm_from: float = 0.02, lm_to: float = 0.45):
        self.ctx = ctx
        self.seconds = seconds
        self.write_lyrics = write_lyrics
        self.lm_from, self.lm_to = lm_from, lm_to
        self.timings: dict[str, float] = {}
        self.errors: list[str] = []
        self.stage: str | None = None
        self.last_progress = -1.0
        self.last_emit = 0.0
        self.vae: tuple[float, int] | None = None

    def set_stage(self, name: str, progress: float) -> None:
        if self.stage != name:
            self.stage = name
            self.ctx.stage(name, progress)
            self.last_progress = progress

    def progress(self, value: float, message: str | None = None, force: bool = False, **extra: Any) -> None:
        now = time.monotonic()
        if force or (value - self.last_progress >= 0.01 and now - self.last_emit >= 0.5):
            self.ctx.progress(value, message, **extra)
            self.last_progress = value
            self.last_emit = now

    def tick(self) -> None:
        """ace-server logs no per-tile VAE lines: estimate inside the decode from time (~3.8 s per 320-frame tile on
        an M10), so a long song's 2-minute decode still moves the bar."""
        if self.vae is not None:
            started, tiles = self.vae
            frac = min(0.98, (time.monotonic() - started) / max(1.0, tiles * VAE_TILE_S))
            self.progress(0.87 + 0.08 * frac, f"decoding audio ({tiles} tiles)")

    def feed(self, line: str) -> None:
        m = self.LM_P1.match(line)
        if m:
            expected = 700 if self.write_lyrics else 150
            frac = min(1.0, int(m.group(1)) / expected)
            span = (self.lm_to - self.lm_from) * (0.4 if self.write_lyrics else 0.15)
            self.progress(self.lm_from + span * frac, "writing lyrics" if self.write_lyrics else "planning the song")
            return
        m = self.LM_DUR.match(line)
        if m and self.seconds is None:
            try:
                self.seconds = float(m.group(1))
            except ValueError:
                pass
            return
        m = self.LM_P2.match(line)
        if m:
            codes = int(m.group(2))
            expected = max(1.0, (self.seconds or 120.0) * 5)
            start = self.lm_from + (self.lm_to - self.lm_from) * (0.4 if self.write_lyrics else 0.15)
            self.progress(start + (self.lm_to - start) * min(1.0, codes / expected), f"{codes} audio codes")
            return
        m = self.LM_TOTAL.match(line)
        if m:
            self.timings["lm_total_time"] = round(int(m.group(1)) / 1000.0, 3)
            return
        m = self.DIT_STEP.match(line)
        if m:
            i, n = int(m.group(1)), int(m.group(2))
            self.set_stage("composing", 0.45)
            self.progress(0.45 + 0.4 * i / max(1, n), f"step {i} of {n}", force=True, step=i, steps=n)
            return
        m = self.DIT_TOTAL.match(line)
        if m:
            self.timings["dit_diffusion_time_cost"] = round(float(m.group(1)) / 1000.0, 3)
            self.set_stage("rendering", 0.86)
            return
        m = self.VAE_START.match(line)
        if m:
            self.set_stage("rendering", 0.86)
            self.vae = (time.monotonic(), int(m.group(1)))
            self.progress(0.87, f"decoding audio ({m.group(1)} tiles)", force=True)
            return
        m = self.VAE_TOTAL.match(line)
        if m:
            self.vae = None
            self.timings["dit_vae_decode_time_cost"] = round(float(m.group(1)) / 1000.0, 3)
            self.progress(0.95, "audio decoded", force=True)
            return
        m = self.ENC_SRC.match(line)
        if m:
            self.timings["source_encode_time"] = round(float(m.group(1)) / 1000.0, 3)
            return
        if self.FATAL.search(line) and "WARNING" not in line:
            self.errors.append(line.strip()[:300])


def wav_info(data: bytes) -> tuple[int, int, int, int, int]:
    """(channels, rate, bits, data offset, data length) of a RIFF WAV in memory."""
    if data[:4] != b"RIFF" or data[8:12] != b"WAVE":
        raise ValueError("not a WAV")
    pos, fmt = 12, None
    while pos + 8 <= len(data):
        cid, size = data[pos:pos + 4], int.from_bytes(data[pos + 4:pos + 8], "little")
        if cid == b"fmt ":
            ch = int.from_bytes(data[pos + 10:pos + 12], "little")
            rate = int.from_bytes(data[pos + 12:pos + 16], "little")
            bits = int.from_bytes(data[pos + 22:pos + 24], "little")
            fmt = (ch, rate, bits)
        elif cid == b"data":
            if fmt is None:
                raise ValueError("WAV data before fmt")
            return (*fmt, pos + 8, min(size, len(data) - pos - 8))
        pos += 8 + size + (size & 1)
    raise ValueError("WAV without data")


def extract_audio(body: bytes) -> bytes | None:
    """The first audio part of ace-server's multipart/mixed result (boundary `ace-batch-boundary`), or None."""
    head = b"Content-Type: audio/wav\r\n\r\n"
    at = body.find(head)
    if at < 0:
        return None
    start = at + len(head)
    if body[start:start + 4] == b"RIFF":
        size = int.from_bytes(body[start + 4:start + 8], "little") + 8
        return body[start:start + size]
    end = body.find(b"\r\n--ace-batch-boundary", start)
    return body[start:end if end > 0 else len(body)]


def multipart(fields: dict[str, str], files: dict[str, tuple[str, bytes]]) -> tuple[bytes, str]:
    boundary = "moonpie-" + uuid.uuid4().hex
    out = bytearray()
    for name, value in fields.items():
        out += (f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n"
                f"Content-Type: application/json\r\n\r\n").encode() + value.encode() + b"\r\n"
    for name, (filename, data) in files.items():
        out += (f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"; filename=\"{filename}\"\r\n"
                f"Content-Type: application/octet-stream\r\n\r\n").encode() + data + b"\r\n"
    out += f"--{boundary}--\r\n".encode()
    return bytes(out), f"multipart/form-data; boundary={boundary}"


_LEVEL = re.compile(r"(Peak|RMS) level dB:\s*(-?[\d.]+|-inf)")


def levels(path: str) -> tuple[float, float]:
    """(peak dBFS, RMS dBFS) of a float WAV we wrote ourselves, by ffmpeg's astats. astats reads float samples as they
    are (volumedetect converts to 16-bit first and so cannot see a float peak above 0 dBFS)."""
    cmd = media.guard(["ffmpeg", "-hide_banner", "-nostats", "-f", "wav", "-i", path, "-af",
                       "astats=measure_perchannel=none:measure_overall=Peak_level+RMS_level", "-f", "null", "-"])
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=300, env=media.child_env())
    found = {k: (-120.0 if v == "-inf" else float(v)) for k, v in _LEVEL.findall(proc.stderr)}
    if proc.returncode != 0 or "Peak" not in found:
        raise JobError("Could not analyse the generated audio (ffmpeg astats failed)", code="internal")
    return found["Peak"], found.get("RMS", -120.0)


def to_float_wav(raw: bytes, label: str, tmpdir: str, max_seconds: float | None = None,
                 middle: bool = False) -> tuple[bytes, float]:
    """User audio (any format ffmpeg reads, sniffed, never probed) -> float32 stereo 48 kHz WAV bytes ace-server can
    read (its decoder takes 16-bit or float WAV and MP3 only), plus the length in seconds. `middle`: keep the middle
    `max_seconds` of a longer file."""
    fmt = media.input_format(raw, ("audio", "video"))
    if fmt is None:
        raise SpecError(f"{label} is not a known audio format (WAV, FLAC, MP3, OGG, M4A)", field=label)
    src = os.path.join(tmpdir, f"{label}.in")
    dst = os.path.join(tmpdir, f"{label}.wav")
    Path(src).write_bytes(raw)
    seconds = probe_seconds(src, fmt)
    trim: list[str] = []
    if max_seconds and seconds and seconds > max_seconds:
        offset = max(0.0, seconds / 2 - max_seconds / 2) if middle else 0.0
        trim = ["-ss", f"{offset:.3f}", "-t", f"{max_seconds:.3f}"]
    cmd = media.guard(["ffmpeg", "-hide_banner", "-nostats", "-loglevel", "error", "-y", *fmt, "-i", src, *trim,
                       "-vn", "-ac", "2", "-ar", "48000", "-c:a", "pcm_f32le", "-f", "wav", dst])
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=600, env=media.child_env())
    if proc.returncode != 0 or not os.path.isfile(dst):
        raise SpecError(f"{label} could not be decoded: {proc.stderr.strip()[-200:]}", field=label)
    data = Path(dst).read_bytes()
    ch, rate, bits, _off, length = wav_info(data)
    return data, round(length / (ch * rate * bits // 8), 3)


def probe_seconds(path: str, fmt: list[str]) -> float | None:
    cmd = media.guard(["ffprobe", "-v", "error", *fmt, "-show_entries", "format=duration", "-of",
                       "default=noprint_wrappers=1:nokey=1", path])
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=60, env=media.child_env()).stdout.strip()
        return round(float(out.splitlines()[0]), 3)
    except (ValueError, IndexError, subprocess.TimeoutExpired, OSError):
        return None


def encode_latents(wav: bytes, label: str, tmpdir: str, ctx, models_dir: str) -> bytes:
    """Audio -> VAE latents ([T, 64] f32, ace-server's src_latents / ref_latents format) with neural-codec on the CPU.

    The VAE encoder does not fit on the 8 GB card next to the resident models (ace-server: `[VAE-Enc] FATAL: graph
    alloc failed`; a second process with 128-frame tiles fails the same way), so it runs on the CPU (~20 s for 30 s of
    audio with 28 threads) under SCHED_IDLE: it only takes CPU time nothing else (the LLM) wants."""
    vae = next(iter(sorted(Path(models_dir).glob("vae*.gguf"))), None)
    if vae is None or not os.access(ACE_CODEC, os.X_OK):
        raise JobError(f"Cannot encode {label}: neural-codec or the VAE GGUF is missing", code="failed")
    src = os.path.join(tmpdir, f"{label}.enc.wav")
    dst = os.path.join(tmpdir, f"{label}.vae")
    Path(src).write_bytes(wav)
    cmd = [ACE_CODEC, "--vae", str(vae), "--encode", "-i", src, "-o", dst, "--device", "CPU"]
    if shutil.which("chrt"):
        cmd = ["chrt", "--idle", "0", *cmd]
    env = media.child_env({"CUDA_VISIBLE_DEVICES": ""})
    proc = subprocess.Popen(cmd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                            preexec_fn=lambda: sysutil.die_with_parent(signal.SIGKILL))
    killer = threading.Timer(1800, proc.kill)
    killer.start()
    ctx.on_cancel(proc.kill)
    try:
        err = proc.communicate()[1].decode("utf-8", "replace")
    finally:
        killer.cancel()
    ctx.check_cancelled()
    if proc.returncode != 0 or not os.path.isfile(dst):
        raise JobError(f"Could not encode {label} (neural-codec exit {proc.returncode}): {err.strip()[-200:]}",
                       code="failed")
    data = Path(dst).read_bytes()
    if not data or len(data) % 256:
        raise JobError(f"neural-codec wrote an invalid latent file for {label}", code="failed")
    return data


def nvidia_smi(args: list[str], timeout: float = 10.0) -> list[list[str]]:
    try:
        out = subprocess.run(["nvidia-smi", *args, "--format=csv,noheader,nounits"], capture_output=True, text=True,
                             timeout=timeout, env=media.child_env()).stdout
    except (OSError, subprocess.TimeoutExpired):
        return []
    return [[c.strip() for c in line.split(",")] for line in out.splitlines() if line.strip()]


# ---------------------------------------------------------------------------------------------------------- worker
class MusicAceCppWorker(Worker):
    supports_park = False
    unload_exits = False

    def __init__(self, manifest_path: Path | None = None):
        super().__init__(manifest_path)
        self.child: subprocess.Popen | None = None
        self.tap: LogTap | None = None
        self.port: int | None = None
        self.lock = threading.Lock()          # one job at a time against the child
        self.stopping = threading.Event()
        self.started_at: float | None = None
        self.lm_name: str | None = None
        self.dit_name: str | None = None
        self.load_info: dict[str, Any] = {}
        self.gpu_physical = (os.environ.get("CUDA_VISIBLE_DEVICES") or "").split(",")[0].strip()
        # nvidia-smi figures, refreshed by a sampler thread (health must never block on nvidia-smi)
        self.vram: dict[str, Any] = {"service_mb": None, "total_mb": None, "used_mb": None, "free_mb": None,
                                     "name": None, "sampled_at": None}
        self.peak_mb = 0
        self.sampler: threading.Thread | None = None

    # ------------------------------------------------------------------ configuration
    def configure(self, args) -> None:
        # /health.gpu and /health.vram come from sysutil.gpu_snapshot(), which reads torch; this worker has no torch,
        # so it reports the cached nvidia-smi figures there instead (the server's own accounting uses nvidia-smi too).
        sysutil.gpu_snapshot = self.gpu_snapshot  # type: ignore[assignment]

    def gpu_snapshot(self) -> dict[str, Any]:
        v = self.vram
        visible = os.environ.get("CUDA_VISIBLE_DEVICES")
        return {"visible": visible, "physical": os.environ.get("MOONPIE_GPU") or visible, "name": v["name"],
                "total_mb": v["total_mb"], "free_mb": v["free_mb"], "allocated_mb": v["service_mb"],
                "reserved_mb": v["service_mb"], "peak_allocated_mb": self.peak_mb or None}

    def command(self) -> list[str]:
        import shlex
        extra = shlex.split(os.environ["ACECPP_ARGS"]) if os.environ.get("ACECPP_ARGS") else DEFAULT_ARGS
        return [ACE_SERVER, "--models", ACE_MODELS, "--host", "127.0.0.1", "--port", str(self.port), *extra]

    def child_env(self) -> dict[str, str]:
        env = {k: v for k, v in os.environ.items() if k not in _PRIVATE_ENV}
        env["CUDA_DEVICE_ORDER"] = "PCI_BUS_ID"
        return env

    @staticmethod
    def pick_models(models_dir: str) -> tuple[str | None, str | None]:
        names = sorted(p.name for p in Path(models_dir).glob("*.gguf"))
        lm = os.environ.get("ACECPP_LM") or next((n for n in names if "-lm-" in n), None)
        dit = os.environ.get("ACECPP_DIT") or next((n for n in names if "turbo" in n), None) \
            or next((n for n in names if "v15" in n), None)
        return lm, dit

    # ------------------------------------------------------------------ HTTP to the child
    def http(self, method: str, path: str, body: bytes | None = None, ctype: str = "application/json",
             timeout: float = 60.0) -> tuple[int, str, bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        try:
            conn.request(method, path, body=body, headers={"Content-Type": ctype} if body is not None else {})
            resp = conn.getresponse()
            return resp.status, resp.getheader("Content-Type", ""), resp.read()
        finally:
            conn.close()

    def http_json(self, method: str, path: str, payload: Any = None, timeout: float = 60.0) -> Any:
        body = json.dumps(payload).encode() if payload is not None else None
        status, _ctype, raw = self.http(method, path, body, timeout=timeout)
        try:
            data = json.loads(raw) if raw else {}
        except ValueError:
            data = {"raw": raw[:300].decode("utf-8", "replace")}
        if status != 200:
            message = data.get("error") if isinstance(data, dict) else None
            raise JobError(f"ace-server {path.split('?')[0]}: HTTP {status}: {message or data}"[:400], code="failed")
        return data

    def probe(self) -> bool:
        try:
            return self.http("GET", "/health", timeout=2.0)[0] == 200
        except OSError:
            return False

    def child_alive(self) -> bool:
        return self.child is not None and self.child.poll() is None

    # ------------------------------------------------------------------ lifecycle
    def load(self, options: dict[str, Any], report) -> dict[str, Any]:
        options = dict(options or {})
        bad = set(options) - {"warmup", "timeout_s"}
        if bad:
            raise JobError(f"Unknown load options: {', '.join(sorted(bad))}", code="invalid_spec")
        if self.child_alive() and self.probe():
            return self.describe()
        if not os.access(ACE_SERVER, os.X_OK):
            raise RuntimeError(f"ace-server not found or not executable: {ACE_SERVER} (set ACECPP_SERVER)")
        self.lm_name, self.dit_name = self.pick_models(ACE_MODELS)
        if not self.lm_name or not self.dit_name:
            raise RuntimeError(f"no LM / turbo DiT GGUF in {ACE_MODELS} (set ACECPP_MODELS)")
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        cmd = self.command()
        report("starting ace-server", 0.05)
        log.info("starting ace-server (CUDA_VISIBLE_DEVICES=%s): %s", os.environ.get("CUDA_VISIBLE_DEVICES", ""),
                 " ".join(cmd))
        # Same process group as this worker (no setsid): the pool's group kill, orphan cleanup and per-group VRAM
        # accounting cover the child. PDEATHSIG: if this worker dies hard, the kernel kills ace-server too.
        self.child = subprocess.Popen(cmd, env=self.child_env(), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                      stderr=subprocess.PIPE, preexec_fn=lambda: sysutil.die_with_parent(signal.SIGKILL))
        self.tap = LogTap(self.child.stderr)
        self.started_at = time.time()
        self.stopping.clear()
        self.peak_mb = 0
        self.sampler = threading.Thread(target=self.sample_vram, name="ace-vram", daemon=True)
        self.sampler.start()
        timeout = float(options.get("timeout_s") or 120)
        deadline = time.monotonic() + timeout
        while not self.probe():
            if self.child.poll() is not None:
                tail = " | ".join(self.tap.last_lines(5))
                code = self.child.returncode
                self.child = None
                raise RuntimeError(f"ace-server exited with code {code} while starting: {tail}"[:600])
            if time.monotonic() > deadline:
                self.stop_child()
                raise RuntimeError(f"ace-server did not answer /health within {timeout:.0f} s")
            time.sleep(0.25)
        t_warm = None
        if options.get("warmup", True):
            # One 10 s instrumental through /lm and /synth: every module (LM, text encoder, DiT, VAE) becomes resident
            # (--keep-loaded), so /health shows the real footprint and the first song is not 6-10 s slower.
            report("warming up (10 s test song)", 0.3)
            t0 = time.monotonic()
            try:
                self.warmup()
            except BaseException:
                self.stop_child()
                raise
            t_warm = round(time.monotonic() - t0, 1)
        self.refresh_vram()
        self.load_info = {"port": self.port, "warmup_s": t_warm, "service_vram_mb": self.vram["service_mb"]}
        threading.Thread(target=self.watch, name="ace-watchdog", daemon=True).start()
        report("ready", 1.0)
        return self.describe()

    def warmup(self) -> None:
        req = {"caption": "short calm piano instrumental", "lyrics": "[Instrumental]", "duration": 10, "seed": 1,
               "lm_seed": 1, "vocal_language": "en", "lm_model": self.lm_name, "synth_model": self.dit_name,
               "output_format": "wav16", "inference_steps": TURBO["steps"]}
        jid = self.http_json("POST", "/lm", req)["id"]
        self.wait_plain(jid, 300)
        planned = json.loads(self.http("GET", f"/job?id={jid}&result=1", timeout=60)[2])[0]
        jid = self.http_json("POST", "/synth", planned)["id"]
        self.wait_plain(jid, 300)
        status, _ct, body = self.http("GET", f"/job?id={jid}&result=1", timeout=120)
        if status != 200 or not extract_audio(body):
            raise RuntimeError("ace-server warm-up song came back without audio (out of GPU memory?)")

    def wait_plain(self, jid: str, timeout: float) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if not self.child_alive():
                raise RuntimeError("ace-server exited during warm-up: " + " | ".join(self.tap.last_lines(5) if self.tap else []))
            status = self.http_json("GET", f"/job?id={jid}").get("status")
            if status == "done":
                return
            if status in ("failed", "cancelled"):
                raise RuntimeError(f"ace-server warm-up job {status}: " + " | ".join(self.tap.last_lines(5)))
            time.sleep(POLL_S)
        raise RuntimeError("ace-server warm-up timed out")

    def watch(self) -> None:
        """End this worker (exit 1) when ace-server dies outside a stop: the pool then starts a fresh replica."""
        while not self.stopping.wait(2.0):
            child = self.child
            if child is None:
                return
            if child.poll() is not None and not self.stopping.is_set():
                log.error("ace-server exited with code %s; ending this worker so the pool restarts it", child.returncode)
                os._exit(1)

    def sample_vram(self) -> None:
        while not self.stopping.is_set() and self.child is not None:
            self.refresh_vram()
            self.stopping.wait(2.0)

    def refresh_vram(self) -> None:
        """nvidia-smi: the child's own memory (compute-apps by pid) and the card's totals."""
        child = self.child
        if self.gpu_physical:
            rows = nvidia_smi(["-i", self.gpu_physical, "--query-gpu=name,memory.total,memory.used,memory.free"])
            if rows and len(rows[0]) >= 4:
                try:
                    self.vram.update(name=rows[0][0], total_mb=int(rows[0][1]), used_mb=int(rows[0][2]),
                                     free_mb=int(rows[0][3]))
                except ValueError:
                    pass
        used = 0
        if child is not None:
            for row in nvidia_smi(["--query-compute-apps=pid,used_memory"]):
                try:
                    if int(row[0]) == child.pid:
                        used += int(row[1])
                except (ValueError, IndexError):
                    pass
        self.vram.update(service_mb=used if child is not None else 0, sampled_at=round(time.time(), 1))
        self.peak_mb = max(self.peak_mb, used)

    def stop_child(self) -> None:
        self.stopping.set()
        child = self.child
        if child is not None and child.poll() is None:
            child.send_signal(signal.SIGTERM)
            try:
                child.wait(timeout=STOP_GRACE_S)
            except subprocess.TimeoutExpired:
                log.warning("ace-server did not stop in %.0f s; killing it", STOP_GRACE_S)
                child.kill()
                try:
                    child.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    pass
        pid = child.pid if child is not None else None
        self.child = None
        self.started_at = None
        if pid is not None:  # the driver frees the context a moment after the process ends
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline:
                if not any(row and row[0] == str(pid) for row in nvidia_smi(["--query-compute-apps=pid,used_memory"])):
                    break
                time.sleep(0.5)
        self.vram.update(service_mb=0)
        self.refresh_vram()

    def unload(self) -> None:
        with self.lock:
            self.stop_child()

    def shutdown(self) -> None:
        self.stop_child()

    def describe(self) -> dict[str, Any]:
        return {"engine": ENGINE["id"], "lm": self.lm_name, "dit": self.dit_name, "models_dir": ACE_MODELS,
                "service_port": self.port, "service_pid": self.child.pid if self.child else None,
                **self.load_info}

    def health(self) -> dict[str, Any]:
        child = self.child
        return {"engine": ENGINE["id"], "label": ENGINE["label"], "license": ENGINE["license"], "commercial_use": True,
                "sample_rate": ENGINE["sample_rate"], "channels": ENGINE["channels"], "max_seconds": ENGINE["max_seconds"],
                "backend": "acestep.cpp ace-server", "server": ACE_SERVER, "models_dir": ACE_MODELS,
                "lm": self.lm_name, "dit": self.dit_name, "service_pid": child.pid if child else None,
                "service_running": child is not None and child.poll() is None, "service_port": self.port,
                "service_uptime_s": round(time.time() - self.started_at, 1) if self.started_at else None,
                "vram_mb": self.vram["service_mb"], "vram_peak_mb": self.peak_mb or None,
                "gpu_total_mb": self.vram["total_mb"], "gpu_used_mb": self.vram["used_mb"],
                "gpu_free_mb": self.vram["free_mb"], "vram_sampled_at": self.vram["sampled_at"],
                "unsupported": ["quality high (runs turbo)", "lyrics.lrc", "repaint/extend strength", "stems (server splits)"]}

    def _cuda_check(self, gpus: int, required: bool) -> Check:
        """The base check imports torch; this worker has none. ace-server brings its own CUDA runtime, so ask the
        driver instead (nvidia-smi, the visible GPU when CUDA_VISIBLE_DEVICES names one)."""
        visible = (os.environ.get("CUDA_VISIBLE_DEVICES") or "").split(",")[0].strip()
        rows = nvidia_smi((["-i", visible] if visible else []) + ["--query-gpu=index,name,memory.total"])
        if not rows:
            return Check("cuda", False, f"nvidia-smi found no GPU (CUDA_VISIBLE_DEVICES={visible or '<unset>'})", required)
        return Check("cuda", True, "; ".join(" ".join(r) for r in rows[:9]) + " (MiB, via nvidia-smi)", required)

    def self_check(self) -> list[Check]:
        checks = [Check("ace-server", os.access(ACE_SERVER, os.X_OK), ACE_SERVER)]
        lm, dit = self.pick_models(ACE_MODELS) if Path(ACE_MODELS).is_dir() else (None, None)
        names = {p.name for p in Path(ACE_MODELS).glob("*.gguf")} if Path(ACE_MODELS).is_dir() else set()
        checks.append(Check("models", bool(lm and dit and any("Embedding" in n for n in names)
                                           and any(n.startswith("vae") for n in names)),
                            f"{ACE_MODELS}: lm={lm} dit={dit} files={sorted(names)}"))
        patch = Path(ACE_SOURCE) / "ggml/src/ggml-cuda/conv2d.cu"
        if patch.is_file():
            ok = "GGML_CUDA_CC_IS_NVIDIA(device.cc) && !use_mma" in patch.read_text(errors="replace")
            checks.append(Check("ggml-maxwell-patch", ok, "applied (VAE conv2d SIMT path)" if ok else
                                "missing: VAE decode is ~13x slower on Maxwell, see README", required=False))
        for binary in ("ffmpeg", "ffprobe", "nvidia-smi"):
            found = shutil.which(binary)
            checks.append(Check(f"binary:{binary}", bool(found), found or "not on PATH"))
        return checks

    # ------------------------------------------------------------------ validation
    def check(self, op, spec):
        spec["prompt"] = spec["prompt"].strip()
        spec["lyrics"] = spec["lyrics"].replace("\r\n", "\n").strip()
        if spec.get("key") is not None:
            spec["key"] = spec["key"].strip() or None
        if spec.get("time_signature") is not None:
            spec["time_signature"] = spec["time_signature"].strip() or None
        if op == "edit" and spec["mode"] == "repaint" and spec.get("end") is not None:
            if spec["end"] - (spec.get("start") or 0.0) < EDIT_MIN_REGION:
                raise SpecError(f"The stretch to repaint must be at least {EDIT_MIN_REGION:.0f} s long (end after start)",
                                field="end")
        return spec

    # ------------------------------------------------------------------ jobs
    def run(self, job, ctx):
        if not self.child_alive():
            raise JobError("ace-server is not running; restarting the worker", code="worker_fatal", retryable=True,
                           fatal=True)
        spec = job.spec
        seed = spec["seed"] if spec.get("seed") is not None else random.randrange(2**31)
        tmpdir = tempfile.mkdtemp(prefix="moonpie-music-acecpp-")
        try:
            with self.lock:
                ctx.check_cancelled()
                self.peak_mb = 0
                if job.op == "edit":
                    return self._edit(spec, seed, ctx, tmpdir)
                return self._generate(spec, seed, ctx, tmpdir)
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)

    def _generate(self, spec, seed, ctx, tmpdir) -> dict[str, Any]:
        plan = build_plan(spec, seed)
        reference = None
        if spec.get("reference_audio") is not None:
            raw = ctx.read_blob(spec["reference_audio"], max_bytes=MAX_REFERENCE_BYTES, label="reference_audio")
            reference, _ = to_float_wav(raw, "reference_audio", tmpdir, REFERENCE_SECONDS, middle=True)
            ctx.stage("planning", 0.01)
            ctx.progress(0.01, "encoding the reference audio (CPU)")
            with ctx.timer("reference_encode"):
                reference = encode_latents(reference, "reference_audio", tmpdir, ctx, ACE_MODELS)
        base = ace_common(plan, self.dit_name)
        temperature, top_p = plan["temperature"], plan["top_p"]
        lm_req = dict(base, lm_model=self.lm_name, lm_seed=plan["seed"], lm_temperature=temperature,
                      lm_top_p=top_p, lm_cfg_scale=plan["lm_cfg_scale"], lm_mode="generate")
        if plan["negative_prompt"]:
            lm_req["lm_negative_prompt"] = plan["negative_prompt"]
        if plan["write_lyrics"]:
            lm_req["lyrics"] = ""  # ace-server: empty lyrics -> the LM writes them
            lm_req.setdefault("vocal_language", LYRICS_LANGUAGE)  # unpinned it wrote Czech for an English caption
        tracker = Progress(ctx, plan["seconds"], plan["write_lyrics"])
        if reference is not None:
            tracker.stage = "planning"  # entered for the reference encode
        tracker.set_stage("planning", 0.02)
        t0 = time.monotonic()
        clamped_after = None
        if plan["seconds"] is None and not plan["write_lyrics"] and not plan["instrumental"]:
            # The LM chooses the length. With given lyrics it can choose more than the KV cache or the GPU holds, so a
            # short "format" pass (metadata only, no codes) asks it first, and the length is clamped before codes.
            chosen = self._lm_duration(dict(lm_req, lm_mode="format"), ctx, tracker)
            if chosen:
                plan["seconds"] = float(min(chosen, plan["seconds_limit"]))
                if chosen > plan["seconds_limit"]:
                    plan["notes"].append(f"the language model chose {chosen:g} s; clamped to {plan['seconds_limit']:g} s")
                tracker.seconds = plan["seconds"]
        if plan["seconds"] is not None:
            lm_req["duration"] = plan["seconds"]
        planned = self._ace_job("/lm", lm_req, ctx, tracker, timeout=900)
        planned = json.loads(planned)[0]
        ctx.add_timing("lm", time.monotonic() - t0)
        codes = [c for c in str(planned.get("audio_codes") or "").split(",") if c.strip()]
        if not codes:
            raise JobError("The language model produced no audio codes; try another seed", code="failed")
        lm_seconds = float(planned.get("duration") or len(codes) / 5.0)
        if lm_seconds > plan["seconds_limit"] + 0.01:
            # Only when the LM picked the length itself (instrumental / LM-written lyrics): keep the first part.
            keep = int(plan["seconds_limit"] * 5)
            codes = codes[:keep]
            planned["audio_codes"] = ",".join(codes)
            clamped_after = lm_seconds
            planned["duration"] = plan["seconds_limit"]
            plan["notes"].append(f"the language model chose {lm_seconds:g} s; the song was cut to {plan['seconds_limit']:g} s")
        lyrics_used = planned.get("lyrics") or plan["lyrics"]
        caption_used = keep_singer(planned.get("caption") or plan["caption"], plan["singer"])
        synth_req = dict(planned, caption=caption_used, synth_model=self.dit_name, output_format="wav32",
                         inference_steps=plan["steps"], guidance_scale=plan["guidance_scale"], shift=plan["shift"],
                         seed=plan["seed"])
        tracker.set_stage("composing", 0.45)
        t1 = time.monotonic()
        files = {"ref_latents": ("reference.vae", reference)} if reference else {}
        body = self._ace_job("/synth", synth_req, ctx, tracker, timeout=1800, files=files)
        ctx.add_timing("synth", time.monotonic() - t1)
        tracker.set_stage("rendering", 0.86)
        out = self._write(body, spec["normalize"], ctx, tmpdir, _float_or_none(planned.get("duration")))
        used_ts = planned.get("timesignature") or plan["time_signature"]
        timings = dict(tracker.timings, lm=round(t1 - t0, 3), synth=round(time.monotonic() - t1, 3))
        return {
            "engine": ENGINE["id"], "model": self.dit_name, "lm": self.lm_name, "quality": plan["quality"],
            "prompt": spec["prompt"], "caption": caption_used, "lyrics": lyrics_used,
            "lyrics_generated": bool(plan["write_lyrics"] and lyrics_used and lyrics_used != "[Instrumental]"),
            "instrumental": plan["instrumental"], "vocal": spec["vocal"], "negative_prompt": plan["negative_prompt"],
            "seed": plan["seed"], "seconds": float(planned.get("duration") or out["duration"]),
            "seconds_requested": plan["seconds_requested"], "seconds_limit": plan["seconds_limit"],
            "seconds_lm_chose": clamped_after, "duration": out["duration"],
            "bpm": _int_or_none(planned.get("bpm")) or plan["bpm"], "key": planned.get("keyscale") or plan["key"],
            "time_signature": time_signature_label(used_ts), "language": _lang(planned.get("vocal_language") or plan["language"]),
            "style_strength": spec["style_strength"], "weirdness": spec["weirdness"],
            "guidance_scale": plan["guidance_scale"], "lm_cfg_scale": plan["lm_cfg_scale"], "steps": plan["steps"],
            "shift": plan["shift"], "temperature": temperature, "top_p": top_p,
            "reference_audio": reference is not None, "normalize": spec["normalize"], **self._common_meta(out, plan),
            "timings": timings,
        }

    def _edit(self, spec, seed, ctx, tmpdir) -> dict[str, Any]:
        ref = spec["source_audio"]
        if isinstance(ref, dict) and "path" in ref:
            path = ctx.resolve_input(ref["path"], "source_audio")
            if path.stat().st_size > MAX_SOURCE_BYTES:
                raise SpecError(f"source_audio is larger than {MAX_SOURCE_BYTES // (1024 * 1024)} MB", http_status=413)
            raw = path.read_bytes()
        else:
            raw = ctx.read_blob(ref, max_bytes=MAX_SOURCE_BYTES, label="source_audio")
        source, source_seconds = to_float_wav(raw, "source_audio", tmpdir)
        plan = build_edit_plan(spec, seed, source_seconds)
        ctx.stage("planning", 0.02)
        ctx.progress(0.05, "encoding the song (CPU)")
        t0 = time.monotonic()
        latents = encode_latents(source, "source_audio", tmpdir, ctx, ACE_MODELS)
        ctx.add_timing("source_encode", time.monotonic() - t0)
        req = dict(ace_common(plan, self.dit_name), task_type=plan["task"],
                   audio_cover_strength=plan["audio_cover_strength"], cover_noise_strength=plan["cover_noise_strength"])
        req.setdefault("vocal_language", "unknown")
        if plan["task"] == "repaint":
            req.update(repainting_start=plan["repaint_start"], repainting_end=plan["repaint_end"])
        tracker = Progress(ctx, plan["seconds"], False)
        tracker.stage = "planning"  # entered above, before the CPU encode
        tracker.set_stage("composing", 0.45)
        t1 = time.monotonic()
        body = self._ace_job("/synth", req, ctx, tracker, timeout=1800, files={"src_latents": ("source.vae", latents)})
        ctx.add_timing("synth", time.monotonic() - t1)
        tracker.set_stage("rendering", 0.86)
        out = self._write(body, spec["normalize"], ctx, tmpdir, plan["seconds"])
        return {
            "engine": ENGINE["id"], "model": self.dit_name, "quality": plan["quality"], "mode": plan["mode"],
            "task_type": plan["task"], "prompt": spec["prompt"], "caption": plan["caption"],
            "lyrics": "" if plan["instrumental"] else plan["lyrics"], "instrumental": plan["instrumental"],
            "vocal": spec["vocal"], "seed": plan["seed"], "source_seconds": source_seconds,
            "start": plan["repaint_start"] if plan["mode"] == "repaint" else None,
            "end": plan["repaint_end"] if plan["mode"] == "repaint" else None,
            "extend_seconds": plan["extend_seconds"], "extend_side": plan["extend_side"], "strength": plan["strength"],
            "audio_cover_strength": plan["audio_cover_strength"], "cover_noise_strength": plan["cover_noise_strength"],
            "seconds": plan["seconds"], "duration": out["duration"], "bpm": plan["bpm"], "key": plan["key"],
            "time_signature": time_signature_label(plan["time_signature"]), "language": plan["language"],
            "style_strength": spec["style_strength"], "guidance_scale": plan["guidance_scale"], "steps": plan["steps"],
            "shift": plan["shift"], "normalize": spec["normalize"], **self._common_meta(out, plan),
            "timings": dict(tracker.timings, synth=round(time.monotonic() - t1, 3)),
        }

    def _common_meta(self, out: dict[str, Any], plan: dict[str, Any]) -> dict[str, Any]:
        return {"sample_rate": 48000, "channels": 2, "peak": out["peak"], "rms_dbfs": out["rms_dbfs"],
                "has_lrc": False, "lrc_note": "lyric timestamps are not available with the acestep.cpp engine",
                "license": ENGINE["license"], "commercial_use": True, "license_note": LICENSE_NOTE,
                "ignored": list(plan["ignored"]), "notes": list(plan["notes"]),
                "peak_vram_mb": self.peak_mb or self.vram["service_mb"], "backend": "acestep.cpp"}

    def _lm_duration(self, req: dict[str, Any], ctx, tracker: Progress) -> float | None:
        try:
            result = json.loads(self._ace_job("/lm", req, ctx, tracker, timeout=300))[0]
            value = float(result.get("duration") or 0)
            return value if value > 0 else None
        except (Cancelled, OutOfMemory):
            raise
        except JobError as exc:
            if exc.fatal:
                raise
            log.warning("format pass failed (%s); the LM picks the length in the main pass", exc)
            return None

    def _ace_job(self, path: str, payload: dict[str, Any], ctx, tracker: Progress, timeout: float,
                 files: dict[str, tuple[str, bytes]] | None = None) -> bytes:
        """Submit one ace-server job, follow it (log-line progress, cancel, child death) and return its result body."""
        assert self.tap is not None
        queue = self.tap.listen()
        jid_box: dict[str, str] = {}

        def cancel_remote() -> None:
            jid = jid_box.get("id")
            if jid:
                try:
                    self.http("POST", f"/job?id={jid}&cancel=1", b"", timeout=5)
                except OSError:
                    pass
        ctx.on_cancel(cancel_remote)
        try:
            if files:
                body, ctype = multipart({"request": json.dumps(payload)}, files)
                status, _ct, raw = self.http("POST", path, body, ctype=ctype, timeout=300)
                if status != 200:
                    raise JobError(f"ace-server {path}: HTTP {status}: {raw[:200].decode('utf-8', 'replace')}", code="failed")
                jid = json.loads(raw)["id"]
            else:
                jid = self.http_json("POST", path, payload)["id"]
            jid_box["id"] = jid
            if ctx.cancelled:
                cancel_remote()
            deadline = time.monotonic() + timeout
            while True:
                for line in self.tap.drain(queue):
                    tracker.feed(line)
                tracker.tick()
                if not self.child_alive():
                    tail = " | ".join(self.tap.last_lines(4))
                    raise JobError(f"ace-server exited during the job ({tail})"[:400], code="worker_fatal",
                                   retryable=True, fatal=True)
                status = self.http_json("GET", f"/job?id={jid}", timeout=30).get("status")
                if status == "done":
                    break
                if status == "cancelled" or ctx.cancelled:
                    self._wait_stopped(jid)
                    raise Cancelled()
                if status == "failed":
                    detail = "; ".join(tracker.errors[-3:]) or " | ".join(self.tap.last_lines(3))
                    if "out of memory" in detail.lower() or "alloc" in detail.lower():
                        raise OutOfMemory(f"ace-server ran out of GPU memory: {detail}"[:400])
                    raise JobError(f"ace-server {path} failed: {detail}"[:400], code="failed")
                if time.monotonic() > deadline:
                    cancel_remote()
                    self._wait_stopped(jid)
                    raise JobError(f"ace-server {path} took longer than {timeout:.0f} s", code="failed")
                time.sleep(POLL_S)
            for line in self.tap.drain(queue):
                tracker.feed(line)
            status, ctype, raw = self.http("GET", f"/job?id={jid}&result=1", timeout=300)
            if status != 200:
                raise JobError(f"ace-server {path}: result HTTP {status}", code="failed")
            return raw
        finally:
            self.tap.stop_listening()

    def _wait_stopped(self, jid: str, timeout: float = 30.0) -> None:
        """After a cancel: wait until ace-server's worker thread has really left the job (status leaves running)."""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline and self.child_alive():
            try:
                if self.http_json("GET", f"/job?id={jid}", timeout=5).get("status") != "running":
                    return
            except (JobError, OSError):
                return
            time.sleep(POLL_S)

    def _write(self, body: bytes, normalize: bool, ctx, tmpdir: str, seconds: float | None = None) -> dict[str, Any]:
        """ace-server's float WAV -> audio.wav (24-bit PCM, stereo, 48 kHz; peak -1 dBFS when normalize).

        The LM sometimes stops one 5 Hz code early (149 codes for 30 s -> 29.84 s): a file up to 1 s shorter than
        `seconds` is padded with silence to the exact length, as music-ace's songs have it."""
        audio = extract_audio(body)
        if not audio:
            # Seen with --keep-loaded and too large VAE tiles: the job reports done but carries no audio.
            raise OutOfMemory("ace-server returned no audio (the VAE decode most likely ran out of GPU memory)")
        try:
            ch, rate, bits, _off, length = wav_info(audio)
        except ValueError as exc:
            raise JobError(f"ace-server returned unreadable audio: {exc}", code="failed") from exc
        raw_path = os.path.join(tmpdir, "raw.wav")
        Path(raw_path).write_bytes(audio)
        max_db, mean_db = levels(raw_path)
        if max_db < SILENT_DBFS:
            raise JobError(f"The model produced silence (peak {max_db:.0f} dBFS); try another seed", code="failed")
        gain = (PEAK_DBFS - max_db) if normalize else 0.0
        target = ctx.path("audio.wav")
        tmp = target.with_name(f".{target.stem}.{uuid.uuid4().hex}.part")
        duration = length / (ch * rate * bits // 8)
        filters = f"volume={gain:.4f}dB"
        if seconds and 0 < seconds - duration <= 1.0:
            filters += f",apad=whole_dur={seconds:.3f}"
            duration = seconds
        cmd = media.guard(["ffmpeg", "-hide_banner", "-nostats", "-loglevel", "error", "-y", "-f", "wav", "-i", raw_path,
                           "-af", filters, "-ac", "2", "-ar", "48000", "-c:a", "pcm_s24le",
                           "-f", "wav", str(tmp)])
        with ctx.timer("write"):
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=600, env=media.child_env())
            if proc.returncode != 0:
                tmp.unlink(missing_ok=True)
                raise JobError(f"Could not write audio.wav: {proc.stderr.strip()[-200:]}", code="internal")
            os.replace(tmp, target)
            ctx.add_output("audio.wav", "audio")
        duration = round(duration, 2)
        peak_db = min(0.0, max_db + gain)
        return {"duration": duration, "peak": round(10 ** (peak_db / 20), 4), "rms_dbfs": round(mean_db + gain, 1)}


def _lang(value: Any) -> str | None:
    text = str(value or "").strip()
    return None if text in ("", "unknown", "N/A", "None") else text


def _float_or_none(value: Any) -> float | None:
    try:
        return float(value) if value not in (None, "", "N/A") else None
    except (TypeError, ValueError):
        return None


def _int_or_none(value: Any) -> int | None:
    try:
        return int(float(value)) if value not in (None, "", "N/A", 0) else None
    except (TypeError, ValueError):
        return None


if __name__ == "__main__":
    main(MusicAceCppWorker)
