#!/usr/bin/env python3
"""Moon-Pie worker `cutout`: background removal with BiRefNet (MIT). RGBA PNG at the input size.

Ported from the legacy ai3d/cutout/cutout_api.py.

    MOONPIE_WORKER_TOKEN=... python workers/cutout/worker.py --port 9442 [--load]
    python workers/cutout/worker.py --self-check
"""
from __future__ import annotations

import gc
import io
import os
import re
import sys
import threading
import uuid
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))

from moonpie_worker import JobError, SpecError, Worker, main  # noqa: E402
from moonpie_worker.errors import OutOfMemory  # noqa: E402
from moonpie_worker import sysutil  # noqa: E402

DEFAULT_MODEL = "ZhengPeng7/BiRefNet"
MODEL_ID = os.environ.get("CUTOUT_MODEL", DEFAULT_MODEL)


def pinned_revision(manifest: dict[str, Any], model_id: str = MODEL_ID) -> str:
    """The commit from_pretrained may load. trust_remote_code executes the repo's birefnet.py, so it is never "main":
    the manifest's pinned download revision for the default model, CUTOUT_MODEL_REVISION (a 40-hex commit) otherwise."""
    override = os.environ.get("CUTOUT_MODEL_REVISION", "").strip()
    if override:
        revision = override
    else:
        revision = next((str(d.get("revision") or "") for d in manifest.get("downloads", [])
                         if isinstance(d, dict) and d.get("repo") == model_id), "")
    if not re.fullmatch(r"[0-9a-f]{40}", revision):
        raise JobError(f"{model_id}: no pinned commit to load (set CUTOUT_MODEL_REVISION to a 40-hex commit id); "
                       "the model's code runs with trust_remote_code, so a branch name is not accepted", code="failed")
    return revision
DEVICE = "cuda:0"
# Pose models of op `video_prep` (TorchScript, Apache-2.0): see pose.py and the manifest's downloads.
POSE_DIR = Path(os.environ.get("CUTOUT_POSE_DIR", "") or (Path(os.environ.get("MOONPIE_RUNTIME", "")) / "models" / "dwpose"))
POSE_FILES = {"det": "yolox_l.torchscript.pt", "pose": "dw-ll_ucoco_384_bs5.torchscript.pt"}
MAX_PREP_FRAMES = 4096
try:  # frames per BiRefNet pass; 1 keeps the peak VRAM of a single cutout (measure before raising)
    MASK_BATCH = max(1, min(8, int(os.environ.get("CUTOUT_MASK_BATCH", "1"))))
except ValueError:
    MASK_BATCH = 1


class CutoutWorker(Worker):
    supports_park = True

    def __init__(self):
        super().__init__()
        self.model: Any = None
        self.parked = False
        self.prep: Any = None
        self.pose: Any = None          # pose.PoseModels, loaded by the first video_prep job
        self.pose_device = DEVICE
        self.lock = threading.RLock()  # the legacy service ran one inference at a time under this lock

    # ------------------------------------------------------------------ lifecycle
    def load(self, options, report):
        from torchvision import transforms
        from transformers import AutoModelForImageSegmentation
        with self.lock:
            if self.model is not None and self.parked:
                report("moving the model back to the GPU", 0.3)
                self.model.to(DEVICE).half()  # legacy /internal/place
            elif self.model is None:
                report("loading BiRefNet", 0.05)
                revision = pinned_revision(self.manifest)
                self.model = AutoModelForImageSegmentation.from_pretrained(
                    MODEL_ID, revision=revision, trust_remote_code=True).eval().to(DEVICE).half()
            self.parked = False
            if self.prep is None:
                self.prep = transforms.Compose([transforms.Resize((1024, 1024)), transforms.ToTensor(),
                                                transforms.Normalize([0.485, 0.456, 0.406], [0.229, 0.224, 0.225])])
        report("ready", 1.0)
        return {"dtype": "fp16", "input_size": 1024}

    def park(self) -> None:
        """Legacy /internal/offload: weights to host RAM, VRAM freed, CUDA context stays."""
        import torch
        with self.lock:
            if self.model is not None:
                self.model.to("cpu")
                self.pose = None  # small; loaded again by the next video_prep job
                torch.cuda.empty_cache()
                self.parked = True

    def unload(self) -> None:
        with self.lock:
            self.model = None
            self.pose = None
            self.parked = False
        gc.collect()
        sysutil.release_cuda()

    def health(self):
        return {"model": MODEL_ID, "license": "MIT", "dtype": "fp16", "input_size": 1024, "parked": self.parked}

    # ------------------------------------------------------------------ jobs
    def run(self, job, ctx):
        if getattr(job, "op", None) == "video_prep":
            return self.run_video_prep(job, ctx)
        import torch
        from PIL import Image
        from torchvision import transforms
        raw = ctx.read_blob(job.spec["image"], None, "image")  # the legacy service had no size limit of its own
        try:
            image = Image.open(io.BytesIO(raw)).convert("RGB")
        except Exception as exc:  # noqa: BLE001 - PIL raises several types for undecodable data
            raise SpecError("image could not be decoded", field="image") from exc
        del raw
        ctx.check_cancelled()
        ctx.stage("removing background", 0.1)
        with self.lock:
            model = self.model
            if model is None or self.parked:
                raise JobError("Background model is still loading", code="failed", http_status=503)
            try:
                with torch.inference_mode():
                    x = self.prep(image).unsqueeze(0).to(DEVICE).half()
                    mask = model(x)[-1].sigmoid().float().cpu()[0].squeeze()
                    del x
            except Exception as exc:  # noqa: BLE001
                text = str(exc) or type(exc).__name__
                if isinstance(exc, torch.cuda.OutOfMemoryError) or "out of memory" in text.lower():
                    torch.cuda.empty_cache()
                    raise OutOfMemory(text[:400]) from exc
                raise
        ctx.progress(0.8)
        alpha = transforms.ToPILImage()(mask).resize(image.size, Image.LANCZOS)
        image.putalpha(alpha)
        target = ctx.path("image.png")
        tmp = target.with_name(f".image.{uuid.uuid4().hex}.part")
        try:
            with open(tmp, "wb") as fh:
                image.save(fh, "PNG")
            os.replace(tmp, target)
        finally:
            tmp.unlink(missing_ok=True)
        ctx.add_output("image.png", "image", width=image.width, height=image.height)
        return {"width": image.width, "height": image.height, "has_alpha": True, "model": MODEL_ID,
                "peak_vram_mb": torch.cuda.max_memory_allocated() >> 20}


    # ------------------------------------------------------------------ video_prep (recast)
    def _pose_models(self, ctx):
        """The detector and the pose model, loaded on first use. They follow BiRefNet's GPU; a build of the traced
        models that refuses the GPU falls back to the CPU (slower, same result)."""
        import pose as pose_lib
        if self.pose is not None:
            return self.pose
        paths = {key: POSE_DIR / name for key, name in POSE_FILES.items()}
        missing = [str(path) for path in paths.values() if not path.is_file()]
        if missing:
            raise JobError("The pose model files are missing: " + ", ".join(missing), code="failed", http_status=503)
        device = os.environ.get("CUTOUT_POSE_DEVICE", "").strip() or DEVICE
        ctx.stage("loading the pose model", 0.02)
        try:
            self.pose = pose_lib.PoseModels(str(paths["det"]), str(paths["pose"]), device=device)
            import numpy as np
            self.pose.detect(np.zeros((64, 64, 3), dtype=np.uint8))  # proves the traced graph runs on this device
            self.pose.keypoints(np.zeros((64, 64, 3), dtype=np.uint8), np.array([[0, 0, 63, 63, 1.0]], dtype=np.float32))
        except Exception as exc:  # noqa: BLE001
            if device == "cpu":
                raise
            ctx.log(f"pose models do not run on {device} ({type(exc).__name__}: {str(exc)[:200]}); using the CPU")
            self.pose = pose_lib.PoseModels(str(paths["det"]), str(paths["pose"]), device="cpu")
        self.pose_device = self.pose.device
        return self.pose

    def _masks(self, images):
        """BiRefNet foreground masks (PIL L at each image's size) for a few RGB PIL images at once."""
        import torch
        from PIL import Image
        from torchvision import transforms
        with torch.inference_mode():
            x = torch.stack([self.prep(image) for image in images]).to(DEVICE).half()
            out = self.model(x)[-1].sigmoid().float().cpu()
            del x
        return [transforms.ToPILImage()(out[n].squeeze()).resize(images[n].size, Image.BILINEAR) for n in range(len(images))]

    def run_video_prep(self, job, ctx):
        """Per-frame person mask and pose picture for a folder of frames (the first half of a recast).

        Reads <frames_dir>/<i:05d>.png for i = start .. start+count-1 and writes pose/<i:05d>.png (the OpenPose-style
        skeleton on black) and mask/<i:05d>.png (white = the person) at the same size, plus prep.json and a preview."""
        import json
        import numpy as np
        import torch
        from PIL import Image
        import pose as pose_lib
        spec = job.spec
        start, count = int(spec.get("start") or 0), int(spec["count"])
        if not 1 <= count <= MAX_PREP_FRAMES:
            raise SpecError(f"count must be between 1 and {MAX_PREP_FRAMES}", field="count")
        want_mask, want_pose = spec.get("mask", True) is not False, spec.get("pose", True) is not False
        want_faces = spec.get("face_crops") is True
        face_dir = ctx.path("face/00000.png").parent if want_faces else None
        last_face = None
        everyone = spec.get("person", "largest") == "all"
        files = [ctx.resolve_input(os.path.join(str(spec["frames_dir"]), f"{start + i:05d}.png"), f"frame {start + i}")
                 for i in range(count)]
        pose_dir, mask_dir = ctx.path("pose/00000.png").parent, ctx.path("mask/00000.png").parent
        with self.lock:
            if self.model is None or self.parked:
                raise JobError("Background model is still loading", code="failed", http_status=503)
            models = self._pose_models(ctx)
            frames: list[dict[str, Any]] = []
            previous = None
            found = 0
            try:
                for first in range(0, count, MASK_BATCH):
                    ctx.check_cancelled()
                    chunk = list(range(first, min(count, first + MASK_BATCH)))
                    images = [Image.open(files[i]).convert("RGB") for i in chunk]
                    masks = self._masks(images) if want_mask else [None] * len(chunk)
                    for n, i in enumerate(chunk):
                        image = images[n]
                        bgr = np.ascontiguousarray(np.asarray(image)[:, :, ::-1])
                        boxes = models.detect(bgr)
                        pick = pose_lib.follow(boxes, previous)
                        chosen = boxes if everyone else (boxes[[pick]] if pick is not None else boxes[:0])
                        people = models.keypoints(bgr, chosen) if len(chosen) and (want_pose or want_faces) else []
                        if pick is not None:
                            previous = boxes[pick]
                            found += 1
                        name = f"{start + i:05d}.png"
                        if want_pose:
                            picture = pose_lib.draw_pose(image.width, image.height, people,
                                                         hands=spec.get("hands", True) is not False,
                                                         face=spec.get("face", True) is not False)
                            Image.fromarray(picture).save(pose_dir / name, compress_level=1)
                        if want_faces:
                            # The face of the person followed, 512 x 512 (black until a face was seen; the last box
                            # is kept through frames where the face is hidden).
                            box = pose_lib.face_box(*people[0], image.width, image.height) if people else None
                            last_face = box or last_face
                            crop = image.crop(last_face).resize((512, 512), Image.BILINEAR) if last_face else Image.new("RGB", (512, 512))
                            crop.save(face_dir / name, compress_level=1)
                        if want_mask:
                            mask = masks[n].point(lambda v: 255 if v >= 128 else 0)
                            # Only the person: the mask may not reach beyond the (padded) box of the person followed.
                            region = previous if not everyone else None
                            if region is not None:
                                limited = Image.new("L", mask.size, 0)
                                box = pose_lib.box_region(image.width, image.height, region)
                                limited.paste(mask.crop(box), box)
                                mask = limited
                            mask.save(mask_dir / name, compress_level=1)
                        frames.append({"frame": start + i, "people": int(boxes.shape[0]),
                                       "box": [round(float(v), 1) for v in previous[:4]] if previous is not None else None,
                                       "points": pose_lib.summary(*people[0]) if people else None})
                    ctx.stage(f"reading the movement: frame {min(count, first + MASK_BATCH)} of {count}",
                              0.05 + 0.9 * min(count, first + MASK_BATCH) / count)
            except Exception as exc:  # noqa: BLE001
                text = str(exc) or type(exc).__name__
                if isinstance(exc, torch.cuda.OutOfMemoryError) or "out of memory" in text.lower():
                    torch.cuda.empty_cache()
                    raise OutOfMemory(text[:400]) from exc
                raise
        with open(ctx.path("prep.json"), "w", encoding="utf-8") as fh:
            json.dump({"start": start, "count": count, "frames_with_person": found, "frames": frames}, fh)
        ctx.add_output("prep.json", "data")
        if want_pose:
            picks = sorted({0, count // 3, 2 * count // 3, count - 1})
            tiles = [Image.open(pose_dir / f"{start + i:05d}.png").convert("RGB") for i in picks]
            sheet = Image.new("RGB", (sum(t.width for t in tiles), tiles[0].height))
            x = 0
            for tile in tiles:
                sheet.paste(tile, (x, 0))
                x += tile.width
            sheet.thumbnail((1600, 400))
            sheet.save(ctx.path("preview.jpg"), quality=85)
            ctx.add_output("preview.jpg", "preview")
        return {"start": start, "count": count, "frames_with_person": found, "pose": want_pose, "mask": want_mask,
                "pose_dir": str(pose_dir) if want_pose else None, "mask_dir": str(mask_dir) if want_mask else None,
                "face_dir": str(face_dir) if want_faces else None,
                "pose_device": str(self.pose_device), "model": MODEL_ID, "pose_model": "DWPose-L (384x288) + YOLOX-L",
                "peak_vram_mb": torch.cuda.max_memory_allocated() >> 20}


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    main(CutoutWorker)
