#!/usr/bin/env python3
"""Moon-Pie worker `music-voice`: swap the singer of a finished song into another voice (Seed-VC singing model), or
split any song into its vocals and backing track (op `separate`).

Op `separate` (stems only, no voice conversion):
  separating  the same htdemucs_ft vocal model as below; vocals.wav is its estimate at the song's own rate,
              instrumental.wav = song - vocals, audio.wav = the song itself; all three share one gain (only a clipping
              song is pulled down to -1 dBFS unless normalize), so vocals.wav + instrumental.wav = audio.wav.

Op `convert`:

Pipeline per job (op `convert`):
  separating  htdemucs_ft's vocal model (demucs, 44.1 kHz) splits the song into vocals + instrumental; the
              instrumental is the original song minus the vocal estimate, at the song's own sample rate, so
              instrumental + original vocals = the song exactly. Skipped when the job brings stems
              (`vocals_path` + `instrumental_path`, e.g. LeVo's vocals.wav / instrumental.wav).
  converting  Seed-VC v1 singing model (DiT 200M, f0-conditioned, 44.1 kHz): Whisper-small content features of the
              vocal stem (30 s windows, 5 s overlap), RMVPE f0 (30 s windows with 1 s context), CAM++ speaker style
              and the reference mel of the target voice as the prompt; the diffusion runs in windows of 30 s minus
              the reference length with 16-frame crossfades; BigVGAN v2 (44 kHz, 128 band) renders each window.
  mixing      the converted vocal is gated where the original vocal stem is silent, RMS-matched to the original
              vocal stem, resampled to the song's rate and added to the instrumental; mix, vocals and instrumental
              share one gain (peak -1 dBFS when normalize), so vocals.wav + instrumental.wav = audio.wav.

Licence: Seed-VC code and weights are GPL-3.0; whisper-small, CAM++ Apache-2.0; BigVGAN, RMVPE, demucs MIT. The
outputs are not covered by the GPL; using another person's voice needs their consent (see README).

    MOONPIE_WORKER_TOKEN=... python workers/music-voice/worker.py --port 9463 [--load]
    python workers/music-voice/worker.py --self-check
"""
from __future__ import annotations

import contextlib
import gc
import math
import os
import json
import random
import subprocess
import sys
import threading
import time
import types
import uuid
from pathlib import Path
from typing import Any, Callable

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))

from moonpie_worker import Cancelled, JobError, SpecError, Worker, main  # noqa: E402
from moonpie_worker.errors import OutOfMemory  # noqa: E402
from moonpie_worker import sysutil  # noqa: E402

ENGINE = {"id": "seed-vc", "label": "Seed-VC singing voice conversion (44.1 kHz)", "license": "GPL-3.0",
          "max_seconds": 600, "sample_rate": 44100}
COMMERCIAL_USE = True
LICENSE_NOTE = ("Seed-VC code and weights: GPL-3.0 (run as a separate process, not linked into Moon-Pie); Whisper-small "
                "and CAM++: Apache-2.0; BigVGAN v2, RMVPE and demucs: MIT. No weight is non-commercial, so converted "
                "songs may be used commercially, subject to the rights in the source song and the consent of the "
                "person whose voice is used.")
LICENSES = {
    "seed_vc": "GPL-3.0", "whisper_small": "Apache-2.0", "bigvgan": "MIT", "rmvpe": "MIT", "campplus": "Apache-2.0",
    "demucs": "MIT",
}

SR = 44100                      # Seed-VC singing model and demucs
HOP = 512                       # mel hop of the singing model (86.13 frames/s)
CONTEXT_FRAMES = SR // HOP * 30  # 2580: the DiT's context = 30 s, reference prompt included (upstream inference.py)
OVERLAP_FRAMES = 16             # crossfade between diffusion windows (upstream: 16 frames = 186 ms)
WHISPER_WINDOW_S, WHISPER_OVERLAP_S = 30, 5
F0_WINDOW_S, F0_CONTEXT_S = 30, 1
REF_MAX_SECONDS = 25.0          # upstream keeps the first 25 s of the reference
REF_MIN_SECONDS = 1.0
MAX_SONG_SECONDS = 600.0
MAX_INPUT_BYTES = 256 * 1024 * 1024
MAX_CHECKPOINT_BYTES = 1024 * 1024 * 1024   # a voice model (finetune.py's voice_model.pth) is about 0.4 GB
PEAK_DBFS = -1.0
# A speaking voice sits several semitones below the same person's comfortable singing; "auto" pitch compares the song's
# vocal median f0 with the reference's speech median raised by this much.
SPEECH_TO_SINGING_SEMITONES = 7.0
# "auto" changes the octave only when the vocal is at least this far from the voice's singing range: a clear cross-over
# (a soprano line for a low male voice). Live, 4 st / round-to-nearest moved tenor lines (248-262 Hz) an octave down
# into bass for a 116 Hz male speaking voice.
OCTAVE_THRESHOLD_SEMITONES = 9.0
# `separate` op: demucs "shifts" (random time offsets averaged; more = cleaner stems, proportionally slower).
SEPARATE_SHIFTS = {"fast": 1, "high": 2}
# A vocal stem more than this far below the whole song (RMS) is reported as "no vocals found" (an instrumental).
VOCALS_FOUND_DB = -30.0
SEPARATE_LICENSE = "MIT"
SEPARATE_LICENSE_NOTE = ("Separated with htdemucs_ft (demucs, MIT). The stems carry the rights of the source audio: "
                         "split only songs you made or may use.")
QUALITIES: dict[str, dict[str, Any]] = {
    "fast": {"steps": 10, "demucs_shifts": 1},
    "high": {"steps": 30, "demucs_shifts": 2},
}
GATE_FLOOR_DB = -50.0           # vocal-stem frames this far below the stem's loud frames count as silent
GATE_REL_DB = -40.0


# ---------------------------------------------------------------------------------------------------------- mapping
# Pure functions: no torch, no Seed-VC import (unit-tested with the fake engine).

def cfg_for(similarity: float) -> float:
    """Seed-VC inference_cfg_rate (classifier-free guidance towards the reference voice's style/prompt).

    similarity 0 -> 0.0 (no guidance: closest to the source singer's delivery, half the DiT cost), 0.7 (default) ->
    0.7 = upstream default, 1 -> 1.0 (strongest pull to the reference timbre; more artefacts on breathy speech refs)."""
    return round(max(0.0, min(1.0, float(similarity))), 3)


def steps_for(quality: str) -> int:
    return int(QUALITIES[quality]["steps"])


def semitones(a_hz: float, b_hz: float) -> float:
    """Interval from b to a in semitones."""
    return 12.0 * math.log2(a_hz / b_hz)


def resolve_pitch(pitch: Any, source_median_hz: float | None, reference_median_hz: float | None,
                  reference_sung: bool = False, source_speech: bool = False) -> dict[str, Any]:
    """The f0 shift applied to the song's vocal line.

    An integer is used as given. "auto" only ever shifts by whole octaves (-12, 0, +12): the instrumental is not
    transposed, so any other shift would put the new vocal in another key than the band. The octave is the one that
    takes the song's vocal median towards the target voice's singing range (its speech median + 7 semitones), and only
    when it is at least 9 semitones away from it: most singing lines suit most voices without a jump.
    Seed-VC's own auto_f0_adjust (continuous shift to the reference median) is not used for that reason."""
    if pitch != "auto":
        return {"mode": "manual", "semitones": int(pitch), "estimate": None}
    if not source_median_hz or not reference_median_hz or source_median_hz <= 0 or reference_median_hz <= 0:
        return {"mode": "auto", "semitones": 0, "estimate": None}
    if source_speech:
        # Dialogue, not a song (a recast): there is no band to stay in key with, and speech is compared with speech.
        # The line moves by whole semitones to the target voice's own speaking pitch (a sung reference sits higher).
        diff = semitones(reference_median_hz, source_median_hz) - (SPEECH_TO_SINGING_SEMITONES if reference_sung else 0.0)
        return {"mode": "auto-speech", "semitones": int(max(-12, min(12, round(diff)))), "estimate": round(diff, 2)}
    diff = semitones(reference_median_hz, source_median_hz) + (0.0 if reference_sung else SPEECH_TO_SINGING_SEMITONES)
    octaves = 0 if abs(diff) < OCTAVE_THRESHOLD_SEMITONES else (1 if diff > 0 else -1)
    return {"mode": "auto", "semitones": 12 * octaves, "estimate": round(diff, 2)}


def midi_of(hz):
    import numpy as np
    return 69.0 + 12.0 * np.log2(np.asarray(hz, dtype=np.float64) / 440.0)


def vocal_tessitura(f0) -> tuple[float, float] | None:
    """(15th, 85th percentile) MIDI note of a vocal line's voiced frames: where the melody mostly sits."""
    import numpy as np
    f0 = np.asarray(f0, dtype=np.float64)
    voiced = f0[np.isfinite(f0) & (f0 > 40)]
    if len(voiced) < 20:
        return None
    midi = midi_of(voiced)
    return float(np.percentile(midi, 15)), float(np.percentile(midi, 85))


def key_shift(vocal: tuple[float, float], singer: dict[str, float], octaves: bool = False, limit: int = 12) -> int:
    """Semitones that put a vocal line (its tessitura) in a singer's range: the middles together, nudged so the line
    stays between the singer's lowest and highest notes. Same rule as keyShift in packages/shared voice-profile.ts."""
    low, high = vocal
    middle = (low + high) / 2.0
    best, best_cost = 0, float("inf")
    for s in range(-limit, limit + 1, 12 if octaves else 1):
        lo, hi = low + s, high + s
        fit = max(0.0, singer["lowest_midi"] - lo) + max(0.0, hi - singer["highest_midi"])
        cost = 3.0 * fit + abs(middle + s - singer["center_midi"]) + abs(s) * 0.01
        if cost < best_cost:
            best, best_cost = s, cost
    return best


def plan_key(key_match: str, vocal: tuple[float, float] | None, singer: dict[str, float] | None) -> dict[str, Any]:
    """How far to move the song for this singer, and whether the backing moves too.

    `octave`: the vocal moves by whole octaves (the band keeps its key). `song`: any number of semitones, and the
    backing track is transposed by the same amount (Rubber Band), so the song stays in tune in a new key. `auto`:
    whole octaves when that keeps the line inside the singer's range, else the whole song moves. `off`: no change."""
    if key_match == "off" or vocal is None or singer is None:
        return {"mode": "none", "semitones": 0, "backing": False}
    octave = key_shift(vocal, singer, octaves=True)
    if key_match == "octave":
        return {"mode": "octave", "semitones": octave, "backing": False}
    semis = key_shift(vocal, singer)
    if key_match == "auto":
        lo, hi = vocal[0] + octave, vocal[1] + octave
        fits = lo >= singer["lowest_midi"] - 1 and hi <= singer["highest_midi"] + 1
        if fits or semis % 12 == 0:
            return {"mode": "octave", "semitones": octave, "backing": False}
    return {"mode": "song", "semitones": semis, "backing": semis % 12 != 0}


def chunk_windows(total: int, window: int, overlap: int) -> list[tuple[int, int]]:
    """Diffusion windows over `total` frames: each `window` long, consecutive windows share `overlap` frames
    (upstream: processed += len - overlap). Always at least one window."""
    if total <= 0:
        return []
    window = max(window, overlap + 1)
    spans, start = [], 0
    while True:
        end = min(total, start + window)
        spans.append((start, end))
        if end >= total:
            return spans
        start = end - overlap


def crossfade_join(chunks: list, overlap: int):
    """Concatenate rendered windows; the `overlap` samples they share are crossfaded with cos^2 / sin^2 (amplitude
    complementary, as upstream). Output length = sum(len) - overlap * (n - 1)."""
    import numpy as np
    if not chunks:
        return np.zeros(0, dtype=np.float32)
    out = np.asarray(chunks[0], dtype=np.float32).copy()
    for nxt in chunks[1:]:
        nxt = np.asarray(nxt, dtype=np.float32)
        ov = min(overlap, len(out), len(nxt))
        if ov > 0:
            t = np.linspace(0.0, np.pi / 2, ov, dtype=np.float32)
            fade_out, fade_in = np.cos(t) ** 2, np.sin(t) ** 2
            out[-ov:] = out[-ov:] * fade_out + nxt[:ov] * fade_in
        out = np.concatenate([out, nxt[ov:]])
    return out


def whisper_windows(n: int, rate: int = 16000, window_s: int = WHISPER_WINDOW_S,
                    overlap_s: int = WHISPER_OVERLAP_S) -> list[tuple[int, int, int]]:
    """(start, end, keep_from_frame) for Whisper content features at 50 frames/s, as upstream inference.py: the first
    window is 30 s, every next one starts with the last 5 s of the previous (dropped from its features)."""
    win, ov = window_s * rate, overlap_s * rate
    if n <= win:
        return [(0, n, 0)]
    out = [(0, win, 0)]
    pos = win
    while pos < n:
        start = pos - ov
        end = min(n, start + win)
        out.append((start, end, 50 * overlap_s))
        pos = end
    return out


def context_windows(n: int, size: int, context: int) -> list[tuple[int, int, int, int]]:
    """(read_from, read_to, keep_from, keep_to) sample spans: windows of `size` kept samples, read with `context`
    extra samples on both sides (for the f0 extractor, so window edges see their neighbours)."""
    out = []
    for keep_from in range(0, max(n, 1), size):
        keep_to = min(n, keep_from + size)
        out.append((max(0, keep_from - context), min(n, keep_to + context), keep_from, keep_to))
    return out


def voiced_median(f0) -> float | None:
    import numpy as np
    f0 = np.asarray(f0, dtype=np.float64)
    voiced = f0[f0 > 1.0]
    return float(np.exp(np.median(np.log(voiced)))) if voiced.size >= 10 else None


def shift_f0(f0, n_semitones: float):
    import numpy as np
    out = np.asarray(f0, dtype=np.float32).copy()
    if n_semitones:
        voiced = out > 1.0
        out[voiced] *= np.float32(2.0 ** (n_semitones / 12.0))
    return out


def to_mono(samples):
    import numpy as np
    samples = np.asarray(samples, dtype=np.float32)
    return samples if samples.ndim == 1 else samples.mean(axis=1)


def to_stereo(samples):
    import numpy as np
    samples = np.asarray(samples, dtype=np.float32)
    if samples.ndim == 1:
        samples = samples[:, None]
    if samples.shape[1] == 1:
        return np.repeat(samples, 2, axis=1)
    return samples[:, :2]


def transpose(samples, rate: int, n_semitones: float):
    """Pitch-shift audio (frames x channels or mono) by `n_semitones`, same length, with Rubber Band through ffmpeg
    (the backing track when a song is moved into a singer's range)."""
    import numpy as np
    from moonpie_worker.media import child_env, guard
    x = np.asarray(samples, dtype=np.float32)
    if not n_semitones or not x.size:
        return x
    channels = 1 if x.ndim == 1 else x.shape[1]
    ratio = 2.0 ** (float(n_semitones) / 12.0)
    r = subprocess.run(guard(["ffmpeg", "-v", "error", "-f", "f32le", "-ar", str(rate), "-ac", str(channels), "-i", "pipe:0",
                              "-af", f"rubberband=pitch={ratio:.6f}:transients=mixed:formant=preserved",
                              "-f", "f32le", "-ar", str(rate), "-ac", str(channels), "pipe:1"]),
                       input=np.ascontiguousarray(x).tobytes(), capture_output=True, timeout=600, env=child_env())
    if r.returncode or not r.stdout:
        raise JobError("The backing track could not be transposed (ffmpeg rubberband): " + r.stderr.decode(errors="replace")[:200],
                       code="failed")
    out = np.frombuffer(r.stdout[: len(r.stdout) // (4 * channels) * 4 * channels], dtype=np.float32)
    out = out if channels == 1 else out.reshape(-1, channels)
    return fit_length(out, len(x))


def resample(samples, src: int, dst: int):
    """Polyphase resampling along axis 0 (exact ratios: 44100 <-> 48000 is 160/147)."""
    import numpy as np
    if int(src) == int(dst):
        return np.asarray(samples, dtype=np.float32)
    from scipy.signal import resample_poly
    g = math.gcd(int(src), int(dst))
    return resample_poly(np.asarray(samples, dtype=np.float32), int(dst) // g, int(src) // g, axis=0).astype(np.float32)


def fit_length(samples, n: int):
    import numpy as np
    samples = np.asarray(samples, dtype=np.float32)
    if samples.shape[0] >= n:
        return samples[:n]
    pad = [(0, n - samples.shape[0])] + [(0, 0)] * (samples.ndim - 1)
    return np.pad(samples, pad)


def frame_rms_db(mono, frame: int):
    import numpy as np
    mono = np.asarray(mono, dtype=np.float64)
    n = max(1, int(math.ceil(len(mono) / frame)))
    padded = np.pad(mono, (0, n * frame - len(mono)))
    rms = np.sqrt(np.mean(padded.reshape(n, frame) ** 2, axis=1))
    return 20 * np.log10(np.maximum(rms, 1e-9))


def activity_mask(mono, rate: int, frame_s: float = 0.02, hold_s: float = 0.15, fade_s: float = 0.03):
    """Per-sample 0..1 gate: 1 where the vocal stem is singing (frame RMS above max(-50 dBFS, loudest frames - 40 dB)),
    held open `hold_s` after, opened `hold_s` before and with `fade_s` ramps; so the converted vocal keeps breaths and
    tails but not the hiss the model renders over silent stretches."""
    import numpy as np
    mono = np.asarray(mono, dtype=np.float32)
    n = len(mono)
    if n == 0:
        return np.zeros(0, dtype=np.float32)
    frame = max(1, int(rate * frame_s))
    db = frame_rms_db(mono, frame)
    loud = float(np.percentile(db, 95)) if db.size else -120.0
    active = db > max(GATE_FLOOR_DB, loud + GATE_REL_DB)
    hold = max(0, int(round(hold_s / frame_s)))
    if hold and active.any():
        kernel = np.ones(2 * hold + 1)
        active = np.convolve(active.astype(np.float64), kernel, mode="same") > 0
    gate = np.repeat(active.astype(np.float32), frame)[:n]
    ramp = max(1, int(rate * fade_s))
    if ramp > 1:
        gate = np.convolve(gate, np.ones(ramp, dtype=np.float32) / ramp, mode="same").astype(np.float32)
    return np.clip(gate, 0.0, 1.0)


def active_rms(mono, mask) -> float:
    import numpy as np
    mono = np.asarray(mono, dtype=np.float64)
    weights = np.asarray(mask, dtype=np.float64)[: len(mono)]
    total = weights.sum()
    if total < 1:
        return float(np.sqrt(np.mean(mono ** 2))) if mono.size else 0.0
    return float(np.sqrt(np.sum(weights * mono[: len(weights)] ** 2) / total))


def loudness_gain(converted, original, mask, limit_db: float = 12.0) -> float:
    """Linear gain that gives the converted vocal the original vocal stem's RMS over the sung frames (+-12 dB max)."""
    target, have = active_rms(original, mask), active_rms(converted, mask)
    if have < 1e-7 or target < 1e-7:
        return 1.0
    gain_db = max(-limit_db, min(limit_db, 20 * math.log10(target / have)))
    return float(10 ** (gain_db / 20))


def section_gains(converted, original, mask, rate: int, window_s: float = 3.0, hop_s: float = 1.0,
                  limit_db: float = 12.0, spread_db: float = 10.0):
    """Per-sample gain that gives the converted vocal the original vocal's level section by section, not only on
    average: the RMS over sung frames in 3 s windows every 1 s, the gain per window clamped to +-12 dB and to within
    +-10 dB of the whole song's gain (so a verse keeps its dynamics and nothing pumps), median-smoothed over three
    windows and interpolated between window centres. Windows with little singing take the whole song's gain.
    Returns (gain per sample, whole-song gain in dB, (lowest, highest) window gain in dB)."""
    import numpy as np
    conv = np.asarray(converted, dtype=np.float64)
    orig = np.asarray(original, dtype=np.float64)[: len(conv)]
    weights = np.asarray(mask, dtype=np.float64)[: len(conv)]
    n = len(conv)
    whole_db = 20 * math.log10(max(loudness_gain(conv, orig, weights, limit_db), 1e-9))
    if n == 0:
        return np.ones(0, dtype=np.float32), whole_db, (whole_db, whole_db)
    win, hop = max(1, int(window_s * rate)), max(1, int(hop_s * rate))
    starts = list(range(0, max(1, n - win + 1), hop)) or [0]
    centres, gains = [], []
    for a in starts:
        b = min(n, a + win)
        w = weights[a:b]
        if w.sum() < 0.3 * (b - a):
            gains.append(np.nan)
        else:
            target = math.sqrt(float(np.sum(w * orig[a:b] ** 2) / w.sum()))
            have = math.sqrt(float(np.sum(w * conv[a:b] ** 2) / w.sum()))
            gains.append(np.nan if have < 1e-7 or target < 1e-7 else 20 * math.log10(target / have))
        centres.append(a + (b - a) / 2)
    g = np.array(gains, dtype=np.float64)
    g = np.where(np.isnan(g), whole_db, g)
    g = np.clip(g, max(-limit_db, whole_db - spread_db), min(limit_db, whole_db + spread_db))
    if len(g) >= 3:
        padded = np.pad(g, 1, mode="edge")
        g = np.median(np.stack([padded[:-2], padded[1:-1], padded[2:]]), axis=0)
    curve_db = np.interp(np.arange(n), np.array(centres), g)
    return (10 ** (curve_db / 20)).astype(np.float32), whole_db, (float(g.min()), float(g.max()))


def limiter_gain(mix, rate: int, ceiling_db: float = -1.0, block_s: float = 0.005, release_s: float = 0.15):
    """A gentle peak limiter's gain curve (per sample) for a mix (N, C): nothing above `ceiling_db`. The gain drops at
    once where a 5 ms block would go over (the block before ramps down to it, a short look-ahead) and recovers over
    `release_s`; most mixes are only touched on a few peaks."""
    import numpy as np
    x = np.abs(np.asarray(mix, dtype=np.float64))
    if x.ndim > 1:
        x = x.max(axis=1)
    n = len(x)
    if n == 0:
        return np.ones(0, dtype=np.float32)
    ceiling = 10 ** (ceiling_db / 20)
    block = max(1, int(rate * block_s))
    m = int(math.ceil(n / block))
    peaks = np.pad(x, (0, m * block - n)).reshape(m, block).max(axis=1)
    need = np.minimum(1.0, ceiling / np.maximum(peaks, 1e-9))
    need = np.minimum(need, np.concatenate([need[1:], need[-1:]]))   # look-ahead: be down before the peak block
    recover = math.exp(-block / max(1.0, release_s * rate))
    gains = np.empty(m)
    g = 1.0
    for i in range(m):
        g = need[i] if need[i] < g else min(need[i], 1.0 - (1.0 - g) * recover)
        gains[i] = g
    centres = np.arange(m) * block + block / 2
    curve = np.interp(np.arange(n), centres, gains)
    return np.minimum(curve, need.repeat(block)[:n]).astype(np.float32)


def mix_down_limited(instrumental, vocals, rate: int, normalize: bool, dbfs: float = PEAK_DBFS):
    """mix_down with the gentle limiter on the master first (ceiling 0.5 dB under `dbfs`), so a few loud vocal peaks
    neither clip nor, with normalize, pull the whole song down. The stems get the same gain curve, so they still sum to
    the mix. Returns (mix, vocals, instrumental, gain, limiter dB at its deepest)."""
    import numpy as np
    instrumental = to_stereo(instrumental)
    vocals = to_stereo(vocals)
    n = max(len(instrumental), len(vocals))
    instrumental, vocals = fit_length(instrumental, n), fit_length(vocals, n)
    curve = limiter_gain(instrumental.astype(np.float64) + vocals.astype(np.float64), rate, dbfs - 0.5)[:, None]
    deepest = float(20 * np.log10(max(float(curve.min()), 1e-9))) if curve.size else 0.0
    mix, voc, inst, gain = mix_down(instrumental * curve, vocals * curve, normalize, dbfs)
    return mix, voc, inst, gain, deepest


def mix_down(instrumental, vocals, normalize: bool, dbfs: float = PEAK_DBFS):
    """Stereo mix of instrumental (N,2) and vocals (N,) or (N,2). Returns (mix, vocals_st, instrumental, gain): all three
    scaled by the same gain, so the stems still sum to the mix. normalize: peak -> -1 dBFS; otherwise the gain only
    pulls a clipping mix down to -1 dBFS (never up)."""
    import numpy as np
    instrumental = to_stereo(instrumental)
    vocals = to_stereo(vocals)
    n = max(len(instrumental), len(vocals))
    instrumental, vocals = fit_length(instrumental, n), fit_length(vocals, n)
    mix = instrumental.astype(np.float64) + vocals.astype(np.float64)
    peak = float(np.abs(mix).max()) if mix.size else 0.0
    target = 10 ** (dbfs / 20)
    gain = 1.0
    if peak > 1e-6 and (normalize or peak > 1.0):
        gain = target / peak
    return mix * gain, vocals * gain, instrumental * gain, gain


def split_stems(song, vocals, normalize: bool, dbfs: float = PEAK_DBFS):
    """song (N, C) and its vocal estimate (any length, mono or stereo) at the same rate -> (mix, vocals, instrumental,
    gain), all stereo and of the song's length. instrumental = song - vocals, so the stems sum to the song exactly;
    all three get the gain of mix_down (peak -1 dBFS when normalize, else only a clipping song is pulled down)."""
    import numpy as np
    song = to_stereo(song)
    vocals = fit_length(to_stereo(vocals), len(song))
    instrumental = song.astype(np.float64) - vocals.astype(np.float64)
    return mix_down(instrumental, vocals, normalize, dbfs)


def audio_stats(samples) -> dict[str, float]:
    import numpy as np
    samples = np.asarray(samples)
    if not samples.size:
        return {"peak": 0.0, "rms_dbfs": -120.0}
    peak = float(np.abs(samples).max())
    rms = float(np.sqrt(np.mean(np.square(samples, dtype=np.float64))))
    return {"peak": round(peak, 4), "rms_dbfs": round(20 * math.log10(max(rms, 1e-6)), 1)}


def write_wav24(path: Path, samples, rate: int) -> None:
    """(frames, channels) float -> 24-bit PCM WAV, via a temp name + rename."""
    import numpy as np
    import soundfile as sf
    tmp = path.with_name(f".{path.stem}.{uuid.uuid4().hex}.part")
    try:
        sf.write(str(tmp), np.clip(samples, -1.0, 1.0), int(rate), subtype="PCM_24", format="WAV")
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def read_audio(path: Path):
    """-> (float32 (frames, channels), rate). WAV/FLAC/OGG/MP3 via libsndfile; anything else via librosa/audioread."""
    import numpy as np
    import soundfile as sf
    try:
        data, rate = sf.read(str(path), dtype="float32", always_2d=True)
    except Exception:  # noqa: BLE001 - e.g. an MP3 libsndfile cannot read
        # Through a guarded ffmpeg, never librosa/audioread (whose ffmpeg backend probes, and follows playlists).
        from moonpie_worker.media import decode_audio_file
        try:
            data, rate = decode_audio_file(path)
        except Exception as exc:  # noqa: BLE001
            raise SpecError(f"{path.name}: not a readable audio file ({type(exc).__name__})") from exc
    if data.size == 0:
        raise SpecError(f"{path.name}: the audio file is empty")
    if not np.isfinite(data).all():
        data = np.nan_to_num(data, nan=0.0, posinf=0.0, neginf=0.0)
    return np.ascontiguousarray(data, dtype=np.float32), int(rate)


def trim_silence(mono, rate: int, top_db: float = 40.0, frame_s: float = 0.02):
    """Cut leading / trailing frames quieter than the loudest frame - top_db (like librosa.effects.trim, without
    librosa's numba warm-up, which cost ~10 s on the first job)."""
    import numpy as np
    mono = np.asarray(mono, dtype=np.float32)
    if mono.size == 0:
        return mono
    frame = max(1, int(rate * frame_s))
    db = frame_rms_db(mono, frame)
    loud = np.nonzero(db > db.max() - top_db)[0]
    if loud.size == 0:
        return mono[:0]
    return mono[loud[0] * frame: min(len(mono), (loud[-1] + 1) * frame)]


def prepare_reference(mono, rate: int):
    """Target voice sample -> 44.1 kHz mono, leading/trailing silence trimmed, at most 25 s, peak <= 0.95."""
    import numpy as np
    x = trim_silence(resample(np.asarray(mono, dtype=np.float32), rate, SR), SR)
    x = x[: int(REF_MAX_SECONDS * SR)]
    seconds = len(x) / SR
    if seconds < REF_MIN_SECONDS:
        raise SpecError(f"voice_path: the voice sample has {seconds:.1f} s of sound; at least {REF_MIN_SECONDS:.0f} s "
                        "is needed (5-20 s of clear speech or singing works best)", field="voice_path")
    peak = float(np.abs(x).max())
    if peak < 1e-4:
        raise SpecError("voice_path: the voice sample is silent", field="voice_path")
    if peak > 0.95:
        x = x * (0.95 / peak)
    return x.astype(np.float32)


class Hooks:
    """What the engine reports back to the job: stage changes, progress inside a stage, cancellation."""

    def __init__(self, stage: Callable[[str, float], None], progress: Callable[[float, str | None], None],
                 cancelled: Callable[[], bool]):
        self.stage = stage
        self.progress = progress
        self.cancelled = cancelled


class _StopRequested(RuntimeError):
    """Raised from a forward hook inside a model when the job is cancelled."""


@contextlib.contextmanager
def weights_only_loads():
    """Every torch.load inside (Seed-VC's load_checkpoint, RMVPE, ...) runs with weights_only=True: tensors and plain
    containers only, no arbitrary pickled objects. (torch >= 2.6 defaults to it; this makes it explicit.)"""
    import torch
    original = torch.load

    def safe_load(*args, **kwargs):
        kwargs["weights_only"] = True
        return original(*args, **kwargs)

    torch.load = safe_load
    try:
        yield
    finally:
        torch.load = original


def _install_dac_stub() -> None:
    """Seed-VC's length_regulator imports VectorQuantize from descript-audio-codec at module level but only builds it
    when vector_quantize is set (never for this model). A stub avoids installing dac and its audiotools stack."""
    if "dac.nn.quantize" in sys.modules:
        return
    dac = types.ModuleType("dac")
    nn = types.ModuleType("dac.nn")
    quantize = types.ModuleType("dac.nn.quantize")

    class VectorQuantize:  # noqa: D401 - placeholder
        def __init__(self, *args, **kwargs):
            raise RuntimeError("descript-audio-codec VectorQuantize is not installed")

    quantize.VectorQuantize = VectorQuantize
    dac.nn, nn.quantize = nn, quantize
    sys.modules.update({"dac": dac, "dac.nn": nn, "dac.nn.quantize": quantize})


# ---------------------------------------------------------------------------------------------------------- engine
class SeedVCEngine:
    """Seed-VC singing model + Whisper-small encoder + RMVPE + CAM++ + BigVGAN v2 44 kHz, and htdemucs_ft's vocal
    model, all on one GPU (about 2 GB)."""

    def __init__(self, models_dir: Path, source_dir: Path):
        self.models_dir = Path(models_dir)
        self.source_dir = Path(source_dir)
        self.device = None
        self.model: Any = None
        self.whisper: Any = None
        self.feature_extractor: Any = None
        self.rmvpe: Any = None
        self.campplus: Any = None
        self.vocoder: Any = None
        self.demucs: Any = None
        self.mel_args: dict[str, Any] = {}
        self.parked = False
        self.checkpoint: str | None = None      # the voice model whose weights are loaded (None: the base model)
        self.base_state: dict | None = None     # the base weights on the CPU, to go back to after a voice model
        self._hook_target: Hooks | None = None
        self._phase = {"calls": 0, "expected": 1, "from": 0.0, "to": 1.0, "label": ""}

    # ---- paths
    def paths(self) -> dict[str, Path]:
        d = self.models_dir
        return {
            "dit": d / "seed-vc" / "DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2.pth",
            "config": d / "seed-vc" / "config_dit_mel_seed_uvit_whisper_base_f0_44k.yml",
            "whisper": d / "whisper-small",
            "rmvpe": d / "rmvpe" / "rmvpe.pt",
            "campplus": d / "campplus" / "campplus_cn_common.bin",
            "bigvgan": d / "bigvgan_v2_44khz_128band_512x",
            "demucs": d / "demucs" / "04573f0d-f3cf25b2.th",
        }

    # ---- load
    def load(self, options: dict[str, Any], report) -> dict[str, Any]:
        import torch
        paths = self.paths()
        missing = [str(p) for p in paths.values() if not p.exists()]
        if not (self.source_dir / "modules" / "commons.py").is_file():
            missing.append(str(self.source_dir))
        if missing:
            raise JobError("Seed-VC weights or source are still being installed (missing: " + ", ".join(missing) + ")",
                           code="failed", retryable=True)
        if str(self.source_dir) not in sys.path:
            sys.path.insert(0, str(self.source_dir))
        _install_dac_stub()
        self.device = torch.device("cuda")
        dev = self.device
        import yaml
        with weights_only_loads():
            from modules.commons import build_model, load_checkpoint, recursive_munch
            report("loading the Seed-VC singing model", 0.05)
            config = yaml.safe_load(paths["config"].read_text())
            params = recursive_munch(config["model_params"])
            params.dit_type = "DiT"
            model = build_model(params, stage="DiT")
            with contextlib.redirect_stdout(sys.stderr):
                model, _, _, _ = load_checkpoint(model, None, str(paths["dit"]), load_only_params=True,
                                                 ignore_modules=[], is_distributed=False)
            for key in model:
                model[key].eval().to(dev)
            model.cfm.estimator.setup_caches(max_batch_size=1, max_seq_length=8192)
            self.model = model
            spect = config["preprocess_params"]["spect_params"]
            self.mel_args = {"n_fft": spect["n_fft"], "win_size": spect["win_length"], "hop_size": spect["hop_length"],
                             "num_mels": spect["n_mels"], "sampling_rate": config["preprocess_params"]["sr"],
                             "fmin": spect.get("fmin", 0),
                             "fmax": None if spect.get("fmax", "None") == "None" else 8000, "center": False}
            assert self.mel_args["sampling_rate"] == SR and self.mel_args["hop_size"] == HOP

            report("loading CAM++ speaker encoder and RMVPE", 0.25)
            from modules.campplus.DTDNN import CAMPPlus
            campplus = CAMPPlus(feat_dim=80, embedding_size=192)
            campplus.load_state_dict(torch.load(str(paths["campplus"]), map_location="cpu", weights_only=True))
            self.campplus = campplus.eval().to(dev)
            from modules.rmvpe import RMVPE
            self.rmvpe = RMVPE(str(paths["rmvpe"]), is_half=False, device=dev)

            report("loading BigVGAN v2 vocoder", 0.4)
            from modules.bigvgan.bigvgan import BigVGAN, load_hparams_from_json
            vocoder = BigVGAN(load_hparams_from_json(str(paths["bigvgan"] / "config.json")), use_cuda_kernel=False)
            state = torch.load(str(paths["bigvgan"] / "bigvgan_generator.pt"), map_location="cpu", weights_only=True)
            vocoder.load_state_dict(state["generator"])
            vocoder.remove_weight_norm()
            self.vocoder = vocoder.eval().to(dev)

        report("loading Whisper-small encoder", 0.55)
        from transformers import AutoFeatureExtractor, WhisperModel
        whisper = WhisperModel.from_pretrained(str(paths["whisper"]), torch_dtype=torch.float16, local_files_only=True)
        del whisper.decoder
        self.whisper = whisper.to(dev).eval()
        self.feature_extractor = AutoFeatureExtractor.from_pretrained(str(paths["whisper"]), local_files_only=True)

        report("loading htdemucs_ft vocal separator", 0.75)
        self.demucs = self._load_demucs(paths["demucs"]).to(dev).eval()
        self._install_hooks()
        self.parked = False
        report("ready", 1.0)
        return self.describe()

    @staticmethod
    def _load_demucs(path: Path):
        """The demucs package file pickles the model class and its kwargs. Load it weights_only with exactly those
        classes allowed, then build HTDemucs ourselves (demucs.pretrained would torch.load with full pickle)."""
        import fractions
        import numpy as np
        import torch
        from demucs.htdemucs import HTDemucs
        from demucs.states import set_state
        allowed = [HTDemucs, fractions.Fraction, np.dtype, np.core.multiarray.scalar, type(np.dtype("float64"))]
        with torch.serialization.safe_globals(allowed):
            pkg = torch.load(str(path), map_location="cpu", weights_only=True)
        if pkg.get("klass") is not HTDemucs:
            raise JobError(f"unexpected demucs model class {pkg.get('klass')!r}", code="failed")
        model = HTDemucs(*pkg.get("args", ()), **pkg["kwargs"])
        set_state(model, pkg["state"])
        if "vocals" not in model.sources:
            raise JobError("demucs model has no vocals source", code="failed")
        return model

    def describe(self) -> dict[str, Any]:
        return {"models_dir": str(self.models_dir), "source_dir": str(self.source_dir), "sample_rate": SR,
                "separator": "htdemucs_ft (vocals model 04573f0d)", "vocoder": "bigvgan_v2_44khz_128band_512x",
                "content_encoder": "whisper-small", "f0": "rmvpe"}

    # ---- hooks: per-step cancel + progress
    def _install_hooks(self) -> None:
        engine = self

        def hook(_module, _args, _kwargs=None):
            hooks, phase = engine._hook_target, engine._phase
            if hooks is None:
                return None
            if hooks.cancelled():
                raise _StopRequested("cancelled")
            phase["calls"] += 1
            if phase["calls"] % 5 == 0 or phase["calls"] == phase["expected"]:
                frac = min(1.0, phase["calls"] / max(1, phase["expected"]))
                hooks.progress(phase["from"] + (phase["to"] - phase["from"]) * frac,
                               f"{phase['label']} {min(phase['calls'], phase['expected'])} of {phase['expected']}")
            return None

        self.model.cfm.estimator.register_forward_pre_hook(hook, with_kwargs=True)
        self.demucs.register_forward_pre_hook(hook, with_kwargs=True)

    def _phase_set(self, expected: int, start: float, end: float, label: str) -> None:
        self._phase.update(calls=0, expected=max(1, int(expected)), **{"from": start, "to": end}, label=label)

    # ---- park / unload
    def _modules(self) -> list:
        mods = [self.campplus, self.vocoder, self.whisper, self.demucs]
        if self.model is not None:
            mods += [self.model[k] for k in self.model]
        if self.rmvpe is not None:
            mods += [self.rmvpe.model, self.rmvpe.mel_extractor]
        return [m for m in mods if m is not None]

    def park(self) -> None:
        import torch
        for m in self._modules():
            m.to("cpu")
        if self.rmvpe is not None:
            self.rmvpe.device = torch.device("cpu")
        torch.cuda.empty_cache()
        self.parked = True

    def unpark(self) -> None:
        for m in self._modules():
            m.to(self.device)
        if self.rmvpe is not None:
            self.rmvpe.device = self.device
        self.parked = False

    def begin_job(self) -> None:
        import torch
        torch.cuda.reset_peak_memory_stats()

    def end_job(self) -> int:
        """Peak VRAM allocated by this job (MB); frees the allocator cache."""
        import torch
        peak = int(torch.cuda.max_memory_allocated() >> 20)
        torch.cuda.empty_cache()
        return peak

    def close(self) -> None:
        self.model = self.whisper = self.rmvpe = self.campplus = self.vocoder = self.demucs = None
        self._hook_target = None
        gc.collect()

    # ---- separation
    def separate(self, song44, shifts: int, hooks: Hooks, seed: int):
        """song44: (N, 2) float32 at 44.1 kHz -> vocals (N, 2) float32."""
        import numpy as np
        import torch
        from demucs.apply import apply_model
        wav = torch.from_numpy(np.ascontiguousarray(to_stereo(song44).T))  # (2, N)
        ref = wav.mean(0)
        mean, std = float(ref.mean()), float(ref.std()) or 1.0
        wav = (wav - mean) / std
        seconds = wav.shape[1] / SR
        segment = float(self.demucs.segment)
        # apply_model(split=True, overlap=0.25) calls the model once per segment of 7.8 s, per shift
        calls = max(1, math.ceil(seconds / (segment * 0.75))) * max(1, shifts)
        self._phase_set(calls, 0.03, 0.3, "separating segment")
        self._hook_target = hooks
        try:
            torch.manual_seed(seed)
            random.seed(seed)
            with torch.no_grad():
                out = apply_model(self.demucs, wav[None], shifts=shifts, split=True, overlap=0.25, progress=False,
                                  device=self.device, num_workers=0)
        finally:
            self._hook_target = None
        vocals = out[0, self.demucs.sources.index("vocals")] * std + mean
        return np.ascontiguousarray(vocals.float().cpu().numpy().T, dtype=np.float32)

    # ---- conversion
    def _semantic(self, waves_16k):
        """Whisper-small encoder features (B=1), as upstream inference.py semantic_fn."""
        import torch
        inputs = self.feature_extractor([waves_16k.squeeze(0).cpu().numpy()], return_tensors="pt",
                                        return_attention_mask=True, sampling_rate=16000)
        features = self.whisper._mask_input_features(inputs.input_features, attention_mask=inputs.attention_mask)
        with torch.no_grad():
            out = self.whisper.encoder(features.to(self.device, self.whisper.encoder.dtype), head_mask=None,
                                       output_attentions=False, output_hidden_states=False, return_dict=True)
        s = out.last_hidden_state.to(torch.float32)
        return s[:, : waves_16k.size(-1) // 320 + 1]

    def _semantic_long(self, waves_16k):
        import torch
        parts = []
        for start, end, keep in whisper_windows(waves_16k.size(-1)):
            parts.append(self._semantic(waves_16k[:, start:end])[:, keep:])
        return torch.cat(parts, dim=1)

    def _f0(self, mono_16k):
        """RMVPE f0 (100 frames/s, 0 = unvoiced) in 30 s windows with 1 s context (whole-song RMVPE needs GBs)."""
        import numpy as np
        n = mono_16k.shape[-1]
        n_frames = n // 160 + 1
        out = np.zeros(n_frames, dtype=np.float32)
        for read_from, read_to, keep_from, keep_to in context_windows(n, F0_WINDOW_S * 16000, F0_CONTEXT_S * 16000):
            f0 = self.rmvpe.infer_from_audio(mono_16k[read_from:read_to], thred=0.03)
            a = (keep_from - read_from) // 160
            b = a + (keep_to - keep_from) // 160 + (1 if keep_to == n else 0)
            k0 = keep_from // 160
            piece = np.asarray(f0[a:b], dtype=np.float32)
            piece = piece[: max(0, min(len(piece), n_frames - k0))]
            out[k0:k0 + len(piece)] = piece
        return out

    def use_checkpoint(self, path: str | None) -> None:
        """Load a voice model (the DiT and length regulator fine-tuned on one person, workers/music-voice/finetune.py)
        or go back to the base weights. Kept loaded until another one is asked for."""
        import torch
        key = str(path) if path else None
        if key == self.checkpoint:
            return
        if self.base_state is None:
            self.base_state = {k: {n: t.detach().to("cpu", copy=True) for n, t in self.model[k].state_dict().items()}
                               for k in ("cfm", "length_regulator")}
        state = self.base_state if key is None else torch.load(key, map_location="cpu", weights_only=True)["net"]
        for name in ("cfm", "length_regulator"):
            current = self.model[name].state_dict()
            # Shape-matching keys only (the trainer's attention caches are sized for its own batch), as upstream does.
            update = {n: t.to(current[n].dtype) for n, t in state.get(name, {}).items()
                      if n in current and tuple(current[n].shape) == tuple(t.shape)}
            self.model[name].load_state_dict(update, strict=False)
        self.checkpoint = key

    def style_of(self, clips44: list) -> Any:
        """Mean CAM++ speaker style of several clips (44.1 kHz mono float32): the voice, not one recording of it."""
        import torch
        import torchaudio
        styles = []
        with torch.no_grad():
            for clip in clips44:
                x = torch.from_numpy(clip[: int(REF_MAX_SECONDS * SR)]).float().to(self.device)[None]
                x16 = torchaudio.functional.resample(x, SR, 16000)
                fbank = torchaudio.compliance.kaldi.fbank(x16, num_mel_bins=80, dither=0, sample_frequency=16000)
                fbank = fbank - fbank.mean(dim=0, keepdim=True)
                styles.append(self.campplus(fbank.unsqueeze(0)))
        return torch.cat(styles, dim=0).mean(dim=0, keepdim=True)

    def convert(self, vocal44, ref44, plan: dict[str, Any], hooks: Hooks) -> dict[str, Any]:
        """vocal44 / ref44: mono float32 at 44.1 kHz -> converted vocal (mono, 44.1 kHz, same length).

        plan extras (voice profiles): `checkpoint` (a voice model), `style_clips` (sung clips for the mean style),
        `reference_sung` (the reference is singing, not speech), `singer_range` + `key_match` (move the line into the
        singer's range; the result's `key` says whether the backing must move too)."""
        import numpy as np
        import torch
        import torchaudio
        from modules.audio import mel_spectrogram
        dev = self.device
        self.use_checkpoint(plan.get("checkpoint"))
        timings: dict[str, float] = {}
        torch.manual_seed(plan["seed"])
        random.seed(plan["seed"])
        t0 = time.monotonic()
        with torch.no_grad():
            src = torch.from_numpy(np.clip(vocal44, -1.0, 1.0)).float().to(dev)[None]
            ref = torch.from_numpy(np.clip(ref44, -1.0, 1.0)).float().to(dev)[None]
            src16 = torchaudio.functional.resample(src, SR, 16000)
            ref16 = torchaudio.functional.resample(ref, SR, 16000)
            hooks.progress(0.31, "content features")
            s_alt = self._semantic_long(src16)
            s_ori = self._semantic(ref16)
            mel = mel_spectrogram(src, **self.mel_args)
            mel2 = mel_spectrogram(ref, **self.mel_args)
            fbank = torchaudio.compliance.kaldi.fbank(ref16, num_mel_bins=80, dither=0, sample_frequency=16000)
            fbank = fbank - fbank.mean(dim=0, keepdim=True)
            style = self.campplus(fbank.unsqueeze(0))
            if plan.get("style_clips"):
                style = self.style_of([ref44, *plan["style_clips"]])
            if hooks.cancelled():
                raise _StopRequested("cancelled")
            hooks.progress(0.33, "pitch tracking")
            f0_ref = self._f0(ref16[0])
            f0_src = self._f0(src16[0])
            src_median, ref_median = voiced_median(f0_src), voiced_median(f0_ref)
            key = None
            if plan["pitch"] == "auto" and plan.get("singer_range"):
                key = plan_key(plan.get("key_match", "auto"), vocal_tessitura(f0_src), plan["singer_range"])
            if key is not None and key["mode"] != "none":
                pitch = {"mode": f"range-{key['mode']}", "semitones": int(key["semitones"]), "estimate": None}
            else:
                pitch = resolve_pitch(plan["pitch"], src_median, ref_median, bool(plan.get("reference_sung")),
                                      bool(plan.get("source_speech")))
            f0_shifted = shift_f0(f0_src, pitch["semitones"])
            timings["features"] = round(time.monotonic() - t0, 3)

            lengths = torch.LongTensor([mel.size(2)]).to(dev)
            cond = self.model.length_regulator(s_alt, ylens=lengths, n_quantizers=3,
                                               f0=torch.from_numpy(f0_shifted).to(dev)[None])[0]
            prompt = self.model.length_regulator(s_ori, ylens=torch.LongTensor([mel2.size(2)]).to(dev), n_quantizers=3,
                                                 f0=torch.from_numpy(f0_ref).to(dev)[None])[0]
            window = CONTEXT_FRAMES - mel2.size(2)
            spans = chunk_windows(cond.size(1), window, OVERLAP_FRAMES)
            steps, cfg = plan["steps"], plan["cfg_rate"]
            self._phase_set(len(spans) * steps, 0.35, 0.9, "diffusion step")
            self._hook_target = hooks
            waves = []
            t1 = time.monotonic()
            try:
                for start, end in spans:
                    if hooks.cancelled():
                        raise _StopRequested("cancelled")
                    cat = torch.cat([prompt, cond[:, start:end]], dim=1)
                    with torch.autocast(device_type="cuda", dtype=torch.float16):
                        target = self.model.cfm.inference(cat, torch.LongTensor([cat.size(1)]).to(dev), mel2, style,
                                                          None, steps, inference_cfg_rate=cfg)
                        target = target[:, :, mel2.size(-1):]
                    wave = self.vocoder(target.float()).squeeze()
                    waves.append(wave.float().cpu().numpy())
            finally:
                self._hook_target = None
            timings["diffusion_vocoder"] = round(time.monotonic() - t1, 3)
        out = crossfade_join(waves, OVERLAP_FRAMES * HOP)
        out = fit_length(out, len(vocal44))
        tess = vocal_tessitura(f0_src)
        return {"audio": out.astype(np.float32), "pitch": pitch, "source_median_hz": src_median,
                "reference_median_hz": ref_median, "chunks": len(spans), "window_frames": int(window),
                "reference_seconds": round(len(ref44) / SR, 2), "timings": timings,
                "key": key, "vocal_tessitura": None if tess is None else [round(tess[0], 1), round(tess[1], 1)]}


def models_dir() -> Path:
    if os.environ.get("MUSIC_VOICE_MODELS"):
        return Path(os.environ["MUSIC_VOICE_MODELS"])
    if os.environ.get("MOONPIE_MUSIC_MODELS"):
        return Path(os.environ["MOONPIE_MUSIC_MODELS"]) / "seed-vc"
    from moonpie_worker.paths import resolve_roots
    return Path(resolve_roots()["MOONPIE_MUSIC_MODELS"]) / "seed-vc"


def source_dir() -> Path:
    if os.environ.get("SEEDVC_SRC"):
        return Path(os.environ["SEEDVC_SRC"])
    from moonpie_worker.paths import resolve_roots
    envs = os.environ.get("MOONPIE_MUSIC_ENVS") or resolve_roots()["MOONPIE_MUSIC_ENVS"]
    return (Path(envs) / ".." / "src" / "seed-vc").resolve()


# ---------------------------------------------------------------------------------------------------------- worker
class MusicVoiceWorker(Worker):
    supports_park = True
    engine_factory: Callable[[Path, Path], Any] = SeedVCEngine

    def __init__(self, manifest_path: Path | None = None):
        super().__init__(manifest_path)
        self.engine: Any = None
        self.lock = threading.Lock()
        self.load_info: dict[str, Any] = {}

    # ---- lifecycle
    def load(self, options, report):
        options = dict(options or {})
        if options:
            raise JobError(f"Unknown load options: {', '.join(sorted(options))}", code="invalid_spec")
        if self.engine is not None and self.engine.parked:
            report("moving the models back to the GPU", 0.3)
            with self.lock:
                self.engine.unpark()
            report("ready", 1.0)
            return self.engine.describe()
        if self.engine is not None:
            return self.engine.describe()
        engine = self.engine_factory(models_dir(), source_dir())
        try:
            self.load_info = engine.load(options, report) or {}
        except BaseException:
            engine.close()
            gc.collect()
            sysutil.release_cuda()
            raise
        self.engine = engine
        return self.load_info

    def park(self) -> None:
        if self.engine is not None:
            with self.lock:
                self.engine.park()

    def unload(self) -> None:
        with self.lock:
            if self.engine is not None:
                self.engine.close()
            self.engine = None
        gc.collect()
        sysutil.release_cuda()

    def health(self):
        out = {"engine": ENGINE["id"], "label": ENGINE["label"], "license": ENGINE["license"],
               "commercial_use": COMMERCIAL_USE, "sample_rate": ENGINE["sample_rate"],
               "max_seconds": ENGINE["max_seconds"], "models_dir": str(models_dir()), "source_dir": str(source_dir())}
        if self.engine is not None:
            out.update(self.engine.describe())
            out["parked"] = self.engine.parked
        return out

    def run_self_check(self, need_cuda: bool = True):
        src = str(source_dir())
        if src not in sys.path:
            sys.path.insert(0, src)
        _install_dac_stub()
        with contextlib.redirect_stdout(sys.stderr):
            return super().run_self_check(need_cuda)

    # ---- validation
    def check(self, op, spec):
        if op != "convert":
            return spec
        if (spec.get("vocals_path") is None) != (spec.get("instrumental_path") is None):
            raise SpecError("vocals_path and instrumental_path go together (both stems, or neither)",
                            field="vocals_path" if spec.get("vocals_path") is None else "instrumental_path")
        pitch = spec.get("pitch", "auto")
        if isinstance(pitch, str) and pitch != "auto":
            raise SpecError('pitch must be "auto" or whole semitones from -12 to 12', field="pitch")
        return spec

    # ---- job
    def run(self, job, ctx):
        if job.op == "separate":
            return self.run_separate(job, ctx)
        if job.op == "finetune":
            return self.run_finetune(job, ctx)
        return self.run_convert(job, ctx)

    def run_finetune(self, job, ctx):
        """Op `finetune`: train a voice model on one person's recordings (finetune.py in a child process on this
        worker's GPU). The recordings are cut into 1-25 s pieces at 44.1 kHz; the model is voice_model.pth."""
        import numpy as np
        import soundfile as sf
        spec = job.spec
        data = ctx.path("data/x").parent
        total = 0.0
        pieces = 0
        ctx.stage("preparing the recordings", 0.01)
        for i, sample in enumerate(spec["samples"]):
            audio, rate = read_audio(self._input(ctx, sample["path"], f"samples[{i}].path"))
            mono = resample(to_mono(audio), rate, SR)
            for k, (a, b) in enumerate(split_pieces(mono, SR)):
                piece = mono[a:b]
                sf.write(str(data / f"{i:03d}_{k:02d}.wav"), piece, SR, subtype="PCM_16")
                total += len(piece) / SR
                pieces += 1
        if total < 10.0:
            raise SpecError(f"only {total:.1f} s of usable audio in the recordings; a voice model needs at least 10 s",
                            field="samples")
        steps = int(spec["steps"]) if spec.get("steps") else auto_steps(pieces, int(spec["batch_size"]))
        out = ctx.path("run/x").parent
        cmd = [sys.executable, str(Path(__file__).resolve().parent / "finetune.py"), "--data", str(data), "--out", str(out),
               "--steps", str(steps), "--batch", str(int(spec["batch_size"])), "--models", str(models_dir()),
               "--source", str(source_dir())]
        env = dict(os.environ, TQDM_DISABLE="1", PYTHONUNBUFFERED="1")
        started = time.monotonic()
        ctx.stage("training", 0.05)
        # The loaded inference models stay on the GPU (about 2 GB); the lock keeps conversions out meanwhile.
        with self.lock:
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env, bufsize=1)
            done: dict[str, Any] = {}
            error = None
            tail: list[str] = []
            stop_sent = False
            try:
                assert proc.stdout is not None
                for raw in proc.stdout:
                    for line in raw.replace("\r", "\n").splitlines():
                        row = parse_progress(line)
                        if row is None:
                            if line.strip():
                                tail = (tail + [line.strip()[:300]])[-20:]
                            continue
                        if "step" in row:
                            ctx.progress(0.05 + 0.9 * min(1.0, row["step"] / max(1, row["steps"])),
                                         f"training step {row['step']} of {row['steps']}", step=row["step"],
                                         steps=row["steps"])
                        elif row.get("done"):
                            done = row
                        elif row.get("error"):
                            error = str(row["error"])
                    if ctx.cancelled and not stop_sent:
                        (out / "STOP").touch()
                        stop_sent = True
                proc.wait()
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()
        if ctx.cancelled:
            raise Cancelled()
        if proc.returncode or not done:
            text = error or (tail[-1] if tail else f"exit code {proc.returncode}")
            if "out of memory" in text.lower():
                raise OutOfMemory(text[:400])
            raise JobError(f"Training failed: {text}"[:400], code="failed")
        model = Path(done["checkpoint"])
        model.replace(ctx.path("voice_model.pth"))
        ctx.add_output("voice_model.pth", "model")
        for leftover in (data, out):
            for f in leftover.glob("*"):
                f.unlink(missing_ok=True)
        return {"steps": int(done.get("steps") or steps), "audio_seconds": round(total, 1), "pieces": pieces,
                "samples": len(spec["samples"]), "seconds": round(time.monotonic() - started, 1),
                "base_model": "DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2",
                "license": ENGINE["license"], "licenses": dict(LICENSES)}

    def run_separate(self, job, ctx):
        """Op `separate`: the song -> vocals.wav + instrumental.wav (+ audio.wav: the song, with the stems' gain)."""
        import numpy as np
        spec = job.spec
        engine = self.engine
        if engine is None or engine.parked:
            raise JobError("The vocal separator is not ready: not loaded", code="failed")
        seed = int(spec["seed"]) if spec.get("seed") is not None else random.randrange(2**31)
        quality = spec["quality"]
        shifts = SEPARATE_SHIFTS[quality]
        timings: dict[str, float] = {}
        song_path = self._input(ctx, spec["song_path"], "song_path")
        t0 = time.monotonic()
        song, rate = read_audio(song_path)
        channels_in = int(song.shape[1])
        song = to_stereo(song)
        n = len(song)
        seconds = n / rate
        if seconds > MAX_SONG_SECONDS + 1:
            raise SpecError(f"the audio is {seconds:.0f} s long; at most {MAX_SONG_SECONDS:.0f} s", field="song_path")
        if seconds < 1:
            raise SpecError("the audio is shorter than 1 s", field="song_path")
        timings["read"] = round(time.monotonic() - t0, 3)
        hooks = Hooks(stage=lambda name, p: ctx.stage(name, p), progress=lambda p, msg: ctx.progress(p, msg),
                      cancelled=lambda: ctx.cancelled)
        with self.lock:
            ctx.check_cancelled()
            engine.begin_job()
            try:
                ctx.stage("separating", 0.02)
                t1 = time.monotonic()
                song44 = resample(song, rate, SR)
                vocals44 = engine.separate(song44, shifts, hooks, seed)
                timings["separate"] = round(time.monotonic() - t1, 3)
            except _StopRequested as exc:
                raise Cancelled() from exc
            except (JobError, Cancelled, SpecError):
                raise
            except Exception as exc:  # noqa: BLE001
                if ctx.cancelled:
                    raise Cancelled() from exc
                text = str(exc) or type(exc).__name__
                if "out of memory" in text.lower():
                    sysutil.release_cuda()
                    raise OutOfMemory(text[:400]) from exc
                if "CUDA error" in text or "device-side assert" in text:
                    raise JobError("GPU error during separation; restarting the worker", code="worker_fatal",
                                   retryable=True, fatal=True) from exc
                raise JobError(text[:400], code="failed") from exc
            finally:
                peak_vram = engine.end_job()
        ctx.check_cancelled()

        ctx.stage("mixing", 0.9)
        t1 = time.monotonic()
        vocals = fit_length(resample(vocals44, SR, rate), n)
        if not vocals.size or not np.isfinite(vocals).all():
            raise JobError("The separator produced invalid audio; try again", code="failed")
        mix, vocals_out, instrumental_out, gain = split_stems(song, vocals, spec["normalize"])
        with ctx.timer("write"):
            write_wav24(ctx.path("audio.wav"), mix, rate)
            ctx.add_output("audio.wav", "audio")
            write_wav24(ctx.path("vocals.wav"), vocals_out, rate)
            ctx.add_output("vocals.wav", "vocals")
            write_wav24(ctx.path("instrumental.wav"), instrumental_out, rate)
            ctx.add_output("instrumental.wav", "instrumental")
        timings["mix"] = round(time.monotonic() - t1, 3)
        for name, value in timings.items():
            ctx.add_timing(name, value)
        stats, vstats, istats = audio_stats(mix), audio_stats(vocals_out), audio_stats(instrumental_out)
        # How loud the vocal stem is next to the whole song: a near-silent stem means there was little or no singing.
        vocal_level_db = round(vstats["rms_dbfs"] - stats["rms_dbfs"], 1) if stats["rms_dbfs"] > -119 else None
        return {
            "engine": "htdemucs_ft", "separator": "htdemucs_ft vocals", "quality": quality, "demucs_shifts": shifts,
            "seed": seed, "seconds": round(seconds, 2), "duration": round(len(mix) / rate, 2), "sample_rate": rate,
            "channels": 2, "channels_in": channels_in, "normalize": spec["normalize"],
            "master_gain_db": round(20 * math.log10(max(gain, 1e-9)), 2), "peak": stats["peak"],
            "rms_dbfs": stats["rms_dbfs"], "vocals_rms_dbfs": vstats["rms_dbfs"],
            "instrumental_rms_dbfs": istats["rms_dbfs"], "vocal_level_db": vocal_level_db,
            "vocals_found": vocal_level_db is not None and vocal_level_db > VOCALS_FOUND_DB,
            "license": SEPARATE_LICENSE, "licenses": {"demucs": "MIT"}, "commercial_use": True,
            "license_note": SEPARATE_LICENSE_NOTE, "peak_vram_mb": peak_vram, "timings": timings,
        }

    def run_convert(self, job, ctx):
        import numpy as np
        spec = job.spec
        engine = self.engine
        if engine is None or engine.parked:
            raise JobError("Seed-VC is not ready: not loaded", code="failed")
        seed = spec["seed"] if spec.get("seed") is not None else random.randrange(2**31)
        quality = spec["quality"]
        plan = {"seed": int(seed), "quality": quality, "steps": steps_for(quality), "cfg_rate": cfg_for(spec["similarity"]),
                "pitch": spec["pitch"], "demucs_shifts": QUALITIES[quality]["demucs_shifts"],
                "reference_sung": spec.get("reference_kind") == "singing", "key_match": spec.get("key_match", "auto"),
                "source_speech": spec.get("source_kind") == "speech",
                "singer_range": spec.get("singer_range")}
        if spec.get("checkpoint_path"):
            plan["checkpoint"] = str(self._input(ctx, spec["checkpoint_path"], "checkpoint_path", MAX_CHECKPOINT_BYTES))
        style_clips = []
        for i, path in enumerate(spec.get("style_paths") or []):
            audio, r = read_audio(self._input(ctx, path, f"style_paths[{i}]"))
            style_clips.append(resample(to_mono(audio), r, SR)[: int(REF_MAX_SECONDS * SR)])
        if style_clips:
            plan["style_clips"] = style_clips
        timings: dict[str, float] = {}
        song_path = self._input(ctx, spec["song_path"], "song_path")
        voice_path = self._input(ctx, spec["voice_path"], "voice_path")
        stems = spec.get("vocals_path") is not None
        if stems:
            vocals_path = self._input(ctx, spec["vocals_path"], "vocals_path")
            instrumental_path = self._input(ctx, spec["instrumental_path"], "instrumental_path")
        t0 = time.monotonic()
        voice, voice_rate = read_audio(voice_path)
        ref44 = prepare_reference(to_mono(voice), voice_rate)
        if stems:
            vocals, rate = read_audio(vocals_path)
            instrumental, inst_rate = read_audio(instrumental_path)
            if inst_rate != rate:
                instrumental = resample(instrumental, inst_rate, rate)
            n = max(len(vocals), len(instrumental))
            if abs(len(vocals) - len(instrumental)) > rate // 2:
                raise SpecError("vocals_path and instrumental_path differ in length by more than 0.5 s",
                                field="instrumental_path")
            vocals, instrumental = fit_length(to_stereo(vocals), n), fit_length(to_stereo(instrumental), n)
        else:
            song, rate = read_audio(song_path)
            song = to_stereo(song)
            n = len(song)
        seconds = n / rate
        if seconds > MAX_SONG_SECONDS + 1:
            raise SpecError(f"the song is {seconds:.0f} s long; at most {MAX_SONG_SECONDS:.0f} s", field="song_path")
        if seconds < 1:
            raise SpecError("the song is shorter than 1 s", field="song_path")
        timings["read"] = round(time.monotonic() - t0, 3)

        hooks = Hooks(stage=lambda name, p: ctx.stage(name, p), progress=lambda p, msg: ctx.progress(p, msg),
                      cancelled=lambda: ctx.cancelled)
        with self.lock:
            ctx.check_cancelled()
            engine.begin_job()
            try:
                if stems:
                    ctx.stage("separating", 0.02)
                    ctx.progress(0.3, "using the song's own stems")
                    vocals44 = resample(to_mono(vocals), rate, SR)
                else:
                    ctx.stage("separating", 0.02)
                    t1 = time.monotonic()
                    song44 = resample(song, rate, SR)
                    vocals_st44 = engine.separate(song44, plan["demucs_shifts"], hooks, plan["seed"])
                    vocals = fit_length(resample(vocals_st44, SR, rate), n)
                    instrumental = song - vocals
                    vocals44 = to_mono(vocals_st44)
                    timings["separate"] = round(time.monotonic() - t1, 3)
                ctx.check_cancelled()
                ctx.stage("converting", 0.3)
                t1 = time.monotonic()
                converted = engine.convert(vocals44, ref44, plan, hooks)
                timings["convert"] = round(time.monotonic() - t1, 3)
                for name, value in converted.get("timings", {}).items():
                    timings[f"convert_{name}"] = value
            except _StopRequested as exc:
                raise Cancelled() from exc
            except (JobError, Cancelled, SpecError):
                raise
            except Exception as exc:  # noqa: BLE001
                if ctx.cancelled:
                    raise Cancelled() from exc
                text = str(exc) or type(exc).__name__
                if "out of memory" in text.lower():
                    sysutil.release_cuda()
                    raise OutOfMemory(text[:400]) from exc
                if "CUDA error" in text or "device-side assert" in text:
                    raise JobError("GPU error during conversion; restarting the worker", code="worker_fatal",
                                   retryable=True, fatal=True) from exc
                raise JobError(text[:400], code="failed") from exc
            finally:
                peak_vram = engine.end_job()
        ctx.check_cancelled()

        key = converted.get("key") or {}
        if key.get("backing"):
            # The song moves into the singer's range: the band moves by the same interval, so it stays in tune.
            ctx.stage("transposing the backing track", 0.9)
            t1 = time.monotonic()
            instrumental = transpose(instrumental, rate, key["semitones"])
            timings["transpose"] = round(time.monotonic() - t1, 3)
        ctx.stage("mixing", 0.92)
        t1 = time.monotonic()
        conv = fit_length(resample(converted["audio"], SR, rate), n)
        if not conv.size or not np.isfinite(conv).all():
            raise JobError("The model produced invalid audio; try another seed", code="failed")
        original_mono = to_mono(vocals)
        gate = activity_mask(original_mono, rate)
        conv = conv * gate
        # The converted vocal at the original's level, section by section (a quiet clone verse, a shouted chorus).
        curve, whole_db, (low_db, high_db) = section_gains(conv, original_mono, gate, rate)
        conv = conv * curve
        gain = 10 ** (whole_db / 20)
        mix, vocals_out, instrumental_out, master_gain, limited_db = mix_down_limited(instrumental, conv, rate, spec["normalize"])
        with ctx.timer("write"):
            write_wav24(ctx.path("audio.wav"), mix, rate)
            ctx.add_output("audio.wav", "audio")
            write_wav24(ctx.path("vocals.wav"), vocals_out, rate)
            ctx.add_output("vocals.wav", "vocals")
            write_wav24(ctx.path("instrumental.wav"), instrumental_out, rate)
            ctx.add_output("instrumental.wav", "instrumental")
        timings["mix"] = round(time.monotonic() - t1, 3)
        for name, value in timings.items():
            ctx.add_timing(name, value)
        stats, vstats, istats = audio_stats(mix), audio_stats(vocals_out), audio_stats(instrumental_out)
        pitch = converted["pitch"]
        sung = float(gate.mean()) if gate.size else 0.0
        return {
            "engine": ENGINE["id"],
            "model": "voice model (fine-tuned Seed-VC)" if plan.get("checkpoint") else "DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2",
            "quality": quality, "steps": plan["steps"], "similarity": spec["similarity"], "cfg_rate": plan["cfg_rate"],
            "seed": plan["seed"], "pitch": spec["pitch"], "pitch_mode": pitch["mode"],
            "pitch_shift": pitch["semitones"], "pitch_estimate": pitch["estimate"],
            "source_median_hz": _round(converted.get("source_median_hz")),
            "voice_median_hz": _round(converted.get("reference_median_hz")),
            "pitch_note": (None if pitch["semitones"] % 12 == 0 or key.get("backing") else
                           "the vocal is shifted by a non-octave interval but the instrumental is not: it will be "
                           "out of key with the band"),
            "key_mode": key.get("mode") if key else None, "backing_shift": key["semitones"] if key.get("backing") else 0,
            "vocal_tessitura": converted.get("vocal_tessitura"), "singer_range": spec.get("singer_range"),
            "voice_model": bool(plan.get("checkpoint")), "style_clips": len(style_clips),
            "reference_kind": spec.get("reference_kind") or "speech",
            "separated": not stems, "separator": None if stems else "htdemucs_ft vocals",
            "demucs_shifts": None if stems else plan["demucs_shifts"],
            "seconds": round(seconds, 2), "duration": round(len(mix) / rate, 2), "sample_rate": rate, "channels": 2,
            "voice_seconds": converted.get("reference_seconds"), "chunks": converted.get("chunks"),
            "window_frames": converted.get("window_frames"), "vocal_gain_db": round(20 * math.log10(max(gain, 1e-9)), 2),
            "vocal_gain_range_db": [round(low_db, 2), round(high_db, 2)], "limiter_db": round(limited_db, 2),
            "master_gain_db": round(20 * math.log10(max(master_gain, 1e-9)), 2), "sung_fraction": round(sung, 3),
            "normalize": spec["normalize"], "peak": stats["peak"], "rms_dbfs": stats["rms_dbfs"],
            "vocals_rms_dbfs": vstats["rms_dbfs"], "instrumental_rms_dbfs": istats["rms_dbfs"],
            "license": ENGINE["license"], "licenses": dict(LICENSES), "commercial_use": COMMERCIAL_USE,
            "license_note": LICENSE_NOTE, "peak_vram_mb": peak_vram, "timings": timings,
        }

    @staticmethod
    def _input(ctx, value: str, label: str, limit: int = MAX_INPUT_BYTES) -> Path:
        path = ctx.resolve_input(value, label)  # refuses paths outside the job dirs and MOONPIE_WORKER_READ_ROOTS
        if path.stat().st_size > limit:
            raise SpecError(f"{label} is larger than {limit >> 20} MB", field=label, http_status=413)
        return path


def split_pieces(mono, rate: int, max_s: float = 25.0, min_s: float = 1.0) -> list[tuple[int, int]]:
    """Cut a recording into training pieces of at most `max_s` seconds, at the quietest moment near each limit (so a
    note is not cut in half); pieces under `min_s` are dropped (the trainer skips them anyway)."""
    import numpy as np
    n = len(mono)
    out: list[tuple[int, int]] = []
    start = 0
    frame = max(1, int(rate * 0.02))
    while n - start > max_s * rate:
        lo, hi = start + int((max_s - 5) * rate), start + int(max_s * rate)
        seg = np.asarray(mono[lo:hi], dtype=np.float64)
        usable = len(seg) // frame * frame
        rms = np.sqrt(np.mean(seg[:usable].reshape(-1, frame) ** 2, axis=1)) if usable else np.zeros(1)
        cut = lo + int(np.argmin(rms)) * frame
        out.append((start, cut))
        start = cut
    if n - start >= min_s * rate:
        out.append((start, n))
    return [(a, b) for a, b in out if b - a >= min_s * rate]


#: Passes over the recordings a voice model trains for when the request names no step count. Measured on VocalSet
#: singer f1 (13 pieces, 2.5 min): ~23 passes (150 steps) gave the closest voice, ~90 passes (600 steps) over-fitted
#: and was further from her than no training at all (docs/benchmarks/voice-cloning.md).
AUTO_PASSES = 20


def auto_steps(pieces: int, batch_size: int) -> int:
    """Training steps for `pieces` recordings: about AUTO_PASSES passes, between 100 and 1500 steps."""
    return int(max(100, min(1500, round(AUTO_PASSES * pieces / max(1, batch_size)))))


def parse_progress(line: str) -> dict[str, Any] | None:
    """A JSON progress line of finetune.py, or None (its other output: the trainer's own prints)."""
    line = line.strip()
    start = line.find("{")
    if start < 0:
        return None
    try:
        row = json.loads(line[start:])
    except ValueError:
        return None
    return row if isinstance(row, dict) else None


def _round(value: float | None) -> float | None:
    return None if value is None else round(float(value), 1)


if __name__ == "__main__":
    os.environ.setdefault("TORCHDYNAMO_DISABLE", "1")
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
    os.environ.setdefault("TQDM_DISABLE", "1")
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
    main(MusicVoiceWorker)
