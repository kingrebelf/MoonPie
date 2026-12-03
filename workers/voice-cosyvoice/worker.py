#!/usr/bin/env python3
"""Moon-Pie CosyVoice worker: Fun-CosyVoice 3.0 (0.5B) speech with an instruction for emotion and style, inline
vocal tags ([breath], [laughter], <strong>...</strong>) and zero-shot cloning from a voice sample.

It runs in its own environment (torch 2.3.1, Python 3.10: CosyVoice's pins conflict with the voice worker's torch
2.6) and reuses the voice worker's speech op: text parts and markup pieces, seeds, the effects chain (pitch, tone,
gain), silence trim, loudness and encoding. See README.md.
"""
from __future__ import annotations

import os
import sys
import threading
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "common"))
sys.path.insert(0, str(HERE.parent / "voice"))

from moonpie_worker import Check, JobError, SpecError, main  # noqa: E402
from moonpie_worker import sysutil  # noqa: E402
import worker as voice  # noqa: E402  (workers/voice/worker.py: helpers and the speech op)

#: The instruction CosyVoice 3 expects before its end-of-prompt token.
SYSTEM = "You are a helpful assistant."
END = "<|endofprompt|>"
#: Vocal tags the CosyVoice 3 tokenizer has as special tokens (passed through the server's markup).
TAGS = ("[breath]", "[quick_breath]", "[laughter]", "[cough]", "[sigh]", "[noise]", "[lipsmack]", "<laughter>",
        "</laughter>", "<strong>", "</strong>")
#: Languages CosyVoice 3 is trained on (it reads the language from the text itself).
LANGUAGES = {"zh": "Chinese", "en": "English", "ja": "Japanese", "ko": "Korean", "de": "German", "es": "Spanish",
             "fr": "French", "it": "Italian", "ru": "Russian"}


def instruct_prompt(instruct: str) -> str:
    """A free-text style instruction -> CosyVoice 3's instruct prompt ("You are a helpful assistant. <it><|endofprompt|>")."""
    text = " ".join(str(instruct or "").replace(END, " ").split())
    return f"{SYSTEM} {text}{END}" if text else f"{SYSTEM}{END}"


def model_dir() -> Path:
    return Path(os.environ.get("MOONPIE_COSYVOICE_MODEL") or "")


def source_dir() -> Path:
    return Path(os.environ.get("MOONPIE_COSYVOICE_SRC") or "")


class CosyVoiceWorker(voice.VoiceWorker):
    CLONE_ENGINES = ("cosyvoice",)
    #: CosyVoice cuts long text into ~80-token pieces itself; parts of a few sentences keep its prompts short.
    PART_CHARS = 400

    def __init__(self):
        super().__init__()
        self.state = {"cosyvoice": "off", "error": None}
        self.sr_model = 24000

    def configure(self, args) -> None:
        super().configure(args)
        for p in (source_dir(), source_dir() / "third_party" / "Matcha-TTS"):
            if str(p) and str(p) not in sys.path:
                sys.path.insert(0, str(p))

    def self_check(self) -> list[Check]:
        checks = [c for c in super().self_check() if c.name.startswith("ffmpeg")]
        for name, path in (("model", model_dir() / "cosyvoice3.yaml"), ("source", source_dir() / "cosyvoice" / "cli" / "cosyvoice.py"),
                           ("default-voice", self.default_voice())):
            checks.append(Check(name, path.is_file(), str(path)))
        return checks

    def default_voice(self) -> Path:
        return Path(os.environ.get("MOONPIE_COSYVOICE_DEFAULT_VOICE") or source_dir() / "asset" / "zero_shot_prompt.wav")

    # ------------------------------------------------------------------ loading
    def load(self, options, report):
        self.generation += 1
        self.M.clear()
        self.state.update(cosyvoice="loading", error=None)
        try:
            report("loading Fun-CosyVoice 3", 0.1)
            from cosyvoice.cli.cosyvoice import AutoModel
            model = AutoModel(model_dir=str(model_dir()), fp16=bool(options.get("fp16", False)))
            self.sr_model = int(model.sample_rate)
            self.M["cv"] = model
            report("warming up", 0.8)
            for _ in model.inference_cross_lingual(f"{SYSTEM}{END}Ready.", str(self.default_voice()), stream=False,
                                                   text_frontend=False):
                pass
            self.state["cosyvoice"] = "ready"
        except Exception as e:
            self.state.update(cosyvoice="failed", error=f"{type(e).__name__}: {e}"[:300])
            self.M.clear()
            raise
        return {"sample_rate": self.sr_model, "model": str(model_dir().name)}

    def unload(self) -> None:
        self.generation += 1
        with self.tts_lock:
            self.M.clear()
        self.state.update(cosyvoice="off", error=None)
        sysutil.release_cuda()

    def health(self):
        return dict(self.state)

    def check(self, op, spec):
        if op == "speech":
            if not spec["input"].strip():
                raise SpecError("input: must not be empty", field="input")
        return spec

    # ------------------------------------------------------------------ speaking
    def before_say(self, p, ctx) -> None:
        if self.state["cosyvoice"] != "ready":
            raise JobError("CosyVoice is not loaded", code="failed", retryable=True, http_status=503)

    def engine_audio(self, p, ctx):
        import numpy as np
        model = self.M["cv"]
        prompt = p["sample_path"] or str(self.default_voice())
        profile = self.profile_speaker(model, p) if not p.get("instruct") else None
        text = p["text"]
        speed = 1.0   # speed is applied by the effects chain (Rubber Band), the same for every engine
        pieces = model.frontend.text_normalize(text, split=True, text_frontend=True)
        out = []
        for piece in pieces:
            ctx.check_cancelled()
            if p.get("instruct"):
                gen = model.inference_instruct2(piece, instruct_prompt(p["instruct"]), prompt, stream=False, speed=speed,
                                                text_frontend=False)
            elif profile:
                gen = model.inference_zero_shot(piece, "", "", zero_shot_spk_id=profile, stream=False, speed=speed,
                                                text_frontend=False)
            else:
                gen = model.inference_cross_lingual(f"{SYSTEM}{END}{piece}", prompt, stream=False, speed=speed,
                                                    text_frontend=False)
            for chunk in gen:
                out.append(chunk["tts_speech"].squeeze(0).detach().cpu().float().numpy())
        audio = np.concatenate(out) if out else np.zeros(self.sr_model // 10, dtype=np.float32)
        if self.sr_model != voice.SR:
            import librosa
            audio = librosa.resample(audio, orig_sr=self.sr_model, target_sr=voice.SR)
        p["voice_used"] = voice.voice_label(p["sample_key"]) if p.get("sample_key") else "cosyvoice-default"
        return audio.astype(np.float32)

    def profile_speaker(self, model, p) -> str | None:
        """A voice profile's speaker id in CosyVoice's table (profile_prompt.py): the most typical clip of 3 to 15 s
        with a transcript is the prompt, the speaker embedding is the mean of all clips. None without such a clip."""
        refs = p.get("references") or []
        usable = [r for r in refs if r.get("text")]
        if not usable:
            return None
        import profile_prompt
        import soundfile as sf
        lengths = []
        for r in usable:
            try:
                lengths.append(sf.info(r["path"]).duration)
            except Exception:  # noqa: BLE001
                lengths.append(0.0)
        fitting = [i for i, d in enumerate(lengths) if 3.0 <= d <= profile_prompt.PROMPT_MAX_SECONDS]
        if not fitting:
            return None
        key = p.get("sample_key") or ""
        cached = self.M.get("profiles", {})
        if key in cached:
            return cached[key]
        candidates = [usable[i] for i in fitting]
        best = candidates[profile_prompt.central(model.frontend, [r["path"] for r in candidates])]
        spk = profile_prompt.register_profile(model, best["path"], best["text"], [r["path"] for r in refs])
        if len(cached) > 16:   # a handful of voices at a time; their prompts are small
            for old in list(cached)[:8]:
                model.frontend.spk2info.pop(cached.pop(old), None)
        cached[key] = spk
        self.M["profiles"] = cached
        return spk

    def tts_params(self, spec, ctx):
        p = super().tts_params(spec, ctx)
        p["instruct"] = spec.get("instruct", "")
        return p

    # ------------------------------------------------------------------ ops
    def op_voices(self, spec, ctx):
        return {"engine": "cosyvoice", "languages": LANGUAGES, "tags": list(TAGS), "default_voice": "cosyvoice-default"}


if __name__ == "__main__":
    main(CosyVoiceWorker)
