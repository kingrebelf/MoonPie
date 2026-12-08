#!/usr/bin/env python3
"""Moon-Pie video worker, stable-diffusion.cpp engine: Wan2.1-T2V-1.3B (Q8_0 GGUF) on one Tesla M10.

    MOONPIE_WORKER_TOKEN=... CUDA_DEVICE_ORDER=PCI_BUS_ID CUDA_VISIBLE_DEVICES=3 \
        $MOONPIE_RUNTIME/envs/sdcpp-video-adapter/bin/python workers/video-sdcpp/worker.py --port <p>
    CUDA_VISIBLE_DEVICES=3 .../bin/python workers/video-sdcpp/worker.py --self-check

A stand-in for workers/video (Wan 2.2 VACE-Fun A14B on V100s) on a host whose GPUs are Maxwell M10s. Same manifest id
("video"), same `generate` job spec and the same result files / metadata keys for text to video, so the Studio video
page keeps working. Everything else (image to video, keyframes, references, Extend this clip, recast) is refused with
`invalid_spec` and a sentence that says why.

Like workers/openjev it wraps an external program: every job starts one `sd-cli -M vid_gen` process (there is nothing
worth keeping loaded: model load is ~1 s from the page cache and a job takes ~17 min), parses its step bar into
`stage` events, kills it on /cancel, then ffmpeg upscales the clip to the requested size and writes the poster and
the last frame. See README.md.
"""
from __future__ import annotations

import json
import logging
import os
import random
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

os.environ.setdefault("CUDA_DEVICE_ORDER", "PCI_BUS_ID")

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))

from moonpie_worker import Cancelled, Check, JobError, SpecError, Worker, main  # noqa: E402
from moonpie_worker import media  # noqa: E402
from moonpie_worker.errors import OutOfMemory  # noqa: E402

log = logging.getLogger("moonpie.worker.video-sdcpp")

MODEL_LABEL = "Wan 2.1 T2V 1.3B (stable-diffusion.cpp)"
FPS = 16
#: What the Studio asks for (apps/server/src/generators/kinds.ts VIDEO_SIZES, workers/video/video_spec.py SIZES).
SIZES = {
    "480p": {"16:9": (832, 480), "9:16": (480, 832), "1:1": (640, 640), "4:3": (720, 544), "3:4": (544, 720)},
    "720p": {"16:9": (1280, 720), "9:16": (720, 1280), "1:1": (960, 960), "4:3": (1088, 816), "3:4": (816, 1088)},
}
#: What an M10 renders: ~130k pixels (the benchmarked 480x272), the aspect kept, multiples of 16. Same for 480p and 720p.
M10_SIZES = {"16:9": (480, 272), "9:16": (272, 480), "1:1": (368, 368), "4:3": (416, 320), "3:4": (320, 416)}
#: The Studio's step counts are for the 4-step Lightning distill of the V100 worker; they mean "not set" here.
LIGHTNING_STEPS = {"fast": 4, "quality": 8}
SD_STEPS = {"fast": 10, "quality": 20}
#: The standard Wan 2.1 negative prompt (used when the job sends none; CFG is always on for this model).
WAN_NEGATIVE = ("色调艳丽，过曝，静态，细节模糊不清，字幕，风格，作品，画作，画面，静止，整体发灰，最差质量，低质量，JPEG压缩残留，"
                "丑陋的，残缺的，多余的手指，画得不好的手部，画得不好的脸部，畸形的，毁容的，形态畸形的肢体，手指融合，"
                "静止不动的画面，杂乱的背景，三条腿，背景人很多，倒着走")
UNSUPPORTED = ("This server's video engine (Wan 2.1 T2V 1.3B on stable-diffusion.cpp, Tesla M10) only makes video from "
               "text")

# sd-cli's step bar: "  |=====>    |  2/20 -  45.03s/it - ETA 13:34" (or "x.xxit/s" when fast), lines end in \r.
STEP_RE = re.compile(r"\|\s*(\d+)/(\d+)\s*-\s*([\d.]+)\s*(s/it|it/s)")
DONE_RE = re.compile(r"\]\s*(encode_prompt|sample|vae_decode) completed in ([\d.]+) s")


def _env_int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, "") or default)
    except ValueError:
        return default


def _env_float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, "") or default)
    except ValueError:
        return default


def num_frames_for(seconds: float) -> int:
    """The Studio's frame count (4k+1, 17..81), as workers/video/video_spec.py."""
    return max(17, min(81, int(round(seconds * FPS / 4)) * 4 + 1))


def frame_cap() -> int:
    cap = max(5, _env_int("SDCPP_VIDEO_MAX_FRAMES", 33))
    return (cap - 1) // 4 * 4 + 1  # Wan's VAE needs 4k+1 frames


def plan(spec: dict[str, Any]) -> dict[str, Any]:
    """Everything derived from a generate spec: requested size/length, what the M10 renders, steps and CFG."""
    aspect = spec.get("aspect") or "auto"
    if aspect == "auto":
        aspect = "16:9"  # the legacy rule without pictures
    resolution = spec.get("resolution") or "480p"
    req_w, req_h = SIZES[resolution][aspect]
    render_w, render_h = M10_SIZES[aspect]
    req_frames = num_frames_for(float(spec.get("seconds", 5.0)))
    frames = min(req_frames, frame_cap())
    quality = spec.get("quality") or "quality"
    req_steps = spec.get("steps")
    if req_steps in (None, 0, LIGHTNING_STEPS[quality]):
        steps = max(1, _env_int(f"SDCPP_VIDEO_STEPS_{quality.upper()}", SD_STEPS[quality]))
    else:
        steps = int(req_steps)
    req_guidance = float(spec.get("guidance", 1.0))
    cfg = _env_float("SDCPP_VIDEO_CFG", 6.0) if req_guidance <= 1.0 else req_guidance
    upscale = os.environ.get("SDCPP_VIDEO_UPSCALE", "1") not in ("0", "false", "no", "")
    out_w, out_h = (req_w, req_h) if upscale else (render_w, render_h)
    return {"aspect": aspect, "resolution": resolution, "requested_width": req_w, "requested_height": req_h,
            "render_width": render_w, "render_height": render_h, "width": out_w, "height": out_h,
            "upscaled": upscale and (out_w, out_h) != (render_w, render_h),
            "requested_num_frames": req_frames, "requested_seconds": round(req_frames / FPS, 2),
            "num_frames": frames, "seconds": round(frames / FPS, 2), "frames_capped": frames < req_frames,
            "quality": quality, "requested_steps": req_steps, "steps": steps,
            "requested_guidance": req_guidance, "guidance": cfg,
            "flow_shift": _env_float("SDCPP_VIDEO_FLOW_SHIFT", 3.0), "sampler": "euler"}


def unsupported_reason(op: str, spec: Any) -> tuple[str, str] | None:
    """(field, message) when a job asks for something this engine cannot do."""
    if op == "recast":
        return "op", (f"{UNSUPPORTED}: recast (character swap) needs the Wan 2.2 VACE video worker, which this server "
                      "cannot run")
    if not isinstance(spec, dict):
        return None
    if spec.get("image") not in (None, ""):
        return "image", f"{UNSUPPORTED}: image to video (a start picture) is not available here. Send a prompt only."
    if spec.get("keyframes"):
        return "keyframes", (f"{UNSUPPORTED}: keyframes (and 'Extend this clip', which sends the last frames as "
                             "keyframes) are not available here. Send a prompt only.")
    if spec.get("references"):
        return "references", f"{UNSUPPORTED}: reference pictures are not available here. Send a prompt only."
    return None


def ffmpeg_bin(name: str) -> str:
    return os.environ.get(f"SDCPP_VIDEO_{name.upper()}") or shutil.which(name) or f"/usr/bin/{name}"


class SdCppVideoWorker(Worker):

    def __init__(self):
        super().__init__()
        self.bin = Path(os.environ.get("SDCPP_BIN", "/data/stable-diffusion.cpp/build/bin/sd-cli"))
        mdir = Path(os.environ.get("SDCPP_VIDEO_MODEL_DIR", "/data/bench-m10/models/video"))
        self.files = {
            "diffusion": mdir / os.environ.get("SDCPP_VIDEO_DIFFUSION", "Wan2.1-T2V-1.3B-Q8_0.gguf"),
            "vae": mdir / os.environ.get("SDCPP_VIDEO_VAE", "wan_2.1_vae.safetensors"),
            "t5": mdir / os.environ.get("SDCPP_VIDEO_T5", "umt5-xxl-encoder-Q8_0.gguf"),
        }
        self.gpu = (os.environ.get("CUDA_VISIBLE_DEVICES") or "").split(",")[0].strip()
        self.child: subprocess.Popen | None = None
        self.child_lock = threading.Lock()
        self.vram_now: int | None = None
        self.vram_peak: int | None = None
        self.loaded_at: float | None = None

    # ------------------------------------------------------------------ helpers
    def missing(self) -> list[str]:
        out = [str(p) for p in [self.bin, *self.files.values()] if not p.is_file()]
        if not os.access(self.bin, os.X_OK) and self.bin.is_file():
            out.append(f"{self.bin} (not executable)")
        return out

    def command(self, p: dict[str, Any], prompt: str, negative: str, seed: int, out: Path) -> list[str]:
        cmd = [str(self.bin), "-M", "vid_gen",
               "--diffusion-model", str(self.files["diffusion"]), "--vae", str(self.files["vae"]),
               "--t5xxl", str(self.files["t5"]), "--backend", "te=cpu",
               "-p", prompt, "-n", negative, "--cfg-scale", f"{p['guidance']:g}",
               "--sampling-method", p["sampler"], "--flow-shift", f"{p['flow_shift']:g}",
               "-W", str(p["render_width"]), "-H", str(p["render_height"]), "--video-frames", str(p["num_frames"]),
               "--steps", str(p["steps"]), "--fps", str(FPS), "-s", str(seed), "-o", str(out)]
        threads = os.environ.get("SDCPP_VIDEO_THREADS")
        if threads:
            cmd += ["-t", threads]
        setpriv = shutil.which("setpriv")
        stdbuf = shutil.which("stdbuf")
        # PR_SET_PDEATHSIG through setpriv: if this worker dies, so does the job. stdbuf -o0: sd-cli's stdout is a
        # pipe, so without it the step bar (\r-terminated) arrives in 4 KB lumps. Both exec, so the pid is sd-cli's.
        return (([setpriv, "--pdeathsig", "KILL", "--"] if setpriv else [])
                + ([stdbuf, "-o0", "-e0"] if stdbuf else []) + cmd)

    def kill_child(self, reason: str, child: subprocess.Popen | None = None) -> None:
        if child is None:
            with self.child_lock:
                child = self.child
        if child is None or child.poll() is not None:
            return
        log.info("stopping sd-cli pid %d (%s)", child.pid, reason)
        try:
            child.send_signal(signal.SIGTERM)
            child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            child.kill()
        except OSError:
            pass

    def gpu_used_mb(self, pid: int | None = None) -> int | None:
        """nvidia-smi: memory of `pid` on any GPU, or total used on this worker's GPU."""
        try:
            if pid is not None:
                r = subprocess.run(["nvidia-smi", "--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"],
                                   capture_output=True, text=True, timeout=10)
                for line in r.stdout.splitlines():
                    parts = [x.strip() for x in line.split(",")]
                    if len(parts) == 2 and parts[0] == str(pid):
                        return int(parts[1])
                return 0
            if not self.gpu:
                return None
            r = subprocess.run(["nvidia-smi", "-i", self.gpu, "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
                               capture_output=True, text=True, timeout=10)
            return int(r.stdout.strip().splitlines()[0])
        except (OSError, ValueError, IndexError, subprocess.TimeoutExpired):
            return None

    def _ffmpeg(self, args: list[str], what: str, timeout: float = 600) -> None:
        cmd = media.guard([ffmpeg_bin("ffmpeg"), "-y", "-v", "error", "-nostdin", *args])
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, env=media.child_env())
        if r.returncode != 0:
            last = (r.stderr or "").strip().splitlines()
            raise JobError(f"{what} failed: {last[-1] if last else f'ffmpeg exit {r.returncode}'}"[:400])

    def probe(self, path: Path) -> dict[str, Any]:
        cmd = media.guard([ffmpeg_bin("ffprobe"), "-v", "error", "-f", "mov", "-count_frames", "-select_streams", "v:0",
                           "-show_entries", "stream=nb_read_frames,width,height:format=duration", "-of", "json", str(path)])
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=120, env=media.child_env())
        data = json.loads(r.stdout or "{}")
        stream = (data.get("streams") or [{}])[0]
        return {"frames": int(stream.get("nb_read_frames") or 0), "width": int(stream.get("width") or 0),
                "height": int(stream.get("height") or 0),
                "duration": round(float((data.get("format") or {}).get("duration") or 0.0), 2)}

    # ------------------------------------------------------------------ lifecycle
    def load(self, options: dict[str, Any], report) -> dict[str, Any]:
        """Nothing stays loaded: sd-cli loads the model per job (~1 s from the page cache). Only checks the files."""
        report("checking files", 0.5)
        missing = self.missing()
        if missing:
            raise RuntimeError("stable-diffusion.cpp or the Wan 2.1 model files are missing: " + ", ".join(missing))
        for name in ("ffmpeg", "ffprobe"):
            if not Path(ffmpeg_bin(name)).is_file():
                raise RuntimeError(f"{name} is not installed (needed for the MP4, poster and last frame)")
        self.loaded_at = time.time()
        return {"engine": "stable-diffusion.cpp", "binary": str(self.bin), "per_job_process": True,
                "gpu": self.gpu or None}

    def unload(self) -> None:
        self.kill_child("unload")
        self.loaded_at = None

    def shutdown(self) -> None:
        self.kill_child("shutdown")

    # ------------------------------------------------------------------ health / self-check
    def health(self) -> dict[str, Any]:
        child = self.child
        running = child is not None and child.poll() is None
        return {"engine": "stable-diffusion.cpp", "binary": str(self.bin), "model": self.files["diffusion"].name,
                "gpu": self.gpu or None, "sd_cli_pid": child.pid if running else None,
                "vram_used_mb": self.vram_now if running else 0, "last_job_peak_vram_mb": self.vram_peak,
                "max_frames": frame_cap(), "render_sizes": {k: f"{w}x{h}" for k, (w, h) in M10_SIZES.items()},
                "upscale": os.environ.get("SDCPP_VIDEO_UPSCALE", "1") not in ("0", "false", "no", ""),
                "supports": ["text"], "unsupported": ["image", "keyframes", "references", "extend", "recast"]}

    def _cuda_check(self, gpus: int, required: bool) -> Check:
        """No torch here: ask nvidia-smi about the visible GPU instead."""
        visible = os.environ.get("CUDA_VISIBLE_DEVICES", "")
        if not visible:
            return Check("cuda", False, "CUDA_VISIBLE_DEVICES is empty", required)
        try:
            r = subprocess.run(["nvidia-smi", "-i", visible.split(",")[0], "--query-gpu=name,memory.total,memory.used",
                                "--format=csv,noheader"], capture_output=True, text=True, timeout=20)
            ok = r.returncode == 0 and bool(r.stdout.strip())
            return Check("cuda", ok, (r.stdout.strip() or r.stderr.strip())[:300], required)
        except OSError as exc:
            return Check("cuda", False, f"nvidia-smi: {exc}", required)

    def self_check(self) -> list[Check]:
        missing = self.missing()
        checks = [Check("sd-cli+models", not missing, "missing: " + ", ".join(missing) if missing else str(self.bin))]
        for name in ("ffmpeg", "ffprobe"):
            path = Path(ffmpeg_bin(name))
            checks.append(Check(name, path.is_file(), str(path)))
        if os.environ.get("CUDA_DEVICE_ORDER") != "PCI_BUS_ID":
            checks.append(Check("cuda-device-order", False, "CUDA_DEVICE_ORDER should be PCI_BUS_ID", required=False))
        return checks

    # ------------------------------------------------------------------ jobs
    def validate(self, op: str, spec: Any) -> dict[str, Any]:
        # Before the schema, so the refusal names the feature instead of "keyframes: at most 0 items".
        reason = unsupported_reason(op, spec)
        if reason:
            raise SpecError(reason[1], field=reason[0])
        return super().validate(op, spec)

    def run(self, job, ctx) -> dict[str, Any]:
        t0 = time.time()
        spec = job.spec
        reason = unsupported_reason(getattr(job, "op", "generate"), spec)
        if reason:
            raise SpecError(reason[1], field=reason[0])
        ctx.emit("stage", stage="preparing", progress=0.03)
        p = plan(spec)
        prompt = spec["prompt"].strip()
        negative = (spec.get("negative_prompt") or "").strip()
        negative_used = negative or WAN_NEGATIVE
        seed = spec["seed"] if spec.get("seed") is not None else random.randrange(2**31)
        work = ctx.path("work/.keep").parent
        native = work / "sdcpp.mp4"
        cmd = self.command(p, prompt, negative_used, seed, native)
        env = media.child_env({"CUDA_DEVICE_ORDER": "PCI_BUS_ID"})
        log.info("job %s: %dx%d x %d frames, %d steps, cfg %g, seed %d on GPU %s (requested %dx%d x %d)", job.id,
                 p["render_width"], p["render_height"], p["num_frames"], p["steps"], p["guidance"], seed, self.gpu,
                 p["requested_width"], p["requested_height"], p["requested_num_frames"])
        tail: list[str] = []
        errors: list[str] = []
        self.vram_peak = 0
        timeout = _env_float("SDCPP_VIDEO_TIMEOUT_S", 7200)
        ctx.check_cancelled()
        with self.child_lock:
            self.child = subprocess.Popen(cmd, cwd=str(work), env=env, stdin=subprocess.DEVNULL,
                                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, bufsize=0)
            child = self.child
        ctx.on_cancel(lambda: threading.Thread(target=self.kill_child, args=("cancelled", child), daemon=True).start())
        stop = threading.Event()

        def sample_vram() -> None:
            while not stop.wait(3.0):
                used = self.gpu_used_mb(child.pid)
                if used is not None:
                    self.vram_now = used
                    self.vram_peak = max(self.vram_peak or 0, used)

        def watchdog() -> None:
            if not stop.wait(timeout):
                log.error("job %s: sd-cli ran longer than %.0f s; killing it", job.id, timeout)
                errors.append(f"timed out after {timeout:.0f} s")
                self.kill_child("timeout", child)

        threading.Thread(target=sample_vram, daemon=True, name="vram-sampler").start()
        threading.Thread(target=watchdog, daemon=True, name="sdcpp-watchdog").start()
        ctx.emit("stage", stage="encoding prompt", progress=0.04)
        phase, last_step, encodes = "encode", -1, 0
        buf = b""
        try:
            assert child.stdout is not None
            while True:
                chunk = child.stdout.read(4096)
                if not chunk:
                    break
                buf += chunk
                parts = re.split(rb"[\r\n]", buf)
                buf = parts.pop()
                for raw in parts:
                    line = raw.decode("utf-8", "replace").replace("\x1b[K", "").rstrip()
                    if not line.strip():
                        continue
                    m = STEP_RE.search(line)
                    if m and phase == "sample":
                        step, steps, rate, unit = int(m.group(1)), int(m.group(2)), float(m.group(3)), m.group(4)
                        if step != last_step:
                            last_step = step
                            s_per_it = rate if unit == "s/it" else (1.0 / rate if rate else 0.0)
                            ctx.emit("stage", stage=f"denoising step {step} of {steps}",
                                     progress=round(0.05 + 0.85 * step / steps, 4), step=step, steps=steps,
                                     s_per_step=round(s_per_it, 2), eta_s=round((steps - step) * s_per_it))
                        continue
                    if m:
                        continue  # tensor-loading bars
                    tail.append(line)
                    del tail[:-40]
                    if line.startswith("[E]"):
                        errors.append(line)
                        del errors[:-10]
                    if "sampling started" in line:
                        phase = "sample"
                        ctx.emit("stage", stage=f"denoising step 0 of {p['steps']}", progress=0.05, step=0,
                                 steps=p["steps"])
                    done = DONE_RE.search(line)
                    if done:
                        name, secs = done.group(1), float(done.group(2))
                        if name == "encode_prompt":
                            encodes += 1
                        ctx.add_timing({"encode_prompt": "encode prompt (cpu)" if encodes == 1 else "encode negative prompt (cpu)",
                                        "sample": "sampling", "vae_decode": "vae decode"}[name], secs)
                        if name == "sample":
                            phase = "decode"
                            ctx.emit("stage", stage="decoding video", progress=0.9)
                    if line.startswith("[I]") or line.startswith("[W]") or line.startswith("[E]"):
                        log.info("sd-cli: %s", line[:400])
            code = child.wait()
        finally:
            stop.set()
            if child.poll() is None:
                self.kill_child("job ended", child)
            with self.child_lock:
                self.child = None
            self.vram_now = 0
        ctx.add_timing("sd-cli total", time.time() - t0)
        if ctx.cancelled:
            raise Cancelled()
        if code != 0 or not native.is_file():
            text = " | ".join(errors[-3:] or tail[-3:])[:600]
            log.error("job %s: sd-cli exited with %s; last lines:\n%s", job.id, code, "\n".join(tail[-20:]))
            if "out of memory" in text.lower() or "cudaMalloc" in text:
                raise OutOfMemory(f"The M10 ran out of GPU memory for this size/length ({text[:200]})")
            raise JobError(f"stable-diffusion.cpp failed (exit {code}): {text or 'no output file'}", code="failed")

        # --- MP4 at the requested size, poster, last frame
        ctx.check_cancelled()
        ctx.emit("stage", stage="encoding video", progress=0.95)
        te = time.time()
        video = ctx.path("video.mp4")
        tmp = ctx.path("video.tmp.mp4")
        vf = (f"scale={p['width']}:{p['height']}:flags=lanczos,setsar=1,format=yuv420p" if p["upscaled"]
              else "setsar=1,format=yuv420p")
        self._ffmpeg(["-f", "mov", "-i", str(native), "-vf", vf, "-r", str(FPS), "-c:v", "libx264", "-preset", "medium",
                      "-crf", "17", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", "-f", "mp4", str(tmp)],
                     "Writing the MP4")
        tmp.replace(video)
        self._ffmpeg(["-f", "mov", "-i", str(video), "-frames:v", "1", "-q:v", "2", str(ctx.path("poster.jpg"))],
                     "Writing the poster")
        info = self.probe(video)
        last_index = max(0, info["frames"] - 1)
        self._ffmpeg(["-f", "mov", "-i", str(video), "-vf", f"select=eq(n\\,{last_index})", "-frames:v", "1",
                      "-fps_mode", "passthrough", str(ctx.path("last.png"))], "Writing the last frame")
        ctx.add_timing("mp4 export", time.time() - te)
        shutil.rmtree(work, ignore_errors=True)
        if info["frames"] <= 0:
            raise JobError("The MP4 has no frames", code="failed")

        ctx.add_output("video.mp4", "video", width=info["width"], height=info["height"], fps=FPS,
                       frames=info["frames"], duration=info["duration"])
        ctx.add_output("poster.jpg", "poster")
        ctx.add_output("last.png", "last_frame")
        ctx.emit("stage", stage="complete", progress=1.0)
        return {"mode": "text", "width": info["width"], "height": info["height"], "aspect": p["aspect"],
                "resolution": p["resolution"], "num_frames": p["num_frames"], "fps": FPS, "seconds": p["seconds"],
                "quality": p["quality"], "steps": p["steps"], "guidance": p["guidance"],
                "conditioning_scale": spec.get("conditioning_scale", 1.0), "seed": seed, "prompt": prompt,
                "negative_prompt": negative, "frames": info["frames"], "duration": info["duration"],
                "elapsed_seconds": round(time.time() - t0, 1), "peak_vram_mib": self.vram_peak,
                "model": MODEL_LABEL, "gpus": [self.gpu] if self.gpu else [], "world": 1, "inputs": [],
                "engine": "stable-diffusion.cpp", "render_width": p["render_width"],
                "render_height": p["render_height"], "upscaled": p["upscaled"],
                "requested_width": p["requested_width"], "requested_height": p["requested_height"],
                "requested_num_frames": p["requested_num_frames"], "requested_seconds": p["requested_seconds"],
                "requested_steps": p["requested_steps"], "requested_guidance": p["requested_guidance"],
                "frames_capped": p["frames_capped"], "negative_prompt_used": negative_used,
                "sampler": p["sampler"], "flow_shift": p["flow_shift"]}


if __name__ == "__main__":
    main(SdCppVideoWorker)
