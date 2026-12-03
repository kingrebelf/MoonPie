#!/usr/bin/env python3
"""Moon-Pie worker `train`: the Training studio's GPU worker (packages/shared/src/training.ts is the contract).

Ops
  train            fine-tune / continue pre-training / align / distil / pre-train one model on this GPU with Unsloth
                   (sft, cpt, dpo, orpo, simpo, kto, grpo, distill, pretrain; adapters qlora, lora, full); writes
                   run.json, metrics.jsonl, samples.jsonl, checkpoints/, adapter/ or model/ into the job's output dir
  export           merge a finished run's adapter to 16-bit safetensors, convert to GGUF (llama.cpp) and quantize
  sample           generate prompts with a trained model, optionally next to its base
  dataset_import   stream a Hugging Face Hub dataset split into data.jsonl              (CPU, no model)
  dataset_inspect  normalise an upload (parquet/csv/json/jsonl/txt/md/zip) into data.jsonl (CPU, no model)
  adapter_import   a PEFT LoRA adapter from the Hub or an upload (zip / files) into adapter/, checked: safetensors
                   only, never pickles, zip-slip safe, size limits                    (CPU, no model)
  adapter_mix      combine adapters of one base with PEFT add_weighted_adapter (linear, cat, svd, ties, dare_ties,
                   dare_linear) into adapter/

The "model" this worker loads is the training stack itself (Unsloth, torch, CUDA): each job loads its own base model
and frees it at the end, so a replica holds a GPU only while it lives. V100: fp16 only, never bf16.

    MOONPIE_WORKER_TOKEN=... python workers/train/worker.py --port 9470 [--load]
    python workers/train/worker.py --self-check --allow-no-cuda
"""
from __future__ import annotations

import gc
import os
import sys
import re
import time
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "common"))
sys.path.insert(0, str(HERE))

from moonpie_worker import Cancelled, Check, JobError, SpecError, Worker, main  # noqa: E402
from moonpie_worker.context import denied_roots_from_env  # noqa: E402
from moonpie_worker.errors import OutOfMemory  # noqa: E402

from train_lib import formats as F  # noqa: E402

LICENSE_NOTE = ("Unsloth and Unsloth Zoo: Apache-2.0 / LGPL-3.0 (unsloth_zoo); TRL, PEFT, transformers, datasets, "
                "accelerate: Apache-2.0; bitsandbytes: MIT; llama.cpp (GGUF export): MIT. Trained weights inherit the "
                "licence of their base model (see the base catalogue).")


def _within(path: Path, roots: list[Path]) -> bool:
    return any(root == path or root in path.parents for root in roots)


def confine(ctx, value: str, label: str, want: str = "file") -> Path:
    """A path the job may read: inside the read roots ($MOONPIE_HOME/outputs, models, MOONPIE_WORKER_READ_ROOTS), the
    job's input_dir or output_dir, never in the denied parts of MOONPIE_HOME. want: file | dir | any."""
    path = Path(value)
    if not path.is_absolute():
        if ctx.input_dir is None:
            raise SpecError(f"{label}: a relative path needs input_dir in the /run request", field=label)
        path = Path(ctx.input_dir) / path
    path = path.resolve()
    roots = list(getattr(ctx, "_roots", []))
    for extra in (ctx.input_dir, ctx.output_dir):
        if extra is not None:
            roots.append(Path(extra).resolve())
    if not _within(path, roots) or _within(path, [p.resolve() for p in denied_roots_from_env()]):
        raise SpecError(f"{label}: path is outside the directories this worker may read", field=label)
    if want == "file" and not path.is_file():
        raise SpecError(f"{label}: file not found", field=label, http_status=404)
    if want == "dir" and not path.is_dir():
        raise SpecError(f"{label}: directory not found", field=label, http_status=404)
    if want == "any" and not path.exists():
        raise SpecError(f"{label}: not found", field=label, http_status=404)
    return path



HUB_NAME = re.compile(r"^[A-Za-z0-9][\w.-]*/(?!\.\.?$)[\w.-]+$")


def check_hub_name(value: Any, field: str) -> None:
    """A Hugging Face repo name (`owner/name`), never a path: refused when it does not look like one or when it exists
    as a file or directory relative to this process."""
    if value is None or value == "":
        return
    if not isinstance(value, str) or not HUB_NAME.match(value) or os.path.lexists(value):
        raise SpecError(f"{field} must be a Hugging Face repo (owner/name), not a path", field=field)

class TrainWorker(Worker):
    unload_exits = True

    def __init__(self, manifest_path: Path | None = None):
        super().__init__(manifest_path)
        self.loaded_info: dict[str, Any] = {}

    # ------------------------------------------------------------------ lifecycle
    def load(self, options: dict[str, Any], report) -> dict[str, Any]:
        report("importing unsloth", 0.1)
        t0 = time.time()
        import unsloth  # noqa: F401 - must come before trl / transformers / peft: it patches them
        import torch
        if not torch.cuda.is_available():
            raise RuntimeError("CUDA is not available")
        torch.cuda.init()
        from train_lib.runner import gpu_info, versions
        report("ready", 1.0)
        # Every trainer runs fp16 even where bf16 would be available (one code path; the fleet is V100).
        self.loaded_info = {"gpu": gpu_info(), "versions": versions(), "import_s": round(time.time() - t0, 1)}
        return self.loaded_info

    def unload(self) -> None:
        gc.collect()
        try:
            import torch
            torch.cuda.empty_cache()
        except Exception:  # noqa: BLE001
            pass

    def health(self) -> dict[str, Any]:
        return {"loaded": self.loaded_info}

    def self_check(self) -> list[Check]:
        checks: list[Check] = []
        from importlib import metadata
        for name in ("unsloth", "unsloth_zoo", "trl", "peft", "transformers", "datasets", "bitsandbytes", "accelerate",
                     "xformers", "torchao", "torch"):
            try:
                checks.append(Check(f"version:{name}", True, metadata.version(name)))
            except metadata.PackageNotFoundError:
                checks.append(Check(f"version:{name}", False, "not installed"))
        try:
            from train_lib import gguf as G
            llama = G.llamacpp_dir()
            checks.append(Check("llama.cpp convert", True, str(llama / "convert_hf_to_gguf.py"), required=False))
            checks.append(Check("llama-quantize", True, str(G.find_quantize()), required=False))
        except Exception as exc:  # noqa: BLE001 - GGUF export is optional; training works without it
            checks.append(Check("gguf export", False, str(exc), required=False))
        offline = os.environ.get("HF_HUB_OFFLINE")
        checks.append(Check("hub access", offline not in ("1", "true", "True"),
                            "HF_HUB_OFFLINE is set: bases and datasets cannot be downloaded" if offline else "online",
                            required=False))
        return checks

    # ------------------------------------------------------------------ validation
    def check(self, op: str, spec: dict[str, Any]) -> dict[str, Any]:
        if op == "train":
            method, base = spec["method"], spec["base"]
            given = [k for k in ("repo", "local_path") if base.get(k)] + (["scratch"] if base.get("scratch") else [])
            if len(given) != 1:
                raise SpecError("base needs exactly one of repo, local_path, scratch", field="base")
            if method == "pretrain" and not base.get("scratch"):
                raise SpecError("method pretrain starts from base {scratch: true}", field="base")
            if base.get("scratch") and method != "pretrain":
                raise SpecError("a scratch base is only for method pretrain", field="base")
            for i, item in enumerate(spec["dataset_files"]):
                if item["format"] not in F.METHOD_FORMATS[method]:
                    raise SpecError(f"dataset format {item['format']} does not fit method {method} "
                                    f"({', '.join(F.METHOD_FORMATS[method])})", field=f"dataset_files[{i}].format")
            options = spec["options"]
            if method == "distill" and options["distill_mode"] == "logits" and not options.get("teacher_hf"):
                raise SpecError("distill_mode logits needs options.teacher_hf", field="options.teacher_hf")
            # Hub names only: a local path would skip the confinement of every other input (from_pretrained loads
            # directories, and its errors tell whether one exists).
            check_hub_name(options.get("teacher_hf"), "options.teacher_hf")
            check_hub_name((spec.get("pretrain") or {}).get("tokenizer_from"), "pretrain.tokenizer_from")
            if method == "grpo" and not options["rewards"]:
                raise SpecError("GRPO needs at least one reward", field="options.rewards")
            if method == "grpo":
                from train_lib.rewards import build_rewards
                try:
                    build_rewards(options["rewards"])
                except ValueError as exc:
                    raise SpecError(str(exc), field="options.rewards") from None
            if method == "pretrain":
                from train_lib.presets import resolve_architecture
                try:
                    resolve_architecture(spec.get("pretrain") or {})
                except ValueError as exc:
                    raise SpecError(str(exc), field="pretrain") from None
        elif op == "sample":
            if bool(spec.get("adapter_dir")) == bool(spec.get("model_dir")):
                raise SpecError("give exactly one of adapter_dir and model_dir", field="adapter_dir")
        elif op == "adapter_import":
            if bool(spec.get("repo")) == bool(spec.get("files")):
                raise SpecError("give exactly one of repo (the Hub) and files (an upload)", field="repo")
        return spec

    # ------------------------------------------------------------------ jobs
    def run(self, job, ctx) -> dict[str, Any]:
        op = job.op
        try:
            if op == "train":
                return self._train(job.spec, ctx)
            if op == "export":
                return self._export(job.spec, ctx)
            if op == "sample":
                return self._sample(job.spec, ctx)
            if op == "dataset_import":
                return self._dataset_import(job.spec, ctx)
            if op == "dataset_inspect":
                return self._dataset_inspect(job.spec, ctx)
            if op == "adapter_import":
                return self._adapter_import(job.spec, ctx)
            if op == "adapter_mix":
                return self._adapter_mix(job.spec, ctx)
            raise SpecError(f"unknown op {op}", field="op")
        except JobError:
            raise
        except InterruptedError:
            raise Cancelled() from None
        except Exception as exc:  # noqa: BLE001
            raise self._map_error(exc) from exc
        finally:
            if op in ("train", "export", "sample", "adapter_mix"):
                self.unload()

    @staticmethod
    def _map_error(exc: Exception) -> JobError:
        from train_lib.adapters import AdapterError
        from train_lib.data_io import DataError
        from train_lib.export import ExportFailure
        from train_lib.gguf import ToolMissing
        from train_lib.runner import CancelledRun, TrainFailure
        if isinstance(exc, CancelledRun):
            where = f" at step {exc.step}" if exc.step is not None else ""
            ckpt = f"; checkpoint {Path(exc.checkpoint).name} saved for resume" if exc.checkpoint else ""
            return Cancelled(f"Cancelled{where}{ckpt}")
        if isinstance(exc, (TrainFailure, ExportFailure)):
            if exc.spec_error:
                return SpecError(str(exc), field=exc.field)
            return JobError(str(exc))
        if isinstance(exc, DataError):
            return SpecError(str(exc), field="dataset")
        if isinstance(exc, AdapterError):
            return SpecError(str(exc), field=exc.field)
        if isinstance(exc, ToolMissing):
            return JobError(f"GGUF export is not set up: {exc}")
        text = str(exc)
        if type(exc).__name__ == "OutOfMemoryError" or "out of memory" in text.lower():
            return OutOfMemory("GPU memory ran out: lower batch_size or max_seq_len, use qlora, or pick a smaller base "
                               f"({text[:300]})")
        return JobError(f"{type(exc).__name__}: {text}"[:1000], code="internal")

    def _train(self, spec: dict[str, Any], ctx) -> dict[str, Any]:
        from train_lib.runner import Run
        spec = dict(spec)
        spec["dataset_files"] = [dict(item, path=str(confine(ctx, item["path"], f"dataset_files[{i}].path")))
                                 for i, item in enumerate(spec["dataset_files"])]
        if spec.get("eval_file"):
            spec["eval_file"] = dict(spec["eval_file"], path=str(confine(ctx, spec["eval_file"]["path"], "eval_file.path")))
        if spec.get("resume_checkpoint"):
            spec["resume_checkpoint"] = str(confine(ctx, spec["resume_checkpoint"], "resume_checkpoint", want="dir"))
        base = dict(spec["base"])
        if base.get("local_path"):
            base["local_path"] = str(confine(ctx, base["local_path"], "base.local_path", want="dir"))
        spec["base"] = base
        run = Run(spec, ctx, Path(ctx.output_dir))
        try:
            return run.execute()
        finally:
            run.close()

    def _export(self, spec: dict[str, Any], ctx) -> dict[str, Any]:
        from train_lib.export import run_export
        run_dir = confine(ctx, spec["run_dir"], "run_dir", want="dir")
        out = Path(ctx.output_dir).resolve()
        if out == run_dir or run_dir in out.parents:
            raise SpecError("export writes into its own output_dir, not into the run's", field="run_dir")
        return run_export(spec, ctx, out, run_dir)

    def _sample(self, spec: dict[str, Any], ctx) -> dict[str, Any]:
        from train_lib.export import run_sample
        if spec.get("adapter_dir"):
            path, lora = confine(ctx, spec["adapter_dir"], "adapter_dir", want="dir"), True
            if not (path / "adapter_config.json").is_file():
                raise SpecError("adapter_dir holds no adapter_config.json", field="adapter_dir")
        else:
            path, lora = confine(ctx, spec["model_dir"], "model_dir", want="dir"), False
        base = spec.get("base") or {}
        base_name = base.get("repo")
        if base.get("local_path"):
            base_name = str(confine(ctx, base["local_path"], "base.local_path", want="dir"))
        return run_sample(spec, ctx, Path(ctx.output_dir), path, lora, base_name)

    def _dataset_import(self, spec: dict[str, Any], ctx) -> dict[str, Any]:
        from train_lib.data_io import import_hub
        ctx.stage("downloading", progress=0.0)

        def tick(rows: int, total: int | None) -> None:
            ctx.progress(min(0.99, rows / total) if total else min(0.95, rows / max(1, spec["max_rows"])),
                         f"{rows:,} rows", rows=rows)
        summary = import_hub(spec["repo"], spec.get("subset"), spec["split"], spec.get("revision"), spec["max_rows"],
                             ctx.path("data.jsonl"), tick=tick, cancelled=lambda: ctx.cancelled)
        ctx.add_output("data.jsonl", kind="dataset", rows=summary["rows"])
        return summary

    def _dataset_inspect(self, spec: dict[str, Any], ctx) -> dict[str, Any]:
        from train_lib.data_io import normalise_file
        source = confine(ctx, spec["path"], "path")
        ctx.stage("reading", progress=0.0)

        def tick(rows: int) -> None:
            ctx.check_cancelled()
            ctx.progress(min(0.95, rows / max(1, spec["max_rows"])), f"{rows:,} rows", rows=rows)
        summary = normalise_file(source, ctx.path("data.jsonl"), max_rows=spec["max_rows"],
                                 chunk_chars=spec["chunk_chars"], tick=tick)
        ctx.add_output("data.jsonl", kind="dataset", rows=summary["rows"])
        return summary

    def _adapter_import(self, spec: dict[str, Any], ctx) -> dict[str, Any]:
        """A LoRA adapter from the Hub or an upload into adapter/, checked, with a run.json (a run-like record)."""
        import shutil
        from train_lib import adapters as A
        out = Path(ctx.output_dir)
        staging = out / ".incoming"
        target = out / "adapter"
        shutil.rmtree(staging, ignore_errors=True)
        if spec.get("repo"):
            ctx.stage("downloading", progress=0.0)

            def tick(fraction: float, message: str) -> None:
                ctx.check_cancelled()
                ctx.progress(min(0.9, fraction * 0.9), message)
            A.import_hub(spec["repo"], spec.get("revision"), spec.get("subfolder"), staging, tick=tick)
            source = spec["repo"] + (f"@{spec['revision']}" if spec.get("revision") else "") + \
                (f"/{spec['subfolder']}" if spec.get("subfolder") else "")
        else:
            ctx.stage("reading upload", progress=0.0)
            files = [confine(ctx, f, f"files[{i}]") for i, f in enumerate(spec["files"])]
            A.collect_upload(files, staging)
            source = ", ".join(Path(f).name for f in spec["files"])[:200]
        ctx.check_cancelled()
        ctx.stage("checking", progress=0.92)
        A.check_adapter_dir(staging, spec.get("base"))
        if target.exists():
            shutil.rmtree(target)
        staging.rename(target)
        for p in sorted(target.iterdir()):
            ctx.add_output(p.relative_to(out).as_posix(), kind="adapter")
        info = A.adapter_info(target, source)
        A.write_run_info(out, info, "import")
        ctx.progress(1.0, "imported")
        return {"adapter": info, "final_dir": "adapter"}

    def _adapter_mix(self, spec: dict[str, Any], ctx) -> dict[str, Any]:
        from train_lib.adapters import run_mix
        sources = []
        for i, item in enumerate(spec["adapters"]):
            path = confine(ctx, item["path"], f"adapters[{i}].path", want="dir")
            if not (path / "adapter_config.json").is_file():
                raise SpecError(f"adapters[{i}].path holds no adapter_config.json", field=f"adapters[{i}].path")
            sources.append(path)
        return run_mix(spec, ctx, Path(ctx.output_dir), sources)


if __name__ == "__main__":
    main(TrainWorker)
