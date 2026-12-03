#!/usr/bin/env python3
"""Moon-Pie worker `music-ace`: ACE-Step 1.5 XL text-to-song (full songs with sung lyrics, stereo 48 kHz).

Pipeline per job (ACE-Step's own `acestep.inference.generate_music`):
  planning   the 5Hz LM ("acestep-5Hz-lm-*", PyTorch backend) writes the song plan: BPM, key, time signature,
             length, refined caption, vocal language, then the 5 Hz semantic audio codes (classifier-free guided,
             `negative_prompt` is its unconditional caption). With empty lyrics and instrumental false, the LM
             first writes lyrics (ACE "simple mode", `create_sample`).
  composing  the XL DiT turns codes + caption + lyrics into latents: quality "fast" = acestep-v15-xl-turbo
             (8 steps, no CFG, shift 3), "high" = acestep-v15-xl-sft (50 steps, CFG = style_strength).
  rendering  VAE decode, optional lyric timestamps (lyrics.lrc from DiT cross-attention), peak normalise,
             24-bit PCM WAV.

Op `edit` (song editing): ACE's repaint / cover tasks on a finished song, DiT only (no LM): repaint makes one
stretch again, cover keeps the structure under a new style or new lyrics, extend is a repaint past the end of the
song. Same stages and outputs as generate.

Licence: MIT (code and weights). Outputs may be used commercially.

    MOONPIE_WORKER_TOKEN=... python workers/music-ace/worker.py --port 9461 [--load]
    python workers/music-ace/worker.py --self-check
"""
from __future__ import annotations

import gc
import math
import os
import random
import re
import shutil
import sys
import tempfile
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

ENGINE = {"id": "ace", "label": "ACE-Step 1.5 XL", "license": "MIT", "max_seconds": 600, "sample_rate": 48000,
          "channels": 2}
LICENSE_NOTE = "MIT. Songs you make may be used commercially."

# quality -> DiT checkpoint folder and sampler settings (ACE-Step model zoo: turbo 8 steps no CFG shift 3,
# sft 50 steps with CFG).
QUALITIES: dict[str, dict[str, Any]] = {
    "fast": {"dit": "acestep-v15-xl-turbo", "steps": 8, "shift": 3.0, "cfg": False},
    "high": {"dit": "acestep-v15-xl-sft", "steps": 50, "shift": 1.0, "cfg": True},
}
# Development override (e.g. test with the 2B acestep-v15-turbo before the XL weights are installed).
for _q in QUALITIES:
    QUALITIES[_q]["dit"] = os.environ.get(f"MUSIC_ACE_DIT_{_q.upper()}", QUALITIES[_q]["dit"])
DEFAULT_LM = os.environ.get("MUSIC_ACE_LM", "acestep-5Hz-lm-1.7B")
MAX_REFERENCE_BYTES = 64 * 1024 * 1024
# Language of lyrics the LM writes when the job has none (unconstrained it picked German for an English prompt).
LYRICS_LANGUAGE = os.environ.get("MUSIC_ACE_LYRICS_LANGUAGE", "en")
# Longest song that gets lyrics.lrc (the alignment pass needs VRAM that grows with the length; see README).
LRC_MAX_SECONDS = float(os.environ.get("MUSIC_ACE_LRC_MAX_SECONDS", "180"))
PEAK_DBFS = -1.0
# Headroom a song needs above the loaded model (see preflight_need_gb).
PREFLIGHT_BASE_GB = 2.0
PREFLIGHT_PER_MINUTE_GB = 0.1


# ---------------------------------------------------------------------------------------------------------- mapping
# Pure functions: no torch, no ACE import (unit-tested with the fake engine).

def preflight_need_gb(seconds: float | None, batch: int = 1) -> float:
    """Free VRAM a song needs above the loaded model before generation starts.

    ACE's own pre-flight check assumes ~1 GB per batch per minute of audio (+0.5 GB): 5 GB for a 270 s song, 10.5 GB
    for 600 s. Measured on our V100s the job peak is 0.7-2.0 GB above the loaded model at any length (600 s high:
    +1.6 GB), so ACE's check refused long songs whenever the GPU was shared (2026-11-27: 270 s refused with 3.5 GB free).
    This keeps a check, sized to what the songs really use, with margin: 2.0 GB + 0.1 GB per minute per batch."""
    minutes = max(1.0, (seconds or 60.0) / 60.0)
    return PREFLIGHT_BASE_GB + PREFLIGHT_PER_MINUTE_GB * minutes * max(1, batch)


def _measured_preflight(handler, actual_batch_size, audio_duration, guidance_scale):
    """Stands in for AceStepHandler._vram_preflight_check (same signature and error payload)."""
    try:
        from acestep.gpu_config import get_effective_free_vram_gb
        free_gb = get_effective_free_vram_gb()
    except Exception:  # noqa: BLE001 - no reading: let the job run (an OOM is still reported as such)
        return None
    need_gb = preflight_need_gb(audio_duration, actual_batch_size)
    if free_gb >= need_gb:
        return None
    msg = (f"Insufficient free VRAM: need ~{need_gb:.1f} GB, only {free_gb:.1f} GB available "
           f"(another model shares this GPU). Try again in a few minutes.")
    return {"audios": [], "status_message": f"Error: {msg}", "extra_outputs": {}, "success": False, "error": msg}


def guidance_for(style_strength: float, quality: str) -> float:
    """DiT CFG scale. high (sft): 3 + 8*s (0 -> 3, 0.5 -> 7 = ACE default, 1 -> 11). fast (turbo): always 1.0,
    turbo is guidance-distilled and ACE forces 1.0 anyway."""
    if not QUALITIES[quality]["cfg"]:
        return 1.0
    return round(3.0 + 8.0 * float(style_strength), 3)


def lm_cfg_for(style_strength: float) -> float:
    """5Hz-LM CFG scale (both qualities): 1.5 + s (0 -> 1.5, 0.5 -> 2.0 = ACE default, 1 -> 2.5). Never 1.0, so the
    negative prompt (the LM's unconditional caption) always has an effect."""
    return round(1.5 + float(style_strength), 3)


def sampling_for(weirdness: float) -> tuple[float, float]:
    """LM (temperature, top_p): 0 -> (0.6, 0.8) safe, 0.5 -> (0.85, 0.9) = ACE defaults, 1 -> (1.1, 1.0)."""
    w = float(weirdness)
    return round(0.6 + 0.5 * w, 3), round(0.8 + 0.2 * w, 3)


_KEY = re.compile(r"^\s*([A-Ga-g])\s*([#b♯♭]?)\s*(major|minor|maj|min|m|M)?\s*$")


def normalize_key(text: str | None) -> str | None:
    """"F# minor", "f#m", "Bb maj", "A" -> ACE keyscale ("F# minor", "Bb major", "A major"). None if not a key."""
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
    """ACE knows 2/4, 3/4, 4/4 and 6/8 (passed as "2", "3", "4", "6"). Anything else -> None."""
    if text is None:
        return None
    return _TIME_SIGNATURES.get(text.strip().replace(" ", ""))


def time_signature_label(value: Any) -> str | None:
    if value in (None, "", "N/A"):
        return None
    text = str(value).strip()
    return _TIME_LABEL.get(text, text)


def build_caption(prompt: str, vocal: str, instrumental: bool) -> str:
    """Fold the vocal choice into ACE's caption (it has no separate vocal field)."""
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
    """The LM planner rewrites the caption (use_cot_caption) and tends to drop the singer words the caller picked
    ("tenor voice, raspy, belting vocals" came back as "a warm male vocal"). Add back the ones it left out, so the DiT
    still hears them. '' singer: the caption as it is."""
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
    """The lyric language the job names (translations), or None: the LM detects it (generate) / unknown (edit)."""
    language = spec.get("language")
    return language if isinstance(language, str) and language and not instrumental else None


def build_plan(spec: dict[str, Any], seed: int) -> dict[str, Any]:
    """Turn a validated job spec into the engine's arguments plus the list of fields that are not honoured."""
    quality = spec["quality"]
    q = QUALITIES[quality]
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
    if spec.get("stems"):
        ignored.append("stems")  # needs acestep-v15-xl-base ("extract" task); not installed, see README
    temperature, top_p = sampling_for(spec["weirdness"])
    return {
        "quality": quality,
        "dit": q["dit"],
        "steps": q["steps"],
        "shift": q["shift"],
        "guidance_scale": guidance_for(spec["style_strength"], quality),
        "lm_cfg_scale": lm_cfg_for(spec["style_strength"]),
        "temperature": temperature,
        "top_p": top_p,
        "caption": build_caption(spec["prompt"], spec["vocal"], instrumental),
        "singer": "" if instrumental else (spec.get("singer") or "").strip(),
        "lyrics": "[Instrumental]" if instrumental else lyrics,
        "write_lyrics": not instrumental and not lyrics,
        "instrumental": instrumental,
        "negative_prompt": spec["negative_prompt"].strip(),
        "seconds": float(spec["seconds"]) if spec.get("seconds") is not None else None,
        "bpm": spec.get("bpm"),
        "key": key,
        "time_signature": ts,
        "seed": int(seed),
        "ignored": ignored,
        "task": "text2music",
        "language": lyric_language(spec, instrumental),
    }


# ---- song editing (op "edit") ---------------------------------------------------------------------------------------
# ACE-Step 1.5 offers text2music, repaint, cover and cover-nofsq on the turbo and SFT DiTs (acestep/constants.py
# TASK_TYPES_TURBO; the Gradio UI shows the same set for SFT). extract / lego / complete are base-model only.
# "extend" is ACE's repaint with a region past the end of the source: its padding step (handler/padding_utils.py) adds
# silence for the part beyond the source and repaints it, so it runs on the installed models too.
EDIT_MODES = ("repaint", "cover", "extend")
EDIT_TASK = {"repaint": "repaint", "cover": "cover", "extend": "repaint"}
# ACE's task instructions (acestep/constants.py TASK_INSTRUCTIONS); generate_music does not fill them in itself.
EDIT_INSTRUCTIONS = {"repaint": "Repaint the mask area based on the given conditions:",
                     "cover": "Generate audio semantic tokens based on the given conditions:"}
EDIT_MIN_REGION = 1.0       # seconds: the shortest stretch worth repainting
EXTEND_DEFAULT_SECONDS = 30.0
MAX_SOURCE_BYTES = 256 * 1024 * 1024  # a 600 s 24-bit stereo 48 kHz master is 173 MB


def cover_strengths(strength: float) -> tuple[float, float]:
    """cover: one "strength" (0 = stay close to the source, 1 = move far) -> ACE (audio_cover_strength,
    cover_noise_strength). Codes strength = share of DiT steps that follow the source's semantic codes: 1.0 -> 0.4.
    Noise strength = how much of the source latent the sampler starts from (keeps the melody): 0.3 -> 0. At 0.5:
    (0.7, 0.15), inside ACE's recommended 0.1-0.25 melody range for the SFT model."""
    s = min(1.0, max(0.0, float(strength)))
    return round(1.0 - 0.6 * s, 3), round(0.3 * (1.0 - s), 3)


def edit_region(spec: dict[str, Any], source_seconds: float | None) -> tuple[float | None, float | None, float | None]:
    """(repaint start, repaint end, length of the result) in seconds for an edit spec. Raises SpecError for a stretch
    that is empty, too short, past the end of the song, or an extension that would make the song longer than 600 s."""
    mode = spec["mode"]
    if mode == "cover":
        return None, None, source_seconds
    if mode == "repaint":
        start = float(spec.get("start") or 0.0)
        end = spec.get("end")
        if end is None:
            if source_seconds is None:
                raise SpecError("end is required: the length of the source song could not be read", field="end")
            end = source_seconds
        end = float(end)
        if source_seconds is not None:
            if start >= source_seconds:
                raise SpecError(f"start is past the end of the song ({source_seconds:.1f} s)", field="start")
            end = min(end, source_seconds)  # a hair past the end (rounding in the UI) is the end
        if end - start < EDIT_MIN_REGION:
            raise SpecError(f"The stretch to repaint must be at least {EDIT_MIN_REGION:.0f} s long (end after start)",
                            field="end")
        return round(start, 3), round(end, 3), source_seconds
    if source_seconds is None:
        raise SpecError("The length of the source song could not be read, so it cannot be extended", field="source_audio")
    extra = float(spec.get("extend_seconds") or EXTEND_DEFAULT_SECONDS)
    total = source_seconds + extra
    if total > ENGINE["max_seconds"] + 0.5:
        raise SpecError(f"The extended song would be {total:.0f} s long; the most is {ENGINE['max_seconds']} s "
                        f"(add at most {max(0, ENGINE['max_seconds'] - source_seconds):.0f} s)", field="extend_seconds")
    if spec.get("extend_side", "end") == "start":
        return -round(extra, 3), 0.0, round(total, 3)
    return round(source_seconds, 3), round(total, 3), round(total, 3)


def build_edit_plan(spec: dict[str, Any], seed: int, source_seconds: float | None) -> dict[str, Any]:
    """An edit spec -> the engine's arguments (the same keys as build_plan, plus the task and its region / strengths)."""
    mode = spec["mode"]
    quality = spec["quality"]
    q = QUALITIES[quality]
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
    start, end, total = edit_region(spec, source_seconds)
    strength = float(spec["strength"])
    cover, noise = cover_strengths(strength) if mode == "cover" else (1.0, 0.0)
    return {
        "quality": quality, "dit": q["dit"], "steps": q["steps"], "shift": q["shift"],
        "guidance_scale": guidance_for(spec["style_strength"], quality), "lm_cfg_scale": lm_cfg_for(0.5),
        "temperature": 0.85, "top_p": 0.9,
        "caption": build_caption(spec["prompt"], spec["vocal"], instrumental), "singer": "",
        "lyrics": "[Instrumental]" if instrumental else lyrics, "write_lyrics": False, "instrumental": instrumental,
        "negative_prompt": "", "seconds": total, "bpm": spec.get("bpm"), "key": key, "time_signature": ts,
        "seed": int(seed), "ignored": ignored, "language": lyric_language(spec, instrumental),
        "task": EDIT_TASK[mode], "mode": mode, "source_seconds": source_seconds,
        "repaint_start": start, "repaint_end": end, "strength": strength,
        "audio_cover_strength": cover, "cover_noise_strength": noise,
        "extend_seconds": round(total - source_seconds, 3) if mode == "extend" and total and source_seconds else None,
        "extend_side": spec.get("extend_side", "end") if mode == "extend" else None,
    }


def edit_params(plan: dict[str, Any], source_path: str, lyrics: str) -> dict[str, Any]:
    """GenerationParams keyword arguments for an edit plan: ACE's DiT-only path (no LM, no CoT), conditioned on the
    source audio. Duration -1: ACE takes the length from the source (plus the padding of an extension)."""
    kwargs = dict(
        task_type=plan["task"], instruction=EDIT_INSTRUCTIONS[plan["task"]], src_audio=source_path,
        caption=plan["caption"], lyrics=lyrics or "[Instrumental]", instrumental=plan["instrumental"] or not lyrics,
        bpm=plan["bpm"], keyscale=plan["key"] or "", timesignature=plan["time_signature"] or "", duration=-1.0,
        inference_steps=plan["steps"], guidance_scale=plan["guidance_scale"], shift=plan["shift"], seed=plan["seed"],
        reference_audio=None, enable_normalization=False, thinking=False, use_cot_metas=False, use_cot_caption=False,
        use_cot_language=False, vocal_language=plan.get("language") or "unknown",
        audio_cover_strength=plan["audio_cover_strength"],
        cover_noise_strength=plan["cover_noise_strength"])
    if plan["task"] == "repaint":
        kwargs.update(repainting_start=plan["repaint_start"], repainting_end=plan["repaint_end"],
                      repaint_mode="balanced", repaint_strength=plan["strength"])
    return kwargs


def peak_normalize(samples, dbfs: float = PEAK_DBFS):
    import numpy as np
    peak = float(np.abs(samples).max()) if samples.size else 0.0
    if peak > 1e-6:
        samples = samples * (10 ** (dbfs / 20) / peak)
    return samples


def audio_stats(samples) -> dict[str, float]:
    import numpy as np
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


def write_text(path: Path, text: str) -> None:
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.part")
    try:
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


FP32_SUBMODULES = ("encoder", "tokenizer", "detokenizer")


def keep_submodules_fp32(model, names=FP32_SUBMODULES) -> list[str]:
    """V100 has no bf16, so the DiT runs in fp16; but ACE's condition encoder (lyric encoder residual stream reaches
    ~40k) and the 5 Hz (de)tokenizer overflow fp16 and turn every latent into NaN. Keep those small parts (0.8 B of
    4.9 B parameters) in fp32 and cast at their boundaries; the 4.2 B decoder stays fp16."""
    import torch
    outer = next(model.parameters()).dtype
    done = []

    def cast(value, dtype):
        if isinstance(value, torch.Tensor) and value.is_floating_point() and value.dtype != dtype:
            return value.to(dtype)
        if isinstance(value, (list, tuple)) and not hasattr(value, "_fields"):
            return type(value)(cast(v, dtype) for v in value)
        if isinstance(value, dict):
            return {k: cast(v, dtype) for k, v in value.items()}
        return value

    def pre(_m, args, kwargs):
        return cast(args, torch.float32), cast(kwargs, torch.float32)

    def post(_m, _args, _kwargs, output):
        if isinstance(output, torch.Tensor):
            return cast(output, outer)
        if hasattr(output, "to_tuple") and hasattr(output, "keys"):  # transformers ModelOutput
            for key in list(output.keys()):
                output[key] = cast(output[key], outer)
            return output
        return cast(output, outer)

    for name in names:
        sub = getattr(model, name, None)
        if sub is None or getattr(sub, "_moonpie_fp32", False):
            continue
        sub.float()
        sub.register_forward_pre_hook(pre, with_kwargs=True)
        sub.register_forward_hook(post, with_kwargs=True)
        sub._moonpie_fp32 = True
        done.append(name)
    return done


def fp32_residual_decoder(model) -> bool:
    """The XL DiT decoder's residual stream grows past fp16's 65504 (seen: 47k entering layer 10, then inf -> NaN).
    Keep the weights fp16 but carry the residual stream in fp32: every DiT layer gets its hidden_states as fp32 (the
    layers use `.type_as(hidden_states)` for norms and gated residual adds) and the decoder runs under fp16 autocast,
    so the matmuls still use the V100 tensor cores. The decoder's output is cast back to the model dtype."""
    import torch
    decoder = getattr(model, "decoder", None)
    if decoder is None or getattr(decoder, "_moonpie_fp32_residual", False):
        return False
    outer = next(decoder.parameters()).dtype

    def layer_pre(_m, args, kwargs):
        # AceStepDiTLayer(hidden_states, position_embeddings, temb, ...): the residual stream and the AdaLN
        # modulation (temb -> shift/scale/gate) go fp32, so `branch * gate` cannot overflow either.
        args = list(args)
        for index, name in ((0, "hidden_states"), (2, "temb")):
            if len(args) > index and isinstance(args[index], torch.Tensor) and args[index].is_floating_point():
                args[index] = args[index].float()
            elif isinstance(kwargs.get(name), torch.Tensor):
                kwargs = dict(kwargs, **{name: kwargs[name].float()})
        return tuple(args), kwargs

    for layer in decoder.layers:
        layer.register_forward_pre_hook(layer_pre, with_kwargs=True)
    inner = decoder.forward

    def forward(*args, **kwargs):
        with torch.autocast("cuda", dtype=torch.float16):
            out = inner(*args, **kwargs)
        if isinstance(out, torch.Tensor):
            return out.to(outer)
        if isinstance(out, tuple) and out and isinstance(out[0], torch.Tensor):
            return (out[0].to(outer),) + tuple(out[1:])
        if hasattr(out, "keys") and isinstance(out[0], torch.Tensor):
            first = list(out.keys())[0]
            out[first] = out[first].to(outer)
        return out

    decoder.forward = forward
    decoder.requires_grad_(False)
    decoder._moonpie_fp32_residual = True
    return True


class HostWeights:
    """A pinned host copy of one model's parameters and buffers, so moving the model between host and GPU is one fast
    DMA copy in and a pointer swap out (weights never change at inference, so the host copy stays valid).

    Host-safety rule 1 (sysutil): one exact-size private anonymous MADV_DONTFORK mapping, registered with
    cudaHostRegister; no tensor.pin_memory()."""

    ALIGN = 256

    def __init__(self, model):
        import torch
        self.slots: list[tuple[Any, str, bool, Any]] = []  # (module, name, is_param, host tensor)
        seen: dict[int, Any] = {}
        items = []
        for module in model.modules():
            for name, value in list(module._parameters.items()):
                if value is not None:
                    items.append((module, name, True, value))
            for name, value in list(module._buffers.items()):
                if value is not None:
                    items.append((module, name, False, value))
        total = 0
        layout = {}
        for _m, _n, _p, value in items:
            if id(value) in layout:
                continue
            layout[id(value)] = total
            total += (value.numel() * value.element_size() + self.ALIGN - 1) // self.ALIGN * self.ALIGN
        self.nbytes = max(total, self.ALIGN)
        self.mm = sysutil.anonymous_dontfork_map(self.nbytes)
        self.base = torch.frombuffer(self.mm, dtype=torch.uint8)
        self.ptr = self.base.data_ptr()
        sysutil.cuda_host_register(torch, self.ptr, self.nbytes)
        self.registered = True
        for module, name, is_param, value in items:
            host = seen.get(id(value))
            if host is None:
                off = layout[id(value)]
                size = value.numel() * value.element_size()
                host = self.base[off:off + size].view(value.dtype).view(value.shape)
                host.copy_(value.detach())
                seen[id(value)] = host
            self.slots.append((module, name, is_param, host))
        self.on_gpu = next(model.parameters()).is_cuda

    def to_gpu(self) -> None:
        import torch
        made: dict[int, Any] = {}
        for module, name, is_param, host in self.slots:
            dev = made.get(id(host))
            if dev is None:
                dev = made[id(host)] = host.to("cuda", non_blocking=True)
            if is_param:
                module._parameters[name].data = dev
            else:
                module._buffers[name] = dev
        torch.cuda.synchronize()
        self.on_gpu = True

    def to_host(self) -> None:
        for module, name, is_param, host in self.slots:
            if is_param:
                module._parameters[name].data = host
            else:
                module._buffers[name] = host
        self.on_gpu = False

    def release(self) -> None:
        import torch
        self.slots = []
        if self.registered:
            try:
                torch.cuda.cudart().cudaHostUnregister(self.ptr)
            except Exception:  # noqa: BLE001
                pass
            self.registered = False
        self.base = None
        gc.collect()
        try:
            self.mm.close()
        except (BufferError, ValueError):
            pass  # a stray view still exists; the mapping goes with the process


class Hooks:
    """What the engine reports back to the job: stage changes, progress inside a stage, cancellation."""

    def __init__(self, stage: Callable[[str, float], None], progress: Callable[[float, str | None], None],
                 cancelled: Callable[[], bool]):
        self.stage = stage
        self.progress = progress
        self.cancelled = cancelled


class _StopRequested(RuntimeError):
    """Raised from a forward hook inside ACE; ACE turns it into a failed result, the worker into `cancelled`."""


# ---------------------------------------------------------------------------------------------------------- engine
class AceEngine:
    """ACE-Step 1.5: one AceStepHandler (VAE + Qwen3 text encoder + the active XL DiT), the other XL DiT kept in host
    RAM (or on the GPU with resident="both"), and one LLMHandler (5Hz LM, PyTorch backend)."""

    def __init__(self, checkpoint_dir: Path):
        self.checkpoint_dir = Path(checkpoint_dir)
        self.dit_handler: Any = None
        self.llm_handler: Any = None
        self.dits: dict[str, dict[str, Any]] = {}   # quality -> {"model", "config", "silence_latent"}
        self.active: str | None = None
        self.resident = "one"
        self.lm_name = DEFAULT_LM
        self.lm_dtype = "float32"
        self.attention = "sdpa"
        self.fp32_parts = True
        self.parked = False
        self.swaps = 0
        self.swap_seconds = 0.0
        self._hook_target: Hooks | None = None
        self._phase = {"lm_calls": 0, "lm_expected": 1, "lm_from": 0.02, "lm_to": 0.45, "dit_calls": 0,
                       "dit_expected": 1, "stage": None}

    # ---- load
    def load(self, options: dict[str, Any], report) -> dict[str, Any]:
        import torch
        os.environ.setdefault("ACESTEP_CHECKPOINTS_DIR", str(self.checkpoint_dir))
        from acestep.handler import AceStepHandler
        from acestep.llm_inference import LLMHandler

        self.resident = options.get("resident", "one")
        self.lm_name = options.get("lm", DEFAULT_LM)
        self.lm_dtype = options.get("lm_dtype", "float32")  # fp16 Qwen3 overflows to NaN on V100
        self.attention = options.get("attention", "sdpa")
        self.fp32_parts = bool(options.get("fp32_parts", True))
        qualities = options.get("preload", ["high", "fast"])
        first = options.get("default_quality", "high")
        order = [first] + [q for q in qualities if q != first]
        missing = [str(self.checkpoint_dir / QUALITIES[q]["dit"]) for q in order
                   if not (self.checkpoint_dir / QUALITIES[q]["dit"] / "config.json").is_file()]
        missing += [str(self.checkpoint_dir / n) for n in (self.lm_name, "vae", "Qwen3-Embedding-0.6B")
                    if not (self.checkpoint_dir / n).is_dir()]
        if missing:
            raise JobError("ACE-Step weights are still being installed (missing: " + ", ".join(missing) + ")",
                           code="failed", retryable=True)

        handler = AceStepHandler()
        # ACE keeps a timing cache for its progress estimate under the source tree; keep it out of there.
        handler._progress_estimates_path = str(progress_cache_path())
        report(f"loading {QUALITIES[first]['dit']}, VAE and text encoder", 0.05)
        status, ok = handler.initialize_service(project_root="", config_path=QUALITIES[first]["dit"], device="cuda",
                                                use_flash_attention=False, compile_model=False,
                                                offload_to_cpu=False, offload_dit_to_cpu=False, quantization=None,
                                                use_mlx_dit=False)
        if not ok:
            raise JobError(_first_line(status, "DiT load failed"), code="failed")
        # ACE's pre-flight check overestimates long songs ~5x on these GPUs: use the measured one (preflight_need_gb).
        handler._vram_preflight_check = types.MethodType(_measured_preflight, handler)
        self.dit_handler = handler
        self._set_attention(handler.model)
        self.dits = {first: self._stash()}
        self.dits[first]["host"] = HostWeights(handler.model)
        self.active = first
        for i, quality in enumerate(order[1:]):
            shared = next((q for q in self.dits if QUALITIES[q]["dit"] == QUALITIES[quality]["dit"]), None)
            if shared is not None:
                self.dits[quality] = self.dits[shared]
                continue
            report(f"loading {QUALITIES[quality]['dit']}", 0.3 + 0.2 * i)
            prev = self.dits[self.active]
            if self.resident != "both":
                prev["host"].to_host()  # never two XL DiTs on the GPU at once (load peak = job peak)
                torch.cuda.empty_cache()
            handler._load_main_model_from_checkpoint(
                model_checkpoint_path=str(self.checkpoint_dir / QUALITIES[quality]["dit"]), device="cuda",
                use_flash_attention=False, compile_model=False, quantization=None)
            self._set_attention(handler.model)
            self.dits[quality] = self._stash()
            self.dits[quality]["host"] = HostWeights(handler.model)
            if self.resident != "both":
                self.dits[quality]["host"].to_host()
                torch.cuda.empty_cache()
                prev["host"].to_gpu()
            self._restore(prev)
            torch.cuda.empty_cache()
        report(f"loading {self.lm_name}", 0.6)
        llm = LLMHandler()
        dtype = {"float32": torch.float32, "bfloat16": torch.bfloat16}.get(self.lm_dtype, torch.float16)
        status, ok = llm.initialize(checkpoint_dir=str(self.checkpoint_dir), lm_model_path=self.lm_name, backend="pt",
                                    device="cuda", offload_to_cpu=False, dtype=dtype)
        if not ok:
            raise JobError(_first_line(status, "LM load failed"), code="failed")
        self.llm_handler = llm
        self._install_hooks()
        self.parked = False
        report("ready", 1.0)
        return self.describe()

    def _set_attention(self, model) -> None:
        if self.fp32_parts and next(model.parameters()).dtype != __import__("torch").float32:
            keep_submodules_fp32(model)
            fp32_residual_decoder(model)
        if self.attention in ("eager", "sdpa"):
            model.config._attn_implementation = self.attention

    def _stash(self) -> dict[str, Any]:
        h = self.dit_handler
        return {"model": h.model, "config": h.config, "silence_latent": h.silence_latent}

    def _restore(self, entry: dict[str, Any]) -> None:
        h = self.dit_handler
        h.model, h.config, h.silence_latent = entry["model"], entry["config"], entry["silence_latent"]
        h._sync_alignment_config()

    def use(self, quality: str) -> float:
        """Make `quality`'s DiT the active one. Returns the seconds spent moving weights."""
        import torch
        if quality == self.active:
            return 0.0
        if self.active is not None and self.dits[quality] is self.dits[self.active]:
            self.active = quality
            return 0.0
        t0 = time.monotonic()
        if self.resident != "both" and self.active is not None:
            self.dits[self.active]["host"].to_host()
            torch.cuda.empty_cache()
        new = self.dits[quality]
        if not new["host"].on_gpu:
            new["host"].to_gpu()
        self._restore(new)
        self.active = quality
        self.swaps += 1
        spent = time.monotonic() - t0
        self.swap_seconds += spent
        return spent

    def describe(self) -> dict[str, Any]:
        return {"lm": self.lm_name, "lm_dtype": self.lm_dtype, "dits": {q: QUALITIES[q]["dit"] for q in self.dits},
                "active": self.active, "resident": self.resident, "attention": self.attention,
                "dit_dtype": str(getattr(self.dit_handler, "dtype", "")).replace("torch.", "")}

    # ---- hooks: per-token / per-step cancel + progress
    def _keep_singer_words(self, singer: str) -> Callable[[], None]:
        """For one song: after the LM planner rewrites the caption, add back the singer words it dropped (keep_singer).
        Returns the undo."""
        llm = self.llm_handler
        if not singer or llm is None or not hasattr(llm, "generate_with_stop_condition"):
            return lambda: None
        original = llm.generate_with_stop_condition

        def wrapped(*args, **kwargs):
            out = original(*args, **kwargs)
            meta = out.get("metadata") if isinstance(out, dict) else None
            for m in meta if isinstance(meta, list) else [meta]:
                if isinstance(m, dict) and isinstance(m.get("caption"), str):
                    m["caption"] = keep_singer(m["caption"], singer)
            return out

        had_own = "generate_with_stop_condition" in llm.__dict__
        llm.generate_with_stop_condition = wrapped

        def undo() -> None:
            if llm.__dict__.get("generate_with_stop_condition") is not wrapped:
                return
            if had_own:
                llm.generate_with_stop_condition = original
            else:
                del llm.generate_with_stop_condition
        return undo

    def _install_hooks(self) -> None:
        engine = self

        def dit_hook(_module, _args, _kwargs=None):
            hooks, phase = engine._hook_target, engine._phase
            if hooks is None:
                return None
            if hooks.cancelled():
                raise _StopRequested("cancelled")
            phase["dit_calls"] += 1
            if phase["stage"] == "planning":
                phase["stage"] = "composing"
                hooks.stage("composing", 0.45)
            if phase["stage"] == "composing":
                frac = min(1.0, phase["dit_calls"] / max(1, phase["dit_expected"]))
                hooks.progress(0.45 + 0.4 * frac, f"step {min(phase['dit_calls'], phase['dit_expected'])} of {phase['dit_expected']}")
            return None

        def lm_hook(_module, _args, _kwargs=None):
            hooks, phase = engine._hook_target, engine._phase
            if hooks is None:
                return None
            if hooks.cancelled():
                raise _StopRequested("cancelled")
            phase["lm_calls"] += 1
            if phase["stage"] == "planning" and phase["lm_calls"] % 25 == 0:
                frac = min(0.98, phase["lm_calls"] / max(1, phase["lm_expected"]))
                hooks.progress(phase["lm_from"] + (phase["lm_to"] - phase["lm_from"]) * frac, None)
            return None

        for entry in {id(e): e for e in self.dits.values()}.values():
            entry["model"].decoder.register_forward_pre_hook(dit_hook, with_kwargs=True)
        self.llm_handler.llm.register_forward_pre_hook(lm_hook, with_kwargs=True)

    # ---- park / unload
    def park(self) -> None:
        import torch
        for entry in {id(e): e for e in self.dits.values()}.values():
            entry["host"].to_host()
        h = self.dit_handler
        h.vae.to("cpu")
        h.text_encoder.to("cpu")
        self.llm_handler.llm.to("cpu")
        torch.cuda.empty_cache()
        self.parked = True

    def unpark(self) -> None:
        h = self.dit_handler
        targets = list(self.dits) if self.resident == "both" else [self.active]
        for q in targets:
            if not self.dits[q]["host"].on_gpu:
                self.dits[q]["host"].to_gpu()
        self._restore(self.dits[self.active])
        h.vae.to("cuda")
        h.text_encoder.to("cuda")
        self.llm_handler.llm.to("cuda")
        self.parked = False

    def close(self) -> None:
        hosts = [e["host"] for e in {id(e): e for e in self.dits.values()}.values() if e.get("host") is not None]
        for host in hosts:
            host.to_host()  # frees the GPU copies at once
        self.dits = {}
        self.dit_handler = None
        self.llm_handler = None
        self._hook_target = None
        gc.collect()
        for host in hosts:
            host.release()

    # ---- generate
    def generate(self, plan: dict[str, Any], hooks: Hooks, reference_path: str | None,
                 source_path: str | None = None) -> dict[str, Any]:
        """One song. plan["task"] text2music: the LM plans, the DiT renders. repaint / cover (op edit): ACE skips the
        LM and the DiT works on `source_path` directly (DIRECT_CONDITIONING_TASKS in acestep/inference.py)."""
        import numpy as np
        import torch
        from acestep.inference import GenerationConfig, GenerationParams, create_sample, generate_music

        editing = plan.get("task", "text2music") != "text2music"
        if editing and not source_path:
            raise JobError("An edit needs the source song", code="invalid_spec")
        timings: dict[str, float] = {}
        timings["swap"] = round(self.use(plan["quality"]), 3)
        torch.cuda.reset_peak_memory_stats()
        lyrics, lyrics_generated = plan["lyrics"], False
        seed = plan["seed"]
        phase = self._phase
        phase.update(lm_calls=0, dit_calls=0, dit_expected=plan["steps"], stage="planning")
        # LM forward calls (cond + uncond are one batched call): ~120 for the CoT metadata + 5 codes per second.
        expected_seconds = plan["seconds"] or 150.0
        phase["lm_expected"] = int(120 + 5 * expected_seconds)
        phase.update(lm_from=0.02, lm_to=0.45)
        self._hook_target = hooks
        try:
            hooks.stage("planning", 0.02)
            if plan["write_lyrics"]:
                t0 = time.monotonic()
                # Writing lyrics (~300-600 LM tokens) takes the first part of "planning".
                phase.update(lm_from=0.02, lm_to=0.2, lm_expected=500)
                torch.manual_seed(seed)
                random.seed(seed)
                sample = create_sample(self.llm_handler, query=plan["caption"] or "a catchy song", instrumental=False,
                                       vocal_language=LYRICS_LANGUAGE,
                                       temperature=plan["temperature"], top_p=plan["top_p"] if plan["top_p"] < 1 else None)
                self._raise_if_stopped(hooks)
                if sample.success and sample.lyrics.strip():
                    lyrics, lyrics_generated = sample.lyrics.strip(), True
                timings["lyrics"] = round(time.monotonic() - t0, 3)
                phase.update(lm_calls=0, lm_from=0.2, lm_to=0.45, lm_expected=int(120 + 5 * expected_seconds))
                hooks.progress(0.2, "lyrics written")
            if editing:
                params = GenerationParams(**edit_params(plan, source_path, lyrics))
            else:
                params = GenerationParams(
                    task_type="text2music", caption=plan["caption"], lyrics=lyrics or "[Instrumental]",
                    instrumental=plan["instrumental"] or not lyrics, bpm=plan["bpm"], keyscale=plan["key"] or "",
                    timesignature=plan["time_signature"] or "", duration=plan["seconds"] or -1.0,
                    inference_steps=plan["steps"], guidance_scale=plan["guidance_scale"], shift=plan["shift"],
                    seed=seed, reference_audio=reference_path, enable_normalization=False,
                    thinking=True, lm_temperature=plan["temperature"], lm_cfg_scale=plan["lm_cfg_scale"],
                    lm_top_p=plan["top_p"], lm_negative_prompt=plan["negative_prompt"] or "NO USER INPUT",
                    use_cot_metas=True, use_cot_caption=True, use_cot_language=not plan.get("language"),
                    vocal_language=plan.get("language") or "unknown")
            config = GenerationConfig(batch_size=1, use_random_seed=False, seeds=[seed], audio_format="wav")
            t0 = time.monotonic()
            restore = self._keep_singer_words(plan.get("singer", ""))
            try:
                result = generate_music(self.dit_handler, self.llm_handler, params, config, save_dir=None)
            finally:
                restore()
            timings["generate"] = round(time.monotonic() - t0, 3)
            self._raise_if_stopped(hooks)
            if not result.success or not result.audios:
                text = result.error or result.status_message or "generation failed"
                if "CUDA error" in text or "device-side assert" in text:
                    # The CUDA context is poisoned; only a fresh process can run the next job.
                    raise JobError("GPU error during generation; restarting the worker", code="worker_fatal",
                                   retryable=True, fatal=True)
                if "out of memory" in text.lower():
                    torch.cuda.empty_cache()
                    raise OutOfMemory(text[:400])
                raise JobError(_first_line(text, "generation failed")[:400], code="failed")
            phase["stage"] = "rendering"
            hooks.stage("rendering", 0.86)
            audio = result.audios[0]
            tensor = audio["tensor"]
            rate = int(audio.get("sample_rate", ENGINE["sample_rate"]))
            data = tensor.float().cpu().numpy()
            data = data.T if data.ndim == 2 and data.shape[0] <= 8 else data  # -> (frames, channels)
            extra = result.extra_outputs or {}
            lm_meta = extra.get("lm_metadata") or {}
            used = {
                "bpm": params.bpm or params.cot_bpm or _int_or_none(lm_meta.get("bpm")),
                "key": params.keyscale or params.cot_keyscale or lm_meta.get("keyscale") or None,
                "time_signature": params.timesignature or params.cot_timesignature or lm_meta.get("timesignature") or None,
                "duration": plan["seconds"] or params.cot_duration or _float_or_none(lm_meta.get("duration")),
                "caption": lm_meta.get("caption") or plan["caption"],
                "language": _lang(plan.get("language") or lm_meta.get("vocal_language") or lm_meta.get("language") or params.cot_vocal_language),
            }
            lrc, lrc_note = None, None
            peak_song = int(torch.cuda.max_memory_allocated() >> 20)
            seconds_out = data.shape[0] / rate
            if not params.instrumental and lyrics and extra.get("pred_latents") is not None:
                if seconds_out > LRC_MAX_SECONDS:
                    # The alignment pass keeps the decoder's attention maps; their size grows with the song length
                    # (measured: +10 GB at 240 s, out of memory at 600 s), so long songs get no LRC.
                    lrc_note = f"no lyric timestamps for songs longer than {LRC_MAX_SECONDS:.0f} s"
                else:
                    t1 = time.monotonic()
                    lrc = self._lrc(extra, seconds_out, used["language"], plan["steps"])
                    timings["lrc"] = round(time.monotonic() - t1, 3)
                    if lrc is None:
                        lrc_note = "lyric alignment failed"
                    torch.cuda.empty_cache()
            costs = extra.get("time_costs") or {}
            for key in ("lm_phase1_time", "lm_phase2_time", "lm_total_time", "dit_diffusion_time_cost",
                        "dit_vae_decode_time_cost", "dit_total_time_cost"):
                if key in costs:
                    timings[key] = round(float(costs[key]), 3)
            return {"audio": np.ascontiguousarray(data, dtype=np.float32), "sample_rate": rate, "lyrics": lyrics,
                    "lyrics_generated": lyrics_generated, "instrumental": bool(params.instrumental), "lrc": lrc,
                    "used": used, "timings": timings,
                    "lrc_note": lrc_note, "peak_vram_mb": int(torch.cuda.max_memory_allocated() >> 20),
                    "peak_vram_mb_song": peak_song}
        finally:
            self._hook_target = None
            phase["stage"] = None

    def _lrc(self, extra, seconds: float, language: str | None, steps: int) -> str | None:
        try:
            out = self.dit_handler.get_lyric_timestamp(
                pred_latent=extra["pred_latents"][0:1], encoder_hidden_states=extra["encoder_hidden_states"][0:1],
                encoder_attention_mask=extra["encoder_attention_mask"][0:1],
                context_latents=extra["context_latents"][0:1], lyric_token_ids=extra["lyric_token_idss"][0:1],
                total_duration_seconds=float(seconds), vocal_language=language or "en", inference_steps=int(steps),
                seed=42)
        except _StopRequested:
            raise
        except Exception:  # noqa: BLE001 - lyric timestamps are a bonus, never fail the song for them
            return None
        text = (out or {}).get("lrc_text") if (out or {}).get("success") else None
        return text.strip() + "\n" if text and text.strip() else None

    @staticmethod
    def _raise_if_stopped(hooks: Hooks) -> None:
        if hooks.cancelled():
            raise Cancelled()


def _first_line(text: str, fallback: str) -> str:
    for line in (text or "").splitlines():
        line = line.strip().lstrip("❌ ").strip()
        if line:
            return line
    return fallback


def _lang(value: Any) -> str | None:
    text = str(value or "").strip()
    return None if text in ("", "unknown", "N/A", "None") else text


def _int_or_none(value: Any) -> int | None:
    try:
        return int(float(value)) if value not in (None, "", "N/A") else None
    except (TypeError, ValueError):
        return None


def _float_or_none(value: Any) -> float | None:
    try:
        return float(value) if value not in (None, "", "N/A") else None
    except (TypeError, ValueError):
        return None


def checkpoint_dir() -> Path:
    if os.environ.get("ACESTEP_CHECKPOINTS_DIR"):
        return Path(os.environ["ACESTEP_CHECKPOINTS_DIR"])
    if os.environ.get("MOONPIE_MUSIC_MODELS"):
        return Path(os.environ["MOONPIE_MUSIC_MODELS"]) / "ace-step" / "checkpoints"
    from moonpie_worker.paths import resolve_roots
    return Path(resolve_roots()["MOONPIE_RUNTIME"]) / "models" / "music" / "ace-step" / "checkpoints"


def progress_cache_path() -> Path:
    """Where ACE keeps its timing cache: this worker's own state dir ($MOONPIE_HOME/state/music-ace, mode 0700), not a
    fixed name in the shared /tmp that another local user could pre-create or link. A private temp dir otherwise."""
    home = os.environ.get("MOONPIE_HOME") or str(Path.home() / "moonpie-data")
    state = Path(home) / "state" / "music-ace"
    try:
        state.mkdir(parents=True, exist_ok=True, mode=0o700)
        if state.is_symlink() or not os.access(state, os.W_OK):
            raise OSError("state dir not usable")
    except OSError:
        state = Path(tempfile.mkdtemp(prefix="moonpie-music-ace-state-"))
    return state / "progress.json"


# ---------------------------------------------------------------------------------------------------------- worker
class MusicAceWorker(Worker):
    supports_park = True
    engine_factory: Callable[[Path], Any] = AceEngine

    def __init__(self, manifest_path: Path | None = None):
        super().__init__(manifest_path)
        self.engine: Any = None
        self.lock = threading.Lock()
        self.load_info: dict[str, Any] = {}

    # ---- lifecycle
    def load(self, options, report):
        options = dict(options or {})
        bad = set(options) - {"lm", "lm_dtype", "preload", "default_quality", "resident", "attention", "fp32_parts"}
        if bad:
            raise JobError(f"Unknown load options: {', '.join(sorted(bad))}", code="invalid_spec")
        if self.engine is not None and self.engine.parked:
            report("moving the models back to the GPU", 0.3)
            with self.lock:
                self.engine.unpark()
            report("ready", 1.0)
            return self.engine.describe()
        if self.engine is not None:
            return self.engine.describe()
        engine = self.engine_factory(checkpoint_dir())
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
        engine = self.engine
        out = {"engine": ENGINE["id"], "label": ENGINE["label"], "license": ENGINE["license"],
               "commercial_use": True, "sample_rate": ENGINE["sample_rate"], "channels": ENGINE["channels"],
               "max_seconds": ENGINE["max_seconds"], "checkpoint_dir": str(checkpoint_dir())}
        if engine is not None:
            out.update(engine.describe())
            out.update({"parked": engine.parked, "swaps": engine.swaps, "swap_seconds": round(engine.swap_seconds, 2)})
        return out

    def run_self_check(self, need_cuda: bool = True):
        import contextlib
        with contextlib.redirect_stdout(sys.stderr):  # ACE / loguru may print on import
            return super().run_self_check(need_cuda)

    # ---- validation
    def check(self, op, spec):
        spec["prompt"] = spec["prompt"].strip()
        spec["lyrics"] = spec["lyrics"].replace("\r\n", "\n").strip()
        if spec.get("key") is not None:
            spec["key"] = spec["key"].strip() or None
        if spec.get("time_signature") is not None:
            spec["time_signature"] = spec["time_signature"].strip() or None
        if not spec["prompt"] and not spec["lyrics"] and not spec["instrumental"]:
            pass  # allowed: the LM invents a song (generate); an edit keeps the source's own style
        if op == "edit" and spec["mode"] == "repaint" and spec.get("end") is not None:
            if spec["end"] - (spec.get("start") or 0.0) < EDIT_MIN_REGION:
                raise SpecError(f"The stretch to repaint must be at least {EDIT_MIN_REGION:.0f} s long (end after start)",
                                field="end")
        return spec

    # ---- job
    def run(self, job, ctx):
        spec = job.spec
        engine = self.engine
        if engine is None or engine.parked:
            raise JobError("ACE-Step is not ready: not loaded", code="failed")
        seed = spec["seed"] if spec.get("seed") is not None else random.randrange(2**31)
        if job.op == "edit":
            return self._run_edit(job, ctx, engine, seed)
        plan = build_plan(spec, seed)
        tmpdir = None
        reference_path = None
        if spec.get("reference_audio") is not None:
            raw = ctx.read_blob(spec["reference_audio"], max_bytes=MAX_REFERENCE_BYTES, label="reference_audio")
            tmpdir = tempfile.mkdtemp(prefix="moonpie-music-ace-")
            reference_path = os.path.join(tmpdir, "reference" + _audio_suffix(raw))
            Path(reference_path).write_bytes(raw)
        try:
            out = self._generate(engine, ctx, plan, reference_path=reference_path)
        finally:
            if tmpdir:
                shutil.rmtree(tmpdir, ignore_errors=True)
        ctx.check_cancelled()
        return self._write(spec, plan, out, ctx)

    def _generate(self, engine, ctx, plan, reference_path=None, source_path=None) -> dict[str, Any]:
        """engine.generate under the worker lock, with ACE's exceptions mapped to job errors."""
        hooks = Hooks(stage=lambda name, p: ctx.stage(name, p),
                      progress=lambda p, msg: ctx.progress(p, msg),
                      cancelled=lambda: ctx.cancelled)
        with self.lock:
            ctx.check_cancelled()
            try:
                if source_path is None:
                    return engine.generate(plan, hooks, reference_path)
                return engine.generate(plan, hooks, reference_path, source_path=source_path)
            except (JobError, Cancelled):
                raise
            except Exception as exc:  # noqa: BLE001
                if ctx.cancelled:
                    raise Cancelled() from exc
                text = str(exc) or type(exc).__name__
                if "out of memory" in text.lower():
                    raise OutOfMemory(text[:400]) from exc
                raise JobError(text[:400], code="failed") from exc

    def _run_edit(self, job, ctx, engine, seed) -> dict[str, Any]:
        """Op edit: the source song is read in place (a {"path"} inside the allowed roots) or written to a temp file,
        its length decides the region, then ACE repaints / covers it."""
        spec = job.spec
        tmpdir = None
        try:
            source_path, tmpdir = _source_file(ctx, spec["source_audio"])
            source_seconds = audio_seconds(source_path)
            plan = build_edit_plan(spec, seed, source_seconds)
            out = self._generate(engine, ctx, plan, source_path=source_path)
        finally:
            if tmpdir:
                shutil.rmtree(tmpdir, ignore_errors=True)
        ctx.check_cancelled()
        meta = self._write(spec, plan, out, ctx)
        for name in ("lm", "lyrics_generated", "negative_prompt", "seconds_requested", "weirdness", "lm_cfg_scale",
                     "temperature", "top_p", "reference_audio"):
            meta.pop(name, None)
        meta.update({"mode": plan["mode"], "task_type": plan["task"], "source_seconds": plan["source_seconds"],
                     "start": plan["repaint_start"] if plan["mode"] == "repaint" else None,
                     "end": plan["repaint_end"] if plan["mode"] == "repaint" else None,
                     "extend_seconds": plan["extend_seconds"], "extend_side": plan["extend_side"],
                     "strength": plan["strength"], "audio_cover_strength": plan["audio_cover_strength"],
                     "cover_noise_strength": plan["cover_noise_strength"]})
        return meta

    def _write(self, spec, plan, out, ctx) -> dict[str, Any]:
        import numpy as np
        samples = np.asarray(out["audio"], dtype=np.float64)
        if samples.ndim == 1:
            samples = samples[:, None]
        if not samples.size or not np.isfinite(samples).all():
            raise JobError("The model produced invalid audio; try another seed", code="failed")
        if samples.shape[1] == 1:
            samples = np.repeat(samples, 2, axis=1)
        rate = int(out["sample_rate"])
        if spec["normalize"]:
            samples = peak_normalize(samples)
        with ctx.timer("write"):
            write_wav24(ctx.path("audio.wav"), samples, rate)
            ctx.add_output("audio.wav", "audio")
            if out.get("lrc"):
                write_text(ctx.path("lyrics.lrc"), out["lrc"])
                ctx.add_output("lyrics.lrc", "lyrics", mime="text/plain")
        for name, seconds in out.get("timings", {}).items():
            ctx.add_timing(name, seconds)
        used = out.get("used", {})
        duration = round(samples.shape[0] / rate, 2)
        stats = audio_stats(samples)
        return {
            "engine": ENGINE["id"], "model": QUALITIES[plan["quality"]]["dit"], "lm": getattr(self.engine, "lm_name", None),
            "quality": plan["quality"], "prompt": spec["prompt"], "caption": used.get("caption") or plan["caption"],
            "lyrics": out.get("lyrics", plan["lyrics"]), "lyrics_generated": bool(out.get("lyrics_generated")),
            "instrumental": bool(out.get("instrumental", plan["instrumental"])), "vocal": spec["vocal"],
            "negative_prompt": plan["negative_prompt"], "seed": plan["seed"],
            "seconds": used.get("duration") or spec.get("seconds"), "seconds_requested": spec.get("seconds"),
            "duration": duration, "bpm": used.get("bpm") or plan["bpm"],
            "key": used.get("key") or plan["key"],
            "time_signature": time_signature_label(used.get("time_signature") or plan["time_signature"]),
            "language": used.get("language"),
            "style_strength": spec["style_strength"], "weirdness": spec.get("weirdness"),
            "guidance_scale": plan["guidance_scale"], "lm_cfg_scale": plan["lm_cfg_scale"], "steps": plan["steps"],
            "shift": plan["shift"], "temperature": plan["temperature"], "top_p": plan["top_p"],
            "reference_audio": spec.get("reference_audio") is not None, "normalize": spec["normalize"],
            "sample_rate": rate, "channels": int(samples.shape[1]), "peak": stats["peak"], "rms_dbfs": stats["rms_dbfs"],
            "has_lrc": bool(out.get("lrc")), "lrc_note": out.get("lrc_note"), "license": ENGINE["license"], "commercial_use": True,
            "license_note": LICENSE_NOTE, "ignored": list(plan["ignored"]),
            "peak_vram_mb": out.get("peak_vram_mb"), "timings": out.get("timings", {}),
        }


def _source_file(ctx, ref: Any) -> tuple[str, str | None]:
    """The song an edit works on, as a file ACE can read: (path, temp dir to remove or None). A {"path"} reference is
    confined to the job's dirs and the read roots (ctx.resolve_input) and used in place; inline data goes to a temp
    file outside the output dir."""
    if isinstance(ref, dict) and "path" in ref:
        target = ctx.resolve_input(ref["path"], "source_audio")
        if target.stat().st_size > MAX_SOURCE_BYTES:
            raise SpecError(f"source_audio is larger than {MAX_SOURCE_BYTES // (1024 * 1024)} MB", http_status=413)
        return str(target), None
    raw = ctx.read_blob(ref, max_bytes=MAX_SOURCE_BYTES, label="source_audio")
    tmpdir = tempfile.mkdtemp(prefix="moonpie-music-ace-")
    path = os.path.join(tmpdir, "source" + _audio_suffix(raw))
    Path(path).write_bytes(raw)
    return path, tmpdir


def audio_seconds(path: str) -> float | None:
    """Length of an audio file in seconds, or None when soundfile cannot read its header (ACE still may)."""
    try:
        import soundfile as sf
        info = sf.info(path)
        return round(info.frames / float(info.samplerate), 3) if info.samplerate else None
    except Exception:  # noqa: BLE001 - unknown container: the region checks that need the length say so
        return None


def _audio_suffix(raw: bytes) -> str:
    head = raw[:12]
    if head[:4] == b"RIFF":
        return ".wav"
    if head[:4] == b"fLaC":
        return ".flac"
    if head[:4] == b"OggS":
        return ".ogg"
    if head[:3] == b"ID3" or head[:2] in (b"\xff\xfb", b"\xff\xf3", b"\xff\xf2"):
        return ".mp3"
    if head[4:8] == b"ftyp":
        return ".m4a"
    return ".wav"


if __name__ == "__main__":
    os.environ.setdefault("TORCHDYNAMO_DISABLE", "1")
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
    os.environ.setdefault("ACESTEP_GENERATION_TIMEOUT", "3600")
    os.environ.setdefault("ACESTEP_DISABLE_TQDM", "1")
    main(MusicAceWorker)
