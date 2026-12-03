"""workers/openjev: the adapter that runs an OpenJev service as a pool-managed worker. A stand-in service (a tiny HTTP
server with GET /health) replaces `python -m openjev`, so no GPU, model or OpenJev checkout is needed."""
from __future__ import annotations

import os
import shlex
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path

import httpx
import pytest

from conftest import HEADERS, TOKEN, free_port

WORKER = Path(__file__).resolve().parents[2] / "openjev" / "worker.py"

FAKE_SERVICE = r'''
import http.server, json, os, sys
mode = os.environ.get("FAKE_MODE", "ok")
if mode == "crash":
    sys.exit(7)
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/health":
            body = json.dumps({"status": "ok", "cuda": os.environ.get("CUDA_VISIBLE_DEVICES"),
                               "token_leaked": "MOONPIE_WORKER_TOKEN" in os.environ}).encode()
        elif self.path == "/v1/models":
            body = json.dumps({"models": [{"name": "laya-1.0"}]}).encode()
        else:
            self.send_response(404); self.end_headers(); return
        self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass
http.server.HTTPServer(("127.0.0.1", int(os.environ["OPENJEV_PORT"])), H).serve_forever()
'''


def service_port() -> int:
    for port in range(9480, 9500):
        with socket.socket() as s:
            try:
                s.bind(("127.0.0.1", port))
                return port
            except OSError:
                continue
    raise RuntimeError("no free port")


@pytest.fixture
def adapter(tmp_path):
    procs: list[subprocess.Popen] = []

    def start(**env: str):
        fake = tmp_path / "fake_openjev.py"
        fake.write_text(FAKE_SERVICE)
        port, sport = free_port(), service_port()
        environ = {k: v for k, v in os.environ.items() if not k.startswith(("MOONPIE_", "OPENJEV_"))}
        environ.update({"MOONPIE_WORKER_TOKEN": TOKEN, "OPENJEV_PORT": str(sport), "CUDA_VISIBLE_DEVICES": "2",
                        "MOONPIE_OPENJEV_CMD": f"{shlex.quote(sys.executable)} {shlex.quote(str(fake))}",
                        "MOONPIE_OPENJEV_HEALTH_INTERVAL_S": "0.2", "MOONPIE_OPENJEV_PORT_WAIT_S": "1"})
        environ.update(env)
        log = open(tmp_path / f"adapter-{port}.log", "wb")
        proc = subprocess.Popen([sys.executable, str(WORKER), "--port", str(port)], env=environ, stdout=log, stderr=subprocess.STDOUT)
        procs.append(proc)
        base = f"http://127.0.0.1:{port}"
        deadline = time.time() + 15
        while True:
            try:
                httpx.get(base + "/health", timeout=2)
                break
            except httpx.HTTPError:
                assert proc.poll() is None and time.time() < deadline, (tmp_path / f"adapter-{port}.log").read_text()
                time.sleep(0.05)
        return proc, base, f"http://127.0.0.1:{sport}", sport

    yield start
    for proc in procs:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=10)
    # The stand-in services are in the adapters' process groups only when started by the pool; here, clean up by port.
    subprocess.run(["pkill", "-f", str(tmp_path / "fake_openjev.py")], check=False)


def load(base: str) -> httpx.Response:
    return httpx.post(base + "/load", json={"wait": True}, headers=HEADERS, timeout=30)


def test_load_starts_the_service_on_its_fixed_port_and_unload_frees_it(adapter):
    proc, base, service, _ = adapter()
    r = load(base)
    assert r.status_code == 200, r.text
    h = httpx.get(base + "/health").json()
    assert h["state"] == "ready" and h["worker"] == "openjev" and h["kind"] == "decisions"
    assert h["details"]["service_running"] is True and h["details"]["url"] == service
    answer = httpx.get(service + "/health").json()
    assert answer["cuda"] == "2"  # the GPU the pool chose reaches the service
    assert answer["token_leaked"] is False  # the worker token is not passed on
    # The diagnostic op reads the service's model list.
    with httpx.Client(headers=HEADERS, timeout=30) as c:
        with c.stream("POST", base + "/run", json={"job_id": "p1", "op": "probe", "spec": {}, "output_dir": "/tmp/moonpie-openjev-test/p1"}) as s:
            events = [line for line in s.iter_lines() if line.strip()]
    assert '"laya-1.0"' in events[-1]
    r = httpx.post(base + "/unload", json={"mode": "unload"}, headers=HEADERS, timeout=60)
    assert r.status_code == 200, r.text
    with pytest.raises(httpx.HTTPError):
        httpx.get(service + "/health", timeout=1)
    assert httpx.get(base + "/health").json()["details"]["service_running"] is False
    # And it can be started again (a move is unload here, load on another GPU).
    assert load(base).status_code == 200
    assert httpx.get(service + "/health").status_code == 200


def test_load_fails_while_another_process_holds_the_port(adapter):
    proc, base, service, sport = adapter()
    with socket.socket() as blocker:
        blocker.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        blocker.bind(("127.0.0.1", sport))
        blocker.listen(1)
        r = load(base)
    assert r.status_code == 500
    assert "still in use" in r.json()["error"]["message"]


def test_a_service_that_exits_while_starting_fails_the_load(adapter):
    proc, base, _, _ = adapter(FAKE_MODE="crash")
    r = load(base)
    assert r.status_code == 500
    assert "exited with code 7" in r.json()["error"]["message"]
    assert proc.poll() is None  # the worker stays up; the pool retries or kills it


def test_the_worker_exits_when_the_service_dies(adapter):
    proc, base, service, _ = adapter()
    assert load(base).status_code == 200
    pid = httpx.get(base + "/health").json()["details"]["service_pid"]
    os.kill(pid, signal.SIGKILL)
    assert proc.wait(timeout=10) == 1  # the pool sees a crashed replica and places it again


def test_the_worker_stops_the_service_when_it_shuts_down(adapter):
    proc, base, service, _ = adapter()
    assert load(base).status_code == 200
    proc.send_signal(signal.SIGTERM)
    assert proc.wait(timeout=30) == 0
    with pytest.raises(httpx.HTTPError):
        httpx.get(service + "/health", timeout=1)
