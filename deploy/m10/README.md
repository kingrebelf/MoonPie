# Moon-Pie on Tesla M10 servers

This folder holds the server-specific setup for running Moon-Pie on Tesla M10 GPUs. The reference machine is a Dell R730 called "Edge", running Debian 13. It has:

- 2× Tesla M10 boards, which show up as 8 GPUs (Maxwell sm_50, 8 GB each).
- 1× Quadro P400.

nvidia-smi numbers the M10s 0–3 and 5–8, and the P400 4.

The worker adapters live in `workers/image-sdcpp`, `workers/music-acecpp`, `workers/voice-m10` and `workers/video-sdcpp`. Each has a README with its own setup and measured speeds.

## GPU map

| GPU | Job | Engine | Speed |
|---|---|---|---|
| 0 | Images (`image`) | stable-diffusion.cpp: SDXL-Turbo, plus FLUX klein for steps > 4 and edits | ~26 s per 1024 image (rendered at 768) |
| 1 | Music (`music-ace`) | acestep.cpp ace-server, kept loaded | ~43 s per 30 s song |
| 2 | Voice (`voice`) | Kokoro and Chatterbox (`workers/voice`, unchanged); Whisper on the CPU | ~7× faster than real time |
| 3 | Video (`video`) | stable-diffusion.cpp sd-cli, Wan2.1-T2V-1.3B | ~17 min per 2 s clip (480x272, upscaled) |
| 4 | P400 | reserved for OpenJev | — |
| 7 | Cutout (`cutout`) | `workers/cutout` unchanged, env `cutout-m10` (torch 2.14.1 cu126, torchvision 0.29.1) | ~5 s per image, 2.4 GB peak |
| 8 | Sound effects (`sound-sa3`) | `workers/sound-sa3` unchanged, env `sa3-m10`; `sound-post` (CPU export/clip/peaks) in env `sound-post` | ~4 s per 5 s clip, 2.7 GB |
| 5, 7, 8 | Agent fleet and second chat model | Gemma-4 E2B, 3 slots per replica; pinned (`pool.pinned`) so one replica stays loaded on GPU 5 | ~26 tok/s per chat |
| 6 | Chat (default LLM) | Qwen4-35B-A3B UD-Q4_K_XL, experts in RAM (`--cpu-moe`), 2 chats × 128k context, q8_0 KV cache | ~7.9 tok/s alone, ~5.8 each with two chats |

`config.m10.example.json` holds these settings as they run on Edge. Merge its keys into `<moonpie home>/config.json`, then restart Moon-Pie.

## Driver and CUDA

- **Driver.** Use NVIDIA's proprietary 580 driver. It's the last series that supports Maxwell. nvdriver (`nvidia_rs`) supports only V100s.
- **CUDA.** Use CUDA 12.9, installed at `/data/cuda-12.9`. CUDA 13 dropped sm_50.
- **PyTorch.** The last official wheels that support sm_50 are torch 2.14.x cu126.
- **Triton.** Triton and `torch.compile` don't work on Maxwell.

## llama-server

- `build-llama-server-m10.sh` builds Moon-Pie's pinned llama.cpp commit into `/data/llama.cpp/build-m10`, for sm_50 and sm_70.
- `build-llama-master-m10.sh` builds llama.cpp master, which supports Qwen4, into `/data/llama.cpp-master/build`.
- `llama-server-m10` and `llama-server-master-m10` are small wrappers. They set `CUDA_DEVICE_ORDER=PCI_BUS_ID`, then start the matching binary.
  - Moon-Pie gives llama-server `CUDA_VISIBLE_DEVICES=<nvidia-smi index>`, but it doesn't pass `CUDA_DEVICE_ORDER`. Without that, CUDA numbers the cards fastest-first, and the P400 sits between the M10s, so the wrong card would be used.
  - Point `settings.llm.binary`, or a model's `binary`, at a wrapper.
- `llama-server-master-m10` also pins llama-server to NUMA node 0 (`taskset`). With `--cpu-moe` every token reads the
  experts from host RAM, and Edge has two sockets. Threads on both sockets read half the weights over QPI. Results:
  - llama-bench (repeated tokens): 4.7 tok/s on both sockets, 9.7 tok/s on node 0 alone.
  - Real chat requests: about 5–10% faster with the pin. Real chats run at about 5.5–6.5 tok/s; llama-bench overstates MoE
    speed, because a repeated token keeps hitting the same experts.
  - `-t 24` measured slightly faster than 28 in real chats.
- Only the default LLM keeps `min_replicas`. Every other LLM loads on demand and leaves after `idle_ttl_s`. To keep Gemma
  ready next to Qwen4, it is listed in `pool.pinned`.
- Qwen4 settings, measured with real chat requests (Edge, one M10, 2026-12-08):
  - **Quant.** UD-Q4_K_XL is about 30% faster than UD-IQ3_XXS (8.6 vs 6.6 tok/s at short context): this AVX2 Xeon decodes IQ3 experts slowly.
  - **Context.** 2 × 128k needs `kv_cache_type: q8_0`; the f16 cache does not fit. The mmproj (0.9 GB) runs on the CPU (`--no-mmproj-offload`), because on the GPU it leaves under 0.3 GB free.
  - **Load mode.** `-lm none` (the old `--no-mmap`) is about 5% faster.
  - **No gain:**
    - experts back on the GPU (`-ncmoe 29`)
    - `--moe-cache-mib`
    - CPU-only (4.3 tok/s)
    - splitting over two M10s (slower)
  - **Long prompts read at about 40–75 tok/s.** A 25k-token prompt takes about 11 minutes, and generation at that depth drops to about 5 tok/s.
- MTP draft models crash on sm_50 with an illegal memory access, so leave `draft` unset.

## Music: ggml patch for acestep.cpp

Without `ggml-conv2d-maxwell.patch`, ggml picks a very slow conv2d path on pre-Turing NVIDIA cards. The audio decoder then takes 132 s instead of 10 s, and the output is identical either way.

Apply the patch inside acestep.cpp's ggml before building:

```bash
cd /data/acestep.cpp/ggml && git apply /path/to/deploy/m10/ggml-conv2d-maxwell.patch
```

Updating the submodule removes the patch. `workers/music-acecpp --self-check` reports whether the binary is patched.

## Engine builds and models on Edge

- **stable-diffusion.cpp.** Built at `/data/stable-diffusion.cpp` (commit 682da3a, CUDA, sm_50). Image models are in `/data/bench-m10/models/image`; video models are in `/data/bench-m10/models/video`.
- **acestep.cpp.** Built at `/data/acestep.cpp` (commit 973517b, with the patch above). Models are in `/data/bench-m10/models/music-server`.
- **Adapter Python environments.** These live in `/data/moonpie-data/runtime/envs/`:
  - `sdcpp-adapter`, `acecpp-adapter` and `sdcpp-video-adapter` contain only starlette, uvicorn and Pillow. They have no torch.
  - `voice-m10` has torch 2.14.1+cu126.

## Workers turned off on M10s

These are `enabled: false` in the config, so the Studio doesn't offer them and their jobs don't wait in the queue:

| Worker | Why it's off |
|---|---|
| `sound` (MOSS) | Needs 15.5 GB |
| `3d` and `3d-post` (TRELLIS) | Too heavy for these cards, and they depend on V100-era libraries |
| `avatar` | Same as 3d |
| `voice-cosyvoice` | Too slow (CosyVoice runs 2.35× slower than real time) |
| `voice-indextts` | No Maxwell build |
| Decisions (`settings.decisions.enabled`) | Off until OpenJev is set up on the P400 (GPU 4) |

The Studio hides any tab whose engine is off or missing (`apps/web/src/app/studioAvailability.ts`). On Edge that's 3D, Avatar, Train and Decisions.

With MOSS off, a `POST /v1/sounds` request that names no engine now goes to the first installed engine (`kinds.ts`).

Cutout and sound effects share GPUs 7 and 8 with Gemma's extra fleet replicas: about 3.9 GB plus 2.5 GB each, which fits.

## Known limits

- **Video.** Wan2.2-TI2V-5B (Q4_K_M) gives blown-out frames on the M10, so use Wan2.1-1.3B. Image-to-video, extend and recast aren't available.
- **Music.** Songs are capped at 240 s, but the Studio still offers up to 600 s.
- **Faster-whisper.** CTranslate2 has no sm_50 kernels, so speech-to-text runs on the CPU.
- **Other workers.** On Edge, these workers still need environments built for Maxwell: 3d, cutout, sound, sound-sa3, avatar, voice-cosyvoice and voice-indextts.
