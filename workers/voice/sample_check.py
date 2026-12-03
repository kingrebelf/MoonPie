"""Checks and cleaning of one voice-profile recording (op `check_sample` of the voice worker).

Pure numpy (and librosa for pitch), so the unit tests run without a GPU. The op decodes the recording, measures it
(clipping, noise floor, level), trims the silence, cleans it with ffmpeg (rumble cut, noise reduction when it is
noisy, loudness evened out), transcribes it and tracks its pitch, then scores it. The thresholds are in one place
here; `docs/VOICE-PROFILES.md` repeats them for people.
"""
from __future__ import annotations

import math
import re
from typing import Any

import numpy as np

FRAME_S = 0.02
#: A sample shorter than this (after trimming) is refused as a reference.
MIN_SECONDS = 2.0
#: Longer recordings are cut here (a profile is many short recordings, not one long one).
MAX_SECONDS = 120.0
#: Below this signal-to-noise ratio (dB) the recording is cleaned (denoise "auto") and flagged.
DENOISE_BELOW_SNR = 30.0
NOISY_SNR = 18.0
VERY_NOISY_SNR = 10.0
#: Share of full-scale samples above which a recording counts as clipped.
CLIPPING_WARN = 0.0005
CLIPPING_BAD = 0.005
#: Speech pauses longer than this are shortened to PAUSE_KEEP_S.
PAUSE_MAX_S = 0.7
PAUSE_KEEP_S = 0.35
#: Pitch-tracker search ranges (Hz): speech, and singing (A1 to F6).
SPEECH_F0 = (60.0, 500.0)
SINGING_F0 = (55.0, 1400.0)


def db(x: float) -> float:
    return 20.0 * math.log10(max(float(x), 1e-9))


def frame_rms(x: np.ndarray, rate: int, frame_s: float = FRAME_S) -> np.ndarray:
    n = max(1, int(rate * frame_s))
    usable = len(x) // n * n
    if usable == 0:
        return np.zeros(1, dtype=np.float64)
    return np.sqrt(np.mean(np.square(x[:usable].astype(np.float64).reshape(-1, n)), axis=1) + 1e-12)


def clipping_fraction(x: np.ndarray, threshold: float = 0.999) -> float:
    """Share of samples at (or within 0.1 % of) full scale, counting only runs of 2+ such samples (a single full-scale
    peak is not audible clipping)."""
    if not len(x):
        return 0.0
    hot = np.abs(x) >= threshold
    if not hot.any():
        return 0.0
    runs = hot[1:] & hot[:-1]
    return float(runs.sum()) / float(len(x))


def activity(rms: np.ndarray, floor_db: float = -50.0, below_peak_db: float = 40.0) -> np.ndarray:
    """Frames with sound in them: louder than max(floor_db, the loud frames' level - below_peak_db)."""
    level = 20 * np.log10(rms + 1e-12)
    loud = float(np.percentile(level, 95)) if len(level) else -120.0
    return level > max(floor_db, loud - below_peak_db)


def noise_and_signal(x: np.ndarray, rate: int) -> tuple[float | None, float | None]:
    """(noise floor dBFS, voice level dBFS): the 10th percentile of frame levels against the median of active frames.
    None when the recording has no quiet part to measure noise on (it was cut tight) or no sound at all."""
    rms = frame_rms(x, rate)
    if len(rms) < 10:
        return None, None
    level = 20 * np.log10(rms + 1e-12)
    active = activity(rms)
    if active.sum() < 5:
        return None, None
    signal = float(np.median(level[active]))
    quiet = level[~active]
    noise = float(np.percentile(quiet, 50)) if len(quiet) >= 5 else float(np.percentile(level, 5))
    return noise, signal


def trim_plan(x: np.ndarray, rate: int, speech: bool, margin_s: float = 0.15) -> list[tuple[int, int]]:
    """Sample spans to keep: the leading and trailing silence cut (a margin kept), and for speech every pause longer
    than PAUSE_MAX_S shortened to PAUSE_KEEP_S. Singing keeps its rests (they are part of the phrasing)."""
    rms = frame_rms(x, rate)
    active = activity(rms)
    n = max(1, int(rate * FRAME_S))
    if not active.any():
        return []
    idx = np.flatnonzero(active)
    margin = int(margin_s / FRAME_S)
    first, last = max(0, int(idx[0]) - margin), min(len(active) - 1, int(idx[-1]) + margin)
    if not speech:
        return [(first * n, min(len(x), (last + 1) * n))]
    spans: list[tuple[int, int]] = []
    start = first
    gap_start = None
    max_gap, keep = int(PAUSE_MAX_S / FRAME_S), int(PAUSE_KEEP_S / FRAME_S)
    for i in range(first, last + 1):
        if not active[i]:
            gap_start = i if gap_start is None else gap_start
            continue
        if gap_start is not None and i - gap_start > max_gap:
            half = keep // 2
            spans.append((start * n, (gap_start + half) * n))
            start = i - (keep - half)
        gap_start = None
    spans.append((start * n, min(len(x), (last + 1) * n)))
    return spans


def apply_spans(x: np.ndarray, spans: list[tuple[int, int]], rate: int, fade_s: float = 0.01) -> np.ndarray:
    """Join the kept spans with short fades so the cuts do not click."""
    if not spans:
        return x[:0]
    fade = max(1, int(rate * fade_s))
    parts = []
    for a, b in spans:
        piece = x[a:b].astype(np.float32).copy()
        if len(spans) > 1 and len(piece) > 2 * fade:
            ramp = np.linspace(0.0, 1.0, fade, dtype=np.float32)
            piece[:fade] *= ramp
            piece[-fade:] *= ramp[::-1]
        parts.append(piece)
    return np.concatenate(parts)


def should_denoise(mode: str, snr: float | None, noise_db: float | None) -> bool:
    if mode == "on":
        return True
    if mode == "off" or snr is None or noise_db is None:
        return False
    return snr < DENOISE_BELOW_SNR and noise_db > -70.0


def denoise_filter(snr: float | None, noise_db: float | None) -> str:
    """ffmpeg afftdn tuned to the measured noise: stronger reduction for noisier recordings, the noise floor where
    it was measured (afftdn accepts -80..-20 dB)."""
    reduction = 12.0 if snr is None else min(30.0, max(8.0, 36.0 - snr))
    floor = -50.0 if noise_db is None else min(-20.0, max(-80.0, noise_db))
    return f"afftdn=nr={reduction:.0f}:nf={floor:.0f}:tn=1"


def clean_filters(kind: str, denoise: str | None) -> str:
    """The ffmpeg chain for the trimmed audio: rumble cut (lower for singing: a bass sings down to ~55 Hz), the
    optional noise reduction, loudness evened out to -20 LUFS with a -1.5 dBTP ceiling."""
    chain = ["highpass=f=50" if kind == "singing" else "highpass=f=70"]
    if denoise:
        chain.append(denoise)
    chain.append("loudnorm=I=-20:TP=-1.5:LRA=11")
    return ",".join(chain)


def pitch_track(x16: np.ndarray, kind: str, hop: int = 320) -> tuple[np.ndarray, float]:
    """f0 (Hz, NaN where unvoiced) of 16 kHz audio with pYIN, and the frame length in seconds. At most 120 s."""
    import librosa
    fmin, fmax = SINGING_F0 if kind == "singing" else SPEECH_F0
    x16 = x16[: 16000 * int(MAX_SECONDS)]
    if len(x16) < 16000 * 0.3:
        return np.array([]), hop / 16000
    f0, voiced, _prob = librosa.pyin(x16.astype(np.float32), fmin=fmin, fmax=fmax, sr=16000, frame_length=1024,
                                     hop_length=hop, center=True)
    # pYIN's own voicing decision (its HMM), gated by energy so breaths and room noise do not count. A threshold on
    # the per-frame probability instead dropped most frames of loud vibrato singing (VocalSet f1 scales: 0.9 of 10 s).
    rms = librosa.feature.rms(y=x16.astype(np.float32), frame_length=1024, hop_length=hop, center=True)[0]
    n = min(len(f0), len(rms))
    loud = np.zeros(len(f0), dtype=bool)
    loud[:n] = activity(rms[:n])
    f0 = np.where(voiced & loud, f0, np.nan)
    return f0, hop / 16000


def median_smooth(f0: np.ndarray, width: int = 5) -> np.ndarray:
    """A running median over voiced frames (an octave jump of one frame is removed); unvoiced frames stay NaN."""
    out = f0.copy()
    half = width // 2
    for i in range(len(f0)):
        if np.isnan(f0[i]):
            continue
        window = f0[max(0, i - half): i + half + 1]
        window = window[~np.isnan(window)]
        if len(window):
            out[i] = float(np.median(window))
    return out


def pitch_summary(f0: np.ndarray, frame_s: float, min_seconds: float = 0.05) -> dict[str, Any] | None:
    voiced = f0[~np.isnan(f0)]
    if len(voiced) < 5:
        return None
    midi = np.round(69 + 12 * np.log2(voiced / 440.0)).astype(int)
    notes, counts = np.unique(midi, return_counts=True)
    histogram = [[int(n), round(float(c) * frame_s, 2)] for n, c in zip(notes, counts) if c * frame_s >= min_seconds]
    return {"median_hz": round(float(np.median(voiced)), 1), "low_hz": round(float(np.percentile(voiced, 5)), 1),
            "high_hz": round(float(np.percentile(voiced, 95)), 1), "histogram": histogram,
            "voiced_seconds": round(len(voiced) * frame_s, 2)}


def normalise_words(text: str) -> list[str]:
    text = (text or "").lower().replace("’", "'")
    text = re.sub(r"[^\w' ]+", " ", text)
    return text.split()


def wer(reference: str, hypothesis: str) -> float:
    r, h = normalise_words(reference), normalise_words(hypothesis)
    if not r:
        return 0.0 if not h else 1.0
    d = list(range(len(h) + 1))
    for i in range(1, len(r) + 1):
        prev, d[0] = d[0], i
        for j in range(1, len(h) + 1):
            cur = min(d[j] + 1, d[j - 1] + 1, prev + (r[i - 1] != h[j - 1]))
            prev, d[j] = d[j], cur
    return round(d[len(h)] / len(r), 3)


def issue(code: str, level: str, message: str) -> dict[str, str]:
    return {"code": code, "level": level, "message": message}


def assess(*, kind: str, seconds: float, voiced_seconds: float, clipping: float, peak_db: float,
           snr: float | None, denoised: bool, transcript: str | None, word_error: float | None,
           pitch: dict | None) -> tuple[float, list[dict[str, str]]]:
    """Score 0..1 and the problems found, in plain words with what to do about them."""
    issues: list[dict[str, str]] = []
    score = 1.0
    if voiced_seconds < 0.5:
        issues.append(issue("silent", "bad", "Nothing was heard in this recording. Check the microphone and record again."))
        return 0.0, issues
    if seconds < MIN_SECONDS:
        issues.append(issue("too_short", "bad", f"Only {seconds:.1f} s once the silence is cut: record at least {MIN_SECONDS:.0f} s."))
        score -= 0.5
    if clipping >= CLIPPING_BAD:
        issues.append(issue("clipping", "bad", "The recording is distorted (too loud for the microphone). Move back a little or turn the input level down."))
        score -= 0.45
    elif clipping >= CLIPPING_WARN:
        issues.append(issue("clipping", "warn", "A few peaks were too loud and clipped. Move back a little from the microphone."))
        score -= 0.15
    if snr is not None and snr < VERY_NOISY_SNR:
        issues.append(issue("noisy", "bad", f"Very noisy (voice only {snr:.0f} dB above the background){', cleaned as well as possible' if denoised else ''}. Record somewhere quieter."))
        score -= 0.45
    elif snr is not None and snr < NOISY_SNR:
        issues.append(issue("noisy", "warn", f"Some background noise ({snr:.0f} dB below the voice){'; it was reduced' if denoised else ''}. A quieter room clones better."))
        score -= 0.2
    if peak_db < -30:
        issues.append(issue("quiet", "warn", "Very quiet recording: speak or sing closer to the microphone."))
        score -= 0.15
    if kind == "speech" and transcript is not None and not transcript.strip():
        issues.append(issue("no_speech", "bad", "No words were recognised. Is this speech? Use \"singing\" for sung recordings."))
        score -= 0.4
    if word_error is not None and word_error > 0.35:
        issues.append(issue("mismatch", "warn", "The words do not match the sentence shown. Read the sentence as written, or keep it anyway."))
        score -= 0.15
    if kind == "singing" and (pitch is None or pitch.get("voiced_seconds", 0) < 1.0):
        issues.append(issue("no_pitch", "bad", "No sung notes were found. Sing on a vowel (\"ah\") and hold the notes."))
        score -= 0.4
    if seconds > MAX_SECONDS - 0.5:
        issues.append(issue("too_long", "warn", f"Only the first {MAX_SECONDS:.0f} s are kept: several shorter recordings work better than one long one."))
    return round(max(0.0, min(1.0, score)), 2), issues
