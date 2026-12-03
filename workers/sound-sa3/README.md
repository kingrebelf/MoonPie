# Worker `sound-sa3`: Stable Audio 3 Small SFX

Text-to-sound-effect with Stable Audio 3 Small SFX (`stabilityai/stable-audio-3-small-sfx`, fp16, stereo, 44.1 kHz).

Licence: **Stability AI Community License**, plus the **Gemma Terms of Use** for the bundled T5Gemma text encoder.

## Ported from

The legacy path had two processes; this worker does both halves in one:

| Here | Legacy source |
|---|---|
| `load` | `ai3d/sfx/sa3_worker.py` `load` (:27-36): `StableAudioModel.from_pretrained("small-sfx", device="cuda", model_half=True)` |
| `park` / `load` after park | `sa3_worker.py` `/internal/offload` (:47-55), `/internal/place` (:58-65): `model.model.to("cpu"|"cuda")`, `model.device = ...` |
| `run`, first half | `sa3_worker.py` `/generate` (:77-95): `model.generate(...)` under `torch.inference_mode()`, `cuda.synchronize()`, channel layout fix, NaN check |
| `run`, second half | `ai3d/sfx/sfx_api.py` `run_sa3` (:347-378): trim to `seconds`, optional normalise to -1 dBFS, 24-bit PCM WAV |
| `check` | `sfx_api.py` `SoundRequest` (:169-180), `ENGINES["sa3"]` (:64), `create_sound` (:503-505) |
| `manifest.json` | `studio/services/gpu_pool.py`, `~/.config/systemd/user/ai3d-sound-sa3.service` |

The legacy hop between the two (a float-subtype WAV over loopback HTTP, read back as float64) is lossless, so doing
it in memory gives the same samples.

## Start

```
MOONPIE_WORKER_TOKEN=... CUDA_VISIBLE_DEVICES=<gpu> $MOONPIE_RUNTIME/envs/sa3/bin/python \
    workers/sound-sa3/worker.py --port <port> [--load]
```

Env: `SA3_MODEL` (default `small-sfx`), `HF_HOME`. No load options.
`/health.details`: `engine`, `label`, `license`, `sample_rate`, `channels`, `max_seconds` (47), `engine_max_seconds`
(47), `default_steps`, `default_cfg_scale`, `model_name`, `parked`.

## Op `generate`

| Field | Default | Limits |
|---|---|---|
| `prompt` | required | 2..600 characters (stored stripped; must not be empty after stripping) |
| `seconds` | 5.0 | 0.5..47 (see "Length cap" below) |
| `seed` | null | 0..2147483647; null: random 0..2^31-1 |
| `steps` | null -> 8 | 1..150 |
| `cfg_scale` | null -> 1.0 | 1.0..12.0 |
| `negative_prompt` | "" | <= 300 characters ("" is passed to the model as `None`) |
| `normalize` | true | peak-normalise to -1 dBFS (skipped when the peak is <= 1e-6) |
| `window_seconds` | null | accepted and ignored, as in the legacy API (MOSS-only setting) |

Output: `audio.wav` (kind `audio`): 24-bit PCM WAV, stereo, 44100 Hz, trimmed to `int(seconds * rate)` frames, clipped
to +-1, written to a temp name and renamed.

Metadata: `engine` ("sa3"), `model` ("Stable Audio 3 Small SFX"), `prompt`, `seconds`, `seed` (the one used), `steps`,
`cfg_scale`, `negative_prompt`, `normalize`, `sample_rate`, `channels`, `duration` (`round(frames / rate, 2)`),
`peak_vram_mb`.

Stage: one stage, `generating`, progress 0.15 (the legacy job showed exactly that until it finished).

Errors: `The model produced invalid audio; try another seed` (`failed`); any other model exception: its text cut to 400
characters (`failed`); CUDA out of memory: `out_of_memory`.

Cancellation: checked before the model call and once after it (before the file is written). The model call itself is
not interruptible: the library exposes no per-step hook that the legacy code used. Worst case delay = one whole
generation (short at the default 8 steps; proportionally longer with more steps; the legacy code logged no timings).

Export / clip / peaks of the resulting master are CPU ops of the `sound` worker (`workers/sound`), which accept any
master WAV.

### Length cap (spec 2.7 item 3)

Stable Audio 3 makes sounds up to **47 seconds** long, its own limit. The legacy public API stopped every engine at
30 s (anything longer got a 422, although its engine table said 47 and the raw SA3 worker accepted up to 120 s); since
2026-11 the schema maximum is the engine's 47 s (`ops.generate.job_schema.properties.seconds.maximum`,
`API_MAX_SECONDS` in `worker.py`). MOSS (the `sound` worker) is still capped at 30 s, so `POST /v1/sounds` accepts up
to 47 s and answers 422 "Maximum length for MOSS-SoundEffect v2.0 is 30 seconds" for a longer MOSS request.

## Park / unload

`park`: `model.model.to("cpu")`, `model.device = "cpu"`, `empty_cache()` (legacy offload). `/load` after a park moves
it back (legacy place). `unload` drops the model; `exit` ends the process.

## What changed and why

- One process instead of two HTTP hops; same model call and same post-processing.
- `steps` 101..150 now run. Legacy: the public API accepted up to 150 but the raw worker rejected more than 100, so
  those jobs failed with a validation dump as the error text.
- A prompt that is empty after stripping is refused with 422 at submit (legacy: accepted, then the job failed in the
  SA3 worker, which required at least one character).
- `cfg_scale` minimum stays 1.0 (the raw worker took 0..15; the public API never let that through).
- No `empty_cache()` after a job, as in the legacy worker (it only emptied the cache on offload).
- `--self-check` redirects stdout to stderr while importing, because `stable_audio_3` prints
  `flash_attn not installed, ...` notices on import that would corrupt the JSON report.

## Environment notes

- `$MOONPIE_RUNTIME/envs/sa3`: uv venv, Python 3.12.15, torch 2.7.1+cu126, transformers 5.20.2, numpy 2.x,
  soundfile 0.14.0. **No Pillow, no torchvision, no pip.** Different torch build than the `sound` env, hence two
  workers.
- Code: `$MOONPIE_RUNTIME/src/stable-audio-3` (editable install, commit 77e0398c).
- Weights: HF cache `models--stabilityai--stable-audio-3-small-sfx` (3.3 GiB incl. the T5Gemma encoder).
- The first `--self-check` here (cold page cache for this env) took over two minutes just importing; warm it takes about 5 s.
- VRAM: 3000 MiB of the legacy 18500 MiB `sound` lease (measured idle on the live GPU 3: 2606 MiB). The scheduler
  should co-locate this worker with `sound` on the same GPU (manifest `companions`), home GPU 3.

## Tests run without a GPU

`--self-check` (ok); over HTTP on port 9441 without `--load`: `409 not_loaded` for a valid job, 422 for a short or
blank prompt, `seconds` 31, `steps` 151, `cfg_scale` 0.9, unknown op. The model path itself needs the GPU test in the
final report.
