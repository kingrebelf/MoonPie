"""Host-safety helpers. Each one encodes an operational rule learnt on the first production server running
the legacy studios; workers that hold big weights must use these instead of re-inventing them.

Rules:
  1. Pinned (page-locked) weights live in a private anonymous mmap marked MADV_DONTFORK and are registered with
     cudaHostRegister. Never tensor.pin_memory() on big weights: PyTorch's caching host allocator rounds every buffer
     up to a power of two (measured ~2x RAM), and without MADV_DONTFORK every fork() (ffmpeg!) eagerly copies the
     DMA-pinned pages: that duplicated ~55 GB once and the OOM killer took out another model.
  2. A worker that can exhaust host RAM raises its own oom_score_adj so the kernel kills it first.
  3. Files staged in /dev/shm are tmpfs RAM the kernel cannot reclaim: remove stale ones at start and on failed loads.
  4. Where teardown is slow (unpinning tens of GB tensor by tensor took ~3 minutes) leave with os._exit.
  5. Never let two processes cudaHostRegister the same shared file at the same time (CMA page migration fails);
     registration is retried a few times because other transient page references break it too.
"""
from __future__ import annotations

import ctypes
import logging
import mmap
import os
import secrets
import signal
import sys
import time
from pathlib import Path
from typing import Any

log = logging.getLogger("moonpie.worker")

SHM_DIR = Path("/dev/shm")
PR_SET_PDEATHSIG = 1


def set_oom_score_adj(value: int = 1000) -> bool:
    """Rule 2. 1000 = first to be killed. Lowering below the inherited value needs privileges; raising never does."""
    try:
        Path("/proc/self/oom_score_adj").write_text(str(int(value)))
        return True
    except OSError:
        log.warning("could not set oom_score_adj to %s", value)
        return False


def die_with_parent(sig: int = signal.SIGKILL) -> None:
    """Ask the kernel to signal this process when its parent thread exits (helper ranks, one-shot subprocesses)."""
    try:
        ctypes.CDLL("libc.so.6", use_errno=True).prctl(PR_SET_PDEATHSIG, int(sig))
    except OSError:
        log.warning("prctl(PR_SET_PDEATHSIG) failed")


def cleanup_shm(prefix: str) -> list[str]:
    """Rule 3: delete every /dev/shm file whose name starts with `prefix`. Returns the removed names."""
    removed = []
    if not prefix or "/" in prefix:
        raise ValueError("cleanup_shm needs a plain file-name prefix")
    for f in SHM_DIR.glob(prefix + "*"):
        try:
            f.unlink()
            removed.append(f.name)
            log.warning("removed stale shared-memory file %s", f.name)
        except OSError:
            pass
    return removed


def hard_exit(code: int = 0) -> None:
    """Rule 4: flush logs and leave without interpreter teardown. The kernel frees GPU, pins and shared memory."""
    try:
        logging.shutdown()
        sys.stdout.flush()
        sys.stderr.flush()
    finally:
        os._exit(code)


def mem_available_mb() -> int:
    try:
        for line in Path("/proc/meminfo").read_text().splitlines():
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) // 1024
    except OSError:
        pass
    return 0


def rss_mb() -> int:
    try:
        for line in Path("/proc/self/status").read_text().splitlines():
            if line.startswith("VmRSS:"):
                return int(line.split()[1]) // 1024
    except OSError:
        pass
    return 0


def anonymous_dontfork_map(nbytes: int) -> mmap.mmap:
    """Rule 1: an exact-size private anonymous mapping that fork() will not duplicate."""
    mm = mmap.mmap(-1, nbytes, flags=mmap.MAP_PRIVATE | mmap.MAP_ANONYMOUS)
    mm.madvise(mmap.MADV_DONTFORK)
    return mm


def shared_dontfork_map(path: Path) -> tuple[mmap.mmap, int]:
    """Map a staged file MAP_SHARED (several ranks share one copy of the weights), also excluded from fork()."""
    fd = os.open(path, os.O_RDWR)
    try:
        size = os.fstat(fd).st_size
        mm = mmap.mmap(fd, size, flags=mmap.MAP_SHARED, prot=mmap.PROT_READ | mmap.PROT_WRITE)
    finally:
        os.close(fd)
    mm.madvise(mmap.MADV_DONTFORK)
    return mm, size


def cuda_host_register(torch: Any, ptr: int, size: int, attempts: int = 3, delay_s: float = 2.0) -> None:
    """Rule 5: page-lock [ptr, ptr+size) for fast host-to-GPU copies, retrying transient CMA migration failures."""
    err: Any = None
    for attempt in range(attempts):
        err = torch.cuda.cudart().cudaHostRegister(ptr, size, 0)
        if int(getattr(err, "value", err)) == 0:
            return
        log.warning("cudaHostRegister of %d MiB failed (%s), attempt %d of %d", size >> 20, err, attempt + 1, attempts)
        time.sleep(delay_s)
    raise RuntimeError(f"cudaHostRegister failed ({err}) for {size >> 20} MiB")


def stage_file_to_shm(src: Path, name: str, chunk: int = 64 << 20) -> Path:
    """Copy a weight file into /dev/shm sequentially (write to .part, then rename so readers never see half a file)."""
    dst = SHM_DIR / name
    # /dev/shm is shared by every user and the pid in the name is public: the temporary name is random and opened
    # exclusively without following links (a file or link planted there makes this fail, never write elsewhere).
    # The rename then replaces whatever sits at `dst` (a link included) instead of following it. SEC-33.
    tmp = dst.with_name(f"{dst.name}.{secrets.token_hex(8)}.part")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0), 0o600)
    try:
        with os.fdopen(fd, "wb", buffering=0) as fout, open(src, "rb", buffering=0) as fin:
            while True:
                block = fin.read(chunk)
                if not block:
                    break
                fout.write(block)
        tmp.replace(dst)
    except BaseException:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise
    return dst


def gpu_snapshot() -> dict[str, Any]:
    """VRAM figures for /health. Never imports torch and never creates a CUDA context by itself."""
    visible = os.environ.get("CUDA_VISIBLE_DEVICES")
    out: dict[str, Any] = {"visible": visible, "physical": os.environ.get("MOONPIE_GPU") or visible, "name": None,
                           "total_mb": None, "free_mb": None, "allocated_mb": None, "reserved_mb": None,
                           "peak_allocated_mb": None}
    torch = sys.modules.get("torch")
    if torch is None:
        return out
    try:
        if not torch.cuda.is_initialized():
            return out
        free, total = torch.cuda.mem_get_info()
        out.update(name=torch.cuda.get_device_name(0), total_mb=total >> 20, free_mb=free >> 20,
                   allocated_mb=torch.cuda.memory_allocated() >> 20, reserved_mb=torch.cuda.memory_reserved() >> 20,
                   peak_allocated_mb=torch.cuda.max_memory_allocated() >> 20)
    except Exception:  # noqa: BLE001 - health must never fail because of a CUDA hiccup
        pass
    return out


def release_cuda(torch: Any = None) -> None:
    """gc + empty_cache, the "idle with ~0 GiB allocated" hygiene every legacy worker applied after a job."""
    import gc
    gc.collect()
    torch = torch or sys.modules.get("torch")
    if torch is not None:
        try:
            if torch.cuda.is_initialized():
                torch.cuda.empty_cache()
        except Exception:  # noqa: BLE001
            pass
