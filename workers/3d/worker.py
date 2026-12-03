#!/usr/bin/env python3
"""Moon-Pie 3D worker: TRELLIS.2 (4B) image-to-3D generation, PBR bake, and the Pixal3D one-shot job.

Ported from ai3d/studio/services/worker_trellis2.py (GPU worker) and the parts of studio_api.py that validated a
generation request (GenerateRequest, decode_image, ENGINES params, run_pixal_job). See README.md.

    MOONPIE_WORKER_TOKEN=... CUDA_VISIBLE_DEVICES=1 <envs/trellis2>/bin/python workers/3d/worker.py --port 9410 --load

Ops: generate (TRELLIS.2, default), bake (PBR GLB from a generation's voxels), generate_pixal (Pixal3D subprocess; does
not need the TRELLIS.2 model). Every GPU user in this process takes one lock, as the legacy worker's gpu_lock did.
"""
from __future__ import annotations

import gc
import json
import logging
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import contextmanager, redirect_stdout
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "common"))
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from moonpie_worker import Cancelled, Check, JobError, SpecError, Worker, main  # noqa: E402
from moonpie_worker import sysutil  # noqa: E402
from moonpie_worker.errors import OutOfMemory  # noqa: E402
from moonpie_worker.paths import resolve_roots  # noqa: E402
from moonpie_worker.safeload import torch_load_weights  # noqa: E402

import image_prep  # noqa: E402  (stdlib only at import time)
import trellis_common as common  # noqa: E402  (stdlib only at import time)

# Legacy: set at import of worker_trellis2 (and by the unit's allocator.conf drop-in).
os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")

log = logging.getLogger("moonpie.worker.3d")

GENERATION_OOM = ("TRELLIS ran out of GPU memory during this request. GPU memory was cleared before the next queued job. "
                  "Select Standard (1024) or Fast (512) and retry.")
PARAM_NAMES = ("ss_steps", "ss_cfg", "shape_steps", "shape_cfg", "tex_steps", "tex_cfg")
ENGINE_NAMES = {"trellis2": "TRELLIS.2 (4B)", "pixal3d": "Pixal3D"}
# Progress share of each sampler call, in call order (worker_trellis2._run).
WEIGHTS_CASCADE = [("sparse_structure", 0.10), ("shape_low_res", 0.18), ("shape_high_res", 0.27), ("texture", 0.27)]
WEIGHTS_SINGLE = [("sparse_structure", 0.12), ("shape", 0.35), ("texture", 0.30)]
PIXAL_TIMEOUT_S = 1800


class Trellis3DWorker(Worker):
    supports_park = True

    def __init__(self):
        super().__init__(HERE / "manifest.json")
        self.pipeline = None
        self.parked = False
        self.gpu_lock = threading.Lock()
        self.busy_with: str | None = None
        self._active: dict[str, Any] = {"ctx": None, "weights": [], "calls": 0}
        self._sampler_patched = False
        root = Path(os.environ.get("AI3D_ROOT") or resolve_roots()["MOONPIE_RUNTIME"])
        self.root = root
        self.model_dir = Path(os.environ.get("TRELLIS2_MODEL_DIR", root / "models" / "trellis2-local"))
        self.trellis2_src = Path(os.environ.get("TRELLIS2_SRC_DIR", root / "src" / "TRELLIS.2"))
        self.pixal_python = Path(os.environ.get("PIXAL3D_PYTHON", root / "envs" / "pixal3d" / "bin" / "python"))
        self.pixal_src = Path(os.environ.get("PIXAL3D_SRC_DIR", root / "src" / "Pixal3D"))
        self.pixal_model_dir = Path(os.environ.get("PIXAL3D_MODEL_DIR", root / "models" / "pixal3d-volta"))
        self.pixal_naf_dir = Path(os.environ.get("PIXAL3D_NAF_DIR", root / "src" / "NAF-pixal"))
        self.bake_watchdog_s = float(os.environ.get("TRELLIS2_BAKE_WATCHDOG_S", "840"))
        self.default_remesh = os.environ.get("TRELLIS2_REMESH", "1") == "1"
        self.default_snap = os.environ.get("TRELLIS2_SNAP", "1") == "1"
        self.conv = os.environ.get("TRELLIS2_CONV", "explicit")

    # ------------------------------------------------------------------ setup
    def configure(self, args) -> None:
        # flash_attn is not installed in the V100 environment: the unit and the pool both forced xformers.
        os.environ.setdefault("ATTN_BACKEND", "xformers")
        os.environ.setdefault("SPARSE_ATTN_BACKEND", "xformers")
        src = str(self.trellis2_src)
        if self.trellis2_src.is_dir() and src not in sys.path:
            sys.path.insert(1, src)

    def self_check(self) -> list[Check]:
        checks = [Check("trellis2-source", self.trellis2_src.is_dir(), str(self.trellis2_src)),
                  Check("attention-backend", os.environ.get("ATTN_BACKEND") == "xformers",
                        f"ATTN_BACKEND={os.environ.get('ATTN_BACKEND')} SPARSE_ATTN_BACKEND={os.environ.get('SPARSE_ATTN_BACKEND')}",
                        required=False)]

        def attempt(name: str, fn, required: bool = True) -> None:
            try:
                with redirect_stdout(sys.stderr):  # trellis2 prints "[SPARSE] ..." on import; stdout is the JSON report
                    detail = fn()
                checks.append(Check(name, True, str(detail or "ok"), required))
            except Exception as exc:  # noqa: BLE001
                checks.append(Check(name, False, f"{type(exc).__name__}: {exc}"[:300], required))

        def o_voxel():
            common.load_o_voxel_without_postprocess()
            return "registered without __init__ (no nvdiffrast): convert, io, rasterize, serialize"

        def trellis2():
            from trellis2.pipelines import Trellis2ImageTo3DPipeline  # noqa: F401
            import trellis2.modules.sparse.conv.config as conv_config
            import trellis2.pipelines.samplers.flow_euler as flow_euler
            if not hasattr(flow_euler, "tqdm"):
                raise RuntimeError("samplers.flow_euler has no tqdm to hook for progress")
            return f"Trellis2ImageTo3DPipeline; sparse conv backend config {getattr(conv_config, 'FLEX_GEMM_ALGO', '?')}"

        def flexgemm():
            import flex_gemm.ops.spconv.submanifold_conv3d as submanifold
            from flex_gemm.ops.grid_sample import grid_sample_3d  # noqa: F401
            if not hasattr(submanifold.SubMConv3dFunction, "_sparse_submanifold_conv_forward"):
                raise RuntimeError("SubMConv3dFunction._sparse_submanifold_conv_forward is missing (V100 patch target)")
            return "explicit-GEMM patch target present"

        def bake():
            import to_glb_free
            return f"to_glb_free + uv_raster (cumesh at {Path(sys.modules['cumesh'].__file__).parent})"

        def pipeline_json():
            data = json.loads((self.model_dir / "pipeline.json").read_text())
            args = data["args"]
            return (f"{data['name']}: rembg {args['rembg_model']['name']}/{args['rembg_model']['args']['model_name']}, "
                    f"cond {args['image_cond_model']['args']['model_name']}, low_vram default True")

        attempt("o_voxel", o_voxel)
        attempt("trellis2", trellis2)
        attempt("flex_gemm", flexgemm)
        attempt("bake-modules", bake)
        attempt("pipeline.json", pipeline_json)
        checks.append(Check("pixal3d-python", self.pixal_python.is_file(), str(self.pixal_python), required=False))
        checks.append(Check("pixal3d-source", (self.pixal_src / "inference.py").is_file(), str(self.pixal_src), required=False))
        checks.append(Check("pixal3d-model", (self.pixal_model_dir / "pipeline.json").is_file(), str(self.pixal_model_dir), required=False))
        checks.append(Check("pixal3d-naf", self.pixal_naf_dir.is_dir(), str(self.pixal_naf_dir), required=False))
        return checks

    # ------------------------------------------------------------------ model lifecycle
    def load(self, options, report):
        import torch

        if self.pipeline is not None:
            # Parked = the legacy idle state: every model already sits on the CPU and moves to the GPU per phase.
            report("resuming parked pipeline", 0.9)
            self.pipeline.cuda()
            self.parked = False
            return {"resumed_from_park": True, "allocated_gib": round(torch.cuda.memory_allocated() / 1024**3, 2)}
        report("importing TRELLIS.2", 0.02)
        common.load_o_voxel_without_postprocess()
        from trellis2.pipelines import Trellis2ImageTo3DPipeline

        if self.conv == "explicit":
            common.patch_sparse_conv_for_volta()
        else:
            log.info("Using FlexGEMM's native Triton sparse-conv kernels")
        report(f"loading weights from {self.model_dir}", 0.1)
        log.info("Loading TRELLIS.2 from %s", self.model_dir)
        pipeline = Trellis2ImageTo3DPipeline.from_pretrained(str(self.model_dir))
        report("selecting cuda", 0.95)
        pipeline.cuda()  # low_vram pipeline: this only selects the device, the weights stay in host RAM
        self.pipeline = pipeline
        self._patch_sampler_progress()
        self.parked = False
        allocated = round(torch.cuda.memory_allocated() / 1024**3, 2)
        log.info("Ready; %.2f GiB allocated", allocated)
        return {"allocated_gib": allocated, "conv": self.conv, "low_vram": bool(getattr(pipeline, "low_vram", True))}

    def unload(self) -> None:
        self._release_cuda_state()
        self.pipeline = None
        self.parked = False
        sysutil.release_cuda()

    def park(self) -> None:
        self._release_cuda_state()
        self.parked = True

    def health(self) -> dict[str, Any]:
        details: dict[str, Any] = {"engine": "trellis2", "pipeline_in_ram": self.pipeline is not None, "parked": self.parked,
                                   "busy_with": self.busy_with, "conv": self.conv, "allocated_gib": None,
                                   "bake_watchdog_s": self.bake_watchdog_s,
                                   "pixal3d_available": self.pixal_python.is_file()}
        torch = sys.modules.get("torch")
        try:
            if torch is not None and torch.cuda.is_initialized():
                details["allocated_gib"] = round(torch.cuda.memory_allocated() / 1024**3, 2)
        except Exception:  # noqa: BLE001 - health never fails
            pass
        return details

    def _release_cuda_state(self) -> None:
        """Return any model left resident by a failed phase to CPU before releasing the GPU lease."""
        torch = sys.modules.get("torch")
        pipeline = self.pipeline
        if torch is None or pipeline is None or not torch.cuda.is_available():
            return

        seen: set[int] = set()
        objects = [*getattr(pipeline, "models", {}).values(),
                   getattr(pipeline, "image_cond_model", None), getattr(pipeline, "rembg_model", None)]
        for obj in objects:
            if obj is None or id(obj) in seen:
                continue
            seen.add(id(obj))
            try:
                obj.cpu()
            except Exception:
                log.exception("Could not offload a TRELLIS component during CUDA cleanup")

        gc.collect()
        try:
            torch.cuda.synchronize()
        except Exception:
            # A CUDA OOM can leave a sticky asynchronous error; empty_cache still helps recover.
            pass
        try:
            torch.cuda.empty_cache()
        except Exception:
            log.exception("Could not clear the TRELLIS CUDA cache")

    def _patch_sampler_progress(self) -> None:
        import importlib
        import pkgutil

        import trellis2.pipelines.samplers as samplers

        active = self._active

        def tracked(iterable, *args, **kwargs):
            items = list(iterable)
            index = active["calls"]
            active["calls"] += 1
            weights = active["weights"]
            base = sum(w for _, w in weights[:index])
            stage, weight = weights[min(index, len(weights) - 1)] if weights else ("sampling", 0.8)
            ctx = active["ctx"]
            if ctx is not None:
                ctx.stage(stage)
            for step, item in enumerate(items):
                if ctx is not None:
                    ctx.check_cancelled()  # safe point: between two denoising steps
                    ctx.progress(round(0.03 + base + weight * step / max(len(items), 1), 3), step=step, steps=len(items))
                yield item

        for info in pkgutil.iter_modules(samplers.__path__):
            module = importlib.import_module(f"{samplers.__name__}.{info.name}")
            if hasattr(module, "tqdm"):
                module.tqdm = tracked
        self._sampler_patched = True

    @contextmanager
    def _gpu(self, job, ctx):
        """The legacy gpu_lock: one GPU user at a time in this process. Waiting is cancellable."""
        while not self.gpu_lock.acquire(timeout=0.25):
            ctx.check_cancelled()
        self.busy_with = job.id
        try:
            yield
        finally:
            self.busy_with = None
            self.gpu_lock.release()

    # ------------------------------------------------------------------ validation
    def validate(self, op: str, spec: Any) -> dict[str, Any]:
        # The legacy API answered with these two messages; the ranges are read from the manifest schema.
        if op in ("generate", "generate_pixal") and isinstance(spec, dict) and isinstance(spec.get("params"), dict):
            allowed = self.ops()[op]["job_schema"]["properties"]["params"]["properties"]
            for key, value in spec["params"].items():
                rule = allowed.get(key)
                if rule is None:
                    raise SpecError(f"Unknown parameter {key}", field="params")
                if isinstance(value, (int, float)) and not isinstance(value, bool) \
                        and not rule["minimum"] <= value <= rule["maximum"]:
                    raise SpecError(f"{key} must be between {rule['minimum']} and {rule['maximum']}", field=f"params.{key}")
        return super().validate(op, spec)

    def check(self, op: str, spec: dict[str, Any]) -> dict[str, Any]:
        if op in ("generate", "generate_pixal"):
            schema = self.ops()[op]["job_schema"]["properties"]
            given = spec.get("params") or {}
            params: dict[str, Any] = {}
            for key in PARAM_NAMES:
                value = given.get(key)
                if value is None:
                    value = schema["params"]["properties"][key]["default"]
                params[key] = int(value) if key.endswith("steps") else float(value)
            spec["params"] = params
            engine = "pixal3d" if op == "generate_pixal" else spec.get("engine", "trellis2")
            spec["engine"] = engine
            if not spec.get("images"):
                raise SpecError("Provide image_base64 or images_base64", field="images")
            if engine == "pixal3d":
                if spec.get("resolution") not in (None, "1024_cascade"):
                    raise SpecError("Pixal3D currently supports only 1024 cascade", field="resolution")
                if len(spec["images"]) > 1:
                    raise SpecError("Pixal3D does not support multi-view input", field="images")
                spec["resolution"] = "1024_cascade"
            elif spec.get("resolution") is None:
                spec["resolution"] = schema["resolution"]["default"]  # the legacy worker default
        elif op == "bake":
            if spec.get("remesh") is None:
                spec["remesh"] = self.default_remesh
            if spec.get("snap") is None:
                spec["snap"] = self.default_snap
        return spec

    # ------------------------------------------------------------------ jobs
    def run(self, job, ctx):
        if job.op == "bake":
            return self._bake(job, ctx)
        if job.op == "generate_pixal" or job.spec.get("engine") == "pixal3d":
            return self._generate_pixal(job, ctx)
        return self._generate(job, ctx)

    def _read_image(self, ref: Any, ctx) -> bytes:
        if isinstance(ref, dict) and "path" in ref:
            target = ctx.resolve_input(str(ref["path"]), "image")
            if target.stat().st_size > image_prep.MAX_IMAGE_BYTES:
                raise ValueError("Each image must be between 1 byte and 16 MiB")
            return target.read_bytes()
        if isinstance(ref, dict) and "base64" in ref:
            ref = ref["base64"]
        if not isinstance(ref, str):
            raise ValueError("Image data is not valid base64")
        return image_prep.decode_base64(ref)

    def _prepare_images(self, refs: list[Any], ctx) -> tuple[list[Any], list[dict[str, Any]]]:
        """decode_image for every input, then the <id>.in<i>.png thumbnails (max 1024) the Studio saved."""
        images, preparation = [], []
        for index, ref in enumerate(refs):
            try:
                image, info = image_prep.decode_image(self._read_image(ref, ctx))
            except SpecError as exc:  # path outside the allowed roots / file not found
                raise SpecError(f"Image {index + 1}: {exc.message}", field=f"images[{index}]",
                                http_status=exc.http_status or 422) from exc
            except ValueError as exc:
                raise SpecError(f"Image {index + 1}: {exc}", field=f"images[{index}]") from exc
            images.append(image)
            preparation.append(info)
        for index, image in enumerate(images):
            thumb = image.copy()
            thumb.thumbnail((1024, 1024))
            thumb.save(ctx.path(f"in{index}.png"))
        return images, preparation

    def _register_generation_outputs(self, ctx, inputs: int) -> None:
        ctx.add_output(common.MESH_FILE, "mesh")
        ctx.add_output(common.VOXEL_FILE, "voxels")
        for index in range(inputs):
            ctx.add_output(f"in{index}.png", "image", role="input")

    @contextmanager
    def _multi_view(self, images: list[Any], mode: str):
        """Experimental multi-image conditioning for TRELLIS.2, ported from TRELLIS v1.

        TRELLIS.2 officially takes one image. Here every view is encoded, and during sampling each denoising step is
        conditioned on one view in turn ('stochastic') or on the average of all views ('multidiffusion', N times slower).
        The negative (unconditional) branch is shared. This was never trained or validated by the TRELLIS.2 authors."""
        pipeline = self.pipeline
        count = len(images)
        original_get_cond = pipeline.get_cond

        def get_cond(_image, resolution, include_neg_cond=True):
            out = original_get_cond(images, resolution, include_neg_cond)
            if "neg_cond" in out:
                out["neg_cond"] = out["neg_cond"][:1]
            return out

        samplers = [pipeline.sparse_structure_sampler, pipeline.shape_slat_sampler, pipeline.tex_slat_sampler]

        def patch(sampler):
            original = sampler._inference_model
            state = {"step": 0}

            def inference(model, x_t, t, cond, **kwargs):
                if cond.shape[0] != count:  # unconditional or already single-view
                    return original(model, x_t, t, cond, **kwargs)
                if mode == "multidiffusion":
                    return sum(original(model, x_t, t, cond[i:i + 1], **kwargs) for i in range(count)) / count
                index = state["step"] % count
                state["step"] += 1
                return original(model, x_t, t, cond[index:index + 1], **kwargs)

            sampler._inference_model = inference

        pipeline.get_cond = get_cond
        for sampler in samplers:
            patch(sampler)
        try:
            yield
        finally:
            pipeline.get_cond = original_get_cond
            for sampler in samplers:
                sampler.__dict__.pop("_inference_model", None)

    def _generate(self, job, ctx) -> dict[str, Any]:
        import torch

        spec = job.spec
        started = time.monotonic()
        views, preparation = self._prepare_images(spec["images"], ctx)
        params = spec["params"]
        resolution = spec["resolution"]
        cascade = resolution.endswith("cascade")
        run_args = None
        outputs = None
        faces = 0
        peak = 0.0
        try:
            with self._gpu(job, ctx), torch.inference_mode():
                if self.pipeline is None:
                    raise JobError("The TRELLIS.2 pipeline is not loaded", code="failed", retryable=True)
                self._active.update(ctx=ctx, calls=0, weights=WEIGHTS_CASCADE if cascade else WEIGHTS_SINGLE)
                ctx.stage("conditioning", 0.0)
                try:
                    self._release_cuda_state()
                    torch.cuda.reset_peak_memory_stats()
                    run_args = dict(
                        seed=spec["seed"], pipeline_type=resolution,
                        sparse_structure_sampler_params={"steps": params["ss_steps"], "guidance_strength": params["ss_cfg"]},
                        shape_slat_sampler_params={"steps": params["shape_steps"], "guidance_strength": params["shape_cfg"]},
                        tex_slat_sampler_params={"steps": params["tex_steps"], "guidance_strength": params["tex_cfg"]},
                    )
                    if len(views) == 1:
                        outputs = self.pipeline.run(views[0], preprocess_image=True, **run_args)
                    else:
                        prepared = [self.pipeline.preprocess_image(view) for view in views]
                        with self._multi_view(prepared, spec["mode"]):
                            outputs = self.pipeline.run(prepared[0], preprocess_image=False, **run_args)
                    ctx.check_cancelled()  # safe point: before the mesh is written
                    ctx.stage("saving", 0.92)
                    faces = common.save_mesh(ctx.output_dir, outputs[0])
                    peak = torch.cuda.max_memory_allocated() / 1024**3
                finally:
                    # Pipeline phases normally offload their own weights. This also covers
                    # exceptions raised halfway through Module.to(cuda), which otherwise
                    # leave a partially moved model resident and poison every queued job.
                    outputs = None
                    self._active.update(ctx=None)
                    self._release_cuda_state()
        except JobError:
            raise
        except Exception as exc:  # noqa: BLE001 - reported to the caller with the legacy message
            log.exception("job %s failed", job.id)
            if isinstance(exc, torch.cuda.OutOfMemoryError) or "cuda out of memory" in str(exc).lower():
                raise JobError(GENERATION_OOM, code="out_of_memory", retryable=True) from None
            raise JobError(str(exc) or type(exc).__name__, code="failed") from None
        finally:
            views = None
            run_args = None
            outputs = None
        self._register_generation_outputs(ctx, len(preparation))
        elapsed = round(time.monotonic() - started, 1)
        ctx.stage("complete", 1.0)
        log.info("job %s done: %d faces, %.1f GiB peak", job.id, faces, peak)
        return {"engine": "trellis2", "model": ENGINE_NAMES["trellis2"], "seed": spec["seed"], "mode": spec["mode"],
                "resolution": resolution, "params": params, "gaussian": bool(spec.get("gaussian")),
                "inputs": len(preparation), "preparation": preparation,
                "background_removed": preparation[0].get("background_method") == "pure_black_border",
                "faces": faces, "peak_allocated_gib": round(peak, 2), "peak_vram_mb": int(peak * 1024),
                "elapsed_seconds": elapsed}

    # ------------------------------------------------------------------ bake
    def _source_file(self, ctx, source_dir: str, name: str, missing: str) -> Path:
        try:
            return ctx.resolve_input(str(Path(source_dir) / name), "source_dir")
        except SpecError as exc:
            if exc.http_status == 404:
                raise JobError(missing, code="not_found", http_status=404) from None
            raise

    def _bake_hung(self, job_id: str, ctx) -> None:
        log.error("bake %s still running after %.0f s; exiting so this GPU gets a fresh worker", job_id, self.bake_watchdog_s)
        try:
            ctx.log(f"bake still running after {self.bake_watchdog_s:.0f} s; the worker exits so this GPU gets a fresh one",
                    level="error")
            time.sleep(0.5)  # let the event reach the stream; the job thread itself is stuck
        except Exception:  # noqa: BLE001
            pass
        logging.shutdown()
        os._exit(1)

    def _bake(self, job, ctx) -> dict[str, Any]:
        """Decimate, UV-unwrap and bake the PBR textures of a finished job into a GLB."""
        import torch
        import to_glb_free
        from to_glb_free import to_glb

        spec = job.spec
        target_faces, texture_size = int(spec["target_faces"]), int(spec["texture_size"])
        want_remesh, snap = bool(spec["remesh"]), bool(spec["snap"])
        name = f"pbr-{target_faces}-{texture_size}-{int(want_remesh)}{'' if snap else '-nosnap'}.glb"
        target = ctx.path(name)
        info = {"file": name, "target_faces": target_faces, "texture_size": texture_size, "remesh": want_remesh, "snap": snap}
        if target.is_file():
            ctx.add_output(name, "glb")
            return {**info, "path": str(target), "cached": True}
        source = self._source_file(ctx, spec["source_dir"], common.VOXEL_FILE, "No PBR voxel data for this job")
        ctx.stage("loading voxels", 0.0)
        # Weights-only (SEC-33): tensors and plain values; the attribute layout holds slice objects, allowed by name.
        data = torch_load_weights(source, allow=[slice])
        voxel = data["voxel_size"]
        oom = None
        free = 0.0
        peak = 0.0
        seconds = 0.0
        mesh = None
        used_remesh = want_remesh
        # A remesh of a detailed mesh at the full voxel resolution can outgrow a whole 32 GB card
        # (CuMesh simplify after dual contouring); then the plain decimation path still gives a GLB.
        for remesh in ([want_remesh, False] if want_remesh else [False]):
            oom = None
            used_remesh = remesh
            ctx.check_cancelled()  # safe point: before each bake attempt
            with self._gpu(job, ctx), torch.inference_mode():
                ctx.stage("baking" if remesh == want_remesh else "baking (decimation fallback)", 0.05)
                # The CPU UV unwrap occasionally never returns, and the thread then holds gpu_lock for good, so every
                # later job leased to this GPU hangs too. Exit instead; the scheduler starts a fresh worker.
                watchdog = threading.Timer(self.bake_watchdog_s, self._bake_hung, (job.id, ctx))
                watchdog.daemon = True
                watchdog.start()
                try:
                    to_glb_free.SNAP_TO_ORIGINAL = snap
                    # Start from an empty card: a generation or an earlier failed bake on this
                    # worker may still hold cached blocks.
                    self._release_cuda_state()
                    sysutil.release_cuda(torch)  # also when the pipeline is not in RAM
                    torch.cuda.reset_peak_memory_stats()
                    free = torch.cuda.mem_get_info()[0] / 1024**3
                    started = time.monotonic()
                    mesh = to_glb(
                        vertices=data["vertices"].float(), faces=data["faces"], attr_volume=data["attrs"].float().cuda(),
                        coords=data["coords"].cuda(), attr_layout=data["layout"], aabb=common.AABB, voxel_size=voxel,
                        decimation_target=target_faces, texture_size=texture_size,
                        remesh=remesh, remesh_band=1, remesh_project=0, verbose=False,
                    )
                    peak = torch.cuda.max_memory_allocated() / 1024**3
                    seconds = time.monotonic() - started
                    log.info("bake %s %s faces %s px remesh %s: %.1f GiB peak, %.1f GiB free at start, %.0f s", job.id,
                             target_faces, texture_size, remesh, peak, free, seconds)
                except Exception as exc:  # noqa: BLE001 - only out of memory is handled here
                    if not (isinstance(exc, torch.cuda.OutOfMemoryError) or "out of memory" in str(exc).lower()):
                        raise
                    # The traceback keeps every GPU tensor of the failed bake alive, so the next
                    # bake on this worker would fail at its first allocation. Keep the message only.
                    oom = "%s (%.1f GiB free at start, remesh %s)" % (str(exc).splitlines()[0][:200], free, remesh)
                    exc = None
                    common.clear_cuda_error()
                finally:
                    watchdog.cancel()
                    self._release_cuda_state()
                    sysutil.release_cuda(torch)
            if oom is None:
                break
            log.warning("bake %s out of GPU memory: %s", job.id, oom)
            ctx.log(f"bake out of GPU memory: {oom}", level="warning")
        data = None
        if oom is not None:
            raise OutOfMemory("TRELLIS bake out of GPU memory: " + oom)
        ctx.check_cancelled()  # safe point: before the GLB is written
        ctx.stage("exporting", 0.95)
        temp = target.with_suffix(".tmp.glb")
        mesh.export(str(temp), file_type="glb")
        temp.replace(target)
        ctx.add_output(name, "glb")
        return {**info, "path": str(target), "cached": False, "remesh_used": bool(used_remesh),
                "faces": int(len(mesh.faces)), "vertices": int(len(mesh.vertices)),
                "peak_allocated_gib": round(peak, 2), "peak_vram_mb": int(peak * 1024),
                "free_gib_at_start": round(free, 1), "bake_seconds": round(seconds, 1)}

    # ------------------------------------------------------------------ Pixal3D
    def _generate_pixal(self, job, ctx) -> dict[str, Any]:
        """studio_api.run_pixal_job: a one-shot subprocess in the pixal3d environment on this worker's GPU."""
        spec = job.spec
        started = time.monotonic()
        if not self.pixal_python.is_file():
            raise JobError(f"Pixal3D is not installed on this server ({self.pixal_python} is missing)", code="failed")
        images, preparation = self._prepare_images(spec["images"], ctx)
        gpu = os.environ.get("MOONPIE_GPU") or os.environ.get("CUDA_VISIBLE_DEVICES", "?")
        log_path = ctx.path("pixal.log")
        tmp = Path(tempfile.mkdtemp(prefix=".pixal-", dir=ctx.output_dir))
        try:
            with self._gpu(job, ctx):  # legacy pixal_lock + the GPU lease: nothing else of this worker on the card
                self._release_cuda_state()
                sysutil.release_cuda()
                ctx.stage(f"Generating with Pixal3D on GPU {gpu} (includes model loading)", 0.02)
                img, result, spec_file = tmp / "input.png", tmp / "result.json", tmp / "job.json"
                images[0].save(img)
                spec_file.write_text(json.dumps({
                    "job_id": job.id, "image": str(img), "result": str(result), "seed": spec["seed"],
                    "params": spec["params"],  # all six: pixal_job's own defaults are the same values
                    "output_dir": str(ctx.output_dir), "tmp_dir": str(tmp), "model_dir": str(self.pixal_model_dir),
                    "naf_dir": str(self.pixal_naf_dir), "pixal_src": str(self.pixal_src),
                    "trellis2_src": str(self.trellis2_src)}))
                env = os.environ.copy()
                env.pop("MOONPIE_WORKER_TOKEN", None)
                env.pop("PYTHONPATH", None)  # the trellis2 environment's path must not leak into the pixal3d one
                env.update(ATTN_BACKEND="xformers", PYTORCH_CUDA_ALLOC_CONF="expandable_segments:True")
                with log_path.open("w") as log_file:
                    # Same process group as the worker on purpose: the scheduler kills workers by group.
                    proc = subprocess.Popen([str(self.pixal_python), "-u", str(HERE / "pixal_job.py"), str(spec_file)],
                                            cwd=self.pixal_src, env=env, stdout=log_file, stderr=subprocess.STDOUT)
                    deadline = time.monotonic() + PIXAL_TIMEOUT_S
                    try:
                        while True:
                            try:
                                proc.wait(timeout=0.5)
                                break
                            except subprocess.TimeoutExpired:
                                pass
                            if ctx.cancelled:
                                raise Cancelled()
                            if time.monotonic() > deadline:
                                raise JobError(f"Pixal generation timed out after {PIXAL_TIMEOUT_S} seconds", code="failed")
                    finally:
                        if proc.poll() is None:  # cancelled, timed out or the worker is going down
                            proc.terminate()
                            try:
                                proc.wait(timeout=10)
                            except subprocess.TimeoutExpired:
                                proc.kill()
                                proc.wait()
                if proc.returncode or not result.is_file():
                    detail = log_path.read_text(errors="replace")[-1800:]
                    raise JobError(f"Pixal generation failed (exit {proc.returncode}): {detail}", code="failed")
                data = json.loads(result.read_text())
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
            for leftover in (".mesh.tmp.npz", ".voxels.tmp.pt"):
                (ctx.output_dir / leftover).unlink(missing_ok=True)
        self._register_generation_outputs(ctx, len(preparation))
        ctx.add_output("pixal.log", "log", mime="text/plain")
        ctx.stage("complete", 1.0)
        peak = float(data["peak_allocated_gib"])
        return {"engine": "pixal3d", "model": ENGINE_NAMES["pixal3d"], "seed": spec["seed"], "mode": spec.get("mode", "stochastic"),
                "resolution": "1024_cascade", "params": spec["params"], "gaussian": bool(spec.get("gaussian")),
                "inputs": len(preparation), "preparation": preparation,
                "background_removed": preparation[0].get("background_method") == "pure_black_border",
                "faces": data["faces"], "peak_allocated_gib": peak, "peak_vram_mb": int(peak * 1024),
                "elapsed_seconds": round(time.monotonic() - started, 1), "gpu": gpu}

    def shutdown(self) -> None:
        self._active.update(ctx=None)


if __name__ == "__main__":
    main(Trellis3DWorker)
