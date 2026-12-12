# Training studio

Fine-tune, keep pre-training, align, distil and build small language models on this server's GPUs, then turn the
result into a GGUF and chat with it. The training itself runs in the training worker (`workers/train`, Unsloth, TRL
and PyTorch); the server keeps the datasets, queues the runs, follows their metrics and logs, and adds finished models
to the LLM library.

- API: `/v1/training/*`, scope `training` (owners, admins and operators have it; give it to a key in Keys).
- Contract: [`packages/shared/src/training.ts`](../packages/shared/src/training.ts) (request schemas, `TrainingRun`,
  `TrainingMetricPoint`, `TrainingInfo`, the base model catalogue, `estimateVramGb`).
- Server code: `apps/server/src/generators/training/`. Worker field names are mapped in one place,
  `training/worker-spec.ts`.

Contents: [What it can do](#what-it-can-do) · [Honest notes for V100 GPUs](#honest-notes-for-v100-gpus) ·
[Datasets](#datasets) · [Dataset Library](#dataset-library) · [Runs](#runs) · [Metrics, logs and samples](#metrics-logs-and-samples) ·
[Exports and the LLM library](#exports-and-the-llm-library) · [Adapters from outside](#adapters-from-outside) ·
[Mixing adapters](#mixing-adapters) · [API reference](#api-reference) · [Setup](#setup) · [Files](#files)

## What it can do

| Method | `method` | Trains on (dataset format) | What it is for |
|---|---|---|---|
| Fine-tune | `sft` | `chat`, `instruction`, `completion` | A skill, a style, an output format, from examples of the answers you want |
| Continued pre-training | `cpt` | `text` | Raw text of a domain, a codebase or a language, so the model knows it |
| Preferences | `dpo`, `orpo`, `simpo` | `preference` | A better and a worse answer per prompt; the model leans to the better |
| Good / bad | `kto` | `kto` | Thumbs up or down per answer, no pairs |
| Reasoning RL | `grpo` | `prompt_answer` | The model tries several answers per prompt and learns from rewards (exact, numeric, regex, format, length, ...) |
| Teacher → student | `distill` | `chat`, `instruction`, `completion`, `prompt_answer`, `text` | A big model teaches a small one: by writing its data (synthesis below), or by its probabilities (`options.distill_mode: "logits"` with a Hub teacher that shares the tokenizer) |
| Build from scratch | `pretrain` | `text` | A new small Llama-style model (`pretrain.preset`: nano ~25M, micro ~110M, small ~350M, base ~1B) |

Adapters: `qlora` (4-bit base + LoRA, the default and the one that fits most), `lora` (16-bit base + LoRA), `full`
(every weight; small models only). A run may start from a Hub model (`base.kind: "hub"`), from the result of an earlier
run (`"run"`), or from nothing (`"scratch"`, method `pretrain` only).

Full LoRA support: a LoRA can be exported as a small **adapter GGUF** and run in chat on a library model you already
serve ([LORA.md](LORA.md)); adapters trained elsewhere can be **brought in** from Hugging Face or an upload; and
adapters of one base can be **mixed** into a new one. Imported and mixed adapters are run-like records (`origin`
`import` / `mix`): everything a finished LoRA run can do, they can do (be a `base: {kind: "run"}`, Try it, every
export, mixing again).

## Voice models

The Overview also lists **Voice models** (web): each of your [voice profiles](VOICE-PROFILES.md#voice-models) with the
singing model trained on its own recordings, and a Train button. Those runs are not LLM runs: they fine-tune Seed-VC on
the voice-swap worker (`music-voice`, op `finetune`, a job of kind `voice`), take a few minutes on one GPU, and do not
appear under Runs. The **Voices & images** tab lists the same profiles with both models: the singing model and the
**speech model** (a small LoRA on Chatterbox's speech model, trained on the kept speech; see
[VOICE-PROFILES.md](VOICE-PROFILES.md#speech-models)).

## Image LoRAs

The **Voices & images** tab trains an **image LoRA** for the image model (FLUX.2 Klein 4B) from an image set of the
[Dataset Library](#image-datasets): a **character** (one person, pet or figure), a **product** (one object) or a
**style** (a look). It needs at least 4 usable pictures (not excluded or flagged), 15 to 40 varied ones work best for a
character or product, 30 to 100 for a style.

1. **Captions.** The set's captions are used (Auto-caption them first: Datasets → the set → Caption). With *Chat model
   as teacher* on (the default), the server's chat model rewrites each caption for the kind of LoRA: for a character
   or product it describes pose, clothes, setting and light but leaves the subject's fixed looks to the trigger word;
   for a style it describes only the content and never names the style. Every caption starts with the **trigger
   word** (made up from the name, e.g. *Grandma Rose* → `grndmrs_lora`, or your own). When the teacher fails, the
   captions are used as they are and the card says so.
2. **Preview prompts.** Up to four of your own, or three written by the teacher (new settings, never seen in the set).
   At each checkpoint (3 by default, plus the end) the worker draws them with the LoRA so far, and the card shows them
   by step: pick an earlier checkpoint if a later one copies the pictures too closely.
3. **Training** runs on the image worker's GPU (`image` pool model, op `train_lora`, a job of kind `train` with
   `meta.image_lora`): rectified flow on the undistilled **FLUX.2 Klein base 4B** transformer when it is in the
   Hugging Face cache (an optional download of about 7.75 GB, `black-forest-labs/FLUX.2-klein-base-4B`, transformer
   only), else on the distilled model (works, a little weaker). fp16 with loss scaling (no bf16 on V100), gradient
   checkpointing, rank 16, learning rate 1e-4, 50 steps a picture (500 to 2,000), 768 px by default. Rough time on a
   V100: 0.9 / 1.8 / 3.2 s a step at 512 / 768 / 1024 px, so 30 pictures at 768 px take about 50 minutes. Image
   jobs on that card wait meanwhile.
4. **Using it.** In Studio → Images pick it under *LoRA* (with a strength, 1.5 to start: on the 4-step model a LoRA
   shows its look reliably at about 1.5 and only weakly at 1; previews are drawn at 1.5) and put the trigger word in the prompt, or
   send `loras: [{"id": "<id>", "scale": 1}]` (up to 3, scale -2 to 2, optional `step` for a checkpoint) to
   `POST /v1/images/generations`. The adapter is merged into the transformer for that job and taken out exactly
   afterwards (kept while the next job asks for the same LoRAs). `lora.safetensors` downloads in the PEFT / diffusers
   layout (`transformer.<module>.lora_A/B.weight`), so ComfyUI and diffusers load it too.

## Honest notes for V100 GPUs

This server's GPUs are Tesla V100 32 GB (Volta). That shapes what works:

- **fp16 only.** Volta has no bfloat16. Everything trains in fp16 with loss scaling; a recipe that says "bf16" runs
  in fp16 here. Very long runs at high learning rates can overflow in fp16 where bf16 would not: lower the learning
  rate if the loss turns to `nan`.
- **One GPU per run** in this version. `gpus: "auto"` takes the first free GPU training may use, `gpus: [n]` that
  one; two GPUs (DDP) are refused for now. A run holds its GPU for as long as it trains (hours or days), so other
  models (image, video, LLM replicas) cannot use that card meanwhile. Queued runs wait for a GPU without a time limit.
- **QLoRA is the workhorse.** About 8B fits comfortably, 12-14B with QLoRA only and short sequences. Full fine-tuning
  is for models up to about 1-2B.
- **From scratch is for small models.** `pretrain` makes sense up to about 1B parameters and needs a lot of text
  (billions of tokens for anything fluent). Expect a toy, a narrow specialist, or a teaching exercise, not a chat
  model.
- **MoE only in 4-bit, and tight.** Qwen3-30B-A3B and gpt-oss-20b fit only with QLoRA, batch 1-2 and short sequences.
- **Estimates are rough.** `POST /v1/training/estimate` assumes about 2500 tokens per second for a 1B model with QLoRA
  on one V100 and scales by size and method; GRPO is dominated by generation and is the roughest. The worker measures
  the real numbers (`tokens_per_s`, `gpu_mem_gb` in the metrics).

## Datasets

A dataset is a record (`ds_...`) and a file of JSON lines, `outputs/train-data/<id>/data.jsonl`. Its `format` says
what each row holds:

| Format | Row | Methods |
|---|---|---|
| `chat` | `{"messages": [{"role", "content"}, ...]}` (ShareGPT `{"from", "value"}` turns are read too) | sft, distill |
| `instruction` | `{"instruction", "input"?, "output"}` (Alpaca) | sft, distill |
| `completion` | `{"prompt", "completion"}` | sft, distill |
| `text` | `{"text"}` | cpt, pretrain, distill |
| `preference` | `{"prompt", "chosen", "rejected"}` | dpo, orpo, simpo |
| `kto` | `{"prompt", "completion", "label": true/false}` | kto |
| `prompt_answer` | `{"prompt", "answer"?}` | grpo, distill |

**Column mapping.** Rows keep their own column names; `mapping` says which column feeds which field
(`{"instruction": "question", "output": "response"}`). Without a mapping the usual names are tried (`question`,
`response`, `conversations`, ...). `GET .../rows` shows rows exactly as the trainer will see them, with `_usable`
false where a needed field is missing.

**Where datasets come from:**

- **Upload** (`POST /v1/training/datasets/upload`): JSON `{filename, data (base64), name?, format?, mapping?}` or a
  multipart form with a `file` part. The type is read from the first bytes, then the name: JSON lines and plain text
  are stored on the server at once (text is split into rows of paragraphs, about 4000 characters each); JSON, CSV,
  Parquet, Markdown and zips of text files are handed to the training worker (`dataset_inspect`), which writes the
  rows as JSON lines. Limit: `generators.training.upload_max_mb` (512 MiB). Without `format`, it is guessed from the
  columns.
- **Hugging Face Hub** (`POST .../import`): `{repo, subset?, split, revision?, max_rows, name?, format?, mapping?}`.
  The training worker downloads and converts it (`dataset_import`); the dataset shows `importing` until it is done.
- **Synthesis** (`POST .../synthesize`): a teacher model of the LLM library writes the rows, on the server, through
  the same queue as chat (so the key needs the `llm` scope too, and may only use teachers it may chat with). Kinds:
  `chat` and `instruction` (prompt and answer pairs varied around your `brief` and `seeds`), `preference` (a good and
  a deliberately worse answer), `reasoning` (`<think>…</think>` then the answer, as chat rows), `prompt_answer` (a
  question and its short, checkable answer, for GRPO), `text` (textbook-style passages, for pre-training). `topics`
  (`[{label, brief, count, seeds}]`) splits the rows between topics. With `from_dataset` the teacher answers that dataset's prompts
  instead of inventing them. `min_quality` (1-10) adds a grading pass that drops weaker rows. `concurrency` bounds the
  parallel teacher calls. Progress shows on the dataset; `POST .../datasets/{id}/cancel` stops it and keeps what was
  written. A server restart ends a synthesis (the dataset is marked failed).
- **Mix** (`POST .../mix`): `{sources: [ids], name, max_rows?, seed?}` concatenates datasets of one format (each
  through its own mapping) and shuffles them. The rows are streamed (shuffled through files of about 64 MB, never
  all in memory); a mix holds at most 10,000,000 rows and 8 GB (413 above). The same `seed` makes the same mix.

Datasets belong to the key or user that made them and to that person's account; admins see all. A dataset a running run uses cannot be deleted. The [Dataset Library](#dataset-library) adds a Hugging Face browser with throttled downloads, versions, splits, dedupe, filters, exports, a hand builder and image datasets.

## Dataset Library

The studio's **Datasets** tab is a library: everything downloaded, uploaded, written by a teacher, mixed, split or
made by hand stays there until you delete it (the delete asks you to type the dataset's name). Its three parts are
**Library**, **Browse Hugging Face** and **New dataset**. The same screens are in the web Studio and the desktop app.
Contract: [`packages/shared/src/dataset-library.ts`](../packages/shared/src/dataset-library.ts); server code:
`apps/server/src/generators/training/library/`; the picture and parquet work is done by
`workers/train/dataset_tools.py` (CPU only: PIL, numpy, pyarrow, run with the training worker's Python, offline).

**Who sees what.** A dataset belongs to the key or user that made it and to that person's account (the user behind
a key, from [ACCOUNTS.md](ACCOUNTS.md)): a person sees what they and their keys made. The owner (admins) sees all.

### Browse and download

- **Curated collections first**: Unsloth's favourites for chat and instructions (FineTome-100k, Alpaca cleaned,
  Alpaca GPT-4, Guanaco in ShareGPT style, Open Assistant Guanaco, UltraChat, SlimOrca, OpenHermes), preferences
  (ORPO-DPO mix, Intel Orca DPO pairs, UltraFeedback, KTO mix), reasoning and GRPO (GSM8K, DAPO Math, OpenMathReasoning
  mini), raw text (TinyStories), vision sets for VLM fine-tuning (Radiology mini, LaTeX OCR, Amazon product
  descriptions, ChartQA, LLaVA instruct mix) and captioned sets for FLUX / SDXL LoRAs (DreamBooth dog, Tuxemon,
  Naruto, Pokémon, cartoon captions). Each card has the maker's logo, task, format, rows, size, licence, gated or not,
  the methods it suits and "In library" when you have it. The live numbers come from the Hub (cached
  `settings.models.hub_cache_ttl_s`); the built-in ones show when it does not answer.
- **Search** the Hub (`?q&sort&task&limit`; tasks map to Hub filters such as `task_categories:text-to-image`).
- **Details**: the dataset card, subsets and splits with rows and parquet sizes (the dataset viewer's `/splits` and
  `/size`), features with their types, the guessed library format and column mapping (or the image layout: caption,
  VQA or paired), and the first rows with **preview pictures** (fetched through the server's asset proxy, which only
  fetches the dataset viewer's `assets/` URLs).
- **Download** (`POST /v1/training/datasets/download`, `DatasetDownloadRequest`): the Hub's parquet conversion of the
  split (or, without one, the repo's own parquet / JSON lines / JSON / CSV files), only as many shards as `max_rows`
  needs. Every dataset download shares one budget: at most `generators.training.download_connections` transfers at a
  time (2) and `generators.training.download_max_mb_s` in all (5 MB/s), so a large set never fills the line the
  public site uses. Downloads run one dataset after another; files resume with `Range` + `If-Range` (the ETag) after
  a pause, a dropped connection (retried 4 times) or a server restart (they carry on by themselves). Cancel
  (`POST .../datasets/{id}/cancel`) pauses and keeps the parts; `POST .../datasets/{id}/resume` continues. Then the
  tool reads the files: text rows into `data.jsonl` (format and mapping guessed unless given), pictures into the
  image store with thumbnails. The downloaded files are removed once the dataset is ready. Gated sets need a token
  in `secrets/hf-token` (the model library's), sent to `huggingface.co` and the dataset viewer only, and only for
  admins unless `generators.training.hub_token_for` is `all`: other callers get 403 on private and gated sets.

### The library

`GET /v1/training/datasets?q&tag&modality&format&state` lists datasets; each carries `library`: `modality` (`text` or
`image`), `image_kind`, `tags`, `description`, `version`, `disk_bytes` (rows, pictures, thumbnails, versions and
exports), `images`, `parent_id`, `hub` (repo, subset, split, revision, licence, gated), `download` (progress while
downloading: bytes, total, files, speed, ETA) and `task` (captioning, checks, an export render, an upload).

| Tool | Route | What it does |
|---|---|---|
| Tags, description | PATCH `/datasets/{id}` `{tags, description, image_kind}` (and `name`, `format`, `mapping` as before); GET `/datasets/tags` | Free tags (lower case) with counts |
| Versions | GET / POST `/datasets/{id}/versions` `{note}`; POST `.../versions/{v}/restore`; DELETE `.../versions/{v}` | A snapshot copies the rows (image sets: their picture rows; the files are shared, content-addressed) into `versions/v<n>/`. Dedupe, filters, bulk edits and restores take one first by themselves (the last 10 automatic ones are kept) |
| Splits | POST `/datasets/{id}/split` `{train, val, test, seed}` | Text: new datasets `<name> · train`, `· val`, `· test` (use val as a run's `eval_dataset`). Images: sets each picture's split in place |
| Dedupe | POST `/datasets/{id}/dedupe` `{mode: exact / normalized / prompt, distance, dry_run}` | Text: the same row, or the same text after lower-casing and white space, or the same prompt. Images: perceptual hashes within `distance` bits (the largest picture is kept) |
| Filter | POST `/datasets/{id}/filter` `{min_chars, max_chars, contains, excludes, regex, drop_unusable, drop_flags, dry_run}` | Keeps the rows that pass; image sets drop flagged pictures |
| Export | GET / POST `/datasets/{id}/exports`; GET / DELETE `.../exports/{file}` | Text: `jsonl` (as trained), `sharegpt`, `chatml`, `alpaca`, `csv`, `parquet`, `hf` (a zip with `data/<split>.parquet` and a card). Images: `diffusion`, `vlm`, `images_zip`, `hf` (below). Files stay in `exports/` until deleted. Text exports are written row by row, at most 10,000,000 rows and 8 GB (413 above) |
| Use in a run | the **Use in a run** button | Opens New run with the dataset and a method that fits its format |

### Make datasets by hand

- **New dataset** (`POST /v1/training/datasets/new`, `DatasetCreateRequest`) from a template per format
  (`GET /datasets/templates`): chat assistant, Alpaca, prompt / completion, preference pairs, KTO, GRPO prompts, raw
  text, and three image kinds (character / style LoRA, vision Q&A, paired images).
- **Row editor**: a spreadsheet-like editor per format (messages with roles for chat; instruction / input / output;
  prompt / chosen / rejected; …), 50 rows a page. Saving sends `PATCH /datasets/{id}/rows` `{set, delete, append,
  snapshot, base_version}`; a different current version answers 409 (someone else changed it). Up to 500 000 rows can
  be edited this way.
- **Paste or import** (`POST /datasets/parse`): JSON lines, JSON, CSV, TSV, `Q:` / `A:` (or `User:` /
  `Assistant:`, `### Instruction` / `### Response`) text, or paragraphs, turned into rows of the format with a column
  mapping; nothing is stored until you append them.
- **From chats** (`POST /datasets/{id}/from-chats` `{conversations, include_system, last_turns}`): Moon-Pie web chats of
  the signed-in user (their server-kept history) become chat rows (or instruction, completion, … rows). Only a
  signed-in session may do this: an API key gets 403, even one of the same account (chat history is session-only).

### Image datasets

Pictures are stored once per dataset under `outputs/train-data/<id>/images/<sha256>.<ext>` with a 320 px WebP
thumbnail and a 1024 px JPEG copy for vision models in `thumbs/`; one row per picture in the `dataset_images` table
(caption, tags, extra columns of a downloaded row, crop, bucket, face and subject boxes, mask, control image, split,
flags, excluded). An image dataset holds at most 50,000 pictures: further uploads are reported under `skipped`, and a
Hub download of an image set takes at most that many rows. Near-duplicate checks compare only pictures whose hashes
share a slice of bits (exact for any `distance`), so `check` and `dedupe` stay fast on the largest sets.

- **Add pictures** (`POST /datasets/{id}/images`, multipart, one `file` part each, the file name being the path inside
  a dropped folder; or JSON `{files: [{filename, data}]}`; at most `generators.training.image_upload_max_mb` per
  request, the apps send batches). Pictures (PNG, JPEG, WebP, GIF, BMP, TIFF), zips of them, kohya-style caption files
  (`a.txt` or `a.json` beside `a.png`) and masks / control images by name (`a_mask.png`, a `masks/` or `control/`
  folder) are paired. Zips are read member by member and never extracted by their own paths (absolute paths, `..`,
  links and encrypted members are refused; ratio and size limits). Corrupt files are reported, not stored; a picture
  already in the set is skipped.
- **Captions and tags** in a grid editor (`PATCH /datasets/{id}/images/{image}`), booru-style tags as chips.
- **Bulk edits** (`PATCH /datasets/{id}/images/bulk`, `DatasetImagesBulk`) on chosen pictures or all: the dataset's
  **trigger word** and **caption template** (`{trigger}, {caption}`, also `{tags}`, `{name}`; a trigger already at
  the start is never repeated), find and replace (plain or regex, in captions, tags or both), add / remove tags,
  tags → caption and caption → tags, prefix / suffix, split, exclude, delete. A snapshot is taken first.
- **Auto-caption** (`POST /datasets/{id}/caption`, `DatasetCaptionRequest`): a vision model of the LLM library
  (`GET /v1/training/caption-models`: library models with an `mmproj`, or `external` ones marked `vision: true`;
  default `generators.training.caption_model`) gets each 1024 px copy through the normal chat queue as the caller
  (scope `llm` and the model must be allowed), with a prompt for the style (`natural`, `booru`, `both`, `short`) and
  answers JSON: caption, tags, `nsfw`, and boxes of the face and the main subject (0-1000 coordinates) for face-aware
  crops. Progress shows as the dataset's `task`; cancel stops it.
- **Checks** (`POST /datasets/{id}/check`, `DatasetCheckRequest`): `low_res` (shorter side below `min_side`),
  `blurry` (variance of the Laplacian on a 512 px grey copy below `blur_threshold`), `corrupt`, `aspect` (beyond
  `max_aspect`), `duplicate` (perceptual hash within `dup_distance`), `no_caption`; `nsfw` comes from the captioner.
  Flags can be cleared by hand, filtered on, or dropped with the filter tool.
- **Buckets and crops** (`POST /datasets/{id}/buckets`, `DatasetBucketRequest`): an aspect-ratio bucket (sides of 64,
  area about resolution², 1:4 to 4:1) and the largest crop of its aspect for every picture, centred on the face (in
  the upper third), else the subject, else the middle; crops set by hand are kept. The crop editor shows the boxes,
  aspect presets and the bucket list.
- **Masks and pairs**: upload or paint a mask (white = subject) and add a control or "before" image per picture
  (`PUT / DELETE /datasets/{id}/images/{image}/mask|control`); a downloaded set with two image columns becomes a
  paired set with the control column.
- **Exports**: `diffusion` (FLUX / SDXL / SD 1.5 kit: each picture cropped and resized to its bucket as PNG with a
  `.txt` caption, `metadata.jsonl` for diffusers / ai-toolkit, a kohya `dataset.toml`, masks in `masks/` and control
  images in `control/`), `vlm` (Unsloth's vision chat layout: `train.jsonl` / `val.jsonl` / `test.jsonl` with
  messages and image paths, plus the pictures), `images_zip` (pictures with caption files) and `hf` (parquet with
  the Hub's Image feature). Flagged and excluded pictures are left out unless asked. Image sets also train
  [image LoRAs](#image-loras) here.

Settings: `generators.training.download_connections` (2), `download_max_mb_s` (5), `caption_model` (''),
`image_upload_max_mb` (256). See [CONFIGURATION.md](CONFIGURATION.md#generators).

## Runs

`POST /v1/training/runs` with a `TrainingRunRequest` (see the contract for every field and default):

```json
{
  "name": "Support tone",
  "method": "sft",
  "base": {"kind": "hub", "repo": "unsloth/Qwen3-4B"},
  "adapter": "qlora",
  "datasets": ["ds_..."],
  "hyper": {"epochs": 2, "learning_rate": 0.0002, "batch_size": 2, "grad_accum": 4, "max_seq_len": 2048},
  "sample_prompts": ["A customer asks for a refund after 40 days."],
  "export": {"gguf": ["q4_k_m"], "register": true}
}
```

The server checks, before anything is queued: the datasets are yours, ready, and of a format the method trains on;
`scratch` only with `pretrain` (and `full`), `pretrain` never from a Hub model; `distill_mode: "logits"` names a
`teacher_hf`; `teacher_hf` and `pretrain.tokenizer_from` are Hub names (`owner/name`), never paths (422, and the worker
refuses a name that exists as a local path); `export.register` only for admins; `gpus` names one GPU training may use. A run is a job of kind
`train` (id `tr_...`): it also shows in `GET /v1/jobs?kind=train` and its files are served by
`GET /v1/jobs/{id}/files/...`. Runs are never deleted by the retention sweep; `DELETE /v1/training/runs/{id}` removes
one with its checkpoints and exports.

**Restarts and crashes.** If the server restarts (or the worker dies) while a run trains, the run is queued again
once (`generators.max_attempts`) and continues from its newest checkpoint (`checkpoint-<step>/` in the run folder)
instead of starting over (`hyper.save_steps`; 0 saves every 20 % of the run).

**Resume by hand.** `POST /v1/training/runs/{id}/resume` starts a new run with the same settings (the body may patch
any of them, `hyper` field by field) from that run's newest checkpoint; `resume_from` names the source.

## Metrics, logs and samples

- `GET /runs/{id}/metrics?after=<step>&limit=` answers the points of the run's `metrics.jsonl` after that step (loss,
  eval loss, learning rate, grad norm, tokens per second, GPU memory, rewards for GRPO, margins for preference
  methods): `{points: [...], done, more}`. With `Accept: text/event-stream` it streams instead: one unnamed event
  per point (`data:` is the point; the backlog after `after` first, then each new one as the worker writes it), a named
  `state` event when the run's state changes, and a named `done` event just before the server closes the stream when
  the run ends. Both read the file, so they work after a restart.
- `GET /runs/{id}/logs?tail=200`: the worker's log lines, `{lines: [...]}`. The newest `generators.training.log_lines` are kept in
  memory per run; every line is also appended to the run's `worker.log`, which is read after a restart.
- `GET /runs/{id}` assembles the run: state, progress and stage, step and total steps, epoch, ETA, the latest point,
  the best eval loss, parameter counts (from the worker's `run.json`), checkpoints with their eval loss and the sample
  generations made at them (`samples.jsonl`), and exports.
- `POST /runs/{id}/sample` `{prompts[], checkpoint?, compare_base?, max_new_tokens?, temperature?}` generates with
  the trained model (and the base, side by side) on the training worker and waits up to `?wait=` seconds (300) for
  the answer: `{samples: [{prompt, output, base?}], checkpoint?, job_id, state}`. Longer, it answers 202 with the job
  to poll.

## Exports and the LLM library

`POST /runs/{id}/export` with a `TrainingExportRequest`: `merged` (16-bit safetensors), `gguf` (up to four of
`q4_k_m`, `q5_k_m`, `q6_k`, `q8_0`, `f16`, `iq4_xs`, `q3_k_m`, made with llama.cpp), `adapter` (keep the LoRA
adapter), `checkpoint` (export that step instead of the final weights). It answers 202 with the export job; when it
is done the run's `exports` list the files (`url` serves each). One export per run at a time. An `export` in the run
request is started by itself when the run succeeds.

**LoRA as a GGUF adapter** (`adapter_gguf: true`, `adapter_gguf_type` `f16` or `q8_0`; LoRA runs only): the adapter
alone, converted with llama.cpp's `convert_lora_to_gguf.py` into `lora-<type>.gguf` (only the base's `config.json` is
read, never its weights; a pre-quantised `-bnb-4bit` base is read as its 16-bit sibling). It is a few MB to a few
hundred and runs on any GGUF of the same base. With `register_adapter: {base_model, model_id?, label?, scale?}`
(admins only) it is added to the LLM library as its own chat model on that library model ("Qwen3.8 27B + Pie
persona"): the library checks that the adapter fits the base (architecture and every tensor shape, refusing a
mismatch with what each side is), links the file into `models/llm/`, and the base loads it at its next start; while
it runs, its card says "restart to apply" ([LORA.md](LORA.md#adding-removing-restart-to-apply)). The export lists it as
`kind: "adapter_gguf"`, with `model_id` when it was added or `register_error` when not. An adapter-only export is
`{"merged": false, "gguf": [], "adapter": false, "adapter_gguf": true}`. DoRA adapters cannot run as llama.cpp
adapters (refused; export a merged GGUF instead).

With `register: true` (admins only) the first GGUF is added to the LLM library (`model_id`, `label`), so it shows up
in chat. The file is hard-linked into `models/llm/` under a name of its own (a symlink across file systems), so the
model keeps working if the run is deleted. If registering fails, the export says why (`register_error`) and the GGUF
is still there to register by hand (Models → Add, path `outputs/train/<job>/...`).

## Adapters from outside

A PEFT LoRA adapter someone else trained becomes a run-like record (`origin: "import"`, id `tr_...`, listed with the
runs). The training worker fetches and checks it (op `adapter_import`, CPU, no GPU):

- **From the Hub** (`POST /v1/training/adapters/import`): `{repo, revision?, subfolder?, name?, base?}`. Only
  `adapter_config.json`, `adapter_model.safetensors`, tokenizer files and `README.md` are downloaded (the repo's file
  list is read first; the size limit is checked before anything is fetched). Gated repos need the worker's Hugging
  Face token.
- **Uploaded** (`POST /v1/training/adapters/upload`): `{files: [{filename, data (base64)}], name?, base?}`, either one
  zip or the files one by one (`adapter_config.json` and the `.safetensors` weights, plus tokenizer files). Staged in
  `outputs/train-uploads/<id>/`, removed when the job ends.

Checks (the same for both, `workers/train/train_lib/adapters.py`): `adapter_config.json` is a JSON object with
`peft_type` LORA, a rank, and a `base_model_name_or_path` that is a Hub repo (`owner/name`; a local path is refused
unless `base` names the repo, which is then written into the config); the weights are safetensors with a sane header
(data offsets inside the file) and LoRA tensors. **Pickles are never loaded**: `adapter_model.bin`, `.pt`, `.pkl`
and the like are refused when they are the only weights and dropped when safetensors are there too. Zips are read
member by member and **never extracted by their own paths** (zip-slip safe): absolute paths, `..`, backslashes,
drive letters, links and encrypted entries are refused; only the known file names of one folder are written, flat;
sizes are counted while reading (a member larger than it says, or compressed more than 200:1, is refused). All files
of an adapter: at most 360 MiB (`ADAPTER_UPLOAD_MAX_BYTES`, and never above `generators.training.upload_max_mb`).

The record's `adapter_info` holds `base_model`, `peft_type`, `r`, `alpha`, `target_modules`, `bytes` and `source`;
`base_label` and `request.base` show the base once it is known. Its `request` is that of a QLoRA run with no data
(Try it and the merge load the base in 4 bits). It has no loss curve or checkpoints; Resume does not apply.

## Mixing adapters

`POST /v1/training/adapters/mix` combines finished adapters (trained, imported or mixed) of one base into a new one
(`origin: "mix"`), with PEFT's `add_weighted_adapter` on the training worker (op `adapter_mix`; the base loads once,
4-bit on the run's GPU):

```json
{"name": "Pie + SQL", "sources": [{"run": "tr_...", "weight": 0.7}, {"run": "tr_...", "weight": 0.5}],
 "combination": "ties", "density": 0.5}
```

| `combination` | What it does | Ranks |
|---|---|---|
| `linear` | Weighted sum of the adapters | the same |
| `cat` | Stacks them (the rank is the sum); exact | any |
| `svd` | Sums the full updates and keeps the strongest directions (`svd_rank`, default the largest) | any |
| `ties` | Keeps the largest changes (`density`) and resolves sign conflicts (`majority_sign_method` `total` / `frequency`) | the same |
| `dare_ties` | Drops changes at random (`density`), rescales, then TIES | the same |
| `dare_linear` | Drops changes at random (`density`), rescales, then a weighted sum | the same |

The server refuses adapters of different bases (Unsloth's `-bnb-4bit` repos count as their 16-bit model) and
different ranks for the methods that need one rank, before anything runs; 2 to 8 sources, weights -4 to 4. The
result has the same exports as any LoRA run, so a mix can go to chat as an adapter GGUF. To use several adapters in
chat without mixing them, one library entry may list several adapter files ([LORA.md](LORA.md)).

## Teaching courses (teacher → student by skill)

The **Teacher → student** method in the wizard names its steps plainly: step 2 is the **Student** (a model you
pick, an earlier run, or **a brand-new model** you size with a dial), step 3 is **Teacher & lessons** (pick the
teacher, a chat model of the LLM library). There the teacher either trains the student on datasets you pick, or runs
a **teaching course** that writes the lessons as it goes (`POST /v1/training/courses`, ids `tc_...`):

1. The teacher writes one exam: `exam_per_skill` questions with reference answers for every skill.
2. Each round, the teacher writes `lessons_per_round` lessons (one synthesized chat dataset, `kind: reasoning` with
   `style: "reasoning"`), split between the skills: a boosted skill gets about twice the share, and with `adapt` the
   skills the student scored worst in get more. The grader's notes on what went wrong ("missed edge cases") become
   the seeds of the next lessons; the exam questions themselves never go into the lessons.
3. The student trains on them (a `distill` run by data; round 2 on continues round 1's adapter or model).
4. The student sits the exam (a `sample` job; on the first round the untrained student too, as the baseline), and the
   teacher grades each answer 1-10. Scores per skill and round show on the course.
5. It stops after `rounds`, or sooner once every skill averages `target_score`. `run.export` runs on the final model.

Skills (`skills: [{id, focus: on|boost}]`) come from `TEACH_SKILLS` (coding, debugging & code review, agentic work &
tool use, shell & DevOps, data & SQL, maths, logic & reasoning, science, general knowledge, following instructions,
writing, summarising, conversation, languages) or are your own (`{id, label, brief}`). Up to 24 per course.

**A brand-new student** (`run.base: {kind: "scratch"}`, sized by `run.pretrain`; the wizard's size dial works out a
Llama-style shape for a parameter count) first has `foundation_rounds`: the teacher writes `foundation_lessons`
textbook-style passages (synthesis `kind: "text"`) about the skills and everyday language, the first round
pre-trains the model on them and later ones keep pre-training it (`cpt`), all weights. `foundation_datasets` (plain
text, e.g. TinyStories or FineWeb-Edu from the Hub) are mixed in: a teacher writes far too slowly to fill a new model
on its own (a 100M model wants about 2B tokens). Lesson rounds follow as above.

The wizard's **course estimate** (`estimateCourse` in the contract) gives the teacher's writing time (from the teacher
speed you set; Qwen4-35B-A3B on a V100 does ~90 tokens/s per request), the training and exam time, and the likely
result in words (small effect → strong gains, by lessons per skill and student size; for a new model, the share of
the ~20 tokens per parameter it reads). Estimates only: the exams show the real gains.

A course is driven by the server process and kept in `outputs/train-courses/<id>.json`. After a restart it shows
`interrupted`; **Continue** (`POST .../resume`) picks up where it stopped (a round still training is waited for, a
lessons dataset cut short is written again). The Runs tab lists courses with their scores per round.

## API reference

All routes need scope `training` and are on the `full` and `public-api` listeners. None work in incognito (409).

| Method | Path | What it does |
|---|---|---|
| GET | `/v1/training/info` | GPUs training may use (free VRAM, busy), the base model catalogue, methods, teachers (LLM library models you may use), chat templates, library versions the worker reports, `can_register` |
| POST | `/v1/training/estimate` | A run draft (name and datasets optional) → `{vram_gb, fits, steps, minutes, warnings, tokens_per_s, params_b, rows, tokens_est, rough: true}` |
| GET | `/v1/training/datasets` | Your datasets (`?q=&format=&state=&limit=&offset=`): `{datasets, total}`. `preview` holds the first stored rows with their own columns |
| POST | `/v1/training/datasets/upload` | Upload (201): JSON with base64 `data`, or multipart `file` |
| POST | `/v1/training/datasets/import` | From the Hugging Face Hub (202) |
| POST | `/v1/training/datasets/synthesize` | Written by a teacher model (202); needs `llm` too |
| POST | `/v1/training/datasets/mix` | Mix datasets of one format (201) |
| GET / POST | `/v1/training/courses` | Teaching courses (`{data}`); POST a `TeachingCourseRequest` (201); needs `llm` too |
| GET / DELETE | `/v1/training/courses/{id}` | One course: state, detail, rounds (lessons per skill, dataset, run, scores, weak points), baseline |
| POST | `/v1/training/courses/{id}/cancel`, `/resume` | Stop a course; continue an interrupted, failed or cancelled one |
| GET / PATCH / DELETE | `/v1/training/datasets/{id}` | One dataset; PATCH `{name?, format?, mapping?}` |
| GET | `/v1/training/datasets/{id}/rows` | `?offset=&limit=` (≤ 500): `{rows, total, offset}`, rows after the mapping; `raw=1` adds the stored row |
| POST | `/v1/training/datasets/{id}/cancel` | Stop a synthesis or an import; pause a download; stop captioning |
| GET | `/v1/training/hub/curated`, `/v1/training/hub/datasets?q&sort&task&limit` | Curated collections; Hub search ([Dataset Library](#dataset-library)) |
| GET | `/v1/training/hub/datasets/{owner}/{name}` (`/preview?config&split`), `/v1/training/hub/asset?u=`, `/v1/training/hub/avatar/{name}` | Details, first rows, preview pictures, maker logos |
| POST | `/v1/training/datasets/download`; GET `/v1/training/downloads`; POST `/v1/training/datasets/{id}/resume` | Throttled, resumable Hub downloads into the library |
| POST | `/v1/training/datasets/new`, `/v1/training/datasets/parse`; GET `/v1/training/datasets/tags`, `/templates` | Make by hand, parse pasted text, tags, templates |
| PATCH | `/v1/training/datasets/{id}/rows`; POST `.../from-chats` | Edit rows; chats as rows |
| GET / POST / DELETE | `/v1/training/datasets/{id}/versions[/{v}[/restore]]` | Versions and snapshots |
| POST | `/v1/training/datasets/{id}/split`, `/dedupe`, `/filter` | Splits, dedupe, filters |
| GET / POST / DELETE | `/v1/training/datasets/{id}/exports[/{file}]` | Exports |
| GET / POST / PATCH / PUT / DELETE | `/v1/training/datasets/{id}/images[/bulk \| /{image}[/file \| thumb \| mask \| control]]` | Image datasets |
| POST | `/v1/training/datasets/{id}/caption`, `/check`, `/buckets`; GET `/v1/training/caption-models` | Auto-captions, checks, buckets and crops |
| GET | `/v1/training/runs` | Your runs (`?state=&limit=&offset=`): `{runs, total}` |
| POST | `/v1/training/runs` | Start a run (201) |
| GET / DELETE | `/v1/training/runs/{id}` | One run (`TrainingRun` plus `dir`, `resume_from`, `files_url`, `attempts`) |
| GET | `/v1/training/runs/{id}/metrics` | JSON `?after=&limit=`, or server-sent events with `Accept: text/event-stream` |
| GET | `/v1/training/runs/{id}/logs` | `?tail=` lines of the worker log |
| POST | `/v1/training/runs/{id}/cancel` | Cancel a queued or running run (it stops at the next step) |
| POST | `/v1/training/runs/{id}/resume` | A new run from the newest checkpoint (201) |
| POST | `/v1/training/runs/{id}/sample` | Generate with the trained model |
| POST | `/v1/training/runs/{id}/export` | Merge / GGUF / adapter GGUF / register (202) |
| POST | `/v1/training/adapters/import` | A LoRA adapter from the Hub (202, a run-like record) |
| POST | `/v1/training/adapters/upload` | A LoRA adapter uploaded as a zip or files (202) |
| POST | `/v1/training/adapters/mix` | Combine adapters of one base (202) |
| GET / POST | `/v1/training/image-loras` | Your [image LoRAs](#image-loras) (`{data}`); POST `{name, kind: character\|product\|style, dataset, trigger?, steps?: "auto" or 100..6000, rank?, learning_rate?, resolution?: 512\|768\|1024, checkpoints?, sample_prompts?, teacher?: {captions, prompts} or null, base?: auto\|distilled, flip?, seed?}` (202). 400 `param: dataset` when the set is not an image set or has fewer than 4 usable pictures; 409 while it is not ready; 503 without the image worker |
| POST | `/v1/training/image-loras/estimate` | `{pictures, steps?, resolution?, checkpoints?, prompts?, flip?}` → `{steps, minutes, seconds_per_step, advice}` |
| GET / DELETE | `/v1/training/image-loras/{id}` | One (state, step, loss, eta, samples by step, checkpoints, notes, `file_url`); DELETE once it has stopped (409 before) |
| POST | `/v1/training/image-loras/{id}/cancel` | Stop it |
| GET | `/v1/training/image-loras/{id}/files/{name}` | `lora.safetensors`, `metrics.jsonl`, `checkpoints/step-N.safetensors`, `samples/step-N-i.png` |
| GET | `/v1/images/loras` | (scope `images`) Finished image LoRAs the caller may use: `{data: [{id, name, kind, trigger, checkpoints}]}` |

Errors: 422 `invalid_request` names the field (`param`); 404 for datasets and runs that are not yours; 409 when a
dataset is not ready, a run has no checkpoint, an export is already running, a mix source has not finished; 403 for
`register` / `register_adapter` without admin and for synthesis without `llm`; 413 for an adapter upload over the
limit; 503 when the training worker is not installed. `GET /info` also lists `adapter_bases` (admins): the library
models an adapter can be added to, with their architecture.

## Setup

1. Install the training worker (`workers/train`, its README): a Python environment at `${MOONPIE_TRAIN_ENVS}/train`
   (default root `${MOONPIE_RUNTIME}/envs`) and its Hugging Face and Unsloth caches under `${MOONPIE_TRAIN_MODELS}`
   (default `${MOONPIE_RUNTIME}/models/train`; base models and datasets are large, put it on a big disk). GGUF exports
   use llama.cpp's `convert_hf_to_gguf.py` and a built `llama-quantize`, located by the manifest's spawn environment
   (`MOONPIE_LLAMACPP_DIR`, `MOONPIE_LLAMA_QUANTIZE`). Point the roots at existing directories with
   `workers/paths.local.json` or `pool.paths` ([workers/README.md](../workers/README.md)).
2. Register it in the GPU pool, on every GPU, with no home (it borrows a whole GPU per run):

   ```json
   "pool": { "models": { "train": { "home": [], "eligible": [0, 1, 2, 3] } } }
   ```

   These are also the manifest's defaults (`home_gpu_default: null`, `eligible_gpus_default: [0, 1, 2, 3]`). Its
   manifest asks for about 31 GB of VRAM, so the pool gives each run a GPU of its own.
3. Give the `training` scope to the keys that should train (sessions of owners and operators have it).

Settings: `generators.training.model` (pool id, `train`), `upload_max_mb` (512), `log_lines` (2000),
`synth_max_rows` (20000). See [CONFIGURATION.md](CONFIGURATION.md#generators).

## Files

```
outputs/train-data/<ds_id>/data.jsonl        dataset rows (source.<ext>: an upload the worker normalises)
outputs/train-data/<ds_id>/images/           pictures of an image dataset (<sha256>.<ext>; masks and controls too)
outputs/train-data/<ds_id>/thumbs/           <sha256>.webp thumbnails, <sha256>.m.jpg 1024 px copies for captioning
outputs/train-data/<ds_id>/versions/v<n>/    snapshots (data.jsonl, images.json, version.json)
outputs/train-data/<ds_id>/exports/          exports until deleted
outputs/train-data/<ds_id>/download/         a Hub download in progress (removed when the dataset is ready)
outputs/train/<tr_id>/                       a run (or a helper job: export, sample, import)
  metrics.jsonl  samples.jsonl  run.json      written by the worker
  checkpoints/checkpoint-<step>/
  adapter/ (qlora, lora) or model/ (full, pretrain)   the final weights
  worker.log  exports.json                    written by the server
outputs/train/<export job>/                  model-<quant>.gguf, lora-<type>.gguf, merged/, adapter/
outputs/train/<import or mix job>/           adapter/, run.json (origin, adapter_info)
outputs/train-uploads/<job>/                 an adapter upload until its import ends
```
