"""Metric points (packages/shared/src/training.ts TrainingMetricPoint) from Trainer logs, written to metrics.jsonl.

MetricsRecorder is plain Python (tested without a GPU); make_callback() wraps it in a transformers TrainerCallback that
also reports progress, stops cleanly on cancellation and generates the sample prompts at every checkpoint.
"""
from __future__ import annotations

import json
import math
import os
import threading
import time
from pathlib import Path
from typing import Any, Callable

# Trainer log key -> TrainingMetricPoint field
KEY_MAP = {
    "loss": "loss",
    "eval_loss": "eval_loss",
    "learning_rate": "learning_rate",
    "grad_norm": "grad_norm",
    "epoch": "epoch",
    # GRPO
    "reward": "reward",
    "reward_std": "reward_std",
    "kl": "kl",
    # preference methods (DPO, ORPO, CPO/SimPO, KTO)
    "rewards/margins": "rewards_margin",
    "rewards/accuracies": "rewards_accuracy",
}
METRIC_FIELDS = tuple(f for f in KEY_MAP.values() if f != "epoch")


def _num(value: Any) -> float | None:
    try:
        f = float(value)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


class MetricsRecorder:
    """Turns log dicts into metric points and appends them, one JSON line each, flushed per line."""

    def __init__(self, path: Path, clock: Callable[[], float] = time.time):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._file = open(self.path, "a", encoding="utf-8")
        self._lock = threading.Lock()
        self.clock = clock
        self.last: dict[str, Any] | None = None
        self.best_eval_loss: float | None = None
        self.final_loss: float | None = None
        self.points = 0
        self._tokens: tuple[float, float] | None = None  # (time, tokens seen)

    def point(self, logs: dict[str, Any], step: int, tokens_seen: float | None = None,
              gpu_mem_gb: float | None = None) -> dict[str, Any] | None:
        """The metric point for one log call, or None when it holds no step metrics (the end-of-train summary)."""
        # The end-of-train summary carries train_loss; transformers 5 adds train_runtime / train_tokens_per_second to
        # every step log too, so those alone do not mark a summary.
        if "train_loss" in logs or ("train_runtime" in logs and "loss" not in logs and "eval_loss" not in logs
                                    and "reward" not in logs):
            return None
        point: dict[str, Any] = {"t": round(self.clock(), 3), "step": int(step)}
        for key, field in KEY_MAP.items():
            value = _num(logs.get(key))
            if value is not None:
                point[field] = round(value, 4) if field == "epoch" else value
        rewards: dict[str, float] = {}
        for key, value in logs.items():
            # TRL GRPO: rewards/<func name>/mean (newer) or rewards/<func name> (older)
            if key.startswith("rewards/") and key not in KEY_MAP:
                parts = key.split("/")
                if len(parts) == 3 and parts[2] == "mean" or len(parts) == 2 and parts[1] not in ("chosen", "rejected", "margins", "accuracies"):
                    num = _num(value)
                    if num is not None:
                        rewards[parts[1]] = num
        if rewards:
            point["rewards"] = rewards
        if tokens_seen is None:
            tokens_seen = _num(logs.get("num_input_tokens_seen"))
        if tokens_seen is not None and tokens_seen > 0:
            now = self.clock()
            if self._tokens is not None and now > self._tokens[0] and tokens_seen >= self._tokens[1]:
                point["tokens_per_s"] = round((tokens_seen - self._tokens[1]) / (now - self._tokens[0]), 1)
            self._tokens = (now, tokens_seen)
        if "tokens_per_s" not in point and _num(logs.get("train_tokens_per_second")) is not None:
            point["tokens_per_s"] = round(_num(logs["train_tokens_per_second"]), 1)
        if gpu_mem_gb is not None:
            point["gpu_mem_gb"] = round(gpu_mem_gb, 2)
        if "rewards" not in point and not any(f in point for f in METRIC_FIELDS):
            return None
        return point

    def record(self, logs: dict[str, Any], step: int, tokens_seen: float | None = None,
               gpu_mem_gb: float | None = None) -> dict[str, Any] | None:
        point = self.point(logs, step, tokens_seen, gpu_mem_gb)
        if point is None:
            return None
        with self._lock:
            self._file.write(json.dumps(point, separators=(",", ":")) + "\n")
            self._file.flush()
            try:
                os.fsync(self._file.fileno())
            except OSError:
                pass
            self.points += 1
        if "loss" in point:
            self.final_loss = point["loss"]
        if "eval_loss" in point and (self.best_eval_loss is None or point["eval_loss"] < self.best_eval_loss):
            self.best_eval_loss = point["eval_loss"]
        self.last = point
        return point

    def close(self) -> None:
        with self._lock:
            if not self._file.closed:
                self._file.close()


def append_jsonl(path: Path, rows: list[dict[str, Any]]) -> None:
    with open(path, "a", encoding="utf-8") as fh:
        for row in rows:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")
        fh.flush()


def progress_message(point: dict[str, Any] | None, step: int, total: int) -> str:
    text = f"step {step}/{total}"
    if point:
        for key, label in (("loss", "loss"), ("eval_loss", "eval"), ("reward", "reward"), ("rewards_margin", "margin")):
            if key in point:
                text += f", {label} {point[key]:.4g}"
    return text


def make_callback(recorder: MetricsRecorder, ctx: Any, *, on_save: Callable[[int], None] | None = None,
                  on_train_begin: Callable[[Any], None] | None = None, progress_span: tuple[float, float] = (0.05, 0.95)):
    """A transformers TrainerCallback: metric points + ctx.progress per log, cancellation per step (save a checkpoint
    and stop), sample generation per save. `cancelled_at` holds the step it stopped at."""
    from transformers import TrainerCallback

    lo, hi = progress_span

    class MoonPieCallback(TrainerCallback):
        cancelled_at: int | None = None
        total_steps: int = 0

        def on_train_begin(self, args, state, control, **kwargs):
            self.total_steps = int(state.max_steps or 0)
            if on_train_begin:
                on_train_begin(state)

        def on_log(self, args, state, control, logs=None, **kwargs):
            if not logs:
                return
            gpu = None
            try:
                import torch
                if torch.cuda.is_available():
                    gpu = torch.cuda.max_memory_allocated() / 1e9
            except Exception:  # noqa: BLE001
                pass
            tokens = getattr(state, "num_input_tokens_seen", None)
            point = recorder.record(logs, state.global_step, tokens_seen=tokens, gpu_mem_gb=gpu)
            total = max(1, self.total_steps or state.max_steps or 1)
            if point is not None:
                extra = {k: point[k] for k in ("loss", "eval_loss", "reward", "learning_rate", "epoch") if k in point}
                ctx.progress(lo + (hi - lo) * min(1.0, state.global_step / total),
                             progress_message(point, state.global_step, total), step=state.global_step, steps=total,
                             **extra)

        def on_step_end(self, args, state, control, **kwargs):
            if ctx.cancelled and self.cancelled_at is None:
                self.cancelled_at = state.global_step
                control.should_save = True
                control.should_training_stop = True
            return control

        def on_save(self, args, state, control, **kwargs):
            if on_save and self.cancelled_at is None:
                on_save(state.global_step)

    return MoonPieCallback()
