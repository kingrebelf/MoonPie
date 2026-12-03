"""Fine-tune LatentSync 1.6 on one person's footage: how their mouth, teeth and lips move when they speak.

1. dataset: every usable clip of the profile (25 fps, with sound) is cut into 5 s pieces; each frame is aligned to a
   512 px face crop with LatentSync's own face alignment, written with its 16 kHz audio. A piece where the face is
   missing for more than 10% of the frames is left out.
2. training: the U-Net's spatial attention layers (`attentions.`, 258 M parameters: where the mouth's look lives; the
   temporal layers stay as trained by ByteDance), fp32 masters for those and fp16 for the frozen rest, under fp16
   autocast with a gradient scaler (V100: no bf16), gradient checkpointing, AdamW. Training `attentions.` and
   `motion_modules.` together (675 M) runs out of memory on 32 GB. Loss: noise MSE, plus LPIPS on
   the decoded lower half of the face (4 random frames per step) when `pixel_loss` is on; LatentSync's SyncNet loss
   (all 16 frames decoded) is off by default: it does not fit 32 GB together with the U-Net's activations.
3. output: only the trained tensors, fp16 safetensors (`lipsync.safetensors`), loaded over the base at render time.
"""
from __future__ import annotations

import json
import math
import os
import random
import time
from pathlib import Path
from typing import Callable

# OpenCV before torch: torchvision's libpng loaded first breaks cv2.imread ("libpng error: bad parameters to zlib").
import cv2  # noqa: F401,E402
import numpy as np

from . import media as M

PIECE_FRAMES = 125


def prepare_dataset(clips: list[str], out_dir: str, *, src_dir: str, resolution: int = 512, max_pieces: int = 400,
                    progress: Callable[[float, str], None] | None = None, cancelled: Callable[[], bool] | None = None) -> dict:
    """Aligned 512 px face pieces with audio from normalised 25 fps clips. Returns counts."""
    import cv2
    import torch
    from latentsync.utils.image_processor import ImageProcessor
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    processor = ImageProcessor(resolution, device="cuda")
    pieces = 0
    skipped = 0
    plan: list[tuple[str, int, int]] = []
    lengths: dict[str, int] = {}
    for clip in clips:
        info = M.probe(clip)
        if not info["has_audio"]:
            skipped += 1
            continue
        lengths[clip] = int(round(info["duration"] * 25))
    # Little footage (under 5 minutes): pieces overlap by half, so a short profile still gives the trainer variety.
    stride = PIECE_FRAMES if sum(lengths.values()) >= 300 * 25 else PIECE_FRAMES // 2
    for clip, frames in lengths.items():
        for start in range(0, frames - PIECE_FRAMES + 1, stride):
            plan.append((clip, start, start + PIECE_FRAMES))
    random.Random(0).shuffle(plan)
    plan = plan[:max_pieces]
    for n, (clip, a, b) in enumerate(plan):
        if cancelled and cancelled():
            raise InterruptedError("cancelled")
        frames = M.read_frames(clip, a, b)
        faces = []
        misses = 0
        last = None
        for frame in frames:
            rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            try:
                face, _, _ = processor.affine_transform(rgb)
                last = face
            except RuntimeError:
                misses += 1
                face = last
            if face is None:
                misses += 1
                continue
            faces.append(face.permute(1, 2, 0).numpy())
        if misses > 0.1 * len(frames) or len(faces) < len(frames):
            skipped += 1
            continue
        name = out / f"p{n:04d}.mp4"
        wav = out / f"p{n:04d}.wav"
        M.extract_audio(clip, wav, 16000, a / 25.0, b / 25.0)
        writer = M.FrameWriter(name.with_suffix(".silent.mp4"), resolution, resolution, 25, crf=12)
        try:
            for f in faces:
                writer.write(np.ascontiguousarray(cv2.cvtColor(f.astype(np.uint8), cv2.COLOR_RGB2BGR)))
            writer.close()
        except BaseException:
            writer.abort()
            raise
        M.run([M.FFMPEG, "-y", "-v", "error", "-nostdin", "-i", str(name.with_suffix(".silent.mp4")), "-i", str(wav), "-map", "0:v",
               "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-ar", "16000", "-ac", "1", "-shortest", str(name)])
        name.with_suffix(".silent.mp4").unlink(missing_ok=True)
        wav.unlink(missing_ok=True)
        pieces += 1
        if progress:
            progress((n + 1) / max(1, len(plan)), f"aligning faces: piece {n + 1} of {len(plan)}")
    del processor
    torch.cuda.empty_cache()
    return {"pieces": pieces, "skipped": skipped, "seconds": round(pieces * PIECE_FRAMES / 25, 1)}


def trainable(name: str, modules: tuple[str, ...]) -> bool:
    return any(m in name for m in modules)


def train(dataset_dir: str, out_path: str, *, src_dir: str, vae_dir: str = "stabilityai/sd-vae-ft-mse", steps: int = 1500, lr: float = 1e-5, seed: int = 1247,
          pixel_loss: bool = True, sync_loss: bool = False, pixel_frames: int = 4, modules: tuple[str, ...] = ("attentions.",),
          save_every: int = 500, on_step: Callable[[int, int, dict], None] | None = None,
          cancelled: Callable[[], bool] | None = None, log: Callable[[str], None] = print) -> dict:
    """Fine-tune and write the trained tensors to `out_path` (.safetensors). Checkpoints every `save_every` steps."""
    import torch
    import torch.nn.functional as F
    from diffusers import AutoencoderKL, DDIMScheduler
    from einops import rearrange
    from omegaconf import OmegaConf
    from safetensors.torch import save_file
    from latentsync.data.unet_dataset import UNetDataset
    from latentsync.models.unet import UNet3DConditionModel
    from latentsync.whisper.audio2feature import Audio2Feature

    torch.manual_seed(seed)
    random.seed(seed)
    np.random.seed(seed)
    device = torch.device("cuda:0")
    config = OmegaConf.load("configs/unet/stage2_512.yaml")
    cache = Path(dataset_dir) / "cache"
    config.data.train_fileslist = ""
    config.data.train_data_dir = dataset_dir
    config.data.audio_embeds_cache_dir = str(cache / "embeds")
    config.data.audio_mel_cache_dir = str(cache / "mel")
    config.data.batch_size = 1
    config.run.use_syncnet = bool(sync_loss and pixel_loss)
    config.run.pixel_space_supervise = bool(pixel_loss)
    config.run.trepa_loss_weight = 0  # VideoMAE-g feature loss: 2 GB more and slow; not worth it for one person
    Path(config.data.audio_embeds_cache_dir).mkdir(parents=True, exist_ok=True)

    scheduler = DDIMScheduler.from_pretrained("configs")
    vae = AutoencoderKL.from_pretrained(vae_dir, torch_dtype=torch.float16)
    vae.config.scaling_factor = 0.18215
    vae.config.shift_factor = 0
    vae.requires_grad_(False)
    vae.to(device)
    if pixel_loss:
        vae.enable_gradient_checkpointing()
    audio_encoder = Audio2Feature(model_path="checkpoints/whisper/tiny.pt", device=device,
                                  audio_embeds_cache_dir=config.data.audio_embeds_cache_dir,
                                  num_frames=config.data.num_frames, audio_feat_length=config.data.audio_feat_length)
    unet, _ = UNet3DConditionModel.from_pretrained(OmegaConf.to_container(config.model), "checkpoints/latentsync_unet.pt", device=device)
    unet.requires_grad_(False)
    # The frozen part in fp16 (half the memory); the trained tensors stay fp32 masters for the optimizer.
    unet.to(dtype=torch.float16)
    names = []
    for name, param in unet.named_parameters():
        if trainable(name, modules):
            param.data = param.data.float()
            param.requires_grad = True
            names.append(name)
    params = [p for p in unet.parameters() if p.requires_grad]
    log(f"trainable tensors: {len(names)}, parameters: {sum(p.numel() for p in params) / 1e6:.1f} M")
    unet.enable_gradient_checkpointing()
    optimizer = torch.optim.AdamW(params, lr=lr, weight_decay=1e-2)
    scaler = torch.amp.GradScaler("cuda")

    syncnet = lpips_fn = None
    if config.run.use_syncnet:
        from latentsync.models.stable_syncnet import StableSyncNet
        sync_cfg = OmegaConf.load(config.data.syncnet_config_path)
        syncnet = StableSyncNet(OmegaConf.to_container(sync_cfg.model), gradient_checkpointing=True).to(device=device, dtype=torch.float16)
        ckpt = torch.load(sync_cfg.ckpt.inference_ckpt_path, map_location=device, weights_only=True)
        syncnet.load_state_dict(ckpt["state_dict"])
        syncnet.requires_grad_(False)
        del ckpt
    if pixel_loss:
        import lpips
        lpips_fn = lpips.LPIPS(net="vgg").to(device)
        lpips_fn.requires_grad_(False)

    dataset = UNetDataset(dataset_dir, config)
    loader = torch.utils.data.DataLoader(dataset, batch_size=1, shuffle=True, num_workers=4, drop_last=True,
                                         worker_init_fn=dataset.worker_init_fn, persistent_workers=True)
    if len(dataset) == 0:
        raise ValueError("no training pieces")
    frames = config.data.num_frames
    res = config.data.resolution
    vsf = 2 ** (len(vae.config.block_out_channels) - 1)
    history: list[dict] = []
    started = time.monotonic()
    step = 0
    unet.train()

    def save(path: str) -> None:
        state = {k: v.detach().to(torch.float16).cpu().contiguous() for k, v in unet.state_dict().items() if k in set(names)}
        tmp = path + ".tmp"
        save_file(state, tmp, metadata={"base": "ByteDance/LatentSync-1.6", "modules": ",".join(modules), "steps": str(step)})
        os.replace(tmp, path)

    while step < steps:
        for batch in loader:
            if step >= steps:
                break
            if cancelled and cancelled():
                raise InterruptedError("cancelled")
            with torch.no_grad():
                feat = audio_encoder.audio2feat(batch["video_path"][0])
                audio = audio_encoder.crop_overlap_audio_window(feat, batch["start_idx"][0]).unsqueeze(0).to(device, dtype=torch.float16)
                gt = rearrange(batch["gt_pixel_values"].to(device, dtype=torch.float16), "b f c h w -> (b f) c h w")
                masked = rearrange(batch["masked_pixel_values"].to(device, dtype=torch.float16), "b f c h w -> (b f) c h w")
                masks = rearrange(batch["masks"].to(device, dtype=torch.float16), "b f c h w -> (b f) c h w")
                ref = rearrange(batch["ref_pixel_values"].to(device, dtype=torch.float16), "b f c h w -> (b f) c h w")
                enc = lambda x: rearrange(vae.encode(x).latent_dist.sample(), "(b f) c h w -> b c f h w", f=frames) * vae.config.scaling_factor  # noqa: E731
                gt_l, masked_l, ref_l = enc(gt), enc(masked), enc(ref)
                masks = rearrange(F.interpolate(masks, size=res // vsf), "(b f) c h w -> b c f h w", f=frames)
                # Mixed noise (shared across frames + independent), LatentSync's recipe.
                shared = torch.randn_like(gt_l[:, :, :1]).repeat(1, 1, frames, 1, 1) * (0.5 ** 0.5)
                noise = shared + torch.randn_like(gt_l) * (0.5 ** 0.5)
                t = torch.randint(0, scheduler.config.num_train_timesteps, (1,), device=device).long()
                noisy = scheduler.add_noise(gt_l, noise, t)
                unet_in = torch.cat([noisy, masks, masked_l, ref_l], dim=1)
            with torch.autocast(device_type="cuda", dtype=torch.float16):
                pred = unet(unet_in, t, encoder_hidden_states=audio).sample
            loss_recon = F.mse_loss(pred.float(), noise.float())
            loss = loss_recon
            parts = {"recon": float(loss_recon)}
            if pixel_loss:
                alpha = scheduler.alphas_cumprod.to(device)[t].view(-1, 1, 1, 1, 1)
                pred_x0 = (noisy - (1 - alpha).sqrt() * pred.float()) / alpha.sqrt()
                # Decode only a few frames (activations of a 16-frame decode with gradients do not fit 32 GB).
                pick = torch.randperm(frames, device=device)[:pixel_frames] if (syncnet is None and pixel_frames < frames) else torch.arange(frames, device=device)
                x0 = rearrange(pred_x0, "b c f h w -> (b f) c h w")[pick]
                with torch.autocast(device_type="cuda", dtype=torch.float16):
                    pixels = vae.decode(x0.half() / vae.config.scaling_factor).sample
                lower = pixels[:, :, res // 2:, :]
                loss_lp = lpips_fn(lower.float(), gt[pick][:, :, res // 2:, :].float()).mean()
                loss = loss + 0.1 * loss_lp
                parts["lpips"] = float(loss_lp)
                if syncnet is not None and isinstance(batch["mel"], torch.Tensor):
                    from latentsync.utils.util import cosine_loss
                    mel = batch["mel"].to(device, dtype=torch.float16)
                    small = F.interpolate(pixels, size=(256, 256), mode="bicubic")
                    sync_in = rearrange(small, "(b f) c h w -> b (f c) h w", f=frames)[:, :, 128:, :]
                    with torch.autocast(device_type="cuda", dtype=torch.float16):
                        v_emb, a_emb = syncnet(sync_in, mel)
                    loss_sync = cosine_loss(v_emb.float(), a_emb.float(), torch.ones((1, 1), device=device)).mean()
                    loss = loss + 0.05 * loss_sync
                    parts["sync"] = float(loss_sync)
            optimizer.zero_grad(set_to_none=True)
            scaler.scale(loss).backward()
            scaler.unscale_(optimizer)
            torch.nn.utils.clip_grad_norm_(params, 1.0)
            scaler.step(optimizer)
            scaler.update()
            step += 1
            point = {"step": step, "loss": round(float(loss), 5), **{k: round(v, 5) for k, v in parts.items()},
                     "seconds": round(time.monotonic() - started, 1), "peak_vram_mb": torch.cuda.max_memory_allocated() >> 20}
            history.append(point)
            if on_step:
                on_step(step, steps, point)
            if save_every and step % save_every == 0 and step < steps:
                save(out_path)
    save(out_path)
    with open(Path(out_path).with_suffix(".json"), "w", encoding="utf-8") as fh:
        json.dump({"steps": step, "lr": lr, "modules": list(modules), "pixel_loss": pixel_loss, "sync_loss": bool(syncnet),
                   "pieces": len(dataset), "seconds": round(time.monotonic() - started, 1)}, fh)
    return {"steps": step, "seconds": round(time.monotonic() - started, 1), "pieces": len(dataset),
            "final_loss": history[-1]["loss"] if history else None, "peak_vram_mb": torch.cuda.max_memory_allocated() >> 20,
            "history": history[-50:]}
