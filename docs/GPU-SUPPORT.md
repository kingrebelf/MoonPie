# GPU support: NVIDIA, AMD and Intel cards

Moon-Pie was built on NVIDIA V100s, but it runs on any card a GPU engine supports. The installer reads the cards,
picks a path for each kind of model, offers NInfer where it fits, and switches off what no card can run. After a card
swap, **Settings → Hardware → Re-scan** does it again.

## What runs where

| Card | Chat models (llama.cpp) | Images | 3D, video, voice, sound, cutout (PyTorch workers) | NInfer |
|---|---|---|---|---|
| NVIDIA, compute 7.0 and newer (V100, RTX 20 / 30 / 40 / 50, A-series) | CUDA build | FLUX.2 (PyTorch), or stable-diffusion.cpp on cards under 12 GB | yes | V100 (32 GB), RTX 3090 / 4090, RTX 5090 (see below) |
| NVIDIA, compute 5.0 to 6.1 (GTX 900 / 10 series) | CUDA build | stable-diffusion.cpp (CUDA) | no: the shipped PyTorch wheels need 7.0 | no |
| NVIDIA older than compute 5.0 | Vulkan build | stable-diffusion.cpp (Vulkan) | no | no |
| AMD RX 6000 / 7000 / 9000, Instinct, with ROCm | ROCm (HIP) build | stable-diffusion.cpp (ROCm) | the workers marked ROCm-ready only | no |
| AMD without ROCm, or ROCm dropped it (**RX 400 / 500 such as the RX 580**, Vega, RX 5000) | Vulkan build | stable-diffusion.cpp (Vulkan) | no | no |
| Intel Arc (A / B series) | Vulkan build | stable-diffusion.cpp (Vulkan) | no | no |
| Graphics built into the CPU (APUs, Intel UHD) | not used | not used | not used | no |
| Cards of more than one maker in one machine | one Vulkan build for all of them | per card, as above | on the cards that can run them | on the cards it builds for |

ROCm supports gfx908, gfx90a, gfx942, gfx950, gfx1030, gfx1100 to gfx1102, gfx1151, gfx1200 and gfx1201 officially.
gfx1031 to gfx1036 (RX 6700 to 6500) run with `HSA_OVERRIDE_GFX_VERSION=10.3.0`, gfx1103 and gfx1150 with `11.0.0`;
Moon-Pie sets it for them. Everything older uses Vulkan, which works on every Radeon from the RX 400 series on.

Speeds to expect on an RX 580 (8 GB, Vulkan): a 4B chat model at about 35 tokens per second, an 8B Q4 at about 20;
FLUX.2 Klein 4B images (Q4, 4 steps, 1024×1024) take one to two minutes.

## The installer

`./install.sh` reads the cards (nvidia-smi, `/sys/class/drm`, lspci) and installs llama.cpp to match:

- NVIDIA only, with the CUDA toolkit: built from source with CUDA (as before).
- AMD only, ROCm installed (`hipcc`, `rocminfo`) and every card supported: built from source with HIP for the
  targets `rocminfo` lists.
- Anything else with a GPU: the official Vulkan prebuilt; on Ubuntu/Debian it offers `mesa-vulkan-drivers` (RADV,
  ANV) and `libvulkan1` when they are missing.

The wizard (step 2) shows each card with its maker, family and what it can run, and which llama.cpp build fits.
Step 3 then:

- offers the NInfer model first on a card NInfer builds for, and makes it the default chat model when chosen (the
  llama.cpp copy of the same model becomes optional);
- suggests only the generator models a card here can run. On cards that cannot run FLUX.2 (any AMD or Intel card, an
  NVIDIA card under 12 GB) it suggests **image-vulkan** instead: FLUX.2 Klein 4B through stable-diffusion.cpp, about
  5.3 GB of downloads, serving the same image routes;
- writes the scan to `<data>/state/hardware.json`. A model you choose that no card can run is written disabled and
  listed there with the reason.

Before the services start, the installer builds what the answers need, each after a yes: NInfer
(`scripts/install-ninfer.sh`, 20 to 60 minutes) and stable-diffusion.cpp's `sd-cli` (`scripts/install-sdcpp.sh
--backend vulkan|rocm|cuda`, about 10 minutes; Vulkan needs `glslc` and `libvulkan-dev`).

## The server

With `state/hardware.json` present the GPU pool:

- reads AMD cards' VRAM from sysfs (`mem_info_vram_total`, `mem_info_vram_used`) and Intel cards' size from the scan,
  next to `nvidia-smi` for NVIDIA;
- points each process at its card the way its engine expects: `CUDA_VISIBLE_DEVICES` for NVIDIA (empty on an AMD-only
  process, so CUDA code sees nothing), `HIP_VISIBLE_DEVICES` and `HSA_OVERRIDE_GFX_VERSION` for ROCm,
  `GGML_VK_VISIBLE_DEVICES` for llama.cpp's and stable-diffusion.cpp's Vulkan builds;
- registers each model only on the cards it can use: a worker's `gpu_support` (below) against each card, a chat model
  against the installed llama.cpp build, an NInfer model against the installed NInfer flavour. A model with no card
  left is **switched off**: its requests are refused at once with the reason, and Settings → Hardware lists it.

Without the file (an install from before it existed) nothing changes: NVIDIA cards through `nvidia-smi`, every model
on every card.

## Settings → Hardware

- **Re-scan** reads the cards again (read-only probes, nothing loads), saves `state/hardware.json` and re-registers the
  models. A model whose card is gone is switched off; one a new card can run comes back by itself. When the new cards
  want another llama.cpp build, the page says so: run `./install.sh` again.
- **Enable anyway** registers a switched-off model on every card (`pool.hardware.force_enabled`), for a card the rules
  do not know yet. If its engine really cannot use the card, its loads fail and it is marked unhealthy as usual.
- `pool.hardware.auto_disable: false` ignores the scan entirely.

API: `GET /api/hardware`, `POST /api/hardware/rescan`, `POST /api/hardware/models/{id}/force` with `{"enabled": true}`.

## `gpu_support` in a worker manifest

```json
"gpu_support": { "backends": ["cuda"], "min_compute_capability": "7.0", "max_compute_capability": "9.0", "vulkan": false }
```

- `backends`: `cuda`, `rocm` (PyTorch's ROCm build), or both.
- `min_compute_capability` / `max_compute_capability`: NVIDIA limits. Workers pinned to PyTorch wheels older than
  cu128 have no Blackwell (`sm_120`) kernels, so they say `"9.0"`.
- `rocm_gfx`: AMD architectures the worker is known to run on (empty: any ROCm-supported card).
- `vulkan: true`: runs on any discrete card through Vulkan (the stable-diffusion.cpp worker).
- No `gpu_support`: CUDA, compute 7.0 and newer.

A worker whose engine checks for CUDA at start-up can skip that check with `"self_check": {"cuda": false}`.

## NInfer flavours

| Flavour | Cards | Source (pinned) | CUDA | Models with a ready artifact |
|---|---|---|---|---|
| `volta` | V100 / V100S 32 GB | drcain1/ninfer-volta | 12.8 or 12.9 | Qwen4-35B-A3B (tested here: 188 to 196 tokens/s, 255 for four chats) |
| `ampere` | RTX 3090 / 4090, A-series (compute 8.0 / 8.6 / 8.9), 22 GB+ | Don-Chad/ninfer-3090 | 12.8+ | none in the catalogue yet (it runs Qwen3.8-27B and Qwen3.6 models; add one by hand, see [NINFER.md](NINFER.md)) |
| `blackwell` | RTX 5090 (compute 12.0), 30 GB+ | Neroued/ninfer | 13.x | Qwen4-35B-A3B (upstream's own numbers; not tested here) |
