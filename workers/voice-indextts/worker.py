#!/usr/bin/env python3
"""Moon-Pie IndexTTS-2 worker: zero-shot cloning with explicit emotion control (an 8-value emotion vector, an emotion
reference clip, or a text description turned into a vector by its Qwen-based emotion model).

LICENCE: IndexTTS-2 is under the bilibili Model Use License Agreement and needs the MaskGCT semantic codec, which is
CC-BY-NC-4.0 (non-commercial). This worker is opt-in and its manifest says `commercial_use: "no"`. See README.md.

It runs in its own environment (torch 2.8, transformers 4.52, Python 3.11) and reuses the voice worker's speech op.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "common"))
sys.path.insert(0, str(HERE.parent / "voice"))

from moonpie_worker import Check, JobError, SpecError, main  # noqa: E402
from moonpie_worker import sysutil  # noqa: E402
import worker as voice  # noqa: E402  (workers/voice/worker.py)

#: The order of IndexTTS-2's emotion vector (indextts/infer_v2.py).
EMOTIONS = ("happy", "angry", "sad", "afraid", "disgusted", "melancholic", "surprised", "calm")
#: IndexTTS-2's own bias and cap (infer_v2.normalize_emo_vec, as its web UI applies them): the sum is kept <= 0.8.
EMO_BIAS = (0.9375, 0.875, 1.0, 1.0, 0.9375, 0.9375, 0.6875, 0.5625)


def emotion_vector(emotion: dict | None) -> list[float] | None:
    """{label: 0..1} -> IndexTTS-2's 8-value vector, biased and capped like its web UI; None when every value is 0."""
    if not emotion:
        return None
    unknown = [k for k in emotion if k not in EMOTIONS]
    if unknown:
        raise SpecError(f"emotion: unknown label {unknown[0]!r}; use {', '.join(EMOTIONS)}", field="emotion")
    vec = [max(0.0, min(1.0, float(emotion.get(name, 0.0)))) for name in EMOTIONS]
    if not any(vec):
        return None
    vec = [v * b for v, b in zip(vec, EMO_BIAS)]
    total = sum(vec)
    if total > 0.8:
        vec = [v * 0.8 / total for v in vec]
    return [round(v, 4) for v in vec]


def models_root() -> Path:
    return Path(os.environ.get("MOONPIE_INDEXTTS_MODELS") or "")


class IndexTTSWorker(voice.VoiceWorker):
    CLONE_ENGINES = ("indextts",)
    #: IndexTTS-2 cuts text into segments of 120 tokens itself; parts of a few sentences keep a job cancellable.
    PART_CHARS = 400

    def __init__(self):
        super().__init__()
        self.state = {"indextts": "off", "error": None}
        self.sr_model = 22050

    def configure(self, args) -> None:
        super().configure(args)
        src = models_root() / "src"
        if str(src) not in sys.path:
            sys.path.insert(0, str(src))

    def aux_paths(self) -> dict:
        root = models_root()
        return {"w2v_bert": str(root / "w2v-bert-2.0"), "semantic_codec": str(root / "MaskGCT" / "semantic_codec" / "model.safetensors"),
                "campplus": str(root / "campplus" / "campplus_cn_common.bin"), "bigvgan": str(root / "bigvgan_v2_22khz_80band_256x")}

    def self_check(self) -> list[Check]:
        checks = [c for c in super().self_check() if c.name.startswith("ffmpeg")]
        root = models_root()
        for name, path in (("config", root / "IndexTTS-2" / "config.yaml"), ("gpt", root / "IndexTTS-2" / "gpt.pth"),
                           ("source", root / "src" / "indextts" / "infer_v2.py")):
            checks.append(Check(name, path.is_file(), str(path)))
        for name, path in self.aux_paths().items():
            checks.append(Check(name, Path(path).exists(), path))
        return checks

    # ------------------------------------------------------------------ loading
    def load(self, options, report):
        self.generation += 1
        self.M.clear()
        self.state.update(indextts="loading", error=None)
        try:
            report("loading IndexTTS-2", 0.1)
            from indextts.infer_v2 import IndexTTS2
            ckpt = models_root() / "IndexTTS-2"
            # fp16 halves the GPT's memory on a V100; the BigVGAN CUDA kernel is not compiled (plain PyTorch ops).
            model = IndexTTS2(cfg_path=str(ckpt / "config.yaml"), model_dir=str(ckpt), use_fp16=bool(options.get("fp16", True)),
                              device="cuda:0", use_cuda_kernel=False, use_deepspeed=False,
                              use_qwen_emo=bool(options.get("emotion_text", True)), aux_paths=self.aux_paths())
            self.M["tts"] = model
            self.state["indextts"] = "ready"
        except Exception as e:
            self.state.update(indextts="failed", error=f"{type(e).__name__}: {e}"[:300])
            self.M.clear()
            raise
        return {"sample_rate": self.sr_model, "emotion_text": self.M["tts"].qwen_emo is not None}

    def unload(self) -> None:
        self.generation += 1
        with self.tts_lock:
            self.M.clear()
        self.state.update(indextts="off", error=None)
        sysutil.release_cuda()

    def health(self):
        return dict(self.state)

    def check(self, op, spec):
        if op == "speech":
            if not spec["input"].strip():
                raise SpecError("input: must not be empty", field="input")
            if not spec.get("sample"):
                raise SpecError("sample: IndexTTS-2 speaks only with a cloned voice; send one", field="sample")
            emotion_vector(spec.get("emotion"))   # refuses unknown labels early
        return spec

    # ------------------------------------------------------------------ speaking
    def before_say(self, p, ctx) -> None:
        if self.state["indextts"] != "ready":
            raise JobError("IndexTTS-2 is not loaded", code="failed", retryable=True, http_status=503)

    def tts_params(self, spec, ctx):
        p = super().tts_params(spec, ctx)
        p["repetition_penalty"] = spec.get("repetition_penalty") or 10.0   # IndexTTS-2's own default
        for key in ("emotion", "emotion_text", "emotion_alpha", "emotion_random", "top_k", "num_beams"):
            p[key] = spec.get(key)
        p["emotion_sample_path"] = None
        if spec.get("emotion_sample"):
            p["emotion_sample_path"], _ = self.resolve_sample(spec["emotion_sample"], ctx)
        return p

    def engine_audio(self, p, ctx):
        import numpy as np
        model = self.M["tts"]
        if not p["sample_path"]:
            raise SpecError("sample: IndexTTS-2 speaks only with a cloned voice; send one", field="sample")
        vector = emotion_vector(p.get("emotion"))
        use_text = bool(p.get("emotion_text")) and vector is None
        if use_text and model.qwen_emo is None:
            raise JobError("Emotion from text is switched off on this worker (load option emotion_text)", code="failed",
                           http_status=503)
        alpha = float(p.get("emotion_alpha") if p.get("emotion_alpha") is not None else 1.0)
        kwargs = dict(emo_audio_prompt=p.get("emotion_sample_path"), emo_alpha=alpha, emo_vector=vector,
                      use_emo_text=use_text, emo_text=p.get("emotion_text") or None, use_random=bool(p.get("emotion_random")),
                      interval_silence=0, verbose=False, do_sample=True, temperature=float(p["temperature"]),
                      top_p=float(p.get("top_p") or 0.8), top_k=int(p.get("top_k") or 30), num_beams=int(p.get("num_beams") or 3),
                      repetition_penalty=float(p.get("repetition_penalty") or 10.0))
        ctx.check_cancelled()
        result = model.infer(p["sample_path"], p["text"], None, **kwargs)
        if result is None:
            raise JobError("IndexTTS-2 produced no audio for this text", code="failed")
        sr, data = result
        audio = np.asarray(data, dtype=np.float32).reshape(-1) / 32768.0
        if int(sr) != voice.SR:
            import librosa
            audio = librosa.resample(audio, orig_sr=int(sr), target_sr=voice.SR)
        p["voice_used"] = f"sample:{p['sample_key'][:12]}"
        p["emotion_used"] = vector if vector is not None else ("text" if use_text else "audio" if p.get("emotion_sample_path") else "voice")
        return audio.astype(np.float32)

    def op_voices(self, spec, ctx):
        return {"engine": "indextts", "emotions": list(EMOTIONS), "languages": {"zh": "Chinese", "en": "English"}}


if __name__ == "__main__":
    main(IndexTTSWorker)
