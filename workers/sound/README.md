# Worker `sound`: MOSS-SoundEffect v2.0 + audio CPU ops

Text-to-sound-effect with MOSS-SoundEffect v2.0 (Apache-2.0; mono, 48 kHz, up to 30 s) and the three CPU-side
operations of the legacy Sound API (`export`, `clip`, `peaks`). The CPU ops need no model and no GPU and work on any
master WAV, including the ones made by `workers/sound-sa3`.

## Ported from

| Here | Legacy source |
|---|---|
| `worker.py` `load` / `park` / `unload` | `ai3d/sfx/sfx_api.py` `load_model` (:103-116), `/internal/offload` (:281-301), `/internal/place` (:304-319) |
| `worker.py` `check`, `_generate` | `SoundRequest` (:169-180), `ENGINES` (:62-65), `create_sound` (:494-525), `make_progress` (:183-191), `run_job_local` (:194-233) |
| `audio_ops.py` `write_wav`, `export`, `build_export_args`, `safe_filename` | `write_wav` (:148-150), `ExportOptions` (:382-393), `render` (:401-444), `safe_filename` (:396-398) |
| `audio_ops.py` `clip` | `ClipRequest` (:591-597), `clip_sound` (:600-641) |
| `audio_ops.py` `peaks` | `get_peaks` (:644-654) |
| `manifest.json` | `studio/services/gpu_pool.py` constants, `~/.config/systemd/user/ai3d-sound.service` |

Dropped (the Moon-Pie server owns them): API keys, GPU queue client, job table and `outputs/sound/<uuid>.json`
persistence, `/v1/jobs` list/rename/delete, usage rows, UI serving, `/internal/*`, the `engine` switch (one worker per
engine now) and `variations` (the parent sends one job per variation with `seed + k`), `name`.

## Start

```
MOONPIE_WORKER_TOKEN=... CUDA_VISIBLE_DEVICES=<gpu> $MOONPIE_RUNTIME/envs/sfx/bin/python \
    workers/sound/worker.py --port <port> [--load] [--load-options '{"dtype": "fp32"}']
```

`/load` options: `{"dtype": "fp32" | "fp16" | "bf16"}`; default `fp32` (env `SFX_DTYPE` overrides the default).
Env: `SFX_MODEL` (repo id or local dir), `SFX_SRC` (MOSS-TTS checkout), `TORCHDYNAMO_DISABLE=1` (set by the worker if
missing), `HF_HOME`.

`/health.details`: `engine`, `label`, `license`, `dtype`, `sample_rate`, `channels`, `max_seconds`, `default_steps`,
`default_cfg_scale`, `parked`.

## Ops

### `generate` (default, needs the model)

| Field | Default | Limits |
|---|---|---|
| `prompt` | required | 2..600 characters (checked before stripping, stored stripped, as legacy) |
| `seconds` | 5.0 | 0.5..30 |
| `seed` | null | 0..2147483647; null: random 0..2^31-1 |
| `steps` | null -> 40 | 1..150 |
| `cfg_scale` | null -> 4.0 | 1.0..12.0 |
| `negative_prompt` | "" | <= 300 characters |
| `normalize` | true | peak-normalise to -1 dBFS (skipped when the peak is <= 1e-6) |
| `window_seconds` | null | 2..30; MOSS `max_inference_seconds` (shorter denoise window = faster). Must be >= `seconds`. The Studio sound form offers it as **Denoise window** (MOSS only) and never lets it go below the length |

Output: `audio.wav` (kind `audio`): 24-bit PCM WAV, mono, `pipe.sample_rate` (48000), samples clipped to +-1, written
to a temp name and renamed.

Metadata: `engine` ("moss"), `model` ("MOSS-SoundEffect v2.0"), `prompt`, `seconds`, `seed` (the one used), `steps`,
`cfg_scale`, `negative_prompt`, `normalize`, `window_seconds`, `sample_rate`, `channels` (1), `duration`
(`round(samples / rate, 2)`), `dtype`, `peak_vram_mb`.

Stages and progress: stage `generating` (0.08) while the prompt is encoded, then stage `denoising` with
`progress = 0.1 + 0.85 * n / len(timesteps)` before every denoising step (events carry `step`, `steps`), exactly the
legacy `make_progress` wrapper passed as `progress_bar_cmd`. The legacy stages `queued`, `Waiting for a GPU to become
available`, `waiting for the model`, `complete` and `failed` belong to the parent's job record.

Errors (final `error` event):

| Message | code |
|---|---|
| `The model produced invalid audio (NaN); try a different seed or fewer steps` | `failed` |
| `seconds=<x> exceeds max_inference_seconds=<w>` (window shorter than the sound; raised by the pipeline, as legacy) | `failed` |
| any other pipeline exception: its text, cut to 400 characters (legacy `str(exc)[:400]`) | `failed` |
| CUDA out of memory | `out_of_memory` (retryable) |
| `Maximum length for MOSS-SoundEffect v2.0 is <n> seconds` (only if a model reports less than 30 s) | `invalid_spec` 422 |

`torch.cuda.empty_cache()` runs after every generation, successful or not.

Cancellation: checked before the generation starts and before each denoising step (inside the progress wrapper, by
raising `Cancelled` from the iterator). Worst case delay: one denoising step (shortest with a small `window_seconds`, longest with
the full 30 s window at fp32; the legacy code logged no per-step timings) plus, if the cancel arrives after the last step, the DAC
decode, which is not interruptible; in that case the job ends normally with a `result`.

### `export` (CPU, `requires_model: false`)

Legacy `GET /v1/jobs/{id}/audio`. Spec: `source` (blob reference of a master WAV; `{"path": ...}` preferred),
`format` `wav|flac|mp3|ogg` (default `wav`), `sample_rate` (int or null), `stereo` (false), `channels`
`auto|mono|stereo` (default `auto`; `stereo: true` wins), `normalize` (false), `gain_db` (0, -30..30), `fade_in` /
`fade_out` (0, 0..10 s), `trim_start` (0, >= 0), `trim_end` (null, >= 0; null or 0 = end), `filename` (optional).

The ffmpeg command line is the legacy one, argument for argument:

```
ffmpeg -v error -y -i <source> [-af <filters>] [-ar <rate>] [-ac 1|2] <codec> <out>
filters, in this order:  atrim=start=S:end=E,asetpts=PTS-STARTPTS  ->  volume=<gain>dB  ->  afade=t=in:st=0:d=..
                         ->  afade=t=out:st=..:d=..  ->  dynaudnorm=f=150:g=3:p=0.95
codecs:  wav -c:a pcm_s24le | flac -c:a flac | mp3 -c:a libmp3lame -q:a 0 | ogg -c:a libvorbis -q:a 8
```

Trim maths as legacy: `duration` is the master's length rounded to 2 decimals (what the legacy job record stored),
`end = min(trim_end, duration)`, `start = min(trim_start, max(0, end - 0.05))`, `length = max(0.05, end - start)`, fades
are capped at `length`. 120 s timeout. The file is rendered as `.render-<hex>.<fmt>` inside the job's output dir and
renamed.

Output: `audio.<format>` (kind `audio`). Metadata: `format`, `mime`, `filename` (`<sanitised filename>.<fmt>` or
null; the fallback names of the legacy API, job name or `sound-<id8>`, are the parent's business), `sample_rate`,
`channels`, `duration` of the output (null where libsndfile cannot read the format), `source_sample_rate`,
`source_channels`, `source_duration`, `ffmpeg_args`.

Errors: `Format must be wav, flac, mp3 or ogg` (422 refusal), `source: file not found` (`invalid_spec`, 404; legacy
`Audio file is gone`), `ffmpeg failed: <first 200 characters of stderr>` (`failed`, `http_status` 500),
`ffmpeg failed: timed out after 120 s`. Cancellation kills ffmpeg at once.

### `clip` (CPU)

Legacy `POST /v1/jobs/{id}/clip`. Spec: `source`, `mode` `keep|remove` (default `keep`), `start` (>= 0, required),
`end` (> 0, required; `start`/`end` may be given in either order), `fade_in` (0.0, 0..10), `fade_out` (0.01, 0..10),
`gain_db` (0.0, -30..30; a Moon-Pie addition used by the Studio's trim and fade editor).
`keep` keeps only the selection; `remove` cuts it out and joins the rest with a 10 ms linear crossfade (shorter when
one side is shorter). Selection and remainder must be at least 20 ms. The gain is applied before the linear fades, and
the result is limited to +-1 like every master (a big boost on a loud sound clips).

Output: `audio.wav`, 24-bit PCM at the source rate and channel count. Metadata: `sample_rate`, `channels`, `duration`,
`seconds` (equal, as legacy clips), `clip: {mode, start, end}` (plus `gain_db` when it was not 0). The parent adds `clip_of`, the name
(`"<name or prompt[:60]> (cut|chopped)"`) and copies prompt/seed/... from the source job.

Errors: `mode must be keep or remove` (422 refusal), `The selection is too short`, `Nothing would be left`
(`invalid_spec`, 422, found while running), `This sound is not ready yet` (409) when the file vanished.

### `peaks` (CPU)

Legacy `GET /v1/jobs/{id}/peaks`. Spec: `source`, `points` (default 600; clamped to 50..2000, not rejected, as legacy).
No output file. Metadata: `duration`, `peaks` (list of `points` floats: per-chunk absolute peak over all channels,
4 decimals), plus `points` and `sample_rate`.

CPU ops are not cancellable mid-way except `export` (they take milliseconds).

## Park / unload

`/unload` mode `park` = legacy `/internal/offload`: `pipe.to("cpu")` + `empty_cache()`; the next `/load` does
`pipe.to("cuda")` (legacy `/internal/place`). The CUDA context stays allocated while parked (the legacy pool notes
count about 3 GiB for the two offloaded sound processes together); mode
`unload` drops the pipeline, mode `exit` ends the process. A `/load` with a different `dtype` reloads from disk.

## What changed and why

- **fp32 is the default dtype** everywhere. Legacy: the code default was fp16, the home unit set `SFX_DTYPE=fp32`,
  and pool clones (which did not inherit the unit env) silently ran fp16. Production output = fp32, so that is the
  default; fp16/bf16 stay available as load options.
- `export`/`clip`/`peaks` take the master as a blob reference instead of a job id; the duration used by `export` is
  recomputed from the file with the same rounding the job record used, so the ffmpeg arguments are identical.
- `clip` returns the new audio in this job's output dir instead of creating a library item.
- Unknown `format` / `mode` keep their legacy messages; other bad values get the schema's generic 422 text
  (`seconds: must be at most 30.0`) instead of pydantic's.
- Cancellation exists now (the legacy sound API had none).
- A generation request while the model is not loaded is refused with `409 not_loaded` (legacy: the job waited up to
  900 s for the model; waiting is the scheduler's job now).
- Kept on purpose: `steps: 0`/`cfg_scale: 0` cannot be sent (minimum 1 / 1.0) and null means "engine default"; a prompt
  of two spaces passes validation and runs with an empty prompt (legacy behaviour for MOSS).

## Environment notes

- `$MOONPIE_RUNTIME/envs/sfx`: uv venv, Python 3.12.15, torch 2.9.0+cu128, no pip inside.
- MOSS pipeline code: `$MOONPIE_RUNTIME/src/MOSS-TTS` (`moss_soundeffect_v2`, editable install; also put on
  `sys.path` via `SFX_SRC`).
- Weights: HF cache `models--OpenMOSS-Team--MOSS-SoundEffect-v2.0` (10.5 GiB), loaded by repo id.
- `ffmpeg` with libmp3lame and libvorbis on PATH (export only).
- VRAM: the legacy pool reserved 18500 MiB for MOSS + Stable Audio 3 together; split 15500 here + 3000 in `sound-sa3`
  (measured idle on the live GPU 3: 14126 MiB + 2606 MiB). See `manifest.json` `vram_note`.

## Tests run without a GPU

`--self-check` (ok), and through the real HTTP protocol on port 9440 without `--load`: 401, every validation limit
(422), `409 not_loaded` for `generate`, and the CPU ops in full on 24-bit test masters (mono 48 kHz and stereo
44.1 kHz): 8 exports covering all four formats with trims, fades, gain, dynaudnorm, resampling and channel changes,
each compared with the output of the legacy `render` command line built by hand (byte-identical for wav/flac/mp3;
sample-identical for ogg, whose container carries a random serial number); 6 clips byte-identical to an independent
re-implementation of the legacy algorithm; peaks equal to the legacy formula.
