#!/usr/bin/env python3
"""Image worker for GPUs without CUDA: FLUX.2 Klein 4B through stable-diffusion.cpp's sd-cli.

Same model, same job specs, same outputs and the same CPU ops (convert, derive, thumb) as workers/image, so the server
registers it as the pool model `image` (`pool.models.image.manifest = "image-sdcpp/manifest.json"`) and every image
route, the library and the MCP tools work unchanged. The difference is the engine: sd-cli is a native program built
for Vulkan (AMD RX 400 series and newer, Intel Arc, any NVIDIA card), ROCm, CUDA or the CPU, and it is run once per
image on the GPU the pool picked (the server sets GGML_VK_VISIBLE_DEVICES, HIP_VISIBLE_DEVICES or
CUDA_VISIBLE_DEVICES). There is no PyTorch in this environment.

Each job starts sd-cli, which reads the three GGUF / safetensors files (5.1 GiB; a few seconds from an SSD, they stay
in the page cache), samples and writes a PNG. A cancelled job kills sd-cli.
"""
from __future__ import annotations

import importlib.util
import os
import random
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "common"))

from moonpie_worker import Cancelled, JobError, SpecError, main  # noqa: E402
from moonpie_worker.worker import Check  # noqa: E402

# The CUDA image worker's class: its checks and its CPU ops (convert, derive, thumb) are reused as they are.
# torch is only imported inside its GPU methods, which this class replaces.
_spec = importlib.util.spec_from_file_location("moonpie_image_worker", HERE.parent / "image" / "worker.py")
_image = importlib.util.module_from_spec(_spec)
assert _spec.loader is not None
_spec.loader.exec_module(_image)
ImageWorker = _image.ImageWorker

MODEL_ID = "leejet/FLUX.2-klein-4B-GGUF"
# `|=====>     | 2/4 - 1.23s/it` (sd-cli's progress bar, redrawn with \r).
STEP_RE = re.compile(r"\|\s*(\d+)/(\d+)\s*-")
# Flags a job may not pass through `extra_args`: they choose files or where output goes.
FORBIDDEN = {"-o", "--output", "-m", "--model", "--diffusion-model", "--vae", "--llm", "--taesd", "--tae", "--lora-model-dir",
             "--embd-dir", "--upscale-model", "--control-net", "-r", "--ref-image", "-i", "--init-img", "--mask", "--script",
             "-M", "--mode", "--prompt-file", "--negative-prompt-file", "--preview-path", "--allow-download-dir",
             "--allow-download-host", "--autodl", "--rpc-servers", "--imat-out", "--imat-in"}


def env_path(name: str) -> str:
    return os.path.expandvars(os.path.expanduser(os.environ.get(name, "")))


class SdcppImageWorker(ImageWorker):
    supports_park = False

    def __init__(self):
        super().__init__()
        self.options: dict = {}
        self.loaded = False
        self.procs: dict[str, subprocess.Popen] = {}
        self.proc_lock = threading.Lock()

    def add_arguments(self, parser) -> None:  # no V100 check here
        pass

    # ------------------------------------------------------------------ model
    def files(self) -> dict[str, str]:
        return {"sd-cli": env_path("SDCPP_BIN") or shutil.which("sd-cli") or "", "diffusion model": env_path("SDCPP_DIFFUSION_MODEL"),
                "text encoder": env_path("SDCPP_LLM"), "VAE": env_path("SDCPP_VAE")}

    def load(self, options, report):
        """Nothing stays resident between images: check that sd-cli and the weights are there, keep the options."""
        report("checking files", 0.2)
        missing = [f"{label} ({path or 'not set'})" for label, path in self.files().items() if not path or not Path(path).is_file()]
        if missing:
            raise RuntimeError("missing: " + "; ".join(missing))
        extra = [str(arg) for arg in (options or {}).get("extra_args", [])]
        bad = [arg for arg in extra if arg.split("=", 1)[0] in FORBIDDEN]
        if bad:
            raise RuntimeError(f"load_options.extra_args may not set {', '.join(bad)}")
        self.options = {"clip_on_cpu": bool((options or {}).get("clip_on_cpu", False)),
                        "vae_on_cpu": bool((options or {}).get("vae_on_cpu", False)),
                        "vae_tiling": bool((options or {}).get("vae_tiling", True)),
                        "offload_to_cpu": bool((options or {}).get("offload_to_cpu", False)),
                        "extra_args": extra}
        self.loaded = True
        self.on_gpu = True
        return {"engine": "stable-diffusion.cpp", **{k: v for k, v in self.options.items() if k != "extra_args"}}

    def park(self) -> None:
        pass

    def unload(self) -> None:
        with self.proc_lock:
            for proc in self.procs.values():
                self._kill(proc)
        self.loaded = False
        self.on_gpu = False

    def health(self):
        return {"model": MODEL_ID, "engine": "stable-diffusion.cpp", "loaded": self.loaded,
                "visible": {name: os.environ.get(name) for name in ("GGML_VK_VISIBLE_DEVICES", "HIP_VISIBLE_DEVICES", "CUDA_VISIBLE_DEVICES") if os.environ.get(name) is not None}}

    def self_check(self):
        checks = []
        binary = self.files()["sd-cli"]
        if binary and Path(binary).is_file():
            try:
                out = subprocess.run([binary, "--version"], capture_output=True, text=True, timeout=30)
                checks.append(Check("sd-cli", out.returncode == 0, (out.stdout or out.stderr).strip().splitlines()[0][:200] if (out.stdout or out.stderr).strip() else binary))
            except Exception as exc:  # noqa: BLE001
                checks.append(Check("sd-cli", False, f"{type(exc).__name__}: {exc}"[:300]))
        else:
            checks.append(Check("sd-cli", False, f"{binary or 'SDCPP_BIN'} not found: run scripts/install-sdcpp.sh"))
        return checks

    # ------------------------------------------------------------------ jobs
    @staticmethod
    def _kill(proc: subprocess.Popen) -> None:
        if proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except (ProcessLookupError, PermissionError):
                proc.terminate()

    def command(self, spec, seed: int, out: Path, refs: list[Path]) -> list[str]:
        files = self.files()
        args = [files["sd-cli"], "--diffusion-model", files["diffusion model"], "--vae", files["VAE"], "--llm", files["text encoder"],
                "-p", spec["prompt"], "-W", str(spec["width"]), "-H", str(spec["height"]), "--steps", str(spec["steps"]),
                "--cfg-scale", "1.0", "--sampling-method", "euler", "-s", str(seed), "-o", str(out)]
        for ref in refs:
            args += ["-r", str(ref)]
        opts = self.options
        if opts.get("clip_on_cpu"):
            args.append("--clip-on-cpu")
        if opts.get("vae_on_cpu"):
            args.append("--vae-on-cpu")
        if opts.get("vae_tiling", True):
            args.append("--vae-tiling")
        if opts.get("offload_to_cpu"):
            args.append("--offload-to-cpu")
        return args + list(opts.get("extra_args", []))

    def _sample(self, job_id: str, args: list[str], ctx, index: int, count: int, steps: int) -> None:
        """Run sd-cli for one picture, relaying its step counter as progress; cancel kills it."""
        proc = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True)
        with self.proc_lock:
            self.procs[job_id] = proc
        ctx.on_cancel(lambda: self._kill(proc))
        tail: list[str] = []
        buffer = b""
        try:
            assert proc.stdout is not None
            while True:
                chunk = proc.stdout.read1(4096) if hasattr(proc.stdout, "read1") else proc.stdout.read(4096)
                if not chunk:
                    break
                buffer += chunk
                parts = re.split(rb"[\r\n]", buffer)
                buffer = parts.pop()
                for raw in parts:
                    line = raw.decode("utf-8", "replace").strip()
                    if not line:
                        continue
                    match = STEP_RE.search(line)
                    if match and int(match.group(2)) == steps:
                        step = int(match.group(1))
                        ctx.progress(round(0.1 + 0.85 * (index + step / steps) / count, 3), step=step, steps=steps)
                    else:
                        tail = (tail + [line])[-20:]
            code = proc.wait()
        finally:
            with self.proc_lock:
                self.procs.pop(job_id, None)
        if ctx.cancelled:
            raise Cancelled()
        if code != 0:
            text = "\n".join(tail)
            if re.search(r"out of (device )?memory|ErrorOutOfDeviceMemory|failed to allocate", text, re.I):
                raise JobError("The GPU ran out of memory. Turn on clip_on_cpu or offload_to_cpu in the model's load options, or make a smaller picture.", code="out_of_memory", retryable=True)
            raise JobError(f"sd-cli failed (exit {code}): {tail[-1] if tail else 'no output'}"[:500], code="failed")

    def op_generate(self, spec, ctx):
        from PIL import Image
        started = time.monotonic()
        if not self.loaded:
            raise JobError("Image model is waiting for a GPU", code="failed", retryable=True)
        steps = spec["steps"]
        seed = spec["seed"] if spec["seed"] is not None else random.randrange(2**31)
        extra_seeds = [int(value) for value in spec.get("batch_seeds") or []]
        seeds = [seed, *extra_seeds]
        names = ["image.png", *[f"batch/{n}/image.png" for n in range(1, len(extra_seeds) + 1)]]
        ctx.stage("generating", 0.05)
        images = [self._reference(ctx, ref, i) for i, ref in enumerate(spec["reference_images"])]
        with tempfile.TemporaryDirectory(prefix=".refs-", dir=str(ctx.path("image.png").parent)) as tmp:
            refs = []
            for i, picture in enumerate(images):
                path = Path(tmp) / f"ref{i}.png"
                picture.save(path)
                refs.append(path)
            for index, (value, name) in enumerate(zip(seeds, names)):
                ctx.check_cancelled()
                target = ctx.path(name)
                target.parent.mkdir(parents=True, exist_ok=True)
                partial = target.with_name(".image.tmp.png")
                self._sample(f"{ctx.job.id}-{index}", self.command(spec, value, partial, refs), ctx, index, len(seeds), steps)
                if not partial.is_file():
                    raise JobError("sd-cli finished without writing the picture", code="failed")
                partial.replace(target)
        outputs = []
        for name in names:
            with Image.open(ctx.path(name)) as picture:
                outputs.append((name, picture.width, picture.height))
                ctx.add_output(name, "image", width=picture.width, height=picture.height)
        ctx.stage("complete", 1.0)
        width, height = outputs[0][1], outputs[0][2]
        variations = [{"seed": value, "file": name} for value, name in zip(extra_seeds, names[1:])]
        return {**({"batch": variations} if variations else {}), "model": MODEL_ID, "backend": "stable-diffusion.cpp",
                "prompt": spec["prompt"], "width": width, "height": height, "seed": seed, "steps": steps,
                "guidance_scale": 1.0, "kind": "edit" if images else "generate", "references": len(images),
                "elapsed_seconds": round(time.monotonic() - started, 1), "image_pixels": width * height}


if __name__ == "__main__":
    main(SdcppImageWorker)
