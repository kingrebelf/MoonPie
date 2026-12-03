#!/usr/bin/env python3
"""Moon-Pie worker `avatar-video`: talking videos of a person from their own footage (the Avatar studio).

Ops
  analyze   quality checks of one upload: resolution, frame rate, face size and detail, lighting, contrast, motion
            blur, one person, sound, talking, head turns, gestures (CPU, no model)
  prepare_profile  a profile's footage, ready to drive videos: every clip at 25 fps, cut into 3 s segments scored for body
            motion, head motion, eye contact and mouth activity; the idle loop, a poster and the sharpest frontal
            portrait (CPU, no model)
  render    speech -> talking video. engine "lipsync" (instant): LatentSync 1.6 generates the mouth onto a driving
            video built from the person's own segments (their real gestures and head motion), optionally with a
            person-trained U-Net. engine "talk": InfiniteTalk (Wan 2.1 I2V 14B) generates head, face and body from the
            portrait or, video-to-video, from the footage. Then background, face restoration, upscaling, size, fps.
  train     fine-tune LatentSync on the profile's footage (how this person's mouth moves when they speak)

Models load on first use and stay loaded; only one engine is on the GPU at a time (switching unloads the other), and
`train` unloads both. V100: fp16 everywhere, no bf16, no FlashAttention.

    MOONPIE_WORKER_TOKEN=... python workers/avatar-video/worker.py --port 9480 [--load]
    python workers/avatar-video/worker.py --self-check [--allow-no-cuda]
"""
from __future__ import annotations

import gc
import json
import os
import shutil
import sys
import threading
import time
from pathlib import Path
from typing import Any

try:  # OpenCV before torch: torchvision's libpng loaded first breaks cv2.imread ("libpng error: bad parameters to zlib").
    import cv2  # noqa: F401
except ImportError:  # the GPU-free tests run without OpenCV
    pass

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "common"))
sys.path.insert(0, str(HERE))

from moonpie_worker import Cancelled, Check, JobError, SpecError, Worker, main  # noqa: E402
from moonpie_worker.context import denied_roots_from_env, read_roots_from_env  # noqa: E402
from moonpie_worker.errors import OutOfMemory  # noqa: E402

from av_lib import plan as P  # noqa: E402
from av_lib import quality as Q  # noqa: E402

PREP_VERSION = 1
MAX_AUDIO_PARTS = 500


def check_audio_parts(raw: Any, max_seconds: float) -> list[tuple[str, float, float]]:
    """The timed parts of a translation, checked before anything is read or allocated: a list of at most
    MAX_AUDIO_PARTS {path, start, end} with finite times, 0 <= start <= end <= max_seconds. SpecError otherwise."""
    import math
    if not isinstance(raw, list) or not raw:
        raise SpecError("audio_parts must be a list of {path, start, end}", field="audio_parts")
    if len(raw) > MAX_AUDIO_PARTS:
        raise SpecError(f"at most {MAX_AUDIO_PARTS} audio parts", field="audio_parts")
    out: list[tuple[str, float, float]] = []
    for i, part in enumerate(raw):
        if not isinstance(part, dict) or not isinstance(part.get("path"), str):
            raise SpecError("audio_parts must be a list of {path, start, end}", field="audio_parts")
        try:
            start, end = float(part["start"]), float(part["end"])
        except (KeyError, TypeError, ValueError):
            raise SpecError(f"audio part {i + 1}: start and end must be numbers", field="audio_parts") from None
        if not (math.isfinite(start) and math.isfinite(end)) or start < 0 or end < start or end > max_seconds:
            raise SpecError(f"audio part {i + 1}: start and end must be within 0 to {max_seconds} s, end not before start",
                            field="audio_parts", http_status=413 if math.isfinite(end) and end > max_seconds else 422)
        out.append((part["path"], start, end))
    return out
MODELS = os.environ.get("MOONPIE_AVATAR_MODELS", "")
SRC = os.environ.get("MOONPIE_AVATAR_SRC", "")
EMOTIONS = {
    "neutral": "a calm, natural expression",
    "happy": "a warm, happy expression and a genuine smile",
    "excited": "an excited, energetic expression",
    "serious": "a serious, focused expression",
    "calm": "a calm, reassuring expression",
    "confident": "a confident, assured expression",
    "sad": "a sad, subdued expression",
    "surprised": "a surprised expression with raised eyebrows",
}
# Diffusion steps per quality. Measured on a V100: LatentSync's U-Net is the floor (0.55 s per 16 frames per step),
# so "fast" also drops classifier-free guidance (half the work); see README "Measurements".
QUALITY = {"fast": {"lipsync": 8, "talk": 4}, "standard": {"lipsync": 14, "talk": 4}, "high": {"lipsync": 25, "talk": 6}}


def model_path(*parts: str) -> str:
    return str(Path(MODELS, *parts))


def _within(path: Path, roots: list[Path]) -> bool:
    return any(root == path or root in path.parents for root in roots)


def env_roots(name: str) -> list[Path]:
    return [Path(p).resolve() for p in os.environ.get(name, "").split(":") if p.strip()]


def describe(spec: dict[str, Any]) -> str:
    """The text prompt of the talk engine, from the style settings."""
    framing = {"head": "a close-up of the face and shoulders", "half_body": "a half-body shot, hands visible"}.get(spec["framing"], "a medium shot")
    gesture = spec["gesture"]
    if spec["framing"] == "head":
        hands = ""
    elif gesture < 0.2:
        hands = "hands calm and mostly still"
    elif gesture < 0.55:
        hands = "occasional natural hand gestures"
    else:
        hands = "expressive, animated hand gestures while explaining"
    head = spec["head_motion"]
    head_text = "head mostly steady" if head < 0.25 else "natural small head movements and nods" if head < 0.65 else "lively head movements, nodding and tilting"
    eyes = "looking directly into the camera with steady eye contact" if spec["eye_contact"] else "glancing around naturally"
    parts = [f"A real person talking to the camera, {framing}", EMOTIONS.get(spec["emotion"], EMOTIONS["neutral"]), head_text, eyes]
    if hands:
        parts.append(hands)
    parts.append("realistic, natural skin texture, sharp focus, steady camera, clear lip movements")
    text = ", ".join(parts) + "."
    if spec.get("prompt"):
        text += " " + spec["prompt"].strip()
    return text


class AvatarVideoWorker(Worker):
    def __init__(self):
        super().__init__()
        self.gpu_lock = threading.Lock()
        self.lipsync: Any = None
        self.talk: Any = None
        self.enhancer: Any = None
        self.loaded_at: float | None = None

    # ------------------------------------------------------------------ lifecycle
    def load(self, options, report):
        import torch
        report("starting CUDA", 0.2)
        if not torch.cuda.is_available():
            raise JobError("No GPU is visible to this worker", code="failed")
        torch.backends.cuda.matmul.allow_tf32 = False
        torch.cuda.init()
        self.loaded_at = time.time()
        report("ready", 1.0)
        return {"engines": "loaded on first use", "gpu": torch.cuda.get_device_name(0)}

    def _drop(self, which: str) -> None:
        import torch
        if which in ("lipsync", "all") and self.lipsync is not None:
            self.lipsync.unload()
            self.lipsync = None
        if which in ("talk", "all") and self.talk is not None:
            self.talk.unload()
            self.talk = None
        if which in ("enhance", "all") and self.enhancer is not None:
            self.enhancer.unload()
            self.enhancer = None
        gc.collect()
        torch.cuda.empty_cache()

    def unload(self) -> None:
        self._drop("all")

    def health(self):
        return {"engines": [n for n, v in (("lipsync", self.lipsync), ("talk", self.talk), ("enhance", self.enhancer)) if v is not None],
                "lipsync_weights": getattr(self.lipsync, "weights", None), "prep_version": PREP_VERSION}

    def self_check(self) -> list[Check]:
        checks = []
        try:
            from av_lib.enhance import _torchvision_shim
            _torchvision_shim()  # basicsr (GFPGAN, Real-ESRGAN) needs it with torchvision >= 0.17
        except Exception:  # noqa: BLE001
            pass
        for name in ("cv2", "mediapipe", "diffusers", "xformers", "gfpgan", "realesrgan", "insightface", "decord"):
            try:
                __import__(name)
                checks.append(Check(f"import {name}", True, True, "ok"))
            except Exception as exc:  # noqa: BLE001
                checks.append(Check(f"import {name}", False, True, str(exc)[:200]))
        ffmpeg = shutil.which(os.environ.get("MOONPIE_FFMPEG", "ffmpeg"))
        checks.append(Check("ffmpeg", bool(ffmpeg), True, ffmpeg or "ffmpeg is not on PATH"))
        for label, path in (("LatentSync source", Path(SRC, "LatentSync", "latentsync")), ("InfiniteTalk source", Path(SRC, "InfiniteTalk", "wan"))):
            checks.append(Check(label, path.is_dir(), True, str(path)))
        return checks

    # ------------------------------------------------------------------ helpers
    def profile_dir(self, value: str, ctx, write: bool) -> Path:
        d = Path(value).resolve()
        home = os.environ.get("MOONPIE_HOME")
        writable = env_roots("MOONPIE_WORKER_WRITE_ROOTS") + ([(Path(home) / "outputs").resolve()] if home else [])
        readable = writable + env_roots("MOONPIE_WORKER_READ_ROOTS") + [r.resolve() for r in read_roots_from_env()]
        if not readable:
            return d
        jobs = [Path(p).resolve() for p in (ctx.input_dir, ctx.output_dir) if p is not None]
        allowed = writable + jobs[-1:] if write else readable + jobs
        if not _within(d, allowed) or _within(d, denied_roots_from_env()):
            raise SpecError("profile_dir: path is outside the directories this worker may " + ("write" if write else "read"),
                            field="profile_dir")
        return d

    def input_path(self, ref: Any, ctx, label: str) -> Path:
        if isinstance(ref, dict) and "path" in ref:
            return ctx.resolve_input(ref["path"], label)
        data = ctx.read_blob(ref, 2 * 1024 ** 3, label)
        target = ctx.path(f"inputs/{label}.bin")
        target.write_bytes(data)
        return target

    @staticmethod
    def cancelled_fn(ctx):
        return lambda: ctx.cancelled

    def check(self, op, spec):
        if op == "render":
            if spec["engine"] == "talk" and spec["source"] == "portrait" and spec.get("portrait") is None and not spec.get("profile_dir"):
                raise SpecError("A portrait or a profile is needed", field="portrait")
            if spec.get("audio") is None and not spec.get("audio_parts"):
                raise SpecError("audio (or audio_parts) is required", field="audio")
            if spec["engine"] == "lipsync" and not spec.get("profile_dir") and spec.get("driving_video") is None:
                raise SpecError("Instant lip-sync needs a prepared profile with footage", field="profile_dir")
            if spec["background"] == "replace" and spec.get("background_image") is None and not spec.get("background_color"):
                raise SpecError("background replace needs background_image or background_color", field="background_image")
        return spec

    # ------------------------------------------------------------------ ops
    def run(self, job, ctx):
        op = job.op
        try:
            if op == "analyze":
                return self.analyze(job.spec, ctx)
            if op == "prepare_profile":
                return self.prepare(job.spec, ctx)
            if op == "render":
                return self.render(job.spec, ctx)
            if op == "train":
                return self.train(job.spec, ctx)
        except InterruptedError as exc:
            raise Cancelled() from exc
        except Exception as exc:  # noqa: BLE001
            text = str(exc) or type(exc).__name__
            if "out of memory" in text.lower():
                try:
                    import torch
                    torch.cuda.empty_cache()
                except Exception:  # noqa: BLE001
                    pass
                raise OutOfMemory(text[:400]) from exc
            if ctx.cancelled or text == "cancelled":
                raise Cancelled() from exc
            raise
        raise SpecError(f"unknown op {op}")

    # ---- analyze
    def analyze(self, spec, ctx):
        from av_lib import media as M
        path = self.input_path(spec["file"], ctx, "file")
        ctx.stage("reading the file", 0.02)
        info = M.probe(path) if not spec.get("still") else {"has_audio": False}
        still = bool(spec.get("still")) or not info.get("has_video", True)
        if not still and info.get("duration", 0) > spec["max_seconds"]:
            raise SpecError(f"The clip is longer than {spec['max_seconds'] // 60} minutes: cut it into shorter parts", field="file", http_status=413)
        audio_db = None if still or not info.get("has_audio") else M.mean_volume(path)
        ctx.stage("measuring the face, light and motion", 0.05)
        stats = Q.measure(str(path), still=still, audio_db=audio_db, progress=lambda f: ctx.progress(0.05 + 0.9 * f),
                          cancelled=self.cancelled_fn(ctx))
        ctx.check_cancelled()
        if not still:
            stats.width, stats.height = info["width"] or stats.width, info["height"] or stats.height
            stats.fps = info["fps"] or stats.fps
            stats.seconds = info["duration"] or stats.seconds
        checks = Q.assess(stats, step=spec.get("step"), framing=spec["framing"])
        report = {"verdict": Q.verdict(checks), "checks": [c.to_dict() for c in checks], "stats": stats.summary(), "step": spec.get("step")}
        with open(ctx.path("report.json"), "w", encoding="utf-8") as fh:
            json.dump(report, fh)
        ctx.add_output("report.json", "json")
        return report

    # ---- prepare
    def prepare(self, spec, ctx):
        from av_lib import media as M
        root = self.profile_dir(spec["profile_dir"], ctx, write=True)
        out = root / "prepared"
        clips_dir = out / "clips"
        clips_dir.mkdir(parents=True, exist_ok=True)
        old = {}
        if (out / "profile.json").is_file() and not spec["force"]:
            try:
                old = json.loads((out / "profile.json").read_text(encoding="utf-8"))
                if old.get("v") != PREP_VERSION:
                    old = {}
            except (OSError, ValueError):
                old = {}
        clips_meta: dict[str, Any] = {}
        segments: list[P.Segment] = []
        total = len(spec["clips"])
        for n, clip in enumerate(spec["clips"]):
            ctx.check_cancelled()
            cid = clip["id"]
            src = ctx.resolve_input(clip["path"], f"clips[{n}]")
            size = src.stat().st_size
            prev = (old.get("clips") or {}).get(cid)
            base = n / max(1, total)
            if clip.get("still"):
                continue
            target = clips_dir / f"{cid}.mp4"
            if prev and prev.get("source_size") == size and target.is_file():
                clips_meta[cid] = prev
                segments += [P.Segment.from_dict(s) for s in prev.get("segments", [])]
                continue
            ctx.stage(f"normalising clip {n + 1} of {total}", base)
            tmp = clips_dir / f".{cid}.tmp.mp4"
            M.normalize_clip(src, tmp, max_side=spec["max_side"], cancelled=self.cancelled_fn(ctx))
            os.replace(tmp, target)
            info = M.probe(target)
            ctx.stage(f"measuring clip {n + 1} of {total}", base + 0.4 / max(1, total))
            stats = Q.measure(str(target), max_frames=10 ** 9, stride=1, cancelled=self.cancelled_fn(ctx),
                              progress=lambda f, b=base: ctx.progress(b + 0.9 * f / max(1, total)))
            # Hand movement on an absolute scale (calibrated: ~2.5 resting jitter, ~8 talking with the hands).
            segs = P.windows_of_clip(cid, stats.per_frame, energy_cap=10.0)
            # Median face box (pixels of the normalised clip) for framing crops.
            box = self._median_face_box(str(target))
            clips_meta[cid] = {"path": str(target), "source_size": size, "frames": int(round(info["duration"] * 25)),
                               "width": info["width"], "height": info["height"], "has_audio": info["has_audio"],
                               "step": clip.get("step"), "face_box": box, "segments": [s.to_dict() for s in segs]}
            segments += segs
        if not segments:
            raise SpecError("No usable footage: every clip was missing a clear face for most of the time. Record yourself facing the camera.",
                            field="clips")
        ctx.stage("making the idle loop and the portrait", 0.92)
        idle = P.idle_segment(segments)
        assert idle is not None
        idle_clip = clips_meta[idle.clip]["path"]
        pieces = [P.Piece(idle.clip, idle.start, idle.end), P.Piece(idle.clip, idle.start, idle.end, reverse=True)]
        M.write_timeline(pieces, {idle.clip: idle_clip}, out / "idle.tmp.mp4")
        os.replace(out / "idle.tmp.mp4", out / "idle.mp4")
        portrait_frame = self._best_portrait(idle_clip, idle.start, idle.end)
        import cv2
        cv2.imwrite(str(out / "portrait.png"), portrait_frame)
        M.poster(out / "idle.mp4", out / "poster.jpg")
        readiness = Q.profile_readiness([{"seconds": c["frames"] / 25, "verdict": "good", "step": c.get("step")} for c in clips_meta.values()])
        profile = {"v": PREP_VERSION, "clips": clips_meta, "idle": idle.to_dict(), "segments": len(segments),
                   "kinds": {k: sum(1 for s in segments if s.kind == k) for k in ("calm", "talk", "gesture", "turn")},
                   "readiness": readiness, "prepared_at": time.time()}
        tmp = out / "profile.json.tmp"
        tmp.write_text(json.dumps(profile), encoding="utf-8")
        os.replace(tmp, out / "profile.json")
        return {"segments": len(segments), "clips": len(clips_meta), "kinds": profile["kinds"], "readiness": readiness,
                "prepared_dir": str(out)}

    @staticmethod
    def _median_face_box(path: str) -> list[float] | None:
        import cv2
        import mediapipe as mp
        cap = cv2.VideoCapture(path)
        total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        boxes = []
        det = mp.solutions.face_detection.FaceDetection(model_selection=1, min_detection_confidence=0.5)
        try:
            for index in range(0, max(1, total), max(1, total // 40)):
                cap.set(cv2.CAP_PROP_POS_FRAMES, index)
                ok, frame = cap.read()
                if not ok:
                    break
                h, w = frame.shape[:2]
                res = det.process(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
                if res.detections:
                    b = res.detections[0].location_data.relative_bounding_box
                    boxes.append((b.xmin * w, b.ymin * h, (b.xmin + b.width) * w, (b.ymin + b.height) * h))
        finally:
            det.close()
            cap.release()
        if not boxes:
            return None
        cols = list(zip(*boxes))
        return [round(sorted(c)[len(c) // 2], 1) for c in cols]

    @staticmethod
    def _best_portrait(path: str, start: int, end: int):
        import cv2
        from av_lib import media as M
        frames = M.read_frames(path, start, end)
        best, best_score = frames[0], -1.0
        for frame in frames[:: max(1, len(frames) // 25)]:
            score = cv2.Laplacian(cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY), cv2.CV_64F).var()
            if score > best_score:
                best, best_score = frame, score
        return best

    def _profile(self, root: Path) -> dict:
        path = root / "prepared" / "profile.json"
        if not path.is_file():
            raise SpecError("This profile is not prepared yet", field="profile_dir", http_status=409)
        data = json.loads(path.read_text(encoding="utf-8"))
        if data.get("v") != PREP_VERSION:
            raise SpecError("This profile was prepared by an older version: prepare it again", field="profile_dir", http_status=409)
        return data

    # ---- engines
    def _lipsync(self, ctx):
        if self.lipsync is None:
            self._drop("talk")
            from av_lib.lipsync import LipSyncEngine
            ctx.stage("loading LatentSync 1.6", None)
            self.lipsync = LipSyncEngine(str(Path(SRC, "LatentSync")), model_path("LatentSync-1.6"), model_path("sd-vae-ft-mse"))
            self.lipsync.load(lambda s, p: ctx.stage(s, None))
        return self.lipsync

    def _talk(self, ctx):
        if self.talk is None:
            self._drop("lipsync")
            from av_lib.talk import TalkEngine
            ctx.stage("loading InfiniteTalk (Wan 2.1 14B)", None)
            lora = model_path("loras", "Wan21_T2V_14B_lightx2v_cfg_step_distill_lora_rank32.safetensors")
            self.talk = TalkEngine(str(Path(SRC, "InfiniteTalk")), model_path("Wan2.1-I2V-14B-480P"),
                                   model_path("wan-comfy", "split_files", "diffusion_models", "wan2.1_i2v_480p_14B_fp8_e4m3fn.safetensors"),
                                   model_path("InfiniteTalk", "single", "infinitetalk.safetensors"), model_path("chinese-wav2vec2-base"),
                                   lora if Path(lora).is_file() else None, model_path("cache"))
            self.talk.load(lambda s, p: ctx.stage(s, None))
        return self.talk

    def _enhancer(self):
        if self.enhancer is None:
            from av_lib.enhance import Enhancer
            self.enhancer = Enhancer(model_path("enhance"), os.environ.get("MOONPIE_AVATAR_BIREFNET") or None)
        return self.enhancer

    # ---- render
    def render(self, spec, ctx):
        import torch
        from av_lib import enhance as E
        from av_lib import media as M
        t0 = time.monotonic()
        timings: dict[str, float] = {}
        work = ctx.path("work")
        work.mkdir(parents=True, exist_ok=True)
        cancelled = self.cancelled_fn(ctx)
        audio = work / "speech.wav"
        if spec.get("audio_parts"):
            # A translation: each line spoken on its own, laid back on the original timeline (plan.retime).
            timed = check_audio_parts(spec["audio_parts"], spec["max_seconds"])
            parts = [(self.input_path({"path": path}, ctx, "audio_parts"), start, end) for path, start, end in timed]
            durations = [M.audio_seconds(path) for path, _, _ in parts]
            placed, total = P.retime([(a, b) for _, a, b in parts], durations)
            # Before the timeline buffer is allocated (total x 16 kHz floats): a part may not stretch it past the limit.
            if total > spec["max_seconds"]:
                raise SpecError(f"The speech is {total:.0f} s long; at most {spec['max_seconds']} s", field="audio", http_status=413)
            M.compose_parts([(str(path), pl.start, pl.speed) for (path, _, _), pl in zip(parts, placed)], audio, total)
            timings["retimed_lines"] = len(parts)
        else:
            audio_src = self.input_path(spec["audio"], ctx, "audio")
            M.extract_audio(audio_src, audio, 16000)
        seconds = M.audio_seconds(audio)
        if seconds < 0.3:
            raise SpecError("The speech is too short", field="audio")
        if seconds > spec["max_seconds"]:
            raise SpecError(f"The speech is {seconds:.0f} s long; at most {spec['max_seconds']} s", field="audio", http_status=413)
        frames = int(round(seconds * 25))
        root = self.profile_dir(spec["profile_dir"], ctx, write=False) if spec.get("profile_dir") else None
        profile = self._profile(root) if root else None
        engine = spec["engine"]
        steps = spec.get("steps") or QUALITY[spec["quality"]][engine]
        seed = spec["seed"] if spec.get("seed") is not None else int.from_bytes(os.urandom(3), "big")
        crop = None
        src_w = src_h = 0
        # 1. The driving video: the person's own segments chosen for the asked style (lipsync, talk from footage).
        driving = None
        if spec.get("driving_video") is not None and engine == "lipsync":
            # An existing video lip-synced again (video translate): its own frames drive, played forward then backward
            # when the new speech is longer.
            ctx.stage("reading the original video", 0.02)
            src = self.input_path(spec["driving_video"], ctx, "driving_video")
            norm = work / "original25.mp4"
            M.normalize_clip(src, norm, max_side=1920, cancelled=cancelled)
            info0 = M.probe(norm)
            n = max(16, int(round(info0["duration"] * 25)))
            src_w, src_h = info0["width"], info0["height"]
            pieces = P.driving_timeline([P.Segment("orig", 0, n)], frames, seed=seed, crossfade=0)
            driving = str(work / "driving.mp4")
            with ctx.timer("driving video"):
                M.write_timeline(pieces, {"orig": str(norm)}, driving, cancelled=cancelled)
        elif profile and (engine == "lipsync" or spec["source"] == "footage"):
            ctx.stage("choosing your footage", 0.02)
            segments = [P.Segment.from_dict(s) for c in profile["clips"].values() for s in c["segments"]]
            pieces = P.driving_timeline(segments, frames, gesture=spec["gesture"], head_motion=spec["head_motion"],
                                        eye_contact=1.0 if spec["eye_contact"] else 0.3, seed=seed)
            clips = {cid: c["path"] for cid, c in profile["clips"].items()}
            first = profile["clips"][pieces[0].clip]
            src_w, src_h = first["width"], first["height"]
            box = first.get("face_box")
            transform = None
            if spec["framing"] in ("head", "half_body") or spec["aspect"] != "source":
                crop = E.framing_rect(tuple(box) if box else (src_w * 0.4, src_h * 0.2, src_w * 0.6, src_h * 0.5),
                                      src_w, src_h, spec["framing"], spec["aspect"])
                x, y, w, h = crop
                transform = lambda f, x=x, y=y, w=w, h=h: f[y:y + h, x:x + w]  # noqa: E731
                src_w, src_h = w, h
            driving = str(work / "driving.mp4")
            with ctx.timer("driving video"):
                M.write_timeline(pieces, clips, driving, size=None, transform=transform, cancelled=cancelled)
            crop = None  # already applied
        # 2. The talking video at the engine's resolution.
        raw = str(work / "raw.mp4")
        peak = 0
        with self.gpu_lock:
            torch.cuda.reset_peak_memory_stats()
            if engine == "lipsync":
                eng = self._lipsync(ctx)
                ctx.stage("lip-syncing", 0.1)
                weights = None
                if spec.get("lipsync_weights"):
                    weights = str(ctx.resolve_input(spec["lipsync_weights"]["path"], "lipsync_weights"))
                with ctx.timer("lipsync"):
                    guidance = 1.0 if spec["quality"] == "fast" else spec["lip_sync_strength"]
                    info = eng.run(driving, str(audio), raw, str(work / "ls"), steps=steps, guidance=guidance,
                                   seed=seed, checkpoint=weights, progress=lambda f, m: ctx.progress(0.1 + 0.6 * f, m), cancelled=cancelled)
            else:
                eng = self._talk(ctx)
                ctx.stage("generating the talking video", 0.1)
                if spec["source"] == "footage" and driving:
                    cond = driving
                else:
                    if spec.get("portrait") is not None:
                        cond = str(self.input_path(spec["portrait"], ctx, "portrait"))
                    elif root is not None:
                        cond = str(root / "prepared" / "portrait.png")
                    else:
                        raise SpecError("No portrait", field="portrait")
                    import cv2
                    img = cv2.imread(cond)
                    if img is None:
                        raise SpecError("The portrait could not be read", field="portrait")
                    src_h, src_w = img.shape[:2]
                import soundfile as sf
                speech, _ = sf.read(str(audio), dtype="float32")
                if speech.ndim > 1:
                    speech = speech.mean(axis=1)
                try:
                    import pyloudnorm as pyln
                    meter = pyln.Meter(16000)
                    loud = meter.integrated_loudness(speech)
                    if abs(loud) < 100:
                        speech = pyln.normalize.loudness(speech, loud, -23).astype("float32")
                except Exception:  # noqa: BLE001
                    pass
                prompt = describe(spec)
                with ctx.timer("talk"):
                    started = time.monotonic()
                    # fast: no audio guidance (one model call per step instead of two; measured ~123 s per call at
                    # 480p on a V100), otherwise lip_sync_strength + 0.5 (InfiniteTalk's lightx2v setting is 2).
                    audio_guide = 1.0 if spec["quality"] == "fast" else spec["lip_sync_strength"] + 0.5
                    video = eng.generate(cond, speech, prompt, str(work / "it"), steps=steps, audio_guide=audio_guide,
                                         seed=seed, color_correction=1.0, progress=lambda f, m: ctx.progress(0.1 + 0.6 * f, m),
                                         cancelled=cancelled)
                    elapsed = time.monotonic() - started
                ctx.stage("writing frames", 0.72)
                frames_np = ((video.clamp(-1, 1) + 1) * 127.5).to(torch.uint8).permute(1, 2, 3, 0).cpu().numpy()  # T H W C (RGB)
                height, width = frames_np.shape[1:3]
                writer = M.FrameWriter(raw, width, height, 25, crf=12, audio=audio)
                try:
                    for f in frames_np:
                        writer.write(f[:, :, ::-1].copy())
                    writer.close()
                except BaseException:
                    writer.abort()
                    raise
                info = {"frames": int(frames_np.shape[0]), "seconds": round(elapsed, 2), "prompt": prompt,
                        "seconds_per_video_second": round(elapsed / max(seconds, 0.01), 2), "steps": steps}
                del video, frames_np
            peak = torch.cuda.max_memory_allocated() >> 20
            # 3. Finishing: background, face, size, fps.
            ctx.stage("finishing", 0.75)
            raw_info = M.probe(raw)
            src_w, src_h = raw_info["width"], raw_info["height"]
            target = spec["aspect"] if spec["aspect"] != "source" else f"{src_w}:{src_h}"
            num, den = (float(v) for v in target.split(":"))
            if abs(num / den - src_w / src_h) > 0.02:
                # Generated at the engine's own aspect: cut the asked one around the upper middle (where the face is).
                crop = E.framing_rect((src_w * 0.4, src_h * 0.15, src_w * 0.6, src_h * 0.45), src_w, src_h, "auto", target)
            out_w, out_h = E.output_size(target, spec["resolution"], src_w, src_h)
            with ctx.timer("finishing"):
                post = self._enhancer().process(raw, str(audio), str(ctx.path("video.mp4")), size=(out_w, out_h), crop=crop,
                                                background=spec["background"],
                                                background_image=str(self.input_path(spec["background_image"], ctx, "background_image")) if spec.get("background_image") is not None else None,
                                                background_color=spec.get("background_color") or "#00B140",
                                                face_restore=spec["face_restore"], face_strength=spec["face_strength"],
                                                upscale="auto" if spec["upscale"] else "off", fps=spec["fps"],
                                                progress=lambda f, m: ctx.progress(0.75 + 0.23 * f, m), cancelled=cancelled)
        M.poster(ctx.path("video.mp4"), ctx.path("poster.jpg"), at=min(1.0, seconds / 2))
        ctx.add_output("video.mp4", "video", width=post["width"], height=post["height"], fps=spec["fps"], seconds=round(seconds, 2))
        ctx.add_output("poster.jpg", "image")
        if not spec.get("keep_work"):
            shutil.rmtree(work, ignore_errors=True)
        total = time.monotonic() - t0
        timings.update({t["name"]: t["seconds"] for t in ctx.timings()})
        return {"engine": engine, "seconds": round(seconds, 2), "frames": frames, "width": post["width"], "height": post["height"],
                "fps": spec["fps"], "steps": steps, "seed": seed, "render_seconds": round(total, 1),
                "seconds_per_video_second": round(total / max(seconds, 0.01), 2), "engine_info": info, "peak_vram_mb": peak,
                "timings": timings, "trained_weights": bool(spec.get("lipsync_weights"))}

    # ---- train
    def train(self, spec, ctx):
        import torch
        from av_lib import train_lipsync as T
        root = self.profile_dir(spec["profile_dir"], ctx, write=False)
        profile = self._profile(root)
        clips = [c["path"] for c in profile["clips"].values() if c.get("has_audio")]
        if not clips:
            raise SpecError("The profile has no clip with sound: training pairs your mouth with your voice", field="profile_dir")
        with self.gpu_lock:
            self._drop("all")
            os.chdir(str(Path(SRC, "LatentSync")))
            if str(Path(SRC, "LatentSync")) not in sys.path:
                sys.path.insert(0, str(Path(SRC, "LatentSync")))
            from av_lib.lipsync import LipSyncEngine
            LipSyncEngine(str(Path(SRC, "LatentSync")), model_path("LatentSync-1.6"))._prepare_tree()
            torch.cuda.reset_peak_memory_stats()
            ctx.stage("aligning your face in every frame", 0.02)
            data_dir = ctx.path("dataset")
            t0 = time.monotonic()
            ds = T.prepare_dataset(clips, str(data_dir), src_dir=str(Path(SRC, "LatentSync")), max_pieces=spec["max_pieces"],
                                   progress=lambda f, m: ctx.progress(0.02 + 0.13 * f, m), cancelled=self.cancelled_fn(ctx))
            prep_seconds = time.monotonic() - t0
            if ds["pieces"] < 6:
                raise SpecError(f"Only {ds['pieces']} usable 5-second pieces of footage with your face and voice: record at least a minute more", field="profile_dir")
            ctx.stage("training", 0.15)
            metrics = open(ctx.path("metrics.jsonl"), "w", encoding="utf-8")

            def on_step(step, total, point):
                metrics.write(json.dumps(point) + "\n")
                if step % 10 == 0 or step == total:
                    metrics.flush()
                    ctx.progress(0.15 + 0.83 * step / total, f"step {step} of {total}, loss {point['loss']:.4f}", metric=point)
            try:
                result = T.train(str(data_dir), str(ctx.path("lipsync.safetensors")), src_dir=str(Path(SRC, "LatentSync")), vae_dir=model_path("sd-vae-ft-mse"),
                                 steps=spec["steps"], lr=spec["lr"], seed=spec["seed"], pixel_loss=spec["pixel_loss"],
                                 on_step=on_step, cancelled=self.cancelled_fn(ctx), log=lambda m: ctx.log(m))
            finally:
                metrics.close()
                gc.collect()
                torch.cuda.empty_cache()
        ctx.add_output("lipsync.safetensors", "weights")
        ctx.add_output("metrics.jsonl", "json")
        if not spec.get("keep_dataset"):
            shutil.rmtree(data_dir, ignore_errors=True)
        return {"steps": result["steps"], "train_seconds": result["seconds"], "prepare_seconds": round(prep_seconds, 1),
                "pieces": ds["pieces"], "footage_seconds": ds["seconds"], "final_loss": result["final_loss"],
                "peak_vram_mb": result["peak_vram_mb"]}


if __name__ == "__main__":
    main(AvatarVideoWorker)
