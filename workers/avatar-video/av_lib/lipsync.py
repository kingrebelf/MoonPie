"""LatentSync 1.6 (ByteDance, Apache-2.0): lip-sync generated onto real footage, 512 px mouth region.

On a V100: fp16 (upstream only enables it on sm80+), PyTorch SDPA (memory-efficient kernel), DeepCache. A long video
runs in chunks of about 30 s cut at pauses, each through the stock pipeline, then the chunks are joined; the driving
footage is continuous across chunks, so the joins do not show. A frame whose face the detector misses borrows the
previous frame's alignment instead of failing the whole video.

The person-trained mode swaps the U-Net weights for a fine-tune (train_lipsync.py) without reloading anything else.
"""
from __future__ import annotations

import gc
import math
import os
import shutil
import sys
import time
from pathlib import Path
from typing import Callable

# OpenCV before torch: torchvision's libpng loaded first breaks cv2.imread ("libpng error: bad parameters to zlib").
import cv2  # noqa: F401,E402
import torch

from . import media as M
from .plan import audio_chunks

CONFIG = "configs/unet/stage2_512.yaml"


def _robust_affine(original):
    """ImageProcessor.affine_transform that falls back to the last good alignment when no face is found."""
    def affine_transform(self, image):
        try:
            result = original(self, image)
            self._moonpie_last = result
            self._moonpie_misses = 0
            return result
        except RuntimeError as exc:
            if "Face not detected" not in str(exc) or getattr(self, "_moonpie_last", None) is None:
                raise
            self._moonpie_misses = getattr(self, "_moonpie_misses", 0) + 1
            if self._moonpie_misses > 50:  # two seconds without a face: the footage is wrong, say so
                raise RuntimeError("No face found for more than two seconds of the footage") from exc
            face, box, matrix = self._moonpie_last
            # Same alignment, this frame's pixels.
            import cv2
            import numpy as np
            from einops import rearrange
            m = matrix.squeeze(0).float().cpu().numpy() if torch.is_tensor(matrix) else np.asarray(matrix, dtype=np.float32).reshape(2, 3)
            # kornia warps to (H, W) = (face_size[1], face_size[0]); OpenCV takes (W, H).
            warped = cv2.warpAffine(np.ascontiguousarray(image), m, (self.restorer.face_size[0], self.restorer.face_size[1]),
                                    borderMode=cv2.BORDER_REPLICATE)
            warped = cv2.resize(warped, (self.resolution, self.resolution), interpolation=cv2.INTER_LANCZOS4)
            return rearrange(torch.from_numpy(warped), "h w c -> c h w"), box, matrix
    return affine_transform


class LipSyncEngine:
    def __init__(self, src_dir: str, ckpt_dir: str, vae_dir: str = "stabilityai/sd-vae-ft-mse", device: str = "cuda:0"):
        self.src_dir, self.ckpt_dir, self.vae_dir, self.device = src_dir, ckpt_dir, vae_dir, device
        self.pipe = None
        self.base_state: dict | None = None
        self.weights = "base"
        self.config = None
        self.load_seconds = 0.0

    def _prepare_tree(self) -> None:
        """LatentSync opens `checkpoints/...` and `configs/...` relative to the working directory."""
        link = Path(self.src_dir) / "checkpoints"
        if link.is_symlink() and os.readlink(link) != self.ckpt_dir:
            link.unlink()
        if not link.exists():
            link.symlink_to(self.ckpt_dir, target_is_directory=True)
        os.chdir(self.src_dir)
        if self.src_dir not in sys.path:
            sys.path.insert(0, self.src_dir)

    def load(self, report: Callable[[str, float], None] = lambda s, p: None) -> None:
        started = time.monotonic()
        self._prepare_tree()
        report("importing LatentSync", 0.05)
        from omegaconf import OmegaConf
        from diffusers import AutoencoderKL, DDIMScheduler
        from latentsync.models.unet import UNet3DConditionModel
        from latentsync.pipelines.lipsync_pipeline import LipsyncPipeline
        from latentsync.whisper.audio2feature import Audio2Feature
        import latentsync.utils.image_processor as ip
        if not getattr(ip.ImageProcessor.affine_transform, "_moonpie", False):
            patched = _robust_affine(ip.ImageProcessor.affine_transform)
            patched._moonpie = True  # type: ignore[attr-defined]
            ip.ImageProcessor.affine_transform = patched
        config = OmegaConf.load(CONFIG)
        self.config = config
        dtype = torch.float16
        report("loading the audio encoder (whisper tiny)", 0.15)
        whisper = "checkpoints/whisper/small.pt" if config.model.cross_attention_dim == 768 else "checkpoints/whisper/tiny.pt"
        audio_encoder = Audio2Feature(model_path=whisper, device="cuda", num_frames=config.data.num_frames,
                                      audio_feat_length=config.data.audio_feat_length)
        report("loading the VAE", 0.3)
        vae = AutoencoderKL.from_pretrained(self.vae_dir, torch_dtype=dtype)
        vae.config.scaling_factor = 0.18215
        vae.config.shift_factor = 0
        # sd-vae-ft-mse is stable in fp16; without this diffusers decodes in fp32 (3x slower on a V100).
        vae.config.force_upcast = False
        report("loading the LatentSync 1.6 U-Net", 0.45)
        unet, _ = UNet3DConditionModel.from_pretrained(OmegaConf.to_container(config.model), "checkpoints/latentsync_unet.pt", device="cpu")
        unet = unet.to(dtype=dtype)
        self.base_state = {k: v.detach().clone() for k, v in unet.state_dict().items()}
        scheduler = DDIMScheduler.from_pretrained("configs")
        self.pipe = LipsyncPipeline(vae=vae, audio_encoder=audio_encoder, unet=unet, scheduler=scheduler).to("cuda")
        self.pipe.set_progress_bar_config(disable=True)
        self.weights = "base"
        self.load_seconds = time.monotonic() - started
        report("ready", 1.0)

    def unload(self) -> None:
        self.pipe = None
        self.base_state = None
        gc.collect()
        torch.cuda.empty_cache()

    def use_weights(self, checkpoint: str | None) -> str:
        """Base weights (None) or a person's fine-tune (a .pt/.safetensors holding the trained U-Net tensors)."""
        assert self.pipe is not None and self.base_state is not None
        wanted = checkpoint or "base"
        if wanted == self.weights:
            return wanted
        unet = self.pipe.unet
        # In place: LatentSync's own load_state_dict assumes a whole checkpoint (it reads conv_in first).
        current = dict(unet.named_parameters())
        current.update(dict(unet.named_buffers()))
        with torch.no_grad():
            for key, value in self.base_state.items():  # back to the base first
                current[key].copy_(value)
            if checkpoint is not None:
                if checkpoint.endswith(".safetensors"):
                    from safetensors.torch import load_file
                    delta = load_file(checkpoint)
                else:
                    data = torch.load(checkpoint, map_location="cpu", weights_only=True)
                    delta = data.get("state_dict", data)
                unknown = [k for k in delta if k not in current]
                if unknown:
                    raise RuntimeError(f"the trained weights do not fit LatentSync 1.6 ({unknown[0]} ...)")
                for key, value in delta.items():
                    current[key].copy_(value.to(current[key].dtype))
        self.weights = wanted
        return wanted

    def _one(self, video: str, audio: str, out: str, steps: int, guidance: float, seed: int, deepcache: bool,
             temp: str, on_step: Callable[[], None]) -> None:
        from accelerate.utils import set_seed
        set_seed(seed)
        helper = None
        if deepcache:
            from DeepCache import DeepCacheSDHelper
            helper = DeepCacheSDHelper(pipe=self.pipe)
            helper.set_params(cache_interval=3, cache_branch_id=0)
            helper.enable()
        try:
            cfg = self.config
            self.pipe(video_path=video, audio_path=audio, video_out_path=out, num_frames=cfg.data.num_frames,
                      num_inference_steps=steps, guidance_scale=guidance, weight_dtype=torch.float16,
                      width=cfg.data.resolution, height=cfg.data.resolution, mask_image_path=cfg.data.mask_image_path,
                      temp_dir=temp, callback=lambda *a: on_step(), callback_steps=1)
        finally:
            if helper is not None:
                helper.disable()
        if not Path(out).is_file():
            raise RuntimeError("LatentSync wrote no video")

    def run(self, driving: str, audio: str, out: str, work: str, *, steps: int = 20, guidance: float = 1.5, seed: int = 1247,
            deepcache: bool = True, checkpoint: str | None = None, chunk_target: float = 30.0,
            progress: Callable[[float, str], None] | None = None, cancelled: Callable[[], bool] | None = None) -> dict:
        """Lip-sync `audio` (16 kHz wav) onto the silent `driving` video (25 fps, as long as the audio) -> `out` (with audio)."""
        if self.pipe is None:
            raise RuntimeError("LatentSync is not loaded")
        self._prepare_tree()
        weights = self.use_weights(checkpoint)
        Path(work).mkdir(parents=True, exist_ok=True)
        seconds = M.audio_seconds(audio)
        chunks = audio_chunks(seconds, M.silences(audio), target=chunk_target, longest=chunk_target * 1.5)
        frames_total = max(1, int(round(seconds * 25)))
        per_step = {"done": 0, "total": sum(math.ceil(max(1, round((c.end - c.start) * 25)) / 16) for c in chunks) * steps}

        def on_step():
            if cancelled and cancelled():
                raise InterruptedError("cancelled")
            per_step["done"] += 1
            if progress:
                progress(min(0.99, per_step["done"] / max(1, per_step["total"])), f"lip-syncing ({per_step['done']}/{per_step['total']} steps)")

        parts = []
        started = time.monotonic()
        for n, chunk in enumerate(chunks):
            a, b = int(round(chunk.start * 25)), int(round(chunk.end * 25))
            vpart = os.path.join(work, f"drive-{n:03d}.mp4")
            apart = os.path.join(work, f"audio-{n:03d}.wav")
            opart = os.path.join(work, f"sync-{n:03d}.mp4")
            M.run([M.FFMPEG, "-y", "-v", "error", "-nostdin", "-i", driving, "-vf", f"select='between(n\\,{a}\\,{b - 1})',setpts=N/25/TB",
                   "-an", "-c:v", "libx264", "-crf", "12", "-preset", "fast", "-pix_fmt", "yuv420p", "-r", "25", vpart], cancelled=cancelled)
            M.extract_audio(audio, apart, 16000, chunk.start, chunk.end)
            self._one(vpart, apart, opart, steps, guidance, seed + n, deepcache, os.path.join(work, f"tmp-{n:03d}"), on_step)
            parts.append(opart)
        joined = os.path.join(work, "sync.mp4")
        M.concat(parts, joined, cancelled=cancelled)
        shutil.move(joined, out)
        elapsed = time.monotonic() - started
        return {"chunks": len(chunks), "frames": frames_total, "seconds": round(elapsed, 2), "weights": weights,
                "seconds_per_video_second": round(elapsed / max(seconds, 0.01), 2)}
