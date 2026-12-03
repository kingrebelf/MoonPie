# Worker `cutout`: background removal (BiRefNet)

Removes the background of an image with BiRefNet (`ZhengPeng7/BiRefNet`, MIT): the result is an RGBA PNG at the input
size whose alpha channel is the predicted foreground mask.

## Ported from

| Here | Legacy source |
|---|---|
| `load` | `ai3d/cutout/cutout_api.py` `load` (:34-37): `AutoModelForImageSegmentation.from_pretrained("ZhengPeng7/BiRefNet", trust_remote_code=True).eval().to("cuda:0").half()` |
| `park` / `load` after park | `/internal/offload` (:50-60), `/internal/place` (:63-73) |
| `run` | `cutout_local` (:76-85), `/cutout` (:88-94) |
| `manifest.json` | `studio/services/gpu_pool.py`, `~/.config/systemd/user/ai3d-cutout.service` |

Dropped: the GPU queue client and the forwarding to pool clones (the Moon-Pie scheduler does that), `/internal/*`.

## Start

```
MOONPIE_WORKER_TOKEN=... CUDA_VISIBLE_DEVICES=<gpu> $MOONPIE_RUNTIME/envs/trellis2/bin/python \
    workers/cutout/worker.py --port <port> [--load]
```

Env: `HF_HOME`, `HF_HUB_OFFLINE=1` (manifest), `CUTOUT_MODEL` (default `ZhengPeng7/BiRefNet`), `CUTOUT_MODEL_REVISION`
(a 40-hex commit; needed with another `CUTOUT_MODEL`). The model code runs with `trust_remote_code`, so the worker
loads only a pinned commit: for the default model the `revision` of its `downloads` entry in `manifest.json`.
No load options.
`/health.details`: `model`, `license`, `dtype` ("fp16"), `input_size` (1024), `parked`.

## Op `cutout`

Spec: `{"image": <blob reference>}`: base64 text, a `data:` URL, `{"base64": ...}` or `{"path": ...}`. The legacy
route took `{"image_base64": "<raw base64>"}` only; the blob reference is a superset.

Processing, unchanged:

1. decode with Pillow, `convert("RGB")` (an existing alpha channel is discarded);
2. `Resize((1024, 1024))` -> `ToTensor` -> `Normalize([0.485, 0.456, 0.406], [0.229, 0.224, 0.225])` -> fp16 on `cuda:0`;
3. `mask = model(x)[-1].sigmoid()` (last output), as float on the CPU;
4. mask -> PIL image, resized to the input size with `LANCZOS`, `putalpha`;
5. saved as PNG.

One inference at a time (the legacy lock), under `torch.inference_mode()`.

Output: `image.png` (kind `image`, with `width` / `height` in the file entry), RGBA, same size as the input.
Metadata: `width`, `height`, `has_alpha` (true), `model`, `peak_vram_mb`.

Stage: `removing background` (0.1), progress 0.8 after the inference. (The legacy call was synchronous and had no
stages.)

Limits: none of its own, as in the legacy service. Its only caller, the image service, capped uploads at 16 MiB; the
worker's request body limit (256 MiB) and Pillow's decompression-bomb guard still apply. The parent should keep the
image service's limit.

Errors: `image could not be decoded` (`invalid_spec`, 422; legacy: a 503 `Background worker unavailable: ...`),
`Background model is still loading` (`failed`, 503; normally the request is refused earlier with `409 not_loaded`),
CUDA out of memory -> `out_of_memory`.

Cancellation: checked once, after decoding and before the inference. The inference is a single forward pass and is not
interruptible; worst case delay is one call.

Duration: the legacy service logged no timings. For reference, the legacy caller waited at most 180 s and switching a
GPU back to FLUX + cutout took 4-10 s in `state/gpu-switches.jsonl` (both models together, from the page cache).

## Park / unload

`park`: `model.to("cpu")` + `empty_cache()` (legacy offload). `/load` after a park: `model.to("cuda:0").half()`
(legacy place). `unload` drops the model; `exit` ends the process.

## What changed and why

- Input is a blob reference and the result is a file in the job's output dir instead of an HTTP body.
- Undecodable input is reported as `invalid_spec` instead of a generic 503.
- Nothing else: same model, dtype, pre- and post-processing.

## Environment notes

- `$MOONPIE_RUNTIME/envs/trellis2`: micromamba env shared with the TRELLIS.2 worker (Python 3.10.22, torch
  2.6.0+cu124, torchvision 0.21.0+cu124, transformers 4.57.6). `environment.yml` is the read-only micromamba export.
- BiRefNet is loaded with `trust_remote_code=True`: `birefnet.py` and `BiRefNet_config.py` from the model repo are
  executed (cached at revision `e2bf8e4460fc8fa32bba5ea4d94b3233d367b0e4`). They import timm, kornia and einops.
- Weights: HF cache `models--ZhengPeng7--BiRefNet` (444 MB).
- VRAM: legacy pool `NEEDS["cutout"]` = 2000 MiB; the live process holds 1266 MiB idle on GPU 2. Home GPU 2, shared
  with the image worker (the legacy pool offloaded and placed FLUX and cutout together).

## Tests run without a GPU

`--self-check` (ok); over HTTP on port 9442 without `--load`: `409 not_loaded` for a valid job, 422 for a missing or
empty `image`, unknown field, unknown op, 401 without the token.

## Op `video_prep` (recast, docs/RECAST.md)

For a folder of video frames (`frames_dir`, files `<index:05d>.png`, `start`, `count`), per frame:

- `pose/<index:05d>.png`: the pose picture. YOLOX-L finds the people, the largest of the first frame is followed
  (`person: "all"` draws everyone), DWPose-L (384x288) gives 133 whole-body points, and they are drawn the OpenPose
  way on black: coloured limbs, hand bones (`hands`), the 68 face points (`face`). `pose.py` holds the arithmetic
  (the reference DWPose code's) and is tested without the models.
- `mask/<index:05d>.png`: BiRefNet's foreground, limited to the padded box of the person followed (white = person).
- `face/<index:05d>.png` with `face_crops`: the person's face, 512x512 (for Wan Animate).

Also `prep.json` (per frame: people found, the box, points found) and `preview.jpg` (four pose pictures). Metadata:
`frames_with_person`, `pose_dir`, `mask_dir`, `face_dir`, `pose_device`, `pose_model`, `peak_vram_mb`.

The two pose models are TorchScript files in `CUTOUT_POSE_DIR` (default `$MOONPIE_RUNTIME/models/dwpose`; see the
manifest's `downloads`), loaded by the first `video_prep` job on BiRefNet's GPU. If the traced graphs refuse the GPU
the worker logs it and runs them on the CPU (`CUTOUT_POSE_DEVICE=cpu` forces that; about 1.5 s per frame).
`CUTOUT_MASK_BATCH` (default 1) is the number of frames per BiRefNet pass. `vram_mb` is 3000 since this op exists.

Tests: `CUDA_VISIBLE_DEVICES= $MOONPIE_RUNTIME/envs/trellis2/bin/python -m pytest workers/cutout/tests` (needs numpy
and cv2; pytest is not in that env: add `workers/.venv`'s site-packages to `sys.path`).
