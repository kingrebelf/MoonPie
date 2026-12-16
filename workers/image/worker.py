#!/usr/bin/env python3
"""Image worker: FLUX.2 Klein 4B text-to-image and reference editing (up to four reference pictures).

Ported from the legacy ai3d/services/flux_api.py (see README.md for the map). The model recipe, limits,
defaults (seed 42, 4 steps, guidance 1.0), progress formula and the PNG output are the legacy ones.
"""
from __future__ import annotations

import io
import os
import random
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))

from moonpie_worker import Cancelled, JobError, SpecError, Worker, main  # noqa: E402
from moonpie_worker import sysutil  # noqa: E402

MODEL_ID = "black-forest-labs/FLUX.2-klein-4B"
MAX_IMAGE_BYTES = 16 * 1024 * 1024
MAX_REFERENCE_IMAGES = 4
# Variations in one pass (spec batch_seeds, the server's generators.batch_variations): this job's image plus up to 3.
MAX_BATCH = 4
FORMATS = {"png": "PNG", "jpg": "JPEG", "webp": "WEBP"}


def flatten(image):
    """RGB for the model; transparent pixels become white instead of whatever sits under the alpha."""
    from PIL import Image
    if image.mode in {"RGBA", "LA"} or (image.mode == "P" and "transparency" in image.info):
        rgba = image.convert("RGBA")
        base = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
        base.alpha_composite(rgba)
        return base.convert("RGB")
    return image.convert("RGB")


def safe_filename(name: str | None) -> str:
    cleaned = "".join("_" if (c in '\\/:*?"<>|' or ord(c) < 32) else c for c in (name or "").strip()).strip(" .")
    return cleaned[:80]


class ImageWorker(Worker):
    supports_park = True

    def __init__(self):
        super().__init__()
        self.pipeline = None
        self.on_gpu = False
        self.gpu_lock = threading.RLock()
        self.device_name: str | None = None
        self.loras = None                    # lora_lite.Merged of the adapters merged into the transformer now

    def add_arguments(self, parser) -> None:
        parser.add_argument("--allow-any-gpu", action="store_true",
                            default=os.environ.get("IMAGE_ALLOW_ANY_GPU") == "1",
                            help="skip the legacy check that the visible GPU is a V100 (compute capability 7.0); "
                                 "the fp16 recipe was only validated there")

    # ------------------------------------------------------------------ model
    def load(self, options, report):
        import torch
        from diffusers import Flux2KleinPipeline
        if not torch.cuda.is_available():
            raise RuntimeError("CUDA is unavailable")
        name = torch.cuda.get_device_name(0)
        capability = torch.cuda.get_device_capability(0)
        if ("V100" not in name or capability != (7, 0)) and not (self.args and self.args.allow_any_gpu):
            raise RuntimeError(f"Expected a V100 (compute capability 7.0), got {name} {capability}; "
                               f"start with --allow-any-gpu to load anyway")
        self.device_name = name
        with self.gpu_lock:
            if self.pipeline is None:
                report("loading weights", 0.1)
                # fp16: the V100 (SM 7.0) does not support native BF16.
                self.pipeline = Flux2KleinPipeline.from_pretrained(MODEL_ID, dtype=torch.float16)
            report("moving to the GPU", 0.7)
            self.pipeline.to("cuda:0")
            self.on_gpu = True
            torch.cuda.empty_cache()
        return {"allocated_gib": round(torch.cuda.memory_allocated(0) / 1024**3, 2), "dtype": "fp16"}

    # ------------------------------------------------------------------ LoRAs (docs/TRAINING.md "Image LoRAs")
    def drop_loras(self) -> None:
        """Take every merged adapter out of the transformer (exactly: the original weights were kept)."""
        if self.loras is not None:
            self.loras.restore()
            self.loras = None

    def use_loras(self, items: list, ctx) -> list[dict]:
        """Merge the job's adapters ({path, scale}) into the transformer, unless they are merged already. Returns what
        is in use. Called under gpu_lock."""
        from moonpie_worker import lora_lite
        from lora_train import PREFIX
        wanted = [{"path": str(ctx.resolve_input(item["path"], "loras")), "scale": float(item.get("scale", 1.0))}
                  for item in items or []]
        key = lora_lite.adapters_key(wanted) if wanted else None
        if self.loras is not None and self.loras.key == key:
            return wanted
        self.drop_loras()
        if not wanted:
            return []
        merged = lora_lite.Merged(self.pipeline.transformer)
        for index, item in enumerate(wanted):
            try:
                merged.apply(item["path"], item["scale"], PREFIX)
            except ValueError as exc:
                raise SpecError(f"loras[{index}]: {exc}", field="loras") from exc
        merged.key = key
        self.loras = merged
        return wanted

    def park(self) -> None:  # legacy /internal/offload: weights wait in host RAM
        import torch
        with self.gpu_lock:
            if self.pipeline is not None and self.on_gpu:
                self.drop_loras()
                self.pipeline.to("cpu")
                self.on_gpu = False
            torch.cuda.empty_cache()

    def unload(self) -> None:
        with self.gpu_lock:
            self.loras = None
            self.pipeline = None
            self.on_gpu = False
        sysutil.release_cuda()

    def health(self):
        return {"model": MODEL_ID, "visible_gpu": self.device_name, "on_gpu": self.on_gpu,
                "parked": self.pipeline is not None and not self.on_gpu}

    # ------------------------------------------------------------------ validation
    def check(self, op, spec):
        if op == "generate":
            if spec["width"] % 16 or spec["height"] % 16:
                raise SpecError("width and height must be multiples of 16")
            if not spec["prompt"].strip():
                raise SpecError("prompt cannot be blank", field="prompt")
            if len(spec["reference_images"]) > MAX_REFERENCE_IMAGES:
                raise SpecError("At most four reference images are supported", field="reference_images")
            if spec.get("batch_seeds") and spec["reference_images"]:
                raise SpecError("batch_seeds is for text-to-image only (no reference images)", field="batch_seeds")
            if len(spec.get("batch_seeds") or []) > MAX_BATCH - 1:
                raise SpecError(f"At most {MAX_BATCH - 1} batch_seeds", field="batch_seeds")
        elif op == "train_lora":
            if not spec["images"]:
                raise SpecError("images: at least one picture is needed", field="images")
        elif op == "convert":
            if spec["format"] not in FORMATS:
                raise SpecError("format must be png, jpg or webp", field="format")
        elif op == "derive":
            if spec["rotate"] % 90:
                raise SpecError("rotate must be a multiple of 90", field="rotate")
        elif op == "ascii":
            import ascii_art
            if spec["palette"] not in ascii_art.PALETTES:
                raise SpecError(f"palette must be one of {', '.join(ascii_art.PALETTES)}", field="palette")
            if not ascii_art.MIN_COLUMNS <= spec["columns"] <= ascii_art.MAX_COLUMNS:
                raise SpecError(f"columns must be {ascii_art.MIN_COLUMNS} to {ascii_art.MAX_COLUMNS}", field="columns")
        return spec

    # ------------------------------------------------------------------ jobs
    def run(self, job, ctx):
        return getattr(self, "op_" + job.op)(job.spec, ctx)

    def _reference(self, ctx, ref, index: int):
        from PIL import Image
        if isinstance(ref, (dict, str)) and not (isinstance(ref, dict) and "path" in ref):
            try:
                raw = ctx.read_blob(ref, None, "A reference image")
            except SpecError as exc:
                raise SpecError("A reference image is not valid base64", field=f"reference_images[{index}]") from exc
        else:
            raw = ctx.read_blob(ref, None, "A reference image")
        if not raw or len(raw) > MAX_IMAGE_BYTES:
            raise SpecError("Each reference image must be between 1 byte and 16 MiB", field=f"reference_images[{index}]")
        try:
            with Image.open(io.BytesIO(raw)) as image:
                image.load()
                return flatten(image)
        except Exception as exc:  # noqa: BLE001
            raise SpecError("A reference image could not be decoded", field=f"reference_images[{index}]") from exc

    def op_generate(self, spec, ctx):
        import torch
        started = time.monotonic()
        steps = spec["steps"]
        seed = spec["seed"] if spec["seed"] is not None else random.randrange(2**31)
        ctx.stage("generating", 0.05)
        images = [self._reference(ctx, ref, i) for i, ref in enumerate(spec["reference_images"])]

        def on_step(pipe, step, _timestep, kwargs):
            ctx.progress(round(0.1 + 0.85 * (step + 1) / steps, 3), step=step + 1, steps=steps)
            if ctx.cancelled:
                pipe._interrupt = True  # diffusers skips the remaining steps
            return kwargs

        # Variations in one pass: one generator per image, seeded as its own job would be (diffusers draws each
        # latent from its own generator), so variation n is the same picture it would be alone, up to batch numerics.
        extra_seeds = [int(value) for value in spec.get("batch_seeds") or []]
        with self.gpu_lock, torch.inference_mode():
            ctx.check_cancelled()
            if self.pipeline is None or not self.on_gpu:
                raise JobError("Image model is waiting for a GPU", code="failed", retryable=True)
            loras = self.use_loras(spec.get("loras") or [], ctx)
            torch.cuda.reset_peak_memory_stats(0)
            if extra_seeds:
                generator = [torch.Generator(device="cuda:0").manual_seed(value) for value in [seed, *extra_seeds]]
            else:
                generator = torch.Generator(device="cuda:0").manual_seed(seed)
            pictures = self.pipeline(prompt=spec["prompt"], image=images or None, width=spec["width"], height=spec["height"],
                                     guidance_scale=1.0, num_inference_steps=steps, generator=generator,
                                     num_images_per_prompt=1 + len(extra_seeds),
                                     callback_on_step_end=on_step).images
            if ctx.cancelled:
                raise Cancelled()
            result = pictures[0]
            names = ["image.png", *[f"batch/{n}/image.png" for n in range(1, len(extra_seeds) + 1)]]
            for name, picture in zip(names, pictures):
                target = ctx.path(name)
                tmp = target.with_name(".image.tmp.png")
                picture.save(tmp)
                tmp.replace(target)
            torch.cuda.synchronize(0)
            peak = round(torch.cuda.max_memory_allocated(0) / 1024**3, 2)
        for name, picture in zip(names, pictures):
            ctx.add_output(name, "image", width=picture.width, height=picture.height)
        ctx.stage("complete", 1.0)
        variations = [{"seed": value, "file": name} for value, name in zip(extra_seeds, names[1:])]
        return {**({"batch": variations} if variations else {}), **({"loras": len(loras)} if loras else {}), "model": MODEL_ID, "prompt": spec["prompt"], "width": result.width, "height": result.height, "seed": seed,
                "steps": steps, "guidance_scale": 1.0, "kind": "edit" if images else "generate",
                "references": len(images), "peak_allocated_gib": peak,
                "elapsed_seconds": round(time.monotonic() - started, 1),
                "image_pixels": result.width * result.height}

    def op_train_lora(self, spec, ctx):
        """Train an image LoRA on this worker's GPU (lora_train.py). Image jobs wait meanwhile."""
        import lora_train
        with self.gpu_lock:
            ctx.check_cancelled()
            return lora_train.run(self, spec, ctx)

    def _open(self, ctx, ref, label="source"):
        from PIL import Image
        if isinstance(ref, dict) and "path" in ref:
            path = ctx.resolve_input(ref["path"], label)
            with Image.open(path) as image:
                image.load()
                return image.copy()
        raw = ctx.read_blob(ref, MAX_IMAGE_BYTES, label)
        try:
            with Image.open(io.BytesIO(raw)) as image:
                image.load()
                return image.copy()
        except Exception as exc:  # noqa: BLE001
            raise SpecError(f"{label} could not be decoded") from exc

    def op_convert(self, spec, ctx):
        """Legacy GET /v1/images/{id}/file: format, quality, proportional resize; JPG flattens alpha onto white."""
        from PIL import Image
        image = self._open(ctx, spec["source"])
        width, height, fmt = spec["width"], spec["height"], spec["format"]
        if width or height:
            w = width or round(image.width * height / image.height)
            h = height or round(image.height * width / image.width)
            if not (16 <= w <= 8192 and 16 <= h <= 8192):
                raise SpecError("Size must be between 16 and 8192 pixels")
            image = image.resize((w, h), Image.LANCZOS)
        if fmt == "jpg" and image.mode in {"RGBA", "LA"}:
            image = flatten(image)
        elif fmt == "jpg":
            image = image.convert("RGB")
        args = {"quality": max(40, min(100, spec["quality"]))} if fmt != "png" else {}
        name = f"image.{fmt}"
        image.save(ctx.path(name), FORMATS[fmt], **args)
        ctx.add_output(name, "image", width=image.width, height=image.height)
        return {"format": fmt, "width": image.width, "height": image.height,
                "filename": safe_filename(spec["filename"]) or None}

    def op_derive(self, spec, ctx):
        """Legacy POST /v1/images/{id}/derive: crop -> rotate (clockwise) -> flip_x -> flip_y -> resize (LANCZOS)."""
        from PIL import Image, ImageOps
        image = self._open(ctx, spec["source"])
        if spec["crop"]:
            x, y, w, h = spec["crop"]
            if w < 8 or h < 8 or x < 0 or y < 0 or x + w > image.width or y + h > image.height:
                raise SpecError("Crop box is outside the image", field="crop")
            image = image.crop((x, y, x + w, y + h))
        if spec["rotate"] % 360:
            image = image.rotate(-spec["rotate"], expand=True)
        if spec["flip_x"]:
            image = ImageOps.mirror(image)
        if spec["flip_y"]:
            image = ImageOps.flip(image)
        if spec["width"] or spec["height"]:
            w = spec["width"] or round(image.width * spec["height"] / image.height)
            h = spec["height"] or round(image.height * spec["width"] / image.width)
            image = image.resize((w, h), Image.LANCZOS)
        image.save(ctx.path("image.png"))
        ctx.add_output("image.png", "image", width=image.width, height=image.height)
        return {"kind": "edit-tool", "width": image.width, "height": image.height,
                "has_alpha": image.mode in {"RGBA", "LA"}}

    def op_ascii(self, spec, ctx):
        """POST /v1/images/{id}/ascii: the picture as photorealistic ASCII art (ascii_art.py), PNG plus the text."""
        import ascii_art
        from PIL import ImageOps
        image = ImageOps.exif_transpose(self._open(ctx, spec["source"]))
        picture, text, columns, rows = ascii_art.render(image, spec["columns"], spec["palette"], spec["contrast"])
        picture.save(ctx.path("image.png"))
        ctx.path("ascii.txt").write_text(text, encoding="utf-8")
        ctx.add_output("image.png", "image", width=picture.width, height=picture.height)
        ctx.add_output("ascii.txt", "text")
        return {"kind": "ascii", "width": picture.width, "height": picture.height, "columns": columns, "rows": rows,
                "palette": spec["palette"]}

    def op_thumb(self, spec, ctx):
        """Legacy GET /v1/images/{id}/thumb: 512-px JPEG, quality 84, alpha composited on (46, 51, 60)."""
        from PIL import Image, ImageOps
        image = ImageOps.exif_transpose(self._open(ctx, spec["source"]))
        if image.mode in {"RGBA", "LA"}:
            base = Image.new("RGBA", image.size, (46, 51, 60, 255))
            base.alpha_composite(image.convert("RGBA"))
            image = base
        image = image.convert("RGB")
        image.thumbnail((512, 512), Image.LANCZOS)
        image.save(ctx.path("thumb.jpg"), "JPEG", quality=84)
        ctx.add_output("thumb.jpg", "thumbnail", width=image.width, height=image.height)
        return {"width": image.width, "height": image.height}


if __name__ == "__main__":
    main(ImageWorker)
