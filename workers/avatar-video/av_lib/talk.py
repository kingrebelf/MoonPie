"""InfiniteTalk (Wan 2.1 I2V 14B + audio adapter) on a Tesla V100: fp16 compute, no bf16, no FlashAttention.

The upstream pipeline (MeiGen-AI/InfiniteTalk, Apache-2.0) assumes bf16 and FlashAttention 2. Here:
  * attention goes through xFormers' memory-efficient kernel (works on sm70), key padding handled per sample;
  * the 14B DiT's Linear weights stay on the GPU in float8 (e4m3) and are cast to fp16 one layer at a time
    (the same trick as the video worker), so the model needs about 15 GB instead of 28;
  * the lightx2v step-distillation LoRA is merged before the fp8 cast (4 to 8 steps instead of 40);
  * T5 (umt5-xxl) runs on the CPU in fp32 (fp16 overflows) and its outputs are cached per prompt;
  * the merged fp8 weights are cached on disk after the first load.

The pipeline object is built here instead of through its constructor, which can only read fp32 shards.
"""
from __future__ import annotations

import gc
import math
import os
import sys
import time
import types
from collections import OrderedDict
from pathlib import Path
from typing import Any, Callable

# OpenCV before torch: torchvision's libpng loaded first breaks cv2.imread ("libpng error: bad parameters to zlib").
import cv2  # noqa: F401,E402
import torch
import torch.nn as nn
import torch.nn.functional as F

FP8 = torch.float8_e4m3fn


class Fp8Linear(nn.Module):
    """A Linear whose weight lives on the GPU in fp8 and is cast to the input's dtype for each call."""

    def __init__(self, weight: torch.Tensor, bias: torch.Tensor | None, compute_dtype=torch.float16):
        super().__init__()
        self.in_features, self.out_features = weight.shape[1], weight.shape[0]
        self.register_buffer("weight", weight.to(FP8), persistent=True)
        self.register_buffer("bias", None if bias is None else bias.to(compute_dtype), persistent=True)
        self.compute_dtype = compute_dtype

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        dtype = x.dtype if x.dtype in (torch.float16, torch.float32) else self.compute_dtype
        weight = self.weight.to(dtype)
        bias = None if self.bias is None else self.bias.to(dtype)
        return F.linear(x, weight, bias)


def xformers_attention(q, k, v, q_lens=None, k_lens=None, dropout_p=0.0, softmax_scale=None, q_scale=None,
                       causal=False, window_size=(-1, -1), deterministic=False, dtype=torch.float16, version=None):
    """Drop-in for wan.modules.attention.flash_attention: q, k, v are [B, L, N, D]; returns [B, Lq, N, D]."""
    import xformers.ops as xops
    out_dtype = q.dtype
    half = torch.float16
    q, k, v = q.to(half), k.to(half), v.to(half)
    if q_scale is not None:
        q = q * q_scale
    bias = xops.LowerTriangularMask() if causal else None
    b, lk = k.shape[0], k.shape[1]
    lens = None
    if k_lens is not None:
        lens = [int(x) for x in (k_lens.tolist() if torch.is_tensor(k_lens) else k_lens)]
    if lens is not None and any(n < lk for n in lens):
        outs = [xops.memory_efficient_attention(q[i:i + 1], k[i:i + 1, :lens[i]], v[i:i + 1, :lens[i]], attn_bias=bias,
                                                scale=softmax_scale) for i in range(b)]
        out = torch.cat(outs, 0)
    else:
        out = xops.memory_efficient_attention(q, k, v, attn_bias=bias, scale=softmax_scale)
    return out.to(out_dtype)


def stub_xfuser() -> None:
    """InfiniteTalk imports xfuser (multi-GPU sequence parallelism) at module level; one GPU never calls it. A stub
    instead of the package (which wants FlashAttention): rank 0 of a world of 1."""
    if "xfuser" in sys.modules:
        return
    try:
        import xfuser  # noqa: F401
        return
    except ImportError:
        pass

    def _no_group():
        raise RuntimeError("sequence parallelism is not available in this worker")
    root, core, dist = (types.ModuleType(n) for n in ("xfuser", "xfuser.core", "xfuser.core.distributed"))
    dist.get_sequence_parallel_rank = lambda: 0
    dist.get_sequence_parallel_world_size = lambda: 1
    dist.get_sp_group = _no_group
    dist.init_distributed_environment = lambda *a, **k: None
    dist.initialize_model_parallel = lambda *a, **k: None
    long_ctx = types.ModuleType("xfuser.core.long_ctx_attention")
    long_ctx.xFuserLongContextAttention = object
    root.core, core.distributed, core.long_ctx_attention = core, dist, long_ctx
    sys.modules.update({"xfuser": root, "xfuser.core": core, "xfuser.core.distributed": dist, "xfuser.core.long_ctx_attention": long_ctx})


def shim_diffusers() -> None:
    """InfiniteTalk imports `no_init_weights` and `ContextManagers` from diffusers (0.33+); this environment pins 0.32.2
    for LatentSync. transformers has both, with the same behaviour."""
    import diffusers.models.modeling_utils as mu
    if not hasattr(mu, "no_init_weights"):
        from transformers.modeling_utils import no_init_weights
        mu.no_init_weights = no_init_weights
    if not hasattr(mu, "ContextManagers"):
        from transformers.utils.generic import ContextManagers
        mu.ContextManagers = ContextManagers


def patch_gc() -> None:
    """InfiniteTalk calls torch_gc() (gc.collect + empty_cache + ipc_collect) inside its attention-map loop: about 240
    times per model call. With the T5 and the merged weights in host memory each collect takes a fraction of a second,
    which made one call take minutes. Memory is managed per window here instead."""
    import wan.multitalk as wm
    import wan.utils.multitalk_utils as mu
    mu.torch_gc = lambda: None
    # Between steps and before the VAE decode: give cached blocks back (no gc.collect).
    wm.torch_gc = torch.cuda.empty_cache


def patch_attention() -> None:
    import wan.modules.attention as attn
    attn.flash_attention = xformers_attention
    attn.attention = xformers_attention
    for name in list(sys.modules):
        if name.startswith("wan.") and hasattr(sys.modules[name], "flash_attention"):
            sys.modules[name].flash_attention = xformers_attention


def fp8_linears(model: nn.Module, device: torch.device, compute_dtype=torch.float16, skip: tuple[str, ...] = ()) -> int:
    """Replace every nn.Linear under `blocks` with Fp8Linear on `device`. Returns the number replaced."""
    count = 0
    for name, module in list(model.named_modules()):
        for child_name, child in list(module.named_children()):
            full = f"{name}.{child_name}" if name else child_name
            if isinstance(child, nn.Linear) and full.startswith("blocks.") and not any(s in full for s in skip):
                setattr(module, child_name, Fp8Linear(child.weight.data.to(device), None if child.bias is None else child.bias.data.to(device), compute_dtype))
                count += 1
    return count


def lora_pairs(lora: dict[str, torch.Tensor]) -> dict[str, tuple[torch.Tensor, torch.Tensor, float | None]]:
    """{module path: (down, up, alpha)} from kohya (`lora_down/lora_up/alpha`) or PEFT (`lora_A/lora_B`) names."""
    out: dict[str, tuple[torch.Tensor, torch.Tensor, float | None]] = {}
    for key, value in lora.items():
        for down_tag, up_tag in ((".lora_down.weight", ".lora_up.weight"), (".lora_A.weight", ".lora_B.weight")):
            if key.endswith(down_tag):
                base = key[: -len(down_tag)]
                up = lora.get(base + up_tag)
                if up is None:
                    continue
                alpha = lora.get(base + ".alpha")
                path = base
                for prefix in ("diffusion_model.", "model.diffusion_model.", "lora_unet_", "transformer."):
                    if path.startswith(prefix):
                        path = path[len(prefix):]
                out[path] = (value, up, float(alpha) if alpha is not None else None)
    return out


def merge_lora(state: dict[str, torch.Tensor], lora: dict[str, torch.Tensor], scale: float = 1.0) -> int:
    """W += scale * (alpha / rank) * up @ down, in fp32, for every pair whose target weight exists."""
    merged = 0
    for path, (down, up, alpha) in lora_pairs(lora).items():
        key = path + ".weight"
        if key not in state:
            continue
        rank = down.shape[0]
        factor = scale * ((alpha / rank) if alpha else 1.0)
        weight = state[key]
        delta = (up.float() @ down.float()) * factor
        state[key] = (weight.float() + delta).to(weight.dtype if weight.dtype != FP8 else torch.float16)
        merged += 1
    # Full deltas some LoRA files carry next to the low-rank pairs (Kijai's format): biases (`.diff_b`) and norm or
    # other weights (`.diff`).
    for key, value in lora.items():
        base = key
        for prefix in ("diffusion_model.", "model.diffusion_model."):
            base = base.removeprefix(prefix)
        target = base[: -len(".diff_b")] + ".bias" if base.endswith(".diff_b") else base[: -len(".diff")] + ".weight" if base.endswith(".diff") else None
        if target is None or target not in state:
            continue
        weight = state[target]
        state[target] = (weight.float() + scale * value.float()).to(weight.dtype if weight.dtype != FP8 else torch.float16)
        merged += 1
    return merged


class _StaysOnCpu:
    """Stands in for the T5 module where the pipeline moves it to the GPU (`.to`, `.cpu`): it stays on the CPU."""

    def to(self, *args, **kwargs):
        return self

    def cpu(self):
        return self


class CachedT5:
    """Wraps wan's T5EncoderModel: encodes on the CPU in fp32 (fp16 overflows; 23 GB is too much for the GPU), returns
    the tensors on the device asked for, remembers the last results per text. Used with the pipeline's GPU path
    (`t5_cpu` False), because its CPU path passes a list where the model wants a tensor."""

    def __init__(self, inner, cache: "OrderedDict[str, Any]", size: int = 16):
        self.inner, self.cache, self.size = inner, cache, size
        self.model = _StaysOnCpu()

    def __call__(self, texts, device):
        key = "\x00".join(texts)
        if key not in self.cache:
            with torch.no_grad():
                out = self.inner(texts, torch.device("cpu"))
            self.cache[key] = [t.detach() for t in out]
            while len(self.cache) > self.size:
                self.cache.popitem(last=False)
        self.cache.move_to_end(key)
        # In the model's dtype: it casts its input to the text embedding's dtype (wan multitalk_model forward).
        return [t.to(device=device, dtype=torch.float16) for t in self.cache[key]]


class TalkEngine:
    """Owns one InfiniteTalk pipeline on one GPU."""

    def __init__(self, src_dir: str, wan_dir: str, dit_file: str, infinitetalk_file: str, wav2vec_dir: str,
                 lora_file: str | None, cache_dir: str, device: str = "cuda:0", lora_scale: float = 1.0):
        self.src_dir, self.wan_dir, self.dit_file = src_dir, wan_dir, dit_file
        self.infinitetalk_file, self.wav2vec_dir, self.lora_file = infinitetalk_file, wav2vec_dir, lora_file
        self.cache_dir, self.device, self.lora_scale = cache_dir, torch.device(device), lora_scale
        self.pipe: Any = None
        self.wav2vec = None
        self.extractor = None
        self.context_cache: "OrderedDict[str, Any]" = OrderedDict()
        self.load_seconds = 0.0

    # ------------------------------------------------------------------------------------------------ loading
    def _cache_path(self) -> Path:
        tag = f"{Path(self.dit_file).stem}+{Path(self.infinitetalk_file).parent.name}-{Path(self.infinitetalk_file).stem}"
        if self.lora_file:
            tag += f"+{Path(self.lora_file).stem}@{self.lora_scale:g}"
        import hashlib
        return Path(self.cache_dir) / f"infinitetalk-{hashlib.sha1(tag.encode()).hexdigest()[:12]}-fp8.safetensors"

    def _merged_state(self, report: Callable[[str, float], None]) -> dict[str, torch.Tensor]:
        from safetensors.torch import load_file, save_file
        cached = self._cache_path()
        if cached.is_file():
            report("reading the cached fp8 weights", 0.15)
            return load_file(str(cached))
        report("reading the Wan 2.1 I2V 14B weights", 0.1)
        state = load_file(self.dit_file)
        state = {k.removeprefix("model.diffusion_model."): v for k, v in state.items()}
        report("reading the InfiniteTalk audio weights", 0.2)
        audio = load_file(self.infinitetalk_file)
        for key, value in audio.items():
            state[key.removeprefix("model.diffusion_model.")] = value
        if self.lora_file:
            report("merging the lightx2v speed LoRA", 0.25)
            lora = load_file(self.lora_file)
            n = merge_lora(state, lora, self.lora_scale)
            if n == 0:
                raise RuntimeError("the speed LoRA matched no weights")
        report("casting to fp8 and caching", 0.3)
        out: dict[str, torch.Tensor] = {}
        for key, value in state.items():
            if key.startswith("blocks.") and key.endswith(".weight") and value.ndim == 2:
                out[key] = value.to(torch.float16).to(FP8) if value.dtype != FP8 else value
            else:  # everything outside the block Linears is fp16 (fp8 storage of the repackaged file included)
                out[key] = value.to(torch.float16) if value.is_floating_point() else value
        Path(self.cache_dir).mkdir(parents=True, exist_ok=True)
        tmp = cached.with_suffix(".tmp")
        save_file(out, str(tmp))
        os.replace(tmp, cached)
        return out

    def load(self, report: Callable[[str, float], None] = lambda s, p: None) -> None:
        started = time.monotonic()
        if self.src_dir not in sys.path:
            sys.path.insert(0, self.src_dir)
        os.environ.setdefault("USE_SAGEATTN", "0")
        stub_xfuser()
        shim_diffusers()
        report("importing InfiniteTalk", 0.02)
        import wan  # noqa: F401
        from wan.configs import WAN_CONFIGS
        from wan.modules.clip import CLIPModel
        from wan.modules.multitalk_model import WanModel
        from wan.modules.t5 import T5EncoderModel
        from wan.modules.vae import WanVAE
        from wan.multitalk import InfiniteTalkPipeline
        import wan.multitalk as wm
        patch_attention()
        patch_gc()
        import json
        from accelerate import init_empty_weights

        cfg = WAN_CONFIGS["infinitetalk-14B"]
        cfg.param_dtype = torch.float16
        cfg.t5_dtype = torch.float32
        state = self._merged_state(report)
        report("building the 14B model", 0.4)
        with init_empty_weights():
            config = json.load(open(os.path.join(self.wan_dir, "config.json")))
            model = WanModel(weight_init=False, **config)
        # fp8 Linear weights of the blocks; everything else fp16 (norms compute in fp32 inside).
        fp8_linears(model, torch.device("meta"))
        missing, unexpected = model.load_state_dict(state, strict=False, assign=True)
        bad_missing = [k for k in missing if not k.endswith("freqs")]
        if bad_missing:
            raise RuntimeError(f"weights missing from the checkpoint: {bad_missing[:5]} (+{len(bad_missing) - 5 if len(bad_missing) > 5 else 0})")
        del state
        gc.collect()
        for name, buf in list(model.named_buffers()):
            if buf.device.type == "meta":
                raise RuntimeError(f"buffer {name} was not loaded")
        model.eval().requires_grad_(False)
        if hasattr(model, "init_freqs"):
            model.init_freqs()
        report("moving the model to the GPU", 0.55)
        model.to(self.device)
        for module in model.modules():  # parameters left in fp32 (norm weights, embeddings): fp16 like the pipeline
            for pname, param in list(module.named_parameters(recurse=False)):
                if param.dtype == torch.float32:
                    param.data = param.data.to(torch.float16)
        torch.cuda.empty_cache()

        pipe = InfiniteTalkPipeline.__new__(InfiniteTalkPipeline)
        pipe.device = self.device
        pipe.config = cfg
        pipe.rank = 0
        pipe.use_usp = False
        pipe.t5_cpu = False  # see CachedT5: it still runs on the CPU
        pipe.num_train_timesteps = cfg.num_train_timesteps
        pipe.param_dtype = torch.float16
        report("loading T5 (umt5-xxl) on the CPU", 0.65)
        pipe.text_encoder = self._t5(cfg, T5EncoderModel)
        pipe.vae_stride = cfg.vae_stride
        pipe.patch_size = cfg.patch_size
        report("loading the VAE and CLIP", 0.8)
        pipe.vae = WanVAE(vae_pth=os.path.join(self.wan_dir, cfg.vae_checkpoint), device=self.device)
        pipe.clip = CLIPModel(dtype=cfg.clip_dtype, device=self.device, checkpoint_path=os.path.join(self.wan_dir, cfg.clip_checkpoint),
                              tokenizer_path=os.path.join(self.wan_dir, cfg.clip_tokenizer))
        pipe.model = model
        pipe.sp_size = 1
        pipe.sample_neg_prompt = cfg.sample_neg_prompt
        pipe.num_timesteps = 1000
        pipe.use_timestep_transform = True
        pipe.cpu_offload = False
        pipe.model_names = ["model"]
        pipe.vram_management = False
        self.pipe = pipe
        self._wm = wm
        report("loading wav2vec2", 0.9)
        from transformers import Wav2Vec2FeatureExtractor
        from src.audio_analysis.wav2vec2 import Wav2Vec2Model
        self.wav2vec = Wav2Vec2Model.from_pretrained(self.wav2vec_dir, local_files_only=True).to("cpu")
        self.wav2vec.feature_extractor._freeze_parameters()
        self.extractor = Wav2Vec2FeatureExtractor.from_pretrained(self.wav2vec_dir, local_files_only=True)
        self._patch_text_cache()
        self.load_seconds = time.monotonic() - started
        report("ready", 1.0)

    def _t5(self, cfg, T5EncoderModel):
        """wan's T5EncoderModel without its 5.7 B-parameter random initialisation (minutes on a CPU): empty weights,
        then the checkpoint memory-mapped and assigned in fp32."""
        from wan.modules.t5 import T5Encoder
        from wan.modules.tokenizers import HuggingfaceTokenizer
        enc = T5EncoderModel.__new__(T5EncoderModel)
        enc.text_len, enc.dtype, enc.device = cfg.text_len, torch.float32, torch.device("cpu")
        enc.checkpoint_path = os.path.join(self.wan_dir, cfg.t5_checkpoint)
        enc.tokenizer_path = os.path.join(self.wan_dir, cfg.t5_tokenizer)
        with torch.device("meta"):  # umt5-xxl, as wan.modules.t5.umt5_xxl(encoder_only=True) builds it
            model = T5Encoder(vocab=256384, dim=4096, dim_attn=4096, dim_ffn=10240, num_heads=64, num_layers=24,
                              num_buckets=32, shared_pos=False, dropout=0.1)
        state = torch.load(enc.checkpoint_path, map_location="cpu", mmap=True, weights_only=True)
        model.load_state_dict({k: v.float() for k, v in state.items()}, assign=True)
        enc.model = model.eval().requires_grad_(False)
        enc.tokenizer = HuggingfaceTokenizer(name=enc.tokenizer_path, seq_len=cfg.text_len, clean="whitespace")
        return enc

    def _patch_text_cache(self) -> None:
        """T5 on the CPU takes seconds per prompt: keep the last 16 encodings."""
        if not isinstance(self.pipe.text_encoder, CachedT5):
            self.pipe.text_encoder = CachedT5(self.pipe.text_encoder, self.context_cache)

    def unload(self) -> None:
        self.pipe = None
        self.wav2vec = None
        self.context_cache.clear()
        gc.collect()
        torch.cuda.empty_cache()

    # ------------------------------------------------------------------------------------------------ running
    def audio_embedding(self, speech, sr: int = 16000):
        """wav2vec2 hidden states, one per video frame at 25 fps ([frames, layers, 768])."""
        import numpy as np
        from einops import rearrange
        seconds = len(speech) / sr
        frames = seconds * 25
        values = np.squeeze(self.extractor(speech, sampling_rate=sr).input_values)
        values = torch.from_numpy(values).float().unsqueeze(0)
        with torch.no_grad():
            out = self.wav2vec(values, seq_len=int(frames), output_hidden_states=True)
        emb = torch.stack(out.hidden_states[1:], dim=1).squeeze(0)
        return rearrange(emb, "b s d -> s b d").cpu().detach()

    def generate(self, cond_path: str, speech, prompt: str, work_dir: str, *, size: str = "infinitetalk-480",
                 steps: int = 4, text_guide: float = 1.0, audio_guide: float = 2.0, shift: float = 2.0, seed: int = 42,
                 motion_frames: int = 9, color_correction: float = 1.0, negative: str = "",
                 progress: Callable[[float, str], None] | None = None, cancelled: Callable[[], bool] | None = None):
        """Video frames ([C, T, H, W] in -1..1, 25 fps) for `speech` (16 kHz float32 mono), from a picture or a clip.

        A clip is video-to-video: each window starts from the matching frame of the clip, so its body language
        carries through. The result is exactly as long as the speech.
        """
        import numpy as np
        import soundfile as sf
        from types import SimpleNamespace
        pipe = self.pipe
        if pipe is None:
            raise RuntimeError("the talking-video model is not loaded")
        frames_needed = int(math.ceil(len(speech) / 16000 * 25))
        # The pipeline needs more audio than one 81-frame window: pad short speech with silence, trim afterwards.
        min_samples = int((81 + 8) / 25 * 16000)
        padded = speech if len(speech) >= min_samples else np.concatenate([speech, np.zeros(min_samples - len(speech), dtype=speech.dtype)])
        emb = self.audio_embedding(padded)
        Path(work_dir).mkdir(parents=True, exist_ok=True)
        emb_path = os.path.join(work_dir, "audio_emb.pt")
        torch.save(emb, emb_path)
        sf.write(os.path.join(work_dir, "audio.wav"), padded, 16000)
        total = max(frames_needed, 81)
        windows = 1 if total <= 81 else 1 + math.ceil((total - 81) / (81 - motion_frames))
        # With text guidance off the pipeline makes two calls per step: with the audio, then without it (audio
        # guidance). With audio_guide 1 the second changes nothing (noise = drop + 1 * (cond - drop)): it is skipped
        # and the first call's answer reused, half the work.
        skip_drop = math.isclose(text_guide, 1.0) and audio_guide <= 1.0
        calls_per_step = (1 if skip_drop else 2) if math.isclose(text_guide, 1.0) else 3
        budget = windows * steps * calls_per_step
        done = {"n": 0}
        model = pipe.model
        inner = model.forward

        last = {"out": None, "n": 0}

        def counted(*args, **kwargs):
            if cancelled and cancelled():
                raise InterruptedError("cancelled")
            last["n"] += 1
            if skip_drop and last["n"] % 2 == 0 and last["out"] is not None:
                return last["out"]
            out = inner(*args, **kwargs)
            last["out"] = out
            done["n"] += 1
            if progress:
                window = min(windows, 1 + (done["n"] - 1) // (steps * calls_per_step))
                progress(min(0.99, done["n"] / budget), f"window {window} of {windows}")
            return out
        model.forward = counted
        extra = SimpleNamespace(use_teacache=False, teacache_thresh=0.2, size=size, use_apg=False, apg_momentum=-0.75,
                                apg_norm_threshold=55)
        try:
            with torch.no_grad():
                video = pipe.generate_infinitetalk(
                    {"prompt": prompt, "cond_video": cond_path, "cond_audio": {"person1": emb_path}},
                    size_buckget=size, motion_frame=motion_frames, frame_num=81, shift=shift, sampling_steps=steps,
                    text_guide_scale=text_guide, audio_guide_scale=audio_guide, n_prompt=negative, seed=seed,
                    offload_model=False, max_frames_num=total, progress=False, color_correction_strength=color_correction,
                    extra_args=extra)
        finally:
            model.forward = inner
        return video[:, :frames_needed]
