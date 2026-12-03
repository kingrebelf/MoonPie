# image worker: FLUX.2 Klein 4B

Text-to-image and reference editing (up to four reference pictures). Env: `$MOONPIE_RUNTIME/envs/flux2-api`
(Python 3.14) **plus** torch/diffusers from `<another user's venv>` on `PYTHONPATH` (see
"Environment" below: the installer must replace this).

Ported from `$MOONPIE_RUNTIME/services/flux_api.py`:

| Here | Legacy |
|---|---|
| `load()` | `lifespan` `:338-360` (CUDA check, V100 / capability (7,0) check, `Flux2KleinPipeline.from_pretrained(MODEL_ID, dtype=float16)`, `.to(cuda)`) |
| `park()` / `load()` after park | `/internal/offload` and `/internal/place` (`move_pipeline` `:78-92`) |
| op `generate` | `GenerateRequest` `:95-107`, `create_generation` checks `:441-447`, `run_job_local` `:187-233`, `decode_b64_image`/`flatten` `:134-158` |
| op `convert` | `GET /v1/images/{id}/file` (`get_file`) |
| op `derive` | `POST /v1/images/{id}/derive` (`derive_image`) |
| op `thumb` | `GET /v1/images/{id}/thumb` (`get_thumb`) |

## Ops

`generate` (needs the model). Spec: `prompt` 1..8000 and not blank; `width`, `height` 256..1536, multiple of 16,
default 1024; `seed` default **42** (0..2^63-1; `null` draws `randrange(2**31)`); `steps` 1..12, default 4;
`reference_images` up to 4 blob references (each 1 byte..16 MiB, alpha flattened onto white). Fixed:
`guidance_scale=1.0`, generator seeded on the CUDA device, fp16.
Output `image.png`. Metadata: `model`, `prompt`, `width`, `height`, `seed` (the one used), `steps`, `guidance_scale`,
`kind` (`edit` when references were given, else `generate`), `references`, `peak_allocated_gib`, `elapsed_seconds`,
`image_pixels`. Events: stage `generating` (0.05), `progress` `0.1 + 0.85*(step+1)/steps` per step, stage `complete`.
Error texts are the legacy ones (`width and height must be multiples of 16`, `prompt cannot be blank`,
`At most four reference images are supported`, `A reference image is not valid base64`,
`Each reference image must be between 1 byte and 16 MiB`, `A reference image could not be decoded`).

`convert`, `derive`, `thumb` need no model (`requires_model: false`); they take `source` (blob reference) and repeat
the legacy semantics exactly; see `manifest.json` for the fields.

Cancellation: checked at every denoising step (the remaining steps are skipped through diffusers' `_interrupt`), so
within about one step (~0.1-3 s on a V100).

## What the parent does (was in `flux_api.py`, is not in the worker)

- `variations` 1..4: one job per variation with `seed + n`; the 429 "Generation queue is full" rule (12 active).
- `reference_image_ids`: resolve library ids to `{"path": ...}` references (404 `Unknown reference image <id>`); ids
  and inline images together at most 4. `kind` override and `parent_id`, names, favourites, the library, usage rows.
- `POST /v1/images/{id}/cutout`: flatten to RGB PNG, run the `cutout` worker, store as `kind: "cutout"`.
- `POST /v1/images/{id}/to-3d`: optional cutout, then a `3d` job.
- `.cache` metadata/thumbnail files; the legacy `thumb?size=` parameter was ignored (always 512).

## Changed against the original

- One process role instead of "home service" / "pool worker"; no key check, queue client, job table or UI.
- `reference_images_base64` + `reference_image_ids` became one `reference_images` list of blob references.
- The V100-only check is kept but can be switched off (`--allow-any-gpu`); its error no longer says "physical GPU 2".
- The PNG is written to a temp name and renamed, so a half-written file is never visible.
- A cancelled job stops between steps; the legacy service had no cancel.

## Environment

The live service imports torch 2.13.0+cu126, diffusers (git 3a2f35d), transformers 5.15 and Pillow from **another
user's venv** (`<another user's venv>`), added through `PYTHONPATH` (`manifest.spawn.env`).
`requirements.txt` is the merged `pip freeze` of both site-packages. A fresh install must build one venv from it.

## Measured on this server (GPU 1, V100 32 GB, 2026-11-23)

Load 87.6 s (page cache partly cold), 15.3 GB allocated after load, 512x512 / 4 steps in 16.4 s for the first job
(13 s of it one-time warm-up before step 1), peak 15.54 GiB. The legacy gate of 22500 MiB is kept as `vram_mb`
(1536x1536 edits with four references need the headroom).
