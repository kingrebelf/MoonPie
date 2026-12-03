"""Extra Chatterbox engines: copies of the English Chatterbox model in their own processes on the worker's GPU.

Why processes: Chatterbox writes speech tokens one at a time, and each step is a little GPU work wrapped in a lot of
Python. One copy keeps a V100 about 20% busy; the limit is the Python thread, not the GPU. Copies in threads of one
process would share that one interpreter lock, so each extra copy runs in a process of its own (about 3.5 GB of VRAM
each). Measured on a V100 (docs/benchmarks/voice-throughput.md): 2 copies give 2.1x the speech per second of one,
3 give 2.8x, 4 give 3.5x, and each job is only about 5-15% slower than when it runs alone.

The worker (worker.py) starts these with `EnginePool`; each child loads the model, then answers one request at a time
over a local socket: {text, settings, seed, voice sample or references} -> float32 audio. A child exits when the
worker closes the connection or its process is gone.

`speed_patches()` is also applied to the worker's own in-process copy.
"""
from __future__ import annotations

import os
import secrets
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

#: VRAM one extra engine takes on a V100 (3.4 GB peak allocated by torch, plus the process's CUDA context).
ENGINE_VRAM_MB = 4000

_patched = False


def speed_patches() -> None:
    """Two changes to chatterbox-tts 0.1.4's token loop that do not change the audio (measured: same lengths, same
    word error rate) and make one copy about 27% faster on a V100:

    - the English model asks every layer for its attention weights each step and never reads them; asking turns off
      PyTorch's fused attention (SDPA) in all 30 layers. The multilingual model reads them (its alignment check), so
      it keeps them.
    - a tqdm progress bar is redrawn for every token.
    """
    global _patched
    if _patched:
        return
    import chatterbox.models.t3.t3 as t3mod
    from chatterbox.models.t3.inference.t3_hf_backend import T3HuggingfaceBackend

    t3mod.tqdm = lambda iterable, **_: iterable
    original = T3HuggingfaceBackend.forward

    def forward(self, *args, **kwargs):
        if getattr(self, "alignment_stream_analyzer", None) is None:
            kwargs["output_attentions"] = False
        return original(self, *args, **kwargs)

    T3HuggingfaceBackend.forward = forward
    # Opt-in replacement of the English model's token loop (cb_fast.py): MOONPIE_VOICE_CB_FAST=1, and
    # MOONPIE_VOICE_CB_FP16=1 for fp16 autocast in its backbone. Engine processes inherit the worker's environment.
    import cb_fast
    fast, fp16 = cb_fast.wanted()
    if fast:
        cb_fast.install(fp16=fp16)
    _patched = True


# ---------------------------------------------------------------------------------------------- the worker's side
class EngineError(Exception):
    """A request failed in the engine. `kind`: "sample" or "references" (the voice could not be read), "oom", "other"."""

    def __init__(self, kind: str, message: str):
        super().__init__(message)
        self.kind = kind


class Engine:
    """One child process and its connection. Used by one job at a time (EnginePool hands it out)."""

    def __init__(self, index: int, proc: subprocess.Popen, conn):
        self.index, self.proc, self.conn = index, proc, conn

    def say(self, request: dict[str, Any]) -> tuple[Any, dict[str, Any] | None]:
        self.conn.send(request)
        reply = self.conn.recv()
        if not reply.get("ok"):
            raise EngineError(reply.get("kind", "other"), reply.get("error", "the engine failed"))
        return reply["wav"], reply.get("profile")

    def alive(self) -> bool:
        return self.proc.poll() is None

    def close(self, timeout: float = 10.0) -> None:
        try:
            self.conn.close()
        except OSError:
            pass
        try:
            self.proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait(timeout=5)


class EnginePool:
    """Starts `count` engines in the background (one after another, so they do not all read the weights at once) and
    hands out the ready ones. `log(message)` reports progress and failures."""

    def __init__(self, count: int, log, env: dict[str, str] | None = None):
        from multiprocessing.connection import Listener

        self.count = count
        self.log = log
        self.ready: list[Engine] = []
        self.free: list[Engine] = []
        self.failed = 0
        self.closed = False
        self.cond = threading.Condition()
        self.dir = tempfile.mkdtemp(prefix="moonpie-cb-engines-")
        self.address = str(Path(self.dir) / "sock")
        self.authkey = secrets.token_bytes(32)
        self.listener = Listener(self.address, family="AF_UNIX", authkey=self.authkey)
        self.env = env
        self.thread = threading.Thread(target=self._start_all, name="cb-engines", daemon=True)
        self.thread.start()

    def _start_all(self) -> None:
        for index in range(1, self.count + 1):
            if self.closed:
                return
            try:
                engine = self._start(index)
            except Exception as exc:  # noqa: BLE001 - fewer engines still work
                self.failed += 1
                self.log(f"Chatterbox engine {index} did not start: {type(exc).__name__}: {exc}"[:300])
                continue
            with self.cond:
                if self.closed:
                    engine.close()
                    return
                self.ready.append(engine)
                self.free.append(engine)
                self.cond.notify_all()
            self.log(f"Chatterbox engine {index} ready ({len(self.ready)} of {self.count} extra)")

    def _start(self, index: int) -> Engine:
        env = dict(os.environ if self.env is None else self.env)
        env["MOONPIE_CB_ENGINE_ADDRESS"] = self.address
        env["MOONPIE_CB_ENGINE_KEY"] = self.authkey.hex()
        env["MOONPIE_CB_ENGINE_INDEX"] = str(index)
        proc = subprocess.Popen([sys.executable, "-u", str(Path(__file__).resolve())], env=env, stdin=subprocess.DEVNULL)
        accepted: list[Any] = []

        def accept() -> None:
            try:
                accepted.append(self.listener.accept())
            except Exception as exc:  # noqa: BLE001
                accepted.append(exc)

        t = threading.Thread(target=accept, daemon=True)
        t.start()
        deadline = time.monotonic() + 600
        while t.is_alive():
            t.join(timeout=1)
            if proc.poll() is not None or time.monotonic() > deadline or self.closed:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=10)
                self._unblock_accept(t, accepted)
                raise RuntimeError(f"engine process ended while loading (exit {proc.poll()})")
        conn = accepted[0]
        if isinstance(conn, Exception):
            proc.kill()
            raise conn
        try:
            hello = conn.recv()   # sent after the model is loaded and warmed
        except (EOFError, OSError):
            hello = {"ok": False, "error": "the engine process closed the connection while loading"}
        if not hello.get("ok"):
            conn.close()
            proc.wait(timeout=30)
            raise RuntimeError(hello.get("error", "load failed"))
        return Engine(index, proc, conn)

    def _unblock_accept(self, thread: threading.Thread, accepted: list[Any]) -> None:
        """A start gave up while accept() still waits: connect once ourselves so it does not take the next engine's
        connection."""
        from multiprocessing.connection import Client
        try:
            Client(self.address, family="AF_UNIX", authkey=self.authkey).close()
        except Exception:  # noqa: BLE001
            pass
        thread.join(timeout=5)
        for conn in accepted:
            if not isinstance(conn, Exception):
                conn.close()

    def take(self, timeout: float) -> Engine | None:
        """A free engine, or None when none frees up within `timeout` seconds."""
        with self.cond:
            self._drop_dead()
            if not self.free:
                self.cond.wait(timeout)
                self._drop_dead()
            return self.free.pop() if self.free else None

    def _drop_dead(self) -> None:
        """Forget engines whose process has exited (called with `cond` held)."""
        for engine in [e for e in self.free if not e.alive()]:
            self.free.remove(engine)
            self.ready.remove(engine)
            self.log(f"Chatterbox engine {engine.index} exited (code {engine.proc.returncode}); {len(self.ready)} left")

    def give_back(self, engine: Engine) -> None:
        with self.cond:
            if not engine.alive():
                self.ready.remove(engine)
                self.log(f"Chatterbox engine {engine.index} exited (code {engine.proc.returncode}); {len(self.ready)} left")
                return
            self.free.append(engine)
            self.cond.notify_all()

    def status(self) -> dict[str, int]:
        with self.cond:
            self._drop_dead()
        return {"extra": self.count, "ready": len(self.ready), "busy": len(self.ready) - len(self.free), "failed": self.failed}

    def close(self) -> None:
        with self.cond:
            self.closed = True
            engines = list(self.ready)
            self.ready.clear()
            self.free.clear()
        self.thread.join(timeout=5)   # a load in progress sees `closed` within a second
        for engine in engines:
            engine.close()
        try:
            self.listener.close()
        except OSError:
            pass
        import shutil
        shutil.rmtree(self.dir, ignore_errors=True)


# ------------------------------------------------------------------------------------------------ the engine's side
def _die_with_parent() -> None:
    """Exit when the worker process is gone. (PR_SET_PDEATHSIG would not do: it fires when the parent *thread* that
    started this process exits, and the pool starts engines from a short-lived thread.)"""
    parent = os.getppid()

    def watch() -> None:
        while True:
            time.sleep(2)
            if os.getppid() != parent:
                os._exit(0)

    threading.Thread(target=watch, name="parent-watch", daemon=True).start()


def _serve() -> None:
    from multiprocessing.connection import Client

    _die_with_parent()
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    address = os.environ["MOONPIE_CB_ENGINE_ADDRESS"]
    authkey = bytes.fromhex(os.environ.pop("MOONPIE_CB_ENGINE_KEY"))
    try:
        import numpy as np
        import torch
        from chatterbox.tts import ChatterboxTTS

        speed_patches()
        model = ChatterboxTTS.from_pretrained(device="cuda")
        with torch.no_grad():
            model.generate("Ready.")
    except Exception as exc:  # noqa: BLE001
        conn = Client(address, family="AF_UNIX", authkey=authkey)
        conn.send({"ok": False, "error": f"{type(exc).__name__}: {exc}"[:300]})
        conn.close()
        return
    conn = Client(address, family="AF_UNIX", authkey=authkey)
    conn.send({"ok": True})
    default, cached = model.conds, None
    while True:
        try:
            req = conn.recv()
        except (EOFError, OSError):
            return
        profile = None
        try:
            key, refs, path = req.get("sample_key"), req.get("references") or [], req.get("sample_path")
            if key != cached:   # conditioning once per voice, like the worker's own copy
                cached = None
                model.conds = default
                if len(refs) >= 2:
                    from multiref import prepare_multi_conditionals
                    try:
                        profile = prepare_multi_conditionals(model, refs, exaggeration=req["exaggeration"])
                    except Exception as exc:  # noqa: BLE001
                        model.conds = default
                        raise EngineError("oom" if "out of memory" in str(exc).lower() else "references", str(exc)) from exc
                elif path:
                    try:
                        model.prepare_conditionals(path, exaggeration=req["exaggeration"])
                    except Exception as exc:  # noqa: BLE001
                        model.conds = default
                        raise EngineError("oom" if "out of memory" in str(exc).lower() else "sample", str(exc)) from exc
                cached = key
            seed = req.get("seed")
            if seed is not None:
                import random
                random.seed(seed)
                np.random.seed(seed % (2 ** 32))
                torch.manual_seed(seed)
                torch.cuda.manual_seed_all(seed)
            with torch.no_grad():
                wav = model.generate(req["text"], exaggeration=req["exaggeration"], cfg_weight=req["cfg"],
                                     temperature=req["temperature"], top_p=req["top_p"], min_p=req["min_p"],
                                     repetition_penalty=req["repetition_penalty"])
            reply = {"ok": True, "wav": wav.squeeze(0).detach().cpu().float().numpy(), "profile": profile}
        except EngineError as exc:
            reply = {"ok": False, "kind": exc.kind, "error": str(exc)[:300]}
        except Exception as exc:  # noqa: BLE001
            kind = "oom" if "out of memory" in str(exc).lower() else "other"
            reply = {"ok": False, "kind": kind, "error": f"{type(exc).__name__}: {exc}"[:300]}
            if kind == "oom":
                torch.cuda.empty_cache()
        try:
            conn.send(reply)
        except (EOFError, OSError):
            return


if __name__ == "__main__":
    _serve()
