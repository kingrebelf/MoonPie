# image-sdcpp: images on any GPU through stable-diffusion.cpp

FLUX.2 Klein 4B (Q4_0 GGUF) run by [stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp)'s
`sd-cli`, for cards the PyTorch image worker cannot use: AMD (Vulkan, or ROCm on RX 6000 and newer), Intel Arc, and
NVIDIA cards under 12 GB. It serves the same image routes as `workers/image` (the pool id is `image`), so clients
see no difference except speed: on an RX 580 a 1024×1024 picture in 4 steps takes one to two minutes.

- Install: the wizard offers it as **image-vulkan** where the PyTorch image model cannot run, and builds `sd-cli`
  with `scripts/install-sdcpp.sh --backend vulkan|rocm|cuda` (pinned commit; linked as `<data>/runtime/bin/sd-cli`).
- Files (about 5.3 GB): `leejet/FLUX.2-klein-4B-GGUF` Q4_0, `unsloth/Qwen3-4B-GGUF` Q4_K_M (text encoder),
  `Comfy-Org/Flux-2-Klein-4B` VAE; all pinned with sha256 in `manifest.json`.
- `load_options`: `clip_on_cpu`, `vae_on_cpu` (off), `vae_tiling` (on, for 8 GB cards), `offload_to_cpu`, and
  `extra_args` for other `sd-cli` flags (paths, outputs and server flags are refused).
- One `sd-cli` process per picture; cancelling kills it. Reference images (`-r`) work for edits.

Tests: `python -m pytest workers/image-sdcpp/tests` (a fake `sd-cli`; no GPU needed).

See [docs/GPU-SUPPORT.md](../../docs/GPU-SUPPORT.md).
