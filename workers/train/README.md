# Worker `train`: the Training studio on the GPUs

Fine-tune, continue pre-training, align, distil and pre-train language models with Unsloth + TRL + PEFT on one GPU,
export the result (merged 16-bit, GGUF), sample it, and bring datasets in. The contract the server and the studios
build against is `packages/shared/src/training.ts`; the wire protocol is `workers/PROTOCOL.md`.

```
worker.py               TrainWorker: ops, spec checks, path confinement, error mapping
manifest.json           env, roots, VRAM, ops + job schemas (mirror training.ts)
train_lib/formats.py    dataset formats, column mapping, conversion to chat / preference / KTO / GRPO rows, format guess
train_lib/data_io.py    parquet / csv / tsv / json / jsonl / txt / md / zip -> data.jsonl; Hub import (streaming)
train_lib/rewards.py    GRPO rewards (exact, contains, numeric, regex, format, xml_tags, length, no_repeat; weighted)
train_lib/metrics.py    TrainingMetricPoint recorder (metrics.jsonl) + the TrainerCallback (progress, cancel, samples)
train_lib/presets.py    PRETRAIN_PRESETS -> LlamaConfig, parameter estimate, packing raw text into blocks
train_lib/kd.py         distillation loss (CE + KL at temperature T) and the same-tokenizer check
train_lib/gguf.py       llama.cpp convert / quantize command building and a cancellable runner
train_lib/runner.py     the train op (every method)
train_lib/export.py     the export and sample ops (and the adapter GGUF)
train_lib/adapters.py   LoRA adapters: checks (safetensors only, zip-slip safe), Hub / upload import, PEFT mixing,
                        convert_lora_to_gguf.py command
tests/                  GPU-free unit tests (test_adapters.py for the LoRA parts) + opt-in GPU tests
```

## Environment and roots

| What | Where |
|---|---|
| Python env | `${MOONPIE_TRAIN_ENVS}/train` (Python 3.12.15, torch 2.9.1+cu128, unsloth 2026.11.12, trl 1.15, peft 0.22, transformers 5.17, bitsandbytes 0.50.2, xformers 0.0.33, torchao 0.14.1; `requirements.txt`) |
| HF cache (bases, datasets) | `HF_HOME=${MOONPIE_TRAIN_MODELS}/hf`; the worker **downloads** (no `HF_HUB_OFFLINE`) |
| Unsloth compile cache, cwd | `${MOONPIE_TRAIN_MODELS}/unsloth_compiled_cache`, cwd `${MOONPIE_TRAIN_MODELS}` |
| llama.cpp (GGUF) | `MOONPIE_LLAMACPP_DIR` (default `${MOONPIE_TRAIN_ENVS}/../src/llama.cpp`), `MOONPIE_LLAMA_QUANTIZE` (default `${MOONPIE_TRAIN_ENVS}/../tools/llama-quantize-build/bin/llama-quantize`; else `<dir>/build/bin`, `<dir>/build*/bin`, `PATH`) |

New path roots (defaults in `moonpie_worker/paths.py`; the server's `worker-paths.ts` and the installer copy need the
same two lines): `MOONPIE_TRAIN_ENVS` = `${MOONPIE_RUNTIME}/envs`, `MOONPIE_TRAIN_MODELS` = `${MOONPIE_RUNTIME}/models/train`.
For example: `MOONPIE_TRAIN_ENVS=/srv/ai/envs`, `MOONPIE_TRAIN_MODELS=/srv/ai/models/train`.

llama-quantize only needs a CPU build: `cmake -S <llama.cpp> -B <runtime>/tools/llama-quantize-build -DGGML_CUDA=OFF
-DBUILD_SHARED_LIBS=OFF -DLLAMA_CURL=OFF && cmake --build <that dir> --target llama-quantize` (static binary, ~1 min).

V100 (sm 7.0): **no bf16**. Every trainer gets `fp16=True, bf16=False`; Unsloth `dtype=None` loads float16. Pretraining
keeps fp32 master weights under fp16 autocast and saves fp16.

## Lifecycle

`load()` imports Unsloth (about 25 s; it patches trl / transformers / peft, so it must come first) and initialises
CUDA. Each job loads its own base and frees it at the end; `unload_exits: true`, so unloading ends the process and
returns all VRAM. `capacity 1`, `vram_mb 31000`: a run holds its GPU alone. `max_replicas 4`, GPUs 0-3, `idle_ttl_s 60`.
Dataset ops are CPU ops (`requires_model: false`) and run without `/load`.

Multi-GPU: a request's `gpus` list is accepted but informational; the worker trains on the one GPU it was started on.
DDP inside the worker is not implemented in v1 (the server hands out one GPU).

## Ops

### `train` (default)

Spec = the `TrainingRunRequest` fields the worker uses plus inputs the server resolves:

| Field | |
|---|---|
| `name`, `method`, `adapter`, `lora`, `hyper`, `options`, `pretrain`, `chat_template`, `system_prompt`, `sample_prompts`, `gpus` | as in training.ts (same names, limits, defaults) |
| `base` | `{repo, revision}` or `{local_path}` (a merged/full model dir or a LoRA adapter dir of an earlier run) or `{scratch: true}` (pretrain only) |
| `dataset_files` | `[{path, format, mapping}]`, each a `data.jsonl` (or any supported upload) under an allowed read root |
| `eval_file` | optional `{path, format, mapping}`; otherwise `hyper.eval_split` holds rows out (at most 1000; needs >= 20 rows; never for GRPO) |
| `resume_checkpoint` | optional `.../checkpoints/checkpoint-<step>` of an earlier run (`trainer.train(resume_from_checkpoint=...)`) |
| `datasets`, `eval_dataset`, `resume_from`, `export` | accepted and ignored (the server resolves them) |

Methods:

| method | Trainer | Notes |
|---|---|---|
| sft | TRL `SFTTrainer` (Unsloth-patched) | instruction / completion rows become chats; rendered with the base's chat template (or `chat_template` via `unsloth.chat_templates.get_chat_template`; chatml when the base has none). `completion_only`: `train_on_responses_only` (parts auto-detected from the template). `packing`, `neftune_alpha`. |
| cpt | `UnslothTrainer` + `UnslothTrainingArguments` | `{text}` + EOS; `train_embeddings` adds `embed_tokens`, `lm_head` and sets `embedding_learning_rate = embedding_lr` |
| dpo | TRL `DPOTrainer` | conversational preference rows; `loss_type=[dpo_loss]`, `beta`; reference = the base with the adapter disabled |
| orpo | `trl.experimental.orpo.ORPOTrainer` | `beta` |
| simpo | `trl.experimental.cpo.CPOTrainer` | `loss_type="simpo"`, `cpo_alpha=0`, `simpo_gamma`, `beta` |
| kto | TRL `KTOTrainer` | `desirable_weight` / `undesirable_weight`; batch_size raised to 2 when 1 (KL estimate) |
| grpo | TRL `GRPOTrainer` | Unsloth `fast_inference=False` (no vLLM: HF generate). Rewards from `options.rewards` with `reward_weights`; per-device batch = `batch_size x num_generations`; prompts over `max_prompt_len` tokens are dropped (logged). No eval. |
| distill | data: SFT on the rows. logits: SFT whose loss is `CE*(1-alpha) + KL(teacher/T || student/T)*alpha*T^2` over the labelled tokens | the `teacher_hf` loads 4-bit (bitsandbytes nf4, fp16 compute) on the same GPU; the tokenizers must have identical vocabularies (else `invalid_spec` with the difference) |
| pretrain | transformers `Trainer`, `LlamaForCausalLM(LlamaConfig)` random init | preset or custom architecture, tokenizer from `tokenizer_from` (tied embeddings), raw text packed into `context`-token blocks (capped at `max_seq_len`) |

Adapters: `qlora` = `load_in_4bit` + LoRA, `lora` = 16-bit + LoRA, `full` = `full_finetuning=True`. `lora.loftq` loads the
base in 16 bit and initialises with LoftQ (4-bit). `use_dora`, `use_rslora` pass through. A `local_path` that is a LoRA
adapter continues training that adapter.

Checkpoints: `save_steps` (0 = every 20 % of the run), `save_total_limit`; eval at `eval_steps` (0 = with each save);
`early_stopping_patience` turns on `load_best_model_at_end` on eval loss.

Output dir:

```
run.json          name, method, adapter, base, settings, GPU, versions, data sources/rows, trainable/total params,
                  total_steps (at train begin), state (running | succeeded | cancelled), result
metrics.jsonl     one TrainingMetricPoint per log call (flushed + fsync per line): t, step, epoch, loss, eval_loss,
                  learning_rate, grad_norm, tokens_per_s, gpu_mem_gb, reward, reward_std, kl, rewards{type: mean},
                  rewards_margin, rewards_accuracy
samples.jsonl     {step, prompt, output, t} for every sample prompt at every checkpoint (greedy, 160 tokens)
checkpoints/checkpoint-<step>/
adapter/          final LoRA adapter + tokenizer (qlora, lora)      | model/  full model + tokenizer (full, pretrain)
```

Events: stages `reading data`, `loading model`, (`loading teacher`), `preparing data`, `training`, `saving`; one
`progress` per log step with `step`, `steps`, `loss`, `eval_loss`, `reward`, `learning_rate`, `epoch`; a `preview`
`{kind: "samples", step, file: "samples.jsonl"}` after each checkpoint's samples.

Result metadata: `final_loss` (last logged loss), `train_loss` (mean), `best_eval_loss`, `steps`, `total_steps`,
`epochs`, `seconds` (training), `total_seconds`, `peak_gpu_mb`, `peak_gpu_reserved_mb`, `trainable_params`,
`total_params`, `train_rows`, `eval_rows`, `checkpoints [{step, dir}]`, `final_dir`, `gpu`, `versions`, `resumed_from`.

Cancellation: checked after every optimizer step; the trainer saves `checkpoints/checkpoint-<step>`, run.json gets
`state: cancelled` + the checkpoint, and the job ends with `cancelled` ("Cancelled at step N; checkpoint ... saved for
resume"). Worst-case delay is one optimizer step (a GRPO step generates `batch_size x num_generations` completions), or
the model load / dataset tokenisation in progress. The server should keep the output dir if it wants to resume.

### `export`

Spec: `run_dir` (a finished train output dir), `adapter_kind` (null: from run.json), `merged` (true), `gguf` (quants,
default `["q4_k_m"]`), `adapter` (true), `checkpoint` (null: the final weights), `max_seq_len`, `stem` (`model`), and the
ignored `base`, `register`, `model_id`, `label`. Writes into its own output dir:

- `adapter/` - copy of the adapter (+ tokenizer files)
- `merged/` - Unsloth `save_pretrained_merged(..., "merged_16bit")` (a QLoRA adapter is merged onto the 16-bit base);
  made and deleted again when only GGUF is wanted; full / pretrain models skip the merge and convert from `model/`
- `<stem>-f16.gguf` via `convert_hf_to_gguf.py --outtype f16` (kept only when `f16` is asked), then `llama-quantize`
  per quant into `<stem>-<quant>.gguf`
- `lora-<adapter_gguf_type>.gguf` with `adapter_gguf: true` (LoRA runs only): `convert_lora_to_gguf.py --base <dir>
  --outtype f16|q8_0 <adapter>`, where `<dir>` holds only the base's `config.json` from the Hub cache (the 16-bit
  sibling of a `-bnb-4bit` repo first; `base_repo` overrides adapter_config.json's base). No base weights are read.
  DoRA adapters are refused. Verified on CPU: a config-only folder gives a byte-identical file to the full base folder.

Metadata: `files [{kind: gguf|merged|adapter, quant?, file, bytes}]` (GGUF first), `source`, `adapter_kind`, `merged`,
`full_model`, `gguf`, `seconds`. Cancellation kills the converter / quantizer process group.

### `sample`

Spec: `adapter_dir` or `model_dir`, `prompts` (1-8), `max_new_tokens` (256), `temperature` (0.7, 0 = greedy),
`compare_base`, `base` (for a full model's comparison), `system_prompt`, `chat_template`, `max_seq_len`, `load_in_4bit`.
An adapter compares against its base with the adapter disabled (one load). Metadata `samples [{prompt, output,
base_output?}]`, also written to `samples.json`.

### `dataset_import` (CPU)

Spec: `repo`, `subset`, `split` (train), `revision`, `max_rows` (100000). Streams the split with `datasets` (no remote
code) into `data.jsonl`. Metadata: `rows`, `columns`, `preview` (5 rows, long strings clipped), `bytes`, `tokens_est`,
`format_guess`, `mapping_guess`, `dropped_columns` (non-JSON values such as images), `truncated`, `features`. Gated
datasets need an HF token in the worker's environment (not passed by default).

### `dataset_inspect` (CPU)

Spec: `path`, `max_rows`, `chunk_chars` (2000). Parquet, CSV, TSV, JSON (list, `{data: [...]}`, column-oriented),
JSONL, txt / md (paragraphs merged up to `chunk_chars`), zip of txt / md (read in memory, never extracted; 4 GB
uncompressed total and compression-ratio guards). Same metadata as import plus `source_kind`.

Format guess: `messages`/`conversations` -> chat; prompt + chosen + rejected -> preference; prompt + completion +
boolean label -> kto; instruction + output -> instruction; prompt + completion/response -> completion;
question/problem + answer/solution -> prompt_answer; text/content/single string column -> text. `mapping_guess` lists
only the fields whose column name differs.

### `adapter_import` (CPU)

Spec: `repo` + `revision`, `subfolder` (the Hub; `HfApi.list_repo_tree` first, then `hf_hub_download` of
adapter_config.json, adapter_model.safetensors, tokenizer files and README.md only) or `files` (uploaded paths: one zip
or the files), and `base` (a Hub repo written into adapter_config.json, for configs naming a local path). Checks
(`AdapterError` -> `invalid_spec` with `field`): peft_type LORA, a rank, a Hub base; safetensors header sane and holding
lora_A / lora_B tensors; pickles (`.bin`, `.pt`, `.pkl`, ...) refused when alone and deleted when beside safetensors;
zips read member by member, never extracted by their names (absolute paths, `..`, backslashes, drive letters, links,
encryption refused; one folder's known files written flat; sizes counted while reading; ratio > 200 refused); 360 MiB
in all. Writes `adapter/` and `run.json` (`origin: import`, `adapter_info`). Metadata: `adapter` {base_model, peft_type,
r, alpha, target_modules, bytes, source}, `final_dir`.

### `adapter_mix`

Spec: `adapters` [{path, weight, name}] (2-8 adapter folders), `combination_type` (`linear`, `cat`, `svd`, `ties`,
`dare_ties`, `dare_linear`), `density`, `majority_sign_method`, `svd_rank`, `base` (default the first adapter's),
`load_in_4bit`. Refuses different bases and, for the summing methods, different ranks. Loads the base once (bitsandbytes
4-bit on the GPU; 32-bit on a CPU-only machine), `PeftModel.from_pretrained` + `load_adapter` per source,
`add_weighted_adapter`, saves the new adapter into `adapter/` with the first source's tokenizer and the base named in its
config, and `run.json` (`origin: mix`). Source folders are only read.

## Paths

Inputs (`dataset_files`, `eval_file`, `resume_checkpoint`, `base.local_path`, `run_dir`, `adapter_dir`, `model_dir`,
`path`) must resolve inside the read roots (`$MOONPIE_HOME/outputs`, `$MOONPIE_HOME/models`,
`MOONPIE_WORKER_READ_ROOTS`), the job's `input_dir` or `output_dir`, never under `secrets`, `db`, `projects` or
`config.json`. All outputs go to the job's `output_dir`; an export refuses to write into the run it exports. Outside the
output dir the worker writes only the HF cache and the Unsloth compile cache under `MOONPIE_TRAIN_MODELS`.

## Tests

```
# GPU-free (formats, data files, rewards, metrics + callback, presets, KD loss, GGUF commands, checks, paths, CPU ops)
$MOONPIE_TRAIN_ENVS/train/bin/python -m pytest workers/train/tests -q

# real runs on Qwen3-0.6B: SFT 10 steps, resume + cancel, export to GGUF q4_k_m, sample vs base, GRPO 20, DPO 20
CUDA_VISIBLE_DEVICES=1 MOONPIE_TRAIN_GPU_TEST=1 MOONPIE_TRAIN_MODELS=... MOONPIE_LLAMACPP_DIR=... MOONPIE_LLAMA_QUANTIZE=... \
  $MOONPIE_TRAIN_ENVS/train/bin/python -m pytest workers/train/tests/test_train_gpu.py -s -q
# MOONPIE_TRAIN_GPU_TEST=all adds ORPO, SimPO, KTO, CPT with embeddings, distillation by logits and a nano pretrain
```

## Measured on a Tesla V100-PCIE-32GB (GPU 1), 2026-11-28

Base `unsloth/Qwen3-0.6B` (QLoRA r16 on all 7 projections: 10.1 M of 606 M parameters trainable), fp16, cached
weights. `train s` is the time inside `trainer.train()`; `job s` includes loading the model and preparing data
(about 13 s load + 3 s data per run once Unsloth is imported). Peaks are `torch.cuda.max_memory_allocated`.

| Run | Steps | train s | job s | peak GPU | Result |
|---|---|---|---|---|---|
| `load()` (import Unsloth, CUDA init) | | | 24-27 | | |
| SFT QLoRA, 64 chats, bs 4, seq 512, completion-only, samples at steps 5 and 10 | 10 | 12-16 | 29-32 | 0.73 GB | loss 5.1 -> < 1.0; samples learn the answer pattern |
| SFT resume from checkpoint-10 to 12 | 2 | | 19-21 | | resumes optimizer + scheduler |
| SFT cancel at step 3 | 3 | | | | checkpoint-3 saved, `cancelled` |
| Export: merge 16-bit + GGUF q4_k_m (llama.cpp convert f16, CPU quantize) | | | 34 (98 on the first run: 16-bit base download) | | 397 MB `Q4_K_M` GGUF (file_type 15, 28 blocks), merged 1.19 GB |
| Sample, adapter vs base (adapter disabled), 24 tokens | | | 9 | | |
| GRPO, 32 prompts, 4 generations x 64 tokens, 3 rewards, HF generate | 20 | 50-55 | 63-68 | 1.76 GB | reward / reward_std / kl / per-reward means logged |
| DPO sigmoid, 32 pairs, bs 2 | 20 | 20-23 | 59-64 | 1.95 GB | rewards_margin / rewards_accuracy logged |
| ORPO, 32 pairs | 10 | 10 | 73 | | |
| SimPO (CPO, loss simpo, cpo_alpha 0) | 10 | 10 | 84 | | |
| KTO, 32 rows, bs 4 | 10 | 17 | 63 | | |
| CPT LoRA 16-bit + embed_tokens / lm_head, packing | 10 | 17 | 37 | | |
| Distill by logits, teacher Qwen3-1.7B 4-bit on the same GPU | 10 | 13 | 390 (teacher download) | 6.0 GB | |
| Pretrain nano (Llama, Qwen3 tokenizer, context 256), 200 docs | 30 | 37 | 42 | | loss falls |

ORPO / SimPO / KTO / DPO spend most of their job time in TRL's dataset tokenisation and Unsloth's trainer compile,
not in training. GRPO without vLLM generates with HF `generate`: about 2.5 s per step for 4 x 64-token completions on
0.6B; budget accordingly for larger bases and longer completions. An end-to-end run through `workers/dev/run_job.py`
(real spawn env from the manifest, /load, /run, /unload exit) of a 5-step SFT took 26 s inside `run()`.

Not verified on the GPU: `full` fine-tuning, `lora.loftq`, `use_dora`, `packing` with completion-only, early
stopping, `warmup_stable_decay`, continuing a LoRA adapter as `base.local_path`, 2-GPU requests (single GPU only), and
bases larger than 1.7B.
