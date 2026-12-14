#!/usr/bin/env python3
"""Image upscale worker: Real-ESRGAN x4plus / x2plus (BSD-3-Clause), tiled, 2x to 8x.

Pictures are made fast at about 1024 px and enlarged here: 2x (2048), 4x (4096) or 8x (8192, "8K"). Each pass runs
the network tile by tile, so VRAM stays near 2 GB whatever the picture size; the result is assembled in host RAM.

Passes (`plan_passes`): the 4x network while at least 2.5x is still needed, else the 2x one; a last Lanczos resize
lands on the exact asked size. Without the 2x checkpoint, Lanczos does the last step. So 8x is 4x then 2x, 4x is
one pass, 2x is one 2x pass, 3x is 4x then a Lanczos step down.

Transparency (a cutout) is kept: the alpha channel is enlarged with Lanczos, the colours by the network.

fp16 on CUDA (Real-ESRGAN's own default, fine on V100), fp32 on the CPU (tests only: a CPU is ~100x slower).
"""
from __future__ import annotations

import os
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from moonpie_worker import Cancelled, JobError, SpecError, Worker, main  # noqa: E402
from moonpie_worker import sysutil  # noqa: E402

MODEL_ID = "xinntao/Real-ESRGAN"
CHECKPOINTS = {4: "RealESRGAN_x4plus.pth", 2: "RealESRGAN_x2plus.pth"}
#: Largest side of a result. 8192 x 8192 is 67 megapixels (~200 MB of RGB in RAM, ~100-150 MB as PNG).
MAX_SIDE = int(os.environ.get("UPSCALE_MAX_SIDE", "8192"))
#: Largest side of a source picture.
MAX_SOURCE_SIDE = 4096
#: Tile size in source pixels and the context added around each tile (cut off again after the pass, so no seams).
TILE = int(os.environ.get("UPSCALE_TILE", "512"))
TILE_PAD = 16


def models_dir() -> Path:
    return Path(os.environ.get("UPSCALE_MODELS", "") or ".").expanduser()


def plan_passes(scale: float, have: set[int]) -> list[int]:
    """The network factors to run, in order, for an overall `scale` (a final resize fixes the rest)."""
    if 4 not in have and 2 not in have:
        raise RuntimeError("no upscaler checkpoint is loaded")
    passes: list[int] = []
    reached = 1.0
    while reached * 1.01 < scale:
        left = scale / reached
        if left >= 2.5 and 4 in have:
            factor = 4
        elif 2 in have:
            factor = 2
        elif not passes:
            factor = 4        # only the 4x network: one pass, then shrink
        else:
            break             # only the 4x network: Lanczos covers the last <2.5x
        passes.append(factor)
        reached *= factor
    return passes


def target_size(width: int, height: int, scale: float, max_side: int = MAX_SIDE) -> tuple[int, int, float]:
    """The result size for `scale`, shrunk (same proportions) so its long side stays within `max_side`."""
    scale = min(scale, max_side / max(width, height))
    return max(1, round(width * scale)), max(1, round(height * scale)), scale


def tiles(width: int, height: int, tile: int) -> list[tuple[int, int, int, int]]:
    """Tile boxes (x0, y0, x1, y1) covering a picture, row by row."""
    out = []
    for y in range(0, height, tile):
        for x in range(0, width, tile):
            out.append((x, y, min(x + tile, width), min(y + tile, height)))
    return out


def run_tiled(net, picture, factor: int, device, dtype, tile: int = TILE, pad: int = TILE_PAD, on_tile=None):
    """Upscale an RGB float tensor (3, H, W) in 0..1 on the CPU by `factor`; returns a uint8 tensor (3, H*f, W*f).

    Each tile gets `pad` pixels of the real neighbourhood on every side (less at the picture's edge), is run alone,
    and only its own area of the result is kept, so the tiles meet without seams. The 2x network folds the picture
    into 2x2 blocks first, so each tile it sees is made even in size (reflection padding, cropped off after).
    """
    import torch
    import torch.nn.functional as F
    _, height, width = picture.shape
    out = torch.empty((3, height * factor, width * factor), dtype=torch.uint8)
    boxes = tiles(width, height, tile)
    for n, (x0, y0, x1, y1) in enumerate(boxes):
        px0, py0 = max(0, x0 - pad), max(0, y0 - pad)
        px1, py1 = min(width, x1 + pad), min(height, y1 + pad)
        piece = picture[:, py0:py1, px0:px1].unsqueeze(0).to(device=device, dtype=dtype)
        extra_h, extra_w = (py1 - py0) % 2, (px1 - px0) % 2
        if factor == 2 and (extra_h or extra_w):
            piece = F.pad(piece, (0, extra_w, 0, extra_h), mode="reflect" if min(piece.shape[-2:]) > 1 else "replicate")
        with torch.no_grad():  # not inference_mode: the result is written into a normal tensor below
            result = net(piece)
        left, top = (x0 - px0) * factor, (y0 - py0) * factor
        keep = result[0, :, top:top + (y1 - y0) * factor, left:left + (x1 - x0) * factor]
        out[:, y0 * factor:y1 * factor, x0 * factor:x1 * factor] = (keep.float().clamp_(0, 1) * 255).round_().to("cpu", torch.uint8)
        if on_tile:
            on_tile(n + 1, len(boxes))
    return out


class UpscaleWorker(Worker):
    supports_park = True

    def __init__(self):
        super().__init__()
        self.nets: dict[int, object] = {}
        self.on_gpu = False
        self.gpu_lock = threading.RLock()
        self.device_name: str | None = None
        self.device = "cpu"
        self.dtype = None

    # ------------------------------------------------------------------ model
    def load(self, options, report):
        import torch
        import rrdbnet
        cpu = os.environ.get("UPSCALE_ALLOW_CPU") == "1" and not torch.cuda.is_available()
        if not cpu and not torch.cuda.is_available():
            raise RuntimeError("CUDA is unavailable")
        self.device = "cpu" if cpu else "cuda:0"
        self.dtype = torch.float32 if cpu else torch.float16
        self.device_name = "cpu" if cpu else torch.cuda.get_device_name(0)
        with self.gpu_lock:
            if not self.nets:
                report("loading weights", 0.2)
                for factor, name in CHECKPOINTS.items():
                    path = models_dir() / name
                    if path.is_file():
                        self.nets[factor] = rrdbnet.load_checkpoint(str(path), factor)
                if 4 not in self.nets:
                    raise RuntimeError(f"{CHECKPOINTS[4]} is missing from {models_dir()}")
            report("moving to the GPU", 0.7)
            for net in self.nets.values():
                net.to(device=self.device, dtype=self.dtype)
            self.on_gpu = True
            if not cpu:
                # First call pays cuDNN's algorithm search; do it now on a small picture rather than in the first job.
                report("warming up", 0.9)
                with torch.inference_mode():
                    for net in self.nets.values():
                        net(torch.zeros((1, 3, 64, 64), device=self.device, dtype=self.dtype))
                torch.cuda.empty_cache()
        allocated = round(torch.cuda.memory_allocated(0) / 1024**3, 2) if not cpu else 0
        return {"allocated_gib": allocated, "networks": sorted(self.nets)}

    def park(self) -> None:
        import torch
        with self.gpu_lock:
            for net in self.nets.values():
                net.to("cpu")
            self.on_gpu = False
            if torch.cuda.is_available():
                torch.cuda.empty_cache()

    def unload(self) -> None:
        with self.gpu_lock:
            self.nets = {}
            self.on_gpu = False
        sysutil.release_cuda()

    def health(self):
        return {"model": MODEL_ID, "visible_gpu": self.device_name, "on_gpu": self.on_gpu,
                "networks": sorted(self.nets), "max_side": MAX_SIDE, "tile": TILE,
                "parked": bool(self.nets) and not self.on_gpu}

    # ------------------------------------------------------------------ validation
    def check(self, op, spec):
        if op == "upscale" and not 1 < spec["scale"] <= 8:
            raise SpecError("scale must be more than 1 and at most 8", field="scale")
        return spec

    # ------------------------------------------------------------------ jobs
    def run(self, job, ctx):
        if job.op != "upscale":
            raise SpecError(f"Unknown op {job.op}")
        return self.op_upscale(job.spec, ctx)

    def _open(self, ctx, ref):
        from PIL import Image, ImageOps
        if not (isinstance(ref, dict) and "path" in ref):
            raise SpecError("source must be {\"path\": ...}", field="source")
        path = ctx.resolve_input(ref["path"], "source")
        try:
            with Image.open(path) as image:
                if max(image.size) > MAX_SOURCE_SIDE:
                    raise SpecError(f"The picture is {image.width} x {image.height}: upscale pictures up to "
                                    f"{MAX_SOURCE_SIDE} px on the long side", field="source")
                image.load()
                return ImageOps.exif_transpose(image)
        except SpecError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise SpecError("source could not be decoded", field="source") from exc

    def op_upscale(self, spec, ctx):
        import numpy as np
        import torch
        from PIL import Image
        started = time.monotonic()
        ctx.stage("reading", 0.02)
        image = self._open(ctx, spec["source"])
        alpha = image.convert("RGBA").getchannel("A") if image.mode in {"RGBA", "LA"} or (image.mode == "P" and "transparency" in image.info) else None
        rgb = image.convert("RGB")
        width, height, scale = target_size(rgb.width, rgb.height, float(spec["scale"]), MAX_SIDE)
        if scale <= 1:
            raise SpecError(f"The picture is already {rgb.width} x {rgb.height}: the largest result is "
                            f"{MAX_SIDE} px on the long side", field="scale")
        with self.gpu_lock:
            ctx.check_cancelled()
            if not self.nets or not self.on_gpu:
                raise JobError("The upscaler is waiting for a GPU", code="failed", retryable=True)
            passes = plan_passes(scale, set(self.nets))
            # Progress: each pass weighted by its output pixels (the later, bigger passes take most of the time).
            weights, area = [], 1.0
            for factor in passes:
                area *= factor * factor
                weights.append(area)
            total, done = sum(weights), 0.0
            if self.device != "cpu":
                torch.cuda.reset_peak_memory_stats(0)
            picture = torch.from_numpy(np.asarray(rgb, dtype=np.uint8).copy()).permute(2, 0, 1).float().div_(255)
            for index, factor in enumerate(passes):
                ctx.stage(f"pass {index + 1} of {len(passes)} ({factor}x)", round(0.05 + 0.85 * done / total, 3))

                def on_tile(n, count, index=index, done=done):
                    if ctx.cancelled:
                        raise Cancelled()
                    ctx.progress(round(0.05 + 0.85 * (done + weights[index] * n / count) / total, 3),
                                 tile=n, tiles=count, step=index + 1, steps=len(passes))

                out = run_tiled(self.nets[factor], picture, factor, self.device, self.dtype, tile=TILE, on_tile=on_tile)
                done += weights[index]
                picture = out if index == len(passes) - 1 else out.float().div_(255)
                del out
            peak = round(torch.cuda.max_memory_allocated(0) / 1024**3, 2) if self.device != "cpu" else None
            if self.device != "cpu":
                torch.cuda.empty_cache()
        ctx.stage("saving", 0.92)
        result = Image.fromarray(picture.permute(1, 2, 0).numpy())
        del picture
        if result.size != (width, height):
            result = result.resize((width, height), Image.LANCZOS)
        if alpha is not None:
            result.putalpha(alpha.resize((width, height), Image.LANCZOS))
        target = ctx.path("image.png")
        tmp = target.with_name(".image.tmp.png")
        # A 67-megapixel PNG takes ~40 s at the default compression and ~6 s at level 1, for ~25% more bytes.
        result.save(tmp, "PNG", compress_level=1 if width * height > 16_000_000 else 6)
        tmp.replace(target)
        ctx.add_output("image.png", "image", width=width, height=height)
        ctx.stage("complete", 1.0)
        return {"model": MODEL_ID, "kind": "upscale", "width": width, "height": height,
                "source_width": rgb.width, "source_height": rgb.height, "scale": round(scale, 3),
                "passes": [f"{factor}x" for factor in passes], "has_alpha": alpha is not None,
                "peak_allocated_gib": peak, "elapsed_seconds": round(time.monotonic() - started, 1),
                "image_pixels": width * height}


if __name__ == "__main__":
    main(UpscaleWorker)
