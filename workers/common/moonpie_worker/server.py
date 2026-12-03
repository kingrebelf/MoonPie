"""The worker protocol server (workers/PROTOCOL.md). Plain Starlette + uvicorn: both exist in every model env."""
from __future__ import annotations

import asyncio
import contextlib
import hashlib
import hmac
import json
import logging
import os
import re
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse, StreamingResponse
from starlette.routing import Route

from . import sysutil
from .context import Job, JobContext, denied_roots_from_env, read_roots_from_env, write_roots_from_env
from .errors import Cancelled, JobError, SpecError
from .worker import Worker

log = logging.getLogger("moonpie.worker")

TOKEN_HEADER = "x-moonpie-worker-token"
JOB_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
KEEPALIVE_S = 15.0
MAX_BODY = int(os.environ.get("MOONPIE_WORKER_MAX_BODY", str(256 * 1024 * 1024)))
MAX_EVENTS = 4096
MAX_INLINE_BYTES = 64 * 1024 * 1024
KEEP_FINISHED = 128
KEEP_FINISHED_S = 3600.0
FINAL = ("succeeded", "failed", "cancelled")


def error_response(http_status: int, code: str, message: str, **extra: Any) -> JSONResponse:
    headers = {"Retry-After": str(extra.pop("retry_after"))} if "retry_after" in extra else None
    return JSONResponse({"error": {"code": code, "message": message, **extra}}, status_code=http_status, headers=headers)


class JobState:
    """Server-side record of one job: its event log, status and the waiters streaming it."""

    def __init__(self, job: Job, loop: asyncio.AbstractEventLoop, needs_model: bool, detach: bool, roots: list[Path]):
        self.job = job
        self.loop = loop
        self.needs_model = needs_model
        self.detach = detach
        self.status = "queued"
        self.accepted = time.monotonic()
        self.accepted_at = time.time()
        self.started: float | None = None
        self.finished: float | None = None
        self.final: dict[str, Any] | None = None
        self.progress: float | None = None
        self.stage: str | None = None
        self.lock = threading.Lock()
        self.events: list[dict[str, Any]] = []
        self.base = 0  # seq of events[0]; grows when old events are dropped
        self.seq = 0
        self.inline_bytes = 0
        self.delivered = 0  # seq up to which a live stream has sent the events
        self.waiters: set[asyncio.Future] = set()
        self.ctx = JobContext(job, self.emit, roots)

    def emit(self, event: dict[str, Any]) -> None:
        with self.lock:
            if self.final is not None:
                return  # nothing may follow the final event
            event = {"type": event["type"], "job": self.job.id, "seq": self.seq,
                     "t": round(time.monotonic() - self.accepted, 3), **{k: v for k, v in event.items() if k != "type"}}
            self.seq += 1
            self.events.append(event)
            if event["type"] in ("progress", "stage") and event.get("progress") is not None:
                self.progress = event["progress"]
            if event["type"] == "stage":
                self.stage = event.get("stage")
            self.inline_bytes += len(event.get("data") or "")
            while len(self.events) > MAX_EVENTS or (self.inline_bytes > MAX_INLINE_BYTES and len(self.events) > 1):
                dropped = self.events.pop(0)
                self.inline_bytes -= len(dropped.get("data") or "")
                self.base += 1
            if event["type"] in ("result", "error"):
                self.final = event
        try:
            self.loop.call_soon_threadsafe(self._notify)
        except RuntimeError:  # loop already closed during shutdown
            pass

    def _notify(self) -> None:
        waiters, self.waiters = self.waiters, set()
        for fut in waiters:
            if not fut.done():
                fut.set_result(None)

    async def wait(self, timeout: float) -> bool:
        fut = self.loop.create_future()
        self.waiters.add(fut)
        try:
            await asyncio.wait_for(fut, timeout)
            return True
        except asyncio.TimeoutError:
            self.waiters.discard(fut)
            return False

    def read(self, since: int) -> tuple[list[dict[str, Any]], int, bool]:
        """Events with seq >= since, the next seq to ask for, and whether the final event has been delivered."""
        with self.lock:
            start = max(since, self.base) - self.base
            events = self.events[start:]
            nxt = self.base + len(self.events)
            done = self.final is not None
        return events, nxt, done

    def drop_inline(self, before: int | None = None) -> None:
        """After the job ended nobody replays megabytes of preview frames: keep the events, drop their payloads.

        `before`: only events with a lower seq (the ones a live stream has already delivered). The stream that carries
        the job reads its last events *after* the final event was emitted, so dropping everything at that moment
        would take the payload out of the last previews (the last video frames of an avatar sentence) before they
        were sent.
        """
        with self.lock:
            left = 0
            for i, event in enumerate(self.events):
                if "data" not in event:
                    continue
                if before is not None and event["seq"] >= before:
                    left += len(event.get("data") or "")
                    continue
                self.events[i] = {k: v for k, v in event.items() if k != "data"} | {"data_dropped": True}
            self.inline_bytes = left

    def view(self) -> dict[str, Any]:
        return {"job": self.job.id, "op": self.job.op, "status": self.status, "progress": self.progress,
                "stage": self.stage, "accepted_at": round(self.accepted_at, 3),
                "elapsed_s": round((self.finished or time.monotonic()) - self.accepted, 3)}


class WorkerServer:
    def __init__(self, worker: Worker, token: str | None, version: str, shutdown_grace_s: float = 20.0):
        self.worker = worker
        self.token = token.encode() if token else None
        self.version = version
        self.shutdown_grace_s = shutdown_grace_s
        self.started_at = time.time()
        self.loop: asyncio.AbstractEventLoop | None = None
        self.jobs: dict[str, JobState] = {}
        self.lock = threading.Lock()
        self.running_model = 0
        self.running_cpu = 0
        self.unloading = False
        self.stopping = False
        self.load_state: dict[str, Any] = {"status": "unloaded", "error": None, "seconds": None, "stage": None,
                                           "progress": None, "loaded_at": None}
        self.load_task: asyncio.Future | None = None
        self.stats = {"jobs_succeeded": 0, "jobs_failed": 0, "jobs_cancelled": 0, "last_job_at": None,
                      "idle_since": time.time()}
        self.pool = ThreadPoolExecutor(max_workers=worker.capacity + worker.cpu_capacity, thread_name_prefix="job")
        self.lifecycle = ThreadPoolExecutor(max_workers=1, thread_name_prefix="lifecycle")
        self.read_roots = read_roots_from_env()
        self.write_roots = write_roots_from_env()
        self.exit_code: int | None = None
        self.on_exit_request = None  # set by cli: callable(code) that stops uvicorn
        self.autoload_options: dict[str, Any] | None = None
        self.app = Starlette(routes=[
            Route("/health", self.health, methods=["GET"]),
            Route("/load", self.load, methods=["POST"]),
            Route("/run", self.run, methods=["POST"]),
            Route("/cancel/{job}", self.cancel, methods=["POST"]),
            Route("/progress/{job}", self.progress, methods=["GET"]),
            Route("/unload", self.unload, methods=["POST"]),
        ], lifespan=self._lifespan)

    # ------------------------------------------------------------------ lifecycle
    @contextlib.asynccontextmanager
    async def _lifespan(self, _app):
        self.loop = asyncio.get_running_loop()
        if self.autoload_options is not None:
            self._start_load(self.autoload_options)
        try:
            yield
        finally:
            await self._shutdown()

    def begin_shutdown(self) -> None:
        """Refuse new work and ask every running job to stop. Takes the jobs' locks: never call it from a signal
        handler (use `request_shutdown`)."""
        self.stopping = True
        self.unloading = True
        for js in list(self.jobs.values()):
            if js.status not in FINAL:
                js.ctx.request_cancel()

    def request_shutdown(self) -> None:
        """`begin_shutdown` from a signal handler. A Python signal handler runs on the main thread between two
        bytecodes, possibly while that thread holds a job's lock: a /run stream the parent just closed is inside
        `JobContext.request_cancel`, and the parent closes its streams and sends SIGTERM within a millisecond of each
        other when it stops. Cancelling here would take that lock again and deadlock the worker until SIGKILL. So
        the handler only sets the flags (new work is refused at once) and the cancels run on the event loop, before
        uvicorn starts waiting for the open streams. No lock is taken on this path."""
        self.stopping = True
        self.unloading = True
        loop = self.loop
        if loop is None:
            return  # still starting: no job can be running
        try:
            loop.call_soon_threadsafe(self.begin_shutdown)
        except RuntimeError:  # loop already closed: shutdown is over
            pass

    async def _shutdown(self) -> None:
        self.begin_shutdown()
        running = [js for js in self.jobs.values() if js.status not in FINAL]
        deadline = time.monotonic() + self.shutdown_grace_s
        while any(js.status not in FINAL for js in running) and time.monotonic() < deadline:
            await asyncio.sleep(0.1)
        stuck = [js.job.id for js in running if js.status not in FINAL]
        if stuck:
            log.warning("jobs still running at shutdown: %s", ", ".join(stuck))
        # Workers that can only release their model by exiting (unload_exits) skip the in-process unload here too.
        ends_hard = self.worker.hard_exit or self.worker.unload_exits
        if not ends_hard and not stuck and self.load_state["status"] in ("loaded", "parked"):
            try:
                await asyncio.wait_for(self.loop.run_in_executor(self.lifecycle, self.worker.unload), self.shutdown_grace_s)
            except Exception:  # noqa: BLE001
                log.exception("unload during shutdown failed")
                stuck = ["unload"]
        try:
            self.worker.shutdown()
        except Exception:  # noqa: BLE001
            log.exception("worker shutdown hook failed")
        log.info("worker %s exiting", self.worker.id)
        if ends_hard or stuck:
            sysutil.hard_exit(self.exit_code or 0)

    def _exit_soon(self, code: int, delay: float = 0.3) -> None:
        self.exit_code = code

        def later():
            time.sleep(delay)
            if self.on_exit_request is not None:
                self.on_exit_request(code)
            else:
                sysutil.hard_exit(code)
        threading.Thread(target=later, daemon=True, name="exit").start()

    # ------------------------------------------------------------------ helpers
    def _authorised(self, request: Request) -> bool:
        if self.token is None:
            return True
        given = request.headers.get(TOKEN_HEADER, "").encode()
        return hmac.compare_digest(given, self.token)

    def _state(self) -> str:
        if self.unloading:
            return "unloading"
        if self.load_state["status"] != "loaded":
            return "starting"
        return "busy" if self.running_model > 0 else "ready"

    async def _json(self, request: Request) -> Any:
        length = request.headers.get("content-length")
        if length is not None and int(length) > MAX_BODY:
            raise SpecError(f"Request body is larger than {MAX_BODY} bytes", http_status=413)
        chunks, size = [], 0
        async for chunk in request.stream():
            size += len(chunk)
            if size > MAX_BODY:
                raise SpecError(f"Request body is larger than {MAX_BODY} bytes", http_status=413)
            chunks.append(chunk)
        raw = b"".join(chunks)
        if not raw.strip():
            return {}
        try:
            return json.loads(raw)
        except ValueError as exc:
            raise SpecError("Request body is not valid JSON", http_status=400) from exc

    def _prune(self) -> None:
        now = time.monotonic()
        done = [js for js in self.jobs.values() if js.status in FINAL]
        done.sort(key=lambda js: js.finished or 0)
        for js in done[:max(0, len(done) - KEEP_FINISHED)] + [d for d in done if now - (d.finished or now) > KEEP_FINISHED_S]:
            self.jobs.pop(js.job.id, None)

    # ------------------------------------------------------------------ GET /health
    async def health(self, request: Request) -> JSONResponse:
        w = self.worker
        state = self._state()
        # `?nonce=N`: prove this process holds the token the server started it with, without the token crossing the
        # wire (the server checks it before it sends the token to whatever answers on this port).
        nonce = request.query_params.get("nonce", "")
        proof = (hmac.new(self.token, nonce.encode(), hashlib.sha256).hexdigest()
                 if self.token is not None and 0 < len(nonce) <= 128 else None)
        try:
            details = w.health()
        except Exception as exc:  # noqa: BLE001
            details = {"health_error": f"{type(exc).__name__}: {exc}"[:200]}
        gpu = sysutil.gpu_snapshot()
        running = [js.job.id for js in self.jobs.values() if js.status not in FINAL]
        m = w.manifest
        return JSONResponse({
            "ok": state in ("ready", "busy"),
            **({"proof": proof} if proof else {}),
            "protocol": "1",
            "state": state,
            "worker": w.id,
            "kind": w.kind,
            "model": {"id": m.get("model_id", w.id), "title": m.get("title", w.id)},
            "version": self.version,
            "pid": os.getpid(),
            "uptime_s": round(time.time() - self.started_at, 1),
            "gpu": gpu,
            "vram": {"total_mb": gpu["total_mb"], "free_mb": gpu["free_mb"], "allocated_mb": gpu["allocated_mb"],
                     "reserved_mb": gpu["reserved_mb"], "need_mb": m.get("vram_mb")},
            "host": {"rss_mb": sysutil.rss_mb(), "mem_available_mb": sysutil.mem_available_mb(),
                     "need_mb": m.get("host_ram_mb")},
            "load": dict(self.load_state),
            "capacity": w.capacity,
            "free_slots": max(0, w.capacity - self.running_model) if state in ("ready", "busy") else 0,
            "running": running,
            "capabilities": {"ops": {op: {"requires_model": bool(spec.get("requires_model", True))}
                                     for op, spec in w.ops().items()},
                             "default_op": w.default_op, "park": w.supports_park, "unload_exits": w.unload_exits,
                             "cancel": True, "progress_poll": True, "gpus": int(m.get("gpus_per_replica", 1))},
            "stats": dict(self.stats, idle_s=(round(time.time() - self.stats["idle_since"], 1)
                                              if not running and self.stats["idle_since"] else 0.0)),
            "details": details,
        })

    # ------------------------------------------------------------------ POST /load
    def _start_load(self, options: dict[str, Any]) -> asyncio.Future:
        assert self.loop is not None
        if self.load_task is not None and not self.load_task.done():
            return self.load_task
        self.load_state.update(status="loading", error=None, stage="starting", progress=0.0, seconds=None)
        started = time.monotonic()

        def report(stage: str | None = None, progress: float | None = None) -> None:
            if stage is not None:
                self.load_state["stage"] = stage
            if progress is not None:
                self.load_state["progress"] = round(float(progress), 4)

        def work() -> None:
            try:
                extra = self.worker.load(options, report) or {}
                self.load_state.update(status="loaded", stage="ready", progress=1.0, error=None,
                                       seconds=round(time.monotonic() - started, 2), loaded_at=time.time(), **extra)
                self.stats["idle_since"] = time.time()
                log.info("%s loaded in %.1fs", self.worker.id, time.monotonic() - started)
            except BaseException as exc:  # noqa: BLE001 - reported through /health and the /load answer
                log.error("load failed: %s\n%s", exc, traceback.format_exc())
                self.load_state.update(status="failed", error=f"{type(exc).__name__}: {exc}"[:1000],
                                       seconds=round(time.monotonic() - started, 2))
                sysutil.release_cuda()

        self.load_task = self.loop.run_in_executor(self.lifecycle, work)
        return self.load_task

    async def load(self, request: Request) -> JSONResponse:
        if not self._authorised(request):
            return error_response(401, "unauthorized", "Missing or invalid worker token")
        try:
            body = await self._json(request)
        except SpecError as exc:
            return error_response(exc.http_status or 400, "bad_request", exc.message)
        if self.unloading:
            return error_response(409, "unloading", "The worker is unloading")
        options = body.get("options") or {}
        if self.load_state["status"] == "loaded":
            return JSONResponse({"ok": True, "state": self._state(), "already_loaded": True, "load": dict(self.load_state)})
        task = self._start_load(options)
        if body.get("wait", True) is False:
            return JSONResponse({"ok": True, "state": self._state(), "load": dict(self.load_state)}, status_code=202)
        await asyncio.shield(task)
        if self.load_state["status"] != "loaded":
            return error_response(500, "load_failed", self.load_state["error"] or "The model failed to load",
                                  load=dict(self.load_state))
        return JSONResponse({"ok": True, "state": self._state(), "already_loaded": False, "load": dict(self.load_state)})

    # ------------------------------------------------------------------ POST /run
    async def run(self, request: Request):
        if not self._authorised(request):
            return error_response(401, "unauthorized", "Missing or invalid worker token")
        try:
            body = await self._json(request)
            if not isinstance(body, dict):
                raise SpecError("Request body must be a JSON object", http_status=400)
            job_id = body.get("job_id")
            if not isinstance(job_id, str) or not JOB_ID.match(job_id):
                raise SpecError("job_id must match ^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$", field="job_id")
            op = body.get("op") or self.worker.default_op
            out = body.get("output_dir")
            if not isinstance(out, str) or not os.path.isabs(out):
                raise SpecError("output_dir must be an absolute path", field="output_dir")
            output_dir = Path(out).resolve()
            if self.write_roots and not any(r == output_dir or r in output_dir.parents for r in self.write_roots):
                raise SpecError("output_dir is outside the directories this worker may write", field="output_dir")
            input_dir = body.get("input_dir")
            if input_dir is not None and (not isinstance(input_dir, str) or not os.path.isabs(input_dir)):
                raise SpecError("input_dir must be an absolute path", field="input_dir")
            if input_dir is not None:
                # input_dir becomes a read root of the job: with roots configured it must lie inside them (SEC-33).
                inp = Path(input_dir).resolve()
                roots = [Path(r).resolve() for r in self.read_roots] + list(self.write_roots)
                if roots and (not any(r == inp or r in inp.parents for r in roots)
                              or any(d == inp or d in inp.parents for d in denied_roots_from_env())):
                    raise SpecError("input_dir is outside the directories this worker may read", field="input_dir")
        except SpecError as exc:
            return error_response(exc.http_status or 422, "invalid_spec" if (exc.http_status or 422) == 422 else "bad_request",
                                  exc.message, field=exc.field)
        if self.unloading:
            return error_response(503, "unloading", "The worker is unloading and accepts no new jobs")
        self._prune()
        if job_id in self.jobs:
            return error_response(409, "duplicate_job", "Job id already used by this worker",
                                  job_status=self.jobs[job_id].status)
        try:
            spec = self.worker.validate(op, body.get("spec") if body.get("spec") is not None else {})
        except SpecError as exc:
            return error_response(exc.http_status or 422, "invalid_spec", exc.message, field=exc.field)
        needs_model = self.worker.op_requires_model(op)
        with self.lock:
            if needs_model:
                if self.load_state["status"] != "loaded":
                    return error_response(409, "not_loaded", f"The model is not loaded (load status: "
                                          f"{self.load_state['status']}); call POST /load first",
                                          load=dict(self.load_state))
                if self.running_model >= self.worker.capacity:
                    return error_response(429, "at_capacity", f"All {self.worker.capacity} job slot(s) are in use",
                                          retry_after=1, running=[j.job.id for j in self.jobs.values() if j.status not in FINAL])
                self.running_model += 1
            else:
                if self.running_cpu >= self.worker.cpu_capacity:
                    return error_response(429, "at_capacity", f"All {self.worker.cpu_capacity} CPU job slot(s) are in use",
                                          retry_after=1)
                self.running_cpu += 1
            try:
                output_dir.mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                if needs_model:
                    self.running_model -= 1
                else:
                    self.running_cpu -= 1
                return error_response(500, "output_dir", f"Cannot create output_dir: {exc}")
            job = Job(id=job_id, op=op, spec=spec, output_dir=output_dir,
                      input_dir=Path(input_dir).resolve() if input_dir else None, meta=body.get("meta") or {})
            js = JobState(job, self.loop, needs_model, bool(body.get("detach", False)), self.read_roots)
            self.jobs[job_id] = js
            self.stats["idle_since"] = None
        # The id the server traces this work by (X-MoonPie-Request-Id: the HTTP request, or the job), so a line here
        # can be matched with the server log's `request_id`.
        log.info("job %s accepted: op=%s request_id=%s", job_id, op, request.headers.get("x-moonpie-request-id", job_id))
        self.pool.submit(self._execute, js)
        if body.get("stream", True) is False:
            while js.final is None:
                if await request.is_disconnected():
                    if not js.detach:
                        js.ctx.request_cancel()
                    break
                await js.wait(1.0)
            return JSONResponse(js.final or js.view(), headers={"X-MoonPie-Job": job_id})
        return StreamingResponse(self._stream(js, 0, cancel_on_close=not js.detach), media_type="application/x-ndjson",
                                 headers={"X-MoonPie-Job": job_id, "Cache-Control": "no-store", "X-Accel-Buffering": "no"})

    async def _stream(self, js: JobState, since: int, cancel_on_close: bool):
        idx = since
        finished = False
        try:
            while True:
                events, nxt, done = js.read(idx)
                if events and events[0]["seq"] > idx:
                    yield (json.dumps({"type": "log", "job": js.job.id, "seq": None, "level": "warning",
                                       "message": f"{events[0]['seq'] - idx} events were dropped (stream too slow)"}) + "\n").encode()
                for event in events:
                    yield (json.dumps(event, separators=(",", ":")) + "\n").encode()
                idx = nxt
                js.delivered = max(js.delivered, nxt)
                if done:
                    finished = True
                    js.drop_inline()  # everything has been sent
                    return
                if not await js.wait(KEEPALIVE_S):
                    yield (json.dumps({"type": "log", "job": js.job.id, "seq": None, "level": "debug",
                                       "keepalive": True, "message": ""}) + "\n").encode()
        finally:
            if not finished and cancel_on_close and js.status not in FINAL:
                log.info("stream of job %s closed by the parent: cancelling", js.job.id)
                js.ctx.request_cancel()

    def _execute(self, js: JobState) -> None:
        job, ctx = js.job, js.ctx
        js.status = "running"
        js.started = time.monotonic()
        ctx.started = js.started
        status, final, fatal = "failed", None, False
        try:
            ctx.check_cancelled()
            metadata = self.worker.run(job, ctx) or {}
            status = "succeeded"
            final = {"type": "result", "ok": True, "files": ctx.files(), "metadata": {**ctx.metadata, **metadata}}
        except Cancelled as exc:
            status = "cancelled"
            final = {"type": "error", "ok": False, "code": "cancelled", "message": exc.message, "retryable": False}
        except JobError as exc:
            fatal = exc.fatal
            final = {"type": "error", "ok": False, "code": exc.code, "message": exc.message[:1000],
                     "retryable": exc.retryable}
            if exc.http_status:
                final["http_status"] = exc.http_status
            if getattr(exc, "field", None):
                final["field"] = exc.field
        except BaseException as exc:  # noqa: BLE001 - every failure must reach the parent as an error event
            log.error("job %s failed: %s\n%s", job.id, exc, traceback.format_exc())
            text = str(exc) or type(exc).__name__
            if "out of memory" in text.lower() or type(exc).__name__ == "OutOfMemoryError":
                final = {"type": "error", "ok": False, "code": "out_of_memory", "retryable": True, "http_status": 507,
                         "message": text[:1000]}
            else:
                final = {"type": "error", "ok": False, "code": "internal", "retryable": False,
                         "message": f"{type(exc).__name__}: {text}"[:1000]}
        finally:
            now = time.monotonic()
            js.finished = now
            if final is None:
                final = {"type": "error", "ok": False, "code": "internal", "retryable": False, "message": "job ended without a result"}
            final["timings"] = {"queued_s": round(js.started - js.accepted, 3), "run_s": round(now - js.started, 3),
                                "total_s": round(now - js.accepted, 3), "stages": ctx.timings()}
            if job.meta:
                final["meta"] = job.meta
            with self.lock:
                if js.needs_model:
                    self.running_model -= 1
                else:
                    self.running_cpu -= 1
                self.stats[{"succeeded": "jobs_succeeded", "cancelled": "jobs_cancelled"}.get(status, "jobs_failed")] += 1
                self.stats["last_job_at"] = time.time()
                if not any(j.status not in FINAL for j in self.jobs.values() if j is not js):
                    self.stats["idle_since"] = time.time()
            js.status = status
            js.emit(final)
            # Payloads a live stream has not sent yet stay until it has (it drops them itself), or for a minute when
            # nobody is reading.
            js.drop_inline(before=js.delivered)
            try:
                self.loop.call_soon_threadsafe(lambda: self.loop.call_later(60.0, js.drop_inline))
            except RuntimeError:  # loop already closed during shutdown
                pass
            if fatal:
                log.error("job %s reported a fatal error: the worker exits so the scheduler starts a clean one", job.id)
                self._exit_soon(1, delay=2.0)

    # ------------------------------------------------------------------ POST /cancel/{job}
    async def cancel(self, request: Request) -> JSONResponse:
        if not self._authorised(request):
            return error_response(401, "unauthorized", "Missing or invalid worker token")
        js = self.jobs.get(request.path_params["job"])
        if js is None:
            return error_response(404, "unknown_job", "Unknown job id")
        if js.status in FINAL:
            return JSONResponse({"ok": False, "job": js.job.id, "status": js.status})
        js.ctx.request_cancel()
        return JSONResponse({"ok": True, "job": js.job.id, "status": "cancelling"})

    # ------------------------------------------------------------------ GET /progress/{job}
    async def progress(self, request: Request):
        if not self._authorised(request):
            return error_response(401, "unauthorized", "Missing or invalid worker token")
        js = self.jobs.get(request.path_params["job"])
        if js is None:
            return error_response(404, "unknown_job", "Unknown job id")
        try:
            since = max(0, int(request.query_params.get("since", "0")))
            wait = min(60.0, max(0.0, float(request.query_params.get("wait", "0"))))
        except ValueError:
            return error_response(400, "bad_request", "since and wait must be numbers")
        if request.query_params.get("stream") in ("1", "true"):
            return StreamingResponse(self._stream(js, since, cancel_on_close=False), media_type="application/x-ndjson",
                                     headers={"X-MoonPie-Job": js.job.id, "Cache-Control": "no-store"})
        events, nxt, done = js.read(since)
        if not events and not done and wait > 0:
            await js.wait(wait)
            events, nxt, done = js.read(since)
        return JSONResponse({**js.view(), "events": events, "next": nxt, "done": done, "result": js.final})

    # ------------------------------------------------------------------ POST /unload
    async def unload(self, request: Request) -> JSONResponse:
        if not self._authorised(request):
            return error_response(401, "unauthorized", "Missing or invalid worker token")
        try:
            body = await self._json(request)
        except SpecError as exc:
            return error_response(exc.http_status or 400, "bad_request", exc.message)
        mode = body.get("mode", "unload")
        if mode not in ("unload", "park", "exit"):
            return error_response(422, "invalid_spec", "mode must be unload, park or exit", field="mode")
        if mode == "park" and not self.worker.supports_park:
            return error_response(422, "unsupported", "This worker cannot park its weights in host RAM")
        if self.unloading:
            return error_response(409, "unloading", "The worker is already unloading")
        force = bool(body.get("force", False))
        grace = min(600.0, max(0.0, float(body.get("grace_s", 30))))
        active = [js for js in self.jobs.values() if js.status not in FINAL]
        if active and not force:
            return error_response(409, "busy", "Jobs are running; cancel them or pass force", running=[j.job.id for j in active])
        if self.load_task is not None and not self.load_task.done() and not force:
            return error_response(409, "busy", "The model is still loading; pass force to unload once it finished")
        self.unloading = True
        try:
            for js in active:
                js.ctx.request_cancel()
            deadline = time.monotonic() + grace
            while any(js.status not in FINAL for js in active) and time.monotonic() < deadline:
                await asyncio.sleep(0.05)
            stuck = [js.job.id for js in active if js.status not in FINAL]
            exits = mode == "exit" or self.worker.unload_exits
            if stuck and not exits:
                return error_response(409, "busy", "Jobs did not stop within the grace period", running=stuck)
            if self.load_task is not None and not self.load_task.done():
                with contextlib.suppress(Exception):
                    await asyncio.wait_for(asyncio.shield(self.load_task), grace)
            started = time.monotonic()
            if exits:
                # The shutdown path unloads (or skips teardown for hard_exit workers) and ends the process.
                self.load_state.update(status="unloaded", stage="exiting", progress=None)
                self._exit_soon(0)
                return JSONResponse({"ok": True, "state": "unloading", "exiting": True, "load": dict(self.load_state)})
            if self.load_state["status"] in ("loaded", "parked", "failed"):
                call = self.worker.park if mode == "park" else self.worker.unload
                if not (mode == "park" and self.load_state["status"] != "loaded"):
                    try:
                        await self.loop.run_in_executor(self.lifecycle, call)
                    except Exception as exc:  # noqa: BLE001
                        log.error("%s failed: %s\n%s", mode, exc, traceback.format_exc())
                        return error_response(500, "unload_failed", f"{type(exc).__name__}: {exc}"[:1000])
                    sysutil.release_cuda()
                    self.load_state.update(status="parked" if mode == "park" else "unloaded", stage=None, progress=None,
                                           error=None)
            return JSONResponse({"ok": True, "state": "starting", "exiting": False, "load": dict(self.load_state),
                                 "seconds": round(time.monotonic() - started, 2), "gpu": sysutil.gpu_snapshot()})
        finally:
            if self.exit_code is None:
                self.unloading = False
