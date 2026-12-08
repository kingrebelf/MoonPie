#!/usr/bin/env python3
"""Image worker on stable-diffusion.cpp: the `image` job spec of workers/image, served by sd-server child processes.

For GPUs where the FLUX.2 diffusers worker cannot run (Tesla M10, Maxwell sm_50, 8 GB, no usable torch). Same ops,
same job schema, same output files and result shapes as workers/image, so the Studio and /v1/images keep working.

- Two engines, each one `sd-server` child process on this worker's GPU (CUDA_VISIBLE_DEVICES is inherited,
  CUDA_DEVICE_ORDER=PCI_BUS_ID is forced), both with `--offload-to-cpu` so an idle engine holds only ~0.6 GB of VRAM:
    fast    SDXL-Turbo (q8_0 GGUF, taesdxl decoder), steps 1..4. Started and warmed up by /load.
    quality FLUX.3 klein 4B (UD-Q4_K_XL) + Qwen3-VL-4B text encoder + taef2 decoder. Started on the first job that needs
            it (or at /load with options {"quality": true}). Also handles reference-image edits.
  spec.model "auto" (the default; the server never sends the field) picks quality when steps > 4 or reference images
  are given, else fast. Jobs run one at a time (capacity 1), so the two engines never compute at the same time.
- Each job goes through sd-server's native async API (POST /sdcpp/v1/img_gen, poll /sdcpp/v1/jobs/{id}): per-step
  progress, and /cancel maps to /sdcpp/v1/jobs/{id}/cancel (stops at the next step).
- Sizes are capped per engine (README "Sizes"): a larger request is rendered at the capped size and resized (LANCZOS)
  to exactly the requested width x height, so callers still get the size they asked for.
- convert / derive / thumb are the FLUX worker's own code (this class subclasses workers/image/worker.py ImageWorker).
- VRAM figures come from nvidia-smi (this process holds no CUDA context; its children do).
"""
from __future__ import annotations

import base64
import importlib.util
import io
import json
import logging
import math
import os
import random
import shlex
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))

from moonpie_worker import Cancelled, Check, JobError, SpecError, main  # noqa: E402
from moonpie_worker.errors import OutOfMemory  # noqa: E402

log = logging.getLogger("moonpie.image-sdcpp")

# The FLUX worker's module, for its CPU ops (convert, derive, thumb), reference decoding and error texts.
_FLUX_FILE = Path(__file__).resolve().parents[1] / "image" / "worker.py"
_spec = importlib.util.spec_from_file_location("moonpie_image_flux_worker", _FLUX_FILE)
flux = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(flux)  # imports no torch at module level

PRIVATE_ENV = ("MOONPIE_WORKER_TOKEN", "MOONPIE_PARENT_PID")


def env_str(name: str, default: str) -> str:
    return os.environ.get(name, "").strip() or default


def env_int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, "") or default)
    except ValueError:
        return default


MODEL_DIR = Path(env_str("SDCPP_MODEL_DIR", "/data/bench-m10/models/image"))
SERVER_BIN = env_str("SDCPP_SERVER_BIN", "/data/stable-diffusion.cpp/build/bin/sd-server")
THREADS = env_int("SDCPP_THREADS", 16)


def model_file(env: str, name: str) -> str:
    value = env_str(env, name)
    return value if os.path.isabs(value) else str(MODEL_DIR / value)


ENGINES: dict[str, dict[str, Any]] = {
    "fast": {
        "title": "SDXL-Turbo q8_0 (stable-diffusion.cpp)",
        "model_id": "stabilityai/sdxl-turbo",
        "files": {"model": model_file("SDCPP_FAST_MODEL", "sd_xl_turbo_1.0.q8_0.gguf"),
                  "taesd": model_file("SDCPP_FAST_TAESD", "taesdxl.safetensors")},
        "args": lambda f: ["-m", f["model"], "--taesd", f["taesd"], "--cfg-scale", "1.0", "--steps", "4",
                           "--sampling-method", "euler_a"],
        "extra_env": "SDCPP_FAST_EXTRA_ARGS",
        # SDXL-Turbo is trained at 512; at 1024 it duplicates subjects (two-headed animals). 768x768 is clean and ~25 s.
        "max_side": env_int("SDCPP_FAST_MAX_SIDE", 768),
        "multiple": 64,
        "steps": (1, 4),
    },
    "quality": {
        "title": "FLUX.3 klein 4B UD-Q4_K_XL (stable-diffusion.cpp)",
        "model_id": "flux-3-image-klein-UD-Q4_K_XL",
        "files": {"diffusion_model": model_file("SDCPP_QUALITY_MODEL", "flux-3-image-klein-UD-Q4_K_XL.gguf"),
                  "llm": model_file("SDCPP_QUALITY_LLM", "Qwen3VL-4B-Instruct-Q4_K_M.gguf"),
                  "taesd": model_file("SDCPP_QUALITY_TAESD", "taef2.safetensors")},
        "args": lambda f: ["--diffusion-model", f["diffusion_model"], "--llm", f["llm"], "--taesd", f["taesd"],
                           "--cfg-scale", "1.0", "--steps", "8", "--sampling-method", "euler"],
        "extra_env": "SDCPP_QUALITY_EXTRA_ARGS",
        # ~10 s per step at 512 on an M10; 1024 would take ~50 s per step.
        "max_side": env_int("SDCPP_QUALITY_MAX_SIDE", 768),
        "multiple": 16,
        "steps": (1, 12),
    },
}
FAST_MAX_STEPS = ENGINES["fast"]["steps"][1]
REFERENCE_MAX_SIDE = env_int("SDCPP_REFERENCE_MAX_SIDE", 768)
# Edits attend to the reference tokens too: ~21 s per step at 512 with one 768-px reference, so their cap is lower.
EDIT_MAX_SIDE = env_int("SDCPP_EDIT_MAX_SIDE", 512)


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def physical_gpu() -> str | None:
    value = os.environ.get("MOONPIE_GPU") or os.environ.get("CUDA_VISIBLE_DEVICES")
    return value.split(",")[0].strip() if value else None


def nvidia_smi(args: list[str], timeout: float = 5.0) -> list[list[str]]:
    out = subprocess.run(["nvidia-smi", *args, "--format=csv,noheader,nounits"], capture_output=True, text=True,
                         timeout=timeout, check=True).stdout
    return [[c.strip() for c in line.split(",")] for line in out.splitlines() if line.strip()]


def process_vram_mb(pids: set[int]) -> int:
    """VRAM held by these processes, from nvidia-smi (0 when none of them has a CUDA context)."""
    if not pids:
        return 0
    total = 0
    for row in nvidia_smi(["--query-compute-apps=pid,used_memory"]):
        try:
            if int(row[0]) in pids:
                total += int(row[1])
        except (ValueError, IndexError):
            pass
    return total


def gpu_memory_mb() -> tuple[int | None, int | None]:
    gpu = physical_gpu()
    if gpu is None:
        return None, None
    rows = nvidia_smi(["-i", gpu, "--query-gpu=memory.used,memory.total"])
    return (int(rows[0][0]), int(rows[0][1])) if rows else (None, None)


def render_size(width: int, height: int, max_side: int, multiple: int) -> tuple[int, int]:
    """The size to render at: the requested one when its area is within max_side^2, else scaled down to that area
    (aspect kept), then rounded to the engine's multiple (at least 256)."""
    scale = min(1.0, math.sqrt(max_side * max_side / (width * height)))
    def fit(v: int) -> int:
        return max(256, int(round(v * scale / multiple)) * multiple)
    return fit(width), fit(height)


class Engine:
    """One sd-server child process."""

    def __init__(self, name: str):
        self.name = name
        self.cfg = ENGINES[name]
        self.proc: subprocess.Popen | None = None
        self.port: int | None = None
        self.started_at: float | None = None
        self.stopping = False

    @property
    def base(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def alive(self) -> bool:
        return self.proc is not None and self.proc.poll() is None

    def missing_files(self) -> list[str]:
        return [p for p in self.cfg["files"].values() if not os.path.isfile(p)]

    def command(self) -> list[str]:
        extra = shlex.split(os.environ.get(self.cfg["extra_env"], ""))
        return [SERVER_BIN, "--listen-ip", "127.0.0.1", "--listen-port", str(self.port), *self.cfg["args"](self.cfg["files"]),
                "-t", str(THREADS), "--offload-to-cpu", *extra]

    def request(self, method: str, path: str, body: Any = None, timeout: float = 30.0) -> tuple[int, Any]:
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method,
                                     headers={"Content-Type": "application/json"} if data else {})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                raw = r.read()
                return r.status, json.loads(raw) if raw else {}
        except urllib.error.HTTPError as exc:
            raw = exc.read()
            try:
                return exc.code, json.loads(raw)
            except ValueError:
                return exc.code, {"error": raw[:300].decode("utf-8", "replace")}

    def start(self, timeout: float = 60.0) -> None:
        if self.alive():
            return
        missing = self.missing_files()
        if missing:
            raise RuntimeError(f"{self.name} engine files are missing: {', '.join(missing)}")
        if not os.environ.get("CUDA_VISIBLE_DEVICES", "").strip():
            raise RuntimeError("CUDA_VISIBLE_DEVICES is not set: refusing to start sd-server on every GPU")
        env = {k: v for k, v in os.environ.items() if k not in PRIVATE_ENV}
        env["CUDA_DEVICE_ORDER"] = "PCI_BUS_ID"
        for attempt in range(3):
            self.port = free_port()
            cmd = self.command()
            log.info("starting %s engine on GPU %s: %s", self.name, env.get("CUDA_VISIBLE_DEVICES"), " ".join(cmd))
            # Same process group as this worker (no setsid): the pool's group kill also ends the child.
            self.proc = subprocess.Popen(cmd, env=env, stdin=subprocess.DEVNULL, stdout=sys.stderr, stderr=sys.stderr)
            self.started_at = time.time()
            self.stopping = False
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                if self.proc.poll() is not None:
                    break
                try:
                    if self.request("GET", "/v1/models", timeout=2)[0] == 200:
                        return
                except OSError:
                    pass
                time.sleep(0.3)
            code = self.proc.poll()
            self.stop()
            if code is None:
                raise RuntimeError(f"sd-server ({self.name}) did not answer within {timeout:.0f} s")
            log.warning("sd-server (%s) exited with code %s while starting (attempt %d)", self.name, code, attempt + 1)
        raise RuntimeError(f"sd-server ({self.name}) exited while starting; see the worker log")

    def stop(self, grace: float = 10.0) -> None:
        self.stopping = True
        proc = self.proc
        if proc is not None and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=grace)
            except subprocess.TimeoutExpired:
                log.warning("sd-server (%s, pid %d) ignored SIGTERM; killing it", self.name, proc.pid)
                proc.kill()
                proc.wait(timeout=10)
        self.proc = None
        self.port = None
        self.started_at = None

    def generate(self, body: dict[str, Any], ctx, on_progress) -> tuple[bytes, dict[str, Any]]:
        """Run one native img_gen job; returns (PNG bytes, sd job info). Cancellable at every sampling step."""
        if not self.alive():
            raise JobError(f"The {self.name} image engine is not running", code="failed", retryable=True)
        status, job = self.request("POST", "/sdcpp/v1/img_gen", body)
        if status != 202:
            raise JobError(f"stable-diffusion.cpp refused the job: {job.get('error') or job}"[:500])
        job_id = job["id"]
        cancel_sent = False

        def cancel() -> None:
            nonlocal cancel_sent
            if not cancel_sent:
                cancel_sent = True
                try:
                    self.request("POST", f"/sdcpp/v1/jobs/{job_id}/cancel", timeout=5)
                except OSError:
                    pass
        ctx.on_cancel(cancel)
        while True:
            if not self.alive():
                raise JobError(f"sd-server ({self.name}) died during the job (see the worker log; GPU memory?)",
                               code="failed", retryable=True)
            try:
                status, job = self.request("GET", f"/sdcpp/v1/jobs/{job_id}", timeout=30)
            except OSError as exc:
                raise JobError(f"sd-server ({self.name}) stopped answering: {exc}", code="failed", retryable=True) from exc
            if status != 200:
                raise JobError(f"sd-server lost the job: HTTP {status} {job}"[:500], retryable=True)
            state = job.get("status")
            if state == "completed":
                images = (job.get("result") or {}).get("images") or []
                if not images:
                    raise JobError("stable-diffusion.cpp returned no image")
                return base64.b64decode(images[0]["b64_json"]), job
            if state == "cancelled":
                raise Cancelled()
            if state == "failed":
                error = job.get("error") or {}
                message = str(error.get("message") or error.get("code") or "generation failed")
                if "out of memory" in message.lower() or "oom" in message.lower():
                    raise OutOfMemory(f"GPU memory ran out: {message}"[:500])
                raise JobError(f"stable-diffusion.cpp: {message}"[:500])
            if ctx.cancelled:
                cancel()
            on_progress(job.get("progress") or {})
            time.sleep(0.25)


class SdCppImageWorker(flux.ImageWorker):
    supports_park = False
    unload_exits = False

    def __init__(self):
        super().__init__()
        self.engines = {name: Engine(name) for name in ENGINES}
        self.engine_lock = threading.Lock()  # one generation at a time across both engines; also guards engine starts
        self.watchdog_stop = threading.Event()
        self.watchdog: threading.Thread | None = None
        self.vram_cache: dict[str, Any] = {}
        self.vram_lock = threading.Lock()

    def add_arguments(self, parser) -> None:  # no --allow-any-gpu: nothing here checks the card
        pass

    # ------------------------------------------------------------------ helpers
    def child_pids(self) -> set[int]:
        return {e.proc.pid for e in self.engines.values() if e.alive()}

    def refresh_vram(self) -> dict[str, Any]:
        try:
            used, total = gpu_memory_mb()
            snap = {"engines_vram_mb": process_vram_mb(self.child_pids()), "gpu_used_mb": used, "gpu_total_mb": total,
                    "measured_at": round(time.time(), 1)}
        except (OSError, subprocess.SubprocessError, ValueError) as exc:
            snap = {"error": f"nvidia-smi: {type(exc).__name__}: {exc}"[:200]}
        with self.vram_lock:
            self.vram_cache = snap
        return snap

    def watch(self) -> None:
        """Refresh the VRAM figures for /health; end the worker (exit 1) when the fast engine dies, so the pool restarts it."""
        while not self.watchdog_stop.wait(5.0):
            fast = self.engines["fast"]
            if fast.proc is not None and fast.proc.poll() is not None and not fast.stopping:
                log.error("sd-server (fast) exited with code %s; ending this worker so the pool restarts it", fast.proc.returncode)
                for engine in self.engines.values():
                    engine.stop(grace=5)
                os._exit(1)
            self.refresh_vram()

    def ensure_engine(self, name: str, ctx=None) -> Engine:
        engine = self.engines[name]
        if not engine.alive():
            if ctx is not None:
                ctx.stage(f"starting {name} engine", 0.03)
            engine.start()
            if ctx is not None:
                ctx.stage("generating", 0.05)
        return engine

    # ------------------------------------------------------------------ model
    def load(self, options, report):
        try:
            return self._load(options, report)
        except BaseException:
            for engine in self.engines.values():  # a failed load leaves no sd-server behind
                engine.stop(grace=5)
            raise

    def _load(self, options, report):
        started = time.monotonic()
        report("starting sd-server (fast)", 0.1)
        with self.engine_lock:
            fast = self.ensure_engine("fast")
            # sd-server reads the weights on the first request: warm up so /load means "ready" and job 1 is fast.
            report("warming up (fast)", 0.4)
            status, job = fast.request("POST", "/sdcpp/v1/img_gen", {"prompt": "warm-up", "width": 512, "height": 512,
                                                                    "seed": 1, "sample_params": {"sample_steps": 1}})
            if status != 202:
                raise RuntimeError(f"warm-up refused: {job}")
            deadline = time.monotonic() + 300
            while time.monotonic() < deadline:
                state = fast.request("GET", f"/sdcpp/v1/jobs/{job['id']}")[1].get("status")
                if state == "completed":
                    break
                if state in ("failed", "cancelled") or not fast.alive():
                    raise RuntimeError(f"warm-up generation {state or 'died'}; see the worker log")
                time.sleep(0.3)
            else:
                raise RuntimeError("warm-up generation did not finish within 300 s")
            if options.get("quality") or os.environ.get("SDCPP_PRELOAD_QUALITY") == "1":
                report("starting sd-server (quality)", 0.8)
                self.ensure_engine("quality")
        self.watchdog_stop.clear()
        if self.watchdog is None or not self.watchdog.is_alive():
            self.watchdog = threading.Thread(target=self.watch, name="sdcpp-watchdog", daemon=True)
            self.watchdog.start()
        snap = self.refresh_vram()
        return {"engines": {n: e.alive() for n, e in self.engines.items()}, "start_s": round(time.monotonic() - started, 1),
                "vram_mb": snap.get("engines_vram_mb")}

    def unload(self) -> None:
        self.watchdog_stop.set()
        with self.engine_lock:
            for engine in self.engines.values():
                engine.stop()
        self.refresh_vram()

    def park(self) -> None:
        raise NotImplementedError("park is not supported; idle engines are offloaded to host RAM already")

    def shutdown(self) -> None:
        self.watchdog_stop.set()
        for engine in self.engines.values():
            engine.stop(grace=5)

    def health(self):
        with self.vram_lock:
            vram = dict(self.vram_cache)
        return {"backend": "stable-diffusion.cpp", "server_bin": SERVER_BIN,
                "engines": {name: {"model": e.cfg["title"], "running": e.alive(), "pid": e.proc.pid if e.alive() else None,
                                   "port": e.port, "max_side": e.cfg["max_side"],
                                   "uptime_s": round(time.time() - e.started_at, 1) if e.started_at else None}
                            for name, e in self.engines.items()},
                "vram": vram}

    # ------------------------------------------------------------------ validation
    def pick_engine(self, spec) -> str:
        if spec.get("model") in ("fast", "quality"):
            return spec["model"]
        return "quality" if spec["reference_images"] or spec["steps"] > FAST_MAX_STEPS else "fast"

    def check(self, op, spec):
        spec = super().check(op, spec)
        if op == "generate":
            engine = self.pick_engine(spec)
            if engine == "fast" and spec["reference_images"]:
                raise SpecError("Reference images need the quality model (FLUX klein); the fast model (SDXL-Turbo) "
                                "cannot edit. Leave model on auto or set it to quality.", field="model")
            missing = self.engines[engine].missing_files()
            if missing:
                what = "Reference-image edits" if spec["reference_images"] else f"The {engine} image model"
                raise SpecError(f"{what} need files that are not installed on this server: "
                                f"{', '.join(Path(m).name for m in missing)}", field="model", http_status=409)
        return spec

    # ------------------------------------------------------------------ jobs
    def op_generate(self, spec, ctx):
        from PIL import Image
        started = time.monotonic()
        name = self.pick_engine(spec)
        cfg = ENGINES[name]
        lo, hi = cfg["steps"]
        steps = max(lo, min(hi, spec["steps"]))
        seed = spec["seed"] if spec["seed"] is not None else random.randrange(2**31)
        width, height = spec["width"], spec["height"]
        cap = min(cfg["max_side"], EDIT_MAX_SIDE) if spec["reference_images"] else cfg["max_side"]
        rw, rh = render_size(width, height, cap, cfg["multiple"])
        ctx.stage("generating", 0.05)
        references = [self._reference(ctx, ref, i) for i, ref in enumerate(spec["reference_images"])]
        ref_b64 = []
        for image in references:
            image.thumbnail((REFERENCE_MAX_SIDE, REFERENCE_MAX_SIDE), Image.LANCZOS)
            buf = io.BytesIO()
            image.save(buf, "PNG")
            ref_b64.append(base64.b64encode(buf.getvalue()).decode("ascii"))
        seeds = [seed, *[int(v) for v in spec.get("batch_seeds") or []]]
        names = ["image.png", *[f"batch/{n}/image.png" for n in range(1, len(seeds))]]
        peak_mb = 0
        last_sample = 0.0
        results = []
        with self.engine_lock:
            ctx.check_cancelled()
            try:
                engine = self.ensure_engine(name, ctx)
            except RuntimeError as exc:
                raise JobError(f"The {name} image model could not start: {exc}", retryable=True) from exc
            pids = {engine.proc.pid}
            for index, (value, out_name) in enumerate(zip(seeds, names)):
                ctx.check_cancelled()
                body = {"prompt": spec["prompt"], "negative_prompt": "", "width": rw, "height": rh, "seed": value,
                        "batch_count": 1, "sample_params": {"sample_steps": steps}, "output_format": "png",
                        "embed_image_metadata": False}
                if ref_b64:
                    body["ref_images"] = ref_b64

                def on_progress(p, index=index):
                    nonlocal peak_mb, last_sample
                    if p.get("stage") == "sampling" and p.get("total"):
                        done = (index + min(1.0, (p.get("completed") or 0) / p["total"])) / len(seeds)
                        ctx.progress(round(0.1 + 0.85 * done, 3), step=p.get("completed"), steps=p["total"],
                                     **({"image": index + 1, "images": len(seeds)} if len(seeds) > 1 else {}))
                    if time.monotonic() - last_sample > 1.5:
                        last_sample = time.monotonic()
                        try:
                            peak_mb = max(peak_mb, process_vram_mb(pids))
                        except (OSError, subprocess.SubprocessError, ValueError):
                            pass
                raw, _job = engine.generate(body, ctx, on_progress)
                with Image.open(io.BytesIO(raw)) as picture:
                    picture.load()
                    picture = picture.convert("RGB")
                resized = picture.size != (width, height)
                if resized:
                    picture = picture.resize((width, height), Image.LANCZOS)
                target = ctx.path(out_name)
                tmp = target.with_name(".image.tmp.png")
                picture.save(tmp)
                tmp.replace(target)
                results.append((out_name, picture))
        for out_name, picture in results:
            ctx.add_output(out_name, "image", width=picture.width, height=picture.height)
        ctx.stage("complete", 1.0)
        variations = [{"seed": v, "file": n} for v, n in zip(seeds[1:], names[1:])]
        return {**({"batch": variations} if variations else {}),
                "model": cfg["model_id"], "prompt": spec["prompt"], "width": width, "height": height, "seed": seed,
                "steps": steps, "guidance_scale": 1.0, "kind": "edit" if references else "generate",
                "references": len(references), "peak_allocated_gib": round(peak_mb / 1024, 2),
                "elapsed_seconds": round(time.monotonic() - started, 1), "image_pixels": width * height,
                "engine": name, "render_width": rw, "render_height": rh, "resized": (rw, rh) != (width, height),
                "vram_used_mb": peak_mb}

    # ------------------------------------------------------------------ self-check
    def _cuda_check(self, gpus: int, required: bool) -> Check:
        try:
            rows = nvidia_smi(["--query-gpu=index,name,memory.total"], timeout=20)
            return Check("cuda", True, "nvidia-smi: " + "; ".join(" ".join(r) for r in rows), required)
        except Exception as exc:  # noqa: BLE001
            return Check("cuda", False, f"nvidia-smi: {type(exc).__name__}: {exc}"[:300], required)

    def self_check(self) -> list[Check]:
        ok = os.access(SERVER_BIN, os.X_OK)
        checks = [Check("sd-server", ok, SERVER_BIN if ok else f"{SERVER_BIN} is not executable")]
        for name, engine in self.engines.items():
            missing = engine.missing_files()
            checks.append(Check(f"engine:{name}", not missing, "files present" if not missing else "missing: " + ", ".join(missing),
                                required=name == "fast"))
        return checks


if __name__ == "__main__":
    main(SdCppImageWorker)
