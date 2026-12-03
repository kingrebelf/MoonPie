"""Unit tests of the train worker without a GPU: manifest contract and schemas, dataset format conversion and guessing,
file normalisation, GRPO rewards, metric points + the Trainer callback, pretraining presets, the distillation loss on
tiny tensors, GGUF command building, spec checks and path confinement, and dataset_inspect through Worker.run().

Run: <train env>/bin/python -m pytest workers/train/tests -q
(the GPU test in test_train_gpu.py is skipped unless MOONPIE_TRAIN_GPU_TEST=1)
"""
from __future__ import annotations

import json
import math
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest

import worker as W
from moonpie_worker import Cancelled, SpecError
from moonpie_worker.context import Job, JobContext
from moonpie_worker.schema import validate
from train_lib import data_io as D
from train_lib import formats as F
from train_lib import gguf as G
from train_lib import metrics as M
from train_lib import presets as P
from train_lib import rewards as R

HERE = Path(__file__).resolve().parents[1]
MANIFEST = json.loads((HERE / "manifest.json").read_text())
OPS = MANIFEST["ops"]
CONTRACT = (HERE.parents[1] / "packages" / "shared" / "src" / "training.ts").read_text()


# ---- manifest ---------------------------------------------------------------------------------------------------------

def test_manifest_contract():
    m = MANIFEST
    assert (m["id"], m["kind"], m["default_op"]) == ("train", "train", "train")
    assert m["python_env"] == "${MOONPIE_TRAIN_ENVS}/train"
    assert m["spawn"]["env"]["HF_HOME"] == "${MOONPIE_TRAIN_MODELS}/hf"
    assert "HF_HUB_OFFLINE" not in m["spawn"]["env"] and "TRANSFORMERS_OFFLINE" not in m["spawn"]["env"]
    assert "MOONPIE_LLAMACPP_DIR" in m["spawn"]["env"]
    assert m["vram_mb"] >= 30000 and m["capacity"] == 1 and m["max_replicas"] == 4
    assert m["eligible_gpus_default"] == [0, 1, 2, 3] and m["gpus_per_replica"] == 1
    assert m["unload_exits"] is True and m["idle_ttl_s"] <= 120
    assert set(OPS) == {"train", "export", "sample", "dataset_import", "dataset_inspect", "adapter_import", "adapter_mix"}
    assert OPS["dataset_import"]["requires_model"] is False and OPS["dataset_inspect"]["requires_model"] is False
    assert "Apache-2.0" in m["license_note"]


def test_schema_mirrors_contract():
    s = OPS["train"]["job_schema"]["properties"]
    assert s["method"]["enum"] == ["sft", "cpt", "dpo", "orpo", "simpo", "kto", "grpo", "distill", "pretrain"]
    for name in s["method"]["enum"]:
        assert f"'{name}'" in CONTRACT
    hyper = s["hyper"]["properties"]
    for field in ("epochs", "max_steps", "learning_rate", "scheduler", "warmup_ratio", "warmup_steps", "batch_size",
                  "grad_accum", "max_seq_len", "packing", "completion_only", "weight_decay", "optimizer", "max_grad_norm",
                  "neftune_alpha", "seed", "gradient_checkpointing", "eval_split", "eval_steps", "save_steps",
                  "save_total_limit", "early_stopping_patience", "logging_steps"):
        assert field in hyper and f"  {field}: z." in CONTRACT, field
    for field in s["options"]["properties"]:
        assert f"  {field}: z." in CONTRACT, field
    for field in s["lora"]["properties"]:
        assert f"  {field}: z." in CONTRACT, field
    assert OPS["export"]["job_schema"]["properties"]["gguf"]["items"]["enum"] == list(G.GGUF_QUANTS)
    assert set(R.REWARD_TYPES) == set(s["options"]["properties"]["rewards"]["items"]["properties"]["type"]["enum"])
    for name, preset in P.PRETRAIN_PRESETS.items():
        assert f"{name}: {{ label: '{preset['label']}', hidden: {preset['hidden']}, layers: {preset['layers']}" in CONTRACT


def test_train_spec_defaults():
    spec = validate({"method": "sft", "base": {"repo": "unsloth/Qwen3-0.6B"},
                     "dataset_files": [{"path": "/x/data.jsonl", "format": "chat"}]}, OPS["train"]["job_schema"])
    assert spec["adapter"] == "qlora" and spec["hyper"]["learning_rate"] == 2e-4 and spec["hyper"]["batch_size"] == 2
    assert spec["lora"]["r"] == 16 and len(spec["lora"]["target_modules"]) == 7
    assert spec["options"]["rewards"][0] == {"type": "exact", "weight": 2}
    assert spec["dataset_files"][0]["mapping"] == {} and spec["eval_file"] is None and spec["gpus"] == "auto"
    partial = validate({"method": "sft", "base": {"repo": "a/b"}, "hyper": {"max_steps": 10},
                        "dataset_files": [{"path": "p", "format": "chat"}]}, OPS["train"]["job_schema"])
    assert partial["hyper"]["max_steps"] == 10 and partial["hyper"]["grad_accum"] == 4
    with pytest.raises(SpecError):
        validate({"method": "nope", "base": {}, "dataset_files": []}, OPS["train"]["job_schema"])
    with pytest.raises(SpecError):
        validate({"method": "sft", "base": {"repo": "bad repo"}, "dataset_files": [{"path": "p", "format": "chat"}]},
                 OPS["train"]["job_schema"])


def test_other_op_defaults():
    e = validate({"run_dir": "/r"}, OPS["export"]["job_schema"])
    assert e["merged"] is True and e["gguf"] == ["q4_k_m"] and e["adapter"] is True and e["checkpoint"] is None
    s = validate({"prompts": ["hi"], "adapter_dir": "/a"}, OPS["sample"]["job_schema"])
    assert s["max_new_tokens"] == 256 and s["compare_base"] is False
    i = validate({"repo": "openai/gsm8k"}, OPS["dataset_import"]["job_schema"])
    assert i["split"] == "train" and i["max_rows"] == 100_000
    n = validate({"path": "/f.csv"}, OPS["dataset_inspect"]["job_schema"])
    assert n["chunk_chars"] == 2000


# ---- formats ----------------------------------------------------------------------------------------------------------

def test_instruction_and_completion_to_chat():
    rows = [{"q": "Add 2 and 3", "ctx": "numbers", "a": "5"}]
    out = F.convert_rows(rows, "instruction", {"instruction": "q", "input": "ctx", "output": "a"}, "messages", "Be brief.")
    assert out == [{"messages": [{"role": "system", "content": "Be brief."},
                                 {"role": "user", "content": "Add 2 and 3\n\nnumbers"},
                                 {"role": "assistant", "content": "5"}]}]
    out = F.convert_rows([{"prompt": "Hi", "completion": "Hello!"}], "completion", {}, "messages")
    assert out[0]["messages"][-1] == {"role": "assistant", "content": "Hello!"}
    # empty optional input is fine
    out = F.convert_rows([{"instruction": "x", "input": "", "output": "y"}], "instruction", {}, "messages")
    assert out[0]["messages"][0]["content"] == "x"


def test_sharegpt_and_json_string_messages():
    row = {"conversations": [{"from": "human", "value": "hi"}, {"from": "gpt", "value": "hello"}]}
    out = F.convert_rows([row], "chat", {"messages": "conversations"}, "messages")
    assert out[0]["messages"] == [{"role": "user", "content": "hi"}, {"role": "assistant", "content": "hello"}]
    row = {"messages": json.dumps([{"role": "user", "content": [{"type": "text", "text": "a"}]}, {"role": "assistant", "content": "b"}])}
    assert F.convert_rows([row], "chat", {}, "messages")[0]["messages"][0]["content"] == "a"
    with pytest.raises(F.FormatError, match="row 1"):
        F.convert_rows([{"messages": [{"role": "user", "content": "only user"}]}], "chat", {}, "messages")
    with pytest.raises(F.FormatError, match="output"):
        F.convert_rows([{"instruction": "x"}], "instruction", {}, "messages")


def test_preference_kto_prompt_answer_text():
    pref = F.convert_rows([{"prompt": "Q", "chosen": "good", "rejected": "bad"}], "preference", {}, "preference")[0]
    assert pref == {"prompt": [{"role": "user", "content": "Q"}], "chosen": [{"role": "assistant", "content": "good"}],
                    "rejected": [{"role": "assistant", "content": "bad"}]}
    # chosen given as a full conversation (Anthropic HH style lists)
    conv = [{"role": "user", "content": "Q"}, {"role": "assistant", "content": "A"}]
    assert F.to_preference({"prompt": "Q", "chosen": conv, "rejected": "no"})["chosen"][0]["content"] == "A"
    kto = F.convert_rows([{"prompt": "Q", "completion": "A", "label": "false"}], "kto", {}, "kto")[0]
    assert kto["label"] is False and kto["completion"][0]["content"] == "A"
    assert F.parse_label(1) is True and F.parse_label("thumbs_up") is True
    with pytest.raises(F.FormatError):
        F.parse_label("maybe")
    pa = F.convert_rows([{"question": "1+1?", "answer": "2"}], "prompt_answer", {"prompt": "question"}, "prompt_answer")[0]
    assert pa == {"prompt": [{"role": "user", "content": "1+1?"}], "answer": "2"}
    assert F.convert_rows([{"prompt": "no answer"}], "prompt_answer", {}, "prompt_answer")[0]["answer"] == ""
    assert F.convert_rows([{"body": "hello"}], "text", {"text": "body"}, "text") == [{"text": "hello"}]
    # distill on a chat set flattens to text when the target is text
    assert "hi" in F.to_text({"messages": [{"role": "user", "content": "hi"}, {"role": "assistant", "content": "yo"}]}, "chat")
    assert F.target_for("distill", "text") == "text" and F.target_for("distill", "chat", "logits") == "messages"
    assert F.target_for("grpo", "prompt_answer") == "prompt_answer"


@pytest.mark.parametrize("columns,expected,mapping", [
    (["messages"], "chat", {}),
    (["conversations", "id"], "chat", {"messages": "conversations"}),
    (["prompt", "chosen", "rejected"], "preference", {}),
    (["question", "chosen", "rejected"], "preference", {"prompt": "question"}),
    (["prompt", "completion", "label"], "kto", {}),
    (["instruction", "input", "output"], "instruction", {}),
    (["instruction", "response"], "instruction", {"output": "response"}),
    (["prompt", "completion"], "completion", {}),
    (["question", "answer"], "prompt_answer", {"prompt": "question"}),
    (["problem", "solution"], "prompt_answer", {"prompt": "problem", "answer": "solution"}),
    (["text"], "text", {}),
    (["content", "url"], "text", {"text": "content"}),
])
def test_guess_format(columns, expected, mapping):
    fmt, guessed = F.guess_format(columns, [{c: True if c == "label" else "x" for c in columns}])
    assert fmt == expected and guessed == mapping


def test_guess_format_kto_needs_boolean_labels():
    fmt, _ = F.guess_format(["prompt", "completion", "label"], [{"prompt": "a", "completion": "b", "label": "cat"}])
    assert fmt == "completion"
    assert F.guess_format(["a", "b"], [{"a": 1, "b": 2}]) == (None, {})


def test_split_text():
    text = "para one\n\npara two\n\n" + ("word " * 1000)
    chunks = F.split_text(text, 500)
    assert chunks[0] == "para one\n\npara two" and all(len(c) <= 500 for c in chunks)
    assert sum(len(c.split()) for c in chunks) == 4 + 1000


# ---- data files -------------------------------------------------------------------------------------------------------

def _summary(tmp_path, name, content, **kw):
    src = tmp_path / name
    if isinstance(content, bytes):
        src.write_bytes(content)
    else:
        src.write_text(content, encoding="utf-8")
    out = tmp_path / f"out-{name}.jsonl"
    summary = D.normalise_file(src, out, **kw)
    return summary, [json.loads(line) for line in out.read_text().splitlines()]


def test_normalise_csv_jsonl_json(tmp_path):
    s, rows = _summary(tmp_path, "a.csv", "instruction,output\nhi,hello\n\"a,b\",c\n")
    assert s["rows"] == 2 and rows[1]["instruction"] == "a,b" and s["format_guess"] == "instruction"
    s, rows = _summary(tmp_path, "b.jsonl", '{"prompt":"p","chosen":"c","rejected":"r"}\n\n{"prompt":"q","chosen":"d","rejected":"s"}\n')
    assert s["rows"] == 2 and s["format_guess"] == "preference" and s["columns"] == ["prompt", "chosen", "rejected"]
    s, rows = _summary(tmp_path, "c.json", json.dumps({"data": [{"text": "x"}, {"text": "y"}]}))
    assert s["rows"] == 2 and s["format_guess"] == "text"
    s, rows = _summary(tmp_path, "d.json", json.dumps({"q": ["1", "2"], "a": ["3", "4"]}))
    assert rows == [{"q": "1", "a": "3"}, {"q": "2", "a": "4"}]
    with pytest.raises(D.DataError, match="line 2"):
        _summary(tmp_path, "e.jsonl", '{"a":1}\nnot json\n')
    s, _ = _summary(tmp_path, "f.jsonl", "\n".join(json.dumps({"text": str(i)}) for i in range(10)), max_rows=3)
    assert s["rows"] == 3 and s["truncated"] is True


def test_normalise_parquet(tmp_path):
    pa = pytest.importorskip("pyarrow")
    import pyarrow.parquet as pq
    table = pa.table({"prompt": ["a", "b"], "answer": ["1", "2"], "n": [1.5, float("nan")]})
    pq.write_table(table, tmp_path / "x.parquet")
    s = D.normalise_file(tmp_path / "x.parquet", tmp_path / "x.jsonl")
    rows = [json.loads(line) for line in (tmp_path / "x.jsonl").read_text().splitlines()]
    assert s["rows"] == 2 and s["source_kind"] == "parquet" and rows[1]["n"] is None and s["format_guess"] == "prompt_answer"


def test_normalise_text_and_zip(tmp_path):
    s, rows = _summary(tmp_path, "notes.md", "# Title\n\nFirst paragraph.\n\nSecond paragraph.\n", chunk_chars=20)
    assert s["format_guess"] == "text" and [r["text"] for r in rows] == ["# Title", "First paragraph.", "Second paragraph."]
    zpath = tmp_path / "docs.zip"
    with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("a.txt", "alpha\n\nbeta")
        zf.writestr("sub/b.md", "gamma")
        zf.writestr("image.png", b"\x89PNG")
        zf.writestr("__MACOSX/._a.txt", "junk")
    s = D.normalise_file(zpath, tmp_path / "z.jsonl")
    rows = [json.loads(line) for line in (tmp_path / "z.jsonl").read_text().splitlines()]
    assert s["source_kind"] == "zip" and [r["text"] for r in rows] == ["alpha\n\nbeta", "gamma"]
    with zipfile.ZipFile(tmp_path / "empty.zip", "w") as zf:
        zf.writestr("x.png", b"1")
    with pytest.raises(D.DataError, match="no .txt"):
        D.normalise_file(tmp_path / "empty.zip", tmp_path / "e.jsonl")
    assert not (tmp_path / "e.jsonl").exists() and not (tmp_path / "e.jsonl.part").exists()


def test_jsonable():
    import datetime
    assert D.jsonable({"a": (1, 2), "b": b"hi", "c": datetime.date(2026, 1, 2), "d": float("inf")}) == \
        {"a": [1, 2], "b": "hi", "c": "2026-01-02", "d": None}
    np = pytest.importorskip("numpy")
    assert D.jsonable(np.array([1, 2])) == [1, 2] and D.jsonable(np.float32(0.5)) == 0.5


# ---- rewards ----------------------------------------------------------------------------------------------------------

def _r(spec, completions, answers=None):
    fn = R.make_reward(spec)
    return fn(prompts=[None] * len(completions), completions=completions, answer=answers)


def test_rewards_answer_based():
    conv = [[{"role": "assistant", "content": "<think>2+2</think><answer> 4 </answer>"}]]
    assert _r({"type": "exact"}, conv, ["4"]) == [1.0]
    assert _r({"type": "exact"}, ["The answer is 4."], ["4"]) == [0.0]
    assert _r({"type": "exact"}, ["Paris."], ["paris"]) == [1.0]
    assert _r({"type": "exact"}, ["72"], ["Natalia sold 48/2 = 24 clips.\n#### 72"]) == [1.0]
    assert _r({"type": "contains"}, ["I think it is Paris, France", "Lyon"], ["paris", "paris"]) == [1.0, 0.0]
    assert _r({"type": "numeric"}, ["so 1,234.0 apples", "about 12", "none"], ["1234", "13", "5"]) == [1.0, 0.0, 0.0]
    assert _r({"type": "numeric"}, ["<answer>-3.5</answer> then 7"], ["-3.5"]) == [1.0]
    assert _r({"type": "exact"}, ["x"], [""]) == [0.0]


def test_rewards_shape_based():
    good = "<think>a</think>\n<answer>b</answer>"
    assert _r({"type": "format", "pattern": "think,answer"}, [good, "<answer>b</answer>", "x " + good]) == [1.0, 0.0, 0.0]
    assert _r({"type": "xml_tags", "pattern": "think,answer"}, [good, "<think>a</think>", "<think><think>"]) == [1.0, 0.5, 0.0]
    assert _r({"type": "regex", "pattern": r"\bdone\b"}, ["all done.", "undone"]) == [1.0, 0.0]
    assert _r({"type": "length", "target": 10}, ["x" * 10, "x" * 15, "x" * 40]) == [1.0, 0.5, 0.0]
    assert _r({"type": "no_repeat"}, ["a b c d e f", "a b c a b c a b c"]) == [1.0, pytest.approx(3 / 7)]
    with pytest.raises(ValueError):
        R.make_reward({"type": "regex", "pattern": "("})
    with pytest.raises(ValueError):
        R.make_reward({"type": "regex"})


def test_build_rewards_names_and_weights():
    funcs, weights = R.build_rewards([{"type": "exact", "weight": 2}, {"type": "format", "weight": 0.5},
                                      {"type": "exact", "weight": -1}])
    assert [f.__name__ for f in funcs] == ["exact", "format", "exact_2"] and weights == [2.0, 0.5, -1.0]
    with pytest.raises(ValueError):
        R.build_rewards([])


# ---- metrics ----------------------------------------------------------------------------------------------------------

class FakeCtx:
    def __init__(self):
        self.events = []
        self.cancelled = False

    def progress(self, fraction, message=None, **extra):
        self.events.append(("progress", fraction, message, extra))

    def log(self, message, level="info", **extra):
        self.events.append(("log", level, message))

    def emit(self, type, **fields):
        self.events.append((type, fields))


def test_metrics_recorder(tmp_path):
    clock = iter([100.0, 101.0, 102.0, 103.0, 104.0, 105.0])
    rec = M.MetricsRecorder(tmp_path / "metrics.jsonl", clock=lambda: next(clock))
    p1 = rec.record({"loss": 2.5, "learning_rate": 1e-4, "grad_norm": 0.7, "epoch": 0.123456}, 1, tokens_seen=1000, gpu_mem_gb=1.234)
    p2 = rec.record({"loss": 2.0, "reward": 0.5, "reward_std": 0.1, "kl": 0.01, "rewards/exact/mean": 0.25,
                     "rewards/format/std": 0.3, "rewards/margins": 0.2, "rewards/accuracies": 0.75}, 2, tokens_seen=3000)
    p3 = rec.record({"eval_loss": 1.5, "epoch": 0.5}, 2)
    assert rec.record({"train_runtime": 3.0, "train_loss": 2.2}, 2) is None
    assert rec.record({"epoch": 1.0}, 3) is None
    rec.close()
    lines = [json.loads(line) for line in (tmp_path / "metrics.jsonl").read_text().splitlines()]
    assert lines == [p1, p2, p3]
    assert p1 == {"t": 100.0, "step": 1, "loss": 2.5, "learning_rate": 1e-4, "grad_norm": 0.7, "epoch": 0.1235, "gpu_mem_gb": 1.23}
    assert p2["reward"] == 0.5 and p2["kl"] == 0.01 and p2["rewards"] == {"exact": 0.25}
    assert p2["rewards_margin"] == 0.2 and p2["rewards_accuracy"] == 0.75 and p2["tokens_per_s"] == 1000.0
    assert rec.final_loss == 2.0 and rec.best_eval_loss == 1.5 and rec.points == 3


def test_metrics_transformers5_step_logs(tmp_path):
    # transformers 5 puts train_runtime / tokens per second into every step log; only train_loss marks the summary
    rec = M.MetricsRecorder(tmp_path / "m.jsonl", clock=lambda: 50.0)
    p = rec.record({"loss": "0.716", "grad_norm": "3.2", "num_input_tokens_seen": 1433, "train_runtime": "8.06",
                    "train_tokens_per_second": "177.7"}, 8)
    assert p["loss"] == 0.716 and p["tokens_per_s"] == 177.7
    assert rec.record({"train_runtime": 9.4, "train_loss": 2.6, "epoch": 0.6}, 10) is None
    rec.close()


def test_metrics_callback(tmp_path):
    pytest.importorskip("transformers")
    ctx = FakeCtx()
    saved, began = [], []
    rec = M.MetricsRecorder(tmp_path / "m.jsonl")
    cb = M.make_callback(rec, ctx, on_save=saved.append, on_train_begin=began.append)
    state = SimpleNamespace(max_steps=10, global_step=0, num_input_tokens_seen=0)
    control = SimpleNamespace(should_save=False, should_training_stop=False)
    cb.on_train_begin(None, state, control)
    assert cb.total_steps == 10 and began == [state]
    state.global_step = 5
    cb.on_log(None, state, control, logs={"loss": 1.25, "learning_rate": 2e-4})
    kind, fraction, message, extra = ctx.events[-1]
    assert kind == "progress" and fraction == pytest.approx(0.05 + 0.9 * 0.5) and message == "step 5/10, loss 1.25"
    assert extra["step"] == 5 and extra["steps"] == 10 and extra["loss"] == 1.25
    cb.on_save(None, state, control)
    assert saved == [5]
    cb.on_step_end(None, state, control)
    assert control.should_training_stop is False
    ctx.cancelled = True
    state.global_step = 6
    cb.on_step_end(None, state, control)
    assert control.should_save is True and control.should_training_stop is True and cb.cancelled_at == 6
    cb.on_save(None, state, control)
    assert saved == [5]  # no samples for the cancellation checkpoint
    rec.close()
    assert json.loads((tmp_path / "m.jsonl").read_text().splitlines()[0])["loss"] == 1.25


# ---- presets ----------------------------------------------------------------------------------------------------------

def test_presets():
    arch = P.resolve_architecture({"preset": "nano"})
    assert arch == {"hidden": 384, "layers": 6, "heads": 6, "kv_heads": 6, "intermediate": 1024, "context": 1024}
    assert P.resolve_architecture({"preset": "micro", "layers": 4})["layers"] == 4
    with pytest.raises(ValueError, match="custom needs"):
        P.resolve_architecture({"preset": "custom", "hidden": 128})
    with pytest.raises(ValueError, match="multiple of heads"):
        P.resolve_architecture({"preset": "nano", "heads": 5})
    kw = P.llama_config_kwargs(arch, 1000, 1, 2, 0)
    assert kw["hidden_size"] == 384 and kw["num_key_value_heads"] == 6 and kw["max_position_embeddings"] == 1024
    # without the embeddings the presets land near their labels (the contract counts a ~32k vocabulary)
    for name, approx in (("nano", 25e6), ("micro", 110e6), ("small", 350e6), ("base", 1.1e9)):
        n = P.estimate_params(P.resolve_architecture({"preset": name}), 32_000)
        assert 0.5 * approx < n < 1.6 * approx, (name, n)
    transformers = pytest.importorskip("transformers")
    cfg = transformers.LlamaConfig(**kw)
    model = transformers.LlamaForCausalLM(cfg)
    assert sum(p.numel() for p in model.parameters()) == P.estimate_params(arch, 1000)


def test_group_texts():
    blocks = P.group_texts([[1, 2, 3], [4, 5], [6, 7, 8, 9]], 4, eos_id=0)
    assert blocks == [[1, 2, 3, 0], [4, 5, 0, 6], [7, 8, 9, 0]]
    assert P.group_texts([[1] * 20], 64, eos_id=0) == [[1] * 20 + [0]]
    assert P.group_texts([[1, 2]], 64, eos_id=0) == []


# ---- distillation loss ------------------------------------------------------------------------------------------------

def test_kd_loss_math():
    torch = pytest.importorskip("torch")
    from train_lib.kd import kd_loss
    torch.manual_seed(0)
    s = torch.randn(2, 5, 7)
    t = torch.randn(2, 5, 9)  # padded teacher head: only the first 7 logits are compared
    labels = torch.tensor([[-100, -100, 3, 4, 5], [-100, 1, 2, -100, -100]])
    ce = torch.tensor(1.7)
    loss, kl = kd_loss(s, t, labels, ce, alpha=0.0, temperature=2.0)
    assert torch.isclose(loss, ce)
    T = 2.0
    mask = labels[:, 1:] != -100
    sp = torch.log_softmax(s[:, :-1] / T, -1)
    tp = torch.log_softmax(t[:, :-1, :7] / T, -1)
    manual = ((tp.exp() * (tp - sp)).sum(-1) * mask).sum() / mask.sum()
    assert torch.isclose(kl, manual, atol=1e-6)
    loss, _ = kd_loss(s, t, labels, ce, alpha=0.25, temperature=T)
    assert torch.isclose(loss, 0.75 * ce + 0.25 * manual * T * T, atol=1e-6)
    loss, kl = kd_loss(s, s.clone(), labels, ce, alpha=1.0, temperature=1.0)
    assert abs(float(kl)) < 1e-6 and abs(float(loss)) < 1e-6
    # gradients flow to the student only
    s.requires_grad_(True)
    loss, _ = kd_loss(s, t, labels, ce, alpha=0.5, temperature=T)
    loss.backward()
    assert s.grad is not None and float(s.grad[:, -1].abs().sum()) == 0.0


def test_same_vocabulary():
    from train_lib.kd import same_vocabulary
    a = SimpleNamespace(get_vocab=lambda: {"a": 0, "b": 1})
    b = SimpleNamespace(get_vocab=lambda: {"a": 0, "b": 2, "c": 1})
    assert same_vocabulary(a, a)[0] is True
    ok, detail = same_vocabulary(a, b)
    assert ok is False and "1 only in the teacher" in detail and "1 with other ids" in detail


# ---- GGUF -------------------------------------------------------------------------------------------------------------

def test_gguf_commands(tmp_path):
    plan = G.plan(["q4_k_m", "f16", "q4_k_m", "q8_0"], "tiny")
    assert plan == {"f16": "tiny-f16.gguf", "keep_f16": True,
                    "quantize": [("q4_k_m", "tiny-q4_k_m.gguf"), ("q8_0", "tiny-q8_0.gguf")]}
    assert G.plan(["q5_k_m"])["keep_f16"] is False
    with pytest.raises(ValueError):
        G.plan(["q2_k"])
    cmd = G.convert_command(Path("/l"), Path("/m"), Path("/o/f16.gguf"), python="/py")
    assert cmd == ["/py", "/l/convert_hf_to_gguf.py", "/m", "--outfile", "/o/f16.gguf", "--outtype", "f16"]
    assert G.quantize_command(Path("/q"), Path("/a.gguf"), Path("/b.gguf"), "iq4_xs", 8) == ["/q", "/a.gguf", "/b.gguf", "IQ4_XS", "8"]
    llama = tmp_path / "llama.cpp"
    (llama / "build" / "bin").mkdir(parents=True)
    (llama / "convert_hf_to_gguf.py").write_text("")
    q = llama / "build" / "bin" / "llama-quantize"
    q.write_text("#!/bin/sh\n")
    q.chmod(0o755)
    env = {"MOONPIE_LLAMACPP_DIR": str(llama), "MOONPIE_LLAMA_QUANTIZE": str(tmp_path / "missing"), "PATH": ""}
    assert G.llamacpp_dir(env) == llama and G.find_quantize(env) == q
    with pytest.raises(G.ToolMissing):
        G.llamacpp_dir({})
    with pytest.raises(G.ToolMissing):
        G.llamacpp_dir({"MOONPIE_LLAMACPP_DIR": str(tmp_path)})


def test_run_tool(tmp_path):
    import sys
    lines = []
    G.run_tool([sys.executable, "-c", "print('a'); print('b')"], {}, lines.append, lambda: False)
    assert lines == ["a", "b"]
    with pytest.raises(RuntimeError, match="exited with 3"):
        G.run_tool([sys.executable, "-c", "import sys; print('boom'); sys.exit(3)"], {}, lines.append, lambda: False)
    with pytest.raises(InterruptedError):
        G.run_tool([sys.executable, "-c", "import time; time.sleep(30)"], {}, lines.append, lambda: True)


# ---- worker: checks, paths, CPU ops -----------------------------------------------------------------------------------

@pytest.fixture()
def worker():
    return W.TrainWorker(HERE / "manifest.json")


def _train_spec(**over):
    spec = {"method": "sft", "base": {"repo": "unsloth/Qwen3-0.6B"}, "dataset_files": [{"path": "d.jsonl", "format": "chat"}]}
    spec.update(over)
    return spec


def test_worker_checks(worker):
    worker.validate("train", _train_spec())
    with pytest.raises(SpecError, match="exactly one"):
        worker.validate("train", _train_spec(base={"repo": "a/b", "local_path": "/x"}))
    with pytest.raises(SpecError, match="scratch"):
        worker.validate("train", _train_spec(method="pretrain", dataset_files=[{"path": "d", "format": "text"}]))
    with pytest.raises(SpecError, match="only for method pretrain"):
        worker.validate("train", _train_spec(base={"scratch": True}))
    worker.validate("train", _train_spec(method="pretrain", base={"scratch": True}, pretrain={"preset": "nano"},
                                         dataset_files=[{"path": "d", "format": "text"}]))
    with pytest.raises(SpecError, match="does not fit"):
        worker.validate("train", _train_spec(method="dpo"))
    with pytest.raises(SpecError, match="teacher_hf"):
        worker.validate("train", _train_spec(method="distill", options={"distill_mode": "logits"}))
    with pytest.raises(SpecError, match="invalid pattern"):
        worker.validate("train", _train_spec(method="grpo", dataset_files=[{"path": "d", "format": "prompt_answer"}],
                                             options={"rewards": [{"type": "regex", "pattern": "("}]}))
    with pytest.raises(SpecError, match="custom needs"):
        worker.validate("train", _train_spec(method="pretrain", base={"scratch": True}, pretrain={"preset": "custom"},
                                             dataset_files=[{"path": "d", "format": "text"}]))
    with pytest.raises(SpecError, match="exactly one"):
        worker.validate("sample", {"prompts": ["x"]})


def test_teacher_and_tokenizer_are_hub_names_not_paths(worker, tmp_path, monkeypatch):
    # SEC-22: a local path would load another owner's model directory, or copy tokenizer files from anywhere readable.
    monkeypatch.chdir(tmp_path)
    (tmp_path / "owner").mkdir()
    (tmp_path / "owner" / "model").mkdir()
    distill = dict(method="distill", dataset_files=[{"path": "d", "format": "chat"}])
    worker.validate("train", _train_spec(**distill, options={"distill_mode": "logits", "teacher_hf": "unsloth/Qwen3-1.7B"}))
    for bad in ("/tmp/x", "../x", "a/..", "owner/model", "x"):
        with pytest.raises(SpecError, match="not a path"):
            worker.validate("train", _train_spec(**distill, options={"distill_mode": "logits", "teacher_hf": bad}))
    pretrain = dict(method="pretrain", base={"scratch": True}, dataset_files=[{"path": "d", "format": "text"}])
    worker.validate("train", _train_spec(**pretrain, pretrain={"preset": "nano", "tokenizer_from": "unsloth/Qwen3-0.6B"}))
    for bad in ("/etc", "../../models/x", "owner/model"):
        with pytest.raises(SpecError, match="not a path"):
            worker.validate("train", _train_spec(**pretrain, pretrain={"preset": "nano", "tokenizer_from": bad}))


def _ctx(tmp_path, roots=None, input_dir=None):
    out = tmp_path / "out"
    out.mkdir(exist_ok=True)
    events = []
    job = Job(id="j1", op="dataset_inspect", spec={}, output_dir=out, input_dir=input_dir)
    return JobContext(job, events.append, read_roots=roots or []), events


def test_confine(tmp_path, monkeypatch):
    allowed = tmp_path / "outputs"
    allowed.mkdir()
    (allowed / "d.jsonl").write_text("{}")
    (tmp_path / "secret.txt").write_text("x")
    ctx, _ = _ctx(tmp_path, roots=[allowed])
    assert W.confine(ctx, str(allowed / "d.jsonl"), "p") == (allowed / "d.jsonl").resolve()
    with pytest.raises(SpecError, match="outside"):
        W.confine(ctx, str(tmp_path / "secret.txt"), "p")
    with pytest.raises(SpecError, match="outside"):
        W.confine(ctx, str(allowed / ".." / "secret.txt"), "p")
    with pytest.raises(SpecError, match="not found"):
        W.confine(ctx, str(allowed / "nope.jsonl"), "p")
    with pytest.raises(SpecError, match="directory not found"):
        W.confine(ctx, str(allowed / "d.jsonl"), "p", want="dir")
    with pytest.raises(SpecError, match="relative"):
        W.confine(ctx, "d.jsonl", "p")
    home = tmp_path / "home"
    (home / "secrets").mkdir(parents=True)
    (home / "secrets" / "k").write_text("x")
    monkeypatch.setenv("MOONPIE_HOME", str(home))
    ctx, _ = _ctx(tmp_path, roots=[home])
    with pytest.raises(SpecError, match="outside"):
        W.confine(ctx, str(home / "secrets" / "k"), "p")


def test_dataset_inspect_op(tmp_path, worker):
    src = tmp_path / "in"
    src.mkdir()
    (src / "up.csv").write_text("question,answer\nWhat is 2+2?,4\nCapital of France?,Paris\n")
    ctx, events = _ctx(tmp_path, input_dir=src)
    spec = worker.validate("dataset_inspect", {"path": "up.csv"})
    meta = worker.run(Job(id="j1", op="dataset_inspect", spec=spec, output_dir=ctx.output_dir, input_dir=src), ctx)
    assert meta["rows"] == 2 and meta["format_guess"] == "prompt_answer" and meta["mapping_guess"] == {"prompt": "question"}
    assert meta["preview"][0] == {"question": "What is 2+2?", "answer": "4"}
    assert [f["name"] for f in ctx.files()] == ["data.jsonl"]
    assert (ctx.output_dir / "data.jsonl").read_text().count("\n") == 2
    ctx2, _ = _ctx(tmp_path, input_dir=src)
    (src / "bad.jsonl").write_text("nope\n")
    with pytest.raises(SpecError, match="not valid JSON"):
        worker.run(Job(id="j2", op="dataset_inspect", spec=worker.validate("dataset_inspect", {"path": "bad.jsonl"}),
                       output_dir=ctx2.output_dir, input_dir=src), ctx2)


def test_dataset_inspect_cancel(tmp_path, worker):
    src = tmp_path / "in"
    src.mkdir()
    (src / "big.jsonl").write_text("\n".join(json.dumps({"text": str(i)}) for i in range(3000)))
    ctx, _ = _ctx(tmp_path, input_dir=src)
    ctx.request_cancel()
    with pytest.raises(Cancelled):
        worker.run(Job(id="j3", op="dataset_inspect", spec=worker.validate("dataset_inspect", {"path": "big.jsonl"}),
                       output_dir=ctx.output_dir, input_dir=src), ctx)


def test_train_rows_loading(tmp_path):
    from train_lib.runner import TrainFailure, estimate_steps, load_dataset_rows, training_kwargs
    data = tmp_path / "d.jsonl"
    data.write_text("\n".join(json.dumps({"q": f"q{i}", "a": f"a{i}"}) for i in range(50)))
    spec = validate(_train_spec(dataset_files=[{"path": str(data), "format": "instruction",
                                                "mapping": {"instruction": "q", "output": "a"}}],
                                hyper={"eval_split": 0.1}), OPS["train"]["job_schema"])
    rows, eval_rows, info = load_dataset_rows(spec, "sft", "sys")
    assert info == {"sources": [{"path": str(data), "format": "instruction", "rows": 50}], "train_rows": 45, "eval_rows": 5}
    assert rows[0]["messages"][0] == {"role": "system", "content": "sys"}
    again, _, _ = load_dataset_rows(spec, "sft", "sys")
    assert again == rows  # seeded shuffle
    spec["dataset_files"][0]["mapping"] = {}
    with pytest.raises(TrainFailure, match="row 1"):
        load_dataset_rows(spec, "sft", None)
    kw = training_kwargs(spec, tmp_path, has_eval=True)
    assert kw["fp16"] is True and kw["bf16"] is False and kw["save_steps"] == 0.2 and kw["eval_steps"] == 0.2
    assert kw["output_dir"] == str(tmp_path / "checkpoints") and kw["warmup_steps"] == 0.03 and kw["max_steps"] == -1
    assert estimate_steps(45, spec["hyper"]) == 6
