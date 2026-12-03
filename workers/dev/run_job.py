#!/usr/bin/env python3
"""Start a worker, load it, send one job, print its progress, verify the outputs, stop the worker.

Standard library only, so any Python 3.10+ can run it. It is also the reference client for workers/PROTOCOL.md.

    # GPU-free
    python workers/dev/run_job.py --worker workers/dev/fake_manifest.json --job '{"duration_s": 2, "steps": 8}'
    # a real model on GPU 1 (uses python_env, entry and spawn.env from the manifest)
    python workers/dev/run_job.py --worker workers/image --gpu 1 --port 9450 --job '{"prompt": "a red bicycle"}'
    # an op that needs no model, against a worker that is already running
    python workers/dev/run_job.py --url http://127.0.0.1:9450 --token-env MOONPIE_WORKER_TOKEN --op peaks --no-load \
        --job '{"source": {"path": "/abs/audio.wav"}}'

Exit code: 0 the job ended with `result` and every listed file exists with the listed size; 1 otherwise.
"""
from __future__ import annotations

import argparse
import http.client
import json
import os
import secrets
import signal
import subprocess
import sys
import tempfile
import time
import urllib.parse
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "workers" / "common"))
HEADER = "X-MoonPie-Worker-Token"


def call(base: str, method: str, path: str, token: str | None, body=None, timeout: float = 30.0):
    """One JSON request. Returns (status, parsed body)."""
    u = urllib.parse.urlsplit(base)
    conn = http.client.HTTPConnection(u.hostname, u.port, timeout=timeout)
    headers = {"Content-Type": "application/json"}
    if token:
        headers[HEADER] = token
    conn.request(method, path, body=json.dumps(body).encode() if body is not None else None, headers=headers)
    resp = conn.getresponse()
    raw = resp.read()
    conn.close()
    try:
        return resp.status, json.loads(raw) if raw else {}
    except ValueError:
        return resp.status, {"raw": raw[:500].decode("utf-8", "replace")}


def stream_run(base: str, token: str | None, request: dict, timeout: float, on_event):
    """POST /run and feed every NDJSON event to on_event. Returns (status, final event or error body)."""
    u = urllib.parse.urlsplit(base)
    conn = http.client.HTTPConnection(u.hostname, u.port, timeout=timeout)
    headers = {"Content-Type": "application/json"}
    if token:
        headers[HEADER] = token
    conn.request("POST", "/run", body=json.dumps(request).encode(), headers=headers)
    resp = conn.getresponse()
    if resp.status != 200:
        raw = resp.read()
        conn.close()
        try:
            return resp.status, json.loads(raw)
        except ValueError:
            return resp.status, {"raw": raw[:500].decode("utf-8", "replace")}
    final = None
    while True:
        line = resp.readline()
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        event = json.loads(line)
        on_event(event)
        if event.get("type") in ("result", "error"):
            final = event
    conn.close()
    return 200, final


def show(event: dict) -> None:
    e = dict(event)
    if "data" in e:
        e["data"] = f"<{len(e['data'])} base64 chars>"
    kind = e.pop("type", "?")
    e.pop("job", None)
    if kind == "log" and e.get("keepalive"):
        return
    t = e.pop("t", None)
    e.pop("seq", None)
    stamp = f"{t:8.2f}s" if isinstance(t, (int, float)) else " " * 9
    print(f"  {stamp}  {kind:<8} {json.dumps(e, ensure_ascii=False)[:600]}", flush=True)


def load_manifest(worker: str) -> tuple[dict, Path]:
    path = Path(worker)
    if path.is_dir():
        path = path / "manifest.json"
    from moonpie_worker.paths import expand_manifest  # noqa: E402 - ${MOONPIE_RUNTIME} and the other path roots
    return expand_manifest(json.loads(path.read_text(encoding="utf-8"))), path.resolve()


def expand(value: str, manifest: dict) -> str:
    return value.replace("${REPO}", str(REPO)).replace("${ENV}", str(manifest.get("python_env", "")))


def wait_health(base: str, proc, timeout: float) -> dict:
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        if proc is not None and proc.poll() is not None:
            raise SystemExit(f"worker exited with status {proc.returncode} before it answered /health")
        try:
            status, body = call(base, "GET", "/health", None, timeout=3)
            if status == 200:
                return body
        except OSError as exc:
            last = exc
        time.sleep(0.3)
    raise SystemExit(f"worker did not answer /health within {timeout:.0f}s: {last}")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--worker", help="worker folder or manifest file (starts a new worker process)")
    ap.add_argument("--url", help="use a worker that is already running instead of starting one")
    ap.add_argument("--token-env", default="MOONPIE_WORKER_TOKEN", help="env var holding the token of the --url worker")
    ap.add_argument("--python", help="interpreter (default: <manifest python_env>/bin/python, or this one for the fake worker)")
    ap.add_argument("--port", type=int, default=9450)
    ap.add_argument("--gpu", help="value for CUDA_VISIBLE_DEVICES (e.g. 1, or 2,1 for a video pair)")
    ap.add_argument("--env", action="append", default=[], metavar="NAME=VALUE", help="extra environment for the worker")
    ap.add_argument("--worker-arg", action="append", default=[], help="extra argument for the worker (repeatable)")
    ap.add_argument("--op", help="op name (default: the worker's default op)")
    ap.add_argument("--job", default="{}", help="job spec as JSON")
    ap.add_argument("--job-file", help="read the job spec from this JSON file")
    ap.add_argument("--job-id", default=None)
    ap.add_argument("--out", help="output dir for the job (default: a new temp dir)")
    ap.add_argument("--input-dir", help="input_dir for relative path inputs")
    ap.add_argument("--no-load", action="store_true", help="do not call /load (ops with requires_model: false)")
    ap.add_argument("--load-options", default="{}")
    ap.add_argument("--load-timeout", type=float, default=None, help="default: manifest startup_timeout_s")
    ap.add_argument("--job-timeout", type=float, default=3600.0)
    ap.add_argument("--cancel-after", type=float, default=None, help="send /cancel this many seconds after the job started")
    ap.add_argument("--keep-running", action="store_true", help="leave the started worker running afterwards")
    ap.add_argument("--log", help="write the worker's stdout/stderr to this file (default: inherit)")
    args = ap.parse_args()
    if not args.worker and not args.url:
        ap.error("give --worker or --url")

    spec = json.loads(Path(args.job_file).read_text()) if args.job_file else json.loads(args.job)
    proc = None
    manifest: dict = {}
    if args.url:
        base, token = args.url.rstrip("/"), os.environ.get(args.token_env)
    else:
        manifest, mpath = load_manifest(args.worker)
        entry = REPO / manifest["entry"]
        python = args.python or (str(Path(manifest["python_env"]) / "bin" / "python")
                                 if Path(str(manifest.get("python_env", ""))).is_dir() else sys.executable)
        token = secrets.token_urlsafe(32)
        env = {k: v for k, v in os.environ.items() if k in ("PATH", "HOME", "LANG", "LC_ALL", "USER", "TMPDIR")}
        spawn = manifest.get("spawn", {})
        env.update({k: expand(str(v), manifest) for k, v in (spawn.get("env") or {}).items()})
        env["MOONPIE_WORKER_TOKEN"] = token
        if args.gpu is not None:
            env["CUDA_VISIBLE_DEVICES"] = args.gpu
            env.setdefault("CUDA_DEVICE_ORDER", "PCI_BUS_ID")
        for item in args.env:
            name, _, value = item.partition("=")
            env[name] = value
        cmd = [python, str(entry), "--port", str(args.port), "--parent-pid", str(os.getpid()),
               *[expand(a, manifest) for a in spawn.get("args", [])], *args.worker_arg]
        cwd = expand(spawn["cwd"], manifest) if spawn.get("cwd") else None
        print(f"starting {manifest['id']}: {' '.join(cmd)}" + (f"  (cwd {cwd})" if cwd else ""), flush=True)
        log = open(args.log, "ab", buffering=0) if args.log else None
        proc = subprocess.Popen(cmd, env=env, cwd=cwd, stdout=log, stderr=log, start_new_session=True)
        base = f"http://127.0.0.1:{args.port}"

    ok = False
    try:
        health = wait_health(base, proc, 120)
        print(f"health: state={health['state']} worker={health['worker']} pid={health['pid']} "
              f"load={health['load']['status']} ops={list(health['capabilities']['ops'])}", flush=True)
        if not args.no_load:
            timeout = args.load_timeout or float(manifest.get("startup_timeout_s", 1800))
            print(f"loading (timeout {timeout:.0f}s) ...", flush=True)
            t0 = time.time()
            status, body = call(base, "POST", "/load", token, {"options": json.loads(args.load_options)}, timeout=timeout + 30)
            if status != 200:
                print(f"LOAD FAILED: HTTP {status} {json.dumps(body)[:1500]}")
                return 1
            h = call(base, "GET", "/health", None)[1]
            print(f"loaded in {time.time() - t0:.1f}s; vram={json.dumps(h['vram'])} rss_mb={h['host']['rss_mb']} "
                  f"details={json.dumps(h['details'])[:600]}", flush=True)

        out = Path(args.out).resolve() if args.out else Path(tempfile.mkdtemp(prefix="moonpie-job-"))
        job_id = args.job_id or f"dev_{secrets.token_hex(4)}"
        request = {"job_id": job_id, "spec": spec, "output_dir": str(out)}
        if args.op:
            request["op"] = args.op
        if args.input_dir:
            request["input_dir"] = str(Path(args.input_dir).resolve())
        print(f"job {job_id} -> {out}", flush=True)
        if args.cancel_after is not None:
            import threading

            def cancel_later():
                time.sleep(args.cancel_after)
                print("  sending /cancel:", call(base, "POST", f"/cancel/{job_id}", token)[1], flush=True)
            threading.Thread(target=cancel_later, daemon=True).start()
        t0 = time.time()
        status, final = stream_run(base, token, request, args.job_timeout, show)
        wall = time.time() - t0
        if status != 200:
            print(f"REFUSED: HTTP {status} {json.dumps(final)[:1500]}")
            return 1
        if final is None:
            print("STREAM ENDED WITHOUT A FINAL EVENT (worker crashed?)")
            return 1
        if final["type"] == "error":
            print(f"JOB FAILED after {wall:.1f}s: {final['code']}: {final['message']}")
            return 1
        ok = True
        print(f"result after {wall:.1f}s; timings {json.dumps(final['timings'])[:1200]}")
        print(f"metadata {json.dumps(final['metadata'], ensure_ascii=False)[:1500]}")
        for f in final["files"]:
            path = out / f["name"]
            good = path.is_file() and path.stat().st_size == f["bytes"] and f["bytes"] > 0
            ok = ok and good
            print(f"  {'ok ' if good else 'BAD'} {f['name']}  {f['bytes']} bytes  {f.get('kind')}  {f.get('mime')}")
        h = call(base, "GET", "/health", None)[1]
        print(f"after job: state={h['state']} vram={json.dumps(h['vram'])} rss_mb={h['host']['rss_mb']}")
        return 0 if ok else 1
    finally:
        if proc is not None and not args.keep_running:
            try:
                status, body = call(base, "POST", "/unload", token, {"mode": "exit", "force": True, "grace_s": 20}, timeout=60)
                print(f"unload: HTTP {status} exiting={body.get('exiting')}")
            except OSError as exc:
                print(f"unload request failed: {exc}")
            try:
                proc.wait(timeout=60)
            except subprocess.TimeoutExpired:
                print("worker still alive after 60s: SIGTERM to its process group")
                os.killpg(proc.pid, signal.SIGTERM)
                try:
                    proc.wait(timeout=30)
                except subprocess.TimeoutExpired:
                    os.killpg(proc.pid, signal.SIGKILL)
            print(f"worker exit code {proc.returncode}")


if __name__ == "__main__":
    sys.exit(main())
