# workers `avatar-video` and `avatar-prep`: the Avatar studio

Talking videos of a person made from their own footage (docs/AVATAR-STUDIO.md is the user guide; the server side is
`apps/server/src/generators/avatar-studio.ts`). Two pool models share this folder's code and one environment:

| Model | Manifest | GPU | Ops |
|---|---|---|---|
| `avatar-prep` | `workers/avatar-prep/manifest.json`, entry `prep_worker.py` | none (`gpus_per_replica: 0`) | `analyze`, `prepare_profile` |
| `avatar-video` | `workers/avatar-video/manifest.json`, entry `worker.py` | one V100 32 GB | `render` (default), `train` |

```
worker.py                   AvatarVideoWorker: ops, path confinement, engine residency, error mapping
prep_worker.py              AvatarPrepWorker: the CPU ops in their own process
av_lib/quality.py           per-frame measurements (MediaPipe Face Mesh + Hands, OpenCV) and the checks people see
av_lib/plan.py              footage segments, the driving timeline of a render, long-audio chunks (pure, tested)
av_lib/media.py             ffmpeg / OpenCV: probe, normalise, silences, timeline video, mux, join
av_lib/lipsync.py           LatentSync 1.6 engine (instant and trained modes)
av_lib/talk.py              InfiniteTalk engine (Wan 2.1 I2V 14B, fp8 weights, xFormers attention) for V100
av_lib/enhance.py           background (BiRefNet), face restoration (GFPGAN), upscaling (Real-ESRGAN), size, fps
av_lib/train_lipsync.py     per-person LatentSync fine-tune
tests/                      GPU-free tests of plan and quality
```

## Environment and weights

| What | Where (example) |
|---|---|
| Python env `${MOONPIE_AVATAR_ENVS}/avatar-studio` | `/srv/ai/envs/avatar-studio`: Python 3.10.22, torch 2.5.1 (cu124 wheels from PyPI, sm_70 kernels included), xformers 0.0.28.post3, diffusers 0.32.2, transformers 4.49.0, mediapipe 0.10.11, insightface 0.7.3, onnxruntime-gpu 1.21.0, gfpgan 1.3.8, realesrgan 0.3.0, basicsr 1.4.2 (`requirements.txt`) |
| Sources `${MOONPIE_AVATAR_SRC}` | `/srv/ai/src/LatentSync` (a229c39), `.../InfiniteTalk` (50aa0a9); not installed, put on `sys.path` |
| Weights `${MOONPIE_AVATAR_MODELS}` | `/srv/ai/models/avatar-studio` (about 52 GB): `LatentSync-1.6/` (+ `auxiliary/models/buffalo_l`), `wan-comfy/` (Wan 2.1 I2V 14B 480p fp8, 16.4 GB), `Wan2.1-I2V-14B-480P/` (T5, CLIP, VAE, tokenizers: no DiT shards), `InfiniteTalk/single/`, `chinese-wav2vec2-base/`, `loras/` (lightx2v), `enhance/` (GFPGAN, Real-ESRGAN, facexlib detector and parser), `cache/` (the merged fp8 InfiniteTalk DiT, written on first load) |
| BiRefNet | the cutout worker's, read from `${MOONPIE_HF_HOME}` at the pinned revision |

The roots are new: the server's `worker-paths.ts`, `installer/src/worker-paths.ts` and `moonpie_worker/paths.py` carry
them; a deployment adds them to `workers/paths.local.json`:

```json
"MOONPIE_AVATAR_ENVS": "/srv/ai/envs",
"MOONPIE_AVATAR_MODELS": "/srv/ai/models/avatar-studio",
"MOONPIE_AVATAR_SRC": "/srv/ai/src"
```

and enables the two models in `config.json` (`pool.models`):

```json
"avatar-video": { "enabled": true, "eligible": [3, 2, 1] },
"avatar-prep": { "enabled": true }
```

Install notes: basicsr 1.4.2 needs `--no-build-isolation` (its build imports torch) and imports
`torchvision.transforms.functional_tensor`, gone since torchvision 0.17: `av_lib/enhance.py` puts a shim in place
before GFPGAN / Real-ESRGAN load. LatentSync opens `checkpoints/` and `configs/` relative to the working directory: the
worker links `<src>/LatentSync/checkpoints` to the weights and changes into the source tree. On this host IPv6 to the
package indexes times out and downloads must be capped (4.5 MB/s, a few connections); see the session notes.

## V100 (sm 7.0): what had to change

- **LatentSync** only turns fp16 on for sm 8.0+ in its own script; the pipeline is called with fp16 here. Attention is
  PyTorch SDPA (memory-efficient kernel). DeepCache on (`cache_interval` 3).
- **InfiniteTalk** calls FlashAttention 2 directly and defaults to bf16. `av_lib/talk.py` builds the pipeline itself:
  `flash_attention` replaced by xFormers' memory-efficient attention (key padding per sample), params fp16, T5-XXL on
  the CPU in fp32 (fp16 overflows) with its outputs cached per prompt, the DiT's Linear weights kept on the GPU in fp8
  (e4m3) and cast to fp16 per layer (as the video worker does), the lightx2v step-distillation LoRA merged before the
  cast (4 to 8 steps, text guidance off, audio guidance on). The merged fp8 state is cached (`cache/`).

## Ops

### `analyze` (avatar-prep)

`{file: {path}, still?, step?: talk|gestures|turns|expressions|idle, framing?: head|half_body, max_seconds?}` →
`report.json` and metadata `{verdict, checks[], stats, step}`. Checks: resolution (1080p good, 720p usable), frame
rate, one face in view, face size (share of the frame height, by framing), face detail (pixels), lighting (face
brightness), even light (left/right), contrast, sharpness (Laplacian variance of the face at 256 px: 12+ good, under 7
blurry), sound (mean volume), talking (mouth movement), head turns (yaw range), gestures (hand movement relative to the
face, MediaPipe Hands: resting about 2.5, talking with hands about 8), calm. Every check that is not good has a tip.
Calibration clips: LatentSync's demo videos, one blurred with `gblur=sigma=2.5`.

### `prepare_profile` (avatar-prep)

`{profile_dir, clips: [{id, path, step?, still?}], max_side?, force?}`. Writes `<profile_dir>/prepared/`:
`clips/<id>.mp4` (25 fps, long side 1920, CRF 14), `idle.mp4` (the calmest, most frontal 3 s, forward then backward),
`poster.jpg`, `portrait.png` (the sharpest frame of the idle stretch), `profile.json` (`v` 1: per clip the face box,
frame count, sound, and its 3 s segments scored `energy` (hands), `head`, `frontal`, `talk`, `sharp` with a `kind`).
Clips already prepared at the same size are kept.

### `render` (avatar-video, default)

See the job schema in `manifest.json` and docs/API.md "Avatar studio". Order of work:

1. speech → 16 kHz mono WAV;
2. the driving video (`lipsync`, and `talk` from footage): `plan.driving_timeline` picks segments whose scores match
   `gesture`, `head_motion`, `eye_contact` (seeded, top 4 by score, weighted), plays each forward then backward and
   cross-fades 6 frames where one segment hands over to another, cropped to the framing; exactly as long as the speech;
3. `lipsync`: LatentSync over chunks of about 30 s cut at pauses (`plan.audio_chunks`), joined; optional trained
   U-Net weights (`lipsync_weights`). `talk`: InfiniteTalk streaming windows of 81 frames, 9 frames of motion carried
   over (the smooth join of long videos), each window starting from the matching footage frame (or the portrait);
4. finishing (`enhance.process`): crop to the asked aspect, GFPGAN blended by `face_strength`, Real-ESRGAN x2 when the
   frame is smaller than the output, Lanczos to size, background matte (BiRefNet, mask smoothed 0.6/0.4 over time),
   H.264 CRF 16 + AAC, frame rate conversion.

Outputs `video.mp4`, `poster.jpg`; metadata with `render_seconds`, `seconds_per_video_second`, `peak_vram_mb`, stage
`timings` and the engine's own figures.

### `train` (avatar-video)

`{profile_dir, steps, lr, pixel_loss, max_pieces, seed, keep_dataset}`. Aligns every frame of the profile's clips with
sound to 512 px faces (LatentSync's own alignment), 5 s pieces (overlapping by half when there is under 5 minutes),
then fine-tunes the U-Net's `attentions.` and `motion_modules.` (LatentSync stage 2): fp32 master weights, fp16
autocast, GradScaler, gradient checkpointing, AdamW. Loss: noise MSE + 0.1 LPIPS on the decoded lower face + 0.05
SyncNet off (it needs all 16 frames decoded, more than 32 GB). Only the spatial attention layers are trained (258 M parameters; with the temporal layers too it does not fit). Writes `lipsync.safetensors` (only the trained tensors, fp16) and `metrics.jsonl`.

## Measurements

See docs/AVATAR-STUDIO.md, "Speed and memory".

## Licences

LatentSync, InfiniteTalk, Wan 2.1, the lightx2v LoRA, GFPGAN: Apache-2.0. Real-ESRGAN: BSD-3. BiRefNet, wav2vec2
(TencentGameMate): MIT. **InsightFace buffalo_l** (LatentSync's face detector and landmarks) is for non-commercial
research only: the instant and trained modes inherit that until the detector is swapped; the generative mode does not
use it. CodeFormer (better restoration) was left out for its non-commercial licence.
