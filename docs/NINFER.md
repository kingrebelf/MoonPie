# NInfer: a faster engine for a few models on V100, RTX 3090 / 4090 and RTX 5090

Moon-Pie runs language models with llama.cpp by default. For a handful of model families it can run them with
**NInfer** instead: native C++/CUDA with hand-written kernels for the Tesla V100 (`sm_70`), from the
[ninfer-volta](https://github.com/drcain1/ninfer-volta) fork of [NInfer](https://github.com/Neroued/ninfer)
(Apache-2.0). On the models it supports it is about 1.7 times faster than llama.cpp before any speculative decoding.

Pick the engine per model with `engine: "ninfer"`. Everything else stays the same: the queue, API keys, usage records,
the GPU pool, scale-out onto idle GPUs, `/v1/chat/completions`, `/v1/messages` and the model list.

## What it does well

| | llama.cpp (today) | NInfer |
|---|---|---|
| Several chats at once | `parallel` slots, each with its own fixed slice of the KV cache | `parallel` chats decoded together in one batch, sharing **one KV pool** |
| Long context | `ctx_per_slot` each (2 × 128k for Qwen 4 on one V100) | up to `ctx_per_slot` per chat from a pool of about 880k FP8 tokens on a 32 GB card, so 4 chats of 262k fit when they share a prefix or are not all long at once; when the pool runs short a chat is paused and resumed, not failed |
| Tool calls | llama.cpp's template parser | NInfer's own parser for Qwen and Inkling tool calls, streamed; `strict` schemas, `tool_choice`, parallel calls |
| Speculative decoding | MTP or a draft GGUF | MTP, DFlash2 (Qwen 4, Qwen3.8 27B), DSpark (Inkling-2-Mini), context lookup; draft length adapts per step |
| Prefix reuse | `--cache-ram` | GPU pool plus an optional pinned host cache |

## What it cannot do

NInfer runs only the model families it has kernels for. On V100 that is **Qwen4-35B-A3B**, **Qwen3.5 / 3.6 / 3.8
27B** and **Inkling-2-Mini**. Each new architecture is weeks of CUDA work, so every other model (DeepSeek, image
captioners, embeddings, ...) stays on llama.cpp.

It reads its own **`.ninfer` artifacts**, not GGUF. Published artifacts:
[Qwen4-35B-A3B-NInfer](https://huggingface.co/neroued/Qwen4-35B-A3B-NInfer) (one 31.9 GiB file, used unchanged on V100)
and [Inkling-2-Mini-NInfer](https://huggingface.co/neroued/Inkling-2-Mini-NInfer). Other fine-tunes of a supported
family can be converted from their Hugging Face BF16 weights with NInfer's `tools.convert` (it needs a CUDA PyTorch).

A model entry with `engine: "ninfer"` cannot use LoRA adapters, split mode (`offload`), a `draft` GGUF, `mmproj`,
`/v1/embeddings`, `split_gpus` or a CPU-only home. Such an entry is listed under problems on the GPU pool page and
not loaded, with the reason.

## Cards

NInfer is CUDA only, one build per card family. The installer offers the one that fits the cards it finds
([GPU-SUPPORT.md](GPU-SUPPORT.md#ninfer-flavours)) and builds it with `scripts/install-ninfer.sh --flavor`:

| `--flavor` | Cards | Source |
|---|---|---|
| `volta` (default) | V100 / V100S 32 GB | [drcain1/ninfer-volta](https://github.com/drcain1/ninfer-volta), tested here |
| `ampere` (`--arch 80`, `86` or `89`) | RTX 3090 / 4090, A-series | [Don-Chad/ninfer-3090](https://github.com/Don-Chad/ninfer-3090), not tested here |
| `blackwell` | RTX 5090 | [Neroued/ninfer](https://github.com/Neroued/ninfer), not tested here |

Every model family and artifact named below is for the V100 build; the other flavours list their own in their
repositories.

## Install

1. Build ninfer-serve (needs CUDA 12.8 or 12.9 next to any newer CUDA, CMake 3.28+, Ninja and a few `-dev`
   packages; the script lists what is missing and never uses sudo):

   ```bash
   scripts/install-ninfer.sh --flavor volta --dest ~/ninfer-volta    # or: --flavor ampere --arch 86 / --flavor blackwell
   ```

2. Set `settings.llm.ninfer_binary` to the path it prints, for example
   `/home/you/ninfer-volta/build/v100-release/apps/ninfer-serve`.
3. Put the artifact on the model SSD, for example `~/moonpie-data/models/llm/ninfer/qwen4_35b_a3b.ninfer`.
4. Allow io_uring (`sysctl kernel.io_uring_disabled=0`, the default on most distributions) if the n-gram table may be
   read from the disk.

## A model entry

Qwen4-35B-A3B on one V100, four chats of up to 256k each, DFlash2:

```json
{
  "id": "qwen4-35b-a3b-ninfer",
  "label": "Qwen4 35B-A3B (NInfer)",
  "type": "llama-server",
  "engine": "ninfer",
  "gguf": "/home/you/moonpie-data/models/llm/ninfer/qwen4_35b_a3b.ninfer",
  "home": [1],
  "parallel": 4,
  "ctx_per_slot": 262144,
  "vram_mb": 31000,
  "host_ram_mb": 11000,
  "ninfer": { "spec": "dflash2", "draft_tokens": 7, "kv_dtype": "fp8", "ple_placement": "auto" }
}
```

- `parallel` is NInfer's `max_concurrency`: the chats decoded together.
- `ctx_per_slot` is NInfer's `max_context`: the most **one** chat may use. The pool they share is whatever VRAM is
  left (`ninfer.context_capacity_mb` to cap it).
- `vram_mb` is what the GPU pool reserves: NInfer takes the whole card on its own, so give it its own GPU.
- `host_ram_mb` should include Qwen 4's 10.7 GiB n-gram table when it lives in RAM (`ple_placement` `auto` or `host`).
- `extra_args` are passed to ninfer-serve after the config file; `--host`, `--port`, `--api-key`, `--config`,
  `--device`, `--model-id` and `--cors` are Moon-Pie's and are dropped.

Every NInfer setting is described on the settings page (`models.llm.*.ninfer.*`).

## How Moon-Pie starts it

For every replica Moon-Pie writes `state/ninfer/<replica>.toml` (folder 0700, file 0600, removed when the replica
stops) and runs `ninfer-serve --config <file>` with `CUDA_VISIBLE_DEVICES` set to the replica's GPU. The file holds the
replica's own random API key, so the key is never on the command line. ninfer-serve listens on `127.0.0.1` only, on a
port from `settings.llm.port_base`. The pool waits for `GET /health` and then checks with `GET /v1/models` that the
process answering knows the key and refuses a wrong one.

## Differences clients may notice

- Token counting for the Decisions API uses Moon-Pie's estimate (NInfer has no `/tokenize`).
  `/v1/messages/count_tokens` is answered by NInfer itself.
- `top_k` above 20 is lowered to 20 (NInfer's widest; llama.cpp clients often send 40), and 0 or less means 20.
- NInfer refuses some llama.cpp-only sampling options with 400: `repetition_penalty` other than 1, `n` other than 1,
  and `logit_bias`. llama.cpp extensions it does not know (`repeat_penalty`, `lora`, ...) are ignored.
- The prompt-cache counts NInfer reports are hidden from clients, as with llama.cpp.
- NInfer looks at no more than 32,768 tokens of pictures in one request and refuses the whole request past that
  ("vision raw patches exceed processor budget"). Long agent runs collect screenshots, so Moon-Pie leaves the oldest
  pictures out (each becomes a one-line note) until the rest fit about 28,000 tokens; the newest picture is always kept.
  A picture costs one token per 32x32 pixel block, at most 16,384, so a 2560x1440 screenshot is 3,600 tokens.

## Checking an install

`scripts/ninfer-check.mjs` runs the checks used to qualify the engine against a running Moon-Pie: the model loads,
one chat, 2 and 4 chats at once, tool calls (OpenAI, streamed, parallel, Anthropic, and while 3 other chats generate),
a needle in 32k, 128k and 240k tokens with a second turn on the 128k one, two 100k chats beside two short ones, and
thinking on and off.

```bash
MOONPIE_URL=http://127.0.0.1:7700 MOONPIE_KEY=mp_... MOONPIE_MODEL=qwen4-35b-a3b-ninfer node scripts/ninfer-check.mjs
```

Give a check name (`concurrent`, `tools`, `long`, ...) to run only that one. The full run takes about half an hour on a
V100, most of it reading the long prompts.
