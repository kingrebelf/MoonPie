"""The fp16 fix of the Z-Image worker is exact: each shrunk layer feeds an RMSNorm, which ignores its input's scale.
Runs on the CPU with a two-block stand-in of the transformer (torch needed; skipped without it).

Run: workers/.venv/bin/python -m pytest workers/image-zimage/tests
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "common"))

torch = pytest.importorskip("torch")
import worker as W  # noqa: E402
from moonpie_worker import SpecError  # noqa: E402
from moonpie_worker.schema import validate  # noqa: E402

SCHEMA = json.loads((HERE / "manifest.json").read_text())["ops"]["generate"]["job_schema"]


class RMSNorm(torch.nn.Module):
    def __init__(self, dim):
        super().__init__()
        self.weight = torch.nn.Parameter(torch.rand(dim) + 0.5)

    def forward(self, x):
        return x * torch.rsqrt(x.pow(2).mean(-1, keepdim=True) + 1e-12) * self.weight


class Block(torch.nn.Module):
    """The shape of a Z-Image block: x + norm2(attn_out(.)) and x + norm2(w2(silu(w1 x) * w3 x))."""

    def __init__(self, dim=16, hidden=32):
        super().__init__()
        self.attention = torch.nn.Module()
        self.attention.to_out = torch.nn.ModuleList([torch.nn.Linear(dim, dim, bias=False)])
        self.attention_norm2 = RMSNorm(dim)
        self.feed_forward = torch.nn.Module()
        self.feed_forward.w1 = torch.nn.Linear(dim, hidden, bias=False)
        self.feed_forward.w2 = torch.nn.Linear(hidden, dim, bias=False)
        self.feed_forward.w3 = torch.nn.Linear(dim, hidden, bias=False)
        self.ffn_norm2 = RMSNorm(dim)

    def forward(self, x):
        x = x + self.attention_norm2(self.attention.to_out[0](x))
        ff = self.feed_forward
        return x + self.ffn_norm2(ff.w2(torch.nn.functional.silu(ff.w1(x)) * ff.w3(x)))


class Transformer(torch.nn.Module):
    def __init__(self):
        super().__init__()
        self.noise_refiner = torch.nn.ModuleList([Block()])
        self.context_refiner = torch.nn.ModuleList([Block()])
        self.layers = torch.nn.ModuleList([Block(), Block()])

    def forward(self, x):
        for block in [*self.noise_refiner, *self.layers]:
            x = block(x)
        return x


def test_fix_keeps_the_output_and_shrinks_the_layers():
    torch.manual_seed(0)
    model = Transformer().double()
    x = torch.randn(3, 16, dtype=torch.float64) * 50
    before = model(x)
    weight = model.layers[0].attention.to_out[0].weight.clone()
    assert W.fp16_safe(model) == 4
    after = model(x)
    assert torch.allclose(before, after, rtol=1e-9, atol=1e-9)
    assert torch.allclose(model.layers[0].attention.to_out[0].weight * W.FP16_ATTN_DIV, weight)


def test_spec_refuses_references_and_keeps_defaults():
    worker = W.ZImageWorker()
    spec = validate({"prompt": "a cafe menu"}, SCHEMA)
    assert spec["steps"] == 8 and spec["width"] == 1024 and "reference_images" not in spec
    worker.check("generate", spec)
    with pytest.raises(SpecError, match="cannot edit pictures"):
        worker.check("generate", {**spec, "reference_images": ["abc"]})
    with pytest.raises(SpecError, match="multiples of 16"):
        worker.check("generate", {**spec, "width": 1000})
