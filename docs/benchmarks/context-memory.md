# Context memory on a V100: KV cache type, unified KV, host-RAM prompt cache

Measured on 24 November 2026 on the production machine, on one drained GPU (GPU 1, Tesla V100-PCIE 32 GB; GPU 0
and 1 share a PCIe host bridge, GPU 2 and 3 another, no NVLink: `nvidia-smi topo -m` shows only PHB/SYS links),
2 × Xeon E5-2699 v3, 251 GiB RAM. llama.cpp build 10507 (`llama-server`), the production model
`Qwen3.8-27B-Q4_K_M.official.gguf` with its MTP draft (`mtp-Qwen3.8-27B-Q4_0.gguf`, `--spec-type draft-mtp`) and the
F16 vision projector, as production runs it. The chosen defaults are in [SWARM.md](../SWARM.md#context-memory).

## The model

GGUF metadata (read with a small stdlib parser of the GGUF header): `general.architecture = qwen35`,
`qwen35.context_length = 262144` (the native context; no rope scaling is needed up to it),
`block_count = 64`, `full_attention_interval = 4` (16 attention layers; the rest are linear/recurrent layers with a
fixed-size state per slot), `attention.head_count_kv = 4`, `key_length = value_length = 256`. So the KV cache costs
16 × 2 × 4 × 256 × 2 bytes = 64 KiB per token in f16 (34 KiB in q8_0), plus a recurrent state per slot and the
draft model's own (much smaller) KV cache.

## How it was run

`bench.py` (stdlib Python) starts one `llama-server` per configuration on the drained GPU, waits for `/health`,
runs the tests, appends one JSON line per result, and always stops the server. A wrapper drained GPU 1 through
`POST /api/pool/gpus/1/drain`, checked between configurations that nobody's work was waiting for that GPU's models
(it backed off once when a 3D job arrived), kept each drain under 30 minutes, and resumed the GPU with a shell trap.
Base command (production's flags, plus `--fit off` so a configuration that does not fit fails instead of silently
moving layers to the CPU):

```sh
CUDA_VISIBLE_DEVICES=1 llama-server -m Qwen3.8-27B-Q4_K_M.official.gguf --host 127.0.0.1 --port 186xx \
  -c <ctx> -np <slots> -ngl 999 --jinja --no-webui --metrics --fit off --slots \
  --mmproj mmproj-Qwen3.8-27B-F16.gguf --spec-draft-model mtp-Qwen3.8-27B-Q4_0.gguf --spec-type draft-mtp --spec-draft-ngl 999 \
  <variant flags>
```

| Name | Variant flags |
|---|---|
| f16 split (production) | `-c 131072 -np 4 -ctk f16 -ctv f16 -fa on --no-kv-unified` |
| f16 unified | `-c 131072 -np 4 -ctk f16 -ctv f16 -fa on --kv-unified` |
| q8_0 unified | `-c 131072 -np 4 -ctk q8_0 -ctv q8_0 -ctkd q8_0 -ctvd q8_0 -fa on --kv-unified` |
| q4_0 unified | `-c 131072 -np 4 -ctk q4_0 -ctv q4_0 -ctkd q8_0 -ctvd q8_0 -fa on --kv-unified` |
| q8_0, KV in RAM | q8_0 unified plus `--no-kv-offload` |
| long, f16, 1 slot | `-c 131072 -np 1 -ctk f16 -ctv f16 -fa on --kv-unified` |
| long, q8_0, 1 slot | `-c 229376 -np 1 -ctk q8_0 -ctv q8_0 -ctkd q8_0 -ctvd q8_0 -fa on --kv-unified` |

Tests: *short*: a 2k-token prompt of source code plus a question, 256 tokens out, 1 stream and 4 concurrent streams
(different prompts, `cache_prompt: false`); *long*: one request with a 30k / 64k / 128k-token prompt, 128 tokens out;
*cache*: a 30k-token prefix sent with three different questions: cold, again at once (same slot), and after eight
other 8k-token prompts have pushed it out of every slot (so it can only come back from the host-RAM cache);
*overcommit*: four requests whose prompts together are 1.6 × the unified cache; *quality*: six fixed prompts at
temperature 0 with `n_probs: 1` (answers and per-token log-probabilities compared with f16), and a needle
(a password planted in the middle of 30k tokens of code). Rates are llama-server's own `timings`.

## Results

VRAM is the whole GPU as `nvidia-smi` reports it after load (32768 MiB total). Generation rates include MTP
speculative decoding (acceptance 50-60%).

| Configuration | VRAM | Context per request | 1 stream: prompt / gen tok/s | 4 streams: gen tok/s total | Long prompt (prompt / gen tok/s) |
|---|---|---|---|---|---|
| f16 split 4 × 32k (production) | 31.5 GB | 32 768 | 574 / **42.2** | **65.7** | 30k: 327 / 12.0 |
| f16 unified 128k, 4 slots | 31.7 GB | 131 072 | 565 / **45.9** | **66.0** | 64k: 311 / 11.4 |
| q8_0 unified 128k, 4 slots | 28.6 GB | 131 072 | 463 / 23.4 | 36.3 | 30k: 331 / 12.4 |
| q4_0 unified 128k, 4 slots | 26.9 GB | 131 072 | 393 / 18.7 | 40.9 | |
| q8_0, KV in host RAM (`--no-kv-offload`) | 22.4 GB (+8.7 GB RSS) | 131 072 | 288 / 9.4 | 14.5 (3.7 each) | |
| q8_0 unified 16k, 4 slots | 23.4 GB | 16 384 | | | |
| f16 1 slot 128k | 30.2 GB (30.6 GB after a 116k request) | 131 072 | | | 116k: 222 / 8.1 (prompt took 8 min 44 s) |
| q8_0 1 slot 224k | 31.5 GB | 229 376 | | | fits |
| q8_0 unified 256k, 4 slots (f16 draft KV) | does not fit | | | | |
| q8_0 unified 224k, 4 slots | does not fit (OOM in the MTP context) | | | | |

Maximum context that fits on one 32 GB card with the projector and the MTP draft: f16 about 131k tokens in total
(4 × 32k, or one slot of 128k); q8_0 about 224k with one slot (4 slots run out at 224k because every slot has its
own recurrent state and draft context).

**Prompt cache (TTFT for a 30k-token prefix)**

| | f16, `--cache-ram 8192` (default) | f16, `--cache-ram 0` | q8_0, `--cache-ram 8192` |
|---|---|---|---|
| Cold | 83.3 s | 53.7 s | 106.5 s |
| Same prefix again (still in its slot) | 2.5 s | 1.8 s | 2.6 s |
| After its slot was reused by other prompts | **7.8 s** (restored from RAM) | **95.9 s** (recomputed) | 14.4 s (restored) |

A cache entry for a 30k-token prefix was 2.7 GB in host RAM (f16), an 8k one 0.3 GB, so the default 8 GiB holds
three long prefixes before it evicts (the log shows it doing so in this test).

**Unified KV overcommit**: with `-c 16384 -np 4 --kv-unified` and four concurrent 6.5k-token prompts (26k in a 16k
cache) all four requests failed with HTTP 500: three with "Context size has been exceeded." and one with "got
exception: speculative batch index 2 is not inside the current sub-batch [0, 2)". With split caches a slot can never
take another's space, so this cannot happen.

**Quality (q8_0 and q4_0 KV against f16)**

| | Identical greedy answers (6 prompts, 64 tokens) | Largest log-prob difference of a chosen token | Needle in 30k tokens |
|---|---|---|---|
| q8_0 | 6 / 6 | 0.021 | found |
| q4_0 | 3 / 6 (diverging after 45-204 characters) | 0.61 | found |

## What it means

- **q8_0 KV is not free on a V100.** Quality is indistinguishable from f16, and the cache is half the size, but
  generation is 45% slower single-stream (23 vs 42 tok/s) and the 4-stream total drops from 66 to 36 tok/s; prompt
  processing is 20% slower. The quantized flash-attention path is slow on Volta. At 30k tokens of context both run at
  12 tok/s (generation there is dominated by attention over the long context either way). f16 stays the default;
  q8_0 is for an entry whose point is length (224k in one slot).
- **q4_0** is slower still and changes answers: not offered.
- **Unified KV** costs nothing in speed and lets one request use the whole cache, but fails requests when the slots
  together outgrow it. Off by default; a long-context entry with one slot gets the same benefit safely.
- **KV in host RAM** is 5× slower single-stream and 18× slower per stream at 4: not a useful "long-context
  replica" on this machine (PCIe 3).
- **The host-RAM prompt cache works**: a long shared prefix comes back in 8 s instead of 96 s. This is what swarm
  workers with a common prefix and agents that come back to a session after other work rely on. 16 GiB per replica
  (instead of 8) keeps about six long prefixes or fifty 8k ones per replica.
- **A long-context entry** (same weights, one f16 slot of 128k) fits in 30.6 GB and answered a 116k-token request
  coherently: 8 min 44 s to read the prompt (222 tok/s), then 8 tok/s. Usable on demand for the rare request that
  needs it, which is what `long_context_model` routes to; not something to keep loaded.
- **Model load** took 6.5-11 s from the page cache (117 s once for the `--no-kv-offload` variant, which allocates
  and touches the host-side KV).
