"""Command line shared by every worker: `python worker.py --port N [--load]` and `python worker.py --self-check`."""
from __future__ import annotations

import argparse
import ipaddress
import json
import logging
import os
import signal
import sys
import threading
import time
from typing import Type

from . import sysutil
from .worker import Worker

log = logging.getLogger("moonpie.worker")
TOKEN_ENV = "MOONPIE_WORKER_TOKEN"


def exit_handler(server, uvicorn_handle_exit):
    """uvicorn's SIGTERM/SIGINT handler, preceded by the start of our shutdown: refuse new work and cancel the running
    jobs (uvicorn would first wait for the open /run streams). It runs as a signal handler, so it must not take any
    lock the interrupted main thread may hold: `request_shutdown` only sets flags and schedules the cancels."""
    def handle_exit(sig, frame) -> None:
        server.request_shutdown()
        uvicorn_handle_exit(sig, frame)
    return handle_exit


def _loopback(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def build_parser(worker: Worker) -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=f"Moon-Pie worker: {worker.manifest.get('title', worker.id)}")
    p.add_argument("--port", type=int, help="loopback TCP port to listen on (required to serve)")
    p.add_argument("--host", default="127.0.0.1", help="loopback address to bind (default 127.0.0.1)")
    p.add_argument("--load", action="store_true", help="start loading the model right away instead of waiting for POST /load")
    p.add_argument("--load-options", default="{}", help="JSON object passed to load() when --load is given")
    p.add_argument("--gpu", default=None, help="physical GPU id(s) of this replica, for /health only "
                                               "(the parent selects the device with CUDA_VISIBLE_DEVICES)")
    p.add_argument("--parent-pid", type=int, default=int(os.environ.get("MOONPIE_PARENT_PID", "0") or 0),
                   help="shut down when this process disappears")
    p.add_argument("--shutdown-grace", type=float, default=float(worker.manifest.get("shutdown_grace_s", 20)), help="seconds running jobs get to stop on SIGTERM/SIGINT")
    p.add_argument("--log-level", default=os.environ.get("MOONPIE_WORKER_LOG_LEVEL", "info"))
    p.add_argument("--insecure-no-token", action="store_true",
                   help=f"development only: serve without {TOKEN_ENV} (every route is then open on loopback)")
    p.add_argument("--self-check", action="store_true", help="verify imports, weight paths and CUDA, print JSON, exit 0/1")
    p.add_argument("--allow-no-cuda", action="store_true", help="with --self-check: a missing GPU is reported but not fatal")
    p.add_argument("--print-manifest", action="store_true", help="print manifest.json and exit")
    worker.add_arguments(p)
    return p


def main(worker_class: Type[Worker], argv: list[str] | None = None) -> None:
    worker = worker_class()
    args = build_parser(worker).parse_args(argv)
    logging.basicConfig(level=getattr(logging, str(args.log_level).upper(), logging.INFO), stream=sys.stderr,
                        format=f"%(asctime)s %(levelname)s [{worker.id}] %(message)s")
    worker.args = args
    if args.gpu is not None:
        os.environ["MOONPIE_GPU"] = str(args.gpu)

    if args.print_manifest:
        print(json.dumps(worker.manifest, indent=2))
        return
    if args.self_check:
        worker.configure(args)
        report = worker.run_self_check(need_cuda=not args.allow_no_cuda)
        print(json.dumps(report, indent=2))
        sys.stdout.flush()
        # os._exit: importing the model stack may leave non-daemon threads or slow atexit hooks behind.
        os._exit(0 if report["ok"] else 1)

    if args.port is None:
        raise SystemExit("--port is required")
    if not _loopback(args.host):
        raise SystemExit(f"refusing to bind {args.host}: workers listen on loopback only")
    token = os.environ.get(TOKEN_ENV, "")
    if not token and not args.insecure_no_token:
        raise SystemExit(f"{TOKEN_ENV} is not set; refusing to serve without the shared secret")
    if token and len(token) < 16:
        log.warning("%s is shorter than 16 characters", TOKEN_ENV)
    try:
        load_options = json.loads(args.load_options)
        if not isinstance(load_options, dict):
            raise ValueError
    except ValueError:
        raise SystemExit("--load-options must be a JSON object")

    worker.configure(args)

    import uvicorn
    from . import __version__
    from .server import WorkerServer

    server = WorkerServer(worker, token or None, version=f"{worker.manifest.get('version', '0')}+proto1/{__version__}",
                          shutdown_grace_s=args.shutdown_grace)
    if args.load:
        server.autoload_options = load_options
    config = uvicorn.Config(server.app, host=args.host, port=args.port, log_level=str(args.log_level).lower(),
                            access_log=False, workers=1, lifespan="on", timeout_graceful_shutdown=5)
    uv = uvicorn.Server(config)

    def request_exit(code: int) -> None:
        server.exit_code = code
        uv.should_exit = True
    server.on_exit_request = request_exit

    if args.parent_pid:
        def watch_parent() -> None:
            while True:
                time.sleep(2)
                try:
                    os.kill(args.parent_pid, 0)
                except ProcessLookupError:
                    log.error("parent %d is gone: shutting down", args.parent_pid)
                    os.kill(os.getpid(), signal.SIGTERM)
                    return
                except PermissionError:
                    pass
        threading.Thread(target=watch_parent, daemon=True, name="parent-watch").start()

    # Signals: cancel running jobs as soon as the signal arrives (exit_handler; uvicorn would first wait for the open /run
    # streams), then let uvicorn shut down. uvicorn re-raises the signal with the handlers that were installed
    # before it started, i.e. ours, once its shutdown is complete: that is where the process ends, with code 0.
    def after_shutdown(_sig, _frame) -> None:
        sysutil.hard_exit(server.exit_code or 0)
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, after_shutdown)
    uv.handle_exit = exit_handler(server, uv.handle_exit)

    log.info("worker %s (pid %d) listening on %s:%d, CUDA_VISIBLE_DEVICES=%s", worker.id, os.getpid(), args.host,
             args.port, os.environ.get("CUDA_VISIBLE_DEVICES", "<unset>"))
    uv.run()
    code = server.exit_code or 0
    if worker.hard_exit:
        os._exit(code)
    sys.exit(code)
