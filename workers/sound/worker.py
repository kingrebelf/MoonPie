#!/usr/bin/env python3
"""Moon-Pie worker `sound`: MOSS-SoundEffect v2.0 text-to-sound-effect, plus the CPU-side export / clip / peaks ops.

Ported from the legacy ai3d/sfx/sfx_api.py (the MOSS half; the Stable Audio 3 half is workers/sound-sa3).

    MOONPIE_WORKER_TOKEN=... python workers/sound/worker.py --port 9440 [--load]
    python workers/sound/worker.py --self-check
"""
from __future__ import annotations

import gc
import os
import random
import sys
import threading
import uuid
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from moonpie_worker import Cancelled, Check, JobError, SpecError, Worker, main  # noqa: E402
from moonpie_worker.errors import OutOfMemory  # noqa: E402
from moonpie_worker import sysutil  # noqa: E402

import audio_ops  # noqa: E402  (numpy / soundfile are imported lazily inside its functions)

MODEL_ID = os.environ.get("SFX_MODEL", "OpenMOSS-Team/MOSS-SoundEffect-v2.0")
MODEL_SRC = os.environ.get("SFX_SRC", str(Path.home() / "ai3d" / "src" / "MOSS-TTS"))
# Production ran fp32 (ai3d-sound.service: SFX_DTYPE=fp32) although the legacy code default said fp16.
DEFAULT_DTYPE = os.environ.get("SFX_DTYPE", "fp32")
DTYPES = ("fp32", "fp16", "bf16")
ENGINE = {"id": "moss", "label": "MOSS-SoundEffect v2.0", "license": "Apache-2.0", "steps": 40, "cfg_scale": 4.0,
          "max_seconds": 30}
MAX_SOURCE_BYTES = 256 * 1024 * 1024  # inline masters only; the worker body limit is the same 256 MiB


class SoundWorker(Worker):
    supports_park = True

    def __init__(self):
        super().__init__()
        self.pipe: Any = None
        self.parked = False
        self.dtype = DEFAULT_DTYPE
        self.sample_rate = 48000
        self.max_seconds = ENGINE["max_seconds"]
        self.lock = threading.Lock()  # one generation at a time (legacy pool worker: 1 executor thread)

    # ------------------------------------------------------------------ lifecycle
    def load(self, options, report):
        dtype_name = str(options.get("dtype") or DEFAULT_DTYPE)
        if dtype_name not in DTYPES:
            raise ValueError(f"dtype must be one of {', '.join(DTYPES)}")
        os.environ.setdefault("TORCHDYNAMO_DISABLE", "1")  # torch.compile/Triton is not needed and is fragile on sm70
        if MODEL_SRC not in sys.path:
            sys.path.insert(0, MODEL_SRC)
        import torch
        if self.pipe is not None and self.parked and dtype_name == self.dtype:
            report("moving the model back to the GPU", 0.3)
            self.pipe.to("cuda")  # legacy /internal/place
            self.parked = False
        else:
            if self.pipe is not None:
                self.unload()
            report("loading MOSS-SoundEffect v2.0", 0.05)
            from moss_soundeffect_v2 import MossSoundEffectPipeline
            dtype = {"fp16": torch.float16, "bf16": torch.bfloat16, "fp32": torch.float32}[dtype_name]
            pipe = MossSoundEffectPipeline.from_pretrained(MODEL_ID, torch_dtype=dtype, device="cuda")
            self.pipe, self.dtype, self.parked = pipe, dtype_name, False
            self.sample_rate = int(pipe.sample_rate)
            self.max_seconds = int(pipe.max_inference_seconds)
        report("ready", 1.0)
        return {"dtype": self.dtype, "sample_rate": self.sample_rate, "max_seconds": self.max_seconds}

    def park(self) -> None:
        """Legacy /internal/offload: weights to host RAM, CUDA context stays."""
        if self.pipe is not None:
            self.pipe.to("cpu")
            self.parked = True
        sysutil.release_cuda()

    def unload(self) -> None:
        self.pipe = None
        self.parked = False
        gc.collect()
        sysutil.release_cuda()

    def health(self):
        return {"engine": ENGINE["id"], "label": ENGINE["label"], "license": ENGINE["license"], "dtype": self.dtype,
                "sample_rate": self.sample_rate, "channels": 1, "max_seconds": self.max_seconds,
                "default_steps": ENGINE["steps"], "default_cfg_scale": ENGINE["cfg_scale"], "parked": self.parked}

    def self_check(self):
        src = Path(MODEL_SRC) / "moss_soundeffect_v2" / "pipeline_moss_soundeffect.py"
        return [Check("moss-source", src.is_file(), str(src))]

    # ------------------------------------------------------------------ validation
    def check(self, op, spec):
        if op == "generate":
            spec["prompt"] = spec["prompt"].strip()  # legacy: length checked on the raw text, stored stripped
            # Legacy `request.steps or default` / `request.cfg_scale or default`: None (and 0) mean "engine default".
            spec["steps"] = spec.get("steps") or ENGINE["steps"]
            spec["cfg_scale"] = spec.get("cfg_scale") or ENGINE["cfg_scale"]
            if spec["seconds"] > self.max_seconds:
                raise SpecError(f"Maximum length for {ENGINE['label']} is {self.max_seconds} seconds", field="seconds")
        elif op == "export":
            if spec["format"] not in audio_ops.FORMATS:
                raise SpecError("Format must be wav, flac, mp3 or ogg", field="format")
        elif op == "clip":
            if spec["mode"] not in ("keep", "remove"):
                raise SpecError("mode must be keep or remove", field="mode")
        return spec

    # ------------------------------------------------------------------ jobs
    def run(self, job, ctx):
        try:
            if job.op == "generate":
                return self._generate(job.spec, ctx)
            if job.op == "export":
                return self._export(job.spec, ctx)
            if job.op == "clip":
                return self._clip(job.spec, ctx)
            if job.op == "peaks":
                return self._peaks(job.spec, ctx)
        except audio_ops.AudioOpError as exc:
            if exc.status in (404, 409, 413, 422):
                raise SpecError(exc.message, field=exc.field, http_status=exc.status) from exc
            raise JobError(exc.message, code="failed", http_status=exc.status) from exc
        raise SpecError(f"Unknown op {job.op!r}", field="op")

    def _generate(self, spec, ctx):
        import numpy as np
        import torch
        pipe = self.pipe
        if pipe is None or self.parked:
            raise JobError("Sound model is not available: not loaded", code="failed")
        seed = spec["seed"] if spec.get("seed") is not None else random.randrange(2**31)
        steps, cfg = int(spec["steps"]), float(spec["cfg_scale"])
        state = {"denoising": False}

        def progress_wrapper(iterable, *args, **kwargs):
            # Same shape as the legacy make_progress(): called by the pipeline around scheduler.timesteps. The
            # cancel check sits here, so a cancel takes effect before the next denoising step starts.
            items = list(iterable)
            for n, item in enumerate(items):
                ctx.check_cancelled()
                if not state["denoising"]:
                    state["denoising"] = True
                    ctx.stage("denoising")
                ctx.progress(round(0.1 + 0.85 * n / max(1, len(items)), 3), step=n, steps=len(items))
                yield item

        with self.lock:
            ctx.check_cancelled()
            ctx.stage("generating", 0.08)
            try:
                audio = pipe(prompt=spec["prompt"], seconds=spec["seconds"], num_inference_steps=steps, cfg_scale=cfg,
                             seed=seed, negative_prompt=spec["negative_prompt"],
                             max_inference_seconds=spec.get("window_seconds") or None,
                             progress_bar_cmd=progress_wrapper)
                samples = audio.float().cpu().numpy().reshape(-1)
                del audio
            except Cancelled:
                torch.cuda.empty_cache()
                raise
            except Exception as exc:  # noqa: BLE001 - the legacy job failed with str(exc)[:400]
                torch.cuda.empty_cache()
                text = str(exc) or type(exc).__name__
                if isinstance(exc, torch.cuda.OutOfMemoryError) or "out of memory" in text.lower():
                    raise OutOfMemory(text[:400]) from exc
                raise JobError(text[:400], code="failed") from exc
            if not np.isfinite(samples).all():
                torch.cuda.empty_cache()
                raise JobError("The model produced invalid audio (NaN); try a different seed or fewer steps", code="failed")
            if spec["normalize"]:
                peak = float(np.abs(samples).max()) if len(samples) else 0.0
                if peak > 1e-6:
                    samples = samples * (10 ** (-1 / 20) / peak)
            audio_ops.write_wav(ctx.path("audio.wav"), samples, self.sample_rate)
            torch.cuda.empty_cache()
        ctx.add_output("audio.wav", "audio")
        return {"engine": ENGINE["id"], "model": ENGINE["label"], "prompt": spec["prompt"], "seconds": spec["seconds"],
                "seed": seed, "steps": steps, "cfg_scale": cfg, "negative_prompt": spec["negative_prompt"],
                "normalize": spec["normalize"], "window_seconds": spec.get("window_seconds"),
                "sample_rate": self.sample_rate, "channels": 1,
                "duration": round(len(samples) / self.sample_rate, 2), "dtype": self.dtype,
                "peak_vram_mb": torch.cuda.max_memory_allocated() >> 20}

    # ---- CPU ops (no model, no torch)
    def _source(self, spec, ctx) -> tuple[Path, Path | None]:
        """Resolve the master to a file. Path references are used in place; inline data goes to a temp file."""
        ref = spec["source"]
        if isinstance(ref, dict) and "path" in ref:
            return ctx.resolve_input(ref["path"], "source"), None
        raw = ctx.read_blob(ref, MAX_SOURCE_BYTES, "source")
        tmp = ctx.path(f".source-{uuid.uuid4().hex}.wav")
        tmp.write_bytes(raw)
        return tmp, tmp

    def _export(self, spec, ctx):
        source, tmp = self._source(spec, ctx)
        name = f"audio.{spec['format']}"
        try:
            ctx.stage("exporting", 0.1)
            ctx.check_cancelled()
            meta = audio_ops.export(source, ctx.path(name), spec,
                                    on_process=lambda proc: ctx.on_cancel(lambda: proc.poll() is None and proc.kill()))
        except audio_ops.AudioOpError:
            ctx.check_cancelled()  # ffmpeg killed by a cancel: report `cancelled`, not "ffmpeg failed"
            raise
        finally:
            if tmp is not None:
                tmp.unlink(missing_ok=True)
        ctx.add_output(name, "audio")
        meta.pop("bytes", None)
        return meta

    def _clip(self, spec, ctx):
        source, tmp = self._source(spec, ctx)
        try:
            ctx.stage("clipping", 0.1)
            meta = audio_ops.clip(source, ctx.path("audio.wav"), spec["mode"], spec["start"], spec["end"],
                                  spec["fade_in"], spec["fade_out"], spec.get("gain_db") or 0.0)
        finally:
            if tmp is not None:
                tmp.unlink(missing_ok=True)
        ctx.add_output("audio.wav", "audio")
        return meta

    def _peaks(self, spec, ctx):
        source, tmp = self._source(spec, ctx)
        try:
            return audio_ops.peaks(source, spec["points"])
        finally:
            if tmp is not None:
                tmp.unlink(missing_ok=True)


if __name__ == "__main__":
    main(SoundWorker)
