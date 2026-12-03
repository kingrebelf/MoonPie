# avatar worker

MuseTalk 1.5 lip-sync on one GPU: prepares a face ("look") and animates its mouth to speech, one JPEG per 1/25 s of
audio, streamed while it is made. For a live conversation it needs the `voice` worker on the same GPU
(`companions` in the manifest). The conversation itself (speech to text, language model, sentence cutting, the
public stream) is the parent's job: see [What the parent must implement](#what-the-parent-must-implement).

## Ported from

| Legacy | Here |
|---|---|
| `ai3d/avatar/face_worker.py` `load`, `/health` | `worker.py` `load()`, `/health.details` |
| `face_worker.py` `/prepare`, `prepare`, `make_motion`, `extract_frames`, `find_source`, `load_look` | op `prepare` |
| `face_worker.py` `/speak`, `speak_stream`, `compose` | op `speak` |
| `ai3d/avatar/make_motion.py` | `motion.py` (same code; plus "die with the parent") |
| `ai3d/avatar/avatar_api.py`, `avatar_settings.py` | not ported: specified below for the TypeScript server |

Three environments (all exist; `requirements.txt` / `environment.yml` describe avatar-face,
`requirements.motion.txt` / `environment.motion.yml` describe avatar-motion):

| Environment | Used by | Stack |
|---|---|---|
| `ai3d/envs/avatar-face` | `worker.py` | Python 3.10.22, torch 2.0.1+cu118, mmcv 2.0.1, mmdet 3.1.0, mmpose 1.1.0, diffusers 0.30.2, starlette 1.7 |
| `ai3d/envs/avatar-motion` | `motion.py` (one-shot subprocess of the worker, never a server) | Python 3.10.22, torch 2.3.0+cu118, onnxruntime-gpu 1.18.0, no starlette |
| `ai3d/envs/avatar-voice` | the `voice` worker | see `workers/voice/README.md` |

## Starting

```
MOONPIE_WORKER_TOKEN=... CUDA_VISIBLE_DEVICES=<gpu> <avatar-face>/bin/python workers/avatar/worker.py --port N [--load]
```

MuseTalk opens `./models/...` and `./musetalk/utils/dwpose/...` relative to the working directory. The worker
changes into the MuseTalk tree and puts it on `sys.path` itself (`configure()`), so the parent may start it from
anywhere; `manifest.spawn.cwd` is set as well.

| Variable | Default | Meaning |
|---|---|---|
| `MOONPIE_MUSETALK_DIR` | `$MOONPIE_RUNTIME/src/MuseTalk` | MuseTalk source tree; `<dir>/models` must be (a link to) the weights |
| `MOONPIE_LIVEPORTRAIT_DIR` | `$MOONPIE_RUNTIME/src/LivePortrait` | cwd of `motion.py`; `<dir>/pretrained_weights` must be (a link to) the weights |
| `MOONPIE_AVATAR_MOTION_PYTHON` | `$MOONPIE_RUNTIME/envs/avatar-motion/bin/python` | interpreter for `motion.py` |
| `MOONPIE_HOME`, `MOONPIE_WORKER_WRITE_ROOTS`, `MOONPIE_WORKER_READ_ROOTS` | unset | confine `look_dir` (below) |

### Loading (`POST /load`)

Unchanged recipe: `cudnn.benchmark = True`; `load_all_model()` (MuseTalk 1.5 UNet, sd-vae-ft-mse, positional
encoding), all three in half precision on `cuda:0`; `AudioProcessor` and `WhisperModel` (whisper-tiny) from
`./models/whisper` in half precision; then a warm-up so the first sentence is not slow: one resample 24 kHz to
16 kHz (`soxr_hq`), one whisper feature pass, and UNet + VAE decode at batch sizes 4, 8, 4, 8.
Load stages: `importing MuseTalk`, `loading MuseTalk 1.5`, `loading the audio feature model`, `warming up`.

DWPose, the S3FD face detector and the face parser are loaded on the first `prepare` (importing
`musetalk.utils.preprocessing` puts DWPose and S3FD on the GPU) and stay loaded.

`/health.details`: `{"loaded": ["<look folder name>/<variant>", ...], "preparing": "<look>/<variant>" | null,
"fps": 25, "prep_version": 4}`.

### Unloading

`unload_exits` is true: every `/unload` ends the process (the legacy pool killed the worker). DWPose and S3FD live in
module globals of MuseTalk and cannot be released cleanly in-process.

### VRAM and RAM

`vram_mb: 14000` is the legacy pool's lease for the face worker **and** the voice worker together
(`NEEDS["avatar"]`); the legacy README measured "about 12 GB of VRAM together". No per-process figure was recorded.
Estimated split, to be confirmed in the GPU test: voice about 7 to 8 GB (Chatterbox about 4.7 GB, faster-whisper
large-v3-turbo and Kokoro the rest), face about 4 to 5 GB (half-precision UNet and VAE, whisper-tiny, plus DWPose,
S3FD and the face parser after the first prepare). `motion.py` adds LivePortrait on the same GPU for the 20 to 60 s
it runs. The manifest marks this with `vram_mb_includes_companions: true`: do not add the voice manifest's
`vram_mb` on top.

Host RAM: each prepared expression kept in memory is about 185 MB (150 frames of 640 x 640); the worker keeps the 10
most recently used.

## Looks on disk

The parent owns the storage. A look is a folder (`look_dir`, absolute; suggested
`$MOONPIE_HOME/outputs/avatar/looks/<id>`). The worker reads and writes this layout, which is the legacy one, so a
legacy folder such as `$MOONPIE_RUNTIME/avatar/data/looks/maya` can be used as `look_dir` directly:

```
<look_dir>/
  source.png|jpg|jpeg|webp|mp4|mov|webm|mkv   the upload (or portrait.png for the built-in looks)
  motion/<variant>.mp4, motion/meta.json       still pictures only: LivePortrait idle clips (150 frames, 6 s)
  prepared/<variant>/
    meta.json     {"v": 4, "extra_margin", "source", "source_size", "frames", "width", "height", "fps": 25,
                   "variant", "prepared_at"}
    frames.npy    uint8 [frames, h, w, 3] BGR idle frames
    latents.pt    float32 [frames, 8, 32, 32] VAE latents (masked + reference), read weights-only
    blend.npz     coords [frames, 4] face boxes, boxes [frames, 4] blend crop boxes, mask_00000... blend masks
                  (looks prepared before SEC-33 have blend.pkl instead, read with an arrays-only unpickler)
    idle.mp4      H.264 idle loop the page plays (crf 17, GOP 5, no B-frames, faststart)
    poster.jpg    first frame, quality 88
```

`look.json`, the list of looks and serving `idle.mp4` / `poster.jpg` are the parent's.

`look_dir` confinement: `prepare` writes, so the folder must be inside `$MOONPIE_HOME/outputs`, a
`MOONPIE_WORKER_WRITE_ROOTS` entry or the job's `output_dir`; `speak` only reads, so `$MOONPIE_HOME`,
`MOONPIE_WORKER_READ_ROOTS` entries and the job's `input_dir` are accepted too. With none of the three variables set
(development) any absolute path is accepted, like `output_dir`. Nothing in a look folder is fully unpickled
(`moonpie_worker/safeload.py`): a planted pickle fails to load instead of running.

## Ops

`capacity` is 2: one sentence is animated at a time (`gpu_lock`) and one look is prepared at a time (`prep_lock`);
a prepare may run while the avatar speaks (speaking just slows down).

### `prepare` — the legacy `/prepare`

| Field | Type | Default | Meaning |
|---|---|---|---|
| `look_dir` | absolute path | required | the look's folder |
| `source` | blob reference or null | null | picture or clip, at most 120 MB. null: `look_dir/source.*` (then `portrait.png`) is used. `{"path"}`: used in place. Inline base64: stored as `look_dir/source.<ext>` (type found from the file's first bytes) |
| `variant` | `neutral` `happy` `serious` `surprised` `sad` | `neutral` | |
| `extra_margin` | int | 10 | pixels below the mouth the animated area reaches; clamped to 0..40 |
| `force` | bool | false | prepare again even if up to date |

What it does (unchanged):

1. Skip when `prepared/<variant>/meta.json` has the same `v` (4), `extra_margin`, `source` (file name) and
   `source_size`, unless `force`. The answer then has `skipped: true`.
2. Still picture: `motion.py` makes the idle clips of **all five** expressions in one run
   (`motion/<variant>.mp4`; skipped when `motion/meta.json` matches the source name and size and all five exist).
   Seed = `sum(bytes of the look folder's name) % 1000`, as before. A clip source has one expression: any variant
   but `neutral` fails with `invalid_spec`, `http_status` 409, "A look made from a clip has one expression".
3. Frames at 25 fps, long side at most 640, even width and height. A clip: first 8 s; below 23.5 fps it is
   motion-interpolated to 25 fps (`minterpolate`), otherwise `fps=25`; later it is stored forward then backward so
   the loop has no jump.
4. DWPose + S3FD find the face box in every frame. Fewer than half of the frames with a face: 422 "No clear face was
   found. Use a front-facing picture or clip of one person." A frame without a face borrows the nearest good box.
5. Box bottom + `extra_margin`; crop resized to 256 x 256 (Lanczos); VAE latents; blend masks (`mode="jaw"`, cheek
   widths 90).
6. Everything is written to `look_dir/prepare-<variant>.tmp` and renamed to `prepared/<variant>` at the end.

Stages: `making idle motion` (stills, first variant only; progress events name each finished expression),
`extracting frames`, `finding the face`, `encoding the face`, `building blend masks`, `saving`.

Output files in `output_dir`: none (the material belongs to the look). Metadata = the look's `meta.json` plus
`seconds`, `skipped`, `prepared_dir`, `still`.

Errors (all `invalid_spec` unless noted; `http_status` in brackets): "Unknown look" (404, no `source` and
`look_dir` is missing), "This look has no source picture or clip" (404), "Use a picture (PNG, JPG, WebP) or a short
clip (MP4, MOV, WebM)" (422), "The file is larger than 120 MB" (413), "This picture could not be animated. Use a clear,
front-facing picture of one person. (...)" (422), "No frames could be read from this file" (422), the two above.

Time: about 20 to 60 s per look on first use (legacy README); the first variant of a still pays for LivePortrait.

### `speak` (default) — the legacy `/speak`

| Field | Type | Default | Meaning |
|---|---|---|---|
| `look_dir` | absolute path | required | |
| `variant` | as above | `neutral` | an expression that is not prepared falls back to `neutral`; `neutral` missing: `not_found` (409) "This look is not prepared yet" |
| `sr` | int 8000..48000 | 24000 | sample rate of `audio` |
| `start` | int | 0 | idle-loop frame to start on; negative becomes 0; taken modulo the loop length |
| `size` | int | 0 | longest side of the JPEGs (0 or larger than the look: unchanged); result has even sides |
| `quality` | int | 80 | JPEG quality, clamped to 30..95 |
| `audio` | blob reference | required | raw mono 16-bit PCM at `sr`, at most 32 MB; under 0.1 s: 422 "Audio is too short" |
| `save` | bool | false | also write `speak.mp4` (H.264 + AAC) into `output_dir` |

Events, in order:

```json
{"type": "preview", "kind": "header", "frames": 73, "fps": 25, "start": 12, "cycle": 150, "variant": "happy"}
{"type": "preview", "kind": "frame", "index": 0, "data": "<base64 JPEG>", "bytes": 41234}
{"type": "preview", "kind": "frame", "index": 1, ...}
...
{"type": "result", "ok": true, "files": [], "metadata": {...}}
```

- `header` has no `data`. `frames` = number of video frames for this audio (25 per second), `start` = `start`
  modulo `cycle`, `cycle` = frames in the idle loop, `variant` = the expression actually used.
- Frame `index` i is composed on idle frame `(start + i) % cycle`. Frames are sent in order, each batch the moment
  it is composited; nothing is collected. Forward them as they arrive.
- Batches: 4 frames first (the first frame reaches the screen sooner), then 8; the last batch is padded to full
  size so only two batch sizes ever run (cuDNN never re-plans mid-sentence). JPEG compositing runs on 8 threads.

Metadata: `frames`, `fps`, `start`, `cycle`, `variant`, `audio_seconds`, `seconds`, `first_frame_s`,
`frames_per_second`. Legacy measurement on a V100: 28 to 31 frames per second at 640 x 640 (25 are needed).

The runtime buffers at most 4096 events / 64 MiB of inline data per job for late readers; a parent that reads the
stream as it comes never notices. Do not start `speak` with `detach` and poll slowly.

## Cancellation

| Op | Where it stops | Worst case |
|---|---|---|
| `speak` | while waiting for `gpu_lock`; before every batch | one batch of 8 frames, about 0.3 s |
| `prepare` | while waiting for `prep_lock`; `motion.py` is killed at once; between stages; every 16 frames while encoding and masking | face finding (`get_landmark_and_bbox`) is one MuseTalk call over all frames and cannot be interrupted (the longest part of a prepare) |

A browser interruption = the parent closes the `/run` stream of the running `speak` (or `POST /cancel/{job}`).
A cancelled `prepare` leaves the previous prepared material in place.

## Changes from the legacy worker, and why

- `look` (an id under a fixed folder) became `look_dir` (the parent owns storage); the RAM cache is keyed by folder
  and variant.
- `/speak`'s binary TLV answer became preview events (`header`, `frame`); the audio comes as a blob reference
  instead of the raw request body. The parent rebuilds the public TLV stream (below).
- `prepare` can take the source as a blob reference; reports stages and progress; can be cancelled.
- `extra_margin` and `quality` are clamped exactly as before; `start` and `size` below 0 become 0.
- `motion.py` is started in its own process group, is killed on cancel and when the worker dies
  (`PR_SET_PDEATHSIG`), and does not receive the worker token.
- After a prepare the worker calls `gc` + `empty_cache` (the face-finding models leave cached blocks behind).
- An odd trailing byte in the PCM is ignored instead of failing with a 500.
- `save: true` (new) writes `speak.mp4` for tests.
- Dropped: FastAPI, the `busy` flag of `/health` (the runtime's `state` and `running` replace it).

Not preserved: nothing in the model path. The legacy answers "The face model is still loading" (503) are now the
protocol's `409 not_loaded`.

---

# What the parent must implement

Everything in `avatar_api.py` (920 lines, the orchestrator on port 9195) and `avatar_settings.py` moves into the
TypeScript server. This section specifies it. Line numbers are `avatar_api.py:NN` unless another file is named.
The two workers are called `face` (this worker) and `voice` (`workers/voice`).

## 1. Power: the two workers as one unit

Legacy: one global `Power` object (`:74-158`) holding one GPU-pool lease for model `avatar`; the pool started both
processes on the leased GPU. Only one avatar may be on, for all users (`MAX_ACTIVE["avatar"] = 1`).

States: `off`, `starting`, `on`, `error` (`stopping` is tested for at `:97` but never set).

**Power on** (`POST /api/power {"on": true}`, `:295-302`, `Power.on` `:95-134`):

1. If the state is `starting`, `on` or `stopping`: do nothing.
2. State `starting`, message "Asking for a GPU". While waiting the message is "Waiting for a free GPU"; once a GPU
   is chosen and the workers load: "Loading the voice and face models on GPU {n}" (`:107-116`).
3. Take a GPU from `eligible_gpus_default` `[1, 2]` (first choice 1) with `vram_mb` 14000 MiB free, making room the
   way the scheduler does for any model. Start **both** workers on that GPU (`CUDA_VISIBLE_DEVICES=<gpu>` for
   each) and `POST /load` both. The legacy pool waited for the face worker (up to 1800 s) and then the voice worker
   (up to 900 s); a failed load of either aborts and stops both (`gpu_pool.py:600-615`).
4. If power was switched off meanwhile: release and stop (`:129-132`). Otherwise state `on`, message
   "Running on GPU {n}", `last_turn = now` (`:133-134`).
5. Failure: state `error`, message `"Could not start: {error}"` cut to 300 characters (`:121-127`).
6. In parallel, wake the language model (`wake_llm`, `:277-292`): if the LLM reports it is not loaded, send a
   1-token request ("Hi", `max_tokens: 1`, thinking off) under `llm_lock`, timeout 900 s, so its cold load (3.5 min
   measured) overlaps the workers' load.

**Power off** (`Power.off`, `:136-150`): state `off` with a reason, forget the GPU and the health snapshot, release
the lease. Reasons shown to users: "Turned off" (user), "Turned off after 15 minutes without conversation",
"The GPU was needed elsewhere, so the avatar was turned off", "The avatar service is restarting" (shutdown; there the
release is done synchronously, `:203-206`).

After release the workers are **not** stopped at once: they linger `idle_ttl_s` = 180 s
(`RETURN_HOME_AFTER_S["avatar"]`), so switching straight back on is instant; a request for the GPU's home model takes
the GPU back immediately. Then unload **both** workers (`POST /unload`; both exit) and return the GPU.

**Watchdog** (`:163-179`), every 3 s while `on`:

- `now - last_turn > 900` s (`AVATAR_IDLE_OFF_S`): power off (reason above). `last_turn` is set at power-on, at the
  start of every turn (`:681`) and at its end (`:888`).
- Otherwise `GET /health` of both workers with a 4 s timeout. Success: store both answers (shown to the page as
  `power.workers = {"face": ..., "voice": ...}`), `misses = 0`. Any failure: `misses += 1`; at **5** consecutive
  misses the workers are considered taken away: power off with "The GPU was needed elsewhere...".

`power.view()` (`:86-89`): `{"state", "message", "gpu", "since", "idle_off_in", "workers"}` where `idle_off_in =
max(0, int(900 - (now - last_turn)))` when `on`, else null.

At start-up, release anything left from an earlier run that ended without releasing (`drop_stale_leases`,
`:190-200`): here, stop avatar/voice workers the server does not know.

Every route that needs the workers answers `409 "The avatar is off. Turn it on first."` unless the state is `on`
(`Power.urls`, `:152-155`).

## 2. The turn: `POST /api/turn`

### 2.1 Request (`TurnRequest`, `:667-675`)

| Field | Type | Meaning |
|---|---|---|
| `session` | string 4..64, `^[A-Za-z0-9_-]+$` | conversation id chosen by the page |
| `settings` | object | cleaned with `S.clean` (`avatar_settings.py:228-248`): known keys only, ranges clamped |
| `text` | string up to 4000, optional | typed message |
| `audio` | base64, optional | what the user said: mono 16-bit PCM at 16 kHz |
| `images` | up to 3 base64 JPEGs | camera pictures, oldest first |
| `say` | string up to 1200, optional | speak exactly this (voice test, opening line): no LLM, nothing remembered |
| `greet` | bool | the call just connected: the avatar opens |
| `cursor` | int | idle-loop frame the page was showing when it sent the request |

Before streaming (`:902-910`): `409` when power is not `on`; `409 "This look is not prepared yet"` when
`<looks>/<settings.look>/prepared/neutral/meta.json` does not exist.

### 2.2 Response framing (TLV)

Headers: `Content-Type: text/event-stream` (so proxies such as Cloudflare pass every chunk on at once; the body is
**not** SSE), `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no` (`:908-910`).

The body is a sequence of frames (`tlv`, `:616-617`):

```
1 byte   kind: 'J' (0x4A), 'A' (0x41) or 'V' (0x56)
4 bytes  payload length, unsigned, big-endian
N bytes  payload
```

| Kind | Payload |
|---|---|
| `J` | one JSON object, UTF-8 (`event()`, `:620-621`) |
| `A` | 4 bytes segment id (unsigned big-endian), then the whole sentence's audio: mono 16-bit little-endian PCM, 24 kHz (`:851`) |
| `V` | 4 bytes segment id (big-endian), 4 bytes frame number within the segment (big-endian, from 0), then one JPEG (`:855`; the frame number came from the face worker, `face_worker.py:328`) |

### 2.3 JSON events

| `type` | Fields | Sent when | Line |
|---|---|---|---|
| `nothing` | | no text was heard (and it is not a greeting); the turn ends with `done` right after | `:718-720` |
| `user` | `text` | the user's words are known (typed, or after speech to text) | `:722` |
| `noticed` | `sense: "heard"`, `text` | a tone-of-voice note was made, `hear_tone` and `show_seen` are on, the turn had audio | `:723-728` |
| `noticed` | `sense: "saw"`, `text` | a glance result was used and `show_seen` is on (`:738-741`); or, with pictures attached and not a greeting, the fixed text "looking carefully at the camera" (`:752-753`) | |
| `notice` | `text` | the LLM is not loaded: "The language model is starting up. The first answer can take a few minutes; after that it is quick." | `:747-749` |
| `text` | `delta` | every piece of the reply as the LLM streams it, with the leading expression tag removed | `:807` |
| `seg` | `id`, `text`, `frames`, `start`, `cycle`, `sr`, `rate`, `variant` | a sentence's video header arrived; immediately followed by its `A` frame | `:848-851` |
| `done` | `timings` | all three tasks finished normally | `:871` |
| `error` | `message` (up to 300 characters) | any task failed | `:876` |

`seg` fields: `id` = segment number in this turn from 0; `text` = the sentence as spoken; `frames` = video frames
of this segment; `start` = idle-loop frame the first one is composed on (already modulo `cycle`); `cycle` = length
of the idle loop in frames; `sr` = 24000; `rate` = `round(rate.fps, 1)`, the server's running estimate of how fast
frames arrive from the face worker (a process-wide value starting at 25.0, a hint for the page's buffer);
`variant` = expression used for this segment.

Order on the wire for one segment: `J seg`, `A`, then its `V` frames 0..frames-1. `text` events of later sentences
interleave freely. After the last frame: `J done` (or `J error`), then the body ends.

### 2.4 Three concurrent tasks

`turn_stream` (`:678-899`) runs three tasks joined by queues:

```
brain --(sentences: unbounded)--> mouth --(audio_q: max 2)--> face --\
   \------------------------------------------------------------------>-- out (max 48) --> HTTP body
```

`audio_q`'s size of 2 keeps the voice at most two sentences ahead of the face; `out`'s 48 gives back-pressure from
a slow client. Each producer ends its queue with a null marker in a `finally` (`:771-772`, `:822-823`).

State per turn: `t0` (monotonic start), `timings`, `spoken` (sentences fully animated), `user_text`, `raw` (the
reply exactly as the model wrote it, and `whole`: everything was spoken), `mood` (current expression, starts at
`settings.resting`).

#### brain (`:693-772`)

1. `say` given: put `(speakable(say), mood)` on `sentences` and finish (`:695-697`).
2. `text` = typed text, trimmed. With `audio` (`:700-710`):
   - decode base64; if it is at least 2 s (`16000 * 2 * 2` bytes) keep its first 30 s in `session.spoke`, dropping the
     oldest clips while the total exceeds 90 s (material for "voice from this call");
   - **voice op `stt`**: `{"audio": <the PCM>, "format": "pcm_s16le_16k", "language": settings.listen_language}`,
     timeout 60 s. `text = metadata.text.trim()`, `heard_tone = metadata.tone`;
   - `timings.heard`.
3. Take the pending glance of the session (`session.glance`, section 4) and clear it (`:713-714`).
4. `greet`: `text` = "(The call has just connected. Greet the user the way your role would and start the
   conversation.)"; pictures = the last image if `see_user` (`:715-717`).
   Else if `text` is empty: emit `nothing`, finish (`:718-720`).
   Else (`:721-742`): emit `user`. If the turn had audio and `hear_tone`: `tone = S.describe_tone(heard_tone, text,
   session.tone)` (`avatar_settings.py:352-392`; it also updates the speaker's baseline in `session.tone`); if not
   empty add the note `[Their voice: {tone}]` and, with `show_seen`, emit `noticed/heard`.
   If `S.wants_careful_look(settings, text, typed = no audio)` (`avatar_settings.py:340-349`) and there are images:
   pictures = the last `careful_frames` images; with more than one add the note "[The camera pictures are in time
   order, taken while they spoke; the last one is now]". Otherwise, if a glance is pending: wait at most 1.0 s for
   it **without cancelling it**; a result is put first in the notes as `[You see on their camera: {seen}]` and, with
   `show_seen`, emitted as `noticed/saw`; `timings.looked`.
5. `said = notes joined with newlines, then text`; `user_text = said` (`:743-744`).
6. `system, budget = S.build_prompt(settings)` (`avatar_settings.py:255-315`); `history = history_for(session)`
   (section 3). If the LLM is not loaded emit `notice` (`:745-749`).
7. User content is `said`, or with pictures an array `[{"type": "text", "text": said}, {"type": "image_url",
   "image_url": {"url": "data:image/jpeg;base64,..."}}, ...]` (`:750-755`).
8. Request (`:756-759`): `{"model": <active model>, "stream": true, "max_tokens": budget, "temperature":
   round(0.2 + creativity / 100, 2), "top_p": 0.95, "messages": [system, ...history, user],
   "chat_template_kwargs": {"enable_thinking": false}}`.
9. Take `llm_lock`, wait `llm_free()` (section 5), set `timings.asked`, stream the reply, release the lock
   (`:760-768`).
10. Whatever is left in the sentence cutter goes out as a last sentence (`:769-770`).

Streaming the reply (`stream_reply`, `:774-809`): read SSE lines; skip lines not starting with `data:` or ending
with `[DONE]`; `delta = choices[0].delta.content`; skip empty. A non-200 answer fails the turn with
"The language model answered {status}: {first 200 characters}". For each delta:

- append to `raw`; set `timings.thought` once (first token);
- **expression tag**, only at the start of the reply (`:793-806`): collect deltas in a buffer; when
  `TAG = ^\s*\[([A-Za-z]+)\]\s*` matches, and `settings.expressions` is on and the word (lower-cased) is one of
  the five variants, `mood` becomes it; the tag is removed either way and the rest of the buffer is the delta.
  While the buffer (left-trimmed) starts with `[` and is shorter than 24 characters, wait for more. Otherwise there
  is no tag: the buffer is the delta;
- emit `text` with the delta; feed it to the sentence cutter; each finished sentence goes on `sentences` as
  `(speakable(piece), mood)`.

#### Sentence cutting (`Sentences`, `:636-664`; regexes `:624-633`)

```
ENDS        = ([.!?…]+["'”’)\]]*)(\s+)
CLAUSE      = ([,;:—–])(\s+)
SPOKEN_JUNK = [*_#`~>|]+|\[[^\]]{0,80}\]|\([^)]{0,3}\)|[\U0001F000-\U0001FAFF☀-➿️]
speakable(text) = replace SPOKEN_JUNK by a space, collapse whitespace, trim
```

`feed(delta)`: append to the buffer. For every `ENDS` match in the buffer, the piece from the previous cut to the
end of the punctuation is a sentence **unless** its trimmed length is under 12 characters (then it rides with the
next one: "Hi!"). The buffer keeps what follows the last cut. Only while no sentence has been produced in the whole
turn yet (`first`), and none came out of this call: take the first `CLAUSE` match whose punctuation ends at
position 28 or later, and if at least 8 more characters follow it, cut there (the avatar starts speaking about a
second sooner). After the first piece of any kind, only `ENDS` cuts. `rest()` returns the trimmed remainder at the
end of the stream.

#### mouth (`:811-823`)

For each `(text, variant)` from `sentences`, in order, one at a time:

1. Skip it if it has no word character (`\w`).
2. **voice op `tts`** with `spec = S.tts_params(settings, text[:1200])` plus `"stream_pcm": true`, timeout 120 s
   (`avatar_settings.py:395-402`):

   | Spec field | From settings |
   |---|---|
   | `text` | the sentence, first 1200 characters |
   | `engine` | `engine` (`kokoro` \| `chatterbox`) |
   | `voice`, `voice2` | `voice`, `voice2` |
   | `blend` | `blend / 100` |
   | `sample` | legacy: the voice id `sample`. Now: `""` when empty, else `{"path": "<voices dir>/<id>.wav"}` |
   | `speed`, `pitch` | `speed`, `pitch` |
   | `tone` | `tone / 100` |
   | `gain` | `volume / 100` |
   | `exaggeration` | `round(0.25 + 0.85 * emotion / 100, 3)` |
   | `cfg` | `round(0.2 + 0.6 * stability / 100, 3)` |
   | `temperature` | `round(0.4 + 0.8 * variation / 100, 3)` |
   | `pad_ms` | `int(pause_ms)` |

3. The audio is the `data` of the single `preview` event with `kind: "audio"` (base64 of mono s16le 24 kHz PCM).
   `speech.wav` in the job's output dir can be ignored and the dir deleted. An `error` event fails the turn with
   its message (first 200 characters; legacy fallback text "The voice could not be made").
4. Set `timings.voiced` once; put `(text, pcm, variant)` on `audio_q`.

#### face (`:825-860`)

`seg = 0`, `cursor = null`. For each `(text, pcm, variant)` from `audio_q`:

1. First sentence only: `cursor = req.cursor + int((now - t0 + 0.45) * 25)` — where the page's idle loop will be
   when these frames reach the screen (`:829-830`).
2. **face op `speak`**: `{"look_dir": "<looks>/<settings.look>", "variant": variant, "sr": 24000, "start": cursor,
   "size": int(settings.size), "quality": int(settings.picture_quality), "audio": <the PCM>}`, timeout 300 s
   (`:831-834`). Pass the PCM as base64 or as `{"path"}` of a file in the job's dirs.
3. Read the event stream as it arrives:
   - `preview` `kind: "header"`: `frames = event.frames`, `started = now`; emit `J seg` (`id: seg`, `text`,
     `frames`, `start: event.start`, `cycle: event.cycle`, `sr: 24000`, `rate: round(rate.fps, 1)`,
     `variant: event.variant`), then the `A` frame: `u32be(seg) + pcm` (`:845-851`);
   - `preview` `kind: "frame"`: `got += 1`; set `timings.seen` once; emit `V`:
     `u32be(seg) + u32be(event.index) + base64decode(event.data)` (`:852-855`);
   - `error`: fail the turn with "The face could not be animated: {message}" (`:835-837`);
   - `result`: the segment is complete.
4. After the stream (`:856-860`): if a header came and `got > 12`:
   `rate.fps = 0.7 * rate.fps + 0.3 * min(60, got / max(0.05, now - started))`. Then `spoken.push(text)`,
   `cursor += frames`, `seg += 1`.

So segment n starts on idle frame `(req.cursor + int((elapsed + 0.45) * 25) + frames of segments 0..n-1) % cycle`
and the idle loop continues without a jump from one sentence to the next. The page plays `V` frame k of a segment at
`k / 25` s into that segment's audio.

#### Ending (`run`, `:862-880`; generator `finally`, `:886-899`)

- All three tasks finished: `raw.whole = true`, `timings.done`, log one `turn {...}` line (timings plus `voice`,
  `camera`, `pictures`, `spoke`, `history`, `reply_chars`), emit `done`.
- A task failed: emit `error` (message up to 300 characters), cancel the other tasks.
- Always, also on interruption: `last_turn = now`, then the memory rules of section 3.

`timings` keys, each "seconds since the turn started", rounded to 2 decimals: `heard` (speech to text done),
`looked` (glance wait over), `asked` (LLM request sent), `thought` (first token), `voiced` (first sentence's audio
ready), `seen` (first video frame), `done`. Keys that did not happen are absent.

### 2.5 Interruption

The page interrupts by aborting the HTTP request. The legacy generator's `finally` cancels the runner, which
cancels the three tasks and closes their upstream connections (`:883-887`). In Moon-Pie:

- close the `/run` stream of the running `speak` (or `POST /cancel/{job}`): it stops before the next batch;
- close the `/run` stream of a running `tts` / `stt` the same way;
- close the LLM stream (but see section 5: the LLM may still be finishing that request);
- then apply the memory rules: what was actually spoken is remembered.

Worker jobs of one turn never outlive it: do not use `detach`.

### 2.6 Worker job plumbing

Every `/run` needs a `job_id` and an `output_dir`. Use a scratch folder per turn (for example
`$MOONPIE_HOME/outputs/avatar/turns/<turn id>/<n>`) and delete it when the turn ends; `stt` and `speak` write
nothing, `tts` writes `speech.wav`. `stream: true` always.

Capacity: the voice worker runs one `tts` and one `stt` at a time and accepts 2 model jobs; the face worker runs one
`speak` (and one `prepare`). Within one turn the calls are sequential per kind, so `429 at_capacity` only happens
when something else uses the voice worker (a public `/v1/audio/speech` job): retry after the `Retry-After` second,
or keep such jobs off the avatar's replica while it is on.

## 3. Session memory (`:521`, `:544-561`, `:886-899`)

In RAM, keyed by `session`: `{"messages": [], "t": last use, "tone": {} (speaker baseline for describe_tone),
"glance": pending glance task, "start": 0, "spoke": [PCM clips]}`.

At the end of every turn (finished, failed or interrupted):

- Remember the exchange only if `user_text` was set, the turn was not a `say`, and (`spoken` is not empty or it was
  not a greeting) (`:889`). Append `{"role": "user", "content": user_text}` and `{"role": "assistant", "content":
  said_all}` where `said_all` = the raw reply (trimmed) when it was spoken to the end and is not empty, else the
  spoken sentences joined by spaces, else "(interrupted before speaking)" (`:892-894`). A reply spoken to the end is
  kept exactly as the model wrote it (with its tag), so the next prompt starts with text the LLM has already read.
- More than 400 messages: drop the first 200 and lower `start` by 200, not below 0 (`:895-897`).
- Drop sessions unused for 7200 s (`:898-899`). `POST /api/reset {"session"}` drops one (`:917-920`).

`history_for(session, settings)` (`:551-561`) — the window moves in steps, not every turn, because the LLM reuses
its work only while the prompt starts the same way (re-reading 900 tokens costs about 3 s):

```
keep = settings.memory * 2                    # messages
if keep == 0: return []
start = min(session.start, len(messages))
if len(messages) - start > keep + max(8, keep // 2): start = len(messages) - keep
session.start = start - start % 2
return messages[session.start:]
```

## 4. The camera glance (`:571-613`)

`POST /api/observe {"session", "settings", "image"}` (image: base64 JPEG, 100..600000 characters): the page sends
one picture as the user starts a sentence. Answer `{"ok": false}` when `see_user` is off, power is not `on`, or the
session's previous glance is still running (one at a time, never abandoned half-way). Otherwise start the glance in
the background, store it in `session.glance`, answer `{"ok": true}`.

The glance is asked as the next message of the same conversation (same system prompt and history, so the LLM's
prompt cache survives): user content = text "(This is not the user speaking. It is your own eyes: one picture from
their camera, taken just now. {S.observe_prompt(settings)} Write only those notes: no expression tag, no reply to
the user.)" plus the image; `stream: false`, `max_tokens: 90`, `temperature: 0.2`, thinking off, timeout 30 s, under
`llm_lock` after `llm_free()`. Result: `speakable(reply with a leading tag removed)`, first 400 characters. It is
not stored in the history; the next turn's brain uses it (step 4 above).

## 5. The LLM-concurrency rule (`:521-541`, `README.md` "Never two requests to Strata at once")

The avatar never has two of its own LLM requests in flight, and never sends one while the LLM is busy with anything:

- `llm_lock`: one mutex around every LLM call of the avatar (reply, glance, wake-up). The reply holds it for the
  whole stream.
- `llm_free(limit = 20 s)`, called with the lock held just before sending: poll every 50 ms until the LLM has no
  request in flight (legacy: the pool's `llm` queue is empty), give up after 20 s, and return at once if the check
  itself fails. This also covers a reply the user interrupted (the LLM is still finishing it) and other users of the
  model.
- A glance is never cancelled and a second one never starts while one runs.

Reason: the legacy LLM (Strata) sent a request that arrived while another was running to a second copy of the model
on GPU 1 or 2, which first had to load (minutes, and other models were moved out): measured 37 s instead of 2 s.

## 6. Preparing a look (`:397-431`; rows `:224-248`; upload `:365-385`)

`POST /api/looks/{look}/prepare {"chin": 10, "expressions": true, "force": false}`:

1. Unknown look: 404. Power not `on`: 409.
2. One preparation at a time for the whole service: if one is running answer `{"status": "busy", "look": <that
   look>}`.
3. Set `preparing = {"look": look, "variant": "neutral", "error": null, "error_look": null}`, answer
   `{"status": "preparing", "look": look}` and run in the background, for `v` in `neutral, happy, serious,
   surprised, sad` in that order:
   - `preparing.variant = v`;
   - **face op `prepare`**: `{"look_dir": "<looks>/<look>", "variant": v, "extra_margin": chin, "force": force}`,
     timeout 1200 s;
   - on an `error` event: if `v` is `neutral`, `preparing.error = message[:300]` and `preparing.error_look = look`;
     stop the loop either way (a look made from a clip answers 409 for `happy`, which silently ends it);
   - stop after `neutral` when `expressions` is false;
   - an exception while `v` is `neutral`: `preparing.error = "Preparing failed: {e}"[:300]`, `error_look = look`;
   - finally `preparing.look = null`.

   Neutral comes first so the look is usable while the other expressions follow.
4. The page polls `GET /api/state`, which returns `preparing` and the look rows.

Look row (`:224-248`): for each variant read `prepared/<v>/meta.json`; `prepared` = neutral exists; `chin` =
neutral's `extra_margin`; `still` = no `source.mp4|mov|webm|mkv`; `variants` = those whose `extra_margin` equals
`chin`; `frames`, `width`, `height` from neutral.

Upload (`:365-385`): extension must be png, jpg, jpeg, webp, mp4, mov, webm or mkv (422 "Use a picture (PNG, JPG,
WebP) or a short clip (MP4, MOV, WebM)"); at most 120 MB (413 "The file is larger than 120 MB"); id =
`<slug of name, 24 chars>-<6 hex>`; store as `<look_dir>/source<ext>`; make `poster.jpg`
(`ffmpeg -i source -frames:v 1 -vf scale='min(512,iw)':-2`; failure: 422 "That file could not be read as a picture or
clip"); write `look.json` `{"id", "name" (40 chars), "builtin": false}`. Then call `prepare` without `source`: the
worker finds `source.*` itself.

Serving (`:346-362`): poster = first existing of `prepared/neutral/poster.jpg`, `poster.jpg`, `portrait.png`;
idle clip = `prepared/<variant>/idle.mp4` (409 "This look is not prepared yet" when missing).

The chin setting changes `extra_margin`, which re-prepares the look (the skip test compares it).

## 7. Voices (`:434-517`)

**List** (`GET /api/voices`, `:445-460`): `{"kokoro": rows, "samples": [{"id", "name"}, ...]}`. When power is
`on`: **voice op `voices`** (legacy timeout 5 s), take `metadata.kokoro`, and store it in a cache file
(`kokoro-voices.json`). When off or on failure: the cache file; without one, the single row
`{"id": "af_heart", "name": "Heart", "language": "English (US)", "gender": "female"}`. (The op also answers on an
unloaded worker with the built-in 36; cache only lists whose `metadata.source` is `hub`.)

**Add** (`POST /api/voices`, multipart `file`, `name`; `:463-486`): over 40 MB: 413 "The recording is larger than
40 MB". Id = `v` + 8 hex digits. **voice op `make_voice_sample`** `{"audio": {"path": <upload>}}`; on success copy
`sample.wav` to `<voices>/<id>.wav` and write `<voices>/<id>.json` `{"id", "name": name.trim()[:40] or "My voice"}`.
An `invalid_spec` error is the legacy 422 with the same message. This op needs no loaded model.

**From this call** (`POST /api/voices/from-call {"session", "name"}`, `:489-508`): take `session.spoke` (the clips
kept by the brain, step 2), longest first, until at least 20 s (`16000 * 2 * 20` bytes) are picked. Under 6 s in
all: 422 "Not enough of your voice yet: say a few more sentences to the avatar (about 10 seconds in all), then try
again". Join the clips with 150 ms of silence (`16000 * 2 * 15 // 100` zero bytes) and run `make_voice_sample` with
`"input_format": "pcm_s16le_16k"`.

**Delete** (`:511-517`): id must match `v[0-9a-f]{8}`; remove both files.

**Use**: `settings.sample` holds the id; the mouth passes `{"path": "<voices>/<id>.wav"}` (section 2.4).

## 8. The rest of the legacy API

Not worker-related, listed for completeness: `GET /api/schema` (`S.SCHEMA`, `S.DEFAULTS`), `GET /api/state`
(`{"power", "looks", "preparing", "llm": {name, label, healthy, loaded}, "rate"}`, `:256-263`), presets
(`:305-336`), `DELETE /api/looks/{look}` (403 for built-in looks), key check (`:55-70`). `avatar_settings.py` holds
every setting, the prompt builder and the presets and must be ported as data.
