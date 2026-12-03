# Worker `music-ace`: ACE-Step 1.5 XL

Full songs with sung lyrics from a style prompt and lyrics (Suno-style), stereo 48 kHz, up to 10 minutes.
Model: [ACE-Step 1.5](https://github.com/ace-step/ACE-Step-1.5) XL: a 5Hz language model plans the song (BPM, key,
time signature, length, refined caption, then 5 Hz semantic audio codes), a 4 B-parameter DiT renders latents, a VAE
decodes 48 kHz stereo.

Licence: **MIT** (code and weights). Songs made with it may be used commercially (`commercial_use: true`).

## Start

```
MOONPIE_WORKER_TOKEN=... CUDA_VISIBLE_DEVICES=<gpu> CUDA_DEVICE_ORDER=PCI_BUS_ID \
ACESTEP_CHECKPOINTS_DIR=$MOONPIE_MUSIC_MODELS/ace-step/checkpoints HF_HUB_OFFLINE=1 TORCHDYNAMO_DISABLE=1 \
    $MOONPIE_MUSIC_ENVS/music-ace/bin/python workers/music-ace/worker.py --port <port> [--load]
```

Checkpoint folder: `ACESTEP_CHECKPOINTS_DIR`, else `$MOONPIE_MUSIC_MODELS/ace-step/checkpoints`, else
`$MOONPIE_RUNTIME/models/music/ace-step/checkpoints`. `MOONPIE_MUSIC_ENVS` / `MOONPIE_MUSIC_MODELS` are new path
roots (not yet in `moonpie_worker/paths.py` or the server's table).

Load options (all optional): `lm` (default `acestep-5Hz-lm-1.7B`), `lm_dtype` (`float32` default, `bfloat16`,
`float16`), `preload` (default `["high", "fast"]`), `default_quality` (`high`; the DiT on the GPU after load),
`resident` (`one` default; `both` keeps both DiTs on the GPU, does not fit next to the LM on 32 GB), `attention`
(`sdpa` default, `eager`), `fp32_parts` (default true, see "Precision on V100"). Env: `MUSIC_ACE_LM`,
`MUSIC_ACE_LYRICS_LANGUAGE` (`en`), `MUSIC_ACE_LRC_MAX_SECONDS` (`180`), `MUSIC_ACE_DIT_FAST` / `_HIGH` (dev only:
other DiT folders, e.g. the 2B `acestep-v15-turbo`).

`/health.details`: `engine`, `label`, `license`, `commercial_use`, `sample_rate`, `channels`, `max_seconds`,
`checkpoint_dir`; when loaded also `lm`, `lm_dtype`, `dits`, `active` (quality whose DiT is on the GPU), `resident`,
`attention`, `dit_dtype`, `parked`, `swaps`, `swap_seconds`.

## Op `generate`

| Field | Default | Limits / meaning |
|---|---|---|
| `prompt` | `""` | <= 1000 chars. Style: genre, mood, instruments, vocal type. Stored stripped |
| `lyrics` | `""` | <= 8000 chars, section tags `[Verse]`, `[Chorus]`, `[Bridge]`, `[Intro]`, `[Outro]`. Empty and not instrumental: the LM writes lyrics first (ACE "simple mode", English unless `MUSIC_ACE_LYRICS_LANGUAGE`); `metadata.lyrics_generated: true` |
| `language` | `null` | Lyric language, one of ACE's `VALID_LANGUAGES` (50 codes, `acestep/constants.py`). Set (the server's Translate does): the DiT gets it as `vocal_language` and the LM does not guess it; `metadata.language` is it. Null: the LM detects it. The `edit` op takes it too (null there: `unknown`) |
| `instrumental` | false | true: lyrics `[Instrumental]`, caption gets "instrumental, no vocals"; given lyrics / a vocal choice are listed in `ignored` |
| `negative_prompt` | `""` | <= 300 chars. Used as the unconditional caption of the LM planner's classifier-free guidance (ACE `lm_negative_prompt`); the DiT has no negative text conditioning |
| `vocal` | `auto` | `female` / `male` append "female vocals" / "male vocals" to the caption |
| `seconds` | null | 10..600; null: the LM picks the length from the lyrics |
| `seed` | null | 0..2^31-1; null: drawn and reported. Seeds the LM sampling and the DiT noise |
| `bpm` | null | 40..220; null: LM chooses |
| `key` | null | <= 24 chars: "C major", "F# minor", "Bb", "Am", "E♭ min" -> ACE keyscale. Unparseable (e.g. modes): ignored |
| `time_signature` | null | 2/4, 3/4, 4/4, 6/8 (ACE knows only these); others ignored |
| `quality` | `high` | `fast` = acestep-v15-xl-turbo, 8 steps, shift 3, no CFG; `high` = acestep-v15-xl-sft, 50 steps, shift 1, CFG |
| `style_strength` | 0.5 | 0..1. DiT CFG (high only) = 3 + 8 s (0 -> 3, 0.5 -> 7 = ACE default, 1 -> 11); LM CFG (both) = 1.5 + s (0.5 -> 2.0 = ACE default) |
| `weirdness` | 0.5 | 0..1. LM temperature = 0.6 + 0.5 w, top_p = 0.8 + 0.2 w (0.5 -> 0.85 / 0.9 = ACE defaults; 1 -> 1.1 / off) |
| `reference_audio` | null | Blob reference (base64, data URL, `{"base64"}`, `{"path"}`), <= 64 MB, WAV/FLAC/OGG/MP3. ACE "refer audio": three 10 s slices condition style/timbre. Written to a temp file outside `output_dir`, removed after the job |
| `stems` | false | Accepted, always listed in `ignored` (see "Not honoured") |
| `normalize` | true | Peak-normalise to -1 dBFS |

Outputs: `audio.wav` (kind `audio`, 24-bit PCM, stereo, 48 kHz, written to a temp name and renamed), `lyrics.lrc`
(kind `lyrics`, `text/plain`; vocal songs up to 180 s: line timestamps from the DiT's lyric cross-attention, ACE's
own aligner). The web and desktop Studio players read it for **Sing along**: the lyrics scroll with the song and the
line being sung fills karaoke-style (`SyncedLyrics` / `parseLrc` in `packages/ui/src/media`).

Metadata: `engine` ("ace"), `model` (DiT folder), `lm`, `quality`, `prompt`, `caption` (the LM-refined caption the
DiT used), `lyrics` (as sung, incl. LM-written), `lyrics_generated`, `instrumental`, `vocal`, `negative_prompt`,
`seed`, `seconds` (length used, LM-chosen when the job had null), `seconds_requested`, `duration` (of the file),
`bpm`, `key`, `time_signature` ("4/4" form) and `language` as used (LM-chosen where the job had null),
`style_strength`, `weirdness`, `guidance_scale`, `lm_cfg_scale`, `steps`, `shift`, `temperature`, `top_p`,
`reference_audio` (bool), `normalize`, `sample_rate`, `channels`, `peak`, `rms_dbfs`, `has_lrc`, `lrc_note` (why
there is no LRC), `license`, `commercial_use`, `license_note`, `ignored` (fields not honoured), `peak_vram_mb`,
`timings` (ACE's own: `swap`, `lyrics`, `generate`, `lrc`, `lm_phase1_time`, `lm_phase2_time`, `lm_total_time`,
`dit_diffusion_time_cost`, `dit_vae_decode_time_cost`, `dit_total_time_cost`; the same appear in
`result.timings.stages`).

Stages and progress: `planning` (0.02-0.45; with LM-written lyrics 0.02-0.2 writing, 0.2-0.45 planning; progress every
25 LM tokens, estimated from 120 + 5 tokens per second of song), `composing` (0.45-0.85, one event per DiT step with
`message: "step i of n"`), `rendering` (0.86: VAE decode, lyric alignment, file write).

Cancellation: forward pre-hooks on the LM and on the DiT decoder check the cancel flag before every LM token and every
DiT step and abort ACE's call; the job ends `cancelled`. Not interruptible: the VAE decode (1-2 s for 60 s, 21 s for
600 s) and the LRC pass (0.4-7 s). Measured: cancel at 32 s (during composing, high) -> `cancelled` event at 33.2 s.

Errors: `invalid_spec` (schema, `reference_audio` path outside the allowed roots or too big); `failed` with ACE's
message (e.g. "Generation produced NaN or Inf latents", invalid reference audio); `out_of_memory`; a CUDA
device-side assert (poisoned context) -> `worker_fatal`, the worker exits so the pool starts a fresh one.

## Op `edit` (song editing: repaint, cover, extend)

Edits a finished song with ACE-Step's own audio-to-audio tasks. The server's `POST /v1/music/edit` sends it (the
song's `audio.wav` as a `{"path"}` reference, read in place, never copied or removed).

What the installed models can do (read from the ACE-Step 1.5 source, `acestep/constants.py` and
`acestep/inference.py`): the turbo and SFT XL DiTs support `text2music`, `repaint`, `cover` and `cover-nofsq`
(`TASK_TYPES_TURBO`; the Gradio UI offers the same set for SFT models). `extract` (stems), `lego` (add one instrument
track) and `complete` (fill in a partial track) are listed for the **base** model only (`TASK_TYPES_BASE`,
`acestep-v15-xl-base`, not installed), so they are not offered. For all edit tasks ACE skips the LM planner
(`DIRECT_CONDITIONING_TASKS`): the DiT works on the source audio, the caption and the lyrics directly.

| `mode` | ACE task | What happens |
|---|---|---|
| `repaint` | `repaint`, `repainting_start` / `_end` = `start` / `end` | Only that stretch is made again; the rest is kept (ACE's latent and waveform crossfades at the seams, `repaint_mode: balanced`) |
| `cover` | `cover` | The source's semantic codes (its structure and melody) under a new caption and/or new lyrics |
| `extend` | `repaint` with the region past the end (or before the start) | ACE pads the source with silence and repaints the padding (`handler/padding_utils.py`), so the new music follows on from the song |

| Field | Default | Limits / meaning |
|---|---|---|
| `mode` | required | `repaint`, `cover`, `extend` |
| `source_audio` | required | Blob reference, <= 256 MB (a 600 s 24-bit master is 173 MB). `{"path"}` must be inside the job's dirs or the read roots |
| `prompt`, `lyrics`, `instrumental`, `vocal` | as `generate` | The caption and lyrics of the whole result (the server fills in the song's own when the caller leaves them out) |
| `start`, `end` | null | repaint: seconds. `start` null = 0, `end` null = the end of the song; an `end` past the end is cut to it; at least 1 s; `start` past the end: `invalid_spec` |
| `extend_seconds` | null (= 30) | extend: 5..240; song + extension at most 600 s (`invalid_spec` otherwise) |
| `extend_side` | `end` | extend: `end` or `start` |
| `strength` | 0.5 | 0..1, how far the result may move from the source. repaint / extend: ACE `repaint_strength`. cover: `audio_cover_strength` = 1 - 0.6 s (share of DiT steps that follow the source's codes), `cover_noise_strength` = 0.3 (1 - s) (how much of the source latent the sampler starts from; 0.15 at the default, inside ACE's recommended 0.1-0.25 for the SFT model) |
| `bpm`, `key`, `time_signature` | null | Told to the DiT (the server sends the song's own) |
| `quality`, `style_strength`, `seed`, `normalize` | as `generate` | |

Fields of another mode (e.g. `start` on a cover) are listed in `metadata.ignored`. The source's length is read with
soundfile; a container soundfile cannot read leaves it unknown (then `extend`, and `repaint` without `end`, are
refused). Outputs and stages as `generate` (`planning` is short: no LM). Metadata: as `generate` without the LM fields
(`lm`, `lyrics_generated`, `negative_prompt`, `weirdness`, `temperature`, `top_p`, `lm_cfg_scale`, `reference_audio`,
`seconds_requested`), plus `mode`, `task_type`, `source_seconds`, `start`, `end`, `extend_seconds`, `extend_side`,
`strength`, `audio_cover_strength`, `cover_noise_strength`.

Not yet measured on the GPU: quality of the seams, VRAM of long repaints / extensions (expected like a `generate`
job of the result's length, minus the LM), and the best `strength` mapping for covers.

## Not honoured (reported in `metadata.ignored`)

- `stems`: ACE separates stems only with the "extract" task, which needs the **xl-base** DiT
  (`ACE-Step/acestep-v15-xl-base`, ~20 GB, not installed). Adding it would mean a third DiT (another ~11.7 GB pinned
  host RAM) and a second 50-step pass per stem. Not done here: instead the Moon-Pie server splits a finished ACE song
  that asked for `stems` with the `music-voice` worker's `separate` op (htdemucs_ft, MIT), as a second job next to the
  take (docs/API.md, Music). The worker itself still reports `stems` as ignored.
- `lyrics` / `vocal` when `instrumental` is true.
- `key` values that are not a major/minor key, `time_signature` other than 2/4, 3/4, 4/4, 6/8.

## Measurements (Tesla V100-PCIE-32GB, GPU 1, 2026-11-27, default load options)

| | |
|---|---|
| `/load` (both XL DiTs from HDD + LM) | 57-65 s with a warm page cache, 230 s cold while another worker loaded from the same HDD |
| VRAM loaded, idle | 19.7 GB allocated, 20.0 GB reserved (+~0.4 GB context) |
| Host RSS loaded / parked | 23.6 GB / 33.2 GB |
| Quality swap (pinned host copy -> GPU) | 1.5 s; unpark 3.4 s |
| 60 s song, high (lyrics) | 46 s (LM 23.6 s, 50 DiT steps 19.4 s, VAE 1.5 s, LRC 1.7 s); peak 20.8 GB |
| 60 s song, fast (lyrics) | 28 s (LM 24 s, 8 steps 1.4 s, VAE 1.4 s); peak 20.8 GB |
| 60 s instrumental, fast | 28 s; peak 20.4 GB |
| 45 s, fast, LM writes lyrics, reference audio, bpm/key/time | 47 s (lyrics 28 s); peak 21.7 GB |
| 180 s, fast, long lyrics | 67 s (LM 53 s, DiT 4.4 s, VAE 3.1 s, LRC 4.4 s); song peak 21.1 GB, with LRC 27.1 GB |
| 240 s, fast | 101 s (LM 73 s); peak 30.5 GB with LRC (hence the 180 s LRC cap) |
| 600 s, high | 723 s (LM 156 s, DiT 536 s = 10.7 s/step, VAE 21 s); song peak 21.3 GB (LRC OOM -> now skipped) |

ACE's own VRAM pre-flight check (`_vram_preflight_check`) assumes ~1 GB per minute of audio above the loaded model
(5 GB at 270 s, 10.5 GB at 600 s), about 5x what the table above shows. On a shared GPU it refused long songs that
would have fitted, so the worker replaces it with `preflight_need_gb`: 2 GB + 0.1 GB per minute. `vram_mb` is 24000
so the pool does not place the worker beside the 10 GB voice worker.

Seconds of compute per minute of music: fast ~28 s (60 s song) / ~22 s (180 s); high ~46 s (60 s song), ~72 s
(600 s song; DiT attention grows with length). The LM planner (PyTorch backend, ~50 ms per token, 5 tokens per
second of song plus ~120 for the metadata) dominates fast jobs.

Listen-proxy checks (`audio.wav` of every test): 24-bit stereo 48 kHz, exact requested length, peak -1.0 dBFS with
no samples at the peak plateau (no clipping), no silent 5 s windows except fade-outs, side/mid -3 to -7 dB (real
stereo). faster-whisper large-v3 on the full mix: word recall 0.96-1.00 against the given lyrics over two runs (high ballad
0.98 / 0.98, fast rock 1.00 / 0.96); the instrumental transcribes as music only (no words); LRC line times follow the
sung lines. LM-written lyrics (extras test) came out English after pinning the lyric language (unpinned, the LM once
wrote German for an English prompt).

## Precision on V100

The V100 has no bf16 (emulated bf16 matmul: 8.6 TFLOPS vs 92 fp16), and ACE's own fp16 fallback for pre-Ampere GPUs
produces NaN latents with the XL models. Measured causes and fixes (the worker applies them after each DiT load):

1. The condition encoder's lyric-encoder residual stream reaches ~96 000 (fp16 max 65 504): `encoder`, `tokenizer`
   and `detokenizer` (0.8 B of 4.9 B parameters) are kept in fp32 with casts at their boundaries.
2. The DiT decoder's residual stream reaches ~500 000: decoder weights stay fp16, each DiT layer gets
   `hidden_states` and `temb` (AdaLN shift/scale/gate) as fp32, and the decoder runs under fp16 autocast, so matmuls
   use tensor cores while norms, gates and residual adds stay fp32.
3. Eager attention also overflowed (q.k in fp16); SDPA (memory-efficient kernel, fp32 accumulation) is used.
4. The 5Hz LM (Qwen3) in fp16 produced inf/NaN logits (CUDA assert in sampling): fp32. bf16 works but is slower on
   V100 (24 s vs 14 s LM time for a 30 s song). The VAE stays fp16 (no clipping or NaN observed).

The 4B LM (`lm: acestep-5Hz-lm-4B`) does not fit in fp32 next to the XL DiT; it would need `lm_dtype: bfloat16`
(about 8 GB, emulated, slow). Not measured; not recommended on V100.

## Park / unload

Both DiTs keep a pinned host copy (one private anonymous `MADV_DONTFORK` mapping each, `cudaHostRegister`ed, per
sysutil rule 1), so moving a DiT off the GPU is a pointer swap and onto it one DMA copy. `park`: both DiTs to their
host copies, VAE, text encoder and LM `.to("cpu")`, `empty_cache` (353 MB left allocated). `/load` after park: 3.4 s.
`unload`: GPU copies dropped, host mappings unregistered.

## Tests

- `workers/music-ace/tests/test_music_ace_units.py` (59 tests, no GPU): manifest contract, schema limits and
  defaults, mappings, key / time signature parsing, the plan handed to ACE, whole jobs through `Worker.run()` with a
  fake engine (files, 24-bit stereo master, normalisation, LRC, stages, reference audio temp file, cancellation, NaN,
  OOM mapping, park / unload), the fp32 boundary casts.
- `workers/music-ace/tests/test_music_ace_edit.py` (no GPU): the `edit` op's schema, region and strength mapping,
  the GenerationParams handed to ACE (checked against the installed ACE source when it is on the machine), whole edit
  jobs with a fake engine (source read in place, inline source as a temp file removed after, roots, 600 s limit).
  `CUDA_VISIBLE_DEVICES= $MOONPIE_MUSIC_ENVS/music-ace/bin/python -m pytest workers/music-ace/tests`
- `--self-check`: ok.
- End to end over HTTP (started like the pool, own process group, `--parent-pid`): `409 not_loaded` before load,
  `422 invalid_spec` (`seconds: 5`), `/load`, songs high / fast / instrumental / extras, cancel, park, unpark,
  `/unload exit` (exit code 0).
