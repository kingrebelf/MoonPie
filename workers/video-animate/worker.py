#!/usr/bin/env python3
"""Moon-Pie worker `video-animate`: Wan 2.2 Animate 14B (replacement / animation mode), a second engine for Recast.

    MOONPIE_WORKER_TOKEN=... CUDA_VISIBLE_DEVICES=2 python workers/video-animate/worker.py --port 9431 [--load]
    CUDA_VISIBLE_DEVICES=2 python workers/video-animate/worker.py --self-check

STATUS (2026-12-02): PREPARED, NEVER RUN ON A GPU. The code follows the recipe of the VACE worker next door (fp8
storage, fp16 compute, one big model on the card at a time through its `Resident`) and diffusers 0.42's
WanAnimatePipeline as read from its source; the first load, the fp8 cache build and a job must be tried on a free
GPU before `generators.recast.engine` is set to `animate` (docs/RECAST.md, "Wan 2.2 Animate").

One GPU only: diffusers ships no context-parallel plan for the Animate transformer, so there is no pair mode.
Unlike VACE there is no 4-step Lightning LoRA fused in: a pass is 20 steps by default.
"""
from __future__ import annotations

import os
import sys

_VISIBLE = [g.strip() for g in os.environ.get("CUDA_VISIBLE_DEVICES", "").split(",") if g.strip()]
if len(_VISIBLE) > 1:
    os.environ["CUDA_VISIBLE_DEVICES"] = _VISIBLE[0]
os.environ.setdefault("CUDA_DEVICE_ORDER", "PCI_BUS_ID")
os.environ.setdefault("TORCHDYNAMO_DISABLE", "1")
os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")

import gc  # noqa: E402
import logging  # noqa: E402
import math  # noqa: E402
import random  # noqa: E402
import time  # noqa: E402
from pathlib import Path  # noqa: E402
from typing import Any  # noqa: E402

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "common"))
sys.path.insert(0, str(HERE.parent / "video"))  # Resident, the fp8 recipe and the mask helpers are the VACE worker's
sys.path.insert(0, str(HERE))

from moonpie_worker import Cancelled, Check, JobError, Worker, main, sysutil  # noqa: E402
from moonpie_worker.errors import OutOfMemory  # noqa: E402
from moonpie_worker.paths import resolve_roots  # noqa: E402

import animate_inputs  # noqa: E402

log = logging.getLogger("moonpie.worker.video-animate")
_ROOTS = resolve_roots()
ROOT = _ROOTS["MOONPIE_RUNTIME"]
# Text encoder, tokenizer and VAE are byte-identical to the VACE runtime set (same sha256): they are read from there.
SHARED_DIR = Path(os.environ.get("VIDEO_MODEL_DIR", f"{ROOT}/models/wan22-vace-fun-a14b-runtime"))
# The Animate repo (transformer in fp32, 15 shards, 72 GB; image encoder; configs). Only the configs and the image
# encoder are read at every load; the transformer shards only to build the fp8 cache once.
SOURCE_DIR = Path(os.environ.get("VIDEO_ANIMATE_SOURCE_DIR", f"{_ROOTS['MOONPIE_VIDEO_SOURCE']}/wan22-animate-14b"))
CACHE = Path(os.environ.get("VIDEO_ANIMATE_FP8_CACHE", f"{ROOT}/models/video-fp8-cache/animate-transformer-fp8.safetensors"))
FPS = 16
MODEL_LABEL = "Wan 2.2 Animate 14B"


def install_state() -> dict[str, Any]:
    need = [SOURCE_DIR / "model_index.json", SOURCE_DIR / "transformer" / "config.json",
            SOURCE_DIR / "image_encoder" / "model.safetensors", SOURCE_DIR / "image_processor" / "preprocessor_config.json",
            SHARED_DIR / "vae" / "diffusion_pytorch_model.safetensors", SHARED_DIR / "text_encoder" / "model.safetensors.index.json"]
    if not CACHE.is_file():
        need += [SOURCE_DIR / "transformer" / f"diffusion_pytorch_model-{n:05d}-of-00015.safetensors" for n in range(1, 16)]
    missing = [str(p) for p in need if not (p.is_file() and p.stat().st_size > 0)]
    return {"installed": not missing, "files_needed": len(need), "files_present": len(need) - len(missing), "missing": missing}


class AnimateWorker(Worker):
    hard_exit = True
    unload_exits = True  # page-locked weights are only released by ending the process (as the VACE worker)

    def __init__(self):
        super().__init__()
        self.pipe: Any = None
        self.resident: Any = None
        self.load_seconds: float | None = None
        self._dead: str | None = None

    # ------------------------------------------------------------------ load
    def _build_cache(self, torch, report) -> None:
        """One time: the fp32 originals read as fp16, stored as fp8 (layerwise casting), saved as one file."""
        from diffusers import WanAnimateTransformer3DModel
        from safetensors.torch import save_file
        report("reading the Animate transformer originals (one-time fp8 cache build)", 0.05)
        tr = WanAnimateTransformer3DModel.from_pretrained(SOURCE_DIR, subfolder="transformer", torch_dtype=torch.float16)
        tr.enable_layerwise_casting(storage_dtype=torch.float8_e4m3fn, compute_dtype=torch.float16)
        report("saving the fp8 cache", 0.3)
        CACHE.parent.mkdir(parents=True, exist_ok=True)
        tmp = CACHE.with_suffix(".tmp")
        save_file({k: v.contiguous() for k, v in tr.state_dict().items()}, str(tmp))
        tmp.replace(CACHE)
        del tr
        gc.collect()

    def load(self, options: dict[str, Any], report) -> dict[str, Any]:
        if self._dead:
            raise RuntimeError(f"This worker cannot load again ({self._dead}); stop the process and start a new one")
        install = install_state()
        if not install["installed"]:
            raise RuntimeError(f"Wan 2.2 Animate is not installed ({install['files_present']} of {install['files_needed']} "
                               f"files present; first missing: {install['missing'][0]})")
        t0 = time.time()
        try:
            sysutil.set_oom_score_adj(1000)
            import torch
            from accelerate import init_empty_weights
            from diffusers import AutoencoderKLWan, WanAnimatePipeline, WanAnimateTransformer3DModel
            from safetensors.torch import load_file
            from transformers import UMT5EncoderModel
            import video_engine as vace
            torch.backends.cuda.enable_flash_sdp(False)       # sm_70: the memory-efficient kernel only
            torch.backends.cuda.enable_mem_efficient_sdp(True)
            torch.backends.cuda.enable_math_sdp(False)
            if not CACHE.is_file():
                self._build_cache(torch, report)
            report("loading the Animate transformer", 0.4)
            with init_empty_weights():
                tr = WanAnimateTransformer3DModel.from_config(WanAnimateTransformer3DModel.load_config(SOURCE_DIR, subfolder="transformer"))
            tr.load_state_dict(load_file(str(CACHE)), strict=True, assign=True)
            tr.eval()
            tr.enable_layerwise_casting(storage_dtype=torch.float8_e4m3fn, compute_dtype=torch.float16)
            report("loading text encoder, image encoder and VAE", 0.7)
            te = UMT5EncoderModel.from_pretrained(SHARED_DIR, subfolder="text_encoder", torch_dtype=torch.float32)
            vae = AutoencoderKLWan.from_pretrained(SHARED_DIR, subfolder="vae", torch_dtype=torch.float32)

            class _Pipe(WanAnimatePipeline):  # models move themselves (Resident); all compute happens on the GPU
                @property
                def _execution_device(self):
                    return torch.device("cuda")

            pipe = _Pipe.from_pretrained(SOURCE_DIR, transformer=tr, text_encoder=te, vae=vae,
                                         tokenizer=None, torch_dtype=torch.float16)
            from transformers import AutoTokenizer
            pipe.tokenizer = AutoTokenizer.from_pretrained(SHARED_DIR, subfolder="tokenizer")
            report("pinning the models", 0.85)
            res = vace.Resident(torch)
            res.add(te)
            res.add(tr)
            pipe.image_encoder.to("cuda")   # CLIP vision, ~1.3 GB: stays on the GPU
            vae.to("cuda")
            vae.enable_tiling()
            self.pipe, self.resident = pipe, res
            self.load_seconds = round(time.time() - t0, 1)
        except BaseException as exc:
            self._dead = f"model load failed: {type(exc).__name__}: {exc}"[:300]
            raise
        return {"storage": "fp8", "model": MODEL_LABEL, "load_seconds": self.load_seconds}

    def unload(self) -> None:
        """Never reached (unload_exits)."""

    def health(self) -> dict[str, Any]:
        current = getattr(self.resident, "current", None)
        details = {"model": MODEL_LABEL, "state": "ready" if self.pipe is not None else "unloaded", "storage": "fp8",
                   "resident": type(current).__name__ if current is not None else None, "load_seconds": self.load_seconds,
                   "validated_on_gpu": False}
        if self._dead:
            details.update(error=self._dead, restart_required=True)
        return details

    def self_check(self) -> list[Check]:
        install = install_state()
        detail = f"{install['files_present']} of {install['files_needed']} files present"
        if install["missing"]:
            detail += "; missing: " + ", ".join(install["missing"][:4])
        return [Check("weights", install["installed"], detail),
                Check("fp8-cache", CACHE.is_file(), f"{CACHE}" + ("" if CACHE.is_file() else " missing: the first /load builds it (slow, one time, ~40 GB of RAM)"), required=False)]

    # ------------------------------------------------------------------ jobs
    def check(self, op: str, spec: dict[str, Any]) -> dict[str, Any]:
        animate_inputs.plan(spec)
        return spec

    def run(self, job, ctx) -> dict[str, Any]:
        import numpy as np
        import torch
        from diffusers.utils import export_to_video
        from PIL import Image
        import recast_inputs
        import video_spec as vspec
        if self._dead or self.pipe is None:
            raise JobError(f"The worker must be restarted ({self._dead or 'not loaded'})", code="worker_fatal", retryable=True, fatal=True)
        spec = job.spec
        t0 = time.time()
        numbers = animate_inputs.plan(spec)
        ctx.emit("stage", stage="preparing", progress=0.02)
        reference = vspec.open_image(ctx.read_blob(spec["reference"], vspec.MAX_IMAGE_BYTES, "Reference"), "Reference").convert("RGB")
        frames_in = animate_inputs.build(spec, numbers, lambda path, label: ctx.resolve_input(path, label),
                                         recast_inputs.grow_mask, ctx.check_cancelled)
        seed = spec["seed"] if spec.get("seed") is not None else random.randrange(2**31)
        steps = numbers["steps"]
        segments = max(1, math.ceil((numbers["count"] - numbers["carry_frames"]) / (numbers["segment_frames"] - numbers["carry_frames"])))
        done = {"steps": 0}

        def on_step(pipe, i, _t, kwargs):
            done["steps"] += 1
            if ctx.cancelled:
                pipe._interrupt = True
            ctx.emit("stage", stage=f"denoising step {done['steps']} of {steps * segments}",
                     progress=round(0.05 + 0.88 * min(1.0, done["steps"] / (steps * segments)), 3))
            return kwargs

        try:
            with torch.inference_mode():
                result = self.pipe(
                    image=reference, pose_video=frames_in["pose"], face_video=frames_in["face"],
                    background_video=frames_in["background"], mask_video=frames_in["mask"],
                    prompt=(spec.get("prompt") or "").strip() or animate_inputs.DEFAULT_PROMPT,
                    negative_prompt=(spec.get("negative_prompt") or "").strip() or None,
                    height=numbers["height"], width=numbers["width"], segment_frame_length=numbers["segment_frames"],
                    prev_segment_conditioning_frames=numbers["carry_frames"], num_inference_steps=steps,
                    mode=numbers["mode"], guidance_scale=float(spec.get("guidance") or 1.0),
                    generator=torch.Generator(device="cpu").manual_seed(int(seed)), output_type="np",
                    callback_on_step_end=on_step)
        except Exception as exc:  # noqa: BLE001
            text = str(exc) or type(exc).__name__
            if "out of memory" in text.lower():
                torch.cuda.empty_cache()
                raise OutOfMemory("The GPU ran out of memory for this size. Try 480p.") from exc
            raise
        if ctx.cancelled:
            raise Cancelled()
        frames = list(result.frames[0])[: numbers["count"]]
        if not frames or not math.isfinite(float(np.mean(frames[0]))):
            raise JobError("The model produced invalid frames (NaN). Try another seed.", code="failed")
        ctx.emit("stage", stage="encoding video", progress=0.95)
        export_to_video(frames, str(ctx.path("video.mp4")), fps=FPS, quality=8)
        Image.fromarray((np.clip(frames[0], 0, 1) * 255).astype("uint8")).save(ctx.path("poster.jpg"), quality=88)
        Image.fromarray((np.clip(frames[-1], 0, 1) * 255).astype("uint8")).save(ctx.path("last.png"))
        ctx.add_output("video.mp4", "video", width=numbers["width"], height=numbers["height"], fps=FPS,
                       frames=len(frames), duration=round(len(frames) / FPS, 2))
        ctx.add_output("poster.jpg", "poster")
        ctx.add_output("last.png", "last_frame")
        return {"mode": numbers["mode"], "width": numbers["width"], "height": numbers["height"], "fps": FPS,
                "frames": len(frames), "duration": round(len(frames) / FPS, 2), "steps": steps, "segments": segments,
                "seed": int(seed), "model": MODEL_LABEL, "world": 1, "ai_generated": True,
                "elapsed_seconds": round(time.time() - t0, 1), "peak_vram_mib": int(torch.cuda.max_memory_allocated() // 2**20)}


if __name__ == "__main__":
    main(AnimateWorker)
