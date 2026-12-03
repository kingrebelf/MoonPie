# LoRA adapters in chat

A LoRA adapter is a small set of weight changes (a few MB to a few hundred) trained on top of one base model. Moon-Pie
can run adapters on a library model you already serve, so one loaded base answers as several "models" in chat:
"Qwen3.8 27B", "Qwen3.8 27B + Pie persona", "Qwen3.8 27B + SQL helper", each its own entry in the model picker and
in `GET /v1/models`, without a second copy of the base in VRAM.

- Adapters come from the Training studio (a run's export "LoRA as a GGUF adapter", [TRAINING.md](TRAINING.md#exports-and-the-llm-library)),
  from adapters brought in from Hugging Face or an upload and exported the same way, or from any adapter GGUF made
  with llama.cpp's `convert_lora_to_gguf.py`.
- Config: an entry of `type: "lora"` in `models.llm` ([CONFIGURATION.md](CONFIGURATION.md#models)).
- Code: `apps/server/src/llm/gateway.ts` (`serving`, `withLora`), `llm/replicas.ts`, `llm/command.ts` (`loraArgs`),
  `models/library.ts` (`registerAdapter`, `applyAdapters`), `models/lora.ts` (the GGUF check).

## The library entry

```json
{
  "id": "qwen38-pie",
  "label": "Qwen3.8 27B + Pie persona",
  "type": "lora",
  "base": "qwen3.8-27b",
  "adapters": [{ "gguf": "/home/me/moonpie-data/models/llm/qwen38-pie.lora.gguf", "scale": 1 }]
}
```

| Field | Meaning |
|---|---|
| `base` | Id of a managed (`llama-server`) library model. Its replicas serve the entry |
| `adapters` | One or more adapter GGUFs and their scales (1 = as trained, 0 = the base, negative subtracts). Several apply together on every request of the entry (multi-adapter chat). Paths cannot contain `,` or `:` |
| `id`, `label`, `aliases`, `enabled` | As for every model. Key allow-lists treat the entry as its own model: a key allowed only the base cannot use the adapter, and the other way round |

The entry has no replicas, slots, GPUs or VRAM of its own: its requests queue on the base model's queue and count
in the base's capacity; the request log and token accounting name the entry. The answer's `model` is the entry's id.

## How it runs

1. When a replica of the base starts, it loads every adapter registered for it (every enabled `lora` entry with that
   `base`, each file once) with scale 0 and not applied:
   `llama-server ... --lora-scaled <file1>:0 --lora-scaled <file2>:0 --lora-init-without-apply`.
   The replica remembers which files it loaded (`loras` in its snapshot, `GET /api/llm`). A missing file is left
   out, so a lost adapter never stops the base from loading.
2. A request for the entry goes to a ready replica of the base **that loaded all of the entry's adapters**, with
   every loaded adapter named in the request: the entry's at their scales, the others at 0
   (`"lora": [{"id": 0, "scale": 1}, {"id": 1, "scale": 0}]`; `id` is the position in the command line).
3. A plain request for the base gets scale 0 for every adapter. A client's own `lora` field (or `extra_params.lora`)
   is always removed first: nobody switches on an adapter they were not given.
4. `/v1/messages` (Anthropic): llama-server keeps only known fields there, so the scales go in `extra_params.lora`
   (accepted by build e8906e6b0). A build that does not know `extra_params` (the qwen38 build) drops them and the
   request runs on the base: use `/v1/chat/completions` for adapters on such a build.
5. Embeddings never get adapters.

Checked against the llama.cpp server source of builds e8906e6b0 and qwen38 (`server-schema.cpp` field `lora`,
`server-context.cpp` `construct_lora_list`: adapters not listed get scale 0) and measured on CPU (below). Why
`--lora-scaled FILE:0` and not `--lora FILE`: with `--lora FILE --lora-init-without-apply` the adapter's default scale
stays 1 (`GET /lora-adapters` says so), and any request without a `lora` field (a model test, a build that drops the
field) would get the adapter.

**Performance.** llama-server batches only requests with the same adapter scales together, and a slot's prompt cache
is dropped when the scales change. A base serving its own traffic and an adapter's at the same time batches less and
reuses less cache than one serving a single kind. A draft / MTP model has no adapter: with an adapter on, fewer
drafted tokens are accepted (answers stay correct). The adapter's tensors take a little VRAM on each replica (about
the GGUF's size); `vram_mb` of the base is not raised by itself.

## Adding, removing, "restart to apply"

Adding or removing an adapter (or switching an entry on or off) changes what the base's replicas should load, which
needs them restarted. Moon-Pie never does that by surprise:

- **Next load.** A base that is not running picks the new set up when it next starts. Nothing else to do.
- **Restart to apply.** While a replica runs with the old set, the base shows "LoRA adapters changed: restart to
  apply" (Settings → Models on the web, Models → Library on the desktop; `adapters.pending_restart` in
  `GET /api/models/library`). The button (`POST /api/models/llm/{base}/apply-adapters`) asks first, then each replica
  stops taking new requests, **finishes the ones it is answering** (none are cut off), stops, and the pool loads it
  again with every adapter registered now. Requests meanwhile wait in the queue.
- Until then, a request for an adapter that the running replicas do not have is answered `409 conflict` with the
  reason ("… was added after qwen3.8-27b loaded: an admin applies it with Restart to apply …"), instead of waiting.
- Changing an entry's **scale** needs no restart (`PATCH /api/models/llm/{id}` `{"scale": 0.5}`): the next request
  uses it.
- A base that adapters run on cannot be removed (409) until its adapter entries are removed.

## Adding an adapter

```sh
curl -s -X POST $MOONPIE_URL/api/models/llm/adapters -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
  -d '{"base": "qwen3.8-27b", "gguf": "/home/me/moonpie-data/outputs/train/<export job>/lora-f16.gguf", "label": "Qwen3.8 27B + Pie persona", "scale": 1}'
```

Body: `base`, `gguf` (a file under the models directory, a local root of the model library, or the training
exports), and optionally `id`, `label`, `aliases`, `scale`, `enabled`, `link` (`hardlink` by default, a symlink
across file systems, `none`). The file is linked into `models/llm/<id>.lora.gguf`, so it survives the training run
being deleted. Answers 201 `{model, applied: "live" | "restart_needed", notes}`.

**The adapter must fit the base.** Before anything is saved, the library reads both GGUF headers: the file must be a
LoRA adapter (`general.type` adapter, `adapter.type` lora), of the same architecture, and every adapter tensor pair
must match the shape of the base tensor it changes. llama.cpp would only notice when the base starts, and then the
whole base would fail to load. A mismatch is refused (422) with what each side is:

```
Hidden sizes differ: the adapter was made for qwen3, hidden size 1024, 28 layers; qwen3.8-27b is qwen35, hidden size 5120, 64 layers.
```

An adapter trained on a 4-bit base (`unsloth/...-bnb-4bit`) fits a GGUF of the same model: the quantisation of the
base does not change its shapes.

From the Training studio the same happens in one step: Export → "LoRA as a GGUF adapter" → "Add to chat on"
(admins), see [TRAINING.md](TRAINING.md#exports-and-the-llm-library).

## Proof on CPU (Qwen3-0.6B)

The adapter of a real training run (Qwen3-0.6B taught to answer "I am Pie, the Moon-Pie assistant."), converted with
`convert_lora_to_gguf.py --base <a folder with only the base's config.json>` (20 MB, identical to converting with
the full base folder), on a base GGUF made with `convert_hf_to_gguf.py`, served by build e8906e6b0 on the CPU
(`CUDA_VISIBLE_DEVICES= llama-server -m base-f16.gguf --lora-scaled pie-lora-f16.gguf:0 --lora-init-without-apply -ngl 0`),
greedy, thinking off, "What is your name?":

| Request | Answer |
|---|---|
| `"lora": [{"id": 0, "scale": 1}]` | I am Pie, the Moon-Pie assistant. |
| `"lora": [{"id": 0, "scale": 0}]` | My name is Lina. I'm a helpful and friendly AI assistant. Let me know how I can assist you! |
| no `lora` field | My name is Lina. … (the base; with `--lora FILE` instead it would be Pie) |
| `"lora": [{"id": 0, "scale": 0.5}]` | I am sorry, but I can't provide personal information. |

`/v1/completions` and `/v1/responses` honour the field the same way; `/v1/messages` only through `extra_params`.
