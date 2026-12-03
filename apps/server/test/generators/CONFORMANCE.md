# Generators: conformance with the legacy services

What each legacy service did (read from its source under the legacy runtime root, `$MOONPIE_RUNTIME`), what Moon-Pie does, the test
that proves it, and the status:

- **identical**: same route, fields, defaults, limits, wording and answer shape.
- **changed**: deliberately different; the reason is given.
- **GPU**: the API side is identical and tested; the part a model produces cannot be verified with the GPU-free
  stand-in worker and is on the staging checklist at the end.

Legacy errors are FastAPI's `{"detail": "..."}`; on the `studio:<kind>` listeners and `/avatar/api/*` Moon-Pie answers
the same body. Pydantic's field-error lists (`{"detail": [{loc, msg, type}]}`) are one sentence here (**changed**, on
every service: the pages only show the text). Job ids are `img_` / `a3d_` / `snd_` / `vid_` + 20 characters instead of
UUIDs (**changed**: one id space for all kinds), and a key sees only its own jobs (**changed**: security).

## Tests

| Id | File | Test |
|---|---|---|
| P1 | `avatar-parity.test.ts` | avatar_settings.py: schema, defaults, presets, clean, build_prompt, observe_prompt, tts_params, wants_careful_look, describe_tone |
| P2 | `avatar-parity.test.ts` | avatar_api.py: speakable, the sentence cutter, the expression tag, the memory window and the frame encoding |
| A1 | `avatar.test.ts` | cleans settings: known keys only, ranges clamped, options checked, text cut |
| A2 | `avatar.test.ts` | builds the legacy system prompt and voice parameters from the settings |
| A3 | `avatar.test.ts` | cuts a streamed reply into sentences (the first may end at a comma), strips the expression tag, frames as TLV |
| A4 | `avatar.test.ts` | serves every call of the legacy page under /avatar/api on the full listener, with the avatar scope |
| A5 | `avatar.test.ts` | looks: upload with an ffmpeg poster, list (built-in first), poster, idle, delete; uploads are private to their owner |
| A6 | `avatar.test.ts` | voices: the fallback list while off; a sample is made with ffmpeg (also while off); samples are private to their owner |
| A7 | `avatar.test.ts` | power on takes a GPU through the pool; looks are prepared in the background, neutral first |
| A8 | `avatar.test.ts` | a turn streams the legacy frames: J seg, A, then its V frames per sentence, and J done; `say` speaks exactly the text |
| A9 | `avatar.test.ts` | the reply is streamed from the LLM token by token: the tag sets the expression, speech starts at the first clause, the exchange is remembered |
| A10 | `avatar.test.ts` | hears the tone of voice, glances at the camera in the background, looks carefully when asked, and makes a voice from the call |
| A11 | `avatar.test.ts` | a client that goes away cancels the turn; power off gives the GPU back after the idle time |
| A12 | `avatar.test.ts` | is switched off when the GPU is needed elsewhere |
| R1 | `conformance.test.ts` | 3d rules: transparency and black-border checks of studio_api.decode_image |
| R2 | `conformance.test.ts` | video rules: frame count, keyframe positions and the automatic aspect of video_api.py |
| R3 | `conformance.test.ts` | 3d gpu rule: a granted slot on an excluded GPU is refused |
| I1 | `conformance.test.ts` | image: defaults (seed 42, 1024 x 1024, 4 steps), variations use seed + n, an explicit null seed is random |
| I2 | `conformance.test.ts` | image: every limit of GenerateRequest and create_generation, with the legacy sentences |
| I3 | `conformance.test.ts` | image: reference editing with up to four pictures, by upload and by prior job id; kind and parent are kept |
| I4 | `conformance.test.ts` | image: the library, /thumb, /file, /derive, /cutout and delete behave as flux_api.py |
| I5 | `conformance.test.ts` | image: the queue holds 12 active images, then answers 429 as the legacy service |
| D1 | `conformance.test.ts` | 3d: the input pictures are checked at submit; the 202 answer says whether a black background was removed |
| D2 | `conformance.test.ts` | 3d: multi-view inputs, engines, resolutions, sampler parameters, variations and the queue limit |
| D3 | `conformance.test.ts` | 3d: preview with mesh statistics headers, every export format, the asynchronous export flow, thumbnails and the library |
| D4 | `conformance.test.ts` | 3d GPU 3 rule: a PBR bake over the budget is not run on GPU 3; a small one is |
| S1 | `conformance.test.ts` | sound: engine selection (MOSS, Stable Audio 3), defaults per engine, the seconds caps and the request limits |
| S2 | `conformance.test.ts` | sound: audio in wav, flac, mp3 and ogg with the export options; clip, peaks, naming and delete |
| V1 | `conformance.test.ts` | video: text, image, keyframe (first / middle / last frame) and reference modes; what the Easy and Advanced forms send |
| V2 | `conformance.test.ts` | video: every limit of VideoRequest and the picture checks, with the legacy sentences |
| V3 | `conformance.test.ts` | video: progress stage names, files, last-frame, and cancel as video_api.py (failed, stage cancelled, error Cancelled) |
| V4 | `conformance.test.ts` | video RAM gate: a job that waits for host RAM says so in the legacy words |
| T1 | `conformance.test.ts` | voice: /v1/audio/speech is the OpenAI call (formats, errors, stream_format) and /v1/audio/voices lists the voices |
| T2 | `conformance.test.ts` | voice: speech uses the avatar's voice process while the avatar is on, instead of loading a second copy |
| X1 | `conformance.test.ts` | auth: every generator route declares its rule to the registry: one scope per kind, any generator scope on the shared job surface |
| X2 | `conformance.test.ts` | usage: every job writes a usage event in the units the monitor counts, including what the legacy stack never recorded |
| L1 | `legacy.test.ts` | studio:&lt;kind&gt; > documents exactly the routes of the legacy service, and every one of them exists |
| L2 | `legacy.test.ts` | studio:&lt;kind&gt; > every /v1 route needs the bearer key and answers 401 {"detail": "Missing or invalid bearer token"} without it |
| L3 | `legacy.test.ts` | studio:&lt;kind&gt; > creates jobs with the legacy answer, and reports them in the legacy job object with the legacy status words |
| L4 | `legacy.test.ts` | health answers in the shape of each legacy service / model lists answer in the shape of each legacy service |
| L5 | `legacy.test.ts` | 3d: list, glb, geometry, preview, export (sync and the async export-id flow), parts, thumbnail, delete |
| M1 | `import-legacy.test.ts` | --dry-run counts per kind and writes nothing |
| M2 | `import-legacy.test.ts` | --apply registers everything for the owner, with original timestamps and metadata, by hard link; the legacy files are untouched |
| M3 | `import-legacy.test.ts` | can be repeated: what is already there is skipped; deleting an imported job leaves the legacy file alone |
| M4 | `import-legacy.test.ts` | the CLI: moonpie-server import-legacy-outputs --dry-run \| --apply |

P1 and P2 run the legacy Python itself (`avatar_settings.py` imported as is; the pure helpers of `avatar_api.py`
lifted from its syntax tree) and compare results value for value; they are skipped on a machine without the legacy
tree.

## 1. Avatar (`avatar/avatar_api.py`, `avatar/avatar_settings.py`, `avatar/ui/app.js`)

Served at `/avatar/api/*` and `/avatar/health` on `full` listeners (the path the legacy front door used) and, with
Moon-Pie error shapes, at `/v1/avatars/*`. Line numbers are `avatar_api.py`.

### Routes

| Legacy | Moon-Pie | Test | Status |
|---|---|---|---|
| `GET /health` `{ok, service, power, gpu}` (:215) | `GET /avatar/health`, open | A4, A7 | identical |
| key check: any key the LLM accepts, 401 "A valid Strata API key is required" (:55-70) | key or session with the `avatar` scope; 401 `{"detail": "A valid API key with the avatar scope is required"}`, 403 without the scope | A4 | changed: Moon-Pie keys are scoped |
| `GET /api/schema` `{groups, defaults}` (:251) | same | A4, P1 | identical (compared with `S.SCHEMA` / `S.DEFAULTS`) |
| `GET /api/state` `{power, looks, preparing, llm, rate}` (:256) | same keys; `llm` = `{name, label, healthy, loaded}` of the avatar's LLM model | A5, A7 | identical shape; `llm.name` is the Moon-Pie model id |
| `POST /api/power {on}` (:295) → `power.view()` `{state, message, gpu, since, idle_off_in, workers}` | same; on = pin the `avatar` model in the pool, off = unpin | A4, A7, A11 | identical; messages "Asking for a GPU", "Waiting for a free GPU", "Loading the voice and face models on GPU n", "Running on GPU n", "Turned off", "Could not start: …" |
| power on wakes the LLM with a 1-token request under the lock (:277-292) | same, through the gateway (`runJson`) | — | identical logic; needs a cold LLM to observe |
| watchdog: idle off after `AVATAR_IDLE_OFF_S` (900 s), off after 5 missed health checks (:163-179) | same (`generators.avatar.idle_off_s`); a "miss" is the replica not being ready | A12 | identical; "Turned off after N minutes without conversation", "The GPU was needed elsewhere, so the avatar was turned off" |
| `power.workers = {face, voice}` health answers | `{face, voice}` = `{state, gpus}` of the replica | — | changed: the pool owns the workers' health; the page only shows it |
| `GET /api/presets` `{presets: S.PRESETS + user}` (:313) | same | A4, P1 | identical (five built-in presets compared with `S.PRESETS`) |
| `POST /api/presets {name 1..60, settings}` → row; same name replaces (:323) | same; id `user-<8 hex>` | A4 | identical; a preset belongs to its creator (see "State") |
| `DELETE /api/presets/{id}` → `{ok: true}` (:333) | same | A4 | identical |
| `GET /api/looks/{look}/poster` (prepared poster, `poster.jpg`, `portrait.png`), `Cache-Control: private, max-age=60`, 404 "Unknown look" / "No picture yet" (:346) | same | A5, A7 | identical |
| `GET /api/looks/{look}/idle?variant=` `video/mp4`, `no-cache`, 404 "Unknown expression", 409 "This look is not prepared yet" (:355) | same | A5, A7 | identical |
| `POST /api/looks` multipart `file`, `name`: extension list, 120 MB, id `<slug 24>-<6 hex>`, `source<ext>`, ffmpeg poster (`scale='min(512,iw)':-2`), `look.json` (:365-385) | same, same ffmpeg command | A5 | identical; 422 "Use a picture (PNG, JPG, WebP) or a short clip (MP4, MOV, WebM)", 413 "The file is larger than 120 MB", 422 "That file could not be read as a picture or clip" |
| `DELETE /api/looks/{look}`, 403 "Built-in looks cannot be deleted" (:388) | same | A5 | identical |
| `POST /api/looks/{look}/prepare {chin 10, expressions true, force false}`: one at a time (`{status: "busy"}`), neutral first, then the other four; stops quietly at the first failure; error kept only for neutral (:403-431) | same, as jobs on the face worker (`prepare`) | A7 | identical; **GPU** for what MuseTalk / LivePortrait make |
| `GET /api/voices` `{kokoro, samples}`: from the voice worker when on (cached), else cache, else the single fallback row (:445) | same | A6, A7, A11 | identical |
| `POST /api/voices` multipart `file`, `name`: 40 MB, `make_voice` (ffmpeg highpass, silenceremove, loudnorm, 20 s, mono 24 kHz), under 3 s refused (:463-486) | same ffmpeg command, run in the server, so it works while the avatar is off as before | A6 | identical; 413 "The recording is larger than 40 MB", 422 "That recording could not be read, or holds less than 3 seconds of speech" |
| `POST /api/voices/from-call {session, name}`: longest kept clips first until 20 s, 150 ms gaps, under 6 s refused (:494-508) | same | A6, A10 | identical; 422 "Not enough of your voice yet: say a few more sentences to the avatar (about 10 seconds in all), then try again" |
| `DELETE /api/voices/{vid}`, 404 "Unknown voice" for a bad id (:511) | same | A6, A10 | identical |
| `POST /api/observe {session, settings, image 100..600000}` → `{ok}`; false when `see_user` is off, power is off or a glance runs (:602) | same | A5, A10 | identical |
| `POST /api/turn` (:902) | same; see below | A8-A11 | identical |
| `POST /api/reset {session}` → `{ok: true}` (:917) | same | A4, A9 | identical |
| `GET /`, `/ui/*` (the page) | not served by this module: the web app owns the page | — | changed: `apps/web` |

### The turn (`TurnRequest` :667-675, `turn_stream` :678-899)

| Legacy | Moon-Pie | Test | Status |
|---|---|---|---|
| fields `session` (4..64, `[A-Za-z0-9_-]`), `settings`, `text` ≤ 4000, `audio` (base64 PCM s16le 16 kHz), `images` ≤ 3, `say` ≤ 1200, `greet`, `cursor` | same, 422 otherwise | A8 | identical |
| 409 "The avatar is off. Turn it on first."; 409 "This look is not prepared yet" before the stream | same | A5, A7, A8 | identical |
| headers `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no` | same | A8 | identical |
| frame = kind byte + uint32 BE length + payload; `J` JSON, `A` = uint32 segment + PCM s16le 24 kHz, `V` = uint32 segment + uint32 frame + JPEG (:616, :851, :855) | same bytes | A3, A8, P2 | identical |
| order per sentence: `J seg`, `A`, its `V` frames 0..n-1; `text` deltas interleave; last `J done` or `J error` | same | A8, A9 | identical |
| `J nothing` then end when nothing was heard (:718) | `J nothing`, `J done` | A8 | identical (the legacy stream also ends with `done`) |
| `J user {text}` (:722) | same | A9, A10 | identical |
| `J noticed {sense: "heard", text}` from `describe_tone` when `hear_tone` and the turn had audio; note `[Their voice: …]` (:723-728) | same | A10, P1 | identical |
| `J noticed {sense: "saw"}`: the glance result (waited for at most 1 s, never cancelled), note `[You see on their camera: …]` first; or "looking carefully at the camera" with pictures attached (:729-753) | same | A10 | identical |
| careful look (`wants_careful_look`): last `careful_frames` pictures as `image_url` parts; note about time order for more than one | same | A10, P1 | identical |
| `J notice` "The language model is starting up. …" when the LLM is not loaded (:747) | same sentence | — | identical logic; needs a cold LLM to observe |
| greeting text "(The call has just connected. Greet the user the way your role would and start the conversation.)" (:716) | same | A9 | identical |
| LLM request: `stream: true`, `max_tokens` = budget of the answer length, `temperature = round(0.2 + creativity / 100, 2)`, `top_p 0.95`, thinking off, `[system, ...history, user]` (:756-759) | same body, through `LlmGateway.runStream` in process, as the caller (queued, fair, accounted as `/avatar/api/turn`) | A9 | identical request; changed transport (no HTTP hop, no second key check) |
| system prompt = `S.build_prompt(settings)` | `buildPrompt`, verbatim port | A2, A9, P1 | identical (string equality with the legacy function over 13 settings sets) |
| token streaming: each delta is a `J text {delta}`; the leading `[tag]` is taken out and sets the expression when `expressions` is on (:793-806) | same (`ExpressionTag`) | A3, A9, P2 | identical |
| sentence cutting: `ENDS`, pieces under 12 characters ride on, the first piece may end at a clause mark at 28+ with 8 more behind it (:636-664) | `Sentences`, same regexes | A3, A9, P2 | identical (35 chunkings compared with the legacy class) |
| `speakable()` strips markdown marks, brackets, short parentheses, emoji (:624-630) | same regex | A3, P2 | identical |
| mouth: one sentence at a time to the voice worker with `S.tts_params` (`text[:1200]`), skipped without a word character; failure text from the worker, else "The voice could not be made" (:811-823) | same, op `tts` with `stream_pcm`; `sample` id → the sample's path | A2, A8, A10, P1 | identical; **GPU** for the speech itself |
| face: `speak` with `start = cursor`, first `cursor = req.cursor + int((elapsed + 0.45) * 25)`, then `+= frames`; `seg` fields `id, text, frames, start, cycle, sr 24000, rate, variant`; `rate` = running frames per second (0.7 / 0.3, capped at 60, after more than 12 frames) (:825-860) | same | A8, A9 | identical; **GPU** for the frames |
| three tasks joined by queues (`audio_q` 2: speech at most two sentences ahead of the face; `out` 48: back-pressure) | brain / mouth / face tasks, `audio_q` of 2; back-pressure from the socket itself | A9 | identical behaviour; the 48-frame buffer is the socket's write buffer |
| first speech before the reply is complete | first `seg` precedes the last `text` delta | A9 | identical; **GPU** for the time to first word |
| `J done {timings}` keys `heard, looked, asked, thought, voiced, seen, done` (those that happened) | same | A8, A9, A10 | identical |
| `J error {message[:300]}`; "The language model answered {status}: {detail}", "The face could not be animated: …" | same | A8, A9 | identical |
| interruption = the client closes the request: tasks cancelled, worker calls closed (:883-887) | same: step jobs are cancelled, the LLM stream is cut | A11 | identical |
| memory (:889-899): the exchange is kept when something was said (not a `say`); the reply as written when spoken to the end, else the spoken sentences, else "(interrupted before speaking)"; 400 / 200 trim; sessions dropped after 2 h | same | A9, P2 | identical |
| `history_for`: the window moves in steps (:551-561) | `historyFor` | P2 | identical |
| glance (:571-593): asked as the next message of the same conversation, `stream: false`, `max_tokens 90`, `temperature 0.2`, result `speakable`, tag removed, 400 characters | same | A10, P1 | identical |
| `llm_lock`: one LLM request of the avatar at a time; `llm_free()`: wait up to 20 s until the LLM has nothing in flight (:521-541) | lock: same. `llmFree`: until nothing is in flight, **or** a slot is free and nobody is queued | — | changed: identical on a one-slot model; on a model with several slots the avatar does not wait behind other users |
| one `turn {...}` log line per turn | same fields, in the server log | — | identical |

### Settings (`avatar_settings.py`)

| Legacy | Moon-Pie | Test | Status |
|---|---|---|---|
| `SCHEMA` (6 groups, every key, label, help, placeholder, option, range, unit) | `avatar-settings.ts` `SCHEMA` | P1, A4 | identical (deep equality) |
| `DEFAULTS` | `DEFAULTS` | P1, A1 | identical |
| `ROLES`, `MOODS`, `STYLES`, `TRAITS`, `EMOTION`, `REACT`, `LENGTHS` (the persona texts) | same tables | P1 (through `build_prompt` and the schema) | identical |
| `PRESETS` (Maya, Daniel, Rosa, Kai, Nova) | `PRESETS` | P1, A1, A4 | identical |
| `clean()`: known keys, ranges clamped, toggles by truthiness, options checked, text cut to `max` (80 by default) | `clean` | P1, A1 | identical |
| `build_prompt`, `observe_prompt`, `wants_careful_look` + `LOOK_WORDS`, `describe_tone`, `tts_params` | same functions | P1, A2 | identical |

### State: per user or global

| Legacy | Moon-Pie | Test | Status |
|---|---|---|---|
| one `Power`, one `preparing`, one `rate` for everybody | global | A7 | identical: there is one avatar GPU unit, and the page polls one state |
| `sessions[session]` (memory, tone baseline, glance, call audio), keyed by the page's id only | keyed by caller + session id | A9, A10 | changed: one caller cannot read, reset or clone another's conversation; the page contract is unchanged |
| looks, voices and presets shared by every key | built-in and imported ones shared; one a caller adds is theirs (`owner` in `look.json` / the voice row / the preset); admins see all | A4, A5, A6 | changed: privacy of uploaded faces and voice samples; list shapes unchanged |

### Calls of the legacy page (`avatar/ui/app.js`)

Every call the page makes (`AVATAR_UI_CALLS` in `avatar.ts`); A4 asserts each is registered under `/avatar/` on the
`full` listener and, scope declared, under `/v1/avatars/`.

| Page call (line) | Route | Test |
|---|---|---|
| `api('api/schema')` (:408) | `GET /avatar/api/schema` | A4 |
| `api('api/state')` (:392) | `GET /avatar/api/state` | A5, A7 |
| `api('api/power', {on})` (:654, :657) | `POST /avatar/api/power` | A7, A11 |
| `api('api/presets')` (:265), save (:268), delete (:254) | `GET` / `POST /avatar/api/presets`, `DELETE …/{id}` | A4 |
| poster blob (:163), idle blob `?variant=` (:297) | `GET …/looks/{look}/poster`, `…/idle` | A5, A7 |
| upload look, `FormData` `file` + `name` (:191), delete (:178) | `POST` / `DELETE /avatar/api/looks…` | A5 |
| prepare `{chin, expressions}` (:332) | `POST …/looks/{look}/prepare` | A7 |
| `api('api/voices')` (:240), upload (:198, :225), from-call `{session, name}` (:232), delete (:237) | `GET` / `POST /avatar/api/voices`, `…/from-call`, `DELETE …/{id}` | A6, A10 |
| `fetch('api/observe')` (:466) | `POST /avatar/api/observe` | A10 |
| `fetch('api/turn')`, body read as the binary stream (:541) | `POST /avatar/api/turn` | A8-A11 |
| `api('api/reset')` (:666) | `POST /avatar/api/reset` | A4, A9 |
| `Authorization: Bearer <key>` on every call (:29) | same | A4 |
| errors read as `{detail}` | same | A4, A5 |

## 2. 3D (`studio/services/studio_api.py`; pool rule in `studio/services/gpu_pool.py`)

| Legacy | Moon-Pie | Test | Status |
|---|---|---|---|
| `GET /health` `{ok, engines, blender}`; `GET /v1/models`; `GET /v1/engines` (engines with `name, summary, features, params, resolutions, default_resolution, presets {name: {resolution}}`, state; `formats`) | same, except `formats` no longer lists `gaussian` (no engine writes a splat; the export route still serves an imported one) | D2, L4 | deliberate change |
| `POST /v1/assets` `GenerateRequest`: `image_base64` or `images_base64` (≤ 8), `engine`, `mode`, `seed` 42, `variations` 1..4, `smooth_shading`, `gaussian`, `resolution`, `params`, `name` ≤ 80 | same (multipart uploads accepted too) | D1, D2 | identical |
| checks in order: "Pixal3D currently supports only 1024 cascade", "Provide image_base64 or images_base64", "{engine} does not support multi-view input", 503 "{engine} is not available: {reason}", "Unknown parameter X", "X must be between a and b", `*steps` cast to int | same order and sentences | D1, D2 | identical |
| `decode_image` at submit (:132-175): "Image N: " + "Image data is not valid base64", "Each image must be between 1 byte and 16 MiB", "Use a PNG, JPEG, WebP, BMP, GIF, or TIFF image", "Image sides must be at most 4096 pixels", "Image sides must be at least 32 pixels", "The transparency mask contains no visible object pixels", "An image has no transparency and no solid black background. …", "No removable black background was found at the image edges", "An image could not be decoded. …" | same rules on the decoded pixels (ffmpeg): alpha below 255 anywhere = existing transparency (needs a pixel above 204); else black (≤ 24) border pixels ≥ 35 % and ≥ 32 px flooded from the border | D1, R1 | identical; without an ffmpeg binary the worker applies them when the job runs |
| 202 `{id, ids, status: "queued", status_url, background_removed}`; `background_removed` = first picture used the black-border rule | same | D1 | identical |
| automatic background removal with the cutout model | the legacy `/v1/assets` never did it (BiRefNet ran only inside the TRELLIS pipeline and in the image service's `to-3d`); same here | D1, I4 | identical |
| multi-view: 1 to 8 views, `mode` stochastic / multidiffusion | same; inputs stored per job, served at `/input/{n}` | D2 | identical; **GPU** for the result |
| resolutions `512`, `1024`, `1024_cascade`, `1536_cascade`; none = the engine default, recorded as null | same | D2 | identical; **GPU** |
| 429 "The 3D queue is full; wait for a job to finish" at 8 active | same (`generators.max_active`) | D2 | identical |
| job object: `id, status, stage, progress, created_at, engine, seed, mode, params, gaussian, resolution, smooth_shading, name, inputs, preparation`, then `assigned_gpu, faces, peak_allocated_gib, elapsed_seconds, finished_at, error`, and when done `glb_url, geometry_url, has_parts, has_thumb, has_gaussian` | same | D1, D2, L3 | identical |
| stages "Waiting for a GPU to become available", "Starting on GPU n", then the worker's (`conditioning`, `sparse_structure`, `shape…`, `texture`, `saving`), "complete" | same | D2 | identical; **GPU** for the worker's stage names |
| `GET /v1/jobs?limit=40&offset=`: `{total, jobs}`, newest first, every state, limit 1..200 | same; derived work (bakes, exports, previews) is not listed | D3, L5 | identical |
| `PATCH /v1/jobs/{id} {name}` (required), 409 "This asset has no Studio record to rename" | same | D3 | identical |
| `DELETE /v1/jobs/{id}` → `{deleted}`, 409 "Wait for the job to finish before deleting it" | same | D2, D3 | identical |
| `GET …/glb` (default options, `<id>.glb`), `GET …/geometry` (`application/x-npz`) | same | L5 | identical; **GPU** for the mesh |
| `POST …/preview` BuildOptions → GLB + `X-Mesh-Faces`, `X-Mesh-Vertices`, `X-Mesh-Parts`, `X-Mesh-Source-Faces`, `Access-Control-Expose-Headers` | same headers from the post worker's metadata | D3 | identical; **GPU** for the values |
| PBR preview with an uncached bake: 202 `{status: "baking", elapsed_seconds, message}` | same; messages "Preparing the PBR bake", "Waiting for a GPU to become available (queue position n)", "GPU n is switching to TRELLIS for this export", "GPU n is baking PBR textures" | D3 | identical |
| `POST …/export/{fmt}?filename=`: `glb, gltf, obj, fbx, blend, usdz, stl, ply, npz, gaussian`; 422 "Unknown export format"; `npz` / `gaussian` served directly; 404 "This job was generated without a Gaussian splat" | same | D3 | identical; **GPU** / Blender for the converted files |
| PBR export not cached, not GLB, or edited (boxes, height, pivot, part colour or hidden part): 202 + `Location` + `Retry-After: 2` + `{id, job_id, format, status, message, status_url, download_url, created_at, updated_at}` | same | D3, L5 | identical |
| export statuses `queued` "Export queued" → `running` "Preparing export" (or the bake's queue message, with `queue {request_id, state, gpu, queue_position, message}`) → `succeeded` "Export ready to download" / `failed` "Export failed" + `error` | same | D3 | identical |
| `GET /v1/exports/{id}` 404 "Unknown export"; `GET …/download` 409 "Export is not ready for download", 404 "Export file is no longer available" | same | D3 | identical |
| exports interrupted by a restart fail with "Export interrupted by server restart; please retry" | an export is a durable job: it is run again after a restart | — | changed: nothing is lost |
| `POST …/segment`, `GET` / `DELETE …/parts` | same, on the post worker | L5 | identical; **GPU**-free but needs the real post worker for the part lists |
| `GET …/thumb` 404 "No thumbnail yet"; `PUT …/thumb` (needs a mesh) 413 "Thumbnail must be a JPEG under 400 KB", 422 "Thumbnail is not a valid image" → `{saved: true}` | same | D3 | identical |
| `GET …/input/{index}` 404 "No saved input image" | same | D2 | identical |
| GPU 3 PBR rule (`gpu_allowed_for_job`): a bake with `faces * (size / 4096)^2 > 125000` never runs on GPU 3 | the bake job carries its cost (`meta.gpu_cost`); the pool's per-op rule (`PoolScheduler.constraintFor('3d', 'bake', cost)`, from the worker manifest's `gpu3_pbr_budget`) becomes the queue request's `constraint`, so the job is only bound to a replica off GPU 3 (the pool loads or moves one) | D4, R3 | identical |
| bake out of memory (507): 3 tries, 20 s apart | same (`preparePbr`) | — | **GPU** |
| pre-bake (100000 faces at 2048 and 4096) after every generation, lowest priority | same (`prebake`, class `batch`) | — | **GPU** (skipped for the stand-in worker) |
| usage row per generation (not for Pixal3D, exports or bakes) | every generation, Pixal3D included; exports and bakes as `jobs: 0` rows | X2 | changed: more is recorded |

## 3. Image (`services/flux_api.py`)

| Legacy | Moon-Pie | Test | Status |
|---|---|---|---|
| `GET /health` `{ok, model, visible_gpu, gpu, queued}`; `GET /v1/models` | same (+ `model_state`) | L4, I2 | identical |
| `POST /v1/images/generations` `GenerateRequest`: `prompt` 1..8000, `width` / `height` 256..1536 (default 1024), `seed` default **42** (null = random below 2^31), `steps` 1..12 (4), `variations` 1..4 (seed + n), `name` ≤ 80, `kind` ≤ 16, `parent_id` | same | I1, I2 | identical; `seed` is limited to 2^53 - 1 (JavaScript) instead of 2^63 - 1 |
| "width and height must be multiples of 16", "At most four reference images are supported", "prompt cannot be blank", 404 "Unknown reference image {id}", 429 "Generation queue is full; poll an existing job" (12 active) | same | I2, I5 | identical |
| reference editing: `reference_images_base64` (≤ 4, base64 or data URL, 16 MiB each) and `reference_image_ids` (≤ 4 library images), together ≤ 4; `kind` = `edit` | same; uploads stored with the job, library images read in place | I3 | identical; **GPU** for the edit |
| a bad reference fails the job ("A reference image is not valid base64", "Each reference image must be between 1 byte and 16 MiB", "A reference image could not be decoded") | the same sentences, as 422 at submit | I2 | changed: refused before a GPU is used |
| 202 `{id, status, status_url, ids}` | same keys | I1 | identical |
| job object: `id, status, stage, progress, model, created_at, prompt, width, height, seed, steps, kind, name, favorite, parent_id, references, reference_ids`, later `assigned_gpu, started_at, finished_at, elapsed_seconds, peak_allocated_gib, error`, `result_url`, `thumb_url` | same | I1, L3 | identical |
| stages "queued" / "Waiting for a GPU to become available", "generating", "complete", "failed" | same | I5 | identical |
| `GET /v1/jobs/{id}/result` PNG `<id>.png`, 404 "Result is not ready" | same | I4, L3 | identical |
| `GET /v1/images?limit=60&offset=&q=&favorites=&kind=` → `{total, images}`, newest first, queued / running / failed included | same | I4 | identical |
| `PATCH /v1/images/{id} {name?, favorite?}`, 404 "Unknown image id" | same | I4 | identical |
| `DELETE /v1/images {ids 1..200}` → `{deleted, already_deleted}`; ids deduplicated; 409 "Wait for N selected image(s) to finish before deleting"; `DELETE /v1/images/{id}` → `{deleted, already_deleted}` | same | I4 | identical; 422 "Image ids must be job ids" (legacy: "must be UUIDs") |
| `GET …/thumb` 512 px JPEG, `Cache-Control: private, max-age=86400` (`size` ignored) | same, made by the image worker's `thumb` op, cached | I4 | identical; real resizing needs the image worker |
| `GET …/file?format=png|jpg|webp&quality=&width=&height=&filename=&download=`: "format must be png, jpg or webp", "Size must be between 16 and 8192 pixels", quality clamped 40..100, `Content-Disposition` attachment / inline with the sanitised name | same | I4 | identical; real conversion needs the image worker |
| `POST …/derive {crop, rotate, flip_x, flip_y, width, height, name}` → 201 new image `kind: "edit-tool"`, name `"<name> (edited)"`; "rotate must be a multiple of 90", "Crop box is outside the image" | same | I4 | identical; the crop box is checked by the image worker |
| `POST …/cutout` → 201 new image `kind: "cutout"`, `has_alpha: true`, name `"<name> (cutout)"`; 503 "Background removal is unavailable right now: …" | same, on the cutout worker | I4 | identical; **GPU** for the mask |
| `POST …/to-3d {resolution "1536_cascade", seed 42, name, remove_background true}` → 202 `{job_id, cutout_id, studio_url}`; cut out unless the picture has alpha below 250; name falls back to the prompt's first 60 characters; 502 "3D Studio refused the image: …", 503 "3D Studio is unavailable: …" | same | I4 | identical; the caller needs the `3d` scope too (the legacy service used a 3D key labelled "Image Studio") |
| usage: `image_count`, `image_pixels`, `reference_images`, `generation_seconds`, failures | one `image` event per job (`units: 1`), failures; time from the job row | X2 | changed: pixel and reference counts are not recorded (no column for them) |

## 4. Sound (`sfx/sfx_api.py`)

| Legacy | Moon-Pie | Test | Status |
|---|---|---|---|
| `GET /health` `{ok, engines, model_state, error, model, sample_rate, max_seconds, dtype, queued}`; `GET /v1/models` (per engine `id, object, name, available, max_seconds, sample_rate, channels, license, default_steps, default_cfg_scale`) | same | S1, L4 | identical |
| engine selection: `engine` `moss` (MOSS-SoundEffect v2.0, the model process) or `sa3` (Stable Audio 3 Small SFX, its own worker); 422 "engine must be moss or sa3" | `moss` → model `sound`, `sa3` → model `sound-sa3` | S1 | identical; **GPU** for the audio |
| `SoundRequest`: `prompt` 2..600, `seconds` 0.5..30 (5), `seed` (random below 2^31), `steps` 1..150 and `cfg_scale` 1..12 (0 / null = engine default: moss 40 / 4.0, sa3 8 / 1.0), `negative_prompt` ≤ 300, `variations` 1..4, `normalize` true, `window_seconds` 2..30, `name` ≤ 80 | same | S1 | identical |
| seconds caps: 30 by the request schema for both engines; "Maximum length for {label} is {n} seconds" when an engine reports less | same | S1 | identical (Stable Audio's 47 s is not reachable through the API, as before) |
| 503 "{label} is not available: {error}" | same | — | identical (needs an unhealthy model) |
| 202 `{id, ids, status, status_url}`; job object `id, status, stage, progress, created_at, prompt, engine, seconds, seed, steps, cfg_scale, negative_prompt, normalize, name, window_seconds`, later `assigned_gpu, started_at, finished_at, elapsed_seconds, sample_rate, duration, channels, error`, `audio_url` | same | S1, L3 | identical |
| `GET /v1/jobs?limit=60`, `PATCH {name}`, `DELETE` 409 "Wait for the sound to finish before deleting it" | same | S2 | identical |
| `GET …/audio?format=wav|flac|mp3|ogg&sample_rate=&stereo=&channels=&normalize=&gain_db=&fade_in=&fade_out=&trim_start=&trim_end=&filename=&download=`; "Format must be wav, flac, mp3 or ogg"; 409 "This sound is not ready yet" | same, rendered by the sound worker's `export` op (same ffmpeg filters and codecs) | S2 | identical; out-of-range `gain_db` / fades are 422 (legacy: a 500 from the model class); the real files need the sound worker |
| `POST …/clip {mode keep|remove, start, end, fade_in, fade_out, name}` → 201 new item with `clip_of`, `clip`; label `"<name or prompt, 60 chars> (cut)"` / `"(chopped)"`; "mode must be keep or remove", "The selection is too short", "Nothing would be left" | same | S2 | identical; the last two are checked by the sound worker |
| `GET …/peaks?points=600` (50..2000) → `{duration, peaks}` | same | S2 | identical; real peaks need the sound worker |
| usage: one row per sound (`sounds`, `generation_seconds`, failures) | one `sound` event per job, `units` = seconds of audio | X2 | identical count; seconds added |

## 5. Video (`video/video_api.py`, `video/ui/app.js`)

| Legacy | Moon-Pie | Test | Status |
|---|---|---|---|
| `GET /health` `{ok, model, model_state, install, loaded_on_gpu, worker, queue_available, queue, active_jobs}`; `GET /v1/models` (sizes, `quality_steps`, `modes`, `notes`) | same | V1, V3, L4 | identical; `install` reports installed / not, not a file count |
| `VideoRequest`: `prompt` 2..2000, `negative_prompt` ≤ 600, `image`, `keyframes` ≤ 5 `{image, position}`, `references` ≤ 3 `{image, role}`, `aspect`, `resolution`, `seconds` 1..5, `quality` fast / quality, `steps` 2..30, `guidance` 1..8, `conditioning_scale` 0..2, `seed` < 2^31, `variations` 1..4, `name` ≤ 80 | same | V2 | identical |
| modes: `text`; `image` (one keyframe on frame 0); `keyframes` (more than one, or one not on frame 0); `references`; `keyframes+references` | same | V1 | identical; **GPU** for the clips |
| keyframe positions `start` / `first`, `middle` / `mid`, `end` / `last`, or 0..1 → `round(position * (frames - 1))`; first / last frame = start + end; two on one frame: the later wins | same | V1, R2 | identical |
| references by role `subject`, `object`, `scene` (pictures) | same | V1 | identical. There is no reference *video* input in the legacy API or page; none was added |
| `num_frames = clamp(round(seconds * 16 / 4) * 4 + 1, 17, 81)`; `seconds = round(num_frames / 16, 2)`; `fps` 16 | same (Python rounding) | V1, R2 | identical |
| 480p: 832x480, 480x832, 640x640, 720x544, 544x720; 720p: 1280x720, 720x1280, 960x960, 1088x816, 816x1088; `aspect: auto` = nearest ratio of the first keyframe, else of the first reference when it is the scene, else 16:9 | same | V1, R2 | identical |
| `quality` fast = 4 steps, quality = 8; `steps` overrides | same | V1 | identical |
| picture checks: "{Keyframe\|Reference} N is not valid base64", 413 "… is larger than 12 MB", "… is not a readable image", "… is too small (min 64 px)"; `image` is Keyframe 1; "Keyframe position must be start, middle, end or a number 0-1" / "… between 0 and 1" | same | V2 | identical |
| 202 `{id, ids, status, status_url, width, height, num_frames, steps, mode}` | same | V1 | identical |
| Easy form sends `{prompt, seconds, quality, resolution: "480p", aspect: "auto", image?}` (app.js:197-200) | accepted with the same result | V1 | identical |
| Advanced form sends `{resolution, quality, aspect, seconds, variations, guidance, conditioning_scale, negative_prompt, steps?, seed?}` + `keyframes` (start / middle / end slots) or `image` or `references` (subject / object / scene slots) (app.js:202-219) | accepted with the same result | V1 | identical |
| job object: `id, status, stage, progress, created_at, prompt, negative_prompt, mode, width, height, aspect, resolution, num_frames, fps, seconds, quality, steps, guidance, conditioning_scale, seed, name, model`, later `assigned_gpu, started_at, frames, duration, elapsed_seconds, peak_vram_mib, finished_at, total_seconds, error`, `inputs [{kind, frame?, url}]`, `video_url, poster_url, last_frame_url` | same | V1, V3 | identical |
| stages: "Waiting for a GPU", "Waiting for a GPU · position n", "Loading the video model on GPU n \| GPUs a + b (first job after idle: ~1-2 min)", "Starting", the worker's ("preparing", "denoising step i of N", "encoding video"), "complete" | same | V3 | identical; **GPU** for the worker's stages |
| `POST …/cancel`: 409 "Only queued or running jobs can be cancelled"; the job becomes `status: "failed"`, `stage: "cancelled"`, `error: "Cancelled"`; a running job stops at the next denoising step and the GPUs are free | same on the studio listener (the unified job says `cancelled`) | V3 | identical; **GPU** for the step boundary |
| `GET …/video?download=` (inline by default, `<name>.mp4`), 409 "This video is not ready yet" | same | V3 | identical |
| `GET …/poster` 404 "No poster frame"; `GET …/last-frame` PNG, 404 "No final frame" (sent back as `image` it continues the shot) | same | V3 | identical |
| `GET …/inputs/{name}` 404 "Unknown input" | same | V1, V3 | identical |
| `PATCH {name}`; `DELETE` 409 "Wait for the video to finish before deleting it" | same | V3 | identical |
| 503 "The video model is still being installed (n of m weight files present). Try again later." | 503 "video is not available on this server" when the model is not installed; the worker's load answers the legacy sentence when files are missing | — | changed: the file count is the worker's to know |
| RAM gate (pool): a video worker is not started without 62000 MiB of host RAM; the job failed with "Host RAM: only N MiB available; the video worker needs M MiB" | the job waits, and its stage is that sentence; it runs when the RAM is there | V4 | changed: waits instead of failing |
| usage: `videos`, `video_seconds`, `generation_seconds`, failures | one `video` event per job, `units` = seconds of footage | X2 | identical |

## 6. Voice (`POST /v1/audio/speech`; new against the legacy stack, OpenAI-compatible)

| OpenAI behaviour | Moon-Pie | Test | Status |
|---|---|---|---|
| request `model`, `input` (≤ 4096), `voice`, `response_format`, `speed` 0.25..4, `instructions` | same; `model` and `instructions` are accepted and ignored; Moon-Pie extras (`engine`, `voice2`, `blend`, `pitch`, …) pass to the worker | T1 | identical |
| answer: the audio as the body, `Content-Type` by format: mp3 `audio/mpeg`, opus `audio/opus`, aac `audio/aac`, flac `audio/flac`, wav `audio/wav`, pcm `audio/pcm` | same (+ `X-MoonPie-Job`) | T1 | identical; **GPU** for the audio and the encoders |
| errors `{"error": {message, type: "invalid_request_error", param, code}}`, 400 | same | T1 | identical |
| `stream_format: "audio"` (default) / `"sse"` | `audio`: the whole file. `sse`: `speech.audio.delta` events (base64 audio in `response_format`) as the parts are spoken, then `speech.audio.done` | T1 | changed: the voice worker sends each part as preview audio (`stream_pcm`); the server encodes it on the fly (`generators/speech-pro.ts`) |
| voice names `alloy … cedar` | mapped to Kokoro voices by the worker; listed by `GET /v1/audio/voices` (`{object: "list", data, default, openai, response_formats, source}`) | T1, T2 | identical names; the list route is Moon-Pie's |
| — | the avatar's voice process is used while the avatar is on (no second copy of the model); accounted as `voice` | T2 | — |

## 7. Shared: route declarations, usage, the importer

| Topic | Moon-Pie | Test |
|---|---|---|
| route scopes | every route of one kind is registered with `auth: { scope }`; the eight shared `/v1/jobs*` routes (six scopes) and the `studio:*` and `/avatar/api` surfaces (FastAPI error shape for a bad key) authenticate in the handler with the same checks | X1, A4, L2 |
| usage | per job: `image` 1 picture, `cutout` 1, `3d` 1 (Pixal3D too), `sound` seconds of audio, `video` seconds of footage, `voice` seconds of speech; failures; exports and bakes as `jobs: 0`; one `avatar` event per turn; generation time from the job rows | X2, A9, T2 |
| legacy libraries | `moonpie-server import-legacy-outputs --dry-run \| --apply` | M1-M4 |

## Open points

- **Worker runtime fix.** `workers/common/moonpie_worker/server.py` dropped the payload of preview events the live
  stream had not sent yet when a job ended (the last video frames of every avatar sentence). Payloads are now kept
  until the stream has sent them.

## Checks that need real GPU workers (staging)

Avatar
1. Power on: both workers load on the avatar GPU inside 14000 MiB; messages and `idle_off_in` on the page; power
   off leaves the workers for 180 s; `idle_off_s` switches it off.
2. Prepare a still look and a clip look with MuseTalk / LivePortrait: five expressions for the still, one for the
   clip; "No clear face was found" for a picture without a face.
3. One spoken turn end to end: speech to text (faster-whisper) and its `tone`; time from the end of the sentence to
   the first `A` frame (legacy: about 1.2 s with the Fast voice, about 2 s with the camera); lips in sync; frames per
   second of `speak` (legacy 28 to 31) and the `rate` hint.
4. The expression tag from the real LLM selects the idle clip; the first-clause cut makes speech start early.
5. Camera glance with the real vision model: notes arrive in time for sentences over about 3 s; no second LLM
   request is in flight (check the LLM queue while talking).
6. Chatterbox with a sample from "Use this call"; Kokoro voice list from the hub is cached.
7. Interrupt while it speaks: the face stops within one batch (about 0.3 s) and nothing is left running.
8. LLM not loaded at power-on: it is woken; the `notice` event appears on the first turn.

3D
9. TRELLIS.2 at `512`, `1024`, `1024_cascade`, `1536_cascade`; multi-view with 2 to 8 pictures in both modes; Pixal3D.
10. A black-background picture and a cut-out give the same meshes as on the legacy Studio (same seed).
11. PBR bake: pre-bakes after a generation; a 500k-face 4096 px bake is not placed on GPU 3 while a 100k-face one
    may be; out-of-memory retry (3 tries, 20 s apart).
12. Preview `X-Mesh-*` values; every export format through the post worker and Blender; the asynchronous PBR export
    with its queue messages; parts (`segment`) and cut boxes.

Image
13. FLUX.2 Klein: seed 42 gives the legacy picture; reference edits with 1 to 4 pictures (uploads and library ids);
    1536 x 1536 inside the 22500 MiB gate.
14. Thumbnails, `file` conversions (jpg, webp, resize), `derive` (crop, rotate, flip, resize; "Crop box is outside
    the image"), cutout (BiRefNet) and `to-3d` on real pictures.

Sound
15. MOSS and Stable Audio 3 generate with the default steps; normalisation; `window_seconds`; 30 s clips.
16. Export to wav, flac, mp3 and ogg with trim, fades, gain, mono / stereo and sample rate; clip keep / remove with
    "The selection is too short" and "Nothing would be left"; peaks.

Video
17. Each mode at 480p and 720p on the GPU pair and solo: text, image, keyframes (start / middle / end), references
    (subject, object, scene), keyframes + references.
18. Stage texts while the model loads and denoises; cancel while queued and at a denoising step; the GPUs are free
    afterwards; `last-frame` continues a shot.
19. The RAM gate with real `MemAvailable`; the "still being installed" answer of the worker's load.

Voice
20. `/v1/audio/speech` in every `response_format` with OpenAI and Kokoro voice names and `speed`; with the avatar
    on, the job runs on the avatar's voice process and the avatar still answers.

Importer
21. `import-legacy-outputs --apply` on the real data directory: hard links when `MOONPIE_HOME` is on the same file
    system as the legacy runtime root, symbolic links (and the workers' read roots) otherwise; the galleries of
    the owner show the imported items; imported avatar looks speak without being prepared again.
