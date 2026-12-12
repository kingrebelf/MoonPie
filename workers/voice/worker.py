#!/usr/bin/env python3
"""Moon-Pie voice worker: listening (faster-whisper) and speaking (Kokoro, Chatterbox) on one GPU.

Ported from the legacy ai3d/avatar/voice_worker.py (plus make_voice() of avatar_api.py). One process is both
the backend of the public `POST /v1/audio/speech` and the avatar's voice process. Kokoro is the fast engine with preset
voices; Chatterbox is the expressive engine (emotion level, and a voice copied from a short sample).

Ops: tts (one sentence, the legacy /tts), speech (OpenAI-style, long text, any container, plus the Voice studio's
expressive controls: seeds, sampling, Kokoro blending and accent, pauses and per-part speed, sample rate, loudness,
silence trim), stt (legacy /stt), voices (legacy /voices), make_voice_sample (legacy make_voice ffmpeg chain).
See README.md.
"""
from __future__ import annotations

import ctypes
import hashlib
import os
import random
import re
import subprocess
import sys
import tempfile
import threading
import time
import wave
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))

from moonpie_worker import Check, JobError, SpecError, Worker, main  # noqa: E402
from moonpie_worker import sysutil  # noqa: E402
from moonpie_worker.media import child_env, guard, input_format as sniff_input_format  # noqa: E402
from moonpie_worker.context import confine_write  # noqa: E402

SR = 24000
MAX_SAMPLE_BYTES = 40 * 1024 * 1024       # legacy add_voice limit
MAX_STT_BYTES = 64 * 1024 * 1024
TTS_MAX_CHARS = 1200                      # legacy TTSRequest.text max_length
# Chatterbox stops after 1000 speech tokens (40 s at 25 tokens/s, about 600 characters of English): longer parts were
# cut off. 400 characters (about 27 s) leaves room for slow speech, and gives a long text parts to share out.
CHATTERBOX_PART_CHARS = 400
# A part a helper claimed but has not delivered after this long is spoken by the main job itself.
HELP_STALE_S = 240
MIN_SAMPLE_BYTES = 24000 * 2 * 3          # legacy make_voice: under 3 s of mono 16-bit 24 kHz is rejected
# English Chatterbox copies this worker runs on its GPU (environment MOONPIE_VOICE_CHATTERBOX_ENGINES, default 1): the
# worker's own copy plus extra ones in processes of their own (cb_engine.py), so that several jobs speak at once.
MAX_CHATTERBOX_ENGINES = 6

# Kokoro voice name = language letter + gender letter + "_" + name. Language letter -> pipeline code and label.
KOKORO_LANGS = {"a": "English (US)", "b": "English (UK)", "e": "Spanish", "f": "French", "h": "Hindi", "i": "Italian",
                "p": "Portuguese (BR)"}
KOKORO_FALLBACK = ["af_heart", "af_bella", "af_nicole", "af_aoede", "af_kore", "af_sarah", "af_nova", "af_sky",
                   "af_alloy", "af_jessica", "af_river", "am_michael", "am_fenrir", "am_puck", "am_echo", "am_eric",
                   "am_liam", "am_onyx", "am_adam", "bf_emma", "bf_isabella", "bf_alice", "bf_lily", "bm_george",
                   "bm_fable", "bm_lewis", "bm_daniel", "ef_dora", "em_alex", "ff_siwis", "hf_alpha", "hm_omega",
                   "if_sara", "im_nicola", "pf_dora", "pm_alex"]
# OpenAI voice names accepted by the `speech` op -> Kokoro voice. Kokoro ships voices named after the six classic
# OpenAI ones (alloy, echo, fable, onyx, nova); the others are matched by gender and character.
OPENAI_VOICES = {"alloy": "af_alloy", "echo": "am_echo", "fable": "bm_fable", "onyx": "am_onyx", "nova": "af_nova",
                 "shimmer": "af_sky", "ash": "am_michael", "ballad": "bm_george", "coral": "af_bella",
                 "sage": "af_sarah", "verse": "am_puck", "marin": "af_heart", "cedar": "am_fenrir"}
# response_format -> (file extension, mime, ffmpeg output arguments or None when written without ffmpeg)
FORMATS: dict[str, tuple[str, str, list[str] | None]] = {
    "mp3": ("mp3", "audio/mpeg", ["-c:a", "libmp3lame", "-q:a", "2", "-f", "mp3"]),
    "opus": ("opus", "audio/opus", ["-c:a", "libopus", "-b:a", "48k", "-f", "ogg"]),
    "aac": ("aac", "audio/aac", ["-c:a", "aac", "-b:a", "64k", "-f", "adts"]),
    "flac": ("flac", "audio/flac", ["-c:a", "flac", "-f", "flac"]),
    "wav": ("wav", "audio/wav", None),
    "pcm": ("pcm", "audio/pcm", None),
}
# Output sample rates of the speech op; Opus can only carry these, other rates are sent as 48 kHz Opus.
SAMPLE_RATES = (8000, 16000, 22050, 24000, 32000, 44100, 48000)
OPUS_RATES = (8000, 12000, 16000, 24000, 48000)
MAX_SEED = 2 ** 31 - 1
# Chatterbox Multilingual (chatterbox-tts 0.1.4, mtl_tts.SUPPORTED_LANGUAGES): language_id -> name.
MTL_LANGUAGES = {"ar": "Arabic", "da": "Danish", "de": "German", "el": "Greek", "en": "English", "es": "Spanish",
                 "fi": "Finnish", "fr": "French", "he": "Hebrew", "hi": "Hindi", "it": "Italian", "ja": "Japanese",
                 "ko": "Korean", "ms": "Malay", "nl": "Dutch", "no": "Norwegian", "pl": "Polish", "pt": "Portuguese",
                 "ru": "Russian", "sv": "Swedish", "sw": "Swahili", "tr": "Turkish", "zh": "Chinese"}
CHATTERBOX_ENGINES = ("chatterbox", "chatterbox_mtl")
SENTENCE_END = re.compile(r"(?<=[.!?…。！？])[\"'”’)\]]*\s+|\n+")


def kokoro_rows(names: list[str]) -> list[dict[str, str]]:
    return [{"id": v, "name": v[3:].replace("_", " ").title(), "language": KOKORO_LANGS.get(v[0], v[0]),
             "gender": "female" if v[1] == "f" else "male"} for v in names]


def split_text(text: str, limit: int = TTS_MAX_CHARS) -> list[str]:
    """Cut long text into pieces of at most `limit` characters, at sentence ends where possible (then at spaces)."""
    pieces: list[str] = []
    for sentence in (s.strip() for s in SENTENCE_END.split(text)):
        if not sentence:
            continue
        while len(sentence) > limit:   # one very long sentence: cut at the last space before the limit
            cut = sentence.rfind(" ", 0, limit + 1)
            cut = cut if cut > limit // 2 else limit
            pieces.append(sentence[:cut].strip())
            sentence = sentence[cut:].strip()
        if sentence:
            pieces.append(sentence)
    chunks: list[str] = []
    for piece in pieces:   # pack sentences together so each engine call gets as much context as fits
        if chunks and len(chunks[-1]) + 1 + len(piece) <= limit:
            chunks[-1] += " " + piece
        else:
            chunks.append(piece)
    return chunks


def claim_part(shared: Path, index: int) -> bool:
    """Take part `index` of a shared speech job: True for the first caller only (an exclusive create)."""
    try:
        os.close(os.open(shared / f"{index}.claim", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
        return True
    except (FileExistsError, FileNotFoundError):
        return False


def save_part(shared: Path, index: int, audio) -> None:
    """A spoken part (float32 mono at SR, effects applied) for the main job, written atomically."""
    import numpy as np
    tmp = shared / f"{index}.tmp.npy"
    np.save(tmp, np.asarray(audio, dtype=np.float32))
    os.replace(tmp, shared / f"{index}.npy")


def clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, float(value)))


def mix_weights(mix: list[dict]) -> list[tuple[str, float]]:
    """Kokoro voice blend: [{voice, weight}] -> [(voice, share)] with the shares summing to 1. The same voice twice
    is one part with both weights; parts with weight 0 are dropped. At most 3 voices; at least one weight > 0."""
    merged: dict[str, float] = {}
    for part in mix:
        voice = str(part.get("voice", "")).strip()
        weight = float(part.get("weight", 0))
        if not voice:
            raise SpecError("mix: every part needs a voice", field="mix")
        if weight < 0:
            raise SpecError("mix: weights must not be negative", field="mix")
        if weight > 0:
            merged[voice] = merged.get(voice, 0.0) + weight
    if not merged:
        raise SpecError("mix: at least one voice needs a weight above 0", field="mix")
    if len(merged) > 3:
        raise SpecError("mix: blend at most 3 voices", field="mix")
    total = sum(merged.values())
    return [(voice, weight / total) for voice, weight in merged.items()]


def blend_packs(packs: list, shares: list[float]):
    """Weighted mean of Kokoro style-vector packs (each [510, 1, 256]): the blended voice. Works on tensors or arrays."""
    if len(packs) != len(shares) or not packs:
        raise ValueError("one share per pack")
    out = packs[0] * shares[0]
    for pack, share in zip(packs[1:], shares[1:]):
        out = out + pack * share
    return out


def plan_parts(spec: dict, limit: int = TTS_MAX_CHARS) -> list[tuple[str, float, int]]:
    """What the speech op says, in order: (text, speed factor, pause after in ms). `segments` (made by the server from
    the speech markup) or the plain `input`; each piece is cut at sentence ends into parts of at most `limit`
    characters. Between the parts of one piece the `pad_ms` pause applies; after a piece its own `pause_ms`; nothing
    after the very last part unless the markup asked for it. A piece with no words is a pause only ("")."""
    segments = spec.get("segments") or [{"text": spec["input"], "speed": 1.0, "pause_ms": 0}]
    pad = int(spec.get("pad_ms", 160))
    parts: list[tuple[str, float, int]] = []
    for seg in segments:
        text = str(seg.get("text", ""))
        factor = clamp(seg.get("speed", 1.0), 0.5, 2.0)
        pause = int(clamp(seg.get("pause_ms", 0), 0, 5000))
        chunks = [c for c in split_text(text, limit) if re.search(r"\w", c)]
        if not chunks:
            if pause:
                parts.append(("", factor, pause))
            continue
        for i, chunk in enumerate(chunks):
            parts.append((chunk, factor, pause if i == len(chunks) - 1 else pad))
    if not parts:
        parts = [(spec["input"].strip()[:limit], 1.0, 0)]
    return parts


def trim_silence(audio, rate: int = SR, threshold_db: float = -45.0, keep_ms: int = 60):
    """Cut silence from both ends: 10 ms frames whose RMS is under `threshold_db` dBFS, keeping `keep_ms` around the
    speech. Returns (audio, milliseconds removed). All-silent audio is returned unchanged."""
    import numpy as np
    n = len(audio)
    frame = max(1, rate // 100)
    frames = n // frame
    if frames < 2:
        return audio, 0
    rms = np.sqrt(np.mean(np.asarray(audio[: frames * frame], dtype=np.float32).reshape(frames, frame) ** 2, axis=1) + 1e-12)
    loud = np.nonzero(rms > 10 ** (threshold_db / 20))[0]
    if len(loud) == 0:
        return audio, 0
    keep = int(rate * keep_ms / 1000)
    start = max(0, int(loud[0]) * frame - keep)
    end = min(n, (int(loud[-1]) + 1) * frame + keep)
    return audio[start:end], int(round((n - (end - start)) * 1000 / rate))


def output_rate(fmt: str, rate: int) -> int:
    """The sample rate a file of `fmt` is written at when `rate` is asked for (Opus carries only a few rates)."""
    if fmt == "opus" and rate not in OPUS_RATES:
        return 48000
    return rate


def encoder_args(fmt: str, rate: int, normalize: bool, lufs: float) -> list[str] | None:
    """ffmpeg arguments after the s16le 24 kHz input for `fmt`, or None when the PCM is written as it is (WAV and raw PCM
    at 24 kHz without loudness normalisation). loudnorm works at 192 kHz inside, so the rate is always set after it."""
    ext, _mime, args = FORMATS[fmt]
    if args is None and rate == SR and not normalize:
        return None
    if args is None:
        args = ["-c:a", "pcm_s16le", "-f", "wav"] if ext == "wav" else ["-c:a", "pcm_s16le", "-f", "s16le"]
    filters = ["-af", f"loudnorm=I={clamp(lufs, -30, -10):g}:TP=-1.5:LRA=11"] if normalize else []
    return [*filters, "-ar", str(output_rate(fmt, rate)), *args]


def chatterbox_engine_count(value: str | None) -> int:
    """MOONPIE_VOICE_CHATTERBOX_ENGINES -> English Chatterbox copies in all, 1 to MAX_CHATTERBOX_ENGINES."""
    try:
        n = int(str(value).strip()) if value not in (None, "") else 1
    except ValueError:
        print(f"MOONPIE_VOICE_CHATTERBOX_ENGINES={value!r} is not a number: using 1", file=sys.stderr)
        return 1
    return max(1, min(MAX_CHATTERBOX_ENGINES, n))


def seed_everything(seed: int) -> None:
    """Chatterbox samples its speech tokens: the same seed (and settings) gives the same take."""
    import numpy as np
    import torch
    random.seed(seed)
    np.random.seed(seed % (2 ** 32))
    torch.manual_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(seed)


def write_wav(path: Path, pcm: bytes, rate: int = SR) -> None:
    tmp = path.with_name(path.name + ".part")
    with wave.open(str(tmp), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)
    tmp.replace(path)


def voice_label(key: str) -> str:
    """How a cloned voice is named in results: sample:<hash> for one clip, profile:<hash> for a voice profile."""
    return f"profile:{key[8:20]}" if key.startswith("profile:") else f"sample:{key[:12]}"


def tone_of_voice(audio) -> dict:
    """Plain measurements of how something was said (16 kHz mono): loudness, pitch movement, pauses."""
    import librosa
    import numpy as np
    n = len(audio)
    if n < 8000:
        return {}
    frame = 400
    rms = np.sqrt(np.mean(audio[: n // frame * frame].reshape(-1, frame) ** 2, axis=1) + 1e-12)
    active = rms > max(0.006, float(np.percentile(rms, 90)) * 0.12)
    if active.sum() < 8:
        return {}
    f0 = librosa.yin(audio, fmin=70, fmax=420, sr=16000, frame_length=1024, hop_length=frame)
    m = min(len(f0), len(active))
    voiced = f0[:m][active[:m]]
    voiced = voiced[(voiced > 75) & (voiced < 400)]
    if len(voiced) < 8:
        return {}
    st = 12 * np.log2(voiced / np.median(voiced))
    tail = st[-max(3, len(st) // 5):]
    return {"seconds": round(n / 16000, 2), "loud_db": round(float(20 * np.log10(np.mean(rms[active]))), 1),
            "pitch_hz": round(float(np.median(voiced)), 1), "pitch_spread": round(float(np.std(np.clip(st, -12, 12))), 2),
            "end_rise": round(float(np.median(tail)), 2), "speaking_part": round(float(active.mean()), 2)}


def retime(audio, tempo: float = 1.0, semitones: float = 0.0):
    """Speed and pitch changes with Rubber Band (through ffmpeg), keeping the voice's formants. The phase-vocoder
    this replaced (librosa) smeared speech into a hollow, echoing sound."""
    import numpy as np
    cmd = ["ffmpeg", "-v", "error", "-f", "f32le", "-ar", str(SR), "-ac", "1", "-i", "pipe:0", "-af",
           f"rubberband=tempo={tempo:.4f}:pitch={2 ** (semitones / 12):.5f}:formant=preserved:pitchq=quality",
           "-f", "f32le", "-ar", str(SR), "-ac", "1", "pipe:1"]
    try:
        r = subprocess.run(guard(cmd), input=audio.astype(np.float32).tobytes(), capture_output=True, timeout=30,
                           env=child_env())
    except (OSError, subprocess.TimeoutExpired):
        return audio
    out = np.frombuffer(r.stdout[: len(r.stdout) // 4 * 4], dtype=np.float32)
    if r.returncode or len(out) < len(audio) / max(tempo, 0.1) * 0.5:
        return audio   # better the plain voice than no voice
    return out.copy()


def effects(audio, p: dict):
    """The legacy effects chain, in its order: retime (pitch, and speed for Chatterbox), tone tilt, gain, peak limit,
    10 ms fades, trailing pause."""
    import numpy as np
    audio = np.array(audio, dtype=np.float32)   # a copy: the fades below write into it
    tempo = p["speed"] if p["engine"] != "kokoro" else 1.0   # Kokoro changes its own speed while speaking
    if abs(p["pitch"]) > 0.05 or abs(tempo - 1.0) > 0.02:
        audio = retime(audio, tempo, p["pitch"])
    if abs(p["tone"]) > 0.02:   # a gentle tilt: one-pole split at about 1.5 kHz, highs raised or lowered up to 9 dB
        from scipy.signal import lfilter
        a = float(np.exp(-2 * np.pi * 1500 / SR))
        low = lfilter([1 - a], [1, -a], audio).astype(np.float32)
        high = audio - low
        audio = low * 10 ** (-p["tone"] * 4 / 20) + high * 10 ** (p["tone"] * 9 / 20)
    audio = audio * p["gain"]
    peak = float(np.max(np.abs(audio))) if len(audio) else 0.0
    if peak > 0.98:
        audio = audio * (0.98 / peak)
    audio = np.ascontiguousarray(audio, dtype=np.float32)
    n = min(len(audio), SR // 100)   # 10 ms fades hide clicks where sentences meet
    if n:
        ramp = np.linspace(0, 1, n, dtype=np.float32)
        audio[:n] *= ramp
        audio[-n:] *= ramp[::-1]
    if p["pad_ms"]:
        audio = np.concatenate([audio, np.zeros(SR * p["pad_ms"] // 1000, dtype=np.float32)])
    return audio


def to_pcm(audio) -> bytes:
    import numpy as np
    return (np.clip(audio, -1, 1) * 32767).astype(np.int16).tobytes()


# Largest preview event of a streamed speech job: 1 MiB of PCM (about 22 s at 24 kHz), so one long part never makes
# one huge event line.
STREAM_CHUNK_BYTES = 1 << 20


def stream_parts(ctx, pcm: bytes, part: int, parts: int) -> None:
    """The speech op's `stream_pcm`: one part's audio (mono s16le at 24 kHz, before loudness and trimming) as preview
    events of kind "audio", in pieces of at most STREAM_CHUNK_BYTES. A pause-only part of 0 ms sends nothing."""
    for start in range(0, len(pcm), STREAM_CHUNK_BYTES):
        ctx.preview("audio", data=pcm[start:start + STREAM_CHUNK_BYTES], sample_rate=SR, channels=1, format="s16le",
                    part=part, parts=parts)


class VoiceWorker(Worker):
    """The voice worker. The extra speech engines in their own environments (workers/voice-cosyvoice,
    workers/voice-indextts) subclass it: they override the loading, `before_say` and `engine_audio`, and reuse the
    speech op (parts, markup pieces, seeds, effects, encoding) and the sample handling."""
    #: engines that speak with a voice sample (`sample`)
    CLONE_ENGINES: tuple[str, ...] = CHATTERBOX_ENGINES
    #: longest text part one engine call gets
    PART_CHARS: int = TTS_MAX_CHARS

    def __init__(self):
        super().__init__()
        self.M: dict[str, Any] = {}
        self.state = {"kokoro": "off", "chatterbox": "off", "stt": "off", "effects": "off", "chatterbox_error": None,
                      "chatterbox_mtl": "off", "chatterbox_mtl_error": None}
        self.mtl_lock = threading.Lock()   # one multilingual load at a time
        self.mtl_enabled = True
        self.tts_lock = threading.Lock()   # one sentence is spoken at a time
        self.stt_lock = threading.Lock()   # one recording is transcribed at a time
        self.kvoices: list[str] | None = None
        self.kvoices_source = "fallback"
        self.stt_model = os.environ.get("MOONPIE_VOICE_STT_MODEL") or os.environ.get("AVATAR_STT_MODEL", "large-v3-turbo")
        self.cb_thread: threading.Thread | None = None
        self.generation = 0                # bumped by unload(): background threads of an older load stop quietly
        self.sample_dir: Path | None = None
        self.cb_engines = 1                # English Chatterbox copies in all (configure() reads the setting)
        self.engine_pool = None            # cb_engine.EnginePool of the extra copies, while loaded

    # ------------------------------------------------------------------ process setup
    def configure(self, args) -> None:
        if not os.environ.get("NUMBA_CACHE_DIR"):   # librosa's compiled pitch tracker is cached here between starts
            base = Path(os.environ["MOONPIE_HOME"]) / "cache" if os.environ.get("MOONPIE_HOME") \
                else Path.home() / ".cache" / "moonpie"
            os.environ["NUMBA_CACHE_DIR"] = str(base / "numba-voice")
        try:
            Path(os.environ["NUMBA_CACHE_DIR"]).mkdir(parents=True, exist_ok=True)
        except OSError:
            pass
        self.cb_engines = chatterbox_engine_count(os.environ.get("MOONPIE_VOICE_CHATTERBOX_ENGINES"))
        # One job slot per copy, and one more so Kokoro and listening jobs are not stuck behind them.
        self.capacity = max(self.capacity, self.cb_engines + 1)

    @staticmethod
    def nvidia_lib_dirs() -> list[Path]:
        base = Path(sys.prefix) / "lib" / f"python{sys.version_info.major}.{sys.version_info.minor}" / "site-packages" / "nvidia"
        return [base / "cublas" / "lib", base / "cudnn" / "lib"]

    def preload_cuda_libs(self) -> None:
        """CTranslate2 (faster-whisper) opens cuBLAS and cuDNN by name. The pool put the pip-installed copies on
        LD_LIBRARY_PATH (still in manifest.spawn.env); loading them here as well makes a start without that variable
        work too."""
        for d in self.nvidia_lib_dirs():
            for lib in sorted(d.glob("lib*.so.*")):
                if lib.name.startswith("libnvblas"):
                    # NVBLAS is a drop-in BLAS interposer: loaded RTLD_GLOBAL it hijacks numpy's gemm calls and
                    # aborts the process ("CPU Blas library need to be provided"). CTranslate2 does not need it.
                    continue
                try:
                    ctypes.CDLL(str(lib), mode=ctypes.RTLD_GLOBAL)
                except OSError:
                    pass

    def self_check(self) -> list[Check]:
        checks = []
        dirs = self.nvidia_lib_dirs()
        on_path = os.environ.get("LD_LIBRARY_PATH", "").split(":")
        missing = [str(d) for d in dirs if not d.is_dir()]
        checks.append(Check("cuda-libs", not missing, "missing: " + ", ".join(missing) if missing else
                            "cuBLAS and cuDNN are in the environment"))
        absent = [str(d) for d in dirs if str(d) not in on_path]
        checks.append(Check("ld_library_path", not absent, "not on LD_LIBRARY_PATH: " + ", ".join(absent) + " (the worker "
                            "preloads them itself, but set manifest.spawn.env)" if absent else "set", required=False))
        try:
            r = subprocess.run(["ffmpeg", "-hide_banner", "-filters"], capture_output=True, text=True, timeout=20)
            need = [f for f in ("rubberband", "loudnorm", "silenceremove", "highpass") if f" {f} " not in r.stdout]
            checks.append(Check("ffmpeg-filters", not need, "missing filters: " + ", ".join(need) if need else
                                "rubberband, loudnorm, silenceremove, highpass"))
            r = subprocess.run(["ffmpeg", "-hide_banner", "-encoders"], capture_output=True, text=True, timeout=20)
            need = [e for e in ("libmp3lame", "libopus", "aac", "flac") if f" {e} " not in r.stdout]
            checks.append(Check("ffmpeg-encoders", not need, "missing encoders: " + ", ".join(need) if need else
                                "libmp3lame, libopus, aac, flac"))
        except (OSError, subprocess.TimeoutExpired) as exc:
            checks.append(Check("ffmpeg-filters", False, f"{type(exc).__name__}: {exc}"[:200]))
        cache = Path(os.environ.get("NUMBA_CACHE_DIR", ""))
        checks.append(Check("numba-cache", cache.is_dir() and os.access(cache, os.W_OK), str(cache), required=False))
        return checks

    # ------------------------------------------------------------------ loading
    def kokoro_voices(self) -> tuple[list[str], str]:
        try:
            from huggingface_hub import list_repo_files
            names = sorted(Path(f).stem for f in list_repo_files("hexgrad/Kokoro-82M") if f.startswith("voices/"))
            names = [n for n in names if n[0] in KOKORO_LANGS]
            return (names, "hub") if names else (list(KOKORO_FALLBACK), "fallback")
        except Exception:  # noqa: BLE001 - no internet: the built-in list
            return list(KOKORO_FALLBACK), "fallback"

    def kokoro_pipe(self, lang: str):
        from kokoro import KPipeline
        pipes = self.M.setdefault("kpipes", {})
        if lang not in pipes:
            pipes[lang] = KPipeline(lang_code=lang, repo_id="hexgrad/Kokoro-82M", model=self.M["kmodel"])
        return pipes[lang]

    def load(self, options, report):
        import numpy as np
        self.generation += 1
        gen = self.generation
        self.M.clear()
        self.state.update(kokoro="loading", chatterbox="off", stt="loading", effects="loading", chatterbox_error=None)
        self.stt_model = str(options.get("stt_model") or self.stt_model)
        self.preload_cuda_libs()
        try:
            report("loading Kokoro", 0.05)
            from kokoro import KModel
            self.M["kmodel"] = KModel(repo_id="hexgrad/Kokoro-82M").to("cuda").eval()
            self.kvoices, self.kvoices_source = self.kokoro_voices()
            report("warming Kokoro", 0.3)
            pipe = self.kokoro_pipe("a")
            for _ in pipe("Hello there.", voice="af_heart"):
                pass
            self.state["kokoro"] = "ready"
            report(f"loading faster-whisper {self.stt_model}", 0.5)
            from faster_whisper import WhisperModel
            self.M["stt"] = WhisperModel(self.stt_model, device="cuda", compute_type="float16")
            report("warming faster-whisper", 0.85)
            self.M["stt"].transcribe(np.zeros(16000, dtype=np.float32), beam_size=1, language="en")
            self.state["stt"] = "ready"
        except Exception:
            self.state.update(kokoro="failed" if self.state["kokoro"] != "ready" else "ready", stt="failed")
            self.M.clear()
            raise
        threading.Thread(target=self.warm_effects, args=(gen,), name="warm-effects", daemon=True).start()
        # Chatterbox Multilingual loads on its first request (about 3 GB more VRAM); load option
        # {"chatterbox_mtl": false} refuses it instead.
        self.mtl_enabled = bool(options.get("chatterbox_mtl", True))
        self.state.update(chatterbox_mtl="off", chatterbox_mtl_error=None)
        if options.get("chatterbox", True):
            # The expressive engine loads after the scheduler sees the worker as ready (about 20 s more).
            self.cb_thread = threading.Thread(target=self.load_chatterbox, args=(gen,), name="load-chatterbox", daemon=True)
            self.cb_thread.start()
        return {"stt_model": self.stt_model, "kokoro_voices": len(self.kvoices), "kokoro_voices_source": self.kvoices_source}

    def load_chatterbox(self, gen: int) -> None:
        if self.state["chatterbox"] in ("loading", "ready"):
            return
        self.state.update(chatterbox="loading", chatterbox_error=None)
        try:
            import torch
            from cb_engine import speed_patches
            from chatterbox.tts import ChatterboxTTS
            speed_patches()
            model = ChatterboxTTS.from_pretrained(device="cuda")
            if gen != self.generation:
                return
            with self.tts_lock, torch.no_grad():
                model.generate("Ready.")
            if gen != self.generation:
                return
            self.M["cb"] = model
            self.M["cb_default"] = model.conds
            self.M["cb_sample"] = None
            self.state["chatterbox"] = "ready"
            if self.cb_engines > 1:
                from cb_engine import EnginePool
                self.engine_pool = EnginePool(self.cb_engines - 1, log=lambda m: print(m, file=sys.stderr, flush=True))
        except Exception as e:  # noqa: BLE001 - Kokoro and listening keep working without it
            if gen == self.generation:
                self.state.update(chatterbox="failed", chatterbox_error=f"{type(e).__name__}: {e}"[:300])

    def warm_effects(self, gen: int) -> None:
        """librosa compiles its pitch-tracking code on first use (many seconds): do it before anyone asks."""
        try:
            import numpy as np
            x = (np.sin(np.arange(SR) * 0.05) * 0.1).astype(np.float32)
            tone_of_voice(x[:16000])
            if gen == self.generation:
                self.state["effects"] = "ready"
        except Exception as e:  # noqa: BLE001
            if gen == self.generation:
                self.state["effects"] = f"failed: {e}"[:200]

    def unload(self) -> None:
        self.generation += 1
        thread = self.cb_thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=120)
        pool, self.engine_pool = self.engine_pool, None
        if pool is not None:
            pool.close()   # waits for a sentence in progress, then the processes exit and free their VRAM
        with self.tts_lock, self.stt_lock:
            self.M.clear()
        self.cb_thread = None
        self.state.update(kokoro="off", chatterbox="off", stt="off", effects="off", chatterbox_error=None,
                          chatterbox_mtl="off", chatterbox_mtl_error=None)
        sysutil.release_cuda()

    def shutdown(self) -> None:
        if self.sample_dir is not None:
            import shutil
            shutil.rmtree(self.sample_dir, ignore_errors=True)

    def health(self):
        engines = {"chatterbox_engines": {"configured": self.cb_engines, **(self.engine_pool.status() if self.engine_pool else {})}}
        return {**self.state, **engines, "stt_model": self.stt_model, "kokoro_voices": len(self.kvoices or KOKORO_FALLBACK),
                "kokoro_voices_source": self.kvoices_source if self.kvoices else "fallback"}

    # ------------------------------------------------------------------ validation
    def check(self, op, spec):
        if op == "speech":
            voice = spec["voice"].strip()
            spec["voice"] = OPENAI_VOICES.get(voice.lower(), voice)
            if not spec["input"].strip():
                raise SpecError("input: must not be empty", field="input")
            if spec.get("sample") and spec["engine"] not in self.CLONE_ENGINES:
                # The legacy /tts ignored a sample with the Fast engine (the tts op still does). The public op says
                # so instead of silently speaking in another voice.
                raise SpecError("sample: a copied voice needs engine \"chatterbox\"", field="sample")
            if spec.get("mix") and spec["engine"] != "kokoro":
                raise SpecError("mix: blending voices needs engine \"kokoro\"", field="mix")
        return spec

    # ------------------------------------------------------------------ helpers
    @staticmethod
    def acquire(lock: threading.Lock, ctx) -> None:
        """Wait for a model lock, giving up at once when the job is cancelled."""
        while not lock.acquire(timeout=0.1):
            ctx.check_cancelled()

    def resolve_sample(self, ref: Any, ctx) -> tuple[str | None, str | None]:
        """A Chatterbox voice sample -> (file path, content hash). Empty reference or a missing file -> the built-in
        voice (the legacy worker also fell back when the voice file had been deleted)."""
        if not ref:
            return None, None
        try:
            data = ctx.read_blob(ref, MAX_SAMPLE_BYTES, "sample")
        except SpecError as exc:
            if exc.http_status == 404:
                ctx.log("The voice sample was not found; using the built-in voice", level="warning")
                return None, None
            raise
        key = hashlib.sha256(data).hexdigest()
        if isinstance(ref, dict) and "path" in ref:
            return str(ctx.resolve_input(ref["path"], "sample")), key
        if self.sample_dir is None:
            self.sample_dir = Path(tempfile.mkdtemp(prefix="moonpie-voice-samples-"))
        path = self.sample_dir / f"{key}.wav"
        if not path.exists():
            tmp = path.with_name(path.name + f".{threading.get_ident()}.part")
            tmp.write_bytes(data)
            tmp.replace(path)
        return str(path), key

    def kokoro_say(self, p: dict, ctx):
        import numpy as np
        known = self.kvoices or KOKORO_FALLBACK
        mix = p.get("mix") or []
        voice = mix[0][0] if mix else (p["voice"] if p["voice"] in known else "af_heart")
        lang = p.get("language") or voice[0]
        pipe = self.kokoro_pipe(lang if lang in KOKORO_LANGS else voice[0])
        if mix:   # a blend: the weighted mean of the voices' style vectors
            pack = blend_packs([pipe.load_voice(v) for v, _ in mix], [w for _, w in mix])
            voice = "+".join(f"{v}:{w:.2f}" for v, w in mix)
        else:
            pack = pipe.load_voice(voice)
        if not mix and p["voice2"] and p["voice2"] in known and p["voice2"] != voice and p["blend"] > 0:
            pack = pack * (1 - p["blend"]) + pipe.load_voice(p["voice2"]) * p["blend"]
        out = []
        for r in pipe(p["text"], voice=pack, speed=p["speed"]):
            ctx.check_cancelled()
            o = r.audio if hasattr(r, "audio") else r[2]
            if o is not None:
                out.append(o.detach().cpu().numpy() if hasattr(o, "detach") else np.asarray(o))
        p["voice_used"] = voice
        return np.concatenate(out) if out else np.zeros(SR // 10, dtype=np.float32)

    def wait_for_chatterbox(self, ctx) -> None:
        for _ in range(120):   # asked for while it is still loading (just after power-on): wait rather than fail
            if self.state["chatterbox"] != "loading":
                break
            ctx.sleep(0.5)
        if self.state["chatterbox"] == "off":
            raise JobError("The expressive voice is not enabled on this worker", code="failed", http_status=503)
        if self.state["chatterbox"] != "ready":
            raise JobError("The expressive voice is still loading; try again in a few seconds", code="failed",
                           retryable=True, http_status=503)

    def ensure_mtl(self, ctx) -> None:
        """Chatterbox Multilingual, loaded on its first request (same weights repo, its t3_23lang model)."""
        if not self.mtl_enabled:
            raise JobError("Chatterbox Multilingual is switched off on this worker (load option chatterbox_mtl)",
                           code="failed", http_status=503)
        if self.state["chatterbox_mtl"] == "ready":
            return
        gen = self.generation
        self.acquire(self.mtl_lock, ctx)
        try:
            if self.state["chatterbox_mtl"] == "ready":
                return
            self.state.update(chatterbox_mtl="loading", chatterbox_mtl_error=None)
            ctx.stage("loading Chatterbox Multilingual")
            try:
                from chatterbox.mtl_tts import ChatterboxMultilingualTTS
                model = ChatterboxMultilingualTTS.from_pretrained(device="cuda")
            except Exception as e:  # noqa: BLE001
                self.state.update(chatterbox_mtl="failed", chatterbox_mtl_error=f"{type(e).__name__}: {e}"[:300])
                if "out of memory" in str(e).lower():
                    raise
                raise JobError(f"Chatterbox Multilingual could not be loaded: {e}"[:300], code="failed", http_status=503) from e
            if gen != self.generation:
                raise JobError("The worker was unloaded while Chatterbox Multilingual loaded", code="failed", retryable=True)
            self.M["mtl"], self.M["mtl_default"], self.M["mtl_sample"] = model, model.conds, None
            self.state["chatterbox_mtl"] = "ready"
        finally:
            self.mtl_lock.release()

    def chatterbox_say(self, p: dict, ctx):
        mtl = p["engine"] == "chatterbox_mtl"
        model = self.M["mtl" if mtl else "cb"]
        default, cache = ("mtl_default", "mtl_sample") if mtl else ("cb_default", "cb_sample")
        path, key = p["sample_path"], p["sample_key"]
        refs = p.get("references") or []
        if key != self.M[cache]:   # voice conditioning is computed once per voice, not per sentence
            if len(refs) >= 2:
                from multiref import prepare_multi_conditionals
                try:
                    p["profile"] = prepare_multi_conditionals(model, [r["path"] for r in refs], exaggeration=p["exaggeration"])
                except Exception as exc:  # noqa: BLE001
                    model.conds = self.M[default]
                    self.M[cache] = None
                    if "out of memory" in str(exc).lower():
                        raise
                    raise SpecError("references: the voice's recordings could not be read as audio", field="references") from exc
            elif path:
                try:
                    model.prepare_conditionals(path, exaggeration=p["exaggeration"])
                except Exception as exc:  # noqa: BLE001 - not audio, or too short to condition on
                    model.conds = self.M[default]
                    self.M[cache] = None
                    if "out of memory" in str(exc).lower():
                        raise
                    raise SpecError("sample: this voice sample could not be read as audio", field="sample") from exc
            else:
                model.conds = self.M[default]
            self.M[cache] = key
        if not mtl:
            self.use_speech_adapter(p.get("adapter"))
        ctx.check_cancelled()
        extra = {"language_id": p.get("language_id") or "en"} if mtl else {}
        wav = model.generate(p["text"], exaggeration=p["exaggeration"], cfg_weight=p["cfg"], temperature=p["temperature"],
                             top_p=p.get("top_p", 1.0), min_p=p.get("min_p", 0.05),
                             repetition_penalty=p.get("repetition_penalty", 2.0 if mtl else 1.2), **extra)
        p["voice_used"] = voice_label(key) if key else f"{p['engine'].replace('_', '-')}-default"
        return wav.squeeze(0).detach().cpu().float().numpy()

    def say_on_any_copy(self, p: dict, ctx):
        """English Chatterbox on whichever copy frees up first: the worker's own (under `tts_lock`, which Kokoro
        shares) or an extra engine. None means the worker's own copy is free: the caller speaks with it as before."""
        from cb_engine import EngineError
        pool = self.engine_pool
        while True:
            ctx.check_cancelled()
            if self.tts_lock.acquire(blocking=False):
                self.tts_lock.release()
                return None
            engine = pool.take(timeout=0.25)
            if engine is not None:
                break
        try:
            request = {"text": p["text"], "exaggeration": p["exaggeration"], "cfg": p["cfg"],
                       "temperature": p["temperature"], "top_p": p.get("top_p", 1.0), "min_p": p.get("min_p", 0.05),
                       "repetition_penalty": p.get("repetition_penalty", 1.2), "seed": p.get("seed"),
                       "sample_path": p["sample_path"], "sample_key": p["sample_key"],
                       "references": [r["path"] for r in (p.get("references") or [])]}
            try:
                wav, profile = engine.say(request)
            except EngineError as exc:
                if exc.kind == "references":
                    raise SpecError("references: the voice's recordings could not be read as audio", field="references") from exc
                if exc.kind == "sample":
                    raise SpecError("sample: this voice sample could not be read as audio", field="sample") from exc
                if exc.kind == "oom":
                    raise RuntimeError(f"CUDA out of memory in Chatterbox engine {engine.index}: {exc}") from exc
                raise JobError(f"Chatterbox engine {engine.index} failed: {exc}"[:300], code="failed", retryable=True) from exc
            except (EOFError, OSError) as exc:
                raise JobError(f"Chatterbox engine {engine.index} stopped while speaking", code="failed", retryable=True) from exc
        finally:
            pool.give_back(engine)
        if profile is not None:
            p["profile"] = profile
        p["voice_used"] = voice_label(p["sample_key"]) if p["sample_key"] else "chatterbox-default"
        return wav

    def before_say(self, p: dict, ctx) -> None:
        """Wait for (or load) the engine, before the speaking lock is taken."""
        if p["engine"] == "chatterbox":
            self.wait_for_chatterbox(ctx)   # before the lock: the loader needs the lock for its own first sentence
        elif p["engine"] == "chatterbox_mtl":
            self.ensure_mtl(ctx)

    def engine_audio(self, p: dict, ctx):
        """One piece of text -> float32 mono at SR (24 kHz), before the effects chain. Runs under `tts_lock`."""
        return self.chatterbox_say(p, ctx) if p["engine"] in CHATTERBOX_ENGINES else self.kokoro_say(p, ctx)

    def say(self, p: dict, ctx):
        """One piece of text (at most 1200 characters) -> float32 mono 24 kHz with the effects chain applied."""
        import torch
        self.before_say(p, ctx)
        if p["engine"] == "chatterbox" and self.engine_pool is not None and not p.get("adapter"):
            audio = self.say_on_any_copy(p, ctx)
            if audio is not None:
                return effects(audio, p)
        self.acquire(self.tts_lock, ctx)
        try:
            if p.get("seed") is not None:
                seed_everything(int(p["seed"]))
            with torch.no_grad():
                audio = self.engine_audio(p, ctx)
        finally:
            self.tts_lock.release()
        return effects(audio, p)

    def tts_params(self, spec: dict, ctx) -> dict:
        defaults = {"voice": "", "voice2": "", "blend": 0.0, "speed": 1.0, "pitch": 0.0, "tone": 0.0, "gain": 1.0,
                    "exaggeration": 0.5, "cfg": 0.5, "temperature": 0.8, "pad_ms": 160}
        p = {"engine": spec["engine"], **{k: spec.get(k, d) for k, d in defaults.items()}}
        for key, default in (("top_p", 1.0), ("min_p", 0.05), ("repetition_penalty", 1.2), ("seed", None), ("language", ""),
                             ("language_id", "")):
            p[key] = spec.get(key, default)
        if p["repetition_penalty"] is None:   # each Chatterbox model's own default
            p["repetition_penalty"] = 2.0 if spec["engine"] == "chatterbox_mtl" else 1.2
        p["sample_path"], p["sample_key"] = (self.resolve_sample(spec.get("sample"), ctx)
                                             if spec["engine"] in self.CLONE_ENGINES else (None, None))
        p["references"] = self.resolve_references(spec.get("references") or [], ctx) \
            if spec["engine"] in self.CLONE_ENGINES else []
        p["adapter"] = (str(ctx.resolve_input(spec["speech_adapter"]["path"], "speech_adapter"))
                        if spec.get("speech_adapter") and spec["engine"] == "chatterbox" else None)
        if p["references"]:
            from multiref import references_key
            p["sample_key"] = "profile:" + references_key([r["path"] for r in p["references"]])
        return p

    @staticmethod
    def resolve_references(refs: list, ctx) -> list[dict]:
        """A voice profile's recordings ({path, text}) -> those that exist, paths confined like any input. Missing
        files are skipped (a sample deleted while the request waited)."""
        out = []
        for ref in refs:
            try:
                path = ctx.resolve_input(ref["path"], "references")
            except SpecError as exc:
                if exc.http_status == 404:   # deleted while the request waited: speak with the others
                    continue
                raise
            out.append({"path": str(path), "text": (ref.get("text") or "").strip()})
        return out

    # ------------------------------------------------------------------ ops
    def run(self, job, ctx):
        return getattr(self, "op_" + job.op)(job.spec, ctx)

    def op_tts(self, spec, ctx):
        """Legacy POST /tts: one sentence -> mono 16-bit PCM at 24 kHz."""
        t = time.time()
        p = self.tts_params(spec, ctx)
        p["text"] = spec["text"]
        ctx.stage("speaking")
        pcm = to_pcm(self.say(p, ctx))
        if spec["stream_pcm"]:   # first, so the avatar turn has the sound before the file exists
            ctx.preview("audio", data=pcm, sample_rate=SR, channels=1, format="s16le")
        write_wav(ctx.path("speech.wav"), pcm)
        ctx.add_output("speech.wav", "audio", sample_rate=SR, channels=1)
        return {"sample_rate": SR, "seconds": round(time.time() - t, 3), "duration_s": round(len(pcm) / 2 / SR, 3),
                "samples": len(pcm) // 2, "engine": p["engine"], "voice": p["voice_used"]}

    def part_chars(self, engine: str) -> int:
        """Longest text part one engine call gets."""
        return min(self.PART_CHARS, CHATTERBOX_PART_CHARS) if engine in CHATTERBOX_ENGINES else self.PART_CHARS

    def await_part(self, shared: Path, index: int, ctx):
        """The audio of a part a helper claimed, once it is written; None when the helper gave it back or went quiet."""
        import numpy as np
        done, claim = shared / f"{index}.npy", shared / f"{index}.claim"
        while True:
            ctx.check_cancelled()
            if done.exists():
                return np.load(done)
            try:
                if time.time() - claim.stat().st_mtime > HELP_STALE_S:
                    return None
            except FileNotFoundError:   # given back: the helper failed or was cancelled
                return None
            time.sleep(0.2)

    def help_speech(self, shared: Path, spoken: list[int], speak, p: dict, ctx) -> dict:
        """A helper job of a shared speech job (`help_dir` = the main job's `parts` folder): speak unclaimed parts from
        the end until none is left, each into `<index>.npy`. Writes no output of its own. A part it cannot finish
        (an error, a cancel) is given back, so the main job speaks it."""
        t = time.time()
        done: list[int] = []
        if spoken and shared.is_dir():
            self.before_say(p, ctx)   # the engine first: a claim is only taken when it can be spoken at once
        for i in reversed(spoken):
            ctx.check_cancelled()
            if not shared.is_dir() or (shared / "done").exists():
                break
            if not claim_part(shared, i):
                continue
            try:
                ctx.stage(f"speaking part {i + 1} for another job")
                save_part(shared, i, speak(i))
            except BaseException:
                (shared / f"{i}.claim").unlink(missing_ok=True)
                raise
            done.append(i)
        return {"helper": True, "parts_spoken": sorted(done), "engine": p["engine"], "seconds": round(time.time() - t, 3)}

    def op_speech(self, spec, ctx):
        """OpenAI-style speech synthesis: long text, any of the OpenAI containers, plus the studio's controls."""
        import numpy as np
        t = time.time()
        known = self.kvoices or KOKORO_FALLBACK
        mix = mix_weights(spec["mix"]) if spec.get("mix") else []
        if spec["engine"] == "kokoro":
            unknown = [v for v, _ in mix if v not in known]
            if unknown:
                raise SpecError(f"mix: unknown voice {unknown[0]!r}. Use Kokoro voice ids (see the voices op)", field="mix")
            if not mix and spec["voice"] not in known:
                raise SpecError(f"voice: unknown voice {spec['voice']!r}. Use a Kokoro voice id (see the voices op) or one "
                                "of " + ", ".join(OPENAI_VOICES), field="voice")
        p = self.tts_params(spec, ctx)
        p["mix"] = mix if spec["engine"] == "kokoro" else []
        asked = spec["speed"]
        base = clamp(asked, 0.5, 2.0)   # the engines' own range
        p["speed"] = base
        seed = spec["seed"] if spec["seed"] is not None else random.randrange(MAX_SEED)
        parts = plan_parts(spec, self.part_chars(spec["engine"]))

        def speak(i: int):
            text, factor, pause = parts[i]
            q = dict(p, text=text, speed=clamp(base * factor, 0.5, 2.0), pad_ms=pause, seed=(seed + i) % (MAX_SEED + 1))
            audio = self.say(q, ctx)
            p["voice_used"] = q["voice_used"]
            return audio

        spoken = [i for i, (text, _, _) in enumerate(parts) if text]
        shareable = spec["engine"] in CHATTERBOX_ENGINES and len(spoken) > 1
        if spec.get("help_dir"):
            # Written to (claims and parts): confined to the write roots like output_dir (SEC-33).
            return self.help_speech(confine_write(spec["help_dir"], "help_dir"), spoken if shareable else [], speak, p, ctx)
        stream = bool(spec.get("stream_pcm"))
        # A streamed request is spoken in order by this job: helpers would finish the end first.
        shared = Path(ctx.path("parts")) if spec.get("split") and shareable and not stream else None
        said: dict[int, Any] = {}
        helped = 0
        streamed = [0]   # parts (spoken or pause-only) already sent as preview audio, in order

        def tick() -> None:
            ctx.progress(len(said) / len(spoken), f"part {len(said)} of {len(spoken)}", step=len(said), steps=len(spoken))

        def send_ready() -> None:
            """stream_pcm: send every part that is ready, in order, as preview events of kind "audio"."""
            while streamed[0] < len(parts):
                i = streamed[0]
                text, _, pause = parts[i]
                if text and i not in said:
                    return
                chunk = said[i] if text else np.zeros(SR * pause // 1000, dtype=np.float32)
                stream_parts(ctx, to_pcm(chunk), i, len(parts))
                streamed[0] += 1

        if shared is None:
            if stream:
                send_ready()   # a markup pause before the first words
            for i in spoken:
                ctx.check_cancelled()
                ctx.stage(f"speaking part {len(said) + 1} of {len(spoken)}", len(said) / len(spoken))
                said[i] = speak(i)
                tick()
                if stream:
                    send_ready()
        else:
            # Shared out (see help_speech): helper jobs on other replicas take parts from the end, this job from the
            # start, each part claimed once; then the parts the helpers took are waited for. A part whose helper went
            # away (failed, cancelled, never delivered) is spoken here, so the result never depends on a helper.
            shared.mkdir(parents=True, exist_ok=True)
            self.before_say(p, ctx)   # the engine first: a claim is only taken when it can be spoken at once
            for i in spoken:
                ctx.check_cancelled()
                if claim_part(shared, i):
                    ctx.stage(f"speaking part {i + 1} of {len(parts)}", len(said) / len(spoken))
                    said[i] = speak(i)
                    tick()
            for i in spoken:
                if i in said:
                    continue
                ctx.stage(f"waiting for part {i + 1} of {len(parts)} from another GPU", len(said) / len(spoken))
                said[i] = self.await_part(shared, i, ctx)
                if said[i] is None:
                    said[i] = speak(i)
                else:
                    helped += 1
                tick()
            (shared / "done").touch()
        if "voice_used" not in p and spoken:   # every part came from helpers: the name chatterbox_say gives the voice
            key = p.get("sample_key")
            p["voice_used"] = voice_label(key) if key else f"{p['engine'].replace('_', '-')}-default"
        audio_parts = []
        for i, (text, _, pause) in enumerate(parts):
            if text:
                audio_parts.append(said[i])
            elif pause:
                audio_parts.append(np.zeros(SR * pause // 1000, dtype=np.float32))
        audio = np.concatenate(audio_parts) if audio_parts else np.zeros(SR // 10, dtype=np.float32)
        if shared is not None:
            import shutil
            shutil.rmtree(shared, ignore_errors=True)
        trimmed = 0
        if spec["trim_silence"]:
            audio, trimmed = trim_silence(audio)
        pcm = to_pcm(audio)
        fmt = spec["response_format"]
        ext, mime, _ = FORMATS[fmt]
        rate = output_rate(fmt, int(spec["sample_rate"]))
        name = f"speech.{ext}"
        target = ctx.path(name)
        ctx.stage("encoding")
        args = encoder_args(fmt, int(spec["sample_rate"]), bool(spec["normalize"]), float(spec["loudness_lufs"]))
        if args is None and ext == "wav":
            write_wav(target, pcm)
        elif args is None:
            tmp = target.with_name(target.name + ".part")
            tmp.write_bytes(pcm)
            tmp.replace(target)
        else:
            tmp = target.with_name("speech.part." + ext)
            r = subprocess.run(guard(["ffmpeg", "-y", "-v", "error", "-f", "s16le", "-ar", str(SR), "-ac", "1", "-i", "pipe:0",
                                      *args, str(tmp)]), input=pcm, capture_output=True, timeout=300, env=child_env())
            if r.returncode or not tmp.exists():
                tmp.unlink(missing_ok=True)
                raise JobError(f"The audio could not be encoded as {ext}: "
                               f"{r.stderr.decode('utf-8', 'replace')[-300:]}", code="failed")
            tmp.replace(target)
        ctx.add_output(name, "audio", mime=mime, sample_rate=rate, channels=1)
        return {"sample_rate": rate, "seconds": round(time.time() - t, 3), "duration_s": round(len(pcm) / 2 / SR, 3),
                "engine": p["engine"], "voice": p.get("voice_used", spec["voice"]), "response_format": fmt,
                "speed": base, "speed_requested": asked, "parts": len(parts), "parts_from_other_gpus": helped, "characters": len(spec["input"]),
                "seed": seed, "normalized": bool(spec["normalize"]), "trimmed_ms": trimmed,
                "segments": len(spec["segments"] or []), "streamed": stream}

    def decode_audio(self, spec, ctx, rate: int):
        """The `audio` blob -> float32 mono at `rate`. `format` pcm_s16le_16k is the legacy raw body; auto = ffmpeg."""
        import numpy as np
        raw = ctx.read_blob(spec["audio"], MAX_STT_BYTES, "audio")
        if spec["format"] != "pcm_s16le_16k":
            # Typed by its first bytes, never probed by ffmpeg: a playlist (DASH, HLS) would make ffmpeg fetch URLs.
            demuxer = sniff_input_format(raw)
            if demuxer is None:
                raise SpecError("audio: this file could not be read as audio (send WAV, MP3, M4A, OGG, WebM or FLAC)",
                                field="audio")
            src = ctx.path("input.audio")   # a file, not a pipe: MP4/M4A need to seek
            src.write_bytes(raw)
            try:
                r = subprocess.run(guard(["ffmpeg", "-v", "error", *demuxer, "-i", str(src), "-vn", "-f", "s16le",
                                          "-ar", str(rate), "-ac", "1", "pipe:1"]),
                                   capture_output=True, timeout=300, env=child_env())
            finally:
                src.unlink(missing_ok=True)
            if r.returncode or not r.stdout:
                raise SpecError("audio: this file could not be read as audio", field="audio")
            raw = r.stdout
        return np.frombuffer(raw[: len(raw) // 2 * 2], dtype=np.int16).astype(np.float32) / 32768.0

    def op_stt(self, spec, ctx):
        """Legacy POST /stt: mono 16-bit PCM at 16 kHz -> text, language, how it was said."""
        language = spec["language"]
        audio = self.decode_audio(spec, ctx, 16000)
        if len(audio) < 3200:   # under 0.2 s: nothing was said
            return {"text": "", "language": language, "seconds": 0, "tone": {}, "segments": []}
        t = time.time()
        ctx.stage("listening")
        self.acquire(self.stt_lock, ctx)
        try:
            try:
                # `words`: each word's own time too (lyric videos: a segment can start long before its first word).
                segments, info = self.M["stt"].transcribe(audio, language=language or None, beam_size=1,
                                                          condition_on_previous_text=False, vad_filter=False,
                                                          no_speech_threshold=0.6,
                                                          word_timestamps=bool(spec.get("words")))
            except ValueError as exc:
                if "language" in str(exc).lower():
                    raise SpecError(f"language: {language!r} is not a language code the listening model knows",
                                    field="language") from exc
                raise
            parts, timed = [], []
            for s in segments:   # the model runs while this generator is read
                ctx.check_cancelled()
                if s.no_speech_prob < 0.8:
                    parts.append(s.text.strip())
                    if s.text.strip():
                        item = {"start": round(float(s.start), 3), "end": round(float(s.end), 3), "text": s.text.strip()}
                        if spec.get("words") and getattr(s, "words", None):
                            item["words"] = [{"start": round(float(w.start), 3), "end": round(float(w.end), 3),
                                              "text": w.word.strip()} for w in s.words if w.word.strip()]
                        timed.append(item)
            text, lang = " ".join(p for p in parts if p), info.language
        finally:
            self.stt_lock.release()
        tone = {}
        try:
            tone = tone_of_voice(audio) if text else {}
        except Exception:  # noqa: BLE001 - the words matter more than the measurements
            tone = {}
        # `segments`: the same words with their times (seconds), for re-timing a translation (avatar video translate).
        return {"text": text.strip(), "language": lang, "seconds": round(time.time() - t, 3), "tone": tone, "segments": timed}

    def op_voices(self, spec, ctx):
        """Legacy GET /voices. Without a loaded model: the built-in list, or the hub list when `refresh` is set."""
        names, source = self.kvoices, self.kvoices_source
        if names is None:
            names, source = self.kokoro_voices() if spec["refresh"] else (list(KOKORO_FALLBACK), "fallback")
        elif spec["refresh"] and source != "hub":
            names, source = self.kokoro_voices()
            if source == "hub":
                self.kvoices, self.kvoices_source = names, source
        return {"kokoro": kokoro_rows(names), "source": source, "openai": dict(OPENAI_VOICES)}

    def op_make_voice_sample(self, spec, ctx):
        """Legacy make_voice(): a voice sample for the Expressive engine. Up to 20 s of speech, silence at the start
        removed, rumble cut, loudness evened out, mono 24 kHz."""
        data = ctx.read_blob(spec["audio"], MAX_SAMPLE_BYTES, "The recording")
        raw, wav = ctx.path("sample.upload"), ctx.path("sample.wav")
        if spec["input_format"] == "pcm_s16le_16k":
            input_format = ["-f", "s16le", "-ar", "16000", "-ac", "1"]
        else:
            input_format = sniff_input_format(data)
            if input_format is None:
                raise SpecError("That recording could not be read, or holds less than 3 seconds of speech", field="audio")
        raw.write_bytes(data)
        ctx.stage("cleaning the recording")
        try:
            r = subprocess.run(guard(["ffmpeg", "-y", "-v", "error", *input_format, "-i", str(raw), "-ac", "1",
                                      "-ar", "24000", "-af", "highpass=f=70,silenceremove=start_periods=1:"
                                      "start_threshold=-45dB:start_silence=0.1,loudnorm=I=-20", "-t", "20", str(wav)]),
                               capture_output=True, text=True, timeout=300, env=child_env())
            failed = bool(r.returncode)
        except (OSError, subprocess.TimeoutExpired):
            failed = True
        finally:
            raw.unlink(missing_ok=True)
        if failed or not wav.exists() or wav.stat().st_size < MIN_SAMPLE_BYTES:
            wav.unlink(missing_ok=True)
            raise SpecError("That recording could not be read, or holds less than 3 seconds of speech", field="audio")
        with wave.open(str(wav), "rb") as w:
            seconds = w.getnframes() / float(w.getframerate() or SR)
        ctx.add_output("sample.wav", "audio", sample_rate=SR, channels=1)
        return {"seconds": round(seconds, 2), "sample_rate": SR, "bytes": wav.stat().st_size,
                "sha256": hashlib.sha256(wav.read_bytes()).hexdigest()}

    # ------------------------------------------------------------------ speech voice models (speech_finetune.py)
    def use_speech_adapter(self, path: str | None) -> None:
        """Merge a voice's speech model into the English T3 (or take the merged one out). Under tts_lock."""
        from moonpie_worker import lora_lite
        from speech_finetune import PREFIX
        current = self.M.get("cb_adapter")
        if current is not None and current.key == path:
            return
        self.drop_speech_adapter()
        if not path:
            return
        merged = lora_lite.Merged(self.M["cb"].t3)
        try:
            merged.apply(path, 1.0, PREFIX)
        except ValueError as exc:
            raise SpecError(f"speech_adapter: {exc}", field="speech_adapter") from exc
        merged.key = path
        self.M["cb_adapter"] = merged

    def drop_speech_adapter(self) -> None:
        merged = self.M.get("cb_adapter")
        if merged is not None:
            merged.restore()
            self.M["cb_adapter"] = None

    def op_finetune_speech(self, spec, ctx):
        """Train a speech voice model (a LoRA on Chatterbox's T3) on a voice profile's kept speech recordings. Uses the
        worker's own Chatterbox copy (the extra engines keep speaking) and its Whisper for cutting long clips."""
        import speech_finetune
        self.wait_for_chatterbox(ctx)
        if self.state["stt"] != "ready":
            raise JobError("Listening (Whisper) is not ready on this worker; try again in a minute",
                           code="failed", retryable=True)
        self.acquire(self.tts_lock, ctx)
        try:
            return speech_finetune.run(self, spec, ctx)
        finally:
            self.tts_lock.release()

    # ------------------------------------------------------------------ voice profiles
    def op_check_sample(self, spec, ctx):
        """One recording of a voice profile -> checked, trimmed, cleaned (sample.wav), transcribed and pitch-tracked.

        Speech is kept at 24 kHz (what every speech engine reads), singing at 44.1 kHz (what Seed-VC sings at). See
        sample_check.py for the measurements and thresholds."""
        import numpy as np
        import sample_check as sc
        kind = spec["kind"]
        rate = 44100 if kind == "singing" else SR
        data = ctx.read_blob(spec["audio"], MAX_STT_BYTES, "audio")
        demuxer = sniff_input_format(data)
        if demuxer is None:
            raise SpecError("audio: this file could not be read as audio (send WAV, MP3, M4A, OGG, WebM or FLAC)",
                            field="audio")
        src = ctx.path("input.audio")
        src.write_bytes(data)
        clip = []
        if spec.get("start") is not None:
            clip += ["-ss", str(float(spec["start"]))]
        if spec.get("end") is not None:
            clip += ["-t", str(max(0.1, float(spec["end"]) - float(spec.get("start") or 0)))]
        ctx.stage("reading the recording", 0.05)
        try:
            r = subprocess.run(guard(["ffmpeg", "-v", "error", *demuxer, *clip, "-i", str(src), "-vn", "-t", "900",
                                      "-ac", "1", "-ar", str(rate), "-f", "f32le", "pipe:1"]),
                               capture_output=True, timeout=300, env=child_env())
        finally:
            src.unlink(missing_ok=True)
        if r.returncode or not r.stdout:
            raise SpecError("audio: this file could not be read as audio", field="audio")
        x = np.frombuffer(r.stdout[: len(r.stdout) // 4 * 4], dtype=np.float32)
        clipping = sc.clipping_fraction(x)
        peak_db = round(sc.db(float(np.abs(x).max()) if len(x) else 0.0), 1)
        noise_db, signal_db = sc.noise_and_signal(x, rate)
        snr = None if noise_db is None or signal_db is None else round(signal_db - noise_db, 1)
        spans = sc.trim_plan(x, rate, speech=kind == "speech")
        trimmed = sc.apply_spans(x, spans, rate)[: int(sc.MAX_SECONDS * rate)]
        trimmed_seconds = round(max(0.0, (len(x) - len(trimmed)) / rate), 2)
        denoise = sc.denoise_filter(snr, noise_db) if sc.should_denoise(spec["denoise"], snr, noise_db) else None
        ctx.stage("cleaning", 0.2)
        raw = ctx.path("trimmed.f32")
        raw.write_bytes(trimmed.astype(np.float32).tobytes())
        out = ctx.path("sample.wav")
        try:
            r = subprocess.run(guard(["ffmpeg", "-y", "-v", "error", "-f", "f32le", "-ar", str(rate), "-ac", "1",
                                      "-i", str(raw), "-af", sc.clean_filters(kind, denoise), "-ar", str(rate),
                                      "-ac", "1", "-c:a", "pcm_s16le", str(out)]),
                               capture_output=True, timeout=300, env=child_env())
        finally:
            raw.unlink(missing_ok=True)
        if r.returncode or not out.exists():
            raise JobError("The recording could not be cleaned", code="failed")
        with wave.open(str(out), "rb") as w:
            frames = w.readframes(w.getnframes())
        y = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
        seconds = round(len(y) / rate, 2)
        import librosa
        y16 = librosa.resample(y, orig_sr=rate, target_sr=16000) if len(y) else y
        active = sc.activity(sc.frame_rms(y, rate))
        loudness = None
        if active.any():
            loudness = round(float(20 * np.log10(np.mean(sc.frame_rms(y, rate)[active]) + 1e-12)), 1)
        transcript, language = None, None
        if self.state.get("stt") == "ready" and len(y16) >= 8000:
            ctx.stage("listening", 0.45)
            self.acquire(self.stt_lock, ctx)
            try:
                segments, info = self.M["stt"].transcribe(y16, language=spec.get("language") or None, beam_size=1,
                                                          condition_on_previous_text=False, vad_filter=False,
                                                          no_speech_threshold=0.6)
                parts = [s.text.strip() for s in segments if s.no_speech_prob < 0.8]
                transcript, language = " ".join(p for p in parts if p).strip(), info.language
            finally:
                self.stt_lock.release()
        ctx.stage("tracking pitch", 0.7)
        f0, frame_s = sc.pitch_track(y16, kind)
        pitch = sc.pitch_summary(sc.median_smooth(f0), frame_s) if len(f0) else None
        expected = (spec.get("expected_text") or "").strip()
        word_error = sc.wer(expected, transcript) if expected and transcript is not None else None
        voiced = pitch["voiced_seconds"] if pitch else float(active.sum()) * sc.FRAME_S
        if kind == "speech":   # unvoiced consonants count as speech too
            voiced = max(voiced, float(active.sum()) * sc.FRAME_S)
        score, issues = sc.assess(kind=kind, seconds=seconds, voiced_seconds=voiced, clipping=clipping,
                                  peak_db=peak_db, snr=snr, denoised=bool(denoise), transcript=transcript,
                                  word_error=word_error, pitch=pitch)
        ctx.add_output("sample.wav", "audio", sample_rate=rate, channels=1)
        quality = {"score": score, "snr_db": snr, "noise_db": None if noise_db is None else round(noise_db, 1),
                   "clipping": round(clipping, 6), "peak_db": peak_db, "loudness_db": loudness, "seconds": seconds,
                   "voiced_seconds": round(voiced, 2), "denoised": bool(denoise), "trimmed_seconds": trimmed_seconds,
                   "issues": issues}
        return {"seconds": seconds, "sample_rate": rate, "kind": kind, "transcript": transcript, "language": language,
                "wer": word_error, "quality": quality,
                "pitch": None if pitch is None else {k: pitch[k] for k in ("median_hz", "low_hz", "high_hz", "histogram")},
                "sha256": hashlib.sha256(out.read_bytes()).hexdigest()}


if __name__ == "__main__":
    main(VoiceWorker)
