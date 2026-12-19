#!/usr/bin/env python3
"""Moon-Pie render worker: Blender + Cycles on the GPU this worker was started on (docs/RENDER.md).

    MOONPIE_WORKER_TOKEN=... CUDA_VISIBLE_DEVICES=2 <env>/bin/python workers/render/worker.py --port 9431

There is no model: /load only finds Blender (and bwrap when the sandbox is required) and checks that the GPU is there.
Each job starts its own Blender process, in the bubblewrap sandbox, and ends it:

- op `scene`: open the scene (`.blend` and/or run the Python script that builds it), pack it into `scene.blend`
  and write `scene.json` (frame range, size, samples, whether it has a camera);
- op `render`: render frames `start..end` (or one strip of a picture, through Cycles' render border) of `scene.blend`.

The server cuts a render into pieces and runs one piece per worker, so a render on three GPUs is three of these
workers side by side (generators/render.ts).
"""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "common"))

from moonpie_worker import Check, JobError, SpecError, Worker, main  # noqa: E402

log = logging.getLogger("moonpie.worker.render")

SAMPLE = re.compile(r"Sample (\d+)/(\d+)")
FRAME_DONE = re.compile(r"^MOONPIE_FRAME_DONE (\d+)")
IMAGE_EXT = {"png", "jpg", "exr"}
#: Folders a sandboxed Blender sees read-only besides its own install and the job's files (libraries, CUDA driver).
SYSTEM_RO = ("/usr", "/lib", "/lib64", "/lib32", "/bin", "/sbin", "/opt/nvidia")
#: Single files of /etc a program needs to start (the dynamic linker's cache, time zone); never the whole of /etc.
ETC_RO = ("/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d", "/etc/localtime", "/etc/alternatives", "/etc/fonts",
          "/etc/OpenCL", "/etc/vulkan", "/etc/glvnd", "/etc/nsswitch.conf")


def find_blender() -> Path | None:
    """$BLENDER_BIN, else the newest $STUDIO_TOOLS_DIR/blender*/blender (the 3D workbench installs it there)."""
    explicit = os.environ.get("BLENDER_BIN")
    if explicit and Path(explicit).is_file():
        return Path(explicit)
    tools = os.environ.get("STUDIO_TOOLS_DIR")
    if not tools:
        try:
            from moonpie_worker.paths import resolve_roots
            tools = str(Path(resolve_roots()["MOONPIE_RUNTIME"]) / "tools")
        except Exception:  # noqa: BLE001
            return None
    hits = sorted(Path(tools).glob("blender*/blender"))
    return hits[-1] if hits else None


_IDENTITY_DIR: Path | None = None


def sandbox_identity() -> tuple[Path, Path]:
    """A one-line /etc/passwd and /etc/group for the sandbox: the worker's own uid and gid, none of the host's users.

    With no passwd entry for its uid, Blender 4.2 crashes at random on start-up (exit 139 with no output, about one
    start in four); with this entry it starts every time."""
    global _IDENTITY_DIR
    if _IDENTITY_DIR is None or not (_IDENTITY_DIR / "passwd").is_file():
        import tempfile
        folder = Path(tempfile.mkdtemp(prefix="moonpie-render-id-"))
        uid, gid = os.getuid(), os.getgid()
        (folder / "passwd").write_text(f"moonpie:x:{uid}:{gid}:Moon-Pie render:/tmp:/usr/sbin/nologin\n", encoding="utf-8")
        (folder / "group").write_text(f"moonpie:x:{gid}:\n", encoding="utf-8")
        _IDENTITY_DIR = folder
    return _IDENTITY_DIR / "passwd", _IDENTITY_DIR / "group"


def sandbox_command(blender: Path, args: list[str], read_only: list[Path], writable: list[Path], env: dict[str, str]) -> list[str]:
    """bwrap around Blender: no network, a private /tmp and /proc, the GPU device files, only the named folders.

    Everything is read-only except `writable` (the piece's output folder). The data directory, keys and the server's
    other files are simply not there."""
    bwrap = shutil.which("bwrap")
    if not bwrap:
        raise JobError("The render sandbox needs bubblewrap (bwrap), which is not installed on this server. Install it "
                       "(apt install bubblewrap) or set generators.render.sandbox to off on a trusted machine.",
                       code="model_unavailable", http_status=503)
    cmd = [bwrap, "--unshare-all", "--die-with-parent", "--new-session", "--clearenv",
           "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/run"]
    for path in SYSTEM_RO:
        if os.path.islink(path):
            cmd += ["--symlink", os.readlink(path), path]
        elif os.path.isdir(path):
            cmd += ["--ro-bind", path, path]
    for path in ETC_RO:
        if os.path.exists(path):
            cmd += ["--ro-bind", path, path]
    # Blender needs a passwd entry for its uid (see sandbox_identity); the host's user list stays hidden.
    passwd, group = sandbox_identity()
    cmd += ["--ro-bind", str(passwd), "/etc/passwd", "--ro-bind", str(group), "/etc/group"]
    # CUDA reads the driver's view of the cards from /sys and /proc/driver/nvidia.
    if os.path.isdir("/sys"):
        cmd += ["--ro-bind", "/sys", "/sys"]
    for dev in sorted(Path("/dev").glob("nvidia*")):
        if dev.is_char_device():
            cmd += ["--dev-bind", str(dev), str(dev)]
    if Path("/dev/dri").is_dir():
        cmd += ["--dev-bind", "/dev/dri", "/dev/dri"]
    install = blender.resolve().parent
    cmd += ["--ro-bind", str(install), str(install)]
    seen: set[str] = {str(install)}
    for path in read_only:
        real = str(path.resolve())
        if real not in seen:
            cmd += ["--ro-bind", real, real]
            seen.add(real)
    for path in writable:
        real = str(path.resolve())
        cmd += ["--bind", real, real]
    for name, value in env.items():
        cmd += ["--setenv", name, value]
    cmd += ["--chdir", "/tmp", "--", str(blender.resolve()), *args]
    return cmd


def blender_env() -> dict[str, str]:
    """The environment Blender gets: the GPU this worker owns, and nothing of the server's (no tokens, no keys)."""
    env = {"PATH": "/usr/bin:/bin", "HOME": "/tmp", "LANG": "C.UTF-8", "TMPDIR": "/tmp"}
    for name in ("CUDA_VISIBLE_DEVICES", "CUDA_DEVICE_ORDER", "NVIDIA_VISIBLE_DEVICES"):
        if os.environ.get(name):
            env[name] = os.environ[name]
    return env


class RenderWorker(Worker):
    def __init__(self):
        super().__init__(HERE / "manifest.json")
        self.blender: Path | None = None
        self.version: str | None = None
        self._procs: dict[str, subprocess.Popen] = {}
        self._lock = threading.Lock()

    # ------------------------------------------------------------------ lifecycle
    def load(self, options, report):
        report("finding Blender", 0.2)
        blender = find_blender()
        if not blender:
            raise JobError("Blender is not installed: unpack the Blender Linux tarball under $STUDIO_TOOLS_DIR "
                           "(runtime/tools/blender-<version>-linux-x64), or set BLENDER_BIN", code="model_unavailable")
        self.blender = blender
        try:
            out = subprocess.run([str(blender), "-b", "--factory-startup", "--version"], capture_output=True, text=True, timeout=60,
                                 env={**blender_env(), "PATH": os.environ.get("PATH", "/usr/bin:/bin")})
            first = (out.stdout or "").strip().splitlines()
            self.version = first[0].replace("Blender", "").strip() if first else None
        except Exception as exc:  # noqa: BLE001
            raise JobError(f"Blender would not start: {exc}", code="model_unavailable") from exc
        report("ready", 1.0)
        return {"blender": self.version, "binary": str(blender), "bwrap": bool(shutil.which("bwrap")),
                "gpus": os.environ.get("CUDA_VISIBLE_DEVICES")}

    def unload(self) -> None:
        self._stop_all()

    def shutdown(self) -> None:
        self._stop_all()

    def health(self) -> dict[str, Any]:
        with self._lock:
            running = len(self._procs)
        return {"blender": self.version, "running": running, "bwrap": bool(shutil.which("bwrap"))}

    def self_check(self) -> list[Check]:
        blender = find_blender()
        checks = [Check("blender", blender is not None, str(blender) if blender else "no $STUDIO_TOOLS_DIR/blender*/blender")]
        checks.append(Check("bwrap", shutil.which("bwrap") is not None, shutil.which("bwrap") or "bubblewrap not installed (the sandbox needs it)"))
        for name in ("prepare_scene.py", "render_piece.py"):
            checks.append(Check(name, (HERE / "blender" / name).is_file(), str(HERE / "blender" / name)))
        return checks

    def _stop_all(self) -> None:
        with self._lock:
            procs = list(self._procs.values())
        for proc in procs:
            _kill(proc)

    # ------------------------------------------------------------------ jobs
    def run(self, job, ctx):
        if self.blender is None:
            self.blender = find_blender()
        if self.blender is None:
            raise JobError("Blender is not installed on this server", code="model_unavailable", http_status=503)
        spec = job.spec
        if job.op == "scene":
            return self._prepare(job, ctx, spec)
        if job.op == "render":
            return self._render(job, ctx, spec)
        raise SpecError(f"unknown op {job.op}")

    def _prepare(self, job, ctx, spec):
        blend = ctx.resolve_input(spec["blend"], "blend") if spec.get("blend") else None
        script = ctx.resolve_input(spec["script"], "script") if spec.get("script") else None
        if not blend and not script:
            raise SpecError("a scene needs a .blend file or a script")
        out = ctx.output_dir
        out.mkdir(parents=True, exist_ok=True)
        args = ["-b"]
        if blend:
            args.append(str(blend))
        else:
            args.append("--factory-startup")
        # A .blend's own scripts and drivers never run; the scene script (if any) is what the caller sent.
        args += ["--disable-autoexec", "--python-exit-code", "3"]
        if script:
            args += ["--python", str(script)]
        args += ["--python", str(HERE / "blender" / "prepare_scene.py"), "--", str(out)]
        ctx.stage("scene", 0.05)
        read_only = [p.parent for p in (blend, script) if p] + [HERE / "blender"]
        lines = self._blender(job, ctx, spec, args, read_only, [out], progress=lambda line: None)
        if not (out / "scene.blend").is_file() or not (out / "scene.json").is_file():
            raise JobError(_failure("The scene could not be opened", lines), code="invalid_request", http_status=422)
        ctx.add_output("scene.blend", "blend")
        ctx.add_output("scene.json", "data")
        info = json.loads((out / "scene.json").read_text(encoding="utf-8"))
        ctx.progress(1.0, "scene ready")
        return {"scene": info, "blender": self.version}

    def _render(self, job, ctx, spec):
        scene = ctx.resolve_input(spec["scene"], "scene")
        frames = spec["frames"]
        numbers = list(range(int(frames["start"]), int(frames["end"]) + 1, max(1, int(frames.get("step", 1)))))
        if not numbers:
            raise SpecError("no frames to render", field="frames")
        out = ctx.output_dir
        out.mkdir(parents=True, exist_ok=True)
        piece = {
            "out": str(out), "frames": frames, "width": spec["width"], "height": spec["height"], "samples": spec["samples"],
            "denoise": spec.get("denoise", True), "seed": spec.get("seed"), "transparent": spec.get("transparent", False),
            "border": spec.get("border"), "format": spec.get("format", "png"), "device": spec.get("device", "CUDA"),
        }
        (out / ".piece.json").write_text(json.dumps(piece), encoding="utf-8")
        args = ["-b", str(scene), "--disable-autoexec", "--python-exit-code", "3",
                "--python", str(HERE / "blender" / "render_piece.py"), "--", str(out / ".piece.json")]
        done = {"frames": 0}
        total = len(numbers)

        def progress(line: str) -> None:
            finished = FRAME_DONE.match(line)
            if finished:
                done["frames"] += 1
                ctx.progress(done["frames"] / total, f"frame {finished.group(1)} done ({done['frames']} of {total})")
                return
            sample = SAMPLE.search(line)
            if sample:
                of = max(1, int(sample.group(2)))
                ctx.progress(min(0.999, (done["frames"] + int(sample.group(1)) / of) / total),
                             f"frame {done['frames'] + 1} of {total}: sample {sample.group(1)}/{of}")

        ctx.stage("rendering", 0.0)
        started = time.monotonic()
        lines = self._blender(job, ctx, spec, args, [scene.parent, HERE / "blender"], [out], progress=progress)
        made = sorted(p for p in out.iterdir() if p.is_file() and p.name.startswith("frame-") and p.suffix.lstrip(".") in IMAGE_EXT)
        if len(made) != total:
            raise JobError(_failure(f"Blender made {len(made)} of {total} frames", lines), code="failed")
        for path in made:
            ctx.add_output(path.name, "frame")
        (out / ".piece.json").unlink(missing_ok=True)
        devices = next((json.loads(line.split(" ", 1)[1]) for line in lines if line.startswith("MOONPIE_DEVICES ")), [])
        return {"frames": total, "first": numbers[0], "last": numbers[-1], "devices": devices,
                "seconds": round(time.monotonic() - started, 2), "blender": self.version}

    def _blender(self, job, ctx, spec, args: list[str], read_only: list[Path], writable: list[Path], progress) -> list[str]:
        """Run Blender (sandboxed unless the spec says not), feeding each output line to `progress`. Returns the last
        lines; raises JobError when Blender fails, times out or the job is cancelled."""
        env = blender_env()
        if spec.get("sandbox", True):
            cmd = sandbox_command(self.blender, args, read_only, writable, env)
        else:
            cmd = [str(self.blender), *args]
        timeout = float(spec.get("timeout_s") or 14400)
        log.info("blender %s (%s)", job.op, "sandboxed" if spec.get("sandbox", True) else "no sandbox")
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1,
                                env=env if not spec.get("sandbox", True) else {"PATH": os.environ.get("PATH", "/usr/bin:/bin")},
                                start_new_session=True)
        with self._lock:
            self._procs[job.id] = proc
        ctx.on_cancel(lambda: _kill(proc))
        tail: list[str] = []
        deadline = time.monotonic() + timeout
        timed_out = threading.Event()

        def watchdog() -> None:
            while proc.poll() is None:
                if time.monotonic() > deadline:
                    timed_out.set()
                    _kill(proc)
                    return
                time.sleep(1.0)

        threading.Thread(target=watchdog, daemon=True).start()
        try:
            assert proc.stdout is not None
            for raw in proc.stdout:
                line = raw.rstrip("\n")
                if not line:
                    continue
                tail.append(line[:2000])
                del tail[:-80]
                try:
                    progress(line)
                except Exception:  # noqa: BLE001 - progress is best effort
                    pass
            code = proc.wait()
        finally:
            with self._lock:
                self._procs.pop(job.id, None)
        ctx.check_cancelled()
        if timed_out.is_set():
            raise JobError(f"Blender took longer than {int(timeout)} s and was stopped (generators.render.piece_timeout_s)", code="timeout")
        if code == 4:
            raise JobError(_failure("Blender sees no GPU of the asked type", tail), code="failed", retryable=True)
        if code != 0:
            what = "The scene script failed" if code == 3 else f"Blender stopped with exit code {code}"
            raise JobError(_failure(what, tail), code="invalid_request" if code == 3 else "failed", http_status=422 if code == 3 else None)
        return tail


def _kill(proc: subprocess.Popen) -> None:
    """End Blender and everything it started (its own session)."""
    if proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        return
    try:
        proc.wait(10)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass


def _failure(what: str, lines: list[str]) -> str:
    """A message for the client: what failed, and the lines of Blender's output that say why (a Python traceback's
    last lines, or Blender's own error)."""
    useful = [line for line in lines if not line.startswith(("Fra:", "MOONPIE_DEVICES", "MOONPIE_FRAME_DONE"))]
    errors = [line for line in useful if "Error" in line or "error" in line or line.startswith(("Traceback", "  File", "MOONPIE_"))]
    picked = (errors or useful)[-8:]
    return f"{what}: " + " | ".join(picked)[-1500:] if picked else what


if __name__ == "__main__":
    main(RenderWorker)
