#!/usr/bin/env python3
"""Moon-Pie voice worker for Maxwell GPUs (Tesla M10, sm_50): workers/voice/worker.py, unchanged, with one guard.

Speech (Kokoro, Chatterbox) runs on the GPU as in workers/voice (torch 2.14.1+cu126 still has sm_50 kernels).
Listening (faster-whisper) cannot: CTranslate2's CUDA 12 wheels have no sm_50 kernels ("no kernel image is available"
/ "invalid device ordinal" on the first real transcription) and no float16 below compute capability 5.3, while
workers/voice asks for WhisperModel(device="cuda", compute_type="float16"). This entry runs the same VoiceWorker with
faster-whisper moved to the CPU (int8) when the GPU is older than Pascal, which also leaves about 3 GB more VRAM for
the speech engines.

    MOONPIE_VOICE_STT_DEVICE   auto (default: cpu below compute capability 6.0, else as asked), cpu or cuda
    MOONPIE_VOICE_STT_THREADS  CPU threads for faster-whisper (default 8)

Everything else (ops, job schema, Chatterbox) is workers/voice. The manifest is this folder's manifest.json (same id
"voice"); select it with pool.models.voice.manifest = "voice-m10/manifest.json".
"""
from __future__ import annotations

import importlib.util
import os
import sys
from pathlib import Path

VOICE_DIR = Path(__file__).resolve().parents[1] / "voice"
sys.path.insert(0, str(VOICE_DIR))   # cb_engine, cb_fast, multiref, sample_check live there

_spec = importlib.util.spec_from_file_location("moonpie_voice_worker", VOICE_DIR / "worker.py")
voice = importlib.util.module_from_spec(_spec)
sys.modules["moonpie_voice_worker"] = voice
_spec.loader.exec_module(voice)


def stt_device() -> str:
    wanted = os.environ.get("MOONPIE_VOICE_STT_DEVICE", "auto").strip().lower() or "auto"
    if wanted in ("cpu", "cuda"):
        return wanted
    try:
        import torch
        if torch.cuda.is_available() and torch.cuda.get_device_capability(0) < (6, 0):
            return "cpu"
    except Exception:  # noqa: BLE001 - no torch/CUDA answer: leave the request as it is
        pass
    return "cuda"


def patch_faster_whisper() -> None:
    import faster_whisper

    original = faster_whisper.WhisperModel
    if getattr(original, "_moonpie_m10", False):
        return
    device_for_cuda = stt_device()
    threads = int(os.environ.get("MOONPIE_VOICE_STT_THREADS", "8") or 8)

    class WhisperModel(original):
        _moonpie_m10 = True

        def __init__(self, *args, device="auto", compute_type="default", **kwargs):
            if device in ("cuda", "auto") and device_for_cuda == "cpu":
                device, compute_type = "cpu", "int8"
                kwargs.setdefault("cpu_threads", threads)
            super().__init__(*args, device=device, compute_type=compute_type, **kwargs)

    faster_whisper.WhisperModel = WhisperModel


class M10VoiceWorker(voice.VoiceWorker):
    """workers/voice's worker; reads ./manifest.json (Worker finds it beside this module's file)."""

    def load(self, options, report):
        patch_faster_whisper()
        return super().load(options, report)


if __name__ == "__main__":
    voice.main(M10VoiceWorker)
