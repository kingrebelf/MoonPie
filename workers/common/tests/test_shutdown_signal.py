"""The SIGTERM handler must not take a lock the interrupted main thread may hold.

When the server stops it closes its /run streams and sends SIGTERM within a millisecond of each other. A closing stream
cancels its job on the main thread (`JobContext.request_cancel`, under the job's lock); a Python signal handler runs on
that same thread between two bytecodes. The handler used to cancel every job itself, i.e. take that lock again: the
worker deadlocked until the server's SIGKILL (shutdown_grace_s + 10 s later), and the server's stop waited with it.
"""
from __future__ import annotations

import asyncio
import signal
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "dev"))

import fake_worker  # noqa: E402
from moonpie_worker.cli import exit_handler  # noqa: E402
from moonpie_worker.context import Job  # noqa: E402
from moonpie_worker.server import JobState, WorkerServer  # noqa: E402


def test_exit_signal_while_a_closing_stream_holds_the_job_lock_does_not_deadlock(tmp_path):
    loop = asyncio.new_event_loop()
    runner = threading.Thread(target=loop.run_forever, daemon=True)
    runner.start()
    try:
        server = WorkerServer(fake_worker.FakeWorker(), "token", "test")
        server.loop = loop
        js = JobState(Job(id="j1", op="generate", spec={}, output_dir=tmp_path), loop, True, False, [])
        js.status = "running"
        server.jobs["j1"] = js
        uvicorn_calls: list[int] = []
        handle_exit = exit_handler(server, lambda sig, _frame: uvicorn_calls.append(sig))

        def main_thread() -> None:
            # Stand-in for the event loop thread inside request_cancel (a /run stream the parent just closed) when
            # SIGTERM arrives: the handler runs right there, on the thread that holds the job's lock.
            with js.ctx._lock:
                handle_exit(signal.SIGTERM, None)

        interrupted = threading.Thread(target=main_thread, daemon=True)
        interrupted.start()
        interrupted.join(3)
        assert not interrupted.is_alive(), "the exit handler deadlocked on the job lock its own thread holds"
        # New work is refused at once; the running job is cancelled right after, on the event loop.
        assert server.stopping and server.unloading
        assert uvicorn_calls == [signal.SIGTERM]
        deadline = time.monotonic() + 3
        while not js.ctx.cancelled and time.monotonic() < deadline:
            time.sleep(0.01)
        assert js.ctx.cancelled
    finally:
        loop.call_soon_threadsafe(loop.stop)
        runner.join(3)
        loop.close()


def test_exit_signal_before_the_event_loop_exists_only_sets_the_flags():
    server = WorkerServer(fake_worker.FakeWorker(), "token", "test")
    calls: list[int] = []
    exit_handler(server, lambda sig, _frame: calls.append(sig))(signal.SIGINT, None)
    assert server.stopping and server.unloading and calls == [signal.SIGINT]
