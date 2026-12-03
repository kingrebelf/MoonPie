"""Wan 2.2 VACE-Fun A14B on one V100, a pair or four: the model side of the Moon-Pie video worker.

Ported from ai3d/video/video_worker.py (887 lines). Same recipe, same numbers, same stage-time names.

Two GPUs: rank 0 (the HTTP worker process, primary GPU) starts rank 1 on the partner GPU. Every denoising step is
split across both with Ulysses context parallelism (diffusers enable_parallelism, attention all-to-all over NCCL);
measured 1.7-1.8x per step on these cards, bit-identical to one GPU. Rank 0 alone runs the text encoder and every VAE
encode and broadcasts the results, so both ranks see identical inputs; rank 1 stops at the latents (no decode). Both
experts live once in shared memory (/dev/shm, unlinked once both ranks map it) that each rank page-locks, so two
ranks need no more host RAM than one.

V100 (sm_70) notes: no bf16 / fp8 tensor cores and no FlashAttention. Each 17B-parameter expert is ~35 GB in fp16,
more than one card, so weights are STORED in fp8 (layerwise casting) and COMPUTED in fp16. Only one expert is on
the GPU at a time (Resident: pinned host copies, swapped in at PCIe speed); the text encoder runs in fp32 to avoid
UMT5 fp16 overflow and takes its turn on the GPU the same way.

More than two GPUs (2026-12): the same protocol with N ranks (rank 0 starts ranks 1..N-1). Nothing changes for a pair:
the messages, their order and the context-parallel settings of two ranks are exactly what they were. With four ranks
the patch tokens of some shapes do not divide by four (544x720 with an odd number of latent frames); for those jobs
only, every rank switches the shared ContextParallelConfig to diffusers' "Ulysses anything" path (uneven shards).

torch and diffusers are imported lazily (inside load / the job functions): importing this module is cheap.
"""
from __future__ import annotations

import datetime
import gc
import json
import logging
import math
import os
import signal
import struct
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))

from moonpie_worker import sysutil  # noqa: E402

log = logging.getLogger("moonpie.worker.video")

from moonpie_worker.paths import resolve_roots  # noqa: E402

_ROOTS = resolve_roots()
ROOT = _ROOTS["MOONPIE_RUNTIME"]
# Runtime set on the healthy root disk: configs, tokenizer, text encoder, VAE, and the fused fp8 experts.
MODEL_DIR = Path(os.environ.get("VIDEO_MODEL_DIR", f"{ROOT}/models/wan22-vace-fun-a14b-runtime"))
CACHE_DIR = Path(os.environ.get("VIDEO_FP8_CACHE", f"{ROOT}/models/video-fp8-cache"))
# Full-precision originals may live on a slow disk (MOONPIE_VIDEO_SOURCE). They are read only to
# (re)build the fp8 cache, one file at a time, sequentially.
SOURCE_DIR = Path(os.environ.get("VIDEO_SOURCE_DIR", f"{_ROOTS['MOONPIE_VIDEO_SOURCE']}/wan22-vace-fun-a14b"))
LORA_DIR = Path(os.environ.get("VIDEO_LORA_DIR",
                               f"{_ROOTS['MOONPIE_VIDEO_SOURCE']}/wan22-lightning/Wan2.2-T2V-A14B-4steps-lora-rank64-Seko-V1.1"))
# Blank-guide encodes also persist on disk (~8 MB each), so a freshly started worker skips them too.
ENCODE_DIR = Path(os.environ.get("VIDEO_ENCODE_CACHE", f"{ROOT}/models/video-encode-cache"))
STORAGE = os.environ.get("VIDEO_WEIGHT_STORAGE", "fp8")  # fp8 | fp16
FPS = 16  # Wan 2.2 A14B native frame rate
# Never "ai3d-video-": those files belong to the live legacy worker and its pool deletes them by that prefix.
SHM_PREFIX = "moonpie-video-"

NAN_MESSAGE = "The model produced invalid frames (NaN). Try another seed or shorter clip."
OOM_MESSAGE = "The GPU ran out of memory for this size/length. Try 480p or a shorter clip."

state: dict[str, Any] = {"state": "unloaded", "error": None, "pipe": None, "loaded_at": None, "lora": False,
                         "stage": None, "shared_mib": 0, "resident": None}
run_lock = threading.Lock()

# GPUs of this worker, physical ids; the first is rank 0 (the process the scheduler started).
GPUS: list[str] = ["0"]
WORLD = 1
RANK = 0
# Pair mode: the torch.distributed rendezvous is a FileStore in a 0700 directory rank 0 creates (no listening TCP
# store), and gloo / NCCL bind their own sockets to loopback (LOOPBACK_IFNAME). SEC-15.
RENDEZVOUS = ""
LOOPBACK_IFNAME = "lo"
SHM_TAG = str(os.getpid())
DIST: dict[str, Any] = {"gloo": None}


class JobCancelled(Exception):
    """The job was stopped at a denoising-step boundary (or before the export); nothing was decoded."""


class ModelFailure(RuntimeError):
    """A model-level failure with a message that is safe to show to the API client."""


def configure(rank: int, gpus: list[str], rendezvous: str = "", shm_tag: str | None = None) -> None:
    global RANK, GPUS, WORLD, RENDEZVOUS, SHM_TAG
    RANK = int(rank)
    GPUS = list(gpus) or ["0"]
    WORLD = len(GPUS)
    RENDEZVOUS = str(rendezvous or "")
    SHM_TAG = str(shm_tag or os.getpid())


def new_rendezvous() -> str:
    """A fresh FileStore path for one pair load: a new 0700 directory (only this user can create or read the file)."""
    import tempfile
    root = os.environ.get("XDG_RUNTIME_DIR") or None
    if root and not os.path.isdir(root):
        root = None
    return os.path.join(tempfile.mkdtemp(prefix="moonpie-video-rdv-", dir=root), "store")


def remove_rendezvous(path: str) -> None:
    """Remove a rendezvous made by new_rendezvous (the file, then its directory). Nothing else is touched."""
    if not path:
        return
    folder = os.path.dirname(path)
    if not os.path.basename(folder).startswith("moonpie-video-rdv-"):
        return
    try:
        os.unlink(path)
    except OSError:
        pass
    try:
        os.rmdir(folder)
    except OSError:
        pass


def loopback_env(env: dict[str, str] | None = None) -> dict[str, str]:
    """`env` (default: os.environ) with gloo's and NCCL's bootstrap sockets on loopback only."""
    out = dict(os.environ if env is None else env)
    out["GLOO_SOCKET_IFNAME"] = LOOPBACK_IFNAME
    out["NCCL_SOCKET_IFNAME"] = LOOPBACK_IFNAME
    return out


def preread(folder: Path) -> None:
    """Pull files into the page cache with one sequential stream, so later mmap faults never hit the disk."""
    for f in sorted(folder.glob("*.safetensors")):
        with open(f, "rb", buffering=0) as fh:
            while fh.read(16 << 20):
                pass


# ------------------------------------------------------------------------------------------------ install check
def _shards(folder: Path, index: str) -> list[Path]:
    try:
        return [folder / s for s in sorted(set(json.loads((folder / index).read_text(encoding="utf-8"))["weight_map"].values()))]
    except (OSError, ValueError, KeyError):
        return [folder / index]


def install_state() -> dict[str, Any]:
    """Are all weight files present? (video_api.install_state; jobs were refused with 503 until they were.)"""
    need: list[Path] = [MODEL_DIR / "model_index.json", MODEL_DIR / "vae" / "diffusion_pytorch_model.safetensors"]
    need += _shards(MODEL_DIR / "text_encoder", "model.safetensors.index.json")
    for sub in ("transformer", "transformer_2"):
        cache = CACHE_DIR / f"{sub}-lightning-fp8.safetensors"
        if not cache.is_file():  # no fp8 cache yet: the worker builds it from the originals + Lightning LoRA
            need += _shards(SOURCE_DIR / sub, "diffusion_pytorch_model.safetensors.index.json")
            need += [LORA_DIR / ("high_noise_model.safetensors" if sub == "transformer" else "low_noise_model.safetensors")]
    missing = [str(p) for p in need if not (p.is_file() and p.stat().st_size > 0)]
    present = len(need) - len(missing)
    return {"installed": present == len(need), "files_present": present, "files_needed": len(need), "missing": missing}


# ------------------------------------------------------------------------------------------------ context parallel
def _cp_plan(n_vace: int) -> dict:
    """Context-parallel plan for WanVACETransformer3DModel (diffusers ships one only for the plain Wan model).

    The VACE blocks run first on the full patch tokens and the control tokens, so both are split at vace_blocks.0;
    the main blocks get the full tokens again, split at blocks.0; the control hints come from the same split, so
    they line up with the main blocks' shards. Verified on V100s: max abs diff 0.0 against one GPU."""
    from diffusers.models._modeling_parallel import ContextParallelInput, ContextParallelOutput
    split = ContextParallelInput(split_dim=1, expected_dims=3, split_output=False)
    plan = {
        "rope": {0: ContextParallelInput(split_dim=1, expected_dims=4, split_output=True),
                 1: ContextParallelInput(split_dim=1, expected_dims=4, split_output=True)},
        "vace_blocks.0": {"hidden_states": split, "control_hidden_states": split},
        "blocks.0": {"hidden_states": split},
        "proj_out": ContextParallelOutput(gather_dim=1, expected_dims=3),
    }
    for i in range(1, n_vace):
        plan[f"vace_blocks.{i}"] = {"hidden_states": split}
    return plan


# Control messages between the ranks (job dicts, tensor shapes, flags, stage names) are JSON, never pickle: a peer
# that could write into the process group could otherwise run code in the other rank (SEC-15).
MAX_CONTROL_BYTES = 1 << 20


def encode_control(obj: Any) -> bytes:
    """JSON bytes of a control message. Raises TypeError/ValueError for anything JSON cannot carry exactly."""
    data = json.dumps(obj, separators=(",", ":"), allow_nan=False).encode("utf-8")
    if len(data) > MAX_CONTROL_BYTES:
        raise ValueError(f"control message of {len(data)} bytes is over {MAX_CONTROL_BYTES}")
    return data


def decode_control(data: bytes) -> Any:
    """The message encode_control made. Raises ValueError for anything else (a pickle included)."""
    if len(data) > MAX_CONTROL_BYTES:
        raise ValueError("control message too large")
    return json.loads(bytes(data).decode("utf-8"))


def _bcast_obj(obj=None, src: int = 0):
    """Rank `src` (rank 0 unless said) sends `obj` (JSON) to every rank over the gloo group: its length, then its
    bytes as a uint8 tensor."""
    import torch
    import torch.distributed as dist
    group = DIST["gloo"]
    data = encode_control(obj) if RANK == src else b""
    size = torch.tensor([len(data)], dtype=torch.int64)
    dist.broadcast(size, src=src, group=group)
    n = int(size.item())
    if n <= 0 or n > MAX_CONTROL_BYTES:
        raise ValueError(f"control message of {n} bytes refused")
    buf = torch.frombuffer(bytearray(data), dtype=torch.uint8) if RANK == src else torch.empty(n, dtype=torch.uint8)
    dist.broadcast(buf, src=src, group=group)
    return decode_control(buf.numpy().tobytes()) if RANK != src else obj


def pin_gate(rank: int, bcast=None) -> None:
    """Called by rank `rank` (> 0) between mapping a staged file and page-locking it: wait until every lower rank has
    locked it. Rank r announces its own lock with a "pinned" message it sends itself, so the locks happen strictly
    one after the other (rank 0, 1, 2 ...). For a pair this is the one "pinned" message from rank 0, as before."""
    bcast = bcast or _bcast_obj
    for src in range(rank):
        bcast("pinned", src=src)


def pin_done(rank: int, world: int, bcast=None) -> None:
    """After rank `rank` locked the file: tell the next rank (if there is one), then follow the remaining turns."""
    bcast = bcast or _bcast_obj
    for src in range(rank, world - 1):
        bcast("pinned", src=src)


def token_count(job: dict[str, Any]) -> int:
    """Patch tokens of one transformer pass: (latent frames + one per reference picture) x (H/16) x (W/16)."""
    latent_frames = (int(job["num_frames"]) - 1) // 4 + 1 + len(job.get("references") or [])
    return latent_frames * (int(job["height"]) // 16) * (int(job["width"]) // 16)


def cp_settings(world: int, mode: str | None = None) -> dict[str, int]:
    """ContextParallelConfig arguments for `world` ranks. `mode` (env VIDEO_CP_MODE): `ulysses` (default; attention
    all-to-all, what the pair has always used), `ring` (ring attention: less memory, more round trips) or `hybrid`
    (ring 2 x ulysses world/2; four ranks or more)."""
    mode = (mode if mode is not None else os.environ.get("VIDEO_CP_MODE", "ulysses")).strip().lower() or "ulysses"
    if world < 2:
        raise ValueError("context parallelism needs at least two ranks")
    if mode == "ulysses":
        return {"ulysses_degree": world}
    if mode == "ring":
        return {"ring_degree": world}
    if mode == "hybrid":
        if world < 4 or world % 2:
            raise ValueError("VIDEO_CP_MODE=hybrid needs an even number of ranks, four or more")
        return {"ring_degree": 2, "ulysses_degree": world // 2}
    raise ValueError(f"VIDEO_CP_MODE must be ulysses, ring or hybrid, not {mode!r}")


def cp_uneven(job: dict[str, Any], world: int) -> bool:
    """True when this job's tokens cannot be cut into `world` equal shards (never the case for two ranks: every
    supported size has an even number of patches per frame)."""
    return world > 1 and token_count(job) % world != 0


def apply_cp_job(job: dict[str, Any], world: int | None = None, configs: list | None = None) -> bool:
    """Before a job, on every rank: pick the equal-shard path or (uneven token count) the "anything" path. Every rank
    computes the same answer from the job itself. Returns whether the uneven path is on. A pair never takes it."""
    world = WORLD if world is None else world
    uneven = cp_uneven(job, world)
    policy = os.environ.get("VIDEO_CP_UNEVEN", "auto").strip().lower()
    if uneven and policy == "refuse":
        raise ModelFailure(f"This size and length cannot be split evenly over {world} GPUs "
                           f"({token_count(job)} tokens). Try 16:9, 9:16 or 1:1, or another length.")
    anything = bool(uneven or (policy == "always" and world > 2))
    for cfg in (state.get("cp_configs") or []) if configs is None else configs:
        ring = getattr(cfg, "ring_degree", 1) or 1
        uly = getattr(cfg, "ulysses_degree", 1) or 1
        cfg.ulysses_anything = anything and uly > 1 and ring == 1
        cfg.ring_anything = anything and ring > 1 and uly == 1
        if anything and ring > 1 and uly > 1:
            raise ModelFailure(f"This size and length cannot be split evenly over {world} GPUs in hybrid mode "
                               f"({token_count(job)} tokens). Try 16:9, 9:16 or 1:1.")
    return anything


def _bcast_tensor(t=None):
    """Rank 0 sends a CUDA tensor (shape/dtype over gloo, data over NCCL); other ranks get a copy on their GPU."""
    import torch
    import torch.distributed as dist
    meta = _bcast_obj(None if t is None else [list(t.shape), str(t.dtype).replace("torch.", "")])
    if meta is None:
        return None
    if RANK == 0:
        t = t.contiguous()
    else:
        t = torch.empty(meta[0], dtype=getattr(torch, meta[1]), device="cuda")
    dist.broadcast(t, src=0)
    return t


CANCEL = {"now": False}  # set when the running job was cancelled: skip its remaining steps and the decode


def _step_stop(_pipe, flag: bool) -> None:
    """Agree on stopping at this step boundary (rank 0 decides) so every rank skips the same remaining steps."""
    if WORLD > 1:
        flag = bool(_bcast_obj(flag if RANK == 0 else None))
    if flag:
        CANCEL["now"] = True
        _pipe._interrupt = True


def _rank1_step(_pipe, _i, _t, kwargs):
    _step_stop(_pipe, False)
    return kwargs


class _Encoded:
    """Stand-in for a VAE encoder output on rank 1 (diffusers only calls .latent_dist.mode() with argmax)."""

    def __init__(self, mean):
        self.latent_dist = self
        self._mean = mean

    def mode(self):
        return self._mean


# ------------------------------------------------------------------------------------------------ timing
TIMES: list | None = None  # per-job stage timeline, filled while a job runs (one job at a time: run_lock)
TIME_SINK: Callable[[str, float], None] | None = None  # the running job's ctx.add_timing


def timed(name: str, seconds: float) -> None:
    if TIMES is not None:
        TIMES.append([name, round(seconds, 2)])
        if TIME_SINK is not None:
            try:
                TIME_SINK(name, seconds)
            except Exception:  # noqa: BLE001 - timing must never break a job
                pass


# Untiled VAE peak memory for an 81-frame 480x832 clip, measured on a V100 (fp32): decode ~9.0 GB, encode ~6.6 GB.
# Untiled is ~25% faster than 256-px tiles (decode 51 -> 37 s, encode 31 -> 25 s) and has no tile seams.
VAE_UNTILED_MIB = {"decode": 9000, "encode": 6600}
VAE_REF_VOXELS = 81 * 480 * 832
encode_cache: dict = {}


def _instrument(torch_mod, te, vae, res=None) -> None:
    """Time the text encoder and the VAE (GPU-synchronised) so each job records where its time went.

    The VAE runs after the big model (text encoder or expert) is evicted from the GPU, which is free: the next stage
    swaps anyway. With the room that frees it runs untiled when it fits. Encodes of a constant video (text-only jobs
    encode a blank grey guide twice) depend only on shape and value, so they are cached."""
    starts: dict[int, float] = {}

    def pre(m, _a):
        torch_mod.cuda.synchronize()
        starts[id(m)] = time.time()

    def post(m, _a, _o):
        torch_mod.cuda.synchronize()
        timed(f"run {type(m).__name__}", time.time() - starts.pop(id(m), time.time()))

    if te is not None:
        te.register_forward_pre_hook(pre)  # registered after Resident's hook, so the swap is not counted here
        te.register_forward_hook(post)
    for name in ("encode", "decode"):
        fn = getattr(vae, name)

        def wrapped(*a, _fn=fn, _name=name, **k):
            if _name == "decode" and CANCEL["now"]:
                z = a[0] if a else next(iter(k.values()))
                frames = (z.shape[2] - 1) * 4 + 1
                blank = torch_mod.zeros(z.shape[0], 3, frames, z.shape[3] * 8, z.shape[4] * 8, device=z.device)
                return (blank,) if k.get("return_dict") is False else type("D", (), {"sample": blank})()
            if WORLD > 1 and RANK != 0 and _name == "encode":
                return _Encoded(_bcast_tensor())  # identical conditioning on every rank
            out = _vae_call(a, k, _fn, _name)
            if WORLD > 1 and _name == "encode":
                _bcast_tensor(out.latent_dist.mode())
            return out

        def _vae_call(a, k, _fn, _name):
            x = a[0] if a else next(iter(k.values()))
            key = None
            disk = None
            if _name == "encode" and x.numel() and bool(x.amin() == x.amax()):
                key = (tuple(x.shape), str(x.dtype), float(x.reshape(-1)[0]))
                if key in encode_cache:
                    timed("vae encode (cached blank)", 0.0)
                    return encode_cache[key]
                disk = ENCODE_DIR / ("blank-" + "x".join(map(str, key[0])) + f"-{key[1].split('.')[-1]}-{key[2]:.6f}.pt")
                if disk.is_file():
                    try:
                        out = _Encoded(torch_mod.load(disk, map_location="cuda"))
                        encode_cache[key] = out
                        timed("vae encode (cached blank, disk)", 0.0)
                        return out
                    except Exception:  # noqa: BLE001 - a bad file is just recomputed
                        log.exception("ignoring the encode cache file %s", disk)
            if res is not None:
                res.evict()
            # frames x height x width of the pixel video (encode input) or of the latents scaled back up (decode)
            shp = x.shape
            vox = shp[2] * shp[3] * shp[4] * (1 if _name == "encode" else 4 * 8 * 8)
            need = VAE_UNTILED_MIB[_name] * vox / VAE_REF_VOXELS + 1500
            free = torch_mod.cuda.mem_get_info()[0] / 2**20
            tiled = free < need
            if tiled:
                vae.enable_tiling()
            else:
                vae.disable_tiling()
            torch_mod.cuda.synchronize()
            t = time.time()
            out = _fn(*a, **k)
            torch_mod.cuda.synchronize()
            timed(f"vae {_name}{' (tiled)' if tiled else ''}", time.time() - t)
            if key is not None:
                if len(encode_cache) >= 8:
                    encode_cache.pop(next(iter(encode_cache)))
                encode_cache[key] = out
                try:
                    ENCODE_DIR.mkdir(parents=True, exist_ok=True)
                    tmp = disk.with_suffix(f".{os.getpid()}.tmp")
                    torch_mod.save(out.latent_dist.mode().detach().cpu(), tmp)
                    tmp.replace(disk)
                except Exception:  # noqa: BLE001 - optimisation only
                    log.exception("could not save the encode cache")
            return out
        setattr(vae, name, wrapped)


def _instrument_rank(vae) -> None:
    """Rank 1 never runs the VAE: every encode is rank 0's result, broadcast."""
    vae.encode = lambda *a, **k: _Encoded(_bcast_tensor())


# ------------------------------------------------------------------------------------------------ model
class Resident:
    """Keeps exactly one big model (text encoder or one expert) on the GPU.

    Every parameter and buffer has a pinned (page-locked) host copy. Making a model resident copies it to the GPU at
    full PCIe speed (~9 GB/s on these cards, so ~2 s for a 17.6 GB fp8 expert); evicting one just points its tensors
    back at the pinned copies, because inference never changes the weights, so nothing is copied back. diffusers'
    model CPU offload instead re-allocated pageable host memory on every swap and ran at ~0.4 GB/s here.
    """

    def __init__(self, torch_mod):
        self.torch = torch_mod
        self.entries: dict[int, list] = {}
        self.current = None
        self.blocks: list = []
        self.maps: list = []  # keep the mmaps alive as long as their tensors
        self.swaps = 0
        self.swap_seconds = 0.0

    def add(self, model) -> None:
        # One exact-size host block per model, page-locked with cudaHostRegister. (tensor.pin_memory() goes through
        # PyTorch's caching host allocator, which rounds every buffer up to a power of two: measured ~2x the RAM.)
        torch = self.torch
        seen: set[int] = set()
        items = []
        for mod in model.modules():
            for kind, table in (("p", mod._parameters), ("b", mod._buffers)):
                for key, t in list(table.items()):
                    if t is None or id(t) in seen:  # tied weights: one copy, one entry
                        continue
                    seen.add(id(t))
                    items.append((kind, mod, key, t))
        align = 256
        sizes = [((t.data if k == "p" else t).nbytes + align - 1) // align * align for k, _m, _key, t in items]
        total = sum(sizes)
        # Private anonymous mmap marked MADV_DONTFORK. Linux copies DMA-pinned private pages eagerly on fork(), so
        # without this every subprocess (ffmpeg for the mp4) briefly duplicated all ~55 GB of pinned weights and
        # the host ran out of RAM (02:12 on 2026-11-07, OOM killed FLUX). The page-aligned mmap also suits madvise.
        mm = sysutil.anonymous_dontfork_map(total)
        block = torch.frombuffer(mm, dtype=torch.uint8)
        self.maps.append(mm)
        self.blocks.append(block)
        entries = []
        off = 0
        for (kind, mod, key, t), size in zip(items, sizes):
            src = (t.data if kind == "p" else t).detach()
            host = block[off:off + src.nbytes].view(src.dtype).view(src.shape)
            host.copy_(src)
            off += size
            if kind == "p":
                t.data = host
            else:
                mod._buffers[key] = host
            entries.append((kind, mod, key, host))
        # Register only after the copy: the block's pages fill in as each original tensor is released, so peak RAM
        # stays near one copy of the model instead of two.
        sysutil.cuda_host_register(torch, block.data_ptr(), total)
        self.entries[id(model)] = entries
        log.info("pinned %s: %d MiB", type(model).__name__, total >> 20)
        model.register_forward_pre_hook(self._pre_hook, with_kwargs=True)
        gc.collect()

    def add_pinned(self, model) -> None:
        """A model whose weights are already page-locked views (shared expert memory): just track and hook it."""
        seen: set[int] = set()
        entries = []
        for mod in model.modules():
            for kind, table in (("p", mod._parameters), ("b", mod._buffers)):
                for key, t in list(table.items()):
                    if t is None or id(t) in seen:
                        continue
                    seen.add(id(t))
                    entries.append((kind, mod, key, t.data if kind == "p" else t))
        self.entries[id(model)] = entries
        model.register_forward_pre_hook(self._pre_hook, with_kwargs=True)

    def _to_gpu(self, x):
        if isinstance(x, self.torch.Tensor):
            return x.to("cuda", non_blocking=True) if x.device.type == "cpu" else x
        if isinstance(x, (list, tuple)):
            return type(x)(self._to_gpu(v) for v in x)
        if isinstance(x, dict):
            return {k: self._to_gpu(v) for k, v in x.items()}
        return x

    def _pre_hook(self, model, args, kwargs):
        # Callers may read model.device while the model is parked (e.g. diffusers sends the T5 token ids there),
        # so inputs can arrive on the CPU: move them along with the model.
        self.ensure(model)
        return self._to_gpu(args), self._to_gpu(kwargs)

    def _point(self, model, to_gpu: bool) -> None:
        for kind, mod, key, host in self.entries[id(model)]:
            t = host.to("cuda", non_blocking=True) if to_gpu else host
            if kind == "p":
                mod._parameters[key].data = t
            else:
                mod._buffers[key] = t

    def evict(self) -> None:
        """Take the resident model off the GPU (its weights stay pinned in RAM; nothing is copied back)."""
        if self.current is not None:
            self._point(self.current, False)
            self.current = None
            self.torch.cuda.empty_cache()

    def ensure(self, model) -> None:
        if self.current is model:
            return
        t0 = time.time()
        if self.current is not None:
            self._point(self.current, False)
            self.current = None
            self.torch.cuda.empty_cache()
        self._point(model, True)
        self.torch.cuda.synchronize()
        self.current = model
        self.swaps += 1
        self.swap_seconds += time.time() - t0
        timed(f"swap in {type(model).__name__}", time.time() - t0)
        log.info("made %s resident in %.1fs", type(model).__name__, time.time() - t0)


ST_DTYPES = {"F8_E4M3": "float8_e4m3fn", "F16": "float16", "F32": "float32", "BF16": "bfloat16", "I64": "int64"}


def _shm_file(sub: str) -> str:
    return f"{SHM_PREFIX}{SHM_TAG}-{sub}.safetensors"


def _shm_name(sub: str) -> Path:
    return sysutil.SHM_DIR / _shm_file(sub)


def cleanup_own_shm() -> list[str]:
    """Do not leave a 17 GB staged expert in /dev/shm after a failed load (tmpfs RAM the kernel cannot reclaim)."""
    return sysutil.cleanup_shm(f"{SHM_PREFIX}{SHM_TAG}-")


def clear_stale_shm() -> list[str]:
    """Only one Moon-Pie video worker exists at a time, so any staged expert file left in /dev/shm is from a worker
    that died mid-load (up to ~34 GB): remove it before staging new ones. The legacy worker's files are not touched."""
    return sysutil.cleanup_shm(SHM_PREFIX)


def _map_shared(torch, path: Path, keep: list, gate=None) -> tuple[dict, int]:
    """Map a staged safetensors file MAP_SHARED, page-lock it, and return tensors that are views into it.
    gate() is called between mapping and page-locking (rank 1 waits there until rank 0 has locked the file)."""
    mm, size = sysutil.shared_dontfork_map(path)
    buf = torch.frombuffer(mm, dtype=torch.uint8)
    keep.extend([mm, buf])
    if gate is not None:
        gate()
    # The driver pins with FOLL_LONGTERM, so the kernel first migrates every page that sits in a CMA pageblock
    # (this host has ~20 GB of them; ~0.6 GB of a 17 GB tmpfs file lands there). That migration fails, and the
    # whole registration with it, while anything else holds a reference on those pages: 3 tries, 2 s apart.
    sysutil.cuda_host_register(torch, buf.data_ptr(), size, attempts=3, delay_s=2.0)
    (n,) = struct.unpack("<Q", mm[:8])
    header = json.loads(mm[8:8 + n])
    base = 8 + n
    tensors = {}
    for name, info in header.items():
        if name == "__metadata__":
            continue
        dtype = getattr(torch, ST_DTYPES[info["dtype"]])
        a, b = info["data_offsets"]
        raw = buf[base + a:base + b]
        item = torch.empty((), dtype=dtype).element_size()
        if (base + a) % item:  # misaligned for this dtype (rare, tiny): its own pageable copy
            raw = raw.clone()
        tensors[name] = raw.view(dtype).view(info["shape"])
    return tensors, size


def _init_dist() -> None:
    import torch
    import torch.distributed as dist
    if not RENDEZVOUS:
        raise RuntimeError("pair mode needs a rendezvous file (rank 0 makes one per load)")
    for name in ("GLOO_SOCKET_IFNAME", "NCCL_SOCKET_IFNAME"):  # bootstrap and data sockets on loopback only
        os.environ[name] = LOOPBACK_IFNAME
    dist.init_process_group("nccl", rank=RANK, world_size=WORLD, init_method=f"file://{RENDEZVOUS}",
                            timeout=datetime.timedelta(minutes=10), device_id=torch.device("cuda:0"))
    # Control messages (jobs, shapes) go over gloo; rank 1 waits on it between jobs, so it may idle for days.
    DIST["gloo"] = dist.new_group(backend="gloo", timeout=datetime.timedelta(days=30))


def load(report: Callable[..., None] | None = None) -> None:
    """Load the model on this rank. Raises on failure (the caller cleans /dev/shm and stops the other rank)."""
    def stage(text: str, progress: float | None = None) -> None:
        state["stage"] = text
        log.info("load: %s", text)
        if report is not None:
            report(text, progress)

    t0 = time.time()
    state.update(state="loading", error=None)
    os.environ.setdefault("TORCHDYNAMO_DISABLE", "1")
    os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")
    import torch
    from diffusers import AutoencoderKLWan, UniPCMultistepScheduler, WanVACEPipeline, WanVACETransformer3DModel
    from transformers import UMT5EncoderModel
    torch.backends.cuda.matmul.allow_tf32 = False  # no TF32 on Volta anyway
    # Memory-efficient SDPA is the long-sequence kernel that exists on sm_70; never fall back to math.
    torch.backends.cuda.enable_flash_sdp(False)
    torch.backends.cuda.enable_mem_efficient_sdp(True)
    torch.backends.cuda.enable_math_sdp(False)

    te_dtype = torch.float16 if os.environ.get("VIDEO_TE_DTYPE", "fp32") == "fp16" else torch.float32
    lightning = LORA_DIR.is_dir() and os.environ.get("VIDEO_LIGHTNING", "1") == "1"
    if not lightning and STORAGE == "fp8" and os.environ.get("VIDEO_LIGHTNING", "1") == "1" \
            and all((CACHE_DIR / f"{s}-lightning-fp8.safetensors").is_file() for s in ("transformer", "transformer_2")):
        # The LoRA folder is only needed to BUILD the cache. With the fused cache files present the model is the
        # Lightning one even when the HDD volume with the originals is not mounted.
        lightning = True
    scheduler = UniPCMultistepScheduler.from_pretrained(MODEL_DIR, subfolder="scheduler")
    experts = []
    if WORLD > 1:
        stage(f"connecting {WORLD} GPUs ({', '.join(GPUS)})", 0.02)
        _init_dist()
    shared_keep: list = []
    state["cp_configs"] = []
    state["shared_mib"] = 0
    state["shared_keep"] = shared_keep
    for n, (sub, lora) in enumerate((("transformer", "high_noise_model.safetensors"),
                                     ("transformer_2", "low_noise_model.safetensors"))):
        cache = CACHE_DIR / f"{sub}-{'lightning' if lightning else 'base'}-{STORAGE}.safetensors"
        if STORAGE == "fp8" and not cache.is_file() and RANK == 0:
            _build_fp8_cache(torch, sub, lora, cache, lightning, scheduler, stage)
        if RANK == 0 and not cache.is_file():
            raise FileNotFoundError(f"Expert weights not found: {cache} (only fp8 storage can be built automatically)")
        # Shared fast path: the fused fp8 expert (~17 GB) staged once in /dev/shm and mapped by every rank.
        if RANK == 0:
            stage(f"staging {sub} in shared RAM", 0.05 + 0.4 * n)
            sysutil.stage_file_to_shm(cache, _shm_file(sub))
        if WORLD > 1:
            _bcast_obj("staged")
        path = _shm_name(sub)
        stage(f"pinning {sub}", 0.25 + 0.4 * n)
        # One rank at a time (fix 2026-11-21): two ranks page-locking the same file at once made every load
        # fail, because each rank's temporary page references break the other's CMA page migration. Rank 0
        # locks first (its pin moves the pages out of CMA for good); rank 1 maps at once (so the file stays
        # alive) but locks only after rank 0's "pinned" message, when no page needs migrating any more.
        # More than two ranks: still one at a time, in rank order (pin_gate / pin_done).
        gate = (lambda: pin_gate(RANK)) if (WORLD > 1 and RANK != 0) else None
        weights, size = _map_shared(torch, path, shared_keep, gate)
        if WORLD > 1:
            pin_done(RANK, WORLD)
        if WORLD > 1:
            _bcast_obj("mapped")
        if RANK == 0:
            path.unlink(missing_ok=True)  # freed automatically once every rank has exited
        state["shared_mib"] += size >> 20
        from accelerate import init_empty_weights
        with init_empty_weights():
            tr = WanVACETransformer3DModel.from_config(WanVACETransformer3DModel.load_config(MODEL_DIR, subfolder=sub))
        tr.load_state_dict(weights, strict=True, assign=True)
        tr.eval()
        tr.enable_layerwise_casting(storage_dtype=torch.float8_e4m3fn, compute_dtype=torch.float16)
        if WORLD > 1:
            from diffusers import ContextParallelConfig
            cp_config = ContextParallelConfig(**cp_settings(WORLD))
            tr.enable_parallelism(config=cp_config, cp_plan=_cp_plan(len(tr.config.vace_layers)))
            state["cp_configs"].append(cp_config)
        experts.append(tr)
        del weights
        gc.collect()
    state["lora"] = lightning
    stage("loading text encoder and VAE", 0.85)
    te = None
    if RANK == 0:
        te = UMT5EncoderModel.from_pretrained(MODEL_DIR, subfolder="text_encoder", torch_dtype=te_dtype)
    vae = AutoencoderKLWan.from_pretrained(MODEL_DIR, subfolder="vae", torch_dtype=torch.float32)

    class _Pipe(WanVACEPipeline):  # models move themselves (Resident); all compute happens on the GPU
        @property
        def _execution_device(self):
            return torch.device("cuda")

    extra = {} if RANK == 0 else {"tokenizer": None}
    pipe = _Pipe.from_pretrained(MODEL_DIR, transformer=experts[0], transformer_2=experts[1],
                                 text_encoder=te, vae=vae, torch_dtype=torch.float16, **extra)
    pipe.scheduler = UniPCMultistepScheduler.from_config(pipe.scheduler.config, flow_shift=5.0)
    stage("pinning the text encoder", 0.92)
    res = Resident(torch)
    state["resident"] = res
    if te is not None:
        res.add(te)
    for m in experts:
        res.add_pinned(m)
    if RANK == 0:
        vae.to("cuda")  # small (~0.5 GB): stays on the GPU
        pipe.vae.enable_tiling()
        _instrument(torch, te, vae, res)
    else:
        _instrument_rank(vae)
    gc.collect()
    if WORLD > 1:
        _bcast_obj("ready")  # rank 0 reports ready only when every rank is
    state.update(pipe=pipe, state="ready", stage="ready", loaded_at=time.time(), load_seconds=round(time.time() - t0, 1))
    log.info("Wan 2.2 VACE-Fun A14B ready in %.0fs on GPU %s (rank %d of %d, storage=%s, lightning=%s)",
             time.time() - t0, ",".join(GPUS), RANK, WORLD, STORAGE, state["lora"])


def _build_fp8_cache(torch, sub, lora, cache, lightning, scheduler, stage) -> None:
    """One-time: fuse the Lightning LoRA into the fp16 original, cast to fp8 storage and save the cache file."""
    from diffusers import WanVACEPipeline, WanVACETransformer3DModel
    from safetensors.torch import save_file
    stage(f"reading {sub} originals (one-time fp8 cache build)")
    preread(SOURCE_DIR / sub)
    tr = WanVACETransformer3DModel.from_pretrained(SOURCE_DIR, subfolder=sub, torch_dtype=torch.float16)
    if lightning:
        preread(LORA_DIR)
        tmp = WanVACEPipeline(tokenizer=None, text_encoder=None, vae=None, scheduler=scheduler, transformer=tr)
        tmp.load_lora_weights(str(LORA_DIR), weight_name=lora, adapter_name="lightning")
        tmp.fuse_lora(components=["transformer"], lora_scale=1.0)
        tmp.unload_lora_weights()
        del tmp
    tr.enable_layerwise_casting(storage_dtype=torch.float8_e4m3fn, compute_dtype=torch.float16)
    stage(f"saving {sub} fp8 cache")
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    tmp_path = cache.with_suffix(".tmp")
    save_file({k: v.contiguous() for k, v in tr.state_dict().items()}, str(tmp_path))
    tmp_path.replace(cache)
    del tr
    gc.collect()


def health() -> dict[str, Any]:
    """Model-specific /health fields. Never imports torch and never touches the GPU."""
    res = state.get("resident")
    current = getattr(res, "current", None)
    return {"state": state["state"], "stage": state.get("stage"), "error": state["error"],
            "storage": STORAGE, "lightning": state["lora"], "gpus": list(GPUS), "world": WORLD,
            "resident": type(current).__name__ if current is not None else None,
            "swaps": getattr(res, "swaps", 0), "swap_seconds": round(getattr(res, "swap_seconds", 0.0), 1),
            "pinned_mb": (sum(b.numel() for b in getattr(res, "blocks", [])) >> 20) + state.get("shared_mib", 0),
            "load_seconds": state.get("load_seconds"), "rendezvous": "file" if WORLD > 1 else None}


# ------------------------------------------------------------------------------------------------ conditioning
def _fit(img, width: int, height: int):
    """Cover-crop a PIL image to exactly width x height (keeps framing centred)."""
    from PIL import Image
    img = img.convert("RGB")
    scale = max(width / img.width, height / img.height)
    w, h = max(width, round(img.width * scale)), max(height, round(img.height * scale))
    img = img.resize((w, h), Image.LANCZOS)
    left, top = (w - width) // 2, (h - height) // 2
    return img.crop((left, top, left + width, top + height))


def _ref(img, width: int, height: int, background: str = "white"):
    """Reference images keep their whole content: letterbox onto a plain canvas instead of cropping."""
    from PIL import Image
    img = img.convert("RGBA")
    scale = min(width / img.width, height / img.height)
    img = img.resize((max(1, round(img.width * scale)), max(1, round(img.height * scale))), Image.LANCZOS)
    canvas = Image.new("RGBA", (width, height), (255, 255, 255, 255) if background == "white" else (0, 0, 0, 255))
    canvas.alpha_composite(img, ((width - img.width) // 2, (height - img.height) // 2))
    return canvas.convert("RGB")


def _exact(img, width: int, height: int):
    """A prepared control frame must already have the job's size; anything else is resized (never cropped)."""
    from PIL import Image
    return img if img.size == (width, height) else img.resize((width, height), Image.LANCZOS)


def build_inputs(job: dict[str, Any]):
    """Turn keyframes (frame index -> image path) into the VACE control video + mask.

    Frames that hold a given image get mask 0 (keep), every other frame is grey with mask 1 (generate). This is
    how VACE does first-frame, last-frame and any-frame-in-between conditioning with one model.
    """
    from PIL import Image
    width, height, frames = job["width"], job["height"], job["num_frames"]
    keys = {int(k): v for k, v in (job.get("keyframes") or {}).items()}
    refs = job.get("references") or []
    video = mask = None
    if keys:
        grey = Image.new("RGB", (width, height), (127, 127, 127))
        black = Image.new("L", (width, height), 0)
        white = Image.new("L", (width, height), 255)
        video = [grey] * frames
        mask = [white] * frames
        for index, path in keys.items():
            index = max(0, min(frames - 1, index))
            video[index] = _fit(Image.open(path), width, height)
            mask[index] = black
    control = job.get("control")
    if control:
        # A prepared control video: frame i is <video_dir>/<i:05d>.png (what VACE sees: kept pixels and the motion
        # guide) with <mask_dir>/<i:05d>.png (white = generate, black = keep). Made by recast_inputs.compose.
        video, mask = [], []
        for i in range(frames):
            video.append(_exact(Image.open(os.path.join(control["video_dir"], f"{i:05d}.png")).convert("RGB"), width, height))
            mask.append(_exact(Image.open(os.path.join(control["mask_dir"], f"{i:05d}.png")).convert("L"), width, height))
    reference_images = [_ref(Image.open(r["path"]), width, height) for r in refs] or None
    return video, mask, reference_images


# ------------------------------------------------------------------------------------------------ generation
def _generate(job: dict[str, Any], on_step, inputs=None):
    """The pipeline call, identical on every rank. Rank 0 encodes the prompt and broadcasts it."""
    import torch
    pipe = state["pipe"]
    video, mask, refs = inputs if inputs is not None else build_inputs(job)
    cfg = float(job["guidance"])
    if WORLD > 1:
        apply_cp_job(job)
    with torch.inference_mode():
        if RANK == 0:
            pe, ne = pipe.encode_prompt(prompt=job["prompt"], negative_prompt=job.get("negative_prompt") or None,
                                        do_classifier_free_guidance=cfg > 1, max_sequence_length=512,
                                        device=torch.device("cuda"))
        else:
            pe = ne = None
        if WORLD > 1:
            pe = _bcast_tensor(pe)
            ne = _bcast_tensor(ne if cfg > 1 else None)
        generator = torch.Generator(device="cpu").manual_seed(int(job["seed"]))
        return pipe(prompt_embeds=pe, negative_prompt_embeds=ne,
                    video=video, mask=mask, reference_images=refs,
                    height=job["height"], width=job["width"], num_frames=job["num_frames"],
                    num_inference_steps=int(job["steps"]), guidance_scale=cfg, guidance_scale_2=cfg,
                    conditioning_scale=float(job.get("conditioning_scale", 1.0)), generator=generator,
                    output_type="np" if RANK == 0 else "latent", callback_on_step_end=on_step)


def execute(job: dict[str, Any], files: dict[str, Path], cancelled: Callable[[], bool],
            on_stage: Callable[[str, float, dict], None], add_timing: Callable[[str, float], None] | None = None,
            before_start: Callable[[], None] | None = None) -> dict[str, Any]:
    """Run one job on rank 0 (and, in pair mode, on rank 1). The legacy run() without its job table.

    job: id, prompt, negative_prompt, width, height, num_frames, steps, guidance, conditioning_scale, seed,
    keyframes {frame index: png path}, references [{path, role}]. files: video, poster, last (output paths).
    Raises JobCancelled, ModelFailure, or whatever the pipeline raised. `started` in the result tells the caller
    whether the other rank was already involved (a failure after that leaves the pair out of step).
    """
    import torch
    from diffusers.utils import export_to_video
    global TIMES, TIME_SINK
    t0 = time.time()
    if state["state"] != "ready":
        raise RuntimeError(f"Video model is not available: {state['error'] or state['state']}")
    with run_lock:
        TIMES, TIME_SINK = [], add_timing
        try:
            tp = time.time()
            video, mask, refs = build_inputs(job)
            timed("build inputs", time.time() - tp)
            steps = int(job["steps"])
            last = [time.time()]

            def on_step(_pipe, i, _t, kwargs):
                _step_stop(_pipe, bool(cancelled()))
                torch.cuda.synchronize()
                now = time.time()
                # step 1 also contains everything before it (text encoder, VAE encode, first swap): listed separately
                timed(f"step {i + 1} (incl. swaps)" if i else "until end of step 1", now - last[0])
                last[0] = now
                on_stage(f"denoising step {i + 1} of {steps}", round(0.05 + 0.85 * (i + 1) / steps, 3),
                         {"step": i + 1, "steps": steps})
                return kwargs

            torch.cuda.reset_peak_memory_stats()
            if before_start is not None:
                before_start()  # last point where stopping costs nothing (the other rank has not been told yet)
            if WORLD > 1:
                _bcast_obj(dict(job))
            CANCEL["now"] = False
            result = _generate(job, on_step, (video, mask, refs))
            if CANCEL["now"] or cancelled():
                CANCEL["now"] = False
                log.info("job %s cancelled after %.0fs", job.get("id"), time.time() - t0)
                raise JobCancelled()
            frames = result.frames[0]
            if not math.isfinite(float(frames.mean())):
                raise ModelFailure(NAN_MESSAGE)
            on_stage("encoding video", 0.95, {})
            te0 = time.time()
            export_to_video(list(frames), str(files["video"]), fps=FPS, quality=8)
            timed("mp4 export", time.time() - te0)
            from PIL import Image
            import numpy as np
            Image.fromarray((np.clip(frames[0], 0, 1) * 255).astype("uint8")).save(files["poster"], quality=88)
            Image.fromarray((np.clip(frames[-1], 0, 1) * 255).astype("uint8")).save(files["last"])
            tail = max(0, min(int(job.get("tail") or 0), len(frames))) if files.get("tail_dir") else 0
            for n, frame in enumerate(frames[len(frames) - tail:] if tail else []):
                # lossless last frames: the next piece of a long recast keeps them as its first frames
                Image.fromarray((np.clip(frame, 0, 1) * 255).astype("uint8")).save(Path(files["tail_dir"]) / f"{n:02d}.png")
            peak = torch.cuda.max_memory_allocated() // 2**20
            timings = list(TIMES or [])
            log.info("job %s timings: %s", job.get("id"), timings)
            log.info("job %s done in %.0fs, peak %d MiB", job.get("id"), time.time() - t0, peak)
            return {"frames": len(frames), "fps": FPS, "duration": round(len(frames) / FPS, 2), "tail": tail,
                    "elapsed_seconds": round(time.time() - t0, 1), "peak_vram_mib": int(peak), "timings": timings}
        finally:
            TIMES, TIME_SINK = None, None
            try:
                torch.cuda.empty_cache()
            except Exception:  # noqa: BLE001
                pass


def write_stage_log(path: Path, job: dict[str, Any], result: dict[str, Any]) -> None:
    """One line per finished job, the format of the legacy state/video-stage-times.jsonl."""
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps({"t": round(time.time(), 1), "job": job.get("id"), "gpu": GPUS[0],
                                 "width": job["width"], "height": job["height"], "frames": result["frames"],
                                 "steps": int(job["steps"]), "elapsed": result["elapsed_seconds"],
                                 "timings": result["timings"]}) + chr(10))
    except OSError:
        log.exception("could not write the stage log")


# ------------------------------------------------------------------------------------------------ rank 1
def rank_main() -> None:
    """Ranks 1..N-1: load, then run every job rank 0 broadcasts until rank 0 goes away."""
    logging.basicConfig(level=logging.INFO, stream=sys.stderr,
                        format=f"%(asctime)s %(levelname)s [video rank {RANK}] %(message)s")
    parent = os.getppid()
    sysutil.die_with_parent(signal.SIGKILL)  # PR_SET_PDEATHSIG: die with rank 0
    if os.getppid() != parent or parent == 1:  # rank 0 went away before the prctl took effect
        os._exit(0)
    for sig in (signal.SIGINT, signal.SIGTERM):  # the scheduler stops the whole process group: leave at once
        signal.signal(sig, lambda *_a: os._exit(0))
    sysutil.set_oom_score_adj(1000)
    try:
        load()
    except BaseException:  # noqa: BLE001
        log.exception("rank %d load failed", RANK)
        os._exit(1)
    while True:
        job = _bcast_obj()
        try:
            CANCEL["now"] = False
            _generate(job, _rank1_step)
            CANCEL["now"] = False
        except Exception:  # noqa: BLE001
            log.exception("rank %d job %s failed", RANK, job.get("id"))
            os._exit(1)
