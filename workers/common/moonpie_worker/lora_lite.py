"""A small LoRA toolkit for the workers that train or use adapters without PEFT (the image and voice environments do
not have it): wrap chosen `nn.Linear` layers with a low-rank update for training, save it as a PEFT-style
safetensors file, and later merge a saved adapter into a model's weights (and take it out again, exactly) for
generation.

File layout (what diffusers' `load_lora_weights` and ComfyUI read for PEFT adapters):
`<prefix><module>.lora_A.weight` [r, in] and `<prefix><module>.lora_B.weight` [out, r], fp16, with the metadata
`moonpie_lora` = JSON `{"rank", "alpha", "targets", "base", ...}`. The update of a layer is
`W += scale * (alpha / rank) * B @ A`.

Training keeps the base layer frozen (its own dtype, fp16 on a V100) and the A/B pair in fp32; the update is computed
in fp32 and added in the input's dtype. B starts at zero, so an untrained adapter changes nothing.
"""
from __future__ import annotations

import json
import math
import re
from typing import Iterable

import torch
from torch import nn

META_KEY = "moonpie_lora"


class LoraLinear(nn.Module):
    """`base(x) + (dropout(x) @ A^T @ B^T) * alpha / rank`, with `base` frozen."""

    def __init__(self, base: nn.Linear, rank: int, alpha: float, dropout: float = 0.0):
        super().__init__()
        if rank < 1:
            raise ValueError("rank must be at least 1")
        self.base = base
        self.rank = rank
        self.alpha = float(alpha)
        self.scaling = self.alpha / rank
        device = base.weight.device
        self.lora_A = nn.Parameter(torch.empty(rank, base.in_features, device=device, dtype=torch.float32))
        self.lora_B = nn.Parameter(torch.zeros(base.out_features, rank, device=device, dtype=torch.float32))
        nn.init.kaiming_uniform_(self.lora_A, a=math.sqrt(5))
        self.dropout = nn.Dropout(dropout) if dropout > 0 else nn.Identity()
        for p in self.base.parameters():
            p.requires_grad_(False)

    @property
    def weight(self) -> torch.Tensor:  # code that reads `.weight` of a Linear (dtype checks) keeps working
        return self.base.weight

    @property
    def bias(self):
        return self.base.bias

    @property
    def in_features(self) -> int:
        return self.base.in_features

    @property
    def out_features(self) -> int:
        return self.base.out_features

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        out = self.base(x)
        update = (self.dropout(x).to(torch.float32) @ self.lora_A.t()) @ self.lora_B.t()
        return out + (update * self.scaling).to(out.dtype)


def _set_child(root: nn.Module, name: str, module: nn.Module) -> None:
    parent_name, _, child = name.rpartition(".")
    parent = root.get_submodule(parent_name) if parent_name else root
    setattr(parent, child, module)


def linear_names(model: nn.Module, pattern: str) -> list[str]:
    """Names of the `nn.Linear` modules whose full name matches `pattern` (re.search)."""
    regex = re.compile(pattern)
    return [name for name, module in model.named_modules() if isinstance(module, nn.Linear) and regex.search(name)]


def inject(model: nn.Module, pattern: str, rank: int, alpha: float, dropout: float = 0.0) -> dict[str, LoraLinear]:
    """Wrap every matching Linear with a LoraLinear; freeze everything else. Returns {name: wrapper}."""
    for p in model.parameters():
        p.requires_grad_(False)
    names = linear_names(model, pattern)
    if not names:
        raise ValueError(f"no Linear layer matches {pattern!r}")
    wrapped: dict[str, LoraLinear] = {}
    for name in names:
        layer = LoraLinear(model.get_submodule(name), rank, alpha, dropout)
        _set_child(model, name, layer)
        wrapped[name] = layer
    return wrapped


def remove(model: nn.Module, wrapped: dict[str, LoraLinear]) -> None:
    """Put the original layers back (the adapter is dropped)."""
    for name, layer in wrapped.items():
        _set_child(model, name, layer.base)


def strip(model: nn.Module) -> int:
    """Put back the original layer of every LoraLinear left in `model` (after a failed run). Returns how many."""
    found = [(name, module) for name, module in model.named_modules() if isinstance(module, LoraLinear)]
    for name, module in found:
        _set_child(model, name, module.base)
    return len(found)


def parameters(wrapped: dict[str, LoraLinear]) -> Iterable[nn.Parameter]:
    for layer in wrapped.values():
        yield layer.lora_A
        yield layer.lora_B


def adapter_tensors(wrapped: dict[str, LoraLinear], prefix: str = "") -> dict[str, torch.Tensor]:
    out: dict[str, torch.Tensor] = {}
    for name, layer in wrapped.items():
        out[f"{prefix}{name}.lora_A.weight"] = layer.lora_A.detach().to("cpu", torch.float16).contiguous()
        out[f"{prefix}{name}.lora_B.weight"] = layer.lora_B.detach().to("cpu", torch.float16).contiguous()
    return out


def save(path, wrapped: dict[str, LoraLinear], prefix: str = "", info: dict | None = None) -> int:
    """Write the adapter (fp16). Returns the file's size in bytes."""
    from safetensors.torch import save_file
    first = next(iter(wrapped.values()))
    meta = {"rank": first.rank, "alpha": first.alpha, "targets": len(wrapped), "prefix": prefix, **(info or {})}
    tensors = adapter_tensors(wrapped, prefix)
    tmp = f"{path}.tmp"
    save_file(tensors, tmp, metadata={META_KEY: json.dumps(meta), "format": "pt"})
    import os
    os.replace(tmp, path)
    return os.path.getsize(path)


def read(path, prefix: str = "") -> tuple[dict[str, tuple[torch.Tensor, torch.Tensor]], dict]:
    """A saved adapter: {module name (without prefix): (A, B)} and its metadata. Raises ValueError when the file is
    not a LoRA of this layout."""
    from safetensors import safe_open
    pairs: dict[str, dict[str, torch.Tensor]] = {}
    with safe_open(str(path), framework="pt") as handle:
        raw_meta = (handle.metadata() or {}).get(META_KEY)
        meta = json.loads(raw_meta) if raw_meta else {}
        for key in handle.keys():
            match = re.match(r"^(.*)\.lora_([AB])\.weight$", key)
            if not match:
                continue
            name = match.group(1)
            if prefix and name.startswith(prefix):
                name = name[len(prefix):]
            pairs.setdefault(name, {})[match.group(2)] = handle.get_tensor(key)
    out = {name: (pair["A"], pair["B"]) for name, pair in pairs.items() if "A" in pair and "B" in pair}
    if not out:
        raise ValueError("the file holds no LoRA pairs (lora_A / lora_B)")
    return out, meta


class Merged:
    """Adapters merged into a model's weights, with the original weights kept (on the CPU) so that `restore()` puts
    the model back exactly as it was. Several adapters may be merged at once, each with its own strength."""

    def __init__(self, model: nn.Module):
        self.model = model
        self.originals: dict[str, torch.Tensor] = {}
        self.key: str | None = None

    def apply(self, path, strength: float = 1.0, prefix: str = "") -> int:
        """Merge one adapter. Returns the number of layers it changed. A layer the model lacks, or of another shape,
        raises ValueError (after restoring), so a wrong adapter never leaves the model half-changed."""
        pairs, meta = read(path, prefix)
        alpha = meta.get("alpha")
        changed = 0
        try:
            for name, (a, b) in pairs.items():
                try:
                    layer = self.model.get_submodule(name)
                except AttributeError as exc:
                    raise ValueError(f"the model has no layer {name}") from exc
                if not isinstance(layer, nn.Linear):
                    raise ValueError(f"{name} is not a linear layer")
                rank = a.shape[0]
                if a.shape[1] != layer.in_features or b.shape != (layer.out_features, rank):
                    raise ValueError(f"{name}: the adapter's shape does not fit this model")
                scale = strength * (float(alpha) / rank if alpha else 1.0)
                weight = layer.weight
                if name not in self.originals:
                    self.originals[name] = weight.detach().to("cpu", copy=True)
                delta = (b.to(weight.device, torch.float32) @ a.to(weight.device, torch.float32)) * scale
                with torch.no_grad():
                    weight.copy_((weight.to(torch.float32) + delta).to(weight.dtype))
                changed += 1
        except Exception:
            self.restore()
            raise
        return changed

    def restore(self) -> None:
        with torch.no_grad():
            for name, original in self.originals.items():
                weight = self.model.get_submodule(name).weight
                weight.copy_(original.to(weight.device))
        self.originals.clear()
        self.key = None


def adapters_key(items: list[dict]) -> str:
    """A stable key for a list of {path, scale}: the same adapters at the same strengths need no new merge."""
    return json.dumps([[str(item["path"]), round(float(item.get("scale", 1.0)), 4)] for item in items])
