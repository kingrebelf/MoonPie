#!/usr/bin/env python3
"""Moon-Pie avatar worker: MuseTalk 1.5 lip-sync on one GPU.

Ported from the legacy ai3d/avatar/face_worker.py. The process must run with cwd = the MuseTalk source tree
(MuseTalk reads ./models and ./musetalk by relative path); configure() changes into it, so the parent only needs
manifest.spawn.

A "look" is a face. From a still portrait, LivePortrait (motion.py, a one-shot subprocess in a third environment) first
makes short looping idle clips (blinks, breathing, slight head movement) in several facial expressions; an uploaded clip
is used as it is, with one expression. Preparing a clip once (face boxes, VAE latents, blend masks) makes speaking real
time: per frame only the UNet and the VAE decoder run, then the mouth region is blended into the idle frame.

Ops: prepare (legacy POST /prepare), speak (legacy POST /speak; frames leave as preview events). See README.md.
"""
from __future__ import annotations

import json
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
import wave
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "common"))

from moonpie_worker import Cancelled, Check, JobError, SpecError, Worker, main  # noqa: E402
from moonpie_worker import sysutil  # noqa: E402
from moonpie_worker.safeload import load_blend, save_blend, torch_load_weights  # noqa: E402

from moonpie_worker.paths import resolve_roots  # noqa: E402
from moonpie_worker.media import child_env, file_input_format, guard  # noqa: E402
from moonpie_worker.context import denied_roots_from_env, read_roots_from_env  # noqa: E402

LEGACY = Path(resolve_roots()["MOONPIE_RUNTIME"])  # the runtime root (MOONPIE_RUNTIME)
MUSETALK_DIR = Path(os.environ.get("MOONPIE_MUSETALK_DIR", LEGACY / "src" / "MuseTalk"))
LIVEPORTRAIT_DIR = Path(os.environ.get("MOONPIE_LIVEPORTRAIT_DIR", LEGACY / "src" / "LivePortrait"))
MOTION_PYTHON = Path(os.environ.get("MOONPIE_AVATAR_MOTION_PYTHON", LEGACY / "envs" / "avatar-motion" / "bin" / "python"))

FPS = 25
PREP_VERSION = 4
MAX_SECONDS = 8          # how much of an uploaded clip is used (it is then played forward and back)
MAX_SIDE = 640
VARIANTS = ("neutral", "happy", "serious", "surprised", "sad")
STILLS = (".png", ".jpg", ".jpeg", ".webp")
CLIPS = (".mp4", ".mov", ".webm", ".mkv")
SOURCE_NAMES = ("source.mp4", "source.mov", "source.webm", "source.mkv", "source.png", "source.jpg", "source.jpeg",
                "source.webp", "portrait.png")
MAX_SOURCE_BYTES = 120 * 1024 * 1024     # legacy add_look limit
MAX_AUDIO_BYTES = 32 * 1024 * 1024
CACHE_LOOKS = 10                         # prepared looks kept in RAM, about 185 MB each


def sniff_extension(data: bytes) -> str | None:
    """File type of an inline source (a path keeps its own extension)."""
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return ".png"
    if data[:3] == b"\xff\xd8\xff":
        return ".jpg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    if data[4:8] == b"ftyp":
        return ".mov" if data[8:12] == b"qt  " else ".mp4"
    if data[:4] == b"\x1a\x45\xdf\xa3":
        return ".webm" if b"webm" in data[:64] else ".mkv"
    return None


def run_tool(cmd: list[str], **kw) -> None:
    r = subprocess.run(guard(cmd), capture_output=True, text=True, env=child_env(), **kw)
    if r.returncode:
        raise RuntimeError(f"{Path(cmd[0]).name} failed: {(r.stderr or r.stdout)[-400:]}")


class AvatarWorker(Worker):
    def __init__(self):
        super().__init__()
        self.M: dict[str, Any] = {}
        self.gpu_lock = threading.Lock()    # one sentence is animated at a time
        self.prep_lock = threading.Lock()   # one clip is prepared at a time (it shares the GPU with speaking, which just slows)
        self.cache_lock = threading.Lock()
        self.cache: "OrderedDict[tuple[str, str], dict]" = OrderedDict()   # (look dir, expression) -> prepared material
        self.pool = ThreadPoolExecutor(8, thread_name_prefix="compose")
        self.preparing: str | None = None
        self.motion_procs: set[subprocess.Popen] = set()

    # ------------------------------------------------------------------ process setup
    def configure(self, args) -> None:
        # MuseTalk opens ./models/... and ./musetalk/... relative to the working directory, at import time too.
        if MUSETALK_DIR.is_dir():
            os.chdir(MUSETALK_DIR)
            if str(MUSETALK_DIR) not in sys.path:
                sys.path.insert(0, str(MUSETALK_DIR))

    def self_check(self) -> list[Check]:
        checks = [
            Check("musetalk-source", (MUSETALK_DIR / "musetalk" / "utils" / "utils.py").is_file(), str(MUSETALK_DIR)),
            Check("musetalk-cwd", Path.cwd().resolve() == MUSETALK_DIR.resolve(), f"cwd is {Path.cwd()}"),
            Check("musetalk-models-link", (MUSETALK_DIR / "models" / "musetalkV15" / "unet.pth").is_file(),
                  f"{MUSETALK_DIR}/models must be (a link to) the MuseTalk weights folder"),
            Check("dwpose-config", (MUSETALK_DIR / "musetalk/utils/dwpose/rtmpose-l_8xb32-270e_coco-ubody-wholebody-384x288.py").is_file(),
                  "mmpose config inside the MuseTalk tree"),
            Check("motion-python", MOTION_PYTHON.is_file() and os.access(MOTION_PYTHON, os.X_OK), str(MOTION_PYTHON)),
            Check("motion-script", (HERE / "motion.py").is_file(), str(HERE / "motion.py")),
            Check("liveportrait-source", (LIVEPORTRAIT_DIR / "src" / "live_portrait_pipeline.py").is_file(), str(LIVEPORTRAIT_DIR)),
            Check("liveportrait-weights", (LIVEPORTRAIT_DIR / "pretrained_weights" / "liveportrait" / "base_models"
                                           / "warping_module.pth").is_file(),
                  f"{LIVEPORTRAIT_DIR}/pretrained_weights must be (a link to) the LivePortrait weights folder"),
        ]
        try:
            r = subprocess.run([str(MOTION_PYTHON), "-c", "import torch, cv2, numpy, onnxruntime; print(torch.__version__, "
                                "onnxruntime.__version__)"], capture_output=True, text=True, timeout=120,
                               env={**os.environ, "CUDA_VISIBLE_DEVICES": ""})
            checks.append(Check("motion-imports", r.returncode == 0, (r.stdout or r.stderr).strip()[-200:]))
        except (OSError, subprocess.TimeoutExpired) as exc:
            checks.append(Check("motion-imports", False, f"{type(exc).__name__}: {exc}"[:200]))
        try:
            r = subprocess.run(["ffmpeg", "-hide_banner", "-filters"], capture_output=True, text=True, timeout=20)
            e = subprocess.run(["ffmpeg", "-hide_banner", "-encoders"], capture_output=True, text=True, timeout=20)
            missing = [n for n, text in (("minterpolate", r.stdout), ("libx264", e.stdout)) if f" {n} " not in text]
            checks.append(Check("ffmpeg-features", not missing, "missing: " + ", ".join(missing) if missing else
                                "minterpolate filter, libx264 encoder"))
        except (OSError, subprocess.TimeoutExpired) as exc:
            checks.append(Check("ffmpeg-features", False, f"{type(exc).__name__}: {exc}"[:200]))
        return checks

    # ------------------------------------------------------------------ loading
    def load(self, options, report):
        import numpy as np
        import torch
        report("importing MuseTalk", 0.02)
        import librosa
        from transformers import WhisperModel
        from musetalk.utils.utils import load_all_model
        from musetalk.utils.audio_processor import AudioProcessor
        M = self.M
        M.clear()
        try:
            dev = torch.device("cuda:0")
            torch.backends.cudnn.benchmark = True
            report("loading MuseTalk 1.5", 0.1)
            vae, unet, pe = load_all_model(device=dev)
            pe = pe.half().to(dev)
            vae.vae = vae.vae.half().to(dev)
            unet.model = unet.model.half().to(dev)
            report("loading the audio feature model", 0.6)
            ap = AudioProcessor(feature_extractor_path="./models/whisper")
            wh = WhisperModel.from_pretrained("./models/whisper").to(device=dev, dtype=unet.model.dtype).eval()
            wh.requires_grad_(False)
            M.update(dev=dev, vae=vae, unet=unet, pe=pe, ap=ap, wh=wh, dtype=unet.model.dtype,
                     t0=torch.tensor([0], device=dev))
            report("warming up", 0.75)
            with torch.no_grad():   # the first call of everything is slow (cuDNN plans, resampler tables): do it now
                librosa.resample(np.zeros(24000, dtype=np.float32), orig_sr=24000, target_sr=16000, res_type="soxr_hq")
                feats = ap.feature_extractor(np.zeros(16000, dtype=np.float32), return_tensors="pt",
                                             sampling_rate=16000).input_features.to(dtype=M["dtype"])
                ap.get_whisper_chunk([feats], dev, M["dtype"], wh, 16000, fps=FPS)
                for b in (4, 8, 4, 8):
                    lat = torch.zeros(b, 8, 32, 32, device=dev, dtype=M["dtype"])
                    af = pe(torch.zeros(b, 50, 384, device=dev, dtype=M["dtype"]))
                    vae.decode_latents(unet.model(lat, M["t0"], encoder_hidden_states=af).sample)
        except Exception:
            M.clear()
            raise
        return {"precision": "half", "fps": FPS}

    def unload(self) -> None:
        self.kill_motion()
        with self.gpu_lock:
            self.M.clear()
        with self.cache_lock:
            self.cache.clear()
        sysutil.release_cuda()

    def shutdown(self) -> None:
        self.kill_motion()
        self.pool.shutdown(wait=False)

    def kill_motion(self) -> None:
        for proc in list(self.motion_procs):
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                pass

    def health(self):
        with self.cache_lock:
            loaded = [f"{Path(a).name}/{b}" for a, b in self.cache]
        return {"loaded": loaded, "preparing": self.preparing, "fps": FPS, "prep_version": PREP_VERSION}

    # ------------------------------------------------------------------ validation and paths
    def check(self, op, spec):
        if not os.path.isabs(spec["look_dir"]):
            raise SpecError("look_dir: must be an absolute path", field="look_dir")
        if op == "prepare":
            spec["extra_margin"] = max(0, min(40, spec["extra_margin"]))
        if op == "speak":
            spec["start"], spec["size"] = max(0, spec["start"]), max(0, spec["size"])
            spec["quality"] = max(30, min(95, spec["quality"]))
        return spec

    @staticmethod
    def env_roots(names: tuple[str, ...]) -> list[Path]:
        roots = []
        for name in names:
            for item in os.environ.get(name, "").split(":"):
                if item.strip():
                    roots.append(Path(item.strip()).resolve())
        return roots

    def look_path(self, value: str, ctx, write: bool) -> Path:
        """The look's folder, confined like every other path the worker touches: prepare writes only inside the
        write roots ($MOONPIE_HOME/outputs, MOONPIE_WORKER_WRITE_ROOTS); speak reads inside the read roots too.
        With no root configured at all (development) any absolute path is accepted, as for output_dir."""
        d = Path(value).resolve()
        home = os.environ.get("MOONPIE_HOME")
        writable = self.env_roots(("MOONPIE_WORKER_WRITE_ROOTS",)) + ([(Path(home) / "outputs").resolve()] if home else [])
        readable = writable + self.env_roots(("MOONPIE_WORKER_READ_ROOTS",)) + [r.resolve() for r in read_roots_from_env()]
        if not readable:
            return d
        job_dirs = [Path(p).resolve() for p in (ctx.input_dir, ctx.output_dir) if p is not None]
        allowed = writable + [job_dirs[-1]] if write else readable + job_dirs
        denied = denied_roots_from_env()
        if (not any(root == d or root in d.parents for root in allowed)
                or any(no == d or no in d.parents for no in denied)):
            raise SpecError("look_dir: path is outside the directories this worker may " + ("write" if write else "read"),
                            field="look_dir")
        return d

    @staticmethod
    def acquire(lock: threading.Lock, ctx) -> None:
        while not lock.acquire(timeout=0.1):
            ctx.check_cancelled()

    # ------------------------------------------------------------------ preparing a look
    @staticmethod
    def find_source(d: Path) -> Path:
        for name in SOURCE_NAMES:
            if (d / name).exists():
                return d / name
        raise SpecError("This look has no source picture or clip", field="source", http_status=404)

    def source_for(self, d: Path, spec: dict, ctx) -> Path:
        ref = spec.get("source")
        if not ref:
            if not d.is_dir():
                raise SpecError("Unknown look", field="look_dir", http_status=404)
            return self.find_source(d)
        bad_type = "Use a picture (PNG, JPG, WebP) or a short clip (MP4, MOV, WebM)"
        if isinstance(ref, dict) and "path" in ref:
            src = ctx.resolve_input(ref["path"], "source")
            if src.suffix.lower() not in STILLS + CLIPS:
                raise SpecError(bad_type, field="source")
            if src.stat().st_size > MAX_SOURCE_BYTES:
                raise SpecError("The file is larger than 120 MB", field="source", http_status=413)
            d.mkdir(parents=True, exist_ok=True)
            return src
        data = ctx.read_blob(ref, MAX_SOURCE_BYTES, "The file")
        ext = sniff_extension(data)
        if ext is None:
            raise SpecError(bad_type, field="source")
        d.mkdir(parents=True, exist_ok=True)
        target = d / f"source{ext}"
        if not (target.exists() and target.stat().st_size == len(data) and target.read_bytes() == data):
            for name in SOURCE_NAMES:   # a look has one source
                if name.startswith("source."):
                    (d / name).unlink(missing_ok=True)
            tmp = d / f"source{ext}.part"
            tmp.write_bytes(data)
            tmp.replace(target)
        return target

    def make_motion(self, d: Path, src: Path, ctx) -> None:
        """Idle clips for a still portrait, every expression in one run (the model loads once): d/motion/<name>.mp4."""
        out = d / "motion"
        stamp = {"source": src.name, "size": src.stat().st_size}
        try:
            if json.loads((out / "meta.json").read_text()) == stamp and all((out / f"{v}.mp4").exists() for v in VARIANTS):
                return
        except (OSError, ValueError):
            pass
        ctx.stage("making idle motion", 0.02)
        tmp = d / "motion.tmp"
        shutil.rmtree(tmp, ignore_errors=True)
        tmp.mkdir()
        env = {k: v for k, v in os.environ.items() if k not in ("MOONPIE_WORKER_TOKEN", "PYTHONPATH")}
        cmd = [str(MOTION_PYTHON), str(HERE / "motion.py"), "--source", str(src), "--out", str(tmp),
               "--max-side", str(MAX_SIDE), "--seed", str(sum(d.name.encode()) % 1000)]
        try:
            proc = subprocess.Popen(cmd, cwd=LIVEPORTRAIT_DIR, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                    text=True, start_new_session=True)
            self.motion_procs.add(proc)

            def stop() -> None:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except OSError:
                    pass
            ctx.on_cancel(stop)
            tail: list[str] = []
            done = 0
            try:
                for line in proc.stdout:   # one line per finished expression
                    tail = (tail + [line.rstrip()])[-12:]
                    if " frames in " in line and line.split(":", 1)[0] in VARIANTS:
                        done += 1
                        ctx.progress(0.02 + 0.43 * done / len(VARIANTS), f"idle motion: {line.split(':', 1)[0]}",
                                     step=done, steps=len(VARIANTS))
                code = proc.wait()
            finally:
                self.motion_procs.discard(proc)
                if proc.poll() is None:
                    stop()
                    proc.wait()
            ctx.check_cancelled()
            if code:
                raise RuntimeError(f"{MOTION_PYTHON.name} failed: {' '.join(tail)[-400:]}")
            (tmp / "meta.json").write_text(json.dumps(stamp))
            shutil.rmtree(out, ignore_errors=True)
            tmp.rename(out)
        except (RuntimeError, OSError) as e:
            raise SpecError("This picture could not be animated. Use a clear, front-facing picture of one "
                            f"person. ({str(e)[-160:]})", field="source") from e
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    @staticmethod
    def extract_frames(src: Path, out: Path, loops: bool) -> None:
        """25 fps PNG frames, long side at most MAX_SIDE, even width and height."""
        scale = (f"scale='min({MAX_SIDE},iw)':'min({MAX_SIDE},ih)':force_original_aspect_ratio=decrease:"
                 "force_divisible_by=2")
        # The demuxer comes from the first bytes, never from ffmpeg's probe (a playlist would make it fetch URLs).
        demuxer = file_input_format(src, ("image", "video"))
        if demuxer is None:
            raise RuntimeError("the source is not a picture or a video clip")
        if loops:
            cmd = ["ffmpeg", "-y", "-v", "error", *demuxer, "-i", str(src), "-an", "-vf", scale]
        else:
            probe = subprocess.run(guard(["ffprobe", "-v", "error", *demuxer, "-select_streams", "v:0",
                                          "-show_entries", "stream=r_frame_rate", "-of", "csv=p=0", str(src)]),
                                   capture_output=True, text=True, env=child_env())
            try:
                a, b = probe.stdout.strip().split("/")
                fps = float(a) / float(b)
            except Exception:  # noqa: BLE001
                fps = 25.0
            # A slower clip is motion-interpolated up to 25 fps so it plays at its natural speed.
            rate = (f"minterpolate=fps={FPS}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1" if fps < 23.5
                    else f"fps={FPS}")
            cmd = ["ffmpeg", "-y", "-v", "error", *demuxer, "-i", str(src), "-t", str(MAX_SECONDS), "-an", "-vf",
                   f"{scale},{rate}"]
        run_tool(cmd + [str(out / "%06d.png")])

    def prepare(self, d: Path, src: Path, variant: str, extra_margin: int, force: bool, ctx) -> tuple[dict, bool]:
        """Returns (prepared material, whether it was already prepared)."""
        import cv2
        import numpy as np
        import torch
        M = self.M
        still = src.suffix.lower() in STILLS
        if not still and variant != "neutral":
            raise SpecError("A look made from a clip has one expression", field="variant", http_status=409)
        p = d / "prepared" / variant
        want = {"v": PREP_VERSION, "extra_margin": extra_margin, "source": src.name, "source_size": src.stat().st_size}
        try:
            have = json.loads((p / "meta.json").read_text())
        except (OSError, ValueError):
            have = None
        if not force and have and {k: have.get(k) for k in want} == want:
            return self.load_look(d, variant), True
        self.acquire(self.prep_lock, ctx)
        self.preparing = f"{d.name}/{variant}"
        tmp = d / f"prepare-{variant}.tmp"
        try:
            clip = src
            if still:
                self.make_motion(d, src, ctx)
                clip = d / "motion" / f"{variant}.mp4"
            shutil.rmtree(tmp, ignore_errors=True)
            (tmp / "frames").mkdir(parents=True)
            ctx.check_cancelled()
            ctx.stage("extracting frames", 0.47)
            try:
                self.extract_frames(clip, tmp / "frames", loops=still)
            except RuntimeError as e:
                raise SpecError(f"No frames could be read from this file ({str(e)[-160:]})", field="source") from e
            files = sorted(str(f) for f in (tmp / "frames").glob("*.png"))
            if not files:
                raise SpecError("No frames could be read from this file", field="source")
            ctx.check_cancelled()
            with torch.no_grad():
                ctx.stage("finding the face", 0.52)
                from musetalk.utils.preprocessing import get_landmark_and_bbox   # loads DWPose on first use
                from musetalk.utils.blending import get_image_prepare_material
                from musetalk.utils.face_parsing import FaceParsing
                fp = M.get("fp") or FaceParsing(left_cheek_width=90, right_cheek_width=90)
                M["fp"] = fp
                coords, frames = get_landmark_and_bbox(files, 0)
                ctx.check_cancelled()
                none = (0.0, 0.0, 0.0, 0.0)
                good = [i for i, c in enumerate(coords) if tuple(c) != none]
                if len(good) < max(1, len(coords) // 2):
                    raise SpecError("No clear face was found. Use a front-facing picture or clip of one person.",
                                    field="source")
                for i, c in enumerate(coords):   # a frame without a detection borrows the nearest good box
                    if tuple(c) == none:
                        coords[i] = coords[min(good, key=lambda g: abs(g - i))]
                ctx.stage("encoding the face", 0.7)
                latents = []
                for i, (box, frame) in enumerate(zip(coords, frames)):
                    if i % 16 == 0:
                        ctx.check_cancelled()
                    x1, y1, x2, y2 = [int(v) for v in box]
                    y2 = min(y2 + extra_margin, frame.shape[0])
                    coords[i] = [x1, y1, x2, y2]
                    crop = cv2.resize(frame[y1:y2, x1:x2], (256, 256), interpolation=cv2.INTER_LANCZOS4)
                    latents.append(M["vae"].get_latents_for_unet(crop).float().cpu())
                if not still:   # a clip is played forward then backward, so it has no jump at either end
                    frames, coords, latents = frames + frames[::-1], coords + coords[::-1], latents + latents[::-1]
                ctx.stage("building blend masks", 0.8)
                masks, boxes = [], []
                for i, (frame, box) in enumerate(zip(frames, coords)):
                    if i % 16 == 0:
                        ctx.check_cancelled()
                    mask, crop_box = get_image_prepare_material(frame, box, fp=fp, mode="jaw")
                    masks.append(mask)
                    boxes.append(crop_box)
            ctx.stage("saving", 0.92)
            arr = np.stack(frames).astype(np.uint8)
            np.save(tmp / "frames.npy", arr)
            torch.save(torch.cat(latents, 0), tmp / "latents.pt")
            save_blend(tmp, coords, masks, boxes)  # npz, no pickle (SEC-33)
            h, w = arr.shape[1:3]
            enc = subprocess.Popen(guard(["ffmpeg", "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s",
                                          f"{w}x{h}", "-r", str(FPS), "-i", "-", "-c:v", "libx264", "-preset", "medium",
                                          "-crf", "17", "-pix_fmt", "yuv420p", "-g", "5", "-bf", "0", "-movflags",
                                          "+faststart", str(tmp / "idle.mp4")]), stdin=subprocess.PIPE, env=child_env())
            enc.stdin.write(arr.tobytes())
            enc.stdin.close()
            if enc.wait():
                raise RuntimeError("could not encode the idle loop")
            cv2.imwrite(str(tmp / "poster.jpg"), arr[0], [cv2.IMWRITE_JPEG_QUALITY, 88])
            shutil.rmtree(tmp / "frames")
            (tmp / "meta.json").write_text(json.dumps({**want, "frames": len(arr), "width": w, "height": h, "fps": FPS,
                                                       "variant": variant, "prepared_at": int(time.time())}))
            ctx.check_cancelled()   # last point where stopping leaves the old material in place
            with self.cache_lock:
                self.cache.pop((str(d), variant), None)
            shutil.rmtree(p, ignore_errors=True)
            p.parent.mkdir(exist_ok=True)
            tmp.rename(p)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
            self.preparing = None
            self.prep_lock.release()
            sysutil.release_cuda()   # the face-finding models leave cached blocks behind; speaking needs the room
        return self.load_look(d, variant), False

    def load_look(self, d: Path, variant: str) -> dict:
        import numpy as np
        import torch
        key = (str(d), variant)
        with self.cache_lock:
            if key in self.cache:
                self.cache.move_to_end(key)
                return self.cache[key]
        p = d / "prepared" / variant
        try:
            meta = json.loads((p / "meta.json").read_text())
            # No full unpickling of files under outputs/ (SEC-33): latents load weights-only, the blend data is npz
            # (an older look's blend.pkl is read with an arrays-only unpickler).
            blend = load_blend(p)
            item = {"meta": meta, "frames": np.load(p / "frames.npy", allow_pickle=False),
                    "latents": torch_load_weights(p / "latents.pt"), **blend}
        except OSError as e:
            raise JobError("This look is not prepared yet", code="not_found", http_status=409) from e
        with self.cache_lock:
            self.cache[key] = item
            while len(self.cache) > CACHE_LOOKS:   # about 185 MB of RAM each
                self.cache.popitem(last=False)
        return item

    def op_prepare(self, spec, ctx):
        t = time.time()
        d = self.look_path(spec["look_dir"], ctx, write=True)
        src = self.source_for(d, spec, ctx)
        item, skipped = self.prepare(d, src, spec["variant"], spec["extra_margin"], spec["force"], ctx)
        return {**item["meta"], "seconds": round(time.time() - t, 1), "skipped": skipped,
                "prepared_dir": str(d / "prepared" / spec["variant"]), "still": src.suffix.lower() in STILLS}

    # ------------------------------------------------------------------ speaking
    @staticmethod
    def compose(item: dict, idx: int, face, size: int, quality: int) -> bytes:
        """Blend the generated mouth region into idle frame `idx` and return it as a JPEG.

        Same result as MuseTalk's get_image_blending, but with OpenCV and NumPy on the face region only: the PIL
        version holds Python's lock for the whole frame, which capped eight threads at about 30 frames per second in
        total.
        """
        import cv2
        import numpy as np
        x1, y1, x2, y2 = item["coords"][idx]
        xs, ys, xe, ye = item["boxes"][idx]
        mask = item["masks"][idx]
        frame = item["frames"][idx].copy()
        h, w = frame.shape[:2]
        face = cv2.resize(face, (x2 - x1, y2 - y1))
        # the blend box can reach past the picture edge: work on the part that is inside
        cx0, cy0, cx1, cy1 = max(xs, 0), max(ys, 0), min(xe, w), min(ye, h)
        region = frame[cy0:cy1, cx0:cx1]
        pasted = region.copy()
        fx0, fy0, fx1, fy1 = max(x1, cx0), max(y1, cy0), min(x2, cx1), min(y2, cy1)
        pasted[fy0 - cy0:fy1 - cy0, fx0 - cx0:fx1 - cx0] = face[fy0 - y1:fy1 - y1, fx0 - x1:fx1 - x1]
        m = mask[cy0 - ys:cy1 - ys, cx0 - xs:cx1 - xs]
        if m.ndim == 3:
            m = m[:, :, 0]
        m = m.astype(np.uint16)[:, :, None]
        region[:] = ((pasted.astype(np.uint16) * m + region.astype(np.uint16) * (255 - m) + 127) // 255).astype(np.uint8)
        if size and max(h, w) > size:
            k = size / max(h, w)
            frame = cv2.resize(frame, (int(w * k) // 2 * 2, int(h * k) // 2 * 2), interpolation=cv2.INTER_AREA)
        ok, buf = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, quality])
        return buf.tobytes()

    def op_speak(self, spec, ctx):
        """Legacy POST /speak: one header, then one JPEG per 1/25 s of audio, each sent the moment it exists."""
        import numpy as np
        import torch
        M = self.M
        d = self.look_path(spec["look_dir"], ctx, write=False)
        variant = spec["variant"]
        try:
            item = self.load_look(d, variant)
        except JobError:
            if variant == "neutral":
                raise
            variant = "neutral"   # that expression is not prepared (yet): use the plain one
            item = self.load_look(d, variant)
        raw = ctx.read_blob(spec["audio"], MAX_AUDIO_BYTES, "audio")
        raw = raw[: len(raw) // 2 * 2]
        sr = spec["sr"]
        audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
        if len(audio) < sr // 10:
            raise SpecError("Audio is too short", field="audio")
        if sr != 16000:
            import librosa
            audio = librosa.resample(audio, orig_sr=sr, target_sr=16000, res_type="soxr_hq")
        start, size, quality, save = spec["start"], spec["size"], spec["quality"], spec["save"]
        batch = 8
        n_cycle = len(item["frames"])
        saved: list[bytes] = []
        t0 = time.monotonic()
        first = None
        self.acquire(self.gpu_lock, ctx)
        try:
            with torch.no_grad():
                ap, dev, dtype = M["ap"], M["dev"], M["dtype"]
                feats = [ap.feature_extractor(audio[i:i + 480000], return_tensors="pt", sampling_rate=16000)
                         .input_features.to(dtype=dtype) for i in range(0, len(audio), 480000)]
                chunks = ap.get_whisper_chunk(feats, dev, dtype, M["wh"], len(audio), fps=FPS,
                                              audio_padding_length_left=2, audio_padding_length_right=2)
                n = len(chunks)
                ctx.preview("header", frames=n, fps=FPS, start=start % n_cycle, cycle=n_cycle, variant=variant)
                i = 0
                while i < n:
                    ctx.check_cancelled()   # the browser cut in: the parent closed the stream
                    want = 4 if i == 0 else batch            # a small first batch puts the first frame on screen sooner
                    b = min(want, n - i)
                    idxs = [(start + i + k) % n_cycle for k in range(b)]
                    lat = item["latents"][idxs].to(device=dev, dtype=dtype)
                    wb = chunks[i:i + b].to(dev)
                    if b < want:   # pad the last batch: only two batch sizes ever run, so cuDNN never re-plans mid-sentence
                        lat = torch.cat([lat, lat[-1:].expand(want - b, -1, -1, -1)])
                        wb = torch.cat([wb, wb[-1:].expand(want - b, -1, -1)])
                    pred = M["unet"].model(lat, M["t0"], encoder_hidden_states=M["pe"](wb)).sample
                    faces = M["vae"].decode_latents(pred.to(dtype=M["vae"].vae.dtype))[:b]
                    for k, jpg in enumerate(self.pool.map(lambda a: self.compose(item, a[0], a[1], size, quality),
                                                          zip(idxs, faces))):
                        if first is None:
                            first = time.monotonic() - t0
                        ctx.preview("frame", data=jpg, index=i + k)
                        if save:
                            saved.append(jpg)
                    i += b
        finally:
            self.gpu_lock.release()
        made = time.monotonic() - t0
        meta = {"frames": n, "fps": FPS, "start": start % n_cycle, "cycle": n_cycle, "variant": variant,
                "audio_seconds": round(len(raw) / 2 / sr, 3), "seconds": round(made, 3),
                "first_frame_s": round(first or 0.0, 3), "frames_per_second": round(n / max(0.001, made), 1)}
        if save:
            ctx.stage("saving")
            self.save_clip(ctx, saved, raw, sr)
        return meta

    @staticmethod
    def save_clip(ctx, frames: list[bytes], pcm: bytes, sr: int) -> None:
        """speak.mp4 (frames + the audio that drove them), for tests and for keeping a spoken sentence."""
        wav = ctx.path("speak-audio.wav")
        with wave.open(str(wav), "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(sr)
            w.writeframes(pcm)
        tmp, out = ctx.path("speak.part.mp4"), ctx.path("speak.mp4")
        try:
            r = subprocess.run(guard(["ffmpeg", "-y", "-v", "error", "-f", "image2pipe", "-framerate", str(FPS),
                                      "-c:v", "mjpeg", "-i", "pipe:0", "-f", "wav", "-i", str(wav), "-c:v", "libx264",
                                      "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", "-c:a", "aac",
                                      "-b:a", "96k", "-movflags", "+faststart", str(tmp)]),
                               input=b"".join(frames), capture_output=True, timeout=600, env=child_env())
            if r.returncode or not tmp.exists():
                raise JobError("The spoken clip could not be saved: " + r.stderr.decode("utf-8", "replace")[-300:])
            tmp.replace(out)
        finally:
            wav.unlink(missing_ok=True)
            tmp.unlink(missing_ok=True)
        ctx.add_output("speak.mp4", "video", frames=len(frames), fps=FPS)

    def run(self, job, ctx):
        try:
            return getattr(self, "op_" + job.op)(job.spec, ctx)
        except (JobError, Cancelled):
            raise
        except RuntimeError as exc:
            if "out of memory" in str(exc).lower():
                sysutil.release_cuda()
            raise


if __name__ == "__main__":
    main(AvatarWorker)
