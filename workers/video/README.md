# video worker: Wan 2.2 VACE-Fun A14B

Text, image, keyframe and reference-guided video, 16 fps, 17..81 frames (1..5 s), 480p or 720p. Wan 2.2 VACE-Fun A14B
(Apache-2.0) with the Lightx2v Lightning 4-step LoRA fused into both experts. Runs on one Tesla V100, on a pair
(every denoising step split across both GPUs, measured 1.7-1.8x, bit-identical to one GPU) or on four ("Four GPUs"
below).

```
MOONPIE_WORKER_TOKEN=... CUDA_VISIBLE_DEVICES=2,1 $MOONPIE_RUNTIME/envs/video/bin/python workers/video/worker.py --port <p> [--rank-log <file>] [--stage-log <file>]
CUDA_VISIBLE_DEVICES=2 $MOONPIE_RUNTIME/envs/video/bin/python workers/video/worker.py --self-check
```

## Files and where they come from

| File | Ported from |
|---|---|
| `worker.py` | new entry (class `VideoWorker`); the job preparation is `video_api.py:create_video` (`:408-466`), the job run is `video_worker.py:run` (`:763-855`), the rank-1 spawn + watchdog is `video_worker.py:_spawn_rank1` (`:613-632`), the install check is `video_api.py:install_state` |
| `video_engine.py` | `ai3d/video/video_worker.py`: `Resident`, `_map_shared`, `load`, `_build_fp8_cache`, `_cp_plan`, the broadcast helpers, `_instrument` (VAE tiling decision, blank-guide encode cache, stage times), `_fit` / `_ref` / `build_inputs`, `_generate`, `rank_main` |
| `video_spec.py` | `ai3d/video/video_api.py`: `SIZES`, `QUALITY`, `FPS`, `nearest_aspect`, `frame_index`, `decode_image`, the `num_frames` formula, the `auto` aspect rule and the mode naming |
| `manifest.json` | pool constants of `studio/services/gpu_pool.py` (`NEEDS`, `GPU_NEEDS`, `ELIGIBLE`, `MAX_ACTIVE`, `HOST_RAM_NEEDS_MIB`, `RETURN_HOME_AFTER_S`, `MODEL_PRIORITY`, `VIDEO_PAIR`, `VIDEO_SOLO_AFTER_S`), `fetch_weights.sh`, `copy_runtime.sh` |

## Model recipe (unchanged)

- Two experts (`transformer` = high noise, `transformer_2` = low noise), each 17.6 GB in fp8 storage, computed in fp16
  (`enable_layerwise_casting(storage_dtype=float8_e4m3fn, compute_dtype=float16)`). UMT5 text encoder in fp32
  (fp16 overflows), VAE in fp32 and always on the GPU. `UniPCMultistepScheduler` with `flow_shift=5.0`.
  SDPA: flash off, mem-efficient on, math off. TF32 off. `TORCHDYNAMO_DISABLE=1`,
  `PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True` (set by the manifest and again by the worker before torch loads).
- `Resident`: exactly one big model (text encoder or one expert) is on the GPU; the others stay as page-locked host
  copies, so a swap is one PCIe copy (~2.5 s) and an eviction copies nothing.
- Expert weights: each fused fp8 file is copied once to `/dev/shm/moonpie-video-<pid>-<sub>.safetensors`, mapped
  `MAP_SHARED` + `MADV_DONTFORK`, page-locked with `cudaHostRegister` (3 tries, 2 s apart) and unlinked as soon as
  every rank has mapped it. The text encoder gets one exact-size anonymous `MADV_DONTFORK` block, also registered.
  Never `pin_memory()`.
- fp8 cache build: when `models/video-fp8-cache/<sub>-lightning-fp8.safetensors` is missing, the first `/load` reads the
  fp16 originals sequentially, fuses the Lightning LoRA at scale 1.0, casts and saves (`.tmp`, then rename).
- VAE: untiled when free VRAM >= `VAE_UNTILED_MIB[op] * voxels / (81*480*832) + 1500` MiB (decode 9000, encode 6600),
  else tiled. Encodes of a constant (blank) guide video are cached: 8 entries in memory plus
  `VIDEO_ENCODE_CACHE/blank-<shape>-<dtype>-<value>.pt`.
- Generation: `max_sequence_length=512`, CPU generator seeded with `seed`, `guidance_scale = guidance_scale_2 =
  guidance`, CFG (and the negative prompt) only when `guidance > 1`.

Environment variables (legacy names, all optional; defaults are the paths in `manifest.json`): `VIDEO_MODEL_DIR`,
`VIDEO_FP8_CACHE`, `VIDEO_SOURCE_DIR`, `VIDEO_LORA_DIR`, `VIDEO_ENCODE_CACHE`, `VIDEO_WEIGHT_STORAGE` (`fp8`),
`VIDEO_TE_DTYPE` (`fp32`), `VIDEO_LIGHTNING` (`1`), `VIDEO_STAGE_LOG` (off).

## Op `generate` (the only op, needs the model)

Spec = the legacy public `VideoRequest` without `variations` and `name` (unknown fields are ignored, as before).

| Field | Default | Limits |
|---|---|---|
| `prompt` | required | 2..2000 characters; stripped |
| `negative_prompt` | `""` | <= 600 |
| `image` | null | blob reference; becomes the first keyframe at `start` |
| `keyframes` | `[]` | max 5 of `{image, position}`; position `start`/`first`, `middle`/`mid`, `end`/`last` or a number 0..1 (also as a string); frame = `round(position * (num_frames - 1))`; two keyframes on one frame: the later wins |
| `references` | `[]` | max 3 of `{image, role}`, role `subject` (default), `object`, `scene` |
| `aspect` | `auto` | `auto`, `16:9`, `9:16`, `1:1`, `4:3`, `3:4`; auto = nearest ratio of the first keyframe, else of the first reference if its role is `scene`, else `16:9` |
| `resolution` | `480p` | `480p`: 832x480, 480x832, 640x640, 720x544, 544x720; `720p`: 1280x720, 720x1280, 960x960, 1088x816, 816x1088 |
| `seconds` | 5.0 | 1.0..5.0; `num_frames = clamp(round(seconds*16/4)*4 + 1, 17, 81)` |
| `quality` | `quality` | `fast` = 4 steps, `quality` = 8 steps |
| `steps` | null | 2..30, overrides `quality` |
| `guidance` | 1.0 | 1.0..8.0 |
| `conditioning_scale` | 1.0 | 0.0..2.0 |
| `seed` | null | 0..2^31-1; null = random, reported in `metadata.seed` |

Images are blob references (PROTOCOL.md section 6). Limits and messages are the legacy ones: `<label> is not valid
base64` (422), `<label> is larger than 12 MB` (413), `<label> is not a readable image` (422), `<label> is too small
(min 64 px)` (422), with labels `Keyframe <n>` (`image` counts as keyframe 1) and `Reference <n>`; `Keyframe position
must be start, middle, end or a number 0-1` / `... must be between 0 and 1` (422). Inline images and positions are
checked when `/run` is called (422/413 before the job is accepted, even while the model is not loaded); `{"path": ...}`
references are checked when the job runs (`invalid_spec` error event).

Outputs (in this order in `result.files`):

| File | kind | Notes |
|---|---|---|
| `video.mp4` | `video` | H.264, 16 fps, `export_to_video(quality=8)`; extras `width`, `height`, `fps`, `frames`, `duration` |
| `poster.jpg` | `poster` | first frame, JPEG quality 88 |
| `last.png` | `last_frame` | last frame, lossless (send it back as `image` to continue the shot; the server's "Extend this clip" does that for you, see docs/VIDEO-EXTEND.md) |
| `inputs/keyframe-<i>.png` | `input` | RGB copy of keyframe i as received; extra `frame` |
| `inputs/reference-<i>-<role>.png` | `input` | RGBA copy of reference i; extra `role` |

`result.metadata`: `mode` (`text`, `image`, `keyframes`, `references`, `keyframes+references`), `width`, `height`,
`aspect`, `resolution`, `num_frames`, `fps`, `seconds`, `quality`, `steps`, `guidance`, `conditioning_scale`, `seed`,
`prompt`, `negative_prompt`, `frames`, `duration`, `elapsed_seconds`, `peak_vram_mib` (primary GPU), `model`,
`gpus`, `world`, `inputs` (`[{kind: "keyframe", frame, file} | {kind: <role>, file}]`).

Stage events (legacy names and progress): `preparing` (0.03), `denoising step i of N` (`0.05 + 0.85*i/N`, extras
`step`, `steps`), `encoding video` (0.95), `complete` (1.0). They are sent as `stage` events without closing a timing
entry, so `timings.stages` holds exactly the legacy stage-time names: `build inputs`, `swap in <Class>`,
`run UMT5EncoderModel`, `vae encode`, `vae encode (tiled)`, `vae encode (cached blank)`, `vae encode (cached blank,
disk)`, `until end of step 1`, `step N (incl. swaps)`, `vae decode`, `vae decode (tiled)`, `mp4 export`.
With `--stage-log <file>` or env `VIDEO_STAGE_LOG` the worker also appends the legacy JSON line
(`{"t", "job", "gpu", "width", "height", "frames", "steps", "elapsed", "timings"}`) per finished job. Default: off
(the parent gets the same data in `timings.stages`, and the legacy file belongs to the live legacy service).

Errors: NaN frames -> `failed`, `The model produced invalid frames (NaN). Try another seed or shorter clip.`;
out of memory -> `out_of_memory`, `The GPU ran out of memory for this size/length. Try 480p or a shorter clip.`;
anything after the denoising started in pair mode -> `worker_fatal` (retryable) and the worker exits with code 1.

Cancellation: at the next denoising-step boundary; the remaining steps and the VAE decode are skipped (both ranks
agree on the step). Also before the first step is started and once more between the decode and the MP4 export.
Worst case = one denoising step: about 70 s for 81 frames at 480p on the pair, 66-135 s solo, about 390 s at 720p.

## Load, unload, health

- The model loads in `load()` (`POST /load` or `--load`), never at start; `/health` answers at once and nothing touches
  CUDA before that. Load stages: `connecting 2 GPUs (2, 1)`, `staging <sub> in shared RAM`, `pinning <sub>`,
  `loading text encoder and VAE`, `pinning the text encoder` (plus `reading <sub> originals (one-time fp8 cache
  build)` / `saving <sub> fp8 cache`). Legacy logs: ready in 75-103 s with a warm page cache.
- `load()` first sets `oom_score_adj=1000`, removes stale `/dev/shm/moonpie-video-*` files, and answers
  `The video model is still being installed (<n> of <m> weight files present). Try again later.` when files are missing.
- A failed load is final for the process: rank 1 is stopped, the staged `/dev/shm` files are removed, a second `/load`
  is refused. Kill the process (group) and start a new worker.
- `unload_exits` and `hard_exit` are set: every `/unload` mode ends the process, and it leaves with `os._exit`
  (unpinning ~55 GB tensor by tensor took about 3 minutes).
- `/health.details`: `state`, `stage`, `error`, `storage`, `lightning`, `gpus` (physical ids), `world` (1 or 2),
  `mode` (`solo`/`pair`), `resident` (class on the GPU or null), `swaps`, `swap_seconds`, `pinned_mb`,
  `load_seconds`, `rendezvous` (`file` in pair mode), `rank1_pid`, and `restart_required` once the worker cannot continue.

## Pair mode (PROTOCOL.md section 7, implemented as written)

- `CUDA_VISIBLE_DEVICES="<primary>,<partner>"`: before torch is imported the worker keeps only the primary for itself.
  On `/load` it starts rank 1 = `python worker.py --rank 1 --rank-rdv <file> --rank-gpus <a,b> --rank-tag <pid>` with
  `CUDA_VISIBLE_DEVICES=<partner>`, same process group, no token, no HTTP. One id = solo mode.
- Rendezvous: `torch.distributed` NCCL plus a gloo group for control messages, through a FileStore in a fresh `0700`
  directory per load (no TCP store listens anywhere); `GLOO_SOCKET_IFNAME=lo` / `NCCL_SOCKET_IFNAME=lo` keep their
  sockets on loopback. Control messages are JSON carried in a uint8 tensor (`encode_control` / `decode_control`),
  never pickle (SEC-15). `--rank-port` / `MOONPIE_RANK_PORT` are ignored.
- One rank registers at a time: rank 0 pins a staged file and broadcasts `pinned`, then rank 1 pins
  (CMA page migration, `ai3d/video/NOTES.md`).
- Rank 1: `PR_SET_PDEATHSIG` SIGKILL, leaves at once on SIGINT/SIGTERM, `oom_score_adj=1000`, exits 1 when a job
  fails. Rank 0 has a watchdog (3 s): when rank 1 is gone it reports `worker_fatal` for the running job, marks itself
  failed and exits 1 after 8 s.
- Rank 1 reads the job's stored input PNGs from the job's `output_dir/inputs/` itself.

## What changed against the legacy code, and why

- Dropped: API keys, the GPU pool client, the job table and `/internal/*` routes, job JSON files, usage rows, the UI,
  `variations` (the parent sends one job per variation with `seed + k`) and `name`.
- The request rules of `video_api.py` now run inside the worker. Output names are `video.mp4`, `poster.jpg`,
  `last.png` and `inputs/...` inside the job's output directory instead of `<uuid>.*` in one flat folder.
- The model loads on `/load`, not at process start; the stage `waiting for the model` no longer exists.
- `/dev/shm` prefix is `moonpie-video-` (legacy `ai3d-video-`), so neither worker deletes the other's files. Stale
  files are removed at `/load` instead of at process start.
- Rank 1 is started at `/load` (legacy: at process start) from the watchdog thread, with flags instead of `VIDEO_RANK`
  / `VIDEO_GPUS` / `VIDEO_SHM_TAG` / `VIDEO_MASTER_PORT` environment variables.
- Failures before the denoising starts (unreadable input file) do not stop a pair worker: rank 1 has not been told
  about the job yet. Legacy exited after any failed pair job. After a fatal job error the exit comes 2 s later
  (runtime default) instead of 10 s.
- Solo-mode failures other than OOM / NaN are reported as `internal` with `<Type>: <text>` (legacy: the bare text).
- When the LoRA folder is not reachable but both `*-lightning-fp8.safetensors` cache files exist, the worker still
  loads them (legacy looked for `*-base-fp8` files then and tried to rebuild). The LoRA is only needed for the build.
- The encode-cache temp file carries the pid (two processes can no longer clobber one `.tmp`).
- Stage-time log off by default (see above). `/health` no longer imports torch.
- `VIDEO_WEIGHT_STORAGE=fp16` never worked in the legacy code either (no build path); it now fails with a clear
  message when the file is missing.

## Environment notes

See `installer_notes` in `manifest.json`. In short: ~55 GB of unswappable host RAM per loaded worker (2 x 16.8 GB
experts in `/dev/shm` + 21.7 GB fp32 text encoder), one video worker per host, `MemAvailable >= 62000` MiB before a
start, `/dev/shm` >= 34 GB free, GPUs 2 then 1 only, kill by process group, and check with `nvidia-smi` that both GPUs
are free after the process is gone.

## Four GPUs

`CUDA_VISIBLE_DEVICES` with four ids starts four ranks: rank 0 (this process) starts ranks 1, 2 and 3
(`--rank <n> --rank-rdv <file> --rank-gpus <a,b,c,d> --rank-tag <pid>`), each on its own GPU, and every denoising
step is split over all four (`ContextParallelConfig(ulysses_degree=4)`, the plan of `_cp_plan`). Three ids run as a
pair; `VIDEO_MAX_RANKS` caps the count. Not yet measured on GPUs: see docs/RECAST.md, "Checks on the GPUs".

- **The pair is unchanged**: same messages in the same order, same settings (`workers/video/tests/test_ranks.py`
  pins that down).
- **Page-locking** the staged experts stays strictly one rank after the other: rank r locks after ranks 0..r-1 and
  then announces its own lock (`pin_gate` / `pin_done`).
- **Token counts.** Equal shards need the patch tokens to divide by the rank count. Every size does for two ranks.
  For four, 720x544 and 544x720 with an odd number of latent frames (5 s without a reference picture, for one) do
  not: for such a job every rank switches the shared config to diffusers' `ulysses_anything` path (uneven shards),
  and back for the next job. `VIDEO_CP_UNEVEN`: `auto` (default), `refuse` (fail such jobs with a clear message),
  `always` (four ranks always use the uneven path).
- `VIDEO_CP_MODE`: `ulysses` (default, what the pair uses), `ring`, or `hybrid` (ring 2 x ulysses 2): for
  experiments; only `ulysses` has been run on this hardware, and only on a pair.
- `/health.details`: `world` 4, `mode` `"4 GPUs"`, `rank_pids`. Host RAM is the pair's (the experts are shared in
  `/dev/shm`) plus one CUDA context per extra rank.

## Op `recast` (docs/RECAST.md)

One piece (17..81 frames, 4k+1) of a character swap. Spec: `frames_dir`, `pose_dir`, `mask_dir` (folders of
`<index:05d>.png`: the source frames at the job's size, the pose pictures and person masks of the cutout worker's
`video_prep`), `start`, `num_frames`, `width`, `height`, `references` (up to 4, `{image, role}`), `carry` (the
previous piece's `tail/<n>.png`, kept as frames 0..n-1), `tail` (how many last frames to save lossless),
`background` (`keep` | `new`), `mask_grow`, `prompt`, `negative_prompt`, `quality` / `steps`, `guidance`,
`conditioning_scale`, `seed`. `recast_inputs.compose` writes the control video and mask VACE reads into
`inputs/control/` and `inputs/mask/` (source outside the grown mask, pose skeleton inside; carried frames kept
whole), `build_inputs` loads them (`job["control"]`). Outputs: `video.mp4`, `poster.jpg`, `last.png`,
`tail/<n>.png`, `inputs/reference-<i>-<role>.png`. Metadata: `mode: "recast"`, `start`, `carried`, `background`,
`masked_fraction`, `tail`, `ai_generated: true` and the usual numbers.

## Continuing a clip (docs/VIDEO-EXTEND.md)

The server's "Extend this clip" needs nothing new from this worker. It sends an ordinary `generate` job whose
keyframes are the end of an earlier clip: its `last.png` at position 0, or (smooth mode) its last 2 to 5 frames at
positions `i / (num_frames - 1)`, which `frame_index` maps to frames 0, 1, ... exactly. `build_inputs` keeps every
keyframe frame (mask 0) and generates the others, so the new clip carries on from those frames. Tests:
`workers/.venv/bin/python -m pytest workers/video/tests` (the `build_inputs` test needs Pillow).
