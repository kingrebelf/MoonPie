# image worker on stable-diffusion.cpp (Tesla M10)

A drop-in replacement for `workers/image` (FLUX.2 Klein on diffusers/torch) for cards where that stack cannot run, such
as the Tesla M10 (Maxwell sm_50, 8 GB). The manifest `id` is still `image`, and the ops, `job_schema`, output files and
result/event shapes match `workers/image`, so the Studio, `/v1/images`, covers and thumbnails work unchanged.
To use it, point the `image` model at this manifest in config:

```json
"pool": { "models": { "image": {
  "enabled": true,
  "manifest": "image-sdcpp/manifest.json",
  "home": [0], "eligible": [0],
  "spawn": { "cmd": "/data/moonpie-data/runtime/envs/sdcpp-adapter/bin/python", "env": {} }
} } }
```

(`spawn.cmd` is needed only when an old `spawn.cmd` would otherwise win; without it the pool uses the manifest's
`python_env`, `${MOONPIE_RUNTIME}/envs/sdcpp-adapter`.)

## How it works

- `/load` starts `sd-server` (stable-diffusion.cpp `682da3a`, `SDCPP_SERVER_BIN`) as a child process on this worker's GPU.
  The child inherits `CUDA_VISIBLE_DEVICES`, gets `CUDA_DEVICE_ORDER=PCI_BUS_ID`, does not get the worker token,
  and listens on a random loopback port. Because sd-server reads weights on its first request, `/load` runs a 1-step
  warm-up and only then reports `loaded` (about 9 s with warm page cache).
- There are two engines. Each is one sd-server started with `--offload-to-cpu`, so between jobs its weights sit in host RAM
  and an idle engine holds only about 0.6 GB of VRAM. Offloading costs no speed on this card: weights move to the GPU in under 1 s.

| engine | model | steps | started |
|---|---|---|---|
| `fast` | SDXL-Turbo q8_0 GGUF + taesdxl decoder, euler_a, cfg 1 | 1..4 (spec steps clamped) | at `/load` |
| `quality` | FLUX.3 klein 4B UD-Q4_K_XL + Qwen3-VL-4B Q4_K_M text encoder + taef2 decoder, euler, cfg 1 | 1..12 | on the first job that needs it (about 1 s), or at `/load` with options `{"quality": true}` / `SDCPP_PRELOAD_QUALITY=1` |

- **Engine choice.** `spec.model` is `auto` by default, and the server never sends that field. With `auto`, the quality
  engine runs when `steps > 4` or when `reference_images` are given; otherwise the fast engine runs. So the Studio
  default (4 steps) is fast. Raising steps above 4, a "high" cover (6 steps) or any edit goes to FLUX klein.
  `model: "fast" | "quality"` forces an engine.
- **Jobs.** Each image is one call to sd-server's native async API (`POST /sdcpp/v1/img_gen`, then polling
  `/sdcpp/v1/jobs/{id}`). `capacity` is 1, and one lock serialises both engines, so they never compute at the same time.
- **Events.** The worker sends stage `generating` (0.05) and then `progress` `0.1 + 0.85*step/steps` with `step`/`steps`
  for each sampling step. If it has to start the quality engine first, a `starting quality engine` stage comes before that.
  The job ends with stage `complete`.
- **Cancel.** `/cancel` is passed on to `/sdcpp/v1/jobs/{id}/cancel`. sd-server stops at the next sampling step, so it
  takes up to about 2.5 s on the fast engine and about 10 to 20 s on the quality engine. A cancel test returned `cancelled` 3 s after the request.
- **`batch_seeds`.** These are accepted and run one after another in the same job, writing `batch/<n>/image.png` as the FLUX worker does.
  The manifest does not declare `batch`, so the server does not group variations. Each variation is its own job.
- **CPU ops.** `convert`, `derive` and `thumb` are the FLUX worker's own code. This worker subclasses
  `workers/image/worker.py`'s `ImageWorker`, so keep that file in the checkout. They need only Pillow.
- **Watchdog.** If the fast sd-server dies, the worker exits with code 1 and the pool restarts it. If the quality engine
  dies, the job fails with a retryable error and the engine is restarted on the next quality job.
- **`/unload` and shutdown.** Both stop each sd-server (SIGTERM, then SIGKILL after 10 s). This worker never creates a
  CUDA context, so the GPU is at 0 MiB afterwards (tested). The children are in the worker's process group, so a
  group kill by the pool also ends them. `park` is not supported, and is not needed because idle engines are offloaded already.

## Sizes

The width/height rules are the same as the original: 256..1536, multiples of 16, default 1024. What is practical on an M10 is smaller.
Each request is **rendered** with an area of at most `max_side²`, keeping the aspect ratio. The render size is
rounded to 64 px for SDXL or 16 px for klein, with a minimum of 256. The result is then **resized with LANCZOS to exactly the requested
width x height**, so callers always get the size they asked for. `metadata.render_width/render_height/resized`
say what happened.

| engine | cap (env) | 1024x1024 request | measured |
|---|---|---|---|
| fast | 768 (`SDCPP_FAST_MAX_SIDE`) | rendered 768x768, upscaled | 26 s total for one job (768 render ~25 s; 512 ~11 s) |
| quality, text-to-image | 768 (`SDCPP_QUALITY_MAX_SIDE`) | rendered 768x768, upscaled | 768 / 8 steps ~195 s; 512 / 8 steps ~92 s |
| quality, edit | 512 (`SDCPP_EDIT_MAX_SIDE`) | rendered 512x512, upscaled | 512 / 4 steps + one reference ~94 s |

SDXL-Turbo was trained at 512 px. When it renders natively at 1024 it duplicates subjects (it drew a two-headed fox in
testing), so do not raise its cap above about 768. Reference images are shrunk to at most 768 px
(`SDCPP_REFERENCE_MAX_SIDE`) before they are sent. A 1536 request is rendered at the cap and upscaled 2x, which gives
soft results; that is the price of running on this card.

## Metadata

The fields are the FLUX worker's: `model`, `prompt`, `width`, `height` (the delivered size), `seed`, `steps` (as used after
clamping), `guidance_scale` (1.0), `kind` (`edit` with references), `references`, `peak_allocated_gib`,
`elapsed_seconds` and `image_pixels`. This worker adds `engine`, `render_width`, `render_height`, `resized` and
`vram_used_mb`. The VRAM figures are the engine process's peak as sampled by nvidia-smi during the job, so
`peak_allocated_gib` is that value / 1024, not a torch allocator figure. `/health.details.vram` reports the
engines' VRAM and the whole GPU's VRAM from nvidia-smi, refreshed every 5 s. The protocol's own `gpu`/`vram` fields
in `/health` stay `null`, because this process has no torch.

## Differences from workers/image

- The models differ (SDXL-Turbo or FLUX.3 klein GGUF instead of FLUX.2 Klein 4B fp16), so the same seed gives a different picture.
- Sizes are capped and upscaled (see above). In the original, `steps` above 4 meant more FLUX steps. Here it also switches to the slower quality engine.
- Edits (`reference_images`, up to 4) **are supported**, on the quality engine only. `model: "fast"` with references
  is refused with 422 `invalid_spec`, `field: "model"`. If the quality model files are missing, a quality or edit job is refused with
  `invalid_spec`, `http_status` 409, and a message naming the missing files.
- There is no `park` (`supports_park: false`). Idle VRAM is about 0.6 GB per running engine anyway.
- There is no V100 check and no `--allow-any-gpu` flag.

## Environment

- Python env: `${MOONPIE_RUNTIME}/envs/sdcpp-adapter` (`/data/moonpie-data/runtime/envs/sdcpp-adapter`), made with
  `uv venv --python /usr/bin/python3.13` and `uv pip install starlette uvicorn pillow`. It has no torch.
- `spawn.env`: `CUDA_DEVICE_ORDER=PCI_BUS_ID`, `SDCPP_SERVER_BIN`, `SDCPP_MODEL_DIR` (`/data/bench-m10/models/image`)
  and `SDCPP_THREADS` (16). Optional settings: `SDCPP_FAST_MODEL`, `SDCPP_FAST_TAESD`, `SDCPP_QUALITY_MODEL`,
  `SDCPP_QUALITY_LLM`, `SDCPP_QUALITY_TAESD` (file names in the model dir, or absolute paths),
  `SDCPP_FAST_EXTRA_ARGS` / `SDCPP_QUALITY_EXTRA_ARGS` (extra sd-server flags), the size caps above, and `SDCPP_PRELOAD_QUALITY`.
- Host RAM: about 4 GB (SDXL-Turbo) plus about 7 GB (klein + Qwen3-VL) of offloaded weights per running engine.

## Test (GPU 0, 2026-12-08)

```
python3 workers/dev/run_job.py --worker workers/image-sdcpp --gpu 0 --port 19471 \
  --job '{"prompt": "a cozy wooden cabin by a mountain lake at sunrise, mist over the water, photorealistic", "width": 1024, "height": 1024, "seed": 42, "steps": 4, "reference_images": []}'
```

| Step | Result |
|---|---|
| load | 9.7 s, 572 MiB on the GPU |
| job | 26.2 s, rendered 768 and upscaled to 1024, engine peak 3766 MiB |
| exit | exit code 0, GPU at 0 MiB |

The quality path (512, 8 steps) took 92.7 s, including starting the engine, with a 3.9 GB peak. An edit with one reference
took 93.8 s, with the GPU peaking at 5276 MiB while both engines ran. `thumb`, `batch_seeds`, `/cancel` and `/unload` (no
sd-server left, 0 MiB) were also tested.
