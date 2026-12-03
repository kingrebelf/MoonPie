#!/usr/bin/env python3
"""Moon-Pie worker `sound-sa3`: Stable Audio 3 Small SFX text-to-sound-effect (stereo 44.1 kHz).

Reproduces both halves of the legacy path in one process:
  ai3d/sfx/sa3_worker.py  POST /generate  (model call, float output, NaN check)
  ai3d/sfx/sfx_api.py     run_sa3()       (trim to `seconds`, optional normalise to -1 dBFS,
                                                                24-bit PCM WAV master)

Licence: Stability AI Community License, plus the Gemma Terms of Use for the bundled T5Gemma text encoder.

    MOONPIE_WORKER_TOKEN=... python workers/sound-sa3/worker.py --port 9441 [--load]
    python workers/sound-sa3/worker.py --self-check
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

from moonpie_worker import JobError, SpecError, Worker, main  # noqa: E402
from moonpie_worker.errors import OutOfMemory  # noqa: E402
from moonpie_worker import sysutil  # noqa: E402

MODEL_NAME = os.environ.get("SA3_MODEL", "small-sfx")
ENGINE = {"id": "sa3", "label": "Stable Audio 3 Small SFX", "license": "Stability AI Community License + Gemma Terms",
          "steps": 8, "cfg_scale": 1.0, "max_seconds": 47}
# The public legacy API capped `seconds` at 30 for every engine (SoundRequest.seconds le=30), although
# ENGINES["sa3"]["max_seconds"] said 47 and the raw worker accepted 120 (spec 2.7 item 3). The public limit is now the
# engine's own 47 s (manifest job_schema seconds.maximum): see README "Length cap".
API_MAX_SECONDS = 47.0


class StableAudioWorker(Worker):
    supports_park = True

    def __init__(self):
        super().__init__()
        self.model: Any = None
        self.parked = False
        self.sample_rate = 44100
        self.channels = 2
        self.lock = threading.Lock()  # the legacy worker serialised generate/offload/place with one lock

    # ------------------------------------------------------------------ lifecycle
    def load(self, options, report):
        import torch  # noqa: F401
        if self.model is not None and self.parked:
            report("moving the model back to the GPU", 0.3)
            with self.lock:  # legacy /internal/place
                self.model.model.to("cuda")
                self.model.device = "cuda"
            self.parked = False
        elif self.model is None:
            report("loading Stable Audio 3 Small SFX", 0.05)
            from stable_audio_3 import StableAudioModel
            model = StableAudioModel.from_pretrained(MODEL_NAME, device="cuda", model_half=True)
            config = getattr(model, "model_config", {}) or {}
            self.sample_rate = int(getattr(model, "sample_rate", None) or config.get("sample_rate", 44100))
            self.channels = int(config.get("audio_channels", 2))
            self.model = model
            self.parked = False
        report("ready", 1.0)
        return {"sample_rate": self.sample_rate, "channels": self.channels, "model_name": MODEL_NAME, "model_half": True}

    def park(self) -> None:
        """Legacy /internal/offload: weights to host RAM, VRAM freed, CUDA context stays."""
        import torch
        if self.model is not None:
            with self.lock:
                self.model.model.to("cpu")
                self.model.device = "cpu"
                torch.cuda.empty_cache()
            self.parked = True

    def unload(self) -> None:
        with self.lock:
            self.model = None
            self.parked = False
        gc.collect()
        sysutil.release_cuda()

    def health(self):
        return {"engine": ENGINE["id"], "label": ENGINE["label"], "license": ENGINE["license"],
                "sample_rate": self.sample_rate, "channels": self.channels, "max_seconds": API_MAX_SECONDS,
                "engine_max_seconds": ENGINE["max_seconds"], "default_steps": ENGINE["steps"],
                "default_cfg_scale": ENGINE["cfg_scale"], "model_name": MODEL_NAME, "parked": self.parked}

    def run_self_check(self, need_cuda: bool = True):
        # Importing stable_audio_3 prints notices ("flash_attn not installed, ...") to stdout, which would corrupt the
        # JSON report of --self-check; send anything printed during the checks to stderr instead.
        import contextlib
        with contextlib.redirect_stdout(sys.stderr):
            return super().run_self_check(need_cuda)

    # ------------------------------------------------------------------ validation
    def check(self, op, spec):
        spec["prompt"] = spec["prompt"].strip()  # legacy: length checked on the raw text, stored stripped
        if not spec["prompt"]:
            # The legacy SA3 worker required at least 1 character and answered 422, which failed the job.
            raise SpecError("prompt must not be empty", field="prompt")
        # Legacy `request.steps or default` / `request.cfg_scale or default`: None (and 0) mean "engine default".
        spec["steps"] = spec.get("steps") or ENGINE["steps"]
        spec["cfg_scale"] = spec.get("cfg_scale") or ENGINE["cfg_scale"]
        return spec

    # ------------------------------------------------------------------ jobs
    def run(self, job, ctx):
        import numpy as np
        import soundfile as sf
        import torch
        spec = job.spec
        model = self.model
        if model is None or self.parked:
            raise JobError("Stable Audio is not ready: not loaded", code="failed")
        seed = spec["seed"] if spec.get("seed") is not None else random.randrange(2**31)
        steps, cfg, seconds = int(spec["steps"]), float(spec["cfg_scale"]), spec["seconds"]
        ctx.stage("generating", 0.15)
        with self.lock:
            ctx.check_cancelled()
            try:
                # ---- sa3_worker.generate
                with torch.inference_mode():
                    audio = model.generate(prompt=spec["prompt"], negative_prompt=spec["negative_prompt"] or None,
                                           duration=seconds, steps=steps, cfg_scale=cfg, seed=seed)
                    torch.cuda.synchronize()
                data = audio.float().cpu().numpy()
                del audio
            except Exception as exc:  # noqa: BLE001 - the legacy job failed with the exception text
                text = str(exc) or type(exc).__name__
                if isinstance(exc, torch.cuda.OutOfMemoryError) or "out of memory" in text.lower():
                    torch.cuda.empty_cache()
                    raise OutOfMemory(text[:400]) from exc
                raise JobError(text[:400], code="failed") from exc
        data = data[0] if data.ndim == 3 else data  # (channels, samples)
        data = data.T if data.shape[0] <= 8 and data.shape[0] < data.shape[-1] else data  # -> (samples, channels)
        if not np.isfinite(data).all():
            raise JobError("The model produced invalid audio; try another seed", code="failed")
        ctx.check_cancelled()
        # ---- sfx_api.run_sa3: the float WAV was read back as float64 (always_2d); float32 -> float64 is exact.
        samples = data.astype(np.float64)
        if samples.ndim == 1:
            samples = samples[:, None]
        rate = self.sample_rate
        samples = samples[: int(seconds * rate)]
        if spec["normalize"]:
            peak = float(np.abs(samples).max()) if samples.size else 0.0
            if peak > 1e-6:
                samples = samples * (10 ** (-1 / 20) / peak)
        target = ctx.path("audio.wav")
        tmp = target.with_name(f".audio.{uuid.uuid4().hex}.part")
        try:
            sf.write(str(tmp), np.clip(samples, -1.0, 1.0), int(rate), subtype="PCM_24", format="WAV")
            os.replace(tmp, target)
        finally:
            tmp.unlink(missing_ok=True)
        ctx.add_output("audio.wav", "audio")
        return {"engine": ENGINE["id"], "model": ENGINE["label"], "prompt": spec["prompt"], "seconds": seconds,
                "seed": seed, "steps": steps, "cfg_scale": cfg, "negative_prompt": spec["negative_prompt"],
                "normalize": spec["normalize"], "sample_rate": int(rate), "channels": int(samples.shape[1]),
                "duration": round(len(samples) / rate, 2), "peak_vram_mb": torch.cuda.max_memory_allocated() >> 20}


if __name__ == "__main__":
    main(StableAudioWorker)
