"""Run the voice worker's real check_sample op on a folder of recordings (one worker process, loaded once) and write
each result (transcript, quality, pitch histogram) to <out>/checks.json. Used for the singing range of the test
voice in docs/benchmarks/voice-cloning.md, and as an end-to-end test of the op on a GPU.

  python3 check_samples.py --gpu 2 --kind singing --out <dir> <files...>
(standard library only; the worker runs in its own env from workers/voice/manifest.json)
"""
from __future__ import annotations

import argparse
import json
import os
import secrets
import subprocess
import sys
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "workers" / "dev"))
sys.path.insert(0, str(REPO / "workers" / "common"))
import run_job  # noqa: E402


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("files", nargs="+")
    ap.add_argument("--gpu", default="2")
    ap.add_argument("--port", type=int, default=9461)
    ap.add_argument("--kind", default="singing")
    ap.add_argument("--out", required=True)
    ap.add_argument("--load", action="store_true", help="load the models (for transcripts); pitch and checks need none")
    args = ap.parse_args()
    manifest, _ = run_job.load_manifest(str(REPO / "workers" / "voice"))
    out = Path(args.out).resolve()
    out.mkdir(parents=True, exist_ok=True)
    token = secrets.token_urlsafe(24)
    env = {k: v for k, v in os.environ.items() if k in ("PATH", "HOME", "LANG", "USER", "TMPDIR")}
    env.update({k: run_job.expand(str(v), manifest) for k, v in (manifest.get("spawn", {}).get("env") or {}).items()})
    roots = sorted({str(Path(f).resolve().parent) for f in args.files})
    env.update(MOONPIE_WORKER_TOKEN=token, CUDA_VISIBLE_DEVICES=args.gpu, CUDA_DEVICE_ORDER="PCI_BUS_ID",
               MOONPIE_WORKER_READ_ROOTS=os.pathsep.join(roots), NUMBA_CACHE_DIR=str(out / ".numba"))
    python = str(Path(manifest["python_env"]) / "bin" / "python")
    proc = subprocess.Popen([python, str(REPO / manifest["entry"]), "--port", str(args.port)], env=env,
                            stdout=open(out / "worker.log", "ab"), stderr=subprocess.STDOUT, start_new_session=True)
    base = f"http://127.0.0.1:{args.port}"
    results = {}
    try:
        run_job.wait_health(base, proc, 300)
        if args.load:
            status, body = run_job.call(base, "POST", "/load", token, {"options": {"chatterbox": False}}, timeout=1800)
            print("load", status, flush=True)
        for i, f in enumerate(args.files):
            job_out = out / f"job{i:02d}"
            job_out.mkdir(exist_ok=True)
            request = {"job_id": f"chk_{i}", "op": "check_sample", "output_dir": str(job_out),
                       "spec": {"audio": {"path": str(Path(f).resolve())}, "kind": args.kind}}
            t0 = time.time()
            status, final = run_job.stream_run(base, token, request, 600, lambda e: None)
            if status != 200 or not final or final["type"] != "result":
                print("FAILED", f, status, json.dumps(final)[:400], flush=True)
                continue
            meta = final["metadata"]
            results[Path(f).name] = meta
            q = meta["quality"]
            print(f"{Path(f).name:<40} {meta['seconds']:6.1f}s score {q['score']:.2f} snr {q['snr_db']} "
                  f"pitch {meta['pitch'] and meta['pitch']['median_hz']} issues {[x['code'] for x in q['issues']]} "
                  f"({time.time() - t0:.1f}s)", flush=True)
    finally:
        run_job.call(base, "POST", "/unload", token, {"mode": "exit", "force": True, "grace_s": 10}, timeout=60)
        try:
            proc.wait(30)
        except subprocess.TimeoutExpired:
            proc.kill()
    (out / "checks.json").write_text(json.dumps(results, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
