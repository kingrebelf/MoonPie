# Moon-Pie model workers

One Python process per loaded generator model. The TypeScript server (`apps/server`) owns auth, the queue, storage,
the GPU scheduler and every public route; a worker only loads one model on the GPU it was started on, runs the jobs
it is handed and reports progress. The contract is `PROTOCOL.md`.

```
PROTOCOL.md            the wire contract (routes, events, errors, cancellation, two-GPU replicas, manifest fields)
common/moonpie_worker  the runtime every worker uses (protocol server, Worker base class, JobContext, host-safety helpers)
common/tests           protocol conformance tests (pytest, GPU-free)
dev/fake_worker.py     a worker without a model: configurable load time, job duration, failures, fake output files
dev/run_job.py         reference client: start a worker, load, run one job, print events, verify outputs, stop
image/                 FLUX.2 Klein 4B text-to-image and reference editing
cutout/                BiRefNet background removal; op video_prep: per-frame person mask and DWPose pose picture (recast)
3d/                    TRELLIS.2 image-to-3D (worker.py: generate, bake, Pixal3D) + CPU post-processing (post_worker.py)
sound/                 MOSS-SoundEffect v2.0, plus CPU export/clip/peaks for every sound master
sound-sa3/             Stable Audio 3 small-sfx
video/                 Wan 2.2 VACE-Fun A14B + Lightning, one GPU, a context-parallel pair or four; op recast (docs/RECAST.md)
video-animate/         Wan 2.2 Animate 14B, a second Recast engine: prepared, not yet run on a GPU
avatar/                MuseTalk face worker (prepare, speak) + LivePortrait motion subprocess
voice/                 Kokoro / Chatterbox text-to-speech and faster-whisper speech-to-text
music-voice/           Seed-VC singing voice swap: htdemucs_ft separation, Seed-VC 44.1 kHz conversion, remix (GPL-3.0 code)
render/                Blender 4.2 + Cycles in a bubblewrap sandbox: op scene (open / build and pack a scene), op render (frames or a strip on one GPU) (docs/RENDER.md)
train/                 Training studio: Unsloth fine-tuning (SFT, CPT, DPO, ORPO, SimPO, KTO, GRPO, distillation, pretraining), GGUF export, datasets
```

Each worker folder has `worker.py` (entry), `manifest.json` (machine-readable: env, weights, VRAM/RAM needs, job
schema, outputs), `README.md` (ported-from map, ops, differences) and `requirements*.txt` / `environment*.yml`
(the pinned packages of the existing environment the worker runs in).

## Path roots

A manifest never names a directory of one particular machine. Paths outside the checkout start with a named root:

| Root | What lives there | Default |
|---|---|---|
| `${MOONPIE_RUNTIME}` | Worker environments (`envs/`), source trees (`src/`), local weights (`models/`), tools (`tools/`) | `$MOONPIE_HOME/runtime` |
| `${MOONPIE_HF_HOME}` | The Hugging Face cache the workers load from | `$MOONPIE_HOME/models/hf` |
| `${MOONPIE_TORCH_HOME}` | torch.hub cache (avatar face detector) | `~/.cache/torch` |
| `${MOONPIE_VIDEO_SOURCE}` | fp16 originals of the video model, read once to build the fp8 cache | `${MOONPIE_RUNTIME}/models/video-source` |
| `${MOONPIE_IMAGE_TORCH_SITE}` | site-packages holding torch for the image worker | the image environment's own |
| `${MOONPIE_VOICE_ENVS}` | Environments of the extra speech engines (`voice-cosyvoice`, `voice-indextts`) | `${MOONPIE_RUNTIME}/envs` |
| `${MOONPIE_VOICE_MODELS}` | Their source trees and weights (`cosyvoice/`, `indextts2/`) | `${MOONPIE_RUNTIME}/models/voice` |
| `${MOONPIE_MUSIC_ENVS}` | Environments of the song generators (`music-ace`, `music-levo`) | `${MOONPIE_RUNTIME}/envs` |
| `${MOONPIE_MUSIC_MODELS}` | Their weights (`ace-step/checkpoints/`, `levo2/`) | `${MOONPIE_RUNTIME}/models/music` |
| `${MOONPIE_TRAIN_ENVS}` | Environment of the training worker (`train`) | `${MOONPIE_RUNTIME}/envs` |
| `${MOONPIE_TRAIN_MODELS}` | Its Hugging Face cache (`hf/`, bases and datasets are downloaded here) and the Unsloth compile cache | `${MOONPIE_RUNTIME}/models/train` |
| `${MOONPIE_AVATAR_ENVS}` | Environment of the Avatar studio worker (`avatar-video`) | `${MOONPIE_RUNTIME}/envs` |
| `${MOONPIE_AVATAR_MODELS}` | Its weights (LatentSync 1.6, Wan 2.1 I2V 14B fp8, InfiniteTalk, GFPGAN, Real-ESRGAN; about 60 GB) | `${MOONPIE_RUNTIME}/models/avatar-studio` |
| `${MOONPIE_AVATAR_SRC}` | Its source trees (`LatentSync/`, `InfiniteTalk/`) | `${MOONPIE_RUNTIME}/src` |
| `${MOONPIE_OPENJEV_HOME}` | Checkout of OpenJev with its `.venv` (the `openjev` service worker) | `${MOONPIE_RUNTIME}/src/openjev` |
| `${MOONPIE_OPENJEV_HF_HOME}` | The Hugging Face cache OpenJev reads its encoder from | `${MOONPIE_HF_HOME}` |

The server resolves each root from, first match wins: `pool.paths.<ROOT>` in `config.json`, the environment variable
`<ROOT>`, `workers/paths.local.json` (gitignored; `paths.example.json` shows the shape), then the default. It passes
the resolved roots to every worker in its environment, and `moonpie_worker/paths.py` resolves the same way when a
worker is started by hand. An install that already has environments and weights somewhere (for example under
`/srv/ai`) points at them with `workers/paths.local.json` or `pool.paths`; nothing in the manifests changes. The
installer writes explicit `pool.models.<id>.spawn` paths for a new layout (installer/README.md, "The catalogue").
Requirement files that install local source trees use `file://${MOONPIE_RUNTIME}/src/...`, which pip and uv expand.

## Running

```
# tests (plain Python 3.11 venv with starlette, uvicorn, httpx, pytest)
workers/.venv/bin/python -m pytest workers/common/tests -q

# static check of a worker under its own interpreter
CUDA_VISIBLE_DEVICES=1 $MOONPIE_RUNTIME/envs/sfx/bin/python workers/sound/worker.py --self-check

# one real job (spawn env, interpreter and cwd come from the manifest)
python3 workers/dev/run_job.py --worker workers/cutout --gpu 1 --port 9451 --op cutout \
    --input-dir /some/dir --job '{"image": {"path": "photo.png"}}'
```

## Rules a worker follows

- Loopback only, token on every route but `/health`, no model work at import time, heavy imports inside `load()`.
- Limits and defaults live in `manifest.json` `ops[op].job_schema`; the worker validates with that same schema.
- Outputs go into the job's `output_dir` under fixed names; nothing else is written (exceptions are documented in the
  worker README: the video blank-guide encode cache, avatar look folders).
- Host safety (`common/moonpie_worker/sysutil.py`): pinned weights only in private anonymous `MADV_DONTFORK` mappings
  registered with `cudaHostRegister`, `oom_score_adj` raised where host RAM is at risk, `/dev/shm` staging files
  removed at load and after a failed load, `os._exit` where teardown is slow.
