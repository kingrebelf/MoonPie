#!/usr/bin/env python3
"""Image worker: Z-Image-Turbo (Tongyi-MAI, 6B, Apache-2.0) text-to-image, the optional second picture model.

Klein (workers/image) stays the default; this one is picked per request (`engine: "zimage"`). Text-to-image only:
Z-Image-Turbo has no reference-picture editing, so the server refuses references for it before a job is made.

fp16 on V100: the V100 has no native bf16 (bf16 runs ~10x slower, emulated) and plain fp16 overflows in two places,
so every picture came out black. Both overflowing layers are followed directly by an RMSNorm, which does not care
about the scale of its input, so shrinking their weights keeps the result the same while staying inside fp16:
  - each block's attention output projection (attention.to_out[0]) is divided by FP16_ATTN_DIV,
  - each block's SwiGLU up-projection w3 is divided by FP16_FFN_DIV (w2's output scales with it).
Measured on a V100S at 1024x1024 (11 Dec 2026): largest activation after the fix ~1.7e4 (fp16 max 6.55e4),
about 1.1 s per step, pictures match the bf16 ones.
"""
from __future__ import annotations

import os
import random
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))

from moonpie_worker import Cancelled, JobError, SpecError, Worker, main  # noqa: E402
from moonpie_worker import sysutil  # noqa: E402

MODEL_ID = "Tongyi-MAI/Z-Image-Turbo"
# Variations in one pass (spec batch_seeds, the server's generators.batch_variations): this job's image plus up to 3.
MAX_BATCH = 4
FP16_ATTN_DIV = 16.0
FP16_FFN_DIV = 64.0
DEFAULT_STEPS = 8


def model_source() -> str:
    """A local diffusers folder (ZIMAGE_MODEL, set by the manifest from MOONPIE_ZIMAGE_MODEL) or the repo id."""
    path = os.environ.get("ZIMAGE_MODEL", "").strip()
    return path if path and Path(path, "model_index.json").is_file() else MODEL_ID


def fp16_safe(transformer, attn_div: float = FP16_ATTN_DIV, ffn_div: float = FP16_FFN_DIV) -> int:
    """Shrink the two layers that overflow fp16 (see the module docstring). Returns how many blocks were changed."""
    import torch
    blocks = [*getattr(transformer, "noise_refiner", []), *getattr(transformer, "context_refiner", []), *transformer.layers]
    with torch.no_grad():
        for block in blocks:
            out = block.attention.to_out[0]
            out.weight.div_(attn_div)
            if out.bias is not None:
                out.bias.div_(attn_div)
            block.feed_forward.w3.weight.div_(ffn_div)
    return len(blocks)


class ZImageWorker(Worker):
    supports_park = True

    def __init__(self):
        super().__init__()
        self.pipeline = None
        self.on_gpu = False
        self.dtype = "fp16"
        self.gpu_lock = threading.RLock()
        self.device_name: str | None = None

    # ------------------------------------------------------------------ model
    def load(self, options, report):
        import torch
        from diffusers import ZImagePipeline
        if not torch.cuda.is_available():
            raise RuntimeError("CUDA is unavailable")
        self.device_name = torch.cuda.get_device_name(0)
        # bf16 where the card has it (Ampere and newer: the model's own precision); fp16 with the fix elsewhere.
        bf16 = torch.cuda.get_device_capability(0) >= (8, 0) and os.environ.get("ZIMAGE_FORCE_FP16") != "1"
        dtype = torch.bfloat16 if bf16 else torch.float16
        with self.gpu_lock:
            if self.pipeline is None:
                report("loading weights", 0.1)
                pipeline = ZImagePipeline.from_pretrained(model_source(), torch_dtype=dtype)
                if dtype == torch.float16:
                    fp16_safe(pipeline.transformer)
                self.pipeline, self.dtype = pipeline, ("bf16" if bf16 else "fp16")
            report("moving to the GPU", 0.7)
            self.pipeline.to("cuda:0")
            self.on_gpu = True
            # Warm-up: the first call pays ~25 s of one-time CUDA kernel setup (measured on a V100S); a tiny
            # picture here moves that into the load instead of the first job.
            report("warming up", 0.9)
            with torch.inference_mode():
                self.pipeline(prompt="warm-up", width=256, height=256, num_inference_steps=1, guidance_scale=0.0)
            torch.cuda.empty_cache()
        return {"allocated_gib": round(torch.cuda.memory_allocated(0) / 1024**3, 2), "dtype": self.dtype}

    def park(self) -> None:
        import torch
        with self.gpu_lock:
            if self.pipeline is not None and self.on_gpu:
                self.pipeline.to("cpu")
                self.on_gpu = False
            torch.cuda.empty_cache()

    def unload(self) -> None:
        with self.gpu_lock:
            self.pipeline = None
            self.on_gpu = False
        sysutil.release_cuda()

    def health(self):
        return {"model": MODEL_ID, "visible_gpu": self.device_name, "on_gpu": self.on_gpu, "dtype": self.dtype,
                "parked": self.pipeline is not None and not self.on_gpu}

    # ------------------------------------------------------------------ validation
    def check(self, op, spec):
        if op == "generate":
            if spec["width"] % 16 or spec["height"] % 16:
                raise SpecError("width and height must be multiples of 16")
            if not spec["prompt"].strip():
                raise SpecError("prompt cannot be blank", field="prompt")
            if spec.get("reference_images"):
                raise SpecError("Z-Image-Turbo cannot edit pictures: use FLUX.2 Klein for reference images",
                                field="reference_images")
            if len(spec.get("batch_seeds") or []) > MAX_BATCH - 1:
                raise SpecError(f"At most {MAX_BATCH - 1} batch_seeds", field="batch_seeds")
        return spec

    # ------------------------------------------------------------------ jobs
    def run(self, job, ctx):
        if job.op != "generate":
            raise SpecError(f"Unknown op {job.op}")
        return self.op_generate(job.spec, ctx)

    def op_generate(self, spec, ctx):
        import torch
        started = time.monotonic()
        steps = spec["steps"]
        seed = spec["seed"] if spec["seed"] is not None else random.randrange(2**31)
        ctx.stage("generating", 0.05)

        def on_step(pipe, step, _timestep, kwargs):
            ctx.progress(round(0.1 + 0.85 * (step + 1) / steps, 3), step=step + 1, steps=steps)
            if ctx.cancelled:
                pipe._interrupt = True  # diffusers skips the remaining steps
            return kwargs

        extra_seeds = [int(value) for value in spec.get("batch_seeds") or []]
        with self.gpu_lock, torch.inference_mode():
            ctx.check_cancelled()
            if self.pipeline is None or not self.on_gpu:
                raise JobError("Image model is waiting for a GPU", code="failed", retryable=True)
            torch.cuda.reset_peak_memory_stats(0)
            if extra_seeds:
                generator = [torch.Generator(device="cuda:0").manual_seed(value) for value in [seed, *extra_seeds]]
            else:
                generator = torch.Generator(device="cuda:0").manual_seed(seed)
            # Turbo is distilled without classifier-free guidance: guidance 0.
            pictures = self.pipeline(prompt=spec["prompt"], width=spec["width"], height=spec["height"],
                                     guidance_scale=0.0, num_inference_steps=steps, generator=generator,
                                     num_images_per_prompt=1 + len(extra_seeds),
                                     callback_on_step_end=on_step).images
            if ctx.cancelled:
                raise Cancelled()
            result = pictures[0]
            names = ["image.png", *[f"batch/{n}/image.png" for n in range(1, len(extra_seeds) + 1)]]
            for name, picture in zip(names, pictures):
                target = ctx.path(name)
                tmp = target.with_name(".image.tmp.png")
                picture.save(tmp)
                tmp.replace(target)
            torch.cuda.synchronize(0)
            peak = round(torch.cuda.max_memory_allocated(0) / 1024**3, 2)
        for name, picture in zip(names, pictures):
            ctx.add_output(name, "image", width=picture.width, height=picture.height)
        ctx.stage("complete", 1.0)
        variations = [{"seed": value, "file": name} for value, name in zip(extra_seeds, names[1:])]
        return {**({"batch": variations} if variations else {}), "model": MODEL_ID, "prompt": spec["prompt"],
                "width": result.width, "height": result.height, "seed": seed, "steps": steps, "guidance_scale": 0.0,
                "kind": "generate", "references": 0, "dtype": self.dtype, "peak_allocated_gib": peak,
                "elapsed_seconds": round(time.monotonic() - started, 1), "image_pixels": result.width * result.height}


if __name__ == "__main__":
    main(ZImageWorker)
