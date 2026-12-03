"""Protocol conformance (workers/PROTOCOL.md) against the fake worker."""
from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import threading
import time

import httpx
import pytest

from conftest import FAKE, HEADERS, TOKEN


# ---------------------------------------------------------------- health and auth
def test_health_shape_needs_no_token(worker):
    h = httpx.get(worker.base + "/health").json()
    for key in ("ok", "protocol", "state", "worker", "kind", "model", "version", "pid", "uptime_s", "gpu", "vram", "host",
                "load", "capacity", "free_slots", "running", "capabilities", "stats", "details"):
        assert key in h, key
    assert h["protocol"] == "1" and h["state"] == "ready" and h["ok"] is True
    assert h["pid"] == worker.proc.pid
    assert h["model"]["id"] == "fake-1"
    assert h["load"]["status"] == "loaded"
    ops = h["capabilities"]["ops"]
    assert ops["generate"] == {"requires_model": True} and ops["cpu"] == {"requires_model": False}
    # (The fake worker also stands in for the avatar's voice and face ops: stt, tts, speak, prepare, voices.)
    assert ops["voices"] == {"requires_model": False} and ops["speak"] == {"requires_model": True}
    assert h["free_slots"] == h["capacity"] == 1


def test_health_proves_the_token_for_a_nonce_without_sending_it(worker):
    # SEC-14: the server checks this before it sends the token to whatever answers on the worker's port.
    import hashlib
    import hmac
    h = httpx.get(worker.base + "/health", params={"nonce": "n0nce-123"}).json()
    assert h["proof"] == hmac.new(TOKEN.encode(), b"n0nce-123", hashlib.sha256).hexdigest()
    assert TOKEN not in json.dumps(h)
    assert "proof" not in httpx.get(worker.base + "/health").json()
    assert "proof" not in httpx.get(worker.base + "/health", params={"nonce": "x" * 129}).json()


@pytest.mark.parametrize("method,path", [("POST", "/load"), ("POST", "/run"), ("POST", "/cancel/x"),
                                         ("GET", "/progress/x"), ("POST", "/unload")])
@pytest.mark.parametrize("headers", [{}, {"X-MoonPie-Worker-Token": "wrong"}, {"X-MoonPie-Worker-Token": TOKEN + "x"},
                                     {"Authorization": "Bearer " + TOKEN}])
def test_every_route_but_health_needs_the_token(worker, method, path, headers):
    r = httpx.request(method, worker.base + path, headers=headers, json={})
    assert r.status_code == 401
    assert r.json()["error"]["code"] == "unauthorized"
    assert worker.health()["state"] == "ready"  # nothing happened (in particular: not unloaded)


def test_refuses_to_start_without_token_or_on_public_address(tmp_path):
    env = {"PATH": "/usr/bin:/bin"}
    p = subprocess.run([sys.executable, str(FAKE), "--port", "9499"], env=env, capture_output=True, text=True, timeout=30)
    assert p.returncode != 0 and "MOONPIE_WORKER_TOKEN" in p.stderr
    env["MOONPIE_WORKER_TOKEN"] = TOKEN
    p = subprocess.run([sys.executable, str(FAKE), "--port", "9499", "--host", "0.0.0.0"], env=env, capture_output=True,
                       text=True, timeout=30)
    assert p.returncode != 0 and "loopback" in p.stderr


def test_self_check_prints_json_and_exits_zero():
    p = subprocess.run([sys.executable, str(FAKE), "--self-check"], capture_output=True, text=True, timeout=60)
    report = json.loads(p.stdout)
    assert p.returncode == 0 and report["ok"] is True and report["worker"] == "fake"


def test_self_check_the_way_the_server_runs_it_without_a_gpu():
    # Models -> Health / `doctor --workers`: no GPU visible, --allow-no-cuda, no worker token. A missing GPU is
    # reported but not fatal, and stdout holds the JSON report only.
    env = {k: v for k, v in os.environ.items() if k != "MOONPIE_WORKER_TOKEN"}
    env["CUDA_VISIBLE_DEVICES"] = ""
    p = subprocess.run([sys.executable, str(FAKE), "--self-check", "--allow-no-cuda"], capture_output=True, text=True,
                       timeout=120, env=env)
    report = json.loads(p.stdout)
    assert p.returncode == 0 and report["ok"] is True
    assert all(c["ok"] or not c["required"] for c in report["checks"])
    assert {"name", "ok", "detail", "required"} <= set(report["checks"][0])


# ---------------------------------------------------------------- load
def test_load_lifecycle(start_worker):
    w = start_worker(load=False)
    h = w.health()
    assert h["state"] == "starting" and h["load"]["status"] == "unloaded" and h["ok"] is False and h["free_slots"] == 0
    r = w.client.post("/run", json={"job_id": "a", "output_dir": "/tmp/x-moonpie-test", "spec": {}})
    assert r.status_code == 409 and r.json()["error"]["code"] == "not_loaded"
    r = w.client.post("/load", json={"wait": False})
    assert r.status_code == 202 and r.json()["load"]["status"] == "loading"
    r = w.client.post("/load", json={})  # joins the running load
    assert r.status_code == 200 and r.json()["load"]["status"] == "loaded" and r.json()["already_loaded"] is False
    r = w.client.post("/load", json={})
    assert r.json()["already_loaded"] is True
    assert w.health()["state"] == "ready"


def test_load_failure_is_reported_and_retryable(start_worker):
    w = start_worker("--fail-load", "weights are corrupt", "--fail-load-times", "1", load=False)
    r = w.client.post("/load", json={})
    assert r.status_code == 500
    err = r.json()["error"]
    assert err["code"] == "load_failed" and "weights are corrupt" in err["message"]
    h = w.health()
    assert h["state"] == "starting" and h["load"]["status"] == "failed" and "corrupt" in h["load"]["error"]
    assert w.client.post("/load", json={}).status_code == 200  # second attempt works
    assert w.health()["state"] == "ready"


# ---------------------------------------------------------------- run
def test_run_stream_and_result(worker, tmp_path):
    events = worker.run("job-1", tmp_path, {"duration_s": 0.3, "steps": 3, "preview": True,
                                           "files": [{"name": "a.bin", "bytes": 10}, {"name": "sub/b.png", "bytes": 2000}]},
                        meta={"owner": "key_1"})
    assert [e["seq"] for e in events] == list(range(len(events)))
    assert all(e["job"] == "job-1" for e in events)
    assert all(events[i]["t"] <= events[i + 1]["t"] for i in range(len(events) - 1))
    kinds = {e["type"] for e in events}
    assert {"stage", "progress", "preview", "result"} <= kinds
    assert [e["progress"] for e in events if e["type"] == "progress"] == pytest.approx([1 / 3, 2 / 3, 1.0], abs=1e-3)
    assert all("data" in e and e["bytes"] == 64 for e in events if e["type"] == "preview")
    final = events[-1]
    assert final["type"] == "result" and final["ok"] is True and final["meta"] == {"owner": "key_1"}
    assert sum(e["type"] in ("result", "error") for e in events) == 1
    assert [(f["name"], f["bytes"]) for f in final["files"]] == [("a.bin", 10), ("sub/b.png", 2000)]
    assert final["files"][1]["mime"] == "image/png"
    for f in final["files"]:
        assert (tmp_path / "job-1" / f["name"]).stat().st_size == f["bytes"]
    assert final["metadata"]["seed"] == 42  # schema default applied
    t = final["timings"]
    assert t["total_s"] >= t["run_s"] >= 0.3 and [s["name"] for s in t["stages"]] == ["preparing", "generating", "saving"]
    h = worker.health()
    assert h["state"] == "ready" and h["stats"]["jobs_succeeded"] == 1 and h["running"] == []


def test_run_without_stream_returns_final_event(worker, tmp_path):
    r = worker.client.post("/run", json={"job_id": "ns", "output_dir": str(tmp_path / "ns"), "stream": False,
                                         "spec": {"duration_s": 0.1}})
    assert r.status_code == 200 and r.json()["type"] == "result" and r.json()["files"][0]["name"] == "output.bin"


@pytest.mark.parametrize("body,field", [
    ({"job_id": "bad id!", "output_dir": "/tmp/o", "spec": {}}, "job_id"),
    ({"job_id": "j", "output_dir": "relative/dir", "spec": {}}, "output_dir"),
    ({"job_id": "j", "output_dir": "/tmp/o", "op": "nope", "spec": {}}, "op"),
    ({"job_id": "j", "output_dir": "/tmp/o", "spec": {"steps": 0}}, "steps"),
    ({"job_id": "j", "output_dir": "/tmp/o", "spec": {"duration_s": "long"}}, "duration_s"),
    ({"job_id": "j", "output_dir": "/tmp/o", "spec": {"unknown_field": 1}}, "unknown_field"),
    ({"job_id": "j", "output_dir": "/tmp/o", "spec": {"files": [{"name": "../escape"}]}}, "files"),
])
def test_invalid_requests_are_422_and_start_nothing(worker, body, field):
    r = worker.client.post("/run", json=body)
    assert r.status_code == 422, r.text
    assert r.json()["error"]["code"] == "invalid_spec" and r.json()["error"]["field"] == field
    assert worker.health()["running"] == []


def test_bad_json_is_400(worker):
    r = worker.client.post("/run", content=b"{not json", headers={"Content-Type": "application/json"})
    assert r.status_code == 400 and r.json()["error"]["code"] == "bad_request"


def test_duplicate_job_id_is_409(worker, tmp_path):
    worker.run("dup", tmp_path, {"duration_s": 0.05})
    r = worker.client.post("/run", json={"job_id": "dup", "output_dir": str(tmp_path / "dup"), "spec": {}})
    assert r.status_code == 409
    assert r.json()["error"]["code"] == "duplicate_job" and r.json()["error"]["job_status"] == "succeeded"


@pytest.mark.parametrize("fail,code,retryable,extra", [
    ("error", "failed", False, {}),
    ("oom", "out_of_memory", True, {"http_status": 507}),
    ("exception", "internal", False, {}),
    ("invalid", "invalid_spec", False, {"http_status": 422, "field": "prompt"}),
])
def test_failures_end_with_one_error_event(worker, tmp_path, fail, code, retryable, extra):
    events = worker.run("f-" + fail, tmp_path, {"duration_s": 0.2, "fail": fail})
    final = events[-1]
    assert final["type"] == "error" and final["ok"] is False
    assert final["code"] == code and final["retryable"] is retryable and "timings" in final
    for key, value in extra.items():
        assert final[key] == value
    h = worker.health()
    assert h["state"] == "ready" and h["stats"]["jobs_failed"] == 1  # the slot is free again
    assert worker.run("after-" + fail, tmp_path, {"duration_s": 0.05})[-1]["type"] == "result"


def test_fatal_error_then_worker_exits_1(worker, tmp_path):
    final = worker.run("fatal", tmp_path, {"duration_s": 0.1, "fail": "fatal"})[-1]
    assert final["code"] == "worker_fatal" and final["retryable"] is True
    assert worker.proc.wait(timeout=15) == 1


def test_crash_ends_stream_without_final_event(worker, tmp_path):
    with pytest.raises(httpx.HTTPError):
        worker.run("crash", tmp_path, {"duration_s": 0.2, "fail": "crash"})
    assert worker.proc.wait(timeout=10) == 137


# ---------------------------------------------------------------- capacity
def test_concurrent_run_rejected_at_capacity(worker, tmp_path):
    done = {}
    t = threading.Thread(target=lambda: done.setdefault("events", worker.run("long", tmp_path, {"duration_s": 1.5})))
    t.start()
    h = worker.wait_state("busy")
    assert h["free_slots"] == 0 and h["running"] == ["long"]
    r = worker.client.post("/run", json={"job_id": "second", "output_dir": str(tmp_path / "second"), "spec": {}})
    assert r.status_code == 429
    assert r.json()["error"]["code"] == "at_capacity" and r.json()["error"]["running"] == ["long"]
    assert r.headers["retry-after"] == "1"
    assert not (tmp_path / "second").exists()
    # an op that needs no model has its own budget and runs next to the model job
    cpu = worker.run("cpu-1", tmp_path, {"text": "hi"}, op="cpu")
    assert cpu[-1]["type"] == "result" and (tmp_path / "cpu-1" / "echo.txt").read_text() == "hi"
    t.join()
    assert done["events"][-1]["type"] == "result"
    assert worker.run("third", tmp_path, {"duration_s": 0.05})[-1]["type"] == "result"  # slot free again


def test_capacity_two_runs_two_jobs_at_once(start_worker, tmp_path):
    w = start_worker("--capacity", "2")
    results = []
    threads = [threading.Thread(target=lambda i=i: results.append(w.run(f"p{i}", tmp_path, {"duration_s": 0.8})[-1]))
               for i in range(2)]
    t0 = time.time()
    [t.start() for t in threads]
    time.sleep(0.3)
    assert w.health()["free_slots"] == 0
    assert w.client.post("/run", json={"job_id": "p3", "output_dir": str(tmp_path / "p3"), "spec": {}}).status_code == 429
    [t.join() for t in threads]
    assert time.time() - t0 < 1.5 and all(r["type"] == "result" for r in results)


def test_cpu_op_works_without_loaded_model(start_worker, tmp_path):
    w = start_worker(load=False)
    assert w.run("c", tmp_path, {"text": "x"}, op="cpu")[-1]["type"] == "result"


# ---------------------------------------------------------------- cancellation
def test_cancel_running_job(worker, tmp_path):
    out = {}
    t = threading.Thread(target=lambda: out.setdefault("events", worker.run("c1", tmp_path, {"duration_s": 30, "steps": 30})))
    t.start()
    worker.wait_state("busy")
    t0 = time.time()
    r = worker.client.post("/cancel/c1")
    assert r.status_code == 200 and r.json() == {"ok": True, "job": "c1", "status": "cancelling"}
    t.join(timeout=10)
    assert time.time() - t0 < 3
    final = out["events"][-1]
    assert final["type"] == "error" and final["code"] == "cancelled" and final["retryable"] is False
    h = worker.wait_state("ready")
    assert h["stats"]["jobs_cancelled"] == 1 and h["free_slots"] == 1
    assert worker.client.post("/cancel/c1").json() == {"ok": False, "job": "c1", "status": "cancelled"}  # idempotent
    assert worker.client.post("/cancel/nope").status_code == 404


def test_closing_the_stream_cancels_unless_detached(worker, tmp_path):
    with worker.client.stream("POST", "/run", json={"job_id": "drop", "output_dir": str(tmp_path / "drop"),
                                                    "spec": {"duration_s": 30, "steps": 300}}) as r:
        next(r.iter_lines())
    worker.wait_state("ready", timeout=10)
    p = worker.client.get("/progress/drop").json()
    assert p["status"] == "cancelled" and p["result"]["code"] == "cancelled"

    with worker.client.stream("POST", "/run", json={"job_id": "keep", "output_dir": str(tmp_path / "keep"), "detach": True,
                                                    "spec": {"duration_s": 1.0, "steps": 10}}) as r:
        next(r.iter_lines())
    assert worker.health()["running"] == ["keep"]
    seen, since = [], 0
    while True:
        p = worker.client.get(f"/progress/keep?since={since}&wait=5").json()
        seen += p["events"]
        since = p["next"]
        if p["done"]:
            break
    assert p["status"] == "succeeded" and p["result"]["type"] == "result"
    assert [e["seq"] for e in seen] == list(range(len(seen))) and seen[-1]["type"] == "result"
    assert worker.client.get("/progress/unknown").status_code == 404


def test_progress_stream_replays_without_cancelling(worker, tmp_path):
    worker.run("r1", tmp_path, {"duration_s": 0.1, "preview": True})
    with worker.client.stream("GET", "/progress/r1?stream=1&since=2") as r:
        events = [json.loads(line) for line in r.iter_lines() if line.strip()]
    assert events[0]["seq"] == 2 and events[-1]["type"] == "result"
    assert all("data" not in e and e.get("data_dropped") for e in events if e["type"] == "preview")


# ---------------------------------------------------------------- unload
def test_unload_park_and_reload(worker, tmp_path):
    r = worker.client.post("/unload", json={"mode": "park"})
    assert r.status_code == 200 and r.json()["load"]["status"] == "parked" and r.json()["exiting"] is False
    assert worker.health()["state"] == "starting"
    assert worker.client.post("/run", json={"job_id": "x", "output_dir": str(tmp_path / "x"), "spec": {}}).status_code == 409
    assert worker.client.post("/load", json={}).status_code == 200
    r = worker.client.post("/unload", json={})
    assert r.json()["load"]["status"] == "unloaded" and worker.proc.poll() is None
    assert worker.client.post("/load", json={}).status_code == 200
    assert worker.run("after", tmp_path, {"duration_s": 0.05})[-1]["type"] == "result"
    assert worker.client.post("/unload", json={"mode": "melt"}).status_code == 422


def test_unload_refused_while_busy_then_forced(worker, tmp_path):
    out = {}
    t = threading.Thread(target=lambda: out.setdefault("events", worker.run("u1", tmp_path, {"duration_s": 30, "steps": 30})))
    t.start()
    worker.wait_state("busy")
    r = worker.client.post("/unload", json={})
    assert r.status_code == 409 and r.json()["error"]["code"] == "busy" and r.json()["error"]["running"] == ["u1"]
    assert worker.health()["state"] == "busy"
    r = worker.client.post("/unload", json={"force": True, "grace_s": 5})
    assert r.status_code == 200 and r.json()["load"]["status"] == "unloaded"
    t.join(timeout=10)
    assert out["events"][-1]["code"] == "cancelled"


def test_unload_exit_ends_the_process(worker):
    r = worker.client.post("/unload", json={"mode": "exit"})
    assert r.status_code == 200 and r.json()["exiting"] is True
    assert worker.proc.wait(timeout=15) == 0


def test_unload_exits_capability(start_worker):
    w = start_worker("--exit-on-unload", "--hard-exit")
    assert w.health()["capabilities"]["unload_exits"] is True
    assert w.client.post("/unload", json={}).json()["exiting"] is True
    assert w.proc.wait(timeout=15) == 0


# ---------------------------------------------------------------- shutdown
@pytest.mark.parametrize("sig", [signal.SIGTERM, signal.SIGINT])
def test_signal_cancels_jobs_and_exits_cleanly(worker, tmp_path, sig):
    out = {}

    def run():
        try:
            out["events"] = worker.run("s1", tmp_path, {"duration_s": 60, "steps": 60})
        except httpx.HTTPError as exc:  # the connection may be cut before the last line arrives
            out["error"] = exc
    t = threading.Thread(target=run)
    t.start()
    worker.wait_state("busy")
    t0 = time.time()
    worker.proc.send_signal(sig)
    assert worker.proc.wait(timeout=20) == 0
    assert time.time() - t0 < 15
    t.join(timeout=5)
    if "events" in out and out["events"][-1]["type"] in ("result", "error"):
        assert out["events"][-1]["code"] == "cancelled"


def test_hung_job_does_not_block_shutdown(start_worker, tmp_path):
    w = start_worker("--shutdown-grace", "1")
    threading.Thread(target=lambda: _swallow(lambda: w.run("hang", tmp_path, {"fail": "hang", "fail_at_step": 0})), daemon=True).start()
    w.wait_state("busy")
    w.proc.send_signal(signal.SIGTERM)
    assert w.proc.wait(timeout=20) == 0  # hard exit after the grace period


def test_exits_when_parent_pid_disappears(start_worker):
    sleeper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(600)"])
    w = start_worker("--parent-pid", str(sleeper.pid))
    sleeper.kill()
    sleeper.wait()
    assert w.proc.wait(timeout=15) == 0


def _swallow(fn):
    try:
        fn()
    except Exception:  # noqa: BLE001
        pass
