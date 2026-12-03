# voice worker

Listening (faster-whisper `large-v3-turbo`) and speaking (Kokoro, Chatterbox) in one process on one GPU.

This one worker is both:

- the backend of the public `POST /v1/audio/speech` (op `speech`) and `POST /v1/audio/transcriptions` (op `stt`,
  with `format: "auto"`; the web chat's dictation button uses it), and
- the avatar's voice process (ops `tts`, `stt`), started on the same GPU as the `avatar` worker
  (`workers/avatar/manifest.json` lists it under `companions`).

The older stand-alone stack in `a separate voice/ folder` (Kokoro-FastAPI, Speaches, chatterbox-tts-api) is dormant
and is not used.

## Ported from

| Legacy | Here |
|---|---|
| `ai3d/avatar/voice_worker.py` `/tts`, `kokoro_say`, `chatterbox_say`, `retime`, `effects` | op `tts`, same functions in `worker.py` |
| `voice_worker.py` `/stt`, `tone_of_voice` | op `stt` |
| `voice_worker.py` `/voices`, `kokoro_voices`, `KOKORO_FALLBACK` | op `voices` |
| `voice_worker.py` `load`, `load_chatterbox`, `warm_effects`, `/health` | `load()`, background threads, `/health.details` |
| `ai3d/avatar/avatar_api.py` `make_voice` (`:471-486`) | op `make_voice_sample` |
| new | op `speech` (OpenAI-compatible) |

Environment: `$MOONPIE_RUNTIME/envs/avatar-voice` (Python 3.11.18, torch 2.6.0+cu124, kokoro 0.9.4,
chatterbox-tts 0.1.4, faster-whisper 1.2.1, ctranslate2 4.9.0). `requirements.txt` is its `pip freeze`,
`environment.yml` the micromamba export.

## Starting

```
MOONPIE_WORKER_TOKEN=... CUDA_VISIBLE_DEVICES=<gpu> \
HF_HOME=$MOONPIE_HF_HOME \
LD_LIBRARY_PATH=<env>/lib/python3.11/site-packages/nvidia/cublas/lib:<env>/lib/python3.11/site-packages/nvidia/cudnn/lib \
<env>/bin/python workers/voice/worker.py --port N [--load]
```

`manifest.spawn.env` holds `HF_HOME` and `LD_LIBRARY_PATH`. The working directory does not matter.

| Variable | Default | Meaning |
|---|---|---|
| `LD_LIBRARY_PATH` | from the manifest | CTranslate2 needs the pip-installed cuBLAS and cuDNN. The worker also preloads them, so a missing variable is not fatal |
| `HF_HOME` | from the manifest | cache holding the three model repos |
| `NUMBA_CACHE_DIR` | `$MOONPIE_HOME/cache/numba-voice`, else `~/.cache/moonpie/numba-voice` | librosa's compiled pitch tracker (created if missing) |
| `MOONPIE_VOICE_STT_MODEL` (or legacy `AVATAR_STT_MODEL`) | `large-v3-turbo` | faster-whisper model |

### Loading (`POST /load`)

Order and recipe are the legacy ones:

1. Kokoro: `KModel(repo_id="hexgrad/Kokoro-82M").to("cuda").eval()`; voice list from the hub (letters `a b e f h i p`,
   built-in list of 36 when the hub cannot be reached); warm-up sentence "Hello there." with `af_heart`.
2. faster-whisper: `WhisperModel(<model>, device="cuda", compute_type="float16")`, warm-up on 1 s of silence.
3. The worker is now `ready`. Two background threads start:
   - `warm-effects`: runs the pitch tracker once (numba compiles it; many seconds the first time);
   - `load-chatterbox`: `ChatterboxTTS.from_pretrained(device="cuda")` and a first sentence "Ready." (about 20 s more).

Load stages reported in `/health.load.stage`: `loading Kokoro`, `warming Kokoro`, `loading faster-whisper <model>`,
`warming faster-whisper`.

Load options: `{"chatterbox": false}` skips the expressive engine (a deployment that only serves Kokoro speech saves
its VRAM); `{"stt_model": "<name>"}` picks another faster-whisper model.

`/health.details`:

```json
{"kokoro": "off|loading|ready|failed", "chatterbox": "off|loading|ready|failed", "stt": "off|loading|ready|failed",
 "effects": "off|loading|ready|failed: <text>", "chatterbox_error": null, "stt_model": "large-v3-turbo",
 "kokoro_voices": 54, "kokoro_voices_source": "hub|fallback"}
```

A request for the Chatterbox engine while it is still loading waits up to 60 s and then fails with
`code: "failed"`, `http_status: 503`, `retryable: true`, message "The expressive voice is still loading; try again in a
few seconds" (the legacy 503).

### Unloading

`unload_exits` is true: every `/unload` ends the process, which is what the legacy pool did (it killed the worker).
Three libraries with their own GPU allocators (PyTorch, CTranslate2, and a loader thread that may still be running)
cannot be released reliably in-process. Start a new process to load again.

### VRAM

The legacy pool leased 14000 MiB for the face worker and this worker together; about 12 GB was measured for both.
No per-process figure was recorded. `vram_mb: 8000` is an estimate for this worker alone (Chatterbox about 4.7 GB as
measured for the old stand-alone Chatterbox; the rest for faster-whisper and Kokoro). Measure it in the GPU test
(`/health.gpu` shows only PyTorch's share: CTranslate2 allocates outside it, so use `nvidia-smi` for the process).

## Concurrency

`capacity` is 2: one sentence is spoken at a time (`tts_lock`) and one recording is transcribed at a time
(`stt_lock`), and the two may overlap. The runtime counts model jobs, not kinds: two `tts` jobs are both accepted and
the second waits for the lock inside `run()`; a third model job gets `429 at_capacity` (retry after 1 s).
`voices` and `make_voice_sample` use the CPU budget (`cpu_capacity` 2) and work in any state.

### Several English Chatterbox copies on one GPU (`copies`)

One Chatterbox job keeps a V100 only about 20% busy: it writes speech tokens one at a time, and the Python around each
step is the limit, not the GPU. `pool.models.voice.copies: N` (manifest `copies`; the pool passes it as
`MOONPIE_VOICE_CHATTERBOX_ENGINES`, 1 to 6) runs N English Chatterbox copies in one replica: the worker's own, plus N-1
in processes of their own (`cb_engine.py`; threads would share one interpreter lock). They start one after another
once the worker's own copy is ready (`/health` `details.chatterbox_engines`), take a sentence each, and exit with the
worker (it exits on unload). A `chatterbox` sentence goes to the worker's own copy when it is free, else to the first
free engine. Each engine conditions on a voice once and keeps it, like the worker's copy, and reseeds per sentence,
so a seed gives the same take on any copy. Kokoro, Chatterbox Multilingual and listening stay in the worker process.

The pool gives the replica `vram_mb` + 4000 MiB and `host_ram_mb` + 2500 MiB per extra copy (unless set explicitly),
and at least N job slots; the worker accepts N + 1. Long requests share their parts with helper jobs on those slots as
well as on other replicas. Measured (`docs/benchmarks/voice-throughput.md`): 3 copies give 2.8x the speech per second
of one, 4 give 3.5x, and each job is only about 5 to 15% slower than alone. 3 is the recommended value on a 32 GB card.

Every copy, the worker's own included, also gets two speed patches (`cb_engine.speed_patches()`): the English model no
longer asks every layer for attention weights it never reads (which turned off fused attention), and the per-token
progress bar is gone. One job is about 27% faster; the audio is unchanged.

#### Fast token loop (`MOONPIE_VOICE_CB_FAST=1`, off by default)

`cb_fast.py` replaces the English model's token loop (`T3.inference`). On this server's CPU one PyTorch operation
costs about 17 us to launch and a stock step is about 1000 of them, so the launches, not the GPU, set the speed. The
fast loop runs the Llama backbone as plain tensor operations and replays everything between two attention calls from
CUDA graphs captured once per model (checked bit for bit against the eager step before use), reads the end-of-speech
flag every 8 steps instead of every step, and drops work the stock loop throws away. The same seed gives the same
tokens and the same audio as the stock loop (tests/test_cb_fast.py on the CPU; the benchmark on the V100). The
multilingual model and unusual calls keep the stock loop; any failure other than out-of-memory falls back to it.

`MOONPIE_VOICE_CB_FP16=1` (with the fast loop) also runs the backbone's matrix products in fp16 on a 1 GB fp16 copy
of the weights. Takes differ from fp32 for the same seed.

To turn it on, set it in the pool entry's environment (engines inherit it):
`pool.models.voice.spawn.env: {"MOONPIE_VOICE_CB_FAST": "1"}`. Measured on the V100 (`docs/benchmarks/voice-throughput.md`):
one copy speaks 2.70 s of audio per second instead of 0.92 and keeps the GPU about 82% busy, so with the fast loop
1 or 2 copies do what 3 did (3 copies: 2.78 instead of 2.38).

### One long request on several GPUs

A Chatterbox `speech` request of two parts or more can be spoken by several replicas at once. The server sets `split`
on the request's own job and submits up to `generators.voice_split_helpers` (default 2) hidden helper jobs with
`help_dir` = that job's `parts/` folder. A job claims a part before speaking it (an exclusive file create), so each part
is spoken once: the main job from the start, the helpers from the end. A helper writes `<index>.npy` (float32, effects
applied) and no output of its own; the main job joins every part in order, each with the seed (`seed + index`) it
would have had alone. The words, timing and length come out the same; a part spoken on another GPU differs in fine
detail (measured: identical part lengths, mel spectrograms 92 to 97 % alike), as GPUs differ slightly in arithmetic. A part a helper gives back (an error, a cancel) or leaves undelivered for
`HELP_STALE_S` (240 s) is spoken by the main job, so a request never depends on a helper. The server only shares while
no other voice request waits, cancels the helpers still queued when the main job ends, and deletes their records.
Chatterbox parts are at most 400 characters (`CHATTERBOX_PART_CHARS`): Chatterbox stops after 1000 speech tokens
(40 s), which longer parts could reach.

`pool_capacity` is 1: the pool hands each replica one model job at a time, so a backlog of sentences waits in the
pool's queue (where it is visible) instead of inside one busy replica, and the pool starts more replicas, up to
`max_replicas` 3 on GPUs 1, 2 and 3 (`eligible_gpus_default`). Each extra replica needs about 6.5 GB (9.7 GB with
Chatterbox Multilingual), takes about 15 s to load, and unloads after `idle_ttl_s` (180 s) idle. A caller gets the
speed-up only by sending several requests at once. The worker itself still accepts 2, so a direct caller can overlap
listening with speaking.

## Ops

### `tts` (default) — one sentence, the legacy `/tts`

Spec (every limit and default is the legacy `TTSRequest`):

| Field | Type, range | Default | Meaning |
|---|---|---|---|
| `text` | string 1..1200 | required | |
| `engine` | `kokoro` \| `chatterbox` | `kokoro` | Fast / Expressive |
| `voice` | string | `af_heart` | Kokoro voice id. Unknown id: `af_heart` is used (legacy) |
| `voice2`, `blend` | string, 0..1 | `""`, 0 | Kokoro: voice pack = `voice * (1 - blend) + voice2 * blend` |
| `sample` | blob reference | `""` | Chatterbox: a voice sample WAV (see below). Empty: built-in voice |
| `speed` | 0.5..2 | 1 | Kokoro speaks at this speed itself; Chatterbox is retimed afterwards |
| `pitch` | -8..8 | 0 | semitones (Rubber Band, formants preserved) |
| `tone` | -1..1 | 0 | -1 dark, +1 bright |
| `gain` | 0.2..2 | 1 | |
| `exaggeration` | 0..1.5 | 0.5 | Chatterbox emotion level |
| `cfg` | 0..1 | 0.5 | Chatterbox `cfg_weight` |
| `temperature` | 0.05..1.5 | 0.8 | Chatterbox |
| `pad_ms` | int 0..1500 | 160 | silence appended |
| `stream_pcm` | bool | false | also send the PCM inline (below) |

Output: `speech.wav` (mono, 16-bit, 24 kHz). With `stream_pcm: true` the worker first emits one event

```json
{"type": "preview", "kind": "audio", "data": "<base64 of mono s16le 24 kHz PCM>", "bytes": 123456,
 "sample_rate": 24000, "channels": 1, "format": "s16le"}
```

and writes the file after it. The avatar turn uses this event (it is exactly the body the legacy `/tts` returned)
and ignores the file.

Metadata: `{"sample_rate": 24000, "seconds": <generation time, the legacy X-Seconds header>, "duration_s": <audio
length>, "samples": n, "engine": "...", "voice": "<voice actually used>"}`. `voice` is the Kokoro id, or
`chatterbox-default`, or `sample:<first 12 hex digits of the sample's sha256>`.

Effects chain, in this order (unchanged): Rubber Band retime when `|pitch| > 0.05` or (Chatterbox only)
`|speed - 1| > 0.02` (`ffmpeg -af rubberband=tempo=..:pitch=2^(st/12):formant=preserved:pitchq=quality`, 30 s
timeout; if ffmpeg fails the plain voice is kept); tone tilt when `|tone| > 0.02` (one-pole split at 1.5 kHz, lows
`-4 * tone` dB, highs `+9 * tone` dB); gain; peak limit to 0.98; 10 ms fade in and out; `pad_ms` of silence.

#### Voice samples (`sample`)

The legacy worker took a voice id and read `data/voices/<id>.wav`. Here `sample` is a blob reference, preferably
`{"path": "/abs/.../<id>.wav"}` of a WAV made by `make_voice_sample`; the parent maps its voice id to that path.
Base64 works too (the worker keeps a private copy until it exits). Limit 40 MB.

Chatterbox's voice conditioning is computed once per voice, not per sentence: the worker remembers the sha256 of
the last sample used and calls `prepare_conditionals` only when it changes (the legacy cache was keyed by the path).
A `{"path": ...}` that does not exist falls back to the built-in voice with a `log` warning (legacy behaviour for a
deleted voice). A sample that cannot be read as audio fails with `invalid_spec` (field `sample`).

### `speech` — OpenAI-compatible, for `POST /v1/audio/speech`

| Field | Type, range | Default | Meaning |
|---|---|---|---|
| `input` | string 1..4096 | required | not blank |
| `voice` | string | `af_heart` | Kokoro voice id or an OpenAI voice name (map below). Unknown: 422 |
| `response_format` | `mp3` `opus` `aac` `flac` `wav` `pcm` | `mp3` | |
| `speed` | 0.25..4.0 | 1 | clamped into 0.5..2.0 (the engines' range); `metadata.speed` is the value used |
| `model`, `instructions` | string | `""` | accepted and ignored |
| `engine`, `voice2`, `blend`, `sample`, `pitch`, `tone`, `gain`, `exaggeration`, `cfg`, `temperature` | as `tts` | as `tts` | Moon-Pie extras. `sample` needs `engine: "chatterbox"` (422 otherwise) |
| `pad_ms` | int 0..1500 | 160 | pause between the internal parts of one piece, none after the last |
| `top_p`, `min_p`, `repetition_penalty` | 0.1..1, 0..0.5, 1..2 | 1, 0.05, 1.2 | Chatterbox sampling (passed to `ChatterboxTTS.generate`) |
| `seed` | int or null | null | Python, NumPy and torch (CPU and CUDA) are seeded before each part; part *i* uses `seed + i`. Null: a random seed, reported in `metadata.seed` |
| `language` | `""` or `a b e f h i p` | `""` | Kokoro pipeline (accent and phonemiser); empty = the voice's first letter |
| `mix` | up to 3 `{voice, weight}` | `[]` | Kokoro blend: weights normalised to 1 (`mix_weights`), packs summed with them (`blend_packs`). Replaces `voice`/`voice2`/`blend`. With engine chatterbox: 422 |
| `segments` | up to 200 `{text, speed 0.5..2, pause_ms 0..5000}` | `[]` | The server's speech markup, cut into pieces (`plan_parts`): each piece is split at sentence ends; its speed is a factor on `speed`; its pause follows it. Empty: `input` as before |
| `sample_rate` | 8000, 16000, 22050, 24000, 32000, 44100, 48000 | 24000 | ffmpeg resample at encoding; Opus only carries 8/12/16/24/48 kHz (others: 48 kHz) |
| `normalize`, `loudness_lufs` | bool, -30..-10 | false, -16 | `loudnorm=I=<lufs>:TP=-1.5:LRA=11` (one pass) |
| `trim_silence` | bool | false | `trim_silence`: 10 ms frames under -45 dBFS cut from both ends, 60 ms kept |
| `stream_pcm` | bool | false | Also send each part as it is spoken (below). Set by the server for `stream_format: "sse"` |

The text is cut at sentence ends (`. ! ? …` and their CJK forms, and line breaks) and packed into parts of at most
1200 characters (a longer single sentence is cut at a space). Each part goes through the engine and the effects
chain; the parts are joined. Stages: `speaking part i of n`, then `encoding`; progress `i / n`.

With `stream_pcm: true` every part is also sent, in order, the moment it is spoken: preview events of kind `audio`
with `data` (mono s16le 24 kHz PCM, base64), `sample_rate`, `channels`, `format: "s16le"`, `part` and `parts`, at most
1 MiB of PCM per event (a long part comes in several). Pause-only markup pieces are sent as silence, so the pieces
joined are the take before loudness normalisation and trimming. A streamed request is not shared out (`split` is
ignored): helpers speak from the end. The metadata says `streamed: true`. The CosyVoice and IndexTTS-2 workers run
this op too and accept the same field.

OpenAI voice names:

| OpenAI | Kokoro | | OpenAI | Kokoro |
|---|---|---|---|---|
| `alloy` | `af_alloy` | | `ash` | `am_michael` |
| `echo` | `am_echo` | | `ballad` | `bm_george` |
| `fable` | `bm_fable` | | `coral` | `af_bella` |
| `onyx` | `am_onyx` | | `sage` | `af_sarah` |
| `nova` | `af_nova` | | `verse` | `am_puck` |
| `shimmer` | `af_sky` | | `marin` / `cedar` | `af_heart` / `am_fenrir` |

Kokoro has voices named after alloy, echo, fable, onyx and nova; the others are matched by gender and character.

Output: one file `speech.<ext>`, mono, made from 24 kHz audio (Opus files report 48 kHz, as Opus always does):

| `response_format` | File | MIME | Encoding |
|---|---|---|---|
| `mp3` | `speech.mp3` | `audio/mpeg` | libmp3lame, VBR `-q:a 2` |
| `opus` | `speech.opus` | `audio/opus` | libopus 48 kbit/s in an Ogg container |
| `aac` | `speech.aac` | `audio/aac` | AAC 64 kbit/s, ADTS |
| `flac` | `speech.flac` | `audio/flac` | FLAC |
| `wav` | `speech.wav` | `audio/wav` | 16-bit PCM |
| `pcm` | `speech.pcm` | `audio/pcm` | raw s16le, 24 kHz, mono (as OpenAI) |

Metadata: `sample_rate` (of the file), `seconds`, `duration_s`, `engine`, `voice` (a blend: `af_heart:0.50+am_michael:0.50`),
`response_format`, `speed`, `speed_requested`, `parts`, `characters`, `seed`, `normalized`, `trimmed_ms`, `segments`, `streamed`.

The `tts` op (the avatar's) takes `top_p`, `min_p`, `repetition_penalty` and `seed` too, with the same defaults, so
the avatar's behaviour is unchanged.

Tests without a GPU: `workers/.venv/bin/python -m pytest workers/voice/tests` (parameter mapping and clamping, the
blend maths, the plan of parts, silence trim, encoder arguments, the schema). The NumPy tests run with the voice
environment's Python: `PYTHONPATH=<workers/.venv site-packages> <env>/bin/python -m pytest workers/voice/tests`.

Measured on a V100 (one process, Kokoro + Chatterbox + faster-whisper: 6.5 GB in `nvidia-smi`): a Kokoro sentence of
6 s in 0.15 s; a Chatterbox sentence of 5.5 s in about 7 s, with a cloned sample. Same seed and settings gave the same
Chatterbox take to within 1 LSB.

Not implemented: OpenAI's `stream_format: "sse"` (the whole file is written, then the result is sent).

### Chatterbox Multilingual (`engine: "chatterbox_mtl"`)

The same package (chatterbox-tts 0.1.4, `chatterbox.mtl_tts.ChatterboxMultilingualTTS`) and repository
(`ResembleAI/chatterbox`, MIT: `t3_23lang.safetensors`, `s3gen.pt`, `ve.pt`, `mtl_tokenizer.json`, `conds.pt`,
`Cangjie5_TC.json`), so it runs in this worker and its environment unchanged. It loads on its first request
(stage `loading Chatterbox Multilingual`, about 25 s), then stays. Load option `{"chatterbox_mtl": false}` refuses
it (503).

- `language_id`: ar da de el en es fi fr he hi it ja ko ms nl no pl pt ru sv sw tr zh (empty = en). The server takes
  the request's `language` (ISO code, `de-DE` works).
- The Chatterbox dials apply; `repetition_penalty` defaults to 2.0 (the model's own default) when not sent.
- Cloned voices keep their timbre across languages. Not installed, so degraded: Hebrew diacritics (`dicta_onnx`) and
  Chinese word segmentation (`pkuseg`); the library logs a warning and reads the text without them.
- `/health.details` gains `chatterbox_mtl` (`off|loading|ready|failed`) and `chatterbox_mtl_error`.

Measured on a V100 (GPU 3), same clone, seed 1234 and English sentence as the Chatterbox table in
`docs/VOICE-STUDIO.md`; samples in the GPU test's output folder:

| Setting (exaggeration / cfg / temperature) | Length | Mean level | Median pitch | Pitch spread |
|---|---|---|---|---|
| calm (0.3 / 0.5 / 0.6) | 5.56 s | -21.7 dB | 129 Hz | 4.22 st |
| neutral (0.5 / 0.5 / 0.8) | 5.44 s | -21.7 dB | 125 Hz | 3.87 st |
| dramatic (1.3 / 0.3 / 0.9) | 6.16 s | -21.8 dB | 123 Hz | 3.64 st |

The emotion dial does much less than in the English model (there dramatic was 5 dB louder and 40 Hz higher).
Clone in other languages (reference 115 Hz): German 118 Hz, French 120 Hz, Spanish 129 Hz, Japanese 124 Hz; the
default voice in German 177 Hz. VRAM 6.1 GB before, 9.6 GB after loading; real-time factor about 1.1 (5.4 s of speech
in 6.1 s).

### `stt` — the legacy `/stt`

| Field | Type | Default | Meaning |
|---|---|---|---|
| `audio` | blob reference | required | at most 64 MB |
| `format` | `pcm_s16le_16k` \| `auto` | `pcm_s16le_16k` | raw mono 16-bit PCM at 16 kHz (the legacy body), or any file ffmpeg can decode |
| `language` | string | `""` | Whisper language code; empty = detect |

Recipe (unchanged): `transcribe(audio, language=language or None, beam_size=1, condition_on_previous_text=False,
vad_filter=False, no_speech_threshold=0.6)`; segments with `no_speech_prob >= 0.8` are dropped; the rest are joined
with spaces. Audio under 0.2 s (3200 samples) answers `{"text": "", "language": <as given>, "seconds": 0, "tone": {}}`
without running the model.

Metadata: `{"text", "language", "seconds", "tone"}`. `tone` is `{}` when there is no text, the audio is under 0.5 s,
or too little of it is voiced; otherwise
`{"seconds", "loud_db", "pitch_hz", "pitch_spread", "end_rise", "speaking_part"}` (legacy `tone_of_voice`:
25 ms RMS frames, active above `max(0.006, 0.12 * 90th percentile)`, YIN 70..420 Hz, voiced 75..400 Hz).

No output files. Stage: `listening`.

### `voices` — the legacy `/voices` (no model needed)

Spec: `{"refresh": false}`. Metadata:

```json
{"kokoro": [{"id": "af_heart", "name": "Heart", "language": "English (US)", "gender": "female"}, ...],
 "source": "hub|fallback", "openai": {"alloy": "af_alloy", ...}}
```

With a loaded model this is the list fetched at load. Without one it is the built-in list of 36, or, with
`refresh: true`, the hub list (needs internet). `language` comes from the first letter (`a` English (US), `b` English
(UK), `e` Spanish, `f` French, `h` Hindi, `i` Italian, `p` Portuguese (BR)), `gender` from the second.

### `make_voice_sample` — the legacy `make_voice` (no model needed)

| Field | Type | Default | Meaning |
|---|---|---|---|
| `audio` | blob reference | required | the recording, at most 40 MB ("The recording is larger than 40 MB", 413) |
| `input_format` | `auto` \| `pcm_s16le_16k` | `auto` | `pcm_s16le_16k` for the from-call flow (raw clips joined by the parent) |

```
ffmpeg [-f s16le -ar 16000 -ac 1] -i <recording> -ac 1 -ar 24000
       -af highpass=f=70,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.1,loudnorm=I=-20
       -t 20 sample.wav
```

A result under 3 s (144000 bytes) or an unreadable file fails with `invalid_spec` (422): "That recording could not be
read, or holds less than 3 seconds of speech".

Output: `sample.wav` (mono 16-bit 24 kHz, at most 20 s). Metadata: `{"seconds", "sample_rate": 24000, "bytes",
"sha256"}`. The parent copies it into its voices storage (`<id>.wav` + `<id>.json`) and later passes its path as
`sample`.

### `check_sample` — one recording of a voice profile (no model needed; the transcript needs `stt` loaded)

Spec: `audio` (blob, usually `{"path": ...}` under the voice library), `kind` (`speech`, `singing`), `denoise`
(`auto`, `on`, `off`), `expected_text`, `language`, `start`/`end` (seconds). Decodes with the sniffed demuxer, measures
clipping, peak, noise floor and voice level (`sample_check.py`), trims the ends (and, for speech, pauses over 0.7 s to
0.35 s), cleans with ffmpeg (`highpass` 70 Hz / 50 Hz for singing, `afftdn` tuned to the measured noise when the voice
is under 30 dB above it, `loudnorm` -20 LUFS), writes `sample.wav` (speech 24 kHz, singing 44.1 kHz, mono, at most
120 s), transcribes it with faster-whisper when loaded, tracks pitch with pYIN (its HMM voicing, gated by energy) into a
note histogram, and scores it with its issues. About 2 to 4 s per recording after the first (librosa compiles pYIN
once). Result: `seconds`, `sample_rate`, `transcript`, `language`, `wer`, `quality`, `pitch`, `sha256`. The server's
side is `apps/server/src/generators/voice-profiles.ts`; people's guide: `docs/VOICE-PROFILES.md`.

### Voice profiles in `speech`

`references` (a list of `{path, text}`, best first) is every kept speech recording of a voice profile. Chatterbox and
Chatterbox Multilingual then condition with `multiref.py`: the voice encoder's and CAM++'s speaker embeddings averaged
over the clips (at most 300 s, 30 s per clip), the T3 and S3Gen prompts from the most typical clip (the one closest to
the mean embedding, at least 4 s). The conditioning is cached per set of files like a single sample. Measured in
`docs/benchmarks/voice-cloning.md`.

## Cancellation

| Op | Where it stops | Worst case |
|---|---|---|
| `tts`, `speech` (Kokoro) | while waiting for the lock; between Kokoro's internal text chunks; between parts | well under 1 s |
| `tts`, `speech` (Chatterbox) | while waiting for the engine or the lock; before `generate`; between parts | one sentence: Chatterbox runs slower than real time, so several seconds |
| `stt` | while waiting for the lock; between decoded segments (30 s windows) | about 0.5 s |
| `make_voice_sample` | not interruptible | under 1 s |

## Changes from the legacy worker, and why

- FastAPI routes became ops; raw request bodies became blob references; the PCM answer of `/tts` became
  `speech.wav` plus the optional `audio` preview event.
- `sample` is a path or blob instead of an id in a fixed voices folder (the parent owns storage); the conditioning
  cache is keyed by content hash.
- A Chatterbox request during loading now waits *before* taking `tts_lock`. The legacy code waited while holding
  the lock, and the loader needs that lock for its first sentence, so such a request could only time out.
- `stt` always returns `tone` (the legacy short-audio answer had no `tone` key) and accepts encoded files
  (`format: "auto"`). An odd trailing byte in raw PCM is ignored instead of failing.
- `speech` is new. It refuses an unknown voice (the `tts` op keeps the legacy fallback to `af_heart`).
- `voices` answers without a loaded model.
- Load options `chatterbox` and `stt_model` are new.
- cuBLAS and cuDNN are also preloaded by the worker, so a wrong `LD_LIBRARY_PATH` no longer breaks listening.
- Dropped: nothing model-related. The legacy worker had no auth and no queue.

## Not preserved

Nothing of the legacy behaviour was lost. Limits to know:

- `/unload` always ends the process (see Unloading); the legacy pool did the same by killing the worker.
- Kokoro voices not yet in the Hugging Face cache still need internet on first use (legacy behaviour; only 8 voice
  files are cached on this server). Pre-download `voices/*.pt`.
