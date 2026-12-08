# Worker `music-ace` (acestep.cpp variant, folder `music-acecpp`)

A drop-in replacement for [`workers/music-ace`](../music-ace/README.md) on GPUs the PyTorch ACE-Step 1.5 XL worker
cannot use. It was built for the Edge server's 8 GB Maxwell Tesla M10s. It runs ACE-Step 1.5 through
[acestep.cpp](https://github.com/ServeurpersoCom/acestep.cpp)'s `ace-server` with these GGUF models:

- 5Hz LM 1.7B Q8 as the planner
- turbo DiT Q8, 8 steps
- Qwen3-Embedding 0.6B Q8
- VAE BF16

It keeps the **same worker id (`music-ace`)**, ops (`generate`, `edit`), job schemas, outputs and result metadata
keys. `POST /v1/music`, `POST /v1/music/edit` and the Studio's music pages therefore work unchanged.

Licence: MIT (ACE-Step code and weights, acestep.cpp). Songs may be used commercially.

## How it works

The worker is an adapter, in the same style as `workers/openjev`. It does not load a model in its own process.

- **`/load`**
  - Starts `ace-server` as a child process in the worker's own process group. The pool's group kill and its VRAM
    accounting therefore cover the child. `PR_SET_PDEATHSIG` kills the child if the worker dies.
  - The child inherits `CUDA_VISIBLE_DEVICES`, and `CUDA_DEVICE_ORDER=PCI_BUS_ID` is forced on it.
  - It listens on a free loopback port.
  - The worker waits for `GET /health`, then sends a 10 s warm-up song through `/lm` and `/synth`. With
    `--keep-loaded`, every module then stays resident, so `/health` shows the real footprint and the first song is
    not 6–10 s slower. Load option `{"warmup": false}` skips the warm-up.
  - A watchdog ends the worker with exit code 1 if `ace-server` dies, and the pool then starts a fresh replica.
- **`/run`** maps the spec onto ace-server's asynchronous API: `POST /lm` (or `/synth`), polling `GET /job?id=` every
  0.25 s, then `GET /job?id=&result=1`.
  - Progress comes from ace-server's own log lines, which are its stderr and are read by the worker:
    - LM phases: `[LM-Phase1] Step`, `[LM-Phase2] Step … total codes`
    - `[DiT] Step i/n`
    - `[VAE] Tiled decode`
  - The stages are the ones music-ace uses: `planning` (0.02–0.45), `composing` (0.45–0.85, one event per DiT step,
    `message: "step i of n"`) and `rendering` (0.86–1).
  - All stderr lines also go to the worker log, prefixed `[ace-server]`.
- **Output.** ace-server returns a float WAV (`output_format: wav32`, not normalised). ffmpeg then measures it (astats)
  and writes `audio.wav` as 24-bit PCM, stereo, 48 kHz.
  - With `normalize` the peak is set to −1 dBFS.
  - The file goes to a temp name first and is then renamed.
  - A take whose peak is below −60 dBFS fails with `failed` and is not delivered.
  - A result with no audio part fails with `out_of_memory`, because the VAE ran out of memory.
- **`/cancel`** calls ace-server's own job cancel (`POST /job?id=&cancel=1`). The worker waits until ace-server's job
  thread has left the job, then emits `cancelled`.
  - The cancel points are ace-server's: between LM tokens, DiT steps and VAE tiles.
- **`/unload`** sends SIGTERM to `ace-server` (SIGKILL after 15 s), then waits until nvidia-smi no longer lists the
  process, so the GPU is back to 0 MiB.
  - Park is not supported. A fresh load takes about 30 s, including the warm-up.
- **VRAM** comes from nvidia-smi, sampled every 2 s by a background thread so `/health` never blocks.
  - `/health.gpu` and `/health.vram` report it, with `allocated_mb` and `reserved_mb` set to the child's own usage
    (compute-apps by pid). This replaces the torch-based figures, which are null here.
  - `/health.details` also has `vram_mb`, `vram_peak_mb`, `gpu_total_mb`, `gpu_used_mb` and `gpu_free_mb`.
  - Result metadata `peak_vram_mb` is the highest sample taken during the job.

The worker needs only the standard library plus `moonpie_worker`, which uses starlette and uvicorn. There is no torch
and no numpy.

## Start

```
MOONPIE_WORKER_TOKEN=... CUDA_VISIBLE_DEVICES=1 CUDA_DEVICE_ORDER=PCI_BUS_ID \
    $MOONPIE_RUNTIME/envs/acecpp-adapter/bin/python workers/music-acecpp/worker.py --port <port> [--load]
```

Environment, set in `spawn.env` and overridable under `pool.models.music-ace.spawn.env`:

| Variable | Default | Meaning |
|---|---|---|
| `ACECPP_SERVER` | `/data/acestep.cpp/build/ace-server` | The binary. It needs the sm_50 build with the ggml Maxwell patch (see below) |
| `ACECPP_MODELS` | `/data/bench-m10/models/music-server` | `--models` folder: the four GGUFs. LM = the first `*-lm-*`, DiT = the first `*turbo*` |
| `ACECPP_LM`, `ACECPP_DIT` | | Pick other GGUF names in that folder. The folder `music-server-06b` (LM 0.6B) is about 20 % faster |
| `ACECPP_ARGS` | `--max-seq 4096 --keep-loaded --vae-chunk 320 --vae-overlap 64` | Server flags (shell words). Config A' of `/data/bench-m10/music/REPORT.md`. With the default VAE chunk, keep-loaded runs out of memory on 8 GB |
| `ACECPP_MAX_SEQ` | `4096` | Must match `--max-seq`. It sizes the LM budget check below |
| `ACECPP_MAX_SECONDS` | `240` | Longest song |
| `ACECPP_SOURCE` | `/data/acestep.cpp` | Used only by `--self-check`, to verify the Maxwell patch |
| `MUSIC_ACE_LYRICS_LANGUAGE` | `en` | `vocal_language` when the LM writes the lyrics. Unpinned, it wrote Czech for an English caption |

Environment: `uv venv --python /usr/bin/python3.13 $MOONPIE_RUNTIME/envs/acecpp-adapter`, then
`uv pip install starlette==1.10.0 uvicorn==0.56.0`.

**Build.** acestep.cpp is at `973517b`, built with `-DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=50` (full command in
the bench report). `/data/bench-m10/music/ggml-conv2d-maxwell.patch` must be applied to
`ggml/src/ggml-cuda/conv2d.cu`.
- Without the patch, the VAE decode of 30 s of audio takes 132 s instead of 10 s.
- `git submodule update` removes the patch.
- `--self-check` reports the patch as `ggml-maxwell-patch`. It checks `cuda` with nvidia-smi.

## Op `generate`

The spec is the same as music-ace's: the schema is copied unchanged. Here is how each field reaches ace-server.

| Field | ace-server |
|---|---|
| `prompt` + `vocal` / `instrumental` | `caption`, with the vocal words folded in as in music-ace. The LM rewrites it (`use_cot_caption`) |
| `singer` | Singer words the LM's caption dropped are added back before `/synth`, as in music-ace |
| `lyrics` | `lyrics`. If empty and not instrumental, `""` is sent and the LM writes the lyrics (`metadata.lyrics_generated`). Instrumental sends `[Instrumental]` |
| `language` | `vocal_language`. If null, the LM detects it; when the LM writes the lyrics, `en` is used |
| `negative_prompt` | `lm_negative_prompt`, the LM's unconditional caption |
| `seconds` | `duration`, clamped to 10–240 s (see "Length") |
| `seed` | `seed` and `lm_seed`. If null, the worker draws one |
| `bpm`, `key`, `time_signature` | `bpm`, `keyscale`, `timesignature` (same parsing as music-ace) |
| `style_strength` | `lm_cfg_scale` = 1.5 + s. The turbo DiT has no CFG (guidance 1.0, as in music-ace's fast mode) |
| `weirdness` | `lm_temperature` = 0.6 + 0.5w, `lm_top_p` = 0.8 + 0.2w |
| `quality` | Accepted. **Both values run turbo, 8 steps, shift 3.** `high` is listed in `metadata.ignored` |
| `reference_audio` | Decoded by ffmpeg, with audio over 30 s cut to its middle 30 s, then VAE-encoded on the CPU and sent as the `ref_latents` part of a multipart `/synth` (see "CPU VAE encode") |
| `stems` | Listed in `ignored`. The server splits stems itself with music-voice, as it does for music-ace |
| `normalize` | Peak −1 dBFS, done with ffmpeg |

**Outputs:** `audio.wav` only. No `lyrics.lrc`: ace-server has no lyric aligner, so `has_lrc: false` and `lrc_note`
says why. The server and Studio already treat LRC as optional.

**Metadata:** the same keys as music-ace, filled from ace-server's planned request. That covers `caption` (as used),
`lyrics` (as sung), `bpm`, `key`, `time_signature`, `language`, `seconds` and `duration` (of the file), plus `peak`,
`rms_dbfs`, `seed`, `model` (DiT GGUF), `lm` and the rest. The extra keys are:

| Key | Meaning |
|---|---|
| `seconds_limit` | The cap that applied to this job |
| `seconds_lm_chose` | Set when the LM picked a longer song that was cut |
| `notes` | Clamps, in words |
| `backend` | `"acestep.cpp"` |
| `peak_vram_mb` | From nvidia-smi |
| `timings` | `lm`, `synth`, `lm_total_time`, `dit_diffusion_time_cost`, `dit_vae_decode_time_cost` |

## Length

Songs are at most **240 s** (`ACECPP_MAX_SECONDS`), compared with 600 s for music-ace. The worker accepts the same
schema (`seconds` up to 600) and **clamps** rather than refusing. A clamped job gets a `notes` entry, and
`seconds_requested` keeps the asked value.

- **Why 240 s.** On an M10, DiT time grows faster than linearly: 1.3 s per step at 30 s, 13 s per step at 240 s.
  The VAE runs in 320-frame tiles. At 240 s a song already takes about 5 minutes (see Measurements).
- **LM context.** ace-server's LM KV cache holds 4096 tokens (`--max-seq`; 8192 does not fit next to the resident
  models). The prompt, the lyrics, the CoT and 5 codes per second of song must all fit, or ace-server exits
  (`[LM-Batch] FATAL: kv_len > max_seq`).
  - The worker estimates the budget (about 3 characters per token, plus 400 tokens of overhead) and clamps `seconds`
    further for very long lyrics.
  - If even 10 s does not fit, the job fails with `invalid_spec` on `lyrics`.
- **`seconds: null`** (the LM chooses):
  - With given lyrics, a short `lm_mode: "format"` pass asks the LM for its length first. That costs a few seconds.
    The length is clamped, then the codes are generated for it.
  - For instrumentals and LM-written lyrics, the LM's choice is used, and its codes are cut to the cap if it is
    longer. The song then stops at the cap.

## Op `edit`

ace-server performs the edit tasks itself through a multipart `/synth`. The song is decoded by ffmpeg, which reads any container (music-ace's masters are 24-bit WAV), then VAE-encoded on the CPU and sent as `src_latents` (see "CPU VAE encode").

| `mode` | ace-server |
|---|---|
| `repaint` | `task_type: repaint`, `repainting_start` / `repainting_end` = `start` / `end` |
| `cover` | `task_type: cover`, with `audio_cover_strength` = 1 − 0.6s and `cover_noise_strength` = 0.3(1 − s), the same mapping as music-ace |
| `extend` | `repaint` with the region past the end (`start = song length`, `end = song length + extend_seconds`) or before the start (`start = −extend_seconds`, `end = 0`). ace-server pads the source and outpaints |

Limits: the source song may be at most 240 s for repaint and cover, and the extended result at most 240 s.
Otherwise the job fails with `invalid_spec`, and the message gives the limit. An edit cannot be clamped without
changing the song.

`strength` applies to `cover` only. ace-server has no repaint strength (ACE's `repaint_strength` /
`repaint_mode: balanced`), so for `repaint` and `extend` it is listed in `metadata.ignored`.

## Not supported, compared with music-ace, and what the caller gets

| music-ace feature | Here |
|---|---|
| `quality: "high"` (XL SFT DiT, 50 steps, CFG) | Runs turbo, 8 steps. The job succeeds with `"quality"` in `metadata.ignored`. Only the turbo Q8 DiT stays resident next to the LM on 8 GB, and the base DiT took 72 s of DiT per 30 s on an M10 |
| XL models (4B DiT) | Not used. This is the 2B turbo GGUF |
| `lyrics.lrc` (Sing along) | Not produced. `has_lrc: false` with an `lrc_note`. The Studio shows no karaoke for these songs |
| Songs over 240 s | `generate`: clamped, with a note. `edit`: `invalid_spec` (422) naming the limit |
| `strength` for repaint and extend | Listed in `ignored` |
| `park` | Not supported (`supports_park: false`). `/unload` mode `park` answers `422 unsupported`. A cold load takes about 30 s |
| `stems` | Listed in `ignored`, as in music-ace. The server's own split still runs |
| Load options `lm`, `lm_dtype`, `preload`, `default_quality`, `resident`, `attention`, `fp32_parts` | Refused (`/load` fails with `Unknown load options`). Use `ACECPP_LM` / `ACECPP_MODELS`. Accepted options: `warmup`, `timeout_s` |

**Errors:**

| Code | When |
|---|---|
| `invalid_spec` | Schema errors; lyrics too long for the LM context; edit limits; undecodable reference or source audio |
| `out_of_memory` | ace-server reports an allocation failure, or returns no audio |
| `failed` | ace-server job failed, no audio codes, or a silent take. The message carries the last FATAL/ERROR line |
| `worker_fatal` | `ace-server` exited. The worker exits with code 1 and the pool restarts it |
| `cancelled` | The job was cancelled |

## CPU VAE encode (edit sources, reference audio)

The VAE encoder does not fit on the card beside the resident models. Inside ace-server it fails with
`[VAE-Enc] FATAL: graph alloc failed`, and a second GPU process with 128-frame tiles fails the same way. So the
worker encodes source songs and reference audio on the CPU and sends the result to ace-server as `src_latents` /
`ref_latents`, which ace-server accepts in place of audio.

- The encoder is acestep.cpp's `neural-codec --device CPU` (`ACECPP_CODEC`, by default next to `ace-server`).
- It runs under `chrt --idle` (SCHED_IDLE), so it only takes CPU time nothing else wants. That matters because the
  LLM's experts run on the CPU. Memory bandwidth is still shared.
- It takes about 21 s per 30 s of audio, using 28 threads.

Because the source is re-decoded from latents, the kept parts of a repainted song go through one VAE round trip.
Outside the repainted stretch the difference was 0.20–0.25 × RMS, against 1.2 × inside it.

## Language

When `language` is null, the worker guesses the lyric language from the text itself and records it in `notes`.

- **Why.** acestep.cpp's LM detection is unreliable: for plain English lyrics it answered `ar`. The bench also saw
  Czech when nothing was pinned.
- **Scripts first.** Hangul → ko, kana → ja, Han → zh, Cyrillic → ru, Arabic → ar.
- **Then stopwords** among en, es, fr, de, it, pt and nl.
- **When unsure**, it falls back to the LM's own detection.

## Measurements (Edge, Tesla M10 GPU 1, 2026-12-08, defaults)

| | |
|---|---|
| `/load`, start + 10 s warm-up | 28–30 s. Afterwards ace-server holds **7373 MiB** (nvidia-smi) |
| 30 s song with lyrics (realistic `POST /v1/music` spec) | **42.6 s** in total: planning (LM) 14.6 s, composing (8 DiT steps) 12.5 s, rendering (VAE, 4 tiles) 15.5 s. Card peak **7741 MiB**, 7737 MiB held afterwards |
| 240 s instrumental | 302 s in total: LM 58 s, DiT 111 s (13 s per step), VAE 133 s (32 tiles). Card peak **7951 MiB** of 8192 |
| 60 s, `seconds: null`, with lyrics (format pass, then generate) | 89 s. The LM chose 60 s |
| 20 s with `reference_audio` (a 30 s song) | 52.5 s, of which the CPU encode is 22.5 s |
| Edit: repaint 10–20 s of a 30 s song | 49 s, of which the CPU encode is 21.7 s |
| Edit: extend a 30 s song by 15 s | 63 s; result 45.04 s |
| Cancel during the first DiT step | `cancelled` 2.6 s after `/cancel` |
| `/unload` (mode `unload`) | 0.9 s. GPU 1 back to **0 MiB**, no `ace-server` left, worker still up (`state: starting`) |

Output checks of the 30 s song:

- 24-bit PCM, stereo, 48 kHz, exactly 30.000 s (ffprobe).
- Peak −1.0 dBFS and mean −15.2 dB (ffmpeg volumedetect / astats).
- Metadata: bpm 167, key D major, time signature 4/4, language en.

Nobody has listened to the songs yet. As in the bench report, clips often end with a few seconds of fade.

The LM sometimes stops one 5 Hz code early (149 codes for 30 s, giving 29.84 s of audio). The worker pads up to 1 s
of silence, so the file has the exact requested length.
