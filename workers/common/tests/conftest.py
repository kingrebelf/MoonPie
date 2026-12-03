"""Fixtures: every test talks to a real fake_worker.py process over loopback HTTP, exactly like the scheduler will."""
from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import time
from pathlib import Path

import httpx
import pytest

WORKERS = Path(__file__).resolve().parents[2]
FAKE = WORKERS / "dev" / "fake_worker.py"
TOKEN = "test-token-0123456789abcdef"
HEADERS = {"X-MoonPie-Worker-Token": TOKEN}


def free_port() -> int:
    for port in range(9460, 9500):  # the range this project may bind on the shared server
        with socket.socket() as s:
            try:
                s.bind(("127.0.0.1", port))
                return port
            except OSError:
                continue
    raise RuntimeError("no free port in 9460-9499")


class Handle:
    def __init__(self, proc: subprocess.Popen, port: int, log: Path):
        self.proc, self.port, self.log = proc, port, log
        self.base = f"http://127.0.0.1:{port}"
        self.client = httpx.Client(base_url=self.base, headers=HEADERS, timeout=30)

    def health(self) -> dict:
        return httpx.get(self.base + "/health", timeout=5).json()

    def wait_state(self, state: str, timeout: float = 15) -> dict:
        deadline = time.time() + timeout
        while time.time() < deadline:
            h = self.health()
            if h["state"] == state:
                return h
            time.sleep(0.05)
        raise AssertionError(f"worker never reached {state}: {self.health()}")

    def run(self, job_id: str, out: Path, spec: dict | None = None, **extra) -> list[dict]:
        """POST /run and collect the whole event stream."""
        events = []
        with self.client.stream("POST", "/run", json={"job_id": job_id, "output_dir": str(out / job_id),
                                                      "spec": spec or {}, **extra}) as r:
            assert r.status_code == 200, r.read()
            assert r.headers["content-type"].startswith("application/x-ndjson")
            for line in r.iter_lines():
                if line.strip():
                    events.append(json.loads(line))
        return events


@pytest.fixture
def start_worker(tmp_path):
    handles: list[Handle] = []

    def start(*args: str, load: bool = True, token: str | None = TOKEN, env: dict | None = None, wait: bool = True) -> Handle:
        port = free_port()
        environ = {k: v for k, v in os.environ.items() if not k.startswith("MOONPIE_")}
        if token is not None:
            environ["MOONPIE_WORKER_TOKEN"] = token
        environ.update(env or {})
        log = tmp_path / f"worker-{port}.log"
        cmd = [sys.executable, str(FAKE), "--port", str(port), "--load-seconds", "0.2", *(["--load"] if load else []), *args]
        proc = subprocess.Popen(cmd, env=environ, stdout=open(log, "wb"), stderr=subprocess.STDOUT)
        h = Handle(proc, port, log)
        handles.append(h)
        if wait:
            deadline = time.time() + 15
            while True:
                try:
                    h.health()
                    break
                except httpx.HTTPError:
                    if proc.poll() is not None or time.time() > deadline:
                        raise AssertionError(f"worker did not start: {log.read_text()}")
                    time.sleep(0.05)
            if load:
                h.wait_state("ready")
        return h

    yield start
    for h in handles:
        h.client.close()
        if h.proc.poll() is None:
            h.proc.kill()
            h.proc.wait(timeout=10)


@pytest.fixture
def worker(start_worker):
    return start_worker()
