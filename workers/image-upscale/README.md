# image-upscale worker: Real-ESRGAN, 2x to 8x

Enlarges a finished picture (`POST /v1/images/upscale`, the Upscale button in Image Studio). User guide:
[docs/UPSCALE.md](../../docs/UPSCALE.md).

- **Networks:** Real-ESRGAN x4plus and x2plus (BSD-3-Clause, Xintao Wang et al.), written out in `rrdbnet.py` in
  plain PyTorch with the released layer names, so `basicsr` / `realesrgan` (which pin an old torchvision) are not
  needed. Checkpoints: `MOONPIE_UPSCALE_MODELS` (default `${MOONPIE_RUNTIME}/models/upscale`).
- **Environment:** the image worker's (`envs/flux2-api`): torch, numpy, Pillow.
- **Passes:** the 4x network while at least 2.5x is still needed, else the 2x one; a Lanczos resize lands on the exact
  size. 8x = 4x then 2x. Without the 2x checkpoint, Lanczos does the last step.
- **Tiles:** 512 source pixels (`UPSCALE_TILE`) with 16 px of real context on each side, cut off after the pass, so
  there are no seams; VRAM stays near 2 GB. fp16 on CUDA (Real-ESRGAN's own default; fine on V100).
- **Limits:** result long side 8192 px (`UPSCALE_MAX_SIDE`; a bigger ask is shrunk to fit), source up to 4096 px.
  A result over 16 megapixels is saved at PNG compression level 1 (~6 s instead of ~40 s for 8K).
- **Transparency:** the alpha channel is enlarged with Lanczos and put back.

## Op

`upscale` (needs the model). Spec: `source` `{path}` (a job output), `scale` (more than 1, at most 8, default 4).
Output `image.png`. Metadata: `model`, `kind` (`upscale`), `width`, `height`, `source_width`, `source_height`, `scale`
(the one used, after the cap), `passes` (`["4x", "2x"]`), `has_alpha`, `peak_allocated_gib`, `elapsed_seconds`,
`image_pixels`. Events: stage per pass, progress per tile (weighted by output pixels), stage `saving`, `complete`.
Cancellation: between tiles.

Tests: `workers/.venv/bin/python -m pytest workers/image-upscale/tests` (CPU; a tiny random network stands in). With
`UPSCALE_TEST_CHECKPOINTS=<folder>` the released checkpoints are loaded too (strict layer names).
