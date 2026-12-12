"""Image LoRA training (lora_train.py) on the CPU with a tiny FLUX.2 transformer: buckets, picture preparation, the
flow loss and the loop (an adapter that over-fits one picture lowers the loss; the base weights never change).

Needs torch and diffusers (skipped without them). Run: <venv>/bin/python -m pytest workers/image/tests/test_lora_train.py
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

torch = pytest.importorskip("torch")
diffusers = pytest.importorskip("diffusers")
HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "common"))

import lora_train as L  # noqa: E402
from moonpie_worker import lora_lite  # noqa: E402


def tiny():
    from diffusers import Flux2Transformer2DModel
    torch.manual_seed(0)
    return Flux2Transformer2DModel(num_layers=1, num_single_layers=1, attention_head_dim=16, num_attention_heads=2,
                                   joint_attention_dim=32, in_channels=8, timestep_guidance_channels=16,
                                   axes_dims_rope=(4, 4, 4, 4), guidance_embeds=False)


def test_buckets():
    assert L.bucket_size(1000, 1000, 1024) == (1024, 1024)
    w, h = L.bucket_size(1600, 900, 768)
    assert w % 16 == 0 and h % 16 == 0 and w > h and abs(w * h - 768 * 768) / (768 * 768) < 0.05
    w, h = L.bucket_size(10000, 100, 512)   # clamped to 4:1
    assert round(w / h) == 4


def test_prepare_picture_crop_and_flip(tmp_path):
    from PIL import Image
    image = Image.new("RGB", (400, 300), (255, 0, 0))
    image.paste((0, 0, 255), (0, 0, 100, 300))
    file = tmp_path / "a.png"
    image.save(file)
    out = L.prepare_picture(str(file), [0, 0, 200, 200], 256)
    assert out.size == (256, 256) and out.getpixel((10, 128))[2] > 200
    mirrored = L.prepare_picture(str(file), [0, 0, 200, 200], 256, flip=True)
    assert mirrored.getpixel((245, 128))[2] > 200


def test_targets_match_both_block_kinds():
    names = lora_lite.linear_names(tiny(), L.TARGETS)
    assert "transformer_blocks.0.attn.to_q" in names and "transformer_blocks.0.attn.to_add_out" in names
    assert "single_transformer_blocks.0.attn.to_qkv_mlp_proj" in names
    assert not any("ff" in n or "embedder" in n or "modulation" in n for n in names)


def test_sigmas_shifted_toward_noise():
    g = torch.Generator().manual_seed(0)
    plain = L.sample_sigmas(4000, g, 1.0).mean()
    shifted = L.sample_sigmas(4000, torch.Generator().manual_seed(0), 3.0).mean()
    assert 0.45 < plain < 0.55 and shifted > plain + 0.1


def test_loop_overfits_one_picture_and_keeps_base(tmp_path):
    model = tiny()
    base = {k: v.clone() for k, v in model.state_dict().items()}
    g = torch.Generator().manual_seed(3)
    example = L.Example(torch.randn(16, 8, generator=g), L.latent_ids(4, 4), torch.randn(5, 32, generator=g), None)
    losses = []
    checkpoints = []
    result = L.train_loop(model, [example], steps=150, learning_rate=3e-3, rank=4, alpha=4, device="cpu",
                          dtype=torch.float32, seed=1, shift=1.0, warmup=5,
                          on_step=lambda s, loss, ema: losses.append(ema),
                          on_checkpoint=lambda s, w: checkpoints.append(s), checkpoint_every=50)
    assert result["steps"] == 150 and checkpoints == [50, 100]
    assert losses[-1] < losses[5] * 0.85
    file = tmp_path / "l.safetensors"
    lora_lite.save(file, result["wrapped"], L.PREFIX)
    lora_lite.remove(model, result["wrapped"])
    for k, v in model.state_dict().items():
        assert torch.equal(v, base[k]), k
    merged = lora_lite.Merged(model)
    assert merged.apply(file, 1.0, L.PREFIX) == len(lora_lite.linear_names(model, L.TARGETS))
    merged.restore()


def test_cancel_stops_early():
    model = tiny()
    ex = L.Example(torch.randn(16, 8), L.latent_ids(4, 4), torch.randn(5, 32), None)
    calls = {"n": 0}

    def cancelled():
        calls["n"] += 1
        return calls["n"] > 3
    result = L.train_loop(model, [ex], steps=100, learning_rate=1e-3, rank=2, alpha=2, device="cpu",
                          dtype=torch.float32, cancelled=cancelled)
    assert result["steps"] == 3
