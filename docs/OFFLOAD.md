# Split mode: VRAM, RAM and disk for mixture-of-experts models

A mixture-of-experts (MoE) model such as **Qwen4-35B-A3B** is big on disk (36 GB for UD-Q4_K_XL) but uses only a few of
its experts for each token (about 3B of 35B parameters). Split mode puts the parts every token needs on the GPU and
lets the rest live where it fits best, so the model runs fast in a small slice of VRAM.

| Where | What |
|---|---|
| GPU | Attention, norms, shared experts, the output head, the KV cache and compute buffers (always); an **expert cache** (`--moe-cache-mib`) holding the experts in use right now; then the experts of the last layers while the model's `vram_mb` lasts |
| RAM | The experts of the first `--n-cpu-moe` layers, read into memory (`--load-mode none`) when free RAM holds them. Fastest place after the GPU |
| Disk | The same experts memory-mapped from the file (`--load-mode mmap`) when RAM is short: the kernel reads them from the SSD and keeps what it can in its page cache |
| Disk, always | Per-layer embedding tables (Qwen 4's n-gram "engram", the `-00002-of-00002` part, 11.5 GB) are read one row at a time (`--lazy-mode on`, `-ot per_layer_token_embd=CPU`) |

## Turning it on

```json
{
  "id": "qwen4-35b-a3b",
  "type": "llama-server",
  "gguf": "/ssd/models/llm/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf",
  "draft": { "model": "/ssd/models/llm/mtp-Qwen4-35B-A3B-Q8_0.gguf", "spec_type": "draft-mtp" },
  "home": [1],
  "vram_mb": 12288,
  "offload": { "enabled": true },
  "backup_dir": "/mnt/hdd/moonpie-model-backup"
}
```

`vram_mb` is the dial: it is both what the GPU pool reserves for the model and the budget split mode plans in. A
bigger budget keeps more experts on the GPU and makes the model faster; a smaller one leaves room for other models on
the card. When every expert fits, the model simply loads whole on the GPU.

Every setting under `offload` defaults to `auto`:

| Setting | Default | Meaning |
|---|---|---|
| `cpu_moe_layers` | `auto` | `--n-cpu-moe N`; auto keeps as few layers off the GPU as `vram_mb` allows |
| `expert_cache_mb` | `auto` | `--moe-cache-mib`; auto = half the VRAM left after the always-on parts, at most 8192 |
| `placement` | `auto` | `ram`, `disk`, or auto: RAM when free RAM minus `ram_floor_mb` holds the off-GPU experts |
| `ram_floor_mb` | 8192 | RAM kept free for everything else when choosing |
| `lazy_tables` | true | Per-layer tables stay on the disk |

Flags you put in `extra_args` yourself (`--n-cpu-moe`, `--moe-cache-mib`, `--load-mode`, `--lazy-mode`, an `-ot` for
`per_layer_token_embd`) win over the plan's.

## What happens at each load

1. If `backup_dir` is set and a model file is missing from its own path, it is copied back from the backup first.
2. Moon-Pie reads the GGUF's tensor list (all split parts), adds up the experts of each layer, estimates the KV cache
   and compute buffers, and reads the free RAM (`MemAvailable`).
3. It plans as above and starts llama-server with the flags. The plan is logged (`split mode plan`) and shown on the
   replica (`GET /api/pool` replicas, field `offload`).
4. After the model is up, any file the backup lacks (or whose size differs) is copied to `backup_dir` in the
   background, one file at a time across all models, through a `.partial` file.

A warning is logged when the experts or tables would be read from a spinning disk: keep the model on an SSD and only
the backup on the HDD.

## Needs

A llama.cpp build with `--n-cpu-moe`, `--moe-cache-mib`, `--load-mode` and `--lazy-mode` (b13024 or later is reported
to work). On an older build set `expert_cache_mb: 0` and `lazy_tables: false`, or turn split mode off.

## Measured by others (Qwen4-35B-A3B UD-Q4_K_XL)

These are other people's numbers, not Moon-Pie's: about 46 tokens/s generation on a 16 GB card with 16 GB of DDR4 and
`--n-cpu-moe 25` plus an expert cache; the expert cache is reported to add 40 to 60 % over experts in RAM alone, and the
MTP draft 1.2 to 1.35 times. Measure your own with the model test after the first load.
