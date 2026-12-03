"""Speaker similarity and word error rate for the voice-cloning benchmark (docs/benchmarks/voice-cloning.md).

Speaker similarity (SIM) is the cosine between WavLM-base-plus-SV x-vectors (microsoft/wavlm-base-plus-sv), a speaker
verification model that none of the cloning engines uses, so no engine is graded by its own encoder. A generated clip
is compared with the centroid of the speaker's held-out real recordings (never used as references). WER is
faster-whisper large-v3-turbo's transcript against the text, after lower-casing and removing punctuation.
"""
from __future__ import annotations

import os
import re
from functools import lru_cache

import numpy as np

WAVLM = os.environ.get("WAVLM_PATH") or "microsoft/wavlm-base-plus-sv"


@lru_cache(maxsize=1)
def _wavlm(device: str = "cuda"):
    from transformers import AutoFeatureExtractor, WavLMForXVector
    fe = AutoFeatureExtractor.from_pretrained(WAVLM)
    model = WavLMForXVector.from_pretrained(WAVLM).to(device).eval()
    return fe, model


def load16(path: str):
    import librosa
    wav, _ = librosa.load(path, sr=16000, mono=True)
    wav, _ = librosa.effects.trim(wav, top_db=35)
    return wav.astype(np.float32)


def embed(path_or_wav, device: str = "cuda") -> np.ndarray:
    import torch
    fe, model = _wavlm(device)
    wav = load16(path_or_wav) if isinstance(path_or_wav, str) else path_or_wav
    wav = wav[: 16000 * 30]
    inputs = fe(wav, sampling_rate=16000, return_tensors="pt").to(device)
    with torch.inference_mode():
        e = model(**inputs).embeddings[0].float().cpu().numpy()
    return e / (np.linalg.norm(e) + 1e-9)


def centroid(paths) -> np.ndarray:
    e = np.mean([embed(p) for p in paths], axis=0)
    return e / (np.linalg.norm(e) + 1e-9)


def cosine(a: np.ndarray, b: np.ndarray) -> float:
    return float(np.dot(a, b) / ((np.linalg.norm(a) * np.linalg.norm(b)) + 1e-9))


@lru_cache(maxsize=1)
def _whisper():
    from faster_whisper import WhisperModel
    return WhisperModel("large-v3-turbo", device="cuda", compute_type="float16")


def transcribe(path: str, language: str = "en") -> str:
    segments, _ = _whisper().transcribe(path, language=language, beam_size=1, condition_on_previous_text=False)
    return " ".join(s.text.strip() for s in segments)


def normalise(text: str) -> list[str]:
    text = text.lower().replace("’", "'")
    text = re.sub(r"[^a-z0-9' ]+", " ", text)
    return text.split()


def wer(reference: str, hypothesis: str) -> float:
    r, h = normalise(reference), normalise(hypothesis)
    if not r:
        return 0.0 if not h else 1.0
    d = list(range(len(h) + 1))
    for i in range(1, len(r) + 1):
        prev, d[0] = d[0], i
        for j in range(1, len(h) + 1):
            cur = min(d[j] + 1, d[j - 1] + 1, prev + (r[i - 1] != h[j - 1]))
            prev, d[j] = d[j], cur
    return d[len(h)] / len(r)
