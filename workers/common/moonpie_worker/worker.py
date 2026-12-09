"""Worker: the base class every model worker subclasses."""
from __future__ import annotations

import importlib
import json
import os
import sys
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Callable

from . import paths as _paths
from . import schema as _schema
from .context import Job, JobContext
from .errors import SpecError

Report = Callable[..., None]  # report(stage: str, progress: float | None = None)


@dataclass
class Check:
    name: str
    ok: bool
    detail: str = ""
    required: bool = True


def expand(path: str) -> Path:
    return Path(os.path.expandvars(os.path.expanduser(path)))


class Worker:
    """One model. Subclasses implement load(), run() and unload(); everything else has a working default.

    Threading: load()/unload()/park() run one at a time and never while a model job is running. run() is called from a
    thread pool, up to `capacity` model jobs at once (plus ops marked `requires_model: false`, up to `cpu_capacity`).
    A worker whose model is not thread-safe keeps the default capacity of 1 or takes its own lock.
    """

    #: Skip interpreter teardown and leave with os._exit (set where freeing pinned weights takes minutes: video).
    hard_exit: bool = False
    #: /unload always ends the process (the model cannot be released in-process).
    unload_exits: bool = False
    #: The worker implements park(): weights move to host RAM, VRAM is freed, /load brings them back quickly.
    supports_park: bool = False

    def __init__(self, manifest_path: Path | None = None):
        if manifest_path is None:
            manifest_path = Path(sys.modules[type(self).__module__].__file__).resolve().parent / "manifest.json"
        self.manifest_path = Path(manifest_path)
        self.manifest: dict[str, Any] = _paths.expand_manifest(json.loads(self.manifest_path.read_text(encoding="utf-8")))
        self.dir = self.manifest_path.parent
        ref = self.manifest.get("job_schema", {}).get("$ref") if isinstance(self.manifest.get("job_schema"), dict) else None
        if ref:  # "#/ops/<op>/job_schema": the default op's schema, written once
            node: Any = self.manifest
            for part in ref.lstrip("#/").split("/"):
                node = node[part]
            self.manifest["job_schema"] = node
        self.id: str = self.manifest["id"]
        self.kind: str = self.manifest.get("kind", self.id)
        self.capacity: int = int(self.manifest.get("capacity", 1))
        self.cpu_capacity: int = int(self.manifest.get("cpu_capacity", 2))
        self.unload_exits = bool(self.manifest.get("unload_exits", self.unload_exits))
        self.args: Any = None  # argparse namespace, set by cli.main before load()

    # ------------------------------------------------------------------ to implement
    def load(self, options: dict[str, Any], report: Report) -> dict[str, Any] | None:
        """Load the model onto the GPU. Called from a worker thread. May return extra fields for /health `load`."""
        raise NotImplementedError

    def run(self, job: Job, ctx: JobContext) -> dict[str, Any] | None:
        """Run one job. Write outputs with ctx.path()/ctx.add_output(); return the result metadata dict."""
        raise NotImplementedError

    def unload(self) -> None:
        """Release the model and its VRAM. The process stays alive unless `unload_exits`."""

    def park(self) -> None:
        """Move the weights to host RAM (only when supports_park)."""
        raise NotImplementedError

    # ------------------------------------------------------------------ optional hooks
    def add_arguments(self, parser) -> None:
        """Add worker-specific command-line flags."""

    def configure(self, args) -> None:
        """Called once after argument parsing and before the server starts (no model work here)."""

    def check(self, op: str, spec: dict[str, Any]) -> dict[str, Any]:
        """Extra validation after the JSON Schema passed; raise SpecError, or return the (possibly adjusted) spec."""
        return spec

    def health(self) -> dict[str, Any]:
        """Extra, model-specific fields for GET /health (returned under `details`). Must be quick and never block."""
        return {}

    def self_check(self) -> list[Check]:
        """Extra checks for --self-check, on top of the generic manifest / import / path / CUDA checks."""
        return []

    def shutdown(self) -> None:
        """Last call before the process exits (remove temp files, stop child processes)."""

    # ------------------------------------------------------------------ manifest helpers
    def ops(self) -> dict[str, dict[str, Any]]:
        ops = self.manifest.get("ops")
        if ops:
            return ops
        return {self.default_op: {"job_schema": self.manifest.get("job_schema", {"type": "object"}),
                                  "requires_model": True, "outputs": self.manifest.get("outputs", [])}}

    @property
    def default_op(self) -> str:
        return self.manifest.get("default_op", "generate")

    def op_requires_model(self, op: str) -> bool:
        return bool(self.ops()[op].get("requires_model", True))

    def validate(self, op: str, spec: Any) -> dict[str, Any]:
        ops = self.ops()
        if op not in ops:
            raise SpecError(f"Unknown op {op!r}; this worker supports: {', '.join(sorted(ops))}", field="op")
        if not isinstance(spec, dict):
            raise SpecError("spec must be a JSON object")
        cleaned = _schema.validate(spec, ops[op].get("job_schema") or {"type": "object"})
        return self.check(op, cleaned)

    def model_paths(self) -> list[tuple[Path, bool, str]]:
        out = []
        for item in self.manifest.get("model_paths", []):
            if isinstance(item, str):
                out.append((expand(item), True, ""))
            else:
                out.append((expand(item["path"]), bool(item.get("required", True)), item.get("note", "")))
        return out

    # ------------------------------------------------------------------ self-check
    def run_self_check(self, need_cuda: bool = True) -> dict[str, Any]:
        checks: list[Check] = []
        missing = [k for k in ("id", "kind", "title", "license", "python_env", "entry", "vram_mb", "host_ram_mb",
                               "gpus_per_replica", "idle_ttl_s", "capacity", "startup_timeout_s", "job_schema", "outputs")
                   if k not in self.manifest]
        checks.append(Check("manifest", not missing, "missing: " + ", ".join(missing) if missing else str(self.manifest_path)))
        for op, spec in self.ops().items():
            try:
                _schema.validate({}, {"type": "object", "properties": (spec.get("job_schema") or {}).get("properties", {})})
                checks.append(Check(f"schema:{op}", True, "defaults are valid"))
            except Exception as exc:  # noqa: BLE001
                checks.append(Check(f"schema:{op}", False, f"defaults do not validate: {exc}"))
        for name in self.manifest.get("self_check", {}).get("imports", []):
            try:
                mod = importlib.import_module(name)
                checks.append(Check(f"import:{name}", True, str(getattr(mod, "__version__", "ok"))))
            except Exception as exc:  # noqa: BLE001 - report every broken import, do not stop at the first
                checks.append(Check(f"import:{name}", False, f"{type(exc).__name__}: {exc}"[:300]))
        for path, required, note in self.model_paths():
            ok = path.exists()
            checks.append(Check(f"path:{path}", ok, note or ("present" if ok else "missing"), required=required))
        for binary in self.manifest.get("self_check", {}).get("binaries", []):
            import shutil
            found = shutil.which(binary)
            checks.append(Check(f"binary:{binary}", bool(found), found or "not on PATH"))
        gpus = int(self.manifest.get("gpus_per_replica", 1))
        # A worker whose model runs outside Python (image-sdcpp: sd-cli on Vulkan) has no torch to ask.
        if gpus > 0 and self.manifest.get("self_check", {}).get("cuda", True):
            checks.append(self._cuda_check(gpus, need_cuda))
        try:
            checks.extend(self.self_check())
        except Exception as exc:  # noqa: BLE001
            checks.append(Check("worker-self-check", False, f"{type(exc).__name__}: {exc}"[:300]))
        ok = all(c.ok or not c.required for c in checks)
        return {"ok": ok, "worker": self.id, "python": sys.version.split()[0], "executable": sys.executable,
                "checks": [asdict(c) for c in checks]}

    def _cuda_check(self, gpus: int, required: bool) -> Check:
        try:
            import torch
            if not torch.cuda.is_available():
                return Check("cuda", False, f"torch {torch.__version__}: CUDA is not available "
                             f"(CUDA_VISIBLE_DEVICES={os.environ.get('CUDA_VISIBLE_DEVICES', '<unset>')})", required)
            count = torch.cuda.device_count()
            names = ", ".join(sorted({torch.cuda.get_device_name(i) for i in range(count)}))
            return Check("cuda", True, f"torch {torch.__version__}, {count} visible device(s): {names}"
                         + ("" if count >= gpus else f" (pair mode needs {gpus}; single-GPU fallback applies)"), required)
        except Exception as exc:  # noqa: BLE001
            return Check("cuda", False, f"{type(exc).__name__}: {exc}"[:300], required)
