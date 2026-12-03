#!/usr/bin/env python3
"""Moon-Pie 3D post-processing worker (CPU only): preview, export, segment, parts.

Ported from ai3d/studio/services/studio_post.py (the pipeline, kept in studio_post.py next to this file) and the
preview / export / segment / parts routes of studio_api.py (BuildOptions, SegmentRequest, error mapping). See README.md.

    MOONPIE_WORKER_TOKEN=... <envs/trellis1>/bin/python workers/3d/post_worker.py --port 9411

No model and no GPU: every op has requires_model false, so jobs run right after start, without POST /load.
"""
from __future__ import annotations

import json
import logging
import os
import re
import sys
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "common"))
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from moonpie_worker import Check, JobError, SpecError, Worker, main  # noqa: E402

log = logging.getLogger("moonpie.worker.3d-post")

BUILD_KEYS = ("target_faces", "remove_debris", "smooth", "boxes", "clean_wheels", "remove_wipers", "wheel_style",
              "texture", "texture_size", "part_state", "up_axis", "height", "pivot")
PBR_FORMATS = {"glb", "fbx", "blend", "obj", "usdz", "stl"}
PBR_NAME = re.compile(r"^pbr-(\d+)-(\d+)-[01](-nosnap)?\.glb$")
MESH_FILE = "mesh.npz"
PARTS_FILE = "parts.npz"


def _post():
    import studio_post  # numpy / scipy / PIL; open3d, xatlas, pxr, trimesh, sklearn are imported where they are used
    return studio_post


def _export_child(ref, fmt: str, opts: dict[str, Any], out_path: str, conn) -> None:
    """Runs in a child process: one export, written to `out_path`; sends back (name, mime) or the error."""
    try:
        data, name, mime = _post().export_asset(ref, fmt, opts)
        Path(out_path).write_bytes(data)
        conn.send(("ok", name, mime))
    except BaseException as exc:  # noqa: BLE001 - everything goes back to the worker as a job error
        conn.send(("error", type(exc).__name__, str(exc)[:2000]))
    finally:
        conn.close()


def export_in_child(ref, fmt: str, opts: dict[str, Any], out_path: Path, ctx) -> tuple[str, str]:
    """An export in its own process: a big mesh keeps CPUs busy for many minutes, and in a thread of this process it
    starved the health check, so the server took the worker for dead and sent the same export again. Cancelling the
    job ends the child."""
    import multiprocessing as mp
    spawn = mp.get_context("spawn")
    parent, child = spawn.Pipe(duplex=False)
    proc = spawn.Process(target=_export_child, args=(ref, fmt, opts, str(out_path), child), daemon=True)
    proc.start()
    child.close()
    try:
        while not parent.poll(1.0):
            ctx.check_cancelled()
            if not proc.is_alive() and not parent.poll(0):
                raise JobError(f"The export process stopped (exit code {proc.exitcode})", code="failed", http_status=500)
        reply = parent.recv()
    finally:
        if proc.is_alive():
            proc.terminate()
        proc.join(10)
        if proc.is_alive():
            proc.kill()
        parent.close()
    if reply[0] == "ok":
        return reply[1], reply[2]
    kind, message = reply[1], reply[2]
    if kind == "FileNotFoundError":
        raise FileNotFoundError(message)
    if kind == "ValueError":
        raise ValueError(message)
    raise RuntimeError(f"{kind}: {message}" if kind != "RuntimeError" else message)


def pbr_edited(spec: dict[str, Any], has_parts_file: bool) -> bool:
    """studio_post.export_asset: does a PBR export have to go through split_pbr_glb (parts, cut boxes, transform)?"""
    state = spec.get("part_state") or {}
    return bool(spec.get("boxes")) or has_parts_file or float(spec.get("height") or 0) > 0 \
        or spec.get("pivot", "keep") != "keep" \
        or any(s.get("color") or s.get("visible") is False for s in state.values())


class PostWorker(Worker):
    def __init__(self):
        super().__init__(HERE / "manifest.post.json")

    # ------------------------------------------------------------------ lifecycle (nothing to load)
    def load(self, options, report):
        report("no model: CPU post-processing", 1.0)
        return {"cpu_only": True}

    def unload(self) -> None:
        if "studio_post" in sys.modules:
            sys.modules["studio_post"].drop_caches()

    def health(self) -> dict[str, Any]:
        details: dict[str, Any] = {"cpu_only": True, "blender": None, "cached_bases": 0, "cached_builds": 0}
        post = sys.modules.get("studio_post")
        if post is not None:
            try:
                details.update(cached_bases=len(post._base_cache), cached_builds=len(post._core_cache))
            except Exception:  # noqa: BLE001
                pass
        try:
            from moonpie_worker.paths import resolve_roots
            hits = sorted(Path(os.environ.get("STUDIO_TOOLS_DIR") or Path(resolve_roots()["MOONPIE_RUNTIME"]) / "tools").glob("blender*/blender"))
            details["blender"] = bool(hits)
        except OSError:
            pass
        return details

    def self_check(self) -> list[Check]:
        checks: list[Check] = []

        def attempt(name: str, fn, required: bool = True) -> None:
            try:
                checks.append(Check(name, True, str(fn() or "ok"), required))
            except Exception as exc:  # noqa: BLE001
                checks.append(Check(name, False, f"{type(exc).__name__}: {exc}"[:300], required))

        def pipeline():
            post = _post()
            import components  # noqa: F401
            import parts_vehicle  # noqa: F401
            return "studio_post, components, parts_vehicle; formats " + ",".join(post.FORMATS)

        def blender():
            binary = _post().blender_binary()
            if binary is None:
                raise FileNotFoundError("no executable matches $STUDIO_TOOLS_DIR/blender*/blender (fbx, blend and "
                                        "non-GLB PBR exports are unavailable)")
            return str(binary)

        def usd():
            from pxr import Usd, UsdUtils  # noqa: F401
            return "pxr (usdz writer)"

        attempt("post-pipeline", pipeline)
        attempt("usd", usd)
        attempt("blender", blender, required=False)
        script = HERE / "blender_convert.py"
        checks.append(Check("blender_convert.py", script.is_file(), str(script)))
        return checks

    # ------------------------------------------------------------------ validation
    def check(self, op: str, spec: dict[str, Any]) -> dict[str, Any]:
        if op in ("preview", "export"):
            raw = op == "export" and spec["fmt"] in ("npz", "gaussian")
            if spec["texture"] == "pbr" and not raw:
                if op == "export" and spec["fmt"] not in PBR_FORMATS:
                    raise SpecError("PBR textures export as GLB, FBX, Blender, OBJ, USDZ or STL.", field="fmt")
                if not spec.get("pbr_glb"):
                    raise SpecError("texture \"pbr\" needs pbr_glb: the path of the GLB baked by the 3d worker's bake op "
                                    "for these options", field="pbr_glb")
        return spec

    # ------------------------------------------------------------------ inputs
    @staticmethod
    def _mesh_dir(ctx, source_dir: str) -> Path:
        """require_mesh: the confined generation directory, or 409 'This job has no mesh yet'."""
        try:
            return ctx.resolve_input(str(Path(source_dir) / MESH_FILE), "source_dir").parent
        except SpecError as exc:
            if exc.http_status == 404:
                raise JobError("This job has no mesh yet", code="not_found", http_status=409) from None
            raise

    @staticmethod
    def _parts_file(ctx, parts_dir: str | None) -> Path | None:
        """The parts file to use, or None for the legacy location next to the mesh (<source_dir>/parts.npz)."""
        if not parts_dir:
            return None
        target = Path(parts_dir) / PARTS_FILE
        try:
            return ctx.resolve_input(str(target), "parts_dir")
        except SpecError as exc:
            if exc.http_status == 404:
                return target.resolve()  # confined but absent: the mesh has no parts
            raise

    def _ref(self, ctx, spec: dict[str, Any], op: str):
        post = _post()
        source = self._mesh_dir(ctx, spec["source_dir"])
        pbr = None
        if op in ("preview", "export") and spec.get("texture") == "pbr" and spec.get("pbr_glb") \
                and not (op == "export" and spec["fmt"] in ("npz", "gaussian")):
            try:
                pbr = ctx.resolve_input(str(spec["pbr_glb"]), "pbr_glb")
            except SpecError as exc:
                if exc.http_status == 404:
                    raise JobError("The baked PBR GLB was not found; run the 3d worker's bake op first",
                                   code="not_found", http_status=404) from None
                raise
            want = post.pbr_bake_request(spec, max_size=2048 if op == "preview" else 4096)
            named = PBR_NAME.match(pbr.name)
            if named and (int(named.group(1)), int(named.group(2))) != want:
                raise SpecError(f"pbr_glb was baked with {named.group(1)} faces at {named.group(2)} px, but these options "
                                f"need a bake with target_faces {want[0]} and texture_size {want[1]}", field="pbr_glb")
        if op == "segment":
            return post.JobRef(source, parts=ctx.path(PARTS_FILE), parts_writable=True)
        return post.JobRef(source, parts=self._parts_file(ctx, spec.get("parts_dir")), pbr_glb=pbr, stem=spec.get("stem"))

    # ------------------------------------------------------------------ jobs
    def run(self, job, ctx):
        post = _post()
        spec = job.spec
        try:
            ref = self._ref(ctx, spec, job.op)
            ctx.check_cancelled()
            if job.op == "preview":
                return self._preview(post, ref, spec, ctx)
            if job.op == "export":
                return self._export(post, ref, spec, ctx)
            if job.op == "segment":
                return self._segment(post, ref, spec, ctx)
            return self._parts(post, ref, ctx)
        except JobError:
            raise
        # studio_api.run_build: FileNotFoundError -> 404, ValueError -> 422, RuntimeError -> 500
        except FileNotFoundError as exc:
            raise JobError(str(exc), code="not_found", http_status=404) from exc
        except ValueError as exc:
            raise SpecError(str(exc)) from exc
        except RuntimeError as exc:
            log.exception("job %s failed", job.id)
            raise JobError(str(exc), code="failed", http_status=500) from exc

    @staticmethod
    def _write(ctx, name: str, data: bytes) -> None:
        target = ctx.path(name)
        temp = target.with_name("." + target.name + ".tmp")
        temp.write_bytes(data)
        temp.replace(target)

    @staticmethod
    def _options(spec: dict[str, Any]) -> dict[str, Any]:
        return {key: spec[key] for key in BUILD_KEYS}

    def _preview(self, post, ref, spec, ctx) -> dict[str, Any]:
        opts = self._options(spec)
        ctx.stage("building preview", 0.05)
        data, info = post.build_preview(ref, opts)
        ctx.check_cancelled()
        ctx.stage("writing", 0.95)
        self._write(ctx, "preview.glb", data)
        ctx.add_output("preview.glb", "glb")
        meta = {**info, "file": "preview.glb", "mime": "model/gltf-binary", "size_bytes": len(data)}
        if opts["texture"] == "pbr":
            faces, size = post.pbr_bake_request(opts, max_size=2048)
            meta["pbr_bake"] = {"target_faces": faces, "texture_size": size}
        return meta

    def _export(self, post, ref, spec, ctx) -> dict[str, Any]:
        opts = self._options(spec)
        fmt = spec["fmt"]
        ctx.stage(f"exporting {fmt}", 0.05)
        temp = ctx.path(".export.tmp")
        try:
            name, mime = export_in_child(ref, fmt, opts, temp, ctx)
            ctx.check_cancelled()
            ctx.stage("writing", 0.95)
            size = temp.stat().st_size
            temp.replace(ctx.path(name))
        finally:
            temp.unlink(missing_ok=True)
        ctx.add_output(name, fmt, mime=mime)
        meta = {"file": name, "filename": name, "mime": mime, "format": fmt, "size_bytes": size}
        if opts["texture"] == "pbr" and fmt not in ("npz", "gaussian"):
            faces, size = post.pbr_bake_request(opts)
            meta["pbr_bake"] = {"target_faces": faces, "texture_size": size}
            meta["edited"] = pbr_edited(spec, post.job_path(ref, ".parts.npz").is_file())
        return meta

    def _segment(self, post, ref, spec, ctx) -> dict[str, Any]:
        ctx.stage(f"segmenting ({spec['method']})", 0.05)
        result = post.segment_parts(ref, spec["method"], spec["count"], spec["min_share"],
                                    spec["position_weight"], spec["normal_weight"], spec["color_weight"])
        ctx.add_output(PARTS_FILE, "parts")
        self._write(ctx, "parts.json", json.dumps(result).encode())
        ctx.add_output("parts.json", "json")
        return {"parts": result["parts"], "method": spec["method"]}

    def _parts(self, post, ref, ctx) -> dict[str, Any]:
        parts = post.stored_parts(ref)
        self._write(ctx, "parts.json", json.dumps({"parts": parts}).encode())
        ctx.add_output("parts.json", "json")
        return {"parts": parts}

    def shutdown(self) -> None:
        self.unload()


if __name__ == "__main__":
    main(PostWorker)
