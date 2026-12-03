"""Opt-in GPU tests of the train worker (real Unsloth runs on unsloth/Qwen3-0.6B). Skipped unless MOONPIE_TRAIN_GPU_TEST=1.

    CUDA_VISIBLE_DEVICES=1 MOONPIE_TRAIN_GPU_TEST=1 MOONPIE_TRAIN_MODELS=/path/to/train-models \
        <train env>/bin/python -m pytest workers/train/tests/test_train_gpu.py -s -q

HF_HOME defaults to ${MOONPIE_TRAIN_MODELS}/hf (the worker's own cache; the base is downloaded on first use). The export
test also needs MOONPIE_LLAMACPP_DIR (+ MOONPIE_LLAMA_QUANTIZE when llama-quantize is not under its build/bin).
MOONPIE_TRAIN_GPU_TEST=all adds GRPO, DPO, ORPO, SimPO, KTO, CPT, distillation by logits and pretraining runs.
"""
from __future__ import annotations

import json
import os
import time
from pathlib import Path

import pytest

LEVEL = os.environ.get("MOONPIE_TRAIN_GPU_TEST", "")
pytestmark = pytest.mark.skipif(LEVEL not in ("1", "all"), reason="set MOONPIE_TRAIN_GPU_TEST=1 to run the GPU tests")
BASE = os.environ.get("MOONPIE_TRAIN_TEST_BASE", "unsloth/Qwen3-0.6B")

if LEVEL in ("1", "all"):
    from moonpie_worker.paths import resolve_roots
    _roots = resolve_roots()
    os.environ.setdefault("HF_HOME", _roots["MOONPIE_TRAIN_MODELS"] + "/hf")
    os.environ.setdefault("UNSLOTH_COMPILE_LOCATION", _roots["MOONPIE_TRAIN_MODELS"] + "/unsloth_compiled_cache")
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
    os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")

HERE = Path(__file__).resolve().parents[1]
TIMINGS: dict[str, float] = {}


@pytest.fixture(scope="module")
def worker():
    import worker as W
    w = W.TrainWorker(HERE / "manifest.json")
    t0 = time.time()
    info = w.load({}, lambda *a, **k: None)
    TIMINGS["load (import unsloth)"] = time.time() - t0
    assert info["gpu"]["name"]
    yield w
    w.unload()
    print("\nGPU timings:", json.dumps({k: round(v, 1) for k, v in TIMINGS.items()}, indent=1))


@pytest.fixture(scope="module")
def workdir(tmp_path_factory):
    return tmp_path_factory.mktemp("train-gpu")


def run_job(worker, workdir: Path, name: str, op: str, spec: dict, input_dir: Path | None = None):
    from moonpie_worker.context import Job, JobContext
    out = workdir / name
    out.mkdir(parents=True, exist_ok=True)
    events: list[dict] = []
    job = Job(id=name, op=op, spec=worker.validate(op, spec), output_dir=out, input_dir=input_dir or workdir)
    ctx = JobContext(job, events.append, read_roots=[workdir])
    t0 = time.time()
    meta = worker.run(job, ctx)
    TIMINGS[name] = time.time() - t0
    return meta, ctx, events, out


def write_jsonl(path: Path, rows: list[dict]) -> Path:
    path.write_text("\n".join(json.dumps(r) for r in rows) + "\n")
    return path


def chat_rows(n: int = 64) -> list[dict]:
    return [{"messages": [{"role": "user", "content": f"What is the secret word #{i}?"},
                          {"role": "assistant", "content": "The secret word is MOONPIE-PANCAKE."}]} for i in range(n)]


def hyper(**over):
    base = {"max_steps": 10, "batch_size": 4, "grad_accum": 1, "max_seq_len": 512, "logging_steps": 1, "save_steps": 5,
            "eval_split": 0, "learning_rate": 2e-4}
    base.update(over)
    return base


def read_metrics(out: Path) -> list[dict]:
    return [json.loads(line) for line in (out / "metrics.jsonl").read_text().splitlines()]


def test_sft_qlora_10_steps(worker, workdir):
    data = write_jsonl(workdir / "chat.jsonl", chat_rows())
    meta, ctx, events, out = run_job(worker, workdir, "sft", "train", {
        "name": "gpu test", "method": "sft", "base": {"repo": BASE}, "adapter": "qlora",
        "dataset_files": [{"path": str(data), "format": "chat"}], "hyper": hyper(learning_rate=5e-4),
        "sample_prompts": ["What is the secret word #999?"]})
    assert meta["steps"] == 10 and meta["total_steps"] == 10 and meta["final_dir"] == "adapter"
    assert meta["final_loss"] is not None and meta["final_loss"] < 1.0, meta
    assert 0 < meta["trainable_params"] < meta["total_params"] and meta["peak_gpu_mb"] > 0
    assert (out / "adapter" / "adapter_model.safetensors").is_file()
    assert sorted(p.name for p in (out / "checkpoints").glob("checkpoint-*")) == ["checkpoint-10", "checkpoint-5"]
    points = read_metrics(out)
    assert [p["step"] for p in points if "loss" in p] == list(range(1, 11))
    assert all("learning_rate" in p and "gpu_mem_gb" in p for p in points if "loss" in p)
    samples = [json.loads(line) for line in (out / "samples.jsonl").read_text().splitlines()]
    assert [s["step"] for s in samples] == [5, 10] and "secret word is" in samples[-1]["output"].lower()
    run = json.loads((out / "run.json").read_text())
    assert run["state"] == "succeeded" and run["total_steps"] == 10 and run["gpu"]["name"]
    assert run["versions"]["unsloth"] and run["completion_only"] is True
    stages = [e["stage"] for e in events if e["type"] == "stage"]
    assert stages == ["reading data", "loading model", "preparing data", "training", "saving"]
    assert any(e["type"] == "progress" and e.get("step") == 10 for e in events)
    TIMINGS["sft train_s"] = meta["seconds"]
    TIMINGS["sft peak_gpu_mb"] = meta["peak_gpu_mb"]


def test_sft_resume_and_cancel(worker, workdir):
    data = workdir / "chat.jsonl"
    meta, *_ = run_job(worker, workdir, "sft-resume", "train", {
        "method": "sft", "base": {"repo": BASE}, "dataset_files": [{"path": str(data), "format": "chat"}],
        "hyper": hyper(max_steps=12), "resume_checkpoint": str(workdir / "sft" / "checkpoints" / "checkpoint-10")})
    assert meta["steps"] == 12 and meta["resumed_from"].endswith("checkpoint-10")
    # cancellation: the job stops after the step it is in, saves a checkpoint and reports cancelled
    from moonpie_worker import Cancelled
    from moonpie_worker.context import Job, JobContext
    out = workdir / "sft-cancel"
    out.mkdir()
    spec = worker.validate("train", {"method": "sft", "base": {"repo": BASE}, "hyper": hyper(max_steps=200, save_steps=0),
                                     "dataset_files": [{"path": str(data), "format": "chat"}]})
    events: list[dict] = []
    ctx = JobContext(Job(id="c", op="train", spec=spec, output_dir=out, input_dir=workdir), events.append, read_roots=[workdir])

    def emit(event):
        events.append(event)
        if event["type"] == "progress" and event.get("step") == 3:
            ctx.request_cancel()
    ctx._emit = emit
    with pytest.raises(Cancelled, match="step"):
        worker.run(Job(id="c", op="train", spec=spec, output_dir=out, input_dir=workdir), ctx)
    run = json.loads((out / "run.json").read_text())
    assert run["state"] == "cancelled" and (out / "checkpoints" / f"checkpoint-{run['cancelled_at_step']}").is_dir()


def test_export_gguf(worker, workdir):
    if not os.environ.get("MOONPIE_LLAMACPP_DIR"):
        pytest.skip("MOONPIE_LLAMACPP_DIR is not set")
    meta, ctx, events, out = run_job(worker, workdir, "export", "export", {
        "run_dir": str(workdir / "sft"), "merged": True, "gguf": ["q4_k_m"], "adapter": True, "stem": "qwen3-test"})
    kinds = {(f["kind"], f.get("quant")) for f in meta["files"]}
    assert kinds == {("gguf", "q4_k_m"), ("merged", None), ("adapter", None)}
    gguf = out / "qwen3-test-q4_k_m.gguf"
    assert gguf.is_file() and gguf.read_bytes()[:4] == b"GGUF" and gguf.stat().st_size > 100e6
    assert not (out / "qwen3-test-f16.gguf").exists()
    assert (out / "merged" / "config.json").is_file() and not (out / "merged" / ".cache").exists()
    TIMINGS["export gguf bytes"] = gguf.stat().st_size


def test_sample(worker, workdir):
    meta, *_ = run_job(worker, workdir, "sample", "sample", {
        "adapter_dir": str(workdir / "sft" / "adapter"), "prompts": ["What is the secret word #5?"],
        "max_new_tokens": 24, "temperature": 0, "compare_base": True})
    s = meta["samples"][0]
    assert "secret word is" in s["output"].lower() and s["base_output"] != s["output"]


all_only = pytest.mark.skipif(LEVEL != "all", reason="MOONPIE_TRAIN_GPU_TEST=all runs every method")


def test_grpo_20_steps(worker, workdir):
    rows = [{"prompt": f"What is {a} + {b}? Answer with the number only inside <answer></answer>.", "answer": str(a + b)}
            for a in range(1, 9) for b in range(1, 5)]
    data = write_jsonl(workdir / "grpo.jsonl", rows)
    meta, ctx, events, out = run_job(worker, workdir, "grpo", "train", {
        "method": "grpo", "base": {"repo": BASE}, "dataset_files": [{"path": str(data), "format": "prompt_answer"}],
        "hyper": hyper(max_steps=20, batch_size=1, save_steps=10, learning_rate=5e-6),
        "options": {"num_generations": 4, "max_prompt_len": 128, "max_completion_len": 64, "temperature": 1.0,
                    "rewards": [{"type": "numeric", "weight": 2}, {"type": "xml_tags", "weight": 0.5, "pattern": "answer"},
                                {"type": "length", "weight": 0.2, "target": 30}]}})
    assert meta["steps"] == 20
    points = read_metrics(out)
    assert any("reward" in p for p in points) and any("rewards" in p and "numeric" in p["rewards"] for p in points)
    TIMINGS["grpo train_s"] = meta["seconds"]
    TIMINGS["grpo peak_gpu_mb"] = meta["peak_gpu_mb"]


def preference_rows(n: int = 32) -> list[dict]:
    return [{"prompt": f"Say hello to person {i}.", "chosen": f"Hello, person {i}! Lovely to meet you.",
             "rejected": f"no."} for i in range(n)]


def test_dpo_20_steps(worker, workdir):
    data = write_jsonl(workdir / "pref.jsonl", preference_rows())
    meta, ctx, events, out = run_job(worker, workdir, "dpo", "train", {
        "method": "dpo", "base": {"repo": BASE}, "dataset_files": [{"path": str(data), "format": "preference"}],
        "hyper": hyper(max_steps=20, batch_size=2, save_steps=10, learning_rate=5e-5), "options": {"beta": 0.1}})
    assert meta["steps"] == 20
    points = read_metrics(out)
    assert any("rewards_margin" in p for p in points) and any("rewards_accuracy" in p for p in points)
    TIMINGS["dpo train_s"] = meta["seconds"]
    TIMINGS["dpo peak_gpu_mb"] = meta["peak_gpu_mb"]


@all_only
@pytest.mark.parametrize("method", ["orpo", "simpo"])
def test_reference_free_preferences(worker, workdir, method):
    data = write_jsonl(workdir / "pref.jsonl", preference_rows())
    meta, *_ = run_job(worker, workdir, method, "train", {
        "method": method, "base": {"repo": BASE}, "dataset_files": [{"path": str(data), "format": "preference"}],
        "hyper": hyper(max_steps=10, batch_size=2, learning_rate=5e-5), "options": {"beta": 0.1 if method == "orpo" else 2.0}})
    assert meta["steps"] == 10 and meta["final_loss"] is not None
    TIMINGS[f"{method} train_s"] = meta["seconds"]


@all_only
def test_kto(worker, workdir):
    rows = [{"prompt": f"Greet {i}.", "completion": f"Hello {i}!" if i % 2 else "go away", "label": bool(i % 2)} for i in range(32)]
    data = write_jsonl(workdir / "kto.jsonl", rows)
    meta, *_ = run_job(worker, workdir, "kto", "train", {
        "method": "kto", "base": {"repo": BASE}, "dataset_files": [{"path": str(data), "format": "kto"}],
        "hyper": hyper(max_steps=10, batch_size=4, learning_rate=5e-5)})
    assert meta["steps"] == 10
    TIMINGS["kto train_s"] = meta["seconds"]


@all_only
def test_cpt_with_embeddings(worker, workdir):
    rows = [{"text": f"Moon-Pie log {i}: the pancake reactor reached {i * 7} degrees and the crew ate waffles."} for i in range(64)]
    data = write_jsonl(workdir / "text.jsonl", rows)
    meta, *_ = run_job(worker, workdir, "cpt", "train", {
        "method": "cpt", "base": {"repo": BASE}, "adapter": "lora", "dataset_files": [{"path": str(data), "format": "text"}],
        "hyper": hyper(max_steps=10, packing=True), "options": {"train_embeddings": True, "embedding_lr": 5e-6}})
    assert meta["steps"] == 10
    TIMINGS["cpt train_s"] = meta["seconds"]


@all_only
def test_distill_logits(worker, workdir):
    teacher = os.environ.get("MOONPIE_TRAIN_TEST_TEACHER", "unsloth/Qwen3-1.7B")
    data = workdir / "chat.jsonl"
    meta, *_ = run_job(worker, workdir, "distill", "train", {
        "method": "distill", "base": {"repo": BASE}, "dataset_files": [{"path": str(data), "format": "chat"}],
        "hyper": hyper(max_steps=10), "options": {"distill_mode": "logits", "teacher_hf": teacher, "distill_alpha": 0.5}})
    assert meta["steps"] == 10
    TIMINGS["distill-logits train_s"] = meta["seconds"]
    TIMINGS["distill-logits peak_gpu_mb"] = meta["peak_gpu_mb"]


@all_only
def test_pretrain_nano(worker, workdir):
    rows = [{"text": " ".join(f"word{(i * j) % 97}" for j in range(200))} for i in range(200)]
    data = write_jsonl(workdir / "pre.jsonl", rows)
    meta, ctx, events, out = run_job(worker, workdir, "pretrain", "train", {
        "method": "pretrain", "base": {"scratch": True}, "pretrain": {"preset": "nano", "context": 256},
        "dataset_files": [{"path": str(data), "format": "text"}], "sample_prompts": ["word1 word2"],
        "hyper": hyper(max_steps=30, batch_size=8, learning_rate=1e-3, max_seq_len=256)})
    assert meta["steps"] == 30 and meta["final_dir"] == "model" and (out / "model" / "config.json").is_file()
    points = read_metrics(out)
    losses = [p["loss"] for p in points if "loss" in p]
    assert losses[-1] < losses[0]
    TIMINGS["pretrain-nano train_s"] = meta["seconds"]
