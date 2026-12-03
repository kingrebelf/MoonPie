"""LoRA adapters without a GPU: the safetensors and adapter_config checks, uploads (zip-slip, links, pickles, bombs),
the Hub listing and download (faked), mixing with a faked PEFT, the adapter GGUF command, and the `adapter_import` op
through Worker.run().

Run: <train env>/bin/python -m pytest workers/train/tests -q
"""
from __future__ import annotations

import io
import json
import stat
import struct
import sys
import types
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest

import worker as W
from moonpie_worker import SpecError
from moonpie_worker.context import Job, JobContext
from train_lib import adapters as A
from train_lib import export as E

HERE = Path(__file__).resolve().parents[1]
MANIFEST = json.loads((HERE / "manifest.json").read_text())
CONTRACT = (HERE.parents[1] / "packages" / "shared" / "src" / "training.ts").read_text()
BASE = "unsloth/Qwen3-0.6B-unsloth-bnb-4bit"


def safetensors_bytes(names=("base_model.model.model.layers.0.self_attn.q_proj.lora_A.weight",
                             "base_model.model.model.layers.0.self_attn.q_proj.lora_B.weight")) -> bytes:
    header, offset = {}, 0
    for name in names:
        header[name] = {"dtype": "F32", "shape": [2, 4], "data_offsets": [offset, offset + 32]}
        offset += 32
    raw = json.dumps(header).encode()
    return struct.pack("<Q", len(raw)) + raw + b"\0" * offset


def config(**over) -> dict:
    cfg = {"peft_type": "LORA", "base_model_name_or_path": BASE, "r": 16, "lora_alpha": 16,
           "target_modules": ["q_proj", "v_proj"]}
    cfg.update(over)
    return cfg


def adapter_dir(path: Path, **over) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    (path / "adapter_config.json").write_text(json.dumps(config(**over)))
    (path / "adapter_model.safetensors").write_bytes(safetensors_bytes())
    (path / "tokenizer.json").write_text("{}")
    return path


def make_zip(path: Path, members: dict[str, bytes], links: tuple[str, ...] = ()) -> Path:
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, data in members.items():
            zf.writestr(name, data)
        for name in links:
            info = zipfile.ZipInfo(name)
            info.external_attr = (stat.S_IFLNK | 0o777) << 16
            zf.writestr(info, "/etc/passwd")
    return path


# ---- contract -----------------------------------------------------------------------------------------------------------

def test_manifest_ops_mirror_contract():
    ops = MANIFEST["ops"]
    assert ops["adapter_import"]["requires_model"] is False and ops["adapter_mix"]["requires_model"] is True
    methods = ops["adapter_mix"]["job_schema"]["properties"]["combination_type"]["enum"]
    assert tuple(methods) == A.MIX_METHODS
    for name in methods:
        assert f"'{name}'" in CONTRACT
    export = ops["export"]["job_schema"]["properties"]
    assert export["adapter_gguf"]["default"] is False and export["adapter_gguf_type"]["enum"] == ["f16", "q8_0"]
    assert "ADAPTER_GGUF_TYPES = ['f16', 'q8_0']" in CONTRACT
    assert f"ADAPTER_UPLOAD_MAX_BYTES = {A.MAX_BYTES // (1024 * 1024)} * 1024 * 1024" in CONTRACT


def test_normal_base():
    assert A.normal_base("unsloth/Qwen3-0.6B-unsloth-bnb-4bit") == A.normal_base("unsloth/qwen3-0.6b") == "unsloth/qwen3-0.6b"
    assert A.normal_base("unsloth/Llama-3.2-1B-Instruct-bnb-4bit") == "unsloth/llama-3.2-1b-instruct"
    assert A.full_precision_repo(BASE) == "unsloth/Qwen3-0.6B"


# ---- checks -------------------------------------------------------------------------------------------------------------

def test_safetensors_header(tmp_path):
    good = tmp_path / "a.safetensors"
    good.write_bytes(safetensors_bytes())
    assert len(A.read_safetensors_header(good)) == 2
    bad = tmp_path / "b.safetensors"
    bad.write_bytes(b"\x80\x04pickle")
    with pytest.raises(A.AdapterError, match="not a safetensors"):
        A.read_safetensors_header(bad)
    lying = tmp_path / "c.safetensors"
    raw = json.dumps({"x": {"dtype": "F32", "shape": [1], "data_offsets": [0, 9999]}}).encode()
    lying.write_bytes(struct.pack("<Q", len(raw)) + raw + b"\0" * 4)
    with pytest.raises(A.AdapterError, match="outside the file"):
        A.read_safetensors_header(lying)


def test_check_adapter_dir(tmp_path):
    good = adapter_dir(tmp_path / "good")
    assert A.check_adapter_dir(good)["r"] == 16
    with pytest.raises(A.AdapterError, match="only LoRA"):
        A.check_adapter_dir(adapter_dir(tmp_path / "ia3", peft_type="IA3"))
    with pytest.raises(A.AdapterError, match="not a Hugging Face repo"):
        A.check_adapter_dir(adapter_dir(tmp_path / "local", base_model_name_or_path="/home/me/models/qwen"))
    fixed = adapter_dir(tmp_path / "fixed", base_model_name_or_path="/home/me/models/qwen")
    A.check_adapter_dir(fixed, base_override="unsloth/Qwen3-0.6B")
    assert json.loads((fixed / "adapter_config.json").read_text())["base_model_name_or_path"] == "unsloth/Qwen3-0.6B"
    with pytest.raises(A.AdapterError, match="names no base"):
        A.check_adapter_dir(adapter_dir(tmp_path / "nobase", base_model_name_or_path=None))
    pickled = tmp_path / "pickled"
    pickled.mkdir()
    (pickled / "adapter_config.json").write_text(json.dumps(config()))
    (pickled / "adapter_model.bin").write_bytes(b"\x80\x04")
    with pytest.raises(A.AdapterError, match="pickled"):
        A.check_adapter_dir(pickled)
    both = adapter_dir(tmp_path / "both")
    (both / "adapter_model.bin").write_bytes(b"\x80\x04")
    A.check_adapter_dir(both)
    assert not (both / "adapter_model.bin").exists()  # never kept beside the safetensors
    big = adapter_dir(tmp_path / "big")
    with pytest.raises(A.AdapterError, match="limit"):
        A.check_adapter_dir(big, max_bytes=100)
    nolora = adapter_dir(tmp_path / "nolora")
    (nolora / "adapter_model.safetensors").write_bytes(safetensors_bytes(("model.embed.weight",)))
    with pytest.raises(A.AdapterError, match="no LoRA tensors"):
        A.check_adapter_dir(nolora)
    # Mix sources are only read: nothing is changed in another run's folder.
    other = adapter_dir(tmp_path / "other")
    (other / "optimizer.pt").write_bytes(b"x")
    (other / "sub").mkdir()
    A.check_adapter_dir(other, readonly=True)
    assert (other / "optimizer.pt").exists()


# ---- uploads ------------------------------------------------------------------------------------------------------------

def files_of(folder: Path) -> list[str]:
    return sorted(p.name for p in folder.iterdir())


def test_extract_zip_layouts(tmp_path):
    cfg = json.dumps(config()).encode()
    flat = make_zip(tmp_path / "flat.zip", {"adapter_config.json": cfg, "adapter_model.safetensors": safetensors_bytes(),
                                            "notes.txt": b"ignored", "tokenizer.json": b"{}"})
    A.extract_zip(flat, tmp_path / "out1")
    assert files_of(tmp_path / "out1") == ["adapter_config.json", "adapter_model.safetensors", "tokenizer.json"]
    nested = make_zip(tmp_path / "nested.zip", {"my-adapter/adapter_config.json": cfg,
                                                "my-adapter/adapter_model.safetensors": safetensors_bytes(),
                                                "my-adapter/checkpoint-1/adapter_config.json": cfg,
                                                "__MACOSX/._x": b""})
    A.extract_zip(nested, tmp_path / "out2")
    assert files_of(tmp_path / "out2") == ["adapter_config.json", "adapter_model.safetensors"]
    A.check_adapter_dir(tmp_path / "out2")


@pytest.mark.parametrize("name", ["../adapter_config.json", "/etc/adapter_config.json", "a/../../adapter_config.json",
                                  "C:/x/adapter_config.json", "a\\..\\adapter_config.json"])
def test_extract_zip_slip(tmp_path, name):
    bad = make_zip(tmp_path / "bad.zip", {name: b"{}", "adapter_model.safetensors": safetensors_bytes()})
    with pytest.raises(A.AdapterError, match="unsafe path"):
        A.extract_zip(bad, tmp_path / "out")
    assert not (tmp_path / "adapter_config.json").exists() and not (tmp_path / "out" / "adapter_config.json").exists()


def test_extract_zip_refusals(tmp_path):
    cfg = json.dumps(config()).encode()
    with pytest.raises(A.AdapterError, match="link"):
        A.extract_zip(make_zip(tmp_path / "l.zip", {"adapter_config.json": cfg}, links=("adapter_model.safetensors",)), tmp_path / "o1")
    with pytest.raises(A.AdapterError, match="pickled"):
        A.extract_zip(make_zip(tmp_path / "p.zip", {"adapter_config.json": cfg, "adapter_model.bin": b"\x80"}), tmp_path / "o2")
    with pytest.raises(A.AdapterError, match="no adapter_config"):
        A.extract_zip(make_zip(tmp_path / "n.zip", {"adapter_model.safetensors": b"x"}), tmp_path / "o3")
    with pytest.raises(A.AdapterError, match="several adapters"):
        A.extract_zip(make_zip(tmp_path / "s.zip", {"a/adapter_config.json": cfg, "b/adapter_config.json": cfg}), tmp_path / "o4")
    with pytest.raises(A.AdapterError, match="too large"):
        A.extract_zip(make_zip(tmp_path / "t.zip", {"adapter_config.json": cfg, "adapter_model.safetensors": b"x" * 5000}),
                      tmp_path / "o5", max_bytes=1000)
    with pytest.raises(A.AdapterError, match="zip bomb"):
        A.extract_zip(make_zip(tmp_path / "z.zip", {"adapter_config.json": cfg, "adapter_model.safetensors": b"\0" * (3 << 20)}),
                      tmp_path / "o6")
    (tmp_path / "junk.zip").write_bytes(b"not a zip")
    with pytest.raises(A.AdapterError, match="not a valid zip"):
        A.extract_zip(tmp_path / "junk.zip", tmp_path / "o7")


def test_collect_upload_files(tmp_path):
    src = tmp_path / "src"
    src.mkdir()
    (src / "adapter_config.json").write_text(json.dumps(config()))
    (src / "my-lora.safetensors").write_bytes(safetensors_bytes())
    A.collect_upload([src / "adapter_config.json", src / "my-lora.safetensors"], tmp_path / "out")
    assert files_of(tmp_path / "out") == ["adapter_config.json", "adapter_model.safetensors"]
    (src / "adapter_model.bin").write_bytes(b"\x80")
    with pytest.raises(A.AdapterError, match="pickle"):
        A.collect_upload([src / "adapter_config.json", src / "adapter_model.bin"], tmp_path / "out2")
    (src / "run.py").write_text("print(1)")
    with pytest.raises(A.AdapterError, match="not an adapter file"):
        A.collect_upload([src / "run.py"], tmp_path / "out3")


# ---- the Hub (faked) ----------------------------------------------------------------------------------------------------

class FakeApi:
    def __init__(self, entries=None, error=None):
        self.entries, self.error, self.calls = entries or [], error, []

    def list_repo_tree(self, repo, path_in_repo=None, revision=None, recursive=False):
        self.calls.append((repo, path_in_repo, revision))
        if self.error:
            raise self.error
        return [SimpleNamespace(path=p, size=s) for p, s in self.entries]


def test_hub_files_and_import(tmp_path):
    api = FakeApi([("sub/adapter_config.json", 300), ("sub/adapter_model.safetensors", 4000), ("sub/adapter_model.bin", 4000),
                   ("sub/README.md", 10), ("sub/train.py", 5)])
    files = A.hub_files("me/lora", "v1", "sub", api)
    assert [p for p, _ in files] == ["sub/adapter_config.json", "sub/adapter_model.safetensors", "sub/README.md"]
    assert api.calls == [("me/lora", "sub", "v1")]
    store = tmp_path / "cache"
    store.mkdir()
    (store / "adapter_config.json").write_text(json.dumps(config()))
    (store / "adapter_model.safetensors").write_bytes(safetensors_bytes())
    (store / "README.md").write_text("hi")
    got = []

    def download(repo_id, filename, revision=None):
        got.append((repo_id, filename, revision))
        return str(store / Path(filename).name)
    A.import_hub("me/lora", "v1", "sub", tmp_path / "out", api=api, download=download)
    assert ("me/lora", "sub/adapter_model.safetensors", "v1") in got and not any(f.endswith(".bin") for _, f, _ in got)
    assert files_of(tmp_path / "out") == ["README.md", "adapter_config.json", "adapter_model.safetensors"]


def test_hub_files_refusals():
    with pytest.raises(A.AdapterError, match="only has pickled"):
        A.hub_files("me/x", None, None, FakeApi([("adapter_config.json", 1), ("adapter_model.bin", 1)]))
    with pytest.raises(A.AdapterError, match="no adapter_config"):
        A.hub_files("me/x", None, None, FakeApi([("model.safetensors", 1)]))
    with pytest.raises(A.AdapterError, match="limit"):
        A.hub_files("me/x", None, None, FakeApi([("adapter_config.json", 1), ("adapter_model.safetensors", A.MAX_BYTES + 1)]))

    class RepositoryNotFoundError(Exception):
        pass
    with pytest.raises(A.AdapterError, match="not found on the Hub"):
        A.hub_files("me/x", None, None, FakeApi(error=RepositoryNotFoundError("404")))


# ---- mixing -------------------------------------------------------------------------------------------------------------

def test_check_mix_and_kwargs():
    spec = {"combination_type": "linear", "adapters": [{"path": "/a", "weight": 1}, {"path": "/b", "weight": 0.5}],
            "density": 0.3, "majority_sign_method": "frequency"}
    A.check_mix(spec, [config(), config(base_model_name_or_path="unsloth/Qwen3-0.6B")])
    with pytest.raises(A.AdapterError, match="different bases"):
        A.check_mix(spec, [config(), config(base_model_name_or_path="unsloth/Qwen3-4B")])
    with pytest.raises(A.AdapterError, match="same rank"):
        A.check_mix(spec, [config(), config(r=8)])
    A.check_mix(dict(spec, combination_type="cat"), [config(), config(r=8)])
    assert A.mix_kwargs(spec, ["a0", "a1"], "mixed") == {"adapters": ["a0", "a1"], "weights": [1.0, 0.5], "adapter_name": "mixed",
                                                        "combination_type": "linear"}
    ties = A.mix_kwargs(dict(spec, combination_type="ties"), ["a0", "a1"], "m")
    assert ties["density"] == 0.3 and ties["majority_sign_method"] == "frequency"
    assert "majority_sign_method" not in A.mix_kwargs(dict(spec, combination_type="dare_linear"), ["a0", "a1"], "m")
    assert A.mix_kwargs(dict(spec, combination_type="svd", svd_rank=12), ["a0", "a1"], "m")["svd_rank"] == 12


class FakePeft:
    """The parts of peft.PeftModel run_mix uses; save_pretrained writes what PEFT writes for a named adapter."""
    calls: list = []

    def __init__(self, base, adapters):
        self.base, self.adapters = base, adapters

    @classmethod
    def from_pretrained(cls, base, path, adapter_name, is_trainable):
        FakePeft.calls = [("load", adapter_name, path)]
        return cls(base, {adapter_name: path})

    def load_adapter(self, path, adapter_name, is_trainable):
        FakePeft.calls.append(("load", adapter_name, path))
        self.adapters[adapter_name] = path

    def add_weighted_adapter(self, **kwargs):
        FakePeft.calls.append(("mix", kwargs))
        self.adapters[kwargs["adapter_name"]] = "new"

    def save_pretrained(self, path, selected_adapters):
        out = Path(path) / selected_adapters[0]
        out.mkdir(parents=True)
        (out / "adapter_config.json").write_text(json.dumps(config(base_model_name_or_path="/tmp/whatever", r=32)))
        (out / "adapter_model.safetensors").write_bytes(safetensors_bytes())


def test_run_mix(tmp_path, monkeypatch):
    monkeypatch.setitem(sys.modules, "peft", types.SimpleNamespace(PeftModel=FakePeft))
    a = adapter_dir(tmp_path / "runs" / "a" / "adapter")
    b = adapter_dir(tmp_path / "runs" / "b" / "adapter", base_model_name_or_path="unsloth/Qwen3-0.6B")
    out = tmp_path / "out"
    out.mkdir()
    events = []
    ctx = JobContext(Job(id="m", op="adapter_mix", spec={}, output_dir=out), events.append)
    spec = {"adapters": [{"path": str(a), "weight": 0.7, "name": "Pie"}, {"path": str(b), "weight": 0.3, "name": "Tone"}],
            "combination_type": "cat", "density": 0.5, "majority_sign_method": "total", "base": None, "load_in_4bit": True}
    loaded = []
    result = A.run_mix(spec, ctx, out, [a, b], loader=lambda base, q4: loaded.append((base, q4)) or object())
    assert loaded == [(BASE, True)]
    assert FakePeft.calls[-1] == ("mix", {"adapters": ["a0", "a1"], "weights": [0.7, 0.3], "adapter_name": "mixed", "combination_type": "cat"})
    assert files_of(out / "adapter") == ["adapter_config.json", "adapter_model.safetensors", "tokenizer.json"]
    cfg = json.loads((out / "adapter" / "adapter_config.json").read_text())
    assert cfg["base_model_name_or_path"] == BASE and cfg["r"] == 32
    assert result["adapter"]["base_model"] == BASE and result["adapter"]["r"] == 32 and "cat of Pie x0.7" in result["adapter"]["source"]
    run = json.loads((out / "run.json").read_text())
    assert run["origin"] == "mix" and run["final_dir"] == "adapter"
    assert not (out / ".mix").exists()
    assert {f["name"] for f in ctx.files()} == {"adapter/adapter_config.json", "adapter/adapter_model.safetensors", "adapter/tokenizer.json"}


# ---- adapter GGUF -------------------------------------------------------------------------------------------------------

def test_lora_gguf_command_and_base_config(tmp_path):
    cmd = A.lora_convert_command(Path("/l"), Path("/a"), Path("/cfg"), Path("/o/lora-f16.gguf"), "f16", python="/py")
    assert cmd == ["/py", "/l/convert_lora_to_gguf.py", "--base", "/cfg", "--outfile", "/o/lora-f16.gguf", "--outtype", "f16", "/a"]
    with pytest.raises(ValueError):
        A.lora_convert_command(Path("/l"), Path("/a"), Path("/c"), Path("/o"), "q4_k_m")
    assert A.lora_gguf_name("q8_0") == "lora-q8_0.gguf"
    store = tmp_path / "hub"
    store.mkdir()
    (store / "config.json").write_text('{"architectures": ["Qwen3ForCausalLM"]}')
    asked = []

    def download(repo_id, filename):
        asked.append(repo_id)
        if repo_id.endswith("bnb-4bit"):
            raise OSError("not cached")
        return str(store / filename)
    folder = A.base_config_dir(BASE, tmp_path / "cfg", download=download)
    assert asked == ["unsloth/Qwen3-0.6B"] and (folder / "config.json").is_file()
    with pytest.raises(A.AdapterError, match="config.json"):
        A.base_config_dir("me/x", tmp_path / "cfg2", download=lambda repo_id, filename: (_ for _ in ()).throw(OSError("offline")))


def test_export_adapter_gguf(tmp_path, monkeypatch):
    llama = tmp_path / "llama.cpp"
    llama.mkdir()
    (llama / "convert_hf_to_gguf.py").write_text("")
    monkeypatch.setenv("MOONPIE_LLAMACPP_DIR", str(llama))
    source = adapter_dir(tmp_path / "run" / "adapter")
    out = tmp_path / "out"
    out.mkdir()
    ctx = JobContext(Job(id="e", op="export", spec={}, output_dir=out), lambda e: None)
    ran = []

    def fake_run(cmd, env, log, cancelled, cwd=None):
        ran.append(cmd)
        Path(cmd[cmd.index("--outfile") + 1]).write_bytes(b"GGUF" + b"\0" * 60)

    def fake_cfg(base, into):
        into.mkdir(parents=True)
        (into / "config.json").write_text("{}")
        return into
    entry = E.export_adapter_gguf({"adapter_gguf_type": "q8_0"}, ctx, out, source, run=fake_run, config_dir=fake_cfg)
    assert entry == {"kind": "adapter_gguf", "quant": "q8_0", "file": "lora-q8_0.gguf", "bytes": 64}
    assert ran[0][1].endswith("convert_lora_to_gguf.py") and ran[0][-1] == str(source) and "q8_0" in ran[0]
    assert not (out / ".base-config").exists()
    assert [f["name"] for f in ctx.files()] == ["lora-q8_0.gguf"]
    dora = adapter_dir(tmp_path / "dora", use_dora=True)
    with pytest.raises(E.ExportFailure, match="DoRA"):
        E.export_adapter_gguf({}, ctx, out, dora, run=fake_run, config_dir=fake_cfg)


def test_run_export_refuses_adapter_gguf_for_full_models(tmp_path):
    run_dir = tmp_path / "run"
    (run_dir / "model").mkdir(parents=True)
    (run_dir / "model" / "config.json").write_text("{}")
    out = tmp_path / "out"
    out.mkdir()
    ctx = JobContext(Job(id="e", op="export", spec={}, output_dir=out), lambda e: None)
    with pytest.raises(E.ExportFailure, match="whole model"):
        E.run_export({"adapter_gguf": True, "gguf": [], "merged": False}, ctx, out, run_dir)


# ---- the op through the worker ------------------------------------------------------------------------------------------

@pytest.fixture()
def worker():
    return W.TrainWorker(HERE / "manifest.json")


def test_adapter_import_op_upload(tmp_path, worker):
    src = tmp_path / "in"
    src.mkdir()
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("pie/adapter_config.json", json.dumps(config(base_model_name_or_path="/local/path")))
        zf.writestr("pie/adapter_model.safetensors", safetensors_bytes())
    (src / "pie.zip").write_bytes(buf.getvalue())
    out = tmp_path / "out"
    out.mkdir()
    ctx = JobContext(Job(id="i", op="adapter_import", spec={}, output_dir=out, input_dir=src), lambda e: None)
    spec = worker.validate("adapter_import", {"files": ["pie.zip"], "base": "unsloth/Qwen3-0.6B"})
    meta = worker.run(Job(id="i", op="adapter_import", spec=spec, output_dir=out, input_dir=src), ctx)
    assert meta["final_dir"] == "adapter" and meta["adapter"]["base_model"] == "unsloth/Qwen3-0.6B" and meta["adapter"]["r"] == 16
    assert json.loads((out / "run.json").read_text())["origin"] == "import"
    assert files_of(out / "adapter") == ["adapter_config.json", "adapter_model.safetensors"]
    assert not (out / ".incoming").exists()
    # Without the base the local path in adapter_config.json is refused, as invalid_spec naming the field.
    out2 = tmp_path / "out2"
    out2.mkdir()
    ctx2 = JobContext(Job(id="j", op="adapter_import", spec={}, output_dir=out2, input_dir=src), lambda e: None)
    with pytest.raises(SpecError, match="not a Hugging Face repo") as err:
        worker.run(Job(id="j", op="adapter_import", spec=worker.validate("adapter_import", {"files": ["pie.zip"]}), output_dir=out2,
                       input_dir=src), ctx2)
    assert err.value.field == "base"
    with pytest.raises(SpecError, match="exactly one"):
        worker.validate("adapter_import", {"repo": "a/b", "files": ["x"]})
    with pytest.raises(SpecError):
        worker.validate("adapter_mix", {"adapters": [{"path": "/a", "weight": 1}], "combination_type": "linear"})
