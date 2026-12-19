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
| Long context | `ctx_per_slot` each (2 × 128k for Qwen 4 on one V100) | up to `ctx_per_slot` per chat from a pool of about 880k FP8 tokens on a 32 GB card, so 4 chats of 262k fit when they share a prefix or are not all long at once; when the pool runs short a chat is paused and resumed, not failed; one chat of a full 1M with the `k8v4` cache ([below](#one-chat-of-a-million-tokens)) |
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

## One chat of a million tokens

Qwen4-35B-A3B is trained for 1,048,576 tokens, and only 10 of its 40 layers keep a KV cache (2 heads of 256 each),
so a whole million fits on one 32 GB V100 beside the model. It needs the `k8v4` cache (8-bit keys, 4-bit values):
with `fp8` NInfer refuses to start above about 786k ("routed_swiglu CPU: unsupported profile" means its plan did not
fit the card). Make it a second entry on the same artifact, loaded on demand, so the everyday copy keeps its four
chats of 262k:

```json
{
  "id": "qwen4-35b-a3b-1m",
  "label": "Qwen4 35B-A3B 1M context (on demand)",
  "type": "llama-server",
  "engine": "ninfer",
  "gguf": "/home/you/moonpie-data/models/llm/ninfer/qwen4_35b_a3b.ninfer",
  "home": [2],
  "parallel": 1,
  "ctx_per_slot": 1048576,
  "vram_mb": 31000,
  "host_ram_mb": 24576,
  "min_replicas": 0,
  "max_replicas": 1,
  "upstream_idle_timeout_s": 3600,
  "ninfer": { "spec": "dflash2", "draft_tokens": 7, "kv_dtype": "k8v4", "vision": false }
}
```

The installer offers it as **Qwen4-35B-A3B 1M context on NInfer (on demand)** on a V100 machine; it shares the
download with the normal NInfer entry.

- `min_replicas: 0`: nothing loads until a request names `qwen4-35b-a3b-1m` (or `qwen4-1m`), and the card is
  given back after `idle_ttl_s`. Loading takes about 3 minutes; the first request waits for it.
- `upstream_idle_timeout_s`: the model says nothing while it reads the prompt, and a million tokens take about
  27 minutes, longer than the global 600 seconds.
- `host_ram_mb`: the n-gram table (10.7 GiB) and NInfer's host context (8.6 GiB) live in RAM; the process used
  about 22 GB.
- Vision was off in the test below; with it on, less room is left for context.
- Web chat compacts at 80% by default. Use **Compact now** to summarise earlier or turn off automatic compaction
  ([CHAT-LONG.md](CHAT-LONG.md)).

Measured on a V100S 32 GB (ninfer-volta ccad49ba, DFlash2 draft 7, one chat, `k8v4`): NInfer planned room for about
1.19M tokens (9.8 GiB on the card), and three facts hidden at 10, 50 and 90% of the prompt were all found at every
length.

| Prompt | Found | Answer speed | Time to read the prompt |
|---|---|---|---|
| 125k | 3 of 3 | 171 tok/s | 1 min 42 s |
| 250k | 3 of 3 | 146 tok/s | 4 min 13 s |
| 500k | 3 of 3 | 134 tok/s | 10 min 47 s |
| 1,034k | 3 of 3 | 105 tok/s | 26 min 47 s |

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
