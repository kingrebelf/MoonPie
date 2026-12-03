"""LoRA adapters from outside and adapters combined: the `adapter_import` and `adapter_mix` ops, and the adapter GGUF
conversion the `export` op uses (`convert_lora_to_gguf.py`).

An adapter is a folder with `adapter_config.json` (PEFT, `peft_type` LORA, naming its base) and
`adapter_model.safetensors`, plus optional tokenizer files. Pickled weights (`adapter_model.bin`, `.pt`, `.pkl`) are
never loaded: unpickling runs code. Everything that arrives from outside goes through `check_adapter_dir` before a job
says it succeeded.
"""
from __future__ import annotations

import json
import re
import shutil
import stat
import struct
import time
import zipfile
from pathlib import Path, PurePosixPath
from typing import Any, Callable

HUB_REPO = re.compile(r"^[A-Za-z0-9][\w.-]*/[\w.-]+$")
CONFIG = "adapter_config.json"
WEIGHTS = "adapter_model.safetensors"
# Files an adapter folder may hold besides the config and the weights (copied when present, everything else ignored).
TOKENIZER_FILES = ("tokenizer.json", "tokenizer_config.json", "special_tokens_map.json", "tokenizer.model",
                   "vocab.json", "merges.txt", "added_tokens.json", "chat_template.jinja", "chat_template.json")
KEEP_FILES = (CONFIG, WEIGHTS) + TOKENIZER_FILES + ("README.md",)
PICKLE_SUFFIXES = (".bin", ".pt", ".pth", ".pkl", ".pickle", ".ckpt")
MAX_BYTES = 360 * 1024 * 1024          # all files of an adapter together (ADAPTER_UPLOAD_MAX_BYTES in training.ts)
MAX_SIDE_FILE = 64 * 1024 * 1024       # one tokenizer / config file
MAX_HEADER = 64 * 1024 * 1024          # a safetensors JSON header
MAX_ZIP_ENTRIES = 2000
MAX_RATIO = 200                        # uncompressed / compressed, per entry
MIX_METHODS = ("linear", "cat", "svd", "ties", "dare_ties", "dare_linear")
SAME_RANK = {"linear", "ties", "dare_ties", "dare_linear"}


class AdapterError(Exception):
    """A spec or content problem the caller can fix (mapped to invalid_spec with `field`)."""

    def __init__(self, message: str, field: str | None = None):
        super().__init__(message)
        self.field = field


def normal_base(repo: str) -> str:
    """The base without Unsloth's pre-quantised suffixes, lower case (sameBaseModel in training.ts)."""
    out = repo.strip().lower()
    out = re.sub(r"-(unsloth-)?bnb-4bit$", "", out)
    return re.sub(r"-unsloth$", "", out)


def full_precision_repo(repo: str) -> str:
    """unsloth/Qwen3-0.6B-unsloth-bnb-4bit -> unsloth/Qwen3-0.6B (same architecture, plain 16-bit config)."""
    return re.sub(r"-(unsloth-)?bnb-4bit$", "", repo.strip(), flags=re.IGNORECASE)


# ---------------------------------------------------------------------------------------------------- checks


def read_safetensors_header(path: Path) -> dict[str, Any]:
    """The JSON header of a safetensors file, checked for shape: 8-byte length, a JSON object, data offsets inside the
    file. No tensor data is read and nothing is deserialised beyond JSON."""
    size = path.stat().st_size
    with path.open("rb") as fh:
        raw = fh.read(8)
        if len(raw) != 8:
            raise AdapterError(f"{path.name} is not a safetensors file (too short)", field="files")
        (length,) = struct.unpack("<Q", raw)
        if length <= 1 or length > MAX_HEADER or 8 + length > size:
            raise AdapterError(f"{path.name} is not a safetensors file (bad header length)", field="files")
        try:
            header = json.loads(fh.read(length).decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise AdapterError(f"{path.name} is not a safetensors file (unreadable header)", field="files") from None
    if not isinstance(header, dict):
        raise AdapterError(f"{path.name} is not a safetensors file", field="files")
    data_bytes = size - 8 - length
    tensors = {k: v for k, v in header.items() if k != "__metadata__"}
    if not tensors:
        raise AdapterError(f"{path.name} holds no tensors", field="files")
    for name, info in tensors.items():
        offsets = info.get("data_offsets") if isinstance(info, dict) else None
        if (not isinstance(offsets, list) or len(offsets) != 2 or not all(isinstance(o, int) for o in offsets)
                or not 0 <= offsets[0] <= offsets[1] <= data_bytes or not isinstance(info.get("shape"), list)):
            raise AdapterError(f"{path.name}: tensor {name} points outside the file", field="files")
    return tensors


def read_adapter_config(path: Path, base_override: str | None = None) -> dict[str, Any]:
    """adapter_config.json, checked: a PEFT LoRA config that names a Hub base (or `base_override` replaces it)."""
    if path.stat().st_size > MAX_SIDE_FILE:
        raise AdapterError("adapter_config.json is too large", field="files")
    try:
        config = json.loads(path.read_text(encoding="utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise AdapterError("adapter_config.json is not valid JSON", field="files") from None
    if not isinstance(config, dict):
        raise AdapterError("adapter_config.json is not a JSON object", field="files")
    peft_type = str(config.get("peft_type") or "").upper()
    if peft_type != "LORA":
        raise AdapterError(f"only LoRA adapters are supported (adapter_config.json peft_type is {peft_type or 'missing'})",
                           field="files")
    base = base_override or config.get("base_model_name_or_path")
    if not isinstance(base, str) or not base.strip():
        raise AdapterError("adapter_config.json names no base model (base_model_name_or_path): give the base's Hub repo "
                           "as base", field="base")
    if not HUB_REPO.match(base.strip()):
        raise AdapterError(f"adapter_config.json names {base!r} as its base, which is not a Hugging Face repo "
                           "(owner/name): give the base's Hub repo as base", field="base")
    r = config.get("r")
    if not isinstance(r, int) or r < 1:
        raise AdapterError("adapter_config.json has no usable rank r", field="files")
    return config


def adapter_info(directory: Path, source: str) -> dict[str, Any]:
    config = json.loads((directory / CONFIG).read_text(encoding="utf-8"))
    targets = config.get("target_modules")
    if isinstance(targets, str):
        targets = [targets]
    return {
        "base_model": config.get("base_model_name_or_path"),
        "peft_type": str(config.get("peft_type") or "LORA").upper(),
        "r": config.get("r") if isinstance(config.get("r"), int) else None,
        "alpha": config.get("lora_alpha") if isinstance(config.get("lora_alpha"), (int, float)) else None,
        "target_modules": sorted(str(t) for t in (targets or [])),
        "bytes": sum(p.stat().st_size for p in directory.iterdir() if p.is_file()),
        "source": source,
    }


def check_adapter_dir(directory: Path, base_override: str | None = None, max_bytes: int = MAX_BYTES,
                      readonly: bool = False) -> dict[str, Any]:
    """Check a folder that should hold one adapter; write the base override into its config. Returns the config.
    `readonly`: an adapter of an earlier run (mix sources): checked, never changed, extra files ignored."""
    if not (directory / CONFIG).is_file():
        raise AdapterError("no adapter_config.json: this is not a PEFT adapter", field="files")
    if not (directory / WEIGHTS).is_file():
        pickles = [p.name for p in directory.iterdir() if p.suffix.lower() in PICKLE_SUFFIXES]
        if pickles:
            raise AdapterError(f"the weights are pickled ({', '.join(sorted(pickles))}), which can run code when loaded: "
                               "only adapter_model.safetensors is accepted", field="files")
        raise AdapterError("no adapter_model.safetensors", field="files")
    for p in [] if readonly else list(directory.iterdir()):
        if p.is_symlink() or not p.is_file():
            raise AdapterError(f"{p.name}: only plain files are allowed in an adapter", field="files")
        if p.suffix.lower() in PICKLE_SUFFIXES:
            p.unlink()  # never kept beside the safetensors, so nothing later loads it by accident
    total = sum(p.stat().st_size for p in directory.iterdir() if p.is_file() and (not readonly or p.name in KEEP_FILES))
    if total > max_bytes:
        raise AdapterError(f"the adapter is {total / 2**20:.0f} MiB; the limit is {max_bytes / 2**20:.0f} MiB", field="files")
    config = read_adapter_config(directory / CONFIG, base_override)
    tensors = read_safetensors_header(directory / WEIGHTS)
    if not any("lora_A" in name or "lora_B" in name for name in tensors):
        raise AdapterError("adapter_model.safetensors holds no LoRA tensors (lora_A / lora_B)", field="files")
    if base_override and not readonly and config.get("base_model_name_or_path") != base_override:
        config["base_model_name_or_path"] = base_override
        (directory / CONFIG).write_text(json.dumps(config, indent=2), encoding="utf-8")
    return config


# ---------------------------------------------------------------------------------------------------- uploads


def _safe_member(name: str) -> PurePosixPath | None:
    """A zip member's path, or None when it could escape (absolute, `..`, backslashes, drive letters)."""
    if not name or "\\" in name or "\0" in name or name.startswith("/") or re.match(r"^[A-Za-z]:", name):
        return None
    path = PurePosixPath(name)
    if any(part in ("..", "") for part in path.parts):
        return None
    return path


def extract_zip(zip_path: Path, target: Path, max_bytes: int = MAX_BYTES) -> None:
    """Extract the adapter files of a zip into `target` (flat). The zip may hold them at its top or in one folder.
    Nothing is written outside `target`: member names are never used as paths, only matched against the known file
    names. Links, path tricks, pickles alone and zip bombs are refused."""
    try:
        zf = zipfile.ZipFile(zip_path)
    except zipfile.BadZipFile:
        raise AdapterError("the upload is not a valid zip file", field="files") from None
    with zf:
        infos = zf.infolist()
        if len(infos) > MAX_ZIP_ENTRIES:
            raise AdapterError("the zip has too many entries", field="files")
        configs = []
        for info in infos:
            if _safe_member(info.filename) is None:
                raise AdapterError(f"unsafe path in the zip: {info.filename!r}", field="files")
            mode = info.external_attr >> 16
            if stat.S_ISLNK(mode):
                raise AdapterError(f"the zip holds a link ({info.filename}); links are not allowed", field="files")
            if info.flag_bits & 0x1:
                raise AdapterError("encrypted zips are not supported", field="files")
            if not info.is_dir() and PurePosixPath(info.filename).name == CONFIG:
                configs.append(PurePosixPath(info.filename).parent)
        if not configs:
            raise AdapterError("the zip holds no adapter_config.json", field="files")
        folder = min(configs, key=lambda p: len(p.parts))
        if sum(1 for c in configs if len(c.parts) == len(folder.parts)) > 1:
            raise AdapterError("the zip holds several adapters; upload one at a time", field="files")
        target.mkdir(parents=True, exist_ok=True)
        total = 0
        pickled = []
        for info in infos:
            path = PurePosixPath(info.filename)
            if info.is_dir() or path.parent != folder:
                continue
            if path.suffix.lower() in PICKLE_SUFFIXES:
                pickled.append(path.name)
                continue
            if path.name not in KEEP_FILES:
                continue
            limit = max_bytes if path.name == WEIGHTS else MAX_SIDE_FILE
            if info.file_size > limit or total + info.file_size > max_bytes:
                raise AdapterError(f"{path.name} is too large", field="files")
            if info.compress_size and info.file_size / max(1, info.compress_size) > MAX_RATIO and info.file_size > 1024 * 1024:
                raise AdapterError(f"{path.name} is compressed suspiciously well (a zip bomb?)", field="files")
            written = 0
            with zf.open(info) as src, (target / path.name).open("wb") as dst:  # the name, never the member path
                while True:
                    chunk = src.read(1 << 20)
                    if not chunk:
                        break
                    written += len(chunk)
                    if written > limit or total + written > max_bytes:
                        raise AdapterError(f"{path.name} is larger than it says", field="files")
                    dst.write(chunk)
            total += written
        if not (target / WEIGHTS).is_file() and pickled:
            raise AdapterError(f"the weights are pickled ({', '.join(sorted(pickled))}), which can run code when loaded: "
                               "only adapter_model.safetensors is accepted", field="files")


def collect_upload(sources: list[Path], target: Path, max_bytes: int = MAX_BYTES) -> None:
    """An upload: one zip, or the adapter's files one by one (matched by name)."""
    if len(sources) == 1 and sources[0].suffix.lower() == ".zip":
        extract_zip(sources[0], target, max_bytes)
        return
    target.mkdir(parents=True, exist_ok=True)
    total = 0
    for src in sources:
        name = src.name
        if name.lower().endswith(".zip"):
            raise AdapterError("upload a zip alone, or the adapter's files without a zip", field="files")
        if Path(name).suffix.lower() in PICKLE_SUFFIXES:
            raise AdapterError(f"{name} is a pickle, which can run code when loaded: only adapter_model.safetensors is "
                               "accepted", field="files")
        if name.endswith(".safetensors"):
            name = WEIGHTS  # adapter weights under another name are still the adapter's weights
        if name not in KEEP_FILES:
            raise AdapterError(f"{src.name} is not an adapter file (expected adapter_config.json, "
                               "adapter_model.safetensors, tokenizer files)", field="files")
        if (target / name).exists():
            raise AdapterError(f"two files for {name}", field="files")
        total += src.stat().st_size
        if total > max_bytes:
            raise AdapterError("the adapter is too large", field="files")
        shutil.copyfile(src, target / name)


# ---------------------------------------------------------------------------------------------------- the Hub


def hub_files(repo: str, revision: str | None, subfolder: str | None, api: Any = None) -> list[tuple[str, int]]:
    """The adapter files of a Hub repo folder (path in repo, size), without downloading. Pickles alone are refused."""
    if api is None:
        from huggingface_hub import HfApi
        api = HfApi()
    try:
        entries = list(api.list_repo_tree(repo, path_in_repo=subfolder or None, revision=revision, recursive=False))
    except Exception as exc:  # noqa: BLE001 - not found, gated, offline: say which
        name = type(exc).__name__
        if "NotFound" in name or "404" in str(exc):
            raise AdapterError(f"{repo}{'@' + revision if revision else ''}{'/' + subfolder if subfolder else ''} was "
                               "not found on the Hub", field="repo") from None
        if "Gated" in name or "401" in str(exc) or "403" in str(exc):
            raise AdapterError(f"{repo} is gated or private: the worker needs a Hugging Face token with access", field="repo") from None
        raise AdapterError(f"could not list {repo} on the Hub: {exc}"[:400], field="repo") from None
    files = {}
    for entry in entries:
        path = getattr(entry, "path", None)
        size = getattr(entry, "size", None)
        if isinstance(path, str) and isinstance(size, int):
            files[PurePosixPath(path).name] = (path, size)
    if CONFIG not in files:
        raise AdapterError(f"{repo}{'/' + subfolder if subfolder else ''} holds no adapter_config.json", field="repo")
    if WEIGHTS not in files:
        pickled = sorted(n for n in files if PurePosixPath(n).suffix.lower() in PICKLE_SUFFIXES)
        if pickled:
            raise AdapterError(f"{repo} only has pickled weights ({', '.join(pickled)}), which can run code when loaded: "
                               "only adapter_model.safetensors is accepted", field="repo")
        raise AdapterError(f"{repo} holds no adapter_model.safetensors", field="repo")
    wanted = [files[n] for n in KEEP_FILES if n in files]
    total = sum(size for _, size in wanted)
    if total > MAX_BYTES:
        raise AdapterError(f"the adapter is {total / 2**20:.0f} MiB; the limit is {MAX_BYTES / 2**20:.0f} MiB", field="repo")
    return wanted


def import_hub(repo: str, revision: str | None, subfolder: str | None, target: Path,
               tick: Callable[[float, str], None] | None = None, api: Any = None,
               download: Callable[..., str] | None = None) -> None:
    files = hub_files(repo, revision, subfolder, api)
    if download is None:
        from huggingface_hub import hf_hub_download
        download = hf_hub_download
    target.mkdir(parents=True, exist_ok=True)
    total = sum(size for _, size in files) or 1
    done = 0
    for path, size in files:
        if tick:
            tick(done / total, f"downloading {PurePosixPath(path).name}")
        local = download(repo_id=repo, filename=path, revision=revision)
        shutil.copyfile(local, target / PurePosixPath(path).name)
        done += size


# ---------------------------------------------------------------------------------------------------- mixing


def check_mix(spec: dict[str, Any], configs: list[dict[str, Any]]) -> None:
    """What PEFT would refuse, said up front: one base, the same rank for the summing methods."""
    method = spec["combination_type"]
    if method not in MIX_METHODS:
        raise AdapterError(f"unknown combination {method}", field="combination_type")
    bases = {normal_base(str(c.get("base_model_name_or_path") or "")) for c in configs}
    if len(bases) != 1:
        raise AdapterError("the adapters were trained on different bases: " + ", ".join(sorted(bases)), field="adapters")
    ranks = {c.get("r") for c in configs}
    if method in SAME_RANK and len(ranks) != 1:
        raise AdapterError(f"{method} needs adapters of the same rank (these have {', '.join(str(r) for r in sorted(ranks))}): "
                           "use cat or svd", field="combination_type")


def mix_kwargs(spec: dict[str, Any], names: list[str], new_name: str) -> dict[str, Any]:
    """The `add_weighted_adapter` call (PEFT 0.22)."""
    method = spec["combination_type"]
    kwargs: dict[str, Any] = {"adapters": names, "weights": [float(a["weight"]) for a in spec["adapters"]],
                              "adapter_name": new_name, "combination_type": method}
    if method in ("ties", "dare_ties", "dare_linear"):
        kwargs["density"] = float(spec.get("density", 0.5))
    if method in ("ties", "dare_ties"):
        kwargs["majority_sign_method"] = spec.get("majority_sign_method", "total")
    if method == "svd" and spec.get("svd_rank"):
        kwargs["svd_rank"] = int(spec["svd_rank"])
    return kwargs


def run_mix(spec: dict[str, Any], ctx: Any, out: Path, sources: list[Path], loader: Callable[..., Any] | None = None) -> dict[str, Any]:
    """Load the base once, the adapters onto it, combine them with PEFT, save the new adapter into out/adapter."""
    t0 = time.time()
    configs = [check_adapter_dir(s, readonly=True) for s in sources]
    check_mix(spec, configs)
    base = spec.get("base") or configs[0]["base_model_name_or_path"]
    ctx.stage("loading base", progress=0.05)
    model = (loader or load_base_for_mix)(base, bool(spec.get("load_in_4bit", True)))
    from peft import PeftModel
    names = [f"a{i}" for i in range(len(sources))]
    ctx.stage("loading adapters", progress=0.3)
    peft_model = PeftModel.from_pretrained(model, str(sources[0]), adapter_name=names[0], is_trainable=False)
    for name, src in zip(names[1:], sources[1:]):
        ctx.check_cancelled()
        peft_model.load_adapter(str(src), adapter_name=name, is_trainable=False)
    ctx.stage(f"combining ({spec['combination_type']})", progress=0.55)
    peft_model.add_weighted_adapter(**mix_kwargs(spec, names, "mixed"))
    ctx.check_cancelled()
    ctx.stage("saving", progress=0.85)
    staging = out / ".mix"
    peft_model.save_pretrained(str(staging), selected_adapters=["mixed"])
    saved = staging / "mixed" if (staging / "mixed" / CONFIG).is_file() else staging
    target = out / "adapter"
    if target.exists():
        shutil.rmtree(target)
    target.mkdir(parents=True)
    for name in (CONFIG, WEIGHTS):
        shutil.copyfile(saved / name, target / name)
    shutil.rmtree(staging, ignore_errors=True)
    for name in TOKENIZER_FILES:  # the first adapter's tokenizer (they share a base)
        if (sources[0] / name).is_file():
            shutil.copyfile(sources[0] / name, target / name)
    config = json.loads((target / CONFIG).read_text(encoding="utf-8"))
    config["base_model_name_or_path"] = base
    (target / CONFIG).write_text(json.dumps(config, indent=2), encoding="utf-8")
    del peft_model, model
    from .export import free_gpu
    free_gpu()
    check_adapter_dir(target)
    for p in sorted(target.iterdir()):
        ctx.add_output(p.relative_to(out).as_posix(), kind="adapter")
    source = f"{spec['combination_type']} of " + ", ".join(f"{a.get('name') or Path(a['path']).parent.name} x{a['weight']}" for a in spec["adapters"])
    info = adapter_info(target, source)
    write_run_info(out, info, "mix")
    ctx.progress(1.0, "mixed")
    return {"adapter": info, "final_dir": "adapter", "seconds": round(time.time() - t0, 1)}


def load_base_for_mix(base: str, load_in_4bit: bool) -> Any:
    """The base the adapters are combined on. Only the LoRA weights change, so a 4-bit base on the GPU is enough; on a
    machine without CUDA the base loads on the CPU in 32-bit (small models only)."""
    import torch
    from transformers import AutoModelForCausalLM
    if torch.cuda.is_available():
        kwargs: dict[str, Any] = {"device_map": {"": 0}, "dtype": torch.float16}
        if load_in_4bit:
            from transformers import BitsAndBytesConfig
            kwargs["quantization_config"] = BitsAndBytesConfig(load_in_4bit=True, bnb_4bit_quant_type="nf4",
                                                               bnb_4bit_compute_dtype=torch.float16)
        return AutoModelForCausalLM.from_pretrained(base, **kwargs)
    return AutoModelForCausalLM.from_pretrained(full_precision_repo(base), dtype=torch.float32, low_cpu_mem_usage=True)


def write_run_info(out: Path, info: dict[str, Any], origin: str) -> None:
    """A run.json for a run-like adapter record (what the server reads back for a run)."""
    run = {"origin": origin, "adapter": "lora", "base": {"repo": info.get("base_model")}, "state": "succeeded",
           "final_dir": "adapter", "adapter_info": info}
    (out / "run.json").write_text(json.dumps(run, indent=2), encoding="utf-8")


# ---------------------------------------------------------------------------------------------------- adapter GGUF


def lora_gguf_name(outtype: str) -> str:
    return f"lora-{outtype}.gguf"


def lora_convert_command(llama_dir: Path, adapter_dir: Path, base_config_dir: Path, outfile: Path, outtype: str,
                         python: str | None = None) -> list[str]:
    """llama.cpp's convert_lora_to_gguf.py: only the base's config.json is read (no weights)."""
    import sys
    if outtype not in ("f16", "q8_0", "f32", "bf16"):
        raise ValueError(f"unknown adapter GGUF type {outtype!r}")
    return [python or sys.executable, str(llama_dir / "convert_lora_to_gguf.py"), "--base", str(base_config_dir),
            "--outfile", str(outfile), "--outtype", outtype, str(adapter_dir)]


def base_config_dir(base: str, into: Path, download: Callable[..., str] | None = None) -> Path:
    """A folder with just the base's config.json (from the Hub cache; the 16-bit sibling of a pre-quantised repo
    first, since its config has no quantisation section)."""
    if download is None:
        from huggingface_hub import hf_hub_download
        download = hf_hub_download
    into.mkdir(parents=True, exist_ok=True)
    tried = []
    for repo in dict.fromkeys([full_precision_repo(base), base]):
        try:
            local = download(repo_id=repo, filename="config.json")
            shutil.copyfile(local, into / "config.json")
            return into
        except Exception as exc:  # noqa: BLE001
            tried.append(f"{repo}: {exc}"[:200])
    raise AdapterError("could not read the base model's config.json (" + "; ".join(tried) + ")", field="base")
