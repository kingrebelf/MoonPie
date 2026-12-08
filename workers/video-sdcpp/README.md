# video worker, stable-diffusion.cpp engine (Wan 2.1 T2V 1.3B on a Tesla M10)

A stand-in for `workers/video` (Wan 2.2 VACE-Fun A14B, PyTorch, V100s) on a host whose GPUs are Tesla M10s (Maxwell
sm_50, 8 GB), where that worker's environment and VRAM do not exist. It keeps the manifest id `video`, the `generate`
job spec and the result files / metadata keys for **text to video**, so the Studio video page and the `/v1/videos` API
keep working. Everything that needs pictures is refused with a clear `invalid_spec` (list below).

Like `workers/openjev` it wraps an external program: each job runs one
`sd-cli -M vid_gen` process of [stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp) (commit 682da3a,
CUDA build). There is nothing worth keeping loaded: sd-cli loads the 1.5 GB model in about a second from the page
cache and a job takes about 17 minutes. Benchmark and the chosen settings: `/data/bench-m10/video/REPORT.md`.

```
MOONPIE_WORKER_TOKEN=... CUDA_DEVICE_ORDER=PCI_BUS_ID CUDA_VISIBLE_DEVICES=3 \
  $MOONPIE_RUNTIME/envs/sdcpp-video-adapter/bin/python workers/video-sdcpp/worker.py --port <p>
CUDA_VISIBLE_DEVICES=3 $MOONPIE_RUNTIME/envs/sdcpp-video-adapter/bin/python workers/video-sdcpp/worker.py --self-check
python3 workers/dev/run_job.py --worker workers/video-sdcpp --gpu 3 --port 9497 --job '{"prompt": "a cat on grass"}'
```

## Enabling it (config.json)

The server picks the manifest through `pool.models.<id>.manifest` (apps/server/src/pool/registry.ts
`manifestPathFor`); the registry does not compare the manifest id with the config key, but the id stays `video` so
`/health.worker` and every log line match the job kind. Replace the `video` entry with:

```json
"video": {
  "enabled": true,
  "manifest": "video-sdcpp/manifest.json",
  "home": [3],
  "eligible": [3],
  "gpus_per_replica": 1,
  "pairs": [],
  "spawn": {
    "cmd": "/data/moonpie-data/runtime/envs/sdcpp-video-adapter/bin/python",
    "env": {}
  }
}
```

`spawn.cmd` must be replaced (an old `video` entry points at the PyTorch env). `spawn.env` of the config wins over
the manifest's per variable, so leave it empty or set only the `SDCPP_*` variables below.

## Environment

A plain venv with `starlette` and `uvicorn` (what `moonpie_worker` needs); no torch:

```
uv venv --python /usr/bin/python3 $MOONPIE_RUNTIME/envs/sdcpp-video-adapter
uv pip install --python $MOONPIE_RUNTIME/envs/sdcpp-video-adapter/bin/python starlette==1.10.0 uvicorn==0.54.0
```

System tools: `ffmpeg`, `ffprobe`, `setpriv` and `stdbuf` (sd-cli is started as
`setpriv --pdeathsig KILL -- stdbuf -o0 -e0 sd-cli ...`: it dies with the worker, and its step bar is not held back
by pipe buffering), `nvidia-smi` (VRAM figures, self-check). The manifest's `spawn.env` sets `CUDA_DEVICE_ORDER=PCI_BUS_ID`;
the worker sets it again for sd-cli.

| Variable | Default | Meaning |
|---|---|---|
| `SDCPP_BIN` | `/data/stable-diffusion.cpp/build/bin/sd-cli` | sd-cli binary |
| `SDCPP_VIDEO_MODEL_DIR` | `/data/bench-m10/models/video` | folder of the three model files |
| `SDCPP_VIDEO_DIFFUSION` / `_VAE` / `_T5` | `Wan2.1-T2V-1.3B-Q8_0.gguf` / `wan_2.1_vae.safetensors` / `umt5-xxl-encoder-Q8_0.gguf` | file names |
| `SDCPP_VIDEO_MAX_FRAMES` | `33` | frame cap (rounded down to 4k+1) |
| `SDCPP_VIDEO_UPSCALE` | `1` | `0` = deliver the native M10 size instead of upscaling |
| `SDCPP_VIDEO_STEPS_FAST` / `_QUALITY` | `10` / `20` | steps per quality |
| `SDCPP_VIDEO_CFG` | `6.0` | CFG scale used when the job's `guidance` is 1.0 |
| `SDCPP_VIDEO_FLOW_SHIFT` | `3.0` | flow shift |
| `SDCPP_VIDEO_THREADS` | sd-cli default | `-t` for the CPU text encoder |
| `SDCPP_VIDEO_TIMEOUT_S` | `7200` | sd-cli is killed after this long |

Do not point it at Wan2.2-TI2V-5B: its output was broken in every benchmark run with this build.

## Op `generate`: how a Studio request is mapped

The spec is the same as `workers/video` (prompt, negative_prompt, image, keyframes, references, aspect, resolution,
seconds, quality, steps, guidance, conditioning_scale, seed). The sd-cli command is the benchmarked one:

```
sd-cli -M vid_gen --diffusion-model Wan2.1-T2V-1.3B-Q8_0.gguf --vae wan_2.1_vae.safetensors \
  --t5xxl umt5-xxl-encoder-Q8_0.gguf --backend te=cpu -p <prompt> -n <negative> --cfg-scale 6 \
  --sampling-method euler --flow-shift 3 -W <w> -H <h> --video-frames <n> --steps <s> --fps 16 -s <seed> -o work/sdcpp.mp4
```

**Resolution.** 832x480 natively takes 80-90 minutes per 2 s clip on an M10 and its full VAE decode does not fit
in 8 GB, so every request is rendered at about 130k pixels with its aspect kept (multiples of 16), the same for 480p
and 720p, then upscaled by ffmpeg (lanczos, H.264 CRF 17) to the size the Studio asked for:

| aspect | Studio 480p | Studio 720p | rendered on the M10 |
|---|---|---|---|
| 16:9 (also `auto`) | 832x480 | 1280x720 | 480x272 |
| 9:16 | 480x832 | 720x1280 | 272x480 |
| 1:1 | 640x640 | 960x960 | 368x368 |
| 4:3 | 720x544 | 1088x816 | 416x320 |
| 3:4 | 544x720 | 816x1088 | 320x416 |

Why upscale: the server already stored the job's public `width`/`height` (832x480) from the request, the library, the
join (`/v1/videos/join` scales to the first clip's public size) and the video page all expect files of that size, and
`video.mp4` / `poster.jpg` / `last.png` then agree with them. It adds no detail; it costs about a second.
`metadata.render_width` / `render_height` / `upscaled` say what was really rendered. `SDCPP_VIDEO_UPSCALE=0`
delivers the native size instead (metadata `width`/`height` are then the native ones).

**Length.** `num_frames` follows the Studio formula (`clamp(round(seconds*16/4)*4+1, 17, 81)`), then is capped at
`SDCPP_VIDEO_MAX_FRAMES` (33 = 2.06 s at 16 fps). A 5 s request gives a 2.06 s clip; `metadata.requested_num_frames`,
`requested_seconds` and `frames_capped` record that.

**Steps.** The Studio always sends `steps` 4 (fast) or 8 (quality): those are the 4-step Lightning distill's counts
and mean "not set" here; the worker uses 10 (fast, ~8 min at 33 frames) or 20 (quality, ~17 min). Any other `steps`
value (2..30) is used as given.

**Guidance.** `guidance` 1.0 (the Studio default, meant for the distilled model) means CFG 6.0, the Wan 2.1 default;
a value above 1 is used as the CFG scale. CFG is always on, so the negative prompt always applies: an empty one becomes
the standard Wan 2.1 (Chinese) negative prompt (`metadata.negative_prompt_used`). `conditioning_scale` is echoed and
otherwise ignored. `seed` null = random, reported in `metadata.seed`.

## Outputs and metadata

Same files, kinds and order as `workers/video` for text to video:

| File | kind | Notes |
|---|---|---|
| `video.mp4` | `video` | H.264 yuv420p, 16 fps, faststart; extras `width`, `height`, `fps`, `frames`, `duration` (ffprobe) |
| `poster.jpg` | `poster` | first frame |
| `last.png` | `last_frame` | last frame, lossless |

`result.metadata`: the keys of `workers/video` (`mode` = `text`, `width`, `height`, `aspect`, `resolution`,
`num_frames`, `fps`, `seconds`, `quality`, `steps`, `guidance`, `conditioning_scale`, `seed`, `prompt`,
`negative_prompt`, `frames`, `duration`, `elapsed_seconds`, `peak_vram_mib`, `model`, `gpus`, `world` = 1,
`inputs` = `[]`) with the values actually used, plus `engine`, `render_width`, `render_height`, `upscaled`,
`requested_width`, `requested_height`, `requested_num_frames`, `requested_seconds`, `requested_steps`,
`requested_guidance`, `frames_capped`, `negative_prompt_used`, `sampler`, `flow_shift`.
`peak_vram_mib` is the peak of the sd-cli process in `nvidia-smi --query-compute-apps`, sampled every 3 s.

## Progress, cancel, errors

Stage events, from sd-cli's output (stdout+stderr, unbuffered): `preparing` (0.03), `encoding prompt` (0.04, umt5 on
the CPU, about 2 x 11 s), `denoising step i of N` (`0.05 + 0.85*i/N`, extras `step`, `steps`, `s_per_step`,
`eta_s`; about 45 s per step at 480x272 x 33), `decoding video` (0.90, about 95 s), `encoding video` (0.95),
`complete` (1.0). `timings.stages`: `encode prompt (cpu)`, `encode negative prompt (cpu)`, `sampling`, `vae decode`
(sd-cli's own figures), `sd-cli total`, `mp4 export`.

`/cancel` (and a closed stream, and SIGTERM) kills sd-cli at once (SIGTERM, SIGKILL after 5 s) and the job ends with
`cancelled`; the GPU is free as soon as the process is gone. Worst case: a few seconds.

sd-cli failing: `out_of_memory` (retryable) when its error lines mention out of memory, else `failed` with its last
`[E]` lines. sd-cli is killed after `SDCPP_VIDEO_TIMEOUT_S`.

## Load, unload, health

`/load` only checks that sd-cli, the three model files, ffmpeg and ffprobe exist (`load_failed` names what is missing)
and is retryable. Nothing stays on the GPU between jobs: an idle worker uses 0 MiB VRAM (manifest `vram_mb` 7000 is
what a running job needs; 6507 MiB measured at 480x272 x 33 frames). `/unload` kills a running sd-cli; the process
stays (`unload_exits` false). `/health.gpu` and `.vram` figures are `null` (no torch in this process);
`/health.details` has `sd_cli_pid`, `vram_used_mb` (now, from nvidia-smi), `last_job_peak_vram_mb`, `max_frames`,
`render_sizes`, `upscale`, `supports`, `unsupported`. `--self-check` uses nvidia-smi instead of torch for the CUDA check.

## Not supported here (compared with workers/video)

All refused before anything runs, with `invalid_spec` (HTTP 422) and a sentence naming the feature. The manifest
schema also has `image: null`, `keyframes`/`references` `maxItems: 0`, so the server refuses those at `POST
/v1/videos` time (with its terser schema message) instead of after the job waited in the queue.

- **Image to video** (`image`): Wan2.1-T2V-1.3B has no image input.
- **Keyframes** (`keyframes`), and with them **Extend this clip** (`POST /v1/jobs/{id}/extend`, which sends the end of
  a clip as keyframes, docs/VIDEO-EXTEND.md). `POST /v1/videos/join` still works: it is ffmpeg on the server.
- **Reference pictures** (`references`, subject/object/scene).
- **Op `recast`** (character swap, docs/RECAST.md): listed in the manifest only so the server routes the pieces here
  and gets the clear refusal; the preparation steps before the first piece still run on the server.
- Lengths over 33 frames (2 s), native 480p/720p rendering, the Lightning 4/8 step counts, guidance 1.0 without CFG,
  pair / four-GPU mode (`gpus_per_replica` 1), `--stage-log`.
