"""The `export` and `sample` ops: merge a run's adapter into 16-bit weights, convert to GGUF and quantize; generate with a
trained model (and its base) side by side."""
from __future__ import annotations

import gc
import json
import os
import shutil
import time
from pathlib import Path
from typing import Any, Callable

from . import gguf as G

ADAPTER_FILES = ("adapter_config.json", "adapter_model.safetensors", "adapter_model.bin")
TOKENIZER_FILES = ("tokenizer.json", "tokenizer_config.json", "special_tokens_map.json", "tokenizer.model",
                   "vocab.json", "merges.txt", "added_tokens.json", "chat_template.jinja", "chat_template.json")


class ExportFailure(Exception):
    def __init__(self, message: str, field: str | None = None, spec_error: bool = False):
        super().__init__(message)
        self.field = field
        self.spec_error = spec_error


def read_run_info(run_dir: Path) -> dict[str, Any]:
    path = run_dir / "run.json"
    if path.is_file():
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except ValueError:
            return {}
    return {}


def resolve_source(run_dir: Path, checkpoint: int | None) -> Path:
    """The weights to export: a checkpoint dir, or the run's final adapter/ or model/."""
    if checkpoint is not None:
        source = run_dir / "checkpoints" / f"checkpoint-{int(checkpoint)}"
        if not source.is_dir():
            have = sorted(p.name for p in (run_dir / "checkpoints").glob("checkpoint-*")) if (run_dir / "checkpoints").is_dir() else []
            raise ExportFailure(f"checkpoint {checkpoint} does not exist in this run" + (f" (have: {', '.join(have)})" if have else ""),
                                field="checkpoint", spec_error=True)
        return source
    for name in ("adapter", "model"):
        if (run_dir / name).is_dir():
            return run_dir / name
    raise ExportFailure("the run has no final adapter/ or model/ (did it finish?)", field="run_dir", spec_error=True)


def is_adapter(source: Path) -> bool:
    return (source / "adapter_config.json").is_file()


def copy_adapter(source: Path, target: Path) -> list[Path]:
    target.mkdir(parents=True, exist_ok=True)
    copied = []
    for name in ADAPTER_FILES + TOKENIZER_FILES + ("README.md",):
        if (source / name).is_file():
            shutil.copy2(source / name, target / name)
            copied.append(target / name)
    if not any(p.name.startswith("adapter_model") for p in copied):
        raise ExportFailure(f"no adapter weights in {source.name}")
    return copied


def dir_bytes(path: Path) -> int:
    return sum(p.stat().st_size for p in path.rglob("*") if p.is_file())


def free_gpu() -> None:
    gc.collect()
    try:
        import torch
        torch.cuda.empty_cache()
    except Exception:  # noqa: BLE001
        pass


def run_export(spec: dict[str, Any], ctx: Any, out: Path, run_dir: Path) -> dict[str, Any]:
    t0 = time.time()
    info = read_run_info(run_dir)
    source = resolve_source(run_dir, spec.get("checkpoint"))
    adapter_kind = spec.get("adapter_kind") or info.get("adapter") or ("qlora" if is_adapter(source) else "full")
    lora = is_adapter(source)
    quants = list(dict.fromkeys(spec.get("gguf") or []))
    want_merged = bool(spec.get("merged"))
    files: list[dict[str, Any]] = []
    stem = spec.get("stem") or "model"
    hf_dir: Path | None = None
    merged_done = False

    if lora and spec.get("adapter", True):
        ctx.stage("copying adapter", progress=0.02)
        copy_adapter(source, out / "adapter")
        for p in sorted((out / "adapter").iterdir()):
            ctx.add_output(p.relative_to(out).as_posix(), kind="adapter")
        files.append({"kind": "adapter", "file": "adapter", "bytes": dir_bytes(out / "adapter")})
    ctx.check_cancelled()

    if spec.get("adapter_gguf"):
        if not lora:
            raise ExportFailure("adapter_gguf: this run trained the whole model; there is no LoRA adapter to convert",
                                field="adapter_gguf", spec_error=True)
        files.append(export_adapter_gguf(spec, ctx, out, source))
    ctx.check_cancelled()

    if lora and (want_merged or quants):
        ctx.stage("merging", progress=0.05)
        from unsloth import FastLanguageModel
        # The adapter dir names its base (adapter_config.json base_model_name_or_path); Unsloth loads both and, for a
        # 4-bit base, merges onto the 16-bit original weights.
        model, tok = FastLanguageModel.from_pretrained(model_name=str(source), dtype=None,
                                                       max_seq_length=int(spec.get("max_seq_len") or 2048),
                                                       load_in_4bit=adapter_kind == "qlora")
        ctx.check_cancelled()
        merged_dir = out / "merged"
        model.save_pretrained_merged(str(merged_dir), tok, save_method="merged_16bit")
        shutil.rmtree(merged_dir / ".cache", ignore_errors=True)  # hub download bookkeeping, not part of the model
        del model, tok
        free_gpu()
        hf_dir = merged_dir
        merged_done = True
    elif not lora:
        hf_dir = source  # full fine-tune / pretrain: already plain weights, no merge
        if want_merged:
            ctx.log("full model: nothing to merge; the run's model/ is the 16-bit model")
    ctx.check_cancelled()

    if quants:
        assert hf_dir is not None
        llama_dir = G.llamacpp_dir()
        plan = G.plan(quants, stem)
        quantize_bin = G.find_quantize() if plan["quantize"] else None
        from moonpie_worker.media import child_env
        env = child_env()
        env.pop("NO_LOCAL_GGUF", None)  # convert_hf_to_gguf.py must use the checkout's own gguf-py
        f16 = out / plan["f16"]
        ctx.stage("converting to gguf", progress=0.4)
        try:
            G.run_tool(G.convert_command(llama_dir, hf_dir, f16), env, lambda line: ctx.log(line, level="debug"),
                       lambda: ctx.cancelled, cwd=str(out))
        except InterruptedError:
            from moonpie_worker import Cancelled
            raise Cancelled() from None
        if not f16.is_file():
            raise ExportFailure("convert_hf_to_gguf.py wrote no file")
        n = len(plan["quantize"])
        for i, (quant, name) in enumerate(plan["quantize"]):
            ctx.stage(f"quantizing {quant}", progress=0.6 + 0.35 * i / max(1, n))
            try:
                G.run_tool(G.quantize_command(quantize_bin, f16, out / name, quant, threads=min(16, os.cpu_count() or 4)),
                           env, lambda line: ctx.log(line, level="debug"), lambda: ctx.cancelled, cwd=str(out))
            except InterruptedError:
                from moonpie_worker import Cancelled
                raise Cancelled() from None
            ctx.add_output(name, kind="gguf", quant=quant)
            files.append({"kind": "gguf", "quant": quant, "file": name, "bytes": (out / name).stat().st_size})
        if plan["keep_f16"]:
            ctx.add_output(f16.name, kind="gguf", quant="f16")
            files.append({"kind": "gguf", "quant": "f16", "file": f16.name, "bytes": f16.stat().st_size})
        else:
            f16.unlink(missing_ok=True)

    if merged_done:
        if want_merged:
            for p in sorted((out / "merged").rglob("*")):
                if p.is_file():
                    ctx.add_output(p.relative_to(out).as_posix(), kind="merged")
            files.insert(0, {"kind": "merged", "file": "merged", "bytes": dir_bytes(out / "merged")})
        else:
            shutil.rmtree(out / "merged", ignore_errors=True)
    # GGUF first in the result (it is what gets registered), then merged, then the adapter
    order = {"gguf": 0, "adapter_gguf": 1, "merged": 2, "adapter": 3}
    files.sort(key=lambda f: order.get(f["kind"], 3))
    ctx.progress(1.0, "export done")
    return {"files": files, "source": source.relative_to(run_dir).as_posix(), "adapter_kind": adapter_kind,
            "merged": merged_done and want_merged, "full_model": not lora, "gguf": quants,
            "seconds": round(time.time() - t0, 1)}


def export_adapter_gguf(spec: dict[str, Any], ctx: Any, out: Path, source: Path,
                        run: Callable[..., None] | None = None, config_dir: Callable[..., Path] | None = None) -> dict[str, Any]:
    """The LoRA alone as a llama.cpp adapter GGUF (`lora-<type>.gguf`): convert_lora_to_gguf.py with the base's
    config.json (no base weights). Loaded with `llama-server --lora` on a GGUF of the same base."""
    from . import adapters as A
    config = A.read_adapter_config(source / A.CONFIG, spec.get("base_repo") or None)
    if config.get("use_dora"):
        raise ExportFailure("adapter_gguf: DoRA adapters cannot run as llama.cpp adapters; export a merged GGUF instead",
                            field="adapter_gguf", spec_error=True)
    outtype = spec.get("adapter_gguf_type") or "f16"
    name = A.lora_gguf_name(outtype)
    ctx.stage("converting adapter to gguf", progress=0.03)
    cfg = (config_dir or A.base_config_dir)(spec.get("base_repo") or config["base_model_name_or_path"], out / ".base-config")
    llama_dir = G.llamacpp_dir()
    from moonpie_worker.media import child_env
    env = child_env()
    env.pop("NO_LOCAL_GGUF", None)
    env.setdefault("PYTHONPATH", str(llama_dir / "gguf-py"))
    try:
        (run or G.run_tool)(A.lora_convert_command(llama_dir, source, cfg, out / name, outtype), env,
                            lambda line: ctx.log(line, level="debug"), lambda: ctx.cancelled, cwd=str(out))
    except InterruptedError:
        from moonpie_worker import Cancelled
        raise Cancelled() from None
    finally:
        shutil.rmtree(out / ".base-config", ignore_errors=True)
    if not (out / name).is_file():
        raise ExportFailure("convert_lora_to_gguf.py wrote no file")
    ctx.add_output(name, kind="adapter_gguf", quant=outtype)
    return {"kind": "adapter_gguf", "quant": outtype, "file": name, "bytes": (out / name).stat().st_size}


def run_sample(spec: dict[str, Any], ctx: Any, out: Path, model_path: Path, is_lora: bool,
               base_name: str | None) -> dict[str, Any]:
    """Generate the prompts with the trained model; with compare_base also with its base (LoRA: adapter disabled)."""
    import torch
    from unsloth import FastLanguageModel
    from .runner import generate, ensure_template

    t0 = time.time()
    prompts = spec["prompts"]
    kwargs = {"max_new_tokens": spec["max_new_tokens"], "temperature": spec["temperature"],
              "system_prompt": spec.get("system_prompt")}
    ctx.stage("loading model", progress=0.05)
    model, tok = FastLanguageModel.from_pretrained(model_name=str(model_path), max_seq_length=spec["max_seq_len"],
                                                   dtype=None, load_in_4bit=spec.get("load_in_4bit", True))
    if not getattr(tok, "chat_template", None) and spec.get("chat_template"):
        tok = ensure_template(tok, spec.get("chat_template"), ctx.log)
    ctx.check_cancelled()
    ctx.stage("generating", progress=0.3)
    outputs = generate(model, tok, prompts, **kwargs)
    base_outputs = None
    if spec.get("compare_base"):
        ctx.check_cancelled()
        ctx.stage("generating with the base", progress=0.65)
        if is_lora and hasattr(model, "disable_adapter"):
            with model.disable_adapter():
                base_outputs = generate(model, tok, prompts, **kwargs)
        elif base_name:
            del model
            free_gpu()
            model, tok = FastLanguageModel.from_pretrained(model_name=base_name, max_seq_length=spec["max_seq_len"],
                                                           dtype=None, load_in_4bit=spec.get("load_in_4bit", True))
            base_outputs = generate(model, tok, prompts, **kwargs)
        else:
            ctx.log("compare_base: no base model given for a full model", level="warning")
    peak = torch.cuda.max_memory_allocated() / (1024 * 1024)
    del model
    free_gpu()
    samples = []
    for i, prompt in enumerate(prompts):
        row = {"prompt": prompt, "output": outputs[i]}
        if base_outputs is not None:
            row["base_output"] = base_outputs[i]
        samples.append(row)
    (out / "samples.json").write_text(json.dumps(samples, ensure_ascii=False, indent=2), encoding="utf-8")
    ctx.add_output("samples.json", kind="samples")
    ctx.progress(1.0, "done")
    return {"samples": samples, "model": model_path.name, "compare_base": base_outputs is not None,
            "seconds": round(time.time() - t0, 1), "peak_gpu_mb": round(peak)}
