"""Moon-Pie worker `openjev`: runs an OpenJev decision server as a pool-managed, movable service.

OpenJev (`python -m openjev`) is a separate program with its own HTTP API on a fixed loopback port (8082 by default),
used directly by its clients (for example a Jev router). This worker does not reimplement it: it is a thin adapter
that lets the GPU pool own the process like any other model.

- `load()` waits until the service port is free, starts `python -m openjev` as a child process on the GPU the pool
  chose (`CUDA_VISIBLE_DEVICES` is inherited; inside the process the model is on `cuda:0`), and waits for its
  `GET /health`.
- A watchdog thread polls the child. If it exits or stops answering, this worker exits with code 1, so the pool
  records the replica as crashed and places it again (possibly on another GPU).
- `unload()` stops the child (SIGINT, then SIGKILL) and waits until the port is free again, so the next replica can
  bind the same port on another GPU.

Clients keep using the fixed port: moving the service between GPUs is invisible to them except for a short gap.
See README.md.
"""
from __future__ import annotations

import json
import logging
import os
import shlex
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))

from moonpie_worker import Check, JobError, Worker, main  # noqa: E402

log = logging.getLogger("moonpie.openjev")

# Variables of the worker runtime that the service must not see (the token above all).
_PRIVATE_ENV = ("MOONPIE_WORKER_TOKEN", "MOONPIE_PARENT_PID")


def _env_float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, "") or default)
    except ValueError:
        return default


class OpenJevWorker(Worker):
    unload_exits = False

    def __init__(self, manifest_path: Path | None = None):
        super().__init__(manifest_path)
        self.child: subprocess.Popen | None = None
        self.port = int(os.environ.get("OPENJEV_PORT", "8082"))
        self.host = os.environ.get("OPENJEV_HOST", "127.0.0.1")
        self.base = f"http://{self.host}:{self.port}"
        self.health_interval = _env_float("MOONPIE_OPENJEV_HEALTH_INTERVAL_S", 5.0)
        self.health_failures = int(_env_float("MOONPIE_OPENJEV_HEALTH_FAILURES", 3))
        self.port_wait = _env_float("MOONPIE_OPENJEV_PORT_WAIT_S", 60.0)
        self.stop_grace = _env_float("MOONPIE_OPENJEV_STOP_GRACE_S", 20.0)
        self.started_at: float | None = None
        self.last_ok: float | None = None
        self.stopping = threading.Event()
        self.watchdog: threading.Thread | None = None

    # ------------------------------------------------------------------ helpers
    def command(self) -> list[str]:
        """The service command: MOONPIE_OPENJEV_CMD (shell words) or `<this python> -m openjev`."""
        raw = os.environ.get("MOONPIE_OPENJEV_CMD", "").strip()
        return shlex.split(raw) if raw else [sys.executable, "-m", "openjev"]

    def child_env(self) -> dict[str, str]:
        env = {k: v for k, v in os.environ.items() if k not in _PRIVATE_ENV}
        env["OPENJEV_PORT"] = str(self.port)
        env.setdefault("OPENJEV_HOST", self.host)
        return env

    def port_in_use(self) -> bool:
        """Can the service not bind its port right now? Checked by binding, as uvicorn will (with SO_REUSEADDR)."""
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                s.bind((self.host, self.port))
            except OSError:
                return True
            return False

    def wait_port_free(self, timeout: float) -> None:
        deadline = time.monotonic() + timeout
        while self.port_in_use():
            if time.monotonic() >= deadline:
                raise RuntimeError(
                    f"port {self.port} is still in use after {timeout:.0f} s: another OpenJev (a systemd unit such as "
                    f"openjev-laya.service, or a replica that is still stopping) holds it")
            time.sleep(0.5)

    def probe(self, timeout: float = 5.0) -> bool:
        try:
            with urllib.request.urlopen(self.base + "/health", timeout=timeout) as r:
                return r.status == 200
        except (urllib.error.URLError, OSError, ValueError):
            return False

    def child_alive(self) -> bool:
        return self.child is not None and self.child.poll() is None

    # ------------------------------------------------------------------ lifecycle
    def load(self, options: dict[str, Any], report) -> dict[str, Any]:
        if self.child_alive() and self.probe():
            return {"pid": self.child.pid}
        report("waiting for port", 0.05)
        self.wait_port_free(self.port_wait)
        cmd = self.command()
        report("starting", 0.1)
        log.info("starting OpenJev on %s (CUDA_VISIBLE_DEVICES=%s): %s", self.base,
                 os.environ.get("CUDA_VISIBLE_DEVICES", ""), " ".join(cmd))
        # Same process group as this worker (no setsid): the pool's group kill, its orphan cleanup after a server crash
        # and its VRAM accounting (by process group) all cover the child. stdout/stderr go to this worker's log.
        self.child = subprocess.Popen(cmd, env=self.child_env(), cwd=os.environ.get("MOONPIE_OPENJEV_CWD") or None,
                                      stdin=subprocess.DEVNULL)
        self.started_at = time.time()
        timeout = float(options.get("timeout_s") or self.manifest.get("startup_timeout_s", 300))
        deadline = time.monotonic() + timeout
        while True:
            code = self.child.poll()
            if code is not None:
                self.child = None
                raise RuntimeError(f"OpenJev exited with code {code} while starting; see the worker log")
            if self.probe(timeout=2.0):
                break
            if time.monotonic() >= deadline:
                self.stop_child()
                raise RuntimeError(f"OpenJev did not answer {self.base}/health within {timeout:.0f} s")
            report("loading", 0.5)
            time.sleep(0.5)
        self.last_ok = time.time()
        self.stopping.clear()
        self.watchdog = threading.Thread(target=self.watch, name="openjev-watchdog", daemon=True)
        self.watchdog.start()
        return {"pid": self.child.pid, "url": self.base}

    def watch(self) -> None:
        """Exit this worker (code 1) when the service dies or stops answering: the pool then places it again."""
        failures = 0
        while not self.stopping.wait(self.health_interval):
            child = self.child
            if child is None:
                return
            code = child.poll()
            if code is not None:
                if self.stopping.is_set():
                    return
                log.error("OpenJev exited with code %s; ending this worker so the pool restarts it", code)
                os._exit(1)
            if self.probe(timeout=max(1.0, self.health_interval)):
                failures = 0
                self.last_ok = time.time()
                continue
            failures += 1
            log.warning("OpenJev /health failed (%d/%d)", failures, self.health_failures)
            if failures >= self.health_failures and not self.stopping.is_set():
                log.error("OpenJev stopped answering; killing it and ending this worker so the pool restarts it")
                self.kill_child()
                os._exit(1)

    def kill_child(self) -> None:
        child = self.child
        if child is not None and child.poll() is None:
            child.kill()
            try:
                child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                pass

    def stop_child(self) -> None:
        self.stopping.set()
        child = self.child
        if child is not None and child.poll() is None:
            child.send_signal(signal.SIGINT)  # what uvicorn (and the old systemd unit) uses for a clean stop
            try:
                child.wait(timeout=self.stop_grace)
            except subprocess.TimeoutExpired:
                log.warning("OpenJev did not stop in %.0f s; killing it", self.stop_grace)
                self.kill_child()
        self.child = None
        self.started_at = None
        try:
            self.wait_port_free(10)
        except RuntimeError as exc:
            log.warning("%s", exc)

    def unload(self) -> None:
        self.stop_child()

    def shutdown(self) -> None:
        self.stop_child()

    # ------------------------------------------------------------------ jobs (diagnostics only)
    def run(self, job, ctx) -> dict[str, Any]:
        """`probe`: ask the running service for its model list. Real traffic goes to the service's own port."""
        try:
            with urllib.request.urlopen(self.base + "/v1/models", timeout=10) as r:
                models = json.loads(r.read().decode("utf-8"))
        except (urllib.error.URLError, OSError, ValueError) as exc:
            raise JobError(f"OpenJev at {self.base} did not answer: {exc}") from exc
        return {"url": self.base, "models": models.get("models", models)}

    def health(self) -> dict[str, Any]:
        child = self.child
        return {
            "url": self.base,
            "service_pid": child.pid if child is not None else None,
            "service_running": child is not None and child.poll() is None,
            "service_uptime_s": round(time.time() - self.started_at, 1) if self.started_at else None,
            "service_last_ok_s": round(time.time() - self.last_ok, 1) if self.last_ok and child is not None else None,
            "backend": os.environ.get("OPENJEV_BACKEND"),
        }

    def self_check(self) -> list[Check]:
        checks = [Check("command", True, " ".join(self.command()))]
        try:
            import importlib.util
            found = importlib.util.find_spec("openjev") is not None
            checks.append(Check("import:openjev", found, "found" if found else "openjev is not importable by this python",
                                required=not os.environ.get("MOONPIE_OPENJEV_CMD")))
        except Exception as exc:  # noqa: BLE001
            checks.append(Check("import:openjev", False, f"{type(exc).__name__}: {exc}"[:300]))
        busy = self.port_in_use()
        checks.append(Check(f"port:{self.port}", not busy, "in use by another process" if busy else "free", required=False))
        return checks


if __name__ == "__main__":
    main(OpenJevWorker)
