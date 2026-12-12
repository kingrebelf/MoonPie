"""lora_lite (moonpie_worker/lora_lite.py): inject, train a step, save, read, merge and restore exactly. CPU torch.

Run: workers/.venv/bin/python -m pytest workers/common/tests/test_lora_lite.py
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

torch = pytest.importorskip("torch")
pytest.importorskip("safetensors")
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from moonpie_worker import lora_lite  # noqa: E402


class Net(torch.nn.Module):
    def __init__(self):
        super().__init__()
        self.attn = torch.nn.ModuleDict({"to_q": torch.nn.Linear(8, 8), "to_k": torch.nn.Linear(8, 8)})
        self.ff = torch.nn.Linear(8, 4)

    def forward(self, x):
        return self.ff(self.attn["to_q"](x) + self.attn["to_k"](x))


def test_untrained_adapter_changes_nothing_and_only_lora_trains():
    torch.manual_seed(0)
    net = Net()
    x = torch.randn(3, 8)
    before = net(x).detach()
    wrapped = lora_lite.inject(net, r"attn\.to_(q|k)$", rank=2, alpha=2)
    assert sorted(wrapped) == ["attn.to_k", "attn.to_q"]
    assert torch.allclose(net(x), before)
    trainable = [n for n, p in net.named_parameters() if p.requires_grad]
    assert all("lora_" in n for n in trainable) and len(trainable) == 4


def test_save_read_merge_restore(tmp_path):
    torch.manual_seed(1)
    net = Net()
    x = torch.randn(5, 8)
    original = {k: v.clone() for k, v in net.state_dict().items()}
    wrapped = lora_lite.inject(net, r"attn\.to_q$", rank=4, alpha=8)
    opt = torch.optim.SGD(list(lora_lite.parameters(wrapped)), lr=0.5)
    for _ in range(3):
        loss = (net(x) - 1).pow(2).mean()
        loss.backward()
        opt.step()
        opt.zero_grad()
    with torch.no_grad():
        trained_out = net(x)
    file = tmp_path / "a.safetensors"
    size = lora_lite.save(file, wrapped, "transformer.", {"base": "test"})
    assert size > 0
    pairs, meta = lora_lite.read(file, "transformer.")
    assert list(pairs) == ["attn.to_q"] and meta["rank"] == 4 and meta["alpha"] == 8 and meta["base"] == "test"
    lora_lite.remove(net, wrapped)
    assert isinstance(net.attn["to_q"], torch.nn.Linear)
    merged = lora_lite.Merged(net)
    assert merged.apply(file, 1.0, "transformer.") == 1
    with torch.no_grad():
        # fp16 storage of A/B: close, not identical
        assert torch.allclose(net(x), trained_out, atol=2e-2)
    merged.restore()
    for k, v in net.state_dict().items():
        assert torch.equal(v, original[k]), k


def test_wrong_shape_restores_and_raises(tmp_path):
    big = torch.nn.Module()
    big.attn = torch.nn.ModuleDict({"to_q": torch.nn.Linear(16, 16)})
    wrapped = lora_lite.inject(big, r"to_q$", rank=2, alpha=2)
    torch.nn.init.normal_(wrapped["attn.to_q"].lora_B)
    file = tmp_path / "b.safetensors"
    lora_lite.save(file, wrapped)
    net = Net()
    snapshot = {k: v.clone() for k, v in net.state_dict().items()}
    merged = lora_lite.Merged(net)
    with pytest.raises(ValueError, match="shape"):
        merged.apply(file)
    for k, v in net.state_dict().items():
        assert torch.equal(v, snapshot[k])


def test_strip_and_key():
    net = Net()
    lora_lite.inject(net, r"to_q$", 2, 2)
    assert lora_lite.strip(net) == 1 and isinstance(net.attn["to_q"], torch.nn.Linear)
    assert lora_lite.adapters_key([{"path": "a", "scale": 1}]) == lora_lite.adapters_key([{"path": "a", "scale": 1.0}])
