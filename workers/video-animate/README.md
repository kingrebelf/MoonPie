# video-animate worker: Wan 2.2 Animate 14B (prepared, not yet run on a GPU)

A second engine for Recast (docs/RECAST.md): the person in a video is replaced by the character of one picture
(`mode: replace`), or the character is animated alone (`mode: animate`). Used only when `generators.recast.engine`
is `animate` and `pool.models.video-animate` exists.

**Status, 2 December 2026:** written against diffusers 0.42.1's `WanAnimatePipeline` as read from its source, with
the recipe of the VACE worker next door (weights stored fp8 and computed fp16, one big model on the card at a time
through `video_engine.Resident`). Its inputs are tested on a CPU (`tests/`); the config of the downloaded weights
builds the 17.3 B parameter transformer on a CPU. **It has never been loaded or run on a GPU.** Do the three steps of
docs/RECAST.md, "Wan 2.2 Animate", before offering it.

```
MOONPIE_WORKER_TOKEN=... CUDA_VISIBLE_DEVICES=2 $MOONPIE_RUNTIME/envs/video/bin/python workers/video-animate/worker.py --port <p> [--load]
CUDA_VISIBLE_DEVICES=2 $MOONPIE_RUNTIME/envs/video/bin/python workers/video-animate/worker.py --self-check
workers/video-animate/fetch-weights.sh <dest dir> [KiB/s, default 5000] [connections 1|2]
```

| File | What |
|---|---|
| `worker.py` | `AnimateWorker`: load (fp8 cache build on first load), op `recast`, health, self-check |
| `animate_inputs.py` | The pipeline's four frame lists from a recast's folders: pose, face, background (person blacked out), mask |
| `manifest.json` | Env (the video worker's), weights with sha256, needs (estimates), the op's schema |
| `fetch-weights.sh` | Rate-limited, resumable, sha256-checked download of the weights |

- One GPU (diffusers has no context-parallel plan for this transformer). `unload_exits`, `hard_exit` as the video
  worker: page-locked weights are only released by ending the process.
- Text encoder, tokenizer and VAE come from the VACE runtime set (`VIDEO_MODEL_DIR`): the files are identical.
  `VIDEO_ANIMATE_SOURCE_DIR` holds the Animate repo, `VIDEO_ANIMATE_FP8_CACHE` the fp8 transformer the first load
  writes (17.6 GB; reads 72 GB of fp32 shards once, about 35 GB of RAM).
- Op `recast`: `frames_dir`, `pose_dir`, `face_dir`, `mask_dir` (folders of `<index:05d>.png` from the server and the
  cutout worker's `video_prep` with `face_crops`), `count`, `width`, `height`, `reference` (one picture), `mode`,
  `mask_grow`, `segment_frames` (77), `carry_frames` (1 or 5), `steps` (default 20), `guidance`, `seed`, `prompt`.
  The pipeline cuts the video into segments itself. Outputs `video.mp4`, `poster.jpg`, `last.png`.
- No fused 4-step LoRA: expect several times the VACE worker's time per second of video. Not measured.

Tests: `CUDA_VISIBLE_DEVICES= $MOONPIE_RUNTIME/envs/video/bin/python -m pytest workers/video-animate/tests` (pytest
is not in that env: add `workers/.venv`'s site-packages to `sys.path`).
