#!/usr/bin/env python3
"""Moon-Pie video worker: Wan 2.2 VACE-Fun A14B (Lightning 4-step LoRA fused) on one V100, a pair or four.

    MOONPIE_WORKER_TOKEN=... CUDA_VISIBLE_DEVICES=2,1 python workers/video/worker.py --port 9430 [--load]
    CUDA_VISIBLE_DEVICES=2 python workers/video/worker.py --self-check

Ported from ai3d/video/video_worker.py (model side, in video_engine.py) and ai3d/video/video_api.py (the request
rules, in video_spec.py). See README.md for what changed.

Pair mode (PROTOCOL.md section 7): the scheduler starts ONE process with CUDA_VISIBLE_DEVICES="<primary>,<partner>".
The lines right below split that before anything can import torch: this process (rank 0) keeps only the primary; on
/load it starts rank 1 (this same script with the hidden `--rank 1` flags) on the partner, in the same process group
and without an HTTP port. One visible GPU = solo mode. Four visible GPUs = four ranks (rank 0 starts ranks 1, 2 and
3 the same way); three are treated as a pair (the first two).
"""
from __future__ import annotations

import os
import sys

_RANK_MODE = "--rank" in sys.argv[1:]
_VISIBLE = [g.strip() for g in os.environ.get("CUDA_VISIBLE_DEVICES", "").split(",") if g.strip()]
if not _RANK_MODE and len(_VISIBLE) > 1:
    os.environ["CUDA_VISIBLE_DEVICES"] = _VISIBLE[0]  # rank 0 = the primary; always cuda:0 inside the process
os.environ.setdefault("CUDA_DEVICE_ORDER", "PCI_BUS_ID")
os.environ.setdefault("TORCHDYNAMO_DISABLE", "1")
os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")

import argparse  # noqa: E402
import logging  # noqa: E402
import random  # noqa: E402
import subprocess  # noqa: E402
import threading  # noqa: E402
import time  # noqa: E402
import traceback  # noqa: E402
from pathlib import Path  # noqa: E402
from typing import Any  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from moonpie_worker import Cancelled, Check, JobError, Worker, main, sysutil  # noqa: E402
from moonpie_worker.errors import OutOfMemory  # noqa: E402

import recast_inputs  # noqa: E402
import video_engine as engine  # noqa: E402
import video_spec as vspec  # noqa: E402

log = logging.getLogger("moonpie.worker.video")
MAX_RANKS = 4
RANK_COUNTS = (1, 2, 4)  # worlds the worker runs: solo, the pair, four ranks (both PCIe pairs)


def ranks_for(visible: list[str], limit: int | None = None) -> list[str]:
    """The GPUs this worker uses out of CUDA_VISIBLE_DEVICES: the largest of 1, 2 or 4 that fits (and `limit`,
    env VIDEO_MAX_RANKS). Three GPUs run as a pair: a third rank would split neither the heads nor most token counts."""
    limit = MAX_RANKS if limit is None else max(1, int(limit))
    count = max((n for n in RANK_COUNTS if n <= min(len(visible), limit)), default=1)
    return list(visible[:count]) or ["0"]


def _rank_limit() -> int:
    try:
        return int(os.environ.get("VIDEO_MAX_RANKS", MAX_RANKS))
    except ValueError:
        return MAX_RANKS


def mode_name(world: int) -> str:
    return "solo" if world <= 1 else "pair" if world == 2 else f"{world} GPUs"


class VideoWorker(Worker):
    hard_exit = True     # unpinning ~55 GB tensor by tensor took ~3 min: leave with os._exit, the kernel frees it all
    unload_exits = True  # pinned host memory, /dev/shm experts and rank 1 are only released by ending the process

    def __init__(self):
        super().__init__()
        self.gpus: list[str] = ranks_for(_VISIBLE, _rank_limit())
        self.ranks: list[subprocess.Popen] = []   # ranks 1..N-1, in rank order
        self.rank1: subprocess.Popen | None = None
        self.rank_log: str | None = None
        self.stage_log: Path | None = None
        self._stopping = False
        self._dead: str | None = None   # set once this process can no longer load or run (restart it)
        self._ctx = None                # context of the running job (capacity is 1)

    # ------------------------------------------------------------------ flags
    def add_arguments(self, parser) -> None:
        parser.add_argument("--rank-port", type=int, default=None,
                            help="ignored (pair mode rendezvous through a private file now, no port); kept so old "
                                 "command lines still parse")
        parser.add_argument("--rank-log", default=None, help="file for rank 1's log (default: this process's stderr)")
        parser.add_argument("--stage-log", default=os.environ.get("VIDEO_STAGE_LOG") or None,
                            help="append one JSON line of stage times per finished job to this file "
                                 "(legacy state/video-stage-times.jsonl format; default: env VIDEO_STAGE_LOG, else off)")

    def configure(self, args) -> None:
        if len(_VISIBLE) > len(self.gpus):
            log.warning("CUDA_VISIBLE_DEVICES lists %d GPUs; the video worker uses the first %d (%s)",
                        len(_VISIBLE), len(self.gpus), ",".join(self.gpus))
        if not _VISIBLE and args.gpu:
            self.gpus = [g.strip() for g in str(args.gpu).split(",") if g.strip()][:1] or ["0"]
        engine.configure(0, self.gpus)
        self.rank_log = args.rank_log
        self.stage_log = Path(args.stage_log) if args.stage_log else None
        if not os.environ.get("MOONPIE_GPU"):
            os.environ["MOONPIE_GPU"] = ",".join(self.gpus)  # /health gpu.physical names the whole pair

    # ------------------------------------------------------------------ load / unload
    def load(self, options: dict[str, Any], report) -> dict[str, Any]:
        if self._dead:
            raise RuntimeError(f"This video worker cannot load again ({self._dead}); stop the process and start a new one")
        install = engine.install_state()
        if not install["installed"]:
            # Nothing was allocated yet: this failure is not terminal, /load can be retried once the files exist.
            raise RuntimeError(f"The video model is still being installed ({install['files_present']} of "
                               f"{install['files_needed']} weight files present). Try again later.")
        try:
            # If host RAM ever runs out, the kernel should end this video job, not FLUX or the Strata LLM.
            sysutil.set_oom_score_adj(1000)
            engine.clear_stale_shm()
            log.info("loading on GPU(s) %s (%s mode), MemAvailable %d MiB", ",".join(self.gpus),
                     mode_name(engine.WORLD), sysutil.mem_available_mb())
            if engine.WORLD > 1:
                engine.configure(0, self.gpus, engine.new_rendezvous(), engine.SHM_TAG)
                for rank in range(1, engine.WORLD):
                    self._spawn_rank(rank)
            engine.load(report)
        except BaseException as exc:
            # Pinned blocks, the distributed group and rank 1 cannot be rebuilt inside this process.
            self._dead = f"model load failed: {type(exc).__name__}: {exc}"[:300]
            engine.state.update(state="failed", error=f"{type(exc).__name__}: {exc}"[:500])
            self._stop_rank1()
            engine.remove_rendezvous(engine.RENDEZVOUS)
            engine.cleanup_own_shm()  # do not leave a 17 GB staged expert in /dev/shm
            raise
        return {"gpus": list(engine.GPUS), "world": engine.WORLD, "storage": engine.STORAGE,
                "lightning": engine.state["lora"]}

    def unload(self) -> None:
        """Never reached through /unload (unload_exits: every mode ends the process). Nothing can be released here."""

    def shutdown(self) -> None:
        self._stop_rank1()
        engine.cleanup_own_shm()
        engine.remove_rendezvous(engine.RENDEZVOUS)

    # ------------------------------------------------------------------ ranks 1..N-1
    def _spawn_rank1(self) -> None:
        self._spawn_rank(1)

    def _spawn_rank(self, rank: int) -> None:
        """Start rank `rank` on its GPU: same process group (a killpg stops all), no preexec_fn (vfork).

        It is started from the watchdog thread, which lives as long as this process: PR_SET_PDEATHSIG fires when the
        THREAD that forked the child exits."""
        started = threading.Event()
        box: dict[str, Any] = {}
        gpu = self.gpus[rank]
        env = engine.loopback_env(dict(os.environ, CUDA_VISIBLE_DEVICES=gpu))
        env.pop("MOONPIE_WORKER_TOKEN", None)  # the other ranks serve nothing
        env.pop("MOONPIE_GPU", None)
        cmd = [sys.executable, str(Path(__file__).resolve()), "--rank", str(rank), "--rank-rdv", engine.RENDEZVOUS,
               "--rank-gpus", ",".join(self.gpus), "--rank-tag", engine.SHM_TAG]

        def watchdog() -> None:
            try:
                out = open(self.rank_log, "ab", buffering=0) if self.rank_log else None
                box["proc"] = subprocess.Popen(cmd, cwd=str(Path(__file__).resolve().parent), env=env,
                                               stdin=subprocess.DEVNULL, stdout=out, stderr=out)
            except BaseException as exc:  # noqa: BLE001
                box["error"] = exc
            finally:
                started.set()
            proc = box.get("proc")
            if proc is None:
                return
            while True:
                time.sleep(3)
                if proc.poll() is not None:
                    if self._stopping:
                        return
                    if self._dead and "exited" in self._dead:
                        return  # another rank's watchdog is already taking the worker down
                    message = f"rank {rank} on GPU {gpu} exited ({proc.returncode})"
                    log.error("%s; stopping this worker so the scheduler restarts every rank", message)
                    self._dead = message
                    engine.state.update(state="failed", error=message)
                    ctx = self._ctx
                    if ctx is not None:  # the job thread is most likely stuck in a collective: answer for it
                        ctx.emit("error", ok=False, code="worker_fatal", retryable=True,
                                 message=f"The video worker lost {'its second GPU' if engine.WORLD == 2 else 'one of its GPUs'} ({message}); the job must be retried")
                    time.sleep(8)  # let the scheduler read the failed job / health first
                    sysutil.hard_exit(1)

        threading.Thread(target=watchdog, daemon=True, name=f"rank{rank}-watchdog").start()
        started.wait()
        if "error" in box:
            raise RuntimeError(f"could not start rank {rank}: {box['error']}")
        self.ranks.append(box["proc"])
        if rank == 1:
            self.rank1 = box["proc"]
        log.info("started rank %d (pid %d) on GPU %s, rendezvous %s", rank, box["proc"].pid, gpu, engine.RENDEZVOUS)

    def _stop_rank1(self) -> None:
        """Stop every other rank (the name is from the pair-only days)."""
        self._stopping = True
        procs = [proc for proc in self.ranks if proc.poll() is None]
        for proc in procs:
            try:
                proc.terminate()  # a rank leaves with os._exit(0) on SIGTERM
            except OSError:
                pass
        for proc in procs:
            try:
                proc.wait(timeout=5)
            except Exception:  # noqa: BLE001
                try:
                    proc.kill()
                except OSError:
                    pass

    # ------------------------------------------------------------------ health / self-check
    def health(self) -> dict[str, Any]:
        details = engine.health()
        details["mode"] = mode_name(engine.WORLD)
        details["rank1_pid"] = self.rank1.pid if self.rank1 is not None and self.rank1.poll() is None else None
        details["rank_pids"] = [proc.pid if proc.poll() is None else None for proc in self.ranks]
        if self._dead:
            details["error"] = self._dead
            details["restart_required"] = True
        return details

    def self_check(self) -> list[Check]:
        checks = []
        install = engine.install_state()
        detail = f"{install['files_present']} of {install['files_needed']} weight files present"
        if install["missing"]:
            detail += "; missing: " + ", ".join(install["missing"][:6])
        checks.append(Check("weights", install["installed"], detail))
        for sub in ("transformer", "transformer_2"):
            cache = engine.CACHE_DIR / f"{sub}-lightning-fp8.safetensors"
            checks.append(Check(f"fp8-cache:{sub}", cache.is_file(),
                                f"{cache} ({cache.stat().st_size} bytes)" if cache.is_file()
                                else f"{cache} missing: the first /load builds it from the originals (slow, one time)",
                                required=False))
        checks.append(Check("gpus", True, f"CUDA_VISIBLE_DEVICES lists {len(_VISIBLE)} GPU(s): "
                            + (f"{len(self.gpus)} ranks on {', '.join(self.gpus)}" if len(self.gpus) > 2
                               else f"pair mode, primary {self.gpus[0]} + partner {self.gpus[1]}" if len(self.gpus) > 1
                               else f"solo mode on {self.gpus[0]}"), required=False))
        try:
            import imageio_ffmpeg
            checks.append(Check("ffmpeg", True, imageio_ffmpeg.get_ffmpeg_exe()))
        except Exception as exc:  # noqa: BLE001
            checks.append(Check("ffmpeg", False, f"{type(exc).__name__}: {exc}"[:200]))
        try:
            st = os.statvfs(sysutil.SHM_DIR)
            free = st.f_bavail * st.f_frsize >> 20
            checks.append(Check("shm", free >= 36000, f"/dev/shm has {free} MiB free; both staged experts need ~33700 MiB",
                                required=False))
        except OSError as exc:
            checks.append(Check("shm", False, str(exc), required=False))
        avail = sysutil.mem_available_mb()
        need = int(self.manifest.get("host_ram_mb", 62000))
        checks.append(Check("host-ram", avail >= need, f"MemAvailable {avail} MiB; a video worker needs {need} MiB "
                            "(checked by the scheduler before every start)", required=False))
        checks.append(Check("encode-cache", engine.ENCODE_DIR.is_dir(), str(engine.ENCODE_DIR), required=False))
        return checks

    # ------------------------------------------------------------------ jobs
    def check(self, op: str, spec: dict[str, Any]) -> dict[str, Any]:
        if op == "recast":
            recast_inputs.precheck(spec)
            return spec
        vspec.precheck(spec)
        return spec

    def _image(self, ref: Any, label: str, ctx):
        if vspec.is_path_ref(ref):
            return vspec.open_image(ctx.read_blob(ref, vspec.MAX_IMAGE_BYTES, label), label)
        return vspec.load_inline(ref, label)

    def run(self, job, ctx) -> dict[str, Any]:
        spec = job.spec
        t0 = time.time()
        if self._dead:
            raise JobError(f"The video worker must be restarted ({self._dead})", code="worker_fatal", retryable=True, fatal=True)
        ctx.emit("stage", stage="preparing", progress=0.03)
        if getattr(job, "op", None) == "recast":
            return self._run_recast(job, ctx, t0)

        # --- what video_api.create_video did: decode, derive the size / length / mode, store the inputs
        keys, refs = vspec.entries(spec)
        images = [(self._image(ref, label, ctx), pos) for ref, pos, label in keys]
        ref_images = [(self._image(ref, label, ctx), role) for ref, role, label in refs]
        derived = vspec.derive(spec, images, ref_images)
        num_frames = derived["num_frames"]
        seed = spec["seed"] if spec.get("seed") is not None else random.randrange(2**31)
        kf: dict[int, str] = {}
        saved: list[tuple[str, dict[str, Any]]] = []
        for i, (img, position) in enumerate(images):
            name = f"inputs/keyframe-{i}.png"
            img.convert("RGB").save(ctx.path(name))
            index = vspec.frame_index(position, num_frames)
            kf[index] = name  # two keyframes on the same frame: the later one wins, as before
            saved.append((name, {"frame": index}))
        rf: list[dict[str, str]] = []
        for i, (img, role) in enumerate(ref_images):
            name = f"inputs/reference-{i}-{role}.png"
            img.convert("RGBA").save(ctx.path(name))
            rf.append({"name": name, "role": role})
            saved.append((name, {"role": role}))
        del images, ref_images
        ejob = {"id": job.id, "prompt": spec["prompt"].strip(), "negative_prompt": spec["negative_prompt"].strip(),
                "width": derived["width"], "height": derived["height"], "num_frames": num_frames,
                "steps": derived["steps"], "guidance": spec["guidance"],
                "conditioning_scale": spec["conditioning_scale"], "seed": seed,
                "keyframes": {index: str(ctx.path(name)) for index, name in kf.items()},
                "references": [{"path": str(ctx.path(r["name"])), "role": r["role"]} for r in rf]}
        files = {"video": ctx.path("video.mp4"), "poster": ctx.path("poster.jpg"), "last": ctx.path("last.png")}
        result = self._execute(job, ctx, ejob, files)
        if self.stage_log is not None:
            engine.write_stage_log(self.stage_log, ejob, result)
        ctx.add_output("video.mp4", "video", width=derived["width"], height=derived["height"], fps=vspec.FPS,
                       frames=result["frames"], duration=result["duration"])
        ctx.add_output("poster.jpg", "poster")
        ctx.add_output("last.png", "last_frame")
        for name, extra in saved:
            ctx.add_output(name, "input", **extra)
        ctx.emit("stage", stage="complete", progress=1.0)
        return {**derived, "prompt": ejob["prompt"], "negative_prompt": ejob["negative_prompt"], "seed": seed,
                "frames": result["frames"], "duration": result["duration"],
                "elapsed_seconds": round(time.time() - t0, 1), "peak_vram_mib": result["peak_vram_mib"],
                "model": vspec.MODEL_LABEL, "gpus": list(engine.GPUS), "world": engine.WORLD,
                "inputs": [{"kind": "keyframe", "frame": int(index), "file": name} for index, name in kf.items()]
                          + [{"kind": r["role"], "file": r["name"]} for r in rf]}

    def _run_recast(self, job, ctx, t0: float) -> dict[str, Any]:
        """One piece of a recast (op `recast`): the person in the source frames is replaced by the character of the
        reference pictures, moving as the pose frames say. The server cuts a long video into pieces and chains them:
        `carry` holds the last frames of the previous piece, which this piece keeps as its first frames."""
        spec = job.spec
        plan = recast_inputs.plan(spec)
        width, height, num_frames = plan["width"], plan["height"], plan["num_frames"]
        seed = spec["seed"] if spec.get("seed") is not None else random.randrange(2**31)
        rf: list[dict[str, str]] = []
        for i, (ref, role, label) in enumerate(vspec.entries({"references": spec.get("references") or []})[1]):
            name = f"inputs/reference-{i}-{role}.png"
            self._image(ref, label, ctx).convert("RGBA").save(ctx.path(name))
            rf.append({"name": name, "role": role})

        def resolve(path: str, label: str) -> Path:
            return ctx.resolve_input(path, label)

        tp = time.time()
        made = recast_inputs.compose(spec, plan, ctx.path("inputs/control/00000.png").parent,
                                     ctx.path("inputs/mask/00000.png").parent, resolve, ctx.check_cancelled)
        ctx.add_timing("compose control video", time.time() - tp)
        ejob = {"id": job.id, "prompt": (spec.get("prompt") or "").strip() or recast_inputs.DEFAULT_PROMPT,
                "negative_prompt": (spec.get("negative_prompt") or "").strip(),
                "width": width, "height": height, "num_frames": num_frames, "steps": plan["steps"],
                "guidance": spec["guidance"], "conditioning_scale": spec["conditioning_scale"], "seed": seed,
                "keyframes": {}, "references": [{"path": str(ctx.path(r["name"])), "role": r["role"]} for r in rf],
                "control": {"video_dir": str(made["video_dir"]), "mask_dir": str(made["mask_dir"])},
                "tail": plan["tail"]}
        files = {"video": ctx.path("video.mp4"), "poster": ctx.path("poster.jpg"), "last": ctx.path("last.png"),
                 "tail_dir": ctx.path("tail/00.png").parent}
        result = self._execute(job, ctx, ejob, files)
        if self.stage_log is not None:
            engine.write_stage_log(self.stage_log, ejob, result)
        ctx.add_output("video.mp4", "video", width=width, height=height, fps=vspec.FPS,
                       frames=result["frames"], duration=result["duration"])
        ctx.add_output("poster.jpg", "poster")
        ctx.add_output("last.png", "last_frame")
        for i in range(result.get("tail", 0)):
            ctx.add_output(f"tail/{i:02d}.png", "tail", index=i)
        for r in rf:
            ctx.add_output(r["name"], "input", role=r["role"])
        ctx.emit("stage", stage="complete", progress=1.0)
        return {"mode": "recast", "width": width, "height": height, "num_frames": num_frames, "fps": vspec.FPS,
                "seconds": round(num_frames / vspec.FPS, 2), "steps": plan["steps"], "guidance": spec["guidance"],
                "conditioning_scale": spec["conditioning_scale"], "seed": seed, "prompt": ejob["prompt"],
                "negative_prompt": ejob["negative_prompt"], "start": plan["start"], "carried": made["carried"],
                "background": plan["background"], "masked_fraction": made["masked_fraction"],
                "frames": result["frames"], "duration": result["duration"], "tail": result.get("tail", 0),
                "elapsed_seconds": round(time.time() - t0, 1), "peak_vram_mib": result["peak_vram_mib"],
                "model": vspec.MODEL_LABEL, "gpus": list(engine.GPUS), "world": engine.WORLD,
                "ai_generated": True,
                "inputs": [{"kind": r["role"], "file": r["name"]} for r in rf]}

    def _execute(self, job, ctx, ejob: dict[str, Any], files: dict[str, Path]) -> dict[str, Any]:
        """Run the model for one prepared job on every rank and turn its failures into job errors."""
        # --- the model
        shared = {"started": False}

        def before_start() -> None:
            ctx.check_cancelled()
            shared["started"] = True  # from here on rank 1 takes part: a failure leaves the pair out of step

        def on_stage(name: str, progress: float, extra: dict) -> None:
            ctx.emit("stage", stage=name, progress=progress, **extra)

        self._ctx = ctx
        try:
            result = engine.execute(ejob, files, lambda: ctx.cancelled, on_stage, ctx.add_timing, before_start)
        except engine.JobCancelled:
            raise Cancelled() from None
        except JobError:
            raise
        except Exception as exc:  # noqa: BLE001
            log.error("job %s failed: %s\n%s", job.id, exc, traceback.format_exc())
            message = str(exc) or type(exc).__name__
            oom = "out of memory" in message.lower()
            if oom:
                message = engine.OOM_MESSAGE
            if engine.WORLD > 1 and shared["started"]:
                log.error("multi-GPU job failed; restarting the worker so every rank starts clean")
                self._dead = "a two-GPU job failed" if engine.WORLD == 2 else f"a {engine.WORLD}-GPU job failed"
                raise JobError(message[:400], code="worker_fatal", retryable=True, fatal=True) from exc
            if oom:
                raise OutOfMemory(message) from exc
            if isinstance(exc, engine.ModelFailure):
                raise JobError(message[:400], code="failed") from exc
            raise
        finally:
            self._ctx = None
        return result


def rank_cli(argv: list[str]) -> None:
    """Hidden entry of rank 1 (started by rank 0 only): no HTTP, no token, no manifest."""
    p = argparse.ArgumentParser(add_help=False)
    p.add_argument("--rank", type=int, required=True)
    p.add_argument("--rank-rdv", required=True)
    p.add_argument("--rank-gpus", required=True)
    p.add_argument("--rank-tag", required=True)
    a = p.parse_args(argv)
    gpus = [g for g in a.rank_gpus.split(",") if g]
    if not 1 <= a.rank < len(gpus) or len(gpus) > MAX_RANKS:
        raise SystemExit(f"--rank must be 1..{len(gpus) - 1} for {len(gpus)} GPUs; rank 0 is the worker itself")
    engine.configure(a.rank, gpus, a.rank_rdv, a.rank_tag)
    engine.rank_main()


if __name__ == "__main__":
    if _RANK_MODE:
        rank_cli(sys.argv[1:])
    else:
        main(VideoWorker)
