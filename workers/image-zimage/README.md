# image-zimage worker: Z-Image-Turbo (optional second picture model)

Text-to-image with [Z-Image-Turbo](https://huggingface.co/Tongyi-MAI/Z-Image-Turbo) (Tongyi-MAI, 6B, Apache-2.0).
FLUX.2 Klein (`workers/image`) stays the default picture model. This one is chosen per request:
`POST /v1/images/generations` with `"engine": "zimage"`, or the **Model** picker in Image Studio, which only
appears when this worker is installed.

- **Strengths:** clearer, correctly spelled text in pictures (posters, signs, menus).
- **Costs:** slower than Klein (about 1.1 s per step at 1024x1024 on a V100S, default 8 steps; 4 steps look nearly
  as good). About 21-23 GB of VRAM at 1024x1024 (Klein: ~18.6 GB). No reference pictures and no editing: the
  server refuses them for this engine with 422, before any job is made.
- **Environment:** shares the image worker's (`envs/flux2-api`, torch + diffusers with `ZImagePipeline`).
- **Weights:** a diffusers folder, `MOONPIE_ZIMAGE_MODEL` (default: the Hugging Face cache snapshot of revision
  `f332072a`). Set it in `workers/paths.local.json` to keep the 33 GB elsewhere.

## fp16 on V100

The V100 has no native bf16: in bf16 a picture takes 2 minutes. Plain fp16 overflows (every picture is black),
in two places:

1. the attention output projection of every block (`attention.to_out[0]`),
2. the SwiGLU product inside every feed-forward (`w2(silu(w1 x) * w3 x)`).

Each of those outputs goes straight into an RMSNorm (`attention_norm2`, `ffn_norm2`), which ignores the scale of
its input. So the worker divides `to_out[0]` by 16 and `w3` by 64 at load (`fp16_safe` in `worker.py`): the result
is mathematically the same, and the largest activation drops to ~1.7e4 (fp16 tops out at 6.55e4). On Ampere and
newer cards it loads in bf16 instead (the model's own precision) and the fix is not applied; `ZIMAGE_FORCE_FP16=1`
forces fp16 there.

## Ops

`generate` only. Spec: `prompt`, `width`/`height` (256..1536, multiple of 16, default 1024), `seed` (default 42,
`null` random), `steps` (1..12, default 8), `batch_seeds` (variations in one pass). Guidance is fixed at 0 (the
model is distilled without classifier-free guidance). Output `image.png`; metadata like the image worker's plus
`dtype`.

Tests: `workers/.venv/bin/python -m pytest workers/image-zimage/tests` (needs torch; CPU only).
