"""Job and JobContext: what Worker.run() receives."""
from __future__ import annotations

import base64
import binascii
import contextlib
import mimetypes
import os
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterator

from .errors import Cancelled, SpecError

MIME = {".glb": "model/gltf-binary", ".npz": "application/x-npz", ".pt": "application/octet-stream",
        ".wav": "audio/wav", ".flac": "audio/flac", ".mp3": "audio/mpeg", ".ogg": "audio/ogg",
        ".mp4": "video/mp4", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
        ".webp": "image/webp", ".json": "application/json", ".zip": "application/zip",
        ".usdz": "model/vnd.usdz+zip", ".fbx": "application/octet-stream", ".blend": "application/x-blender",
        ".stl": "model/stl", ".ply": "application/octet-stream", ".obj": "text/plain", ".pcm": "application/octet-stream",
        ".npy": "application/octet-stream", ".pkl": "application/octet-stream"}


@dataclass
class Job:
    """One accepted /run request."""
    id: str
    op: str
    spec: dict[str, Any]
    output_dir: Path
    input_dir: Path | None = None
    meta: dict[str, Any] = field(default_factory=dict)  # opaque parent data echoed back in the result


class JobContext:
    """Progress reporting, cancellation, output registration and timing for one running job. Thread-safe."""

    def __init__(self, job: Job, emit: Callable[[dict], None], read_roots: list[Path] | None = None):
        self.job = job
        self.output_dir = job.output_dir
        self.input_dir = job.input_dir
        self._emit = emit
        self._cancel = threading.Event()
        self._cancel_hooks: list[Callable[[], None]] = []
        self._lock = threading.Lock()
        self._files: list[dict[str, Any]] = []
        self._stages: list[dict[str, Any]] = []
        self._stage: tuple[str, float] | None = None
        self._roots = [p.resolve() for p in (read_roots or [])]
        self.started = time.monotonic()
        self.metadata: dict[str, Any] = {}

    # ------------------------------------------------------------------ events
    def emit(self, type: str, **fields: Any) -> None:
        """Send any event. `type` should be one of progress, stage, preview, log (result/error are sent for you)."""
        self._emit({"type": type, **fields})

    def progress(self, fraction: float, message: str | None = None, **extra: Any) -> None:
        """Overall job progress, 0..1. Optional step/steps/eta_s extras are passed through."""
        event: dict[str, Any] = {"progress": round(max(0.0, min(1.0, float(fraction))), 4)}
        if message is not None:
            event["message"] = message
        event.update(extra)
        self.emit("progress", **event)

    def stage(self, name: str, progress: float | None = None, **extra: Any) -> None:
        """Enter a named stage. The previous stage is closed and its duration lands in the result's timings."""
        now = time.monotonic()
        with self._lock:
            if self._stage is not None:
                self._stages.append({"name": self._stage[0], "seconds": round(now - self._stage[1], 3)})
            self._stage = (name, now)
        event: dict[str, Any] = {"stage": name}
        if progress is not None:
            event["progress"] = round(max(0.0, min(1.0, float(progress))), 4)
        event.update(extra)
        self.emit("stage", **event)

    def log(self, message: str, level: str = "info", **extra: Any) -> None:
        self.emit("log", level=level, message=str(message)[:4000], **extra)

    def preview(self, kind: str, data: bytes | None = None, file: str | None = None, **extra: Any) -> None:
        """An intermediate artefact: inline bytes (sent base64 as `data`) or a file already in the output dir."""
        event: dict[str, Any] = {"kind": kind, **extra}
        if data is not None:
            event["data"] = base64.b64encode(data).decode("ascii")
            event["bytes"] = len(data)
        if file is not None:
            event["file"] = file
        self.emit("preview", **event)

    # ------------------------------------------------------------------ cancellation
    @property
    def cancelled(self) -> bool:
        return self._cancel.is_set()

    def check_cancelled(self) -> None:
        """Call at every safe point (between denoising steps, before a decode). Raises Cancelled when asked to stop."""
        if self._cancel.is_set():
            raise Cancelled()

    def on_cancel(self, hook: Callable[[], None]) -> None:
        """Register a callback fired (from the server thread) the moment cancellation is requested."""
        with self._lock:
            self._cancel_hooks.append(hook)
            fire = self._cancel.is_set()
        if fire:
            hook()

    def request_cancel(self) -> None:
        with self._lock:
            already = self._cancel.is_set()
            self._cancel.set()
            hooks = [] if already else list(self._cancel_hooks)
        for hook in hooks:
            try:
                hook()
            except Exception:  # noqa: BLE001 - a hook must never break the cancel route
                pass

    def sleep(self, seconds: float) -> None:
        """Sleep that wakes up early (and raises Cancelled) when the job is cancelled."""
        if self._cancel.wait(seconds):
            raise Cancelled()

    # ------------------------------------------------------------------ timing
    @contextlib.contextmanager
    def timer(self, name: str) -> Iterator[None]:
        """Time a block; it is added to the result's timings.stages without emitting a stage event."""
        t0 = time.monotonic()
        try:
            yield
        finally:
            self.add_timing(name, time.monotonic() - t0)

    def add_timing(self, name: str, seconds: float) -> None:
        with self._lock:
            self._stages.append({"name": name, "seconds": round(float(seconds), 3)})

    def elapsed(self) -> float:
        return time.monotonic() - self.started

    def timings(self) -> list[dict[str, Any]]:
        now = time.monotonic()
        with self._lock:
            stages = list(self._stages)
            if self._stage is not None:
                stages.append({"name": self._stage[0], "seconds": round(now - self._stage[1], 3)})
                self._stage = None
        return stages

    # ------------------------------------------------------------------ files
    def path(self, name: str) -> Path:
        """Absolute path for an output file name (relative to the job's output dir; sub-folders are created)."""
        target = (self.output_dir / name).resolve()
        root = self.output_dir.resolve()
        if root != target and root not in target.parents:
            raise ValueError(f"Output file {name!r} would leave the job's output directory")
        target.parent.mkdir(parents=True, exist_ok=True)
        return target

    def add_output(self, name: str, kind: str | None = None, **meta: Any) -> dict[str, Any]:
        """Register a finished output file (it must already exist). Listed in the result event, in call order."""
        target = self.path(name)
        if not target.is_file():
            raise FileNotFoundError(f"Output file {name} was not written")
        entry = {"name": Path(name).as_posix(), "kind": kind or target.suffix.lstrip(".") or "file",
                 "bytes": target.stat().st_size,
                 "mime": MIME.get(target.suffix.lower()) or mimetypes.guess_type(target.name)[0] or "application/octet-stream",
                 **meta}
        with self._lock:
            self._files = [f for f in self._files if f["name"] != entry["name"]] + [entry]
        return entry

    def files(self) -> list[dict[str, Any]]:
        with self._lock:
            return list(self._files)

    # ------------------------------------------------------------------ inputs
    def read_blob(self, ref: Any, max_bytes: int | None = None, label: str = "input") -> bytes:
        """Resolve a binary input reference (PROTOCOL.md, "Binary inputs") to bytes.

        ref is a base64 string, a `data:` URL, {"base64": "..."} or {"path": "..."} (relative to the job's input_dir,
        or absolute inside an allowed root).
        """
        if isinstance(ref, dict) and "path" in ref:
            target = self.resolve_input(ref["path"], label)
            size = target.stat().st_size
            if max_bytes is not None and size > max_bytes:
                raise SpecError(f"{label} is larger than {max_bytes // (1024 * 1024)} MB", http_status=413)
            return target.read_bytes()
        if isinstance(ref, dict) and "base64" in ref:
            ref = ref["base64"]
        if not isinstance(ref, str) or not ref:
            raise SpecError(f"{label} must be base64 text, a data: URL or {{\"path\": ...}}")
        encoded = ref.split(",", 1)[1] if ref.startswith("data:") and "," in ref else ref
        try:
            raw = base64.b64decode(encoded, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise SpecError(f"{label} is not valid base64") from exc
        if max_bytes is not None and len(raw) > max_bytes:
            raise SpecError(f"{label} is larger than {max_bytes // (1024 * 1024)} MB", http_status=413)
        return raw

    def resolve_input(self, value: str, label: str = "input") -> Path:
        """Resolve a path reference and confine it to the job's dirs and the configured read roots."""
        path = Path(value)
        if not path.is_absolute():
            if self.input_dir is None:
                raise SpecError(f"{label}: a relative path needs input_dir in the /run request")
            path = self.input_dir / path
        path = path.resolve()
        roots = list(self._roots)
        for extra in (self.input_dir, self.output_dir):
            if extra is not None:
                roots.append(Path(extra).resolve())
        if not any(root == path or root in path.parents for root in roots):
            raise SpecError(f"{label}: path is outside the directories this worker may read")
        if any(deny == path or deny in path.parents for deny in denied_roots_from_env()):
            raise SpecError(f"{label}: path is outside the directories this worker may read")
        if not path.is_file():
            raise SpecError(f"{label}: file not found", http_status=404)
        return path


#: Directories of $MOONPIE_HOME a path input may name: job outputs (uploads, avatar looks and the voice library live
#: under outputs/ too) and model files. Never the whole data directory.
HOME_READ_DIRS = ("outputs", "models")
#: Never readable through a path input, whatever the read roots say: keys and tokens, the databases, agent projects,
#: the server config.
HOME_DENIED = ("secrets", "db", "projects", "config.json")


def read_roots_from_env() -> list[Path]:
    roots = []
    if os.environ.get("MOONPIE_HOME"):
        home = Path(os.environ["MOONPIE_HOME"])
        roots += [home / name for name in HOME_READ_DIRS]
    for item in os.environ.get("MOONPIE_WORKER_READ_ROOTS", "").split(":"):
        if item.strip():
            roots.append(Path(item.strip()))
    return roots


def write_roots_from_env() -> list[Path]:
    """Where a worker may write: MOONPIE_WORKER_WRITE_ROOTS entries and $MOONPIE_HOME/outputs (resolved)."""
    roots = [Path(p).resolve() for p in os.environ.get("MOONPIE_WORKER_WRITE_ROOTS", "").split(":") if p.strip()]
    if os.environ.get("MOONPIE_HOME"):
        roots.append((Path(os.environ["MOONPIE_HOME"]) / "outputs").resolve())
    return roots


def confine_write(value: str | Path, label: str) -> Path:
    """`value` resolved, refused (SpecError) when write roots exist and it is outside them or under a denied root.
    With no write root configured (development) any absolute path is accepted, as for output_dir."""
    path = Path(value)
    if not path.is_absolute():
        raise SpecError(f"{label} must be an absolute path", field=label)
    path = path.resolve()
    roots = write_roots_from_env()
    if roots and (not any(root == path or root in path.parents for root in roots)
                  or any(deny == path or deny in path.parents for deny in denied_roots_from_env())):
        raise SpecError(f"{label}: path is outside the directories this worker may write", field=label)
    return path


def denied_roots_from_env() -> list[Path]:
    if not os.environ.get("MOONPIE_HOME"):
        return []
    home = Path(os.environ["MOONPIE_HOME"]).resolve()
    return [home / name for name in HOME_DENIED]
