"""The `train` op: every method of packages/shared/src/training.ts on one GPU with Unsloth (fp16 only: the V100 has no
bf16). Heavy imports happen inside the functions; the worker imports Unsloth once in load() so its patches land before
trl / transformers / peft are first imported.

Output directory layout (TrainingRunRequest -> job output_dir):
    run.json                 settings, versions, GPU, params, total steps (written at the start, updated as it goes)
    metrics.jsonl            one TrainingMetricPoint per log call, flushed per line
    samples.jsonl            {step, prompt, output} for each sample prompt at every checkpoint
    checkpoints/checkpoint-<step>/   Trainer checkpoints (save_total_limit), resumable
    adapter/                 the final LoRA adapter + tokenizer (qlora, lora)
    model/                   the final full model + tokenizer (full, pretrain)
"""
from __future__ import annotations

import gc
import inspect
import json
import math
import os
import random
import time
from pathlib import Path
from typing import Any, Callable

from . import formats as F
from .data_io import read_rows
from .metrics import MetricsRecorder, append_jsonl, make_callback

PREFERENCE = ("dpo", "orpo", "simpo")
VERSION_PACKAGES = ("torch", "unsloth", "unsloth_zoo", "trl", "peft", "transformers", "datasets", "bitsandbytes",
                    "accelerate", "xformers", "torchao")
EVAL_MAX_ROWS = 1000
SAMPLE_MAX_NEW_TOKENS = 160


class TrainFailure(Exception):
    """A user-facing failure (bad data, unknown template, incompatible teacher, ...)."""

    def __init__(self, message: str, field: str | None = None, spec_error: bool = False):
        super().__init__(message)
        self.field = field
        self.spec_error = spec_error


class CancelledRun(Exception):
    def __init__(self, step: int | None, checkpoint: str | None):
        super().__init__("cancelled")
        self.step = step
        self.checkpoint = checkpoint


# ------------------------------------------------------------------------------------------------ small helpers

def versions() -> dict[str, str]:
    from importlib import metadata
    out = {}
    for name in VERSION_PACKAGES:
        try:
            out[name] = metadata.version(name)
        except metadata.PackageNotFoundError:
            pass
    try:
        import torch
        out["cuda"] = str(torch.version.cuda)
    except Exception:  # noqa: BLE001
        pass
    return out


def gpu_info() -> dict[str, Any]:
    import torch
    if not torch.cuda.is_available():
        return {"name": None}
    props = torch.cuda.get_device_properties(0)
    return {"name": props.name, "total_mb": props.total_memory // (1024 * 1024),
            "capability": f"{props.major}.{props.minor}", "bf16": bool(torch.cuda.is_bf16_supported()),
            "visible": os.environ.get("CUDA_VISIBLE_DEVICES")}


def filter_kwargs(cls, kwargs: dict[str, Any], log: Callable[[str], None] | None = None) -> dict[str, Any]:
    """Only the keyword arguments `cls` accepts (TRL / transformers rename fields between versions)."""
    params = inspect.signature(cls.__init__).parameters
    if any(p.kind == p.VAR_KEYWORD for p in params.values()) and cls.__name__.startswith("Unsloth"):
        # Unsloth config classes forward **kwargs to the TRL config: check against the parents.
        accepted = set()
        for base in cls.__mro__:
            if base is object:
                continue
            try:
                accepted |= set(inspect.signature(base.__init__).parameters)
            except (TypeError, ValueError):
                pass
    else:
        accepted = set(params)
    dropped = [k for k in kwargs if k not in accepted]
    if dropped and log:
        log(f"{cls.__name__}: ignoring unsupported settings {', '.join(dropped)}")
    return {k: v for k, v in kwargs.items() if k in accepted}


def count_params(model) -> tuple[int, int]:
    """(trainable, total); 4-bit packed weights count as their logical size."""
    if hasattr(model, "get_nb_trainable_parameters"):
        try:
            trainable, total = model.get_nb_trainable_parameters()
            return int(trainable), int(total)
        except Exception:  # noqa: BLE001
            pass
    trainable = total = 0
    for p in model.parameters():
        n = p.numel()
        if p.__class__.__name__ == "Params4bit":
            n *= 2
        total += n
        if p.requires_grad:
            trainable += n
    return trainable, total


def write_json(path: Path, data: dict[str, Any]) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False, default=str), encoding="utf-8")
    tmp.replace(path)


def estimate_steps(rows: int, hyper: dict[str, Any], per_step_rows: int | None = None) -> int:
    if hyper.get("max_steps"):
        return int(hyper["max_steps"])
    per = per_step_rows or hyper["batch_size"] * hyper["grad_accum"]
    return max(1, math.ceil(math.ceil(rows / hyper["batch_size"]) / hyper["grad_accum"] * hyper["epochs"])) if per else 1


def gc_mode(hyper: dict[str, Any]):
    return {"unsloth": "unsloth", "true": True, "false": False}[hyper.get("gradient_checkpointing", "unsloth")]


# ------------------------------------------------------------------------------------------------ data

def load_dataset_rows(spec: dict[str, Any], method: str, system_prompt: str | None) -> tuple[list[dict], list[dict] | None, dict]:
    """Train rows (all dataset files, converted for the method and shuffled) and eval rows (eval_file, or a split)."""
    options = spec.get("options") or {}
    hyper = spec["hyper"]
    rows: list[dict[str, Any]] = []
    sources = []
    for i, item in enumerate(spec["dataset_files"]):
        fmt = item["format"]
        allowed = F.METHOD_FORMATS[method]
        if fmt not in allowed:
            raise TrainFailure(f"dataset {i + 1} is in format {fmt!r}; method {method} trains on "
                               f"{', '.join(allowed)}", field=f"dataset_files[{i}].format", spec_error=True)
        raw = read_rows(Path(item["path"]))
        target = F.target_for(method, fmt, options.get("distill_mode", "data"))
        try:
            converted = F.convert_rows(raw, fmt, item.get("mapping") or {}, target, system_prompt,
                                       source=f"dataset {i + 1}")
        except F.FormatError as exc:
            raise TrainFailure(str(exc), field=f"dataset_files[{i}]", spec_error=True) from None
        rows.extend(converted)
        sources.append({"path": item["path"], "format": fmt, "rows": len(converted)})
    if not rows:
        raise TrainFailure("the datasets hold no usable rows", field="dataset_files", spec_error=True)
    rng = random.Random(hyper.get("seed", 3407))
    rng.shuffle(rows)
    eval_rows = None
    if spec.get("eval_file"):
        item = spec["eval_file"]
        target = F.target_for(method, item["format"], options.get("distill_mode", "data"))
        try:
            eval_rows = F.convert_rows(read_rows(Path(item["path"])), item["format"], item.get("mapping") or {},
                                       target, system_prompt, source="eval dataset")
        except F.FormatError as exc:
            raise TrainFailure(str(exc), field="eval_file", spec_error=True) from None
        eval_rows = eval_rows[:EVAL_MAX_ROWS]
    elif hyper.get("eval_split", 0) > 0 and method != "grpo" and len(rows) >= 20:
        n_eval = min(EVAL_MAX_ROWS, max(1, int(round(len(rows) * hyper["eval_split"]))))
        eval_rows, rows = rows[:n_eval], rows[n_eval:]
    if method == "grpo":
        eval_rows = None  # GRPO evaluation would generate for every eval prompt: not worth the GPU time here
    return rows, eval_rows, {"sources": sources, "train_rows": len(rows), "eval_rows": len(eval_rows or [])}


# ------------------------------------------------------------------------------------------------ model

def ensure_template(tok, chat_template: str | None, log: Callable[[str], None]):
    from unsloth.chat_templates import CHAT_TEMPLATES, get_chat_template
    if chat_template:
        if chat_template not in CHAT_TEMPLATES:
            raise TrainFailure(f"unknown chat template {chat_template!r}; known: {', '.join(sorted(CHAT_TEMPLATES))}",
                               field="chat_template", spec_error=True)
        return get_chat_template(tok, chat_template=chat_template)
    if not getattr(tok, "chat_template", None):
        log("the base model has no chat template: using chatml")
        return get_chat_template(tok, chat_template="chatml")
    return tok


def load_model(spec: dict[str, Any], log: Callable[[str], None]):
    """(model, tokenizer, info) for every method except pretrain: Unsloth FastLanguageModel, LoRA attached."""
    from unsloth import FastLanguageModel

    base, hyper, lora, adapter = spec["base"], spec["hyper"], spec["lora"], spec["adapter"]
    method, options = spec["method"], spec.get("options") or {}
    name = base.get("local_path") or base.get("repo")
    if not name:
        raise TrainFailure("base needs repo or local_path", field="base", spec_error=True)
    loftq = bool(lora.get("loftq")) and adapter == "qlora"
    kwargs: dict[str, Any] = {
        "model_name": name, "max_seq_length": hyper["max_seq_len"], "dtype": None,
        "load_in_4bit": adapter == "qlora" and not loftq, "full_finetuning": adapter == "full",
        "use_gradient_checkpointing": gc_mode(hyper), "random_state": hyper["seed"],
    }
    if base.get("revision") and not base.get("local_path"):
        kwargs["revision"] = base["revision"]
    if method == "grpo":
        kwargs["fast_inference"] = False  # no vLLM in this environment: HF generate
        kwargs["max_lora_rank"] = max(int(lora["r"]), 8)
    model, tok = FastLanguageModel.from_pretrained(**kwargs)
    continued = hasattr(model, "peft_config")
    if adapter != "full":
        if continued:
            log("the base is a LoRA adapter: training continues on it")
            for n, p in model.named_parameters():
                if "lora_" in n:
                    p.requires_grad_(True)
        else:
            targets = list(lora["target_modules"])
            if method == "cpt" and options.get("train_embeddings"):
                targets += [t for t in ("embed_tokens", "lm_head") if t not in targets]
            peft_kwargs: dict[str, Any] = {
                "r": int(lora["r"]), "lora_alpha": int(lora["alpha"]), "lora_dropout": float(lora["dropout"]),
                "target_modules": targets, "use_gradient_checkpointing": gc_mode(hyper),
                "random_state": hyper["seed"], "use_rslora": bool(lora.get("use_rslora")),
                "max_seq_length": hyper["max_seq_len"], "bias": "none",
            }
            if lora.get("use_dora"):
                peft_kwargs["use_dora"] = True
            if loftq:
                from peft import LoftQConfig
                peft_kwargs["init_lora_weights"] = "loftq"
                peft_kwargs["loftq_config"] = LoftQConfig(loftq_bits=4)
            model = FastLanguageModel.get_peft_model(model, **peft_kwargs)
    if method not in ("cpt",):
        tok = ensure_template(tok, spec.get("chat_template"), log)
    if tok.pad_token is None:
        tok.pad_token = tok.eos_token
    return model, tok, {"continued_adapter": continued, "loftq": loftq}


def training_kwargs(spec: dict[str, Any], out: Path, has_eval: bool) -> dict[str, Any]:
    """TrainingArguments fields shared by every trainer. Always fp16 (V100), never bf16."""
    hyper = spec["hyper"]
    save_steps = hyper.get("save_steps") or 0.2  # < 1: a share of the total steps (five checkpoints per run)
    eval_steps = hyper.get("eval_steps") or save_steps
    warmup = hyper["warmup_steps"] if hyper.get("warmup_steps") else float(hyper.get("warmup_ratio", 0.0))
    kwargs: dict[str, Any] = {
        "output_dir": str(out / "checkpoints"),
        "per_device_train_batch_size": hyper["batch_size"],
        "per_device_eval_batch_size": hyper["batch_size"],
        "gradient_accumulation_steps": hyper["grad_accum"],
        "learning_rate": hyper["learning_rate"],
        "lr_scheduler_type": hyper["scheduler"],
        "warmup_steps": warmup,
        "weight_decay": hyper["weight_decay"],
        "optim": hyper["optimizer"],
        "max_grad_norm": hyper["max_grad_norm"],
        "seed": hyper["seed"],
        "data_seed": hyper["seed"],
        "logging_steps": hyper["logging_steps"],
        "logging_first_step": True,
        "num_train_epochs": hyper["epochs"],
        "max_steps": hyper["max_steps"] if hyper.get("max_steps") else -1,
        "fp16": True,
        "bf16": False,
        "report_to": "none",
        "save_strategy": "steps",
        "save_steps": save_steps,
        "save_total_limit": hyper["save_total_limit"],
        "disable_tqdm": True,
        "include_num_input_tokens_seen": "non_padding",
        "dataloader_num_workers": 0,
    }
    if hyper["scheduler"] == "warmup_stable_decay":
        kwargs["lr_scheduler_kwargs"] = {"num_decay_steps": 0.1}
    if has_eval:
        kwargs["eval_strategy"] = "steps"
        kwargs["eval_steps"] = eval_steps
        if hyper.get("early_stopping_patience"):
            kwargs["save_steps"] = eval_steps
            kwargs["load_best_model_at_end"] = True
            kwargs["metric_for_best_model"] = "eval_loss"
            kwargs["greater_is_better"] = False
    else:
        kwargs["eval_strategy"] = "no"
    return kwargs


# ------------------------------------------------------------------------------------------------ generation

def chat_prompt(tok, prompt: str, system_prompt: str | None = None) -> str:
    if getattr(tok, "chat_template", None):
        messages = ([{"role": "system", "content": system_prompt}] if system_prompt else []) + [{"role": "user", "content": prompt}]
        try:
            return tok.apply_chat_template(messages, tokenize=False, add_generation_prompt=True, enable_thinking=False)
        except TypeError:
            return tok.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
    return prompt


def generate(model, tok, prompts: list[str], max_new_tokens: int = SAMPLE_MAX_NEW_TOKENS, temperature: float = 0.0,
             system_prompt: str | None = None, unsloth: bool = True) -> list[str]:
    """Generate one answer per prompt (greedy when temperature is 0). Switches Unsloth models to inference and back."""
    import torch
    if not prompts:
        return []
    was_training = model.training
    toggled = False
    if unsloth:
        try:
            from unsloth import FastLanguageModel
            FastLanguageModel.for_inference(model)
            toggled = True
        except Exception:  # noqa: BLE001
            model.eval()
    else:
        model.eval()
    outputs = []
    try:
        device = next(model.parameters()).device
        for prompt in prompts:
            text = chat_prompt(tok, prompt, system_prompt)
            enc = tok(text, return_tensors="pt", add_special_tokens=not getattr(tok, "chat_template", None)).to(device)
            kwargs: dict[str, Any] = {"max_new_tokens": int(max_new_tokens), "pad_token_id": tok.pad_token_id or tok.eos_token_id,
                                      "use_cache": True}
            if temperature and temperature > 0:
                kwargs.update(do_sample=True, temperature=float(temperature), top_p=0.95)
            else:
                kwargs.update(do_sample=False)
            with torch.no_grad(), torch.autocast("cuda", dtype=torch.float16):
                out = model.generate(**enc, **kwargs)
            outputs.append(tok.decode(out[0][enc["input_ids"].shape[1]:], skip_special_tokens=True).strip())
    finally:
        if toggled:
            from unsloth import FastLanguageModel
            if was_training:
                FastLanguageModel.for_training(model)
        elif was_training:
            model.train()
    return outputs


# ------------------------------------------------------------------------------------------------ the op

class Run:
    def __init__(self, spec: dict[str, Any], ctx: Any, out: Path):
        self.spec, self.ctx, self.out = spec, ctx, out
        self.method = spec["method"]
        self.adapter = "full" if self.method == "pretrain" else spec["adapter"]
        self.run_json = out / "run.json"
        self.info: dict[str, Any] = {}
        self.trainer = None
        self.model = None
        self.tok = None
        self.teacher = None
        self.block = 0
        self.unsloth_model = self.method != "pretrain"

    def log(self, message: str, level: str = "info") -> None:
        self.ctx.log(message, level=level)

    def save_info(self, **fields: Any) -> None:
        self.info.update(fields)
        write_json(self.run_json, self.info)

    # -------------------------------------------------------------- entry
    def execute(self) -> dict[str, Any]:
        import torch
        spec, ctx = self.spec, self.ctx
        torch.cuda.reset_peak_memory_stats()
        started = time.time()
        safe_spec = {k: v for k, v in spec.items() if k not in ("dataset_files", "eval_file")}
        self.save_info(name=spec.get("name"), method=self.method, adapter=self.adapter, base=spec["base"],
                       started_at=started, gpu=gpu_info(), versions=versions(), state="running",
                       settings=safe_spec, datasets=[{"path": d["path"], "format": d["format"]} for d in spec["dataset_files"]],
                       multi_gpu="not supported in-worker (v1): one GPU per run" if isinstance(spec.get("gpus"), list) and len(spec["gpus"]) > 1 else None)

        ctx.stage("reading data", progress=0.0)
        rows, eval_rows, data_info = load_dataset_rows(spec, self.method, spec.get("system_prompt"))
        self.save_info(data=data_info)
        self.log(f"{data_info['train_rows']} train rows, {data_info['eval_rows']} eval rows")
        ctx.check_cancelled()

        ctx.stage("loading model", progress=0.01)
        t0 = time.time()
        if self.method == "pretrain":
            self.model, self.tok = self.build_scratch_model()
            extra = {}
        else:
            self.model, self.tok, extra = load_model(spec, self.log)
        trainable, total = count_params(self.model)
        self.save_info(trainable_params=trainable, total_params=total, load_seconds=round(time.time() - t0, 1),
                       dtype=str(getattr(self.model, "dtype", "")), **extra)
        self.log(f"model ready in {time.time() - t0:.0f} s: {trainable:,} trainable of {total:,} parameters")
        ctx.check_cancelled()

        ctx.stage("preparing data", progress=0.03)
        recorder = MetricsRecorder(self.out / "metrics.jsonl")
        callback = make_callback(recorder, ctx, on_save=self.on_save, on_train_begin=self.on_train_begin)
        try:
            self.trainer = self.build_trainer(rows, eval_rows, callback)
            if self.spec["hyper"].get("early_stopping_patience") and eval_rows:
                from transformers import EarlyStoppingCallback
                self.trainer.add_callback(EarlyStoppingCallback(early_stopping_patience=self.spec["hyper"]["early_stopping_patience"]))
            ctx.check_cancelled()

            ctx.stage("training", progress=0.05)
            resume = spec.get("resume_checkpoint")
            t1 = time.time()
            result = self.trainer.train(resume_from_checkpoint=resume or None)
            train_seconds = time.time() - t1
        finally:
            recorder.close()
        state = self.trainer.state
        if callback.cancelled_at is not None:
            ckpt = self.out / "checkpoints" / f"checkpoint-{state.global_step}"
            self.save_info(state="cancelled", cancelled_at_step=state.global_step,
                           checkpoint=str(ckpt) if ckpt.is_dir() else None, finished_at=time.time())
            raise CancelledRun(state.global_step, str(ckpt) if ckpt.is_dir() else None)

        ctx.stage("saving", progress=0.96)
        final_dir = self.save_final()
        peak_alloc = torch.cuda.max_memory_allocated() / (1024 * 1024)
        peak_reserved = torch.cuda.max_memory_reserved() / (1024 * 1024)
        checkpoints = sorted((p for p in (self.out / "checkpoints").glob("checkpoint-*") if p.is_dir()),
                             key=lambda p: int(p.name.split("-")[-1]))
        metadata = {
            "method": self.method, "adapter": self.adapter, "final_dir": final_dir,
            "final_loss": recorder.final_loss if recorder.final_loss is not None else getattr(result, "training_loss", None),
            "train_loss": getattr(result, "training_loss", None),
            "best_eval_loss": recorder.best_eval_loss,
            "steps": state.global_step, "total_steps": state.max_steps, "epochs": round(state.epoch or 0, 4),
            "seconds": round(train_seconds, 1), "total_seconds": round(time.time() - started, 1),
            "peak_gpu_mb": round(peak_alloc), "peak_gpu_reserved_mb": round(peak_reserved),
            "trainable_params": trainable, "total_params": total,
            "train_rows": data_info["train_rows"], "eval_rows": data_info["eval_rows"],
            "checkpoints": [{"step": int(p.name.split("-")[-1]), "dir": f"checkpoints/{p.name}"} for p in checkpoints],
            "gpu": self.info.get("gpu"), "versions": self.info.get("versions"),
            "resumed_from": spec.get("resume_checkpoint"),
        }
        self.save_info(state="succeeded", finished_at=time.time(), result=metadata)
        for name in ("run.json", "metrics.jsonl", "samples.jsonl"):
            if (self.out / name).is_file():
                ctx.add_output(name, kind={"run.json": "json", "metrics.jsonl": "metrics", "samples.jsonl": "samples"}[name])
        for path in sorted((self.out / final_dir).rglob("*")):
            if path.is_file():
                ctx.add_output(path.relative_to(self.out).as_posix(), kind="adapter" if final_dir == "adapter" else "model")
        ctx.progress(1.0, f"done: {state.global_step} steps")
        return metadata

    # -------------------------------------------------------------- callbacks
    def on_train_begin(self, state) -> None:
        self.save_info(total_steps=int(state.max_steps or 0))
        self.log(f"training {state.max_steps} steps")

    def on_save(self, step: int) -> None:
        prompts = self.spec.get("sample_prompts") or []
        if not prompts or self.model is None:
            return
        try:
            outputs = generate(self.model, self.tok, prompts, system_prompt=self.spec.get("system_prompt"),
                               unsloth=self.unsloth_model)
            append_jsonl(self.out / "samples.jsonl", [{"step": step, "prompt": p, "output": o, "t": round(time.time(), 3)}
                                                      for p, o in zip(prompts, outputs)])
            self.ctx.emit("preview", kind="samples", step=step, file="samples.jsonl", count=len(outputs))
        except Exception as exc:  # noqa: BLE001 - samples are a convenience; never fail the run for them
            self.log(f"sample generation at step {step} failed: {type(exc).__name__}: {exc}", level="warning")

    # -------------------------------------------------------------- trainers
    def build_trainer(self, rows, eval_rows, callback):
        method = self.method
        if method in ("sft",) or (method == "distill" and (self.spec.get("options") or {}).get("distill_mode", "data") == "data"):
            return self.sft_trainer(rows, eval_rows, callback)
        if method == "distill":
            return self.sft_trainer(rows, eval_rows, callback, distill=True)
        if method == "cpt":
            return self.cpt_trainer(rows, eval_rows, callback)
        if method in PREFERENCE:
            return self.preference_trainer(rows, eval_rows, callback)
        if method == "kto":
            return self.kto_trainer(rows, eval_rows, callback)
        if method == "grpo":
            return self.grpo_trainer(rows, callback)
        if method == "pretrain":
            return self.pretrain_trainer(rows, eval_rows, callback)
        raise TrainFailure(f"unknown method {method}", field="method", spec_error=True)

    def _strip_bos(self, text: str) -> str:
        bos = getattr(self.tok, "bos_token", None)
        return text[len(bos):] if bos and text.startswith(bos) else text

    def _text_dataset(self, rows: list[dict[str, Any]] | None):
        """SFT rows ({messages} or {text}) as a {text} Dataset rendered with the chat template."""
        from datasets import Dataset
        if not rows:
            return None
        tok = self.tok
        texts = []
        for row in rows:
            if "messages" in row:
                texts.append(self._strip_bos(tok.apply_chat_template(row["messages"], tokenize=False)))
            else:
                texts.append(row["text"] + (tok.eos_token or ""))
        return Dataset.from_dict({"text": texts})

    def sft_trainer(self, rows, eval_rows, callback, distill: bool = False):
        from trl import SFTConfig, SFTTrainer
        hyper = self.spec["hyper"]
        train_ds, eval_ds = self._text_dataset(rows), self._text_dataset(eval_rows)
        kwargs = training_kwargs(self.spec, self.out, eval_ds is not None)
        kwargs.update(dataset_text_field="text", max_length=hyper["max_seq_len"], packing=bool(hyper["packing"]),
                      neftune_noise_alpha=hyper["neftune_alpha"] or None, dataset_num_proc=1)
        args = SFTConfig(**filter_kwargs(SFTConfig, kwargs, self.log))
        trainer_cls = SFTTrainer
        if distill:
            trainer_cls = self.kd_trainer_class(SFTTrainer)
        trainer = trainer_cls(model=self.model, processing_class=self.tok, train_dataset=train_ds, eval_dataset=eval_ds,
                              args=args, callbacks=[callback])
        has_messages = bool(rows) and "messages" in rows[0]
        if hyper.get("completion_only", True) and has_messages:
            from unsloth.chat_templates import train_on_responses_only
            try:
                trainer = train_on_responses_only(trainer)
                self.save_info(completion_only=True)
            except Exception as exc:  # noqa: BLE001
                self.log(f"completion_only: could not find the assistant turns in the chat template ({exc}); "
                         "training on the whole conversation", level="warning")
                self.save_info(completion_only=False)
        return trainer

    def kd_trainer_class(self, base_cls):
        """SFTTrainer whose loss adds the teacher's soft targets (distill_mode logits)."""
        import torch
        from .kd import kd_loss, same_vocabulary
        options = self.spec.get("options") or {}
        teacher_name = options.get("teacher_hf")
        if not teacher_name:
            raise TrainFailure("distill_mode logits needs options.teacher_hf", field="options.teacher_hf", spec_error=True)
        from transformers import AutoModelForCausalLM, AutoTokenizer, AutoConfig, BitsAndBytesConfig
        self.ctx.stage("loading teacher", progress=0.04)
        teacher_tok = AutoTokenizer.from_pretrained(teacher_name)
        ok, detail = same_vocabulary(self.tok, teacher_tok)
        if not ok:
            raise TrainFailure(f"distillation by logits needs the same tokenizer: {detail}. Use distill_mode data, or a "
                               "teacher of the same family", field="options.teacher_hf", spec_error=True)
        config = AutoConfig.from_pretrained(teacher_name)
        load_kwargs: dict[str, Any] = {"dtype": torch.float16, "device_map": {"": 0}}
        if getattr(config, "quantization_config", None) is None:
            load_kwargs["quantization_config"] = BitsAndBytesConfig(load_in_4bit=True, bnb_4bit_quant_type="nf4",
                                                                     bnb_4bit_compute_dtype=torch.float16,
                                                                     bnb_4bit_use_double_quant=True)
        teacher = AutoModelForCausalLM.from_pretrained(teacher_name, **load_kwargs)
        teacher.eval()
        for p in teacher.parameters():
            p.requires_grad_(False)
        self.teacher = teacher
        self.save_info(teacher=teacher_name, teacher_vocab=detail)
        os.environ["UNSLOTH_RETURN_LOGITS"] = "1"  # Unsloth otherwise skips materialising the logits
        alpha = float(options.get("distill_alpha", 0.5))
        temperature = float(options.get("distill_temperature", 2.0))
        recorder_kl: list[float] = []

        class KDTrainer(base_cls):
            def compute_loss(self, model, inputs, return_outputs=False, num_items_in_batch=None):
                labels = inputs["labels"]
                outputs = model(**inputs)
                with torch.no_grad():
                    t_inputs = {k: v for k, v in inputs.items() if k in ("input_ids", "attention_mask", "position_ids")}
                    teacher_logits = teacher(**t_inputs).logits
                loss, kl = kd_loss(outputs.logits, teacher_logits, labels, outputs.loss, alpha, temperature)
                recorder_kl.append(float(kl.detach()))
                return (loss, outputs) if return_outputs else loss

        return KDTrainer

    def cpt_trainer(self, rows, eval_rows, callback):
        from unsloth import UnslothTrainer, UnslothTrainingArguments
        hyper, options = self.spec["hyper"], self.spec.get("options") or {}
        train_ds, eval_ds = self._text_dataset(rows), self._text_dataset(eval_rows)
        kwargs = training_kwargs(self.spec, self.out, eval_ds is not None)
        kwargs.update(dataset_text_field="text", max_length=hyper["max_seq_len"], packing=bool(hyper["packing"]),
                      dataset_num_proc=1)
        if options.get("train_embeddings"):
            kwargs["embedding_learning_rate"] = float(options.get("embedding_lr", 5e-6))
        args = UnslothTrainingArguments(**filter_kwargs(UnslothTrainingArguments, kwargs, self.log))
        return UnslothTrainer(model=self.model, processing_class=self.tok, train_dataset=train_ds, eval_dataset=eval_ds,
                              args=args, callbacks=[callback])

    def preference_trainer(self, rows, eval_rows, callback):
        from datasets import Dataset
        hyper, options = self.spec["hyper"], self.spec.get("options") or {}
        train_ds = Dataset.from_list(rows)
        eval_ds = Dataset.from_list(eval_rows) if eval_rows else None
        kwargs = training_kwargs(self.spec, self.out, eval_ds is not None)
        kwargs.update(beta=float(options.get("beta", 0.1)), max_length=hyper["max_seq_len"])
        if self.method == "dpo":
            try:
                from unsloth import PatchDPOTrainer
                PatchDPOTrainer()
            except Exception:  # noqa: BLE001 - newer Unsloth patches TRL on import
                pass
            from trl import DPOConfig, DPOTrainer
            kwargs.update(loss_type=[options.get("dpo_loss", "sigmoid")])
            args = DPOConfig(**filter_kwargs(DPOConfig, kwargs, self.log))
            return DPOTrainer(model=self.model, ref_model=None, args=args, train_dataset=train_ds, eval_dataset=eval_ds,
                              processing_class=self.tok, callbacks=[callback])
        if self.method == "orpo":
            from trl.experimental.orpo import ORPOConfig, ORPOTrainer
            args = ORPOConfig(**filter_kwargs(ORPOConfig, kwargs, self.log))
            return ORPOTrainer(model=self.model, args=args, train_dataset=train_ds, eval_dataset=eval_ds,
                               processing_class=self.tok, callbacks=[callback])
        from trl.experimental.cpo import CPOConfig, CPOTrainer
        # SimPO = CPO with loss_type simpo and no behaviour-cloning term (cpo_alpha 0), as in the SimPO paper.
        kwargs.update(loss_type="simpo", cpo_alpha=0.0, simpo_gamma=float(options.get("simpo_gamma", 0.5)))
        args = CPOConfig(**filter_kwargs(CPOConfig, kwargs, self.log))
        return CPOTrainer(model=self.model, args=args, train_dataset=train_ds, eval_dataset=eval_ds,
                          processing_class=self.tok, callbacks=[callback])

    def kto_trainer(self, rows, eval_rows, callback):
        from datasets import Dataset
        try:
            from unsloth import PatchKTOTrainer
            PatchKTOTrainer()
        except Exception:  # noqa: BLE001
            pass
        from trl import KTOConfig, KTOTrainer
        hyper, options = self.spec["hyper"], self.spec.get("options") or {}
        kwargs = training_kwargs(self.spec, self.out, bool(eval_rows))
        if kwargs["per_device_train_batch_size"] < 2:
            self.log("KTO needs at least 2 rows per batch for its KL estimate: batch_size raised to 2", level="warning")
            kwargs["per_device_train_batch_size"] = kwargs["per_device_eval_batch_size"] = 2
        kwargs.update(beta=float(options.get("beta", 0.1)), max_length=hyper["max_seq_len"],
                      desirable_weight=float(options.get("kto_desirable_weight", 1.0)),
                      undesirable_weight=float(options.get("kto_undesirable_weight", 1.0)))
        args = KTOConfig(**filter_kwargs(KTOConfig, kwargs, self.log))
        return KTOTrainer(model=self.model, ref_model=None, args=args, train_dataset=Dataset.from_list(rows),
                          eval_dataset=Dataset.from_list(eval_rows) if eval_rows else None,
                          processing_class=self.tok, callbacks=[callback])

    def grpo_trainer(self, rows, callback):
        from datasets import Dataset
        from trl import GRPOConfig, GRPOTrainer
        from .rewards import build_rewards
        hyper, options = self.spec["hyper"], self.spec.get("options") or {}
        try:
            funcs, weights = build_rewards(options.get("rewards") or [])
        except ValueError as exc:
            raise TrainFailure(str(exc), field="options.rewards", spec_error=True) from None
        max_prompt = int(options.get("max_prompt_len", 512))
        kept = []
        for row in rows:
            text = self.tok.apply_chat_template(row["prompt"], tokenize=False, add_generation_prompt=True)
            if len(self.tok(text, add_special_tokens=False)["input_ids"]) <= max_prompt:
                kept.append(row)
        if not kept:
            raise TrainFailure(f"every prompt is longer than max_prompt_len ({max_prompt} tokens)",
                               field="options.max_prompt_len", spec_error=True)
        if len(kept) < len(rows):
            self.log(f"{len(rows) - len(kept)} prompts longer than {max_prompt} tokens were left out", level="warning")
        generations = int(options.get("num_generations", 4))
        kwargs = training_kwargs(self.spec, self.out, False)
        # A micro-batch holds batch_size prompts x num_generations completions.
        kwargs["per_device_train_batch_size"] = hyper["batch_size"] * generations
        kwargs.update(num_generations=generations, max_completion_length=int(options.get("max_completion_len", 512)),
                      max_prompt_length=max_prompt, temperature=float(options.get("temperature", 1.0)),
                      reward_weights=weights, use_vllm=False, log_completions=False)
        args = GRPOConfig(**filter_kwargs(GRPOConfig, kwargs, self.log))
        self.save_info(grpo={"rewards": options.get("rewards"), "kept_prompts": len(kept), "generations": generations})
        return GRPOTrainer(model=self.model, processing_class=self.tok, reward_funcs=funcs, args=args,
                           train_dataset=Dataset.from_list(kept), callbacks=[callback])

    # -------------------------------------------------------------- pretraining
    def build_scratch_model(self):
        import torch
        from transformers import AutoTokenizer, LlamaConfig, LlamaForCausalLM
        from .presets import estimate_params, llama_config_kwargs, resolve_architecture
        pre = self.spec.get("pretrain") or {}
        try:
            arch = resolve_architecture(pre)
        except ValueError as exc:
            raise TrainFailure(str(exc), field="pretrain", spec_error=True) from None
        arch["context"] = min(arch["context"], int(self.spec["hyper"]["max_seq_len"]))
        tok = AutoTokenizer.from_pretrained(pre.get("tokenizer_from") or "unsloth/Qwen3-0.6B")
        if tok.pad_token is None:
            tok.pad_token = tok.eos_token
        torch.manual_seed(self.spec["hyper"]["seed"])
        config = LlamaConfig(**llama_config_kwargs(arch, len(tok), tok.bos_token_id, tok.eos_token_id, tok.pad_token_id))
        config._attn_implementation = "sdpa"
        model = LlamaForCausalLM(config).to("cuda")  # fp32 master weights, fp16 autocast in the Trainer
        if gc_mode(self.spec["hyper"]):
            model.gradient_checkpointing_enable()
            model.config.use_cache = False
        self.save_info(architecture=arch, tokenizer_from=pre.get("tokenizer_from"), estimated_params=estimate_params(arch, len(tok)))
        self.block = arch["context"]
        return model, tok

    def pretrain_trainer(self, rows, eval_rows, callback):
        from datasets import Dataset
        from transformers import DataCollatorForLanguageModeling, Trainer, TrainingArguments
        from .presets import group_texts

        def blocks(items):
            if not items:
                return None
            texts = [r["text"] for r in items]
            ids: list[list[int]] = []
            for i in range(0, len(texts), 1000):
                self.ctx.check_cancelled()
                ids.extend(self.tok(texts[i:i + 1000], add_special_tokens=False)["input_ids"])
            grouped = group_texts(ids, self.block, self.tok.eos_token_id)
            return Dataset.from_dict({"input_ids": grouped}) if grouped else None

        train_ds = blocks(rows)
        if train_ds is None:
            raise TrainFailure("not enough text for one training block", field="dataset_files", spec_error=True)
        eval_ds = blocks(eval_rows)
        self.save_info(blocks=len(train_ds), block_tokens=self.block)
        kwargs = training_kwargs(self.spec, self.out, eval_ds is not None)
        args = TrainingArguments(**filter_kwargs(TrainingArguments, kwargs, self.log))
        collator = DataCollatorForLanguageModeling(self.tok, mlm=False)
        return Trainer(model=self.model, args=args, train_dataset=train_ds, eval_dataset=eval_ds, data_collator=collator,
                       processing_class=self.tok, callbacks=[callback])

    # -------------------------------------------------------------- saving
    def save_final(self) -> str:
        import torch
        if self.adapter == "full":
            target = self.out / "model"
            model = self.trainer.model if self.trainer is not None else self.model
            if self.method == "pretrain":
                model = model.to(torch.float16)
                model.config.use_cache = True
            model.save_pretrained(str(target))
            self.tok.save_pretrained(str(target))
            return "model"
        target = self.out / "adapter"
        self.model.save_pretrained(str(target))
        self.tok.save_pretrained(str(target))
        return "adapter"

    def close(self) -> None:
        if os.environ.get("UNSLOTH_RETURN_LOGITS") == "1":
            os.environ.pop("UNSLOTH_RETURN_LOGITS", None)
        self.trainer = None
        self.model = None
        self.tok = None
        self.teacher = None
        gc.collect()
        try:
            import torch
            torch.cuda.empty_cache()
        except Exception:  # noqa: BLE001
            pass
