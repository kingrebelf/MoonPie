"""Image LoRA training for FLUX.2 Klein 4B (op `train_lora` of the image worker, docs/TRAINING.md "Image LoRAs").

How it trains:

- The pictures (cropped as the dataset says) are resized to an aspect bucket of about `resolution`² pixels, sides a
  multiple of 16, and encoded once by the pipeline's VAE; the captions once by its text encoder. Both are kept on the
  CPU, so the text encoder can leave the GPU while the transformer trains.
- The adapter is trained on FLUX.2 Klein **base** 4B when it is installed (Black Forest Labs' advice: train on the
  undistilled model, use the LoRA on the 4-step distilled one), else on the distilled model itself (works, weaker).
- Rectified flow: x_t = (1 - σ) x0 + σ ε, the transformer predicts ε - x0 (MSE). σ is drawn logit-normal and shifted
  toward noise (`timestep_shift`, 3 by default), as the FLUX trainers do.
- fp16 only (a V100 has no bf16): the base weights are fp16 and frozen, the LoRA pairs fp32, the loss scaled
  (GradScaler) so small gradients do not vanish; gradient checkpointing keeps a 1024 px step inside 32 GB.
- Every `sample_every` steps the adapter is saved and, when there are preview prompts, pictures are made with it on
  the distilled model (4 steps, the way it will be used), so the person picks the checkpoint by eye, not by loss.

The pure parts (buckets, σ sampling, the loss, the loop) take no pipeline and are tested on a tiny transformer on the
CPU (tests/test_lora_train.py).
"""
from __future__ import annotations

import json
import math
import random
import time
from pathlib import Path
from typing import Any, Callable

BASE_MODEL_ID = "black-forest-labs/FLUX.2-klein-base-4B"
#: Attention projections of the double-stream and single-stream blocks (diffusers module names). The FF layers are
#: left alone: rank for rank they add size more than likeness.
TARGETS = (r"(transformer_blocks\.\d+\.attn\.(to_q|to_k|to_v|to_out\.0|add_q_proj|add_k_proj|add_v_proj|to_add_out)"
           r"|single_transformer_blocks\.\d+\.attn\.(to_qkv_mlp_proj|to_out))$")
PREFIX = "transformer."
SIDE = 16           # pixels: VAE 8x and the 2x2 patching
MAX_ASPECT = 4.0
#: Strength the previews use (and Studio Images starts at): on the 4-step distilled model a LoRA shows its look
#: reliably at about 1.5, weakly at 1.0, whichever model it was trained on (tests on V100S, 11 Dec 2026).
PREVIEW_STRENGTH = 1.5


# ---------------------------------------------------------------------------------------------------- pictures
def bucket_size(width: int, height: int, resolution: int) -> tuple[int, int]:
    """The bucket (w, h) for a picture: its aspect (clamped to 1:4..4:1), an area of about resolution², sides a
    multiple of 16, never larger than the picture itself rounded down (small pictures are not blown up past 1.0x
    beyond one step)."""
    aspect = max(1 / MAX_ASPECT, min(MAX_ASPECT, width / max(1, height)))
    w = math.sqrt(resolution * resolution * aspect)
    h = w / aspect
    w, h = max(SIDE, int(round(w / SIDE)) * SIDE), max(SIDE, int(round(h / SIDE)) * SIDE)
    return w, h


def prepare_picture(path: str, crop: list[int] | None, resolution: int, flip: bool = False):
    """Open, crop (x, y, w, h in source pixels), centre-crop to the bucket's aspect and resize. RGB PIL image."""
    from PIL import Image, ImageOps
    with Image.open(path) as source:
        image = ImageOps.exif_transpose(source).convert("RGB")
    if crop:
        x, y, w, h = (int(v) for v in crop)
        x, y = max(0, x), max(0, y)
        w, h = min(w, image.width - x), min(h, image.height - y)
        if w >= 8 and h >= 8:
            image = image.crop((x, y, x + w, y + h))
    bw, bh = bucket_size(image.width, image.height, resolution)
    image = ImageOps.fit(image, (bw, bh), Image.LANCZOS)
    if flip:
        image = ImageOps.mirror(image)
    return image


# ---------------------------------------------------------------------------------------------------- the maths
def sample_sigmas(n: int, generator, shift: float):
    """Logit-normal σ in (0, 1), shifted toward noise: σ' = shift σ / (1 + (shift - 1) σ)."""
    import torch
    u = torch.randn(n, generator=generator)
    sigma = torch.sigmoid(u)
    return (shift * sigma) / (1 + (shift - 1) * sigma)


def latent_ids(height: int, width: int):
    """Position ids (T, H, W, L) of a packed latent of height x width tokens, as the pipeline makes them."""
    import torch
    return torch.cartesian_prod(torch.arange(1), torch.arange(height), torch.arange(width), torch.arange(1))


def text_ids(length: int):
    import torch
    return torch.cartesian_prod(torch.arange(1), torch.arange(1), torch.arange(1), torch.arange(length))


def flow_loss(transformer, x0, ids, embeds, tids, sigma, noise):
    """MSE between the transformer's prediction at x_t and the flow ε - x0. x0/noise [B, L, C], sigma [B]."""
    import torch
    s = sigma.view(-1, 1, 1).to(x0.dtype)
    noisy = (1 - s) * x0 + s * noise
    pred = transformer(hidden_states=noisy, timestep=sigma.to(x0.dtype), guidance=None, encoder_hidden_states=embeds,
                       txt_ids=tids, img_ids=ids, return_dict=False)[0]
    target = (noise - x0).float()
    return torch.nn.functional.mse_loss(pred.float(), target)


class Example:
    """One picture as the loop sees it: packed latent [L, C] (CPU), its ids, and its caption's embeddings [T, D]."""

    def __init__(self, latent, ids, embeds, tids):
        self.latent, self.ids, self.embeds, self.tids = latent, ids, embeds, tids


def train_loop(transformer, examples: list[Example], *, steps: int, learning_rate: float, rank: int, alpha: float,
               device, dtype, seed: int = 0, shift: float = 3.0, null_embeds=None, caption_dropout: float = 0.05,
               grad_clip: float = 1.0, warmup: int = 20, on_step: Callable[[int, float, float], None] | None = None,
               on_checkpoint: Callable[[int, dict], None] | None = None, checkpoint_every: int = 0,
               cancelled: Callable[[], bool] = lambda: False, use_scaler: bool | None = None) -> dict:
    """Train a LoRA on `transformer` in place. Returns {"wrapped", "final_loss", "steps"}; the adapter stays injected
    (the caller saves it with lora_lite.save and removes it)."""
    import torch
    from moonpie_worker import lora_lite
    if not examples:
        raise ValueError("no pictures to train on")
    wrapped = lora_lite.inject(transformer, TARGETS, rank, alpha)
    params = list(lora_lite.parameters(wrapped))
    optimizer = torch.optim.AdamW(params, lr=learning_rate, betas=(0.9, 0.999), weight_decay=1e-4, eps=1e-8)
    scheduler = torch.optim.lr_scheduler.LambdaLR(optimizer, lambda step: min(1.0, (step + 1) / max(1, warmup)))
    scaler_on = (dtype == torch.float16 and str(device).startswith("cuda")) if use_scaler is None else use_scaler
    scaler = torch.amp.GradScaler("cuda", enabled=scaler_on) if scaler_on else None
    generator = torch.Generator().manual_seed(seed)
    order = random.Random(seed)
    transformer.train()
    ema = None
    done = 0
    for step in range(1, steps + 1):
        if cancelled():
            break
        ex = examples[order.randrange(len(examples))]
        x0 = ex.latent.unsqueeze(0).to(device, dtype)
        noise = torch.randn(x0.shape, generator=generator).to(device, dtype)
        sigma = sample_sigmas(1, generator, shift).to(device)
        embeds = null_embeds if (null_embeds is not None and order.random() < caption_dropout) else ex.embeds
        embeds = embeds.unsqueeze(0).to(device, dtype)
        tids = text_ids(embeds.shape[1]).unsqueeze(0).to(device)
        loss = flow_loss(transformer, x0, ex.ids.unsqueeze(0).to(device), embeds, tids, sigma, noise)
        if not torch.isfinite(loss):
            optimizer.zero_grad(set_to_none=True)
            if scaler is not None:
                scaler.update(scaler.get_scale() / 2)
            continue
        if scaler is not None:
            scaler.scale(loss).backward()
            scaler.unscale_(optimizer)
            torch.nn.utils.clip_grad_norm_(params, grad_clip)
            scaler.step(optimizer)
            scaler.update()
        else:
            loss.backward()
            torch.nn.utils.clip_grad_norm_(params, grad_clip)
            optimizer.step()
        optimizer.zero_grad(set_to_none=True)
        scheduler.step()
        value = float(loss.detach())
        ema = value if ema is None else 0.95 * ema + 0.05 * value
        done = step
        if on_step:
            on_step(step, value, ema)
        if on_checkpoint and checkpoint_every and step % checkpoint_every == 0 and step < steps:
            transformer.eval()
            on_checkpoint(step, wrapped)
            transformer.train()
    transformer.eval()
    return {"wrapped": wrapped, "final_loss": ema, "steps": done}


# ---------------------------------------------------------------------------------------------------- the op
def base_transformer_available() -> bool:
    """Is FLUX.2 Klein base 4B in the Hugging Face cache (the worker runs offline)?"""
    try:
        from huggingface_hub import try_to_load_from_cache
        found = try_to_load_from_cache(BASE_MODEL_ID, "transformer/config.json")
        return isinstance(found, str)
    except Exception:  # noqa: BLE001
        return False


def encode_examples(pipe, pictures: list[dict], resolution: int, device, flip: bool, ctx) -> list[Example]:
    """VAE latents and caption embeddings of every picture (on the GPU, kept on the CPU)."""
    import numpy as np
    import torch
    out: list[Example] = []
    cache: dict[str, Any] = {}
    total = len(pictures) * (2 if flip else 1)
    for index, item in enumerate(pictures):
        ctx.check_cancelled()
        caption = item.get("caption") or ""
        if caption not in cache:
            embeds, _ = pipe.encode_prompt(prompt=caption, device=device)
            cache[caption] = embeds[0].to("cpu", torch.float16)
        for mirrored in ([False, True] if flip else [False]):
            image = prepare_picture(item["path"], item.get("crop"), resolution, mirrored)
            pixels = torch.from_numpy(np.asarray(image, dtype=np.float32) / 127.5 - 1.0).permute(2, 0, 1).unsqueeze(0)
            latent = pipe._encode_vae_image(pixels.to(device, pipe.vae.dtype), generator=None)   # [1, C, h, w]
            _, _, h, w = latent.shape
            packed = latent.reshape(1, latent.shape[1], h * w).permute(0, 2, 1)[0]
            out.append(Example(packed.to("cpu", torch.float16), latent_ids(h, w), cache[caption], None))
        ctx.progress(0.02 + 0.08 * (index + 1) * (2 if flip else 1) / total, f"encoding pictures {index + 1}/{len(pictures)}")
    return out


def run(worker, spec: dict, ctx) -> dict:
    """The `train_lora` op. Runs under the worker's GPU lock with the pipeline loaded."""
    import torch
    from moonpie_worker import Cancelled, JobError, lora_lite
    pipe = worker.pipeline
    if pipe is None or not worker.on_gpu:
        raise JobError("Image model is waiting for a GPU", code="failed", retryable=True)
    started = time.monotonic()
    device = torch.device("cuda:0")
    dtype = torch.float16
    steps, rank = int(spec["steps"]), int(spec["rank"])
    alpha = float(spec.get("alpha") or rank)
    resolution = int(spec["resolution"])
    prompts = [p for p in spec.get("sample_prompts") or [] if p.strip()][:4]
    every = int(spec.get("sample_every") or 0)
    seed = int(spec.get("seed") or 0)
    worker.drop_loras()
    ctx.stage("encoding", 0.02)
    with torch.no_grad():
        examples = encode_examples(pipe, spec["images"], resolution, device, bool(spec.get("flip")), ctx)
        null_embeds = pipe.encode_prompt(prompt="", device=device)[0][0].to("cpu", torch.float16)
        preview_embeds = [pipe.encode_prompt(prompt=p, device=device)[0].to("cpu", torch.float16) for p in prompts]
    pipe.text_encoder.to("cpu")
    torch.cuda.empty_cache()

    use_base = spec.get("base", "auto") != "distilled" and base_transformer_available()
    distilled = pipe.transformer
    trained = distilled
    if use_base:
        ctx.stage("loading the base model", 0.1)
        from diffusers import Flux2Transformer2DModel
        distilled.to("cpu")
        torch.cuda.empty_cache()
        trained = Flux2Transformer2DModel.from_pretrained(BASE_MODEL_ID, subfolder="transformer", torch_dtype=dtype).to(device)
    else:
        ctx.log("FLUX.2 Klein base 4B is not installed: training on the distilled model (works, a little weaker)",
                level="warning")
    trained.enable_gradient_checkpointing()
    metrics: list[dict] = []
    samples: list[dict] = []
    tick = {"t": time.monotonic()}

    def on_step(step: int, loss: float, ema: float) -> None:
        now = time.monotonic()
        per = now - tick["t"]
        tick["t"] = now
        eta = round(per * (steps - step))
        metrics.append({"step": step, "loss": round(loss, 5), "loss_avg": round(ema, 5)})
        ctx.progress(0.12 + 0.85 * step / steps, step=step, steps=steps, loss=round(ema, 5), eta_s=eta)

    def previews(step: int, wrapped) -> None:
        name = f"checkpoints/step-{step:05d}.safetensors"
        lora_lite.save(ctx.path(name), wrapped, PREFIX, {"base": BASE_MODEL_ID if use_base else "distilled", "step": step})
        ctx.add_output(name, "lora", step=step)
        if not preview_embeds:
            return
        ctx.stage(f"previews at step {step}", None)
        if use_base:
            trained.to("cpu")
            distilled.to(device)
            merged = lora_lite.Merged(distilled)
            merged.apply(ctx.path(name), PREVIEW_STRENGTH, PREFIX)
        else:
            for layer in wrapped.values():
                layer.scaling *= PREVIEW_STRENGTH
        try:
            with torch.inference_mode():
                for index, embeds in enumerate(preview_embeds):
                    ctx.check_cancelled()
                    generator = torch.Generator(device=device).manual_seed(seed + index)
                    side = bucket_size(1, 1, min(resolution, 1024))[0]
                    image = pipe(prompt_embeds=embeds.to(device), width=side, height=side, guidance_scale=1.0,
                                 num_inference_steps=4, generator=generator).images[0]
                    file = f"samples/step-{step:05d}-{index}.png"
                    image.save(ctx.path(file))
                    ctx.add_output(file, "image", step=step, prompt=prompts[index], width=image.width, height=image.height)
                    samples.append({"step": step, "prompt": prompts[index], "file": file})
                    ctx.preview("image", file=file, step=step, prompt=prompts[index])
        finally:
            if not use_base:
                for layer in wrapped.values():
                    layer.scaling /= PREVIEW_STRENGTH
            if use_base:
                merged.restore()
                distilled.to("cpu")
                trained.to(device)
                torch.cuda.empty_cache()
        ctx.stage("training", None)

    ctx.stage("training", 0.12)
    torch.cuda.reset_peak_memory_stats(0)
    try:
        result = train_loop(trained, examples, steps=steps, learning_rate=float(spec["learning_rate"]), rank=rank,
                            alpha=alpha, device=device, dtype=dtype, seed=seed, shift=float(spec.get("timestep_shift") or 3.0),
                            null_embeds=null_embeds, caption_dropout=float(spec.get("caption_dropout", 0.05)),
                            on_step=on_step, on_checkpoint=previews, checkpoint_every=every,
                            cancelled=lambda: ctx.cancelled)
        if ctx.cancelled:
            raise Cancelled()
        info = {"base": BASE_MODEL_ID if use_base else "distilled", "steps": result["steps"], "trigger": spec.get("trigger") or "",
                "resolution": resolution, "images": len(spec["images"])}
        size = lora_lite.save(ctx.path("lora.safetensors"), result["wrapped"], PREFIX, info)
        ctx.add_output("lora.safetensors", "lora", bytes=size)
        peak = round(torch.cuda.max_memory_allocated(0) / 1024**3, 2)
        if preview_embeds:
            previews(result["steps"], result["wrapped"])
        Path(ctx.path("metrics.jsonl")).write_text("".join(json.dumps(m) + "\n" for m in metrics))
        ctx.add_output("metrics.jsonl", "metrics")
    finally:
        lora_lite.strip(trained)   # the distilled model must never keep a half-trained adapter
        trained.disable_gradient_checkpointing()
        if use_base:
            del trained
            torch.cuda.empty_cache()
            distilled.to(device)
        pipe.text_encoder.to(device)
        torch.cuda.empty_cache()
    return {"steps": result["steps"], "final_loss": result["final_loss"], "rank": rank, "alpha": alpha,
            "trained_on": info["base"], "images": len(spec["images"]), "examples": len(examples),
            "samples": samples, "peak_allocated_gib": peak, "elapsed_seconds": round(time.monotonic() - started, 1)}
