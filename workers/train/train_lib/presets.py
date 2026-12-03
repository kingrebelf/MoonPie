"""Architectures of models built from scratch (packages/shared/src/training.ts PRETRAIN_PRESETS). Pure Python."""
from __future__ import annotations

from typing import Any

PRETRAIN_PRESETS: dict[str, dict[str, Any]] = {
    "nano": {"label": "Nano (~25M)", "hidden": 384, "layers": 6, "heads": 6, "kv_heads": 6, "intermediate": 1024, "context": 1024},
    "micro": {"label": "Micro (~110M)", "hidden": 768, "layers": 12, "heads": 12, "kv_heads": 4, "intermediate": 2048, "context": 2048},
    "small": {"label": "Small (~350M)", "hidden": 1024, "layers": 24, "heads": 16, "kv_heads": 4, "intermediate": 2816, "context": 2048},
    "base": {"label": "Base (~1B)", "hidden": 2048, "layers": 22, "heads": 32, "kv_heads": 8, "intermediate": 5632, "context": 2048},
}
FIELDS = ("hidden", "layers", "heads", "kv_heads", "intermediate", "context")


def resolve_architecture(pretrain: dict[str, Any] | None) -> dict[str, int]:
    """The preset's numbers with the request's explicit fields on top (preset custom: every field is required)."""
    pretrain = pretrain or {}
    preset = pretrain.get("preset", "micro")
    if preset == "custom":
        base: dict[str, Any] = {}
    elif preset in PRETRAIN_PRESETS:
        base = dict(PRETRAIN_PRESETS[preset])
    else:
        raise ValueError(f"unknown pretrain preset {preset!r}")
    arch = {f: pretrain.get(f) if pretrain.get(f) is not None else base.get(f) for f in FIELDS}
    missing = [f for f, v in arch.items() if v is None]
    if missing:
        raise ValueError("pretrain preset custom needs " + ", ".join(missing))
    arch = {k: int(v) for k, v in arch.items()}
    if arch["hidden"] % arch["heads"]:
        raise ValueError(f"pretrain: hidden ({arch['hidden']}) must be a multiple of heads ({arch['heads']})")
    if arch["heads"] % arch["kv_heads"]:
        raise ValueError(f"pretrain: heads ({arch['heads']}) must be a multiple of kv_heads ({arch['kv_heads']})")
    if (arch["hidden"] // arch["heads"]) % 2:
        raise ValueError("pretrain: hidden / heads must be even (rotary embeddings)")
    return arch


def llama_config_kwargs(arch: dict[str, int], vocab_size: int, bos_token_id: int | None, eos_token_id: int | None,
                        pad_token_id: int | None, tie_embeddings: bool = True) -> dict[str, Any]:
    """Keyword arguments for transformers.LlamaConfig."""
    return {
        "vocab_size": int(vocab_size),
        "hidden_size": arch["hidden"],
        "num_hidden_layers": arch["layers"],
        "num_attention_heads": arch["heads"],
        "num_key_value_heads": arch["kv_heads"],
        "intermediate_size": arch["intermediate"],
        "max_position_embeddings": arch["context"],
        "rms_norm_eps": 1e-5,
        "rope_theta": 10000.0,
        "hidden_act": "silu",
        "initializer_range": 0.02,
        "tie_word_embeddings": tie_embeddings,
        "bos_token_id": bos_token_id,
        "eos_token_id": eos_token_id,
        "pad_token_id": pad_token_id,
        "use_cache": True,
        "attention_bias": False,
        "mlp_bias": False,
    }


def estimate_params(arch: dict[str, int], vocab_size: int, tie_embeddings: bool = True) -> int:
    """Parameter count of the Llama decoder (embeddings included)."""
    h, inter, layers = arch["hidden"], arch["intermediate"], arch["layers"]
    head_dim = h // arch["heads"]
    attn = h * h * 2 + 2 * h * arch["kv_heads"] * head_dim  # q, o + k, v
    mlp = 3 * h * inter
    norms = 2 * h
    embed = vocab_size * h * (1 if tie_embeddings else 2)
    return layers * (attn + mlp + norms) + embed + h


def group_texts(token_lists: list[list[int]], block: int, eos_id: int | None) -> list[list[int]]:
    """Concatenate tokenised documents (each followed by EOS) and cut into blocks of exactly `block` tokens; the
    incomplete tail is dropped (kept when it is the only block and at least 16 tokens long, padded by the collator)."""
    flat: list[int] = []
    for ids in token_lists:
        flat.extend(ids)
        if eos_id is not None and (not ids or ids[-1] != eos_id):
            flat.append(eos_id)
    blocks = [flat[i:i + block] for i in range(0, len(flat) - block + 1, block)]
    if not blocks and len(flat) >= 16:
        blocks = [flat]
    return blocks
